// Anvil Studio 3D mode, the draw order of the flat things on the ground (part of the studio e2e runs): with the painted map (the art
// layer) on, the water plane and a gameplay zone's fill must be drawn over the art, not under it. Transparent things are sorted far to
// near by their centres, so a painted tile nearer the camera than the water's centre used to be drawn after the water and cover it.
// The renderOrder of each layer is read from the page (A.studio3d.drawOrder), and one picture checks the water shows over the art at a
// water point (the picture changes when the water layer goes off). The land is made up (test/land-fixture.js): a 240 m square,
// the water strip, a basin dug in the plains, one zone.
// The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-overlay-order.test.js
// The picture is written to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-overlay-order-water.png.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { writeLand } = require('../land-fixture');

const SHOTS = process.env.ANVIL_SHOTS || '/tmp/anvil-e2e';
const DESK = { width: 1600, height: 1000 };
const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const CSP = "document.addEventListener('securitypolicyviolation', (e) => (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI));";

// The basin as in studio-3d-window-check.test.js: a dip in the plains centred at (-20, -90), 3 m deep, height points 2 m apart.
const GRID = 121;
const CENTRE = { x: -20, z: -90 };
const CELL = { ix: (CENTRE.x + 120) / 2, iz: (CENTRE.z + 120) / 2 };
const RADIUS = 5.5;
const BASIN_CM = -300;
// A water point in the strip (x -60..-48, out of the road), with the camera west of the plains and above it: the painted tile
// under the point is nearer the camera than the water's centre (0, 0, 0), which is where the bug showed.
const WATER_AT = [-54, -0.25, -60];
const CAMERA = { position: [-80, 40, -60], target: [-54, 0, -60] };

let h, page;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

const act = async (name, input, by = 'PM') => (await h.mock.studioAction(name, input, by)).result;
const stats = (pg) => pg.evaluate(() => window.A.studio3d.stats());
const drawOrder = (pg) => pg.evaluate(() => window.A.studio3d.drawOrder());
const camera = (pg, position, target) => pg.evaluate(([p, t]) => window.A.studio3d.setCamera(p, t), [position, target]);
const screenOf = (pg, point) => pg.evaluate((p) => window.A.studio3d.screenOf(p), point);
const canvasBox = (pg) => pg.locator('#three-viewport canvas').boundingBox();
const canvasShot = async (pg) => 'data:image/png;base64,' + (await pg.locator('#three-viewport canvas').screenshot()).toString('base64');

// The average colour of the picture around (x, y), in a square of 2 * half pixels.
function meanAt(pg, dataUrl, x, y, half) {
  return pg.evaluate(([url, cx, cy, k]) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(Math.round(cx - k), Math.round(cy - k), 2 * k, 2 * k).data;
      const sum = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let j = 0; j < 3; j++) sum[j] += d[i + j];
      const n = d.length / 4;
      resolve(sum.map((v) => v / n));
    };
    img.onerror = () => reject(new Error('not a picture'));
    img.src = url;
  }), [dataUrl, x, y, half]);
}

async function enter3d(pg) {
  await pg.evaluate(() => window.A.studio.setMode('3d'));
  await pg.locator('#three-viewport canvas').waitFor({ state: 'visible' });
  await until(async () => (await stats(pg))?.land.shown && (await pg.locator('#three-progress').isHidden()), 'the land is up');
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start({ args: SWIFTSHADER });
  ({ page } = await h.open('desk', DESK, { init: CSP }));
  const { dataDir } = await h.mock.studio();
  const dir = path.join(dataDir, 'lands', 'testland');
  writeLand(dir, { gameplay: true });
  const { packPairs } = await import(path.join(__dirname, '..', '..', 'server', 'studio', 'land-water.mjs'));
  const basin = [];
  for (let iz = CELL.iz - 6; iz <= CELL.iz + 6; iz++) {
    for (let ix = CELL.ix - 6; ix <= CELL.ix + 6; ix++) {
      const r = Math.hypot(ix - CELL.ix, iz - CELL.iz);
      const d = Math.round(BASIN_CM * (1 - r / RADIUS));
      if (r < RADIUS && d) basin.push([iz * GRID + ix, d]);
    }
  }
  basin.sort((a, b) => a[0] - b[0]);
  const ops = [{ op: 'water', level: -0.25, on: true }, { op: 'terrain', sink: '', edit: packPairs(basin) }];
  fs.writeFileSync(path.join(dir, 'edits.json'), JSON.stringify({ format: 1, land: 'testland', gameCommit: 'fixture', ops }, null, 1) + '\n', { mode: 0o600 });
  await act('3d_open_land', { name: 'testland' });
  await act('3d_layers', { layer: 'art', on: true });
  await act('3d_layers', { layer: 'gp_npc', on: true });
  await act('3d_layers', { layer: 'gp_trigger', on: true });
  await enter3d(page);
});

after(async () => {
  if (h) await h.close();
});

test('with the painted map on, the water and the zone fills are drawn after the ground art, and the icons after the fills', async () => {
  await until(async () => (await drawOrder(page)).water, 'the water is drawn');
  await until(async () => (await drawOrder(page)).zones && (await drawOrder(page)).icons, 'the zones and icons are drawn');
  const order = await drawOrder(page);
  assert.ok(order.sheet, JSON.stringify(order));
  assert.ok(order.terrain, JSON.stringify(order));
  const top = (kind) => Math.max(...order[kind]);
  const low = (kind) => Math.min(...order[kind]);
  assert.deepEqual(order.terrain, [0], 'the opaque ground keeps the default order');
  assert.ok(low('water') > top('sheet'), `water ${order.water} is drawn after the art ${order.sheet}`);
  assert.ok(low('zones') > top('sheet'), `zone fills ${order.zones} are drawn after the art ${order.sheet}`);
  assert.ok(low('icons') > top('zones'), `icons ${order.icons} are drawn after the zone fills ${order.zones}`);
});

test('the water shows over the painted map at a water point: the picture changes when the water layer goes off', async () => {
  await camera(page, CAMERA.position, CAMERA.target);
  await sleep(300);
  const box = await canvasBox(page);
  const at = await screenOf(page, WATER_AT);
  const x = at[0] - box.x;
  const y = at[1] - box.y;
  // Before the fix the art tile was drawn after the water and hid most of it (about 7 apart here; about 37 with the fix).
  const withWater = await canvasShot(page);
  fs.writeFileSync(path.join(SHOTS, 'studio-3d-overlay-order-water.png'), Buffer.from(withWater.split(',')[1], 'base64'));
  const wet = await meanAt(page, withWater, x, y, 2);
  await act('3d_layers', { layer: 'water', on: false });
  await until(async () => (await stats(page)).land.water.on === false, 'the water is off');
  await sleep(300);
  const dry = await meanAt(page, await canvasShot(page), x, y, 2);
  await act('3d_layers', { layer: 'water', on: true });
  await until(async () => (await stats(page)).land.water.on === true, 'the water is back');
  const diff = Math.hypot(...wet.map((v, i) => v - dry[i]));
  assert.ok(diff > 20, `the water point is ${wet.map(Math.round)} with the water, ${dry.map(Math.round)} without (${diff.toFixed(1)} apart)`);
});
