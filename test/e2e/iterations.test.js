'use strict';
// The live Iteration Viewer, end to end (part of npm run e2e): the Views mode in the Studio switcher (two halves at the same
// height, no PM chat, no left pane), a new picture swapping in on its own, the strip and "Back to latest", the viewer dropdown
// (an empty viewer and its "No iteration yet"), the full-size view, the chat coming back when Views is left, and the pop-out
// page (iterations.html) with no PM. The browser chain is the one studio.test.js uses (studio-harness.js): Chromium -> nginx
// stand-in -> the real gateway -> the mock backend, which runs the real server/iterations.js on a folder this test fills.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/iterations.test.js
// Screenshots go to /tmp/anvil-e2e/iterations-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { start } = require('./studio-harness');
const { clickMode } = require('./mode-tabs');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };

let h, desk;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 12000) {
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

// A plain RGBA PNG of w x h in one color, made here (no fixture file). Each picture gets its own size, so the test can tell them apart.
function makePng(w, h, [r, g, b, a = 255]) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set([r, g, b, a], 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Writes a picture into the folder, with an mtime that puts it in order (seconds after the epoch).
function picture(file, w, t) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, makePng(w, 60, [40, 90, 160]));
  fs.utimesSync(file, t, t);
}

const cap = (pg, which) => pg.locator(`.iter-${which} .iter-cap-name`).innerText();
const counter = (pg) => pg.locator('.iter-counter').innerText();
const rectOf = (pg, sel) => pg.locator(sel).boundingBox();

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  desk = await h.open('desk', DESK);
  // The Canyon viewer on a folder the test fills: the reference, and two iterations (the newest is the live one).
  const folder = path.join(h.mock.iterRoot, 'canyon');
  picture(path.join(folder, 'target.png'), 320, 1000);
  picture(path.join(folder, 'after1.png'), 200, 1001);
  picture(path.join(folder, 'after2.png'), 240, 1002);
  h.mock.iterations.set({ name: 'Canyon', reference_path: path.join(folder, 'target.png'), watch_glob: `${folder}/{after*.png,pass*.png}` });
});
after(async () => {
  if (h) await h.close();
});

test('Views shows the reference and the latest iteration side by side, with no PM chat and no left pane', async () => {
  const pg = desk.page;
  await clickMode(pg, 'views');
  await pg.locator('#studio-views .iter-pair').waitFor({ state: 'visible', timeout: 15000 });
  await until(async () => (await cap(pg, 'new')) === 'after2.png', 'the latest iteration is on the right');
  assert.equal(await cap(pg, 'ref'), 'target.png', 'the reference is on the left');
  assert.equal(await counter(pg), 'Iteration 2 of 2 · live');

  // Side by side, the same height, the left half on the left.
  const ref = await rectOf(pg, '.iter-ref');
  const cur = await rectOf(pg, '.iter-new');
  assert.ok(ref.x < cur.x, 'the reference is on the left');
  assert.ok(Math.abs(ref.height - cur.height) < 2, 'the halves are the same height');
  assert.ok(Math.abs(ref.width - cur.width) < 2, 'the halves are the same width');

  // No PM dock, no left pane, no toolbar and no Media strip: the workspace has only the viewer.
  assert.equal(await pg.evaluate(() => document.getElementById('studio').contains(document.getElementById('view-pm'))), false, 'the PM chat is not docked');
  assert.equal(await pg.locator('.studio-left').isVisible(), false, 'no left pane');
  assert.equal(await pg.locator('.studio-toolbar').isVisible(), false, 'no toolbar');
  assert.equal(await pg.locator('#studio-media-head').isVisible(), false, 'no Media strip');
  assert.equal(await pg.locator('.iter-popout').isVisible(), true, 'the Pop out button is there');
  await shot(pg, 'iterations-01-views.png');

  // A narrow phone (820 px and less): the reference stacks above the latest iteration, both still the same width.
  await pg.setViewportSize({ width: 390, height: 844 });
  await until(async () => {
    const r = await rectOf(pg, '.iter-ref');
    const c = await rectOf(pg, '.iter-new');
    return r && c && r.y < c.y && Math.abs(r.x - c.x) < 2;
  }, 'the halves stack on a phone');
  assert.ok(Math.abs((await rectOf(pg, '.iter-ref')).width - (await rectOf(pg, '.iter-new')).width) < 2, 'same width when stacked');
  await shot(pg, 'iterations-01b-phone.png');
  await pg.setViewportSize(DESK);
  await until(async () => (await rectOf(pg, '.iter-new')).x > (await rectOf(pg, '.iter-ref')).x, 'side by side again on desktop');
});

test('a newer picture swaps in on its own, and the strip goes back to the live one', async () => {
  const pg = desk.page;
  picture(path.join(h.mock.iterRoot, 'canyon', 'after3.png'), 260, Math.floor(Date.now() / 1000) + 5);
  await until(async () => (await cap(pg, 'new')) === 'after3.png', 'after3 swaps in on the right');
  assert.equal(await counter(pg), 'Iteration 3 of 3 · live');
  const names = await pg.locator('.iter-thumb').evaluateAll((els) => els.map((e) => e.dataset.name));
  assert.deepEqual(names, ['after1.png', 'after2.png', 'after3.png'], 'the strip lists them in order');
});

test('a click on an earlier iteration shows it on the right and stays there while newer ones arrive', async () => {
  const pg = desk.page;
  await pg.locator('.iter-thumb[data-name="after1.png"]').click();
  await until(async () => (await cap(pg, 'new')) === 'after1.png', 'after1 is shown');
  assert.equal(await counter(pg), 'Iteration 1 of 3');
  assert.equal(await pg.locator('.iter-latest').isVisible(), true, 'Back to latest shows');
  // A new picture arrives while viewing an old one: the view stays put.
  picture(path.join(h.mock.iterRoot, 'canyon', 'after4.png'), 280, Math.floor(Date.now() / 1000) + 9);
  await until(async () => (await counter(pg)).includes('of 4'), 'the count reaches 4');
  await sleep(2500);
  assert.equal(await cap(pg, 'new'), 'after1.png', 'still on the iteration Morgan picked');
  await pg.locator('.iter-latest').click();
  await until(async () => (await cap(pg, 'new')) === 'after4.png', 'back to the latest');
  assert.equal(await pg.locator('.iter-latest').isVisible(), false);
});

test('the full-size view opens from either half and closes with Escape', async () => {
  const pg = desk.page;
  await pg.locator('.iter-ref .iter-zoom').click();
  assert.equal(await pg.locator('.iter-full').isVisible(), true, 'the reference opens full size');
  await pg.keyboard.press('Escape');
  assert.equal(await pg.locator('.iter-full').isVisible(), false, 'Escape closes it');
  await pg.locator('.iter-new .iter-zoom').click();
  assert.equal(await pg.locator('.iter-full').isVisible(), true, 'the latest opens full size');
  await pg.locator('.iter-full').click();
  assert.equal(await pg.locator('.iter-full').isVisible(), false, 'a click closes it');
});

test('the dropdown picks another viewer, and an empty viewer says No iteration yet; the choice is remembered', async () => {
  const pg = desk.page;
  const folder = path.join(h.mock.iterRoot, 'brind');
  picture(path.join(folder, 'target.png'), 300, 1000);
  h.mock.iterations.set({ name: 'Millbrook', reference_path: path.join(folder, 'target.png'), watch_glob: `${folder}/{after*.png,pass*.png}` });
  await pg.locator('.iter-select').selectOption('millbrook');
  await until(async () => (await cap(pg, 'ref')) === 'target.png' && (await counter(pg)) === 'No iteration yet', 'the empty viewer shows');
  assert.match(await pg.locator('.iter-new .iter-empty').innerText(), /No iteration yet/);
  assert.equal(await pg.evaluate(() => localStorage.getItem('anvil.iterations.viewer')), '"millbrook"', 'the choice is remembered on this device');
  await pg.locator('.iter-select').selectOption('canyon');
  await until(async () => (await cap(pg, 'new')) === 'after4.png', 'Canyon again');
  await shot(pg, 'iterations-02-dropdown.png');
});

test('leaving Views brings the PM chat back beside the workspace of another mode, and Home gets its tabs back', async () => {
  const pg = desk.page;
  await pg.evaluate(() => window.A.studio.setMode('web'));
  await pg.locator('#studio-body').waitFor({ state: 'visible' });
  assert.equal(await pg.evaluate(() => document.getElementById('studio').contains(document.getElementById('view-pm'))), true, 'the PM chat is docked in Web mode');
  await pg.evaluate(() => window.A.studio.setMode('home'));
  await pg.locator('#main').waitFor({ state: 'visible' });
  assert.equal(await pg.locator('#studio').isVisible(), false, 'the workspace is gone on Home');
});

test('the pop-out page shows one viewer with no PM, no Pop out button and the same picture', async () => {
  const pg = desk.page;
  const page = await desk.page.context().newPage();
  try {
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.goto(new URL('iterations.html?view=canyon', pg.url()).href);
    await until(async () => (await page.locator('.iter-new .iter-cap-name').innerText()) === 'after4.png', 'the pop-out shows the latest picture');
    assert.equal(await page.locator('.iter-pair').isVisible(), true);
    assert.equal(await page.locator('#view-pm').count(), 0, 'no PM chat on the pop-out page');
    assert.equal(await page.locator('.iter-popout').count(), 0, 'no Pop out button on the pop-out page');
    assert.equal(await page.evaluate(() => document.querySelector('meta[name="anvil-web"]') !== null), true, 'the page has the token meta');
    await shot(page, 'iterations-03-popout.png');
  } finally {
    await page.close();
  }
});
