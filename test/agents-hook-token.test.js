'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// The narrow hook token of a headed Codex agent (server/agents.js hookToken/hookAgentFor, the auth gate in server/index.js):
// HMAC of the agent id keyed with the backend token, stable across a restart, different per agent, and good for POST /hook
// of its own agent and nothing else. Runs the real backend on a random port. Never runs a real CLI.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const WebSocket = require('ws');
const agentsModule = require('../server/agents.js');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'testtoken-owner-full-access';
const S = { logs: [] };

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

// One request with the given Authorization token (a header unless viaQuery); returns { status, body }.
async function call(method, p, { token = TOKEN, viaQuery = false, body } = {}) {
  const sep = p.includes('?') ? '&' : '?';
  const headers = { 'Content-Type': 'application/json' };
  if (token && !viaQuery) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${S.port}${p}${token && viaQuery ? `${sep}token=${token}` : ''}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

const hookBody = (id, event = 'SessionStart', extra = {}) => ({ event, payload: { hook_event_name: event, anvilAgentId: id, ...extra } });
const agentById = async (id) => (await call('GET', '/api/agents')).body.find((a) => a.id === id) || null;

async function boot() {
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
      ANVIL_TMUX_SOCKET: path.join(S.root, 'tmux.sock'),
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
    log: (line) => S.logs.push(String(line)),
  });
}

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-hook-token-'));
  S.home = path.join(S.root, 'home');
  S.alpha = path.join(S.root, 'projects', 'alpha');
  S.wrappitList = path.join(S.root, 'wrappit-projects.json');
  fs.mkdirSync(path.join(S.alpha, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(S.alpha, '.wrappit', 'PROJECT.md'), '# Alpha\n\nTest repo.\n');
  fs.writeFileSync(S.wrappitList, JSON.stringify([S.alpha]));
  fs.mkdirSync(S.home, { recursive: true });
  fs.writeFileSync(path.join(S.home, 'settings.json'), JSON.stringify({ permissions: ALL_ON, pm: { model: 'claude-sonnet-5-5' } }));
  await boot();
  // Two agents (headless fake claude runs: only their records matter here).
  S.ids = [];
  for (const name of ['one', 'two']) {
    const r = await call('POST', '/api/agents', { body: { project: 'alpha', mode: 'headless', model: 'claude-sonnet-5-5', task: `task ${name}`, name } });
    assert.equal(r.status, 200);
    S.ids.push(r.body.id);
  }
  // Their fake initial SessionStart and stream records must finish before the
  // authentication checks inject a different SessionStart for the same agent.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const rows = (await call('GET', '/api/agents')).body;
    if (S.ids.every(id => rows.some(row => row.id === id && row.status === 'done'))) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('the fake agent runs did not finish');
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true });
});

test('hookToken is HMAC-SHA256 of "anvil-hook:<id>" keyed with the backend token, and differs per agent', () => {
  const [a, b] = S.ids;
  const want = (id) => crypto.createHmac('sha256', TOKEN).update(`anvil-hook:${id}`).digest('hex');
  assert.equal(S.handle.ctx.agents.hookToken(a), want(a));
  assert.equal(S.handle.ctx.agents.hookToken(b), want(b));
  assert.notEqual(S.handle.ctx.agents.hookToken(a), S.handle.ctx.agents.hookToken(b));
  assert.notEqual(S.handle.ctx.agents.hookToken(a), TOKEN);
  assert.equal(agentsModule.hookTokenFor(TOKEN, a), want(a));
  assert.notEqual(agentsModule.hookTokenFor('another-token', a), want(a), 'a different backend token gives a different hook token');
});

test('hookAgentFor finds the agent of a token, and nothing for a wrong, empty or non-string one', () => {
  const [a, b] = S.ids;
  const ag = S.handle.ctx.agents;
  assert.equal(ag.hookAgentFor(ag.hookToken(a)), a);
  assert.equal(ag.hookAgentFor(ag.hookToken(b)), b);
  assert.equal(ag.hookAgentFor(TOKEN), null);
  assert.equal(ag.hookAgentFor('garbage'), null);
  assert.equal(ag.hookAgentFor(''), null);
  assert.equal(ag.hookAgentFor(undefined), null);
  assert.equal(ag.hookAgentFor(ag.hookToken(a).slice(0, -1)), null, 'a shorter token');
  assert.equal(ag.hookAgentFor(`${ag.hookToken(a)}0`), null, 'a longer token');
  assert.equal(ag.hookAgentFor(ag.hookToken('a-ffffff')), null, 'the token of an agent that does not exist');
});

test('a hook token works on POST /hook for its own agent: SessionStart saves the session id', async () => {
  const [a] = S.ids;
  const tok = S.handle.ctx.agents.hookToken(a);
  const r = await call('POST', '/hook', { token: tok, body: hookBody(a, 'SessionStart', { session_id: 'sess-from-hook' }) });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal((await agentById(a)).sessionId, 'sess-from-hook');
});

test("a hook token is refused on /hook for another agent's id", async () => {
  const [a, b] = S.ids;
  const tok = S.handle.ctx.agents.hookToken(a);
  const r = await call('POST', '/hook', { token: tok, body: hookBody(b, 'SessionStart', { session_id: 'sess-hijack' }) });
  assert.equal(r.status, 403);
  assert.notEqual((await agentById(b)).sessionId, 'sess-hijack');
  const missing = await call('POST', '/hook', { token: tok, body: { event: 'Stop', payload: {} } });
  assert.equal(missing.status, 403);
  const none = await call('POST', '/hook', { token: tok, body: { event: 'Stop' } });
  assert.equal(none.status, 403);
});

test('a hook token is refused everywhere else: other routes and methods, the query string, and websockets', async () => {
  const [a] = S.ids;
  const tok = S.handle.ctx.agents.hookToken(a);
  for (const [method, p, body] of [
    ['GET', '/api/agents'],
    ['POST', '/api/agents', { project: 'alpha', mode: 'headless', task: 'x' }],
    ['POST', '/api/pm/send', { text: 'hi' }],
    ['GET', '/api/settings'],
    ['GET', '/hook'],
    ['PUT', '/hook', hookBody(a)],
    ['POST', `/api/agents/${a}/send`, { text: 'hi' }],
  ]) {
    const r = await call(method, p, { token: tok, body });
    assert.equal(r.status, 401, `${method} ${p}`);
  }
  assert.equal((await call('POST', '/hook', { token: tok, viaQuery: true, body: hookBody(a) })).status, 401, '?token= on /hook');
  assert.equal((await call('GET', '/api/agents', { token: tok, viaQuery: true })).status, 401, '?token= on a route');

  const outcomes = [];
  for (const url of [`ws://127.0.0.1:${S.port}/ws`, `ws://127.0.0.1:${S.port}/ws?token=${tok}`]) {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${tok}` } });
    outcomes.push(await new Promise((resolve) => {
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('unexpected-response', (req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve('error'));
    }));
  }
  assert.deepEqual(outcomes, [401, 401]);
});

test('a wrong or garbage token is 401 on /hook, and the owner\'s token still works there for any agent', async () => {
  const [a, b] = S.ids;
  assert.equal((await call('POST', '/hook', { token: 'garbage', body: hookBody(a) })).status, 401);
  assert.equal((await call('POST', '/hook', { token: S.handle.ctx.agents.hookToken('a-ffffff'), body: hookBody(a) })).status, 401);
  assert.equal((await call('POST', '/hook', { token: '', body: hookBody(a) })).status, 401);
  const r = await call('POST', '/hook', { token: TOKEN, body: hookBody(b, 'SessionStart', { session_id: 'sess-by-owner' }) });
  assert.equal(r.status, 200);
  assert.equal((await agentById(b)).sessionId, 'sess-by-owner');
  assert.equal((await call('GET', '/api/agents')).status, 200);
});

test('the hook token is the same after a restart, and no log line carries a token', async () => {
  const [a, b] = S.ids;
  const before = [S.handle.ctx.agents.hookToken(a), S.handle.ctx.agents.hookToken(b)];
  await S.handle.close();
  await boot();
  assert.deepEqual([S.handle.ctx.agents.hookToken(a), S.handle.ctx.agents.hookToken(b)], before);
  assert.equal(S.handle.ctx.agents.hookAgentFor(before[0]), a, 'the saved agent is found by its old token');
  const r = await call('POST', '/hook', { token: before[0], body: hookBody(a, 'SessionStart', { session_id: 'sess-after-restart' }) });
  assert.equal(r.status, 200);
  assert.equal((await agentById(a)).sessionId, 'sess-after-restart');
  const logs = S.logs.join('\n');
  for (const secret of [TOKEN, ...before]) assert.equal(logs.includes(secret), false);
});
