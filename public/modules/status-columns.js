export function createStatusColumnUI({ state, $, escapeHtml: esc, api, toast, loadData, reloadConfig, onDirty }) {
  const drafts = new Map();
  let saving = false;
  const project = () => state.me.current_project?.id;
  const keyFor = (groupId, subgroupId) => `${project()}:${groupId}:${subgroupId || 0}`;
  const values = column => ({ id: column.id, name: column.name, description: column.description || '', column_role: column.column_role, field_type: column.field_type, include_in_progress: Number(column.include_in_progress), state_set_id: column.state_set_id || null, predecessor_ids:[...(column.predecessor_ids||[])].sort((a,b)=>a-b),default_requirement_ids:[...(column.default_requirement_ids||[])].sort((a,b)=>a-b) });
  const signature = columns => JSON.stringify(columns.map(values));
  const hasDirty = () => [...drafts].some(([key, draft]) => key.startsWith(`${project()}:`) && draft.dirty);
  function forget(groupId, subgroupId) {
    for (const key of drafts.keys()) if (subgroupId === undefined ? key.startsWith(`${project()}:${groupId}:`) : key === keyFor(groupId, subgroupId)) drafts.delete(key);
    onDirty();
  }
  function reset() {
    for (const key of drafts.keys()) if (key.startsWith(`${project()}:`)) drafts.delete(key);
    onDirty();
  }
  function forgetColumn(groupId, subgroupId, columnId) {
    const entry = drafts.get(keyFor(groupId, subgroupId));
    if (!entry) return;
    entry.baseline = entry.baseline.filter(column => column.id !== columnId);
    entry.rows = entry.rows.filter(column => column.id !== columnId);
    entry.dirty = signature(entry.rows) !== signature(entry.baseline);
    onDirty();
  }
  function selectionText(item,rows){
    const predecessors=item.predecessor_ids.map(id=>rows.find(column=>column.id===id)?.name||`Podpunkt ${id}`);
    const requirements=item.default_requirement_ids.map(id=>(state.config.requirements||[]).find(requirement=>requirement.id===id)?.name||`Zapotrzebowanie ${id}`);
    return [...predecessors,...(requirements.length?[`Zapotrzebowania: ${requirements.join(', ')}`]:[])].join(' · ')||'Brak wymagań';
  }
  function pickerContent(item,rows,editable){
    return `<h5>Wymagane podpunkty</h5>${rows.filter(other=>other.id!==item.id&&other.field_type==='status').map(other=>`<label><input type="checkbox" data-sc-predecessor="${other.id}" ${item.predecessor_ids.includes(other.id)?'checked':''} ${editable?'':'disabled'}><span>${esc(other.name)}</span></label>`).join('')||'<small>Brak innych podpunktów statusowych.</small>'}
      <h5>Domyślne zapotrzebowania</h5><small>Przypisywane tylko do nowych wpisów.</small>${(state.config.requirements||[]).map(requirement=>`<label title="${esc(requirement.description||'')}"><input type="checkbox" data-sc-default-requirement="${requirement.id}" ${item.default_requirement_ids.includes(requirement.id)?'checked':''} ${editable?'':'disabled'}><span>${esc(requirement.name)}</span></label>`).join('')||'<small>Lista zapotrzebowań jest pusta. Dodaj pozycje w konfiguratorze Zapotrzebowanie.</small>'}`;
  }
  function updateSummary(menu,item,rows){
    const text=selectionText(item,rows),summary=menu.querySelector('summary');
    summary.textContent=text;summary.title=text;summary.setAttribute('aria-label',`Wymaga · ${item.name}: ${text}`);
  }
  function prepare(group, subgroup, columns, editable, rulesEditable = editable) {
    const scope=subgroup||group;
    const rules=scope.execution_conditions?.rules?.column_dependencies||{};
    const requirements=scope.execution_conditions?.rules?.column_requirement_ids||{};
    columns=columns.map(column=>({...column,default_requirement_ids:Object.hasOwn(requirements,column.name)?requirements[column.name]:[],predecessor_ids:(Object.hasOwn(rules,column.name)?rules[column.name]:[]).map(name=>columns.find(other=>other.name===name&&other.field_type==='status')?.id).filter(Boolean)}));
    const key = keyFor(group.id, subgroup?.id);
    let entry = drafts.get(key);
    if (rulesEditable && !entry?.dirty) {
      entry = { baseline: columns.map(values), rows: columns.map(values), dirty: false, error: '',conditions:scope.execution_conditions };
      drafts.set(key, entry);
    }
    const row = column => {
      const item = rulesEditable ? entry.rows.find(item => item.id === column.id) || values(column) : values(column);
      const rows=rulesEditable?entry.rows:columns,text=selectionText(item,rows);
      const requirementPicker=`<td class="sc-predecessor-cell"><details class="multi-user-select sc-predecessor-picker" data-sc-predecessors="${column.id}" ${item.field_type!=='status'?'hidden':''}><summary title="${esc(text)}" aria-label="${esc(`Wymaga · ${item.name}: ${text}`)}">${esc(text)}</summary><div>${pickerContent(item,rows,rulesEditable)}</div></details></td>`;
      const field = (name, label) => `data-sc-column-field="${name}" aria-label="${esc(label)} · ${esc(column.name)}"`;
      return `<tr data-status-config-column="${column.id}">
        <td>${editable ? `<input ${field('name', 'Nazwa')} value="${esc(item.name)}" maxlength="160" required>` : `<span class="sc-column-name">${esc(item.name)}</span>`}</td>
        ${item.column_role === 'basic' ? '' : `<td class="sc-type-cell">${editable && item.column_role === 'subpoint' ? `<select ${field('field_type', 'Typ pola')}><option value="status" ${item.field_type === 'status' ? 'selected' : ''}>Status</option><option value="text" ${item.field_type === 'text' ? 'selected' : ''}>Tekst</option></select>` : `<span class="sc-field-type">${item.field_type === 'text' ? 'Tekst' : 'Status'}</span>`}</td><td class="sc-state-set-cell">${editable ? `<select ${field('state_set_id', 'Zestaw stanów')} ${item.field_type === 'text' ? 'hidden disabled' : ''}><option value="">Domyślny</option>${(state.config.status_state_sets || []).filter(set => !set.is_default).map(set => `<option value="${set.id}" ${set.id === item.state_set_id ? 'selected' : ''}>${esc(set.name)}</option>`).join('')}</select>` : esc(item.field_type === 'text' ? '—' : (state.config.status_state_sets || []).find(set => set.id === item.state_set_id)?.name || 'Domyślny')}</td>${requirementPicker}`}
        <td class="sc-column-description">${editable ? `<textarea rows="1" ${field('description', 'Opis dla pracownika')} maxlength="2000">${esc(item.description)}</textarea>` : esc(item.description || '—')}</td>
        ${item.column_role === 'basic' ? '' : `<td class="sc-progress-cell">${editable ? `<input type="checkbox" ${field('include_in_progress', 'Wliczaj do postępu')} ${item.include_in_progress && item.field_type === 'status' ? 'checked' : ''} ${item.field_type === 'text' ? 'disabled' : ''}>` : `<span class="sc-progress-value">${item.include_in_progress && item.field_type === 'status' ? 'Tak' : '—'}</span>`}</td>`}
        <td class="sc-row-options">${editable ? `<button type="button" class="mini danger-text delete-status-column" data-group="${group.id}" data-subgroup="${subgroup?.id || ''}" data-id="${column.id}" aria-label="Usuń ${esc(column.name)}">Usuń</button>` : ''}</td></tr>`;
    };
    const footer = rulesEditable ? `<p class="sc-column-feedback ${entry.error ? 'invalid' : ''}" data-sc-column-feedback role="status">${esc(entry.error)}</p><footer class="status-config-editor-footer"><button type="button" class="secondary" data-sc-column-cancel>Anuluj zmiany</button><small data-sc-column-dirty>${entry.dirty ? 'Niezapisane zmiany' : ''}</small><span></span><button type="submit" class="primary" data-sc-column-save ${entry.dirty && !saving ? '' : 'disabled'}>Zapisz zmiany</button></footer>` : '';
    return { row, footer };
  }
  function bind(root, groupId, subgroupId) {
    const form = root.querySelector('[data-sc-column-form]');
    const entry = drafts.get(keyFor(groupId, subgroupId));
    // Keep an unopened panel out of the table layout before the native details toggle.
    // Otherwise its transient height can scroll a short dialog and close the menu.
    form?.querySelectorAll('[data-sc-predecessors]>div').forEach(panel=>{
      if('showPopover' in panel){panel.classList.add('dropdown-layer');panel.setAttribute('popover','manual');}
    });
    if (!form || !entry || !form.querySelector('[data-sc-column-save]')) return;
    const submit = form.querySelector('[data-sc-column-save]');
    const feedback = form.querySelector('[data-sc-column-feedback]');
    const dirtyLabel = form.querySelector('[data-sc-column-dirty]');
    const updateDirty = () => { entry.dirty = signature(entry.rows) !== signature(entry.baseline); submit.disabled = !entry.dirty || saving; dirtyLabel.textContent = entry.dirty ? 'Niezapisane zmiany' : ''; onDirty(); };
    const change = event => {
      event.stopPropagation();
      const field = event.target.dataset.scColumnField;
      if(event.target.matches('[data-sc-predecessor],[data-sc-default-requirement]')){
        const row=event.target.closest('[data-status-config-column]');const item=entry.rows.find(column=>column.id===Number(row.dataset.statusConfigColumn));
        const menu=event.target.closest('[data-sc-predecessors]');
        item.predecessor_ids=[...menu.querySelectorAll('[data-sc-predecessor]:checked')].map(input=>Number(input.dataset.scPredecessor));
        item.default_requirement_ids=[...menu.querySelectorAll('[data-sc-default-requirement]:checked')].map(input=>Number(input.dataset.scDefaultRequirement));
        updateSummary(menu,item,entry.rows);
        entry.error='';feedback.textContent='';feedback.classList.remove('invalid');updateDirty();return;
      }
      if (!field) return;
      const id = Number(event.target.closest('[data-status-config-column]').dataset.statusConfigColumn);
      const item = entry.rows.find(column => column.id === id); if (!item) return;
      item[field] = field === 'include_in_progress' ? Number(event.target.checked) : field === 'state_set_id' ? Number(event.target.value) || null : event.target.value;
      if (field === 'name'||field==='field_type') {
        form.querySelectorAll('[data-sc-predecessors]').forEach(menu=>{
          const owner=entry.rows.find(column=>column.id===Number(menu.dataset.scPredecessors));
          menu.hidden=owner.field_type!=='status';
          menu.querySelector('div').innerHTML=pickerContent(owner,entry.rows,true);updateSummary(menu,owner,entry.rows);
        });
      }
      if (field === 'field_type') {
        const check = event.target.closest('tr').querySelector('[data-sc-column-field="include_in_progress"]');
        check.disabled = item.field_type === 'text';
        const setSelect = event.target.closest('tr').querySelector('[data-sc-column-field="state_set_id"]');
        setSelect.disabled = check.disabled; setSelect.hidden = check.disabled;
        if (check.disabled) { item.include_in_progress = 0; check.checked = false; item.state_set_id = null; setSelect.value = ''; }
      }
      entry.error = ''; feedback.textContent = ''; feedback.classList.remove('invalid'); updateDirty();
    };
    form.addEventListener('input', change); form.addEventListener('change', change);
    form.querySelector('[data-sc-column-cancel]').onclick = async () => {
      drafts.delete(keyFor(groupId, subgroupId)); onDirty();
      try { await reloadConfig(); } catch (error) { toast(error.message, true); }
    };
    form.onsubmit = async event => {
      event.preventDefault(); if (!entry.dirty || saving || !form.reportValidity()) return;
      const changes = entry.rows.filter(row => signature([row]) !== signature([entry.baseline.find(item => item.id === row.id)]));
      const body = JSON.stringify({ expected_columns: entry.baseline, expected_column_dependencies:entry.conditions?.rules?.column_dependencies||{},expected_column_requirements:entry.conditions?.rules?.column_requirement_ids||{},
        columns:changes.filter(row=>{const before=entry.baseline.find(item=>item.id===row.id);return signature([{...row,predecessor_ids:[],default_requirement_ids:[]}])!==signature([{...before,predecessor_ids:[],default_requirement_ids:[]}]);}),
        column_dependencies_by_id:Object.fromEntries(entry.rows.filter(row=>row.field_type==='status').map(row=>[row.id,row.predecessor_ids])),
        column_requirements_by_id:Object.fromEntries(entry.rows.filter(row=>row.field_type==='status').map(row=>[row.id,row.default_requirement_ids])) });
      saving = true; entry.error = '';
      form.querySelector('fieldset').disabled = true; form.querySelectorAll('footer button').forEach(button => { button.disabled = true; });
      try {
        const result=await api(`/api/status-groups/${groupId}${subgroupId ? `/subgroups/${subgroupId}` : ''}/columns/batch`, { method: 'PATCH', body });
        drafts.delete(keyFor(groupId, subgroupId)); onDirty(); await loadData(true); toast('Konfiguracja kolumn została zapisana');
        if(result.inconsistencies?.length){const panel=$('.sc-configurator [data-sc-column-feedback]');if(panel){panel.classList.add('invalid');panel.textContent='Statusy pozostały bez zmian. '+result.inconsistencies.map(issue=>`${issue.label||'Wpis'} (#${issue.point_id}) · ${issue.column}: ${issue.message}`).join(' | ');}toast('Zapisano reguły. Sprawdź wskazane niespójności istniejących wpisów.',true);}
      } catch (error) {
        entry.error = error.message;
        if (root.isConnected) { feedback.textContent = error.message; feedback.classList.add('invalid'); feedback.scrollIntoView({ block: 'nearest' }); }
        toast(error.message, true);
      } finally {
        saving = false;
        if (form.isConnected) { form.querySelector('fieldset').disabled = false; form.querySelector('[data-sc-column-cancel]').disabled = false; updateDirty(); }
      }
    };
    updateDirty();
  }
  return { prepare, bind, hasDirty, forget, forgetColumn, reset, isSaving: () => saving };
}
