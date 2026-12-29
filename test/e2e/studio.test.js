'use strict';
// Anvil Studio modes end-to-end test (part of npm run e2e): the mode switcher in the top bar, the Studio workspace that takes
// #main's place in every mode but Home, and the Project Manager chat docked beside it (the same PM view, moved by docchat.js).
// The browser chain is the one docs.test.js uses (studio-harness.js): Chromium -> nginx stand-in -> the real gateway -> the mock
// backend. Desktop at 1280x900, phone at 390x844.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio.test.js
// Screenshots go to /tmp/anvil-e2e/studio-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { clickMode } = require('./mode-tabs');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const SEED_TITLE = 'Getting started';
const MODES = [['home', 'Home'], ['web', 'Web'], ['image', 'Image'], ['3d', '3D'], ['views', 'Views']];

let h, desk, deskPage;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy; fail with a message after the timeout. A throw counts as not yet.
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });

// Where things are: the mode, whether #main and #studio show, and where the PM view sits.
const where = (pg) => pg.evaluate(() => {
  const pm = document.getElementById('view-pm');
  const shown = (el) => !!el && !el.classList.contains('hidden') && el.getClientRects().length > 0;
  return {
    mode: window.A.studio.mode,
    main: shown(document.getElementById('main')),
    studio: shown(document.getElementById('studio')),
    pmInStudio: document.getElementById('studio').contains(pm),
    pmInViews: pm.parentNode === document.getElementById('views'),
    pmDoc: (pm.closest('.doc-view') || {}).dataset ? pm.closest('.doc-view').dataset.doc : null,
    pmShown: shown(pm),
    activeTab: window.A.tabs.activeId,
    saved: localStorage.getItem('anvil.studio.mode'),
  };
});
// On a phone the mode is picked from the select at the top of the drawer, which closes when a mode is picked.
async function selectViaDrawer(pg, id) {
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
  await pg.locator('#drawer-mode-select').selectOption(id);
  await pg.locator('#drawer').waitFor({ state: 'hidden' });
}
// Shows every pill in the top bar (as unread.js and pins.js do when there is something to show) and measures the bar: its
// height, and whether the left group still ends before the usage strip and the window's edge. The pills are hidden again after.
// The usage strip fits its items again a moment after the bar changes (usage.js, on a resize), so the measure waits for that.
const barWithPills = async (pg) => {
  await pg.evaluate(() => {
    const bar = document.getElementById('topbar');
    for (const id of ['attention-pill', 'unread-pill', 'unread-allread', 'pins-pill']) document.getElementById(id).classList.remove('hidden');
    document.getElementById('attention-count').textContent = '2';
    document.getElementById('unread-count').textContent = '12';
    document.getElementById('pins-count').textContent = '3';
    bar.classList.add('has-pills', 'has-pins');
  });
  await sleep(600);
  return pg.evaluate(() => {
  const bar = document.getElementById('topbar');
  const pills = ['attention-pill', 'unread-pill', 'unread-allread', 'pins-pill'].map((id) => document.getElementById(id));
  const r = (el) => el.getBoundingClientRect();
  const left = r(bar.querySelector('.top-left'));
  const strip = r(document.getElementById('usage-strip'));
  const sw = r(document.getElementById('mode-switch'));
  const menu = r(document.getElementById('btn-menu'));
  const out = {
    height: r(bar).height,
    leftEnd: left.right,
    stripStart: strip.width > 0 && strip.top < left.bottom && strip.bottom > left.top ? strip.left : Infinity,
    win: window.innerWidth,
    switchShown: sw.width > 0,
    pillMids: pills.map((p) => Math.round(r(p).top + r(p).height / 2)),
    menuMid: Math.round(menu.top + menu.height / 2),
  };
  // The first AI provider in the strip keeps its whole width beside the switcher and the pills.
  const first = document.querySelector('#usage-strip .usage-seg.usage-first');
  out.firstWhole = !first || r(first).right <= strip.right + 0.5;
  out.first = first ? [r(first).left, r(first).right, strip.left, strip.right] : null;
  for (const p of pills) p.classList.add('hidden');
  bar.classList.remove('has-pills', 'has-pins');
  return out;
  });
};
function assertFits(m, label) {
  assert.ok(m.leftEnd <= m.win, `${label}: the left group ends inside the window (${m.leftEnd} > ${m.win})`);
  assert.ok(m.leftEnd <= m.stripStart + 1, `${label}: the left group ends before the usage strip (${m.leftEnd} > ${m.stripStart})`);
  for (const t of m.pillMids) assert.ok(Math.abs(t - m.menuMid) <= 3, `${label}: the pills are on the menu button's row`);
  assert.ok(m.firstWhole, `${label}: the first AI provider is cut off (${JSON.stringify(m.first)})`);
}
async function seedId(pg) {
  return pg.evaluate((title) => {
    const card = [...document.querySelectorAll('#doc-list .doc-card')].find((c) => c.querySelector('.doc-card-title').textContent.trim() === title);
    return card ? card.dataset.doc : null;
  }, SEED_TITLE);
}
const drawerShown = (pg) => pg.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDocFromDrawer(pg, id) {
  if (!(await drawerShown(pg))) {
    await pg.locator('#btn-menu').click();
    await pg.locator('#drawer').waitFor({ state: 'visible' });
  }
  await pg.locator(`#doc-list .doc-card[data-doc="${id}"]`).click();
  await until(async () => (await pg.locator(`.doc-view[data-doc="${id}"] .ProseMirror > *`).count()) > 0, 'doc sheet loaded', 15000);
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  desk = await h.open('desk', DESK);
  deskPage = desk.page;
});

after(async () => {
  if (h) await h.close();
});

test('the switcher shows Home and Studios on one row beside the wordmark, Home on', async () => {
  const pg = deskPage;
  // The bar: Home and the Studios button. The Studios modes are in its menu (closed).
  const tabs = pg.locator('#mode-tabs > *');
  assert.deepEqual(await tabs.allTextContents(), ['Home', 'Studios']);
  assert.deepEqual(await pg.locator('#mode-switch .mode-tab[data-mode]').evaluateAll((els) => els.map((e) => e.dataset.mode)), MODES.map((m) => m[0]));
  assert.ok(!(await pg.locator('#studios-menu').isVisible()), 'the Studios menu starts closed');
  assert.equal(await pg.locator('#mode-tabs').getAttribute('role'), 'tablist');
  assert.equal(await pg.locator('#mode-tabs .mode-tab[data-mode="home"]').getAttribute('aria-selected'), 'true');
  assert.ok(await pg.locator('#mode-tabs').isVisible(), 'the segmented row shows on a desktop');
  assert.equal(await pg.locator('#mode-select').count(), 0, 'the top bar has no select (the drawer has the phone\'s)');
  assert.ok(!(await pg.locator('#drawer-mode-select').isVisible()), 'the drawer\'s select is hidden on a desktop');
  // Right after the wordmark, in the top bar's left group, with every mode on one line and inside the bar.
  const fit = await pg.evaluate(() => {
    const sw = document.getElementById('mode-switch');
    const r = (el) => el.getBoundingClientRect();
    const tops = [...document.querySelectorAll('#mode-tabs > *')].map((t) => Math.round(r(t).top));
    return {
      afterWordmark: document.getElementById('wordmark').nextElementSibling === sw,
      oneLine: new Set(tops).size === 1,
      inside: r(sw).right <= r(document.getElementById('topbar')).right && r(sw).bottom <= r(document.getElementById('topbar')).bottom,
      height: r(document.getElementById('mode-tabs')).height,
      bar: r(document.getElementById('topbar')).height,
    };
  });
  assert.ok(fit.afterWordmark, 'the switcher sits right after the wordmark');
  assert.ok(fit.oneLine, 'the modes are on one line');
  assert.ok(fit.inside, 'the switcher is inside the top bar');
  assert.ok(fit.height < 40, `the switcher is one row (${fit.height} px)`);
  assert.ok(fit.bar <= 72, `the top bar keeps its two thin rows (${fit.bar} px)`);
  const withPills = await barWithPills(pg);
  assertFits(withPills, '1280 px with every pill');
  assert.ok(withPills.switchShown, 'the switcher stays beside the pills on a desktop');
  assert.equal(withPills.height, fit.bar, 'the bar does not grow with the pills');
  const w = await where(pg);
  assert.equal(w.mode, 'home');
  assert.ok(w.main && !w.studio, 'Home shows #main, not the workspace');
  assert.ok(w.pmInViews, 'the PM view is in its own tab');
  await shot(pg, 'studio-01-home.png');
});

test('Web hides #main and shows the workspace with the PM docked on the right', async () => {
  const pg = deskPage;
  await clickMode(pg, 'web');
  const w = await where(pg);
  assert.equal(w.mode, 'web');
  assert.ok(!w.main && w.studio, 'the workspace replaces #main');
  assert.ok(w.pmInStudio && w.pmShown, 'the PM view is in the workspace and on show');
  assert.equal(w.saved, '"web"', 'the mode is kept on this device');
  assert.ok(await pg.locator('#studio #pm-input').isVisible(), 'the PM input is in the workspace');
  assert.equal(await pg.locator('#studios-menu .mode-tab[data-mode="web"]').getAttribute('aria-checked'), 'true', 'Web is the item that is on');
  assert.equal(await pg.locator('#studios-btn').textContent(), 'Studios: Web', 'the Studios button names the mode');
  assert.equal((await pg.locator('#studio-mode-name').textContent()).trim(), 'Web');
  assert.ok(await pg.locator('#web-work').isVisible(), 'Web mode shows its own work area');
  assert.ok(!(await pg.locator('.studio-card').isVisible()), 'and not the card of a mode that did not load');
  for (const name of ['Page', 'History', 'Commands']) assert.ok(await pg.locator(`.studio-left-tab:text-is("${name}")`).isVisible(), name + ' tab');
  assert.equal(await pg.locator('#studio-media-head').getAttribute('aria-expanded'), 'false', 'Media starts folded');
  // The chat is a column on the right of the work column.
  const box = await pg.evaluate(() => {
    const work = document.querySelector('.studio-work').getBoundingClientRect();
    const chat = document.querySelector('#studio .doc-chat').getBoundingClientRect();
    return { workRight: work.right, chatLeft: chat.left, chatRight: chat.right, win: window.innerWidth, chatW: chat.width };
  });
  assert.ok(box.chatLeft >= box.workRight - 1, 'the chat is right of the workspace');
  assert.ok(Math.abs(box.chatRight - box.win) <= 1, 'the chat reaches the right edge');
  assert.ok(box.chatW >= 300, `the chat column is at least 300 px (${box.chatW})`);
  await shot(pg, 'studio-02-web.png');
});

test('Web to Image keeps the PM view where it is; Image and 3D show their own work area', async () => {
  const pg = deskPage;
  // Any child added to or taken out of the workspace body or the chat's slot would be a release and a re-attach.
  await pg.evaluate(() => {
    window.__moves = 0;
    window.__pmNode = document.getElementById('view-pm');
    const obs = new MutationObserver((list) => { for (const m of list) window.__moves += m.addedNodes.length + m.removedNodes.length; });
    obs.observe(document.getElementById('studio-body'), { childList: true });
    obs.observe(document.querySelector('#studio .doc-chat-slot'), { childList: true });
    window.__obs = obs;
  });
  await clickMode(pg, 'image');
  assert.ok(await pg.locator('#image-work').isVisible(), 'Image mode shows its editor');
  assert.ok(!(await pg.locator('.studio-card').isVisible()), 'and no card');
  await clickMode(pg, '3d');
  assert.ok(await pg.locator('#three-work').isVisible(), '3D mode shows its view');
  assert.ok(!(await pg.locator('.studio-card').isVisible()), 'and no card');
  await clickMode(pg, 'image');
  const kept = await pg.evaluate(() => {
    window.__obs.disconnect();
    return { moves: window.__moves, same: window.__pmNode === document.getElementById('view-pm') };
  });
  assert.equal(kept.moves, 0, 'the PM view was not moved between Studio modes');
  assert.ok(kept.same);
  const w = await where(pg);
  assert.equal(w.mode, 'image');
  assert.ok(w.pmInStudio && w.pmShown);
  // The arrow keys move along the bar: Home picks its mode, and the Studios button only takes the focus. In its menu
  // the arrows move from item to item, and Enter picks.
  await pg.locator('#mode-tabs .mode-tab[data-mode="home"]').focus();
  await pg.keyboard.press('ArrowRight');
  assert.equal((await where(pg)).mode, 'image', 'the Studios button takes the focus without a pick');
  await pg.keyboard.press('ArrowDown');
  assert.ok(await pg.locator('#studios-menu').isVisible(), 'Down opens the Studios menu');
  await pg.keyboard.press('ArrowDown');
  assert.equal((await where(pg)).mode, 'image', 'an arrow in the menu does not pick');
  await pg.keyboard.press('Enter');
  assert.equal((await where(pg)).mode, '3d', 'Enter picks the item the arrows reached');
  assert.ok(!(await pg.locator('#studios-menu').isVisible()), 'and the menu closes');
  await clickMode(pg, 'image');
  assert.equal((await where(pg)).mode, 'image');
});

test('Home brings #main back and the PM view back in #views', async () => {
  const pg = deskPage;
  await clickMode(pg, 'home');
  const w = await where(pg);
  assert.equal(w.mode, 'home');
  assert.ok(w.main && !w.studio);
  assert.ok(w.pmInViews && w.pmShown, 'the PM view is back in its tab, on show');
  assert.equal(w.activeTab, 'pm');
  assert.equal(await pg.locator('#studio .doc-chat').count(), 0, 'no chat panel is left in the workspace');
  assert.ok(await pg.locator('#tab-pm').evaluate((el) => el.classList.contains('active')));
});

test('a doc tab gets its chat back on Home, and a tab opened from a Studio mode brings Home back', async () => {
  const pg = deskPage;
  const id = await seedId(pg);
  assert.ok(id, 'the starter doc is listed');
  await openDocFromDrawer(pg, id);
  let w = await where(pg);
  assert.equal(w.pmDoc, id, 'the chat is beside the doc');
  await clickMode(pg, 'web');
  w = await where(pg);
  assert.ok(w.pmInStudio && w.pmShown, 'the chat moved to the workspace');
  assert.equal(await pg.locator(`.doc-view[data-doc="${id}"] .doc-chat`).count(), 0, 'the doc gave its chat up');
  await clickMode(pg, 'home');
  w = await where(pg);
  assert.equal(w.pmDoc, id, 'the chat is back beside the doc');
  assert.ok(w.pmShown && w.main && !w.studio);
  assert.equal(w.activeTab, id);
  // From a Studio mode, the doc opened from the drawer shows in Home with its chat.
  await clickMode(pg, 'image');
  await openDocFromDrawer(pg, id);
  w = await where(pg);
  assert.equal(w.mode, 'home', 'opening a tab brings Home back');
  assert.equal(w.pmDoc, id);
  assert.ok(w.main && !w.studio && w.pmShown);
  if (await drawerShown(pg)) await pg.locator('#btn-menu').click();
});

test('the mode survives a reload, and the restored doc tab does not take the chat', async () => {
  const pg = deskPage;
  const id = await seedId(pg);
  await clickMode(pg, 'web');
  await pg.reload({ waitUntil: 'load' });
  await pg.locator('#project-list .proj').first().waitFor({ state: 'attached' });
  // The doc tab comes back (the first snapshot's restore) behind the workspace.
  await until(() => pg.evaluate((d) => window.A.tabs.activeId === d, id), 'the doc tab restored', 15000);
  await sleep(300);
  const w = await where(pg);
  assert.equal(w.mode, 'web');
  assert.ok(!w.main && w.studio);
  assert.ok(w.pmInStudio && w.pmShown, 'the chat stays docked in the workspace');
  assert.equal(await pg.locator('#studios-menu .mode-tab[data-mode="web"]').getAttribute('aria-checked'), 'true');
  await clickMode(pg, 'home');
  await until(async () => (await where(pg)).pmDoc === id, 'the chat back beside the doc');
  // Back on the PM tab for the tests after this one.
  await pg.locator('#tab-pm').click();
});

test('on a phone the top bar has no switcher (the drawer\'s select picks the mode), and the PM is the sheet behind the round button', async () => {
  const c = await h.open('phone', PHONE);
  const pg = c.page;
  assert.equal(await pg.locator('#mode-select').count(), 0, 'no select in the top bar');
  assert.ok(!(await pg.locator('#mode-switch').isVisible()), 'the top bar has no switcher on a phone');
  assert.ok(!(await pg.locator('#mode-tabs').isVisible()), 'the segmented row is hidden on a phone');
  assert.deepEqual(await pg.locator('#drawer-mode-select option').allTextContents(), MODES.map((m) => m[1]));
  // The top bar is the one from before the modes: the strip has its old room (244 px at 390) and the wordmark shows. The strip is
  // as wide as the items it shows, so its room is measured with the strip stretched over its whole place in the bar. The first
  // provider is whole, with its name, and an item is hidden only when it does not fit that room.
  const strip = await pg.locator('#usage-strip').evaluate((el) => {
    const width = (n) => n.getBoundingClientRect().width;
    const out = { own: width(el) };
    const first = el.querySelector('.usage-seg.usage-first');
    out.firstWhole = first.getBoundingClientRect().right <= el.getBoundingClientRect().right + 0.5 && width(first.querySelector('.usage-name')) > 0;
    el.style.width = '100%';
    out.room = width(el);
    const next = el.querySelector('.usage-seg.usage-off');
    if (next) next.classList.remove('usage-off');
    out.nextFits = !!next && el.scrollWidth <= el.clientWidth;
    if (next) next.classList.add('usage-off');
    el.style.width = '';
    return out;
  });
  assert.ok(strip.room >= 240, `the usage strip keeps its room on a phone (${JSON.stringify(strip)})`);
  assert.ok(strip.firstWhole, `the first provider is whole, with its name (${JSON.stringify(strip)})`);
  assert.ok(!strip.nextFits, `the strip hides no item that would fit (${JSON.stringify(strip)})`);
  assert.ok(await pg.locator('#wordmark').isVisible(), 'the wordmark shows beside the menu button');
  const bar = await pg.locator('#topbar').evaluate((el) => el.getBoundingClientRect().height);
  assert.ok(bar <= 46, `the phone top bar stays one row (${bar} px)`);
  const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, 'nothing sticks out on the right');
  const withPills = await barWithPills(pg);
  assertFits(withPills, '390 px with every pill');
  assert.ok(!withPills.switchShown, 'the phone top bar has no switcher with the pills either');
  assert.ok(withPills.height <= 46, `the phone bar stays one row with every pill (${withPills.height} px)`);
  await selectViaDrawer(pg, 'web');
  let w = await where(pg);
  assert.equal(w.mode, 'web');
  assert.ok(!w.main && w.studio);
  assert.ok(w.pmInStudio, 'the PM view is in the workspace');
  const rail = pg.locator('#studio .doc-chat-rail');
  assert.ok(await rail.isVisible(), 'the round PM button shows');
  assert.ok(!(await pg.locator('#studio .doc-chat').isVisible()), 'the sheet starts closed');
  await shot(pg, 'studio-03-phone-web.png');
  await rail.click();
  await until(() => pg.locator('#studio #pm-input').isVisible(), 'the PM sheet open with its input');
  await shot(pg, 'studio-04-phone-sheet.png');
  await pg.locator('#studio .doc-chat-hide').click();
  await until(async () => !(await pg.locator('#studio .doc-chat').isVisible()), 'the sheet closed');
  await selectViaDrawer(pg, 'home');
  w = await where(pg);
  assert.equal(w.mode, 'home');
  assert.ok(w.main && !w.studio && w.pmInViews && w.pmShown);
  // The drawer's select shows the mode that is on, picks the next one and closes the drawer.
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
  const dsel = pg.locator('#drawer-mode-select');
  assert.ok(await dsel.isVisible(), 'the drawer has the mode select on a phone');
  assert.equal(await dsel.inputValue(), 'home');
  await dsel.selectOption('image');
  await pg.locator('#drawer').waitFor({ state: 'hidden' });
  w = await where(pg);
  assert.equal(w.mode, 'image');
  assert.ok(w.studio && w.pmInStudio);
  await selectViaDrawer(pg, 'home');
  await c.ctx.close();
});

// ---- Web mode ------------------------------------------------------------------------------------
const frame = (pg) => pg.frameLocator('#studio-frame');
const h1Text = (pg) => frame(pg).locator('h1').first().textContent();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('Web mode shows the starter page in a frame sandboxed to scripts only, from the keyed address with no token', async () => {
  const pg = deskPage;
  await clickMode(pg, 'web');
  const el = pg.locator('#studio-frame');
  assert.equal(await el.getAttribute('sandbox'), 'allow-scripts', 'the sandbox is exactly allow-scripts');
  await until(async () => (await h1Text(pg).catch(() => '')) === 'Build something people love', 'the starter page in the frame', 15000);
  const src = await el.getAttribute('src');
  assert.match(src, /\/anvil\/api\/studio\/view\/[0-9a-f]{64}\/preview\?rev=\d+$/);
  const webToken = await pg.evaluate(() => window.anvil.token);
  assert.ok(webToken && !src.includes(webToken), 'the web token is not in the address');
  // The page in the frame has its own opaque origin: it can't read Anvil's page or storage.
  const inside = await frame(pg).locator('body').evaluate(() => {
    let parentReadable = true;
    try { void window.parent.document.title; } catch { parentReadable = false; }
    let storage = true;
    try { void window.localStorage.length; } catch { storage = false; }
    return { origin: window.origin, parentReadable, storage };
  });
  assert.deepEqual(inside, { origin: 'null', parentReadable: false, storage: false });
  // The outline lists the page; the toolbar has the tools, the widths, Undo, Redo and Export.
  await until(() => pg.locator('.web-outline-row').first().isVisible(), 'the page outline');
  for (const name of ['Select', 'Interact', 'Text', 'Desktop', 'Tablet', 'Phone', 'Undo', 'Redo', 'Export']) {
    assert.ok(await pg.locator(`#studio-tools .studio-tool:text-is("${name}")`).isVisible(), name);
  }
  assert.equal(await pg.locator('#studio-tools [data-tool="select"]').getAttribute('aria-pressed'), 'true');
  await shot(pg, 'studio-10-web-desktop.png');
});

test('clicking the h1 in the preview selects it: the selection bar and the outline show it, and the PM is told', async () => {
  const pg = deskPage;
  // The preview's script may still be starting when the text shows, so the click is made again until it selects.
  await until(async () => { await frame(pg).locator('h1').first().click(); return pg.locator('#web-selbar').isVisible(); }, 'the selection bar', 15000);
  assert.match(await pg.locator('#web-sel-text').textContent(), /^h1 · e\d+ · "Build something people love"$/);
  await until(async () => (await pg.locator('.web-outline-row.selected').count()) === 1, 'the outline row marked');
  const ctx = await pg.evaluate(() => window.A.tabs.viewContext());
  assert.equal(ctx.kind, 'studio');
  assert.equal(ctx.mode, 'web');
  assert.match(ctx.selected, /^\[e\d+\] <h1> "Build something people love"$/);
  // The device reports it too (POST /api/view), so the PM knows what the owner points at.
  await until(() => h.mock.seen.views.some((v) => v.kind === 'studio' && /<h1>/.test(v.selected || '')), 'the view reported with the selection');
  // A message that does not come from the frame's own window is ignored.
  const before = await pg.locator('#web-sel-text').textContent();
  await pg.evaluate(() => window.postMessage({ source: 'anvil-preview', type: 'pick', id: 'e1' }, '*'));
  await sleep(400);
  assert.equal(await pg.locator('#web-sel-text').textContent(), before, 'a stray message selects nothing');
  await shot(pg, 'studio-11-web-selected.png');
});

test('a change from the PM shows in the preview at once, and Undo takes it back', async () => {
  const pg = deskPage;
  const st = await (await h.mock.studio()).publicState();
  const id = /\[(e\d+)\] <h1>/.exec(st.outline)[1];
  await h.mock.studioAction('web_set_text', { id, text: 'Changed by the PM' });
  await until(async () => (await h1Text(pg).catch(() => '')) === 'Changed by the PM', 'the preview shows the PM\'s change', 10000);
  await pg.locator('.studio-left-tab[data-pane="history"]').click();
  await until(async () => /by PM|PM ·/.test(await pg.locator('#studio-left-panel').textContent()), 'the history names the PM');
  assert.ok(await pg.locator('#web-undo').isEnabled());
  await pg.locator('#web-undo').click();
  await until(async () => (await h1Text(pg).catch(() => '')) === 'Build something people love', 'Undo restores the text', 10000);
  assert.ok(await pg.locator('#web-redo').isEnabled(), 'Redo is there after an Undo');
  await pg.locator('.studio-left-tab[data-pane="page"]').click();
});

test('Code shows the page\'s HTML, and Apply replaces the page', async () => {
  const pg = deskPage;
  await pg.locator('.web-tab[data-view="code"]').click();
  const text = pg.locator('#web-code-text');
  await until(async () => (await text.inputValue()).includes('<h1>Build something people love</h1>'), 'the code loaded');
  assert.ok(!(await text.inputValue()).includes('data-anvil-id'), 'Anvil\'s ids are not in the code');
  const html = (await text.inputValue()).replace('<h1>Build something people love</h1>', '<h1>Made in the code view</h1>');
  await text.fill(html);
  await pg.locator('#web-code-apply').click();
  await pg.locator('.web-tab[data-view="preview"]').click();
  await until(async () => (await h1Text(pg).catch(() => '')) === 'Made in the code view', 'the preview shows the new page', 10000);
  // The Flow view draws the workspace's boxes and arrows.
  await h.mock.studioAction('flow_add_box', { title: 'Landing' });
  await h.mock.studioAction('flow_add_box', { title: 'Sign up' });
  const flow = (await (await h.mock.studio()).publicState()).flow.boxes.map((b) => b.id);
  await h.mock.studioAction('flow_connect', { from: flow[0], to: flow[1] });
  await pg.locator('.web-tab[data-view="flow"]').click();
  await until(async () => (await pg.locator('.web-flow-box').count()) === 2, 'two boxes');
  assert.equal(await pg.locator('.web-flow-link').count(), 1, 'one arrow');
  await shot(pg, 'studio-12-web-flow.png');
  await pg.locator('.web-tab[data-view="preview"]').click();
});

test('an upload shows in Media with its picture, and dropping it on the page places it', async () => {
  const pg = deskPage;
  await pg.locator('#studio-media-head').click();
  await pg.locator('#web-upload-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: PNG });
  const tile = pg.locator('.web-asset').filter({ hasText: 'dot.png' });
  await until(() => tile.isVisible(), 'the upload in Media', 10000);
  await until(() => tile.locator('img').evaluate((img) => img.complete && img.naturalWidth === 1), 'its picture loads from the keyed address', 10000);
  // The drop on the page is the preview agent's: the asset goes in the element under it.
  const assetId = await tile.getAttribute('data-asset');
  const st = await (await h.mock.studio()).publicState();
  const body = /\[(e\d+)\] <body>/.exec(st.outline)[1];
  await h.mock.studioAction('asset_place', { asset_id: assetId, target_id: body }, 'you');
  await until(async () => (await frame(pg).locator('img[src^="asset/"]').count()) === 1, 'the picture on the page', 10000);
  assert.ok(await frame(pg).locator('img[src^="asset/"]').evaluate((img) => img.complete && img.naturalWidth === 1), 'the picture loads inside the sandboxed frame');
  await shot(pg, 'studio-13-web-media.png');
  await pg.locator('#studio-media-head').click();
});

test('starting an agent from a Studio mode keeps Morgan where he is, with a note that its tab is in Home', async () => {
  const pg = deskPage;
  const before = await pg.evaluate(() => window.A.tabs.activeId);
  await pg.locator('#btn-menu').click();
  await pg.locator('#drawer').waitFor({ state: 'visible' });
  await pg.locator('#btn-new-agent').click();
  await pg.locator('#na-task').fill('Check the build');
  await pg.locator('.modal button[type="submit"]').click();
  await until(() => pg.locator('.toast').filter({ hasText: 'Its tab is in Home.' }).isVisible(), 'the toast');
  if (await drawerShown(pg)) await pg.locator('#btn-menu').click();
  const w = await where(pg);
  assert.equal(w.mode, 'web', 'still in Web mode');
  assert.ok(w.studio && !w.main);
  assert.equal(await pg.evaluate(() => window.A.tabs.activeId), before, 'the tab on show in Home did not change');
});

test('Home is as it was: the frame stops, and #main and the PM tab come back', async () => {
  const pg = deskPage;
  await clickMode(pg, 'home');
  const w = await where(pg);
  assert.ok(w.main && !w.studio && w.pmShown);
  assert.equal(await pg.locator('#studio-frame').getAttribute('src'), 'about:blank');
  assert.equal(await pg.locator('#studio-tools').evaluate((el) => el.children.length), 0, 'the Web tools are gone');
});

test('Web mode on a phone: the tools scroll sideways, the left pane folds, and the preview fills the width', async () => {
  const c = await h.open('phone-web', PHONE);
  const pg = c.page;
  await selectViaDrawer(pg, 'web');
  await until(async () => (await h1Text(pg).catch(() => '')).length > 0, 'the preview on the phone', 15000);
  const m = await pg.evaluate(() => {
    const r = (el) => el.getBoundingClientRect();
    const tools = document.getElementById('studio-tools');
    return {
      toolsScroll: getComputedStyle(tools).overflowX,
      toolsOneRow: new Set([...tools.querySelectorAll('.studio-tool')].map((b) => Math.round(r(b).top))).size === 1,
      panel: getComputedStyle(document.getElementById('studio-left-panel')).display,
      frame: r(document.getElementById('studio-frame')).width,
      win: window.innerWidth,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(m.toolsScroll, 'auto');
  assert.ok(m.toolsOneRow, 'the tools are one row');
  assert.equal(m.panel, 'none', 'the left pane is folded');
  assert.ok(m.frame >= m.win - 2, `the preview fills the width (${m.frame} of ${m.win})`);
  assert.ok(m.overflow <= 0, 'nothing sticks out on the right');
  await shot(pg, 'studio-14-web-phone.png');
  // A tap on a left tab opens its panel over the center; another tap folds it.
  await pg.locator('.studio-left-tab[data-pane="page"]').click();
  await until(() => pg.locator('#studio-left-panel').isVisible(), 'the outline opens');
  await pg.locator('.studio-left-tab[data-pane="page"]').click();
  await until(async () => !(await pg.locator('#studio-left-panel').isVisible()), 'the outline folds');
  await selectViaDrawer(pg, 'home');
  await c.ctx.close();
});

test('no page errors', () => {
  assert.deepEqual(h.errors, []);
});
