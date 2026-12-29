'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for Codex worker agents (codex/<slug> models) in server/agents.js and server/agent-codex.js: headless `codex exec --json`
// runs, follow-ups with `codex exec resume`, the workspace-write sandbox flags, the minimal env, failures and usage limits,
// stop, read_agent, and the 400s (bad model, effort, promote). Headed Codex agents are in test/agents-codex-headed.test.js; here one
// only checks that a headed start is no longer refused. Never runs the real codex.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_CODEX = path.join(__dirname, 'fake', 'agent-codex.js');
const TOKEN = 'testtoken';
const MODEL = 'codex/gpt-6.2-astra';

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
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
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

async function agentById(id) {
  const r = await api('GET', '/api/agents');
  return r.body.find((a) => a.id === id) || null;
}

const untilStatus = (id, status) => waitFor(`agent ${id} ${status}`, async () => {
  const a = await agentById(id);
  return a && a.status === status ? a : null;
});

function codexRuns() {
  try {
    return fs.readFileSync(S.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const runOf = (prompt) => codexRuns().find((r) => r.prompt === prompt);
const startCodex = (task, extra = {}) => api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: MODEL, task, ...extra });
const flagValues = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-agent-'));
  S.runDir = `/run/anvil-codex-agent-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(S.runDir, { recursive: true, mode: 0o755 });
  S.sock = path.join(S.runDir, 'tmux.sock');
  S.home = path.join(S.root, 'home');
  S.projects = path.join(S.root, 'projects');
  S.alpha = path.join(S.projects, 'alpha');
  S.fakeHome = path.join(S.root, 'fakehome'); // HOME of the codex child: the fake logs here
  S.log = path.join(S.fakeHome, '.anvil-codex-worker-fake', 'log.jsonl');
  S.wrappitList = path.join(S.root, 'wrappit-projects.json');
  fs.mkdirSync(path.join(S.alpha, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(S.alpha, '.wrappit', 'PROJECT.md'), '# Alpha\n\nTest repo.\n');
  fs.writeFileSync(S.wrappitList, JSON.stringify([S.alpha]));
  fs.mkdirSync(S.home, { recursive: true });
  fs.mkdirSync(S.fakeHome, { recursive: true });
  fs.writeFileSync(path.join(S.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));

  S.oldHome = process.env.HOME;
  process.env.HOME = S.fakeHome;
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
      ANVIL_WRAPPIT_PROJECTS: S.wrappitList,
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
  S.handle.ctx.config.codexBin = FAKE_CODEX;
  S.handle.ctx.config.codexHome = path.join(S.root, 'my-codex-home');
  S.events = [];
  S.handle.ctx.bus.on('agent.event', (e) => S.events.push(e));
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true, maxRetries: 8 });
  if (S.oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = S.oldHome;
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true, maxRetries: 8 });
});

test('headless codex worker: runs to done, saves the thread id, sandbox flags, prompt after --, project cwd', async () => {
  const start = await startCodex('make hello', { name: 'cx-one' });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.body.model, MODEL);
  assert.equal(start.body.effort, 'high', 'codex agents default to high');
  const id = start.body.id;

  const done = await untilStatus(id, 'done');
  assert.equal(done.lastMessage, 'codex did: make hello', 'the final answer wins over later commentary');
  assert.match(done.sessionId, /^[0-9a-f-]{36}$/, 'thread id from thread.started');
  assert.ok(S.events.some((e) => e.kind === 'finished' && e.agent.id === id && e.text === 'codex did: make hello'));

  const run = runOf('make hello');
  assert.ok(run, 'fake codex recorded the run');
  assert.equal(run.cwd, fs.realpathSync(S.alpha), 'cwd is the project folder');
  assert.deepEqual(run.argv.slice(0, 2), ['exec', '--json']);
  assert.equal(run.argv.includes('resume'), false);
  assert.deepEqual(flagValues(run.argv, '-s'), ['workspace-write']);
  assert.deepEqual(flagValues(run.argv, '-m'), ['gpt-6.2-astra']);
  const cs = flagValues(run.argv, '-c');
  for (const c of ['approval_policy=never', 'model_reasoning_effort=high', 'sandbox_workspace_write.network_access=false',
    'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true']) {
    assert.ok(cs.includes(c), `has -c ${c}`);
  }
  assert.ok(run.argv.includes('--skip-git-repo-check'));
  assert.ok(run.argv.includes('--ignore-user-config'));
  assert.equal(run.argv.some((a) => a.startsWith('--dangerously')), false);
  assert.equal(run.argv.some((a) => /danger-full-access|read-only/.test(a)), false);
  assert.equal(run.argv.some((a) => /mcp_servers/.test(a)), false, 'no Anvil MCP');
  const dash = run.argv.indexOf('--');
  assert.equal(dash, run.argv.length - 2, 'the prompt is the last argument, after --');
  assert.equal(run.argv[dash + 1], 'make hello');
});

test('codex worker env: only PATH, HOME, CODEX_HOME, LANG; CODEX_HOME is the configured one; no Anvil keys', async () => {
  const run = runOf('make hello');
  assert.ok(run);
  assert.deepEqual(run.envKeys.filter((k) => !['PATH', 'HOME', 'CODEX_HOME', 'LANG', ...Object.keys(require('../server/programs').baseEnv()), ...(process.platform === 'win32' ? ['LOGONSERVER'] : [])].includes(k)), []);
  assert.equal(run.envKeys.some((k) => k.startsWith('ANVIL_')), false);
  assert.equal(run.codexHome, path.join(S.root, 'my-codex-home'));
  assert.ok(run.envKeys.includes('PATH') && run.envKeys.includes('HOME'));
});

test('codex worker: read_agent shows messages and one line per command or tool; list shows it', async () => {
  const list = await api('GET', '/api/agents');
  assert.ok(list.body.some((a) => a.name === 'cx-one' && a.model === MODEL));
  const one = list.body.find((a) => a.name === 'cx-one');
  const read = await api('GET', `/api/agents/${one.id}/read`);
  assert.equal(read.status, 200);
  const lines = read.body.screen.split('\n');
  assert.deepEqual(lines, [
    'looking at it',
    '$ /bin/bash -lc "echo hi > hello.txt"',
    'tool: codex/list_mcp_resources',
    'codex did: make hello',
    'a late commentary',
  ]);
});

test('codex follow-up: send uses `exec resume <thread id>` with workspace-write as a -c value; effort kept for the next run', async () => {
  const start = await startCodex('first turn');
  const id = start.body.id;
  const done = await untilStatus(id, 'done');

  // effort: max maps to xhigh at the next run (kept like a headless claude agent)
  const eff = await api('POST', `/api/agents/${id}/effort`, { effort: 'max' });
  assert.equal(eff.status, 200, eff.text);
  assert.equal(eff.body.applies, 'next turn');

  const follow = await api('POST', `/api/agents/${id}/send`, { text: '- second turn' });
  assert.equal(follow.status, 200, follow.text);
  await waitFor('follow-up done', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' && a.lastMessage === 'codex did: - second turn' ? a : null;
  });
  const run = runOf('- second turn');
  assert.deepEqual(run.argv.slice(0, 3), ['exec', 'resume', '--json']);
  assert.equal(run.resume, true);
  assert.equal(run.thread, done.sessionId);
  assert.equal(run.argv[run.argv.indexOf('--') - 1], done.sessionId, 'thread id just before --');
  assert.equal(flagValues(run.argv, '-s').length, 0, 'resume takes no -s');
  const cs = flagValues(run.argv, '-c');
  assert.ok(cs.includes('sandbox_mode="workspace-write"'));
  assert.ok(cs.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(cs.includes('sandbox_workspace_write.exclude_slash_tmp=true'));
  assert.ok(cs.includes('model_reasoning_effort=xhigh'));
  assert.equal(run.argv.some((a) => a.startsWith('--dangerously')), false);
  assert.equal(run.argv[run.argv.length - 1], '- second turn');
  assert.equal((await agentById(id)).sessionId, done.sessionId);
});

test('codex failures: turn.failed, usage limit, stderr limit, crash, and a reconnecting error that is not the end', async () => {
  const fail = await startCodex('FAIL');
  const failed = await untilStatus(fail.body.id, 'error');
  assert.equal(failed.lastMessage, 'stream disconnected before completion');
  assert.ok(S.events.some((e) => e.kind === 'error' && e.agent.id === fail.body.id));

  const limit = await startCodex('LIMIT');
  const limited = await untilStatus(limit.body.id, 'error');
  assert.match(limited.lastMessage, /usage limit/i);
  assert.match(limited.lastMessage, /3 hours 20 minutes/);

  const errLimit = await startCodex('STDERR_LIMIT');
  const errLimited = await untilStatus(errLimit.body.id, 'error');
  assert.match(errLimited.lastMessage, /usage limit/i);

  const crash = await startCodex('CRASH');
  const crashed = await untilStatus(crash.body.id, 'error');
  assert.equal(crashed.lastMessage, 'codex boom');

  const re = await startCodex('RECONNECT');
  const ok = await untilStatus(re.body.id, 'done');
  assert.equal(ok.lastMessage, 'codex did: RECONNECT');
});

test('codex stop kills the run', async () => {
  const slow = await startCodex('SLOW');
  const id = slow.body.id;
  const running = await waitFor('slow run started', async () => {
    const a = await agentById(id);
    return a && a.sessionId && a.pid ? a : null;
  });
  process.kill(running.pid, 0); // alive
  const stopped = await api('POST', `/api/agents/${id}/stop`);
  assert.equal(stopped.status, 200, stopped.text);
  assert.equal(stopped.body.status, 'stopped');
  await waitFor('process gone', () => {
    try {
      process.kill(running.pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 5000);
  assert.equal((await agentById(id)).status, 'stopped');
});

test('codex validation: a headed start is allowed; empty and unknown models are 400; promote is refused', async () => {
  // Headed starts a tmux session (here the exec fake stands in for the TUI and exits at once): no 400 any more, and the env is
  // only the allowed names, with no real token.
  const headed = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: MODEL, task: 'headed x' });
  assert.equal(headed.status, 200, headed.text);
  assert.equal(headed.body.mode, 'headed');
  const launch = await waitFor('headed launch logged', () => codexRuns().find((r) => r.argv.includes('--dangerously-bypass-hook-trust')));
  assert.deepEqual(launch.envKeys.filter((k) => !(k in require('../server/programs').baseEnv()) && !(process.platform === 'win32' && k === 'LOGONSERVER')), ['ANVIL_AGENT_ID', 'ANVIL_TOKEN', 'ANVIL_URL', 'CODEX_HOME', 'HOME', 'LANG', 'PATH', 'TERM']);
  assert.equal(JSON.stringify(launch).includes(TOKEN), false);

  const empty = await startCodex('x', { model: 'codex/' });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /empty/);

  const unknown = await startCodex('x', { model: 'codex/not-a-model' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /unknown codex model/);

  const badEffort = await startCodex('x', { effort: 'extreme' });
  assert.equal(badEffort.status, 400);

  const sol = await startCodex('use sol', { model: 'codex/gpt-6.2-sol', effort: 'max' });
  assert.equal(sol.status, 200, sol.text);
  assert.equal(sol.body.effort, 'xhigh');
  await untilStatus(sol.body.id, 'done');
  assert.deepEqual(flagValues(runOf('use sol').argv, '-m'), ['gpt-6.2-sol']);
  const promote = await api('POST', `/api/agents/${sol.body.id}/promote`);
  assert.equal(promote.status, 400);

  // 6.3 is its own model: the CLI gets its own id, not the 6.2 one.
  const astra63 = await startCodex('use 6.3', { model: 'codex/gpt-6.3-astra' });
  assert.equal(astra63.status, 200, astra63.text);
  await untilStatus(astra63.body.id, 'done');
  assert.deepEqual(flagValues(runOf('use 6.3').argv, '-m'), ['gpt-6.3-astra']);
});
