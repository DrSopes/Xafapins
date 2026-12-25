const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function setup() {
  const events = {}, entries = new Map();
  let calls = 0, now = 1000000, fail = false, xml = false, throwNet = false;
  const cache = {
    match: async r => entries.get(r.url)?.clone(),
    put: async (r, v) => entries.set(r.url, v),
    keys: async () => [...entries.keys()].map(url => ({ url })),
    delete: async r => entries.delete(r.url),
  };
  const context = {
    self: {
      registration: { scope: 'https://example.com/Xafapins/' },
      addEventListener: (name, fn) => { events[name] = fn; },
    },
    URL, Headers, Response, Promise, Map, Number,
    Date: { now: () => now },
    caches: { open: async () => cache, keys: async () => [], delete: async () => {} },
    fetch: async () => {
      calls++;
      if (throwNet) throw new Error('network down');
      return new Response(fail ? 'error' : xml ? '<ServiceException/>' : 'image', {
        status: fail ? 503 : 200,
        headers: { 'content-type': xml ? 'text/xml' : 'image/png' },
      });
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/tile-cache-sw.js'), 'utf8'), context);

  async function request(url = 'https://maps.isric.org/mapserv?REQUEST=GetMap') {
    const waits = [];
    let result;
    events.fetch({ request: { url, method: 'GET' }, respondWith: p => { result = p; }, waitUntil: p => waits.push(p) });
    const response = await result;
    await Promise.all(waits);
    return response;
  }

  return {
    request,
    entries,
    get calls() { return calls; },
    tick(ms = 1000) { now += ms; },
    expire() { now += 8 * 86400000; },
    fail(v = true) { fail = v; },
    xml(v = true) { xml = v; },
    offline(v = true) { throwNet = v; },
  };
}

test('tiles reuse successful images, then refresh after seven days', async () => {
  const s = setup();
  await s.request();
  await s.request();
  assert.equal(s.calls, 1);
  s.expire();
  await s.request();
  assert.equal(s.calls, 2);
});

test('expired tile falls back to stale cache when provider fails or is offline', async () => {
  const s = setup();
  await s.request();
  s.expire();
  s.fail(true);
  const res1 = await s.request();
  assert.equal(res1.status, 200);
  s.fail(false);
  s.offline(true);
  const res2 = await s.request();
  assert.equal(res2.status, 200);
});

test('errors and WMS exception documents are not cached when cache is cold', async () => {
  for (const kind of ['fail', 'xml']) {
    const s = setup();
    s[kind](true);
    await s.request();
    await s.request();
    assert.equal(s.calls, 2);
    assert.equal(s.entries.size, 0);
  }
});

test('ICGC landcover tiles are cached while forecasts and non-map requests are bypassed', async () => {
  const s = setup();
  await s.request('https://geoserveis.icgc.cat/servei/catalunya/cobertes-sol/wms?REQUEST=GetMap&BBOX=1');
  await s.request('https://geoserveis.icgc.cat/servei/catalunya/cobertes-sol/wms?REQUEST=GetMap&BBOX=1');
  assert.equal(s.calls, 1);
  for (const url of [
    'https://example.com/data/spain.json',
    'https://tile.openstreetmap.org/1/1/1.png',
    'https://maps.isric.org/mapserv?REQUEST=GetFeatureInfo',
  ]) {
    assert.equal(await s.request(url), undefined);
  }
  assert.equal(s.calls, 1);
});

test('tile storage stays bounded with LRU eviction', async () => {
  const s = setup();
  const hot = 'https://maps.isric.org/mapserv?REQUEST=GetMap&BBOX=0';
  await s.request(hot);
  for (let i = 1; i < 128; i++) {
    s.tick(10);
    await s.request('https://maps.isric.org/mapserv?REQUEST=GetMap&BBOX=' + i);
  }
  // Touch the oldest entry so it becomes most recently used before overflow.
  s.tick(100);
  await s.request(hot);
  for (let i = 128; i < 135; i++) {
    s.tick(10);
    await s.request('https://maps.isric.org/mapserv?REQUEST=GetMap&BBOX=' + i);
  }
  assert.equal(s.entries.size, 128);
  assert.ok(s.entries.has(hot), 'LRU should preserve recently accessed tiles');
  assert.ok(!s.entries.has('https://maps.isric.org/mapserv?REQUEST=GetMap&BBOX=1'));
});
