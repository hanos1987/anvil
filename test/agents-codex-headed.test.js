'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for HEADED Codex agents (codex/<slug> models in tmux) in server/agents.js and server/agent-codex.js: the argv (hook trust
// bypass, workspace-write sandbox, one hook override per event, task last), the exact env (ANVIL_TOKEN is the agent's narrow hook
// token, never a real one), and the status the hooks drive (session id, working, approval attention, interrupt, finish, end).
// The fake codex TUI (test/fake/agent-codex-tui.js) runs the hook commands from its argv, so the backend sees real posts from
// bin/anvil-hook through the hook token. Never runs the real codex.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_TUI = path.join(__dirname, 'fake', 'agent-codex-tui.js');
const REPO = path.join(__dirname, '..');
const TOKEN = 'testtoken-real-not-for-codex';
const MODEL = 'codex/gpt-6.2-astra';
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt', 'SessionEnd'];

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
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
}

const agentById = async (id) => (await api('GET', '/api/agents')).body.find((a) => a.id === id) || null;
const untilStatus = (id, status) => waitFor(`agent ${id} ${status}`, async () => {
  const a = await agentById(id);
  return a && a.status === status ? a : null;
});
const sessionExists = (name) => S.handle.ctx.tmux.hasSession(name);
const keysFor = (id, ...keys) => S.handle.ctx.tmux.sendKeys(`anvil-${id}`, ...keys);

function launches() {
  try {
    return fs.readFileSync(path.join(S.codexHome, 'fake-tui-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
const launchOf = (id) => launches().find((l) => l.env.ANVIL_AGENT_ID === id);
const startHeaded = (task, extra = {}) => api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: MODEL, task, ...extra });
// The statuses an agent went through, in order, from the agent.update bus events.
const seen = (id) => S.updates.filter((u) => u.id === id).map((u) => u.status).filter((st, i, all) => st !== all[i - 1]);
const eventsOf = (id, kind) => S.events.filter((e) => e.agent.id === id && e.kind === kind);

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-codex-headed-'));
  S.runDir = `/run/anvil-codex-headed-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(S.runDir, { recursive: true, mode: 0o755 });
  S.sock = path.join(S.runDir, 'tmux.sock');
  S.home = path.join(S.root, 'home');
  S.codexHome = path.join(S.root, 'codex-home');
  S.alpha = path.join(S.root, 'projects', 'alpha');
  S.wrappitList = path.join(S.root, 'wrappit-projects.json');
  fs.mkdirSync(path.join(S.alpha, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(S.alpha, '.wrappit', 'PROJECT.md'), '# Alpha\n\nTest repo.\n');
  fs.writeFileSync(S.wrappitList, JSON.stringify([S.alpha]));
  fs.mkdirSync(S.home, { recursive: true });
  fs.writeFileSync(path.join(S.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));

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
      ANVIL_CODEX_BIN: FAKE_TUI,
      ANVIL_CODEX_HOME: S.codexHome,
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
  S.events = [];
  S.updates = [];
  S.handle.ctx.bus.on('agent.event', (e) => S.events.push(e));
  S.handle.ctx.bus.on('agent.update', (a) => S.updates.push({ id: a.id, status: a.status, attention: a.attention, pmNotified: a.pmNotified }));
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true });
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true, maxRetries: 6 });
});

test('headed codex: argv, env and hook token; hooks drive session id, working, finished with the last message', async (t) => {
  const start = await startHeaded('PLAIN first', { effort: 'low', name: 'cx-plain' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  t.after(() => api('POST', `/api/agents/${id}/stop`));
  assert.equal(start.body.mode, 'headed');
  assert.equal(start.body.model, MODEL);
  assert.equal(start.body.effort, 'low');
  assert.ok(await sessionExists(`anvil-${id}`));

  const done = await waitFor('finished', async () => {
    const a = await agentById(id);
    return a && a.status === 'waiting' && a.lastMessage ? a : null;
  });
  assert.equal(done.lastMessage, 'codex tui did: PLAIN first');
  assert.match(done.sessionId, /^codex-sess-\d+$/, 'SessionStart saved the session id');
  assert.deepEqual(seen(id).filter((s) => s !== 'starting'), ['working', 'waiting']);
  const fin = eventsOf(id, 'finished');
  assert.equal(fin.length, 1);
  assert.equal(fin[0].text, 'codex tui did: PLAIN first');

  const run = launchOf(id);
  assert.ok(run, 'the fake logged its launch');
  assert.equal(run.cwd, fs.realpathSync(S.alpha), "cwd is the agent's project folder");
  // argv: trust bypass, the workspace-write sandbox with approvals on request, the model and effort, the network/tmp locks.
  const a = run.argv;
  assert.equal(a[0], '--dangerously-bypass-hook-trust');
  const pairs = (flag) => a.flatMap((x, i) => (x === flag ? [a[i + 1]] : []));
  assert.deepEqual(pairs('-s'), ['workspace-write']);
  assert.deepEqual(pairs('-a'), ['on-request']);
  assert.deepEqual(pairs('-m'), ['gpt-6.2-astra']);
  const cs = pairs('-c');
  for (const want of ['model_reasoning_effort=low', 'sandbox_workspace_write.network_access=false',
    'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true']) {
    assert.ok(cs.includes(want), `-c ${want}`);
  }
  // One hook override per event, in the exact TOML shape, each calling bin/anvil-hook <Event>.
  for (const ev of EVENTS) {
    if (process.platform === 'win32') {
      assert.equal(run.hooks[ev], `node "${require('../server/programs').shellPath(path.join(REPO, 'bin', 'anvil-hook'))}" ${ev}`);
    } else assert.ok(cs.includes(`hooks.${ev}=[{hooks=[{type="command",command="${path.join(REPO, 'bin', 'anvil-hook')} ${ev}"}]}]`), `hook override for ${ev}`);
  }
  assert.equal(cs.filter((c) => c.startsWith('hooks.')).length, EVENTS.length);
  // The agent's own folder is trusted for this session only, so Codex does not ask (and save) a trust question in a git folder.
  assert.ok(cs.includes(`projects={${JSON.stringify(S.alpha)}={trust_level="trusted"}}`), 'inline trust override for the project folder');
  assert.equal(a[a.length - 1], 'PLAIN first', 'the task is the last argument');
  assert.equal(a.includes('--'), false, 'no -- when the task does not start with a dash');
  // env: exactly the allowed set, and ANVIL_TOKEN is the narrow hook token.
  assert.deepEqual(Object.keys(run.env).sort().filter((k) => !(k in require('../server/programs').baseEnv()) && !(process.platform === 'win32' && k === 'LOGONSERVER')), ['ANVIL_AGENT_ID', 'ANVIL_TOKEN', 'ANVIL_URL', 'CODEX_HOME', 'HOME', 'LANG', 'PATH', 'TERM']);
  assert.equal(run.env.ANVIL_AGENT_ID, id);
  assert.equal(run.env.ANVIL_URL, `http://127.0.0.1:${S.port}`);
  assert.equal(run.env.CODEX_HOME, S.codexHome);
  assert.equal(run.env.ANVIL_TOKEN, S.handle.ctx.agents.hookToken(id));
  assert.notEqual(run.env.ANVIL_TOKEN, TOKEN);
  assert.equal(run.env.ANVIL_TOKEN, crypto.createHmac('sha256', TOKEN).update(`anvil-hook:${id}`).digest('hex'));
  // The real token is nowhere in what the fake saw (argv, env, hook commands) or in the tmux pane command.
  assert.equal(JSON.stringify(run).includes(TOKEN), false);
  const panes = spawnSync('tmux', ['-S', S.sock, 'list-panes', '-a', '-F', '#{pane_start_command}'], { encoding: 'utf8' }).stdout;
  if (process.platform !== 'win32') assert.equal(panes.includes(TOKEN), false);
  // Nothing was written into the shared Codex home but the fake's own log and rollout files.
  assert.equal(fs.existsSync(path.join(S.codexHome, 'config.toml')), false);

  // The hook token is the hook's whole right: it cannot read the agents.
  const res = await fetch(`http://127.0.0.1:${S.port}/api/agents`, { headers: { Authorization: `Bearer ${run.env.ANVIL_TOKEN}` } });
  assert.equal(res.status, 401);
});

test('headed codex: a task that starts with a dash goes after --, and no task leaves the agent waiting', async () => {
  const dash = await startHeaded('-v please');
  assert.equal(dash.status, 200, dash.text);
  await waitFor('dash launch', () => launchOf(dash.body.id));
  const argv = launchOf(dash.body.id).argv;
  assert.deepEqual(argv.slice(-2), ['--', '-v please']);
  await untilStatus(dash.body.id, 'waiting');

  const idle = await startHeaded('');
  assert.equal(idle.status, 200, idle.text);
  const a = await untilStatus(idle.body.id, 'waiting');
  assert.equal(a.lastMessage, '');
  const idleRun = await waitFor('idle launch', () => launchOf(idle.body.id));
  assert.equal(idleRun.argv.at(-1).startsWith('hooks.'), true, 'no positional prompt without a task');
  await api('POST', `/api/agents/${dash.body.id}/stop`);
  await api('POST', `/api/agents/${idle.body.id}/stop`);
});

test('headed codex: PermissionRequest -> attention with the command and an attention event; PostToolUse clears it', async () => {
  const start = await startHeaded('APPROVE it');
  const id = start.body.id;
  const att = await untilStatus(id, 'attention');
  assert.equal(att.attention, 'Codex wants to run: curl -sI https://example.com');
  const events = eventsOf(id, 'attention');
  assert.equal(events.length, 1);
  assert.equal(events[0].text, 'Codex wants to run: curl -sI https://example.com');

  // Answering is a key press in the terminal: y runs the command once (p would also stop asking, Escape denies).
  await keysFor(id, 'y');
  const back = await waitFor('working again', async () => {
    const a = await agentById(id);
    return a && a.status === 'working' && a.attention === '' ? a : null;
  });
  assert.equal(back.attention, '');
  const done = await untilStatus(id, 'waiting');
  assert.equal(done.lastMessage, 'codex tui did: APPROVE it');
  assert.deepEqual(seen(id).filter((s) => s !== 'starting'), ['working', 'attention', 'working', 'waiting']);
  assert.equal(eventsOf(id, 'finished').length, 1);
  await api('POST', `/api/agents/${id}/stop`);
});

test('headed codex: repeated permission requests reach the PM until automatic events are disabled', async (t) => {
  const { agents, pm, settings } = S.handle.ctx;
  const { id } = (await startHeaded('APPROVE it')).body;
  t.after(() => api('POST', `/api/agents/${id}/stop`));
  t.after(() => settings.update({ pm: { autoEvents: true } }));
  const first = await untilStatus(id, 'attention');
  const repeat = () => agents.handleHook('PermissionRequest', { anvilAgentId: id, tool_input: { command: 'npm run build' } });
  repeat();
  settings.update({ pm: { autoEvents: false } });
  repeat();
  const prompts = S.updates.filter((u) => u.id === id && u.status === 'attention');
  assert.deepEqual(prompts.map((u) => u.pmNotified), [true, true, false]);
  const events = pm.transcript().filter((e) => e.role === 'event' && e.text.includes(id));
  assert.deepEqual(events.map((e) => e.text.split('\n')[1]), [first.attention, 'Codex wants to run: npm run build']);
  const pending = await agentById(id);
  assert.equal(pending.status, 'attention', 'nothing answered the prompt');
  assert.equal(pending.pmNotified, undefined, 'delivery belongs to the update, not the saved agent');
});

test('headed codex: the attention text is hard-clipped', async () => {
  const start = await startHeaded('APPROVE LONG');
  const att = await untilStatus(start.body.id, 'attention');
  assert.equal(att.attention.length, 300);
  assert.ok(att.attention.startsWith('Codex wants to run: echo xxx'));
  await keysFor(start.body.id, 'p');
  await untilStatus(start.body.id, 'waiting');
  await api('POST', `/api/agents/${start.body.id}/stop`);
});

test('headed codex: Interrupt (Escape at the approval prompt) -> waiting, attention cleared, no finished event', async () => {
  const start = await startHeaded('APPROVE then deny');
  const id = start.body.id;
  await untilStatus(id, 'attention');
  await keysFor(id, 'Escape');
  const a = await untilStatus(id, 'waiting');
  assert.equal(a.attention, '');
  assert.equal(a.lastMessage, '');
  assert.equal(eventsOf(id, 'finished').length, 0, 'an interrupt is not a finish');
  assert.deepEqual(seen(id).filter((s) => s !== 'starting'), ['working', 'attention', 'waiting']);
  await api('POST', `/api/agents/${id}/stop`);
});

test('headed codex: a Stop with a null last message reads the rollout, or keeps the message it had', async () => {
  const start = await startHeaded('NULLSTOP now');
  const id = start.body.id;
  const a = await waitFor('rollout text', async () => {
    const x = await agentById(id);
    return x && x.status === 'waiting' && x.lastMessage ? x : null;
  });
  assert.equal(a.lastMessage, 'from the rollout: NULLSTOP now');

  // No transcript at all: the earlier message stays, and the agent still goes back to waiting with a finished event.
  const kept = await startHeaded('PLAIN keep');
  const kid = kept.body.id;
  await waitFor('first message', async () => (await agentById(kid)).lastMessage);
  const sent = await api('POST', `/api/agents/${kid}/send`, { text: 'NULLKEEP follow-up' });
  assert.equal(sent.status, 200, sent.text);
  await waitFor('second finish', () => eventsOf(kid, 'finished').length === 2);
  const b = await agentById(kid);
  assert.equal(b.status, 'waiting');
  assert.equal(b.lastMessage, 'codex tui did: PLAIN keep');
  await api('POST', `/api/agents/${id}/stop`);
  await api('POST', `/api/agents/${kid}/stop`);
});

test('headed codex: send waits before Enter, a follow-up is a new turn, and /quit (SessionEnd) -> done', async () => {
  const start = await startHeaded('PLAIN hello');
  const id = start.body.id;
  await untilStatus(id, 'waiting');
  const t0 = Date.now();
  const sent = await api('POST', `/api/agents/${id}/send`, { text: 'second prompt' });
  assert.equal(sent.status, 200, sent.text);
  assert.ok(Date.now() - t0 >= 900, 'about a second passes before Enter for a Codex session');
  const a = await waitFor('reply', async () => {
    const x = await agentById(id);
    return x && x.status === 'waiting' && x.lastMessage === 'codex tui reply: second prompt' ? x : null;
  });
  assert.equal(a.lastMessage, 'codex tui reply: second prompt');
  assert.equal(eventsOf(id, 'finished').length, 2);

  await api('POST', `/api/agents/${id}/send`, { text: '/quit' });
  const ended = await untilStatus(id, 'done');
  assert.equal(ended.attention, '');
  assert.equal(eventsOf(id, 'exited').length >= 1, true);
  await waitFor('tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

test('headed codex: effort cannot change while running, promote is refused, stop kills the session', async () => {
  const start = await startHeaded('PLAIN settings');
  const id = start.body.id;
  await untilStatus(id, 'waiting');
  const effort = await api('POST', `/api/agents/${id}/effort`, { effort: 'low' });
  assert.equal(effort.status, 400);
  assert.match(effort.body.error, /Codex/);
  const promote = await api('POST', `/api/agents/${id}/promote`);
  assert.equal(promote.status, 400);
  const stop = await api('POST', `/api/agents/${id}/stop`);
  assert.equal(stop.status, 200, stop.text);
  await waitFor('tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
  assert.equal((await agentById(id)).status, 'stopped');
});
