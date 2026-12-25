/* Cache successful environmental WMS images with LRU eviction and stale-if-error fallback. */
'use strict';

const CACHE = 'xafapins-environment-v2-' + encodeURIComponent(self.registration.scope);
const MAX_TILES = 128;
const MAX_AGE = 7 * 24 * 3600 * 1000;
let writes = Promise.resolve();
const lastUsed = new Map();

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter(name => name.startsWith('xafapins-environment-') && name !== CACHE)
        .map(name => caches.delete(name))
    );
  } catch (_) {}
  await self.clients.claim();
})()));

function isMap(request) {
  const u = new URL(request.url);
  return request.method === 'GET' &&
    ((u.origin === 'https://iepnb.gob.es' && u.pathname === '/geoserver/foto_fija_mfe/wms') ||
     (u.origin === 'https://maps.isric.org' && u.pathname === '/mapserv') ||
     (u.origin === 'https://geoserveis.icgc.cat' && u.pathname.startsWith('/servei/catalunya/'))) &&
    u.searchParams.get('REQUEST') === 'GetMap';
}

function touch(url) {
  lastUsed.delete(url);
  lastUsed.set(url, Date.now());
}

async function prune(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_TILES) return;
  const ranked = await Promise.all(keys.map(async key => {
    const used = lastUsed.get(key.url);
    if (used !== undefined) return { key, score: used };
    const cached = await cache.match(key);
    const stamped = cached ? Number(cached.headers.get('x-xafapins-cached')) || 0 : 0;
    return { key, score: stamped };
  }));
  ranked.sort((a, b) => a.score - b.score);
  const excess = ranked.length - MAX_TILES;
  for (let i = 0; i < excess; i++) {
    lastUsed.delete(ranked[i].key.url);
    await cache.delete(ranked[i].key);
  }
}

async function tile(request, event) {
  let cache;
  let stale = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(request);
    if (hit) {
      const age = Date.now() - Number(hit.headers.get('x-xafapins-cached'));
      if (age < MAX_AGE) {
        touch(request.url);
        return hit;
      }
      stale = hit;
    }
  } catch (_) {
    /* Private browsing or storage limits must not block the map. */
  }

  let response;
  try {
    response = await fetch(request);
  } catch (error) {
    if (stale) {
      touch(request.url);
      return stale;
    }
    throw error;
  }

  const isImage = response.ok && (response.headers.get('content-type') || '').startsWith('image/');
  if (!isImage) {
    if (stale) {
      touch(request.url);
      return stale;
    }
    return response;
  }

  if (cache) {
    const copy = response.clone();
    writes = writes.catch(() => {}).then(async () => {
      const headers = new Headers(copy.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      headers.set('x-xafapins-cached', String(Date.now()));
      await cache.put(request, new Response(await copy.blob(), { status: 200, headers }));
      touch(request.url);
      await prune(cache);
    });
    event.waitUntil(writes.catch(() => {}));
  }
  return response;
}

self.addEventListener('fetch', event => {
  if (isMap(event.request)) event.respondWith(tile(event.request, event));
});
