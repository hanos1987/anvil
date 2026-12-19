'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Usage meter tests: a fake provider API on a local port, temp key files, and a fake nvidia-smi.
// Nothing here reads the real key files or reaches a real API.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');

const usage = require('../server/usage.js');

const REPO = path.resolve(__dirname, '..');
const TOKEN = 'usage-test-token';
const CLAUDE_TOKEN = 'sk-ant-oat-SECRET-claude-1';
const OR_KEY = 'sk-or-SECRET-openrouter-1';
const OR_BAD = 'sk-or-SECRET-openrouter-bad';
const RP_KEY = ['rp', 'SECRET', 'runpod', '1'].join('-');
const EL_KEY = ['el', 'SECRET', 'elevenlabs', '1'].join('-');
const EL_BAD = 'el-SECRET-elevenlabs-bad';
const META_SECRET = 'meta-SECRET-file-content';
const CODEX_SECRET = 'acct-SECRET-codex-9';
const SECRETS = [CLAUDE_TOKEN, OR_KEY, OR_BAD, RP_KEY, EL_KEY, EL_BAD, META_SECRET, CODEX_SECRET];
const FAKE_CODEX = path.join(REPO, 'test', 'fake', 'codex-appserver.js');
const FAKE_AGY_USAGE = path.join(REPO, 'test', 'fake', 'agy-usage.js');

const S = { logs: [], meters: [] }; // state shared by the tests, in order

// The Claude usage reply the fake server gives by default.
const CLAUDE_BODY = {
  limits: [
    { kind: 'session', percent: 42, severity: 'warning', resets_at: '2026-10-27T18:00:00Z', scope: null },
    { kind: 'weekly_all', percent: 17, severity: 'normal', resets_at: '2026-11-01T09:00:00Z', scope: null },
    { kind: 'weekly_scoped', percent: 60, severity: 'normal', resets_at: '2026-11-01T09:00:00Z', scope: { model: { display_name: 'Opus' } } },
    { kind: 'something_new', percent: 1, severity: 'normal', resets_at: null, scope: null },
  ],
};

// The fake provider state. Tests change it to make a provider answer differently, then call resetFake().
const fake = { seen: [], claude: { status: 200, body: CLAUDE_BODY, headers: {} }, runpodErrors: false, elevenlabs: null };

// The ElevenLabs subscription reply the fake server gives by default: 8589 of 40000 characters used.
const ELEVEN_BODY = { character_count: 8589, character_limit: 40000 };

function resetFake() {
  fake.seen = [];
  fake.claude = { status: 200, body: CLAUDE_BODY, headers: {} };
  fake.runpodErrors = false;
  fake.elevenlabs = { status: 200, body: ELEVEN_BODY };
}

// One fake server answers every provider and the local model port. It records the auth header it was sent.
function handle(req, res, raw) {
  const auth = req.headers.authorization || '';
  fake.seen.push({ url: req.url, auth, beta: req.headers['anthropic-beta'] || '', raw });
  const send = (status, obj, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(obj));
  };
  if (req.url === '/api/oauth/usage') {
    if (fake.claude.status !== 200) return send(fake.claude.status, { error: 'down' }, fake.claude.headers);
    if (auth !== `Bearer ${CLAUDE_TOKEN}`) return send(401, { error: 'bad token' });
    return send(200, fake.claude.body);
  }
  if (req.url === '/api/v1/key') {
    if (auth !== `Bearer ${OR_KEY}`) return send(401, { error: 'no key' });
    return send(200, { data: { usage: 3.5, limit: 10, limit_remaining: 6.5 } });
  }
  if (req.url === '/api/v1/credits') {
    if (auth !== `Bearer ${OR_KEY}`) return send(401, { error: 'no key' });
    return send(200, { data: { total_credits: 20, total_usage: 3.5 } });
  }
  if (req.url === '/graphql') {
    if (auth !== `Bearer ${RP_KEY}`) return send(401, { error: 'no key' });
    if (fake.runpodErrors) return send(200, { errors: [{ message: 'boom' }] });
    return send(200, { data: { myself: { clientBalance: 12.5, currentSpendPerHr: 0.44, spendLimit: 5 } } });
  }
  if (req.url === '/v1/user/subscription') {
    if (req.headers['xi-api-key'] !== EL_KEY) return send(401, { detail: 'bad key' });
    return send(fake.elevenlabs.status, fake.elevenlabs.body);
  }
  if (req.url === '/v1/models') return send(200, { object: 'list', data: [] });
  return send(404, { error: 'not found' });
}

// A free TCP port on 127.0.0.1 that nothing listens on.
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

// Writes a fake file into the temp folder and returns its path.
function write(name, text, mode) {
  const file = path.join(S.dir, name);
  fs.writeFileSync(file, text);
  if (mode) fs.chmodSync(file, mode);
  return file;
}

// The key files, config and fake nvidia-smi the meter reads. Tests override single fields through sources().
before(async () => {
  S.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-usage-'));
  S.server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => handle(req, res, raw));
  });
  await new Promise((resolve) => S.server.listen(0, '127.0.0.1', resolve));
  S.port = S.server.address().port;
  S.base = `http://127.0.0.1:${S.port}`;
  S.downPort = await freePort();

  const credentials = (subscriptionType, rateLimitTier) => JSON.stringify({
    claudeAiOauth: { accessToken: CLAUDE_TOKEN, subscriptionType, rateLimitTier },
  });
  S.files = {
    claude: write('claude-credentials.json', credentials('max', 'default_claude_max_20x')),
    claudePro: write('claude-credentials-pro.json', credentials('pro', 'default_claude_pro')),
    openrouter: write('openrouter_key', `  ${OR_KEY}\n`),
    openrouterBad: write('openrouter_bad_key', `${OR_BAD}\n`),
    runpod: write('runpod_key', `${RP_KEY}\n`),
    elevenlabs: write('elevenlabs_key', `${EL_KEY}\n`),
    elevenlabsBad: write('elevenlabs_bad_key', `${EL_BAD}\n`),
    meta: write('meta-api-key', META_SECRET),
    opencode: write('opencode', '#!/bin/sh\n', 0o755),
    agy: write('agy', '#!/bin/sh\n', 0o755),
    agyUsage: path.join(S.dir, 'agy-usage.json'),
    nvidiaSmi: write(
      'nvidia-smi',
      [
        '#!/bin/sh',
        'echo "0, NVIDIA GeForce RTX 3090, 00000000:01:00.0, 37, 1234, 24576"',
        'echo "1, NVIDIA GeForce RTX 3090, 00000000:02:00.0, 0, 0, 24576"',
        '',
      ].join('\n'),
      0o755,
    ),
    // The up port appears twice (two spellings of localhost) and must be listed once.
    opencodeConfig: write(
      'opencode.json',
      JSON.stringify({
        provider: {
          a: { options: { baseURL: `http://127.0.0.1:${S.port}/v1` } },
          b: { options: { baseURL: `http://localhost:${S.port}/v1` } },
          c: { options: { baseURL: `http://127.0.0.1:${S.downPort}/v1` } },
          remote: { options: { baseURL: 'https://api.example.com/v1' } },
        },
      }),
    ),
  };
});

after(async () => {
  for (const u of S.meters) u.stop();
  if (S.backend) await S.backend.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.server) await new Promise((resolve) => S.server.close(() => resolve()));
  if (S.dir) fs.rmSync(S.dir, { recursive: true, force: true });
});

// The settings for one meter. Every provider points at the fake server and the temp files, unless a test overrides it.
function sources(extra = {}) {
  return {
    claudeCredentials: S.files.claude,
    claude2Credentials: path.join(S.dir, 'no-claude2', '.credentials.json'), // never the real second account
    anthropicBase: S.base,
    agyBin: S.files.agy,
    agyUsageFile: S.files.agyUsage,
    codexBin: path.join(S.dir, 'no-codex'), // no Codex unless a test points at the fake
    codexHome: S.dir,
    openrouterKeyFiles: [S.files.openrouter],
    openrouterBase: S.base,
    runpodKeyFile: S.files.runpod,
    runpodUrl: `${S.base}/graphql`,
    elevenlabsKeyFile: S.files.elevenlabs,
    elevenlabsBase: S.base,
    opencodeBin: S.files.opencode,
    opencodeConfigs: [S.files.opencodeConfig],
    metaKeyFile: S.files.meta,
    nvidiaSmi: S.files.nvidiaSmi,
    localHost: '127.0.0.1',
    ...extra,
  };
}

// A context with no environment, so the OpenRouter fallback never reads the developer's shell.
function ctxFor() {
  return { bus: new EventEmitter(), config: { env: {} }, log: (msg) => S.logs.push(String(msg)) };
}

// Makes a meter whose fake codex and agy binaries read their mode from `env`, and waits for the first pass.
async function meterEnv(env, extra = {}) {
  const u = usage.create({ ...ctxFor(), config: { env } }, sources(extra));
  S.meters.push(u);
  await u.refresh();
  return u;
}

// Makes a meter and waits for the first pass of every provider. refresh() does that: it waits for the running passes.
async function meter(extra = {}) {
  const u = usage.create(ctxFor(), sources(extra));
  S.meters.push(u);
  await u.refresh();
  return u;
}

// The segment for one provider, or undefined when it is left out.
const pv = (snap, id) => snap.providers.find((p) => p.id === id);

// The output (snapshot JSON and logs) must never hold a key or a key file's content.
function assertNoSecrets(value) {
  const text = JSON.stringify(value) + S.logs.join('\n');
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, 'a secret reached the output');
}

test('claude: windows and plan come from the limits list, with the token in the header', async () => {
  resetFake();
  const u = await meter();
  const snap = u.snapshot();
  const c = pv(snap, 'claude');
  assert.equal(c.name, 'Claude');
  assert.equal(c.kind, 'subscription');
  assert.equal(c.state, 'ok');
  assert.equal(c.plan, 'Max 20x');
  assert.equal(c.error, null);
  assert.equal(c.intervalMs, 5 * 60000);
  // The unknown kind is left out. The scoped weekly window is named after its model.
  assert.deepEqual(c.windows.map((w) => w.label), ['5h', '7d', '7d Opus']);
  assert.deepEqual(c.windows[0], { label: '5h', percent: 42, resetsAt: '2026-10-27T18:00:00.000Z', severity: 'warning' });
  assert.deepEqual(c.windows[1], { label: '7d', percent: 17, resetsAt: '2026-11-01T09:00:00.000Z', severity: 'normal' });
  assert.equal(c.windows[2].percent, 60);
  assert.ok(c.fetchedAt);
  const sent = fake.seen.find((s) => s.url === '/api/oauth/usage');
  assert.equal(sent.auth, `Bearer ${CLAUDE_TOKEN}`);
  assert.equal(sent.beta, 'oauth-2025-04-20');
  assertNoSecrets(snap);
});

test('claude: an older reply shape (five_hour and seven_day) and the Pro plan name', async () => {
  resetFake();
  fake.claude.body = {
    five_hour: { utilization: 10, resets_at: '2026-10-27T18:00:00Z' },
    seven_day: { utilization: 5, resets_at: null },
  };
  const u = await meter({ claudeCredentials: S.files.claudePro });
  const c = pv(u.snapshot(), 'claude');
  assert.equal(c.plan, 'Pro');
  assert.deepEqual(c.windows.map((w) => [w.label, w.percent, w.severity]), [['5h', 10, null], ['7d', 5, null]]);
  resetFake();
});

test('openrouter: money from the key and credits calls', async () => {
  resetFake();
  const u = await meter();
  const o = pv(u.snapshot(), 'openrouter');
  assert.equal(o.kind, 'credits');
  assert.equal(o.state, 'ok');
  assert.deepEqual(o.money, { used: 3.5, limit: 10, balance: 16.5, perHour: null, currency: 'USD' });
  assertNoSecrets(u.snapshot());
});

test('openrouter: a rejected key is an error, and the key never shows', async () => {
  resetFake();
  const u = await meter({ openrouterKeyFiles: [S.files.openrouterBad] });
  const snap = u.snapshot();
  const o = pv(snap, 'openrouter');
  assert.equal(o.state, 'error');
  assert.equal(o.error, 'key rejected (HTTP 401)');
  assert.ok(o.error.includes('HTTP 401'));
  assert.equal(o.money, null);
  assertNoSecrets(snap);
});

test('runpod: balance, hourly spend and the spend cap note; a GraphQL error is a bad reply', async () => {
  resetFake();
  const u = await meter();
  const r = pv(u.snapshot(), 'runpod');
  assert.equal(r.state, 'ok');
  assert.deepEqual(r.money, { balance: 12.5, perHour: 0.44, limit: null, currency: 'USD' });
  assert.equal(r.note, 'spend cap $5/h');
  assert.ok(fake.seen.some((s) => s.url === '/graphql' && s.auth === `Bearer ${RP_KEY}`));

  fake.runpodErrors = true;
  const bad = await meter();
  const rb = pv(bad.snapshot(), 'runpod');
  assert.equal(rb.state, 'error');
  assert.equal(rb.error, 'bad reply');
  assertNoSecrets(bad.snapshot());
  resetFake();
});

test('elevenlabs: characters used and left, from the subscription call with the key in its header', async () => {
  resetFake();
  const u = await meter();
  const e = pv(u.snapshot(), 'elevenlabs');
  assert.equal(e.name, 'ElevenLabs');
  assert.equal(e.kind, 'credits');
  assert.equal(e.state, 'ok');
  assert.equal(e.error, null);
  assert.deepEqual(e.money, { used: 8589, limit: 40000, balance: 31411, perHour: null, currency: 'credits' });
  assert.equal(e.intervalMs, 15 * 60000);
  assert.ok(fake.seen.some((s) => s.url === '/v1/user/subscription'));
  assertNoSecrets(u.snapshot());
  resetFake();
});

test('elevenlabs: a rejected key is an error with the short message, and the key never shows', async () => {
  resetFake();
  const u = await meter({ elevenlabsKeyFile: S.files.elevenlabsBad });
  const snap = u.snapshot();
  const e = pv(snap, 'elevenlabs');
  assert.equal(e.state, 'error');
  assert.equal(e.error, 'key rejected (HTTP 401)');
  assert.equal(e.money, null);
  assertNoSecrets(snap);
  resetFake();
});

test('elevenlabs: a reply without the character counts is a bad reply', async () => {
  resetFake();
  fake.elevenlabs.body = { character_count: 8589 };
  const u = await meter();
  const e = pv(u.snapshot(), 'elevenlabs');
  assert.equal(e.state, 'error');
  assert.equal(e.error, 'bad reply');
  assertNoSecrets(u.snapshot());
  resetFake();
});

test('elevenlabs: no key file, no provider in the snapshot and no call made', async () => {
  resetFake();
  const u = await meter({ elevenlabsKeyFile: path.join(S.dir, 'no-elevenlabs.key') });
  assert.equal(pv(u.snapshot(), 'elevenlabs'), undefined);
  assert.equal(fake.seen.some((s) => s.url === '/v1/user/subscription'), false);
});

test('a provider that fails after a success goes stale and keeps its last numbers', async (t) => {
  resetFake();
  const u = await meter();
  const before = pv(u.snapshot(), 'claude');
  assert.equal(before.state, 'ok');

  fake.claude.status = 500;
  // refresh() skips a provider that ran under 15 seconds ago, so move the clock on.
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + 20000);
  const snap = await u.refresh();
  const c = pv(snap, 'claude');
  assert.equal(c.state, 'stale');
  assert.equal(c.error, 'HTTP 500');
  assert.deepEqual(c.windows, before.windows);
  assert.equal(c.plan, 'Max 20x');
  assert.equal(c.fetchedAt, before.fetchedAt);
  assert.notEqual(c.checkedAt, before.checkedAt);
  assertNoSecrets(snap);
  resetFake();
});

test('refresh() skips a provider that ran less than 15 seconds ago', async () => {
  resetFake();
  const u = await meter();
  const sent = fake.seen.length;
  await u.refresh();
  assert.equal(fake.seen.length, sent, 'no provider was asked again');
});

test('deepseek and nemotron show when opencode is there, meta when its key file exists, and none of them fetch', async () => {
  resetFake();
  const u = await meter();
  const snap = u.snapshot();
  const d = pv(snap, 'deepseek');
  assert.equal(d.kind, 'free');
  assert.equal(d.state, 'no-api');
  assert.equal(d.note, 'opencode free tier · no usage API');
  assert.equal(pv(snap, 'nemotron').state, 'no-api');
  const m = pv(snap, 'meta');
  assert.equal(m.kind, 'credits');
  assert.equal(m.state, 'no-api');
  assert.equal(m.note, 'no usage API');
  assert.ok(m.checkedAt);
  // The meta key file is only checked for existence: its content is never sent or shown.
  assertNoSecrets(snap);
});

test('a provider with no key or tool is left out', async () => {
  resetFake();
  const u = await meter({
    claudeCredentials: path.join(S.dir, 'no-claude.json'),
    agyBin: path.join(S.dir, 'no-agy'),
    agyUsageFile: path.join(S.dir, 'no-agy-usage.json'),
    openrouterKeyFiles: [path.join(S.dir, 'no-openrouter')],
    runpodKeyFile: path.join(S.dir, 'no-runpod'),
    elevenlabsKeyFile: path.join(S.dir, 'no-elevenlabs'),
    opencodeBin: path.join(S.dir, 'no-opencode'),
    metaKeyFile: path.join(S.dir, 'no-meta'),
  });
  const snap = u.snapshot();
  assert.deepEqual(snap.providers.map((p) => p.id), ['local']);
  assert.equal(pv(snap, 'claude'), undefined);
  assert.equal(pv(snap, 'gemini'), undefined);
  assert.equal(pv(snap, 'openrouter'), undefined);
  assert.equal(pv(snap, 'runpod'), undefined);
  assert.equal(pv(snap, 'elevenlabs'), undefined);
  assert.equal(pv(snap, 'deepseek'), undefined);
  assert.equal(pv(snap, 'meta'), undefined);
});

test('gemini: agyFamily classifies Neon, Carbon and other agy model ids cleanly', () => {
  assert.deepEqual(usage.agyFamily('agy/gemini-4-neon-high'), { id: 'neon', label: 'Neon' });
  assert.deepEqual(usage.agyFamily('gemini-pro-orchestrator-neon'), { id: 'neon', label: 'Neon' });
  assert.deepEqual(usage.agyFamily('agy/gemini-4-carbon-medium'), { id: 'carbon', label: 'Carbon' });
  assert.deepEqual(usage.agyFamily('gemini-pro-orchestrator'), { id: 'carbon', label: 'Carbon' });
  assert.deepEqual(usage.agyFamily('agy/gemini-4-argon-high'), { id: 'argon', label: 'Argon' });
  assert.deepEqual(usage.agyFamily('agy/gemini-4-hydrogen-low'), { id: 'hydrogen', label: 'Hydrogen' });
  assert.deepEqual(usage.agyFamily('agy/gemini-3.8-flash-medium'), { id: 'flash', label: 'Flash' });
  assert.deepEqual(usage.agyFamily('agy/gpt-oss-120b-medium'), { id: 'other', label: 'Other' });
});

test('gemini: parseAgyQuotaReset parses ISO timestamps, Go durations, Retry-After and structured fields, ignoring non-quota errors', () => {
  const now = Date.parse('2026-12-01T15:00:00.000Z');
  const isoHit = usage.parseAgyQuotaReset('HTTP 429 RESOURCE_EXHAUSTED: resets at 2026-12-01T18:30:00Z', now);
  assert.deepEqual(isoHit, { resetsAt: '2026-12-01T18:30:00.000Z', reason: 'Quota exceeded (429)' });

  const goDur = usage.parseAgyQuotaReset('Error 429: Your quota will reset after 3h42m15s', now);
  assert.equal(goDur.resetsAt, new Date(now + (3 * 3600 + 42 * 60 + 15) * 1000).toISOString());

  const words = usage.parseAgyQuotaReset('Rate limit reached. Try again in 45 minutes.', now);
  assert.equal(words.resetsAt, new Date(now + 45 * 60000).toISOString());

  const retrySec = usage.parseAgyQuotaReset('429 Too Many Requests\nRetry-After: 1800', now);
  assert.equal(retrySec.resetsAt, new Date(now + 1800 * 1000).toISOString());

  const structured = usage.parseAgyQuotaReset({ payload: { quotaResetDelay: '2h15m' } }, now);
  assert.equal(structured.resetsAt, new Date(now + (2 * 3600 + 15 * 60) * 1000).toISOString());

  // Non-quota errors and past timestamps must not produce a fake reset timer.
  assert.equal(usage.parseAgyQuotaReset('syntax error at 2026-12-01T18:30:00Z', now), null);
  assert.equal(usage.parseAgyQuotaReset('HTTP 429 quota exhausted, resets at 2026-12-01T14:00:00Z', now), null);
});

test('gemini: persists turns atomically, aggregates rolling 5h/7d windows per family, and tracks/clears 429 resets', async () => {
  resetFake();
  const agyFile = path.join(S.dir, 'agy-usage-rolling.json');
  const now = Date.now();
  const H = 3600000;
  // Seed one event older than 7d (ignored), one 2d ago (7d only), and one 1h ago (both 5h and 7d).
  fs.writeFileSync(agyFile, JSON.stringify({
    version: 1,
    events: [
      { ts: new Date(now - 8 * 24 * H).toISOString(), source: 'pm', model: 'gemini-4-carbon-medium', family: 'carbon', inputTokens: 9000, outputTokens: 1000, totalTokens: 10000, turns: 5 },
      { ts: new Date(now - 48 * H).toISOString(), source: 'agent', model: 'gemini-4-neon-high', family: 'neon', inputTokens: 3000, outputTokens: 1000, totalTokens: 4000, turns: 2 },
      { ts: new Date(now - 1 * H).toISOString(), source: 'pm', model: 'gemini-4-carbon-medium', family: 'carbon', inputTokens: 800, outputTokens: 200, totalTokens: 1000, turns: 1 },
    ],
    quotas: {},
  }));

  const events = [];
  const ctx = ctxFor();
  ctx.bus.on('usage', (snap) => events.push(snap));
  const u = usage.create(ctx, sources({ agyUsageFile: agyFile }));
  S.meters.push(u);
  await u.refresh();

  let g = pv(u.snapshot(), 'gemini');
  assert.equal(g.name, 'Gemini');
  assert.equal(g.plan, 'Antigravity');
  assert.equal(g.state, 'ok');
  assert.deepEqual(g.agy.w5h, { tokens: 1000, inputTokens: 800, outputTokens: 200, turns: 1 });
  assert.deepEqual(g.agy.w7d, { tokens: 5000, inputTokens: 3800, outputTokens: 1200, turns: 3 });
  assert.equal(g.agy.resetsAt, null);

  // Record a new Neon worker turn and verify immediate bus emission + persistence on disk.
  const beforeBus = events.length;
  u.recordAgyTurn({ model: 'agy/gemini-4-neon-high', source: 'agent', usage: { input_tokens: 1500, output_tokens: 500, total_tokens: 2000 }, numTurns: 2 });
  assert.ok(events.length > beforeBus, 'recording a turn emits a usage update on ctx.bus');
  g = pv(u.snapshot(), 'gemini');
  assert.equal(g.agy.w5h.tokens, 3000);
  assert.equal(g.agy.w5h.turns, 3);
  assert.equal(g.agy.w7d.tokens, 7000);
  assert.equal(g.agy.w7d.turns, 5);
  const neon = g.agy.families.find((f) => f.id === 'neon');
  const carbon = g.agy.families.find((f) => f.id === 'carbon');
  assert.deepEqual(neon.w5h, { tokens: 2000, turns: 2 });
  assert.deepEqual(neon.w7d, { tokens: 6000, turns: 4 });
  assert.deepEqual(carbon.w5h, { tokens: 1000, turns: 1 });
  assert.deepEqual(carbon.w7d, { tokens: 1000, turns: 1 });

  // Record a 429 quota reset for Neon; it persists and shows as active reset.
  const q = u.recordAgyError({
    model: 'agy/gemini-4-neon-high',
    source: 'agent',
    stderr: 'HTTP 429 RESOURCE_EXHAUSTED: Your quota will reset after 2h30m',
  });
  assert.ok(q && q.resetsAt);
  g = pv(u.snapshot(), 'gemini');
  assert.equal(g.agy.resetsAt, q.resetsAt);
  assert.equal(g.agy.quotaFamily, 'Neon');

  // A fresh meter reading the same file sees the persisted events and active quota reset.
  const u2 = await meter({ agyUsageFile: agyFile });
  const g2 = pv(u2.snapshot(), 'gemini');
  assert.equal(g2.agy.w7d.tokens, 7000);
  assert.equal(g2.agy.resetsAt, q.resetsAt);
  assert.equal(g2.agy.quotaFamily, 'Neon');

  // A successful turn in Neon clears Neon's active 429 reset.
  u2.recordAgyTurn({ model: 'agy/gemini-4-neon-high', source: 'pm', usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 }, numTurns: 1 });
  assert.equal(pv(u2.snapshot(), 'gemini').agy.resetsAt, null);
  assertNoSecrets(u2.snapshot());
});

test('gemini: recovers cleanly when agy-usage.json is corrupt', async () => {
  resetFake();
  const corruptFile = path.join(S.dir, 'agy-usage-corrupt.json');
  fs.writeFileSync(corruptFile, '{not valid json');
  const u = await meter({ agyUsageFile: corruptFile });
  const g = pv(u.snapshot(), 'gemini');
  assert.equal(g.state, 'ok');
  assert.equal(g.agy.w5h.tokens, 0);
  assert.equal(g.agy.w7d.tokens, 0);
});

test('local: ports up and down from the opencode configs, and the GPUs from nvidia-smi', async () => {
  resetFake();
  const u = await meter();
  const l = pv(u.snapshot(), 'local');
  assert.equal(l.kind, 'local');
  assert.equal(l.state, 'ok');
  assert.equal(l.note, 'free');
  const ports = [S.port, S.downPort].sort((a, b) => a - b);
  assert.deepEqual(l.local.servers, ports.map((port) => ({ port, up: port === S.port })));
  assert.deepEqual(l.local.gpus, [
    { index: 0, name: 'NVIDIA GeForce RTX 3090', busId: '00000000:01:00.0', util: 37, memUsedMiB: 1234, memTotalMiB: 24576 },
    { index: 1, name: 'NVIDIA GeForce RTX 3090', busId: '00000000:02:00.0', util: 0, memUsedMiB: 0, memTotalMiB: 24576 },
  ]);
  assert.equal(fake.seen.some((s) => s.url === '/v1/models'), true);
});

test('local is left out when there is no port and no GPU', async () => {
  resetFake();
  const u = await meter({ opencodeConfigs: [path.join(S.dir, 'none.json')], nvidiaSmi: path.join(S.dir, 'no-smi') });
  assert.equal(pv(u.snapshot(), 'local'), undefined);
});

test('codex: the rate limits come from the app-server, and the account id is never kept', async () => {
  resetFake();
  const log = path.join(S.dir, 'codex-run.log');
  const home = path.join(S.dir, 'codex-home');
  fs.mkdirSync(home, { recursive: true });
  const u = await meterEnv({ CODEX_FAKE_LOG: log }, { codexBin: FAKE_CODEX, codexHome: home });
  const snap = u.snapshot();
  const c = pv(snap, 'codex');
  assert.equal(c.name, 'Codex');
  assert.equal(c.kind, 'subscription');
  assert.equal(c.state, 'ok');
  assert.equal(c.plan, 'pro');
  assert.equal(c.limited, false);
  assert.equal(c.intervalMs, 5 * 60000);
  assert.deepEqual(c.windows, [
    { label: '5h', percent: 12, resetsAt: new Date(1790000000 * 1000).toISOString(), severity: null },
    { label: '7d', percent: 3, resetsAt: new Date(1790500000 * 1000).toISOString(), severity: null },
  ]);
  // The strip order: Claude first, then Codex, then Gemini.
  assert.deepEqual(snap.providers.map((p) => p.id).slice(0, 3), ['claude', 'codex', 'gemini']);
  // The CLI was started as `app-server` with the CODEX_HOME from the sources.
  const run = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[0]);
  assert.deepEqual(run, { argv: ['app-server'], home });
  assertNoSecrets(snap);
});

test('codex: a reached limit sets the limited flag', async () => {
  resetFake();
  const u = await meterEnv({ CODEX_FAKE_MODE: 'limited' }, { codexBin: FAKE_CODEX });
  const c = pv(u.snapshot(), 'codex');
  assert.equal(c.state, 'ok');
  assert.equal(c.limited, true);
  assert.equal(c.windows[0].percent, 100);
  assert.equal(c.windows[1].percent, 64);
  assertNoSecrets(u.snapshot());
});

test('codex: a missing binary or home leaves the provider out', async () => {
  resetFake();
  const noBin = await meter();
  assert.equal(pv(noBin.snapshot(), 'codex'), undefined);
  const noHome = await meter({ codexBin: FAKE_CODEX, codexHome: path.join(S.dir, 'no-codex-home') });
  assert.equal(pv(noHome.snapshot(), 'codex'), undefined);
});

test('codex: garbage, an error reply, an early exit and a hang show as an error without secrets', async () => {
  resetFake();
  const cases = [['garbage', 'timeout'], ['error', 'codex error'], ['exit', 'codex exited'], ['hang', 'timeout']];
  for (const [mode, expected] of cases) {
    const u = await meterEnv({ CODEX_FAKE_MODE: mode }, { codexBin: FAKE_CODEX, codexTimeoutMs: 400 });
    const c = pv(u.snapshot(), 'codex');
    assert.equal(c.state, 'error', mode);
    assert.equal(c.error, expected, mode);
    assert.deepEqual(c.windows, [], mode);
    assertNoSecrets(u.snapshot());
  }
});

test('gemini: the real quota from `agy usage --json` becomes the 5h and 7d windows, with the tally kept', async () => {
  resetFake();
  const agyFile = path.join(S.dir, 'agy-usage-real.json');
  fs.writeFileSync(agyFile, JSON.stringify({ version: 1, events: [], quotas: {} }));
  const u = await meterEnv({}, { agyBin: FAKE_AGY_USAGE, agyUsageFile: agyFile });
  const g = pv(u.snapshot(), 'gemini');
  assert.equal(g.state, 'ok');
  assert.equal(g.intervalMs, 5 * 60000);
  assert.deepEqual(g.windows, [
    { label: '5h', percent: 0, resetsAt: '2026-12-12T00:44:03.000Z', severity: null },
    { label: '7d', percent: 48, resetsAt: '2026-12-14T20:57:01.000Z', severity: null },
  ]);
  // The second group is for the tooltip and the panel only. An unused bucket has no reset time.
  assert.deepEqual(g.quotaOther, [{ name: 'Claude and GPT models', windows: [
    { label: '5h', percent: 25, resetsAt: null, severity: null },
    { label: '7d', percent: 0, resetsAt: null, severity: null },
  ] }]);
  // The local tally is still there.
  assert.equal(g.agy.w5h.tokens, 0);
  // A turn recorded afterwards updates the tally at once and keeps the real windows.
  u.recordAgyTurn({ model: 'agy/gemini-4-neon-high', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, numTurns: 1 });
  const g2 = pv(u.snapshot(), 'gemini');
  assert.equal(g2.agy.w5h.tokens, 15);
  assert.equal(g2.windows[1].percent, 48);
});

test('gemini: when `agy usage` fails or answers garbage, the local tally is shown and there are no windows', async () => {
  resetFake();
  for (const mode of ['fail', 'garbage', 'nogroups']) {
    const agyFile = path.join(S.dir, `agy-usage-${mode}.json`);
    const u = await meterEnv({ AGY_FAKE_MODE: mode }, { agyBin: FAKE_AGY_USAGE, agyUsageFile: agyFile });
    const g = pv(u.snapshot(), 'gemini');
    assert.equal(g.state, 'ok', mode);
    assert.deepEqual(g.windows, [], mode);
    assert.equal(g.agy.w5h.tokens, 0, mode);
    assert.equal(g.error, null, mode);
  }
});

test('backend: GET /api/usage, POST /api/usage/refresh, and the usage websocket event', async (t) => {
  resetFake();
  const home = path.join(S.dir, 'home');
  const claudeProjects = path.join(S.dir, 'claude-projects');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(claudeProjects, { recursive: true });
  S.sock = path.join(S.dir, 'tmux.sock');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('ANVIL_') && k !== 'TMUX' && k !== 'OPENROUTER_API_KEY') env[k] = v;
  }
  // A stub wrappit first on the PATH, so no export from this server reaches the real one.
  const stubBin = path.join(S.dir, 'stub-bin');
  fs.mkdirSync(stubBin);
  fs.symlinkSync(path.join(REPO, 'test', 'fake', 'wrappit-stub.js'), path.join(stubBin, 'wrappit'));
  Object.assign(env, {
    PATH: `${stubBin}:${process.env.PATH}`,
    ANVIL_HOME: home,
    ANVIL_PORT: '0',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: S.sock,
    ANVIL_CLAUDE_BIN: path.join(REPO, 'test', 'fake-claude.js'),
    ANVIL_WRAPPIT_PROJECTS: path.join(S.dir, 'wrappit-projects.json'),
    ANVIL_VOICE: 'off',
    ANVIL_MODELS: path.join(S.dir, 'no-models'),
    ANVIL_CLAUDE_PROJECTS: claudeProjects,
  });
  const { start } = require('../server/index.js');
  S.backend = await start({ env, log: (msg) => S.logs.push(String(msg)), usageSources: sources() });
  const base = S.backend.ctx.config.url;
  const auth = { Authorization: `Bearer ${TOKEN}` };

  // Without the token the usage routes are closed.
  assert.equal((await fetch(`${base}/api/usage`)).status, 401);

  // The control websocket sends the usage in its first snapshot.
  const messages = [];
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${TOKEN}`);
  ws.on('message', (data) => messages.push(JSON.parse(String(data))));
  await waitFor('the first snapshot', () => messages.some((m) => m.type === 'snapshot'));
  const first = messages.find((m) => m.type === 'snapshot');
  assert.ok(first.usage.providers.some((p) => p.id === 'claude'));

  const got = await (await fetch(`${base}/api/usage`, { headers: auth })).json();
  assert.ok(Array.isArray(got.providers));
  assert.equal(pv(got, 'claude').state, 'ok');

  // A refresh a moment later is allowed only once the 15 second gap has passed, so move the clock on.
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + 20000);
  const res = await fetch(`${base}/api/usage/refresh`, { method: 'POST', headers: auth });
  assert.equal(res.status, 200);
  const refreshed = await res.json();
  assert.equal(pv(refreshed, 'openrouter').money.used, 3.5);
  await waitFor('the usage event', () => messages.some((m) => m.type === 'usage'));
  const event = messages.find((m) => m.type === 'usage');
  assert.ok(event.usage.providers.some((p) => p.id === 'local'));

  ws.close();
  assertNoSecrets([got, refreshed, messages]);
});

// Waits until check() is true, polling every 100 ms. Gives up after about 12 seconds.
async function waitFor(label, check) {
  for (let i = 0; i < 120; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for: ${label}`);
}
