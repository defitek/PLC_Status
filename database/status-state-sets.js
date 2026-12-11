const coreKeys = new Set(['never_checked', 'ready', 'blocked']);
const icons = new Set(['○', '●', '⊘', '↻', '✓', '—', '◎', '◉', '◆', '▲', '!', '?', '★', '⚙']);
export function ensureStatusStateSets(db, projectId) {
  const projects = projectId ? [{ id: projectId }] : db.prepare('SELECT id FROM projects').all();
  for (const project of projects) {
    let target = db.prepare('SELECT id FROM status_state_sets WHERE project_id=? AND is_default=1').get(project.id);
    if (!target) {
      target = { id: Number(db.prepare("INSERT INTO status_state_sets(project_id,name,is_default) VALUES(?,'Domyślny',1)").run(project.id).lastInsertRowid) };
      db.prepare('INSERT INTO status_state_set_members(set_id,state_id,sort_order) SELECT ?,id,sort_order FROM status_workflow_states WHERE project_id=?').run(target.id, project.id);
    }
  }
}
export function createStatusStateSets({ db, projectId, error }) {
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const ensure = () => ensureStatusStateSets(db, projectId());
  function get(id) {
    ensure(); const result = id ? one('SELECT * FROM status_state_sets WHERE id=? AND project_id=?', Number(id), projectId()) : one('SELECT * FROM status_state_sets WHERE project_id=? AND is_default=1', projectId());
    if (!result) throw error('Nie znaleziono zestawu stanów w projekcie', 404); return result;
  }
  function states(id) {
    const set = get(id);
    return all('SELECT s.* FROM status_state_set_members m JOIN status_workflow_states s ON s.id=m.state_id WHERE m.set_id=? ORDER BY m.sort_order,s.sort_order,s.id', set.id);
  }
  function list() {
    ensure(); const members = all('SELECT m.* FROM status_state_set_members m JOIN status_state_sets ss ON ss.id=m.set_id WHERE ss.project_id=? ORDER BY m.sort_order,m.state_id', projectId());
    return all('SELECT * FROM status_state_sets WHERE project_id=? ORDER BY is_default DESC,name,id', projectId()).map(set => ({ ...set, state_ids: members.filter(member => member.set_id === set.id).map(member => member.state_id) }));
  }
  function save(id, input) {
    if (!input || typeof input !== 'object') throw error('Nieprawidłowy zestaw stanów');
    if (!id && list().length >= 100) throw error('Projekt może mieć do 100 zestawów stanów');
    const old = id ? get(id) : null;
    const name = old?.is_default ? old.name : String(input.name || '').trim();
    if (!name || name.length > 100) throw error('Nazwa zestawu musi mieć od 1 do 100 znaków');
    if (one('SELECT id FROM status_state_sets WHERE project_id=? AND name=? COLLATE NOCASE AND id!=?', projectId(), name, old?.id || 0)) throw error('Zestaw o tej nazwie już istnieje', 409);
    let ids = input.state_ids === undefined ? (old ? states(old.id) : states(null)).map(state => state.id) : input.state_ids;
    if (!Array.isArray(ids) || ids.length > 500 || ids.some(id => !Number.isSafeInteger(id) || !one('SELECT id FROM status_workflow_states WHERE id=? AND project_id=?', id, projectId()))) throw error('Nieprawidłowa lista stanów w zestawie');
    const core = all("SELECT id FROM status_workflow_states WHERE project_id=? AND system_key IN ('never_checked','ready','blocked')", projectId()).map(state => state.id);
    ids = [...new Set([...core, ...ids])];
    db.exec('BEGIN IMMEDIATE');
    try {
      const setId = old?.id || Number(db.prepare('INSERT INTO status_state_sets(project_id,name) VALUES(?,?)').run(projectId(), name).lastInsertRowid);
      db.prepare('UPDATE status_state_sets SET name=? WHERE id=?').run(name, setId);
      db.prepare('DELETE FROM status_state_set_members WHERE set_id=?').run(setId);
      const insert = db.prepare('INSERT INTO status_state_set_members(set_id,state_id,sort_order) VALUES(?,?,?)'); ids.forEach((stateId, index) => insert.run(setId, stateId, index));
      db.exec('COMMIT'); return get(setId);
    } catch (cause) { db.exec('ROLLBACK'); throw cause; }
  }
  function remove(id) {
    const set = get(id); if (set.is_default) throw error('Domyślnego zestawu nie można usunąć');
    if (one('SELECT c.id FROM status_columns c JOIN status_groups g ON g.id=c.status_group_id WHERE g.project_id=? AND c.state_set_id=?', projectId(), set.id)) throw error('Zestaw jest przypisany do podpunktów. Zmień ich zestaw przed usunięciem.', 409);
    db.prepare('DELETE FROM status_state_sets WHERE id=?').run(set.id);
  }
  function values(id) { return new Set(states(id).filter(state => state.included || coreKeys.has(state.system_key)).map(state => state.value)); }
  function attach(stateId, setId) {
    const set = get(setId); const state = one('SELECT * FROM status_workflow_states WHERE id=? AND project_id=?', stateId, projectId());
    if (!state) throw error('Nie znaleziono stanu', 404);
    db.prepare('INSERT OR IGNORE INTO status_state_set_members(set_id,state_id,sort_order) VALUES(?,?,(SELECT COALESCE(MAX(sort_order),-1)+1 FROM status_state_set_members WHERE set_id=?))').run(set.id, state.id, set.id);
  }
  function portable() {
    return list().map(set => ({ name: set.name, is_default: set.is_default, states: states(set.id).map(({ value, label, icon, description, system_key, included, counts_as_done }) => ({ value, label, icon, description, system_key, included, counts_as_done })) }));
  }
  function importPortable(input) {
    const result = new Map(); if (input === undefined) return result;
    if (!Array.isArray(input) || input.length > 100) throw error('Nieprawidłowe zestawy stanów w pliku');
    const names = new Set(); let defaultSeen = false;
    for (const definition of input) {
      const name = String(definition?.name || '').trim();
      if (!name || name.length > 100 || !Array.isArray(definition.states) || definition.states.length > 500) throw error('Nieprawidłowy zestaw stanów w pliku');
      const key = name.toLocaleLowerCase('pl-PL');
      if (names.has(key) || ![0, 1, false, true, undefined].includes(definition.is_default) || (definition.is_default && defaultSeen)) throw error('Powtórzony lub nieprawidłowy zestaw stanów w pliku');
      names.add(key); if (definition.is_default) defaultSeen = true;
      const ids = [];
      for (const state of definition.states) {
        if (!state || typeof state.value !== 'string' || !state.value || state.value.length > 80 || typeof state.label !== 'string' || !state.label || state.label.length > 80 || !icons.has(state.icon)) throw error('Nieprawidłowy stan w importowanym zestawie');
        if (![0, 1, false, true].includes(state.included) || ![0, 1, false, true].includes(state.counts_as_done)) throw error('Nieprawidłowe flagi stanu w pliku');
        let existing = one('SELECT * FROM status_workflow_states WHERE project_id=? AND value=?', projectId(), state.value);
        if ((state.system_key || null) !== (existing?.system_key || null)) throw error('Nieznany lub niezgodny stan systemowy w pliku');
        if (existing && !existing.system_key && (existing.label !== state.label || Number(existing.counts_as_done) !== Number(Boolean(state.counts_as_done)))) throw error(`Stan „${state.label}” ma inną definicję w projekcie. Zmień jego nazwę przed importem.`, 409);
        if (!existing) {
          const id = Number(db.prepare('INSERT INTO status_workflow_states(project_id,value,label,icon,description,included,counts_as_done,sort_order) VALUES(?,?,?,?,?,?,?,?)').run(projectId(), state.value, state.label, state.icon, String(state.description || '').slice(0, 2000), Number(Boolean(state.included)), Number(Boolean(state.counts_as_done)), 999).lastInsertRowid);
          existing = { id };
        }
        ids.push(existing.id);
      }
      const core = all("SELECT id FROM status_workflow_states WHERE project_id=? AND system_key IN ('never_checked','ready','blocked')", projectId()).map(state => state.id);
      const members = [...new Set([...ids, ...core])];
      let target = definition.is_default ? get(null) : one('SELECT * FROM status_state_sets WHERE project_id=? AND name=? COLLATE NOCASE', projectId(), name);
      if (target && !definition.is_default) {
        const existingIds = states(target.id).map(state => state.id).sort((a,b) => a-b).join(',');
        if (existingIds !== [...members].sort((a,b) => a-b).join(',')) target = null;
      }
      if (!target) {
        if (list().length >= 100) throw error('Projekt może mieć do 100 zestawów stanów');
        let candidate = name; for (let suffix = 2; one('SELECT id FROM status_state_sets WHERE project_id=? AND name=? COLLATE NOCASE', projectId(), candidate); suffix++) candidate = `${name.slice(0,80)} · import ${suffix}`;
        target = { id: Number(db.prepare('INSERT INTO status_state_sets(project_id,name) VALUES(?,?)').run(projectId(), candidate).lastInsertRowid) };
      }
      members.forEach(stateId => attach(stateId, target.id)); result.set(name, target.id);
    }
    return result;
  }
  return { get, list, states, save, remove, values, attach, portable, importPortable };
}
