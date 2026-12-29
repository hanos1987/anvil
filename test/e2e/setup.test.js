'use strict';
// Anvil first-run flow test (app/renderer/setup.js), in two parts.
// The real server on a clean HOME, with stand-in CLIs and installers (test/fake/carrier-clis.js): a name is clicked, the terminal
// tab installs and signs in, a failed sign-in is tried again, the flow comes back by itself, step 3 offers the models, and the PM
// starts. Then from Settings: Codex's own list, a key, a closed tab, and a server restart.
// The mock backend, for the rest: the permissions step, a phone, and a save the server refuses.
// Screenshots go to ANVIL_SETUP_SHOTS (default /tmp/anvil-e2e). No real account, key or download is used.
// Run: xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/setup.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { _electron } = require('playwright');
const { create } = require('./mock-backend');
const { makeWorld, GOOD_CODE } = require('../fake/carrier-clis');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = process.env.ANVIL_SETUP_SHOTS || '/tmp/anvil-e2e';
const TOKEN = 'setup-token-' + crypto.randomBytes(8).toString('hex');
const WARNING = 'The agent can do whatever the user Anvil runs as can do. Run Anvil as a normal user, not root.';
const NAMES = ['Claude', 'Codex', 'Antigravity (Google Gemini)', 'Muse'];

let real;   // the real server's test: { world, page, api, restart, close }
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
// Opens the desktop app on a backend, and waits for the first run's list.
async function openApp(url) {
  fs.mkdirSync(SHOTS, { recursive: true });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-setup-ud-'));
  const a = await _electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    // The test runs as root, so the sandbox is off; GPU is off so the busy graphics cards are never touched.
    args: ['--disable-gpu', '--no-sandbox', path.join(ROOT, 'app/main.js')],
    env: {
      ...process.env, ANVIL_URL: url, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: userData, ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: '/tmp/anvil-setup.sock',
      CUDA_VISIBLE_DEVICES: '', __GLX_VENDOR_LIBRARY_NAME: 'mesa', LIBGL_ALWAYS_SOFTWARE: '1',
    },
  });
  const p = await a.firstWindow();
  p.on('pageerror', (e) => pageErrors.push(e.message));
  await p.waitForSelector('#setup .setup-ai', { timeout: 15000 });
  return { app: a, page: p };
}
// The app on a mock whose first run is not done. before(url): runs before the page is loaded.
async function startApp(before = () => {}) {
  const m = await create({ token: TOKEN, setupDone: false }).listen();
  await before(m.url);
  const { app, page } = await openApp(m.url);
  return { mock: m, app, page, close: async () => { await app.close().catch(() => {}); await m.close(); } };
}
// The app on the real server, on a clean machine of stand-ins.
async function startReal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-e2e-'));
  const world = makeWorld(dir);
  fs.writeFileSync(path.join(dir, 'wrappit.json'), '[]');
  const sock = path.join(dir, 't.sock');
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer().once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port: n } = srv.address(); srv.close(() => resolve(n)); });
  });
  const url = `http://127.0.0.1:${port}`;
  const api = async (method, p, body) => {
    const r = await fetch(url + p, { method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return r.json();
  };
  let child = null;
  let log = '';
  const boot = async () => {
    child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
      // Only these: nothing of this machine's own agents, accounts or settings reaches the server.
      env: {
        PATH: world.bin, HOME: world.home, LANG: 'C.UTF-8', TMPDIR: os.tmpdir(), ANVIL_HOME: path.join(dir, 'data'), ANVIL_PORT: String(port), ANVIL_TOKEN: TOKEN,
        ANVIL_TMUX_SOCKET: sock, ANVIL_GUEST_PORT: 'off', ANVIL_VOICE: 'off', ANVIL_USAGE: 'off', ANVIL_DOCS_SEED: 'off', ANVIL_MODELS: path.join(dir, 'no-models'),
        ANVIL_WRAPPIT_PROJECTS: path.join(dir, 'wrappit.json'), ANVIL_CLAUDE_PROJECTS: path.join(dir, 'no-projects'), ANVIL_LOCAL_FILE: '/nonexistent-anvil-local',
        ANVIL_CLAUDE2_DIR: '/nonexistent-anvil-test', MUSE_CONTRIBUTOR_MODE: '0', // as in deploy/anvil.service
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log += d; });
    await until(() => fetch(`${url}/api/health`).then((r) => r.ok), 'the server to answer: ' + log, 20000);
  };
  const halt = () => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });
  await boot();
  const { app, page } = await openApp(url);
  return {
    world, app, page, api,
    restart: async () => { await halt(); await boot(); },
    close: async () => {
      await app.close().catch(() => {});
      await halt();
      spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---- helpers for the flow ----------------------------------------------------------------------------
const card = (p, id) => p.locator(`.setup-ai[data-carrier="${id}"]`);
const pick = (p, id) => card(p, id).locator('.setup-ai-pick');
const button = (loc, name) => loc.getByRole('button', { name, exact: true });
const stepText = (p) => p.locator('.setup-step-no').textContent();
const waitStep = (p, n) => until(async () => (await stepText(p)).startsWith(`Step ${n} of 3`), 'step ' + n);
// Nothing on the step is wider than the window: no sideways scrolling on a phone.
const overflowing = (p) => p.evaluate(() => [...document.querySelectorAll('#setup *')]
  .filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > window.innerWidth + 0.5)
  .map((e) => e.className || e.tagName).slice(0, 5));

// What the login tab's terminal shows (its lines joined, so a wrapped command reads as one).
const terminalText = (p) => p.evaluate(() => {
  const m = A.tabs.map.get(A.tabs.activeId);
  return m && m.kind === 'agent' ? m.view.text().replace(/\n/g, '') : '';
});
const terminalShows = (p, text) => until(async () => (await terminalText(p)).includes(text), `the terminal to show "${text}"`, 20000);
// What is really on screen in the middle of the view: the terminal, or the flow over it.
const onScreen = (p) => p.evaluate(() => {
  const r = document.getElementById('views').getBoundingClientRect();
  const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height * 0.6);
  return el.closest('#setup') ? 'setup' : el.closest('.agent-view .xterm') ? 'terminal' : el.className || el.tagName;
});
const barText = (p) => p.locator('.setup-bar-text').textContent();
// Types into the terminal through the keyboard, as a person does.
async function typeLine(p, text) {
  await p.locator('.agent-view:not(.hidden) .xterm').click();
  await p.keyboard.type(text);
  await p.keyboard.press('Enter');
}
const agentTabs = (p) => p.evaluate(() => [...A.tabs.map.values()].filter((m) => m.kind === 'agent').length);
async function openSettings(p, button) {
  await p.click('#btn-menu');
  await p.locator('#drawer').waitFor({ state: 'visible' });
  await p.click('#btn-settings');
  await p.waitForSelector('.modal.wide');
  await p.click(button);
  await p.waitForSelector('#setup:not(.hidden)');
}

before(async () => {
  real = await startReal();
});
after(async () => {
  if (real) await real.close();
});

test('a fresh install opens on the plain list of names, each with its state and the exact commands, before any click', async () => {
  const { page } = real;
  assert.equal(await stepText(page), 'Step 1 of 3: Pick your AI');
  assert.deepEqual(await page.locator('.setup-ai-name').allTextContents(), NAMES);
  assert.deepEqual(await page.locator('.setup-ai .setup-chip').allTextContents(), NAMES.map(() => 'Not installed'));
  assert.equal(await card(page, 'claude').locator('.setup-cmd').textContent(), 'curl -fsSL https://claude.ai/install.sh | bash\nclaude auth login\nclaude auth status');
  assert.match(await card(page, 'muse').locator('.setup-note').textContent(), /Anvil runs Muse with Meta's training mode .* switched off\.$/);
  assert.equal(await page.isDisabled('#setup-next'), true, 'Next is off until one is signed in');
  assert.equal(await onScreen(page), 'setup');
  await page.screenshot({ path: path.join(SHOTS, '1-list.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.screenshot({ path: path.join(SHOTS, '1-list-dark.png') });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
});

test('one click on Claude: the terminal tab is what is on screen, installs the missing CLI and runs its login', async () => {
  const { page } = real;
  await pick(page, 'claude').click();
  await terminalShows(page, 'Paste code here if prompted');
  const text = await terminalText(page);
  assert.ok(text.includes('$ curl -fsSL https://claude.ai/install.sh | bash'), text);
  assert.ok(text.includes('Installing claude'));
  assert.ok(text.includes('$ claude auth login'));
  assert.equal(await onScreen(page), 'terminal');
  assert.equal(await page.locator('#setup').isVisible(), false);
  await until(async () => /^Sign in to Claude in the terminal below/.test(await barText(page)), 'the bar says what to do');
  assert.equal(await page.locator('#setup-bar-retry').isVisible(), false);
  // The bar is slim, and above the terminal, not over it.
  const bar = await page.locator('#setup-bar').boundingBox();
  const term = await page.locator('.agent-view:not(.hidden) .xterm').boundingBox();
  assert.ok(bar.height < 70 && bar.y + bar.height <= term.y, `bar ${JSON.stringify(bar)}, terminal ${JSON.stringify(term)}`);
  await page.screenshot({ path: path.join(SHOTS, '2-terminal.png') });
});

test('a sign-in that fails says so in the bar; Try again opens a fresh one', async () => {
  const { page } = real;
  await typeLine(page, 'wrong-code');
  await until(() => page.locator('#setup-bar-retry').isVisible(), 'Try again');
  assert.equal(await barText(page), 'The sign-in did not finish. The terminal says why.');
  await terminalShows(page, 'Press Enter to try again.');
  assert.equal(await onScreen(page), 'terminal');
  await page.screenshot({ path: path.join(SHOTS, '2-terminal-failed.png') });
  await page.click('#setup-bar-retry');
  await until(async () => /^Sign in to Claude/.test(await barText(page)), 'the new sign-in');
  await terminalShows(page, 'Paste code here if prompted');
  assert.equal((await terminalText(page)).includes('install.sh'), false, 'it is installed now');
  assert.equal(await agentTabs(page), 1, 'the failed tab is gone');
});

test('signed in: Anvil goes on to the permissions by itself and closes the login tab', async () => {
  const { page, api } = real;
  await typeLine(page, GOOD_CODE);
  await page.waitForSelector('#setup:not(.hidden)', { timeout: 20000 });
  await waitStep(page, 2);
  assert.equal(await onScreen(page), 'setup');
  assert.equal(await agentTabs(page), 0);
  assert.equal(await page.locator('#setup-bar').count(), 0);
  await until(async () => (await api('GET', '/api/agents')).length === 0, 'the login tab is closed on the server');
  await page.click('#setup-back');
  assert.equal(await card(page, 'claude').locator('.setup-chip').textContent(), 'Signed in');
  // A name that is signed in needs no terminal: it goes on.
  await pick(page, 'claude').click();
  await waitStep(page, 2);
});

test('step 3 has a model picked, says the list is unchecked, and Start opens the PM, which runs on it', async () => {
  const { page, api } = real;
  await page.click('#setup-next');
  await waitStep(page, 3);
  await until(() => page.isEnabled('#setup-next'), 'the models are read');
  assert.equal(await page.locator('.setup-models input:checked').inputValue(), 'claude-sonnet-5-6');
  assert.equal(await page.locator('.setup-model-group .setup-hint').textContent(), "Anvil's own list, not checked against your account.");
  await page.screenshot({ path: path.join(SHOTS, '3-start.png') });
  await page.click('#setup-next');
  await page.waitForSelector('#setup', { state: 'hidden' });
  await until(() => page.evaluate(() => document.getElementById('tab-pm').getAttribute('aria-selected') === 'true'), 'the PM tab is open');
  const pm = await until(async () => { const s = (await api('GET', '/api/state')).pm; return s.status !== 'down' && s; }, 'the PM runs');
  assert.equal(pm.model, 'claude-sonnet-5-6');
});

test('from Settings the list has More; Codex signs in, comes back to the list, and its models join the PM menu', async () => {
  const { page, world } = real;
  world.install('codex');
  await openSettings(page, '#fr-agents');
  assert.deepEqual(await page.locator('.setup-ai-name').allTextContents(), [...NAMES, 'OpenRouter (usage meter only)']);
  assert.equal(await page.locator('.setup-more').textContent(), 'More');
  await page.screenshot({ path: path.join(SHOTS, '4-more.png') });
  await pick(page, 'codex').click();
  await terminalShows(page, 'WXYZ-2345');
  assert.equal(await onScreen(page), 'terminal');
  fs.writeFileSync(world.state('codex-approved'), '');
  await page.waitForSelector('#setup:not(.hidden)', { timeout: 20000 });
  assert.equal(await stepText(page), 'Step 1 of 3: Pick your AI');
  await until(async () => (await card(page, 'codex').locator('.setup-chip').textContent()) === 'Signed in', 'codex signed in');
  const menu = await page.locator('#pm-model option').evaluateAll((els) => els.map((e) => e.value));
  assert.ok(menu.includes('codex/gpt-7-test'));
  assert.equal(menu.includes('codex/codex-hidden-test'), false);
  assert.equal(await page.locator('#pm-model').inputValue(), 'claude-sonnet-5-6', 'the PM model stays');
});

test('an API key: the program is installed first, then the masked box takes the key, and only its fingerprint shows', async () => {
  const { page } = real;
  const muse = card(page, 'muse');
  await button(muse, 'Use an API key instead').click();
  await page.waitForSelector('#setup', { state: 'hidden' });
  const input = muse.locator('input[type="password"]');
  await input.waitFor({ timeout: 20000 });
  // Built at run time, so no key-like text sits in the test file.
  const key = 'test-' + crypto.randomBytes(12).toString('hex');
  await input.fill(key);
  await button(muse, 'Save key').click();
  await until(async () => (await muse.locator('.setup-chip').textContent()) === 'Signed in', 'muse signed in');
  assert.match(await muse.locator('form:has(input[type="password"]) [role="status"]').textContent(), /Key fingerprint: [0-9a-f]{8}$/);
  assert.equal(await input.inputValue(), '', 'the key box is cleared');
  assert.equal((await page.content()).includes(key), false, 'the key is not in the page');
});

test('a login tab closed with its x: the bar says so, and Back to the list goes back with nothing left running', async () => {
  const { page, api } = real;
  await pick(page, 'agy').click();
  await terminalShows(page, 'Paste code here if prompted');
  await page.locator('.tab.active .tab-x').click();
  await until(() => page.locator('#setup-bar-retry').isVisible(), 'Try again');
  assert.equal(await barText(page), 'The terminal tab was closed.');
  await page.click('#setup-bar-back');
  await page.waitForSelector('#setup:not(.hidden)');
  await until(async () => (await card(page, 'agy').locator('.setup-chip').textContent()) === 'Not signed in', 'agy is installed, not signed in');
  await until(async () => (await api('GET', '/api/agents')).length === 0, 'the login tab is closed on the server');
  await page.click('#setup-close');
});

test('the models a CLI listed are back after the server restarts and the page is loaded again', async () => {
  const { page, api, restart } = real;
  await restart();
  assert.ok((await api('GET', '/api/pm/models')).models.includes('codex/gpt-7-test'));
  await page.reload();
  await until(async () => (await page.locator('#pm-model option').evaluateAll((els) => els.map((e) => e.value))).includes('muse/muse-test-9.0'), 'the menu');
  assert.equal(await page.locator('#setup').count(), 0, 'the first run is done');
});

test('the permissions: the warning shows, the greyed reason is there, and Save sends the switches; reopened, they are kept', async () => {
  const m = await startApp();
  const { page, mock } = m;
  try {
    await pick(page, 'codex').click();
    await waitStep(page, 2);
    assert.deepEqual(mock.seen.setupConnects, ['codex']);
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
      gitCommit: 'off', desktop: false, sharedBrowser: false, voice: true, outside: false,
    });
    // Codex is the one signed in to, so its model is picked, and only its models are offered.
    await until(() => page.isEnabled('#setup-next'), 'the models are read');
    assert.equal(await page.locator('.setup-models input:checked').inputValue(), 'codex/gpt-6.3-astra');
    assert.ok((await page.locator('.setup-models input').evaluateAll((els) => els.map((e) => e.value))).every((v) => v.startsWith('codex/')));
    await page.click('#setup-next');
    await page.waitForSelector('#setup', { state: 'hidden' });
    assert.deepEqual(mock.seen.setupDone, ['codex/gpt-6.3-astra']);
    await openSettings(page, '#fr-perms');
    await waitStep(page, 2);
    // The switches show the saved values from the earlier save (voice on, internet off, run commands Off), not the defaults.
    assert.equal(await page.locator('[data-perm="voice"] input').isChecked(), true, 'saved voice is on');
    assert.equal(await page.locator('[data-perm="internet"] input').isChecked(), false, 'saved internet is off');
    assert.equal(await page.locator('[data-perm="runCommands"] .seg:has-text("Off")').getAttribute('aria-checked'), 'true');
    await page.click('#setup-next');   // Save and close: a reopened flow does not go on to Start
    await page.waitForSelector('#setup', { state: 'hidden' });
    assert.deepEqual(mock.seen.setupDone, ['codex/gpt-6.3-astra'], 'reopening does not start again');
  } finally {
    await m.close();
  }
});

test('an OpenRouter key alone does not unlock Next, on the first run or from Settings; a signed-in AI does', async () => {
  const m = await startApp((url) => fetch(`${url}/api/setup/key/openrouter`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'test-' + crypto.randomBytes(12).toString('hex') }),
  }));
  const { page } = m;
  try {
    assert.equal(await page.isDisabled('#setup-next'), true);
    await page.evaluate(() => A.setup.open(1));
    await card(page, 'openrouter').waitFor({ state: 'visible' });
    assert.match(await card(page, 'openrouter').locator('.setup-chip').getAttribute('class'), /\bok\b/, 'the key is saved');
    assert.match(await card(page, 'openrouter').locator('.setup-note').textContent(), /adds no models/);
    assert.equal(await page.isDisabled('#setup-next'), true);
    await pick(page, 'codex').click();
    await until(() => page.isEnabled('#setup-next'), 'Next once Codex is signed in');
  } finally {
    await m.close();
  }
});

test('a 390 px phone runs the whole flow, with nothing wider than the screen', async () => {
  const phone = await startApp();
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
    await pick(p, 'codex').click();
    await p.waitForSelector('#setup-bar');
    assert.ok((await p.locator('#setup-bar').boundingBox()).width <= 390, 'the bar fits');
    await waitStep(p, 2);
    assert.equal(await p.locator('[data-perm="readOutside"] .perm-why').isVisible(), true, 'on a phone the reason is text');
    assert.deepEqual(await overflowing(p), [], 'step 2 fits');
    await p.screenshot({ path: path.join(SHOTS, 'setup-2-phone.png') });
    await p.click('#setup-next');
    await waitStep(p, 3);
    await until(() => p.isEnabled('#setup-next'), 'the models are read');
    assert.deepEqual(await overflowing(p), [], 'step 3 fits');
    await p.screenshot({ path: path.join(SHOTS, 'setup-3-phone.png') });
    await p.click('#setup-next');
    await p.waitForSelector('#setup', { state: 'hidden' });
    await until(() => p.evaluate(() => document.getElementById('tab-pm').getAttribute('aria-selected') === 'true'), 'the PM tab on the phone');
  } finally {
    await phone.close();
  }
});

test('a save the server refuses shows the reason above the buttons, and the user stays on the step', async () => {
  const solo = await startApp();
  const p = solo.page;
  try {
    await pick(p, 'codex').click();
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

test('no page raised an error', () => {
  assert.deepEqual(pageErrors, []);
});
