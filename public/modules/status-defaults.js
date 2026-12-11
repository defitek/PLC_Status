export function createStatusDefaultUI({ state, $, $$, escapeHtml: esc, api, uiForm, toast, loadData }) {
  const views = new Set();
  function navigation(group) {
    const active = views.has(group.id);
    const count = (group.default_point_count || 0) + (group.subgroups || []).reduce((sum, subgroup) => sum + (subgroup.default_point_count || 0), 0);
    return `<div class="status-config-views" role="group" aria-label="Konfiguracja grupy"><button type="button" class="mini ${active ? '' : 'active-toggle'}" data-status-config-view="layout" aria-pressed="${!active}">Układ tabeli</button><button type="button" class="mini ${active ? 'active-toggle' : ''}" data-status-config-view="defaults" aria-pressed="${active}">Punkty domyślne · ${count}</button></div>`;
  }
  function overview(group, editable) {
    return `<div data-status-defaults-panel ${views.has(group.id) ? '' : 'hidden'}><p class="sub">Zdefiniuj wiersze osobno dla grupy i podgrup. Zakres wybierzesz w edytorze; każdy sterownik otrzyma niezależne punkty.</p>${[{ ...group, scopeId: '' }, ...(group.subgroups || []).map(subgroup => ({ ...subgroup, scopeId: subgroup.id }))].map(scope => `<div class="status-default-scope"><span><b>${scope.scopeId ? esc(scope.name) : 'Bezpośrednio w grupie'}</b><small>${scope.default_point_count || 0} wierszy domyślnych</small></span>${editable ? `<button type="button" class="secondary" data-status-default-editor data-group="${group.id}" data-subgroup="${scope.scopeId}">Edytuj punkty i zakres</button>` : ''}</div>`).join('')}</div>`;
  }
  function scopeTree(ids) {
    const picked = new Set(ids);
    const children = parent => state.controllerGroups.filter(group => Number(group.parent_id || 0) === parent);
    const leaf = controller => `<label class="hierarchy-target-option"><input type="checkbox" data-default-controller="${controller.id}" ${picked.has(controller.id) ? 'checked' : ''}><span>${esc(controller.display_name || controller.code)}</span></label>`;
    const branch = group => `<section data-default-area="${group.id}"><label class="hierarchy-target-option"><input type="checkbox" data-default-area-toggle><span>${esc(group.name)}</span></label><div class="status-default-tree-children">${children(group.id).map(branch).join('')}${state.controllers.filter(controller => Number(controller.group_id) === group.id).map(leaf).join('')}</div></section>`;
    return `<details class="hierarchy-multi-dropdown status-default-targets"><summary data-default-target-summary>Wybierz zakres</summary><div class="hierarchy-target-menu"><label class="hierarchy-target-option"><input type="checkbox" data-default-all><span>Cały projekt</span></label>${children(0).map(branch).join('')}${state.controllers.filter(controller => !controller.group_id).map(leaf).join('')}</div></details>`;
  }
  async function edit(groupId, subgroupId) {
    try {
      const config = await api(`/api/status-defaults?group_id=${groupId}&subgroup_id=${subgroupId || 0}`);
      const group = state.config.status_groups.find(group => group.id === groupId);
      const subgroup = group?.subgroups?.find(subgroup => subgroup.id === subgroupId);
      const columns = config.columns.filter(column => column.field_type === 'text');
      const basic = columns.filter(column => column.column_role === 'basic');
      let draft = structuredClone(config.rows); let generation = 0;
      const promise = uiForm({ title: `Punkty domyślne · ${group.name}${subgroup ? ` / ${subgroup.name}` : ''}`,
        description: 'Każdy wybrany sterownik otrzyma własne punkty w stanie „Nigdy nie sprawdzone”. Istniejące wartości, stany i komentarze pozostaną bez zmian. Odznaczenie zakresu nie usuwa utworzonych punktów.', submitLabel: 'Zapisz i utwórz brakujące punkty', fields: [{ type: 'html', full: true, html: `<div id="status-default-editor"><div class="status-default-editor-tools"><div class="status-default-scope-picker"><span>Zakres sterowników</span>${scopeTree(config.controller_ids)}</div><button type="button" class="secondary" data-default-add>+ Wiersz</button></div>${config.stale_columns.length ? `<div class="status-default-stale"><p>Szablon zawiera nieaktualne pola: ${config.stale_columns.map(column => esc(column.name)).join(', ')}.</p><button type="button" class="mini" data-default-prune>Usuń nieaktualne wartości z szablonu</button></div>` : ''}<div class="tablewrap status-default-table"><table><thead><tr><th>Temat / nazwa<br><small>Gdy brak wartości w kolumnach podstawowych</small></th>${columns.map(column => `<th>${esc(column.name)}<small>${column.column_role === 'basic' ? 'Kolumna podstawowa' : 'Pole tekstowe'}</small></th>`).join('')}<th><span class="sr-only">Usuń</span></th></tr></thead><tbody data-default-rows></tbody></table></div><details class="status-default-paste"><summary>Dodaj wiele wierszy z tekstu</summary><p class="sub">Jeden wiersz = jeden punkt. Średniki rozdzielają kolumny podstawowe${basic.length ? `: ${basic.map(column => esc(column.name)).join(', ')}` : '; wpisz nazwę punktu'}.</p><textarea data-default-paste rows="4"></textarea><button type="button" class="mini" data-default-paste-add>Dodaj wiersze z tekstu</button></details><div class="status-default-preview"><button type="button" class="secondary" data-default-preview>Przelicz podgląd</button><span data-default-counts role="status">Przelicz podgląd przed zapisaniem.</span></div></div>` }] });
      const dialog = $('#action-dialog'); dialog.classList.add('status-defaults-dialog');
      const root = $('#status-default-editor'); const body = root.querySelector('[data-default-rows]'); const submit = $('#action-submit');
      submit.disabled = true;
      const invalidate = () => { generation++; submit.disabled = true; root.querySelector('[data-default-counts]').textContent = 'Przelicz podgląd przed zapisaniem.'; };
      const capture = () => {
        body.querySelectorAll('tr').forEach((row, index) => {
          draft[index].title = row.querySelector('[data-default-title]').value;
          row.querySelectorAll('[data-default-value]').forEach(input => { draft[index].values[input.dataset.defaultValue] = input.value; });
        });
      };
      const draw = () => { body.innerHTML = draft.map((row, index) => `<tr><td><input data-default-title aria-label="Nazwa punktu ${index + 1}" value="${esc(basic.some(column => row.values[column.id]) ? '' : row.title)}" placeholder="Automatycznie z kolumn podstawowych"></td>${columns.map(column => `<td><input data-default-value="${column.id}" aria-label="${esc(column.name)} · wiersz ${index + 1}" value="${esc(row.values[column.id] || '')}" maxlength="4000"></td>`).join('')}<td><button type="button" class="mini danger-text" data-default-remove="${index}" aria-label="Usuń wiersz ${index + 1}">×</button></td></tr>`).join(''); };
      const targets = root.querySelector('.status-default-targets');
      const syncTargets = () => {
        const leaves = [...targets.querySelectorAll('[data-default-controller]')];
        const sync = (checkbox, items) => { const count = items.filter(input => input.checked).length; checkbox.checked = !!items.length && count === items.length; checkbox.indeterminate = count > 0 && count < items.length; checkbox.disabled = !items.length; };
        targets.querySelectorAll('[data-default-area]').forEach(area => sync(area.querySelector('[data-default-area-toggle]'), [...area.querySelectorAll('[data-default-controller]')]));
        sync(targets.querySelector('[data-default-all]'), leaves);
        targets.querySelector('[data-default-target-summary]').textContent = `${leaves.filter(input => input.checked).length} / ${leaves.length} sterowników`;
      };
      targets.addEventListener('change', event => {
        if (event.target.matches('[data-default-all]')) targets.querySelectorAll('[data-default-controller]').forEach(input => { input.checked = event.target.checked; });
        else if (event.target.matches('[data-default-area-toggle]')) event.target.closest('[data-default-area]').querySelectorAll('[data-default-controller]').forEach(input => { input.checked = event.target.checked; });
        syncTargets(); invalidate();
      });
      root.addEventListener('input', event => { if (!event.target.matches('[data-default-paste]')) invalidate(); });
      root.querySelector('[data-default-add]').onclick = () => { if (draft.length >= 500) return toast('Zestaw może zawierać do 500 wierszy', true); capture(); draft.push({ key: crypto.randomUUID(), title: '', values: {} }); draw(); invalidate(); };
      body.onclick = event => { const button = event.target.closest('[data-default-remove]'); if (!button) return; capture(); draft.splice(Number(button.dataset.defaultRemove), 1); draw(); invalidate(); };
      root.querySelector('[data-default-paste-add]').onclick = () => {
        capture();
        const lines = root.querySelector('[data-default-paste]').value.split(/\r?\n/).filter(line => line.trim());
        if (draft.length + lines.length > 500) return toast('Zestaw może zawierać do 500 wierszy', true);
        for (const line of lines) {
          const cells = line.split(';').map(value => value.trim());
          draft.push({ key: crypto.randomUUID(), title: basic.length ? '' : line.trim(), values: Object.fromEntries(basic.map((column, index) => [column.id, cells[index] || ''])) });
        }
        root.querySelector('[data-default-paste]').value = ''; draw(); invalidate();
      };
      root.querySelector('[data-default-prune]')?.addEventListener('click', () => {
        capture(); draft.forEach(row => config.stale_columns.forEach(column => { delete row.values[column.id]; })); root.querySelector('.status-default-stale').remove(); draw(); invalidate();
      });
      const payload = () => { capture(); return { group_id: groupId, subgroup_id: subgroupId || null, revision: config.revision, layout_revision: config.layout_revision,
        rows: draft, controller_ids: [...root.querySelectorAll('[data-default-controller]:checked')].map(input => Number(input.dataset.defaultController)) }; };
      root.querySelector('[data-default-preview]').onclick = async () => {
        const version = generation; const button = root.querySelector('[data-default-preview]'); button.disabled = true;
        try {
          const result = await api('/api/status-defaults/preview', { method: 'POST', body: JSON.stringify(payload()) });
          if (version !== generation || !root.isConnected) return;
          root.querySelector('[data-default-counts]').textContent = `Nowe: ${result.create} · istniejące bez zmian: ${result.existing} · usunięte ręcznie: ${result.manually_deleted} · sterowniki: ${result.controllers}`;
          submit.disabled = result.create > 2000;
        } catch (error) { if (root.isConnected) root.querySelector('[data-default-counts]').textContent = error.message; }
        finally { button.disabled = false; }
      };
      draw(); syncTargets();
      const result = await promise; dialog.classList.remove('status-defaults-dialog'); generation++;
      if (!result) return;
      const saved = await api('/api/status-defaults/apply', { method: 'POST', body: JSON.stringify(payload()) });
      await loadData(true); toast(`Punkty domyślne zapisane · nowe: ${saved.created} · istniejące bez zmian: ${saved.existing}`);
    } catch (error) { $('#action-dialog')?.classList.remove('status-defaults-dialog'); toast(error.message, true); }
  }
  function bind() {
    $$('.status-config-group').forEach(card => {
      card.querySelectorAll('[data-status-config-view]').forEach(button => button.onclick = () => {
        const active = button.dataset.statusConfigView === 'defaults'; const id = Number(card.dataset.statusConfigGroup);
        if (active) views.add(id); else views.delete(id);
        card.querySelector('[data-status-layout-panel]').hidden = active;
        card.querySelector('[data-status-defaults-panel]').hidden = !active;
        card.querySelectorAll('[data-status-config-view]').forEach(control => { const selected = (control.dataset.statusConfigView === 'defaults') === active; control.classList.toggle('active-toggle', selected); control.setAttribute('aria-pressed', String(selected)); });
      });
      card.querySelector('[data-status-layout-panel]').hidden = views.has(Number(card.dataset.statusConfigGroup));
    });
    $$('[data-status-default-editor]').forEach(button => button.onclick = () => edit(Number(button.dataset.group), Number(button.dataset.subgroup) || null));
  }
  return { navigation, overview, bind };
}
