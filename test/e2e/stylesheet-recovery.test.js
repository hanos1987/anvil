'use strict';
// Regression test for missing/failed stylesheet recovery (e.g. studio.css failing transiently during
// an anvil-web restart or network blip): verifies the mode switcher at 960 px wide in both a clean
// browser and one holding an older version that reloads after an update, and confirms the page
// recovers a failed stylesheet automatically without requiring a manual refresh.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const harness = require('./studio-harness');

const VIEW_960 = { width: 960, height: 700 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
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

test('clean browser at 960 px: studio.css loads whole and Studios opens as a floating dropdown', async () => {
  const { ctx, page } = await h.open('clean-960', VIEW_960);
  try {
    const state = await page.evaluate(() => {
      const link = document.querySelector('link[rel="stylesheet"][href*="studio.css"]');
      const tabs = document.querySelector('#mode-tabs');
      const btn = document.querySelector('#studios-btn');
      const menu = document.querySelector('#studios-menu');
      return {
        loaded: !!(link && link.sheet && link.sheet.cssRules.length > 0),
        tabsRadius: getComputedStyle(tabs).borderRadius,
        btnBorder: getComputedStyle(btn).borderTopWidth,
        menuDisplay: getComputedStyle(menu).display,
      };
    });
    assert.equal(state.loaded, true, 'studio.css loaded with rules');
    assert.equal(state.tabsRadius, '999px', 'mode switcher has pill styling');
    assert.equal(state.btnBorder, '0px', 'Studios button is styled (not native 2px border)');
    assert.equal(state.menuDisplay, 'none', 'Studios menu starts hidden');

    await page.locator('#studios-btn').click();
    const open = await page.evaluate(() => {
      const menu = document.querySelector('#studios-menu');
      const s = getComputedStyle(menu);
      return { display: s.display, position: s.position, flexDirection: s.flexDirection };
    });
    assert.equal(open.display, 'flex');
    assert.equal(open.position, 'absolute', 'Studios opens as a floating dropdown');
    assert.equal(open.flexDirection, 'column', 'Studios items stack vertically in the dropdown');
  } finally {
    await ctx.close();
  }
});

test('browser holding old version reloads during update/restart when studio.css fails once at 960 px: page recovers studio.css automatically', async () => {
  const { ctx, page } = await h.open('recover-960', VIEW_960, {
    init: () => { window.__ANVIL_CSS_RETRY_MS = 120; },
  });
  try {
    // Browser first holds the previous version (cached static files from before the update).
    assert.equal(await page.evaluate(() => {
      const l = document.querySelector('link[rel="stylesheet"][href*="studio.css"]');
      return !!(l && l.sheet && l.sheet.cssRules.length > 0);
    }), true, 'initial version loaded cleanly');

    // Simulate an update/restart reload where the first studio.css fetch returns 502 (gateway restarting)
    // and subsequent requests succeed.
    let studioHits = 0;
    await page.route('**/studio.css*', (route) => {
      studioHits += 1;
      if (studioHits === 1) {
        return route.fulfill({ status: 502, contentType: 'text/plain', body: 'Bad Gateway' });
      }
      return route.continue();
    });

    // Reload as happens after an update (buildWatch reload or user refresh).
    await page.reload({ waitUntil: 'load' });
    await page.locator('#project-list .proj').first().waitFor({ state: 'attached' });

    // The page must automatically retry and recover studio.css without a manual refresh.
    await until(() => page.evaluate(() => {
      const l = document.querySelector('link[rel="stylesheet"][href*="studio.css"]');
      return !!(l && l.sheet && l.sheet.cssRules.length > 0);
    }), 'studio.css recovered automatically after 502', 4000);
    assert.ok(studioHits >= 2, `studio.css was retried (hits=${studioHits})`);

    // Verify mode switcher and Studios dropdown look and behave properly at 960 px.
    const tabsRadius = await page.evaluate(() => getComputedStyle(document.querySelector('#mode-tabs')).borderRadius);
    const btnBorder = await page.evaluate(() => getComputedStyle(document.querySelector('#studios-btn')).borderTopWidth);
    assert.equal(tabsRadius, '999px', 'mode switcher pill recovered');
    assert.equal(btnBorder, '0px', 'Studios button styling recovered');

    await page.locator('#studios-btn').click();
    const open = await page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('#studios-menu'));
      return { display: s.display, position: s.position, flexDirection: s.flexDirection };
    });
    assert.equal(open.display, 'flex');
    assert.equal(open.position, 'absolute', 'Studios dropdown floats properly after recovery');
    assert.equal(open.flexDirection, 'column', 'Studios dropdown stacks vertically after recovery');
  } finally {
    await ctx.close();
  }
});
