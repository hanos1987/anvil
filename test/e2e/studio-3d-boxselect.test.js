// Anvil Studio box select, 3D mode with a land open (a browser test, like studio-3d-land.test.js): the made-up land
// (test/land-fixture.js), the box select tool (key B or its button), real mouse drags over the trees. A drag picks what is
// inside the rectangle on the ground; shift adds, ctrl removes, a plain click points at one thing and clears the box. Then the
// PM's 3d_bulk moves the box selection. Screenshots go to reports/boxselect/ as the drag, the highlight and the move.
// The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-boxselect.test.js
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { writeLand, landData } = require('../land-fixture');

const SHOTS = path.join(__dirname, '..', '..', 'reports', 'boxselect');
const DESK = { width: 1600, height: 1000 };
const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
const CSP = "document.addEventListener('securitypolicyviolation', (e) => (window.__csp = window.__csp || []).push(e.violatedDirective + ' ' + e.blockedURI));";

// Rectangles on the ground, [x0, z0, x1, z1] in meters. The tree rows and columns sit 3.7 m (east) and 5.3 m (south) apart,
// so each edge is put halfway between two of them and no tree sits on a border.
const RECT_A = [45.5, 18, 53, 33.25]; // 2 columns x 3 rows: 6 trees
const RECT_B = [45.5, 38.55, 53, 49.15]; // 2 columns x 2 rows, to the south: 4 trees
const RECT_C = [45.5, 18, 53, 22.65]; // the first row of RECT_A: 2 trees, ctrl-dragged off the selection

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
const many = async () => [...(await stateOf()).selectedMany3d].sort();
const patch = () => JSON.parse(fs.readFileSync(path.join(dir, 'edits.json'), 'utf8')).ops;
const barText = (pg) => pg.locator('#three-sel-text').textContent();
const screenOf = (pg, point) => pg.evaluate((p) => window.A.studio3d.screenOf(p), point);
const camera = (pg, position, target) => pg.evaluate(([p, t]) => window.A.studio3d.setCamera(p, t), [position, target]);

// The trees and props, by id, whose ground spot is inside a rectangle (the land the fixture makes).
const propsIn = ([x0, z0, x1, z1]) => {
  const ids = landData().props.filter((p) => p.x >= x0 && p.x <= x1 && p.z >= z0 && p.z <= z1).map((p) => p.id);
  return ids.sort();
};

// The screen box that covers a rectangle on the ground, seen from above: the bounding box of its four corners.
async function screenBox(pg, [x0, z0, x1, z1]) {
  const corners = await Promise.all([[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map((c) => screenOf(pg, [c[0], 0, c[1]])));
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

// A real mouse drag over a ground rectangle. Keys held on the keyboard go with the mouse (shift, ctrl). The middle hook runs
// while the button is still down, so a screenshot can show the rubber band.
async function drag(pg, rect, middle = null) {
  const b = await screenBox(pg, rect);
  await pg.mouse.move(b.x0, b.y0);
  await pg.mouse.down();
  await pg.mouse.move(b.x1, b.y1, { steps: 10 });
  if (middle) await middle();
  await pg.mouse.up();
}

// Sets the box selection to what the rectangle covers, and waits until the page shows the same ids.
async function expectPicked(want, what) {
  await until(async () => JSON.stringify(await many()) === JSON.stringify(want), `${what}: ${JSON.stringify(want)}`);
  assert.deepEqual(await many(), want);
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start({ args: SWIFTSHADER });
  ({ page } = await h.open('desk', DESK, { init: CSP }));
  dir = path.join((await studio()).dataDir, 'lands', 'testland');
  writeLand(dir);
});

after(async () => {
  if (h) await h.close();
});

test('the box select tool drags a rectangle over the trees; the server lists the ids inside it', async () => {
  assert.equal(propsIn(RECT_A).length, 6);
  assert.equal(propsIn(RECT_B).length, 4);
  assert.equal(propsIn(RECT_C).length, 2);
  await act('3d_open_land', { name: 'testland' });
  await page.evaluate(() => window.A.studio.setMode('3d'));
  await page.locator('#three-viewport canvas').waitFor({ state: 'visible' });
  await until(async () => (await page.evaluate(() => window.A.studio3d.stats()))?.land.shown, 'the land is up');
  // B picks the tool, as the owner would.
  await page.keyboard.press('b');
  await until(async () => (await page.locator('[data-tool="box_select"]').getAttribute('aria-pressed')) === 'true', 'the box tool is on');
  // Straight down over the trees, a hair off vertical so the camera's up vector stays sane.
  await camera(page, [48, 70, 27.5], [48, 0, 27]);
  await sleep(500);

  const want = propsIn(RECT_A);
  await drag(page, RECT_A, () => shot(page, '01-rubber-band.png'));
  await expectPicked(want, 'the rectangle picks its trees');
  assert.equal(await page.locator('#three-sel-text').isVisible(), true);
  await until(async () => /^Box selection: 6 things/.test(await barText(page)), 'the bar counts the six');

  const text = await h.mock.studioAction('3d_get', {}, 'PM');
  assert.match(text.result, /Box selection: 6 things \(6 prop/, 'the text read says the same');
  await sleep(500);
  await shot(page, '02-selected.png');
});

test('shift-drag adds, ctrl-drag removes, and a plain click points at one thing and clears the box', async () => {
  await page.keyboard.down('Shift');
  await drag(page, RECT_B);
  await page.keyboard.up('Shift');
  await expectPicked([...propsIn(RECT_A), ...propsIn(RECT_B)].sort(), 'shift adds the four to the six');
  await until(async () => /^Box selection: 10 things/.test(await barText(page)), 'the bar counts ten');

  await page.keyboard.down('Control');
  await drag(page, RECT_C);
  await page.keyboard.up('Control');
  const left = [...propsIn(RECT_A), ...propsIn(RECT_B)].filter((id) => !propsIn(RECT_C).includes(id)).sort();
  await expectPicked(left, 'ctrl removes the two on the first row');
  await sleep(500);
  await shot(page, '03-added-and-removed.png');

  // A plain click on the house (not in the box): it is pointed at, and the box is cleared, as 3d_select does.
  await camera(page, [10, 30, 14], [10, 0, -12]);
  await sleep(500);
  const [x, y] = await screenOf(page, [10, 4, -16]);
  await page.mouse.click(x, y);
  await until(async () => (await stateOf()).selected3d === 'p0', 'a plain click points at the house');
  await expectPicked([], 'a plain click clears the box');
});

test('3d_bulk moves the box selection; the props moved and the highlight follows them', async () => {
  await camera(page, [48, 70, 27.5], [48, 0, 27]);
  await sleep(500);
  await page.keyboard.press('b');
  await drag(page, RECT_A);
  await expectPicked(propsIn(RECT_A), 'the rectangle picks its six again');

  const reply = await act('3d_bulk', { action: 'move', target: 'prop', ids: ['selection'], offset: [2, 0] });
  assert.match(reply, /Moved 6/);
  const moves = patch().filter((o) => o.op === 'move' && o.target === 'prop');
  assert.deepEqual(moves.map((o) => o.id).sort(), propsIn(RECT_A));
  for (const o of moves) assert.ok(Math.abs(o.to.x - o.x - 2) < 1e-6 && Math.abs(o.to.z - o.z) < 1e-6, JSON.stringify(o));
  // The box stays what it was picked as; the same six, now two metres east.
  assert.deepEqual(await many(), propsIn(RECT_A));
  await sleep(1000);
  await shot(page, '04-moved.png');
  await act('undo');
  await until(async () => patch().length === 0, 'the move is one undo step');
});

test('no page errors and nothing the page\'s policy refused', async () => {
  assert.deepEqual(await page.evaluate(() => window.__csp || []), []);
  assert.deepEqual(h.errors, []);
});
