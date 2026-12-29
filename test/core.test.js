'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Core backend tests: auth, state, projects, agents (headed and headless), hooks, terminal and control websockets.
// Runs the real server in-process with an isolated data folder, tmux socket, port and fake claude.
const { test, before, after } = require('node:test');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync, spawnSync } = require('child_process');
const WebSocket = require('ws');
const { promptBoxText } = require('../server/tmux.js');

const REPO = path.resolve(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'testtoken';

const S = {}; // state shared by the tests, in order

// A free TCP port on 127.0.0.1.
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

// Environment for one isolated server: only ANVIL_* from the test, nothing from the developer's shell.
function makeEnv(dirs, port, sock) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  }
  return {
    ...env,
    PATH: `${dirs.bin}${path.delimiter}${process.env.PATH}`,
    ANVIL_HOME: dirs.home,
    ANVIL_PORT: String(port),
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: sock,
    ANVIL_CLAUDE_BIN: FAKE,
    ANVIL_WRAPPIT_PROJECTS: dirs.wrappitList,
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_MODELS: path.join(dirs.root, 'no-models'),
    ANVIL_CLAUDE_PROJECTS: dirs.claudeProjects,
  };
}

const base = () => `http://127.0.0.1:${S.port}`;

// JSON request to the test server. Returns { status, body, text }.
async function api(method, p, body, token = TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base()}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

// Polls fn until it returns a truthy value (or a promise of one). Throws after the timeout.
async function waitFor(label, fn, ms = 12000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
}

// Whether a tmux session exists on the test socket.
const sessionExists = (name) => S.ctx.tmux.hasSession(name);


// Current agent object by id, from the list.
async function agentById(id) {
  const r = await api('GET', '/api/agents');
  return r.body.find((a) => a.id === id) || null;
}

// Opens a websocket with the test token and collects its messages.
function openWs(p, token = TOKEN) {
  const sep = p.includes('?') ? '&' : '?';
  const ws = new WebSocket(`ws://127.0.0.1:${S.port}${p}${token ? `${sep}token=${token}` : ''}`);
  const messages = [];
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: String(reason) })));
  ws.on('message', (data, isBinary) => messages.push(isBinary ? data : data.toString()));
  ws.on('error', () => {});
  const opened = new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, messages, closed, opened };
}

// Start a server from a dirs/port/sock set. Returns the start() handle.
async function startServer(dirs, sock) {
  const port = await freePort();
  const { start } = require('../server/index.js');
  const env = makeEnv(dirs, port, sock);
  const handle = await start({ env, log: () => {} });
  return { handle, port, env };
}

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  const runDir = `/run/anvil-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
  fs.chmodSync(runDir, 0o755);
  S.runDir = runDir;
  S.sock = path.join(runDir, 'tmux.sock');
  S.dirs = {
    root: S.root,
    home: path.join(S.root, 'home'),
    bin: path.join(S.root, 'bin'),
    projects: path.join(S.root, 'projects'),
    wrappitList: path.join(S.root, 'wrappit-projects.json'),
    claudeProjects: path.join(S.root, 'claude-projects'),
  };
  fs.mkdirSync(S.dirs.claudeProjects, { recursive: true });
  fs.mkdirSync(S.dirs.bin, { recursive: true });
  fs.mkdirSync(S.dirs.projects, { recursive: true });
  // The PM runs on claude here (the default is an agy model, which would run the real agy).
  fs.mkdirSync(S.dirs.home, { recursive: true });
  fs.writeFileSync(path.join(S.dirs.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));

  // Stub wrappit (node, see test/fake/wrappit-stub.js): create, to-dos and status without the network.
  require('./fake/program').link(S.dirs.bin, 'wrappit', path.join(__dirname, 'fake', 'wrappit-stub.js'));

  // Two projects: alpha is on Wrappit's list, beta is not (added through the API later).
  const alpha = path.join(S.dirs.projects, 'alpha');
  fs.mkdirSync(path.join(alpha, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(alpha, '.wrappit', 'PROJECT.md'), [
    '# Alpha',
    '',
    '<!-- a comment',
    'over two lines -->',
    '<!-- one line comment -->',
    '',
    'Alpha is the first project.',
    '',
  ].join('\n'));
  fs.mkdirSync(path.join(S.dirs.projects, 'beta'), { recursive: true });
  fs.writeFileSync(S.dirs.wrappitList, JSON.stringify([alpha]));
  S.alpha = alpha;
  S.beta = path.join(S.dirs.projects, 'beta');

  const { handle, port } = await startServer(S.dirs, S.sock);
  S.handle = handle;
  S.ctx = handle.ctx;
  S.port = port;
  S.events = [];
  S.removed = [];
  handle.ctx.bus.on('agent.event', (e) => S.events.push(e));
  handle.ctx.bus.on('agent.removed', (e) => S.removed.push(e));
});

after(async () => {
  for (const h of S.extraHandles || []) await h.close();
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true, maxRetries: 8 });
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true, maxRetries: 8 });
});

test('auth: /api and websockets need the token; health is open', async () => {
  assert.equal((await api('GET', '/api/state', undefined, '')).status, 401);
  assert.equal((await api('GET', '/api/state', undefined, 'wrong')).status, 401);
  assert.equal((await api('POST', '/api/projects', { name: 'x' }, '')).status, 401);
  const health = await api('GET', '/api/health', undefined, '');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(typeof health.body.version, 'string');
  assert.match(health.body.build, /^[0-9a-f]{12}$/, 'the build id the page checks for an update');
  const bad = openWs('/ws', 'nope');
  await assert.rejects(bad.opened);
  assert.equal((await api('GET', '/api/nope', undefined, '')).status, 401);
  assert.equal((await api('GET', '/api/nope')).status, 404);
});

test('/api/state has the snapshot shape', async () => {
  const r = await api('GET', '/api/state');
  assert.equal(r.status, 200);
  for (const key of ['projects', 'agents', 'pm', 'transcript', 'settings', 'voice']) {
    assert.ok(key in r.body, `missing ${key}`);
  }
  assert.equal(r.body.voice.error, 'off');
  assert.equal(r.body.settings.agents.defaultMode, 'headed');
  assert.deepEqual(r.body.agents, []);
});

test('settings: deep merge and save', async () => {
  const r = await api('PUT', '/api/settings', { ui: { fontSize: 17 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ui.fontSize, 17);
  assert.equal(r.body.ui.theme, 'system');
  const bad = await api('PUT', '/api/settings', { agents: { defaultMode: 'sideways' } });
  assert.equal(bad.status, 400);
  const dark = await api('PUT', '/api/settings', { ui: { theme: 'dark' } });
  assert.equal(dark.body.ui.theme, 'dark');
  const sys = await api('PUT', '/api/settings', { ui: { theme: 'system' } });
  assert.equal(sys.body.ui.theme, 'system');
  const nope = await api('PUT', '/api/settings', { ui: { theme: 'sepia' } });
  assert.equal(nope.status, 400);
  assert.equal(nope.body.error, 'ui.theme must be light, dark or system');
  await api('PUT', '/api/settings', { ui: { theme: 'system' } });
});

test('settings: ui.usageProviders must be a list of provider ids', async () => {
  const notList = await api('PUT', '/api/settings', { ui: { usageProviders: 'claude' } });
  assert.equal(notList.status, 400);
  assert.equal(notList.body.error, 'ui.usageProviders must be a list of provider ids');
  const notStrings = await api('PUT', '/api/settings', { ui: { usageProviders: ['claude', 3] } });
  assert.equal(notStrings.status, 400);
  // A list is kept in the order given, and an id the page does not know is kept too (the page ignores it).
  const ok = await api('PUT', '/api/settings', { ui: { usageProviders: ['local', 'claude', 'someday'] } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.ui.usageProviders, ['local', 'claude', 'someday']);
  await api('PUT', '/api/settings', { ui: { usageProviders: ['claude', 'openrouter', 'runpod', 'local'] } });
});

test('settings: pm.driving must be true or false', async () => {
  const bad = await api('PUT', '/api/settings', { pm: { driving: 'yes' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'pm.driving must be true or false');
  const on = await api('PUT', '/api/settings', { pm: { driving: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.pm.driving, true);
  const off = await api('PUT', '/api/settings', { pm: { driving: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.pm.driving, false);
});

test('settings: pm.routineEvents is digest by default; only digest or immediate is accepted', async () => {
  const start = await api('GET', '/api/settings');
  assert.equal(start.body.pm.routineEvents, 'digest');
  for (const bad of ['off', 'all', 7]) {
    const r = await api('PUT', '/api/settings', { pm: { routineEvents: bad } });
    assert.equal(r.status, 400, `refused ${JSON.stringify(bad)}`);
    assert.equal(r.body.error, 'pm.routineEvents must be digest or immediate');
  }
  const imm = await api('PUT', '/api/settings', { pm: { routineEvents: 'immediate' } });
  assert.equal(imm.status, 200);
  assert.equal(imm.body.pm.routineEvents, 'immediate');
  const back = await api('PUT', '/api/settings', { pm: { routineEvents: 'digest' } });
  assert.equal(back.body.pm.routineEvents, 'digest');
});

test('settings: pm.digestMinutes must be a number from 0 to 120', async () => {
  for (const bad of [-1, 121, 'ten']) {
    const r = await api('PUT', '/api/settings', { pm: { digestMinutes: bad } });
    assert.equal(r.status, 400, `refused ${JSON.stringify(bad)}`);
    assert.equal(r.body.error, 'pm.digestMinutes must be a number from 0 to 120');
  }
  const five = await api('PUT', '/api/settings', { pm: { digestMinutes: 5 } });
  assert.equal(five.status, 200);
  assert.equal(five.body.pm.digestMinutes, 5);
  const back = await api('PUT', '/api/settings', { pm: { digestMinutes: 10 } });
  assert.equal(back.status, 200);
  assert.equal(back.body.pm.digestMinutes, 10);
});

test('projects: list, summary (skips comments), resolve, brief, add', async () => {
  const list = await api('GET', '/api/projects');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.map((p) => p.name), ['alpha']);
  const alpha = list.body[0];
  assert.equal(alpha.path, S.alpha);
  assert.equal(alpha.wrappit, true);
  assert.equal(alpha.summary, 'Alpha is the first project.');
  assert.equal(alpha.agents, 0);

  const added = await api('POST', '/api/projects/add', { path: S.beta });
  assert.equal(added.status, 200);
  assert.equal(added.body.name, 'beta');
  assert.equal(added.body.wrappit, false);
  assert.equal(added.body.summary, '');

  const names = (await api('GET', '/api/projects')).body.map((p) => p.name);
  assert.deepEqual(names, ['alpha', 'beta']);

  const brief = await api('GET', '/api/projects/brief?project=ALPHA');
  assert.equal(brief.status, 200);
  assert.equal(brief.body.project.name, 'alpha');
  assert.match(brief.body.brief, /# Alpha/);
  assert.equal(typeof brief.body.recentCommits, 'string');

  assert.equal((await api('GET', '/api/projects/brief?project=nope')).status, 400);
  assert.equal((await api('POST', '/api/projects/add', { path: '/no/such/folder/xyz' })).status, 400);
  assert.equal((await api('POST', '/api/projects/add', { path: 'relative' })).status, 400);
});

test('projects: create uses a stub wrappit in a temp projects root', async () => {
  const root = path.join(S.root, 'made');
  fs.mkdirSync(root, { recursive: true });
  const set = await api('PUT', '/api/settings', { agents: { projectsRoot: root } });
  assert.equal(set.status, 200);

  const bad = await api('POST', '/api/projects', { name: 'Bad Name!' });
  assert.equal(bad.status, 400);

  const made = await api('POST', '/api/projects', { name: 'gamma', description: 'Gamma does things.' });
  assert.equal(made.status, 200, made.text);
  assert.equal(made.body.name, 'gamma');
  assert.equal(made.body.path, path.join(root, 'gamma'));
  assert.equal(made.body.wrappit, false);
  const md = fs.readFileSync(path.join(root, 'gamma', '.wrappit', 'PROJECT.md'), 'utf8');
  assert.match(md, /^# gamma\n\nGamma does things\.\n/);
  assert.equal(made.body.summary, 'Gamma does things.');

  const again = await api('POST', '/api/projects', { name: 'gamma' });
  assert.equal(again.status, 400);
});

test('headed agent: start, hooks set session and status, ASK, send, stop, remove', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', task: 'hello there', name: 'alpha-one' });
  assert.equal(start.status, 200, start.text);
  const agent = start.body;
  S.headed1 = agent.id;
  assert.equal(agent.mode, 'headed');
  assert.equal(agent.name, 'alpha-one');
  assert.match(agent.id, /^a-[0-9a-f]{6}$/);
  assert.equal(agent.tmuxSession, `anvil-${agent.id}`);
  assert.ok(await sessionExists(agent.tmuxSession), 'tmux session should exist');

  // SessionStart hook sets the session id; Stop hook sets waiting and the reply.
  const withSession = await waitFor('session id', async () => (await agentById(agent.id))?.sessionId);
  assert.ok(withSession);
  const replied = await waitFor('reply to task', async () => {
    const a = await agentById(agent.id);
    return a && a.status === 'waiting' && a.lastMessage === 'fake reply: hello there' ? a : null;
  });
  assert.equal(replied.attention, '');
  assert.ok(S.events.some((e) => e.kind === 'finished' && e.agent.id === agent.id && e.text === 'fake reply: hello there'));

  // ASK: permission prompt -> attention and an attention event.
  const ask = await api('POST', `/api/agents/${agent.id}/send`, { text: 'ASK' });
  assert.equal(ask.status, 200, ask.text);
  const attention = await waitFor('attention', async () => {
    const a = await agentById(agent.id);
    return a && a.status === 'attention' ? a : null;
  });
  assert.equal(attention.attention, 'Claude needs your permission to use Bash');
  assert.ok(S.events.some((e) => e.kind === 'attention' && e.agent.id === agent.id));

  // send() goes through bracketed paste and reaches the fake claude.
  const sent = await api('POST', `/api/agents/${agent.id}/send`, { text: 'ping pong' });
  assert.equal(sent.status, 200);
  await waitFor('reply to ping', async () => {
    const a = await agentById(agent.id);
    return a && a.status === 'waiting' && a.lastMessage === 'fake reply: ping pong';
  });
  const read = await api('GET', `/api/agents/${agent.id}/read`);
  assert.equal(read.status, 200);
  assert.equal(read.body.agent.id, agent.id);
  assert.match(read.body.screen, /fake reply: ping pong/);

  // Stop: the session goes away and the agent is stopped.
  const stopped = await api('POST', `/api/agents/${agent.id}/stop`);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.body.status, 'stopped');
  await waitFor('tmux gone', async () => !(await sessionExists(agent.tmuxSession)), 5000);

  // Remove: gone from the list, and agent.removed is sent.
  const removed = await api('DELETE', `/api/agents/${agent.id}`);
  assert.deepEqual(removed.body, { ok: true });
  assert.equal(await agentById(agent.id), null);
  assert.ok(S.removed.some((e) => e.id === agent.id));
});

test('start validation: bad mode, headless without task, unknown project', async () => {
  assert.equal((await api('POST', '/api/agents', { project: 'alpha', mode: 'sideways', task: 'x' })).status, 400);
  assert.equal((await api('POST', '/api/agents', { project: 'alpha', mode: 'headless' })).status, 400);
  assert.equal((await api('POST', '/api/agents', { project: 'nope', task: 'x' })).status, 400);
  assert.equal((await api('GET', '/api/agents/a-000000/read')).status, 400);
});

test('headless: finish, FAIL, follow-up with --resume, busy check, promote', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'write tests' });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.body.status, 'working');
  const id = start.body.id;
  S.headless = id;
  const done = await waitFor('headless done', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' ? a : null;
  });
  assert.equal(done.costUsd, 0.01);
  assert.equal(done.lastMessage, 'Did: write tests');
  assert.ok(done.sessionId, 'session id from the stream init line');
  assert.ok(S.events.some((e) => e.kind === 'finished' && e.agent.id === id && e.text === 'Did: write tests'));
  assert.ok(fs.existsSync(path.join(S.dirs.home, 'agents', id, 'stream.jsonl')));

  // FAIL: exit 2, no result line -> error with the stderr text.
  const failed = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'FAIL' });
  const failedId = failed.body.id;
  const errored = await waitFor('headless error', async () => {
    const a = await agentById(failedId);
    return a && a.status === 'error' ? a : null;
  });
  assert.equal(errored.lastMessage, 'boom');
  assert.ok(S.events.some((e) => e.kind === 'error' && e.agent.id === failedId && e.text.includes('boom')));

  // Follow-up: a new run with --resume on the same session.
  const follow = await api('POST', `/api/agents/${id}/send`, { text: 'more please' });
  assert.equal(follow.status, 200, follow.text);
  assert.equal(follow.body.status, 'working');
  const busy = await api('POST', `/api/agents/${id}/send`, { text: 'again' });
  assert.equal(busy.status, 400);
  assert.match(busy.body.error, /busy/);
  const again = await waitFor('follow-up done', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' && a.lastMessage === 'Did: more please' ? a : null;
  });
  const lines = fs.readFileSync(path.join(S.dirs.home, 'agents', id, 'stream.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const inits = lines.filter((l) => l.type === 'system' && l.subtype === 'init');
  assert.equal(inits.length, 2);
  assert.ok(inits.every((l) => l.session_id === done.sessionId), 'follow-up resumed the same session');
  assert.equal(again.sessionId, done.sessionId);

  // Promote: the headless agent gets a tmux session that resumes the same session.
  const promoted = await api('POST', `/api/agents/${id}/promote`);
  assert.equal(promoted.status, 200, promoted.text);
  assert.equal(promoted.body.mode, 'headed');
  assert.ok(await sessionExists(`anvil-${id}`));
  const resumed = await waitFor('promoted session hook', async () => {
    const a = await agentById(id);
    return a && a.status === 'waiting' && a.sessionId === done.sessionId ? a : null;
  });
  assert.equal(resumed.mode, 'headed');
  assert.equal((await api('POST', `/api/agents/${id}/promote`)).status, 400);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('promoted tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

// A project folder with a .fake-trust marker: the fake claude shows its trust question there first.
function trustyProject(name, variant) {
  const dir = path.join(S.dirs.projects, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.fake-trust'), `${variant}\n`);
  return dir;
}

test('trust: the watcher answers the trust question, then the session starts', async (t) => {
  const dir = trustyProject('trusty', 'standard');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const start = await api('POST', '/api/agents', { project: 'trusty', mode: 'headed', name: 'trusty-1' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  t.after(async () => {
    await api('POST', `/api/agents/${id}/stop`);
    await waitFor('trusty terminal gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
  });
  const ready = await waitFor('session start after trust', async () => {
    const a = await agentById(id);
    return a && a.sessionId && a.status === 'waiting' ? a : null;
  }, 15000);
  assert.equal(ready.attention, '');
  // SessionStart arrives over HTTP before the terminal necessarily paints the next frame.
  await waitFor('ready screen after trust', async () => {
    const read = await api('GET', `/api/agents/${id}/read`);
    return /fake-claude ready/.test(read.body.screen);
  });
  assert.ok(await sessionExists(`anvil-${id}`));
});

test('trust: a question that does not match is left for the owner, Enter is never pressed', async () => {
  const dir = trustyProject('wary', 'reworded');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const start = await api('POST', '/api/agents', { project: 'wary', mode: 'headed', name: 'wary-1' });
  const id = start.body.id;
  const asked = await waitFor('attention for the trust question', async () => {
    const a = await agentById(id);
    return a && a.status === 'attention' ? a : null;
  }, 15000);
  assert.equal(asked.attention, "Claude is asking whether to trust this folder. Answer it in the agent's tab.");
  assert.ok(S.events.some((e) => e.kind === 'attention' && e.agent.id === id && e.text === asked.attention));
  // Nothing was confirmed: no session start, and the trust screen (not the "No, exit" exit) is still up.
  await new Promise((r) => setTimeout(r, 1000));
  const still = await agentById(id);
  assert.equal(still.sessionId, null);
  assert.equal(still.status, 'attention');
  assert.ok(await sessionExists(`anvil-${id}`), 'the session is still alive');
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.match(read.body.screen, /Yes, trust this directory/);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('wary tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

test('trust: promote of a headless agent is answered too', async () => {
  const headless = await api('POST', '/api/agents', { project: 'trusty', mode: 'headless', task: 'warm up' });
  const id = headless.body.id;
  const done = await waitFor('headless done in trusty', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' ? a : null;
  });
  const promoted = await api('POST', `/api/agents/${id}/promote`);
  assert.equal(promoted.status, 200, promoted.text);
  const ready = await waitFor('promoted session started after trust', async () => {
    const a = await agentById(id);
    return a && a.status === 'waiting' && a.sessionId === done.sessionId ? a : null;
  }, 15000);
  assert.equal(ready.attention, '');
  // The status was already waiting from the headless run, so wait for the ready screen itself.
  const screen = await waitFor('promoted terminal shows the ready screen', async () => {
    const r = await api('GET', `/api/agents/${id}/read`);
    return /fake-claude ready/.test(r.body.screen) ? r.body.screen : null;
  }, 15000);
  assert.equal((await agentById(id)).status, 'waiting');
  assert.ok(!/trust this/.test(screen), screen);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('promoted trusty tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

// A project folder with a .fake-box marker: the fake claude shows a prompt box there (see promptBox in agent-mode.js).
function boxyProject(name, variant) {
  const dir = path.join(S.dirs.projects, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.fake-box'), `${variant}\n`);
  return dir;
}

// Long enough, with newlines, that the fake shows it as a paste placeholder.
const LONG_MESSAGE = [
  'Please split the parser into two modules.',
  ...Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: move the ${['tokenizer', 'grammar', 'errors'][i % 3]} helpers and keep the tests green.`),
].join('\n');

// Starts a headed agent in a boxy project and waits until its prompt box is on screen.
async function boxyAgent(project, name) {
  assert.equal((await api('POST', '/api/projects/add', { path: path.join(S.dirs.projects, project) })).status, 200);
  const start = await api('POST', '/api/agents', { project, mode: 'headed', name });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  await waitFor('prompt box on screen', async () => {
    const r = await api('GET', `/api/agents/${id}/read`);
    return /❯/.test(r.body.screen);
  }, 15000);
  return id;
}

test('send: a long paste is sent even when the first Enter is swallowed (Enter is pressed again)', async () => {
  boxyProject('boxy-swallow', 'swallow');
  const id = await boxyAgent('boxy-swallow', 'boxy-swallow-1');
  const sent = await api('POST', `/api/agents/${id}/send`, { text: LONG_MESSAGE });
  assert.equal(sent.status, 200, sent.text);
  const replied = await waitFor('long message answered', async () => {
    const a = await agentById(id);
    return a && a.status === 'waiting' && a.lastMessage === `fake reply: ${LONG_MESSAGE}` ? a : null;
  });
  assert.equal(replied.attention, '');
  assert.ok(S.events.some((e) => e.kind === 'finished' && e.agent.id === id && e.text === `fake reply: ${LONG_MESSAGE}`));
  // The fake really did ignore one Enter, so the second press is what sent it.
  const log = fs.readFileSync(path.join(S.dirs.projects, 'boxy-swallow', '.fake-box-log'), 'utf8');
  assert.equal(log, 'ignored Enter (swallow)\n');
  // The box is empty again.
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.equal(promptBoxText(read.body.screen), '');
  assert.match(read.body.screen, /fake reply: Please split the parser/);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('boxy swallow tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

test('send: text stuck in the prompt box after 3 Enters is an error, and the agent goes to attention', async () => {
  boxyProject('boxy-stuck', 'stuck');
  const id = await boxyAgent('boxy-stuck', 'boxy-stuck-1');
  const sent = await api('POST', `/api/agents/${id}/send`, { text: LONG_MESSAGE });
  assert.equal(sent.status, 500, sent.text);
  assert.equal(sent.body.error, 'could not send: message left unsent in the prompt box after 3 tries');
  const attention = await waitFor('attention for the unsent message', async () => {
    const a = await agentById(id);
    return a && a.status === 'attention' ? a : null;
  });
  assert.equal(attention.attention, "Message not sent: it is still in the agent's prompt box. Press Enter in the agent's tab.");
  assert.ok(S.events.some((e) => e.kind === 'attention' && e.agent.id === id && e.text === attention.attention));
  // Three Enters were pressed, all ignored, and the message is still in the box.
  const log = fs.readFileSync(path.join(S.dirs.projects, 'boxy-stuck', '.fake-box-log'), 'utf8');
  assert.equal(log, 'ignored Enter (stuck)\n'.repeat(3));
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.match(read.body.screen, /\[Pasted text #\d+ \+13 lines\]/);
  assert.match(promptBoxText(read.body.screen), /^\[Pasted text #\d+ \+13 lines\]$/);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('boxy stuck tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

// A new folder under the test projects root, with a .wrappit folder so the stub wrappit accepts it.
function newProject(name, { wrappit = true } = {}) {
  const dir = path.join(S.dirs.projects, name);
  fs.mkdirSync(path.join(dir, '.wrappit'), { recursive: true });
  if (!wrappit) fs.rmSync(path.join(dir, '.wrappit'), { recursive: true, force: true, maxRetries: 8 });
  return dir;
}

// Commit in a test git repo, with a fixed date so idle time can be tested.
function gitCommit(dir, date, message) {
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  execFileSync('git', ['-C', dir, 'add', '-A'], { env });
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', message], { env });
}

const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const projectNamed = async (name) => (await api('GET', '/api/projects')).body.find((p) => p.name === name);

test('projects: slug rule and human sizes', () => {
  const { claudeSlug, humanSize } = require('../server/projects.js');
  assert.equal(claudeSlug('/opt/block-games'), '-opt-block-games');
  assert.equal(claudeSlug('/home/user/.x.y/my.app'), '-home-user--x-y-my-app');
  assert.equal(humanSize(0), '0 B');
  assert.equal(humanSize(340 * 1024), '340.0 KB');
  assert.equal(humanSize(1.2 * 1024 ** 3), '1.2 GB');
  assert.equal(humanSize(null), 'size unknown');
});

test('projects: list carries the v0.2 fields', async () => {
  const list = await api('GET', '/api/projects');
  for (const p of list.body) {
    for (const key of ['lastWorked', 'daysIdle', 'sizeBytes', 'archived', 'todos', 'notesBehind']) {
      assert.ok(key in p, `${p.name} is missing ${key}`);
    }
    assert.equal(p.archived, false);
  }
});

test('daysIdle: from the last git commit', async () => {
  const dir = newProject('idle-git');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  execFileSync('git', ['-C', dir, 'init', '-q']);
  gitCommit(dir, daysAgo(10), 'old work');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const p = await api('POST', '/api/projects/refresh', { project: 'idle-git' });
  assert.equal(p.status, 200, p.text);
  assert.equal(p.body.daysIdle, 10);
  assert.equal(p.body.lastWorked.slice(0, 10), daysAgo(10).slice(0, 10));
});

test('daysIdle: from the newest Claude Code session file (the slug folder)', async () => {
  const dir = newProject('idle-claude');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const folder = path.join(S.dirs.claudeProjects, require('../server/projects.js').claudeSlug(dir));
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'session.jsonl');
  fs.writeFileSync(file, '{}\n');
  const when = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, when, when);
  const p = await api('POST', '/api/projects/refresh', { project: 'idle-claude' });
  assert.equal(p.body.daysIdle, 5);
});

test('daysIdle: an Anvil agent counts as work today', async () => {
  const dir = newProject('idle-agent');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const start = await api('POST', '/api/agents', { project: 'idle-agent', mode: 'headless', task: 'look around' });
  await waitFor('agent done', async () => (await agentById(start.body.id))?.status === 'done');
  const p = await projectNamed('idle-agent');
  assert.equal(p.daysIdle, 0);
});

test('size cache: the list keeps the cached size until a refresh measures it again', async () => {
  const dir = newProject('sized');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  await api('POST', '/api/projects/refresh', { project: 'sized' });
  const before = (await projectNamed('sized')).sizeBytes;
  assert.ok(Number.isInteger(before), 'measured on the first refresh');

  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(2000));
  assert.equal((await projectNamed('sized')).sizeBytes, before, 'list() does not measure');
  const again = await api('POST', '/api/projects/refresh', { project: 'sized' });
  assert.equal(again.body.sizeBytes - before, 2000);
});

test('refresh without a project: answers at once and re-measures in the background', async () => {
  const r = await api('POST', '/api/projects/refresh', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, refreshing: true });
  await waitFor('background refresh measured sized', async () => Number.isInteger((await projectNamed('sized')).sizeBytes));
});

test('notes behind: counts the files whose state is not ok', async () => {
  const dir = newProject('sized');
  fs.writeFileSync(path.join(dir, '.wrappit', 'test-status.json'), JSON.stringify([
    { path: 'a.js', state: 'ok' }, { path: 'b.js', state: 'stale' }, { path: 'c.js', state: 'missing' },
  ]));
  const p = await api('POST', '/api/projects/refresh', { project: 'sized' });
  assert.equal(p.body.notesBehind, 2);
  fs.rmSync(path.join(dir, '.wrappit', 'test-status.json'));
});

test('archive: archive and bring back, nothing on disk changes', async () => {
  const dir = newProject('archivable');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const on = await api('POST', '/api/projects/archive', { project: 'archivable', archived: true });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.body.archived, true);
  assert.equal((await projectNamed('archivable')).archived, true);
  assert.ok(fs.readFileSync(path.join(S.dirs.home, 'projects-archived.json'), 'utf8').includes(JSON.stringify(dir)));
  assert.ok(fs.existsSync(path.join(dir, '.wrappit')), 'the folder is untouched');

  const off = await api('POST', '/api/projects/archive', { project: 'archivable', archived: false });
  assert.equal(off.body.archived, false);
  assert.equal((await projectNamed('archivable')).archived, false);
  assert.equal((await api('POST', '/api/projects/archive', { project: 'archivable', archived: 'yes' })).status, 400);
  assert.equal((await api('POST', '/api/projects/archive', { project: 'nope', archived: true })).status, 400);
});

test('to-dos: list, add, done, decline, reopen, start, all=1, and the cached count', async () => {
  newProject('todo-p');
  assert.equal((await api('POST', '/api/projects/add', { path: path.join(S.dirs.projects, 'todo-p') })).status, 200);
  const base = '/api/projects/todos';
  assert.deepEqual((await api('GET', `${base}?project=todo-p`)).body, []);

  const one = await api('POST', base, { project: 'todo-p', text: 'first thing' });
  assert.equal(one.status, 200, one.text);
  assert.deepEqual(one.body.map((t) => [t.id, t.title, t.state]), [[1, 'first thing', 'open']]);
  await api('POST', base, { project: 'todo-p', text: 'second' });
  assert.equal((await projectNamed('todo-p')).todos, 2);

  const done = await api('POST', `${base}/1`, { project: 'todo-p', state: 'done' });
  assert.deepEqual(done.body.map((t) => t.id), [2]);
  assert.deepEqual((await api('GET', `${base}?project=todo-p&all=1`)).body.map((t) => [t.id, t.state]), [[1, 'done'], [2, 'open']]);

  const declined = await api('POST', `${base}/2`, { project: 'todo-p', state: 'decline', reason: 'not now' });
  assert.deepEqual(declined.body, []);
  assert.equal((await projectNamed('todo-p')).todos, 0);

  const back = await api('POST', `${base}/1`, { project: 'todo-p', state: 'open' });
  assert.deepEqual(back.body.map((t) => t.id), [1]);
  const started = await api('POST', `${base}/P1`, { project: 'todo-p', state: 'start' });
  assert.equal(started.body[0].state, 'started');

  assert.equal((await api('POST', `${base}/1`, { project: 'todo-p', state: 'nonsense' })).status, 400);
  assert.equal((await api('POST', `${base}/abc`, { project: 'todo-p', state: 'done' })).status, 400);
  assert.equal((await api('POST', base, { project: 'todo-p', text: '  ' })).status, 400);
  assert.equal((await api('POST', base, { project: 'todo-p', text: '--flag' })).status, 400);
  assert.equal((await api('GET', base)).status, 400);
});

test('brief: project is required; a warning when the newest commits are after PROJECT.md', async () => {
  const bad = await api('GET', '/api/projects/brief');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'project is required');

  const dir = newProject('warned');
  execFileSync('git', ['-C', dir, 'init', '-q']);
  fs.writeFileSync(path.join(dir, '.wrappit', 'PROJECT.md'), '# warned\n\nOld summary.\n');
  gitCommit(dir, '2026-10-20T10:00:00+00:00', 'project summary');
  fs.writeFileSync(path.join(dir, 'code.txt'), 'new');
  gitCommit(dir, daysAgo(0), 'more work');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const warned = await api('GET', '/api/projects/brief?project=warned');
  assert.equal(warned.status, 200, warned.text);
  assert.equal(warned.body.notesWarning, 'PROJECT.md was last updated 2026-10-20 but there are 1 commit since; it may be out of date.');
  assert.match(warned.body.lastCommit, /more work$/);
  assert.deepEqual(warned.body.todos, []);

  const clean = newProject('clean');
  execFileSync('git', ['-C', clean, 'init', '-q']);
  fs.writeFileSync(path.join(clean, '.wrappit', 'PROJECT.md'), '# clean\n');
  gitCommit(clean, daysAgo(0), 'summary last');
  assert.equal((await api('POST', '/api/projects/add', { path: clean })).status, 200);
  assert.equal((await api('GET', '/api/projects/brief?project=clean')).body.notesWarning, '');
});

test('PUT /api/pm/model: allowed models only; the PM moves to the new model when idle', async () => {
  const bad = await api('PUT', '/api/pm/model', { model: 'claude-gpt' });
  assert.equal(bad.status, 400);
  const ok = await api('PUT', '/api/pm/model', { model: 'claude-haiku-5-5' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.model, 'claude-haiku-5-5');
  assert.equal((await api('GET', '/api/settings')).body.pm.model, 'claude-haiku-5-5');
  await waitFor('PM on the new model', async () => (await api('GET', '/api/state')).body.pm.model === 'claude-haiku-5-5');
  await api('PUT', '/api/pm/model', { model: 'claude-sonnet-5-5' });
  await waitFor('PM back on sonnet', async () => (await api('GET', '/api/state')).body.pm.model === 'claude-sonnet-5-5');
});

test('PUT /api/pm/model: claude-fable-5-2 is an allowed model', async () => {
  const ok = await api('PUT', '/api/pm/model', { model: 'claude-fable-5-2' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.model, 'claude-fable-5-2');
  assert.equal((await api('GET', '/api/settings')).body.pm.model, 'claude-fable-5-2');
  await waitFor('PM on fable 5.2', async () => (await api('GET', '/api/state')).body.pm.model === 'claude-fable-5-2');
  await api('PUT', '/api/pm/model', { model: 'claude-sonnet-5-5' });
  await waitFor('PM back on sonnet after fable 5.2', async () => (await api('GET', '/api/state')).body.pm.model === 'claude-sonnet-5-5');
});

test('hook: unknown agent ids are dropped and still answer 200', async () => {
  const r = await api('POST', '/hook', { event: 'Stop', payload: { anvilAgentId: 'a-ffffff', last_assistant_message: 'x' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
});

test('/term: output reaches the browser and input reaches the agent', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', name: 'alpha-term' });
  const id = start.body.id;
  S.termAgent = id;
  await waitFor('agent ready', () => sessionExists(`anvil-${id}`));
  const term = openWs(`/term/${id}?cols=100&rows=30`);
  await term.opened;
  const text = () => term.messages.map((m) => String(m)).join('');
  await waitFor('terminal shows the fake claude', () => text().includes('fake-claude ready'));
  term.ws.send(JSON.stringify({ type: 'input', data: 'term hi\r' }));
  await waitFor('input reached the agent', () => text().includes('fake reply: term hi'));
  term.ws.send(JSON.stringify({ type: 'resize', cols: 90, rows: 25 }));
  term.ws.close();
  await term.closed;
  assert.ok(await sessionExists(`anvil-${id}`), 'closing the terminal only detaches');

  // A headless agent has no terminal: closed with 4404.
  const headless = S.headless;
  const denied = openWs(`/term/${headless}`);
  const r = await denied.closed;
  assert.equal(r.code, 4404);
});

test('/ws: snapshot on connect, ping, then agent.update events', async () => {
  const conn = openWs('/ws');
  await conn.opened;
  await waitFor('snapshot', () => conn.messages.length >= 1);
  const snap = JSON.parse(conn.messages[0]);
  assert.equal(snap.type, 'snapshot');
  assert.ok(Array.isArray(snap.projects));
  assert.ok(Array.isArray(snap.agents));
  assert.ok('settings' in snap && 'pm' in snap && 'voice' in snap);

  conn.ws.send(JSON.stringify({ type: 'ping' }));
  await waitFor('pong', () => conn.messages.some((m) => JSON.parse(m).type === 'pong'));

  const id = S.termAgent;
  const sent = await api('POST', `/api/agents/${id}/send`, { text: 'ws check' });
  assert.equal(sent.status, 200);
  const update = await waitFor('agent.update', () => conn.messages
    .map((m) => JSON.parse(m))
    .find((m) => m.type === 'agent.update' && m.agent.id === id && m.agent.lastMessage === 'fake reply: ws check'));
  assert.ok(update);
  conn.ws.close();
  await conn.closed;
  // Closing a view leaves the agent alive. Release its project directory before removing the fixture.
  assert.equal((await api('POST', `/api/agents/${id}/stop`)).status, 200);
  await waitFor('detached terminal agent stopped', async () => !(await sessionExists(`anvil-${id}`)));
});

test('ws: pm.partial carries the docId of its chat to the browser, null for the PM tab', async () => {
  const conn = openWs('/ws');
  await conn.opened;
  await waitFor('snapshot', () => conn.messages.length >= 1);
  // The server emits these on its bus the same way server/pm.js does; the websocket must pass docId on.
  S.ctx.bus.emit('pm.partial', { turnId: 't-doc', text: 'Doc chat text. ', docId: 'doc-aaaaaaaaaaaa' });
  S.ctx.bus.emit('pm.partial', { turnId: 't-pm', text: 'PM tab text. ', docId: null });
  const partialFor = (turnId) => conn.messages
    .map((m) => JSON.parse(m))
    .find((m) => m.type === 'pm.partial' && m.turnId === turnId);
  const docPartial = await waitFor('pm.partial for the doc chat (t-doc) on the websocket', () => partialFor('t-doc'));
  const pmPartial = await waitFor('pm.partial for the PM tab (t-pm) on the websocket', () => partialFor('t-pm'));
  assert.equal(docPartial.text, 'Doc chat text. ');
  assert.equal(docPartial.docId, 'doc-aaaaaaaaaaaa', 'a doc chat partial carries its docId');
  assert.equal(pmPartial.text, 'PM tab text. ');
  assert.equal(pmPartial.docId, null, 'a PM tab partial carries docId null');
  conn.ws.close();
  await conn.closed;
});

test('pm: a message gets a reply on /ws, then the status goes idle', async () => {
  const conn = openWs('/ws');
  await conn.opened;
  await waitFor('snapshot', () => conn.messages.length >= 1);
  const sent = await api('POST', '/api/pm/send', { text: 'hello' });
  assert.equal(sent.status, 200, sent.text);
  assert.deepEqual(sent.body, { ok: true });
  const msgs = () => conn.messages.map((m) => JSON.parse(m));
  const indexOf = (pred) => msgs().findIndex(pred);
  const ownerAt = await waitFor('owner entry', () => indexOf((m) => m.type === 'pm.entry' && m.entry.role === 'owner' && m.entry.text === 'hello') + 1);
  // The PM's echo starts with the message; the client tag note (server/place.js) follows it, so match the start only.
  const replyAt = await waitFor('pm reply', () => indexOf((m) => m.type === 'pm.entry' && m.entry.role === 'pm' && m.entry.text.startsWith('PM heard: hello')) + 1);
  const idleAt = await waitFor('pm idle', () => indexOf((m, i) => i > replyAt - 1 && m.type === 'pm.status' && m.status.status === 'idle') + 1);
  const mcp = JSON.parse(fs.readFileSync(path.join(S.dirs.home, 'mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.anvil.env.ANVIL_URL, base(), 'the PM is told the real port');
  assert.ok(ownerAt - 1 < replyAt - 1, 'Sam message comes before the PM reply');
  assert.ok(replyAt - 1 < idleAt - 1, 'the status goes idle after the reply');
  conn.ws.close();
  await conn.closed;
});

test('images: upload a picture over 1 MB, read it back as full size and thumbnail, and refuse bad input', async () => {
  const pic = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 * 1024 * 1024, 1)]);
  const thumb = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 2)]);
  const up = await api('POST', '/api/pm/images', { type: 'image/png', data: pic.toString('base64'), thumb: thumb.toString('base64') });
  assert.equal(up.status, 200, up.text);
  assert.match(up.body.id, /^img-[0-9a-f]{12}$/);
  assert.deepEqual(up.body, { id: up.body.id, type: 'image/png', bytes: pic.length });
  S.image = up.body.id;

  const full = await api('GET', `/api/pm/images/${S.image}`);
  assert.deepEqual(full.body, { id: S.image, type: 'image/png', data: pic.toString('base64') });
  const small = await api('GET', `/api/pm/images/${S.image}?size=thumb`);
  assert.deepEqual(small.body, { id: S.image, type: 'image/jpeg', data: thumb.toString('base64') });
  assert.deepEqual((await api('GET', `/api/pm/images/${S.image}?size=full`)).body, full.body);

  assert.equal((await api('GET', '/api/pm/images/img-000000000000')).status, 404);
  assert.equal((await api('GET', '/api/pm/images/nope')).status, 400);
  assert.equal((await api('GET', `/api/pm/images/${S.image}?size=huge`)).status, 400);
  assert.equal((await api('POST', '/api/pm/images', { type: 'image/gif', data: 'AAAA' })).status, 400);
  assert.equal((await api('POST', '/api/pm/images', { type: 'image/png', data: 'AAAA' })).status, 400);
});

test('pm: send with images: the entry lists them, an image-only message is fine, bad ids and too many are 400', async () => {
  const sent = await api('POST', '/api/pm/send', { text: 'look at this', images: [S.image] });
  assert.equal(sent.status, 200, sent.text);
  const only = await api('POST', '/api/pm/send', { text: '', images: [S.image] });
  assert.equal(only.status, 200, only.text);
  const unknown = await api('POST', '/api/pm/send', { text: 'x', images: ['img-000000000000'] });
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.body, { error: 'unknown image' });
  const empty = await api('POST', '/api/pm/send', { text: '', images: [] });
  assert.deepEqual(empty.body, { error: 'message is empty' });
  const five = await api('POST', '/api/pm/send', { text: 'x', images: [S.image, S.image, S.image, S.image, S.image] });
  assert.equal(five.status, 400);
  const entries = S.ctx.pm.transcript(100).filter((e) => e.role === 'owner' && e.text === 'look at this');
  assert.deepEqual(entries[0].images, [{ id: S.image, type: 'image/png' }]);
  await waitFor('reply that counts the image', () => S.ctx.pm.transcript(100)
    .some((e) => e.role === 'pm' && e.text.endsWith('[1 image]')));
});

test('show_image: a PNG file is stored and shown in the transcript; bad files get clear errors', async () => {
  const shot = path.join(S.root, 'shot.png');
  fs.writeFileSync(shot, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 5)]));
  const ok = await api('POST', '/api/pm/show_image', { path: shot, caption: 'The login form' });
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.body.id, /^img-[0-9a-f]{12}$/);
  assert.deepEqual({ type: ok.body.type, bytes: ok.body.bytes }, { type: 'image/png', bytes: 308 });
  const shown = S.ctx.pm.transcript(50).find((e) => e.role === 'pm' && e.shown);
  assert.deepEqual(shown, { ...shown, text: 'The login form', images: [{ id: ok.body.id, type: 'image/png' }], shown: true });

  const relative = await api('POST', '/api/pm/show_image', { path: 'shot.png' });
  assert.equal(relative.status, 400);
  assert.deepEqual(relative.body, { error: 'path must be an absolute path' });
  assert.equal((await api('POST', '/api/pm/show_image', { path: path.join(S.root, 'nope.png') })).status, 404);
  const txt = path.join(S.root, 'notes.txt');
  fs.writeFileSync(txt, 'hello');
  const notPicture = await api('POST', '/api/pm/show_image', { path: txt });
  assert.equal(notPicture.status, 400);
  assert.deepEqual(notPicture.body, { error: 'not a PNG or JPEG file' });
  const big = path.join(S.root, 'big.png');
  fs.writeFileSync(big, Buffer.alloc(Math.round(7.2 * 1024 * 1024), 1));
  const tooBig = await api('POST', '/api/pm/show_image', { path: big });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(tooBig.body, { error: 'image is 7.2 MB; the limit is 5 MB' });
});

test('files: upload 1.2 MB in pieces over HTTP, read it back in pieces, and refuse bad input', async () => {
  const body = crypto.randomBytes(Math.round(1.2 * 1024 * 1024));
  const started = await api('POST', '/api/pm/files', { name: 'data.bin', type: 'application/octet-stream', size: body.length });
  assert.equal(started.status, 200, started.text);
  assert.deepEqual(started.body, { id: started.body.id, chunkBytes: 524288, received: 0, done: false });
  const id = started.body.id;
  assert.match(id, /^file-[0-9a-f]{12}$/);
  let last;
  for (let off = 0; off < body.length; off += 524288) {
    last = await api('POST', `/api/pm/files/${id}/chunk`, { offset: off, data: body.subarray(off, off + 524288).toString('base64') });
    assert.equal(last.status, 200, last.text);
  }
  assert.deepEqual(last.body, { id, received: body.length, done: true, name: 'data.bin', type: 'application/octet-stream', bytes: body.length });
  assert.deepEqual((await api('GET', `/api/pm/files/${id}`)).body, { id, name: 'data.bin', type: 'application/octet-stream', bytes: body.length, from: 'owner' });

  const pieces = [];
  let offset = 0;
  for (let done = false; !done; ) {
    const r = await api('GET', `/api/pm/files/${id}/data?offset=${offset}`);
    assert.equal(r.status, 200, r.text);
    pieces.push(Buffer.from(r.body.data, 'base64'));
    offset = r.body.next;
    done = r.body.done;
  }
  assert.ok(Buffer.concat(pieces).equals(body), 'the pieces reassemble byte-exact');
  S.file = id;
  S.fileBody = body;

  assert.equal((await api('POST', '/api/pm/files', { name: 'x', size: -1 })).body.error, 'size must be a whole number of bytes');
  const huge = await api('POST', '/api/pm/files', { name: 'x', size: 30 * 1024 * 1024 });
  assert.equal(huge.status, 413);
  assert.deepEqual(huge.body, { error: 'file is 30.0 MB; the limit is 25 MB' });
  assert.deepEqual((await api('POST', '/api/pm/files/file-000000000000/chunk', { offset: 0, data: 'AAAA' })).body, { error: 'upload not found' });
  assert.equal((await api('POST', '/api/pm/files/nope/chunk', { offset: 0, data: 'AAAA' })).status, 400);
  const again = await api('POST', `/api/pm/files/${id}/chunk`, { offset: 0, data: 'AAAA' });
  assert.equal(again.status, 400);
  assert.deepEqual(again.body, { error: 'upload already done' });
  assert.deepEqual((await api('GET', '/api/pm/files/file-000000000000')).body, { error: 'file not found' });
  assert.equal((await api('GET', '/api/pm/files/nope')).status, 400);
  assert.equal((await api('GET', `/api/pm/files/${id}/data?offset=-1`)).status, 400);
  assert.equal((await api('GET', '/api/pm/files/file-000000000000/data')).status, 404);
});

test('files: a message with files (and no text) goes to the PM; bad file lists are 400', async () => {
  const sent = await api('POST', '/api/pm/send', { text: 'here is the key', files: [S.file] });
  assert.equal(sent.status, 200, sent.text);
  const only = await api('POST', '/api/pm/send', { text: '', files: [S.file] });
  assert.equal(only.status, 200, only.text);
  const owner = S.ctx.pm.transcript(100).filter((e) => e.role === 'owner' && e.text === 'here is the key');
  assert.deepEqual(owner[0].files, [{ id: S.file, name: 'data.bin', type: 'application/octet-stream', bytes: S.fileBody.length }]);
  assert.equal((await api('POST', '/api/pm/send', { text: 'x', files: ['file-000000000000'] })).body.error, 'unknown file');
  assert.equal((await api('POST', '/api/pm/send', { text: 'x', files: 'nope' })).body.error, 'files must be a list of ids');
  assert.equal((await api('POST', '/api/pm/send', { text: 'x', files: [1] })).body.error, 'files must be a list of ids');
  assert.equal((await api('POST', '/api/pm/send', { text: 'x', files: [S.file, S.file, S.file, S.file, S.file] })).body.error, 'at most 4 files per message');
  assert.equal((await api('POST', '/api/pm/send', { text: '', files: [] })).body.error, 'message is empty');
  await waitFor('reply to the file message', () => S.ctx.pm.transcript(100).some((e) => e.role === 'pm' && e.text.includes('here is the key')));
});

test('send_file: the PM sends a file from disk; the file is shown in the transcript and can be downloaded; bad paths get clear errors', async () => {
  const relative = await api('POST', '/api/pm/send_file', { path: 'report.txt' });
  assert.equal(relative.status, 400);
  assert.deepEqual(relative.body, { error: 'path must be an absolute path' });
  assert.deepEqual((await api('POST', '/api/pm/send_file', { path: path.join(S.root, 'nope.txt') })).body, { error: 'no such file' });
  const notFile = await api('POST', '/api/pm/send_file', { path: S.root });
  assert.deepEqual(notFile.body, { error: 'path is not a regular file' });
  const big = path.join(S.root, 'big.zip');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 30 * 1024 * 1024);
  const tooBig = await api('POST', '/api/pm/send_file', { path: big });
  assert.equal(tooBig.status, 413);
  assert.deepEqual(tooBig.body, { error: 'file is 30.0 MB; the limit is 25 MB' });

  const report = path.join(S.root, 'report.txt');
  fs.writeFileSync(report, 'all green\n');
  const ok = await api('POST', '/api/pm/send_file', { path: report, caption: 'Build report' });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.body, { id: ok.body.id, name: 'report.txt', type: 'text/plain', bytes: 10 });
  const shown = S.ctx.pm.transcript(100).find((e) => e.role === 'pm' && e.shown && e.text === 'Build report');
  assert.deepEqual(shown.files, [{ id: ok.body.id, name: 'report.txt', type: 'text/plain', bytes: 10 }]);
  const meta = await api('GET', `/api/pm/files/${ok.body.id}`);
  assert.deepEqual(meta.body, { id: ok.body.id, name: 'report.txt', type: 'text/plain', bytes: 10, from: 'pm' });
  const piece = await api('GET', `/api/pm/files/${ok.body.id}/data`);
  assert.equal(Buffer.from(piece.body.data, 'base64').toString(), 'all green\n');
});

test('startup reconcile: headed without tmux becomes done, headless with a dead pid is judged once', { skip: process.platform === 'win32' && 'Uses tmux directly to simulate a lost session' }, async () => {
  // A second server on its own data folder, with agents.json written by hand.
  const dirs = { ...S.dirs, home: path.join(S.root, 'home2') };
  fs.mkdirSync(dirs.home, { recursive: true });
  fs.writeFileSync(path.join(dirs.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));
  const live = 'a-222222';
  const liveSession = `anvil-${live}`;
  execFileSync('tmux', ['-S', S.sock, 'new-session', '-d', '-s', liveSession, 'sleep 600']);
  const dead = spawnSync(process.execPath, ['-e', '0']);
  assert.equal(dead.status, 0);
  const deadPid = 2 ** 22 - 7; // above the usual pid range: not a live process
  const agent = (id, fields) => ({
    id, name: id, projectPath: S.alpha, projectName: 'alpha', mode: 'headed', model: 'm', status: 'working',
    task: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', sessionId: null,
    tmuxSession: null, pid: null, lastMessage: '', attention: '', costUsd: null, exitCode: null, ...fields,
  });
  const agents = [
    agent('a-111111', { tmuxSession: 'anvil-a-111111' }),
    agent(live, { tmuxSession: liveSession, status: 'waiting' }),
    agent('a-333333', { mode: 'headless', pid: deadPid, sessionId: 's1' }),
    agent('a-444444', { mode: 'headless', pid: deadPid, sessionId: 's2' }),
  ];
  fs.writeFileSync(path.join(dirs.home, 'agents.json'), JSON.stringify({ agents, made: {} }));
  const okLines = [
    { type: 'system', subtype: 'init', session_id: 's1' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'almost' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'all good', total_cost_usd: 0.5 },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  fs.mkdirSync(path.join(dirs.home, 'agents', 'a-333333'), { recursive: true });
  fs.writeFileSync(path.join(dirs.home, 'agents', 'a-333333', 'stream.jsonl'), okLines);
  fs.mkdirSync(path.join(dirs.home, 'agents', 'a-444444'), { recursive: true });
  fs.writeFileSync(path.join(dirs.home, 'agents', 'a-444444', 'stream.jsonl'), '{"type":"system","subtype":"init","session_id":"s2"}\n');
  fs.writeFileSync(path.join(dirs.home, 'agents', 'a-444444', 'stderr.log'), 'kaboom\n');

  const second = await startServer(dirs, S.sock);
  S.extraHandles = [second.handle];
  const get = async (id) => {
    const r = await fetch(`http://127.0.0.1:${second.port}/api/agents`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    return (await r.json()).find((a) => a.id === id);
  };
  assert.equal((await get('a-111111')).status, 'done');
  assert.equal((await get(live)).status, 'waiting');
  const fin = await waitFor('finished from stream', async () => {
    const a = await get('a-333333');
    return a.status === 'done' ? a : null;
  });
  assert.equal(fin.lastMessage, 'all good');
  assert.equal(fin.costUsd, 0.5);
  const err = await waitFor('error from stderr', async () => {
    const a = await get('a-444444');
    return a.status === 'error' ? a : null;
  });
  assert.equal(err.lastMessage, 'kaboom');
  execFileSync('tmux', ['-S', S.sock, 'kill-session', '-t', liveSession]);
});

test('pm: its claude child is gone after close()', async () => {
  const dirs = { ...S.dirs, home: path.join(S.root, 'home3') };
  fs.mkdirSync(dirs.home, { recursive: true });
  fs.writeFileSync(path.join(dirs.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));
  const second = await startServer(dirs, S.sock);
  let closed = false;
  const closeOnce = async () => {
    if (!closed) {
      closed = true;
      await second.handle.close();
    }
  };
  S.extraHandles = [...(S.extraHandles || []), { close: closeOnce }];
  const file = path.join(dirs.home, 'pm', 'fake-pm.pid');
  const pid = await waitFor('PM child PID', () => fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8')));
  const running = () => {
    try { process.kill(pid, 0); return true; }
    catch (e) { if (e.code === 'ESRCH') return false; throw e; }
  };
  assert.ok(running());
  await closeOnce();
  await waitFor('PM child exit', () => !running());
});

test('tabs: stopping an agent closes its tab on every device; a done agent keeps its tab; the other tabs stay', async () => {
  const conn = openWs('/ws');
  await conn.opened;
  await waitFor('snapshot', () => conn.messages.length >= 1);
  const headed = (await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', task: 'tab check', name: 'tab-stop' })).body;
  const finished = (await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'tab done', name: 'tab-done' })).body;
  await waitFor('headless run done', async () => (await agentById(finished.id))?.status === 'done');
  const tabs = [
    { kind: 'agent', id: headed.id },
    { kind: 'agent', id: finished.id },
    { kind: 'doc', id: 'tabs-doc' },
    { kind: 'web', id: 'tabs-web', url: 'https://example.com/' },
  ];
  assert.deepEqual((await api('PUT', '/api/tabs', { tabs })).body.tabs, tabs);

  const stopped = await api('POST', `/api/agents/${headed.id}/stop`);
  assert.equal(stopped.status, 200, stopped.text);
  const kept = [tabs[1], tabs[2], tabs[3]];
  assert.deepEqual((await api('GET', '/api/tabs')).body.tabs, kept);
  const pushed = await waitFor('tabs message without the stopped agent', () => conn.messages
    .map((m) => JSON.parse(m))
    .find((m) => m.type === 'tabs' && !m.tabs.some((t) => t.id === headed.id)));
  assert.deepEqual(pushed.tabs, kept);

  // Removing the done agent drops its tab too; the doc and the website tab stay.
  assert.deepEqual((await api('DELETE', `/api/agents/${finished.id}`)).body, { ok: true });
  assert.deepEqual((await api('DELETE', `/api/agents/${headed.id}`)).body, { ok: true });
  assert.deepEqual((await api('GET', '/api/tabs')).body.tabs, [tabs[2], tabs[3]]);
  conn.ws.close();
  await conn.closed;
});

test('tabs: at startup, agent tabs of stopped or unknown agents are dropped; done agents and other tabs stay', async () => {
  const dirs = { ...S.dirs, home: path.join(S.root, 'home4') };
  fs.mkdirSync(dirs.home, { recursive: true });
  const agent = (id, status) => ({
    id, name: id, projectPath: S.alpha, projectName: 'alpha', mode: 'headed', model: 'm', status,
    task: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', sessionId: null,
    tmuxSession: null, pid: null, lastMessage: '', attention: '', costUsd: null, exitCode: null,
  });
  fs.writeFileSync(path.join(dirs.home, 'agents.json'), JSON.stringify({ agents: [agent('a-555555', 'done'), agent('a-666666', 'stopped')], made: {} }));
  const saved = [
    { kind: 'agent', id: 'a-555555' },
    { kind: 'agent', id: 'a-666666' },
    { kind: 'agent', id: 'a-777777' },
    { kind: 'doc', id: 'sweep-doc' },
    { kind: 'web', id: 'sweep-web', url: 'https://example.com/' },
  ];
  fs.writeFileSync(path.join(dirs.home, 'tabs.json'), JSON.stringify(saved));

  const second = await startServer(dirs, S.sock);
  S.extraHandles = [...(S.extraHandles || []), second.handle];
  const kept = [saved[0], saved[3], saved[4]];
  const r = await fetch(`http://127.0.0.1:${second.port}/api/tabs`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.deepEqual((await r.json()).tabs, kept);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dirs.home, 'tabs.json'), 'utf8')), kept, 'the sweep is saved');
});

test('choice: a menu in a headed agent is read, picked with the arrows and Enter, cancelled with Escape; a stale pick is refused', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', name: 'alpha-menu' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  await waitFor('menu agent ready', async () => {
    const a = await agentById(id);
    return a && a.sessionId;
  });
  // No menu yet: the input box is up, so nothing is pending.
  assert.deepEqual((await api('GET', `/api/agents/${id}/choice`)).body, { agentId: id, choice: null });
  assert.equal((await api('POST', `/api/agents/${id}/choice`, { n: 1, label: 'Yes' })).status, 409);

  // MENU draws the permission menu: three options, the first one highlighted.
  assert.equal((await api('POST', `/api/agents/${id}/send`, { text: 'MENU' })).status, 200);
  const shown = await waitFor('menu on screen', async () => {
    const r = await api('GET', `/api/agents/${id}/choice`);
    return r.body.choice ? r.body : null;
  });
  assert.equal(shown.agentId, id);
  assert.equal(shown.choice.question, 'Do you want to proceed?');
  assert.deepEqual(shown.choice.options, [
    { n: 1, label: 'Yes' },
    { n: 2, label: "Yes, and don't ask again" },
    { n: 3, label: 'No' },
  ]);
  assert.equal(shown.choice.selected, 1);

  // A stale tap (option 3 is "No", not "Yes") is refused, and nothing is pressed: the highlight stays on 1.
  const stale = await api('POST', `/api/agents/${id}/choice`, { n: 3, label: 'Yes' });
  assert.equal(stale.status, 409, stale.text);
  assert.equal((await api('GET', `/api/agents/${id}/choice`)).body.choice.selected, 1);
  assert.equal((await api('POST', `/api/agents/${id}/choice`, { n: 9, label: 'Nope' })).status, 409);

  // Option 3 with its label: Down twice, Enter. The menu closes and the fake prints the choice.
  const picked = await api('POST', `/api/agents/${id}/choice`, { n: 3, label: 'No' });
  assert.equal(picked.status, 200, picked.text);
  assert.equal(picked.body.agentId, id);
  assert.equal(picked.body.choice, null);
  await waitFor('chose printed', async () => (await api('GET', `/api/agents/${id}/read`)).body.screen.includes('chose: No'));
  assert.equal((await api('GET', `/api/agents/${id}/choice`)).body.choice, null);
  assert.equal((await api('POST', `/api/agents/${id}/choice`, { n: 1, label: 'Yes' })).status, 409, 'no menu left to pick from');

  // Escape cancels a menu too; with no menu left, cancel is refused (Escape there would interrupt claude).
  assert.equal((await api('POST', `/api/agents/${id}/send`, { text: 'MENU' })).status, 200);
  await waitFor('menu again', async () => (await api('GET', `/api/agents/${id}/choice`)).body.choice);
  const cancelled = await api('POST', `/api/agents/${id}/choice/cancel`);
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.body.choice, null);
  await waitFor('menu cancelled printed', async () => (await api('GET', `/api/agents/${id}/read`)).body.screen.includes('menu cancelled'));
  assert.equal((await api('POST', `/api/agents/${id}/choice/cancel`)).status, 409);

  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('menu agent tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

test('view: POST /api/view takes each kind of view; a bad view is 400; a picture the PM shows does not take the doc the owner has open', async () => {
  const shot = path.join(S.root, 'view-shot.png');
  fs.writeFileSync(shot, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 6)]));
  const shownDoc = async (caption) => {
    const r = await api('POST', '/api/pm/show_image', { path: shot, caption });
    assert.equal(r.status, 200, r.text);
    return S.ctx.pm.transcript(50).find((e) => e.role === 'pm' && e.text === caption).docId || null;
  };

  for (const view of [{ kind: 'pm' }, { kind: 'agent', id: 'a-000000' }, { kind: 'web', url: 'https://example.com/' }]) {
    const ok = await api('POST', '/api/view', { view });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.body, { ok: true });
  }
  assert.equal(await shownDoc('on the web tab'), null, 'a website view has no doc');

  const made = await api('POST', '/api/docs', { title: 'View check' });
  assert.equal(made.status, 200, made.text);
  const docId = made.body.id;
  assert.deepEqual((await api('POST', '/api/view', { view: { kind: 'doc', docId } })).body, { ok: true });
  assert.equal(await shownDoc('on the doc tab'), null, 'the doc Sam has open is not a chat: a picture with no turn has no doc (F2)');

  for (const body of [{}, { view: 'doc' }, { view: [] }, { view: { kind: 'phone' } }, { view: { kind: 'doc' } }, { view: { kind: 'doc', docId: 'doc-000000000000' } }]) {
    const bad = await api('POST', '/api/view', body);
    assert.equal(bad.status, 400, `refused: ${JSON.stringify(body)} (${bad.text})`);
  }
  assert.equal(await shownDoc('after the bad views'), null, 'a refused view changes nothing: still no doc');
});

test('choice: the real trust screen (unnumbered, No exit first) is answered from the bar: a reworded question is left for the owner, and Yes starts the session', async () => {
  const dir = trustyProject('choosy', 'reworded');
  assert.equal((await api('POST', '/api/projects/add', { path: dir })).status, 200);
  const start = await api('POST', '/api/agents', { project: 'choosy', mode: 'headed', name: 'choosy-1' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  // The watcher does not know the reworded answer: it presses Down (the highlight lands on Yes) and leaves the agent to the owner.
  await waitFor('trust question left for Sam', async () => {
    const a = await agentById(id);
    return a && a.status === 'attention';
  }, 15000);
  const shown = await waitFor('trust menu in the bar', async () => {
    const r = await api('GET', `/api/agents/${id}/choice`);
    return r.body.choice ? r.body.choice : null;
  });
  assert.equal(shown.question, 'Quick safety check: Is this a project you created or one you trust?');
  assert.deepEqual(shown.options, [
    { n: 1, label: 'No, exit' },
    { n: 2, label: 'Yes, trust this directory' },
  ]);
  assert.equal(shown.selected, 2, 'the watcher moved the highlight down before it refused');
  // Yes, with its label: the highlight is already on it, so only Enter is pressed. The session starts.
  const picked = await api('POST', `/api/agents/${id}/choice`, { n: 2, label: 'Yes, trust this directory' });
  assert.equal(picked.status, 200, picked.text);
  assert.equal(picked.body.choice, null);
  const ready = await waitFor('session start after the pick', async () => {
    const a = await agentById(id);
    return a && a.sessionId && a.status === 'waiting' ? a : null;
  });
  assert.equal(ready.attention, '');
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.match(read.body.screen, /fake-claude ready/);
  assert.equal((await api('GET', `/api/agents/${id}/choice`)).body.choice, null);
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('choosy tmux gone', async () => !(await sessionExists(`anvil-${id}`)), 5000);
});

// ---- effort: --effort on the agents' claude runs, and the PM's effort routes (see server/effort.js) ----------------

/** The --effort a headless run's stream file recorded in its init line (null when the run had none). */
function streamEffort(id) {
  const lines = fs.readFileSync(path.join(S.dirs.home, 'agents', id, 'stream.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return lines.find((l) => l.type === 'system' && l.subtype === 'init').effort;
}

/** The command a tmux session's pane was started with (its argv, as tmux shows it). */
async function paneCommand(name) {
  if (process.platform === 'win32') {
    const file = path.join(S.dirs.home, 'agents', name.slice('anvil-'.length), 'test-argv.json');
    return waitFor('fake agent launch arguments', () => {
      if (!fs.existsSync(file)) return false;
      const args = fs.readFileSync(file, 'utf8');
      return args && JSON.parse(args).join(' ');
    });
  }
  return spawnSync('tmux', ['-S', S.sock, 'display-message', '-p', '-t', name, '#{pane_start_command}'], { encoding: 'utf8' }).stdout.trim();
}

test('effort: a Fable headless agent runs at low; an explicit high is passed; the status and stream show it', async () => {
  const fable = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'fable default', model: 'claude-fable-5-2' });
  assert.equal(fable.status, 200, fable.text);
  assert.equal(fable.body.effort, 'low');
  S.fableLow = fable.body.id;
  const high = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'fable high', model: 'claude-fable-5-2', effort: 'high' });
  assert.equal(high.status, 200, high.text);
  assert.equal(high.body.effort, 'high');
  await waitFor('fable low done', async () => (await agentById(fable.body.id))?.status === 'done');
  await waitFor('fable high done', async () => (await agentById(high.body.id))?.status === 'done');
  assert.equal(streamEffort(fable.body.id), 'low');
  assert.equal(streamEffort(high.body.id), 'high');
  // A follow-up run gets the same effort as the first.
  await api('POST', `/api/agents/${fable.body.id}/send`, { text: 'again' });
  await waitFor('fable follow-up done', async () => (await agentById(fable.body.id))?.lastMessage === 'Did: again');
  const inits = fs.readFileSync(path.join(S.dirs.home, 'agents', fable.body.id, 'stream.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.subtype === 'init');
  assert.deepEqual(inits.map((l) => l.effort), ['low', 'low']);
});

test('effort: max and xhigh on a Fable headless agent are accepted; the stream init shows them', async () => {
  for (const effort of ['max', 'xhigh']) {
    const r = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: `fable ${effort}`, model: 'claude-fable-5-2', effort });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.effort, effort);
    await waitFor(`fable ${effort} done`, async () => (await agentById(r.body.id))?.status === 'done');
    assert.equal(streamEffort(r.body.id), effort);
  }
});

test('effort: max and xhigh on a headed Fable agent pass the flag; the pane shows it', async () => {
  for (const effort of ['max', 'xhigh']) {
    const r = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: 'claude-fable-5-2', effort, name: `fable-${effort}` });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.effort, effort);
    assert.match(await paneCommand(r.body.tmuxSession), new RegExp(`--effort ${effort}`));
    await api('POST', `/api/agents/${r.body.id}/stop`);
    await waitFor(`fable ${effort} headed tmux gone`, async () => !(await sessionExists(r.body.tmuxSession)), 5000);
  }
});

test('effort: an invalid effort on a new agent is 400, and no agent is made', async () => {
  const before = (await api('GET', '/api/agents')).body.length;
  const bad = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'nope', effort: 'turbo' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'effort must be low, medium, high, xhigh or max');
  assert.equal((await api('GET', '/api/agents')).body.length, before);
});

test('effort: an Opus agent without an effort has no --effort; a headed one starts with it only when asked', async () => {
  const opus = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'opus plain', model: 'claude-opus-5-5' });
  assert.equal(opus.status, 200, opus.text);
  assert.equal(opus.body.effort, null);
  await waitFor('opus done', async () => (await agentById(opus.body.id))?.status === 'done');
  assert.equal(streamEffort(opus.body.id), null);
  await api('POST', `/api/agents/${opus.body.id}/send`, { text: 'more' });
  await waitFor('opus follow-up done', async () => (await agentById(opus.body.id))?.lastMessage === 'Did: more');
  assert.equal(streamEffort(opus.body.id), null);

  const headed = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: 'claude-opus-5-5', name: 'opus-plain' });
  assert.equal(headed.status, 200, headed.text);
  assert.equal((await paneCommand(headed.body.tmuxSession)).includes('--effort'), false);
  await api('POST', `/api/agents/${headed.body.id}/stop`);
  await waitFor('opus headed tmux gone', async () => !(await sessionExists(headed.body.tmuxSession)), 5000);
});

test('effort: a headed Fable agent starts with --effort low, and an explicit high is passed', async () => {
  const fable = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: 'claude-fable-5-2', name: 'fable-headed' });
  assert.equal(fable.status, 200, fable.text);
  assert.equal(fable.body.effort, 'low');
  assert.match(await paneCommand(fable.body.tmuxSession), /--effort low/);
  await api('POST', `/api/agents/${fable.body.id}/stop`);
  await waitFor('fable headed tmux gone', async () => !(await sessionExists(fable.body.tmuxSession)), 5000);

  const high = await api('POST', '/api/agents', { project: 'alpha', mode: 'headed', model: 'claude-fable-5-2', effort: 'high', name: 'fable-high' });
  assert.equal(high.status, 200, high.text);
  assert.match(await paneCommand(high.body.tmuxSession), /--effort high/);
  await api('POST', `/api/agents/${high.body.id}/stop`);
  await waitFor('fable high tmux gone', async () => !(await sessionExists(high.body.tmuxSession)), 5000);
});

test('effort: promoting a Fable headless agent opens it at low', async () => {
  const promoted = await api('POST', `/api/agents/${S.fableLow}/promote`);
  assert.equal(promoted.status, 200, promoted.text);
  assert.match(await paneCommand(`anvil-${S.fableLow}`), /--model claude-fable-5-2 --effort low/);
  await api('POST', `/api/agents/${S.fableLow}/stop`);
  await waitFor('promoted fable tmux gone', async () => !(await sessionExists(`anvil-${S.fableLow}`)), 5000);
});

test('effort: the PM effort routes: the model route saves its effort, the effort route saves its own, an invalid word changes nothing', async () => {
  // Switch to Fable with an effort: the route answers with the effort it runs at.
  const onFable = await api('PUT', '/api/pm/model', { model: 'claude-fable-5-2', effort: 'medium' });
  assert.equal(onFable.status, 200, onFable.text);
  assert.equal(onFable.body.effort, 'medium');
  assert.equal((await api('GET', '/api/settings')).body.pm.effort, 'medium');

  // An invalid effort on the model route saves nothing: the model and the effort stay as they were.
  const before = (await api('GET', '/api/settings')).body.pm;
  const refused = await api('PUT', '/api/pm/model', { model: 'claude-sonnet-5-5', effort: 'turbo' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'effort must be low, medium, high, xhigh or max');
  assert.deepEqual((await api('GET', '/api/settings')).body.pm, before);

  // Fable takes xhigh on the model route, and the route answers with it.
  const fableXhigh = await api('PUT', '/api/pm/model', { model: 'claude-fable-5-2', effort: 'xhigh' });
  assert.equal(fableXhigh.status, 200, fableXhigh.text);
  assert.equal(fableXhigh.body.effort, 'xhigh');
  assert.equal((await api('GET', '/api/settings')).body.pm.effort, 'xhigh');

  // The effort route: high, then an invalid word refused, then max accepted. The PM's own token may call it.
  const high = await api('PUT', '/api/pm/effort', { effort: 'high' });
  assert.equal(high.status, 200, high.text);
  assert.deepEqual(high.body, { ok: true, effort: 'high' });
  const turbo = await api('PUT', '/api/pm/effort', { effort: 'turbo' });
  assert.equal(turbo.status, 400);
  assert.equal(turbo.body.error, 'effort must be low, medium, high, xhigh or max');
  assert.equal((await api('GET', '/api/settings')).body.pm.effort, 'high');
  const maxOk = await api('PUT', '/api/pm/effort', { effort: 'max' });
  assert.equal(maxOk.status, 200, maxOk.text);
  assert.deepEqual(maxOk.body, { ok: true, effort: 'max' });
  assert.equal((await api('GET', '/api/settings')).body.pm.effort, 'max');
  await api('PUT', '/api/pm/effort', { effort: 'high' });
  const missing = await api('PUT', '/api/pm/effort', {});
  assert.equal(missing.status, 400);
  const byPm = await api('PUT', '/api/pm/effort', { effort: '' }, S.ctx.pmToken);
  assert.equal(byPm.status, 200, byPm.text);
  assert.deepEqual(byPm.body, { ok: true, effort: 'low' });
  await waitFor('PM status reports low', async () => (await api('GET', '/api/state')).body.pm.effort === 'low');
  assert.equal((await api('GET', '/api/settings')).body.pm.effort, null);

  // Back to Sonnet without an effort: the saved effort clears, and Sonnet has none.
  const back = await api('PUT', '/api/pm/model', { model: 'claude-sonnet-5-5' });
  assert.equal(back.status, 200, back.text);
  assert.equal(back.body.effort, null);
  await waitFor('PM back on sonnet, no effort', async () => {
    const st = (await api('GET', '/api/state')).body.pm;
    return st.model === 'claude-sonnet-5-5' && st.effort === null;
  });
});

// ---- POST /api/agents/:id/effort: change a running agent's effort without losing its conversation ----------------------

test('effort change: a waiting headed Fable agent gets /effort max in its terminal; the same session keeps its conversation', async () => {
  boxyProject('boxy-effort', 'normal');
  assert.equal((await api('POST', '/api/projects/add', { path: path.join(S.dirs.projects, 'boxy-effort') })).status, 200);
  const start = await api('POST', '/api/agents', { project: 'boxy-effort', mode: 'headed', model: 'claude-fable-5-2', name: 'boxy-effort-1' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  const session = start.body.tmuxSession;
  await waitFor('prompt box on screen', async () => /❯/.test((await api('GET', `/api/agents/${id}/read`)).body.screen), 15000);
  await waitFor('agent waiting', async () => (await agentById(id))?.status === 'waiting');

  const set = await api('POST', `/api/agents/${id}/effort`, { effort: 'max' });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.body.applies, 'now');
  assert.equal(set.body.effort, 'max');
  assert.equal(set.body.status, 'waiting', 'the status is left alone');
  assert.equal((await agentById(id)).effort, 'max');
  assert.equal(fs.readFileSync(path.join(S.dirs.projects, 'boxy-effort', '.fake-effort'), 'utf8'), 'effort max\n');
  assert.ok(await sessionExists(session), 'the same tmux session is still there');

  // The conversation carries on in the same terminal, and the screen shows the confirmation.
  const sent = await api('POST', `/api/agents/${id}/send`, { text: 'still here' });
  assert.equal(sent.status, 200, sent.text);
  await waitFor('reply after the effort change', async () => (await agentById(id))?.lastMessage === 'fake reply: still here');
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.match(read.body.screen, /Set effort level to max/);
  assert.match(read.body.screen, /fake reply: still here/);

  // While the agent works, the change is refused and nothing is typed into its terminal.
  await api('POST', '/hook', { event: 'UserPromptSubmit', payload: { anvilAgentId: id, prompt: 'busy' } });
  assert.equal((await agentById(id)).status, 'working');
  const busy = await api('POST', `/api/agents/${id}/effort`, { effort: 'high' });
  assert.equal(busy.status, 400);
  assert.equal(busy.body.error, 'agent is working; its effort can only change while it is waiting (idle). Try again after it finishes its reply.');
  assert.equal(fs.readFileSync(path.join(S.dirs.projects, 'boxy-effort', '.fake-effort'), 'utf8'), 'effort max\n');
  await api('POST', '/hook', { event: 'Stop', payload: { anvilAgentId: id, last_assistant_message: 'busy reply' } });
  await waitFor('agent waiting again', async () => (await agentById(id))?.status === 'waiting');

  // Once it waits, another level goes in; an invalid word and a missing one are 400s that change nothing.
  const high = await api('POST', `/api/agents/${id}/effort`, { effort: 'high' });
  assert.equal(high.status, 200, high.text);
  assert.equal(high.body.effort, 'high');
  const turbo = await api('POST', `/api/agents/${id}/effort`, { effort: 'turbo' });
  assert.equal(turbo.status, 400);
  assert.equal(turbo.body.error, 'effort must be low, medium, high, xhigh or max');
  const none = await api('POST', `/api/agents/${id}/effort`, {});
  assert.equal(none.status, 400);
  assert.equal(none.body.error, 'effort is required: low, medium, high, xhigh or max');
  assert.equal((await agentById(id)).effort, 'high');
  assert.equal(fs.readFileSync(path.join(S.dirs.projects, 'boxy-effort', '.fake-effort'), 'utf8'), 'effort max\neffort high\n');

  // Stopped, the agent has no terminal to type into.
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('boxy effort tmux gone', async () => !(await sessionExists(session)), 5000);
  const gone = await api('POST', `/api/agents/${id}/effort`, { effort: 'low' });
  assert.equal(gone.status, 400);
  assert.equal(gone.body.error, 'agent is not running');
});

test('effort change: a headless agent takes the new effort for its next run, and its conversation goes on', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'effort first', model: 'claude-fable-5-2' });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  await waitFor('effort first done', async () => (await agentById(id))?.status === 'done');
  const set = await api('POST', `/api/agents/${id}/effort`, { effort: 'max' });
  assert.equal(set.status, 200, set.text);
  assert.equal(set.body.applies, 'next turn');
  assert.equal(set.body.effort, 'max');
  await api('POST', `/api/agents/${id}/send`, { text: 'effort again' });
  await waitFor('effort again done', async () => (await agentById(id))?.lastMessage === 'Did: effort again');
  const inits = fs.readFileSync(path.join(S.dirs.home, 'agents', id, 'stream.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.subtype === 'init');
  assert.deepEqual(inits.map((l) => l.effort), ['low', 'max']);
  assert.equal(inits[1].session_id, inits[0].session_id, 'the follow-up resumes the same conversation');
});

test('effort change: an opencode agent takes no effort, and the refusal says so', async () => {
  const start = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'opencode plain', model: 'opencode/glm-5.3-flash-free' });
  assert.equal(start.status, 200, start.text);
  await waitFor('opencode agent done', async () => (await agentById(start.body.id))?.status === 'done');
  const r = await api('POST', `/api/agents/${start.body.id}/effort`, { effort: 'high' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'opencode models take no effort');
});
