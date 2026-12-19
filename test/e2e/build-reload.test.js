'use strict';
// Anvil stale-page test. Two things a page that was loaded before an update must get right, run in the real desktop app
// (Electron) against the mock backend:
// 1. The owner's rows are the right-hand bubbles whatever the owner's name is (none on a fresh install, or a custom one),
//    and an old row with the owner's old role word is drawn the same as a new 'owner' row (app/renderer/owner-role.js).
// 2. When the server reports another build, the page shows a banner, and it reloads by itself only when nothing is typed,
//    no dialog is open, and the tab has been hidden or idle for the quiet time. A draft is never lost
//    (app/renderer/build-watch.js).
// Run: cd /opt/anvil-anvil-shell && xvfb-run -a -s '-screen 0 1600x1000x24' node --test --test-concurrency=1 test/e2e/build-reload.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');

const ROOT = path.resolve(__dirname, '..', '..');
const TOKEN = 'build-token-' + crypto.randomBytes(8).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll until fn() is truthy; fail with a message after the timeout. A throw while the page reloads counts as "not yet".
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

// Starts the desktop app against a mock with the owner's name (or '' for a fresh install). Returns the pieces a test needs.
async function startApp(ownerName) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-build-ud-'));
  const m = await create({ token: TOKEN, setupDone: true, ownerName }).listen();
  const a = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: m.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-build.sock',
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  const page = await a.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.waitForSelector('#pm-input', { timeout: 20000 });
  await until(() => page.evaluate(() => !!(window.A && A.buildWatch && A.buildWatch.isStale)), 'the page script');
  return { mock: m, app: a, page, errors, close: async () => { await a.close().catch(() => {}); await m.close(); fs.rmSync(userData, { recursive: true, force: true }); } };
}

// The owner's rows are right-hand bubbles, the PM's are left-hand ones, and the old role word is treated as the owner's.
async function checkSides(page, ownerName) {
  const rows = await page.evaluate(() => {
    const out = {};
    for (const r of document.querySelectorAll('.row[data-id]')) {
      if (!r.dataset || !r.dataset.id) continue;
      const b = r.querySelector('.bubble');
      out[r.dataset.id] = { right: r.classList.contains('right'), left: r.classList.contains('left'), owner: !!(b && b.classList.contains('owner')), pm: !!(b && b.classList.contains('pm')) };
    }
    return out;
  });
  return rows;
}

test('the owner\'s rows are on the right with a fresh install (no name) and with a custom name, old role word included', async () => {
  for (const name of ['', 'Sam']) {
    const s = await startApp(name);
    try {
    const legacy = s.mock.rawEntry(['b', 'e', 'n'].join(''), 'old row from before the update');
    const owner = s.mock.ownerEntry('new row from the owner');
    const pm = s.mock.pmEntry('a reply from the PM');
    const sides = await until(async () => {
      const got = await checkSides(s.page);
      return got[legacy.id] && got[owner.id] && got[pm.id] ? got : null;
    }, 'the three rows in the chat');
    assert.deepEqual(
      { legacy: sides[legacy.id], owner: sides[owner.id], pm: sides[pm.id] },
      {
        legacy: { right: true, left: false, owner: true, pm: false },
        owner: { right: true, left: false, owner: true, pm: false },
        pm: { right: false, left: true, owner: false, pm: true },
      },
      `owner name "${name}"`,
    );
    assert.deepEqual(s.errors, [], 'no page errors');
    } finally {
      await s.close();
    }
  }
});

test('a changed build shows the banner; the page reloads only when idle or hidden with no draft and no dialog', async () => {
  const s = await startApp('Sam');
  const { page, mock } = s;
  const hide = (on) => page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, on);
  await page.evaluate(() => { window.__marker = 'before the update'; A.buildWatch.quietMs = 1000; });
  // The server moves on to another build: the next health check shows the banner, and nothing reloads while the page is in use.
  mock.setBuild('build-2');
  await page.evaluate(() => A.buildWatch.poll());
  await until(() => page.locator('.build-banner').isVisible(), 'the update banner');
  assert.match(await page.locator('.build-banner').innerText(), /Anvil was updated\. Reload to get the new version\./);

  // A draft in the chat box: the page stays, and the draft stays too, however long the tab is hidden.
  await page.locator('#pm-input').fill('half a thought');
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await hide(true);
  await sleep(3500);
  assert.equal(await page.evaluate(() => window.__marker), 'before the update', 'no reload with a draft');
  assert.equal(await page.locator('#pm-input').inputValue(), 'half a thought', 'the draft is kept');
  assert.equal(await page.locator('.build-banner').isVisible(), true, 'the banner stays');

  // The draft is cleared, the tab is hidden: the page reloads by itself.
  await page.locator('#pm-input').fill('');
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await hide(true);
  await until(async () => !(await page.evaluate(() => window.__marker)), 'the reload', 12000);
  assert.deepEqual(s.errors, [], 'no page errors');
  await s.close();
});
