import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';

Object.assign(process.env, { APP_USER: 'defaults-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-defaults-'));
  const path = join(directory, 'db.sqlite');
  const repo = openDatabase(path);
  const user = repo.me(repo.authenticate('defaults-admin').id);
  const area = repo.saveControllerGroup(null, { name: 'Linia 1' });
  const plcs = [1, 2].map(n => repo.saveController(null, { leaf_code: `PLC${n}`, group_id: area.id }));
  const group = repo.saveStatusGroup(null, { name: 'Hardware' });
  const name = repo.saveStatusColumn(group.id, null, null, { name: 'Device Name', column_role: 'basic', field_type: 'text' });
  const text = repo.saveStatusColumn(group.id, null, null, { name: 'Instructions', column_role: 'subpoint', field_type: 'text' });
  const check = repo.saveStatusColumn(group.id, null, null, { name: 'Test', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
  const input = (overrides = {}, subgroupId = null) => ({ ...repo.statusDefaultPoints(group.id, subgroupId), rows: [{ key: 'motor', title: '', values: { [name.id]: 'Motor', [text.id]: 'Check power' } }], controller_ids: plcs.map(plc => plc.id), ...overrides });
  return { repo, path, user, plcs, group, name, text, check, input, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('default rows create independent PLC records once and preserve changes, comments and intentional deletions', () => {
  const f = fixture(); const { repo, user, group } = f;
  try {
    assert.deepEqual(repo.previewStatusDefaultPoints(group.id, null, f.input()), { create: 2, existing: 0, manually_deleted: 0, controllers: 2 });
    assert.equal(repo.status('all', user).length, 0, 'preview is read only');
    const firstInput = f.input();
    assert.equal(repo.applyStatusDefaultPoints(group.id, null, firstInput, user).created, 2);
    const points = repo.status('all', user);
    assert.equal(points.length, 2);
    assert.equal(points[0].matrix_values[f.name.id], 'Motor');
    assert.equal(points[0].matrix_values[f.text.id], 'Check power');
    assert.ok(points.every(point => point.matrix_values[f.check.id] === 'Never checked'));
    assert.throws(() => repo.applyStatusDefaultPoints(group.id, null, firstInput, user), /zmieniona/);
    repo.saveStatusCell(points[0].id, f.check.id, { value: 'Done' }, user);
    repo.saveStatusCell(points[0].id, f.name.id, { value: 'Motor changed manually' }, user);
    repo.addComment({ entity_type: 'status', entity_id: points[0].id, content: 'Keep this comment' }, user);
    const before = repo.statusRecord(points[0].id, user);
    assert.equal(repo.applyStatusDefaultPoints(group.id, null, f.input({ rows: [{ key: 'motor', title: '', values: { [f.name.id]: 'New default name' } }] }), user).created, 0);
    assert.deepEqual(repo.statusRecord(points[0].id, user), before);
    assert.equal(repo.statusRecord(points[1].id, user).matrix_values[f.check.id], 'Never checked');
    repo.deleteStatus(points[1].id, user);
    const repeated = repo.applyStatusDefaultPoints(group.id, null, f.input(), user);
    assert.equal(repeated.created, 0); assert.equal(repeated.manually_deleted, 1);
    repo.applyStatusDefaultPoints(group.id, null, f.input({ controller_ids: [] }), user);
    assert.deepEqual(repo.statusRecord(points[0].id, user), before, 'deselecting targets never deletes or changes existing points');
    assert.equal(repo.config().status_groups.find(item => item.id === group.id).default_point_count, 1);
  } finally { f.close(); }
});

test('defaults validate scope and column revisions, handle inherited subgroups and roll back failed writes', () => {
  const f = fixture(); const { repo, user, group } = f;
  try {
    const subgroup = repo.saveStatusSubgroup(group.id, null, { name: 'Motors' });
    repo.applyStatusDefaultPoints(group.id, subgroup.id, f.input({}, subgroup.id), user);
    assert.ok(repo.status('all', user).every(point => point.status_subgroup_id === subgroup.id));
    const old = f.input();
    repo.saveStatusColumn(group.id, null, null, { name: 'Another', column_role: 'basic', field_type: 'text' });
    assert.throws(() => repo.applyStatusDefaultPoints(group.id, null, old, user), /zmieniona/);
    assert.throws(() => repo.previewStatusDefaultPoints(group.id, null, f.input({ controller_ids: [999999] })), /nie należy/);
    assert.throws(() => repo.previewStatusDefaultPoints(group.id, null, f.input({ rows: [{ key: 'bad', values: { [f.check.id]: 'Done' } }] })), /nieaktualne/);
    assert.throws(() => repo.applyStatusDefaultPoints(group.id, null, f.input({ rows: [{ key: 'empty', values: {} }] }), user), /Uzupełnij/);
    assert.equal(repo.statusDefaultPoints(group.id).revision, 0);
    const sql = new DatabaseSync(f.path);
    sql.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON status_items WHEN NEW.function_detail='Fail' BEGIN SELECT RAISE(ABORT,'simulated failure'); END");
    try {
      assert.throws(() => repo.applyStatusDefaultPoints(group.id, null, f.input({ rows: [{ key: 'ok', title: 'OK', values: {} }, { key: 'fail', title: 'Fail', values: {} }] }), user), /simulated failure/);
      assert.equal(repo.statusDefaultPoints(group.id).revision, 0, 'definitions and instances roll back together');
      assert.equal(repo.status('all', user).length, 2);
      sql.exec('DROP TRIGGER simulate_failure');
    } finally { sql.close(); }
    repo.applyStatusDefaultPoints(group.id, null, f.input(), user);
    repo.deleteStatusColumn(group.id, null, f.text.id);
    assert.equal(repo.statusDefaultPoints(group.id).stale_columns[0].name, 'Instructions');
    const persisted = repo.statusDefaultPoints(group.id);
    assert.throws(() => repo.previewStatusDefaultPoints(group.id, null, persisted), /nieaktualne/);
    const foreign = repo.saveProject(null, { name: 'Foreign', code: 'DEF_FOREIGN', planner_short_code: 'FOREIG', active: 1 });
    repo.withProject(foreign.id, () => assert.throws(() => repo.statusDefaultPoints(group.id), /Nie znaleziono/));
  } finally { f.close(); }
});

test('JSON reuses definitions without PLC bindings, copied points keep origins, backup retains the duplicate guard', () => {
  const f = fixture(); const { repo, user, group } = f;
  try {
    repo.applyStatusDefaultPoints(group.id, null, f.input(), user);
    const layout = repo.exportStatusLayout(group.board_id);
    const exported = layout.groups.find(item => item.id === group.id).default_points;
    assert.deepEqual(exported.rows[0].values, { 'Device Name': 'Motor', Instructions: 'Check power' });
    assert.doesNotMatch(JSON.stringify(exported), /controller|status_item_id|updated_by/);
    const foreign = repo.saveProject(null, { name: 'Reuse', code: 'DEF_REUSE', planner_short_code: 'REUSE', active: 1 });
    repo.withProject(foreign.id, () => {
      repo.importStatusLayout(layout);
      const importedGroup = repo.config().status_groups.find(item => item.name === group.name);
      const imported = repo.statusDefaultPoints(importedGroup.id);
      assert.equal(imported.rows.length, 1); assert.deepEqual(imported.controller_ids, []);
      assert.equal(repo.status('all', user).length, 0, 'import never creates project records');
      assert.equal(imported.rows[0].values[importedGroup.columns[0].id], 'Motor');
    });
    const boardCopy = repo.saveStatusBoard(null, { name: 'Copy with records', source_board_id: group.board_id, copy_points: 1 }, user);
    const copiedGroup = repo.config().status_groups.find(item => item.board_id === boardCopy.id && item.name === group.name);
    const copy = repo.statusDefaultPoints(copiedGroup.id);
    assert.equal(copy.rows.length, 1); assert.deepEqual(copy.controller_ids, []);
    assert.equal(repo.applyStatusDefaultPoints(copiedGroup.id, null, { ...copy, controller_ids: f.plcs.map(plc => plc.id) }, user).created, 0);
    const backup = repo.projectBackup();
    const deleted = repo.status('all', user).find(point => point.status_group_id === group.id);
    repo.deleteStatus(deleted.id, user);
    repo.restoreProjectBackup(backup);
    assert.ok(repo.statusRecord(deleted.id, user));
    assert.equal(repo.applyStatusDefaultPoints(group.id, null, { ...repo.statusDefaultPoints(group.id) }, user).created, 0);
    const sql = new DatabaseSync(f.path);
    try { assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []); } finally { sql.close(); }
  } finally { f.close(); }
});
