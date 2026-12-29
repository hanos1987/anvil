'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the Muse runner (models "muse/<id>", Meta's Muse CLI): the argv, env and JSONL reading in server/agent-muse.js, the PM
// turns in server/pm.js, the worker agents in server/agents.js, the effort, the carrier and the settings. The test-only fake
// (test/fake/muse.js) stands in for `muse exec --json` and prints the JSONL events the real CLI prints. Never runs the real muse
// and never logs in.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./fake/temp-dir');
const net = require('node:net');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const muse = require('../server/agent-muse.js');
const effort = require('../server/effort.js');
const carrier = require('../server/carrier.js');
const settingsModule = require('../server/settings.js');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');

const REPO = path.join(__dirname, '..');
const FAKE_MUSE = path.join(__dirname, 'fake', 'muse.js');
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const MUSE_MODEL = 'muse/muse-spark-1.3';
const TOKEN = 'testtoken';

// The Muse server code makes its TMPDIR under the OS temp folder, once per server. Point that folder at one this file removes on exit.
process.env.TMPDIR = tempDir('anvil-muse-tmp-');

// The Muse runs the fake recorded: <HOME>/.anvil-muse-fake/log.jsonl, read at the time of the call.
const FAKE_HOME = tempDir('anvil-muse-fakehome-');
const runsFile = path.join(FAKE_HOME, '.anvil-muse-fake', 'log.jsonl');
const modeFile = path.join(FAKE_HOME, '.anvil-muse-fake', 'mode.json');
const runs = () => {
  try {
    return fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const setMode = (mode) => {
  fs.mkdirSync(path.dirname(modeFile), { recursive: true });
  if (mode === null) fs.rmSync(modeFile, { force: true });
  else fs.writeFileSync(modeFile, JSON.stringify(mode));
};
const flagValues = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));

// ---- pure parts: no files, no server ----

test('muse: model ids are muse/<id>, the carrier is muse, and a bad or empty id is a 400', () => {
  assert.equal(carrier.carrierOf(MUSE_MODEL), 'muse');
  assert.equal(carrier.CARRIER_LABEL.muse, 'Muse');
  assert.equal(muse.MUSE_PREFIX, 'muse/');
  assert.doesNotThrow(() => muse.checkModel(MUSE_MODEL));
  assert.throws(() => muse.checkModel('muse/'), { status: 400 });
  assert.throws(() => muse.checkModel('muse/not-a-model'), { status: 400 });
  assert.equal(effort.isMuse(MUSE_MODEL), true);
  assert.equal(effort.isMuse('codex/gpt-6.2-astra'), false);
});

test('muse: efforts pass through when Muse takes them, else no flag (Muse default); a Muse PM gives agents the settings default', () => {
  assert.equal(effort.effortFor(MUSE_MODEL, 'max'), 'max');
  assert.equal(effort.effortFor(MUSE_MODEL, 'low'), 'low');
  assert.equal(effort.effortFor(MUSE_MODEL, undefined), null);
  assert.equal(effort.effortFor(MUSE_MODEL, 'bogus'), null);
  assert.deepEqual(carrier.agentModelFor({ pmModel: MUSE_MODEL, carrierModels: {}, limited: () => false, order: ['claude'] }), { model: null, note: null });
});

test('muse: a worker run is exec --json with the session id, the model, the effort and the task after --; no PM lock-down', () => {
  const argv = muse.museArgs({ model: MUSE_MODEL, effort: 'high', sessionId: 'sess-1', prompt: '- make it' });
  assert.deepEqual(argv.slice(0, 2), ['exec', '--json']);
  assert.deepEqual(flagValues(argv, '--session-id'), ['sess-1']);
  assert.deepEqual(flagValues(argv, '--model'), ['muse-spark-1.3'], 'the muse/ prefix is stripped');
  assert.deepEqual(flagValues(argv, '--reasoning-effort'), ['high']);
  assert.deepEqual(flagValues(argv, '--approval-mode'), ['never']);
  assert.ok(argv.includes('--no-foreign-personal-context'));
  assert.equal(argv.includes('--prompt-file'), false);
  assert.equal(argv.includes('--disable-shell'), false);
  assert.equal(argv.some((a) => a.startsWith('mcpServers.')), false, 'a worker gets no Anvil MCP server');
  assert.equal(argv.at(-2), '--', 'the prompt follows "--"');
  assert.equal(argv.at(-1), '- make it', 'a prompt that starts with "-" is still the prompt');
  const bare = muse.museArgs({ model: MUSE_MODEL, effort: null, sessionId: 'sess-2', prompt: 'x' });
  assert.equal(bare.includes('--reasoning-effort'), false, 'no effort: no flag');
});

test('muse: the PM run reads its prompt from a file, locks the tools down, and gets the Anvil bridge through ANVIL_HOME only', () => {
  const bridge = path.join(REPO, 'bin', 'anvil-mcp-codex.js');
  const argv = muse.museArgs({ model: MUSE_MODEL, effort: 'low', sessionId: 'pm-1', promptFile: '/x/prompt.txt', pm: { bridge } });
  assert.deepEqual(flagValues(argv, '--prompt-file'), ['/x/prompt.txt']);
  assert.equal(argv.includes('--'), false, 'the prompt is not on the command line');
  for (const flag of ['--disable-shell', '--disable-write', '--disable-web-tools']) assert.ok(argv.includes(flag), flag);
  assert.ok(argv.includes('mcpServers.anvil.command="node"'));
  assert.ok(argv.includes(`mcpServers.anvil.args=${JSON.stringify([bridge])}`));
  assert.ok(argv.includes('mcpServers.anvil.env.ANVIL_HOME="${ANVIL_HOME}"'), 'the folder comes in by name, never a token');
  assert.equal(argv.some((a) => /token/i.test(a)), false);
});

test('muse: JSONL events read as text, done, failed; anything else is not a run event', () => {
  const ev = (payload_type, payload) => ({ schema_version: 1, record_type: 'event', payload_type, payload });
  assert.deepEqual(muse.readEvent(ev('run.output.delta', { text: 'hi' })), { kind: 'text', text: 'hi' });
  assert.deepEqual(muse.readEvent(ev('run.terminal.completed', { terminal: 'completed', text: ' all done ' })), { kind: 'done', text: 'all done' });
  assert.deepEqual(muse.readEvent(ev('run.terminal.failed', { terminal: 'failed', text: '', reason: 'nope' })), { kind: 'failed', text: 'nope' });
  assert.equal(muse.readEvent(ev('task.lifecycle.started', {})), null);
  assert.equal(muse.readEvent({ type: 'item.completed' }), null, 'a codex event is not a muse event');
  assert.deepEqual(muse.humanLines(ev('run.terminal.completed', { terminal: 'completed', text: 'a\nb' })), ['a', 'b']);
  assert.deepEqual(muse.humanLines(ev('run.output.delta', { text: 'x' })), []);
  assert.equal(muse.humanLines({ type: 'assistant' }), null);
  assert.equal(muse.failText('  plain   problem '), 'plain problem');
  assert.equal(muse.failText('usage limit reached'), 'usage limit reached', 'a text that already says usage limit is not prefixed');
  assert.equal(muse.failText(''), 'muse failed');
});

test('muse: the env is only what the CLI needs, its TMPDIR is outside any project, META_API_KEY only when the server has it', () => {
  const saved = process.env.META_API_KEY;
  const savedMode = process.env.MUSE_CONTRIBUTOR_MODE;
  try {
    delete process.env.META_API_KEY;
    delete process.env.MUSE_CONTRIBUTOR_MODE;
    const env = muse.museEnv();
    assert.deepEqual(Object.keys(env).filter((k) => !(k in require('../server/programs').baseEnv())).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
    assert.ok(fs.statSync(env.TMPDIR).isDirectory());
    assert.equal(env.TMPDIR.startsWith(REPO + path.sep), false, 'never inside the repository');
    const fakeKey = ['muse', 'test', 'value'].join('-'); // built at runtime: never a literal key in the repo
    process.env.META_API_KEY = fakeKey;
    assert.equal(muse.museEnv().META_API_KEY, fakeKey);
    process.env.MUSE_CONTRIBUTOR_MODE = '0'; // the service sets it (deploy/anvil.service), and a run gets it
    assert.equal(muse.museEnv().MUSE_CONTRIBUTOR_MODE, '0');
  } finally {
    if (savedMode === undefined) delete process.env.MUSE_CONTRIBUTOR_MODE;
    else process.env.MUSE_CONTRIBUTOR_MODE = savedMode;
    if (saved === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = saved;
  }
});

test('muse: the settings list the Muse ids and keep Muse out of the project PM model', () => {
  const { PM_MODELS } = settingsModule;
  assert.ok(PM_MODELS.includes('muse/muse-spark-1.3'));
  assert.ok(PM_MODELS.includes('muse/muse-wonder-1.0'));
  const home = tempDir('anvil-muse-settings-');
  try {
    const ctx = { config: { home, port: 11999, token: TOKEN, repoDir: REPO }, bus: new EventEmitter(), store: require('../server/store.js'), log: () => {}, now: () => Date.now() };
    const settings = settingsModule.create(ctx);
    assert.throws(() => settings.update({ pm: { projectPmModel: MUSE_MODEL } }), { status: 400 });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- the PM runner (server/pm.js) on the fake muse ----

/** A PM on the real settings module, in a temp home, with the fake muse as its binary. */
function setupPm(pm = {}) {
  const home = tempDir('anvil-muse-pm-');
  const bus = new EventEmitter();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: MUSE_MODEL, digestMinutes: 0, ...pm } }));
  const h = { t: Date.now() };
  const ctx = {
    config: {
      home, port: 11999, token: TOKEN, repoDir: REPO, claudeBin: FAKE_CLAUDE, museBin: FAKE_MUSE,
      opencodeBin: path.join(home, 'no-opencode'), imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024,
    },
    bus,
    store: require('../server/store.js'),
    log: () => {},
    now: () => h.t,
  };
  ctx.settings = settingsModule.create(ctx);
  const rec = { entries: [], statuses: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  ctx.unread = unreadModule.create(ctx);
  const made = pmModule.create(ctx);
  return Object.assign(h, { home, pm: made, rec, cleanup() { made.shutdown(); fs.rmSync(home, { recursive: true, force: true }); } });
}

async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const isIdle = (pm) => () => pm.status().status === 'idle';
const hasPm = (h, text) => h.rec.entries.some((e) => e.role === 'pm' && e.text === text);
const systemTexts = (h) => h.rec.entries.filter((e) => e.role === 'system').map((e) => e.text);

before(() => {
  process.env.ANVIL_OWNER_NAME = 'Sam';
  process.env.HOME = FAKE_HOME;
  setMode(null);
});

after(() => {
  setMode(null);
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

test('muse PM: a turn runs muse exec with a session id; the next turn continues it; the prompt file is gone after the run', async () => {
  setMode(null);
  const h = setupPm();
  try {
    h.pm.start();
    h.pm.send('what is up');
    await until(() => hasPm(h, 'muse reply: what is up'), 'the first reply');
    await until(isIdle(h.pm), 'idle');
    const first = runs().at(-1);
    assert.equal(first.model, 'muse-spark-1.3', 'the muse/ prefix is stripped');
    assert.ok(first.promptFileWasThere, 'the PM prompt went in a --prompt-file');
    assert.ok(first.prompt.endsWith('what is up'), 'the message follows the PM prompt');
    assert.ok(first.prompt.length > 'what is up'.length + 100, 'the PM prompt leads the first message');
    // The turn is over at Muse's end event; the file goes a moment later, when the process closes.
    await until(() => !fs.existsSync(first.promptFile), 'the prompt file is removed after the run');
    assert.equal(first.tmp.startsWith(first.cwd + path.sep), false, 'TMPDIR is outside the working folder');
    assert.ok(first.argv.includes('--disable-shell'));
    assert.ok(first.argv.includes('mcpServers.anvil.env.ANVIL_HOME="${ANVIL_HOME}"'));
    assert.ok(first.effort === null || effort.MUSE_EFFORTS.includes(first.effort), 'an effort Muse takes, or none');
    assert.ok(first.env.every((k) => ['PATH', 'HOME', 'LANG', 'TMPDIR', ...Object.keys(require('../server/programs').baseEnv()).map((k) => k.toUpperCase())].includes(k.toUpperCase()) || k.startsWith('ANVIL_')), first.env.join(','));
    const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'pm', 'state.json'), 'utf8'));
    assert.match(saved.museSessionId, /^[0-9a-f-]{36}$/, 'the session id is saved');
    assert.equal(h.pm.status().sessionId, saved.museSessionId);

    h.pm.send('and two');
    await until(() => hasPm(h, 'muse reply: and two'), 'the second reply');
    await until(isIdle(h.pm), 'idle again');
    const second = runs().at(-1);
    assert.equal(second.sessionId, first.sessionId, 'the same session continues');
    assert.ok(second.prompt.endsWith('and two'));
    assert.ok(second.prompt.length < first.prompt.length, 'the later turn does not repeat the PM prompt');
  } finally {
    h.cleanup();
  }
});

test('muse PM: a failed run is a system entry and the turn ends; a guest message is refused like codex', async () => {
  setMode('fail');
  const h = setupPm();
  try {
    h.pm.start();
    h.pm.send('break please');
    await until(() => systemTexts(h).some((t) => t.includes('PM reply failed (the model refused the request)')), 'the failure note');
    await until(isIdle(h.pm), 'idle after the failure');
    assert.throws(() => h.pm.sendGuest({ inviteId: 'inv-1', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'hello there' }), (err) => err.status === 503);
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('muse PM: a run that dies with a usage limit on stderr fails the turn with that text', async () => {
  setMode('limit');
  const h = setupPm();
  try {
    h.pm.start();
    h.pm.send('over the limit');
    await until(() => systemTexts(h).some((t) => /usage limit/i.test(t)), 'the limit note');
    await until(isIdle(h.pm), 'idle after the limit');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

// ---- worker agents (server/agents.js) on the fake muse, through the real server ----

const S = {};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function api(method, p, body) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

async function waitFor(label, fn, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
}

const untilStatus = (id, status) => waitFor(`agent ${id} ${status}`, async () => {
  const r = await api('GET', '/api/agents');
  const a = r.body.find((x) => x.id === id);
  return a && a.status === status ? a : null;
});

before(async () => {
  S.root = tempDir('anvil-muse-agent-');
  S.runDir = `/run/anvil-muse-agent-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(S.runDir, { recursive: true, mode: 0o755 });
  S.sock = path.join(S.runDir, 'tmux.sock');
  S.home = path.join(S.root, 'home');
  S.projects = path.join(S.root, 'projects');
  S.alpha = path.join(S.projects, 'alpha');
  fs.mkdirSync(S.alpha, { recursive: true });
  fs.mkdirSync(S.home, { recursive: true });
  fs.writeFileSync(path.join(S.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' }, agents: { projectsRoot: S.projects } }));
  fs.writeFileSync(path.join(S.home, 'projects-extra.json'), JSON.stringify([S.alpha])); // the project list the server reads
  S.oldHome = process.env.HOME;
  process.env.HOME = FAKE_HOME;
  S.port = await freePort();
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  }
  const { start } = require('../server/index.js');
  S.handle = await start({
    env: {
      ...env,
      ANVIL_HOME: S.home,
      ANVIL_PORT: String(S.port),
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: S.sock,
      ANVIL_CLAUDE_BIN: FAKE_CLAUDE,
      ANVIL_VOICE: 'off',
      ANVIL_GUEST_PORT: 'off',
    },
    usageSources: {
      openrouterKeyFiles: [path.join(S.root, 'no-or')],
      runpodKeyFile: path.join(S.root, 'no-rp'),
      elevenlabsKeyFile: path.join(S.root, 'no-el'),
      opencodeConfigs: [],
      nvidiaSmi: path.join(S.root, 'no-smi'),
      agyBin: path.join(S.root, 'no-agy'),
      codexBin: path.join(S.root, 'no-codex'),
      codexHome: path.join(S.root, 'no-codex-home'),
    },
    log: () => {},
  });
  S.handle.ctx.config.museBin = FAKE_MUSE;
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true });
  if (S.oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = S.oldHome;
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true, maxRetries: 6 });
});

test('headless muse worker: runs to done with the task after --, a session id, the project folder, and a follow-up continues the session', async () => {
  setMode(null);
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: MUSE_MODEL, task: 'make hello', name: 'mu-one' });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.body.model, MUSE_MODEL);
  const done = await untilStatus(start.body.id, 'done');
  assert.equal(done.lastMessage, 'muse reply: make hello');
  const run = runs().find((r) => r.prompt === 'make hello');
  assert.equal(run.promptFile, null, 'a worker task is positional, not a file');
  assert.equal(run.sessionId, done.sessionId, 'the agent keeps the session id Anvil made');
  assert.equal(run.cwd, S.alpha);
  assert.equal(run.tmp.startsWith(S.alpha + path.sep), false);
  assert.equal(run.argv.some((a) => a.startsWith('mcpServers.')), false, 'a worker gets no Anvil MCP server');

  const follow = await api('POST', `/api/agents/${done.id}/send`, { text: '- second turn' });
  assert.equal(follow.status, 200, follow.text);
  const again = await waitFor('the follow-up reply', async () => {
    const r = await api('GET', '/api/agents');
    const a = r.body.find((x) => x.id === done.id);
    return a && a.status === 'done' && a.lastMessage === 'muse reply: - second turn' ? a : null;
  });
  const later = runs().find((r) => r.prompt === '- second turn');
  assert.equal(later.sessionId, again.sessionId, 'the follow-up uses the same session');
});

test('headless muse worker: a failed run is an error agent; a headed muse start is refused', async () => {
  setMode('fail');
  try {
    const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: MUSE_MODEL, task: 'will fail', name: 'mu-fail' });
    assert.equal(start.status, 200, start.text);
    const failed = await untilStatus(start.body.id, 'error');
    assert.match(failed.lastMessage, /the model refused the request/);
  } finally {
    setMode(null);
  }
  const noMode = await api('POST', '/api/agents', { project: 'alpha', model: MUSE_MODEL, task: 'no mode asked', name: 'mu-nomode' });
  assert.equal(noMode.status, 200, 'with no mode asked, a Muse agent runs headless');
  assert.equal(noMode.body.mode, 'headless');
  const headed = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: MUSE_MODEL, task: 'x', name: 'mu-headed' });
  assert.equal(headed.status, 400);
  assert.match(headed.text, /run headless/);
  const bad = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'muse/nope', task: 'x', name: 'mu-bad' });
  assert.equal(bad.status, 400);
});
