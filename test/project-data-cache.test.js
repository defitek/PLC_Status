import test from 'node:test';
import assert from 'node:assert/strict';
import { cachedProjectRequest } from '../public/modules/project-data-cache.js';

const cache = projectId => ({ projectId, entries: new Map(), versions: new Map() });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; }); return { promise, resolve, reject }; };

test('a late response from the previous project cannot replace the current project configuration', async () => {
  const first = cache(1), second = cache(2), old = deferred();
  const pending = cachedProjectRequest(first, 'config', () => old.promise);
  await cachedProjectRequest(second, 'config', async () => ({ project: 2 }));
  old.resolve({ project: 1 }); await pending;
  assert.deepEqual(await cachedProjectRequest(second, 'config', () => { throw new Error('Already cached'); }), { project: 2 });
});

test('invalidating pending data prevents a stale response from being cached', async () => {
  const state = cache(1), old = deferred();
  const pending = cachedProjectRequest(state, 'users', () => old.promise);
  state.entries.delete('users'); state.versions.set('users', 1);
  await cachedProjectRequest(state, 'users', async () => ['Updated role']);
  old.resolve(['Old role']); await pending;
  assert.deepEqual(state.entries.get('users').value, ['Updated role']);
});

test('parallel reads share a request and expired entries are refreshed', async () => {
  const state = cache(1), pending = deferred(); let calls = 0;
  const load = () => { calls++; return pending.promise; };
  const first = cachedProjectRequest(state, 'config', load), second = cachedProjectRequest(state, 'config', load);
  assert.equal(first, second); assert.equal(calls, 1);
  pending.resolve('Config'); await first;
  state.entries.get('config').loadedAt = 0;
  assert.equal(await cachedProjectRequest(state, 'config', async () => 'Refreshed', 15000), 'Refreshed');
});

test('an old failed request cannot remove a newer successful value', async () => {
  const state = cache(1), old = deferred();
  const pending = cachedProjectRequest(state, 'config', () => old.promise);
  state.entries.delete('config'); state.versions.set('config', 1);
  await cachedProjectRequest(state, 'config', async () => 'New value');
  old.reject(new Error('Old failure')); await assert.rejects(pending, /Old failure/);
  assert.equal(state.entries.get('config').value, 'New value');
});
