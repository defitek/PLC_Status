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
  assert.equal(f.repo.statusRecord(first.id,f.user).matrix_values[f.checked.id],'Blocked');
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

test('all predecessors are required in each row; reverse transitions are blocked until dependent points are undone',()=>{
 const f=fixture();try{
  const approved=f.repo.saveStatusColumn(f.group.id,null,null,{name:'Approved',column_role:'subpoint',field_type:'status',include_in_progress:1});
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered'],Approved:['Delivered','Checked']}});
  const a=f.point(),b=f.point();
  f.repo.saveStatusCell(a.id,f.delivered.id,{value:'Done'},f.user);
  assert.throws(()=>f.repo.saveStatusCell(b.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
  assert.throws(()=>f.repo.saveStatusCell(a.id,approved.id,{value:'Done'},f.user),/Checked/);
  f.repo.saveStatusCell(a.id,f.checked.id,{value:'Done'},f.user);
  f.repo.saveStatusCell(a.id,approved.id,{value:'Done'},f.user);
  assert.throws(()=>f.repo.saveStatusCell(a.id,f.delivered.id,{value:'Ready to test'},f.user),/cofnij.*Checked.*Approved/);
  assert.equal(f.repo.statusRecord(a.id,f.user).matrix_values[f.delivered.id],'Done');
  f.repo.saveStatusCell(a.id,approved.id,{value:'Ready to test'},f.user);
  f.repo.saveStatusCell(a.id,f.checked.id,{value:'Ready to test'},f.user);
  f.repo.saveStatusCell(a.id,f.delivered.id,{value:'Ready to test'},f.user);
  assert.throws(()=>f.save('group',f.group.id,{column_dependencies:{Checked:['Checked']}}),/Cykl|samego/);
  const logs=f.repo.history({types:['status_config']},f.user);
  assert.ok(logs.some(log=>log.changes.status_conditions_event?.to?.event==='configuration_saved'));
  assert.ok(logs.some(log=>log.changes.status_conditions_event?.to?.reason?.includes('cofnij')));
 }finally{f.close();}
});
test('configuration reports existing inconsistent completions without changing any status',()=>{
 const f=fixture();try{
  const point=f.point();f.repo.saveStatusCell(point.id,f.checked.id,{value:'Done'},f.user);
  const before=f.repo.statusRecord(point.id,f.user);
  const result=f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  assert.equal(result.inconsistencies[0].point_id,point.id);assert.match(result.inconsistencies[0].message,/Delivered/);
  const after=f.repo.statusRecord(point.id,f.user);
  assert.equal(after.status,before.status);assert.deepEqual(after.matrix_values,before.matrix_values);
  const task=f.repo.saveTask(null,{controller:f.plc.code,title:'Not yet finished'},f.user);
  f.save('group',f.group.id,{dependency_refs:[{entity_type:'task',entity_id:task.id}],column_dependencies:{Checked:['Delivered']}});
  assert.equal(f.repo.statusRecord(point.id,f.user).status,before.status);
 }finally{f.close();}
});
test('subpoint requirements are copied once, individually editable, and portable by names',()=>{
 const f=fixture();try{
  const req=f.repo.saveCompletionRequirement(null,{name:'Document available',description:'Source material'});
  const other=f.repo.saveCompletionRequirement(null,{name:'Reviewer available'});
  const old=f.point();
  f.save('group',f.group.id,{column_requirement_ids:{Checked:[req.id]}});
  const a=f.point(),b=f.point();
  assert.deepEqual(f.repo.statusRecord(old.id,f.user).column_requirements,{});
  assert.deepEqual(f.repo.statusRecord(a.id,f.user).column_requirements,{Checked:[req.id]});
  const before=f.repo.statusConditions('point',a.id);
  f.repo.saveStatusConditions('point',a.id,{mode:'inherit',column_requirements:{Delivered:[other.id]},record_updated_at:before.record_updated_at},f.user);
  assert.deepEqual(f.repo.statusRecord(a.id,f.user).column_requirements,{Delivered:[other.id]});
  assert.deepEqual(f.repo.statusRecord(b.id,f.user).column_requirements,{Checked:[req.id]});
  f.save('group',f.group.id,{column_requirement_ids:{Checked:[other.id]}});
  f.repo.saveStatus(a.id,{controller:f.plc.code,current_note:'An unrelated edit'},f.user);
  assert.deepEqual(f.repo.statusRecord(a.id,f.user).column_requirements,{Delivered:[other.id]});
  assert.deepEqual(f.repo.statusRecord(b.id,f.user).column_requirements,{Checked:[req.id]});
  assert.deepEqual(f.repo.statusRecord(f.point().id,f.user).column_requirements,{Checked:[other.id]});
  const layout=f.repo.exportStatusLayout(f.group.board_id),exported=layout.groups.find(group=>group.id===f.group.id);
  assert.deepEqual(exported.execution_conditions.column_requirement_names,{Checked:['Reviewer available']});
  const board=f.repo.saveStatusBoard(null,{name:'Requirements import'},f.user);
  f.repo.importStatusLayout({...layout,board_id:board.id});
  const target=f.repo.config().status_groups.find(group=>group.board_id===board.id&&group.name===f.group.name);
  assert.deepEqual(f.repo.statusConditions('group',target.id).rules.column_requirement_ids,{Checked:[other.id]});
  const backup=f.repo.projectBackup();f.repo.restoreProjectBackup(backup);
  assert.deepEqual(f.repo.statusRecord(a.id,f.user).column_requirements,{Delivered:[other.id]});
  f.repo.deleteCompletionRequirement(req.id);
  assert.deepEqual(f.repo.statusRecord(b.id,f.user).column_requirements,{});
 }finally{f.close();}
});

test('legacy requirement assignments survive migration 078 and remain shared requirements',()=>{
 const f=fixture();try{
  const req=f.repo.saveCompletionRequirement(null,{name:'Legacy supply'}),point=f.point({requirement_ids:[req.id]});
  const sql=new DatabaseSync(f.path);
  try{sql.exec(`DROP TRIGGER cleanup_status_column_requirements;
    ALTER TABLE entity_requirements RENAME TO scoped_requirements;
    CREATE TABLE entity_requirements(project_id INTEGER NOT NULL,entity_type TEXT NOT NULL,entity_id INTEGER NOT NULL,
      requirement_id INTEGER NOT NULL,PRIMARY KEY(entity_type,entity_id,requirement_id)) STRICT,WITHOUT ROWID;
    INSERT INTO entity_requirements SELECT project_id,entity_type,entity_id,requirement_id FROM scoped_requirements;
    DROP TABLE scoped_requirements;
    DELETE FROM schema_migrations WHERE id='078-status-column-requirements';`);}finally{sql.close();}
  const reopened=openDatabase(f.path);
  try{const actual=reopened.statusRecord(point.id,f.user);assert.deepEqual(actual.requirement_ids,[req.id]);assert.deepEqual(actual.column_requirements,{});}
  finally{reopened.close();}
 }finally{f.close();}
});
test('group defaults do not prevent creating rows in subgroups with a different layout; custom completion states are respected',()=>{
 const f=fixture();try{
  const req=f.repo.saveCompletionRequirement(null,{name:'Source documentation'});
  f.save('group',f.group.id,{column_requirement_ids:{Checked:[req.id]}});
  const subgroup=f.repo.saveStatusSubgroup(f.group.id,null,{name:'Different checks'});
  const other=f.repo.saveStatusColumn(f.group.id,subgroup.id,null,{name:'Special check',field_type:'status',column_role:'subpoint',include_in_progress:1});
  const sub=f.point({status_subgroup_id:subgroup.id,matrix_values:{[other.id]:'Never checked'}});
  assert.deepEqual(sub.column_requirements,{});
  const state=f.repo.saveStatusWorkflowState(null,{label:'Verified and accepted',icon:'✓',included:1,counts_as_done:1});
  const point=f.point();f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  f.repo.saveStatusCell(point.id,f.delivered.id,{value:state.value},f.user);
  f.repo.saveStatusCell(point.id,f.checked.id,{value:state.value},f.user);
  assert.throws(()=>f.repo.saveStatusCell(point.id,f.delivered.id,{value:'Never checked'},f.user),/cofnij/);
 }finally{f.close();}
});

test('inline prerequisite edits are atomic, reject cycles and foreign columns, and preserve legacy record relationships',()=>{
 const f=fixture();try{
  const task=f.repo.saveTask(null,{controller:f.plc.code,title:'Existing relationship'},f.user);
  f.save('group',f.group.id,{dependency_refs:[{entity_type:'task',entity_id:task.id}]});
  const point=f.point();
  const save=(map,changes=[])=>{
   const config=f.repo.config().status_groups.find(group=>group.id===f.group.id);
   return f.repo.saveStatusColumns(f.group.id,null,{expected_columns:config.own_columns,columns:changes,
    expected_column_dependencies:config.execution_conditions.rules.column_dependencies,column_dependencies_by_id:map},f.user);
  };
  save({[f.checked.id]:[f.delivered.id]});
  assert.throws(()=>f.repo.saveStatusCell(point.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
  assert.equal(f.repo.statusRecord(point.id,f.user).dependencies[0].entity_id,task.id);
  const checked=f.repo.config().status_groups.find(group=>group.id===f.group.id).own_columns.find(c=>c.id===f.checked.id);
  assert.throws(()=>save({[f.checked.id]:[f.delivered.id],[f.delivered.id]:[f.checked.id]},[{...checked,description:'Must roll back'}]),/Cykl/);
  assert.notEqual(f.repo.config().status_groups.find(group=>group.id===f.group.id).own_columns.find(c=>c.id===f.checked.id).description,'Must roll back');
  assert.throws(()=>save({[f.checked.id]:[999999]}),/tego samego/);
  assert.throws(()=>save({[f.checked.id]:[f.checked.id]}),/samego siebie/);
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_dependencies,{Checked:['Delivered']});
 }finally{f.close();}
});
test('inherited column layouts can define their own same-row prerequisites without changing the source',()=>{
 const f=fixture();try{
  const subgroup=f.repo.saveStatusSubgroup(f.group.id,null,{name:'Inherited columns'});
  const config=f.repo.config().status_groups.find(group=>group.id===f.group.id).subgroups.find(s=>s.id===subgroup.id);
  assert.ok(config.inheritance);
  f.repo.saveStatusColumns(f.group.id,subgroup.id,{expected_columns:config.columns,columns:[],expected_column_dependencies:{},column_dependencies_by_id:{[f.checked.id]:[f.delivered.id]}},f.user);
  assert.deepEqual(f.repo.statusConditions('subgroup',subgroup.id).rules.column_dependencies,{Checked:['Delivered']});
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_dependencies,{});
  const point=f.point({status_subgroup_id:subgroup.id});
  assert.throws(()=>f.repo.saveStatusCell(point.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
 }finally{f.close();}
});
test('batch column renaming and prerequisite edits keep names connected to the correct column IDs',()=>{
 const f=fixture();try{
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  const scope=f.repo.config().status_groups.find(group=>group.id===f.group.id);
  const column=scope.own_columns.find(c=>c.id===f.delivered.id);
  f.repo.saveStatusColumns(f.group.id,null,{expected_columns:scope.own_columns,columns:[{...column,name:'Received'}],expected_column_dependencies:scope.execution_conditions.rules.column_dependencies,column_dependencies_by_id:{[f.checked.id]:[f.delivered.id]}},f.user);
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_dependencies,{Checked:['Received']});
 }finally{f.close();}
});

test('inline editor saves prerequisites and per-subpoint default requirements together without overwriting existing instances',()=>{
 const f=fixture();try{
  const first=f.repo.saveCompletionRequirement(null,{name:'Documentation available'});
  const second=f.repo.saveCompletionRequirement(null,{name:'Reviewer available'});
  const old=f.point();
  const save=(required,changes=[])=>{
   const config=f.repo.config().status_groups.find(group=>group.id===f.group.id);
   return f.repo.saveStatusColumns(f.group.id,null,{expected_columns:config.own_columns,columns:changes,
    expected_column_dependencies:config.execution_conditions.rules.column_dependencies,
    expected_column_requirements:config.execution_conditions.rules.column_requirement_ids||{},
    column_dependencies_by_id:{[f.checked.id]:[f.delivered.id]},column_requirements_by_id:{[f.checked.id]:required}},f.user);
  };
  save([first.id]);
  const a=f.point();assert.deepEqual(a.column_requirements,{Checked:[first.id]});
  assert.deepEqual(f.repo.statusRecord(old.id,f.user).column_requirements,{});
  assert.throws(()=>f.repo.saveStatusCell(a.id,f.checked.id,{value:'Done'},f.user),/Delivered/);
  save([second.id]);
  assert.deepEqual(f.repo.statusRecord(a.id,f.user).column_requirements,{Checked:[first.id]});
  assert.deepEqual(f.point().column_requirements,{Checked:[second.id]});
  const column=f.repo.config().status_groups.find(group=>group.id===f.group.id).own_columns.find(c=>c.id===f.checked.id);
  assert.throws(()=>save([999999],[{...column,description:'Must not leak'}]),/projektu/);
  const config=f.repo.config().status_groups.find(group=>group.id===f.group.id);
  assert.notEqual(config.own_columns.find(c=>c.id===f.checked.id).description,'Must not leak');
  assert.deepEqual(config.execution_conditions.rules.column_requirement_ids,{Checked:[second.id]});
  assert.throws(()=>f.repo.saveStatusColumns(f.group.id,null,{expected_columns:config.own_columns,columns:[],
   expected_column_requirements:{Checked:[first.id]},column_requirements_by_id:{[f.checked.id]:[first.id]}},f.user),/zmienione/);
 }finally{f.close();}
});
test('default requirements can be edited in inherited layouts without changing the source or requiring a dependency edit',()=>{
 const f=fixture();try{
  const req=f.repo.saveCompletionRequirement(null,{name:'PLC available'});
  const subgroup=f.repo.saveStatusSubgroup(f.group.id,null,{name:'Inherited requirements'});
  const config=f.repo.config().status_groups.find(group=>group.id===f.group.id).subgroups.find(s=>s.id===subgroup.id);
  f.repo.saveStatusColumns(f.group.id,subgroup.id,{expected_columns:config.columns,columns:[],expected_column_requirements:{},column_requirements_by_id:{[f.checked.id]:[req.id]}},f.user);
  assert.deepEqual(f.repo.statusConditions('group',f.group.id).rules.column_requirement_ids,{});
  assert.deepEqual(f.point({status_subgroup_id:subgroup.id}).column_requirements,{Checked:[req.id]});
 }finally{f.close();}
});

test('missing same-row prerequisites automatically block only the dependent subpoints and unblock each row independently',()=>{
 const f=fixture();try{
  const approved=f.repo.saveStatusColumn(f.group.id,null,null,{name:'Approved',column_role:'subpoint',field_type:'status',include_in_progress:1});
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered'],Approved:['Delivered','Checked']}});
  const first=f.point(),second=f.point();
  for(const point of [first,second]){
   assert.equal(point.matrix_values[f.checked.id],'Blocked');assert.equal(point.matrix_values[approved.id],'Blocked');
   assert.equal(point.automatic_cell_blocks[f.checked.id].previous_value,'Never checked');assert.equal(point.status,'Blocked');
  }
  assert.throws(()=>f.repo.saveStatusCell(first.id,approved.id,{value:'Done'},f.user),/Delivered.*Checked/);
  let saved=f.repo.saveStatusCell(first.id,f.delivered.id,{value:'Done'},f.user);
  assert.equal(saved.matrix_values[f.checked.id],'Never checked');assert.equal(saved.matrix_values[approved.id],'Blocked');
  saved=f.repo.saveStatusCell(first.id,f.checked.id,{value:'Done'},f.user);
  assert.equal(saved.matrix_values[approved.id],'Never checked');assert.deepEqual(saved.automatic_cell_blocks,{});
  assert.equal(f.repo.statusRecord(second.id,f.user).matrix_values[f.checked.id],'Blocked');
  f.repo.saveStatusCell(first.id,approved.id,{value:'Done'},f.user);
  assert.throws(()=>f.repo.saveStatusCell(first.id,f.checked.id,{value:'Ready to test'},f.user),/cofnij.*Approved/);
 }finally{f.close();}
});
test('automatic cell blocks restore the prior work state, preserve manual blocks, and keep requirement tags informational',()=>{
 const f=fixture();try{
  const req=f.repo.saveCompletionRequirement(null,{name:'Documentation available'});
  const running=f.point(),manual=f.point();
  f.repo.saveStatusCell(running.id,f.checked.id,{value:'In progress'},f.user);
  f.repo.saveStatusCell(manual.id,f.checked.id,{value:'Blocked',status_change_comment:'Manual stop for review'},f.user);
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']},column_requirement_ids:{Delivered:[req.id]}});
  assert.equal(f.repo.statusRecord(running.id,f.user).matrix_values[f.checked.id],'Blocked');
  assert.equal(f.repo.statusRecord(running.id,f.user).automatic_cell_blocks[f.checked.id].previous_value,'In progress');
  assert.deepEqual(f.repo.statusRecord(manual.id,f.user).automatic_cell_blocks,{});
  const unlocked=f.repo.saveStatusCell(running.id,f.delivered.id,{value:'Done'},f.user);
  assert.equal(unlocked.matrix_values[f.checked.id],'In progress');
  f.repo.saveStatusCell(manual.id,f.delivered.id,{value:'Done'},f.user);
  assert.equal(f.repo.statusRecord(manual.id,f.user).matrix_values[f.checked.id],'Blocked');
  const tagged=f.point();assert.deepEqual(tagged.column_requirements,{Delivered:[req.id]});assert.equal(tagged.matrix_values[f.delivered.id],'Never checked');
  const history=f.repo.history({types:['status']},f.user).filter(item=>item.entity_id===running.id);
  assert.ok(history.some(item=>item.changes.automatic_cell_blocks));
  f.save('group',f.group.id,{});
  assert.equal(f.repo.statusRecord(tagged.id,f.user).matrix_values[f.checked.id],'Never checked');
  assert.equal(f.repo.statusRecord(manual.id,f.user).matrix_values[f.checked.id],'Blocked');
 }finally{f.close();}
});
test('startup backfill and project backups preserve automatic block ownership and do not duplicate migration history',()=>{
 const f=fixture();try{
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  const point=f.point();
  const sql=new DatabaseSync(f.path);
  try{sql.exec("UPDATE status_cell_values SET value='Never checked',dependency_blocked=0,dependency_previous_value='';ALTER TABLE status_cell_values DROP COLUMN dependency_previous_value;ALTER TABLE status_cell_values DROP COLUMN dependency_blocked;DELETE FROM schema_migrations WHERE id IN ('079-status-cell-dependency-blocking','080-status-cell-dependency-backfill')");}finally{sql.close();}
  const reopened=openDatabase(f.path);
  let auditCount;
  try{
   const actual=reopened.statusRecord(point.id,f.user);assert.equal(actual.matrix_values[f.checked.id],'Blocked');
   assert.equal(actual.automatic_cell_blocks[f.checked.id].previous_value,'Never checked');
   const backup=reopened.projectBackup();reopened.restoreProjectBackup(backup);
   assert.equal(reopened.statusRecord(point.id,f.user).automatic_cell_blocks[f.checked.id].previous_value,'Never checked');
   const check=new DatabaseSync(f.path);try{auditCount=check.prepare('SELECT COUNT(*) count FROM audit_log').get().count;}finally{check.close();}
  }finally{reopened.close();}
  const again=openDatabase(f.path);try{
   const check=new DatabaseSync(f.path);try{assert.equal(check.prepare('SELECT COUNT(*) count FROM audit_log').get().count,auditCount);}finally{check.close();}
   assert.equal(again.saveStatusCell(point.id,f.delivered.id,{value:'Done'},f.user).matrix_values[f.checked.id],'Never checked');
  }finally{again.close();}
 }finally{f.close();}
});

test('changing an inherited layout clears hidden automatic blocks without seeding new fields with the old blocked aggregate',()=>{
 const f=fixture();try{
  const subgroup=f.repo.saveStatusSubgroup(f.group.id,null,{name:'Changing layout'});
  f.save('subgroup',subgroup.id,{column_dependencies:{Checked:['Delivered']}});
  const point=f.point({status_subgroup_id:subgroup.id});assert.equal(point.matrix_values[f.checked.id],'Blocked');
  const other=f.repo.saveStatusColumn(f.group.id,subgroup.id,null,{name:'Different check',field_type:'status',column_role:'subpoint',include_in_progress:1});
  const actual=f.repo.statusRecord(point.id,f.user);
  assert.deepEqual(actual.automatic_cell_blocks,{});assert.equal(actual.matrix_values[other.id],'Never checked');assert.equal(actual.matrix_values[f.checked.id],'Never checked');
 }finally{f.close();}
});

test('copying boards and duplicating points preserve automatic block semantics rather than turning them into manual blocks',()=>{
 const f=fixture();try{
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  const source=f.point();
  const duplicate=f.point({duplicate_source_id:source.id,current_note:'An independent copy',matrix_values:source.matrix_values});
  assert.equal(duplicate.automatic_cell_blocks[f.checked.id].previous_value,'Never checked');
  assert.equal(f.repo.saveStatusCell(duplicate.id,f.delivered.id,{value:'Done'},f.user).matrix_values[f.checked.id],'Never checked');
  const board=f.repo.saveStatusBoard(null,{name:'Automatic block copy',source_board_id:f.group.board_id,copy_points:1},f.user);
  const group=f.repo.config().status_groups.find(group=>group.board_id===board.id&&group.name===f.group.name);
  const delivered=group.columns.find(column=>column.name==='Delivered'),checked=group.columns.find(column=>column.name==='Checked');
  const copied=f.repo.status('all',f.user,board.id).find(point=>point.matrix_values[checked.id]==='Blocked');
  assert.ok(copied);assert.equal(copied.automatic_cell_blocks[checked.id].previous_value,'Never checked');
  assert.equal(f.repo.saveStatusCell(copied.id,delivered.id,{value:'Done'},f.user).matrix_values[checked.id],'Never checked');
 }finally{f.close();}
});

test('workflow completion changes reconcile requirements from non-progress columns and renames preserve the paused work state',()=>{
 const f=fixture();try{
  const sourceState=f.repo.saveStatusWorkflowState(null,{label:'Source received',icon:'✓',included:1,counts_as_done:0});
  const pausedState=f.repo.saveStatusWorkflowState(null,{label:'Review underway',icon:'↻',included:1,counts_as_done:0});
  f.repo.saveStatusColumn(f.group.id,null,f.delivered.id,{...f.delivered,include_in_progress:0});
  const point=f.point();
  f.repo.saveStatusCell(point.id,f.delivered.id,{value:sourceState.value},f.user);
  f.repo.saveStatusCell(point.id,f.checked.id,{value:pausedState.value},f.user);
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  assert.equal(f.repo.statusRecord(point.id,f.user).matrix_values[f.checked.id],'Blocked');
  const renamed=f.repo.saveStatusWorkflowState(pausedState.id,{...pausedState,label:'Review in progress'},f.user);
  assert.equal(f.repo.statusRecord(point.id,f.user).automatic_cell_blocks[f.checked.id].previous_value,renamed.value);
  f.repo.saveStatusWorkflowState(sourceState.id,{...sourceState,counts_as_done:1},f.user);
  assert.equal(f.repo.statusRecord(point.id,f.user).matrix_values[f.checked.id],renamed.value);
  assert.deepEqual(f.repo.statusRecord(point.id,f.user).automatic_cell_blocks,{});
 }finally{f.close();}
});

test('unmet same-row requirements reject every hidden status change and preserve the paused state',()=>{
 const f=fixture();try{
  f.save('group',f.group.id,{column_dependencies:{Checked:['Delivered']}});
  const row=f.point(),before=f.repo.statusRecord(row.id,f.user);
  for(const value of ['In progress','Ready to test','Never checked','NOK / Retest required','Done','N/A']){
   assert.throws(()=>f.repo.saveStatusCell(row.id,f.checked.id,{value,status_change_comment:'Attempt'},f.user),/Delivered/);
   const fresh=f.repo.statusRecord(row.id,f.user);
   assert.equal(fresh.matrix_values[f.checked.id],'Blocked');
   assert.deepEqual(fresh.automatic_cell_blocks,before.automatic_cell_blocks);
   assert.equal(fresh.updated_at,before.updated_at);
  }
  assert.throws(()=>f.repo.saveStatus(row.id,{...before,status:'In progress'},f.user),/Delivered/);
  f.repo.saveStatusCell(row.id,f.delivered.id,{value:'Done'},f.user);
  assert.equal(f.repo.statusRecord(row.id,f.user).matrix_values[f.checked.id],'Never checked');
  const result=f.repo.saveStatusCell(row.id,f.checked.id,{value:'In progress'},f.user);
  assert.equal(result.matrix_values[f.checked.id],'In progress');
  assert.ok(f.repo.history({types:['status_config'],limit:100},f.user).some(entry=>JSON.stringify(entry.changes).includes('operation_rejected')));
 }finally{f.close();}
});
