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
 const fixture={repo};
 t.after(()=>{fixture.repo?.close();rmSync(directory,{recursive:true,force:true});});
 const user=repo.me(repo.authenticate('link-admin').id);
 const plc=repo.saveController(null,{leaf_code:'LINKS'});
 const group=repo.saveStatusGroup(null,{name:'Documents'});
 return Object.assign(fixture,{user,plc,group,path});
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

test('startup migration preserves orphaned legacy records without issuing links or violating project foreign keys',async t=>{
 const fixtureData=fixture(t),{repo,user,plc,group,path}=fixtureData;
 const task=repo.saveTask(null,{controller:plc.code,title:'Valid task'},user);
 const records={
  status:repo.saveStatus(null,{controller:plc.code,status_group_id:group.id,function_detail:'Valid document'},user),
  task,
  point:repo.savePoint(null,{controller:plc.code,title:'Valid open point'},user),
  goal:repo.saveGoal(null,{controller:plc.code,title:'Valid milestone'},user),
  note:repo.saveNote(null,{title:'Valid handover',note_date:'2026-12-08',shift:'Dzień',content:'Fictitious content'},user),
  meeting:repo.saveProjectMeeting(null,{title:'Valid briefing',items:[]},user)
 };
 const tables={status:'status_items',task:'tasks',point:'open_points',goal:'goals',note:'daily_notes',meeting:'project_meetings'};
 const sql=new DatabaseSync(path),orphans=new Map();
 try{
  // Simulate records left by an older database with FK enforcement disabled.
  sql.exec('PRAGMA foreign_keys=OFF');
  for(const type of Object.keys(tables))sql.exec(`DROP TRIGGER record_link_${type}_insert;DROP TRIGGER record_link_${type}_delete;`);
  sql.exec("DROP TABLE record_links;DELETE FROM schema_migrations WHERE id='081-record-links'");
  const guards=sql.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('status_items','tasks','open_points','goals','daily_notes','project_meetings')").all();
  for(const guard of guards)sql.exec(`DROP TRIGGER ${guard.name}`);
  for(const[type,table]of Object.entries(tables)){
   const source=sql.prepare(`SELECT * FROM ${table} WHERE id=?`).get(records[type].id);
   for(const name of ['test_id','issue_id'])if(source[name])source[name]+='-orphan';
   const columns=Object.keys(source).filter(name=>name!=='id');
   const id=Number(sql.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...columns.map(name=>name==='project_id'?987654:source[name])).lastInsertRowid);
   orphans.set(type,{...source,id,project_id:987654});
  }
  for(const guard of guards)sql.exec(guard.sql);
 }finally{sql.close();}
 repo.close();fixtureData.repo=null;
 const warnings=[];t.mock.method(console,'warn',(...args)=>warnings.push(args.join(' ')));
 fixtureData.repo=openDatabase(path);
 const reopened=fixtureData.repo,read=new DatabaseSync(path);
 try{
  read.exec('PRAGMA foreign_keys=ON');
  for(const[type,table]of Object.entries(tables)){
   const link=reopened.recordLink(type,records[type].id,user);
   assert.equal(reopened.resolveRecordLink(link.public_id,user).record.id,records[type].id);
   assert.deepEqual({...read.prepare(`SELECT * FROM ${table} WHERE id=?`).get(orphans.get(type).id)},orphans.get(type));
   assert.equal(read.prepare('SELECT count(*) n FROM record_links WHERE entity_type=? AND entity_id=?').get(type,orphans.get(type).id).n,0);
  }
  assert.equal(read.prepare('SELECT count(*) n FROM record_links WHERE project_id=987654').get().n,0);
  assert.equal(read.prepare('PRAGMA foreign_key_check(record_links)').all().length,0);
  assert.equal(read.prepare("SELECT count(*) n FROM schema_migrations WHERE id='081-record-links'").get().n,1);
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/record-links/);
  assert.doesNotMatch(warnings[0],/Fictitious|Valid document|Valid task/);
  // Trigger guards remain strict for any future write to an invalid project.
  read.exec('PRAGMA foreign_keys=ON');
  assert.throws(()=>read.prepare("INSERT INTO project_meetings(project_id,title,meeting_date) VALUES(987654,'Invalid new briefing','2026-12-08')").run(),/FOREIGN KEY/);
 }finally{read.close();}
});

test('link authorization reloads current database permissions instead of trusting cached or supplied roles',t=>{
 const {repo,user,plc}=fixture(t),projectId=user.current_project.id;
 const worker=repo.saveUser(null,{username:'revoked-link-user',display_name:'Revoked link user',password:'worker-password',project_role:'moderator'});
 const manager=repo.me(worker.id,projectId);
 const task=repo.saveTask(null,{controller:plc.code,title:'Restricted record'},user);
 const link=repo.recordLink('task',task.id,user);
 const meeting=repo.saveProjectMeeting(null,{title:'Manager-only draft',items:[]},user);
 const meetingLink=repo.recordLink('meeting',meeting.id,user);
 assert.equal(repo.resolveRecordLink(meetingLink.public_id,manager).record.id,meeting.id);
 repo.saveUser(worker.id,{project_role:'user'});
 assert.throws(()=>repo.resolveRecordLink(meetingLink.public_id,manager),error=>error.statusCode===404);
 assert.throws(()=>repo.recordLink('meeting',meeting.id,{...manager,role:'system_admin'}),error=>error.statusCode===404);
 assert.equal(repo.resolveRecordLink(link.public_id,manager).record.id,task.id,'ordinary members can still read work records');
 repo.saveUser(worker.id,{project_active:0});
 for(const actor of [manager,{...manager,role:'system_admin',projects:user.projects}]){
  assert.throws(()=>repo.recordLink('task',task.id,actor),error=>error.statusCode===404);
  assert.throws(()=>repo.resolveRecordLink(link.public_id,actor),error=>error.statusCode===404);
 }
 repo.saveUser(worker.id,{project_active:1,active:0});
 assert.throws(()=>repo.resolveRecordLink(link.public_id,manager),error=>error.statusCode===404);
 assert.throws(()=>repo.resolveRecordLink(link.public_id,null),error=>error.statusCode===404);
 assert.throws(()=>repo.recordLink('task',task.id,null),error=>error.statusCode===404);
 repo.saveProject(projectId,{...user.current_project,active:0});
 assert.throws(()=>repo.resolveRecordLink(link.public_id,user),error=>error.statusCode===404);
});
