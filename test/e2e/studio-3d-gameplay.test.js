// Anvil Studio 3D mode, the gameplay markers of a land (part of npm run e2e): the fixture's gameplay.json (test/land-fixture.js) drawn
// as one icon mesh a category, toggled from the layer list, picked by a click, labelled on hover, zones drawn translucent, and moved
// by the PM with undo. The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-gameplay.test.js
// Screenshots go to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-gameplay-*.png.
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
const CATEGORIES = ['npc', 'interact', 'spawn', 'trigger', 'event', 'pickup', 'spawnpoint', 'boss', 'quest', 'shop', 'other'];
// The colours in studio-3d-land.js MARKER_STYLE (npc and trigger here).
const GREEN = [0x5c, 0xf2, 0x7a];
const PURPLE = [0xd0, 0x5c, 0xff];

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
const stats = (pg) => pg.evaluate(() => window.A.studio3d.stats());
const markerStats = (pg) => pg.evaluate(() => window.A.studio3d.markerStats());
const markerScreen = (pg, id) => pg.evaluate((i) => window.A.studio3d.markerScreen(i), id);
const screenOf = (pg, point) => pg.evaluate((p) => window.A.studio3d.screenOf(p), point);
const heightOf = (pg, x, z) => pg.evaluate(([px, pz]) => window.A.studio3d.landHeight(px, pz), [x, z]);
const camera = (pg, position, target) => pg.evaluate(([p, t]) => window.A.studio3d.setCamera(p, t), [position, target]);
const barText = (pg) => pg.locator('#three-sel-text').textContent();
const canvasBox = (pg) => pg.locator('#three-viewport canvas').boundingBox();
const canvasShot = async (pg) => 'data:image/png;base64,' + (await pg.locator('#three-viewport canvas').screenshot()).toString('base64');

// Pixels of the picture within tol (in RGB distance) of a colour.
function colourPixels(pg, dataUrl, rgb, tol) {
  return pg.evaluate(([url, want, t]) => new Promise((resolve, reject) => {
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
        const dr = d[i] - want[0];
        const dg = d[i + 1] - want[1];
        const db = d[i + 2] - want[2];
        if (dr * dr + dg * dg + db * db <= t * t) hits++;
      }
      resolve(hits);
    };
    img.onerror = () => reject(new Error('not a picture'));
    img.src = url;
  }), [dataUrl, rgb, tol]);
}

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
  dir = path.join((await studio()).dataDir, 'lands', 'testland');
  writeLand(dir, { gameplay: true });
});

after(async () => {
  if (h) await h.close();
});

test('the land opens with its markers: every category drawn once, each with a layer toggle in the left pane', async () => {
  await act('3d_open_land', { name: 'testland' });
  for (const cat of CATEGORIES) await act('3d_layers', { layer: `gp_${cat}`, on: true });
  await enter3d(page);
  await until(async () => Object.keys((await markerStats(page)).drawn).length === CATEGORIES.length, 'every category is drawn');
  const s = await markerStats(page);
  assert.deepEqual(s.drawn, Object.fromEntries(CATEGORIES.map((c) => [c, 1])));
  assert.equal(await page.locator('.three-layer input[data-layer^="gp_"]').count(), CATEGORIES.length);
  assert.equal(await page.locator('.three-layer input[data-layer="gp_npc"]').isChecked(), true);
  await shot(page, 'studio-3d-gameplay-overview.png');
});

test('a category layer off takes its drawing away, and on puts it back; its colour leaves the picture', async () => {
  await camera(page, [10, 60, -15.99], [10, 0, -16]);
  await until(async () => (await colourPixels(page, await canvasShot(page), GREEN, 40)) > 30, 'Mara is drawn in her colour');
  await act('3d_layers', { layer: 'gp_npc', on: false });
  await until(async () => !('npc' in (await markerStats(page)).drawn), 'the npc drawing is gone');
  await sleep(300);
  assert.ok((await colourPixels(page, await canvasShot(page), GREEN, 40)) < 5, 'no npc colour with the layer off');
  await act('3d_layers', { layer: 'gp_npc', on: true });
  await until(async () => (await markerStats(page)).drawn.npc === 1, 'the npc drawing is back');
  await until(async () => (await colourPixels(page, await canvasShot(page), GREEN, 40)) > 30, 'the npc colour is back');
});

test('Morgan clicks Mara on her icon: the marker is what he points at, and the bar names her', async () => {
  const [x, y] = await markerScreen(page, 'npc_mara');
  await page.mouse.click(x, y);
  await until(async () => (await stateOf()).selected3d === 'm:npc_mara', 'pointed at Mara');
  await until(async () => /Mara/.test(await barText(page)), 'the bar says Mara');
});

test('hovering the icon names it in a label by the pointer; leaving hides it', async () => {
  const [x, y] = await markerScreen(page, 'npc_mara');
  await page.mouse.move(x, y);
  await until(async () => (await markerStats(page)).hover === 'npc_mara', 'hover over Mara');
  await until(async () => (await page.locator('#three-viewport .three-tip').innerText()).includes('Mara the baker'), 'the label names her');
  assert.match(await page.locator('#three-viewport .three-tip').innerText(), /NPCs/);
  await page.mouse.move(5, 5);
  await until(async () => (await markerStats(page)).hover === null && (await page.locator('#three-viewport .three-tip').isHidden()), 'the label goes');
});

test('the trigger zone is a translucent fill of its colour inside its polygon; the layer off takes it away', async () => {
  await camera(page, [0, 60, 30.01], [0, 0, 30]);
  await sleep(300);
  const box = await canvasBox(page);
  const [sx, sy] = await screenOf(page, [0, await heightOf(page, 0, 30), 30]);
  const at = [sx - box.x, sy - box.y];
  const on = await meanAt(page, await canvasShot(page), at[0], at[1], 12);
  await act('3d_layers', { layer: 'gp_trigger', on: false });
  await until(async () => !('trigger' in (await markerStats(page)).drawn), 'the trigger drawing is gone');
  await sleep(300);
  const off = await meanAt(page, await canvasShot(page), at[0], at[1], 12);
  await act('3d_layers', { layer: 'gp_trigger', on: true });
  await until(async () => (await markerStats(page)).drawn.trigger === 1, 'the trigger drawing is back');
  // Purple over the ground shifts the blue above the green by a lot; off, the ground is as it was.
  const shift = (on[2] - on[1]) - (off[2] - off[1]);
  assert.ok(shift > 25, `blue over green inside the zone: on ${on} off ${off}`);
  const tint = Math.hypot(on[0] - PURPLE[0], on[1] - PURPLE[1], on[2] - PURPLE[2]);
  assert.ok(tint > 40, `the zone is translucent, not solid purple: ${on}`);
  await shot(page, 'studio-3d-gameplay-zone.png');
});

test('the PM moves Mara; undo puts her back where she was', async () => {
  await camera(page, [10, 60, -15.99], [10, 0, -16]);
  await sleep(300);
  const from = await markerScreen(page, 'npc_mara');
  await act('3d_marker_edit', { action: 'move', id: 'npc_mara', x: 20, z: -16 });
  await until(async () => Math.abs((await markerScreen(page, 'npc_mara'))[0] - from[0]) > 5, 'Mara moved on the screen');
  await act('undo');
  await until(async () => {
    const now = await markerScreen(page, 'npc_mara');
    return Math.abs(now[0] - from[0]) < 1 && Math.abs(now[1] - from[1]) < 1;
  }, 'undo put Mara back');
});

test('a three-quarter view over the fixture village, every category on', async () => {
  await camera(page, [-10, 30, 6], [10, 0, -14]);
  await sleep(500);
  await shot(page, 'studio-3d-gameplay-village.png');
});

test('no page errors and nothing the page\'s policy refused', async () => {
  assert.deepEqual(await page.evaluate(() => window.__csp || []), []);
  assert.deepEqual(h.errors, []);
});
