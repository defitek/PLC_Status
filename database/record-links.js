import { ENTITY_TABLES } from './constants.js';

export const LINKED_RECORD_TABLES = Object.freeze({ ...ENTITY_TABLES, meeting: 'project_meetings' });

// Separate from business numbers. Inserts (including duplicates) receive a new identity;
// updates keep it, and deletes cannot make an old link point at a reused SQLite row id.
export function migrateRecordLinks(db) {
  const orphaned = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS record_links (
      public_id TEXT PRIMARY KEY CHECK(length(public_id)=32 AND public_id NOT GLOB '*[^a-f0-9]*'),
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      entity_type TEXT NOT NULL CHECK(entity_type IN ('status','task','point','note','goal','meeting')),
      entity_id INTEGER NOT NULL,
      UNIQUE(project_id,entity_type,entity_id)
    ) STRICT, WITHOUT ROWID;`);
    for (const [type, table] of Object.entries(LINKED_RECORD_TABLES)) {
      const { count } = db.prepare(`SELECT count(*) count FROM ${table} r
        WHERE NOT EXISTS(SELECT 1 FROM projects p WHERE p.id=r.project_id)`).get();
      if (count) orphaned.push(`${table}: ${count}`);
      db.exec(`INSERT OR IGNORE INTO record_links(public_id,project_id,entity_type,entity_id)
        SELECT lower(hex(randomblob(16))),r.project_id,'${type}',r.id FROM ${table} r
        JOIN projects p ON p.id=r.project_id;
        CREATE TRIGGER IF NOT EXISTS record_link_${type}_insert AFTER INSERT ON ${table} BEGIN
          INSERT INTO record_links VALUES(lower(hex(randomblob(16))),NEW.project_id,'${type}',NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS record_link_${type}_delete AFTER DELETE ON ${table} BEGIN
          DELETE FROM record_links WHERE project_id=OLD.project_id AND entity_type='${type}' AND entity_id=OLD.id;
        END;`);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  // Preserve legacy data; neither guess its project nor weaken FK enforcement.
  if (orphaned.length) console.warn(`[record-links] Pominięto wpisy bez istniejącego projektu (dane zachowane, bez odnośników): ${orphaned.join('; ')}`);
}

export function fillMissingRecordLinks(db, projectId) {
  for (const [type, table] of Object.entries(LINKED_RECORD_TABLES)) db.prepare(`
    INSERT INTO record_links(public_id,project_id,entity_type,entity_id)
    SELECT lower(hex(randomblob(16))),r.project_id,'${type}',r.id FROM ${table} r JOIN projects p ON p.id=r.project_id
    WHERE r.project_id=? AND NOT EXISTS(SELECT 1 FROM record_links l WHERE l.project_id=r.project_id AND l.entity_type='${type}' AND l.entity_id=r.id)
  `).run(projectId);
}
