// Compatibility for databases that already ran the reverted template migration.
// Keep record/column IDs and values; used variants become ordinary project groups.
export function rollbackStatusTemplates(db) {
  if (!db.prepare('PRAGMA table_info(status_groups)').all().some(column => column.name === 'template_id')) return;
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='status_groups' AND sql IS NOT NULL").all();
  const groups = db.prepare('SELECT * FROM status_groups ORDER BY project_id,template_id,id').all();
  const subgroups = db.prepare('SELECT * FROM status_subgroups').all();
  const subgroupOwners = new Map(subgroups.map(group => [group.id, group.status_group_id]));
  const retained = new Set(groups.filter(group => !group.template_id).map(group => group.id));
  for (const item of db.prepare('SELECT DISTINCT status_group_id FROM status_items WHERE status_group_id IS NOT NULL').all()) retained.add(item.status_group_id);
  // An inherited layout can depend on a variant even when that variant has no points.
  let changed = true;
  while (changed) {
    changed = false;
    for (const group of [...groups, ...subgroups]) {
      if (!retained.has(group.status_group_id ?? group.id)) continue;
      const source = group.inherit_from_subgroup_id
        ? subgroupOwners.get(group.inherit_from_subgroup_id) : group.inherit_from_group_id;
      if (source && !retained.has(source)) { retained.add(source); changed = true; }
    }
  }
  const hasTable = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const templates = hasTable('status_layout_templates') ? db.prepare('SELECT * FROM status_layout_templates').all() : [];
  const assignments = hasTable('status_layout_assignments') ? db.prepare('SELECT * FROM status_layout_assignments').all() : [];
  const templateNames = new Map(templates.map(template => [`${template.project_id}:${template.id}`, template.name]));

  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS status_template_rollback_archive (
      project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      snapshot_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT`);
    const archive = db.prepare('INSERT OR IGNORE INTO status_template_rollback_archive(project_id,snapshot_json) VALUES(?,?)');
    for (const projectId of new Set([...groups, ...templates, ...assignments].map(row => row.project_id))) {
      archive.run(projectId, JSON.stringify({
        groups: groups.filter(group => group.project_id === projectId),
        templates: templates.filter(template => template.project_id === projectId),
        assignments: assignments.filter(assignment => assignment.project_id === projectId)
      }));
    }
    const names = new Map();
    for (const group of groups) {
      if (!names.has(group.project_id)) names.set(group.project_id, new Set());
      const usedNames = names.get(group.project_id);
      let name = group.name;
      if (usedNames.has(name.toLowerCase())) {
        const label = templateNames.get(`${group.project_id}:${group.template_id}`) || `wariant ${group.template_id}`;
        const base = `${name} — ${label}`;
        name = base;
        for (let suffix = 2; usedNames.has(name.toLowerCase()); suffix++) name = `${base} (${suffix})`;
      }
      usedNames.add(name.toLowerCase());
      db.prepare('UPDATE status_groups SET name=?,active=? WHERE id=?').run(name, retained.has(group.id) ? group.active : 0, group.id);
      if (name !== group.name) db.prepare('UPDATE status_items SET category=? WHERE status_group_id=?').run(name, group.id);
    }
    db.exec(`CREATE TABLE status_groups_rollback (
      id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,description TEXT NOT NULL DEFAULT '',
      inherit_from_group_id INTEGER REFERENCES status_groups(id) ON DELETE SET NULL,
      inherit_from_subgroup_id INTEGER REFERENCES status_subgroups(id) ON DELETE SET NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(project_id,name)) STRICT;
      INSERT INTO status_groups_rollback
        SELECT id,project_id,name,description,inherit_from_group_id,inherit_from_subgroup_id,sort_order,active,created_at,updated_at FROM status_groups;
      DROP TABLE status_groups;
      ALTER TABLE status_groups_rollback RENAME TO status_groups;
      DROP TRIGGER IF EXISTS status_template_area_deleted;
      DROP TRIGGER IF EXISTS status_template_controller_deleted;`);
    for (const index of indexes) db.exec(index.sql);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Rollback tabel statusu: niespójne powiązania bazy');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
}
