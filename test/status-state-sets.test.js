import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';

Object.assign(process.env, { APP_USER: 'sets-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-state-sets-'));
  const path = join(directory, 'db.sqlite'); const repo = openDatabase(path);
  const user = repo.me(repo.authenticate('sets-admin').id);
  const plc = repo.saveController(null, { leaf_code: 'SETS_PLC' });
  const group = repo.saveStatusGroup(null, { name: 'Hardware' });
  const text = repo.saveStatusColumn(group.id, null, null, { name: 'Name', column_role: 'basic', field_type: 'text' });
  const check = repo.saveStatusColumn(group.id, null, null, { name: 'Check', field_type: 'status', include_in_progress: 1 });
  const config = () => repo.config();
  const point = (matrix = {}) => repo.saveStatus(null, { hierarchy_target: `controller:${plc.code}`, status_group_id: group.id, status: 'Never checked', matrix_values: { [text.id]: 'Motor', ...matrix } }, user);
  const set = () => repo.saveStatusStateSet(null, { name: 'Testy elektryczne', state_ids: config().status_workflow_states.filter(state => state.value !== 'In progress').map(state => state.id) });
  return { repo, path, user, plc, group, text, check, config, point, set, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('state sets constrain each subpoint while preserving old states, history, completion and comment rules', () => {
  const f = fixture(); const { repo, check, user } = f;
  try {
    const point = f.point({ [check.id]: 'In progress' });
    const before = repo.statusRecord(point.id, user);
    const set = f.set();
    const complete = repo.saveStatusWorkflowState(null, { state_set_id: set.id, label: 'Zaakceptowane', icon: '✓', counts_as_done: 1 });
    const original = repo.statusStateSets().find(set => set.is_default);
    assert.ok(!original.state_ids.includes(complete.id), 'custom states added to another set do not leak into default');
    const staleColumns = f.config().status_groups.find(group => group.id === f.group.id).own_columns;
    repo.saveStatusColumn(f.group.id, null, check.id, { ...check, state_set_id: set.id });
    assert.throws(() => repo.saveStatusColumns(f.group.id, null, { expected_columns: staleColumns, columns: [{ ...check, description: 'Stale' }] }), /Konfiguracja została zmieniona/);
    assert.deepEqual(repo.statusRecord(point.id, user), before, 'changing set preserves all saved values and history');
    repo.saveStatusCell(point.id, check.id, { value: 'In progress' }, user);
    repo.saveStatusCell(point.id, check.id, { value: complete.value }, user);
    assert.equal(repo.statusRecord(point.id, user).matrix_values[check.id], complete.value);
    assert.equal(repo.statusRecord(point.id, user).status, 'Done');
    assert.throws(() => repo.saveStatusCell(point.id, check.id, { value: 'In progress' }, user), /nie należy do zestawu/);
    assert.throws(() => repo.saveStatusCell(point.id, check.id, { value: 'Blocked' }, user), /komentarza/);
    repo.saveStatusCell(point.id, check.id, { value: 'Blocked', status_change_comment: 'Brakuje zasilania' }, user);
    assert.ok(repo.statusRecord(point.id, user).comments.some(comment => comment.content.includes('Brakuje zasilania')));
    assert.throws(() => repo.deleteStatusStateSet(set.id), /przypisany/);
    const count = repo.status('all', user).length;
    assert.throws(() => f.point({ [check.id]: 'In progress' }), /nie należy/);
    assert.equal(repo.status('all', user).length, count, 'invalid initial state never inserts a partial point');
    assert.throws(() => repo.saveStatus(point.id, { ...repo.statusRecord(point.id, user), hierarchy_target: `controller:${f.plc.code}`, status: 'In progress', status_change_comment: 'Resume' }, user), /nie pasuje/);
  } finally { f.close(); }
});

test('state sets isolate projects, protect default, force automation states and preserve text during state rename', () => {
  const f = fixture(); const { repo } = f;
  try {
    const set = repo.saveStatusStateSet(null, { name: 'Tylko testy', state_ids: [] });
    const members = repo.statusStateSets().find(item => item.id === set.id).state_ids;
    assert.deepEqual(f.config().status_workflow_states.filter(state => members.includes(state.id)).map(state => state.system_key).sort(), ['blocked', 'never_checked', 'ready']);
    const original = repo.statusStateSets().find(set => set.is_default);
    assert.throws(() => repo.deleteStatusStateSet(original.id), /nie można usunąć/);
    repo.saveStatusStateSet(original.id, { name: 'Nie zmieniaj', state_ids: original.state_ids });
    assert.equal(repo.statusStateSets().find(set => set.is_default).name, 'Domyślny');
    assert.throws(() => repo.saveStatusStateSet(null, { name: 'tylko testy' }), /już istnieje/);
    const custom = repo.saveStatusWorkflowState(null, { label: 'Warunkowo', icon: '◆' });
    const point = f.point({ [f.text.id]: custom.value, [f.check.id]: custom.value });
    repo.saveStatusWorkflowState(custom.id, { ...custom, label: 'Do poprawy' });
    const after = repo.statusRecord(point.id, f.user);
    assert.equal(after.matrix_values[f.text.id], 'Warunkowo');
    assert.equal(after.matrix_values[f.check.id], 'Do poprawy');
    const text = repo.saveStatusColumn(f.group.id, null, f.text.id, { ...f.text, state_set_id: set.id });
    assert.equal(text.state_set_id, null);
    const foreign = repo.saveProject(null, { name: 'Foreign', code: 'SETSFOR', planner_short_code: 'SF', active: 1 });
    repo.withProject(foreign.id, () => {
      const group = repo.saveStatusGroup(null, { name: 'Foreign' });
      assert.equal(repo.statusStateSets().length, 1);
      assert.throws(() => repo.saveStatusColumn(group.id, null, null, { name: 'Foreign check', field_type: 'status', state_set_id: set.id }), /Nie znaleziono zestawu/);
      assert.throws(() => repo.saveStatusStateSet(null, { name: 'Bad', state_ids: [custom.id] }), /Nieprawidłowa lista/);
      assert.throws(() => repo.deleteStatusStateSet(set.id), /Nie znaleziono/);
    });
    repo.deleteStatusStateSet(set.id);
  } finally { f.close(); }
});

test('sets and assignments survive board copying, portable imports, legacy imports and backup restore', () => {
  const f = fixture(); const { repo, group, user } = f;
  try {
    const set = f.set();
    const custom = repo.saveStatusWorkflowState(null, { state_set_id: set.id, label: 'Zatwierdzono FAT', icon: '✓', counts_as_done: 1 });
    repo.saveStatusColumn(group.id, null, f.check.id, { ...f.check, state_set_id: set.id });
    const point = f.point({ [f.check.id]: custom.value });
    repo.copyStatusLayoutElements({ source_group_id: group.id, mode: 'whole_group', new_group_name: 'Group copy' });
    assert.equal(f.config().status_groups.find(item => item.name === 'Group copy').columns.find(column => column.name === f.check.name).state_set_id, set.id);
    const copy = repo.saveStatusBoard(null, { name: 'Copied', source_board_id: group.board_id, copy_points: 1 }, user);
    const copiedColumn = f.config().status_groups.find(item => item.board_id === copy.id && item.name === group.name).columns.find(column => column.name === f.check.name);
    assert.equal(copiedColumn.state_set_id, set.id);
    const exported = repo.exportStatusLayout(group.board_id);
    assert.equal(exported.groups.find(item => item.name === group.name).columns.find(column => column.name === f.check.name).state_set_name, set.name);
    assert.ok(exported.state_sets.some(item => item.states.some(state => state.value === custom.value)));
    const legacy = structuredClone(exported); delete legacy.state_sets;
    legacy.groups.forEach(group => group.columns.forEach(column => { delete column.state_set_name; delete column.state_set_id; }));
    repo.importStatusLayout({ ...legacy, board_id: group.board_id });
    assert.equal(f.config().status_groups.find(item => item.id === group.id).columns.find(column => column.id === f.check.id).state_set_id, set.id);
    const foreign = repo.saveProject(null, { name: 'Import', code: 'SETSIMP', planner_short_code: 'SI', active: 1 });
    repo.withProject(foreign.id, () => {
      repo.importStatusLayout(exported);
      const config = repo.config(); const importedSet = config.status_state_sets.find(item => item.name === set.name);
      assert.notEqual(importedSet.id, set.id);
      const column = config.status_groups.find(item => item.name === group.name).columns.find(column => column.name === f.check.name);
      assert.equal(column.state_set_id, importedSet.id);
      assert.ok(config.status_workflow_states.some(state => state.value === custom.value && state.counts_as_done === 1));
      repo.importStatusLayout(exported);
      assert.equal(repo.statusStateSets().length, 2, 'identical sets reused on repeated import');
      repo.saveStatusStateSet(importedSet.id, { name: importedSet.name, state_ids: [] });
      repo.importStatusLayout(exported);
      assert.equal(repo.statusStateSets().length, 3, 'different membership receives separate imported set');
      const corrupt = structuredClone(exported); corrupt.state_sets[0].states[0].system_key = 'unknown';
      const before = repo.statusStateSets();
      assert.throws(() => repo.importStatusLayout(corrupt), /systemowy/);
      assert.deepEqual(repo.statusStateSets(), before);
      const conflict = structuredClone(exported);
      conflict.state_sets.find(item => item.name === set.name).states.find(state => state.value === custom.value).counts_as_done = 0;
      assert.throws(() => repo.importStatusLayout(conflict), /inną definicję/);
      assert.deepEqual(repo.statusStateSets(), before);
    });
    const backup = repo.projectBackup();
    repo.saveStatusStateSet(set.id, { name: 'Changed', state_ids: [] });
    repo.restoreProjectBackup(backup);
    assert.equal(repo.statusStateSets().find(item => item.id === set.id).name, set.name);
    assert.equal(repo.statusRecord(point.id, user).matrix_values[f.check.id], custom.value);
    const legacyBackup = structuredClone(backup);
    delete legacyBackup.tables.status_state_sets; delete legacyBackup.tables.status_state_set_members;
    legacyBackup.tables.status_columns.forEach(column => { delete column.state_set_id; });
    repo.restoreProjectBackup(legacyBackup);
    assert.equal(repo.statusStateSets().length, 1);
    assert.ok(repo.statusStateSets()[0].state_ids.some(id => f.config().status_workflow_states.find(state => state.id === id)?.value === custom.value));
    assert.equal(repo.statusRecord(point.id, user).matrix_values[f.check.id], custom.value);
    const sql = new DatabaseSync(f.path);
    try { assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []); } finally { sql.close(); }
  } finally { f.close(); }
});

test('migration seeds the original default pack once without changing records and reopens cleanly', () => {
  const f = fixture(); const point = f.point(); const before = f.repo.statusRecord(point.id, f.user);
  try {
    f.repo.close();
    const sql = new DatabaseSync(f.path);
    sql.exec("PRAGMA foreign_keys=OFF; DROP TABLE status_state_set_members; DROP TABLE status_state_sets; ALTER TABLE status_columns DROP COLUMN state_set_id; DELETE FROM schema_migrations WHERE id='073-status-state-sets'");
    sql.close();
    let repo = openDatabase(f.path);
    assert.equal(repo.statusStateSets().length, 1);
    assert.deepEqual(repo.statusRecord(point.id, f.user), before);
    const custom = repo.saveStatusStateSet(null, { name: 'Osobny' });
    const state = repo.saveStatusWorkflowState(null, { label: 'Wyłącznie osobny', state_set_id: custom.id });
    repo.close(); repo = openDatabase(f.path);
    assert.ok(!repo.statusStateSets().find(item => item.is_default).state_ids.includes(state.id));
    repo.close();
    const check = new DatabaseSync(f.path);
    assert.equal(check.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE id='073-status-state-sets'").get().n, 1);
    check.close();
  } finally { rmSync(join(f.path, '..'), { recursive: true, force: true }); }
});

test('changing completion flags recalculates existing matrix records and their dependency state', () => {
  const f = fixture(); const { repo, user } = f;
  try {
    let custom = repo.saveStatusWorkflowState(null, { label: 'Zweryfikowane', icon: '✓', counts_as_done: 1 });
    const point = f.point({ [f.check.id]: custom.value });
    assert.equal(repo.statusRecord(point.id, user).status, 'Done');
    const dependent = repo.saveStatus(null, { controller: f.plc.code, status_group_id: f.group.id, matrix_values: { [f.text.id]: 'Dependent' }, status: 'Never checked', dependency_refs: [{ entity_type: 'status', entity_id: point.id }] }, user);
    custom = repo.saveStatusWorkflowState(custom.id, { ...custom, counts_as_done: 0 }, user);
    assert.equal(repo.statusRecord(point.id, user).status, custom.value);
    assert.equal(repo.statusRecord(point.id, user).matrix_values[f.check.id], custom.value);
    assert.equal(repo.statusRecord(dependent.id, user).status, 'Blocked');
    repo.saveStatusWorkflowState(custom.id, { ...custom, counts_as_done: 1 }, user);
    assert.equal(repo.statusRecord(point.id, user).status, 'Done');
    assert.equal(repo.statusRecord(dependent.id, user).status, 'Ready to test');
  } finally { f.close(); }
});

test('retained cells from an earlier layout cannot affect the current aggregate status', () => {
  const f = fixture(); const { repo, user } = f;
  try {
    const point = f.point({ [f.check.id]: 'Blocked' });
    const source = repo.saveStatusGroup(null, { name: 'New layout' });
    const check = repo.saveStatusColumn(source.id, null, null, { name: 'New check', field_type: 'status', include_in_progress: 1 });
    repo.saveStatusGroup(f.group.id, { ...f.group, inheritance_source: `group:${source.id}` });
    repo.saveStatusCell(point.id, check.id, { value: 'Done' }, user);
    assert.equal(repo.statusRecord(point.id, user).status, 'Done');
    repo.saveStatusColumn(source.id, null, check.id, { ...check, description: 'Updated description' });
    const after = repo.statusRecord(point.id, user);
    assert.equal(after.status, 'Done');
    assert.equal(after.matrix_values[f.check.id], 'Blocked', 'old data remains available for a later layout rollback');
  } finally { f.close(); }
});

test('changing Pivot or descriptions never recalculates statuses or history after dependency release', () => {
  const f = fixture(); const { repo, user } = f;
  try {
    const task = repo.saveTask(null, { controller: f.plc.code, title: 'Prerequisite', status: 'To do' }, user);
    const point = repo.saveStatus(null, { controller: f.plc.code, status_group_id: f.group.id, matrix_values: { [f.text.id]: 'Dependent' }, status: 'Never checked', dependency_refs: [{ entity_type: 'task', entity_id: task.id }] }, user);
    repo.saveTask(task.id, { ...task, controller: f.plc.code, status: 'Done' }, user);
    const before = repo.statusRecord(point.id, user);
    assert.equal(before.status, 'Ready to test');
    repo.saveStatusGroup(f.group.id, { ...f.group, pivot_view: 1, description: 'View only' });
    repo.saveStatusGroup(f.group.id, { ...f.group, pivot_view: 0 });
    const textTwin = repo.saveStatusWorkflowState(null, { label: 'Dependent', icon: '◆', counts_as_done: 1 });
    repo.saveStatusWorkflowState(textTwin.id, { ...textTwin, counts_as_done: 0 }, user);
    assert.deepEqual(repo.statusRecord(point.id, user), before);
  } finally { f.close(); }
});

test('invalid inheritance cannot leave a half-created group or subgroup', () => {
  const f = fixture(); const { repo } = f;
  try {
    const before = repo.config().status_groups;
    assert.throws(() => repo.saveStatusGroup(null, { name: 'Invalid group', inheritance_source: 'group:99999999' }));
    assert.deepEqual(repo.config().status_groups, before);
    assert.throws(() => repo.saveStatusSubgroup(f.group.id, null, { name: 'Invalid subgroup', inheritance_source: 'group:99999999' }));
    assert.deepEqual(repo.config().status_groups, before);
  } finally { f.close(); }
});
