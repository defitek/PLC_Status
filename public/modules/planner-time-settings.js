import { shiftDefaults, nightRules, parseWorkPeriod } from './planner-time.js?v=1.0.0';
const field=(key,label,type,value,extra='')=>`<label class="field"><span>${label}</span><input name="${key}" type="${type}" value="${value}" ${extra} required></label>`;
export function shiftSettingsHtml(settings) {
  return `<section class="config-panel-body"><form class="planner-time-settings"><p class="sub">Domyślne godziny dotyczą nowych wpisów pracy w tym projekcie. Zmiana konfiguracji zachowuje godziny zapisanych wpisów.</p>${['day','night'].map(key=>{
    const p=shiftDefaults(settings,key==='night'?'Noc':'Dzień');return `<fieldset><legend>${key==='night'?'Zmiana nocna':'Zmiana dzienna'}</legend><div class="planner-time-settings-grid">${field(`planner_${key}_start`,'Od','time',p.start)}${field(`planner_${key}_end`,'Do','time',p.end)}${field(`planner_${key}_break_minutes`,'Przerwa (min)','number',p.break_minutes,'min="0" max="1439" step="1"')}</div></fieldset>`;
  }).join('')}<p class="sub">Godzina końcowa wcześniejsza od początkowej oznacza zakończenie następnego dnia. Zmiana jest rozliczana w dniu rozpoczęcia.</p><button class="primary">Zapisz godziny zmian</button></form></section>`;
}
export function nightSettingsHtml(settings) {
  const n=nightRules(settings);const select=(key,label,options)=>`<label class="field"><span>${label}</span><select name="planner_night_bonus_${key}">${options.map(([value,text])=>`<option value="${value}" ${Number(n[key])===value?'selected':''}>${text}</option>`).join('')}</select></label>`;
  return `<fieldset><legend>Pora nocna i mnożnik</legend><div class="planner-time-settings-grid">${field('planner_night_bonus_start','Pora nocna od','time',n.start)}${field('planner_night_bonus_end','Pora nocna do','time',n.end)}${field('planner_night_bonus_multiplier','Mnożnik nocny','number',n.multiplier,'min="1" max="10" step="0.05"')}${select('all_hours','Zakres naliczania',[[0,'Nadgodziny w porze nocnej'],[1,'Wszystkie godziny nocne']])}</div><p class="sub">Zawsze obowiązuje najwyższy mnożnik. Mnożniki nie sumują się i nie mnożą. Mnożnik 1 oznacza brak dodatkowego zwiększenia. Dodatki za noc w ramach normy zwiększają saldo z mnożnikami. Przerwę odejmujemy w przedziale z najniższym mnożnikiem; przy równej stawce wybieramy wcześniejszy przedział.</p></fieldset>`;
}
export function hasUnsavedTimeSettings(root=document) {
  const form=root.querySelector('#planner-norms-form');
  if(form?.closest('dialog') && !form.closest('dialog').open)return false;
  return Boolean(form?.dataset.savedSettings && form.dataset.savedSettings!==JSON.stringify(Object.fromEntries(new FormData(form))));
}
export function bindTimeSettings(root,{api,loadData,toast}) {
  root.querySelectorAll('.planner-time-settings').forEach(form=>{
    const snapshot=()=>JSON.stringify(Object.fromEntries(new FormData(form)));
    form.dataset.savedSettings=snapshot();
    const cancel=form.querySelector('[data-time-settings-cancel]');
    const sync=()=>{if(cancel)cancel.disabled=form.dataset.savedSettings===snapshot();};
    form.oninput=sync;form.onchange=sync;
    if(cancel)cancel.onclick=()=>{const saved=JSON.parse(form.dataset.savedSettings);for(const [key,value] of Object.entries(saved)){const input=form.elements.namedItem(key);if(input)input.value=value;}sync();};
    sync();
    form.onsubmit=async event=>{
    event.preventDefault();const button=form.querySelector('button');if(button.disabled)return;
    const settings=Object.fromEntries(new FormData(form));
    try {if(settings.planner_day_start){shiftDefaults(settings,'Dzień');shiftDefaults(settings,'Noc');}else parseWorkPeriod({start:settings.planner_night_bonus_start,end:settings.planner_night_bonus_end,break_minutes:0});button.disabled=true;
      await api('/api/planner/work-time-settings',{method:'PATCH',body:JSON.stringify({settings})});form.dataset.savedSettings=JSON.stringify(settings);sync();await loadData(true);toast('Ustawienia czasu pracy zostały zapisane');
    } catch(error){toast(error.message,true);}finally{button.disabled=false;}
    };
  });
}
