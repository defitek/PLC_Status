import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, verifyPassword } from '../database.js';

function temporaryDatabase() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-hub-v3-'));
  process.env.APP_USER = 'admin';
  process.env.APP_PASSWORD = 'test-password';
  return { directory, path: join(directory, 'test.db') };
}

test('Clearing a foreign project day records one deletion and preserves undo and repeated real changes', () => {
  const temporary=temporaryDatabase();const repository=openDatabase(temporary.path);
  const sql=new DatabaseSync(temporary.path);
  try {
    const admin=repository.me(repository.authenticate('admin').id);
    const worker=repository.saveUser(null,{username:'history-delete',display_name:'History Delete',password:'test-password',project_role:'user',planner_enabled:1});
    const other=repository.saveProject(null,{code:'HIST',name:'History project',active:1});
    repository.withProject(other.id,()=>repository.saveUser(worker.id,{project_active:1,project_role:'user',planner_enabled:1}));
    const date='2034-01-03';
    repository.createPlannerCrossProjectRequests({target_project_id:other.id,items:[{user_id:worker.id,plan_date:date,entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Noc'}],replace_all:1}]},admin);
    const removed=repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[],clear_all_projects:1},admin);
    assert.equal(sql.prepare("SELECT COUNT(*) count FROM planner_day_history WHERE user_id=? AND action='delete'").get(worker.id).count,1);
    const columns='project_id,user_id,plan_date,action,before_json,after_json,changes_json,changed_by,created_at';
    sql.exec(`INSERT INTO planner_day_history(${columns}) SELECT ${columns} FROM planner_day_history WHERE id=${removed.undo_history_id}`);
    assert.equal(repository.plannerDayHistory(worker.id,date,admin).filter(row=>row.action==='delete').length,1,'legacy identical adjacent entries are displayed once');
    repository.restorePlannerDayChange(removed.undo_history_id,admin);
    assert.ok(repository.planner(date,date,admin).cross_project_entries.some(entry=>entry.user_id===worker.id));
    repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[],clear_all_projects:1},admin);
    assert.equal(repository.plannerDayHistory(worker.id,date,admin).filter(row=>row.action==='delete').length,2,'a real second deletion after undo remains visible');
  } finally {sql.close();repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('Planner cell paste replaces complete days, rolls back a failed set, supports undo and keeps RAW private', () => {
  const temporary = temporaryDatabase(); const repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    const worker = repository.saveUser(null, { username: 'paste-worker', display_name: 'Paste Worker', password: 'test-password', project_role: 'user', planner_enabled: 1 });
    const other = repository.saveProject(null, { code: 'PASTE', name: 'Paste project', active: 1 });
    repository.withProject(other.id, () => repository.saveUser(worker.id, { project_active: 1, project_role: 'user', planner_enabled: 1 }));
    const work = { activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', allocated_hours: 6.5 };
    const day = date => ({ user_id: worker.id, plan_date: date, entries: [work] });
    repository.savePlannerDay({ ...day('2034-01-03'), entries: [work, { activity_type: 'transport', duration_hours: 1.5 }] }, admin);
    repository.createPlannerCrossProjectRequests({ target_project_id: other.id, items: [{ ...day('2034-01-04'), replace_all: 1 }] }, admin);
    const before = repository.planner('2034-01-03', '2034-01-05', admin);
    assert.throws(() => repository.pastePlannerCells({ items: [day('2034-01-03'), { ...day('2034-01-04'), copied_project_days: [{ project_id: 999999, entries: [work] }] }] }, admin), /nie istnieje/);
    assert.deepEqual(repository.planner('2034-01-03', '2034-01-05', admin).entries, before.entries, 'a failed set preserves the first day and transport');
    assert.deepEqual(repository.planner('2034-01-03', '2034-01-05', admin).cross_project_entries, before.cross_project_entries);
    const saved = repository.pastePlannerCells({ items: [day('2034-01-03'), day('2034-01-04')] }, admin);
    assert.equal(saved.updated, 2);
    const after = repository.planner('2034-01-03', '2034-01-05', admin);
    assert.equal(after.entries.filter(entry => entry.user_id === worker.id).length, 2);
    assert.equal(after.cross_project_entries.filter(entry => entry.user_id === worker.id).length, 0, 'full-cell paste replaces foreign projects too');
    for (const id of [...saved.undo_history_ids].reverse()) repository.restorePlannerDayChange(id, admin);
    const restored = repository.planner('2034-01-03', '2034-01-05', admin);
    const shape = data => [...data.entries, ...data.cross_project_entries].filter(entry => entry.user_id === worker.id).map(entry => [entry.project_id, entry.plan_date, entry.transport_mode, entry.allocated_hours, entry.duration_hours]).sort();
    assert.deepEqual(shape(restored), shape(before));
    const raw = repository.createPlannerRawPlan({ name: 'Paste RAW', from_date: '2034-01-03', to_date: '2034-01-04' }, admin);
    repository.pastePlannerCells({ items: [{ ...day('2034-01-04'), entries: [], absence_type: 'vacation' }] }, admin, raw.id);
    assert.ok(repository.plannerRawData(raw.id, '2034-01-04', '2034-01-04', admin).absences.some(item => item.user_id === worker.id));
    assert.deepEqual(shape(repository.planner('2034-01-03', '2034-01-05', admin)), shape(before));
    assert.throws(() => repository.pastePlannerCells({ items: [day('2034-01-03'), day('2034-01-05')] }, admin, raw.id), /zakresu planu RAW/);
    assert.equal(repository.plannerRawData(raw.id, '2034-01-03', '2034-01-03', admin).entries.filter(entry => entry.user_id === worker.id).length, 2, 'RAW also rolls back the complete set');
  } finally { repository.close(); rmSync(temporary.directory, { recursive: true, force: true }); }
});

test('Planner snapshots compare production without writes, restore a selected range and are scoped when deleted', () => {
  const temporary=temporaryDatabase();const repository=openDatabase(temporary.path);
  try{
    const admin=repository.me(repository.authenticate('admin').id);
    const worker=repository.saveUser(null,{username:'snapshot-compare',display_name:'Snapshot Compare',password:'test-password',project_role:'user',planner_enabled:1});
    const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',allocated_hours:8,note:'Snapshot baseline'};
    for(const date of ['2034-01-03','2034-01-04'])repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[work],overtime_raw_balance_override:1,adjustment_note:'Saldo snapshotu'},admin);
    const other=repository.projects().find(project=>project.id!==admin.current_project.id);
    repository.checkinPlanner(admin);
    repository.withProject(other.id,()=>{
      repository.saveUser(worker.id,{project_active:1,project_role:'user',planner_enabled:1});
      repository.savePlannerDay({user_id:worker.id,plan_date:'2034-01-03',entries:[{activity_type:'transport',duration_hours:2}]},admin);
      repository.checkinPlanner(admin);
    });
    const snapshot=repository.createPlannerSnapshot({year:2034,quarter:1,name:'Comparison'},admin);
    assert.equal(repository.comparePlannerSnapshot(snapshot.id).changes.length,0);
    for(const date of ['2034-01-03','2034-01-04'])repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[{...work,note:'Production change'}],overtime_raw_balance_override:5,adjustment_note:'Saldo produkcyjne'},admin);
    repository.checkinPlanner(admin);
    const comparison=repository.comparePlannerSnapshot(snapshot.id);
    assert.equal(comparison.changes.length,2);assert.ok(comparison.changes.every(change=>change.before.includes('Snapshot baseline')&&change.after.includes('Production change')));
    assert.equal(Boolean(repository.planner('2034-01-03','2034-01-04',admin).planner_lock),false);
    repository.restorePlannerSnapshot(snapshot.id,{from:'2034-01-03',to:'2034-01-03'},admin);
    assert.deepEqual(repository.comparePlannerSnapshot(snapshot.id).changes.map(change=>change.plan_date),['2034-01-04']);
    assert.equal(repository.planner('2034-01-03','2034-01-04',admin).time_adjustments.find(item=>item.user_id===worker.id&&item.plan_date==='2034-01-03').overtime_raw_balance_override,1);
    assert.throws(()=>repository.restorePlannerSnapshot(snapshot.id,{from:'invalid'},admin),/prawidłowy zakres/);
    repository.withProject(other.id,()=>{assert.throws(()=>repository.comparePlannerSnapshot(snapshot.id),/Nie znaleziono/);assert.throws(()=>repository.deletePlannerSnapshot(snapshot.id),/Nie znaleziono/);});
    repository.restorePlannerSnapshot(snapshot.id,{},admin);
    assert.equal(repository.comparePlannerSnapshot(snapshot.id).changes.length,0);
    repository.deletePlannerSnapshot(snapshot.id);assert.throws(()=>repository.comparePlannerSnapshot(snapshot.id),/Nie znaleziono/);
    assert.ok(repository.planner('2034-01-03','2034-01-03',admin).entries.some(entry=>entry.user_id===worker.id),'deleting the snapshot leaves production unchanged');
  }finally{repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('Planner persists explicit activity order through foreign projects, undo, RAW, snapshots and same-place drops', () => {
  const temporary=temporaryDatabase();let repository=openDatabase(temporary.path);
  try{
    const admin=repository.me(repository.authenticate('admin').id);
    const worker=repository.saveUser(null,{username:'ordered-planner',display_name:'Ordered Planner',password:'test-password',project_role:'user',planner_enabled:1});
    const other=repository.saveProject(null,{code:'ORDER',name:'Ordered project',active:1});
    repository.withProject(other.id,()=>repository.saveUser(worker.id,{project_active:1,project_role:'user',planner_enabled:1}));
    const date='2033-01-04';const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',allocated_hours:4};
    const transport={activity_type:'transport',duration_hours:1};
    repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[{...work,activity_order:0},{...transport,activity_order:2}]},admin);
    repository.createPlannerCrossProjectRequests({target_project_id:other.id,items:[{user_id:worker.id,plan_date:date,entries:[{...work,activity_order:1}],replace_all:1}]},admin);
    const order=data=>[...data.entries,...data.cross_project_entries].filter(row=>row.user_id===worker.id).sort((a,b)=>a.activity_order-b.activity_order).map(row=>row.transport_mode==='transport_only'?'T':row.project_id);
    assert.deepEqual(order(repository.planner(date,date,admin)),[1,other.id,'T']);
    const saved=repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[{...transport,activity_order:0},{...work,activity_order:2}]},admin);
    assert.deepEqual(order(repository.planner(date,date,admin)),['T',other.id,1]);
    repository.restorePlannerDayChange(saved.undo_history_id,admin);
    assert.deepEqual(order(repository.planner(date,date,admin)),[1,other.id,'T']);
    const raw=repository.createPlannerRawPlan({name:'Explicit order',from_date:date,to_date:date},admin);
    assert.deepEqual(order(repository.plannerRawData(raw.id,date,date,admin)),[1,other.id,'T']);
    repository.savePlannerRawDay(raw.id,{user_id:worker.id,plan_date:date,entries:[{...transport,activity_order:0},{...work,activity_order:1}]},admin);
    repository.savePlannerRawDay(raw.id,{target_project_id:other.id,user_id:worker.id,plan_date:date,entries:[{...work,activity_order:2}]},admin);
    assert.deepEqual(order(repository.plannerRawData(raw.id,date,date,admin)),['T',1,other.id]);
    repository.publishPlannerRawPlan(raw.id,{notify_users:0},admin);
    assert.deepEqual(order(repository.planner(date,date,admin)),['T',1,other.id]);
    const snapshot=repository.createPlannerSnapshot({year:2033,quarter:1,name:'Explicit order'},admin);
    repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[{...work,activity_order:0},{...transport,activity_order:3}]},admin);
    repository.restorePlannerSnapshot(snapshot.id,{from:date,to:date},admin);
    assert.deepEqual(order(repository.planner(date,date,admin)),['T',1,other.id]);
    repository.checkinPlanner(admin);
    const before=repository.planner(date,date,admin);
    const entry=before.entries.find(row=>row.user_id===worker.id);
    for(const copy of [0,1]){
      repository.movePlannerEntry({entry_id:entry.id,target_user_id:worker.id,target_date:date,copy},admin);
      repository.movePlannerDay({source_user_id:worker.id,source_date:date,target_user_id:worker.id,target_date:date,copy},admin);
    }
    const after=repository.planner(date,date,admin);
    assert.equal(Boolean(after.planner_lock),false,'same-place drops must not acquire the project lock');
    assert.deepEqual(after.history_counts,before.history_counts);assert.deepEqual(after.information_queue,before.information_queue);
    assert.deepEqual(after.entries,before.entries);
    repository.close();repository=openDatabase(temporary.path);
    assert.deepEqual(order(repository.planner(date,date,admin)),['T',1,other.id],'a restart does not reset the saved order');
  }finally{repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('Planner sums flexible project allocations in production and RAW, independently of transport and configured defaults', () => {
  const temporary=temporaryDatabase();const repository=openDatabase(temporary.path);
  try{
    const admin=repository.me(repository.authenticate('admin').id);
    const worker=repository.saveUser(null,{username:'flexible-hours',display_name:'Flexible Hours',password:'test-password',project_role:'user',planner_enabled:1});
    const foreign=repository.saveProject(null,{code:'FLEX',name:'Flexible project',active:1});
    repository.withProject(foreign.id,()=>repository.saveUser(worker.id,{project_active:1,project_role:'user',planner_enabled:1}));
    const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień'};
    for(const date of ['2032-04-05','2032-04-06']){
      repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[{...work,allocated_hours:6.5},{activity_type:'transport',duration_hours:2}]},admin);
      repository.createPlannerCrossProjectRequests({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:date,entries:[{...work,allocated_hours:4}],replace_all:1}]},admin);
      const time=repository.planner(date,date,admin).time_details.details.find(row=>row.user_id===worker.id);
      assert.equal(time.actual_hours,10.5);assert.equal(time.travel_hours,2);assert.equal(time.project_hours.reduce((sum,row)=>sum+row.hours,0),10.5);
    }
    for(const hours of [1+17/60,13.25]){
      repository.savePlannerDay({user_id:worker.id,plan_date:'2032-04-07',entries:[{...work,allocated_hours:hours}]},admin);
      const time=repository.planner('2032-04-07','2032-04-07',admin).time_details.details.find(row=>row.user_id===worker.id);
      assert.ok(Math.abs(time.actual_hours-hours)<0.00001,'actual hours come from the work entries, not the standard');
    }
    const raw=repository.createPlannerRawPlan({name:'Flexible RAW',from_date:'2032-04-05',to_date:'2032-04-07'},admin);
    repository.savePlannerRawDay(raw.id,{user_id:worker.id,plan_date:'2032-04-05',entries:[{...work,allocated_hours:3},{activity_type:'transport',duration_hours:1.5}]},admin);
    const time=repository.plannerRawData(raw.id,'2032-04-05','2032-04-05',admin).time_details.details.find(row=>row.user_id===worker.id);
    assert.equal(time.actual_hours,7);assert.equal(time.travel_hours,1.5);
    assert.equal(repository.planner('2032-04-05','2032-04-05',admin).time_details.details.find(row=>row.user_id===worker.id).actual_hours,10.5,'RAW does not alter production hours');
  }finally{repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('global Planner vehicles migrate without losing assignments and survive deletion of their original project', () => {
  const temporary=temporaryDatabase();let repository=openDatabase(temporary.path);
  try{
    const admin=repository.me(repository.authenticate('admin').id);const original=repository.projects().find(row=>row.id===1);
    const other=repository.projects().find(row=>row.id!==original.id);
    const car=repository.savePlannerVehicle(null,{code:'T199',registration_number:'GLOBAL 199'});
    repository.withProject(other.id,()=>{
      assert.ok(repository.config().planner_vehicles.some(row=>row.id===car.id));
      repository.saveUser(admin.id,{project_active:1,project_role:'project_admin',planner_enabled:1});
      repository.savePlannerDay({user_id:admin.id,plan_date:'2032-04-05',entries:[{activity_type:'transport',duration_hours:2,vehicle_id:car.id}]},admin);
    });
    repository.close();repository=null;
    const legacy=new DatabaseSync(temporary.path);
    legacy.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE old_vehicles(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,code TEXT NOT NULL,registration_number TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(project_id,code),UNIQUE(project_id,registration_number)) STRICT;
      INSERT INTO old_vehicles SELECT * FROM planner_vehicles;DROP TABLE planner_vehicles;ALTER TABLE old_vehicles RENAME TO planner_vehicles;
      DELETE FROM schema_migrations WHERE id='067-global-planner-vehicles';`);legacy.close();
    repository=openDatabase(temporary.path);
    repository.deleteProject(original.id,{project_code:original.code,confirmation:`USUŃ ${original.code}`});
    repository.withProject(other.id,()=>{
      assert.ok(repository.config().planner_vehicles.some(row=>row.id===car.id));
      const transport=repository.planner('2032-04-05','2032-04-05',admin).entries.find(row=>row.vehicle_id===car.id);
      assert.equal(transport.transport_code,'T199');
    });
    repository.close();repository=null;
    const db=new DatabaseSync(temporary.path);
    assert.equal(db.prepare('PRAGMA foreign_key_list(planner_vehicles)').all().length,0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);db.close();
    repository=openDatabase(temporary.path);
    assert.ok(repository.config().planner_vehicles.some(row=>row.id===car.id));
  }finally{repository?.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('V3 supports overview, ordering, assignment, mentions, audit and deletion rules', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    assert.ok(verifyPassword('test-password', account.password_hash));
    assert.equal(repository.overview().controllers.length, 6);
    assert.equal(repository.status('all', admin).length, 100);
    assert.equal(repository.tasks('all', admin).length, 100);
    assert.equal(repository.points('all', admin).length, 100);
    assert.equal(repository.notes('all', null, null, admin).length, 100);
    assert.equal(repository.goals('all', admin).length, 20);

    const workerRecord = repository.saveUser(null, { username: 'worker', display_name: 'PLC Worker', password: 'secret123', role: 'user' });
    const worker = repository.me(workerRecord.id);
    const moderatorRecord = repository.saveUser(null, { username: 'moderator', display_name: 'Moderator', password: 'secret123', role: 'moderator' });
    assert.equal(moderatorRecord.role, 'moderator');

    const controllerIds = repository.controllers().map(item => item.id).reverse();
    repository.reorder('controllers', controllerIds);
    assert.deepEqual(repository.controllers().map(item => item.id), controllerIds);

    const category = repository.saveCategory('task', null, { name: 'Worker category' });
    const subcategory = repository.saveSubcategory('task', null, { category_id: category.id, name: 'Worker subcategory' });
    assert.equal(repository.config().task_categories.find(item => item.id === category.id).subcategories[0].id, subcategory.id);

    const task = repository.saveTask(null, {
      controller: 'HB522', title: 'Worker task', owner_user_id: worker.id, category: category.name,
      subcategory: subcategory.name, due_date: '2030-01-01', checklist: [{ text: 'Step', done: false }]
    }, worker);
    assert.equal(repository.tasks('all', worker).find(item => item.id === task.id).owner_name, 'PLC Worker');
    assert.equal(repository.audit('task', task.id)[0].action, 'create');

    repository.saveTask(task.id, { ...task, controller: 'UB512', title: 'Changed by admin', checklist: task.checklist }, admin);
    assert.match(repository.tasks('all', worker).find(item => item.id === task.id).controller_label, /UB512/);
    assert.throws(() => repository.deleteTask(task.id, worker), /Nie możesz usunąć/);

    const recurring = repository.saveTask(null, {
      controller: 'HB522', title: 'Recurring inspection', status: 'To do', due_date: '2026-10-04', recurrence_enabled: 1, recurrence_interval: 1, recurrence_unit: 'weeks'
    }, admin);
    const completedRecurring = repository.saveTask(recurring.id, { ...recurring, status: 'Done' }, admin);
    assert.ok(completedRecurring.recurrence_next_task_id);
    const nextRecurring = repository.tasks('all', admin).find(item => item.id === completedRecurring.recurrence_next_task_id);
    assert.equal(nextRecurring.status, 'To do');
    assert.equal(nextRecurring.due_date, '2026-10-11', 'the next deadline must be anchored to the previous deadline');
    assert.equal(nextRecurring.recurrence_interval, 1);
    const recurringCount = repository.tasks('all', admin).filter(item => item.title === 'Recurring inspection').length;
    repository.saveTask(recurring.id, { ...completedRecurring, status: 'Done' }, admin);
    assert.equal(repository.tasks('all', admin).filter(item => item.title === 'Recurring inspection').length, recurringCount, 'saving an already completed cycle must not create another task');
    const skippedRecurring = repository.skipRecurringTask(nextRecurring.id, admin);
    assert.equal(skippedRecurring.due_date, '2026-10-18');
    assert.equal(repository.tasks('all', admin).some(item => item.id === nextRecurring.id), false, 'skipping removes the current occurrence');
    const meetingRecurring = repository.saveTask(null, {
      controller: 'HB522', title: 'Meeting recurring inspection', status: 'To do', recurrence_enabled: 1, recurrence_interval: 3, recurrence_unit: 'days'
    }, admin);
    repository.saveProjectMeeting(null, {
      period_from: new Date().toISOString().slice(0, 10), period_to: new Date().toISOString().slice(0, 10), title: 'Recurring task meeting',
      items: [{ entity_type: 'task', entity_id: meetingRecurring.id, target_status: 'Done', item_status: 'decided' }]
    }, admin);
    const completedInMeeting = repository.tasks('all', admin).find(item => item.id === meetingRecurring.id);
    assert.ok(completedInMeeting.recurrence_next_task_id, 'completion during a meeting must start the next recurrence');

    const point = repository.savePoint(null, {
      controller: 'HB522', title: 'Mention worker', mentioned_user_ids: [worker.id], owner_user_id: admin.id
    }, admin);
    const note = repository.saveNote(null, {
      controller: 'HB522', content: 'Worker mentioned in shift note', shift: 'Noc', mentioned_user_ids: [worker.id], linked_point_id: point.id
    }, worker);
    const summary = repository.mySummary(worker);
    assert.ok(summary.points.some(item => item.id === point.id));
    assert.ok(summary.notes.some(item => item.id === note.id));
    repository.deleteNote(note.id, worker);
    assert.equal(repository.audit('note', note.id)[0].action, 'delete');

    const ownTask = repository.saveTask(null, { controller: 'HB522', title: 'Untouched own task' }, worker);
    repository.deleteTask(ownTask.id, worker);
    assert.equal(repository.audit('task', ownTask.id)[0].action, 'delete');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V20 supports hierarchical annotations, meeting priorities and review history', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    const controller = repository.controllers()[0];
    const task = repository.saveTask(null, { controller: controller.code, title: 'Retest drive', status: 'To do' }, admin);
    assert.throws(() => repository.saveTask(task.id, { ...task, status: 'NOK / Retest required' }, admin), /wymaga komentarza/);
    const retest = repository.saveTask(task.id, { ...task, status: 'NOK / Retest required', status_change_comment: 'Pomiar poza tolerancją' }, admin);
    assert.ok(retest.comments.some(comment => comment.content.includes('Pomiar poza tolerancją')));

    const area = repository.controllerGroups()[0];
    const annotation = repository.saveCalendarAnnotation(null, {
      title: 'Okno wsparcia', start_date: '2026-10-26', end_date: '2026-10-28', scope_refs: [`group:${area.id}`, `controller:${controller.id}`],
      background_color: '#12AB34', text_color: '#FFFFFF', description: 'Wsparcie dostawcy na obiekcie'
    }, admin);
    assert.equal(annotation.background_color, '#12ab34');
    assert.deepEqual(new Set(annotation.scope_refs), new Set([`group:${area.id}`, `controller:${controller.id}`]));
    const plannedAnnotation = repository.planner('2026-10-26', '2026-10-28', admin).annotations[0];
    assert.equal(plannedAnnotation.title, 'Okno wsparcia');
    assert.ok(plannedAnnotation.scope_labels.some(label => label.includes(area.name)));

    const source = repository.saveStatusGroup(null, { name: 'Napędy V19', description: 'Układ źródłowy' });
    const column = repository.saveStatusColumn(source.id, null, null, { name: 'Test kierunku', description: 'Potwierdź kierunek obrotów', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    const target = repository.saveStatusGroup(null, { name: 'Roboty V19' });
    repository.copyStatusLayoutElements({ source_group_id: source.id, target_group_id: target.id, mode: 'selected', column_ids: [column.id] });
    const copied = repository.config().status_groups.find(group => group.id === target.id).columns.find(item => item.name === column.name);
    assert.equal(copied.description, 'Potwierdź kierunek obrotów');
    const sourceSubgroup = repository.saveStatusSubgroup(source.id, null, { name: 'Podgrupa napędów' });
    const subgroupColumn = repository.saveStatusColumn(source.id, sourceSubgroup.id, null, { name: 'Potwierdzenie STO', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    repository.copyStatusLayoutElements({
      source_group_id: source.id, mode: 'new_group_selected', new_group_name: 'Napędy V19 — wybrane',
      element_refs: [`direct:${column.id}`, `subgroup:${sourceSubgroup.id}:${subgroupColumn.id}`]
    });
    const selectedCopy = repository.config().status_groups.find(group => group.name === 'Napędy V19 — wybrane');
    assert.deepEqual(selectedCopy.columns.map(item => item.name), ['Test kierunku']);
    assert.deepEqual(selectedCopy.subgroups.map(item => item.name), ['Podgrupa napędów']);
    assert.deepEqual(selectedCopy.subgroups[0].columns.map(item => item.name), ['Potwierdzenie STO']);

    const meeting = repository.saveProjectMeeting(null, {
      period_from: '2026-10-26', period_to: '2026-10-30', title: 'Plan uruchomienia V19',
      items: [{ entity_type: 'task', entity_id: retest.id, objective: 'Retest', decision: 'Powtórzyć pomiar', meeting_priority: 'Critical', item_status: 'open' }]
    }, admin);
    repository.saveTask(retest.id, { ...retest, status: 'Done' }, admin);
    repository.addComment({ entity_type: 'task', entity_id: retest.id, content: 'Retest zakończony prawidłowo' }, admin);
    const closedMeeting = repository.saveProjectMeeting(meeting.id, {
      ...meeting, status: 'closed', items: [{ ...meeting.items[0], meeting_priority: 'Critical', item_status: 'decided', review_confirmed: 1, status_changed_by_user_id: admin.id, worker_user_ids: [admin.id] }]
    }, admin);
    assert.equal(closedMeeting.items[0].meeting_priority, '1');
    assert.equal(closedMeeting.items[0].baseline.status, 'NOK / Retest required');
    assert.equal(closedMeeting.items[0].entity.status, 'Done');
    assert.equal(closedMeeting.items[0].status_changed_by_user_id, admin.id);
    assert.ok(closedMeeting.items[0].comments.some(comment => comment.content.includes('Retest zakończony')));
    assert.equal(repository.notifications(admin).some(notification => notification.kind === 'meeting' && notification.entity_id === meeting.id), false, 'saving a meeting draft must not notify the project');
    const published = repository.publishProjectMeeting(meeting.id, admin);
    assert.ok(published.meeting.published_at);
    assert.equal(published.announcement.links[0].entity_id, retest.id);
    assert.match(published.announcement.content, /1 \| Zadanie/);
    assert.equal(repository.meetingSummaries(admin)[0].items[0].meeting_priority, '1');
    assert.ok(repository.notifications(admin).some(notification => notification.kind === 'meeting' && notification.entity_id === meeting.id));
    assert.ok(repository.audit('task', retest.id).some(entry => entry.changes.meeting_assignment?.to?.title === 'Plan uruchomienia V19'));
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V23 publishes meeting snapshots, supports unnamed groups and targets status-transfer notifications', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    const workerOne = repository.me(repository.saveUser(null, { username: 'v21worker1', display_name: 'V21 Worker One', password: 'secret123', role: 'user' }).id);
    const workerTwo = repository.me(repository.saveUser(null, { username: 'v21worker2', display_name: 'V21 Worker Two', password: 'secret123', role: 'user' }).id);
    const controller = repository.controllers()[0];
    const task = repository.saveTask(null, { controller: controller.code, title: 'Grouped commissioning task', status: 'To do' }, admin);

    const meeting = repository.saveProjectMeeting(null, {
      period_from: '2026-10-25', period_to: '2026-10-31', title: 'V21 private plan', status: 'open',
      items: [{ entity_type: 'task', entity_id: task.id, group_name: '', group_key: 'group:v23-commissioning', objective: 'Ukończenie', meeting_priority: 2, item_status: 'open' }]
    }, admin);
    assert.equal(meeting.items[0].group_name, '');
    assert.equal(meeting.items[0].group_key, 'group:v23-commissioning');
    assert.equal(meeting.items[0].meeting_priority, '2');
    assert.equal(repository.meetingSummaries(admin).some(item => item.id === meeting.id), false, 'a draft should not appear in the manager Informator');
    assert.equal(repository.meetingSummaries(workerOne).some(item => item.id === meeting.id), false, 'a worker should not see a draft');
    assert.equal(repository.notifications(workerOne).some(item => item.kind === 'meeting' && item.entity_id === meeting.id), false, 'saving a draft should not notify workers');
    assert.throws(() => repository.saveProjectMeeting(null, {
      period_from: '2026-10-25', period_to: '2026-10-25', title: 'v21 PRIVATE PLAN', items: []
    }, admin), /istnieje już odprawa/);

    const firstPublication = repository.publishProjectMeeting(meeting.id, admin);
    assert.ok(repository.meetingSummaries(workerOne).some(item => item.id === meeting.id), 'publishing should expose the plan');
    assert.equal(repository.meetingSummaries(workerOne).find(item => item.id === meeting.id).items[0].group_key, 'group:v23-commissioning');
    const meetingNotificationsAfterPublish = repository.notifications(workerOne).filter(item => item.kind === 'meeting' && item.entity_id === meeting.id).length;
    const renamed = repository.saveProjectMeeting(meeting.id, { ...meeting, title: 'V21 renamed plan', items: meeting.items }, admin);
    assert.equal(renamed.title, 'V21 renamed plan');
    assert.equal(repository.meetingSummaries(workerOne).find(item => item.id === meeting.id).title, 'V21 private plan', 'saving a draft must keep the published snapshot unchanged');
    assert.ok(repository.announcements(workerOne).some(item => item.id === firstPublication.announcement.id), 'the previous publication should remain available until explicit update');
    assert.equal(repository.notifications(workerOne).filter(item => item.kind === 'meeting' && item.entity_id === meeting.id).length, meetingNotificationsAfterPublish, 'saving a draft must not create notifications');
    const secondPublication = repository.publishProjectMeeting(meeting.id, admin);
    assert.equal(secondPublication.announcement.id, firstPublication.announcement.id, 'updating the Informator should update the existing publication');
    assert.equal(repository.meetingSummaries(workerOne).find(item => item.id === meeting.id).title, 'V21 renamed plan');
    assert.equal(repository.notifications(workerOne).filter(item => item.kind === 'meeting' && item.entity_id === meeting.id).length, meetingNotificationsAfterPublish + 1, 'explicit Informator update should notify workers');

    const note = repository.saveNote(null, {
      title: 'Zmiana zakresu rozruchu', note_date: '2026-10-25', shift: 'Dzień', mentioned_user_ids: [workerOne.id],
      sections: [{ information_type: 'Postęp', content: 'Sprawdź nowy zakres.', scopes: [{ scope_type: 'project', scope_id: 0 }], recipient_user_ids: [workerTwo.id], links: [] }]
    }, admin);
    assert.deepEqual(note.mentioned_user_ids, [workerOne.id]);
    assert.deepEqual(note.sections[0].recipient_user_ids, [workerTwo.id]);
    assert.ok(repository.notifications(workerOne).some(item => item.kind === 'mention' && item.entity_type === 'note' && item.entity_id === note.id));
    assert.ok(repository.notifications(workerTwo).some(item => item.kind === 'mention' && item.entity_type === 'note' && item.entity_id === note.id));

    const announcement = repository.saveAnnouncement(null, { title: 'Potwierdź V21', content: 'Wymaga odczytania.', recipient_user_ids: [workerOne.id] }, admin);
    assert.equal(announcement.requires_ack, false, 'the author should not acknowledge their own message');
    const workerAnnouncement = repository.announcements(workerOne).find(item => item.id === announcement.id);
    assert.equal(workerAnnouncement.requires_ack, true);
    const notification = repository.notifications(workerOne).find(item => item.entity_type === 'announcement' && item.entity_id === announcement.id);
    repository.markNotificationRead(notification.id, workerOne);
    assert.ok(repository.dailySummary('2026-10-25', '2026-10-25', workerOne).pending_announcements.some(item => item.id === announcement.id), 'reading a notification should not acknowledge the Informator item');
    const readAll = repository.markAllNotificationsRead(workerOne);
    assert.equal(readAll.notifications.some(item => !item.read_at), false, 'bulk read should clear every notification in the current project');
    assert.ok(repository.dailySummary('2026-10-25', '2026-10-25', workerOne).pending_announcements.some(item => item.id === announcement.id), 'bulk notification read must not acknowledge a required message');
    const unreadBefore = repository.availableProjects(workerOne.id).find(project => project.id === announcement.project_id).unread_information_count;
    repository.acknowledgeAnnouncement(announcement.id, workerOne);
    assert.equal(repository.availableProjects(workerOne.id).find(project => project.id === announcement.project_id).unread_information_count, unreadBefore - 1);
    assert.equal(repository.dailySummary('2026-10-25', '2026-10-25', workerOne).pending_announcements.some(item => item.id === announcement.id), false);
    repository.deleteProjectMeeting(meeting.id);
    assert.equal(repository.announcements(workerOne).some(item => item.id === secondPublication.announcement.id), false, 'deleting a meeting should remove its published plan');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V25 tracks external dependency communication and requires meeting item review confirmation', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    const controller = repository.controllers()[0];
    const waiting = repository.saveOption(null, {
      kind: 'waiting_for', value: 'V24 Design partner', description: 'External design response', external_dependency_enabled: 1
    });
    assert.equal(waiting.external_dependency_enabled, 1);

    const point = repository.savePoint(null, {
      controller: controller.code, title: 'V24 drawing approval', status: 'Waiting', waiting_for: waiting.value, due_date: '2026-11-05'
    }, admin);
    let dependency = repository.externalDependencies(admin).find(item => item.entity_id === point.id);
    assert.ok(dependency, 'configured waiting-for value should create a dependency');
    assert.equal(dependency.configuration_pending, 1);
    assert.equal(dependency.auto_created, 1);
    assert.equal(dependency.party, waiting.value);
    assert.equal(dependency.requested_at, '');

    dependency = repository.saveExternalDependency(dependency.id, {
      entity_type: 'point', entity_id: point.id, party: waiting.value, contact_person: 'Anna Projektant',
      contact_email: 'anna@example.test', dependency_status: 'waiting', requested_at: '2026-10-26', expected_date: '2026-11-01'
    }, admin);
    assert.equal(dependency.configuration_pending, 0);
    assert.equal(dependency.contact_person, 'Anna Projektant');
    assert.equal(dependency.updates.length, 1);
    assert.equal(dependency.updates[0].update_type, 'reported');

    dependency = repository.saveExternalDependencyUpdate(dependency.id, {
      dependency_status: 'responded', response_context: 'Otrzymano poprawiony schemat', response_date: '2026-10-28'
    }, admin);
    assert.equal(dependency.dependency_status, 'responded');
    assert.equal(dependency.updates.length, 2);
    assert.equal(dependency.updates[1].previous_status, 'waiting');
    assert.equal(dependency.updates[1].response_context, 'Otrzymano poprawiony schemat');
    assert.equal(dependency.updates[1].response_date, '2026-10-28');

    dependency = repository.saveExternalDependencyUpdate(dependency.id, {
      dependency_status: 'waiting', response_context: 'Wysłano uwagi do kolejnej wersji',
      our_response_date: '2026-10-29', expected_date: '2026-11-02', next_followup: '2026-11-03',
      contact_person: 'Anna Projektant'
    }, admin);
    assert.equal(dependency.dependency_status, 'waiting');
    assert.equal(dependency.expected_date, '2026-11-02');
    assert.equal(dependency.next_followup, '2026-11-03');
    assert.equal(dependency.updates.length, 3);
    assert.equal(dependency.updates[2].previous_status, 'responded');
    assert.equal(dependency.updates[2].our_response_date, '2026-10-29');

    const meeting = repository.saveProjectMeeting(null, {
      period_from: '2026-10-26', period_to: '2026-10-30', title: 'V24 point review',
      items: [{ entity_type: 'point', entity_id: point.id, item_status: 'decided' }]
    }, admin);
    assert.throws(() => repository.saveProjectMeeting(meeting.id, {
      ...meeting, status: 'closed', items: [{ ...meeting.items[0], item_status: 'decided' }]
    }, admin), /Zatwierdź podsumowanie/);
    const closed = repository.saveProjectMeeting(meeting.id, {
      ...meeting, status: 'closed', items: [{ ...meeting.items[0], item_status: 'decided', review_confirmed: 1 }]
    }, admin);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.items[0].review_confirmed, 1);

    const worker = repository.saveUser(null, {
      username: 'v24-worker', display_name: 'V24 Worker', password: 'secret123', project_role: 'user', can_manage_external_dependencies: 1
    });
    assert.equal(repository.availableProjects(worker.id)[0].can_manage_external_dependencies, 1);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V2 database is migrated to V3 without losing records', () => {
  const temporary = temporaryDatabase();
  const legacy = new DatabaseSync(temporary.path);
  legacy.exec(`
    CREATE TABLE app_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
    INSERT INTO app_meta VALUES('schema_version','2');
    CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT NOT NULL UNIQUE,display_name TEXT NOT NULL,password_hash TEXT NOT NULL,role TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE controllers(id INTEGER PRIMARY KEY,code TEXT NOT NULL UNIQUE,area TEXT NOT NULL DEFAULT '',description TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE status_items(id INTEGER PRIMARY KEY,controller_id INTEGER NOT NULL,test_id TEXT NOT NULL UNIQUE,station TEXT NOT NULL,function_detail TEXT NOT NULL,category TEXT NOT NULL DEFAULT '',subcategory TEXT NOT NULL DEFAULT '',milestone TEXT NOT NULL DEFAULT '',criticality TEXT NOT NULL DEFAULT 'Medium',responsible TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Not started',checked_by TEXT NOT NULL DEFAULT '',checked_on TEXT,environment TEXT NOT NULL DEFAULT '',current_note TEXT NOT NULL DEFAULT '',evidence_link TEXT NOT NULL DEFAULT '',created_by INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,controller_id INTEGER NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',station TEXT NOT NULL DEFAULT '',priority TEXT NOT NULL DEFAULT 'Medium',owner TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'To do',due_date TEXT,linked_test_id TEXT,category TEXT NOT NULL DEFAULT '',subcategory TEXT NOT NULL DEFAULT '',start_date TEXT,info_link TEXT NOT NULL DEFAULT '',created_by INTEGER,linked_entity_type TEXT NOT NULL DEFAULT 'status',linked_entity_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE open_points(id INTEGER PRIMARY KEY,controller_id INTEGER NOT NULL,issue_id TEXT NOT NULL UNIQUE,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',impact TEXT NOT NULL DEFAULT '',priority TEXT NOT NULL DEFAULT 'Medium',owner TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Open',waiting_for TEXT NOT NULL DEFAULT '',next_action TEXT NOT NULL DEFAULT '',due_date TEXT,linked_test_id TEXT,category TEXT NOT NULL DEFAULT '',subcategory TEXT NOT NULL DEFAULT '',start_date TEXT,reminder_date TEXT,info_link TEXT NOT NULL DEFAULT '',created_by INTEGER,linked_entity_type TEXT NOT NULL DEFAULT 'status',linked_entity_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE daily_notes(id INTEGER PRIMARY KEY,controller_id INTEGER,note_date TEXT NOT NULL,shift TEXT NOT NULL,author TEXT NOT NULL,type TEXT NOT NULL,content TEXT NOT NULL,created_by INTEGER,linked_task_id INTEGER,linked_status_id INTEGER,linked_point_id INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE categories(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1) STRICT;
    CREATE TABLE subcategories(id INTEGER PRIMARY KEY,category_id INTEGER NOT NULL,name TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1) STRICT;
    CREATE TABLE options(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,value TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,UNIQUE(kind,value)) STRICT;
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
    CREATE TABLE task_checklist(id INTEGER PRIMARY KEY,task_id INTEGER NOT NULL,text TEXT NOT NULL,done INTEGER NOT NULL DEFAULT 0,sort_order INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE goals(id INTEGER PRIMARY KEY,controller_id INTEGER,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Open',due_date TEXT,created_by INTEGER,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    CREATE TABLE goal_links(id INTEGER PRIMARY KEY,goal_id INTEGER NOT NULL,entity_type TEXT NOT NULL,entity_id INTEGER NOT NULL) STRICT;
    INSERT INTO users(id,username,display_name,password_hash,role) VALUES(1,'legacy','Legacy Admin','salt:00','admin');
    INSERT INTO controllers(id,code,area,description) VALUES(1,'LEGACY','HB','Legacy controller');
    INSERT INTO status_items(id,controller_id,test_id,station,function_detail,created_by) VALUES(1,1,'LEG-001','ST01','Legacy test',1);
    INSERT INTO tasks(id,controller_id,title,category,subcategory,created_by) VALUES(1,1,'Legacy task','Legacy category','Legacy subcategory',1);
  `);
  legacy.close();

  const repository = openDatabase(temporary.path);
  try {
    const legacyAdmin = repository.me(1);
    assert.equal(repository.controllers()[0].code, 'LEGACY');
    assert.equal(repository.status('all', legacyAdmin)[0].test_id, 'LEG-001');
    const migratedCategory = repository.config().task_categories.find(item => item.name === 'Legacy category');
    assert.equal(migratedCategory.subcategories[0].name, 'Legacy subcategory');
    assert.equal(repository.audit('status', 1)[0].action, 'migrate');
    assert.equal(repository.config().settings.reminder_warning_days, '7');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('configured controller order survives a database restart', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const reversed = repository.controllers().map(item => item.id).reverse();
    const countsBeforeRestart = {
      status: repository.status('all', repository.me(1)).length,
      tasks: repository.tasks('all', repository.me(1)).length,
      points: repository.points('all', repository.me(1)).length,
      notes: repository.notes('all', null, null, repository.me(1)).length
    };
    repository.reorder('controllers', reversed);
    const hierarchyBeforeRestart = repository.controllerGroups();
    repository.close();
    const corrupted = new DatabaseSync(temporary.path);
    const root = corrupted.prepare('SELECT * FROM controller_groups WHERE parent_id IS NULL ORDER BY id LIMIT 1').get();
    const duplicate = corrupted.prepare('INSERT INTO controller_groups(project_id,parent_id,name,sort_order) VALUES(?,NULL,?,?)');
    duplicate.run(root.project_id, root.name, root.sort_order);
    duplicate.run(root.project_id, root.name, root.sort_order);
    corrupted.prepare("DELETE FROM schema_migrations WHERE id='039-remove-duplicate-controller-roots'").run();
    corrupted.close();
    repository = openDatabase(temporary.path);
    assert.deepEqual(repository.controllers().map(item => item.id), reversed);
    assert.deepEqual(repository.controllerGroups(), hierarchyBeforeRestart);
    repository.close();
    repository = openDatabase(temporary.path);
    assert.deepEqual(repository.controllerGroups(), hierarchyBeforeRestart);
    assert.deepEqual(repository.controllers().map(item => item.id), reversed);
    assert.deepEqual({
      status: repository.status('all', repository.me(1)).length,
      tasks: repository.tasks('all', repository.me(1)).length,
      points: repository.points('all', repository.me(1)).length,
      notes: repository.notes('all', null, null, repository.me(1)).length
    }, countsBeforeRestart);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('migration ledger applies every migration only once', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  repository.close();
  const first = new DatabaseSync(temporary.path);
  const applied = first.prepare('SELECT id,applied_at FROM schema_migrations ORDER BY id').all();
  const projectColors = first.prepare('SELECT planner_color FROM projects ORDER BY id').all().map(item => item.planner_color);
  first.close();
  assert.ok(applied.length >= 46);
  assert.equal(new Set(applied.map(item => item.id)).size, applied.length);
  assert.equal(new Set(projectColors).size, projectColors.length);
  projectColors.forEach(color => assert.match(color, /^#[0-9a-f]{6}$/));

  repository = openDatabase(temporary.path);
  repository.close();
  const reopened = new DatabaseSync(temporary.path);
  try {
    assert.deepEqual(reopened.prepare('SELECT id,applied_at FROM schema_migrations ORDER BY id').all(), applied);
  } finally {
    reopened.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('project Planner colors migrate on an existing database and remain unique', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  repository.close();
  const legacy = new DatabaseSync(temporary.path);
  legacy.exec("DELETE FROM schema_migrations WHERE id='058-project-planner-colors'; ALTER TABLE projects DROP COLUMN planner_color");
  legacy.close();
  repository = openDatabase(temporary.path);
  repository.close();
  const migrated = new DatabaseSync(temporary.path);
  try {
    const colors = migrated.prepare('SELECT planner_color FROM projects ORDER BY sort_order,id').all().map(item => item.planner_color);
    assert.ok(colors.length >= 2);
    assert.equal(new Set(colors).size, colors.length);
    colors.forEach(color => assert.match(color, /^#[0-9a-f]{6}$/));
    assert.ok(migrated.prepare("SELECT 1 FROM schema_migrations WHERE id='058-project-planner-colors'").get());
  } finally {
    migrated.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('task image content tokens migrate before their index on a persistent database', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  repository.close();
  repository = null;

  const legacy = new DatabaseSync(temporary.path);
  const task = legacy.prepare('SELECT id,project_id,created_by FROM tasks ORDER BY id LIMIT 1').get();
  legacy.exec('DROP INDEX IF EXISTS idx_task_images_content_token; ALTER TABLE task_images DROP COLUMN content_token;');
  legacy.prepare(`INSERT INTO task_images(project_id,task_id,filename,mime_type,byte_size,width,height,image_data,created_by)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(task.project_id, task.id, 'legacy.png', 'image/png', 4, 1, 1, Buffer.from([0x89, 0x50, 0x4e, 0x47]), task.created_by);
  legacy.prepare("DELETE FROM schema_migrations WHERE id='054-task-image-content-tokens'").run();
  legacy.close();

  try {
    repository = openDatabase(temporary.path);
    repository.close();
    repository = null;
    const migrated = new DatabaseSync(temporary.path);
    try {
      assert.ok(migrated.prepare("SELECT 1 FROM pragma_table_info('task_images') WHERE name='content_token'").get());
      assert.match(migrated.prepare("SELECT content_token FROM task_images WHERE filename='legacy.png'").get().content_token, /^[a-f0-9]{24}$/);
      assert.ok(migrated.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_task_images_content_token'").get());
      assert.ok(migrated.prepare("SELECT 1 FROM schema_migrations WHERE id='054-task-image-content-tokens'").get());
    } finally {
      migrated.close();
    }
  } finally {
    repository?.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('planner transport migration removes the legacy duration cap and area metadata', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  repository.close();
  repository = null;

  const legacy = new DatabaseSync(temporary.path);
  legacy.exec(`
    DROP INDEX IF EXISTS idx_planner_project_date;
    DROP INDEX IF EXISTS idx_planner_user_date_project;
    ALTER TABLE planner_entries RENAME TO planner_entries_current;
    CREATE TABLE planner_entries (
      id INTEGER PRIMARY KEY,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      plan_date TEXT NOT NULL,
      shift TEXT NOT NULL DEFAULT 'Dzień',
      controller_group_id INTEGER REFERENCES controller_groups(id) ON DELETE CASCADE,
      work_mode TEXT NOT NULL DEFAULT 'online' CHECK(work_mode IN ('online','offline')),
      transport_mode TEXT NOT NULL DEFAULT 'none' CHECK(transport_mode IN ('none','transport_work','transport_only')),
      duration_hours REAL NOT NULL DEFAULT 0 CHECK(duration_hours >= 0 AND duration_hours <= 24),
      note TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    INSERT INTO planner_entries(id,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,note,created_by,created_at,updated_at)
      SELECT id,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,note,created_by,created_at,updated_at FROM planner_entries_current;
    DROP TABLE planner_entries_current;
    CREATE INDEX idx_planner_project_date ON planner_entries(project_id,plan_date,user_id);
    CREATE INDEX idx_planner_user_date_project ON planner_entries(user_id,plan_date,project_id);
  `);
  legacy.prepare("DELETE FROM schema_migrations WHERE id='055-planner-transport-minute-precision'").run();
  legacy.prepare("DELETE FROM schema_migrations WHERE id='056-planner-manpower-scope'").run();
  legacy.prepare("DELETE FROM schema_migrations WHERE id='068-planner-activity-order'").run();
  legacy.close();

  try {
    repository = openDatabase(temporary.path);
    const account = repository.authenticate('admin'); const admin = repository.me(account.id);
    const participant = repository.saveUser(null, { username: 'transport-minutes', display_name: 'Transport Minutes', password: 'test-password', project_role: 'user', planner_enabled: 1, assignable: 1 });
    const area = repository.controllerGroups().find(item => !item.parent_id) || repository.saveControllerGroup(null, { name: 'Transport area' });
    repository.savePlannerDay({ user_id: participant.id, plan_date: '2031-04-01', entries: [{
      activity_type: 'transport', controller_group_id: area.id, shift: 'Noc', duration_hours: 25 + 17 / 60, note: 'Migracja minutowa'
    }] }, admin);
    const transport = repository.planner('2031-04-01', '2031-04-01', admin).entries.find(item => item.user_id === participant.id);
    assert.equal(Math.round(transport.duration_hours * 60), 1517);
    assert.equal(transport.controller_group_id, null);
    assert.equal(transport.shift, 'Dzień');
    assert.throws(() => repository.savePlannerDay({ user_id: participant.id, plan_date: '2031-04-02', entries: [{ activity_type: 'transport', duration_hours: 0 }] }, admin), /co najmniej 1 minutę/);
    repository.close();
    repository = null;
    const migrated = new DatabaseSync(temporary.path);
    try {
      const tableSql = migrated.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='planner_entries'").get().sql;
      assert.doesNotMatch(tableSql, /duration_hours\s*<=\s*24/i);
      assert.ok(migrated.prepare("SELECT 1 FROM schema_migrations WHERE id='055-planner-transport-minute-precision'").get());
    } finally {
      migrated.close();
    }
  } finally {
    repository?.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('Planner supports optional manpower, configured vehicles and removes orphaned assignments', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin'); const admin = repository.me(account.id);
    const worker = repository.saveUser(null, { username: 'planner-scope-worker', display_name: 'Planner Scope Worker', password: 'test-password', project_role: 'user', planner_enabled: 1, assignable: 1 });
    const roots = repository.controllerGroups().filter(item => !item.parent_id);
    const first = roots[0] || repository.saveControllerGroup(null, { name: 'Planner scope A' });
    const second = roots.find(item => item.id !== first.id) || repository.saveControllerGroup(null, { name: 'Planner scope B' });
    const date = '2032-06-14';

    assert.throws(() => repository.savePlannerVehicle(null, { code: 'T', registration_number: 'TEST 000' }), /zarezerwowany/);
    const vehicle = repository.savePlannerVehicle(null, { code: 't1', registration_number: 'wz 12345' });
    assert.equal(vehicle.code, 'T1'); assert.equal(vehicle.registration_number, 'WZ 12345');

    repository.savePlannerDay({ user_id: worker.id, plan_date: date, entries: [{ activity_type: 'work', allow_without_area: 1, count_in_manpower: 0, work_mode: 'offline', shift: 'Dzień' }] }, admin);
    let plan = repository.planner(date, date, admin);
    assert.equal(plan.entries.find(item => item.user_id === worker.id).count_in_manpower, 0);
    assert.equal(plan.summary.find(item => item.plan_date === date).headcount, 0);

    repository.savePlannerDay({ user_id: worker.id, plan_date: date, entries: [{ activity_type: 'work', allow_without_area: 1, count_in_manpower: 1, work_mode: 'offline', shift: 'Dzień' }] }, admin);
    plan = repository.planner(date, date, admin);
    assert.equal(plan.summary.find(item => item.plan_date === date).headcount, 1);
    assert.ok(plan.area_summary.length >= 2);
    assert.ok(plan.area_summary.every(item => item.assignments === 1), 'praca bez obszaru powinna doliczać osobę do każdego obszaru');

    repository.savePlannerDay({ user_id: worker.id, plan_date: date, entries: [
      { activity_type: 'work', controller_group_id: first.id, count_in_manpower: 0, work_mode: 'online', shift: 'Dzień' },
      { activity_type: 'work', controller_group_id: second.id, count_in_manpower: 0, work_mode: 'online', shift: 'Dzień' }
    ] }, admin);
    plan = repository.planner(date, date, admin);
    assert.ok(plan.entries.filter(item => item.user_id === worker.id).every(item => item.count_in_manpower === 0));
    assert.equal(plan.summary.find(item => item.plan_date === date).headcount, 0);
    assert.ok(plan.area_summary.every(item => item.assignments === 0), 'wyłączony tick manpoweru powinien pomijać przypisania obszarowe');

    repository.savePlannerDay({ user_id: worker.id, plan_date: date, entries: [
      { activity_type: 'work', controller_group_id: first.id, work_mode: 'online', shift: 'Dzień' },
      { activity_type: 'work', controller_group_id: second.id, work_mode: 'online', shift: 'Dzień' },
      { activity_type: 'transport', duration_hours: 7 + 17 / 60, vehicle_id: vehicle.id }
    ] }, admin);
    plan = repository.planner(date, date, admin);
    assert.equal(plan.entries.filter(item => item.user_id === worker.id && item.activity_type === 'work').length, 2);
    assert.equal(plan.entries.find(item => item.activity_type === 'transport' && item.user_id === worker.id).transport_code, 'T1');
    assert.equal(plan.summary.find(item => item.plan_date === date).headcount, 1);
    assert.deepEqual(plan.users.find(item => item.id === worker.id).planned_area_ids.sort((a, b) => a - b), [first.id, second.id].sort((a, b) => a - b));

    const disabled = repository.setPlannerEnabled(worker.id, { planner_enabled: 0 });
    assert.equal(disabled.removed_assignments, 3);
    assert.equal(repository.projectBackup().tables.planner_entries.some(item => item.user_id === worker.id), false);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('bulk status creation accepts rows matching configured base columns', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin'); const admin = repository.me(account.id);
    const controller = repository.controllers()[0];
    const group = repository.saveStatusGroup(null, { name: 'Szybka tabela testowa' });
    const typeColumn = repository.saveStatusColumn(group.id, null, null, { name: 'Typ', column_role: 'basic', field_type: 'text' });
    const nameColumn = repository.saveStatusColumn(group.id, null, null, { name: 'Nazwa', column_role: 'basic', field_type: 'text' });
    const result = repository.bulkCreateStatus({
      hierarchy_target: `controller:${controller.code}`, status_group_id: group.id, status: 'Never checked',
      items: [
        { function_detail: 'Napęd · M1', matrix_values: { [typeColumn.id]: 'Napęd', [nameColumn.id]: 'M1' } },
        { function_detail: 'Czujnik · B2', matrix_values: { [typeColumn.id]: 'Czujnik', [nameColumn.id]: 'B2' } }
      ]
    }, admin);
    assert.equal(result.created, 2);
    assert.deepEqual(result.items.map(item => item.function_detail), ['Napęd · M1', 'Czujnik · B2']);
    assert.equal(result.items[0].matrix_values[typeColumn.id], 'Napęd');
    assert.equal(result.items[0].matrix_values[nameColumn.id], 'M1');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('professional themes replace legacy palettes and persist user preference', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  const account = repository.authenticate('admin');
  const themes = ['industrial-pro', 'modern-light', 'dark-professional', 'siemens-inspired', 'rockwell-inspired', 'green-automation', 'amber-industrial', 'tech-purple', 'steel-blue', 'minimal-pro'];
  try {
    assert.equal(repository.me(account.id).theme, 'industrial-pro');
    for (const theme of themes) assert.equal(repository.setPreference(account.id, { theme }).theme, theme);
    assert.equal(repository.setPreference(account.id, { theme: 'unsupported' }).theme, 'industrial-pro');
    repository.close();

    const legacy = new DatabaseSync(temporary.path);
    legacy.prepare('UPDATE users SET theme=? WHERE id=?').run('sakura', account.id);
    legacy.prepare("DELETE FROM schema_migrations WHERE id='051-professional-themes'").run();
    legacy.close();

    repository = openDatabase(temporary.path);
    assert.equal(repository.me(account.id).theme, 'modern-light');
    const database = new DatabaseSync(temporary.path);
    try {
      assert.ok(database.prepare("SELECT 1 FROM schema_migrations WHERE id='051-professional-themes'").get());
    } finally {
      database.close();
    }
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('database reopens after project 1 was replaced on a persistent volume', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const original = repository.projects().find(project => project.id === 1);
    const replacement = repository.projects().find(project => project.id !== 1);
    assert.ok(original);
    assert.ok(replacement);

    repository.deleteProject(original.id, {
      project_code: original.code,
      confirmation: `USUŃ ${original.code}`
    });
    repository.saveProject(replacement.id, {
      code: 'W371',
      name: 'W371 po migracji',
      description: 'Projekt zachowany na Railway Volume',
      active: 1
    });
    repository.close();
    repository = null;

    repository = openDatabase(temporary.path);
    const migrated = repository.projects().find(project => project.code === 'W371');
    assert.equal(migrated.id, replacement.id);
    assert.notEqual(migrated.id, 1);
    const admin = repository.authenticate('admin');
    assert.ok(repository.me(admin.id).projects.some(project => project.id === replacement.id));
  } finally {
    repository?.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V3.2 manages controller function groups, check templates and batch status editing', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    const initialStatusCount = repository.status('all', admin).length;
    const group = repository.saveFunctionGroup(null, { controller: 'HB522', name: 'Test Station 900' }, admin);
    repository.bulkFunctionGroups({ controller: 'HB522', names: 'Robot TEST 01\nRobot TEST 02\nRobot TEST 01' });
    assert.ok(repository.config().function_groups.some(item => item.id === group.id));

    const hardware = repository.config().categories.find(item => item.name === 'Hardware');
    const selectedSubcategories = hardware.subcategories.slice(0, 2).map(item => item.id);
    repository.saveFunctionGroupChecks(group.id, { points: [{
      title: 'Sprawdzenie grupy testowej', category: 'Hardware', criticality: 'High', subcategory_ids: selectedSubcategories
    }] }, admin);

    let configuredGroup = repository.config().function_groups.find(item => item.id === group.id);
    assert.equal(configuredGroup.checks.length, 1);
    assert.deepEqual(configuredGroup.checks[0].subcategory_ids, selectedSubcategories);
    let generated = repository.status('all', admin).filter(item => item.function_group_id === group.id);
    assert.equal(generated.length, 2);
    assert.equal(repository.status('all', admin).length, initialStatusCount + 2);
    assert.ok(generated.every(item => item.station === 'Test Station 900' && item.category === 'Hardware'));

    repository.batchUpdateStatus({ items: [{ ...generated[0], status: 'Done', current_note: 'Zapis zbiorczy działa' }] }, admin);
    assert.equal(repository.status('all', admin).find(item => item.id === generated[0].id).status, 'Done');

    repository.saveFunctionGroupChecks(group.id, { points: [{
      id: configuredGroup.checks[0].id, title: 'Sprawdzenie grupy po edycji', category: 'Hardware', criticality: 'Critical', subcategory_ids: [selectedSubcategories[0]]
    }] }, admin);
    generated = repository.status('all', admin).filter(item => item.function_group_id === group.id);
    assert.equal(generated.length, 1);
    assert.equal(generated[0].function_detail, hardware.subcategories[0].default_function || 'Sprawdzenie grupy po edycji');
    assert.equal(generated[0].status, 'Done');

    repository.saveFunctionGroup(group.id, { controller: 'UB512', name: 'Test Station 901' }, admin);
    generated = repository.status('all', admin).filter(item => item.function_group_id === group.id);
    assert.match(generated[0].controller_label, /UB512/);
    assert.equal(generated[0].station, 'Test Station 901');

    const beforeRestart = repository.status('all', admin).length;
    repository.close();
    repository = openDatabase(temporary.path);
    assert.equal(repository.status('all', repository.me(admin.id)).length, beforeRestart);
    repository.deleteFunctionGroup(group.id, repository.me(admin.id));
    assert.equal(repository.status('all', repository.me(admin.id)).filter(item => item.function_group_id === group.id).length, 0);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('configurable status matrices inherit empty subgroup layouts and keep explicit columns independent', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    assert.ok(repository.config().status_groups.length > 0, 'existing status categories should be migrated to table groups');

    const group = repository.saveStatusGroup(null, { name: 'Hardware test', description: 'Configurable hardware matrix' });
    const directColumn = repository.saveStatusColumn(group.id, null, null, { name: '+24V', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    const subgroup = repository.saveStatusSubgroup(group.id, null, { name: 'Napędy' });
    let subgroupConfig = repository.config().status_groups.find(item => item.id === group.id).subgroups.find(item => item.id === subgroup.id);
    const inheritedColumn = subgroupConfig.columns.find(item => item.id === directColumn.id);
    assert.ok(inheritedColumn);
    assert.equal(inheritedColumn.inherited, true);
    assert.equal(subgroupConfig.inheritance.implicit, true);

    const status = repository.saveStatus(null, {
      controller: 'HB522', status_group_id: group.id, status_subgroup_id: subgroup.id,
      function_detail: 'Napęd 01', category: 'Hardware', status: 'Ready to test'
    }, admin);
    assert.equal(status.status_group_name, 'Hardware test');
    assert.equal(status.status_subgroup_name, 'Napędy');
    assert.equal(status.matrix_values[inheritedColumn.id], 'Ready to test');

    const textColumn = repository.saveStatusColumn(group.id, subgroup.id, null, { name: 'Device Name', column_role: 'basic', field_type: 'text' });
    const textSubpoint = repository.saveStatusColumn(group.id, subgroup.id, null, { name: 'MAC Address', column_role: 'subpoint', field_type: 'text', include_in_progress: 1 });
    const workflowColumn = repository.saveStatusColumn(group.id, subgroup.id, null, { name: 'Test result', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    subgroupConfig = repository.config().status_groups.find(item => item.id === group.id).subgroups.find(item => item.id === subgroup.id);
    assert.equal(subgroupConfig.inheritance, null);
    assert.equal(subgroupConfig.columns.some(item => item.id === directColumn.id), false);
    assert.equal(textColumn.column_role, 'basic');
    assert.equal(textSubpoint.column_role, 'subpoint');
    assert.equal(textSubpoint.field_type, 'text');
    assert.equal(textSubpoint.include_in_progress, 0, 'a text subpoint cannot affect workflow progress');
    const inheritedGroup = repository.saveStatusGroup(null, { name: 'Mirror layout', inheritance_source: `subgroup:${subgroup.id}` });
    const inheritedGroupConfig = repository.config().status_groups.find(item => item.id === inheritedGroup.id);
    assert.equal(inheritedGroupConfig.inheritance.subgroup_id, subgroup.id);
    assert.deepEqual(inheritedGroupConfig.columns.map(item => item.id), [textColumn.id, textSubpoint.id, workflowColumn.id]);

    const statusWithOwnLayout = repository.status('all', admin).find(item => item.id === status.id);
    const textSaved = repository.saveStatusCell(status.id, textColumn.id, { value: 'SINAMICS', updated_at: statusWithOwnLayout.updated_at }, admin);
    assert.equal(textSaved.matrix_values[textColumn.id], 'SINAMICS');
    assert.equal(textSaved.function_detail, 'SINAMICS', 'basic columns should identify the status item without a separate title field');
    assert.equal(textSaved.status, 'Ready to test');
    assert.equal(textSaved.progress_updated_at, null, 'a basic text column must not count as a progress update');
    const subpointSaved = repository.saveStatusCell(status.id, textSubpoint.id, { value: 'de:0b', updated_at: textSaved.updated_at }, admin);
    assert.equal(subpointSaved.matrix_values[textSubpoint.id], 'de:0b');
    assert.equal(subpointSaved.function_detail, 'SINAMICS', 'a text subpoint must not replace the identifying basic-column value');
    assert.equal(subpointSaved.status, 'Ready to test');
    const done = repository.saveStatusCell(status.id, workflowColumn.id, { value: 'Done', updated_at: subpointSaved.updated_at }, admin);
    assert.equal(done.matrix_values[workflowColumn.id], 'Done');
    assert.equal(done.status, 'Done');
    assert.ok(done.progress_updated_at);
    assert.equal(done.progress_updated_by_name, admin.display_name);
    const comment = repository.addComment({ entity_type: 'status', entity_id: status.id, content: 'Potwierdzono postęp podczas testu' }, admin);
    assert.ok(comment.progress_updated_at, 'a status comment should return the exact progress timestamp');
    const commented = repository.status('all', admin).find(item => item.id === status.id);
    assert.equal(commented.progress_updated_at, comment.progress_updated_at, 'the status list should refresh from the persisted progress timestamp');
    assert.equal(commented.progress_updated_by_name, admin.display_name);

    const imported = repository.importStatusLayout({
      format: 'plc-status-layout', version: 1, groups: [{
        name: 'Hardware test', description: 'Układ po imporcie',
        columns: [{ name: '+24V', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 }],
        subgroups: [{ name: 'Napędy', description: '', columns: [
          { name: 'Device Name', column_role: 'basic', field_type: 'text' },
          { name: 'MAC Address', column_role: 'subpoint', field_type: 'text' },
          { name: 'Safety', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 }
        ] }]
      }]
    });
    assert.equal(imported.groups, 1);
    assert.equal(imported.subgroups, 1);
    assert.equal(imported.columns, 4);
    const afterImport = repository.status('all', admin).find(item => item.id === status.id);
    assert.equal(afterImport.matrix_values[textColumn.id], 'SINAMICS', 'layout import must not overwrite status item data');
    assert.equal(afterImport.matrix_values[textSubpoint.id], 'de:0b', 'layout import must not carry or reset user values');
    assert.ok(repository.config().status_groups.find(item => item.id === group.id).subgroups[0].columns.some(item => item.name === 'Safety'));

    repository.close();
    repository = openDatabase(temporary.path);
    const reopened = repository.status('all', repository.me(admin.id)).find(item => item.id === status.id);
    assert.equal(reopened.matrix_values[textColumn.id], 'SINAMICS');
    assert.equal(reopened.progress_updated_at, comment.progress_updated_at, 'the progress timestamp should survive reopening the database');
    assert.equal(reopened.progress_updated_by_name, admin.display_name);
    assert.equal(repository.config().status_groups.find(item => item.id === group.id).subgroups[0].columns.length, 4);
  } finally {
    repository?.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('existing status text columns migrate to identifying basic columns', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const group = repository.saveStatusGroup(null, { name: 'Legacy status table' });
    const column = repository.saveStatusColumn(group.id, null, null, { name: 'Device Name', field_type: 'text' });
    repository.close(); repository = null;

    const legacy = new DatabaseSync(temporary.path);
    legacy.exec('ALTER TABLE status_columns DROP COLUMN column_role');
    legacy.prepare("DELETE FROM schema_migrations WHERE id='029-status-matrix-columns'").run();
    legacy.close();

    repository = openDatabase(temporary.path);
    const migrated = repository.config().status_groups.find(item => item.id === group.id).columns.find(item => item.id === column.id);
    assert.equal(migrated.column_role, 'basic');
    assert.equal(migrated.field_type, 'text');
  } finally {
    repository?.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V4 isolates projects, supports hierarchy, immutable IDs, elements, links and backup restore', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const beforeSelection = repository.me(account.id, null);
    assert.equal(beforeSelection.current_project, null);
    assert.equal(beforeSelection.projects.length, 2);

    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      assert.equal(admin.role, 'system_admin');
      assert.ok(repository.controllerGroups().length >= 2);
      assert.ok(repository.status('group:' + repository.controllerGroups()[0].id, admin).length > 0);

      const group = repository.saveFunctionGroup(null, { controller: 'HB522', name: '080VR_001' }, admin);
      repository.bulkFunctionGroupElements(group.id, { names: 'QM1\nQM2\nQM3\nBZ1\nBZ2' });
      const configured = repository.config().function_groups.find(item => item.id === group.id);
      assert.deepEqual(configured.elements.map(item => item.name), ['QM1', 'QM2', 'QM3', 'BZ1', 'BZ2']);

      const status = repository.saveStatus(null, {
        controller: 'HB522', function_group_id: group.id, function_group_element_id: configured.elements[0].id,
        test_id: 'EDIT-ME', category: 'Hardware', subcategory: '+24V Connection', status: 'Not started'
      }, admin);
      assert.match(status.test_id, /^W371-ST-/);
      assert.notEqual(status.test_id, 'EDIT-ME');
      const editedStatus = repository.saveStatus(status.id, { ...status, test_id: 'HACKED-ID', status: 'In progress', status_change_comment: 'Rozpoczęto weryfikację sygnału.' }, admin);
      assert.equal(editedStatus.test_id, status.test_id);

      const task = repository.saveTask(null, {
        controller: 'HB522', title: 'Sprawdź QM1', function_group_id: group.id,
        function_group_element_id: configured.elements[0].id, links: [{ entity_type: 'status', entity_id: status.id }]
      }, admin);
      assert.equal(task.links[0].entity_type, 'status');
      const linkedStatus = repository.status('all', admin).find(item => item.id === status.id);
      assert.equal(linkedStatus.related_work_total, 1);
      assert.equal(linkedStatus.related_work_progress, 0);
      repository.saveTask(task.id, { ...task, controller: 'HB522', status: 'Done', links: task.links }, admin);
      assert.equal(repository.status('all', admin).find(item => item.id === status.id).related_work_progress, 100);

      const backup = repository.projectBackup();
      const countBefore = repository.tasks('all', admin).length;
      repository.saveTask(null, { controller: 'HB522', title: 'Temporary record' }, admin);
      assert.equal(repository.tasks('all', admin).length, countBefore + 1);
      repository.restoreProjectBackup(backup);
      assert.equal(repository.tasks('all', admin).length, countBefore);
      const legacyBackup = structuredClone({ ...backup, version: 14 });
      delete legacyBackup.schema;
      legacyBackup.tables.planner_entries = legacyBackup.tables.planner_entries.map(({ duration_hours, ...entry }) => entry);
      repository.saveTask(null, { controller: 'HB522', title: 'Temporary legacy restore record' }, admin);
      repository.restoreProjectBackup(legacyBackup);
      assert.equal(repository.tasks('all', admin).length, countBefore);
      assert.equal(repository.projectBackup().tables.planner_entries.filter(item => item.transport_mode === 'transport_only').every(item => item.duration_hours > 0), true);
    });

    repository.withProject(2, () => {
      const admin = repository.me(account.id, 2);
      assert.equal(admin.current_project.code, 'W520');
      assert.equal(repository.tasks('all', admin).length, 35);
      assert.ok(repository.controllers().some(item => item.leaf_code === 'HB521'));
      assert.equal(repository.controllers().some(item => item.leaf_code === 'HB522'), true);
      assert.equal(repository.tasks('all', admin).some(item => item.title === 'Sprawdź QM1'), false);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V5 data remains compatible with planner, calendar, weighted teamwork, canonical links and daily summaries', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      const workerRecord = repository.saveUser(null, { username: 'v5worker', display_name: 'V5 Worker', password: 'secret123', project_role: 'user' });
      const worker = repository.me(workerRecord.id, 1);
      const root = repository.saveControllerGroup(null, { name: 'V5 Area' });
      const subarea = repository.saveControllerGroup(null, { name: 'V5 Subarea', parent_id: root.id });
      assert.throws(() => repository.saveControllerGroup(null, { name: 'Too deep', parent_id: subarea.id }), /maksymalnie/);

      const task = repository.saveTask(null, {
        controller: 'HB522', title: 'Weighted teamwork V5', direct_assignee_user_ids: [admin.id, worker.id, worker.id],
        checklist: [{ text: 'PLC', done: true, weight: 3, owner_user_id: admin.id }, { text: 'Robot', done: false, weight: 1, owner_user_id: worker.id }]
      }, admin);
      assert.deepEqual(task.assignee_user_ids.sort((a, b) => a - b), [admin.id, worker.id].sort((a, b) => a - b));
      assert.equal(task.progress, 75);

      const status = repository.saveStatus(null, { controller: 'HB522', category: 'Hardware', status: 'Not started', function_detail: 'V5 link target' }, admin);
      repository.saveTask(task.id, { ...task, controller: 'HB522', links: [{ entity_type: 'status', entity_id: status.id }, { entity_type: 'status', entity_id: status.id }] }, admin);
      let savedTask = repository.tasks('all', admin).find(item => item.id === task.id);
      assert.equal(savedTask.links.filter(link => link.entity_type === 'status' && link.entity_id === status.id).length, 1);
      repository.saveStatus(status.id, { ...status, controller: 'HB522', links: [{ entity_type: 'task', entity_id: task.id }, { entity_type: 'task', entity_id: task.id }] }, admin);
      savedTask = repository.tasks('all', admin).find(item => item.id === task.id);
      assert.equal(savedTask.links.filter(link => link.entity_type === 'status' && link.entity_id === status.id).length, 1);
      repository.saveTask(task.id, { ...savedTask, controller: 'HB522', status: 'Done', links: savedTask.links }, admin);

      const planDate = new Date().toISOString().slice(0, 10);
      assert.throws(() => repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [
        { controller_group_id: root.id, shift: 'Dzień', transport_mode: 'transport_work' },
        { controller_group_id: subarea.id, shift: 'Noc', transport_mode: 'none' }
      ] }, admin), /nadrzędnego/);
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [
        { controller_group_id: subarea.id, shift: 'Noc', work_mode: 'online', transport_mode: 'none' }
      ] }, admin);
      const planner = repository.planner(planDate, planDate);
      assert.equal(planner.entries.filter(item => item.user_id === worker.id).length, 1);

      const annotation = repository.saveCalendarAnnotation(null, { title: 'V5 milestone', start_date: planDate, end_date: planDate, assigned_user_id: worker.id }, admin);
      assert.ok(repository.calendar({ from: planDate, to: planDate, types: ['annotation'], only_mine: true }, worker).events.some(item => item.entity_id === annotation.id));
      assert.ok(repository.history({ limit: 20 }).some(item => item.entity_type === 'task' && item.entity_id === task.id));
      const summary = repository.dailySummary(planDate, planDate);
      assert.ok(summary.totals.added >= 1);
      assert.ok(summary.totals.closed >= 1);
      assert.equal(summary.modules.task.items.find(item => item.entity_id === task.id)?.classification, 'closed');
      assert.throws(() => repository.dailySummary('2026-01-01', '2026-01-15'), /14 dni/);

      const backup = repository.projectBackup();
      assert.equal(backup.version, 2);
      assert.equal(backup.schema, 'current');
      assert.ok(Array.isArray(backup.tables.planner_entries));
      assert.ok(Array.isArray(backup.tables.task_assignees));
      assert.ok(Array.isArray(backup.tables.calendar_annotations));
      assert.ok(Array.isArray(backup.tables.status_assignees));
      assert.ok(Array.isArray(backup.tables.calendar_item_dates));
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V6 supports four-level display paths, safe manpower modes, calendar placement, unassigned status and protected project deletion', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      const firstController = repository.controllers().find(item => item.group_id);
      assert.ok(firstController.display_name.includes(firstController.leaf_code));
      assert.ok(firstController.hierarchy_label.endsWith(firstController.leaf_code));
      assert.equal(firstController.hierarchy_path.length <= 4, true);

      const workerARecord = repository.saveUser(null, { username: 'v6worker.a', display_name: 'V6 Worker A', password: 'secret123', project_role: 'user' });
      const workerBRecord = repository.saveUser(null, { username: 'v6worker.b', display_name: 'V6 Worker B', password: 'secret123', project_role: 'user' });
      const workerA = repository.me(workerARecord.id, 1);
      const today = new Date().toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const roots = repository.controllerGroups().filter(item => !item.parent_id);
      assert.ok(roots.length >= 2);

      const status = repository.saveStatus(null, {
        controller: firstController.code, category: 'Hardware', subcategory: '+24V Connection', status: 'In progress',
        criticality: 'Critical', function_detail: 'V6 status without direct owners'
      }, admin);
      assert.deepEqual(status.responsible_user_ids, []);

      assert.throws(() => repository.savePlannerDay({ user_id: workerA.id, plan_date: today, entries: [
        { controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień' },
        { controller_group_id: roots[0].id, work_mode: 'offline', shift: 'Noc' }
      ] }, admin), /dwukrotnie/);
      const child = repository.controllerGroups().find(item => item.parent_id === roots[0].id);
      if (child) assert.throws(() => repository.savePlannerDay({ user_id: workerA.id, plan_date: today, entries: [
        { controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień' },
        { controller_group_id: child.id, work_mode: 'online', shift: 'Dzień' }
      ] }, admin), /nadrzędnego/);
      repository.savePlannerDay({ user_id: workerA.id, plan_date: today, entries: [
        { controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień', transport_mode: 'transport_work' },
        { controller_group_id: roots[1].id, work_mode: 'online', shift: 'Noc', transport_mode: 'none' }
      ] }, admin);
      const planner = repository.planner(today, today);
      assert.equal(planner.users.some(item => item.id === admin.id), false);
      assert.equal(planner.entries.filter(item => item.user_id === workerA.id && item.work_mode === 'online').length, 2);
      assert.equal(planner.entries.filter(item => item.user_id === workerA.id && item.work_mode === 'offline').length, 0);
      assert.ok(planner.mode_summary.today_online >= 1);
      assert.equal(planner.mode_summary.today_offline, 0);
      assert.ok(planner.area_summary.some(item => item.today_people >= 1));

      const task = repository.saveTask(null, { controller: firstController.code, title: 'V6 planned task', priority: 'High', due_date: tomorrow }, admin);
      const point = repository.savePoint(null, { controller: firstController.code, title: 'V6 planned point', priority: 'Medium', reminder_date: tomorrow }, admin);
      const note = repository.saveNote(null, { controller: firstController.code, note_date: today, shift: 'Dzień', type: 'General', content: 'V6 calendar note' }, admin);
      const goal = repository.saveGoal(null, { controller: firstController.code, title: 'V6 calendar goal', priority: 'Low', due_date: tomorrow }, admin);
      const assigned = repository.assignPlannerWork({ user_id: workerA.id, plan_date: today, items: [
        { entity_type: 'task', entity_id: task.id }, { entity_type: 'point', entity_id: point.id }, { entity_type: 'task', entity_id: task.id }
      ] }, admin);
      assert.equal(assigned.assigned, 2);
      assert.ok(repository.tasks('all', workerA).find(item => item.id === task.id).assignee_user_ids.includes(workerA.id));
      assert.deepEqual(repository.status('all', workerA).find(item => item.id === status.id).responsible_user_ids, []);
      assert.equal(repository.points('all', workerA).find(item => item.id === point.id).owner_user_id, workerA.id);

      const placement = repository.saveCalendarItems({ calendar_date: today, items: [
        { entity_type: 'task', entity_id: task.id }, { entity_type: 'status', entity_id: status.id }, { entity_type: 'point', entity_id: point.id },
        { entity_type: 'goal', entity_id: goal.id }, { entity_type: 'note', entity_id: note.id }, { entity_type: 'task', entity_id: task.id }
      ] }, admin);
      assert.equal(placement.added, 5);
      assert.equal(repository.saveCalendarItems({ calendar_date: today, items: [{ entity_type: 'task', entity_id: task.id }] }, admin).added, 0);
      const calendar = repository.calendar({ from: today, to: tomorrow, types: ['task', 'status', 'point', 'goal', 'note'], only_mine: false }, admin);
      assert.ok(['task', 'status', 'point', 'goal', 'note'].every(type => calendar.events.some(item => item.entity_type === type)));
      const critical = repository.calendar({ from: today, to: today, types: ['status'], priorities: ['Critical'], only_mine: true }, workerA);
      assert.equal(critical.events.some(item => item.entity_id === status.id),false,'unassigned status is not personal work');

      const mine = repository.mySummary(workerA);
      assert.equal(mine.area_source, 'planner');
      assert.ok(mine.assigned_areas.some(item => [roots[0].id, roots[1].id].includes(item.id)));
    });

    const removable = repository.projects().find(item => item.id !== 1);
    assert.throws(() => repository.deleteProject(removable.id, { project_code: removable.code, confirmation: 'wrong' }), /nieprawidłowe/);
    assert.equal(repository.deleteProject(removable.id, { project_code: removable.code, confirmation: `USUŃ ${removable.code}` }).deleted, true);
    assert.equal(repository.projects().length, 1);
    const remaining = repository.projects()[0];
    assert.throws(() => repository.deleteProject(remaining.id, { project_code: remaining.code, confirmation: `USUŃ ${remaining.code}` }), /ostatniego/);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V7 supports canonical hierarchy IDs, area tasks, goal links and configurable Planner participation', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      const root = repository.saveControllerGroup(null, { name: 'TEST V7' });
      const areaA = repository.saveControllerGroup(null, { name: 'CELL A', parent_id: root.id });
      const areaB = repository.saveControllerGroup(null, { name: 'CELL B', parent_id: root.id });
      const plcA = repository.saveController(null, { leaf_code: 'SPS1', group_id: areaA.id, area: 'Test' });
      const plcB = repository.saveController(null, { leaf_code: 'SPS1', group_id: areaB.id, area: 'Test' });

      assert.equal(plcA.leaf_code, 'SPS1');
      assert.equal(plcB.leaf_code, 'SPS1');
      assert.notEqual(plcA.code, plcB.code);
      assert.match(plcA.code, /TEST-V7-CELL-A-SPS1/);
      assert.match(plcB.code, /TEST-V7-CELL-B-SPS1/);
      assert.match(plcA.display_name, /CELL A SPS1/);
      assert.throws(() => repository.saveController(null, { leaf_code: 'SPS1', group_id: areaA.id }), /już sterownik/);

      const areaTask = repository.saveTask(null, {
        hierarchy_target: `group:${root.id}`, title: 'Globalne sprawdzenie TEST V7', status: 'In progress'
      }, admin);
      assert.equal(areaTask.scope_is_group, true);
      assert.equal(areaTask.scope_checklist.length, 2);
      assert.equal(areaTask.progress, 0);
      const completedController = areaTask.scope_checklist[0].controller_id;
      const updatedTask = repository.saveTask(areaTask.id, {
        ...areaTask, hierarchy_target: `group:${root.id}`,
        scope_checklist: areaTask.scope_checklist.map(item => ({ controller_id: item.controller_id, done: item.controller_id === completedController }))
      }, admin);
      assert.equal(updatedTask.progress, 50);
      const taskAudit = repository.audit('task', areaTask.id)[0];
      assert.ok(Array.isArray(taskAudit.changes.scope_checklist.to));
      assert.ok(repository.tasks(plcA.code, admin).some(item => item.id === areaTask.id));
      assert.ok(repository.tasks(plcB.code, admin).some(item => item.id === areaTask.id));
      assert.equal(repository.overview(plcA.code).overall.tasks.total, repository.tasks(plcA.code, admin).length);

      const today = new Date().toISOString().slice(0, 10);
      const areaStatus = repository.saveStatus(null, {
        hierarchy_target: `group:${root.id}`, function_detail: 'Status całego obszaru TEST V7', category: 'Hardware', status: 'In progress'
      }, admin);
      const areaPoint = repository.savePoint(null, {
        hierarchy_target: `group:${root.id}`, title: 'Otwarty punkt całego obszaru TEST V7', status: 'Open', start_date: today, due_date: today
      }, admin);
      const areaGoal = repository.saveGoal(null, {
        hierarchy_target: `group:${root.id}`, title: 'Cel całego obszaru TEST V7', status: 'Open', due_date: today, links: []
      }, admin);
      for (const item of [areaStatus, areaPoint, areaGoal]) {
        assert.equal(item.controller_group_id, root.id);
        assert.equal(item.scope_is_group, true);
        assert.match(item.scope_label, /TEST V7/);
      }
      for (const scope of [plcA.code, plcB.code, `group:${areaA.id}`]) {
        assert.ok(repository.status(scope, admin).some(item => item.id === areaStatus.id));
        assert.ok(repository.points(scope, admin).some(item => item.id === areaPoint.id));
        assert.ok(repository.goals(scope, admin).some(item => item.id === areaGoal.id));
      }
      const outsideController = repository.controllers().find(item => ![plcA.id, plcB.id].includes(item.id));
      assert.ok(outsideController);
      assert.equal(repository.status(outsideController.code, admin).some(item => item.id === areaStatus.id), false);
      assert.equal(repository.points(outsideController.code, admin).some(item => item.id === areaPoint.id), false);
      assert.equal(repository.goals(outsideController.code, admin).some(item => item.id === areaGoal.id), false);
      const inheritedOverview = repository.overview(plcA.code);
      assert.equal(inheritedOverview.overall.status.total, repository.status(plcA.code, admin).length);
      assert.equal(inheritedOverview.overall.points.total, repository.points(plcA.code, admin).length);
      assert.equal(inheritedOverview.overall.goals.total, repository.goals(plcA.code, admin).length);
      assert.ok(inheritedOverview.status_breakdown.some(item => item.controller_group_id === root.id));
      const inheritedCalendar = repository.calendar({ from: today, to: today, scope: plcA.code, types: ['point', 'goal'], only_mine: false }, admin);
      assert.ok(inheritedCalendar.events.some(item => item.entity_type === 'point' && item.entity_id === areaPoint.id));
      assert.ok(inheritedCalendar.events.some(item => item.entity_type === 'goal' && item.entity_id === areaGoal.id));

      const status = repository.saveStatus(null, {
        controller: plcA.code, function_detail: 'Status przypisany do celu', category: 'Hardware', status: 'In progress'
      }, admin);
      assert.equal(status.controller_group_id, null);
      const goal = repository.saveGoal(null, { controller: plcA.code, title: 'Cel V7', status: 'Open', links: [] }, admin);
      const linkedStatus = repository.saveStatus(status.id, { ...status, controller: plcA.code, links: [{ entity_type: 'goal', entity_id: goal.id }] }, admin);
      assert.equal(linkedStatus.links.filter(link => link.entity_type === 'goal' && link.entity_id === goal.id).length, 1);
      assert.equal(repository.goals('all', admin).find(item => item.id === goal.id).links.filter(link => link.entity_type === 'status' && link.entity_id === status.id).length, 1);

      assert.equal(repository.users().find(user => user.id === admin.id).planner_enabled, 0);
      repository.setPlannerEnabled(admin.id, { planner_enabled: 1 });
      assert.ok(repository.planner(new Date().toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)).users.some(user => user.id === admin.id));
      assert.equal(repository.mySummary(admin).area_source, 'planner');

      const overview = repository.overview('all');
      assert.ok(overview.overall.goals.total >= 1);
      assert.ok(Array.isArray(overview.status_breakdown));
      assert.ok(overview.trends.week.every(point => point.goals && Number.isFinite(point.goals.total)));
      assert.equal(repository.projectBackup().version, 2);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V8 supports announcements, aggregated KPI trends, unified Planner requirements and configured Planner participants', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      const today = new Date().toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const roots = repository.controllerGroups().filter(item => !item.parent_id);
      const controller = repository.controllers()[0];
      const guestRecord = repository.saveUser(null, { username: 'v8guest', display_name: 'V8 Today Guest', password: 'secret123', project_role: 'user', planner_enabled: 0 });
      const guest = repository.me(guestRecord.id, 1);
      repository.setPlannerEnabled(guest.id, { planner_enabled: 0 });

      const status = repository.saveStatus(null, { controller: controller.code, function_detail: 'V8 test status', category: 'Hardware', status: 'In progress', milestone: 'legacy milestone' }, admin);
      assert.equal(status.milestone, '');
      const task = repository.saveTask(null, { controller: controller.code, title: 'V8 linked task', status: 'To do' }, admin);

      const announcement = repository.saveAnnouncement(null, {
        title: 'Wiadomość testowa V8', content: 'Treść dla zespołu', info_link: 'https://example.com',
        scope_group_ids: [roots[0].id], recipient_user_ids: [guest.id],
        links: [{ entity_type: 'task', entity_id: task.id }, { entity_type: 'task', entity_id: task.id }, { entity_type: 'status', entity_id: status.id }]
      }, admin);
      assert.deepEqual(announcement.scope_group_ids, [roots[0].id]);
      assert.deepEqual(announcement.recipient_user_ids, [guest.id]);
      assert.equal(announcement.links.length, 2);
      assert.equal(repository.announcements(guest)[0].can_edit, false);

      assert.throws(() => repository.savePlannerDay({ user_id: guest.id, plan_date: today, entries: [{ controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień' }] }, admin), /wyłączona z Plannera/);
      assert.throws(() => repository.savePlannerDay({ user_id: guest.id, plan_date: tomorrow, entries: [{ controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień' }] }, admin), /wyłączona z Plannera/);
      repository.setPlannerRequirements({ plan_date: today, controller_group_id: roots[0].id, online_required: 3, offline_required: 1, note: 'Rozruch' }, admin);
      const managerPlan = repository.planner(today, today, admin);
      const userPlan = repository.planner(today, today, guest);
      assert.equal(managerPlan.can_manage_requirements, true);
      assert.equal(managerPlan.users.some(item => item.id === guest.id), false);
      assert.equal(Object.hasOwn(managerPlan, 'available_today_users'), false);
      assert.equal(managerPlan.requirements.length, 2);
      assert.equal(userPlan.can_manage_requirements, false);
      assert.equal(userPlan.requirements.length, 0);
      assert.equal(managerPlan.area_day_summary.find(item => item.id === roots[0].id).days[0].online_required, 3);

      repository.setPlannerEnabled(guest.id, { planner_enabled: 1 });
      repository.savePlannerDay({ user_id: guest.id, plan_date: today, entries: [
        { controller_group_id: roots[0].id, work_mode: 'online', shift: 'Dzień' },
        { controller_group_id: roots[1].id, work_mode: 'online', shift: 'Dzień' }
      ] }, admin);
      const selectedEntries = repository.planner(today, today, admin).entries.filter(item => item.user_id === guest.id);
      repository.movePlannerEntry({ entry_id: selectedEntries[0].id, entry_ids: selectedEntries.map(item => item.id), target_user_id: guest.id, target_date: tomorrow, copy: true }, admin);
      const copiedEntries = repository.planner(today, tomorrow, admin).entries.filter(item => item.user_id === guest.id);
      assert.equal(copiedEntries.filter(item => item.plan_date === today).length, 2);
      assert.equal(copiedEntries.filter(item => item.plan_date === tomorrow).length, 2);

      const overview = repository.overview('all');
      const rootTrend = overview.hierarchy_trends.find(item => item.scope === `group:${roots[0].id}`);
      assert.ok(rootTrend);
      assert.ok(Array.isArray(rootTrend.trends.day));
      assert.ok(Array.isArray(rootTrend.trends.week));
      assert.ok(Array.isArray(rootTrend.trends.month));
      assert.equal(repository.projectBackup().version, 2);

      repository.deleteAnnouncement(announcement.id);
      assert.equal(repository.announcements(admin).some(item => item.id === announcement.id), false);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('Planner preserves official cross-project work until approval and excludes transport from ON/OFF headcount', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const sourceProjectId = 1;
    const targetProject = repository.availableProjects(account.id).find(project => project.id !== sourceProjectId);
    assert.ok(targetProject);
    const sourceProject = repository.availableProjects(account.id).find(project => project.id === sourceProjectId);
    assert.match(sourceProject.planner_color, /^#[0-9a-f]{6}$/);
    assert.match(targetProject.planner_color, /^#[0-9a-f]{6}$/);
    assert.ok(sourceProject.planner_short_code.length > 0 && sourceProject.planner_short_code.length <= 6);
    assert.ok(targetProject.planner_short_code.length > 0 && targetProject.planner_short_code.length <= 6);
    assert.notEqual(sourceProject.planner_color, targetProject.planner_color);
    const planDate = '2031-04-14';
    const rejectedDate = '2031-04-15';
    let workerId; let managerId; let observerId;
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(account.id, sourceProjectId);
      const worker = repository.saveUser(null, { username: 'cross.project.worker', display_name: 'Cross Project Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      workerId = worker.id;
      const manager = repository.saveUser(null, { username: 'cross.project.manager', display_name: 'Cross Project Manager', password: 'secret123', project_role: 'moderator', planner_enabled: 1 });
      managerId = manager.id;
      observerId = repository.saveUser(null, { username: 'cross.project.observer', display_name: 'Cross Project Observer', password: 'secret123', project_role: 'user', planner_enabled: 1 }).id;
      repository.savePlannerDay({ user_id: workerId, plan_date: planDate, entries: [{ activity_type: 'transport', duration_hours: 1.5 }] }, admin);
      const transportOnly = repository.planner(planDate, planDate, admin);
      assert.equal(transportOnly.summary[0].headcount, 0);
      assert.equal(transportOnly.summary[0].online_headcount, 0);
      assert.equal(transportOnly.summary[0].offline_headcount, 0);
      assert.equal(transportOnly.mode_summary.range_online, 0);
      assert.equal(transportOnly.mode_summary.range_offline, 0);
      repository.checkinPlanner(admin);
    });
    let targetGroupId;
    repository.withProject(targetProject.id, () => {
      const admin = repository.me(account.id, targetProject.id);
      repository.saveUser(workerId, { project_active: 1, planner_enabled: 1, assignable: 1 });
      repository.saveUser(managerId, { project_role: 'user', project_active: 1, planner_enabled: 0, assignable: 1 });
    });
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(managerId, sourceProjectId);
      repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [
        { user_id: workerId, plan_date: planDate, work_mode: 'online', shift: 'Noc', count_in_manpower: 1, note: 'Wsparcie nocnego rozruchu' },
        { user_id: workerId, plan_date: rejectedDate, work_mode: 'offline', shift: 'Dzień', count_in_manpower: 0 }
      ] }, admin);
      assert.equal(repository.planner(planDate, rejectedDate, admin).outgoing_cross_project_requests.length, 2);
    });
    repository.withProject(targetProject.id, () => {
      const admin = repository.me(account.id, targetProject.id);
      let planner = repository.planner(planDate, rejectedDate, admin);
      assert.equal(planner.incoming_cross_project_requests.length, 2);
      assert.ok(planner.shared_user_locks.some(lock => Number(lock.user_id) === Number(workerId) && Number(lock.project_id) === Number(sourceProjectId)), 'source checkout blocks the shared person in the target project');
      assert.equal(planner.shared_user_locks.find(lock => Number(lock.user_id) === Number(workerId)).affected_user_name, 'Cross Project Worker');
      assert.ok(repository.checkoutPlanner(admin), 'a second project can lock its own people while the earlier lock retains shared people');
      assert.ok(repository.planner(planDate,rejectedDate,admin).shared_user_locks.some(lock=>Number(lock.user_id)===Number(workerId)), 'shared person stays protected by the earlier checkout');
      assert.throws(() => repository.savePlannerDay({ user_id: workerId, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień' }] }, admin), /wyewidencjonowany/);
      assert.equal(planner.entries.filter(entry => entry.user_id === workerId).length, 1, 'global transport remains visible while work proposals wait');
      assert.equal(planner.proposed_entries.filter(entry => entry.user_id === workerId).length, 2, 'work proposals are presented separately from the official plan');
      assert.ok(planner.proposed_entries.every(entry => entry.cross_project_status === 'pending' && entry.is_proposal));
      const approved = planner.incoming_cross_project_requests.find(item => item.plan_date === planDate);
      const rejected = planner.incoming_cross_project_requests.find(item => item.plan_date === rejectedDate);
      repository.reviewPlannerCrossProjectRequest(approved.id, { action: 'approve' }, admin);
      repository.reviewPlannerCrossProjectRequest(rejected.id, { action: 'reject' }, admin);
      planner = repository.planner(planDate, rejectedDate, admin);
      const entry = planner.entries.find(item => item.user_id === workerId && item.plan_date === planDate);
      assert.equal(planner.entries.filter(item => item.user_id === workerId && item.plan_date === planDate && item.transport_mode !== 'transport_only').length, 1, 'approval creates exactly one official assignment');
      assert.equal(entry.work_mode, 'online');
      assert.equal(entry.shift, 'Noc');
      assert.equal(entry.controller_group_id, null);
      assert.equal(planner.entries.some(item => item.user_id === workerId && item.plan_date === rejectedDate), false);
      assert.ok(planner.users.some(user => user.id === workerId), 'worker remains an active participant of the target Planner');
      assert.equal(planner.incoming_cross_project_requests.length, 0);
      const approvedDayTime = planner.time_details.details.find(item => item.user_id === workerId && item.date === planDate);
      assert.equal(approvedDayTime.actual_hours, 10.5, 'transport must not increase working time');
      assert.equal(approvedDayTime.travel_hours, 1.5, 'transport must be exposed in the separate business-travel pool');
    });
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(managerId, sourceProjectId);
      const planner = repository.planner(planDate, rejectedDate, admin);
      assert.equal(planner.outgoing_cross_project_requests.length, 0);
      const externalEntry = planner.cross_project_entries.find(entry => entry.user_id === workerId && entry.plan_date === planDate && entry.project_id === targetProject.id);
      assert.equal(externalEntry.project_color, targetProject.planner_color);
      assert.equal(planner.summary.find(item => item.plan_date === planDate).online_headcount, 1, 'global headcount includes visible work from another project');
      assert.equal(planner.requirement_projects.find(project => Number(project.id) === Number(targetProject.id)).summary.find(item => item.plan_date === planDate).online_headcount, 1, 'project bar exposes its own visible headcount');
      assert.equal(planner.requirement_projects.find(project => Number(project.id) === Number(sourceProjectId)).summary.find(item => item.plan_date === planDate).headcount, 0, 'transport does not increase source project headcount');
      const observer = repository.me(observerId, sourceProjectId);
      const observerPlanner = repository.planner(planDate, planDate, observer);
      assert.ok(observerPlanner.cross_project_entries.some(entry => entry.user_id === workerId && entry.project_id === targetProject.id), 'ordinary project participant sees other participants work in related projects');
      const observerTargetSummary = observerPlanner.requirement_projects.find(project => Number(project.id) === Number(targetProject.id));
      assert.equal(observerTargetSummary.summary.find(item => item.plan_date === planDate).online_headcount, 1, 'ordinary participant sees staffing per related project');
      assert.deepEqual(observerTargetSummary.area_day_summary, [], 'ordinary participant does not receive area staffing details');
      assert.deepEqual(observerTargetSummary.requirements, [], 'ordinary participant does not receive requirement comparisons');
      const sourceDayTime = planner.time_details.details.find(item => item.user_id === workerId && item.date === planDate);
      assert.equal(sourceDayTime.actual_hours, 10.5);
      assert.equal(sourceDayTime.travel_hours, 1.5);
      const transportUpdate = repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [{
        user_id: workerId, plan_date: planDate, transport_only_update: 1, entries: [{ activity_type: 'transport', duration_hours: 2.25, note: 'Transport bez akceptacji' }]
      }] }, admin);
      assert.equal(transportUpdate.awaiting_approval, 0);
      assert.equal(transportUpdate.directly_saved, 1);
      repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [{
        user_id: workerId, plan_date: rejectedDate, replace_all: 1, note: 'Edycja planu i transportu', entries: [
          { activity_type: 'work', allow_without_area: 1, work_mode: 'offline', shift: 'Noc', count_in_manpower: 1 },
          { activity_type: 'transport', duration_hours: 2, note: 'Transport międzyprojektowy' }
        ]
      }] }, admin);
    });
    repository.withProject(targetProject.id, () => {
      const admin = repository.me(account.id, targetProject.id);
      let planner = repository.planner(rejectedDate, rejectedDate, admin);
      const pending = planner.incoming_cross_project_requests[0];
      assert.equal(Number(pending.includes_transport), 0, 'transport never waits for approval');
      assert.equal(Number(pending.linked_entry_count), 0, 'proposed work is stored as a version, not as an active Planner entry');
      assert.equal(planner.entries.filter(item => item.user_id === workerId && item.plan_date === rejectedDate).length, 1);
      assert.equal(planner.proposed_entries.filter(item => item.user_id === workerId && item.plan_date === rejectedDate).length, 1);
      assert.equal(planner.entries.find(item => item.user_id === workerId && item.plan_date === rejectedDate && item.transport_mode === 'transport_only').cross_project_status ?? null, null);
      assert.equal(planner.proposed_entries.find(item => item.user_id === workerId && item.plan_date === rejectedDate).cross_project_status, 'pending');
      repository.reviewPlannerCrossProjectRequest(pending.id, { action: 'approve' }, admin);
      planner = repository.planner(rejectedDate, rejectedDate, admin);
      assert.equal(planner.entries.find(item => item.user_id === workerId && item.transport_mode !== 'transport_only').cross_project_status, 'approved');
      assert.equal(planner.entries.find(item => item.user_id === workerId && item.transport_mode === 'transport_only').cross_project_status ?? null, null);
    });
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(managerId, sourceProjectId);
      const deletion = repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [{
        user_id: workerId, plan_date: planDate, replace_all: 1, entries: []
      }] }, admin);
      assert.equal(deletion.awaiting_approval, 1, 'removal by a non-manager of the target project waits for approval');
    });
    repository.withProject(targetProject.id, () => {
      const admin = repository.me(account.id, targetProject.id);
      let planner = repository.planner(planDate, planDate, admin);
      let pendingDelete = planner.incoming_cross_project_requests.find(item => item.plan_date === planDate);
      assert.ok(pendingDelete, 'target project receives the deletion request');
      assert.equal(planner.entries.filter(item => item.user_id === workerId && item.transport_mode !== 'transport_only').length, 1, 'official assignment remains until the deletion is approved');
      assert.equal(planner.entries.find(item => item.user_id === workerId && item.transport_mode !== 'transport_only').pending_delete, true);
      assert.equal(planner.proposed_entries.filter(item => item.user_id === workerId).length, 0, 'deletion does not fabricate an offline proposal');
      repository.reviewPlannerCrossProjectRequest(pendingDelete.id, { action: 'reject' }, admin);
      planner = repository.planner(planDate, planDate, admin);
      assert.equal(planner.entries.filter(item => item.user_id === workerId && item.transport_mode !== 'transport_only').length, 1, 'rejecting a deletion preserves the official assignment');
      assert.equal(planner.entries.find(item => item.user_id === workerId && item.transport_mode !== 'transport_only').work_mode, 'online', 'rejection never changes the assignment into offline work');
    });
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(managerId, sourceProjectId);
      repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [{
        user_id: workerId, plan_date: planDate, replace_all: 1, entries: []
      }] }, admin);
    });
    repository.withProject(targetProject.id, () => {
      const admin = repository.me(account.id, targetProject.id);
      let planner = repository.planner(planDate, planDate, admin);
      const pendingDelete = planner.incoming_cross_project_requests.find(item => item.plan_date === planDate);
      repository.reviewPlannerCrossProjectRequest(pendingDelete.id, { action: 'approve' }, admin);
      planner = repository.planner(planDate, planDate, admin);
      assert.equal(planner.entries.filter(item => item.user_id === workerId && item.transport_mode !== 'transport_only').length, 0, 'approved deletion removes the official assignment');
      assert.equal(planner.entries.some(item => item.user_id === workerId && item.transport_mode !== 'transport_only' && item.work_mode === 'offline'), false, 'approved deletion does not create fallback offline work');
      repository.saveUser(managerId, { project_role: 'moderator', project_active: 1, planner_enabled: 0, assignable: 1 });
      targetGroupId = repository.controllerGroups().find(item => !item.parent_id).id;
    });
    repository.withProject(sourceProjectId, () => {
      const admin = repository.me(managerId, sourceProjectId);
      const direct = repository.createPlannerCrossProjectRequests({ target_project_id: targetProject.id, items: [{ user_id: workerId, plan_date: rejectedDate, replace_all: 1, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', count_in_manpower: 1 }, { activity_type: 'transport', duration_hours: 1.25 }] }] }, admin);
      assert.equal(direct.awaiting_approval, 0, 'a manager of the target project edits it directly');
      assert.equal(direct.directly_saved, 1);
      repository.setPlannerRequirementsBatch({ project_id: targetProject.id, items: [{ plan_date: rejectedDate, controller_group_id: targetGroupId, online_required: 3, offline_required: 2 }] }, admin);
      const planner = repository.planner(rejectedDate, rejectedDate, admin);
      assert.equal(planner.outgoing_cross_project_requests.length, 0);
      assert.equal(planner.assignment_projects.find(project => project.id === targetProject.id).can_manage, true);
      const related = planner.requirement_projects.find(project => Number(project.id) === Number(targetProject.id));
      assert.ok(related, 'related target project requirements are visible from the source Planner');
      assert.equal(related.requirements.find(item => Number(item.controller_group_id) === Number(targetGroupId) && item.work_mode === 'online').required_count, 3);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('Planner reconciles undone changes, secures day history and links information notifications to the planned date', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const projectId = 1; const planDate = '2031-05-03';
    repository.withProject(projectId, () => {
      const admin = repository.me(account.id, projectId);
      const worker = repository.saveUser(null, { username: 'planner.history.worker', display_name: 'Planner History Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      const observer = repository.saveUser(null, { username: 'planner.history.observer', display_name: 'Planner History Observer', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Zmiana do cofnięcia' }] }, admin);
      let planner = repository.planner(planDate, planDate, admin);
      assert.equal(planner.information_queue.filter(item => item.status === 'pending').length, 1);
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Druga zmiana przed cofnięciem' }] }, admin);
      assert.equal(repository.planner(planDate, planDate, admin).information_queue.filter(item => item.status === 'pending').length, 1, 'multiple edits of one day remain one information item');
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [] }, admin);
      planner = repository.planner(planDate, planDate, admin);
      assert.equal(planner.information_queue.filter(item => item.status === 'pending').length, 0, 'undo to the pending baseline removes the information item');
      assert.equal(repository.plannerDayHistory(worker.id, planDate, admin).length, 3, 'the audit trail still records all changes and their reversal');

      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Plan przekazany pracownikowi' }] }, admin);
      planner = repository.planner('2031-01-01', '2031-01-02', admin);
      const pending = planner.information_queue.filter(item => item.status === 'pending');
      assert.equal(pending.length, 1, 'pending changes remain visible outside the currently displayed Planner range');
      assert.equal(pending[0].plan_date, planDate);
      repository.updatePlannerInformation({ from: planDate, to: planDate, notify_users: 1 }, admin);
      const notification = repository.notifications(repository.me(worker.id, projectId)).find(item => item.title.startsWith('Zmiany w Twoim planie'));
      assert.ok(notification.title.includes(planDate));
      assert.equal(repository.plannerHistoryEntry(notification.entity_id, repository.me(worker.id, projectId)).plan_date, planDate);
      assert.throws(() => repository.plannerDayHistory(worker.id, planDate, repository.me(observer.id, projectId)), /tylko historię własnego planu/);
      assert.equal(repository.plannerDayHistory(worker.id, planDate, repository.me(worker.id, projectId)).length, 4);
    });
  } finally { repository.close(); rmSync(temporary.directory, { recursive: true, force: true }); }
});

test('Planner tracks foreign work, duration, manpower and time changes, delivers snapshots once and clears complete days', () => {
  const temporary=temporaryDatabase();const repository=openDatabase(temporary.path);
  try{repository.withProject(1,()=>{
    const admin=repository.me(repository.authenticate('admin').id);
    const worker=repository.saveUser(null,{username:'planner.delivery.worker',display_name:'Delivery Worker',password:'secret123',project_role:'user',planner_enabled:1});
    const observer=repository.saveUser(null,{username:'planner.delivery.observer',display_name:'Delivery Observer',password:'secret123',project_role:'user',planner_enabled:1});
    const foreign=repository.saveProject(null,{code:'DELIVERY',planner_short_code:'DLV',name:'Delivery project',active:1});
    repository.withProject(foreign.id,()=>repository.saveUser(worker.id,{project_active:1,planner_enabled:1,project_role:'user'}));
    const dates=['2032-04-05','2032-04-06'];
    const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',count_in_manpower:1,note:'Plan początkowy'};
    const transport={activity_type:'transport',duration_hours:2,note:'Podróż'};
    for(const date of dates)repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[work,transport]},admin);
    repository.updatePlannerInformation({from:dates[0],to:dates[1],notify_users:0},admin);
    repository.createPlannerCrossProjectRequests({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:dates[0],entries:[{...work,note:'Praca w innym projekcie'}],replace_all:1}]},admin);
    let pending=repository.planner(dates[0],dates[1],admin).information_queue.filter(item=>item.status==='pending');
    assert.equal(pending.length,1,'direct foreign edits enter the source manager information queue');
    repository.savePlannerDay({user_id:worker.id,plan_date:dates[0],entries:[work,{...transport,duration_hours:3.5}]},admin);
    repository.savePlannerDay({user_id:worker.id,plan_date:dates[1],entries:[{...work,count_in_manpower:0},transport],overtime_raw_balance_override:5},admin);
    pending=repository.planner(dates[0],dates[1],admin).information_queue.filter(item=>item.status==='pending');
    assert.equal(pending.length,2,'time, transport duration and manpower edits are tracked');
    const employee=repository.me(worker.id);assert.equal(repository.notifications(employee).length,0,'draft edits require explicit handover');
    const sent=repository.updatePlannerInformation({ids:pending.map(item=>item.id),notify_users:1},admin);
    assert.equal(sent.notified_users,1);assert.equal(sent.updated,2);
    const notification=repository.notifications(employee)[0];assert.equal(notification.has_planner_changes,true);
    const snapshot=repository.plannerNotificationDetails(notification.id,employee);
    assert.deepEqual(snapshot.days.map(day=>day.plan_date),dates);
    assert.ok(snapshot.days[0].changes.some(change=>change.to?.duration_hours===3.5));
    assert.ok(snapshot.days[0].changes.some(change=>change.to?.project_id===foreign.id));
    assert.ok(snapshot.days[1].changes.some(change=>change.type==='time'));
    assert.ok(snapshot.days[1].changes.some(change=>change.to?.count_in_manpower===0));
    assert.throws(()=>repository.plannerNotificationDetails(notification.id,repository.me(observer.id)),/Nie znaleziono/);
    repository.savePlannerDay({user_id:worker.id,plan_date:dates[0],entries:[{...work,note:'Zmiana po wysłaniu'},transport]},admin);
    assert.deepEqual(repository.plannerNotificationDetails(notification.id,employee),snapshot,'delivered summary does not change with later edits');
    assert.equal(repository.updatePlannerInformation({ids:pending.map(item=>item.id),notify_users:1},admin).updated,0,'delivery retry does not resend informed records');
    assert.equal(repository.notifications(employee).length,1);
    assert.ok(repository.markNotificationRead(notification.id,employee).read_at);
    const raw=repository.createPlannerRawPlan({name:'Delivery RAW',from_date:dates[0],to_date:dates[1]},admin);
    repository.savePlannerRawDay(raw.id,{target_project_id:foreign.id,user_id:worker.id,plan_date:dates[0],entries:[{...work,note:'Tylko zmiana obcego projektu RAW'}]},admin);
    const published=repository.publishPlannerRawPlan(raw.id,{notify_users:1},admin);assert.equal(published.notified_users,1);
    const deliveries=repository.notifications(employee);assert.equal(deliveries.length,2);
    assert.ok(deliveries.every(item=>item.has_planner_changes&&item.title.startsWith('Zmiany w Twoim planie')),'RAW and manual handover share one delivery format');
    assert.equal(repository.planner(dates[0],dates[1],admin).information_queue.filter(item=>item.status==='pending').length,0);
    const rawMessage=deliveries.find(item=>item.id!==notification.id);
    assert.ok(JSON.stringify(repository.plannerNotificationDetails(rawMessage.id,employee)).includes('Tylko zmiana obcego projektu RAW'));
    repository.savePlannerDay({user_id:worker.id,plan_date:dates[0],entries:[{...work,allocated_hours:4}]},admin);
    repository.createPlannerCrossProjectRequests({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:dates[0],entries:[{...work,allocated_hours:6.5}],replace_all:1}]},admin);
    assert.throws(()=>repository.savePlannerDay({user_id:worker.id,plan_date:dates[0],entries:[],clear_all_projects:1,overtime_raw_balance_override:'bad'},admin),/Saldo nadgodzin/);
    assert.ok(repository.planner(dates[0],dates[0],admin).cross_project_entries.some(entry=>entry.user_id===worker.id),'failed validation rolls back foreign project deletion');
    const undoIds=[];
    for(const date of dates)undoIds.push(repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[],clear_all_projects:1,absence_type:'',work_start_time:'',work_end_time:'',actual_hours_adjustment:0,overtime_raw_adjustment:0,overtime_weighted_adjustment:0,overtime_raw_balance_override:null,overtime_weighted_balance_override:null},admin).undo_history_id);
    const cleared=repository.planner(dates[0],dates[1],admin);
    assert.equal([...cleared.entries,...cleared.cross_project_entries].filter(entry=>entry.user_id===worker.id).length,0,'complete day clearing includes foreign projects and global transport');
    assert.equal(cleared.time_adjustments.filter(item=>item.user_id===worker.id).length,0);
    const redo=repository.restorePlannerDayChange(undoIds[0],admin);
    const restored=repository.planner(dates[0],dates[0],admin);
    assert.ok(restored.entries.some(entry=>entry.user_id===worker.id));
    assert.ok(restored.cross_project_entries.some(entry=>entry.user_id===worker.id&&entry.project_id===foreign.id),'undo restores foreign work too');
    repository.restorePlannerDayChange(redo.undo_history_id,admin);
    assert.equal(repository.planner(dates[0],dates[0],admin).cross_project_entries.filter(entry=>entry.user_id===worker.id).length,0,'redo removes foreign work again');
    repository.createPlannerCrossProjectRequests({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:dates[0],entries:[work],replace_all:1}]},admin);
    assert.throws(()=>repository.restorePlannerDayChange(undoIds[0],admin),/zmienił się/,'undo must not overwrite edits made after deletion');
    repository.checkinPlanner(admin);
    const managerAccount=repository.saveUser(null,{username:'planner.clear.manager',display_name:'Clear Manager',password:'secret123',project_role:'moderator',planner_enabled:0});
    repository.withProject(foreign.id,()=>repository.saveUser(managerAccount.id,{project_active:1,project_role:'user',planner_enabled:0}));
    const manager=repository.me(managerAccount.id);
    const requestedClear=repository.savePlannerDay({user_id:worker.id,plan_date:dates[0],entries:[],clear_all_projects:1},manager);
    assert.equal(requestedClear.awaiting_approval,1,'foreign deletion still requires its project manager approval');
    assert.ok(requestedClear.cross_project_entries.some(entry=>entry.user_id===worker.id),'unapproved foreign work remains official');
    const redelete=repository.restorePlannerDayChange(requestedClear.undo_history_id,manager);
    assert.equal(repository.planner(dates[0],dates[0],manager).outgoing_cross_project_requests.length,0,'undo cancels an unapproved removal');
    repository.restorePlannerDayChange(redelete.undo_history_id,manager);
    const addedProposal=repository.createPlannerCrossProjectRequests({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:dates[1],entries:[work],replace_all:1}]},manager);
    assert.equal(addedProposal.undo_history_ids.length,1,'pending additions also return an undo record');
    const redoProposal=repository.restorePlannerDayChange(addedProposal.undo_history_ids[0],manager);
    assert.ok(!repository.planner(dates[1],dates[1],manager).outgoing_cross_project_requests.some(row=>row.plan_date===dates[1]));
    repository.restorePlannerDayChange(redoProposal.undo_history_id,manager);
    assert.ok(repository.planner(dates[1],dates[1],manager).outgoing_cross_project_requests.some(row=>row.plan_date===dates[1]),'redo restores pending addition without bypassing approval');
    repository.checkinPlanner(manager);
    repository.withProject(foreign.id,()=>{
      const targetAdmin=repository.me(admin.id,foreign.id);const request=repository.planner(dates[0],dates[0],targetAdmin).incoming_cross_project_requests.find(row=>row.user_id===worker.id);
      repository.reviewPlannerCrossProjectRequest(request.id,{action:'approve'},targetAdmin);
      assert.equal(repository.planner(dates[0],dates[0],targetAdmin).entries.filter(entry=>entry.user_id===worker.id).length,0);
    });
  });}finally{repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});

test('V9 supports guarded duplication, comments, pushes, calendar ranges and work-time calculation', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    repository.withProject(1, () => {
      const admin = repository.me(account.id, 1);
      const controller = repository.controllers()[0];
      const root = repository.controllerGroups().find(item => !item.parent_id);
      const workerRecord = repository.saveUser(null, {
        username: 'v9worker', display_name: 'V9 Worker', password: 'secret123', project_role: 'user', planner_enabled: 1
      });
      const worker = repository.me(workerRecord.id, 1);

      const requirement = repository.saveCompletionRequirement(null, {
        name: 'Pomiary odbiorowe V9', description: 'Zapotrzebowanie przypisywane do elementów.'
      });

      const statusBatch = repository.bulkCreateStatus({
        controller: controller.code,
        names: ['Powtarzalna nazwa V9', 'Powtarzalna nazwa V9'],
        category: 'Hardware', status: 'Not started', requirement_ids: [requirement.id]
      }, admin);
      assert.equal(statusBatch.created, 2);
      assert.equal(statusBatch.items.every(item => item.requirement_ids.includes(requirement.id)), true);
      assert.equal(repository.status('all', admin).filter(item => item.function_detail === 'Powtarzalna nazwa V9').length, 2);

      const task = repository.saveTask(null, {
        controller: controller.code, title: 'Zadanie V9', description: 'Kontrola duplikatu',
        status: 'To do', start_date: '2026-10-08', due_date: '2026-10-10',
        direct_assignee_user_ids: [worker.id],
        checklist: [{ text: 'Potwierdzić wynik', done: false, weight: 2, owner_user_id: worker.id }],
        requirement_ids: [requirement.id]
      }, admin);
      assert.deepEqual(task.requirement_ids, [requirement.id]);
      assert.ok(repository.notifications(worker, 50).some(item => item.kind === 'assignment' && item.entity_id === task.id));
      assert.throws(() => repository.saveTask(null, {
        ...task, controller: controller.code, duplicate_source_id: task.id,
        checklist: task.checklist, direct_assignee_user_ids: task.direct_assignee_user_ids, requirement_ids: task.requirement_ids, links: task.links
      }, admin), /musi różnić się/);
      const duplicate = repository.saveTask(null, {
        ...task, controller: controller.code, title: 'Zadanie V9 — kopia zmieniona', duplicate_source_id: task.id,
        checklist: task.checklist, direct_assignee_user_ids: task.direct_assignee_user_ids, requirement_ids: task.requirement_ids, links: task.links
      }, admin);
      assert.notEqual(duplicate.id, task.id);

      const comment = repository.addComment({ entity_type: 'task', entity_id: task.id, content: 'Proszę potwierdzić wynik testu.' }, admin);
      assert.equal(comment.user_name, admin.display_name);
      assert.ok(repository.tasks('all', worker).find(item => item.id === task.id).comments.some(item => item.id === comment.id));
      assert.ok(repository.notifications(worker, 50).some(item => item.kind === 'comment' && item.entity_id === task.id));
      assert.ok(repository.audit('task', task.id).some(item => item.changes.comment?.to === 'Proszę potwierdzić wynik testu.'));

      const point = repository.savePoint(null, {
        controller: controller.code, title: 'Punkt V9', owner_user_id: worker.id,
        start_date: '2026-10-08', due_date: '2026-10-11', reminder_date: '2026-10-09', requirement_ids: [requirement.id]
      }, admin);
      assert.deepEqual(point.requirement_ids, [requirement.id]);
      const pointWithoutReminder = repository.savePoint(point.id, { ...point, controller: controller.code, reminder_date: null }, admin);
      assert.equal(pointWithoutReminder.reminder_date, null);
      assert.equal(repository.calendar({ from: '2026-10-08', to: '2026-10-11', types: ['task'], only_mine: false }, admin).events.some(item => item.entity_id === task.id && item.start_date === '2026-10-08' && item.end_date === '2026-10-10'), true);
      const undated = repository.saveTask(null, { controller: controller.code, title: 'Bez dat V9' }, admin);
      assert.equal(repository.calendar({ from: '2026-10-01', to: '2026-10-31', types: ['task'], only_mine: false }, admin).events.some(item => item.entity_id === undated.id), false);

      const announcement = repository.saveAnnouncement(null, {
        title: 'Komunikat V9', content: 'Wymagane potwierdzenie odczytu.', scope_group_ids: [root.id], recipient_user_ids: [worker.id]
      }, admin);
      assert.equal(repository.notifications(admin, 50).some(item => item.kind === 'announcement' && item.entity_id === announcement.id), false, 'the author should not receive an unread notification for their own message');
      assert.ok(repository.notifications(worker, 50).some(item => item.kind === 'announcement' && item.entity_id === announcement.id));
      repository.acknowledgeAnnouncement(announcement.id, worker);
      assert.equal(repository.announcements(admin).find(item => item.id === announcement.id).accepted_users.some(item => item.user_id === worker.id), true);

      repository.savePlannerDay({
        user_id: worker.id, plan_date: '2026-10-08', entries: [{ controller_group_id: root.id, work_mode: 'online', shift: 'Dzień' }]
      }, admin);
      const hoursBeforeHoliday = repository.planner('2026-10-08', '2026-10-08', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(hoursBeforeHoliday.is_holiday, 0);
      assert.equal(hoursBeforeHoliday.overtime_weighted, 3.75);
      repository.savePlannerHoliday(null, { holiday_date: '2026-10-08', name: 'Święto testowe V9' }, admin);
      const hoursAfterHoliday = repository.planner('2026-10-08', '2026-10-08', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(hoursAfterHoliday.is_holiday, 1);
      assert.equal(hoursAfterHoliday.overtime_weighted, 21, 'dodanie święta musi natychmiast przeliczyć wcześniej zaplanowaną pracę');
      repository.savePlannerDay({ user_id: worker.id, plan_date: '2026-10-09', absence_type: 'vacation', absence_note: 'Urlop' }, admin);
      repository.savePlannerDay({ user_id: worker.id, plan_date: '2026-10-10', absence_type: 'time_off', absence_note: 'Odbiór nadgodzin' }, admin);
      const timeOffHolidayRecord = repository.savePlannerHoliday(null, { holiday_date: '2026-10-10', name: 'Święto wolnego V9' }, admin);
      const timeOffHoliday = repository.planner('2026-10-10', '2026-10-10', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(timeOffHoliday.overtime_weighted, 0, 'wolne z nadgodzin nie może obciążać salda w święto');
      repository.deletePlannerHoliday(timeOffHolidayRecord.id);
      const timeOffWeekend = repository.planner('2026-10-10', '2026-10-10', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(timeOffWeekend.overtime_weighted, 0, 'wolne nie może obciążać salda w sobotę');
      repository.savePlannerDay({
        user_id: worker.id, plan_date: '2026-10-11', entries: [{ activity_type: 'transport', controller_group_id: root.id, shift: 'Noc', transport_mode: 'transport_only', duration_hours: 3.5 }]
      }, admin);
      repository.setPlannerRequirementsBatch({ items: [{
        plan_date: '2026-10-08', controller_group_id: root.id, online_required: 2, offline_required: 1
      }] }, admin);
      const managerPlanner = repository.planner('2026-10-08', '2026-10-11', admin);
      const workerPlanner = repository.planner('2026-10-08', '2026-10-11', worker);
      const workerHours = managerPlanner.time_details.users.find(item => item.user_id === worker.id);
      assert.equal(workerHours.actual_hours, 10.5);
      assert.equal(workerHours.credited_hours, 8);
      assert.equal(workerHours.travel_hours, 3.5);
      assert.equal(workerHours.overtime_balance, 21);
      const transportTime = managerPlanner.time_details.details.find(item => item.user_id === worker.id && item.date === '2026-10-11');
      assert.equal(transportTime.actual_hours, 0);
      assert.equal(transportTime.travel_hours, 3.5);
      assert.equal(transportTime.overtime_weighted, 0, 'transport must never generate overtime');
      const emptyWeekday = repository.planner('2026-10-12', '2026-10-12', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(emptyWeekday.overtime_weighted, -8, 'an empty working day must debit the overtime pool');
      const emptyWeekend = repository.planner('2026-10-17', '2026-10-17', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(emptyWeekend.overtime_weighted, 0, 'an empty weekend must not debit the overtime pool');
      const emptyHolidayRecord = repository.savePlannerHoliday(null, { holiday_date: '2026-10-13', name: 'Pusty dzień świąteczny V9' }, admin);
      const emptyHoliday = repository.planner('2026-10-13', '2026-10-13', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(emptyHoliday.overtime_weighted, 0, 'an empty configured holiday must not debit the overtime pool');
      repository.deletePlannerHoliday(emptyHolidayRecord.id);
      const normalizedTransport = managerPlanner.entries.find(item => item.user_id === worker.id && item.plan_date === '2026-10-11');
      assert.equal(normalizedTransport.controller_group_id, null, 'transport must not retain a project area');
      assert.equal(normalizedTransport.shift, 'Dzień', 'transport must not retain a selected work shift');
      assert.equal(managerPlanner.summary.find(item => item.plan_date === '2026-10-11').offline_headcount, 0, 'transport must remain outside ON/OFF headcount');
      assert.equal(managerPlanner.area_day_summary.find(item => item.id === root.id).days[0].online_required, 2);
      assert.equal(workerPlanner.requirements.length, 0);
      assert.equal(workerPlanner.time_details, null);

      assert.equal(repository.projectBackup().version, 2);
      assert.ok(Array.isArray(repository.projectBackup().tables.completion_requirements));
      assert.ok(Array.isArray(repository.projectBackup().tables.entity_requirements));
      assert.equal(repository.projectBackup().tables.entity_requirement_status, undefined);
      assert.ok(Array.isArray(repository.projectBackup().tables.entity_comments));
      assert.ok(Array.isArray(repository.projectBackup().tables.planner_absences));
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V10 supports live-safe edits, scoped notes, targeted news, passwords and Planner corrections', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    repository.withProject(1, () => {
      const workerRecord = repository.saveUser(null, { username: 'v10worker', display_name: 'V10 Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      const worker = repository.me(workerRecord.id);
      const root = repository.controllerGroups().find(item => !item.parent_id);
      const controller = repository.controllers()[0];

      const note = repository.saveNote(null, { hierarchy_target: `group:${root.id}`, note_date: '2026-10-08', content: 'Notatka całego obszaru', shift: 'Dzień' }, admin);
      assert.equal(note.controller_group_id, root.id);
      assert.match(note.scope_label, new RegExp(root.name));

      const label = repository.saveAnnouncementLabel(null, { name: 'Pilne V10', color: 'red' });
      const announcement = repository.saveAnnouncement(null, { title: 'Tylko dla pracownika', content: 'Potwierdź odbiór.', importance: 'Krytyczna', label_ids: [label.id], recipient_user_ids: [worker.id] }, admin);
      assert.deepEqual(announcement.label_ids, [label.id]);
      assert.equal(repository.announcements(worker).find(item => item.id === announcement.id).requires_ack, true);
      assert.equal(repository.announcements(admin).find(item => item.id === announcement.id).requires_ack, false);
      assert.throws(() => repository.acknowledgeAnnouncement(announcement.id, admin), /nie wymaga potwierdzenia/i);
      assert.equal(repository.acknowledgeAnnouncement(announcement.id, worker).accepted_by_me, true);

      const task = repository.saveTask(null, { controller: controller.code, title: 'Edycja współbieżna V10' }, admin);
      const stale = { ...task };
      const updated = repository.saveTask(task.id, { ...task, title: 'Najnowszy tytuł', updated_at: task.updated_at }, admin);
      assert.equal(updated.title, 'Najnowszy tytuł');
      assert.throws(() => repository.saveTask(task.id, { ...stale, title: 'Stary zapis', updated_at: stale.updated_at }, admin), /zmieniony przez inną osobę/i);

      repository.savePlannerDay({ user_id: worker.id, plan_date: '2026-10-08', entries: [{activity_type:'work',allow_without_area:1,work_mode:'online',work_period:{start:'06:00',end:'15:00',break_minutes:0}}], overtime_raw_balance_override:3, overtime_weighted_balance_override:4.5, adjustment_note: 'Korekta testowa' }, admin);
      const detail = repository.planner('2026-10-08', '2026-10-08', admin).time_details.details.find(item => item.user_id === worker.id);
      assert.equal(detail.actual_hours, 9);
      assert.equal(detail.overtime_raw, 1);
      assert.equal(detail.overtime_weighted, 1.5);
      assert.equal(detail.overtime_raw_cumulative, 3);
      assert.equal(detail.adjustment_note, 'Korekta testowa');
      repository.savePlannerHolidaysBulk({ items: [{ holiday_date: '2026-12-25', name: 'Boże Narodzenie' }] }, admin);
      assert.ok(repository.config().planner_holidays.some(item => item.holiday_date === '2026-12-25'));

      repository.changeOwnPassword(admin.id, { current_password: 'test-password', new_password: 'new-password-10' });
      assert.ok(verifyPassword('new-password-10', repository.authenticate('admin').password_hash));
      repository.resetUserPassword(worker.id, { new_password: 'worker-password-10' });
      assert.ok(verifyPassword('worker-password-10', repository.authenticate('v10worker').password_hash));

      const backup = repository.projectBackup();
      assert.equal(backup.version, 2);
      assert.ok(Array.isArray(backup.tables.announcement_labels));
      assert.ok(Array.isArray(backup.tables.planner_time_adjustments));
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V11 supports assignment visibility and manual working-time balance overrides', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    repository.withProject(1, () => {
      const worker = repository.saveUser(null, { username: 'v11worker', display_name: 'V11 Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      assert.equal(worker.assignable, 1);
      assert.equal(repository.saveUser(worker.id, { assignable: 0 }).assignable, 0);
      assert.equal(repository.saveUser(worker.id, { assignable: 1 }).assignable, 1);

      repository.savePlannerDay({
        user_id: worker.id, plan_date: '2026-10-08', entries: [{activity_type:'work',allow_without_area:1,work_mode:'online',work_period:{start:'07:00',end:'16:00',break_minutes:0}}],
        overtime_raw_balance_override: 5, overtime_weighted_balance_override: 7, adjustment_note: 'Otwarcie okresu'
      }, admin);
      repository.savePlannerDay({
        user_id: worker.id, plan_date: '2026-10-09', entries: [{activity_type:'work',allow_without_area:1,work_mode:'online',work_period:{start:'07:00',end:'17:30',break_minutes:0}}]
      }, admin);
      const planner = repository.planner('2026-10-09', '2026-10-09', admin);
      const detail = planner.time_details.details.find(item => item.user_id === worker.id);
      assert.equal(detail.actual_hours, 10.5);
      assert.equal(detail.overtime_raw, 2.5);
      assert.equal(detail.overtime_weighted, 3.75);
      assert.equal(detail.overtime_raw_cumulative, 7.5);
      assert.equal(detail.overtime_weighted_cumulative, 10.75);
      assert.equal(planner.time_details.users.find(item => item.user_id === worker.id).overtime_balance, 10.75);
      assert.equal(repository.projectBackup().version, 2);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('operational views support dependencies, handovers and automation', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    repository.withProject(1, () => {
      const workerRecord = repository.saveUser(null, { username: 'v12worker', display_name: 'V12 Worker', password: 'secret123', project_role: 'user' });
      const worker = repository.me(workerRecord.id);
      const personalView = repository.saveSavedView(null, { module: 'tasks', name: 'Moje pilne', visibility: 'personal', is_default: 1, config: { grouping: 'priority', filters: { priority: ['High'] } } }, admin);
      repository.saveSavedView(null, { module: 'tasks', name: 'Zespół — terminy', visibility: 'team', config: { sort: { key: 'due_date', direction: 1 } } }, admin);
      assert.equal(repository.savedViews(admin).length, 2);
      assert.equal(repository.savedViews(worker).length, 1);
      assert.equal(personalView.is_default, 1);

      const controller = repository.controllers()[0].code;
      const first = repository.saveTask(null, { controller, title: 'V12 Analiza', owner_user_id: worker.id, start_date: '2026-10-01', due_date: '2026-10-02', priority: 'High' }, admin);
      const second = repository.saveTask(null, { controller, title: 'V12 Implementacja', owner_user_id: worker.id, start_date: '2026-10-03', due_date: '2026-10-05', dependency_task_ids: [first.id] }, admin);
      const third = repository.saveTask(null, { controller, title: 'V12 Odbiór', start_date: '2026-10-06', due_date: '2026-10-07', dependency_task_ids: [second.id] }, admin);
      const otherController = repository.controllers().find(item => item.code !== controller).code;
      const outsideScope = repository.saveTask(null, { controller: otherController, title: 'V12 Poza zakresem', due_date: '2026-10-02', priority: 'High' }, admin);
      assert.equal(repository.tasks('all', admin).find(item => item.id === second.id).blocked_by_dependencies, 1);
      assert.throws(() => repository.saveTask(first.id, { ...first, controller, dependency_task_ids: [third.id] }, admin), /cykl/i);
      const dependencyTab = repository.operations(admin, 'all', 'dependencies');
      const dependencies = dependencyTab.dependencies;
      assert.equal(dependencyTab.tab, 'dependencies');
      assert.equal(Object.hasOwn(dependencyTab, 'triage'), false, 'operations only prepares the requested tab');
      assert.equal(Object.hasOwn(dependencyTab, 'meetings'), false, 'meeting data stays lazy outside the meetings tab');
      assert.ok(dependencies.edges >= 2);
      assert.ok(dependencies.critical_path.length > 0);
      assert.ok(dependencies.blocked_tasks.some(item => item.entity_id === second.id));
      assert.ok(dependencies.blocked_tasks.some(item => item.entity_id === third.id));

      const triage = repository.operations(admin, 'all', 'triage').triage;
      assert.ok(triage.some(item => item.entity_type === 'task' && item.entity_id === third.id));
      const scopedTriage = repository.operations(admin, controller, 'triage').triage;
      assert.ok(scopedTriage.some(item => item.entity_type === 'task' && item.entity_id === third.id));
      assert.equal(scopedTriage.some(item => item.entity_type === 'task' && item.entity_id === outsideScope.id), false, 'operations follow the selected data scope');
      assert.equal(repository.triageBatch({ items: [{ entity_type: 'task', entity_id: third.id }], patch: { owner_user_id: worker.id, priority: 'Critical' } }, admin).updated, 1);

      const handover = repository.saveHandover(null, { handover_date: '2026-10-08', from_shift: 'Dzień', to_shift: 'Noc', title: 'Przekazanie V12', summary: 'Kontynuować odbiór.', items: [{ entity_type: 'task', entity_id: third.id }] }, admin);
      assert.equal(handover.items.length, 1);
      assert.equal(repository.acceptHandover(handover.id, worker).status, 'accepted');

      const rule = repository.saveAutomationRule(null, { name: 'V12 zaległe zadania', trigger_type: 'overdue', entity_types: ['task'], days_offset: 0, action_type: 'notify_assignees', target_priority: 'High', active: 1 }, admin);
      assert.equal(rule.active, 1);
      assert.ok(repository.runAutomations(admin).executed >= 1);
      assert.ok(repository.notifications(worker, 200).some(item => item.kind === 'automation'));
      const inactiveRule = repository.saveAutomationRule(null, { name: 'V12 jednorazowa', trigger_type: 'overdue', entity_types: ['task'], days_offset: 0, action_type: 'notify_managers', target_priority: 'High', active: 0 }, admin);
      assert.equal(inactiveRule.active, 0);
      assert.ok(repository.runAutomationRule(inactiveRule.id, admin).executed >= 1, 'an inactive rule can be run explicitly once');
      assert.ok(repository.runAutomationRule(inactiveRule.id, admin).executed >= 1, 'each explicit run is a new one-time execution');

      const backup = repository.projectBackup();
      assert.equal(backup.version, 2);
      for (const table of ['saved_views', 'task_dependencies', 'entity_dependencies', 'shift_handovers', 'automation_rules']) assert.ok(Array.isArray(backup.tables[table]));
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('dependency queue spans tasks, status and open points and rejects cross-module cycles', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    repository.withProject(1, () => {
      const controller = repository.controllers()[0].code;
      const task = repository.saveTask(null, { controller, title: 'Kolejka · przygotowanie', status: 'To do' }, admin);
      const status = repository.saveStatus(null, {
        controller, function_detail: 'Kolejka · test', category: 'General', status: 'Not started',
        dependency_refs: [{ entity_type: 'task', entity_id: task.id }]
      }, admin);
      const point = repository.savePoint(null, {
        controller, title: 'Kolejka · odbiór', status: 'Open',
        dependency_refs: [{ entity_type: 'status', entity_id: status.id }]
      }, admin);
      const finalTask = repository.saveTask(null, {
        controller, title: 'Kolejka · zamknięcie', status: 'To do',
        dependency_refs: [{ entity_type: 'status', entity_id: status.id }, { entity_type: 'point', entity_id: point.id }]
      }, admin);

      assert.equal(repository.tasks('all', admin).find(item => item.id === task.id).queue_state, 'ready');
      assert.equal(repository.status('all', admin).find(item => item.id === status.id).queue_state, 'blocked');
      assert.equal(repository.status('all', admin).find(item => item.id === status.id).status, 'Blocked');
      assert.equal(repository.points('all', admin).find(item => item.id === point.id).queue_state, 'blocked');
      assert.equal(repository.tasks('all', admin).find(item => item.id === finalTask.id).blocked_by_dependencies, 2);
      assert.throws(() => repository.savePoint(point.id, { ...point, controller, status: 'In progress' }, admin), /Najpierw ukończ/i);
      const blockedStatus = repository.status('all', admin).find(item => item.id === status.id);
      assert.throws(() => repository.saveStatus(status.id, { ...blockedStatus, controller, status: 'In progress' }, admin), /komentarza/i);
      const overriddenStatus = repository.saveStatus(status.id, { ...blockedStatus, controller, status: 'In progress', status_change_comment: 'Kontynuacja na podstawie zatwierdzonego obejścia.' }, admin);
      assert.equal(overriddenStatus.queue_state, 'in_progress');
      assert.equal(overriddenStatus.dependency_override, 1);
      assert.match(overriddenStatus.comments.at(-1).content, /pominięcie blokady/i);
      repository.saveStatus(status.id, { ...overriddenStatus, controller, status: 'Blocked' }, admin);
      assert.throws(() => repository.saveTask(task.id, {
        ...task, controller, dependency_refs: [{ entity_type: 'point', entity_id: point.id }]
      }, admin), /cykl/i);

      repository.saveTask(task.id, { ...task, controller, status: 'Done' }, admin);
      const readyStatus = repository.status('all', admin).find(item => item.id === status.id);
      assert.equal(readyStatus.queue_state, 'ready');
      assert.equal(readyStatus.status, 'Ready to test');
      assert.equal(readyStatus.unblocks_count, 2);
      assert.equal(readyStatus.dependencies[0].completed_by_name, admin.display_name);
      assert.ok(readyStatus.dependencies[0].completed_at);

      repository.saveStatus(status.id, { ...readyStatus, controller, status: 'Done' }, admin);
      const readyPoint = repository.points('all', admin).find(item => item.id === point.id);
      assert.equal(readyPoint.queue_state, 'ready');
      repository.savePoint(point.id, { ...readyPoint, controller, status: 'Closed' }, admin);
      assert.equal(repository.tasks('all', admin).find(item => item.id === finalTask.id).queue_state, 'ready');
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('status handovers support meetings, risk and historical suggestions', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    repository.withProject(1, () => {
      const managerRecord = repository.saveUser(null, { username: 'v13manager', display_name: 'V13 Manager', password: 'secret123', project_role: 'project_admin' });
      const workerRecord = repository.saveUser(null, { username: 'v13worker', display_name: 'V13 Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
      const manager = repository.me(managerRecord.id);
      const controller = repository.controllers()[0];
      const root = repository.controllerGroups().find(item => !item.parent_id);

      const customStatus = repository.saveStatusWorkflowState(null, {
        label: 'Warunkowo', icon: '◆', description: 'Stan zdefiniowany dla tego projektu.', included: 1, counts_as_done: 0
      });
      assert.equal(repository.config().status_workflow_states.some(item => item.id === customStatus.id && item.icon === '◆'), true);
      const hiddenCustomStatus = repository.saveStatusWorkflowState(customStatus.id, { ...customStatus, included: 0 });
      assert.equal(hiddenCustomStatus.included, 0);

      const requirement = repository.saveCompletionRequirement(null, { name: 'Wsparcie sieci V13', description: 'Informacyjne zapotrzebowanie bez workflow DoD.' });

      let task = repository.saveTask(null, {
        controller: controller.code, title: 'Diagnostyka Profinet V13', description: 'Problem komunikacji Profinet na stacji',
        status: 'To do', priority: 'High', direct_assignee_user_ids: [workerRecord.id], requirement_ids: [requirement.id]
      }, admin);
      assert.deepEqual(task.requirement_ids, [requirement.id]);
      task = repository.tasks('all', admin).find(item => item.id === task.id);
      task = repository.saveTask(task.id, { ...task, controller: controller.code, status: 'Done' }, admin);
      assert.equal(task.status, 'Done');

      const note = repository.saveNote(null, {
        note_date: '2026-10-09', shift: 'Dzień', title: 'Przekazanie V13', sections: [
          { content: 'Sterownik gotowy do kolejnego testu.', scopes: [{ scope_type: 'controller', scope_id: controller.id }, { scope_type: 'group', scope_id: root.id }], links: [{ entity_type: 'task', entity_id: task.id }] },
          { content: 'Temat ogólnoprojektowy do omówienia.', scopes: [{ scope_type: 'project', scope_id: 0 }], links: [] }
        ]
      }, admin);
      assert.equal(note.sections.length, 2);
      assert.equal(note.sections[0].scopes.length, 2);
      assert.equal(note.sections[0].links[0].entity_id, task.id);
      assert.equal(repository.notes(`group:${root.id}`, '2026-10-09', '2026-10-09', admin).some(item => item.id === note.id), true);

      const riskPoint = repository.savePoint(null, {
        controller: controller.code, title: 'V13 Krytyczny punkt ryzyka', description: 'Brak komunikacji Profinet',
        status: 'Open', priority: 'Critical', owner_user_id: workerRecord.id, due_date: '2020-01-01'
      }, admin);

      let meeting = repository.saveProjectMeeting(null, {
        period_from: '2026-10-09', period_to: '2026-10-15', title: 'V13 Odprawa projektowa', summary: 'Ustalono kolejność retestów.',
        items: [{ entity_type: 'point', entity_id: riskPoint.id, objective: 'Kontynuacja', decision: 'Zweryfikować komunikację', assignee_user_ids: [workerRecord.id], due_date: '2026-10-10' }]
      }, manager);
      assert.equal(meeting.items.length, 1);
      assert.equal(meeting.period_from, '2026-10-09');
      assert.equal(meeting.period_to, '2026-10-15');
      assert.equal(meeting.items[0].entity.entity_id, riskPoint.id);
      assert.deepEqual(meeting.items[0].assignee_user_ids, [workerRecord.id]);
      assert.equal(repository.meetingCandidates('2026-10-09', '2026-10-15', manager).point.some(item => item.entity_id === riskPoint.id), true);
      assert.equal(repository.meetingSummaries(manager).some(item => item.id === meeting.id), false, 'a draft meeting stays outside the Informator');

      assert.throws(() => repository.saveProjectMeeting(meeting.id, {
        ...meeting, status: 'closed', items: [{ ...meeting.items[0], item_status: 'deferred', review_confirmed: 1, outcome_comment: '' }]
      }, manager), /uzasadnienie/i);
      assert.equal(repository.operations(manager, 'all', 'meetings').meetings.find(item => item.id === meeting.id).status, 'open');

      meeting = repository.saveProjectMeeting(meeting.id, {
        ...meeting, status: 'closed', items: [{ ...meeting.items[0], item_status: 'deferred', target_status: 'Waiting', due_date: '2026-10-20',
          outcome_comment: 'Oczekujemy na ponowną próbę komunikacji.', review_confirmed: 1, assignee_user_ids: [workerRecord.id], worker_user_ids: [workerRecord.id] }]
      }, manager);
      assert.equal(meeting.status, 'closed');
      assert.equal(meeting.items[0].item_status, 'deferred');
      assert.deepEqual(meeting.items[0].worker_user_ids, [workerRecord.id]);
      assert.equal(repository.meetingSummaries(manager).some(item => item.id === meeting.id), false, 'closing a draft does not publish it automatically');
      repository.publishProjectMeeting(meeting.id, manager);
      const meetingSummary = repository.meetingSummaries(manager).find(item => item.id === meeting.id);
      assert.equal(meetingSummary.item_count, 1);
      assert.equal(meetingSummary.deferred_count, 1);
      const pointAfterMeeting = repository.points('all', manager).find(item => item.id === riskPoint.id);
      assert.equal(pointAfterMeeting.status, 'Waiting');
      assert.match(pointAfterMeeting.comments.at(-1).content, /V13 Odprawa projektowa/);

      const followupMeeting = repository.saveProjectMeeting(null, {
        period_from: '2026-10-16', period_to: '2026-10-22', title: 'V13 Kolejna odprawa', summary: '', items: []
      }, manager);
      assert.equal(followupMeeting.items.length, 0, 'new meetings start empty and only contain explicitly selected topics');

      const dependency = repository.saveExternalDependency(null, {
        entity_type: 'point', entity_id: riskPoint.id, party: 'Dostawca sieci', contact_person: 'Anna Dostawca', dependency_status: 'waiting', expected_date: '2026-10-10', next_followup: '2026-10-09', owner_user_id: workerRecord.id
      }, admin);
      assert.equal(dependency.entity.entity_id, riskPoint.id);

      assert.ok(repository.similarHistory('task', 'Diagnostyka komunikacji Profinet', admin).some(item => item.entity_id === task.id && item.similarity > 0));
      assert.ok(repository.operations(admin, 'all', 'risk').risk_radar.some(item => item.entity_type === 'point' && item.entity_id === riskPoint.id));

      repository.savePlannerDay({ user_id: workerRecord.id, plan_date: '2026-10-12', absence_type: 'vacation', absence_note: 'Urlop V13' }, admin);
      repository.movePlannerDay({ source_user_id: workerRecord.id, source_date: '2026-10-12', target_user_id: workerRecord.id, target_date: '2026-10-13', copy: 1 }, admin);
      const absences = repository.planner('2026-10-12', '2026-10-13', admin).absences.filter(item => item.user_id === workerRecord.id);
      assert.deepEqual(absences.map(item => item.absence_date), ['2026-10-12', '2026-10-13']);

      const backup = repository.projectBackup();
      assert.equal(backup.version, 2);
      for (const table of ['daily_note_sections', 'project_meetings', 'project_meeting_item_assignees', 'external_dependencies', 'external_dependency_updates', 'planner_overlap_reviews', 'status_workflow_states']) assert.ok(Array.isArray(backup.tables[table]));
      const taskCount = repository.tasks('all', admin).length;
      repository.saveTask(null, { controller: controller.code, title: 'Tymczasowy rekord V13' }, admin);
      repository.restoreProjectBackup(backup);
      assert.equal(repository.tasks('all', admin).length, taskCount);
      assert.equal(repository.operations(admin, 'all', 'meetings').meetings.some(item => item.id === meeting.id), true);
      assert.equal(repository.similarHistory('task', 'Diagnostyka komunikacji Profinet', admin).some(item => item.entity_id === task.id), true);
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('V14 shares users across projects and exposes cross-project plans', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const adminAccount = repository.authenticate('admin');
    const admin = repository.me(adminAccount.id);
    const worker = repository.saveUser(null, {
      username: 'v14-worker', display_name: 'V14 Worker', password: 'worker-password', project_role: 'user', planner_enabled: 1, assignable: 1
    });
    assert.deepEqual(repository.availableProjects(worker.id).map(item => item.id), [1]);
    const planDate = new Date().toISOString().slice(0, 10);
    const originalArea = repository.controllerGroups().find(item => !item.parent_id);
    repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', controller_group_id: originalArea.id, work_mode: 'offline', shift: 'Dzień', note: 'Plan bazowy' }] }, admin);
    repository.checkinPlanner(admin);
    const project = repository.saveProject(null, { code: 'V14', name: 'Projekt V14', description: 'Test globalnego zespołu', active: 1 });
    assert.match(project.planner_color, /^#[0-9a-f]{6}$/);
    assert.notEqual(project.planner_color, repository.projects().find(item => item.id === 1).planner_color);
    assert.equal(repository.saveProject(project.id, { ...project, planner_color: '#123456' }).planner_color, '#123456');
    assert.equal(repository.availableProjects(worker.id).some(item => item.id === project.id), false);

    let completedTask;
    let note;
    repository.withProject(project.id, () => {
      const projectAdmin = repository.me(admin.id, project.id);
      repository.saveUser(worker.id, { project_active: 1, planner_enabled: 1, assignable: 1, project_role: 'user' });
      assert.equal(repository.availableProjects(worker.id).some(item => item.id === project.id), true);
      const area = repository.saveControllerGroup(null, { name: 'AREA-V14' });
      const subarea = repository.saveControllerGroup(null, { name: 'CELL-V14', parent_id: area.id });
      const controller = repository.saveController(null, { leaf_code: 'PLC1', group_id: subarea.id, area: 'V14' });
      assert.equal(controller.code, 'AREA-V14-CELL-V14-PLC1');

      repository.savePlannerDay({
        user_id: worker.id, plan_date: planDate, entries: [
          { activity_type: 'work', controller_group_id: area.id, work_mode: 'offline', shift: 'Dzień', note: 'Praca V14' },
          { activity_type: 'transport', controller_group_id: area.id, shift: 'Dzień', duration_hours: 1, note: 'Dojazd V14' }
        ]
      }, projectAdmin);
      repository.checkinPlanner(projectAdmin);
      const day = repository.planner(planDate, planDate, projectAdmin);
      assert.deepEqual(day.entries.map(item => item.activity_type).sort(), ['transport', 'work']);
      assert.equal(day.overlap_reviews.find(item => item.user_id === worker.id)?.status, 'pending');
      repository.reviewPlannerOverlap({ user_id: worker.id, plan_date: planDate, action: 'approve' }, projectAdmin);
      assert.equal(repository.planner(planDate, planDate, projectAdmin).overlap_reviews.find(item => item.user_id === worker.id)?.status, 'approved');
      const transport = day.entries.find(item => item.activity_type === 'transport');
      repository.deletePlannerEntry(transport.id, projectAdmin);
      assert.equal(repository.planner(planDate, planDate, projectAdmin).entries.filter(item => item.user_id === worker.id).length, 1);

      completedTask = repository.saveTask(null, {
        controller: controller.code, title: 'Rezultat do oceny V14', status: 'Done', priority: 'High', direct_assignee_user_ids: [worker.id]
      }, projectAdmin);
      note = repository.saveNote(null, {
        note_date: planDate, shift: 'Dzień', title: 'Przekazanie V14', sections: [{
          information_type: 'Postęp', content: 'Zamknięto zakres testowy.',
          scopes: [{ scope_type: 'group', scope_id: area.id }], links: [{ entity_type: 'task', entity_id: completedTask.id }]
        }]
      }, projectAdmin);
      assert.equal(note.sections[0].information_type, 'Postęp');
      const noteType = repository.config().options.find(item => item.kind === 'note_type' && item.value === 'Postęp');
      repository.saveOption(noteType.id, { kind: 'note_type', value: 'Aktualizacja postępu' });
      assert.equal(repository.notes('all', null, null, projectAdmin).find(item => item.id === note.id).sections[0].information_type, 'Aktualizacja postępu');

      repository.savePlannerDay({ user_id: worker.id, plan_date: '2026-11-20', absence_type: 'vacation', absence_note: 'Globalny urlop' }, projectAdmin);
      repository.savePlannerHoliday(null, { holiday_date: '2026-11-21', name: 'Globalne święto' }, projectAdmin);
      repository.saveSetting('planner_online_hours', '9.5');

      repository.saveUser(worker.id, { project_active: 0 });
      assert.equal(repository.planner(planDate, planDate, projectAdmin).users.some(item => item.id === worker.id), false);
      repository.saveUser(worker.id, { project_active: 1 });
    });

    const currentPlanner = repository.planner(planDate, planDate, admin);
    assert.equal(currentPlanner.cross_project_entries.some(item => item.project_id === project.id && item.user_id === worker.id), false);
    assert.equal(repository.planner('2026-11-20', '2026-11-20', admin).absences.find(item => item.user_id === worker.id)?.note, 'Globalny urlop');
    assert.ok(repository.config().planner_holidays.some(item => item.holiday_date === '2026-11-21'));
    assert.equal(repository.config().settings.planner_online_hours, '9.5');
    const workerInCurrentProject = repository.me(worker.id, admin.current_project.id);
    const summary = repository.mySummary(workerInCurrentProject);
    assert.equal(summary.projects_in_scope.some(item => item.id === project.id), false);
    assert.equal(summary.assigned_tasks.some(item => item.project_id === project.id && item.id === completedTask.id), false);
    assert.equal(repository.projectBackup().version, 2);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('edit locks, hierarchical requirements and the refined status workflow are enforced server-side', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const admin = repository.me(repository.authenticate('admin').id);
    const workerRecord = repository.saveUser(null, { username: 'locked-worker', display_name: 'Locked Worker', password: 'secret123', project_role: 'user' });
    const worker = repository.me(workerRecord.id);
    const controller = repository.controllers()[0];
    const task = repository.saveTask(null, { controller: controller.code, title: 'Element chroniony blokadą' }, admin);
    const lock = repository.setEntityEditLock('task', task.id, { reason: 'Uzgodnienie zakresu' }, admin);
    assert.equal(lock.edit_locked, true);
    assert.equal(repository.tasks('all', worker).find(item => item.id === task.id).can_edit, false);
    assert.throws(() => repository.saveTask(task.id, { ...task, title: 'Niedozwolona zmiana' }, worker), /zablokowany przed edycją/);
    assert.equal(repository.saveTask(task.id, { ...task, title: 'Zmiana managera' }, admin).title, 'Zmiana managera');
    assert.equal(repository.clearEntityEditLock('task', task.id, admin).edit_locked, false);

    const root = repository.saveControllerGroup(null, { name: 'SUMA-OBSZAR' });
    const child = repository.saveControllerGroup(null, { name: 'SUMA-PODOBSZAR-1', parent_id: root.id });
    const sibling = repository.saveControllerGroup(null, { name: 'SUMA-PODOBSZAR-2', parent_id: root.id });
    assert.throws(() => repository.setPlannerRequirementsBatch({ items: [
      { plan_date: '2027-01-15', controller_group_id: child.id, online_required: 2, offline_required: 1 }
    ] }, admin), /tylko dla głównych obszarów/);
    repository.setPlannerRequirementsBatch({ items: [
      { plan_date: '2027-01-15', controller_group_id: root.id, online_required: 5, offline_required: 3 },
      { plan_date: '2027-01-15', controller_group_id: null, online_required: 7, offline_required: 4 }
    ] }, admin);
    const planner = repository.planner('2027-01-15', '2027-01-15', admin);
    const requirement = (groupId, mode) => planner.requirements.find(item => Number(item.controller_group_id) === Number(groupId) && item.work_mode === mode)?.required_count || 0;
    assert.equal(requirement(child.id, 'online'), 0);
    assert.equal(requirement(root.id, 'online'), 5);
    assert.equal(requirement(root.id, 'offline'), 3);
    assert.equal(planner.project_requirements.find(item => item.work_mode === 'online').required_count, 7);
    assert.equal(planner.project_requirements.find(item => item.work_mode === 'offline').required_count, 4);
    assert.equal(planner.area_day_summary.find(item => item.id === root.id).days[0].online_required, 5);
    assert.throws(() => repository.setPlannerRequirements({ plan_date: '2027-01-15', scope: 'project', online_required: 4, offline_required: 2 }, admin), /nie może być niższe/);

    repository.setPlannerRequirementsBatch({ items: [
      { plan_date: '2027-01-15', controller_group_id: root.id, online_required: 2, offline_required: 1 }
    ] }, admin);
    const reducedPlanner = repository.planner('2027-01-15', '2027-01-15', admin);
    const reducedRequirement = (groupId, mode) => reducedPlanner.requirements.find(item => Number(item.controller_group_id) === Number(groupId) && item.work_mode === mode)?.required_count || 0;
    assert.equal(reducedRequirement(root.id, 'online'), 2);
    assert.equal(reducedRequirement(root.id, 'offline'), 1);
    assert.equal(reducedPlanner.project_requirements.find(item => item.work_mode === 'online').required_count, 7, 'project total may remain higher than the sum of areas');

    let status = repository.saveStatus(null, { controller: controller.code, function_detail: 'Przepływ komentarzy statusu', category: 'General', status: 'Ready to test' }, admin);
    const comment = repository.addComment({ entity_type: 'status', entity_id: status.id, content: 'Komentarz w otwartej sesji edycji' }, admin);
    assert.ok(comment.entity_updated_at);
    status = repository.saveStatus(status.id, { ...status, updated_at: comment.entity_updated_at, current_note: 'Zapis po komentarzu' }, admin);
    status = repository.saveStatus(status.id, { ...status, status: 'In progress' }, admin);
    assert.equal(status.status, 'In progress');
    status = repository.saveStatus(status.id, { ...status, status: 'Blocked', dependency_refs: [{ entity_type: 'task', entity_id: task.id }] }, admin);
    assert.equal(status.status, 'Blocked');
    status = repository.saveStatus(status.id, { ...status, status: 'In progress', status_change_comment: 'Kontynuujemy świadomie mimo zależności' }, admin);
    assert.match(status.comments.at(-1).content, /• Zadanie: Zmiana managera; obszar: .+; status: To do/);
    status = repository.saveStatus(status.id, { ...status, status: 'Ready to test', dependency_refs: [] }, admin);
    assert.throws(() => repository.saveStatus(status.id, { ...status, status: 'Blocked' }, admin), /zależności albo komentarza/);
    status = repository.saveStatus(status.id, { ...status, status: 'Blocked', status_change_comment: 'Oczekiwanie na decyzję techniczną' }, admin);
    assert.match(status.comments.at(-1).content, /zmianę statusu na „Zablokowany”/);

    const trackedTask = repository.saveTask(null, { controller: controller.code, title: 'Długotrwałe zadanie', status: 'In progress' }, admin);
    const rule = repository.saveAutomationRule(null, { name: 'Za długo w trakcie', trigger_type: 'in_progress', entity_types: ['task'], days_offset: 0, actions: ['notify_managers', 'escalate_priority'], target_priority: 'Critical', active: 1 }, admin);
    assert.equal(rule.trigger_type, 'in_progress');
    assert.deepEqual(rule.actions, ['notify_managers', 'escalate_priority']);
    assert.ok(repository.runAutomations(admin).executed >= 2);
    assert.ok(repository.notifications(admin).some(item => item.entity_type === 'task' && item.entity_id === trackedTask.id && item.title.includes('Za długo w trakcie')));
    assert.equal(repository.tasks('all', admin).find(item => item.id === trackedTask.id).priority, 'Critical');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('retired commissioning, employee reviews, configured user areas and Definition of Done are removed from existing databases', () => {
  const temporary = temporaryDatabase();
  const initial = openDatabase(temporary.path);
  initial.close();
  const legacy = new DatabaseSync(temporary.path);
  legacy.exec(`
    CREATE TABLE commissioning_templates(id INTEGER PRIMARY KEY);
    CREATE TABLE test_campaigns(id INTEGER PRIMARY KEY);
    CREATE TABLE test_campaign_items(id INTEGER PRIMARY KEY);
    CREATE TABLE readiness_gates(id INTEGER PRIMARY KEY);
    CREATE TABLE entity_requirement_status(id INTEGER PRIMARY KEY);
    CREATE TABLE monthly_employee_reviews(id INTEGER PRIMARY KEY);
    CREATE TABLE monthly_employee_review_items(id INTEGER PRIMARY KEY);
    CREATE TABLE monthly_employee_review_audit(id INTEGER PRIMARY KEY);
    CREATE TABLE project_user_areas(project_id INTEGER,user_id INTEGER,controller_group_id INTEGER,sort_order INTEGER);
    ALTER TABLE project_memberships ADD COLUMN summary_area_source TEXT NOT NULL DEFAULT 'configuration';
    INSERT OR REPLACE INTO settings(project_id,key,value) VALUES(1,'employee_review_item_weight','60');
    INSERT OR REPLACE INTO settings(project_id,key,value) VALUES(1,'employee_review_dimension_weight','40');
    INSERT OR REPLACE INTO settings(project_id,key,value) VALUES(1,'my_summary_area_source','configuration');
  `);
  legacy.prepare("DELETE FROM schema_migrations WHERE id IN ('035-remove-commissioning-module','036-remove-definition-of-done','063-remove-monthly-employee-reviews','064-remove-configured-user-areas')").run();
  legacy.close();

  const repository = openDatabase(temporary.path);
  try {
    assert.equal(repository.commissioning, undefined);
    assert.equal(repository.saveTestCampaign, undefined);
    assert.equal(repository.saveReadinessGate, undefined);
    assert.equal(repository.saveCommissioningTemplate, undefined);
    assert.equal(repository.monthlyEmployeeReviews, undefined);
    assert.equal(repository.createMonthlyEmployeeReview, undefined);
    assert.equal(repository.saveUserAreas, undefined);
    assert.equal(typeof repository.saveCompletionRequirement, 'function');
    assert.equal(repository.updateRequirementStatus, undefined);
    const backupTables = repository.projectBackup().tables;
    for (const table of ['commissioning_templates', 'test_campaigns', 'test_campaign_items', 'readiness_gates', 'entity_requirement_status', 'monthly_employee_reviews', 'monthly_employee_review_items', 'monthly_employee_review_audit', 'project_user_areas']) assert.equal(Object.hasOwn(backupTables, table), false);
    for (const table of ['completion_requirements', 'entity_requirements']) assert.ok(Array.isArray(backupTables[table]));
  } finally {
    repository.close();
  }

  const database = new DatabaseSync(temporary.path);
  try {
    const removedTables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('commissioning_templates','test_campaigns','test_campaign_items','readiness_gates','entity_requirement_status','monthly_employee_reviews','monthly_employee_review_items','monthly_employee_review_audit','project_user_areas')").all();
    assert.deepEqual(removedTables, []);
    assert.equal(database.prepare("SELECT COUNT(*) count FROM settings WHERE key LIKE 'employee_review_%'").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) count FROM settings WHERE key='my_summary_area_source'").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) count FROM pragma_table_info('project_memberships') WHERE name='summary_area_source'").get().count, 0);
  } finally {
    database.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('project-scoped generic updates cannot move records between projects', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const firstProjectAdmin = repository.me(account.id, 1);
    let meeting;
    repository.withProject(1, () => {
      meeting = repository.saveProjectMeeting(null, { meeting_date: '2026-10-14', title: 'Odprawa projektu źródłowego', items: [] }, firstProjectAdmin);
    });
    const secondProject = repository.availableProjects(account.id).find(project => project.id !== 1);
    assert.ok(secondProject);
    repository.withProject(secondProject.id, () => {
      const secondProjectAdmin = repository.me(account.id, secondProject.id);
      assert.throws(() => repository.saveProjectMeeting(meeting.id, { meeting_date: '2026-10-14', title: 'Próba przejęcia rekordu', items: [] }, secondProjectAdmin), /Nie znaleziono rekordu/);
    });
    repository.withProject(1, () => {
      assert.equal(repository.operations(firstProjectAdmin, 'all', 'meetings').meetings.find(item => item.id === meeting.id)?.title, 'Odprawa projektu źródłowego');
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('communication workflow supports watch, mute, snooze, mentions, digest, timeline and global search', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    const worker = repository.me(repository.saveUser(null, { username: 'flow.worker', display_name: 'Flow Worker', password: 'secret123', project_role: 'user' }).id);
    const controller = repository.controllers()[0];
    const task = repository.saveTask(null, { controller: controller.code, title: 'Przepływ komunikacji', description: 'Rekord do obserwowania' }, admin);

    assert.equal(repository.entityNotificationPreference('task', task.id, worker).mode, 'default');
    assert.equal(repository.saveEntityNotificationPreference('task', task.id, { mode: 'watching' }, worker).mode, 'watching');
    const firstUpdate = repository.saveTask(task.id, { ...task, controller: controller.code, title: 'Przepływ komunikacji A' }, admin);
    repository.saveTask(task.id, { ...firstUpdate, controller: controller.code, title: 'Przepływ komunikacji B' }, admin);
    const grouped = repository.notifications(worker).find(item => item.entity_type === 'task' && item.entity_id === task.id && item.kind === 'watch');
    assert.equal(grouped.event_count, 2, 'two changes of the same record should share one notification');

    repository.saveEntityNotificationPreference('task', task.id, { mode: 'muted' }, worker);
    const latest = repository.tasks('all', admin).find(item => item.id === task.id);
    repository.saveTask(task.id, { ...latest, controller: controller.code, description: 'Wyciszona aktualizacja' }, admin);
    assert.equal(repository.notifications(worker).find(item => item.id === grouped.id).event_count, 2, 'muted records should not append ordinary notifications');

    const comment = repository.addComment({ entity_type: 'task', entity_id: task.id, content: '@Flow Worker sprawdź proszę ten rekord.' }, admin);
    assert.deepEqual(comment.mentions.map(item => item.id), [worker.id]);
    assert.ok(repository.notifications(worker).some(item => item.kind === 'mention' && item.entity_id === task.id), 'explicit mentions bypass mute');
    assert.ok(repository.entityTimeline('task', task.id, worker).some(item => item.event_type === 'comment' && item.description.includes('Flow Worker')));

    assert.equal(repository.saveCommunicationPreferences({ digest_enabled: 1 }, worker).digest_enabled, 1);
    assert.equal(repository.communicationPreferences(worker).digest_enabled, 1);

    const normal = repository.saveAnnouncement(null, { title: 'Informacja bez potwierdzenia', content: 'Zwykła wiadomość.' }, admin);
    assert.equal(repository.announcements(worker).find(item => item.id === normal.id).requires_ack, false);
    const critical = repository.saveAnnouncement(null, { title: 'Krytyczna informacja', content: 'Wymaga działania.', importance: 'Krytyczna' }, admin);
    assert.equal(repository.announcements(worker).find(item => item.id === critical.id).requires_ack, true);
    const snoozed = repository.snoozeAnnouncement(critical.id, new Date(Date.now() + 3600000).toISOString(), worker);
    assert.ok(snoozed.snoozed_until);
    assert.ok(repository.notifications(worker).find(item => item.entity_type === 'announcement' && item.entity_id === critical.id).snoozed_until);

    const work = repository.createWorkFromAnnouncement(normal.id, { entity_type: 'point' }, worker);
    assert.equal(work.entity_type, 'point');
    assert.ok(repository.announcements(worker).find(item => item.id === normal.id).links.some(link => link.entity_type === 'point' && link.entity_id === work.entity.id));
    assert.ok(repository.globalSearch('Przepływ komunikacji', worker).some(item => item.type === 'task' && item.id === task.id));
    assert.ok(repository.globalSearch('Informacja bez potwierdzenia', worker).some(item => item.type === 'announcement' && item.id === normal.id));

    const mentionNotification = repository.notifications(worker).find(item => item.kind === 'mention' && item.entity_id === task.id);
    assert.ok(repository.snoozeNotification(mentionNotification.id, new Date(Date.now() + 7200000).toISOString(), worker).snoozed_until);
    repository.markAllNotificationsRead(worker);
    assert.equal(repository.notifications(worker).find(item => item.id === mentionNotification.id).read_at, null, 'bulk read should preserve deferred reminders');
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('Planner RAW plans stay private, compare changes and publish with personal notifications', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    const worker = repository.saveUser(null, {
      username: 'raw.worker', display_name: 'RAW Worker', password: 'secret123', project_role: 'user', planner_enabled: 1, assignable: 1
    });
    const planDate = '2027-02-15'; const absenceDate = '2027-02-16'; const extendedDate = '2027-02-17';
    repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Produkcja' }], work_start_time:'06:00',work_end_time:'16:30',overtime_weighted_balance_override:2,adjustment_note:'Korekta produkcyjna' }, admin);
    repository.savePlannerDay({ user_id: worker.id, plan_date: absenceDate, absence_type: 'vacation', absence_note: 'Urlop snapshot' }, admin);
    repository.checkinPlanner(admin);
    const foreignProject = repository.saveProject(null, { code: 'RAW2', name: 'RAW drugi projekt', active: 1 });
    repository.withProject(foreignProject.id, () => {
      const foreignAdmin = repository.me(admin.id, foreignProject.id);
      repository.saveUser(worker.id, { project_active: 1, planner_enabled: 1, assignable: 1, project_role: 'user' });
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Noc', note: 'Drugi projekt snapshot' }] }, foreignAdmin);
      repository.checkinPlanner(foreignAdmin);
    });
    const raw = repository.createPlannerRawPlan({ name: 'Wariant A', from_date: planDate, to_date: absenceDate }, admin);
    assert.equal(raw.entry_count, 2);

    repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Późniejsza produkcja' }] }, admin);
    repository.savePlannerDay({ user_id: worker.id, plan_date: absenceDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Produkcja zamiast urlopu' }] }, admin);
    repository.checkinPlanner(admin);
    repository.withProject(foreignProject.id, () => {
      const foreignAdmin = repository.me(admin.id, foreignProject.id);
      repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Noc', note: 'Późniejsza zmiana obcego projektu' }] }, foreignAdmin);
      repository.checkinPlanner(foreignAdmin);
    });
    let snapshot = repository.plannerRawData(raw.id, planDate, absenceDate, admin);
    assert.equal(snapshot.entries.find(item => item.user_id === worker.id)?.note, 'Produkcja');
    assert.equal(snapshot.cross_project_entries.find(item => item.project_id === foreignProject.id)?.note, 'Drugi projekt snapshot');
    assert.equal(snapshot.absences.find(item => item.user_id === worker.id)?.note, 'Urlop snapshot');
    assert.equal(snapshot.time_adjustments.find(item=>item.user_id===worker.id)?.overtime_weighted_balance_override,2);

    repository.savePlannerRawDay(raw.id, { user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Noc', note: 'Wariant prywatny' }],work_start_time:'07:00',work_end_time:'17:00',overtime_weighted_balance_override:5,adjustment_note:'Korekta RAW' }, admin);
    repository.savePlannerRawDay(raw.id, { target_project_id: foreignProject.id, user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Obcy projekt RAW' }] }, admin);
    repository.savePlannerRawDay(raw.id, { user_id: worker.id, plan_date: absenceDate, entries: [], absence_type: 'time_off', absence_note: 'Wolne RAW' }, admin);
    repository.savePlannerDay({ user_id: worker.id, plan_date: extendedDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Snapshot rozszerzenia' }] }, admin);
    const resized = repository.updatePlannerRawPlan(raw.id, { name: 'Wariant A', from_date: planDate, to_date: extendedDate }, admin);
    assert.equal(resized.to_date, extendedDate);
    repository.savePlannerDay({ user_id: worker.id, plan_date: extendedDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Po rozszerzeniu produkcji' }] }, admin);
    const comparison = repository.plannerRawData(raw.id, planDate, extendedDate, admin);
    assert.equal(comparison.planner_lock,null,'private RAW does not inherit production checkout');
    assert.deepEqual(comparison.shared_user_locks,[],'private RAW does not inherit cross-project locks');
    const contextDate=new Date(`${extendedDate}T12:00:00Z`);contextDate.setUTCDate(contextDate.getUTCDate()+1);const outsideDate=contextDate.toISOString().slice(0,10);
    repository.savePlannerDay({user_id:worker.id,plan_date:outsideDate,entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Kontekst poza RAW'}]},admin);
    assert.ok(repository.plannerRawData(raw.id,planDate,outsideDate,admin).entries.some(entry=>entry.plan_date===outsideDate&&entry.note==='Kontekst poza RAW'),'production remains visible outside editable RAW range');
    assert.throws(()=>repository.savePlannerRawDay(raw.id,{user_id:worker.id,plan_date:outsideDate,entries:[]},admin),/zakresu planu RAW/);
    assert.ok(comparison.raw_changes.length >= 4);
    assert.ok(comparison.raw_changes.some(change=>change.kind==='time'&&change.plan_date===planDate));
    assert.equal(comparison.time_adjustments.find(item=>item.user_id===worker.id&&item.plan_date===planDate)?.overtime_weighted_balance_override,5);
    assert.equal(comparison.entries.find(item => item.plan_date === extendedDate)?.note, 'Snapshot rozszerzenia');
    assert.equal(repository.planner(planDate, planDate, admin).entries.find(item => item.user_id === worker.id).note, 'Późniejsza produkcja', 'RAW must not mutate production before publication');

    const published = repository.publishPlannerRawPlan(raw.id, { notify_users: 1 }, admin);
    assert.equal(published.notified_users, 1);
    assert.equal(repository.planner(planDate, planDate, admin).entries.find(item => item.user_id === worker.id).note, 'Wariant prywatny');
    assert.equal(repository.planner(planDate,planDate,admin).time_adjustments.find(item=>item.user_id===worker.id)?.overtime_weighted_balance_override,5);
    assert.equal(repository.planner(planDate,planDate,admin).time_adjustments.find(item=>item.user_id===worker.id)?.overtime_weighted_balance_override,5);
    assert.equal(repository.planner(absenceDate, absenceDate, admin).absences.find(item => item.user_id === worker.id)?.note, 'Wolne RAW');
    assert.equal(repository.planner(extendedDate, extendedDate, admin).entries.find(item => item.user_id === worker.id).note, 'Snapshot rozszerzenia');
    repository.withProject(foreignProject.id, () => assert.equal(repository.planner(planDate, planDate, repository.me(admin.id, foreignProject.id)).entries.find(item => item.user_id === worker.id).note, 'Obcy projekt RAW'));
    assert.ok(repository.notifications(repository.me(worker.id)).some(item => item.title.startsWith('Zmiany w Twoim planie')));

    for (let index = 2; index <= 5; index += 1) repository.createPlannerRawPlan({ name: `Wariant ${index}`, from_date: planDate, to_date: extendedDate }, admin);
    assert.equal(repository.plannerRawPlans(admin).length, 5);
    assert.throws(() => repository.createPlannerRawPlan({ name: 'Wariant 6', from_date: planDate, to_date: extendedDate }, admin), /maksymalnie 5/);
    const backup = repository.projectBackup();
    assert.ok(backup.tables.planner_raw_plans.some(item => item.id === raw.id));
    assert.ok(backup.tables.planner_raw_projects.some(item => item.raw_plan_id === raw.id && item.project_id === foreignProject.id));
    assert.ok(backup.tables.planner_raw_absences.some(item => item.raw_plan_id === raw.id));
    assert.ok(backup.tables.planner_raw_time_adjustments.some(item=>item.raw_plan_id===raw.id));
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('Planner limits a person to three projects and keeps vacation exclusive globally', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin'); const admin = repository.me(account.id);
    const worker = repository.saveUser(null, { username: 'three.projects', display_name: 'Three Projects', password: 'secret123', project_role: 'user', planner_enabled: 1 });
    const planDate = '2027-03-08';
    repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień' }] }, admin);
    repository.checkinPlanner(admin);
    const assignedProjects = [1];
    for (let index = 2; index <= 4; index += 1) {
      const project = repository.saveProject(null, { code: `LIM${index}`, name: `Limit ${index}`, active: 1 });
      repository.withProject(project.id, () => {
        const projectAdmin = repository.me(admin.id, project.id);
        repository.saveUser(worker.id, { project_active: 1, planner_enabled: 1, assignable: 1, project_role: 'user' });
        const save = () => repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Noc' }] }, projectAdmin);
        if (index < 4) { save(); assignedProjects.push(project.id); }
        else assert.throws(save, /maksymalnie do 3 projektów/);
        repository.checkinPlanner(projectAdmin);
      });
    }
    repository.withProject(1, () => repository.savePlannerDay({ user_id: worker.id, plan_date: planDate, absence_type: 'vacation', absence_note: 'Wyłączny urlop' }, admin));
    for (const projectId of assignedProjects) repository.withProject(projectId, () => {
      const projectAdmin = repository.me(admin.id, projectId);
      assert.equal(repository.planner(planDate, planDate, projectAdmin).entries.some(entry => entry.user_id === worker.id), false);
      assert.equal(repository.planner(planDate, planDate, projectAdmin).absences.find(item => item.user_id === worker.id)?.note, 'Wyłączny urlop');
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('publishing RAW sends unmanaged project changes to manager approval', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin'); const admin = repository.me(account.id);
    const moderatorRecord = repository.saveUser(null, { username: 'raw.moderator', display_name: 'RAW Moderator', password: 'secret123', project_role: 'moderator', planner_enabled: 1 });
    const worker = repository.saveUser(null, { username: 'raw.approval.worker', display_name: 'RAW Approval Worker', password: 'secret123', project_role: 'user', planner_enabled: 1 });
    const target = repository.saveProject(null, { code: 'RAPP', name: 'RAW approval target', active: 1 });
    repository.withProject(target.id, () => {
      const targetAdmin = repository.me(admin.id, target.id);
      repository.saveUser(moderatorRecord.id, { project_active: 1, planner_enabled: 1, project_role: 'user' });
      repository.saveUser(worker.id, { project_active: 1, planner_enabled: 1, project_role: 'user' });
      repository.savePlannerDay({ user_id: worker.id, plan_date: '2027-04-05', entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', note: 'Plan docelowy przed RAW' }] }, targetAdmin);
      repository.checkinPlanner(targetAdmin);
    });
    const moderator = repository.me(moderatorRecord.id, 1);
    const raw = repository.createPlannerRawPlan({ name: 'RAW do akceptacji', from_date: '2027-04-05', to_date: '2027-04-05' }, moderator);
    repository.savePlannerRawDay(raw.id, { target_project_id: target.id, user_id: worker.id, plan_date: '2027-04-05', entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Noc', note: 'Zmiana oczekująca' }] }, moderator);
    const published = repository.publishPlannerRawPlan(raw.id, { notify_users: 0 }, moderator);
    assert.equal(published.awaiting_approval, 1);
    repository.withProject(target.id, () => {
      const targetAdmin = repository.me(admin.id, target.id); const targetPlanner = repository.planner('2027-04-05', '2027-04-05', targetAdmin);
      assert.equal(targetPlanner.entries.find(item => item.user_id === worker.id)?.note, 'Plan docelowy przed RAW');
      assert.equal(targetPlanner.proposed_entries.find(item => item.user_id === worker.id)?.note, 'Zmiana oczekująca');
      assert.ok(targetPlanner.incoming_cross_project_requests.some(item => item.user_id === worker.id && item.status === 'pending'));
    });
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('project participants are saved in one batch and manager deletions notify project leaders', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const adminAccount = repository.authenticate('admin');
    const admin = repository.me(adminAccount.id);
    const workerRecord = repository.saveUser(null, { username: 'batch.worker', display_name: 'Batch Worker', password: 'secret123', project_role: 'user', planner_enabled: 1, assignable: 1 });
    const managerRecord = repository.saveUser(null, { username: 'batch.manager', display_name: 'Batch Manager', password: 'secret123', project_role: 'moderator', planner_enabled: 1, assignable: 1 });
    const worker = repository.me(workerRecord.id); const manager = repository.me(managerRecord.id);
    repository.savePlannerDay({ user_id: worker.id, plan_date: '2027-05-03', entries: [{ activity_type: 'work', allow_without_area: 1, note: 'Plan przed zmianą', work_mode: 'online', shift: 'Dzień' }] }, admin);

    const saved = repository.saveProjectUsers({ changes: [
      { user_id: worker.id, project_active: 1, project_role: 'user', planner_enabled: 0, assignable: 0, can_manage_external_dependencies: 1 },
      { user_id: manager.id, project_active: 1, project_role: 'moderator', planner_enabled: 1, assignable: 1, can_manage_external_dependencies: 0 }
    ] });
    assert.equal(saved.updated, 2);
    assert.equal(saved.removed_assignments, 1);
    const workerSettings = repository.users().find(item => item.id === worker.id);
    assert.equal(workerSettings.planner_enabled, 0);
    assert.equal(workerSettings.assignable, 0);
    assert.equal(workerSettings.can_manage_external_dependencies, 1);
    assert.equal(repository.planner('2027-05-03', '2027-05-03', admin).entries.some(item => item.user_id === worker.id), false);
    assert.throws(() => repository.saveProjectUsers({ changes: [{ user_id: worker.id }, { user_id: worker.id }] }), /powtórzone konto/);

    const task = repository.saveTask(null, { controller: repository.controllers()[0].code, title: 'Usunięcie przez managera' }, worker);
    repository.deleteTask(task.id, manager);
    const leaderNotifications = repository.notifications(admin, 100);
    assert.ok(leaderNotifications.some(item => item.title.includes('Usunięto zadanie') && item.message.includes('Manager projektu')));
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});

test('task images are project-scoped, size-limited, audited and included in backups', () => {
  const temporary = temporaryDatabase();
  const repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const admin = repository.me(account.id);
    const controller = repository.controllers()[0];
    const task = repository.saveTask(null, { controller: controller.code, title: 'Dokumentacja zdjęciowa' }, admin);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP')]);
    const image = repository.saveTaskImage(task.id, {
      filename: 'szafa sterownicza.png', mime_type: 'image/webp', width: 1280, height: 720, data_base64: webp.toString('base64')
    }, admin);

    assert.equal(image.filename, 'szafa sterownicza.webp');
    assert.equal(image.byte_size, webp.length);
    assert.match(image.content_url, new RegExp(`/api/task-images/${image.id}/content\\?v=[a-f0-9]+$`));
    const imageToken = new URL(image.content_url, 'http://localhost').searchParams.get('v');
    assert.equal(repository.taskImages(task.id).length, 1);
    assert.deepEqual(Buffer.from(repository.taskImageContent(image.id, imageToken).image_data), webp);
    assert.equal(repository.tasks('all', admin).find(item => item.id === task.id).image_count, 1);
    assert.ok(repository.audit('task', task.id).some(entry => entry.changes.task_images?.to?.includes('Dodano zdjęcie')));

    const backupImage = repository.projectBackup().tables.task_images.find(item => item.id === image.id);
    assert.equal(backupImage.image_data_base64, webp.toString('base64'));
    assert.equal(Object.hasOwn(backupImage, 'image_data'), false);
    assert.throws(() => repository.saveTaskImage(task.id, { filename: 'tekst.webp', mime_type: 'image/webp', width: 10, height: 10, data_base64: Buffer.from('not-an-image').toString('base64') }, admin), /formatowi zdjęcia/);

    repository.deleteTaskImage(image.id, admin);
    assert.equal(repository.taskImages(task.id).length, 0);
    assert.throws(() => repository.taskImageContent(image.id, imageToken), /Nie znaleziono zdjęcia/);
    assert.ok(repository.audit('task', task.id).some(entry => entry.changes.task_images?.from?.includes('Usunięto zdjęcie')));

    const replacement = repository.saveTaskImage(task.id, {
      filename: 'nowa szafa.png', mime_type: 'image/webp', width: 800, height: 600, data_base64: webp.toString('base64')
    }, admin);
    assert.notEqual(replacement.content_url, image.content_url);
    assert.throws(() => repository.taskImageContent(replacement.id, imageToken), /Nie znaleziono zdjęcia/);
    repository.deleteTaskImage(replacement.id, admin);
  } finally {
    repository.close();
    rmSync(temporary.directory, { recursive: true, force: true });
  }
});


test('focus preference is per account, survives reopening and does not change the theme', () => {
  const temporary = temporaryDatabase();
  let repository = openDatabase(temporary.path);
  try {
    const account = repository.authenticate('admin');
    const other = repository.saveUser(null, { username: 'focus-user', display_name: 'Focus User', password: 'test-password', project_role: 'user' });
    repository.setPreference(account.id, { theme: 'modern-light' });
    repository.setPreference(account.id, { status_focus: true });
    assert.equal(repository.me(account.id).status_focus, 1);
    assert.equal(repository.me(account.id).theme, 'modern-light');
    assert.equal(repository.me(other.id).status_focus, 0);
    repository.setPreference(account.id, { theme: 'industrial-pro' });
    assert.equal(repository.me(account.id).status_focus, 1);
    repository.close();
    repository = openDatabase(temporary.path);
    assert.equal(repository.me(account.id).status_focus, 1);
    assert.equal(repository.me(other.id).status_focus, 0);
    assert.throws(() => repository.setPreference(account.id, { status_focus: 'false' }), /tryb skupienia/);
    repository.setPreference(account.id, { status_focus: false });
    assert.equal(repository.me(account.id).status_focus, 0);
  } finally { repository.close(); rmSync(temporary.directory, { recursive: true, force: true }); }
});


test('status responsibility cannot be assigned through forms, triage, or Planner; legacy attribution survives edits',()=>{
  const temporary=temporaryDatabase(),repository=openDatabase(temporary.path),sql=new DatabaseSync(temporary.path);
  try {
    const admin=repository.me(repository.authenticate('admin').id);
    const plc=repository.controllers()[0];
    const worker=repository.saveUser(null,{username:'status-owner-retired',display_name:'Worker',password:'test-password',project_role:'user',planner_enabled:1});
    const point=repository.saveStatus(null,{controller:plc.code,function_detail:'Unassigned status'},admin);
    assert.throws(()=>repository.saveStatus(point.id,{...point,responsible_user_ids:[worker.id]},admin),/wyłączone/);
    assert.throws(()=>repository.saveStatus(null,{controller:plc.code,function_detail:'New assigned',responsible_user_id:worker.id},admin),/wyłączone/);
    assert.throws(()=>repository.triageBatch({items:[{entity_type:'status',entity_id:point.id}],patch:{owner_user_id:worker.id}},admin),/wyłączone/);
    assert.throws(()=>repository.assignPlannerWork({user_id:worker.id,plan_date:'2034-01-09',items:[{entity_type:'status',entity_id:point.id}]},admin),/wyłączone/);
    assert.deepEqual(repository.statusRecord(point.id,admin).responsible_user_ids,[]);
    sql.prepare('INSERT INTO status_assignees(project_id,status_id,user_id) VALUES(?,?,?)').run(admin.current_project.id,point.id,worker.id);
    sql.prepare('UPDATE status_items SET responsible_user_id=? WHERE id=?').run(worker.id,point.id);
    repository.saveStatus(point.id,{controller:plc.code,function_detail:'Edited legacy',current_note:'Kept historical attribution'},admin);
    assert.deepEqual(repository.statusRecord(point.id,admin).responsible_user_ids,[worker.id]);
  }finally{sql.close();repository.close();rmSync(temporary.directory,{recursive:true,force:true});}
});
