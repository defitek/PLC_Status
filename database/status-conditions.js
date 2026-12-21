// Execution defaults use field names so layout copies remain independent of column IDs.
export function createStatusConditions({db,projectId,error,columnsFor,setDependencies,syncDependencies,setRequirements,snapshot,audit,assertEditable,isComplete,log,valuesForColumn,refreshAggregate}) {
  const one=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  const empty=()=>({dependency_refs:[],requirement_ids:[],column_dependencies:{},column_requirement_ids:{}});
  function scope(kind,id){
    const p=projectId();let row;
    if(kind==='group')row=one('SELECT id status_group_id,NULL status_subgroup_id,board_id,name FROM status_groups WHERE id=? AND project_id=?',id,p);
    if(kind==='subgroup')row=one('SELECT s.status_group_id,s.id status_subgroup_id,g.board_id,s.name FROM status_subgroups s JOIN status_groups g ON g.id=s.status_group_id WHERE s.id=? AND g.project_id=?',id,p);
    if(kind==='point')row=one('SELECT * FROM status_items WHERE id=? AND project_id=?',id,p);
    if(!row)throw error('Nie znaleziono zakresu warunków wykonania',404);
    return row;
  }
  const stored=(kind,id)=>{const row=one('SELECT rules_json,updated_at FROM status_execution_rules WHERE project_id=? AND scope_type=? AND scope_id=?',projectId(),kind,id);return row?{rules:JSON.parse(row.rules_json),updated_at:row.updated_at}:null;};
  function defaults(row){return stored('subgroup',row.status_subgroup_id)||stored('group',row.status_group_id)||{rules:empty(),updated_at:null};}
  function effective(row){return stored('point',row.id)||defaults(row);}
  function view(row){
    const selected=one(`SELECT scope_type,rules_json,updated_at FROM status_execution_rules WHERE project_id=? AND
      ((scope_type='point' AND scope_id=?) OR (scope_type='subgroup' AND scope_id=?) OR (scope_type='group' AND scope_id=?))
      ORDER BY CASE scope_type WHEN 'point' THEN 0 WHEN 'subgroup' THEN 1 ELSE 2 END LIMIT 1`,projectId(),row.id,row.status_subgroup_id||0,row.status_group_id||0);
    return {mode:selected?.scope_type==='point'?'custom':'inherit',source:selected?.scope_type==='point'?'Własne warunki':selected?'Dziedziczone z konfiguracji':'Brak warunków domyślnych',rules:selected?JSON.parse(selected.rules_json):empty()};
  }
  function get(kind,id,withIssues=false){
    const row=scope(kind,Number(id)),own=stored(kind,Number(id));
    const inherited=kind==='point'?defaults(row):kind==='subgroup'?stored('group',row.status_group_id):null;
    const rules=own?.rules||inherited?.rules||empty();
    return {mode:own?'custom':'inherit',rules,default_rules:inherited?.rules||empty(),updated_at:own?.updated_at||null,
      columns:row.status_group_id?columnsFor(row.status_group_id,row.status_subgroup_id).filter(c=>c.field_type==='status').map(c=>({id:c.id,name:c.name})):[],
      source:own?'Własne warunki':inherited?'Dziedziczone z grupy':'Brak warunków domyślnych',
      ...(kind==='point'?{column_requirements:columnRequirements(row),record_updated_at:row.updated_at}:{}),
      ...(withIssues?{inconsistencies:inconsistencies(kind,row)}:{})};
  }
  function normalize(input,row){
    if(!input||typeof input!=='object'||Array.isArray(input))throw error('Nieprawidłowe warunki wykonania');
    if(input.dependency_refs!==undefined&&!Array.isArray(input.dependency_refs)||input.requirement_ids!==undefined&&!Array.isArray(input.requirement_ids)||input.column_dependencies!==undefined&&(!input.column_dependencies||typeof input.column_dependencies!=='object'||Array.isArray(input.column_dependencies)))throw error('Nieprawidłowa lista warunków');
    const refs=Array.isArray(input.dependency_refs)?input.dependency_refs:[];
    if(refs.length>200)throw error('Zbyt wiele zależności');
    const dependency_refs=[...new Map(refs.map(ref=>{
      const type=ref?.entity_type,id=Number(ref?.entity_id),tables={status:'status_items',task:'tasks',point:'open_points'};
      if(!Object.hasOwn(tables,type)||!Number.isInteger(id)||!one(`SELECT id FROM ${tables[type]} WHERE id=? AND project_id=?`,id,projectId()))throw error('Zależność nie należy do projektu');
      return [`${type}:${id}`,{entity_type:type,entity_id:id}];
    })).values()];
    const requirement_ids=[...new Set((input.requirement_ids||[]).map(Number))];
    for(const id of requirement_ids)if(!one('SELECT id FROM completion_requirements WHERE id=? AND project_id=? AND active=1',id,projectId()))throw error('Zapotrzebowanie nie należy do projektu');
    const names=new Set(columnsFor(row.status_group_id,row.status_subgroup_id).filter(c=>c.field_type==='status').map(c=>c.name));
    const column_dependencies=Object.create(null);
    for(const [name,requirements] of Object.entries(input.column_dependencies||{})){
      if(!names.has(name)||!Array.isArray(requirements)||requirements.some(required=>!names.has(required)))throw error('Warunek wskazuje nieistniejący podpunkt statusowy');
      if(requirements.includes(name))throw error('Podpunkt nie może wymagać samego siebie');
      if(requirements.length)column_dependencies[name]=[...new Set(requirements)];
    }
    const visit=(name,path=new Set())=>{if(path.has(name))throw error('Cykl w warunkach podpunktów statusowych');const next=new Set(path).add(name);for(const ref of column_dependencies[name]||[])visit(ref,next);};
    Object.keys(column_dependencies).forEach(name=>visit(name));
    return {dependency_refs,requirement_ids,column_dependencies,column_requirement_ids:normalizeRequirements(input.column_requirement_ids||{},row)};
  }
  function apply(row,user,{synchronize=true,initialize=false}={}){
    const rules=effective(row).rules;
    const hadDependencies=Boolean(one("SELECT 1 FROM entity_dependencies WHERE project_id=? AND dependent_type='status' AND dependent_id=?",projectId(),row.id));
    setDependencies('status',row.id,rules.dependency_refs||[],user,false);
    if(synchronize)syncDependencies(row.id,user,hadDependencies,false);
    setRequirements('status',row.id,rules.requirement_ids||[]);
    if(initialize){
      const names=new Set(columnsFor(row.status_group_id,row.status_subgroup_id).filter(column=>column.field_type==='status').map(column=>column.name));
      setColumnRequirements(row,Object.fromEntries(Object.entries(rules.column_requirement_ids||{}).filter(([name])=>names.has(name))));
    }
  }
  function write(kind,id,rules){db.prepare(`INSERT INTO status_execution_rules(project_id,scope_type,scope_id,rules_json,updated_at) VALUES(?,?,?,?,strftime('%Y-%m-%d %H:%M:%f','now')) ON CONFLICT(project_id,scope_type,scope_id) DO UPDATE SET rules_json=excluded.rules_json,updated_at=excluded.updated_at`).run(projectId(),kind,id,JSON.stringify(rules));}
  function saveRules(kind,id,input,user){
    if(!input||typeof input!=='object')throw error('Nieprawidłowe warunki wykonania');
    id=Number(id);const row=scope(kind,id);if(row.board_id&&!one('SELECT id FROM status_boards WHERE id=? AND project_id=? AND active=1',row.board_id,projectId()))throw error('Tablica statusowa jest nieaktywna');if(kind==='point')assertEditable('status',id,user);
    if(!['inherit','custom'].includes(input.mode))throw error('Wybierz dziedziczenie albo własne warunki');
    const previous=stored(kind,id);
    if(input.updated_at!==undefined&&input.updated_at!==(previous?.updated_at||null))throw error('Warunki zostały zmienione przez inną osobę. Otwórz je ponownie.',409);
    if(kind==='point'&&input.column_requirements!==undefined&&input.record_updated_at!==undefined&&input.record_updated_at!==row.updated_at)throw error('Wpis został zmieniony przez inną osobę. Otwórz warunki ponownie.',409);
    const requirements=kind==='point'&&input.column_requirements!==undefined?normalizeRequirements(input.column_requirements,row):null;
    const rules=input.mode==='custom'?normalize(input.rules,row):null;
    const affected=kind==='point'?[row]:all(`SELECT * FROM status_items WHERE project_id=? AND status_group_id=? ${kind==='subgroup'?'AND status_subgroup_id=?':''}`,projectId(),row.status_group_id,...(kind==='subgroup'?[row.status_subgroup_id]:[]));
    const before=new Map(affected.map(point=>[point.id,{snapshot:snapshot('status',point.id),signature:JSON.stringify(effective(point).rules)}]));
    db.exec('SAVEPOINT execution_rules');
    try{
      if(rules)write(kind,id,rules);else db.prepare('DELETE FROM status_execution_rules WHERE project_id=? AND scope_type=? AND scope_id=?').run(projectId(),kind,id);
      for(const point of affected){
        if(kind!=='point'&&before.get(point.id).signature===JSON.stringify(effective(point).rules))continue;
        if(user)assertEditable('status',point.id,user);
        apply(point,user,{synchronize:false});
        if(kind==='point'&&requirements)setColumnRequirements(point,requirements);
        synchronizeCells(point,user);
        db.prepare("UPDATE status_items SET updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE id=?").run(point.id);
        audit('status',point.id,'update',user,before.get(point.id).snapshot,snapshot('status',point.id));
      }
      const result=get(kind,id,true);
      log('configuration_saved',user,{kind,id,scope_label:row.name||row.function_detail,from:previous?.rules||null,to:rules,column_requirements:requirements||undefined,inconsistencies:result.inconsistencies});
      db.exec('RELEASE execution_rules');return result;
    }catch(e){db.exec('ROLLBACK TO execution_rules; RELEASE execution_rules');throw e;}
  }
  function save(kind,id,input,user){
    try{return saveRules(kind,id,input,user);}
    catch(cause){cause.statusConditionFailure={kind,id:Number(id),reason:cause.message};log('operation_rejected',user,cause.statusConditionFailure);throw cause;}
  }
  function assertCell(row,column,value,values,complete=isComplete,previousValues=row.matrix_values||{}){
    if(column.field_type!=='status')return;
    const map=effective(row).rules.column_dependencies||{};
    const columns=columnsFor(row.status_group_id,row.status_subgroup_id);
    const done=name=>{const field=columns.find(c=>c.name===name&&c.field_type==='status');return field&&complete(values[field.id]??row.status);};
    let message='';
    const required=Object.hasOwn(map,column.name)?map[column.name]:[];
    const missing=required.filter(name=>!done(name));
    if(missing.length && (complete(value) || (previousValues[column.id]==='Blocked' && value!=='Blocked'))){
      message=`Najpierw ukończ podpunkty w tym wierszu: ${missing.join(', ')}. Do tego czasu podpunkt pozostaje zablokowany.`;
    }else if(!complete(value) && complete(previousValues[column.id]??row.status)){
      const dependents=Object.entries(map).filter(([,refs])=>refs.includes(column.name)).map(([name])=>name).filter(done);
      if(dependents.length)message=`Najpierw cofnij ukończenie podpunktów w tym wierszu: ${dependents.join(', ')}`;
    }
    if(message){const cause=error(message);cause.statusConditionFailure={kind:'point',id:row.id,column:column.name,reason:message};throw cause;}
  }
  function synchronizeCells(row,user){
    const rules=effective(row).rules.column_dependencies||{};
    const columns=columnsFor(row.status_group_id,row.status_subgroup_id).filter(column=>column.field_type==='status');
    const cells=all('SELECT * FROM status_cell_values WHERE status_item_id=?',row.id);
    const byId=new Map(cells.map(cell=>[cell.column_id,cell]));
    let changed=false;
    const update=db.prepare("UPDATE status_cell_values SET value=?,dependency_blocked=?,dependency_previous_value=?,updated_by=?,updated_at=strftime('%Y-%m-%d %H:%M:%f','now') WHERE status_item_id=? AND column_id=?");
    const visibleIds=new Set(columns.map(column=>column.id));
    for(const cell of cells)if(cell.dependency_blocked&&!visibleIds.has(cell.column_id)){
      update.run(cell.value==='Blocked'?cell.dependency_previous_value:cell.value,0,'',user?.id||null,row.id,cell.column_id);changed=true;
    }
    for(const column of columns){
      const cell=byId.get(column.id);if(!cell)continue;
      const required=Object.hasOwn(rules,column.name)?rules[column.name]:[];
      const missing=required.some(name=>{const source=columns.find(field=>field.name===name);return !source||!isComplete(byId.get(source.id)?.value??row.status);});
      let next=cell.value,blocked=Number(cell.dependency_blocked),previous=cell.dependency_previous_value;
      if(isComplete(cell.value)){blocked=0;previous='';}
      else if(missing&&cell.value!=='Blocked'){next='Blocked';blocked=1;previous=cell.value;}
      else if(!missing&&blocked){
        const allowed=valuesForColumn(column);
        next=allowed.has(previous)&&!isComplete(previous)?previous:'Ready to test';blocked=0;previous='';
      }
      if(next!==cell.value||blocked!==Number(cell.dependency_blocked)||previous!==cell.dependency_previous_value){
        update.run(next,blocked,previous,user?.id||null,row.id,column.id);changed=true;
      }
    }
    if(changed)refreshAggregate(row.id,user);
    return changed;
  }
  function normalizeRequirements(input,row){
    if(!input||typeof input!=='object'||Array.isArray(input))throw error('Nieprawidłowe zapotrzebowania podpunktów');
    const names=new Set(columnsFor(row.status_group_id,row.status_subgroup_id).filter(c=>c.field_type==='status').map(c=>c.name));
    const result=Object.create(null);
    for(const [name,list] of Object.entries(input)){
      if(!names.has(name)||!Array.isArray(list))throw error('Zapotrzebowanie wskazuje nieistniejący podpunkt statusowy');
      const ids=[...new Set(list.map(Number))];
      for(const id of ids)if(!Number.isSafeInteger(id)||!one('SELECT id FROM completion_requirements WHERE id=? AND project_id=? AND active=1',id,projectId()))throw error('Zapotrzebowanie nie należy do projektu');
      if(ids.length)result[name]=ids;
    }
    return result;
  }
  function columnRequirements(row){
    const columns=columnsFor(row.status_group_id,row.status_subgroup_id).filter(c=>c.field_type==='status');
    const assigned=all("SELECT status_column_id,requirement_id FROM entity_requirements WHERE project_id=? AND entity_type='status' AND entity_id=? AND status_column_id>0 ORDER BY requirement_id",projectId(),row.id);
    return Object.fromEntries(columns.map(column=>[column.name,assigned.filter(r=>r.status_column_id===column.id).map(r=>r.requirement_id)]).filter(([,ids])=>ids.length));
  }
  function setColumnRequirements(row,input){
    const requirements=normalizeRequirements(input,row);
    const remove=db.prepare("DELETE FROM entity_requirements WHERE project_id=? AND entity_type='status' AND entity_id=? AND status_column_id=?");
    const insert=db.prepare("INSERT INTO entity_requirements(project_id,entity_type,entity_id,requirement_id,status_column_id) VALUES(?,'status',?,?,?)");
    for(const column of columnsFor(row.status_group_id,row.status_subgroup_id).filter(c=>c.field_type==='status')){
      remove.run(projectId(),row.id,column.id);
      for(const id of Object.hasOwn(requirements,column.name)?requirements[column.name]:[])insert.run(projectId(),row.id,id,column.id);
    }
  }
  function inconsistencies(kind,row){
    const points=kind==='point'?[row]:all(`SELECT * FROM status_items WHERE project_id=? AND status_group_id=? ${kind==='subgroup'?'AND status_subgroup_id=?':''}`,projectId(),row.status_group_id,...(kind==='subgroup'?[row.status_subgroup_id]:[]));
    const issues=[];
    for(const point of points){
      const map=effective(point).rules.column_dependencies||{};
      const columns=columnsFor(point.status_group_id,point.status_subgroup_id);
      const values=Object.fromEntries(all('SELECT column_id,value FROM status_cell_values WHERE status_item_id=?',point.id).map(cell=>[cell.column_id,cell.value]));
      for(const [name,refs] of Object.entries(map)){
        const field=columns.find(c=>c.name===name&&c.field_type==='status');
        if(!field){issues.push({point_id:point.id,label:point.function_detail,column:name,message:'Reguła wskazuje podpunkt nieobecny w układzie tego wpisu.'});continue;}
        if(!isComplete(values[field.id]??point.status))continue;
        const missing=refs.filter(ref=>{const source=columns.find(c=>c.name===ref&&c.field_type==='status');return !source||!isComplete(values[source.id]??point.status);});
        if(missing.length)issues.push({point_id:point.id,label:point.function_detail,column:name,message:`Ukończony podpunkt wymaga: ${missing.join(', ')}`});
      }
    }
    return issues;
  }
  function captureExplicit(row,input){
    if(!Array.isArray(input.dependency_refs)&&!Array.isArray(input.requirement_ids))return;
    const previous=effective(row).rules;
    const next=normalize({...previous,dependency_refs:input.dependency_refs??previous.dependency_refs,requirement_ids:input.requirement_ids??previous.requirement_ids},row);
    const refs=value=>JSON.stringify((value||[]).map(ref=>`${ref.entity_type}:${ref.entity_id}`).sort());
    const ids=value=>JSON.stringify([...(value||[])].sort((a,b)=>a-b));
    if(refs(previous.dependency_refs)!==refs(next.dependency_refs)||ids(previous.requirement_ids)!==ids(next.requirement_ids))write('point',row.id,next);
  }
  function portable(kind,id){const data=stored(kind,id);if(!data)return null;return {...data.rules,dependency_refs:[],project_dependencies_omitted:Boolean(data.rules.dependency_refs?.length),requirement_names:(data.rules.requirement_ids||[]).map(id=>one('SELECT name FROM completion_requirements WHERE id=? AND project_id=?',id,projectId())?.name).filter(Boolean),requirement_ids:undefined,column_requirement_ids:undefined,column_requirement_names:Object.fromEntries(Object.entries(data.rules.column_requirement_ids||{}).map(([name,ids])=>[name,ids.map(id=>one('SELECT name FROM completion_requirements WHERE id=? AND project_id=?',id,projectId())?.name).filter(Boolean)]))};}
  function importRules(kind,id,data,user){
    if(data===undefined)return;
    if(data===null)return save(kind,id,{mode:'inherit'},user);
    const resolveNames=names=>(names||[]).map(name=>{let row=one('SELECT id FROM completion_requirements WHERE project_id=? AND name=?',projectId(),name);if(typeof name!=='string'||!name.trim()||name.length>160)throw error('Nieprawidłowa nazwa zapotrzebowania w imporcie');if(!row){const result=db.prepare('INSERT INTO completion_requirements(project_id,name) VALUES(?,?)').run(projectId(),name);row={id:Number(result.lastInsertRowid)};}return row.id;});
    const requirement_ids=resolveNames(data.requirement_names);
    const column_requirement_ids=Object.fromEntries(Object.entries(data.column_requirement_names||{}).map(([name,names])=>[name,resolveNames(names)]));
    return save(kind,id,{mode:'custom',rules:{...data,dependency_refs:[],requirement_ids,column_requirement_ids}},user);
  }
  function columnChange(columnId,oldName,newName){
    for(const config of all('SELECT * FROM status_execution_rules WHERE project_id=?',projectId())){
      let target;try{target=scope(config.scope_type,config.scope_id);}catch{continue;}
      if(!columnsFor(target.status_group_id,target.status_subgroup_id).some(column=>column.id===columnId))continue;
      const rules=JSON.parse(config.rules_json),map=rules.column_dependencies||{};
      if(newName===null&&(Object.hasOwn(rules.column_requirement_ids||{},oldName)||Object.hasOwn(map,oldName)||Object.values(map).some(refs=>refs.includes(oldName))))throw error('Najpierw usuń odwołania do tego podpunktu w Warunkach wykonania');
      if(newName!==null){const next=Object.create(null);for(const [key,refs] of Object.entries(map))next[key===oldName?newName:key]=refs.map(name=>name===oldName?newName:name);rules.column_dependencies=next;
        rules.column_requirement_ids=Object.fromEntries(Object.entries(rules.column_requirement_ids||{}).map(([name,ids])=>[name===oldName?newName:name,ids]));write(config.scope_type,config.scope_id,rules);}
    }
  }
  function adoptLegacy(){
    for(const row of all('SELECT * FROM status_items WHERE project_id=?',projectId())){
      if(stored('point',row.id))continue;
      const dependency_refs=all("SELECT prerequisite_type entity_type,prerequisite_id entity_id FROM entity_dependencies WHERE project_id=? AND dependent_type='status' AND dependent_id=?",projectId(),row.id);
      const requirement_ids=all("SELECT requirement_id FROM entity_requirements WHERE project_id=? AND entity_type='status' AND entity_id=?",projectId(),row.id).map(item=>item.requirement_id);
      if(dependency_refs.length||requirement_ids.length)write('point',row.id,{dependency_refs,requirement_ids,column_dependencies:{}});
    }
  }
  function copyScope(sourceKind,sourceId,targetKind,targetId,partial=false){
    const source=get(sourceKind,sourceId);
    if(!partial&&source.mode==='inherit')return;
    const target=scope(targetKind,targetId),names=new Set(columnsFor(target.status_group_id,target.status_subgroup_id).filter(c=>c.field_type==='status').map(c=>c.name));
    const column_dependencies=Object.fromEntries(Object.entries(source.rules.column_dependencies||{}).filter(([name,refs])=>names.has(name)&&refs.every(ref=>names.has(ref))));
    const column_requirement_ids=Object.fromEntries(Object.entries(source.rules.column_requirement_ids||{}).filter(([name])=>names.has(name)));
    save(targetKind,targetId,{mode:'custom',rules:{...source.rules,column_dependencies,column_requirement_ids}},null);
  }
  function removeReference(type,id){
    for(const config of all('SELECT * FROM status_execution_rules WHERE project_id=?',projectId())){
      const rules=JSON.parse(config.rules_json),before=JSON.stringify(rules);
      if(type==='requirement'){rules.requirement_ids=(rules.requirement_ids||[]).filter(value=>value!==Number(id));rules.column_requirement_ids=Object.fromEntries(Object.entries(rules.column_requirement_ids||{}).map(([name,ids])=>[name,ids.filter(value=>value!==Number(id))]));}
      else rules.dependency_refs=(rules.dependency_refs||[]).filter(ref=>ref.entity_type!==type||ref.entity_id!==Number(id));
      if(JSON.stringify(rules)!==before)write(config.scope_type,config.scope_id,rules);
    }
  }
  return {get,save,effective,apply,assertCell,captureExplicit,portable,importRules,columnChange,view,adoptLegacy,copyScope,removeReference,columnRequirements,synchronizeCells};
}
