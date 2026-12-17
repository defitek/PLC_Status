// Read-only production diagnostic: all writes use a disposable, synthetic database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../database.js';

const directory = mkdtempSync(join(tmpdir(), 'plc-night-diagnostic-'));
process.env.APP_USER = 'diagnostic-admin';
process.env.APP_PASSWORD = 'synthetic-diagnostic-password';
const repository = openDatabase(join(directory, 'synthetic.sqlite'));
try {
  const admin = repository.me(repository.authenticate(process.env.APP_USER).id);
  const worker = repository.saveUser(null, { username:'synthetic-worker', display_name:'Synthetic Worker', password:'synthetic-worker-password', project_role:'user', planner_enabled:1 });
  repository.savePlannerTimeSettings({ planner_night_bonus_start:'22:00', planner_night_bonus_end:'06:00', planner_night_bonus_multiplier:2, planner_night_bonus_all_hours:0 });
  const entry = {activity_type:'work', allow_without_area:1, work_mode:'online', shift:'Noc', work_period:{start:'17:00',end:'04:00',break_minutes:30}};
  const scenarios = [
    ['Bez korekty', '2034-01-09', {}],
    ['Korekta salda nadgodzin', '2034-01-10', {overtime_raw_adjustment:1}],
    ['Korekta czasu −30 min', '2034-01-11', {actual_hours_adjustment:-0.5}]
  ];
  const results = scenarios.map(([scenario,date,adjustments]) => {
    repository.savePlannerDay({user_id:worker.id,plan_date:date,entries:[entry],...adjustments},admin);
    const row=repository.planner(date,date,admin).time_details.details.find(row=>row.user_id===worker.id);
    return {scenario,actual_hours:row.actual_hours,night_hours:row.night_hours,overtime_raw:row.overtime_raw,overtime_weighted:row.overtime_weighted};
  });
  console.table(results);
  assert.equal(results[0].night_hours,6);
  assert.equal(results[0].overtime_weighted,5);
  assert.equal(results[1].night_hours,6);
  assert.equal(results[1].overtime_weighted,5);
  assert.equal(results[2].actual_hours,10);
  // Do not assume which part of the shift a duration correction should affect.
  // Removing just 30 minutes from this shift cannot remove all six night hours.
  if (!(results[2].night_hours>0)) {
    console.error('BUG CONFIRMED: a duration correction discards all night hours and the night multiplier.');
    process.exitCode=1;
  }
} finally {
  repository.close();
  rmSync(directory,{recursive:true,force:true});
}
