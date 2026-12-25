const { test } = require('node:test');
const assert = require('node:assert/strict');
const GR = require('../web/grid-renderer.js');

function sampleGrid() {
  return {
    version: 1,
    bounds: [0, 40, 2, 42],
    cols: 2,
    rows: 2,
    dx: 1,
    dy: 1,
    cell_count: 3,
    runs: [0, 2, 3, 1], // active pixels: (r=0,c=0)=0, (r=0,c=1)=1, (r=1,c=1)=2; (r=1,c=0)=-1
  };
}

test('decodes RLE runs and performs O(1) point lookups', () => {
  const decoded = GR.decode(sampleGrid());
  assert.equal(decoded.cellCount, 3);
  assert.equal(GR.lookup(decoded, 0.5, 41.5), 0);
  assert.equal(GR.lookup(decoded, 1.5, 41.5), 1);
  assert.equal(GR.lookup(decoded, 0.5, 40.5), -1); // outside mask
  assert.equal(GR.lookup(decoded, 1.5, 40.5), 2);
  assert.equal(GR.lookup(decoded, -1, 41), -1); // outside bounds
});

test('renders RGBA buffer with transparent masked pixels and interpolated colors', () => {
  const decoded = GR.decode(sampleGrid());
  const rgba = GR.renderRGBA(decoded, [0, 50, 100], 0, 100, ['#000000', '#555555', '#aaaaaa', '#ffffff']);
  assert.equal(rgba.length, 2 * 2 * 4);
  // (r=0, c=0) -> cell 0 -> value 0 -> #000000 alpha 255
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 255]);
  // (r=1, c=0) -> masked out -> alpha 0
  assert.equal(rgba[2 * 4 + 3], 0);
  // (r=1, c=1) -> cell 2 -> value 100 -> #ffffff alpha 255
  assert.deepEqual([...rgba.slice(3 * 4, 4 * 4)], [255, 255, 255, 255]);
});

test('rejects corrupted grid payloads', () => {
  const bad = sampleGrid();
  bad.cell_count = 99;
  assert.throws(() => GR.decode(bad));
});
