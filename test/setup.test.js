'use strict';
// First-run backend (server/setup.js, server/carrier-login.js): the carrier logins through fake CLIs on PATH (a link and a paste,
// a device code, cancel, expiry), connected checks, the key and local-server routes, and the finish step. The fake CLIs are
// small shell scripts in a temp folder; no real account is touched and no real key is used (keys are built at run time).
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { create, cleanServerUrl, cleanKey, writeKeyFile } = require('../server/setup');
const { stripAnsi, findLink, findDeviceCode, asksForPaste, signedInFrom, findOnPath } = require('../server/carrier-login');

const ORIGINAL_PATH = process.env.PATH;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-test-'));
const BIN = path.join(ROOT, 'bin');
const CORE = path.join(ROOT, 'core'); // only the tools the fake scripts use (sleep, touch, cat), so real CLIs stay off PATH
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The fake CLIs. Each reads its state from files in $FAKE_DIR (set per test). They print what the real ones print, in outline.
const FAKES = {
  // Link, then a paste prompt; the right code signs in.
  agy: `#!/bin/sh
D="$FAKE_DIR"
if [ "$1" = login ] && [ "$2" = --status ]; then [ -f "$D/agy-in" ] && exit 0; echo "not signed in"; exit 1; fi
if [ "$1" = login ]; then
  echo "Visit https://accounts.example.test/oauth?client=fake to sign in."
  printf "Paste code here if prompted > "
  read code
  if [ "$code" = "$FAKE_CODE" ]; then touch "$D/agy-in"; echo "Successfully logged in."; exit 0; fi
  echo "error: invalid code"; exit 1
fi
exit 2
`,
  // A link and a one-time code; no paste. Signs in once the test writes the approval file.
  codex: `#!/bin/sh
D="$FAKE_DIR"
if [ "$1" = login ] && [ "$2" = status ]; then [ -f "$D/codex-in" ] && { echo "Logged in"; exit 0; }; echo "Not logged in"; exit 1; fi
if [ "$1" = login ] && [ "$2" = --device-auth ]; then
  echo "Open https://auth.example.test/device in your browser"
  echo "and enter this one-time code:"
  echo "  WXYZ-2345"
  i=0; while [ ! -f "$D/codex-approved" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done
  [ -f "$D/codex-approved" ] || exit 1
  touch "$D/codex-in"; echo "Successfully logged in"; exit 0
fi
if [ "$1" = login ] && [ "$2" = --with-api-key ]; then
  printf '%s\\n' "$*" > "$D/codex-argv"; read k; printf '%s' "$k" > "$D/codex-key"; touch "$D/codex-in"; exit 0
fi
exit 2
`,
  // A link, then waits for a long time (cancel and expiry tests).
  claude: `#!/bin/sh
D="$FAKE_DIR"
if [ "$1" = auth ] && [ "$2" = status ]; then [ -f "$D/claude-in" ] && exit 0; echo "Not logged in"; exit 1; fi
if [ "$1" = auth ] && [ "$2" = login ]; then echo "Open https://accounts.example.test/claude to sign in"; exec sleep 30; fi
exit 2
`,
  // Status is "muse usage --json": exit 0 when signed in. The key goes in on stdin.
  muse: `#!/bin/sh
D="$FAKE_DIR"
if [ "$1" = usage ]; then [ -f "$D/muse-in" ] && { echo '{"ok": true}'; exit 0; }; echo '{"logged_in": false}'; exit 1; fi
if [ "$1" = auth ] && [ "$2" = set ]; then read k; touch "$D/muse-in"; exit 0; fi
exit 2
`,
};

function setPath() {
  fs.mkdirSync(BIN, { recursive: true });
  fs.mkdirSync(CORE, { recursive: true });
  for (const tool of ['sleep', 'touch', 'cat']) {
    const real = findOnPath(tool, ORIGINAL_PATH);
    fs.symlinkSync(real, path.join(CORE, tool));
  }
  for (const [name, body] of Object.entries(FAKES)) {
    const file = path.join(BIN, name);
    fs.writeFileSync(file, body);
    fs.chmodSync(file, 0o755);
  }
  // opencode is left off PATH on purpose: it shows as not installed.
  process.env.PATH = `${BIN}${path.delimiter}${CORE}`;
}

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
let setup = null;
let routes = null;
let settings = null;
const seen = []; // every reply made in a test: checked for the codes and keys that must never show

function newSetup(extra = {}) {
  dir = fs.mkdtempSync(path.join(ROOT, 'run-'));
  process.env.FAKE_DIR = dir;
  process.env.FAKE_CODE = `code-${crypto.randomBytes(6).toString('hex')}`;
  settings = fakeSettings();
  setup = create({ settings }, {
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

before(() => setPath());

afterEach(() => {
  if (setup) setup.close();
  setup = null;
  process.env.FAKE_CODE = '';
});

after(() => {
  process.env.PATH = ORIGINAL_PATH;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('helpers: ANSI and control characters are removed, links and codes are read, sign-in words are read', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m text\r\n'), 'red text\n');
  assert.equal(stripAnsi('a\u0007b\u0000c'), 'abc');
  assert.equal(findLink('Open https://accounts.example.test/x?y=1. then'), 'https://accounts.example.test/x?y=1');
  assert.equal(findLink('Open https://accounts.example.test/x'), null, 'a link is taken only once a space follows it');
  assert.equal(findDeviceCode('enter this one-time code:\n  WXYZ-2345\n'), 'WXYZ-2345');
  assert.equal(findDeviceCode('no code here'), null);
  assert.equal(asksForPaste('Paste code here if prompted > '), true);
  assert.equal(asksForPaste('Signed in'), false);
  assert.equal(signedInFrom({ code: 0, output: 'Logged in as someone' }), true);
  assert.equal(signedInFrom({ code: 1, output: '' }), false);
  assert.equal(signedInFrom({ code: 0, output: 'Not logged in' }), false);
  assert.equal(signedInFrom({ code: 0, output: '{"logged_in": false}' }), false);
});

test('link and paste flow (agy-like): the link shows, the paste prompt appears, the code goes in, and the status check says connected', async () => {
  newSetup();
  const start = await call('POST', '/api/setup/login/agy/start');
  assert.match(start.session, /^[0-9a-f]{16}$/);
  const asking = await waitFor(() => call('GET', `/api/setup/login/agy/${start.session}`), (r) => r.state === 'need-paste');
  assert.equal(asking.url, 'https://accounts.example.test/oauth?client=fake');
  const done = await call('POST', `/api/setup/login/agy/${start.session}/paste`, { code: process.env.FAKE_CODE });
  assert.notEqual(done.state, 'need-paste', 'the paste prompt is gone once the code is in');
  const final = await waitFor(() => call('GET', `/api/setup/login/agy/${start.session}`), (r) => r.state === 'done');
  assert.equal(final.message, undefined);
  const overview = await call('GET', '/api/setup');
  const agy = overview.carriers.find((c) => c.id === 'agy');
  assert.equal(agy.installed, true);
  assert.equal(agy.connected, true);
  assert.equal(agy.detail, 'Signed in');
  assert.ok(seen.every((text) => !text.includes(process.env.FAKE_CODE)), 'the pasted code is in no reply');
});

test('a wrong code ends in error with the message, and the code is in no reply', async () => {
  newSetup();
  const start = await call('POST', '/api/setup/login/agy/start');
  await waitFor(() => call('GET', `/api/setup/login/agy/${start.session}`), (r) => r.state === 'need-paste');
  const wrong = `wrong-${crypto.randomBytes(4).toString('hex')}`;
  await call('POST', `/api/setup/login/agy/${start.session}/paste`, { code: wrong });
  const failed = await waitFor(() => call('GET', `/api/setup/login/agy/${start.session}`), (r) => r.state === 'error');
  assert.ok(failed.message && failed.message.length <= 200);
  assert.ok(seen.every((text) => !text.includes(wrong)), 'the wrong code is in no reply');
});

test('device-code flow (codex-like): the link and the code show, nothing is pasted, and the approval signs in', async () => {
  newSetup();
  const start = await call('POST', '/api/setup/login/codex/start');
  const showing = await waitFor(() => call('GET', `/api/setup/login/codex/${start.session}`), (r) => r.state === 'show-code');
  assert.equal(showing.code, 'WXYZ-2345');
  assert.equal(showing.url, 'https://auth.example.test/device');
  await rejectsWith(call('POST', `/api/setup/login/codex/${start.session}/paste`, { code: 'abcd1234' }), 409);
  fs.writeFileSync(path.join(dir, 'codex-approved'), '');
  await waitFor(() => call('GET', `/api/setup/login/codex/${start.session}`), (r) => r.state === 'done');
});

test('status: a CLI that is not signed in is not connected, one that is signed in is, and a missing CLI is not installed', async () => {
  newSetup();
  const before = await call('GET', '/api/setup');
  assert.equal(before.done, false);
  assert.equal(before.carriers.length, 7);
  const claude = before.carriers.find((c) => c.id === 'claude');
  assert.equal(claude.installed, true);
  assert.equal(claude.connected, false);
  assert.equal(claude.installCmd, 'npm install -g @anthropic-ai/claude-code');
  const opencode = before.carriers.find((c) => c.id === 'opencode');
  assert.equal(opencode.installed, false);
  assert.equal(opencode.connected, false);
  assert.equal(opencode.detail, 'Not installed');
  const agy = before.carriers.find((c) => c.id === 'agy');
  assert.match(agy.installCmd, /vendor's install page/);
  fs.writeFileSync(path.join(dir, 'claude-in'), '');
  const after = await call('GET', '/api/setup');
  assert.equal(after.carriers.find((c) => c.id === 'claude').connected, true);
  assert.deepEqual(after.localServer, { url: null });
  assert.ok(after.permissions && typeof after.permissions.values === 'object');
  assert.ok(Array.isArray(after.permissions.meta));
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

test('connected is cached for 30 seconds', async () => {
  let t = 1000;
  newSetup({ statusTtlMs: 30000, now: () => t });
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'claude').connected, false);
  fs.writeFileSync(path.join(dir, 'claude-in'), '');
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
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'openrouter').connected, true);
});

test('a key for codex goes on stdin of its own key command: never in the arguments, never in a reply', async () => {
  newSetup();
  const key = `sk-${crypto.randomBytes(20).toString('hex')}`;
  const saved = await call('POST', '/api/setup/key/codex', { key });
  assert.equal(saved.saved, true);
  assert.equal(fs.readFileSync(path.join(dir, 'codex-key'), 'utf8'), key);
  assert.equal(fs.readFileSync(path.join(dir, 'codex-argv'), 'utf8').includes(key), false);
  assert.equal(seen.some((t) => t.includes(key)), false);
});

test('a key for muse goes to muse auth set on stdin', async () => {
  newSetup();
  const key = `meta-${crypto.randomBytes(16).toString('hex')}`;
  assert.equal((await call('POST', '/api/setup/key/muse', { key })).saved, true);
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'muse').connected, true);
});

test('keys: too short, with a space, or for a carrier with no key are refused', async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/key/openrouter', { key: 'short' }), 400);
  await rejectsWith(call('POST', '/api/setup/key/openrouter', { key: 'has a space in it' }), 400);
  await rejectsWith(call('POST', '/api/setup/key/claude', { key: 'a-long-enough-key' }), 400);
  assert.equal(cleanKey('  abcdefgh  '), 'abcdefgh');
  assert.throws(() => cleanKey(''), (e) => e.status === 400);
});

test('cancel stops the login: the reply says cancelled, and the session is gone', async () => {
  newSetup();
  const start = await call('POST', '/api/setup/login/claude/start');
  await waitFor(() => call('GET', `/api/setup/login/claude/${start.session}`), (r) => r.state === 'show-link');
  const cancelled = await call('POST', `/api/setup/login/claude/${start.session}/cancel`);
  assert.deepEqual(cancelled, { state: 'cancelled' });
  await rejectsWith(call('GET', `/api/setup/login/claude/${start.session}`), 404);
});

test('a session expires after its time: reading it late is 404 and the login is stopped', async () => {
  newSetup({ loginTtlMs: 150 });
  const start = await call('POST', '/api/setup/login/claude/start');
  await sleep(300);
  await rejectsWith(call('GET', `/api/setup/login/claude/${start.session}`), 404);
});

test('at most one login per carrier: a second start replaces the first', async () => {
  newSetup();
  const first = await call('POST', '/api/setup/login/claude/start');
  const second = await call('POST', '/api/setup/login/claude/start');
  assert.notEqual(first.session, second.session);
  await rejectsWith(call('GET', `/api/setup/login/claude/${first.session}`), 404);
  await waitFor(() => call('GET', `/api/setup/login/claude/${second.session}`), (r) => r.state === 'show-link');
});

test('a login for a carrier without a CLI login, or a CLI that is not installed, is refused', async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/login/openrouter/start'), 400);
  await rejectsWith(call('POST', '/api/setup/login/opencode/start'), 400);
  await rejectsWith(call('POST', '/api/setup/login/nosuch/start'), 400);
});

test('the paste route refuses a code when none is asked for, and a short code', async () => {
  newSetup();
  const start = await call('POST', '/api/setup/login/claude/start');
  await rejectsWith(call('POST', `/api/setup/login/claude/${start.session}/paste`, { code: 'abcdefgh' }), 409);
  await rejectsWith(call('POST', `/api/setup/login/claude/${start.session}/paste`, { code: 'ab' }), 400);
});

test('local server: a server that answers is saved and listed; an address that is not http is refused', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen-test' }] }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    newSetup();
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    const reply = await call('PUT', '/api/setup/local-server', { url: `${url}/` });
    assert.deepEqual(reply, { ok: true, models: ['qwen-test'] });
    assert.equal(settings.state.setup.localUrl, url);
    const overview = await call('GET', '/api/setup');
    assert.deepEqual(overview.localServer, { url });
    assert.equal(overview.carriers.find((c) => c.id === 'local').connected, true);
    await rejectsWith(call('PUT', '/api/setup/local-server', { url: 'ftp://example.test/v1' }), 400);
    await rejectsWith(call('PUT', '/api/setup/local-server', { url: 'not a url' }), 400);
  } finally {
    server.close();
  }
});

test('local server: an address that does not answer is saved, and says so', async () => {
  newSetup();
  const reply = await call('PUT', '/api/setup/local-server', { url: 'http://127.0.0.1:9/v1' });
  assert.equal(reply.ok, false);
  assert.deepEqual(reply.models, []);
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'local').connected, false);
});

test('done: needs a connected carrier, and the PM model must belong to a connected one', async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'claude-sonnet-5-5' }), 400);
  fs.writeFileSync(path.join(dir, 'agy-in'), '');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'nope-model' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'codex/gpt-6.3-astra' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'claude-sonnet-5-5' }), 400);
  assert.equal(settings.updates.length, 0, 'nothing saved when refused');
  const reply = await call('POST', '/api/setup/done', { pmModel: 'agy/gemini-4-neon-high' });
  assert.deepEqual(reply, { done: true });
  assert.deepEqual(settings.updates[0], { setup: { done: true }, pm: { model: 'agy/gemini-4-neon-high' }, agents: { model: 'agy/gemini-4-neon-high' } });
  assert.equal(settings.state.setup.done, true);
});

test('done with no PM model sent (blank counts as none): the first run finishes and the PM and agent models keep their settings', async () => {
  newSetup();
  settings.state.pm = { model: 'claude-opus-5-5' };
  await rejectsWith(call('POST', '/api/setup/done', {}), 400);
  fs.writeFileSync(path.join(dir, 'agy-in'), '');
  assert.deepEqual(await call('POST', '/api/setup/done', {}), { done: true });
  assert.deepEqual(settings.updates[0], { setup: { done: true } });
  assert.equal(settings.state.setup.done, true);
  assert.equal(settings.state.pm.model, 'claude-opus-5-5');
  assert.deepEqual(await call('POST', '/api/setup/done', { pmModel: '  ' }), { done: true });
});

test('done: an unknown PM model, or one that is not text, is refused and nothing is saved', async () => {
  newSetup();
  fs.writeFileSync(path.join(dir, 'agy-in'), '');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'nope-model' }), 400);
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 42 }), 400);
  assert.equal(settings.updates.length, 0);
  assert.equal(settings.state.setup.done, false);
});

test('done: a muse/ model is accepted by prefix once muse is connected', async () => {
  newSetup();
  fs.writeFileSync(path.join(dir, 'muse-in'), '');
  await rejectsWith(call('POST', '/api/setup/done', { pmModel: 'muse/' }), 400);
  assert.deepEqual(await call('POST', '/api/setup/done', { pmModel: 'muse/some-model-id' }), { done: true });
  assert.equal(settings.updates[0].pm.model, 'muse/some-model-id');
});

test('done: a muse/ model is refused while muse is not connected', async () => {
  newSetup();
  fs.writeFileSync(path.join(dir, 'agy-in'), '');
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

test('cleanServerUrl and writeKeyFile: addresses are normalised, and a key file is written atomically', () => {
  assert.equal(cleanServerUrl('http://localhost:8080/v1/?x=1'), 'http://localhost:8080/v1');
  assert.equal(cleanServerUrl(''), '');
  assert.throws(() => cleanServerUrl('javascript:alert(1)'), (e) => e.status === 400);
  const folder = path.join(dir || ROOT, 'write-test');
  const file = path.join(folder, '.key');
  writeKeyFile(file, 'abcdefgh1234');
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdefgh1234\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(folder), ['.key']);
});

test('open in a terminal: the login opens as an agent tab (agentId), with the CLI login argv; a key carrier opens a shell', async () => {
  const opened = [];
  const agents = { openShell: async (o) => { opened.push(o); return { id: 'agent-login-1' }; } };
  dir = fs.mkdtempSync(path.join(ROOT, 'run-'));
  setup = create({ settings: fakeSettings(), agents }, { requireOwner: () => {}, openrouterKeyFile: path.join(dir, '.openrouter_key') });
  routes = setup.routes;
  assert.deepEqual(await call('POST', '/api/setup/login/opencode/terminal'), { agentId: 'agent-login-1' });
  assert.deepEqual(opened[0].argv, ['opencode', 'auth', 'login']);
  assert.equal(opened[0].name, 'opencode login');
  assert.equal(typeof opened[0].cwd, 'string');
  await call('POST', '/api/setup/login/claude/terminal');
  assert.deepEqual(opened[1].argv, ['claude', 'auth', 'login']);
  await call('POST', '/api/setup/login/openrouter/terminal');
  assert.equal(opened[2].argv.length, 1, 'a plain shell, no arguments');
  await rejectsWith(call('POST', '/api/setup/login/nope/terminal'), 404);
});

test('open in a terminal without a terminal feature answers 501 so the card shows the command instead', async () => {
  newSetup();
  await rejectsWith(call('POST', '/api/setup/login/claude/terminal'), 501);
});

test('open in a terminal: the owner check runs first (a refusal opens nothing)', async () => {
  let opened = 0;
  const agents = { openShell: async () => { opened += 1; return { id: 'x' }; } };
  dir = fs.mkdtempSync(path.join(ROOT, 'run-'));
  const guard = () => {
    throw Object.assign(new Error('only the owner may use this route'), { status: 403 });
  };
  setup = create({ settings: fakeSettings(), agents }, { requireOwner: guard, openrouterKeyFile: path.join(dir, '.openrouter_key') });
  routes = setup.routes;
  await rejectsWith(call('POST', '/api/setup/login/claude/terminal'), 403);
  assert.equal(opened, 0);
});

test('local carrier: the built-in local model counts as connected when its file, server and card are set; a saved address wins', async () => {
  const configured = { localModel: { configured: true } };
  const notSet = { localModel: { configured: false } };
  setup = create({ settings: fakeSettings(), config: configured }, { requireOwner: () => {}, statusTtlMs: 0 });
  routes = setup.routes;
  const built = (await call('GET', '/api/setup')).carriers.find((c) => c.id === 'local');
  assert.equal(built.connected, true);
  assert.match(built.detail, /built-in local model/);
  setup.close();
  setup = create({ settings: fakeSettings(), config: notSet }, { requireOwner: () => {}, statusTtlMs: 0 });
  routes = setup.routes;
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'local').connected, false);
  // A saved address is the one checked, even when the built-in model is set: an address that does not answer is not connected.
  setup.close();
  settings = fakeSettings({ setup: { done: false, localUrl: 'http://127.0.0.1:9/v1' } });
  setup = create({ settings, config: configured }, { requireOwner: () => {}, statusTtlMs: 0, localTimeoutMs: 500 });
  routes = setup.routes;
  assert.equal((await call('GET', '/api/setup')).carriers.find((c) => c.id === 'local').connected, false);
});

// ---- the first run on the real server: a fresh home, the switches, a local server, then Start ----

test('the first run on a real server: a fresh home shows the ten switches at their safe values, saved switches come back, and Start finishes', async (t) => {
  const net = require('net');
  const { spawnSync } = require('child_process');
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
  // A local model server that answers the models list, as an OpenAI-style server does.
  const models = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'local-test-model' }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => models.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => models.close(resolve)));
  const localUrl = `http://127.0.0.1:${models.address().port}/v1`;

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
    fs.rmSync(runDir, { recursive: true, force: true });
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

  // A fresh home: not done, and exactly the ten switches at their safe values (voice off, the rest as the plan says).
  const first = await send('GET', '/api/setup');
  assert.equal(first.status, 200);
  assert.equal(first.body.done, false);
  assert.deepEqual(first.body.permissions.values, {
    projectFolders: [], runCommands: 'ask', startAgents: 'ask-edits', readOutside: false, internet: true, gitCommit: 'ask',
    desktop: false, sharedBrowser: false, voice: false, outside: false,
  });
  assert.equal(first.body.permissions.meta.length, 10);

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

  // One agent must be connected before Start: a local server that answers connects it.
  const local = await send('PUT', '/api/setup/local-server', { url: localUrl });
  assert.equal(local.status, 200);
  assert.equal(local.body.ok, true);

  // Start: the first run is done, and the carrier shows connected.
  const done = await send('POST', '/api/setup/done', {});
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { done: true });
  const after = await send('GET', '/api/setup');
  assert.equal(after.body.done, true);
  assert.equal(after.body.carriers.find((c) => c.id === 'local').connected, true);
});
