export function createStatusConditionsUI({api,state,escapeHtml:esc,toast,onSaved}){
  const dialog=document.querySelector('#status-conditions-dialog'),form=dialog.querySelector('form'),body=dialog.querySelector('[data-condition-body]'),mode=form.elements.namedItem('mode');
  let context=null,data=null,collections=null,draft=null,previousMode=null,saving=false,opening=0;
  const refsKey=ref=>`${ref.entity_type}:${ref.entity_id}`;
  function read(){return {dependency_refs:[...body.querySelectorAll('[data-condition-ref]:checked')].map(input=>{const [entity_type,id]=input.value.split(':');return {entity_type,entity_id:Number(id)};}),requirement_ids:[...body.querySelectorAll('[data-condition-requirement]:checked')].map(input=>Number(input.value)),column_dependencies:Object.fromEntries([...body.querySelectorAll('[data-condition-column]')].map(menu=>[menu.dataset.conditionColumn,[...menu.querySelectorAll('input:checked')].map(input=>input.value)]).filter(([,refs])=>refs.length))};}
  function render(rules){
    const refs=new Set((rules.dependency_refs||[]).map(refsKey)),requirements=new Set(rules.requirement_ids||[]);
    const prerequisites=name=>Object.hasOwn(rules.column_dependencies||{},name)?rules.column_dependencies[name]:[];
    body.innerHTML=`<fieldset ${mode.value==='inherit'?'disabled':''}><legend>${mode.value==='inherit'?'Warunki dziedziczone — podgląd':'Własne warunki wykonania'}</legend><p class="sub">Zależności dotyczą całego punktu. Warunki podpunktów sprawdzamy przy oznaczaniu ich jako ukończone. Zapotrzebowanie jest listą wymagań, bez automatycznego potwierdzania ich realizacji.</p>
      <details class="multi-user-select"><summary>Zależności wspólne · ${refs.size}</summary><div class="condition-choices">${['status','task','point'].map(type=>`<h4>${{status:'Status',task:'Zadania',point:'Otwarte punkty'}[type]}</h4>${(collections[type]||[]).filter(item=>!(context.kind==='point'&&type==='status'&&item.id===context.id)).map(item=>`<label><input type="checkbox" data-condition-ref value="${type}:${item.id}" ${refs.has(`${type}:${item.id}`)?'checked':''}><span>${esc(item.test_id||item.task_id||item.point_id||'')} · ${esc(item.function_detail||item.title||'Punkt')}<small>${esc(item.scope_label||item.controller_path||item.controller||'Projekt')}</small></span></label>`).join('')}`).join('')}</div></details>
      <details class="multi-user-select"><summary>Zapotrzebowanie · ${requirements.size}</summary><div class="condition-choices">${(state.config.requirements||[]).map(item=>`<label><input type="checkbox" data-condition-requirement value="${item.id}" ${requirements.has(item.id)?'checked':''}>${esc(item.name)}</label>`).join('')||'<small>Brak zdefiniowanego zapotrzebowania.</small>'}</div></details>
      <h3>Warunki podpunktów w tym samym wierszu</h3><div class="condition-column-rules">${data.columns.map(column=>`<div><b>${esc(column.name)}</b><details class="multi-user-select" data-condition-column="${esc(column.name)}"><summary>Wymagane wcześniej · ${prerequisites(column.name).length}</summary><div class="condition-choices">${data.columns.filter(other=>other.id!==column.id).map(other=>`<label><input type="checkbox" value="${esc(other.name)}" ${prerequisites(column.name).includes(other.name)?'checked':''}>${esc(other.name)}</label>`).join('')||'<small>Brak innych podpunktów.</small>'}</div></details></div>`).join('')||'<p class="sub">Najpierw dodaj podpunkty statusowe do układu.</p>'}</div></fieldset>`;
    body.querySelectorAll('input').forEach(input=>input.onchange=()=>{const menu=input.closest('details');const count=menu.querySelectorAll('input:checked').length;menu.querySelector('summary').textContent=menu.querySelector('summary').textContent.replace(/· \d+$/,`· ${count}`);});
  }
  mode.onchange=()=>{if(previousMode==='custom')draft=read();render(mode.value==='inherit'?data.default_rules:draft);previousMode=mode.value;};
  dialog.querySelector('[data-condition-close]').onclick=()=>{if(!saving)dialog.close();};
  dialog.addEventListener('cancel',event=>{if(saving)event.preventDefault();});
  form.onsubmit=async event=>{
    event.preventDefault();if(saving)return;
    const button=form.querySelector('[type=submit]');saving=true;button.disabled=true;
    try{await api(`/api/status-conditions/${context.kind}/${context.id}`,{method:'PUT',body:JSON.stringify({mode:mode.value,rules:mode.value==='custom'?read():undefined,updated_at:data.updated_at})});dialog.close();await onSaved(context);toast('Warunki wykonania zostały zapisane');}
    catch(error){toast(error.message,true);}finally{saving=false;button.disabled=false;}
  };
  async function open(kind,id){
    if(saving)return;const request=++opening,project=state.me.current_project?.id;const nextContext={kind,id:Number(id)};
    try{
      const [definition,status,task,point]=await Promise.all([api(`/api/status-conditions/${kind}/${id}`),api('/api/status?controller=all'),api('/api/tasks?controller=all'),api('/api/open-points?controller=all')]);
      if(request!==opening||project!==state.me.current_project?.id)return;
      context=nextContext;data=definition;collections={status,task,point};draft=data.rules;mode.value=data.mode;previousMode=data.mode;
      mode.options[0].textContent=kind==='group'?'Brak warunków domyślnych':kind==='point'?'Dziedzicz z konfiguracji grupy / podgrupy':'Dziedzicz z grupy';
      dialog.querySelector('h2').textContent=kind==='point'?'Warunki wykonania · wyjątek punktu':'Warunki wykonania · ustawienia domyślne';
      render(data.rules);dialog.showModal();
    }catch(error){toast(error.message,true);}
  }
  return {open};
}
