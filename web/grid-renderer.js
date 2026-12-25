/* Compact RLE grid decoder, O(1) point lookup, and Web Mercator canvas renderer. */
(function(root) {
  'use strict';

  const RAD = Math.PI / 180;

  function mercY(lat) {
    return Math.log(Math.tan(Math.PI / 4 + (lat * RAD) / 2));
  }

  function invMercY(y) {
    return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / RAD;
  }

  function parseHex(hex) {
    const clean = hex.replace('#', '');
    const full = clean.length === 3
      ? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
      : clean;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  }

  function buildPalette(colors) {
    const stops = colors.map(parseHex);
    const palette = new Uint8ClampedArray(256 * 4);
    const segments = Math.max(1, stops.length - 1);
    for (let i = 0; i < 256; i++) {
      const pos = (i / 255) * segments;
      const idx = Math.min(segments - 1, Math.floor(pos));
      const t = pos - idx;
      const a = stops[idx];
      const b = stops[Math.min(stops.length - 1, idx + 1)];
      const o = i * 4;
      palette[o] = Math.round(a[0] + (b[0] - a[0]) * t);
      palette[o + 1] = Math.round(a[1] + (b[1] - a[1]) * t);
      palette[o + 2] = Math.round(a[2] + (b[2] - a[2]) * t);
      palette[o + 3] = 255;
    }
    return palette;
  }

  function decode(grid) {
    if (!grid || grid.version !== 1 || !grid.cols || !grid.rows || !Array.isArray(grid.runs)) {
      throw new Error('Format de malla invàlid');
    }
    const { cols, rows, bounds, dx, dy, cell_count: cellCount, runs } = grid;
    const totalPixels = cols * rows;
    const cellAtPixel = new Int32Array(totalPixels);
    cellAtPixel.fill(-1);
    let cell = 0;
    for (let i = 0; i < runs.length; i += 2) {
      const start = runs[i];
      const len = runs[i + 1];
      for (let j = 0; j < len; j++) {
        cellAtPixel[start + j] = cell++;
      }
    }
    if (cell !== cellCount) {
      throw new Error('La malla no coincideix amb les dades');
    }

    const [west, south, east, north] = bounds;
    const yNorth = mercY(north);
    const ySouth = mercY(south);
    const ySpan = yNorth - ySouth;
    const mercRowMap = new Int32Array(rows);
    for (let py = 0; py < rows; py++) {
      const my = yNorth - ((py + 0.5) / rows) * ySpan;
      const lat = invMercY(my);
      const gr = Math.floor((north - lat) / dy);
      mercRowMap[py] = Math.min(rows - 1, Math.max(0, gr));
    }

    const coordinates = [
      [west, north],
      [east, north],
      [east, south],
      [west, south],
    ];
    return {
      version: grid.version,
      bounds,
      cols,
      rows,
      dx,
      dy,
      cellCount,
      cellAtPixel,
      mercRowMap,
      coordinates,
    };
  }

  function lookup(decoded, lon, lat) {
    if (!decoded) return -1;
    const [west, south, east, north] = decoded.bounds;
    if (lon < west || lon > east || lat < south || lat > north) return -1;
    const c = Math.floor((lon - west) / decoded.dx);
    const r = Math.floor((north - lat) / decoded.dy);
    if (c < 0 || c >= decoded.cols || r < 0 || r >= decoded.rows) return -1;
    return decoded.cellAtPixel[r * decoded.cols + c];
  }

  function renderRGBA(decoded, values, min, max, colors, outBuffer) {
    const { cols, rows, cellAtPixel, mercRowMap } = decoded;
    const out = outBuffer && outBuffer.length === cols * rows * 4
      ? outBuffer
      : new Uint8ClampedArray(cols * rows * 4);
    out.fill(0);
    const palette = buildPalette(colors);
    const span = max - min || 1;
    for (let py = 0; py < rows; py++) {
      const srcRowOffset = mercRowMap[py] * cols;
      const dstRowOffset = py * cols;
      for (let c = 0; c < cols; c++) {
        const cell = cellAtPixel[srcRowOffset + c];
        if (cell < 0) continue;
        const v = values[cell];
        const idx = Math.max(0, Math.min(255, Math.round(((v - min) / span) * 255))) * 4;
        const o = (dstRowOffset + c) * 4;
        out[o] = palette[idx];
        out[o + 1] = palette[idx + 1];
        out[o + 2] = palette[idx + 2];
        out[o + 3] = 255;
      }
    }
    return out;
  }

  function renderToDataUrl(decoded, values, min, max, colors, canvas) {
    const surface = canvas || (typeof document !== 'undefined' ? document.createElement('canvas') : null);
    if (!surface || typeof surface.getContext !== 'function') {
      return '';
    }
    surface.width = decoded.cols;
    surface.height = decoded.rows;
    const ctx = surface.getContext('2d');
    const imageData = ctx.createImageData(decoded.cols, decoded.rows);
    renderRGBA(decoded, values, min, max, colors, imageData.data);
    ctx.putImageData(imageData, 0, 0);
    return surface.toDataURL('image/png');
  }

  root.GridRenderer = {
    decode,
    lookup,
    buildPalette,
    renderRGBA,
    renderToDataUrl,
  };
  if (typeof module !== 'undefined') module.exports = root.GridRenderer;
})(typeof globalThis !== 'undefined' ? globalThis : this);
