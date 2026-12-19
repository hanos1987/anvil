// Anvil Studio modes, 3D mode with a land open (part of npm run e2e): a made-up snapshot (test/land-fixture.js) under the scene,
// its layers, what the owner clicks and the PM is told, the PM's and the owner's edits with edits.json following them, the look, play mode
// against the collision circles and a phone. The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is
// SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-land.test.js
// Screenshots go to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-land-*.png.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { writeLand } = require('../land-fixture');
const { viewNote } = require('../../server/pm.js');
const { ownerName } = require('../../server/local.js');

const SHOTS = process.env.ANVIL_SHOTS || '/tmp/anvil-e2e';
const DESK = { width: 1600, height: 1000 };
const PHONE = { width: 390, height: 844 };
const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const CSP = "document.addEventListener('securitypolicyviolation', (e) => (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI));";

let h, page, dir;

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
const steps = async () => (await stateOf()).history.map((s) => `${s.label} (${s.by})`);
const stats = (pg) => pg.evaluate(() => window.A.studio3d.stats());
const patch = () => JSON.parse(fs.readFileSync(path.join(dir, 'edits.json'), 'utf8')).ops;
const barText = (pg) => pg.locator('#three-sel-text').textContent();
const screenOf = (pg, point) => pg.evaluate((p) => window.A.studio3d.screenOf(p), point);
const clickAt = async (pg, point) => {
  const [x, y] = await screenOf(pg, point);
  await pg.mouse.click(x, y);
};
const camera = (pg, position, target) => pg.evaluate(([p, t]) => window.A.studio3d.setCamera(p, t), [position, target]);

// The share of a picture's pixels that are about this color, and how many colors it has.
function pixels(pg, dataUrl, [rr, gg, bb]) {
  return pg.evaluate(([url, want]) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      const inside = (v, [lo, hi]) => v >= lo && v <= hi;
      let hits = 0;
      const colors = new Set();
      for (let i = 0; i < d.length; i += 4) {
        if (inside(d[i], want[0]) && inside(d[i + 1], want[1]) && inside(d[i + 2], want[2])) hits++;
        if (i % 64 === 0) colors.add(`${d[i] >> 3},${d[i + 1] >> 3},${d[i + 2] >> 3}`);
      }
      resolve({ hits, colors: colors.size });
    };
    img.onerror = () => reject(new Error('not a picture'));
    img.src = url;
  }), [dataUrl, [rr, gg, bb]]);
}
// The house's picture (WebP): magenta, darker where less light falls.
const MAGENTA = [[70, 255], [0, 45], [70, 255]];
// The flat blue the water used to be (the plane and the water cells' ground).
const BLUE = [[25, 80], [85, 150], [150, 230]];
const canvasShot = async (pg) => 'data:image/png;base64,' + (await pg.locator('#three-viewport canvas').screenshot()).toString('base64');

async function enter3d(pg) {
  await pg.evaluate(() => window.A.studio.setMode('3d'));
  await pg.locator('#three-viewport canvas').waitFor({ state: 'visible' });
  await until(async () => (await stats(pg))?.land.shown && (await pg.locator('#three-progress').isHidden()), 'the land is up');
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start({ args: SWIFTSHADER });
  ({ page } = await h.open('desk', DESK, { init: CSP }));
  dir = path.join((await studio()).dataDir, 'lands', 'testland');
  const webp = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const g = c.getContext('2d');
    g.fillStyle = '#ff00ff';
    g.fillRect(0, 0, 16, 16);
    return c.toDataURL('image/webp', 1);
  });
  writeLand(dir, { picture: { buf: Buffer.from(webp.split(',')[1], 'base64'), mime: 'image/webp' } });
});

after(async () => {
  if (h) await h.close();
});

test('the PM opens the land; a page on Home loads it to answer a look', async () => {
  await act('3d_open_land', { name: 'testland' });
  assert.equal(await page.evaluate(() => window.A.studio.mode), 'home');
  const r = await h.mock.studioAction('3d_look', { x: 10, z: -16, radius: 14, views: ['top', 'three_quarter'], size: 384 }, 'PM');
  assert.equal(r.images.length, 2);
  assert.match(r.result, /top around 10,-16/);
  assert.match(r.result, /p0 cottage_thatch: at \(19\d,19\d\) px/, 'the house is in the middle of the top view');
  for (const im of r.images) {
    const seen = await pixels(page, `data:${im.mime};base64,${im.data}`, MAGENTA);
    assert.ok(seen.hits > 500 && seen.colors > 4, `the textured house shows: ${JSON.stringify(seen)}`);
  }
});

test('3D mode shows the land with its props, and the left pane its layers', async () => {
  await enter3d(page);
  const s = (await stats(page)).land;
  assert.equal(s.models, 5);
  assert.ok(s.drawn + s.dots >= 304, JSON.stringify(s));
  await shot(page, 'studio-3d-land-overview.png');
  assert.equal(await page.locator('#three-land').inputValue(), 'testland');
  assert.equal(await page.locator('.three-layer input[data-layer="props"]').isChecked(), true);
  assert.equal(await page.locator('.three-layer input[data-layer="colliders"]').isChecked(), false);
  await page.locator('.three-place', { hasText: 'Test village' }).click();
  await until(async () => (await stats(page)).land.drawn > 0, 'props near the village are drawn as meshes');
});

test('Morgan clicks the house; the PM is told what and where, moves it, and undo and edits.json follow', async () => {
  await camera(page, [10, 30, 14], [10, 0, -12]);
  await until(async () => (await pixels(page, await canvasShot(page), MAGENTA)).hits > 1000, 'the house is drawn');
  await clickAt(page, [10, 4, -16]);
  await until(async () => (await stateOf()).selected3d === 'p0', 'pointed at the house');
  await until(async () => /p0 cottage_thatch · prop · at 10, 0, -16 · props/.test(await barText(page)), 'the bar says it');
  await until(async () => h.mock.seen.posts.some((p) => p.path === '/api/view' && p.body.view.selected === 'p0'), 'the page reported it');
  const view = await page.evaluate(() => window.A.tabs.viewContext());
  const S = await studio();
  assert.equal(viewNote(view, null, (id) => S.pointerText(id)), `[${ownerName()} is in 3D mode, pointing at p0 cottage_thatch, prop, 10 0 -16, layer props]`);

  await act('3d_update', { id: 'p0', position: [16, -16] });
  await until(async () => /at 16, 0, -16/.test(await barText(page)), 'the page follows the move');
  assert.deepEqual(patch(), [{ op: 'move', target: 'prop', id: 'p0', model: 'cottage_thatch', x: 10, z: -16, to: { x: 16, y: 0, z: -16 } }]);
  await act('undo');
  await until(async () => /at 10, 0, -16/.test(await barText(page)), 'and the undo');
  assert.deepEqual(patch(), []);
});

test('Morgan moves the house with the gizmo, turns its collision off and deletes it; each a step he can undo', async () => {
  const from = (await steps()).length;
  await page.keyboard.press('w');
  await until(async () => (await stats(page)).gizmo === 'p0', 'the gizmo is on the house');
  const [x, y] = await screenOf(page, [10, 0, -16]);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 10, { steps: 5 });
  await page.mouse.move(x + 120, y + 20, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await steps()).length === from + 1, 'one drag, one step');
  assert.equal((await steps())[from], 'Move cottage_thatch p0 (you)');
  const moved = patch()[0];
  assert.ok(moved.op === 'move' && moved.to.x > 10.5, JSON.stringify(moved));
  await shot(page, 'studio-3d-land-gizmo.png');
  await page.keyboard.press('Control+z');
  await until(async () => patch().length === 0, 'undone');

  await until(async () => (await page.locator('#three-col').textContent()) === 'Collision off', 'the toggle');
  await page.locator('#three-col').click();
  await until(async () => patch().some((o) => o.op === 'collider_off' && o.id === 'c0'), 'its circle is off');
  await until(async () => (await page.locator('#three-col').textContent()) === 'Collision on', 'and can be turned on');
  await page.locator('#three-col').click();
  await until(async () => patch().some((o) => o.op === 'collider_on' && o.id === 'c0'), 'on again');

  await page.keyboard.press('Delete');
  await until(async () => patch().some((o) => o.op === 'remove' && o.id === 'p0'), 'removed');
  await until(async () => (await stateOf()).selected3d === null, 'nothing is pointed at');
  await act('undo');
  await act('undo');
  await act('undo');
  assert.deepEqual(patch(), []);
});

test('layers: bare circles are pointable, and every layer draws without errors', async () => {
  await page.keyboard.press('q');
  await camera(page, [23, 28, -16.9], [23, 0, -17]);
  await clickAt(page, [23, 0, -17]);
  await until(async () => (await stateOf()).selected3d === 'c2', 'the bare circle on painted building ground');
  await until(async () => /c2 building · collider \(edge building bare, radius 1\.5\) .* · building/.test(await barText(page)), 'what it is');
  await shot(page, 'studio-3d-land-bare.png');
  await page.locator('.three-layer input[data-layer="building"]').click();
  await until(async () => (await stateOf()).land.layers.building === false, 'Morgan turns a layer off, the PM sees it');
  const { LAYERS } = await import(path.join(__dirname, '..', '..', 'server', 'studio', 'land.mjs'));
  for (const layer of LAYERS) await act('3d_layers', { layer, on: true });
  await until(async () => (await page.locator('.three-layer input[data-layer="signs"]').isChecked()), 'all on');
  // Things of the other layers, pointed at from above.
  for (const [at, id] of [[[-30, 0, -40], 'grave0'], [[-90, 0, 60], 'camp0'], [[-85, 0, -85], 'cover0'], [[-54, 0, 2], 'p2']]) {
    await camera(page, [at[0], 25, at[2] + 0.1], [at[0], 0, at[2]]);
    await sleep(300);
    await clickAt(page, at);
    await until(async () => (await stateOf()).selected3d === id || (id === 'p2' && ['p2', 'p3', 'b0'].includes((await stateOf()).selected3d)), `pointed at ${id}`);
  }
  await camera(page, [-20, 110, 110], [-20, 0, -10]);
  await sleep(1500);
  await shot(page, 'studio-3d-land-layers.png');
});

test('water: the plane is the depth-aware shader, the water cells are not blue, and hidden water leaves plain land', async () => {
  // The strip of water (x -60 to -48) sunk 1.75 m under a level of -0.25 m, looked at from above.
  await act('3d_water', { level: -0.25, sink: true, depth: 1.75 });
  await camera(page, [-54, 14, -86], [-54, 0, -100]);
  await until(async () => {
    const w = (await stats(page)).land.water;
    return w.on && w.depthAware && w.level === -0.25;
  }, 'the water is on at -0.25, drawn by the depth shader');
  await sleep(500);
  const onBlue = await pixels(page, await canvasShot(page), BLUE);
  await shot(page, 'studio-3d-land-water.png');
  await act('3d_layers', { layer: 'water', on: false });
  await until(async () => !(await stats(page)).land.water.on, 'the water layer is off');
  await sleep(500);
  const offBlue = await pixels(page, await canvasShot(page), BLUE);
  // The old flat blue plane and blue ground cells made a clear patch of this blue; neither draws it now.
  assert.ok(onBlue.hits < 150, `no flat blue water with the layer on: ${JSON.stringify(onBlue)}`);
  assert.ok(offBlue.hits < 150, `no blue with the layer off: ${JSON.stringify(offBlue)}`);
  await act('3d_layers', { layer: 'water', on: true });
  await act('3d_water', { sink: false });
  await act('3d_water', { reset: true });
});

test('play mode walks the land and the circles stop the walker', async () => {
  for (const layer of ['minimap', 'art', 'edges', 'biomes']) await act('3d_layers', { layer, on: false });
  await act('3d_select', { id: '' });
  // Looking north at the trunk of p1: its circle is at -10,-12 with radius 0.5.
  await camera(page, [-10, 6, 0], [-10, 0, -8]);
  await page.locator('#three-play').click();
  await until(async () => (await stats(page)).playing && !(await stats(page)).frozen, 'playing');
  await page.keyboard.down('w');
  await sleep(2500);
  await page.keyboard.up('w');
  const [x, y, z] = (await stats(page)).player;
  assert.ok(Math.abs(x + 10) < 0.3 && Math.abs(y) < 0.3, `on the ground: ${x},${y},${z}`);
  assert.ok(z < -8.5 && z > -11.4, `stopped by the circle: ${z}`);
  await shot(page, 'studio-3d-land-play.png');
  await page.keyboard.press('t');
  await until(async () => (await stateOf()).selected3d === 'p1', 'T points at the tree');
  await page.locator('#three-play').click();
});

test('a phone: the land fills the width and a tap points', async () => {
  const phone = await h.open('phone', PHONE, { init: CSP });
  await act('3d_select', { id: '' });
  await enter3d(phone.page);
  await camera(phone.page, [10, 30, 14], [10, 0, -12]);
  await sleep(500);
  await clickAt(phone.page, [10, 4, -16]);
  await until(async () => (await stateOf()).selected3d === 'p0', 'a tap points at the house');
  assert.equal(await phone.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await shot(phone.page, 'studio-3d-land-phone.png');
  // The layers are in the left pane, opened from its Scene tab.
  await phone.page.locator('.studio-left-tab[data-pane="page"]').click();
  await phone.page.locator('.three-layer input[data-layer="bare"]').waitFor({ state: 'visible' });
  await shot(phone.page, 'studio-3d-land-phone-layers.png');
  assert.deepEqual(await phone.page.evaluate(() => window.__csp || []), []);
});

test('no page errors and nothing the page\'s policy refused', async () => {
  assert.deepEqual(await page.evaluate(() => window.__csp || []), []);
  assert.deepEqual(h.errors, []);
});
