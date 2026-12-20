import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {openDatabase} from '../database.js';
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'plc-execution-'));process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';const path=join(dir,'db.sqlite');let repo=openDatabase(path);
 const user=repo.me(repo.authenticate('admin').id),plc=repo.controllers()[0];
 const group=repo.saveStatusGroup(null,{name:'Documentation rules'});
 const delivered=repo.saveStatusColumn(group.id,null,null,{name:'Delivered',column_role:'subpoint',field_type:'status',include_in_progress:1});
 const checked=repo.saveStatusColumn(group.id,null,null,{name:'Checked',column_role:'subpoint',field_type:'status',include_in_progress:1});
 const point=(extra={})=>repo.saveStatus(null,{controller:plc.code,status_group_id:group.id,function_detail:'BFW',matrix_values:{[delivered.id]:'Never checked',[checked.id]:'Never checked'},...extra},user);
 const save=(kind,id,rules,mode='custom')=>repo.saveStatusConditions(kind,id,{mode,rules},user);
 return {repo,path,user,plc,group,delivered,checked,point,save,close(){repo.close();rmSync(dir,{recursive:true,force:true});}};
}
test('group and subgroup execution defaults apply to existing/new rows; point exceptions and inheritance are independent',()=>{
 const f=fixture();try{
  const first=f.point();const subgroup=f.repo.saveStatusSubgroup(f.group.id,null,{name:'Safety'});
  const sub=f.point({status_subgroup_id:subgroup.id});
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  assert.deepEqual(f.repo.statusConditions('point',first.id).rules.column_dependencies,{Checked:['Delivered']});
  const next=f.point();
  for(const point of [first,next,sub])assert.throws(()=>f.repo.saveStatusCell(point.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
  assert.equal(f.repo.statusRecord(first.id,f.user).matrix_values[f.checked.id],'Never checked');
  f.save('point',first.id,{column_dependencies:{}});
  f.repo.saveStatusCell(first.id,f.checked.id,{value:'Done'},f.user);
  assert.throws(()=>f.repo.saveStatusCell(next.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
  f.repo.saveStatusCell(next.id,f.delivered.id,{value:'Done'},f.user);
  f.repo.saveStatusCell(next.id,f.checked.id,{value:'Done'},f.user);
  f.save('subgroup',subgroup.id,{});
  f.repo.saveStatusCell(sub.id,f.checked.id,{value:'Done'},f.user);
  f.save('point',first.id,null,'inherit');
  assert.equal(f.repo.statusConditions('point',first.id).mode,'inherit');
  assert.throws(()=>f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered'],Delivered:['Checked']}}),/Cykl/);
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_dependencies,{Checked:['Delivered']});
 }finally{f.close();}
});
test('shared prerequisite and requirement defaults materialize without overwriting point exceptions; cycles roll back',()=>{
 const f=fixture();try{
  const first=f.point(),second=f.point();
  const task=f.repo.saveTask(null,{controller:f.plc.code,title:'Prerequisite'},f.user);
  const sql=new DatabaseSync(f.path);let req;try{req=Number(sql.prepare('INSERT INTO completion_requirements(project_id,name) VALUES(?,?)').run(f.user.current_project.id,'Supply').lastInsertRowid);}finally{sql.close();}
  const rules={dependency_refs:[{entity_type:'task',entity_id:task.id}],requirement_ids:[req]};
  f.save('group',f.group.id,rules);
  for(const point of [first,second,f.point()]){const data=f.repo.statusRecord(point.id,f.user);assert.deepEqual(data.requirement_ids,[req]);assert.equal(data.dependencies[0].entity_id,task.id);}
  f.save('point',first.id,{});
  f.save('group',f.group.id,{...rules,column_dependencies:{Checked:['Delivered']}});
  assert.deepEqual(f.repo.statusRecord(first.id,f.user).requirement_ids,[]);
  assert.throws(()=>f.save('group',f.group.id,{dependency_refs:[{entity_type:'status',entity_id:second.id}]}),/sam|cykl/i);
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.requirement_ids,[req]);
 }finally{f.close();}
});
test('condition names survive column renaming and JSON layout export/import, without importing project-specific record IDs',()=>{
 const f=fixture();try{
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  f.repo.saveStatusColumn(f.group.id,null,f.delivered.id,{...f.delivered,name:'Received'});
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_dependencies,{Checked:['Received']});
  assert.throws(()=>f.repo.deleteStatusColumn(f.group.id,null,f.delivered.id),/Warunkach/);
  const layout=f.repo.exportStatusLayout(f.group.board_id);
  const exported=layout.groups.find(group=>group.id===f.group.id);
  assert.deepEqual(exported.execution_conditions.column_dependencies,{Checked:['Received']});
  const board=f.repo.saveStatusBoard(null,{name:'Imported condition layout'},f.user);
  f.repo.importStatusLayout({...layout,board_id:board.id});
  const target=f.repo.config().status_groups.find(group=>group.board_id===board.id&&group.name===f.group.name);
  assert.deepEqual(f.repo.statusConditions('group',target.id).rules.column_dependencies,{Checked:['Received']});
  const backup=f.repo.projectBackup();assert.ok(backup.tables.status_execution_rules.length>=2);
 }finally{f.close();}
});

test('backups and legacy migrations preserve individual conditions, while group copies keep defaults',()=>{
 const f=fixture();try{
  const task=f.repo.saveTask(null,{controller:f.plc.code,title:'Legacy requirement task'},f.user);
  const point=f.point({dependency_refs:[{entity_type:'task',entity_id:task.id}]});
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  f.repo.copyStatusLayoutElements({source_group_id:f.group.id,mode:'whole_group',new_group_name:'Conditions copy'});
  const copied=f.repo.config().status_groups.find(group=>group.name==='Conditions copy');
  assert.deepEqual(f.repo.statusConditions('group',copied.id).rules.column_dependencies,{Checked:['Delivered']});
  const backup=f.repo.projectBackup();
  f.repo.restoreProjectBackup(backup);
  assert.equal(f.repo.statusConditions('point',point.id).mode,'custom');
  assert.equal(f.repo.statusRecord(point.id,f.user).dependencies[0].entity_id,task.id);
  const old=structuredClone(backup);delete old.tables.status_execution_rules;
  f.repo.restoreProjectBackup(old);
  assert.equal(f.repo.statusConditions('point',point.id).mode,'custom');
  f.repo.saveStatus(point.id,{controller:f.plc.code,status_group_id:f.group.id,current_note:'After old backup'},f.user);
  assert.equal(f.repo.statusRecord(point.id,f.user).dependencies[0].entity_id,task.id);
  const sql=new DatabaseSync(f.path);
  try{sql.exec("DELETE FROM status_execution_rules; DELETE FROM schema_migrations WHERE id='077-status-execution-rules'");}finally{sql.close();}
  const reopened=openDatabase(f.path);
  try{assert.equal(reopened.statusConditions('point',point.id).mode,'custom');assert.equal(reopened.statusRecord(point.id,f.user).dependencies[0].entity_id,task.id);}finally{reopened.close();}
 }finally{f.close();}
});
test('point rules reject stale writes, cross-project dependencies, locked edits and orphan reuse',()=>{
 const f=fixture();try{
  const point=f.point();
  const first=f.repo.statusConditions('point',point.id);
  f.repo.saveStatusConditions('point',point.id,{mode:'custom',rules:{},updated_at:first.updated_at},f.user);
  assert.throws(()=>f.repo.saveStatusConditions('point',point.id,{mode:'inherit',updated_at:first.updated_at},f.user),/zmienione/);
  assert.throws(()=>f.save('point',point.id,{dependency_refs:[{entity_type:'task',entity_id:999999}]}),/projektu/);
  const worker=f.repo.saveUser(null,{username:'conditions-worker',display_name:'Worker',password:'test-password',project_role:'user'});
  f.repo.setEntityEditLock('status',point.id,{reason:'Locked conditions'},f.user);
  assert.throws(()=>f.repo.saveStatusConditions('point',point.id,{mode:'inherit'},f.repo.me(worker.id)),/zablokowan/i);
  f.repo.clearEntityEditLock('status',point.id,f.user);
  const sql=new DatabaseSync(f.path);try{
    sql.prepare('DELETE FROM status_items WHERE id=?').run(point.id);
    assert.equal(sql.prepare("SELECT COUNT(*) count FROM status_execution_rules WHERE scope_type='point' AND scope_id=?").get(point.id).count,0);
  }finally{sql.close();}
 }finally{f.close();}
});
test('deleting a shared prerequisite or requirement removes stale references from defaults and exceptions',()=>{
 const f=fixture();try{
  const task=f.repo.saveTask(null,{controller:f.plc.code,title:'Disposable prerequisite'},f.user);
  const req=f.repo.saveCompletionRequirement(null,{name:'Disposable supply'});
  const rules={dependency_refs:[{entity_type:'task',entity_id:task.id}],requirement_ids:[req.id]};
  f.save('group',f.group.id,rules);
  const inherited=f.point(),custom=f.point();f.save('point',custom.id,rules);
  f.repo.deleteTask(task.id,f.user);f.repo.deleteCompletionRequirement(req.id);
  for(const [kind,id] of [['group',f.group.id],['point',inherited.id],['point',custom.id]]){
   const definition=f.repo.statusConditions(kind,id);
   assert.deepEqual(definition.rules.dependency_refs,[]);assert.deepEqual(definition.rules.requirement_ids,[]);
  }
  for(const point of [inherited,custom]){
   f.repo.saveStatus(point.id,{controller:f.plc.code,current_note:'Still editable'},f.user);
   assert.deepEqual(f.repo.statusRecord(point.id,f.user).requirement_ids,[]);
  }
 }finally{f.close();}
});
