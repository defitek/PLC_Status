import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function startApplication(t) {
  const directory = mkdtempSync(join(tmpdir(), 'plc-hub-server-'));
  let baseUrl;
  // Let the OS reserve a free port, then report it over IPC. Random fixed ports
  // can collide with another test or an outgoing connection under a full run.
  const runner = "const {server,startServer}=await import('./server.js');server.once('listening',()=>process.send({port:server.address().port}));await startServer();";
  const child = spawn(process.execPath, ['--input-type=module', '-e', runner], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: '0', DB_PATH: join(directory, 'test.db'), APP_USER: 'security-admin', APP_PASSWORD: 'security-test-password', MFA_ENCRYPTION_KEY: '11'.repeat(32), SEED_DEMO_DATA: 'false', NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  child.on('message', message => { if (Number.isInteger(message?.port)) baseUrl = `http://127.0.0.1:${message.port}`; });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    for (let attempt = 0; child.exitCode === null && attempt < 20; attempt += 1) await delay(25);
    if (child.exitCode === null) child.kill('SIGKILL');
    rmSync(directory, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Serwer zakończył pracę podczas startu:\n${output}`);
    try {
      const response = baseUrl && await fetch(`${baseUrl}/api/health`);
      if (response?.ok) return { baseUrl, child };
    } catch {}
    await delay(25);
  }
  throw new Error(`Serwer nie uruchomił się w oczekiwanym czasie:\n${output}`);
}

async function request(baseUrl, path, { cookie = '', method = 'GET', body, headers = {} } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function login(baseUrl, username, password, headers = {}) {
  const response = await request(baseUrl, '/api/login', { method: 'POST', body: { username, password }, headers });
  const cookie = String(response.headers.get('set-cookie') || '').split(';')[0];
  return { response, cookie, data: await response.json() };
}

async function selectProject(baseUrl, cookie, projectId) {
  const response = await request(baseUrl, '/api/select-project', { cookie, method: 'POST', body: { project_id: projectId } });
  assert.equal(response.status, 200);
  return response.json();
}

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const character of secret) bits += alphabet.indexOf(character).toString(2).padStart(5, '0');
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(parseInt(bits.slice(index, index + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest.at(-1) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('API keeps draft announcements and meeting revisions private across search, history and timelines', async t => {
  const { baseUrl } = await startApplication(t);
  const admin = await login(baseUrl, 'security-admin', 'security-test-password');
  const projectId = admin.data.projects[0].id;
  await selectProject(baseUrl, admin.cookie, projectId);
  const create = async (path, body, method = 'POST') => {
    const response = await request(baseUrl, path, { cookie: admin.cookie, method, body });
    assert.ok(response.ok, `${path}: ${await response.clone().text()}`);
    return response.json();
  };
  await create('/api/users', { username: 'draft-worker', display_name: 'Draft Worker', password: 'worker-password', project_role: 'user' });
  const controller = await create('/api/controllers', { leaf_code: 'PRIVATE' });
  const task = await create('/api/tasks', { controller: controller.code, title: 'Public API task' });
  const meeting = await create('/api/project-meetings', { title: 'Private draft plan', items: [{ entity_type: 'task', entity_id: task.id, decision: 'Private draft agenda' }] });
  const announcement = await create('/api/announcements', { title: 'Private draft information', content: 'Private draft content', decision_status: 'draft', links: [{ entity_type: 'task', entity_id: task.id }] });
  const worker = await login(baseUrl, 'draft-worker', 'worker-password');
  await selectProject(baseUrl, worker.cookie, projectId);
  for (const path of ['/api/announcements', '/api/search?q=Private', `/api/timeline/task/${task.id}`, `/api/audit?type=task&id=${task.id}`, '/api/history', '/api/notifications']) {
    const response = await request(baseUrl, path, { cookie: worker.cookie });
    assert.equal(response.status, 200);
    assert.equal((await response.text()).includes('Private draft'), false, path);
  }
  const conversion = await request(baseUrl, `/api/announcements/${announcement.id}/create-work`, { cookie: worker.cookie, method: 'POST', body: { entity_type: 'task' } });
  assert.equal(conversion.status, 404);
  assert.match((await conversion.json()).error, /wiadomości/);
  await create(`/api/project-meetings/${meeting.id}/publish`, {});
  await create(`/api/project-meetings/${meeting.id}`, { ...meeting, title: 'Secret revised plan' }, 'PATCH');
  const search = await request(baseUrl, '/api/search?q=Secret', { cookie: worker.cookie });
  assert.equal((await search.text()).includes('Secret revised'), false);
  const timeline = await request(baseUrl, `/api/timeline/task/${task.id}`, { cookie: worker.cookie });
  assert.equal((await timeline.json()).find(item => item.event_type === 'meeting').title, meeting.title);
});

test('API protects manager data, project directory and account sessions', async t => {
  const { baseUrl } = await startApplication(t);
  const loginLogo = await request(baseUrl, '/assets/commissioning-hub-login.png');
  assert.equal(loginLogo.status, 200);
  assert.equal(loginLogo.headers.get('content-type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await loginLogo.arrayBuffer()).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const health = await request(baseUrl, '/api/health');
  assert.equal((await health.clone().json()).version, '1.0.0');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.match(health.headers.get('permissions-policy'), /camera=\(\)/);

  const adminLogin = await login(baseUrl, 'security-admin', 'security-test-password');
  assert.equal(adminLogin.response.status, 200);
  const projectId = adminLogin.data.projects[0].id;
  await selectProject(baseUrl, adminLogin.cookie, projectId);

  const createUser = async input => {
    const response = await request(baseUrl, '/api/users', { cookie: adminLogin.cookie, method: 'POST', body: input });
    assert.equal(response.status, 201);
    return response.json();
  };
  const worker = await createUser({ username: 'security-worker', display_name: 'Security Worker', password: 'worker-password', project_role: 'user' });
  const manager = await createUser({ username: 'security-manager', display_name: 'Security Manager', password: 'manager-password', project_role: 'moderator' });
  const hidden = await createUser({ username: 'security-hidden', display_name: 'Hidden Account', password: 'hidden-password', project_role: 'user' });
  const batchMembership = await request(baseUrl, '/api/project-users', { cookie: adminLogin.cookie, method: 'PUT', body: { changes: [{ user_id: worker.id, project_active: 1, project_role: 'user', planner_enabled: 1, assignable: 0, can_manage_external_dependencies: 0 }] } });
  assert.equal(batchMembership.status, 200);
  assert.equal((await batchMembership.json()).updated, 1);
  const deactivate = await request(baseUrl, `/api/users/${hidden.id}`, { cookie: adminLogin.cookie, method: 'PATCH', body: { project_active: 0 } });
  assert.equal(deactivate.status, 200);

  const secondProjectResponse = await request(baseUrl, '/api/projects', { cookie: adminLogin.cookie, method: 'POST', body: { code: 'SEC2', name: 'Security second project' } });
  assert.equal(secondProjectResponse.status, 201);
  const secondProject = await secondProjectResponse.json();
  await selectProject(baseUrl, adminLogin.cookie, secondProject.id);
  for (const userId of [worker.id, manager.id, hidden.id]) {
    const activate = await request(baseUrl, `/api/users/${userId}`, { cookie: adminLogin.cookie, method: 'PATCH', body: { project_active: 1, planner_enabled: 1 } });
    assert.equal(activate.status, 200);
  }
  const areaResponse = await request(baseUrl, '/api/controller-groups', { cookie: adminLogin.cookie, method: 'POST', body: { name: 'SECURITY-AREA' } });
  assert.equal(areaResponse.status, 201);
  const area = await areaResponse.json();
  const planDate = new Date().toISOString().slice(0, 10);
  for (const userId of [worker.id, manager.id]) {
    const savePlan = await request(baseUrl, '/api/planner/day', { cookie: adminLogin.cookie, method: 'PUT', body: { user_id: userId, plan_date: planDate, entries: [{ activity_type: 'work', controller_group_id: area.id, work_mode: 'online', shift: 'Dzień' }] } });
    assert.equal(savePlan.status, 200);
  }
  const hiddenAbsence = await request(baseUrl, '/api/planner/day', { cookie: adminLogin.cookie, method: 'PUT', body: { user_id: hidden.id, plan_date: planDate, absence_type: 'vacation', absence_note: 'Poufna nieobecność innego projektu' } });
  assert.equal(hiddenAbsence.status, 200);
  await selectProject(baseUrl, adminLogin.cookie, projectId);

  const workerLogin = await login(baseUrl, 'security-worker', 'worker-password');
  assert.equal(workerLogin.response.status, 200);
  await selectProject(baseUrl, workerLogin.cookie, projectId);
  const workerUsersResponse = await request(baseUrl, '/api/users', { cookie: workerLogin.cookie });
  assert.equal(workerUsersResponse.status, 200);
  const workerUsers = await workerUsersResponse.json();
  assert.equal(workerUsers.some(user => user.id === hidden.id), false);
  assert.ok(workerUsers.some(user => user.id === manager.id));
  assert.ok(workerUsers.every(user => !Object.hasOwn(user, 'username') && !Object.hasOwn(user, 'system_role')));
  assert.ok(workerUsers.every(user => !Object.hasOwn(user, 'project_role') && !Object.hasOwn(user, 'planner_enabled') && !Object.hasOwn(user, 'area_ids')));
  assert.equal((await request(baseUrl, '/api/project-users', { cookie: workerLogin.cookie, method: 'PUT', body: { changes: [] } })).status, 403);
  for (const path of ['/api/planner/paste', '/api/planner/raw-plans/1/paste']) assert.equal((await request(baseUrl, path, { cookie: workerLogin.cookie, method: 'POST', body: { items: [] } })).status, 403);
  const workerPlanner = await (await request(baseUrl, `/api/planner?from=${planDate}&to=${planDate}`, { cookie: workerLogin.cookie })).json();
  assert.ok(workerPlanner.users.every(user => !Object.hasOwn(user, 'username')));
  assert.ok(workerPlanner.cross_project_entries.some(entry => entry.user_id === worker.id));
  assert.ok(workerPlanner.cross_project_entries.every(entry => [worker.id, manager.id].includes(entry.user_id)));
  assert.equal(workerPlanner.cross_project_entries.some(entry => entry.user_id === hidden.id), false);
  assert.equal(workerPlanner.absences.some(absence => absence.user_id === hidden.id), false);
  assert.equal((await request(baseUrl, `/api/planner/history?user_id=${worker.id}&plan_date=${planDate}`, { cookie: workerLogin.cookie })).status, 200);
  assert.equal((await request(baseUrl, `/api/planner/history?user_id=${manager.id}&plan_date=${planDate}`, { cookie: workerLogin.cookie })).status, 403);
  for (const privatePath of ['/api/operations', '/api/automation-rules', '/api/backup']) {
    const response = await request(baseUrl, privatePath, { cookie: workerLogin.cookie });
    assert.equal(response.status, 403, privatePath);
  }
  assert.equal((await request(baseUrl, '/api/security/events', { cookie: workerLogin.cookie })).status, 403);
  assert.equal((await request(baseUrl, '/api/planner/work-time-settings', { cookie: workerLogin.cookie,method:'PATCH',body:{settings:{planner_night_bonus_multiplier:2}} })).status,403);

  const managerLogin = await login(baseUrl, 'security-manager', 'manager-password');
  assert.equal(managerLogin.response.status, 200);
  await selectProject(baseUrl, managerLogin.cookie, projectId);
  assert.equal((await request(baseUrl,'/api/planner/work-time-settings',{cookie:managerLogin.cookie,method:'PATCH',body:{settings:{planner_day_start:'06:00',planner_day_end:'17:00',planner_day_break_minutes:30,planner_night_bonus_multiplier:2}}})).status,200);
  assert.equal((await request(baseUrl,'/api/planner/work-time-settings',{cookie:managerLogin.cookie,method:'PATCH',body:{settings:{planner_day_start:'17:00',planner_day_end:'17:00'}}})).status,400);
  assert.equal((await request(baseUrl, '/api/project-users', { cookie: managerLogin.cookie, method: 'PUT', body: { changes: [] } })).status, 403);
  const operationsResponse = await request(baseUrl, '/api/operations?tab=dependencies', { cookie: managerLogin.cookie });
  assert.equal(operationsResponse.status, 200);
  const operations = await operationsResponse.json();
  assert.equal(operations.tab, 'dependencies');
  assert.ok(operations.dependencies);
  assert.equal(Object.hasOwn(operations, 'triage'), false);
  assert.equal(Object.hasOwn(operations, 'meetings'), false);
  for (const removedPath of ['/api/monthly-reviews', '/api/monthly-reviews/1', '/api/commissioning', '/api/commissioning-templates', '/api/test-campaigns', '/api/readiness-gates']) {
    assert.equal((await request(baseUrl, removedPath, { cookie: managerLogin.cookie })).status, 404, removedPath);
  }
  const managerUsers = await (await request(baseUrl, '/api/users', { cookie: managerLogin.cookie })).json();
  assert.equal(managerUsers.some(user => user.id === hidden.id), false);
  assert.ok(managerUsers.every(user => Object.hasOwn(user, 'username')));
  const managerWorkingNorm = await request(baseUrl, '/api/settings/planner_online_hours', { cookie: managerLogin.cookie, method: 'PATCH', body: { value: 9.5 } });
  assert.equal(managerWorkingNorm.status, 200);
  const managerReminderSetting = await request(baseUrl, '/api/settings/default_reminder_days', { cookie: managerLogin.cookie, method: 'PATCH', body: { value: 21 } });
  assert.equal(managerReminderSetting.status, 403);
  const workerStatusGroup = await request(baseUrl, '/api/status-groups', { cookie: workerLogin.cookie, method: 'POST', body: { name: 'Worker cannot configure' } });
  assert.equal(workerStatusGroup.status, 403);
  const managerStatusGroupResponse = await request(baseUrl, '/api/status-groups', { cookie: managerLogin.cookie, method: 'POST', body: { name: 'Manager matrix' } });
  assert.equal(managerStatusGroupResponse.status, 201);
  const managerStatusGroup = await managerStatusGroupResponse.json();
  const managerStatusColumn = await request(baseUrl, `/api/status-groups/${managerStatusGroup.id}/columns`, { cookie: managerLogin.cookie, method: 'POST', body: { name: 'Test result', field_type: 'status', include_in_progress: 1 } });
  assert.equal(managerStatusColumn.status, 201);
  const savedColumn = await managerStatusColumn.json();
  const columnBatch = { expected_columns: [savedColumn], columns: [{ ...savedColumn, description: 'Edycja bezpośrednio w tabeli' }] };
  const columnBatchPath = `/api/status-groups/${managerStatusGroup.id}/columns/batch`;
  assert.equal((await request(baseUrl, columnBatchPath, { cookie: workerLogin.cookie, method: 'PATCH', body: columnBatch })).status, 403);
  assert.equal((await request(baseUrl, columnBatchPath, { cookie: managerLogin.cookie, method: 'PATCH', body: columnBatch })).status, 200);
  assert.equal((await request(baseUrl, '/api/status-state-sets', { cookie: workerLogin.cookie })).status, 200);
  assert.equal((await request(baseUrl, '/api/status-state-sets', { cookie: workerLogin.cookie, method: 'POST', body: { name: 'Forbidden' } })).status, 403);
  const stateSetResponse = await request(baseUrl, '/api/status-state-sets', { cookie: managerLogin.cookie, method: 'POST', body: { name: 'Kontrole managera' } });
  assert.equal(stateSetResponse.status, 201);
  const stateSet = await stateSetResponse.json();
  const stateSetPath = `/api/status-state-sets/${stateSet.id}`;
  assert.equal((await request(baseUrl, stateSetPath, { cookie: workerLogin.cookie, method: 'PATCH', body: { name: 'Forbidden' } })).status, 403);
  assert.equal((await request(baseUrl, stateSetPath, { cookie: managerLogin.cookie, method: 'PATCH', body: { name: 'Kontrole managera', state_ids: [] } })).status, 200);
  assert.equal((await request(baseUrl, stateSetPath, { cookie: managerLogin.cookie, method: 'DELETE' })).status, 403);
  assert.equal((await request(baseUrl, stateSetPath, { cookie: adminLogin.cookie, method: 'DELETE' })).status, 204);
  const defaultsPath = `/api/status-defaults?group_id=${managerStatusGroup.id}`;
  assert.equal((await request(baseUrl, defaultsPath, { cookie: workerLogin.cookie })).status, 403);
  const defaultConfigResponse = await request(baseUrl, defaultsPath, { cookie: managerLogin.cookie });
  assert.equal(defaultConfigResponse.status, 200);
  const defaultConfig = await defaultConfigResponse.json();
  const defaultInput = { ...defaultConfig, rows: [{ key: 'api-check', title: 'API default point', values: {} }], controller_ids: [] };
  for (const action of ['preview', 'apply']) {
    assert.equal((await request(baseUrl, `/api/status-defaults/${action}`, { cookie: workerLogin.cookie, method: 'POST', body: defaultInput })).status, 403);
    assert.equal((await request(baseUrl, `/api/status-defaults/${action}`, { cookie: managerLogin.cookie, method: 'POST', body: defaultInput })).status, 200);
  }
  const exportedDefaults = await request(baseUrl, `/api/status-layout/export?board_id=${managerStatusGroup.board_id}`, { cookie: managerLogin.cookie });
  assert.equal(exportedDefaults.status, 200);
  assert.equal((await exportedDefaults.json()).groups.find(group => group.id === managerStatusGroup.id).default_points.rows.length, 1);
  const layout = { format: 'plc-status-layout', version: 1, groups: [{ name: 'Imported API layout', description: '', columns: [{ name: 'Device Name', column_role: 'basic', field_type: 'text' }], subgroups: [] }] };
  assert.equal((await request(baseUrl, '/api/status-layout/import', { cookie: workerLogin.cookie, method: 'POST', body: layout })).status, 403);
  assert.equal((await request(baseUrl, '/api/status-layout/import', { cookie: managerLogin.cookie, method: 'POST', body: layout })).status, 200);
  assert.equal((await request(baseUrl, '/api/status-boards', { cookie: workerLogin.cookie, method: 'POST', body: { name: 'Forbidden board' } })).status, 403);
  const createdBoardResponse = await request(baseUrl, '/api/status-boards', { cookie: managerLogin.cookie, method: 'POST', body: { name: 'Manager offline board' } });
  assert.equal(createdBoardResponse.status, 201);
  const createdBoard = await createdBoardResponse.json();
  const boardsForWorker = await (await request(baseUrl, '/api/status-boards', { cookie: workerLogin.cookie })).json();
  assert.ok(boardsForWorker.some(board => board.id === createdBoard.id));
  assert.equal((await request(baseUrl, '/api/status-boards/order', { cookie: workerLogin.cookie, method: 'PATCH', body: { ids: boardsForWorker.map(board => board.id) } })).status, 403);
  const reversedBoards = boardsForWorker.map(board => board.id).reverse();
  const reorderedBoards = await request(baseUrl, '/api/status-boards/order', { cookie: managerLogin.cookie, method: 'PATCH', body: { ids: reversedBoards } });
  assert.equal(reorderedBoards.status, 200);
  assert.deepEqual((await reorderedBoards.json()).map(board => board.id), reversedBoards);
  assert.equal((await request(baseUrl, '/api/status-boards/order', { cookie: managerLogin.cookie, method: 'PATCH', body: { ids: boardsForWorker.map(board => board.id) } })).status, 200);
  assert.equal((await request(baseUrl, `/api/status-boards/${createdBoard.id}`, { cookie: workerLogin.cookie, method: 'PATCH', body: { active: 0 } })).status, 403);
  const publicConfig = await (await request(baseUrl, '/api/config', { cookie: workerLogin.cookie })).json();
  assert.ok(publicConfig.status_groups.some(group => group.id === managerStatusGroup.id && group.columns.some(column => column.name === 'Test result')));
  assert.ok(publicConfig.status_groups.some(group => group.name === 'Imported API layout' && group.columns.some(column => column.name === 'Device Name')));
  const managerPlanner = await (await request(baseUrl, `/api/planner?from=${planDate}&to=${planDate}`, { cookie: managerLogin.cookie })).json();
  assert.ok(managerPlanner.cross_project_entries.some(entry => entry.user_id === worker.id));
  assert.ok(managerPlanner.cross_project_entries.some(entry => entry.user_id === manager.id));
  assert.equal(managerPlanner.absences.some(absence => absence.user_id === hidden.id), false);

  const adminUsers = await (await request(baseUrl, '/api/users', { cookie: adminLogin.cookie })).json();
  assert.ok(adminUsers.some(user => user.id === hidden.id));
  assert.ok(adminUsers.every(user => Object.hasOwn(user, 'username') && Object.hasOwn(user, 'system_role')));
  const invalidSetting = await request(baseUrl, '/api/settings/default_reminder_days', { cookie: adminLogin.cookie, method: 'PATCH', body: { value: 'nie-liczba' } });
  assert.equal(invalidSetting.status, 400);
  const unknownSetting = await request(baseUrl, '/api/settings/private_debug_switch', { cookie: adminLogin.cookie, method: 'PATCH', body: { value: 1 } });
  assert.equal(unknownSetting.status, 400);

  const reset = await request(baseUrl, `/api/users/${worker.id}/password`, { cookie: adminLogin.cookie, method: 'PUT', body: { new_password: 'worker-password-new' } });
  assert.equal(reset.status, 200);
  assert.equal((await request(baseUrl, '/api/me', { cookie: workerLogin.cookie })).status, 401);
  const workerRelogin = await login(baseUrl, 'security-worker', 'worker-password-new');
  assert.equal(workerRelogin.response.status, 200);

  const passwordChange = await request(baseUrl, '/api/account/password', { cookie: managerLogin.cookie, method: 'PUT', body: { current_password: 'manager-password', new_password: 'manager-password-new' } });
  assert.equal(passwordChange.status, 200);
  const rotatedCookie = String(passwordChange.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(rotatedCookie && rotatedCookie !== managerLogin.cookie);
  assert.equal((await request(baseUrl, '/api/me', { cookie: managerLogin.cookie })).status, 401);
  assert.equal((await request(baseUrl, '/api/me', { cookie: rotatedCookie })).status, 200);

  const duplicate = await request(baseUrl, '/api/users', { cookie: adminLogin.cookie, method: 'POST', body: { username: 'security-worker', display_name: 'Duplicate', password: 'duplicate-password' } });
  assert.equal(duplicate.status, 409);
  const duplicateError = await duplicate.json();
  assert.equal(duplicateError.error, 'Taki rekord już istnieje');
  assert.doesNotMatch(JSON.stringify(duplicateError), /UNIQUE|users\.username/i);
});

test('MFA protects logins, consumes recovery codes and records security events', async t => {
  const { baseUrl } = await startApplication(t);
  const initial = await login(baseUrl, 'security-admin', 'security-test-password');
  assert.equal(initial.response.status, 200);

  const setupResponse = await request(baseUrl, '/api/account/mfa/setup', {
    cookie: initial.cookie, method: 'POST', body: { current_password: 'security-test-password' }
  });
  assert.equal(setupResponse.status, 200);
  const setup = await setupResponse.json();
  assert.match(setup.secret, /^[A-Z2-7]{32}$/);

  const enableResponse = await request(baseUrl, '/api/account/mfa/enable', {
    cookie: initial.cookie, method: 'POST', body: { code: totp(setup.secret) }
  });
  assert.equal(enableResponse.status, 200);
  const enabled = await enableResponse.json();
  assert.equal(enabled.recovery_codes.length, 10);

  const security = await (await request(baseUrl, '/api/account/security', { cookie: initial.cookie })).json();
  assert.equal(security.mfa_enabled, true);
  assert.equal(security.recovery_codes_remaining, 10);
  await request(baseUrl, '/api/logout', { cookie: initial.cookie, method: 'POST', body: {} });

  const passwordStep = await login(baseUrl, 'security-admin', 'security-test-password');
  assert.equal(passwordStep.response.status, 202);
  assert.equal(passwordStep.cookie, '');
  assert.equal(passwordStep.data.mfa_required, true);
  const mfaResponse = await request(baseUrl, '/api/login/mfa', {
    method: 'POST', body: { challenge_token: passwordStep.data.challenge_token, code: totp(setup.secret) }
  });
  assert.equal(mfaResponse.status, 200);
  const mfaCookie = String(mfaResponse.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(mfaCookie);

  await request(baseUrl, '/api/logout', { cookie: mfaCookie, method: 'POST', body: {} });
  const recoveryPasswordStep = await login(baseUrl, 'security-admin', 'security-test-password');
  const recoveryResponse = await request(baseUrl, '/api/login/mfa', {
    method: 'POST', body: { challenge_token: recoveryPasswordStep.data.challenge_token, code: enabled.recovery_codes[0] }
  });
  assert.equal(recoveryResponse.status, 200);
  const recoveryCookie = String(recoveryResponse.headers.get('set-cookie') || '').split(';')[0];
  const afterRecovery = await (await request(baseUrl, '/api/account/security', { cookie: recoveryCookie })).json();
  assert.equal(afterRecovery.recovery_codes_remaining, 9);

  const eventsResponse = await request(baseUrl, '/api/security/events', { cookie: recoveryCookie });
  assert.equal(eventsResponse.status, 200);
  const events = await eventsResponse.json();
  assert.ok(events.some(event => event.event_type === 'mfa_enabled' && event.outcome === 'success'));
  assert.ok(events.some(event => event.event_type === 'login' && event.details.mfa === true));
});

test('login throttling blocks repeated password guessing', async t => {
  const { baseUrl } = await startApplication(t);
  const headers = { 'X-Forwarded-For': '203.0.113.19' };
  let response;
  for (let attempt = 0; attempt < 8; attempt += 1) ({ response } = await login(baseUrl, 'security-admin', 'wrong-password', headers));
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  const blockedCorrectLogin = await login(baseUrl, 'security-admin', 'security-test-password', headers);
  assert.equal(blockedCorrectLogin.response.status, 429);
});

test('task image API validates, serves and deletes compressed images', async t => {
  const { baseUrl } = await startApplication(t);
  const admin = await login(baseUrl, 'security-admin', 'security-test-password');
  assert.equal(admin.response.status, 200);
  await selectProject(baseUrl, admin.cookie, admin.data.projects[0].id);
  const groupResponse = await request(baseUrl, '/api/controller-groups', { cookie: admin.cookie, method: 'POST', body: { name: 'Obszar zdjęć' } });
  assert.equal(groupResponse.status, 201);
  const group = await groupResponse.json();
  const controllerResponse = await request(baseUrl, '/api/controllers', { cookie: admin.cookie, method: 'POST', body: { group_id: group.id, leaf_code: 'PLC-ZDJ' } });
  assert.equal(controllerResponse.status, 201);
  const controller = await controllerResponse.json();
  const taskResponse = await request(baseUrl, '/api/tasks', { cookie: admin.cookie, method: 'POST', body: { hierarchy_target: `controller:${controller.code}`, title: 'Zdjęcie API' } });
  assert.equal(taskResponse.status, 201);
  const task = await taskResponse.json();
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP')]);
  const upload = await request(baseUrl, `/api/tasks/${task.id}/images`, { cookie: admin.cookie, method: 'POST', body: { filename: 'screen.png', mime_type: 'image/webp', width: 640, height: 360, data_base64: webp.toString('base64') } });
  assert.equal(upload.status, 201);
  const image = await upload.json();
  assert.equal(image.mime_type, 'image/webp');

  const list = await (await request(baseUrl, `/api/tasks/${task.id}/images`, { cookie: admin.cookie })).json();
  assert.equal(list.length, 1);
  const content = await request(baseUrl, image.content_url, { cookie: admin.cookie });
  assert.equal(content.status, 200);
  assert.equal(content.headers.get('content-type'), 'image/webp');
  assert.equal(content.headers.get('content-disposition'), 'inline; filename="screen.webp"');
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), webp);
  assert.equal((await request(baseUrl, image.content_url)).status, 401);

  const remove = await request(baseUrl, `/api/task-images/${image.id}`, { cookie: admin.cookie, method: 'DELETE', body: {} });
  assert.equal(remove.status, 200);
  assert.equal((await (await request(baseUrl, `/api/tasks/${task.id}/images`, { cookie: admin.cookie })).json()).length, 0);
  assert.equal((await request(baseUrl, image.content_url, { cookie: admin.cookie })).status, 404);

  const replacementBytes = Buffer.concat([webp, Buffer.from([1])]);
  const replacementResponse = await request(baseUrl, `/api/tasks/${task.id}/images`, { cookie: admin.cookie, method: 'POST', body: { filename: 'replacement.png', mime_type: 'image/webp', width: 800, height: 600, data_base64: replacementBytes.toString('base64') } });
  assert.equal(replacementResponse.status, 201);
  const replacement = await replacementResponse.json();
  assert.notEqual(replacement.content_url, image.content_url);
  assert.equal((await request(baseUrl, image.content_url, { cookie: admin.cookie })).status, 404, 'stary wersjonowany adres nie może wskazywać nowego zdjęcia');
  const replacementContent = await request(baseUrl, replacement.content_url, { cookie: admin.cookie });
  assert.equal(replacementContent.status, 200);
  assert.deepEqual(Buffer.from(await replacementContent.arrayBuffer()), replacementBytes);
});

test('status execution defaults require manager access; point exceptions respect project access',async t=>{
  const {baseUrl}=await startApplication(t);
  const admin=await login(baseUrl,'security-admin','security-test-password');
  const projectId=admin.data.projects[0].id;await selectProject(baseUrl,admin.cookie,projectId);
  const create=async(path,body)=>{const response=await request(baseUrl,path,{cookie:admin.cookie,method:'POST',body});assert.equal(response.status,201);return response.json();};
  const controller=await create('/api/controllers',{leaf_code:'CONDITION-PLC'});
  const group=await create('/api/status-groups',{name:'Execution defaults'});
  const column=await create(`/api/status-groups/${group.id}/columns`,{name:'Done check',field_type:'status',column_role:'subpoint',include_in_progress:1});
  const point=await create('/api/status',{controller:controller.code,status_group_id:group.id,matrix_values:{[column.id]:'Never checked'}});
  await create('/api/users',{username:'conditions-api-worker',display_name:'Worker',password:'worker-test-password',project_role:'user'});
  const worker=await login(baseUrl,'conditions-api-worker','worker-test-password');await selectProject(baseUrl,worker.cookie,projectId);
  const definition=`/api/status-conditions/group/${group.id}`;
  assert.equal((await request(baseUrl,definition,{cookie:worker.cookie})).status,200);
  assert.equal((await request(baseUrl,definition,{cookie:worker.cookie,method:'PUT',body:{mode:'custom',rules:{}}})).status,403);
  assert.equal((await request(baseUrl,definition,{cookie:admin.cookie,method:'PUT',body:{mode:'custom',rules:{}}})).status,200);
  assert.equal((await request(baseUrl,`/api/status-conditions/point/${point.id}`,{cookie:worker.cookie,method:'PUT',body:{mode:'custom',rules:{}}})).status,200);
  const other=await create('/api/projects',{code:'COND2',name:'Isolated conditions'});
  await selectProject(baseUrl,admin.cookie,other.id);
  assert.equal((await request(baseUrl,definition,{cookie:admin.cookie})).status,404);
});

test('status API enforces same-row completion and reversal rules and retains rejection logs',async t=>{
  const {baseUrl}=await startApplication(t),admin=await login(baseUrl,'security-admin','security-test-password');
  await selectProject(baseUrl,admin.cookie,admin.data.projects[0].id);
  const call=async(path,body,method='POST',status=201)=>{
    const response=await request(baseUrl,path,{cookie:admin.cookie,method,body});assert.equal(response.status,status,await response.clone().text());return response.json();
  };
  const plc=await call('/api/controllers',{leaf_code:'ROW-RULE'}),group=await call('/api/status-groups',{name:'Preparation'});
  const delivered=await call(`/api/status-groups/${group.id}/columns`,{name:'Delivered',field_type:'status'});
  const checked=await call(`/api/status-groups/${group.id}/columns`,{name:'Checked & OK',field_type:'status'});
  await call(`/api/status-conditions/group/${group.id}`,{mode:'custom',rules:{column_dependencies:{'Checked & OK':['Delivered']}}},'PUT',200);
  const a=await call('/api/status',{controller:plc.code,status_group_id:group.id}),b=await call('/api/status',{controller:plc.code,status_group_id:group.id});
  await call(`/api/status/${a.id}/cells/${delivered.id}`,{value:'Done'},'PATCH',200);
  const denied=await call(`/api/status/${b.id}/cells/${checked.id}`,{value:'Done'},'PATCH',400);assert.match(denied.error,/Delivered/);
  await call(`/api/status/${a.id}/cells/${checked.id}`,{value:'Done'},'PATCH',200);
  const reverse=await call(`/api/status/${a.id}/cells/${delivered.id}`,{value:'Ready to test'},'PATCH',400);assert.match(reverse.error,/cofnij.*Checked/);
  const logs=await call('/api/history?type=status_config',undefined,'GET',200);
  assert.ok(logs.some(log=>log.changes.status_conditions_event?.to?.event==='operation_rejected'));
});

test('direct record links require login and authorized project access, including before project selection',async t=>{
 const {baseUrl}=await startApplication(t);
 const admin=await login(baseUrl,'security-admin','security-test-password');
 const projectId=admin.data.projects[0].id;
 await selectProject(baseUrl,admin.cookie,projectId);
 const create=async(path,body)=>{
  const response=await request(baseUrl,path,{cookie:admin.cookie,method:'POST',body});
  assert.ok(response.ok,await response.clone().text());return response.json();
 };
 await create('/api/users',{username:'link-reader',display_name:'Link Reader',password:'worker-password',project_role:'user'});
 const controller=await create('/api/controllers',{leaf_code:'LINK'});
 const task=await create('/api/tasks',{controller:controller.code,title:'Linked task'});
 const response=await request(baseUrl,`/api/record-links/task/${task.id}`,{cookie:admin.cookie});
 assert.equal(response.status,200);const link=await response.json();
 const guest=await request(baseUrl,`/api/record-links/${link.public_id}`);assert.equal(guest.status,401);
 const loginPage=await request(baseUrl,link.path);assert.equal(loginPage.status,200);assert.match(await loginPage.text(),/id="login"/);
 const worker=await login(baseUrl,'link-reader','worker-password');
 const beforeSelection=await request(baseUrl,`/api/record-links/${link.public_id}`,{cookie:worker.cookie});
 assert.equal(beforeSelection.status,200);assert.equal((await beforeSelection.json()).record.title,'Linked task');
 await selectProject(baseUrl,worker.cookie,projectId);
 const copyLink=await request(baseUrl,`/api/record-links/task/${task.id}`,{cookie:worker.cookie});assert.equal(copyLink.status,200);
 const signedInPage=await request(baseUrl,link.path,{cookie:worker.cookie});assert.equal(signedInPage.status,200);assert.match(await signedInPage.text(),/id="content"/);
 const foreign=await create('/api/projects',{code:'LINK2',name:'Foreign project',active:1});
 await selectProject(baseUrl,admin.cookie,foreign.id);
 const otherController=await create('/api/controllers',{leaf_code:'FOREIGN'});
 const otherTask=await create('/api/tasks',{controller:otherController.code,title:'Private linked task'});
 const otherLink=await (await request(baseUrl,`/api/record-links/task/${otherTask.id}`,{cookie:admin.cookie})).json();
 const denied=await request(baseUrl,`/api/record-links/${otherLink.public_id}`,{cookie:worker.cookie});assert.equal(denied.status,404);assert.ok(!(await denied.text()).includes('Private linked task'));
 for(const path of [otherLink.path,`/?id=${otherLink.public_id}`]){const html=await request(baseUrl,path,{cookie:worker.cookie});assert.equal(html.status,404);const text=await html.text();assert.match(text,/id="record-unavailable"/);assert.doesNotMatch(text,/Private linked task|id="content"/);}
 const unknown=await request(baseUrl,`/api/record-links/${'0'.repeat(32)}`,{cookie:worker.cookie});assert.equal(unknown.status,404);
 const remove=await request(baseUrl,`/api/tasks/${task.id}`,{cookie:admin.cookie,method:'DELETE'});assert.equal(remove.status,404); // selected project cannot delete another project's record
 await selectProject(baseUrl,admin.cookie,projectId);
 assert.equal((await request(baseUrl,`/api/tasks/${task.id}`,{cookie:admin.cookie,method:'DELETE'})).status,204);
 assert.equal((await request(baseUrl,`/api/record-links/${link.public_id}`,{cookie:worker.cookie})).status,404);
});

test('all record link routes deny missing sessions, stale permissions and foreign records, including the HTML entry point',async t=>{
 const {baseUrl}=await startApplication(t),admin=await login(baseUrl,'security-admin','security-test-password');
 const projectId=admin.data.projects[0].id;await selectProject(baseUrl,admin.cookie,projectId);
 const write=async(path,body,method='POST')=>{
  const response=await request(baseUrl,path,{cookie:admin.cookie,method,body});assert.ok(response.ok,await response.clone().text());return response.json();
 };
 const workerRow=await write('/api/users',{username:'secure-link-worker',display_name:'Secure link worker',password:'worker-password',project_role:'moderator'});
 const plc=await write('/api/controllers',{leaf_code:'SECURELINK'}),group=await write('/api/status-groups',{name:'Secure link group'});
 const secretTask=await write('/api/tasks',{controller:plc.code,title:'Secret work record'});
 const records={
  task:secretTask,
  status:await write('/api/status',{controller:plc.code,status_group_id:group.id,function_detail:'Secret status record'}),
  point:await write('/api/open-points',{controller:plc.code,title:'Secret open point'}),
  goal:await write('/api/goals',{controller:plc.code,title:'Secret milestone'}),
  note:await write('/api/daily-notes',{title:'Secret handover',note_date:'2026-12-08',shift:'Dzień',content:'Secret handover content'}),
  meeting:await write('/api/project-meetings',{title:'Secret draft briefing',summary:'Secret draft agenda',items:[{entity_type:'task',entity_id:secretTask.id}]})
 };
 const links={};
 for(const[type,row]of Object.entries(records)){
  links[type]=await(await request(baseUrl,`/api/record-links/${type}/${row.id}`,{cookie:admin.cookie})).json();
  for(const cookie of ['', 'plc_session=invalid-session']){
   for(const path of [`/api/record-links/${links[type].public_id}`,`/api/record-links/${type}/${row.id}`]){
    const response=await request(baseUrl,path,{cookie});assert.equal(response.status,401);assert.match(response.headers.get('cache-control'),/no-store/);assert.doesNotMatch(await response.text(),/Secret/);
   }
   const html=await request(baseUrl,links[type].path,{cookie});assert.match(await html.text(),/id="login"/);
  }
 }
 const worker=await login(baseUrl,'secure-link-worker','worker-password');await selectProject(baseUrl,worker.cookie,projectId);
 const before=(await request(baseUrl,`/api/record-links/${links.meeting.public_id}`,{cookie:worker.cookie}));assert.equal(before.status,200);
 await write(`/api/users/${workerRow.id}`,{project_role:'user'},'PATCH');
 const draft=await request(baseUrl,`/api/record-links/${links.meeting.public_id}`,{cookie:worker.cookie});assert.equal(draft.status,404);assert.doesNotMatch(await draft.text(),/Secret/);
 const draftPage=await request(baseUrl,links.meeting.path,{cookie:worker.cookie});assert.equal(draftPage.status,404);assert.match(await draftPage.text(),/id="record-unavailable"/);
 const forbiddenWrite=await request(baseUrl,`/api/project-meetings/${records.meeting.id}`,{cookie:worker.cookie,method:'PATCH',body:{title:'Forbidden edit'}});assert.equal(forbiddenWrite.status,403);
 await write(`/api/project-meetings/${records.meeting.id}/publish`,{});
 await write(`/api/project-meetings/${records.meeting.id}`,{...records.meeting,title:'Secret unpublished revision',summary:'Secret unpublished agenda'},'PATCH');
 const published=await request(baseUrl,`/api/record-links/${links.meeting.public_id}`,{cookie:worker.cookie});assert.equal(published.status,200);assert.doesNotMatch(await published.text(),/Secret unpublished/);
 await write(`/api/users/${workerRow.id}`,{project_active:0},'PATCH');
 for(const[type,row]of Object.entries(records)){
  const denied=await request(baseUrl,`/api/record-links/${links[type].public_id}`,{cookie:worker.cookie});assert.equal(denied.status,404);assert.doesNotMatch(await denied.text(),/Secret/);
  const copy=await request(baseUrl,`/api/record-links/${type}/${row.id}`,{cookie:worker.cookie});assert.equal(copy.status,409);assert.doesNotMatch(await copy.text(),/Secret/);
  for(const path of [links[type].path,`/?id=${links[type].public_id}`,`/index.html?id=${links[type].public_id}`]){
   const html=await request(baseUrl,path,{cookie:worker.cookie});assert.equal(html.status,404);assert.match(html.headers.get('cache-control'),/no-store/);
   const text=await html.text();assert.match(text,/id="record-unavailable"/);assert.doesNotMatch(text,/id="content"|Secret/);
  }
 }
 await write(`/api/users/${workerRow.id}`,{project_active:1},'PATCH');
 assert.equal((await request(baseUrl,`/api/record-links/${links.task.public_id}`,{cookie:worker.cookie})).status,200);
 await write(`/api/users/${workerRow.id}`,{active:0},'PATCH');
 assert.equal((await request(baseUrl,`/api/record-links/${links.task.public_id}`,{cookie:worker.cookie})).status,401);
 const disabled=await request(baseUrl,links.task.path,{cookie:worker.cookie});assert.match(await disabled.text(),/id="login"/);
});
