export function createStatusCellHints({state,escapeHtml:esc,columnsFor}){
  const tip=document.createElement('div');tip.id='status-cell-tooltip';tip.className='status-cell-tooltip';tip.setAttribute('role','tooltip');tip.hidden=true;
  if('showPopover' in tip)tip.setAttribute('popover','manual');
  document.body.append(tip);
  let anchor=null,lastPointer=null;
  const complete=value=>(state.config.status_workflow_states||[]).some(status=>status.value===value&&Number(status.counts_as_done));
  const label=value=>(state.config.status_workflow_states||[]).find(status=>status.value===value)?.label||value||'—';
  function content(item,column){
    const columns=columnsFor(item.status_group_id,item.status_subgroup_id);
    const rules=item.execution_conditions?.rules?.column_dependencies||{};
    const required=Object.hasOwn(rules,column.name)?rules[column.name]:[];
    const predecessors=required.map(name=>{
      const field=columns.find(field=>field.name===name&&field.field_type==='status');
      const value=field?(item.matrix_values?.[field.id]??item.status):null;
      return {name,value,done:Boolean(field&&complete(value)),exists:Boolean(field)};
    });
    const assignments=item.column_requirements||{};
    const ids=Object.hasOwn(assignments,column.name)?assignments[column.name]:[];
    const resources=[...new Set([...ids,...(item.requirement_ids||[])])].map(id=>{
      const requirement=(item.requirements||[]).find(row=>row.id===id)||(state.config.requirements||[]).find(row=>row.id===id);
      return {name:requirement?.name||`Zapotrzebowanie ${id}`,description:requirement?.description||'',wholeRow:!ids.includes(id)};
    });
    const value=item.matrix_values?.[column.id]??item.status;
    return `<header><b>${esc(column.name)}</b><span>${esc(label(value))}</span></header><small>${esc(item.function_detail||item.test_id||'')}</small>${column.description?`<p>${esc(column.description)}</p>`:''}
      <section><h4>Wymagane podpunkty</h4>${predecessors.length?`<ul>${predecessors.map(source=>`<li class="${source.done?'is-met':'is-missing'}"><b>${source.done?'✓':'○'} ${esc(source.name)}</b><span>${esc(source.exists?label(source.value):'Brak w układzie')}</span></li>`).join('')}</ul>`:'<small>Brak wymaganych podpunktów.</small>'}</section>
      ${predecessors.some(source=>!source.done)?'<p class="status-cell-missing">Najpierw ukończ wszystkie wymagane podpunkty tego wiersza.</p>':''}
      <section><h4>Przypisane zapotrzebowania</h4>${resources.length?`<ul>${resources.map(resource=>`<li><b>${esc(resource.name)}${resource.wholeRow?' <small>· cały wpis</small>':''}</b>${resource.description?`<span>${esc(resource.description)}</span>`:''}</li>`).join('')}</ul>`:'<small>Brak przypisanych zapotrzebowań.</small>'}</section>`;
  }
  function hide(){if(anchor){anchor.removeAttribute('aria-describedby');anchor=null;}if(tip.matches(':popover-open'))tip.hidePopover();tip.hidden=true;}
  function show(button,event){
    const item=state.status.find(item=>item.id===Number(button.dataset.id));if(!item)return hide();
    const column=columnsFor(item.status_group_id,item.status_subgroup_id).find(column=>column.id===Number(button.dataset.column));if(!column||column.field_type!=='status')return hide();
    if(anchor!==button)hide();anchor=button;
    tip.innerHTML=content(item,column);tip.hidden=false;button.setAttribute('aria-describedby',tip.id);
    if('showPopover' in tip&&!tip.matches(':popover-open'))tip.showPopover();
    const box=button.getBoundingClientRect(),width=tip.offsetWidth,height=tip.offsetHeight;
    const x=event?.clientX??box.left+box.width/2,y=event?.clientY??box.bottom;
    tip.style.left=`${Math.max(8,Math.min(innerWidth-width-8,x+12))}px`;
    tip.style.top=`${Math.max(8,y+12+height<=innerHeight-8?y+12:y-height-12)}px`;
  }
  document.addEventListener('pointerover',event=>{const button=event.target.closest?.('[data-status-hint]');if(button&&!button.contains(event.relatedTarget)){lastPointer={clientX:event.clientX,clientY:event.clientY};show(button,event);}});
  document.addEventListener('pointerout',event=>{if(anchor&&anchor.contains(event.target)&&!anchor.contains(event.relatedTarget))hide();});
  document.addEventListener('focusin',event=>{const button=event.target.closest?.('[data-status-hint]');if(button){lastPointer=null;show(button);}});
  document.addEventListener('focusout',event=>{if(anchor&&anchor.contains(event.target))hide();});
  document.addEventListener('pointerdown',hide,true);document.addEventListener('click',hide,true);
  document.addEventListener('keydown',event=>{if(event.key==='Escape')hide();});
  document.addEventListener('scroll',event=>{
    if(!anchor||tip.contains(event.target))return;
    if(!anchor.isConnected)return hide();
    const box=anchor.getBoundingClientRect(),keyboard=document.activeElement===anchor;
    const x=keyboard?box.left+box.width/2:lastPointer?.clientX,y=keyboard?box.top+box.height/2:lastPointer?.clientY;
    // A scroll queued by focus/hover must not erase a preview still under the pointer.
    if(x!==undefined&&y!==undefined&&anchor.contains(document.elementFromPoint(x,y)))show(anchor,keyboard?undefined:lastPointer);
    else hide();
  },true);window.addEventListener('resize',hide);
  return {hide};
}
