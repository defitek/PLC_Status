const paths = {
  chevron: '<path d="m9 5 7 7-7 7"/>', down: '<path d="m6 9 6 6 6-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9H3Z"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H4v13h4"/>',
  sort: '<path d="M5 3v18m-3-3 3 3 3-3M12 5h9M12 11h6M12 17h3"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  check: '<path d="m5 12 4 4L19 6"/>', text: '<path d="M4 5h16M12 5v14M8 19h8"/>',
  status: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  link: '<path d="m10 13 4-4M8 15l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0M16 9l1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0"/>'
};
const icon = name => `<svg class="sc-icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.board}</svg>`;

export function createStatusConfiguratorUI({ state, $, escapeHtml: esc, currentBoard, groupsForBoard, defaults, uiForm, uiConfirm, api, toast, loadData, refresh }) {
  const workspaces = new Map();
  const workspace = () => {
    const key = `${state.me.current_project?.id}:${currentBoard()?.id}`;
    if (!workspaces.has(key)) workspaces.set(key, { groupId: null, subgroupId: null, view: 'layout', expanded: new Set(), query: '' });
    return workspaces.get(key);
  };
  function selection() {
    const current = workspace(); const groups = groupsForBoard();
    const group = groups.find(item => item.id === current.groupId) || groups[0];
    const subgroup = group?.subgroups?.find(item => item.id === current.subgroupId) || null;
    if (current.groupId && group?.id !== current.groupId || current.subgroupId && !subgroup) current.query = '';
    current.groupId = group?.id || null; current.subgroupId = subgroup?.id || null;
    return { current, groups, group, subgroup, scope: subgroup || group };
  }
  function select(groupId, subgroupId = null) {
    const current = workspace(); current.groupId = Number(groupId); current.subgroupId = Number(subgroupId) || null;
    if (subgroupId) current.expanded.add(Number(groupId));
  }
  function open() {
    const current = workspace(); current.groupId = null; current.subgroupId = null; current.view = 'layout'; current.expanded.clear(); current.query = '';
  }
  const menu = (label, content, className = '') => `<details class="sc-menu ${className}"><summary>${label}${icon('down')}</summary><div class="sc-menu-items">${content}</div></details>`;
  function boardBar(manager) {
    const board = currentBoard(); if (!board) return '';
    return `<header class="sc-board-bar"><span class="sc-board-symbol">${icon('board')}</span><label class="sc-board-picker"><small>Tablica statusowa</small><select data-status-board-select aria-label="Tablica statusowa">${(state.config.status_boards || []).map(item => `<option value="${item.id}" ${item.id === board.id ? 'selected' : ''}>${esc(item.name)}${item.active ? '' : ' · Nieaktywna'}</option>`).join('')}</select></label><span class="sc-active-badge ${board.active ? '' : 'inactive'}">${board.active ? 'Aktywna' : 'Nieaktywna'}</span>${manager ? `<div class="sc-board-tools"><button type="button" class="secondary" data-status-board-new>${icon('plus')}Nowa tablica</button>${menu('Opcje tablicy', `<small>Zarządzanie tablicą</small><button type="button" data-status-board-edit>Nazwa i opis</button><button type="button" data-status-board-order>Kolejność tablic</button><button type="button" data-status-board-active>${board.active ? 'Deaktywuj tablicę' : 'Aktywuj tablicę'}</button><hr><section aria-label="Import i eksport"><small>Import / eksport</small>${board.active ? '<button type="button" id="status-layout-text-import">Importuj układ TXT</button><label class="button-file">Importuj układ / zestaw JSON<input type="file" id="status-layout-import" accept="application/json,.json"></label>' : ''}<button type="button" id="status-layout-text-export">Eksportuj układ TXT</button><button type="button" id="status-layout-export">Eksportuj układ JSON</button><button type="button" data-status-boards-export>Eksportuj zestaw JSON</button></section><hr><small>Wspólne dla projektu</small><button type="button" id="status-states-open">Stany punktów statusowych</button>`)}</div>` : ''}</header>${board.active ? '' : '<p class="status-board-notice">Tablica nieaktywna · podgląd konfiguracji i zachowanych punktów. Aktywuj ją, aby wprowadzić zmiany.</p>'}`;
  }
  function layout(group, subgroup, canEdit) {
    const scope = subgroup || group; const inherited = Boolean(scope.inheritance);
    const columns = inherited ? scope.columns || [] : scope.own_columns || scope.columns || [];
    const editable = canEdit && !inherited;
    const section = (role, title, description) => {
      const items = columns.filter(column => column.column_role === role);
      return `<section class="sc-column-section"><header><span class="sc-section-index">${role === 'basic' ? '01' : '02'}</span><div><h3>${title}</h3><p>${description}</p></div><div class="sc-section-tools">${canEdit && (!inherited || scope.inheritance.implicit) ? `<button type="button" class="secondary add-status-column" data-column-role="${role}" data-group="${group.id}" data-subgroup="${subgroup?.id || ''}">${icon('plus')}${role === 'basic' ? 'Dodaj kolumnę' : 'Dodaj podpunkt'}</button>` : ''}${editable && items.length > 1 ? `<button type="button" class="mini sc-icon-button" data-sc-order="${role}" title="Kolejność ${role === 'basic' ? 'kolumn podstawowych' : 'podpunktów'}" aria-label="Kolejność ${role === 'basic' ? 'kolumn podstawowych' : 'podpunktów'}">${icon('sort')}</button>` : ''}</div></header>${items.length ? `<div class="tablewrap sc-column-table"><table><thead><tr><th>${role === 'basic' ? 'Nazwa kolumny' : 'Podpunkt'}</th><th>Typ pola</th><th>Opis dla pracownika</th>${role === 'basic' ? '' : '<th class="sc-progress-cell">Wliczaj do postępu</th>'}<th><span class="sr-only">Opcje</span></th></tr></thead><tbody>${items.map(column => `<tr data-status-config-column="${column.id}"><td>${editable ? `<button type="button" class="sc-column-name edit-status-column" data-group="${group.id}" data-subgroup="${subgroup?.id || ''}" data-id="${column.id}">${esc(column.name)}</button>` : `<span class="sc-column-name">${esc(column.name)}</span>`}</td><td><span class="sc-field-type">${icon(column.field_type === 'text' ? 'text' : 'status')}${column.field_type === 'text' ? 'Tekst' : 'Status'}</span></td><td class="sc-column-description" title="${esc(column.description || '')}">${esc(column.description || '—')}</td>${role === 'basic' ? '' : `<td class="sc-progress-cell"><span class="sc-progress-value ${Number(column.include_in_progress) && column.field_type === 'status' ? 'yes' : ''}">${Number(column.include_in_progress) && column.field_type === 'status' ? `${icon('check')}Tak` : '—'}</span></td>`}<td class="sc-row-options">${editable ? menu(`<span class="sr-only">Opcje ${esc(column.name)}</span>${icon('more')}`, `<button type="button" class="edit-status-column" data-group="${group.id}" data-subgroup="${subgroup?.id || ''}" data-id="${column.id}">Edytuj</button><button type="button" class="danger-text delete-status-column" data-group="${group.id}" data-subgroup="${subgroup?.id || ''}" data-id="${column.id}">Usuń kolumnę…</button>`, 'sc-row-menu') : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty compact-empty">Brak elementów. Dodaj pierwszy przyciskiem powyżej.</div>'}</section>`;
    };
    return `<div class="sc-layout-hint">${icon('link')}<div><strong>${inherited ? 'Układ dziedziczony' : `Własny układ ${subgroup ? 'podgrupy' : 'grupy'}`}</strong><small>${inherited ? `${esc(scope.inheritance.label || group.name)}${scope.inheritance.implicit ? ' · pierwsza własna kolumna zastąpi automatyczne dziedziczenie' : ''}` : subgroup ? 'Kolumny są niezależne od grupy nadrzędnej.' : 'Ten układ jest dostępny dla podgrup dziedziczących.'}</small></div>${canEdit ? `<button type="button" class="sc-source-button ${subgroup ? 'edit-status-subgroup' : 'edit-status-group'}" data-group="${group.id}" data-id="${scope.id}">Zmień źródło układu${icon('chevron')}</button>` : ''}${inherited ? `<button type="button" class="sc-source-button" data-sc-source="${scope.inheritance.group_id}:${scope.inheritance.subgroup_id || 0}">Przejdź do źródła${icon('chevron')}</button>` : ''}</div>${section('basic', 'Kolumny podstawowe', 'Opisują element, który kontrolujesz.')}${section('subpoint', 'Podpunkty statusowe', 'Określają, co pracownik powinien sprawdzić.')}<footer class="sc-layout-footer">Kolumny podstawowe: ${columns.filter(column => column.column_role === 'basic').length} · Podpunkty statusowe: ${columns.filter(column => column.column_role !== 'basic').length}<span>Edytujesz: ${esc(group.name)}${subgroup ? ` / ${esc(subgroup.name)}` : ' / bezpośrednio w grupie'}</span></footer>`;
  }
  function render(manager) {
    const { current, groups, group, subgroup, scope } = selection();
    const canEdit = manager && Boolean(currentBoard()?.active);
    const tree = groups.map(item => `<section class="sc-tree-group" data-sc-tree-group="${item.id}"><div class="sc-tree-group-row"><button type="button" class="sc-tree-toggle" data-sc-expand="${item.id}" aria-expanded="${current.expanded.has(item.id)}" aria-label="${current.expanded.has(item.id) ? 'Zwiń' : 'Rozwiń'} ${esc(item.name)}">${icon('down')}</button><button type="button" class="sc-group-name ${item.id === group?.id && !subgroup ? 'selected' : ''}" data-sc-scope="${item.id}:0" ${item.id === group?.id && !subgroup ? 'aria-current="true"' : ''}>${icon('folder')}<span>${esc(item.name)}</span></button></div><div class="sc-tree-children" ${current.expanded.has(item.id) ? '' : 'hidden'}><button type="button" class="sc-scope-child" data-sc-scope="${item.id}:0">Bezpośrednio w grupie</button>${(item.subgroups || []).map(child => `<button type="button" class="sc-scope-child ${child.id === subgroup?.id ? 'selected' : ''}" data-sc-scope="${item.id}:${child.id}" ${child.id === subgroup?.id ? 'aria-current="true"' : ''}>${esc(child.name)}</button>`).join('')}</div></section>`).join('');
    const scopeOptions = canEdit && group ? menu(`Opcje ${subgroup ? 'podgrupy' : 'grupy'}`, `<button type="button" class="${subgroup ? 'edit-status-subgroup' : 'edit-status-group'}" data-group="${group.id}" data-id="${scope.id}">Zmień nazwę i opis</button>${subgroup ? '' : `<button type="button" class="add-status-subgroup" data-group="${group.id}">Dodaj podgrupę</button>${group.subgroups?.length > 1 ? '<button type="button" data-sc-order="subgroups">Kolejność podgrup</button>' : ''}<button type="button" class="copy-status-layout" data-group="${group.id}">Kopiuj układ grupy…</button>`}<hr><button type="button" class="danger-text ${subgroup ? 'delete-status-subgroup' : 'delete-status-group'}" data-group="${group.id}" data-id="${scope.id}">Usuń ${subgroup ? 'podgrupę' : 'grupę'}…</button>`) : '';
    return `<section class="status-matrix-config sc-configurator" data-sc-editable="${canEdit}">${boardBar(manager)}<div class="sc-workspace"><div class="sc-mobile-navigation"><button type="button" class="secondary" data-sc-mobile-nav aria-expanded="false">${icon('folder')}Wybierz grupę${icon('down')}</button><span>${esc(group?.name || 'Brak grup')}${subgroup ? ` / ${esc(subgroup.name)}` : ''}</span></div><aside class="sc-sidebar"><header><strong>Struktura tablicy</strong>${canEdit ? `<button type="button" class="secondary sc-icon-button" id="new-status-group" title="Dodaj grupę" aria-label="Dodaj grupę">${icon('plus')}</button>` : ''}</header><label class="sc-tree-search">${icon('search')}<input type="search" data-sc-search aria-label="Szukaj grupy lub podgrupy" placeholder="Szukaj grupy lub podgrupy…" value="${esc(current.query)}"></label><nav class="sc-tree" aria-label="Grupy i podgrupy statusu">${tree || '<div class="empty compact-empty">Brak grup. Dodaj pierwszą.</div>'}<p class="empty compact-empty" data-sc-no-results hidden>Brak pasujących grup.</p></nav><footer>${canEdit ? `<button type="button" class="secondary" data-sc-order="groups" ${groups.length < 2 ? 'disabled' : ''}>${icon('sort')}Ułóż kolejność</button>` : ''}<small>Grupy: ${groups.length} · Podgrupy: ${groups.reduce((sum, item) => sum + (item.subgroups?.length || 0), 0)}</small></footer></aside><section class="sc-detail">${group ? `<header class="sc-detail-header"><div class="sc-breadcrumb">${esc(group.name)}${icon('chevron')}${subgroup ? 'Podgrupa' : 'Punkty bezpośrednio w grupie'}</div><div class="sc-detail-heading"><div><h3>${esc(scope.name)}</h3><p>${esc(scope.description || `Ustawienia dotyczą ${subgroup ? 'wyłącznie tej podgrupy' : 'punktów bezpośrednio w tej grupie'}.`)}</p></div>${scopeOptions}</div><nav class="sc-tabs" aria-label="Zakres konfiguracji"><button type="button" data-sc-tab="layout" aria-pressed="${current.view === 'layout'}">${icon('board')}Kolumny i podpunkty</button><button type="button" data-sc-tab="defaults" aria-pressed="${current.view === 'defaults'}">${icon('copy')}Punkty domyślne<span>${scope.default_point_count || 0}</span></button></nav></header><div class="sc-detail-content">${current.view === 'layout' ? layout(group, subgroup, canEdit) : '<div id="status-default-inline"></div>'}</div>` : '<div class="sc-empty"><h3>Zacznij od utworzenia grupy</h3><p>Grupa porządkuje kolumny, podpunkty statusowe i domyślne wiersze.</p></div>'}</section></div></section>`;
  }
  async function reorder(kind) {
    const { groups, group, subgroup, scope } = selection();
    let records, model, title;
    if (kind === 'groups') { records = groups; model = 'status_groups'; title = 'Kolejność grup'; }
    else if (kind === 'subgroups') { records = group.subgroups || []; model = 'status_subgroups'; title = `Kolejność podgrup · ${group.name}`; }
    else { records = (scope.own_columns || scope.columns || []).filter(column => column.column_role === kind); model = 'status_columns'; title = `Kolejność ${kind === 'basic' ? 'kolumn podstawowych' : 'podpunktów'} · ${group.name}${subgroup ? ` / ${subgroup.name}` : ''}`; }
    if (records.length < 2) return;
    const ordered = [...records]; const original = records.map(item => item.id).join(',');
    const promise = uiForm({ title, description: 'Przestaw elementy strzałkami. Kolejność zmieni się dopiero po zapisaniu.', submitLabel: 'Zapisz kolejność', fields: [{ type: 'html', full: true, html: '<div class="status-board-order" id="status-config-order-list"></div>' }] });
    const root = $('#status-config-order-list');
    const draw = () => { root.innerHTML = ordered.map((item, index) => `<div class="status-board-order-row" data-sc-order-row="${item.id}"><span class="status-board-order-position">${index + 1}</span><span>${esc(item.name)}</span><button type="button" class="mini" data-sc-order-move="${index}:up" aria-label="Przesuń ${esc(item.name)} w górę" ${index ? '' : 'disabled'}>↑</button><button type="button" class="mini" data-sc-order-move="${index}:down" aria-label="Przesuń ${esc(item.name)} w dół" ${index < ordered.length - 1 ? '' : 'disabled'}>↓</button></div>`).join(''); };
    root.onclick = event => { const button = event.target.closest('[data-sc-order-move]'); if (!button) return; const [raw, direction] = button.dataset.scOrderMove.split(':'); const index = Number(raw), next = index + (direction === 'up' ? -1 : 1); if (next < 0 || next >= ordered.length) return; [ordered[index], ordered[next]] = [ordered[next], ordered[index]]; draw(); root.querySelector(`[data-sc-order-move="${next}:${direction}"]`)?.focus(); };
    draw(); if (!await promise || ordered.map(item => item.id).join(',') === original) return;
    try { await api('/api/reorder', { method: 'PATCH', body: JSON.stringify({ kind: model, ids: ordered.map(item => item.id) }) }); await loadData(true); toast('Kolejność została zapisana'); } catch (error) { toast(error.message, true); }
  }
  function bind() {
    const root = $('.sc-configurator'); if (!root) return;
    const { current, group, subgroup } = selection();
    root.querySelectorAll('[data-sc-scope],[data-sc-source]').forEach(button => button.onclick = () => { const [groupId, subgroupId] = (button.dataset.scScope || button.dataset.scSource).split(':').map(Number); select(groupId, subgroupId); refresh(); });
    root.querySelectorAll('[data-sc-tab]').forEach(button => button.onclick = () => { current.view = button.dataset.scTab; refresh(); });
    root.querySelector('[data-sc-mobile-nav]').onclick = event => { const open = root.classList.toggle('sc-nav-open'); event.currentTarget.setAttribute('aria-expanded', String(open)); };
    const search = root.querySelector('[data-sc-search]');
    const filter = () => { const query = search.value.trim().toLocaleLowerCase('pl'); current.query = search.value; let visible = 0; root.querySelectorAll('[data-sc-tree-group]').forEach(section => { section.hidden = !section.textContent.toLocaleLowerCase('pl').includes(query); if (!section.hidden) visible++; section.querySelector('.sc-tree-children').hidden = !query && !current.expanded.has(Number(section.dataset.scTreeGroup)); }); root.querySelector('[data-sc-no-results]').hidden = visible > 0; };
    search.oninput = event => { event.stopPropagation(); filter(); };
    root.querySelectorAll('[data-sc-expand]').forEach(button => button.onclick = () => { const id = Number(button.dataset.scExpand), expanded = !current.expanded.has(id); if (expanded) current.expanded.add(id); else current.expanded.delete(id); button.setAttribute('aria-expanded', String(expanded)); button.setAttribute('aria-label', `${expanded ? 'Zwiń' : 'Rozwiń'} ${button.closest('.sc-tree-group').querySelector('.sc-group-name').textContent.trim()}`); filter(); });
    root.querySelectorAll('[data-sc-order]').forEach(button => button.onclick = () => reorder(button.dataset.scOrder));
    root.addEventListener('click', event => { if (!event.target.closest('summary')) root.querySelectorAll('.sc-menu[open]').forEach(menu => { if (!menu.contains(event.target) || event.target.closest('button,label.button-file')) menu.open = false; }); });
    root.querySelectorAll('.sc-menu').forEach(menu => menu.addEventListener('toggle', () => { if (menu.open) root.querySelectorAll('.sc-menu[open]').forEach(other => { if (other !== menu) other.open = false; }); }));
    root.querySelectorAll('.sc-row-menu').forEach(menu => menu.addEventListener('toggle', () => {
      if (!menu.open) return;
      const popup = menu.querySelector('.sc-menu-items');
      const button = menu.querySelector('summary').getBoundingClientRect();
      const bounds = $('#config-full-dialog').getBoundingClientRect();
      const left = Math.max(bounds.left + 10, Math.min(button.right - popup.offsetWidth, bounds.right - popup.offsetWidth - 10));
      const top = button.bottom + popup.offsetHeight + 10 > bounds.bottom ? Math.max(bounds.top + 10, button.top - popup.offsetHeight - 5) : button.bottom + 5;
      popup.style.left = `${left}px`; popup.style.top = `${top}px`; popup.style.right = 'auto';
    }));
    root.addEventListener('keydown', event => { if (event.key === 'Escape' && root.querySelector('.sc-menu[open]')) { event.preventDefault(); event.stopPropagation(); const opened = root.querySelector('.sc-menu[open]'); opened.open = false; opened.querySelector('summary').focus(); } });
    filter();
    const tree = root.querySelector('.sc-tree');
    tree.scrollTop = current.treeScroll || 0;
    tree.onscroll = () => { current.treeScroll = tree.scrollTop; };
    requestAnimationFrame(() => {
      if (!root.isConnected) return;
      const selected = tree.querySelector('[aria-current="true"]');
      if (!selected?.getClientRects().length) return;
      const box = selected.getBoundingClientRect(), viewport = tree.getBoundingClientRect();
      if (box.top < viewport.top) tree.scrollTop -= viewport.top - box.top;
      else if (box.bottom > viewport.bottom) tree.scrollTop += box.bottom - viewport.bottom;
    });
    if (current.view === 'defaults' && group) defaults.mount($('#status-default-inline'), group.id, subgroup?.id || null, root.dataset.scEditable === 'true');
    defaults.syncDirty();
  }
  async function canClose() {
    if (defaults.isSaving()) { toast('Trwa zapisywanie punktów domyślnych. Poczekaj na zakończenie.'); return false; }
    if (defaults.hasDirty() && !await uiConfirm('Odrzuć niezapisane punkty domyślne?', 'Masz niezapisane wiersze lub zakresy. Zamknięcie konfiguratora odrzuci szkice ze wszystkich edytowanych grup.', 'Odrzuć i zamknij', true)) return false;
    defaults.reset(); return true;
  }
  return { render, bind, open, select, canClose };
}
