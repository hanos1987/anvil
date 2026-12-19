'use strict';
// Anvil first-run flow test (app/renderer/setup.js). The mock backend starts with setup not done, so the desktop page opens
// on the three-step flow, and it is driven the way the owner would: plug in agents (a link and a pasted code, a device
// code, an API key box), choose what Anvil may do and save it, pick the PM's model and start, then reopen the steps from
// Settings. A separate run at 390 px goes through the whole flow on a phone. Screenshots go to ANVIL_SETUP_SHOTS (default
// /tmp/anvil-e2e).
// Run: cd /opt/anvil-anvil-shell && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/setup.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = process.env.ANVIL_SETUP_SHOTS || '/tmp/anvil-e2e';
const TOKEN = 'setup-token-' + crypto.randomBytes(8).toString('hex');
const WARNING = 'The agent can do whatever the user Anvil runs as can do. Run Anvil as a normal user, not root.';
const CARD_NAMES = ['Claude Code', 'Codex', 'Antigravity (agy)', 'opencode', 'Muse', 'OpenRouter', 'Local model server'];

let mock, app, page;
const pageErrors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy; fail with a message after the timeout.
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
// Starts the desktop app against a mock with the given first-run state. Returns the pieces a test needs.
async function startApp(setupDone) {
  fs.mkdirSync(SHOTS, { recursive: true });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-setup-ud-'));
  const m = await create({ token: TOKEN, setupDone }).listen();
  const a = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: m.url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-setup.sock',
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  const p = await a.firstWindow();
  p.on('pageerror', (e) => pageErrors.push(e.message));
  await p.waitForSelector('#setup .setup-card', { timeout: 15000 });
  return { mock: m, app: a, page: p, close: async () => { await a.close().catch(() => {}); await m.close(); } };
}

// ---- helpers for the flow ----------------------------------------------------------------------------
const card = (p, id) => p.locator(`.setup-card[data-carrier="${id}"]`);
const button = (loc, name) => loc.getByRole('button', { name, exact: true });
const stepText = (p) => p.locator('.setup-step-no').textContent();
const waitStep = (p, n) => until(async () => (await stepText(p)).startsWith(`Step ${n} of 3`), 'step ' + n);
const isConnected = async (p, id) => (await card(p, id).getAttribute('class')).includes('is-connected');
// Nothing on the step is wider than the window: no sideways scrolling on a phone.
const overflowing = (p) => p.evaluate(() => [...document.querySelectorAll('#setup *')]
  .filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > window.innerWidth + 0.5)
  .map((e) => e.className || e.tagName).slice(0, 5));

before(async () => {
  ({ mock, app, page } = await startApp(false));
});
after(async () => {
  if (app) { try { await app.close(); } catch { /* already closed */ } }
  if (mock) await mock.close();
});

test('a fresh install opens step 1 with one card per agent, and Next waits for one connected agent', async () => {
  assert.equal(await stepText(page), 'Step 1 of 3: Plug in your agent');
  assert.deepEqual(await page.locator('.setup-card-name').allTextContents(), CARD_NAMES);
  assert.equal(await page.isDisabled('#setup-next'), true, 'Next is off until an agent is connected');
  // The flow covers the normal UI: the page's centre is inside it.
  assert.equal(await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest('#setup')), true);
  // A CLI that is not installed stays grey, with its install command.
  assert.equal((await card(page, 'opencode').getAttribute('class')).includes('is-missing'), true);
  assert.equal(await card(page, 'opencode').locator('.setup-cmd').textContent(), 'install opencode, then press Check again');
  await page.screenshot({ path: path.join(SHOTS, 'setup-1-desktop.png') });
  // The dark theme reads the same variables; one look at it, then back to light.
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.screenshot({ path: path.join(SHOTS, 'setup-1-dark.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
});

test('a link-and-paste login (agy): the link opens in a new tab, and the pasted code connects the agent', async () => {
  const agy = card(page, 'agy');
  await button(agy, 'Log in').click();
  const link = agy.locator('a.setup-link');
  await link.waitFor();
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await link.getAttribute('href'), 'https://login.example.test/start');
  // The next poll asks for the code: the paste box shows, and the code goes in once.
  const box = agy.locator('input[aria-label="Code from the login page"]');
  await box.waitFor({ state: 'visible' });
  await box.fill('test-code-1');
  await button(agy, 'Send code').click();
  await until(() => isConnected(page, 'agy'), 'agy connected');
  assert.equal(await box.inputValue(), '', 'the code is cleared from the box');
  assert.deepEqual(mock.seen.setupPastes, ['agy']);
  assert.equal(await page.isEnabled('#setup-next'), true, 'Next is on once one agent is connected');
});

test('Claude Code (link and paste) connects too, so its plain model ids are listed', async () => {
  const claude = card(page, 'claude');
  await button(claude, 'Log in').click();
  const box = claude.locator('input[aria-label="Code from the login page"]');
  await box.waitFor({ state: 'visible' });
  await box.fill('test-code-2');
  await button(claude, 'Send code').click();
  await until(() => isConnected(page, 'claude'), 'claude connected');
  assert.deepEqual(mock.seen.setupPastes, ['agy', 'claude']);
});

test('a device-code login (codex): the code shows large with a copy button, and the login ends after two polls', async () => {
  const codex = card(page, 'codex');
  await button(codex, 'Log in').click();
  const code = codex.locator('.setup-code');
  await code.waitFor();
  assert.equal(await code.textContent(), 'WXYZ-4821');
  assert.ok(await code.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)) >= 24, 'the code is large');
  assert.equal(await button(codex, 'Copy').count(), 1);
  assert.equal(await codex.locator('input[aria-label="Code from the login page"]').isVisible(), false, 'no paste box for a code typed on the website');
  await until(() => isConnected(page, 'codex'), 'codex connected');
  assert.ok(mock.seen.setupLogins.includes('codex'));
});

test('a key box (OpenRouter) saves the key and shows only its fingerprint', async () => {
  const or = card(page, 'openrouter');
  // Built at run time, so no key-like text sits in the test file.
  const key = 'sk-or-' + crypto.randomBytes(12).toString('hex');
  const input = or.locator('input[type="password"]');
  await input.waitFor();
  await input.fill(key);
  await button(or, 'Save key').click();
  const status = or.locator('form:has(input[type="password"]) [role="status"]');
  await until(async () => /Key fingerprint: sha256:[0-9a-f]{12}$/.test(await status.textContent()), 'the fingerprint');
  assert.equal(await input.inputValue(), '', 'the key box is cleared');
  assert.equal((await or.textContent()).includes(key), false, 'the key is never shown back');
  assert.equal((await page.content()).includes(key), false, 'the key is not in the page');
  assert.deepEqual(mock.seen.setupKeys.map((k) => k.carrier), ['openrouter']);
  await until(() => isConnected(page, 'openrouter'), 'openrouter connected');
});

test('Next goes to the permissions: the warning shows, the greyed reason is there, and Save sends the switches', async () => {
  await page.click('#setup-next');
  await waitStep(page, 2);
  assert.equal(await page.locator('.setup-warn').textContent(), WARNING);
  const cant = page.locator('[data-perm="readOutside"] .perm-cant-item[data-carrier="codex"]');
  assert.equal(await cant.getAttribute('title'), 'Codex cannot limit reads outside its sandbox folders in this mode.');
  assert.equal(await cant.locator('.perm-why').isVisible(), false, 'on a wide screen the reason is a tooltip');
  const internet = page.locator('[data-perm="internet"] input');
  assert.equal(await internet.isChecked(), true);
  await page.click('[data-perm="internet"] .switch');
  assert.equal(await internet.isChecked(), false);
  await page.click('[data-perm="voice"] .switch');
  await page.click('[data-perm="runCommands"] .seg:has-text("Off")');
  const folders = page.locator('[data-perm="projectFolders"]');
  await folders.locator('input').fill('/srv/projects-demo');
  await button(folders, 'Add folder').click();
  await page.screenshot({ path: path.join(SHOTS, 'setup-2-desktop.png') });
  await page.click('#setup-next');
  await waitStep(page, 3);
  assert.deepEqual(mock.seen.setupPerms.at(-1), {
    projectFolders: ['/srv/projects-demo'], runCommands: 'off', startAgents: 'ask-edits', readOutside: false, internet: false,
    gitCommit: 'ask', desktop: false, sharedBrowser: false, voice: true, outside: false,
  });
});

test('step 3 lists only the models of connected agents; Start opens the normal UI on the PM chat', async () => {
  const values = await page.locator('.setup-models input').evaluateAll((els) => els.map((e) => e.value));
  assert.ok(values.includes('claude-sonnet-5-5'), 'plain Claude ids');
  assert.ok(values.includes('codex/gpt-6.3-astra'));
  assert.ok(values.includes('agy/gemini-4-carbon-medium'));
  assert.equal(values.some((v) => v.startsWith('opencode/') || v.startsWith('local/') || v.startsWith('claude2/')), false, 'not connected, or not a PM model');
  assert.ok(values.length <= 9, 'a short list');
  await page.locator('.setup-model:has(input[value="codex/gpt-6.3-astra"]) input').check();
  await page.screenshot({ path: path.join(SHOTS, 'setup-3-desktop.png') });
  await page.click('#setup-next');
  await page.waitForSelector('#setup', { state: 'hidden' });
  assert.deepEqual(mock.seen.setupDone, ['codex/gpt-6.3-astra']);
  await until(() => page.evaluate(() => document.getElementById('tab-pm').getAttribute('aria-selected') === 'true'), 'the PM tab is open');
});

test('Settings has a First run section that reopens step 1 and step 2', async () => {
  await page.click('#btn-menu');
  await page.locator('#drawer').waitFor({ state: 'visible' });
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  await page.click('#fr-agents');
  await page.waitForSelector('#setup:not(.hidden)');
  assert.equal(await stepText(page), 'Step 1 of 3: Plug in your agent');
  assert.equal(await page.locator('#setup-close').textContent(), 'Back to Anvil');
  await page.click('#setup-next');
  await waitStep(page, 2);
  await page.click('#setup-next');   // Save and close: a reopened flow does not go on to Start
  await page.waitForSelector('#setup', { state: 'hidden' });
  assert.deepEqual(mock.seen.setupDone, ['codex/gpt-6.3-astra'], 'reopening does not start again');
  await page.click('#btn-menu');
  await page.locator('#drawer').waitFor({ state: 'visible' });
  await page.click('#btn-settings');
  await page.waitForSelector('.modal.wide');
  await page.click('#fr-perms');
  await waitStep(page, 2);
  assert.equal(await page.locator('.setup-warn').textContent(), WARNING);
  // The switches show the saved values from the earlier save (voice on, internet off, run commands Off), not the defaults.
  assert.equal(await page.locator('[data-perm="voice"] input').isChecked(), true, 'saved voice is on');
  assert.equal(await page.locator('[data-perm="internet"] input').isChecked(), false, 'saved internet is off');
  assert.equal(await page.locator('[data-perm="runCommands"] .seg:has-text("Off")').getAttribute('aria-checked'), 'true');
  await page.click('#setup-close');
  await page.waitForSelector('#setup', { state: 'hidden' });
});

test('the desktop flow raised no page errors', () => {
  assert.deepEqual(pageErrors, []);
});

test('a 390 px phone runs the whole flow, with nothing wider than the screen', async () => {
  const phone = await startApp(false);
  const p = phone.page;
  try {
    await phone.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.setMinimumSize(0, 0);
      w.setContentSize(390, 844);
    });
    await until(() => p.evaluate(() => window.innerWidth === 390), 'the window is 390 px wide');
    assert.deepEqual(await overflowing(p), [], 'step 1 fits');
    await p.screenshot({ path: path.join(SHOTS, 'setup-1-phone.png') });
    await button(card(p, 'codex'), 'Log in').click();
    await until(() => isConnected(p, 'codex'), 'codex connected on the phone');
    await p.click('#setup-next');
    await waitStep(p, 2);
    assert.equal(await p.locator('[data-perm="readOutside"] .perm-why').isVisible(), true, 'on a phone the reason is text');
    assert.deepEqual(await overflowing(p), [], 'step 2 fits');
    await p.screenshot({ path: path.join(SHOTS, 'setup-2-phone.png') });
    await p.click('#setup-next');
    await waitStep(p, 3);
    assert.deepEqual(await overflowing(p), [], 'step 3 fits');
    await p.screenshot({ path: path.join(SHOTS, 'setup-3-phone.png') });
    await p.click('#setup-next');
    await p.waitForSelector('#setup', { state: 'hidden' });
    await until(() => p.evaluate(() => document.getElementById('tab-pm').getAttribute('aria-selected') === 'true'), 'the PM tab on the phone');
  } finally {
    await phone.close();
  }
});

test('no listed model comes from the connected agent: the warning shows, and Start finishes the first run with no model sent', async () => {
  // OpenRouter has no model in the PM list, so with only its key saved step 3 lists nothing.
  const solo = await startApp(false);
  const p = solo.page;
  try {
    const or = card(p, 'openrouter');
    const key = 'sk-or-' + crypto.randomBytes(12).toString('hex');
    await or.locator('input[type="password"]').fill(key);
    await button(or, 'Save key').click();
    await until(() => isConnected(p, 'openrouter'), 'openrouter connected');
    await p.click('#setup-next');
    await waitStep(p, 2);
    await p.click('#setup-next');
    await waitStep(p, 3);
    assert.equal(await p.locator('.setup-models input').count(), 0, 'no model in the list');
    assert.match(await p.locator('.setup-warn').textContent(), /Start anyway and pick one in Settings/);
    await p.screenshot({ path: path.join(SHOTS, 'setup-3-no-model.png') });
    await p.click('#setup-next');
    await p.waitForSelector('#setup', { state: 'hidden' });
    assert.deepEqual(solo.mock.seen.setupDone, [null], 'done was sent with no model');
    await until(() => p.evaluate(() => document.getElementById('tab-pm').getAttribute('aria-selected') === 'true'), 'the PM tab is open');
  } finally {
    await solo.close();
  }
});

test('a save the server refuses shows the reason above the buttons, and the user stays on the step', async () => {
  const solo = await startApp(false);
  const p = solo.page;
  try {
    // One agent connected (OpenRouter key), so Next goes on to the permissions.
    const or = card(p, 'openrouter');
    await or.locator('input[type="password"]').fill('sk-or-' + crypto.randomBytes(12).toString('hex'));
    await button(or, 'Save key').click();
    await until(() => isConnected(p, 'openrouter'), 'openrouter connected');
    await p.click('#setup-next');
    await waitStep(p, 2);
    solo.mock.seen.setupPermsError = 'unknown permission "pm"';
    await p.click('#setup-next');
    const err = p.locator('#setup-error');
    await until(() => err.isVisible(), 'the error shows');
    assert.equal(await err.textContent(), 'unknown permission "pm"');
    assert.equal(await err.getAttribute('role'), 'alert');
    // The reason sits above the buttons, so it is in view without scrolling the list.
    const e = await err.boundingBox();
    const go = await p.locator('#setup-next').boundingBox();
    assert.ok(e.y + e.height <= go.y + 1, 'the error is above the Save button');
    await p.screenshot({ path: path.join(SHOTS, 'setup-2-save-error.png') });
    await waitStep(p, 2);
    assert.equal(await p.locator('#setup-next').isEnabled(), true, 'Save can be tried again');
    // The next save works: the reason goes away and the step moves on.
    solo.mock.seen.setupPermsError = null;
    await p.click('#setup-next');
    await waitStep(p, 3);
    assert.equal(await err.isVisible(), false, 'the old reason is gone');
  } finally {
    await solo.close();
  }
});
