import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';

Object.assign(process.env, { APP_USER: 'review-admin', APP_PASSWORD: 'review-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'plc-work-review-'));
  const path = join(dir, 'review.db'), repo = openDatabase(path), sql = new DatabaseSync(path);
  const admin = repo.me(repo.authenticate('review-admin').id);
  const plc = repo.saveController(null, { leaf_code: 'REVIEW' });
  const worker = repo.me(repo.saveUser(null, { username: 'review-worker', display_name: 'Worker', password: 'review-password', project_role: 'user' }).id);
  const foreign = repo.saveProject(null, { code: 'REV2', name: 'Other review project', active: 1 });
  const outsider = repo.withProject(foreign.id, () => repo.saveUser(null, { username: 'review-outsider', display_name: 'Outside worker', password: 'review-password', project_role: 'user' }));
  const task = extra => repo.saveTask(null, { controller: plc.code, title: 'Review task', ...extra }, admin);
  const point = extra => repo.savePoint(null, { controller: plc.code, title: 'Review point', ...extra }, admin);
  return { repo, sql, admin, worker, outsider, plc, task, point, close() { sql.close(); repo.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('failed task create/update leaves records, checklists and audit unchanged', () => {
  const f = fixture();
  try {
    assert.throws(() => f.task({ direct_assignee_user_ids: [f.outsider.id] }), /aktywny/);
    assert.equal(f.repo.tasks('all', f.admin).length, 0, 'failed create cannot leave an orphan task');
    const task = f.task({ checklist: [{ text: 'First', done: true }, { text: 'Second' }] });
    const audit = f.repo.audit('task', task.id);
    assert.throws(() => f.repo.saveTask(task.id, { ...task, title: 'Should roll back', checklist: [{ text: 'Changed' }, { text: 'Invalid owner', owner_user_id: f.outsider.id }] }, f.admin), /aktywny/);
    const after = f.repo.tasks('all', f.admin).find(row => row.id === task.id);
    assert.equal(after.title, task.title); assert.deepEqual(after.checklist, task.checklist);
    assert.deepEqual(f.repo.audit('task', task.id), audit);
  } finally { f.close(); }
});

test('failed open point requirement update rolls back the complete point and identifier allocation', () => {
  const f = fixture();
  try {
    const sequence = f.sql.prepare("SELECT * FROM project_sequences WHERE entity_type='point'").all();
    assert.throws(() => f.point({ requirement_ids: [99999999] }), /zapotrzebowanie/);
    assert.equal(f.repo.points('all', f.admin).length, 0);
    assert.deepEqual(f.sql.prepare("SELECT * FROM project_sequences WHERE entity_type='point'").all(), sequence);
    const point = f.point({ mentioned_user_ids: [f.worker.id] });
    const audit = f.repo.audit('point', point.id);
    assert.throws(() => f.repo.savePoint(point.id, { ...point, title: 'Should roll back', mentioned_user_ids: [], requirement_ids: [99999999] }, f.admin), /zapotrzebowanie/);
    const after = f.repo.points('all', f.admin).find(row => row.id === point.id);
    assert.equal(after.title, point.title); assert.deepEqual(after.mentioned_user_ids, point.mentioned_user_ids);
    assert.deepEqual(f.repo.audit('point', point.id), audit);
  } finally { f.close(); }
});

test('a failed recurring successor creation rolls back completion and history', () => {
  const f = fixture();
  try {
    const task = f.task({ recurrence_enabled: 1, recurrence_interval: 1, recurrence_unit: 'weeks', due_date: '2032-01-04' });
    const audit = f.repo.audit('task', task.id);
    f.sql.exec("CREATE TRIGGER review_fail_successor BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'successor unavailable'); END");
    assert.throws(() => f.repo.saveTask(task.id, { ...task, status: 'Done' }, f.admin), /successor unavailable/);
    assert.equal(f.repo.tasks('all', f.admin).find(row => row.id === task.id).status, 'To do');
    assert.deepEqual(f.repo.audit('task', task.id), audit);
  } finally { f.close(); }
});

test('skipping recurring work enforces the same deletion rights as deleting it', () => {
  const f = fixture();
  try {
    const task = f.task({ recurrence_enabled: 1, recurrence_interval: 1, recurrence_unit: 'weeks', due_date: '2032-01-04' });
    assert.throws(() => f.repo.skipRecurringTask(task.id, f.worker), error => error.statusCode === 403);
    assert.equal(f.repo.tasks('all', f.admin).length, 1);
    const next = f.repo.skipRecurringTask(task.id, f.admin);
    assert.equal(next.due_date, '2032-01-11');
    assert.deepEqual(f.repo.tasks('all', f.admin).map(row => row.id), [next.id]);
  } finally { f.close(); }
});

test('recurrence uses the final deadline saved when completing the current occurrence', () => {
  const f = fixture();
  try {
    const task = f.task({ recurrence_enabled: 1, recurrence_interval: 1, recurrence_unit: 'weeks', due_date: '2032-01-04' });
    const complete = f.repo.saveTask(task.id, { ...task, due_date: '2032-01-11', status: 'Done' }, f.admin);
    const next = f.repo.tasks('all', f.admin).find(row => row.id === complete.recurrence_next_task_id);
    assert.equal(next.due_date, '2032-01-18');
  } finally { f.close(); }
});

for (const [label, create, payload] of [
  ['task priority', 'task', { priority: 'invalid' }],
  ['point priority', 'point', { priority: 'invalid' }],
  ['point status', 'point', { status: 'invalid' }]
]) test(`work records reject an unknown ${label} from the shared model`, () => {
  const f = fixture();
  try { assert.throws(() => f[create](payload), error => error.statusCode === 400); }
  finally { f.close(); }
});

test('a point owner must be an active member of the same project', () => {
  const f = fixture();
  try { assert.throws(() => f.point({ owner_user_id: f.outsider.id }), /aktywn/); }
  finally { f.close(); }
});

test('an explicitly empty reminder is respected while omission keeps the project default', () => {
  const f = fixture();
  try {
    assert.equal(f.point({ reminder_date: '' }).reminder_date, null);
    assert.match(f.point({}).reminder_date, /^\d{4}-\d{2}-\d{2}$/);
  } finally { f.close(); }
});

test('editing area work without a scope payload preserves deliberately removed controllers', () => {
  const f = fixture();
  try {
    const area = f.repo.saveControllerGroup(null, { name: 'Review line' });
    const first = f.repo.saveController(null, { group_id: area.id, leaf_code: 'PLC1' });
    f.repo.saveController(null, { group_id: area.id, leaf_code: 'PLC2' });
    const task = f.task({ hierarchy_target: `group:${area.id}` });
    const reduced = f.repo.saveTask(task.id, { ...task, scope_checklist: [{ controller_id: first.id, done: true }] }, f.admin);
    const payload = { ...reduced, title: 'Rename with omitted scope checklist' }; delete payload.scope_checklist;
    const after = f.repo.saveTask(task.id, payload, f.admin);
    assert.deepEqual(after.scope_checklist.map(row => [row.controller_id, row.done]), [[first.id, 1]]);
  } finally { f.close(); }
});

for (const kind of ['task', 'point']) test(`a failed ${kind} deletion preserves its dependency edges`, () => {
  const f = fixture();
  try {
    const first = f[kind]({ title: 'Prerequisite' });
    const second = f[kind]({ title: 'Dependent', dependency_refs: [{ entity_type: kind, entity_id: first.id }] });
    const table = kind === 'task' ? 'tasks' : 'open_points';
    f.sql.exec(`CREATE TRIGGER review_fail_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'delete unavailable'); END`);
    assert.throws(() => kind === 'task' ? f.repo.deleteTask(first.id, f.admin) : f.repo.deletePoint(first.id, f.admin), /delete unavailable/);
    const rows = kind === 'task' ? f.repo.tasks('all', f.admin) : f.repo.points('all', f.admin);
    assert.equal(rows.length, 2);
    assert.ok(rows.find(row => row.id === second.id).dependencies.some(row => row.id === first.id));
  } finally { f.close(); }
});

test('new blocked and retest tasks require an explanation just like later transitions', () => {
  const f = fixture();
  try {
    for (const status of ['Blocked', 'NOK / Retest required']) {
      assert.throws(() => f.task({ status }), /wymaga komentarza/);
      const task = f.task({ status, status_change_comment: 'Wyjaśnienie stanu początkowego' });
      assert.ok(task.comments.some(row => row.content.includes('Wyjaśnienie stanu początkowego')));
    }
  } finally { f.close(); }
});

test('recurring tasks reject zero and fractional cycle intervals while non-recurring work accepts zero', () => {
  const f = fixture();
  try {
    for (const interval of [0, 1.5]) assert.throws(() => f.task({ recurrence_enabled: 1, recurrence_interval: interval }), /cyklu/);
    assert.equal(f.task({ recurrence_enabled: 0, recurrence_interval: 0 }).recurrence_interval, 0);
  } finally { f.close(); }
});

test('a functional group from a different PLC cannot be assigned to a task', () => {
  const f = fixture();
  try {
    const plc = f.repo.saveController(null, { leaf_code: 'OTHERPLC' });
    const group = f.repo.saveFunctionGroup(null, { controller: plc.code, name: 'Other group' }, f.admin);
    assert.throws(() => f.task({ function_group_id: group.id }), /sterownik/);
  } finally { f.close(); }
});

test('communication updates cannot reactivate a dependency of a closed point', () => {
  const f = fixture();
  try {
    const point = f.point({ status: 'Waiting' });
    const dependency = f.repo.saveExternalDependency(null, { entity_type: 'point', entity_id: point.id, party: 'Design', contact_person: 'Contact' }, f.admin);
    f.repo.savePoint(point.id, { ...point, status: 'Closed' }, f.admin);
    const before = f.repo.externalDependencies(f.admin).find(row => row.id === dependency.id);
    assert.equal(before.dependency_status, 'resolved');
    assert.throws(() => f.repo.saveExternalDependencyUpdate(dependency.id, { dependency_status: 'waiting', response_context: 'Attempt to reopen', contact_person: 'Contact' }, f.admin), /zamknięt/);
    assert.deepEqual(f.repo.externalDependencies(f.admin).find(row => row.id === dependency.id), before);
  } finally { f.close(); }
});

test('milestone validation failure cannot leave a partial record', () => {
  const f = fixture();
  try {
    assert.throws(() => f.repo.saveGoal(null, { controller: f.plc.code, title: 'Invalid milestone', links: [{ entity_type: 'task', entity_id: 999999 }] }, f.admin), /projektu/);
    assert.equal(f.repo.goals('all', f.admin).length, 0);
    const goal = f.repo.saveGoal(null, { controller: f.plc.code, title: 'Original milestone' }, f.admin);
    assert.throws(() => f.repo.saveGoal(goal.id, { ...goal, title: 'Partial edit', links: [{ entity_type: 'point', entity_id: 999999 }] }, f.admin), /projektu/);
    assert.equal(f.repo.goals('all', f.admin)[0].title, goal.title);
  } finally { f.close(); }
});

for (const field of ['status', 'priority']) test(`milestones reject an unknown ${field}`, () => {
  const f = fixture();
  try { assert.throws(() => f.repo.saveGoal(null, { controller: f.plc.code, title: 'Unknown model value', [field]: 'invalid' }, f.admin), error => error.statusCode === 400); }
  finally { f.close(); }
});

test('a dependency cannot move its communication history to another point', () => {
  const f = fixture();
  try {
    const first = f.point({}), second = f.point({});
    const dependency = f.repo.saveExternalDependency(null, { entity_id: first.id, party: 'Design', contact_person: 'Contact' }, f.admin);
    assert.throws(() => f.repo.saveExternalDependency(dependency.id, { ...dependency, entity_id: second.id }, f.admin), /punkt/);
    assert.equal(f.repo.externalDependencies(f.admin)[0].entity_id, first.id);
  } finally { f.close(); }
});

test('external follow-up owners must belong to the same active project', () => {
  const f = fixture();
  try {
    const point = f.point({});
    assert.throws(() => f.repo.saveExternalDependency(null, { entity_id: point.id, party: 'Design', contact_person: 'Contact', owner_user_id: f.outsider.id }, f.admin), /aktywn/);
    assert.equal(f.repo.externalDependencies(f.admin).length, 0);
  } finally { f.close(); }
});

test('meeting decisions obey point edit locks and roll back the entire meeting', () => {
  const f = fixture();
  try {
    const point = f.point({});
    f.repo.setEntityEditLock('point', point.id, { reason: 'Frozen' }, f.admin);
    const input = { title: 'Locked point meeting', items: [{ entity_type: 'point', entity_id: point.id, target_status: 'Closed' }] };
    assert.throws(() => f.repo.saveProjectMeeting(null, input, f.worker), /zablok/);
    assert.equal(f.repo.points('all', f.admin)[0].status, 'Open');
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM project_meetings').get().n, 0);
  } finally { f.close(); }
});

test('closing a point during a meeting also resolves its external dependency', () => {
  const f = fixture();
  try {
    const point = f.point({});
    const dependency = f.repo.saveExternalDependency(null, { entity_id: point.id, party: 'Design', contact_person: 'Contact' }, f.admin);
    f.repo.saveProjectMeeting(null, { title: 'Close point through meeting', items: [{ entity_type: 'point', entity_id: point.id, target_status: 'Closed' }] }, f.admin);
    assert.equal(f.repo.points('all', f.admin)[0].status, 'Closed');
    assert.equal(f.repo.externalDependencies(f.admin).find(row => row.id === dependency.id).dependency_status, 'resolved');
  } finally { f.close(); }
});

test('meeting point decisions cannot bypass unfinished prerequisites', () => {
  const f = fixture();
  try {
    const prerequisite = f.task({});
    const point = f.point({ dependency_refs: [{ entity_type: 'task', entity_id: prerequisite.id }] });
    assert.throws(() => f.repo.saveProjectMeeting(null, { title: 'Bypass prerequisites', items: [{ entity_type: 'point', entity_id: point.id, target_status: 'Closed' }] }, f.admin), /wymagane elementy/);
    assert.equal(f.repo.points('all', f.admin)[0].status, 'Open');
  } finally { f.close(); }
});

test('workers cannot read or search draft announcements and receive notification only after publication', () => {
  const f = fixture();
  try {
    const draft = f.repo.saveAnnouncement(null, { title: 'Private review announcement', content: 'Unpublished review content', decision_status: 'draft', recipient_user_ids: [f.worker.id] }, f.admin);
    assert.equal(f.repo.announcements(f.worker).some(row => row.id === draft.id), false);
    assert.equal(f.repo.globalSearch('Private review', f.worker).some(row => row.type === 'announcement'), false);
    assert.equal(f.repo.notifications(f.worker).some(row => row.entity_type === 'announcement'), false);
    assert.equal(f.repo.availableProjects(f.worker.id).find(row => row.id === f.worker.current_project.id).unread_information_count, 0);
    assert.throws(() => f.repo.createWorkFromAnnouncement(draft.id, { entity_type: 'task' }, f.worker), error => error.statusCode === 404);
    f.repo.saveAnnouncement(draft.id, { ...draft, decision_status: 'published' }, f.admin);
    assert.equal(f.repo.announcements(f.worker).some(row => row.id === draft.id), true);
    assert.equal(f.repo.notifications(f.worker).filter(row => row.entity_id === draft.id && row.entity_type === 'announcement').length, 1);
  } finally { f.close(); }
});

test('worker search returns only the published meeting title and agenda', () => {
  const f = fixture();
  try {
    const task = f.task({});
    const meeting = f.repo.saveProjectMeeting(null, { title: 'Published review plan', summary: 'Public agenda', items: [{ entity_type: 'task', entity_id: task.id }] }, f.admin);
    f.repo.publishProjectMeeting(meeting.id, f.admin);
    f.repo.saveProjectMeeting(meeting.id, { ...meeting, title: 'Secret revised plan', summary: 'Secret revised agenda' }, f.admin);
    assert.equal(f.repo.globalSearch('Secret revised', f.worker).some(row => row.type === 'meeting'), false);
    assert.equal(f.repo.globalSearch('Published review', f.worker).find(row => row.type === 'meeting')?.title, meeting.title);
  } finally { f.close(); }
});

test('removing an announcement also removes its obsolete notifications', () => {
  const f = fixture();
  try {
    const announcement = f.repo.saveAnnouncement(null, { title: 'Remove review message', content: 'Notify then delete' }, f.admin);
    assert.ok(f.repo.notifications(f.worker).some(row => row.entity_type === 'announcement' && row.entity_id === announcement.id));
    f.repo.deleteAnnouncement(announcement.id);
    assert.equal(f.repo.notifications(f.worker).some(row => row.entity_type === 'announcement' && row.entity_id === announcement.id), false);
  } finally { f.close(); }
});

test('a failed meeting publication leaves neither announcement nor notification behind', () => {
  const f = fixture();
  try {
    const task = f.task({});
    const meeting = f.repo.saveProjectMeeting(null, { title: 'Atomic publication', items: [{ entity_type: 'task', entity_id: task.id }] }, f.admin);
    f.sql.exec("CREATE TRIGGER review_fail_publish BEFORE UPDATE OF published_at ON project_meetings BEGIN SELECT RAISE(ABORT, 'publication unavailable'); END");
    assert.throws(() => f.repo.publishProjectMeeting(meeting.id, f.admin), /publication unavailable/);
    assert.equal(f.repo.announcements(f.admin).length, 0);
    assert.equal(f.repo.notifications(f.worker).length, 0);
  } finally { f.close(); }
});

test('record timelines and audit hide unpublished meeting details from workers', () => {
  const f = fixture();
  try {
    const task = f.task({});
    const draft = f.repo.saveProjectMeeting(null, { title: 'Private review meeting', items: [{ entity_type: 'task', entity_id: task.id, decision: 'Private original decision' }] }, f.admin);
    assert.equal(JSON.stringify(f.repo.entityTimeline('task', task.id, f.worker)).includes('Private'), false);
    assert.equal(JSON.stringify(f.repo.audit('task', task.id, f.worker)).includes('Private'), false);
    assert.equal(JSON.stringify(f.repo.history({}, f.worker)).includes('Private'), false);
    const publishedTitle = 'Published record meeting';
    f.repo.saveProjectMeeting(draft.id, { ...draft, title: publishedTitle }, f.admin);
    f.repo.publishProjectMeeting(draft.id, f.admin);
    assert.equal(JSON.stringify(f.repo.audit('task', task.id, f.worker)).includes('Private review meeting'), false);
    f.repo.saveProjectMeeting(draft.id, { ...draft, title: 'Secret revised meeting', items: [{ ...draft.items[0], decision: 'Secret revised decision' }] }, f.admin);
    const timeline = f.repo.entityTimeline('task', task.id, f.worker);
    assert.equal(timeline.find(row => row.event_type === 'meeting').title, publishedTitle);
    assert.equal(timeline.find(row => row.event_type === 'meeting').description, 'Private original decision');
  } finally { f.close(); }
});

test('record timelines do not reveal a linked draft announcement', () => {
  const f = fixture();
  try {
    const task = f.task({});
    f.repo.saveAnnouncement(null, { title: 'Draft timeline announcement', content: 'Private content', decision_status: 'draft', links: [{ entity_type: 'task', entity_id: task.id }] }, f.admin);
    assert.equal(f.repo.entityTimeline('task', task.id, f.worker).some(row => row.event_type === 'announcement'), false);
  } finally { f.close(); }
});

test('failed status and handover saves leave no partial data', () => {
  const f = fixture();
  try {
    assert.throws(() => f.repo.saveStatus(null, { controller: f.plc.code, function_detail: 'Invalid owner review', responsible_user_ids: [f.outsider.id] }, f.admin), /wyłączone/);
    assert.equal(f.repo.status('all', f.admin).length, 0);
    assert.throws(() => f.repo.saveNote(null, { title: 'Invalid handover', sections: [{ content: 'Invalid scope', scopes: [{ scope_type: 'controller', scope_id: 999999 }] }] }, f.admin), /projektu/);
    assert.equal(f.repo.notes('all', null, null, f.admin).length, 0);
  } finally { f.close(); }
});

test('nonexistent calendar dates are rejected rather than stored or normalized', () => {
  const f = fixture();
  try {
    for (const date of ['2031-02-29', '2032-02-30', '2032-13-01']) assert.throws(() => f.task({ due_date: date }), /dat/);
    assert.equal(f.task({ due_date: '2032-02-29' }).due_date, '2032-02-29');
  } finally { f.close(); }
});

test('My work includes global absences and transport with the actual vehicle code', () => {
  const f = fixture();
  try {
    const date = new Date().toISOString().slice(0, 10);
    const vehicle = f.repo.savePlannerVehicle(null, { code: 'T7', registration_number: 'REVIEW7', active: 1 });
    f.repo.savePlannerDay({ user_id: f.worker.id, plan_date: date, entries: [{ activity_type: 'transport', transport_mode: 'transport_only', vehicle_id: vehicle.id, duration_hours: 1.5 }] }, f.admin);
    const transport = f.repo.mySummary(f.worker).planner.find(row => row.plan_date === date);
    assert.equal(transport.transport_code, 'T7');
    f.repo.savePlannerDay({ user_id: f.worker.id, plan_date: date, absence_type: 'vacation', entries: [] }, f.admin);
    const mine = f.repo.mySummary(f.worker);
    assert.equal(mine.planner_absences.find(row => row.absence_date === date).absence_type, 'vacation');
  } finally { f.close(); }
});

test('milestone progress counts N/A status work as completed independently of visible collections', () => {
  const f = fixture();
  try {
    const status = f.repo.saveStatus(null, { controller: f.plc.code, function_detail: 'N/A milestone control', status: 'N/A' }, f.admin);
    const task = f.task({ status: 'Done' });
    const goal = f.repo.saveGoal(null, { controller: f.plc.code, title: 'N/A milestone', links: [{ entity_type: 'status', entity_id: status.id }, { entity_type: 'task', entity_id: task.id }] }, f.admin);
    assert.equal(goal.completed_link_count, 2);
    assert.equal(goal.progress, 100);
    assert.ok(goal.links.every(link => link.is_complete));
  } finally { f.close(); }
});

test('calendar displays work with a deadline alone and explicitly scheduled undated tasks', () => {
  const f = fixture();
  try {
    const date = '2032-01-04';
    const deadlineTask = f.task({ due_date: date }), startTask = f.task({ start_date: date });
    const point = f.point({ due_date: date, reminder_date: '' }), undated = f.task({});
    f.repo.saveCalendarItems({ calendar_date: date, items: [{ entity_type: 'task', entity_id: undated.id }] }, f.admin);
    const events = f.repo.calendar({ from: date, to: date, types: ['task', 'point'] }, f.admin).events;
    for (const [type, id] of [['task', deadlineTask.id], ['task', startTask.id], ['point', point.id], ['task', undated.id]]) assert.ok(events.some(row => row.entity_type === type && row.entity_id === id && row.start_date === date && row.end_date === date));
  } finally { f.close(); }
});

test('calendar selection rolls back all placements if any selected item is invalid', () => {
  const f = fixture();
  try {
    const task = f.task({});
    assert.throws(() => f.repo.saveCalendarItems({ calendar_date: '2032-01-04', items: [{ entity_type: 'task', entity_id: task.id }, { entity_type: 'point', entity_id: 999999 }] }, f.admin), /projektu/);
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM calendar_item_dates').get().n, 0);
  } finally { f.close(); }
});

test('grouping routine updates preserves explicit mentions and assignment notifications', () => {
  const f = fixture();
  try {
    let task = f.task({ direct_assignee_user_ids: [f.worker.id] });
    f.repo.saveEntityNotificationPreference('task', task.id, { mode: 'watching' }, f.worker);
    f.repo.addComment({ entity_type: 'task', entity_id: task.id, content: '@review-worker sprawdź ten punkt.' }, f.admin);
    for (let index = 0; index < 2; index++) {
      task = f.repo.tasks('all', f.admin).find(row => row.id === task.id);
      f.repo.saveTask(task.id, { ...task, title: `Routine update ${index}` }, f.admin);
    }
    const notifications = f.repo.notifications(f.worker);
    assert.ok(notifications.some(row => row.kind === 'mention' && row.message.includes('@review-worker')));
    assert.ok(notifications.some(row => row.kind === 'assignment'));
    assert.equal(notifications.find(row => row.kind === 'watch').event_count, 2);
  } finally { f.close(); }
});

test('a custom completed status records its completion author in linked dependencies', () => {
  const f = fixture();
  try {
    const state = f.repo.saveStatusWorkflowState(null, { label: 'Zaakceptowane w audycie', icon: '✓', counts_as_done: 1 });
    let status = f.repo.saveStatus(null, { controller: f.plc.code, function_detail: 'Custom completion review' }, f.admin);
    status = f.repo.saveStatus(status.id, { ...status, status: state.value }, f.admin);
    const task = f.task({ dependency_refs: [{ entity_type: 'status', entity_id: status.id }] });
    const dependency = task.dependencies.find(row => row.entity_type === 'status');
    assert.equal(dependency.is_complete, true);
    assert.equal(dependency.completed_by_name, f.admin.display_name);
    assert.ok(dependency.completed_at);
  } finally { f.close(); }
});

test('legacy notifications cannot expose draft announcement content or dead announcement links', () => {
  const f = fixture();
  try {
    const draft = f.repo.saveAnnouncement(null, { title: 'Legacy private draft', content: 'Private draft', decision_status: 'draft' }, f.admin);
    const insert = f.sql.prepare("INSERT INTO notifications(project_id,user_id,kind,entity_type,entity_id,title,message) VALUES(?,?,'announcement','announcement',?,'Private historical notification','Private historical content')");
    const id = Number(insert.run(f.worker.current_project.id, f.worker.id, draft.id).lastInsertRowid);
    insert.run(f.worker.current_project.id, f.worker.id, 999999);
    assert.equal(f.repo.notifications(f.worker).length, 0);
    assert.throws(() => f.repo.markNotificationRead(id, f.worker), error => error.statusCode === 404);
    assert.throws(() => f.repo.snoozeNotification(id, new Date(Date.now() + 3600000).toISOString(), f.worker), error => error.statusCode === 404);
  } finally { f.close(); }
});
