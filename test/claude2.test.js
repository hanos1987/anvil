'use strict';
// The second Claude account (claude2/<claude model>): the model ids and their helpers (server/effort.js), the sign-in guard
// (server/config.js, server/settings.js, server/agents.js), the carrier and failover rules that keep it manual, the read-deny
// rules for its folder (server/pm.js), the env each claude run gets, and the PM's switch between the two accounts with its
// one-time fresh restart. Fake accounts only: temp folders with a dummy .credentials.json holding "{}". The claude CLI is a
// small fake written into a temp folder, so the real claude and the real account folders are never touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const effort = require('../server/effort');
const carrier = require('../server/carrier');
const failover = require('../server/pm-failover');
const settings = require('../server/settings');
const config = require('../server/config');
const pmModule = require('../server/pm.js');
const agentsModule = require('../server/agents.js');
const unreadModule = require('../server/unread.js');
const pinsModule = require('../server/pins.js');

const REPO = path.join(__dirname, '..');
const CLAUDE_IDS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-fable-5-2'];

// A temp folder that stands for the second account: signed in (a .credentials.json of "{}") or not.
function fakeAccount(root, name, signedIn = true) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (signedIn) fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
  return dir;
}

// A fake claude for these tests. Every launch appends { argv, dir } to the file named by C2_LOG (dir is the CLAUDE_CONFIG_DIR the
// launch got, '' when none). Every user message appends { msg } to the same file. With -p it answers once and exits. A resumed
// launch in the folder C2_FAIL_DIR ('*' for any) answers with an error result whose text is C2_FAIL_TEXT. Every turn in the
// folder C2_LIMIT_DIR answers with a usage-limit error.
const FAKE_CLAUDE = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const readline = require('readline');
const argv = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR || '';
const log = process.env.C2_LOG;
const resumed = argv.includes('--resume');
const sid = resumed ? argv[argv.indexOf('--resume') + 1] : 's-' + Math.random().toString(36).slice(2, 10);
const write = (o) => fs.appendFileSync(log, JSON.stringify(o) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
write({ argv, dir });
out({ type: 'system', subtype: 'init', session_id: sid });
if (argv.includes('-p') && !argv.includes('--input-format')) {
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: sid });
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (!m || m.type !== 'user') return;
  const c = m.message.content;
  const text = typeof c === 'string' ? c : c.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  write({ msg: text });
  if (process.env.C2_LIMIT_DIR && dir === process.env.C2_LIMIT_DIR) {
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|' + (Math.floor(Date.now() / 1000) + 7200), session_id: sid });
    return;
  }
  const failing = resumed && (process.env.C2_FAIL_DIR === '*' || (dir !== '' && dir === process.env.C2_FAIL_DIR));
  if (failing) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: process.env.C2_FAIL_TEXT || 'boom', session_id: sid });
    return;
  }
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'PM heard: ' + text.slice(-30) }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sid });
});
`;

// Makes the fake claude in a temp folder. Returns its path.
function makeFakeClaude(home) {
  const file = path.join(home, 'fake-claude.js');
  fs.writeFileSync(file, FAKE_CLAUDE);
  fs.chmodSync(file, 0o755);
  return file;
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

// The lines the fake wrote to C2_LOG, in order.
function logLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---- model ids and helpers (server/effort.js) ----

test('effort: claude2 ids are recognised, the prefix comes off for the CLI, other ids are unchanged', () => {
  assert.equal(effort.isClaude2('claude2/claude-opus-5-5'), true);
  assert.equal(effort.isClaude2('claude-opus-5-5'), false);
  assert.equal(effort.isClaude2('codex/gpt-6.2-astra'), false);
  assert.equal(effort.isClaude2(undefined), false);
  assert.equal(effort.cliModel('claude2/claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(effort.cliModel('claude-fable-5-2'), 'claude-fable-5-2');
  assert.equal(effort.cliModel('agy/gemini-4-neon-high'), 'agy/gemini-4-neon-high');
});

test('effort: claude2 models take the same efforts as claude ones; Fable defaults to low', () => {
  for (const id of CLAUDE_IDS) {
    const c2 = `claude2/${id}`;
    assert.equal(effort.effortFor(c2, null), effort.effortFor(id, null), `default for ${c2}`);
    for (const e of effort.EFFORTS) assert.equal(effort.effortFor(c2, e), effort.effortFor(id, e), `${e} for ${c2}`);
  }
  assert.equal(effort.effortFor('claude2/claude-fable-5-1', null), 'low');
  assert.equal(effort.effortFor('claude2/claude-opus-5-5', null), null);
  assert.equal(effort.effortFor('claude2/claude-opus-5-5', 'max'), 'max');
  assert.throws(() => effort.cleanEffort('extreme', 'claude2/claude-opus-5-5'), (e) => e.status === 400);
});

test('effort: claudeEnvFor sets CLAUDE_CONFIG_DIR for claude2 only and never keeps it for other runs', () => {
  const base = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited' };
  const c2 = effort.claudeEnvFor('claude2/claude-opus-5-5', base, '/acct2');
  assert.equal(c2.CLAUDE_CONFIG_DIR, '/acct2');
  assert.equal(c2.PATH, '/bin');
  for (const model of ['claude-opus-5-5', 'codex/gpt-6.2-astra', 'agy/gemini-4-neon-high', 'opencode/glm-5.3-flash-free', null]) {
    const env = effort.claudeEnvFor(model, base, '/acct2');
    assert.equal('CLAUDE_CONFIG_DIR' in env, false, `no CLAUDE_CONFIG_DIR for ${model}`);
  }
  assert.equal(base.CLAUDE_CONFIG_DIR, '/inherited', 'the base env is not changed');
});

// ---- config and the sign-in check (server/config.js) ----

test('config: the second account folder defaults to .claude-second in the home folder and the sign-in check only looks for the file', () => {
  assert.equal(config.DEFAULT_CLAUDE2_DIR, path.join(os.homedir(), '.claude-second'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-cfg-'));
  try {
    assert.equal(config.claude2SignedIn(fakeAccount(root, 'in', true)), true);
    assert.equal(config.claude2SignedIn(fakeAccount(root, 'out', false)), false);
    assert.equal(config.claude2SignedIn(path.join(root, 'missing')), false);
    assert.equal(config.claude2SignedIn(''), false);
    assert.equal(config.claude2SignedIn(undefined), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- settings (server/settings.js) ----

test('settings: the five claude2 models are PM models, and only the claude2 ones are added', () => {
  const ids = settings.PM_MODELS;
  for (const id of CLAUDE_IDS) assert.ok(ids.includes(`claude2/${id}`), `claude2/${id} is a PM model`);
  assert.ok(ids.includes('claude-opus-5-5'), 'the claude ids stay');
  assert.deepEqual(ids.slice(-5), CLAUDE_IDS.map((id) => `claude2/${id}`), 'the claude2 ids come last');
  assert.equal(ids.filter((m) => m.startsWith('claude2/')).length, 5);
});

test('settings: choosing a claude2 PM model needs the account signed in (400), and a signed-in account is accepted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-set-'));
  try {
    const home = path.join(root, 'home');
    const out = fakeAccount(root, 'acct2-out', false);
    const inn = fakeAccount(root, 'acct2-in', true);
    const bus = new EventEmitter();
    const off = settings.create({ config: { home, claude2Dir: out }, bus });
    assert.throws(() => off.update({ pm: { model: 'claude2/claude-opus-5-5' } }),
      (e) => e.status === 400 && e.message === 'Claude 2 is not signed in yet');
    assert.equal(off.get().pm.model, 'claude-sonnet-5-5', 'nothing is saved');
    const on = settings.create({ config: { home: path.join(root, 'home2'), claude2Dir: inn }, bus });
    assert.equal(on.update({ pm: { model: 'claude2/claude-fable-5-2' } }).pm.model, 'claude2/claude-fable-5-2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings: a claude2 model is refused as the project PM model and as a carrier model', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-proj-'));
  try {
    const s = settings.create({ config: { home: root, claude2Dir: root }, bus: new EventEmitter() });
    assert.throws(() => s.update({ pm: { projectPmModel: 'claude2/claude-sonnet-5-5' } }), (e) => e.status === 400);
    assert.equal(s.get().pm.projectPmModel, 'claude-sonnet-5-5');
    assert.throws(() => s.update({ agents: { carrierModels: { codex: 'claude2/claude-opus-5-5' } } }), (e) => e.status === 400);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('settings: ui.claude2Usage is off by default and must be true or false', () => {
  assert.equal(settings.DEFAULTS.ui.claude2Usage, false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-ui-'));
  try {
    const s = settings.create({ config: { home: root, claude2Dir: root }, bus: new EventEmitter() });
    assert.equal(s.update({ ui: { claude2Usage: false } }).ui.claude2Usage, false);
    assert.throws(() => s.update({ ui: { claude2Usage: 'yes' } }), (e) => e.status === 400);
    assert.equal(s.get().ui.claude2Usage, false, 'a refused value saves nothing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- carrier and failover rules stay manual ----

test('carrier: claude2 is its own carrier, is never picked on its own, and an explicit request is kept', () => {
  assert.equal(carrier.carrierOf('claude2/claude-opus-5-5'), 'claude2');
  assert.equal(carrier.carrierOf('claude-opus-5-5'), 'claude');
  assert.equal(carrier.CARRIER_LABEL.claude2, 'Claude 2');
  const onlyClaude = (c) => c === 'claude';
  // Main Claude out of usage: an explicit claude2 request still stays claude2.
  assert.deepEqual(carrier.agentModelFor({ requested: 'claude2/claude-opus-5-5', pmModel: 'claude-opus-5-5', limited: onlyClaude, order: ['claude', 'codex', 'agy'], carrierModels: {} }),
    { model: 'claude2/claude-opus-5-5', note: null });
  // No model asked and the PM on claude2: the settings default, the same as a PM on Claude.
  assert.deepEqual(carrier.agentModelFor({ pmModel: 'claude2/claude-opus-5-5', limited: () => false }), { model: null, note: null });
  // Main Claude out of usage with the PM on claude2: the usual fallback to another carrier, never to claude2.
  const r = carrier.agentModelFor({ pmModel: 'claude2/claude-opus-5-5', carrierModels: { codex: 'codex/gpt-6.2-astra' }, limited: onlyClaude, order: ['claude', 'codex', 'agy'] });
  assert.notEqual(r.model, 'claude2/claude-opus-5-5');
});

test('failover: the default order is unchanged (no claude2), and backendOf names claude2', () => {
  assert.deepEqual(failover.DEFAULT_ORDER, ['codex/gpt-6.3-astra', 'agy/gemini-4-neon-high', 'opencode/glm-5.3-flash-free']);
  assert.equal(failover.DEFAULT_FAILOVER.order.some((m) => m.startsWith('claude')), false);
  assert.equal(failover.backendOf('claude2/claude-opus-5-5'), 'claude2');
  assert.equal(failover.backendOf('claude-opus-5-5'), 'claude');
  assert.equal(failover.BACKEND_LABEL.claude2, 'Claude 2');
  assert.equal(failover.modelSlug('claude2/claude-opus-5-5'), 'claude-opus-5-5');
});

// ---- read-deny rules (server/pm.js) ----

test('denyReadRules: the second account folder gets the same secret rules, and its .claude.json', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-deny-'));
  try {
    const c2 = path.join(root, 'acct2');
    const rules = pmModule.denyReadRules('/var/lib/anvil', c2);
    for (const p of ['.credentials.json', 'settings*', 'history.jsonl', 'projects/**', '.claude.json']) {
      assert.ok(rules.includes(`Read(/${path.resolve(c2)}/${p})`), `denies ${p} in the second folder`);
    }
    assert.ok(rules.includes(`Read(/${path.join(os.homedir(), '.claude', '.credentials.json')})`), 'the main account rules stay');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- agents: the sign-in guard, the flags and the env (server/agents.js) ----

// The agents module over stand-ins. claudeBin and env come from the caller; tmux records each headed session and its env.
function agentsSetup({ claude2Dir, claudeBin = 'claude', env = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-agents-'));
  const proj = path.join(home, 'alpha');
  fs.mkdirSync(proj);
  const sessions = [];
  const ctx = {
    config: { home, claudeBin, claude2Dir, env, repoDir: REPO, url: 'http://127.0.0.1:1', token: 't' },
    bus: new EventEmitter(),
    log: () => {},
    settings: { get: () => ({ pm: { model: 'claude-sonnet-5-5' }, agents: { defaultMode: 'headed', model: 'claude-opus-5-5', carrierModels: {} } }) },
    projects: { resolve: () => ({ name: 'alpha', path: proj }), chatOf: () => null, setChat: () => {} },
    tmux: {
      newSession: async (name, cwd, argv, envOut) => { sessions.push({ name, argv, env: envOut }); },
      hasSession: async () => false,
      capture: async () => '',
      sendKeys: async () => {},
      sendText: async () => {},
      kill: async () => {},
    },
    docs: { hasDoc: () => false, findDoc: () => { throw new Error('no docs'); } },
    pm: { inTurn: () => false, currentChat: () => null },
  };
  const agents = agentsModule.create(ctx);
  return { agents, sessions, home, cleanup: () => { agents.close(); fs.rmSync(home, { recursive: true, force: true }); } };
}

test('agents: a claude2 agent that is not signed in in refused with 400, before anything is made', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-guard-'));
  const s = agentsSetup({ claude2Dir: fakeAccount(root, 'acct2', false) });
  t.after(() => { s.cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
  await assert.rejects(s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', model: 'claude2/claude-opus-5-5' }),
    (e) => e.status === 400 && e.message === 'Claude 2 is not signed in yet');
  assert.equal(s.sessions.length, 0, 'no session was started');
});

test('agents: a headed claude2 agent runs with the CLI model id and CLAUDE_CONFIG_DIR; a claude agent gets no CLAUDE_CONFIG_DIR', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-headed-'));
  const dir = fakeAccount(root, 'acct2', true);
  const s = agentsSetup({ claude2Dir: dir, env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: '/inherited' } });
  t.after(() => { s.cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
  const c2 = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'x', model: 'claude2/claude-opus-5-5' });
  assert.equal(c2.model, 'claude2/claude-opus-5-5', 'the stored model keeps the prefix');
  const c2Session = s.sessions[0];
  assert.equal(c2Session.argv[c2Session.argv.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(c2Session.env.CLAUDE_CONFIG_DIR, dir);
  const plain = await s.agents.start({ project: 'alpha', mode: 'headed', task: 'y', model: 'claude-haiku-5-5' });
  assert.equal(plain.model, 'claude-haiku-5-5');
  const plainSession = s.sessions[1];
  assert.equal(plainSession.argv[plainSession.argv.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.equal('CLAUDE_CONFIG_DIR' in plainSession.env, false, 'no CLAUDE_CONFIG_DIR for a claude agent');
});

test('agents: a headless claude2 run gets the account folder, a claude run does not', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-headless-'));
  const dir = fakeAccount(root, 'acct2', true);
  const logFile = path.join(root, 'launches.jsonl');
  const fake = makeFakeClaude(root);
  const s = agentsSetup({ claude2Dir: dir, claudeBin: fake, env: { PATH: process.env.PATH, C2_LOG: logFile } });
  t.after(() => { s.cleanup(); fs.rmSync(root, { recursive: true, force: true }); });
  await s.agents.start({ project: 'alpha', mode: 'headless', task: 'hi', model: 'claude2/claude-sonnet-5-5' });
  await until(() => logLines(logFile).length >= 1, 'the first headless launch');
  const first = logLines(logFile)[0];
  assert.equal(first.argv[first.argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(first.dir, dir);
  await s.agents.start({ project: 'alpha', mode: 'headless', task: 'there', model: 'claude-sonnet-5-5' });
  await until(() => logLines(logFile).length >= 2, 'the second headless launch');
  assert.equal(logLines(logFile)[1].dir, '', 'the claude run has no CLAUDE_CONFIG_DIR, even with one inherited');
});

// ---- the PM: switching accounts, failures, and the session's account ----

// Sets process.env values for one test and puts them back after it.
function withEnv(t, values) {
  const saved = {};
  for (const k of Object.keys(values)) saved[k] = process.env[k];
  Object.assign(process.env, values);
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

// A PM on a temp home with the fake claude. settingsOpts replaces pm settings; state (optional) is written to pm/state.json first.
// Returns the PM, its entries, its logs and helpers to read the fake's launches and messages.
function makePm(t, root, { model = 'claude-sonnet-5-5', failover, state, claude2Dir, fakeOpts = {} } = {}) {
  const home = path.join(root, 'home');
  const c2 = claude2Dir;
  const logFile = path.join(root, 'launches.jsonl');
  const fake = makeFakeClaude(root);
  withEnv(t, { C2_LOG: logFile, ...fakeOpts });
  if (state) {
    fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
    fs.writeFileSync(path.join(home, 'pm', 'state.json'), JSON.stringify(state));
  }
  const bus = new EventEmitter();
  let current = { pm: { model, autoEvents: false, driving: false, digestMinutes: 0, ...(failover ? { failover } : {}) } };
  const logs = [];
  const ctx = {
    config: { home, port: 11999, token: 'testtoken', claudeBin: fake, repoDir: REPO, claude2Dir: c2, opencodeBin: '/nonexistent/opencode', imagesMaxBytes: 1e6, filesMaxBytes: 1e6 },
    bus,
    store: require('../server/store.js'),
    settings: {
      get: () => current,
      update(patch) {
        current = { ...current, pm: { ...current.pm, ...(patch.pm || {}) } };
        bus.emit('settings', current);
        return current;
      },
    },
    log: (m) => logs.push(String(m)),
  };
  ctx.unread = unreadModule.create(ctx);
  ctx.pins = pinsModule.create(ctx);
  const entries = [];
  bus.on('pm.entry', (e) => entries.push(e));
  const pm = pmModule.create(ctx, {});
  t.after(() => pm.shutdown());
  return {
    pm,
    ctx,
    entries,
    logs,
    settings: ctx.settings,
    idle: () => pm.status().status === 'idle' && typeof pm.status().sessionId === 'string',
    msgs: () => logLines(logFile).filter((l) => l.msg !== undefined),
    launches: () => logLines(logFile).filter((l) => l.argv),
    stateFile: path.join(home, 'pm', 'state.json'),
  };
}

test('pm: switching between Claude and Claude 2 resumes the same session; a failed first turn on Claude 2 restarts fresh once', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-pm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c2 = fakeAccount(root, 'acct2', true);
  withEnv(t, { C2_FAIL_DIR: c2 });
  const h = makePm(t, root, { claude2Dir: c2 });
  const { launches, msgs, idle } = h;

  h.pm.start();
  await until(idle, 'the PM idle on Claude');
  h.pm.send('one');
  await until(() => msgs().some((m) => m.msg.includes('one')) && idle(), 'the first reply on Claude');
  const session = h.pm.status().sessionId;

  // Claude -> Claude 2: relaunched with --resume of the same session, on the second folder.
  h.settings.update({ pm: { model: 'claude2/claude-opus-5-5' } });
  await until(() => launches().length === 2 && idle(), 'the PM relaunched on Claude 2');
  assert.equal(launches()[1].argv[launches()[1].argv.indexOf('--resume') + 1], session, 'the same session id');
  assert.equal(launches()[1].dir, c2);
  assert.equal(launches()[1].argv[launches()[1].argv.indexOf('--model') + 1], 'claude-opus-5-5');

  // The first turn on Claude 2 fails (a resumed launch in the second folder): a fresh process, the recap and the failed message
  // again, once.
  h.pm.send('two');
  await until(() => launches().length === 3 && msgs().filter((m) => m.msg.includes('two')).length >= 2 && idle(), 'the fresh restart');
  assert.equal(launches()[2].argv.includes('--resume'), false, 'the fresh start has no --resume');
  assert.equal(launches()[2].dir, c2, 'it still runs on Claude 2');
  const resent = msgs().filter((m) => m.msg.includes('two'));
  assert.equal(resent.length, 2, 'the failed message was sent once more');
  assert.match(resent[1].msg, /changed to claude2\/claude-opus-5-5/, 'the recap says why');
  assert.ok(h.entries.some((e) => e.role === 'system' && /did not answer after the switch/.test(e.text)), 'a notice says so');
  assert.ok(h.logs.some((l) => l.includes(`dropped session ${session}`)), 'the dropped session id is logged');

  // Claude 2 -> Claude: resumes the session the fresh start made, with no folder set. The fallback is not used again.
  h.pm.send('three');
  await until(() => msgs().some((m) => m.msg.includes('three')) && idle(), 'the reply after the restart');
  h.settings.update({ pm: { model: 'claude-sonnet-5-5' } });
  await until(() => launches().length === 4 && idle(), 'the PM back on Claude');
  assert.equal(launches()[3].dir, '', 'no CLAUDE_CONFIG_DIR on Claude');
  assert.ok(launches()[3].argv.includes('--resume'), 'it resumes');
  assert.equal(launches()[3].argv[launches()[3].argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(msgs().filter((m) => m.msg.includes('two')).length, 2, 'the failed message is not sent a third time');
  // The session's account is kept in state.json, so a restart of the service knows where it ran.
  await until(() => JSON.parse(fs.readFileSync(h.stateFile, 'utf8')).sessionAccount === 'claude', 'the session account saved as claude');
});

test('pm: a limit on Claude 2 goes through the failover chain (no Claude 2 exception), and a sign-in error keeps the session', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-fo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c2 = fakeAccount(root, 'acct2', true);
  const failover = { ...settings.DEFAULTS.pm.failover, enabled: true, order: ['opencode/glm-5.3-flash-free'] };
  withEnv(t, { C2_LIMIT_DIR: c2 });
  const h = makePm(t, root, { model: 'claude2/claude-opus-5-5', failover, claude2Dir: c2 });
  h.pm.start();
  await until(h.idle, 'the PM idle on Claude 2');
  h.pm.send('limited');
  await until(() => h.entries.some((e) => e.role === 'system' && /Claude 2 limit reached/.test(e.text)), 'the failover notice for Claude 2');
  assert.ok(h.entries.some((e) => e.role === 'system' && /No other model in the failover list/.test(e.text)), 'it looked down the chain');
  assert.equal(h.settings.get().pm.model, 'claude2/claude-opus-5-5', 'nothing was switched on its own without a usable model');
});

test('pm: a sign-in error on the first turn after a switch keeps the session (no fresh start)', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c2 = fakeAccount(root, 'acct2', true);
  withEnv(t, { C2_FAIL_DIR: c2, C2_FAIL_TEXT: 'Not logged in, please log in again (401)' });
  const h = makePm(t, root, { claude2Dir: c2 });
  h.pm.start();
  await until(h.idle, 'the PM idle on Claude');
  h.pm.send('one');
  await until(() => h.msgs().some((m) => m.msg.includes('one')) && h.idle(), 'the first reply');
  const session = h.pm.status().sessionId;
  h.settings.update({ pm: { model: 'claude2/claude-opus-5-5' } });
  await until(() => h.launches().length === 2 && h.idle(), 'the PM on Claude 2');
  h.pm.send('two');
  await until(() => h.entries.some((e) => e.role === 'system' && /PM reply failed/.test(e.text)), 'the failed reply');
  assert.equal(h.launches().length, 2, 'no fresh process was started');
  assert.equal(h.msgs().filter((m) => m.msg.includes('two')).length, 1, 'the message was not sent again');
  assert.equal(h.pm.status().sessionId, session, 'the session is kept');
  assert.ok(!h.logs.some((l) => l.includes('dropped session')), 'nothing was dropped');
});

test('pm: a session saved on another account is dropped once when it fails after a restart of the service', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-claude2-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c2 = fakeAccount(root, 'acct2', true);
  withEnv(t, { C2_FAIL_DIR: '*' });
  // The state a service restart reads: the session ran on Claude 2, the PM is back on Claude.
  const h = makePm(t, root, { model: 'claude-sonnet-5-5', claude2Dir: c2, state: { sessionId: 's-old', sessionAccount: 'claude2' } });
  h.pm.start();
  await until(() => h.launches().length === 1 && h.idle(), 'the resumed start');
  h.pm.send('first after restart');
  await until(() => h.launches().length === 2 && h.idle(), 'a fresh start after the failed resumed turn');
  assert.equal(h.launches()[0].argv[h.launches()[0].argv.indexOf('--resume') + 1], 's-old', 'the first launch resumed the saved session');
  assert.equal(h.launches()[0].dir, '', 'on Claude');
  assert.equal(h.launches()[1].argv.includes('--resume'), false, 'the fresh start has no --resume');
  assert.ok(h.logs.some((l) => l.includes('dropped session s-old')), 'the dropped session id is logged');
});
