import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';

Object.assign(process.env, { APP_USER: 'board-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-boards-'));
  const path = join(directory, 'db.sqlite');
  const repo = openDatabase(path);
  const admin = repo.me(repo.authenticate('board-admin').id);
  const area = repo.saveControllerGroup(null, { name: 'Linia 1' });
  const plc = repo.saveController(null, { leaf_code: 'BOARD_PLC', group_id: area.id });
  const board = repo.statusBoards()[0];
  const group = repo.saveStatusGroup(null, { name: 'Hardware' });
  const column = repo.saveStatusColumn(group.id, null, null, { name: 'Device Name', column_role: 'basic', field_type: 'text' });
  const point = repo.saveStatus(null, { hierarchy_target: `controller:${plc.code}`, status_group_id: group.id, matrix_values: { [column.id]: 'Device 1' }, status: 'Done' }, admin);
  return { repo, path, admin, plc, board, group, column, point, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('independent boards preserve IDs, isolate groups, inheritance, records and copied layouts', () => {
  const f = fixture(); const { repo, admin, board, group, point } = f;
  try {
    repo.addComment({ entity_type: 'status', entity_id: point.id, content: 'Source comment' }, admin);
    const empty = repo.saveStatusBoard(null, { name: 'Offline', source_board_id: board.id }, admin);
    const copyGroup = repo.config().status_groups.find(item => item.board_id === empty.id && item.name === group.name);
    assert.ok(copyGroup); assert.notEqual(copyGroup.id, group.id);
    assert.equal(repo.status('all', admin, empty.id).length, 0, 'copying a layout never copies records by default');
    const sql = new DatabaseSync(f.path);
    sql.prepare("UPDATE status_items SET updated_at='2001-01-01 00:00:00' WHERE id=?").run(point.id);
    sql.close();
    repo.saveStatusColumn(copyGroup.id, null, null, { name: 'Offline only', column_role: 'subpoint', field_type: 'status' });
    assert.equal(repo.status('all', admin, board.id)[0].updated_at, '2001-01-01 00:00:00', 'configuration refresh must not touch records on another board');
    assert.throws(() => repo.saveStatusGroup(copyGroup.id, { name: 'Hardware', inheritance_source: `group:${group.id}` }), /jednej tablicy/);
    assert.throws(() => repo.saveStatus(null, { hierarchy_target: `controller:${f.plc.code}`, board_id: empty.id, status_group_id: group.id }, admin), /nie należy/);
    const copied = repo.saveStatusBoard(null, { name: 'Commissioning copy', source_board_id: board.id, copy_points: 1 }, admin);
    const points = repo.status('all', admin, copied.id);
    assert.equal(points.length, 1); assert.notEqual(points[0].id, point.id);
    assert.equal(points[0].status_board_name, copied.name);
    assert.equal(points[0].function_detail, point.function_detail);
    assert.equal(points[0].comments.length, 0);
    assert.equal(repo.status('all', admin, board.id)[0].comments.length, 1);
    const meeting = repo.saveProjectMeeting(null, { title: 'Board context', period_from: '2034-01-01', period_to: '2034-01-02', items: [{ entity_type: 'status', entity_id: points[0].id, objective: 'Kontynuacja', item_status: 'open' }] }, admin);
    assert.ok(meeting.items[0].entity.title.includes(copied.name));
    const otherColumn = repo.config().status_groups.find(item => item.board_id === copied.id && item.name === group.name).columns[0];
    repo.saveStatusCell(points[0].id, otherColumn.id, { value: 'Changed copy' }, admin);
    assert.equal(repo.status('all', admin, board.id)[0].function_detail, 'Device 1');
    const otherProject = repo.saveProject(null, { name: 'Other', code: 'BOARD_OTHER', planner_short_code: 'BOTHER', active: 1 });
    repo.withProject(otherProject.id, () => assert.throws(() => repo.saveStatusGroup(null, { name: 'Foreign', board_id: empty.id }), /Nie znaleziono/));
    repo.saveStatusBoard(copied.id, { name: copied.name, active: 0 }, admin);
    assert.throws(() => repo.saveStatusColumn(otherColumn.status_group_id, null, null, { name: 'Forbidden', field_type: 'text' }), /zarchiwizowana/);
    assert.equal(repo.status('all', admin, copied.id).length, 1, 'archived records remain readable');
    assert.throws(() => repo.saveStatusCell(points[0].id, otherColumn.id, { value: 'Forbidden' }, admin), /zarchiwizowana/);
    assert.throws(() => repo.deleteStatus(points[0].id, admin), /zarchiwizowana/);
    repo.saveStatusBoard(empty.id, { active: 0 }, admin);
    assert.throws(() => repo.saveStatusBoard(board.id, { active: 0 }, admin), /pozostać aktywna/);
    assert.ok(repo.globalSearch('Device', admin).some(row => row.title.includes(board.name)));
  } finally { f.close(); }
});

test('bundle imports are atomic, disambiguate board names and backup restores every board and legacy backups', () => {
  const f = fixture(); const { repo, admin } = f;
  try {
    const bundle = repo.exportStatusBoards();
    const imported = repo.importStatusBoards({ ...bundle, mode: 'new' }, admin);
    assert.notEqual(imported[0].name, bundle.boards[0].name);
    assert.equal(repo.status('all', admin, imported[0].id).length, 0);
    const count = repo.statusBoards().length;
    assert.throws(() => repo.importStatusBoards({ ...bundle, boards: [bundle.boards[0], { name: 'Broken', groups: null }], mode: 'new' }, admin));
    assert.equal(repo.statusBoards().length, count);
    const backup = repo.projectBackup();
    assert.equal(backup.version, 2);
    repo.saveStatusBoard(null, { name: 'Temporary' }, admin);
    repo.restoreProjectBackup(backup);
    assert.equal(repo.statusBoards().length, count);
    assert.equal(repo.status('all', admin)[0].id, f.point.id);
    const legacy = structuredClone(backup); legacy.version = 1;
    delete legacy.tables.status_boards;
    for (const table of ['status_groups', 'status_items']) for (const row of legacy.tables[table]) delete row.board_id;
    // A real legacy backup contains one project's unique group names.
    legacy.tables.status_groups = legacy.tables.status_groups.filter(group => group.id === f.group.id);
    const groupIds = new Set(legacy.tables.status_groups.map(group => group.id));
    legacy.tables.status_columns = legacy.tables.status_columns.filter(column => groupIds.has(column.status_group_id));
    repo.restoreProjectBackup(legacy);
    assert.equal(repo.statusBoards().length, 1);
    assert.equal(repo.status('all', admin)[0].matrix_values[f.column.id], 'Device 1');
    const sql = new DatabaseSync(f.path);
    try { assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []); } finally { sql.close(); }
  } finally { f.close(); }
});

test('board ordering is atomic, covers the complete project list and does not change its records', () => {
  const f = fixture();
  try {
    f.repo.saveStatusBoard(null, { name: 'Offline' }, f.admin);
    f.repo.saveStatusBoard(null, { name: 'Commissioning' }, f.admin);
    const before = f.repo.status('all', f.admin);
    const ids = f.repo.statusBoards().map(board => board.id).reverse();
    assert.deepEqual(f.repo.reorderStatusBoards(ids).map(board => board.id), ids);
    assert.deepEqual(f.repo.status('all', f.admin), before);
    assert.throws(() => f.repo.reorderStatusBoards(ids.slice(1)), /nieaktualna/);
    assert.throws(() => f.repo.reorderStatusBoards([ids[0], ids[0], ids[2]]), /nieaktualna/);
    const other = f.repo.saveProject(null, { name: 'Foreign project', code: 'FORDER', active: 1 });
    const foreignId = f.repo.withProject(other.id, () => f.repo.statusBoards()[0].id);
    assert.throws(() => f.repo.reorderStatusBoards([foreignId, ...ids.slice(1)]), /nieaktualna/);
    assert.deepEqual(f.repo.statusBoards().map(board => board.id), ids);
  } finally { f.close(); }
});

test('deactivation hides current project entries and activation restores their values, state and history', () => {
  const f = fixture();
  try {
    const board = f.repo.saveStatusBoard(null, { name: 'Deactivation test', source_board_id: f.board.id, copy_points: 1 }, f.admin);
    const point = f.repo.status('all', f.admin, board.id)[0];
    f.repo.addComment({ entity_type: 'status', entity_id: point.id, content: 'Keep comment and state' }, f.admin);
    const before = f.repo.statusRecord(point.id, f.admin);
    f.repo.saveStatusBoard(board.id, { active: 0 }, f.admin);
    assert.ok(!f.repo.status('all', f.admin).some(item => item.id === point.id));
    assert.ok(!f.repo.globalSearch('Deactivation test', f.admin).some(item => item.id === point.id));
    assert.equal(f.repo.navigationCounts(f.admin).status, 1);
    assert.equal(f.repo.overview('all').overall.status.total, 1);
    const hidden = f.repo.statusRecord(point.id, f.admin);
    assert.equal(hidden.status_board_active, 0, 'old record references can still open read-only details');
    for (const key of ['id', 'status', 'matrix_values', 'comments', 'updated_at']) assert.deepEqual(hidden[key], before[key]);
    f.repo.saveStatusBoard(board.id, { active: 1 }, f.admin);
    const restored = f.repo.status('all', f.admin).find(item => item.id === point.id);
    assert.ok(restored);
    for (const key of ['id', 'status', 'matrix_values', 'comments', 'updated_at']) assert.deepEqual(restored[key], before[key]);
    assert.equal(f.repo.navigationCounts(f.admin).status, 2);
  } finally { f.close(); }
});

test('upgrade of the previous schema attaches existing data to one board without changing record IDs or values', () => {
  const f = fixture();
  f.repo.close();
  const sql = new DatabaseSync(f.path);
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const oldGroups = schema.match(/CREATE TABLE IF NOT EXISTS status_groups \([\s\S]*?\n\) STRICT;/)[0]
    .replace('CREATE TABLE IF NOT EXISTS status_groups', 'CREATE TABLE status_groups_old')
    .replace('  board_id INTEGER REFERENCES status_boards(id),\n', '').replace('UNIQUE(project_id,board_id,name)', 'UNIQUE(project_id,name)');
  sql.exec('PRAGMA foreign_keys=OFF');
  for (const trigger of sql.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE '%board_insert' OR name LIKE '%board_update' OR name LIKE '%default_board')").all()) sql.exec(`DROP TRIGGER ${trigger.name}`);
  sql.exec(oldGroups);
  sql.exec(`INSERT INTO status_groups_old SELECT id,project_id,name,description,inherit_from_group_id,inherit_from_subgroup_id,sort_order,active,created_at,updated_at FROM status_groups;
    DROP TABLE status_groups; ALTER TABLE status_groups_old RENAME TO status_groups;
    DROP INDEX idx_status_board; ALTER TABLE status_items DROP COLUMN board_id; DROP TABLE status_boards;
    DELETE FROM schema_migrations WHERE id IN ('071-independent-status-boards','074-status-scope-pivot');`);
  sql.close();
  let reopened;
  try {
    reopened = openDatabase(f.path);
    const point = reopened.status('all', f.admin).find(item => item.id === f.point.id);
    assert.equal(reopened.statusBoards().length, 1);
    assert.equal(point.status_group_id, f.group.id);
    assert.equal(point.matrix_values[f.column.id], 'Device 1');
    assert.equal(point.board_id, reopened.statusBoards()[0].id);
    assert.equal(reopened.config().status_groups.find(group => group.id === f.group.id).pivot_view, 0);
    reopened.close(); reopened = openDatabase(f.path);
    assert.equal(reopened.statusBoards().length, 1);
  } finally { reopened?.close(); rmSync(join(f.path, '..'), { recursive: true, force: true }); }
});
