export function createStatusDefaultUI({ state, $, escapeHtml: esc, api, toast, loadData, hasOtherDirty = () => false }) {
  const drafts = new Map();
  let saving = false;
  const project = () => state.me.current_project?.id;
  const keyFor = (groupId, subgroupId) => `${project()}:${groupId}:${subgroupId || 0}`;
  const hasDirty = () => [...drafts].some(([key, draft]) => key.startsWith(`${project()}:`) && draft.dirty);
  function syncDirty() {
    const dialog = $('#config-full-dialog');
    if (dialog?.dataset.panel === 'status_matrix') dialog.dataset.dirty = hasDirty() || hasOtherDirty() ? '1' : '';
  }
  function reset() {
    for (const key of drafts.keys()) if (key.startsWith(`${project()}:`)) drafts.delete(key);
    syncDirty();
  }
  function forget(groupId, subgroupId) {
    const prefix = `${project()}:${groupId}:`;
    for (const key of drafts.keys()) if (subgroupId === undefined ? key.startsWith(prefix) : key === keyFor(groupId, subgroupId)) drafts.delete(key);
    syncDirty();
  }
  function scopeTree(ids) {
    const picked = new Set(ids);
    const children = parent => state.controllerGroups.filter(group => Number(group.parent_id || 0) === parent);
    const leaf = controller => `<label class="hierarchy-target-option"><input type="checkbox" data-default-controller="${controller.id}" ${picked.has(controller.id) ? 'checked' : ''}><span>${esc(controller.display_name || controller.code)}</span></label>`;
    const branch = group => `<section data-default-area="${group.id}"><label class="hierarchy-target-option"><input type="checkbox" data-default-area-toggle><span>${esc(group.name)}</span></label><div class="status-default-tree-children">${children(group.id).map(branch).join('')}${state.controllers.filter(controller => Number(controller.group_id) === group.id).map(leaf).join('')}</div></section>`;
    return `<details class="hierarchy-multi-dropdown status-default-targets"><summary data-default-target-summary>Wybierz zakres</summary><div class="hierarchy-target-menu"><label class="hierarchy-target-option"><input type="checkbox" data-default-all><span>Cały projekt</span></label>${children(0).map(branch).join('')}${state.controllers.filter(controller => !controller.group_id).map(leaf).join('')}</div></details>`;
  }
  function signature(config, rows, ids) {
    const basic = config.columns.filter(column => column.field_type === 'text' && column.column_role === 'basic');
    const valueIds = [...new Set([...config.columns.filter(column => column.field_type === 'text').map(column => String(column.id)), ...rows.flatMap(row => Object.keys(row.values))])].sort();
    return JSON.stringify({ rows: rows.map(row => ({ key: row.key, title: basic.map(column => row.values[column.id] || '').filter(Boolean).join(' · ') || row.title, values: valueIds.map(id => row.values[id] || '') })), ids: [...ids].sort((a, b) => a - b) });
  }
  async function mount(root, groupId, subgroupId, editable) {
    if (!root) return;
    const key = keyFor(groupId, subgroupId);
    root.innerHTML = '<div class="loading">Ładowanie punktów domyślnych…</div>';
    try {
      const fresh = await api(`/api/status-defaults?group_id=${groupId}&subgroup_id=${subgroupId || 0}`);
      if (!root.isConnected) return;
      let entry = drafts.get(key);
      if (!entry?.dirty) {
        entry = { config: fresh, rows: structuredClone(fresh.rows), ids: [...fresh.controller_ids], dirty: false };
        entry.baseline = signature(fresh, entry.rows, entry.ids);
        drafts.set(key, entry);
      }
      const config = entry.config;
      const changedRemotely = config.revision !== fresh.revision || config.layout_revision !== fresh.layout_revision;
      const columns = config.columns.filter(column => column.field_type === 'text');
      const basic = columns.filter(column => column.column_role === 'basic');
      const showTitle = !basic.length || entry.rows.some(row => row.title && !basic.some(column => row.values[column.id]));
      let generation = 0;
      root.innerHTML = `<form id="status-default-editor" class="status-default-inline-form">
        ${changedRemotely ? '<div class="status-default-stale" role="alert">Konfiguracja została zmieniona. Twój szkic jest zachowany. Anuluj zmiany, aby wczytać najnowszą wersję przed zapisem.</div>' : ''}
        <fieldset ${editable && !saving ? '' : 'disabled'}><div class="status-default-editor-tools"><div class="status-default-scope-picker"><strong>Gdzie utworzyć punkty?</strong><small>Wybierz sterowniki z hierarchii projektu.</small>${scopeTree(entry.ids)}</div></div>
        <div class="status-default-heading"><div><h3>Wiersze domyślne</h3><small>Każdy wybrany sterownik otrzyma własny zestaw.</small></div>${editable ? '<div><button type="button" class="secondary" data-default-paste-toggle>Wklej z tekstu</button><button type="button" class="secondary" data-default-add>+ Wiersz</button></div>' : '<span class="status-config-readonly">Tablica nieaktywna · podgląd</span>'}</div>
        ${config.stale_columns.length ? `<div class="status-default-stale"><p>Nieaktualne pola: ${config.stale_columns.map(column => esc(column.name)).join(', ')}.</p>${editable ? '<button type="button" class="mini" data-default-prune>Usuń nieaktualne wartości z szablonu</button>' : ''}</div>` : ''}
        <div class="tablewrap status-default-table"><table><thead><tr>${showTitle ? `<th>Nazwa punktu<small>${basic.length ? 'Nazwa zastępcza przy pustych kolumnach podstawowych' : 'Układ bez kolumn podstawowych'}</small></th>` : ''}${columns.map(column => `<th>${esc(column.name)}<small>${column.column_role === 'basic' ? 'Kolumna podstawowa' : 'Pole tekstowe'}</small></th>`).join('')}<th><span class="sr-only">Usuń</span></th></tr></thead><tbody data-default-rows></tbody></table><div class="empty compact-empty" data-default-empty>Nie zdefiniowano jeszcze wierszy. Dodaj pierwszy lub wklej listę z tekstu.</div></div>
        <div class="status-default-paste" hidden><p class="sub">Jeden wiersz = jeden punkt. Średniki rozdzielają kolumny podstawowe${basic.length ? `: ${basic.map(column => esc(column.name)).join(', ')}` : '; wpisz nazwę punktu'}.</p><textarea data-default-paste rows="4" aria-label="Wiersze punktów domyślnych z tekstu"></textarea><button type="button" class="mini" data-default-paste-add>Dodaj wiersze z tekstu</button></div>
        </fieldset><p class="status-default-hint">Istniejące punkty zachowają swoje wartości, stany i komentarze. Utworzone zostaną wyłącznie brakujące wiersze w stanie „Nigdy nie sprawdzone”. Odznaczenie sterownika nie usuwa punktów.</p>
        <div class="status-default-preview" data-default-counts role="status">Przelicz podgląd przed zapisaniem.</div>
        ${editable ? `<footer class="status-config-editor-footer"><button type="button" class="secondary" data-default-cancel ${saving ? 'disabled' : ''}>Anuluj zmiany</button><small data-default-dirty></small><span></span><button type="button" class="secondary" data-default-preview ${changedRemotely || saving ? 'disabled' : ''}>Podgląd tworzenia</button><button type="submit" class="primary" data-default-save disabled>Zapisz i utwórz brakujące punkty</button></footer>` : ''}
      </form>`;
      const form = root.querySelector('form');
      const body = form.querySelector('[data-default-rows]');
      const submit = form.querySelector('[data-default-save]');
      const counts = form.querySelector('[data-default-counts]');
      const targets = form.querySelector('.status-default-targets');
      const updateDirty = () => {
        entry.dirty = entry.baseline !== signature(config, entry.rows, entry.ids);
        const label = form.querySelector('[data-default-dirty]');
        if (label) label.textContent = entry.dirty ? 'Niezapisane zmiany' : '';
        syncDirty();
      };
      const invalidate = () => { generation++; if (submit) submit.disabled = true; counts.classList.remove('valid', 'invalid'); counts.textContent = 'Przelicz podgląd przed zapisaniem.'; updateDirty(); };
      const capture = () => {
        body.querySelectorAll('tr').forEach((row, index) => {
          entry.rows[index].title = row.querySelector('[data-default-title]')?.value || '';
          row.querySelectorAll('[data-default-value]').forEach(input => { entry.rows[index].values[input.dataset.defaultValue] = input.value; });
        });
      };
      const draw = () => {
        body.innerHTML = entry.rows.map((row, index) => `<tr>${showTitle ? `<td><input data-default-title aria-label="Nazwa punktu ${index + 1}" value="${esc(basic.some(column => row.values[column.id]) ? '' : row.title)}" placeholder="Automatycznie z kolumn podstawowych" maxlength="4000"></td>` : ''}${columns.map(column => `<td><input data-default-value="${column.id}" aria-label="${esc(column.name)} · wiersz ${index + 1}" value="${esc(row.values[column.id] || '')}" maxlength="4000"></td>`).join('')}<td>${editable ? `<button type="button" class="mini danger-text" data-default-remove="${index}" aria-label="Usuń wiersz ${index + 1}">×</button>` : ''}</td></tr>`).join('');
        form.querySelector('[data-default-empty]').hidden = entry.rows.length > 0;
      };
      const syncTargets = () => {
        const leaves = [...targets.querySelectorAll('[data-default-controller]')];
        const sync = (checkbox, items) => { const count = items.filter(input => input.checked).length; checkbox.checked = !!items.length && count === items.length; checkbox.indeterminate = count > 0 && count < items.length; checkbox.disabled = !items.length; };
        targets.querySelectorAll('[data-default-area]').forEach(area => sync(area.querySelector('[data-default-area-toggle]'), [...area.querySelectorAll('[data-default-controller]')]));
        sync(targets.querySelector('[data-default-all]'), leaves);
        const selected = leaves.filter(input => input.checked);
        targets.querySelector('[data-default-target-summary]').textContent = `${selected.length} / ${leaves.length} sterowników`;
        entry.ids = selected.map(input => Number(input.dataset.defaultController));
      };
      targets.addEventListener('change', event => {
        if (event.target.matches('[data-default-all]')) targets.querySelectorAll('[data-default-controller]').forEach(input => { input.checked = event.target.checked; });
        else if (event.target.matches('[data-default-area-toggle]')) event.target.closest('[data-default-area]').querySelectorAll('[data-default-controller]').forEach(input => { input.checked = event.target.checked; });
        syncTargets(); capture(); invalidate();
      });
      form.addEventListener('change', event => { event.stopPropagation(); });
      form.addEventListener('input', event => { event.stopPropagation(); if (!event.target.matches('[data-default-paste]')) { capture(); invalidate(); } });
      form.querySelector('[data-default-add]')?.addEventListener('click', () => { if (entry.rows.length >= 500) return toast('Zestaw może zawierać do 500 wierszy', true); capture(); entry.rows.push({ key: crypto.randomUUID(), title: '', values: {} }); draw(); invalidate(); body.querySelector('tr:last-child input')?.focus(); });
      body.onclick = event => { const button = event.target.closest('[data-default-remove]'); if (!button) return; capture(); entry.rows.splice(Number(button.dataset.defaultRemove), 1); draw(); invalidate(); };
      form.querySelector('[data-default-paste-toggle]')?.addEventListener('click', () => { const panel = form.querySelector('.status-default-paste'); panel.hidden = !panel.hidden; if (!panel.hidden) panel.querySelector('textarea').focus(); });
      form.querySelector('[data-default-paste-add]').onclick = () => {
        capture(); const lines = form.querySelector('[data-default-paste]').value.split(/\r?\n/).filter(line => line.trim());
        if (entry.rows.length + lines.length > 500) return toast('Zestaw może zawierać do 500 wierszy', true);
        if (basic.length && lines.some(line => line.split(';').length > basic.length)) return toast('Liczba wartości w wierszu przekracza liczbę kolumn podstawowych', true);
        for (const line of lines) {
          const cells = line.split(';').map(value => value.trim());
          entry.rows.push({ key: crypto.randomUUID(), title: basic.length ? '' : line.trim(), values: Object.fromEntries(basic.map((column, index) => [column.id, cells[index] || ''])) });
        }
        form.querySelector('[data-default-paste]').value = ''; draw(); invalidate();
      };
      form.querySelector('[data-default-prune]')?.addEventListener('click', () => { capture(); entry.rows.forEach(row => config.stale_columns.forEach(column => { delete row.values[column.id]; })); form.querySelector('.status-default-stale').remove(); draw(); invalidate(); });
      const payload = () => { capture(); return { group_id: groupId, subgroup_id: subgroupId || null, revision: config.revision, layout_revision: config.layout_revision, rows: entry.rows, controller_ids: entry.ids }; };
      form.querySelector('[data-default-preview]')?.addEventListener('click', async event => {
        const version = generation; const button = event.currentTarget; button.disabled = true; submit.disabled = true; counts.classList.remove('valid', 'invalid');
        try {
          const result = await api('/api/status-defaults/preview', { method: 'POST', body: JSON.stringify(payload()) });
          if (version !== generation || !root.isConnected) return;
          counts.textContent = `Nowe: ${result.create} · istniejące bez zmian: ${result.existing} · usunięte ręcznie: ${result.manually_deleted} · sterowniki: ${result.controllers}`;
          counts.classList.add('valid'); submit.disabled = result.create > 2000;
        } catch (error) { if (root.isConnected) { counts.textContent = error.message; counts.classList.add('invalid'); } }
        finally { button.disabled = false; }
      });
      form.querySelector('[data-default-cancel]')?.addEventListener('click', () => { drafts.delete(key); syncDirty(); mount(root, groupId, subgroupId, editable); });
      form.onsubmit = async event => {
        event.preventDefault(); if (!submit || submit.disabled || saving) return;
        const input = JSON.stringify(payload()); saving = true;
        form.querySelector('fieldset').disabled = true;
        form.querySelectorAll('footer button').forEach(button => { button.disabled = true; });
        try {
          const saved = await api('/api/status-defaults/apply', { method: 'POST', body: input });
          drafts.delete(key); syncDirty();
          await loadData(true); toast(`Punkty domyślne zapisane · nowe: ${saved.created} · istniejące bez zmian: ${saved.existing}`);
        } catch (error) {
          if (root.isConnected) { counts.textContent = error.message; counts.classList.remove('valid'); counts.classList.add('invalid'); form.querySelector('fieldset').disabled = false; form.querySelectorAll('footer button:not([data-default-save])').forEach(button => { button.disabled = false; }); }
          toast(error.message, true);
        } finally { saving = false; if (root.isConnected) { form.querySelector('fieldset').disabled = !editable; form.querySelectorAll('footer button:not([data-default-save])').forEach(button => { button.disabled = false; }); } }
      };
      draw(); syncTargets(); updateDirty();
    } catch (error) {
      if (root.isConnected) { root.innerHTML = `<div class="status-default-stale" role="alert">${esc(error.message)}</div><button type="button" class="secondary" data-default-retry>Spróbuj ponownie</button>`; root.querySelector('[data-default-retry]').onclick = () => mount(root, groupId, subgroupId, editable); }
    }
  }
  return { mount, hasDirty, syncDirty, reset, forget, isSaving: () => saving };
}
