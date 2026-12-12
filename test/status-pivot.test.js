import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';
import { matchesStatusStates, sortStatusPivotRows } from '../public/modules/status-pivot.js';

Object.assign(process.env, { APP_USER: 'pivot-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-pivot-'));
  const path = join(directory, 'db.sqlite'); const repo = openDatabase(path);
  const user = repo.me(repo.authenticate('pivot-admin').id);
  const plc = repo.saveController(null, { leaf_code: 'PIVOT_PLC' });
  const group = repo.saveStatusGroup(null, { name: 'Documentation' });
  const basic = repo.saveStatusColumn(group.id, null, null, { name: 'Type of documentation', field_type: 'text', column_role: 'basic' });
  const delivered = repo.saveStatusColumn(group.id, null, null, { name: 'Delivered', field_type: 'status', include_in_progress: 1 });
  const checked = repo.saveStatusColumn(group.id, null, null, { name: 'Checked', field_type: 'status', include_in_progress: 1 });
  const subgroup = repo.saveStatusSubgroup(group.id, null, { name: 'Safety' });
  const point = repo.saveStatus(null, { controller: plc.code, status_group_id: group.id, status_subgroup_id: subgroup.id, status: 'Never checked', matrix_values: { [basic.id]: 'Safety layout', [delivered.id]: 'Done', [checked.id]: 'In progress' } }, user);
  const current = () => repo.config().status_groups.find(item => item.id === group.id);
  return { repo, path, user, group, basic, delivered, checked, subgroup, point, current, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('pivot is independent for direct group points and every subgroup, including inherited layouts', () => {
  const f = fixture(); const { repo, group, subgroup, user } = f;
  try {
    repo.addComment({ entity_type: 'status', entity_id: f.point.id, content: 'Keep history' }, user);
    const before = repo.statusRecord(f.point.id, user);
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 0);
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 1 });
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 1);
    const second = repo.saveStatusSubgroup(group.id, null, { name: 'Other' });
    repo.saveStatusGroup(group.id, { ...group, pivot_view: 1 });
    assert.equal(f.current().subgroups.find(item => item.id === second.id).pivot_view, 0);
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 0 });
    assert.equal(f.current().pivot_view, 1); assert.equal(f.current().subgroups[0].pivot_view, 0);
    assert.deepEqual(repo.statusRecord(f.point.id, user), before, 'a view change must not mutate record values, history or timestamps');
    assert.throws(() => repo.saveStatusGroup(group.id, { ...group, pivot_view: 2 }), /Pivot/);
    assert.throws(() => repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 'true' }), /Pivot/);
  } finally { f.close(); }
});

test('copying, JSON and backups retain scope views; older layouts preserve local views', () => {
  const f = fixture(); const { repo, group, subgroup, user } = f;
  try {
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 1 });
    repo.copyStatusLayoutElements({ source_group_id: group.id, mode: 'whole_group', new_group_name: 'Copy' });
    const copied = repo.config().status_groups.find(group => group.name === 'Copy');
    assert.equal(copied.pivot_view, 0); assert.equal(copied.subgroups[0].pivot_view, 1);
    repo.copyStatusLayoutElements({ source_group_id: group.id, mode: 'new_group_selected', new_group_name: 'Selected copy', element_refs: [`subgroup:${subgroup.id}:${f.checked.id}`] });
    assert.equal(repo.config().status_groups.find(group => group.name === 'Selected copy').subgroups[0].pivot_view, 1);
    const copyBoard = repo.saveStatusBoard(null, { name: 'Copy board', source_board_id: group.board_id }, user);
    assert.equal(repo.config().status_groups.find(item => item.board_id === copyBoard.id && item.name === group.name).subgroups[0].pivot_view, 1);
    const layout = repo.exportStatusLayout(group.board_id);
    const exported = layout.groups.find(item => item.id === group.id);
    assert.equal(exported.pivot_view, 0); assert.equal(exported.subgroups[0].pivot_view, 1);
    const old = structuredClone(layout);
    old.groups.forEach(group => { delete group.pivot_view; group.subgroups.forEach(subgroup => { delete subgroup.pivot_view; }); });
    repo.importStatusLayout(old);
    assert.equal(f.current().subgroups[0].pivot_view, 1);
    const foreign = repo.saveProject(null, { name: 'Foreign', code: 'PIVOTIMP', planner_short_code: 'PIMP', active: 1 });
    repo.withProject(foreign.id, () => {
      repo.importStatusLayout(layout);
      const imported = repo.config().status_groups.find(item => item.name === group.name);
      assert.equal(imported.pivot_view, 0); assert.equal(imported.subgroups[0].pivot_view, 1);
      assert.throws(() => repo.saveStatusSubgroup(group.id, subgroup.id, { name: 'Forbidden', pivot_view: 1 }), /Nie znaleziono/);
    });
    const backup = repo.projectBackup();
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 0 });
    repo.restoreProjectBackup(backup);
    assert.equal(f.current().subgroups[0].pivot_view, 1);
    const legacy = structuredClone(backup);
    for (const table of ['status_groups', 'status_subgroups']) legacy.tables[table].forEach(row => { delete row.pivot_view; });
    repo.restoreProjectBackup(legacy);
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 0);
    assert.equal(repo.statusRecord(f.point.id, user).matrix_values[f.basic.id], 'Safety layout');
  } finally { f.close(); }
});

test('state multi-filter matches any status subpoint and keeps text, hidden and non-tracked fields distinct', () => {
  const columns = [{ id: 1, field_type: 'text', column_role: 'basic' }, { id: 2, field_type: 'status', include_in_progress: 1 }, { id: 3, field_type: 'status', include_in_progress: 0 }];
  const row = { status: 'Blocked', matrix_values: { 1: 'In progress', 2: 'Blocked', 3: 'Done' } };
  assert.equal(matchesStatusStates(row, columns, null), true);
  assert.equal(matchesStatusStates(row, columns, new Set()), false);
  assert.equal(matchesStatusStates(row, columns, new Set(['In progress'])), false, 'text equal to a state is not a match');
  assert.equal(matchesStatusStates(row, columns, new Set(['Done'])), true, 'non-tracked status subpoints still participate');
  assert.equal(matchesStatusStates(row, columns, new Set(['Never checked', 'Blocked'])), true);
  assert.equal(matchesStatusStates({ status: 'Custom state' }, [], new Set(['Custom state'])), true);
  assert.equal(matchesStatusStates({ status: 'Never checked', matrix_values: {} }, columns, new Set(['Never checked'])), true);
});

test('pivot orders document columns by name and scope without merging equal names or changing source rows', () => {
  const rows = [
    { id: 1, controller_id: 1, function_group_id: 1, function_detail: 'BFW' },
    { id: 2, controller_id: 1, function_group_id: 2, function_detail: 'BFW' },
    { id: 3, controller_id: 2, function_group_id: 1, function_detail: 'BFW' },
    { id: 4, controller_id: 1, controller_group_id: 1, function_detail: 'BFW' },
    { id: 5, controller_id: 1, function_detail: 'Eplan' }
  ];
  const result = sortStatusPivotRows(rows, [], row => row.controller_group_id ? 'Area 1' : `PLC ${row.controller_id}`);
  assert.deepEqual(result.map(item => item.id), [4, 1, 2, 3, 5]);
  assert.equal(new Set(result.map(item => item.id)).size, rows.length);
  assert.deepEqual(rows.map(item => item.id), [1, 2, 3, 4, 5]);
  const text = [{ id: 7, column_role: 'basic', field_type: 'text' }];
  assert.deepEqual(sortStatusPivotRows([
    { id: 2, function_detail: 'Old name', matrix_values: { 7: 'Document 10' } },
    { id: 1, function_detail: 'Old name', matrix_values: { 7: 'Document 2' } }
  ], text, () => 'PLC').map(item => item.id), [1, 2]);
});

test('upgrading a pre-pivot database preserves its data and defaults every scope to normal view', () => {
  const f = fixture(); const before = f.repo.statusRecord(f.point.id, f.user);
  try {
    f.repo.close(); const sql = new DatabaseSync(f.path);
    sql.exec("ALTER TABLE status_groups DROP COLUMN pivot_view; ALTER TABLE status_subgroups DROP COLUMN pivot_view; DELETE FROM schema_migrations WHERE id='074-status-scope-pivot'"); sql.close();
    const repo = openDatabase(f.path);
    assert.deepEqual(repo.statusRecord(f.point.id, f.user), before);
    assert.ok(repo.config().status_groups.every(group => !group.pivot_view && group.subgroups.every(subgroup => !subgroup.pivot_view)));
    repo.close();
  } finally { rmSync(join(f.path, '..'), { recursive: true, force: true }); }
});
