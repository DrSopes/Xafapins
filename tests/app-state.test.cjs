// Offline controller tests with stubbed map/DOM adapters. No browser or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../web/environment-layers.js');
const GR = require('../web/grid-renderer.js');
const VisualGrid = require('../web/visual-grid.js');

async function setup() {
  const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
  const nodes = {};
  function element(tag = 'div') {
    const el = {
      tag,
      value: '',
      checked: false,
      textContent: '',
      children: [],
      disabled: false,
      style: {},
      events: {},
      classList: {
        set: new Set(),
        toggle(name, force) {
          const on = force !== undefined ? force : !this.set.has(name);
          if (on) this.set.add(name); else this.set.delete(name);
          return on;
        },
        add(name) { this.set.add(name); },
        remove(name) { this.set.delete(name); },
      },
      append(child) {
        this.children.push(child);
        if (this.tag === 'select' && !this.value) this.value = child.value;
      },
      replaceChildren() {
        this.children = [];
        if (this.tag === 'select') this.value = '';
      },
      addEventListener(name, fn) { this.events[name] = fn; },
      setAttribute() {},
      click() { if (typeof this.onclick === 'function') this.onclick(); },
      getContext() {
        return {
          createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData() {},
        };
      },
      toDataURL() { return 'data:image/png;base64,TEST'; },
    };
    return el;
  }
  for (const match of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) {
    nodes[match[2]] = element(match[1]);
  }
  Object.assign(nodes.opacity, { value: '65' });
  Object.assign(nodes['env-opacity'], { value: '75' });
  Object.assign(nodes.basemap, { value: 'osm' });
  for (const id of ['forest', 'soil', 'landcover']) nodes[id].value = 'off';

  let map;
  class MapStub {
    constructor(options) {
      map = this;
      this.events = {};
      this.sources = {};
      this.layers = {};
      this.states = {};
      for (const [id, data] of Object.entries(options.style.sources)) this.addSource(id, data);
      for (const layer of options.style.layers) this.addLayer(layer);
    }
    on(event, fn) { this.events[event] = fn; }
    addControl() {}
    fitBounds() {}
    flyTo() {}
    jumpTo() {}
    getBounds() { return { getWest: () => 1.99, getSouth: () => 41.99, getEast: () => 2.02, getNorth: () => 42.02 }; }
    getCenter() { return { lat: 42, lng: 2 }; }
    getZoom() { return 13; }
    addSource(id, data) {
      this.sources[id] = {
        ...data,
        tileUpdates: 0,
        imageUpdates: 0,
        setTiles(tiles) { this.tiles = tiles; this.tileUpdates++; },
        setData(value) { this.data = value; },
        updateImage(opts) { this.url = opts.url; this.coordinates = opts.coordinates; this.imageUpdates++; },
      };
    }
    getSource(id) { return this.sources[id]; }
    addLayer(layer) { this.layers[layer.id] = layer; }
    getLayer(id) { return this.layers[id]; }
    moveLayer() {}
    removeFeatureState() {}
    setPaintProperty(id, key, value) { assert.ok(this.layers[id], id); (this.layers[id].paint ??= {})[key] = value; }
    setLayoutProperty(id, key, value) { assert.ok(this.layers[id], id); (this.layers[id].layout ??= {})[key] = value; }
    setFeatureState(key, value) { this.states[key.source + ':' + key.id] = value; }
  }

  const species = { id: 'test_species', common_name: 'Test', scientific_name: 'Test species', habitat: 'Pinedes', months: [11], altitude_min: 0, altitude_max: 1000 };
  const dates = ['2026-11-04', '2026-11-05'];
  const regions = ['ES51', 'ES70'].map(id => ({
    id, name: id, bounds: [0, 40, 1, 41], path: 'data/regions/' + id,
    overview: { test_species: [40, 50] }, dates,
  }));
  const assets = {
    'data/spain.json': { regions },
    'data/spain-regions.geojson': { type: 'FeatureCollection', features: [] },
  };
  for (const r of regions) {
    assets[r.path + '/manifest.json'] = {
      region_id: r.id, species: [species], dates, forecast_start: '2026-11-05',
      historical_days: 1, cell_count: 1, cell_size_km: 0.5,
      layers: ['rain_21d', 'elevation'],
      weather_timestamp: '2026-11-05T12:00:00Z', weather_sampling_degrees: 0.16,
    };
    assets[r.path + '/environment.json'] = {
      dates, elevation: [850],
      days: [{ rain_21d: [45] }, { rain_21d: [50] }],
    };
    assets[r.path + '/grid.json'] = {
      version: 1, bounds: [0, 40, 1, 41], cols: 1, rows: 1, dx: 1, dy: 1, cell_count: 1, runs: [0, 1],
    };
    assets[r.path + '/test_species.json'] = {
      dates, scores: [[r.id === 'ES51' ? 25 : 65], [r.id === 'ES51' ? 30 : 70]],
    };
  }

  const context = vm.createContext({
    EnvironmentLayers: E,
    GridRenderer: GR,
    VisualGrid,
    document: { getElementById: id => nodes[id], createElement: element },
    maplibregl: { Map: MapStub, NavigationControl: class {}, GeolocateControl: class {} },
    fetch: async url => ({ ok: !!assets[url], status: assets[url] ? 200 : 404, json: async () => structuredClone(assets[url]) }),
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController, URL, URLSearchParams, Blob, console,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8'), context);
  await map.events.load();
  return { context, map, nodes, assets };
}

test('controller loads national catalogue and renders raster region data', async () => {
  const { map, nodes } = await setup();
  assert.equal(nodes.region.value, 'ES51');
  assert.equal(nodes.species.disabled, false);
  assert.ok(map.sources['conditions-raster']);
  assert.equal(map.states['regions:ES70'].value, 50);
});

test('region change updates raster and rejects delayed previous responses', async () => {
  const { context, map, nodes } = await setup();
  const originalFetch = context.fetch;
  const pending = [];
  context.fetch = url => url.startsWith('data/regions/ES51/')
    ? new Promise(resolve => pending.push(() => originalFetch(url).then(resolve)))
    : originalFetch(url);
  const old = context.loadRegion('ES51', false);
  await context.loadRegion('ES70', false);
  pending.forEach(resolve => resolve());
  await old;
  assert.equal(nodes.region.value, 'ES70');
  assert.ok(map.sources['conditions-raster'].imageUpdates >= 1);
});

test('forest and soil overlays are mutually exclusive with each other but allow weather underneath', async () => {
  const { context, map, nodes } = await setup();
  assert.equal(nodes.layer.value, 'score');
  nodes.forest.value = 'ff_tipo_bosque';
  context.overlayChange('forest');
  // Weather layer stays active underneath instead of being turned off.
  assert.equal(nodes.layer.value, 'score');
  assert.equal(map.layers['forest-map'].layout.visibility, 'visible');
  nodes.soil.value = 'on';
  context.overlayChange('soil');
  assert.equal(nodes.forest.value, 'off');
  assert.equal(map.layers['forest-map'].layout.visibility, 'none');
  assert.equal(map.layers['soil-map'].layout.visibility, 'visible');
  assert.equal(nodes.layer.value, 'score');
});

test('toggling environmental layers keeps tile source and does not refetch species', async () => {
  const { context, map, nodes } = await setup();
  let requests = 0;
  context.fetch = () => { requests++; throw new Error('Unexpected data fetch'); };
  nodes.soil.value = 'on'; context.overlayChange('soil');
  nodes.soil.value = 'off'; context.overlayChange('soil');
  nodes.soil.value = 'on'; context.overlayChange('soil');
  assert.equal(map.sources['soil-map'].tileUpdates, 0);
  assert.equal(requests, 0);
});

test('weather-only layers render without fetching species JSON', async () => {
  const { context, nodes } = await setup();
  let requests = 0;
  context.fetch = () => { requests++; throw new Error('Unexpected species fetch'); };
  nodes.layer.value = 'rain_21d';
  await context.render();
  nodes.layer.value = 'elevation';
  await context.render();
  assert.equal(requests, 0);
});

test('basemap switcher updates base tiles to IGN topographic', async () => {
  const { map, nodes } = await setup();
  nodes.basemap.value = 'ign-topo';
  nodes.basemap.onchange();
  assert.ok(map.sources.base.tiles[0].includes('ign.es/wmts/mapa-raster'));
});

test('only the active environmental overlay triggers a point query unless forceBoth is requested', async () => {
  const { context, nodes } = await setup();
  let forest = 0, ph = 0;
  const oldForest = E.forest, oldPh = E.ph;
  E.forest = async () => { forest++; return null; };
  E.ph = async () => { ph++; return 6.2; };
  try {
    await context.inspectEnvironment(2, 42);
    assert.equal(forest + ph, 0);
    nodes.soil.value = 'on';
    await context.inspectEnvironment(2, 42);
    assert.equal(ph, 1);
    assert.equal(forest, 0);
    await context.inspectEnvironment(2, 42, true);
    assert.equal(forest, 1);
    assert.equal(ph, 2);
  } finally {
    E.forest = oldForest;
    E.ph = oldPh;
  }
});
