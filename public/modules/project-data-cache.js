export function cachedProjectRequest(cache, key, load, maxAge = Infinity) {
  const cached = cache.entries.get(key);
  if (cached?.promise) return cached.promise;
  if (cached && Date.now() - cached.loadedAt <= maxAge) return Promise.resolve(cached.value);
  const version = cache.versions.get(key) || 0;
  const request = load().then(value => {
    if ((cache.versions.get(key) || 0) === version) cache.entries.set(key, { value, loadedAt: Date.now() });
    return value;
  }).catch(error => {
    if (cache.entries.get(key)?.promise === request) cache.entries.delete(key);
    throw error;
  });
  cache.entries.set(key, { promise: request, loadedAt: 0 });
  return request;
}
