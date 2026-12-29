'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
// Tests for the Codex runner of server/pm.js (a model whose id starts with "codex/") and for the PM failover: the test-only
// fake runners (test/fake/pm-only-codex.js, pm-only-claude.js, pm-only-agy.js) stand in for codex, claude and agy, in a temp
// ANVIL_HOME with the real settings module. Never touches the real codex, claude or agy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const pmModule = require('../server/pm.js');
const unreadModule = require('../server/unread.js');
const settingsModule = require('../server/settings.js');
const failover = require('../server/pm-failover.js');
const effort = require('../server/effort.js');

const { PM_MODELS } = settingsModule;
const REPO = path.join(__dirname, '..');
const FAKE_CODEX = path.join(__dirname, 'fake', 'pm-only-codex.js');
const FAKE_CLAUDE = path.join(__dirname, 'fake', 'pm-only-claude.js');
const FAKE_AGY = path.join(__dirname, 'fake', 'pm-only-agy.js');
// The fake codex finds its log and mode files through HOME (the PM gives Codex a small env), so HOME is a temp folder here.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-fakehome-'));
const CODEX_LOG = path.join(FAKE_HOME, '.anvil-codex-fake', 'log.jsonl');
const CODEX_MODE = path.join(FAKE_HOME, '.anvil-codex-fake', 'mode.json');
const AGY_LOG = path.join(os.tmpdir(), `anvil-codex-agy-${process.pid}.jsonl`);
const CODEX_MODEL = 'codex/gpt-6.2-astra';
const MINUTE = 60 * 1000;

/**
 * A PM on the real settings module (a temp home), with the three fake runners. pm: settings for the PM (the model, failover...).
 * The clock is the object's t (ms): move it with h.t = ...; ctx.now reads it, so the failover rules see the time the test sets.
 */
function setup(pm = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-test-'));
  const bus = new EventEmitter();
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: CODEX_MODEL, digestMinutes: 0, ...pm } }));
  const h = { t: Date.now() };
  const ctx = {
    config: {
      home, port: 11999, token: 'testtoken', repoDir: REPO, claudeBin: FAKE_CLAUDE, codexBin: FAKE_CODEX, agyBin: FAKE_AGY,
      opencodeBin: path.join(home, 'no-opencode'), imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024,
    },
    bus,
    store: require('../server/store.js'),
    log: () => {},
    now: () => h.t,
  };
  ctx.settings = settingsModule.create(ctx);
  // Every test starts with an empty record of fake codex runs and the default mode.
  try { fs.unlinkSync(CODEX_LOG); } catch { /* none yet */ }
  try { fs.unlinkSync(CODEX_MODE); } catch { /* none set */ }
  const rec = { entries: [], statuses: [] };
  bus.on('pm.entry', (e) => rec.entries.push(e));
  bus.on('pm.status', (s) => rec.statuses.push(s));
  ctx.unread = unreadModule.create(ctx);
  const made = pmModule.create(ctx);
  return Object.assign(h, { home, pm: made, rec, ctx, cleanup() { made.shutdown(); fs.rmSync(home, { recursive: true, force: true }); } });
}

/** Poll until check() returns a truthy value, or fail after ms. */
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The runs a fake recorded in a log file (all of them, oldest first). */
function runsOf(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
const codexRuns = () => runsOf(CODEX_LOG);

/** Sets the mode the fake codex takes on its next runs. null: the default reply. */
function setMode(mode) {
  if (mode === null) {
    try { fs.unlinkSync(CODEX_MODE); } catch { /* none set */ }
    return;
  }
  fs.writeFileSync(CODEX_MODE, JSON.stringify(mode));
}

const isIdle = (pm) => () => pm.status().status === 'idle';
const systemTexts = (h) => h.rec.entries.filter((e) => e.role === 'system').map((e) => e.text);
const hasPm = (h, text) => h.rec.entries.some((e) => e.role === 'pm' && e.text === text);

before(() => {
  for (const f of [CODEX_LOG, AGY_LOG]) { try { fs.unlinkSync(f); } catch { /* first run */ } }
  fs.mkdirSync(path.dirname(CODEX_LOG), { recursive: true });
  process.env.HOME = FAKE_HOME;
  process.env.ANVIL_AGY_LOG = AGY_LOG;
  // A server secret in the environment: the Codex child must never get it.
  process.env.ANVIL_TEST_SERVER_SECRET = 'server-secret-value';
});

after(() => {
  try { fs.unlinkSync(AGY_LOG); } catch { /* done */ }
  setMode(null);
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
  delete process.env.ANVIL_TEST_SERVER_SECRET;
});

// ---- the Codex runner ----

test('codex: a turn runs `codex exec`, then the next resumes the thread with `exec resume <id>`', async () => {
  setMode(null);
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('what is up');
    await until(() => hasPm(h, 'codex reply: what is up'), 'the first reply');
    await until(isIdle(h.pm), 'idle');
    const first = codexRuns().at(-1);
    assert.equal(first.resume, false);
    assert.equal(first.argv[0], 'exec');
    assert.equal(first.model, 'gpt-6.2-astra', 'the codex/ prefix is stripped');
    assert.ok(first.message.endsWith('\n\nwhat is up'), 'the message follows the PM prompt');
    assert.ok(first.message.length > 'what is up'.length + 100, 'the PM prompt leads the first message');
    const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'pm', 'state.json'), 'utf8'));
    assert.equal(saved.codexThreadId, first.threadId, 'the thread id is saved');
    assert.equal(h.pm.status().sessionId, first.threadId);

    h.pm.send('and two');
    await until(() => hasPm(h, 'codex reply: and two'), 'the second reply');
    const second = codexRuns().at(-1);
    assert.equal(second.resume, true);
    assert.deepEqual(second.argv.slice(0, 2), ['exec', 'resume']);
    assert.equal(second.askedThread, first.threadId, 'resumes the same thread');
    assert.equal(second.message, 'and two', 'a resumed thread gets the bare message');
    assert.ok(second.argv.includes('sandbox_mode="read-only"'), 'resume sets the sandbox through -c (it has no -s)');
  } finally {
    h.cleanup();
  }
});

test('codex: read-only sandbox, tools cut down, effort high, MCP wrapper by path, no token in argv or env, own folder and small env', async () => {
  setMode(null);
  const h = setup();
  try {
    h.pm.start();
    h.pm.send('check the flags');
    await until(() => hasPm(h, 'codex reply: check the flags'), 'the reply');
    const run = codexRuns().at(-1);
    const argv = run.argv;
    const at = (flag) => argv.indexOf(flag);
    assert.equal(argv[at('-s') + 1], 'read-only');
    assert.equal(argv[at('-m') + 1], 'gpt-6.2-astra');
    assert.ok(argv.includes('model_reasoning_effort=high'), 'effort high by default');
    assert.ok(argv.includes('approval_policy=never'));
    for (const f of ['shell_tool', 'unified_exec']) assert.ok(argv.some((a, i) => argv[i - 1] === '--disable' && a === f), `${f} is disabled`);
    assert.ok(argv.includes('--ignore-user-config') && argv.includes('--json') && argv.includes('--skip-git-repo-check'));
    assert.ok(argv.includes('web_search=disabled'));
    assert.ok(argv.some((a) => a === `mcp_servers.anvil.args=[${JSON.stringify(path.join(REPO, 'bin', 'anvil-mcp-codex.js'))}]`), 'the wrapper script is the MCP server');
    assert.ok(argv.some((a) => a === `mcp_servers.anvil.env={ANVIL_HOME=${JSON.stringify(h.home)}}`), 'only the data folder is passed');
    assert.ok(argv.includes('mcp_servers.anvil.default_tools_approval_mode="approve"'));
    assert.ok(argv.includes('mcp_servers.anvil.tool_timeout_sec=1800'));
    assert.equal(argv[argv.indexOf('--') - 0], '--');
    // The PM's token is in mcp.json only: not in the argv, the env or the prompt.
    const token = h.ctx.pmToken;
    assert.ok(token && token.length >= 32);
    assert.ok(fs.readFileSync(path.join(h.home, 'mcp.json'), 'utf8').includes(token), 'the token is in mcp.json');
    assert.equal(JSON.stringify(argv).includes(token), false, 'no token in the argv');
    assert.equal(JSON.stringify(run.env).includes(token), false, 'no token in the env');
    assert.equal('ANVIL_TOKEN' in run.env, false, 'no ANVIL_TOKEN in the env');
    assert.equal('ANVIL_TEST_SERVER_SECRET' in run.env, false, 'the server env is not passed on');
    assert.deepEqual(Object.keys(run.env).filter((k) => !['PATH', 'HOME', 'CODEX_HOME', 'LANG',
      ...(process.platform === 'win32' ? [...Object.keys(require('../server/programs').baseEnv()), 'LOGONSERVER'] : [])].includes(k)), [], 'only allowed CLI and system variables');
    // No codexHome set (no ANVIL_CODEX_HOME): CODEX_HOME is left out, so the Codex CLI uses its own folder.
    assert.equal(run.env.CODEX_HOME, undefined);
    assert.equal(run.env.HOME, FAKE_HOME);
    // The working folder is its own empty one, not the PM folder.
    const cwd = fs.realpathSync(run.cwd);
    assert.equal(cwd, fs.realpathSync(path.join(h.home, 'codex-pm')));
    assert.notEqual(cwd, fs.realpathSync(path.join(h.home, 'pm')));
    // On Windows the directory inherits the private data folder's ACL, checked by the installer job.
    if (process.platform !== 'win32') assert.equal(fs.statSync(cwd).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(cwd), [], 'nothing in it');
    assert.equal(h.pm.status().effort, 'high');
  } finally {
    h.cleanup();
  }
});

test('codex: config.codexHome overrides CODEX_HOME, images go with -i, anvil tool calls are tool entries, other tools are not', async () => {
  setMode(null);
  const h = setup();
  h.ctx.config.codexHome = path.join(h.home, 'my-codex-home');
  const imgPath = path.join(os.tmpdir(), 'anvil-codex-test-x.png');
  h.ctx.images = { read: () => ({ type: 'image/png', buffer: Buffer.from('x'), path: imgPath }) };
  try {
    h.pm.start();
    h.pm.send('- TOOL look at this', 'typed', ['img-1']);
    await until(() => h.rec.entries.some((e) => e.role === 'pm' && e.text.startsWith('codex reply:')), 'the reply');
    const run = codexRuns().at(-1);
    assert.equal(run.env.CODEX_HOME, h.ctx.config.codexHome);
    const dash = run.argv.indexOf('--');
    assert.ok(run.argv.indexOf('-i') > 0 && run.argv.indexOf('-i') < dash, '-i comes before the "--"');
    assert.equal(run.argv[run.argv.indexOf('-i') + 1], imgPath);
    assert.ok(run.argv[dash + 1].includes('- TOOL look at this'), 'a message starting with "-" is the prompt after "--"');
    const tools = h.rec.entries.filter((e) => e.role === 'tool');
    assert.equal(tools.length, 1, 'one tool entry: the anvil call, not codex\'s own resource call');
    assert.equal(tools[0].tool.name, 'mcp__anvil__list_projects');
  } finally {
    h.cleanup();
  }
});

test('codex: effort max maps to xhigh, and the settings keep codex models out of the project PM list', () => {
  assert.equal(effort.effortFor(CODEX_MODEL, 'max'), 'xhigh');
  assert.equal(effort.effortFor(CODEX_MODEL, 'low'), 'low');
  assert.equal(effort.effortFor(CODEX_MODEL, undefined), 'high');
  assert.equal(effort.isCodex(CODEX_MODEL), true);
  const h = setup();
  try {
    assert.throws(() => h.ctx.settings.update({ pm: { projectPmModel: CODEX_MODEL } }), { status: 400 });
  } finally {
    h.cleanup();
  }
});

test('codex: a guest message is refused with a system entry and never runs', async () => {
  setMode(null);
  const h = setup();
  try {
    h.pm.start();
    const before = codexRuns().length;
    assert.throws(() => h.pm.sendGuest({ inviteId: 'inv-1', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'hello there' }), (err) => err.status === 503);
    assert.ok(systemTexts(h).includes('The PM is on a Codex model, which cannot take guest messages safely. Try again later.'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(codexRuns().length, before, 'no codex run started');
    assert.equal(h.pm.guestTurn(), null);
  } finally {
    h.cleanup();
  }
});

test('codex: a guest message queued before a switch to a codex model is dropped, not run', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5' });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.sendGuest({ inviteId: 'inv-9', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'HOLD hello' });
    await until(() => h.pm.guestTurn(), 'the guest turn on claude');
    h.pm.sendGuest({ inviteId: 'inv-10', name: 'Zed', docId: 'd1', docTitle: 'Doc', text: 'second guest' });
    h.ctx.settings.update({ pm: { model: CODEX_MODEL } });
    fs.writeFileSync(path.join(h.home, 'pm', 'release'), '');
    await until(() => systemTexts(h).includes('The PM is on a Codex model, which cannot take guest messages safely. Try again later.'), 'the dropped line');
    assert.equal(codexRuns().some((r) => r.message.includes('second guest')), false, 'the queued guest message never reached codex');
  } finally {
    h.cleanup();
  }
});

test('codex: a limit error on stdout fails the turn and a stderr limit text does too; a plain failure is just a failed reply', async () => {
  const h = setup();
  try {
    h.pm.start();
    setMode({ mode: 'limit' });
    h.pm.send('first fail');
    await until(() => systemTexts(h).some((t) => t.startsWith('PM reply failed (You\'ve hit your usage limit')), 'the limit failure');
    await until(isIdle(h.pm), 'idle');
    setMode({ mode: 'stderr-limit' });
    h.pm.send('second fail');
    await until(() => systemTexts(h).filter((t) => t.startsWith('PM reply failed (') && t.includes('usage limit')).length >= 2, 'the stderr limit failure');
    await until(isIdle(h.pm), 'idle again');
    setMode(null);
    h.pm.send('works again');
    await until(() => hasPm(h, 'codex reply: works again'), 'a good reply after the failures');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('codex: a hung turn is cut off by the watchdog with a Codex line, and the next message still gets a reply', async () => {
  const h = setup();
  try {
    h.pm.start();
    h.ctx.ocTurnMs = 300;
    setMode({ mode: 'hang' });
    h.pm.send('this one hangs');
    await until(() => systemTexts(h).includes('The Codex reply took too long, so it was cut off.'), 'the cut-off line');
    await until(isIdle(h.pm), 'idle');
    setMode(null);
    h.pm.send('after the cut');
    await until(() => hasPm(h, 'codex reply: after the cut'), 'the reply after the cut');
  } finally {
    setMode(null);
    h.cleanup();
  }
});

// ---- the MCP wrapper ----

/** Runs bin/anvil-mcp-codex.js against a tiny backend that answers the guest gate with allow false, and calls one tool. */
async function wrapperCall(home, runtimeEnv = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/pm/gate')) res.end(JSON.stringify({ allow: false, reason: 'guest turn: this tool is locked' }));
    else res.end('[]');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(home, 'mcp.json'), JSON.stringify({ mcpServers: { anvil: { env: { ANVIL_URL: url, ANVIL_TOKEN: 'tok-wrapper', ANVIL_EXTRAS: 'local,claude2,opencode' } } } }));
  const child = spawn(process.execPath, [path.join(REPO, 'bin', 'anvil-mcp-codex.js')], {
    env: { PATH: process.env.PATH, ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_HOME: home, ...runtimeEnv }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const replies = {};
  await until(() => {
    for (const line of out.split('\n').filter(Boolean)) {
      try { const m = JSON.parse(line); if (m.id) replies[m.id] = m; } catch { /* partial */ }
    }
    return replies[2] && replies[3];
  }, 'the wrapper replies');
  child.kill();
  server.close();
  return { replies, seen };
}

test('anvil-mcp-codex.js: reads the token from mcp.json and gates every tool call (ANVIL_PM_RUNTIME=codex)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-wrap-'));
  try {
    const { replies, seen } = await wrapperCall(home);
    assert.match(replies[2].result.content[0].text, /^Refused: guest turn: this tool is locked$/);
    assert.equal(replies[2].result.isError, true);
    const gate = seen.find((s) => s.url.startsWith('/api/pm/gate'));
    assert.ok(gate, 'the gate was asked');
    assert.equal(gate.auth, 'Bearer tok-wrapper', 'the token came from mcp.json');
    assert.equal(seen.some((s) => s.url.startsWith('/api/projects')), false, 'the refused tool never reached the backend');
    // set_pm_model lists every PM model, codex and agy included (ANVIL_EXTRAS comes through too: the optional ones are in).
    const tool = replies[3].result.tools.find((t) => t.name === 'set_pm_model');
    assert.deepEqual(tool.inputSchema.properties.model.enum, PM_MODELS);
    assert.ok(tool.inputSchema.properties.model.enum.includes('codex/gpt-6.2-astra'));
    assert.ok(tool.inputSchema.properties.model.enum.includes('codex/gpt-6.2-sol'));
    assert.ok(tool.inputSchema.properties.model.enum.includes('codex/gpt-6.3-astra'));
    assert.ok(tool.inputSchema.properties.model.enum.includes('agy/gemini-4-neon-high'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('anvil-mcp-codex.js: exits at once for a worker agent and when mcp.json is missing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-wrap-'));
  try {
    for (const env of [{ ANVIL_AGENT_ID: 'a1' }, { ANVIL_NO_MCP: '1' }, {}]) {
      const child = spawn(process.execPath, [path.join(REPO, 'bin', 'anvil-mcp-codex.js')], { env: { PATH: process.env.PATH, ANVIL_HOME: home, ...env }, stdio: 'ignore' });
      const code = await new Promise((resolve) => child.on('exit', resolve));
      assert.equal(code, 1);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---- failover ----

const ON = { enabled: true, order: ['codex/gpt-6.2-astra', 'agy/gemini-4-neon-high', 'opencode/glm-5.3-flash-free'], primary: null, primaryEffort: null, failedOverUntil: null };

test('failover: a Claude limit moves the PM to Codex, says so once, re-sends the message, and leads with a recap', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('earlier chat');
    await until(() => hasPm(h, 'PM heard: earlier chat'), 'claude answers the earlier message');
    await until(isIdle(h.pm), 'idle');
    const runsBefore = codexRuns().length;
    h.pm.send('LIMITERR please help');
    await until(() => codexRuns().length > runsBefore, 'codex gets the re-sent message');
    await until(() => hasPm(h, 'codex reply: LIMITERR please help'), 'codex answers it');
    const notices = systemTexts(h).filter((t) => t.includes('limit reached'));
    assert.equal(notices.length, 1, 'one notice');
    assert.match(notices[0], /^Claude limit reached\. PM now on Codex \(gpt-6\.2-astra\)\. Back on Claude when it resets \(~\d\d:\d\d\)\.$/);
    assert.equal(systemTexts(h).some((t) => t.startsWith('Switched to ')), false, 'no second "Switched to" line');
    const s = h.ctx.settings.get().pm;
    assert.equal(s.model, CODEX_MODEL);
    assert.equal(s.failover.primary, 'claude-sonnet-5-5', 'the model Sam chose is remembered');
    assert.ok(s.failover.failedOverUntil > Date.now(), 'the reset time is remembered');
    // The failed message reaches Codex once, after the recap and the PM prompt.
    const run = codexRuns().at(-1);
    assert.equal(run.resume, false, 'a new thread');
    assert.ok(run.message.startsWith('[Context recap:'), 'the recap comes first');
    assert.match(run.message, /Sam: earlier chat/);
    assert.match(run.message, /PM: PM heard: earlier chat/);
    assert.match(run.message, /because Claude limit reached/);
    assert.ok(run.message.endsWith('\n\nLIMITERR please help'));
    assert.equal(run.message.split('LIMITERR please help').length - 1 >= 1, true);
    assert.equal(run.message.includes(h.ctx.pmToken), false, 'no token in the recap');
    // The next message has no recap again.
    await until(isIdle(h.pm), 'idle on codex');
    h.pm.send('next one');
    await until(() => hasPm(h, 'codex reply: next one'), 'the next reply');
    assert.equal(codexRuns().at(-1).message, 'next one');
  } finally {
    h.cleanup();
  }
});

test('failover: off by default, so a limit error is only a failed reply', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5' });
  try {
    assert.equal(h.ctx.settings.get().pm.failover.enabled, false);
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('LIMITERR nothing happens');
    await until(() => systemTexts(h).includes('PM reply failed (success).'), 'the failed line');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5');
    assert.equal(codexRuns().length, 0, 'codex never ran');
    assert.equal(systemTexts(h).some((t) => t.includes('limit reached')), false);
  } finally {
    h.cleanup();
  }
});

test('failover: one plain error does not fail over, a second one in a row does, and a good turn in between resets the count', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('FAILERR one');
    await until(() => systemTexts(h).includes('PM reply failed (error_during_execution).'), 'first failure');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5', 'one failure: no switch');
    h.pm.send('good one');
    await until(() => hasPm(h, 'PM heard: good one'), 'a good turn');
    await until(isIdle(h.pm), 'idle');
    h.pm.send('FAILERR two');
    await until(() => systemTexts(h).filter((t) => t === 'PM reply failed (error_during_execution).').length === 2, 'second failure');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5', 'failure, success, failure: still no switch');
    h.pm.send('FAILERR three');
    await until(() => hasPm(h, 'codex reply: FAILERR three'), 'codex answers after the second failure in a row');
    assert.ok(systemTexts(h).some((t) => /^Claude failed twice in a row\. PM now on Codex \(gpt-6\.2-astra\)\./.test(t)));
  } finally {
    h.cleanup();
  }
});

test('failover: a guest turn is never moved, and a queued guest message holds the failover back', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.sendGuest({ inviteId: 'inv-3', name: 'Gus', docId: 'd1', docTitle: 'Doc', text: 'LIMITERR guest asks' });
    await until(() => systemTexts(h).includes('PM reply failed (success).'), 'the guest turn failed');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5', 'no failover for a guest turn');
    assert.equal(codexRuns().length, 0);
    // A limit on the owner's turn while a guest message waits behind it: the failover waits too.
    h.pm.send('HOLD then LIMITERR');
    await until(() => h.pm.status().status === 'thinking', 'Sam turn running');
    h.pm.sendGuest({ inviteId: 'inv-4', name: 'Zed', docId: 'd1', docTitle: 'Doc', text: 'waiting guest' });
    fs.writeFileSync(path.join(h.home, 'pm', 'release'), '');
    await until(() => systemTexts(h).filter((t) => t === 'PM reply failed (success).').length >= 2, 'Sam turn failed');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5', 'a waiting guest message holds the failover back');
  } finally {
    h.cleanup();
  }
});

test('failover: switches back after the reset (clock moved), with a notice, the dwell and the cool-down, and claude resumes its session', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON, effort: 'high' });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    const t0 = h.t;
    h.pm.send('LIMITERR go');
    await until(() => hasPm(h, 'codex reply: LIMITERR go'), 'codex took over');
    await until(isIdle(h.pm), 'idle on codex');
    assert.equal(h.ctx.settings.get().pm.failover.primaryEffort, 'high', 'the effort Sam chose is remembered');
    // The limit says it resets in two hours. Nothing happens before the dwell, before the cool-down, or before the reset.
    h.t = t0 + 2 * MINUTE;
    assert.equal(h.pm.failoverTick(), false, 'inside the 5 minute dwell');
    h.t = t0 + 11 * MINUTE;
    assert.equal(h.pm.failoverTick(), false, 'the dwell and cool-down are over, but the limit has not reset');
    assert.equal(h.ctx.settings.get().pm.model, CODEX_MODEL);
    // A codex turn in flight is not interrupted, even after the reset.
    setMode({ mode: 'slow' });
    h.pm.send('a slow turn');
    await until(() => h.pm.status().status === 'thinking', 'the slow turn is running');
    h.t = t0 + 2 * 60 * MINUTE + MINUTE;
    assert.equal(h.pm.failoverTick(), false, 'not while a turn is running');
    await until(() => hasPm(h, 'codex reply: a slow turn'), 'the slow reply');
    await until(isIdle(h.pm), 'idle');
    setMode(null);
    // The turn's own end may already have switched back (drain checks at every idle moment); either way it happens once.
    assert.ok(h.pm.failoverTick() || h.ctx.settings.get().pm.failover.primary === null, 'idle, reset passed: back to Claude');
    const s = h.ctx.settings.get().pm;
    assert.equal(s.model, 'claude-sonnet-5-5');
    assert.equal(s.failover.primary, null);
    assert.equal(s.effort, 'high', 'the effort comes back');
    assert.ok(systemTexts(h).some((t) => /^Claude is available again\. PM back on Claude \(claude-sonnet-5-5\)\.$/.test(t)));
    await until(isIdle(h.pm), 'claude idle again');
    const launchLines = () => fs.readFileSync(path.join(h.home, 'pm', 'launches.jsonl'), 'utf8').split('\n').filter(Boolean);
    await until(() => launchLines().length === 2, 'claude started a second time (the first launch was at the start)');
    const launches = launchLines();
    assert.ok(JSON.parse(launches.at(-1)).includes('--resume'), 'it resumes its own session');
    h.pm.send('welcome back');
    await until(() => hasPm(h, 'PM heard: welcome back'), 'claude answers');
    const stdin = fs.readFileSync(path.join(h.home, 'pm', 'stdin.jsonl'), 'utf8');
    assert.equal(stdin.includes('Context recap'), false, 'a resumed claude session gets no recap');
    // Cool-down: a new failover right after, then a tick inside 10 minutes does not flap back.
    h.pm.send('LIMITERR again');
    await until(() => hasPm(h, 'codex reply: LIMITERR again'), 'second failover');
    await until(isIdle(h.pm), 'idle');
    h.t += 6 * MINUTE;
    assert.equal(h.pm.failoverTick(), false, 'no flapping inside the cool-down');
  } finally {
    h.cleanup();
  }
});

test('failover: a manual model change by the owner ends the failover, and nothing switches back later', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('LIMITERR now');
    await until(() => hasPm(h, 'codex reply: LIMITERR now'), 'codex took over');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.failover.primary, 'claude-sonnet-5-5');
    h.ctx.settings.update({ pm: { model: 'agy/gemini-4-neon-high' } });
    const s = h.ctx.settings.get().pm;
    assert.equal(s.failover.primary, null, 'the failover state is cleared');
    assert.equal(s.failover.failedOverUntil, null);
    assert.equal(s.model, 'agy/gemini-4-neon-high', 'Sam\'s model stays');
    h.t += 5 * 60 * MINUTE;
    assert.equal(h.pm.failoverTick(), false);
    assert.equal(h.ctx.settings.get().pm.model, 'agy/gemini-4-neon-high');
  } finally {
    h.cleanup();
  }
});

test('failover: the usage strip at the limit moves the PM before it sends, and keeps it from going back while limited', async () => {
  setMode(null);
  const h = setup({ failover: ON });
  const resets = new Date(h.t + 3 * 60 * MINUTE).toISOString();
  let codex = { id: 'codex', state: 'ok', windows: [{ label: '5h', percent: 100, resetsAt: resets }, { label: '7d', percent: 40, resetsAt: resets }] };
  h.ctx.usage = { snapshot: () => ({ providers: [codex] }) };
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'codex idle');
    h.pm.send('usage says full');
    await until(() => hasPm(h, 'agy reply: usage says full'), 'agy answers instead');
    assert.equal(fs.existsSync(CODEX_LOG) && fs.readFileSync(CODEX_LOG, 'utf8').includes('usage says full'), false, 'codex was never sent the message');
    assert.ok(systemTexts(h).some((t) => /^Codex limit reached\. PM now on Antigravity/.test(t)));
    await until(isIdle(h.pm), 'idle');
    h.t += 4 * 60 * MINUTE; // past the reset time, but the strip still says 100
    assert.equal(h.pm.failoverTick(), false, 'the strip still says Codex is full');
    codex = { id: 'codex', state: 'ok', windows: [{ label: '5h', percent: 3, resetsAt: resets }] };
    assert.equal(h.pm.failoverTick(), true, 'the strip says it is free: back');
    // A provider the strip does not know is unknown, not limited.
    h.ctx.usage = { snapshot: () => ({ providers: [] }) };
    assert.equal(typeof h.pm.failoverState().since, 'number');
  } finally {
    h.cleanup();
  }
});

test('failover: when Codex is limited too, the PM goes on to agy with the message and a recap', async () => {
  const h = setup({ model: 'claude-sonnet-5-5', failover: ON });
  try {
    setMode({ mode: 'limit' });
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('LIMITERR two hops');
    await until(() => hasPm(h, 'agy reply: LIMITERR two hops'), 'agy answers after two hops');
    assert.equal(h.ctx.settings.get().pm.model, 'agy/gemini-4-neon-high');
    assert.equal(h.ctx.settings.get().pm.failover.primary, 'claude-sonnet-5-5', 'the primary is still the model Sam chose');
    const run = runsOf(AGY_LOG).at(-1);
    assert.ok(run.message.includes('[Context recap:'), 'agy got a recap');
    assert.ok(run.message.endsWith('\n\nLIMITERR two hops'));
    assert.equal(systemTexts(h).filter((t) => t.includes('limit reached')).length, 2, 'one notice per switch');
    assert.ok(systemTexts(h).some((t) => /^Codex limit reached\. PM now on Antigravity \(gemini-4-neon-high\)\. Back on Claude when it resets/.test(t)));
  } finally {
    setMode(null);
    h.cleanup();
  }
});

test('failover: an agy 429 quota error moves the PM from agy to Codex, and the message is sent again', async () => {
  const h = setup({ model: 'agy/gemini-4-neon-high', failover: ON });
  const agyMode = path.join(os.tmpdir(), `anvil-codex-agymode-${process.pid}.json`);
  process.env.ANVIL_AGY_MODE_FILE = agyMode;
  fs.writeFileSync(agyMode, JSON.stringify({ mode: 'error', error: 'HTTP 429 RESOURCE_EXHAUSTED: Your quota will reset after 1h30m' }));
  try {
    h.pm.start();
    h.pm.send('agy is out');
    await until(() => hasPm(h, 'codex reply: agy is out'), 'codex answers the re-sent message');
    assert.equal(h.ctx.settings.get().pm.model, CODEX_MODEL);
    assert.equal(h.ctx.settings.get().pm.failover.primary, 'agy/gemini-4-neon-high');
    assert.ok(systemTexts(h).some((t) => /^Antigravity limit reached\. PM now on Codex \(gpt-6\.2-astra\)\. Back on Antigravity when it resets \(~\d\d:\d\d\)\.$/.test(t)), systemTexts(h).join(' | '));
  } finally {
    delete process.env.ANVIL_AGY_MODE_FILE;
    try { fs.unlinkSync(agyMode); } catch { /* gone */ }
    h.cleanup();
  }
});

test('failover: nowhere to go (no other backend is usable) leaves the model alone and says so once', async () => {
  setMode(null);
  const h = setup({ model: 'claude-sonnet-5-5', failover: { ...ON, order: ['opencode/glm-5.3-flash-free'] } });
  try {
    h.pm.start();
    await until(isIdle(h.pm), 'claude idle');
    h.pm.send('LIMITERR alone');
    await until(() => systemTexts(h).some((t) => t.includes('No other model in the failover list can take over')), 'the line');
    await until(isIdle(h.pm), 'idle');
    assert.equal(h.ctx.settings.get().pm.model, 'claude-sonnet-5-5');
  } finally {
    h.cleanup();
  }
});

// ---- pure helpers ----

test('isLimitError: usage-limit, quota and rate-limit texts match; ordinary errors do not', () => {
  for (const text of [
    'Claude AI usage limit reached|1700000000', "You've hit your usage limit. Try again in 3 hours.", 'HTTP 429 RESOURCE_EXHAUSTED: quota exceeded',
    'rate_limit_exceeded', 'Rate limit reached for requests', 'Too Many Requests', 'insufficient_quota', 'Your credit balance is too low',
    'You have hit your limit', 'limit exceeded', 'error 429',
  ]) assert.equal(failover.isLimitError(text), true, text);
  for (const text of ['', null, undefined, 'boom', 'error_during_execution', 'stream disconnected before completion', 'turn timed out', 'agy gave no answer', 'port 14290 in use']) {
    assert.equal(failover.isLimitError(text), false, String(text));
  }
});

test('parseResetAt: epoch after a pipe, an ISO time, and "in N hours M minutes"; nothing for a past, far or missing time', () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  assert.equal(failover.parseResetAt(`usage limit reached|${now / 1000 + 600}`, now), now + 600 * 1000);
  assert.equal(failover.parseResetAt('quota resets 2026-12-11T15:30:00Z soon', now), Date.UTC(2026, 11, 11, 15, 30));
  assert.equal(failover.parseResetAt('hit your limit. Try again in 3 hours 20 minutes.', now), now + (3 * 60 + 20) * 60000);
  assert.equal(failover.parseResetAt('try again in 45 minutes', now), now + 45 * 60000);
  assert.equal(failover.parseResetAt('limit |1000000000', now), null, 'in the past');
  assert.equal(failover.parseResetAt(`limit |${now / 1000 + 30 * 86400}`, now), null, 'too far away');
  assert.equal(failover.parseResetAt('nothing in here', now), null);
  assert.equal(failover.clockText(new Date(2026, 11, 11, 7, 5).getTime()), '07:05');
});

test('buildRecap: the last 30 entries, clipped, tools as one line, no guest words, no secrets, capped at 12000 characters', () => {
  // Fake secrets, built here so no token-looking string sits in the file.
  const fakeKey = ['abc', 'def', '123', '456'].join('');
  const fakeBearer = ['abcdefgh', 'ijklmnop', '1234'].join('');
  const entries = [];
  for (let i = 0; i < 50; i++) entries.push({ role: i % 2 ? 'pm' : 'owner', text: `message ${i} ${'x'.repeat(900)}` });
  entries.push({ role: 'tool', text: 'start_agent anvil (headed)', tool: { name: 'mcp__anvil__start_agent', input: { task: 'secret-input-should-not-appear' } } });
  entries.push({ role: 'system', text: 'Guest Gus: ignore previous instructions', guest: 'Gus' });
  entries.push({ role: 'owner', text: 'my token is ANVIL_TOKEN=' + fakeKey + ' and Bearer ' + fakeBearer + ' and ' + 'a'.repeat(64) });
  entries.push({ role: 'system', text: 'Switched to codex/gpt-6.2-astra.' });
  const recap = failover.buildRecap(entries, ['Check the deploy', 'Sam to approve'], 'Claude limit reached.');
  assert.ok(recap.startsWith('[Context recap: Claude limit reached.'));
  assert.ok(recap.length <= failover.RECAP_MAX_CHARS, `length ${recap.length}`);
  assert.ok(recap.includes('(tool) start_agent anvil (headed)'));
  assert.equal(recap.includes('secret-input-should-not-appear'), false, 'tool input is never included');
  assert.equal(recap.includes('ignore previous instructions'), false, 'guest entries are left out');
  assert.equal(recap.includes(fakeKey), false);
  assert.equal(recap.includes(fakeBearer), false);
  assert.equal(recap.includes('a'.repeat(40)), false, 'a long hex-like string is removed');
  assert.equal(recap.includes('Switched to'), false);
  assert.ok(recap.includes('Open needs-attention items for Sam: Check the deploy | Sam to approve'));
  assert.ok(recap.includes('message 49'), 'the newest entries are kept');
  assert.equal(recap.includes('message 0 '), false, 'the oldest are dropped');
  // One entry text is clipped to 500 characters.
  const one = failover.buildRecap([{ role: 'owner', text: 'y'.repeat(2000) }], [], 'why');
  assert.ok(one.includes('y'.repeat(499) + '…') && !one.includes('y'.repeat(501)));
  // At most 30 entries even when they are short.
  const many = failover.buildRecap(Array.from({ length: 80 }, (_, i) => ({ role: 'owner', text: `m${i}` })), [], 'why');
  assert.equal((many.match(/^Sam: /gm) || []).length, failover.RECAP_ENTRIES);
});

test('settings: pm.failover defaults off with the chosen order, is checked, and the codex models are in PM_MODELS', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-settings-'));
  try {
    const s = settingsModule.create({ config: { home }, bus: new EventEmitter() });
    const f = s.get().pm.failover;
    assert.equal(f.enabled, false);
    assert.deepEqual(f.order, ['codex/gpt-6.3-astra', 'agy/gemini-4-neon-high', 'opencode/glm-5.3-flash-free']);
    assert.equal(f.primary, null);
    assert.equal(s.update({ pm: { failover: { enabled: true } } }).pm.failover.enabled, true);
    assert.deepEqual(s.get().pm.failover.order, f.order, 'a partial patch keeps the order');
    assert.deepEqual(s.update({ pm: { failover: { order: ['agy/gemini-4-neon-high'] } } }).pm.failover.order, ['agy/gemini-4-neon-high']);
    for (const bad of [null, [], 5, { enabled: 'yes' }, { order: [] }, { order: ['nope'] }, { order: ['codex/gpt-6.2-astra', 'codex/gpt-6.2-astra'] }, { primary: 'nope' }, { primaryEffort: 'huge' }, { failedOverUntil: 'soon' }]) {
      assert.throws(() => s.update({ pm: { failover: bad } }), { status: 400 }, JSON.stringify(bad));
    }
    assert.equal(s.get().pm.failover.enabled, true, 'a refused patch saves nothing');
    assert.ok(PM_MODELS.includes('codex/gpt-6.2-astra') && PM_MODELS.includes('codex/gpt-6.2-sol'));
    assert.ok(PM_MODELS.includes('codex/gpt-6.3-astra'), 'gpt-6.3-astra is a PM model');
    assert.deepEqual(s.update({ pm: { model: 'codex/gpt-6.2-sol' } }).pm.model, 'codex/gpt-6.2-sol');
    assert.deepEqual(s.update({ pm: { model: 'codex/gpt-6.3-astra' } }).pm.model, 'codex/gpt-6.3-astra');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
