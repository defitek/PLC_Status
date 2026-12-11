import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';
import { rollbackStatusTemplates } from '../database/status-template-rollback.js';

process.env.APP_USER = 'rollback-admin';
process.env.APP_PASSWORD = 'test-password';
process.env.SEED_DEMO_DATA = 'false';

// Reproduce the deployed schema of the reverted release without retaining its code.
function templateSchema(db) {
  const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
  const groupTable = schema.match(/CREATE TABLE IF NOT EXISTS status_groups \([\s\S]*?\n\) STRICT;/)[0].replace('  board_id INTEGER REFERENCES status_boards(id),\n', '').replace('UNIQUE(project_id,board_id,name)', 'UNIQUE(project_id,name)');
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  for (const trigger of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE 'status_groups_board_%' OR name LIKE 'status_items_board_%' OR name IN ('status_group_default_board','status_item_default_board'))").all()) db.exec(`DROP TRIGGER ${trigger.name}`);
  db.exec("DROP INDEX IF EXISTS idx_status_board; ALTER TABLE status_items DROP COLUMN board_id; DELETE FROM schema_migrations WHERE id IN ('071-independent-status-boards','074-status-scope-pivot')");
  db.exec(groupTable.replace('CREATE TABLE IF NOT EXISTS status_groups', 'CREATE TABLE status_groups_feature')
    .replace('  name TEXT NOT NULL COLLATE NOCASE,', '  template_id INTEGER NOT NULL DEFAULT 0,\n  name TEXT NOT NULL COLLATE NOCASE,')
    .replace('UNIQUE(project_id,name)', 'UNIQUE(project_id,template_id,name)'));
  db.exec(`INSERT INTO status_groups_feature
    SELECT id,project_id,0,name,description,inherit_from_group_id,inherit_from_subgroup_id,sort_order,active,created_at,updated_at FROM status_groups;
    DROP TABLE status_groups; ALTER TABLE status_groups_feature RENAME TO status_groups;
    CREATE INDEX idx_status_groups_project ON status_groups(project_id,sort_order);
    CREATE TABLE status_layout_templates(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id),name TEXT NOT NULL);
    CREATE TABLE status_layout_assignments(project_id INTEGER NOT NULL REFERENCES projects(id),target_type TEXT NOT NULL,target_id INTEGER NOT NULL,template_id INTEGER NOT NULL);
    DELETE FROM schema_migrations WHERE id='070-rollback-status-templates';
    INSERT INTO schema_migrations(id) VALUES('069-status-layout-templates');
    COMMIT; PRAGMA foreign_keys=ON;`);
}

test('rollback preserves deployed points, inherited layouts and archived cells, and runs once', () => {
  const directory = mkdtempSync(join(tmpdir(), 'plc-template-rollback-'));
  const path = join(directory, 'test.db');
  let repository;
  let sql;
  try {
    repository = openDatabase(path);
    const admin = repository.me(repository.authenticate('rollback-admin').id);
    const projectId = admin.current_project.id;
    const area = repository.saveControllerGroup(null, { name: 'Rollback area' });
    const plc = repository.saveController(null, { leaf_code: 'ROLLBACK', group_id: area.id });
    const original = repository.saveStatusGroup(null, { name: 'Hardware' });
    const text = repository.saveStatusColumn(original.id, null, null, { name: 'Device', column_role: 'basic', field_type: 'text' });
    const point = repository.saveStatus(null, {
      hierarchy_target: `controller:${plc.code}`, status_group_id: original.id,
      function_detail: 'Keep device', matrix_values: { [text.id]: 'Keep device' }
    }, admin);
    // Reserve a name to check suffix collisions without renaming default groups.
    repository.saveStatusGroup(null, { name: 'Hardware — Variant' });
    repository.close(); repository = null;
    sql = new DatabaseSync(path);
    templateSchema(sql);
    sql.prepare('INSERT INTO status_layout_templates(id,project_id,name) VALUES(1,?,?)').run(projectId, 'Variant');
    sql.prepare("INSERT INTO status_layout_assignments VALUES(?,'area',?,1)").run(projectId, area.id);
    const insertGroup = sql.prepare('INSERT INTO status_groups(project_id,template_id,name,inherit_from_group_id) VALUES(?,1,?,?)');
    const inherited = Number(insertGroup.run(projectId, 'Inherited source', null).lastInsertRowid);
    const used = Number(insertGroup.run(projectId, 'Hardware', inherited).lastInsertRowid);
    const unused = Number(insertGroup.run(projectId, 'Unused', null).lastInsertRowid);
    const column = Number(sql.prepare("INSERT INTO status_columns(status_group_id,name,column_role,field_type) VALUES(?,'Device','basic','text')").run(inherited).lastInsertRowid);
    sql.prepare('UPDATE status_items SET status_group_id=? WHERE id=?').run(used, point.id);
    sql.prepare('INSERT INTO status_cell_values(status_item_id,column_id,value) VALUES(?,?,?)').run(point.id, column, 'Keep device');
    const cells = sql.prepare('SELECT * FROM status_cell_values ORDER BY status_item_id,column_id').all();
    sql.close(); sql = null;

    repository = openDatabase(path);
    sql = new DatabaseSync(path);
    assert.equal(sql.prepare('PRAGMA table_info(status_groups)').all().some(field => field.name === 'template_id'), false);
    const restored = sql.prepare('SELECT * FROM status_items WHERE id=?').get(point.id);
    assert.equal(restored.status_group_id, used);
    assert.equal(restored.category, 'Hardware — Variant (2)');
    assert.deepEqual(sql.prepare('SELECT * FROM status_cell_values ORDER BY status_item_id,column_id').all(), cells);
    assert.equal(sql.prepare('SELECT name FROM status_groups WHERE id=?').get(original.id).name, 'Hardware');
    const visibleIds = repository.config().status_groups.map(group => group.id);
    assert.ok(visibleIds.includes(used));
    assert.ok(visibleIds.includes(inherited));
    assert.ok(!visibleIds.includes(unused));
    const archive = JSON.parse(sql.prepare('SELECT snapshot_json FROM status_template_rollback_archive WHERE project_id=?').get(projectId).snapshot_json);
    assert.equal(archive.groups.find(group => group.id === used).name, 'Hardware');
    assert.equal(archive.assignments[0].template_id, 1);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
    assert.throws(() => sql.prepare('INSERT INTO status_groups(project_id,name) VALUES(?,?)').run(projectId, 'hardware'), /UNIQUE/);
    assert.ok(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_status_groups_project'").get());
    // A later edit must not erase the values archived during variant assignment.
    repository.saveStatusGroup(used, { name: restored.category, description: 'Updated after rollback' });
    assert.deepEqual(sql.prepare('SELECT * FROM status_cell_values ORDER BY status_item_id,column_id').all(), cells);
    const ledger = sql.prepare('SELECT * FROM schema_migrations ORDER BY id').all();
    sql.close(); sql = null; repository.close(); repository = null;
    repository = openDatabase(path);
    sql = new DatabaseSync(path);
    assert.deepEqual(sql.prepare('SELECT * FROM schema_migrations ORDER BY id').all(), ledger);
    assert.equal(sql.prepare('SELECT COUNT(*) count FROM status_template_rollback_archive').get().count, 1);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    sql?.close(); repository?.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test('rollback is a no-op on a database that never used templates', () => {
  const directory = mkdtempSync(join(tmpdir(), 'plc-no-template-'));
  let repository;
  let sql;
  try {
    const path = join(directory, 'test.db');
    repository = openDatabase(path);
    sql = new DatabaseSync(path);
    const before = sql.prepare('SELECT * FROM status_groups').all();
    rollbackStatusTemplates(sql);
    assert.deepEqual(sql.prepare('SELECT * FROM status_groups').all(), before);
    assert.equal(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='status_template_rollback_archive'").get(), undefined);
    assert.equal(sql.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  } finally {
    sql?.close(); repository?.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test('failed rollback is atomic and restores foreign key enforcement', () => {
  const directory = mkdtempSync(join(tmpdir(), 'plc-template-rollback-failure-'));
  let sql;
  try {
    const path = join(directory, 'test.db');
    openDatabase(path).close();
    sql = new DatabaseSync(path);
    templateSchema(sql);
    sql.exec('PRAGMA foreign_keys=OFF; UPDATE status_groups SET inherit_from_group_id=999999; PRAGMA foreign_keys=ON;');
    const before = sql.prepare('SELECT * FROM status_groups').all();
    assert.throws(() => rollbackStatusTemplates(sql), /niespójne powiązania/);
    assert.deepEqual(sql.prepare('SELECT * FROM status_groups').all(), before);
    assert.equal(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='status_template_rollback_archive'").get(), undefined);
    assert.equal(sql.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  } finally { sql?.close(); rmSync(directory, { recursive: true, force: true }); }
});
