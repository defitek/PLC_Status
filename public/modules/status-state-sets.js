export function createStatusStateSetUI({ state, $, escapeHtml: esc, api, uiForm, uiConfirm, toast, loadData, refresh, statusSymbol, orderControls, editState }) {
  let selected = null, projectId = null;
  const sets = () => state.config.status_state_sets || [];
  function current() {
    if (projectId !== state.me.current_project?.id) { projectId = state.me.current_project?.id; selected = null; }
    const result = sets().find(set => set.id === selected) || sets().find(set => set.is_default) || sets()[0]; selected = result?.id; return result;
  }
  function render(canEdit) {
    const set = current(); if (!set) return '<div class="empty">Brak zestawów stanów.</div>';
    const admin = ['system_admin','project_admin'].includes(state.me.role);
    const allStates = state.config.status_workflow_states || [];
    const items = allStates.filter(item => set.state_ids.includes(item.id));
    return `<section class="status-state-config"><header class="state-sets-toolbar"><label><span>Zestaw stanów</span><select data-state-set-select>${sets().map(item => `<option value="${item.id}" ${item.id === set.id ? 'selected' : ''}>${esc(item.name)}${item.is_default ? ' · domyślny' : ''}</option>`).join('')}</select></label>${canEdit ? '<button type="button" class="secondary" data-state-set-new>+ Zestaw</button><button type="button" class="secondary" data-state-set-edit>Wybierz stany / edytuj zestaw</button><button type="button" class="secondary" id="new-status-state">+ Dodaj stan</button>' : ''}${admin && !set.is_default ? '<button type="button" class="mini danger-text" data-state-set-delete>Usuń zestaw</button>' : ''}</header><p class="sub">Zestaw określa stany dostępne w przypisanym podpunkcie. Definicje stanów są wspólne w projekcie. Stany początkowe i blokady pozostają dostępne dla automatyzacji.</p>${items.map(item => `<div class="settings-row">${canEdit ? orderControls('status_workflow_states', allStates, allStates.findIndex(state => state.id === item.id)) : '<span></span>'}<span title="${esc(item.description || '')}"><b>${esc(item.label)}</b><small class="sub">${esc(item.description || 'Bez opisu')} · ${item.included ? 'widoczny na listach' : 'wyłączony'}${item.counts_as_done ? ' · zamyka punkt' : ''}</small></span><span class="dictionary-legend">${statusSymbol(item.value)}</span>${canEdit ? `<button type="button" class="mini" data-state-edit="${item.id}">Edytuj stan</button>` : ''}${admin && !item.system_key ? `<button type="button" class="mini danger-text delete-status-state" data-id="${item.id}">Usuń stan</button>` : ''}</div>`).join('')}</section>`;
  }
  async function edit(id = null) {
    const set = id ? sets().find(set => set.id === id) : null;
    const members = new Set(set?.state_ids || current()?.state_ids || []);
    const picker = `<div class="state-set-picker" data-ui-multiselect="state_ids">${(state.config.status_workflow_states || []).map(item => {
      const core = ['never_checked','ready','blocked'].includes(item.system_key);
      return `<label><input type="checkbox" name="state_ids" value="${item.id}" ${core || members.has(item.id) ? 'checked' : ''} ${core ? 'disabled' : ''}><span>${esc(item.label)}${core ? ' · wymagany' : ''}</span></label>`;
    }).join('')}</div>`;
    const result = await uiForm({ title: set ? `Zestaw stanów · ${set.name}` : 'Nowy zestaw stanów', description: 'Wybierz stany udostępniane w podpunktach. Zmiana listy zachowuje dotychczasowe wartości punktów. Stan wspólny dla kilku zestawów ma jedną definicję.', submitLabel: 'Zapisz zestaw', fields: [
      ...(set?.is_default ? [{ type: 'html', full: true, html: '<p>Domyślny zestaw projektu</p>' }] : [{ name: 'name', label: 'Nazwa zestawu', value: set?.name || '', required: true }]),
      { type: 'html', full: true, html: picker }
    ] });
    if (!result) return;
    try { const saved = await api('/api/status-state-sets' + (set ? `/${set.id}` : ''), { method: set ? 'PATCH' : 'POST', body: JSON.stringify({ name: result.name || set?.name, state_ids: result.state_ids.map(Number) }) }); selected = saved.id; await loadData(true); toast('Zestaw stanów został zapisany'); } catch (error) { toast(error.message, true); }
  }
  function bind() {
    $('[data-state-set-select]')?.addEventListener('change', event => { selected = Number(event.target.value); refresh(); });
    $('[data-state-set-new]')?.addEventListener('click', () => edit());
    $('[data-state-set-edit]')?.addEventListener('click', () => edit(current().id));
    $('[data-state-set-delete]')?.addEventListener('click', async () => { const set = current(); if (!await uiConfirm('Usuń zestaw stanów', `Usuń zestaw „${set.name}”. Przypisane zestawy wymagają najpierw zmiany przypisania w podpunktach.`, 'Usuń zestaw', true)) return; try { await api(`/api/status-state-sets/${set.id}`, { method: 'DELETE' }); selected = null; await loadData(true); } catch (error) { toast(error.message, true); } });
    document.querySelectorAll('[data-state-edit]').forEach(button => button.onclick = () => editState(Number(button.dataset.stateEdit)));
  }
  return { current, render, bind };
}
