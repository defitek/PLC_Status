import {createHash} from 'node:crypto';
/** Project-scoped status templates. Assignment inheritance never mutates existing records. */
export function createStatusTemplates({db, one, all, projectId, error, insert, structure, columns, ensureCells, aggregate, syncIdentity, audit, assertEditable, importLayout, applyDependencyStatus, refreshDependents}) {
  const id = value => Number.isInteger(Number(value)) && Number(value) >= 0 ? Number(value) : -1;
  function template(value) {
    const key = id(value);
    if (key === 0) return {id:0, name:'Domyślny układ projektu', source_template_id:null};
    const row = one('SELECT * FROM status_layout_templates WHERE project_id=? AND id=?',projectId(),key);
    if (!row) throw error('Nie znaleziono szablonu statusu',404);
    return row;
  }
  function target(value) {
    if (value === 'all') return {target_type:'project',target_id:projectId(),label:'Cały projekt'};
    if (String(value).startsWith('group:')) {
      const area = one('SELECT * FROM controller_groups WHERE project_id=? AND id=? AND active=1',projectId(),Number(value.slice(6)));
      if (area) return {target_type:'area',target_id:area.id,label:area.name};
    } else if (String(value).startsWith('controller:')) {
      const controller = one('SELECT * FROM controllers WHERE project_id=? AND code=?',projectId(),value.slice(11));
      if (controller) return {target_type:'controller',target_id:controller.id,label:controller.code};
    }
    throw error('Wybierz prawidłowy zakres hierarchii');
  }
  function assignments() {return all('SELECT * FROM status_layout_assignments WHERE project_id=?',projectId());}
  function resolve(row, overrides = assignments()) {
    const controller = row.controller_id ? one('SELECT * FROM controllers WHERE project_id=? AND id=?',projectId(),row.controller_id) : null;
    const chain = [];
    if (!row.controller_group_id && controller) chain.push({target_type:'controller',target_id:controller.id,label:controller.code});
    let areaId = row.controller_group_id || controller?.group_id;
    const visited = new Set();
    while (areaId && !visited.has(areaId)) {
      visited.add(areaId);
      const area = one('SELECT * FROM controller_groups WHERE project_id=? AND id=?',projectId(),areaId);
      if (!area) break;
      chain.push({target_type:'area',target_id:area.id,label:area.name}); areaId = area.parent_id;
    }
    chain.push({target_type:'project',target_id:projectId(),label:'Cały projekt'});
    for (const scope of chain) {
      const assigned = overrides.find(item => item.target_type === scope.target_type && Number(item.target_id) === scope.target_id);
      if (assigned) return {...scope,template_id:assigned.template_id,template_name:template(assigned.template_id).name};
    }
    return {...chain.at(-1),template_id:0,template_name:template(0).name};
  }
  function list() {return [template(0),...all('SELECT * FROM status_layout_templates WHERE project_id=? ORDER BY name,id',projectId())];}
  function create(input) {
    const name = String(input.name || '').trim(); if (!name || name.length>160) throw error('Podaj nazwę szablonu (maks. 160 znaków)');
    const source = template(input.source_template_id ?? 0);
    if (list().some(item=>item.name.toLocaleLowerCase('pl')===name.toLocaleLowerCase('pl'))) throw error('Szablon o tej nazwie już istnieje',409);
    db.exec('BEGIN IMMEDIATE');
    try {
      const templateId = insert('status_layout_templates',{project_id:projectId(),name,source_template_id:source.id});
      if (input.copy !== false) for (const group of structure().filter(item=>item.template_id===source.id)) {
        const groupId = insert('status_groups',{project_id:projectId(),template_id:templateId,name:group.name,description:group.description,sort_order:group.sort_order,active:1});
        const copy = (items, subgroupId=null) => items.forEach((column,index)=>insert('status_columns',{status_group_id:groupId,status_subgroup_id:subgroupId,name:column.name,description:column.description,column_role:column.column_role,field_type:column.field_type,include_in_progress:column.include_in_progress,sort_order:index,active:1}));
        copy(group.columns);
        for (const subgroup of group.subgroups) {
          const subgroupId = insert('status_subgroups',{status_group_id:groupId,name:subgroup.name,description:subgroup.description,sort_order:subgroup.sort_order,active:1}); copy(subgroup.columns,subgroupId);
        }
      }
      db.exec('COMMIT'); return template(templateId);
    } catch (e) {db.exec('ROLLBACK');throw e;}
  }
  function rename(templateId, input) {
    const previous=template(templateId);if(!previous.id)throw error('Domyślny układ projektu ma stałą nazwę');
    const name=String(input.name||'').trim();if(!name||name.length>160)throw error('Podaj nazwę szablonu');
    if(list().some(item=>item.id!==previous.id&&item.name.toLocaleLowerCase('pl')===name.toLocaleLowerCase('pl')))throw error('Nazwa jest już używana',409);
    db.prepare('UPDATE status_layout_templates SET name=? WHERE project_id=? AND id=?').run(name,projectId(),previous.id);return template(previous.id);
  }
  function preview(input) {
    const scope = target(input.target); const selected = input.template_id === null ? null : template(input.template_id);
    const next = assignments().filter(item=>item.target_type!==scope.target_type||item.target_id!==scope.target_id);
    if(selected)next.push({...scope,template_id:selected.id});
    const inScope = row => {
      if(scope.target_type==='project')return true;
      if(scope.target_type==='controller')return !row.controller_group_id&&row.controller_id===scope.target_id;
      const controller=one('SELECT group_id FROM controllers WHERE project_id=? AND id=?',projectId(),row.controller_id);
      let areaId=row.controller_group_id||controller?.group_id;const visited=new Set();
      while(areaId&&!visited.has(areaId)){if(areaId===scope.target_id)return true;visited.add(areaId);areaId=one('SELECT parent_id FROM controller_groups WHERE project_id=? AND id=?',projectId(),areaId)?.parent_id;}
      return false;
    };
    const items = all('SELECT si.*,sg.template_id FROM status_items si JOIN status_groups sg ON sg.id=si.status_group_id WHERE si.project_id=?',projectId()).filter(inScope).map(row=>({...row,next_template_id:resolve(row,next).template_id})).filter(row=>row.template_id!==row.next_template_id);
    const scopes = new Map(); const currentStructure=structure();
    for(const row of items){const key=`${row.status_group_id}:${row.status_subgroup_id||0}:${row.next_template_id}`;if(!scopes.has(key)){const group=currentStructure.find(group=>group.id===row.status_group_id);scopes.set(key,{key,group_id:row.status_group_id,subgroup_id:row.status_subgroup_id,next_template_id:row.next_template_id,name:[group.name,group.subgroups.find(sub=>sub.id===row.status_subgroup_id)?.name].filter(Boolean).join(' / '),count:0,columns:columns(row.status_group_id,row.status_subgroup_id)});}scopes.get(key).count++;}
    return {scope,template_id:selected?.id??null,affected_count:items.length,scopes:[...scopes.values()],items};
  }
  function assign(input,user) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const plan=preview(input);
      // A revision guard prevents accepting a stale mapping after records change in another session.
      if(input.migrate && input.revision !== revision(plan))throw error('Lista punktów zmieniła się. Otwórz ponownie podgląd przypisania.',409);
      for(const row of input.migrate ? plan.items : []) {
        assertEditable(row,user);
        const key=`${row.status_group_id}:${row.status_subgroup_id||0}:${row.next_template_id}`;
        const mapping=input.mappings?.[key];if(!mapping)throw error('Dla każdej grupy wskaż docelowy układ i mapowanie pól');
        const group=one('SELECT * FROM status_groups WHERE project_id=? AND id=? AND active=1 AND template_id=?',projectId(),Number(mapping.group_id),row.next_template_id);
        if(!group)throw error('Grupa docelowa nie należy do przypisywanego szablonu');
        const subgroupId=Number(mapping.subgroup_id)||null;
        if(subgroupId&&!one('SELECT 1 FROM status_subgroups WHERE id=? AND status_group_id=? AND active=1',subgroupId,group.id))throw error('Nieprawidłowa podgrupa docelowa');
        const sourceColumns=columns(row.status_group_id,row.status_subgroup_id); const destColumns=columns(group.id,subgroupId);
        const sourceValues=new Map(all('SELECT column_id,value FROM status_cell_values WHERE status_item_id=?',row.id).map(item=>[item.column_id,item.value]));
        const used=new Set();
        for(const [to,from] of Object.entries(mapping.columns||{})){
          if(!from)continue;
          const source=sourceColumns.find(column=>column.id===Number(from));const dest=destColumns.find(column=>column.id===Number(to));
          if(!source||!dest||source.field_type!==dest.field_type||source.column_role!==dest.column_role||used.has(source.id))throw error('Mapowanie pól musi być jednoznaczne i zgodne z typem pola');
          used.add(source.id);
        }
        db.prepare('UPDATE status_items SET status_group_id=?,status_subgroup_id=?,category=?,subcategory=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?').run(group.id,subgroupId,group.name,subgroupId?one('SELECT name FROM status_subgroups WHERE id=?',subgroupId).name:'',row.id,projectId());
        ensureCells(row.id,group.id,subgroupId,'Never checked',user.id);
        for(const dest of destColumns)db.prepare('UPDATE status_cell_values SET value=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE status_item_id=? AND column_id=?').run(dest.field_type==='status'?'Never checked':'',user.id,row.id,dest.id);
        for(const dest of destColumns){const sourceId=Number(mapping.columns?.[dest.id]);if(sourceId&&sourceValues.has(sourceId))db.prepare('UPDATE status_cell_values SET value=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE status_item_id=? AND column_id=?').run(sourceValues.get(sourceId),user.id,row.id,dest.id);}
        syncIdentity(row.id);const nextStatus=applyDependencyStatus(row,aggregate(row.id,'Never checked'));db.prepare('UPDATE status_items SET status=?,progress_updated_at=CURRENT_TIMESTAMP,progress_updated_by=? WHERE id=?').run(nextStatus,user.id,row.id);
        audit('status',row.id,user,{matrix_values:{from:Object.fromEntries(sourceValues),to:Object.fromEntries(all('SELECT column_id,value FROM status_cell_values WHERE status_item_id=?',row.id).map(value=>[value.column_id,value.value]))},status:{from:row.status,to:nextStatus},status_group_id:{from:row.status_group_id,to:group.id},status_subgroup_id:{from:row.status_subgroup_id,to:subgroupId},status_template:{from:template(row.template_id).name,to:template(row.next_template_id).name}});
      }
      for(const row of input.migrate ? plan.items : [])refreshDependents(row.id,user);
      if(plan.template_id===null)db.prepare('DELETE FROM status_layout_assignments WHERE project_id=? AND target_type=? AND target_id=?').run(projectId(),plan.scope.target_type,plan.scope.target_id);
      else db.prepare('INSERT INTO status_layout_assignments(project_id,target_type,target_id,template_id) VALUES(?,?,?,?) ON CONFLICT(project_id,target_type,target_id) DO UPDATE SET template_id=excluded.template_id').run(projectId(),plan.scope.target_type,plan.scope.target_id,plan.template_id);
      db.exec('COMMIT');return {affected:plan.affected_count,migrated:input.migrate?plan.items.length:0};
    } catch(e){db.exec('ROLLBACK');throw e;}
  }
  function revision(plan){return createHash('sha256').update(JSON.stringify({items:plan.items.map(row=>[row.id,row.status_group_id,row.status_subgroup_id,row.next_template_id,row.updated_at,all('SELECT column_id,value,updated_at FROM status_cell_values WHERE status_item_id=? ORDER BY column_id',row.id)]),structure:structure()})).digest('hex');}
  function compare(templateId){
    const selected=template(templateId);if(!selected.id)throw error('Domyślny układ nie ma szablonu źródłowego');
    const groups=structure();const flatten=key=>groups.filter(group=>group.template_id===key).flatMap(group=>[{name:group.name,columns:group.columns,groupId:group.id,subgroupId:0},...group.subgroups.map(sub=>({name:`${group.name} / ${sub.name}`,columns:sub.columns,groupId:group.id,subgroupId:sub.id}))]).flatMap(scope=>scope.columns.map(column=>({scope:scope.name,source_ref:`${scope.groupId}:${scope.subgroupId}:${column.id}`,...column})));
    const source=flatten(selected.source_template_id);const variant=flatten(selected.id);const changes=[];
    for(const entry of source){const other=variant.find(item=>item.scope===entry.scope&&item.name===entry.name);if(!other)changes.push({scope:entry.scope,name:entry.name,type:'Tylko w źródle',source_ref:entry.source_ref});else if(['description','field_type','column_role','include_in_progress'].some(key=>entry[key]!==other[key]))changes.push({scope:entry.scope,name:entry.name,type:'Różna konfiguracja',source_ref:entry.source_ref});}
    for(const entry of variant)if(!source.some(item=>item.scope===entry.scope&&item.name===entry.name))changes.push({scope:entry.scope,name:entry.name,type:'Tylko w wariancie'});
    return {source:template(selected.source_template_id),variant:selected,changes,revision:createHash('sha256').update(JSON.stringify({source,variant,selected})).digest('hex')};
  }
  function syncSource(templateId,input) {
    const selected=template(templateId);if(!selected.id)throw error('Domyślny układ nie ma źródła');
    if(input.revision!==compare(selected.id).revision)throw error('Konfiguracja źródła lub wariantu zmieniła się. Porównaj ponownie przed przejęciem zmian.',409);
    const refs=new Set(Array.isArray(input.source_refs)?input.source_refs.map(String):[]);if(!refs.size)throw error('Zaznacz zmiany do przejęcia');
    const available=new Set();
    const chosen=structure().filter(group=>group.template_id===selected.source_template_id).map(group=>{
      const pick=(columns,subgroupId=0)=>columns.filter(column=>{const ref=`${group.id}:${subgroupId}:${column.id}`;available.add(ref);return refs.has(ref);});
      const direct=pick(group.columns);const subgroups=group.subgroups.map(subgroup=>({...subgroup,columns:pick(subgroup.columns,subgroup.id)})).filter(subgroup=>subgroup.columns.length);
      return {name:group.name,description:group.description,columns:direct,subgroups};
    }).filter(group=>group.columns.length||group.subgroups.length);
    if([...refs].some(ref=>!available.has(ref)))throw error('Wybrane zmiany nie należą do źródła tego szablonu');
    return importLayout({format:'plc-status-layout',version:1,template_id:selected.id,groups:chosen,new_fields_unchecked:true});
  }
  return {list,template,resolve,assignments,create,rename,preview:input=>{const plan=preview(input);return {...plan,revision:revision(plan),items:undefined};},assign,compare,syncSource};
}
