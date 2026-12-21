import { LINKED_RECORD_TABLES, fillMissingRecordLinks } from './database/record-links.js';
import { createStatusConditions } from './database/status-conditions.js';
import { parseWorkPeriod, periodHours, periodForLegacy, shiftDefaults, nightRules, calculatePeriodOvertime, SHIFT_SETTING_KEYS, NIGHT_SETTING_KEYS, clockMinutes } from './public/modules/planner-time.js';
import { createStatusStateSets, ensureStatusStateSets } from './database/status-state-sets.js';
import { createStatusDefaults } from './database/status-defaults.js';
import { createStatusBoards } from './database/status-boards.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ENTITY_TABLES as TABLES } from './database/constants.js';
import { hashPassword, validPassword, verifyPassword } from './database/security.js';
import { nextProjectColor, normalizeProjectColor } from './database/project-colors.js';
import {
  PRIORITY_VALUES,
  normalizeMeetingPriority,
  normalizeWorkflowStatus,
  requiresStatusComment,
  statusValues as sharedStatusValues,
  workflowLabel
} from './public/modules/workflow-model.js';
import {
  prepareDatabase,
  prepareStatusCellBlockingData,
  columnNames,
  ensureStatusWorkflowStates,
  migrateStatusMatrix,
  migrateEntityDependencies,
  migrateStatusWorkflow,
  globalPlannerSettingKeys,
  refreshControllerCodesForProject,
  seedConfiguration,
  syncProjectMemberships,
  canonicalLink
} from './database/migrations.js';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const AUDIT_IGNORED = new Set(['updated_at', 'progress_updated_at', 'progress_updated_by']);

const clean = value => typeof value === 'string' ? value.trim() : '';
const normalizeStatusWorkflow = normalizeWorkflowStatus;
const PRIORITY_VALUE_SET = new Set(PRIORITY_VALUES);
const TASK_STATUS_VALUE_SET = new Set(sharedStatusValues('task'));
const POINT_STATUS_VALUE_SET = new Set(sharedStatusValues('point'));
const GOAL_STATUS_VALUE_SET = new Set(sharedStatusValues('goal'));
const nullableDate = value => {
  const text = clean(value);
  if (!text) return null;
  const parsed = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) throw appError('Nieprawidłowa data kalendarzowa. Użyj formatu RRRR-MM-DD.');
  return text;
};
const nullableTime = value => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clean(value)) ? clean(value) : null;
const nullableNumber = value => value === '' || value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
const asId = value => Number(value) > 0 ? Number(value) : null;
const hexColor = (value, fallback) => /^#[0-9a-f]{6}$/i.test(clean(value)) ? clean(value).toLowerCase() : fallback;
const recurringDueDate = (from, interval, unit) => {
  const date = new Date(`${from}T12:00:00Z`);
  if (unit === 'months') {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + interval);
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay));
  } else date.setUTCDate(date.getUTCDate() + interval * (unit === 'weeks' ? 7 : 1));
  return date.toISOString().slice(0, 10);
};
const appError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const formatTransportDuration = value => {
  const totalMinutes = Math.max(0, Math.round(Number(value || 0) * 60));
  const hours = Math.floor(totalMinutes / 60); const minutes = totalMinutes % 60;
  return [hours ? `${hours} h` : '', minutes ? `${minutes} min` : ''].filter(Boolean).join(' ') || '0 min';
};
export { verifyPassword };

export function openDatabase(databasePath) {
  const seedDemo = String(process.env.SEED_DEMO_DATA || (process.env.NODE_ENV === 'production' ? 'false' : 'true')).toLowerCase() === 'true';
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
  db.exec(readFileSync(join(moduleDir, 'schema.sql'), 'utf8'));
  const defaultProjectId = prepareDatabase(db, { seedDemo, demoLimit: process.env.DEMO_DATA_LIMIT || 100 });
  return createRepository(db, defaultProjectId);
}

function createRepository(db, defaultProjectId) {
  const projectStorage = new AsyncLocalStorage();
  const activeProjectId = () => Number(projectStorage.getStore()) || defaultProjectId;
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const refreshControllerCodes = () => refreshControllerCodesForProject(db, activeProjectId());
  let workSavepointSequence = 0;
  function workRecordWrite(operation) {
    const name = `work_record_${++workSavepointSequence}`;
    db.exec(`SAVEPOINT ${name}`);
    try { const result = operation(); db.exec(`RELEASE SAVEPOINT ${name}`); return result; }
    catch (error) { db.exec(`ROLLBACK TO SAVEPOINT ${name}`); db.exec(`RELEASE SAVEPOINT ${name}`); if(error.statusConditionFailure)logStatusConditions('operation_rejected',error.statusConditionActor,error.statusConditionFailure);throw error; }
  }

  const stateSets = createStatusStateSets({ db, projectId: activeProjectId, error: appError });
  const pointDefaults = createStatusDefaults({ db, projectId: activeProjectId, error: appError,
    columnsFor: applicableStatusColumns, writableScope: statusMatrixScope,
    savePoint: (input, user) => repository.saveStatus(null, input, user) });
  const boards = createStatusBoards({ db, projectId: activeProjectId, error: appError,
    structure: () => statusStructureRows(true), stateSets: () => stateSets.portable(), importLayout: importStatusLayout,
    clonePoint: (point, boardId, user) => {
      const sourceGroup = point.status_group_id ? one('SELECT name FROM status_groups WHERE id=?', point.status_group_id) : null;
      const targetGroup = sourceGroup ? one('SELECT id FROM status_groups WHERE project_id=? AND board_id=? AND name=? COLLATE NOCASE', activeProjectId(), boardId, sourceGroup.name) : null;
      const sourceSubgroup = point.status_subgroup_id ? one('SELECT name FROM status_subgroups WHERE id=?', point.status_subgroup_id) : null;
      const targetSubgroup = sourceSubgroup && targetGroup ? one('SELECT id FROM status_subgroups WHERE status_group_id=? AND name=? COLLATE NOCASE', targetGroup.id, sourceSubgroup.name) : null;
      const { id, created_at, updated_at, ...values } = point;
      const copyId = insertRecord('status_items', { ...values, board_id: boardId, status_group_id: targetGroup?.id || null, status_subgroup_id: targetSubgroup?.id || null,
        test_id: nextProjectIdentifier('status', 'ST', 'status_items', 'test_id'), function_group_check_id: null, dependency_override: 0,
        progress_updated_at: null, progress_updated_by: null, responsible_user_id: null, responsible: '', created_by: user.id });
      const oldColumns = applicableStatusColumns(point.status_group_id, point.status_subgroup_id);
      const oldCells=statusCellSnapshot(point.id),oldValues=oldCells.matrix_values;
      for (const column of applicableStatusColumns(targetGroup?.id, targetSubgroup?.id)) {
        const source = oldColumns.find(item => item.name === column.name);
        db.prepare('INSERT INTO status_cell_values(status_item_id,column_id,value,updated_by) VALUES(?,?,?,?)').run(copyId, column.id, oldCells.automatic_cell_blocks[source?.id]?.previous_value??oldValues[source?.id]??'', user.id);
      }
      pointDefaults.copyOrigin(point.id, copyId, targetGroup?.id, targetSubgroup?.id, point.controller_id);
      executionConditions.apply(one('SELECT * FROM status_items WHERE id=?',copyId),user,{initialize:true});
      executionConditions.synchronizeCells(one('SELECT * FROM status_items WHERE id=?',copyId),user);
      refreshStatusCellAggregate(copyId,user);
      writeAudit('status', copyId, 'create', user, null, baseSnapshot('status', copyId));
    }
  });

  function controller(code) {
    const normalized = clean(code).replace(/^controller:/, '');
    const exact = one('SELECT * FROM controllers WHERE project_id=? AND code=?', activeProjectId(), normalized);
    if (exact) return exact;
    const legacyMatches = all('SELECT * FROM controllers WHERE project_id=? AND leaf_code=? COLLATE NOCASE ORDER BY id', activeProjectId(), normalized);
    if (legacyMatches.length === 1) return legacyMatches[0];
    if (legacyMatches.length > 1) throw appError('Nazwa sterownika jest niejednoznaczna. Wybierz pełną ścieżkę w hierarchii.');
    throw appError('Nieznany sterownik');
  }

  function functionGroup(id) {
    const value = one(`SELECT fg.*,c.code controller FROM function_groups fg
      JOIN controllers c ON c.id=fg.controller_id WHERE fg.id=? AND fg.project_id=?`, asId(id), activeProjectId());
    if (!value) throw appError('Nieznana grupa funkcyjna', 404);
    return value;
  }

  function statusOwnColumns(groupId, subgroupId = null) {
    return all(`SELECT * FROM status_columns WHERE status_group_id=? AND active=1 AND
      ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?) ORDER BY sort_order,name,id`, asId(groupId), asId(subgroupId), asId(subgroupId));
  }

  function statusColumnLayout(groupId, subgroupId = null, visited = new Set()) {
    const group = one('SELECT * FROM status_groups WHERE id=? AND project_id=? AND active=1', asId(groupId), activeProjectId());
    if (!group) return { columns: [], own_columns: [], inherited: false, source: null };
    const subgroup = asId(subgroupId) ? one('SELECT * FROM status_subgroups WHERE id=? AND status_group_id=? AND active=1', asId(subgroupId), group.id) : null;
    const key = subgroup ? `subgroup:${subgroup.id}` : `group:${group.id}`;
    if (visited.has(key)) return { columns: [], own_columns: statusOwnColumns(group.id, subgroup?.id), inherited: false, source: null };
    const nextVisited = new Set(visited); nextVisited.add(key);
    const ownColumns = statusOwnColumns(group.id, subgroup?.id);
    const configured = subgroup || group;
    let sourceGroupId = asId(configured.inherit_from_group_id);
    let sourceSubgroupId = asId(configured.inherit_from_subgroup_id);
    if (sourceSubgroupId) {
      const sourceSubgroup = one(`SELECT ss.id,ss.status_group_id,ss.name,sg.name group_name FROM status_subgroups ss
        JOIN status_groups sg ON sg.id=ss.status_group_id WHERE ss.id=? AND sg.project_id=? AND ss.active=1 AND sg.active=1`, sourceSubgroupId, activeProjectId());
      if (sourceSubgroup) sourceGroupId = sourceSubgroup.status_group_id;
      else sourceSubgroupId = null;
    }
    if (!sourceSubgroupId && sourceGroupId && !one('SELECT 1 FROM status_groups WHERE id=? AND project_id=? AND active=1', sourceGroupId, activeProjectId())) sourceGroupId = null;
    const implicitParent = Boolean(subgroup && !sourceGroupId && !sourceSubgroupId && !ownColumns.length);
    if (implicitParent) sourceGroupId = group.id;
    if (!sourceGroupId && !sourceSubgroupId) return { columns: ownColumns, own_columns: ownColumns, inherited: false, source: null };
    const sourceLayout = statusColumnLayout(sourceGroupId, sourceSubgroupId, nextVisited);
    const sourceGroup = one('SELECT name FROM status_groups WHERE id=? AND project_id=?', sourceGroupId, activeProjectId());
    const sourceSubgroup = sourceSubgroupId ? one('SELECT name FROM status_subgroups WHERE id=?', sourceSubgroupId) : null;
    const source = { group_id: sourceGroupId, subgroup_id: sourceSubgroupId, label: [sourceGroup?.name, sourceSubgroup?.name].filter(Boolean).join(' → '), implicit: implicitParent };
    return { columns: sourceLayout.columns.map(column => ({ ...column, inherited: true })), own_columns: ownColumns, inherited: true, source };
  }

  const executionConditions = createStatusConditions({db,projectId:activeProjectId,error:appError,columnsFor:applicableStatusColumns,
    setDependencies:setEntityDependencies,syncDependencies:syncStatusDependencyState,setRequirements:setEntityRequirements,snapshot:baseSnapshot,audit:writeAudit,assertEditable:assertEntityEditable,isComplete:value=>dependencyComplete('status',value),log:logStatusConditions,valuesForColumn:column=>stateSets.values(column.state_set_id),refreshAggregate:refreshStatusCellAggregate});

  function logStatusConditions(event,user,details){
    const title=event==='configuration_saved'?'Zmiana konfiguracji zależności i zapotrzebowań':'Odrzucona operacja Statusu';
    db.prepare('INSERT INTO audit_log(project_id,entity_type,entity_id,action,user_id,changes_json,snapshot_json) VALUES(?,?,?,?,?,?,?)')
      .run(activeProjectId(),'status_config',Number(details.id)||0,'update',user?.id||null,JSON.stringify({status_conditions_event:{from:null,to:{event,...details}}}),JSON.stringify({title}));
  }
  function statusWrite(operation,user){
    return workRecordWrite(()=>{try{return operation();}catch(cause){cause.statusConditionActor=user;throw cause;}});
  }

  function statusStructureRows(includeDefaults = false) {
    const setNames = includeDefaults ? new Map(stateSets.list().map(set => [set.is_default ? null : set.id, set.name])) : null;
    const exportedColumn = column => includeDefaults ? { ...column, state_set_name: column.field_type === 'status' ? setNames.get(column.state_set_id || null) || 'Domyślny' : undefined } : column;
    const sets = new Map(all('SELECT status_group_id,status_subgroup_id,json_array_length(rows_json) count FROM status_default_sets WHERE project_id=?', activeProjectId()).map(row => [`${row.status_group_id}:${row.status_subgroup_id || 0}`, row.count]));
    return all('SELECT * FROM status_groups WHERE project_id=? AND active=1 ORDER BY sort_order,name,id', activeProjectId()).map(group => {
      const layout = statusColumnLayout(group.id);
      return {
        ...group, execution_conditions: includeDefaults ? executionConditions.portable('group',group.id) : executionConditions.get('group',group.id), default_point_count: sets.get(`${group.id}:0`) || 0, ...(includeDefaults ? { default_points: pointDefaults.portable(group.id, null) } : {}), columns: layout.columns.map(exportedColumn), own_columns: layout.own_columns, inheritance: layout.source,
        subgroups: all('SELECT * FROM status_subgroups WHERE status_group_id=? AND active=1 ORDER BY sort_order,name,id', group.id).map(subgroup => {
          const subgroupLayout = statusColumnLayout(group.id, subgroup.id);
          return { ...subgroup, execution_conditions: includeDefaults ? executionConditions.portable('subgroup',subgroup.id) : executionConditions.get('subgroup',subgroup.id), default_point_count: sets.get(`${group.id}:${subgroup.id}`) || 0, ...(includeDefaults ? { default_points: pointDefaults.portable(group.id, subgroup.id) } : {}), columns: subgroupLayout.columns.map(exportedColumn), own_columns: subgroupLayout.own_columns, inheritance: subgroupLayout.source };
        })
      };
    });
  }

  function importStatusLayout(input, inTransaction = false) {
    const boardId = boards.get(input?.board_id, true).id;
    if (!input || input.format !== 'plc-status-layout' || Number(input.version) !== 1 || !Array.isArray(input.groups)) throw appError('Nieprawidłowy plik układu tabel statusowych');
    if (!input.groups.length || input.groups.length > 100) throw appError('Plik musi zawierać od 1 do 100 grup statusowych');
    const normalizedColumns = (columns, scopeName) => {
      if (!Array.isArray(columns) || columns.length > 100) throw appError(`Nieprawidłowa lista kolumn: ${scopeName}`);
      const seen = new Set();
      return columns.map((column, index) => {
        const name = clean(column?.name);
        if (!name || name.length > 160) throw appError(`Kolumna ${index + 1} w „${scopeName}” nie ma poprawnej nazwy`);
        const key = name.toLocaleLowerCase('pl-PL');
        if (seen.has(key)) throw appError(`Powtórzona kolumna „${name}” w „${scopeName}”`);
        seen.add(key);
        const columnRole = clean(column.column_role) === 'basic' ? 'basic' : 'subpoint';
        const fieldType = columnRole === 'basic' ? 'text' : clean(column.field_type) === 'text' ? 'text' : 'status';
        return { name, state_set_name: column.state_set_name, description: clean(column.description).slice(0, 2000), column_role: columnRole, field_type: fieldType, include_in_progress: columnRole === 'subpoint' && fieldType === 'status' && Number(column.include_in_progress) ? 1 : 0 };
      });
    };
    const groupNames = new Set();
    const groups = input.groups.map((group, groupIndex) => {
      const name = clean(group?.name);
      if (!name || name.length > 160) throw appError(`Grupa ${groupIndex + 1} nie ma poprawnej nazwy`);
      const key = name.toLocaleLowerCase('pl-PL');
      if (groupNames.has(key)) throw appError(`Powtórzona grupa „${name}”`);
      groupNames.add(key);
      const subgroupNames = new Set();
      const subgroups = (Array.isArray(group.subgroups) ? group.subgroups : []).map((subgroup, subgroupIndex) => {
        const subgroupName = clean(subgroup?.name);
        if (!subgroupName || subgroupName.length > 160) throw appError(`Podgrupa ${subgroupIndex + 1} w „${name}” nie ma poprawnej nazwy`);
        const subgroupKey = subgroupName.toLocaleLowerCase('pl-PL');
        if (subgroupNames.has(subgroupKey)) throw appError(`Powtórzona podgrupa „${subgroupName}” w „${name}”`);
        subgroupNames.add(subgroupKey);
        if (subgroup.pivot_view !== undefined && ![0, 1, false, true].includes(subgroup.pivot_view)) throw appError('Nieprawidłowe ustawienie widoku Pivot');
        return { name: subgroupName, pivot_view: subgroup.pivot_view, description: clean(subgroup.description).slice(0, 2000), columns: normalizedColumns(subgroup.columns || [], `${name} → ${subgroupName}`), execution_conditions:subgroup.execution_conditions, default_points: subgroup.default_points };
      });
      if (subgroups.length > 100) throw appError(`Grupa „${name}” zawiera zbyt wiele podgrup`);
      if (group.pivot_view !== undefined && ![0, 1, false, true].includes(group.pivot_view)) throw appError('Nieprawidłowe ustawienie widoku Pivot');
      return { name, pivot_view: group.pivot_view, description: clean(group.description).slice(0, 2000), columns: normalizedColumns(group.columns || [], name), subgroups, execution_conditions:group.execution_conditions, default_points: group.default_points };
    });
    let importedColumns = 0; let importedSubgroups = 0; let importedSets = new Map();
    const projectId = activeProjectId();
    const applyColumns = (groupId, subgroupId, columns) => {
      const scopeCondition = 'status_group_id=? AND ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)';
      db.prepare(`UPDATE status_columns SET sort_order=sort_order+? WHERE ${scopeCondition}`).run(columns.length + 1, groupId, subgroupId, subgroupId);
      for (const [index, column] of columns.entries()) {
        const existing = one(`SELECT * FROM status_columns WHERE ${scopeCondition} AND name=? COLLATE NOCASE`, groupId, subgroupId, subgroupId, column.name);
        let stateSetId = existing?.state_set_id || null;
        if (column.field_type !== 'status') stateSetId = null;
        else if (column.state_set_name !== undefined) {
          const set = stateSets.get(importedSets.get(column.state_set_name) || stateSets.list().find(set => set.name === column.state_set_name)?.id || (column.state_set_name === 'Domyślny' ? null : -1));
          stateSetId = set.is_default ? null : set.id;
        }
        let columnId;
        if (existing) {
          columnId = existing.id;
          db.prepare(`UPDATE status_columns SET name=?,description=?,column_role=?,field_type=?,include_in_progress=?,state_set_id=?,sort_order=?,active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(column.name, column.description, column.column_role, column.field_type, column.include_in_progress, stateSetId, index, columnId);
        } else columnId = insertRecord('status_columns', { status_group_id: groupId, status_subgroup_id: subgroupId, name: column.name, description: column.description, column_role: column.column_role, field_type: column.field_type, include_in_progress: column.include_in_progress, state_set_id: stateSetId, sort_order: index, active: 1 });
        const items = all(`SELECT id,status FROM status_items WHERE project_id=? AND status_group_id=? AND ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, projectId, groupId, subgroupId, subgroupId);
        if (!existing) {
          const insertCell = db.prepare('INSERT OR IGNORE INTO status_cell_values(status_item_id,column_id,value) VALUES(?,?,?)');
          const allowed = column.field_type === 'status' ? stateSets.values(stateSetId) : null;
          items.forEach(item => insertCell.run(item.id, columnId, allowed ? (allowed.has(item.status) ? item.status : 'Never checked') : ''));
        }
        importedColumns += 1;
      }
      const items = all(`SELECT id,status FROM status_items WHERE project_id=? AND status_group_id=? AND ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, projectId, groupId, subgroupId, subgroupId);
      for (const item of items) {
        ensureStatusCells(item.id, groupId, subgroupId, item.status);
        syncStatusIdentity(item.id);
        db.prepare('UPDATE status_items SET status=? WHERE id=? AND project_id=?').run(aggregateMatrixStatus(item.id, item.status), item.id, projectId);
      }
    };
    if (!inTransaction) db.exec('BEGIN IMMEDIATE');
    try {
      importedSets = stateSets.importPortable(input.state_sets);
      db.prepare('UPDATE status_groups SET sort_order=sort_order+? WHERE project_id=? AND board_id=?').run(groups.length + 1, projectId, boardId);
      for (const [groupIndex, group] of groups.entries()) {
        let storedGroup = one('SELECT * FROM status_groups WHERE project_id=? AND board_id=? AND name=? COLLATE NOCASE', projectId, boardId, group.name);
        let groupId;
        if (storedGroup) {
          groupId = storedGroup.id;
          db.prepare('UPDATE status_groups SET name=?,description=?,pivot_view=?,sort_order=?,active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(group.name, group.description, Number(group.pivot_view ?? storedGroup.pivot_view), groupIndex, groupId);
        } else groupId = insertRecord('status_groups', { project_id: projectId, board_id: boardId, name: group.name, description: group.description, pivot_view: Number(group.pivot_view || 0), sort_order: groupIndex, active: 1 });
        applyColumns(groupId, null, group.columns);
        executionConditions.importRules('group',groupId,group.execution_conditions,null);
        if (group.default_points !== undefined) pointDefaults.importPortable(groupId, null, group.default_points);
        db.prepare('UPDATE status_subgroups SET sort_order=sort_order+? WHERE status_group_id=?').run(group.subgroups.length + 1, groupId);
        for (const [subgroupIndex, subgroup] of group.subgroups.entries()) {
          const storedSubgroup = one('SELECT * FROM status_subgroups WHERE status_group_id=? AND name=? COLLATE NOCASE', groupId, subgroup.name);
          let subgroupId;
          if (storedSubgroup) {
            subgroupId = storedSubgroup.id;
            db.prepare('UPDATE status_subgroups SET name=?,description=?,pivot_view=?,sort_order=?,active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(subgroup.name, subgroup.description, Number(subgroup.pivot_view ?? storedSubgroup.pivot_view), subgroupIndex, subgroupId);
          } else subgroupId = insertRecord('status_subgroups', { status_group_id: groupId, name: subgroup.name, description: subgroup.description, pivot_view: Number(subgroup.pivot_view || 0), sort_order: subgroupIndex, active: 1 });
          importedSubgroups += 1;
          applyColumns(groupId, subgroupId, subgroup.columns);
          executionConditions.importRules('subgroup',subgroupId,subgroup.execution_conditions,null);
          if (subgroup.default_points !== undefined) pointDefaults.importPortable(groupId, subgroupId, subgroup.default_points);
        }
      }
      if (!inTransaction) db.exec('COMMIT');
    } catch (error) { if (!inTransaction) db.exec('ROLLBACK'); throw error; }
    return { groups: groups.length, subgroups: importedSubgroups, columns: importedColumns, status_groups: statusStructureRows() };
  }

  function statusMatrixScope(groupId, subgroupId = null) {
    const group = one('SELECT * FROM status_groups WHERE id=? AND project_id=? AND active=1', asId(groupId), activeProjectId());
    if (!group) throw appError('Nie znaleziono grupy statusu', 404);
    boards.get(group.board_id, true);
    let subgroup = null;
    if (asId(subgroupId)) {
      subgroup = one('SELECT * FROM status_subgroups WHERE id=? AND status_group_id=? AND active=1', asId(subgroupId), group.id);
      if (!subgroup) throw appError('Podgrupa nie należy do wybranej grupy statusu');
    }
    return { group, subgroup };
  }

  function parseStatusInheritance(value, targetGroupId, targetSubgroupId = null) {
    const normalized = clean(value);
    const targetBoard = one('SELECT board_id FROM status_groups WHERE id=? AND project_id=?', targetGroupId, activeProjectId())?.board_id;
    if (!normalized || normalized === 'own' || normalized === 'parent') return { inherit_from_group_id: null, inherit_from_subgroup_id: null };
    if (normalized.startsWith('group:')) {
      const sourceGroupId = asId(normalized.slice(6));
      if (!sourceGroupId || sourceGroupId === Number(targetGroupId) && !targetSubgroupId) throw appError('Układ nie może dziedziczyć sam po sobie');
      if (!one('SELECT 1 FROM status_groups WHERE id=? AND project_id=? AND active=1', sourceGroupId, activeProjectId())) throw appError('Nie znaleziono źródłowej grupy statusu');
      if (one('SELECT board_id FROM status_groups WHERE id=?', sourceGroupId)?.board_id !== targetBoard) throw appError('Dziedziczenie musi pozostać wewnątrz jednej tablicy');
      return { inherit_from_group_id: sourceGroupId, inherit_from_subgroup_id: null };
    }
    if (normalized.startsWith('subgroup:')) {
      const sourceSubgroupId = asId(normalized.slice(9));
      const source = one(`SELECT ss.id,ss.status_group_id FROM status_subgroups ss JOIN status_groups sg ON sg.id=ss.status_group_id
        WHERE ss.id=? AND ss.active=1 AND sg.active=1 AND sg.project_id=?`, sourceSubgroupId, activeProjectId());
      if (!source || source.id === Number(targetSubgroupId)) throw appError('Układ nie może dziedziczyć sam po sobie');
      if (one('SELECT board_id FROM status_groups WHERE id=?', source.status_group_id)?.board_id !== targetBoard) throw appError('Dziedziczenie musi pozostać wewnątrz jednej tablicy');
      return { inherit_from_group_id: null, inherit_from_subgroup_id: source.id };
    }
    throw appError('Nieprawidłowe źródło dziedziczenia układu');
  }

  function assertStatusInheritanceAcyclic(targetKey, override) {
    const sourceKey = key => {
      const [kind, rawId] = String(key).split(':'); const id = Number(rawId);
      if (key === targetKey) {
        if (override.inherit_from_subgroup_id) return `subgroup:${override.inherit_from_subgroup_id}`;
        if (override.inherit_from_group_id) return `group:${override.inherit_from_group_id}`;
      }
      if (kind === 'group') {
        const group = one('SELECT inherit_from_group_id,inherit_from_subgroup_id FROM status_groups WHERE id=? AND project_id=?', id, activeProjectId());
        if (!group) return null;
        return group.inherit_from_subgroup_id ? `subgroup:${group.inherit_from_subgroup_id}` : group.inherit_from_group_id ? `group:${group.inherit_from_group_id}` : null;
      }
      const subgroup = one('SELECT status_group_id,inherit_from_group_id,inherit_from_subgroup_id FROM status_subgroups WHERE id=?', id);
      if (!subgroup) return null;
      if (subgroup.inherit_from_subgroup_id) return `subgroup:${subgroup.inherit_from_subgroup_id}`;
      if (subgroup.inherit_from_group_id) return `group:${subgroup.inherit_from_group_id}`;
      return statusOwnColumns(subgroup.status_group_id, subgroup.id).length ? null : `group:${subgroup.status_group_id}`;
    };
    const visited = new Set([targetKey]);
    for (let key = sourceKey(targetKey); key; key = sourceKey(key)) {
      if (visited.has(key)) throw appError('Dziedziczenie układu tworzy zamknięty cykl');
      visited.add(key);
    }
  }

  function applicableStatusColumns(groupId, subgroupId = null) {
    if (!asId(groupId)) return [];
    return statusColumnLayout(groupId, subgroupId).columns;
  }

  function statusCellSnapshot(statusId){
    const cells=all('SELECT column_id,value,dependency_blocked,dependency_previous_value FROM status_cell_values WHERE status_item_id=? ORDER BY column_id',statusId);
    return {matrix_values:Object.fromEntries(cells.map(cell=>[cell.column_id,cell.value])),automatic_cell_blocks:Object.fromEntries(cells.filter(cell=>cell.dependency_blocked).map(cell=>[cell.column_id,{previous_value:cell.dependency_previous_value}]))};
  }
  function statusCellValues(statusId) { return statusCellSnapshot(statusId).matrix_values; }
  function refreshStatusCellAggregate(id,user){
    const row=one('SELECT * FROM status_items WHERE id=? AND project_id=?',id,activeProjectId());if(!row)return;
    const cells=statusCellSnapshot(id),columns=applicableStatusColumns(row.status_group_id,row.status_subgroup_id).filter(column=>column.field_type==='status');
    const fallback=aggregateWorkflowValues(columns.map(column=>cells.matrix_values[column.id]??row.status),row.status);
    let next=Object.keys(cells.automatic_cell_blocks).length?'Blocked':aggregateMatrixStatus(id,fallback);
    if(!Number(row.dependency_override)&&unresolvedDependencies(dependencyRefs('status',id)).length)next='Blocked';
    db.prepare("UPDATE status_items SET status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_by=? WHERE id=? AND project_id=?").run(next,user?.id||null,id,activeProjectId());
  }

  function syncStatusIdentity(statusId) {
    const row = one('SELECT id,status_group_id,status_subgroup_id,test_id,function_detail FROM status_items WHERE id=? AND project_id=?', asId(statusId), activeProjectId());
    if (!row) return;
    const values = statusCellValues(row.id);
    const basicValues = applicableStatusColumns(row.status_group_id, row.status_subgroup_id)
      .filter(column => column.column_role === 'basic').map(column => clean(values[column.id])).filter(Boolean);
    if (!basicValues.length) return;
    db.prepare('UPDATE status_items SET function_detail=? WHERE id=? AND project_id=?').run(basicValues.join(' · ').slice(0, 4000), row.id, activeProjectId());
  }

  function ensureStatusCells(statusId, groupId, subgroupId, defaultStatus, userId = null) {
    const columns = applicableStatusColumns(groupId, subgroupId);
    if (!columns.length) return;
    if(defaultStatus==='Blocked'&&one('SELECT 1 FROM status_cell_values WHERE status_item_id=? AND dependency_blocked=1 LIMIT 1',statusId))defaultStatus='Never checked';
    // Preserve values retained by the template rollback, including hidden columns.
    const insert = db.prepare('INSERT OR IGNORE INTO status_cell_values(status_item_id,column_id,value,updated_by) VALUES(?,?,?,?)');
    for (const column of columns) insert.run(statusId, column.id, column.field_type === 'status' ? (stateSets.values(column.state_set_id).has(defaultStatus) ? defaultStatus : 'Never checked') : '', userId);
  }

  function refreshAllStatusCells(userId = null, boardId) {
    const items = all('SELECT id,status,status_group_id,status_subgroup_id FROM status_items WHERE project_id=? AND board_id=? AND status_group_id IS NOT NULL', activeProjectId(), boardId);
    for (const item of items) {
      const before=baseSnapshot('status',item.id);
      ensureStatusCells(item.id, item.status_group_id, item.status_subgroup_id, item.status, userId);
      const automaticChange=executionConditions.synchronizeCells(item,userId?{id:userId}:null);
      const nextStatus = Object.keys(statusCellSnapshot(item.id).automatic_cell_blocks).length?'Blocked':aggregateMatrixStatus(item.id,one('SELECT status FROM status_items WHERE id=?',item.id)?.status||item.status);
      if (nextStatus !== item.status) db.prepare("UPDATE status_items SET status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?").run(nextStatus, item.id);
      syncStatusIdentity(item.id);
      if(automaticChange)writeAudit('status',item.id,'update',userId?{id:userId}:null,before,baseSnapshot('status',item.id));
    }
  }

  function aggregateWorkflowValues(input, fallback = 'Ready to test') {
    const values = input.map(normalizeStatusWorkflow);
    if (!values.length) return fallback;
    const doneValues = new Set(statusWorkflowRows().filter(item => item.counts_as_done).map(item => item.value));
    if (values.every(value => doneValues.has(value))) return values.every(value => value === 'N/A') ? 'N/A' : 'Done';
    if (values.includes('Blocked')) return 'Blocked';
    if (values.includes('NOK / Retest required')) return 'NOK / Retest required';
    if (values.includes('In progress')) return 'In progress';
    if (values.includes('Ready to test')) return 'Ready to test';
    if (values.includes('Never checked')) return 'Never checked';
    return values[0] || fallback;
  }

  function statusWorkflowRows() {
    ensureStatusWorkflowStates(db, activeProjectId());
    return all('SELECT * FROM status_workflow_states WHERE project_id=? ORDER BY sort_order,id', activeProjectId());
  }

  function statusWorkflowValueSet({ includedOnly = false } = {}) {
    return new Set(statusWorkflowRows().filter(item => !includedOnly || Number(item.included)).map(item => item.value));
  }

  function aggregateMatrixStatus(statusId, fallback = 'Ready to test') {
    const item = one('SELECT status_group_id,status_subgroup_id FROM status_items WHERE id=? AND project_id=?', statusId, activeProjectId());
    if (!item) return fallback;
    const cells = statusCellValues(statusId);
    const values = applicableStatusColumns(item.status_group_id, item.status_subgroup_id)
      .filter(column => column.field_type === 'status' && Number(column.include_in_progress))
      .map(column => cells[column.id] ?? fallback);
    return aggregateWorkflowValues(values, fallback);
  }

  function userName(userId) {
    return userId ? one('SELECT display_name FROM users WHERE id=?', userId)?.display_name || '' : '';
  }

  function hierarchyData(projectId = activeProjectId()) {
    const rawGroups = all('SELECT * FROM controller_groups WHERE project_id=? AND active=1 ORDER BY sort_order,name,id', projectId);
    const byParent = new Map();
    for (const group of rawGroups) {
      const parent = Number(group.parent_id || 0);
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(group);
    }
    const groups = [];
    const walk = (parentId, path, rootId) => {
      for (const source of byParent.get(Number(parentId || 0)) || []) {
        const pathNames = [...path, source.name];
        const item = {
          ...source,
          depth: pathNames.length,
          root_group_id: rootId || source.id,
          path_names: pathNames,
          path_label: pathNames.join(' / '),
          display_name: pathNames.join(' / ')
        };
        groups.push(item);
        walk(source.id, pathNames, rootId || source.id);
      }
    };
    walk(null, [], null);
    const groupMap = new Map(groups.map(group => [group.id, group]));
    const controllers = all('SELECT * FROM controllers WHERE project_id=? ORDER BY sort_order,code,id', projectId).map(source => {
      const group = groupMap.get(Number(source.group_id));
      const leafCode = source.leaf_code || source.code;
      const hierarchyPath = [...(group?.path_names || []), leafCode];
      return {
        ...source, leaf_code: leafCode,
        group_name: group?.name || '',
        group_parent_id: group?.parent_id || null,
        group_depth: group?.depth || 0,
        root_group_id: group?.root_group_id || null,
        group_path: group?.path_names || [],
        group_path_label: group?.path_label || '',
        hierarchy_path: hierarchyPath,
        hierarchy_label: hierarchyPath.join(' / '),
        display_name: group ? `${group.name} ${leafCode}` : leafCode
      };
    });
    return { groups, controllers, groupMap };
  }

  function attachControllerMeta(row, hierarchy = hierarchyData()) {
    const item = hierarchy.controllers.find(controller => controller.id === Number(row.controller_id));
    const group = row.controller_group_id ? hierarchy.groupMap.get(Number(row.controller_group_id)) : null;
    if (group) return {
      ...row,
      scope_is_group: true,
      scope_label: group.path_label,
      scope_path: group.path_label,
      controller_label: group.path_label,
      controller_path: group.path_label,
      root_group_id: group.root_group_id
    };
    return item ? {
      ...row,
      scope_is_group: false,
      scope_label: item.display_name,
      scope_path: item.hierarchy_label,
      controller_label: item.display_name,
      controller_path: item.hierarchy_label,
      root_group_id: item.root_group_id
    } : row;
  }

  function groupDescendantIds(groupId) {
    const hierarchy = hierarchyData();
    const selected = hierarchy.groups.find(group => group.id === Number(groupId));
    if (!selected) return [];
    return hierarchy.groups.filter(group => group.path_names.slice(0, selected.path_names.length).join('\u0000') === selected.path_names.join('\u0000')).map(group => group.id);
  }

  function hasHierarchyOverlap(groupIds, projectId = activeProjectId()) {
    const hierarchy = hierarchyData(projectId);
    const selected = hierarchy.groups.filter(group => groupIds.includes(group.id));
    return selected.some((left, index) => selected.some((right, otherIndex) => index !== otherIndex
      && right.path_names.length > left.path_names.length
      && right.path_names.slice(0, left.path_names.length).join('\u0000') === left.path_names.join('\u0000')));
  }

  function nextProjectIdentifier(entityType, prefix, table, column) {
    db.prepare('INSERT OR IGNORE INTO project_sequences(project_id,entity_type,next_value) VALUES(?,?,1)').run(activeProjectId(), entityType);
    let value = one('SELECT next_value FROM project_sequences WHERE project_id=? AND entity_type=?', activeProjectId(), entityType).next_value;
    const projectCode = one('SELECT code FROM projects WHERE id=?', activeProjectId())?.code || 'PRJ';
    let candidate = `${projectCode}-${prefix}-${String(value).padStart(4, '0')}`;
    while (one(`SELECT 1 FROM ${table} WHERE project_id=? AND ${column}=?`, activeProjectId(), candidate)) {
      value += 1;
      candidate = `${projectCode}-${prefix}-${String(value).padStart(4, '0')}`;
    }
    db.prepare('UPDATE project_sequences SET next_value=? WHERE project_id=? AND entity_type=?').run(value + 1, activeProjectId(), entityType);
    return candidate;
  }

  function controllersForScope(code) {
    const projectId = activeProjectId();
    if (!code || code === 'all') return all('SELECT * FROM controllers WHERE project_id=? ORDER BY sort_order,code', projectId);
    if (String(code).startsWith('group:')) {
      const groupId = asId(String(code).slice(6));
      const group = one('SELECT id FROM controller_groups WHERE id=? AND project_id=?', groupId, projectId);
      if (!group) throw appError('Nieznana grupa sterowników');
      return all(`WITH RECURSIVE descendants(id) AS (
        SELECT id FROM controller_groups WHERE id=? AND project_id=?
        UNION ALL SELECT cg.id FROM controller_groups cg JOIN descendants d ON cg.parent_id=d.id
      ) SELECT c.* FROM controllers c WHERE c.project_id=? AND c.group_id IN (SELECT id FROM descendants)
      ORDER BY c.sort_order,c.code`, groupId, projectId, projectId);
    }
    return [controller(code)];
  }

  function insertRecord(table, values) {
    const keys = Object.keys(values);
    const result = db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map(key => values[key]));
    return Number(result.lastInsertRowid);
  }

  function updateRecord(table, id, values, allowedFields) {
    const fields = allowedFields.filter(field => Object.hasOwn(values, field));
    if (!fields.length) return;
    const parameters = fields.map(field => values[field] === '' && (field.endsWith('_date') || field.endsWith('_id')) ? null : values[field]);
    const result = db.prepare(`UPDATE ${table} SET ${fields.map(field => `${field}=?`).join(',')},updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?`).run(...parameters, id, activeProjectId());
    if (!result.changes) throw appError('Nie znaleziono rekordu', 404);
  }

  function assertFresh(type, id, expectedUpdatedAt) {
    if (!id || !expectedUpdatedAt) return;
    const table = TABLES[type];
    const current = table ? one(`SELECT updated_at FROM ${table} WHERE id=? AND project_id=?`, id, activeProjectId()) : null;
    if (!current) throw appError('Nie znaleziono rekordu', 404);
    if (String(current.updated_at) !== String(expectedUpdatedAt)) {
      throw appError('Ten element został w międzyczasie zmieniony przez inną osobę. Otwórz go ponownie i połącz swoje zmiany z najnowszą wersją.', 409);
    }
  }

  function baseSnapshot(type, id) {
    const table = TABLES[type];
    const row = table ? one(`SELECT * FROM ${table} WHERE id=? AND project_id=?`, id, activeProjectId()) : null;
    if (!row) return null;
    if (type === 'task') {
      row.checklist = all('SELECT text,done,weight,owner_user_id,sort_order FROM task_checklist WHERE task_id=? ORDER BY sort_order,id', id);
      row.scope_checklist = all('SELECT controller_id,done,sort_order FROM task_scope_checklist WHERE task_id=? ORDER BY sort_order,controller_id', id);
      row.direct_assignee_user_ids = all('SELECT user_id FROM task_assignees WHERE project_id=? AND task_id=? AND assigned_directly=1 ORDER BY user_id', activeProjectId(), id).map(item => item.user_id);
      row.dependency_task_ids = all('SELECT prerequisite_task_id FROM task_dependencies WHERE project_id=? AND task_id=? ORDER BY prerequisite_task_id', activeProjectId(), id).map(item => item.prerequisite_task_id);
    }
    if (type === 'status') {
      row.responsible_user_ids = all('SELECT user_id FROM status_assignees WHERE project_id=? AND status_id=? ORDER BY user_id', activeProjectId(), id).map(item => item.user_id);
      Object.assign(row,statusCellSnapshot(id));
      row.execution_conditions = executionConditions.view(row);
      row.column_requirements=executionConditions.columnRequirements(row);
    }
    if (['status', 'task', 'point'].includes(type)) {
      row.requirement_ids = all('SELECT requirement_id FROM entity_requirements WHERE project_id=? AND entity_type=? AND entity_id=? AND status_column_id=0 ORDER BY requirement_id', activeProjectId(), type, id).map(item => item.requirement_id);
      row.dependency_refs = all(`SELECT prerequisite_type entity_type,prerequisite_id entity_id FROM entity_dependencies
        WHERE project_id=? AND dependent_type=? AND dependent_id=? ORDER BY prerequisite_type,prerequisite_id`, activeProjectId(), type, id);
    }
    row.mentioned_user_ids = all('SELECT user_id FROM entity_mentions WHERE project_id=? AND entity_type=? AND entity_id=? ORDER BY user_id', activeProjectId(), type, id).map(item => item.user_id);
    if (type === 'goal') row.links = all('SELECT entity_type,entity_id FROM goal_links WHERE project_id=? AND goal_id=? ORDER BY entity_type,entity_id', activeProjectId(), id);
    if (['status', 'task', 'point', 'note'].includes(type)) row.links = entityLinkRows(type, id);
    if (type === 'note') row.sections = noteSectionRows(id);
    return row;
  }

  function changesBetween(before, after) {
    if (!before) return { created: { from: null, to: true } };
    const changes = {};
    const keys = new Set([...Object.keys(before), ...Object.keys(after || {})]);
    for (const key of keys) {
      if (AUDIT_IGNORED.has(key)) continue;
      const left = before[key] ?? null;
      const right = after?.[key] ?? null;
      if (JSON.stringify(left) !== JSON.stringify(right)) changes[key] = { from: left, to: right };
    }
    return changes;
  }

  function writeAudit(type, id, action, user, before, after) {
    const changes = changesBetween(before, after);
    if (action === 'update' && !Object.keys(changes).length) return false;
    db.prepare('INSERT INTO audit_log(project_id,entity_type,entity_id,action,user_id,changes_json,snapshot_json) VALUES(?,?,?,?,?,?,?)').run(
      activeProjectId(), type, id, action, user?.id || null, JSON.stringify(changes), JSON.stringify(after || before || {})
    );
    if (action === 'update') notifyEntityWatchers(type, id, user, changes);
    return true;
  }

  function writeAuditChanges(type, id, user, changes, snapshot = null) {
    if (!changes || !Object.keys(changes).length) return false;
    db.prepare('INSERT INTO audit_log(project_id,entity_type,entity_id,action,user_id,changes_json,snapshot_json) VALUES(?,?,?,?,?,?,?)').run(
      activeProjectId(), type, id, 'update', user?.id || null, JSON.stringify(changes), JSON.stringify(snapshot || baseSnapshot(type, id) || {})
    );
    notifyEntityWatchers(type, id, user, changes);
    return true;
  }

  function setMentions(type, id, userIds) {
    db.prepare('DELETE FROM entity_mentions WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    const insert = db.prepare('INSERT OR IGNORE INTO entity_mentions(project_id,entity_type,entity_id,user_id) VALUES(?,?,?,?)');
    for (const userId of Array.isArray(userIds) ? userIds : []) if (asId(userId)) insert.run(activeProjectId(), type, id, asId(userId));
  }

  function mentionIds(type, id) {
    return all('SELECT user_id FROM entity_mentions WHERE project_id=? AND entity_type=? AND entity_id=? ORDER BY user_id', activeProjectId(), type, id).map(row => row.user_id);
  }

  function commentRows(type, id) {
    return all(`SELECT ec.*,u.display_name user_name FROM entity_comments ec
      JOIN users u ON u.id=ec.user_id WHERE ec.project_id=? AND ec.entity_type=? AND ec.entity_id=?
      ORDER BY ec.created_at,ec.id`, activeProjectId(), type, id).map(row => ({
        ...row,
        mentions: all(`SELECT u.id,u.username,u.display_name FROM comment_mentions cm JOIN users u ON u.id=cm.user_id
          WHERE cm.comment_id=? ORDER BY u.display_name`, row.id)
      }));
  }

  function requirementRows(type, id) {
    return all(`SELECT cr.id,cr.name,cr.description,er.status_column_id,sc.name status_column_name FROM entity_requirements er
      JOIN completion_requirements cr ON cr.id=er.requirement_id LEFT JOIN status_columns sc ON sc.id=er.status_column_id
      WHERE er.project_id=? AND er.entity_type=? AND er.entity_id=? AND cr.active=1
      ORDER BY cr.sort_order,cr.name`, activeProjectId(), type, id);
  }

  function setEntityRequirements(type, id, requested) {
    if (!['status', 'task', 'point'].includes(type)) return [];
    const ids = [...new Set((Array.isArray(requested) ? requested : []).map(asId).filter(Boolean))];
    for (const requirementId of ids) if (!one('SELECT 1 FROM completion_requirements WHERE id=? AND project_id=? AND active=1', requirementId, activeProjectId())) throw appError('Wybrane zapotrzebowanie nie należy do projektu');
    db.prepare('DELETE FROM entity_requirements WHERE project_id=? AND entity_type=? AND entity_id=? AND status_column_id=0').run(activeProjectId(), type, id);
    const insert = db.prepare('INSERT INTO entity_requirements(project_id,entity_type,entity_id,requirement_id) VALUES(?,?,?,?)');
    ids.forEach(requirementId => insert.run(activeProjectId(), type, id, requirementId));
    return ids;
  }

  function createNotification(userId, kind, entityType, entityId, title, message = '') {
    const recipientId = asId(userId);
    if (!recipientId) return null;
    if (!one('SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1', activeProjectId(), recipientId)) return null;
    if (['status', 'task', 'point', 'goal'].includes(entityType) && !['mention', 'assignment'].includes(kind)) {
      const preference = one(`SELECT mode FROM entity_notification_preferences
        WHERE project_id=? AND user_id=? AND entity_type=? AND entity_id=?`, activeProjectId(), recipientId, entityType, asId(entityId));
      if (preference?.mode === 'muted') return null;
    }
    const aggregate = ['comment', 'automation', 'watch'].includes(kind) && ['status', 'task', 'point', 'goal'].includes(entityType)
      ? one(`SELECT id,event_count FROM notifications WHERE project_id=? AND user_id=? AND entity_type=? AND entity_id=?
          AND kind IN ('comment','automation','watch') AND read_at IS NULL ORDER BY updated_at DESC,id DESC LIMIT 1`, activeProjectId(), recipientId, entityType, asId(entityId))
      : null;
    if (aggregate) {
      db.prepare(`UPDATE notifications SET kind=?,title=?,message=?,event_count=event_count+1,snoozed_until=NULL,
        updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(kind, clean(title), clean(message), aggregate.id);
      return aggregate.id;
    }
    const result = db.prepare(`INSERT INTO notifications(project_id,user_id,kind,entity_type,entity_id,title,message)
      VALUES(?,?,?,?,?,?,?)`).run(activeProjectId(), recipientId, kind, entityType, asId(entityId), clean(title), clean(message));
    return Number(result.lastInsertRowid);
  }

  function notifyEntityWatchers(type, id, currentUser, changes = {}) {
    if (!['status', 'task', 'point', 'goal'].includes(type) || !asId(id)) return;
    const changedLabels = Object.keys(changes).filter(key => !['updated_at', 'progress_updated_at', 'progress_updated_by'].includes(key));
    if (!changedLabels.length) return;
    const title = entityDisplayTitle(type, id);
    for (const watcher of all(`SELECT user_id FROM entity_notification_preferences
      WHERE project_id=? AND entity_type=? AND entity_id=? AND mode='watching'`, activeProjectId(), type, asId(id))) {
      if (Number(watcher.user_id) === Number(currentUser?.id)) continue;
      createNotification(watcher.user_id, 'watch', type, id, `Zmiana obserwowanego elementu: ${title}`,
        `${currentUser?.display_name || 'Użytkownik'} zmienił: ${changedLabels.slice(0, 5).join(', ')}${changedLabels.length > 5 ? '…' : ''}`);
    }
  }

  function notifyProjectMeeting(meetingId, title, message) {
    for (const member of all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1', activeProjectId())) {
      createNotification(member.user_id, 'meeting', 'meeting', meetingId, title, message);
    }
  }

  function entityDisplayTitle(type, id) {
    const row = one(`SELECT * FROM ${TABLES[type]} WHERE id=? AND project_id=?`, id, activeProjectId());
    if (!row) return 'Element projektu';
    return type === 'status' ? [one('SELECT name FROM status_boards WHERE id=?', row.board_id)?.name, row.function_detail].filter(Boolean).join(' · ') : row.title || 'Element projektu';
  }

  function notifyNewTaskAssignees(taskId, previousIds, nextIds, currentUser) {
    const previous = new Set((previousIds || []).map(Number));
    const title = entityDisplayTitle('task', taskId);
    for (const userId of new Set((nextIds || []).map(Number))) {
      if (!userId || userId === Number(currentUser?.id) || previous.has(userId)) continue;
      createNotification(userId, 'assignment', 'task', taskId, `Przypisano Ci zadanie: ${title}`, `${currentUser?.display_name || 'Użytkownik'} dodał Cię do osób odpowiedzialnych.`);
    }
  }

  function normalizedLinks(value) {
    return [...new Map((Array.isArray(value) ? value : []).map(link => [`${clean(link.entity_type)}:${asId(link.entity_id)}`, { entity_type: clean(link.entity_type), entity_id: asId(link.entity_id) }])).values()]
      .filter(link => TABLES[link.entity_type] && link.entity_id).sort((a, b) => `${a.entity_type}:${a.entity_id}`.localeCompare(`${b.entity_type}:${b.entity_id}`));
  }

  function ensureDuplicateChanged(type, sourceId, candidate) {
    if (!asId(sourceId)) return;
    const source = baseSnapshot(type, asId(sourceId));
    if (!source) throw appError('Nie znaleziono elementu źródłowego do duplikacji', 404);
    const fields = {
      status: ['controller_id', 'controller_group_id', 'function_group_id', 'function_group_element_id', 'function_group_subcategory_id', 'status_group_id', 'status_subgroup_id', 'station', 'function_detail', 'category', 'subcategory', 'criticality', 'status', 'checked_by', 'checked_on', 'current_note', 'evidence_link', 'responsible_user_ids', 'dependency_refs', 'requirement_ids', 'links'],
      task: ['controller_id', 'controller_group_id', 'title', 'description', 'station', 'function_group_id', 'function_group_element_id', 'other_object', 'priority', 'status', 'start_date', 'due_date', 'category', 'subcategory', 'info_link', 'direct_assignee_user_ids', 'checklist', 'scope_checklist', 'dependency_refs', 'requirement_ids', 'links'],
      point: ['controller_id', 'controller_group_id', 'title', 'description', 'impact', 'priority', 'owner_user_id', 'status', 'waiting_for', 'next_action', 'start_date', 'due_date', 'reminder_date', 'category', 'subcategory', 'info_link', 'dependency_refs', 'requirement_ids', 'links'],
      goal: ['controller_id', 'controller_group_id', 'title', 'description', 'status', 'priority', 'due_date', 'links']
    }[type] || [];
    const normalize = (field, value) => {
      if (field === 'links') return normalizedLinks(value);
      if (field === 'dependency_refs') return normalizedDependencyRefs(value).sort((a, b) => `${a.entity_type}:${a.entity_id}`.localeCompare(`${b.entity_type}:${b.entity_id}`));
      if (field === 'checklist') return (value || []).map((item, index) => ({ text: clean(item.text), done: item.done ? 1 : 0, weight: Number(item.weight || 1), owner_user_id: asId(item.owner_user_id), sort_order: index }));
      if (field === 'scope_checklist') return (value || []).map((item, index) => ({ controller_id: asId(item.controller_id), done: item.done ? 1 : 0, sort_order: index }));
      if (field.endsWith('_ids')) return [...new Set((value || []).map(Number).filter(Boolean))].sort((a, b) => a - b);
      return value ?? null;
    };
    const left = Object.fromEntries(fields.map(field => [field, normalize(field, source[field])]));
    const right = Object.fromEntries(fields.map(field => [field, normalize(field, candidate[field])]));
    if (JSON.stringify(left) === JSON.stringify(right)) throw appError('Duplikat musi różnić się od elementu źródłowego co najmniej jednym polem');
  }

  function canDeleteTask(task, user) {
    if (['system_admin', 'project_admin', 'moderator'].includes(user.role)) return true;
    if (user.role !== 'user' || task.created_by !== user.id) return false;
    return !one("SELECT 1 FROM audit_log WHERE project_id=? AND entity_type='task' AND entity_id=? AND action='update' AND user_id IS NOT NULL AND user_id!=? LIMIT 1", activeProjectId(), task.id, user.id);
  }

  function canDeletePoint(point, user) {
    if (['system_admin', 'project_admin', 'moderator'].includes(user.role)) return true;
    if (user.role !== 'user' || point.created_by !== user.id) return false;
    return !one("SELECT 1 FROM audit_log WHERE project_id=? AND entity_type='point' AND entity_id=? AND action='update' AND user_id IS NOT NULL AND user_id!=? LIMIT 1", activeProjectId(), point.id, user.id);
  }

  function notifyManagerDeletion(type, snapshot, currentUser) {
    if (currentUser?.role !== 'moderator') return;
    const names = { status: 'punkt statusu', task: 'zadanie', point: 'otwarty punkt', goal: 'kamień milowy' };
    const title = snapshot.function_detail || snapshot.title || `Element #${snapshot.id}`;
    const recipients = new Set(all("SELECT user_id FROM project_memberships WHERE project_id=? AND active=1 AND role='project_admin'", activeProjectId()).map(row => Number(row.user_id)));
    if (['task', 'point'].includes(type) && snapshot.created_by) recipients.add(Number(snapshot.created_by));
    recipients.delete(Number(currentUser.id));
    for (const userId of recipients) createNotification(userId, 'automation', type, snapshot.id, `Usunięto ${names[type]}: ${title}`, `${currentUser.display_name} (Manager projektu) usunął element. Informacja została wysłana zgodnie z regułami uprawnień.`);
  }

  function setEntityLinks(sourceType, sourceId, links, currentUser) {
    db.prepare(`DELETE FROM entity_links WHERE project_id=? AND
      ((source_type=? AND source_id=?) OR (target_type=? AND target_id=?))`).run(activeProjectId(), sourceType, sourceId, sourceType, sourceId);
    if (sourceType === 'goal') db.prepare('DELETE FROM goal_links WHERE project_id=? AND goal_id=?').run(activeProjectId(), sourceId);
    else if (['status', 'task', 'point'].includes(sourceType)) db.prepare('DELETE FROM goal_links WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), sourceType, sourceId);
    const insert = db.prepare(`INSERT OR IGNORE INTO entity_links(project_id,source_type,source_id,target_type,target_id,created_by)
      VALUES(?,?,?,?,?,?)`);
    const insertGoalLink = db.prepare('INSERT OR IGNORE INTO goal_links(project_id,goal_id,entity_type,entity_id) VALUES(?,?,?,?)');
    const seen = new Set();
    for (const link of Array.isArray(links) ? links : []) {
      if (!['status', 'task', 'point', 'note', 'goal'].includes(link.entity_type) || !asId(link.entity_id)) continue;
      if (link.entity_type === sourceType && asId(link.entity_id) === Number(sourceId)) continue;
      const table = TABLES[link.entity_type];
      if (!table || !one(`SELECT 1 FROM ${table} WHERE id=? AND project_id=?`, asId(link.entity_id), activeProjectId())) continue;
      const pair = canonicalLink(sourceType, sourceId, link.entity_type, asId(link.entity_id));
      const key = pair.join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      insert.run(activeProjectId(), pair[0], pair[1], pair[2], pair[3], currentUser?.id || null);
      if (sourceType === 'goal' && ['status', 'task', 'point'].includes(link.entity_type)) insertGoalLink.run(activeProjectId(), sourceId, link.entity_type, asId(link.entity_id));
      if (link.entity_type === 'goal' && ['status', 'task', 'point'].includes(sourceType)) insertGoalLink.run(activeProjectId(), asId(link.entity_id), sourceType, sourceId);
    }
  }

  function entityLinkRows(type, id) {
    const seen = new Set();
    return all(`SELECT source_type,source_id,target_type,target_id FROM entity_links
      WHERE project_id=? AND ((source_type=? AND source_id=?) OR (target_type=? AND target_id=?))
      ORDER BY id`, activeProjectId(), type, id, type, id).map(row => row.source_type === type && row.source_id === id
      ? { entity_type: row.target_type, entity_id: row.target_id }
      : { entity_type: row.source_type, entity_id: row.source_id }).filter(link => {
        const key = `${link.entity_type}:${link.entity_id}`;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
  }

  function linkedItemStatus(link) {
    if (link.entity_type === 'note') return null;
    const table = TABLES[link.entity_type];
    if (!table) return null;
    return one(`SELECT status FROM ${table} WHERE id=? AND project_id=?`, link.entity_id, activeProjectId())?.status || null;
  }

  const dependencyTypes = new Set(['status', 'task', 'point']);

  function auditRowsForEntity(type, id, limit = 1000) {
    return all(`SELECT al.user_id,al.changed_at,al.changes_json,u.display_name user_name
      FROM audit_log al LEFT JOIN users u ON u.id=al.user_id
      WHERE al.project_id=? AND al.entity_type=? AND al.entity_id=?
      ORDER BY al.changed_at DESC,al.id DESC LIMIT ?`, activeProjectId(), type, asId(id), limit);
  }

  function completionActor(type, id) {
    const completeValues = type === 'task' ? new Set(['Done']) : type === 'status' ? new Set(statusWorkflowRows().filter(item => Number(item.counts_as_done)).map(item => item.value)) : new Set(['Closed']);
    for (const audit of auditRowsForEntity(type, id)) {
      let changes = {};
      try { changes = JSON.parse(audit.changes_json || '{}'); } catch {}
      if (completeValues.has(changes.status?.to)) return { completed_by_name: audit.user_name || '', completed_at: audit.changed_at };
    }
    return { completed_by_name: '', completed_at: null };
  }

  function dependencyEntity(type, id) {
    let row;
    if (type === 'status') row = one(`SELECT s.id,(SELECT name FROM status_boards WHERE id=s.board_id)||' · '||s.function_detail title,s.status,s.criticality priority,NULL start_date,NULL due_date,
      c.code controller,c.id controller_id,responsible.display_name owner_name,creator.display_name created_by_name
      FROM status_items s JOIN controllers c ON c.id=s.controller_id
      LEFT JOIN users responsible ON responsible.id=s.responsible_user_id
      LEFT JOIN users creator ON creator.id=s.created_by
      WHERE s.id=? AND s.project_id=?`, id, activeProjectId());
    if (type === 'task') row = one(`SELECT t.id,t.title,t.status,t.priority,t.start_date,t.due_date,
      c.code controller,c.id controller_id,owner.display_name owner_name,creator.display_name created_by_name
      FROM tasks t JOIN controllers c ON c.id=t.controller_id LEFT JOIN users owner ON owner.id=t.owner_user_id
      LEFT JOIN users creator ON creator.id=t.created_by
      WHERE t.id=? AND t.project_id=?`, id, activeProjectId());
    if (type === 'point') row = one(`SELECT p.id,p.title,p.status,p.priority,p.start_date,p.due_date,
      c.code controller,c.id controller_id,owner.display_name owner_name,creator.display_name created_by_name
      FROM open_points p JOIN controllers c ON c.id=p.controller_id LEFT JOIN users owner ON owner.id=p.owner_user_id
      LEFT JOIN users creator ON creator.id=p.created_by
      WHERE p.id=? AND p.project_id=?`, id, activeProjectId());
    if (!row) return null;
    const complete = dependencyComplete(type, row.status);
    const completion = complete ? completionActor(type, row.id) : {};
    if (complete && !completion.completed_by_name) completion.completed_by_name = row.created_by_name || '';
    return { ...attachControllerMeta(row), entity_type: type, entity_id: Number(row.id), is_complete: complete, ...completion };
  }

  function dependencyComplete(type, status) {
    return type === 'task' ? status === 'Done' : type === 'status' ? statusWorkflowRows().some(item => item.value === status && Number(item.counts_as_done)) : type === 'point' ? status === 'Closed' : false;
  }

  function normalizedDependencyRefs(requested) {
    return [...new Map((Array.isArray(requested) ? requested : []).map(item => {
      const entityType = clean(item?.entity_type || item?.type);
      const entityId = asId(item?.entity_id || item?.id);
      return [`${entityType}:${entityId}`, { entity_type: entityType, entity_id: entityId }];
    })).values()].filter(item => dependencyTypes.has(item.entity_type) && item.entity_id);
  }

  function dependencyRefs(type, id, direction = 'prerequisites') {
    const prerequisite = direction === 'prerequisites';
    const rows = prerequisite
      ? all(`SELECT prerequisite_type entity_type,prerequisite_id entity_id FROM entity_dependencies
          WHERE project_id=? AND dependent_type=? AND dependent_id=?`, activeProjectId(), type, id)
      : all(`SELECT dependent_type entity_type,dependent_id entity_id FROM entity_dependencies
          WHERE project_id=? AND prerequisite_type=? AND prerequisite_id=?`, activeProjectId(), type, id);
    return rows.map(item => dependencyEntity(item.entity_type, item.entity_id)).filter(Boolean)
      .sort((left, right) => Number(Boolean(left.due_date)) - Number(Boolean(right.due_date)) || String(left.due_date || '').localeCompare(String(right.due_date || '')) || left.title.localeCompare(right.title, 'pl'));
  }

  function validateEntityDependencies(type, id, requested) {
    if (!dependencyTypes.has(type)) return [];
    const refs = normalizedDependencyRefs(requested);
    if (refs.some(item => item.entity_type === type && Number(item.entity_id) === Number(id))) throw appError('Element nie może zależeć od samego siebie');
    for (const ref of refs) {
      if (!dependencyEntity(ref.entity_type, ref.entity_id)) throw appError('Wybrany element zależny nie należy do projektu');
      const cycle = one(`WITH RECURSIVE chain(entity_type,entity_id) AS (
        SELECT prerequisite_type,prerequisite_id FROM entity_dependencies
          WHERE project_id=? AND dependent_type=? AND dependent_id=?
        UNION
        SELECT ed.prerequisite_type,ed.prerequisite_id FROM entity_dependencies ed
          JOIN chain c ON ed.dependent_type=c.entity_type AND ed.dependent_id=c.entity_id
          WHERE ed.project_id=?
      ) SELECT 1 found FROM chain WHERE entity_type=? AND entity_id=? LIMIT 1`,
      activeProjectId(), ref.entity_type, ref.entity_id, activeProjectId(), type, id);
      if (cycle) throw appError('Ta zależność utworzyłaby cykl w kolejce pracy');
    }
    return refs;
  }

  function setEntityDependencies(type, id, requested, currentUser, synchronize = true) {
    if (!dependencyTypes.has(type)) return [];
    const refs = validateEntityDependencies(type, id, requested);
    db.prepare('DELETE FROM entity_dependencies WHERE project_id=? AND dependent_type=? AND dependent_id=?').run(activeProjectId(), type, id);
    const insert = db.prepare(`INSERT INTO entity_dependencies(project_id,dependent_type,dependent_id,prerequisite_type,prerequisite_id,created_by)
      VALUES(?,?,?,?,?,?)`);
    refs.forEach(ref => insert.run(activeProjectId(), type, id, ref.entity_type, ref.entity_id, currentUser?.id || null));
    if (type === 'task') {
      db.prepare('DELETE FROM task_dependencies WHERE project_id=? AND task_id=?').run(activeProjectId(), id);
      const legacyInsert = db.prepare('INSERT INTO task_dependencies(project_id,task_id,prerequisite_task_id,created_by) VALUES(?,?,?,?)');
      refs.filter(ref => ref.entity_type === 'task').forEach(ref => legacyInsert.run(activeProjectId(), id, ref.entity_id, currentUser?.id || null));
    }
    if (type === 'status' && synchronize) syncStatusDependencyState(id, currentUser);
    return refs;
  }

  function unresolvedDependencies(requested) {
    return normalizedDependencyRefs(requested).map(ref => dependencyEntity(ref.entity_type, ref.entity_id)).filter(item => item && !item.is_complete);
  }

  function syncStatusDependencyState(id, currentUser, hadDependency = false, recordAudit = true) {
    const row = one('SELECT * FROM status_items WHERE id=? AND project_id=?', asId(id), activeProjectId());
    if (!row || dependencyComplete('status', row.status) || Number(row.dependency_override)) return false;
    const dependencies = dependencyRefs('status', row.id, 'prerequisites');
    const blockers = dependencies.filter(item => !item.is_complete);
    let nextStatus = row.status;
    if (blockers.length && row.status !== 'Blocked') nextStatus = 'Blocked';
    else if (!blockers.length && (dependencies.length || hadDependency) && row.status === 'Blocked') nextStatus = Object.keys(statusCellSnapshot(id).automatic_cell_blocks).length?'Blocked':'Ready to test';
    if (nextStatus === row.status) return false;
    const before = recordAudit ? baseSnapshot('status',row.id) : null;
    db.prepare("UPDATE status_items SET status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_by=? WHERE id=? AND project_id=?").run(nextStatus, currentUser?.id || null, row.id, activeProjectId());
    if(recordAudit)writeAudit('status',row.id,'update',currentUser,before,baseSnapshot('status',row.id));
    return true;
  }

  function refreshDependentStatusItems(sourceType, sourceId, currentUser) {
    const ids = all(`SELECT dependent_id FROM entity_dependencies
      WHERE project_id=? AND prerequisite_type=? AND prerequisite_id=? AND dependent_type='status'`, activeProjectId(), sourceType, asId(sourceId));
    ids.forEach(item => syncStatusDependencyState(item.dependent_id, currentUser));
  }

  function assertDependencyTransition(type, previousStatus, nextStatus, requested, allowStatusOverride = false) {
    if (previousStatus === nextStatus) return;
    const guarded = type === 'task' ? ['In progress', 'Done']
      : type === 'status' ? ['Ready to test', 'In progress', 'Done']
        : type === 'point' ? ['In progress', 'Closed'] : [];
    if (!guarded.includes(nextStatus)) return;
    const blockers = unresolvedDependencies(requested);
    if (type === 'status' && allowStatusOverride) return;
    if (blockers.length) throw appError(`Najpierw ukończ wymagane elementy (${blockers.map(item => item.title).join(', ')})`);
  }

  function dependencyState(type, row) {
    const dependencies = dependencyRefs(type, row.id, 'prerequisites');
    const dependents = dependencyRefs(type, row.id, 'dependents');
    const blockedBy = dependencies.filter(item => !item.is_complete);
    const complete = dependencyComplete(type, row.status);
    const manuallyBlocked = (type === 'status' && row.status === 'Blocked') || (type === 'point' && row.status === 'Waiting');
    const active = type === 'task' ? row.status === 'In progress'
      : type === 'status' ? ['In progress', 'NOK / Retest required'].includes(row.status)
        : row.status === 'In progress';
    return {
      dependencies,
      dependents,
      dependency_refs: dependencies.map(item => ({ entity_type: item.entity_type, entity_id: item.entity_id })),
      blocked_by_dependencies: blockedBy.length,
      blocking_dependencies: blockedBy,
      unblocks_count: dependents.filter(item => !item.is_complete).length,
      queue_state: complete ? 'completed' : ((blockedBy.length && !Number(row.dependency_override)) || manuallyBlocked) ? 'blocked' : active ? 'in_progress' : 'ready'
    };
  }

  function editLockState(type, id, currentUser) {
    const lock = one(`SELECT el.*,u.display_name locked_by_name FROM entity_edit_locks el
      JOIN users u ON u.id=el.locked_by WHERE el.project_id=? AND el.entity_type=? AND el.entity_id=?`, activeProjectId(), type, id);
    const canOverride = ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role);
    return {
      edit_locked: Boolean(lock),
      edit_lock: lock || null,
      can_override_edit_lock: canOverride,
      can_edit: !lock || canOverride
    };
  }

  function assertEntityEditable(type, id, currentUser) {
    if (!id || ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role)) return;
    const lock = one('SELECT reason FROM entity_edit_locks WHERE project_id=? AND entity_type=? AND entity_id=?', activeProjectId(), type, id);
    if (lock) throw appError(`Element jest zablokowany przed edycją. Powód: ${lock.reason}`, 423);
  }

  function setEntityEditLock(type, id, input, currentUser) {
    if (!['status', 'task', 'point', 'goal'].includes(type)) throw appError('Nieprawidłowy typ elementu');
    if (!one(`SELECT 1 FROM ${TABLES[type]} WHERE id=? AND project_id=?`, asId(id), activeProjectId())) throw appError('Nie znaleziono elementu', 404);
    const reason = clean(input.reason);
    if (!reason) throw appError('Podaj powód zablokowania elementu');
    db.prepare(`INSERT INTO entity_edit_locks(project_id,entity_type,entity_id,locked_by,reason)
      VALUES(?,?,?,?,?) ON CONFLICT(project_id,entity_type,entity_id) DO UPDATE SET
      locked_by=excluded.locked_by,reason=excluded.reason,locked_at=CURRENT_TIMESTAMP`).run(activeProjectId(), type, id, currentUser.id, reason);
    writeAudit(type, id, 'update', currentUser, { edit_lock: null }, { edit_lock: { reason, locked_by: currentUser.display_name } });
    return editLockState(type, id, currentUser);
  }

  function clearEntityEditLock(type, id, currentUser) {
    const lock = one('SELECT * FROM entity_edit_locks WHERE project_id=? AND entity_type=? AND entity_id=?', activeProjectId(), type, asId(id));
    if (!lock) throw appError('Element nie jest zablokowany', 404);
    db.prepare('DELETE FROM entity_edit_locks WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    writeAudit(type, id, 'update', currentUser, { edit_lock: { reason: lock.reason } }, { edit_lock: null });
    return editLockState(type, id, currentUser);
  }

  function decorateStatus(row, currentUser) {
    const links = entityLinkRows('status', row.id).map(link => ({ ...link, status: linkedItemStatus(link) }));
    const actionable = links.filter(link => ['task', 'point'].includes(link.entity_type));
    const completed = actionable.filter(link => ['Done', 'Closed'].includes(link.status)).length;
    const assignees = all(`SELECT sa.user_id,u.display_name FROM status_assignees sa JOIN users u ON u.id=sa.user_id
      WHERE sa.project_id=? AND sa.status_id=? ORDER BY u.sort_order,u.display_name`, activeProjectId(), row.id);
    const requirements = requirementRows('status', row.id);
    const statusColumnIds = new Set(applicableStatusColumns(row.status_group_id, row.status_subgroup_id).filter(item => item.field_type === 'status').map(item => String(item.id)));
    let progressUpdate = row.progress_updated_at ? { at: row.progress_updated_at, by_name: userName(row.progress_updated_by) } : null;
    for (const audit of progressUpdate ? [] : auditRowsForEntity('status', row.id)) {
      let changes = {};
      try { changes = JSON.parse(audit.changes_json || '{}'); } catch {}
      let affectsProgress = Boolean(changes.comment || changes.status);
      if (!affectsProgress && changes.matrix_values) {
        const beforeValues = changes.matrix_values.from || {};
        const afterValues = changes.matrix_values.to || {};
        affectsProgress = [...new Set([...Object.keys(beforeValues), ...Object.keys(afterValues)])]
          .some(key => statusColumnIds.has(String(key)) && beforeValues[key] !== afterValues[key]);
      }
      if (affectsProgress) { progressUpdate = { at: audit.changed_at, by_name: audit.user_name || '' }; break; }
    }
    return {
      ...row, execution_conditions:executionConditions.view(row), column_requirements:executionConditions.columnRequirements(row), links, related_work_total: actionable.length, related_work_done: completed,
      related_work_progress: actionable.length ? Math.round(completed * 100 / actionable.length) : 100,
      ...statusCellSnapshot(row.id),
      assignees,
      responsible_user_ids: assignees.map(item => item.user_id),
      responsible_name: assignees.map(item => item.display_name).join(', ') || row.responsible_name || '',
      mentioned_user_ids: [], comments: commentRows('status', row.id), requirements,
      requirement_ids: requirements.filter(item=>!item.status_column_id).map(item => item.id), requirement_names: [...new Set(requirements.map(item => item.name))].join(', '),
      progress_updated_at: progressUpdate?.at || null,
      progress_updated_by_name: progressUpdate?.by_name || '',
      can_delete: ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role),
      ...editLockState('status', row.id, currentUser),
      ...dependencyState('status', row)
    };
  }

  function decorateTask(row, currentUser) {
    const checklist = all(`SELECT tc.*,u.display_name owner_name FROM task_checklist tc
      LEFT JOIN users u ON u.id=tc.owner_user_id WHERE tc.task_id=? ORDER BY tc.sort_order,tc.id`, row.id);
    const hierarchy = hierarchyData();
    const scopeGroup = hierarchy.groups.find(group => group.id === Number(row.controller_group_id));
    const scopeChecklist = all('SELECT * FROM task_scope_checklist WHERE task_id=? ORDER BY sort_order,controller_id', row.id).map(item => {
      const controllerItem = hierarchy.controllers.find(controller => controller.id === Number(item.controller_id));
      return { ...item, controller: controllerItem?.code || '', controller_label: controllerItem?.display_name || '', controller_path: controllerItem?.hierarchy_label || '' };
    });
    const assignees = all(`SELECT ta.user_id,ta.assigned_directly,u.display_name FROM task_assignees ta
      JOIN users u ON u.id=ta.user_id WHERE ta.project_id=? AND ta.task_id=? ORDER BY u.sort_order,u.display_name`, activeProjectId(), row.id);
    const requirements = requirementRows('task', row.id);
    const totalWeight = checklist.reduce((sum, item) => sum + Number(item.weight || 1), 0) + scopeChecklist.length;
    const doneWeight = checklist.filter(item => item.done).reduce((sum, item) => sum + Number(item.weight || 1), 0) + scopeChecklist.filter(item => item.done).length;
    const progress = totalWeight ? Math.round(doneWeight * 100 / totalWeight) : row.status === 'Done' ? 100 : row.status === 'In progress' ? 50 : 0;
    const dependency = dependencyState('task', row);
    return {
      ...row,
      checklist,
      scope_checklist: scopeChecklist,
      scope_is_group: Boolean(scopeGroup),
      scope_label: scopeGroup?.path_label || row.controller_label || row.controller,
      scope_path: scopeGroup?.path_label || row.controller_path || row.controller,
      assignees,
      assignee_user_ids: assignees.map(item => item.user_id),
      direct_assignee_user_ids: assignees.filter(item => item.assigned_directly).map(item => item.user_id),
      owner_name: assignees.map(item => item.display_name).join(', ') || row.owner_name || '',
      progress,
      ...dependency,
      dependency_task_ids: dependency.dependencies.filter(item => item.entity_type === 'task').map(item => item.id),
      links: entityLinkRows('task', row.id),
      mentioned_user_ids: [], comments: commentRows('task', row.id), requirements,
      requirement_ids: requirements.map(item => item.id), requirement_names: requirements.map(item => item.name).join(', '),
      can_delete: canDeleteTask(row, currentUser),
      ...editLockState('task', row.id, currentUser)
    };
  }

  function taskImageRows(taskId) {
    const task = one('SELECT id FROM tasks WHERE id=? AND project_id=?', asId(taskId), activeProjectId());
    if (!task) throw appError('Nie znaleziono zadania', 404);
    return all(`SELECT ti.id,ti.task_id,ti.filename,ti.content_token,ti.mime_type,ti.byte_size,ti.width,ti.height,ti.created_by,ti.created_at,
      u.display_name created_by_name FROM task_images ti LEFT JOIN users u ON u.id=ti.created_by
      WHERE ti.project_id=? AND ti.task_id=? ORDER BY ti.created_at,ti.id`, activeProjectId(), task.id)
      .map(({ content_token: contentToken, ...row }) => ({ ...row, content_url: `/api/task-images/${row.id}/content?v=${encodeURIComponent(contentToken)}` }));
  }

  function validImageSignature(data, mimeType) {
    if (mimeType === 'image/jpeg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    if (mimeType === 'image/png') return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    return data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
  }

  function decoratePoint(row, currentUser) {
    const requirements = requirementRows('point', row.id);
    return { ...row, links: entityLinkRows('point', row.id), mentioned_user_ids: mentionIds('point', row.id), comments: commentRows('point', row.id), requirements, requirement_ids: requirements.map(item => item.id), requirement_names: requirements.map(item => item.name).join(', '), can_delete: canDeletePoint(row, currentUser), ...editLockState('point', row.id, currentUser), ...dependencyState('point', row) };
  }

  function decorateNote(row, currentUser) {
    const hierarchy = hierarchyData();
    const group = hierarchy.groups.find(item => item.id === Number(row.controller_group_id));
    const controllerItem = hierarchy.controllers.find(item => item.id === Number(row.controller_id));
    const sections = noteSectionRows(row.id);
    const sectionScopes = [...new Set(sections.flatMap(section => section.scopes.map(scope => scope.label)))];
    const sectionLinks = [...new Map(sections.flatMap(section => section.links).map(link => [`${link.entity_type}:${link.entity_id}`, link])).values()];
    return {
      ...row,
      scope_label: sectionScopes.join(', ') || group?.path_label || controllerItem?.display_name || 'Cały projekt',
      scope_path: sectionScopes.join(', ') || group?.path_label || controllerItem?.hierarchy_label || 'Cały projekt',
      sections,
      links: sectionLinks.length ? sectionLinks : entityLinkRows('note', row.id),
      mentioned_user_ids: mentionIds('note', row.id),
      can_edit: ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) || row.created_by === currentUser.id,
      can_delete: ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) || row.created_by === currentUser.id
    };
  }

  function noteScopeLabel(scopeType, scopeId) {
    if (scopeType === 'project') return 'Cały projekt';
    const hierarchy = hierarchyData();
    if (scopeType === 'group') return hierarchy.groups.find(item => item.id === Number(scopeId))?.path_label || 'Niedostępny obszar';
    return hierarchy.controllers.find(item => item.id === Number(scopeId))?.display_name || 'Niedostępny sterownik';
  }

  function noteSectionRows(noteId) {
    return all('SELECT * FROM daily_note_sections WHERE project_id=? AND note_id=? ORDER BY sort_order,id', activeProjectId(), noteId).map(section => ({
      ...section,
      scopes: all('SELECT * FROM daily_note_section_scopes WHERE section_id=? ORDER BY scope_type,scope_id', section.id).map(scope => ({ ...scope, label: noteScopeLabel(scope.scope_type, scope.scope_id) })),
      links: all('SELECT * FROM daily_note_section_links WHERE section_id=? ORDER BY sort_order,entity_type,entity_id', section.id),
      recipient_user_ids: all('SELECT user_id FROM daily_note_section_recipients WHERE section_id=? ORDER BY user_id', section.id).map(row => row.user_id),
      recipient_names: all(`SELECT u.display_name FROM daily_note_section_recipients r JOIN users u ON u.id=r.user_id
        WHERE r.section_id=? ORDER BY u.sort_order,u.display_name`, section.id).map(row => row.display_name)
    }));
  }

  function saveNoteSections(noteId, requested, currentUser) {
    const fallbackType = one("SELECT value FROM options WHERE project_id=? AND kind='note_type' AND active=1 ORDER BY sort_order,id LIMIT 1", activeProjectId())?.value || 'Postęp';
    const sections = (Array.isArray(requested) ? requested : []).map((section, index) => ({
      information_type: clean(section.information_type) || fallbackType,
      content: clean(section.content),
      scopes: [...new Map((Array.isArray(section.scopes) ? section.scopes : []).map(scope => {
        const type = ['project', 'group', 'controller'].includes(clean(scope.scope_type)) ? clean(scope.scope_type) : '';
        const id = type === 'project' ? 0 : asId(scope.scope_id);
        return [`${type}:${id || 0}`, { scope_type: type, scope_id: id || 0 }];
      })).values()].filter(scope => scope.scope_type && (scope.scope_type === 'project' || scope.scope_id)),
      links: [...new Map((Array.isArray(section.links) ? section.links : []).map(link => [`${clean(link.entity_type)}:${asId(link.entity_id)}`, { entity_type: clean(link.entity_type), entity_id: asId(link.entity_id) }])).values()]
        .filter(link => TABLES[link.entity_type] && link.entity_id),
      recipient_user_ids: [...new Set((Array.isArray(section.recipient_user_ids) ? section.recipient_user_ids : []).map(asId).filter(Boolean))],
      sort_order: index
    })).filter(section => section.content);
    if (!sections.length) throw appError('Przekazanie statusu musi zawierać co najmniej jedną notatkę');
    db.prepare('DELETE FROM daily_note_sections WHERE project_id=? AND note_id=?').run(activeProjectId(), noteId);
    const insertSection = db.prepare('INSERT INTO daily_note_sections(project_id,note_id,information_type,content,sort_order) VALUES(?,?,?,?,?)');
    const insertScope = db.prepare('INSERT OR IGNORE INTO daily_note_section_scopes(section_id,scope_type,scope_id) VALUES(?,?,?)');
    const insertLink = db.prepare('INSERT OR IGNORE INTO daily_note_section_links(section_id,entity_type,entity_id,sort_order) VALUES(?,?,?,?)');
    const insertRecipient = db.prepare('INSERT OR IGNORE INTO daily_note_section_recipients(section_id,user_id) VALUES(?,?)');
    for (const section of sections) {
      if (!one("SELECT 1 FROM options WHERE project_id=? AND kind='note_type' AND value=? AND active=1", activeProjectId(), section.information_type)) section.information_type = fallbackType;
      const sectionId = Number(insertSection.run(activeProjectId(), noteId, section.information_type, section.content, section.sort_order).lastInsertRowid);
      const scopes = section.scopes.length ? section.scopes : [{ scope_type: 'project', scope_id: 0 }];
      for (const scope of scopes) {
        if (scope.scope_type === 'group' && !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=?', scope.scope_id, activeProjectId())) throw appError('Wybrany obszar przekazania nie należy do projektu');
        if (scope.scope_type === 'controller' && !one('SELECT 1 FROM controllers WHERE id=? AND project_id=?', scope.scope_id, activeProjectId())) throw appError('Wybrany sterownik przekazania nie należy do projektu');
        insertScope.run(sectionId, scope.scope_type, scope.scope_id);
      }
      section.links.forEach((link, index) => {
        if (!one(`SELECT 1 FROM ${TABLES[link.entity_type]} WHERE id=? AND project_id=?`, link.entity_id, activeProjectId())) throw appError('Powiązany element przekazania nie należy do projektu');
        insertLink.run(sectionId, link.entity_type, link.entity_id, index);
      });
      section.recipient_user_ids.forEach(userId => {
        if (!one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
          WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, userId, activeProjectId())) throw appError('Wybrany odbiorca przekazania nie należy do projektu');
        insertRecipient.run(sectionId, userId);
      });
    }
    db.prepare('DELETE FROM entity_links WHERE project_id=? AND ((source_type=\'note\' AND source_id=?) OR (target_type=\'note\' AND target_id=?))').run(activeProjectId(), noteId, noteId);
    const allLinks = [...new Map(sections.flatMap(section => section.links).map(link => [`${link.entity_type}:${link.entity_id}`, link])).values()];
    setEntityLinks('note', noteId, allLinks, currentUser);
    return sections;
  }

  function saveChecklist(taskId, checklist) {
    db.prepare('DELETE FROM task_checklist WHERE task_id=?').run(taskId);
    const insert = db.prepare('INSERT INTO task_checklist(task_id,text,done,weight,owner_user_id,sort_order) VALUES(?,?,?,?,?,?)');
    (Array.isArray(checklist) ? checklist : []).forEach((item, index) => {
      const ownerId = asId(item.owner_user_id);
      if (ownerId && !one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
        WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, ownerId, activeProjectId())) throw appError(`Podzadanie ${index + 1}: użytkownik nie jest aktywny w projekcie`);
      const weight = Math.max(0.1, Math.min(1000, Number(item.weight) || 1));
      if (clean(item.text)) insert.run(taskId, clean(item.text), item.done ? 1 : 0, weight, ownerId, index);
    });
  }

  function controllersInGroup(groupId) {
    const descendantIds = new Set(groupDescendantIds(groupId));
    return hierarchyData().controllers.filter(item => descendantIds.has(Number(item.group_id)));
  }

  function resolveHierarchyTarget(input, before = null) {
    const hierarchyTarget = clean(input.hierarchy_target);
    const explicitTarget = Boolean(hierarchyTarget);
    let groupId = hierarchyTarget.startsWith('group:')
      ? asId(hierarchyTarget.slice(6))
      : hierarchyTarget.startsWith('controller:')
        ? null
        : Object.hasOwn(input, 'controller_group_id')
          ? asId(input.controller_group_id)
          : asId(before?.controller_group_id);
    if (groupId) {
      if (!one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', groupId, activeProjectId())) throw appError('Wybrany obszar nie należy do projektu');
      const targetController = controllersInGroup(groupId)[0];
      if (!targetController) throw appError('Wybrany obszar nie zawiera żadnego sterownika końcowego');
      return { controller: targetController, controller_group_id: groupId };
    }
    const fallbackCode = before?.controller_id ? one('SELECT code FROM controllers WHERE id=? AND project_id=?', before.controller_id, activeProjectId())?.code : '';
    const controllerCode = hierarchyTarget.replace(/^controller:/, '') || clean(input.controller) || fallbackCode;
    if (!controllerCode && !explicitTarget) throw appError('Wybierz obszar lub sterownik');
    return { controller: controller(controllerCode), controller_group_id: null };
  }

  function matchesHierarchyScope(row, selectedControllerIds, groupCache = new Map()) {
    if (!row.controller_group_id) return selectedControllerIds.has(Number(row.controller_id));
    const groupId = Number(row.controller_group_id);
    if (!groupCache.has(groupId)) groupCache.set(groupId, new Set(controllersInGroup(groupId).map(item => Number(item.id))));
    return [...groupCache.get(groupId)].some(id => selectedControllerIds.has(id));
  }

  function scopedTableRows(table, controllerIds, columns = '*') {
    const selected = new Set(controllerIds.map(Number));
    if (!selected.size) return [];
    const hierarchy = hierarchyData();
    const selectedGroups = hierarchy.groups.filter(group => controllersInGroup(group.id).some(item => selected.has(Number(item.id)))).map(group => group.id);
    const directPlaceholders = [...selected].map(() => '?').join(',');
    const groupClause = selectedGroups.length ? ` OR controller_group_id IN (${selectedGroups.map(() => '?').join(',')})` : '';
    return all(`SELECT ${columns} FROM ${table} WHERE project_id=? ${table === 'status_items' ? 'AND board_id IN (SELECT id FROM status_boards WHERE active=1)' : ''} AND ((controller_group_id IS NULL AND controller_id IN (${directPlaceholders}))${groupClause})`, activeProjectId(), ...selected, ...selectedGroups);
  }

  function filterRowsByHierarchyScope(rows, code) {
    if (!code || code === 'all') return rows;
    const selected = new Set(controllersForScope(code).map(item => Number(item.id)));
    const cache = new Map();
    return rows.filter(row => matchesHierarchyScope(row, selected, cache));
  }

  function saveTaskScopeChecklist(taskId, groupId, requested) {
    const existing = new Map(all('SELECT controller_id,done FROM task_scope_checklist WHERE task_id=?', taskId).map(item => [item.controller_id, Boolean(item.done)]));
    const submitted = Array.isArray(requested) ? new Map(requested.map(item => [asId(item.controller_id), Boolean(item.done)]).filter(([id]) => id)) : null;
    db.prepare('DELETE FROM task_scope_checklist WHERE task_id=?').run(taskId);
    if (!groupId) return [];
    const available = controllersInGroup(groupId);
    const controllers = submitted ? available.filter(item => submitted.has(Number(item.id))) : available;
    if (!available.length) throw appError('Wybrany obszar nie zawiera żadnego sterownika końcowego');
    const insert = db.prepare('INSERT INTO task_scope_checklist(task_id,controller_id,done,sort_order) VALUES(?,?,?,?)');
    controllers.forEach((item, index) => insert.run(taskId, item.id, (submitted?.get(item.id) ?? existing.get(item.id)) ? 1 : 0, index));
    return controllers;
  }

  function saveTaskAssignees(taskId, directUserIds, checklist) {
    const direct = new Set((Array.isArray(directUserIds) ? directUserIds : []).map(asId).filter(Boolean));
    const checklistUsers = new Set((Array.isArray(checklist) ? checklist : []).map(item => asId(item.owner_user_id)).filter(Boolean));
    const users = new Set([...direct, ...checklistUsers]);
    for (const userId of users) if (!one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
      WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, userId, activeProjectId())) throw appError('Wybrany użytkownik nie jest aktywny w projekcie');
    db.prepare('DELETE FROM task_assignees WHERE project_id=? AND task_id=?').run(activeProjectId(), taskId);
    const insert = db.prepare('INSERT INTO task_assignees(project_id,task_id,user_id,assigned_directly) VALUES(?,?,?,?)');
    for (const userId of users) insert.run(activeProjectId(), taskId, userId, direct.has(userId) ? 1 : 0);
    return [...users];
  }

  function saveStatusAssignees(statusId, userIds) {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(asId).filter(Boolean))];
    for (const userId of ids) if (!one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
      WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, userId, activeProjectId())) throw appError('Wybrany odpowiedzialny nie jest aktywnym pracownikiem projektu');
    db.prepare('DELETE FROM status_assignees WHERE project_id=? AND status_id=?').run(activeProjectId(), statusId);
    const insert = db.prepare('INSERT INTO status_assignees(project_id,status_id,user_id) VALUES(?,?,?)');
    ids.forEach(userId => insert.run(activeProjectId(), statusId, userId));
    return ids;
  }

  function removeWithAudit(type, id, user) {
    const table = TABLES[type];
    const before = baseSnapshot(type, id);
    if (!before) throw appError('Nie znaleziono rekordu', 404);
    if(dependencyTypes.has(type))executionConditions.removeReference(type,id);
    const dependentStatusIds = dependencyTypes.has(type) ? all(`SELECT dependent_id FROM entity_dependencies
      WHERE project_id=? AND prerequisite_type=? AND prerequisite_id=? AND dependent_type='status'`, activeProjectId(), type, id).map(item => item.dependent_id) : [];
    if (dependencyTypes.has(type)) db.prepare(`DELETE FROM entity_dependencies WHERE project_id=? AND
      ((dependent_type=? AND dependent_id=?) OR (prerequisite_type=? AND prerequisite_id=?))`).run(activeProjectId(), type, id, type, id);
    db.prepare(`DELETE FROM ${table} WHERE id=? AND project_id=?`).run(id, activeProjectId());
    db.prepare('DELETE FROM entity_mentions WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    db.prepare('DELETE FROM entity_links WHERE project_id=? AND ((source_type=? AND source_id=?) OR (target_type=? AND target_id=?))').run(activeProjectId(), type, id, type, id);
    db.prepare('DELETE FROM calendar_item_dates WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    db.prepare('DELETE FROM entity_comments WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    db.prepare('DELETE FROM entity_requirements WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    db.prepare('DELETE FROM entity_edit_locks WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    if (['status', 'task', 'point'].includes(type)) db.prepare('DELETE FROM goal_links WHERE project_id=? AND entity_type=? AND entity_id=?').run(activeProjectId(), type, id);
    writeAudit(type, id, 'delete', user, before, null);
    dependentStatusIds.forEach(statusId => syncStatusDependencyState(statusId, user, true));
  }

  function statusRows(code, currentUser, includeInactive = false, recordId = null) {
    return filterRowsByHierarchyScope(all(`SELECT s.*,sb.name status_board_name,sb.active status_board_active,c.code controller,c.sort_order controller_order,
      creator.display_name created_by_name,responsible.display_name responsible_name,
      fg.name function_group_name,COALESCE(fg.sort_order,9999) function_group_order,
      fge.name function_group_element_name,
      fgs.name function_group_subcategory_name,
      sg.name status_group_name,COALESCE(sg.sort_order,9999) status_group_order,
      ssg.name status_subgroup_name,COALESCE(ssg.sort_order,9999) status_subgroup_order,
      COALESCE(fgc.sort_order,9999) function_check_order,
      COALESCE(cat.sort_order,9999) category_order,COALESCE(sub.sort_order,9999) subcategory_order
      FROM status_items s LEFT JOIN status_boards sb ON sb.id=s.board_id
      JOIN controllers c ON c.id=s.controller_id
      LEFT JOIN users creator ON creator.id=s.created_by
      LEFT JOIN users responsible ON responsible.id=s.responsible_user_id
      LEFT JOIN function_groups fg ON fg.id=s.function_group_id
      LEFT JOIN function_group_elements fge ON fge.id=s.function_group_element_id
      LEFT JOIN function_group_subcategories fgs ON fgs.id=s.function_group_subcategory_id
      LEFT JOIN function_group_checks fgc ON fgc.id=s.function_group_check_id
      LEFT JOIN status_groups sg ON sg.id=s.status_group_id
      LEFT JOIN status_subgroups ssg ON ssg.id=s.status_subgroup_id
      LEFT JOIN categories cat ON cat.project_id=s.project_id AND cat.name=s.category
      LEFT JOIN subcategories sub ON sub.category_id=cat.id AND sub.name=s.subcategory
      WHERE s.project_id=? AND (? OR sb.active=1) AND (? IS NULL OR s.id=?)
      ORDER BY status_group_order,status_subgroup_order,c.sort_order,function_group_order,category_order,function_check_order,subcategory_order,s.id`, activeProjectId(), Number(includeInactive), recordId, recordId), code).map(row => decorateStatus(attachControllerMeta(row), currentUser));
  }

  function taskRows(code, currentUser, recordId = null) {
    return filterRowsByHierarchyScope(all(`SELECT t.*,c.code controller,c.sort_order controller_order,
      creator.display_name created_by_name,owner.display_name owner_name,
      fg.name function_group_name,fge.name function_group_element_name,
      (SELECT COUNT(*) FROM task_images ti WHERE ti.project_id=t.project_id AND ti.task_id=t.id) image_count,
      COALESCE(cat.sort_order,9999) category_order,COALESCE(sub.sort_order,9999) subcategory_order
      FROM tasks t
      JOIN controllers c ON c.id=t.controller_id
      LEFT JOIN users creator ON creator.id=t.created_by
      LEFT JOIN users owner ON owner.id=t.owner_user_id
      LEFT JOIN function_groups fg ON fg.id=t.function_group_id
      LEFT JOIN function_group_elements fge ON fge.id=t.function_group_element_id
      LEFT JOIN task_categories cat ON cat.project_id=t.project_id AND cat.name=t.category
      LEFT JOIN task_subcategories sub ON sub.category_id=cat.id AND sub.name=t.subcategory
      WHERE t.project_id=? AND (? IS NULL OR t.id=?)
      ORDER BY c.sort_order,t.created_at DESC,t.id DESC`, activeProjectId(), recordId, recordId), code).map(row => decorateTask(attachControllerMeta(row), currentUser));
  }

  function pointRows(code, currentUser, recordId = null) {
    return filterRowsByHierarchyScope(all(`SELECT p.*,c.code controller,c.sort_order controller_order,
      creator.display_name created_by_name,owner.display_name owner_name,
      COALESCE(cat.sort_order,9999) category_order,COALESCE(sub.sort_order,9999) subcategory_order
      FROM open_points p
      JOIN controllers c ON c.id=p.controller_id
      LEFT JOIN users creator ON creator.id=p.created_by
      LEFT JOIN users owner ON owner.id=p.owner_user_id
      LEFT JOIN categories cat ON cat.project_id=p.project_id AND cat.name=p.category
      LEFT JOIN subcategories sub ON sub.category_id=cat.id AND sub.name=p.subcategory
      WHERE p.project_id=? AND (? IS NULL OR p.id=?)
      ORDER BY c.sort_order,p.created_at DESC,p.id DESC`, activeProjectId(), recordId, recordId), code).map(row => decoratePoint(attachControllerMeta(row), currentUser));
  }

  function noteRows(code, from, to, currentUser, recordId = null) {
    const params = [activeProjectId()];
    const conditions = ['n.project_id=?'];
    if(recordId!==null){conditions.push('n.id=?');params.push(recordId);}
    if (from) { conditions.push('n.note_date>=?'); params.push(from); }
    if (to) { conditions.push('n.note_date<=?'); params.push(to); }
    const where = ` WHERE ${conditions.join(' AND ')}`;
    const rows = all(`SELECT n.*,c.code controller,c.sort_order controller_order,creator.display_name created_by_name
      FROM daily_notes n
      LEFT JOIN controllers c ON c.id=n.controller_id
      LEFT JOIN users creator ON creator.id=n.created_by
      ${where}
      ORDER BY n.note_date DESC,n.created_at DESC,n.id DESC`, ...params);
    const decorated = rows.map(row => decorateNote(attachControllerMeta(row), currentUser));
    if (!code || code === 'all') return decorated;
    const selectedControllerIds = new Set(controllersForScope(code).map(item => Number(item.id)));
    const groupControllers = new Map();
    const matches = row => {
      if ((row.sections || []).length) {
        return row.sections.some(section => section.scopes.some(scope => {
          if (scope.scope_type === 'project') return true;
          if (scope.scope_type === 'controller') return selectedControllerIds.has(Number(scope.scope_id));
          if (!groupControllers.has(Number(scope.scope_id))) groupControllers.set(Number(scope.scope_id), new Set(controllersInGroup(scope.scope_id).map(item => Number(item.id))));
          return [...groupControllers.get(Number(scope.scope_id))].some(id => selectedControllerIds.has(id));
        }));
      }
      if (!row.controller_id && !row.controller_group_id) return true;
      if (row.controller_id) return selectedControllerIds.has(Number(row.controller_id));
      if (!groupControllers.has(Number(row.controller_group_id))) groupControllers.set(Number(row.controller_group_id), new Set(controllersInGroup(row.controller_group_id).map(item => Number(item.id))));
      return [...groupControllers.get(Number(row.controller_group_id))].some(id => selectedControllerIds.has(id));
    };
    return decorated.filter(matches);
  }

  function goalRows(code, currentUser, recordId = null) {
    const completedStatuses = new Set(statusWorkflowRows().filter(item => Number(item.counts_as_done)).map(item => item.value));
    return filterRowsByHierarchyScope(all(`SELECT g.*,c.code controller,c.sort_order controller_order,creator.display_name created_by_name
      FROM goals g LEFT JOIN controllers c ON c.id=g.controller_id LEFT JOIN users creator ON creator.id=g.created_by
      WHERE g.project_id=? AND (? IS NULL OR g.id=?) ORDER BY g.due_date IS NULL,g.due_date,g.id DESC`, activeProjectId(), recordId, recordId), code).map(goal => {
      const links = all('SELECT * FROM goal_links WHERE project_id=? AND goal_id=? ORDER BY entity_type,entity_id', activeProjectId(), goal.id).map(link => ({ ...link, is_complete: link.entity_type === 'status' ? completedStatuses.has(linkedItemStatus(link)) : dependencyComplete(link.entity_type, linkedItemStatus(link)) }));
      const completed = links.filter(link => link.is_complete).length;
      return {
        ...attachControllerMeta(goal),
        links, completed_link_count: completed, progress: links.length ? Math.round(completed * 100 / links.length) : 0,
        comments: commentRows('goal', goal.id),
        can_delete: ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role),
        ...editLockState('goal', goal.id, currentUser)
      };
    });
  }

  function dashboardForController(controllerId) {
    return dashboardForControllers([controllerId]);
  }

  function taskMetricRows(controllerIds) {
    return scopedTableRows('tasks', controllerIds, 'id,controller_id,controller_group_id,status,due_date,created_at');
  }

  function taskMetrics(controllerIds) {
    const rows = taskMetricRows(controllerIds);
    const todayValue = new Date().toISOString().slice(0, 10);
    const blocked = rows.filter(row => row.status !== 'Done' && dependencyRefs('task', row.id).some(item => !item.is_complete)).length;
    return {
      total: rows.length,
      todo: rows.filter(row => row.status === 'To do').length,
      in_progress: rows.filter(row => row.status === 'In progress').length,
      done: rows.filter(row => row.status === 'Done').length,
      overdue: rows.filter(row => row.status !== 'Done' && row.due_date && row.due_date < todayValue).length,
      blocked
    };
  }

  function dashboardForControllers(controllerIds) {
    if (!controllerIds.length) return {
      status: { total: 0, done: 0, in_progress: 0, blocked: 0, progress: 0 },
      tasks: { total: 0, todo: 0, in_progress: 0, done: 0, overdue: 0, blocked: 0, open: 0, closed: 0, progress: 0 },
      points: { total: 0, open: 0, waiting: 0, closed: 0, blocked: 0, reminders_overdue: 0, progress: 0 },
      goals: { total: 0, done: 0, in_progress: 0, overdue: 0, blocked: 0, open: 0, closed: 0, progress: 0 }
    };
    const statusRowsForScope = scopedTableRows('status_items', controllerIds, 'id,controller_id,controller_group_id,status,board_id');
    const tasks = taskMetrics(controllerIds);
    const pointRowsForScope = scopedTableRows('open_points', controllerIds, 'id,controller_id,controller_group_id,status,reminder_date');
    const goalRowsForScope = scopedTableRows('goals', controllerIds, 'id,controller_id,controller_group_id,status,due_date');
    const todayValue = new Date().toISOString().slice(0, 10);
    const completedStatusValues = new Set(statusWorkflowRows().filter(item => item.counts_as_done).map(item => item.value));
    const status = {
      total: statusRowsForScope.length,
      done: statusRowsForScope.filter(row => completedStatusValues.has(row.status)).length,
      in_progress: statusRowsForScope.filter(row => row.status === 'In progress').length,
      blocked: statusRowsForScope.filter(row => ['Blocked', 'NOK / Retest required'].includes(row.status)).length
    };
    const boardMetrics = boards.list().map(board => {
      const rows = statusRowsForScope.filter(row => row.board_id === board.id);
      const done = rows.filter(row => completedStatusValues.has(row.status)).length;
      return { ...board, total: rows.length, done, progress: rows.length ? Math.round(done * 100 / rows.length) : null };
    });
    const points = {
      total: pointRowsForScope.length,
      open: pointRowsForScope.filter(row => row.status !== 'Closed').length,
      waiting: pointRowsForScope.filter(row => row.status === 'Waiting').length,
      closed: pointRowsForScope.filter(row => row.status === 'Closed').length,
      reminders_overdue: pointRowsForScope.filter(row => row.status !== 'Closed' && row.reminder_date && row.reminder_date < todayValue).length
    };
    const goals = {
      total: goalRowsForScope.length,
      done: goalRowsForScope.filter(row => row.status === 'Done').length,
      in_progress: goalRowsForScope.filter(row => row.status === 'In progress').length,
      overdue: goalRowsForScope.filter(row => row.status !== 'Done' && row.due_date && row.due_date < todayValue).length
    };
    const normalize = object => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, Number(value || 0)]));
    const result = { status_boards: boardMetrics, status: normalize(status), tasks: normalize(tasks), points: normalize(points), goals: normalize(goals) };
    result.status.open = result.status.total - result.status.done;
    result.status.closed = result.status.done;
    result.tasks.open = result.tasks.total - result.tasks.done;
    result.tasks.closed = result.tasks.done;
    result.points.blocked = result.points.waiting;
    result.goals.open = result.goals.total - result.goals.done;
    result.goals.closed = result.goals.done;
    result.goals.blocked = result.goals.overdue;
    result.status.progress = result.status.total ? Math.round(result.status.done * 100 / result.status.total) : 0;
    result.tasks.progress = result.tasks.total ? Math.round(result.tasks.done * 100 / result.tasks.total) : 0;
    result.points.progress = result.points.total ? Math.round(result.points.closed * 100 / result.points.total) : 0;
    result.goals.progress = result.goals.total ? Math.round(result.goals.done * 100 / result.goals.total) : 0;
    return result;
  }

  function overviewTrends(controllerIds) {
    if (!controllerIds.length) return { day: [], week: [], month: [] };
    const entityData = {
      status: scopedTableRows('status_items', controllerIds, 'id,controller_id,controller_group_id,status,created_at'),
      task: taskMetricRows(controllerIds).map(({ id, status, created_at }) => ({ id, status, created_at })),
      point: scopedTableRows('open_points', controllerIds, 'id,controller_id,controller_group_id,status,created_at'),
      goal: scopedTableRows('goals', controllerIds, 'id,controller_id,controller_group_id,status,created_at')
    };
    const idsByType = Object.fromEntries(Object.entries(entityData).map(([type, rows]) => [type, new Set(rows.map(row => row.id))]));
    const audits = all(`SELECT entity_type,entity_id,changed_at,snapshot_json FROM audit_log
      WHERE project_id=? AND entity_type IN ('status','task','point','goal') ORDER BY changed_at,id`, activeProjectId()).filter(row => idsByType[row.entity_type]?.has(row.entity_id));
    const auditMap = new Map();
    for (const row of audits) {
      const key = `${row.entity_type}:${row.entity_id}`;
      if (!auditMap.has(key)) auditMap.set(key, []);
      let snapshot = {};
      try { snapshot = JSON.parse(row.snapshot_json || '{}'); } catch {}
      auditMap.get(key).push({ at: new Date(`${row.changed_at.replace(' ', 'T')}Z`), status: snapshot.status });
    }
    const progressAt = (type, end) => {
      const doneValues = type === 'point' ? new Set(['Closed']) : new Set(['Done']);
      const eligible = entityData[type].filter(row => new Date(`${row.created_at.replace(' ', 'T')}Z`) <= end);
      let done = 0;
      for (const row of eligible) {
        const events = auditMap.get(`${type}:${row.id}`) || [];
        const event = [...events].reverse().find(item => item.at <= end);
        if (doneValues.has(event?.status || row.status)) done += 1;
      }
      return { progress: eligible.length ? Math.round(done * 100 / eligible.length) : 0, total: eligible.length, done };
    };
    const makeSeries = (kind, count) => {
      const result = [];
      for (let offset = count - 1; offset >= 0; offset -= 1) {
        const end = new Date();
        end.setUTCHours(23, 59, 59, 999);
        if (kind === 'day') end.setUTCDate(end.getUTCDate() - offset);
        if (kind === 'week') { end.setUTCDate(end.getUTCDate() - offset * 7); end.setUTCDate(end.getUTCDate() + (7 - (end.getUTCDay() || 7))); }
        if (kind === 'month') { end.setUTCMonth(end.getUTCMonth() - offset + 1, 0); }
        const label = kind === 'day' ? end.toISOString().slice(5, 10) : kind === 'week' ? `CW${isoWeekNumber(end)}` : end.toLocaleString('pl-PL', { month: 'short', timeZone: 'UTC' });
        result.push({ label, status: progressAt('status', end), tasks: progressAt('task', end), points: progressAt('point', end), goals: progressAt('goal', end) });
      }
      return result;
    };
    return { day: makeSeries('day', 14), week: makeSeries('week', 12), month: makeSeries('month', 6) };
  }

  function isoWeekNumber(value) {
    const date = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
    const day = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - day);
    const start = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    return Math.ceil((((date - start) / 86400000) + 1) / 7);
  }

  const projectBackupTables = [
    ['controller_groups', 'project_id=?'], ['controllers', 'project_id=?'], ['categories', 'project_id=?'],
    ['subcategories', 'category_id IN (SELECT id FROM categories WHERE project_id=?)'],
    ['task_categories', 'project_id=?'], ['task_subcategories', 'category_id IN (SELECT id FROM task_categories WHERE project_id=?)'],
    ['options', 'project_id=?'], ['settings', 'project_id=?'], ['completion_requirements', 'project_id=?'], ['function_groups', 'project_id=?'],
    ['function_group_elements', 'function_group_id IN (SELECT id FROM function_groups WHERE project_id=?)'],
    ['function_group_subcategories', 'function_group_id IN (SELECT id FROM function_groups WHERE project_id=?)'],
    ['function_group_checks', 'function_group_id IN (SELECT id FROM function_groups WHERE project_id=?)'],
    ['function_group_check_subcategories', 'check_id IN (SELECT id FROM function_group_checks WHERE function_group_id IN (SELECT id FROM function_groups WHERE project_id=?))'],
    ['status_boards', 'project_id=?'], ['status_groups', 'project_id=?'], ['status_subgroups', 'status_group_id IN (SELECT id FROM status_groups WHERE project_id=?)'],
    ['status_state_sets', 'project_id=?'], ['status_state_set_members', 'set_id IN (SELECT id FROM status_state_sets WHERE project_id=?)'],
    ['status_columns', 'status_group_id IN (SELECT id FROM status_groups WHERE project_id=?)'], ['status_workflow_states', 'project_id=?'],
    ['status_items', 'project_id=?'], ['status_cell_values', 'status_item_id IN (SELECT id FROM status_items WHERE project_id=?)'], ['status_assignees', 'project_id=?'], ['status_default_sets', 'project_id=?'], ['status_default_instances', 'project_id=?'], ['tasks', 'project_id=?'], ['task_images', 'project_id=?'], ['task_dependencies', 'project_id=?'],
    ['task_checklist', 'task_id IN (SELECT id FROM tasks WHERE project_id=?)'],
    ['task_scope_checklist', 'task_id IN (SELECT id FROM tasks WHERE project_id=?)'],
    ['task_assignees', 'project_id=?'], ['planner_entries', 'project_id=?'],
    ['planner_raw_plans', 'project_id=?'],
    ['planner_raw_users', 'raw_plan_id IN (SELECT id FROM planner_raw_plans WHERE project_id=?)'],
    ['planner_raw_projects', 'raw_plan_id IN (SELECT id FROM planner_raw_plans WHERE project_id=?)'],
    ['planner_raw_entries', 'raw_plan_id IN (SELECT id FROM planner_raw_plans WHERE project_id=?)'],
    ['planner_raw_absences', 'raw_plan_id IN (SELECT id FROM planner_raw_plans WHERE project_id=?)'],
    ['planner_raw_time_adjustments', 'raw_plan_id IN (SELECT id FROM planner_raw_plans WHERE project_id=?)'],
    ['planner_requirements', 'project_id=?'], ['planner_project_requirements', 'project_id=?'], ['planner_holidays', 'project_id=?'], ['planner_absences', 'project_id=?'], ['planner_overlap_reviews', 'project_id=?'], ['planner_time_adjustments', 'project_id=?'],
    ['planner_day_history', 'project_id=?'], ['planner_information_queue', 'project_id=?'], ['planner_snapshots', 'project_id=?'],
    ['calendar_annotations', 'project_id=?'], ['calendar_annotation_scopes', 'annotation_id IN (SELECT id FROM calendar_annotations WHERE project_id=?)'], ['calendar_item_dates', 'project_id=?'],
    ['open_points', 'project_id=?'], ['entity_dependencies', 'project_id=?'], ['daily_notes', 'project_id=?'], ['goals', 'project_id=?'],
    ['daily_note_sections', 'project_id=?'], ['daily_note_section_scopes', 'section_id IN (SELECT id FROM daily_note_sections WHERE project_id=?)'],
    ['daily_note_section_links', 'section_id IN (SELECT id FROM daily_note_sections WHERE project_id=?)'],
    ['daily_note_section_recipients', 'section_id IN (SELECT id FROM daily_note_sections WHERE project_id=?)'],
    ['goal_links', 'project_id=?'], ['entity_mentions', 'project_id=?'], ['entity_links', 'project_id=?'], ['entity_requirements', 'project_id=?'], ['entity_comments', 'project_id=?'],
    ['comment_mentions', 'comment_id IN (SELECT id FROM entity_comments WHERE project_id=?)'], ['entity_notification_preferences', 'project_id=?'], ['user_communication_preferences', 'project_id=?'], ['notifications', 'project_id=?'],
    ['entity_edit_locks', 'project_id=?'], ['status_execution_rules','project_id=?'],
    ['announcements', 'project_id=?'],
    ['announcement_labels', 'project_id=?'],
    ['announcement_label_links', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'],
    ['announcement_scopes', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'],
    ['announcement_users', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'],
    ['announcement_links', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'],
    ['announcement_reads', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'], ['announcement_snoozes', 'announcement_id IN (SELECT id FROM announcements WHERE project_id=?)'],
    ['shift_handovers', 'project_id=?'], ['shift_handover_items', 'handover_id IN (SELECT id FROM shift_handovers WHERE project_id=?)'],
    ['automation_rules', 'project_id=?'], ['automation_rule_hits', 'rule_id IN (SELECT id FROM automation_rules WHERE project_id=?)'],
    ['saved_views', 'project_id=?'],
    ['project_meetings', 'project_id=?'], ['project_meeting_items', 'meeting_id IN (SELECT id FROM project_meetings WHERE project_id=?)'],
    ['project_meeting_item_assignees', 'meeting_item_id IN (SELECT pmi.id FROM project_meeting_items pmi JOIN project_meetings pm ON pm.id=pmi.meeting_id WHERE pm.project_id=?)'],
    ['project_meeting_item_workers', 'meeting_item_id IN (SELECT pmi.id FROM project_meeting_items pmi JOIN project_meetings pm ON pm.id=pmi.meeting_id WHERE pm.project_id=?)'],
    ['external_dependencies', 'project_id=?'], ['external_dependency_updates', 'project_id=?'],
    ['audit_log', 'project_id=?'], ['export_templates', 'project_id=?'], ['project_sequences', 'project_id=?'], ['record_links', 'project_id=?']
  ];

  const projectRestoreOrder = [
    'controller_groups', 'controllers', 'categories', 'subcategories', 'task_categories', 'task_subcategories',
    'options', 'settings', 'completion_requirements', 'function_groups', 'function_group_elements', 'function_group_subcategories', 'function_group_checks',
    'function_group_check_subcategories', 'status_boards', 'status_groups', 'status_subgroups', 'status_workflow_states', 'status_state_sets', 'status_state_set_members', 'status_columns', 'status_items', 'status_cell_values', 'status_assignees', 'status_default_sets', 'status_default_instances', 'tasks', 'task_images', 'task_dependencies', 'task_checklist', 'task_scope_checklist', 'task_assignees', 'open_points', 'entity_dependencies',
    'daily_notes', 'daily_note_sections', 'daily_note_section_scopes', 'daily_note_section_links', 'daily_note_section_recipients', 'goals', 'goal_links', 'entity_mentions', 'entity_links', 'entity_requirements', 'status_execution_rules', 'entity_edit_locks', 'entity_comments', 'comment_mentions', 'entity_notification_preferences', 'user_communication_preferences', 'notifications', 'audit_log',
    'export_templates', 'project_sequences', 'planner_entries', 'planner_raw_plans', 'planner_raw_users', 'planner_raw_projects', 'planner_raw_entries', 'planner_raw_absences', 'planner_raw_time_adjustments', 'planner_requirements', 'planner_project_requirements', 'planner_holidays', 'planner_absences', 'planner_overlap_reviews', 'planner_time_adjustments', 'planner_day_history', 'planner_information_queue', 'planner_snapshots',
    'announcements', 'announcement_labels', 'announcement_scopes', 'announcement_users', 'announcement_links', 'announcement_label_links', 'announcement_reads', 'announcement_snoozes', 'calendar_annotations', 'calendar_annotation_scopes', 'calendar_item_dates',
    'shift_handovers', 'shift_handover_items', 'automation_rules', 'automation_rule_hits', 'saved_views',
    'project_meetings', 'project_meeting_items', 'project_meeting_item_assignees', 'project_meeting_item_workers', 'external_dependencies', 'external_dependency_updates', 'record_links'
  ];

  function projectBackup() {
    const projectId = activeProjectId();
    const project = one('SELECT * FROM projects WHERE id=?', projectId);
    const tables = Object.fromEntries(projectBackupTables.map(([table, condition]) => [table, all(`SELECT * FROM ${table} WHERE ${condition}`, projectId)]));
    tables.task_images = (tables.task_images || []).map(row => {
      const { image_data, ...metadata } = row;
      return { ...metadata, image_data_base64: Buffer.from(image_data).toString('base64') };
    });
    return {
      format: 'plc-commissioning-hub-project-backup', version: 2, schema: 'current',
      generated_at: new Date().toISOString(), project,
      users: all(`SELECT u.id,u.username,u.display_name,u.system_role,u.theme,u.active,u.sort_order,u.created_at,pm.role project_role,pm.active project_active,pm.assignable
        FROM users u JOIN project_memberships pm ON pm.user_id=u.id WHERE pm.project_id=? ORDER BY u.id`, projectId),
      memberships: all('SELECT * FROM project_memberships WHERE project_id=? ORDER BY user_id', projectId), tables
    };
  }

  function insertBackupRows(table, rows, projectId) {
    if (!Array.isArray(rows)) return;
    let orderedRows = rows;
    if (table === 'controller_groups') {
      const remaining = [...rows];
      const inserted = new Set();
      orderedRows = [];
      while (remaining.length) {
        const index = remaining.findIndex(row => !row.parent_id || inserted.has(row.parent_id) || !rows.some(candidate => candidate.id === row.parent_id));
        const [row] = remaining.splice(index < 0 ? 0 : index, 1);
        orderedRows.push(row); inserted.add(row.id);
      }
    }
    for (const source of orderedRows) {
      const row = { ...source };
      if (Object.hasOwn(row, 'project_id')) {
        const keepsSnapshotProject = ['planner_raw_entries', 'planner_raw_projects'].includes(table) && one('SELECT 1 FROM projects WHERE id=?', row.project_id);
        if (!keepsSnapshotProject) row.project_id = projectId;
      }
      if (table === 'status_columns' && !Object.hasOwn(row, 'column_role')) row.column_role = row.field_type === 'text' ? 'basic' : 'subpoint';
      if (table === 'planner_requirements' && !Object.hasOwn(row, 'manual_required_count')) {
        row.manual_required_count = row.note === 'Automatyczne minimum z sumy podobszarów' ? 0 : Number(row.required_count || 0);
      }
      if (table === 'planner_entries' && !Object.hasOwn(row, 'duration_hours')) {
        const configuredHours = Number(one("SELECT value FROM system_settings WHERE key='planner_offline_hours'")?.value || 8);
        row.duration_hours = row.transport_mode === 'transport_only' ? Math.min(24, Math.max(0.25, configuredHours || 8)) : 0;
      }
      if(['planner_entries','planner_raw_entries'].includes(table)&&row.work_period){const period=parseWorkPeriod(row.work_period);row.work_period=JSON.stringify(period);row.allocated_hours=periodHours(period);}
      if (table === 'planner_entries' && !Object.hasOwn(row, 'count_in_manpower')) row.count_in_manpower = 1;
      if (table === 'planner_entries' && !Object.hasOwn(row, 'vehicle_id')) row.vehicle_id = null;
      if (table === 'task_images') {
        row.image_data = Buffer.from(clean(row.image_data_base64), 'base64');
        row.content_token = clean(row.content_token) || randomBytes(12).toString('hex');
        delete row.image_data_base64;
      }
      if(table==='record_links'){
        const sourceTable=Object.hasOwn(LINKED_RECORD_TABLES,row.entity_type)?LINKED_RECORD_TABLES[row.entity_type]:null;
        if(!sourceTable || !one(`SELECT 1 FROM ${sourceTable} WHERE id=? AND project_id=?`,row.entity_id,projectId)) throw appError('Odnośnik w backupie wskazuje nieistniejący element');
      }
      const allowedColumns = columnNames(db, table);
      const columns = Object.keys(row).filter(column => allowedColumns.has(column));
      if (!columns.length) continue;
      db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(column => row[column]));
    }
  }

  function restoreProjectBackup(payload) {
    const supportedLegacyBackupVersions = new Set([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    const currentBackup = [1, 2].includes(Number(payload?.version)) && payload?.schema === 'current';
    if (!payload || payload.format !== 'plc-commissioning-hub-project-backup' || (!currentBackup && !supportedLegacyBackupVersions.has(Number(payload.version))) || !payload.tables) throw appError('Nieprawidłowy lub nieobsługiwany plik backupu');
    const projectId = activeProjectId();
    const currentProject = one('SELECT * FROM projects WHERE id=?', projectId);
    if (!currentProject || clean(payload.project?.code).toLowerCase() !== clean(currentProject.code).toLowerCase()) throw appError(`Backup dotyczy innego projektu (${payload.project?.code || 'brak kodu'})`);
    const deleteOrder = [...projectRestoreOrder].reverse();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of deleteOrder) {
        const spec = projectBackupTables.find(item => item[0] === table);
        db.prepare(`DELETE FROM ${table} WHERE ${spec[1]}`).run(projectId);
      }
      for (const table of projectRestoreOrder) {
        if (table === 'status_boards' && !payload.tables.status_boards?.length) db.prepare("INSERT INTO status_boards(project_id,name) VALUES(?,'Status projektu')").run(projectId);
        else {
          // Entity insertion triggers created temporary identities. New backups restore the original links.
          if(table==='record_links' && Array.isArray(payload.tables.record_links)) db.prepare('DELETE FROM record_links WHERE project_id=?').run(projectId);
          insertBackupRows(table, payload.tables[table], projectId);
        }
      }
      fillMissingRecordLinks(db,projectId);
      for (const membership of Array.isArray(payload.memberships) ? payload.memberships : []) {
        if (!one('SELECT 1 FROM users WHERE id=?', membership.user_id)) continue;
        db.prepare(`INSERT INTO project_memberships(project_id,user_id,role,active,planner_enabled,assignable,can_manage_external_dependencies,created_at) VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role,active=excluded.active,planner_enabled=excluded.planner_enabled,assignable=excluded.assignable,can_manage_external_dependencies=excluded.can_manage_external_dependencies`).run(
          projectId, membership.user_id, membership.role, membership.active, Number(membership.planner_enabled ?? 1) ? 1 : 0,
          Number(membership.assignable ?? 1) ? 1 : 0, Number(membership.can_manage_external_dependencies ?? 0) ? 1 : 0,
          membership.created_at || new Date().toISOString()
        );
      }
      db.prepare(`INSERT OR IGNORE INTO task_assignees(project_id,task_id,user_id,assigned_directly)
        SELECT project_id,id,owner_user_id,1 FROM tasks WHERE project_id=? AND owner_user_id IS NOT NULL`).run(projectId);
      db.prepare(`INSERT OR IGNORE INTO status_assignees(project_id,status_id,user_id)
        SELECT project_id,id,responsible_user_id FROM status_items WHERE project_id=? AND responsible_user_id IS NOT NULL`).run(projectId);
      db.prepare("UPDATE controllers SET leaf_code=code WHERE project_id=? AND (leaf_code IS NULL OR trim(leaf_code)='')").run(projectId);
      refreshControllerCodesForProject(db, projectId);
      db.prepare(`INSERT OR IGNORE INTO entity_links(project_id,source_type,source_id,target_type,target_id,created_by)
        SELECT gl.project_id,gl.entity_type,gl.entity_id,'goal',gl.goal_id,g.created_by
        FROM goal_links gl JOIN goals g ON g.id=gl.goal_id AND g.project_id=gl.project_id WHERE gl.project_id=?`).run(projectId);
      migrateEntityDependencies(db);
      migrateStatusWorkflow(db);
      ensureStatusStateSets(db, projectId);
      if(!Array.isArray(payload.tables.status_execution_rules))executionConditions.adoptLegacy();
      for(const row of all('SELECT * FROM status_items WHERE project_id=?',projectId)){const before=baseSnapshot('status',row.id);if(executionConditions.synchronizeCells(row,null))writeAudit('status',row.id,'update',null,before,baseSnapshot('status',row.id));}
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      throw appError('Nie udało się odtworzyć backupu. Sprawdź format i zgodność pliku.');
    }
    if (!currentBackup || !Array.isArray(payload.tables.status_groups)) migrateStatusMatrix(db, projectId);
    return { ok: true, project: currentProject, restored_at: new Date().toISOString() };
  }

  function safeDateRange(fromValue, toValue, maxDays = 366) {
    const from = nullableDate(fromValue) || new Date().toISOString().slice(0, 10);
    const to = nullableDate(toValue) || from;
    const start = new Date(`${from}T12:00:00Z`);
    const end = new Date(`${to}T12:00:00Z`);
    const days = Math.floor((end - start) / 86400000) + 1;
    if (!Number.isFinite(days) || days < 1) throw appError('Data końcowa nie może być wcześniejsza od początkowej');
    if (days > maxDays) throw appError(`Maksymalny zakres to ${maxDays} dni`);
    return { from, to, days };
  }

  function plannerProjectUsers() {
    return all(`SELECT u.id,u.display_name,u.sort_order,COALESCE(pm.role,'user') role,
      COALESCE(pm.planner_enabled,1) planner_enabled,COALESCE(pm.active,1) project_active
      FROM users u LEFT JOIN project_memberships pm ON pm.user_id=u.id AND pm.project_id=?
      WHERE u.active=1 AND pm.active=1 AND pm.planner_enabled=1 ORDER BY u.sort_order,u.display_name`, activeProjectId());
  }

  function validatePlannerUserDate(userId, planDate) {
    const user = one(`SELECT u.id,u.display_name,pm.planner_enabled FROM users u
      JOIN project_memberships pm ON pm.user_id=u.id
      WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, asId(userId), activeProjectId());
    if (!user) throw appError('Użytkownik nie jest aktywny w tym projekcie');
    if (!Number(user.planner_enabled)) throw appError('Ta osoba jest wyłączona z Plannera w konfiguracji projektu');
    return user;
  }

  function normalizePlannerEntries(requested, projectId = activeProjectId()) {
    const normalized = [];
    const seenAssignments = new Set();
    const hierarchyGroups = { work: [], transport: [] };
    for (const source of (Array.isArray(requested) ? requested : []).slice(0, 30)) {
      const activityType = clean(source.activity_type) === 'transport' || source.transport_mode === 'transport_only' ? 'transport' : 'work';
      const groupId = activityType === 'work' ? asId(source.controller_group_id) : null;
      const workMode = activityType === 'work' && ['online', 'offline'].includes(source.work_mode) ? source.work_mode : 'offline';
      const transportMode = activityType === 'transport' ? 'transport_only' : 'none';
      const requestedDuration = Number(source.duration_hours);
      const durationMinutes = activityType === 'transport' && Number.isFinite(requestedDuration) ? Math.round(requestedDuration * 60) : 0;
      if (activityType === 'transport' && durationMinutes < 1) throw appError('Czas transportu musi wynosić co najmniej 1 minutę');
      const durationHours = activityType === 'transport' ? durationMinutes / 60 : 0;
      const requestedAllocation = source.allocated_hours === '' || source.allocated_hours === null || source.allocated_hours === undefined ? null : Number(source.allocated_hours);
      let workPeriod=null;try { workPeriod=activityType==='work'?parseWorkPeriod(source.work_period):null; } catch(error) { throw appError(error.message); }
      const allocatedHours = workPeriod ? periodHours(workPeriod) : activityType === 'work' && Number.isFinite(requestedAllocation) && requestedAllocation >= 0 ? Math.round(requestedAllocation * 60) / 60 : null;
      const shift = activityType === 'transport' ? 'Dzień' : clean(source.shift) || 'Dzień';
      const countInManpower = activityType === 'work' && Number(source.count_in_manpower) === 0 ? 0 : 1;
      const vehicleId = activityType === 'transport' ? asId(source.vehicle_id) : null;
      if (groupId && !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', groupId, projectId)) throw appError('Wybrany obszar nie należy do projektu');
      if (activityType === 'work' && !one("SELECT 1 FROM options WHERE project_id=? AND kind='shift' AND value=? AND active=1", projectId, shift)) throw appError(`Nieznana zmiana: ${shift}`);
      if (vehicleId && !one('SELECT 1 FROM planner_vehicles WHERE id=? AND active=1', vehicleId)) throw appError('Wybrane auto nie istnieje na globalnej liście transportów');
      if (!groupId && activityType === 'work' && !clean(source.note) && !Number(source.allow_without_area) && !source.id) continue;
      if (groupId) {
        const key = `${activityType}:${groupId}`;
        if (seenAssignments.has(key)) throw appError(`Ten sam obszar nie może być przypisany tej osobie dwukrotnie jako ${activityType === 'work' ? 'praca' : 'transport'}`);
        seenAssignments.add(key);
        hierarchyGroups[activityType].push(groupId);
      }
      normalized.push({ groupId, shift, workMode, transportMode, activityType, durationHours, workPeriod:workPeriod?JSON.stringify(workPeriod):'', allocatedHours, activityOrder: Number.isSafeInteger(Number(source.activity_order)) && Number(source.activity_order)>=0 ? Number(source.activity_order) : normalized.length, countInManpower, vehicleId, note: clean(source.note) });
    }
    if (hasHierarchyOverlap(hierarchyGroups.work, projectId) || hasHierarchyOverlap(hierarchyGroups.transport, projectId)) throw appError('Nie można przypisać jednocześnie obszaru nadrzędnego i jego podobszaru dla tego samego rodzaju aktywności');
    if (new Set(normalized.filter(entry => entry.activityType === 'work').map(entry => entry.workMode)).size > 1) throw appError('Pracownik może pracować danego dnia wyłącznie ON albo wyłącznie OFF');
    if (new Set(normalized.filter(entry => entry.activityType === 'work' && entry.allocatedHours !== null).map(entry => entry.allocatedHours)).size > 1) throw appError('Wszystkie obszary tego samego projektu muszą mieć tę samą liczbę przydzielonych godzin');
    if(new Set(normalized.filter(e=>e.activityType==='work').map(e=>e.workPeriod)).size>1) throw appError('Obszary tego samego projektu muszą mieć ten sam przedział pracy i przerwę');
    return normalized;
  }

  function replacePlannerDay(userId, planDate, normalized, currentUser) {
    db.prepare("DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only'").run(activeProjectId(), userId, planDate);
    db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(userId, planDate);
    const insert = db.prepare(`INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    normalized.forEach(entry => insert.run(activeProjectId(), userId, planDate, entry.shift, entry.groupId, entry.workMode, entry.transportMode, entry.durationHours, entry.workPeriod || '', entry.allocatedHours, entry.activityOrder, entry.countInManpower, entry.vehicleId, entry.note, currentUser.id));
    syncPlannerOverlapReview(userId, planDate, currentUser);
  }

  function syncPlannerOverlapReview(userId, planDate, currentUser) {
    const projectIds = all(`SELECT DISTINCT pe.project_id FROM planner_entries pe JOIN projects p ON p.id=pe.project_id AND p.active=1
      WHERE pe.user_id=? AND pe.plan_date=? ORDER BY pe.project_id`, userId, planDate).map(row => Number(row.project_id));
    if (projectIds.length < 2) {
      db.prepare('DELETE FROM planner_overlap_reviews WHERE user_id=? AND plan_date=?').run(userId, planDate);
      return;
    }
    const insert = db.prepare(`INSERT INTO planner_overlap_reviews(project_id,user_id,plan_date,status,requested_by)
      VALUES(?,?,?,'pending',?) ON CONFLICT(project_id,user_id,plan_date) DO UPDATE SET
      status=CASE WHEN planner_overlap_reviews.status='approved' THEN 'approved' ELSE 'pending' END,
      requested_by=excluded.requested_by,updated_at=CURRENT_TIMESTAMP`);
    projectIds.forEach(projectId => insert.run(projectId, userId, planDate, currentUser.id));
  }

  function clearPlannerProjectAssignments(userId, projectId = activeProjectId()) {
    const normalizedUserId = asId(userId);
    const dates = all('SELECT DISTINCT plan_date FROM planner_entries WHERE project_id=? AND user_id=?', projectId, normalizedUserId).map(row => row.plan_date);
    const removed = db.prepare('DELETE FROM planner_entries WHERE project_id=? AND user_id=?').run(projectId, normalizedUserId).changes;
    db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=?').run(projectId, normalizedUserId);
    db.prepare('DELETE FROM planner_overlap_reviews WHERE project_id=? AND user_id=?').run(projectId, normalizedUserId);
    for (const planDate of dates) {
      const remainingProjects = all(`SELECT DISTINCT pe.project_id FROM planner_entries pe JOIN projects p ON p.id=pe.project_id AND p.active=1
        JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1 AND pm.planner_enabled=1
        WHERE pe.user_id=? AND pe.plan_date=? ORDER BY pe.project_id`, normalizedUserId, planDate).map(row => Number(row.project_id));
      db.prepare('DELETE FROM planner_overlap_reviews WHERE user_id=? AND plan_date=?').run(normalizedUserId, planDate);
      if (remainingProjects.length > 1) {
        const insert = db.prepare("INSERT INTO planner_overlap_reviews(project_id,user_id,plan_date,status,requested_by) VALUES(?,?,?,'pending',NULL)");
        remainingProjects.forEach(remainingProjectId => insert.run(remainingProjectId, normalizedUserId, planDate));
      }
    }
    return Number(removed || 0);
  }

  function canManagePlannerProject(currentUser, projectId) {
    if (currentUser?.system_role === 'system_admin' || currentUser?.role === 'system_admin') return true;
    return Boolean(one(`SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1 AND role IN ('moderator','project_admin')`, projectId, asId(currentUser?.id)));
  }

  function cleanupPlannerLocks() {
    db.prepare("DELETE FROM planner_project_locks WHERE datetime(last_activity_at)<datetime('now','-30 minutes')").run();
    db.prepare("DELETE FROM planner_global_locks WHERE datetime(last_activity_at)<datetime('now','-30 minutes')").run();
  }

  function plannerLock(currentUser) {
    cleanupPlannerLocks();
    return one(`SELECT lock.*,u.display_name locked_by_name,
      CAST((julianday('now')-julianday(lock.last_activity_at))*24*60 AS INTEGER) idle_minutes
      FROM planner_project_locks lock JOIN users u ON u.id=lock.locked_by WHERE lock.project_id=?`, activeProjectId());
  }

  function plannerConflictingProjectLocks() {
    cleanupPlannerLocks();
    return all(`SELECT lock.project_id,project.code project_code,lock.locked_by,owner.display_name locked_by_name,
      COUNT(DISTINCT current_membership.user_id) affected_users,
      GROUP_CONCAT(DISTINCT affected.display_name) affected_user_names
      FROM planner_project_locks lock
      JOIN projects project ON project.id=lock.project_id AND project.active=1
      JOIN users owner ON owner.id=lock.locked_by
      JOIN project_memberships locked_membership ON locked_membership.project_id=lock.project_id
        AND locked_membership.active=1 AND locked_membership.planner_enabled=1
      JOIN project_memberships current_membership ON current_membership.user_id=locked_membership.user_id
        AND current_membership.project_id=? AND current_membership.active=1 AND current_membership.planner_enabled=1
      JOIN users affected ON affected.id=current_membership.user_id AND affected.active=1
      WHERE lock.project_id!=?
      GROUP BY lock.project_id,project.code,lock.locked_by,owner.display_name
      ORDER BY project.sort_order,project.code`, activeProjectId(), activeProjectId());
  }

  function checkoutPlanner(currentUser) {
    cleanupPlannerLocks();
    const existing = plannerLock(currentUser);
    if (existing && Number(existing.locked_by) !== Number(currentUser.id)) throw appError(`Planner jest wyewidencjonowany przez: ${existing.locked_by_name}`, 409);
    db.prepare(`INSERT INTO planner_project_locks(project_id,locked_by) VALUES(?,?)
      ON CONFLICT(project_id) DO UPDATE SET last_activity_at=CURRENT_TIMESTAMP`).run(activeProjectId(), currentUser.id);
    return plannerLock(currentUser);
  }

  function checkinPlanner(currentUser, force = false) {
    cleanupPlannerLocks();
    const existing = plannerLock(currentUser);
    if (!existing) return { ok: true };
    const privileged = currentUser?.role === 'system_admin' || currentUser?.role === 'project_admin';
    if (Number(existing.locked_by) !== Number(currentUser.id) && !(force && privileged)) throw appError('Tylko autor blokady, Lider projektu lub Administrator systemu może zaewidencjonować Planner', 403);
    db.prepare('DELETE FROM planner_project_locks WHERE project_id=?').run(activeProjectId());
    db.prepare('DELETE FROM planner_global_locks WHERE locked_by=?').run(Number(existing.locked_by));
    return { ok: true };
  }

  function touchPlannerLock(currentUser) {
    checkoutPlanner(currentUser);
    db.prepare('UPDATE planner_project_locks SET last_activity_at=CURRENT_TIMESTAMP WHERE project_id=? AND locked_by=?').run(activeProjectId(), currentUser.id);
  }

  function touchPlannerGlobalLock(userId, planDate, currentUser) {
    cleanupPlannerLocks();
    const existing = one(`SELECT lock.*,u.display_name locked_by_name FROM planner_global_locks lock JOIN users u ON u.id=lock.locked_by
      WHERE lock.user_id=? AND lock.plan_date=?`, userId, planDate);
    if (existing && Number(existing.locked_by) !== Number(currentUser.id)) throw appError(`Globalne dane tego dnia edytuje: ${existing.locked_by_name}`, 409);
    db.prepare(`INSERT INTO planner_global_locks(user_id,plan_date,locked_by) VALUES(?,?,?)
      ON CONFLICT(user_id,plan_date) DO UPDATE SET last_activity_at=CURRENT_TIMESTAMP`).run(userId, planDate, currentUser.id);
  }

  function plannerSharedUserLock(userId, currentUser) {
    cleanupPlannerLocks();
    return one(`SELECT lock.project_id,lock.locked_by,p.code project_code,u.display_name locked_by_name
      FROM planner_project_locks lock
      JOIN project_memberships membership ON membership.project_id=lock.project_id AND membership.user_id=?
        AND membership.active=1 AND membership.planner_enabled=1
      JOIN projects p ON p.id=lock.project_id AND p.active=1
      JOIN users u ON u.id=lock.locked_by
      WHERE lock.project_id!=?
        AND NOT EXISTS (SELECT 1 FROM planner_project_locks own WHERE own.project_id=? AND (own.locked_at<lock.locked_at OR (own.locked_at=lock.locked_at AND own.project_id<lock.project_id)))
      ORDER BY lock.locked_at,lock.project_id LIMIT 1`, asId(userId), activeProjectId(), activeProjectId());
  }

  function assertPlannerSharedUserUnlocked(userId, currentUser) {
    const lock = plannerSharedUserLock(userId, currentUser);
    if (lock) throw appError(`Plan tej osoby jest wyewidencjonowany w projekcie ${lock.project_code} przez: ${lock.locked_by_name}`, 409);
  }

  function plannerCrossProjectProposal(value) {
    let parsed = [];
    try { parsed = JSON.parse(value || '[]'); } catch { parsed = []; }
    if (Array.isArray(parsed)) return { operation: 'replace', entries: parsed, legacy: true };
    if (!parsed || typeof parsed !== 'object') return { operation: 'replace', entries: [], legacy: true };
    return {
      operation: parsed.operation === 'delete' ? 'delete' : 'replace',
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      legacy: false
    };
  }

  function validatePlannerWorkMode(userId, planDate, projectId, normalized) {
    const modes = new Set(normalized.filter(entry => entry.activityType === 'work').map(entry => entry.workMode));
    all(`SELECT DISTINCT pe.work_mode FROM planner_entries pe
      LEFT JOIN planner_cross_project_requests request ON request.id=pe.cross_project_request_id
      WHERE pe.user_id=? AND pe.plan_date=? AND pe.project_id!=? AND pe.transport_mode!='transport_only'
        AND (request.id IS NULL OR request.status='approved')`, userId, planDate, projectId).forEach(row => modes.add(row.work_mode));
    if (modes.size > 1) throw appError('Nie można łączyć pracy ON i OFF u jednego pracownika tego samego dnia, również pomiędzy projektami');
  }

  function validatePlannerAllocatedHours(userId, planDate, projectId, normalized) {
    const targetWork=normalized.filter(entry=>entry.activityType==='work');
    const rows=all("SELECT project_id,work_mode,allocated_hours FROM planner_entries WHERE user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only' ORDER BY project_id,id",userId,planDate,projectId);
    const projects=new Map();
    for(const row of rows){const current=projects.get(Number(row.project_id))||{mode:row.work_mode,values:new Set()};if(row.allocated_hours!==null)current.values.add(Number(row.allocated_hours));projects.set(Number(row.project_id),current);}
    if(targetWork.length){const values=new Set(targetWork.filter(entry=>entry.allocatedHours!==null).map(entry=>entry.allocatedHours));projects.set(Number(projectId),{mode:targetWork[0].workMode,values});}
    if(![...projects.values()].some(item=>item.values.size)) return;
    if([...projects.values()].some(item=>item.values.size>1)) throw appError('Projekt może mieć tylko jedną wartość przydzielonych godzin na osobę i dzień');
  }

  function validatePlannerRawAllocatedHours(rawPlanId,userId,planDate,projectId,normalized){
    const targetWork=normalized.filter(entry=>entry.activityType==='work');
    const rows=all("SELECT project_id,work_mode,allocated_hours FROM planner_raw_entries WHERE raw_plan_id=? AND user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only' ORDER BY project_id,id",rawPlanId,userId,planDate,projectId);
    const projects=new Map();
    for(const row of rows){const current=projects.get(Number(row.project_id))||{mode:row.work_mode,values:new Set()};if(row.allocated_hours!==null)current.values.add(Number(row.allocated_hours));projects.set(Number(row.project_id),current);}
    if(targetWork.length)projects.set(Number(projectId),{mode:targetWork[0].workMode,values:new Set(targetWork.filter(entry=>entry.allocatedHours!==null).map(entry=>entry.allocatedHours))});
    if(![...projects.values()].some(item=>item.values.size))return;
    if([...projects.values()].some(item=>item.values.size>1))throw appError('Projekt może mieć tylko jedną wartość przydzielonych godzin na osobę i dzień');
  }

  // A person's day is global; edits made from another project must share one comparison baseline.
  function plannerDayState(userId, planDate) {
    const entries = all(`SELECT pe.*,COALESCE(pv.code,'T') vehicle_code,cg.name area_name,p.code project_code FROM planner_entries pe
      JOIN projects p ON p.id=pe.project_id LEFT JOIN planner_vehicles pv ON pv.id=pe.vehicle_id LEFT JOIN controller_groups cg ON cg.id=pe.controller_group_id
      WHERE pe.user_id=? AND pe.plan_date=?
      ORDER BY pe.transport_mode,pe.project_id,pe.id`, userId, planDate).map(row => ({
        project_id: Number(row.project_id),project_code:row.project_code,activity_type: row.transport_mode === 'transport_only' ? 'transport' : 'work',
        area_id: row.controller_group_id ? Number(row.controller_group_id) : null,area: row.area_name || '',work_mode: row.work_mode,
        shift: row.shift,vehicle_id: row.vehicle_id ? Number(row.vehicle_id) : null,vehicle: row.vehicle_code || 'T',note: row.note || '',
        duration_hours:Number(row.duration_hours||0),work_period:row.work_period||'',allocated_hours:row.allocated_hours??null,activity_order:Number(row.activity_order||0),count_in_manpower:Number(row.count_in_manpower)
      }));
    const absence = one('SELECT absence_type,note FROM system_absences WHERE user_id=? AND absence_date=?', userId, planDate) || null;
    const dayComment = one('SELECT comment FROM planner_day_comments WHERE user_id=? AND plan_date=?', userId, planDate)?.comment || '';
    const time_adjustments=all(`SELECT project_id,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note FROM planner_time_adjustments WHERE user_id=? AND plan_date=? ORDER BY project_id`,userId,planDate);
    return { entries, absence, day_comment: dayComment, time_adjustments };
  }

  function plannerStateChanges(before, after) {
    const label = entry => entry.activity_type === 'transport' ? entry.vehicle || 'T' : [entry.project_code || entry.project_id, entry.area || 'bez obszaru', entry.work_mode.toUpperCase(), entry.shift].join(' · ');
    const signature = value => {
      const normalize=item=>Array.isArray(item)?item.map(normalize):item&&typeof item==='object'?Object.fromEntries(Object.entries(item.activity_type?{...item,work_period:item.work_period||''}:item).sort(([a],[b])=>a.localeCompare(b)).map(([key,entry])=>[key,normalize(entry)])):item;
      return JSON.stringify(normalize(value||null));
    };
    const changes = [];
    const beforeEntries = new Map((before.entries || []).map(entry => [label(entry), entry]));
    const afterEntries = new Map((after.entries || []).map(entry => [label(entry), entry]));
    for (const [key, value] of beforeEntries) if (!afterEntries.has(key)) changes.push({ type: 'removed', label: key, from: value });
    for (const [key, value] of afterEntries) {
      if (!beforeEntries.has(key)) changes.push({ type: 'added', label: key, to: value });
      else if (signature(beforeEntries.get(key)) !== signature(value)) changes.push({ type: 'changed', label: key, from: beforeEntries.get(key), to: value });
    }
    if (signature(before.absence) !== signature(after.absence)) changes.push({ type: 'absence', label: 'Nieobecność', from: before.absence, to: after.absence });
    if (before.day_comment !== after.day_comment) changes.push({ type: 'comment', label: 'Komentarz ogólny', from: before.day_comment, to: after.day_comment });
    if(signature(before.time_adjustments||[])!==signature(after.time_adjustments||[]))changes.push({type:'time',label:'Godziny pracy i saldo nadgodzin',from:before.time_adjustments||[],to:after.time_adjustments||[]});
    return changes;
  }

  function recordPlannerDayChange(userId, planDate, before, after, currentUser, projectId = activeProjectId()) {
    const changes = plannerStateChanges(before, after);
    if (!changes.length) return null;
    const hasPlan=day=>Boolean(day.entries?.length||day.absence||day.day_comment||day.time_adjustments?.length);
    const action = !hasPlan(before) ? 'create' : !hasPlan(after) ? 'delete' : 'update';
    const historyId = Number(db.prepare(`INSERT INTO planner_day_history(project_id,user_id,plan_date,action,before_json,after_json,changes_json,changed_by)
      VALUES(?,?,?,?,?,?,?,?)`).run(projectId,userId,planDate,action,JSON.stringify(before),JSON.stringify(after),JSON.stringify(changes),currentUser.id).lastInsertRowid);
    const pending = all(`SELECT queue.id,history.before_json FROM planner_information_queue queue
      LEFT JOIN planner_day_history history ON history.id=queue.history_id
      WHERE queue.project_id=? AND queue.user_id=? AND queue.plan_date=? AND queue.status='pending'
      ORDER BY queue.created_at,queue.id`, projectId, userId, planDate);
    if (pending.length) {
      const baseline = parseJson(pending[0].before_json, before);
      if (!plannerStateChanges(baseline, after).length) {
        db.prepare("DELETE FROM planner_information_queue WHERE project_id=? AND user_id=? AND plan_date=? AND status='pending'").run(projectId,userId,planDate);
      } else {
        db.prepare('UPDATE planner_information_queue SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(pending[0].id);
        if (pending.length > 1) db.prepare(`DELETE FROM planner_information_queue WHERE id IN (${pending.slice(1).map(()=>'?').join(',')})`).run(...pending.slice(1).map(row=>row.id));
      }
    } else db.prepare(`INSERT INTO planner_information_queue(project_id,user_id,plan_date,history_id,status)
      VALUES(?,?,?,?,'pending')`).run(projectId,userId,planDate,historyId);
    return historyId;
  }

  function validatePlannerProjectLimit(userId, planDate, projectId, includesWork) {
    if (!includesWork) return;
    const otherProjects = Number(one(`SELECT COUNT(DISTINCT project_id) count FROM planner_entries
      WHERE user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only'`, userId, planDate, projectId)?.count || 0);
    if (otherProjects >= 3) throw appError('Jedna osoba może być przypisana maksymalnie do 3 projektów jednego dnia');
  }

  function plannerData(fromValue, toValue, currentUser = null) {
    const range = safeDateRange(fromValue, toValue, 366);
    const hierarchy = hierarchyData();
    const groupMap = new Map(hierarchy.groups.map(group => [group.id, group]));
    const projectUsers = plannerProjectUsers();
    const canManageRequirements = ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role);
    const currentPlannerLock = plannerLock(currentUser);
    const sharedUserLocks = canManageRequirements ? all(`SELECT DISTINCT current_membership.user_id,affected.display_name affected_user_name,
      lock.project_id,project.code project_code,lock.locked_by,owner.display_name locked_by_name
      FROM planner_project_locks lock
      JOIN project_memberships locked_membership ON locked_membership.project_id=lock.project_id
        AND locked_membership.active=1 AND locked_membership.planner_enabled=1
      JOIN project_memberships current_membership ON current_membership.user_id=locked_membership.user_id
        AND current_membership.project_id=? AND current_membership.active=1 AND current_membership.planner_enabled=1
      JOIN projects project ON project.id=lock.project_id AND project.active=1
      JOIN users owner ON owner.id=lock.locked_by
      JOIN users affected ON affected.id=current_membership.user_id
      WHERE lock.project_id!=?
        AND NOT EXISTS (SELECT 1 FROM planner_project_locks own WHERE own.project_id=? AND (own.locked_at<lock.locked_at OR (own.locked_at=lock.locked_at AND own.project_id<lock.project_id)))
      ORDER BY project.sort_order,affected.sort_order,affected.display_name`, activeProjectId(), activeProjectId(), activeProjectId()) : [];
    const currentProject = one('SELECT id,code,name,planner_color,planner_short_code FROM projects WHERE id=?', activeProjectId());
    const vehicles = all(`SELECT vehicle.* FROM planner_vehicles vehicle JOIN (
      SELECT MIN(id) id FROM planner_vehicles WHERE active=1 GROUP BY upper(code)
    ) canonical ON canonical.id=vehicle.id ORDER BY vehicle.sort_order,vehicle.code,vehicle.id`);
    const vehicleMap = new Map(vehicles.map(vehicle => [Number(vehicle.id), vehicle]));
    const entries = all(`SELECT pe.*,u.display_name,creator.display_name created_by_name,
      request.status cross_project_status,source.code cross_project_source_code
      FROM planner_entries pe JOIN users u ON u.id=pe.user_id
      JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1
      LEFT JOIN users creator ON creator.id=pe.created_by
      LEFT JOIN planner_cross_project_requests request ON request.id=pe.cross_project_request_id
      LEFT JOIN projects source ON source.id=request.source_project_id
      WHERE pe.project_id=? AND pe.plan_date BETWEEN ? AND ? AND pm.planner_enabled=1 AND pe.transport_mode!='transport_only'
      ORDER BY pe.plan_date,u.sort_order,pe.id`, activeProjectId(), range.from, range.to).map(entry => {
        const area = groupMap.get(Number(entry.controller_group_id));
        const vehicle = vehicleMap.get(Number(entry.vehicle_id));
        return { ...entry, activity_type: entry.transport_mode === 'transport_only' ? 'transport' : 'work', transport_code: vehicle?.code || 'T', vehicle_registration: vehicle?.registration_number || '', project_code: currentProject?.code || '', project_short_code: currentProject?.planner_short_code || String(currentProject?.code || '').slice(0, 6), project_name: currentProject?.name || '', project_color: currentProject?.planner_color || '#2563eb', is_current_project: true, area_name: area?.name || '', area_path: area?.path_label || '', area_depth: area?.depth || 0, root_area_id: area?.root_group_id || null };
      });
    const crossProjectVisibility = {
      sql: 'AND EXISTS(SELECT 1 FROM project_memberships current_pm WHERE current_pm.project_id=? AND current_pm.user_id=pe.user_id AND current_pm.active=1 AND current_pm.planner_enabled=1)',
      params: [activeProjectId()]
    };
    const crossProjectEntries = all(`SELECT pe.*,u.display_name,creator.display_name created_by_name,p.code project_code,p.planner_short_code project_short_code,p.name project_name,p.planner_color project_color,
      COALESCE(pv.code,'T') transport_code,COALESCE(pv.registration_number,'') vehicle_registration,
      request.status cross_project_status,source.code cross_project_source_code
      FROM planner_entries pe JOIN users u ON u.id=pe.user_id
      JOIN projects p ON p.id=pe.project_id AND p.active=1
      JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1
      LEFT JOIN users creator ON creator.id=pe.created_by
      LEFT JOIN planner_vehicles pv ON pv.id=pe.vehicle_id
      LEFT JOIN planner_cross_project_requests request ON request.id=pe.cross_project_request_id
      LEFT JOIN projects source ON source.id=request.source_project_id
      WHERE pe.project_id!=? AND pe.plan_date BETWEEN ? AND ? AND pm.planner_enabled=1 AND pe.transport_mode!='transport_only'
      ${crossProjectVisibility.sql}
      ORDER BY pe.plan_date,u.sort_order,p.sort_order,pe.id`, activeProjectId(), range.from, range.to, ...crossProjectVisibility.params).map(entry => {
        const otherHierarchy = hierarchyData(entry.project_id);
        const area = otherHierarchy.groups.find(group => group.id === Number(entry.controller_group_id));
        return { ...entry, activity_type: entry.transport_mode === 'transport_only' ? 'transport' : 'work', transport_code: entry.transport_code || 'T', vehicle_registration: entry.vehicle_registration || '', is_current_project: false, area_name: area?.name || '', area_path: area?.path_label || '', area_depth: area?.depth || 0, root_area_id: area?.root_group_id || null };
      });
    const currentUserIds = projectUsers.map(user => Number(user.id));
    const globalTransports = currentUserIds.length ? all(`SELECT pe.*,u.display_name,creator.display_name created_by_name,
      COALESCE(pv.code,'T') transport_code,COALESCE(pv.registration_number,'') vehicle_registration
      FROM planner_entries pe JOIN users u ON u.id=pe.user_id LEFT JOIN users creator ON creator.id=pe.created_by
      LEFT JOIN planner_vehicles pv ON pv.id=pe.vehicle_id
      WHERE pe.transport_mode='transport_only' AND pe.user_id IN (${currentUserIds.map(() => '?').join(',')})
        AND pe.plan_date BETWEEN ? AND ? ORDER BY pe.plan_date,u.sort_order,pe.id`, ...currentUserIds, range.from, range.to).map(entry => ({
          ...entry, project_id: activeProjectId(), storage_project_id: entry.project_id, activity_type: 'transport', transport_code: entry.transport_code || 'T',
          project_code: currentProject?.code || '', project_short_code: currentProject?.planner_short_code || String(currentProject?.code || '').slice(0, 6),
          project_name: currentProject?.name || '', project_color: currentProject?.planner_color || '#2563eb', is_current_project: true,
          area_name: '', area_path: '', area_depth: 0, root_area_id: null
        })) : [];
    entries.push(...globalTransports);
    const holidays = all('SELECT * FROM system_holidays WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date', range.from, range.to);
    const timeAdjustments = all(`SELECT * FROM planner_time_adjustments
      WHERE project_id=? AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id`, activeProjectId(), range.from, range.to);
    const absences = all(`SELECT pa.*,u.display_name FROM system_absences pa JOIN users u ON u.id=pa.user_id
      JOIN project_memberships current_pm ON current_pm.user_id=pa.user_id AND current_pm.project_id=? AND current_pm.active=1 AND current_pm.planner_enabled=1
      WHERE pa.absence_date BETWEEN ? AND ? ORDER BY pa.absence_date,u.sort_order,u.display_name`, activeProjectId(), range.from, range.to);
    const overlapVisibility = canManageRequirements ? { sql: '', params: [] } : { sql: 'AND por.user_id=?', params: [Number(currentUser?.id || 0)] };
    const overlapReviews = all(`SELECT por.*,u.display_name,decider.display_name decided_by_name,
      GROUP_CONCAT(DISTINCT p.code) other_project_codes
      FROM planner_overlap_reviews por JOIN users u ON u.id=por.user_id
      LEFT JOIN users decider ON decider.id=por.decided_by
      LEFT JOIN planner_entries pe ON pe.user_id=por.user_id AND pe.plan_date=por.plan_date AND pe.project_id!=por.project_id
      LEFT JOIN projects p ON p.id=pe.project_id AND p.active=1
      WHERE por.project_id=? AND por.plan_date BETWEEN ? AND ? ${overlapVisibility.sql}
      GROUP BY por.project_id,por.user_id,por.plan_date ORDER BY por.plan_date,u.sort_order,u.display_name`, activeProjectId(), range.from, range.to, ...overlapVisibility.params);
    const decorateUser = user => {
      const areaIds = [...new Set(entries.filter(entry => Number(entry.user_id) === Number(user.id) && entry.transport_mode !== 'transport_only')
        .map(entry => Number(entry.controller_group_id)).filter(Boolean))];
      return { ...user, planned_area_ids: areaIds, planned_areas: areaIds.map(id => groupMap.get(id)?.path_label).filter(Boolean).join(', ') };
    };
    const users = projectUsers.map(decorateUser);
    const work = all(`SELECT user_id,work_date,SUM(tasks) tasks,SUM(points) points,SUM(statuses) statuses,SUM(notes) notes FROM (
      SELECT ta.user_id,COALESCE(t.start_date,t.due_date,date(t.created_at)) work_date,COUNT(DISTINCT t.id) tasks,0 points,0 statuses,0 notes
        FROM task_assignees ta JOIN tasks t ON t.id=ta.task_id AND t.project_id=ta.project_id
        WHERE ta.project_id=? AND COALESCE(t.start_date,t.due_date,date(t.created_at)) BETWEEN ? AND ? GROUP BY ta.user_id,work_date
      UNION ALL SELECT p.owner_user_id,COALESCE(p.start_date,p.due_date,p.reminder_date,date(p.created_at)),0,COUNT(DISTINCT p.id),0,0
        FROM open_points p WHERE p.project_id=? AND p.owner_user_id IS NOT NULL AND COALESCE(p.start_date,p.due_date,p.reminder_date,date(p.created_at)) BETWEEN ? AND ? GROUP BY p.owner_user_id,2
      UNION ALL SELECT sa.user_id,COALESCE(s.checked_on,date(s.created_at)),0,0,COUNT(DISTINCT s.id),0
        FROM status_assignees sa JOIN status_items s ON s.id=sa.status_id AND s.project_id=sa.project_id
        WHERE sa.project_id=? AND COALESCE(s.checked_on,date(s.created_at)) BETWEEN ? AND ? GROUP BY sa.user_id,2
      UNION ALL SELECT n.created_by,n.note_date,0,0,0,COUNT(DISTINCT n.id)
        FROM daily_notes n WHERE n.project_id=? AND n.created_by IS NOT NULL AND n.note_date BETWEEN ? AND ? GROUP BY n.created_by,n.note_date
      ) GROUP BY user_id,work_date`,
      activeProjectId(), range.from, range.to, activeProjectId(), range.from, range.to,
      activeProjectId(), range.from, range.to, activeProjectId(), range.from, range.to).map(row => ({ ...row, tasks: Number(row.tasks), points: Number(row.points), statuses: Number(row.statuses), notes: Number(row.notes) }));
    const summarizePlannerEntries = source => {
      const byDate = new Map();
      source.forEach(entry => { if (!byDate.has(entry.plan_date)) byDate.set(entry.plan_date, []); });
      source.filter(entry => Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only').forEach(entry => {
        byDate.get(entry.plan_date).push(entry);
      });
      return [...byDate.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([planDate, dayEntries]) => ({
        plan_date: planDate,
        headcount: new Set(dayEntries.map(entry => Number(entry.user_id))).size,
        online_headcount: new Set(dayEntries.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => Number(entry.user_id))).size,
        offline_headcount: new Set(dayEntries.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'offline').map(entry => Number(entry.user_id))).size,
        transport_only: source.filter(entry => entry.plan_date === planDate && entry.transport_mode === 'transport_only').length,
        transport_work: dayEntries.filter(entry => entry.transport_mode === 'transport_work').length
      }));
    };
    const visiblePlannerEntries = [...entries, ...crossProjectEntries];
    const summary = summarizePlannerEntries(visiblePlannerEntries);
    const requirements = canManageRequirements ? all(`SELECT pr.*,cg.name area_name FROM planner_requirements pr
      JOIN controller_groups cg ON cg.id=pr.controller_group_id
      WHERE pr.project_id=? AND pr.plan_date BETWEEN ? AND ? ORDER BY pr.plan_date,cg.sort_order,pr.work_mode`, activeProjectId(), range.from, range.to).map(row => {
        const area = groupMap.get(Number(row.controller_group_id));
        return { ...row, area_path: area?.path_label || row.area_name, root_area_id: area?.root_group_id || row.controller_group_id };
      }) : [];
    const projectRequirements = canManageRequirements ? all(`SELECT * FROM planner_project_requirements
      WHERE project_id=? AND plan_date BETWEEN ? AND ? ORDER BY plan_date,work_mode`, activeProjectId(), range.from, range.to) : [];
    const currentDate = new Date().toISOString().slice(0, 10);
    const area_summary = hierarchy.groups.filter(group => !group.parent_id).map(group => {
      const descendants = new Set(groupDescendantIds(group.id));
      const related = entries.filter(entry => Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only' && (entry.controller_group_id ? descendants.has(Number(entry.controller_group_id)) : true));
      const todayRelated = related.filter(entry => entry.plan_date === new Date().toISOString().slice(0, 10));
      const unique = values => new Set(values).size;
      return {
        id: group.id, name: group.name, path_label: group.path_label,
        today_people: unique(todayRelated.map(entry => entry.user_id)),
        today_online_people: unique(todayRelated.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => entry.user_id)),
        today_offline_people: unique(todayRelated.filter(entry => entry.work_mode === 'offline').map(entry => entry.user_id)),
        assignments: unique(related.map(entry => `${entry.user_id}:${entry.plan_date}`)),
        people: unique(related.map(entry => entry.user_id)),
        online_assignments: unique(related.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => `${entry.user_id}:${entry.plan_date}`)),
        offline_assignments: unique(related.filter(entry => entry.work_mode === 'offline').map(entry => `${entry.user_id}:${entry.plan_date}`)),
        online_people: unique(related.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => entry.user_id)),
        offline_people: unique(related.filter(entry => entry.work_mode === 'offline').map(entry => entry.user_id)),
        today_online_required: Number(requirements.find(row => row.plan_date === currentDate && row.work_mode === 'online' && Number(row.controller_group_id) === Number(group.id))?.required_count || 0),
        today_offline_required: Number(requirements.find(row => row.plan_date === currentDate && row.work_mode === 'offline' && Number(row.controller_group_id) === Number(group.id))?.required_count || 0)
      };
    });
    const shift_summary = all(`SELECT pe.shift,COUNT(DISTINCT pe.user_id||':'||pe.plan_date) assignments FROM planner_entries pe
      JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1
      WHERE pe.project_id=? AND pe.plan_date BETWEEN ? AND ? AND pe.transport_mode!='transport_only' AND pe.count_in_manpower=1 GROUP BY pe.shift ORDER BY assignments DESC`, activeProjectId(), range.from, range.to);
    const manpowerEntries = visiblePlannerEntries.filter(entry => Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only');
    const todayEntries = manpowerEntries.filter(entry => entry.plan_date === currentDate);
    const uniquePeople = list => new Set(list.map(entry => entry.user_id)).size;
    const mode_summary = {
      today_online: uniquePeople(todayEntries.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online')),
      today_offline: uniquePeople(todayEntries.filter(entry => entry.work_mode === 'offline')),
      range_online: uniquePeople(manpowerEntries.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online')),
      range_offline: uniquePeople(manpowerEntries.filter(entry => entry.work_mode === 'offline')),
      online_planned_days: new Set(manpowerEntries.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => `${entry.user_id}:${entry.plan_date}`)).size,
      offline_planned_days: new Set(manpowerEntries.filter(entry => entry.work_mode === 'offline').map(entry => `${entry.user_id}:${entry.plan_date}`)).size
    };
    const area_day_summary = hierarchy.groups.filter(group => !group.parent_id).map(group => {
      const descendants = new Set(groupDescendantIds(group.id));
      return {
        id: group.id, name: group.name, path_label: group.path_label,
        days: range.days ? Array.from({ length: range.days }, (_, index) => {
          const date = new Date(`${range.from}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + index); const value = date.toISOString().slice(0, 10);
          const related = entries.filter(entry => Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only' && entry.plan_date === value && (entry.controller_group_id ? descendants.has(Number(entry.controller_group_id)) : true));
          const required = requirements.filter(row => row.plan_date === value && Number(row.controller_group_id) === Number(group.id));
          return {
            date: value,
            online: new Set(related.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online').map(entry => entry.user_id)).size,
            offline: new Set(related.filter(entry => entry.work_mode === 'offline').map(entry => entry.user_id)).size,
            online_required: required.filter(row => row.work_mode === 'online').reduce((sum, row) => sum + Number(row.required_count || 0), 0),
            offline_required: required.filter(row => row.work_mode === 'offline').reduce((sum, row) => sum + Number(row.required_count || 0), 0)
          };
        }) : []
      };
    });
    const relatedRequirementProjectIds = canManageRequirements ? [...new Set([activeProjectId(), ...all(`SELECT DISTINCT target_pm.project_id id
      FROM project_memberships current_pm
      JOIN project_memberships target_pm ON target_pm.user_id=current_pm.user_id AND target_pm.active=1 AND target_pm.planner_enabled=1
      JOIN projects target ON target.id=target_pm.project_id AND target.active=1
      WHERE current_pm.project_id=? AND current_pm.active=1 AND current_pm.planner_enabled=1
      ORDER BY target_pm.project_id`, activeProjectId()).map(row => Number(row.id))])]
      : [...new Set([activeProjectId(), ...visiblePlannerEntries.filter(entry => entry.transport_mode !== 'transport_only').map(entry => Number(entry.project_id)).filter(Boolean)])];
    const requirementProjectPlaceholders = relatedRequirementProjectIds.map(() => '?').join(',');
    const allRelatedRequirements = canManageRequirements && requirementProjectPlaceholders ? all(`SELECT pr.* FROM planner_requirements pr
      WHERE pr.project_id IN (${requirementProjectPlaceholders}) AND pr.plan_date BETWEEN ? AND ? ORDER BY pr.project_id,pr.plan_date,pr.controller_group_id,pr.work_mode`, ...relatedRequirementProjectIds, range.from, range.to) : requirements;
    const allRelatedEntries = canManageRequirements && requirementProjectPlaceholders ? all(`SELECT pe.* FROM planner_entries pe
      JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1 AND pm.planner_enabled=1
      WHERE pe.project_id IN (${requirementProjectPlaceholders}) AND pe.plan_date BETWEEN ? AND ? ORDER BY pe.project_id,pe.plan_date,pe.user_id,pe.id`, ...relatedRequirementProjectIds, range.from, range.to) : visiblePlannerEntries;
    const allRelatedProjectRequirements = canManageRequirements && requirementProjectPlaceholders ? all(`SELECT * FROM planner_project_requirements
      WHERE project_id IN (${requirementProjectPlaceholders}) AND plan_date BETWEEN ? AND ? ORDER BY project_id,plan_date,work_mode`, ...relatedRequirementProjectIds, range.from, range.to) : projectRequirements;
    const requirementProjects = relatedRequirementProjectIds.map(projectId => {
      const project = one('SELECT id,code,name,planner_color,planner_short_code FROM projects WHERE id=? AND active=1', projectId);
      const sharedUserCount = Number(one(`SELECT COUNT(DISTINCT current_pm.user_id) count FROM project_memberships current_pm
        JOIN project_memberships target_pm ON target_pm.user_id=current_pm.user_id AND target_pm.project_id=? AND target_pm.active=1 AND target_pm.planner_enabled=1
        WHERE current_pm.project_id=? AND current_pm.active=1 AND current_pm.planner_enabled=1`, projectId, activeProjectId())?.count || 0);
      const projectHierarchy = hierarchyData(projectId);
      const projectRequirements = allRelatedRequirements.filter(row => Number(row.project_id) === Number(projectId));
      const projectTotals = allRelatedProjectRequirements.filter(row => Number(row.project_id) === Number(projectId));
      const projectEntries = allRelatedEntries.filter(row => Number(row.project_id) === Number(projectId) && row.transport_mode !== 'transport_only' && Number(row.count_in_manpower) !== 0);
      const visibleProjectEntries = visiblePlannerEntries.filter(row => Number(row.project_id) === Number(projectId));
      const roots = projectHierarchy.groups.filter(group => !group.parent_id).map(group => {
        const descendants = new Set(projectHierarchy.groups.filter(candidate => candidate.path_names.slice(0, group.path_names.length).join('\u0000') === group.path_names.join('\u0000')).map(candidate => Number(candidate.id)));
        return {
          id: group.id, name: group.name, path_label: group.path_label,
          days: Array.from({ length: range.days }, (_, index) => {
            const date = new Date(`${range.from}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + index); const value = date.toISOString().slice(0, 10);
            const related = projectEntries.filter(entry => entry.plan_date === value && (entry.controller_group_id ? descendants.has(Number(entry.controller_group_id)) : true));
            const required = projectRequirements.filter(row => row.plan_date === value && Number(row.controller_group_id) === Number(group.id));
            return { date: value,
              online: new Set(related.filter(entry => entry.work_mode === 'online').map(entry => entry.user_id)).size,
              offline: new Set(related.filter(entry => entry.work_mode === 'offline').map(entry => entry.user_id)).size,
              online_required: required.filter(row => row.work_mode === 'online').reduce((sum, row) => sum + Number(row.required_count || 0), 0),
              offline_required: required.filter(row => row.work_mode === 'offline').reduce((sum, row) => sum + Number(row.required_count || 0), 0) };
          })
        };
      });
      const projectSummary = summarizePlannerEntries(visibleProjectEntries).map(day => ({ ...day,
        online_required: Number(projectTotals.find(row => row.plan_date === day.plan_date && row.work_mode === 'online')?.required_count || 0),
        offline_required: Number(projectTotals.find(row => row.plan_date === day.plan_date && row.work_mode === 'offline')?.required_count || 0)
      }));
      for (let index = 0; index < range.days; index += 1) {
        const date = new Date(`${range.from}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + index); const value = date.toISOString().slice(0,10);
        if (!projectSummary.some(day => day.plan_date === value) && projectTotals.some(row => row.plan_date === value)) projectSummary.push({ plan_date:value,headcount:0,online_headcount:0,offline_headcount:0,transport_only:0,transport_work:0,
          online_required:Number(projectTotals.find(row => row.plan_date===value && row.work_mode==='online')?.required_count||0),offline_required:Number(projectTotals.find(row => row.plan_date===value && row.work_mode==='offline')?.required_count||0) });
      }
      return { ...project, planner_short_code: project?.planner_short_code || String(project?.code || '').slice(0, 6), shared_user_count: sharedUserCount, can_manage: canManagePlannerProject(currentUser, projectId), areas: canManageRequirements ? projectHierarchy.groups : [], requirements: projectRequirements, project_requirements: projectTotals, area_day_summary: canManageRequirements ? roots : [], summary: projectSummary.sort((a,b)=>a.plan_date.localeCompare(b.plan_date)) };
    }).filter(project => project.id && (Number(project.id) === Number(activeProjectId()) || (project.summary || []).some(day => Number(day.headcount) > 0)));
    let timeDetails = null;
    if (canManageRequirements) {
      const plannerUserIds = projectUsers.map(user => Number(user.id)).filter(Boolean);
      const plannerUserPlaceholders = plannerUserIds.map(() => '?').join(',');
      const historicalStarts = [
        plannerUserIds.length ? one(`SELECT MIN(pe.plan_date) value FROM planner_entries pe
          JOIN projects p ON p.id=pe.project_id AND p.active=1
          JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1 AND pm.planner_enabled=1
          WHERE pe.user_id IN (${plannerUserPlaceholders})`, ...plannerUserIds)?.value : null,
        one(`SELECT MIN(sa.absence_date) value FROM system_absences sa JOIN project_memberships pm ON pm.user_id=sa.user_id
          WHERE pm.project_id=? AND pm.active=1`, activeProjectId())?.value,
        one('SELECT MIN(plan_date) value FROM planner_time_adjustments WHERE project_id=?', activeProjectId())?.value
      ].filter(Boolean).sort();
      const calculationFrom = historicalStarts[0] && historicalStarts[0] < range.from ? historicalStarts[0] : range.from;
      const calculationRange = safeDateRange(calculationFrom, range.to, 7305);
      const calculationEntries = plannerUserIds.length ? all(`SELECT pe.*,p.code project_code,p.name project_name,p.planner_color project_color
        FROM planner_entries pe
        JOIN projects p ON p.id=pe.project_id AND p.active=1
        JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1 AND pm.planner_enabled=1
        WHERE pe.user_id IN (${plannerUserPlaceholders}) AND pe.plan_date BETWEEN ? AND ?
        ORDER BY pe.plan_date,pe.user_id,p.sort_order,pe.id`, ...plannerUserIds, calculationFrom, range.to) : [];
      const calculationAbsences = calculationFrom === range.from ? absences : all(`SELECT sa.* FROM system_absences sa
        JOIN project_memberships pm ON pm.user_id=sa.user_id AND pm.project_id=? AND pm.active=1
        WHERE sa.absence_date BETWEEN ? AND ? ORDER BY sa.absence_date,sa.user_id`, activeProjectId(), calculationFrom, range.to);
      const calculationHolidays = calculationFrom === range.from ? holidays : all(`SELECT * FROM system_holidays
        WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date`, calculationFrom, range.to);
      const calculationAdjustments = calculationFrom === range.from ? timeAdjustments : all(`SELECT * FROM planner_time_adjustments
        WHERE project_id=? AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id`, activeProjectId(), calculationFrom, range.to);
      timeDetails = plannerTimeCalculation(calculationRange, projectUsers, calculationEntries, calculationAbsences, calculationHolidays, calculationAdjustments, range);
    }
    const annotations = calendarAnnotationRows().filter(item => item.end_date >= range.from && item.start_date <= range.to);
    const requestSelect = `SELECT request.*,source.code source_project_code,source.name source_project_name,
      target.code target_project_code,target.name target_project_name,u.display_name,requester.display_name requested_by_name,
      decider.display_name decided_by_name,
      EXISTS(SELECT 1 FROM planner_entries linked WHERE linked.cross_project_request_id=request.id AND linked.transport_mode='transport_only') includes_transport,
      (SELECT COUNT(*) FROM planner_entries linked WHERE linked.cross_project_request_id=request.id) linked_entry_count
      FROM planner_cross_project_requests request
      JOIN projects source ON source.id=request.source_project_id
      JOIN projects target ON target.id=request.target_project_id
      JOIN users u ON u.id=request.user_id
      LEFT JOIN users requester ON requester.id=request.requested_by
      LEFT JOIN users decider ON decider.id=request.decided_by`;
    const incomingCrossProjectRequests = canManageRequirements ? all(`${requestSelect}
      WHERE request.target_project_id=? AND request.status='pending' ORDER BY request.plan_date,u.sort_order,request.id`, activeProjectId()) : [];
    const outgoingCrossProjectRequests = canManageRequirements ? all(`${requestSelect}
      WHERE request.source_project_id=? AND request.status='pending' ORDER BY request.plan_date,u.sort_order,request.id`, activeProjectId()) : [];
    const pendingCrossProjectRequests = [...incomingCrossProjectRequests, ...outgoingCrossProjectRequests];
    const proposedEntries = pendingCrossProjectRequests.flatMap(request => {
      const payload = plannerCrossProjectProposal(request.entries_json);
      if (payload.operation === 'delete') return [];
      const proposal = payload.entries;
      const projectId = Number(request.target_project_id); const project = one('SELECT id,code,name,planner_color,planner_short_code FROM projects WHERE id=?', projectId);
      const proposalHierarchy = hierarchyData(projectId); const groups = new Map(proposalHierarchy.groups.map(group => [Number(group.id),group]));
      return proposal.map((entry,index) => { const area = groups.get(Number(entry.controller_group_id)); return {
        ...entry,id:`proposal-${request.id}-${index}`,request_id:request.id,project_id:projectId,user_id:request.user_id,display_name:request.display_name,
        plan_date:request.plan_date,activity_type:'work',transport_mode:'none',duration_hours:0,cross_project_status:'pending',is_proposal:true,
        project_code:project?.code || '',project_short_code:project?.planner_short_code || String(project?.code || '').slice(0,6),project_name:project?.name || '',project_color:project?.planner_color || '#2563eb',
        is_current_project:projectId === activeProjectId(),area_name:area?.name || '',area_path:area?.path_label || '',area_depth:area?.depth || 0,root_area_id:area?.root_group_id || null
      }; });
    });
    const proposalKeys = new Set(proposedEntries.map(entry => `${entry.project_id}:${entry.user_id}:${entry.plan_date}`));
    const deletionRequests = new Map(pendingCrossProjectRequests.map(request => [
      `${request.target_project_id}:${request.user_id}:${request.plan_date}`,
      plannerCrossProjectProposal(request.entries_json).operation === 'delete' ? request : null
    ]).filter(([, request]) => request));
    [...entries,...crossProjectEntries].forEach(entry => { if (entry.transport_mode !== 'transport_only' && proposalKeys.has(`${entry.project_id}:${entry.user_id}:${entry.plan_date}`)) entry.superseded_by_proposal = true; });
    [...entries,...crossProjectEntries].forEach(entry => {
      const request = deletionRequests.get(`${entry.project_id}:${entry.user_id}:${entry.plan_date}`);
      if (entry.transport_mode === 'transport_only' || !request) return;
      entry.superseded_by_proposal = true;
      entry.pending_delete_request_id = request.id;
      entry.pending_delete = true;
    });
    const assignmentWorkSettings=new Map();if(canManageRequirements)for(const row of all(`SELECT project_id,key,value FROM settings WHERE key IN (${SHIFT_SETTING_KEYS.map(()=>'?').join(',')})`,...SHIFT_SETTING_KEYS)){if(!assignmentWorkSettings.has(row.project_id))assignmentWorkSettings.set(row.project_id,{});assignmentWorkSettings.get(row.project_id)[row.key]=row.value;}
    const assignmentProjects = canManageRequirements ? all('SELECT id,code,name,planner_color,planner_short_code FROM projects WHERE active=1 ORDER BY sort_order,name,id').map(project => ({
      ...project,
      can_manage: canManagePlannerProject(currentUser, project.id),
      work_settings: assignmentWorkSettings.get(project.id)||{},
      eligible_user_ids: all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1 AND planner_enabled=1 ORDER BY user_id', project.id).map(row => Number(row.user_id)),
      areas: hierarchyData(project.id).groups.map(group => ({ id: group.id, name: group.name, path_label: group.path_label, depth: group.depth })),
      shifts: all("SELECT value FROM options WHERE project_id=? AND kind='shift' AND active=1 ORDER BY sort_order,id", project.id).map(row => row.value),
      vehicles: vehicles.map(({ id,code,registration_number }) => ({ id,code,registration_number }))
    })) : [];
    const dayComments = all(`SELECT comment.* FROM planner_day_comments comment JOIN project_memberships pm ON pm.user_id=comment.user_id
      WHERE pm.project_id=? AND pm.active=1 AND pm.planner_enabled=1 AND comment.plan_date BETWEEN ? AND ?`, activeProjectId(), range.from, range.to);
    const historyVisibility = canManageRequirements ? { sql:'',params:[] } : { sql:'AND user_id=?',params:[Number(currentUser?.id||0)] };
    const historyCounts = all(`SELECT user_id,plan_date,COUNT(*) history_count FROM planner_day_history
      WHERE project_id=? AND plan_date BETWEEN ? AND ? ${historyVisibility.sql} GROUP BY user_id,plan_date`, activeProjectId(), range.from, range.to,...historyVisibility.params);
    const informationQueue = canManageRequirements ? all(`SELECT queue.*,u.display_name,actor.display_name informed_by_name FROM planner_information_queue queue
      JOIN users u ON u.id=queue.user_id LEFT JOIN users actor ON actor.id=queue.informed_by
      WHERE queue.project_id=? AND (queue.status='pending' OR queue.plan_date BETWEEN ? AND ?)
      ORDER BY queue.status,queue.plan_date,u.sort_order,queue.id`, activeProjectId(), range.from, range.to) : [];
    const defaultWorkHours = {
      online: Number(one("SELECT value FROM system_settings WHERE key='planner_online_hours'")?.value || 10.5),
      offline: Number(one("SELECT value FROM system_settings WHERE key='planner_offline_hours'")?.value || 8)
    };
    return { ...range, users, entries, cross_project_entries: crossProjectEntries, proposed_entries: proposedEntries, incoming_cross_project_requests: incomingCrossProjectRequests, outgoing_cross_project_requests: outgoingCrossProjectRequests, assignment_projects: assignmentProjects, requirement_projects: requirementProjects, absences, day_comments: dayComments, history_counts: historyCounts, information_queue: informationQueue, planner_lock: currentPlannerLock, shared_user_locks: sharedUserLocks, holidays, annotations, overlap_reviews: overlapReviews, time_adjustments: canManageRequirements ? timeAdjustments : [], work, summary, area_summary, area_day_summary, shift_summary, mode_summary, areas: hierarchy.groups, vehicles, requirements, project_requirements: projectRequirements, time_details: timeDetails, default_work_hours: defaultWorkHours, can_manage_requirements: canManageRequirements, can_manage_time: canManageRequirements };
  }

  function plannerTimeCalculation(range, users, entries, absences, holidays, adjustments = [], visibleRange = range) {
    const settingNumber = (key, fallback) => {
      const value = Number(one('SELECT value FROM system_settings WHERE key=?', key)?.value);
      return Number.isFinite(value) ? value : fallback;
    };
    const onlineHours = settingNumber('planner_online_hours', 10.5);
    const offlineHours = settingNumber('planner_offline_hours', 8);
    const baseHours = settingNumber('planner_base_hours', 8);
    const weekdayMultiplier = settingNumber('planner_weekday_multiplier', 1.5);
    const saturdayMultiplier = settingNumber('planner_saturday_multiplier', 1.5);
    const sundayHolidayMultiplier = settingNumber('planner_sunday_holiday_multiplier', 2);
    const timeOffDebit = settingNumber('planner_time_off_debit', 8);
    const nightSettings=Object.fromEntries(all('SELECT key,value FROM system_settings').map(row=>[row.key,row.value]));
    const periodSettings=new Map();for(const row of all("SELECT project_id,key,value FROM settings WHERE key LIKE 'planner_%'")){if(!periodSettings.has(row.project_id))periodSettings.set(row.project_id,{});periodSettings.get(row.project_id)[row.key]=row.value;}
    const holidayDates = new Set(holidays.map(item => item.holiday_date));
    const entryMap = new Map();
    for (const entry of entries) {
      const key = `${entry.user_id}:${entry.plan_date}`;
      if (!entryMap.has(key)) entryMap.set(key, []);
      entryMap.get(key).push(entry);
    }
    const absenceMap = new Map(absences.map(item => [`${item.user_id}:${item.absence_date}`, item]));
    const adjustmentMap = new Map(adjustments.map(item => [`${item.user_id}:${item.plan_date}`, item]));
    const days = Array.from({ length: range.days }, (_, index) => {
      const date = new Date(`${range.from}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + index); return date.toISOString().slice(0, 10);
    });
    const allDetails = [];
    for (const user of users) for (const date of days) {
      const absence = absenceMap.get(`${user.id}:${date}`);
      const adjustment = adjustmentMap.get(`${user.id}:${date}`) || {};
      const dayEntries = entryMap.get(`${user.id}:${date}`) || [];
      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
      const holiday = holidayDates.has(date);
      const isSaturday = weekday === 6;
      const isSunday = weekday === 0;
      const isWorkingDay = !isSaturday && !isSunday && !holiday;
      const workEntries = dayEntries.filter(item => item.transport_mode !== 'transport_only');
      const projectAllocations=new Map();
      for(const entry of workEntries)if(!projectAllocations.has(Number(entry.project_id)))projectAllocations.set(Number(entry.project_id),entry.allocated_hours==null?null:Number(entry.allocated_hours));
      const explicitHours=[...projectAllocations.values()].filter(value=>value!==null).reduce((sum,value)=>sum+value,0);
      const fullyAllocated=workEntries.length>0&&[...projectAllocations.values()].every(value=>value!==null);
      const travelHours = dayEntries.filter(item => item.transport_mode === 'transport_only')
        .reduce((sum, item) => sum + Math.max(0, Number(item.duration_hours || 0)), 0);
      let actual = 0; let credited = 0; let overtimeRaw = 0; let overtimeWeighted = 0; let label = '';
      if (absence?.absence_type === 'time_off') {
        const debit = isWorkingDay ? timeOffDebit : 0;
        overtimeRaw = debit ? -debit : 0; overtimeWeighted = overtimeRaw; label = 'Wolne z nadgodzin';
      } else if (absence?.absence_type === 'vacation') {
        credited = isWorkingDay ? baseHours : 0; label = 'Urlop';
      } else if (dayEntries.length) {
        if (!workEntries.length) {
          label = `T · Podróż służbowa${travelHours ? ` · ${formatTransportDuration(travelHours)}` : ''}`;
        } else {
          actual = fullyAllocated?explicitHours:Math.max(explicitHours,workEntries.some(item => item.work_mode === 'online') ? onlineHours : offlineHours);
          label = workEntries.some(item => item.work_mode === 'online') ? 'ON' : 'OFF';
          if (travelHours) {
            label += ` + T ${formatTransportDuration(travelHours)}`;
          }
        }
      }
      // Legacy duration and daily overtime corrections are archival only.
      // Work is calculated from activities; only end-of-day balances can be overridden.
      const actualAdjustment = 0;
      const manualStart = null, manualEnd = null;
      if (!absence && actual > 0) {
        if (!label) label = 'Korekta';
        if (isSunday || holiday) { overtimeRaw = actual; overtimeWeighted = actual * sundayHolidayMultiplier; }
        else if (isSaturday) { overtimeRaw = actual; overtimeWeighted = actual * saturdayMultiplier; }
        else { overtimeRaw = Math.max(0, actual - baseHours); overtimeWeighted = overtimeRaw * weekdayMultiplier; }
      } else if (!absence && !dayEntries.length && isWorkingDay) {
        overtimeRaw = -timeOffDebit;
        overtimeWeighted = -timeOffDebit;
        label = 'Brak planu · dzień wolny';
      }
      let nightHours=0,nightOvertimeHours=0;
      const timedProjects=new Map();for(const entry of workEntries)if(!timedProjects.has(Number(entry.project_id)))timedProjects.set(Number(entry.project_id),entry);
      if(!absence&&actual>0&&timedProjects.size&&[...timedProjects.values()].some(entry=>Boolean(entry.work_period))){
        const multiplier=(isSunday||holiday)?sundayHolidayMultiplier:isSaturday?saturdayMultiplier:weekdayMultiplier;
        const missing=[...timedProjects.values()].filter(e=>e.allocated_hours==null).length;
        const periods=[...timedProjects.values()].filter(entry=>entry.work_period||Number(entry.allocated_hours??Math.max(0,actual-explicitHours)/(missing||1))>0).map(entry=>entry.work_period||periodForLegacy(entry.allocated_hours??Math.max(0,actual-explicitHours)/(missing||1),shiftDefaults(periodSettings.get(Number(entry.project_id))||{},entry.shift)));
        const timed=calculatePeriodOvertime(periods,{base_hours:baseHours,day_multiplier:multiplier,weekend:isSaturday||isSunday||holiday,night:nightRules(nightSettings)});
        overtimeRaw=timed.overtime_raw;overtimeWeighted=timed.overtime_weighted;nightHours=timed.night_hours;nightOvertimeHours=timed.night_overtime_hours;
      }

      const projectWork = new Map();
      for (const entry of workEntries) if (!projectWork.has(Number(entry.project_id))) projectWork.set(Number(entry.project_id), { project_id:Number(entry.project_id),project_code:entry.project_code || '',project_name:entry.project_name || '',work_mode:entry.work_mode,work_period:entry.work_period||'',allocated_hours:entry.allocated_hours === null || entry.allocated_hours === undefined ? null : Number(entry.allocated_hours) });
      const allocations = [...projectWork.values()];
      if (allocations.length && actual > 0) {
        const explicit = allocations.filter(item => item.allocated_hours !== null);
        const explicitSum = explicit.reduce((sum,item)=>sum+item.allocated_hours,0);
        const missing = allocations.filter(item => item.allocated_hours === null);
        const remaining = Math.max(0,actual-explicitSum);
        const fallback = missing.length ? remaining / missing.length : 0;
        allocations.forEach(item => { item.hours = Math.round((item.allocated_hours === null ? fallback : item.allocated_hours) * 100) / 100; delete item.allocated_hours; });
      }
      allDetails.push({
        user_id: user.id, display_name: user.display_name, date, label,
        actual_hours: actual, credited_hours: credited, travel_hours: travelHours, night_hours:nightHours,night_overtime_hours:nightOvertimeHours,
        overtime_raw: overtimeRaw, overtime_weighted: overtimeWeighted,
        actual_hours_adjustment: actualAdjustment,
        overtime_raw_adjustment: 0,
        overtime_weighted_adjustment: 0,
        work_start_time: manualStart || '', work_end_time: manualEnd || '',
        overtime_raw_balance_override: nullableNumber(adjustment.overtime_raw_balance_override),
        overtime_weighted_balance_override: nullableNumber(adjustment.overtime_weighted_balance_override),
        adjustment_note: adjustment.note || '', project_hours: allocations, is_holiday: holiday ? 1 : 0,
        is_weekend: isSaturday || isSunday ? 1 : 0, absence_type: absence?.absence_type || ''
      });
    }
    for (const user of users) {
      let raw = 0; let weighted = 0;
      allDetails.filter(item => item.user_id === user.id).sort((left, right) => left.date.localeCompare(right.date)).forEach(item => {
        raw += Number(item.overtime_raw || 0); weighted += Number(item.overtime_weighted || 0);
        if (item.overtime_raw_balance_override !== null) raw = item.overtime_raw_balance_override;
        if (item.overtime_weighted_balance_override !== null) weighted = item.overtime_weighted_balance_override;
        item.overtime_raw_cumulative = raw; item.overtime_weighted_cumulative = weighted;
        item.overtime_balance = weighted;
      });
    }
    const details = allDetails.filter(item => item.date >= visibleRange.from && item.date <= visibleRange.to);
    const userSummary = users.map(user => {
      const rows = details.filter(item => item.user_id === user.id);
      const weekly = new Map();
      for (const row of rows) {
        const date = new Date(`${row.date}T12:00:00Z`); const day = date.getUTCDay() || 7; date.setUTCDate(date.getUTCDate() + 4 - day); const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1)); const week = `${date.getUTCFullYear()}-${Math.ceil((((date - yearStart) / 86400000) + 1) / 7)}`;
        weekly.set(week, (weekly.get(week) || 0) + row.actual_hours);
      }
      return {
        user_id: user.id, display_name: user.display_name,
        actual_hours: rows.reduce((sum, row) => sum + row.actual_hours, 0),
        credited_hours: rows.reduce((sum, row) => sum + row.credited_hours, 0),
        travel_hours: rows.reduce((sum, row) => sum + row.travel_hours, 0),
        overtime_raw: rows.reduce((sum, row) => sum + row.overtime_raw, 0),
        overtime_weighted: rows.reduce((sum, row) => sum + row.overtime_weighted, 0),
        overtime_raw_balance: rows.at(-1)?.overtime_raw_cumulative || 0,
        overtime_balance: rows.at(-1)?.overtime_weighted_cumulative || 0,
        overloaded_weeks: [...weekly.entries()].filter(([, hours]) => hours > 48).map(([week, hours]) => ({ week, hours }))
      };
    });
    const projectHours = new Map();
    details.forEach(detail => (detail.project_hours || []).forEach(item => { const key=`${item.project_id}:${item.work_mode}`; const current=projectHours.get(key)||{ project_id:item.project_id,project_code:item.project_code,project_name:item.project_name,work_mode:item.work_mode,hours:0 }; current.hours += Number(item.hours||0); projectHours.set(key,current); }));
    return { calculation_from: range.from, details, users: userSummary, projects: [...projectHours.values()].map(item => ({ ...item,hours:Math.round(item.hours*100)/100 })) };
  }

  function savePlannerDay(input, currentUser, manageTransaction = true) {
    const userId = asId(input.user_id);
    const planDate = nullableDate(input.plan_date);
    if (!userId || !planDate) throw appError('Użytkownik i dzień planu są wymagane');
    validatePlannerUserDate(userId, planDate);
    const absenceType = ['time_off', 'vacation'].includes(input.absence_type) ? input.absence_type : '';
    const normalized = absenceType ? [] : normalizePlannerEntries(input.entries);
    const clearAll=Number(input.clear_all_projects)===1;
    if(clearAll&&(normalized.length||absenceType))throw appError('Czyszczenie dnia nie może zawierać nowych aktywności');
    assertPlannerSharedUserUnlocked(userId, currentUser);
    touchPlannerLock(currentUser);
    if (clearAll || absenceType || normalized.some(entry => entry.activityType === 'transport')) touchPlannerGlobalLock(userId, planDate, currentUser);
    if(!clearAll)validatePlannerWorkMode(userId, planDate, activeProjectId(), normalized);
    if(!clearAll)validatePlannerAllocatedHours(userId, planDate, activeProjectId(), normalized);
    validatePlannerProjectLimit(userId, planDate, activeProjectId(), normalized.some(entry => entry.activityType === 'work'));
    let awaitingApproval=0;
    const before = plannerDayState(userId, planDate);
    if(clearAll)before.pending_requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',userId,planDate);
    if (manageTransaction) db.exec('BEGIN IMMEDIATE');
    try {
      if(clearAll){
        const foreignProjects=all("SELECT DISTINCT project_id FROM planner_entries WHERE user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only'",userId,planDate,activeProjectId());
        // The enclosing day operation records the complete change and its undo state once.
        for(const project of foreignProjects)awaitingApproval+=createPlannerCrossProjectRequests({target_project_id:project.project_id,items:[{user_id:userId,plan_date:planDate,entries:[],replace_all:1}]},currentUser,false,false).awaiting_approval;
      }
      replacePlannerDay(userId, planDate, normalized, currentUser);
      if(clearAll){
        for(const row of all('SELECT project_id FROM planner_time_adjustments WHERE user_id=? AND plan_date=?',userId,planDate))if(canManagePlannerProject(currentUser,row.project_id))db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(row.project_id,userId,planDate);
      }
      db.prepare('DELETE FROM system_absences WHERE user_id=? AND absence_date=?').run(userId, planDate);
      if (absenceType) {
        db.prepare('DELETE FROM planner_entries WHERE user_id=? AND plan_date=?').run(userId, planDate);
        db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND plan_date=? AND status='pending'").run(currentUser.id, userId, planDate);
        db.prepare(`INSERT INTO system_absences(user_id,absence_date,absence_type,note,created_by)
          VALUES(?,?,?,?,?)`).run(userId, planDate, absenceType, clean(input.absence_note), currentUser.id);
      }
      const dayComment = clean(input.day_comment);
      if (dayComment) db.prepare(`INSERT INTO planner_day_comments(user_id,plan_date,comment,updated_by) VALUES(?,?,?,?)
        ON CONFLICT(user_id,plan_date) DO UPDATE SET comment=excluded.comment,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`).run(userId, planDate, dayComment, currentUser.id);
      else db.prepare('DELETE FROM planner_day_comments WHERE user_id=? AND plan_date=?').run(userId, planDate);
      if (['actual_hours_adjustment', 'overtime_raw_adjustment', 'overtime_weighted_adjustment', 'work_start_time', 'work_end_time', 'overtime_raw_balance_override', 'overtime_weighted_balance_override', 'adjustment_note'].some(key => Object.hasOwn(input, key))) {
        const actualAdjustment = 0;
        const rawAdjustment = 0;
        const weightedAdjustment = 0;
        const workStart = null, workEnd = null;
        const rawBalance = nullableNumber(input.overtime_raw_balance_override);
        const weightedBalance = nullableNumber(input.overtime_weighted_balance_override);
        if (input.overtime_raw_balance_override !== '' && input.overtime_raw_balance_override !== null && input.overtime_raw_balance_override !== undefined && rawBalance === null) throw appError('Saldo nadgodzin musi być liczbą');
        if (input.overtime_weighted_balance_override !== '' && input.overtime_weighted_balance_override !== null && input.overtime_weighted_balance_override !== undefined && weightedBalance === null) throw appError('Saldo nadgodzin z mnożnikiem musi być liczbą');
        const adjustmentNote = clean(input.adjustment_note);
        db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(activeProjectId(), userId, planDate);
        if (actualAdjustment || rawAdjustment || weightedAdjustment || workStart || workEnd || rawBalance !== null || weightedBalance !== null || adjustmentNote) {
          db.prepare(`INSERT INTO planner_time_adjustments(project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(activeProjectId(), userId, planDate, actualAdjustment, rawAdjustment, weightedAdjustment, workStart, workEnd, rawBalance, weightedBalance, adjustmentNote, currentUser.id);
        }
      }
      const after = plannerDayState(userId, planDate);
      if(clearAll)after.pending_requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',userId,planDate);
      const historyId=recordPlannerDayChange(userId, planDate, before, after, currentUser)|| (clearAll?Number(db.prepare("INSERT INTO planner_day_history(project_id,user_id,plan_date,action,before_json,after_json,changes_json,changed_by) VALUES(?,?,?,'update',?,?,'[]',?)").run(activeProjectId(),userId,planDate,JSON.stringify(before),JSON.stringify(after),currentUser.id).lastInsertRowid):null);
      if (manageTransaction) db.exec('COMMIT');
      return {...(manageTransaction ? plannerData(planDate, planDate, currentUser) : {}),awaiting_approval:awaitingApproval,undo_history_id:historyId};
    } catch (error) { if (manageTransaction) db.exec('ROLLBACK'); throw error; }
  }

  function pastePlannerCells(input, currentUser, rawPlanId = null) {
    const items = input.items;
    if (!Array.isArray(items) || !items.length || items.length > 5000) throw appError('Wklej od 1 do 5000 komórek jednocześnie');
    const keys = new Set();
    for (const item of items) {
      if (!item || typeof item !== 'object') throw appError('Nieprawidłowa komórka do wklejenia');
      const key = `${asId(item.user_id)}:${nullableDate(item.plan_date)}`;
      if (keys.has(key)) throw appError('Komórki docelowe nie mogą się powtarzać');
      keys.add(key);
      if (item.copied_project_days != null && !Array.isArray(item.copied_project_days)) throw appError('Nieprawidłowy zestaw projektów w komórce');
      const projects = new Set([activeProjectId()]);
      for (const project of item.copied_project_days || []) {
        if (!project || !asId(project.project_id) || !Array.isArray(project.entries) || projects.has(asId(project.project_id))) throw appError('Nieprawidłowy projekt skopiowanej aktywności');
        projects.add(asId(project.project_id));
      }
    }
    let awaitingApproval = 0; const undoIds = [];
    const remember = result => { if (result.undo_history_id) undoIds.push(result.undo_history_id); undoIds.push(...(result.undo_history_ids || [])); awaitingApproval += Number(result.awaiting_approval || 0); };
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const clear = { user_id: item.user_id, plan_date: item.plan_date, entries: [], absence_type: '', clear_all_projects: 1 };
        const day = { ...item, clear_all_projects: 0, target_project_id: activeProjectId() };
        if (rawPlanId) {
          savePlannerRawDay(rawPlanId, clear, currentUser, false);
          savePlannerRawDay(rawPlanId, day, currentUser, false);
        } else {
          remember(savePlannerDay(clear, currentUser, false));
          remember(savePlannerDay(day, currentUser, false));
        }
        for (const project of item.copied_project_days || []) {
          const projectId = asId(project.project_id);
          if (!projectId || projectId === activeProjectId()) throw appError('Nieprawidłowy projekt skopiowanej aktywności');
          if (rawPlanId) savePlannerRawDay(rawPlanId, { target_project_id: projectId, user_id: item.user_id, plan_date: item.plan_date, entries: project.entries }, currentUser, false);
          else remember(createPlannerCrossProjectRequests({ target_project_id: projectId, items: [{ user_id: item.user_id, plan_date: item.plan_date, entries: project.entries, replace_all: 1 }] }, currentUser, false));
        }
      }
      if (!rawPlanId) awaitingApproval = items.reduce((sum, item) => sum + Number(one("SELECT COUNT(*) count FROM planner_cross_project_requests WHERE source_project_id=? AND user_id=? AND plan_date=? AND status='pending'", activeProjectId(), asId(item.user_id), nullableDate(item.plan_date)).count), 0);
      db.exec('COMMIT');
      return { updated: items.length, awaiting_approval: awaitingApproval, undo_history_ids: undoIds };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function restorePlannerDayChange(historyId,currentUser){
    const history=one('SELECT * FROM planner_day_history WHERE id=? AND project_id=?',asId(historyId),activeProjectId());
    if(!history)throw appError('Nie znaleziono zmiany do cofnięcia',404);
    const userId=history.user_id,date=history.plan_date;
    validatePlannerUserDate(userId,date);assertPlannerSharedUserUnlocked(userId,currentUser);touchPlannerLock(currentUser);touchPlannerGlobalLock(userId,date,currentUser);
    const desired=parseJson(history.before_json,{}),expected=parseJson(history.after_json,{}),current=plannerDayState(userId,date);
    if(plannerStateChanges(expected,current).length)throw appError('Plan tego dnia zmienił się od wykonania operacji. Odśwież plan przed kolejną edycją.',409);
    const requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',userId,date);
    if(expected.pending_requests&&JSON.stringify(requests)!==JSON.stringify(expected.pending_requests))throw appError('Zgłoszenia tego dnia zostały już zmienione lub rozpatrzone',409);
    const projects=[...new Set([...(desired.entries||[]),...(current.entries||[]),...(desired.time_adjustments||[]),...(current.time_adjustments||[])].map(row=>Number(row.project_id)))];
    const changedProjects=projects.filter(id=>JSON.stringify((desired.entries||[]).filter(row=>row.project_id===id&&row.activity_type!=='transport'))!==JSON.stringify(current.entries.filter(row=>row.project_id===id&&row.activity_type!=='transport'))||JSON.stringify((desired.time_adjustments||[]).filter(row=>row.project_id===id))!==JSON.stringify(current.time_adjustments.filter(row=>row.project_id===id)));
    for(const id of changedProjects)if(!canManagePlannerProject(currentUser,id))throw appError('Przywrócenie planu wymaga uprawnień managera zmienionego projektu',403);
    const normalized=new Map(projects.map(id=>[id,normalizePlannerEntries((desired.entries||[]).filter(row=>row.project_id===id).map(row=>({...row,controller_group_id:row.area_id,allow_without_area:row.area_id?0:1})),id)]));
    current.pending_requests=requests;
    db.exec('BEGIN IMMEDIATE');
    try{
      for(const id of changedProjects){db.prepare("DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only'").run(id,userId,date);db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(id,userId,date);}
      db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(userId,date);
      const insert=db.prepare('INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
      for(const [id,entries] of normalized)for(const entry of entries)if(changedProjects.includes(id)||entry.activityType==='transport')insert.run(id,userId,date,entry.shift,entry.groupId,entry.workMode,entry.transportMode,entry.durationHours,entry.workPeriod || '',entry.allocatedHours, entry.activityOrder,entry.countInManpower,entry.vehicleId,entry.note,currentUser.id);
      for(const row of desired.time_adjustments||[])if(changedProjects.includes(row.project_id))db.prepare('INSERT INTO planner_time_adjustments(project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(row.project_id,userId,date,0,0,0,null,null,row.overtime_raw_balance_override,row.overtime_weighted_balance_override,row.note,currentUser.id);
      db.prepare('DELETE FROM system_absences WHERE user_id=? AND absence_date=?').run(userId,date);
      if(desired.absence)db.prepare('INSERT INTO system_absences(user_id,absence_date,absence_type,note,created_by) VALUES(?,?,?,?,?)').run(userId,date,desired.absence.absence_type,desired.absence.note,currentUser.id);
      db.prepare('DELETE FROM planner_day_comments WHERE user_id=? AND plan_date=?').run(userId,date);
      if(desired.day_comment)db.prepare('INSERT INTO planner_day_comments(user_id,plan_date,comment,updated_by) VALUES(?,?,?,?)').run(userId,date,desired.day_comment,currentUser.id);
      if(expected.pending_requests){
        const oldIds=new Set((desired.pending_requests||[]).map(row=>row.id));
        for(const row of requests)if(!oldIds.has(row.id))db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(currentUser.id,row.id);
        for(const row of desired.pending_requests||[])db.prepare('UPDATE planner_cross_project_requests SET status=?,entries_json=?,work_mode=?,shift=?,count_in_manpower=?,note=?,requested_by=?,decided_by=?,decided_at=?,linked_entry_id=?,updated_at=? WHERE id=?').run(row.status,row.entries_json,row.work_mode,row.shift,row.count_in_manpower,row.note,row.requested_by,row.decided_by,row.decided_at,row.linked_entry_id,row.updated_at,row.id);
      }
      syncPlannerOverlapReview(userId,date,currentUser);
      const after=plannerDayState(userId,date);after.pending_requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',userId,date);
      const inverseId=recordPlannerDayChange(userId,date,current,after,currentUser)||Number(db.prepare("INSERT INTO planner_day_history(project_id,user_id,plan_date,action,before_json,after_json,changes_json,changed_by) VALUES(?,?,?,'update',?,?,'[]',?)").run(activeProjectId(),userId,date,JSON.stringify(current),JSON.stringify(after),currentUser.id).lastInsertRowid);
      db.exec('COMMIT');return {ok:true,undo_history_id:inverseId};
    }catch(error){db.exec('ROLLBACK');throw error;}
  }

  function plannerDayHistory(userId, planDate, currentUser) {
    const normalizedUserId = asId(userId); const normalizedDate = nullableDate(planDate);
    if (!normalizedUserId || !normalizedDate) throw appError('Pracownik i dzień są wymagane');
    const manager = ['system_admin','project_admin','moderator'].includes(currentUser?.role);
    if (!manager && Number(normalizedUserId) !== Number(currentUser?.id)) throw appError('Możesz przeglądać tylko historię własnego planu',403);
    if (!one('SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1',activeProjectId(),normalizedUserId)) throw appError('Pracownik nie należy do tego projektu',404);
    return all(`SELECT history.*,actor.display_name changed_by_name FROM planner_day_history history
      LEFT JOIN users actor ON actor.id=history.changed_by WHERE history.project_id=? AND history.user_id=? AND history.plan_date=?
      ORDER BY history.created_at DESC,history.id DESC`, activeProjectId(), normalizedUserId, normalizedDate).filter((row,index,rows) => {
        const previous=rows[index-1];
        return !previous || ['created_at','changed_by','action','before_json','after_json','changes_json'].some(key=>row[key]!==previous[key]);
      }).map(row => ({
        ...row,before:JSON.parse(row.before_json||'{}'),after:JSON.parse(row.after_json||'{}'),changes:JSON.parse(row.changes_json||'[]')
      }));
  }

  function plannerHistoryEntry(id,currentUser) {
    const row=one(`SELECT history.id,history.user_id,history.plan_date,history.project_id,u.display_name
      FROM planner_day_history history JOIN users u ON u.id=history.user_id
      WHERE history.id=? AND history.project_id=?`,asId(id),activeProjectId());
    if(!row) throw appError('Powiązana zmiana planu nie jest już dostępna',404);
    const manager=['system_admin','project_admin','moderator'].includes(currentUser?.role);
    if(!manager&&Number(row.user_id)!==Number(currentUser?.id)) throw appError('Nie możesz otworzyć historii innego pracownika',403);
    return row;
  }

  function updatePlannerInformation(input, currentUser) {
    const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(asId).filter(Boolean))];
    const from = nullableDate(input.from); const to = nullableDate(input.to);
    const rows = ids.length ? all(`SELECT * FROM planner_information_queue WHERE project_id=? AND status='pending' AND id IN (${ids.map(()=>'?').join(',')})`,activeProjectId(),...ids)
      : from && to ? all(`SELECT * FROM planner_information_queue WHERE project_id=? AND status='pending' AND plan_date BETWEEN ? AND ?`,activeProjectId(),from,to) : [];
    if (!rows.length) return {updated:0,notified_users:0};
    const note = clean(input.note); const notify = Number(input.notify_users) === 1;
    const update = db.prepare(`UPDATE planner_information_queue SET status='informed',informed_by=?,informed_at=CURRENT_TIMESTAMP,
      informed_note=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`);
    let notifiedUsers=0;
    db.exec('BEGIN IMMEDIATE');
    try {
    if (notify) for (const [userId,userRows] of [...new Map(rows.map(row=>[Number(row.user_id),[]])).keys()].map(userId=>[userId,rows.filter(row=>Number(row.user_id)===userId)])) {
      const dates=[...new Set(userRows.map(row=>row.plan_date))].sort();
      const dateLabel=dates.length===1?dates[0]:`${dates[0]} – ${dates.at(-1)}`;
      const days=dates.map(date=>{const queued=userRows.find(row=>row.plan_date===date);const history=one('SELECT before_json FROM planner_day_history WHERE id=?',queued.history_id);const before=parseJson(history?.before_json,{});return {plan_date:date,changes:plannerStateChanges(before,plannerDayState(userId,date))};});
      const notificationId=createNotification(userId,'automation','note',userRows.at(-1).history_id || userRows.at(-1).id,`Zmiany w Twoim planie · ${dateLabel}`,`Zaktualizowano plan na ${dates.length} ${dates.length===1?'dzień':'dni'} (${dateLabel}).${note?` ${note}`:''}`);
      if(notificationId){db.prepare('UPDATE notifications SET planner_changes_json=? WHERE id=?').run(JSON.stringify({user_id:userId,project_id:activeProjectId(),informed_by_name:currentUser.display_name,note,days}),notificationId);notifiedUsers+=1;}
      else throw appError('Nie można powiadomić pracownika bez aktywnego dostępu do projektu',409);
    }
    rows.forEach(row => update.run(currentUser.id,note,row.id,activeProjectId()));
    db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    return { updated:rows.length,notified_users:notifiedUsers };
  }

  function plannerSnapshots() {
    return all(`SELECT snapshot.id,snapshot.project_id,snapshot.year,snapshot.quarter,snapshot.name,snapshot.created_by,snapshot.created_at,
      creator.display_name created_by_name FROM planner_snapshots snapshot LEFT JOIN users creator ON creator.id=snapshot.created_by
      WHERE snapshot.project_id=? ORDER BY snapshot.year DESC,snapshot.quarter DESC,snapshot.created_at DESC`,activeProjectId());
  }

  function plannerQuarterRange(year, quarter) {
    const normalizedYear=Number(year); const normalizedQuarter=Number(quarter);
    if (!Number.isInteger(normalizedYear)||normalizedYear<2026||normalizedYear>2040||![1,2,3,4].includes(normalizedQuarter)) throw appError('Snapshot może dotyczyć kwartałów Q1–Q4 w latach 2026–2040');
    const month=(normalizedQuarter-1)*3; const from=new Date(Date.UTC(normalizedYear,month,1)).toISOString().slice(0,10); const to=new Date(Date.UTC(normalizedYear,month+3,0)).toISOString().slice(0,10);
    return { year:normalizedYear,quarter:normalizedQuarter,from,to };
  }

  function deletePlannerSnapshot(id) {
    const result=db.prepare('DELETE FROM planner_snapshots WHERE id=? AND project_id=?').run(asId(id),activeProjectId());
    if(!result.changes)throw appError('Nie znaleziono snapshotu',404);
    return {deleted:true};
  }

  function comparePlannerSnapshot(id) {
    const row=one('SELECT * FROM planner_snapshots WHERE id=? AND project_id=?',asId(id),activeProjectId());
    if(!row)throw appError('Nie znaleziono snapshotu',404);
    const saved=JSON.parse(row.snapshot_json);const range=plannerQuarterRange(row.year,row.quarter);
    const users=plannerProjectUsers();const allowed=new Set(users.map(user=>Number(user.id)));
    const userIds=[...allowed];const placeholders=userIds.map(()=>'?').join(',');
    const current={
      entries:userIds.length?all(`SELECT * FROM planner_entries WHERE user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ?`,...userIds,range.from,range.to):[],
      absences:userIds.length?all(`SELECT * FROM system_absences WHERE user_id IN (${placeholders}) AND absence_date BETWEEN ? AND ?`,...userIds,range.from,range.to):[],
      comments:userIds.length?all(`SELECT * FROM planner_day_comments WHERE user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ?`,...userIds,range.from,range.to):[]
    };
    current.time_adjustments=userIds.length&&Object.hasOwn(saved,'time_adjustments')?all(`SELECT * FROM planner_time_adjustments WHERE project_id=? AND user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ?`,activeProjectId(),...userIds,range.from,range.to):[];
    const group=source=>{const map=new Map();for(const kind of ['entries','absences','comments','time_adjustments'])for(const item of source[kind]||[]){if(!allowed.has(Number(item.user_id)))continue;const date=item.plan_date||item.absence_date;const key=`${item.user_id}:${date}`;if(!map.has(key))map.set(key,{entries:[],absences:[],comments:[],time_adjustments:[]});map.get(key)[kind].push(item);}return map;};
    const before=group(saved);const after=group(current);
    const timeKeys=['actual_hours_adjustment','overtime_raw_adjustment','overtime_weighted_adjustment','work_start_time','work_end_time','overtime_raw_balance_override','overtime_weighted_balance_override','note'];
    // Transport is global; restoring it may change its storing project without changing the activity.
    const entryShape=entry=>({...plannerRawEntryShape(entry),project_id:entry.transport_mode==='transport_only'?0:Number(entry.project_id)});
    const shape=day=>JSON.stringify({entries:day.entries.map(entryShape).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),absences:day.absences.map(item=>({absence_type:item.absence_type,note:item.note})),comments:day.comments.map(item=>item.comment),time:(day.time_adjustments||[]).map(item=>Object.fromEntries(timeKeys.map(key=>[key,item[key]])))});
    const projects=new Map(all('SELECT id,code,planner_short_code FROM projects').map(project=>[project.id,project.planner_short_code||project.code]));
    const areas=new Map(all('SELECT id,name FROM controller_groups').map(area=>[area.id,area.name]));
    const vehicles=new Map(all('SELECT id,code FROM planner_vehicles').map(vehicle=>[vehicle.id,vehicle.code]));
    const describe=day=>{
      const entries=[...day.entries].sort((a,b)=>a.activity_order-b.activity_order).map(entry=>{
        const transport=entry.transport_mode==='transport_only';
        const period=entry.work_period?parseWorkPeriod(entry.work_period):null;
        const label=transport?`${vehicles.get(entry.vehicle_id)||'T'} · ${formatTransportDuration(entry.duration_hours)}`:`${projects.get(entry.project_id)||entry.project_id} · ${entry.work_mode==='online'?'Online':'Offline'} · ${entry.shift}${entry.controller_group_id?` · ${areas.get(entry.controller_group_id)||'obszar usunięty'}`:''}${period?` · ${period.start}–${period.end}, przerwa ${period.break_minutes} min`:entry.allocated_hours!=null?` · ${formatTransportDuration(entry.allocated_hours)}`:''}${Number(entry.count_in_manpower)===0?' · poza obsadą':''}`;
        return `#${Number(entry.activity_order||0)+1} · ${label}${entry.note?` · ${entry.note}`:''}`;
      });
      const time=(day.time_adjustments||[]).map(item=>`Korekty: praca ${item.actual_hours_adjustment||0} h · nadgodziny ${item.overtime_raw_adjustment||0} h / po mnożniku ${item.overtime_weighted_adjustment||0} h${item.work_start_time?` · ${item.work_start_time}–${item.work_end_time}`:''}${item.overtime_raw_balance_override!=null?` · saldo ${item.overtime_raw_balance_override} h`:''}${item.overtime_weighted_balance_override!=null?` · saldo po mnożniku ${item.overtime_weighted_balance_override} h`:''}${item.note?` · ${item.note}`:''}`);
      return [...entries,...day.absences.map(item=>`${item.absence_type==='vacation'?'Urlop':'Wolne'} ${item.note||''}`.trim()),...day.comments.map(item=>item.comment),...time].join('\n')||'Brak planu';
    };
    const changes=[];
    for(const key of new Set([...before.keys(),...after.keys()])){const left=before.get(key)||{entries:[],absences:[],comments:[]};const right=after.get(key)||{entries:[],absences:[],comments:[]};if(shape(left)===shape(right))continue;const [userId,date]=key.split(':');changes.push({user_id:Number(userId),display_name:users.find(user=>user.id===Number(userId))?.display_name||'',plan_date:date,before:describe(left),after:describe(right)});}
    return {id:row.id,project_id:row.project_id,name:row.name,...range,changes};
  }

  function createPlannerSnapshot(input,currentUser) {
    const range=plannerQuarterRange(input.year,input.quarter);
    if (Number(one('SELECT COUNT(*) count FROM planner_snapshots WHERE project_id=? AND year=? AND quarter=?',activeProjectId(),range.year,range.quarter)?.count||0)>=3) throw appError('Dla jednego kwartału można utworzyć maksymalnie 3 snapshoty');
    const userIds=plannerProjectUsers().map(user=>Number(user.id)); const placeholders=userIds.map(()=>'?').join(',');
    const projectIds=userIds.length?all(`SELECT DISTINCT pm.project_id FROM project_memberships pm JOIN projects p ON p.id=pm.project_id AND p.active=1
      WHERE pm.user_id IN (${placeholders}) AND pm.active=1 AND pm.planner_enabled=1 ORDER BY pm.project_id`,...userIds).map(row=>Number(row.project_id)):[];
    const payload={ version:2,...range,project_ids:projectIds,
      time_adjustments:userIds.length?all(`SELECT * FROM planner_time_adjustments WHERE project_id=? AND user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ?`,activeProjectId(),...userIds,range.from,range.to):[],
      entries:userIds.length?all(`SELECT * FROM planner_entries WHERE user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id,project_id,id`,...userIds,range.from,range.to):[],
      absences:userIds.length?all(`SELECT * FROM system_absences WHERE user_id IN (${placeholders}) AND absence_date BETWEEN ? AND ? ORDER BY absence_date,user_id`,...userIds,range.from,range.to):[],
      comments:userIds.length?all(`SELECT * FROM planner_day_comments WHERE user_id IN (${placeholders}) AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id`,...userIds,range.from,range.to):[] };
    const name=clean(input.name)||`Q${range.quarter} ${range.year} · ${new Date().toLocaleString('pl-PL')}`;
    const id=Number(db.prepare('INSERT INTO planner_snapshots(project_id,year,quarter,name,snapshot_json,created_by) VALUES(?,?,?,?,?,?)').run(activeProjectId(),range.year,range.quarter,name,JSON.stringify(payload),currentUser.id).lastInsertRowid);
    return plannerSnapshots().find(item=>item.id===id);
  }

  function restorePlannerSnapshot(id,input,currentUser) {
    const row=one('SELECT * FROM planner_snapshots WHERE id=? AND project_id=?',asId(id),activeProjectId());
    if(!row) throw appError('Nie znaleziono snapshotu',404);
    const payload=JSON.parse(row.snapshot_json||'{}'); const range=plannerQuarterRange(row.year,row.quarter);
    try { nullableDate(input.from); nullableDate(input.to); }
    catch { throw appError('Podaj prawidłowy zakres dat'); }
    const from=nullableDate(input.from)||range.from; const to=nullableDate(input.to)||range.to;
    if(from<range.from||to>range.to||from>to) throw appError('Zakres przywracania musi mieścić się w kwartale snapshotu');
    const userIds=plannerProjectUsers().map(user=>Number(user.id));
    for(const userId of userIds)assertPlannerSharedUserUnlocked(userId,currentUser);
    touchPlannerLock(currentUser);
    const targetEntries=(payload.entries||[]).filter(entry=>userIds.includes(Number(entry.user_id))&&entry.plan_date>=from&&entry.plan_date<=to);
    const targetAbsences=(payload.absences||[]).filter(item=>userIds.includes(Number(item.user_id))&&item.absence_date>=from&&item.absence_date<=to);
    const targetComments=(payload.comments||[]).filter(item=>userIds.includes(Number(item.user_id))&&item.plan_date>=from&&item.plan_date<=to);
    const targetTime=(payload.time_adjustments||[]).filter(item=>userIds.includes(Number(item.user_id))&&item.plan_date>=from&&item.plan_date<=to);
    const dates=[]; for(let date=from;date<=to;date=new Date(`${date}T12:00:00Z`).toISOString().slice(0,10)){ dates.push(date); const next=new Date(`${date}T12:00:00Z`); next.setUTCDate(next.getUTCDate()+1); date=next.toISOString().slice(0,10); if(date>to) break; }
    db.exec('BEGIN IMMEDIATE');
    try {
      for(const userId of userIds) for(const planDate of dates){
        const before=plannerDayState(userId,planDate);
        db.prepare("DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only'").run(activeProjectId(),userId,planDate);
        db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(userId,planDate);
        const rows=targetEntries.filter(entry=>Number(entry.user_id)===userId&&entry.plan_date===planDate&&(Number(entry.project_id)===activeProjectId()||entry.transport_mode==='transport_only'));
        const insert=db.prepare(`INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        rows.forEach(entry=>insert.run(entry.transport_mode==='transport_only'?activeProjectId():entry.project_id,userId,planDate,entry.shift,entry.controller_group_id,entry.work_mode,entry.transport_mode,entry.duration_hours,entry.work_period || '', entry.allocated_hours??null,entry.activity_order??0,entry.count_in_manpower,entry.vehicle_id,entry.note,currentUser.id));
        db.prepare('DELETE FROM system_absences WHERE user_id=? AND absence_date=?').run(userId,planDate);
        const absence=targetAbsences.find(item=>Number(item.user_id)===userId&&item.absence_date===planDate);
        if(absence) {
          db.prepare('DELETE FROM planner_entries WHERE user_id=? AND plan_date=?').run(userId,planDate);
          db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND plan_date=? AND status='pending'").run(currentUser.id,userId,planDate);
          db.prepare('INSERT INTO system_absences(user_id,absence_date,absence_type,note,created_by) VALUES(?,?,?,?,?)').run(userId,planDate,absence.absence_type,absence.note,currentUser.id);
        }
        db.prepare('DELETE FROM planner_day_comments WHERE user_id=? AND plan_date=?').run(userId,planDate); const comment=targetComments.find(item=>Number(item.user_id)===userId&&item.plan_date===planDate); if(comment) db.prepare('INSERT INTO planner_day_comments(user_id,plan_date,comment,updated_by) VALUES(?,?,?,?)').run(userId,planDate,comment.comment,currentUser.id);
        if(Object.hasOwn(payload,'time_adjustments')){
          db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(activeProjectId(),userId,planDate);
          const time=targetTime.find(item=>Number(item.user_id)===userId&&item.plan_date===planDate);
          if(time)db.prepare('INSERT INTO planner_time_adjustments(project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(activeProjectId(),userId,planDate,0,0,0,null,null,time.overtime_raw_balance_override,time.overtime_weighted_balance_override,time.note,currentUser.id);
        }
        recordPlannerDayChange(userId,planDate,before,plannerDayState(userId,planDate),currentUser);
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    let awaitingApproval=0; let directlySaved=0;
    const snapshotProjectIds=[...new Set((payload.project_ids||targetEntries.map(entry=>entry.project_id)).map(Number).filter(projectId=>projectId&&projectId!==activeProjectId()))];
    for(const projectId of snapshotProjectIds){
      if(!one('SELECT 1 FROM projects WHERE id=? AND active=1',projectId)) continue;
      const eligibleUsers=userIds.filter(userId=>one('SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1 AND planner_enabled=1',projectId,userId));
      const items=[];
      for(const userId of eligibleUsers) for(const planDate of dates){
        if(targetAbsences.some(item=>Number(item.user_id)===userId&&item.absence_date===planDate)) continue;
        const desired=targetEntries.filter(entry=>Number(entry.project_id)===projectId&&Number(entry.user_id)===userId&&entry.plan_date===planDate&&entry.transport_mode!=='transport_only');
        const existing=all("SELECT * FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only' ORDER BY id",projectId,userId,planDate);
        const shape=rows=>JSON.stringify(rows.map(entry=>({controller_group_id:entry.controller_group_id||null,work_mode:entry.work_mode,shift:entry.shift,work_period:entry.work_period||'',allocated_hours:entry.allocated_hours??null,activity_order:Number(entry.activity_order||0),count_in_manpower:Number(entry.count_in_manpower),note:clean(entry.note)})).sort((left,right)=>JSON.stringify(left).localeCompare(JSON.stringify(right))));
        if(shape(existing)===shape(desired)) continue;
        items.push({user_id:userId,plan_date:planDate,replace_all:1,note:`Przywrócenie snapshotu · ${row.name}`,entries:desired.map(entry=>({activity_type:'work',controller_group_id:entry.controller_group_id,allow_without_area:entry.controller_group_id?0:1,work_mode:entry.work_mode,shift:entry.shift,work_period:entry.work_period||'',allocated_hours:entry.allocated_hours??null,activity_order:Number(entry.activity_order||0),count_in_manpower:entry.count_in_manpower,note:entry.note}))});
      }
      for(let index=0;index<items.length;index+=200){const result=createPlannerCrossProjectRequests({target_project_id:projectId,items:items.slice(index,index+200)},currentUser);awaitingApproval+=result.awaiting_approval;directlySaved+=result.directly_saved;}
    }
    return { restored:true,from,to,days:dates.length,awaiting_approval:awaitingApproval,directly_saved:directlySaved };
  }

  function plannerRawPlanRow(id, currentUser) {
    const row = one('SELECT * FROM planner_raw_plans WHERE id=? AND project_id=? AND owner_user_id=?', asId(id), activeProjectId(), asId(currentUser?.id));
    if (!row) throw appError('Nie znaleziono prywatnego planu RAW', 404);
    return row;
  }

  function plannerRawEntryShape(entry) {
    return {
      project_id: Number(entry.project_id), user_id: Number(entry.user_id), plan_date: entry.plan_date, shift: entry.shift,
      controller_group_id: entry.controller_group_id ? Number(entry.controller_group_id) : null,
      work_mode: entry.work_mode, transport_mode: entry.transport_mode,
      duration_hours: Number(entry.duration_hours || 0), work_period: entry.work_period||'', allocated_hours: entry.allocated_hours === null || entry.allocated_hours === undefined ? null : Number(entry.allocated_hours), activity_order:Number(entry.activity_order||0), count_in_manpower: Number(entry.count_in_manpower) === 0 ? 0 : 1,
      vehicle_id: entry.vehicle_id ? Number(entry.vehicle_id) : null, note: clean(entry.note)
    };
  }

  function plannerRawScopeUserIds(planId) {
    return all('SELECT user_id FROM planner_raw_users WHERE raw_plan_id=? ORDER BY user_id', planId).map(row => Number(row.user_id));
  }

  function plannerRawScopeProjectIds(planId) {
    return all('SELECT project_id FROM planner_raw_projects WHERE raw_plan_id=? ORDER BY project_id', planId).map(row => Number(row.project_id));
  }

  function plannerRawChanges(plan) {
    const userIds = plannerRawScopeUserIds(plan.id); const projectIds = plannerRawScopeProjectIds(plan.id);
    const userPlaceholders = userIds.map(() => '?').join(','); const projectPlaceholders = projectIds.map(() => '?').join(',');
    const production = userIds.length && projectIds.length ? all(`SELECT * FROM planner_entries
      WHERE project_id IN (${projectPlaceholders}) AND user_id IN (${userPlaceholders}) AND plan_date BETWEEN ? AND ?
      ORDER BY project_id,user_id,plan_date,id`, ...projectIds, ...userIds, plan.from_date, plan.to_date) : [];
    const raw = all('SELECT * FROM planner_raw_entries WHERE raw_plan_id=? ORDER BY user_id,plan_date,id', plan.id);
    const projects = new Map(projectIds.map(projectId => [projectId, one('SELECT id,code,name FROM projects WHERE id=?', projectId)]));
    const areaLabels = new Map(projectIds.flatMap(projectId => hierarchyData(projectId).groups.map(group => [`${projectId}:${group.id}`, group.path_label || group.name])));
    const globalVehicleRows=all('SELECT id,code FROM planner_vehicles WHERE active=1');
    const vehicleCodes = new Map(projectIds.flatMap(projectId => globalVehicleRows.map(vehicle => [`${projectId}:${vehicle.id}`, vehicle.code])));
    const keys = new Set([...production, ...raw].map(entry => `${entry.project_id}:${entry.user_id}:${entry.plan_date}`));
    const signature = rows => JSON.stringify(rows.map(plannerRawEntryShape).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
    const entryChanges = [...keys].sort().flatMap(key => {
      const [projectIdText, userIdText, planDate] = key.split(':'); const projectId = Number(projectIdText); const userId = Number(userIdText);
      const before = production.filter(entry => Number(entry.project_id) === projectId && Number(entry.user_id) === userId && entry.plan_date === planDate);
      const after = raw.filter(entry => Number(entry.project_id) === projectId && Number(entry.user_id) === userId && entry.plan_date === planDate);
      if (signature(before) === signature(after)) return [];
      const user = one('SELECT display_name FROM users WHERE id=?', userId);
      const summarize = rows => rows.length ? [...rows].sort((a,b)=>a.activity_order-b.activity_order).map(entry => `#${Number(entry.activity_order||0)+1} · ` + ( entry.transport_mode === 'transport_only'
        ? `${vehicleCodes.get(`${projectId}:${Number(entry.vehicle_id)}`) || 'T'} · transport${entry.duration_hours ? ` · ${formatTransportDuration(entry.duration_hours)}` : ''}${entry.note ? ` · ${entry.note}` : ''}`
        : `${entry.work_mode === 'offline' ? 'OFF' : 'ON'} · ${entry.shift}${entry.controller_group_id ? ` · ${areaLabels.get(`${projectId}:${Number(entry.controller_group_id)}`) || 'obszar'}` : ''}${entry.note ? ` · ${entry.note}` : ''}`)).join('; ') : 'brak planu';
      const project = projects.get(projectId);
      return [{ kind: 'entries', project_id: projectId, project_label: project?.code || project?.name || `#${projectId}`, user_id: userId, display_name: user?.display_name || `#${userId}`, plan_date: planDate, before: summarize(before), after: summarize(after) }];
    });
    const productionAbsences = userIds.length ? all(`SELECT * FROM system_absences WHERE user_id IN (${userPlaceholders}) AND absence_date BETWEEN ? AND ? ORDER BY user_id,absence_date`, ...userIds, plan.from_date, plan.to_date) : [];
    const rawAbsences = all('SELECT * FROM planner_raw_absences WHERE raw_plan_id=? ORDER BY user_id,absence_date', plan.id);
    const absenceKeys = new Set([...productionAbsences.map(item => `${item.user_id}:${item.absence_date}`), ...rawAbsences.map(item => `${item.user_id}:${item.absence_date}`)]);
    const absenceLabel = item => item ? `${item.absence_type === 'vacation' ? 'Urlop' : 'Wolne'}${item.note ? ` · ${item.note}` : ''}` : 'brak nieobecności';
    const absenceChanges = [...absenceKeys].sort().flatMap(key => {
      const [userIdText, planDate] = key.split(':'); const userId = Number(userIdText);
      const before = productionAbsences.find(item => Number(item.user_id) === userId && item.absence_date === planDate);
      const after = rawAbsences.find(item => Number(item.user_id) === userId && item.absence_date === planDate);
      if (absenceLabel(before) === absenceLabel(after)) return [];
      return [{ kind: 'absence', project_id: null, project_label: 'Wszystkie projekty', user_id: userId, display_name: one('SELECT display_name FROM users WHERE id=?', userId)?.display_name || `#${userId}`, plan_date: planDate, before: absenceLabel(before), after: absenceLabel(after) }];
    });
    const productionTime = userIds.length && projectIds.length ? all(`SELECT * FROM planner_time_adjustments
      WHERE project_id IN (${projectPlaceholders}) AND user_id IN (${userPlaceholders}) AND plan_date BETWEEN ? AND ?`, ...projectIds, ...userIds, plan.from_date, plan.to_date) : [];
    const rawTime = all('SELECT * FROM planner_raw_time_adjustments WHERE raw_plan_id=?', plan.id);
    const timeKeys = new Set([...productionTime, ...rawTime].map(item => `${item.project_id}:${item.user_id}:${item.plan_date}`));
    const timeShape = item => item ? JSON.stringify({
      actual_hours_adjustment:Number(item.actual_hours_adjustment||0),overtime_raw_adjustment:Number(item.overtime_raw_adjustment||0),overtime_weighted_adjustment:Number(item.overtime_weighted_adjustment||0),
      work_start_time:item.work_start_time||'',work_end_time:item.work_end_time||'',overtime_raw_balance_override:item.overtime_raw_balance_override??null,overtime_weighted_balance_override:item.overtime_weighted_balance_override??null,note:clean(item.note)
    }) : '';
    const timeLabel = item => item ? [item.work_start_time&&item.work_end_time?`${item.work_start_time}–${item.work_end_time}`:'godziny automatyczne',item.overtime_raw_balance_override!==null&&item.overtime_raw_balance_override!==undefined?`saldo ${item.overtime_raw_balance_override} h`:'',item.overtime_weighted_balance_override!==null&&item.overtime_weighted_balance_override!==undefined?`saldo ważone ${item.overtime_weighted_balance_override} h`:'',item.note].filter(Boolean).join(' · ') : 'brak korekty czasu';
    const timeChanges = [...timeKeys].sort().flatMap(key => {
      const [projectIdText,userIdText,planDate]=key.split(':'); const projectId=Number(projectIdText); const userId=Number(userIdText);
      const before=productionTime.find(item=>Number(item.project_id)===projectId&&Number(item.user_id)===userId&&item.plan_date===planDate);
      const after=rawTime.find(item=>Number(item.project_id)===projectId&&Number(item.user_id)===userId&&item.plan_date===planDate);
      if(timeShape(before)===timeShape(after))return [];
      const project=projects.get(projectId); const user=one('SELECT display_name FROM users WHERE id=?',userId);
      return [{kind:'time',project_id:projectId,project_label:project?.code||project?.name||`#${projectId}`,user_id:userId,display_name:user?.display_name||`#${userId}`,plan_date:planDate,before:timeLabel(before),after:timeLabel(after)}];
    });
    return [...entryChanges, ...absenceChanges, ...timeChanges].sort((left, right) => left.plan_date.localeCompare(right.plan_date) || left.display_name.localeCompare(right.display_name, 'pl') || Number(left.project_id || 0) - Number(right.project_id || 0));
  }

  function plannerRawPlans(currentUser) {
    return all(`SELECT plan.*,COUNT(entry.id) entry_count FROM planner_raw_plans plan
      LEFT JOIN planner_raw_entries entry ON entry.raw_plan_id=plan.id
      WHERE plan.project_id=? AND plan.owner_user_id=? GROUP BY plan.id ORDER BY plan.updated_at DESC,plan.id DESC`, activeProjectId(), currentUser.id)
      .map(plan => ({ ...plan, changes_count: plannerRawChanges(plan).length }));
  }

  function createPlannerRawPlan(input, currentUser) {
    if (Number(one('SELECT COUNT(*) count FROM planner_raw_plans WHERE project_id=? AND owner_user_id=?', activeProjectId(), currentUser.id)?.count || 0) >= 5) throw appError('Możesz utworzyć maksymalnie 5 prywatnych planów RAW');
    const name = clean(input.name); const fromDate = nullableDate(input.from_date); const toDate = nullableDate(input.to_date);
    if (!name || !fromDate || !toDate || fromDate > toDate) throw appError('Podaj nazwę i prawidłowy zakres planu RAW');
    safeDateRange(fromDate, toDate, 366);
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db.prepare('INSERT INTO planner_raw_plans(project_id,owner_user_id,name,from_date,to_date) VALUES(?,?,?,?,?)').run(activeProjectId(), currentUser.id, name, fromDate, toDate);
      const planId = Number(result.lastInsertRowid);
      db.prepare(`INSERT INTO planner_raw_users(raw_plan_id,user_id)
        SELECT ?,membership.user_id FROM project_memberships membership JOIN users ON users.id=membership.user_id AND users.active=1
        WHERE membership.project_id=? AND membership.active=1 AND membership.planner_enabled=1`).run(planId, activeProjectId());
      db.prepare(`INSERT INTO planner_raw_projects(raw_plan_id,project_id)
        SELECT DISTINCT ?,membership.project_id FROM project_memberships membership
        JOIN projects project ON project.id=membership.project_id AND project.active=1
        JOIN planner_raw_users scope ON scope.raw_plan_id=? AND scope.user_id=membership.user_id
        WHERE membership.active=1 AND membership.planner_enabled=1`).run(planId, planId);
      db.prepare('INSERT OR IGNORE INTO planner_raw_projects(raw_plan_id,project_id) VALUES(?,?)').run(planId, activeProjectId());
      db.prepare(`INSERT INTO planner_raw_entries(raw_plan_id,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note)
        SELECT ?,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note
        FROM planner_entries entry WHERE entry.plan_date BETWEEN ? AND ?
          AND EXISTS(SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=entry.user_id)
          AND EXISTS(SELECT 1 FROM planner_raw_projects project_scope WHERE project_scope.raw_plan_id=? AND project_scope.project_id=entry.project_id)`).run(planId, fromDate, toDate, planId, planId);
      db.prepare(`INSERT INTO planner_raw_absences(raw_plan_id,user_id,absence_date,absence_type,note)
        SELECT ?,absence.user_id,absence.absence_date,absence.absence_type,absence.note FROM system_absences absence
        WHERE absence.absence_date BETWEEN ? AND ? AND EXISTS(
          SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=absence.user_id)`).run(planId, fromDate, toDate, planId);
      db.prepare(`INSERT INTO planner_raw_time_adjustments(raw_plan_id,project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
        SELECT ?,adjustment.project_id,adjustment.user_id,adjustment.plan_date,0,0,0,NULL,NULL,adjustment.overtime_raw_balance_override,adjustment.overtime_weighted_balance_override,adjustment.note,adjustment.updated_by
        FROM planner_time_adjustments adjustment WHERE adjustment.plan_date BETWEEN ? AND ?
          AND EXISTS(SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=adjustment.user_id)
          AND EXISTS(SELECT 1 FROM planner_raw_projects project_scope WHERE project_scope.raw_plan_id=? AND project_scope.project_id=adjustment.project_id)`).run(planId,fromDate,toDate,planId,planId);
      db.exec('COMMIT');
      return plannerRawPlans(currentUser).find(plan => plan.id === planId);
    } catch (error) { db.exec('ROLLBACK'); if (String(error.message).includes('UNIQUE')) throw appError('Plan RAW o tej nazwie już istnieje'); throw error; }
  }

  function updatePlannerRawPlan(id, input, currentUser) {
    const plan = plannerRawPlanRow(id, currentUser);
    const shiftDate = (value, offset) => { const date = new Date(`${value}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); };
    const name = clean(input.name) || plan.name; const fromDate = nullableDate(input.from_date); const toDate = nullableDate(input.to_date);
    if (!fromDate || !toDate || fromDate > toDate) throw appError('Podaj prawidłowy zakres planu RAW');
    safeDateRange(fromDate, toDate, 366);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM planner_raw_entries WHERE raw_plan_id=? AND (plan_date<? OR plan_date>?)').run(plan.id, fromDate, toDate);
      db.prepare('DELETE FROM planner_raw_absences WHERE raw_plan_id=? AND (absence_date<? OR absence_date>?)').run(plan.id, fromDate, toDate);
      db.prepare('DELETE FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND (plan_date<? OR plan_date>?)').run(plan.id, fromDate, toDate);
      const addedRanges = [];
      if (fromDate < plan.from_date) addedRanges.push([fromDate, shiftDate(plan.from_date, -1)]);
      if (toDate > plan.to_date) addedRanges.push([shiftDate(plan.to_date, 1), toDate]);
      const copyEntries = db.prepare(`INSERT INTO planner_raw_entries(raw_plan_id,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note)
        SELECT ?,entry.project_id,entry.user_id,entry.plan_date,entry.shift,entry.controller_group_id,entry.work_mode,entry.transport_mode,entry.duration_hours,entry.work_period,entry.allocated_hours,entry.activity_order,entry.count_in_manpower,entry.vehicle_id,entry.note
        FROM planner_entries entry WHERE entry.plan_date BETWEEN ? AND ?
          AND EXISTS(SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=entry.user_id)
          AND EXISTS(SELECT 1 FROM planner_raw_projects project_scope WHERE project_scope.raw_plan_id=? AND project_scope.project_id=entry.project_id)`);
      const copyAbsences = db.prepare(`INSERT OR IGNORE INTO planner_raw_absences(raw_plan_id,user_id,absence_date,absence_type,note)
        SELECT ?,absence.user_id,absence.absence_date,absence.absence_type,absence.note FROM system_absences absence
        WHERE absence.absence_date BETWEEN ? AND ? AND EXISTS(SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=absence.user_id)`);
      const copyTime = db.prepare(`INSERT OR IGNORE INTO planner_raw_time_adjustments(raw_plan_id,project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
        SELECT ?,adjustment.project_id,adjustment.user_id,adjustment.plan_date,0,0,0,NULL,NULL,adjustment.overtime_raw_balance_override,adjustment.overtime_weighted_balance_override,adjustment.note,adjustment.updated_by
        FROM planner_time_adjustments adjustment WHERE adjustment.plan_date BETWEEN ? AND ?
          AND EXISTS(SELECT 1 FROM planner_raw_users scope WHERE scope.raw_plan_id=? AND scope.user_id=adjustment.user_id)
          AND EXISTS(SELECT 1 FROM planner_raw_projects project_scope WHERE project_scope.raw_plan_id=? AND project_scope.project_id=adjustment.project_id)`);
      addedRanges.forEach(([from, to]) => { if (from <= to) { copyEntries.run(plan.id, from, to, plan.id, plan.id); copyAbsences.run(plan.id, from, to, plan.id); copyTime.run(plan.id,from,to,plan.id,plan.id); } });
      db.prepare('UPDATE planner_raw_plans SET name=?,from_date=?,to_date=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(name, fromDate, toDate, plan.id);
      db.exec('COMMIT');
      return plannerRawPlans(currentUser).find(item => Number(item.id) === Number(plan.id));
    } catch (error) { db.exec('ROLLBACK'); if (String(error.message).includes('UNIQUE')) throw appError('Plan RAW o tej nazwie już istnieje'); throw error; }
  }

  function plannerRawData(id, from, to, currentUser) {
    const plan = plannerRawPlanRow(id, currentUser); const range = safeDateRange(from || plan.from_date, to || plan.to_date, 366);
    const data = plannerData(range.from, range.to, currentUser); const currentProjectId = activeProjectId();
    const outside=date=>date<plan.from_date||date>plan.to_date;
    const contextEntries=[...(data.entries||[]),...(data.cross_project_entries||[])].filter(entry=>outside(entry.plan_date));
    const contextAbsences=(data.absences||[]).filter(item=>outside(item.absence_date));
    const contextAdjustments=(data.time_adjustments||[]).filter(item=>outside(item.plan_date));
    data.planner_lock=null;data.shared_user_locks=[];
    const projectIds = plannerRawScopeProjectIds(plan.id); const projectMeta = new Map();
    data.assignment_projects = (data.assignment_projects || []).filter(project => projectIds.includes(Number(project.id)));
    data.requirement_projects = (data.requirement_projects || []).filter(project => projectIds.includes(Number(project.id)));
    projectIds.forEach(projectId => {
      const project = one('SELECT id,code,name,planner_color,planner_short_code FROM projects WHERE id=?', projectId);
      const hierarchy = hierarchyData(projectId);
      projectMeta.set(projectId, { project, hierarchy, groups: new Map(hierarchy.groups.map(group => [Number(group.id), group])), vehicles: new Map(all('SELECT * FROM planner_vehicles WHERE active=1').map(vehicle => [Number(vehicle.id), vehicle])) });
    });
    const decorate = entry => {
      const meta = projectMeta.get(Number(entry.project_id)); const area = meta?.groups.get(Number(entry.controller_group_id)); const vehicle = meta?.vehicles.get(Number(entry.vehicle_id)); const project = meta?.project || {};
      return { ...entry, id: -Number(entry.id), raw_entry_id: Number(entry.id), activity_type: entry.transport_mode === 'transport_only' ? 'transport' : 'work', transport_code: vehicle?.code || 'T', vehicle_registration: vehicle?.registration_number || '', project_code: project.code || '', project_short_code: project.planner_short_code || String(project.code || '').slice(0, 6), project_name: project.name || project.code || '', project_color: project.planner_color, is_current_project: Number(entry.project_id) === Number(currentProjectId), area_name: area?.name || '', area_path: area?.path_label || '', area_depth: area?.depth || 0, root_area_id: area?.root_group_id || null };
    };
    const visible = [...all('SELECT * FROM planner_raw_entries WHERE raw_plan_id=? AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id,project_id,id', plan.id, range.from, range.to).map(decorate),...contextEntries];
    const entries = visible.filter(entry => Number(entry.project_id) === Number(currentProjectId));
    const crossProjectEntries = visible.filter(entry => Number(entry.project_id) !== Number(currentProjectId));
    data.entries = entries; data.cross_project_entries = crossProjectEntries;
    data.absences = all(`SELECT id,user_id,absence_date,absence_type,note FROM planner_raw_absences
      WHERE raw_plan_id=? AND absence_date BETWEEN ? AND ? ORDER BY absence_date,user_id`, plan.id, range.from, range.to).map(item => ({ ...item, id: -Number(item.id), raw_absence_id: Number(item.id) })).concat(contextAbsences);
    const byDate = new Map(); visible.filter(entry => Number(entry.count_in_manpower) !== 0).forEach(entry => { if (!byDate.has(entry.plan_date)) byDate.set(entry.plan_date, []); byDate.get(entry.plan_date).push(entry); });
    data.summary = [...byDate].map(([plan_date, rows]) => ({ plan_date, headcount: new Set(rows.map(row => row.user_id)).size, online_headcount: new Set(rows.filter(row => row.transport_mode !== 'transport_only' && row.work_mode === 'online').map(row => row.user_id)).size, offline_headcount: new Set(rows.filter(row => row.transport_mode !== 'transport_only' && row.work_mode === 'offline').map(row => row.user_id)).size }));
    const manpower = visible.filter(entry => Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only');
    const currentDate = new Date().toISOString().slice(0, 10); const todayEntries = manpower.filter(entry => entry.plan_date === currentDate);
    const uniquePeople = rows => new Set(rows.map(row => Number(row.user_id))).size;
    data.mode_summary = { today_online: uniquePeople(todayEntries.filter(entry => entry.work_mode === 'online')), today_offline: uniquePeople(todayEntries.filter(entry => entry.work_mode === 'offline')), range_online: uniquePeople(manpower.filter(entry => entry.work_mode === 'online')), range_offline: uniquePeople(manpower.filter(entry => entry.work_mode === 'offline')), online_planned_days: new Set(manpower.filter(entry => entry.work_mode === 'online').map(entry => `${entry.user_id}:${entry.plan_date}`)).size, offline_planned_days: new Set(manpower.filter(entry => entry.work_mode === 'offline').map(entry => `${entry.user_id}:${entry.plan_date}`)).size };
    const shiftMap = new Map(); manpower.forEach(entry => { if (!shiftMap.has(entry.shift)) shiftMap.set(entry.shift, new Set()); shiftMap.get(entry.shift).add(`${entry.user_id}:${entry.plan_date}`); });
    data.shift_summary = [...shiftMap].map(([shift, days]) => ({ shift, assignments: days.size })).sort((left, right) => right.assignments - left.assignments);
    const calculateAreaDays = (projectId, hierarchy, requirements) => {
      const projectWork = visible.filter(entry => Number(entry.project_id) === Number(projectId) && Number(entry.count_in_manpower) !== 0 && entry.transport_mode !== 'transport_only');
      return hierarchy.groups.filter(group => !group.parent_id).map(group => {
        const descendants = new Set(hierarchy.groups.filter(candidate => candidate.path_names.slice(0, group.path_names.length).join('\u0000') === group.path_names.join('\u0000')).map(candidate => Number(candidate.id)));
        return { id: group.id, name: group.name, path_label: group.path_label, days: Array.from({ length: range.days }, (_, index) => {
          const target = new Date(`${range.from}T12:00:00Z`); target.setUTCDate(target.getUTCDate() + index); const date = target.toISOString().slice(0, 10);
          const related = projectWork.filter(entry => entry.plan_date === date && (entry.controller_group_id ? descendants.has(Number(entry.controller_group_id)) : true));
          const required = (requirements || []).filter(row => row.plan_date === date && Number(row.controller_group_id) === Number(group.id));
          return { date, online: uniquePeople(related.filter(entry => entry.work_mode === 'online')), offline: uniquePeople(related.filter(entry => entry.work_mode === 'offline')), online_required: required.filter(row => row.work_mode === 'online').reduce((sum, row) => sum + Number(row.required_count || 0), 0), offline_required: required.filter(row => row.work_mode === 'offline').reduce((sum, row) => sum + Number(row.required_count || 0), 0) };
        }) };
      });
    };
    (data.requirement_projects || []).forEach(project => {
      const meta = projectMeta.get(Number(project.id)); if (!meta) return;
      project.area_day_summary = calculateAreaDays(project.id, meta.hierarchy, project.requirements);
      const projectRows = visible.filter(entry => Number(entry.project_id) === Number(project.id)); const projectByDate = new Map();
      projectRows.filter(entry => Number(entry.count_in_manpower) !== 0).forEach(entry => { if (!projectByDate.has(entry.plan_date)) projectByDate.set(entry.plan_date, []); projectByDate.get(entry.plan_date).push(entry); });
      project.summary = [...projectByDate].map(([plan_date, rows]) => ({ plan_date, headcount: uniquePeople(rows), online_headcount: uniquePeople(rows.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'online')), offline_headcount: uniquePeople(rows.filter(entry => entry.transport_mode !== 'transport_only' && entry.work_mode === 'offline')) }));
    });
    const currentMeta = projectMeta.get(Number(currentProjectId));
    data.area_day_summary = currentMeta ? calculateAreaDays(currentProjectId, currentMeta.hierarchy, data.requirements) : [];
    const overlapGroups = new Map(); visible.forEach(entry => { const key = `${entry.user_id}:${entry.plan_date}`; if (!overlapGroups.has(key)) overlapGroups.set(key, new Set()); overlapGroups.get(key).add(Number(entry.project_id)); });
    data.overlap_reviews = [...overlapGroups].filter(([, projects]) => projects.size > 1).map(([key, projects]) => { const [userId, planDate] = key.split(':'); return { project_id: currentProjectId, user_id: Number(userId), plan_date: planDate, status: 'pending', other_project_codes: [...projects].filter(projectId => projectId !== currentProjectId).map(projectId => projectMeta.get(projectId)?.project?.code).filter(Boolean).join(', ') }; });
    data.time_adjustments = data.can_manage_time ? all(`SELECT * FROM planner_raw_time_adjustments
      WHERE raw_plan_id=? AND project_id=? AND plan_date BETWEEN ? AND ? ORDER BY plan_date,user_id`,plan.id,currentProjectId,range.from,range.to).concat(contextAdjustments) : [];
    if (data.can_manage_time) {
      // Reconstruct the entire balance history, overlaying RAW only in its snapshot range.
      // Visible totals remain limited to the requested range.
      const calculationFrom = [data.time_details?.calculation_from || range.from, plan.from_date, range.from].sort()[0];
      const calculationRange = safeDateRange(calculationFrom, range.to, 7305);
      const ids = data.users.map(user => Number(user.id));
      const placeholders = ids.map(() => '?').join(',');
      const historicalEntries = ids.length ? all(`SELECT pe.*,p.code project_code,p.name project_name FROM planner_entries pe
        JOIN projects p ON p.id=pe.project_id AND p.active=1
        JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1 AND pm.planner_enabled=1
        WHERE pe.user_id IN (${placeholders}) AND pe.plan_date BETWEEN ? AND ?
          AND (pe.plan_date<? OR pe.plan_date>?)`, ...ids,calculationFrom,range.to,plan.from_date,plan.to_date) : [];
      const historicalAbsences = ids.length ? all(`SELECT * FROM system_absences WHERE user_id IN (${placeholders}) AND absence_date BETWEEN ? AND ?
        AND (absence_date<? OR absence_date>?)`,...ids,calculationFrom,range.to,plan.from_date,plan.to_date) : [];
      const historicalAdjustments = all(`SELECT * FROM planner_time_adjustments WHERE project_id=? AND plan_date BETWEEN ? AND ?
        AND (plan_date<? OR plan_date>?)`,currentProjectId,calculationFrom,range.to,plan.from_date,plan.to_date);
      const rawEntries = all('SELECT * FROM planner_raw_entries WHERE raw_plan_id=? AND plan_date BETWEEN ? AND ?',plan.id,calculationFrom,range.to).map(decorate);
      const rawAbsences = all('SELECT * FROM planner_raw_absences WHERE raw_plan_id=? AND absence_date BETWEEN ? AND ?',plan.id,calculationFrom,range.to);
      const rawAdjustments = all('SELECT * FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND project_id=? AND plan_date BETWEEN ? AND ?',plan.id,currentProjectId,calculationFrom,range.to);
      const calculationHolidays = all('SELECT * FROM system_holidays WHERE holiday_date BETWEEN ? AND ?',calculationFrom,range.to);
      data.time_details = plannerTimeCalculation(calculationRange,data.users,[...historicalEntries,...rawEntries],
        [...historicalAbsences,...rawAbsences],calculationHolidays,[...historicalAdjustments,...rawAdjustments],range);
    }
    data.raw_plan = plan; data.raw_changes = plannerRawChanges(plan);
    return data;
  }

  function savePlannerRawDay(id, input, currentUser, manageTransaction = true) {
    const plan = plannerRawPlanRow(id, currentUser); const userId = asId(input.user_id); const planDate = nullableDate(input.plan_date); const targetProjectId = asId(input.target_project_id) || activeProjectId();
    if (!userId || !planDate || planDate < plan.from_date || planDate > plan.to_date) throw appError('Dzień nie należy do zakresu planu RAW');
    if (!one('SELECT 1 FROM planner_raw_users WHERE raw_plan_id=? AND user_id=?', plan.id, userId)) throw appError('Użytkownik nie należy do snapshotu RAW');
    if (!one('SELECT 1 FROM planner_raw_projects WHERE raw_plan_id=? AND project_id=?', plan.id, targetProjectId)) throw appError('Projekt nie należy do snapshotu RAW');
    if (!one(`SELECT 1 FROM project_memberships membership JOIN users ON users.id=membership.user_id AND users.active=1
      WHERE membership.project_id=? AND membership.user_id=? AND membership.active=1 AND membership.planner_enabled=1`, targetProjectId, userId)) throw appError('Użytkownik nie jest aktywny w projekcie docelowym');
    const absenceType = ['time_off', 'vacation'].includes(input.absence_type) ? input.absence_type : '';
    const normalized = absenceType ? [] : normalizePlannerEntries(Array.isArray(input.entries) ? input.entries : [], targetProjectId);
    if(Number(input.clear_all_projects)&&(normalized.length||absenceType))throw appError('Czyszczenie dnia nie może zawierać nowych aktywności');
    const otherProjects = Number(one(`SELECT COUNT(DISTINCT project_id) count FROM planner_raw_entries
      WHERE raw_plan_id=? AND user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only'`, plan.id, userId, planDate, targetProjectId)?.count || 0);
    if (normalized.some(entry => entry.activityType === 'work') && otherProjects >= 3) throw appError('Jedna osoba może być przypisana maksymalnie do 3 projektów jednego dnia');
    if (!absenceType && normalized.length && !Object.hasOwn(input, 'absence_type') && one('SELECT 1 FROM planner_raw_absences WHERE raw_plan_id=? AND user_id=? AND absence_date=?', plan.id, userId, planDate)) throw appError('Urlop lub wolne wyklucza inne elementy planu RAW');
    const rawModes=new Set(normalized.filter(entry=>entry.activityType==='work').map(entry=>entry.workMode));
    all(`SELECT DISTINCT work_mode FROM planner_raw_entries WHERE raw_plan_id=? AND user_id=? AND plan_date=? AND project_id!=? AND transport_mode!='transport_only'`,plan.id,userId,planDate,targetProjectId).forEach(row=>rawModes.add(row.work_mode));
    if(rawModes.size>1&&!Number(input.clear_all_projects)) throw appError('Plan RAW nie może łączyć pracy ON i OFF tego samego dnia');
    const hasTimeAdjustment=['actual_hours_adjustment','overtime_raw_adjustment','overtime_weighted_adjustment','work_start_time','work_end_time','overtime_raw_balance_override','overtime_weighted_balance_override','adjustment_note'].some(key=>Object.hasOwn(input,key));
    const workStart=null, workEnd=null;
    if(!Number(input.clear_all_projects))validatePlannerRawAllocatedHours(plan.id,userId,planDate,targetProjectId,normalized);
    const insert = db.prepare(`INSERT INTO planner_raw_entries(raw_plan_id,project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    if (manageTransaction) db.exec('BEGIN IMMEDIATE');
    try {
      if (absenceType) {
        db.prepare('DELETE FROM planner_raw_entries WHERE raw_plan_id=? AND user_id=? AND plan_date=?').run(plan.id, userId, planDate);
        db.prepare('DELETE FROM planner_raw_absences WHERE raw_plan_id=? AND user_id=? AND absence_date=?').run(plan.id, userId, planDate);
        db.prepare('INSERT INTO planner_raw_absences(raw_plan_id,user_id,absence_date,absence_type,note) VALUES(?,?,?,?,?)').run(plan.id, userId, planDate, absenceType, clean(input.absence_note));
      } else {
        if (Object.hasOwn(input, 'absence_type')) db.prepare('DELETE FROM planner_raw_absences WHERE raw_plan_id=? AND user_id=? AND absence_date=?').run(plan.id, userId, planDate);
        if (Number(input.clear_all_projects)) {
          db.prepare('DELETE FROM planner_raw_entries WHERE raw_plan_id=? AND user_id=? AND plan_date=?').run(plan.id, userId, planDate);
          db.prepare('DELETE FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND user_id=? AND plan_date=?').run(plan.id,userId,planDate);
        }
        else db.prepare('DELETE FROM planner_raw_entries WHERE raw_plan_id=? AND project_id=? AND user_id=? AND plan_date=?').run(plan.id, targetProjectId, userId, planDate);
        normalized.forEach(entry => insert.run(plan.id, targetProjectId, userId, planDate, entry.shift, entry.groupId, entry.workMode, entry.transportMode, entry.durationHours, entry.workPeriod || '', entry.allocatedHours, entry.activityOrder, entry.countInManpower, entry.vehicleId, entry.note));
      }
      if(hasTimeAdjustment){
        const actualAdjustment=0; const rawAdjustment=0; const weightedAdjustment=0;
        const rawBalance=nullableNumber(input.overtime_raw_balance_override); const weightedBalance=nullableNumber(input.overtime_weighted_balance_override); const adjustmentNote=clean(input.adjustment_note);
        if(input.overtime_raw_balance_override!==''&&input.overtime_raw_balance_override!==null&&input.overtime_raw_balance_override!==undefined&&rawBalance===null)throw appError('Saldo nadgodzin musi być liczbą');
        if(input.overtime_weighted_balance_override!==''&&input.overtime_weighted_balance_override!==null&&input.overtime_weighted_balance_override!==undefined&&weightedBalance===null)throw appError('Saldo nadgodzin z mnożnikiem musi być liczbą');
        db.prepare('DELETE FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND project_id=? AND user_id=? AND plan_date=?').run(plan.id,targetProjectId,userId,planDate);
        if(actualAdjustment||rawAdjustment||weightedAdjustment||workStart||workEnd||rawBalance!==null||weightedBalance!==null||adjustmentNote){
          db.prepare(`INSERT INTO planner_raw_time_adjustments(raw_plan_id,project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(plan.id,targetProjectId,userId,planDate,actualAdjustment,rawAdjustment,weightedAdjustment,workStart,workEnd,rawBalance,weightedBalance,adjustmentNote,currentUser.id);
        }
      }
      db.prepare('UPDATE planner_raw_plans SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(plan.id);
      if (manageTransaction) db.exec('COMMIT');
    } catch (error) { if (manageTransaction) db.exec('ROLLBACK'); throw error; }
    return { ok: true, ...(manageTransaction ? { changes: plannerRawChanges(plan) } : {}) };
  }

  function publishPlannerRawPlan(id, input, currentUser) {
    const plan = plannerRawPlanRow(id, currentUser); const changes = plannerRawChanges(plan);
    touchPlannerLock(currentUser);
    const productionChangeKeys=[...new Set(changes.filter(change=>!change.project_id||canManagePlannerProject(currentUser,Number(change.project_id))).map(change=>`${change.user_id}:${change.plan_date}`))];
    const beforeStates=new Map(productionChangeKeys.map(key=>{const [userId,date]=key.split(':');return [key,plannerDayState(Number(userId),date)];}));
    const userIds = plannerRawScopeUserIds(plan.id); const projectIds = plannerRawScopeProjectIds(plan.id);
    if (!userIds.length) throw appError('Snapshot RAW nie zawiera uczestników');
    const invalidProjectCount = one(`SELECT user_id,plan_date,COUNT(DISTINCT project_id) count FROM planner_raw_entries
      WHERE raw_plan_id=? AND transport_mode!='transport_only' GROUP BY user_id,plan_date HAVING count>3 LIMIT 1`, plan.id);
    if (invalidProjectCount) throw appError(`Nie można opublikować planu: ${invalidProjectCount.plan_date} zawiera więcej niż 3 projekty`);
    const conflictingAbsence = one(`SELECT entry.user_id,entry.plan_date FROM planner_raw_entries entry JOIN planner_raw_absences absence
      ON absence.raw_plan_id=entry.raw_plan_id AND absence.user_id=entry.user_id AND absence.absence_date=entry.plan_date
      WHERE entry.raw_plan_id=? LIMIT 1`, plan.id);
    if (conflictingAbsence) throw appError(`Nie można opublikować planu: ${conflictingAbsence.plan_date} zawiera pracę i nieobecność`);
    const managedProjectIds = projectIds.filter(projectId => canManagePlannerProject(currentUser, projectId));
    const unmanagedChangedProjectIds = [...new Set(changes.filter(change => change.kind === 'entries' && change.project_id && !managedProjectIds.includes(Number(change.project_id))).map(change => Number(change.project_id)))];
    const insert = db.prepare(`INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const userPlaceholders = userIds.map(() => '?').join(',');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`DELETE FROM system_absences WHERE user_id IN (${userPlaceholders}) AND absence_date BETWEEN ? AND ?`).run(...userIds, plan.from_date, plan.to_date);
      db.prepare(`INSERT INTO system_absences(user_id,absence_date,absence_type,note,created_by)
        SELECT user_id,absence_date,absence_type,note,? FROM planner_raw_absences WHERE raw_plan_id=?`).run(currentUser.id, plan.id);
      for (const projectId of managedProjectIds) {
        db.prepare(`DELETE FROM planner_entries WHERE project_id=? AND user_id IN (${userPlaceholders}) AND plan_date BETWEEN ? AND ?`).run(projectId, ...userIds, plan.from_date, plan.to_date);
        all('SELECT * FROM planner_raw_entries WHERE raw_plan_id=? AND project_id=? ORDER BY id', plan.id, projectId).forEach(entry => insert.run(projectId, entry.user_id, entry.plan_date, entry.shift, entry.controller_group_id, entry.work_mode, entry.transport_mode, entry.duration_hours, entry.work_period || '', entry.allocated_hours??null,entry.activity_order??0, entry.count_in_manpower, entry.vehicle_id, entry.note, currentUser.id));
        db.prepare(`DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id IN (${userPlaceholders}) AND plan_date BETWEEN ? AND ?`).run(projectId,...userIds,plan.from_date,plan.to_date);
        db.prepare(`INSERT INTO planner_time_adjustments(project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
          SELECT project_id,user_id,plan_date,0,0,0,NULL,NULL,overtime_raw_balance_override,overtime_weighted_balance_override,note,?
          FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND project_id=?`).run(currentUser.id,plan.id,projectId);
      }
      all('SELECT user_id,absence_date FROM planner_raw_absences WHERE raw_plan_id=?', plan.id).forEach(absence => {
        db.prepare('DELETE FROM planner_entries WHERE user_id=? AND plan_date=?').run(absence.user_id, absence.absence_date);
        db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND plan_date=? AND status='pending'").run(currentUser.id, absence.user_id, absence.absence_date);
      });
      db.prepare('UPDATE planner_raw_plans SET published_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(plan.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    let awaitingApproval = 0;
    for (const projectId of unmanagedChangedProjectIds) {
      const projectChanges = changes.filter(change => change.kind === 'entries' && Number(change.project_id) === projectId);
      const items = projectChanges.flatMap(change => {
        if (one('SELECT 1 FROM planner_raw_absences WHERE raw_plan_id=? AND user_id=? AND absence_date=?', plan.id, change.user_id, change.plan_date)) return [];
        const desiredRows = all('SELECT * FROM planner_raw_entries WHERE raw_plan_id=? AND project_id=? AND user_id=? AND plan_date=? ORDER BY id', plan.id, projectId, change.user_id, change.plan_date);
        const productionRows = all('SELECT * FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? ORDER BY id', projectId, change.user_id, change.plan_date);
        const workShape = rows => JSON.stringify(rows.filter(row => row.transport_mode !== 'transport_only').map(plannerRawEntryShape).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
        const transportOnlyUpdate = workShape(desiredRows) === workShape(productionRows);
        return [{ user_id: change.user_id, plan_date: change.plan_date, entries: desiredRows.map(row => ({ activity_type: row.transport_mode === 'transport_only' ? 'transport' : 'work', controller_group_id: row.controller_group_id, allow_without_area: row.controller_group_id ? 0 : 1, work_mode: row.work_mode, shift: row.shift, duration_hours: row.duration_hours, work_period:row.work_period||'',allocated_hours:row.allocated_hours??null,activity_order:Number(row.activity_order||0), count_in_manpower: row.count_in_manpower, vehicle_id: row.vehicle_id, note: row.note })), replace_all: 1, transport_only_update: transportOnlyUpdate ? 1 : 0, note: `Publikacja RAW · ${plan.name}` }];
      });
      if (items.length) awaitingApproval += createPlannerCrossProjectRequests({ target_project_id: projectId, items }, currentUser).awaiting_approval;
    }
    const changedDays = new Set(changes.map(change => `${change.user_id}:${change.plan_date}`));
    changedDays.forEach(key => { const [userId, planDate] = key.split(':'); syncPlannerOverlapReview(Number(userId), planDate, currentUser); });
    for(const key of productionChangeKeys){const [userId,planDate]=key.split(':');recordPlannerDayChange(Number(userId),planDate,beforeStates.get(key),plannerDayState(Number(userId),planDate),currentUser);}
    let notifiedUsers=0;
    if (Number(input.notify_users)) {
      const ids=[...new Set(changes.flatMap(change=>all("SELECT id FROM planner_information_queue WHERE project_id=? AND user_id=? AND plan_date=? AND status='pending'",activeProjectId(),change.user_id,change.plan_date).map(row=>row.id)))];
      if(ids.length)notifiedUsers=updatePlannerInformation({ids,notify_users:1,note:`Publikacja RAW · ${plan.name}`},currentUser).notified_users;
    }
    return { ok: true, published_at: one('SELECT published_at FROM planner_raw_plans WHERE id=?', plan.id).published_at, changes, awaiting_approval: awaitingApproval, notified_users: notifiedUsers };
  }

  function deletePlannerRawPlan(id, currentUser) {
    const plan = plannerRawPlanRow(id, currentUser); db.prepare('DELETE FROM planner_raw_plans WHERE id=?').run(plan.id); return { ok: true };
  }

  function createPlannerCrossProjectRequests(input, currentUser, manageTransaction=true, recordHistory=true) {
    const targetProjectId = asId(input.target_project_id);
    if (!targetProjectId || targetProjectId === activeProjectId()) throw appError('Wybierz inny projekt docelowy');
    if (!one('SELECT 1 FROM projects WHERE id=? AND active=1', targetProjectId)) throw appError('Projekt docelowy nie istnieje lub jest nieaktywny', 404);
    const directlyManaged = canManagePlannerProject(currentUser, targetProjectId);
    touchPlannerLock(currentUser);
    const requested = Array.isArray(input.items) ? input.items.slice(0, 200) : [];
    if (!requested.length) throw appError('Wybierz co najmniej jedną osobę i dzień');
    const prepared = requested.map(item => {
      const userId = asId(item.user_id); const planDate = nullableDate(item.plan_date);
      if (!userId || !planDate) throw appError('Każde zgłoszenie musi zawierać osobę i dzień');
      assertPlannerSharedUserUnlocked(userId, currentUser);
      validatePlannerUserDate(userId, planDate);
      if (!one(`SELECT 1 FROM project_memberships pm JOIN users u ON u.id=pm.user_id AND u.active=1
        WHERE pm.project_id=? AND pm.user_id=? AND pm.active=1 AND pm.planner_enabled=1`, targetProjectId, userId)) {
        throw appError('Wybrana osoba nie jest aktywnym uczestnikiem Plannera w projekcie docelowym');
      }
      if (one('SELECT 1 FROM system_absences WHERE user_id=? AND absence_date=?', userId, planDate)) throw appError('Nie można przypisać do innego projektu osoby mającej tego dnia urlop lub wolne');
      const explicitEntries = Array.isArray(item.entries);
      const areaIds = [...new Set((Array.isArray(item.controller_group_ids) ? item.controller_group_ids : []).map(asId).filter(Boolean))];
      const requestedEntries = explicitEntries ? item.entries : (areaIds.length ? areaIds : [null]).map(groupId => ({
        activity_type: 'work', controller_group_id: groupId, allow_without_area: groupId ? 0 : 1,
        work_mode: clean(item.work_mode) === 'offline' ? 'offline' : 'online', shift: clean(item.shift) || 'Dzień',
        count_in_manpower: Number(item.count_in_manpower) === 0 ? 0 : 1, note: clean(item.note)
      }));
      const transportOnlyUpdate = Number(item.transport_only_update) === 1;
      const replaceAll = explicitEntries || Number(item.replace_all) === 1;
      const normalized = normalizePlannerEntries(requestedEntries, targetProjectId);
      validatePlannerProjectLimit(userId, planDate, targetProjectId, normalized.some(entry => entry.activityType === 'work'));
      if (!normalized.length && !transportOnlyUpdate && !replaceAll) throw appError('Plan międzyprojektowy musi zawierać co najmniej jedną aktywność');
      if (transportOnlyUpdate && normalized.some(entry => entry.activityType !== 'transport')) throw appError('Bezpośrednia aktualizacja transportu może zawierać wyłącznie transport');
      const representative = normalized.find(entry => entry.activityType === 'work') || normalized[0] || { workMode: 'offline', shift: 'Dzień', countInManpower: 0, note: '' };
      return {
        userId, planDate,
        workMode: representative.workMode,
        shift: representative.shift,
        countInManpower: representative.countInManpower,
        note: clean(item.note || representative.note), normalized, transportOnlyUpdate,
        replaceAll
      };
    });
    const upsert = db.prepare(`INSERT INTO planner_cross_project_requests(
      source_project_id,target_project_id,user_id,plan_date,work_mode,shift,count_in_manpower,note,entries_json,status,requested_by
    ) VALUES(?,?,?,?,?,?,?,?,?,'pending',?) ON CONFLICT(source_project_id,target_project_id,user_id,plan_date) DO UPDATE SET
      work_mode=excluded.work_mode,shift=excluded.shift,count_in_manpower=excluded.count_in_manpower,note=excluded.note,
      entries_json=excluded.entries_json,
      status='pending',requested_by=excluded.requested_by,decided_by=NULL,decided_at=NULL,linked_entry_id=NULL,
      updated_at=CURRENT_TIMESTAMP`);
    const insertEntry = db.prepare(`INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,cross_project_request_id,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    let awaitingApproval = 0; let directlySaved = 0; const undoHistoryIds=[];
    if(manageTransaction)db.exec('BEGIN IMMEDIATE');
    try {
      prepared.forEach(item => {
        const before=plannerDayState(item.userId,item.planDate);
        before.pending_requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',item.userId,item.planDate);
        const rememberChange=()=>{if(!recordHistory)return;const after=plannerDayState(item.userId,item.planDate);after.pending_requests=all('SELECT * FROM planner_cross_project_requests WHERE user_id=? AND plan_date=? ORDER BY id',item.userId,item.planDate);let id=recordPlannerDayChange(item.userId,item.planDate,before,after,currentUser);if(!id&&JSON.stringify(before.pending_requests)!==JSON.stringify(after.pending_requests))id=Number(db.prepare("INSERT INTO planner_day_history(project_id,user_id,plan_date,action,before_json,after_json,changes_json,changed_by) VALUES(?,?,?,'update',?,?,'[]',?)").run(activeProjectId(),item.userId,item.planDate,JSON.stringify(before),JSON.stringify(after),currentUser.id).lastInsertRowid);if(id)undoHistoryIds.push(id);};
        const workEntries = item.normalized.filter(entry => entry.activityType === 'work');
        const transportEntries = item.normalized.filter(entry => entry.activityType === 'transport');
        if(workEntries.length)validatePlannerWorkMode(item.userId, item.planDate, targetProjectId, workEntries);
        if(!item.transportOnlyUpdate&&workEntries.length) validatePlannerAllocatedHours(item.userId,item.planDate,targetProjectId,workEntries);
        const insert = (entry, requestId = null, storageProjectId = targetProjectId) => Number(insertEntry.run(storageProjectId, item.userId, item.planDate, entry.shift, entry.groupId, entry.workMode, entry.transportMode, entry.durationHours, entry.workPeriod || '', entry.allocatedHours, entry.activityOrder, entry.countInManpower, entry.vehicleId, entry.note, requestId, currentUser.id).lastInsertRowid);
        if (item.transportOnlyUpdate) {
          touchPlannerGlobalLock(item.userId, item.planDate, currentUser);
          db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(item.userId, item.planDate);
          transportEntries.forEach(entry => insert(entry, null, activeProjectId()));
          directlySaved += 1;
          syncPlannerOverlapReview(item.userId, item.planDate, currentUser);
          rememberChange();
          return;
        }
        if (directlyManaged) {
          db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE target_project_id=? AND user_id=? AND plan_date=? AND status='pending'")
            .run(currentUser.id, targetProjectId, item.userId, item.planDate);
          db.prepare("DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only'").run(targetProjectId, item.userId, item.planDate);
          workEntries.forEach(entry => insert(entry));
          if (transportEntries.length) {
            touchPlannerGlobalLock(item.userId,item.planDate,currentUser);
            db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(item.userId,item.planDate);
            transportEntries.forEach(entry => insert(entry,null,activeProjectId()));
          }
          directlySaved += 1;
          syncPlannerOverlapReview(item.userId, item.planDate, currentUser);
          rememberChange();
          return;
        }
        // Oficjalny plan pozostaje aktywny do decyzji projektu docelowego.
        // Ostatnia propozycja zastępuje poprzednią, a transport jest globalny i bezpośredni.
        const proposalJson = JSON.stringify({
          operation: workEntries.length ? 'replace' : 'delete',
          entries: workEntries.map(entry => ({ activity_type:'work',controller_group_id:entry.groupId,allow_without_area:entry.groupId?0:1,work_mode:entry.workMode,shift:entry.shift,work_period:entry.workPeriod||'',allocated_hours:entry.allocatedHours,activity_order:entry.activityOrder,count_in_manpower:entry.countInManpower,note:entry.note }))
        });
        const existingRequest = one(`SELECT id,status FROM planner_cross_project_requests
          WHERE source_project_id=? AND target_project_id=? AND user_id=? AND plan_date=?`, activeProjectId(), targetProjectId, item.userId, item.planDate);
        if (existingRequest && existingRequest.status !== 'pending') {
          db.prepare('UPDATE planner_entries SET cross_project_request_id=NULL WHERE cross_project_request_id=?').run(existingRequest.id);
        }
        upsert.run(activeProjectId(), targetProjectId, item.userId, item.planDate, item.workMode, item.shift, item.countInManpower, item.note, proposalJson, currentUser.id);
        const requestId = Number(one(`SELECT id FROM planner_cross_project_requests WHERE source_project_id=? AND target_project_id=? AND user_id=? AND plan_date=?`, activeProjectId(), targetProjectId, item.userId, item.planDate).id);
        db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE target_project_id=? AND user_id=? AND plan_date=? AND status='pending' AND id!=?")
          .run(currentUser.id, targetProjectId, item.userId, item.planDate, requestId || 0);
        if (transportEntries.length) {
          touchPlannerGlobalLock(item.userId,item.planDate,currentUser);
          db.prepare("DELETE FROM planner_entries WHERE user_id=? AND plan_date=? AND transport_mode='transport_only'").run(item.userId,item.planDate);
          transportEntries.forEach(entry => insert(entry,null,activeProjectId()));
        }
        awaitingApproval += 1;
        syncPlannerOverlapReview(item.userId, item.planDate, currentUser);
        rememberChange();
      });
      if(manageTransaction)db.exec('COMMIT');
    } catch (error) { if(manageTransaction)db.exec('ROLLBACK'); throw error; }
    return { assigned: prepared.length, awaiting_approval: awaitingApproval, directly_saved: directlySaved, target_project_id: targetProjectId, direct_management: directlyManaged,undo_history_ids:undoHistoryIds };
  }

  function reviewPlannerCrossProjectRequest(id, input, currentUser) {
    const request = one(`SELECT request.*,source.code source_project_code,target.code target_project_code
      FROM planner_cross_project_requests request
      JOIN projects source ON source.id=request.source_project_id
      JOIN projects target ON target.id=request.target_project_id
      WHERE request.id=? AND request.target_project_id=?`, asId(id), activeProjectId());
    if (!request) throw appError('Nie znaleziono zgłoszenia międzyprojektowego', 404);
    if (request.status !== 'pending') throw appError('To zgłoszenie zostało już rozpatrzone', 409);
    const action = clean(input.action);
    if (!['approve', 'reject'].includes(action)) throw appError('Nieznana decyzja dla zgłoszenia');
    if (action === 'reject') {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE planner_cross_project_requests SET status='rejected',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(currentUser.id, request.id);
        syncPlannerOverlapReview(request.user_id, request.plan_date, currentUser);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { id: request.id, status: 'rejected' };
    }
    if (one('SELECT 1 FROM system_absences WHERE user_id=? AND absence_date=?', request.user_id, request.plan_date)) throw appError('Nie można zaakceptować przypisania: osoba ma tego dnia urlop lub wolne');
    if (!one('SELECT 1 FROM users WHERE id=? AND active=1', request.user_id)) throw appError('Użytkownik nie jest już aktywny', 409);
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = plannerDayState(request.user_id, request.plan_date, activeProjectId());
      const payload = plannerCrossProjectProposal(request.entries_json);
      let proposal = payload.entries;
      if (payload.operation !== 'delete' && payload.legacy && !proposal.length) proposal = [{ activity_type:'work',controller_group_id:null,allow_without_area:1,work_mode:request.work_mode,shift:request.shift,count_in_manpower:request.count_in_manpower,note:request.note }];
      const normalized = payload.operation === 'delete' ? [] : normalizePlannerEntries(proposal, activeProjectId()).filter(entry => entry.activityType === 'work');
      validatePlannerWorkMode(request.user_id, request.plan_date, activeProjectId(), normalized);
      db.prepare("DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? AND transport_mode!='transport_only'").run(activeProjectId(),request.user_id,request.plan_date);
      const insert = db.prepare(`INSERT INTO planner_entries(project_id,user_id,plan_date,shift,controller_group_id,work_mode,transport_mode,duration_hours,work_period,allocated_hours,activity_order,count_in_manpower,vehicle_id,note,cross_project_request_id,created_by) VALUES(?,?,?,?,?,?, 'none',0,?,?,?,?,?,?,?,?)`);
      const entryIds = normalized.map(entry => Number(insert.run(activeProjectId(),request.user_id,request.plan_date,entry.shift,entry.groupId,entry.workMode,entry.workPeriod || '',entry.allocatedHours, entry.activityOrder,entry.countInManpower,null,entry.note,request.id,currentUser.id).lastInsertRowid));
      db.prepare("UPDATE planner_cross_project_requests SET status='approved',decided_by=?,linked_entry_id=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(currentUser.id, entryIds[0] || null, request.id);
      syncPlannerOverlapReview(request.user_id, request.plan_date, currentUser);
      db.prepare(`UPDATE planner_overlap_reviews SET status='approved',decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
        WHERE user_id=? AND plan_date=? AND project_id IN (?,?)`).run(currentUser.id, request.user_id, request.plan_date, request.source_project_id, request.target_project_id);
      recordPlannerDayChange(request.user_id, request.plan_date, before, plannerDayState(request.user_id,request.plan_date,activeProjectId()), currentUser, activeProjectId());
      db.exec('COMMIT');
      return { id: request.id, status: 'approved', operation: payload.operation, entry_id: entryIds[0] || null };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function movePlannerEntry(input, currentUser) {
    const entryIds = [...new Set((Array.isArray(input.entry_ids) ? input.entry_ids : [input.entry_id]).map(asId).filter(Boolean))].slice(0, 30);
    if (!entryIds.length) throw appError('Wybierz co najmniej jedną aktywność Plannera');
    const entries = all(`SELECT * FROM planner_entries WHERE (project_id=? OR transport_mode='transport_only') AND id IN (${entryIds.map(() => '?').join(',')}) ORDER BY id`, activeProjectId(), ...entryIds);
    if (entries.length !== entryIds.length) throw appError('Nie znaleziono jednego z zaznaczonych przypisań Plannera', 404);
    const entry = entries[0];
    if (entries.some(item => Number(item.user_id) !== Number(entry.user_id) || item.plan_date !== entry.plan_date)) throw appError('Przenoszone aktywności muszą pochodzić z jednego dnia i od jednego pracownika');
    const targetUserId = asId(input.target_user_id);
    const targetDate = nullableDate(input.target_date);
    if (!targetUserId || !targetDate) throw appError('Pracownik i dzień docelowy są wymagane');
    if (entry.user_id === targetUserId && entry.plan_date === targetDate) return plannerData(targetDate, targetDate, currentUser);
    touchPlannerLock(currentUser);
    assertPlannerSharedUserUnlocked(entry.user_id, currentUser);
    assertPlannerSharedUserUnlocked(targetUserId, currentUser);
    validatePlannerUserDate(targetUserId, targetDate);
    if (one('SELECT 1 FROM system_absences WHERE user_id=? AND absence_date=?', targetUserId, targetDate)) throw appError('Nie można przenieść aktywności na dzień oznaczony jako urlop lub wolne');
    const sourceBefore=plannerDayState(entry.user_id,entry.plan_date); const targetBefore=plannerDayState(targetUserId,targetDate);
    const sourceRows = all("SELECT * FROM planner_entries WHERE user_id=? AND plan_date=? AND (project_id=? OR transport_mode='transport_only') ORDER BY id", entry.user_id, entry.plan_date, activeProjectId());
    const targetRows = all("SELECT * FROM planner_entries WHERE user_id=? AND plan_date=? AND (project_id=? OR transport_mode='transport_only') ORDER BY id", targetUserId, targetDate, activeProjectId());
    const selectedIds = new Set(entries.map(item => Number(item.id)));
    const moved = entries.map(item => ({ id: item.id, controller_group_id: item.controller_group_id, work_mode: item.work_mode, shift: item.shift, transport_mode: item.transport_mode, duration_hours: item.duration_hours, work_period:item.work_period||'',allocated_hours:item.allocated_hours,activity_order:Number(item.activity_order||0), count_in_manpower: item.count_in_manpower, vehicle_id: item.vehicle_id, note: item.note }));
    const target = normalizePlannerEntries([...targetRows, ...moved]);
    const source = normalizePlannerEntries(sourceRows.filter(row => !selectedIds.has(Number(row.id))));
    validatePlannerWorkMode(targetUserId,targetDate,activeProjectId(),target);
    db.exec('BEGIN IMMEDIATE');
    try {
      replacePlannerDay(targetUserId, targetDate, target, currentUser);
      if (!Number(input.copy)) replacePlannerDay(entry.user_id, entry.plan_date, source, currentUser);
      recordPlannerDayChange(targetUserId,targetDate,targetBefore,plannerDayState(targetUserId,targetDate),currentUser);
      if(!Number(input.copy)) recordPlannerDayChange(entry.user_id,entry.plan_date,sourceBefore,plannerDayState(entry.user_id,entry.plan_date),currentUser);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const from = entry.plan_date < targetDate ? entry.plan_date : targetDate;
    const to = entry.plan_date > targetDate ? entry.plan_date : targetDate;
    return plannerData(from, to, currentUser);
  }

  function deletePlannerEntry(id, currentUser) {
    touchPlannerLock(currentUser);
    const entry = one("SELECT * FROM planner_entries WHERE id=? AND (project_id=? OR transport_mode='transport_only')", asId(id), activeProjectId());
    if (!entry) throw appError('Nie znaleziono aktywności Plannera', 404);
    assertPlannerSharedUserUnlocked(entry.user_id, currentUser);
    if(entry.transport_mode==='transport_only') touchPlannerGlobalLock(entry.user_id,entry.plan_date,currentUser);
    const before=plannerDayState(entry.user_id,entry.plan_date);
    db.prepare('DELETE FROM planner_entries WHERE id=?').run(entry.id);
    syncPlannerOverlapReview(entry.user_id, entry.plan_date, currentUser);
    recordPlannerDayChange(entry.user_id,entry.plan_date,before,plannerDayState(entry.user_id,entry.plan_date),currentUser);
    return plannerData(entry.plan_date, entry.plan_date, currentUser);
  }

  function movePlannerDay(input, currentUser) {
    const sourceUserId = asId(input.source_user_id); const targetUserId = asId(input.target_user_id);
    const sourceDate = nullableDate(input.source_date); const targetDate = nullableDate(input.target_date);
    if (!sourceUserId || !targetUserId || !sourceDate || !targetDate) throw appError('Dzień źródłowy i docelowy są wymagane');
    validatePlannerUserDate(sourceUserId, sourceDate); validatePlannerUserDate(targetUserId, targetDate);
    if (sourceUserId === targetUserId && sourceDate === targetDate) return plannerData(sourceDate, targetDate, currentUser);
    touchPlannerLock(currentUser);
    assertPlannerSharedUserUnlocked(sourceUserId, currentUser); assertPlannerSharedUserUnlocked(targetUserId, currentUser);
    const sourceBefore=plannerDayState(sourceUserId,sourceDate); const targetBefore=plannerDayState(targetUserId,targetDate);
    const entries = normalizePlannerEntries(all('SELECT * FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=? ORDER BY id', activeProjectId(), sourceUserId, sourceDate));
    validatePlannerWorkMode(targetUserId,targetDate,activeProjectId(),entries);
    const absence = one('SELECT * FROM system_absences WHERE user_id=? AND absence_date=?', sourceUserId, sourceDate);
    const adjustment = one('SELECT * FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?', activeProjectId(), sourceUserId, sourceDate);
    if (!entries.length && !absence && !adjustment) throw appError('Dzień źródłowy nie zawiera planu, urlopu ani korekty czasu');
    db.exec('BEGIN IMMEDIATE');
    try {
      replacePlannerDay(targetUserId, targetDate, absence ? [] : entries, currentUser);
      db.prepare('DELETE FROM system_absences WHERE user_id=? AND absence_date=?').run(targetUserId, targetDate);
      if (absence) db.prepare('INSERT INTO system_absences(user_id,absence_date,absence_type,note,created_by) VALUES(?,?,?,?,?)').run(targetUserId, targetDate, absence.absence_type, absence.note, currentUser.id);
      db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(activeProjectId(), targetUserId, targetDate);
      if (adjustment) db.prepare(`INSERT INTO planner_time_adjustments(project_id,user_id,plan_date,actual_hours_adjustment,overtime_raw_adjustment,overtime_weighted_adjustment,work_start_time,work_end_time,overtime_raw_balance_override,overtime_weighted_balance_override,note,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(activeProjectId(), targetUserId, targetDate, 0, 0, 0, null, null, adjustment.overtime_raw_balance_override, adjustment.overtime_weighted_balance_override, adjustment.note, currentUser.id);
      if (!Number(input.copy)) {
        replacePlannerDay(sourceUserId, sourceDate, [], currentUser);
        db.prepare('DELETE FROM system_absences WHERE user_id=? AND absence_date=?').run(sourceUserId, sourceDate);
        db.prepare('DELETE FROM planner_time_adjustments WHERE project_id=? AND user_id=? AND plan_date=?').run(activeProjectId(), sourceUserId, sourceDate);
      }
      recordPlannerDayChange(targetUserId,targetDate,targetBefore,plannerDayState(targetUserId,targetDate),currentUser);
      if(!Number(input.copy)) recordPlannerDayChange(sourceUserId,sourceDate,sourceBefore,plannerDayState(sourceUserId,sourceDate),currentUser);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return plannerData(sourceDate < targetDate ? sourceDate : targetDate, sourceDate > targetDate ? sourceDate : targetDate, currentUser);
  }

  function setPlannerRequirements(input, currentUser) {
    const projectId = plannerRequirementTargetProject(input.project_id);
    const planDate = nullableDate(input.plan_date);
    const groupId = asId(input.controller_group_id);
    if (!planDate) throw appError('Dzień zapotrzebowania jest wymagany');
    if (!groupId || clean(input.scope) === 'project') return setPlannerProjectRequirement(projectId, planDate, input, currentUser);
    if (!one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', groupId, projectId)) throw appError('Wybrany obszar nie należy do projektu');
    if (one('SELECT parent_id FROM controller_groups WHERE id=? AND project_id=?', groupId, projectId)?.parent_id) throw appError('Zapotrzebowanie można definiować tylko dla projektu i głównych obszarów');
    const values = { online: Math.max(0, Math.min(999, Number(input.online_required) || 0)), offline: Math.max(0, Math.min(999, Number(input.offline_required) || 0)) };
    db.exec('BEGIN IMMEDIATE');
    try { writePlannerRequirement(groupId, planDate, values, clean(input.note), currentUser, projectId); ensurePlannerProjectRequirementMinimum(projectId, planDate, currentUser); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    const effective = Object.fromEntries(['online', 'offline'].map(mode => [mode, Number(one(`SELECT required_count FROM planner_requirements
      WHERE project_id=? AND controller_group_id=? AND plan_date=? AND work_mode=?`, projectId, groupId, planDate, mode)?.required_count || 0)]));
    return { project_id: projectId, plan_date: planDate, controller_group_id: groupId, online_required: effective.online, offline_required: effective.offline };
  }

  function plannerRootRequirementSums(projectId, planDate) {
    const rows = all(`SELECT pr.work_mode,SUM(pr.required_count) required_count FROM planner_requirements pr
      JOIN controller_groups cg ON cg.id=pr.controller_group_id AND cg.parent_id IS NULL
      WHERE pr.project_id=? AND pr.plan_date=? GROUP BY pr.work_mode`, projectId, planDate);
    return Object.fromEntries(['online','offline'].map(mode => [mode, Number(rows.find(row => row.work_mode === mode)?.required_count || 0)]));
  }

  function writePlannerProjectRequirement(projectId, planDate, mode, required, note, currentUser) {
    db.prepare(`INSERT INTO planner_project_requirements(project_id,plan_date,work_mode,required_count,note,created_by)
      VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,plan_date,work_mode) DO UPDATE SET
      required_count=excluded.required_count,note=excluded.note,created_by=excluded.created_by,updated_at=CURRENT_TIMESTAMP`)
      .run(projectId,planDate,mode,required,note,currentUser.id);
  }

  function setPlannerProjectRequirement(projectId, planDate, input, currentUser) {
    const values = { online: Math.max(0, Math.min(999, Number(input.online_required) || 0)), offline: Math.max(0, Math.min(999, Number(input.offline_required) || 0)) };
    const minimum = plannerRootRequirementSums(projectId, planDate);
    if (values.online < minimum.online || values.offline < minimum.offline) throw appError(`Zapotrzebowanie projektu nie może być niższe niż suma głównych obszarów (ON ${minimum.online}, OFF ${minimum.offline})`);
    for (const mode of ['online','offline']) writePlannerProjectRequirement(projectId, planDate, mode, values[mode], clean(input.note), currentUser);
    return { project_id: projectId, plan_date: planDate, scope: 'project', online_required: values.online, offline_required: values.offline };
  }

  function ensurePlannerProjectRequirementMinimum(projectId, planDate, currentUser) {
    const minimum = plannerRootRequirementSums(projectId, planDate);
    for (const mode of ['online','offline']) {
      const current = Number(one('SELECT required_count FROM planner_project_requirements WHERE project_id=? AND plan_date=? AND work_mode=?', projectId, planDate, mode)?.required_count || 0);
      if (current < minimum[mode]) writePlannerProjectRequirement(projectId, planDate, mode, minimum[mode], 'Automatycznie podniesione do sumy głównych obszarów', currentUser);
    }
  }

  function plannerRequirementTargetProject(requestedProjectId) {
    const projectId = asId(requestedProjectId) || activeProjectId();
    if (projectId === activeProjectId()) return projectId;
    const related = one(`SELECT 1 FROM projects target WHERE target.id=? AND target.active=1 AND EXISTS(
      SELECT 1 FROM project_memberships current_pm JOIN project_memberships target_pm ON target_pm.user_id=current_pm.user_id
      WHERE current_pm.project_id=? AND current_pm.active=1 AND current_pm.planner_enabled=1
        AND target_pm.project_id=target.id AND target_pm.active=1 AND target_pm.planner_enabled=1
    )`, projectId, activeProjectId());
    if (!related) throw appError('Projekt nie jest powiązany z zespołem bieżącego Plannera', 403);
    return projectId;
  }

  function writePlannerRequirement(groupId, planDate, values, note, currentUser, projectId = activeProjectId()) {
    const upsert = db.prepare(`INSERT INTO planner_requirements(
      project_id,controller_group_id,plan_date,work_mode,required_count,manual_required_count,note,created_by
    ) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_id,controller_group_id,plan_date,work_mode) DO UPDATE SET
      required_count=excluded.required_count,manual_required_count=excluded.manual_required_count,note=excluded.note,created_by=excluded.created_by,updated_at=CURRENT_TIMESTAMP`);
    for (const mode of ['online', 'offline']) upsert.run(projectId, groupId, planDate, mode, values[mode], values[mode], note, currentUser.id);
  }

  function enforcePlannerRequirementHierarchy(planDates, currentUser, projectId = activeProjectId()) {
    const groups = hierarchyData(projectId).groups.slice().sort((left, right) => Number(right.depth || 0) - Number(left.depth || 0));
    const upsert = db.prepare(`INSERT INTO planner_requirements(project_id,controller_group_id,plan_date,work_mode,required_count,manual_required_count,note,created_by)
      VALUES(?,?,?,?,?,0,'Automatyczne minimum z sumy podobszarów',?)
      ON CONFLICT(project_id,controller_group_id,plan_date,work_mode) DO UPDATE SET
      required_count=excluded.required_count,manual_required_count=COALESCE(planner_requirements.manual_required_count,planner_requirements.required_count),updated_at=CURRENT_TIMESTAMP`);
    for (const planDate of new Set(planDates)) for (const mode of ['online', 'offline']) for (const group of groups) {
      const children = groups.filter(candidate => Number(candidate.parent_id || 0) === Number(group.id));
      const row = one('SELECT required_count,manual_required_count FROM planner_requirements WHERE project_id=? AND controller_group_id=? AND plan_date=? AND work_mode=?', projectId, group.id, planDate, mode);
      const manual = Number(row?.manual_required_count ?? row?.required_count ?? 0);
      const childrenRequired = children.reduce((sum, child) => sum + Number(one('SELECT required_count FROM planner_requirements WHERE project_id=? AND controller_group_id=? AND plan_date=? AND work_mode=?', projectId, child.id, planDate, mode)?.required_count || 0), 0);
      const required = Math.max(manual, childrenRequired);
      if (required > 0 || manual > 0) upsert.run(projectId, Number(group.id), planDate, mode, required, currentUser.id);
      else db.prepare('DELETE FROM planner_requirements WHERE project_id=? AND controller_group_id=? AND plan_date=? AND work_mode=?').run(projectId, group.id, planDate, mode);
    }
  }

  function setPlannerRequirementsBatch(input, currentUser) {
    const projectId = plannerRequirementTargetProject(input.project_id);
    const items = Array.isArray(input.items) ? input.items.slice(0, 2000) : [];
    if (!items.length) throw appError('Brak danych zapotrzebowania do zapisania');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items.filter(item => asId(item.controller_group_id))) {
        const planDate = nullableDate(item.plan_date); const groupId = asId(item.controller_group_id);
        if (!planDate || !groupId || !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', groupId, projectId)) throw appError('Dzień i obszar zapotrzebowania są wymagane');
        if (one('SELECT parent_id FROM controller_groups WHERE id=? AND project_id=?', groupId, projectId)?.parent_id) throw appError('Zapotrzebowanie można definiować tylko dla głównych obszarów');
        writePlannerRequirement(groupId, planDate, { online: Math.max(0, Math.min(999, Number(item.online_required) || 0)), offline: Math.max(0, Math.min(999, Number(item.offline_required) || 0)) }, clean(item.note), currentUser, projectId);
      }
      const dates = [...new Set(items.map(item => nullableDate(item.plan_date)).filter(Boolean))];
      for (const planDate of dates) ensurePlannerProjectRequirementMinimum(projectId, planDate, currentUser);
      for (const item of items.filter(item => !asId(item.controller_group_id))) setPlannerProjectRequirement(projectId, nullableDate(item.plan_date), item, currentUser);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { saved: items.length, project_id: projectId };
  }

  function savePlannerHoliday(id, input, currentUser) {
    const holidayDate = nullableDate(input.holiday_date);
    const name = clean(input.name);
    if (!holidayDate || !name) throw appError('Data i nazwa święta są wymagane');
    let recordId = asId(id);
    if (recordId) {
      const result = db.prepare('UPDATE system_holidays SET holiday_date=?,name=? WHERE id=?').run(holidayDate, name, recordId);
      if (!result.changes) throw appError('Nie znaleziono święta', 404);
    } else {
      db.prepare(`INSERT INTO system_holidays(holiday_date,name,created_by) VALUES(?,?,?)
        ON CONFLICT(holiday_date) DO UPDATE SET name=excluded.name`).run(holidayDate, name, currentUser.id);
      recordId = one('SELECT id FROM system_holidays WHERE holiday_date=?', holidayDate).id;
    }
    return one('SELECT * FROM system_holidays WHERE id=?', recordId);
  }

  function savePlannerHolidaysBulk(input, currentUser) {
    const items = Array.isArray(input.items) ? input.items.slice(0, 366) : [];
    if (!items.length) throw appError('Brak świąt do zapisania');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const holidayDate = nullableDate(item.holiday_date);
        const name = clean(item.name);
        if (!holidayDate || !name) throw appError('Każdy wiersz musi zawierać datę RRRR-MM-DD i nazwę święta');
        db.prepare(`INSERT INTO system_holidays(holiday_date,name,created_by) VALUES(?,?,?)
          ON CONFLICT(holiday_date) DO UPDATE SET name=excluded.name`).run(holidayDate, name, currentUser.id);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { saved: items.length };
  }

  function deletePlannerHoliday(id) {
    const result = db.prepare('DELETE FROM system_holidays WHERE id=?').run(asId(id));
    if (!result.changes) throw appError('Nie znaleziono święta', 404);
  }

  function savePlannerVehicle(id, input) {
    const code = clean(input.code).toLocaleUpperCase('pl-PL');
    const registrationNumber = clean(input.registration_number).toLocaleUpperCase('pl-PL');
    if (!/^T[1-9]\d*$/.test(code)) throw appError('Kod auta musi mieć format T1, T2, T3 itd. Kod T jest zarezerwowany dla transportu bez wskazanego auta');
    if (!registrationNumber || registrationNumber.length > 32) throw appError('Numer rejestracyjny jest wymagany i może mieć maksymalnie 32 znaki');
    const duplicate = one(`SELECT id FROM planner_vehicles WHERE active=1 AND id!=? AND
      (code=? COLLATE NOCASE OR registration_number=? COLLATE NOCASE)`, asId(id) || 0, code, registrationNumber);
    if (duplicate) throw appError('Kod auta lub numer rejestracyjny jest już używany na globalnej liście aut');
    let vehicleId = asId(id);
    if (vehicleId) {
      const result = db.prepare('UPDATE planner_vehicles SET code=?,registration_number=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND active=1')
        .run(code, registrationNumber, vehicleId);
      if (!result.changes) throw appError('Nie znaleziono auta', 404);
    } else {
      const sortOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM planner_vehicles').value;
      vehicleId = insertRecord('planner_vehicles', { project_id: activeProjectId(), code, registration_number: registrationNumber, sort_order: sortOrder, active: 1 });
    }
    return one('SELECT * FROM planner_vehicles WHERE id=?', vehicleId);
  }

  function deletePlannerVehicle(id) {
    const result = db.prepare('DELETE FROM planner_vehicles WHERE id=?').run(asId(id));
    if (!result.changes) throw appError('Nie znaleziono auta', 404);
  }

  function reviewPlannerOverlap(input, currentUser) {
    const userId = asId(input.user_id);
    const planDate = nullableDate(input.plan_date);
    const action = clean(input.action);
    if (!userId || !planDate || !['approve', 'reject'].includes(action)) throw appError('Nieprawidłowa decyzja dla kolizji planu');
    const review = one('SELECT * FROM planner_overlap_reviews WHERE project_id=? AND user_id=? AND plan_date=?', activeProjectId(), userId, planDate);
    if (!review) throw appError('Nie znaleziono kolizji wymagającej decyzji', 404);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'reject') {
        db.prepare('DELETE FROM planner_entries WHERE project_id=? AND user_id=? AND plan_date=?').run(activeProjectId(), userId, planDate);
        db.prepare('DELETE FROM planner_overlap_reviews WHERE project_id!=? AND user_id=? AND plan_date=?').run(activeProjectId(), userId, planDate);
      }
      db.prepare(`UPDATE planner_overlap_reviews SET status=?,decided_by=?,decided_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
        WHERE project_id=? AND user_id=? AND plan_date=?`).run(action === 'approve' ? 'approved' : 'rejected', currentUser.id, activeProjectId(), userId, planDate);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return plannerData(planDate, planDate, currentUser);
  }

  function assignPlannerWork(input, currentUser) {
    const userId = asId(input.user_id);
    const planDate = nullableDate(input.plan_date);
    if (!userId || !planDate) throw appError('Pracownik i data są wymagane');
    validatePlannerUserDate(userId, planDate);
    const items = [...new Map((Array.isArray(input.items) ? input.items : []).map(item => [`${item.entity_type}:${asId(item.entity_id)}`, { entity_type: item.entity_type, entity_id: asId(item.entity_id) }])).values()].filter(item => ['task', 'status', 'point'].includes(item.entity_type) && item.entity_id);
    if (!items.length) throw appError('Wybierz co najmniej jeden element do przypisania');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const table = TABLES[item.entity_type];
        if (!one(`SELECT 1 FROM ${table} WHERE id=? AND project_id=?`, item.entity_id, activeProjectId())) throw appError('Wybrany element nie należy do projektu');
        const before = baseSnapshot(item.entity_type, item.entity_id);
        if (item.entity_type === 'task') {
          db.prepare(`INSERT INTO task_assignees(project_id,task_id,user_id,assigned_directly) VALUES(?,?,?,1)
            ON CONFLICT(task_id,user_id) DO UPDATE SET assigned_directly=1`).run(activeProjectId(), item.entity_id, userId);
          db.prepare(`UPDATE tasks SET owner_user_id=COALESCE(owner_user_id,?),owner=CASE WHEN owner_user_id IS NULL THEN ? ELSE owner END,start_date=COALESCE(start_date,?),updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`).run(userId, userName(userId), planDate, item.entity_id, activeProjectId());
        } else if (item.entity_type === 'status') {
          throw appError('Przypisywanie odpowiedzialnych do punktów statusu jest wyłączone');
        } else {
          db.prepare('UPDATE open_points SET owner_user_id=?,owner=?,start_date=COALESCE(start_date,?),updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?').run(userId, userName(userId), planDate, item.entity_id, activeProjectId());
        }
        writeAudit(item.entity_type, item.entity_id, 'update', currentUser, before, baseSnapshot(item.entity_type, item.entity_id));
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { assigned: items.length, user_id: userId, plan_date: planDate };
  }

  function calendarData(input, currentUser) {
    const range = safeDateRange(input.from, input.to, 366);
    const scopeControllers = controllersForScope(input.scope || 'all');
    const controllerIds = new Set(scopeControllers.map(row => row.id));
    const types = new Set(Array.isArray(input.types) && input.types.length ? input.types : ['task', 'point', 'status', 'goal', 'note', 'annotation']);
    const priorities = new Set(Array.isArray(input.priorities) ? input.priorities.filter(Boolean) : []);
    const onlyMine = Boolean(input.only_mine);
    const category = clean(input.category);
    const isMentioned = (type, id) => mentionIds(type, id).includes(currentUser.id);
    const events = [];
    const eventKeys = new Set();
    const calendarGroupCache = new Map();
    const push = event => {
      if ((event.controller_id || event.controller_group_id) && !matchesHierarchyScope(event, controllerIds, calendarGroupCache)) return;
      if (category && !String(event.category || '').toLocaleLowerCase('pl').includes(category.toLocaleLowerCase('pl'))) return;
      if (priorities.size && ['task', 'point', 'status', 'goal'].includes(event.entity_type) && !priorities.has(event.priority || 'Medium')) return;
      if (onlyMine && !event.related_to_me) return;
      const key = `${event.entity_type}:${event.entity_id}:${event.start_date}:${event.end_date}`;
      if (eventKeys.has(key)) return;
      eventKeys.add(key);
      events.push(event);
    };
    const taskList = taskRows(input.scope || 'all', currentUser);
    const pointList = pointRows(input.scope || 'all', currentUser);
    const statusList = statusRows(input.scope || 'all', currentUser);
    const noteList = noteRows(input.scope || 'all', null, null, currentUser);
    const goalList = goalRows(input.scope || 'all', currentUser);
    if (types.has('task')) for (const row of taskList) {
      const start = row.start_date || row.due_date;
      const end = row.due_date || row.start_date;
      if (!start || !end) continue;
      if (end < range.from || start > range.to) continue;
      const ownSubtasks = row.checklist.filter(item => item.owner_user_id === currentUser.id);
      push({ entity_type: 'task', entity_id: row.id, title: row.title, start_date: start, end_date: end, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: row.category, priority: row.priority, status: row.status, assigned_names: row.owner_name, due_date: row.due_date, color: row.status === 'Done' ? 'green' : row.due_date && row.due_date < new Date().toISOString().slice(0, 10) ? 'red' : 'blue', related_to_me: row.assignee_user_ids.includes(currentUser.id) || row.created_by === currentUser.id || isMentioned('task', row.id) || ownSubtasks.length > 0 });
    }
    if (types.has('point')) for (const row of pointList) {
      const mine = row.owner_user_id === currentUser.id || row.created_by === currentUser.id || isMentioned('point', row.id);
      const start = row.start_date || row.due_date, end = row.due_date || row.start_date;
      if (start && end && end >= range.from && start <= range.to) push({ entity_type: 'point', entity_id: row.id, title: row.title, start_date: start, end_date: end, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: row.category, priority: row.priority, status: row.status, assigned_names: row.owner_name, due_date: row.due_date, color: row.status === 'Closed' ? 'green' : row.due_date < new Date().toISOString().slice(0, 10) ? 'red' : 'amber', related_to_me: mine });
      if (row.reminder_date && row.reminder_date >= range.from && row.reminder_date <= range.to) push({ entity_type: 'point', entity_id: row.id, title: `Przypomnienie · ${row.title}`, start_date: row.reminder_date, end_date: row.reminder_date, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: row.category, priority: row.priority, status: row.status, assigned_names: row.owner_name, due_date: row.due_date, color: row.status === 'Closed' ? 'green' : row.reminder_date < new Date().toISOString().slice(0, 10) ? 'red' : 'amber', related_to_me: mine });
    }
    if (types.has('status')) for (const row of statusList) {
      const date = row.checked_on || String(row.created_at).slice(0, 10);
      if (date < range.from || date > range.to) continue;
      push({ entity_type: 'status', entity_id: row.id, title: row.function_detail, start_date: date, end_date: date, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: row.category, priority: row.criticality, status: row.status, assigned_names: row.responsible_name, color: row.status === 'Done' ? 'green' : row.status === 'Blocked' ? 'red' : 'violet', related_to_me: row.responsible_user_ids.includes(currentUser.id) || row.created_by === currentUser.id });
    }
    if (types.has('goal')) for (const row of goalList) if (row.due_date && row.due_date >= range.from && row.due_date <= range.to) push({ entity_type: 'goal', entity_id: row.id, title: row.title, start_date: row.due_date, end_date: row.due_date, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: 'Kamień milowy', priority: row.priority, status: row.status, assigned_names: row.created_by_name, due_date: row.due_date, color: row.status === 'Done' ? 'green' : 'blue', related_to_me: row.created_by === currentUser.id });
    if (types.has('note')) for (const row of noteList) if (row.note_date >= range.from && row.note_date <= range.to) push({ entity_type: 'note', entity_id: row.id, title: `${row.type} · ${row.content.slice(0, 70)}`, start_date: row.note_date, end_date: row.note_date, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, category: row.type, status: row.shift, assigned_names: row.created_by_name || row.author, color: 'gray', related_to_me: row.created_by === currentUser.id || isMentioned('note', row.id) });
    if (types.has('annotation')) {
      const groupControllers = new Map();
      const annotationHierarchy = hierarchyData();
      const scopeMatches = scope => {
        if (scope.scope_type === 'project') return true;
        if (scope.scope_type === 'controller') return controllerIds.has(Number(scope.scope_id));
        if (!groupControllers.has(Number(scope.scope_id))) {
          const group = annotationHierarchy.groupMap.get(Number(scope.scope_id));
          const ids = group ? annotationHierarchy.controllers.filter(item => item.group_path.slice(0, group.path_names.length).every((name, index) => name === group.path_names[index])).map(item => Number(item.id)) : [];
          groupControllers.set(Number(scope.scope_id), ids);
        }
        return groupControllers.get(Number(scope.scope_id)).some(controllerId => controllerIds.has(controllerId));
      };
      for (const row of calendarAnnotationRows().filter(item => item.end_date >= range.from && item.start_date <= range.to && item.scopes.some(scopeMatches))) {
        push({ ...row, controller_id: null, controller_group_id: null, controller_label: row.scope_label, entity_type: 'annotation', entity_id: row.id, category: 'Adnotacja', status: '', assigned_names: row.assigned_user_name || row.created_by_name, color: 'blue', related_to_me: row.assigned_user_id === currentUser.id || row.created_by === currentUser.id });
      }
    }
    const maps = {
      task: new Map(taskList.map(row => [row.id, row])), point: new Map(pointList.map(row => [row.id, row])),
      status: new Map(statusList.map(row => [row.id, row])), note: new Map(noteList.map(row => [row.id, row])), goal: new Map(goalList.map(row => [row.id, row]))
    };
    for (const placement of all('SELECT * FROM calendar_item_dates WHERE project_id=? AND calendar_date BETWEEN ? AND ? ORDER BY calendar_date,id', activeProjectId(), range.from, range.to)) {
      if (!types.has(placement.entity_type)) continue;
      const row = maps[placement.entity_type]?.get(placement.entity_id);
      if (!row) continue;
      const common = { entity_type: placement.entity_type, entity_id: row.id, start_date: placement.calendar_date, end_date: placement.calendar_date, controller: row.controller, controller_label: row.controller_label, controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: row.category || row.type || (placement.entity_type === 'goal' ? 'Kamień milowy' : ''), priority: row.priority || row.criticality || 'Medium', status: row.status || row.shift, due_date: row.due_date, scheduled: true };
      if (placement.entity_type === 'task') push({ ...common, title: row.title, assigned_names: row.owner_name, color: 'blue', related_to_me: row.assignee_user_ids.includes(currentUser.id) || row.created_by === currentUser.id || isMentioned('task', row.id) });
      if (placement.entity_type === 'point') push({ ...common, title: row.title, assigned_names: row.owner_name, color: 'amber', related_to_me: row.owner_user_id === currentUser.id || row.created_by === currentUser.id || isMentioned('point', row.id) });
      if (placement.entity_type === 'status') push({ ...common, title: row.function_detail, assigned_names: row.responsible_name, color: 'violet', related_to_me: row.responsible_user_ids.includes(currentUser.id) || row.created_by === currentUser.id });
      if (placement.entity_type === 'note') push({ ...common, title: `${row.type} · ${row.content.slice(0, 70)}`, assigned_names: row.created_by_name || row.author, color: 'gray', related_to_me: row.created_by === currentUser.id || isMentioned('note', row.id) });
      if (placement.entity_type === 'goal') push({ ...common, title: row.title, assigned_names: row.created_by_name, color: 'blue', related_to_me: row.created_by === currentUser.id });
    }
    events.sort((a, b) => a.start_date.localeCompare(b.start_date) || Number(b.entity_type === 'annotation') - Number(a.entity_type === 'annotation') || a.entity_type.localeCompare(b.entity_type) || a.title.localeCompare(b.title, 'pl'));
    const holidays = all('SELECT holiday_date,name FROM system_holidays WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date', range.from, range.to);
    return { ...range, events, holidays };
  }

  function saveCalendarItems(input, currentUser) {
    const calendarDate = nullableDate(input.calendar_date);
    if (!calendarDate) throw appError('Wybierz poprawną datę kalendarza');
    const items = [...new Map((Array.isArray(input.items) ? input.items : []).map(item => [`${item.entity_type}:${asId(item.entity_id)}`, { entity_type: item.entity_type, entity_id: asId(item.entity_id) }])).values()].filter(item => TABLES[item.entity_type] && item.entity_id);
    if (!items.length) throw appError('Wybierz co najmniej jeden element');
    const insert = db.prepare('INSERT OR IGNORE INTO calendar_item_dates(project_id,entity_type,entity_id,calendar_date,created_by) VALUES(?,?,?,?,?)');
    let added = 0;
    for (const item of items) {
      if (!one(`SELECT 1 FROM ${TABLES[item.entity_type]} WHERE id=? AND project_id=?`, item.entity_id, activeProjectId())) throw appError('Wybrany element nie należy do projektu');
      added += Number(insert.run(activeProjectId(), item.entity_type, item.entity_id, calendarDate, currentUser.id).changes || 0);
    }
    return { added, calendar_date: calendarDate };
  }

  function annotationScopeRows(annotationId, hierarchy = hierarchyData()) {
    return all('SELECT scope_type,scope_id FROM calendar_annotation_scopes WHERE annotation_id=? ORDER BY scope_type,scope_id', annotationId).map(scope => {
      const group = scope.scope_type === 'group' ? hierarchy.groupMap.get(Number(scope.scope_id)) : null;
      const controllerItem = scope.scope_type === 'controller' ? hierarchy.controllers.find(item => Number(item.id) === Number(scope.scope_id)) : null;
      const label = scope.scope_type === 'project' ? 'Cały projekt' : group?.path_label || controllerItem?.hierarchy_label || controllerItem?.display_name || 'Usunięty zakres';
      return { ...scope, ref: `${scope.scope_type}:${scope.scope_id}`, label };
    });
  }

  function normalizeAnnotationScopes(input) {
    const raw = Array.isArray(input.scope_refs) ? input.scope_refs : Array.isArray(input.scopes) ? input.scopes.map(scope => scope.ref || `${scope.scope_type}:${scope.scope_id}`) : input.controller_id ? [`controller:${input.controller_id}`] : ['project:0'];
    const parsed = [...new Map(raw.map(value => {
      const [scopeType, rawId] = String(value).split(':');
      const scopeId = scopeType === 'project' ? 0 : asId(rawId);
      return [`${scopeType}:${scopeId || 0}`, { scope_type: scopeType, scope_id: scopeId || 0 }];
    })).values()].filter(scope => ['project', 'group', 'controller'].includes(scope.scope_type) && (scope.scope_type === 'project' || scope.scope_id));
    if (!parsed.length || parsed.some(scope => scope.scope_type === 'project')) return [{ scope_type: 'project', scope_id: 0 }];
    for (const scope of parsed) {
      if (scope.scope_type === 'group' && !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=?', scope.scope_id, activeProjectId())) throw appError('Wybrany obszar nie należy do projektu');
      if (scope.scope_type === 'controller' && !one('SELECT 1 FROM controllers WHERE id=? AND project_id=?', scope.scope_id, activeProjectId())) throw appError('Wybrany sterownik nie należy do projektu');
    }
    return parsed;
  }

  function setCalendarAnnotationScopes(annotationId, scopes) {
    db.prepare('DELETE FROM calendar_annotation_scopes WHERE annotation_id=?').run(annotationId);
    const insert = db.prepare('INSERT INTO calendar_annotation_scopes(annotation_id,scope_type,scope_id) VALUES(?,?,?)');
    scopes.forEach(scope => insert.run(annotationId, scope.scope_type, scope.scope_id));
  }

  function decorateCalendarAnnotation(row, hierarchy = hierarchyData()) {
    const scopes = annotationScopeRows(row.id, hierarchy);
    return { ...row, scopes, scope_refs: scopes.map(scope => scope.ref), scope_labels: scopes.map(scope => scope.label), scope_label: scopes.map(scope => scope.label).join(', ') || 'Cały projekt' };
  }

  function saveCalendarAnnotation(id, input, currentUser) {
    const title = clean(input.title);
    const startDate = nullableDate(input.start_date);
    const endDate = nullableDate(input.end_date) || startDate;
    if (!title || !startDate) throw appError('Tytuł i data rozpoczęcia są wymagane');
    if (endDate < startDate) throw appError('Data końcowa nie może być wcześniejsza od początkowej');
    const scopes = normalizeAnnotationScopes(input);
    const controllerId = scopes.length === 1 && scopes[0].scope_type === 'controller' ? scopes[0].scope_id : null;
    const assignedUserId = asId(input.assigned_user_id);
    if (assignedUserId && !one('SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1', activeProjectId(), assignedUserId)) throw appError('Użytkownik nie jest aktywny w projekcie');
    const color = 'blue';
    const backgroundColor = hexColor(input.background_color, '#dcfce7');
    const textColor = hexColor(input.text_color, '#14532d');
    if (id) {
      const result = db.prepare(`UPDATE calendar_annotations SET title=?,description=?,start_date=?,end_date=?,controller_id=?,assigned_user_id=?,color=?,background_color=?,text_color=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`)
        .run(title, clean(input.description), startDate, endDate, controllerId, assignedUserId, color, backgroundColor, textColor, id, activeProjectId());
      if (!result.changes) throw appError('Nie znaleziono adnotacji', 404);
    } else id = insertRecord('calendar_annotations', { project_id: activeProjectId(), title, description: clean(input.description), start_date: startDate, end_date: endDate, controller_id: controllerId, assigned_user_id: assignedUserId, color, background_color: backgroundColor, text_color: textColor, created_by: currentUser.id });
    setCalendarAnnotationScopes(id, scopes);
    return decorateCalendarAnnotation(one('SELECT * FROM calendar_annotations WHERE id=? AND project_id=?', id, activeProjectId()));
  }

  function calendarAnnotationRows() {
    const hierarchy = hierarchyData();
    return all(`SELECT ca.*,c.code controller,c.leaf_code controller_name,u.display_name assigned_user_name,creator.display_name created_by_name
      FROM calendar_annotations ca LEFT JOIN controllers c ON c.id=ca.controller_id
      LEFT JOIN users u ON u.id=ca.assigned_user_id LEFT JOIN users creator ON creator.id=ca.created_by
      WHERE ca.project_id=? ORDER BY ca.start_date,ca.end_date,ca.id`, activeProjectId()).map(row => decorateCalendarAnnotation(row, hierarchy));
  }

  function deleteCalendarAnnotation(id) {
    const result = db.prepare('DELETE FROM calendar_annotations WHERE id=? AND project_id=?').run(id, activeProjectId());
    if (!result.changes) throw appError('Nie znaleziono adnotacji', 404);
  }

  function announcementRows(currentUser) {
    const hierarchy = hierarchyData();
    const groupMap = new Map(hierarchy.groups.map(group => [group.id, group]));
    return all(`SELECT a.*,u.display_name created_by_name FROM announcements a
      LEFT JOIN users u ON u.id=a.created_by WHERE a.project_id=? ORDER BY a.created_at DESC,a.id DESC`, activeProjectId()).filter(row => row.decision_status !== 'draft' || ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role)).map(row => {
      const scopeIds = all('SELECT controller_group_id FROM announcement_scopes WHERE announcement_id=? ORDER BY controller_group_id', row.id).map(item => item.controller_group_id);
      const recipientIds = all('SELECT user_id FROM announcement_users WHERE announcement_id=? ORDER BY user_id', row.id).map(item => item.user_id);
      const reads = all(`SELECT ar.user_id,ar.read_at,u.display_name FROM announcement_reads ar JOIN users u ON u.id=ar.user_id
        WHERE ar.announcement_id=? ORDER BY ar.read_at,u.display_name`, row.id);
      const projectAudienceIds = all(`SELECT pm.user_id FROM project_memberships pm JOIN users u ON u.id=pm.user_id
        WHERE pm.project_id=? AND pm.active=1 AND u.active=1 ORDER BY u.sort_order,u.display_name`, activeProjectId()).map(item => Number(item.user_id));
      const critical = clean(row.importance).toLocaleLowerCase('pl-PL').includes('krytycz');
      const audienceIds = recipientIds.length ? recipientIds.map(Number) : projectAudienceIds;
      const acknowledgementAudience = (row.decision_status !== 'draft' && (recipientIds.length || critical) ? audienceIds : []).filter(userId => Number(userId) !== Number(row.created_by));
      const acknowledgementSet = new Set(acknowledgementAudience);
      const audienceReads = reads.filter(item => acknowledgementSet.has(Number(item.user_id)));
      const labels = all(`SELECT al.* FROM announcement_label_links allk JOIN announcement_labels al ON al.id=allk.label_id
        WHERE allk.announcement_id=? AND al.active=1 ORDER BY al.sort_order,al.name`, row.id);
      return {
        ...row,
        scope_group_ids: scopeIds,
        scopes: scopeIds.map(id => groupMap.get(Number(id))).filter(Boolean),
        recipient_user_ids: recipientIds,
        recipient_names: recipientIds.map(userName).filter(Boolean),
        labels,
        label_ids: labels.map(item => item.id),
        links: all('SELECT entity_type,entity_id FROM announcement_links WHERE announcement_id=? ORDER BY entity_type,entity_id', row.id),
        accepted_by_me: reads.some(item => item.user_id === currentUser?.id),
        accepted_at: reads.find(item => item.user_id === currentUser?.id)?.read_at || null,
        requires_ack: acknowledgementSet.has(Number(currentUser?.id)),
        critical,
        snoozed_until: one('SELECT snoozed_until FROM announcement_snoozes WHERE announcement_id=? AND user_id=?', row.id, currentUser?.id)?.snoozed_until || null,
        targeted_audience: recipientIds.length > 0,
        accepted_count: audienceReads.length, audience_count: acknowledgementAudience.length,
        accepted_users: ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role) ? audienceReads : [],
        can_edit: ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role),
        can_delete: ['system_admin', 'project_admin'].includes(currentUser?.role)
      };
    });
  }

  function saveAnnouncement(id, input, currentUser) {
    const title = clean(input.title);
    const content = clean(input.content);
    if (!title || !content) throw appError('Tytuł i treść wiadomości są wymagane');
    const scopeIds = [...new Set((Array.isArray(input.scope_group_ids) ? input.scope_group_ids : []).map(asId).filter(Boolean))];
    const recipientIds = [...new Set((Array.isArray(input.recipient_user_ids) ? input.recipient_user_ids : []).map(asId).filter(Boolean))];
    const labelIds = [...new Set((Array.isArray(input.label_ids) ? input.label_ids : []).map(asId).filter(Boolean))];
    const requestedImportance = clean(input.importance) || 'Normalna';
    const importance = one("SELECT value FROM options WHERE project_id=? AND kind='announcement_importance' AND value=? COLLATE NOCASE AND active=1", activeProjectId(), requestedImportance)?.value || 'Normalna';
    const entryType = ['message', 'decision', 'scope_change'].includes(clean(input.entry_type)) ? clean(input.entry_type) : 'message';
    const decisionStatus = ['draft', 'published', 'implemented', 'superseded'].includes(clean(input.decision_status)) ? clean(input.decision_status) : 'published';
    const rationale = clean(input.rationale); const effectiveDate = nullableDate(input.effective_date);
    const links = [...new Map((Array.isArray(input.links) ? input.links : []).map(link => [`${link.entity_type}:${asId(link.entity_id)}`, { entity_type: clean(link.entity_type), entity_id: asId(link.entity_id) }])).values()]
      .filter(link => TABLES[link.entity_type] && link.entity_id);
    for (const groupId of scopeIds) if (!one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', groupId, activeProjectId())) throw appError('Wybrany obszar wiadomości nie należy do projektu');
    if (hasHierarchyOverlap(scopeIds)) throw appError('Wybierz obszar nadrzędny albo jego podobszar, nie oba jednocześnie');
    for (const userId of recipientIds) if (!one('SELECT 1 FROM project_memberships WHERE project_id=? AND user_id=? AND active=1', activeProjectId(), userId)) throw appError('Wybrany odbiorca nie jest aktywny w projekcie');
    for (const labelId of labelIds) if (!one('SELECT 1 FROM announcement_labels WHERE id=? AND project_id=? AND active=1', labelId, activeProjectId())) throw appError('Wybrana etykieta nie należy do projektu');
    for (const link of links) if (!one(`SELECT 1 FROM ${TABLES[link.entity_type]} WHERE id=? AND project_id=?`, link.entity_id, activeProjectId())) throw appError('Powiązany element nie należy do projektu');
    let recordId = asId(id);
    const previous = recordId ? one('SELECT decision_status FROM announcements WHERE id=? AND project_id=?', recordId, activeProjectId()) : null;
    const newlyPublished = decisionStatus !== 'draft' && (!recordId || previous?.decision_status === 'draft');
    if (recordId && input.updated_at) {
      const current = one('SELECT updated_at FROM announcements WHERE id=? AND project_id=?', recordId, activeProjectId());
      if (!current) throw appError('Nie znaleziono wiadomości', 404);
      if (String(current.updated_at) !== String(input.updated_at)) throw appError('Ta wiadomość została w międzyczasie zmieniona. Otwórz ją ponownie przed zapisaniem.', 409);
    }
    return workRecordWrite(() => {
      if (recordId) {
        const result = db.prepare("UPDATE announcements SET title=?,content=?,info_link=?,importance=?,entry_type=?,rationale=?,effective_date=?,decision_status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(title, content, clean(input.info_link), importance, entryType, rationale, effectiveDate, decisionStatus, recordId, activeProjectId());
        if (!result.changes) throw appError('Nie znaleziono wiadomości', 404);
      } else recordId = insertRecord('announcements', { project_id: activeProjectId(), title, content, info_link: clean(input.info_link), importance, entry_type: entryType, rationale, effective_date: effectiveDate, decision_status: decisionStatus, created_by: currentUser.id });
      db.prepare('DELETE FROM announcement_scopes WHERE announcement_id=?').run(recordId);
      db.prepare('DELETE FROM announcement_users WHERE announcement_id=?').run(recordId);
      db.prepare('DELETE FROM announcement_links WHERE announcement_id=?').run(recordId);
      db.prepare('DELETE FROM announcement_label_links WHERE announcement_id=?').run(recordId);
      const insertScope = db.prepare('INSERT INTO announcement_scopes(announcement_id,controller_group_id) VALUES(?,?)');
      const insertUser = db.prepare('INSERT INTO announcement_users(announcement_id,user_id) VALUES(?,?)');
      const insertLink = db.prepare('INSERT INTO announcement_links(announcement_id,entity_type,entity_id) VALUES(?,?,?)');
      const insertLabel = db.prepare('INSERT INTO announcement_label_links(announcement_id,label_id) VALUES(?,?)');
      scopeIds.forEach(groupId => insertScope.run(recordId, groupId));
      recipientIds.forEach(userId => insertUser.run(recordId, userId));
      links.forEach(link => insertLink.run(recordId, link.entity_type, link.entity_id));
      labelIds.forEach(labelId => insertLabel.run(recordId, labelId));
      if (newlyPublished && !input.suppress_notifications) {
        const notificationIds = (recipientIds.length ? recipientIds : all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1', activeProjectId()).map(item => item.user_id)).filter(userId => Number(userId) !== Number(currentUser.id));
        const notificationAudience = notificationIds.map(user_id => ({ user_id }));
        for (const member of notificationAudience) {
          createNotification(member.user_id, 'announcement', 'announcement', recordId, `Nowa wiadomość (${importance}): ${title}`, content.slice(0, 240));
        }
      }
      return announcementRows(currentUser).find(row => row.id === recordId);
    });
  }

  function deleteAnnouncement(id) {
    return workRecordWrite(() => {
      const result = db.prepare('DELETE FROM announcements WHERE id=? AND project_id=?').run(asId(id), activeProjectId());
      if (!result.changes) throw appError('Nie znaleziono wiadomości', 404);
      db.prepare("DELETE FROM notifications WHERE project_id=? AND entity_type='announcement' AND entity_id=?").run(activeProjectId(), asId(id));
    });
  }

  function acknowledgeAnnouncement(id, currentUser) {
    const announcement = announcementRows(currentUser).find(item => item.id === asId(id));
    if (!announcement) throw appError('Nie znaleziono wiadomości', 404);
    if (!announcement.requires_ack) throw appError('Ta wiadomość nie wymaga potwierdzenia od tego użytkownika', 403);
    db.prepare(`INSERT INTO announcement_reads(announcement_id,user_id,read_at) VALUES(?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(announcement_id,user_id) DO UPDATE SET read_at=CURRENT_TIMESTAMP`).run(asId(id), currentUser.id);
    db.prepare('DELETE FROM announcement_snoozes WHERE announcement_id=? AND user_id=?').run(asId(id), currentUser.id);
    db.prepare(`UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP)
      WHERE project_id=? AND user_id=? AND kind='announcement' AND entity_type='announcement' AND entity_id=?`).run(activeProjectId(), currentUser.id, asId(id));
    return announcementRows(currentUser).find(item => item.id === asId(id));
  }

  const notificationVisibilitySql = `(entity_type!='announcement' OR EXISTS(SELECT 1 FROM announcements source
    WHERE source.id=notifications.entity_id AND source.project_id=notifications.project_id AND source.decision_status!='draft'))`;

  function notificationsData(currentUser, limit = 100) {
    return all(`SELECT * FROM notifications WHERE project_id=? AND user_id=? AND ${notificationVisibilitySql} ORDER BY read_at IS NULL DESC,updated_at DESC,id DESC LIMIT ?`, activeProjectId(), currentUser.id, Math.max(10, Math.min(250, Number(limit) || 100))).map(({planner_changes_json,...row})=>({...row,has_planner_changes:Boolean(planner_changes_json)}));
  }

  function plannerNotificationDetails(id,currentUser){
    const row=one('SELECT planner_changes_json FROM notifications WHERE id=? AND project_id=? AND user_id=?',asId(id),activeProjectId(),currentUser.id);
    if(!row||!row.planner_changes_json)throw appError('Nie znaleziono podsumowania zmian planu',404);
    return parseJson(row.planner_changes_json,{});
  }

  function markNotificationRead(id, currentUser) {
    const row = one(`SELECT * FROM notifications WHERE id=? AND project_id=? AND user_id=? AND ${notificationVisibilitySql}`, asId(id), activeProjectId(), currentUser.id);
    if (!row) throw appError('Nie znaleziono powiadomienia', 404);
    db.prepare('UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=?').run(row.id);
    return { ...row, read_at: row.read_at || new Date().toISOString() };
  }

  function markAllNotificationsRead(currentUser) {
    const result = db.prepare(`UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP)
      WHERE project_id=? AND user_id=? AND read_at IS NULL
        AND ${notificationVisibilitySql}
        AND (snoozed_until IS NULL OR snoozed_until<=CURRENT_TIMESTAMP)`).run(activeProjectId(), currentUser.id);
    return { updated: Number(result.changes || 0), notifications: notificationsData(currentUser, 100) };
  }

  function snoozeNotification(id, until, currentUser) {
    const row = one(`SELECT * FROM notifications WHERE id=? AND project_id=? AND user_id=? AND ${notificationVisibilitySql}`, asId(id), activeProjectId(), currentUser.id);
    if (!row) throw appError('Nie znaleziono powiadomienia', 404);
    const value = new Date(until);
    if (!until || Number.isNaN(value.getTime()) || value <= new Date()) throw appError('Wybierz przyszły termin przypomnienia');
    const normalized = value.toISOString().replace('T', ' ').slice(0, 19);
    db.prepare('UPDATE notifications SET snoozed_until=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(normalized, row.id);
    return one('SELECT * FROM notifications WHERE id=?', row.id);
  }

  function snoozeAnnouncement(id, until, currentUser) {
    const row = announcementRows(currentUser).find(item => item.id === asId(id));
    if (!row) throw appError('Nie znaleziono wiadomości', 404);
    if (!row.requires_ack || row.accepted_by_me) throw appError('Tę wiadomość można odłożyć tylko przed wymaganym potwierdzeniem');
    const value = new Date(until);
    if (!until || Number.isNaN(value.getTime()) || value <= new Date()) throw appError('Wybierz przyszły termin przypomnienia');
    const normalized = value.toISOString().replace('T', ' ').slice(0, 19);
    db.prepare(`INSERT INTO announcement_snoozes(announcement_id,user_id,snoozed_until) VALUES(?,?,?)
      ON CONFLICT(announcement_id,user_id) DO UPDATE SET snoozed_until=excluded.snoozed_until`).run(row.id, currentUser.id, normalized);
    db.prepare(`UPDATE notifications SET snoozed_until=?,updated_at=CURRENT_TIMESTAMP
      WHERE project_id=? AND user_id=? AND entity_type='announcement' AND entity_id=? AND read_at IS NULL`).run(normalized, activeProjectId(), currentUser.id, row.id);
    return announcementRows(currentUser).find(item => item.id === row.id);
  }

  function communicationPreferences(currentUser) {
    return one(`SELECT digest_enabled,updated_at FROM user_communication_preferences
      WHERE project_id=? AND user_id=?`, activeProjectId(), currentUser.id) || { digest_enabled: 0, updated_at: null };
  }

  function saveCommunicationPreferences(input, currentUser) {
    const enabled = Number(input.digest_enabled) ? 1 : 0;
    db.prepare(`INSERT INTO user_communication_preferences(project_id,user_id,digest_enabled,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(project_id,user_id) DO UPDATE SET digest_enabled=excluded.digest_enabled,updated_at=CURRENT_TIMESTAMP`).run(activeProjectId(), currentUser.id, enabled);
    return communicationPreferences(currentUser);
  }

  function entityNotificationPreference(type, id, currentUser) {
    if (!['status', 'task', 'point', 'goal'].includes(type) || !baseSnapshot(type, asId(id))) throw appError('Nie znaleziono elementu', 404);
    return one(`SELECT mode,updated_at FROM entity_notification_preferences
      WHERE project_id=? AND user_id=? AND entity_type=? AND entity_id=?`, activeProjectId(), currentUser.id, type, asId(id)) || { mode: 'default', updated_at: null };
  }

  function saveEntityNotificationPreference(type, id, input, currentUser) {
    entityNotificationPreference(type, id, currentUser);
    const mode = ['watching', 'muted'].includes(clean(input.mode)) ? clean(input.mode) : 'default';
    if (mode === 'default') db.prepare(`DELETE FROM entity_notification_preferences
      WHERE project_id=? AND user_id=? AND entity_type=? AND entity_id=?`).run(activeProjectId(), currentUser.id, type, asId(id));
    else db.prepare(`INSERT INTO entity_notification_preferences(project_id,user_id,entity_type,entity_id,mode,updated_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(project_id,user_id,entity_type,entity_id) DO UPDATE SET mode=excluded.mode,updated_at=CURRENT_TIMESTAMP`)
      .run(activeProjectId(), currentUser.id, type, asId(id), mode);
    return entityNotificationPreference(type, id, currentUser);
  }

  function addComment(input, currentUser) {
    const type = clean(input.entity_type);
    const entityId = asId(input.entity_id);
    const content = clean(input.content);
    if (!['status', 'task', 'point', 'goal'].includes(type) || !entityId || !TABLES[type]) throw appError('Nieprawidłowy element komentarza');
    if (!content) throw appError('Treść komentarza jest wymagana');
    if (content.length > 5000) throw appError('Komentarz może mieć maksymalnie 5000 znaków');
    const snapshot = baseSnapshot(type, entityId);
    if (!snapshot) throw appError('Nie znaleziono komentowanego elementu', 404);
    const commentId = insertRecord('entity_comments', { project_id: activeProjectId(), entity_type: type, entity_id: entityId, content, user_id: currentUser.id });
    const normalizedContent = content.toLocaleLowerCase('pl-PL');
    const hasMention = token => {
      const normalizedToken = String(token).toLocaleLowerCase('pl-PL');
      for (let index = normalizedContent.indexOf(normalizedToken); index >= 0; index = normalizedContent.indexOf(normalizedToken, index + 1)) {
        const before = normalizedContent[index - 1] || ''; const after = normalizedContent[index + normalizedToken.length] || '';
        if (!/[\p{L}\p{N}_]/u.test(before) && !/[\p{L}\p{N}_]/u.test(after)) return true;
      }
      return false;
    };
    const mentionedUsers = all(`SELECT u.id,u.username,u.display_name FROM users u JOIN project_memberships pm ON pm.user_id=u.id
      WHERE pm.project_id=? AND pm.active=1 AND u.active=1 ORDER BY length(u.display_name) DESC`, activeProjectId())
      .filter(user => [`@${user.display_name}`, `@${user.username}`].some(hasMention));
    const insertMention = db.prepare('INSERT OR IGNORE INTO comment_mentions(comment_id,user_id) VALUES(?,?)');
    mentionedUsers.forEach(user => insertMention.run(commentId, user.id));
    if (type === 'status') db.prepare("UPDATE status_items SET updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_by=? WHERE id=? AND project_id=?").run(currentUser.id, entityId, activeProjectId());
    else db.prepare("UPDATE " + TABLES[type] + " SET updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(entityId, activeProjectId());
    const entityState = one(`SELECT updated_at${type === 'status' ? ',progress_updated_at' : ''} FROM ${TABLES[type]} WHERE id=? AND project_id=?`, entityId, activeProjectId()) || {};
    db.prepare('INSERT INTO audit_log(project_id,entity_type,entity_id,action,user_id,changes_json,snapshot_json) VALUES(?,?,?,?,?,?,?)').run(
      activeProjectId(), type, entityId, 'update', currentUser.id, JSON.stringify({ comment: { from: null, to: content } }), JSON.stringify({ ...snapshot, updated_at: new Date().toISOString() })
    );
    const recipients = new Set([snapshot.created_by]);
    if (type === 'task') {
      (snapshot.direct_assignee_user_ids || []).forEach(id => recipients.add(id));
      (snapshot.checklist || []).forEach(item => recipients.add(item.owner_user_id));
    }
    if (type === 'status') (snapshot.responsible_user_ids || []).forEach(id => recipients.add(id));
    if (type === 'point') recipients.add(snapshot.owner_user_id);
    all(`SELECT user_id FROM entity_notification_preferences WHERE project_id=? AND entity_type=? AND entity_id=? AND mode='watching'`, activeProjectId(), type, entityId).forEach(row => recipients.add(row.user_id));
    recipients.delete(currentUser.id); recipients.delete(null); recipients.delete(undefined);
    const mentionedIds = new Set(mentionedUsers.map(user => Number(user.id)));
    const label = entityDisplayTitle(type, entityId);
    mentionedUsers.filter(user => Number(user.id) !== Number(currentUser.id)).forEach(user => createNotification(user.id, 'mention', type, entityId, `Wzmianka w komentarzu: ${label}`, `${currentUser.display_name}: ${content.slice(0, 200)}`));
    recipients.forEach(userId => { if (!mentionedIds.has(Number(userId))) createNotification(userId, 'comment', type, entityId, `Nowy komentarz: ${label}`, `${currentUser.display_name}: ${content.slice(0, 200)}`); });
    return { ...one(`SELECT ec.*,u.display_name user_name FROM entity_comments ec JOIN users u ON u.id=ec.user_id WHERE ec.id=?`, commentId), mentions: mentionedUsers, entity_updated_at: entityState.updated_at || null, progress_updated_at: entityState.progress_updated_at || null };
  }

  function visibleAuditChanges(changes, type, id, currentUser) {
    if (!currentUser || ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) || !changes.meeting_assignment) return changes;
    const result = { ...changes };
    const assignment = changes.meeting_assignment.to || changes.meeting_assignment.from;
    const meeting = one('SELECT published_snapshot_json FROM project_meetings WHERE id=? AND project_id=? AND published_at IS NOT NULL', assignment?.meeting_id, activeProjectId());
    const snapshot = parseJson(meeting?.published_snapshot_json, {});
    if (!snapshot.items?.some(item => item.entity_type === type && Number(item.entity_id) === Number(id))) delete result.meeting_assignment;
    else {
      const metadata = { meeting_id: assignment.meeting_id, title: snapshot.title, period_from: snapshot.period_from, period_to: snapshot.period_to };
      result.meeting_assignment = { from: changes.meeting_assignment.from ? metadata : null, to: changes.meeting_assignment.to ? metadata : null };
    }
    return result;
  }

  function entityTimeline(type, id, currentUser) {
    const entityId = asId(id);
    if (!['status', 'task', 'point', 'goal'].includes(type) || !baseSnapshot(type, entityId)) throw appError('Nie znaleziono elementu', 404);
    const items = [];
    all(`SELECT a.*,u.display_name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
      WHERE a.project_id=? AND a.entity_type=? AND a.entity_id=? ORDER BY a.changed_at DESC,a.id DESC`, activeProjectId(), type, entityId).forEach(row => {
      let changes = {};
      try { changes = JSON.parse(row.changes_json || '{}'); } catch {}
      changes = visibleAuditChanges(changes, type, entityId, currentUser);
      if (!Object.keys(changes).length || (Object.keys(changes).length === 1 && changes.comment)) return;
      items.push({ id: `audit:${row.id}`, event_type: 'change', occurred_at: row.changed_at, author: row.user_name || 'System', title: row.action === 'create' ? 'Utworzono element' : row.action === 'delete' ? 'Usunięto element' : 'Zmieniono element', changes });
    });
    commentRows(type, entityId).forEach(row => items.push({ id: `comment:${row.id}`, event_type: 'comment', occurred_at: row.created_at, author: row.user_name, title: 'Komentarz', description: row.content, mentions: row.mentions }));
    if (['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role)) {
      all(`SELECT pmi.id,pmi.decision,pmi.objective,pmi.outcome_comment,pmi.item_status,pm.id meeting_id,pm.title,pm.meeting_date,pm.updated_at,pm.published_at
        FROM project_meeting_items pmi JOIN project_meetings pm ON pm.id=pmi.meeting_id
        WHERE pm.project_id=? AND pmi.entity_type=? AND pmi.entity_id=? ORDER BY pm.updated_at DESC`, activeProjectId(), type, entityId)
        .forEach(row => items.push({ id: `meeting:${row.id}`, event_type: 'meeting', occurred_at: row.updated_at || row.meeting_date, author: 'Odprawa projektu', title: row.title, description: [row.decision, row.outcome_comment].filter(Boolean).join(' · '), meeting_id: row.meeting_id }));
    } else {
      for (const meeting of meetingSummaryRows(currentUser)) {
        const item = meeting.items.find(row => row.entity_type === type && Number(row.entity_id) === entityId);
        if (item) items.push({ id: `meeting:${item.id}`, event_type: 'meeting', occurred_at: meeting.published_at, author: 'Odprawa projektu', title: meeting.title, description: [item.decision, item.outcome_comment].filter(Boolean).join(' · '), meeting_id: meeting.id });
      }
    }
    all(`SELECT a.id,a.title,a.content,a.importance,a.created_at,u.display_name author FROM announcement_links al
      JOIN announcements a ON a.id=al.announcement_id LEFT JOIN users u ON u.id=a.created_by
      WHERE a.project_id=? AND al.entity_type=? AND al.entity_id=? ${['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role) ? '' : "AND a.decision_status!='draft'"} ORDER BY a.created_at DESC`, activeProjectId(), type, entityId)
      .forEach(row => items.push({ id: `announcement:${row.id}`, event_type: 'announcement', occurred_at: row.created_at, author: row.author || 'System', title: row.title, description: row.content, announcement_id: row.id, importance: row.importance }));
    all(`SELECT ed.id dependency_id,ed.party,ed.note,ed.created_at,u.display_name author FROM external_dependencies ed
      LEFT JOIN users u ON u.id=ed.created_by WHERE ed.project_id=? AND ed.entity_type=? AND ed.entity_id=?`, activeProjectId(), type, entityId)
      .forEach(row => items.push({ id: `external:${row.dependency_id}`, event_type: 'external', occurred_at: row.created_at, author: row.author || 'System', title: `Utworzono komunikację zewnętrzną · ${row.party}`, description: row.note, dependency_id: row.dependency_id }));
    all(`SELECT edu.*,ed.party,u.display_name author FROM external_dependency_updates edu
      JOIN external_dependencies ed ON ed.id=edu.dependency_id LEFT JOIN users u ON u.id=edu.created_by
      WHERE edu.project_id=? AND ed.entity_type=? AND ed.entity_id=? ORDER BY edu.created_at DESC,edu.id DESC`, activeProjectId(), type, entityId)
      .forEach(row => items.push({ id: `external-update:${row.id}`, event_type: 'external', occurred_at: row.created_at, author: row.author || 'System', title: `Aktualizacja komunikacji zewnętrznej · ${row.party}`, description: row.response_context, dependency_id: row.dependency_id, status: row.dependency_status }));
    return items.sort((left, right) => String(right.occurred_at || '').localeCompare(String(left.occurred_at || '')) || String(right.id).localeCompare(String(left.id)));
  }

  function createWorkFromAnnouncement(id, input, currentUser) {
    const announcement = announcementRows(currentUser).find(row => row.id === asId(id));
    if (!announcement) throw appError('Nie znaleziono wiadomości', 404);
    const entityType = clean(input.entity_type);
    if (!['task', 'point'].includes(entityType)) throw appError('Z wiadomości można utworzyć zadanie albo otwarty punkt');
    const groupId = one('SELECT controller_group_id FROM announcement_scopes WHERE announcement_id=? ORDER BY controller_group_id LIMIT 1', announcement.id)?.controller_group_id;
    const controllerCode = one('SELECT code FROM controllers WHERE project_id=? ORDER BY sort_order,id LIMIT 1', activeProjectId())?.code;
    if (!groupId && !controllerCode) throw appError('Projekt nie ma zakresu, do którego można przypisać element');
    const hierarchyTarget = groupId ? `group:${groupId}` : `controller:${controllerCode}`;
    const priority = clean(announcement.importance).toLocaleLowerCase('pl-PL').match(/wysok|krytycz/) ? 'High' : 'Medium';
    const created = entityType === 'task'
      ? repository.saveTask(null, { hierarchy_target: hierarchyTarget, title: announcement.title, description: announcement.content, status: 'To do', priority, direct_assignee_user_ids: [currentUser.id], recurrence_enabled: 0 }, currentUser)
      : repository.savePoint(null, { hierarchy_target: hierarchyTarget, title: announcement.title, description: announcement.content, status: 'Open', priority, owner_user_id: currentUser.id }, currentUser);
    db.prepare('INSERT OR IGNORE INTO announcement_links(announcement_id,entity_type,entity_id) VALUES(?,?,?)').run(announcement.id, entityType, created.id);
    return { entity_type: entityType, entity: created };
  }

  function globalSearch(query, currentUser) {
    const value = clean(query);
    if (value.length < 2) return [];
    const like = `%${value}%`;
    const hierarchy = hierarchyData();
    const scopeLabel = row => {
      const group = row.controller_group_id ? hierarchy.groupMap.get(Number(row.controller_group_id)) : null;
      const controllerItem = hierarchy.controllers.find(item => item.id === Number(row.controller_id));
      return group?.path_label || controllerItem?.hierarchy_label || controllerItem?.display_name || 'Cały projekt';
    };
    const results = [];
    const append = (type, rows, title, detail = row => row.description || '', status = row => row.status || '') => rows.forEach(row => results.push({ type, id: row.id, title: title(row), detail: detail(row), status: status(row), scope: scopeLabel(row), updated_at: row.updated_at || row.created_at || '' }));
    append('status', all(`SELECT s.*,sb.name status_board_name FROM status_items s LEFT JOIN status_boards sb ON sb.id=s.board_id WHERE s.project_id=? AND sb.active=1 AND (function_detail LIKE ? COLLATE NOCASE OR current_note LIKE ? COLLATE NOCASE OR station LIKE ? COLLATE NOCASE OR sb.name LIKE ? COLLATE NOCASE) ORDER BY s.updated_at DESC LIMIT 20`, activeProjectId(), like, like, like, like), row => [row.status_board_name, row.function_detail || 'Punkt statusu'].filter(Boolean).join(' · '), row => row.current_note || row.station);
    append('task', all(`SELECT * FROM tasks WHERE project_id=? AND (title LIKE ? COLLATE NOCASE OR description LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like), row => row.title);
    append('point', all(`SELECT * FROM open_points WHERE project_id=? AND (title LIKE ? COLLATE NOCASE OR description LIKE ? COLLATE NOCASE OR next_action LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like, like), row => row.title, row => row.description || row.next_action);
    append('goal', all(`SELECT * FROM goals WHERE project_id=? AND (title LIKE ? COLLATE NOCASE OR description LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like), row => row.title);
    append('note', all(`SELECT * FROM daily_notes WHERE project_id=? AND (title LIKE ? COLLATE NOCASE OR content LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like), row => row.title, row => row.content, row => row.type);
    const manager = ['system_admin', 'project_admin', 'moderator'].includes(currentUser?.role);
    append('announcement', all(`SELECT * FROM announcements WHERE project_id=? ${manager ? '' : "AND decision_status!='draft'"} AND (title LIKE ? COLLATE NOCASE OR content LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like), row => row.title, row => row.content, row => row.importance);
    const meetingMatches = manager
      ? all(`SELECT * FROM project_meetings WHERE project_id=? AND (title LIKE ? COLLATE NOCASE OR summary LIKE ? COLLATE NOCASE) ORDER BY updated_at DESC LIMIT 20`, activeProjectId(), like, like)
      : meetingSummaryRows(currentUser).filter(row => `${row.title} ${row.summary}`.toLocaleLowerCase('pl').includes(value.toLocaleLowerCase('pl'))).slice(0, 20);
    append('meeting', meetingMatches, row => row.title, row => row.summary, row => row.status);
    append('external', all(`SELECT ed.*,op.controller_id,op.controller_group_id,op.title point_title FROM external_dependencies ed LEFT JOIN open_points op ON op.id=ed.entity_id AND ed.entity_type='point'
      WHERE ed.project_id=? AND (ed.party LIKE ? COLLATE NOCASE OR ed.note LIKE ? COLLATE NOCASE OR ed.contact_person LIKE ? COLLATE NOCASE OR op.title LIKE ? COLLATE NOCASE)
      ORDER BY ed.updated_at DESC LIMIT 20`, activeProjectId(), like, like, like, like), row => row.point_title || row.party, row => [row.party, row.note].filter(Boolean).join(' · '), row => row.dependency_status);
    return results.sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at))).slice(0, 60);
  }

  function saveCompletionRequirement(id, input) {
    const name = clean(input.name); const description = clean(input.description);
    if (!name) throw appError('Nazwa zapotrzebowania jest wymagana');
    let recordId = asId(id);
    if (recordId) {
      const result = db.prepare('UPDATE completion_requirements SET name=?,description=?,requires_evidence=0,requires_second_approval=0 WHERE id=? AND project_id=?').run(name, description, recordId, activeProjectId());
      if (!result.changes) throw appError('Nie znaleziono zapotrzebowania', 404);
    } else {
      const sortOrder = Number(one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM completion_requirements WHERE project_id=?', activeProjectId())?.value || 0);
      recordId = insertRecord('completion_requirements', { project_id: activeProjectId(), name, description, requires_evidence: 0, requires_second_approval: 0, sort_order: sortOrder, active: 1 });
    }
    return one('SELECT * FROM completion_requirements WHERE id=?', recordId);
  }

  function deleteCompletionRequirement(id) {
    const result = db.prepare('DELETE FROM completion_requirements WHERE id=? AND project_id=?').run(asId(id), activeProjectId());
    if (!result.changes) throw appError('Nie znaleziono zapotrzebowania', 404);
    executionConditions.removeReference('requirement',id);
  }

  function historyData(input = {}, currentUser = null) {
    const allowed = new Set(['status', 'task', 'point', 'note', 'status_config']);
    const types = Array.isArray(input.types) && input.types.length ? input.types.filter(type => allowed.has(type)) : [...allowed];
    if (!types.length) return [];
    const limit = Math.max(10, Math.min(500, Number(input.limit) || 150));
    const placeholders = types.map(() => '?').join(',');
    return all(`SELECT a.*,u.display_name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
      WHERE a.project_id=? AND a.entity_type IN (${placeholders}) ORDER BY a.changed_at DESC,a.id DESC LIMIT ?`, activeProjectId(), ...types, limit).map(row => {
        let changes = {}; let snapshot = {};
        try { changes = JSON.parse(row.changes_json || '{}'); } catch {}
        try { snapshot = JSON.parse(row.snapshot_json || '{}'); } catch {}
        changes = visibleAuditChanges(changes, row.entity_type, row.entity_id, currentUser);
        const label = snapshot.function_detail || snapshot.title || snapshot.content?.slice(0, 80) || ({ status: 'Punkt statusu', task: 'Zadanie', point: 'Otwarty punkt', note: 'Przekazanie statusu' })[row.entity_type] || 'Element';
        const exists = TABLES[row.entity_type]?Boolean(one(`SELECT 1 FROM ${TABLES[row.entity_type]} WHERE id=? AND project_id=?`, row.entity_id, activeProjectId())):false;
        const hierarchy = hierarchyData();
        const controllerItem = hierarchy.controllers.find(item => item.id === Number(snapshot.controller_id));
        const groupItem = snapshot.controller_group_id ? hierarchy.groupMap.get(Number(snapshot.controller_group_id)) : null;
        return { ...row, changes_json: JSON.stringify(changes), changes, snapshot, label, exists, controller_id: snapshot.controller_id || null, controller_group_id: snapshot.controller_group_id || null, controller_label: groupItem?.path_label || controllerItem?.display_name || '', controller_path: groupItem?.path_label || controllerItem?.hierarchy_label || '', root_group_id: groupItem?.root_group_id || controllerItem?.root_group_id || null };
      }).filter(row => Object.keys(row.changes).length);
  }

  function dailySummaryData(fromValue, toValue, currentUser) {
    const range = safeDateRange(fromValue, toValue, 14);
    const moduleNames = { status: 'Status', task: 'Zadania', point: 'Otwarte punkty', note: 'Przekazanie statusu' };
    const rows = all(`SELECT a.*,u.display_name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
      WHERE a.project_id=? AND a.entity_type IN ('status','task','point','note')
        AND a.action!='migrate'
        AND a.changed_at>=? AND a.changed_at<datetime(?,'+1 day')
      ORDER BY a.changed_at DESC,a.id DESC`, activeProjectId(), `${range.from} 00:00:00`, `${range.to} 00:00:00`);
    const priorities = { changed: 1, removed: 2, added: 3, closed: 4 };
    const unique = new Map();
    for (const row of rows) {
      let changes = {}; let snapshot = {};
      try { changes = JSON.parse(row.changes_json || '{}'); } catch {}
      try { snapshot = JSON.parse(row.snapshot_json || '{}'); } catch {}
      if (row.action === 'update' && !Object.keys(changes).length) continue;
      const nextStatus = changes.status?.to ?? snapshot.status;
      const classification = row.action === 'create' ? 'added' : row.action === 'delete' ? 'removed' : ['Done', 'Closed'].includes(nextStatus) && changes.status ? 'closed' : 'changed';
      const key = `${row.entity_type}:${row.entity_id}`;
      const previous = unique.get(key);
      const label = snapshot.function_detail || snapshot.title || snapshot.content?.slice(0, 100) || moduleNames[row.entity_type] || 'Element';
      const item = { entity_type: row.entity_type, entity_id: row.entity_id, classification, label, changed_at: row.changed_at, user_name: row.user_name || 'System', exists: Boolean(one(`SELECT 1 FROM ${TABLES[row.entity_type]} WHERE id=? AND project_id=?`, row.entity_id, activeProjectId())) };
      if (!previous || priorities[classification] > priorities[previous.classification]) unique.set(key, item);
    }
    const modules = Object.fromEntries(Object.entries(moduleNames).map(([type, name]) => {
      const items = [...unique.values()].filter(item => item.entity_type === type).sort((a, b) => b.changed_at.localeCompare(a.changed_at));
      const counts = { added: 0, closed: 0, changed: 0, removed: 0 };
      items.forEach(item => { counts[item.classification] += 1; });
      return [type, { name, counts, total: items.length, items }];
    }));
    const totals = { added: 0, closed: 0, changed: 0, removed: 0, total: 0 };
    Object.values(modules).forEach(module => { totals.total += module.total; for (const key of ['added', 'closed', 'changed', 'removed']) totals[key] += module.counts[key]; });
    const snoozedNow = value => value && new Date(`${String(value).replace(' ', 'T')}Z`) > new Date();
    const priority_notifications = currentUser ? notificationsData(currentUser, 100).filter(item => !item.read_at && !snoozedNow(item.snoozed_until) && ['assignment', 'comment', 'automation', 'handover', 'mention', 'watch'].includes(item.kind)) : [];
    const meetingAnnouncementIds = new Set(all('SELECT published_announcement_id id FROM project_meetings WHERE project_id=? AND published_announcement_id IS NOT NULL', activeProjectId()).map(row => Number(row.id)));
    const pending_announcements = currentUser ? announcementRows(currentUser).filter(item => item.requires_ack && !item.accepted_by_me && !snoozedNow(item.snoozed_until) && !meetingAnnouncementIds.has(Number(item.id))) : [];
    return { ...range, totals, modules, pending_announcements, priority_notifications };
  }

  function parseJson(value, fallback) {
    try { return JSON.parse(value); } catch { return fallback; }
  }

  function savedViewRows(currentUser) {
    return all(`SELECT sv.*,u.display_name owner_name FROM saved_views sv JOIN users u ON u.id=sv.owner_user_id
      WHERE sv.project_id=? AND (sv.visibility='team' OR sv.owner_user_id=?)
      ORDER BY sv.module,sv.is_default DESC,sv.visibility DESC,sv.name`, activeProjectId(), currentUser.id)
      .map(row => ({ ...row, config: parseJson(row.config_json, {}) }));
  }

  function saveSavedView(id, input, currentUser) {
    const module = ['status', 'tasks', 'points', 'operations'].includes(clean(input.module)) ? clean(input.module) : '';
    const visibility = clean(input.visibility) === 'team' ? 'team' : 'personal';
    const name = clean(input.name);
    if (!module || !name) throw appError('Nazwa i moduł widoku są wymagane');
    if (visibility === 'team' && !['system_admin', 'project_admin', 'moderator'].includes(currentUser.role)) throw appError('Widoki zespołowe może zapisywać Manager projektu lub administrator', 403);
    const config = input.config && typeof input.config === 'object' && !Array.isArray(input.config) ? input.config : {};
    if (JSON.stringify(config).length > 50000) throw appError('Konfiguracja widoku jest zbyt duża');
    const isDefault = Number(input.is_default) ? 1 : 0;
    if (id) {
      const existing = one('SELECT * FROM saved_views WHERE id=? AND project_id=?', id, activeProjectId());
      if (!existing) throw appError('Nie znaleziono zapisanego widoku', 404);
      const manager = ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role);
      if (existing.owner_user_id !== currentUser.id && !(existing.visibility === 'team' && manager)) throw appError('Nie możesz edytować tego widoku', 403);
      db.prepare(`UPDATE saved_views SET name=?,module=?,visibility=?,config_json=?,is_default=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND project_id=?`).run(name, module, visibility, JSON.stringify(config), isDefault, id, activeProjectId());
    } else {
      id = insertRecord('saved_views', { project_id: activeProjectId(), owner_user_id: currentUser.id, module, name, visibility, config_json: JSON.stringify(config), is_default: isDefault, created_by: currentUser.id });
    }
    if (isDefault) db.prepare('UPDATE saved_views SET is_default=0 WHERE project_id=? AND owner_user_id=? AND module=? AND id!=?').run(activeProjectId(), currentUser.id, module, id);
    const row = one(`SELECT sv.*,u.display_name owner_name FROM saved_views sv JOIN users u ON u.id=sv.owner_user_id WHERE sv.id=?`, id);
    return { ...row, config: parseJson(row.config_json, {}) };
  }

  function deleteSavedView(id, currentUser) {
    const existing = one('SELECT * FROM saved_views WHERE id=? AND project_id=?', id, activeProjectId());
    if (!existing) throw appError('Nie znaleziono zapisanego widoku', 404);
    const manager = ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role);
    if (existing.owner_user_id !== currentUser.id && !(existing.visibility === 'team' && manager)) throw appError('Nie możesz usunąć tego widoku', 403);
    db.prepare('DELETE FROM saved_views WHERE id=? AND project_id=?').run(id, activeProjectId());
  }

  function operationTitle(type, row) {
    return type === 'status' ? [row.status_board_name, row.function_detail].filter(Boolean).join(' · ') : row.title;
  }

  function operationScope(row) {
    return row.scope_label || row.controller_label || row.controller_path || row.controller || 'Cały projekt';
  }

  function operationCollections(currentUser, code = 'all') {
    return {
      status: statusRows(code, currentUser),
      task: taskRows(code, currentUser),
      point: pointRows(code, currentUser),
      goal: goalRows(code, currentUser)
    };
  }

  function isClosedEntity(type, row) {
    if (type === 'status') return dependencyComplete('status', row.status);
    if (type === 'point') return row.status === 'Closed';
    return row.status === 'Done';
  }

  function ownerIdsForEntity(type, row) {
    if (type === 'task') return row.assignee_user_ids || [];
    if (type === 'status') return row.responsible_user_ids || [];
    if (type === 'point') return row.owner_user_id ? [row.owner_user_id] : [];
    return [];
  }

  function inProgressStartedAt(type, row) {
    if (row.status !== 'In progress') return '';
    const transition = all(`SELECT changed_at,changes_json FROM audit_log
      WHERE project_id=? AND entity_type=? AND entity_id=? AND action='update' ORDER BY id DESC`, activeProjectId(), type, row.id)
      .find(entry => parseJson(entry.changes_json, {}).status?.to === 'In progress');
    return transition?.changed_at || row.created_at || row.updated_at || '';
  }

  function triageSignals(type, row, dueSoonDays = 7, includeInProgress = false) {
    if (isClosedEntity(type, row)) return [];
    const todayValue = new Date().toISOString().slice(0, 10);
    const soonDate = new Date(`${todayValue}T12:00:00Z`); soonDate.setUTCDate(soonDate.getUTCDate() + Math.max(0, Number(dueSoonDays || 0)));
    const soon = soonDate.toISOString().slice(0, 10);
    const signals = [];
    if (row.due_date && row.due_date < todayValue) signals.push('overdue');
    else if (row.due_date && row.due_date >= todayValue && row.due_date <= soon) signals.push('due_soon');
    if (type === 'point' && row.reminder_date && row.reminder_date <= todayValue) signals.push('reminder_due');
    if (!ownerIdsForEntity(type, row).length && type !== 'goal') signals.push('unassigned');
    if (['Blocked', 'NOK / Retest required', 'Waiting'].includes(row.status)) signals.push('blocked');
    if (type === 'task' && Number(row.blocked_by_dependencies || 0) > 0) signals.push('dependency');
    const inProgressSince = String(inProgressStartedAt(type, row)).slice(0, 10);
    const inProgressLimit = new Date(`${todayValue}T12:00:00Z`); inProgressLimit.setUTCDate(inProgressLimit.getUTCDate() - Math.max(0, Number(dueSoonDays || 0)));
    if (includeInProgress && row.status === 'In progress' && inProgressSince && inProgressSince <= inProgressLimit.toISOString().slice(0, 10)) signals.push('in_progress');
    return signals;
  }

  function triageRows(currentUser, dueSoonDays = 7, code = 'all') {
    const collections = operationCollections(currentUser, code);
    const labels = { status: 'Status', task: 'Zadanie', point: 'Otwarty punkt', goal: 'Kamień milowy' };
    return Object.entries(collections).flatMap(([type, rows]) => rows.map(row => {
      const signals = triageSignals(type, row, dueSoonDays);
      return signals.length ? {
        entity_type: type, entity_id: row.id, module_label: labels[type], title: operationTitle(type, row), scope_label: operationScope(row),
        status: row.status, priority: row.priority || row.criticality || 'Medium', owner_name: row.owner_name || row.responsible_name || '',
        due_date: row.due_date || null, reminder_date: row.reminder_date || null, signals
      } : null;
    }).filter(Boolean)).sort((left, right) => {
      const score = row => (row.signals.includes('overdue') ? 50 : 0) + (row.signals.includes('blocked') ? 40 : 0) + (row.signals.includes('reminder_due') ? 30 : 0) + (row.signals.includes('unassigned') ? 20 : 0) + (row.priority === 'Critical' ? 15 : row.priority === 'High' ? 8 : 0);
      return score(right) - score(left) || String(left.due_date || '9999').localeCompare(String(right.due_date || '9999'));
    });
  }

  function qualityRows(currentUser, code = 'all') {
    const collections = operationCollections(currentUser, code);
    const issues = [];
    const add = (type, row, code, severity, message) => issues.push({ entity_type: type, entity_id: row.id, title: operationTitle(type, row), scope_label: operationScope(row), code, severity, message });
    for (const row of collections.status) if (!isClosedEntity('status', row)) {
      if (!(row.responsible_user_ids || []).length) add('status', row, 'missing_owner', 'high', 'Brak osoby odpowiedzialnej');
      if (!clean(row.category)) add('status', row, 'missing_category', 'medium', 'Brak kategorii statusu');
      if (!clean(row.function_detail)) add('status', row, 'missing_description', 'high', 'Brak instrukcji testu');
    }
    for (const row of collections.task) if (!isClosedEntity('task', row)) {
      if (!(row.assignee_user_ids || []).length) add('task', row, 'missing_owner', 'high', 'Brak osoby odpowiedzialnej');
      if (!row.due_date) add('task', row, 'missing_deadline', 'medium', 'Brak deadline’u');
      if (!row.start_date) add('task', row, 'missing_start', 'low', 'Brak planowanego startu');
      if (!clean(row.category)) add('task', row, 'missing_category', 'low', 'Brak kategorii zadania');
    }
    for (const row of collections.point) if (!isClosedEntity('point', row)) {
      if (!row.owner_user_id) add('point', row, 'missing_owner', 'high', 'Brak osoby odpowiedzialnej');
      if (!row.due_date) add('point', row, 'missing_deadline', 'medium', 'Brak deadline’u');
      if (!row.reminder_date) add('point', row, 'missing_reminder', 'medium', 'Brak daty przypomnienia');
      if (!clean(row.next_action)) add('point', row, 'missing_next_action', 'medium', 'Brak następnego kroku');
    }
    for (const row of collections.goal) if (!isClosedEntity('goal', row) && !row.due_date) add('goal', row, 'missing_deadline', 'medium', 'Brak terminu kamienia milowego');
    const invalidLinks = all(`SELECT el.id,el.source_type,el.source_id,el.target_type,el.target_id FROM entity_links el WHERE el.project_id=?`, activeProjectId()).map(link => {
      const sourceTable = TABLES[link.source_type]; const targetTable = TABLES[link.target_type];
      const sourceExists = Boolean(sourceTable && one(`SELECT 1 FROM ${sourceTable} WHERE id=? AND project_id=?`, link.source_id, activeProjectId()));
      const targetExists = Boolean(targetTable && one(`SELECT 1 FROM ${targetTable} WHERE id=? AND project_id=?`, link.target_id, activeProjectId()));
      return sourceExists && targetExists ? null : { ...link, sourceExists, targetExists };
    }).filter(Boolean);
    invalidLinks.forEach(link => {
      const usableType = link.sourceExists ? link.source_type : link.targetExists ? link.target_type : '';
      const usableId = link.sourceExists ? link.source_id : link.targetExists ? link.target_id : null;
      if (code !== 'all') {
        const scopedRows = collections[usableType] || [];
        if (!usableType || !usableId || !scopedRows.some(row => Number(row.id) === Number(usableId))) return;
      }
      const title = usableType && usableId ? entityDisplayTitle(usableType, usableId) : 'Powiązanie bez istniejących elementów';
      issues.push({ entity_type: usableType, entity_id: usableId, link_id: link.id, jump_available: Boolean(usableType && usableId), title, scope_label: 'Projekt', code: 'orphan_link', severity: 'high', message: `Uszkodzone powiązanie ${link.source_type} → ${link.target_type}. Można je bezpiecznie usunąć.` });
    });
    return issues.sort((a, b) => ({ high: 0, medium: 1, low: 2 })[a.severity] - ({ high: 0, medium: 1, low: 2 })[b.severity] || a.title.localeCompare(b.title, 'pl'));
  }

  function deleteOrphanLink(id) {
    const link = one('SELECT * FROM entity_links WHERE id=? AND project_id=?', asId(id), activeProjectId());
    if (!link) throw appError('Nie znaleziono powiązania', 404);
    const sourceTable = TABLES[link.source_type]; const targetTable = TABLES[link.target_type];
    const valid = sourceTable && targetTable
      && one(`SELECT 1 FROM ${sourceTable} WHERE id=? AND project_id=?`, link.source_id, activeProjectId())
      && one(`SELECT 1 FROM ${targetTable} WHERE id=? AND project_id=?`, link.target_id, activeProjectId());
    if (valid) throw appError('Powiązanie jest poprawne i nie wymaga naprawy');
    db.prepare('DELETE FROM entity_links WHERE id=? AND project_id=?').run(link.id, activeProjectId());
    return { deleted: true, id: link.id };
  }

  function criticalPathData(currentUser, code = 'all') {
    const tasks = taskRows(code, currentUser).filter(task => task.status !== 'Done');
    const ids = new Set(tasks.map(task => task.id));
    const edges = all('SELECT * FROM task_dependencies WHERE project_id=? ORDER BY task_id,prerequisite_task_id', activeProjectId()).filter(edge => ids.has(edge.task_id) && ids.has(edge.prerequisite_task_id));
    const totalEdges = code === 'all'
      ? Number(one('SELECT COUNT(*) count FROM entity_dependencies WHERE project_id=?', activeProjectId())?.count || 0)
      : (() => {
          const scoped = operationCollections(currentUser, code);
          const scopedIds = new Map(Object.entries(scoped).map(([type, rows]) => [type, new Set(rows.map(row => Number(row.id)))]));
          return all('SELECT dependent_type,dependent_id FROM entity_dependencies WHERE project_id=?', activeProjectId())
            .filter(edge => scopedIds.get(edge.dependent_type)?.has(Number(edge.dependent_id))).length;
        })();
    const prerequisites = new Map(tasks.map(task => [task.id, []]));
    const dependents = new Map(tasks.map(task => [task.id, []]));
    edges.forEach(edge => { prerequisites.get(edge.task_id).push(edge); dependents.get(edge.prerequisite_task_id).push(edge); });
    const duration = task => {
      if (!task.start_date || !task.due_date || task.due_date < task.start_date) return 1;
      return Math.max(1, Math.round((new Date(`${task.due_date}T12:00:00Z`) - new Date(`${task.start_date}T12:00:00Z`)) / 86400000) + 1);
    };
    const indegree = new Map(tasks.map(task => [task.id, prerequisites.get(task.id).length]));
    const score = new Map(tasks.map(task => [task.id, duration(task)]));
    const parent = new Map();
    const queue = tasks.filter(task => indegree.get(task.id) === 0).map(task => task.id);
    const order = [];
    while (queue.length) {
      const taskId = queue.shift(); order.push(taskId);
      for (const edge of dependents.get(taskId) || []) {
        const candidate = Number(score.get(taskId) || 0) + Number(edge.lag_days || 0) + duration(tasks.find(task => task.id === edge.task_id));
        if (candidate > Number(score.get(edge.task_id) || 0)) { score.set(edge.task_id, candidate); parent.set(edge.task_id, taskId); }
        indegree.set(edge.task_id, indegree.get(edge.task_id) - 1); if (indegree.get(edge.task_id) === 0) queue.push(edge.task_id);
      }
    }
    const cycle_count = Math.max(0, tasks.length - order.length);
    let endId = order.sort((a, b) => Number(score.get(b)) - Number(score.get(a)))[0];
    const pathIds = [];
    while (endId) { pathIds.unshift(endId); endId = parent.get(endId); }
    const critical_path = pathIds.map(id => {
      const task = tasks.find(item => item.id === id); return { entity_type: 'task', entity_id: id, title: task.title, scope_label: operationScope(task), status: task.status, priority: task.priority, duration_days: duration(task), cumulative_days: score.get(id) };
    });
    const blocked_tasks = tasks.filter(task => Number(task.blocked_by_dependencies || 0) > 0).map(task => ({ entity_type: 'task', entity_id: task.id, title: task.title, scope_label: operationScope(task), blocked_by: task.dependencies.filter(item => !item.is_complete).map(item => ({ id: item.id, entity_type: item.entity_type, title: item.title, status: item.status })) }));
    return { tasks: tasks.length, edges: totalEdges, cycle_count, total_days: critical_path.at(-1)?.cumulative_days || 0, critical_path, blocked_tasks };
  }

  function scopeControllerIds(scopeType, scopeId) {
    if (scopeType === 'controller') {
      const row = one('SELECT id FROM controllers WHERE id=? AND project_id=?', asId(scopeId), activeProjectId());
      if (!row) throw appError('Wybrany sterownik nie należy do projektu');
      return [row.id];
    }
    if (scopeType === 'group') {
      const row = one('SELECT id FROM controller_groups WHERE id=? AND project_id=?', asId(scopeId), activeProjectId());
      if (!row) throw appError('Wybrany obszar nie należy do projektu');
      return controllersInGroup(row.id).map(item => item.id);
    }
    return hierarchyData().controllers.map(item => item.id);
  }

  function scopeDescription(scopeType, scopeId) {
    if (scopeType === 'controller') return hierarchyData().controllers.find(item => item.id === Number(scopeId))?.hierarchy_label || 'Sterownik';
    if (scopeType === 'group') return hierarchyData().groups.find(item => item.id === Number(scopeId))?.path_label || 'Obszar';
    return 'Cały projekt';
  }

  function shapeOperationEntity(type, row, hierarchy, assigneeUserIds = []) {
    if (!row) return null;
    row = attachControllerMeta(row, hierarchy);
    return {
      entity_type: type, entity_id: row.id, title: operationTitle(type, row) || row.content || 'Element projektu',
      status: row.status || row.type || '', priority: row.priority || row.criticality || '', scope_label: operationScope(row),
      due_date: row.due_date || null, owner_name: row.owner_name || row.responsible_name || '',
      controller: row.controller || '', controller_id: row.controller_id || null, controller_group_id: row.controller_group_id || null,
      assignee_user_ids: assigneeUserIds,
      search_text: [row.title, row.function_detail, row.description, row.current_note, row.impact, row.next_action, row.category, row.subcategory, row.content].filter(Boolean).join(' ')
    };
  }

  function operationEntity(type, id, currentUser, hierarchy = null) {
    const projectId = activeProjectId();
    let row = null;
    if (type === 'status') row = one(`SELECT s.*,(SELECT name FROM status_boards WHERE id=s.board_id) status_board_name,c.code controller,responsible.display_name responsible_name
      FROM status_items s JOIN controllers c ON c.id=s.controller_id LEFT JOIN users responsible ON responsible.id=s.responsible_user_id
      WHERE s.id=? AND s.project_id=?`, asId(id), projectId);
    else if (type === 'task') row = one(`SELECT t.*,c.code controller,owner.display_name owner_name
      FROM tasks t JOIN controllers c ON c.id=t.controller_id LEFT JOIN users owner ON owner.id=t.owner_user_id
      WHERE t.id=? AND t.project_id=?`, asId(id), projectId);
    else if (type === 'point') row = one(`SELECT p.*,c.code controller,owner.display_name owner_name
      FROM open_points p JOIN controllers c ON c.id=p.controller_id LEFT JOIN users owner ON owner.id=p.owner_user_id
      WHERE p.id=? AND p.project_id=?`, asId(id), projectId);
    else if (type === 'goal') row = one(`SELECT g.*,c.code controller FROM goals g LEFT JOIN controllers c ON c.id=g.controller_id
      WHERE g.id=? AND g.project_id=?`, asId(id), projectId);
    if (!row) return null;
    const assigneeUserIds = type === 'task'
      ? all('SELECT user_id FROM task_assignees WHERE project_id=? AND task_id=? AND assigned_directly=1 ORDER BY user_id', projectId, row.id).map(item => item.user_id)
      : type === 'status'
        ? all('SELECT user_id FROM status_assignees WHERE project_id=? AND status_id=? ORDER BY user_id', projectId, row.id).map(item => item.user_id)
        : type === 'point' && row.owner_user_id ? [row.owner_user_id] : [];
    return shapeOperationEntity(type, row, hierarchy || hierarchyData(), assigneeUserIds);
  }

  function chunked(values, size = 400) {
    const result = [];
    for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
    return result;
  }

  function groupRows(rows, key) {
    const result = new Map();
    for (const row of rows) {
      const value = key(row);
      if (!result.has(value)) result.set(value, []);
      result.get(value).push(row);
    }
    return result;
  }

  function operationEntityMap(items, hierarchy) {
    const projectId = activeProjectId();
    const idsByType = new Map();
    for (const item of items) {
      if (!['status', 'task', 'point', 'goal'].includes(item.entity_type) || !asId(item.entity_id)) continue;
      if (!idsByType.has(item.entity_type)) idsByType.set(item.entity_type, new Set());
      idsByType.get(item.entity_type).add(asId(item.entity_id));
    }
    const queries = {
      status: ids => [`SELECT s.*,(SELECT name FROM status_boards WHERE id=s.board_id) status_board_name,c.code controller,responsible.display_name responsible_name FROM status_items s JOIN controllers c ON c.id=s.controller_id LEFT JOIN users responsible ON responsible.id=s.responsible_user_id WHERE s.project_id=? AND s.id IN (${ids.map(() => '?').join(',')})`, ids],
      task: ids => [`SELECT t.*,c.code controller,owner.display_name owner_name FROM tasks t JOIN controllers c ON c.id=t.controller_id LEFT JOIN users owner ON owner.id=t.owner_user_id WHERE t.project_id=? AND t.id IN (${ids.map(() => '?').join(',')})`, ids],
      point: ids => [`SELECT p.*,c.code controller,owner.display_name owner_name FROM open_points p JOIN controllers c ON c.id=p.controller_id LEFT JOIN users owner ON owner.id=p.owner_user_id WHERE p.project_id=? AND p.id IN (${ids.map(() => '?').join(',')})`, ids],
      goal: ids => [`SELECT g.*,c.code controller FROM goals g LEFT JOIN controllers c ON c.id=g.controller_id WHERE g.project_id=? AND g.id IN (${ids.map(() => '?').join(',')})`, ids]
    };
    const rowsByType = new Map();
    for (const [type, idSet] of idsByType) {
      const rows = [];
      for (const ids of chunked([...idSet])) {
        const [sql, params] = queries[type](ids);
        rows.push(...all(sql, projectId, ...params));
      }
      rowsByType.set(type, rows);
    }
    const taskAssignees = new Map();
    for (const ids of chunked([...new Set((rowsByType.get('task') || []).map(row => row.id))])) {
      for (const row of all(`SELECT task_id,user_id FROM task_assignees WHERE project_id=? AND assigned_directly=1 AND task_id IN (${ids.map(() => '?').join(',')}) ORDER BY user_id`, projectId, ...ids)) {
        if (!taskAssignees.has(row.task_id)) taskAssignees.set(row.task_id, []);
        taskAssignees.get(row.task_id).push(row.user_id);
      }
    }
    const statusAssignees = new Map();
    for (const ids of chunked([...new Set((rowsByType.get('status') || []).map(row => row.id))])) {
      for (const row of all(`SELECT status_id,user_id FROM status_assignees WHERE project_id=? AND status_id IN (${ids.map(() => '?').join(',')}) ORDER BY user_id`, projectId, ...ids)) {
        if (!statusAssignees.has(row.status_id)) statusAssignees.set(row.status_id, []);
        statusAssignees.get(row.status_id).push(row.user_id);
      }
    }
    const result = new Map();
    for (const [type, rows] of rowsByType) for (const row of rows) {
      const assignees = type === 'task' ? taskAssignees.get(row.id) || [] : type === 'status' ? statusAssignees.get(row.id) || [] : type === 'point' && row.owner_user_id ? [row.owner_user_id] : [];
      result.set(`${type}:${row.id}`, shapeOperationEntity(type, row, hierarchy, assignees));
    }
    return result;
  }

  function meetingDecorationContext(items, hierarchy, includeMeetingPeople = true) {
    const projectId = activeProjectId();
    const entityItems = [...new Map(items.map(item => [`${item.entity_type}:${item.entity_id}`, item])).values()];
    const entityByKey = operationEntityMap(entityItems, hierarchy);
    const audits = [];
    const comments = [];
    for (const type of ['status', 'task', 'point', 'goal']) {
      const ids = [...new Set(entityItems.filter(item => item.entity_type === type).map(item => asId(item.entity_id)).filter(Boolean))];
      for (const group of chunked(ids)) {
        const placeholders = group.map(() => '?').join(',');
        audits.push(...all(`SELECT al.entity_type,al.entity_id,al.user_id,al.changed_at,al.changes_json,u.display_name user_name FROM audit_log al LEFT JOIN users u ON u.id=al.user_id WHERE al.project_id=? AND al.entity_type=? AND al.entity_id IN (${placeholders}) ORDER BY al.changed_at DESC,al.id DESC`, projectId, type, ...group));
        comments.push(...all(`SELECT ec.*,u.display_name user_name FROM entity_comments ec JOIN users u ON u.id=ec.user_id WHERE ec.project_id=? AND ec.entity_type=? AND ec.entity_id IN (${placeholders}) ORDER BY ec.created_at,ec.id`, projectId, type, ...group));
      }
    }
    const itemIds = [...new Set(items.map(item => asId(item.id)).filter(Boolean))];
    const assigneeRows = [];
    const workerRows = [];
    if (includeMeetingPeople) for (const ids of chunked(itemIds)) {
      const placeholders = ids.map(() => '?').join(',');
      assigneeRows.push(...all(`SELECT pmia.meeting_item_id,pmia.user_id,u.display_name FROM project_meeting_item_assignees pmia JOIN users u ON u.id=pmia.user_id WHERE pmia.meeting_item_id IN (${placeholders}) ORDER BY u.display_name`, ...ids));
      workerRows.push(...all(`SELECT pmiw.meeting_item_id,pmiw.user_id,u.display_name FROM project_meeting_item_workers pmiw JOIN users u ON u.id=pmiw.user_id WHERE pmiw.meeting_item_id IN (${placeholders}) ORDER BY u.display_name`, ...ids));
    }
    const userNames = new Map(all(`SELECT u.id,u.display_name FROM users u JOIN project_memberships pm ON pm.user_id=u.id WHERE pm.project_id=?`, projectId).map(row => [row.id, row.display_name]));
    return {
      entityByKey,
      auditsByKey: groupRows(audits, row => `${row.entity_type}:${row.entity_id}`),
      commentsByKey: groupRows(comments, row => `${row.entity_type}:${row.entity_id}`),
      assigneesByItem: groupRows(assigneeRows, row => row.meeting_item_id),
      workersByItem: groupRows(workerRows, row => row.meeting_item_id),
      userNames
    };
  }

  function decorateMeetingItem(item, meeting, currentUser, hierarchy, preservePublishedPeople = false, context = null) {
    const key = `${item.entity_type}:${item.entity_id}`;
    const entity = context ? context.entityByKey.get(key) || null : operationEntity(item.entity_type, item.entity_id, currentUser, hierarchy);
    const auditSource = context ? context.auditsByKey.get(key) || [] : auditRowsForEntity(item.entity_type, item.entity_id);
    const audit = auditSource.filter(row => String(row.changed_at) >= String(meeting.created_at)).map(row => {
      let changes = {}; try { changes = JSON.parse(row.changes_json || '{}'); } catch {}
      return { user_id: row.user_id, changed_at: row.changed_at, user_name: row.user_name, changes };
    }).filter(row => Object.keys(row.changes).length);
    const comments = ['status', 'task', 'point', 'goal'].includes(item.entity_type) ? (context ? context.commentsByKey.get(key) || [] : commentRows(item.entity_type, item.entity_id)).filter(row => String(row.created_at) >= String(meeting.created_at)) : [];
    const status_events = audit.filter(row => row.changes.status).map(row => ({ user_id: row.user_id, user_name: row.user_name, changed_at: row.changed_at, from: row.changes.status.from, to: row.changes.status.to }));
    const statusChangedByUserId = asId(item.status_changed_by_user_id) || asId(status_events[0]?.user_id);
    const assignees = preservePublishedPeople ? null : context ? context.assigneesByItem.get(item.id) || [] : all(`SELECT pmia.user_id,u.display_name FROM project_meeting_item_assignees pmia JOIN users u ON u.id=pmia.user_id WHERE pmia.meeting_item_id=? ORDER BY u.display_name`, item.id);
    const workers = preservePublishedPeople ? null : context ? context.workersByItem.get(item.id) || [] : all(`SELECT pmiw.user_id,u.display_name FROM project_meeting_item_workers pmiw JOIN users u ON u.id=pmiw.user_id WHERE pmiw.meeting_item_id=? ORDER BY u.display_name`, item.id);
    return {
      ...item, baseline: item.baseline || parseJson(item.baseline_json, {}), entity,
      assignee_user_ids: preservePublishedPeople ? (item.assignee_user_ids || []) : assignees.map(row => row.user_id),
      assignee_names: preservePublishedPeople ? (item.assignee_names || []) : assignees.map(row => row.display_name),
      worker_user_ids: preservePublishedPeople ? (item.worker_user_ids || []) : workers.map(row => row.user_id),
      worker_names: preservePublishedPeople ? (item.worker_names || []) : workers.map(row => row.display_name),
      changes: audit, comments, status_events, status_changed_by_user_id: statusChangedByUserId,
      status_changed_by_name: statusChangedByUserId ? (context ? context.userNames.get(statusChangedByUserId) || '' : userName(statusChangedByUserId)) : ''
    };
  }

  function projectMeetingRows(currentUser, onlyMeetingIds = null) {
    if (Array.isArray(onlyMeetingIds) && !onlyMeetingIds.length) return [];
    const hierarchy = hierarchyData();
    const projectId = activeProjectId();
    const meetings = Array.isArray(onlyMeetingIds)
      ? chunked([...new Set(onlyMeetingIds.map(asId).filter(Boolean))]).flatMap(ids => all(`SELECT pm.*,creator.display_name created_by_name,closer.display_name closed_by_name FROM project_meetings pm
        LEFT JOIN users creator ON creator.id=pm.created_by LEFT JOIN users closer ON closer.id=pm.closed_by
        WHERE pm.project_id=? AND pm.id IN (${ids.map(() => '?').join(',')})`, projectId, ...ids))
      : all(`SELECT pm.*,creator.display_name created_by_name,closer.display_name closed_by_name FROM project_meetings pm
      LEFT JOIN users creator ON creator.id=pm.created_by LEFT JOIN users closer ON closer.id=pm.closed_by
      WHERE pm.project_id=?`, projectId);
    meetings.sort((first, second) => String(second.meeting_date).localeCompare(String(first.meeting_date)) || second.id - first.id);
    const items = [];
    for (const meetingIds of chunked(meetings.map(meeting => meeting.id))) items.push(...all(`SELECT pmi.*,u.display_name owner_name FROM project_meeting_items pmi LEFT JOIN users u ON u.id=pmi.owner_user_id WHERE pmi.meeting_id IN (${meetingIds.map(() => '?').join(',')}) ORDER BY pmi.meeting_id,pmi.sort_order,pmi.id`, ...meetingIds));
    const itemsByMeeting = groupRows(items, item => item.meeting_id);
    const context = meetingDecorationContext(items, hierarchy, true);
    return meetings.map(meeting => ({
        ...meeting, period_from: meeting.period_from || meeting.meeting_date, period_to: meeting.period_to || meeting.meeting_date,
        items: (itemsByMeeting.get(meeting.id) || []).map(item => decorateMeetingItem(item, meeting, currentUser, hierarchy, false, context))
      }));
  }

  function meetingCandidateRows(from, to, currentUser) {
    const projectId = activeProjectId();
    const start = nullableDate(from) || new Date().toISOString().slice(0, 10);
    const end = nullableDate(to) || nullableDate(from) || new Date().toISOString().slice(0, 10);
    const warningSetting = Number(one("SELECT value FROM settings WHERE project_id=? AND key='reminder_warning_days'", projectId)?.value || 7);
    const warningDays = Math.max(1, Math.min(365, Number.isFinite(warningSetting) ? Math.trunc(warningSetting) : 7));
    const dueLimit = new Date(`${end}T12:00:00Z`); dueLimit.setUTCDate(dueLimit.getUTCDate() + warningDays);
    const dueUntil = dueLimit.toISOString().slice(0, 10);
    const completedStatusValues = new Set(statusWorkflowRows().filter(item => item.counts_as_done).map(item => item.value));
    const hierarchy = hierarchyData();
    const attach = row => {
      const controllerItem = hierarchy.controllers.find(item => item.id === Number(row.controller_id));
      const group = row.controller_group_id ? hierarchy.groupMap.get(Number(row.controller_group_id)) : null;
      return {
        ...row,
        scope_label: group?.path_label || controllerItem?.display_name || row.controller || 'Cały projekt',
        scope_path: group?.path_label || controllerItem?.hierarchy_label || row.controller || 'Cały projekt',
        controller_label: group?.path_label || controllerItem?.display_name || row.controller || 'Cały projekt'
      };
    };
    const statusValues = new Map();
    all(`SELECT scv.status_item_id,scv.column_id,scv.value FROM status_cell_values scv
      JOIN status_items s ON s.id=scv.status_item_id WHERE s.project_id=?`, projectId).forEach(cell => {
      if (!statusValues.has(cell.status_item_id)) statusValues.set(cell.status_item_id, {});
      statusValues.get(cell.status_item_id)[cell.column_id] = cell.value;
    });
    const groups = {
      status: all(`SELECT s.*,(SELECT name FROM status_boards WHERE id=s.board_id) status_board_name,c.code controller,responsible.display_name responsible_name,sg.name status_group_name,ssg.name status_subgroup_name,
        (SELECT GROUP_CONCAT(u.display_name, ', ') FROM status_assignees sa JOIN users u ON u.id=sa.user_id WHERE sa.project_id=s.project_id AND sa.status_id=s.id) owner_name
        FROM status_items s JOIN controllers c ON c.id=s.controller_id LEFT JOIN users responsible ON responsible.id=s.responsible_user_id
        LEFT JOIN status_groups sg ON sg.id=s.status_group_id LEFT JOIN status_subgroups ssg ON ssg.id=s.status_subgroup_id
        WHERE s.project_id=? AND s.board_id IN (SELECT id FROM status_boards WHERE active=1) ORDER BY s.id`, projectId).filter(item => !completedStatusValues.has(item.status)).map(item => ({ ...attach(item), matrix_values: statusValues.get(item.id) || {} })),
      task: all(`SELECT t.*,c.code controller,fg.name function_group_name,fge.name function_group_element_name,
        CASE WHEN ((SELECT COALESCE(SUM(tc.weight),0) FROM task_checklist tc WHERE tc.task_id=t.id)+(SELECT COUNT(*) FROM task_scope_checklist tsc WHERE tsc.task_id=t.id))>0
          THEN ROUND(100.0*((SELECT COALESCE(SUM(tc.weight),0) FROM task_checklist tc WHERE tc.task_id=t.id AND tc.done=1)+(SELECT COUNT(*) FROM task_scope_checklist tsc WHERE tsc.task_id=t.id AND tsc.done=1))/
            ((SELECT COALESCE(SUM(tc.weight),0) FROM task_checklist tc WHERE tc.task_id=t.id)+(SELECT COUNT(*) FROM task_scope_checklist tsc WHERE tsc.task_id=t.id)))
          ELSE CASE WHEN t.status='In progress' THEN 50 ELSE 0 END END progress,
        (SELECT GROUP_CONCAT(u.display_name, ', ') FROM task_assignees ta JOIN users u ON u.id=ta.user_id WHERE ta.project_id=t.project_id AND ta.task_id=t.id) owner_name
        FROM tasks t JOIN controllers c ON c.id=t.controller_id LEFT JOIN function_groups fg ON fg.id=t.function_group_id
        LEFT JOIN function_group_elements fge ON fge.id=t.function_group_element_id WHERE t.project_id=? AND t.status!='Done' ORDER BY t.id`, projectId).map(attach),
      point: all(`SELECT p.*,c.code controller,owner.display_name owner_name FROM open_points p JOIN controllers c ON c.id=p.controller_id
        LEFT JOIN users owner ON owner.id=p.owner_user_id WHERE p.project_id=? AND p.status!='Closed' ORDER BY p.id`, projectId).map(attach),
      goal: all(`SELECT g.*,c.code controller FROM goals g LEFT JOIN controllers c ON c.id=g.controller_id
        WHERE g.project_id=? AND g.status!='Done' ORDER BY g.id`, projectId).map(attach)
    };
    const shape = (entityType, item) => ({ ...item, entity_type: entityType, entity_id: item.id, title: operationTitle(entityType, item), priority: item.priority || item.criticality || '', owner_name: item.owner_name || item.responsible_name || '' });
    const result = Object.fromEntries(Object.entries(groups).map(([type, rows]) => [type, rows.map(item => shape(type, item))]));
    result.due = ['task', 'point', 'goal'].flatMap(type => result[type]).filter(item => item.due_date && item.due_date >= start && item.due_date <= dueUntil).sort((a, b) => a.due_date.localeCompare(b.due_date));
    result.meta = { period_from: start, period_to: end, deadline_window_days: warningDays, due_until: dueUntil };
    return result;
  }

  function meetingSummaryRows(currentUser, recordId = null) {
    const hierarchy = hierarchyData();
    const meetings = all(`SELECT pm.*,creator.display_name created_by_name,closer.display_name closed_by_name FROM project_meetings pm
      LEFT JOIN users creator ON creator.id=pm.created_by LEFT JOIN users closer ON closer.id=pm.closed_by
      WHERE pm.project_id=? AND pm.published_at IS NOT NULL AND (? IS NULL OR pm.id=?)`, activeProjectId(), recordId, recordId);
    const snapshots = new Map(meetings.map(meeting => [meeting.id, parseJson(meeting.published_snapshot_json, {})]));
    const missingSnapshots = meetings.filter(meeting => !Array.isArray(snapshots.get(meeting.id)?.items)).map(meeting => meeting.id);
    const live = new Map(projectMeetingRows(currentUser, missingSnapshots).map(meeting => [meeting.id, meeting]));
    const prepared = meetings.map(meeting => {
      const snapshot = snapshots.get(meeting.id);
      const source = Array.isArray(snapshot.items) ? snapshot : live.get(meeting.id) || meeting;
      const publishedMeeting = {
        ...meeting,
        title: source.title || meeting.title,
        period_from: source.period_from || meeting.period_from || meeting.meeting_date,
        period_to: source.period_to || meeting.period_to || meeting.meeting_date,
        status: source.status || meeting.status,
        summary: source.summary ?? meeting.summary,
        updated_at: source.updated_at || meeting.published_at,
        closed_at: source.closed_at || null,
        closed_by_name: source.closed_by_name || '',
        created_by_name: source.created_by_name || meeting.created_by_name
      };
      return { meeting: publishedMeeting, source, hasSnapshot: Array.isArray(snapshot.items) };
    });
    const snapshotItems = prepared.filter(entry => entry.hasSnapshot).flatMap(entry => entry.source.items || []);
    const context = meetingDecorationContext(snapshotItems, hierarchy, false);
    return prepared.map(({ meeting: publishedMeeting, source, hasSnapshot }) => {
      const items = hasSnapshot ? (source.items || []).map(item => decorateMeetingItem(item, publishedMeeting, currentUser, hierarchy, true, context)) : source.items || [];
      return {
        ...publishedMeeting, items, item_count: items.length,
        open_count: items.filter(item => item.item_status === 'open').length,
        deferred_count: items.filter(item => item.item_status === 'deferred').length,
        closed_count: items.filter(item => item.item_status === 'decided').length
      };
    }).sort((first, second) => String(second.period_from || '').localeCompare(String(first.period_from || '')) || second.id - first.id);
  }

  function setMeetingUsers(table, meetingItemId, userIds) {
    db.prepare(`DELETE FROM ${table} WHERE meeting_item_id=?`).run(meetingItemId);
    const allowed = new Set(all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1', activeProjectId()).map(row => Number(row.user_id)));
    const insert = db.prepare(`INSERT OR IGNORE INTO ${table}(meeting_item_id,user_id) VALUES(?,?)`);
    [...new Set((Array.isArray(userIds) ? userIds : []).map(Number).filter(id => allowed.has(id)))].forEach(userId => insert.run(meetingItemId, userId));
  }

  function applyMeetingDecision(item, previous, meeting, currentUser) {
    const entity = operationEntity(item.entity_type, item.entity_id, currentUser); if (!entity) return;
    const allowedUsers = new Set(all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1', activeProjectId()).map(row => Number(row.user_id)));
    const assigneeIds = (Array.isArray(item.assignee_user_ids) ? item.assignee_user_ids.map(Number).filter(Boolean) : (item.owner_user_id ? [Number(item.owner_user_id)] : [])).filter(userId => allowedUsers.has(userId));
    const before = baseSnapshot(item.entity_type, item.entity_id);
    const targetStatus = clean(item.target_status);
    const requestedDueDate = nullableDate(item.due_date);
    let savedThroughWorkflow = false;
    const allowedStatuses = item.entity_type === 'status' ? statusWorkflowValueSet() : item.entity_type === 'task' ? TASK_STATUS_VALUE_SET : item.entity_type === 'point' ? POINT_STATUS_VALUE_SET : GOAL_STATUS_VALUE_SET;
    if (targetStatus && !allowedStatuses.has(targetStatus)) throw appError('Nieprawidłowy stan elementu odprawy');
    if (item.entity_type === 'task') {
      const nextStatus = TASK_STATUS_VALUE_SET.has(targetStatus) ? targetStatus : before.status;
      const nextDueDate = requestedDueDate || before.due_date;
      if (nextStatus !== before.status || nextDueDate !== before.due_date) {
        repository.saveTask(item.entity_id, {
          ...before,
          direct_assignee_user_ids: before.direct_assignee_user_ids || [],
          due_date: nextDueDate,
          status: nextStatus,
          status_change_comment: requiresStatusComment('task', nextStatus) ? clean(item.outcome_comment) || clean(item.decision) || `Zmiana ustalona podczas odprawy „${meeting.title}”.` : '',
          recurrence_enabled: Number(before.recurrence_interval || 0) > 0 ? 1 : 0
        }, currentUser);
        savedThroughWorkflow = true;
      }
    } else if ((targetStatus && targetStatus !== before.status) || (requestedDueDate && requestedDueDate !== before.due_date)) {
      const save = item.entity_type === 'point' ? 'savePoint' : item.entity_type === 'goal' ? 'saveGoal' : item.entity_type === 'status' ? 'saveStatus' : null;
      if (save) {
        repository[save](item.entity_id, {
          ...before, status: targetStatus || before.status, due_date: requestedDueDate || before.due_date,
          status_change_comment: clean(item.outcome_comment) || clean(item.decision)
        }, currentUser);
        savedThroughWorkflow = true;
      }
    }
    const after = baseSnapshot(item.entity_type, item.entity_id);
    if (!savedThroughWorkflow && JSON.stringify(before) !== JSON.stringify(after)) writeAudit(item.entity_type, item.entity_id, 'update', currentUser, before, after);
    const decisionChanged = Boolean(previous) && clean(item.decision) && clean(item.decision) !== clean(previous.decision);
    const outcomeChanged = clean(item.outcome_comment) && clean(item.outcome_comment) !== clean(previous?.outcome_comment);
    if (Number(item.review_confirmed) && (decisionChanged || outcomeChanged)) {
      const workers = all(`SELECT u.display_name FROM project_meeting_item_workers pmiw JOIN users u ON u.id=pmiw.user_id WHERE pmiw.meeting_item_id=? ORDER BY u.display_name`, item.id).map(row => row.display_name);
      const lines = [`Komentarz z odprawy „${meeting.title}” (${meeting.period_from}–${meeting.period_to}).`, `Decyzję podjął(a): ${currentUser.display_name}.`, `Osoby faktycznie realizujące: ${workers.join(', ') || assigneeIds.map(userName).filter(Boolean).join(', ') || 'nie wskazano'}.`];
      if (decisionChanged) lines.push(`Ustalenie: ${clean(item.decision)}`);
      if (outcomeChanged) lines.push(`Podsumowanie: ${clean(item.outcome_comment)}`);
      addComment({ entity_type: item.entity_type, entity_id: item.entity_id, content: lines.join('\n') }, currentUser);
    }
  }

  function saveProjectMeeting(id, input, currentUser) {
    const title = clean(input.title); if (!title) throw appError('Tytuł odprawy jest wymagany');
    const periodFrom = nullableDate(input.period_from || input.meeting_date) || new Date().toISOString().slice(0, 10);
    const periodTo = nullableDate(input.period_to) || periodFrom;
    if (periodTo < periodFrom) throw appError('Koniec zakresu odprawy nie może być wcześniejszy niż początek');
    const values = { project_id: activeProjectId(), meeting_date: periodFrom, period_from: periodFrom, period_to: periodTo, title, summary: clean(input.summary), status: clean(input.status) === 'closed' ? 'closed' : 'open' };
    let recordId = asId(id);
    const existingMeeting = recordId ? one('SELECT * FROM project_meetings WHERE id=? AND project_id=?', recordId, activeProjectId()) : null;
    if (recordId && !existingMeeting) throw appError('Nie znaleziono rekordu odprawy', 404);
    if (one('SELECT 1 FROM project_meetings WHERE project_id=? AND title=? COLLATE NOCASE AND id!=?', activeProjectId(), title, recordId || 0)) throw appError('W tym projekcie istnieje już odprawa o tej nazwie');
    const scope = clean(input.scope) || 'all';
    const scoped = scope === 'all' ? {} : operationCollections(currentUser, scope);
    const scopedIds = new Map(Object.entries(scoped).map(([type, rows]) => [type, new Set(rows.map(row => Number(row.id)))]));
    const inScope = (type, entityId) => scope === 'all' || scopedIds.get(type)?.has(Number(entityId));
    let requested = Array.isArray(input.items) ? input.items : [];
    if (id && scope !== 'all' && requested.length) {
      const hiddenExisting = all('SELECT * FROM project_meeting_items WHERE meeting_id=? ORDER BY sort_order,id', recordId)
        .filter(item => !inScope(item.entity_type, item.entity_id));
      requested = [...requested, ...hiddenExisting];
    }
    const requestedEntities = operationEntityMap(requested, hierarchyData());
    const prepared = requested.map(item => ({ item, entity: requestedEntities.get(`${item.entity_type}:${item.entity_id}`) || null })).filter(row => row.entity);
    if (values.status === 'closed' && !prepared.length) throw appError('Dodaj i zatwierdź co najmniej jeden element przed zamknięciem odprawy');
    if (values.status === 'closed') for (const { item, entity } of prepared) {
      const itemStatus = ['open', 'decided', 'deferred'].includes(item.item_status) ? item.item_status : 'open';
      if (!Number(item.review_confirmed)) throw appError(`Zatwierdź podsumowanie pozycji „${entity.title}” przed zamknięciem odprawy`);
      if (values.status === 'closed' && ['open', 'deferred'].includes(itemStatus) && !clean(item.outcome_comment)) throw appError(`Dodaj uzasadnienie dla pozycji „${entity.title}” pozostawionej jako otwarta lub odłożona`);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (recordId) updateRecord('project_meetings', recordId, values, Object.keys(values));
      else recordId = insertRecord('project_meetings', { ...values, created_by: currentUser.id });
      const existing = new Map(all('SELECT * FROM project_meeting_items WHERE meeting_id=?', recordId).map(item => [`${item.entity_type}:${item.entity_id}`, item]));
      const requestedKeys = new Set();
      const upsert = db.prepare(`INSERT INTO project_meeting_items(meeting_id,entity_type,entity_id,decision,objective,outcome_comment,target_status,meeting_priority,baseline_json,owner_user_id,status_changed_by_user_id,group_name,group_key,due_date,item_status,review_confirmed,sort_order)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(meeting_id,entity_type,entity_id) DO UPDATE SET decision=excluded.decision,objective=excluded.objective,outcome_comment=excluded.outcome_comment,target_status=excluded.target_status,meeting_priority=excluded.meeting_priority,owner_user_id=excluded.owner_user_id,status_changed_by_user_id=excluded.status_changed_by_user_id,group_name=excluded.group_name,group_key=excluded.group_key,due_date=excluded.due_date,item_status=excluded.item_status,review_confirmed=excluded.review_confirmed,sort_order=excluded.sort_order`);
      const projectUserIds = new Set(all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1', activeProjectId()).map(row => Number(row.user_id)));
      prepared.forEach(({ item, entity }, index) => {
        const key = `${item.entity_type}:${Number(item.entity_id)}`; requestedKeys.add(key);
        const itemStatus = ['open', 'decided', 'deferred'].includes(item.item_status) ? item.item_status : 'open';
        const meetingPriority = normalizeMeetingPriority(item.meeting_priority, entity.priority);
        const groupKey = clean(item.group_key || (clean(item.group_name) ? `legacy:${clean(item.group_name)}` : '')).slice(0, 160);
        const assignmentIds = Array.isArray(item.assignee_user_ids) ? item.assignee_user_ids : (item.owner_user_id ? [item.owner_user_id] : entity.assignee_user_ids || []);
        const statusChangedByUserId = asId(item.status_changed_by_user_id); if (statusChangedByUserId && !projectUserIds.has(statusChangedByUserId)) throw appError('Osoba zmieniająca status nie należy do projektu');
        upsert.run(recordId, item.entity_type, asId(item.entity_id), clean(item.decision), clean(item.objective) || 'Kontynuacja', clean(item.outcome_comment), clean(item.target_status), meetingPriority, JSON.stringify(entity), asId(item.owner_user_id || assignmentIds[0]), statusChangedByUserId, '', groupKey, nullableDate(item.due_date), itemStatus, Number(item.review_confirmed) ? 1 : 0, index);
        const savedItem = one('SELECT * FROM project_meeting_items WHERE meeting_id=? AND entity_type=? AND entity_id=?', recordId, item.entity_type, asId(item.entity_id));
        setMeetingUsers('project_meeting_item_assignees', savedItem.id, assignmentIds);
        setMeetingUsers('project_meeting_item_workers', savedItem.id, item.worker_user_ids || []);
        applyMeetingDecision({ ...item, id: savedItem.id, assignee_user_ids: assignmentIds }, existing.get(key), values, currentUser);
        if (!existing.has(key)) writeAuditChanges(item.entity_type, Number(item.entity_id), currentUser, {
          meeting_assignment: { from: null, to: { meeting_id: recordId, title: values.title, period_from: values.period_from, period_to: values.period_to } }
        });
      });
      for (const [key, item] of existing) if (!requestedKeys.has(key) && (scope === 'all' || inScope(item.entity_type, item.entity_id))) db.prepare('DELETE FROM project_meeting_items WHERE id=?').run(item.id);
      if (values.status === 'closed') db.prepare('UPDATE project_meetings SET closed_by=?,closed_at=COALESCE(closed_at,CURRENT_TIMESTAMP) WHERE id=?').run(currentUser.id, recordId);
      else db.prepare('UPDATE project_meetings SET closed_by=NULL,closed_at=NULL WHERE id=?').run(recordId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const saved = projectMeetingRows(currentUser, [recordId])[0];
    return scope === 'all' ? saved : { ...saved, items: saved.items.filter(item => inScope(item.entity_type, item.entity_id)) };
  }

  function publishProjectMeeting(id, currentUser) {
    const meeting = projectMeetingRows(currentUser, [asId(id)])[0];
    if (!meeting) throw appError('Nie znaleziono odprawy', 404);
    if (!meeting.items.length) throw appError('Dodaj co najmniej jeden element przed opublikowaniem odprawy');
    const typeNames = { status: 'Punkt statusu', task: 'Zadanie', point: 'Otwarty punkt', goal: 'Kamień milowy', note: 'Przekazanie statusu' };
    const lines = [
      `Plan i priorytety: ${meeting.period_from}–${meeting.period_to}.`,
      meeting.summary ? `Cel / agenda: ${meeting.summary}` : '',
      '',
      'Lp. | Priorytet | Typ | Temat | Obszar | Odpowiedzialni | Deadline',
      ...meeting.items.map((item, index) => `${index + 1}. | P${normalizeMeetingPriority(item.meeting_priority)} | ${typeNames[item.entity_type] || item.entity_type} | ${item.entity?.title || 'Element projektu'} | ${item.entity?.scope_label || 'Cały projekt'} | ${item.assignee_names?.join(', ') || 'Nieprzypisane'} | ${item.due_date || item.entity?.due_date || 'bez terminu'}${item.decision ? `\n   Plan: ${item.decision}` : ''}`)
    ].filter((line, index, list) => line || list[index - 1]);
    const wasPublished = Boolean(meeting.published_at);
    const announcement = saveAnnouncement(asId(meeting.published_announcement_id), {
      title: `Plan i priorytety: ${meeting.title}`,
      content: lines.join('\n'),
      importance: 'Normalna', entry_type: 'message', decision_status: 'published',
      effective_date: meeting.period_from, links: meeting.items.map(item => ({ entity_type: item.entity_type, entity_id: item.entity_id })),
      suppress_notifications: true
    }, currentUser);
    const { published_snapshot_json: ignoredSnapshot, ...publishedSnapshot } = meeting;
    db.prepare("UPDATE project_meetings SET published_at=strftime('%Y-%m-%d %H:%M:%f','now'),published_announcement_id=?,published_snapshot_json=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?")
      .run(announcement.id, JSON.stringify(publishedSnapshot), meeting.id, activeProjectId());
    notifyProjectMeeting(meeting.id, `${wasPublished ? 'Zaktualizowano' : 'Opublikowano'} plan odprawy: ${meeting.title}`, `${currentUser.display_name} ${wasPublished ? 'zaktualizował(a)' : 'udostępnił(a)'} plan w sekcji „Plany i priorytety”.`);
    return { meeting: meetingSummaryRows(currentUser).find(item => item.id === meeting.id), announcement };
  }

  function deleteProjectMeeting(id) {
    const meeting = one('SELECT id,published_announcement_id FROM project_meetings WHERE id=? AND project_id=?', asId(id), activeProjectId());
    if (!meeting) throw appError('Nie znaleziono odprawy', 404);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("DELETE FROM notifications WHERE project_id=? AND entity_type='meeting' AND entity_id=?").run(activeProjectId(), meeting.id);
      if (meeting.published_announcement_id) {
        db.prepare("DELETE FROM notifications WHERE project_id=? AND entity_type='announcement' AND entity_id=?").run(activeProjectId(), meeting.published_announcement_id);
        db.prepare('DELETE FROM announcements WHERE id=? AND project_id=?').run(meeting.published_announcement_id, activeProjectId());
      }
      db.prepare('DELETE FROM project_meetings WHERE id=? AND project_id=?').run(meeting.id, activeProjectId());
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function syncExternalDependencyForPoint(pointId, currentUser = null) {
    const point = one('SELECT id,status,waiting_for,created_by FROM open_points WHERE id=? AND project_id=?', asId(pointId), activeProjectId());
    if (!point) return;
    const configured = point.status !== 'Closed' && point.waiting_for && one(`SELECT 1 FROM options
      WHERE project_id=? AND kind='waiting_for' AND value=? AND active=1 AND external_dependency_enabled=1`, activeProjectId(), point.waiting_for);
    const existing = one("SELECT * FROM external_dependencies WHERE project_id=? AND entity_type='point' AND entity_id=? ORDER BY id LIMIT 1", activeProjectId(), point.id);
    if (point.status === 'Closed' && existing && existing.dependency_status !== 'resolved') {
      db.prepare("UPDATE external_dependencies SET dependency_status='resolved',configuration_pending=0,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(existing.id);
    } else if (configured && !existing) {
      insertRecord('external_dependencies', {
        project_id: activeProjectId(), entity_type: 'point', entity_id: point.id, party: point.waiting_for,
        contact: '', contact_person: '', contact_email: '', contact_phone: '', dependency_status: 'waiting',
        configuration_pending: 1, auto_created: 1, requested_at: '',
        expected_date: null, next_followup: null, owner_user_id: null, note: '', created_by: currentUser?.id || point.created_by || null
      });
    } else if (configured && existing?.auto_created && existing.party !== point.waiting_for) {
      db.prepare('UPDATE external_dependencies SET party=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(point.waiting_for, existing.id);
    } else if (!configured && existing?.auto_created && existing.configuration_pending) {
      db.prepare('DELETE FROM external_dependencies WHERE id=?').run(existing.id);
    }
  }

  function externalDependencyRows(currentUser) {
    const hierarchy = hierarchyData();
    const rows = all(`SELECT ed.*,u.display_name owner_name,creator.display_name created_by_name,
      p.title point_title,p.status point_status,p.waiting_for,p.due_date point_due_date,p.created_at point_created_at,
      p.controller_id point_controller_id,p.controller_group_id point_controller_group_id,p.priority point_priority,
      p.description point_description,p.impact point_impact,p.next_action point_next_action,c.code point_controller,
      p.owner_user_id point_owner_user_id,point_owner.display_name point_owner_name
      FROM external_dependencies ed
      JOIN open_points p ON p.id=ed.entity_id AND p.project_id=ed.project_id AND ed.entity_type='point'
      JOIN controllers c ON c.id=p.controller_id
      LEFT JOIN users u ON u.id=ed.owner_user_id LEFT JOIN users creator ON creator.id=ed.created_by LEFT JOIN users point_owner ON point_owner.id=p.owner_user_id
      WHERE ed.project_id=? ORDER BY ed.configuration_pending DESC,ed.dependency_status='resolved',ed.next_followup IS NULL,ed.next_followup,ed.id DESC`, activeProjectId());
    const updates = [];
    for (const ids of chunked(rows.map(row => row.id))) updates.push(...all(`SELECT edu.*,u.display_name created_by_name FROM external_dependency_updates edu
      LEFT JOIN users u ON u.id=edu.created_by WHERE edu.project_id=? AND edu.dependency_id IN (${ids.map(() => '?').join(',')}) ORDER BY edu.dependency_id,edu.created_at,edu.id`, activeProjectId(), ...ids));
    const updatesByDependency = groupRows(updates, row => row.dependency_id);
    return rows.map(row => {
      const point = {
        id: row.entity_id, title: row.point_title, status: row.point_status, waiting_for: row.waiting_for,
        due_date: row.point_due_date, controller_id: row.point_controller_id, controller_group_id: row.point_controller_group_id,
        priority: row.point_priority, description: row.point_description, impact: row.point_impact, next_action: row.point_next_action,
        controller: row.point_controller, owner_user_id: row.point_owner_user_id, owner_name: row.point_owner_name
      };
      return { ...row, entity: shapeOperationEntity('point', point, hierarchy, point.owner_user_id ? [point.owner_user_id] : []), updates: updatesByDependency.get(row.id) || [] };
    });
  }

  function saveExternalDependency(id, input, currentUser) {
    const entityId = asId(input.entity_id);
    const point = one("SELECT * FROM open_points WHERE id=? AND project_id=? AND status!='Closed'", entityId, activeProjectId());
    if (!point) throw appError('Wybierz istniejący, nieukończony otwarty punkt');
    const recordId = asId(id);
    const previous = recordId ? one("SELECT * FROM external_dependencies WHERE id=? AND project_id=? AND entity_type='point'", recordId, activeProjectId()) : null;
    if (recordId && !previous) throw appError('Nie znaleziono zależności zewnętrznej', 404);
    if (previous && Number(previous.entity_id) !== entityId) throw appError('Nie można przenieść zależności do innego punktu');
    const ownerId = asId(input.owner_user_id);
    if (ownerId && !one('SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1', ownerId, activeProjectId())) throw appError('Właściciel follow-upu musi być aktywnym uczestnikiem projektu');
    if (!recordId && one("SELECT 1 FROM external_dependencies WHERE project_id=? AND entity_type='point' AND entity_id=?", activeProjectId(), entityId)) throw appError('Ten otwarty punkt jest już widoczny w zależnościach zewnętrznych');
    const party = clean(input.party || point.waiting_for); if (!party) throw appError('Wskaż dział lub stronę, na którą czekamy');
    const contactPerson = clean(input.contact_person); if (!contactPerson) throw appError('Wskaż osobę kontaktową dla zależności');
    const contactEmail = clean(input.contact_email);
    const contactPhone = clean(input.contact_phone);
    const requestedStatus = clean(input.dependency_status);
    const dependencyStatus = ['waiting', 'responded'].includes(requestedStatus) ? requestedStatus : previous?.dependency_status === 'responded' ? 'responded' : 'waiting';
    const firstReport = !previous || Number(previous.configuration_pending) !== 0;
    const values = {
      project_id: activeProjectId(), entity_type: 'point', entity_id: entityId, party,
      contact: [contactPerson, contactEmail, contactPhone].filter(Boolean).join(' · '), contact_person: contactPerson,
      contact_email: contactEmail, contact_phone: contactPhone,
      dependency_status: dependencyStatus,
      configuration_pending: 0, auto_created: Number(previous?.auto_created || 0),
      requested_at: nullableDate(input.requested_at) || previous?.requested_at || new Date().toISOString().slice(0, 10),
      expected_date: nullableDate(input.expected_date), next_followup: nullableDate(input.next_followup),
      owner_user_id: asId(input.owner_user_id), note: clean(input.note)
    };
    let savedId = recordId;
    if (savedId) updateRecord('external_dependencies', savedId, values, Object.keys(values));
    else savedId = insertRecord('external_dependencies', { ...values, created_by: currentUser.id });
    if (firstReport) insertRecord('external_dependency_updates', {
      project_id: activeProjectId(), dependency_id: savedId, update_type: 'reported', previous_status: 'unreported', dependency_status: dependencyStatus,
      response_context: clean(input.note) || 'Zależność została zgłoszona do osoby kontaktowej.', response_date: null,
      our_response_date: values.requested_at, expected_date: values.expected_date, next_followup: values.next_followup,
      contact_person: contactPerson, created_by: currentUser?.id || null
    });
    return externalDependencyRows(currentUser).find(item => item.id === savedId);
  }

  function saveExternalDependencyUpdate(id, input, currentUser) {
    const dependency = one("SELECT * FROM external_dependencies WHERE id=? AND project_id=? AND entity_type='point' AND configuration_pending=0", asId(id), activeProjectId());
    if (!dependency) throw appError('Najpierw skonfiguruj i zgłoś zależność zewnętrzną', 404);
    if (one('SELECT status FROM open_points WHERE id=? AND project_id=?', dependency.entity_id, activeProjectId())?.status === 'Closed') throw appError('Zależność zamkniętego punktu nie może być ponownie aktywowana. Najpierw otwórz punkt.');
    const dependencyStatus = ['waiting', 'responded'].includes(clean(input.dependency_status)) ? clean(input.dependency_status) : null;
    if (!dependencyStatus) throw appError('Wybierz status aktualizacji zależności');
    const context = clean(input.response_context); if (!context) throw appError('Dodaj kontekst aktualizacji lub odpowiedzi');
    const waiting = dependencyStatus === 'waiting';
    const contactPerson = waiting ? clean(input.contact_person || dependency.contact_person) : dependency.contact_person;
    if (waiting && !contactPerson) throw appError('Wskaż osobę kontaktową uwzględnioną w kolejnych krokach');
    const responseDate = dependencyStatus === 'responded' ? nullableDate(input.response_date) || new Date().toISOString().slice(0, 10) : null;
    const ourResponseDate = waiting ? nullableDate(input.our_response_date) : null;
    const expectedDate = waiting ? nullableDate(input.expected_date) : null;
    const nextFollowup = waiting ? nullableDate(input.next_followup) : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      insertRecord('external_dependency_updates', {
        project_id: activeProjectId(), dependency_id: dependency.id, update_type: 'communication', previous_status: dependency.dependency_status,
        dependency_status: dependencyStatus, response_context: context, response_date: responseDate, our_response_date: ourResponseDate,
        expected_date: expectedDate, next_followup: nextFollowup, contact_person: contactPerson, created_by: currentUser.id
      });
      const contact = [contactPerson, dependency.contact_email, dependency.contact_phone].filter(Boolean).join(' · ');
      db.prepare(`UPDATE external_dependencies SET dependency_status=?,contact_person=?,contact=?,expected_date=?,next_followup=?,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND project_id=?`).run(dependencyStatus, contactPerson, contact, expectedDate, nextFollowup, dependency.id, activeProjectId());
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return externalDependencyRows(currentUser).find(item => item.id === dependency.id);
  }

  function deleteExternalDependency(id) {
    const result = db.prepare('DELETE FROM external_dependencies WHERE id=? AND project_id=?').run(asId(id), activeProjectId());
    if (!result.changes) throw appError('Nie znaleziono zależności', 404);
  }

  function similarHistory(type, query, currentUser) {
    const sourceTokens = new Set(clean(query).toLocaleLowerCase('pl-PL').match(/[\p{L}\p{N}_-]{3,}/gu) || []);
    if (!['task', 'point'].includes(type) || !sourceTokens.size) return [];
    const rows = [
      ...taskRows('all', currentUser).filter(item => item.status === 'Done').map(item => ({ ...item, entity_type: 'task', outcome: item.description || '' })),
      ...pointRows('all', currentUser).filter(item => item.status === 'Closed').map(item => ({ ...item, entity_type: 'point', outcome: [item.next_action, item.impact, item.description].filter(Boolean).join(' · ') }))
    ];
    return rows.map(item => {
      const text = [item.title, item.description, item.impact, item.next_action, item.category, item.subcategory, item.scope_label].filter(Boolean).join(' ').toLocaleLowerCase('pl-PL');
      const tokens = new Set(text.match(/[\p{L}\p{N}_-]{3,}/gu) || []);
      const overlap = [...sourceTokens].filter(token => tokens.has(token)).length;
      const similarity = Math.min(100, Math.round(overlap * 100 / Math.max(1, sourceTokens.size)) + (item.entity_type === type ? 5 : 0));
      return { entity_type: item.entity_type, entity_id: item.id, title: item.title, status: item.status, scope_label: item.scope_label || item.controller_label || '', category: item.category || '', outcome: item.outcome || '', updated_at: item.updated_at, similarity };
    }).filter(item => item.similarity > 0).sort((a, b) => b.similarity - a.similarity || String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 8);
  }

  function riskRadarRows(currentUser, code = 'all') {
    const externalByEntity = new Map(all(`SELECT entity_type,entity_id,COUNT(*) count FROM external_dependencies
      WHERE project_id=? AND dependency_status!='resolved' GROUP BY entity_type,entity_id`, activeProjectId())
      .map(item => [`${item.entity_type}:${item.entity_id}`, Number(item.count)]));
    return triageRows(currentUser, 14, code).map(item => {
      const ext = externalByEntity.get(`${item.entity_type}:${item.entity_id}`) || 0;
      let score = (item.signals.includes('overdue') ? 35 : 0) + (item.signals.includes('blocked') ? 30 : 0) + (item.signals.includes('dependency') ? 20 : 0) + (item.signals.includes('unassigned') ? 15 : 0) + (item.signals.includes('due_soon') ? 10 : 0) + ext * 12;
      if (item.priority === 'Critical') score += 20; else if (item.priority === 'High') score += 10;
      score = Math.min(100, score);
      return { ...item, external_dependencies: ext, risk_score: score, risk_level: score >= 70 ? 'critical' : score >= 40 ? 'high' : score >= 20 ? 'medium' : 'low' };
    }).sort((a, b) => b.risk_score - a.risk_score).slice(0, 100);
  }

  function operationsData(currentUser, code = 'all', requestedTab = 'triage') {
    const tab = ['triage', 'quality', 'risk', 'dependencies', 'meetings', 'automations'].includes(requestedTab) ? requestedTab : 'triage';
    const result = { scope: code, tab, can_coordinate: ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) };
    if (tab === 'triage') {
      result.triage = triageRows(currentUser, 7, code);
      result.triage_counts = Object.fromEntries(['overdue', 'due_soon', 'reminder_due', 'unassigned', 'blocked', 'dependency'].map(signal => [signal, result.triage.filter(item => item.signals.includes(signal)).length]));
    } else if (tab === 'quality') {
      result.quality = qualityRows(currentUser, code);
      result.quality_counts = Object.fromEntries(['high', 'medium', 'low'].map(level => [level, result.quality.filter(item => item.severity === level).length]));
    } else if (tab === 'risk') result.risk_radar = riskRadarRows(currentUser, code);
    else if (tab === 'dependencies') result.dependencies = criticalPathData(currentUser, code);
    else if (tab === 'meetings') {
      const collections = code === 'all' ? null : operationCollections(currentUser, code);
      const scopedIds = collections ? new Map(Object.entries(collections).map(([type, rows]) => [type, new Set(rows.map(row => Number(row.id)))])) : null;
      result.meetings = projectMeetingRows(currentUser).map(meeting => !scopedIds ? meeting : ({ ...meeting, items: meeting.items.filter(item => scopedIds.get(item.entity_type)?.has(Number(item.entity_id))) }))
        .filter(meeting => !scopedIds || meeting.items.length);
    } else if (tab === 'automations') result.automation_rules = automationRuleRows();
    return result;
  }

  function triageBatch(input, currentUser) {
    const items = [...new Map((Array.isArray(input.items) ? input.items : []).map(item => [`${clean(item.entity_type)}:${asId(item.entity_id)}`, { entity_type: clean(item.entity_type), entity_id: asId(item.entity_id) }])).values()]
      .filter(item => ['status', 'task', 'point', 'goal'].includes(item.entity_type) && item.entity_id).slice(0, 500);
    if (!items.length) throw appError('Wybierz co najmniej jeden element');
    const patch = input.patch && typeof input.patch === 'object' ? input.patch : {};
    if (!['owner_user_id', 'priority', 'due_date'].some(key => Object.hasOwn(patch, key))) throw appError('Wybierz zmianę do wykonania');
    const priority = PRIORITY_VALUE_SET.has(clean(patch.priority)) ? clean(patch.priority) : null;
    const ownerId = Object.hasOwn(patch, 'owner_user_id') ? asId(patch.owner_user_id) : undefined;
    const dueDate = Object.hasOwn(patch, 'due_date') ? nullableDate(patch.due_date) : undefined;
    if (ownerId && !one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
      WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, ownerId, activeProjectId())) throw appError('Wybrany użytkownik nie uczestniczy w projekcie');
    let updated = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const table = TABLES[item.entity_type];
        const row = one(`SELECT * FROM ${table} WHERE id=? AND project_id=?`, item.entity_id, activeProjectId());
        if (!row) continue;
        const before = baseSnapshot(item.entity_type, item.entity_id);
        if (ownerId !== undefined) {
          if (item.entity_type === 'task') {
            const checklist = all('SELECT owner_user_id FROM task_checklist WHERE task_id=?', item.entity_id);
            const assignees = saveTaskAssignees(item.entity_id, ownerId ? [ownerId] : [], checklist);
            const primary = assignees[0] || null;
            db.prepare("UPDATE tasks SET owner_user_id=?,owner=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(primary, userName(primary), item.entity_id, activeProjectId());
            if (ownerId) createNotification(ownerId, 'assignment', 'task', item.entity_id, `Przypisano Ci zadanie: ${row.title}`, `Zmiana zbiorcza wykonana przez ${currentUser.display_name}.`);
          } else if (item.entity_type === 'status') {
            throw appError('Przypisywanie odpowiedzialnych do punktów statusu jest wyłączone');
          } else if (item.entity_type === 'point') {
            db.prepare("UPDATE open_points SET owner_user_id=?,owner=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(ownerId || null, userName(ownerId), item.entity_id, activeProjectId());
            if (ownerId) createNotification(ownerId, 'assignment', 'point', item.entity_id, `Przypisano Ci otwarty punkt: ${row.title}`, `Zmiana zbiorcza wykonana przez ${currentUser.display_name}.`);
          }
        }
        if (priority) {
          const field = item.entity_type === 'status' ? 'criticality' : 'priority';
          db.prepare(`UPDATE ${table} SET ${field}=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?`).run(priority, item.entity_id, activeProjectId());
        }
        if (dueDate !== undefined && ['task', 'point', 'goal'].includes(item.entity_type)) {
          db.prepare(`UPDATE ${table} SET due_date=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?`).run(dueDate, item.entity_id, activeProjectId());
        }
        const after = baseSnapshot(item.entity_type, item.entity_id);
        if (JSON.stringify(before) !== JSON.stringify(after)) { writeAudit(item.entity_type, item.entity_id, 'update', currentUser, before, after); updated += 1; }
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { updated };
  }

  function handoverItemRows(handoverId) {
    const hierarchy = hierarchyData();
    return all('SELECT * FROM shift_handover_items WHERE handover_id=? ORDER BY sort_order,entity_type,entity_id', handoverId).map(link => {
      const table = TABLES[link.entity_type];
      const row = table ? one(`SELECT * FROM ${table} WHERE id=? AND project_id=?`, link.entity_id, activeProjectId()) : null;
      if (!row) return { ...link, missing: 1, title: 'Element niedostępny', scope_label: '' };
      const controllerItem = hierarchy.controllers.find(item => item.id === Number(row.controller_id));
      const group = hierarchy.groups.find(item => item.id === Number(row.controller_group_id));
      return { ...link, title: operationTitle(link.entity_type, row) || row.content || 'Element projektu', status: row.status || row.type || '', scope_label: group?.path_label || controllerItem?.display_name || 'Cały projekt' };
    });
  }

  function handoverRows(currentUser) {
    return all(`SELECT h.*,creator.display_name created_by_name,acceptor.display_name accepted_by_name
      FROM shift_handovers h LEFT JOIN users creator ON creator.id=h.created_by LEFT JOIN users acceptor ON acceptor.id=h.accepted_by
      WHERE h.project_id=? ORDER BY h.handover_date DESC,h.created_at DESC,h.id DESC`, activeProjectId())
      .map(row => ({ ...row, items: handoverItemRows(row.id), can_edit: row.created_by === currentUser.id || ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) }));
  }

  function saveHandover(id, input, currentUser) {
    const title = clean(input.title); const summary = clean(input.summary); const handoverDate = nullableDate(input.handover_date);
    const fromShift = clean(input.from_shift); const toShift = clean(input.to_shift);
    if (!title || !summary || !handoverDate || !fromShift || !toShift) throw appError('Data, zmiany, tytuł i podsumowanie są wymagane');
    const existing = id ? one('SELECT * FROM shift_handovers WHERE id=? AND project_id=?', id, activeProjectId()) : null;
    if (id && !existing) throw appError('Nie znaleziono przekazania zmiany', 404);
    const manager = ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role);
    if (existing && existing.created_by !== currentUser.id && !manager) throw appError('Nie możesz edytować tego przekazania', 403);
    const items = [...new Map((Array.isArray(input.items) ? input.items : []).map((item, index) => [`${clean(item.entity_type)}:${asId(item.entity_id)}`, { entity_type: clean(item.entity_type), entity_id: asId(item.entity_id), sort_order: index }])).values()]
      .filter(item => TABLES[item.entity_type] && item.entity_id);
    for (const item of items) if (!one(`SELECT 1 FROM ${TABLES[item.entity_type]} WHERE id=? AND project_id=?`, item.entity_id, activeProjectId())) throw appError('Wybrany element przekazania nie należy do projektu');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (existing) db.prepare(`UPDATE shift_handovers SET handover_date=?,from_shift=?,to_shift=?,title=?,summary=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`)
        .run(handoverDate, fromShift, toShift, title, summary, id, activeProjectId());
      else id = insertRecord('shift_handovers', { project_id: activeProjectId(), handover_date: handoverDate, from_shift: fromShift, to_shift: toShift, title, summary, status: 'open', created_by: currentUser.id });
      db.prepare('DELETE FROM shift_handover_items WHERE handover_id=?').run(id);
      const insert = db.prepare('INSERT INTO shift_handover_items(handover_id,entity_type,entity_id,sort_order) VALUES(?,?,?,?)');
      items.forEach(item => insert.run(id, item.entity_type, item.entity_id, item.sort_order));
      if (!existing) {
        const recipients = all('SELECT user_id FROM project_memberships WHERE project_id=? AND active=1 AND user_id!=?', activeProjectId(), currentUser.id);
        recipients.forEach(recipient => createNotification(recipient.user_id, 'handover', 'handover', id, `Nowe przekazanie zmiany: ${title}`, `${fromShift} → ${toShift} · ${handoverDate}`));
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return handoverRows(currentUser).find(row => row.id === Number(id));
  }

  function acceptHandover(id, currentUser) {
    const handover = one('SELECT * FROM shift_handovers WHERE id=? AND project_id=?', id, activeProjectId());
    if (!handover) throw appError('Nie znaleziono przekazania zmiany', 404);
    if (handover.status === 'accepted') return handoverRows(currentUser).find(row => row.id === Number(id));
    if (handover.created_by === currentUser.id && !['system_admin', 'project_admin'].includes(currentUser.role)) throw appError('Przekazanie powinien zaakceptować odbiorca kolejnej zmiany', 403);
    db.prepare("UPDATE shift_handovers SET status='accepted',accepted_by=?,accepted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?").run(currentUser.id, id, activeProjectId());
    if (handover.created_by && handover.created_by !== currentUser.id) createNotification(handover.created_by, 'handover', 'handover', id, `Przekazanie zaakceptowane: ${handover.title}`, `${currentUser.display_name} potwierdził odbiór zmiany.`);
    return handoverRows(currentUser).find(row => row.id === Number(id));
  }

  function deleteHandover(id, currentUser) {
    const handover = one('SELECT * FROM shift_handovers WHERE id=? AND project_id=?', id, activeProjectId());
    if (!handover) throw appError('Nie znaleziono przekazania zmiany', 404);
    if (handover.created_by !== currentUser.id && !['system_admin', 'project_admin', 'moderator'].includes(currentUser.role)) throw appError('Nie możesz usunąć tego przekazania', 403);
    db.prepare('DELETE FROM shift_handovers WHERE id=? AND project_id=?').run(id, activeProjectId());
  }

  function automationRuleRows() {
    return all(`SELECT ar.*,u.display_name created_by_name FROM automation_rules ar LEFT JOIN users u ON u.id=ar.created_by
      WHERE ar.project_id=? ORDER BY ar.active DESC,ar.name`, activeProjectId()).map(row => {
      const savedActions = parseJson(row.actions_json, []);
      return { ...row, entity_types: parseJson(row.entity_types_json, []), actions: savedActions.length ? savedActions : [row.action_type] };
    });
  }

  function saveAutomationRule(id, input, currentUser) {
    const name = clean(input.name);
    const trigger = ['overdue', 'due_soon', 'reminder_due', 'unassigned', 'blocked', 'in_progress'].includes(clean(input.trigger_type)) ? clean(input.trigger_type) : '';
    const allowedActions = ['notify_assignees', 'notify_managers', 'escalate_priority'];
    const actions = [...new Set((Array.isArray(input.actions) ? input.actions : [input.action_type]).map(clean).filter(action => allowedActions.includes(action)))];
    const action = actions[0] || '';
    const types = [...new Set((Array.isArray(input.entity_types) ? input.entity_types : []).map(clean).filter(type => ['status', 'task', 'point', 'goal'].includes(type)))];
    const targetPriority = PRIORITY_VALUE_SET.has(clean(input.target_priority)) ? clean(input.target_priority) : 'High';
    if (!name || !trigger || !action || !types.length) throw appError('Nazwa, warunek, moduły i działanie reguły są wymagane');
    if (trigger === 'reminder_due' && !types.includes('point')) throw appError('Reguła przypomnienia wymaga modułu Otwarte punkty');
    const values = [name, trigger, JSON.stringify(types), Math.max(0, Math.min(365, Number(input.days_offset || 0))), action, JSON.stringify(actions), targetPriority, Number(input.active ?? 1) ? 1 : 0];
    if (id) {
      const result = db.prepare(`UPDATE automation_rules SET name=?,trigger_type=?,entity_types_json=?,days_offset=?,action_type=?,actions_json=?,target_priority=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`).run(...values, id, activeProjectId());
      if (!result.changes) throw appError('Nie znaleziono reguły automatyzacji', 404);
    } else id = insertRecord('automation_rules', { project_id: activeProjectId(), name, trigger_type: trigger, entity_types_json: JSON.stringify(types), days_offset: values[3], action_type: action, actions_json: JSON.stringify(actions), target_priority: targetPriority, active: values[7], created_by: currentUser.id });
    return automationRuleRows().find(row => row.id === Number(id));
  }

  function deleteAutomationRule(id) {
    const result = db.prepare('DELETE FROM automation_rules WHERE id=? AND project_id=?').run(id, activeProjectId());
    if (!result.changes) throw appError('Nie znaleziono reguły automatyzacji', 404);
  }

  function runAutomationRules(currentUser = null, onlyRuleId = null) {
    const actor = currentUser || { id: null, display_name: 'Automatyzacja systemowa', role: 'system_admin' };
    const collections = operationCollections(actor);
    const todayValue = new Date().toISOString().slice(0, 10);
    const manualRunKey = onlyRuleId ? randomBytes(6).toString('hex') : '';
    let executed = 0;
    const rules = automationRuleRows().filter(item => onlyRuleId ? item.id === Number(onlyRuleId) : item.active);
    if (onlyRuleId && !rules.length) throw appError('Nie znaleziono reguły automatyzacji', 404);
    for (const rule of rules) {
      for (const type of rule.entity_types) for (const row of collections[type] || []) {
        const signal = triageSignals(type, row, rule.days_offset, rule.trigger_type === 'in_progress');
        if (!signal.includes(rule.trigger_type)) continue;
        const dateKey = rule.trigger_type === 'reminder_due' ? row.reminder_date : ['overdue', 'due_soon'].includes(rule.trigger_type) ? row.due_date : rule.trigger_type === 'in_progress' ? String(inProgressStartedAt(type, row)).slice(0, 10) : row.status || 'state';
        const title = `${rule.name}: ${operationTitle(type, row)}`;
        for (const action of rule.actions) {
          const hitKey = `${rule.trigger_type}:${dateKey || todayValue}:${action}${action === 'escalate_priority' ? `:${rule.target_priority}` : ''}${manualRunKey ? `:manual:${manualRunKey}` : ''}`;
          const hit = db.prepare('INSERT OR IGNORE INTO automation_rule_hits(rule_id,entity_type,entity_id,hit_key) VALUES(?,?,?,?)').run(rule.id, type, row.id, hitKey);
          if (!hit.changes) continue;
          if (action === 'notify_assignees') {
            const recipients = ownerIdsForEntity(type, row); if (!recipients.length && row.created_by) recipients.push(row.created_by);
            [...new Set(recipients)].forEach(userId => createNotification(userId, 'automation', type, row.id, title, `Reguła projektu wykryła: ${rule.trigger_type}.`));
          } else if (action === 'notify_managers') {
            const recipients = all(`SELECT user_id FROM project_memberships WHERE project_id=? AND active=1 AND role IN ('moderator','project_admin')`, activeProjectId());
            recipients.forEach(recipient => createNotification(recipient.user_id, 'automation', type, row.id, title, `Reguła projektu wykryła: ${rule.trigger_type}.`));
          } else if (action === 'escalate_priority') {
            const before = baseSnapshot(type, row.id); const table = TABLES[type]; const field = type === 'status' ? 'criticality' : 'priority';
            db.prepare(`UPDATE ${table} SET ${field}=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?`).run(rule.target_priority, row.id, activeProjectId());
            writeAudit(type, row.id, 'update', actor, before, baseSnapshot(type, row.id));
          }
          executed += 1;
        }
      }
      db.prepare('UPDATE automation_rules SET last_run_at=CURRENT_TIMESTAMP WHERE id=?').run(rule.id);
    }
    return { executed };
  }

  const repository = {
    close() { db.close(); },
    withProject(projectId, callback) { return projectStorage.run(asId(projectId), callback); },
    recordLink(type, id, user) {
      const table=Object.hasOwn(LINKED_RECORD_TABLES,type)?LINKED_RECORD_TABLES[type]:null;
      const projectUser=user?.id?this.me(user.id,activeProjectId()):null;
      if(!table || !projectUser?.current_project) throw appError('Element został usunięty lub nie masz dostępu do jego projektu',404);
      const link=one(`SELECT l.* FROM record_links l JOIN ${table} r ON r.id=l.entity_id AND r.project_id=l.project_id
        WHERE l.project_id=? AND l.entity_type=? AND l.entity_id=?`,activeProjectId(),type,asId(id));
      if(!link) throw appError('Element został usunięty lub jest niedostępny',404);
      if(type==='meeting' && !['system_admin','project_admin','moderator'].includes(projectUser.role)
        && !one('SELECT 1 FROM project_meetings WHERE id=? AND project_id=? AND published_at IS NOT NULL',asId(id),activeProjectId())) throw appError('Odprawa nie została udostępniona',404);
      return {...link,path:`/id=${link.public_id}`};
    },
    recordLinkTarget(publicId, user) {
      const missing=()=>appError('Element został usunięty lub nie masz dostępu do jego projektu',404);
      if(!user?.id || !/^[a-f0-9]{32}$/.test(String(publicId))) throw missing();
      const link=one('SELECT * FROM record_links WHERE public_id=?',publicId);
      if(!link) throw missing();
      // recordLink reloads account, membership and role; caller-supplied permissions are never authoritative.
      return this.withProject(link.project_id,()=>this.recordLink(link.entity_type,link.entity_id,user));
    },
    resolveRecordLink(publicId, user) {
      const descriptor=this.recordLinkTarget(publicId,user);
      const projectUser=this.me(user.id,descriptor.project_id);
      return this.withProject(descriptor.project_id,()=>{
        const link=descriptor,id=link.entity_id;
        let record;
        switch(link.entity_type){
          case 'status': record=this.statusRecord(id,projectUser);break;
          case 'task': record=taskRows('all',projectUser,id)[0];break;
          case 'point': record=pointRows('all',projectUser,id)[0];break;
          case 'note': record=noteRows('all',null,null,projectUser,id)[0];break;
          case 'goal': record=goalRows('all',projectUser,id)[0];break;
          case 'meeting': record=['system_admin','project_admin','moderator'].includes(projectUser.role)
            ? projectMeetingRows(projectUser,[id])[0] : meetingSummaryRows(projectUser,id)[0];break;
        }
        if(!record) throw appError('Element został usunięty lub nie masz dostępu do jego projektu',404);
        return {...descriptor,record};
      });
    },
    activeProjectIds() { return all('SELECT id FROM projects WHERE active=1 ORDER BY sort_order,id').map(row => row.id); },
    authenticate(username) { return one('SELECT * FROM users WHERE username=? COLLATE NOCASE AND active=1', clean(username)); },
    securityAccount(userId) {
      return one(`SELECT id,username,display_name,password_hash,system_role,mfa_secret_cipher,mfa_pending_secret_cipher,mfa_enabled,mfa_recovery_codes_json
        FROM users WHERE id=? AND active=1`, asId(userId));
    },
    beginMfaSetup(userId, secretCipher) {
      const result = db.prepare('UPDATE users SET mfa_pending_secret_cipher=? WHERE id=? AND active=1').run(clean(secretCipher), asId(userId));
      if (!result.changes) throw appError('Nie znaleziono użytkownika', 404);
      return { pending: true };
    },
    enableMfa(userId, recoveryCodeHashes) {
      const account = one('SELECT mfa_pending_secret_cipher FROM users WHERE id=? AND active=1', asId(userId));
      if (!account?.mfa_pending_secret_cipher) throw appError('Najpierw rozpocznij konfigurację MFA');
      db.prepare("UPDATE users SET mfa_secret_cipher=mfa_pending_secret_cipher,mfa_pending_secret_cipher='',mfa_enabled=1,mfa_recovery_codes_json=? WHERE id=?").run(JSON.stringify(recoveryCodeHashes || []), asId(userId));
      return { enabled: true };
    },
    disableMfa(userId) {
      const result = db.prepare("UPDATE users SET mfa_secret_cipher='',mfa_pending_secret_cipher='',mfa_enabled=0,mfa_recovery_codes_json='[]' WHERE id=? AND active=1").run(asId(userId));
      if (!result.changes) throw appError('Nie znaleziono użytkownika', 404);
      return { enabled: false };
    },
    consumeMfaRecoveryCode(userId, codeHash) {
      const account = one('SELECT mfa_recovery_codes_json FROM users WHERE id=? AND active=1 AND mfa_enabled=1', asId(userId));
      if (!account) return false;
      const parsed = parseJson(account.mfa_recovery_codes_json, []);
      const hashes = Array.isArray(parsed) ? parsed : [];
      const index = hashes.indexOf(clean(codeHash));
      if (index < 0) return false;
      hashes.splice(index, 1);
      db.prepare('UPDATE users SET mfa_recovery_codes_json=? WHERE id=?').run(JSON.stringify(hashes), asId(userId));
      return true;
    },
    logSecurityEvent(input = {}) {
      const outcome = ['success', 'failure', 'blocked', 'info'].includes(clean(input.outcome)) ? clean(input.outcome) : 'info';
      const details = input.details && typeof input.details === 'object' ? input.details : {};
      const result = db.prepare(`INSERT INTO security_events(user_id,username,event_type,outcome,ip_address,user_agent,details_json)
        VALUES(?,?,?,?,?,?,?)`).run(asId(input.user_id), clean(input.username).slice(0, 100), clean(input.event_type).slice(0, 80) || 'unknown', outcome,
        clean(input.ip_address).slice(0, 128), clean(input.user_agent).slice(0, 300), JSON.stringify(details).slice(0, 5000));
      if (Number(result.lastInsertRowid) % 100 === 0) db.prepare("DELETE FROM security_events WHERE created_at<datetime('now','-180 days')").run();
      return Number(result.lastInsertRowid);
    },
    securityEvents(userId = null, limit = 100) {
      const safeLimit = Math.max(10, Math.min(500, Number(limit) || 100));
      const rows = userId
        ? all('SELECT * FROM security_events WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT ?', asId(userId), safeLimit)
        : all('SELECT * FROM security_events ORDER BY created_at DESC,id DESC LIMIT ?', safeLimit);
      return rows.map(row => ({ ...row, details: parseJson(row.details_json, {}), details_json: undefined }));
    },
    availableProjects(userId) {
      const account = one('SELECT system_role FROM users WHERE id=? AND active=1', userId);
      if (!account) return [];
      const projects = account.system_role === 'system_admin' ? all(`SELECT p.*,COALESCE(pm.role,'project_admin') project_role,1 project_active,1 can_manage_external_dependencies
        FROM projects p LEFT JOIN project_memberships pm ON pm.project_id=p.id AND pm.user_id=?
        WHERE p.active=1 ORDER BY p.sort_order,p.name`, userId) : all(`SELECT p.*,pm.role project_role,pm.active project_active,pm.can_manage_external_dependencies FROM projects p
        JOIN project_memberships pm ON pm.project_id=p.id AND pm.user_id=?
        WHERE p.active=1 AND pm.active=1 ORDER BY p.sort_order,p.name`, userId);
      const unread = new Map(all(`SELECT a.project_id,COUNT(*) count FROM announcements a
        WHERE a.decision_status!='draft' AND COALESCE(a.created_by,0)!=?
          AND NOT EXISTS(SELECT 1 FROM announcement_reads r WHERE r.announcement_id=a.id AND r.user_id=?)
          AND NOT EXISTS(SELECT 1 FROM project_meetings m WHERE m.published_announcement_id=a.id)
          AND (EXISTS(SELECT 1 FROM announcement_users recipient WHERE recipient.announcement_id=a.id AND recipient.user_id=?)
            OR (instr(lower(a.importance),'krytycz')>0
              AND NOT EXISTS(SELECT 1 FROM announcement_users recipient WHERE recipient.announcement_id=a.id)
              AND EXISTS(SELECT 1 FROM project_memberships pm WHERE pm.project_id=a.project_id AND pm.user_id=? AND pm.active=1)))
        GROUP BY a.project_id`,userId,userId,userId,userId).map(row=>[row.project_id,Number(row.count)]));
      return projects.map(project => ({ ...project, unread_information_count: unread.get(project.id) || 0 }));
    },
    me(id, selectedProjectId = undefined) {
      const account = one('SELECT id,username,display_name,system_role,theme,status_focus FROM users WHERE id=? AND active=1', id);
      if (!account) return null;
      const projects = this.availableProjects(id);
      const requestedProjectId = selectedProjectId === undefined ? activeProjectId() : asId(selectedProjectId);
      const selected = projects.find(project => project.id === requestedProjectId) || null;
      return {
        ...account,
        role: account.system_role === 'system_admin' ? 'system_admin' : selected?.project_role || null,
        current_project: selected,
        projects
      };
    },
    setPreference(userId, input) {
      const allowedThemes = ['industrial-pro', 'modern-light', 'dark-professional', 'siemens-inspired', 'rockwell-inspired', 'green-automation', 'amber-industrial', 'tech-purple', 'steel-blue', 'minimal-pro'];
      const theme = allowedThemes.includes(clean(input.theme)) ? clean(input.theme) : 'industrial-pro';
      if (Object.hasOwn(input, 'status_focus') && typeof input.status_focus !== 'boolean') throw appError('Nieprawidłowy tryb skupienia', 400);
      if (Object.hasOwn(input, 'theme')) db.prepare('UPDATE users SET theme=? WHERE id=?').run(theme, userId);
      if (Object.hasOwn(input, 'status_focus')) db.prepare('UPDATE users SET status_focus=? WHERE id=?').run(Number(input.status_focus), userId);
      return one('SELECT theme,status_focus FROM users WHERE id=?', userId);
    },
    changeOwnPassword(userId, input) {
      const user = one('SELECT password_hash FROM users WHERE id=? AND active=1', asId(userId));
      if (!user || !verifyPassword(String(input.current_password || ''), user.password_hash)) throw appError('Bieżące hasło jest nieprawidłowe', 403);
      const password = String(input.new_password || '');
      if (!validPassword(password)) throw appError('Nowe hasło musi mieć od 8 do 256 znaków');
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), asId(userId));
      return { changed: true };
    },
    resetUserPassword(userId, input) {
      const password = String(input.new_password || '');
      if (!validPassword(password)) throw appError('Nowe hasło musi mieć od 8 do 256 znaków');
      const result = db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hashPassword(password), asId(userId));
      if (!result.changes) throw appError('Nie znaleziono użytkownika', 404);
      return { changed: true, user_id: Number(userId) };
    },

    projects() { return all('SELECT * FROM projects ORDER BY sort_order,name'); },
    saveProject(id, input) {
      const existing = id ? one('SELECT * FROM projects WHERE id=?', asId(id)) : null;
      if (id && !existing) throw appError('Nie znaleziono projektu', 404);
      const automaticColor = nextProjectColor(all('SELECT planner_color FROM projects WHERE id!=? ORDER BY sort_order,id', asId(id) || 0).map(project => project.planner_color), asId(id) || one('SELECT COALESCE(MAX(id),0)+1 value FROM projects').value);
      const shortCode = clean(input.planner_short_code || existing?.planner_short_code || input.code).slice(0, 6);
      const values = {
        code: clean(input.code), name: clean(input.name), description: clean(input.description),
        planner_color: normalizeProjectColor(input.planner_color, existing?.planner_color || automaticColor),
        planner_short_code: shortCode,
        active: Number(input.active ?? 1) ? 1 : 0
      };
      if (!values.code || !values.name) throw appError('Kod i nazwa projektu są wymagane');
      if (!shortCode || clean(input.planner_short_code || existing?.planner_short_code || input.code).length > 6) throw appError('Skrót Plannera musi zawierać od 1 do 6 znaków');
      if (one('SELECT 1 FROM projects WHERE planner_short_code=? COLLATE NOCASE AND id!=?', shortCode, asId(id) || 0)) throw appError('Ten skrót Plannera jest już używany przez inny projekt');
      if (one('SELECT 1 FROM projects WHERE planner_color=? AND id!=?', values.planner_color, asId(id) || 0)) throw appError('Ten kolor jest już przypisany do innego projektu. Wybierz inny kolor.');
      if (id) {
        db.prepare('UPDATE projects SET code=?,name=?,description=?,planner_color=?,planner_short_code=?,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(values.code, values.name, values.description, values.planner_color, values.planner_short_code, values.active, id);
        return one('SELECT * FROM projects WHERE id=?', id);
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM projects').value;
      db.exec('BEGIN IMMEDIATE');
      try {
        const projectId = insertRecord('projects', { ...values, sort_order: nextOrder });
        seedConfiguration(db, projectId);
        ensureStatusWorkflowStates(db, projectId);
        ensureStatusStateSets(db, projectId);
        db.prepare("INSERT INTO status_boards(project_id,name) VALUES(?,'Status projektu')").run(projectId);
        const statusGroupId = Number(db.prepare("INSERT INTO status_groups(project_id,name,sort_order) VALUES(?,'Ogólne',0)").run(projectId).lastInsertRowid);
        db.prepare("INSERT INTO status_columns(status_group_id,name,field_type,include_in_progress,sort_order) VALUES(?,'Status','status',1,0)").run(statusGroupId);
        syncProjectMemberships(db);
        db.exec('COMMIT');
        return one('SELECT * FROM projects WHERE id=?', projectId);
      } catch (error) {
        db.exec('ROLLBACK');
        throw appError(`Nie udało się utworzyć projektu: ${error.message}`);
      }
    },
    deleteProject(id, input) {
      const project = one('SELECT * FROM projects WHERE id=?', asId(id));
      if (!project) throw appError('Nie znaleziono projektu', 404);
      if (one('SELECT COUNT(*) count FROM projects').count <= 1) throw appError('Nie można usunąć ostatniego projektu w systemie');
      if (clean(input?.project_code) !== project.code || clean(input?.confirmation) !== `USUŃ ${project.code}`) throw appError('Kod projektu lub fraza potwierdzająca są nieprawidłowe');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM projects WHERE id=?').run(project.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw appError(`Nie udało się usunąć projektu: ${error.message}`);
      }
      return { deleted: true, id: project.id, code: project.code };
    },

    users() {
      return all(`SELECT u.id,u.username,u.display_name,u.system_role,u.theme,u.active,u.sort_order,u.created_at,
        pm.role project_role,COALESCE(pm.role,'user') role,COALESCE(pm.active,0) project_active,
        COALESCE(pm.planner_enabled,0) planner_enabled,COALESCE(pm.assignable,0) assignable,COALESCE(pm.can_manage_external_dependencies,0) can_manage_external_dependencies
        FROM users u LEFT JOIN project_memberships pm ON pm.user_id=u.id AND pm.project_id=?
        ORDER BY u.sort_order,u.display_name`, activeProjectId());
    },
    projectUsers({ includeAccountDetails = false } = {}) {
      if (!includeAccountDetails) return all(`SELECT u.id,u.display_name,1 active,1 project_active,pm.assignable
        FROM project_memberships pm JOIN users u ON u.id=pm.user_id
        WHERE pm.project_id=? AND pm.active=1 AND u.active=1
        ORDER BY u.sort_order,u.display_name`, activeProjectId());
      return all(`SELECT u.id,u.username,u.display_name,u.system_role,1 active,
        pm.role project_role,pm.role role,1 project_active,pm.planner_enabled,pm.assignable,pm.can_manage_external_dependencies
        FROM project_memberships pm JOIN users u ON u.id=pm.user_id
        WHERE pm.project_id=? AND pm.active=1 AND u.active=1
        ORDER BY u.sort_order,u.display_name`, activeProjectId());
    },
    saveProjectUsers(input) {
      const changes = Array.isArray(input?.changes) ? input.changes : [];
      if (!changes.length) return { updated: 0, removed_assignments: 0, users: this.users() };
      if (changes.length > 500) throw appError('Jednorazowo można zmienić maksymalnie 500 użytkowników');
      const seen = new Set(); let removedAssignments = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const change of changes) {
          const userId = asId(change.user_id);
          if (!userId || seen.has(userId)) throw appError('Lista zmian użytkowników zawiera nieprawidłowe lub powtórzone konto');
          seen.add(userId);
          const account = one('SELECT id,system_role,active FROM users WHERE id=?', userId);
          if (!account) throw appError('Nie znaleziono użytkownika', 404);
          const current = one('SELECT * FROM project_memberships WHERE project_id=? AND user_id=?', activeProjectId(), userId) || {};
          const systemAdmin = account.system_role === 'system_admin';
          const projectRole = systemAdmin ? 'project_admin' : ['project_admin', 'moderator', 'user'].includes(clean(change.project_role)) ? clean(change.project_role) : 'user';
          const projectActive = systemAdmin ? 1 : Number(change.project_active) ? 1 : 0;
          const plannerEnabled = projectActive && Number(change.planner_enabled) ? 1 : 0;
          const assignable = projectActive && Number(change.assignable) ? 1 : 0;
          const dependencyAccess = systemAdmin ? 1 : projectActive && Number(change.can_manage_external_dependencies) ? 1 : 0;
          db.prepare(`INSERT INTO project_memberships(project_id,user_id,role,active,planner_enabled,assignable,can_manage_external_dependencies) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role,active=excluded.active,planner_enabled=excluded.planner_enabled,assignable=excluded.assignable,can_manage_external_dependencies=excluded.can_manage_external_dependencies`).run(
            activeProjectId(), userId, projectRole, projectActive, plannerEnabled, assignable, dependencyAccess
          );
          if ((!projectActive && Number(current.active)) || (!plannerEnabled && Number(current.planner_enabled))) removedAssignments += clearPlannerProjectAssignments(userId);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { updated: changes.length, removed_assignments: removedAssignments, users: this.users() };
    },
    saveUser(id, input) {
      if (id) {
        if (Object.hasOwn(input, 'username') && (!clean(input.username) || clean(input.username).length > 100)) throw appError('Login musi mieć od 1 do 100 znaków');
        if (Object.hasOwn(input, 'display_name') && (!clean(input.display_name) || clean(input.display_name).length > 150)) throw appError('Nazwa użytkownika musi mieć od 1 do 150 znaków');
        if (clean(input.password) && !validPassword(String(input.password))) throw appError('Hasło musi mieć od 8 do 256 znaków');
        const fields = ['username', 'display_name', 'system_role', 'active', 'sort_order'].filter(field => Object.hasOwn(input, field));
        const values = { ...input };
        if (Object.hasOwn(values, 'username')) values.username = clean(values.username);
        if (Object.hasOwn(values, 'display_name')) values.display_name = clean(values.display_name);
        if (Object.hasOwn(values, 'active')) values.active = Number(values.active) ? 1 : 0;
        if (Object.hasOwn(values, 'sort_order')) values.sort_order = Math.max(0, Math.floor(Number(values.sort_order) || 0));
        if (Object.hasOwn(values, 'system_role')) values.system_role = clean(values.system_role) === 'system_admin' ? 'system_admin' : 'user';
        if (Object.hasOwn(values, 'system_role')) values.role = values.system_role === 'system_admin' ? 'admin' : 'user';
        if (Object.hasOwn(values, 'system_role')) fields.push('role');
        if (clean(input.password)) { values.password_hash = hashPassword(input.password); fields.push('password_hash'); }
        if (fields.length) db.prepare(`UPDATE users SET ${fields.map(field => `${field}=?`).join(',')} WHERE id=?`).run(...fields.map(field => values[field]), id);
        if (['project_role', 'project_active', 'role', 'planner_enabled', 'assignable', 'can_manage_external_dependencies'].some(field => Object.hasOwn(input, field))) {
          const current = one('SELECT * FROM project_memberships WHERE project_id=? AND user_id=?', activeProjectId(), id) || {};
          const projectRole = ['project_admin', 'moderator', 'user'].includes(clean(input.project_role || input.role)) ? clean(input.project_role || input.role) : current.role || 'user';
          const projectActive = Number(input.project_active ?? current.active ?? 1) ? 1 : 0;
          const plannerEnabled = Number(input.planner_enabled ?? current.planner_enabled ?? 1) ? 1 : 0;
          db.prepare(`INSERT INTO project_memberships(project_id,user_id,role,active,planner_enabled,assignable,can_manage_external_dependencies) VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role,active=excluded.active,planner_enabled=excluded.planner_enabled,assignable=excluded.assignable,can_manage_external_dependencies=excluded.can_manage_external_dependencies`).run(
            activeProjectId(), id, projectRole, projectActive,
            plannerEnabled, Number(input.assignable ?? current.assignable ?? 1) ? 1 : 0,
            Number(input.can_manage_external_dependencies ?? current.can_manage_external_dependencies ?? 0) ? 1 : 0
          );
          if (!projectActive || !plannerEnabled) clearPlannerProjectAssignments(id);
        }
        return this.users().find(user => user.id === id);
      }
      if (!clean(input.username) || !clean(input.display_name) || !clean(input.password)) throw appError('Login, imię i hasło są wymagane');
      if (clean(input.username).length > 100 || clean(input.display_name).length > 150) throw appError('Login lub nazwa użytkownika są zbyt długie');
      if (!validPassword(String(input.password))) throw appError('Hasło musi mieć od 8 do 256 znaków');
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM users').value;
      const systemRole = clean(input.system_role) === 'system_admin' ? 'system_admin' : 'user';
      const userId = insertRecord('users', { username: clean(input.username), display_name: clean(input.display_name), password_hash: hashPassword(input.password), role: systemRole === 'system_admin' ? 'admin' : 'user', system_role: systemRole, active: 1, sort_order: nextOrder });
      const insertMembership = db.prepare('INSERT INTO project_memberships(project_id,user_id,role,active,planner_enabled,assignable,can_manage_external_dependencies) VALUES(?,?,?,?,?,?,?)');
      for (const project of all('SELECT id FROM projects WHERE active=1 ORDER BY id')) {
        const current = Number(project.id) === Number(activeProjectId());
        insertMembership.run(project.id, userId,
          systemRole === 'system_admin' ? 'project_admin' : current ? clean(input.project_role || input.role) || 'user' : 'user',
          systemRole === 'system_admin' ? 1 : current ? (Number(input.project_active ?? 1) ? 1 : 0) : 0,
          systemRole === 'system_admin' ? 0 : current ? (Number(input.planner_enabled ?? 1) ? 1 : 0) : 0,
          systemRole === 'system_admin' ? 0 : current ? (Number(input.assignable ?? 1) ? 1 : 0) : 0,
          systemRole === 'system_admin' ? 1 : current ? (Number(input.can_manage_external_dependencies ?? 0) ? 1 : 0) : 0);
      }
      return this.users().find(user => user.id === userId);
    },
    deleteUser(id) { db.prepare('DELETE FROM users WHERE id=?').run(id); },
    setPlannerEnabled(userId, input) {
      const enabled = Number(input.planner_enabled) ? 1 : 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = db.prepare('UPDATE project_memberships SET planner_enabled=? WHERE project_id=? AND user_id=? AND active=1').run(enabled, activeProjectId(), asId(userId));
        if (!result.changes) throw appError('Użytkownik nie ma aktywnego dostępu do projektu', 404);
        const removedAssignments = enabled ? 0 : clearPlannerProjectAssignments(userId);
        db.exec('COMMIT');
        return { user_id: Number(userId), planner_enabled: enabled, removed_assignments: removedAssignments };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },

    controllerGroups() { return hierarchyData().groups; },
    controllers() { return hierarchyData().controllers; },
    saveControllerGroup(id, input) {
      const name = clean(input.name);
      if (!name) throw appError('Nazwa grupy sterowników jest wymagana');
      const parentId = asId(input.parent_id);
      if (parentId && !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=?', parentId, activeProjectId())) throw appError('Nieprawidłowa grupa nadrzędna');
      const parent = parentId ? one('SELECT * FROM controller_groups WHERE id=? AND project_id=?', parentId, activeProjectId()) : null;
      if (parent?.parent_id) throw appError('Hierarchia ma maksymalnie poziomy: projekt → obszar → podobszar');
      if (id) {
        if (parentId === Number(id)) throw appError('Grupa nie może być własnym rodzicem');
        if (parentId && one('SELECT 1 FROM controller_groups WHERE parent_id=? LIMIT 1', id)) throw appError('Obszar zawierający podobszary nie może zostać przeniesiony na poziom podobszaru');
        if (parentId && one(`WITH RECURSIVE descendants(id) AS (
          SELECT id FROM controller_groups WHERE parent_id=? AND project_id=?
          UNION ALL SELECT cg.id FROM controller_groups cg JOIN descendants d ON cg.parent_id=d.id
        ) SELECT 1 FROM descendants WHERE id=?`, id, activeProjectId(), parentId)) throw appError('Nie można przenieść grupy pod jej własną podgrupę');
        const result = db.prepare('UPDATE controller_groups SET name=?,description=?,parent_id=? WHERE id=? AND project_id=?').run(name, clean(input.description), parentId, id, activeProjectId());
        if (!result.changes) throw appError('Nie znaleziono grupy sterowników', 404);
        refreshControllerCodes();
        return one('SELECT * FROM controller_groups WHERE id=? AND project_id=?', id, activeProjectId());
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM controller_groups WHERE project_id=? AND parent_id IS ?', activeProjectId(), parentId).value;
      const groupId = insertRecord('controller_groups', { project_id: activeProjectId(), parent_id: parentId, name, description: clean(input.description), sort_order: nextOrder, active: 1 });
      return one('SELECT * FROM controller_groups WHERE id=?', groupId);
    },
    deleteControllerGroup(id) { db.prepare('DELETE FROM controller_groups WHERE id=? AND project_id=?').run(id, activeProjectId()); refreshControllerCodes(); },
    saveController(id, input) {
      const leafCode = clean(input.leaf_code || input.code);
      if (!leafCode) throw appError('Nazwa lub kod sterownika jest wymagany');
      const groupId = asId(input.group_id);
      if (groupId && !one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=?', groupId, activeProjectId())) throw appError('Nieprawidłowy obszar sterownika');
      const duplicate = one(`SELECT id FROM controllers WHERE project_id=? AND COALESCE(group_id,0)=COALESCE(?,0)
        AND leaf_code=? COLLATE NOCASE AND id!=COALESCE(?,0)`, activeProjectId(), groupId, leafCode, asId(id));
      if (duplicate) throw appError('W tej samej gałęzi hierarchii istnieje już sterownik o tej nazwie');
      if (id) {
        const result = db.prepare('UPDATE controllers SET leaf_code=?,area=?,description=?,group_id=? WHERE id=? AND project_id=?').run(leafCode, clean(input.area), clean(input.description), groupId, id, activeProjectId());
        if (!result.changes) throw appError('Nie znaleziono sterownika', 404);
        refreshControllerCodes();
        return hierarchyData().controllers.find(item => item.id === Number(id));
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM controllers WHERE project_id=?', activeProjectId()).value;
      const controllerId = insertRecord('controllers', { project_id: activeProjectId(), group_id: groupId, code: `__NEW_${Date.now()}_${nextOrder}`, leaf_code: leafCode, area: clean(input.area) || 'Body Shop', description: clean(input.description), sort_order: nextOrder });
      refreshControllerCodes();
      return hierarchyData().controllers.find(item => item.id === controllerId);
    },
    deleteController(id) { db.prepare('DELETE FROM controllers WHERE id=? AND project_id=?').run(id, activeProjectId()); },

    saveFunctionGroup(id, input, currentUser) {
      const targetController = controller(input.controller);
      const name = clean(input.name);
      if (!name) throw appError('Nazwa grupy funkcyjnej jest wymagana');
      const duplicate = one('SELECT id FROM function_groups WHERE controller_id=? AND name=? COLLATE NOCASE AND id!=?', targetController.id, name, asId(id) || 0);
      if (duplicate) throw appError('Taka grupa funkcyjna już istnieje dla tego sterownika');
      if (!id) {
        const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_groups WHERE controller_id=?', targetController.id).value;
        const groupId = insertRecord('function_groups', { project_id: activeProjectId(), controller_id: targetController.id, name, sort_order: nextOrder, active: 1 });
        return functionGroup(groupId);
      }

      const previous = functionGroup(id);
      const linkedStatuses = all('SELECT id FROM status_items WHERE function_group_id=? ORDER BY id', previous.id);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE function_groups SET controller_id=?,name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(targetController.id, name, previous.id);
        for (const status of linkedStatuses) {
          const before = baseSnapshot('status', status.id);
          db.prepare('UPDATE status_items SET controller_id=?,station=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(targetController.id, name, status.id);
          writeAudit('status', status.id, 'update', currentUser, before, baseSnapshot('status', status.id));
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return functionGroup(previous.id);
    },
    bulkFunctionGroups(input) {
      const targetController = controller(input.controller);
      const rawNames = Array.isArray(input.names) ? input.names : String(input.names || '').split(/\r?\n/);
      const names = [...new Set(rawNames.map(clean).filter(Boolean))].slice(0, 500);
      if (!names.length) throw appError('Wklej co najmniej jedną nazwę grupy');
      const insert = db.prepare('INSERT OR IGNORE INTO function_groups(project_id,controller_id,name,sort_order) VALUES(?,?,?,?)');
      db.exec('BEGIN IMMEDIATE');
      try {
        let nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_groups WHERE controller_id=?', targetController.id).value;
        for (const name of names) {
          const result = insert.run(activeProjectId(), targetController.id, name, nextOrder);
          if (result.changes) nextOrder += 1;
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return all(`SELECT fg.*,c.code controller FROM function_groups fg JOIN controllers c ON c.id=fg.controller_id
        WHERE fg.controller_id=? ORDER BY fg.sort_order,fg.name`, targetController.id);
    },
    saveFunctionGroupElement(groupId, id, input) {
      const group = functionGroup(groupId);
      const name = clean(input.name);
      if (!name) throw appError('Nazwa elementu grupy jest wymagana');
      if (id) {
        db.prepare('UPDATE function_group_elements SET name=?,description=? WHERE id=? AND function_group_id=?').run(name, clean(input.description), id, group.id);
        return one('SELECT * FROM function_group_elements WHERE id=?', id);
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_group_elements WHERE function_group_id=?', group.id).value;
      const elementId = insertRecord('function_group_elements', { function_group_id: group.id, name, description: clean(input.description), sort_order: nextOrder, active: 1 });
      return one('SELECT * FROM function_group_elements WHERE id=?', elementId);
    },
    bulkFunctionGroupElements(groupId, input) {
      const group = functionGroup(groupId);
      const names = [...new Set(String(input.names || '').split(/\r?\n/).map(clean).filter(Boolean))].slice(0, 500);
      if (!names.length) throw appError('Wklej co najmniej jeden element');
      const insert = db.prepare('INSERT OR IGNORE INTO function_group_elements(function_group_id,name,sort_order) VALUES(?,?,?)');
      let nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_group_elements WHERE function_group_id=?', group.id).value;
      for (const name of names) if (insert.run(group.id, name, nextOrder).changes) nextOrder += 1;
      return all('SELECT * FROM function_group_elements WHERE function_group_id=? AND active=1 ORDER BY sort_order,name', group.id);
    },
    deleteFunctionGroupElement(groupId, id) {
      const group = functionGroup(groupId);
      db.prepare('UPDATE status_items SET function_group_element_id=NULL WHERE project_id=? AND function_group_id=? AND function_group_element_id=?').run(activeProjectId(), group.id, id);
      db.prepare('UPDATE tasks SET function_group_element_id=NULL WHERE project_id=? AND function_group_id=? AND function_group_element_id=?').run(activeProjectId(), group.id, id);
      db.prepare('UPDATE function_group_checks SET element_id=NULL WHERE function_group_id=? AND element_id=?').run(group.id, id);
      db.prepare('DELETE FROM function_group_elements WHERE id=? AND function_group_id=?').run(id, group.id);
    },
    saveFunctionGroupSubcategory(groupId, id, input) {
      const group = functionGroup(groupId);
      const name = clean(input.name);
      if (!name) throw appError('Nazwa podkategorii grupy jest wymagana');
      if (id) {
        const result = db.prepare('UPDATE function_group_subcategories SET name=?,description=? WHERE id=? AND function_group_id=?').run(name, clean(input.description), id, group.id);
        if (!result.changes) throw appError('Nie znaleziono podkategorii grupy', 404);
        return one('SELECT * FROM function_group_subcategories WHERE id=?', id);
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_group_subcategories WHERE function_group_id=?', group.id).value;
      const subcategoryId = insertRecord('function_group_subcategories', { function_group_id: group.id, name, description: clean(input.description), sort_order: nextOrder, active: 1 });
      return one('SELECT * FROM function_group_subcategories WHERE id=?', subcategoryId);
    },
    bulkFunctionGroupSubcategories(groupId, input) {
      const group = functionGroup(groupId);
      const names = [...new Set(String(input.names || '').split(/\r?\n/).map(clean).filter(Boolean))].slice(0, 500);
      if (!names.length) throw appError('Wklej co najmniej jedną podkategorię');
      const insert = db.prepare('INSERT OR IGNORE INTO function_group_subcategories(function_group_id,name,sort_order) VALUES(?,?,?)');
      let nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM function_group_subcategories WHERE function_group_id=?', group.id).value;
      for (const name of names) if (insert.run(group.id, name, nextOrder).changes) nextOrder += 1;
      return all('SELECT * FROM function_group_subcategories WHERE function_group_id=? AND active=1 ORDER BY sort_order,name', group.id);
    },
    deleteFunctionGroupSubcategory(groupId, id) {
      const group = functionGroup(groupId);
      db.prepare('UPDATE status_items SET function_group_subcategory_id=NULL WHERE project_id=? AND function_group_id=? AND function_group_subcategory_id=?').run(activeProjectId(), group.id, id);
      db.prepare('UPDATE function_group_checks SET group_subcategory_id=NULL WHERE function_group_id=? AND group_subcategory_id=?').run(group.id, id);
      db.prepare('DELETE FROM function_group_subcategories WHERE id=? AND function_group_id=?').run(id, group.id);
    },
    deleteFunctionGroup(id, currentUser) {
      const group = functionGroup(id);
      const statuses = all('SELECT id FROM status_items WHERE function_group_id=? ORDER BY id', group.id);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const status of statuses) removeWithAudit('status', status.id, currentUser);
        db.prepare('DELETE FROM function_groups WHERE id=?').run(group.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    saveFunctionGroupChecks(groupId, input, currentUser) {
      const group = functionGroup(groupId);
      const points = Array.isArray(input.points) ? input.points : [];
      const normalized = points.map((point, index) => {
        const title = clean(point.title);
        const category = clean(point.category);
        if (!title || !category) throw appError(`Punkt ${index + 1}: nazwa i kategoria są wymagane`);
        const categoryRow = one('SELECT id FROM categories WHERE project_id=? AND name=? COLLATE NOCASE AND active=1', activeProjectId(), category);
        if (!categoryRow) throw appError(`Punkt ${index + 1}: nieznana kategoria`);
        const subcategoryIds = [...new Set((Array.isArray(point.subcategory_ids) ? point.subcategory_ids : []).map(asId).filter(Boolean))];
        for (const subcategoryId of subcategoryIds) {
          if (!one('SELECT 1 FROM subcategories WHERE id=? AND category_id=? AND active=1', subcategoryId, categoryRow.id)) {
            throw appError(`Punkt ${index + 1}: podkategoria nie należy do wybranej kategorii`);
          }
        }
        const elementId = asId(point.element_id);
        if (elementId && !one('SELECT 1 FROM function_group_elements WHERE id=? AND function_group_id=?', elementId, group.id)) throw appError(`Punkt ${index + 1}: element nie należy do grupy`);
        const groupSubcategoryId = asId(point.group_subcategory_id);
        if (groupSubcategoryId && !one('SELECT 1 FROM function_group_subcategories WHERE id=? AND function_group_id=? AND active=1', groupSubcategoryId, group.id)) throw appError(`Punkt ${index + 1}: podkategoria grupy nie należy do wybranej grupy`);
        return { id: asId(point.id), element_id: elementId, group_subcategory_id: groupSubcategoryId, title, category, criticality: clean(point.criticality) || 'Medium', subcategoryIds, sort_order: index };
      });

      const currentChecks = all('SELECT * FROM function_group_checks WHERE function_group_id=?', group.id);
      const currentById = new Map(currentChecks.map(check => [check.id, check]));
      for (const point of normalized) if (point.id && !currentById.has(point.id)) throw appError('Punkt nie należy do tej grupy funkcyjnej');

      db.exec('BEGIN IMMEDIATE');
      try {
        const keptIds = new Set();
        const requestedIds = new Set(normalized.map(point => point.id).filter(Boolean));
        for (const check of currentChecks) {
          if (requestedIds.has(check.id)) {
            db.prepare('UPDATE function_group_checks SET title=? WHERE id=?').run(`__fg_tmp_${check.id}_${Date.now()}`, check.id);
          } else {
            for (const status of all('SELECT id FROM status_items WHERE function_group_check_id=?', check.id)) removeWithAudit('status', status.id, currentUser);
            db.prepare('DELETE FROM function_group_checks WHERE id=?').run(check.id);
          }
        }
        const linkSubcategory = db.prepare('INSERT INTO function_group_check_subcategories(check_id,subcategory_id) VALUES(?,?)');
        for (const point of normalized) {
          let checkId = point.id;
          if (checkId) {
            db.prepare(`UPDATE function_group_checks SET element_id=?,group_subcategory_id=?,title=?,category=?,criticality=?,sort_order=?,active=1,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
              .run(point.element_id, point.group_subcategory_id, point.title, point.category, point.criticality, point.sort_order, checkId);
          } else {
            checkId = insertRecord('function_group_checks', {
              function_group_id: group.id, element_id: point.element_id, group_subcategory_id: point.group_subcategory_id, title: point.title, category: point.category,
              criticality: point.criticality, sort_order: point.sort_order, active: 1
            });
          }
          keptIds.add(checkId);
          db.prepare('DELETE FROM function_group_check_subcategories WHERE check_id=?').run(checkId);
          point.subcategoryIds.forEach(subcategoryId => linkSubcategory.run(checkId, subcategoryId));

          const desiredSubcategories = point.subcategoryIds.length
            ? point.subcategoryIds.map(subcategoryId => ({ id: subcategoryId, name: one('SELECT name FROM subcategories WHERE id=?', subcategoryId).name }))
            : [{ id: null, name: '' }];
          const existing = all('SELECT * FROM status_items WHERE function_group_check_id=? ORDER BY id', checkId);
          const unused = [...existing];
          for (const desired of desiredSubcategories) {
            let rowIndex = unused.findIndex(row => row.subcategory === desired.name);
            if (rowIndex < 0) rowIndex = 0;
            const status = unused.splice(rowIndex, 1)[0];
            const configuredFunction = desired.id ? clean(one('SELECT default_function FROM subcategories WHERE id=?', desired.id)?.default_function) : '';
            const statusValues = {
              project_id: activeProjectId(), controller_id: group.controller_id, function_group_id: group.id, function_group_element_id: point.element_id,
              function_group_subcategory_id: point.group_subcategory_id, function_group_check_id: checkId,
              station: group.name, function_detail: configuredFunction || point.title, category: point.category,
              subcategory: desired.name, criticality: point.criticality
            };
            if (status) {
              const before = baseSnapshot('status', status.id);
              updateRecord('status_items', status.id, statusValues, Object.keys(statusValues));
              const after = baseSnapshot('status', status.id);
              if (Object.keys(changesBetween(before, after)).length) writeAudit('status', status.id, 'update', currentUser, before, after);
            } else {
              const statusId = insertRecord('status_items', {
                ...statusValues, test_id: nextProjectIdentifier('status', 'ST', 'status_items', 'test_id'), status: 'Never checked', environment: 'Factory', created_by: currentUser.id
              });
              writeAudit('status', statusId, 'create', currentUser, null, baseSnapshot('status', statusId));
            }
          }
          for (const obsolete of unused) removeWithAudit('status', obsolete.id, currentUser);
        }

        for (const check of currentChecks) {
          if (keptIds.has(check.id)) continue;
          for (const status of all('SELECT id FROM status_items WHERE function_group_check_id=?', check.id)) removeWithAudit('status', status.id, currentUser);
          db.prepare('DELETE FROM function_group_checks WHERE id=?').run(check.id);
        }
        db.prepare('UPDATE function_groups SET updated_at=CURRENT_TIMESTAMP WHERE id=?').run(group.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { id: group.id, points: normalized.length };
    },

    saveStatusGroup(id, input) {
      let layoutChanged = false;
      const previousBoard = id ? one('SELECT board_id FROM status_groups WHERE id=? AND project_id=?', id, activeProjectId())?.board_id : null;
      const boardId = boards.get(input.board_id ?? previousBoard, true).id;
      if (previousBoard && previousBoard !== boardId) throw appError('Grupy nie można przenieść między tablicami; skopiuj jej układ');
      if (Object.hasOwn(input, 'pivot_view') && ![0, 1, false, true, '0', '1'].includes(input.pivot_view)) throw appError('Nieprawidłowe ustawienie widoku Pivot');
      const name = clean(input.name);
      const description = clean(input.description);
      if (!name) throw appError('Nazwa grupy statusu jest wymagana');
      const duplicate = one('SELECT id FROM status_groups WHERE project_id=? AND board_id=? AND name=? COLLATE NOCASE AND id!=?', activeProjectId(), boardId, name, asId(id) || 0);
      if (duplicate) throw appError('Grupa o tej nazwie już istnieje', 409);
      db.exec('SAVEPOINT save_status_group');
      try {
        if (id) {
          const previous = one('SELECT * FROM status_groups WHERE id=? AND project_id=?', id, activeProjectId());
          if (!previous) throw appError('Nie znaleziono grupy statusu', 404);
          const inheritance = Object.hasOwn(input, 'inheritance_source')
            ? parseStatusInheritance(input.inheritance_source, id)
            : { inherit_from_group_id: asId(previous.inherit_from_group_id), inherit_from_subgroup_id: asId(previous.inherit_from_subgroup_id) };
          assertStatusInheritanceAcyclic(`group:${id}`, inheritance);
          layoutChanged = Number(previous.inherit_from_group_id || 0) !== Number(inheritance.inherit_from_group_id || 0) || Number(previous.inherit_from_subgroup_id || 0) !== Number(inheritance.inherit_from_subgroup_id || 0);
          db.prepare(`UPDATE status_groups SET name=?,description=?,pivot_view=?,inherit_from_group_id=?,inherit_from_subgroup_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(name, description, Number(input.pivot_view ?? previous.pivot_view), inheritance.inherit_from_group_id, inheritance.inherit_from_subgroup_id, id);
          if (previous.name !== name) db.prepare('UPDATE status_items SET category=?,updated_at=strftime(\'%Y-%m-%d %H:%M:%f\',\'now\') WHERE project_id=? AND status_group_id=?').run(name, activeProjectId(), id);
        } else {
          const sortOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_groups WHERE project_id=?', activeProjectId()).value;
          id = insertRecord('status_groups', { project_id: activeProjectId(), board_id: boardId, name, description, pivot_view: Number(input.pivot_view || 0), sort_order: sortOrder, active: 1 });
          const inheritance = parseStatusInheritance(input.inheritance_source, id);
          assertStatusInheritanceAcyclic(`group:${id}`, inheritance);
          db.prepare('UPDATE status_groups SET inherit_from_group_id=?,inherit_from_subgroup_id=? WHERE id=?').run(inheritance.inherit_from_group_id, inheritance.inherit_from_subgroup_id, id);
        }
        if (layoutChanged) refreshAllStatusCells(null, boardId);
        const result = one('SELECT * FROM status_groups WHERE id=?', id);
        db.exec('RELEASE save_status_group');
        return result;
      } catch (cause) { db.exec('ROLLBACK TO save_status_group'); db.exec('RELEASE save_status_group'); throw cause; }
    },
    importStatusLayout(input) { return importStatusLayout(input); },
    copyStatusLayoutElements(input) {
      const sourceGroupId = asId(input.source_group_id);
      const sourceSubgroupId = asId(input.source_subgroup_id);
      const mode = clean(input.mode) || 'selected';
      const source = statusMatrixScope(sourceGroupId, sourceSubgroupId);
      boards.get(source.group.board_id, true);
      let affectedBoard = source.group.board_id;
      const sourceColumns = statusColumnLayout(source.group.id, source.subgroup?.id || null).columns;
      const uniqueGroupName = requested => {
        const base = clean(requested) || `${source.group.name} — kopia`;
        let candidate = base; let suffix = 2;
        while (one('SELECT 1 FROM status_groups WHERE project_id=? AND board_id=? AND name=? COLLATE NOCASE', activeProjectId(), source.group.board_id, candidate)) candidate = `${base} (${suffix++})`;
        return candidate;
      };
      const copyColumns = (columns, targetGroupId, targetSubgroupId = null) => {
        let order = Number(one(`SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_columns WHERE status_group_id=? AND
          ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, targetGroupId, targetSubgroupId, targetSubgroupId)?.value || 0);
        for (const column of columns) {
          let name = column.name; let suffix = 2;
          while (one(`SELECT 1 FROM status_columns WHERE status_group_id=? AND ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?) AND name=? COLLATE NOCASE`, targetGroupId, targetSubgroupId, targetSubgroupId, name)) name = `${column.name} (${suffix++})`;
          insertRecord('status_columns', { status_group_id: targetGroupId, status_subgroup_id: targetSubgroupId, name, description: column.description || '', column_role: column.column_role || 'subpoint', field_type: column.field_type, include_in_progress: Number(column.include_in_progress), state_set_id: column.state_set_id || null, sort_order: order++, active: 1 });
        }
      };
      db.exec('BEGIN IMMEDIATE');
      try {
        if (mode === 'new_group_selected') {
          const selectedRefs = new Set((Array.isArray(input.element_refs) ? input.element_refs : []).map(clean).filter(Boolean));
          const direct = statusColumnLayout(source.group.id).columns.filter(column => selectedRefs.has(`direct:${column.id}`));
          const subgroupCopies = all('SELECT * FROM status_subgroups WHERE status_group_id=? AND active=1 ORDER BY sort_order,id', source.group.id).map(subgroup => ({
            subgroup,
            columns: statusColumnLayout(source.group.id, subgroup.id).columns.filter(column => selectedRefs.has(`subgroup:${subgroup.id}:${column.id}`))
          })).filter(item => item.columns.length);
          if (!direct.length && !subgroupCopies.length) throw appError('Wybierz co najmniej jeden element układu do skopiowania');
          const order = Number(one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_groups WHERE project_id=?', activeProjectId())?.value || 0);
          const newGroupId = insertRecord('status_groups', { project_id: activeProjectId(), board_id: source.group.board_id, name: uniqueGroupName(input.new_group_name), description: source.group.description || '', pivot_view: source.group.pivot_view, sort_order: order, active: 1 });
          copyColumns(direct, newGroupId, null);
          executionConditions.copyScope('group',source.group.id,'group',newGroupId,true);
          subgroupCopies.forEach(({ subgroup, columns }, index) => {
            const newSubgroupId = insertRecord('status_subgroups', { status_group_id: newGroupId, name: subgroup.name, description: subgroup.description || '', pivot_view: subgroup.pivot_view, sort_order: index, active: 1 });
            copyColumns(columns, newGroupId, newSubgroupId);
            executionConditions.copyScope('subgroup',subgroup.id,'subgroup',newSubgroupId,true);
          });
        } else if (mode === 'whole_group') {
          const order = Number(one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_groups WHERE project_id=?', activeProjectId())?.value || 0);
          const newGroupId = insertRecord('status_groups', { project_id: activeProjectId(), board_id: source.group.board_id, name: uniqueGroupName(input.new_group_name), description: source.group.description || '', pivot_view: source.group.pivot_view, sort_order: order, active: 1 });
          const direct = statusColumnLayout(source.group.id).columns;
          copyColumns(direct, newGroupId, null);
          executionConditions.copyScope('group',source.group.id,'group',newGroupId);
          const subgroups = all('SELECT * FROM status_subgroups WHERE status_group_id=? AND active=1 ORDER BY sort_order,id', source.group.id);
          for (const subgroup of subgroups) {
            const newSubgroupId = insertRecord('status_subgroups', { status_group_id: newGroupId, name: subgroup.name, description: subgroup.description || '', pivot_view: subgroup.pivot_view, sort_order: subgroup.sort_order, active: 1 });
            copyColumns(statusColumnLayout(source.group.id, subgroup.id).columns, newGroupId, newSubgroupId);
            executionConditions.copyScope('subgroup',subgroup.id,'subgroup',newSubgroupId);
          }
        } else {
          const target = statusMatrixScope(input.target_group_id, input.target_subgroup_id);
          affectedBoard = target.group.board_id;
          const selected = new Set((Array.isArray(input.column_ids) ? input.column_ids : []).map(Number));
          const columns = sourceColumns.filter(column => mode === 'all' || mode === 'basic' && column.column_role === 'basic' || mode === 'subpoints' && column.column_role === 'subpoint' || mode === 'selected' && selected.has(Number(column.id)));
          if (!columns.length) throw appError('Wybierz co najmniej jeden element układu do skopiowania');
          copyColumns(columns, target.group.id, target.subgroup?.id || null);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      refreshAllStatusCells(null, affectedBoard);
      return { copied: true };
    },
    deleteStatusGroup(id) {
      const group = one('SELECT * FROM status_groups WHERE id=? AND project_id=?', asId(id), activeProjectId());
      if (!group) throw appError('Nie znaleziono grupy statusu', 404);
      boards.get(group.board_id, true);
      db.prepare('UPDATE status_items SET status_group_id=NULL,status_subgroup_id=NULL WHERE project_id=? AND status_group_id=?').run(activeProjectId(), group.id);
      db.prepare('DELETE FROM status_groups WHERE id=?').run(group.id);
      refreshAllStatusCells(null, group.board_id);
    },
    saveStatusSubgroup(groupId, id, input) {
      let layoutChanged = false;
      const { group } = statusMatrixScope(groupId);
      if (Object.hasOwn(input, 'pivot_view') && ![0, 1, false, true, '0', '1'].includes(input.pivot_view)) throw appError('Nieprawidłowe ustawienie widoku Pivot');
      const name = clean(input.name);
      const description = clean(input.description);
      if (!name) throw appError('Nazwa podgrupy statusu jest wymagana');
      const duplicate = one('SELECT id FROM status_subgroups WHERE status_group_id=? AND name=? COLLATE NOCASE AND id!=?', group.id, name, asId(id) || 0);
      if (duplicate) throw appError('Podgrupa o tej nazwie już istnieje', 409);
      db.exec('SAVEPOINT save_status_subgroup');
      try {
        if (id) {
          const previous = one('SELECT * FROM status_subgroups WHERE id=? AND status_group_id=?', id, group.id);
          if (!previous) throw appError('Nie znaleziono podgrupy statusu', 404);
          const inheritance = Object.hasOwn(input, 'inheritance_source')
            ? parseStatusInheritance(input.inheritance_source, group.id, id)
            : { inherit_from_group_id: asId(previous.inherit_from_group_id), inherit_from_subgroup_id: asId(previous.inherit_from_subgroup_id) };
          assertStatusInheritanceAcyclic(`subgroup:${id}`, inheritance);
          layoutChanged = Number(previous.inherit_from_group_id || 0) !== Number(inheritance.inherit_from_group_id || 0) || Number(previous.inherit_from_subgroup_id || 0) !== Number(inheritance.inherit_from_subgroup_id || 0);
          db.prepare(`UPDATE status_subgroups SET name=?,description=?,pivot_view=?,inherit_from_group_id=?,inherit_from_subgroup_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(name, description, Number(input.pivot_view ?? previous.pivot_view), inheritance.inherit_from_group_id, inheritance.inherit_from_subgroup_id, id);
          if (previous.name !== name) db.prepare('UPDATE status_items SET subcategory=?,updated_at=strftime(\'%Y-%m-%d %H:%M:%f\',\'now\') WHERE project_id=? AND status_group_id=? AND status_subgroup_id=?').run(name, activeProjectId(), group.id, id);
        } else {
          const sortOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_subgroups WHERE status_group_id=?', group.id).value;
          id = insertRecord('status_subgroups', { status_group_id: group.id, name, description, pivot_view: Number(input.pivot_view || 0), sort_order: sortOrder, active: 1 });
          const inheritance = parseStatusInheritance(input.inheritance_source || 'parent', group.id, id);
          assertStatusInheritanceAcyclic(`subgroup:${id}`, inheritance);
          db.prepare('UPDATE status_subgroups SET inherit_from_group_id=?,inherit_from_subgroup_id=? WHERE id=?').run(inheritance.inherit_from_group_id, inheritance.inherit_from_subgroup_id, id);
        }
        if (layoutChanged) refreshAllStatusCells(null, group.board_id);
        const result = one('SELECT * FROM status_subgroups WHERE id=?', id);
        db.exec('RELEASE save_status_subgroup');
        return result;
      } catch (cause) { db.exec('ROLLBACK TO save_status_subgroup'); db.exec('RELEASE save_status_subgroup'); throw cause; }
    },
    deleteStatusSubgroup(groupId, id) {
      const { group } = statusMatrixScope(groupId);
      const subgroup = one('SELECT * FROM status_subgroups WHERE id=? AND status_group_id=?', asId(id), group.id);
      if (!subgroup) throw appError('Nie znaleziono podgrupy statusu', 404);
      const affected = all('SELECT id,status FROM status_items WHERE project_id=? AND status_group_id=? AND status_subgroup_id=?', activeProjectId(), group.id, subgroup.id);
      db.prepare('UPDATE status_items SET status_subgroup_id=NULL WHERE project_id=? AND status_group_id=? AND status_subgroup_id=?').run(activeProjectId(), group.id, subgroup.id);
      for (const item of affected) ensureStatusCells(item.id, group.id, null, item.status);
      db.prepare('DELETE FROM status_subgroups WHERE id=?').run(subgroup.id);
      refreshAllStatusCells(null, group.board_id);
    },
    saveStatusColumns(groupId, subgroupId, input, currentUser = null) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw appError('Nieprawidłowa konfiguracja kolumn');
      db.exec('BEGIN IMMEDIATE');
      try {
        const { group, subgroup } = statusMatrixScope(groupId, subgroupId);
        const layout=statusColumnLayout(group.id,subgroup?.id);
        const current=[...layout.columns].sort((a,b)=>a.id-b.id);
        const kind=subgroup?'subgroup':'group',scopeId=subgroup?.id||group.id;
        const beforeConditions=executionConditions.get(kind,scopeId);
        const hasDependencies=Object.hasOwn(input,'column_dependencies_by_id'),hasRequirements=Object.hasOwn(input,'column_requirements_by_id');
        const hasRules=hasDependencies||hasRequirements;
        const canonical=map=>JSON.stringify(Object.entries(map||{}).sort(([a],[b])=>a.localeCompare(b)).map(([name,refs])=>[name,[...refs].sort()]));
        if(hasDependencies&&canonical(input.expected_column_dependencies)!==canonical(beforeConditions.rules.column_dependencies))throw appError('Wymagania zostały zmienione przez inną osobę. Anuluj zmiany i wczytaj konfigurację ponownie.',409);
        if(hasRequirements&&canonical(input.expected_column_requirements)!==canonical(beforeConditions.rules.column_requirement_ids))throw appError('Domyślne zapotrzebowania zostały zmienione przez inną osobę. Anuluj zmiany i wczytaj konfigurację ponownie.',409);
        if(layout.inherited&&input.columns?.length)throw appError('Edytuj kolumny w źródle dziedziczonego układu',409);
        const snapshot = column => [column.id, column.name, column.description || '', column.column_role, column.field_type, Number(column.include_in_progress), column.state_set_id || null];
        if (!Array.isArray(input.expected_columns) || input.expected_columns.some(column => !column || typeof column !== 'object') || JSON.stringify(current.map(snapshot)) !== JSON.stringify([...input.expected_columns].sort((a, b) => a.id - b.id).map(snapshot))) throw appError('Konfiguracja została zmieniona. Anuluj zmiany, aby wczytać najnowszą wersję.', 409);
        if (!Array.isArray(input.columns) || (!input.columns.length&&!hasRules) || input.columns.length > 100) throw appError('Wybierz od 1 do 100 kolumn do zapisania');
        const ids = new Set();
        const changes = input.columns.map(column => {
          const previous = current.find(item => item.id === column?.id);
          if (!previous || ids.has(column.id)) throw appError('Nieprawidłowa lub powtórzona kolumna w wybranym zakresie');
          ids.add(column.id);
          if (column.column_role !== previous.column_role || !['text', 'status'].includes(column.field_type) || previous.column_role === 'basic' && column.field_type !== 'text') throw appError('Nieprawidłowy rodzaj kolumny');
          if (!clean(column.name) || clean(column.name).length > 160 || typeof column.description !== 'string' || column.description.length > 2000) throw appError('Uzupełnij nazwę (do 160 znaków) i opis (do 2000 znaków)');
          return { ...column, state_set_id: Object.hasOwn(column, 'state_set_id') ? column.state_set_id : previous.state_set_id, name: clean(column.name) };
        });
        const finalNames = current.map(column => (changes.find(item => item.id === column.id) || column).name.toLocaleLowerCase('pl-PL'));
        if (new Set(finalNames).size !== finalNames.length) throw appError('Kolumna o tej nazwie już istnieje w tej tabeli', 409);
        // Release names and their rule references together, including name swaps.
        for (const column of changes) {
          const previous=current.find(item=>item.id===column.id),temporary=`__pending_${randomBytes(16).toString('hex')}`;
          executionConditions.columnChange(column.id,previous.name,temporary);
          db.prepare('UPDATE status_columns SET name=? WHERE id=?').run(temporary,column.id);
        }
        for (const column of changes) repository.saveStatusColumn(group.id, subgroup?.id || null, column.id, column);
        let inconsistencies=[];
        if(hasRules){
          const finalColumns=statusColumnLayout(group.id,subgroup?.id).columns.filter(column=>column.field_type==='status');
          const names=new Map(finalColumns.map(column=>[column.id,column.name]));
          const conditions=executionConditions.get(kind,scopeId);
          const rules={...conditions.rules};
          if(hasDependencies){
            const requested=input.column_dependencies_by_id;
            if(!requested||typeof requested!=='object'||Array.isArray(requested))throw appError('Nieprawidłowa lista wymaganych podpunktów');
            const dependencies=Object.create(null);
            for(const [id,refs] of Object.entries(requested)){
              if(!names.has(Number(id))||!Array.isArray(refs)||refs.some(ref=>!Number.isSafeInteger(ref)||!names.has(ref)))throw appError('Wymagania mogą wskazywać tylko podpunkty statusowe tego samego układu');
              if(refs.length)dependencies[names.get(Number(id))]=refs.map(ref=>names.get(ref));
            }
            rules.column_dependencies=dependencies;
          }
          if(hasRequirements){
            const requested=input.column_requirements_by_id;
            if(!requested||typeof requested!=='object'||Array.isArray(requested))throw appError('Nieprawidłowa lista domyślnych zapotrzebowań');
            const requirements=Object.create(null);
            for(const [id,refs] of Object.entries(requested)){
              if(!names.has(Number(id))||!Array.isArray(refs)||refs.some(ref=>!Number.isSafeInteger(ref)))throw appError('Zapotrzebowania mogą być przypisane tylko do podpunktów statusowych tego układu');
              if(refs.length)requirements[names.get(Number(id))]=refs;
            }
            rules.column_requirement_ids=requirements;
          }
          if(canonical(rules.column_dependencies)!==canonical(conditions.rules.column_dependencies)||canonical(rules.column_requirement_ids)!==canonical(conditions.rules.column_requirement_ids)){
            const result=executionConditions.save(kind,scopeId,{mode:'custom',rules},currentUser);
            inconsistencies=result.inconsistencies||[];
          }
        }
        db.exec('COMMIT');
        return { saved: changes.length,inconsistencies };
      } catch (error) { db.exec('ROLLBACK');if(Object.hasOwn(input,'column_dependencies_by_id')||Object.hasOwn(input,'column_requirements_by_id'))logStatusConditions('operation_rejected',currentUser,{kind:subgroupId?'subgroup':'group',id:subgroupId||groupId,reason:error.message});throw error; }
    },
    saveStatusColumn(groupId, subgroupId, id, input) {
      const { group, subgroup } = statusMatrixScope(groupId, subgroupId);
      const name = clean(input.name);
      const description = clean(input.description).slice(0, 2000);
      if (!name) throw appError('Nazwa kolumny jest wymagana');
      const duplicate = one(`SELECT id FROM status_columns WHERE status_group_id=? AND
        ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?) AND name=? COLLATE NOCASE AND id!=?`, group.id, subgroup?.id || null, subgroup?.id || null, name, asId(id) || 0);
      if (duplicate) throw appError('Kolumna o tej nazwie już istnieje w tej tabeli', 409);
      let previous = null;
      if (id) {
        previous = one(`SELECT * FROM status_columns WHERE id=? AND status_group_id=? AND
          ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, asId(id), group.id, subgroup?.id || null, subgroup?.id || null);
        if (!previous) throw appError('Nie znaleziono kolumny statusu', 404);
      }
      const requestedRole = clean(input.column_role);
      const requestedType = clean(input.field_type);
      const columnRole = ['basic', 'subpoint'].includes(requestedRole)
        ? requestedRole
        : previous?.column_role || (requestedType === 'text' ? 'basic' : 'subpoint');
      const fieldType = columnRole === 'basic' ? 'text' : requestedType === 'text' ? 'text' : 'status';
      const includeInProgress = columnRole === 'subpoint' && fieldType === 'status' && Number(input.include_in_progress) ? 1 : 0;
      const selectedSet = fieldType === 'status' ? stateSets.get(Object.hasOwn(input, 'state_set_id') ? input.state_set_id : previous?.state_set_id) : null;
      const stateSetId = selectedSet && !selectedSet.is_default ? selectedSet.id : null;
      if (id) {
        if(previous.field_type==='status'&&fieldType!=='status')executionConditions.columnChange(previous.id,previous.name,null);
        if(previous.name!==name)executionConditions.columnChange(previous.id,previous.name,name);
        db.prepare('UPDATE status_columns SET name=?,description=?,column_role=?,field_type=?,include_in_progress=?,state_set_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(name, description, columnRole, fieldType, includeInProgress, stateSetId, id);
      } else {
        const sortOrder = one(`SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_columns WHERE status_group_id=? AND
          ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, group.id, subgroup?.id || null, subgroup?.id || null).value;
        id = insertRecord('status_columns', { status_group_id: group.id, status_subgroup_id: subgroup?.id || null, name, description, column_role: columnRole, field_type: fieldType, include_in_progress: includeInProgress, state_set_id: stateSetId, sort_order: sortOrder, active: 1 });
      }
      const scopedItems = all(`SELECT id,status FROM status_items WHERE project_id=? AND status_group_id=? AND
        ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, activeProjectId(), group.id, subgroup?.id || null, subgroup?.id || null);
      if (!previous || previous.field_type !== fieldType) {
        const upsert = db.prepare(`INSERT INTO status_cell_values(status_item_id,column_id,value,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP)
          ON CONFLICT(status_item_id,column_id) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`);
        const workflowValues = stateSets.values(stateSetId);
        for (const item of scopedItems){
          const initial=item.status==='Blocked'&&Object.keys(statusCellSnapshot(item.id).automatic_cell_blocks).length?'Never checked':item.status;
          upsert.run(item.id,id,fieldType==='status'?(workflowValues.has(initial)?initial:'Never checked'):'');
        }
      }
      if (columnRole === 'basic' || previous?.column_role === 'basic') for (const item of scopedItems) syncStatusIdentity(item.id);
      refreshAllStatusCells(null, group.board_id);
      return one('SELECT * FROM status_columns WHERE id=?', id);
    },
    deleteStatusColumn(groupId, subgroupId, id) {
      const { group, subgroup } = statusMatrixScope(groupId, subgroupId);
      const column = one(`SELECT * FROM status_columns WHERE id=? AND status_group_id=? AND
        ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, asId(id), group.id, subgroup?.id || null, subgroup?.id || null);
      if (!column) throw appError('Nie znaleziono kolumny statusu', 404);
      const items = all(`SELECT id,status FROM status_items WHERE project_id=? AND status_group_id=? AND
        ((status_subgroup_id IS NULL AND ? IS NULL) OR status_subgroup_id=?)`, activeProjectId(), group.id, subgroup?.id || null, subgroup?.id || null);
      executionConditions.columnChange(Number(id),column.name,null);
      db.prepare('DELETE FROM status_columns WHERE id=?').run(column.id);
      for (const item of items) db.prepare('UPDATE status_items SET status=?,updated_at=strftime(\'%Y-%m-%d %H:%M:%f\',\'now\') WHERE id=?').run(aggregateMatrixStatus(item.id, item.status), item.id);
      refreshAllStatusCells(null, group.board_id);
    },
    config() {
      ensureStatusWorkflowStates(db, activeProjectId());
      return {
        categories: all('SELECT * FROM categories WHERE project_id=? AND active=1 ORDER BY sort_order,name', activeProjectId()).map(category => ({ ...category, subcategories: all('SELECT * FROM subcategories WHERE category_id=? AND active=1 ORDER BY sort_order,name', category.id) })),
        task_categories: all('SELECT * FROM task_categories WHERE project_id=? AND active=1 ORDER BY sort_order,name', activeProjectId()).map(category => ({ ...category, subcategories: all('SELECT * FROM task_subcategories WHERE category_id=? AND active=1 ORDER BY sort_order,name', category.id) })),
        function_groups: all(`SELECT fg.*,c.code controller,c.sort_order controller_order,
          (SELECT COUNT(*) FROM function_group_checks fgc WHERE fgc.function_group_id=fg.id AND fgc.active=1) check_count,
          (SELECT COUNT(*) FROM status_items si WHERE si.function_group_id=fg.id) status_count
          FROM function_groups fg JOIN controllers c ON c.id=fg.controller_id
          WHERE fg.project_id=? AND fg.active=1 ORDER BY c.sort_order,fg.sort_order,fg.name`, activeProjectId()).map(group => ({
          ...group,
          elements: all('SELECT * FROM function_group_elements WHERE function_group_id=? AND active=1 ORDER BY sort_order,name', group.id),
          subcategories: all('SELECT * FROM function_group_subcategories WHERE function_group_id=? AND active=1 ORDER BY sort_order,name', group.id),
          checks: all(`SELECT * FROM function_group_checks WHERE function_group_id=? AND active=1 ORDER BY sort_order,title`, group.id).map(check => ({
              ...check,
              subcategory_ids: all('SELECT subcategory_id FROM function_group_check_subcategories WHERE check_id=? ORDER BY subcategory_id', check.id).map(row => row.subcategory_id)
            }))
          })),
        status_boards: boards.list(),
        status_groups: statusStructureRows(),
        status_state_sets: stateSets.list(),
        status_workflow_states: all('SELECT * FROM status_workflow_states WHERE project_id=? ORDER BY sort_order,id', activeProjectId()),
        options: all('SELECT * FROM options WHERE project_id=? AND active=1 ORDER BY kind,sort_order,value', activeProjectId()),
        announcement_labels: all('SELECT * FROM announcement_labels WHERE project_id=? AND active=1 ORDER BY sort_order,name', activeProjectId()),
        planner_holidays: all('SELECT * FROM system_holidays ORDER BY holiday_date'),
        planner_vehicles: all(`SELECT vehicle.* FROM planner_vehicles vehicle JOIN (SELECT MIN(id) id FROM planner_vehicles WHERE active=1 GROUP BY upper(code)) canonical ON canonical.id=vehicle.id ORDER BY vehicle.sort_order,vehicle.code,vehicle.id`),
        requirements: all('SELECT * FROM completion_requirements WHERE project_id=? AND active=1 ORDER BY sort_order,name', activeProjectId()),
        settings: Object.fromEntries([
          ...all('SELECT key,value FROM settings WHERE project_id=?', activeProjectId()).map(row => [row.key, row.value]),
          ...all('SELECT key,value FROM system_settings').map(row => [row.key, row.value])
        ]),
        export_templates: all('SELECT * FROM export_templates WHERE project_id=? AND active=1 ORDER BY name', activeProjectId()).map(row => ({ ...row, columns: JSON.parse(row.columns_json || '[]'), filters: JSON.parse(row.filters_json || '{}') }))
      };
    },
    saveCategory(scope, id, input) {
      const table = scope === 'task' ? 'task_categories' : 'categories';
      const itemTable = scope === 'task' ? 'tasks' : null;
      const name = clean(input.name);
      if (!name) throw appError('Nazwa kategorii jest wymagana');
      if (id) {
        const previous = one(`SELECT * FROM ${table} WHERE id=? AND project_id=?`, id, activeProjectId());
        if (!previous) throw appError('Nie znaleziono kategorii', 404);
        db.prepare(`UPDATE ${table} SET name=? WHERE id=?`).run(name, id);
        if (itemTable) db.prepare(`UPDATE ${itemTable} SET category=? WHERE project_id=? AND category=?`).run(name, activeProjectId(), previous.name);
        else {
          for (const target of ['status_items', 'open_points']) db.prepare(`UPDATE ${target} SET category=? WHERE project_id=? AND category=?`).run(name, activeProjectId(), previous.name);
          db.prepare('UPDATE function_group_checks SET category=?,updated_at=CURRENT_TIMESTAMP WHERE category=? AND function_group_id IN (SELECT id FROM function_groups WHERE project_id=?)').run(name, previous.name, activeProjectId());
        }
        return one(`SELECT * FROM ${table} WHERE id=?`, id);
      }
      const nextOrder = one(`SELECT COALESCE(MAX(sort_order),-1)+1 value FROM ${table} WHERE project_id=?`, activeProjectId()).value;
      const categoryId = insertRecord(table, { project_id: activeProjectId(), name, sort_order: nextOrder, active: 1 });
      return one(`SELECT * FROM ${table} WHERE id=?`, categoryId);
    },
    saveSubcategory(scope, id, input) {
      const table = scope === 'task' ? 'task_subcategories' : 'subcategories';
      const categoryTable = scope === 'task' ? 'task_categories' : 'categories';
      const targets = scope === 'task' ? ['tasks'] : ['status_items', 'open_points'];
      const name = clean(input.name);
      const categoryId = asId(input.category_id);
      if (!name) throw appError('Nazwa podkategorii jest wymagana');
      if (!one(`SELECT 1 FROM ${categoryTable} WHERE id=? AND project_id=?`, categoryId, activeProjectId())) throw appError('Nieprawidłowa kategoria', 404);
      if (id) {
        const previous = one(`SELECT s.*,c.name category_name FROM ${table} s JOIN ${categoryTable} c ON c.id=s.category_id WHERE s.id=? AND c.project_id=?`, id, activeProjectId());
        if (!previous) throw appError('Nie znaleziono podkategorii', 404);
        const defaultFunction = scope === 'task' ? undefined : clean(input.default_function);
        if (scope === 'task') db.prepare(`UPDATE ${table} SET name=?,category_id=? WHERE id=?`).run(name, categoryId, id);
        else db.prepare(`UPDATE ${table} SET name=?,category_id=?,default_function=? WHERE id=?`).run(name, categoryId, defaultFunction, id);
        for (const target of targets) db.prepare(`UPDATE ${target} SET subcategory=? WHERE project_id=? AND category=? AND subcategory=?`).run(name, activeProjectId(), previous.category_name, previous.name);
        return one(`SELECT * FROM ${table} WHERE id=?`, id);
      }
      const nextOrder = one(`SELECT COALESCE(MAX(sort_order),-1)+1 value FROM ${table} WHERE category_id=?`, categoryId).value;
      const subcategoryId = insertRecord(table, { category_id: categoryId, name, ...(scope === 'task' ? {} : { default_function: clean(input.default_function) }), sort_order: nextOrder, active: 1 });
      return one(`SELECT * FROM ${table} WHERE id=?`, subcategoryId);
    },
    saveOption(id, input) {
      const value = clean(input.value);
      const kind = clean(input.kind);
      const description = clean(input.description).slice(0, 1000);
      const externalDependencyEnabled = kind === 'waiting_for' && Number(input.external_dependency_enabled) ? 1 : 0;
      if (!value || value.length > 100) throw appError('Wartość słownika musi mieć od 1 do 100 znaków');
      if (!['shift', 'note_type', 'waiting_for', 'announcement_importance', 'meeting_goal'].includes(kind)) throw appError('Nieznany typ słownika');
      if (id) {
        const previous = one('SELECT * FROM options WHERE id=? AND project_id=?', id, activeProjectId());
        if (!previous) throw appError('Nie znaleziono pozycji słownika', 404);
        db.prepare('UPDATE options SET value=?,kind=?,description=?,external_dependency_enabled=? WHERE id=?').run(value, kind, description, externalDependencyEnabled, id);
        if (previous.kind === 'waiting_for') {
          db.prepare('UPDATE open_points SET waiting_for=? WHERE project_id=? AND waiting_for=?').run(value, activeProjectId(), previous.value);
          db.prepare("UPDATE external_dependencies SET party=? WHERE project_id=? AND entity_type='point' AND auto_created=1 AND party=?").run(value, activeProjectId(), previous.value);
          for (const point of all('SELECT id FROM open_points WHERE project_id=? AND waiting_for=?', activeProjectId(), value)) syncExternalDependencyForPoint(point.id);
        }
        if (previous.kind === 'shift') db.prepare('UPDATE daily_notes SET shift=? WHERE project_id=? AND shift=?').run(value, activeProjectId(), previous.value);
        if (previous.kind === 'note_type') {
          db.prepare('UPDATE daily_notes SET type=? WHERE project_id=? AND type=?').run(value, activeProjectId(), previous.value);
          db.prepare('UPDATE daily_note_sections SET information_type=? WHERE project_id=? AND information_type=?').run(value, activeProjectId(), previous.value);
        }
        return one('SELECT * FROM options WHERE id=?', id);
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM options WHERE project_id=? AND kind=?', activeProjectId(), kind).value;
      const optionId = insertRecord('options', { project_id: activeProjectId(), kind, value, description, external_dependency_enabled: externalDependencyEnabled, sort_order: nextOrder, active: 1 });
      if (kind === 'waiting_for') for (const point of all('SELECT id FROM open_points WHERE project_id=? AND waiting_for=?', activeProjectId(), value)) syncExternalDependencyForPoint(point.id);
      return one('SELECT * FROM options WHERE id=?', optionId);
    },
    statusStateSets() { return stateSets.list(); },
    saveStatusStateSet(id, input) { return stateSets.save(id, input); },
    deleteStatusStateSet(id) { return stateSets.remove(id); },
    saveStatusWorkflowState(id, input, currentUser = null) {
      ensureStatusWorkflowStates(db, activeProjectId());
      const selectedSet = stateSets.get(input.state_set_id);
      const label = clean(input.label); const icon = clean(input.icon) || '○'; const description = clean(input.description);
      if (!label || label.length > 80) throw appError('Nazwa stanu musi mieć od 1 do 80 znaków');
      if (!['○', '●', '⊘', '↻', '✓', '—', '◎', '◉', '◆', '▲', '!', '?', '★', '⚙'].includes(icon)) throw appError('Wybierz ikonę z dostępnej listy');
      const included = Number(input.included ?? 1) ? 1 : 0; const countsAsDone = Number(input.counts_as_done) ? 1 : 0;
      if (id) {
        const previous = one('SELECT * FROM status_workflow_states WHERE id=? AND project_id=?', asId(id), activeProjectId());
        if (!previous) throw appError('Nie znaleziono stanu statusu', 404);
        const value = previous.system_key ? previous.value : label;
        db.exec('BEGIN IMMEDIATE');
        try {
          if (previous.value !== value) {
            db.prepare('UPDATE status_items SET status=? WHERE project_id=? AND status=?').run(value, activeProjectId(), previous.value);
            db.prepare(`UPDATE status_cell_values SET value=?,updated_at=CURRENT_TIMESTAMP WHERE value=? AND status_item_id IN
              (SELECT id FROM status_items WHERE project_id=?) AND column_id IN (SELECT id FROM status_columns WHERE field_type='status')`).run(value, previous.value, activeProjectId());
          }
          if(previous.value!==value)db.prepare(`UPDATE status_cell_values SET dependency_previous_value=? WHERE dependency_previous_value=? AND dependency_blocked=1
            AND status_item_id IN (SELECT id FROM status_items WHERE project_id=?)`).run(value,previous.value,activeProjectId());
          db.prepare('UPDATE status_workflow_states SET value=?,label=?,icon=?,description=?,included=?,counts_as_done=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(value, label, icon, description, included, countsAsDone, previous.id);
          if (Number(previous.counts_as_done) !== countsAsDone) {
            const scopeColumns = new Map();
            const affected = new Set(all(`SELECT id,status,status_group_id,status_subgroup_id FROM status_items WHERE project_id=? AND (status=? OR id IN
              (SELECT v.status_item_id FROM status_cell_values v JOIN status_columns c ON c.id=v.column_id
               WHERE v.value=? AND c.field_type='status' AND c.active=1))`, activeProjectId(), value, value).filter(item => {
              if (item.status === value) return true;
              const key = `${item.status_group_id}:${item.status_subgroup_id || 0}`;
              if (!scopeColumns.has(key)) scopeColumns.set(key, applicableStatusColumns(item.status_group_id, item.status_subgroup_id).filter(column => column.field_type === 'status'));
              const cells = statusCellValues(item.id);
              return scopeColumns.get(key).some(column => cells[column.id] === value);
            }).map(item => item.id));
            const visited = new Set();
            const recalculate = statusId => {
              if (!affected.has(statusId) || visited.has(statusId)) return;
              visited.add(statusId);
              const dependencies = dependencyRefs('status', statusId);
              for (const dependency of dependencies) if (dependency.entity_type === 'status') recalculate(dependency.entity_id);
              const before = baseSnapshot('status', statusId);
              const automaticChanged=executionConditions.synchronizeCells(before,currentUser);
              const fresh=baseSnapshot('status',statusId);
              let next = Object.keys(fresh.automatic_cell_blocks).length?'Blocked':aggregateMatrixStatus(statusId,fresh.status);
              if (!Number(before.dependency_override) && unresolvedDependencies(dependencies).length) next = 'Blocked';
              if (next !== before.status||automaticChanged) {
                db.prepare("UPDATE status_items SET status=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(next, statusId, activeProjectId());
                writeAudit('status', statusId, 'update', currentUser, before, baseSnapshot('status', statusId));
              }
            };
            affected.forEach(recalculate);
            affected.forEach(statusId => refreshDependentStatusItems('status', statusId, currentUser));
          }
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        return one('SELECT * FROM status_workflow_states WHERE id=?', previous.id);
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM status_workflow_states WHERE project_id=?', activeProjectId()).value;
      const stateId = insertRecord('status_workflow_states', { project_id: activeProjectId(), value: label, label, icon, description, system_key: null, included, counts_as_done: countsAsDone, sort_order: nextOrder });
      stateSets.attach(stateId, selectedSet.id);
      return one('SELECT * FROM status_workflow_states WHERE id=?', stateId);
    },
    deleteStatusWorkflowState(id) {
      const item = one('SELECT * FROM status_workflow_states WHERE id=? AND project_id=?', asId(id), activeProjectId());
      if (!item) throw appError('Nie znaleziono stanu statusu', 404);
      if (item.system_key) throw appError('Bazowego stanu nie można usunąć; można wyłączyć go na listach');
      const used = one(`SELECT
        (SELECT COUNT(*) FROM status_items WHERE project_id=? AND status=?) +
        (SELECT COUNT(*) FROM status_cell_values WHERE value=? AND column_id IN (SELECT id FROM status_columns WHERE field_type='status') AND status_item_id IN (SELECT id FROM status_items WHERE project_id=?)) count`, activeProjectId(), item.value, item.value, activeProjectId()).count;
      if (used) throw appError('Stan jest używany. Wyłącz go na listach zamiast usuwać');
      db.prepare('DELETE FROM status_workflow_states WHERE id=?').run(item.id);
    },
    saveAnnouncementLabel(id, input) {
      const name = clean(input.name);
      const color = ['blue', 'green', 'amber', 'red', 'violet', 'gray'].includes(clean(input.color)) ? clean(input.color) : 'blue';
      if (!name) throw appError('Nazwa etykiety jest wymagana');
      if (id) {
        const result = db.prepare('UPDATE announcement_labels SET name=?,color=? WHERE id=? AND project_id=?').run(name, color, asId(id), activeProjectId());
        if (!result.changes) throw appError('Nie znaleziono etykiety', 404);
        return one('SELECT * FROM announcement_labels WHERE id=?', asId(id));
      }
      const nextOrder = one('SELECT COALESCE(MAX(sort_order),-1)+1 value FROM announcement_labels WHERE project_id=?', activeProjectId()).value;
      const labelId = insertRecord('announcement_labels', { project_id: activeProjectId(), name, color, sort_order: nextOrder, active: 1 });
      return one('SELECT * FROM announcement_labels WHERE id=?', labelId);
    },
    deleteAnnouncementLabel(id) {
      const result = db.prepare('DELETE FROM announcement_labels WHERE id=? AND project_id=?').run(asId(id), activeProjectId());
      if (!result.changes) throw appError('Nie znaleziono etykiety', 404);
    },
    deleteConfig(kind, id) {
      const map = { category: 'categories', subcategory: 'subcategories', task_category: 'task_categories', task_subcategory: 'task_subcategories', option: 'options' };
      const table = map[kind];
      if (!table) throw appError('Nieznany typ konfiguracji');
      const belongs = kind === 'subcategory'
        ? one('SELECT 1 FROM subcategories s JOIN categories c ON c.id=s.category_id WHERE s.id=? AND c.project_id=?', id, activeProjectId())
        : kind === 'task_subcategory'
          ? one('SELECT 1 FROM task_subcategories s JOIN task_categories c ON c.id=s.category_id WHERE s.id=? AND c.project_id=?', id, activeProjectId())
          : one(`SELECT 1 FROM ${table} WHERE id=? AND project_id=?`, id, activeProjectId());
      if (!belongs) throw appError('Nie znaleziono elementu konfiguracji', 404);
      if (kind === 'option') {
        const option = one('SELECT * FROM options WHERE id=? AND project_id=?', id, activeProjectId());
        if (option?.kind === 'waiting_for') db.prepare(`DELETE FROM external_dependencies
          WHERE project_id=? AND entity_type='point' AND auto_created=1 AND configuration_pending=1 AND party=?`).run(activeProjectId(), option.value);
      }
      db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    },
    savePlannerTimeSettings(values) {
      const keys=Object.keys(values||{});
      if(!keys.length||keys.some(key=>!SHIFT_SETTING_KEYS.includes(key)&&!NIGHT_SETTING_KEYS.includes(key)&&!globalPlannerSettingKeys.includes(key)))throw appError('Nieprawidłowe ustawienia czasu pracy');
      const current=Object.fromEntries([...all('SELECT key,value FROM settings WHERE project_id=?',activeProjectId()),...all('SELECT key,value FROM system_settings')].map(row=>[row.key,row.value]));
      const next={...current,...values};
      try{shiftDefaults(next,'Dzień');shiftDefaults(next,'Noc');const night=nightRules(next);if(clockMinutes(night.start)===null||clockMinutes(night.end)===null||night.start===night.end)throw new Error('Początek i koniec pory nocnej muszą być różne');}catch(error){throw appError(error.message);}
      db.exec('BEGIN IMMEDIATE');try {for(const key of keys)this.saveSetting(key,values[key],false);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
      return {ok:true};
    },
    saveSetting(key, value, validatePeriod = true) {
      const ranges = {
        default_reminder_days: [1, 3650], reminder_warning_days: [1, 365],
        planner_online_hours: [0, 24], planner_offline_hours: [0, 24], planner_base_hours: [0, 24],
        planner_weekday_multiplier: [0, 10], planner_saturday_multiplier: [0, 10], planner_sunday_holiday_multiplier: [0, 10], planner_time_off_debit: [0, 24]
      };
      if(SHIFT_SETTING_KEYS.includes(key)||NIGHT_SETTING_KEYS.includes(key)) {
        let normalized=String(value);
        if(key.endsWith('_start')||key.endsWith('_end')) { if(clockMinutes(normalized)===null) throw appError('Podaj godzinę w formacie HH:MM'); }
        else { const number=Number(value);const maximum=key.endsWith('_multiplier')?10:key.endsWith('_all_hours')?1:1439;
          if(!Number.isFinite(number)||number<0||number>maximum||(!key.endsWith('_multiplier')&&!Number.isInteger(number))||(key.endsWith('_multiplier')&&number<1)) throw appError('Nieprawidłowa wartość ustawienia czasu pracy'); normalized=String(number); }
        if(validatePeriod){const settings=Object.fromEntries([...all('SELECT key,value FROM settings WHERE project_id=?',activeProjectId()),...all('SELECT key,value FROM system_settings')].map(row=>[row.key,row.value]));settings[key]=normalized;
          try {if(NIGHT_SETTING_KEYS.includes(key)){const night=nightRules(settings);if(night.start===night.end)throw new Error('Początek i koniec pory nocnej muszą być różne');}else shiftDefaults(settings,key.startsWith('planner_night_')?'Noc':'Dzień');}catch(error){throw appError(error.message);}}
        const table=NIGHT_SETTING_KEYS.includes(key)?'system_settings':'settings';
        if(table==='system_settings') db.prepare('INSERT INTO system_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,normalized);
        else db.prepare('INSERT INTO settings(project_id,key,value) VALUES(?,?,?) ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value').run(activeProjectId(),key,normalized);
        return;
      }
      if (!Object.hasOwn(ranges, key)) throw appError('Nieznane ustawienie projektu');
      const numericValue = Number(value);
      const [minimum, maximum] = ranges[key];
      if (!Number.isFinite(numericValue) || numericValue < minimum || numericValue > maximum) throw appError(`Wartość ustawienia musi mieścić się w zakresie ${minimum}–${maximum}`);
      const normalizedValue = String(numericValue);
      if (globalPlannerSettingKeys.includes(key)) db.prepare(`INSERT INTO system_settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`).run(key, normalizedValue);
      else db.prepare('INSERT INTO settings(project_id,key,value) VALUES(?,?,?) ON CONFLICT(project_id,key) DO UPDATE SET value=excluded.value').run(activeProjectId(), key, normalizedValue);
    },
    reorder(kind, ids) {
      const map = { controllers: 'controllers', controller_groups: 'controller_groups', users: 'users', categories: 'categories', subcategories: 'subcategories', task_categories: 'task_categories', task_subcategories: 'task_subcategories', options: 'options', status_workflow_states: 'status_workflow_states', announcement_labels: 'announcement_labels', completion_requirements: 'completion_requirements', function_groups: 'function_groups', function_group_elements: 'function_group_elements', function_group_subcategories: 'function_group_subcategories', status_groups: 'status_groups', status_subgroups: 'status_subgroups', status_columns: 'status_columns', export_templates: 'export_templates' };
      const table = map[kind];
      if (!table || !Array.isArray(ids)) throw appError('Nieprawidłowa lista kolejności');
      const scopeSql = kind === 'users' ? ''
        : kind === 'subcategories' ? ' AND category_id IN (SELECT id FROM categories WHERE project_id=?)'
          : kind === 'task_subcategories' ? ' AND category_id IN (SELECT id FROM task_categories WHERE project_id=?)'
            : ['function_group_elements', 'function_group_subcategories'].includes(kind) ? ' AND function_group_id IN (SELECT id FROM function_groups WHERE project_id=?)'
              : kind === 'status_subgroups' ? ' AND status_group_id IN (SELECT id FROM status_groups WHERE project_id=?)'
                : kind === 'status_columns' ? ' AND status_group_id IN (SELECT id FROM status_groups WHERE project_id=?)'
              : ' AND project_id=?';
      const update = db.prepare(`UPDATE ${table} SET sort_order=? WHERE id=?${scopeSql}`);
      db.exec('BEGIN IMMEDIATE');
      try { ids.forEach((recordId, index) => scopeSql ? update.run(index, Number(recordId), activeProjectId()) : update.run(index, Number(recordId))); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },

    saveExportTemplate(id, input, currentUser) {
      const name = clean(input.name);
      const detailLevel = ['controller', 'category', 'function_group', 'detailed'].includes(clean(input.detail_level)) ? clean(input.detail_level) : 'detailed';
      if (!name) throw appError('Nazwa szablonu jest wymagana');
      const values = [name, detailLevel, JSON.stringify(Array.isArray(input.columns) ? input.columns : []), JSON.stringify(input.filters && typeof input.filters === 'object' ? input.filters : {}), clean(input.sort_key), clean(input.sort_direction) === 'desc' ? 'desc' : 'asc'];
      if (id) {
        const result = db.prepare(`UPDATE export_templates SET name=?,detail_level=?,columns_json=?,filters_json=?,sort_key=?,sort_direction=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?`).run(...values, id, activeProjectId());
        if (!result.changes) throw appError('Nie znaleziono szablonu', 404);
      } else {
        const result = db.prepare(`INSERT INTO export_templates(project_id,name,detail_level,columns_json,filters_json,sort_key,sort_direction,created_by) VALUES(?,?,?,?,?,?,?,?)`).run(activeProjectId(), ...values, currentUser?.id || null);
        id = Number(result.lastInsertRowid);
      }
      const row = one('SELECT * FROM export_templates WHERE id=? AND project_id=?', id, activeProjectId());
      return { ...row, columns: JSON.parse(row.columns_json || '[]'), filters: JSON.parse(row.filters_json || '{}') };
    },
    deleteExportTemplate(id) { db.prepare('DELETE FROM export_templates WHERE id=? AND project_id=?').run(id, activeProjectId()); },
    projectBackup,
    restoreProjectBackup,
    planner(from, to, currentUser) { return plannerData(from, to, currentUser); },
    plannerLock(currentUser) { return plannerLock(currentUser); },
    checkoutPlanner(currentUser) { return checkoutPlanner(currentUser); },
    checkinPlanner(currentUser, force) { return checkinPlanner(currentUser, force); },
    plannerDayHistory(userId, planDate, currentUser) { return plannerDayHistory(userId, planDate, currentUser); },
    plannerHistoryEntry(id, currentUser) { return plannerHistoryEntry(id, currentUser); },
    updatePlannerInformation(input, currentUser) { return updatePlannerInformation(input, currentUser); },
    plannerSnapshots() { return plannerSnapshots(); },
    deletePlannerSnapshot(id) { return deletePlannerSnapshot(id); },
    comparePlannerSnapshot(id) { return comparePlannerSnapshot(id); },
    createPlannerSnapshot(input, currentUser) { return createPlannerSnapshot(input, currentUser); },
    restorePlannerSnapshot(id, input, currentUser) { return restorePlannerSnapshot(id, input, currentUser); },
    plannerRawPlans(currentUser) { return plannerRawPlans(currentUser); },
    createPlannerRawPlan(input, currentUser) { return createPlannerRawPlan(input, currentUser); },
    updatePlannerRawPlan(id, input, currentUser) { return updatePlannerRawPlan(id, input, currentUser); },
    plannerRawData(id, from, to, currentUser) { return plannerRawData(id, from, to, currentUser); },
    savePlannerRawDay(id, input, currentUser) { return savePlannerRawDay(id, input, currentUser); },
    publishPlannerRawPlan(id, input, currentUser) { return publishPlannerRawPlan(id, input, currentUser); },
    deletePlannerRawPlan(id, currentUser) { return deletePlannerRawPlan(id, currentUser); },
    savePlannerDay(input, currentUser) { return savePlannerDay(input, currentUser); },
    pastePlannerCells(input, currentUser, rawPlanId = null) { return pastePlannerCells(input, currentUser, rawPlanId); },
    restorePlannerDayChange(id,currentUser){return restorePlannerDayChange(id,currentUser);},
    createPlannerCrossProjectRequests(input, currentUser) { return createPlannerCrossProjectRequests(input, currentUser); },
    reviewPlannerCrossProjectRequest(id, input, currentUser) { return reviewPlannerCrossProjectRequest(id, input, currentUser); },
    movePlannerEntry(input, currentUser) { return movePlannerEntry(input, currentUser); },
    deletePlannerEntry(id, currentUser) { return deletePlannerEntry(id, currentUser); },
    movePlannerDay(input, currentUser) { return movePlannerDay(input, currentUser); },
    setPlannerRequirements(input, currentUser) { return setPlannerRequirements(input, currentUser); },
    setPlannerRequirementsBatch(input, currentUser) { return setPlannerRequirementsBatch(input, currentUser); },
    savePlannerHoliday(id, input, currentUser) { return savePlannerHoliday(id, input, currentUser); },
    savePlannerHolidaysBulk(input, currentUser) { return savePlannerHolidaysBulk(input, currentUser); },
    deletePlannerHoliday(id) { return deletePlannerHoliday(id); },
    savePlannerVehicle(id, input) { return savePlannerVehicle(id, input); },
    deletePlannerVehicle(id) { return deletePlannerVehicle(id); },
    reviewPlannerOverlap(input, currentUser) { return reviewPlannerOverlap(input, currentUser); },
    assignPlannerWork(input, currentUser) { return assignPlannerWork(input, currentUser); },
    calendar(input, currentUser) { return calendarData(input || {}, currentUser); },
    calendarAnnotations() { return calendarAnnotationRows(); },
    saveCalendarItems(input, currentUser) { return workRecordWrite(() => saveCalendarItems(input, currentUser)); },
    saveCalendarAnnotation(id, input, currentUser) { return workRecordWrite(() => saveCalendarAnnotation(id, input, currentUser)); },
    deleteCalendarAnnotation(id) { return deleteCalendarAnnotation(id); },
    announcements(currentUser) { return announcementRows(currentUser); },
    saveAnnouncement(id, input, currentUser) { return saveAnnouncement(id, input, currentUser); },
    deleteAnnouncement(id) { return deleteAnnouncement(id); },
    acknowledgeAnnouncement(id, currentUser) { return acknowledgeAnnouncement(id, currentUser); },
    snoozeAnnouncement(id, until, currentUser) { return snoozeAnnouncement(id, until, currentUser); },
    createWorkFromAnnouncement(id, input, currentUser) { return createWorkFromAnnouncement(id, input, currentUser); },
    notifications(currentUser, limit) { return notificationsData(currentUser, limit); },
    plannerNotificationDetails(id,currentUser){return plannerNotificationDetails(id,currentUser);},
    markNotificationRead(id, currentUser) { return markNotificationRead(id, currentUser); },
    markAllNotificationsRead(currentUser) { return markAllNotificationsRead(currentUser); },
    snoozeNotification(id, until, currentUser) { return snoozeNotification(id, until, currentUser); },
    communicationPreferences(currentUser) { return communicationPreferences(currentUser); },
    saveCommunicationPreferences(input, currentUser) { return saveCommunicationPreferences(input, currentUser); },
    entityNotificationPreference(type, id, currentUser) { return entityNotificationPreference(type, id, currentUser); },
    saveEntityNotificationPreference(type, id, input, currentUser) { return saveEntityNotificationPreference(type, id, input, currentUser); },
    addComment(input, currentUser) { return addComment(input, currentUser); },
    entityTimeline(type, id, currentUser) { return entityTimeline(type, id, currentUser); },
    globalSearch(query, currentUser) { return globalSearch(query, currentUser); },
    setEntityEditLock(type, id, input, currentUser) { return setEntityEditLock(type, id, input, currentUser); },
    clearEntityEditLock(type, id, currentUser) { return clearEntityEditLock(type, id, currentUser); },
    saveCompletionRequirement(id, input) { return saveCompletionRequirement(id, input); },
    deleteCompletionRequirement(id) { return deleteCompletionRequirement(id); },
    history(input, currentUser = null) { return historyData(input, currentUser); },
    dailySummary(from, to, currentUser) { return dailySummaryData(from, to, currentUser); },
    savedViews(currentUser) { return savedViewRows(currentUser); },
    saveSavedView(id, input, currentUser) { return saveSavedView(id, input, currentUser); },
    deleteSavedView(id, currentUser) { return deleteSavedView(id, currentUser); },
    operations(currentUser, code, tab) { return operationsData(currentUser, code, tab); },
    triageBatch(input, currentUser) { return triageBatch(input, currentUser); },
    deleteOrphanLink(id) { return deleteOrphanLink(id); },
    saveProjectMeeting(id, input, currentUser) { return saveProjectMeeting(id, input, currentUser); },
    publishProjectMeeting(id, currentUser) { return workRecordWrite(() => publishProjectMeeting(id, currentUser)); },
    meetingCandidates(from, to, currentUser) { return meetingCandidateRows(from, to, currentUser); },
    meetingSummaries(currentUser) { return meetingSummaryRows(currentUser); },
    deleteProjectMeeting(id) { return deleteProjectMeeting(id); },
    externalDependencies(currentUser) { return externalDependencyRows(currentUser); },
    saveExternalDependency(id, input, currentUser) { return workRecordWrite(() => saveExternalDependency(id, input, currentUser)); },
    saveExternalDependencyUpdate(id, input, currentUser) { return saveExternalDependencyUpdate(id, input, currentUser); },
    deleteExternalDependency(id) { return deleteExternalDependency(id); },
    similarHistory(type, query, currentUser) { return similarHistory(type, query, currentUser); },
    handovers(currentUser) { return handoverRows(currentUser); },
    saveHandover(id, input, currentUser) { return saveHandover(id, input, currentUser); },
    acceptHandover(id, currentUser) { return acceptHandover(id, currentUser); },
    deleteHandover(id, currentUser) { return deleteHandover(id, currentUser); },
    automationRules() { return automationRuleRows(); },
    saveAutomationRule(id, input, currentUser) { return saveAutomationRule(id, input, currentUser); },
    deleteAutomationRule(id) { return deleteAutomationRule(id); },
    runAutomations(currentUser) { return runAutomationRules(currentUser); },
    runAutomationRule(id, currentUser) { return runAutomationRules(currentUser, id); },
    dashboard(code) {
      return dashboardForControllers(controllersForScope(code).map(item => item.id)).status;
    },
    overview(code) {
      const hierarchy = hierarchyData();
      const selectedIds = new Set(controllersForScope(code).map(item => item.id));
      const controllers = hierarchy.controllers.filter(item => selectedIds.has(item.id)).map(item => ({ ...item, metrics: dashboardForController(item.id), trends: overviewTrends([item.id]) }));
      const ids = controllers.map(item => item.id);
      const hierarchy_trends = [
        ...hierarchy.groups.map(group => {
          const groupIds = hierarchy.controllers.filter(controller => selectedIds.has(controller.id) && groupDescendantIds(group.id).includes(Number(controller.group_id))).map(controller => controller.id);
          return groupIds.length ? { scope: `group:${group.id}`, id: group.id, type: 'group', parent_scope: group.parent_id ? `group:${group.parent_id}` : 'all', label: group.name, path_label: group.path_label, depth: group.depth, metrics: dashboardForControllers(groupIds), trends: overviewTrends(groupIds) } : null;
        }).filter(Boolean),
        ...controllers.map(controller => ({ scope: controller.code, id: controller.id, type: 'controller', parent_scope: controller.group_id ? `group:${controller.group_id}` : 'all', label: controller.display_name, path_label: controller.hierarchy_label, depth: (controller.group_depth || 0) + 1, metrics: controller.metrics, trends: controller.trends }))
      ];
      const statusBreakdownMap = new Map();
      const boardNames = new Map(boards.list().map(board => [board.id, board.name]));
      for (const row of ids.length ? scopedTableRows('status_items', ids, 'controller_id,controller_group_id,category,subcategory,status,board_id') : []) {
        const scopeKey = row.controller_group_id ? `group:${row.controller_group_id}` : `controller:${row.controller_id}`;
        const key = `${scopeKey}\u0000${row.board_id}\u0000${row.category}\u0000${row.subcategory}`;
        const aggregate = statusBreakdownMap.get(key) || { controller_id: row.controller_id, controller_group_id: row.controller_group_id, category: `${boardNames.get(row.board_id) || ''} · ${row.category}`, subcategory: row.subcategory, total: 0, done: 0 };
        aggregate.total += 1;
        if (row.status === 'Done') aggregate.done += 1;
        statusBreakdownMap.set(key, aggregate);
      }
      const status_breakdown = [...statusBreakdownMap.values()].map(row => {
        const groupItem = row.controller_group_id ? hierarchy.groupMap.get(Number(row.controller_group_id)) : null;
        const controllerItem = hierarchy.controllers.find(item => item.id === Number(row.controller_id));
        return {
          ...row,
          progress: row.total ? Math.round(row.done * 100 / row.total) : 0,
          controller_label: groupItem?.path_label || controllerItem?.display_name || '',
          controller_path: groupItem?.path_label || controllerItem?.hierarchy_label || ''
        };
      });
      return {
        scope: clean(code) || 'all',
        overall: dashboardForControllers(ids),
        controllers,
        trends: overviewTrends(ids),
        hierarchy_trends,
        status_breakdown
      };
    },

    statusDefaultPoints(groupId, subgroupId) { return pointDefaults.get(groupId, subgroupId); },
    previewStatusDefaultPoints(groupId, subgroupId, input) { return pointDefaults.preview(groupId, subgroupId, input); },
    applyStatusDefaultPoints(groupId, subgroupId, input, user) { return pointDefaults.apply(groupId, subgroupId, input, user); },
    exportStatusLayout(boardId) { boards.get(boardId); return { format: 'plc-status-layout', version: 1, state_sets: stateSets.portable(), groups: statusStructureRows(true).filter(group => group.board_id === Number(boardId)) }; },
    statusRecord(id, user) { const item = statusRows('all', user, true, Number(id))[0]; if (!item) throw appError('Nie znaleziono punktu statusu', 404); return item; },
    statusBoards() { return boards.list(); },
    reorderStatusBoards(ids) { return boards.reorder(ids); },
    exportStatusBoards() { return { format: 'plc-status-boards', version: 1, boards: boards.list().map(board => ({ name: board.name, description: board.description, ...boards.layout(board.id) })) }; },
    importStatusBoards(input, user) { return boards.importBoards(input, user); },
    saveStatusBoard(id, input, user) { return boards.save(id, input, user); },
    status(code, currentUser, boardId = null) { const selected = boardId == null ? null : boards.get(boardId).id; return statusRows(code, currentUser, selected != null).filter(row => selected == null || row.board_id === selected); },
    statusConditions(kind,id) { return executionConditions.get(kind,id,true); },
    logStatusConditionRejection(details,user) { logStatusConditions('operation_rejected',user,details); },
    saveStatusConditions(kind,id,input,user) { return executionConditions.save(kind,id,input,user); },
    saveStatusCell(statusId, columnId, input, currentUser) {
      return statusWrite(()=>{
      const before = baseSnapshot('status', asId(statusId));
      if (!before) throw appError('Nie znaleziono punktu statusu', 404);
      assertEntityEditable('status', statusId, currentUser);
      assertFresh('status', statusId, input.updated_at);
      const statusBoard = one('SELECT board_id FROM status_items WHERE id=? AND project_id=?', statusId, activeProjectId());
      if (statusBoard) boards.get(statusBoard.board_id, true);
      const column = one(`SELECT sc.* FROM status_columns sc JOIN status_groups sg ON sg.id=sc.status_group_id
        WHERE sc.id=? AND sg.project_id=? AND sc.active=1`, asId(columnId), activeProjectId());
      const applicableColumnIds = new Set(applicableStatusColumns(before.status_group_id, before.status_subgroup_id).map(item => Number(item.id)));
      if (!column || !applicableColumnIds.has(Number(column.id))) throw appError('Ta kolumna nie należy do tabeli punktu statusu', 404);
      let value = clean(input.value);
      const requestedDependencies = before.dependency_refs || [];
      if (Array.isArray(input.dependency_refs)) validateEntityDependencies('status', statusId, requestedDependencies);
      const previousValue = before.matrix_values?.[column.id] || (column.field_type === 'status' ? before.status : '');
      let statusChanged = false;
      let overrideFlag = Number(before.dependency_override || 0);
      let blockers = [];
      let dependencyOverride = false;
      let statusComment = '';
      if (column.field_type === 'status') {
        value = normalizeStatusWorkflow(value) || 'Never checked';
        if(value!==previousValue)executionConditions.assertCell(before,column,value,{...before.matrix_values,[column.id]:value},v=>dependencyComplete('status',v));
        statusChanged = value !== previousValue;
        if (statusChanged && !stateSets.values(column.state_set_id).has(value)) throw appError('Ten stan nie należy do zestawu przypisanego do podpunktu');
        blockers = unresolvedDependencies(requestedDependencies);
        statusComment = clean(input.status_change_comment);
        if (statusComment.length > 3000) throw appError('Komentarz zmiany statusu może mieć maksymalnie 3000 znaków');
        const commentAlreadyAdded = Boolean(input.status_comment_already_added);
        dependencyOverride = Boolean(statusChanged && blockers.length && value !== 'Blocked');
        const manualBlock = Boolean(statusChanged && value === 'Blocked' && !blockers.length);
        if (statusChanged && value === 'NOK / Retest required' && !statusComment && !commentAlreadyAdded) throw appError('Ta zmiana statusu wymaga komentarza');
        if (dependencyOverride && !statusComment && !commentAlreadyAdded) throw appError('Pominięcie blokady zależności wymaga komentarza');
        if (manualBlock && !statusComment && !commentAlreadyAdded) throw appError('Status „Zablokowany” wymaga niespełnionej zależności albo komentarza z przyczyną blokady');
        if (dependencyOverride) overrideFlag = 1;
        else if (value === 'Blocked') overrideFlag = 0;
        else if (!blockers.length) overrideFlag = 0;
      } else if (value.length > 4000) throw appError('Wartość tekstowa może mieć maksymalnie 4000 znaków');
      let aggregate = before.status;
      if (column.field_type === 'status') {
        const statusValues = applicableStatusColumns(before.status_group_id, before.status_subgroup_id)
          .filter(item => item.field_type === 'status' && Number(item.include_in_progress))
          .map(item => item.id === column.id ? value : before.matrix_values?.[item.id] || before.status);
        aggregate = aggregateWorkflowValues(statusValues, before.status);
        if (blockers.length && !overrideFlag) aggregate = 'Blocked';
      }
      db.prepare(`INSERT INTO status_cell_values(status_item_id,column_id,value,updated_by,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(status_item_id,column_id) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP,dependency_blocked=CASE WHEN excluded.value='Blocked' THEN status_cell_values.dependency_blocked ELSE 0 END,dependency_previous_value=CASE WHEN excluded.value='Blocked' THEN status_cell_values.dependency_previous_value ELSE '' END`).run(statusId, column.id, value, currentUser.id);
      if (column.field_type === 'text') syncStatusIdentity(statusId);
      db.prepare(`UPDATE status_items SET status=?,dependency_override=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?`)
        .run(aggregate, overrideFlag, statusId, activeProjectId());
      if (statusChanged) db.prepare("UPDATE status_items SET progress_updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_by=? WHERE id=? AND project_id=?").run(currentUser.id, statusId, activeProjectId());

      executionConditions.synchronizeCells(before,currentUser);
      const after = baseSnapshot('status', statusId);
      writeAudit('status', statusId, 'update', currentUser, before, after);
      if (statusChanged && statusComment) {
        const dependencyTypes = { status: 'Status', task: 'Zadanie', point: 'Otwarty punkt' };
        const dependencyContext = dependencyOverride ? `\nWymagane niespełnione zależności:\n${blockers.map(item => `• ${dependencyTypes[item.entity_type] || item.entity_type}: ${item.title}; obszar: ${item.controller_path || item.controller_label || item.controller || 'cały projekt'}; status: ${item.status}`).join('\n')}` : '';
        const context = dependencyOverride ? `Ręczne pominięcie blokady zależności w polu „${column.name}” przy zmianie statusu na „${workflowLabel(value, 'status')}”` : `Komentarz dodany ze względu na zmianę pola „${column.name}” na „${workflowLabel(value, 'status')}”`;
        addComment({ entity_type: 'status', entity_id: statusId, content: `${context}:${dependencyContext}\n${statusComment}` }, currentUser);
      }
      if (column.field_type === 'status') refreshDependentStatusItems('status', statusId, currentUser);
      return statusRows('all', currentUser, true, Number(statusId))[0];
      },currentUser);
    },
    saveStatus(id, input, currentUser) {
      return statusWrite(() => {
        const before = id ? baseSnapshot('status', id) : null;
        if (id && !before) throw appError('Nie znaleziono punktu statusu', 404);
        assertEntityEditable('status', id, currentUser);
        assertFresh('status', id, input.updated_at);
        const requestedDependencies = Array.isArray(input.dependency_refs) ? input.dependency_refs : before?.dependency_refs || [];
        if (id) validateEntityDependencies('status', id, requestedDependencies);
        const ownerInputProvided = Array.isArray(input.responsible_user_ids) || Object.hasOwn(input, 'responsible_user_id');
        const requestedOwners = Array.isArray(input.responsible_user_ids) ? input.responsible_user_ids
          : asId(input.responsible_user_id) ? [asId(input.responsible_user_id)] : before?.responsible_user_ids || [];
        const ownerIds = [...new Set(requestedOwners.map(asId).filter(Boolean))];
        if(ownerInputProvided && JSON.stringify([...ownerIds].sort())!==JSON.stringify([...(before?.responsible_user_ids||[])].sort())) throw appError('Przypisywanie odpowiedzialnych do punktów statusu jest wyłączone');
        const ownerId = ownerIds[0] || null;
        const hierarchyScope = resolveHierarchyTarget(input, before);
        const scopeGroup = hierarchyScope.controller_group_id ? hierarchyData().groupMap.get(Number(hierarchyScope.controller_group_id)) : null;
        const selectedGroup = !hierarchyScope.controller_group_id && asId(input.function_group_id) ? functionGroup(input.function_group_id) : null;
        if (selectedGroup && Number(selectedGroup.controller_id) !== Number(hierarchyScope.controller.id)) throw appError('Wybrana grupa funkcyjna nie należy do wybranego sterownika');
        const elementId = hierarchyScope.controller_group_id ? null : asId(input.function_group_element_id);
        if (elementId && (!selectedGroup || !one('SELECT 1 FROM function_group_elements WHERE id=? AND function_group_id=?', elementId, selectedGroup.id))) throw appError('Wybrany element nie należy do grupy funkcyjnej');
        const groupSubcategoryId = hierarchyScope.controller_group_id ? null : asId(input.function_group_subcategory_id);
        if (groupSubcategoryId && (!selectedGroup || !one('SELECT 1 FROM function_group_subcategories WHERE id=? AND function_group_id=?', groupSubcategoryId, selectedGroup.id))) throw appError('Wybrana podkategoria nie należy do grupy funkcyjnej');
        const defaultFunction = clean(input.subcategory) ? one(`SELECT s.default_function FROM subcategories s JOIN categories c ON c.id=s.category_id
          WHERE c.project_id=? AND c.name=? COLLATE NOCASE AND s.name=? COLLATE NOCASE`, activeProjectId(), clean(input.category), clean(input.subcategory))?.default_function : '';
        let matrixGroupId = Object.hasOwn(input, 'status_group_id') ? asId(input.status_group_id) : asId(before?.status_group_id);
        let matrixSubgroupId = Object.hasOwn(input, 'status_subgroup_id') ? asId(input.status_subgroup_id) : asId(before?.status_subgroup_id);
        const boardId = boards.get(input.board_id ?? before?.board_id ?? (matrixGroupId ? one('SELECT board_id FROM status_groups WHERE id=? AND project_id=?', matrixGroupId, activeProjectId())?.board_id : null), true).id;
        if (before && before.board_id !== boardId) throw appError('Punktu nie można przenieść do innej tablicy; utwórz kopię');
        if (!matrixGroupId && !id) matrixGroupId = asId(one('SELECT id FROM status_groups WHERE project_id=? AND board_id=? AND name=? COLLATE NOCASE AND active=1', activeProjectId(), boardId, clean(input.category) || 'General')?.id);
        const matrixScope = matrixGroupId ? statusMatrixScope(matrixGroupId, matrixSubgroupId) : null;
        if (matrixScope && matrixScope.group.board_id !== boardId) throw appError('Grupa nie należy do wybranej tablicy');
        if (!matrixGroupId) matrixSubgroupId = null;
        const requestedStatus = normalizeStatusWorkflow(input.status) || 'Never checked';
        const allowedStatuses = statusWorkflowValueSet();
        if (!allowedStatuses.has(requestedStatus)) throw appError('Nieprawidłowy status punktu');
        const statusChanged = Boolean(before && requestedStatus !== before.status);
        const blockers = unresolvedDependencies(requestedDependencies);
        const statusComment = clean(input.status_change_comment);
        if (statusComment.length > 3000) throw appError('Komentarz zmiany statusu może mieć maksymalnie 3000 znaków');
        const commentAlreadyAdded = Boolean(input.status_comment_already_added);
        const dependencyOverride = Boolean(statusChanged && blockers.length && requestedStatus !== 'Blocked');
        const manualBlock = Boolean(statusChanged && requestedStatus === 'Blocked' && !blockers.length);
        if (statusChanged && requestedStatus === 'NOK / Retest required' && !statusComment && !commentAlreadyAdded) throw appError('Ta zmiana statusu wymaga komentarza');
        if (dependencyOverride && !statusComment && !commentAlreadyAdded) throw appError('Pominięcie blokady zależności wymaga komentarza');
        if (manualBlock && !statusComment && !commentAlreadyAdded) throw appError('Status „Zablokowany” wymaga niespełnionej zależności albo komentarza z przyczyną blokady');
        let effectiveStatus = requestedStatus;
        let overrideFlag = Number(before?.dependency_override || 0);
        if (blockers.length) {
          if (dependencyOverride) overrideFlag = 1;
          else if (requestedStatus === 'Blocked') overrideFlag = 0;
          else if (!overrideFlag) { effectiveStatus = 'Blocked'; overrideFlag = 0; }
        } else {
          overrideFlag = 0;
          if (before?.status === 'Blocked' && !Number(before.dependency_override) && (before.dependency_refs || []).length && requestedStatus === 'Blocked') effectiveStatus = 'Ready to test';
        }
        const effectiveStatusChanged = Boolean(before && effectiveStatus !== before.status);
        const values = {
          project_id: activeProjectId(),
          controller_id: hierarchyScope.controller.id,
          controller_group_id: hierarchyScope.controller_group_id,
          function_group_id: selectedGroup?.id || null,
          function_group_element_id: elementId,
          function_group_subcategory_id: groupSubcategoryId,
          board_id: boardId,
          status_group_id: matrixGroupId,
          status_subgroup_id: matrixSubgroupId,
          station: scopeGroup?.path_label || selectedGroup?.name || clean(input.station), function_detail: defaultFunction || clean(input.function_detail) || before?.function_detail || matrixScope?.subgroup?.name || matrixScope?.group?.name || 'Element statusu',
          category: matrixScope?.group.name || clean(input.category) || before?.category || 'General', subcategory: matrixScope?.subgroup?.name || (Object.hasOwn(input, 'subcategory') ? clean(input.subcategory) : before?.subcategory || ''), milestone: '',
          criticality: clean(input.criticality) || 'Medium', responsible_user_id: ownerId, responsible: userName(ownerId),
          status: effectiveStatus, dependency_override: overrideFlag, checked_by: clean(input.checked_by), checked_on: nullableDate(input.checked_on),
          current_note: clean(input.current_note), evidence_link: clean(input.evidence_link)
        };
        if (!values.function_detail) throw appError('Pole „Test / funkcja” jest wymagane');
        if (matrixGroupId) for (const column of applicableStatusColumns(matrixGroupId, matrixSubgroupId).filter(column => column.field_type === 'status')) {
          const allowed = stateSets.values(column.state_set_id);
          const explicit = !id && input.matrix_values && Object.hasOwn(input.matrix_values, column.id) ? clean(input.matrix_values[column.id]) : '';
          if (explicit && !allowed.has(normalizeStatusWorkflow(explicit))) throw appError(`Stan w polu „${column.name}” nie należy do przypisanego zestawu`);
          if ((!id || effectiveStatusChanged) && !explicit && !allowed.has(effectiveStatus)) throw appError(`Stan początkowy nie pasuje do zestawu pola „${column.name}”. Wybierz inny stan.`);
        }

        assertDependencyTransition('status', before?.status || null, values.status, requestedDependencies, dependencyOverride);
        if (id) values.test_id = before.test_id;
        if (id && before.function_group_id !== values.function_group_id) values.function_group_check_id = null;
        ensureDuplicateChanged('status', input.duplicate_source_id, { ...values, responsible_user_ids: ownerIds, dependency_refs: requestedDependencies, requirement_ids: input.requirement_ids || [], links: input.links || [] });
        let recordId = id;
        if (id) updateRecord('status_items', id, values, Object.keys(values));
        else {
          values.test_id = nextProjectIdentifier('status', 'ST', 'status_items', 'test_id');
          recordId = insertRecord('status_items', { ...values, created_by: currentUser.id });
        }
        if (effectiveStatusChanged) db.prepare("UPDATE status_items SET progress_updated_at=strftime('%Y-%m-%d %H:%M:%f','now'),progress_updated_by=? WHERE id=? AND project_id=?").run(currentUser.id, recordId, activeProjectId());
        ensureStatusCells(recordId, matrixGroupId, matrixSubgroupId, effectiveStatus, currentUser.id);
        if (!id && input.matrix_values && typeof input.matrix_values === 'object' && matrixGroupId) {
          const columns = applicableStatusColumns(matrixGroupId, matrixSubgroupId);
          const duplicate=input.duplicate_source_id?baseSnapshot('status',asId(input.duplicate_source_id)):null;
          const upsertCell = db.prepare(`INSERT INTO status_cell_values(status_item_id,column_id,value,updated_by,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)
            ON CONFLICT(status_item_id,column_id) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`);
          for (const column of columns) {
            if (!Object.hasOwn(input.matrix_values, column.id)) continue;
            let cellValue = clean(input.matrix_values[column.id]);
            if(cellValue==='Blocked'&&duplicate?.automatic_cell_blocks?.[column.id])cellValue=duplicate.automatic_cell_blocks[column.id].previous_value;
            if (column.field_type === 'status') cellValue = stateSets.values(column.state_set_id).has(normalizeStatusWorkflow(cellValue)) ? normalizeStatusWorkflow(cellValue) : effectiveStatus;
            else cellValue = cellValue.slice(0, 4000);
            upsertCell.run(recordId, column.id, cellValue, currentUser.id);
          }
        }
        if (effectiveStatusChanged && matrixGroupId) {
          const statusColumnIds = applicableStatusColumns(matrixGroupId, matrixSubgroupId).filter(column => column.field_type === 'status').map(column => column.id);
          if (statusColumnIds.length) db.prepare(`UPDATE status_cell_values SET value=?,updated_by=?,updated_at=CURRENT_TIMESTAMP,dependency_blocked=0,dependency_previous_value=''
            WHERE status_item_id=? AND column_id IN (${statusColumnIds.map(() => '?').join(',')})`).run(effectiveStatus, currentUser.id, recordId, ...statusColumnIds);
        }
        if (!id && matrixGroupId && !blockers.length) db.prepare('UPDATE status_items SET status=? WHERE id=?').run(aggregateMatrixStatus(recordId, effectiveStatus), recordId);
        syncStatusIdentity(recordId);
        const savedOwners = !id || ownerInputProvided ? saveStatusAssignees(recordId, ownerIds) : ownerIds;
        const primaryOwner = savedOwners[0] || null;
        db.prepare('UPDATE status_items SET responsible_user_id=?,responsible=? WHERE id=? AND project_id=?').run(primaryOwner, userName(primaryOwner), recordId, activeProjectId());
        setMentions('status', recordId, []);
        const conditionsRow=one('SELECT * FROM status_items WHERE id=? AND project_id=?',recordId,activeProjectId());
        executionConditions.captureExplicit(conditionsRow,input);
        executionConditions.apply(conditionsRow,currentUser,{initialize:!id});
        const conditionValues=statusCellValues(recordId);
        for(const field of applicableStatusColumns(conditionsRow.status_group_id,conditionsRow.status_subgroup_id)) if(!before||conditionValues[field.id]!==before.matrix_values?.[field.id])executionConditions.assertCell(conditionsRow,field,conditionValues[field.id],conditionValues,v=>dependencyComplete('status',v),before?.matrix_values||{});
        executionConditions.synchronizeCells(conditionsRow,currentUser);
        if (Array.isArray(input.links)) setEntityLinks('status', recordId, input.links, currentUser);
        const after = baseSnapshot('status', recordId);
        writeAudit('status', recordId, id ? 'update' : 'create', currentUser, before, after);
        if (statusChanged && statusComment) {
          const dependencyTypes = { status: 'Status', task: 'Zadanie', point: 'Otwarty punkt' };
          const dependencyContext = dependencyOverride ? `\nWymagane niespełnione zależności:\n${blockers.map(item => `• ${dependencyTypes[item.entity_type] || item.entity_type}: ${item.title}; obszar: ${item.controller_path || item.controller_label || item.controller || 'cały projekt'}; status: ${item.status}`).join('\n')}` : '';
          const context = dependencyOverride ? `Ręczne pominięcie blokady zależności przy zmianie statusu na „${workflowLabel(requestedStatus, 'status')}”` : `Komentarz dodany ze względu na zmianę statusu na „${workflowLabel(requestedStatus, 'status')}”`;
          addComment({ entity_type: 'status', entity_id: recordId, content: `${context}:${dependencyContext}\n${statusComment}` }, currentUser);
        }
        refreshDependentStatusItems('status', recordId, currentUser);
        return statusRows('all', currentUser, true, recordId)[0];
      },currentUser);
    },
    batchUpdateStatus(input, currentUser) {
      const items = Array.isArray(input.items) ? input.items : [];
      if (!items.length) throw appError('Brak punktów do zapisania');
      if (items.length > 1000) throw appError('Jednorazowo można zapisać maksymalnie 1000 punktów');
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = items.map(item => {
          const recordId = asId(item.id);
          if (!recordId) throw appError('Każdy punkt musi mieć identyfikator');
          return this.saveStatus(recordId, item, currentUser);
        });
        db.exec('COMMIT');
        return saved;
      } catch (error) {
        db.exec('ROLLBACK');
        if(error.statusConditionFailure)logStatusConditions('operation_rejected',currentUser,error.statusConditionFailure);
        throw error;
      }
    },
    bulkCreateStatus(input, currentUser) {
      const requestedItems = Array.isArray(input.items) ? input.items : null;
      if (requestedItems && requestedItems.length > 500) throw appError('Jednorazowo można utworzyć maksymalnie 500 punktów statusu');
      const items = requestedItems
        ? requestedItems.map(item => ({ function_detail: clean(item?.function_detail), matrix_values: item?.matrix_values && typeof item.matrix_values === 'object' ? item.matrix_values : {} })).filter(item => item.function_detail || Object.values(item.matrix_values).some(value => clean(value)))
        : (Array.isArray(input.names) ? input.names : String(input.names || '').split(/\r?\n/)).map(value => ({ function_detail: clean(value), matrix_values: {} })).filter(item => item.function_detail).slice(0, 500);
      if (!items.length) throw appError('Dodaj co najmniej jeden punkt statusu');
      const common = { ...input }; delete common.names; delete common.items; delete common.id;
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = items.map(item => this.saveStatus(null, { ...common, ...item }, currentUser));
        db.exec('COMMIT');
        return { created: saved.length, items: saved };
      } catch (error) { db.exec('ROLLBACK');if(error.statusConditionFailure)logStatusConditions('operation_rejected',currentUser,error.statusConditionFailure);throw error; }
    },
    deleteStatus(id, currentUser) {
      if (!['system_admin', 'project_admin', 'moderator'].includes(currentUser.role)) throw appError('Nie możesz usunąć tego punktu statusu', 403);
      const before = baseSnapshot('status', id); if (!before) throw appError('Nie znaleziono punktu statusu', 404);
      boards.get(before.board_id, true);
      notifyManagerDeletion('status', before, currentUser);
      removeWithAudit('status', id, currentUser);
    },

    tasks(code, currentUser) { return taskRows(code, currentUser); },
    taskImages(taskId) { return taskImageRows(taskId); },
    taskImageContent(imageId, contentToken) {
      const row = one(`SELECT ti.id,ti.task_id,ti.filename,ti.mime_type,ti.byte_size,ti.image_data
        FROM task_images ti JOIN tasks t ON t.id=ti.task_id AND t.project_id=ti.project_id
        WHERE ti.id=? AND ti.project_id=? AND ti.content_token=?`, asId(imageId), activeProjectId(), clean(contentToken));
      if (!row) throw appError('Nie znaleziono zdjęcia', 404);
      return row;
    },
    saveTaskImage(taskId, input, currentUser) {
      const task = one('SELECT * FROM tasks WHERE id=? AND project_id=?', asId(taskId), activeProjectId());
      if (!task) throw appError('Nie znaleziono zadania', 404);
      assertEntityEditable('task', task.id, currentUser);
      const mimeType = clean(input.mime_type).toLowerCase();
      if (!['image/webp', 'image/jpeg', 'image/png'].includes(mimeType)) throw appError('Dozwolone są zdjęcia WebP, JPEG i PNG');
      const encoded = clean(input.data_base64);
      if (!encoded || encoded.length > 1_250_000 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) throw appError('Nieprawidłowe dane zdjęcia');
      const imageData = Buffer.from(encoded, 'base64');
      if (!imageData.length || imageData.length > 900_000) throw appError('Zdjęcie po kompresji może mieć maksymalnie 900 KB');
      if (!validImageSignature(imageData, mimeType)) throw appError('Zawartość pliku nie odpowiada formatowi zdjęcia');
      const width = Math.trunc(Number(input.width)); const height = Math.trunc(Number(input.height));
      if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1 || width > 10000 || height > 10000) throw appError('Nieprawidłowe wymiary zdjęcia');
      const count = Number(one('SELECT COUNT(*) count FROM task_images WHERE project_id=? AND task_id=?', activeProjectId(), task.id)?.count || 0);
      if (count >= 12) throw appError('Do jednego zadania można dodać maksymalnie 12 zdjęć');
      const extension = mimeType === 'image/png' ? '.png' : mimeType === 'image/jpeg' ? '.jpg' : '.webp';
      let filename = clean(input.filename).replace(/[\\/\x00-\x1f\x7f]/g, '_').slice(0, 120);
      if (!filename) filename = `zdjecie-${Date.now()}${extension}`;
      if (!filename.toLowerCase().endsWith(extension)) filename = `${filename.replace(/\.[^.]+$/, '')}${extension}`;
      const imageId = insertRecord('task_images', { project_id: activeProjectId(), task_id: task.id, filename, content_token: randomBytes(12).toString('hex'), mime_type: mimeType, byte_size: imageData.length, width, height, image_data: imageData, created_by: currentUser.id });
      writeAuditChanges('task', task.id, currentUser, { task_images: { from: null, to: `Dodano zdjęcie: ${filename}` } });
      return taskImageRows(task.id).find(row => row.id === imageId);
    },
    deleteTaskImage(imageId, currentUser) {
      const image = one(`SELECT ti.* FROM task_images ti JOIN tasks t ON t.id=ti.task_id AND t.project_id=ti.project_id
        WHERE ti.id=? AND ti.project_id=?`, asId(imageId), activeProjectId());
      if (!image) throw appError('Nie znaleziono zdjęcia', 404);
      assertEntityEditable('task', image.task_id, currentUser);
      db.prepare('DELETE FROM task_images WHERE id=? AND project_id=?').run(image.id, activeProjectId());
      writeAuditChanges('task', image.task_id, currentUser, { task_images: { from: `Usunięto zdjęcie: ${image.filename}`, to: null } });
      return { deleted: true, id: image.id, task_id: image.task_id };
    },
    saveTask(id, input, currentUser) {
      return workRecordWrite(() => {
        const before = id ? baseSnapshot('task', id) : null;
        if (id && !before) throw appError('Nie znaleziono zadania', 404);
        assertEntityEditable('task', id, currentUser);
        assertFresh('task', id, input.updated_at);
        const checklist = Array.isArray(input.checklist) ? input.checklist : before?.checklist || [];
        const requestedDependencies = Array.isArray(input.dependency_refs) && (input.dependency_refs.length || !Array.isArray(input.dependency_task_ids)) ? input.dependency_refs
          : Array.isArray(input.dependency_task_ids) ? input.dependency_task_ids.map(entity_id => ({ entity_type: 'task', entity_id }))
            : before?.dependency_refs || [];
        if (id) validateEntityDependencies('task', id, requestedDependencies);
        const hierarchyScope = resolveHierarchyTarget(input, before);
        const scopeGroupId = hierarchyScope.controller_group_id;
        const targetController = hierarchyScope.controller;
        const requestedDirect = Array.isArray(input.direct_assignee_user_ids) ? input.direct_assignee_user_ids
          : Array.isArray(input.assignee_user_ids) ? input.assignee_user_ids
            : asId(input.owner_user_id) ? [asId(input.owner_user_id)] : before?.direct_assignee_user_ids || [];
        const directUserIds = [...new Set(requestedDirect.map(asId).filter(Boolean))];
        const checklistUserIds = checklist.map(item => asId(item.owner_user_id)).filter(Boolean);
        const ownerId = directUserIds[0] || checklistUserIds[0] || null;
        const groupId = scopeGroupId ? null : asId(input.function_group_id);
        const elementId = scopeGroupId ? null : asId(input.function_group_element_id);
        const otherObject = scopeGroupId ? '' : clean(input.other_object);
        if (groupId && otherObject) throw appError('Wybierz grupę funkcyjną albo wpisz pole „Inne”, nie oba');
        if (elementId && !groupId) throw appError('Element wymaga wybranej grupy funkcyjnej');
        if (groupId) {
          const group = functionGroup(groupId);
          if (Number(group.controller_id) !== Number(targetController.id)) throw appError('Grupa funkcyjna nie należy do wybranego sterownika');
          if (elementId && !one('SELECT 1 FROM function_group_elements WHERE id=? AND function_group_id=?', elementId, group.id)) throw appError('Element nie należy do wybranej grupy');
        }
        const recurrenceEnabled = Object.hasOwn(input, 'recurrence_enabled')
          ? Number(input.recurrence_enabled) !== 0
          : Number(Object.hasOwn(input, 'recurrence_interval') ? input.recurrence_interval : before?.recurrence_interval || 0) > 0;
        const requestedRecurrenceInterval = Number(Object.hasOwn(input, 'recurrence_interval') ? input.recurrence_interval : before?.recurrence_interval || 1);
        if (recurrenceEnabled && (!Number.isInteger(requestedRecurrenceInterval) || requestedRecurrenceInterval < 1 || requestedRecurrenceInterval > 3650)) throw appError('Czas cyklu musi być liczbą całkowitą w zakresie 1–3650');
        const recurrenceInterval = recurrenceEnabled ? Math.trunc(requestedRecurrenceInterval) : 0;
        const recurrenceUnit = ['days', 'weeks', 'months'].includes(clean(input.recurrence_unit)) ? clean(input.recurrence_unit) : before?.recurrence_unit || 'days';
        const taskStatus = clean(input.status) || 'To do';
        if (!TASK_STATUS_VALUE_SET.has(taskStatus)) throw appError('Nieprawidłowy status zadania');
        const taskStatusChanged = !before || before.status !== taskStatus;
        const taskStatusComment = clean(input.status_change_comment);
        const priority = clean(input.priority) || 'Medium';
        if (!PRIORITY_VALUE_SET.has(priority)) throw appError('Nieprawidłowy priorytet zadania');
        const scopeChecklist = Array.isArray(input.scope_checklist) ? input.scope_checklist : before?.controller_group_id === scopeGroupId ? before.scope_checklist : undefined;
        if (taskStatusComment.length > 3000) throw appError('Komentarz zmiany statusu może mieć maksymalnie 3000 znaków');
        if (taskStatusChanged && requiresStatusComment('task', taskStatus) && !taskStatusComment) throw appError('Status „Zablokowane” i „NOK / wymagany retest” wymaga komentarza z przyczyną');
        const values = {
          project_id: activeProjectId(), controller_id: targetController.id, controller_group_id: scopeGroupId, title: clean(input.title), description: clean(input.description), station: clean(input.station),
          function_group_id: groupId, function_group_element_id: elementId, other_object: otherObject,
          priority, owner_user_id: ownerId, owner: userName(ownerId), status: taskStatus,
          start_date: nullableDate(input.start_date), due_date: nullableDate(input.due_date), category: clean(input.category), subcategory: clean(input.subcategory),
          info_link: clean(input.info_link), linked_entity_type: clean(input.linked_entity_type), linked_entity_id: asId(input.linked_entity_id), linked_test_id: null,
          recurrence_interval: recurrenceInterval, recurrence_unit: recurrenceUnit, recurrence_next_task_id: asId(before?.recurrence_next_task_id)
        };
        if (!values.title) throw appError('Tytuł zadania jest wymagany');
        assertDependencyTransition('task', before?.status || null, values.status, requestedDependencies);
        ensureDuplicateChanged('task', input.duplicate_source_id, { ...values, direct_assignee_user_ids: directUserIds, checklist, scope_checklist: input.scope_checklist || [], dependency_refs: requestedDependencies, requirement_ids: input.requirement_ids || [], links: input.links || [] });
        let recordId = id;
        if (id) updateRecord('tasks', id, values, Object.keys(values));
        else recordId = insertRecord('tasks', { ...values, created_by: currentUser.id });
        saveChecklist(recordId, checklist);
        saveTaskScopeChecklist(recordId, scopeGroupId, scopeChecklist);
        const allAssignees = saveTaskAssignees(recordId, directUserIds, checklist);
        const primaryOwner = allAssignees[0] || null;
        db.prepare('UPDATE tasks SET owner_user_id=?,owner=? WHERE id=? AND project_id=?').run(primaryOwner, userName(primaryOwner), recordId, activeProjectId());
        setMentions('task', recordId, []);
        setEntityRequirements('task', recordId, input.requirement_ids);
        if (Array.isArray(input.links)) setEntityLinks('task', recordId, input.links, currentUser);
        setEntityDependencies('task', recordId, requestedDependencies, currentUser);
        const after = baseSnapshot('task', recordId);
        writeAudit('task', recordId, id ? 'update' : 'create', currentUser, before, after);
        if (taskStatusChanged && taskStatusComment) addComment({ entity_type: 'task', entity_id: recordId, content: `Komentarz dodany ze względu na zmianę statusu zadania na „${workflowLabel(taskStatus, 'task')}”:\n${taskStatusComment}` }, currentUser);
        refreshDependentStatusItems('task', recordId, currentUser);
        const previousAssignees = before ? [...(before.direct_assignee_user_ids || []), ...(before.checklist || []).map(item => item.owner_user_id).filter(Boolean)] : [];
        notifyNewTaskAssignees(recordId, previousAssignees, allAssignees, currentUser);
        if (before && before.status !== 'Done' && values.status === 'Done' && recurrenceInterval > 0 && !asId(before.recurrence_next_task_id)) {
          const nextTask = this.saveTask(null, {
            hierarchy_target: scopeGroupId ? `group:${scopeGroupId}` : `controller:${targetController.code}`,
            title: values.title, description: values.description, info_link: values.info_link,
            direct_assignee_user_ids: directUserIds,
            checklist: after.checklist.map(item => ({ ...item, done: false })),
            scope_checklist: after.scope_checklist.map(item => ({ ...item, done: false })),
            function_group_id: groupId, function_group_element_id: elementId, other_object: otherObject,
            status: 'To do', priority: values.priority, start_date: null,
            due_date: recurringDueDate(values.due_date || new Date().toISOString().slice(0, 10), recurrenceInterval, recurrenceUnit),
            category: values.category, subcategory: values.subcategory,
            requirement_ids: after.requirement_ids,
            dependency_refs: after.dependency_refs,
            links: after.links,
            recurrence_enabled: 1, recurrence_interval: recurrenceInterval, recurrence_unit: recurrenceUnit
          }, currentUser);
          db.prepare("UPDATE tasks SET recurrence_next_task_id=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=? AND project_id=?").run(nextTask.id, recordId, activeProjectId());
        }
        const row = one(`SELECT t.*,c.code controller,creator.display_name created_by_name,owner.display_name owner_name FROM tasks t JOIN controllers c ON c.id=t.controller_id LEFT JOIN users creator ON creator.id=t.created_by LEFT JOIN users owner ON owner.id=t.owner_user_id WHERE t.id=?`, recordId);
        return decorateTask(attachControllerMeta(row), currentUser);
      });
    },
    deleteTask(id, currentUser) {
      return workRecordWrite(() => {
        const task = one('SELECT * FROM tasks WHERE id=? AND project_id=?', id, activeProjectId());
        if (!task) throw appError('Nie znaleziono zadania', 404);
        if (!canDeleteTask(task, currentUser)) throw appError('Nie możesz usunąć tego zadania', 403);
        assertEntityEditable('task', id, currentUser);
        notifyManagerDeletion('task', baseSnapshot('task', id), currentUser);
        removeWithAudit('task', id, currentUser);
      });
    },
    skipRecurringTask(id, currentUser) {
      const before = baseSnapshot('task', asId(id));
      if (!before) throw appError('Nie znaleziono zadania', 404);
      assertEntityEditable('task', id, currentUser);
      if (!canDeleteTask(before, currentUser)) throw appError('Nie możesz pominąć tego zadania — wymagane jest prawo do jego usunięcia', 403);
      if (Number(before.recurrence_interval || 0) < 1) throw appError('To zadanie nie jest zadaniem cyklicznym');
      if (before.status === 'Done') throw appError('Ukończonego wystąpienia nie można pominąć');
      const controllerCode = one('SELECT code FROM controllers WHERE id=? AND project_id=?', before.controller_id, activeProjectId())?.code;
      db.exec('BEGIN IMMEDIATE');
      try {
        const next = this.saveTask(null, {
          hierarchy_target: before.controller_group_id ? `group:${before.controller_group_id}` : `controller:${controllerCode}`,
          title: before.title, description: before.description, info_link: before.info_link,
          direct_assignee_user_ids: before.direct_assignee_user_ids || [],
          checklist: (before.checklist || []).map(item => ({ ...item, done: false })),
          scope_checklist: (before.scope_checklist || []).map(item => ({ ...item, done: false })),
          function_group_id: before.function_group_id, function_group_element_id: before.function_group_element_id, other_object: before.other_object,
          status: 'To do', priority: before.priority, start_date: null,
          due_date: recurringDueDate(before.due_date || new Date().toISOString().slice(0, 10), before.recurrence_interval, before.recurrence_unit),
          category: before.category, subcategory: before.subcategory, requirement_ids: before.requirement_ids || [],
          dependency_refs: before.dependency_refs || [], links: before.links || [], recurrence_enabled: 1,
          recurrence_interval: before.recurrence_interval, recurrence_unit: before.recurrence_unit
        }, currentUser);
        writeAuditChanges('task', id, currentUser, { recurrence_skipped: { from: before.due_date, to: next.due_date } }, before);
        this.deleteTask(id, currentUser);
        db.exec('COMMIT');
        return next;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },

    points(code, currentUser) { return pointRows(code, currentUser); },
    savePoint(id, input, currentUser) {
      return workRecordWrite(() => {
        const before = id ? baseSnapshot('point', id) : null;
        if (id && !before) throw appError('Nie znaleziono otwartego punktu', 404);
        assertEntityEditable('point', id, currentUser);
        assertFresh('point', id, input.updated_at);
        const requestedDependencies = Array.isArray(input.dependency_refs) ? input.dependency_refs : before?.dependency_refs || [];
        if (id) validateEntityDependencies('point', id, requestedDependencies);
        const ownerId = asId(input.owner_user_id);
        if (ownerId && !one(`SELECT 1 FROM users u JOIN project_memberships pm ON pm.user_id=u.id
          WHERE u.id=? AND u.active=1 AND pm.project_id=? AND pm.active=1`, ownerId, activeProjectId())) throw appError('Odpowiedzialny musi być aktywnym użytkownikiem projektu');
        const pointStatus = clean(input.status) || 'Open', priority = clean(input.priority) || 'Medium';
        if (!POINT_STATUS_VALUE_SET.has(pointStatus)) throw appError('Nieprawidłowy status otwartego punktu');
        if (!PRIORITY_VALUE_SET.has(priority)) throw appError('Nieprawidłowy priorytet otwartego punktu');
        const configuredDefaultDays = Number(one("SELECT value FROM settings WHERE project_id=? AND key='default_reminder_days'", activeProjectId())?.value);
        const defaultDays = Number.isFinite(configuredDefaultDays) ? Math.max(1, Math.min(3650, configuredDefaultDays)) : 14;
        const defaultReminder = new Date();
        defaultReminder.setUTCDate(defaultReminder.getUTCDate() + defaultDays);
        const hierarchyScope = resolveHierarchyTarget(input, before);
        const values = {
          project_id: activeProjectId(), controller_id: hierarchyScope.controller.id, controller_group_id: hierarchyScope.controller_group_id, title: clean(input.title), description: clean(input.description),
          impact: clean(input.impact), priority, owner_user_id: ownerId, owner: userName(ownerId),
          status: pointStatus, waiting_for: clean(input.waiting_for), next_action: clean(input.next_action),
          start_date: nullableDate(input.start_date), due_date: nullableDate(input.due_date),
          reminder_date: Object.hasOwn(input, 'reminder_date') ? nullableDate(input.reminder_date) : id ? before.reminder_date : defaultReminder.toISOString().slice(0, 10),
          category: clean(input.category), subcategory: clean(input.subcategory), info_link: clean(input.info_link),
          linked_entity_type: clean(input.linked_entity_type), linked_entity_id: asId(input.linked_entity_id), linked_test_id: null
        };
        if (!values.title) throw appError('Temat otwartego punktu jest wymagany');
        assertDependencyTransition('point', before?.status || null, values.status, requestedDependencies);
        if (id) values.issue_id = before.issue_id;
        ensureDuplicateChanged('point', input.duplicate_source_id, { ...values, dependency_refs: requestedDependencies, requirement_ids: input.requirement_ids || [], links: input.links || [] });
        let recordId = id;
        if (id) updateRecord('open_points', id, values, Object.keys(values));
        else {
          values.issue_id = nextProjectIdentifier('point', 'OP', 'open_points', 'issue_id');
          recordId = insertRecord('open_points', { ...values, created_by: currentUser.id });
        }
        setMentions('point', recordId, input.mentioned_user_ids);
        setEntityRequirements('point', recordId, input.requirement_ids);
        if (Array.isArray(input.links)) setEntityLinks('point', recordId, input.links, currentUser);
        setEntityDependencies('point', recordId, requestedDependencies, currentUser);
        syncExternalDependencyForPoint(recordId, currentUser);
        const after = baseSnapshot('point', recordId);
        writeAudit('point', recordId, id ? 'update' : 'create', currentUser, before, after);
        refreshDependentStatusItems('point', recordId, currentUser);
        const row = one(`SELECT p.*,c.code controller,creator.display_name created_by_name,owner.display_name owner_name FROM open_points p JOIN controllers c ON c.id=p.controller_id LEFT JOIN users creator ON creator.id=p.created_by LEFT JOIN users owner ON owner.id=p.owner_user_id WHERE p.id=?`, recordId);
        return decoratePoint(attachControllerMeta(row), currentUser);
      });
    },
    deletePoint(id, currentUser) {
      return workRecordWrite(() => {
        const point = one('SELECT * FROM open_points WHERE id=? AND project_id=?', id, activeProjectId());
        if (!point) throw appError('Nie znaleziono otwartego punktu', 404);
        if (!canDeletePoint(point, currentUser)) throw appError('Nie możesz usunąć tego otwartego punktu', 403);
        assertEntityEditable('point', id, currentUser);
        notifyManagerDeletion('point', baseSnapshot('point', id), currentUser);
        removeWithAudit('point', id, currentUser);
      });
    },

    notes(code, from, to, currentUser) { return noteRows(code, from, to, currentUser); },
    saveNote(id, input, currentUser) {
      return workRecordWrite(() => {
        const before = id ? baseSnapshot('note', id) : null;
        if (id && !before) throw appError('Nie znaleziono notatki', 404);
        if (id && !(before.created_by === currentUser.id || ['system_admin', 'project_admin', 'moderator'].includes(currentUser.role))) throw appError('Przekazanie może edytować wyłącznie autor lub manager projektu', 403);
        assertFresh('note', id, input.updated_at);
        const hierarchyTarget = clean(input.hierarchy_target);
        let controllerId = null; let controllerGroupId = null;
        if (hierarchyTarget && hierarchyTarget !== 'all') {
          if (hierarchyTarget.startsWith('group:')) {
            controllerGroupId = asId(hierarchyTarget.slice(6));
            if (!one('SELECT 1 FROM controller_groups WHERE id=? AND project_id=? AND active=1', controllerGroupId, activeProjectId())) throw appError('Wybrany obszar nie należy do projektu');
          } else {
            const selected = controller(hierarchyTarget.replace(/^controller:/, '') || input.controller);
            controllerId = selected.id;
          }
        } else if (!hierarchyTarget && input.controller) controllerId = controller(input.controller).id;
        const requestedSections = Array.isArray(input.sections) ? input.sections : [{
          information_type: clean(input.type) || 'Aktualizacja',
          content: clean(input.content),
          scopes: hierarchyTarget === 'all' || (!hierarchyTarget && !input.controller)
            ? [{ scope_type: 'project', scope_id: 0 }]
            : hierarchyTarget.startsWith('group:')
              ? [{ scope_type: 'group', scope_id: asId(hierarchyTarget.slice(6)) }]
              : [{ scope_type: 'controller', scope_id: controllerId || controller(hierarchyTarget.replace(/^controller:/, '') || input.controller).id }],
          links: input.links || []
        }];
        const firstContent = clean(requestedSections.find(section => clean(section.content))?.content);
        if (!firstContent) throw appError('Przekazanie statusu musi zawierać treść');
        const values = {
          project_id: activeProjectId(), controller_id: controllerId, controller_group_id: controllerGroupId, note_date: nullableDate(input.note_date) || new Date().toISOString().slice(0, 10),
          shift: clean(input.shift) || 'Dzień', type: 'Przekazanie statusu', title: clean(input.title) || `Przekazanie · ${clean(input.shift) || 'Dzień'}`, content: firstContent,
          linked_task_id: null, linked_status_id: null, linked_point_id: null
        };
        let recordId = id;
        if (id) updateRecord('daily_notes', id, values, Object.keys(values));
        else recordId = insertRecord('daily_notes', { ...values, author: currentUser.display_name, created_by: currentUser.id });
        setMentions('note', recordId, input.mentioned_user_ids);
        saveNoteSections(recordId, requestedSections, currentUser);
        const savedSections = noteSectionRows(recordId);
        const globalRecipients = new Set((Array.isArray(input.mentioned_user_ids) ? input.mentioned_user_ids : []).map(asId).filter(Boolean));
        const sectionAssignments = new Map();
        savedSections.forEach((section, index) => section.recipient_user_ids.forEach(userId => {
          if (!sectionAssignments.has(Number(userId))) sectionAssignments.set(Number(userId), []);
          sectionAssignments.get(Number(userId)).push(`${index + 1}. ${section.information_type}`);
        }));
        const recipients = new Set([...globalRecipients, ...sectionAssignments.keys()]);
        recipients.delete(Number(currentUser.id));
        recipients.forEach(userId => createNotification(userId, 'mention', 'note', recordId,
          `${id ? 'Zaktualizowano' : 'Dodano'} przekazanie statusu: ${values.title}`,
          globalRecipients.has(userId) ? 'Zwrócono Twoją uwagę na wszystkie informacje w tym przekazaniu.' : `Dotyczy informacji: ${sectionAssignments.get(userId).join(', ')}.`));
        const after = baseSnapshot('note', recordId);
        writeAudit('note', recordId, id ? 'update' : 'create', currentUser, before, after);
        const row = one(`SELECT n.*,c.code controller,creator.display_name created_by_name FROM daily_notes n LEFT JOIN controllers c ON c.id=n.controller_id LEFT JOIN users creator ON creator.id=n.created_by WHERE n.id=?`, recordId);
        return decorateNote(row, currentUser);
      });
    },
    deleteNote(id, currentUser) {
      const note = one('SELECT * FROM daily_notes WHERE id=? AND project_id=?', id, activeProjectId());
      if (!note) throw appError('Nie znaleziono notatki', 404);
      if (!(['system_admin', 'project_admin', 'moderator'].includes(currentUser.role) || note.created_by === currentUser.id)) throw appError('Nie możesz usunąć tej notatki', 403);
      removeWithAudit('note', id, currentUser);
    },

    goals(code, currentUser) { return goalRows(code, currentUser); },
    saveGoal(id, input, currentUser) {
      return workRecordWrite(() => {
        const before = id ? baseSnapshot('goal', id) : null;
        if (id && !before) throw appError('Nie znaleziono kamienia milowego', 404);
        assertEntityEditable('goal', id, currentUser);
        assertFresh('goal', id, input.updated_at);
        const hierarchyScope = resolveHierarchyTarget(input, before);
        const values = { project_id: activeProjectId(), controller_id: hierarchyScope.controller.id, controller_group_id: hierarchyScope.controller_group_id, title: clean(input.title), description: clean(input.description), status: clean(input.status) || 'Open', priority: clean(input.priority) || 'Medium', due_date: nullableDate(input.due_date) };
        if (!values.title) throw appError('Nazwa kamienia milowego jest wymagana');
        if (!GOAL_STATUS_VALUE_SET.has(values.status)) throw appError('Nieprawidłowy stan kamienia milowego');
        if (!PRIORITY_VALUE_SET.has(values.priority)) throw appError('Nieprawidłowy priorytet kamienia milowego');
        ensureDuplicateChanged('goal', input.duplicate_source_id, { ...values, links: input.links || [] });
        let recordId = id;
        if (id) updateRecord('goals', id, values, Object.keys(values));
        else recordId = insertRecord('goals', { ...values, created_by: currentUser.id });
        if (Array.isArray(input.links)) {
          for (const link of input.links) {
            if (!['status', 'task', 'point'].includes(link.entity_type) || !asId(link.entity_id)) continue;
            if (!one(`SELECT 1 FROM ${TABLES[link.entity_type]} WHERE id=? AND project_id=?`, asId(link.entity_id), activeProjectId())) throw appError('Powiązany element kamienia milowego nie należy do bieżącego projektu');
          }
          setEntityLinks('goal', recordId, input.links, currentUser);
        }
        const after = baseSnapshot('goal', recordId);
        writeAudit('goal', recordId, id ? 'update' : 'create', currentUser, before, after);
        return goalRows('all', currentUser).find(goal => goal.id === recordId);
      });
    },
    deleteGoal(id, currentUser) {
      return workRecordWrite(() => {
        if (!['system_admin', 'project_admin', 'moderator'].includes(currentUser.role)) throw appError('Nie możesz usunąć tego kamienia milowego', 403);
        const before = baseSnapshot('goal', id); if (!before) throw appError('Nie znaleziono kamienia milowego', 404);
        notifyManagerDeletion('goal', before, currentUser);
        removeWithAudit('goal', id, currentUser);
      });
    },

    audit(type, id, currentUser = null) {
      return all(`SELECT a.*,u.display_name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE a.project_id=? AND a.entity_type=? AND a.entity_id=? ORDER BY a.changed_at DESC,a.id DESC`, activeProjectId(), type, id)
        .map(row => {
          const changes = visibleAuditChanges(JSON.parse(row.changes_json || '{}'), type, id, currentUser);
          return { ...row, changes_json: JSON.stringify(changes), changes };
        }).filter(row => Object.keys(row.changes).length);
    },
    mySummary(currentUser) {
      const today = new Date().toISOString().slice(0, 10);
      const upcomingLimit = new Date(); upcomingLimit.setUTCDate(upcomingLimit.getUTCDate() + 13);
      const upcomingDate = upcomingLimit.toISOString().slice(0, 10);
      const selectedProjectId = activeProjectId();
      const accessibleProjects = all(`SELECT p.id,p.code,p.name,p.planner_color,p.planner_short_code,p.sort_order,pm.role
        FROM projects p JOIN project_memberships pm ON pm.project_id=p.id AND pm.user_id=?
        WHERE p.active=1 AND pm.active=1 ORDER BY p.sort_order,p.name`, currentUser.id);
      const plannedProjectIds = new Set(all(`SELECT DISTINCT pe.project_id FROM planner_entries pe JOIN projects p ON p.id=pe.project_id AND p.active=1
        JOIN project_memberships pm ON pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1
        WHERE pe.user_id=? AND pe.plan_date BETWEEN ? AND ?`, currentUser.id, today, upcomingDate).map(row => Number(row.project_id)));
      plannedProjectIds.add(selectedProjectId);
      const projectsInScope = accessibleProjects.filter(project => plannedProjectIds.has(Number(project.id)));
      const aggregate = { assigned_tasks: [], created_tasks: [], related_tasks: [], general_tasks: [], points: [], notes: [], statuses: [], status_updates: [], overdue_tasks: [], overdue_points: [], assigned_areas: [], planner: [], area_upcoming: { tasks: [], points: [], statuses: [] } };
      const annotate = (row, project) => ({ ...row, project_id: project.id, project_code: project.code, project_short_code: project.planner_short_code || String(project.code).slice(0, 6), project_name: project.name, project_color: project.planner_color || '#2563eb' });

      for (const project of projectsInScope) projectStorage.run(project.id, () => {
        const projectUser = { ...currentUser, role: currentUser.system_role === 'system_admin' ? 'system_admin' : project.role, current_project: project };
        const tasks = taskRows('all', projectUser);
        const points = pointRows('all', projectUser);
        const notes = noteRows('all', null, null, projectUser);
        const statuses = statusRows('all', projectUser);
        const completedStatuses = new Set(statusWorkflowRows().filter(item => Number(item.counts_as_done)).map(item => item.value));
        const mentioned = (type, id) => mentionIds(type, id).includes(currentUser.id);
        const directTask = row => row.direct_assignee_user_ids.includes(currentUser.id);
        const pendingSubtask = row => row.checklist.some(item => item.owner_user_id === currentUser.id && !item.done);
        const assignedTask = row => directTask(row) || pendingSubtask(row);
        const relatedTasks = tasks.filter(row => assignedTask(row) || row.created_by === currentUser.id);
        const plannerEntries = all(`SELECT pe.* FROM planner_entries pe WHERE pe.project_id=? AND pe.user_id=? AND pe.plan_date BETWEEN ? AND ? ORDER BY pe.plan_date,pe.id`, project.id, currentUser.id, today, upcomingDate);
        const areaGroups = [...new Set(plannerEntries.filter(row => row.transport_mode !== 'transport_only').map(row => row.controller_group_id).filter(Boolean))];
        const areaControllers = areaGroups.length ? all(`WITH RECURSIVE selected(id) AS (
          SELECT id FROM controller_groups WHERE project_id=? AND id IN (${areaGroups.map(() => '?').join(',')})
          UNION ALL SELECT cg.id FROM controller_groups cg JOIN selected s ON cg.parent_id=s.id
        ) SELECT DISTINCT c.id FROM controllers c WHERE c.project_id=? AND c.group_id IN (SELECT id FROM selected)`, project.id, ...areaGroups, project.id).map(row => row.id) : [];
        const areaControllerSet = new Set(areaControllers);
        const areaScopeCache = new Map();
        const itemInAreas = row => matchesHierarchyScope(row, areaControllerSet, areaScopeCache);
        const areaUpcomingTasks = tasks.filter(row => { const date = row.start_date || row.due_date; return itemInAreas(row) && row.status !== 'Done' && date && date >= today && date <= upcomingDate; });
        const areaUpcomingPoints = points.filter(row => { const date = row.start_date || row.due_date || row.reminder_date; return itemInAreas(row) && row.status !== 'Closed' && date && date >= today && date <= upcomingDate; });
        const areaUpcomingStatuses = statuses.filter(row => itemInAreas(row) && !completedStatuses.has(row.status));
        const minePoints = points.filter(row => row.owner_user_id === currentUser.id || row.created_by === currentUser.id || mentioned('point', row.id));
        const mineNotes = notes.filter(row => row.created_by === currentUser.id || mentioned('note', row.id));
        const mineStatuses = statuses.filter(row => row.responsible_user_ids.includes(currentUser.id) || row.created_by === currentUser.id);
        aggregate.assigned_tasks.push(...tasks.filter(assignedTask).map(row => annotate(row, project)));
        aggregate.created_tasks.push(...tasks.filter(row => row.created_by === currentUser.id).map(row => annotate(row, project)));
        aggregate.related_tasks.push(...relatedTasks.map(row => annotate(row, project)));
        aggregate.general_tasks.push(...tasks.filter(row => !row.assignee_user_ids.length && row.status !== 'Done').map(row => annotate(row, project)));
        aggregate.points.push(...minePoints.map(row => annotate(row, project)));
        aggregate.notes.push(...mineNotes.map(row => annotate(row, project)));
        aggregate.statuses.push(...mineStatuses.map(row => annotate({ ...row, is_complete: completedStatuses.has(row.status) }, project)));
        aggregate.status_updates.push(...all(`SELECT a.*,u.display_name user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE a.project_id=? AND a.entity_type='status' AND a.user_id=? ORDER BY a.changed_at DESC LIMIT 50`, project.id, currentUser.id).map(row => annotate(row, project)));
        aggregate.overdue_tasks.push(...tasks.filter(row => assignedTask(row) && row.status !== 'Done' && row.due_date && row.due_date < today).map(row => annotate(row, project)));
        aggregate.overdue_points.push(...minePoints.filter(row => row.status !== 'Closed' && ((row.due_date && row.due_date < today) || (row.reminder_date && row.reminder_date < today))).map(row => annotate(row, project)));
        const hierarchy = hierarchyData(project.id);
        aggregate.assigned_areas.push(...hierarchy.groups.filter(group => areaGroups.includes(group.id)).map(row => annotate(row, project)));
        aggregate.area_upcoming.tasks.push(...areaUpcomingTasks.map(row => annotate(row, project)));
        aggregate.area_upcoming.points.push(...areaUpcomingPoints.map(row => annotate(row, project)));
        aggregate.area_upcoming.statuses.push(...areaUpcomingStatuses.map(row => annotate(row, project)));

      });
      aggregate.planner = all(`SELECT pe.*,p.code project_code,p.name project_name,p.planner_short_code project_short_code,p.planner_color project_color,
        COALESCE(vehicle.code,'T') transport_code,COALESCE(vehicle.registration_number,'') vehicle_registration
        FROM planner_entries pe JOIN projects p ON p.id=pe.project_id LEFT JOIN planner_vehicles vehicle ON vehicle.id=pe.vehicle_id
        WHERE pe.user_id=? AND pe.plan_date BETWEEN ? AND ? AND (pe.transport_mode='transport_only' OR (p.active=1 AND EXISTS(
          SELECT 1 FROM project_memberships pm WHERE pm.project_id=pe.project_id AND pm.user_id=pe.user_id AND pm.active=1)))
        ORDER BY pe.plan_date,pe.activity_order,pe.id`, currentUser.id, today, upcomingDate).map(entry => ({
          ...entry, activity_type: entry.transport_mode === 'transport_only' ? 'transport' : 'work', is_current_project: Number(entry.project_id) === selectedProjectId
        }));
      const mine = {
        ...aggregate,
        planner_absences: all('SELECT * FROM system_absences WHERE user_id=? AND absence_date BETWEEN ? AND ? ORDER BY absence_date', currentUser.id, today, upcomingDate),
        planner_day_comments: all('SELECT * FROM planner_day_comments WHERE user_id=? AND plan_date BETWEEN ? AND ?', currentUser.id, today, upcomingDate),
        area_source: 'planner',
        projects_in_scope: projectsInScope.map(project => ({ id: project.id, code: project.code, planner_short_code: project.planner_short_code || String(project.code).slice(0, 6), name: project.name, planner_color: project.planner_color, selected: project.id === selectedProjectId }))
      };
      mine.metrics = {
        tasks_total: mine.related_tasks.length,
        tasks_done: mine.related_tasks.filter(row => row.status === 'Done').length,
        points_total: mine.points.length,
        points_closed: mine.points.filter(row => row.status === 'Closed').length,
        notes_total: mine.notes.length,
        notes_created: mine.notes.filter(row => row.created_by === currentUser.id).length,
        notes_mentions: mine.notes.filter(row => row.created_by !== currentUser.id).length,
        status_total: mine.statuses.length,
        status_done: mine.statuses.filter(row => row.is_complete).length,
        status_updates: mine.status_updates.length
      };
      return mine;
    },
    navigationCounts(currentUser) {
      return {
        announcements: announcementRows(currentUser).length,
        status: Number(one('SELECT COUNT(*) count FROM status_items WHERE project_id=? AND board_id IN (SELECT id FROM status_boards WHERE active=1)', activeProjectId())?.count || 0),
        tasks: Number(one("SELECT COUNT(*) count FROM tasks WHERE project_id=? AND status!='Done'", activeProjectId())?.count || 0),
        goals: Number(one("SELECT COUNT(*) count FROM goals WHERE project_id=? AND status!='Done'", activeProjectId())?.count || 0),
        points: Number(one("SELECT COUNT(*) count FROM open_points WHERE project_id=? AND status!='Closed'", activeProjectId())?.count || 0),
        notes: Number(one('SELECT COUNT(*) count FROM daily_notes WHERE project_id=?', activeProjectId())?.count || 0)
      };
    }
  };
  prepareStatusCellBlockingData(db,()=>{
    for(const project of all('SELECT id FROM projects'))projectStorage.run(project.id,()=>{
      const hasRules=all('SELECT rules_json FROM status_execution_rules WHERE project_id=?',project.id).some(rule=>Object.keys(JSON.parse(rule.rules_json).column_dependencies||{}).length);
      if(!hasRules&&!one('SELECT 1 FROM status_cell_values c JOIN status_items s ON s.id=c.status_item_id WHERE s.project_id=? AND c.dependency_blocked=1 LIMIT 1',project.id))return;
      for(const row of all('SELECT * FROM status_items WHERE project_id=?',project.id)){
        const before=baseSnapshot('status',row.id);
        if(executionConditions.synchronizeCells(row,null))writeAudit('status',row.id,'update',null,before,baseSnapshot('status',row.id));
      }
    });
  });
  return repository;
}
