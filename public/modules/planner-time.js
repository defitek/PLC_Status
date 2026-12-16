// Shared by the browser and repository: all calculations use whole minutes.
export const SHIFT_DEFAULTS = { day: { start:'06:00', end:'17:00', break_minutes:30 }, night: { start:'17:00', end:'04:00', break_minutes:30 } };
export const NIGHT_DEFAULTS = { start:'22:00', end:'06:00', multiplier:1.5, all_hours:0 };
export const SHIFT_SETTING_KEYS = ['day','night'].flatMap(shift => ['start','end','break_minutes'].map(field => `planner_${shift}_${field}`));
export const NIGHT_SETTING_KEYS = ['start','end','multiplier','all_hours'].map(field => `planner_night_bonus_${field}`);
export function clockMinutes(value) { return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value)) ? Number(value.slice(0,2))*60+Number(value.slice(3)) : null; }
export function clockText(value) { const n=((Math.round(value)%1440)+1440)%1440; return `${String(Math.floor(n/60)).padStart(2,'0')}:${String(n%60).padStart(2,'0')}`; }
export function parseWorkPeriod(value) { if (!value) return null; if(typeof value==='string') { try { value=JSON.parse(value); } catch { throw new Error('Nieprawidłowy przedział pracy'); } }
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Nieprawidłowy przedział pracy');
  const start=clockMinutes(value.start), endClock=clockMinutes(value.end), pause=Number(value.break_minutes ?? 0);
  if(start===null||endClock===null||start===endClock) throw new Error('Podaj różne, poprawne godziny rozpoczęcia i zakończenia pracy');
  const end=endClock>start?endClock:endClock+1440;
  if(!Number.isInteger(pause)||pause<0||pause>=end-start) throw new Error('Przerwa musi być krótsza od przedziału pracy i podana w pełnych minutach');
  return { start:clockText(start),end:clockText(end),break_minutes:pause };
}
export function periodMinutes(value, rules={}) {
  const p=parseWorkPeriod(value); if(!p)return [];
  const start=clockMinutes(p.start),end=clockMinutes(p.end)+(clockMinutes(p.end)<=start?1440:0);
  const night=rules.night||NIGHT_DEFAULTS, from=clockMinutes(night.start),to=clockMinutes(night.end);
  const rate=m=>{const t=m%1440;const n=from<to?t>=from&&t<to:t>=from||t<to;return n?Math.max(Number(rules.day_multiplier||1),Number(night.multiplier)):Number(rules.day_multiplier||1);};
  // Keep the break consecutive and choose the least expensive interval; ties use the earliest.
  let pauseStart=start, cost=0, best=Infinity;
  for(let m=start;m<end;m++){cost+=rate(m);if(m>=start+p.break_minutes)cost-=rate(m-p.break_minutes);if(p.break_minutes&&m>=start+p.break_minutes-1&&cost<best-1e-9){best=cost;pauseStart=m-p.break_minutes+1;}}
  return Array.from({length:end-start},(_,i)=>start+i).filter(m=>m<pauseStart||m>=pauseStart+p.break_minutes);
}
export function periodHours(value) { return periodMinutes(value).length/60; }
export function shiftDefaults(settings={}, shift='Dzień') { const key=/noc/i.test(shift)?'night':'day'; const base=SHIFT_DEFAULTS[key]; return parseWorkPeriod(Object.fromEntries(['start','end','break_minutes'].map(field=>[field,settings[`planner_${key}_${field}`]??base[field]]))); }
export function nightRules(settings={}) { return Object.fromEntries(Object.entries(NIGHT_DEFAULTS).map(([field, fallback])=>[field,settings[`planner_night_bonus_${field}`]??fallback])); }
export function periodForLegacy(hours, defaults) { const p=parseWorkPeriod(defaults); if(hours==null)return p; const minutes=Math.round(Number(hours)*60), start=clockMinutes(p.start); const pause=minutes+p.break_minutes<1440?p.break_minutes:0; const result={...p,end:clockText(start+minutes+pause),break_minutes:pause};return minutes>0&&minutes<1440?parseWorkPeriod(result):result; }
export function calculatePeriodOvertime(periods,{base_hours=8,day_multiplier=1.5,weekend=false,night=NIGHT_DEFAULTS}={}) {
  const minutes=periods.flatMap(period=>periodMinutes(period,{night,day_multiplier:weekend?day_multiplier:1})).sort((a,b)=>a-b), nightStart=clockMinutes(night.start), nightEnd=clockMinutes(night.end);
  const inNight=m=>{const t=m%1440;return nightStart<nightEnd?t>=nightStart&&t<nightEnd:t>=nightStart||t<nightEnd;};
  const combine=(day,n)=>Math.max(day,n);
  let raw=0,weighted=0,nightMinutes=0,nightOvertime=0;
  minutes.forEach((minute,index)=>{const isNight=inNight(minute);if(isNight)nightMinutes++;const overtime=weekend||index>=Math.round(Number(base_hours)*60);
    if(overtime){raw++;if(isNight)nightOvertime++;weighted+=isNight?combine(Number(day_multiplier),Number(night.multiplier)):Number(day_multiplier);}
    else if(isNight&&Number(night.all_hours))weighted+=Math.max(0,Number(night.multiplier)-1);
  });
  return {actual_hours:minutes.length/60,overtime_raw:raw/60,overtime_weighted:Number((weighted/60).toFixed(10)),night_hours:nightMinutes/60,night_overtime_hours:nightOvertime/60};
}
