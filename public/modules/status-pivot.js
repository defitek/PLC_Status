export function matchesStatusStates(item, columns, selected) {
  if (selected === null) return true;
  const states = columns.filter(column => column.field_type === 'status');
  return (states.length ? states.map(column => item.matrix_values?.[column.id] || item.status || 'Never checked') : [item.status || 'Never checked']).some(value => selected.has(value));
}

// Transpose each record independently; equal document names never merge PLCs or records.
export function statusPivotBuckets(rows, withinFunctions = false) {
  const buckets = new Map();
  for (const item of rows) {
    const scope = item.controller_group_id ? `area:${item.controller_group_id}` : `plc:${item.controller_id || 0}`;
    const key = `${scope}${withinFunctions ? `:function:${item.function_group_id || 0}` : ''}`;
    if (!buckets.has(key)) buckets.set(key, { key, first: item, rows: [] });
    buckets.get(key).rows.push(item);
  }
  return [...buckets.values()];
}

export function statusPivotTableHtml(rows, columns, { state, escapeHtml: esc, controllerLabel, cellHtml, columnAttributes, displayDateTime, keyPrefix }) {
  const basic = columns.filter(column => column.column_role === 'basic');
  const fields = columns.filter(column => column.column_role !== 'basic');
  const within = state.statusFunctionGroupingMode === 'within';
  const buckets = statusPivotBuckets(rows, within);
  const resize = key => `<i class="status-column-resizer" data-status-column-resizer="${esc(key)}" title="Przeciągnij, aby zmienić szerokość kolumny. Dwuklik przywraca dopasowanie."></i>`;
  const sortLabel = column => `<button type="button" class="matrix-sort-button" data-status-sort-column="${column.id}" title="${esc(column.description || `Sortuj punkty według: ${column.name}`)}"><span>${esc(column.name)}</span><i>${state.statusMatrixSort.key === 'column' && Number(state.statusMatrixSort.columnId) === Number(column.id) ? state.statusMatrixSort.direction > 0 ? '↑' : '↓' : '↕'}</i></button>`;
  return buckets.map(bucket => {
    const scopeKey = `${keyPrefix}pivot:${bucket.key}`;
    const showHeading = buckets.length > 1 || state.statusShowControllerColumn || within;
    const collapsed = showHeading && state.collapsedStatusGroups.has(scopeKey);
    const label = `${controllerLabel(bucket.first) || 'Cały projekt'}${within ? ` · ${bucket.first.function_group_name || 'Bez grupy funkcyjnej'}` : ''}`;
    const title = showHeading ? `<header class="status-pivot-scope-heading"><button type="button" data-status-global-toggle="${esc(scopeKey)}" aria-expanded="${!collapsed}"><i>${collapsed ? '▸' : '▾'}</i>${esc(label)}<small>${bucket.rows.length} punktów</small></button></header>` : '';
    if (collapsed) return `<section class="status-pivot-scope" data-status-pivot-scope="${esc(bucket.key)}">${title}</section>`;
    const labelKey = `pivot-label:${keyPrefix}`;
    const attributes = item => columnAttributes(`pivot-record:${item.id}`);
    const open = item => `<button type="button" class="mini status-pivot-details" data-status-open="${item.id}" aria-label="Szczegóły: ${esc(item.function_detail)}" title="Otwórz szczegóły punktu">•••</button>`;
    const headingRows = (basic.length ? basic : [null]).map((column, index) => `<tr><th class="status-pivot-label status-resizable-column" scope="row" ${columnAttributes(labelKey)}>${column ? sortLabel(column) : '<span>Punkt</span>'}${index ? '' : resize(labelKey)}</th>${bucket.rows.map(item => `<th class="status-pivot-record status-resizable-column" ${attributes(item)} data-status-pivot-record="${item.id}" scope="col"><div class="status-pivot-record-content ${column ? 'matrix-cell text' : ''}">${column ? cellHtml(item, column) : `<span>${esc(item.function_detail || item.test_id)}</span>`}${index ? '' : open(item)}${item.edit_locked ? '<span class="status-pivot-lock" title="Edycja punktu zablokowana">🔒</span>' : ''}</div>${index ? '' : resize(`pivot-record:${item.id}`)}</th>`).join('')}</tr>`).join('');
    const body = fields.map(column => `<tr data-status-pivot-field="${column.id}"><th class="status-pivot-label" scope="row" title="${esc(column.description || '')}" ${columnAttributes(labelKey)}>${sortLabel(column)}</th>${bucket.rows.map(item => `<td class="matrix-cell ${column.field_type}" data-status-pivot-record="${item.id}" ${attributes(item)}>${cellHtml(item, column)}</td>`).join('')}</tr>`).join('');
    const updated = state.hiddenColumns.status?.has('progress_updated') ? '' : `<tfoot><tr><th class="status-pivot-label" scope="row" ${columnAttributes(labelKey)}>Ostatnia aktualizacja</th>${bucket.rows.map(item => `<td class="matrix-last-update" ${attributes(item)}>${item.progress_updated_at ? `<b>${displayDateTime(item.progress_updated_at)}</b><small>${esc(item.progress_updated_by_name || 'użytkownik historyczny')}</small>` : '<span>Brak zmian postępu</span>'}</td>`).join('')}</tr></tfoot>`;
    return `<section class="status-pivot-scope" data-status-pivot-scope="${esc(bucket.key)}">${title}<div class="tablewrap status-matrix-table status-pivot-table" data-status-pivot-scroll="${esc(scopeKey)}"><table style="min-width:${175 + 125 * bucket.rows.length}px"><caption class="sr-only">Widok Pivot · ${esc(label)}</caption><colgroup><col ${columnAttributes(labelKey)}>${bucket.rows.map(item => `<col ${attributes(item)}>`).join('')}</colgroup><thead>${headingRows}</thead><tbody>${body || `<tr><td colspan="${bucket.rows.length + 1}" class="empty">Brak widocznych podpunktów. Zmień wybór kolumn.</td></tr>`}</tbody>${updated}</table></div></section>`;
  }).join('');
}
