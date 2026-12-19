// Anvil Studio 3D mode, the PM's window check (3d_window_check) on a real page (part of the studio e2e runs): a land reopened with
// its water on and a basin dug in the ground (packed terrain, as studio-3d-land-packed.test.js). The window's own readings must agree
// with the server's data; a window whose heights are moved on purpose is flagged MISMATCH; rebuild: true repairs it. A made-up
// snapshot (test/land-fixture.js). The browser chain is the one studio.test.js uses (studio-harness.js). WebGL is SwiftShader, on the CPU.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-3d-window-check.test.js
// The report text of the run is written to $ANVIL_SHOTS (default /tmp/anvil-e2e) as studio-3d-window-check-report.txt.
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

// The basin as in studio-3d-land-packed.test.js: a dip in the plains centred at (-20, -90), 3 m deep, height points 2 m apart.
const GRID = 121;
const CENTRE = { x: -20, z: -90 };
const CELL = { ix: (CENTRE.x + 120) / 2, iz: (CENTRE.z + 120) / 2 };
const RADIUS = 5.5;
const BASIN_CM = -300;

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

async function enter3d(pg) {
  await pg.evaluate(() => window.A.studio.setMode('3d'));
  await pg.locator('#three-viewport canvas').waitFor({ state: 'visible' });
  await until(async () => (await stats(pg))?.land.shown && (await pg.locator('#three-progress').isHidden()), 'the land is up');
}

// The sample lines of a report: "  x, z: height ..." (the points, server first).
const sampleLines = (text) => text.split('\n').filter((l) => /^  -?\d/.test(l) && l.includes(' height ') && l.includes(' / '));
const tileLines = (text) => text.split('\n').filter((l) => /^  r\d c\d /.test(l));
const report = async (input) => {
  const text = await act('3d_window_check', input);
  fs.appendFileSync(path.join(SHOTS, 'studio-3d-window-check-report.txt'), `--- ${JSON.stringify(input)}\n${text}\n\n`);
  return text;
};

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.rmSync(path.join(SHOTS, 'studio-3d-window-check-report.txt'), { force: true });
  h = await start({ args: SWIFTSHADER });
  ({ page } = await h.open('desk', DESK, { init: CSP }));
  const { dataDir } = await h.mock.studio();
  const dir = path.join(dataDir, 'lands', 'testland');
  writeLand(dir);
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
  await enter3d(page);
});

after(async () => {
  if (h) await h.close();
});

test('the window agrees with the server: GPU named, a row per tile, no MISMATCH, the pairs the same', async () => {
  const text = await report({});
  assert.match(text, /^Renderer: .+ \(.+\) · GL /m, text);
  assert.doesNotMatch(text, /Renderer: null/);
  const tiles = await page.evaluate(() => window.A.studio3d.windowCheck({ points: [], tiles: true }).tiles.length);
  assert.equal(tiles, 4, 'the 240 m land is four tiles');
  assert.equal(tileLines(text).length, tiles, text);
  assert.equal(sampleLines(text).length, 5, 'four corners inside and the centre');
  assert.equal(sampleLines(text).filter((l) => l.includes('MISMATCH')).length, 0, text);
  assert.match(text, /Points: 0 MISMATCH of 5\./, text);
  const pairs = text.match(/Summary: server has (\d+) terrain pairs, the window applied (\d+)\./);
  assert.ok(pairs, text);
  assert.ok(Number(pairs[1]) > 50, `the basin has ${pairs[1]} pairs`);
  assert.equal(pairs[1], pairs[2]);
});

test('a window whose heights are moved on purpose is flagged; rebuild: true repairs it', async () => {
  const moved = await page.evaluate(([x, z]) => window.A.studio3d.__corruptHeights(x, z, 100), [0, 0]);
  assert.ok(moved > 50, `${moved} samples moved`);
  const bad = await report({});
  const centre = sampleLines(bad).find((l) => l.startsWith('  0.00, 0.00:'));
  assert.ok(centre, bad);
  assert.match(centre, /MISMATCH: height/, bad);
  assert.match(bad, /drawn mesh 1\.00 m off its heights/, bad);
  assert.match(bad, /r0 c0 .*FLAG/, bad);

  const fixed = await report({ rebuild: true });
  assert.match(fixed, /rebuilt first in [\d.]+ ms/, fixed);
  assert.equal(sampleLines(fixed).filter((l) => l.includes('MISMATCH')).length, 0, fixed);
  assert.doesNotMatch(fixed, /drawn mesh/, fixed);
  assert.match(fixed, /Points: 0 MISMATCH of 5\./, fixed);
});
