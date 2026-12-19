'use strict';
// Anvil desktop link test. Starts the mock backend, launches the real Electron app against it with Playwright (the same way
// ui.test.js does) and checks what a click on a link does: the choice popup, the three ways to open a link, remembering a
// choice, links inside agent cards, links that are not web addresses, and the Settings select for the choice.
// Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/links.test.js
// Screenshots go to /tmp/anvil-e2e/.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = '/tmp/anvil-e2e';
const TOKEN = 'e2e-token-' + Math.random().toString(16).slice(2);
// The addresses the tests click: one in a chat message, one in an agent's message.
const LINK = 'https://example.test/plan';
const AGENT_LINK = 'https://example.test/agent-note';

let mock, app, page, userData;
const pageErrors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy (or throws no more); fail with a message after the timeout.
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (name) => page.screenshot({ path: path.join(SHOTS, name + '.png') });
// How many windows the app has open. A link click must not add one.
const appWindowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
// The addresses the desktop app was asked to open in the default browser (see the browser test below).
const openedLinks = () => app.evaluate(() => globalThis.__openedLinks || []);
// The link in a PM reply with the given address.
const chatLink = (url) => page.locator('.bubble.pm a', { hasText: url });

// ---- drawer helpers --------------------------------------------------------------------------
// The agents live in the drawer, which starts closed. The menu button opens it and Escape closes it. Both are safe to call
// when the drawer is already in that state.
const drawerShown = () => page.evaluate(() => document.getElementById('app').classList.contains('drawer-open'));
async function openDrawer() {
  if (await drawerShown()) return;
  await page.click('#btn-menu');
  await page.locator('#drawer').waitFor({ state: 'visible' });
}
async function closeDrawer() {
  if (!(await drawerShown())) return;
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await page.keyboard.press('Escape');
  await page.locator('#drawer').waitFor({ state: 'hidden' });
}
// Playwright scrolls a list to bring a target into view just before it clicks, and the page hears that scroll one frame
// later. A scroll closes a link popup (links.js), so when that scroll lands after the click the popup vanishes. Scroll the
// target into view here, then wait for the frames that deliver the scroll events, so the click needs no scroll of its own.
async function scrollIntoPlace(locator) {
  await locator.scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-ud-'));
  mock = await create({ token: TOKEN }).listen();
  // The wrappit stub first on the PATH, so nothing the app starts reaches the real wrappit.
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-links-e2e-bin-'));
  fs.symlinkSync(path.join(ROOT, 'test', 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  app = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: mock.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-e2e.sock',
      PATH: `${stubBin}:${process.env.PATH}`,
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  page = await app.firstWindow();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  // The drawer starts closed, so the project rows are in the page but not visible yet.
  await page.waitForSelector('#project-list .proj', { state: 'attached' });
  // The default browser is a stub in the main process: it records the address and does not start a real browser.
  await app.evaluate(({ shell }) => {
    globalThis.__openedLinks = [];
    shell.openExternal = async (url) => { globalThis.__openedLinks.push(String(url)); return true; };
  });
  // A PM reply with a web address in it, for the chat tests.
  mock.pmEntry('The plan is at ' + LINK + ' if you want to read it.');
  await chatLink(LINK).waitFor();
});

after(async () => {
  if (app) { try { await app.close(); } catch { /* already closed */ } }
  if (mock) await mock.close();
});

test('a web link in a chat message shows the choice popup, and the click opens nothing by itself', async () => {
  const windows = await appWindowCount();
  const url = page.url();
  await chatLink(LINK).click();
  const pop = page.locator('.link-pop');
  await pop.waitFor({ state: 'visible' });
  assert.equal(await pop.getAttribute('role'), 'dialog');
  assert.equal(await pop.getAttribute('aria-label'), 'Open link');
  assert.equal(await pop.locator('.link-pop-url').innerText(), LINK, 'the popup shows the address');
  assert.equal(await pop.locator('.link-pop-url').getAttribute('title'), LINK, 'the full address is on hover');
  assert.equal(await pop.locator('.link-pop-tab').innerText(), 'Open in Anvil tab');
  assert.equal(await pop.locator('.link-pop-browser').innerText(), 'Open in default browser');
  assert.equal(await pop.locator('.link-pop-remember').isChecked(), false, 'remember is not ticked at first');
  assert.equal(await pop.getByLabel('Remember my choice').count(), 1, 'the remember box is labelled');
  assert.equal(await page.evaluate(() => document.activeElement.classList.contains('link-pop-tab')), true, 'the first button has the focus');
  assert.equal(await appWindowCount(), windows, 'no window opened');
  assert.equal(page.url(), url, 'the page did not navigate');
  assert.equal((await openedLinks()).length, 0, 'the default browser was not called');
  await shot('links-popup');
  await page.keyboard.press('Escape');
  await pop.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.link-pop').count(), 0, 'Escape closes the popup');
});

test('Open in default browser opens the link in the default browser; the choice is not remembered', async () => {
  await chatLink(LINK).click();
  await page.locator('.link-pop').waitFor({ state: 'visible' });
  await page.click('.link-pop-browser');
  await until(async () => (await openedLinks()).includes(LINK), 'shell.openExternal called with the link');
  assert.deepEqual(await openedLinks(), [LINK], 'the default browser got exactly the link');
  await until(async () => (await page.locator('.link-pop').count()) === 0, 'popup closed');
  assert.equal(mock.seen.settingsPuts.filter((p) => p.ui && p.ui.linkOpen).length, 0, 'nothing was saved');
  assert.equal((mock.state.settings.ui.linkOpen || 'ask'), 'ask', 'the choice stays on ask');
});

test('ticking Remember my choice and picking the Anvil tab saves it: the next click opens the website tab with no popup', async () => {
  await page.click('#tab-pm');
  await chatLink(LINK).click();
  await page.locator('.link-pop').waitFor({ state: 'visible' });
  await page.check('.link-pop-remember');
  await page.click('.link-pop-tab');
  await until(() => mock.state.settings.ui.linkOpen === 'tab', 'linkOpen saved as tab');
  assert.equal(mock.seen.settingsPuts.at(-1).ui.linkOpen, 'tab', 'the save is a PUT of ui.linkOpen');
  const saved = await page.evaluate(() => window.A.get('/api/settings'));
  assert.equal(saved.ui.linkOpen, 'tab', 'the backend keeps the choice');
  await until(async () => (await page.locator('.link-pop').count()) === 0, 'popup closed');
  const webTabs = page.locator('#tabbar .tab[data-id^="web-"]');
  await until(async () => (await webTabs.count()) === 1, 'the website tab opened');
  assert.equal(await page.locator('.web-view:not(.hidden) .web-url').inputValue(), LINK, 'the website tab shows the link');
  // Close it, then the next click on the link opens a website tab again, with no popup.
  await webTabs.locator('.tab-x').click();
  await until(async () => (await webTabs.count()) === 0, 'website tab closed');
  await page.click('#tab-pm');
  await chatLink(LINK).click();
  await until(async () => (await webTabs.count()) === 1, 'the next click opens a website tab');
  assert.equal(await page.locator('.link-pop').count(), 0, 'no popup on the next click');
  assert.equal(await page.locator('.web-view:not(.hidden) .web-url').inputValue(), LINK);
  assert.equal((await openedLinks()).length, 1, 'the default browser was not used again');
  // A third click from the chat reuses the website tab that is open, so the tab count does not grow.
  await page.click('#tab-pm');
  await chatLink(LINK).click();
  await until(async () => (await page.locator('.web-view:not(.hidden) .web-url').inputValue()) === LINK, 'the tab shows the link again');
  assert.equal(await webTabs.count(), 1, 'the open website tab is reused');
  await shot('links-tab-reused');
});

test('a link in an agent card shows the popup and does not open the agent; Enter on the card still opens it', async () => {
  mock.setSettings({ ui: { linkOpen: 'ask' } });
  const a = mock.update('anvil-1', { lastMessage: 'Notes are at ' + AGENT_LINK });
  await openDrawer();
  const card = page.locator(`#agent-list .agent-card[data-agent="${a.id}"]`);
  await card.waitFor();
  assert.equal(await card.getAttribute('role'), 'button', 'the card is a button for assistive tech');
  const agentTab = page.locator(`#tabbar .tab[data-id="${a.id}"]`);
  assert.equal(await agentTab.count(), 0, 'no agent tab yet');
  const cardLink = card.locator('.agent-msg a', { hasText: AGENT_LINK });
  await scrollIntoPlace(cardLink);
  await cardLink.click();
  await page.locator('.link-pop').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.link-pop-url').innerText(), AGENT_LINK);
  await sleep(300);
  assert.equal(await agentTab.count(), 0, 'the click on the link did not open the agent');
  await shot('links-agent-card');
  await page.keyboard.press('Escape');
  await page.locator('.link-pop').waitFor({ state: 'detached' });
  // The rest of the card still opens the agent, and so does Enter on the focused card.
  await openDrawer();
  await card.locator('.agent-name').click();
  await agentTab.waitFor();
  await agentTab.locator('.tab-x').click();
  await until(async () => (await agentTab.count()) === 0, 'agent tab closed');
  await openDrawer();
  await card.focus();
  await page.keyboard.press('Enter');
  await agentTab.waitFor();
  await closeDrawer();
});

test('a link that is not a web address does nothing: no popup, no window, no browser', async () => {
  await page.evaluate(() => {
    const js = document.createElement('a');
    js.id = 'probe-js';
    js.href = 'javascript:void(0)';
    js.textContent = 'probe js';
    const file = document.createElement('a');
    file.id = 'probe-file';
    file.href = 'file:///etc/hostname';
    file.textContent = 'probe file';
    const other = document.createElement('span');
    other.id = 'probe-other';
    other.dataset.linkHref = 'mailto:nobody@example.test';
    other.textContent = 'probe mail';
    // One row each, so no probe covers another.
    [js, file, other].forEach((el, i) => { el.style.cssText = `position:fixed;top:${80 + i * 50}px;left:80px;z-index:99999;font-size:20px;background:#fff;color:#000;padding:4px`; });
    document.body.append(js, file, other);
  });
  const windows = await appWindowCount();
  const url = page.url();
  const calls = (await openedLinks()).length;
  for (const id of ['#probe-js', '#probe-file', '#probe-other']) {
    await page.click(id);
    await sleep(200);
    assert.equal(await page.locator('.link-pop').count(), 0, id + ' shows no popup');
  }
  assert.equal(await appWindowCount(), windows, 'no window opened');
  assert.equal(page.url(), url, 'the page did not navigate');
  assert.equal((await openedLinks()).length, calls, 'the default browser was not called');
  await page.evaluate(() => document.querySelectorAll('#probe-js, #probe-file, #probe-other').forEach((el) => el.remove()));
});

test('a download link (a blob: address with the download attribute) is saved by the browser, with no popup', async () => {
  // Downloads go into a folder of this test's own, the same way ui.test.js saves them, so the bytes can be read back.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-e2e-dl-'));
  await app.evaluate(({ session }, folder) => {
    session.defaultSession.on('will-download', (event, item) => { item.setSavePath(folder + '/' + item.getFilename()); });
  }, dir);
  const windows = await appWindowCount();
  const calls = (await openedLinks()).length;
  // The click comes from a script, the same way files.js saves a file the PM sent.
  await page.evaluate(() => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['x']));
    a.download = 'probe-download.txt';
    document.body.append(a);
    a.click();
    a.remove();
  });
  const saved = path.join(dir, 'probe-download.txt');
  await until(() => fs.existsSync(saved) && fs.readFileSync(saved).equals(Buffer.from('x')), 'the download saved with the same bytes', 15000);
  await sleep(200);
  assert.equal(await page.locator('.link-pop').count(), 0, 'a download shows no popup');
  assert.equal(await appWindowCount(), windows, 'no window opened');
  assert.equal((await openedLinks()).length, calls, 'the default browser was not called');
});

test('Settings > Interface: When I click a link saves ui.linkOpen; the browser choice then opens the link with no popup; Ask each time puts it back', async () => {
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  const sel = page.locator('.modal label.field', { hasText: 'When I click a link' }).locator('select');
  assert.equal(await sel.inputValue(), 'ask', 'it starts on ask each time');
  assert.deepEqual(await sel.locator('option').allInnerTexts(), ['Ask each time', 'Open in Anvil tab', 'Open in default browser']);
  await sel.selectOption('browser');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await until(() => mock.state.settings.ui.linkOpen === 'browser', 'linkOpen saved as browser');
  assert.equal(mock.seen.settingsPuts.at(-1).ui.linkOpen, 'browser');
  // With browser chosen, a click opens the default browser at once and shows no popup.
  await closeDrawer();
  await page.click('#tab-pm');
  const calls = (await openedLinks()).length;
  await chatLink(LINK).click();
  await until(async () => (await openedLinks()).length === calls + 1, 'the default browser called with the link');
  assert.equal((await openedLinks()).at(-1), LINK);
  assert.equal(await page.locator('.link-pop').count(), 0, 'no popup with browser chosen');
  await shot('links-settings');
  // Put it back to ask each time.
  await openDrawer();
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  await page.locator('.modal label.field', { hasText: 'When I click a link' }).locator('select').selectOption('ask');
  await page.locator('.modal .modal-actions button', { hasText: 'Save' }).click();
  await page.waitForSelector('.modal', { state: 'detached' });
  await until(() => mock.state.settings.ui.linkOpen === 'ask', 'linkOpen back to ask');
  await closeDrawer();
});

test('the link tests left no page errors', async () => {
  assert.deepEqual(pageErrors, []);
});
