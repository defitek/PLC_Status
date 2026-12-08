// Rebuild only the grouping table; every ID and all referencing records stay intact.
export function migrateStatusTemplates(db) {
  if (db.prepare('PRAGMA table_info(status_groups)').all().some(column => column.name === 'template_id')) return;
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='status_groups' AND sql IS NOT NULL").all();
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE status_groups_templates (
      id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      template_id INTEGER NOT NULL DEFAULT 0,name TEXT NOT NULL COLLATE NOCASE,description TEXT NOT NULL DEFAULT '',
      inherit_from_group_id INTEGER REFERENCES status_groups(id) ON DELETE SET NULL,
      inherit_from_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(project_id,template_id,name)) STRICT;
      INSERT INTO status_groups_templates SELECT id,project_id,0,name,description,inherit_from_group_id,inherit_from_subgroup_id,sort_order,active,created_at,updated_at FROM status_groups;
      DROP TABLE status_groups;
      ALTER TABLE status_groups_templates RENAME TO status_groups;`);
    for (const index of indexes) db.exec(index.sql);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Migracja szablonów: niespójne powiązania bazy');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
}
