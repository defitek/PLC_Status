// Earned-hour series sum the visible range; balance series use end-of-week account states.
export function buildPlannerHoursWeeklyData(report,mode,{weekLabel,selectedDays=['saturday','sunday','holiday']}){
  const ordered=[...(report.details||[])].sort((a,b)=>a.date.localeCompare(b.date));
  const weeks=[...new Set(ordered.map(item=>weekLabel(item.date)))];
  const users=(report.users||[]).map(user=>({id:Number(user.user_id),name:user.display_name}));
  const valuesFor=(details,selector)=>weeks.map(week=>details.filter(item=>weekLabel(item.date)===week).reduce((sum,item)=>sum+selector(item),0));
  const displayValues=values=>mode==='cumulative'?values.reduce((result,value,index)=>(result.push(value+(index?result[index-1]:0)),result),[]):values;
  const rows=users.map(user=>{
    const details=ordered.filter(item=>Number(item.user_id)===user.id);
    // These are already cumulative balances from the server, including opening history
    // and overrides. Never sum them again, clamp negatives, or reset them at range start.
    const balances=field=>weeks.map(week=>Number(details.filter(item=>weekLabel(item.date)===week).at(-1)?.[field]??0));
    const rawBalance=balances('overtime_raw_cumulative');
    const weightedBalance=balances('overtime_weighted_cumulative');
    const weekly=displayValues(valuesFor(details,item=>Number(item.actual_hours||0)));
    const overtime=displayValues(valuesFor(details,item=>Math.max(0,Number(item.overtime_weighted||0))));
    const rawOvertime=displayValues(valuesFor(details,item=>Math.max(0,Number(item.overtime_raw||0))));
    const travel=displayValues(valuesFor(details,item=>Number(item.travel_hours||0)));
    const modeHours=(item,mode)=>(item.project_hours||[]).filter(project=>project.work_mode===mode).reduce((sum,project)=>sum+Number(project.hours||0),0);
    const offline=displayValues(valuesFor(details,item=>modeHours(item,'offline')));
    const online=displayValues(valuesFor(details,item=>modeHours(item,'online')));
    const workWithTravel=displayValues(valuesFor(details,item=>Number(item.actual_hours||0)+Number(item.travel_hours||0)));
    const selectedWeekend=displayValues(valuesFor(details,item=>{if(Number(item.actual_hours||0)<=0)return 0;const day=new Date(`${item.date}T12:00:00Z`).getUTCDay();return Number(item.is_holiday?selectedDays.includes('holiday'):day===6?selectedDays.includes('saturday'):day===0?selectedDays.includes('sunday'):false);}));
    const weekendWork=displayValues(valuesFor(details,item=>{if(Number(item.actual_hours||0)<=0)return 0;const day=new Date(`${item.date}T12:00:00Z`).getUTCDay();return item.is_holiday||day===6||day===0?1:0;}));
    const dispositions=details.filter(item=>Number(item.actual_hours||0)>0).reduce((result,item)=>{const day=new Date(`${item.date}T12:00:00Z`).getUTCDay();if(item.is_holiday)result.holidays+=1;else if(day===6)result.saturdays+=1;else if(day===0)result.sundays+=1;return result;},{saturdays:0,sundays:0,holidays:0});
    return {...user,rawBalance,weightedBalance,weekly,overtime,rawOvertime,travel,offline,online,workWithTravel,selectedWeekend,weekendWork,dispositions};
  });
  return {weeks,rows};
}
