export function matchesStatusStates(item, columns, selected) {
  if (selected === null) return true;
  const states = columns.filter(column => column.field_type === 'status');
  return (states.length ? states.map(column => item.matrix_values?.[column.id] || item.status || 'Never checked') : [item.status || 'Never checked']).some(value => selected.has(value));
}

const compare = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true, sensitivity: 'base' });

// Document identity uses every basic field. Cells retain all source records, including duplicates.
export function buildStatusComparison(rows, columns, { controllers = [], controllerGroups = [] } = {}) {
  const basic = columns.filter(column => column.column_role === 'basic');
  const controllerMap = new Map(controllers.map(item => [Number(item.id), item]));
  const areaMap = new Map(controllerGroups.map((item, index) => [Number(item.id), { ...item, order: index }]));
  const documents = new Map(), scopes = new Map(), nodes = new Map();
  const path = area => area?.path_label || area?.path_names?.join(' / ') || area?.name || '';
  function nodeFor(id, visiting = new Set()) {
    if (nodes.has(id)) return nodes.get(id);
    const area = areaMap.get(id); if (!area || visiting.has(id)) return null;
    visiting.add(id);
    const node = { id, label: path(area), order: area.order, children: [], scopes: [], count: 0, parent: nodeFor(Number(area.parent_id), visiting) };
    nodes.set(id, node); if (node.parent) node.parent.children.push(node);
    return node;
  }
  for (const item of rows) {
    const values = basic.map(column => String(item.matrix_values?.[column.id] ?? '').trim());
    const main = values.findIndex(Boolean);
    const title = main >= 0 ? values[main] : item.function_detail || item.test_id || `Punkt ${item.id}`;
    const docKey = JSON.stringify(main >= 0 ? ['basic', ...values] : ['title', title]);
    if (!documents.has(docKey)) documents.set(docKey, { key: docKey, title, details: basic.flatMap((column, index) => index !== main && values[index] ? [{ name: column.name, value: values[index] }] : []) });
    const controller = controllerMap.get(Number(item.controller_id));
    const wholeArea = Number(item.controller_group_id) || null;
    const areaId = wholeArea || Number(controller?.group_id) || null;
    const area = areaMap.get(areaId);
    const scopeKey = wholeArea ? `area:${wholeArea}` : `plc:${item.controller_id || 0}`;
    if (!scopes.has(scopeKey)) {
      const code = controller?.leaf_code || item.controller || controller?.code || '';
      const scope = { key: scopeKey, areaId, wholeArea, label: path(area) || item.controller_path || item.scope_path || item.scope_label || code || 'Cały projekt', subtitle: wholeArea ? 'Cały obszar' : code, cells: new Map() };
      scopes.set(scopeKey, scope);
      const node = nodeFor(areaId); if (node) node.scopes.push(scope);
    }
    const scope = scopes.get(scopeKey);
    if (!scope.cells.has(docKey)) scope.cells.set(docKey, []);
    scope.cells.get(docKey).push(item);
  }
  const count = node => {
    node.children.sort((a, b) => a.order - b.order);
    node.scopes.sort((a, b) => Number(Boolean(b.wholeArea)) - Number(Boolean(a.wholeArea)) || compare(a.subtitle, b.subtitle));
    node.count = node.scopes.length + node.children.reduce((sum, child) => sum + count(child), 0);
    return node.count;
  };
  const roots = [...nodes.values()].filter(node => !node.parent).sort((a, b) => a.order - b.order);
  roots.forEach(count);
  return {
    documents: [...documents.values()].sort((a, b) => compare(a.title, b.title) || compare(JSON.stringify(a.details), JSON.stringify(b.details)) || compare(a.key, b.key)),
    scopes: [...scopes.values()], roots,
    unassigned: [...scopes.values()].filter(scope => !nodes.has(scope.areaId)).sort((a, b) => compare(a.label, b.label) || compare(a.subtitle, b.subtitle))
  };
}

export function statusPivotMinWidth(keys, widths = {}) {
  return keys.reduce((sum, key, index) => { const width = Number(widths?.[key]); return sum + (Number.isFinite(width) && width > 0 ? width : index ? 150 : 240); }, 0);
}

export function statusPivotTableHtml(rows, columns, { state, escapeHtml: esc, cellHtml, columnAttributes, displayDateTime, keyPrefix, allColumns = columns }) {
  const model = buildStatusComparison(rows, allColumns, state);
  const fields = columns.filter(column => column.column_role !== 'basic');
  const statuses = fields.filter(column => column.field_type === 'status'), text = fields.filter(column => column.field_type !== 'status');
  const definitions = new Map((state.config?.status_workflow_states || []).map(item => [item.value, item.label]));
  const scopeKey = `${keyPrefix}comparison`, labelKey = `comparison-scope:${keyPrefix}`;
  const documentKey = doc => `comparison-doc:${keyPrefix}${doc.key}`;
  const resize = key => `<i class="status-column-resizer" data-status-column-resizer="${esc(key)}" title="Przeciągnij, aby zmienić szerokość. Dwuklik przywraca dopasowanie."></i>`;
  const legend = `<div class="status-comparison-legend" aria-label="Legenda tabeli">${statuses.length ? '<span>Kolejność symboli:</span>' : ''}${statuses.map((field, index) => `<span data-status-comparison-legend="${field.id}" title="${esc(field.description || field.name)}"><b>${index + 1}</b>${esc(field.name)}</span>`).join('')}<small>— brak punktu w widoku</small></div>`;
  const pointHtml = (item, duplicate) => {
    const tooltip = field => { const value = item.matrix_values?.[field.id] ?? (field.field_type === 'status' ? item.status : ''); return `${field.name}: ${field.field_type === 'status' ? definitions.get(value) || value || '—' : value || '—'}${field.description ? `\n${field.description}` : ''}`; };
    return `<div class="status-comparison-point" data-status-comparison-point="${item.id}" data-status-pivot-record="${item.id}">
      ${duplicate ? `<small class="status-comparison-identifier">${esc(item.test_id || `Punkt ${item.id}`)}</small>` : ''}
      <div class="status-comparison-symbols" style="--comparison-symbol-columns:${Math.max(1, Math.min(3, statuses.length))}">${statuses.map(field => `<span class="matrix-cell status">${cellHtml(item, field, tooltip(field))}</span>`).join('')}</div>
      ${text.map(field => `<div class="matrix-cell text status-comparison-text"><small>${esc(field.name)}</small>${cellHtml(item, field, tooltip(field))}</div>`).join('')}
      ${fields.length ? '' : '<small>Szczegóły punktu</small>'}
      <button type="button" class="mini status-comparison-details" data-status-open="${item.id}" aria-label="Szczegóły: ${esc(item.function_detail)}" title="Szczegóły, edycja i historia punktu">•••</button>
      ${item.edit_locked ? '<span class="status-comparison-lock" title="Edycja punktu zablokowana">🔒</span>' : ''}
      ${!state.hiddenColumns.status?.has('progress_updated') && item.progress_updated_at ? `<small class="status-comparison-updated" title="Ostatnia aktualizacja postępu">${displayDateTime(item.progress_updated_at)} · ${esc(item.progress_updated_by_name || 'użytkownik historyczny')}</small>` : ''}
    </div>`;
  };
  const scopeHtml = (scope, depth) => `<tr data-status-comparison-scope="${esc(scope.key)}"><th class="status-comparison-scope-label" scope="row" style="--scope-depth:${Math.min(depth, 3)}"><b>${esc(scope.label)}</b><small>${esc(scope.subtitle)}</small></th>${model.documents.map(doc => {
    const items = scope.cells.get(doc.key) || [];
    return `<td class="status-comparison-cell">${items.length ? items.slice().sort((a, b) => Number(a.id) - Number(b.id)).map(item => pointHtml(item, items.length > 1)).join('') : '<span class="status-comparison-empty" title="Brak punktu w tym zakresie i aktywnych filtrach">—</span>'}</td>`;
  }).join('')}</tr>`;
  function areaHtml(node, depth) {
    // Omit empty/unary navigation levels; the complete path remains in each scope label.
    const heading = node.count > 1 && (node.scopes.length > 0 || node.children.length > 1);
    const key = `${keyPrefix}comparison-area:${node.id}`, collapsed = heading && state.collapsedStatusGroups.has(key);
    const header = heading ? `<tr class="status-comparison-area"><th class="status-comparison-scope-label" scope="rowgroup" style="--scope-depth:${Math.min(depth, 3)}"><button type="button" data-status-global-toggle="${esc(key)}" aria-expanded="${!collapsed}"><i>${collapsed ? '▸' : '▾'}</i><span>${esc(node.label)}</span></button></th><td colspan="${model.documents.length}">${node.count} zakresów</td></tr>` : '';
    return header + (collapsed ? '' : node.scopes.map(scope => scopeHtml(scope, depth + Number(heading))).join('') + node.children.map(child => areaHtml(child, depth + Number(heading))).join(''));
  }
  const headers = `<tr><th class="status-comparison-scope-label status-resizable-column" ${columnAttributes(labelKey)}>Obszar / sterownik${resize(labelKey)}</th>${model.documents.map(doc => `<th class="status-comparison-document status-resizable-column" data-status-comparison-document ${columnAttributes(documentKey(doc))}><b>${esc(doc.title)}</b>${doc.details.map(field => `<small>${esc(field.name)}: ${esc(field.value)}</small>`).join('')}${resize(documentKey(doc))}</th>`).join('')}</tr>`;
  const body = model.roots.map(node => areaHtml(node, 0)).join('') + model.unassigned.map(scope => scopeHtml(scope, 0)).join('');
  const minWidth = statusPivotMinWidth([labelKey, ...model.documents.map(documentKey)], state.statusColumnWidths);
  return `<section class="status-comparison">${legend}<div class="tablewrap status-matrix-table status-pivot-table status-comparison-table" data-status-pivot-scroll="${esc(scopeKey)}"><table style="min-width:${minWidth}px"><caption>Porównanie dokumentów według obszarów i sterowników</caption><colgroup><col ${columnAttributes(labelKey)}>${model.documents.map(doc => `<col ${columnAttributes(documentKey(doc))}>`).join('')}</colgroup><thead>${headers}</thead><tbody>${body}</tbody></table></div></section>`;
}
