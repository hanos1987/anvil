// Anvil Studio 3D mode, a land reopened with its water and ground already edited (part of npm run e2e): the patch on disk has the
// water on and a basin dug in the ground in packed form (land-water.mjs packPairs), and a new view must show the water with the
// basin under it. Also a land with no water in its patch starts with the water off. A made-up snapshot (test/land-fixture.js).
// The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-land-packed.test.js
// Screenshots go to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-land-packed-*.png.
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

// The basin: a dip in the plains (ground 0 m) centred at (-20, -90), 3 m deep in the middle and rising to the plains 5.5 height
// points (11 m) away. The water at -0.25 m fills its middle. Height points are 2 m apart, 121 to a row, from (-120, -120).
const GRID = 121;
const CENTRE = { x: -20, z: -90 };
const CELL = { ix: (CENTRE.x + 120) / 2, iz: (CENTRE.z + 120) / 2 };
const RADIUS = 5.5;
const BASIN_CM = -300;
const depthAt = (r) => Math.round(BASIN_CM * (1 - r / RADIUS));

let h, page, dir, dryDir;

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
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });

const studio = async () => h.mock.studio();
const stateOf = async () => (await studio()).publicState();
const act = async (name, input, by = 'PM') => (await h.mock.studioAction(name, input, by)).result;
const stats = (pg) => pg.evaluate(() => window.A.studio3d.stats());
const heightOf = (pg, x, z) => pg.evaluate(([px, pz]) => window.A.studio3d.landHeight(px, pz), [x, z]);
const camera = (pg, position, target) => pg.evaluate(([p, t]) => window.A.studio3d.setCamera(p, t), [position, target]);
const canvasShot = async (pg) => 'data:image/png;base64,' + (await pg.locator('#three-viewport canvas').screenshot()).toString('base64');

// The number of pixels that look like the water: teal, from the shallow colour to the deep one (WATER in studio-3d-land.js).
// Green and blue both well above red; the yellow ground and the grey banks are not.
function waterPixels(pg, dataUrl) {
  return pg.evaluate((url) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let hits = 0;
      for (let i = 0; i < d.length; i += 4) {
        const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
        if (gr >= r + 25 && b >= r + 25 && gr >= 40) hits++;
      }
      resolve(hits);
    };
    img.onerror = () => reject(new Error('not a picture'));
    img.src = url;
  }), dataUrl);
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
  const root = path.join((await studio()).dataDir, 'lands');
  dir = path.join(root, 'testland');
  dryDir = path.join(root, 'dryland');
  writeLand(dir);
  writeLand(dryDir);
  // The patch as the server reads it: the water on, and the basin's height changes packed (over 50 of them, so the gap
  // of the first one takes more than one byte).
  const { packPairs, unpackPairs } = await import(path.join(__dirname, '..', '..', 'server', 'studio', 'land-water.mjs'));
  const basin = [];
  for (let iz = CELL.iz - 6; iz <= CELL.iz + 6; iz++) {
    for (let ix = CELL.ix - 6; ix <= CELL.ix + 6; ix++) {
      const r = Math.hypot(ix - CELL.ix, iz - CELL.iz);
      const d = depthAt(r);
      if (r < RADIUS && d) basin.push([iz * GRID + ix, d]);
    }
  }
  basin.sort((a, b) => a[0] - b[0]);
  assert.ok(basin.length > 50 && basin.length < 150, `the basin has ${basin.length} height points`);
  const edit = packPairs(basin);
  assert.deepEqual(unpackPairs(edit), basin, 'the packed basin reads back as it was written');
  const ops = [{ op: 'water', level: -0.25, on: true }, { op: 'terrain', sink: '', edit }];
  fs.writeFileSync(path.join(dir, 'edits.json'), JSON.stringify({ format: 1, land: 'testland', gameCommit: 'fixture', ops }, null, 1) + '\n', { mode: 0o600 });
});

after(async () => {
  if (h) await h.close();
});

test('a land reopened with its water on: the new view shows the water, and the ground has the basin', async () => {
  await act('3d_open_land', { name: 'testland' });
  assert.equal((await stateOf()).land.layers.water, true);
  await enter3d(page);
  const w = (await stats(page)).land.water;
  assert.equal(w.on, true, JSON.stringify(w));
  assert.equal(w.level, -0.25);
  // The centre is 3 m down; the plains (0 m) are unchanged, and so is a point well outside the basin.
  const down = (k) => Math.round(BASIN_CM * (1 - k / RADIUS)) / 100;
  for (const k of [0, 2, 4, 5]) {
    const got = await heightOf(page, CENTRE.x + 2 * k, CENTRE.z);
    assert.ok(Math.abs(got - down(k)) < 0.02, `${k} points from the middle: ${got} vs ${down(k)}`);
  }
  assert.ok(Math.abs((await heightOf(page, CENTRE.x - 14, CENTRE.z)) - 0) < 0.02, 'outside the basin: unchanged');
  await shot(page, 'studio-3d-land-packed-overview.png');
});

test('from above the basin the water shows, and with the water layer off it does not', async () => {
  await camera(page, [CENTRE.x, 16, CENTRE.z + 4], [CENTRE.x, -2, CENTRE.z]);
  await sleep(500);
  const on = await waterPixels(page, await canvasShot(page));
  await shot(page, 'studio-3d-land-packed-water.png');
  await act('3d_layers', { layer: 'water', on: false });
  await until(async () => !(await stats(page)).land.water.on, 'the water layer is off');
  await sleep(500);
  const off = await waterPixels(page, await canvasShot(page));
  await shot(page, 'studio-3d-land-packed-no-water.png');
  assert.ok(on > 20000, `water pixels with the layer on: ${on}`);
  assert.ok(off * 5 < on, `water pixels with the layer off: ${off} (on: ${on})`);
  await act('3d_layers', { layer: 'water', on: true });
  await until(async () => (await stats(page)).land.water.on, 'the water is back on');
});

test('a land whose patch has no water starts with the water layer off', async () => {
  await act('3d_close_land', {});
  await act('3d_open_land', { name: 'dryland' });
  assert.equal((await stateOf()).land.layers.water, false);
  await act('3d_close_land', {});
});

test('no page errors and nothing the page\'s policy refused', async () => {
  assert.deepEqual(await page.evaluate(() => window.__csp || []), []);
  assert.deepEqual(h.errors, []);
});
