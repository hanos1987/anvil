'use strict';
// First-run backend (server/setup.js, server/carrier-connect.js, server/carrier-models.js, bin/anvil-connect): the AI list, the
// login tab (install, sign in, a failure and another try), the models each CLI lists, the key route, and the finish step. The CLIs and their installers are stand-ins on a clean HOME (test/fake/carrier-clis.js); no real account is
// touched and no real key is used (keys are built at run time).
const { test, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pty = require('node-pty');
const { create, cleanKey, writeKeyFile } = require('../server/setup');
const { stripAnsi, signedInFrom, addUserBin } = require('../server/carrier-login');
const { CARRIERS } = require('../server/carrier-defs');
const { parseCodex, parseLines } = require('../server/carrier-models');
const settingsModule = require('../server/settings');
const { makeWorld, GOOD_CODE, LINK } = require('./fake/carrier-clis');

const ORIGINAL = { PATH: process.env.PATH, HOME: process.env.HOME };
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A settings stub: get() and update() (setup and pm are merged; the rest is not kept).
function fakeSettings(initial = {}) {
  const state = { setup: { done: false }, permissions: {}, ...initial };
  const updates = [];
  return {
    updates,
    state,
    get: () => JSON.parse(JSON.stringify(state)),
    update(patch) {
      updates.push(patch);
      if (patch.setup) state.setup = { ...state.setup, ...patch.setup };
      if (patch.pm) state.pm = { ...(state.pm || {}), ...patch.pm };
      if (patch.agents) state.agents = { ...(state.agents || {}), ...patch.agents };
      return this.get();
    },
  };
}

let dir = null;
let world = null;
let setup = null;
let routes = null;
let settings = null;
let ctx = null;
let tabs = []; // the login tabs opened: { id, name, argv, cwd, proc, text, open }
const seen = []; // every reply made in a test: checked for the keys that must never show

// Terminal tabs without tmux: each runs its command in a pseudo-terminal, as a tab does.
function fakeTabs() {
  const agents = {
    async openShell({ name, argv, cwd }) {
      const tab = { id: `tab-${tabs.length + 1}`, name, argv, cwd, text: '', open: true };
      // The double-click test needs only the tab lifecycle. Never start a vendor installer on Windows.
      if (process.platform === 'win32') {
        tab.proc = { kill() { tab.open = false; } };
        tabs.push(tab);
        return { id: tab.id, tmuxSession: 'anvil-' + tab.id };
      }
      tab.proc = pty.spawn(argv[0], argv.slice(1), { cols: 120, rows: 30, cwd, env: process.env });
      tab.proc.onData((d) => { tab.text += d; });
      tab.proc.onExit(() => { tab.open = false; });
      tabs.push(tab);
      return { id: tab.id, tmuxSession: `anvil-${tab.id}` };
    },
    async remove(id) {
      const tab = tabs.find((t) => t.id === id);
      if (tab.open) tab.proc.kill();
    },
  };
  return { agents, tmux: { hasSession: async (session) => tabs.some((t) => `anvil-${t.id}` === session && t.open) } };
}

// A clean machine: an empty HOME and only the stand-ins' folder on PATH, plus ~/.local/bin, which the server adds at its start.
function newWorld() {
  dir = fs.mkdtempSync(path.join(ROOT, 'run-'));
  world = makeWorld(dir);
  process.env.HOME = world.home;
  process.env.PATH = world.bin;
  addUserBin();
}

function newSetup(extra = {}) {
  newWorld();
  settings = fakeSettings();
  ctx = { settings, bus: new EventEmitter(), config: { home: path.join(dir, 'anvil') }, ...fakeTabs() };
  setup = create(ctx, {
    requireOwner: () => {},
    statusTtlMs: 0,
    openrouterKeyFile: path.join(dir, 'sub', '.openrouter_key'),
    ...extra,
  });
  routes = setup.routes;
}

async function call(method, urlPath, body = {}) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(urlPath);
    if (m) {
      const out = await r.fn(m, body, new URLSearchParams(), {}, {});
      seen.push(JSON.stringify(out));
      return out;
    }
  }
  throw new Error(`no route ${method} ${urlPath}`);
}

async function waitFor(fn, ok, ms = 8000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    last = await fn();
    if (ok(last)) return last;
    await sleep(50);
  }
  throw new Error(`timed out; last reply had state ${last && last.state}`);
}

async function rejectsWith(promise, status) {
  await assert.rejects(promise, (e) => e.status === status);
}

afterEach(() => {
  for (const tab of tabs) if (tab.open) tab.proc.kill();
  tabs = [];
});

after(() => {
  Object.assign(process.env, ORIGINAL);
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 8 });
});

const signIn = (name) => { world.install(name); fs.writeFileSync(world.state(`${name}-in`), ''); };
const carrier = async (id) => (await call('GET', '/api/setup')).carriers.find((c) => c.id === id);
const connect = (id, body) => call('POST', `/api/setup/connect/${id}`, body);
const stageOf = (id, stage) => waitFor(() => call('GET', `/api/setup/connect/${id}`), (r) => r.stage === stage, 15000);
const tabShows = (text, n = tabs.length - 1) => waitFor(async () => tabs[n].text, (t) => t.includes(text), 15000);

test('helpers: ANSI and control characters are removed, and sign-in words are read', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m text\r\n'), 'red text\n');
  assert.equal(stripAnsi('a\u0007b\u0000c'), 'abc');
  assert.equal(signedInFrom({ code: 0, output: 'Logged in as someone' }), true);
  assert.equal(signedInFrom({ code: 1, output: '' }), false);
  assert.equal(signedInFrom({ code: 0, output: 'Not logged in' }), false);
  assert.equal(signedInFrom({ code: 0, output: '{"logged_in": false}' }), false);
  const env = { PATH: '/usr/bin' };
  addUserBin(env);
  addUserBin(env);
  assert.equal(env.PATH, ['/usr/bin', ...require('../server/programs').vendorDirs()].join(path.delimiter), 'added once, at the end');
});

test('the list: four names on the first run in order, the rest only under More, each with the exact commands it runs', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  const { carriers } = await call('GET', '/api/setup');
  assert.deepEqual(carriers.filter((c) => c.firstRun).map((c) => c.name), ['Claude', 'Codex', 'Antigravity (Google Gemini)', 'Muse']);
  assert.deepEqual(carriers.filter((c) => !c.firstRun).map((c) => c.id), ['openrouter']);
  assert.match(carriers.find((c) => c.id === 'openrouter').name, /usage meter only/);
  const cmds = carriers.filter((c) => c.firstRun).map((c) => [c.installCmd, c.loginCmd, c.statusCmd]);
  assert.deepEqual(cmds, [
    ['curl -fsSL https://claude.ai/install.sh | bash', 'claude auth login', 'claude auth status'],
    ['curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh', 'codex login --device-auth', 'codex login status'],
    ['curl -fsSL https://antigravity.google/cli/install.sh | bash', 'agy login --no-browser', 'agy login --status'],
    ['curl -fsSL https://dev.meta.ai/install.sh | bash', 'muse login', 'muse exec --list-models'],
  ]);
  assert.deepEqual(carriers.filter((c) => c.keyOption).map((c) => c.id), ['codex', 'muse', 'openrouter']);
  for (const c of carriers) assert.ok(c.pays, `${c.id} says who pays`);
});

test('a missing CLI: the tab installs it, signs in, and the server reads its models (Claude has no list: the fixed one)', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  assert.equal((await carrier('claude')).detail, 'Not installed');
  const { agentId } = await connect('claude');
  assert.equal(agentId, 'tab-1');
  assert.equal(tabs[0].name, 'Claude sign-in');
  assert.equal(tabs[0].cwd, world.home);
  await tabShows('Paste code here');
  assert.ok(tabs[0].text.includes('$ curl -fsSL https://claude.ai/install.sh | bash'), 'the install command is shown');
  assert.ok(tabs[0].text.includes('$ claude auth login'), 'the login command is shown');
  assert.ok(tabs[0].text.includes(LINK));
  const going = await stageOf('claude', 'login');
  assert.match(going.message, /^Sign in to Claude in the terminal below/);
  assert.equal(going.agentId, 'tab-1');
  tabs[0].proc.write(`${GOOD_CODE}\r`);
  assert.equal((await stageOf('claude', 'done')).message, 'Signed in to Claude.');
  assert.equal((await carrier('claude')).detail, 'Signed in');
  const { groups } = await call('GET', '/api/setup/models');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].listed, false);
  assert.match(groups[0].note, /not checked against your account/);
  assert.equal(groups[0].prefer, 'claude-sonnet-5-6');
  assert.ok(groups[0].models.length > 2 && groups[0].models.every((m) => m.id.startsWith('claude-')), 'no second-account ids');
  await call('POST', '/api/setup/connect/claude/close');
  await waitFor(async () => tabs[0], (t) => !t.open);
  await rejectsWith(call('GET', '/api/setup/connect/claude'), 404);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'anvil', 'sign-in-tabs')), [], 'the report is gone');
  assert.ok(seen.every((t) => !t.includes(GOOD_CODE)), 'what was typed in the terminal is in no reply');
});

test('installed but signed out: no install, a wrong code says so, and Enter in the terminal tries again', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('agy');
  assert.equal((await carrier('agy')).detail, 'Not signed in');
  await connect('agy');
  await tabShows('Paste code here');
  assert.equal(tabs[0].text.includes('install.sh'), false);
  tabs[0].proc.write('wrong-code\r');
  const failed = await stageOf('agy', 'failed');
  assert.equal(failed.message, 'The sign-in did not finish. The terminal says why.');
  await tabShows('Press Enter to try again.');
  tabs[0].text = '';
  tabs[0].proc.write('\r');
  await tabShows('Paste code here');
  tabs[0].proc.write(`${GOOD_CODE}\r`);
  await stageOf('agy', 'done');
  const { groups } = await call('GET', '/api/setup/models');
  assert.deepEqual(groups[0].models, [{ id: 'agy/gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'agy/gemini-9-test-low', label: 'Gemini 9 Test (Low)' }]);
  assert.equal(groups[0].listed, true);
});

test('Ctrl+C stops the login, not the tab: it says cancelled and offers another try', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('agy');
  await connect('agy');
  await tabShows('Paste code here');
  tabs[0].proc.write('\u0003');
  assert.equal((await stageOf('agy', 'failed')).message, 'It was cancelled.');
  await tabShows('Press Enter to try again.');
  assert.equal(tabs[0].open, true);
});

test('a download that fails is a failed install, though the shell after the pipe ends well; no curl at all says how to get it', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  fs.writeFileSync(world.state('curl-down'), '');
  await connect('claude');
  assert.equal((await stageOf('claude', 'failed')).message, 'Claude was not installed. The terminal says why.');
  assert.ok(tabs[0].text.includes('Could not resolve host'));
  fs.unlinkSync(path.join(world.bin, 'curl'));
  await connect('claude');
  await waitFor(async () => tabs[0], (t) => !t.open);
  assert.match((await stageOf('claude', 'failed')).message, /needs curl.*sudo apt install curl$/);
});

test('a terminal that is closed says so, and an unknown or key-only name has no sign-in tab', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('claude');
  await connect('claude');
  await tabShows('Paste code here');
  tabs[0].proc.kill();
  assert.match((await stageOf('claude', 'closed')).message, /closed before the sign-in finished/);
  await rejectsWith(connect('openrouter'), 400);
  await rejectsWith(connect('nope'), 400);
  await rejectsWith(connect('constructor'), 400);
  assert.equal(tabs.length, 1);
});

test('a double click opens one tab, and a new start closes the tab before it', async () => {
  newSetup();
  world.install('claude');
  const [a, b] = await Promise.all([connect('claude'), connect('claude')]);
  assert.equal(a.agentId, b.agentId);
  await connect('claude');
  assert.equal(tabs.length, 2);
  await waitFor(async () => tabs[0], (t) => !t.open);
  assert.equal(tabs[1].open, true);
});

test('sign in again: a CLI that is signed in still runs its login', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  signIn('claude');
  await connect('claude', { again: true });
  await tabShows('Paste code here');
  tabs[0].proc.write('wrong-code\r');
  await stageOf('claude', 'failed');
  await connect('claude');
  await stageOf('claude', 'done');
  assert.equal(tabs[1].text.includes('auth login'), false, 'without it, a signed-in CLI has nothing to run');
});

test('codex: the device login ends once the code is approved; its 1 MB catalog gives the listed models only, and they last', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  const told = [];
  ctx.bus.on('pm.models', (list) => told.push(list));
  await connect('codex');
  await tabShows('WXYZ-2345');
  fs.writeFileSync(world.state('codex-approved'), '');
  await stageOf('codex', 'done');
  const { groups } = await call('GET', '/api/setup/models');
  assert.equal(groups[0].note, "Codex's catalog, not checked against your account.");
  const want = [{ id: 'codex/gpt-6.3-astra', label: 'GPT-6.3-Astra (Codex)' }, { id: 'codex/gpt-7-test', label: 'GPT-7 bTest/b (Codex)' }];
  assert.deepEqual(groups[0].models, want, 'no hidden model, and no id that is an option');
  assert.deepEqual(told, [want], 'open pages are told');
  for (const list of [settingsModule.PM_MODELS, settingsModule.ACCEPTED_PM_MODELS]) assert.ok(list.includes('codex/gpt-7-test'));
  assert.deepEqual(await call('POST', '/api/setup/done', { pmModel: 'codex/gpt-7-test' }), { done: true });
  // A restart reads the saved list; a line someone put in the file that is no id is dropped.
  const file = path.join(dir, 'anvil', 'carrier-models.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.codex.push({ id: '../evil', label: 'x' });
  fs.writeFileSync(file, JSON.stringify(saved));
  const again = create(ctx, { requireOwner: () => {} });
  assert.deepEqual(again.addedModels(), want);
  fs.writeFileSync(file, '{ broken');
  assert.deepEqual(create(ctx, { requireOwner: () => {} }).addedModels(), [], 'a broken file does not stop the server');
});

test('a CLI that cannot list its models: the page is told, and gets the fixed list; a later read works', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  signIn('muse');
  fs.writeFileSync(world.state('muse-nolist'), '');
  const [g] = (await call('GET', '/api/setup/models')).groups;
  assert.equal(g.listed, false);
  assert.equal(g.note, "Muse could not list its models. This is Anvil's own list, not checked against your account.");
  assert.ok(g.models.some((m) => m.id === 'muse/muse-spark-1.3'));
  fs.unlinkSync(world.state('muse-nolist'));
  const now = await call('POST', '/api/setup/models/muse');
  assert.deepEqual(now.models.map((m) => m.id), ['muse/muse-spark-1.3', 'muse/muse-test-9.0']);
  fs.writeFileSync(world.state('muse-nolist'), '');
  const later = await call('POST', '/api/setup/models/muse');
  assert.equal(later.listed, false);
  assert.equal(later.models.some((m) => m.id === 'muse/muse-test-9.0'), false, 'the fixed list is the fixed list');
});

test('model lists are read strictly: prose, options, odd characters and junk give no model', () => {
  assert.deepEqual(parseLines('Available models:\n* gemini-4-neon\tNeon\n- gemini-pro-x\ngemini-4-one Gemini 4 One\nplease sign-in\nsigned-in as x\n--model x-1\na-1;rm\nGEMINI-4\n'),
    [{ id: 'gemini-4-neon', label: 'Neon' }, { id: 'gemini-pro-x', label: '' }, { id: 'gemini-4-one', label: 'Gemini 4 One' }]);
  assert.equal(parseLines(Array.from({ length: 500 }, (_, i) => `model-${i}`).join('\n')).length, 60);
  for (const bad of ['', 'null', '[]', '{"models": 5}', '{"models": [null, 5, {"slug": 5, "visibility": "list"}]}', '{"models"']) assert.deepEqual(parseCodex(bad), []);
});

test('use a key with the program missing: the tab installs it and stops there', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  await connect('codex', { installOnly: true });
  assert.equal((await stageOf('codex', 'models')).message, 'Checking that Codex is installed...', 'not "signed in"');
  assert.equal((await stageOf('codex', 'done')).message, 'Codex is installed.');
  assert.equal(tabs[0].text.includes('codex login'), false);
  assert.equal((await carrier('codex')).detail, 'Not signed in');
});

test('status: installed and signed out, then signed in; the permissions come with it', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('claude');
  const first = await call('GET', '/api/setup');
  assert.equal(first.done, false);
  const claude = first.carriers.find((c) => c.id === 'claude');
  assert.equal(claude.installed, true);
  assert.equal(claude.connected, false);
  signIn('claude');
  const now = await call('GET', '/api/setup');
  assert.equal(now.carriers.find((c) => c.id === 'claude').connected, true);
  assert.ok(now.permissions && typeof now.permissions.values === 'object');
  assert.ok(Array.isArray(now.permissions.meta));
});

test('GET /api/setup with every switch saved shows those values, not the defaults, and no other settings keys', async () => {
  newSetup();
  const saved = { projectFolders: ['/srv/projects'], runCommands: 'on', startAgents: 'on', readOutside: true, internet: true, gitCommit: 'on', desktop: true, sharedBrowser: true, voice: true, outside: true };
  settings = fakeSettings({ permissions: saved, pm: { model: 'pm-model' }, agents: { model: 'agent-model' } });
  setup = create({ settings }, { requireOwner: () => {}, statusTtlMs: 0, openrouterKeyFile: path.join(dir, 'sub', '.openrouter_key') });
  routes = setup.routes;
  const reply = await call('GET', '/api/setup');
  assert.deepEqual(reply.permissions.values, saved);
  assert.equal(reply.permissions.meta.length, 10);
});

for (const id of ['codex', 'muse']) {
  test(`${id}: a fast install is visible while sign-in is still waiting`, { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
    let t = 1000;
    newSetup({ statusTtlMs: 30000, now: () => t });
    assert.equal((await carrier(id)).installed, false);
    if (id === 'muse') fs.writeFileSync(world.state('muse-wait'), '');
    await connect(id);
    await stageOf(id, 'login');
    t += 20000;
    const during = await carrier(id);
    assert.equal(during.installed, true);
    assert.equal(during.connected, false);
  });
}

test('connected is cached for 30 seconds', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  let t = 1000;
  newSetup({ statusTtlMs: 30000, now: () => t });
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'claude').connected, false);
  signIn('claude');
  t += 10000;
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'claude').connected, false, 'still cached');
  t += 25000;
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'claude').connected, true, 'checked again after 30 s');
});

test('a key for OpenRouter is written to the key file with mode 600 (folder 700), and is never echoed', async () => {
  newSetup();
  const key = `sk-or-${crypto.randomBytes(20).toString('hex')}`;
  const saved = await call('POST', '/api/setup/key/openrouter', { key });
  assert.equal(saved.saved, true);
  assert.match(saved.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(seen.some((t) => t.includes(key)), false, 'the key is in no reply');
  const file = path.join(dir, 'sub', '.openrouter_key');
  assert.equal(fs.readFileSync(file, 'utf8').trim(), key);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'openrouter').connected, true);
});

test('a key for codex goes on stdin of its own key command: never in the arguments, never in a reply', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('codex');
  const key = `sk-${crypto.randomBytes(20).toString('hex')}`;
  const saved = await call('POST', '/api/setup/key/codex', { key });
  assert.equal(saved.saved, true);
  assert.equal(fs.readFileSync(world.state('codex-key'), 'utf8'), key);
  assert.equal(fs.readFileSync(world.state('codex-argv'), 'utf8').includes(key), false);
  assert.equal(seen.some((t) => t.includes(key)), false);
});

test('a key for muse goes to muse auth set on stdin', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('muse');
  const key = `meta-${crypto.randomBytes(16).toString('hex')}`;
  assert.equal((await call('POST', '/api/setup/key/muse', { key })).saved, true);
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'muse').connected, true);
});

test('muse is signed in when it lists its models: not before, and not once it stops', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  world.install('muse');
  assert.deepEqual([(await carrier('muse')).installed, (await carrier('muse')).connected], [true, false]);
  fs.writeFileSync(world.state('muse-in'), '');
  assert.equal((await carrier('muse')).connected, true);
  fs.unlinkSync(world.state('muse-in'));
  assert.equal((await carrier('muse')).connected, false);
});

test('keys: too short, with a space, or for a carrier with no key are refused', async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/key/openrouter', { key: 'short' }), 400);
  await rejectsWith(call('POST', '/api/setup/key/openrouter', { key: 'has a space in it' }), 400);
  await rejectsWith(call('POST', '/api/setup/key/claude', { key: 'a-long-enough-key' }), 400);
  assert.equal(cleanKey('  abcdefgh  '), 'abcdefgh');
  assert.throws(() => cleanKey(''), (e) => e.status === 400);
});

test('done: needs a connected carrier, and the PM model must belong to a connected one', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'claude-sonnet-5-5' }), 400);
  signIn('agy');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'nope-model' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'codex/gpt-6.3-astra' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'claude-sonnet-5-5' }), 400);
  assert.equal(settings.updates.length, 0, 'nothing saved when refused');
  const reply = await call('POST', '/api/setup/done', { pmModel: 'agy/gemini-4-neon-high' });
  assert.deepEqual(reply, { done: true });
  assert.deepEqual(settings.updates[0], { setup: { done: true }, pm: { model: 'agy/gemini-4-neon-high' }, agents: { model: 'agy/gemini-4-neon-high' } });
  assert.equal(settings.state.setup.done, true);
});

test('only Claude, Codex, Antigravity or Muse finishes the first run: an OpenRouter key alone does not', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  await call('POST', '/api/setup/key/openrouter', { key: `sk-or-${crypto.randomBytes(20).toString('hex')}` });
  assert.equal((await carrier('openrouter')).connected, true);
  assert.deepEqual((await call('GET', '/api/setup/models')).groups, []);
  await assert.rejects(call('POST', '/api/setup/done', {}), (e) => e.status === 400 && /sign in to one of Claude, Codex, .*Muse first/.test(e.message));
  // These models are not of an AI on the list, so the first run does not take them, signed in or not.
  signIn('claude');
  for (const pmModel of ['opencode/glm-5.3-flash-free', 'local/qwen4-35b-a3b']) await rejectsWith(call('POST', '/api/setup/done', { pmModel }), 400);
  assert.equal(settings.state.setup.done, false);
  for (const id of ['claude', 'codex', 'agy', 'muse']) {
    newSetup();
    signIn(id);
    assert.deepEqual(await call('POST', '/api/setup/done', {}), { done: true }, id);
  }
});

test('the Muse note says whether the training mode is off for the runs Anvil starts', async (t) => {
  const saved = process.env.MUSE_CONTRIBUTOR_MODE;
  t.after(() => { if (saved === undefined) delete process.env.MUSE_CONTRIBUTOR_MODE; else process.env.MUSE_CONTRIBUTOR_MODE = saved; });
  newSetup();
  process.env.MUSE_CONTRIBUTOR_MODE = '0'; // deploy/anvil.service sets it
  assert.match((await carrier('muse')).note, /switched off\.$/);
  delete process.env.MUSE_CONTRIBUTOR_MODE; // the owner took that line out
  assert.match((await carrier('muse')).note, /Meta may train on your code.*not switched off/);
});

test('done with no PM model sent (blank counts as none): the first run finishes and the PM and agent models keep their settings', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  settings.state.pm = { model: 'claude-opus-5-5' };
  await rejectsWith(call('POST', '/api/setup/done', {}), 400);
  signIn('agy');
  assert.deepEqual(await call('POST', '/api/setup/done', {}), { done: true });
  assert.deepEqual(settings.updates[0], { setup: { done: true } });
  assert.equal(settings.state.setup.done, true);
  assert.equal(settings.state.pm.model, 'claude-opus-5-5');
  assert.deepEqual(await call('POST', '/api/setup/done', { pmModel: '  ' }), { done: true });
});

test('done: an unknown PM model, or one that is not text, is refused and nothing is saved', async () => {
  newSetup();
  signIn('agy');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'nope-model' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 42 }), 400);
  assert.equal(settings.updates.length, 0);
  assert.equal(settings.state.setup.done, false);
});

test('done: a muse/ model is accepted by prefix once muse is connected', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async () => {
  newSetup();
  signIn('muse');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'muse/' }), 400);
  assert.deepEqual(await call('POST', '/api/setup/done', { pmModel: 'muse/some-model-id' }), { done: true });
  assert.equal(settings.updates[0].pm.model, 'muse/some-model-id');
});

test('done: a muse/ model is refused while muse is not connected', async () => {
  newSetup();
  signIn('agy');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'muse/some-model-id' }), 400);
});

test('the owner check runs on every route and a refusal stops the call', async () => {
  dir = fs.mkdtempSync(path.join(ROOT, 'run-'));
  const guard = () => {
    throw Object.assign(new Error('only the owner may use this route'), { status: 403 });
  };
  setup = create({ settings: fakeSettings() }, { requireOwner: guard, openrouterKeyFile: path.join(dir, '.openrouter_key') });
  routes = setup.routes;
  await rejectsWith(call('GET', '/api/setup'), 403);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'agy/gemini-4-neon-high' }), 403);
});

test('create needs requireOwner', () => {
  assert.throws(() => create({ settings: fakeSettings() }, {}), /requireOwner/);
});

test('writeKeyFile: a key file is written atomically', () => {
  const folder = path.join(dir || ROOT, 'write-test');
  const file = path.join(folder, '.key');
  writeKeyFile(file, 'abcdefgh1234');
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdefgh1234\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(folder), ['.key']);
});

test('without terminal tabs the sign-in answers 501, and the owner check runs before a tab opens', async () => {
  newWorld();
  settings = fakeSettings();
  setup = create({ settings }, { requireOwner: () => {} });
  routes = setup.routes;
  await rejectsWith(connect('claude'), 501);
  const guard = () => {
    throw Object.assign(new Error('only the owner may use this route'), { status: 403 });
  };
  setup = create({ settings, config: { home: dir }, ...fakeTabs() }, { requireOwner: guard });
  routes = setup.routes;
  await rejectsWith(connect('claude'), 403);
  await rejectsWith(call('GET', '/api/setup/connect/claude'), 403);
  await rejectsWith(call('POST', '/api/setup/connect/claude/close'), 403);
  await rejectsWith(call('GET', '/api/setup/models'), 403);
  await rejectsWith(call('POST', '/api/setup/models/codex'), 403);
  assert.equal(tabs.length, 0);
});

// ---- the first run on the real server: a fresh home, the switches, a sign-in, then Start ----

test('the first run on a real server: a fresh home shows the nine switches at their safe values, saved switches come back, and Start finishes', { skip: process.platform === 'win32' && 'Uses the Unix shell installer and fake CLI scripts. Windows installers run in the platform job' }, async (t) => {
  const net = require('net');
  const { spawnSync } = require('child_process');
  newWorld();
  const token = 'setup-http-' + crypto.randomBytes(12).toString('hex');
  const home = fs.mkdtempSync(path.join(ROOT, 'http-home-'));
  const runDir = `/run/anvil-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
  const sock = path.join(runDir, 'tmux.sock');
  // The only folder on this PATH is a stub: no real agent CLI is found, so the carriers are checked as not installed.
  const stubBin = path.join(ROOT, 'http-bin');
  fs.mkdirSync(stubBin, { recursive: true });
  fs.symlinkSync(path.join(__dirname, 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  const claudeProjects = path.join(ROOT, 'http-claude-projects');
  fs.mkdirSync(claudeProjects, { recursive: true });
  const wrappitList = path.join(ROOT, 'http-wrappit.json');
  fs.writeFileSync(wrappitList, '[]');
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port: p } = srv.address();
      srv.close(() => resolve(p));
    });
  });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANVIL_') && k !== 'TMUX')),
    PATH: stubBin,
    ANVIL_HOME: home,
    ANVIL_PORT: String(port),
    ANVIL_TOKEN: token,
    ANVIL_TMUX_SOCKET: sock,
    ANVIL_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'),
    ANVIL_WRAPPIT_PROJECTS: wrappitList,
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_DOCS_SEED: 'off',
    ANVIL_MODELS: path.join(ROOT, 'http-no-models'),
    ANVIL_CLAUDE_PROJECTS: claudeProjects,
    ANVIL_LOCAL_FILE: '/nonexistent-anvil-local',
    ANVIL_CLAUDE2_DIR: '/nonexistent-anvil-test',
  };
  const { start } = require('../server/index.js');
  const handle = await start({ env, log: () => {} });
  t.after(async () => {
    await handle.close();
    spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 8 });
  });
  const base = `http://127.0.0.1:${port}`;
  const send = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // Owner only: no token, no first-run page.
  assert.equal((await fetch(`${base}/api/setup`)).status, 401);

  // A fresh home: not done, and the nine switches at their safe values (voice off, the rest as the plan says). Desktop control
  // cannot work here (no ANVIL_DESKTOP=on), so it has no switch.
  const first = await send('GET', '/api/setup');
  assert.equal(first.status, 200);
  assert.equal(first.body.done, false);
  assert.deepEqual(first.body.permissions.values, {
    projectFolders: [], runCommands: 'ask', startAgents: 'ask-edits', readOutside: false, internet: true, gitCommit: 'off',
    desktop: false, sharedBrowser: false, voice: false, outside: false,
  });
  assert.equal(first.body.permissions.meta.length, 9);
  assert.equal(first.body.permissions.meta.some((m) => m.id === 'desktop'), false);

  // Changed switches are saved and come back; the ones not sent keep their values.
  const folder = path.join(home, 'projects-demo');
  const saved = await send('PUT', '/api/setup/permissions', { values: { voice: true, runCommands: 'on', projectFolders: [folder] } });
  assert.equal(saved.status, 200);
  const back = await send('GET', '/api/setup');
  assert.equal(back.body.permissions.values.voice, true);
  assert.equal(back.body.permissions.values.runCommands, 'on');
  assert.deepEqual(back.body.permissions.values.projectFolders, [folder]);
  assert.equal(back.body.permissions.values.internet, true);
  // Bad values are refused with the reason, and nothing changes.
  const unknown = await send('PUT', '/api/setup/permissions', { values: { pm: true } });
  assert.equal(unknown.status, 400);
  assert.match(JSON.stringify(unknown.body), /unknown permission/);
  const notBool = await send('PUT', '/api/setup/permissions', { values: { voice: 'yes' } });
  assert.equal(notBool.status, 400);
  assert.match(JSON.stringify(notBool.body), /voice must be true or false/);
  assert.equal((await send('GET', '/api/setup')).body.permissions.values.voice, true);
  // Put the switches back to the defaults.
  assert.equal((await send('PUT', '/api/setup/permissions', { values: { voice: false, runCommands: 'ask', projectFolders: [] } })).status, 200);

  // One AI must be signed in before Start: here Codex, with a key.
  assert.equal((await send('POST', '/api/setup/done', {})).status, 400);
  world.install('codex');
  assert.equal((await send('POST', '/api/setup/key/codex', { key: `sk-${crypto.randomBytes(16).toString('hex')}` })).status, 200);

  // The models the PM can run on: the one Codex listed is there, the ones of parts this machine lacks are not (server/extras.js).
  const { models } = (await send('GET', '/api/pm/models')).body;
  assert.ok(models.includes('codex/gpt-7-test') && models.includes('claude-sonnet-5-6'));
  assert.deepEqual(models.filter((id) => /^(local|claude2|opencode)\//.test(id)), []);

  // Start: the first run is done, and the carrier shows connected.
  const done = await send('POST', '/api/setup/done', {});
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { done: true });
  const after = await send('GET', '/api/setup');
  assert.equal(after.body.done, true);
  assert.equal(after.body.carriers.find((c) => c.id === 'codex').connected, true);
});
