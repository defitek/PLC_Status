export function matchesStatusStates(item, columns, selected) {
  if (selected === null) return true;
  const states = columns.filter(column => column.field_type === 'status');
  return (states.length ? states.map(column => item.matrix_values?.[column.id] || item.status || 'Never checked') : [item.status || 'Never checked']).some(value => selected.has(value));
}

// Every point keeps its own column, including repeated document names across PLCs.
export function sortStatusPivotRows(rows, columns, scopeLabel) {
  const basic = columns.filter(column => column.column_role === 'basic');
  const title = item => basic.map(column => String(item.matrix_values?.[column.id] ?? '').trim()).filter(Boolean).join(' · ') || item.function_detail || item.test_id || '';
  const compare = (left, right) => String(left).localeCompare(String(right), 'pl', { numeric: true, sensitivity: 'base' });
  return [...rows].sort((a, b) => compare(title(a), title(b)) || compare(scopeLabel(a), scopeLabel(b)) || Number(a.id) - Number(b.id));
}

export function statusPivotMinWidth(keys, widths = {}) {
  return keys.reduce((sum, key, index) => { const width = Number(widths?.[key]); return sum + (Number.isFinite(width) && width > 0 ? width : index ? 125 : 175); }, 0);
}

export function statusPivotTableHtml(rows, columns, { state, escapeHtml: esc, controllerLabel, cellHtml, columnAttributes, displayDateTime, keyPrefix }) {
  const basic = columns.filter(column => column.column_role === 'basic');
  const fields = columns.filter(column => column.column_role !== 'basic');
  const resize = key => `<i class="status-column-resizer" data-status-column-resizer="${esc(key)}" title="Przeciągnij, aby zmienić szerokość kolumny. Dwuklik przywraca dopasowanie."></i>`;
  const sortLabel = column => `<button type="button" class="matrix-sort-button" data-status-sort-column="${column.id}" title="${esc(column.description || `Sortuj punkty według: ${column.name}`)}"><span>${esc(column.name)}</span><i>${state.statusMatrixSort.key === 'column' && Number(state.statusMatrixSort.columnId) === Number(column.id) ? state.statusMatrixSort.direction > 0 ? '↑' : '↓' : '↕'}</i></button>`;
  const scopeKey = `${keyPrefix}pivot`;
  const controllers = new Map((state.controllers || []).map(controller => [controller.id, controller]));
  const areas = new Map((state.controllerGroups || []).map(area => [area.id, area]));
  const scope = item => {
    const controller = controllers.get(item.controller_id);
    const area = areas.get(item.controller_group_id);
    const short = item.controller_group_id ? area?.name || item.scope_label || controllerLabel(item) : controller?.leaf_code || item.controller || controllerLabel(item);
    const full = item.controller_path || item.scope_path || controller?.hierarchy_label || controllerLabel(item) || 'Cały projekt';
    return `<small class="status-pivot-record-scope" title="${esc([full, item.function_group_name, item.test_id].filter(Boolean).join(' · '))}">${esc(short || 'Cały projekt')}</small>`;
  };
  const labelKey = `pivot-label:${keyPrefix}`;
  const attributes = item => columnAttributes(`pivot-record:${item.id}`);
  const open = item => `<button type="button" class="mini status-pivot-details" data-status-open="${item.id}" aria-label="Szczegóły: ${esc(item.function_detail)}" title="Otwórz szczegóły punktu">•••</button>`;
  const headingRows = (basic.length ? basic : [null]).map((column, index) => `<tr><th class="status-pivot-label status-resizable-column" scope="row" ${columnAttributes(labelKey)}>${column ? sortLabel(column) : '<span>Punkt</span>'}${index ? '' : resize(labelKey)}</th>${rows.map(item => `<th class="status-pivot-record status-resizable-column" ${attributes(item)} data-status-pivot-record="${item.id}" scope="col"><div class="status-pivot-record-content ${column ? 'matrix-cell text' : ''}">${column ? cellHtml(item, column) : `<span>${esc(item.function_detail || item.test_id)}</span>`}${index ? '' : open(item)}${item.edit_locked ? '<span class="status-pivot-lock" title="Edycja punktu zablokowana">🔒</span>' : ''}</div>${index ? '' : scope(item)}${index ? '' : resize(`pivot-record:${item.id}`)}</th>`).join('')}</tr>`).join('');
  const body = fields.map(column => `<tr data-status-pivot-field="${column.id}"><th class="status-pivot-label" scope="row" title="${esc(column.description || '')}" ${columnAttributes(labelKey)}>${sortLabel(column)}</th>${rows.map(item => `<td class="matrix-cell ${column.field_type}" data-status-pivot-record="${item.id}" ${attributes(item)}>${cellHtml(item, column)}</td>`).join('')}</tr>`).join('');
  const updated = state.hiddenColumns.status?.has('progress_updated') ? '' : `<tfoot><tr><th class="status-pivot-label" scope="row" ${columnAttributes(labelKey)}>Ostatnia aktualizacja</th>${rows.map(item => `<td class="matrix-last-update" ${attributes(item)}>${item.progress_updated_at ? `<b>${displayDateTime(item.progress_updated_at)}</b><small>${esc(item.progress_updated_by_name || 'użytkownik historyczny')}</small>` : '<span>Brak zmian postępu</span>'}</td>`).join('')}</tr></tfoot>`;
  const minWidth = statusPivotMinWidth([labelKey, ...rows.map(item => `pivot-record:${item.id}`)], state.statusColumnWidths);
  return `<div class="tablewrap status-matrix-table status-pivot-table" data-status-pivot-scroll="${esc(scopeKey)}"><table style="min-width:${minWidth}px"><caption class="sr-only">Widok Pivot · punkty ze wszystkich wybranych obszarów</caption><colgroup><col ${columnAttributes(labelKey)}>${rows.map(item => `<col ${attributes(item)}>`).join('')}</colgroup><thead>${headingRows}</thead><tbody>${body || `<tr><td colspan="${rows.length + 1}" class="empty">Brak widocznych podpunktów. Zmień wybór kolumn.</td></tr>`}</tbody>${updated}</table></div>`;
}
