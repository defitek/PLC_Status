import { createHash, randomUUID } from 'node:crypto';

export function createStatusDefaults({ db, projectId, error, columnsFor, writableScope, savePoint }) {
  const rows = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const key = (groupId, subgroupId) => [Number(groupId), Number(subgroupId) || null];
  function scope(groupId, subgroupId) {
    const [group, subgroup] = key(groupId, subgroupId);
    const result = one('SELECT g.*,b.active board_active FROM status_groups g JOIN status_boards b ON b.id=g.board_id WHERE g.id=? AND g.project_id=? AND g.active=1', group, projectId());
    if (!result) throw error('Nie znaleziono grupy statusu', 404);
    if (subgroup && !one('SELECT id FROM status_subgroups WHERE id=? AND status_group_id=? AND active=1', subgroup, group)) throw error('Podgrupa nie należy do grupy', 404);
    return { group: result, subgroupId: subgroup };
  }
  function stored(groupId, subgroupId) {
    return one('SELECT * FROM status_default_sets WHERE project_id=? AND status_group_id=? AND COALESCE(status_subgroup_id,0)=?', projectId(), Number(groupId), Number(subgroupId) || 0);
  }
  function get(groupId, subgroupId) {
    const target = scope(groupId, subgroupId);
    const existing = stored(groupId, subgroupId);
    const columns = columnsFor(groupId, subgroupId).map(column => ({ id: column.id, name: column.name, column_role: column.column_role, field_type: column.field_type }));
    const textIds = new Set(columns.filter(column => column.field_type === 'text').map(column => String(column.id)));
    const definitions = JSON.parse(existing?.rows_json || '[]');
    const oldColumns = JSON.parse(existing?.columns_json || '[]');
    const stale = [...new Set(definitions.flatMap(row => Object.keys(row.values || {})).filter(id => !textIds.has(id)))];
    const validControllers = new Set(rows('SELECT id FROM controllers WHERE project_id=?', projectId()).map(controller => controller.id));
    return { group_id: target.group.id, subgroup_id: target.subgroupId, board_id: target.group.board_id,
      revision: existing?.revision || 0, columns, rows: definitions,
      layout_revision: createHash('sha256').update(JSON.stringify(columns)).digest('hex'),
      controller_ids: JSON.parse(existing?.controller_ids_json || '[]').filter(id => validControllers.has(id)),
      stale_columns: stale.map(id => ({ id, name: oldColumns.find(column => String(column.id) === id)?.name || id })) };
  }
  function normalize(groupId, subgroupId, input) {
    writableScope(groupId, subgroupId);
    const current = get(groupId, subgroupId);
    if (Number(input.revision) !== current.revision || input.layout_revision !== current.layout_revision) throw error('Konfiguracja została zmieniona. Otwórz punkty domyślne ponownie.', 409);
    if (!Array.isArray(input.rows) || input.rows.length > 500) throw error('Zestaw może zawierać maksymalnie 500 wierszy');
    const text = current.columns.filter(column => column.field_type === 'text');
    const basic = text.filter(column => column.column_role === 'basic');
    const ids = new Set(text.map(column => String(column.id)));
    const keys = new Set(); const identities = new Set();
    const definitions = input.rows.map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row) || !row.values || typeof row.values !== 'object' || Array.isArray(row.values)) throw error('Nieprawidłowy wiersz punktu domyślnego');
      const rowKey = String(row.key || '');
      if (!/^[\w-]{1,80}$/.test(rowKey) || keys.has(rowKey)) throw error('Wiersze szablonu muszą mieć unikalne identyfikatory');
      keys.add(rowKey);
      const values = {};
      for (const [id, value] of Object.entries(row.values || {})) {
        if (!ids.has(id)) throw error('Szablon zawiera usunięte lub zmienione pola. Usuń nieaktualne wartości przed zapisem.', 409);
        if (typeof value !== 'string' || value.length > 4000) throw error('Wartość pola może mieć maksymalnie 4000 znaków');
        values[id] = value.trim();
      }
      const title = String(row.title || '').trim();
      const identity = basic.map(column => values[column.id] || '').filter(Boolean).join(' · ') || title;
      if (!identity || title.length > 4000) throw error('Uzupełnij nazwę punktu lub przynajmniej jedną kolumnę podstawową w każdym wierszu');
      if (identities.has(identity)) throw error(`Powtórzony punkt w zestawie: ${identity}`);
      identities.add(identity);
      return { key: rowKey, title: identity, values };
    });
    if (!Array.isArray(input.controller_ids)) throw error('Wybierz sterowniki z hierarchii projektu');
    const valid = new Set(rows('SELECT id FROM controllers WHERE project_id=?', projectId()).map(row => row.id));
    const targets = [...new Set(input.controller_ids)];
    if (targets.some(id => !Number.isSafeInteger(id) || !valid.has(id))) throw error('Wybrany sterownik nie należy do projektu');
    if (targets.length * definitions.length > 100000) throw error('Wybrany zakres jest zbyt duży. Podziel go na mniejsze zestawy.');
    return { current, definitions, targets, basic };
  }
  function plan(groupId, subgroupId, normalized) {
    const existing = stored(groupId, subgroupId);
    const instances = new Map((existing ? rows('SELECT * FROM status_default_instances WHERE set_id=?', existing.id) : []).map(row => [`${row.row_key}:${row.controller_id}`, row]));
    const candidates = rows('SELECT id,controller_id,function_detail FROM status_items WHERE project_id=? AND status_group_id=? AND COALESCE(status_subgroup_id,0)=?', projectId(), Number(groupId), Number(subgroupId) || 0);
    const matching = new Map(candidates.map(row => [`${row.controller_id}:${row.function_detail}`, row.id]));
    const create = []; const adopt = []; let preserved = 0; let deleted = 0;
    for (const controller of normalized.targets) for (const row of normalized.definitions) {
      const instance = instances.get(`${row.key}:${controller}`);
      if (instance) { if (instance.status_item_id) preserved++; else deleted++; continue; }
      const match = matching.get(`${controller}:${row.title}`);
      if (match) adopt.push({ row, controller, pointId: match });
      else create.push({ row, controller });
    }
    return { create, adopt, preserved, deleted };
  }
  function preview(groupId, subgroupId, input) {
    const normalized = normalize(groupId, subgroupId, input);
    const result = plan(groupId, subgroupId, normalized);
    return { create: result.create.length, existing: result.preserved + result.adopt.length, manually_deleted: result.deleted, controllers: normalized.targets.length };
  }
  function write(groupId, subgroupId, definitions, targetIds, userId) {
    const old = stored(groupId, subgroupId);
    const values = [JSON.stringify(definitions), JSON.stringify(columnsFor(groupId, subgroupId)), JSON.stringify(targetIds), userId || null];
    if (old) { db.prepare('UPDATE status_default_sets SET rows_json=?,columns_json=?,controller_ids_json=?,updated_by=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(...values, old.id); return old.id; }
    return Number(db.prepare('INSERT INTO status_default_sets(rows_json,columns_json,controller_ids_json,updated_by,project_id,status_group_id,status_subgroup_id) VALUES(?,?,?,?,?,?,?)').run(...values, projectId(), Number(groupId), Number(subgroupId) || null).lastInsertRowid);
  }
  function apply(groupId, subgroupId, input, user) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const normalized = normalize(groupId, subgroupId, input);
      const result = plan(groupId, subgroupId, normalized);
      if (result.create.length > 2000) throw error('Jednorazowo można utworzyć do 2000 punktów. Wybierz mniejszy zakres.');
      const setId = write(groupId, subgroupId, normalized.definitions, normalized.targets, user.id);
      const insert = db.prepare('INSERT INTO status_default_instances(project_id,set_id,row_key,controller_id,status_item_id) VALUES(?,?,?,?,?)');
      for (const item of result.adopt) insert.run(projectId(), setId, item.row.key, item.controller, item.pointId);
      const group = scope(groupId, subgroupId).group;
      const controllerCodes = new Map(rows('SELECT id,code FROM controllers WHERE project_id=?', projectId()).map(controller => [controller.id, controller.code]));
      for (const item of result.create) {
        const point = savePoint({ controller_id: item.controller, hierarchy_target: `controller:${controllerCodes.get(item.controller)}`, board_id: group.board_id,
          status_group_id: Number(groupId), status_subgroup_id: Number(subgroupId) || null, function_detail: item.row.title,
          status: 'Never checked', matrix_values: item.row.values }, user);
        insert.run(projectId(), setId, item.row.key, item.controller, point.id);
      }
      db.exec('COMMIT');
      return { created: result.create.length, existing: result.preserved + result.adopt.length, manually_deleted: result.deleted, revision: normalized.current.revision + 1 };
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
  }
  function portable(groupId, subgroupId) {
    const existing = stored(groupId, subgroupId); if (!existing) return undefined;
    const columns = columnsFor(groupId, subgroupId); const oldColumns = JSON.parse(existing.columns_json);
    return { rows: JSON.parse(existing.rows_json).map(row => ({ key: row.key, title: row.title,
      values: Object.fromEntries(Object.entries(row.values).map(([id, value]) => [columns.find(column => String(column.id) === id)?.name || oldColumns.find(column => String(column.id) === id)?.name || id, value])) })) };
  }
  function importPortable(groupId, subgroupId, input) {
    if (!input || !Array.isArray(input.rows) || input.rows.length > 500) throw error('Nieprawidłowe punkty domyślne w pliku');
    const current = get(groupId, subgroupId);
    const definitions = input.rows.map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row) || !row.values || typeof row.values !== 'object' || Array.isArray(row.values)) throw error('Nieprawidłowy wiersz punktu domyślnego w pliku');
      return { key: row.key || randomUUID(), title: row.title || '', values: Object.fromEntries(Object.entries(row.values).map(([name, value]) => {
      const column = current.columns.find(column => column.name === name && column.field_type === 'text');
      if (!column) throw error(`Punkty domyślne: nie znaleziono pola tekstowego „${name}”`);
      return [column.id, value];
      })) };
    });
    const normalized = normalize(groupId, subgroupId, { ...current, rows: definitions });
    write(groupId, subgroupId, normalized.definitions, normalized.targets, null);
  }
  function copyOrigin(sourceId, targetId, targetGroupId, targetSubgroupId, controllerId) {
    const origin = one('SELECT * FROM status_default_instances WHERE status_item_id=?', sourceId);
    const target = stored(targetGroupId, targetSubgroupId);
    if (origin && target) db.prepare('INSERT OR IGNORE INTO status_default_instances(project_id,set_id,row_key,controller_id,status_item_id) VALUES(?,?,?,?,?)').run(projectId(), target.id, origin.row_key, controllerId, targetId);
  }
  return { get, preview, apply, portable, importPortable, copyOrigin };
}
