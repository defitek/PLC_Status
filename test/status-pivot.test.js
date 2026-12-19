import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';
import { matchesStatusStates, buildStatusComparison, statusPivotTableHtml } from '../public/modules/status-pivot.js';

Object.assign(process.env, { APP_USER: 'pivot-admin', APP_PASSWORD: 'test-password', SEED_DEMO_DATA: 'false' });
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'plc-pivot-'));
  const path = join(directory, 'db.sqlite'); const repo = openDatabase(path);
  const user = repo.me(repo.authenticate('pivot-admin').id);
  const plc = repo.saveController(null, { leaf_code: 'PIVOT_PLC' });
  const group = repo.saveStatusGroup(null, { name: 'Documentation' });
  const basic = repo.saveStatusColumn(group.id, null, null, { name: 'Type of documentation', field_type: 'text', column_role: 'basic' });
  const delivered = repo.saveStatusColumn(group.id, null, null, { name: 'Delivered', field_type: 'status', include_in_progress: 1 });
  const checked = repo.saveStatusColumn(group.id, null, null, { name: 'Checked', field_type: 'status', include_in_progress: 1 });
  const subgroup = repo.saveStatusSubgroup(group.id, null, { name: 'Safety' });
  const point = repo.saveStatus(null, { controller: plc.code, status_group_id: group.id, status_subgroup_id: subgroup.id, status: 'Never checked', matrix_values: { [basic.id]: 'Safety layout', [delivered.id]: 'Done', [checked.id]: 'In progress' } }, user);
  const current = () => repo.config().status_groups.find(item => item.id === group.id);
  return { repo, path, user, group, basic, delivered, checked, subgroup, point, current, close() { repo.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('pivot is independent for direct group points and every subgroup, including inherited layouts', () => {
  const f = fixture(); const { repo, group, subgroup, user } = f;
  try {
    repo.addComment({ entity_type: 'status', entity_id: f.point.id, content: 'Keep history' }, user);
    const before = repo.statusRecord(f.point.id, user);
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 0);
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 1 });
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 1);
    const second = repo.saveStatusSubgroup(group.id, null, { name: 'Other' });
    repo.saveStatusGroup(group.id, { ...group, pivot_view: 1 });
    assert.equal(f.current().subgroups.find(item => item.id === second.id).pivot_view, 0);
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 0 });
    assert.equal(f.current().pivot_view, 1); assert.equal(f.current().subgroups[0].pivot_view, 0);
    assert.deepEqual(repo.statusRecord(f.point.id, user), before, 'a view change must not mutate record values, history or timestamps');
    assert.throws(() => repo.saveStatusGroup(group.id, { ...group, pivot_view: 2 }), /Pivot/);
    assert.throws(() => repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 'true' }), /Pivot/);
  } finally { f.close(); }
});

test('copying, JSON and backups retain scope views; older layouts preserve local views', () => {
  const f = fixture(); const { repo, group, subgroup, user } = f;
  try {
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 1 });
    repo.copyStatusLayoutElements({ source_group_id: group.id, mode: 'whole_group', new_group_name: 'Copy' });
    const copied = repo.config().status_groups.find(group => group.name === 'Copy');
    assert.equal(copied.pivot_view, 0); assert.equal(copied.subgroups[0].pivot_view, 1);
    repo.copyStatusLayoutElements({ source_group_id: group.id, mode: 'new_group_selected', new_group_name: 'Selected copy', element_refs: [`subgroup:${subgroup.id}:${f.checked.id}`] });
    assert.equal(repo.config().status_groups.find(group => group.name === 'Selected copy').subgroups[0].pivot_view, 1);
    const copyBoard = repo.saveStatusBoard(null, { name: 'Copy board', source_board_id: group.board_id }, user);
    assert.equal(repo.config().status_groups.find(item => item.board_id === copyBoard.id && item.name === group.name).subgroups[0].pivot_view, 1);
    const layout = repo.exportStatusLayout(group.board_id);
    const exported = layout.groups.find(item => item.id === group.id);
    assert.equal(exported.pivot_view, 0); assert.equal(exported.subgroups[0].pivot_view, 1);
    const old = structuredClone(layout);
    old.groups.forEach(group => { delete group.pivot_view; group.subgroups.forEach(subgroup => { delete subgroup.pivot_view; }); });
    repo.importStatusLayout(old);
    assert.equal(f.current().subgroups[0].pivot_view, 1);
    const foreign = repo.saveProject(null, { name: 'Foreign', code: 'PIVOTIMP', planner_short_code: 'PIMP', active: 1 });
    repo.withProject(foreign.id, () => {
      repo.importStatusLayout(layout);
      const imported = repo.config().status_groups.find(item => item.name === group.name);
      assert.equal(imported.pivot_view, 0); assert.equal(imported.subgroups[0].pivot_view, 1);
      assert.throws(() => repo.saveStatusSubgroup(group.id, subgroup.id, { name: 'Forbidden', pivot_view: 1 }), /Nie znaleziono/);
    });
    const backup = repo.projectBackup();
    repo.saveStatusSubgroup(group.id, subgroup.id, { ...subgroup, pivot_view: 0 });
    repo.restoreProjectBackup(backup);
    assert.equal(f.current().subgroups[0].pivot_view, 1);
    const legacy = structuredClone(backup);
    for (const table of ['status_groups', 'status_subgroups']) legacy.tables[table].forEach(row => { delete row.pivot_view; });
    repo.restoreProjectBackup(legacy);
    assert.equal(f.current().pivot_view, 0); assert.equal(f.current().subgroups[0].pivot_view, 0);
    assert.equal(repo.statusRecord(f.point.id, user).matrix_values[f.basic.id], 'Safety layout');
  } finally { f.close(); }
});

test('state multi-filter matches any status subpoint and keeps text, hidden and non-tracked fields distinct', () => {
  const columns = [{ id: 1, field_type: 'text', column_role: 'basic' }, { id: 2, field_type: 'status', include_in_progress: 1 }, { id: 3, field_type: 'status', include_in_progress: 0 }];
  const row = { status: 'Blocked', matrix_values: { 1: 'In progress', 2: 'Blocked', 3: 'Done' } };
  assert.equal(matchesStatusStates(row, columns, null), true);
  assert.equal(matchesStatusStates(row, columns, new Set()), false);
  assert.equal(matchesStatusStates(row, columns, new Set(['In progress'])), false, 'text equal to a state is not a match');
  assert.equal(matchesStatusStates(row, columns, new Set(['Done'])), true, 'non-tracked status subpoints still participate');
  assert.equal(matchesStatusStates(row, columns, new Set(['Never checked', 'Blocked'])), true);
  assert.equal(matchesStatusStates({ status: 'Custom state' }, [], new Set(['Custom state'])), true);
  assert.equal(matchesStatusStates({ status: 'Never checked', matrix_values: {} }, columns, new Set(['Never checked'])), true);
});

test('comparison shares document columns across controllers and retains every duplicate record in its own scope', () => {
  const rows = [
    { id: 1, controller_id: 1, function_group_id: 1, function_detail: 'BFW' },
    { id: 2, controller_id: 1, function_group_id: 2, function_detail: 'BFW' },
    { id: 3, controller_id: 2, function_group_id: 1, function_detail: 'BFW' },
    { id: 4, controller_id: 1, controller_group_id: 1, function_detail: 'BFW' },
    { id: 5, controller_id: 1, function_detail: 'Eplan' }
  ];
  const result = buildStatusComparison(rows, [], {
    controllers: [{ id: 1, group_id: 1, leaf_code: 'SPS1' }, { id: 2, group_id: 1, leaf_code: 'SPS2' }],
    controllerGroups: [{ id: 1, name: 'Linia montażowa', path_label: 'Zakład / Linia montażowa' }]
  });
  assert.deepEqual(result.documents.map(item => item.title), ['BFW', 'Eplan']);
  const bfw = result.documents[0].key;
  assert.deepEqual(result.scopes.map(item => item.key), ['plc:1', 'plc:2', 'area:1']);
  assert.deepEqual(result.scopes[0].cells.get(bfw).map(item => item.id), [1, 2]);
  assert.equal(result.scopes[1].cells.get(bfw)[0].id, 3);
  assert.equal(result.scopes[2].cells.get(bfw)[0].id, 4, 'whole-area scope is separate even when its ID equals a PLC ID');
  assert.ok(result.scopes.every(scope => scope.label === 'Zakład / Linia montażowa'));
  assert.deepEqual(result.roots[0].scopes.map(scope => scope.subtitle), ['Cały obszar', 'SPS1', 'SPS2']);
  assert.deepEqual(rows.map(item => item.id), [1, 2, 3, 4, 5]);
});

test('comparison uses all basic values as document identity, sorts naturally and builds only populated area branches', () => {
  const text = [{ id: 7, name: 'Dokument', column_role: 'basic', field_type: 'text' }, { id: 8, name: 'Wersja', column_role: 'basic', field_type: 'text' }];
  const result = buildStatusComparison([
    { id: 2, function_detail: 'Old name', matrix_values: { 7: 'Document 10' } },
    { id: 1, controller_id: 1, function_detail: 'Old name', matrix_values: { 7: 'Document 2', 8: 'R2' } },
    { id: 3, controller_id: 1, matrix_values: { 7: 'Document 2', 8: 'R1' } },
    { id: 4, controller_id: 1, matrix_values: { 7: 'document 2', 8: 'R1' } }
  ], text, {
    controllers: [{ id: 1, group_id: 3, leaf_code: 'SPS1' }],
    controllerGroups: [{ id: 1, name: 'Zakład' }, { id: 2, parent_id: 1, name: 'Pusta linia' }, { id: 3, parent_id: 1, name: 'Montaż', path_label: 'Zakład / Montaż' }]
  });
  assert.equal(result.documents.length, 4, 'different versions and exact names must not silently merge');
  assert.deepEqual(result.documents.map(doc => doc.title.toLowerCase()), ['document 2', 'document 2', 'document 2', 'document 10']);
  assert.deepEqual(result.documents.find(doc => doc.details[0]?.value === 'R2').details, [{ name: 'Wersja', value: 'R2' }]);
  assert.equal(result.roots.length, 1); assert.equal(result.roots[0].id, 1);
  assert.deepEqual(result.roots[0].children.map(area => area.id), [3]);
  assert.equal(result.roots[0].count, 1);
  assert.equal(result.unassigned.length, 1, 'legacy records with no controller remain accessible');
});

test('upgrading a pre-pivot database preserves its data and defaults every scope to normal view', () => {
  const f = fixture(); const before = f.repo.statusRecord(f.point.id, f.user);
  try {
    f.repo.close(); const sql = new DatabaseSync(f.path);
    sql.exec("ALTER TABLE status_groups DROP COLUMN pivot_view; ALTER TABLE status_subgroups DROP COLUMN pivot_view; DELETE FROM schema_migrations WHERE id='074-status-scope-pivot'"); sql.close();
    const repo = openDatabase(f.path);
    assert.deepEqual(repo.statusRecord(f.point.id, f.user), before);
    assert.ok(repo.config().status_groups.every(group => !group.pivot_view && group.subgroups.every(subgroup => !subgroup.pivot_view)));
    repo.close();
  } finally { rmSync(join(f.path, '..'), { recursive: true, force: true }); }
});


test('focus removes Pivot metadata rows and keeps correct spans for duplicate records and basic-only layouts',()=>{
  const columns=[{id:1,name:'Dokument',column_role:'basic',field_type:'text'},{id:2,name:'Delivered',column_role:'subpoint',field_type:'status'}];
  const rows=[1,2].map(id=>({id,controller_id:1,function_detail:'BFW',test_id:`S${id}`,matrix_values:{1:'BFW',2:'Done'},progress_updated_at:'2026-12-01',progress_updated_by_name:'Tester'}));
  const state={controllers:[{id:1,group_id:1,leaf_code:'PLC1'}],controllerGroups:[{id:1,name:'Linia 1'}],config:{status_workflow_states:[]},hiddenColumns:{status:new Set()},collapsedStatusGroups:new Set(),statusColumnWidths:{}};
  const html=fields=>statusPivotTableHtml(rows,fields,{state,escapeHtml:String,cellHtml:(item,column)=>`<button data-status-cell data-id="${item.id}" data-column="${column.id}">✓</button>`,displayDateTime:String,keyPrefix:'focus:',allColumns:columns});
  const full=html(columns);assert.match(full,/status-comparison-updates-row/);assert.match(full,/status-comparison-actions-row/);assert.match(full,/rowspan="6"/);
  state.statusFocus=true;
  const focus=html(columns);assert.doesNotMatch(focus,/status-comparison-updates-row|status-comparison-actions-row|data-status-open|2026-12-01/);assert.match(focus,/rowspan="2"/);assert.match(focus,/data-id="1"/);assert.match(focus,/data-id="2"/);assert.match(focus,/Delivered/);assert.match(focus,/BFW/);
  const basicOnly=html([columns[0]]);assert.doesNotMatch(basicOnly,/Szczegóły|szczegóły/);assert.match(basicOnly,/>Punkt</);assert.match(basicOnly,/S1/);assert.match(basicOnly,/S2/);
  state.statusFocus=false;state.hiddenColumns.status.add('progress_updated');assert.doesNotMatch(html(columns),/status-comparison-updates-row/);assert.match(html(columns),/status-comparison-actions-row/);
});

test('Pivot omits a redundant scope column only for an explicitly selected single scope',()=>{
  const columns=[{id:1,name:'Dokument',column_role:'basic',field_type:'text'},{id:2,name:'Checked',column_role:'subpoint',field_type:'status'}];
  const row={id:1,controller_id:1,function_detail:'BFW',matrix_values:{1:'BFW',2:'Done'}};
  const state={controller:'SPS1',controllers:[{id:1,code:'SPS1',group_id:1},{id:2,code:'SPS2',group_id:1}],controllerGroups:[{id:1,name:'Linia'}],config:{},hiddenColumns:{status:new Set()},collapsedStatusGroups:new Set()};
  const render=rows=>statusPivotTableHtml(rows,columns,{state,escapeHtml:String,cellHtml:()=>'<button>✓</button>',displayDateTime:String});
  for(const scope of ['SPS1','group:1']){
    state.controller=scope;
    const html=render([row]);assert.doesNotMatch(html,/comparison-scope:/);assert.doesNotMatch(html,/Obszar \/ sterownik/);
    assert.match(html,/data-status-open="1"/);assert.match(html,/Checked/);
  }
  state.controller='all';assert.match(render([row]),/Obszar \/ sterownik/);
  state.controller='group:1';assert.match(render([row,{...row,id:2,controller_id:2}]),/Obszar \/ sterownik/);
});

test('Pivot groups every populated area if any area has multiple PLCs, but never groups single-PLC areas alone',()=>{
  const columns=[{id:1,name:'Dokument',column_role:'basic',field_type:'text'},{id:2,name:'Checked',column_role:'subpoint',field_type:'status'}];
  const state={controller:'all',controllers:[{id:1,group_id:1,code:'A1'},{id:2,group_id:1,code:'A2'},{id:3,group_id:2,code:'B1'}],controllerGroups:[{id:1,name:'Linia A'},{id:2,name:'Linia B'}],config:{},hiddenColumns:{status:new Set()},collapsedStatusGroups:new Set()};
  const point=(id,controller_id)=>({id,controller_id,function_detail:'BFW',matrix_values:{1:'BFW',2:'Done'}});
  const render=rows=>statusPivotTableHtml(rows,columns,{state,escapeHtml:String,cellHtml:()=>'<button>✓</button>',displayDateTime:String,keyPrefix:'test:'});
  const single=[point(1,1),point(2,3)];
  assert.doesNotMatch(render(single),/class="status-comparison-area"/);
  assert.doesNotMatch(render([...single,point(4,1)]),/class="status-comparison-area"/,'duplicate records on a PLC do not count as another PLC');
  const mixed=[...single,point(3,2)];
  const html=render(mixed);assert.equal((html.match(/class="status-comparison-area"/g)||[]).length,2);
  assert.match(html,/data-status-global-toggle="test:comparison-area:2"/);
  state.collapsedStatusGroups.add('test:comparison-area:2');
  assert.doesNotMatch(render(mixed),/data-status-comparison-scope="plc:3"/);
  assert.match(render(single),/data-status-comparison-scope="plc:3"/,'no headings means stale collapse state cannot hide a scope');
});
