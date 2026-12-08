// Template selection follows the same nearest-ancestor rule as the server.
export function resolveStatusTemplate(config, controllers, areas, target) {
  const assignments=config.status_template_assignments||[];const chain=[];
  let areaId=null;
  if(String(target).startsWith('controller:')){const controller=controllers.find(item=>item.code===target.slice(11));if(controller){chain.push(['controller',Number(controller.id),controller.display_name||controller.code]);areaId=controller.group_id;}}
  else if(String(target).startsWith('group:'))areaId=Number(target.slice(6));
  const seen=new Set();
  while(areaId&&!seen.has(Number(areaId))){seen.add(Number(areaId));const area=areas.find(item=>Number(item.id)===Number(areaId));if(!area)break;chain.push(['area',Number(area.id),area.path_label||area.name]);areaId=area.parent_id;}
  for(const [type,id,label] of chain){const assigned=assignments.find(item=>item.target_type===type&&Number(item.target_id)===id);if(assigned)return {...assigned,label};}
  const assigned=assignments.find(item=>item.target_type==='project');return {...assigned,template_id:assigned?.template_id||0,label:'Cały projekt'};
}

export function createStatusTemplateUI({state,api,form,confirm,toast,reload,refresh,escape:esc,options,tree,bindTree}) {
  const templates=()=>state.config.status_templates||[{id:0,name:'Domyślny układ projektu'}];
  const groups=()=>state.config.status_groups||[];
  const selected=()=>Number(state.statusConfigTemplateId)||0;
  function html(){
    const source=templates().find(item=>Number(item.id)===selected());
    const mode=state.statusTemplateView||'layouts';
    return `<section class="status-template-panel"><div class="status-template-tabs"><button type="button" class="mini ${mode==='layouts'?'active-toggle':''}" data-template-view="layouts">Szablony tabel</button><button type="button" class="mini ${mode==='assignments'?'active-toggle':''}" data-template-view="assignments">Przypisania w hierarchii</button></div>${mode==='layouts'?`
      <div class="status-template-toolbar"><label class="field"><span>Edytowany szablon</span><select id="status-template-select">${options(templates().map(item=>({value:item.id,label:item.name})),selected(),null)}</select></label><button type="button" class="secondary" id="status-template-create">+ Utwórz wariant</button>${selected()?'<button type="button" class="mini" id="status-template-rename">Zmień nazwę</button><button type="button" class="mini" id="status-template-compare">Porównaj ze źródłem</button>':''}</div>
      <p class="sub">${selected()?`Niezależna kopia. Źródło: ${esc(templates().find(item=>Number(item.id)===Number(source?.source_template_id))?.name||'Domyślny układ projektu')}. Edycja źródła nie zmienia tego wariantu.`:'Dotychczasowy układ projektu. Jest używany tam, gdzie nie przypisano innego szablonu.'}</p>`:`
      <p class="sub">Obszary i sterowniki dziedziczą najbliższe przypisanie. Przypisanie własnego wariantu zastępuje cały układ. Istniejące punkty zachowują swój układ, dopóki jawnie ich nie przeniesiesz.</p>
      <div class="status-template-assignment-form"><div class="field"><span>Zakres przypisania</span>${tree('all',{inputId:'status-template-target'})}</div><label class="field"><span>Szablon dla zakresu</span><select id="status-template-assigned"><option value="inherit">Dziedzicz / usuń przypisanie</option>${options(templates().map(item=>({value:item.id,label:item.name})),0,null)}</select></label><small id="status-template-effective" class="sub"></small><button type="button" class="primary" id="status-template-assign">Podgląd i zapis przypisania</button></div>
      <div class="status-template-assignment-list">${(state.config.status_template_assignments||[]).map(item=>{
        const target=item.target_type==='project'?'Cały projekt':item.target_type==='area'?state.controllerGroups.find(area=>Number(area.id)===item.target_id)?.path_label||'Obszar usunięty':state.controllers.find(controller=>Number(controller.id)===item.target_id)?.display_name||'Sterownik usunięty';
        return `<div><span>${esc(target)}</span><b>${esc(templates().find(template=>Number(template.id)===item.template_id)?.name)}</b></div>`;
      }).join('')||'<p class="sub">Brak wyjątków. Cały projekt korzysta z domyślnego układu.</p>'}</div>`}</section>`;
  }
  async function create(){
    const result=await form({title:'Utwórz niezależny wariant statusu',description:'Powstanie kopia grup, podgrup i aktualnie używanych kolumn. Dane punktów nie są kopiowane ani przenoszone.',submitLabel:'Utwórz wariant',fields:[{name:'name',label:'Nazwa wariantu',required:true,full:true},{name:'source_template_id',label:'Szablon źródłowy',type:'select',value:selected(),options:templates().map(item=>({value:item.id,label:item.name})),full:true}]});
    if(!result)return;try{const saved=await api('/api/status-templates',{method:'POST',body:JSON.stringify(result)});state.statusConfigTemplateId=saved.id;await reload(true);toast('Utworzono niezależny wariant');}catch(e){toast(e.message,true);}
  }
  async function rename(){const result=await form({title:'Zmień nazwę szablonu',submitLabel:'Zapisz',fields:[{name:'name',label:'Nazwa',value:templates().find(item=>item.id===selected())?.name,required:true,full:true}]});if(!result)return;try{await api(`/api/status-templates/${selected()}`,{method:'PATCH',body:JSON.stringify(result)});await reload(true);}catch(e){toast(e.message,true);}}
  async function compareSource(){
    try{
      const result=await api(`/api/status-templates/${selected()}/compare`);
      const pending=form({title:`${result.variant.name} — porównanie`,description:`Źródło: ${result.source.name}. Zaznacz tylko zmiany, które chcesz przejąć. Bez zaznaczeń układ pozostanie bez zmian. Nowe podpunkty wymagają weryfikacji.`,submitLabel:'Zatwierdź wybór',fields:[{type:'html',full:true,html:`<div id="status-template-source-differences" class="status-template-differences">${result.changes.map(item=>`<div>${item.source_ref?`<label><input type="checkbox" data-source-ref="${esc(item.source_ref)}"><b>${esc(item.scope)} / ${esc(item.name)}</b></label>`:`<b>${esc(item.scope)} / ${esc(item.name)}</b>`}<span>${esc(item.type)}</span></div>`).join('')||'<p>Układy są zgodne.</p>'}</div>`}]});
      const host=document.querySelector('#status-template-source-differences');if(!await pending)return;
      const refs=[...host.querySelectorAll('[data-source-ref]:checked')].map(input=>input.dataset.sourceRef);if(!refs.length)return;
      if(!await confirm('Przejmij wybrane zmiany źródła',`Przejmiesz konfigurację ${refs.length} pól. Pozostałe pola wariantu i przypisania hierarchii pozostaną bez zmian.`,'Przejmij zmiany'))return;
      await api(`/api/status-templates/${selected()}/sync`,{method:'POST',body:JSON.stringify({source_refs:refs,revision:result.revision})});await reload(true);toast('Przejęto wybrane zmiany źródła');
    }catch(e){toast(e.message,true);}
  }
  async function assign(){
    const target=document.querySelector('#status-template-target').value;
    const rawTemplate=document.querySelector('#status-template-assigned').value;
    const payload={target,template_id:rawTemplate==='inherit'?null:Number(rawTemplate)};
    try{
      const preview=await api('/api/status-template-assignments/preview',{method:'POST',body:JSON.stringify(payload)});
      const mappingsHtml=preview.scopes.map((scope,index)=>`<section class="status-template-mapping" data-template-mapping="${index}"><h4>${esc(scope.name)} · ${scope.count} punktów</h4><small class="sub">Szablon docelowy: ${esc(templates().find(template=>Number(template.id)===scope.next_template_id)?.name)}</small><label class="field"><span>Docelowa grupa / podgrupa</span><select data-template-map-target><option value="">Wybierz docelowy układ</option>${groups().filter(group=>Number(group.template_id)===scope.next_template_id).flatMap(group=>[{value:`${group.id}:0`,label:group.name},...group.subgroups.map(sub=>({value:`${group.id}:${sub.id}`,label:`${group.name} / ${sub.name}`}))]).map(option=>`<option value="${option.value}">${esc(option.label)}</option>`).join('')}</select></label><div data-template-map-columns></div></section>`).join('');
      const pending=form({title:'Przypisanie szablonu statusu',description:`Zakres: ${preview.scope.label}. ${preview.affected_count} istniejących punktów korzysta z innego układu.`,submitLabel:'Zapisz przypisanie',fields:[{name:'mode',label:'Istniejące punkty',type:'select',value:'keep',full:true,options:[{value:'keep',label:'Zachowaj dotychczasowe układy punktów'},{value:'migrate',label:'Przenieś punkty z jawnym mapowaniem wartości'}]},{type:'html',full:true,html:`<p class="sub">Niepowiązane dotychczasowe wartości pozostaną w archiwum punktu. Nowe, niepowiązane pola będą puste lub niezweryfikowane. Przypisania na niższych poziomach pozostają nadrzędne.</p><div id="status-template-mappings" hidden>${mappingsHtml}</div>`}]});
      const host=document.querySelector('#status-template-mappings');
      document.querySelector('#action-fields [name="mode"]').addEventListener('change',event=>host.hidden=event.target.value!=='migrate');
      host.querySelectorAll('[data-template-mapping]').forEach(section=>{
        const scope=preview.scopes[Number(section.dataset.templateMapping)];
        section.querySelector('[data-template-map-target]').onchange=event=>{
          const [groupId,subgroupId]=event.target.value.split(':').map(Number);
          const group=groups().find(group=>group.id===groupId);const dest=subgroupId?group?.subgroups.find(sub=>sub.id===subgroupId):group;
          section.querySelector('[data-template-map-columns]').innerHTML=(dest?.columns||[]).map(column=>`<label class="field"><span>${esc(column.name)} (${column.field_type==='status'?'status':'tekst'}) ←</span><select data-template-map-column="${column.id}"><option value="">Nowe pole / bez kopiowania wartości</option>${scope.columns.filter(source=>source.field_type===column.field_type&&source.column_role===column.column_role).map(source=>`<option value="${source.id}">${esc(source.name)}</option>`).join('')}</select></label>`).join('');
        };
      });
      const result=await pending;if(!result)return;
      const mappings={};
      if(result.mode==='migrate'){
        for(const section of host.querySelectorAll('[data-template-mapping]')){
          const value=section.querySelector('[data-template-map-target]').value;if(!value)return toast('Nie zapisano. Wskaż układ docelowy dla każdej grupy.',true);
          const [group_id,subgroup_id]=value.split(':').map(Number);const columns=Object.fromEntries([...section.querySelectorAll('[data-template-map-column]')].map(select=>[select.dataset.templateMapColumn,select.value]));
          mappings[preview.scopes[Number(section.dataset.templateMapping)].key]={group_id,subgroup_id:subgroup_id||null,columns};
        }
        if(!await confirm('Przenieś punkty do nowego układu',`Zmienisz układ ${preview.affected_count} punktów i przeliczysz ich postęp. Dotychczasowe niepowiązane wartości pozostaną w archiwum.`,'Przenieś i zapisz',true))return;
      }
      const saved=await api('/api/status-template-assignments',{method:'PUT',body:JSON.stringify({...payload,migrate:result.mode==='migrate',mappings,revision:preview.revision})});
      await reload(true);toast(`Zapisano przypisanie · przeniesiono ${saved.migrated} punktów`);
    }catch(e){toast(e.message,true);}
  }
  function bind(){
    document.querySelectorAll('[data-template-view]').forEach(button=>button.onclick=()=>{state.statusTemplateView=button.dataset.templateView;refresh();});
    const select=document.querySelector('#status-template-select');if(select)select.onchange=()=>{state.statusConfigTemplateId=Number(select.value);state.collapsedStatusConfigGroups=new Set(groups().map(group=>Number(group.id)));refresh();};
    for(const [id,handler] of [['create',create],['rename',rename],['compare',compareSource],['assign',assign]])document.querySelector(`#status-template-${id}`)?.addEventListener('click',handler);
    if(document.querySelector('#status-template-target')){
      bindTree(document.querySelector('.status-template-assignment-form'));
      const updateTarget=()=>{
        const value=document.querySelector('#status-template-target').value;
        const effective=resolveStatusTemplate(state.config,state.controllers,state.controllerGroups,value);
        const type=value==='all'?'project':value.startsWith('group:')?'area':'controller';
        const id=type==='project'?state.me.current_project.id:type==='area'?Number(value.slice(6)):state.controllers.find(controller=>controller.code===value.slice(11))?.id;
        const exact=(state.config.status_template_assignments||[]).find(item=>item.target_type===type&&item.target_id===Number(id));
        document.querySelector('#status-template-assigned').value=exact?String(exact.template_id):'inherit';
        document.querySelector('#status-template-effective').textContent=`Obowiązuje: ${templates().find(template=>Number(template.id)===Number(effective.template_id))?.name} · źródło: ${effective.label}`;
      };
      document.querySelector('#status-template-target').addEventListener('change',updateTarget);updateTarget();
    }
  }
  return {html,bind};
}
