export function migrateStatusBoards(db) {
  const columns = db.prepare('PRAGMA table_info(status_groups)').all().map(row => row.name);
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    db.exec(`INSERT INTO status_boards(project_id,name)
    SELECT id,'Status projektu' FROM projects WHERE NOT EXISTS(SELECT 1 FROM status_boards WHERE project_id=projects.id)`);
    if (!columns.includes('board_id')) {
      const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='status_groups' AND sql IS NOT NULL").all();
      const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='status_groups'").get().sql
        .replace(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["`]?status_groups["`]?/i, 'CREATE TABLE status_groups_boards')
        .replace(/UNIQUE\s*\(\s*project_id\s*,\s*name\s*\)/i, 'UNIQUE(project_id,board_id,name)')
        .replace(/name TEXT NOT NULL COLLATE NOCASE/i, 'board_id INTEGER REFERENCES status_boards(id),name TEXT NOT NULL COLLATE NOCASE');
      db.exec(schema);
      db.exec(`INSERT INTO status_groups_boards(${columns.join(',')}) SELECT ${columns.join(',')} FROM status_groups;
        DROP TABLE status_groups; ALTER TABLE status_groups_boards RENAME TO status_groups;`);
      for (const index of indexes) db.exec(index.sql);
    }
    if (!db.prepare('PRAGMA table_info(status_items)').all().some(row => row.name === 'board_id')) db.exec('ALTER TABLE status_items ADD COLUMN board_id INTEGER REFERENCES status_boards(id)');
    db.exec(`UPDATE status_groups SET board_id=(SELECT id FROM status_boards WHERE project_id=status_groups.project_id ORDER BY active DESC,sort_order,id LIMIT 1) WHERE board_id IS NULL;
      UPDATE status_items SET board_id=COALESCE((SELECT board_id FROM status_groups WHERE id=status_group_id),(SELECT id FROM status_boards WHERE project_id=status_items.project_id ORDER BY active DESC,sort_order,id LIMIT 1)) WHERE board_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_status_board ON status_items(project_id,board_id);
      CREATE TRIGGER IF NOT EXISTS status_group_default_board AFTER INSERT ON status_groups WHEN NEW.board_id IS NULL BEGIN
        UPDATE status_groups SET board_id=(SELECT id FROM status_boards WHERE project_id=NEW.project_id ORDER BY active DESC,sort_order,id LIMIT 1) WHERE id=NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS status_item_default_board AFTER INSERT ON status_items WHEN NEW.board_id IS NULL BEGIN
        UPDATE status_items SET board_id=COALESCE((SELECT board_id FROM status_groups WHERE id=NEW.status_group_id),(SELECT id FROM status_boards WHERE project_id=NEW.project_id ORDER BY active DESC,sort_order,id LIMIT 1)) WHERE id=NEW.id; END;`);
    for (const table of ['status_groups', 'status_items']) for (const action of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_board_${action.toLowerCase()} BEFORE ${action} ON ${table} WHEN NEW.board_id IS NOT NULL BEGIN
        SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM status_boards WHERE id=NEW.board_id AND project_id=NEW.project_id) THEN RAISE(ABORT,'Tablica nie należy do projektu') END;
        ${table === 'status_items' ? "SELECT CASE WHEN NEW.status_group_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM status_groups WHERE id=NEW.status_group_id AND project_id=NEW.project_id AND board_id=NEW.board_id) THEN RAISE(ABORT,'Grupa nie należy do tablicy') END;" : ''} END;`);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Migracja tablic statusu: niespójne powiązania');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
}

export function createStatusBoards({ db, projectId, error, structure, stateSets, importLayout, clonePoint }) {
  const list = () => db.prepare('SELECT * FROM status_boards WHERE project_id=? ORDER BY sort_order,id').all(projectId());
  const get = (id, writable = false) => {
    const row = id == null || id === '' ? list().find(board => board.active) : list().find(board => board.id === Number(id));
    if (!row) throw error('Nie znaleziono tablicy statusu', 404);
    if (writable && !row.active) throw error('Tablica jest zarchiwizowana. Przywróć ją przed edycją.', 409);
    return row;
  };
  const layout = boardId => ({ format: 'plc-status-layout', version: 1, state_sets: stateSets(), groups: structure().filter(group => group.board_id === get(boardId).id) });
  function save(id, input, user, inTransaction = false) {
    const previous = id ? get(id) : null;
    if (!id && list().length >= 100) throw error('Projekt może mieć maksymalnie 100 tablic statusu');
    const name = String(input.name ?? previous?.name ?? '').trim();
    if (!name || name.length > 120) throw error('Nazwa tablicy musi mieć od 1 do 120 znaków');
    if (list().some(board => board.id !== Number(id) && board.name.toLocaleLowerCase('pl') === name.toLocaleLowerCase('pl'))) throw error('Tablica o tej nazwie już istnieje', 409);
    const active = Number(input.active ?? previous?.active ?? 1) ? 1 : 0;
    if (!active && !list().some(board => board.id !== Number(id) && board.active)) throw error('Co najmniej jedna tablica musi pozostać aktywna');
    if (input.copy_points && !input.source_board_id) throw error('Kopiowanie punktów wymaga tablicy źródłowej');
    if (!inTransaction) db.exec('BEGIN IMMEDIATE');
    try {
      if (id) db.prepare('UPDATE status_boards SET name=?,description=?,active=?,sort_order=? WHERE id=?').run(name, String(input.description ?? previous.description), active, Number(input.sort_order ?? previous.sort_order), id);
      else {
        id = Number(db.prepare('INSERT INTO status_boards(project_id,name,description,active,sort_order) VALUES(?,?,?,?,?)').run(projectId(), name, String(input.description || ''), active, list().length).lastInsertRowid);
        if (input.source_board_id) {
          const source = layout(input.source_board_id);
          if (source.groups.length) importLayout({ ...source, board_id: id }, true);
          if (input.copy_points) for (const point of db.prepare('SELECT * FROM status_items WHERE project_id=? AND board_id=? ORDER BY id').all(projectId(), get(input.source_board_id).id)) clonePoint(point, id, user);
        }
      }
      if (!inTransaction) db.exec('COMMIT');
    } catch (cause) { if (!inTransaction) db.exec('ROLLBACK'); throw cause; }
    return get(id);
  }
  function importBoards(input, user) {
    if (input.format !== 'plc-status-boards' || Number(input.version) !== 1 || !Array.isArray(input.boards) || !input.boards.length || input.boards.length > 100) throw error('Nieprawidłowy zestaw tablic statusu');
    if (input.mode === 'existing' && input.boards.length !== 1) throw error('Do istniejącej tablicy można importować jeden układ naraz');
    db.exec('BEGIN IMMEDIATE');
    try {
      const imported = input.boards.map(board => {
        let target;
        if (input.mode === 'existing') target = get(input.board_id, true);
        else {
          const base = String(board.name || '').trim().slice(0, 100) || 'Importowana tablica';
          let name = base;
          for (let suffix = 2; list().some(item => item.name.toLocaleLowerCase('pl') === name.toLocaleLowerCase('pl')); suffix++) name = `${base} — import ${suffix}`;
          target = save(null, { name, description: board.description || '' }, user, true);
        }
        if (!Array.isArray(board.groups)) throw error('Nieprawidłowy układ tablicy');
        if (board.groups.length) importLayout({ format: 'plc-status-layout', version: 1, groups: board.groups, state_sets: board.state_sets || input.state_sets, board_id: target.id }, true);
        return target;
      });
      db.exec('COMMIT'); return imported;
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
  }
  function reorder(ids) {
    const expected = list().map(board => board.id);
    if (!Array.isArray(ids) || ids.length !== expected.length || new Set(ids).size !== ids.length || ids.some(id => !Number.isSafeInteger(id) || !expected.includes(id))) throw error('Lista tablic jest nieaktualna lub zawiera nieprawidłowe tablice. Otwórz kolejność ponownie.', 409);
    db.exec('BEGIN IMMEDIATE');
    try {
      const update = db.prepare('UPDATE status_boards SET sort_order=? WHERE id=? AND project_id=?');
      ids.forEach((id, index) => update.run(index, id, projectId()));
      db.exec('COMMIT');
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
    return list();
  }
  return { list, get, layout, save, importBoards, reorder };
}
