'use strict';

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./tile-cache-sw.js').catch(() => {});
}

const $ = id => document.getElementById(id);

const modes = {
  score: ['Idoneïtat meteorològica', 0, 100, ' / 100', ['#e1e6d6', '#b8c976', '#4a8050', '#153e35']],
  rain_21d: ['Pluja antecedent · 21 dies', 0, 150, ' mm', ['#f2e7c9', '#a3c9b9', '#5597bb', '#253c85']],
  rain_day: ['Precipitació · dia', 0, 40, ' mm', ['#f2e7c9', '#a3c9b9', '#5597bb', '#253c85']],
  temperature: ['Temperatura mitjana · 7 dies', -5, 30, ' °C', ['#456aa4', '#b8d9c8', '#efca7c', '#ab463f']],
  humidity: ['Humitat relativa · dia', 0, 100, ' %', ['#e9d6a3', '#bad5bb', '#62ada6', '#286482']],
  wind: ['Vent màxim · dia', 0, 70, ' km/h', ['#e8e5d8', '#abc6bc', '#789bb7', '#5f4a85']],
  water_balance: ['Pluja − ET₀ · 21 dies', -80, 150, ' mm', ['#b57142', '#eee2bd', '#8abeb0', '#296c77']],
  frost: ['Dies de glaçada · 7 dies', 0, 7, ' dies', ['#f0eedc', '#c2d4d9', '#789eb9', '#394b87']],
  elevation: ['Altitud del model meteorològic', 0, 3000, ' m', ['#dbe5c8', '#9dae78', '#958c69', '#e8e5dc']],
  none: ['Només cartografia', 0, 1, '', ['#ddd', '#ddd', '#ddd', '#ddd']],
};

const basemaps = {
  osm: {
    tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
    tileSize: 256,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  },
  'ign-topo': {
    tiles: ['https://www.ign.es/wmts/mapa-raster?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=MTN&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg'],
    tileSize: 256,
    attribution: '© <a href="https://www.ign.es/">Instituto Geográfico Nacional</a> (MTN)',
  },
  'ign-pnoa': {
    tiles: ['https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=OI.OrthoimageCoverage&STYLE=default&TILEMATRIXSET=GoogleMapsCompatible&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg'],
    tileSize: 256,
    attribution: '© <a href="https://www.ign.es/">Instituto Geográfico Nacional</a> (PNOA)',
  },
  opentopo: {
    tiles: ['https://tile.opentopomap.org/{z}/{x}/{y}.png'],
    tileSize: 256,
    attribution: '© <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
  },
};

function wms(service, layer) {
  return `https://geoserveis.icgc.cat/servei/catalunya/${service}/wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=${layer}&STYLES=&FORMAT=image/png&TRANSPARENT=true&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256`;
}

const EL = EnvironmentLayers;
const GR = GridRenderer;

const map = new maplibregl.Map({
  container: 'map',
  center: [-5, 37],
  zoom: 4.5,
  maxZoom: 18,
  style: {
    version: 8,
    sources: {
      base: { type: 'raster', tiles: basemaps.osm.tiles, tileSize: 256, attribution: basemaps.osm.attribution },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#edf0e8' } },
      { id: 'base', type: 'raster', source: 'base' },
    ],
  },
});

map.addControl(new maplibregl.NavigationControl());
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: false }));

let manifest, environment, decodedGrid, currentScores;
let revision = 0, regionRevision = 0, ready = false;
let selected = null, pendingClick = null, activePopup = null;
let national = null, dataPath = '', inspectionController = null;
let photos = {}, photoSpecies = null;
let playTimer = null;
let hashReady = false;
let renderCanvas = null;

const speciesCache = new Map();
const rasterLayers = new Map([
  ['forest-map', 'ff_tipo_bosque'],
  ['soil-map', 'phh2o_0-5cm_mean'],
]);

function status(text, warn = false) {
  $('status').textContent = text;
  $('status').classList.toggle('warn', warn);
}

async function json(url) {
  if (url.startsWith('data/regions/') && !url.endsWith('manifest.json') && typeof DecompressionStream !== 'undefined') {
    const packed = await fetch(url + '.gz');
    if (packed.ok) return new Response(packed.body.pipeThrough(new DecompressionStream('gzip'))).json();
    if (packed.status !== 404) throw new Error('HTTP ' + packed.status + ': ' + url);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + url);
  return response.json();
}

function option(select, value, label) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = label;
  select.append(o);
}

function text(tag, value, parent) {
  const node = document.createElement(tag);
  node.textContent = value;
  parent.append(node);
  return node;
}

function baseTiles(id, service, layer) {
  map.getSource(id).setTiles([wms(service, layer)]);
}

function parseHash() {
  if (typeof location === 'undefined' || !location.hash || location.hash.length < 2) return {};
  const params = new URLSearchParams(location.hash.slice(1));
  const out = {};
  for (const key of ['region', 'species', 'date', 'layer', 'base', 'forest', 'soil', 'lat', 'lon', 'z']) {
    if (params.has(key)) out[key] = params.get(key);
  }
  return out;
}

function syncHash() {
  if (!hashReady || typeof history === 'undefined' || typeof history.replaceState !== 'function' || typeof location === 'undefined') return;
  const params = new URLSearchParams();
  if ($('region').value) params.set('region', $('region').value);
  if ($('species').value) params.set('species', $('species').value);
  if (manifest && manifest.dates && $('date').value !== '') {
    const iso = manifest.dates[Number($('date').value)];
    if (iso) params.set('date', iso);
  }
  if ($('layer').value) params.set('layer', $('layer').value);
  if ($('basemap') && $('basemap').value !== 'osm') params.set('base', $('basemap').value);
  if ($('forest').value !== 'off') params.set('forest', $('forest').value);
  if ($('soil').value !== 'off') params.set('soil', $('soil').value);
  if (typeof map.getCenter === 'function' && typeof map.getZoom === 'function') {
    const center = map.getCenter();
    if (center && typeof center.lat === 'number' && typeof center.lng === 'number') {
      params.set('lat', center.lat.toFixed(4));
      params.set('lon', center.lng.toFixed(4));
      params.set('z', map.getZoom().toFixed(2));
    }
  }
  try {
    history.replaceState(null, '', '#' + params.toString());
  } catch (_) {}
}

function stopPlayback() {
  if (playTimer) {
    clearInterval(playTimer);
    playTimer = null;
  }
  if ($('play-days')) {
    $('play-days').textContent = '▶';
    $('play-days').setAttribute('aria-label', 'Reprodueix');
  }
}

function getEnvValues(mode, day) {
  if (mode === 'elevation') return environment.elevation || environment.days[day].elevation;
  return environment.days[day][mode];
}

function updateSelectedPin(point) {
  const source = map.getSource('selected-point');
  if (!source) return;
  const features = point
    ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [point.lon, point.lat] } }]
    : [];
  source.setData({ type: 'FeatureCollection', features });
}

function clearPopup() {
  if (activePopup && typeof activePopup.remove === 'function') {
    activePopup.remove();
  }
  activePopup = null;
}

function populateSpeciesOptions(preferredId) {
  if (!manifest) return;
  const day = Math.max(0, Number($('date').value) || 0);
  const iso = manifest.dates[day] || manifest.dates[0];
  const month = Number(iso.slice(5, 7));
  const onlySeason = Boolean($('season-only') && $('season-only').checked);
  const current = preferredId || $('species').value;
  $('species').replaceChildren();
  const list = manifest.species.filter(s => !onlySeason || s.months.includes(month));
  const finalList = list.length ? list : manifest.species;
  for (const s of finalList) {
    const badge = s.months.includes(month) ? '● ' : '';
    option($('species'), s.id, `${badge}${s.common_name} · ${s.scientific_name}`);
  }
  if (finalList.some(s => s.id === current)) {
    $('species').value = current;
  }
}

function updateTimelineUi() {
  if (!manifest || !manifest.dates.length) return;
  const day = Number($('date').value) || 0;
  const max = manifest.dates.length - 1;
  if ($('date-slider')) {
    $('date-slider').max = String(max);
    $('date-slider').value = String(day);
  }
  if ($('prev-day')) $('prev-day').disabled = !ready || day <= 0;
  if ($('next-day')) $('next-day').disabled = !ready || day >= max;
  if ($('play-days')) $('play-days').disabled = !ready || max <= 0;
  if ($('timeline-phase')) {
    const iso = manifest.dates[day];
    const isHist = iso < (manifest.forecast_start || manifest.dates[0]);
    $('timeline-phase').textContent = isHist
      ? `Històric estimat (${day + 1}/${manifest.dates.length})`
      : `Previsió (${day + 1}/${manifest.dates.length})`;
  }
}

function ensureLayerOrder() {
  for (const id of ['region-outline', 'forest-map', 'soil-map', 'cover', 'visual-grid', 'selected-point-circle']) {
    if (map.getLayer(id)) map.moveLayer(id);
  }
}

function applyBasemap(key) {
  const cfg = basemaps[key] || basemaps.osm;
  const source = map.getSource('base');
  if (source && typeof source.setTiles === 'function') {
    source.setTiles(cfg.tiles);
  }
  syncHash();
}

map.on('error', e => {
  if (e.sourceId && e.sourceId !== 'conditions-raster') {
    status('Una capa cartogràfica no respon. Torna-ho a intentar més tard.', true);
  }
});

map.on('moveend', () => syncHash());

map.on('load', async () => {
  VisualGrid.attach(map);
  json('species-photos.json')
    .then(value => {
      photos = value;
      if (ready) showPhoto(manifest.species.find(s => s.id === $('species').value));
    })
    .catch(() => {});

  map.addSource('cover', {
    type: 'raster',
    tiles: [wms('cobertes-sol', 'cobertes_2024')],
    tileSize: 256,
    attribution: 'Cobertes del sòl © ICGC',
  });
  map.addLayer({ id: 'cover', type: 'raster', source: 'cover', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.7 } });

  for (const [id, endpoint, layer, attribution] of [
    ['forest-map', EL.FOREST, 'ff_tipo_bosque', '© MITECO · Mapa Forestal de España'],
    ['soil-map', EL.SOIL, 'phh2o_0-5cm_mean', '© ISRIC SoilGrids · CC BY 4.0'],
  ]) {
    map.addSource(id, {
      type: 'raster',
      tiles: [EL.tile(endpoint, layer)],
      tileSize: 512,
      maxzoom: id === 'soil-map' ? 10 : 12,
      bounds: [-18.3, 27.5, 4.4, 43.9],
      attribution,
    });
    map.addLayer({
      id,
      type: 'raster',
      source: id,
      layout: { visibility: 'none' },
      paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 0 },
    });
  }

  map.addSource('selected-point', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({
    id: 'selected-point-circle',
    type: 'circle',
    source: 'selected-point',
    paint: {
      'circle-radius': 6,
      'circle-color': '#183b32',
      'circle-stroke-width': 2.5,
      'circle-stroke-color': '#fcfcf5',
    },
  });

  EL.forestTypes.forEach(([id, label]) => option($('forest'), id, label));

  const initial = parseHash();
  if (initial.base && basemaps[initial.base] && $('basemap')) {
    $('basemap').value = initial.base;
    applyBasemap(initial.base);
  }

  try {
    const [catalog, borders] = await Promise.all([json('data/spain.json'), json('data/spain-regions.geojson')]);
    national = catalog;
    catalog.regions.sort((a, b) => a.name.localeCompare(b.name)).forEach(r => option($('region'), r.id, r.name));
    map.addSource('regions', { type: 'geojson', data: borders });
    map.addLayer({ id: 'region-hit', type: 'fill', source: 'regions', paint: { 'fill-color': '#386547', 'fill-opacity': 0.015 } });
    map.addLayer({ id: 'region-outline', type: 'line', source: 'regions', paint: { 'line-color': '#386547', 'line-width': 1, 'line-opacity': 0.5 } });

    const startRegion = initial.region && catalog.regions.some(r => r.id === initial.region) ? initial.region : 'ES51';
    $('region').disabled = false;
    $('region').value = startRegion;
    $('region').onchange = () => loadRegion($('region').value, true);
    ['species', 'date', 'layer'].forEach(id => $(id).addEventListener('change', () => {
      if (id === 'date') {
        stopPlayback();
        populateSpeciesOptions();
        updateTimelineUi();
      }
      render();
    }));

    const hasHashView = initial.lat && initial.lon && initial.z &&
      Number.isFinite(Number(initial.lat)) && Number.isFinite(Number(initial.lon)) && Number.isFinite(Number(initial.z));
    if (hasHashView && typeof map.jumpTo === 'function') {
      map.jumpTo({ center: [Number(initial.lon), Number(initial.lat)], zoom: Number(initial.z) });
    } else {
      map.fitBounds([[-18.3, 27.5], [4.4, 43.9]], { padding: 35, duration: 0 });
    }

    await loadRegion(startRegion, false, initial);

    if (initial.forest && initial.forest !== 'off' && EL.forestTypes.some(([id]) => id === initial.forest)) {
      $('forest').value = initial.forest;
      overlayChange('forest');
    } else if (initial.soil === 'on') {
      $('soil').value = 'on';
      overlayChange('soil');
    }
    hashReady = true;
    syncHash();
  } catch (error) {
    status(`No s’ha pogut carregar Espanya: ${error.message}`, true);
  }
});

async function loadRegion(id, focus = true, overrides = null) {
  stopPlayback();
  const token = ++regionRevision;
  ++revision;
  ready = false;
  currentScores = null;
  selected = null;
  clearPopup();
  updateSelectedPin(null);
  $('detail').classList.add('hidden');
  speciesCache.clear();

  if (map.getLayer('conditions')) map.setPaintProperty('conditions', 'raster-opacity', 0);
  ['species', 'date', 'layer', 'date-slider', 'prev-day', 'next-day', 'play-days'].forEach(key => {
    if ($(key)) $(key).disabled = true;
  });

  const region = national.regions.find(r => r.id === id);
  if (!region) return;
  $('region').value = id;
  status(`Carregant ${region.name}…`);

  const previousSpecies = overrides?.species || $('species').value;
  const previousDateIso = overrides?.date || (manifest && $('date').value !== '' ? manifest.dates[Number($('date').value)] : null);
  const previousLayer = overrides?.layer || $('layer').value;

  try {
    const values = await Promise.all([
      json(`${region.path}/manifest.json`),
      json(`${region.path}/environment.json`),
      json(`${region.path}/grid.json`),
    ]);
    if (token !== regionRevision) return;
    [manifest, environment] = values;
    decodedGrid = GR.decode(values[2]);
    dataPath = region.path;
    if (decodedGrid.cellCount !== manifest.cell_count) {
      throw new Error('La malla no coincideix amb les dades');
    }

    ['date', 'layer'].forEach(key => $(key).replaceChildren());
    manifest.dates.forEach((d, i) => option(
      $('date'),
      i,
      (d < (manifest.forecast_start || manifest.dates[0]) ? 'Històric · ' : 'Previsió · ') +
        new Date(d + 'T12:00:00').toLocaleDateString('ca', { weekday: 'short', day: 'numeric', month: 'short' })
    ));

    const defaultDateIdx = Math.max(0, manifest.dates.indexOf(manifest.forecast_start));
    const matchedDateIdx = previousDateIso ? manifest.dates.indexOf(previousDateIso) : -1;
    $('date').value = String(matchedDateIdx >= 0 ? matchedDateIdx : defaultDateIdx);

    populateSpeciesOptions(previousSpecies);

    ['score', ...manifest.layers, 'none'].forEach(k => {
      if (modes[k]) option($('layer'), k, modes[k][0]);
    });
    if (previousLayer && (previousLayer === 'score' || previousLayer === 'none' || manifest.layers.includes(previousLayer))) {
      $('layer').value = previousLayer;
    }

    ['species', 'date', 'layer', 'date-slider'].forEach(key => {
      if ($(key)) $(key).disabled = false;
    });

    $('resolution').textContent = `Regió activa: ${region.name} · retícula visual ≈ 250 m en apropar-te · càlcul ${manifest.cell_size_km} km · meteo ${manifest.weather_sampling_degrees}°`;
    const stale = Date.now() - Date.parse(manifest.weather_timestamp) > 48 * 3600 * 1000;
    $('notice').textContent = stale
      ? 'Dades antigues: no les interpretis com una previsió actual.'
      : 'Pots superposar bosc o pH sobre la capa meteorològica. Hores en Europe/Madrid.';
    ready = true;
    updateTimelineUi();

    if (focus) {
      map.fitBounds([[region.bounds[0], region.bounds[1]], [region.bounds[2], region.bounds[3]]], { padding: 50 });
    }

    await render();

    if (pendingClick) {
      const click = pendingClick;
      pendingClick = null;
      selectAt(click.lon, click.lat);
    }
  } catch (error) {
    if (token === regionRevision) {
      status(`No s’han pogut carregar les dades de ${region.name}: ${error.message}. Selecciona una altra regió.`, true);
    }
  }
}

function updateRasterSource(values, min, max, colors) {
  if (!renderCanvas && typeof document !== 'undefined') {
    renderCanvas = document.createElement('canvas');
  }
  const url = GR.renderToDataUrl(decodedGrid, values, min, max, colors, renderCanvas);
  const opacity = Number($('opacity').value) / 100;
  if (!map.getSource('conditions-raster')) {
    map.addSource('conditions-raster', {
      type: 'image',
      url,
      coordinates: decodedGrid.coordinates,
    });
    map.addLayer({
      id: 'conditions',
      type: 'raster',
      source: 'conditions-raster',
      paint: {
        'raster-opacity': opacity,
        'raster-resampling': 'nearest',
        'raster-fade-duration': 0,
      },
    }, 'region-outline');
  } else {
    map.getSource('conditions-raster').updateImage({
      url,
      coordinates: decodedGrid.coordinates,
    });
    map.setPaintProperty('conditions', 'raster-opacity', opacity);
  }
  ensureLayerOrder();
}

async function render() {
  if (!ready) return;
  const token = ++revision;
  const species = $('species').value;
  const day = Number($('date').value);
  const mode = $('layer').value;

  updateTimelineUi();

  if (national) {
    for (const region of national.regions) {
      map.setFeatureState({ source: 'regions', id: region.id }, { value: region.overview?.[species]?.[day] ?? 0 });
    }
    map.setPaintProperty('region-hit', 'fill-color', [
      'interpolate', ['linear'], ['coalesce', ['feature-state', 'value'], 0],
      0, '#e1e6d6', 33, '#b8c976', 66, '#4a8050', 100, '#153e35',
    ]);
    map.setPaintProperty('region-hit', 'fill-opacity', mode === 'score' ? 0.5 : 0.015);
  }

  const profile = manifest.species.find(s => s.id === species);
  if (profile) {
    const inSeason = profile.months.includes(Number(manifest.dates[day].slice(5, 7)));
    $('profile').textContent = `${profile.habitat}. ${profile.altitude_min}–${profile.altitude_max} m. Mesos: ${profile.months.join(', ')}${inSeason ? ' (en temporada)' : ' (fora de temporada)'}. Perfil provisional.`;
    showPhoto(profile);
  }

  if (mode === 'none') {
    if (map.getLayer('conditions')) map.setPaintProperty('conditions', 'raster-opacity', 0);
    currentScores = speciesCache.get(species)?.scores?.[day] || null;
    $('legend-title').textContent = 'Sense capa meteorològica';
    $('legend-min').textContent = '';
    $('legend-max').textContent = '';
    $('legend-bar').style.background = '#ddd';
    status('Cartografia · activa condicions, bosc o pH i fes clic per consultar.');
    syncHash();
    return;
  }

  try {
    let values;
    if (mode === 'score') {
      let result = speciesCache.get(species);
      if (!result) {
        status('Actualitzant condicions…');
        result = await json(`${dataPath}/${species}.json`);
        if (token !== revision) return;
        speciesCache.set(species, result);
      }
      if (token !== revision) return;
      if (JSON.stringify(result.dates) !== JSON.stringify(manifest.dates) || result.scores[day].length !== manifest.cell_count) {
        throw new Error('Sèrie incompatible');
      }
      currentScores = result.scores[day];
      values = currentScores;
    } else {
      values = getEnvValues(mode, day);
      if (!values || values.length !== manifest.cell_count) throw new Error('Capa ambiental incompleta');
      const cached = speciesCache.get(species);
      currentScores = cached && cached.scores[day] ? cached.scores[day] : null;
    }

    const [title, min, max, unit, colors] = modes[mode];
    updateRasterSource(values, min, max, colors);

    $('legend-title').textContent = title;
    $('legend-min').textContent = min + unit;
    $('legend-max').textContent = max + unit;
    $('legend-bar').style.background = `linear-gradient(90deg,${colors.join(',')})`;
    const stale = manifest.legacy_snapshot || Date.now() - Date.parse(manifest.weather_timestamp) > 48 * 3600 * 1000;
    status(
      `${manifest.species.length} espècies · dades ${manifest.weather_timestamp.slice(0, 10)} · ${
        manifest.legacy_snapshot
          ? 'instantània històrica'
          : (manifest.historical_days || 0) + ' dies d’històric + ' + (manifest.dates.length - (manifest.historical_days || 0)) + ' dies de previsió'
      }`,
      stale
    );
    if (selected) showDetail();
    syncHash();
  } catch (error) {
    if (token === revision) status('Error de dades: ' + error.message + '. Canvia de capa o torna-ho a intentar.', true);
  }
}

function selectAt(lon, lat) {
  if (!decodedGrid || !ready) return;
  const cell = GR.lookup(decodedGrid, lon, lat);
  if (cell < 0) return;
  selected = { cell, lat, lon };
  updateSelectedPin(selected);
  showDetail();
}

map.on('click', event => {
  if (!national) return;
  const regionFeature = map.queryRenderedFeatures(event.point, { layers: ['region-hit'] })[0];
  if (!regionFeature) return;
  const regionId = regionFeature.properties.id;
  if (regionId !== $('region').value) {
    pendingClick = { lon: event.lngLat.lng, lat: event.lngLat.lat };
    loadRegion(regionId, false);
  } else {
    selectAt(event.lngLat.lng, event.lngLat.lat);
  }
  inspectEnvironment(event.lngLat.lng, event.lngLat.lat);
});

async function inspectEnvironment(lon, lat, forceBoth = false) {
  inspectionController?.abort();
  const root = $('environment-detail');
  root.replaceChildren();
  const activeKind = $('forest').value !== 'off' ? 'forest' : $('soil').value === 'on' ? 'soil' : null;
  const mode = forceBoth ? 'both' : activeKind;
  if (!mode) {
    root.classList.add('hidden');
    return;
  }

  const controller = new AbortController();
  inspectionController = controller;
  const timeout = setTimeout(() => controller.abort(), 15000);
  root.classList.remove('hidden');
  text('h2', mode === 'both' ? 'Bosc i pH en aquest punt' : mode === 'forest' ? 'Bosc en aquest punt' : 'pH en aquest punt', root);
  text('p', lat.toFixed(5) + ', ' + lon.toFixed(5), root);
  const forestLine = mode === 'forest' || mode === 'both' ? text('p', 'Consultant MITECO…', root) : null;
  const soilLine = mode === 'soil' || mode === 'both' ? text('p', 'Consultant SoilGrids…', root) : null;

  try {
    const jobs = [];
    if (forestLine) {
      jobs.push(
        EL.forest(lon, lat, controller.signal)
          .then(value => {
            if (controller !== inspectionController) return;
            forestLine.textContent = value
              ? 'Bosc: ' + value.formation + '. Tipus: ' + value.type + '. Arbres: ' + (value.hosts.join(', ') || 'sense dades') + '.'
              : 'MITECO: cap formació retornada; no confirma absència de bosc.';
          })
          .catch(() => {
            if (controller === inspectionController) forestLine.textContent = 'MITECO no disponible ara. Torna a clicar per reintentar.';
          })
      );
    }
    if (soilLine) {
      jobs.push(
        EL.ph(lon, lat, '0-5cm', 'mean', controller.signal)
          .then(value => {
            if (controller !== inspectionController) return;
            soilLine.textContent = value === null
              ? 'SoilGrids: pH no disponible en aquest punt.'
              : 'pH ' + value.toFixed(1) + ' · ' + EL.phClass(value) + ' · superfície 0–5 cm · estimació a 250 m, no mesura local.';
          })
          .catch(() => {
            if (controller === inspectionController) soilLine.textContent = 'SoilGrids no disponible ara. Torna a clicar per reintentar.';
          })
      );
    }
    await Promise.all(jobs);
  } finally {
    clearTimeout(timeout);
  }
}

function showPhoto(species) {
  if (!species) return;
  const photo = photos[species.id];
  if (!photo) {
    $('species-photo').classList.add('hidden');
    photoSpecies = null;
    return;
  }
  if (photoSpecies === species.id) return;
  photoSpecies = species.id;
  const frame = $('species-photo'), img = $('species-image'), credit = $('photo-credit');
  frame.classList.remove('hidden');
  img.classList.remove('hidden');
  img.alt = species.common_name + ' · ' + species.scientific_name;
  img.onerror = () => {
    photoSpecies = null;
    img.classList.add('hidden');
    credit.textContent = 'Fotografia no disponible. Torna a carregar la pàgina.';
  };
  img.src = photo.image;
  credit.replaceChildren();
  text('span', photo.author + ' · ', credit);
  const license = text('a', photo.license, credit);
  license.href = photo.licenseUrl;
  license.target = '_blank';
  license.rel = 'noopener';
  text('span', ' · ', credit);
  const source = text('a', 'Wikimedia Commons', credit);
  source.href = photo.source;
  source.target = '_blank';
  source.rel = 'noopener';
}

function showPopup(species, scoreText, day, cellIndex) {
  clearPopup();
  if (typeof maplibregl.Popup !== 'function') return;
  const card = document.createElement('div');
  card.className = 'popup-card';
  text('h3', species.common_name, card);
  if (scoreText) {
    const scoreNode = text('div', scoreText, card);
    scoreNode.className = 'popup-score';
  }
  text('p', manifest.dates[day], card);
  const dayData = environment.days[day];
  if (dayData.rain_21d) text('p', `Pluja 21 d: ${dayData.rain_21d[cellIndex]} mm`, card);
  if (dayData.water_balance) text('p', `Balanç hídric: ${dayData.water_balance[cellIndex]} mm`, card);
  if (dayData.temperature) text('p', `Temp. 7 d: ${dayData.temperature[cellIndex]} °C`, card);
  const elev = environment.elevation ? environment.elevation[cellIndex] : dayData.elevation?.[cellIndex];
  if (elev !== undefined) text('p', `Altitud model: ${elev} m`, card);
  activePopup = new maplibregl.Popup({ closeButton: true, closeOnClick: false, offset: 12 })
    .setLngLat([selected.lon, selected.lat])
    .setDOMContent(card)
    .addTo(map);
}

function showDetail() {
  if (!selected || !manifest || !environment) return;
  const root = $('detail');
  const day = Number($('date').value);
  const species = manifest.species.find(s => s.id === $('species').value);
  if (!species) return;
  const i = selected.cell;
  root.replaceChildren();
  root.classList.remove('hidden');
  text('h2', species.common_name, root);

  const scoreText = currentScores ? `${currentScores[i]} / 100` : null;
  if (scoreText) {
    text('strong', scoreText, root);
    text('p', `Idoneïtat meteorològica · ${manifest.dates[day]}`, root);
  } else {
    text('p', `Condicions meteorològiques · ${manifest.dates[day]}`, root);
  }
  text('p', `${selected.lat.toFixed(4)}, ${selected.lon.toFixed(4)}`, root);

  for (const [key, values] of Object.entries(environment.days[day])) {
    if (modes[key]) text('p', `${modes[key][0]}: ${values[i]}${modes[key][3]}`, root);
  }
  if (environment.elevation && environment.elevation[i] !== undefined) {
    text('p', `${modes.elevation[0]}: ${environment.elevation[i]}${modes.elevation[3]}`, root);
  }

  const btn = text('button', 'Consulta bosc i pH en aquest punt', root);
  btn.type = 'button';
  btn.className = 'inspect-btn';
  btn.onclick = () => inspectEnvironment(selected.lon, selected.lat, true);

  showPopup(species, scoreText, day, i);
}

$('opacity').oninput = () => {
  if (map.getLayer('conditions')) {
    map.setPaintProperty('conditions', 'raster-opacity', $('layer').value === 'none' ? 0 : Number($('opacity').value) / 100);
  }
};

if ($('env-opacity')) {
  $('env-opacity').oninput = () => {
    const val = Number($('env-opacity').value) / 100;
    for (const id of ['forest-map', 'soil-map']) {
      if (map.getLayer(id)) map.setPaintProperty(id, 'raster-opacity', val);
    }
  };
}

if ($('basemap')) {
  $('basemap').onchange = () => applyBasemap($('basemap').value);
}

if ($('season-only')) {
  $('season-only').onchange = () => {
    populateSpeciesOptions();
    render();
  };
}

function setDay(index) {
  if (!manifest) return;
  const clamped = Math.max(0, Math.min(manifest.dates.length - 1, index));
  $('date').value = String(clamped);
  populateSpeciesOptions();
  updateTimelineUi();
  render();
}

if ($('date-slider')) {
  $('date-slider').oninput = () => {
    stopPlayback();
    setDay(Number($('date-slider').value));
  };
}

if ($('prev-day')) {
  $('prev-day').onclick = () => {
    stopPlayback();
    setDay(Number($('date').value) - 1);
  };
}

if ($('next-day')) {
  $('next-day').onclick = () => {
    stopPlayback();
    setDay(Number($('date').value) + 1);
  };
}

if ($('play-days')) {
  $('play-days').onclick = () => {
    if (!ready || !manifest) return;
    if (playTimer) {
      stopPlayback();
      return;
    }
    $('play-days').textContent = '⏸';
    $('play-days').setAttribute('aria-label', 'Pausa');
    playTimer = setInterval(() => {
      const next = (Number($('date').value) + 1) % manifest.dates.length;
      setDay(next);
    }, 750);
  };
}

$('landcover').onchange = () => {
  if (!map.getLayer('cover')) return;
  const v = $('landcover').value;
  map.setLayoutProperty('cover', 'visibility', v === 'off' ? 'none' : 'visible');
  if (v !== 'off') baseTiles('cover', 'cobertes-sol', v);
  ensureLayerOrder();
};

$('toggle').onclick = () => {
  const collapsed = $('panel').classList.toggle('collapsed');
  $('toggle').textContent = collapsed ? '+' : '−';
  $('toggle').setAttribute('aria-expanded', String(!collapsed));
};

if (typeof window !== 'undefined' && window.innerWidth <= 640 && $('panel') && $('toggle')) {
  $('panel').classList.add('collapsed');
  $('toggle').textContent = '+';
  $('toggle').setAttribute('aria-expanded', 'false');
}

if ($('share-link')) {
  $('share-link').onclick = async () => {
    syncHash();
    const url = typeof location !== 'undefined' ? location.href : '';
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && url) {
        await navigator.clipboard.writeText(url);
        status('Enllaç de la vista copiat al porta-retalls.');
      } else {
        status('Copia l’adreça del navegador per compartir aquesta vista.');
      }
    } catch (_) {
      status('Copia l’adreça del navegador per compartir aquesta vista.');
    }
  };
}

let searchRevision = 0;
function formatPlace(item) {
  const parts = [item.name, item.admin2, item.admin1].filter(Boolean);
  return [...new Set(parts)].join(', ');
}

$('search-form').onsubmit = async event => {
  event.preventDefault();
  const token = ++searchRevision;
  const q = $('search').value.trim();
  $('search-message').textContent = 'Cercant…';
  if ($('search-results')) {
    $('search-results').replaceChildren();
    $('search-results').classList.add('hidden');
  }
  try {
    let point, label, matches = [];
    const match = q.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (match) {
      point = [Number(match[2]), Number(match[1])];
      label = q;
    } else {
      const data = await json(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=20&language=ca&countryCode=ES`);
      matches = (data.results || []).filter(r => r.country_code === 'ES');
      if (!matches.length) throw new Error('No s’ha trobat cap lloc d’Espanya. Prova coordenades.');
      point = [matches[0].longitude, matches[0].latitude];
      label = formatPlace(matches[0]);
    }
    if (token !== searchRevision) return;
    if (point[0] < -18.3 || point[0] > 4.4 || point[1] < 27.5 || point[1] > 43.9) {
      throw new Error('Coordenades fora de l’àrea d’Espanya.');
    }
    map.flyTo({ center: point, zoom: 12 });
    $('search-message').textContent = label;
    if ($('search-results') && matches.length > 1) {
      const container = $('search-results');
      container.classList.remove('hidden');
      matches.slice(0, 4).forEach(item => {
        const chip = text('button', formatPlace(item), container);
        chip.type = 'button';
        chip.onclick = () => {
          map.flyTo({ center: [item.longitude, item.latitude], zoom: 12 });
          $('search-message').textContent = formatPlace(item);
        };
      });
    }
  } catch (error) {
    if (token === searchRevision) $('search-message').textContent = error.message;
  }
};

$('all-spain').onclick = () => map.fitBounds([[-18.3, 27.5], [4.4, 43.9]], { padding: 35 });
$('canaries').onclick = () => {
  if (national) loadRegion('ES70', true);
};

function overlayChange(kind) {
  inspectionController?.abort();
  $('environment-detail').classList.add('hidden');
  const forest = $('forest').value;
  const soil = $('soil').value;
  // Forest and soil WMS layers are mutually exclusive with each other so their
  // official provider legend stays unambiguous, while allowing weather underneath.
  if (kind === 'forest' && forest !== 'off') $('soil').value = 'off';
  if (kind === 'soil' && soil !== 'off') $('forest').value = 'off';

  for (const [control, id, endpoint, layer] of [
    ['forest', 'forest-map', EL.FOREST, $('forest').value],
    ['soil', 'soil-map', EL.SOIL, 'phh2o_0-5cm_mean'],
  ]) {
    if (!map.getLayer(id)) continue;
    const visible = $(control).value !== 'off';
    map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
    if (visible && rasterLayers.get(id) !== layer) {
      map.getSource(id).setTiles([EL.tile(endpoint, layer)]);
      rasterLayers.set(id, layer);
    }
  }

  const active = $('forest').value !== 'off' ? 'forest' : $('soil').value !== 'off' ? 'soil' : null;
  $('environment-legend').classList.toggle('hidden', !active);
  if (active) {
    const layer = active === 'forest' ? $('forest').value : 'phh2o_0-5cm_mean';
    $('source-legend').src = EL.url(active === 'forest' ? EL.FOREST : EL.SOIL, {
      SERVICE: 'WMS',
      VERSION: '1.1.1',
      REQUEST: 'GetLegendGraphic',
      LAYER: layer,
      FORMAT: 'image/png',
    });
    $('environment-caption').textContent = active === 'forest'
      ? 'Llegenda MITECO · ' + (EL.forestTypes.find(([id]) => id === $('forest').value)?.[1] || 'Bosc')
      : 'SoilGrids · pH estimat; els valors pH×10 es divideixen per 10. Sense color = sense dades.';
  }
  ensureLayerOrder();
  syncHash();
}

$('forest').onchange = () => overlayChange('forest');
$('soil').onchange = () => overlayChange('soil');
