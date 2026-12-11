export function createStatusBoardUI({ state, $, $$, escapeHtml: esc, api, uiForm, toast, loadData, renderStatus, refreshConfigPanel, downloadBlob }) {
  const all = () => state.config.status_boards || [];
  function current() {
    const project = state.me.current_project.id;
    if (state.statusBoardProject !== project) { state.statusBoardProject = project; state.statusBoardId = null; }
    const selected = all().find(board => board.id === Number(state.statusBoardId) && (board.active || state.configPanel === 'status_matrix')) || all().find(board => board.active) || all()[0];
    state.statusBoardId = selected?.id; return selected;
  }
  function select(id) {
    state.statusBoardId = Number(id);
    state.statusMatrixQuery = ''; state.statusFunctionGroupFilter = '';
    state.hiddenColumns.status = new Set(); state.statusMatrixSort = { key: '', columnId: null, direction: 1 };
    state.activeSavedView.status = null;
    if (state.configPanel === 'status_matrix') refreshConfigPanel();
    else renderStatus();
  }
  function tabs(config = false, inline = false) {
    const selected = current();
    if (!selected) return '';
    const manager = ['system_admin', 'project_admin', 'moderator'].includes(state.me.role);
    return `<div class="${inline ? 'status-board-inline' : 'status-board-bar'}"><div class="status-board-tabs" role="group" aria-label="Tablice statusu">${all().filter(board => config || board.active).map(board => `<button type="button" class="secondary ${board.id === selected.id ? 'active-toggle' : ''}" data-status-board="${board.id}" aria-pressed="${board.id === selected.id}">${esc(board.name)}${board.active ? '' : ' · Nieaktywna'}</button>`).join('')}</div>${manager ? `<div class="status-board-actions"><button class="mini" type="button" data-status-board-new>+ Tablica</button>${config ? '<button class="mini" type="button" data-status-board-order>Kolejność tablic</button><button class="mini" type="button" data-status-board-edit>Edytuj tablicę</button><button class="mini" type="button" data-status-board-active>' + (selected.active ? 'Deaktywuj tablicę' : 'Aktywuj tablicę') + '</button><button class="mini" type="button" data-status-boards-export>Eksportuj zestaw JSON</button>' : ''}</div>` : ''}</div>${!selected.active ? '<p class="status-board-notice">Tablica nieaktywna · ukryta w bieżącym projekcie. Aktywuj ją, aby przywrócić punkty z ich dotychczasową zawartością.</p>' : ''}`;
  }
  async function edit(id = null) {
    const board = id ? all().find(item => item.id === Number(id)) : null;
    const result = await uiForm({ title: board ? 'Edytuj tablicę statusu' : 'Nowa tablica statusu',
      description: board ? 'Deaktywacja zachowuje punkty, historię i powiązania. Układ zakładek zmienisz przyciskiem „Kolejność tablic”.' : 'Nowa tablica ma niezależny układ i postęp. Kopiowane punkty otrzymają nowe identyfikatory; komentarze, historia i powiązania pozostają w źródle.',
      fields: [
        { name: 'name', label: 'Nazwa tablicy', value: board?.name || '', required: true },
        { name: 'description', label: 'Opis', type: 'textarea', value: board?.description || '', full: true, rows: 2 },
        ...(!board ? [
          { name: 'source_board_id', label: 'Skopiuj układ z tablicy', type: 'select', options: [{ value: '', label: 'Pusta tablica' }, ...all().map(item => ({ value: item.id, label: item.name }))] },
          { name: 'copy_points', label: 'Skopiuj także punkty i ich wartości (bez historii i powiązań)', type: 'checkbox', value: false, full: true }
        ] : [])
      ], submitLabel: 'Zapisz tablicę' });
    if (!result) return;
    try {
      const saved = await api('/api/status-boards' + (id ? `/${id}` : ''), { method: id ? 'PATCH' : 'POST', body: JSON.stringify(result) });
      state.statusBoardId = saved.id; await loadData(true); toast('Tablica została zapisana');
    } catch (error) { toast(error.message, true); }
  }
  async function toggleActive() {
    const board = current();
    try {
      await api(`/api/status-boards/${board.id}`, { method: 'PATCH', body: JSON.stringify({ active: board.active ? 0 : 1 }) });
      await loadData(true); toast(board.active ? 'Tablica została deaktywowana' : 'Tablica została aktywowana');
    } catch (error) { toast(error.message, true); }
  }
  async function reorder() {
    const rows = [...all()];
    const promise = uiForm({ title: 'Kolejność tablic statusu', description: 'Przestaw tablice strzałkami. Kolejność obowiązuje w całym projekcie i zostanie zmieniona po zapisaniu.', submitLabel: 'Zapisz kolejność', fields: [{ type: 'html', full: true, html: '<div class="status-board-order" id="status-board-order-list"></div>' }] });
    const root = $('#status-board-order-list');
    const draw = () => { root.innerHTML = rows.map((board, index) => `<div class="status-board-order-row" data-board-order-id="${board.id}"><span class="status-board-order-position">${index + 1}</span><span>${esc(board.name)}${board.active ? '' : ' · Nieaktywna'}</span><button type="button" class="mini" data-board-order-move="${index}:up" aria-label="Przesuń ${esc(board.name)} w górę" ${index ? '' : 'disabled'}>↑</button><button type="button" class="mini" data-board-order-move="${index}:down" aria-label="Przesuń ${esc(board.name)} w dół" ${index < rows.length - 1 ? '' : 'disabled'}>↓</button></div>`).join(''); };
    root.onclick = event => {
      const button = event.target.closest('[data-board-order-move]'); if (!button) return;
      const [raw, direction] = button.dataset.boardOrderMove.split(':'); const index = Number(raw); const next = index + (direction === 'up' ? -1 : 1);
      if (next < 0 || next >= rows.length) return;
      [rows[index], rows[next]] = [rows[next], rows[index]]; draw();
      root.querySelector(`[data-board-order-move="${next}:${direction}"]`)?.focus({ preventScroll: true });
    };
    draw();
    if (!await promise) return;
    try { await api('/api/status-boards/order', { method: 'PATCH', body: JSON.stringify({ ids: rows.map(board => board.id) }) }); await loadData(true); toast('Kolejność tablic została zapisana'); }
    catch (error) { toast(error.message, true); }
  }
  function bind() {
    $$('.status-board-tabs').forEach(tabs => {
      const active = tabs.querySelector('[aria-pressed="true"]');
      if (!active) return;
      const tabBox = active.getBoundingClientRect(); const viewport = tabs.getBoundingClientRect();
      if (tabBox.left < viewport.left) tabs.scrollLeft -= viewport.left - tabBox.left;
      else if (tabBox.right > viewport.right) tabs.scrollLeft += tabBox.right - viewport.right;
    });
    $$('[data-status-board]').forEach(button => button.onclick = () => select(button.dataset.statusBoard));
    $$('[data-status-board-new]').forEach(button => button.onclick = () => edit());
    $$('[data-status-board-edit]').forEach(button => button.onclick = () => edit(current().id));
    $$('[data-status-board-active]').forEach(button => button.onclick = toggleActive);
    $$('[data-status-board-order]').forEach(button => button.onclick = reorder);
    $$('[data-status-boards-export]').forEach(button => button.onclick = async () => {
      try { const payload = await api('/api/status-boards/export'); downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'tablice-statusu.json'); }
      catch (error) { toast(error.message, true); }
    });
  }
  async function importJSON(layout) {
    const bundle = layout.format === 'plc-status-boards' ? layout : { format: 'plc-status-boards', version: 1, boards: [{ name: layout.board?.name || 'Importowana tablica', description: layout.board?.description || '', groups: layout.groups }] };
    const result = await uiForm({ title: 'Miejsce importu tablic statusu', description: `Tablic w pliku: ${bundle.boards?.length || 0}. Import przenosi konfigurację. Punkty i wartości pracowników pozostają bez zmian. Przy powtarzających się nazwach nowych tablic dodamy dopisek „import”.`, fields: [
      { name: 'mode', label: 'Sposób importu', type: 'select', options: [{ value: 'existing', label: `Aktualizuj tablicę: ${current().name}`, disabled: bundle.boards?.length !== 1 }, { value: 'new', label: 'Utwórz niezależne tablice z pliku' }], value: bundle.boards?.length === 1 && current().active ? 'existing' : 'new' }
    ] });
    if (!result) return;
    const imported = await api('/api/status-boards/import', { method: 'POST', body: JSON.stringify({ ...bundle, mode: result.mode, board_id: current().id }) });
    state.statusBoardId = imported[0].id;
    await loadData(true); toast(`Zaimportowano ${imported.length} tablic`);
  }
  return { current, tabs, bind, select, importJSON };
}
