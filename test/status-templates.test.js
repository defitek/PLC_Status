import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {openDatabase} from '../database.js';
import {migrateStatusTemplates} from '../database/status-templates-migration.js';

function setup(){
  const dir=mkdtempSync(join(tmpdir(),'plc-templates-'));process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  const path=join(dir,'test.db');const repo=openDatabase(path);const admin=repo.me(repo.authenticate('admin').id);
  return {repo,admin,path,close(){repo.close();rmSync(dir,{recursive:true,force:true});}};
}
function hardware(repo){const group=repo.saveStatusGroup(null,{name:'Template Hardware'});const text=repo.saveStatusColumn(group.id,null,null,{name:'Device Name',column_role:'basic',field_type:'text'});const pn=repo.saveStatusColumn(group.id,null,null,{name:'PN',column_role:'subpoint',field_type:'status',include_in_progress:1});return {group,text,pn};}

test('Templates independently clone same-named layouts, inherit scope assignments and preserve existing points',()=>{
  const f=setup();const {repo,admin}=f;
  try{
    const {group,text,pn}=hardware(repo);
    const root=repo.saveControllerGroup(null,{name:'Template Line'});const area=repo.saveControllerGroup(null,{name:'Template Station',parent_id:root.id});
    const plc=repo.saveController(null,{leaf_code:'PLC_TEMPLATE',group_id:area.id,area:'Test'});
    const old=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Old',matrix_values:{[text.id]:'Drive 1',[pn.id]:'Done'}},admin);
    const variant=repo.createStatusTemplate({name:'Without PN',source_template_id:0});
    const copied=repo.config().status_groups.find(item=>item.template_id===variant.id&&item.name===group.name);
    assert.ok(copied);assert.notEqual(copied.id,group.id);
    repo.deleteStatusColumn(copied.id,null,copied.columns.find(column=>column.name==='PN').id);
    repo.assignStatusTemplate({target:`group:${root.id}`,template_id:variant.id},admin);
    assert.equal(repo.status('all',admin).find(item=>item.id===old.id).status_group_id,group.id);
    assert.throws(()=>repo.saveStatus(old.id,{status_group_id:copied.id},admin),/mapowania/);
    assert.throws(()=>repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Wrong'},admin),/szablonu/);
    const fresh=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:copied.id,function_detail:'Variant'},admin);
    assert.equal(Object.keys(fresh.matrix_values).length,1);
    repo.saveStatusColumn(group.id,null,null,{name:'New standard check',field_type:'status',column_role:'subpoint',include_in_progress:1});
    assert.equal(repo.config().status_groups.find(item=>item.id===copied.id).columns.length,1);
    assert.ok(repo.compareStatusTemplate(variant.id).changes.some(item=>item.name==='PN'&&item.type==='Tylko w źródle'));
    repo.assignStatusTemplate({target:`controller:${plc.code}`,template_id:0},admin);
    assert.doesNotThrow(()=>repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Controller override'},admin));
    repo.assignStatusTemplate({target:`controller:${plc.code}`,template_id:null},admin);
    assert.throws(()=>repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Inherited again'},admin),/szablonu/);
    const foreign=repo.projects().find(project=>project.id!==admin.current_project.id);
    repo.withProject(foreign.id,()=>assert.throws(()=>repo.renameStatusTemplate(variant.id,{name:'Cross project'}),/Nie znaleziono/));
    const backup=repo.projectBackup();assert.equal(backup.version,2);assert.ok(backup.tables.status_layout_templates.some(item=>item.id===variant.id));
    repo.restoreProjectBackup(backup);
    assert.equal(repo.config().status_template_assignments.find(item=>item.target_id===root.id).template_id,variant.id);
    const reopened=openDatabase(f.path);try{assert.ok(reopened.config().status_templates.some(item=>item.id===variant.id));assert.equal(reopened.status('all',admin).find(item=>item.id===old.id).status_group_id,group.id);}finally{reopened.close();}
  }finally{f.close();}
});

test('Explicit mapping preserves retired values and rejects stale or invalid mappings atomically',()=>{
  const f=setup();const {repo,admin}=f;
  try{
    const {group,text,pn}=hardware(repo);const area=repo.saveControllerGroup(null,{name:'Mapping area'});const plc=repo.saveController(null,{leaf_code:'PLC_MAP',group_id:area.id,area:'Test'});
    const row=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Mapped',matrix_values:{[text.id]:'Drive A',[pn.id]:'Done'}},admin);
    const variant=repo.createStatusTemplate({name:'Mapped layout'});
    const dest=repo.config().status_groups.find(item=>item.template_id===variant.id&&item.name===group.name);
    repo.deleteStatusColumn(dest.id,null,dest.columns.find(column=>column.name==='PN').id);
    const target=`controller:${plc.code}`;
    const preview=repo.previewStatusTemplateAssignment({target,template_id:variant.id});
    const mapping={group_id:dest.id,columns:{[dest.columns.find(column=>column.name==='Device Name').id]:text.id}};
    assert.throws(()=>repo.assignStatusTemplate({target,template_id:variant.id,migrate:true,revision:'stale',mappings:{}},admin),/zmieniła/);
    assert.equal(repo.config().status_template_assignments.length,0);
    const request={target,template_id:variant.id,migrate:true,revision:preview.revision,mappings:{[preview.scopes[0].key]:mapping}};
    const saved=repo.assignStatusTemplate(request,admin);assert.equal(saved.migrated,1);
    const mapped=repo.status('all',admin).find(item=>item.id===row.id);
    assert.equal(mapped.matrix_values[dest.columns.find(column=>column.name==='Device Name').id],'Drive A');
    assert.ok(mapped.archived_matrix_values.some(value=>value.id===pn.id&&value.value==='Done'));
    assert.ok(repo.audit('status',row.id).some(item=>item.changes.status_template));
    repo.deleteStatusColumn(group.id,null,pn.id);
    assert.ok(repo.status('all',admin).find(item=>item.id===row.id).archived_matrix_values.some(value=>value.id===pn.id));
    assert.throws(()=>repo.deleteStatusGroup(dest.id),/zawiera punkty/);
    assert.throws(()=>repo.deleteStatusGroup(group.id),/archiwalne wartości/);
    const sql=new DatabaseSync(f.path);try{assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);}finally{sql.close();}
  }finally{f.close();}
});

test('Legacy group uniqueness migration keeps IDs, cells and foreign keys and can be reopened',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE projects(id INTEGER PRIMARY KEY);INSERT INTO projects VALUES(1);
      CREATE TABLE status_groups(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',inherit_from_group_id INTEGER REFERENCES status_groups(id),inherit_from_subgroup_id INTEGER REFERENCES status_subgroups(id),sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(project_id,name));
      CREATE TABLE status_subgroups(id INTEGER PRIMARY KEY,status_group_id INTEGER REFERENCES status_groups(id));
      CREATE TABLE status_columns(id INTEGER PRIMARY KEY,status_group_id INTEGER REFERENCES status_groups(id));
      INSERT INTO status_groups(id,project_id,name) VALUES(7,1,'Hardware');INSERT INTO status_columns VALUES(11,7);`);
    migrateStatusTemplates(db);migrateStatusTemplates(db);
    assert.equal(db.prepare('SELECT template_id FROM status_groups WHERE id=7').get().template_id,0);
    db.exec("INSERT INTO status_groups(id,project_id,template_id,name) VALUES(8,1,1,'Hardware')");
    assert.equal(db.prepare('SELECT status_group_id FROM status_columns WHERE id=11').get().status_group_id,7);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
    db.exec('DROP TABLE status_columns; DROP TABLE status_groups; CREATE TABLE status_groups(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL,description TEXT NOT NULL DEFAULT \'\',inherit_from_group_id INTEGER,inherit_from_subgroup_id INTEGER,sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(project_id,name)); PRAGMA foreign_keys=OFF; INSERT INTO status_groups(id,project_id,name) VALUES(9,999,\'Broken reference\'); PRAGMA foreign_keys=ON;');
    assert.throws(()=>migrateStatusTemplates(db),/niespójne/);
    assert.equal(db.prepare('PRAGMA table_info(status_groups)').all().some(column=>column.name==='template_id'),false,'a failed migration rolls the table back');
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  }finally{db.close();}
});

test('Imports target one template and reject incompatible type changes without changing data or assignments',()=>{
  const f=setup();const {repo,admin}=f;
  try{
    const {group,text}=hardware(repo);const plc=repo.controllers()[0];
    const row=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Import safety',matrix_values:{[text.id]:'Keep identity'}},admin);
    const variant=repo.createStatusTemplate({name:'Import target'});
    const layout={format:'plc-status-layout',version:1,template_id:variant.id,groups:[{name:group.name,columns:[{name:'Only variant',column_role:'basic',field_type:'text'}],subgroups:[]}]};
    repo.importStatusLayout(layout);
    assert.ok(repo.config().status_groups.find(item=>item.template_id===variant.id&&item.name===group.name).columns.some(column=>column.name==='Only variant'));
    assert.ok(!repo.config().status_groups.find(item=>item.id===group.id).columns.some(column=>column.name==='Only variant'));
    assert.deepEqual(repo.config().status_template_assignments,[]);
    assert.throws(()=>repo.importStatusLayout({...layout,template_id:0,groups:[{name:group.name,columns:[{name:'Device Name',column_role:'subpoint',field_type:'status'}]}]}),/zapisane wartości/);
    assert.equal(repo.status('all',admin).find(item=>item.id===row.id).matrix_values[text.id],'Keep identity');
  }finally{f.close();}
});

test('Selected source changes are additive, keep local exclusions and leave new checks unverified',()=>{
  const f=setup();const {repo,admin}=f;
  try{
    const {group}=hardware(repo);const variant=repo.createStatusTemplate({name:'Selective sync'});
    const dest=repo.config().status_groups.find(item=>item.template_id===variant.id&&item.name===group.name);
    repo.deleteStatusColumn(dest.id,null,dest.columns.find(column=>column.name==='PN').id);
    const area=repo.saveControllerGroup(null,{name:'Sync area'});const plc=repo.saveController(null,{leaf_code:'PLC_SYNC',group_id:area.id});
    repo.assignStatusTemplate({target:`controller:${plc.code}`,template_id:variant.id},admin);
    const point=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:dest.id,function_detail:'Sync point'},admin);
    const fresh=repo.saveStatusColumn(group.id,null,null,{name:'New verification',column_role:'subpoint',field_type:'status',include_in_progress:1});
    repo.syncStatusTemplateSource(variant.id,{source_refs:[`${group.id}:0:${fresh.id}`],revision:repo.compareStatusTemplate(variant.id).revision});
    const columns=repo.config().status_groups.find(item=>item.id===dest.id).columns;
    assert.equal(columns.some(column=>column.name==='PN'),false);
    const added=columns.find(column=>column.name===fresh.name);assert.ok(added);
    assert.equal(repo.status('all',admin).find(item=>item.id===point.id).matrix_values[added.id],'Never checked');
    assert.throws(()=>repo.syncStatusTemplateSource(variant.id,{source_refs:['999:0:999'],revision:repo.compareStatusTemplate(variant.id).revision}),/nie należą/);
  }finally{f.close();}
});

test('Template migration does not remove a record dependency block',()=>{
  const f=setup();const {repo,admin}=f;
  try{
    const {group}=hardware(repo);const area=repo.saveControllerGroup(null,{name:'Dependency mapping'});const plc=repo.saveController(null,{leaf_code:'PLC_DEP',group_id:area.id});
    const task=repo.saveTask(null,{hierarchy_target:`controller:${plc.code}`,title:'Unfinished prerequisite',status:'To do'},admin);
    const point=repo.saveStatus(null,{hierarchy_target:`controller:${plc.code}`,status_group_id:group.id,function_detail:'Blocked',dependency_refs:[{entity_type:'task',entity_id:task.id}]},admin);
    assert.equal(point.status,'Blocked');
    const variant=repo.createStatusTemplate({name:'Blocked variant'});const dest=repo.config().status_groups.find(item=>item.template_id===variant.id&&item.name===group.name);
    for(const column of dest.columns.filter(column=>column.field_type==='status'))repo.deleteStatusColumn(dest.id,null,column.id);
    const input={target:`controller:${plc.code}`,template_id:variant.id};const preview=repo.previewStatusTemplateAssignment(input);
    repo.assignStatusTemplate({...input,migrate:true,revision:preview.revision,mappings:{[preview.scopes[0].key]:{group_id:dest.id,columns:{}}}},admin);
    const saved=repo.status('all',admin).find(item=>item.id===point.id);assert.equal(saved.status,'Blocked');assert.equal(saved.dependency_refs[0].entity_id,task.id);
  }finally{f.close();}
});
