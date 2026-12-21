import {test,expect} from '@playwright/test';

async function fixtures(page,suffix){
 const login=await page.request.post('/api/login',{data:{username:'ui-admin',password:'ui-test-password'}});expect(login.ok()).toBeTruthy();
 const me=await login.json(),project=me.projects[0];
 await page.request.post('/api/select-project',{data:{project_id:project.id}});
 const post=async(path,data)=>{const response=await page.request.post(path,{data});expect(response.ok(),await response.text()).toBeTruthy();return response.json();};
 const controllers=await (await page.request.get('/api/controllers')).json(),plc=controllers[0];
 const board=await post('/api/status-boards',{name:`Link board ${suffix}`});
 const group=await post('/api/status-groups',{name:`Links ${suffix}`,board_id:board.id});
 const task=await post('/api/tasks',{controller:plc.code,title:`Task link ${suffix}`});
 const records={
  task,
  status:await post('/api/status',{controller:plc.code,board_id:board.id,status_group_id:group.id,function_detail:`Status link ${suffix}`}),
  point:await post('/api/open-points',{controller:plc.code,title:`Point link ${suffix}`}),
  goal:await post('/api/goals',{controller:plc.code,title:`Goal link ${suffix}`}),
  note:await post('/api/daily-notes',{title:`Handover link ${suffix}`,note_date:'2026-01-01',shift:'Dzień',content:'Old handover outside the default list range'}),
  meeting:await post('/api/project-meetings',{title:`Meeting link ${suffix}`,items:[{entity_type:'task',entity_id:task.id}]})
 };
 const links={};for(const[type,row]of Object.entries(records))links[type]=await(await page.request.get(`/api/record-links/${type}/${row.id}`)).json();
 return {records,links,project,me,board};
}

test('trwałe linki otwierają sześć rodzajów rekordów, przełączają projekt i kopiują pełny adres',async({page},info)=>{
 const setup=await fixtures(page,`${info.project.name}-${Date.now()}`);
 await page.addInitScript(()=>{Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copiedRecordLink=text;}},configurable:true});});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 for(const type of ['status','task','point','goal','note','meeting']){
  const other=setup.me.projects.find(project=>project.id!==setup.project.id);
  if(other)await page.request.post('/api/select-project',{data:{project_id:other.id}});
  await page.goto(setup.links[type].path);
  const dialog=page.locator(type==='note'?'#status-transfer-dialog':type==='meeting'?'#insight-dialog':'#modal');
  await expect(dialog).toBeVisible();await expect(page.locator('#project-dialog')).not.toBeVisible();
  const copy=dialog.locator(`[data-record-link="${type}"]`);await expect(copy).toBeVisible();
  await copy.click();
  await expect.poll(()=>page.evaluate(()=>window.copiedRecordLink)).toBe(`${new URL(page.url()).origin}${setup.links[type].path}`);
  if(type==='status')await expect(page.locator(`[data-status-board="${setup.board.id}"]`)).toHaveClass(/active/);
  if(type==='note')await expect(page.locator('#status-transfer-title')).toHaveValue(setup.records.note.title);
  else if(type==='meeting')await expect(page.locator('#meeting-title')).toHaveValue(setup.records.meeting.title);
  else if(type!=='status')await expect(page.locator('#fields [name="title"]')).toHaveValue(setup.records[type].title);
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBeTruthy();
 }
 expect(errors).toEqual([]);
});

test('link zachowuje cel po logowaniu, a nieistniejący rekord pokazuje czytelny błąd',async({page,context},info)=>{
 const setup=await fixtures(page,`Login-${info.project.name}-${Date.now()}`);
 await context.clearCookies();await page.goto(setup.links.task.path);
 await expect(page.locator('#login')).toBeVisible();
 await page.locator('[name="username"]').fill('ui-admin');await page.locator('[name="password"]').fill('ui-test-password');await page.locator('#login-submit').click();
 await expect(page.locator('#modal')).toBeVisible();await expect(page.locator('#fields [name="title"]')).toHaveValue(setup.records.task.title);
 await page.reload();await expect(page.locator('#modal')).toBeVisible();await expect(page.locator('#fields [name="title"]')).toHaveValue(setup.records.task.title);
 const denied=await page.goto(`/id=${'0'.repeat(32)}`);expect(denied.status()).toBe(404);await expect(page.locator('#record-unavailable')).toContainText('nie masz uprawnień');
 await expect(page.locator('#modal')).not.toBeVisible();
});

test('link nie otwiera aplikacji ani rekordu z obcego projektu i przestaje działać po odebraniu dostępu',async({page,playwright},info)=>{
 const suffix=`Access-${info.project.name}-${Date.now()}`,setup=await fixtures(page,suffix);
 const workerResponse=await page.request.post('/api/users',{data:{username:`link-${suffix}`,display_name:'Link access user',password:'worker-password',project_role:'user'}});expect(workerResponse.ok()).toBeTruthy();const worker=await workerResponse.json();
 const other=setup.me.projects.find(project=>project.id!==setup.project.id);expect(other).toBeTruthy();
 await page.request.post('/api/select-project',{data:{project_id:other.id}});
 const controllers=await(await page.request.get('/api/controllers')).json();
 const foreignResponse=await page.request.post('/api/tasks',{data:{controller:controllers[0].code,title:`Foreign secret ${suffix}`}});expect(foreignResponse.ok()).toBeTruthy();const foreign=await foreignResponse.json();
 const foreignLink=await(await page.request.get(`/api/record-links/task/${foreign.id}`)).json();
 const login=await page.request.post('/api/login',{data:{username:`link-${suffix}`,password:'worker-password'}});expect(login.ok()).toBeTruthy();
 const denied=await page.goto(foreignLink.path);expect(denied.status()).toBe(404);
 await expect(page.locator('#record-unavailable')).toBeVisible();await expect(page.locator('#content')).toHaveCount(0);await expect(page.locator('body')).not.toContainText('Foreign secret');
 await page.goto(setup.links.task.path);await expect(page.locator('#modal')).toBeVisible();await expect(page.locator('#fields [name="title"]')).toHaveValue(setup.records.task.title);
 const admin=await playwright.request.newContext({baseURL:new URL(page.url()).origin});
 try{
  await admin.post('/api/login',{data:{username:'ui-admin',password:'ui-test-password'}});
  await admin.post('/api/select-project',{data:{project_id:setup.project.id}});
  const revoke=await admin.patch(`/api/users/${worker.id}`,{data:{project_active:0}});expect(revoke.ok()).toBeTruthy();
  const revoked=await page.goto(setup.links.task.path);expect(revoked.status()).toBe(404);
  await expect(page.locator('#record-unavailable')).toBeVisible();await expect(page.locator('#modal')).toHaveCount(0);await expect(page.locator('#content')).toHaveCount(0);
 }finally{await admin.dispose();}
});
