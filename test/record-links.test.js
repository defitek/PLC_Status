import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {openDatabase} from '../database.js';

function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'plc-record-links-'));
 process.env.APP_USER='link-admin';process.env.APP_PASSWORD='link-password';process.env.SEED_DEMO_DATA='false';
 const path=join(directory,'db.sqlite');const repo=openDatabase(path);
 t.after(()=>{repo.close();rmSync(directory,{recursive:true,force:true});});
 const user=repo.me(repo.authenticate('link-admin').id);
 const plc=repo.saveController(null,{leaf_code:'LINKS'});
 const group=repo.saveStatusGroup(null,{name:'Documents'});
 return {repo,user,plc,group,path};
}

test('all six record types have stable distinct links, copies new links, and deleted links never follow reused integer ids',t=>{
 const {repo,user,plc,group}=fixture(t);
 const task=repo.saveTask(null,{controller:plc.code,title:'Original'},user);
 const rows={
  status:repo.saveStatus(null,{controller:plc.code,status_group_id:group.id,function_detail:'Document'},user),
  task,
  point:repo.savePoint(null,{controller:plc.code,title:'Open point'},user),
  goal:repo.saveGoal(null,{controller:plc.code,title:'Milestone'},user),
  note:repo.saveNote(null,{note_date:'2026-12-08',shift:'Dzień',title:'Handover',content:'Note'},user),
  meeting:repo.saveProjectMeeting(null,{title:'Briefing',items:[{entity_type:'task',entity_id:task.id}]},user)
 };
 const ids=new Set();
 for(const [type,row] of Object.entries(rows)){
  const link=repo.recordLink(type,row.id,user);assert.match(link.public_id,/^[a-f0-9]{32}$/);
  assert.ok(!ids.has(link.public_id));ids.add(link.public_id);
  const resolved=repo.resolveRecordLink(link.public_id,user);
  assert.equal(resolved.entity_type,type);assert.equal(resolved.record.id,row.id);
  assert.equal(resolved.project_id,user.current_project.id);
 }
 const original=repo.recordLink('task',task.id,user);
 repo.saveTask(task.id,{...task,title:'Renamed'},user);
 assert.equal(repo.recordLink('task',task.id,user).public_id,original.public_id);
 const copy=repo.saveTask(null,{...task,title:'Copy'},user);
 assert.notEqual(repo.recordLink('task',copy.id,user).public_id,original.public_id);
 const deletedLink=repo.recordLink('task',copy.id,user);
 repo.deleteTask(copy.id,user);
 const next=repo.saveTask(null,{controller:plc.code,title:'New task after deletion'},user);
 assert.notEqual(repo.recordLink('task',next.id,user).public_id,deletedLink.public_id);
 assert.throws(()=>repo.resolveRecordLink(deletedLink.public_id,user),/usunięty/);
});

test('backup restore preserves links, old backups receive identities and registry failures roll back the restore',t=>{
 const {repo,user,plc,path}=fixture(t);
 const task=repo.saveTask(null,{controller:plc.code,title:'Backup record'},user);
 const link=repo.recordLink('task',task.id,user);
 const backup=repo.projectBackup();
 repo.deleteTask(task.id,user);repo.restoreProjectBackup(backup);
 assert.equal(repo.resolveRecordLink(link.public_id,user).record.title,'Backup record');
 const invalid=structuredClone(backup);invalid.tables.record_links.find(row=>row.entity_type==='task').entity_id=999999;
 assert.throws(()=>repo.restoreProjectBackup(invalid),/backupu/);
 assert.equal(repo.resolveRecordLink(link.public_id,user).record.title,'Backup record');
 const legacy=structuredClone(backup);delete legacy.tables.record_links;repo.restoreProjectBackup(legacy);
 assert.match(repo.recordLink('task',task.id,user).public_id,/^[a-f0-9]{32}$/);
 const sql=new DatabaseSync(path);
 try{
  const record=repo.recordLink('task',task.id,user);
  assert.equal(sql.prepare("SELECT count(*) n FROM record_links WHERE entity_type='task'").get().n,1);
  assert.equal(sql.prepare("SELECT count(*) n FROM schema_migrations WHERE id='081-record-links'").get().n,1);
  assert.equal(repo.recordLink('task',task.id,user).public_id,record.public_id);
 }finally{sql.close();}
});

test('links enforce project membership and ordinary users see only published briefing snapshots',t=>{
 const {repo,user,plc}=fixture(t);
 const worker=repo.saveUser(null,{username:'link-worker',display_name:'Worker',password:'worker-password',project_role:'user'});
 const workerUser=repo.me(worker.id,user.current_project.id);
 const task=repo.saveTask(null,{controller:plc.code,title:'Public work'},user);
 const meeting=repo.saveProjectMeeting(null,{title:'Published version',items:[{entity_type:'task',entity_id:task.id}]},user);
 const link=repo.recordLink('meeting',meeting.id,user);
 assert.throws(()=>repo.resolveRecordLink(link.public_id,workerUser),/udostępniona/);
 repo.publishProjectMeeting(meeting.id,user);
 repo.saveProjectMeeting(meeting.id,{...meeting,title:'Secret draft revision'},user);
 assert.equal(repo.resolveRecordLink(link.public_id,workerUser).record.title,'Published version');
 assert.equal(repo.resolveRecordLink(link.public_id,user).record.title,'Secret draft revision');
 const other=repo.saveProject(null,{code:'FORGN',name:'Private project',active:1});
 const foreign=repo.withProject(other.id,()=>{
  const account=repo.me(user.id,other.id),controller=repo.saveController(null,{leaf_code:'OTHER'});
  const item=repo.saveTask(null,{controller:controller.code,title:'Private task'},account);
  return repo.recordLink('task',item.id,account);
 });
 assert.throws(()=>repo.resolveRecordLink(foreign.public_id,repo.me(worker.id)),/dostępu/);
 assert.equal(repo.resolveRecordLink(foreign.public_id,repo.me(user.id)).record.title,'Private task');
 assert.throws(()=>repo.recordLink('task',foreign.entity_id,user),/niedostępny/);
});

test('migration backfills existing records once and remains safe to retry after installation',async t=>{
 const {repo,user,plc,path}=fixture(t);
 const task=repo.saveTask(null,{controller:plc.code,title:'Existing before migration'},user);
 const sql=new DatabaseSync(path);
 try{
  const {migrateRecordLinks}=await import('../database/record-links.js');
  for(const type of ['status','task','point','note','goal','meeting'])sql.exec(`DROP TRIGGER record_link_${type}_insert;DROP TRIGGER record_link_${type}_delete;`);
  sql.exec('DROP TABLE record_links');
  migrateRecordLinks(sql);
  const link=repo.recordLink('task',task.id,user);
  assert.equal(repo.resolveRecordLink(link.public_id,user).record.id,task.id);
  migrateRecordLinks(sql);
  assert.equal(repo.recordLink('task',task.id,user).public_id,link.public_id);
  assert.equal(sql.prepare("SELECT count(*) n FROM record_links WHERE entity_type='task'").get().n,1);
 }finally{sql.close();}
});
