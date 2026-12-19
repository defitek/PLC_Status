import { buildPlannerHoursWeeklyData } from '../public/modules/planner-hours-data.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../database.js';
import { shiftDefaults,periodHours,periodMinutes,calculatePeriodOvertime } from '../public/modules/planner-time.js';

test('clock periods handle midnight, minute precision and breaks at the lowest multiplier',()=>{
  const day=shiftDefaults({},'Dzień'),night=shiftDefaults({},'Noc');
  assert.equal(periodHours(day),10.5);assert.equal(periodHours(night),10.5);
  assert.deepEqual(calculatePeriodOvertime([day]).overtime_raw,2.5);
  assert.equal(calculatePeriodOvertime([day]).overtime_weighted,3.75);
  const rules={start:'22:00',end:'06:00',multiplier:2,combine:0,all_hours:0};
  const report=calculatePeriodOvertime([night],{night:rules});
  assert.equal(report.actual_hours,10.5);assert.equal(report.night_hours,6);
  assert.equal(report.overtime_raw,2.5);assert.equal(report.overtime_weighted,5);
  assert.equal(periodMinutes(night,{night:rules})[0],17*60+30,'break is deducted from the lower-rate daytime part');
  assert.equal(calculatePeriodOvertime([night],{weekend:true,day_multiplier:1.5,night:rules}).overtime_weighted,18.75);
  assert.equal(calculatePeriodOvertime([night],{night:{...rules,all_hours:1}}).overtime_weighted,8.5);
  assert.equal(calculatePeriodOvertime([night],{weekend:true,day_multiplier:2,night:rules}).overtime_weighted,21,'Sunday and night use the higher rate, without compounding');
  assert.equal(calculatePeriodOvertime([{start:'23:00',end:'10:00',break_minutes:30}],{night:{...rules,multiplier:1.5}}).night_hours,7,'a weekday break is deducted from hours outside the night premium even when overtime rates match');
  assert.equal(periodHours({start:'23:55',end:'00:12',break_minutes:2}),.25);
  assert.throws(()=>periodHours({start:'06:00',end:'06:00',break_minutes:0}));
  assert.throws(()=>periodHours({start:'06:00',end:'07:00',break_minutes:60}));
});

test('work periods survive production, copying, undo, RAW publication, snapshots and project settings',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plc-period-'));process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  let repo=openDatabase(join(dir,'db.sqlite'));
  try {
    const admin=repo.me(repo.authenticate('admin').id);
    const worker=repo.saveUser(null,{username:'period-worker',display_name:'Period Worker',password:'test-password',project_role:'user',planner_enabled:1});
    const date='2034-01-09';
    repo.savePlannerTimeSettings({planner_day_start:'07:00',planner_day_end:'18:00',planner_day_break_minutes:30,planner_night_start:'18:00',planner_night_end:'05:00',planner_night_break_minutes:30});
    repo.savePlannerTimeSettings({planner_night_bonus_start:'22:00',planner_night_bonus_end:'06:00',planner_night_bonus_multiplier:2,planner_night_bonus_all_hours:0});
    const entry={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Noc',work_period:shiftDefaults({},'Noc')};
    const save=(value,d=date)=>repo.savePlannerDay({user_id:worker.id,plan_date:d,entries:[value]},admin);
    save(entry);
    const read=(d=date)=>repo.planner(d,d,admin);
    const detail=()=>read().time_details.details.find(row=>row.user_id===worker.id);
    assert.equal(detail().actual_hours,10.5);assert.equal(detail().overtime_weighted,5);
    const snapshot=repo.createPlannerSnapshot({year:2034,quarter:1,name:'Period snapshot'},admin);
    save(entry,'2034-01-15');
    const sunday=read('2034-01-15').time_details.details.find(row=>row.user_id===worker.id);assert.equal(sunday.overtime_raw,10.5);assert.equal(sunday.overtime_weighted,21);
    assert.throws(()=>repo.saveSetting('planner_night_bonus_start','06:00'));
    assert.throws(()=>repo.savePlannerTimeSettings({planner_day_start:'09:00',planner_night_bonus_multiplier:99}));
    assert.equal(repo.planner(date,date,admin).assignment_projects.find(p=>p.id===admin.current_project.id).work_settings.planner_day_start,'07:00','invalid grouped settings are rolled back');
    const legacy={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',allocated_hours:8};
    save(legacy,'2034-01-12');const legacyChange=save({...legacy,allocated_hours:9},'2034-01-12');
    const sql=new DatabaseSync(join(dir,'db.sqlite'));try {const history=sql.prepare('SELECT before_json,after_json FROM planner_day_history WHERE id=?').get(legacyChange.undo_history_id);const old=json=>{const state=JSON.parse(json);state.entries.forEach(e=>delete e.work_period);return JSON.stringify(state);};sql.prepare('UPDATE planner_day_history SET before_json=?,after_json=? WHERE id=?').run(old(history.before_json),old(history.after_json),legacyChange.undo_history_id);}finally{sql.close();}
    repo.restorePlannerDayChange(legacyChange.undo_history_id,admin);
    assert.equal(read('2034-01-12').time_details.details.find(r=>r.user_id===worker.id).actual_hours,8,'undo remains compatible with history predating clock periods');
    const stored=read().entries.find(e=>e.user_id===worker.id);
    assert.deepEqual(JSON.parse(stored.work_period),entry.work_period);
    repo.savePlannerTimeSettings({planner_night_start:'19:00'});
    assert.equal(detail().actual_hours,10.5,'defaults do not rewrite existing entries');
    save({...entry,work_period:{start:'17:00',end:'03:00',break_minutes:30}},'2034-01-10');
    const changed=save({...entry,work_period:{start:'17:00',end:'02:00',break_minutes:30}});
    repo.restorePlannerDayChange(changed.undo_history_id,admin);
    assert.equal(detail().actual_hours,10.5);
    const raw=repo.createPlannerRawPlan({name:'Periods',from_date:date,to_date:date},admin);
    repo.savePlannerRawDay(raw.id,{user_id:worker.id,plan_date:date,entries:[{...entry,work_period:{start:'17:00',end:'03:00',break_minutes:30}}]},admin);
    assert.equal(repo.plannerRawData(raw.id,date,date,admin).time_details.details.find(r=>r.user_id===worker.id).actual_hours,9.5);
    assert.equal(detail().actual_hours,10.5);
    repo.publishPlannerRawPlan(raw.id,{notify_users:0},admin);
    assert.equal(detail().actual_hours,9.5);
    repo.restorePlannerSnapshot(snapshot.id,{from:date,to:date},admin);
    assert.equal(detail().actual_hours,10.5);
    const other=repo.saveProject(null,{code:'CLOCK',name:'Clock project',active:1});
    repo.withProject(other.id,()=>{repo.saveUser(worker.id,{project_active:1,project_role:'user',planner_enabled:1});repo.savePlannerTimeSettings({planner_day_start:'08:00',planner_day_end:'19:00'});});
    const projects=read().assignment_projects;assert.equal(projects.find(p=>p.id===other.id).work_settings.planner_day_start,'08:00');assert.equal(projects.find(p=>p.id===admin.current_project.id).work_settings.planner_day_start,'07:00');
    repo.createPlannerCrossProjectRequests({target_project_id:other.id,items:[{user_id:worker.id,plan_date:'2034-01-11',entries:[entry],replace_all:1}]},admin);
    assert.equal(read('2034-01-11').cross_project_entries.find(e=>e.user_id===worker.id).work_period,JSON.stringify(entry.work_period));
    const backup=repo.projectBackup();
    save({...entry,work_period:{start:'17:00',end:'02:00',break_minutes:30}});
    repo.restoreProjectBackup(backup);assert.equal(detail().actual_hours,10.5);
    const invalidBackup=structuredClone(backup);invalidBackup.tables.planner_entries.find(row=>row.work_period).work_period='invalid';
    assert.throws(()=>repo.restoreProjectBackup(invalidBackup));assert.equal(detail().actual_hours,10.5,'an invalid backup rolls back without changing existing periods');
    assert.throws(()=>save({...entry,work_period:{start:'17:00',end:'04:00',break_minutes:700}}));
    repo.close();repo=openDatabase(join(dir,'db.sqlite'));
    assert.equal(detail().actual_hours,10.5);
  }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
});

test('end-of-day balance resets preserve day and night work, including RAW and retired corrections',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plc-balance-reset-'));
  process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  const path=join(dir,'db.sqlite'),repo=openDatabase(path);
  try {
    const admin=repo.me(repo.authenticate('admin').id);
    repo.savePlannerTimeSettings({planner_night_bonus_start:'22:00',planner_night_bonus_end:'06:00',planner_night_bonus_multiplier:2,planner_night_bonus_all_hours:0});
    const dates=['2034-01-09','2034-01-10','2034-01-11'];
    for(const shift of ['Dzień','Noc']) {
      const worker=repo.saveUser(null,{username:shift==='Noc'?'night-reset':'day-reset',display_name:shift,password:'test-password',project_role:'user',planner_enabled:1});
      const entry={activity_type:'work',allow_without_area:1,work_mode:'online',shift,work_period:shiftDefaults({},shift)};
      dates.forEach(date=>repo.savePlannerDay({user_id:worker.id,plan_date:date,entries:[entry]},admin));
      const weighted=shift==='Noc'?5:3.75,night=shift==='Noc'?6:0;
      const verify=(report,rawBalance=0,weightedBalance=0)=>{
        const rows=report.time_details.details.filter(row=>row.user_id===worker.id);
        assert.equal(rows.length,3);
        for(const row of rows){assert.equal(row.actual_hours,10.5);assert.equal(row.night_hours,night);assert.equal(row.overtime_raw,2.5);assert.equal(row.overtime_weighted,weighted);}
        assert.equal(rows[0].overtime_raw_cumulative,2.5);
        assert.equal(rows[1].overtime_raw_cumulative,rawBalance);
        assert.equal(rows[1].overtime_weighted_cumulative,weightedBalance);
        assert.equal(rows[2].overtime_raw_cumulative,rawBalance+2.5);
        assert.equal(rows[2].overtime_weighted_cumulative,weightedBalance+weighted);
      };
      const reset={user_id:worker.id,plan_date:dates[1],entries:[entry],overtime_raw_balance_override:0,overtime_weighted_balance_override:0,adjustment_note:'Wypłata nadgodzin'};
      repo.savePlannerDay({...reset,actual_hours_adjustment:-0.5,overtime_raw_adjustment:99,overtime_weighted_adjustment:99,work_start_time:'01:00',work_end_time:'02:00'},admin);
      verify(repo.planner(dates[0],dates[2],admin));
      // Old database/snapshot values must not silently reactivate the retired mechanism.
      const sql=new DatabaseSync(path);
      try{sql.prepare("UPDATE planner_time_adjustments SET actual_hours_adjustment=-0.5,overtime_raw_adjustment=99,overtime_weighted_adjustment=99,work_start_time='01:00',work_end_time='02:00' WHERE user_id=? AND plan_date=?").run(worker.id,dates[1]);}finally{sql.close();}
      verify(repo.planner(dates[0],dates[2],admin));
      const raw=repo.createPlannerRawPlan({name:`Reset ${shift}`,from_date:dates[0],to_date:dates[2]},admin);
      verify(repo.plannerRawData(raw.id,dates[0],dates[2],admin));
      repo.savePlannerRawDay(raw.id,{...reset,overtime_raw_balance_override:3,overtime_weighted_balance_override:7},admin);
      verify(repo.plannerRawData(raw.id,dates[0],dates[2],admin),3,7);
      verify(repo.planner(dates[0],dates[2],admin));
      repo.publishPlannerRawPlan(raw.id,{notify_users:0},admin);
      verify(repo.planner(dates[0],dates[2],admin),3,7);
    }
  }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
});

test('copy, paste, undo/redo and snapshots preserve balances but never restore retired corrections',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plc-balance-restore-'));
  process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  const path=join(dir,'db.sqlite'),repo=openDatabase(path),sql=new DatabaseSync(path);
  try {
    const admin=repo.me(repo.authenticate('admin').id);
    repo.savePlannerTimeSettings({planner_night_bonus_start:'22:00',planner_night_bonus_end:'06:00',planner_night_bonus_multiplier:2,planner_night_bonus_all_hours:0});
    for(const [index,shift] of ['Dzień','Noc'].entries()) {
      const worker=repo.saveUser(null,{username:`restore-${index}`,display_name:shift,password:'test-password',project_role:'user',planner_enabled:1});
      const date='2034-01-09',copyDate='2034-01-10',pasteDate='2034-01-11';
      const entry={activity_type:'work',allow_without_area:1,work_mode:'online',shift,work_period:shiftDefaults({},shift)};
      const balances={overtime_raw_balance_override:0,overtime_weighted_balance_override:7,adjustment_note:'Rozliczenie'};
      repo.savePlannerDay({user_id:worker.id,plan_date:date,entries:[entry],...balances},admin);
      sql.prepare("UPDATE planner_time_adjustments SET actual_hours_adjustment=-0.5,overtime_raw_adjustment=99,overtime_weighted_adjustment=88,work_start_time='01:00',work_end_time='02:00' WHERE user_id=? AND plan_date=?").run(worker.id,date);
      const verify=(day,raw=0,weighted=7)=>{
        const detail=repo.planner(day,day,admin).time_details.details.find(row=>row.user_id===worker.id);
        assert.equal(detail.actual_hours,10.5);assert.equal(detail.night_hours,index?6:0);
        assert.equal(detail.overtime_raw,2.5);assert.equal(detail.overtime_weighted,index?5:3.75);
        assert.equal(detail.overtime_raw_cumulative,raw);assert.equal(detail.overtime_weighted_cumulative,weighted);
        const stored=sql.prepare('SELECT * FROM planner_time_adjustments WHERE user_id=? AND plan_date=?').get(worker.id,day);
        for(const key of ['actual_hours_adjustment','overtime_raw_adjustment','overtime_weighted_adjustment'])assert.equal(stored[key],0);
        assert.equal(stored.work_start_time,null);assert.equal(stored.work_end_time,null);
        assert.equal(stored.overtime_raw_balance_override,raw);assert.equal(stored.overtime_weighted_balance_override,weighted);
        assert.equal(stored.note,'Rozliczenie');
      };
      const snapshot=repo.createPlannerSnapshot({year:2034,quarter:1,name:`Legacy ${shift}`},admin);
      repo.movePlannerDay({source_user_id:worker.id,source_date:date,target_user_id:worker.id,target_date:copyDate,copy:1},admin);
      verify(copyDate);
      repo.pastePlannerCells({items:[{user_id:worker.id,plan_date:pasteDate,entries:[entry],...balances,actual_hours_adjustment:-0.5,overtime_raw_adjustment:99,work_start_time:'01:00',work_end_time:'02:00'}]},admin);
      verify(pasteDate);
      const changed=repo.savePlannerDay({user_id:worker.id,plan_date:date,entries:[entry],...balances,overtime_raw_balance_override:3,overtime_weighted_balance_override:9},admin);
      const undone=repo.restorePlannerDayChange(changed.undo_history_id,admin);
      verify(date);
      repo.restorePlannerDayChange(undone.undo_history_id,admin);
      verify(date,3,9);
      repo.restorePlannerSnapshot(snapshot.id,{from:date,to:date},admin);
      verify(date);
      // RAW is copied from an old production row, then may itself contain archival data.
      sql.prepare('UPDATE planner_time_adjustments SET actual_hours_adjustment=-0.5 WHERE user_id=? AND plan_date=?').run(worker.id,date);
      const raw=repo.createPlannerRawPlan({name:`Restore ${shift}`,from_date:date,to_date:date},admin);
      const rawRow=sql.prepare('SELECT actual_hours_adjustment,overtime_raw_balance_override,overtime_weighted_balance_override FROM planner_raw_time_adjustments WHERE raw_plan_id=? AND user_id=?').get(raw.id,worker.id);
      assert.deepEqual({...rawRow},{actual_hours_adjustment:0,overtime_raw_balance_override:0,overtime_weighted_balance_override:7});
      sql.prepare('UPDATE planner_raw_time_adjustments SET actual_hours_adjustment=-0.5 WHERE raw_plan_id=? AND user_id=?').run(raw.id,worker.id);
      repo.publishPlannerRawPlan(raw.id,{notify_users:0},admin);
      verify(date);
    }
  }finally{sql.close();repo.close();rmSync(dir,{recursive:true,force:true});}
});


test('statistics and chart totals retain prior balance corrections when narrowing production and RAW ranges',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plc-report-balance-'));
  process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  const repo=openDatabase(join(dir,'db.sqlite'));
  try {
    const admin=repo.me(repo.authenticate('admin').id);
    repo.savePlannerTimeSettings({planner_night_bonus_start:'22:00',planner_night_bonus_end:'06:00',planner_night_bonus_multiplier:2,planner_night_bonus_all_hours:0});
    const dates=['2034-01-09','2034-01-10','2034-01-11'];
    for(const [index,shift] of ['Dzień','Noc'].entries()){
      const worker=repo.saveUser(null,{username:`report-${index}`,display_name:shift,password:'test-password',project_role:'user',planner_enabled:1});
      const entry={activity_type:'work',allow_without_area:1,work_mode:'online',shift,work_period:shiftDefaults({},shift)};
      dates.forEach(date=>repo.savePlannerDay({user_id:worker.id,plan_date:date,entries:[entry]},admin));
      repo.savePlannerDay({user_id:worker.id,plan_date:dates[1],entries:[entry],overtime_raw_balance_override:0,overtime_weighted_balance_override:7},admin);
      const weighted=index?5:3.75;
      const verify=(report,expectedRaw=2.5,expectedWeighted=7+weighted)=>{
        const user=report.users.find(row=>row.user_id===worker.id),day=report.details.find(row=>row.user_id===worker.id);
        assert.equal(user.actual_hours,10.5);assert.equal(user.overtime_raw,2.5);assert.equal(user.overtime_weighted,weighted);
        assert.equal(user.overtime_raw_balance,expectedRaw);assert.equal(user.overtime_balance,expectedWeighted);
        assert.equal(day.overtime_raw_cumulative,expectedRaw);assert.equal(day.overtime_weighted_cumulative,expectedWeighted);
        for(const mode of ['weekly','cumulative']){
          const series=buildPlannerHoursWeeklyData(report,mode,{weekLabel:()=> 'CW2 / 2034'}).rows.find(row=>row.id===worker.id);
          assert.deepEqual(series.weekly,[10.5]);assert.deepEqual(series.rawOvertime,[2.5]);assert.deepEqual(series.overtime,[weighted]);
          assert.deepEqual(series.rawBalance,[expectedRaw]);assert.deepEqual(series.weightedBalance,[expectedWeighted]);
        }
      };
      verify(repo.planner(dates[2],dates[2],admin).time_details);
      const raw=repo.createPlannerRawPlan({name:`Report ${shift}`,from_date:dates[1],to_date:dates[2]},admin);
      verify(repo.plannerRawData(raw.id,dates[2],dates[2],admin).time_details);
      // A private correction must affect later RAW days without changing production.
      repo.savePlannerRawDay(raw.id,{user_id:worker.id,plan_date:dates[1],entries:[entry],overtime_raw_balance_override:4,overtime_weighted_balance_override:0},admin);
      verify(repo.plannerRawData(raw.id,dates[2],dates[2],admin).time_details,6.5,weighted);
      verify(repo.planner(dates[2],dates[2],admin).time_details);
      const full=repo.plannerRawData(raw.id,dates[1],dates[2],admin).time_details;
      const sum=full.users.find(row=>row.user_id===worker.id);
      assert.equal(sum.overtime_raw,5);assert.equal(sum.overtime_weighted,weighted*2);
      assert.equal(sum.overtime_raw_balance,6.5);assert.equal(sum.overtime_balance,weighted);
      const charts=buildPlannerHoursWeeklyData(full,'cumulative',{weekLabel:()=> 'CW2 / 2034'}).rows.find(row=>row.id===worker.id);
      assert.deepEqual(charts.rawOvertime,[5]);assert.deepEqual(charts.overtime,[weighted*2]);
      // History before the RAW snapshot still contributes to its opening balance.
      const after=repo.createPlannerRawPlan({name:`After correction ${shift}`,from_date:dates[2],to_date:dates[2]},admin);
      verify(repo.plannerRawData(after.id,dates[2],dates[2],admin).time_details);
    }
  }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
});

test('weekly and cumulative earned-overtime charts do not treat balance resets as worked hours',()=>{
  const report={users:[{user_id:1,display_name:'Test'}],details:[
    {user_id:1,date:'2034-01-09',actual_hours:10.5,overtime_raw:2.5,overtime_weighted:5,overtime_raw_cumulative:20,overtime_weighted_cumulative:40},
    {user_id:1,date:'2034-01-10',actual_hours:10.5,overtime_raw:2.5,overtime_weighted:5,overtime_raw_balance_override:0,overtime_weighted_balance_override:0,overtime_raw_cumulative:0,overtime_weighted_cumulative:0},
    {user_id:1,date:'2034-01-16',actual_hours:10.5,overtime_raw:2.5,overtime_weighted:5,overtime_raw_cumulative:2.5,overtime_weighted_cumulative:5}
  ]};
  const options={weekLabel:date=>date<'2034-01-16'?'CW2 / 2034':'CW3 / 2034'};
  const weekly=buildPlannerHoursWeeklyData(report,'weekly',options).rows[0];
  assert.deepEqual(weekly.rawOvertime,[5,2.5]);assert.deepEqual(weekly.overtime,[10,5]);
  const cumulative=buildPlannerHoursWeeklyData(report,'cumulative',options).rows[0];
  assert.deepEqual(cumulative.rawOvertime,[5,7.5]);assert.deepEqual(cumulative.overtime,[10,15]);
});


test('balance charts use the final visible daily balance per CW, preserving negatives and resets in both modes',()=>{
  const report={users:[{user_id:1,display_name:'Test'}],details:[
    {user_id:1,date:'2034-01-16',overtime_raw_cumulative:-2.5,overtime_weighted_cumulative:-3.75},
    {user_id:1,date:'2034-01-09',overtime_raw_cumulative:25,overtime_weighted_cumulative:50},
    {user_id:1,date:'2034-01-10',overtime_raw_balance_override:0,overtime_weighted_balance_override:7,overtime_raw_cumulative:0,overtime_weighted_cumulative:7},
    {user_id:1,date:'2034-01-23',overtime_raw_balance_override:0,overtime_weighted_balance_override:0,overtime_raw_cumulative:0,overtime_weighted_cumulative:0}
  ]};
  const options={weekLabel:date=>date<'2034-01-16'?'CW2':date<'2034-01-23'?'CW3':'CW4'};
  for(const mode of ['weekly','cumulative']){
    const chart=buildPlannerHoursWeeklyData(report,mode,options);
    assert.deepEqual(chart.weeks,['CW2','CW3','CW4']);
    assert.deepEqual(chart.rows[0].rawBalance,[0,-2.5,0]);
    assert.deepEqual(chart.rows[0].weightedBalance,[7,-3.75,0]);
    const narrowed=buildPlannerHoursWeeklyData({...report,details:report.details.filter(row=>row.date>='2034-01-16')},mode,options);
    assert.deepEqual(narrowed.rows[0].rawBalance,[-2.5,0]);
    assert.deepEqual(narrowed.rows[0].weightedBalance,[-3.75,0]);
  }
});

test('global work norms and night rules save atomically, including zero and invalid input rollback',()=>{
  const dir=mkdtempSync(join(tmpdir(),'plc-norms-save-'));
  process.env.APP_USER='admin';process.env.APP_PASSWORD='test-password';
  const repo=openDatabase(join(dir,'db.sqlite'));
  try {
    repo.savePlannerTimeSettings({planner_online_hours:11,planner_base_hours:0,planner_weekday_multiplier:1.75,planner_night_bonus_start:'21:00',planner_night_bonus_end:'05:00',planner_night_bonus_multiplier:2.5});
    const settings=repo.config().settings;
    assert.equal(Number(settings.planner_online_hours),11);assert.equal(Number(settings.planner_base_hours),0);
    assert.equal(settings.planner_night_bonus_start,'21:00');assert.equal(Number(settings.planner_night_bonus_multiplier),2.5);
    assert.throws(()=>repo.savePlannerTimeSettings({planner_online_hours:12,planner_night_bonus_multiplier:99}));
    assert.equal(Number(repo.config().settings.planner_online_hours),11);
    assert.throws(()=>repo.savePlannerTimeSettings({planner_night_bonus_multiplier:3,planner_base_hours:25}));
    assert.equal(Number(repo.config().settings.planner_night_bonus_multiplier),2.5);
    assert.throws(()=>repo.savePlannerTimeSettings({planner_online_hours:12,planner_night_bonus_start:'05:00',planner_night_bonus_end:'05:00'}));
    assert.equal(Number(repo.config().settings.planner_online_hours),11);
  }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
});
