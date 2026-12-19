'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for Antigravity CLI (agy) worker agents in server/agents.js, server/tmux.js, and bin/anvil-mcp-agy.js:
// headless (-p --output-format stream-json), headed (tmux with '>' prompt box), follow-ups (--conversation),
// promote, error handling, isolated settings/env, and MCP launcher worker guard. Never runs the real agy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const FAKE_AGY = path.join(__dirname, 'fake', 'agent-agy.js');
const MCP_AGY = path.join(__dirname, '..', 'bin', 'anvil-mcp-agy.js');
const TOKEN = 'testtoken';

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

function tmuxHas(name) {
  return spawnSync('tmux', ['-S', S.sock, 'has-session', '-t', name], { encoding: 'utf8' }).status === 0;
}

function agyRuns() {
  try {
    return fs.readFileSync(S.agyLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-agy-agent-'));
  S.runDir = `/run/anvil-agy-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(S.runDir, { recursive: true, mode: 0o755 });
  S.sock = path.join(S.runDir, 'tmux.sock');
  S.home = path.join(S.root, 'home');
  S.projects = path.join(S.root, 'projects');
  S.alpha = path.join(S.projects, 'alpha');
  S.agyLog = path.join(S.root, 'agy-runs.jsonl');
  S.wrappitList = path.join(S.root, 'wrappit-projects.json');
  fs.mkdirSync(path.join(S.alpha, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(S.alpha, '.wrappit', 'PROJECT.md'), '# Alpha\n\nTest repo.\n');
  fs.writeFileSync(S.wrappitList, JSON.stringify([S.alpha]));
  fs.mkdirSync(S.home, { recursive: true });
  // Pin PM to fake claude so this suite only exercises agy on worker agents.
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
      ANVIL_AGY_BIN: FAKE_AGY,
      ANVIL_FAKE_AGY_LOG: S.agyLog,
      ANVIL_WRAPPIT_PROJECTS: S.wrappitList,
      ANVIL_VOICE: 'off',
      ANVIL_GUEST_PORT: 'off',
    },
    usageSources: {
      claudeCredentials: path.join(S.root, 'no-claude'),
      openrouterKeyFiles: [path.join(S.root, 'no-or')],
      runpodKeyFile: path.join(S.root, 'no-rp'),
      elevenlabsKeyFile: path.join(S.root, 'no-el'),
      opencodeBin: path.join(S.root, 'no-oc'),
      opencodeConfigs: [],
      metaKeyFile: path.join(S.root, 'no-meta'),
      nvidiaSmi: path.join(S.root, 'no-smi'),
      agyBin: FAKE_AGY,
      agyUsageFile: path.join(S.home, 'agy-usage.json'),
    },
    log: () => {},
  });
  S.events = [];
  S.handle.ctx.bus.on('agent.event', (e) => S.events.push(e));
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true });
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true });
});

test('headless agy worker: stream-json, accept-edits, isolated permissions, read_agent, follow-up --conversation, promote', async () => {
  const start = await api('POST', '/api/agents', {
    project: 'alpha',
    mode: 'headless',
    model: 'agy/gemini-4-neon-high',
    task: 'implement widget',
    name: 'neon-headless',
  });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.body.model, 'agy/gemini-4-neon-high');
  assert.equal(start.body.effort, null);
  const id = start.body.id;

  const done = await waitFor('headless agy done', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' ? a : null;
  });
  assert.equal(done.lastMessage, 'agy did: implement widget');
  assert.ok(done.sessionId, 'conversation_id captured from init event');
  assert.ok(S.events.some((e) => e.kind === 'finished' && e.agent.id === id && e.text === 'agy did: implement widget'));

  // Check flags, settings, and env isolation on the first run.
  const first = agyRuns().find((r) => r.opts.print === 'implement widget');
  assert.ok(first, 'fake agy recorded the run');
  assert.equal(first.opts.model, 'gemini-4-neon-high');
  assert.equal(first.opts.mode, 'accept-edits');
  assert.equal(first.opts.outputFormat, 'stream-json');
  assert.equal(first.opts.conversation, undefined);
  assert.equal(first.argv.includes('--effort'), false);
  assert.equal(first.argv.includes('--permission-mode'), false);
  assert.equal(first.settings.agentMode, 'accept-edits');
  assert.equal(first.settings.toolPermission, 'always-proceed');
  assert.equal(first.settings.artifactReviewPolicy, 'always-proceed');
  assert.equal(first.settings.allowNonWorkspaceAccess, false);
  assert.deepEqual(first.settings.trustedWorkspaces, [S.alpha]);
  assert.deepEqual(first.settings.permissions.deny, ['call_mcp_tool', 'list_resources', 'read_resource']);
  assert.equal(first.env.ANVIL_AGENT_ID, id);
  assert.equal(first.env.ANVIL_NO_MCP, '1');
  assert.equal(first.env.ANVIL_TOKEN, undefined);
  assert.equal(first.env.ANVIL_URL, undefined);
  assert.equal(first.env.ANVIL_HOME, undefined);

  // read_agent formats tool calls and streamed response text from agy stream-json.
  const read = await api('GET', `/api/agents/${id}/read`);
  assert.equal(read.status, 200);
  assert.match(read.body.screen, /tool: run_command/);
  assert.match(read.body.screen, /agy did: implement widget/);

  // setEffort is refused for agy models.
  const badEffort = await api('POST', `/api/agents/${id}/effort`, { effort: 'high' });
  assert.equal(badEffort.status, 400);
  assert.match(badEffort.body.error, /agy models take no effort/);

  // Follow-up send resumes with --conversation (even when message starts with '-').
  const follow = await api('POST', `/api/agents/${id}/send`, { text: '- also add tests' });
  assert.equal(follow.status, 200, follow.text);
  const done2 = await waitFor('follow-up agy done', async () => {
    const a = await agentById(id);
    return a && a.status === 'done' && a.lastMessage === 'agy did: - also add tests' ? a : null;
  });
  assert.equal(done2.sessionId, done.sessionId);
  const second = agyRuns().find((r) => r.opts.print === '- also add tests');
  assert.equal(second.opts.conversation, done.sessionId);
  assert.equal(second.opts.mode, 'accept-edits');

  // Promote opens a headed tmux session resuming the same agy conversation.
  const promoted = await api('POST', `/api/agents/${id}/promote`);
  assert.equal(promoted.status, 200, promoted.text);
  assert.equal(promoted.body.mode, 'headed');
  assert.ok(tmuxHas(`anvil-${id}`));
  const promoRun = await waitFor('promote run logged', () => agyRuns().find((r) => r.opts.conversation === done.sessionId && r.opts.print === undefined));
  assert.equal(promoRun.opts.model, 'gemini-4-neon-high');
  assert.equal(promoRun.opts.mode, 'accept-edits');
  assert.equal(promoRun.env.ANVIL_NO_MCP, '1');
  assert.equal(promoRun.env.ANVIL_TOKEN, '');
  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('promoted agy tmux gone', () => !tmuxHas(`anvil-${id}`), 5000);
});

test('headless agy worker: FAILED result, error event, crash, and empty agy/ model validation', async () => {
  const empty = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'agy/', task: 'x' });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error, /empty/);

  const failRes = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'agy/gemini-4-neon-medium', task: 'FAIL_RESULT' });
  assert.equal(failRes.status, 200);
  const failed = await waitFor('FAILED result', async () => {
    const a = await agentById(failRes.body.id);
    return a && a.status === 'error' ? a : null;
  });
  assert.equal(failed.lastMessage, 'quota exhausted');

  const errEv = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'agy/gemini-4-neon-medium', task: 'ERROR_EVENT' });
  const errored = await waitFor('error event', async () => {
    const a = await agentById(errEv.body.id);
    return a && a.status === 'error' ? a : null;
  });
  assert.equal(errored.lastMessage, 'stream exploded');

  const crash = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'agy/gemini-4-neon-medium', task: 'CRASH' });
  const crashed = await waitFor('crash error', async () => {
    const a = await agentById(crash.body.id);
    return a && a.status === 'error' ? a : null;
  });
  assert.equal(crashed.lastMessage, 'agy boom');

  // Verify the earlier headless Neon turns were recorded into /api/usage and agy-usage.json, and a 429 run records the reset time.
  const beforeQuota = await api('GET', '/api/usage');
  assert.equal(beforeQuota.status, 200);
  const gemBefore = beforeQuota.body.providers.find((p) => p.id === 'gemini');
  assert.ok(gemBefore && gemBefore.agy, 'gemini segment returned by /api/usage');
  assert.equal(gemBefore.agy.w5h.tokens, 330, 'two headless agy turns (165 tokens each)');
  assert.equal(gemBefore.agy.w5h.turns, 2);
  assert.equal(gemBefore.agy.families.find((f) => f.id === 'neon').w5h.tokens, 330);
  assert.equal(gemBefore.agy.resetsAt, null);

  const q429 = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'agy/gemini-4-neon-medium', task: 'QUOTA_429' });
  assert.equal(q429.status, 200);
  await waitFor('QUOTA_429 error', async () => {
    const a = await agentById(q429.body.id);
    return a && a.status === 'error' ? a : null;
  });
  const afterQuota = await api('GET', '/api/usage');
  const gemAfter = afterQuota.body.providers.find((p) => p.id === 'gemini');
  assert.ok(gemAfter.agy.resetsAt, '429 quota reset recorded from headless agy worker');
  assert.equal(gemAfter.agy.quotaFamily, 'Neon');
  assert.equal(fs.existsSync(path.join(S.home, 'agy-usage.json')), true, 'agy-usage.json written in ANVIL_HOME');
});

test('headed agy worker: tmux startup with -i, prompt box sendText, read_agent, stop, alongside claude', async () => {
  const start = await api('POST', '/api/agents', {
    project: 'alpha',
    mode: 'headed',
    model: 'agy/gemini-4-neon-medium',
    task: 'check status',
    name: 'neon-headed',
  });
  assert.equal(start.status, 200, start.text);
  const id = start.body.id;
  assert.equal(start.body.mode, 'headed');
  assert.equal(start.body.status, 'working');
  assert.ok(tmuxHas(`anvil-${id}`));

  const launch = await waitFor('headed agy launch logged', () => agyRuns().find((r) => r.opts.initial === 'check status'));
  assert.equal(launch.opts.model, 'gemini-4-neon-medium');
  assert.equal(launch.opts.mode, 'accept-edits');
  assert.equal(launch.settings.allowNonWorkspaceAccess, false);
  assert.equal(launch.env.ANVIL_AGENT_ID, id);
  assert.equal(launch.env.ANVIL_NO_MCP, '1');
  assert.equal(launch.env.ANVIL_TOKEN, '');
  assert.equal(launch.env.ANVIL_URL, '');

  // Wait until the fake agy TUI has drawn its initial reply and empty accept-edits prompt box.
  await waitFor('headed agy screen ready', async () => {
    const r = await api('GET', `/api/agents/${id}/read`);
    return r.body.screen.includes('agy tui reply: check status') && r.body.screen.includes('Accept-edits mode:');
  });

  // Follow-up sendText pastes into the '>' box and verifies it returns to the empty hint after Enter.
  const sent = await api('POST', `/api/agents/${id}/send`, { text: 'now run tests' });
  assert.equal(sent.status, 200, sent.text);
  const read = await waitFor('headed agy follow-up reply', async () => {
    const r = await api('GET', `/api/agents/${id}/read`);
    return r.body.screen.includes('agy tui reply: now run tests') ? r.body : null;
  });
  assert.match(read.screen, /Accept-edits mode:/);

  // A Claude worker still works alongside agy in the same server.
  const claude = await api('POST', '/api/agents', { project: 'alpha', mode: 'headless', model: 'claude-sonnet-5-5', task: 'claude check' });
  assert.equal(claude.status, 200, claude.text);
  const claudeDone = await waitFor('claude alongside agy', async () => {
    const a = await agentById(claude.body.id);
    return a && a.status === 'done' ? a : null;
  });
  assert.equal(claudeDone.lastMessage, 'Did: claude check');

  await api('POST', `/api/agents/${id}/stop`);
  await waitFor('headed agy tmux gone', () => !tmuxHas(`anvil-${id}`), 5000);
});

test('bin/anvil-mcp-agy.js refuses to start for worker agents (ANVIL_NO_MCP=1 or ANVIL_AGENT_ID)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mcp-guard-'));
  try {
    // Write a valid mcp.json so the launcher would otherwise try to spawn bin/anvil-mcp.
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
      mcpServers: { anvil: { env: { ANVIL_URL: 'http://127.0.0.1:1', ANVIL_TOKEN: 'secret' } } },
    }));
    const noMcp = spawnSync(process.execPath, [MCP_AGY], {
      env: { ...process.env, ANVIL_HOME: dir, ANVIL_NO_MCP: '1' },
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(noMcp.status, 1);
    assert.equal(noMcp.stdout, '');

    const worker = spawnSync(process.execPath, [MCP_AGY], {
      env: { ...process.env, ANVIL_HOME: dir, ANVIL_AGENT_ID: 'a-123456' },
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(worker.status, 1);
    assert.equal(worker.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
