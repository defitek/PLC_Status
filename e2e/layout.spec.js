import { expect, test } from '@playwright/test';

async function login(page) {
  await page.addInitScript(() => sessionStorage.setItem(`daily-summary:1:${new Date().toISOString().slice(0, 10)}`, '1'));
  await page.goto('/login.html');
  await page.locator('input[name="username"]').fill('ui-admin');
  await page.locator('input[name="password"]').fill('ui-test-password');
  await page.locator('#login-submit').click();
  await page.waitForURL(url => !url.pathname.endsWith('/login.html'));
  await page.waitForFunction(() => document.querySelector('#project-dialog')?.open || document.querySelector('#content > :not(.loading)'));
  const projectDialog = page.locator('#project-dialog');
  if (await projectDialog.isVisible().catch(() => false)) await projectDialog.locator('.project-option').first().click();
  await expect(projectDialog).not.toBeVisible();
  await expect(page.locator('#content')).toBeVisible();
  await expect(page.locator('#content .loading')).toHaveCount(0);
  const dailySummary = page.locator('#daily-summary-dialog');
  if (await dailySummary.isVisible().catch(() => false)) await page.locator('#daily-summary-close').click();
}

async function setWorkDuration(row, hours) {
  const start = await row.locator('[data-plan-start]').inputValue();
  const pause = Number(await row.locator('[data-plan-break]').inputValue());
  const [h,m] = start.split(':').map(Number);
  const end = (h*60+m+Math.round(hours*60)+pause)%1440;
  await row.locator('[data-plan-end]').fill(`${String(Math.floor(end/60)).padStart(2,'0')}:${String(end%60).padStart(2,'0')}`);
}

async function openRecordHistory(page){
  await expect(page.locator('#modal')).toBeVisible();
  if(page.viewportSize().width>860)await page.locator('#audit-toggle').click();
  else await page.locator('button[data-record-tab="history"]').click();
}
async function openRecordComments(page){
  await expect(page.locator('#modal')).toBeVisible();
  if(page.viewportSize().width<=860)await page.locator('button[data-record-tab="comments"]').click();
}

async function openView(page, view) {
  await expect(page.locator('#content > :not(.loading)')).not.toHaveCount(0);
  await page.locator(`[data-view="${view}"]`).evaluate(button => button.click());
  await expect(page.locator(`[data-view="${view}"]`)).toHaveClass(/active/);
  const titles = { mine: 'Start', settings: 'Konfiguracja', status: 'Status', tasks: 'Praca · Zadania', operations: 'Priorytety i odprawy', announcements: 'Komunikacja', planner: 'Plan' };
  if (titles[view]) await expect(page.locator('#title')).toHaveText(titles[view]);
  await expect(page.locator('#content .loading')).toHaveCount(0);
  const dailySummary = page.locator('#daily-summary-dialog');
  if (await dailySummary.isVisible().catch(() => false)) await page.locator('#daily-summary-close').click();
}

async function selectStatusConfigScope(page, groupId, subgroupId = 0) {
  const mobile = page.locator('[data-sc-mobile-nav]');
  if (await mobile.isVisible() && await mobile.getAttribute('aria-expanded') !== 'true') await mobile.click();
  if (subgroupId) {
    const toggle = page.locator(`[data-sc-expand="${groupId}"]`);
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    await page.locator(`[data-sc-scope="${groupId}:${subgroupId}"]`).click();
  } else await page.locator(`.sc-group-name[data-sc-scope="${groupId}:0"]`).click();
}
async function openStatusBoardOptions(page) {
  const details = page.locator('.sc-board-tools > .sc-menu');
  if (await details.getAttribute('open') === null) await details.locator(':scope > summary').click();
}

async function expectViewportContained(page) {
  const overflow = await page.evaluate(() => ({
    body: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dialogs: [...document.querySelectorAll('dialog[open]')].map(dialog => {
      const box = dialog.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: innerWidth, height: innerHeight };
    })
  }));
  expect(overflow.body).toBeLessThanOrEqual(2);
  for (const dialog of overflow.dialogs) {
    expect(dialog.left).toBeGreaterThanOrEqual(-1);
    expect(dialog.right).toBeLessThanOrEqual(dialog.width + 1);
    expect(dialog.top).toBeGreaterThanOrEqual(-1);
    expect(dialog.bottom).toBeLessThanOrEqual(dialog.height + 1);
  }
}

async function createRelatedData(page, suffix) {
  return page.evaluate(async testSuffix => {
    const request = async (path, options = {}) => {
      const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${path}`);
      return body;
    };
    const controller = (await request('/api/controllers'))[0];
    const base = { hierarchy_target: `controller:${controller.code}`, status: 'To do', priority: 'Medium' };
    const source = await request('/api/tasks', { method: 'POST', body: JSON.stringify({ ...base, title: `Źródło nawigacji ${testSuffix}` }) });
    const dependent = await request('/api/tasks', { method: 'POST', body: JSON.stringify({ ...base, title: `Zadanie zależne ${testSuffix}`, dependency_refs: [{ entity_type: 'task', entity_id: source.id }] }) });
    const date = new Date().toISOString().slice(0, 10);
    const meeting = await request('/api/project-meetings', { method: 'POST', body: JSON.stringify({
      title: `Test układu odprawy ${testSuffix}`, period_from: date, period_to: date, status: 'open', scope: 'all',
      items: [{ entity_type: 'task', entity_id: dependent.id, objective: 'Kontynuacja', meeting_priority: '2', item_status: 'open' }]
    }) });
    return { source, dependent, meeting };
  }, suffix);
}

test.beforeEach(async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await login(page);
  // Every scenario starts without project locks left by an earlier viewport/scenario.
  await page.evaluate(async () => {
    const request=async(path,body,method='POST')=>{
      const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
      if(!response.ok)throw new Error((await response.json()).error);return response.json();
    };
    const me=await request('/api/me',null,'GET');
    for(const project of me.projects){await request('/api/select-project',{project_id:project.id});await request('/api/planner/checkin',{force:1});}
    await request('/api/select-project',{project_id:me.current_project.id});
  });
  page.__pageErrors = pageErrors;
});

test.afterEach(async ({ page }) => {
  expect(page.__pageErrors || []).toEqual([]);
});

for (const [view, button, endpoint] of [['tasks', '+ Nowe zadanie', '/api/tasks'], ['points', '+ Nowy punkt', '/api/open-points']]) {
  test(`przegląd: ${view} zapisuje nowy rekord tylko raz mimo ponowienia formularza`, async ({ page }) => {
    await openView(page, 'tasks');
    if (view === 'points') await page.locator('[data-workspace-tab]').filter({ hasText: /^Otwarte punkty/ }).click();
    await page.getByRole('button', { name: button, exact: true }).click();
    const title = `Zapis pojedynczy ${view} ${Date.now()}`;
    await page.locator('#fields [name="title"]').fill(title);
    await page.locator('#fields [name="status"]').selectOption(view === 'tasks' ? 'To do' : 'Open');
    let release, posts = 0;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(`**${endpoint}`, async route => {
      if (route.request().method() === 'POST') { posts++; await gate; }
      await route.continue();
    });
    try {
      await page.locator('#record-save').click();
      await expect.poll(() => posts).toBe(1);
      await expect(page.locator('#record-save')).toBeDisabled();
      await page.locator('#form').evaluate(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    } finally { release(); }
    await expect(page.locator('#modal')).not.toBeVisible();
    expect(posts).toBe(1);
    const count = await page.evaluate(async ({ endpoint, title }) => (await (await fetch(endpoint)).json()).filter(item => item.title === title).length, { endpoint, title });
    expect(count).toBe(1);
  });
}

test('przegląd: pierwsze podzadanie i polskie nazwy są dostępne w zadaniach', async ({ page }) => {
  const task = await page.evaluate(async () => {
    const controller = (await (await fetch('/api/controllers')).json())[0];
    const response = await fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ controller: controller.code, title: `Pierwsze podzadanie ${Date.now()}`, status: 'In progress', priority: 'High' }) });
    if (!response.ok) throw new Error((await response.json()).error);
    return response.json();
  });
  await openView(page, 'tasks');
  await page.locator('#task-board-mode').click();
  await page.locator('#task-search').fill('W trakcie');
  const card = page.locator(`.task-card[data-task-id="${task.id}"]`);
  await expect(card).toBeVisible();
  await page.locator('#task-search').fill('Wysoki');
  await expect(card).toBeVisible();
  await card.locator('[data-checklist-task]').click();
  await page.locator('#popup-add-check').click();
  await page.locator('#popup-checklist [data-check-text]').fill('Pierwsze sprawdzenie');
  await page.locator('#task-checklist-save').click();
  await expect(page.locator('#task-checklist-dialog')).not.toBeVisible();
  await page.locator('#task-list-mode').click();
  await page.locator('#task-group').selectOption('status');
  await expect(page.locator('[data-task-group="In progress"] .group-toggle > b').first()).toHaveText('W trakcie');
  await expectViewportContained(page);
});

test('przegląd: opóźniony zapis zadania nie zamyka kolejnego otwartego rekordu', async ({ page }) => {
  const records = await createRelatedData(page, `save-context-${Date.now()}`);
  await openView(page, 'tasks');
  await page.locator('#task-board-mode').click();
  await page.locator(`.task-card[data-task-id="${records.source.id}"]`).click();
  await page.locator('#edit-record').click();
  await page.locator('#fields [name="title"]').fill('Opóźniony zapis źródła');
  let release, started = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/tasks/${records.source.id}`, async route => {
    if (route.request().method() === 'PATCH') { started = true; await gate; }
    await route.continue();
  });
  try {
    await page.locator('#record-save').click();
    await expect.poll(() => started).toBe(true);
    await page.locator('#close').click();
    await page.locator(`.task-card[data-task-id="${records.dependent.id}"]`).click();
  } finally { release(); }
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(records.dependent.title);
  await expect.poll(async () => {
    const response = await page.request.get('/api/tasks');
    return (await response.json()).find(item => item.id === records.source.id)?.title;
  }).toBe('Opóźniony zapis źródła');
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(records.dependent.title);
});

test('przegląd: Moja praca zachowuje kolejność i wygląd Plannera oraz pokazuje nieobecności', async ({ page }) => {
  const fixture = await page.evaluate(async () => {
    const request = async (path, body, method = 'POST') => {
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      if (!response.ok) throw new Error((await response.json()).error);
      return response.json();
    };
    const me = await request('/api/me', null, 'GET');
    await request(`/api/users/${me.id}/planner`, { planner_enabled: 1 }, 'PUT');
    const date = new Date().toISOString().slice(0, 10), next = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const config = await request('/api/config', null, 'GET');
    const vehicle = config.planner_vehicles.find(item => item.code === 'T8') || await request('/api/planner/vehicles', { code: 'T8', registration_number: 'UI8', active: 1 });
    await request('/api/planner/day', { user_id: me.id, plan_date: date, day_comment: 'Komentarz planu osobistego', entries: [
      { activity_type: 'work', allow_without_area: 1, work_mode: 'offline', shift: 'Noc', allocated_hours: 8, activity_order: 0 },
      { activity_type: 'transport', transport_mode: 'transport_only', vehicle_id: vehicle.id, duration_hours: 1, activity_order: 1 }
    ] }, 'PUT');
    await request('/api/planner/day', { user_id: me.id, plan_date: next, absence_type: 'vacation', entries: [] }, 'PUT');
    return { me, date, next };
  });
  await openView(page, 'mine');
  const personal = page.locator(`[data-personal-plan-date="${fixture.date}"]`);
  await expect(personal.locator('.combined-plan-segment.transport')).toHaveText('T8');
  await expect(personal.locator('.combined-plan-segment.project')).toHaveClass(/offline-work.*night-shift/);
  await expect(personal.locator('.personal-plan-note')).toHaveAttribute('title', /Komentarz planu osobistego/);
  await expect(page.locator(`[data-personal-plan-date="${fixture.next}"] .personal-absence`)).toHaveText('URLOP');
  const personalSegments = await personal.locator('.combined-plan-segment').allTextContents();
  for (const theme of ['industrial-pro', 'modern-light', 'dark-professional', 'siemens-inspired', 'rockwell-inspired', 'green-automation', 'amber-industrial', 'tech-purple', 'steel-blue', 'minimal-pro']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect.poll(() => personal.locator('.combined-plan-segment.project').evaluate(label => label.getBoundingClientRect().width)).toBeGreaterThan(15);
    const appearance = await personal.locator('.combined-plan-segment.project').evaluate(label => ({ image: getComputedStyle(label).backgroundImage, align: getComputedStyle(label).textAlign }));
    expect(appearance.image).not.toBe('none');
    expect(appearance.align).toBe('center');
    await expectViewportContained(page);
  }
  await openView(page, 'planner');
  const cell = page.locator(`.planner-cell[data-user-id="${fixture.me.id}"][data-date="${fixture.date}"]`);
  await expect(cell).toBeVisible();
  expect(await cell.locator('.combined-plan-segment').allTextContents()).toEqual(personalSegments);
  await page.request.put(`/api/users/${fixture.me.id}/planner`, { data: { planner_enabled: Number(fixture.me.current_project.planner_enabled) || 0 } });
});

test('przegląd: główne moduły i zakładki mieszczą się w oknie', async ({ page }) => {
  for (const view of ['mine', 'status', 'tasks', 'planner', 'operations', 'announcements', 'settings']) {
    await openView(page, view);
    await expect(page.locator('#content')).not.toBeEmpty();
    await expectViewportContained(page);
    const tabs = await page.locator('#content > .workspace-tabs [data-workspace-tab]').allTextContents();
    for (let index = 0; index < tabs.length; index++) {
      await page.locator('#content > .workspace-tabs [data-workspace-tab]').nth(index).click();
      await expect(page.locator('#content .loading')).toHaveCount(0, { timeout: 20_000 });
      await expectViewportContained(page);
    }
  }
});

test('przegląd: kamień milowy otwiera się klawiaturą, a zamknięta zależność zachowuje okno źródłowe', async ({ page }) => {
  const records = await page.evaluate(async () => {
    const request = async (path, body, method = 'POST') => {
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      if (!response.ok) throw new Error((await response.json()).error);
      return response.json();
    };
    const controller = (await request('/api/controllers', null, 'GET'))[0];
    const goal = await request('/api/goals', { controller: controller.code, title: `Milestone keyboard ${Date.now()}` });
    const point = await request('/api/open-points', { controller: controller.code, title: `Closed external review ${Date.now()}` });
    const dependency = await request('/api/external-dependencies', { entity_type: 'point', entity_id: point.id, party: 'Design', contact_person: 'Contact' });
    await request(`/api/open-points/${point.id}`, { ...point, status: 'Closed' }, 'PATCH');
    return { goal, point, dependency };
  });
  await openView(page, 'tasks');
  await page.locator('[data-workspace-tab]').filter({ hasText: /^Kamienie milowe/ }).click();
  await page.locator(`.edit-goal[data-id="${records.goal.id}"]`).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(records.goal.title);
  await page.locator('#close').click();
  await page.locator('[data-workspace-tab]').filter({ hasText: /^Zależności zewnętrzne/ }).click();
  await page.locator(`[data-external-details="${records.dependency.id}"]`).click();
  await expect(page.locator('#external-update-add')).toHaveCount(0);
  await expect(page.locator('#external-detail-edit')).toHaveCount(0);
  await page.locator('#insight-content [data-operation-jump]').click();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(records.point.title);
  await expectViewportContained(page);
  await page.locator('#close').click();
  await expect(page.locator('#insight-dialog')).toBeVisible();
  await expect(page.locator('#point-content')).toBeVisible();
});

test('przegląd: opóźniona oś czasu nie nadpisuje kolejnego rekordu', async ({ page }) => {
  const records = await createRelatedData(page, `timeline-context-${Date.now()}`);
  await openView(page, 'tasks');
  await page.locator('#task-board-mode').click();
  await page.locator(`.task-card[data-task-id="${records.source.id}"]`).click();
  let release, started = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/timeline/task/${records.source.id}`, async route => {
    started = true; await gate;
    await route.fulfill({ json: [{ id: 'old-response', event_type: 'comment', title: 'Historia poprzedniego rekordu', description: 'Treść poprzedniego rekordu' }] });
  });
  const response = page.waitForResponse(response => response.url().endsWith(`/api/timeline/task/${records.source.id}`));
  try {
    await openRecordHistory(page);
    await expect.poll(() => started).toBe(true);
    await page.locator('#close').click();
    await page.locator(`.task-card[data-task-id="${records.dependent.id}"]`).click();
    await openRecordComments(page);await page.locator('#comment-content').fill('Niezapisany komentarz do kolejnego rekordu');
  } finally { release(); }
  await response;
  await openRecordHistory(page);
  await expect(page.locator('#audit-section')).toBeVisible();
  await expect(page.locator('#audit-list')).not.toContainText('Historia poprzedniego rekordu');
  await expect(page.locator('#comment-content')).toHaveValue('Niezapisany komentarz do kolejnego rekordu');
});

test('konfigurator pokazuje kalendarz świąt z natychmiastową podpowiedzią i uporządkowaną listę aut', async ({ page }) => {
  await page.evaluate(async()=>{
    const response=await fetch('/api/planner/holidays',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({holiday_date:'2034-12-25',name:'Święto testowe kalendarza'})});
    if(!response.ok)throw new Error((await response.json()).error);
  });
  await page.reload();await openView(page,'settings');
  await page.locator('[data-config-panel="planner_global"]').click();
  await expect(page.locator('.holiday-calendar')).not.toHaveAttribute('open','');
  const holidayRow=page.locator('.holiday-compact-row',{hasText:'Święto testowe kalendarza'});
  await expect(holidayRow.locator('.edit-planner-holiday')).toBeVisible();
  await expect(holidayRow.locator('.delete-planner-holiday')).toBeVisible();
  expect(await holidayRow.evaluate(row=>row.getBoundingClientRect().height)).toBeLessThanOrEqual(32);
  await holidayRow.locator('.edit-planner-holiday').click();
  await expect(page.locator('#action-fields [name="name"]')).toHaveValue('Święto testowe kalendarza');
  await page.locator('#action-cancel').click();
  await page.locator('.holiday-calendar>summary').click();
  await page.locator('.holiday-calendar input[type="month"]').fill('2034-12');
  const holiday=page.locator('[data-holiday-date="2034-12-25"]');
  await expect(holiday).toHaveClass(/is-holiday/);
  await holiday.focus();
  await expect(page.locator('.holiday-calendar-tooltip')).toBeVisible();
  await expect(page.locator('.holiday-calendar-tooltip')).toContainText('Święto testowe kalendarza');
  await holiday.click();
  await expect(page.locator('.holiday-calendar-selection')).toContainText('Święto testowe kalendarza');
  await expect(page.locator('[data-holiday-edit]')).toBeVisible();
  await expect(page.locator('[data-holiday-delete]')).toBeVisible();
  await page.locator('[data-holiday-date="2034-12-26"]').focus();
  await expect(page.locator('.holiday-calendar-tooltip')).toBeHidden();
  await page.locator('[data-holiday-shift="1"]').click();
  await expect(page.locator('.holiday-calendar input[type="month"]')).toHaveValue('2035-01');
  await expectViewportContained(page);
  await page.locator('#config-full-close').click();
  await page.locator('[data-config-panel="planner"]').click();
  await expect(page.locator('.vehicle-config-toolbar #new-planner-vehicle')).toBeVisible();
  await expect(page.locator('.vehicle-config-columns')).toContainText('Rejestracja');
  expect(await page.locator('#config-full-dialog').evaluate(dialog=>dialog.getBoundingClientRect().width)).toBeLessThanOrEqual(480);
  await expectViewportContained(page);
});

test('Planner zaznacza komórki Ctrl i Shift oraz porównuje i przywraca snapshoty', async ({ page }) => {
  test.setTimeout(90_000);
  const workers=await page.evaluate(async()=>{
    const result=[];for(let index=0;index<2;index++){const response=await fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:`snapshot-ui-${Date.now()}-${index}`,display_name:`Snapshot Worker ${index}`,password:'test-password',project_role:'user',planner_enabled:1,project_active:1})});if(!response.ok)throw new Error((await response.json()).error);result.push(await response.json());}return result;
  });
  await openView(page,'planner');
  const dates=await page.locator(`.planner-cell[data-user-id="${workers[0].id}"]`).evaluateAll(cells=>cells.slice(0,6).map(cell=>cell.dataset.date));
  await page.evaluate(async({workers,dates})=>{for(const worker of workers)for(const date of dates.slice(0,3)){const response=await fetch('/api/planner/day',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_id:worker.id,plan_date:date,entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Przed snapshotem'}]})});if(!response.ok)throw new Error((await response.json()).error);}}, {workers,dates});
  await openView(page,'planner');
  const cell=(index,date)=>page.locator(`.planner-cell[data-user-id="${workers[index].id}"][data-date="${date}"]`);
  const clickTile=async(index,date,modifiers={})=>{await cell(index,date).locator('.plan-chip,.absence-chip').dispatchEvent('pointerdown',{button:0,buttons:1,...modifiers});await page.locator('body').dispatchEvent('pointerup',{button:0});};
  const expectSnapshotLayout = async () => {
    const dialog = page.locator('#planner-snapshots-dialog');
    await expect(dialog.locator('[data-snap-tab][aria-pressed="true"]')).toHaveCount(1);
    const layout = await dialog.evaluate(element => ({
      width: element.getBoundingClientRect().width,
      overflow: element.scrollWidth - element.clientWidth,
      tabs: [...element.querySelectorAll('[data-snap-tab]')].map(button => {
        const range = document.createRange(); range.selectNodeContents(button);
        const text = range.getBoundingClientRect(); const box = button.getBoundingClientRect();
        return { left: text.left - box.left, right: box.right - text.right, top: text.top - box.top, bottom: box.bottom - text.bottom };
      })
    }));
    expect(layout.width).toBeLessThanOrEqual(600);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    for (const tab of layout.tabs) { expect(Math.min(tab.left,tab.right,tab.top,tab.bottom)).toBeGreaterThanOrEqual(2); expect(Math.abs(tab.left-tab.right)).toBeLessThanOrEqual(2); }
    await expectViewportContained(page);
  };
  await clickTile(0,dates[0]);await clickTile(1,dates[2],{ctrlKey:true});
  await expect(page.locator('.plan-chip.entry-selected')).toHaveCount(0);await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(2);
  await clickTile(0,dates[0]);await clickTile(1,dates[2],{shiftKey:true});
  await expect(page.locator('.plan-chip.entry-selected')).toHaveCount(0);
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(6);
  await cell(0,dates[3]).dispatchEvent('pointerdown',{button:0,buttons:1});await page.locator('body').dispatchEvent('pointerup',{button:0});
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(1);await expect(page.locator('.plan-chip.entry-selected')).toHaveCount(0);
  await page.evaluate(async({userId,date})=>{const response=await fetch('/api/planner/day',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_id:userId,plan_date:date,entries:[],absence_type:'vacation'})});if(!response.ok)throw new Error((await response.json()).error);},{userId:workers[0].id,date:dates[3]});
  await openView(page,'planner');
  await clickTile(0,dates[0]);await clickTile(0,dates[3],{shiftKey:true});
  await expect(page.locator('.plan-chip.entry-selected,.absence-chip.entry-selected')).toHaveCount(0);
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(4);
  await page.locator('#planner-tools-toggle').click();
  await expect(page.locator('#planner-selection-count')).toHaveText('4');
  await expect(page.locator('#planner-entry-selection-count')).toHaveText('0');
  await expect(page.locator('.absence-chip.entry-selected')).toHaveCount(0);
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(4);
  await clickTile(0,dates[3],{ctrlKey:true});await expect(page.locator('.absence-chip.entry-selected')).toHaveCount(0);await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(3);
  await cell(1,dates[3]).dispatchEvent('pointerdown',{button:0,buttons:1});await page.locator('body').dispatchEvent('pointerup',{button:0});
  await page.locator('#planner-snapshots').click();
  await expect(page.locator('[data-snap-create]')).toBeVisible();await expect(page.locator('[data-snap-scope]')).toHaveCount(0);
  await expectSnapshotLayout();
  await page.locator('[data-snap-create]').click();
  const name=`Snapshot UI ${Date.now()} · Plan uruchomienia linii montażowej i transportu`;
  await page.locator('#action-fields [name="year"]').fill(dates[0].slice(0,4));
  await page.locator('#action-fields [name="quarter"]').fill(String(Math.floor((Number(dates[0].slice(5,7))-1)/3)+1));
  await page.locator('#action-fields [name="name"]').fill(name);await page.locator('#action-submit').click();
  const row=page.locator('.snapshot-list article',{hasText:name});await expect(row).toBeVisible();
  await expectSnapshotLayout();
  await page.locator('#planner-snapshots-dialog').screenshot({path:test.info().outputPath('snapshots-manage.png')});
  await expect(page.locator('#toast')).toHaveCount(1);
  const id=await row.locator('[data-snap-delete]').getAttribute('data-snap-delete');
  await page.locator('[data-snap-close]').click();
  await page.evaluate(async({worker,date})=>{const response=await fetch('/api/planner/day',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_id:worker.id,plan_date:date,entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Po snapshocie'}]})});if(!response.ok)throw new Error((await response.json()).error);},{worker:workers[0],date:dates[0]});
  await page.locator('#planner-snapshots').click();await page.locator('[data-snap-tab="compare"]').click();
  await page.locator('[data-snap-id]').selectOption(id);await expectSnapshotLayout();await page.locator('[data-snap-run]').click();
  await expect(page.locator('.snapshot-comparison')).toContainText(name);
  await expect(cell(0,dates[0])).toHaveClass(/raw-changed/);
  await expect(cell(0,dates[0])).toHaveAttribute('title',/Przed snapshotem[\s\S]*Po snapshocie/);
  await cell(0,dates[0]).locator('.planner-raw-change-mark').click();
  await expect(page.locator('.planner-change-comparison')).toContainText('Przed snapshotem');
  await expect(page.locator('.planner-change-comparison')).toContainText('Po snapshocie');
  await page.locator('#action-submit').click();
  await page.locator('#snapshot-diff-summary').click();await expect(page.locator('.planner-grouped-changes')).toContainText('Snapshot Worker 0');await page.locator('#action-submit').click();
  await page.locator('#planner-snapshots').click();await page.locator('[data-snap-tab="restore"]').click();
  await page.locator('[data-snap-id]').selectOption(id);await page.locator('[data-snap-scope]').selectOption('range');
  await page.locator('[data-snap-from]').fill(dates[0]);await page.locator('[data-snap-to]').fill(dates[0]);
  await expectSnapshotLayout();
  await page.locator('#planner-snapshots-dialog').screenshot({path:test.info().outputPath('snapshots-restore.png')});
  await page.locator('[data-snap-run]').click();await page.locator('#action-submit').click();
  await expect(cell(0,dates[0])).not.toHaveClass(/raw-changed/);
  await page.locator('#snapshot-diff-close').click();
  await page.locator('#planner-snapshots').click();await page.locator('.snapshot-list article',{hasText:name}).locator('[data-snap-delete]').click();await page.locator('#action-submit').click();
  await expect(page.locator('.snapshot-list article',{hasText:name})).toHaveCount(0);await expectViewportContained(page);
  await page.locator('[data-snap-close]').click();
  await clickTile(0,dates[2]);await clickTile(0,dates[3],{ctrlKey:true});await page.keyboard.press('Control+C');
  await cell(1,dates[4]).dispatchEvent('pointerdown',{button:0,buttons:1});await page.locator('body').dispatchEvent('pointerup',{button:0});
  await page.keyboard.press('Control+V');
  await expect(cell(1,dates[4]).locator('.plan-chip')).toHaveCount(1);await expect(cell(1,dates[5]).locator('.absence-chip.vacation')).toHaveCount(1);
  await clickTile(0,dates[0]);await clickTile(0,dates[3],{shiftKey:true});
  await page.keyboard.press('Delete');await page.locator('#action-submit').click();
  await expect(cell(0,dates[0]).locator('.plan-chip')).toHaveCount(0);await expect(cell(0,dates[3]).locator('.absence-chip')).toHaveCount(0);
  await expect(cell(1,dates[0]).locator('.plan-chip')).toHaveCount(1);
});

test('Planner wkleja prostokąt i wybiórcze komórki od jednej komórki początkowej', async ({ page }) => {
  test.setTimeout(120_000);
  const workers = await page.evaluate(async () => {
    const result = [];
    for (let index = 0; index < 3; index++) {
      const response = await fetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: `clipboard-${Date.now()}-${index}`, display_name: `Clipboard ${Date.now()} ${index}`, password: 'test-password', project_role: 'user', planner_enabled: 1, project_active: 1 }) });
      if (!response.ok) throw new Error((await response.json()).error); result.push(await response.json());
    }
    return result;
  });
  try {
  await openView(page, 'planner');
  const dates = await page.locator(`.planner-cell[data-user-id="${workers[0].id}"]`).evaluateAll(cells => cells.map(cell => cell.dataset.date));
  await page.evaluate(async ({workers, dates}) => {
    const work = note => ({ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień', allocated_hours: 6.5, note });
    const seeds = [[0,0,{entries:[work('Źródło A'),{activity_type:'transport',duration_hours:1.5,note:'Pojedynczy transport'}]}],[0,1,{entries:[work('Źródło B')]}],[0,2,{absence_type:'vacation'}],[1,0,{absence_type:'time_off'}],[1,1,{entries:[work('Źródło C')]}],[1,9,{entries:[work('Nie zmieniaj luki 1')]}],[2,8,{entries:[work('Nie zmieniaj luki 2')]}],[2,10,{entries:[work('Nie zmieniaj luki 3')]}],[1,12,{entries:[work('Zachowaj pracę')]}]];
    for (const [worker,day,values] of seeds) {
      const response = await fetch('/api/planner/day', { method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({user_id:workers[worker].id,plan_date:dates[day],entries:[],...values}) });
      if (!response.ok) throw new Error((await response.json()).error);
    }
  }, {workers,dates});
  await openView(page, 'planner');
  const cell = (worker,day) => page.locator(`.planner-cell[data-user-id="${workers[worker].id}"][data-date="${dates[day]}"]`);
  const select = async (target, modifiers = {}) => { await target.dispatchEvent('pointerdown',{button:0,buttons:1,...modifiers});await page.locator('body').dispatchEvent('pointerup',{button:0}); };
  await select(cell(0,0).locator('.plan-chip'));await select(cell(1,1).locator('.plan-chip'),{shiftKey:true});
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(4);
  await expect(page.locator('.plan-chip.entry-selected,.absence-chip.entry-selected')).toHaveCount(0);
  await cell(0,0).locator('.plan-chip').dispatchEvent('contextmenu');
  await expect(page.locator('#context-menu')).toContainText('4 dni');
  await page.locator('#context-menu [data-action="copy-selection"]').click();
  await select(cell(1,5));await page.keyboard.press('Control+V');
  await expect(cell(1,5).locator('.plan-chip')).toHaveAttribute('title',/Źródło A/);
  await expect(cell(1,6).locator('.plan-chip')).toHaveAttribute('title',/Źródło B/);
  await expect(cell(2,5).locator('.absence-chip.time_off')).toHaveCount(1);
  await expect(cell(2,6).locator('.plan-chip')).toHaveAttribute('title',/Źródło C/);
  await page.locator('#planner-undo').click();
  await expect(cell(1,5).locator('.plan-chip')).toHaveCount(0);await expect(cell(2,5).locator('.absence-chip')).toHaveCount(0);
  await page.locator('#planner-redo').click();await expect(cell(2,5).locator('.absence-chip.time_off')).toHaveCount(1);
  await select(cell(0,0));await select(cell(0,2).locator('.absence-chip'),{ctrlKey:true});await select(cell(1,1).locator('.plan-chip'),{ctrlKey:true});
  await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(3);
  await page.keyboard.press('Control+C');await select(cell(1,8));await page.keyboard.press('Control+V');
  await expect(cell(1,8).locator('.plan-chip')).toHaveAttribute('title',/Źródło A/);
  await expect(cell(1,10).locator('.absence-chip.vacation')).toHaveCount(1);
  await expect(cell(2,9).locator('.plan-chip')).toHaveAttribute('title',/Źródło C/);
  await expect(cell(1,9).locator('.plan-chip')).toHaveAttribute('title',/Nie zmieniaj luki 1/);
  await expect(cell(2,8).locator('.plan-chip')).toHaveAttribute('title',/Nie zmieniaj luki 2/);
  await expect(cell(2,10).locator('.plan-chip')).toHaveAttribute('title',/Nie zmieniaj luki 3/);
  await select(cell(0,0));await select(cell(1,1),{shiftKey:true});await page.keyboard.press('Control+C');
  await select(cell(1,dates.length-1));await page.keyboard.press('Control+V');
  await expect(page.locator('#toast')).toContainText('nie mieści się');
  await expect(cell(1,dates.length-1).locator('.plan-chip')).toHaveCount(0);
  await page.locator('#planner-show-areas').click();
  await select(cell(0,0).locator('.plan-chip.transport-only'));await page.keyboard.press('Control+C');
  await select(cell(1,12));await page.keyboard.press('Control+V');
  await expect(cell(1,12).locator('.plan-chip.transport-only')).toHaveAttribute('title',/1 h 30 min/);
  await expect(cell(1,12).locator('.plan-chip.project-work')).toHaveCount(1);
  await expect(cell(1,12).locator('.planner-cell-note')).toHaveAttribute('title',/Pojedynczy transport/);
  await expect(cell(1,12).locator('.planner-cell-note')).toHaveAttribute('title',/Zachowaj pracę/);
  await select(cell(0,2).locator('.absence-chip'));await page.keyboard.press('Control+C');
  await select(cell(1,12).locator('.plan-chip.project-work'));await page.keyboard.press('Control+V');
  await expect(cell(1,12).locator('.absence-chip.vacation')).toHaveCount(1);
  await expect(cell(1,12).locator('.plan-chip')).toHaveCount(0);
  await select(cell(0,3));await page.keyboard.press('Control+C');
  await select(cell(2,10));await page.keyboard.press('Control+V');
  await expect(cell(2,10).locator('.plan-chip')).toHaveCount(0);
  await expectViewportContained(page);
  } finally {
    for (const worker of workers) await page.request.delete(`/api/users/${worker.id}`);
  }
});

test('uproszczona nawigacja łączy pracę, plan i komunikację', async ({ page }) => {
  const navigation = page.locator('#nav button[data-view]');
  await expect(navigation).toHaveCount(7);
  await expect(navigation.locator(':scope > span:nth-child(2)')).toHaveText(['Start', 'Status', 'Praca', 'Plan', 'Priorytety i odprawy', 'Komunikacja', 'Konfiguracja']);
  await expect(navigation.locator(':scope > .nav-icon > svg')).toHaveCount(7);
  await expect(page.locator('#top-news')).toHaveCount(0);
  await expect(page.locator('#daily-summary-open')).toHaveCount(0);
  await expect(page.locator('#notifications-dialog')).toHaveCount(0);
  await expect(page.locator('#daily-summary-dialog')).not.toBeVisible();
  await expect(page.locator('.start-shortcuts')).toContainText('Do działania');

  await page.locator('#project-switch').click();
  await expect(page.locator('#project-dialog')).toBeVisible();
  const currentProjectOption = page.locator('#project-list .project-option.is-current');
  await expect(currentProjectOption).toHaveCount(1);
  await expect(currentProjectOption.locator('.project-emblem')).toBeVisible();
  await expect(currentProjectOption.locator('.project-option-kicker')).toContainText('Aktualny projekt');
  if ((page.viewportSize()?.width || 0) > 560) await expect(currentProjectOption.locator('.project-role')).toBeVisible();
  const projectVisual = await currentProjectOption.evaluate(element => ({
    backgroundImage: getComputedStyle(element).backgroundImage,
    emblemRadius: getComputedStyle(element.querySelector('.project-emblem')).borderRadius,
    accentWidth: Math.round(element.querySelector('.project-option-accent').getBoundingClientRect().width)
  }));
  expect(projectVisual.backgroundImage).toContain('gradient');
  expect(projectVisual.emblemRadius).toBe('50%');
  expect(projectVisual.accentWidth).toBe(4);
  await page.locator('#project-close').click();

  await openView(page, 'tasks');
  await expect(page.locator('.workspace-tabs')).toContainText('Zależności zewnętrzne');
  await expect(page.locator('.workspace-tabs')).toContainText('Kamienie milowe');
  await expect(page.locator('#task-queue-mode')).toHaveCount(0);

  await page.locator('[data-view="planner"]').evaluate(button => button.click());
  await expect(page.locator('.workspace-tabs')).toContainText('Kalendarz');
  await page.getByRole('button', { name: 'Kalendarz' }).click();
  await expect(page.locator('#title')).toHaveText('Plan');

  await page.locator('[data-view="announcements"]').evaluate(button => button.click());
  await expect(page.locator('.workspace-tabs')).toContainText('Centrum wiadomości');
  await expect(page.locator('.message-center-section h2').first()).toHaveText('Do działania');
  await expect(page.getByRole('button', { name: 'Moje', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Zespół', exact: true })).toBeVisible();
  await expect(page.locator('#digest-enabled')).toBeVisible();
  await expect(page.locator('#daily-summary-dialog')).not.toBeVisible();

  await page.getByRole('button', { name: 'Historia zmian', exact: true }).click();
  await expect(page.locator('#history-summary-open')).toHaveText('Podsumuj zakres');
  await expectViewportContained(page);
});

test('konfigurator rozdziela zakres globalny i projektowy oraz zapisuje użytkowników zbiorczo', async ({ page }) => {
  const createdUser = await page.evaluate(async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const response = await fetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: `ui.batch.${suffix}`, display_name: `Użytkownik tabeli ${suffix}`, password: 'ui-batch-password', project_role: 'user', project_active: 1, planner_enabled: 1, assignable: 1 }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się utworzyć konta testowego');
    return response.json();
  });
  await page.reload();
  await expect(page.locator('#content')).toBeVisible();
  await openView(page, 'settings');
  await expect(page.locator('.settings-scope.global')).toBeVisible();
  await expect(page.locator('.settings-scope.project')).toBeVisible();
  await expect(page.locator('.settings-scope.global .config-scope-badge')).toHaveText('GLOBALNE');
  await expect(page.locator('.settings-scope.project .config-scope-badge')).toHaveText('PROJEKT');
  await page.locator('[data-config-panel="users"]').click();
  await expect(page.locator('#config-full-dialog')).toBeVisible();
  await expect(page.locator('#config-full-title .config-scope-badge')).toHaveText('PROJEKT');
  await expect(page.locator('.project-users-table thead')).toContainText('Listy wyboru');
  const row = page.locator(`.project-users-table tbody tr[data-project-user="${createdUser.id}"]`);
  const userId = createdUser.id;
  const checkbox = row.locator('[name="assignable"]');
  const role = row.locator('[name="project_role"]');
  const initialChecked = await checkbox.isChecked();
  const initialServerValue = await page.evaluate(async id => Number((await fetch('/api/users').then(response => response.json())).find(item => item.id === id).assignable), userId);
  expect(Boolean(initialServerValue)).toBe(initialChecked);
  await checkbox.evaluate(input => input.click());
  await role.selectOption('moderator');
  await expect(page.locator('#save-project-users')).toBeEnabled();
  const beforeSaveValue = await page.evaluate(async id => Number((await fetch('/api/users').then(response => response.json())).find(item => item.id === id).assignable), userId);
  expect(Boolean(beforeSaveValue)).toBe(initialChecked);
  await page.locator('#save-project-users').click();
  await expect.poll(() => page.evaluate(async id => Number((await fetch('/api/users').then(response => response.json())).find(item => item.id === id).assignable), userId)).toBe(initialChecked ? 0 : 1);
  await expect(page.locator(`.project-users-table tbody tr[data-project-user="${createdUser.id}"] [name="project_role"]`)).toHaveValue('moderator');
  await expect(page.locator('#save-project-users')).toBeDisabled();
  await expectViewportContained(page);
});

test('nagłówki, wyszukiwarka i karty Centrum wiadomości pozostają kompaktowe', async ({ page }) => {
  const searchAlignment = await page.evaluate(() => {
    const input = document.querySelector('#global-search').getBoundingClientRect();
    const icon = document.querySelector('.global-search-icon').getBoundingClientRect();
    const shortcut = document.querySelector('.global-search>kbd');
    const kbd = shortcut.getBoundingClientRect();
    return {
      iconOffset: Math.abs((input.top + input.height / 2) - (icon.top + icon.height / 2)),
      shortcutVisible: getComputedStyle(shortcut).display !== 'none',
      shortcutOffset: Math.abs((input.top + input.height / 2) - (kbd.top + kbd.height / 2)),
      headerHeight: document.querySelector('.pagehead').getBoundingClientRect().height
    };
  });
  expect(searchAlignment.iconOffset).toBeLessThanOrEqual(1.5);
  if (searchAlignment.shortcutVisible) expect(searchAlignment.shortcutOffset).toBeLessThanOrEqual(1.5);
  expect(searchAlignment.headerHeight).toBeLessThanOrEqual(46);

  await openView(page, 'announcements');
  const summaryCards = page.locator('.message-center-summary>article');
  await expect(summaryCards).toHaveCount(4);
  const positions = await summaryCards.evaluateAll(cards => cards.map(card => {
    const box = card.getBoundingClientRect(); return { top: box.top, height: box.height };
  }));
  if ((await page.viewportSize()).width >= 1100) {
    expect(Math.max(...positions.map(item => item.top)) - Math.min(...positions.map(item => item.top))).toBeLessThanOrEqual(2);
    expect(Math.max(...positions.map(item => item.height))).toBeLessThanOrEqual(62);
  }
  await expectViewportContained(page);
});

test('zakładki Priorytetów są spójne, a samotna akcja mieści się w belce zakładek', async ({ page }) => {
  await openView(page, 'tasks');
  await page.getByRole('button', { name: 'Kamienie milowe', exact: true }).click();
  await expect(page.locator('.workspace-tabs [data-module-primary-action]')).toHaveText('+ Nowy kamień milowy');
  await expect(page.locator('.module-action-bar')).toHaveCount(0);
  const workspaceStyle = await page.locator('.workspace-tabs button.active').evaluate(element => {
    const style = getComputedStyle(element); return { background: style.backgroundColor, color: style.color, height: element.getBoundingClientRect().height };
  });
  await openView(page, 'operations');
  const operationsStyle = await page.locator('.operations-tabs button.active').evaluate(element => {
    const style = getComputedStyle(element); return { background: style.backgroundColor, color: style.color, height: element.getBoundingClientRect().height };
  });
  expect(operationsStyle.background).toBe(workspaceStyle.background);
  expect(operationsStyle.color).toBe(workspaceStyle.color);
  expect(Math.abs(operationsStyle.height - workspaceStyle.height)).toBeLessThanOrEqual(2);
});

test('Planner zapisuje ręczną kolejność, ignoruje upuszczenie w to samo miejsce i ma kompaktowe formularze', async ({ page }) => {
  test.setTimeout(60_000);
  const setup=await page.evaluate(async () => {
    const request=async(path,body,method='POST')=>{const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
    const me=await request('/api/me',null,'GET');const other=me.projects.find(project=>project.id!==me.current_project.id);
    const worker=await request('/api/users',{username:`planner-order-${Date.now()}`,display_name:'Kolejność aktywności',password:'test-password',project_role:'user',planner_enabled:1,project_active:1});
    await request('/api/select-project',{project_id:other.id});
    await request(`/api/users/${worker.id}`,{project_active:1,project_role:'user',planner_enabled:1},'PATCH');
    await request('/api/select-project',{project_id:me.current_project.id});
    return {userId:worker.id,projectId:me.current_project.id,projectCode:me.current_project.planner_short_code,otherId:other.id,otherCode:other.planner_short_code};
  });
  await openView(page,'planner');
  const firstDay=page.locator(`.planner-cell[data-user-id="${setup.userId}"]`).first();
  const date=await firstDay.getAttribute('data-date');
  await page.evaluate(async ({setup,date})=>{
    const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',allocated_hours:4};
    for(const [path,body,method] of [
      ['/api/planner/day',{user_id:setup.userId,plan_date:date,entries:[{...work,activity_order:0},{activity_type:'transport',duration_hours:1,activity_order:2}]},'PUT'],
      ['/api/planner/cross-project-requests',{target_project_id:setup.otherId,items:[{user_id:setup.userId,plan_date:date,entries:[{...work,activity_order:1}],replace_all:1}]},'POST']
    ]){const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error((await response.json()).error);}
  },{setup,date});
  await openView(page,'planner');
  const segments=firstDay.locator('.combined-plan-segment');
  await expect(segments).toHaveText([setup.projectCode,setup.otherCode,'T']);
  await firstDay.dblclick();
  const rows=page.locator('#planner-entry-list .planner-entry-row');
  expect(await rows.evaluateAll(items=>items.map(row=>row.dataset.planActivity))).toEqual(['work','work','transport']);
  await rows.last().locator('[data-plan-move="-1"]').click();
  await rows.nth(1).locator('[data-plan-move="-1"]').click();
  await expect(rows.first()).toHaveAttribute('data-plan-activity','transport');
  await expect(rows.first().locator('[data-plan-move="-1"]')).toBeDisabled();
  if(page.viewportSize().width>=1024){
    const layout=await page.evaluate(()=>{
      const dialog=document.querySelector('#planner-dialog').getBoundingClientRect();
      const kinds=[...document.querySelectorAll('.planner-day-kind input,.planner-day-kind select')].map(input=>Math.round(input.getBoundingClientRect().bottom));
      const balances=[...document.querySelectorAll('.planner-adjustments input')].map(input=>Math.round(input.getBoundingClientRect().bottom));
      const area=document.querySelector('.planner-area-picker').getBoundingClientRect();
      const comment=document.querySelector('.work-entry [data-plan-note]').getBoundingClientRect();
      return {width:dialog.width,kinds,balances,area:area.width,comment:comment.width};
    });
    expect(layout.width).toBeLessThanOrEqual(1040);expect(new Set(layout.kinds).size).toBe(1);expect(new Set(layout.balances).size).toBe(1);
    expect(layout.area).toBeLessThanOrEqual(145);expect(layout.comment).toBeGreaterThanOrEqual(160);
  }
  await expectViewportContained(page);
  await page.locator('#planner-form footer .primary').click();
  await expect(page.locator('#planner-dialog')).not.toBeVisible();
  await expect(segments).toHaveText(['T',setup.projectCode,setup.otherCode]);
  await firstDay.dblclick();
  expect(await rows.evaluateAll(items=>items.map(row=>row.dataset.planActivity))).toEqual(['transport','work','work']);
  await page.locator('#planner-dialog-cancel').click();
  await page.locator('#planner-checkout').click();
  await expect(page.locator('#planner-checkout')).toHaveText('Wyewidencjonuj');
  const mutations=[];const track=request=>{if(request.url().includes('/api/planner')&&['POST','PUT','PATCH','DELETE'].includes(request.method()))mutations.push(request.url());};
  page.on('request',track);
  const undo=await page.locator('#planner-undo').textContent();
  await firstDay.evaluate((cell,{userId,date})=>{
    const chip=cell.querySelector('.plan-chip');
    for(const copy of [false,true])for(const kind of ['entry','day']){
      const transfer=new DataTransfer();transfer.setData(`text/planner-${kind}`,kind==='day'?JSON.stringify({userId,date}):chip.dataset.entryId);
      cell.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer,ctrlKey:copy}));
    }
  },{userId:setup.userId,date});
  await expect(page.locator('#planner-checkout')).toHaveText('Wyewidencjonuj');
  await expect(page.locator('#planner-undo')).toHaveText(undo);expect(mutations).toEqual([]);page.off('request',track);
  await page.locator('#planner-filters-toggle').click();
  const filters=await page.locator('.planner-filter-bar').evaluate(panel=>{
    const box=panel.getBoundingClientRect();const header=panel.querySelector('header').getBoundingClientRect();const clear=panel.querySelector('#planner-filter-clear').getBoundingClientRect();
    return {overflow:panel.scrollWidth-panel.clientWidth,clearInside:clear.left>=box.left&&clear.right<=box.right&&clear.top>=header.top&&clear.bottom<=header.bottom};
  });
  expect(filters.overflow).toBeLessThanOrEqual(1);expect(filters.clearInside).toBe(true);
  await openView(page,'settings');
  await expect(page.locator('.settings-scope.global [data-config-panel="planner"]')).toContainText('Auta transportowe');
  await page.locator('[data-config-panel="planner"]').click();
  await expect(page.locator('#config-full-title')).toContainText('Auta transportowe');
  await expect(page.locator('#config-full-title')).not.toContainText('Planner');
  expect(await page.locator('#config-full-dialog').evaluate(dialog=>dialog.getBoundingClientRect().width)).toBeLessThanOrEqual(580);
  await expectViewportContained(page);
});

test('Planner synchronizuje zakres z kalendarzem, kopiuje elastyczny dzień i potwierdza drugi transport', async ({ page }) => {
  test.setTimeout(90_000);
  const setup=await page.evaluate(async () => {
    const request=async(path,body,method='POST')=>{const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
    const me=await request('/api/me',null,'GET');
    const worker=await request('/api/users',{username:`planner-flex-${Date.now()}`,display_name:'Elastyczny dzień planu',password:'test-password',project_role:'user',planner_enabled:1,project_active:1});
    const shortCode=`F${Date.now().toString(36).slice(-5)}`.toUpperCase();
    const foreign=await request('/api/projects',{code:`FLEX${Date.now()}`,name:'Projekt elastyczny',planner_short_code:shortCode,active:1});
    await request('/api/select-project',{project_id:foreign.id});
    await request(`/api/users/${worker.id}`,{project_active:1,project_role:'user',planner_enabled:1},'PATCH');
    await request('/api/select-project',{project_id:me.current_project.id});
    const work={activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień'};
    await request('/api/planner/day',{user_id:worker.id,plan_date:'2033-01-03',entries:[{...work,allocated_hours:8}]},'PUT');
    await request('/api/planner/day',{user_id:worker.id,plan_date:'2033-01-04',entries:[{...work,allocated_hours:6.5},{activity_type:'transport',duration_hours:2,note:'Pierwszy transport'}]},'PUT');
    await request('/api/planner/cross-project-requests',{target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:'2033-01-04',entries:[{...work,allocated_hours:4}],replace_all:1}]});
    await request('/api/planner/day',{user_id:worker.id,plan_date:'2033-01-05',entries:[{...work,work_mode:'offline',allocated_hours:8},{activity_type:'transport',duration_hours:1}]},'PUT');
    await request('/api/planner/day',{user_id:worker.id,plan_date:'2033-01-06',entries:[{...work,allocated_hours:8},{activity_type:'transport',duration_hours:1}]},'PUT');
    return {userId:worker.id,foreignId:foreign.id,shortCode};
  });
  await openView(page,'planner');
  await page.locator('#planner-range-from').fill('2033-01-03');
  await page.locator('#planner-range-to').fill('2033-01-09');
  await page.locator('[data-plan-range-apply]').click();
  const cell=date=>page.locator(`.planner-cell[data-user-id="${setup.userId}"][data-date="${date}"]`);
  await expect(cell('2033-01-04')).toBeVisible();
  await expect(cell('2033-01-04').locator('.combined-plan-segment').last()).toHaveClass(/transport/);
  await expect(cell('2033-01-06').locator('.combined-plan-segment').first()).toHaveClass(/project/);
  await expect(page.locator('#planner-detail-toggle')).toHaveCount(0);
  await expect(page.locator('.planner-controls-manager #planner-show-hours')).toBeVisible();
  const rangeBoxes=()=>page.locator('.shared-plan-range').evaluate(element=>[...element.querySelectorAll('button,input')].map(control=>{const box=control.getBoundingClientRect();return [Math.round(box.x),Math.round(box.y),Math.round(box.width),Math.round(box.height)];}));
  const plannerBoxes=await rangeBoxes();
  await expect(page.locator('.workspace-tabs .shared-plan-range')).toHaveCount(1);
  await expect(page.getByRole('group',{name:'Wybór widoku modułu'})).toContainText('Planner');
  await page.locator('[data-workspace-tab="1"]').click();
  await expect(page.locator('#calendar-from')).toHaveValue('2033-01-03');
  await expect(page.locator('#calendar-to')).toHaveValue('2033-01-09');
  expect(await rangeBoxes()).toEqual(plannerBoxes);
  await page.locator('#calendar-to').fill('2033-01-10');
  await page.locator('[data-plan-range-apply]').click();
  await page.locator('[data-workspace-tab="0"]').click();
  await expect(page.locator('#planner-range-to')).toHaveValue('2033-01-10');
  await expect(page.locator(`.planner-cell[data-user-id="${setup.userId}"]`)).toHaveCount(8);
  await page.locator('#planner-filters-toggle').click();
  const picker=page.locator('[data-planner-filter="users"]');
  await picker.locator('summary').click();
  await picker.locator('[data-planner-filter-reset]').click();
  await expect(picker.locator('[data-planner-filter-option]:checked')).toHaveCount(0);
  await expect(picker).toHaveAttribute('open','');
  await picker.locator('[data-planner-filter-all]').click();
  expect(await picker.locator('[data-planner-filter-option]:checked').count()).toBe(await picker.locator('[data-planner-filter-option]').count());
  await picker.locator('[data-planner-filter-apply]').click();
  await cell('2033-01-04').click({position:{x:1,y:1}});
  await page.keyboard.press('Control+C');
  await cell('2033-01-07').click({position:{x:1,y:1}});
  await page.keyboard.press('Control+V');
  await expect(cell('2033-01-07')).toContainText(setup.shortCode);
  const dayState=date=>page.evaluate(async ({userId,date})=>{const data=await fetch(`/api/planner?from=${date}&to=${date}`).then(response=>response.json());return {entries:[...data.entries,...data.cross_project_entries].filter(row=>Number(row.user_id)===userId),time:data.time_details.details.find(row=>Number(row.user_id)===userId)};},{userId:setup.userId,date});
  const copied=await dayState('2033-01-07');
  expect(copied.time.actual_hours).toBe(10.5);expect(copied.time.travel_hours).toBe(2);
  expect(copied.entries.filter(entry=>entry.transport_mode!=='transport_only').map(entry=>entry.allocated_hours).sort()).toEqual([4,6.5]);
  await cell('2033-01-07').dblclick();
  await expect(page.locator('#planner-work-start,#planner-work-end')).toHaveCount(0);
  await page.locator('#planner-entry-add-transport').click();
  await page.locator('[data-plan-note]').last().fill('Drugi transport');
  await page.locator('#planner-form footer .primary').click();
  await expect(page.locator('#action-title')).toHaveText('Więcej niż jeden transport');
  await page.locator('#action-cancel').click();
  expect((await dayState('2033-01-07')).entries.filter(entry=>entry.transport_mode==='transport_only')).toHaveLength(1);
  await page.locator('#planner-form footer .primary').click();
  await page.locator('#action-submit').click();
  await expect(page.locator('#planner-dialog')).not.toBeVisible();
  expect((await dayState('2033-01-07')).entries.filter(entry=>entry.transport_mode==='transport_only')).toHaveLength(2);
  await cell('2033-01-07').dblclick();
  await setWorkDuration(page.locator('#planner-entry-list [data-plan-activity="work"]').first(), 3.25);
  await expectViewportContained(page);
  await page.locator('#planner-form footer .primary').click();
  await expect(page.locator('#planner-dialog')).not.toBeVisible();
  expect((await dayState('2033-01-07')).time.actual_hours).toBe(7.25);
});

test('Planner ma zwarte wiersze, osobne oznaczenia widoku i rozwijane filtry wielokrotne', async ({ page }) => {
  await page.evaluate(async () => {
    const users = await fetch('/api/users').then(response => response.json());
    const participant = users.find(user => user.system_role !== 'system_admin') || users[0];
    if (!participant) throw new Error('Brak użytkownika do testu Plannera');
    const response = await fetch(`/api/users/${participant.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_active: 1, planner_enabled: 1 }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się włączyć uczestnika Plannera');
  });
  await openView(page, 'planner');

  await expect(page.locator('#planner-history-toggle')).not.toBeChecked();
  await expect(page.locator('.planner-unified')).not.toContainText('Klik zaznacza');

  await expect(page.locator('.planner-filter-bar')).toHaveCount(0);
  await page.locator('#planner-filters-toggle').click();
  await expect(page.locator('.planner-filter-bar')).toBeVisible();
  await expect(page.locator('.planner-filter-picker')).toHaveCount(5);
  await expect(page.locator('.planner-filter-bar select[multiple]')).toHaveCount(0);
  const projectPicker = page.locator('.planner-filter-picker[data-planner-filter="projects"]');
  await projectPicker.locator('summary').click();
  await expect(projectPicker.locator('[data-planner-filter-option]').first()).toBeVisible();
  await expect(projectPicker.locator('[data-planner-filter-apply]')).toBeVisible();

  const userHeaders = page.locator('.planner-table tbody [data-planner-user-header]');
  const userCount = await userHeaders.count();
  expect(userCount).toBeGreaterThan(0);
  await expect(page.locator('.planner-person-heading')).toBeVisible();
  await expect(page.locator('.planner-person-heading')).toHaveText('Pracownik');
  await userHeaders.nth(0).click();
  await expect(page.locator('.planner-table tbody tr.visual-highlight')).toHaveCount(1);
  if (userCount > 1) {
    await userHeaders.nth(1).click({ modifiers: ['Control'] });
    await expect(page.locator('.planner-table tbody tr.visual-highlight')).toHaveCount(2);
  }
  await expect(page.locator('.planner-table tbody .multi-selected')).toHaveCount(0);

  const dayHeaders = page.locator('.planner-table thead tr:nth-child(3) [data-planner-date-header]');
  await dayHeaders.nth(0).evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await dayHeaders.nth(1).evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })));
  await expect(page.locator('.planner-table thead tr:nth-child(3) th.visual-highlight')).toHaveCount(2);

  const dimensions = await page.locator('.planner-table tbody tr:has([data-planner-user-header])').first().evaluate(row => {
    const person = row.querySelector('.person-col').getBoundingClientRect();
    const cell = row.querySelector('.planner-cell').getBoundingClientRect();
    return { row: row.getBoundingClientRect().height, person: person.width, cell: cell.width };
  });
  expect(dimensions.row).toBeLessThanOrEqual(27);
  expect(dimensions.person).toBeGreaterThanOrEqual(153);
  expect(dimensions.person).toBeLessThanOrEqual(155);
  expect(dimensions.cell).toBeLessThanOrEqual(90);

  if ((page.viewportSize()?.width || 0) > 700) {
    await page.locator('[data-plan-range-mode="week"]').click();
    await expect(page.locator('.planner-table tbody tr:has([data-planner-user-header])').first()).toBeVisible();
    const compactDimensions = await page.locator('.planner-table tbody tr:has([data-planner-user-header])').first().evaluate(row => ({
      person: row.querySelector('.person-col').getBoundingClientRect().width,
      cell: row.querySelector('.planner-cell').getBoundingClientRect().width
    }));
    expect(Math.abs(compactDimensions.person - dimensions.person)).toBeLessThanOrEqual(1);
    expect(compactDimensions.cell).toBeGreaterThan(dimensions.cell);
    await page.locator('#planner-range-to').fill(await page.locator('#planner-range-from').inputValue().then(value => new Date(Date.parse(value) + 13 * 86400000).toISOString().slice(0, 10)));
    await page.locator('[data-plan-range-apply]').click();
    await expect(page.locator('.planner-table tbody tr:has([data-planner-user-header])').first()).toBeVisible();
  }

  await expect(page.locator('#planner-show-hours')).toBeVisible();
  await expect(page.locator('#planner-show-areas')).toBeVisible();
  const detailOnlyHeight = await page.locator('.planner-table tbody tr:has([data-planner-user-header])').first().evaluate(row => Math.round(row.getBoundingClientRect().height));
  expect(detailOnlyHeight).toBeLessThanOrEqual(27);

  const totalLayout = await page.locator('.total-headcount-row td').evaluateAll(cells => ({
    displays: cells.map(cell => getComputedStyle(cell).display),
    tops: cells.map(cell => Math.round(cell.getBoundingClientRect().top))
  }));
  expect(totalLayout.displays.every(display => display === 'table-cell')).toBe(true);
  expect(new Set(totalLayout.tops).size).toBe(1);
  await expect(page.locator('.total-headcount-row td')).toHaveCount(await dayHeaders.count());

  const currentRow = page.locator('.planner-table tbody tr.planner-current-user');
  if (await currentRow.count()) {
    await expect(currentRow.locator('.person-col')).not.toContainText('· Ty');
    const currentStyle = await currentRow.locator('.person-col').evaluate(element => ({
      borderTop: getComputedStyle(element).borderTopWidth,
      marker: getComputedStyle(element.querySelector('b'), '::before').content
    }));
    expect(currentStyle.borderTop).not.toBe('2px');
    expect(currentStyle.marker).toBe('none');
  }

  await expect(page.locator('.requirement-values-key')).toHaveCount(0);
  await expect(page.locator('.planner-legend .night-shift-key')).toBeVisible();
  await expect(page.locator('.planner-legend')).not.toContainText('2/10');
  await expect(page.locator('.planner-legend')).not.toContainText('3/3');
  await expect(page.locator('.planner-legend')).not.toContainText('zadania/punkty/status/notatki');
  const legendOrder = await page.locator('.planner-legend').evaluate(legend => {
    const selectors = ['.mode-dot.online', '.offline-texture-key', '.night-shift-key', '.transport-color-key', '.vacation-color-key', '.time-off-color-key', '.project-color-key'];
    return selectors.map(selector => [...legend.children].findIndex(element => element.matches(selector)));
  });
  expect(legendOrder.every((position, index) => position >= 0 && (index === 0 || position > legendOrder[index - 1]))).toBe(true);
  const total = page.locator('.total-headcount-row td').first();
  await expect(total.locator('small')).not.toContainText(/ON|OFF/);
  await expect(page.locator('.total-headcount-row .planner-staffing-legend')).toContainText('ON online · OFF offline');
  const projectRow = page.locator('.requirement-project-row').first();
  if (await projectRow.count()) await expect(projectRow.locator('.person-col')).not.toContainText(/obsada razem/i);
  await page.locator('#planner-requirements-open').click();
  const requirementRows = page.locator('.requirement-edit-row');
  await expect(requirementRows).toHaveCount(1);
  await expect(requirementRows.first().locator('[data-requirement-toggle-inline="0"]')).toHaveAttribute('aria-label', /Rozwiń/);
  await requirementRows.first().locator('[data-requirement-toggle-inline="0"]').click();
  expect(await page.locator('.requirement-edit-row').count()).toBeGreaterThan(1);
  expect(await page.locator('.requirement-edit-row').first().evaluate(row => Math.round(row.getBoundingClientRect().height))).toBeLessThanOrEqual(34);
  const requirementInput = page.locator('.requirement-grid-input').first();
  await requirementInput.focus();
  const selectedRequirementCell = requirementInput.locator('xpath=..');
  await selectedRequirementCell.evaluate(cell => cell.classList.add('today', 'shortage'));
  const selectedRequirementStyle = await selectedRequirementCell.evaluate(cell => ({
    zIndex: getComputedStyle(cell).zIndex,
    shadow: getComputedStyle(cell).boxShadow
  }));
  expect(Number(selectedRequirementStyle.zIndex)).toBeGreaterThan(5);
  expect(selectedRequirementStyle.shadow).not.toBe('none');
  const requirementBefore = await requirementInput.inputValue();
  await requirementInput.fill(requirementBefore === '1/0' ? '2/0' : '1/0');
  await expect(page.locator('#planner-requirements-cancel-inline')).toBeEnabled();
  await page.locator('#planner-requirements-cancel-inline').click();
  await expect(page.locator('.requirement-grid-input').first()).toHaveValue(requirementBefore);
  await expect(page.locator('#planner-requirements-cancel-inline')).toBeDisabled();
  await page.locator('#planner-requirements-open').click();
  await expectViewportContained(page);
});

test('Planner udostępnia transport, wolne i urlop w narzędziach oraz menu kontekstowym', async ({ page }) => {
  const transportCode = await page.evaluate(async () => {
    const users = await fetch('/api/users').then(response => response.json());
    const participant = users.find(user => user.system_role !== 'system_admin') || users[0];
    if (!participant) throw new Error('Brak użytkownika do testu Plannera');
    const response = await fetch(`/api/users/${participant.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_active: 1, planner_enabled: 1 }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się włączyć uczestnika Plannera');
    const code = `T${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const vehicleResponse = await fetch('/api/planner/vehicles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, registration_number: `UI ${Date.now()}` }) });
    if (!vehicleResponse.ok) throw new Error((await vehicleResponse.json()).error || 'Nie udało się dodać auta Plannera');
    return code;
  });
  await openView(page, 'planner');
  const transportNote = `Transport testowy ${transportCode}`;
  const workNote = `Praca testowa ${transportCode}`;
  const genericNote = `Wsparcie poza kalkulacją ${transportCode}`;
  const historyButtonWidths = await page.locator('#planner-undo, #planner-redo').evaluateAll(buttons => buttons.map(button => Math.round(button.getBoundingClientRect().width)));
  await expect(page.locator('#planner-bulk-toolbar')).toBeHidden();
  await page.locator('#planner-tools-toggle').click();
  await expect(page.locator('#planner-bulk-toolbar')).toBeVisible();
  await expect(page.locator('#planner-bulk-transport')).toHaveText('+Transport');
  await expect(page.locator('#planner-bulk-remove')).toHaveCount(0);
  await expect(page.locator('#planner-bulk-time-off')).toHaveText('+ Wolne');
  await expect(page.locator('#planner-bulk-vacation')).toHaveText('+ Urlop');
  await expect(page.locator('#planner-bulk-approve')).toBeHidden();

  const cell = page.locator('.planner-cell[data-editable="1"]:not(.planned):not(.absent)').first();
  const userId = await cell.getAttribute('data-user-id');
  const date = await cell.getAttribute('data-date');
  await cell.dblclick();
  await expect(page.locator('#planner-dialog')).toBeVisible();
  await expect(page.locator('#planner-dialog-title')).toContainText(date.split('-').reverse().join('.'));
  await expect(page.locator('.planner-entry-head')).toContainText(/godz\./i);
  await expect(page.locator('.planner-entry-head')).toContainText(/min\./i);
  await expect(page.locator('.planner-entry-head')).toContainText('Manpower');
  await expect(page.locator('.planner-entry-head span').nth(4)).toHaveText('Manpower');
  await expect(page.locator('.planner-entry-head span').nth(5)).toHaveText('Od / godz.');
  await expect(page.locator('.planner-entry-head span').nth(6)).toHaveText('Do / min.');
  await page.locator('#planner-dialog-cancel').click();
  await cell.click();
  await page.keyboard.press('t');
  await expect(page.locator('#action-title')).toHaveText(/Transport/);
  await expect(page.locator('#action-fields [name="controller_group_id"]')).toHaveCount(0);
  await expect(page.locator('#action-fields [name="shift"]')).toHaveCount(0);
  const transportVehicleValue = await page.locator('#action-fields [name="vehicle_id"] option').evaluateAll((options, code) => options.find(option => option.textContent.trim().startsWith(`${code} ·`))?.value, transportCode);
  await page.locator('#action-fields [name="vehicle_id"]').selectOption(transportVehicleValue);
  await page.locator('#action-fields [name="duration_hours"]').fill('7');
  await page.locator('#action-fields [name="duration_minutes"]').fill('17');
  await page.locator('#action-fields [name="note"]').fill(transportNote);
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await page.locator('#planner-show-areas').click();
  const savedCell = page.locator(`.planner-cell[data-user-id="${userId}"][data-date="${date}"]`);
  const transportChip = savedCell.locator('.plan-chip.transport-only');
  await expect(transportChip).toContainText(transportCode);
  await expect(savedCell.locator('.planner-cell-note')).toHaveAttribute('title', new RegExp(transportNote));
  await expect(transportChip).not.toContainText('Transport');
  await expect(transportChip).not.toContainText('7 h 17 min');
  await expect(transportChip).toHaveAttribute('title', /7 h 17 min/);
  await expect(page.locator('#planner-bulk-approve')).toBeHidden();
  await expect(page.locator('#planner-undo')).toBeEnabled();
  await expect(page.locator('#planner-undo')).toContainText('Cofnij (1)');
  expect(await page.locator('#planner-undo, #planner-redo').evaluateAll(buttons => buttons.map(button => Math.round(button.getBoundingClientRect().width)))).toEqual(historyButtonWidths);
  await expect(page.locator('#planner-information')).not.toHaveText(/· 0$/);
  await expect(savedCell.locator('.planner-history-mark')).toHaveCount(0);
  await page.locator('#planner-history-toggle').check();
  await expect(savedCell.locator('.planner-history-mark')).toBeVisible();
  await page.locator('#planner-history-toggle').uncheck();
  await expect(savedCell.locator('.planner-history-mark')).toHaveCount(0);
  await page.locator('#planner-undo').click();
  await expect(savedCell.locator('.plan-chip.transport-only')).toHaveCount(0);
  await expect(page.locator('#planner-redo')).toBeEnabled();
  await expect(page.locator('#planner-redo')).toContainText('Ponów (1)');
  await page.locator('#planner-redo').click();
  await expect(savedCell.locator('.plan-chip.transport-only')).toContainText(transportCode);

  await savedCell.click();
  await page.keyboard.press('e');
  const transportRow = page.locator('#planner-entry-list .planner-entry-row.transport-entry').filter({ has: page.locator('[data-plan-vehicle] option:checked', { hasText: transportCode }) });
  await expect(transportRow.locator('.planner-area-picker')).toHaveCount(0);
  await expect(transportRow.locator('[data-plan-shift]')).toHaveCount(0);
  await expect(transportRow.locator('[data-plan-activity]')).toHaveCount(0);
  await expect(transportRow.locator('[data-plan-duration-hours]')).toHaveValue('7');
  await expect(transportRow.locator('[data-plan-duration-minutes]')).toHaveValue('17');
  await expect(transportRow.locator('[data-plan-vehicle]')).toHaveValue(/\d+/);
  expect(await transportRow.evaluate(row => row.firstElementChild?.matches('[data-plan-vehicle]'))).toBe(true);
  if ((page.viewportSize()?.width || 0) > 700) {
    const transportGrid = await transportRow.evaluate(row => {
      const position = element => ({ start: getComputedStyle(element).gridColumnStart, end: getComputedStyle(element).gridColumnEnd });
      return {
        vehicle: position(row.querySelector('[data-plan-vehicle]')),
        duration: position(row.querySelector('.planner-entry-mode')),
        comment: position(row.querySelector('[data-plan-note]'))
      };
    });
    expect(transportGrid.vehicle).toEqual({ start: '1', end: '6' });
    expect(transportGrid.duration).toEqual({ start: '6', end: '8' });
    expect(transportGrid.comment.start).toBe('9');
  }
  await expect(transportRow.locator('.planner-transport-duration label > span')).toHaveCount(2);
  if ((page.viewportSize()?.width || 0)>760) await expect(transportRow.locator('.planner-transport-duration label > span').first()).toBeHidden();
  if ((page.viewportSize()?.width || 0) > 700) expect(await transportRow.locator('[data-plan-duration-hours]').evaluate(input => input.getBoundingClientRect().width)).toBeLessThan(75);
  expect(await page.locator('#planner-entry-list').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.locator('#planner-dialog-close').click();

  const freeCell = page.locator('.planner-cell[data-editable="1"]').nth(1);
  await freeCell.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.keyboard.press('w');
  await expect(page.locator('#action-title')).toContainText('Wolne');
  await page.locator('#action-fields [name="note"]').fill('Odbiór nadgodzin');
  await page.locator('#action-submit').click();
  await expect(freeCell.locator('.absence-chip.time_off')).toContainText('WOLNE');

  const vacationCell = page.locator('.planner-cell[data-editable="1"]').nth(2);
  await page.locator('#planner-selection-clear').click();
  await vacationCell.dispatchEvent('contextmenu', {button:2,clientX:400,clientY:420});
  await expect(page.locator('#context-menu [data-action="add-time-off"]')).toContainText('+ Wolne');
  await expect(page.locator('#context-menu [data-action="add-transport"]')).toContainText('+Transport');
  await expect(page.locator('#context-menu [data-action="remove-selection"]')).toHaveCount(0);
  await page.locator('.topbar').click({position:{x:1,y:1}});
  await page.keyboard.press('u');
  await expect(page.locator('#action-title')).toContainText('Urlop');
  await page.locator('#action-fields [name="note"]').fill('Urlop testowy');
  await page.locator('#action-submit').click();
  await expect(vacationCell.locator('.absence-chip.vacation')).toContainText('URLOP');

  const workCell = page.locator('.planner-cell[data-editable="1"]').nth(3);
  await workCell.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.keyboard.press('p');
  await expect(page.locator('#action-title')).toContainText('Dodaj pracę');
  const rootAreas = await page.locator('#action-fields [name="controller_group_ids"]').evaluateAll(inputs => inputs.map(input => ({ value: input.value, label: input.closest('label')?.textContent?.trim() || '' })).filter(item => !item.label.includes(' / ')).slice(0, 2));
  expect(rootAreas).toHaveLength(2);
  await page.locator('#action-fields [data-ui-multiselect="controller_group_ids"] summary').click();
  for (const area of rootAreas) await page.locator(`#action-fields [name="controller_group_ids"][value="${area.value}"]`).check();
  await page.locator('#action-fields [name="note"]').fill(workNote);
  await page.locator('#action-submit').click();
  const mergedWorkChip = workCell.locator('.plan-chip[data-current-project="1"].project-work');
  await expect(mergedWorkChip).toHaveCount(1);
  await expect(workCell.locator('.planner-cell-note')).toHaveAttribute('title', new RegExp(workNote));
  for (const area of rootAreas) await expect(mergedWorkChip).toContainText(area.label);
  await expect(mergedWorkChip).toHaveAttribute('data-entry-ids', /\d+,\d+/);
  await expect(mergedWorkChip.locator('.mode-label')).toBeVisible();
  const detailedAreaStyle=await mergedWorkChip.locator('.area-mode-label').evaluate(element=>{const label=element.getBoundingClientRect();const tile=element.closest('.plan-chip').getBoundingClientRect();return {background:getComputedStyle(element).backgroundColor,textAlign:getComputedStyle(element).textAlign,display:getComputedStyle(element).display,width:Math.round(label.width),height:Math.round(label.height),tileWidth:Math.round(tile.width),tileHeight:Math.round(tile.height)};});
  expect(detailedAreaStyle.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(detailedAreaStyle.textAlign).toBe('center');
  expect(detailedAreaStyle.width).toBeGreaterThanOrEqual(detailedAreaStyle.tileWidth-2);
  expect(detailedAreaStyle.height).toBeGreaterThanOrEqual(detailedAreaStyle.tileHeight-2);
  await expect(mergedWorkChip.locator('.shift-label')).toHaveCount(0);
  await expect(mergedWorkChip).toHaveAttribute('style', /--project-color:#[0-9a-f]{6}/);
  await mergedWorkChip.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await expect(page.locator('#planner-entry-selection-count')).toHaveText('1');
  await page.locator('#planner-selection-clear').click();
  const tileHeights = await Promise.all([transportChip, freeCell.locator('.absence-chip.time_off'), vacationCell.locator('.absence-chip.vacation'), mergedWorkChip].map(locator => locator.evaluate(element => Math.round(element.getBoundingClientRect().height))));
  expect(new Set(tileHeights).size).toBe(1);
  const fixedLabelColors = await Promise.all([transportChip, freeCell.locator('.absence-chip.time_off'), vacationCell.locator('.absence-chip.vacation')].map(locator => locator.evaluate(element => getComputedStyle(element.querySelector(':scope > .mode-label, :scope > b')).backgroundColor)));
  expect(new Set(fixedLabelColors).size).toBe(3);
  const tileDesigns = await Promise.all([transportChip, freeCell.locator('.absence-chip.time_off'), vacationCell.locator('.absence-chip.vacation'), mergedWorkChip].map(locator => locator.evaluate(element => {
    const label = element.querySelector(':scope > .mode-label, :scope > b');
    const outer = getComputedStyle(element); const inner = getComputedStyle(label);
    const labelBox = label.getBoundingClientRect();
    return { borderStyle: outer.borderStyle, borderWidth: outer.borderWidth, outerBackground: outer.backgroundColor, innerBackground: inner.backgroundColor, innerWidth: Math.round(labelBox.width), innerHeight: Math.round(labelBox.height), innerNarrower: labelBox.width < element.getBoundingClientRect().width };
  })));
  for (const design of tileDesigns) {
    expect(design.borderStyle).toBe('solid');
    expect(design.borderWidth).toBe('1px');
    expect(design.innerNarrower).toBe(true);
  }
  expect(tileDesigns[0].innerBackground).not.toBe(tileDesigns[0].outerBackground);
  expect(tileDesigns[1].innerBackground).toBe(tileDesigns[1].outerBackground);
  expect(tileDesigns[2].innerBackground).toBe(tileDesigns[2].outerBackground);
  expect(tileDesigns[3].innerBackground).not.toBe(tileDesigns[3].outerBackground);
  expect(tileDesigns[0].innerWidth).toBeGreaterThan(38);
  expect(tileDesigns[0].innerHeight).toBeGreaterThanOrEqual(14);
  for (const design of tileDesigns.slice(1, 3)) expect(design.innerHeight).toBe(14);
  expect(tileDesigns[1].innerWidth).toBeGreaterThan(38);
  expect(tileDesigns[2].innerWidth).toBeGreaterThan(38);
  expect(tileDesigns[3].innerWidth).toBeGreaterThan(38);
  expect(tileDesigns[3].innerHeight).toBeGreaterThanOrEqual(14);

  await workCell.click();
  await page.keyboard.press('e');
  const groupedWorkRow = page.locator('#planner-entry-list .planner-entry-row:not(.transport-entry)').filter({ has: page.locator(`[data-plan-note][value="${workNote}"]`) });
  await expect(groupedWorkRow).toHaveCount(1);
  expect(await groupedWorkRow.evaluate(row => row.firstElementChild?.matches('[data-plan-project]'))).toBe(true);
  await expect(groupedWorkRow.locator('[data-plan-start]')).not.toHaveValue('');
  await expect(groupedWorkRow.locator('[data-plan-end]')).not.toHaveValue('');
  await expect(groupedWorkRow.locator('.planner-manpower-toggle')).toHaveText('');
  await expect(groupedWorkRow.locator('.planner-manpower-toggle')).toHaveAttribute('title', /wliczany do manpoweru/i);
  await expect(groupedWorkRow.locator('[data-plan-area]:checked')).toHaveCount(2);
  if ((page.viewportSize()?.width || 0) > 760) {
    const rowCenters=await groupedWorkRow.evaluate(row=>['[data-plan-project]','.planner-manpower-toggle','[data-plan-start]','[data-plan-note]'].map(selector=>{const box=row.querySelector(selector).getBoundingClientRect();return Math.round(box.top+box.height/2);}));
    expect(Math.max(...rowCenters)-Math.min(...rowCenters)).toBeLessThanOrEqual(1);
  }
  await groupedWorkRow.locator('[data-plan-manpower]').uncheck();
  await page.locator('#planner-form .dialog-actions .primary').click();
  await expect(workCell.locator('.plan-chip.excluded-from-manpower')).toHaveCount(1);

  const genericCell = page.locator('.planner-cell[data-editable="1"]:not(.planned):not(.absent)').first();
  const genericUserId = await genericCell.getAttribute('data-user-id');
  const genericDate = await genericCell.getAttribute('data-date');
  await genericCell.click();
  await page.keyboard.press('p');
  await page.locator('#action-fields [name="count_in_manpower"]').uncheck();
  await page.locator('#action-fields [name="note"]').fill(genericNote);
  await page.locator('#action-submit').click();
  const savedGenericCell = page.locator(`.planner-cell[data-user-id="${genericUserId}"][data-date="${genericDate}"]`);
  const genericChip = savedGenericCell.locator('.plan-chip.excluded-from-manpower');
  await expect(savedGenericCell.locator('.planner-cell-note')).toHaveAttribute('title', new RegExp(genericNote));
  await expect(genericChip.locator('.area-mode-label')).toBeVisible();
  const genericAreaStyle = await genericChip.locator('.area-mode-label').evaluate(element => {
    const label = element.getBoundingClientRect();
    const tile = element.closest('.plan-chip').getBoundingClientRect();
    return { width: Math.round(label.width), height: Math.round(label.height), tileWidth: Math.round(tile.width), tileHeight: Math.round(tile.height), textAlign: getComputedStyle(element).textAlign };
  });
  expect(genericAreaStyle.width).toBeGreaterThanOrEqual(genericAreaStyle.tileWidth - 2);
  expect(genericAreaStyle.height).toBeGreaterThanOrEqual(genericAreaStyle.tileHeight - 2);
  expect(genericAreaStyle.textAlign).toBe('center');
  await expect(genericChip).not.toContainText(/\b(?:ON|OFF|D|N)\b/);
  await expect(genericChip).not.toContainText('Bez obszaru');
  await expect(genericChip).toHaveAttribute('title', /manpoweru/);

  await savedGenericCell.click();
  await page.keyboard.press('e');
  await page.locator('#planner-entry-list .remove-plan-entry').click();
  await page.locator('#planner-entry-add-work').click();
  const directGenericRow = page.locator('#planner-entry-list .planner-entry-row:not(.transport-entry)').first();
  await expect(directGenericRow.locator('[data-plan-area-none]')).toBeChecked();
  await expect(directGenericRow.locator('[data-plan-area]:checked')).toHaveCount(0);
  await expect(directGenericRow.locator('[data-plan-manpower]')).toBeChecked();
  await page.locator('#planner-form .dialog-actions .primary').click();
  await expect(savedGenericCell.locator('.plan-chip[data-current-project="1"]:not(.excluded-from-manpower)')).not.toContainText(/\b(?:ON|OFF|D|N)\b/);
  await expect(savedGenericCell.locator('.plan-chip[data-current-project="1"]:not(.excluded-from-manpower)')).not.toContainText('Bez obszaru');

  await savedCell.dispatchEvent('pointerdown', { button: 0 });
  await freeCell.dispatchEvent('pointerdown', { button: 0, ctrlKey: true });
  await freeCell.click({ button: 'right' });
  await expect(page.locator('#context-menu [data-action="clear"]')).toContainText('Wyczyść cały dzień');
  await page.locator('#context-menu [data-action="clear"]').click();
  await expect(page.locator('#action-title')).toHaveText('Wyczyść cały dzień');
  await expect(page.locator('#action-description')).toContainText('2 wybranych dni');
  await page.locator('#action-submit').click();
  await expect(savedCell.locator('.plan-chip')).toHaveCount(0);
  await expect(freeCell.locator('.absence-chip')).toHaveCount(0);

  await vacationCell.dispatchEvent('pointerdown', { button: 0 });
  await workCell.dispatchEvent('pointerdown', { button: 0, ctrlKey: true });
  await page.keyboard.press('Delete');
  await expect(page.locator('#action-title')).toHaveText('Wyczyść cały dzień');
  await expect(page.locator('#action-description')).toContainText('2 wybranych dni');
  await page.keyboard.press('Enter');
  await expect(vacationCell.locator('.absence-chip')).toHaveCount(0);
  await expect(workCell.locator('.plan-chip[data-current-project="1"]')).toHaveCount(0);
});

test('Planner przekazuje zmiany i RAW w jednej formie oraz czyści zaznaczone dni klawiszem Delete', async ({ page, browser }) => {
  const credentials={username:`ui.planner.delivery.${Date.now()}`,password:'ui-delivery-password'};
  const worker=await page.evaluate(async credentials=>{
    const response=await fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...credentials,display_name:'Pracownik informacji planu',project_role:'user',project_active:1,planner_enabled:1,assignable:1})});
    if(!response.ok)throw new Error((await response.json()).error);return response.json();
  },credentials);
  await page.reload();await openView(page,'planner');
  const dates=await page.locator(`.planner-cell[data-user-id="${worker.id}"]`).evaluateAll(cells=>cells.slice(0,2).map(cell=>cell.dataset.date));
  expect(dates).toHaveLength(2);
  await page.evaluate(async worker=>{
    const request=async(path,body,method='POST')=>{const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
    const me=await request('/api/me',null,'GET');const foreign=me.projects.find(project=>project.planner_short_code==='UNDO')||await request('/api/projects',{code:`UNDO${Date.now()}`,planner_short_code:'UNDO',name:'Projekt cofania',active:1});
    await request('/api/select-project',{project_id:foreign.id});await request(`/api/users/${worker.id}`,{project_active:1,project_role:'user',planner_enabled:1},'PATCH');await request('/api/select-project',{project_id:me.current_project.id});
  },worker);
  await page.evaluate(async ({worker,dates})=>{
    for(const date of dates){const response=await fetch('/api/planner/day',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({user_id:worker.id,plan_date:date,entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Plan początkowy'},{activity_type:'transport',duration_hours:2,note:'Podróż początkowa'}]})});if(!response.ok)throw new Error((await response.json()).error);}
    const me=await fetch('/api/me').then(response=>response.json());const foreign=me.projects.find(project=>project.planner_short_code==='UNDO');
    const cross=await fetch('/api/planner/cross-project-requests',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({target_project_id:foreign.id,items:[{user_id:worker.id,plan_date:dates[0],entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Drugi projekt do przywrócenia'}],replace_all:1}]})});if(!cross.ok)throw new Error((await cross.json()).error);
    const response=await fetch('/api/planner/information',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({from:dates[0],to:dates[1],notify_users:0})});if(!response.ok)throw new Error((await response.json()).error);
  },{worker,dates});
  await page.reload();await openView(page,'planner');
  const firstDay=page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="${dates[0]}"]`);
  await firstDay.dblclick();
  await setWorkDuration(page.locator('#planner-entry-list [data-plan-activity="work"]').first(), 6.5);
  await page.locator('[data-plan-duration-hours]').fill('3');
  await page.locator('#planner-form .dialog-actions .primary').click();
  await expect(page.locator('#planner-dialog')).not.toBeVisible();
  await expect(page.locator('#planner-information')).toHaveClass(/warning-toggle/);
  await page.locator('#planner-information').click();
  await expect(page.locator('.planner-grouped-changes summary')).toContainText(['Pracownik informacji planu']);
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const employeeContext=await browser.newContext();
  try{
    const employeePage=await employeeContext.newPage();employeePage.on('pageerror',error=>page.__pageErrors.push(error.message));
    await employeePage.goto('/login.html');await employeePage.locator('[name="username"]').fill(credentials.username);await employeePage.locator('[name="password"]').fill(credentials.password);await employeePage.locator('#login-submit').click();
    await employeePage.waitForURL(url=>!url.pathname.endsWith('/login.html'));
    if(await employeePage.locator('#project-dialog').isVisible())await employeePage.locator('.project-option').first().click();
    if(await employeePage.locator('#daily-summary-dialog').isVisible())await employeePage.locator('#daily-summary-close').click();
    await openView(employeePage,'announcements');
    await employeePage.locator('[data-message-notification]',{hasText:'Zmiany w Twoim planie'}).first().click();
    await expect(employeePage.locator('#action-title')).toHaveText('Zmiany w Twoim planie');
    await expect(employeePage.locator('.planner-change-comparison')).toContainText(['Po zmianie']);
    await expect(employeePage.locator('#action-fields')).toContainText('Podróż początkowa');
    await employeePage.locator('#action-submit').click();
    await expect(employeePage.locator('#title')).toHaveText('Plan');
    await openView(employeePage,'announcements');
    const rawResult=await page.evaluate(async ({worker,dates})=>{
      const request=async(path,body,method='POST')=>{const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
      const raw=await request('/api/planner/raw-plans',{name:`Delivery RAW ${Date.now()}`,from_date:dates[0],to_date:dates[1]});
      await request(`/api/planner/raw-plans/${raw.id}/day`,{user_id:worker.id,plan_date:dates[0],entries:[{activity_type:'work',allow_without_area:1,work_mode:'online',shift:'Dzień',note:'Wariant RAW przekazany'}],work_start_time:'06:00',work_end_time:'18:00'},'PUT');
      return request(`/api/planner/raw-plans/${raw.id}/publish`,{notify_users:1});
    },{worker,dates});
    expect(rawResult.notified_users).toBe(1);
    await employeePage.locator('.message-center-row.unread [data-message-notification]',{hasText:'Zmiany w Twoim planie'}).first().click();
    await expect(employeePage.locator('#action-title')).toHaveText('Zmiany w Twoim planie');
    await expect(employeePage.locator('#action-fields')).toContainText('18:00');
    await expect(employeePage.locator('#action-fields')).toContainText('Wariant RAW przekazany');
    await expect(employeePage.locator('#action-fields')).not.toContainText('Czas transportu (h)');
    await expect(employeePage.locator('#action-fields')).not.toContainText('Manpower');
    await expect(employeePage.locator('#action-fields')).not.toContainText('Godziny:');
    await page.reload();await openView(page,'planner');
    await expect(page.locator('#planner-information')).toContainText('· 0');
    await page.locator('#planner-range-from').focus();
    await firstDay.click({position:{x:2,y:2}});
    await page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="${dates[1]}"]`).click({position:{x:2,y:2},modifiers:['Control']});
    await expect(page.locator('.planner-cell.multi-selected')).toHaveCount(2);
    expect(await page.evaluate(()=>document.activeElement.classList.contains('planner-cell'))).toBe(true);
    await page.keyboard.press('Delete');await expect(page.locator('#action-description')).toContainText('2 wybranych dni');await page.keyboard.press('Enter');
    await expect(page.locator('#action-dialog')).not.toBeVisible();
    for(const date of dates)await expect(page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="${date}"] .plan-chip`)).toHaveCount(0);
    await expect(page.locator('#planner-information')).toHaveClass(/warning-toggle/);
    await page.locator('#planner-undo').click();
    await expect(firstDay).toContainText('UNDO');
    await expect(page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="${dates[1]}"] .plan-chip`)).not.toHaveCount(0);
    await expect(page.locator('#planner-information')).toContainText('· 0');
    await page.locator('#planner-redo').click();
    for(const date of dates)await expect(page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="${date}"] .plan-chip`)).toHaveCount(0);
    await firstDay.click({position:{x:2,y:2}});await page.keyboard.press('p');
    const targetValue=await page.locator('#action-fields [name="target_project_id"] option').evaluateAll(options=>options.find(option=>option.textContent.startsWith('UNDO'))?.value);
    await page.locator('#action-fields [name="target_project_id"]').selectOption(targetValue);
    await page.locator('#action-submit').click();await expect(firstDay).toContainText('UNDO');
    await page.locator('#planner-undo').click();await expect(firstDay.locator('.plan-chip')).toHaveCount(0);
    await page.locator('#planner-redo').click();await expect(firstDay).toContainText('UNDO');
    await page.locator('#planner-undo').click();await expect(firstDay.locator('.plan-chip')).toHaveCount(0);
    await firstDay.dblclick();await page.locator('#planner-entry-add-work').click();
    const editorProject=page.locator('#planner-entry-list [data-plan-project]').first();
    const editorValue=await editorProject.locator('option').evaluateAll(options=>options.find(option=>option.textContent.startsWith('UNDO'))?.value);
    await editorProject.selectOption(editorValue);await page.locator('#planner-entry-list [data-plan-note]').fill('Praca obcego projektu z edytora');
    await page.locator('#planner-form .dialog-actions .primary').click();await expect(firstDay).toContainText('UNDO');
    await page.locator('#planner-undo').click();await expect(firstDay.locator('.plan-chip')).toHaveCount(0);
    await page.locator('#planner-redo').click();await expect(firstDay).toContainText('UNDO');
  }finally{await employeeContext.close();}
});

test('Planner przelicza godziny po dodaniu święta i dla ręcznie wybranego okresu', async ({ page }) => {
  await page.evaluate(async () => {
    const users = await fetch('/api/users').then(response => response.json());
    const participants = [...users.filter(user => user.project_active), ...users.filter(user => !user.project_active)].filter((user, index, all) => all.findIndex(item => item.id === user.id) === index).slice(0, 2);
    if (participants.length < 2) throw new Error('Test nakładających się wykresów wymaga dwóch użytkowników');
    for (const participant of participants) {
      const response = await fetch(`/api/users/${participant.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_active: 1, planner_enabled: 1 }) });
      if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się włączyć uczestnika Plannera');
    }
  });
  await page.reload();
  await expect(page.locator('#content')).toBeVisible();
  await openView(page, 'planner');
  const target = await page.locator('.planner-cell[data-editable="1"]').evaluateAll(cells => {
    const candidate = cells.find(cell => {
      const weekday = new Date(`${cell.dataset.date}T12:00:00Z`).getUTCDay();
      return weekday > 0 && weekday < 6 && !cell.classList.contains('holiday');
    });
    return candidate ? { userId: Number(candidate.dataset.userId), date: candidate.dataset.date } : null;
  });
  expect(target).not.toBeNull();
  await page.evaluate(async ({ userId, date }) => {
    const response = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [], absence_type: 'time_off', absence_note: 'Test przeliczenia święta' }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się zapisać wolnego');
  }, target);
  const before = await page.evaluate(async ({ userId, date }) => {
    const planner = await fetch(`/api/planner?from=${date}&to=${date}`).then(response => response.json());
    return planner.time_details.details.find(item => item.user_id === userId && item.date === date);
  }, target);
  expect(before.overtime_weighted).toBeLessThan(0);

  await page.waitForTimeout(500);
  await openView(page, 'settings');
  await page.locator('[data-config-panel="planner_global"]').click();
  const [year, month, day] = target.date.split('-');
  await page.locator('#planner-holidays-bulk').fill(`${day}.${month}.${year} Święto E2E przeliczenia`);
  await expect(page.locator('#planner-holidays-bulk')).toHaveValue(`${day}.${month}.${year} Święto E2E przeliczenia`);
  await page.locator('#planner-holidays-bulk-save').click();
  await expect(page.locator('#toast')).toContainText('godziny zostały przeliczone ponownie');
  const after = await page.evaluate(async ({ userId, date }) => {
    const planner = await fetch(`/api/planner?from=${date}&to=${date}`).then(response => response.json());
    return planner.time_details.details.find(item => item.user_id === userId && item.date === date);
  }, target);
  expect(after.is_holiday).toBe(1);
  expect(after.overtime_raw).toBe(0);
  expect(after.overtime_weighted).toBe(0);
  await page.locator('#config-full-close').click();

  await openView(page, 'planner');
  await page.locator('#planner-hours-open').click();
  await page.locator('#planner-hours-from').fill(target.date);
  await page.locator('#planner-hours-to').fill(target.date);
  await page.locator('#planner-hours-recalculate').click();
  await expect(page.locator('.planner-hours-toolbar small')).toContainText('Przeliczono:');
  await expect(page.locator('.hours-table thead')).toContainText('Godziny transportu');
  await expect(page.locator('.hours-table thead tr').first().locator('th')).toHaveText(['Pracownik','Godziny pracy','Godziny pracy offline','Godziny pracy online','Godziny transportu','Czas trwania wolnego','Sumaryczne nadgodziny bez mnożnika','Sumaryczne nadgodziny z mnożnikiem','Saldo nadgodzin bez mnożnika','Saldo nadgodzin z mnożnikiem']);
  await page.locator('.hours-table [data-filter-key="name"] summary').click();
  await page.locator('.hours-table [data-filter-clear]').click();
  await expect(page.locator('.hours-table tbody')).toContainText('Brak danych');
  await page.locator('.hours-table [data-filter-select-all]').click();
  await expect(page.locator('.hours-table tbody')).not.toContainText('Brak danych');
  await expect(page.locator('.hours-table input[type="number"]')).toHaveCount(0);
  await page.locator('.hours-table [data-filter-key="name"] summary').click();
  await expect(page.locator('.hours-rules')).toContainText('Transport: tylko pula „Podróże służbowe”, bez nadgodzin');
  await page.locator('#planner-hours-charts-open').click();
  await expect(page.locator('#planner-hours-charts-dialog')).toBeVisible();
  await expect(page.locator('.hours-line-chart')).toHaveCount(9);
  for(const [key,title] of [['rawBalance','Saldo nadgodzin bez mnożnika'],['weightedBalance','Saldo nadgodzin z mnożnikiem']]){
    const card=page.locator('.hours-chart-card').filter({has:page.getByRole('heading',{name:new RegExp(title)})});
    await expect(card).toBeVisible();await expect(card).toContainText('stan na koniec CW');
    await card.locator('summary').click();await card.locator(`[data-chart-select="${key}"][data-chart-select-value="none"]`).click();
    await expect(card.locator('.chart-person-series')).toHaveCount(0);
    await card.locator(`[data-chart-select="${key}"][data-chart-select-value="all"]`).click();
    await expect(card.locator('.chart-person-series').first()).toBeVisible();await card.locator('summary').click();
  }
  await page.locator('[data-hours-filter="visible"] summary').click();
  await page.locator('[data-chart-select="visible"][data-chart-select-value="none"]').click();
  await expect(page.locator('.hours-chart-card:visible')).toHaveCount(0);
  await expect(page.locator('[data-hours-filter="visible"]')).toHaveAttribute('open','');
  await page.locator('[data-chart-select="visible"][data-chart-select-value="all"]').click();
  await expect(page.locator('.hours-chart-card:visible')).toHaveCount(9);
  await page.locator('[data-chart-visible="travel"]').uncheck();
  await expect(page.locator('[data-hours-filter="visible"]')).toHaveAttribute('open','');
  await expect(page.locator('.hours-chart-card:visible')).toHaveCount(8);
  await page.locator('[data-chart-visible="travel"]').check();
  await expect(page.locator('[data-hours-filter="visible"]')).toHaveAttribute('open','');
  await expect(page.locator('.hours-chart-card:visible')).toHaveCount(9);
  await page.locator('[data-hours-filter="visible"] summary').click();
  await page.locator('[data-hours-filter="users-weekly"] summary').click();
  await page.locator('[data-chart-select="weekly"][data-chart-select-value="none"]').click();
  await expect(page.locator('[data-hours-filter="users-weekly"]')).toHaveAttribute('open','');
  await page.locator('[data-chart-select="weekly"][data-chart-select-value="all"]').click();
  await expect(page.locator('[data-hours-filter="users-weekly"]')).toHaveAttribute('open','');
  await page.locator('[data-hours-filter="users-weekly"] summary').click();
  const firstChart = page.locator('.hours-chart-card').first();
  await expect(firstChart.locator('.chart-line-hit').first()).toHaveCSS('cursor', 'crosshair');
  const overlapChart = page.locator('.hours-chart-card').nth(3);
  const overlap = await overlapChart.locator('.chart-person-series').evaluateAll(series => {
    const groups = new Map();
    series.forEach((item, seriesIndex) => {
      const value = Number(JSON.parse(item.dataset.chartValues || '[]')[0] || 0);
      const key = value.toFixed(4);
      if (!groups.has(key)) groups.set(key, { value, seriesIndex, names: [] });
      groups.get(key).names.push(item.dataset.chartName || '');
    });
    return [...groups.values()].sort((left, right) => right.names.length - left.names.length)[0];
  });
  expect(overlap.names.length).toBeGreaterThan(1);
  await overlapChart.locator('.chart-person-series').nth(overlap.seriesIndex).locator('circle[data-chart-index="0"]').hover({ force: true });
  const overlapTooltip = overlapChart.locator('.hours-chart-tooltip');
  await expect(overlapTooltip).toBeVisible();
  await expect(overlapTooltip.locator('.hours-chart-tooltip-row')).toHaveCount(overlap.names.length);
  for (const employee of overlap.names) await expect(overlapTooltip).toContainText(employee);
  await expect(overlapTooltip).toContainText(/CW\d+/);
  await expect(overlapTooltip.locator('.hours-chart-tooltip-row em')).toHaveText(Array(overlap.names.length).fill(`${overlap.value.toFixed(0)} dni`));
  await expect(page.locator('.hours-weekend-stats thead')).toContainText('Niedziele + święta');
  await expect(page.locator('.hours-weekend-stats thead th')).toHaveCount(3);
  await expect(page.locator('.hours-weekend-stats thead th').first()).toHaveCSS('text-align', 'left');
  await expect(page.locator('.hours-weekend-stats thead th').nth(1)).toHaveCSS('text-align', 'center');
  const firstWeekendRow = page.locator('.hours-weekend-stats tbody tr').first();
  await expect(firstWeekendRow.locator('td')).toHaveCount(3);
  await expect(firstWeekendRow.locator('td').last()).toContainText(/\d+\s*\(\d+ \+ \d+\)/);
  await expect(page.locator('#planner-hours-charts-from')).toHaveValue(target.date);
  await expect(page.locator('#planner-hours-charts-to')).toHaveValue(target.date);
  await page.locator('#planner-hours-charts-mode').selectOption('cumulative');
  await expect(page.locator('.hours-charts-grid')).toHaveAttribute('data-hours-chart-mode','cumulative');
  await expect(page.locator('.hours-chart-card').nth(3)).toContainText('Dyspozycje w soboty, niedziele i święta');
  await page.locator('#planner-hours-charts-recalculate').click();
  await expect(page.locator('#toast')).toContainText('Przeliczono wykresy');
  await page.locator('#planner-hours-charts-back').click();
  await expect(page.locator('#planner-hours-charts-dialog')).not.toBeVisible();
  await expect(page.locator('#planner-hours-dialog')).toBeVisible();
  await page.locator('.hours-details summary').click();
  const detail = page.locator('.hours-details tbody tr', { hasText: 'Wolne z nadgodzin' });
  await expect(detail).toContainText('święto');
  await expect(detail).toContainText('0.0 / 0.0 h');
  await expectViewportContained(page);
  await page.evaluate(async ({ userId, date }) => {
    const config = await fetch('/api/config').then(response => response.json());
    const holiday = (config.planner_holidays || []).find(item => item.holiday_date === date);
    if (holiday) await fetch(`/api/planner/holidays/${holiday.id}`, { method: 'DELETE' });
    await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [] }) });
  }, target);
});

test('zadanie przyjmuje screenshot przez Ctrl+V, kompresuje go i pokazuje po zapisie', async ({ page }) => {
  await openView(page, 'tasks');
  await page.getByRole('button', { name: '+ Nowe zadanie', exact: true }).click();
  await expect(page.locator('#modal')).toBeVisible();
  const title = `Screenshot zadania ${Date.now()}`;
  await page.locator('#fields [name="title"]').fill(title);
  await page.locator('#fields [name="status"]').selectOption('To do');
  await page.evaluate(async () => {
    const blob = await fetch('/assets/favicon.png').then(response => response.blob());
    const file = new File([blob], 'screenshot-schowek.png', { type: 'image/png' });
    const transfer = new DataTransfer(); transfer.items.add(file);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: transfer });
    document.dispatchEvent(event);
  });
  await expect(page.locator('.task-image-card.pending')).toHaveCount(1);
  await expect(page.locator('.task-image-card.pending')).toContainText('do zapisania');
  await expect(page.locator('.task-image-card.pending b')).toContainText('.webp');
  const invalidFields = await page.locator('#form').evaluate(form => [...form.querySelectorAll(':invalid')].map(control => control.getAttribute('name') || control.id || control.tagName));
  expect(invalidFields).toEqual([]);
  await page.locator('#record-save').click();
  await expect(page.locator('#modal')).not.toBeVisible();

  const card = page.locator('.task-card', { hasText: title });
  await expect(card).toBeVisible();
  await expect(card.locator('.task-image-count')).toHaveText(/1/);
  await card.click();
  await expect(page.locator('#task-image-gallery .task-image-card')).toHaveCount(1);
  const oldImageUrl = await page.locator('#task-image-gallery img').getAttribute('src');
  expect(oldImageUrl).toMatch(/\/api\/task-images\/\d+\/content\?v=[a-f0-9]+/);
  await page.locator('#edit-record').click();
  await page.locator('[data-remove-task-image^="saved:"]').click();
  await expect(page.locator('#task-image-gallery .task-image-card')).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText('trwale usunięte z serwera');
  expect(await page.evaluate(url => fetch(url, { cache: 'no-store' }).then(response => response.status), oldImageUrl)).toBe(404);

  await page.evaluate(async () => {
    const blob = await fetch('/assets/commissioning-hub-login.png').then(response => response.blob());
    const file = new File([blob], 'nowy-screenshot.png', { type: 'image/png' });
    const transfer = new DataTransfer(); transfer.items.add(file);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: transfer });
    document.dispatchEvent(event);
  });
  await expect(page.locator('.task-image-card.pending')).toHaveCount(1);
  await page.locator('#record-save').click();
  await expect(page.locator('#modal')).not.toBeVisible();
  await card.click();
  const newImageUrl = await page.locator('#task-image-gallery img').getAttribute('src');
  expect(newImageUrl).not.toBe(oldImageUrl);
  expect(await page.evaluate(url => fetch(url, { cache: 'no-store' }).then(response => response.status), oldImageUrl)).toBe(404);
  await expectViewportContained(page);
});

test('menedżer motywów udostępnia dziesięć profesjonalnych palet', async ({ page }) => {
  const palettes = {
    'industrial-pro': ['#081B30', '#0057C8', '#74C7F8', '#41546A', '#F8FAFC'],
    'modern-light': ['#F3F7FC', '#1139D8', '#62A0FF', '#DCE5F0', '#17243F'],
    'dark-professional': ['#101719', '#235E41', '#65C466', '#354F48', '#E8EDF0'],
    'siemens-inspired': ['#07556C', '#099DAD', '#D3EFF2', '#D8E3EB', '#152C39'],
    'rockwell-inspired': ['#181B20', '#C51D35', '#EA8796', '#444B55', '#F1F4F8'],
    'green-automation': ['#EAF8F1', '#06754E', '#58BA68', '#D4F4DA', '#193B30'],
    'amber-industrial': ['#141719', '#F58A00', '#FFBB21', '#515B68', '#F0F2F5'],
    'tech-purple': ['#1A142C', '#6630CA', '#B88AFF', '#45425D', '#F7F3FF'],
    'steel-blue': ['#E7EFF9', '#164A86', '#2378CC', '#AECDEA', '#172A45'],
    'minimal-pro': ['#F7F9FC', '#182638', '#788796', '#CBD4DE', '#FFFFFF']
  };
  await openView(page,'account');
  await page.locator('#theme-switch').evaluate(button => button.click());
  const cards = page.locator('#theme-list .theme-card');
  await expect(cards).toHaveCount(10);
  await expect(page.locator('#theme-list .theme-swatches i')).toHaveCount(50);
  await expect(cards.locator('.theme-card-title strong')).toHaveText([
    'Industrial Pro', 'Modern Light', 'Dark Professional', 'Siemens Inspired', 'Rockwell Inspired',
    'Green Automation', 'Amber Industrial', 'Tech Purple', 'Steel Blue', 'Minimal Pro'
  ]);
  await expect(page.locator('#theme-list')).not.toContainText('Nocny');
  await expect(page.locator('#theme-list')).not.toContainText('Cyber Grid');

  const tokens = await page.evaluate(themePalettes => {
    const root = document.documentElement;
    const names = ['--theme-bg', '--theme-accent', '--theme-secondary', '--theme-line', '--theme-contrast'];
    const result = {};
    for (const id of Object.keys(themePalettes)) {
      root.dataset.theme = id;
      const styles = getComputedStyle(root);
      result[id] = {
        palette: names.map(name => styles.getPropertyValue(name).trim().toUpperCase()),
        statuses: ['--status-progress', '--status-ready', '--status-done', '--status-blocked'].map(name => styles.getPropertyValue(name).trim().toUpperCase())
      };
    }
    root.dataset.theme = 'industrial-pro';
    return result;
  }, palettes);
  const darkThemes = new Set(['industrial-pro', 'dark-professional', 'rockwell-inspired', 'amber-industrial', 'tech-purple']);
  for (const [id, palette] of Object.entries(palettes)) {
    expect(tokens[id].palette).toEqual(palette);
    expect(tokens[id].statuses).toEqual(darkThemes.has(id)
      ? ['#74C7F8', '#FFD076', '#65D49C', '#FF8B82']
      : ['#1769D2', '#925D00', '#117A4D', '#B42318']);
  }
  await expectViewportContained(page);
  await page.locator('#theme-close').click();
});

test('motywy zachowują kontrast tablicy, kalendarza, statusów i zakładek', async ({ page }) => {
  const themes = ['industrial-pro', 'modern-light', 'dark-professional', 'siemens-inspired', 'rockwell-inspired', 'green-automation', 'amber-industrial', 'tech-purple', 'steel-blue', 'minimal-pro'];
  const contrast = await page.evaluate(themeIds => {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-10000px;top:0';
    host.innerHTML = '<section class="lane progressing"><div class="lanehead">W trakcie</div></section><header class="calendar-day-head today">Dzisiaj</header><nav class="announcement-tabs workspace-tabs"><button class="active">Zadania</button></nav><button class="primary">Zapisz</button><span class="status-symbol progress">P</span><span class="status-symbol blocked">B</span><span class="status-symbol unchecked">U</span><span class="badge unchecked">Nigdy nie sprawdzone</span><span class="status-symbol na">N/A</span>';
    host.querySelectorAll('*').forEach(element => { element.style.transition = 'none'; });
    document.body.append(host);
    const parseColor = value => {
      const rgb = value.match(/rgba?\(([^)]+)\)/i);
      if (rgb) return rgb[1].split(/[ ,/]+/).slice(0, 3).map(Number);
      const srgb = value.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
      return srgb ? srgb.slice(1, 4).map(value => Number(value) * 255) : [0, 0, 0];
    };
    const luminance = color => color.map(value => {
      const channel = value / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
    const ratio = element => {
      const styles = getComputedStyle(element);
      const foreground = luminance(parseColor(styles.color));
      const background = luminance(parseColor(styles.backgroundColor));
      return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
    };
    const selectors = ['.lane', '.calendar-day-head', '.workspace-tabs .active', '.primary', '.status-symbol.progress', '.status-symbol.blocked', '.status-symbol.unchecked', '.badge.unchecked'];
    const result = {};
    for (const id of themeIds) {
      document.documentElement.dataset.theme = id;
      result[id] = selectors.map(selector => ratio(host.querySelector(selector)));
      if (getComputedStyle(host.querySelector('.status-symbol.unchecked')).color === getComputedStyle(host.querySelector('.status-symbol.na')).color) throw new Error(`${id}: Nigdy nie sprawdzone nie odróżnia się od N/A`);
    }
    host.remove();
    document.documentElement.dataset.theme = 'industrial-pro';
    return result;
  }, themes);
  const surfaces = ['kolumna W trakcie', 'dzisiejszy dzień', 'aktywna zakładka', 'przycisk główny', 'status W trakcie', 'status Zablokowane', 'symbol Nigdy nie sprawdzone', 'etykieta Nigdy nie sprawdzone'];
  for (const id of themes) {
    contrast[id].forEach((ratio, index) => expect(ratio, `${id} · ${surfaces[index]} powinien zachować czytelny kontrast`).toBeGreaterThanOrEqual(4.5));
  }
});

test('akcje dodawania są w belkach modułów, a eksport pozostaje przy prawym marginesie', async ({ page }) => {
  await openView(page, 'tasks');
  await expect(page.locator('#task-filter-bar [data-module-primary-action]')).toHaveText('+ Nowe zadanie');
  await expect(page.locator('.page-actions #add')).toBeHidden();
  await expect(page.locator('.page-actions #export')).toBeVisible();

  await page.getByRole('button', { name: 'Otwarte punkty', exact: true }).click();
  await expect(page.locator('#title')).toHaveText('Praca · Otwarte punkty');
  await expect(page.locator('#point-filter-bar [data-module-primary-action]')).toHaveText('+ Nowy punkt');

  await page.getByRole('button', { name: 'Zależności zewnętrzne', exact: true }).click();
  await expect(page.locator('[data-module-primary-action]')).toHaveCount(0);
  await expect(page.locator('#external-add')).toBeVisible();

  await openView(page, 'status');
  await expect(page.locator('#status-panel > .module-toolbar [data-module-primary-action]')).toHaveText('+ Dodaj punkt');
  const alignment = await page.evaluate(() => {
    const main = document.querySelector('main').getBoundingClientRect();
    const button = document.querySelector('#export').getBoundingClientRect();
    return Math.abs(main.right - button.right);
  });
  expect(alignment).toBeLessThanOrEqual(22);
  await expectViewportContained(page);
});

test('komunikat błędu pozostaje nad otwartym popupem', async ({ page }) => {
  await openView(page, 'tasks');
  await page.route('**/api/tasks', async route => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'Testowy błąd zapisu zadania' }) });
    } else await route.continue();
  });
  await page.locator('#task-filter-bar [data-module-primary-action]').click();
  await expect(page.locator('#modal')).toBeVisible();
  await page.locator('#fields [name="title"]').fill('Test widoczności błędu');
  await page.locator('#fields [name="status"]').selectOption({ index: 1 });
  await page.locator('#record-save').click();
  const toast = page.locator('#toast');
  await expect(toast).toContainText('Testowy błąd zapisu zadania');
  await expect(toast).toBeVisible();
  expect(await toast.evaluate(element => element.parentElement?.id)).toBe('modal');
  await expect(page.locator('#modal')).toBeVisible();
});

test('globalne wyszukiwanie otwiera rekord z obserwowaniem, wzmiankami i osią czasu', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-search-${Date.now()}`;
  const { source } = await createRelatedData(page, suffix);
  await page.locator('#global-search').fill(source.title);
  const result = page.locator(`[data-global-result="task:${source.id}"]`);
  await expect(result).toBeVisible();
  await result.click();
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(source.title);
  await expect(page.locator('#watch-record')).toBeVisible();
  await expect(page.locator('#mute-record')).toBeVisible();
  await page.locator('#watch-record').click();
  await expect(page.locator('#watch-record')).toContainText('Obserwujesz');

  await openRecordComments(page);await page.locator('#comment-content').fill('@');
  await expect(page.locator('#comment-mention-suggestions')).toBeVisible();
  await expect(page.locator('#comment-mention-suggestions button').first()).toBeVisible();
  await page.locator('#comment-mention-suggestions button').first().click();
  await page.locator('#comment-content').pressSequentially('sprawdź proszę.');
  await page.locator('#comment-add').click();
  await expect(page.locator('.entity-comment').last()).toContainText('sprawdź proszę');

  await openRecordHistory(page);
  await expect(page.locator('#audit-section')).toBeVisible();
  await expect(page.locator('.timeline-entry.comment').first()).toBeVisible();
  await expectViewportContained(page);
});

test('tabele pozostają w obszarze strony', async ({ page }, testInfo) => {
  await openView(page, 'status');
  await expect(page.locator('.status-matrix-table table').first()).toBeVisible();
  const tableLayout = await page.locator('.status-matrix-table').first().evaluate(wrapper => ({
    wrapperWidth: wrapper.clientWidth,
    tableWidth: wrapper.querySelector('table').scrollWidth,
    canScroll: wrapper.scrollWidth >= wrapper.clientWidth
  }));
  expect(tableLayout.wrapperWidth).toBeGreaterThan(0);
  expect(tableLayout.tableWidth).toBeGreaterThan(0);
  expect(tableLayout.canScroll).toBe(true);
  await expectViewportContained(page);

  if (testInfo.project.name === 'mobile') {
    await page.locator('#mobile-menu').click();
    await expect(page.locator('body')).toHaveClass(/nav-open/);
    await expect(page.locator('#nav')).toBeVisible();
  }
});

test('szybkie dodawanie statusu obsługuje tekst ze średnikami i tabelę kolumn podstawowych', async ({ page }) => {
  const configured = await page.evaluate(async () => {
    const request = async (path, options = {}) => {
      const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${path}`);
      return body;
    };
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const group = await request('/api/status-groups', { method: 'POST', body: JSON.stringify({ name: `Szybkie dodawanie ${suffix}` }) });
    const type = await request(`/api/status-groups/${group.id}/columns`, { method: 'POST', body: JSON.stringify({ name: 'Typ urządzenia', column_role: 'basic', field_type: 'text' }) });
    const name = await request(`/api/status-groups/${group.id}/columns`, { method: 'POST', body: JSON.stringify({ name: 'Nazwa urządzenia', column_role: 'basic', field_type: 'text' }) });
    return { groupId: group.id, typeId: type.id, nameId: name.id };
  });
  await page.reload();
  await expect(page.locator('#content')).toBeVisible();
  await openView(page, 'status');

  await page.locator('#bulk-status-open').click();
  await page.locator('#bulk-status-matrix-group').selectOption(String(configured.groupId));
  await expect(page.locator('#bulk-status-text-hint')).toContainText('Typ urządzenia ; Nazwa urządzenia');
  await page.locator('#bulk-status-names').fill('Napęd;M1\nCzujnik;B2');
  await page.locator('#bulk-status-form .primary').click();
  await expect(page.locator('#bulk-status-dialog')).not.toBeVisible();
  let saved = await page.evaluate(groupId => fetch('/api/status?controller=all').then(response => response.json()).then(items => items.filter(item => item.status_group_id === groupId)), configured.groupId);
  expect(saved.some(item => item.matrix_values[configured.typeId] === 'Napęd' && item.matrix_values[configured.nameId] === 'M1')).toBe(true);
  expect(saved.some(item => item.matrix_values[configured.typeId] === 'Czujnik' && item.matrix_values[configured.nameId] === 'B2')).toBe(true);

  await page.locator('#bulk-status-open').click();
  await page.locator('#bulk-status-matrix-group').selectOption(String(configured.groupId));
  await page.locator('#bulk-status-mode-switch [data-mode="table"]').click();
  await expect(page.locator('#bulk-status-table-mode')).toBeVisible();
  await expect(page.locator('#bulk-status-table-head')).toContainText('Typ urządzenia');
  const firstRow = page.locator('#bulk-status-table-body tr').first();
  await firstRow.locator(`[data-bulk-status-column="${configured.typeId}"]`).fill('Wyspa zaworowa');
  await firstRow.locator(`[data-bulk-status-column="${configured.nameId}"]`).fill('YV1');
  await page.locator('#bulk-status-form .primary').click();
  await expect(page.locator('#bulk-status-dialog')).not.toBeVisible();
  saved = await page.evaluate(groupId => fetch('/api/status?controller=all').then(response => response.json()).then(items => items.filter(item => item.status_group_id === groupId)), configured.groupId);
  expect(saved.some(item => item.matrix_values[configured.typeId] === 'Wyspa zaworowa' && item.matrix_values[configured.nameId] === 'YV1')).toBe(true);
  await expectViewportContained(page);
});

test('kopiowanie grup statusu ma uporządkowany zakres i zwijany konfigurator', async ({ page }) => {
  const configured = await page.evaluate(async () => {
    const request = async (path, options = {}) => {
      const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${path}`);
      return body;
    };
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const group = await request('/api/status-groups', { method: 'POST', body: JSON.stringify({ name: `Źródło kopiowania ${suffix}` }) });
    await request(`/api/status-groups/${group.id}/columns`, { method: 'POST', body: JSON.stringify({ name: 'Nazwa urządzenia', column_role: 'basic', field_type: 'text' }) });
    await request(`/api/status-groups/${group.id}/columns`, { method: 'POST', body: JSON.stringify({ name: 'Kontrola sygnału', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 }) });
    return { groupId: group.id, groupName: group.name, copyName: `Kopia ${suffix}` };
  });
  await page.reload();
  await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await expect(page.locator('.sc-tree-toggle[aria-expanded="true"]')).toHaveCount(0);
  await expect(page.locator('#config-full-dialog')).toBeVisible();
  await selectStatusConfigScope(page, configured.groupId);
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.copy-status-layout').click();
  await expect(page.locator('#action-fields .field > span')).toHaveText(['Nazwa nowej grupy', 'Grupa źródłowa', 'Zakres kopiowania']);
  await expect(page.locator('#action-fields [name="source_group_id"]')).toHaveValue(String(configured.groupId));
  await expect(page.locator('#action-fields [name="element_refs"]:checked')).toHaveCount(2);
  await expect(page.locator('#action-fields .ui-grouped-multiselect h4')).toHaveText(['Kolumny podstawowe 1', 'Podpunkty 1']);
  const checkboxColumns = await page.locator('#action-fields .ui-grouped-multiselect section').evaluateAll(sections => sections.map(section => [...section.querySelectorAll('label input')].map(input => Math.round(input.getBoundingClientRect().left))));
  expect(checkboxColumns.every(column => new Set(column).size <= 1)).toBe(true);
  await page.locator('#action-fields [name="new_group_name"]').fill(configured.copyName);
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await selectStatusConfigScope(page, configured.groupId);
  const mobileNav = page.locator('[data-sc-mobile-nav]');
  if (await mobileNav.isVisible()) await mobileNav.click();
  await expect(page.locator('.sc-group-name', { hasText: configured.copyName })).toBeVisible();
  const expand = page.locator(`[data-sc-expand="${configured.groupId}"]`);
  await expand.click(); await expect(expand).toHaveAttribute('aria-expanded', 'true');
  await expand.click(); await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expectViewportContained(page);
});

test('punkty domyślne mają zakres hierarchii, podgląd bez duplikatów i osobny przycisk rozwijania grupy', async ({ page }, testInfo) => {
  const configured = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    };
    const area = await request('/api/controller-groups', { name: `Default area ${suffix}` });
    const subarea = await request('/api/controller-groups', { name: 'Podobszar', parent_id: area.id });
    const plcs = await Promise.all([1, 2].map(n => request('/api/controllers', { leaf_code: `DEF${n}${Date.now()}`, group_id: subarea.id })));
    const group = await request('/api/status-groups', { name: `Default rows ${suffix}` });
    const name = await request(`/api/status-groups/${group.id}/columns`, { name: 'Nazwa urządzenia', column_role: 'basic', field_type: 'text' });
    const note = await request(`/api/status-groups/${group.id}/columns`, { name: 'Instrukcja', column_role: 'subpoint', field_type: 'text' });
    await request(`/api/status-groups/${group.id}/columns`, { name: 'Weryfikacja', field_type: 'status', include_in_progress: 1 });
    const subgroup = await request(`/api/status-groups/${group.id}/subgroups`, { name: 'Napędy' });
    return { area, plcs, group, name, note, subgroup };
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await selectStatusConfigScope(page, configured.group.id);
  await page.locator('[data-sc-tab="defaults"]').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('[data-default-save]')).toBeDisabled();
  await page.locator('[data-default-add]').click();
  await page.locator(`[data-default-value="${configured.name.id}"]`).fill('Silnik M1');
  await page.locator(`[data-default-value="${configured.note.id}"]`).fill('Sprawdź zasilanie');
  await page.locator('.status-default-targets summary').click();
  await page.locator(`[data-default-area="${configured.area.id}"] > label input`).check();
  await expect(page.locator('[data-default-target-summary]')).toContainText('2 /');
  await page.locator(`[data-default-controller="${configured.plcs[1].id}"]`).uncheck();
  await page.locator('.status-default-targets summary').click();
  await page.locator('[data-default-preview]').click();
  await expect(page.locator('[data-default-counts]')).toContainText('Nowe: 1');
  await expect(page.locator('[data-default-save]')).toBeEnabled();
  expect(await page.locator('.sc-detail-content').evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(2);
  const addBounds = await page.locator('[data-default-add]').boundingBox();
  expect(addBounds.x + addBounds.width).toBeLessThanOrEqual(testInfo.project.use.viewport.width);
  await expectViewportContained(page);
  await page.screenshot({ path: `/tmp/status-defaults-${testInfo.project.name}.png` });
  await page.route('**/api/status-defaults/apply', route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Test konfliktu konfiguracji' }) }), { times: 1 });
  await page.locator('[data-default-save]').click();
  await expect(page.locator('[data-default-counts]')).toContainText('Test konfliktu konfiguracji');
  await expect(page.locator(`[data-default-value="${configured.name.id}"]`)).toHaveValue('Silnik M1');
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect(page.locator('[data-default-save]')).toBeDisabled();
  await page.locator('[data-default-preview]').click();
  await expect(page.locator('[data-default-save]')).toBeEnabled();
  await page.locator('[data-default-save]').click();
  await expect(page.locator('[data-sc-tab="defaults"]')).toContainText('1');
  await page.locator('[data-default-preview]').click();
  await expect(page.locator('[data-default-counts]')).toContainText('Nowe: 0 · istniejące bez zmian: 1');
  const saved = await page.evaluate(async groupId => (await fetch('/api/status?controller=all').then(response => response.json())).filter(point => point.status_group_id === groupId), configured.group.id);
  expect(saved).toHaveLength(1);
  expect(saved[0].controller_id).toBe(configured.plcs[0].id);
  expect(saved[0].matrix_values[configured.note.id]).toBe('Sprawdź zasilanie');
  await page.locator(`[data-default-value="${configured.name.id}"]`).fill('Niezapisany szkic');
  await selectStatusConfigScope(page, configured.group.id, configured.subgroup.id);
  await expect(page.locator('.sc-detail-heading h3')).toHaveText('Napędy');
  await expect(page.locator('[data-default-rows] tr')).toHaveCount(0);
  await selectStatusConfigScope(page, configured.group.id);
  await expect(page.locator(`[data-default-value="${configured.name.id}"]`)).toHaveValue('Niezapisany szkic');
  await page.locator('#config-full-close').click();
  await expect(page.locator('#action-title')).toContainText('Odrzuć niezapisane');
  await page.locator('#action-cancel').click();
  await expect(page.locator('#config-full-dialog')).toBeVisible();
  await page.locator('[data-default-cancel]').click();
  await expect(page.locator(`[data-default-value="${configured.name.id}"]`)).toHaveValue('Silnik M1');
  await openStatusBoardOptions(page);
  await page.locator('#status-layout-export').click();
  await page.locator('[data-ui-tree-all]').uncheck();
  await page.locator('.ui-tree-branch').filter({ hasText: configured.group.name }).locator('[data-ui-tree-group]').check();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#action-submit').click();
  const download = await downloadPromise;
  const exported = JSON.parse(await (await import('node:fs/promises')).readFile(await download.path(), 'utf8'));
  expect(exported.groups).toHaveLength(1);
  expect(exported.groups[0].default_points.rows[0].values).toEqual({ 'Nazwa urządzenia': 'Silnik M1', Instrukcja: 'Sprawdź zasilanie' });
  expect(JSON.stringify(exported.groups[0].default_points)).not.toContain('controller_ids');
  await expectViewportContained(page);
});

test('konfigurator statusu wyrównuje opisy, pola tekstowe, listy i przyciski w wierszach', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `Wyrównanie-${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'settings'); await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(setup.board.id));
  await selectStatusConfigScope(page, setup.group.id);
  const rows = page.locator('.sc-column-table tbody tr');
  const checkCentres = async () => {
    const centres = await rows.evaluateAll(rows => rows.map(row => [...row.querySelectorAll('input,textarea,select,button')].filter(control => !control.hidden && control.getBoundingClientRect().height > 0).map(control => { const bounds = control.getBoundingClientRect(); return bounds.y + bounds.height / 2; })));
    centres.forEach(positions => expect(Math.max(...positions) - Math.min(...positions)).toBeLessThan(1));
  };
  await expect(rows).toHaveCount(3); await checkCentres();
  const selectDisplays = await page.locator('.sc-column-table select:not([hidden])').evaluateAll(selects => {
    const reference = document.createElement('select'); document.body.append(reference);
    const display = getComputedStyle(reference).display; reference.remove();
    return selects.map(select => ({ expected: display, actual: getComputedStyle(select).display }));
  });
  selectDisplays.forEach(display => expect(display.actual).toBe(display.expected));
  const heights = await rows.evaluateAll(rows => rows.map(row => [...row.querySelectorAll('input:not([type="checkbox"]),textarea,select,button')].filter(control => !control.hidden).map(control => control.getBoundingClientRect().height)));
  heights.forEach(values => expect(Math.max(...values) - Math.min(...values)).toBeLessThan(1));
  await page.screenshot({ path: `/tmp/status-config-aligned-${testInfo.project.name}.png` });
  const row = page.locator(`[data-status-config-column="${setup.checked.id}"]`);
  const description = row.locator('textarea');
  await description.fill('Opis kontroli z możliwością rozwinięcia pola i wpisania kilku linii.');
  await description.evaluate(control => { control.style.height = '72px'; });
  await checkCentres();
  await row.locator('[data-sc-column-field="field_type"]').selectOption('text');
  await expect(row.locator('[data-sc-column-field="state_set_id"]')).not.toBeVisible();
  await checkCentres();
  await page.locator('[data-sc-column-cancel]').click(); await page.locator('#config-full-close').click();
  await expectViewportContained(page);
});

test('konfigurator statusu rozdziela zakresy, edycję i kolejność oraz pokazuje dziedziczenie', async ({ page }, testInfo) => {
  const setup = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error); return result;
    };
    const board = await request('/api/status-boards', { name: `Konfigurator ${suffix}` });
    const hardware = await request('/api/status-groups', { name: 'Hardware', board_id: board.id });
    const safety = await request('/api/status-groups', { name: 'Safety', board_id: board.id });
    const name = await request(`/api/status-groups/${hardware.id}/columns`, { name: 'Device Name', column_role: 'basic', field_type: 'text', description: 'Nazwa urządzenia' });
    const type = await request(`/api/status-groups/${hardware.id}/columns`, { name: 'Device Type', column_role: 'basic', field_type: 'text' });
    const subgroup = await request(`/api/status-groups/${hardware.id}/subgroups`, { name: 'Napędy' });
    await Promise.all(Array.from({ length: 24 }, (_, index) => request('/api/status-groups', { name: `Dodatkowa grupa ${index + 1}`, board_id: board.id })));
    return { board, hardware, safety, name, type, subgroup };
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(setup.board.id));
  await selectStatusConfigScope(page, setup.hardware.id);
  const navigation = page.locator('[data-sc-mobile-nav]'); if (await navigation.isVisible()) await navigation.click();
  await page.locator('[data-sc-search]').fill('Hardware');
  expect(await page.locator(`[data-sc-tree-group="${setup.hardware.id}"]`).evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(150);
  await page.locator('[data-sc-search]').fill('');
  const sizes = await page.locator('.sc-tree-group').evaluateAll(groups => groups.slice(0, 2).map(group => { const bounds = group.getBoundingClientRect(); return { top: bounds.top, bottom: bounds.bottom, height: bounds.height }; }));
  expect(sizes.every(size => size.height < 50)).toBe(true);
  expect(sizes[1].top - sizes[0].bottom).toBeLessThan(12);
  expect(await page.locator('.sc-tree').evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await selectStatusConfigScope(page, setup.hardware.id, setup.subgroup.id);
  await expect(page.locator('.sc-layout-hint')).toContainText('Układ dziedziczony');
  await expect(page.locator('.sc-detail-content')).toContainText('Device Name');
  await expect(page.locator('.sc-column-name.edit-status-column')).toHaveCount(0);
  await page.locator('[data-sc-source]').click();
  await expect(page.locator('.sc-detail-heading h3')).toHaveText('Hardware');
  await expect(page.locator('[data-sc-column-field="name"]')).toHaveCount(2);
  await expect(page.locator('.sc-column-section').first().locator('[data-sc-column-field="field_type"]')).toHaveCount(0);
  await expect(page.locator('.sc-column-section').first().locator('thead')).not.toContainText('Typ pola');
  await expect(page.locator('.edit-status-column')).toHaveCount(0);
  const row = page.locator(`[data-status-config-column="${setup.name.id}"]`);
  await expect(row.locator('.delete-status-column')).toHaveText('Usuń');
  await row.locator('[data-sc-column-field="description"]').fill('Oznaczenie zgodne ze schematem');
  const beforeSave = await page.evaluate(async ({ groupId, columnId }) => (await fetch('/api/config').then(r => r.json())).status_groups.find(group => group.id === groupId).own_columns.find(column => column.id === columnId).description, { groupId: setup.hardware.id, columnId: setup.name.id });
  expect(beforeSave).toBe('Nazwa urządzenia');
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await page.locator('[data-sc-column-save]').click();
  await expect(row.locator('[data-sc-column-field="description"]')).toHaveValue('Oznaczenie zgodne ze schematem');
  await expect(page.locator('[data-sc-column-save]')).toBeDisabled();
  await row.locator('[data-sc-column-field="name"]').fill('Niezapisana nazwa');
  await page.locator('#config-full-close').click();
  await expect(page.locator('#action-title')).toContainText('Odrzuć niezapisane');
  await page.locator('#action-cancel').click();
  await page.locator('[data-sc-tab="defaults"]').click();
  await page.locator('[data-sc-tab="layout"]').click();
  await expect(row.locator('[data-sc-column-field="name"]')).toHaveValue('Niezapisana nazwa');
  await page.locator('[data-sc-column-cancel]').click();
  await expect(row.locator('[data-sc-column-field="name"]')).toHaveValue('Device Name');
  await page.locator('[data-sc-order="basic"]').click();
  await page.locator(`[data-sc-order-row="${setup.type.id}"] [data-sc-order-move$=":up"]`).click();
  await page.locator('#action-submit').click();
  await expect(page.locator('.sc-column-section').first().locator('tbody tr').first()).toHaveAttribute('data-status-config-column', String(setup.type.id));
  await page.locator('.add-status-column[data-column-role="subpoint"]').click();
  await page.locator('#action-fields [name="name"]').fill('Gotowość');
  await page.locator('#action-submit').click();
  const statusRow = page.locator('.sc-column-section').last().locator('tbody tr').first();
  await expect(statusRow.locator('[data-sc-column-field="name"]')).toHaveValue('Gotowość');
  expect(await statusRow.locator('[data-sc-column-field="field_type"]').evaluate(element => element.getBoundingClientRect().width)).toBeLessThan(100);
  expect(await statusRow.locator('[data-sc-column-field="description"]').evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThanOrEqual(190);
  await statusRow.locator('[data-sc-column-field="field_type"]').selectOption('text');
  await expect(statusRow.locator('[data-sc-column-field="state_set_id"]')).not.toBeVisible();
  await expect(statusRow.locator('[data-sc-column-field="include_in_progress"]')).toBeDisabled();
  await expect(statusRow.locator('[data-sc-column-field="include_in_progress"]')).not.toBeChecked();
  await page.locator('[data-sc-column-save]').click();
  await expect(page.locator('[data-sc-column-save]')).toBeDisabled();
  await statusRow.locator('[data-sc-column-field="field_type"]').selectOption('status');
  await statusRow.locator('[data-sc-column-field="include_in_progress"]').check();
  await page.locator('[data-sc-column-save]').click();
  await expect(page.locator('[data-sc-column-save]')).toBeDisabled();
  const typeRow = page.locator(`[data-status-config-column="${setup.type.id}"]`);
  await typeRow.locator('[data-sc-column-field="name"]').fill('Device Name');
  await page.locator('[data-sc-column-save]').click();
  await expect(page.locator('[data-sc-column-feedback]')).toContainText('już istnieje');
  await expect(typeRow.locator('[data-sc-column-field="name"]')).toHaveValue('Device Name');
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await page.locator('[data-sc-column-cancel]').click();
  await expect(typeRow.locator('[data-sc-column-field="name"]')).toHaveValue('Device Type');
  await page.screenshot({ path: `/tmp/status-inline-${testInfo.project.name}.png` });
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.add-status-subgroup').click();
  await page.locator('#action-fields [name="name"]').fill('Czujniki');
  await page.locator('#action-submit').click();
  await expect(page.locator('.sc-detail-heading h3')).toHaveText('Czujniki');
  await expect(page.locator('.sc-layout-hint')).toContainText('Układ dziedziczony');
  await expect(page.locator('.sc-detail-content')).toContainText('Gotowość');
  await expect(page.locator('.sc-field-type').last()).toHaveText('Status');
  const openOrder = async () => {
    const mobile = page.locator('[data-sc-mobile-nav]');
    if (await mobile.isVisible() && await mobile.getAttribute('aria-expanded') !== 'true') await mobile.click();
    await page.locator('[data-sc-order="groups"]').click();
    await page.locator(`[data-sc-order-row="${setup.safety.id}"] [data-sc-order-move$=":up"]`).click();
  };
  await openOrder(); await page.locator('#action-cancel').click();
  let groups = await page.evaluate(async boardId => (await fetch('/api/config').then(r => r.json())).status_groups.filter(group => group.board_id === boardId), setup.board.id);
  expect(groups.filter(group => [setup.hardware.id, setup.safety.id].includes(group.id)).map(group => group.id)).toEqual([setup.hardware.id, setup.safety.id]);
  await openOrder(); await page.locator('#action-submit').click();
  await expect(page.locator('.sc-group-name').first()).toHaveAttribute('data-sc-scope', `${setup.safety.id}:0`);
  await selectStatusConfigScope(page, setup.hardware.id);
  const mobile = page.locator('[data-sc-mobile-nav]'); if (await mobile.isVisible()) await mobile.click();
  await page.locator('[data-sc-search]').fill('Napędy');
  await expect(page.locator(`[data-sc-tree-group="${setup.hardware.id}"]`)).toBeVisible();
  await expect(page.locator(`[data-sc-tree-group="${setup.safety.id}"]`)).toBeHidden();
  await page.locator(`[data-sc-scope="${setup.hardware.id}:${setup.subgroup.id}"]`).click();
  await expect(page.locator('.sc-detail-heading h3')).toHaveText('Napędy');
  await expectViewportContained(page);
  await page.screenshot({ path: `/tmp/status-configurator-${testInfo.project.name}.png` });
  await page.locator('[data-sc-tab="defaults"]').click();
  await page.locator('[data-default-add]').click();
  await expect(page.locator('[data-default-title]')).toHaveCount(0);
  await page.locator('[data-default-value]').first().fill('Szkic usuwanej podgrupy');
  await page.locator('[data-sc-tab="layout"]').click();
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.delete-status-subgroup').click();
  await page.locator('#action-submit').click();
  await expect(page.locator('.sc-detail-heading h3')).toHaveText('Hardware');
  await expect(page.locator(`[data-sc-scope="${setup.hardware.id}:${setup.subgroup.id}"]`)).toHaveCount(0);
  await typeRow.locator('[data-sc-column-field="description"]').fill('Zachowany szkic innej kolumny');
  const removedId = await statusRow.getAttribute('data-status-config-column');
  await statusRow.locator('.delete-status-column').click();
  await page.locator('#action-submit').click();
  await expect(page.locator(`[data-status-config-column="${removedId}"]`)).toHaveCount(0);
  await expect(typeRow.locator('[data-sc-column-field="description"]')).toHaveValue('Zachowany szkic innej kolumny');
  await page.locator('[data-sc-column-save]').click();
  await expect(page.locator('#toast')).toHaveText('Konfiguracja kolumn została zapisana');
  await expect(page.locator('[data-sc-column-save]')).toBeDisabled();
  await expect(page.locator('[data-sc-column-dirty]')).toHaveText('');
  await page.locator('#config-full-close').click();
  await expect(page.locator('#config-full-dialog')).not.toBeVisible();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
});

test('zestawy stanów można konfigurować i przypisywać podpunktom bez utraty wcześniejszego stanu', async ({ page }, testInfo) => {
  const setup = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error); return result;
    };
    const board = await request('/api/status-boards', { name: `Zestawy ${suffix}` });
    const group = await request('/api/status-groups', { name: 'Hardware', board_id: board.id });
    const text = await request(`/api/status-groups/${group.id}/columns`, { name: 'Urządzenie', column_role: 'basic', field_type: 'text' });
    const check = await request(`/api/status-groups/${group.id}/columns`, { name: 'Odbiór', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    const config = await fetch('/api/config').then(r => r.json());
    const plcs = await fetch('/api/controllers').then(r => r.json());
    const point = await request('/api/status', { board_id: board.id, controller: plcs[0].code, status_group_id: group.id, status: 'In progress', matrix_values: { [text.id]: 'Napęd M1', [check.id]: 'In progress' } });
    return { board, group, check, point, progress: config.status_workflow_states.find(state => state.value === 'In progress').id };
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(setup.board.id));
  await openStatusBoardOptions(page); await page.locator('#status-states-open').click();
  await page.locator('[data-state-set-new]').click();
  const setName = `Odbiór ${testInfo.project.name}`;
  await page.locator('#action-fields [name="name"]').fill(setName);
  await page.locator(`[data-ui-multiselect="state_ids"] input[value="${setup.progress}"]`).uncheck();
  await page.locator('#action-submit').click();
  await expect(page.locator('[data-state-set-select] option:checked')).toHaveText(setName);
  const setId = await page.locator('[data-state-set-select]').inputValue();
  await page.locator('#new-status-state').click();
  const stateName = `Odebrane ${testInfo.project.name}`;
  await page.locator('#action-fields [name="label"]').fill(stateName);
  await page.locator('#action-fields [name="counts_as_done"]').check();
  await page.locator('#action-submit').click();
  await expect(page.locator('.status-state-config')).toContainText(stateName);
  await page.locator('#status-states-back').click();
  await selectStatusConfigScope(page, setup.group.id);
  const column = page.locator(`[data-status-config-column="${setup.check.id}"]`);
  await column.locator('[data-sc-column-field="state_set_id"]').selectOption(setId);
  await page.locator('[data-sc-column-save]').click();
  await expect(page.locator('[data-sc-column-save]')).toBeDisabled();
  await page.screenshot({ path: `/tmp/status-state-sets-${testInfo.project.name}.png` });
  await page.locator('.add-status-column[data-column-role="subpoint"]').click();
  await page.locator('#action-fields [name="name"]').fill('Drugi odbiór');
  await page.locator('#action-fields [name="state_set_id"]').selectOption(setId);
  await page.locator('#action-submit').click();
  await expect(page.locator('[data-sc-column-field="state_set_id"]').last()).toHaveValue(setId);
  await page.locator('#config-full-close').click();
  await openView(page, 'status');
  await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const cell = page.locator(`[data-status-cell][data-id="${setup.point.id}"][data-column="${setup.check.id}"]`);
  await cell.click();
  await expect(page.locator('.matrix-status-options')).toContainText(stateName);
  await expect(page.locator('[data-matrix-status-value="In progress"]')).toContainText('wcześniejszy stan');
  await page.locator('[data-matrix-status-value]').filter({ hasText: stateName }).click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  await cell.click();
  await expect(page.locator('[data-matrix-status-value="In progress"]')).toHaveCount(0);
  await expect(page.locator('.matrix-status-options')).toContainText(stateName);
  await page.locator('.matrix-status-popover .cancel').click();
  await expectViewportContained(page);
});

async function createPivotExample(page, suffix) {
  return page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const value = await response.json(); if (!response.ok) throw new Error(value.error); return value;
    };
    const board = await request('/api/status-boards', { name: `Dokumentacja ${suffix}` });
    const group = await request('/api/status-groups', { name: 'Documentation', board_id: board.id });
    const basic = await request(`/api/status-groups/${group.id}/columns`, { name: 'Type of documentation', field_type: 'text', column_role: 'basic' });
    const delivered = await request(`/api/status-groups/${group.id}/columns`, { name: 'Delivered', field_type: 'status', include_in_progress: 1 });
    const checked = await request(`/api/status-groups/${group.id}/columns`, { name: 'Checked', field_type: 'status', include_in_progress: 1 });
    const subgroup = await request(`/api/status-groups/${group.id}/subgroups`, { name: 'Safety' });
    const other = await request(`/api/status-groups/${group.id}/subgroups`, { name: 'Other' });
    const plcs = await fetch('/api/controllers').then(r => r.json());
    const points = [];
    for (const [title, plc, scope, first, second] of [
      ['BFW', plcs[0], null, 'Done', 'In progress'], ['Eplan', plcs[0], null, 'Never checked', 'Never checked'],
      ['BFW', plcs[1], null, 'Never checked', 'Done'], ['Safety layout', plcs[0], subgroup.id, 'Done', 'Done'],
      ['Checklist', plcs[0], other.id, 'Never checked', 'Never checked']
    ]) points.push(await request('/api/status', { controller: plc.code, board_id: board.id, status_group_id: group.id, status_subgroup_id: scope, status: 'Never checked', matrix_values: { [basic.id]: title, [delivered.id]: first, [checked.id]: second } }));
    return { board, group, basic, delivered, checked, subgroup, other, points, plcs: plcs.slice(0, 2) };
  }, suffix);
}

test('Status Pivot ma osobny widok grupy i podgrup oraz edytuje właściwy punkt na właściwym PLC', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(setup.board.id));
  await selectStatusConfigScope(page, setup.group.id, setup.subgroup.id);
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.sc-detail-heading .edit-status-subgroup').click();
  await page.locator('#action-fields [name="pivot_view"]').check();
  await page.locator('#action-submit').click();
  await expect(page.locator('.sc-pivot-badge')).toHaveText('Pivot');
  await page.locator('#config-full-close').click(); await openView(page, 'status');
  await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const group = page.locator(`[data-status-matrix-group="${setup.group.id}"]`);
  await expect(group.locator('.direct .status-pivot-table')).toHaveCount(0);
  await expect(group.locator(`[data-status-matrix-subgroup="${setup.subgroup.id}"] .status-pivot-table`)).toHaveCount(1);
  await expect(group.locator(`[data-status-matrix-subgroup="${setup.other.id}"] .status-pivot-table`)).toHaveCount(0);
  await openView(page, 'settings'); await page.locator('[data-config-panel="status_matrix"]').click();
  await selectStatusConfigScope(page, setup.group.id);
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.sc-detail-heading .edit-status-group').click();
  await page.locator('#action-fields [name="pivot_view"]').check();
  await page.locator('#action-cancel').click();
  await page.locator('.sc-detail-heading > .sc-menu > summary').click();
  await page.locator('.sc-detail-heading .edit-status-group').click();
  await expect(page.locator('#action-fields [name="pivot_view"]')).not.toBeChecked();
  await page.locator('#action-fields [name="pivot_view"]').check(); await page.locator('#action-submit').click();
  await page.locator('#config-full-close').click(); await openView(page, 'status');
  await expect(group.locator('.direct .status-pivot-table')).toHaveCount(1);
  const firstTable = group.locator('.direct .status-pivot-table').first();
  await expect(firstTable.locator('thead [data-status-comparison-document] > b')).toHaveText(['BFW', 'Eplan']);
  await expect(firstTable.locator('[data-status-comparison-scope]')).toHaveCount(2);
  for (const plc of setup.plcs) {
    const scope = firstTable.locator(`[data-status-comparison-scope="plc:${plc.id}"] th`);
    await expect(scope).toContainText(plc.group_path_label || plc.group_name || plc.leaf_code || plc.code);
    await expect(scope.locator('small')).toHaveText(plc.leaf_code || plc.code);
  }
  await expect(firstTable.locator('thead tr')).toHaveCount(2);
  await expect(firstTable.locator('thead tr:last-child th > span')).toHaveText(['Delivered', 'Checked', 'Delivered', 'Checked']);
  await expect(firstTable.locator('thead [data-status-comparison-document]').first()).toHaveAttribute('colspan', '2');
  await expect(group.locator('.direct .status-comparison-legend')).toHaveCount(0);
  await expect(firstTable.locator('thead [data-status-cell]')).toHaveCount(0);
  expect((await firstTable.locator('thead .status-comparison-scope-label').boundingBox()).width).toBeGreaterThanOrEqual(page.viewportSize().width <= 700 ? 159 : 239);
  const initialWidths = await firstTable.locator('thead [data-status-comparison-field]').evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width));
  for (const width of initialWidths) expect(width).toBeGreaterThanOrEqual(87);
  expect(await firstTable.evaluate(wrap => wrap.querySelector('table').getBoundingClientRect().width + 1 >= wrap.clientWidth)).toBe(true);
  const unchanged = await page.evaluate(async board => (await fetch(`/api/status?board_id=${board}`).then(r => r.json())).map(point => ({ id: point.id, values: point.matrix_values, status: point.status, updated_at: point.updated_at })), setup.board.id);
  expect(unchanged.sort((a,b) => a.id-b.id)).toEqual(setup.points.map(point => ({ id: point.id, values: point.matrix_values, status: point.status, updated_at: point.updated_at })).sort((a,b) => a.id-b.id));
  for (const mode of ['global', 'within', '']) {
    await page.locator('#status-group-functional').click();
    await page.locator('#action-fields [name="mode"]').selectOption(mode); await page.locator('#action-submit').click();
    await expect(group.locator('.direct .status-pivot-table')).toHaveCount(1);
    await expect(firstTable.locator('thead [data-status-comparison-document]')).toHaveCount(2);
    await expect(group.locator(`[data-status-matrix-subgroup="${setup.other.id}"] tr[data-id]`)).toHaveCount(1);
  }
  await firstTable.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `/tmp/status-comparison-${testInfo.project.name}.png` });
  const button = group.locator(`[data-status-cell][data-id="${setup.points[0].id}"][data-column="${setup.checked.id}"]`);
  await button.click(); await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  const edited = await page.evaluate(async id => fetch(`/api/status/${id}`).then(r => r.json()), setup.points[0].id);
  expect(edited.matrix_values[setup.checked.id]).toBe('Done');
  const update = firstTable.locator(`[data-status-comparison-update="${setup.points[0].id}"]`);
  const actions = firstTable.locator(`[data-status-comparison-actions="${setup.points[0].id}"]`);
  await expect(update).toHaveAttribute('colspan', '2');
  await expect(update.locator('time')).toHaveAttribute('datetime', edited.progress_updated_at);
  await expect(update).toContainText(edited.progress_updated_by_name);
  await expect(actions).toHaveAttribute('colspan', '2');
  await expect(actions.locator('[data-status-open]')).toHaveText('Szczegóły / edycja');
  const valueRow = firstTable.locator(`[data-status-comparison-scope="plc:${setup.plcs[0].id}"]`);
  await expect(valueRow.locator('th')).toHaveAttribute('rowspan', '3');
  await expect(valueRow.locator('[data-status-open], time')).toHaveCount(0);
  const updateBox = await update.boundingBox(), actionBox = await actions.boundingBox(), buttonBox = await actions.locator('button').boundingBox();
  expect(updateBox.y).toBeGreaterThan((await button.boundingBox()).y);
  expect(actionBox.y).toBeGreaterThanOrEqual(updateBox.y + updateBox.height - 1);
  expect(Math.abs(buttonBox.x + buttonBox.width / 2 - actionBox.x - actionBox.width / 2)).toBeLessThan(2);
  const missing = firstTable.locator(`[data-status-comparison-scope="plc:${setup.plcs[1].id}"] .status-comparison-missing`);
  await expect(missing).toHaveAttribute('colspan', '2'); await expect(missing).toHaveAttribute('rowspan', '3');
  await expect(missing).toHaveText('—');
  await page.screenshot({ path: `/tmp/status-pivot-metadata-${testInfo.project.name}.png` });
  const editedWidths = await firstTable.locator('thead [data-status-comparison-field]').evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width));
  editedWidths.forEach((width, index) => expect(Math.abs(width - initialWidths[index])).toBeLessThan(2));
  const otherPlc = await page.evaluate(async id => fetch(`/api/status/${id}`).then(r => r.json()), setup.points[2].id);
  expect(otherPlc.matrix_values).toEqual(setup.points[2].matrix_values);
  await firstTable.locator(`[data-status-open="${setup.points[0].id}"]`).click();
  await page.locator('#edit-record').click();
  await page.locator(`#modal [data-matrix-value][data-column="${setup.basic.id}"]`).fill('BFW rev. 2');
  await page.locator('#record-save').click();
  await expect(page.locator('#modal')).not.toBeVisible();
  await expect(firstTable.locator('thead')).toContainText('BFW rev. 2');
  await expect(firstTable.locator('thead [data-status-comparison-document]')).toHaveCount(3);
  await firstTable.locator(`[data-status-open="${setup.points[0].id}"]`).click();
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator(`#modal [data-matrix-value][data-column="${setup.basic.id}"]`)).toHaveValue('BFW rev. 2');
  await page.locator('#close').click();
  await expect(page.locator('#title')).toHaveText('Status');
  await openView(page, 'settings'); await page.locator('[data-config-panel="status_matrix"]').click();
  for (const subgroupId of [null, setup.subgroup.id]) {
    await selectStatusConfigScope(page, setup.group.id, subgroupId);
    await page.locator('.sc-detail-heading > .sc-menu > summary').click();
    await page.locator(`.sc-detail-heading .edit-status-${subgroupId ? 'subgroup' : 'group'}`).click();
    await expect(page.locator('#action-fields [name="pivot_view"]')).toBeChecked();
    await page.locator('#action-fields [name="pivot_view"]').uncheck();
    await page.locator('#action-submit').click();
    await expect(page.locator('.sc-pivot-badge')).toHaveCount(0);
  }
  await page.locator('#config-full-close').click();
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await expect(group.locator('.status-pivot-table')).toHaveCount(0);
  await expect(group.locator('tr[data-id]')).toHaveCount(5);
  const headingFonts = await group.locator('thead th').evaluateAll(headers => headers.map(header => {
    const label = header.querySelector('.matrix-sort-button > span') || header.querySelector(':scope > span') || header;
    const style = getComputedStyle(label);
    return [style.fontFamily, style.fontSize, style.fontWeight];
  }));
  expect(new Set(headingFonts.map(font => JSON.stringify(font))).size).toBe(1);
  await expectViewportContained(page);
});

test('Pivot wypełnia szerokość okna, zachowuje minima i ręczne rozmiary kolumn', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `Szerokość-${testInfo.project.name}-${Date.now()}`);
  await page.evaluate(async group => fetch(`/api/status-groups/${group.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...group, pivot_view: 1 }) }), setup.group);
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const table = page.locator(`[data-status-matrix-group="${setup.group.id}"] .direct .status-pivot-table`);
  const originalViewport = page.viewportSize();
  const checkFit = async () => {
    await expect.poll(() => table.evaluate(wrap => Math.abs(wrap.querySelector('table').getBoundingClientRect().width - Math.max(wrap.clientWidth, parseFloat(wrap.querySelector('table').style.minWidth))))).toBeLessThan(2);
    const widths = await table.locator('colgroup col').evaluateAll(columns => columns.map(column => column.getBoundingClientRect().width));
    expect(widths[0]).toBeGreaterThanOrEqual(159);
    widths.slice(1).forEach(width => expect(width).toBeGreaterThanOrEqual(87));
  };
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 1280, height: 720 }]) {
    await page.setViewportSize(viewport); await checkFit();
    if (viewport.width > 700) expect(await table.evaluate(wrap => wrap.scrollWidth - wrap.clientWidth)).toBeLessThan(2);
    else expect(await table.evaluate(wrap => wrap.scrollWidth > wrap.clientWidth)).toBe(true);
  }
  // Resize every column, including the final automatic column, in a table that already fills the viewport.
  const headings = table.locator('thead [data-status-column-key]');
  for (let index = 0; index < await headings.count(); index++) {
    const heading = headings.nth(index), handle = heading.locator('[data-status-column-resizer]');
    await handle.scrollIntoViewIfNeeded();
    const before = (await heading.boundingBox()).width, box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2); await page.mouse.up();
    expect(Math.abs((await heading.boundingBox()).width - before - 20)).toBeLessThan(2);
  }
  const resized = await headings.evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width));
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const restored = await headings.evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width));
  restored.forEach((width, index) => expect(Math.abs(width - resized[index])).toBeLessThan(2));
  await page.setViewportSize({ width: 390, height: 844 }); await checkFit();
  expect((await table.locator('thead .status-comparison-scope-label').boundingBox()).width).toBeLessThan(200);
  await page.setViewportSize(originalViewport); await expectViewportContained(page);
});

test('porównanie Pivot zachowuje duplikaty, tekst, drzewo obszarów i przewinięcie po edycji', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `Macierz-${testInfo.project.name}-${Date.now()}`);
  const extra = await page.evaluate(async setup => {
    const request = async (path, method, body) => {
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error); return data;
    };
    await request(`/api/status-groups/${setup.group.id}`, 'PATCH', { ...setup.group, pivot_view: 1 });
    const version = await request(`/api/status-groups/${setup.group.id}/columns`, 'POST', { name: 'Wersja', column_role: 'basic', field_type: 'text' });
    const note = await request(`/api/status-groups/${setup.group.id}/columns`, 'POST', { name: 'Uwagi', column_role: 'subpoint', field_type: 'text' });
    await request(`/api/status/${setup.points[0].id}/cells/${version.id}`, 'PATCH', { value: 'R2' });
    const point = (plc, title, values = {}) => request('/api/status', 'POST', { controller: plc.code, board_id: setup.board.id, status_group_id: setup.group.id, matrix_values: { [setup.basic.id]: title, ...values } });
    const duplicate = await point(setup.plcs[0], 'BFW', { [version.id]: 'R2', [note.id]: 'Osobny punkt' });
    const area = await request('/api/controller-groups', 'POST', { name: `Linia porównawcza ${setup.board.id}` });
    const plcs = [];
    for (let index = 1; index <= 18; index++) {
      const plc = await request('/api/controllers', 'POST', { group_id: area.id, leaf_code: `CMP${index}` });
      plcs.push(plc); await point(plc, 'BFW');
    }
    for (let index = 1; index <= 6; index++) await point(plcs[0], `Document ${index}`);
    const last = await point(plcs.at(-1), 'Document 6');
    return { version, note, duplicate, area, plcs, last };
  }, setup);
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const table = page.locator(`[data-status-matrix-group="${setup.group.id}"] .direct .status-pivot-table`);
  await expect(table).toHaveCount(1); await expect(table.locator('thead tr')).toHaveCount(2);
  await expect(table.locator('thead [data-status-comparison-document]')).toHaveCount(9);
  await expect(table.locator('thead')).toContainText('Wersja: R2');
  await expect(table.locator('[data-status-comparison-scope] > th')).toHaveCount(20);
  const duplicates = table.locator(`[data-status-comparison-scope="plc:${setup.plcs[0].id}"]`);
  await expect(duplicates).toHaveCount(2);
  await expect(duplicates.locator('th')).toHaveAttribute('rowspan', '6');
  for (const point of [setup.points[0], extra.duplicate]) {
    await expect(duplicates.locator(`td[data-status-comparison-point="${point.id}"]`)).toHaveCount(3);
    await expect(duplicates.locator(`td[data-status-comparison-point="${point.id}"] .status-comparison-identifier:not([aria-hidden])`)).toHaveText(point.test_id);
    await expect(table.locator(`[data-status-open="${point.id}"]`)).toHaveCount(1);
  }
  const note = table.locator(`[data-status-cell][data-id="${extra.duplicate.id}"][data-column="${extra.note.id}"]`);
  await expect(note).toHaveText('Osobny punkt');
  await note.click(); await page.locator('.matrix-text-popover input').fill('Sprawdzono duplikat');
  await page.locator('.matrix-text-popover .confirm').click(); await expect(note).toHaveText('Sprawdzono duplikat');
  await expect(table.locator('.status-comparison-empty').first()).toHaveText('—');
  const areaToggle = table.locator(`.status-comparison-area [data-status-global-toggle]`).filter({ hasText: 'Linia porównawcza' });
  await areaToggle.click(); await expect(table.locator('[data-status-comparison-scope] > th')).toHaveCount(2);
  await areaToggle.click(); await expect(table.locator('[data-status-comparison-scope] > th')).toHaveCount(20);
  const before = await table.evaluate(element => {
    const top = element.querySelector('thead').getBoundingClientRect().top;
    const left = element.querySelector('tbody th').getBoundingClientRect().left;
    element.scrollTop = 120; element.scrollLeft = 100;
    return { top, left, scrollable: element.scrollHeight > element.clientHeight };
  });
  expect(before.scrollable).toBe(true);
  const after = await table.evaluate(element => ({ top: element.querySelector('thead').getBoundingClientRect().top, left: element.querySelector('tbody th').getBoundingClientRect().left }));
  expect(Math.abs(after.top - before.top)).toBeLessThan(2); expect(Math.abs(after.left - before.left)).toBeLessThan(2);
  const heading = table.locator('thead tr:last-child th').last();
  const handle = heading.locator('[data-status-column-resizer]'); await handle.scrollIntoViewIfNeeded();
  const width = (await heading.boundingBox()).width, bounds = await handle.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2); await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 30, bounds.y + bounds.height / 2); await page.mouse.up();
  expect(Math.abs((await heading.boundingBox()).width - (width + 30))).toBeLessThan(2);
  await table.locator(`[data-status-cell][data-id="${extra.last.id}"][data-column="${setup.checked.id}"]`).click();
  const position = await table.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }));
  expect(position.left).toBeGreaterThan(0); expect(position.top).toBeGreaterThan(0);
  await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  expect(await table.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }))).toEqual(position);
  await expectViewportContained(page);
});

test('Pivot obsługuje mieszane podpunkty, własne stany i układy bez widocznych pól', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `Nietypowy-${testInfo.project.name}-${Date.now()}`);
  const extra = await page.evaluate(async setup => {
    const request = async (path, method, body) => {
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const value = await response.json(); if (!response.ok) throw new Error(value.error); return value;
    };
    await request(`/api/status-groups/${setup.group.id}`, 'PATCH', { ...setup.group, pivot_view: 1 });
    const note = await request(`/api/status-groups/${setup.group.id}/columns`, 'POST', { name: 'Opis dla pracownika — dłuższa nazwa pola', column_role: 'subpoint', field_type: 'text' });
    const set = await request('/api/status-state-sets', 'POST', { name: `Odbiór ${setup.board.id}`, state_ids: [] });
    const custom = await request('/api/status-workflow-states', 'POST', { state_set_id: set.id, label: `Zaakceptowane ${setup.board.id}`, icon: '✓', counts_as_done: 1 });
    const check = await request(`/api/status-groups/${setup.group.id}/columns`, 'POST', { name: 'Odbiór końcowy', column_role: 'subpoint', field_type: 'status', state_set_id: set.id, include_in_progress: 1 });
    const own = await request(`/api/status-groups/${setup.group.id}/subgroups`, 'POST', { name: 'Własny układ', pivot_view: 1 });
    const ownName = await request(`/api/status-groups/${setup.group.id}/subgroups/${own.id}/columns`, 'POST', { name: 'Osobna nazwa', column_role: 'basic', field_type: 'text' });
    const ownCheck = await request(`/api/status-groups/${setup.group.id}/subgroups/${own.id}/columns`, 'POST', { name: 'Osobna kontrola', column_role: 'subpoint', field_type: 'status', state_set_id: set.id });
    await request('/api/status', 'POST', { controller: setup.plcs[0].code, board_id: setup.board.id, status_group_id: setup.group.id, status_subgroup_id: own.id, matrix_values: { [ownName.id]: 'Osobny dokument', [ownCheck.id]: custom.value } });
    const group = name => request('/api/status-groups', 'POST', { name, board_id: setup.board.id, pivot_view: 1 });
    const column = (group, name, role = 'subpoint', type = 'text') => request(`/api/status-groups/${group.id}/columns`, 'POST', { name, column_role: role, field_type: type });
    const point = (group, body) => request('/api/status', 'POST', { controller: setup.plcs[0].code, board_id: setup.board.id, status_group_id: group.id, ...body });
    const basicOnly = await group('Tylko kolumny podstawowe');
    const name = await column(basicOnly, 'Nazwa', 'basic');
    const basicPoint = await point(basicOnly, { matrix_values: { [name.id]: 'BFW' } });
    const textOnly = await group('Tylko podpunkty tekstowe');
    const text = await column(textOnly, 'Uwagi');
    const textPoint = await point(textOnly, { function_detail: 'Kontrola bez kolumn podstawowych', matrix_values: { [text.id]: 'Tekst przed edycją' } });
    const noColumns = await group('Bez kolumn');
    const emptyPoint = await point(noColumns, { function_detail: 'Punkt bez skonfigurowanych kolumn' });
    return { note, custom, check, own, basicOnly, basicPoint, textOnly, text, textPoint, noColumns, emptyPoint };
  }, setup);
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const group = page.locator(`[data-status-matrix-group="${setup.group.id}"]`);
  const table = group.locator('.direct .status-pivot-table');
  await expect(table.locator('thead [data-status-comparison-document]').first()).toHaveAttribute('colspan', '4');
  const own = group.locator(`[data-status-matrix-subgroup="${extra.own.id}"]`);
  await expect(own.locator('thead [data-status-comparison-document]')).toHaveAttribute('colspan', '1');
  await expect(own.locator('thead tr:last-child th > span')).toHaveText(['Osobna kontrola']);
  await expect(table.locator('thead tr:last-child th > span')).toHaveText(Array(2).fill(['Delivered', 'Checked', extra.note.name, 'Odbiór końcowy']).flat());
  const customCell = table.locator(`[data-status-cell][data-id="${setup.points[0].id}"][data-column="${extra.check.id}"]`);
  await customCell.click();
  await expect(page.locator('.matrix-status-options')).toContainText(extra.custom.label);
  await expect(page.locator('[data-matrix-status-value="Done"]')).toHaveCount(0);
  await page.locator(`[data-matrix-status-value="${extra.custom.value}"]`).click();
  const picker = page.locator('#status-panel .column-picker'); await picker.locator(':scope > summary').click();
  const options = picker.locator('.column-picker-group').filter({ has: page.locator('summary > span', { hasText: setup.group.name }) });
  await options.locator(':scope > summary').click();
  await options.locator(`[data-column-toggle="matrix_${setup.delivered.id}"]`).uncheck();
  await expect(table.locator('thead [data-status-comparison-document]').first()).toHaveAttribute('colspan', '3');
  await expect(table.locator('thead [data-status-comparison-field]').first()).toHaveAttribute('data-status-comparison-field', String(setup.checked.id));
  await expect(picker).toHaveAttribute('open', '');
  await options.locator('[data-column-group-clear]').click();
  await expect(table.locator('thead tr:last-child th > span')).toHaveText(['Szczegóły', 'Szczegóły']);
  await expect(group.locator('.direct .status-comparison-notice')).toContainText('Wszystkie podpunkty są ukryte');
  await expect(table.locator(`[data-status-open="${setup.points[0].id}"]`)).toHaveCount(1);
  await options.locator('[data-column-group-all]').click();
  await expect(table.locator('thead [data-status-comparison-document]').first()).toHaveAttribute('colspan', '4');
  const common = picker.locator('.column-picker-group').filter({ has: page.locator('summary > span', { hasText: 'Wspólne' }) });
  await common.locator(':scope > summary').click();
  await common.locator('[data-column-toggle="progress_updated"]').uncheck();
  await expect(table.locator('[data-status-comparison-update]')).toHaveCount(0);
  await expect(table.locator('tbody th').first()).toHaveAttribute('rowspan', '2');
  await expect(table.locator(`[data-status-comparison-actions="${setup.points[0].id}"]`)).toHaveAttribute('colspan', '4');
  await common.locator('[data-column-toggle="progress_updated"]').check();
  await expect(table.locator('tbody th').first()).toHaveAttribute('rowspan', '3');
  await expect(table.locator(`[data-status-comparison-update="${setup.points[0].id}"]`)).toHaveAttribute('colspan', '4');
  await picker.locator(':scope > summary').click();
  const basic = page.locator(`[data-status-matrix-group="${extra.basicOnly.id}"]`);
  await expect(basic.locator('.status-comparison-notice')).toContainText('Brak podpunktów');
  await basic.locator(`[data-status-open="${extra.basicPoint.id}"]`).click(); await expect(page.locator('#modal')).toBeVisible(); await page.locator('#close').click();
  const empty = page.locator(`[data-status-matrix-group="${extra.noColumns.id}"]`);
  await expect(empty.locator('thead')).toContainText('Punkt bez skonfigurowanych kolumn');
  await expect(empty.locator(`[data-status-open="${extra.emptyPoint.id}"]`)).toHaveCount(1);
  const text = page.locator(`[data-status-matrix-group="${extra.textOnly.id}"]`);
  await expect(text.locator('thead')).toContainText('Kontrola bez kolumn podstawowych');
  await expect(text.locator('thead tr:last-child')).toHaveText('Uwagi');
  await text.locator(`[data-status-cell][data-id="${extra.textPoint.id}"][data-column="${extra.text.id}"]`).click();
  await page.locator('.matrix-text-popover input').fill('Dłuższy tekst po edycji, który może zawijać się w komórce');
  await page.locator('.matrix-text-popover .confirm').click();
  await expect(text.locator('.matrix-text-value')).toHaveText('Dłuższy tekst po edycji, który może zawijać się w komórce');
  await page.screenshot({ path: `/tmp/status-pivot-edge-${testInfo.project.name}.png` });
  await expectViewportContained(page);
});

test('własne stany można ukrywać i porządkować, a zmiana ukończenia przelicza postęp Statusu', async ({ page }, testInfo) => {
  const setup = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error); return data;
    };
    const custom = await request('/api/status-workflow-states', { label: `Zaakceptowane ${suffix}`, icon: '✓', counts_as_done: 1 });
    const board = await request('/api/status-boards', { name: `Postęp ${suffix}` });
    const group = await request('/api/status-groups', { name: 'Testy', board_id: board.id });
    const check = await request(`/api/status-groups/${group.id}/columns`, { name: 'Weryfikacja', field_type: 'status', include_in_progress: 1 });
    const plcs = await fetch('/api/controllers').then(r => r.json());
    const point = await request('/api/status', { controller: plcs[0].code, board_id: board.id, status_group_id: group.id, status: 'Never checked', matrix_values: { [check.id]: custom.value } });
    const config = await fetch('/api/config').then(r => r.json());
    return { custom, board, group, point, index: config.status_workflow_states.findIndex(state => state.id === custom.id) };
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const progress = page.locator(`[data-status-matrix-group="${setup.group.id}"] .matrix-progress strong`).first();
  await expect(progress).toHaveText('100%');
  await openView(page, 'settings'); await page.locator('[data-config-panel="status_matrix"]').click();
  await openStatusBoardOptions(page); await page.locator('#status-states-open').click();
  const row = page.locator(`[data-state-edit="${setup.custom.id}"]`).locator('..');
  const reordered = page.waitForResponse(response => response.url().endsWith('/api/reorder') && response.request().method() === 'PATCH');
  await row.locator('[data-direction="-1"]').click();
  expect((await reordered).status()).toBe(200);
  await expect.poll(() => page.evaluate(async id => (await fetch('/api/config').then(r => r.json())).status_workflow_states.findIndex(state => state.id === id), setup.custom.id)).toBe(setup.index - 1);
  await row.locator('[data-state-edit]').click();
  await page.locator('#action-fields [name="included"]').uncheck(); await page.locator('#action-submit').click();
  await expect.poll(() => page.evaluate(async id => (await fetch('/api/config').then(r => r.json())).status_workflow_states.find(state => state.id === id).included, setup.custom.id)).toBe(0);
  await row.locator('[data-state-edit]').click();
  await expect(page.locator('#action-fields [name="included"]')).not.toBeChecked();
  await page.locator('#action-fields [name="counts_as_done"]').uncheck(); await page.locator('#action-submit').click();
  await expect.poll(() => page.evaluate(async id => fetch(`/api/status/${id}`).then(r => r.json()).then(point => point.status), setup.point.id)).toBe(setup.custom.value);
  await page.locator('#config-full-close').click(); await openView(page, 'status');
  await expect(progress).toHaveText('0%');
  await expectViewportContained(page);
});

test('filtr stanów Statusu jest wielokrotny, wspólny dla tablicy i zachowuje wybór po odświeżeniu widoku', async ({ page }, testInfo) => {
  const setup = await createPivotExample(page, `Filtry-${testInfo.project.name}-${Date.now()}`);
  await page.evaluate(async group => fetch(`/api/status-groups/${group.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...group, pivot_view: 1 }) }), setup.group);
  await page.reload(); await openView(page, 'status'); await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const menu = page.locator('#status-state-filter details');
  await menu.locator('summary').click(); await menu.locator('[data-filter-clear]').click();
  await expect(page.locator('#status-matrix-content')).toContainText('Brak punktów');
  await expect(menu).toHaveAttribute('open', '');
  await menu.locator('input[value="Done"]').check();
  const record = id => page.locator(`#status-matrix-content [data-status-open="${id}"]`);
  await expect(record(setup.points[0].id)).toBeVisible(); await expect(record(setup.points[2].id)).toBeVisible();
  await expect(record(setup.points[1].id)).toHaveCount(0); await expect(record(setup.points[3].id)).toBeVisible();
  await menu.locator('input[value="In progress"]').check(); await expect(menu).toHaveAttribute('open', '');
  await menu.locator('input[value="Done"]').uncheck();
  await expect(record(setup.points[0].id)).toBeVisible(); await expect(record(setup.points[2].id)).toHaveCount(0);
  await menu.locator('summary').click();
  await page.locator('.status-view-menu').filter({ hasText: 'Zapisane widoki' }).locator('summary').first().click();
  await page.locator('[data-saved-view-save]').click();
  await page.locator('#action-fields [name="name"]').fill(`Tylko w trakcie ${testInfo.project.name}`);
  await page.locator('#action-submit').click();
  await expect(record(setup.points[0].id)).toBeVisible(); await expect(record(setup.points[2].id)).toHaveCount(0);
  await menu.locator('summary').click(); await menu.locator('[data-filter-select-all]').click();
  await expect(record(setup.points[1].id)).toBeVisible();
  await menu.locator('summary').click();
  await page.locator('.status-view-menu').filter({ hasText: 'Zapisane widoki' }).locator('summary').first().click();
  await page.locator('[data-saved-view-select]').selectOption({ label: `Mój · Tylko w trakcie ${testInfo.project.name}` });
  await expect(record(setup.points[1].id)).toHaveCount(0); await expect(record(setup.points[0].id)).toBeVisible();
  await expectViewportContained(page);
});

test('konfigurator importuje grupy statusu z tekstu z tabulatorami', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const groupName = `Import tekstowy ${suffix}`;
  await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await openStatusBoardOptions(page);
  await page.locator('#status-layout-text-import').click();
  const textarea = page.locator('#action-fields [name="layout_text"]');
  await textarea.fill(` ${groupName}\n\tDevice Type`);
  await expect(page.locator('#status-text-import-preview')).toContainText('Wiersz 1');
  await expect(page.locator('#action-submit')).toBeDisabled();
  await textarea.fill(`${groupName}\n\tDevice Type\tTyp urządzenia\n\tDevice Name\n\t\t+24V\tCzy urządzenie jest zasilone +24V?\tNIE\n\t\tGreen\tCzy urządzenie jest w pełni skonfigurowane?\tTAK\n\t\tMAC Address\tAdres urządzenia\tNIE\tTEKST\n${groupName}\tNapędy\n\tDevice Name\n\t\tTest\tTest napędu\tTAK\n\t\tKomentarz\tInformacje o napędzie\tNIE\tTEKST`);
  await expect(page.locator('#status-text-import-preview')).toContainText('1 grupa, 8 kolumn i podpunktów');
  await expect(page.locator('#action-submit')).toBeEnabled();
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  await expect.poll(() => page.evaluate(async name => {
    const config = await fetch('/api/config').then(response => response.json());
    const group = (config.status_groups || []).find(item => item.name === name);
    if (!group) return null;
    return (group.columns || []).map(column => ({ name: column.name, role: column.column_role, description: column.description, included: Number(column.include_in_progress) }));
  }, groupName)).not.toBeNull();
  const columns = await page.evaluate(async name => {
    const config = await fetch('/api/config').then(response => response.json());
    return config.status_groups.find(item => item.name === name).columns;
  }, groupName);
  expect(columns.find(column => column.name === 'Device Type')).toMatchObject({ column_role: 'basic', field_type: 'text', description: 'Typ urządzenia' });
  expect(columns.find(column => column.name === 'MAC Address')).toMatchObject({ column_role: 'subpoint', field_type: 'text', description: 'Adres urządzenia', include_in_progress: 0 });
  expect(columns.find(column => column.name === '+24V')).toMatchObject({ column_role: 'subpoint', field_type: 'status', description: 'Czy urządzenie jest zasilone +24V?', include_in_progress: 0 });
  expect(columns.find(column => column.name === 'Green')).toMatchObject({ column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
  const importedId = await page.evaluate(async name => (await fetch('/api/config').then(r => r.json())).status_groups.find(group => group.name === name).id, groupName);
  await selectStatusConfigScope(page, importedId);
  await page.locator('#config-full-close').click();
  await page.locator('[data-config-panel="status_matrix"]').click();
  await expect(page.locator('.sc-tree-toggle[aria-expanded="true"]')).toHaveCount(0);
  await expect(page.locator('#status-layout-text-export').locator('..')).toHaveAttribute('aria-label','Import i eksport');
  await openStatusBoardOptions(page);
  await page.locator('#status-layout-text-export').click();
  await page.locator('[data-ui-tree-all]').uncheck();
  await page.locator('.ui-tree-branch').filter({hasText:groupName}).locator('[data-ui-tree-group]').check();
  await page.locator('.ui-tree-branch').filter({hasText:groupName}).locator('[data-ui-tree-child]').check();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#action-submit').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.txt$/);
  const text = await (await import('node:fs/promises')).readFile(await download.path(),'utf8');
  expect(text).toContain(`${groupName}\r\n\tDevice Type`);
  expect(text).toContain(`${groupName}\tNapędy\r\n\tDevice Name`);
  expect(text).toContain('\t\t+24V\tCzy urządzenie jest zasilone +24V?\tNIE');
  expect(text).toContain('\tDevice Type\tTyp urządzenia');
  expect(text).toContain('\t\tMAC Address\tAdres urządzenia\tNIE\tTEKST');
  expect(text).toContain('\t\tKomentarz\tInformacje o napędzie\tNIE\tTEKST');
  await openStatusBoardOptions(page);
  await page.locator('#status-layout-text-import').click();
  await page.locator('#action-fields [name="layout_text"]').fill(text);
  await expect(page.locator('#action-submit')).toBeEnabled();
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const importedColumns = await page.evaluate(async name => {
    const config = await fetch('/api/config').then(response => response.json());
    const group = config.status_groups.find(item => item.name === name);
    return [...group.columns, ...group.subgroups.flatMap(subgroup => subgroup.columns)].map(column => ({ name: column.name, role: column.column_role, type: column.field_type, description: column.description }));
  }, groupName);
  expect(importedColumns.find(column => column.name === 'MAC Address')).toMatchObject({ role: 'subpoint', type: 'text', description: 'Adres urządzenia' });
  expect(importedColumns.find(column => column.name === 'Komentarz')).toMatchObject({ role: 'subpoint', type: 'text', description: 'Informacje o napędzie' });
  // JSON export uses the same scope selection and must retain both text roles too.
  await openStatusBoardOptions(page);
  await page.locator('#status-layout-export').click();
  await page.locator('[data-ui-tree-all]').uncheck();
  await page.locator('.ui-tree-branch').filter({ hasText: groupName }).locator('[data-ui-tree-group]').check();
  await page.locator('.ui-tree-branch').filter({ hasText: groupName }).locator('[data-ui-tree-child]').check();
  const jsonDownloadPromise = page.waitForEvent('download');
  await page.locator('#action-submit').click();
  const jsonDownload = await jsonDownloadPromise;
  const jsonText = await (await import('node:fs/promises')).readFile(await jsonDownload.path(), 'utf8');
  const jsonLayout = JSON.parse(jsonText);
  expect(jsonLayout.groups[0].columns.find(column => column.name === 'MAC Address')).toMatchObject({ column_role: 'subpoint', field_type: 'text' });
  await page.locator('#status-layout-import').setInputFiles({ name: 'uklad.json', mimeType: 'application/json', buffer: Buffer.from(jsonText) });
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-fields [name="mode"]')).toBeVisible();
  await page.locator('#action-submit').click();
  await expect(page.locator('#action-dialog')).not.toBeVisible();
  const jsonTypes = await page.evaluate(async name => {
    const config = await fetch('/api/config').then(response => response.json());
    const group = config.status_groups.find(item => item.name === name);
    return [group.columns.find(column => column.name === 'MAC Address').field_type, group.subgroups[0].columns.find(column => column.name === 'Komentarz').field_type];
  }, groupName);
  expect(jsonTypes).toEqual(['text', 'text']);
  await expectViewportContained(page);
});

test('Status ma wspólną belkę i zapisuje kolejność tablic po zatwierdzeniu', async ({ page }, testInfo) => {
  const boards = await page.evaluate(async suffix => {
    for (const name of [`Kolejność A ${suffix}`, `Kolejność B ${suffix}`]) {
      const response = await fetch('/api/status-boards', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      if (!response.ok) throw new Error((await response.json()).error);
    }
    return fetch('/api/status-boards').then(response => response.json());
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'status');
  await expect(page.locator('#desc')).toBeHidden();
  const toolbar = page.locator('#content > .status-main-toolbar');
  await expect(toolbar.locator('.status-board-tabs')).toBeVisible();
  await expect(toolbar.locator('#status-matrix-search')).toBeVisible();
  await expect(toolbar.locator('#bulk-status-open')).toBeVisible();
  await expect(toolbar.locator('[data-module-primary-action]')).toBeVisible();
  await expect(toolbar).not.toContainText('Tabele statusowe');
  await expect(toolbar.locator('[data-status-board-order]')).toHaveCount(0);
  const selected = await toolbar.locator('[data-status-board][aria-pressed="true"]').getAttribute('data-status-board');
  const moved = boards.at(-1);
  const moveToStart = async () => {
    if (!await page.locator('#config-full-dialog').isVisible()) {
      await openView(page, 'settings');
      await page.locator('[data-config-panel="status_matrix"]').click();
    }
    await openStatusBoardOptions(page);
  await page.locator('#config-full-content [data-status-board-order]').click();
    const row = page.locator(`[data-board-order-id="${moved.id}"]`);
    for (let index = boards.length - 1; index > 0; index--) await row.locator('[data-board-order-move$=":up"]').click();
    await expect(page.locator('[data-board-order-id]').first()).toHaveAttribute('data-board-order-id', String(moved.id));
  };
  await moveToStart();
  await page.locator('#action-cancel').click();
  expect(await page.evaluate(() => fetch('/api/status-boards').then(r => r.json()).then(rows => rows.map(row => row.id)))).toEqual(boards.map(board => board.id));
  await moveToStart();
  const saved = page.waitForResponse(response => response.url().endsWith('/api/status-boards/order') && response.request().method() === 'PATCH');
  await page.locator('#action-submit').click();
  expect((await saved).ok()).toBe(true);
  await expect(page.locator('[data-status-board-select] option').first()).toHaveAttribute('value', String(moved.id));
  await page.locator('#config-full-close').click();
  await openView(page, 'status');
  await expect(toolbar.locator('[data-status-board]').first()).toHaveAttribute('data-status-board', String(moved.id));
  await expect(toolbar.locator(`[data-status-board="${selected}"]`)).toHaveAttribute('aria-pressed', 'true');
  await page.reload(); await openView(page, 'status');
  await expect(toolbar.locator('[data-status-board]').first()).toHaveAttribute('data-status-board', String(moved.id));
  await expectViewportContained(page);
  await page.screenshot({ path: testInfo.outputPath('status-toolbar.png') });
});

test('Status ma niezależne tablice, formularze i odnośniki oraz archiwizację', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const setup = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
      const result = await response.json(); if (!response.ok) throw new Error(result.error); return result;
    };
    const board = (await request('/api/status-boards'))[0];
    const group = await request('/api/status-groups', { name: `Hardware ${suffix}`, board_id: board.id });
    const column = await request(`/api/status-groups/${group.id}/columns`, { name: 'Device Name', column_role: 'basic', field_type: 'text' });
    const plc = (await request('/api/controllers'))[0];
    const point = await request('/api/status', { status_group_id: group.id, hierarchy_target: `controller:${plc.code}`, matrix_values: { [column.id]: `SOURCE-${suffix}` } });
    return { board, group, column, point };
  }, suffix);
  await page.reload(); await openView(page, 'status');
  await page.locator('#content [data-status-board-new]').click();
  await page.locator('#action-fields [name="name"]').fill(`Offline ${suffix}`);
  await page.locator('#action-fields [name="source_board_id"]').selectOption(String(setup.board.id));
  await expect(page.locator('#action-fields [name="copy_points"]')).not.toBeChecked();
  await page.locator('#action-submit').click();
  const tab = page.locator('#content [data-status-board]', { hasText: `Offline ${suffix}` });
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  const activeTabVisible = await tab.evaluate(button => {
    const box = button.getBoundingClientRect(); const parent = button.parentElement.getBoundingClientRect();
    return box.left >= parent.left - 1 && box.right <= parent.right + 1;
  });
  expect(activeTabVisible).toBe(true);
  const boardId = Number(await tab.getAttribute('data-status-board'));
  await expect(page.locator(`#status-matrix-content tr[data-id="${setup.point.id}"]`)).toHaveCount(0);
  await page.locator('#content [data-module-primary-action]').click();
  await expect(page.locator('#form-status-board')).toHaveValue(String(boardId));
  const groups = await page.locator('#form-status-group option[value]:not([value=""])').evaluateAll(options => options.map(option => Number(option.value)));
  expect(groups).not.toContain(setup.group.id);
  await page.locator('#close').click();
  await page.locator('#bulk-status-open').click();
  const ownGroup = await page.evaluate(async ({ id, name }) => (await fetch('/api/config').then(r => r.json())).status_groups.find(group => group.board_id === id && group.name === name), { id: boardId, name: setup.group.name });
  await page.locator('#bulk-status-matrix-group').selectOption(String(ownGroup.id));
  await page.locator('#bulk-status-names').fill(`OFFLINE-${suffix}`);
  await page.locator('#bulk-status-form').getByRole('button', { name: 'Utwórz punkty' }).click();
  await expect(page.locator('#status-matrix-content')).toContainText(`OFFLINE-${suffix}`);
  await page.screenshot({ path: testInfo.outputPath('status-boards.png') });
  await page.locator('#global-search').fill(`SOURCE-${suffix}`);
  await page.locator('[data-global-result]').first().click();
  await expect(page.locator('#modal-subtitle')).toContainText(setup.board.name);
  await page.locator('#close').click();
  await expect(tab).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#title')).toHaveText('Status');
  await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await openStatusBoardOptions(page);
  await page.locator('#config-full-content [data-status-board-active]').click();
  await expect(page.locator('.status-board-notice')).toContainText('nieaktywna');
  await expect(page.locator('#config-full-content [data-status-board-active]')).toHaveText('Aktywuj tablicę');
  await page.locator('#config-full-close').click();
  await openView(page, 'status');
  await expect(page.locator(`#content [data-status-board="${boardId}"]`)).toHaveCount(0);
  await expect(page.locator('#status-matrix-content')).not.toContainText(`OFFLINE-${suffix}`);
  await openView(page, 'settings');
  await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(boardId));
  await openStatusBoardOptions(page);
  await page.locator('#config-full-content [data-status-board-active]').click();
  await expect(page.locator('.status-board-notice')).toHaveCount(0);
  await expectViewportContained(page);
  await page.locator('#config-full-close').click();
  await openView(page, 'status');
  await expect(page.locator(`#content [data-status-board="${boardId}"]`)).toBeVisible();
  await expect(page.locator('#status-matrix-content')).toContainText(`OFFLINE-${suffix}`);
});

test('Status ukrywa puste sekcje i grupuje wybór kolumn bez zamykania listy', async ({ page }, testInfo) => {
  const fixture = await page.evaluate(async suffix => {
    const request = async (path, body) => {
      const response = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    };
    const controller = (await request('/api/controllers'))[0];
    const group = await request('/api/status-groups', { name: `Widok statusu ${suffix}` });
    const empty = await request('/api/status-groups', { name: `Pusta sekcja ${suffix}` });
    const text = await request(`/api/status-groups/${group.id}/columns`, { name: 'Nazwa urządzenia', column_role: 'basic', field_type: 'text' });
    const check = await request(`/api/status-groups/${group.id}/columns`, { name: 'Sprawdzenie', column_role: 'subpoint', field_type: 'status', include_in_progress: 1 });
    const usedSubgroup = await request(`/api/status-groups/${group.id}/subgroups`, { name: 'Z punktami' });
    const emptySubgroup = await request(`/api/status-groups/${group.id}/subgroups`, { name: 'Bez punktów' });
    const base = { hierarchy_target: `controller:${controller.code}`, status_group_id: group.id, matrix_values: { [text.id]: `Punkt ${suffix}`, [check.id]: 'Ready to test' } };
    await request('/api/status', base);
    await request('/api/status', { ...base, status_subgroup_id: usedSubgroup.id });
    return { group, empty, text, check, usedSubgroup, emptySubgroup, query: `Punkt ${suffix}` };
  }, `${testInfo.project.name}-${Date.now()}`);
  await page.reload(); await openView(page, 'status');
  const group = page.locator(`[data-status-matrix-group="${fixture.group.id}"]`);
  const empty = page.locator(`[data-status-matrix-group="${fixture.empty.id}"]`);
  const emptySubgroup = page.locator(`[data-status-matrix-subgroup="${fixture.emptySubgroup.id}"]`);
  await expect(page.locator('#status-show-empty')).toHaveAttribute('aria-pressed', 'false');
  await expect(group).toBeVisible();
  await expect(empty).toHaveCount(0);
  await expect(emptySubgroup).toHaveCount(0);
  await expect(group.locator(':scope > header .matrix-progress')).toBeVisible();
  await expect(page.locator(`[data-status-matrix-subgroup="${fixture.usedSubgroup.id}"]`)).toBeVisible();
  await expect(page.locator('.status-main-toolbar #bulk-status-open')).toBeVisible();
  await expect(page.locator('.status-main-toolbar [data-module-primary-action]')).toBeVisible();
  await expect(page.locator('.status-table-view-tools #status-group-functional')).toBeVisible();
  await page.locator('#status-show-empty').click();
  await expect(empty).toBeVisible();
  await expect(emptySubgroup).toBeVisible();
  await expect(empty.locator('.matrix-progress')).toHaveCount(0);
  await expect(emptySubgroup.locator('.matrix-progress')).toHaveCount(0);
  await page.locator('#status-show-empty').click();
  await page.locator('#status-matrix-search').fill(fixture.query);
  await expect(group).toBeVisible();
  await expect(page.locator('[data-status-matrix-group]')).toHaveCount(1);
  await page.locator('#status-matrix-search').fill('NIEISTNIEJĄCY-PUNKT-001');
  await expect(page.locator('[data-status-matrix-group]')).toHaveCount(0);
  await expect(page.locator('#status-matrix-content')).toContainText('Brak punktów');
  await page.locator('#status-matrix-search').fill(fixture.query);
  const picker = page.locator('#status-panel .column-picker');
  await picker.locator(':scope > summary').click();
  const pickerGroup = picker.locator('.column-picker-group').filter({ has: page.locator('summary > span', { hasText: fixture.group.name }) });
  await expect(pickerGroup).not.toHaveAttribute('open', '');
  await pickerGroup.locator(':scope > summary').click();
  await expect(pickerGroup.locator('[data-column-toggle]')).toHaveCount(2, { timeout: 8000 });
  const textToggle = pickerGroup.locator(`[data-column-toggle="matrix_${fixture.text.id}"]`);
  await textToggle.uncheck();
  await expect(picker).toHaveAttribute('open', '');
  await expect(pickerGroup).toHaveAttribute('open', '');
  await expect(pickerGroup.locator('[data-column-group-count]')).toHaveText('1/2');
  await expect(group.locator(`th[data-status-column-key="column:${fixture.text.id}"]`)).toHaveCount(0);
  await pickerGroup.locator('[data-column-group-all]').click();
  await expect(pickerGroup.locator('[data-column-group-count]')).toHaveText('2/2');
  await expect(picker).toHaveAttribute('open', '');
  const keys = await picker.locator('[data-column-toggle]').evaluateAll(inputs => inputs.map(input => input.dataset.columnToggle));
  expect(new Set(keys).size).toBe(keys.length); // Subgroups inherit columns without duplicate options.
  await expectViewportContained(page);
  await picker.locator(':scope > summary').click();
  await page.locator('#status-group-functional').click();
  await page.locator('#action-fields [name="mode"]').selectOption('global');
  await page.locator('#action-submit').click();
  await expect(empty).toHaveCount(0);
  await page.locator('#status-show-empty').click();
  await expect(empty).toBeVisible();
  await expect(empty.locator('.matrix-progress')).toHaveCount(0);
  await expectViewportContained(page);
});

test('Status przełącza globalne i wewnętrzne grupowanie funkcyjne', async ({ page }) => {
  const boardId = await page.evaluate(async () => {
    const request = async (path, body, method = 'POST') => {
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      if (!response.ok) throw new Error((await response.json()).error);
      return response.json();
    };
    const controllers = await request('/api/controllers', null, 'GET');
    const board = await request('/api/status-boards', { name: `Functional grouping ${Date.now()}` });
    const group = await request('/api/status-groups', { board_id: board.id, name: 'Functional grouping fixture' });
    await request(`/api/status-groups/${group.id}/columns`, { name: 'Nazwa', field_type: 'text', column_role: 'basic' });
    await request(`/api/status-groups/${group.id}/columns`, { name: 'Kontrola', field_type: 'status', column_role: 'subpoint', include_in_progress: 1 });
    for (const controller of controllers.slice(0, 2)) await request('/api/status', { board_id: board.id, status_group_id: group.id, controller: controller.code, function_detail: `Functional ${controller.code}` });
    return board.id;
  });
  await openView(page, 'status');
  await page.locator(`[data-status-board="${boardId}"]`).click();
  await page.locator('#status-group-functional').click();
  await page.locator('#action-fields [name="mode"]').selectOption('global');
  await page.locator('#action-submit').click();
  await expect(page.locator('#status-group-functional')).toContainText('globalne');
  await expect(page.locator('.status-functional-global').first()).toBeVisible();
  const globalFunction = page.locator('.status-functional-global').first();
  await globalFunction.locator(':scope > header > button').click();
  await expect(globalFunction).toHaveClass(/collapsed/);
  await expect(globalFunction.locator(':scope > div')).toHaveCount(0);
  await globalFunction.locator(':scope > header > button').click();
  await expect(globalFunction).not.toHaveClass(/collapsed/);
  const controllerToggle = page.locator('.status-controller-block > header > button').first();
  if (await controllerToggle.count()) {
    await controllerToggle.click();
    await expect(controllerToggle).toHaveAttribute('aria-expanded', 'false');
    await controllerToggle.click();
  }

  await page.locator('#status-group-functional').click();
  await page.locator('#action-fields [name="mode"]').selectOption('within');
  await page.locator('#action-submit').click();
  await expect(page.locator('#status-group-functional')).toContainText('wewnątrz grup');
  await expect(page.locator('.matrix-functional-group-row').first()).toBeVisible();
  const headerAlignment = await page.locator('.status-matrix-table th').evaluateAll(headers => [...new Set(headers.map(header => getComputedStyle(header).verticalAlign))]);
  expect(headerAlignment).toEqual(['middle']);
  const controllerHeader = page.locator('.status-matrix-table th.matrix-controller-cell').first();
  await expect(controllerHeader).toContainText('Sterownik');
  await controllerHeader.locator('[data-status-sort-controller]').click();
  await expect(page.locator('.status-matrix-table [data-status-sort-controller].active').first()).toContainText('↑');
  await page.locator('.status-matrix-table [data-status-sort-controller].active').first().click();
  await expect(page.locator('.status-matrix-table [data-status-sort-controller].active').first()).toContainText('↓');
  const fittedController = await page.locator('.status-matrix-table th.matrix-controller-cell').first().evaluate(header => ({
    minWidth: getComputedStyle(header).minWidth,
    whiteSpace: getComputedStyle(header).whiteSpace
  }));
  expect(fittedController.minWidth).toBe('0px');
  expect(fittedController.whiteSpace).toBe('nowrap');
  const resizeHandle = page.locator('.status-matrix-table [data-status-column-resizer]').first();
  const columnKey = await resizeHandle.getAttribute('data-status-column-resizer');
  const initialWidth = await resizeHandle.locator('xpath=..').evaluate(header => header.getBoundingClientRect().width);
  const startX = await resizeHandle.evaluate(handle => handle.getBoundingClientRect().left + 3);
  await resizeHandle.dispatchEvent('pointerdown', { button: 0, clientX: startX, pointerId: 7, pointerType: 'mouse' });
  await page.evaluate(x => document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, pointerId: 7, pointerType: 'mouse' })), startX + 48);
  await page.evaluate(x => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, pointerId: 7, pointerType: 'mouse' })), startX + 48);
  const resizedWidth = await page.locator(`.status-matrix-table th[data-status-column-key="${columnKey}"]`).first().evaluate(header => header.getBoundingClientRect().width);
  expect(resizedWidth).toBeGreaterThan(initialWidth + 30);
  await page.locator('.status-matrix-table [data-status-sort-controller].active').first().click();
  const persistedWidth = await page.locator(`.status-matrix-table th[data-status-column-key="${columnKey}"]`).first().evaluate(header => header.getBoundingClientRect().width);
  expect(Math.abs(persistedWidth - resizedWidth)).toBeLessThanOrEqual(2);
  const currentHandle = page.locator(`.status-matrix-table [data-status-column-resizer="${columnKey}"]`).first();
  const shrinkX = await currentHandle.evaluate(handle => handle.getBoundingClientRect().left + 3);
  await currentHandle.dispatchEvent('pointerdown', { button: 0, clientX: shrinkX, pointerId: 8, pointerType: 'mouse' });
  await page.evaluate(x => document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, pointerId: 8, pointerType: 'mouse' })), shrinkX - 90);
  await page.evaluate(x => document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, pointerId: 8, pointerType: 'mouse' })), shrinkX - 90);
  const shrunkenWidth = await page.locator(`.status-matrix-table th[data-status-column-key="${columnKey}"]`).first().evaluate(header => header.getBoundingClientRect().width);
  expect(shrunkenWidth).toBeLessThan(persistedWidth - 25);
  const controllerContent = await page.locator('.status-matrix-table td.matrix-controller-cell').first().evaluate(cell => {
    const label = cell.querySelector('b'); const cellBox = cell.getBoundingClientRect(); const labelBox = label.getBoundingClientRect(); const style = getComputedStyle(label);
    return { verticalAlign: getComputedStyle(cell).verticalAlign, labelFits: labelBox.width <= cellBox.width, overflow: style.overflow, textOverflow: style.textOverflow };
  });
  expect(controllerContent).toEqual({ verticalAlign: 'middle', labelFits: true, overflow: 'hidden', textOverflow: 'ellipsis' });
  const withinToggle = page.locator('.matrix-functional-group-row button').first();
  await withinToggle.click();
  await expect(withinToggle).toHaveAttribute('aria-expanded', 'false');
  await expectViewportContained(page);
});

test('Planner sortuje kafelki i scala obszary jednego projektu', async ({ page }) => {
  await page.evaluate(async () => {
    const users = await fetch('/api/users').then(response => response.json());
    const participant = users.find(user => user.project_active) || users[0];
    const response = await fetch(`/api/users/${participant.id}/planner`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ planner_enabled: 1 }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się włączyć uczestnika Plannera');
  });
  await page.reload();
  await openView(page, 'planner');
  const cell = page.locator('.planner-cell[data-editable="1"]').first();
  const emptyRowHeight = await cell.evaluate(element => Math.round(element.parentElement.getBoundingClientRect().height));
  await cell.hover();
  expect(await cell.evaluate(element => Math.round(element.parentElement.getBoundingClientRect().height))).toBe(emptyRowHeight);
  const userId = Number(await cell.getAttribute('data-user-id'));
  const date = await cell.getAttribute('data-date');
  const previousDate = new Date(`${date}T12:00:00Z`); previousDate.setUTCDate(previousDate.getUTCDate() - 1); const previousDateValue = previousDate.toISOString().slice(0, 10);
  const areas = await page.evaluate(async suffix => {
    const request = async (path, options = {}) => {
      const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${path}`);
      return body;
    };
    const first = await request('/api/controller-groups', { method: 'POST', body: JSON.stringify({ name: `E2E Obszar A ${suffix}` }) });
    const second = await request('/api/controller-groups', { method: 'POST', body: JSON.stringify({ name: `E2E Obszar B ${suffix}` }) });
    return [first, second];
  }, `${Date.now()}-${Math.floor(Math.random() * 10000)}`);
  await page.evaluate(async ({ userId, date, previousDateValue, areas }) => {
    const previous = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: previousDateValue, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień' }] }) });
    if (!previous.ok) throw new Error((await previous.json()).error || 'Nie udało się zapisać poprzedniego dnia planu');
    const response = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [
      { activity_type: 'work', controller_group_id: areas[1].id, work_mode: 'online', shift: 'Dzień' },
      { activity_type: 'work', allow_without_area: 1, work_mode: 'online', shift: 'Dzień' },
      { activity_type: 'transport', duration_hours: 1, note: 'Informacja transportowa E2E' },
      { activity_type: 'work', controller_group_id: areas[0].id, work_mode: 'online', shift: 'Dzień' }
    ] }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się zapisać planu');
  }, { userId, date, previousDateValue, areas });
  await page.locator('[data-view="planner"]').evaluate(button => button.click());
  const savedCell = page.locator(`.planner-cell[data-user-id="${userId}"][data-date="${date}"]`);
  await expect(page.locator('#planner-detail-toggle')).toHaveCount(0);
  await expect(page.locator('#planner-show-hours')).toBeVisible();
  const simplifiedHeight = await savedCell.evaluate(element => element.getBoundingClientRect().height);
  await expect(savedCell.locator('.plan-chip:visible')).toHaveCount(1);
  await expect(savedCell.locator('.combined-plan-chip')).toBeVisible();
  await expect(savedCell.locator('.combined-plan-segment.project')).toHaveCount(1);
  await expect(savedCell.locator('.combined-plan-segment.transport')).toHaveCount(1);
  await expect(savedCell.locator('.combined-plan-segment').first()).toHaveClass(/project/);
  await expect(savedCell.locator('.planner-cell-note')).toBeVisible();
  await expect(savedCell.locator('.plan-chip.project-work')).not.toContainText(/\b(?:ON|OFF|D|N)\b/);
  await expect(page.locator('#planner-show-hours')).toBeVisible();
  await expect(page.locator('#planner-show-areas')).toBeVisible();
  await expect(savedCell.locator('.plan-chip.project-work')).not.toContainText(areas[0].name);
  await page.locator('#planner-show-areas').click();
  await expect(page.locator('#planner-show-areas')).toHaveAttribute('aria-pressed', 'true');
  await expect(savedCell.locator('.plan-chip:visible')).toHaveCount(2);
  expect(await savedCell.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(simplifiedHeight);
  await expect(savedCell.locator('.plan-chip').nth(1)).toHaveClass(/transport-only/);
  await expect(savedCell.locator('.plan-chip').nth(0)).toHaveClass(/online-work/);
  await expect(savedCell.locator('.plan-chip').nth(0)).not.toContainText('OFF');
  await expect(savedCell.locator('.plan-chip').nth(0)).not.toContainText('Bez obszaru');
  await expect(savedCell.locator('.plan-chip').nth(0)).toContainText(areas[0].name);
  await expect(savedCell.locator('.plan-chip').nth(0)).toContainText(areas[1].name);
  await expect(savedCell.locator('.plan-chip').nth(0)).toHaveAttribute('data-entry-ids', /\d+,\d+/);
  await expect(savedCell.locator('.planner-cell-expand')).toHaveCount(0);
  await expectViewportContained(page);
  await page.evaluate(async ({ userId, date, previousDateValue }) => {
    const response = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [] }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się posprzątać planu testowego');
    await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: previousDateValue, entries: [] }) });
  }, { userId, date, previousDateValue });
});

test('Planner RAW porównuje prywatny wariant i publikuje go dopiero na żądanie', async ({ page }) => {
  const worker=await page.evaluate(async () => {
    const response=await fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:`raw-worker-${Date.now()}`,display_name:'Pracownik wariantu RAW',password:'test-password',project_role:'user',project_active:1,planner_enabled:1})});
    if(!response.ok)throw new Error((await response.json()).error);return response.json();
  });
  await openView(page, 'planner');
  const cell = page.locator(`.planner-cell[data-user-id="${worker.id}"][data-editable="1"]`).first();
  const userId = Number(await cell.getAttribute('data-user-id'));
  const date = await cell.getAttribute('data-date');
  const name = `RAW E2E ${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  const rawNote = `Prywatna zmiana RAW E2E ${Date.now()}-${Math.floor(Math.random() * 10000)}`;
  await page.locator('#planner-raw-new').click();
  await page.locator('#action-fields [name="name"]').fill(name);
  await page.locator('#action-fields [name="from_date"]').fill(date);
  await page.locator('#action-fields [name="to_date"]').fill(date);
  await page.locator('#action-submit').click();
  await expect(page.locator('.planner-raw-banner')).toContainText(name);
  const rawPlanId = Number(await page.locator('#planner-raw-select').inputValue());
  expect(rawPlanId).toBeGreaterThan(0);
  const extendedDate = new Date(`${date}T12:00:00Z`); extendedDate.setUTCDate(extendedDate.getUTCDate() + 6); const extendedDateValue = extendedDate.toISOString().slice(0, 10);
  await page.locator('#planner-raw-range').click();
  await page.locator('#action-fields [name="to_date"]').fill(extendedDateValue);
  await page.locator('#action-submit').click();
  await expect(page.locator('.planner-raw-banner')).toContainText(name);

  await page.evaluate(async ({ rawPlanId, userId, date, rawNote }) => {
    const response = await fetch(`/api/planner/raw-plans/${rawPlanId}/day`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'offline', shift: 'Noc', note: rawNote }] }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się zmienić RAW');
    const production = await fetch(`/api/planner?from=${date}&to=${date}`).then(item => item.json());
    if (production.entries.some(entry => Number(entry.user_id) === userId)) throw new Error('RAW zmienił plan produkcyjny przed publikacją');
  }, { rawPlanId, userId, date, rawNote });
  await page.locator('[data-view="planner"]').evaluate(button => button.click());
  const rawCell=page.locator(`.planner-cell[data-user-id="${userId}"][data-date="${date}"]`);
  await expect(rawCell).toHaveClass(/raw-changed/);
  await expect(rawCell.locator('.planner-raw-change-mark')).toBeVisible();
  await expect(rawCell).toHaveAttribute('title',new RegExp(rawNote));
  await rawCell.dblclick();
  await expect(page.locator('.planner-adjustments')).toBeVisible();
  await expect(page.locator('#planner-entry-list [data-plan-note]').first()).toHaveValue(rawNote);
  await expect(page.locator('#planner-entry-list [data-plan-mode]').first()).toHaveValue('offline');
  await expect(page.locator('#planner-entry-list [data-plan-shift]').first()).toHaveValue('Noc');
  await setWorkDuration(page.locator('#planner-entry-list [data-plan-activity="work"]').first(), 10.0);
  await page.locator('#planner-weighted-balance').fill('5');
  await page.locator('#planner-adjustment-note').fill('Korekta godzin RAW E2E');
  await page.locator('#planner-form .dialog-actions .primary').click();
  await expect(page.locator('.planner-raw-banner')).toContainText('Zmiany: 2');
  await expect(page.locator(`.planner-cell[data-user-id="${userId}"][data-date="${date}"]`)).toHaveClass(/raw-changed/);
  await page.locator('#planner-raw-compare').click();
  await expect(page.locator('#action-fields .planner-grouped-changes')).toContainText(rawNote);
  await page.locator('#action-submit').click();

  await page.locator('#planner-raw-publish').click();
  await expect(page.locator('#action-fields [name="notify_users"]')).toBeChecked();
  await page.locator('#action-submit').click();
  await expect(page.locator('.planner-raw-banner')).toContainText('Zmiany: 0');
  await expect.poll(() => page.evaluate(async ({ userId, date }) => {
    const production = await fetch(`/api/planner?from=${date}&to=${date}`).then(item => item.json());
    return production.entries.find(entry => Number(entry.user_id) === userId)?.note || '';
  }, { userId, date })).toBe(rawNote);
  await expect.poll(() => page.evaluate(async ({ userId, date }) => {
    const production = await fetch(`/api/planner?from=${date}&to=${date}`).then(item => item.json());
    return production.entries.find(item=>Number(item.user_id)===userId&&item.plan_date===date)?.allocated_hours;
  },{userId,date})).toBe(10);

  await page.evaluate(async ({ rawPlanId, userId, date }) => {
    await fetch(`/api/planner/raw-plans/${rawPlanId}`, { method: 'DELETE' });
    await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: userId, plan_date: date, entries: [] }) });
  }, { rawPlanId, userId, date });
});

test('Planner zachowuje scroll, zaznacza prostokąty i zatwierdza plan międzyprojektowy', async ({ page }) => {
  const setup = await page.evaluate(async suffix => {
    const request = async (path, options = {}) => {
      const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || `${response.status} ${path}`);
      return body;
    };
    const me = await request('/api/me');
    const target = me.projects.find(project => Number(project.id) !== Number(me.current_project.id));
    if (!target) throw new Error('Brak drugiego projektu do testu');
    const worker = await request('/api/users', { method: 'POST', body: JSON.stringify({
      username: `planner.cross.${suffix}`, display_name: `Pracownik międzyprojektowy ${suffix}`, password: 'test-password-123',
      project_role: 'user', project_active: 1, planner_enabled: 1, assignable: 1, active: 1
    }) });
    await request('/api/select-project', { method: 'POST', body: JSON.stringify({ project_id: target.id }) });
    await request(`/api/users/${worker.id}`, { method: 'PATCH', body: JSON.stringify({ project_role: 'user', project_active: 1, planner_enabled: 1, assignable: 1 }) });
    await request('/api/select-project', { method: 'POST', body: JSON.stringify({ project_id: me.current_project.id }) });
    return { sourceProjectId: me.current_project.id, sourceProjectCode: me.current_project.code, sourceProjectShortCode: me.current_project.planner_short_code, targetProjectId: target.id, targetProjectCode: target.code, targetProjectShortCode: target.planner_short_code, targetProjectColor: target.planner_color, workerId: worker.id, workerName: worker.display_name };
  }, `${Date.now()}-${Math.floor(Math.random() * 10000)}`);
  await openView(page, 'planner');
  await page.locator('#planner-range-to').fill(await page.locator('#planner-range-from').inputValue().then(value => new Date(Date.parse(value) + 30 * 86400000).toISOString().slice(0, 10)));
  await page.locator('[data-plan-range-apply]').click();
  const rowCells = page.locator(`.planner-cell[data-user-id="${setup.workerId}"]`);
  await expect(rowCells).toHaveCount(31);
  const stableTableHeight = await page.locator('.planner-table').evaluate(element => Math.round(element.getBoundingClientRect().height));
  const scroller = page.locator('.planner-scroll');
  const beforeScroll = await scroller.evaluate(element => { element.scrollLeft = 420; return element.scrollLeft; });
  await page.locator('#planner-tools-toggle').click();
  await expect.poll(() => scroller.evaluate(element => element.scrollLeft)).toBeGreaterThanOrEqual(Math.max(1, beforeScroll - 2));

  await rowCells.nth(1).dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await rowCells.nth(4).dispatchEvent('pointerdown', { button: 0, buttons: 1, ctrlKey: true, shiftKey: true });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await expect(page.locator(`.planner-cell[data-user-id="${setup.workerId}"].multi-selected`)).toHaveCount(4);
  expect(await page.locator('.planner-table').evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(stableTableHeight);
  await page.locator('#planner-selection-clear').click();
  await rowCells.nth(6).dispatchEvent('pointerdown', { button: 0, buttons: 1, ctrlKey: true });
  await rowCells.nth(8).dispatchEvent('pointerenter', { buttons: 1, ctrlKey: true });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await expect(page.locator(`.planner-cell[data-user-id="${setup.workerId}"].multi-selected`)).toHaveCount(3);
  expect(await page.locator('.planner-table').evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(stableTableHeight);
  await page.locator('#planner-selection-clear').click();

  const planDate = await rowCells.first().getAttribute('data-date');
  await page.evaluate(async ({ workerId, planDate }) => {
    const response = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: workerId, plan_date: planDate, entries: [{ activity_type: 'work', allow_without_area: 1, work_mode: 'offline', shift: 'Noc', count_in_manpower: 1 }] }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się zapisać nocnego planu');
  }, { workerId: setup.workerId, planDate });
  await page.locator('[data-view="planner"]').evaluate(button => button.click());
  const nightChip = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.night-shift`);
  await expect(nightChip).toContainText(setup.sourceProjectShortCode);
  await expect(nightChip).toHaveClass(/offline-work/);
  await expect(nightChip).not.toContainText(/\b(?:ON|OFF|D|N)\b/);
  await expect(nightChip).not.toContainText('Bez obszaru');
  await page.evaluate(async ({ workerId, planDate }) => {
    const response = await fetch('/api/planner/day', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user_id: workerId, plan_date: planDate, entries: [] }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się wyczyścić planu źródłowego');
  }, { workerId: setup.workerId, planDate });
  await page.locator('[data-view="planner"]').evaluate(button => button.click());

  const requestCell = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"]`);
  await requestCell.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.locator('#planner-bulk-add').click();
  await page.locator('#action-fields [name="target_project_id"]').selectOption(String(setup.targetProjectId));
  await page.locator('#action-fields [name="work_mode"]').selectOption('offline');
  await page.locator('#action-fields [name="shift"]').selectOption('Noc');
  await page.locator('#action-fields [name="note"]').fill('Nocne wsparcie projektu docelowego');
  await page.locator('#action-submit').click();
  await expect(page.locator('#planner-requirements-open')).toBeVisible();
  await expect(page.locator('#planner-config-open')).toHaveCount(0);
  await expect(page.locator('#planner-participants')).toHaveCount(0);
  await expect(page.locator('#planner-hours-open')).toBeVisible();
  const targetRequirementToggle = page.locator(`[data-requirement-project-toggle="${setup.targetProjectId}"]`).first();
  await expect(targetRequirementToggle).toBeVisible();
  await expect(page.locator(`[data-requirement-project="${setup.targetProjectId}"]`)).not.toHaveCount(0);
  await targetRequirementToggle.click();
  await expect(page.locator(`[data-requirement-project="${setup.targetProjectId}"]`)).toHaveCount(0);
  await page.locator(`[data-requirement-project-toggle="${setup.targetProjectId}"]`).first().click();
  const directSourceChip = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.other-project.night-shift`);
  await expect(directSourceChip).not.toHaveClass(/approval-pending/);
  const targetProjectTotal = page.locator(`[data-requirement-project-bar="${setup.targetProjectId}"] [data-project-total-date="${planDate}"]`);
  expect(Number(await targetProjectTotal.locator(':scope > button > b').textContent())).toBeGreaterThanOrEqual(1);
  expect(Number((await targetProjectTotal.locator('.off-tag').textContent()).split('/')[0] || 0)).toBeGreaterThanOrEqual(1);
  const globalTotal = page.locator(`.total-headcount-row [data-total-date="${planDate}"]`);
  expect(Number(await globalTotal.locator(':scope > b').textContent())).toBeGreaterThanOrEqual(1);
  expect(Number((await globalTotal.locator('.off-tag').textContent()).replace(/\D/g, ''))).toBeGreaterThanOrEqual(1);

  await page.evaluate(async targetProjectId => {
    const response = await fetch('/api/select-project', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: targetProjectId }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się przełączyć projektu');
  }, setup.targetProjectId);
  await page.reload();
  await expect(page.locator('#content')).toBeVisible();
  await openView(page, 'planner');
  await expect(page.locator('.planner-shared-lock-banner')).toContainText(setup.sourceProjectCode);
  await expect(page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"]`)).toHaveAttribute('data-editable','0');
  await expect(page.locator('#planner-checkout')).toBeEnabled();
  const approvedChip = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.night-shift`);
  await expect(approvedChip).toContainText(setup.targetProjectShortCode);
  await expect(approvedChip).toHaveClass(/offline-work/);
  await expect(approvedChip).not.toHaveClass(/approval-pending/);
  await expect(approvedChip).toHaveAttribute('style', new RegExp(`--project-color:${setup.targetProjectColor}`, 'i'));
  await expect(page.locator('.planner-cross-project-row.incoming', { hasText: setup.workerName })).toHaveCount(0);

  await page.evaluate(async sourceProjectId => {
    const response = await fetch('/api/select-project', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: sourceProjectId }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się wrócić do projektu źródłowego');
  }, setup.sourceProjectId);
  await page.reload();
  await openView(page, 'planner');
  await page.locator('#planner-requirements-open').click();
  const requirementProjectSelect = page.locator('#planner-requirement-project-inline');
  await expect(requirementProjectSelect.locator(`option[value="${setup.targetProjectId}"]`)).toContainText(setup.targetProjectShortCode);
  await requirementProjectSelect.selectOption(String(setup.targetProjectId));
  await expect(page.locator('#planner-requirement-project-inline')).toHaveValue(String(setup.targetProjectId));
  await page.locator('#planner-requirements-open').click();
  const externalNightChip = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.other-project.night-shift`);
  await expect(externalNightChip).toContainText(setup.targetProjectShortCode);
  await expect(externalNightChip).not.toContainText(/\b(?:ON|OFF|D|N)\b/);
  await expect(externalNightChip).toHaveAttribute('style', new RegExp(`--project-color:${setup.targetProjectColor}`, 'i'));
  expect(await externalNightChip.evaluate(element => getComputedStyle(element).backgroundImage)).toBe('none');
  expect(await externalNightChip.locator('.combined-plan-segment.project').evaluate(element => getComputedStyle(element).backgroundImage)).toContain('repeating-linear-gradient');
  await page.locator('.planner-scroll').evaluate(element => { element.scrollLeft = 0; });
  await expect(externalNightChip).toHaveAttribute('draggable', 'true');
  await externalNightChip.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await expect(page.locator('#planner-entry-selection-count')).toHaveText('1');
  await externalNightChip.dblclick();
  await expect(page.locator('#planner-dialog-description')).toContainText('Edytujesz cały dzień');
  const externalWorkRow=page.locator('#planner-entry-list [data-plan-activity="work"]').filter({has:page.locator(`[data-plan-project] option[value="${setup.targetProjectId}"]:checked`)}).first();
  await expect(externalWorkRow.locator('[data-plan-project]')).toHaveValue(String(setup.targetProjectId));
  await expect(externalWorkRow.locator('[data-plan-project] option')).not.toHaveCount(1);
  await page.locator('#planner-entry-add-transport').click();
  const transportRow = page.locator('#planner-entry-list .planner-entry-row').last();
  await expect(transportRow).toHaveAttribute('data-plan-activity','transport');
  await expect(transportRow.locator('[data-plan-activity]')).toHaveCount(0);
  await transportRow.locator('[data-plan-duration-hours]').fill('2');
  await transportRow.locator('[data-plan-duration-minutes]').fill('15');
  await transportRow.locator('[data-plan-note]').fill('Transport edytowany z projektu źródłowego');
  await page.locator('#planner-form footer .primary').click();
  await expect(page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.other-project.approval-pending`)).toHaveCount(0);
  await page.locator('#planner-show-areas').click();

  const copyDate = await rowCells.nth(1).getAttribute('data-date');
  const moveDate = await rowCells.nth(2).getAttribute('data-date');
  const externalTransport = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.transport-only`);
  await expect(externalTransport).toHaveAttribute('draggable', 'true');
  await externalTransport.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.keyboard.press('Control+C');
  const copyCell = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${copyDate}"]`);
  await copyCell.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.keyboard.press('Control+V');
  const copiedTransport = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${copyDate}"] .plan-chip.transport-only`);
  await expect(copiedTransport).toBeVisible();
  await copiedTransport.evaluate((source, { workerId, moveDate }) => {
    const target = document.querySelector(`.planner-cell[data-user-id="${workerId}"][data-date="${moveDate}"]`);
    const transfer = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    source.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  }, { workerId: setup.workerId, moveDate });
  const movedTransport = page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${moveDate}"] .plan-chip.transport-only`);
  await expect(movedTransport).toBeVisible();
  await expect(copiedTransport).toHaveCount(0);
  await movedTransport.dispatchEvent('pointerdown', { button: 0, buttons: 1 });
  await page.locator('body').dispatchEvent('pointerup', { button: 0 });
  await page.keyboard.press('Delete');
  await expect(page.locator('#action-title')).toHaveText('Usuń zaznaczone kafelki');
  await page.locator('#action-submit').click();
  await expect(movedTransport).toHaveCount(0);

  await page.evaluate(async targetProjectId => {
    const response = await fetch('/api/select-project', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: targetProjectId }) });
    if (!response.ok) throw new Error((await response.json()).error || 'Nie udało się przełączyć projektu do sprzątania');
  }, setup.targetProjectId);
  await page.reload();
  await openView(page, 'planner');
  await page.locator('#planner-show-areas').click();
  await expect(page.locator('.planner-cross-project-row.incoming', { hasText: setup.workerName })).toHaveCount(0);
  await expect(page.locator(`.planner-cell[data-user-id="${setup.workerId}"][data-date="${planDate}"] .plan-chip.transport-only`)).toBeVisible();
  await page.evaluate(async ({ workerId, planDate }) => {
    const planner = await fetch(`/api/planner?from=${planDate}&to=${planDate}`).then(response => response.json());
    const entries = planner.entries.filter(item => Number(item.user_id) === Number(workerId) && item.plan_date === planDate);
    for (const entry of entries) await fetch(`/api/planner/entries/${entry.id}`, { method: 'DELETE' });
  }, { workerId: setup.workerId, planDate });
  await expectViewportContained(page);
});

test('odprawa i zagnieżdżone szczegóły zachowują okno źródłowe', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const { dependent, meeting } = await createRelatedData(page, suffix);
  await openView(page, 'operations');
  await page.locator('[data-operations-tab="meetings"]').click();
  await expect(page.locator(`[data-meeting-open="${meeting.id}"]`)).toBeVisible();
  await page.locator(`[data-meeting-open="${meeting.id}"]`).click();
  await expect(page.locator('#insight-dialog')).toBeVisible();
  await expect(page.locator(`.meeting-plan-item[data-meeting-item="task:${dependent.id}"]`)).toBeVisible();
  await expect(page.locator('[data-meeting-priority] option')).toHaveCount(4);
  await expect(page.locator('.meeting-priority-badge').first()).toHaveText('P2');
  await expect(page.locator('[data-meeting-group-config]')).toHaveCount(0);
  await expectViewportContained(page);

  await page.locator(`[data-operation-jump="task:${dependent.id}"]`).click();
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(dependent.title);
  await page.locator('#close').click();
  await expect(page.locator('#modal')).not.toBeVisible();
  await expect(page.locator('#insight-dialog')).toBeVisible();
});

test('przejście do zależności udostępnia Wróć i zachowuje formularz', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-stack-${Date.now()}`;
  const { source, dependent } = await createRelatedData(page, suffix);
  await openView(page, 'tasks');
  await page.locator(`.task-card[data-task-id="${dependent.id}"]`).click();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(dependent.title);
  await page.locator(`[data-dependency-jump="task:${source.id}"]`).click();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(source.title);
  await expect(page.locator('#record-back')).toBeVisible();
  await expectViewportContained(page);
  await page.locator('#record-back').click();
  await expect(page.locator('#fields [name="title"]')).toHaveValue(dependent.title);
  await expect(page.locator('#record-back')).toBeHidden();
});


test('responsywność: konfigurator wykorzystuje stronę, a popupy dopasowują szerokość', async ({ page }) => {
  test.setTimeout(120_000);
  for (const width of [1920, 1440, 1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await openView(page, 'settings');
    await expect.poll(() => page.evaluate(() => {
      const element = document.querySelector('.settings-home');
      return element?.parentElement ? element.parentElement.clientWidth - element.clientWidth : Infinity;
    })).toBeLessThanOrEqual(4);
    if (width === 1920) await page.screenshot({ path: '/tmp/plc-responsive-settings.png' });
    const panels = await page.locator('[data-config-panel]').evaluateAll(elements => elements.map(element => element.dataset.configPanel).filter(key => key !== 'ops_automations'));
    for (const panel of panels) {
      await page.locator(`[data-config-panel="${panel}"]`).click();
      await expect(page.locator('#config-full-dialog')).toBeVisible();
      await expectViewportContained(page);
      await expect.poll(() => page.locator('#config-full-dialog').evaluate(dialog => dialog.scrollWidth - dialog.clientWidth)).toBeLessThanOrEqual(2);
      if (panel === 'status_matrix') {
        await openStatusBoardOptions(page);
        await page.locator('#status-states-open').click();
        const sizes = await page.locator('#config-full-dialog').evaluate(dialog => ({ width: dialog.clientWidth, content: dialog.querySelector('.status-state-config').getBoundingClientRect().width }));
        expect(sizes.width).toBeLessThanOrEqual(960);
        expect(sizes.width - sizes.content).toBeLessThanOrEqual(60);
        if (width === 1920) await page.screenshot({ path: '/tmp/plc-responsive-status-states.png' });
      }
      if (['reminders', 'backup'].includes(panel)) expect(await page.locator('#config-full-dialog').evaluate(dialog => dialog.clientWidth)).toBeLessThanOrEqual(600);
      await page.locator('#config-full-close').click();
    }
  }
});

test('Planner rozlicza przedziały pracy, noc i przyrost salda w edytorze dnia', async ({page}) => {
  const worker=await page.evaluate(async()=>{
    const response=await fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:`clock.ui.${Date.now()}`,display_name:'Pracownik godzin zmian',password:'test-password',project_role:'user',planner_enabled:1})});
    if(!response.ok)throw new Error((await response.json()).error);return response.json();
  });
  try {
    await openView(page,'settings');
    await page.locator('[data-config-panel="planner_shifts"]').click();
    await expect(page.locator('[name="planner_day_start"]')).toHaveValue('06:00');
    await expect(page.locator('[name="planner_day_end"]')).toHaveValue('17:00');
    await expect(page.locator('[name="planner_night_start"]')).toHaveValue('17:00');
    await page.locator('[name="planner_day_start"]').fill('07:00');
    await page.locator('[name="planner_day_end"]').fill('18:00');
    await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/planner/work-time-settings')&&response.request().method()==='PATCH'),page.locator('.planner-time-settings button').click()]);
    await expect(page.locator('#toast')).toHaveText('Ustawienia czasu pracy zostały zapisane');
    await page.locator('#config-full-close').click();
    await page.locator('[data-config-panel="planner_global"]').click();
    await page.locator('[name="planner_night_bonus_multiplier"]').fill('2');
    await page.locator('[name="planner_night_bonus_start"]').fill('22:00');
    await page.locator('[name="planner_night_bonus_end"]').fill('06:00');
    await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/planner/work-time-settings')&&response.request().method()==='PATCH'),page.locator('.planner-time-settings button').click()]);
    await expect(page.locator('#toast')).toHaveText('Ustawienia czasu pracy zostały zapisane');
    await page.locator('#config-full-close').click();
    await openView(page,'planner');
    await page.locator('#planner-range-from').fill('2034-01-09');
    await page.locator('#planner-range-to').fill('2034-01-10');
    await page.locator('[data-plan-range-apply]').click();
    const cell=page.locator(`.planner-cell[data-user-id="${worker.id}"][data-date="2034-01-09"]`);
    await expect(cell).toBeVisible();await cell.dblclick();
    await page.locator('#planner-entry-add-work').click();
    await expect(page.locator('[data-plan-start]')).toHaveValue('07:00');
    await expect(page.locator('[data-plan-end]')).toHaveValue('18:00');
    await expect(page.locator('[data-plan-break]')).toHaveValue('30');
    await expect(page.locator('#planner-raw-day')).toHaveText('W tym dniu: +2,5 h');
    await expect(page.locator('#planner-weighted-day')).toHaveText('W tym dniu: +3,75 h');
    await page.locator('[data-plan-shift]').selectOption('Noc');
    await expect(page.locator('[data-plan-start]')).toHaveValue('17:00');
    await expect(page.locator('[data-plan-end]')).toHaveValue('04:00');
    await expect(page.locator('#planner-raw-day')).toHaveText('W tym dniu: +2,5 h');
    await expect(page.locator('#planner-weighted-day')).toHaveText('W tym dniu: +5 h');
    const viewport=page.viewportSize();
    if(viewport.width===1440)for(const width of [1000,900,768]){await page.setViewportSize({width,height:900});await expectViewportContained(page);expect(await page.locator('#planner-dialog').evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(2);}
    await page.setViewportSize(viewport);
    await expectViewportContained(page);
    await page.locator('#planner-form .dialog-actions .primary').click();
    await expect(page.locator('#planner-dialog')).not.toBeVisible();
    const data=await page.evaluate(()=>fetch('/api/planner?from=2034-01-09&to=2034-01-09').then(r=>r.json()));
    const detail=data.time_details.details.find(r=>r.user_id===worker.id);
    expect(detail.actual_hours).toBe(10.5);expect(detail.overtime_raw).toBe(2.5);expect(detail.overtime_weighted).toBe(5);expect(detail.night_hours).toBe(6);
    await cell.dblclick();
    await expect(page.locator('[data-plan-start]')).toHaveValue('17:00');
    await expect(page.locator('#planner-weighted-day')).toHaveText('W tym dniu: +5 h');
    await page.locator('#planner-dialog-cancel').click();
  } finally {
    await page.request.delete(`/api/users/${worker.id}`);
    await page.request.patch('/api/planner/work-time-settings',{data:{settings:{planner_day_start:'06:00',planner_day_end:'17:00',planner_day_break_minutes:30,planner_night_start:'17:00',planner_night_end:'04:00',planner_night_break_minutes:30,planner_night_bonus_multiplier:1.5,planner_night_bonus_start:'22:00',planner_night_bonus_end:'06:00',planner_night_bonus_all_hours:0}}});
  }
});

test('Status Skupienie zachowuje edycję i ukrywa metadane w tabelach oraz Pivocie', async({page},testInfo)=>{
  await page.evaluate(()=>fetch('/api/preferences',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({status_focus:false})}));
  const setup=await createPivotExample(page,`Focus-${testInfo.project.name}-${Date.now()}`);
  const extra=await page.evaluate(async setup=>{
    const request=async(path,body,method='POST')=>{const r=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw new Error((await r.json()).error);return r.json();};
    const duplicate=await request('/api/status',{controller:setup.plcs[0].code,board_id:setup.board.id,status_group_id:setup.group.id,matrix_values:{[setup.basic.id]:'BFW',[setup.delivered.id]:'Done',[setup.checked.id]:'Never checked'}});
    const legacy=await request('/api/status',{controller:setup.plcs[0].code,board_id:setup.board.id,function_detail:'Punkt bez grupy do uzupełnienia',status:'Never checked'});
    return {duplicate,legacy};
  },setup);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const content=page.locator('#status-matrix-content');
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','false');
  await expect(content.locator('.matrix-row-action').first()).toBeVisible();
  await expect(content.locator('.matrix-last-update').first()).toBeVisible();
  await page.locator('#status-focus').click();
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  await expect(content.locator('.matrix-row-action,.matrix-last-update,[data-status-open]')).toHaveCount(0);
  await expect(content.locator('.matrix-progress').first()).toBeVisible();
  await expect(page.locator('.status-inline-metrics')).toBeVisible();
  await expect(page.locator('#status-focus')).toBeEnabled();
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  await page.evaluate(()=>fetch('/api/logout',{method:'POST'}));
  await login(page);await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  if(testInfo.project.name!=='mobile') {
    const overflow=await content.locator('.status-matrix-table').evaluateAll(tables=>tables.map(table=>table.scrollWidth-table.clientWidth));
    expect(overflow.every(width=>width<=1),JSON.stringify(overflow)).toBeTruthy();
  }
  const first=page.locator(`tr[data-id="${setup.points[0].id}"]`);
  await expect(first.locator(`[data-column="${setup.basic.id}"]`)).toContainText('BFW');
  await first.locator(`[data-status-cell][data-column="${setup.checked.id}"]`).click();
  await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  await expect(content.locator('[data-status-open],.matrix-last-update')).toHaveCount(0);
  await first.locator('td').first().click();await expect(page.locator('#modal')).not.toBeVisible();
  for(const mode of ['within','global','']){
    await page.locator('#status-group-functional').click();await page.locator('#action-fields [name="mode"]').selectOption(mode);await page.locator('#action-submit').click();
    await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');await expect(content.locator('[data-status-open],.matrix-last-update')).toHaveCount(0);
  }
  await page.locator('#status-show-unassigned').click();
  await expect(content.locator(`tr[data-id="${extra.legacy.id}"]`)).toContainText('Punkt bez grupy');
  await content.locator(`tr[data-id="${extra.legacy.id}"] [data-status-legacy]`).click();
  await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  await openView(page,'tasks');await openView(page,'status');
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  await page.locator('#status-focus').click();
  await expect(content.locator('.matrix-row-action').first()).toBeVisible();
  await expect(content.locator('.matrix-last-update').first()).toBeVisible();
  await page.evaluate(async setup=>{for(const [path,item] of [[`/api/status-groups/${setup.group.id}`,setup.group],[`/api/status-groups/${setup.group.id}/subgroups/${setup.subgroup.id}`,setup.subgroup]]){const r=await fetch(path,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({...item,pivot_view:1})});if(!r.ok)throw new Error((await r.json()).error);}},setup);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const pivot=page.locator(`[data-status-matrix-group="${setup.group.id}"] .direct .status-pivot-table`);
  await expect(pivot.locator('.status-comparison-actions-row').first()).toBeVisible();
  await page.locator('#status-focus').click();
  await expect(content.locator('.status-comparison-updates-row,.status-comparison-actions-row,[data-status-open]')).toHaveCount(0);
  await expect(pivot.locator(`[data-status-comparison-scope="plc:${setup.plcs[0].id}"] > th`)).toHaveAttribute('rowspan','2');
  await pivot.locator(`[data-status-cell][data-id="${extra.duplicate.id}"][data-column="${setup.checked.id}"]`).click();
  await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  await expect(pivot.locator(`[data-status-cell][data-id="${extra.duplicate.id}"]`)).toHaveCount(2);
  await expect(page.locator('#status-focus')).toHaveAttribute('aria-pressed','true');
  await expect(content.locator('.status-comparison-updates-row,.status-comparison-actions-row')).toHaveCount(0);
  await expectViewportContained(page);
  await page.screenshot({path:`/tmp/plc-focus-${testInfo.project.name}.png`});
  await page.locator('#status-focus').click();
  await expect(pivot.locator('.status-comparison-updates-row').first()).toBeVisible();
  await expect(pivot.locator('.status-comparison-actions-row').first()).toBeVisible();
  const data=await page.evaluate(async setup=>{const rows=await fetch(`/api/status?board_id=${setup.board.id}`).then(r=>r.json());return {original:rows.find(r=>r.id===setup.points[0].id).matrix_values[setup.checked.id],duplicate:rows.find(r=>r.id===setup.duplicateId).matrix_values[setup.checked.id],legacy:rows.find(r=>r.id===setup.legacyId).status};},{...setup,duplicateId:extra.duplicate.id,legacyId:extra.legacy.id});
  expect(data).toEqual({original:'Done',duplicate:'Done',legacy:'Done'});
});


test('Ikony stanów mają wspólny rozmiar i środek we wszystkich motywach i kontekstach', async ({page}) => {
  await openView(page,'status');
  const errors = await page.evaluate(() => {
    const source = [...document.querySelectorAll('.status-symbol')].filter(icon=>icon.querySelector('svg'));
    if (!source.length) return ['Brak ikon do sprawdzenia'];
    const themes=['industrial-pro','modern-light','dark-professional','siemens-inspired','rockwell-inspired','green-automation','amber-industrial','tech-purple','steel-blue','minimal-pro'];
    const contexts=['matrix-cell','status-symbol-legend','status-symbol-legend compact','status-subpoint-field','matrix-status-options','meeting-selection-table','status-comparison-value'];
    const fixture=document.createElement('dialog');document.body.append(fixture);fixture.showModal();
    const errors=[];const previous=document.documentElement.dataset.theme;
    try {
      for(const context of contexts){
        const holder=document.createElement('div');holder.className=context;
        const parent=context==='matrix-status-options'?document.createElement('button'):document.createElement('span');holder.append(parent);
        source.forEach(icon=>parent.append(icon.cloneNode(true)));fixture.append(holder);
      }
      for(const theme of themes){
        document.documentElement.dataset.theme=theme;
        for(const icon of fixture.querySelectorAll('.status-symbol')){
          const box=icon.getBoundingClientRect(),svg=icon.querySelector('svg'),frame=svg.querySelector('.status-icon-frame');
          const center=new DOMPoint(12,12).matrixTransform(svg.getScreenCTM());
          if(Math.abs(box.width-20)>.1||Math.abs(box.height-20)>.1||Math.abs(center.x-box.x-box.width/2)>.1||Math.abs(center.y-box.y-box.height/2)>.1||!frame)errors.push(`${theme}: ${icon.parentElement.parentElement.className}`);
        }
      }
    } finally {fixture.close();fixture.remove();document.documentElement.dataset.theme=previous;}
    return errors;
  });
  expect(errors).toEqual([]);
});

test('Normy czasu pracy zapisują wszystkie pola wyłącznie wspólnym przyciskiem Zapisz',async({page})=>{
  const initial=await page.evaluate(()=>fetch('/api/config').then(r=>r.json()).then(data=>data.settings));
  const keys=['planner_online_hours','planner_base_hours','planner_night_bonus_start','planner_night_bonus_end','planner_night_bonus_multiplier'];
  try {
    await openView(page,'settings');await page.locator('[data-config-panel="planner_global"]').click();
    const form=page.locator('#planner-norms-form');
    await expect(form.locator('button')).toHaveCount(2);await expect(form.getByRole('button',{name:'Zapisz',exact:true})).toBeVisible();
    await form.locator('[name="planner_online_hours"]').fill('11');
    await form.locator('[name="planner_base_hours"]').fill('0');
    await form.locator('[name="planner_night_bonus_start"]').fill('21:00');
    await form.locator('[name="planner_night_bonus_end"]').fill('05:00');
    await form.locator('[name="planner_night_bonus_multiplier"]').fill('2.5');
    await form.locator('[name="planner_online_hours"]').focus();
    const unsaved=await page.evaluate(()=>fetch('/api/config').then(r=>r.json()).then(data=>data.settings));
    for(const key of keys)expect(unsaved[key]).toBe(initial[key]);
    await page.locator('#config-full-close').click();
    await expect(page.locator('#action-dialog')).toBeVisible();await page.locator('#action-cancel').click();
    await expect(form.locator('[name="planner_online_hours"]')).toHaveValue('11');
    await form.getByRole('button',{name:'Anuluj zmiany',exact:true}).click();
    await expect(form.locator('[name="planner_online_hours"]')).toHaveValue(String(initial.planner_online_hours));
    await expect(form.getByRole('button',{name:'Anuluj zmiany',exact:true})).toBeDisabled();
    await form.locator('[name="planner_online_hours"]').fill('11');
    await page.keyboard.press('Escape');await expect(page.locator('#action-dialog')).toBeVisible();
    await page.locator('#action-submit').click();await expect(page.locator('#config-full-dialog')).not.toBeVisible();
    await page.locator('[data-config-panel="planner_global"]').click();
    await expect(form.locator('[name="planner_online_hours"]')).toHaveValue(String(initial.planner_online_hours));
    for(const [key,value] of Object.entries({planner_online_hours:'11',planner_base_hours:'0',planner_night_bonus_start:'21:00',planner_night_bonus_end:'05:00',planner_night_bonus_multiplier:'2.5'}))await form.locator(`[name="${key}"]`).fill(value);
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api/planner/work-time-settings')&&r.request().method()==='PATCH'&&r.ok()),form.getByRole('button',{name:'Zapisz',exact:true}).click()]);
    await expect(page.locator('#toast')).toHaveText('Ustawienia czasu pracy zostały zapisane');
    await page.locator('#config-full-close').click();await page.locator('[data-config-panel="planner_global"]').click();
    await expect(form.locator('[name="planner_base_hours"]')).toHaveValue('0');
    await expect(form.locator('[name="planner_night_bonus_multiplier"]')).toHaveValue('2.5');
    await expect(form.locator('[name="planner_night_bonus_start"]')).toHaveValue('21:00');
  }finally{
    await page.evaluate(async({initial,keys})=>{await fetch('/api/planner/work-time-settings',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({settings:Object.fromEntries(keys.map(key=>[key,initial[key]]))})});},{initial,keys});
  }
});

test('Ustawienia użytkownika są w osobnym module, a tożsamość w menu',async({page})=>{
  await expect(page.locator('.topbar #me,.topbar #theme-switch,.topbar #password-change,.topbar #security-manage')).toHaveCount(0);
  await expect(page.locator('.sidebar #me')).not.toBeEmpty();
  await openView(page,'account');
  await expect(page.locator('#title')).toHaveText('Ustawienia użytkownika');
  await expect(page.locator('#theme-switch')).toBeVisible();await expect(page.locator('#password-change')).toBeVisible();await expect(page.locator('#security-manage')).toBeVisible();
  await expect(page.locator('#export')).toBeHidden();
  await page.locator('#theme-switch').click();await expect(page.locator('#theme-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await openView(page,'status');await expect(page.locator('#export')).toBeVisible();
  await openView(page,'account');await expect(page.locator('#theme-switch')).toBeVisible();
  await expectViewportContained(page);
});

test('Pivot ukrywa kolumnę zakresu dla jednego wybranego PLC i przywraca ją dla całego projektu',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Scope-${testInfo.project.name}-${Date.now()}`);
  await page.evaluate(async setup=>{const r=await fetch(`/api/status-groups/${setup.group.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({...setup.group,pivot_view:1})});if(!r.ok)throw new Error('Nie udało się ustawić Pivot');},setup);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const pivot=page.locator(`[data-status-matrix-group="${setup.group.id}"] .direct .status-pivot-table`);
  await expect(pivot.locator('thead')).toContainText('Obszar / sterownik');
  await page.evaluate(code=>{const input=document.querySelector('#controller');input.value=code;input.dispatchEvent(new Event('change',{bubbles:true}));},setup.plcs[0].code);
  await expect(pivot.locator('col[data-status-column-key^="comparison-scope:"]')).toHaveCount(0);
  await expect(pivot.locator('thead')).not.toContainText('Obszar / sterownik');
  await expect(pivot.locator('[data-status-cell]').first()).toBeVisible();
  const widths=await pivot.locator('col').evaluateAll(cols=>cols.map(col=>col.getBoundingClientRect().width));
  expect(widths.every(width=>Number.isFinite(width)&&width>=80)).toBeTruthy();
  await page.evaluate(()=>{const input=document.querySelector('#controller');input.value='all';input.dispatchEvent(new Event('change',{bubbles:true}));});
  await expect(pivot.locator('thead')).toContainText('Obszar / sterownik');
  await expectViewportContained(page);
});

test('Menu zachowuje użytkownika, wylogowanie i autora w małym oknie',async({page})=>{
  await expect(page.locator('.topbar #logout')).toHaveCount(0);
  await expect(page.locator('.sidebar-identity #logout')).toHaveCount(1);
  await page.setViewportSize({width:768,height:600});
  await page.locator('#mobile-menu').click();
  for(const selector of ['.sidebar #me','.sidebar #logout','.sidebar .app-credit b']){
    const item=page.locator(selector);await expect(item).toBeVisible();
    const box=await item.boundingBox();expect(box.y).toBeGreaterThanOrEqual(64);expect(box.y+box.height).toBeLessThanOrEqual(600);
  }
  const separation=await page.locator('#nav [data-view="account"]').evaluate(el=>parseFloat(getComputedStyle(el).marginTop));
  expect(separation).toBeGreaterThanOrEqual(12);
  await page.locator('.sidebar #logout').click();await page.waitForURL('**/login.html');
});

test('Zwijanie menu zachowuje pionowe pozycje i zmienia wylogowanie na ikonę',async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  if(!await page.locator('body').evaluate(el=>el.classList.contains('sidebar-collapsed')))await page.locator('#sidebar-pin').click();
  const logout=page.locator('.sidebar #logout');
  await expect(logout.locator('.logout-icon')).toBeVisible();await expect(logout.locator('.logout-label')).toBeHidden();
  await expect(logout).toHaveAttribute('title','Wyloguj');await expect(logout).toHaveAccessibleName('Wyloguj');
  const geometry=()=>page.locator('.sidebar').evaluate(sidebar=>[...sidebar.querySelectorAll('#sidebar-pin,.select-label,#nav>button:not([hidden]),.sidebar-identity,.app-credit')].map(el=>({key:el.dataset.view||el.id||el.className,top:el.getBoundingClientRect().top,height:el.getBoundingClientRect().height})));
  const before=await geometry();
  await page.locator('#sidebar-pin').click();await expect(page.locator('body')).not.toHaveClass(/sidebar-collapsed/);
  await expect(logout.locator('.logout-label')).toBeVisible();await expect(page.locator('.sidebar #me')).toBeVisible();
  const after=await geometry();expect(after.map(row=>row.key)).toEqual(before.map(row=>row.key));
  for(let i=0;i<before.length;i++){expect(Math.abs(after[i].top-before[i].top),before[i].key).toBeLessThanOrEqual(1);expect(Math.abs(after[i].height-before[i].height),before[i].key).toBeLessThanOrEqual(1);}
  await page.locator('#sidebar-pin').click();
  const again=await geometry();for(let i=0;i<before.length;i++)expect(Math.abs(again[i].top-before[i].top),before[i].key).toBeLessThanOrEqual(1);
});

test('Status nie przypisuje odpowiedzialnych, pokazuje powiązania nad zależnościami i przycisk Historia',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Simple-${testInfo.project.name}-${Date.now()}`);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await page.locator(`[data-status-open="${setup.points[0].id}"]`).first().click();
  await expect(page.locator('#audit-toggle')).toHaveText('Historia');
  await openRecordHistory(page);await expect(page.locator('#audit-section h3')).toHaveText('Historia');
  await expect(page.locator('#audit-toggle')).toHaveText('Ukryj historię');
  if(await page.locator('button[data-record-tab="data"]').isVisible())await page.locator('button[data-record-tab="data"]').click();
  await page.locator('#edit-record').click();
  await expect(page.locator('#fields [name="responsible_user_ids"],#fields [name="responsible_user_id"]')).toHaveCount(0);
  await expect(page.locator('#fields')).not.toContainText('Każda pozycja pokazuje źródło');
  const order=await page.locator('#fields').evaluate(root=>Boolean(root.querySelector('#multi-links').closest('.field').compareDocumentPosition(root.querySelector('.status-execution-summary'))&Node.DOCUMENT_POSITION_FOLLOWING));
  expect(order).toBeTruthy();
  await page.locator('#fields [name="current_note"]').fill('Edycja bez przypisywania osób');
  await page.locator('#record-save').click();await expect(page.locator('#modal')).not.toBeVisible();
  const point=await page.evaluate(id=>fetch(`/api/status/${id}`).then(r=>r.json()),setup.points[0].id);
  expect(point.responsible_user_ids).toEqual([]);
});

test('Warunki wykonania dziedziczą się z konfiguratora, a wyjątek punktu nie zmienia pozostałych rekordów',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Conditions-${testInfo.project.name}-${Date.now()}`);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await openView(page,'settings');await page.locator('[data-config-panel="status_matrix"]').click();
  await selectStatusConfigScope(page,setup.group.id);
  await expect(page.locator('.sc-configurator [data-execution-conditions]')).toHaveCount(0);
  const inline=page.locator(`[data-sc-predecessors="${setup.checked.id}"]`);await inline.locator('summary').click();await inline.locator(`[data-sc-predecessor="${setup.delivered.id}"]`).check();
  await page.locator('[data-sc-column-save]').click();await expect(page.locator('[data-sc-column-feedback]')).toContainText('Checked');
  const editor=page.locator('#status-conditions-dialog');const checked=editor.locator('[data-condition-column="Checked"]');
  await page.locator('#config-full-close').click();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  expect((await page.locator('.status-board-tabs').boundingBox()).height).toBeLessThan(65);
  const point=setup.points[1];const cell=page.locator(`[data-status-cell][data-id="${point.id}"][data-column="${setup.checked.id}"]`);
  await cell.click();await page.locator('[data-matrix-status-value="Done"]').click();await expect(page.locator('#toast')).toContainText('Najpierw ukończ podpunkty');
  await page.keyboard.press('Escape');
  await page.locator(`[data-status-open="${point.id}"]`).first().click();await expect(page.locator('#modal')).toBeVisible();await page.locator('#edit-record').click();
  await page.locator('#fields [data-execution-conditions="point"]').click();await expect(editor.locator('[name="mode"]')).toHaveValue('inherit');
  await editor.locator('[name="mode"]').selectOption('custom');await checked.locator('summary').click();await checked.locator('input[value="Delivered"]').uncheck();
  await editor.getByRole('button',{name:'Zapisz warunki',exact:true}).click();await expect(editor).not.toBeVisible();await expect(page.locator('#modal')).toBeVisible();
  await page.locator('#fields [name="current_note"]').fill('Edycja po zdjęciu automatycznej blokady');await page.locator('#record-save').click();await expect(page.locator('#modal')).not.toBeVisible();await cell.click();await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(page.locator('.matrix-status-popover')).not.toBeVisible();
  const conditions=await page.evaluate(async({group,point})=>({group:await fetch(`/api/status-conditions/group/${group}`).then(r=>r.json()),point:await fetch(`/api/status-conditions/point/${point}`).then(r=>r.json())}),{group:setup.group.id,point:point.id});
  expect(conditions.group.rules.column_dependencies.Checked).toEqual(['Delivered']);expect(conditions.point.mode).toBe('custom');expect(conditions.point.rules.column_dependencies).toEqual({});
});

test('Komentarze są obok danych, a mobilne zakładki zachowują szkic i pokazują historię',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Comments-${testInfo.project.name}-${Date.now()}`);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();await page.locator(`[data-status-open="${setup.points[0].id}"]`).first().click();
  await expect(page.locator('#modal')).toBeVisible();
  if(testInfo.project.name==='mobile'){
    await expect(page.locator('.record-tabs')).toBeVisible();await openRecordComments(page);
  }else{
    const positions=await page.evaluate(()=>({main:document.querySelector('#record-main-column').getBoundingClientRect().right,comments:document.querySelector('#comments-section').getBoundingClientRect().left}));
    expect(positions.comments).toBeGreaterThanOrEqual(positions.main-1);await expect(page.locator('.record-tabs')).toBeHidden();
  }
  await page.locator('#comment-content').fill('Szkic komentarza pozostaje po zmianie widoku');
  if(testInfo.project.name==='mobile'){
    await page.locator('button[data-record-tab="data"]').click();await openRecordHistory(page);await expect(page.locator('#audit-section')).toBeVisible();await openRecordComments(page);
    await expect(page.locator('#comment-content')).toHaveValue('Szkic komentarza pozostaje po zmianie widoku');
  }
  await page.locator('#comment-add').click();await expect(page.locator('#comments-list')).toContainText('Szkic komentarza pozostaje po zmianie widoku');
  await expect(page.locator('[data-record-comments-count]')).toHaveText('1');await expectViewportContained(page);
});

test('Konfigurator łączy wymagane podpunkty i domyślne zapotrzebowania, pokazuje nazwy i pozwala anulować zmiany',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Inline-${testInfo.project.name}-${Date.now()}`);
  const response=await page.request.post('/api/completion-requirements',{data:{name:`Wsparcie dokumentacji ${testInfo.project.name} ${Date.now()}`}});expect(response.ok()).toBeTruthy();const requirement=await response.json();
  await page.reload();await openView(page,'settings');await page.locator('[data-config-panel="status_matrix"]').click();
  await page.locator('[data-status-board-select]').selectOption(String(setup.board.id));await selectStatusConfigScope(page,setup.group.id);
  await expect(page.locator('.sc-configurator [data-execution-conditions]')).toHaveCount(0);
  const row=page.locator(`[data-status-config-column="${setup.checked.id}"]`),picker=row.locator('[data-sc-predecessors]');
  const headers=await row.locator('xpath=../../thead/tr/th').allTextContents();
  expect(headers.indexOf('Wymaga')).toBe(headers.indexOf('Zestaw stanów')+1);expect(headers.indexOf('Opis dla pracownika')).toBe(headers.indexOf('Wymaga')+1);
  await picker.locator('summary').click();await expect(picker.locator('[data-sc-predecessor]')).toHaveCount(1);
  await picker.locator(`[data-sc-predecessor="${setup.delivered.id}"]`).check();await picker.locator(`[data-sc-default-requirement="${requirement.id}"]`).check();await expect(picker).toHaveAttribute('open','');
  await expect(picker.locator('summary')).toContainText('Delivered');await expect(picker.locator('summary')).toContainText(requirement.name);
  const sizing=await row.evaluate(row=>({set:row.querySelector('[data-sc-column-field=state_set_id]').getBoundingClientRect().width,progress:row.querySelector('.sc-progress-cell').getBoundingClientRect().width}));expect(sizing.set).toBeLessThanOrEqual(114);expect(sizing.progress).toBeLessThanOrEqual(80);
  await expect(page.locator('[data-sc-column-save]')).toBeEnabled();await page.locator('[data-sc-column-cancel]').click();
  await expect(page.locator(`[data-sc-predecessors="${setup.checked.id}"] summary`)).toHaveText('Brak wymagań');
  const choose=async()=>{const menu=page.locator(`[data-sc-predecessors="${setup.checked.id}"]`);await menu.locator('summary').click();await menu.locator(`[data-sc-predecessor="${setup.delivered.id}"]`).check();await menu.locator(`[data-sc-default-requirement="${requirement.id}"]`).check();};
  await choose();await page.locator('[data-sc-column-save]').click();await expect(page.locator('[data-sc-column-feedback]')).toContainText('Statusy pozostały bez zmian');
  const actual=await page.evaluate(id=>fetch(`/api/status-conditions/group/${id}`).then(r=>r.json()),setup.group.id);expect(actual.rules.column_dependencies.Checked).toEqual(['Delivered']);expect(actual.rules.column_requirement_ids.Checked).toEqual([requirement.id]);
  const savedPicker=page.locator(`[data-sc-predecessors="${setup.checked.id}"]`);await expect(savedPicker.locator('summary')).toContainText('Delivered');await expect(savedPicker.locator('summary')).toContainText(requirement.name);
  const reverse=page.locator(`[data-sc-predecessors="${setup.delivered.id}"]`);await reverse.locator('summary').click();await reverse.locator(`[data-sc-predecessor="${setup.checked.id}"]`).check();
  await page.locator('[data-sc-column-save]').click();await expect(page.locator('[data-sc-column-feedback]')).toContainText('Cykl');
  await expect(page.locator('[data-sc-column-save]')).toBeEnabled();await expectViewportContained(page);
  const old=await page.request.get(`/api/status/${setup.points[1].id}`);expect((await old.json()).column_requirements).toEqual({});
  const created=await page.request.post('/api/status',{data:{controller:setup.plcs[0].code,board_id:setup.board.id,status_group_id:setup.group.id,matrix_values:{[setup.basic.id]:'Nowy dokument'}}});expect(created.ok()).toBeTruthy();expect((await created.json()).column_requirements.Checked).toEqual([requirement.id]);
});

test('formularz statusu zapisuje kilka podpunktów w kolejności reguł także przy cofaniu ukończenia',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Reverse-${testInfo.project.name}-${Date.now()}`),point=setup.points[1];
  await page.evaluate(async setup=>{
    const response=await fetch(`/api/status-conditions/group/${setup.group.id}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:'custom',rules:{column_dependencies:{Checked:['Delivered']}}})});
    if(!response.ok)throw new Error(await response.text());
  },setup);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const editValues=async value=>{
    await page.locator(`[data-status-open="${point.id}"]`).first().click();await expect(page.locator('#modal')).toBeVisible();await page.locator('#edit-record').click();
    for(const column of [setup.delivered,setup.checked])await page.locator(`#fields [data-matrix-value][data-column="${column.id}"]`).selectOption(value);
    await page.locator('#record-save').click();await expect(page.locator('#modal')).not.toBeVisible();
  };
  await editValues('Done');await editValues('Ready to test');
  const actual=await page.evaluate(id=>fetch(`/api/status/${id}`).then(r=>r.json()),point.id);
  expect(actual.matrix_values[setup.delivered.id]).toBe('Ready to test');expect(actual.matrix_values[setup.checked.id]).toBe('Blocked');expect(actual.automatic_cell_blocks[setup.checked.id].previous_value).toBe('Ready to test');
});

test('ikona podpunktu pokazuje wymagania i przypisane zapotrzebowania, a blokada działa w tabeli i pivocie',async({page},testInfo)=>{
  const setup=await createPivotExample(page,`Hints-${testInfo.project.name}-${Date.now()}`);
  const created=await page.evaluate(async setup=>{
    const request=async(path,body,method='POST')=>{const response=await fetch(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error(await response.text());return response.json();};
    const requirement=await request('/api/completion-requirements',{name:`Dostęp do dokumentacji ${Date.now()}`,description:'Dokumentacja dostępna do weryfikacji'});
    await request(`/api/status-conditions/group/${setup.group.id}`,{mode:'custom',rules:{column_dependencies:{Checked:['Delivered']},column_requirement_ids:{Checked:[requirement.id]}}},'PUT');
    const point=await request('/api/status',{controller:setup.plcs[0].code,board_id:setup.board.id,status_group_id:setup.group.id,matrix_values:{[setup.basic.id]:'Dokument do sprawdzenia'}});
    const second=await request('/api/status',{controller:setup.plcs[1].code,board_id:setup.board.id,status_group_id:setup.group.id,matrix_values:{[setup.basic.id]:'Inny dokument'}});
    return {requirement,point,second};
  },setup);
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  const checked=()=>page.locator(`[data-status-cell][data-id="${created.point.id}"][data-column="${setup.checked.id}"]`).first();
  await expect(checked().locator('.status-symbol')).toHaveAttribute('aria-label','Zablokowany');
  await checked().locator('.status-symbol').hover();const hint=page.locator('#status-cell-tooltip');await expect(hint).toBeVisible();
  await expect(hint.locator('.is-missing')).toContainText('Delivered');await expect(hint).toContainText(created.requirement.name);await expect(hint).toContainText(created.requirement.description);
  await page.keyboard.press('Escape');await expect(hint).toBeHidden();
  const delivered=page.locator(`[data-status-cell][data-id="${created.point.id}"][data-column="${setup.delivered.id}"]`).first();
  await delivered.hover();await expect(hint).toBeVisible();await expect(hint.locator('section')).toHaveCount(0);await expect(hint).not.toContainText('Brak przypisanych');
  await page.keyboard.press('Escape');
  await checked().click();await page.locator('[data-matrix-status-value="In progress"]').click();
  await expect(page.locator('#toast')).toContainText('podpunkt pozostaje zablokowany');
  await expect(checked().locator('.status-symbol')).toHaveAttribute('aria-label','Zablokowany');
  await delivered.click();await page.locator('[data-matrix-status-value="Done"]').click();
  await expect(checked().locator('.status-symbol')).toHaveAttribute('aria-label','Nigdy nie sprawdzone');
  await expect(page.locator(`[data-status-cell][data-id="${created.second.id}"][data-column="${setup.checked.id}"]`).first().locator('.status-symbol')).toHaveAttribute('aria-label','Zablokowany');
  await checked().focus();await expect(hint).toBeVisible();await expect(hint.locator('.is-met')).toContainText('Delivered');
  await page.keyboard.press('Escape');
  const changed=await page.request.patch(`/api/status-groups/${setup.group.id}`,{data:{...setup.group,pivot_view:1}});expect(changed.ok()).toBeTruthy();
  await page.reload();await openView(page,'status');await page.locator(`[data-status-board="${setup.board.id}"]`).click();
  await checked().hover();await expect(hint).toBeVisible();await expect(hint).toContainText(created.requirement.name);await expect(hint.locator('.is-met')).toContainText('Delivered');
  await expectViewportContained(page);
});
