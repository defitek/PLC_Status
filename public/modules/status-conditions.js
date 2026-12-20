// Reopen dependent subpoints first; complete their predecessors first. This also applies
// when several values are changed together in the record form.
export function orderStatusColumnEdits(columns,rules,values,isComplete){
  const map=rules?.column_dependencies||{},depths=new Map();
  const depth=(name,path=new Set())=>{
    if(depths.has(name))return depths.get(name);
    if(path.has(name))return 0;
    const refs=Object.hasOwn(map,name)?map[name]:[];
    const result=refs.length?1+Math.max(...refs.map(ref=>depth(ref,new Set(path).add(name)))):0;
    depths.set(name,result);return result;
  };
  return [...columns].sort((a,b)=>{
    const doneA=a.field_type==='status'&&isComplete(values[a.id]),doneB=b.field_type==='status'&&isComplete(values[b.id]);
    return Number(doneA)-Number(doneB)||(doneA?depth(a.name)-depth(b.name):depth(b.name)-depth(a.name));
  });
}
export function createStatusConditionsUI({api,state,escapeHtml:esc,toast,onSaved}) {
  const dialog=document.querySelector('#status-conditions-dialog'),form=dialog.querySelector('form');
  const body=dialog.querySelector('[data-condition-body]'),mode=form.elements.namedItem('mode');
  let context,data,collections,draft,previousMode,saving=false,opening=0;
  const ownItems=(map,name)=>Object.hasOwn(map||{},name)?map[name]:[];
  const refsKey=ref=>`${ref.entity_type}:${ref.entity_id}`;
  const mapping=selector=>Object.fromEntries([...body.querySelectorAll(selector)].map(menu=>[menu.dataset.conditionColumn||menu.dataset.requirementColumn,[...menu.querySelectorAll('input:checked')].map(input=>selector.includes('requirement')?Number(input.value):input.value)]).filter(([,ids])=>ids.length));
  function readRules(){return {
    dependency_refs:[...body.querySelectorAll('[data-condition-ref]:checked')].map(input=>{const [entity_type,id]=input.value.split(':');return {entity_type,entity_id:Number(id)};}),
    requirement_ids:[...body.querySelectorAll('[data-condition-requirement]:checked')].map(input=>Number(input.value)),
    column_dependencies:mapping('[data-condition-column]'),
    column_requirement_ids:context.kind==='point'?draft.column_requirement_ids||{}:mapping('[data-requirement-column]')
  };}
  function requirementPicker(name,ids){
    return `<details class="multi-user-select" data-requirement-column="${esc(name)}"><summary>Zapotrzebowania · ${ids.length}</summary><div class="condition-choices">${(state.config.requirements||[]).map(item=>`<label title="${esc(item.description||'')}"><input type="checkbox" value="${item.id}" ${ids.includes(item.id)?'checked':''}><span>${esc(item.name)}${item.description?`<small>${esc(item.description)}</small>`:''}</span></label>`).join('')||'<small>Dodaj pozycje w słowniku zapotrzebowania.</small>'}</div></details>`;
  }
  function issueHtml(issues){return issues?.length?`<section class="condition-issues" role="status"><b>Niespójności · ${issues.length}</b><p>Statusy pozostały bez zmian. Sprawdź poniższe wpisy lub zmodyfikuj reguły.</p><ul>${issues.map(issue=>`<li>${esc(issue.label||`Wpis ${issue.point_id}`)} (#${issue.point_id}) · ${esc(issue.column)}: ${esc(issue.message)}</li>`).join('')}</ul></section>`:'';}
  function render(rules,pointRequirements=data.column_requirements||{}){
    const refs=new Set((rules.dependency_refs||[]).map(refsKey)),requirements=new Set(rules.requirement_ids||[]);
    const predecessors=name=>Object.hasOwn(rules.column_dependencies||{},name)?rules.column_dependencies[name]:[];
    body.innerHTML=`${issueHtml(data.inconsistencies)}<fieldset ${mode.value==='inherit'?'disabled':''}><legend>${mode.value==='inherit'?'Warunki dziedziczone — podgląd':'Własne warunki wykonania'}</legend>
      <details class="multi-user-select"><summary>Zależności całego wpisu · ${refs.size}</summary><div class="condition-choices">${['status','task','point'].map(type=>`<h4>${{status:'Status',task:'Zadania',point:'Otwarte punkty'}[type]}</h4>${(collections[type]||[]).filter(item=>!(context.kind==='point'&&type==='status'&&item.id===context.id)).map(item=>`<label><input type="checkbox" data-condition-ref value="${type}:${item.id}" ${refs.has(`${type}:${item.id}`)?'checked':''}><span>${esc(item.test_id||item.task_id||item.point_id||'')} · ${esc(item.function_detail||item.title||'Punkt')}<small>${esc(item.scope_label||item.controller_path||item.controller||'Projekt')}</small></span></label>`).join('')}`).join('')}</div></details>
      <details class="multi-user-select"><summary>Zapotrzebowania całego wpisu · ${requirements.size}</summary><div class="condition-choices">${(state.config.requirements||[]).map(item=>`<label><input type="checkbox" data-condition-requirement value="${item.id}" ${requirements.has(item.id)?'checked':''}>${esc(item.name)}</label>`).join('')||'<small>Brak zdefiniowanego zapotrzebowania.</small>'}</div></details>
      <h3>Podpunkty tego samego wiersza</h3><p class="sub">Wszystkie wskazane podpunkty muszą być ukończone. Najpierw należy cofnąć ukończenie punktów zależnych.${context.kind!=='point'?' Domyślne zapotrzebowania są kopiowane wyłącznie do nowych wpisów.':''}</p>
      <div class="condition-column-rules ${context.kind==='point'?'':'with-requirements'}">${data.columns.map(column=>`<div><b>${esc(column.name)}</b><details class="multi-user-select" data-condition-column="${esc(column.name)}"><summary>Wymagane wcześniej · ${predecessors(column.name).length}</summary><div class="condition-choices">${data.columns.filter(other=>other.id!==column.id).map(other=>`<label><input type="checkbox" value="${esc(other.name)}" ${predecessors(column.name).includes(other.name)?'checked':''}>${esc(other.name)}</label>`).join('')||'<small>Brak innych podpunktów.</small>'}</div></details>${context.kind==='point'?'':requirementPicker(column.name,ownItems(rules.column_requirement_ids,column.name))}</div>`).join('')||'<p class="sub">Najpierw dodaj podpunkty statusowe do układu.</p>'}</div></fieldset>
      ${context.kind==='point'?`<section class="point-condition-requirements"><h3>Zapotrzebowania podpunktów tego wpisu</h3><p class="sub">Zmiany dotyczą wyłącznie tego wpisu. Nie zmieniają wartości domyślnych ani innych wierszy.</p><div class="condition-column-rules">${data.columns.map(column=>`<div><b>${esc(column.name)}</b>${requirementPicker(column.name,ownItems(pointRequirements,column.name))}</div>`).join('')}</div></section>`:''}`;
    body.querySelectorAll('input').forEach(input=>input.onchange=()=>{const menu=input.closest('details');menu.querySelector('summary').textContent=menu.querySelector('summary').textContent.replace(/· \d+$/,`· ${menu.querySelectorAll('input:checked').length}`);});
  }
  mode.onchange=()=>{const pointRequirements=mapping('[data-requirement-column]');if(previousMode==='custom')draft=readRules();render(mode.value==='inherit'?data.default_rules:draft,pointRequirements);previousMode=mode.value;};
  dialog.querySelector('[data-condition-close]').onclick=()=>{if(!saving)dialog.close();};
  dialog.addEventListener('cancel',event=>{if(saving)event.preventDefault();});
  form.onsubmit=async event=>{
    event.preventDefault();if(saving)return;
    const button=form.querySelector('[type=submit]');saving=true;button.disabled=true;
    try{
      const result=await api(`/api/status-conditions/${context.kind}/${context.id}`,{method:'PUT',body:JSON.stringify({mode:mode.value,rules:mode.value==='custom'?readRules():undefined,updated_at:data.updated_at,...(context.kind==='point'?{column_requirements:mapping('[data-requirement-column]'),record_updated_at:data.record_updated_at}:{})})});
      await onSaved(context);
      if(result.inconsistencies?.length){data=result;draft=data.rules;render(data.rules);toast('Zapisano. Wykryto niespójności — statusy pozostały bez zmian.',true);}
      else{dialog.close();toast('Zapisano zależności i zapotrzebowania');}
    }catch(error){toast(error.message,true);}finally{saving=false;button.disabled=false;}
  };
  async function open(kind,id){
    if(saving)return;const request=++opening,project=state.me.current_project?.id;
    try{
      const [definition,status,task,point]=await Promise.all([api(`/api/status-conditions/${kind}/${id}`),api('/api/status?controller=all'),api('/api/tasks?controller=all'),api('/api/open-points?controller=all')]);
      if(request!==opening||project!==state.me.current_project?.id)return;
      context={kind,id:Number(id)};data=definition;collections={status,task,point};draft=data.rules;mode.value=data.mode;previousMode=data.mode;
      mode.closest('label').querySelector('span').textContent='Źródło reguł i zapotrzebowań całego wpisu';
      mode.options[0].textContent=kind==='group'?'Brak warunków domyślnych':kind==='point'?'Dziedzicz z konfiguracji grupy / podgrupy':'Dziedzicz z grupy';
      dialog.querySelector('h2').textContent=`Zależności i zapotrzebowania · ${kind==='point'?'wpis':'konfiguracja'}`;
      render(data.rules);dialog.showModal();
    }catch(error){toast(error.message,true);}
  }
  return {open};
}
