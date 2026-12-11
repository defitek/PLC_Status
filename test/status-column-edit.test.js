import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';

Object.assign(process.env, { APP_USER: 'columns-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-columns-'));
  const path = join(directory, 'db.sqlite'); const repo = openDatabase(path);
  const user = repo.me(repo.authenticate('columns-admin').id);
  const plc = repo.saveController(null, { leaf_code: 'COL_PLC' });
  const group = repo.saveStatusGroup(null, { name: 'Hardware' });
  const name = repo.saveStatusColumn(group.id, null, null, { name: 'Name', column_role: 'basic', field_type: 'text' });
  const type = repo.saveStatusColumn(group.id, null, null, { name: 'Type', column_role: 'basic', field_type: 'text' });
  const check = repo.saveStatusColumn(group.id, null, null, { name: 'Check', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
  const current = (groupId = group.id, subgroupId = null) => {
    const item = repo.config().status_groups.find(item => item.id === groupId);
    return subgroupId ? item.subgroups.find(item => item.id === subgroupId).own_columns : item.own_columns;
  };
  const input = changes => ({ expected_columns: current(), columns: changes });
  return { repo, path, user, plc, group, name, type, check, current, input, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('inline column batch saves metadata and swapped names while retaining point values, state and comments', () => {
  const f = fixture(); const { repo, group, user } = f;
  try {
    const point = repo.saveStatus(null, { hierarchy_target: `controller:${f.plc.code}`, status_group_id: group.id, status: 'Done', matrix_values: { [f.name.id]: 'Motor 1', [f.type.id]: 'Motor', [f.check.id]: 'Done' } }, user);
    repo.addComment({ entity_type: 'status', entity_id: point.id, content: 'Keep comment' }, user);
    const before = repo.statusRecord(point.id, user);
    const saved = repo.saveStatusColumns(group.id, null, f.input([{ ...f.name, name: 'Type', description: 'First description' }, { ...f.type, name: 'Name' }, { ...f.check, description: 'New instructions', include_in_progress: 0 }]));
    assert.equal(saved.saved, 3);
    assert.equal(f.current().find(column => column.id === f.name.id).name, 'Type');
    assert.equal(f.current().find(column => column.id === f.check.id).description, 'New instructions');
    const after = repo.statusRecord(point.id, user);
    for (const key of ['id', 'status', 'matrix_values', 'comments']) assert.deepEqual(after[key], before[key]);
  } finally { f.close(); }
});

test('inline column batches validate final names and concurrent edits and roll back every field on failure', () => {
  const f = fixture(); const { repo, group } = f;
  try {
    const before = f.current();
    assert.throws(() => repo.saveStatusColumns(group.id, null, f.input([{ ...f.name, description: 'Do not save' }, { ...f.type, name: f.name.name }])), /już istnieje/);
    assert.deepEqual(f.current(), before);
    const stale = f.input([{ ...f.name, description: 'Stale' }]);
    repo.saveStatusColumn(group.id, null, f.check.id, { ...f.check, description: 'Other manager' });
    assert.throws(() => repo.saveStatusColumns(group.id, null, stale), /Konfiguracja została zmieniona/);
    assert.equal(f.current().find(column => column.id === f.check.id).description, 'Other manager');
    const sql = new DatabaseSync(f.path);
    sql.exec("CREATE TRIGGER simulate_column_failure BEFORE UPDATE ON status_columns WHEN NEW.description='Fail' BEGIN SELECT RAISE(ABORT,'simulated failure'); END");
    const baseline = f.current();
    try {
      assert.throws(() => repo.saveStatusColumns(group.id, null, f.input([{ ...f.name, name: 'New name' }, { ...f.type, description: 'Fail' }])), /simulated failure/);
      assert.deepEqual(f.current(), baseline, 'temporary names and earlier writes roll back together');
    } finally { sql.close(); }
  } finally { f.close(); }
});

test('inline column batches isolate subgroups, inherited layouts, archived boards and foreign projects', () => {
  const f = fixture(); const { repo, group } = f;
  try {
    const inherited = repo.saveStatusSubgroup(group.id, null, { name: 'Inherited' });
    assert.throws(() => repo.saveStatusColumns(group.id, inherited.id, f.input([{ ...f.name, name: 'Forbidden' }])), /dziedziczonego/);
    const subgroup = repo.saveStatusSubgroup(group.id, null, { name: 'Own' });
    const own = repo.saveStatusColumn(group.id, subgroup.id, null, { name: 'Result', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    repo.saveStatusColumns(group.id, subgroup.id, { expected_columns: f.current(group.id, subgroup.id), columns: [{ ...own, field_type: 'text', include_in_progress: 1 }] });
    assert.equal(f.current(group.id, subgroup.id)[0].field_type, 'text');
    assert.equal(f.current(group.id, subgroup.id)[0].include_in_progress, 0);
    assert.equal(f.current()[0].name, 'Name');
    assert.throws(() => repo.saveStatusColumns(group.id, null, f.input([{ ...own, description: 'Foreign scope' }])), /Nieprawidłowa/);
    const foreign = repo.saveProject(null, { name: 'Foreign', code: 'COLFOR', active: 1 });
    repo.withProject(foreign.id, () => assert.throws(() => repo.saveStatusColumns(group.id, null, { columns: [] }), /Nie znaleziono/));
    repo.saveStatusBoard(null, { name: 'Keep active' }, f.user);
    repo.saveStatusBoard(group.board_id, { active: 0 }, f.user);
    assert.throws(() => repo.saveStatusColumns(group.id, null, f.input([{ ...f.name, description: 'Archived' }])), /zarchiwizowana/);
  } finally { f.close(); }
});
