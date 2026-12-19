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

// Keep widths per document/subpoint, so hiding a field cannot resize a neighbouring field.
export function statusPivotWidthStyle(keys, widths = {}) {
  const width = (key, fallback) => { const saved = Number(widths?.[key]); return Number.isFinite(saved) && saved > 0 ? saved : fallback; };
  const scope = keys.find(key=>key.startsWith('comparison-scope:'));
  const valuesWidth = keys.filter(key=>key!==scope).reduce((sum,key)=>sum+width(key,key.endsWith(':text')?160:88),0);
  return scope ? width(scope,0) ? `${width(scope,0)+valuesWidth}px` : `calc(var(--comparison-scope-width, 240px) + ${valuesWidth}px)` : `${valuesWidth}px`;
}

// Fill the viewport without taking away each column's readable base width.
export function fitStatusPivotTable(table, widths = {}) {
  const columns = [...table.querySelectorAll('colgroup col')];
  if (!columns.length) return;
  const available = table.parentElement.clientWidth;
  if (!available) return;
  const scopeWidth = parseFloat(getComputedStyle(table).getPropertyValue('--comparison-scope-width')) || 240;
  const saved = key => Number.isFinite(Number(widths[key])) && Number(widths[key]) > 0;
  const base = columns.map((column, index) => {
    const key = column.dataset.statusColumnKey;
    const scope=key.startsWith('comparison-scope:');
    const value=saved(key)?Number(widths[key]):scope?scopeWidth:key.endsWith(':text')?160:88;
    return scope && scopeWidth<=160 ? Math.min(value,Math.max(160,available/2)) : value;
  });
  const minimum = base.reduce((sum, value) => sum + value, 0);
  const auto = columns.flatMap((column, index) => saved(column.dataset.statusColumnKey) ? [] : [index]);
  const grow = auto.length ? auto : columns.map((_, index) => index);
  const extra = Math.max(0, available - minimum) / grow.length;
  const growing = new Set(grow);
  const sizes = base.map((value, index) => value + (growing.has(index) ? extra : 0));
  if (scopeWidth <= 160) {
    const excess = Math.max(0, sizes[0] - Math.max(160, available / 2));
    const others = grow.filter(index => index > 0);
    const recipients = others.length ? others : columns.slice(1).map((_, index) => index + 1);
    if (excess && recipients.length) { sizes[0] -= excess; recipients.forEach(index => { sizes[index] += excess / recipients.length; }); }
  }
  columns.forEach((column, index) => { column.style.width = `${sizes[index]}px`; });
  table.style.width = `${Math.max(available, minimum)}px`;
  table.style.minWidth = `${minimum}px`;
}

export function statusPivotTableHtml(rows, columns, { state, escapeHtml: esc, cellHtml, displayDateTime, keyPrefix, allColumns = columns }) {
  const model = buildStatusComparison(rows, allColumns, state);
  const fields = columns.filter(column => column.column_role !== 'basic');
  // An all-hidden or basic-only layout still provides access to each original record.
  const slots = fields.length ? fields : [null];
  const showScope = !(state.controller && state.controller !== 'all' && model.scopes.length === 1);
  const definitions = new Map((state.config?.status_workflow_states || []).map(item => [item.value, item.label]));
  const scopeKey = `${keyPrefix}comparison`, labelKey = `comparison-scope:${keyPrefix}`;
  const columnAttributes = key => `data-status-column-key="${esc(key)}"`;
  const fieldKey = (doc, field) => `comparison-field:${keyPrefix}${doc.key}:${field?.id || 0}:${field?.field_type || 'details'}`;
  const resize = key => `<i class="status-column-resizer" data-status-column-resizer="${esc(key)}" title="Przeciągnij, aby zmienić szerokość. Dwuklik przywraca dopasowanie."></i>`;
  const focus = Boolean(state.statusFocus);
  const showUpdated = !focus && !state.hiddenColumns.status?.has('progress_updated');
  const blockRows = 1 + Number(showUpdated) + Number(!focus);
  const recordAttributes = item => `data-status-comparison-point="${item.id}" data-status-pivot-record="${item.id}"`;
  const details = item => `<button type="button" class="mini status-comparison-details" data-status-open="${item.id}" aria-label="Szczegóły i edycja: ${esc(item.function_detail)}" title="${esc([item.test_id, item.function_group_name, 'Szczegóły, edycja i historia punktu'].filter(Boolean).join(' · '))}">Szczegóły / edycja</button>`;
  const pointHtml = (item, field, first, duplicates) => {
    const value = field && (item.matrix_values?.[field.id] ?? (field.field_type === 'status' ? item.status : ''));
    const tooltip = field ? `${field.name}: ${field.field_type === 'status' ? definitions.get(value) || value || '—' : value || '—'}${field.description ? `\n${field.description}` : ''}` : '';
    return `<div class="status-comparison-point">
      ${duplicates && field ? `<small class="status-comparison-identifier" ${first ? `title="${esc(item.test_id || `Punkt ${item.id}`)}"` : 'aria-hidden="true"'}>${first ? esc(item.test_id || `Punkt ${item.id}`) : '&nbsp;'}</small>` : ''}
      <div class="status-comparison-value ${field ? `matrix-cell ${field.field_type}` : 'status-comparison-detail-only'}">${field ? cellHtml(item, field, tooltip) : `<small>${esc(item.test_id || `Punkt ${item.id}`)}</small>`}</div>
    </div>`;
  };
  const updateHtml = item => {
    if (!item.progress_updated_at) return '<span class="status-comparison-no-update">Brak zmian postępu</span>';
    const date = displayDateTime(item.progress_updated_at), author = item.progress_updated_by_name || 'użytkownik historyczny';
    return `<span title="${esc(`Ostatnia aktualizacja postępu: ${date} · ${author}`)}"><time datetime="${esc(item.progress_updated_at)}">${esc(date)}</time> · ${esc(author)}</span>`;
  };
  const scopeHtml = (scope, depth) => {
    const documents = model.documents.map(doc => (scope.cells.get(doc.key) || []).slice().sort((a, b) => Number(a.id) - Number(b.id)));
    const count = Math.max(1, ...documents.map(items => items.length));
    // Each original record owns its value row and two independently merged metadata cells.
    return Array.from({ length: count }, (_, index) => {
      const items = documents.map(points => points[index]);
      const values = `<tr data-status-comparison-scope="${esc(scope.key)}" class="${index ? 'status-comparison-continuation' : ''}">
        ${index || !showScope ? '' : `<th class="status-comparison-scope-label" scope="row" rowspan="${count * blockRows}" style="--scope-depth:${Math.min(depth, 3)}"><b>${esc(scope.label)}</b><small>${esc(scope.subtitle)}</small></th>`}
        ${items.map(item => {
          if (!item) return `<td class="status-comparison-cell status-comparison-missing status-comparison-document-start" colspan="${slots.length}" rowspan="${blockRows}"><span class="status-comparison-empty" title="Brak punktu w tym zakresie i aktywnych filtrach">—</span></td>`;
          return slots.map((field, fieldIndex) => `<td class="status-comparison-cell ${fieldIndex ? '' : 'status-comparison-document-start'}" ${recordAttributes(item)}>${pointHtml(item, field, fieldIndex === 0, count > 1)}</td>`).join('');
        }).join('')}</tr>`;
      const updates = showUpdated ? `<tr class="status-comparison-updates-row">${items.map(item => item ? `<td class="status-comparison-update status-comparison-document-start" colspan="${slots.length}" data-status-comparison-update="${item.id}" ${recordAttributes(item)}>${updateHtml(item)}</td>` : '').join('')}</tr>` : '';
      const actions = focus ? '' : `<tr class="status-comparison-actions-row">${items.map(item => item ? `<td class="status-comparison-actions status-comparison-document-start" colspan="${slots.length}" data-status-comparison-actions="${item.id}" ${recordAttributes(item)}>${item.edit_locked ? '<span class="status-comparison-lock" title="Edycja punktu zablokowana">🔒</span>' : ''}${details(item)}</td>` : '').join('')}</tr>`;
      return values + updates + actions;
    }).join('');
  };
  const hasMultipleControllers = node => node.scopes.filter(scope=>!scope.wholeArea && scope.key!=='plc:0').length>1 || node.children.some(hasMultipleControllers);
  const groupAreas = showScope && model.roots.some(hasMultipleControllers);
  function areaHtml(node, depth) {
    const heading = groupAreas && (node.scopes.length > 0 || node.children.length > 1);
    const key = `${keyPrefix}comparison-area:${node.id}`, collapsed = heading && state.collapsedStatusGroups.has(key);
    const header = heading ? `<tr class="status-comparison-area"><th class="status-comparison-scope-label" scope="row" style="--scope-depth:${Math.min(depth, 3)}"><button type="button" data-status-global-toggle="${esc(key)}" aria-expanded="${!collapsed}"><i>${collapsed ? '▸' : '▾'}</i><span>${esc(node.label)}</span></button></th><td colspan="${model.documents.length * slots.length}">${node.count} zakresów</td></tr>` : '';
    return header + (collapsed ? '' : node.scopes.map(scope => scopeHtml(scope, depth + Number(heading))).join('') + node.children.map(child => areaHtml(child, depth + Number(heading))).join(''));
  }
  const headers = `<tr>${showScope ? `<th class="status-comparison-scope-label status-resizable-column" scope="col" rowspan="2" ${columnAttributes(labelKey)}>Obszar / sterownik${resize(labelKey)}</th>` : ''}${model.documents.map(doc => `<th class="status-comparison-document status-comparison-document-start" data-status-comparison-document scope="colgroup" colspan="${slots.length}"><b>${esc(doc.title)}</b>${doc.details.map(field => `<small>${esc(field.name)}: ${esc(field.value)}</small>`).join('')}</th>`).join('')}</tr>
    <tr>${model.documents.map(doc => slots.map((field, index) => `<th class="status-comparison-field status-resizable-column ${index ? '' : 'status-comparison-document-start'}" scope="col" data-status-comparison-field="${field?.id || 0}" ${columnAttributes(fieldKey(doc, field))} title="${esc(field?.description || field?.name || (focus ? 'Punkt bez widocznych podpunktów' : 'Otwórz szczegóły punktu'))}"><span>${esc(field?.name || (focus ? 'Punkt' : 'Szczegóły'))}</span>${resize(fieldKey(doc, field))}</th>`).join('')).join('')}</tr>`;
  const body = model.roots.map(node => areaHtml(node, 0)).join('') + model.unassigned.map(scope => scopeHtml(scope, 0)).join('');
  const keys = [...(showScope ? [labelKey] : []), ...model.documents.flatMap(doc => slots.map(field => fieldKey(doc, field)))];
  const width = statusPivotWidthStyle(keys, state.statusColumnWidths);
  const notice = fields.length ? '' : `<p class="status-comparison-notice">${allColumns.some(column => column.column_role !== 'basic') ? focus ? 'Wszystkie podpunkty są ukryte. Zmień wybór kolumn.' : 'Wszystkie podpunkty są ukryte. Zmień wybór kolumn lub otwórz szczegóły punktu.' : focus ? 'Brak podpunktów w tym układzie.' : 'Brak podpunktów w tym układzie. Punkty są dostępne przez szczegóły.'}</p>`;
  return `<section class="status-comparison">${notice}<div class="tablewrap status-matrix-table status-pivot-table status-comparison-table" data-status-pivot-scroll="${esc(scopeKey)}"><table style="width:100%;min-width:${width}"><caption>Porównanie punktów według obszarów i sterowników. Kreska oznacza brak punktu w widoku.</caption><colgroup>${showScope ? `<col ${columnAttributes(labelKey)}>` : ''}${model.documents.map(doc => slots.map(field => `<col class="status-comparison-${field?.field_type || 'details'}-col" ${columnAttributes(fieldKey(doc, field))}>`).join('')).join('')}</colgroup><thead>${headers}</thead><tbody>${body}</tbody></table></div><small class="status-comparison-empty-note">— brak punktu w widoku</small></section>`;
}
