import { test, expect } from '@playwright/test';

// Exercise real renderers with test fixtures, without submitting forms. The bridge exists only in this
// intercepted test response; it is never served by the application.
const names = ['state', 'setView', 'openAnnouncementDetails', 'openMeetingPlanDetails', 'openRecord', 'uiForm', 'openProjectDialog', 'openThemeDialog', 'openExportDialog', 'openBulkChoice', 'openLinkPicker', 'openGoalPicker', 'openEntitySelection', 'openFunctionGroupPoints', 'manageFunctionGroupList', 'openTaskChecklistPopup', 'openBulkStatus', 'openCalendarFilters', 'openCalendarAnnotation', 'openCalendarAnnotationsManager', 'openStatusTransferEditor', 'openStatusTransferRelations', 'openDailySummary', 'openPlannerCell', 'openPlannerHours', 'openPlannerSnapshots', 'openPlannerInformationQueue', 'openPlannerDayHistory', 'openPlannerRequirements', 'openDetailedKpi', 'openAreaComparison', 'openOverviewInsight', 'openAreaPerformanceDetails', 'openProjectMeeting', 'openExternalDependencyEditor', 'openExternalDependencyDetails', 'openAutomationEditor', 'changeOwnPassword', 'manageAccountSecurity'];

test.afterEach(async ({ page }) => {
  if (page.__dialogWorkerId) await page.request.delete(`/api/users/${page.__dialogWorkerId}`);
});

test('pełny przegląd okien: formularze, listy, szczegóły i zagnieżdżone popupy', async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  await page.route('**/app.js*', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() + `\nwindow.__layout = {${names.join(',')}};` });
  });
  await page.addInitScript(() => sessionStorage.setItem(`daily-summary:1:${new Date().toISOString().slice(0, 10)}`, '1'));
  await page.goto('/login.html');
  await page.locator('[name="username"]').fill('ui-admin');
  await page.locator('[name="password"]').fill('ui-test-password');
  await page.locator('#login-submit').click();
  await page.waitForFunction(() => window.__layout && document.querySelector('#project-dialog[open]'));
  await page.locator('.project-option').first().click();
  await expect(page.locator('#content .loading')).toHaveCount(0);
  await page.waitForFunction(() => window.__layout.state.config?.function_groups);
  await page.evaluate(async () => { await window.__layout.setView('tasks'); window.__layout.state.points = await (await fetch('/api/open-points?controller=all')).json(); });
  const worker = await page.request.post('/api/users', { data: {username:`layout.worker.${testInfo.project.name}.${Date.now()}`,display_name:'Pracownik testu okien',password:'layout-test-password',project_role:'user',project_active:1,planner_enabled:1} });
  expect(worker.ok()).toBeTruthy();
  page.__dialogWorkerId = (await worker.json()).id;
  const results = [];
  const taskId = await page.evaluate(() => window.__layout.state.tasks[0]?.id);
  expect(taskId).toBeTruthy();
  const inspect = async label => {
    await page.waitForTimeout(120);
    const boxes = await page.locator('dialog[open]').evaluateAll(dialogs => dialogs.map(dialog => {
      const box = dialog.getBoundingClientRect();
      const content = dialog.querySelector('.insight-content');
      const rootSpare = content ? box.bottom - content.getBoundingClientRect().bottom : 0;
      const spare = content?.lastElementChild ? content.getBoundingClientRect().bottom - content.lastElementChild.getBoundingClientRect().bottom - parseFloat(getComputedStyle(content).paddingBottom) : 0;
      return { spare: Math.max(spare, rootSpare), id: dialog.id, width: Math.round(box.width), overflow: dialog.scrollWidth - dialog.clientWidth, fieldsOverflow: Math.max(0, ...[...dialog.querySelectorAll('.formgrid,.picker-tools,.planner-day-kind,.planner-adjustments')].map(e => e.scrollWidth - e.clientWidth)), outside: box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1 };
    }));
    expect(boxes.length, label).toBeGreaterThan(0);
    results.push({ label, boxes });
    if (process.env.RESPONSIVE_AUDIT && ['Nowy rekord: tasks', 'Nowy rekord: points', 'Nowy rekord: goals', 'Przekazanie statusu', 'Punkty grupy funkcyjnej z wierszem', 'Plan dnia: praca i transport', 'Wykresy nad statystykami', 'Zapotrzebowanie', 'Nowy plan odprawy', 'Szczegóły zależności'].includes(label)) {
      await page.locator('dialog[open]').last().screenshot({ path: testInfo.outputPath(`${label.replace(/[^a-zA-Z0-9]/g, '_')}.png`) });
    }
  };
  const open = async (label, expression, id) => {
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    await page.evaluate(expression => { const a = window.__layout; void eval(expression); }, expression);
    await expect(page.locator(`#${id}`), label).toBeVisible();
    await inspect(label);
  };
  for (const type of ['status', 'tasks', 'points', 'notes', 'goals', 'announcements', 'controllers', 'global_users']) {
    await open(`Nowy rekord: ${type}`, `a.openRecord('${type}')`, 'modal');
    const field = page.locator('#fields input[type="text"]').first();
    if (await field.count()) await field.fill('Długi tekst testowy — obszar produkcji / stanowisko kontrolne');
    await inspect(`Dłuższa zawartość: ${type}`);
    if (type === 'tasks') {
      await page.evaluate(() => { void window.__layout.openLinkPicker(['status', 'task', 'point', 'goal', 'note']); });
      await expect(page.locator('#link-picker-dialog')).toBeVisible();
      await inspect('Powiązania nad formularzem');
    }
    if (type === 'goals') {
      await page.evaluate(() => window.__layout.openGoalPicker());
      await expect(page.locator('#goal-picker')).toBeVisible();
      await inspect('Elementy kamienia milowego nad formularzem');
    }
  }
  const cases = [
    ['Projekt', 'a.openProjectDialog()', 'project-dialog'],
    ['Motywy', 'a.openThemeDialog()', 'theme-dialog'],
    ['Eksport', 'a.openExportDialog()', 'export-dialog'],
    ['Potwierdzenie', `a.uiForm({title:'Potwierdzenie',description:'Czy na pewno wykonać operację?'})`, 'action-dialog'],
    ['Hasło', 'a.changeOwnPassword()', 'action-dialog'],
    ['Bezpieczeństwo', 'a.manageAccountSecurity()', 'action-dialog'],
    ['Wybór zbiorczy', `a.openBulkChoice({title:'Wybierz osoby',items:a.state.users.map(u=>({id:u.id,label:u.display_name}))})`, 'bulk-choice-dialog'],
    ['Checklista', `a.openTaskChecklistPopup(${taskId})`, 'task-checklist-dialog'],
    ['Szczegóły wiadomości', `a.openAnnouncementDetails({id:0,title:'Informacja testowa',content:'Treść informacji',labels:[]})`, 'insight-dialog'],
    ['Nowy plan odprawy', `a.openProjectMeeting({id:0,title:'Plan testowy',status:'open',period_from:'2026-12-01',period_to:'2026-12-14',items:[]},'plan')`, 'insight-dialog'],
    ['Podsumowanie odprawy', `a.openProjectMeeting({id:0,title:'Plan testowy',status:'open',period_from:'2026-12-01',period_to:'2026-12-14',items:[]},'review')`, 'insight-dialog'],
    ['Publiczny plan odprawy', `a.openMeetingPlanDetails({id:0,title:'Plan testowy',status:'open',items:[]})`, 'insight-dialog'],
    ['Zależność zewnętrzna', `a.openExternalDependencyEditor(null,a.state.points[0])`, 'action-dialog'],
    ['Szczegóły zależności', `a.openExternalDependencyDetails({id:0,point_title:'Dostawa dokumentacji',entity:{title:'Dokumentacja'},updates:[]})`, 'insight-dialog'],
    ['Szybkie dodawanie statusu', 'a.openBulkStatus()', 'bulk-status-dialog'],
    ['Filtry kalendarza', 'a.openCalendarFilters()', 'calendar-filter-dialog'],
    ['Adnotacja', 'a.openCalendarAnnotation()', 'action-dialog'],
    ['Lista adnotacji', 'a.openCalendarAnnotationsManager()', 'insight-dialog'],
    ['Przekazanie statusu', 'a.openStatusTransferEditor()', 'status-transfer-dialog'],
    ['Podsumowanie dzienne', 'a.openDailySummary()', 'daily-summary-dialog'],
    ['Wybór tematów odprawy', `a.openEntitySelection({meeting:true,from:'2026-12-01',to:'2026-12-14',allowed:['status','task','point','goal']})`, 'entity-selection-dialog'],
    ['Wybór powiązań', `a.openEntitySelection({date:'2026-12-01',allowed:['status','task','point','goal','note'],onApply:()=>{}})`, 'entity-selection-dialog'],
    ['Reguła automatyzacji', 'a.openAutomationEditor()', 'action-dialog'],
    ['Szczegóły KPI', 'a.openDetailedKpi()', 'insight-dialog'],
    ['Porównanie obszarów', 'a.openAreaComparison()', 'insight-dialog'],
    ['Lista zadań w przeglądzie', `a.openOverviewInsight('tasks')`, 'insight-dialog']
  ];
  for (const [label, expression, id] of cases) {
    if (label === 'Szczegóły KPI') {
      await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
      await page.evaluate(() => window.__layout.setView('overview'));
      await page.waitForFunction(() => window.__layout.state.overview?.controllers);
    }
    await open(label, expression, id);
  }
  const group = await page.evaluate(() => window.__layout.state.config.function_groups[0]?.id);
  if (group) {
    await open('Punkty grupy funkcyjnej', `a.openFunctionGroupPoints(${group})`, 'function-points-dialog');
    await page.locator('#function-point-add').click();
    await inspect('Punkty grupy funkcyjnej z wierszem');
    for (const kind of ['elements', 'subcategories']) await open(`Lista grupy: ${kind}`, `a.manageFunctionGroupList(${group},'${kind}')`, 'function-list-dialog');
  }
  await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
  await page.locator('[data-view="planner"]').evaluate(button => button.click());
  await page.waitForFunction(() => window.__layout.state.planner?.users?.length);
  const user = page.__dialogWorkerId;
  await open('Plan dnia', `a.openPlannerCell(${user},a.state.plannerFrom)`, 'planner-dialog');
  await page.locator('#planner-entry-add-work').click();
  await page.locator('#planner-entry-add-transport').click();
  await inspect('Plan dnia: praca i transport');
  await open('Statystyki', 'a.openPlannerHours()', 'planner-hours-dialog');
  await page.locator('#planner-hours-charts-open').click();
  await expect(page.locator('#planner-hours-charts-dialog')).toBeVisible();
  await inspect('Wykresy nad statystykami');
  await open('Snapshoty', 'a.openPlannerSnapshots()', 'planner-snapshots-dialog');
  for (const tab of await page.locator('[data-snap-tab]').all()) { await tab.click(); await inspect('Zakładka snapshotu'); }
  await open('Zmiany do przekazania', 'a.openPlannerInformationQueue()', 'action-dialog');
  await open('Historia dnia', `a.openPlannerDayHistory(${user},a.state.plannerFrom)`, 'action-dialog');
  await open('Zapotrzebowanie', 'a.openPlannerRequirements()', 'planner-requirements-dialog');
  const declared = await page.locator('dialog').evaluateAll(elements => elements.map(element => element.id));
  const visited = new Set(results.flatMap(result => result.boxes.map(box => box.id)));
  expect(declared.filter(id => id !== 'config-full-dialog' && !visited.has(id))).toEqual([]);
  await testInfo.attach('okna-responsywnosc', { body: JSON.stringify(results, null, 2), contentType: 'application/json' });
  const failures = results.flatMap(({label, boxes}) => boxes.filter(box=>box.overflow>2 || box.fieldsOverflow>2 || box.spare>35 || box.outside).map(box=>({label,...box})));
  expect(failures).toEqual([]);
});
