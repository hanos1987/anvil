'use strict';
// Browser E2E test for Settings "Agents at once" per-carrier caps (1 to 20) and the Agents drawer queue UI.
// Run under virtual display + resource limits:
//   systemd-run --scope -p MemoryMax=6G -p CPUQuota=200% -- nice -n 15 \
//     xvfb-run -a -s '-screen 0 1280x900x24' node --test test/e2e/carrier-caps-ui.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const harness = require('./studio-harness');

const VIEW = { width: 1280, height: 820 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

let h;

before(async () => {
  h = await harness.start();
});

after(async () => {
  if (h) await h.close();
  assert.deepEqual(h.errors, [], 'no page errors');
});

test('Settings shows per-carrier "Agents at once" (1 to 20) and saves maxPerCarrier via PUT /api/settings', async () => {
  const { ctx, page } = await h.open('caps-settings', VIEW);
  try {
    await page.locator('#btn-menu').click();
    await page.locator('#btn-settings').click();
    await until(() => page.locator('#settings-carrier-caps').isVisible(), 'Agents at once grid visible in Settings');

    // Verify all 6 carrier inputs exist with min=1, max=20 and expected defaults.
    const vals = await page.evaluate(() => {
      const ids = ['claude', 'claude2', 'codex', 'agy', 'muse', 'opencode'];
      return Object.fromEntries(ids.map((k) => {
        const el = document.getElementById('set-cap-' + k);
        return [k, { val: Number(el.value), min: Number(el.min), max: Number(el.max) }];
      }));
    });
    assert.deepEqual(vals, {
      claude: { val: 4, min: 1, max: 20 },
      claude2: { val: 4, min: 1, max: 20 },
      codex: { val: 4, min: 1, max: 20 },
      agy: { val: 3, min: 1, max: 20 },
      muse: { val: 3, min: 1, max: 20 },
      opencode: { val: 2, min: 1, max: 20 },
    });

    // Change Claude to 8 and Codex to 6, click Save, verify PUT /api/settings received exact maxPerCarrier.
    await page.locator('#set-cap-claude').fill('8');
    await page.locator('#set-cap-codex').fill('6');
    const beforePuts = h.mock.seen.settingsPuts.length;
    await page.locator('.modal-actions .btn.primary').click();
    await until(() => h.mock.seen.settingsPuts.length > beforePuts, 'PUT /api/settings received');

    const sent = h.mock.seen.settingsPuts.at(-1);
    assert.deepEqual(sent.agents.maxPerCarrier, {
      claude: 8,
      claude2: 4,
      codex: 6,
      agy: 3,
      muse: 3,
      opencode: 2,
    });
  } finally {
    await ctx.close();
  }
});
