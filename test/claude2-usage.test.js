'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Claude 2 tests: the second account's usage (server/usage.js) and its config setup (scripts/setup-claude2.js).
// Temp dirs, fake credential files and a fake usage API on a local port. Nothing here reads the real Claude folders in the home folder.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');

const usage = require('../server/usage.js');

const REPO = path.resolve(__dirname, '..');
const SETUP = path.join(REPO, 'scripts', 'setup-claude2.js');
const ACCT1_TOKEN = ['sk', 'ant', 'oat', 'SECRET', 'claude1', 'x'].join('-');
const ACCT2_TOKEN = ['sk', 'ant', 'oat', 'SECRET', 'claude2', 'y'].join('-');
const SECRETS = [ACCT1_TOKEN, ACCT2_TOKEN];

const S = { dir: '', base: '', server: null, seen: [], status2: 200, meters: [], logs: [] };

before(async () => {
  S.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude2-test-'));
  S.server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    S.seen.push({ url: req.url, auth });
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url !== '/api/oauth/usage') return send(404, { error: 'no' });
    if (auth === `Bearer ${ACCT2_TOKEN}` && S.status2 !== 200) return send(S.status2, { error: 'down ' + ACCT2_TOKEN });
    if (auth === `Bearer ${ACCT2_TOKEN}`) {
      return send(200, { five_hour: { utilization: 42, resets_at: '2026-10-27T18:00:00Z' }, seven_day: { utilization: 12, resets_at: null } });
    }
    if (auth === `Bearer ${ACCT1_TOKEN}`) {
      return send(200, { five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 5, resets_at: null } });
    }
    return send(401, { error: 'bad token' });
  });
  await new Promise((resolve) => S.server.listen(0, '127.0.0.1', resolve));
  S.base = `http://127.0.0.1:${S.server.address().port}`;
  // Account 1 and account 2 credentials, each in its own temp folder.
  const acct1 = path.join(S.dir, 'acct1');
  const acct2 = path.join(S.dir, 'acct2');
  fs.mkdirSync(acct1);
  fs.mkdirSync(acct2);
  fs.writeFileSync(path.join(acct1, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: ACCT1_TOKEN, subscriptionType: 'max' } }));
  fs.writeFileSync(path.join(acct2, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: ACCT2_TOKEN, subscriptionType: 'pro' } }));
  S.acct1 = acct1;
  S.acct2 = acct2;
});

after(async () => {
  for (const u of S.meters) u.stop();
  if (S.server) await new Promise((resolve) => S.server.close(() => resolve()));
  if (S.dir) fs.rmSync(S.dir, { recursive: true, force: true });
});

// Sources for one meter: account 1 and the other providers point at nothing real. Claude 2 reads from S.acct2 unless a test overrides it.
function sources(extra = {}) {
  const none = path.join(S.dir, 'none');
  return {
    claudeCredentials: path.join(S.acct1, '.credentials.json'),
    claude2Credentials: path.join(S.dir, 'no-claude2', '.credentials.json'), // never the real second account
    anthropicBase: S.base,
    agyBin: none,
    agyUsageFile: path.join(S.dir, 'agy-usage.json'),
    codexBin: none,
    codexHome: none,
    openrouterKeyFiles: [none],
    openrouterBase: S.base,
    runpodKeyFile: none,
    runpodUrl: `${S.base}/graphql`,
    elevenlabsKeyFile: none,
    elevenlabsBase: S.base,
    opencodeBin: none,
    opencodeConfigs: [none],
    metaKeyFile: none,
    nvidiaSmi: none,
    localHost: '127.0.0.1',
    ...extra,
  };
}

// A context whose settings object can be changed by the test, as the real settings store is.
function ctxWith(settings, config = {}) {
  return {
    bus: new EventEmitter(),
    config: { env: {}, ...config },
    settings: { get: () => settings },
    log: (msg) => S.logs.push(String(msg)),
  };
}

// Makes a meter and waits for the first pass of every provider.
async function meter(ctx, extra = {}) {
  const u = usage.create(ctx, sources(extra));
  S.meters.push(u);
  await u.refresh();
  return u;
}

const pv = (snap, id) => snap.providers.find((p) => p.id === id);

function assertNoSecrets(value) {
  const text = JSON.stringify(value);
  for (const s of SECRETS) assert.equal(text.includes(s), false, 'a token leaked');
}

test.beforeEach(() => {
  S.seen = [];
  S.status2 = 200;
  S.logs = [];
});

test('claude2: shows after claude with its own token and windows', async () => {
  const u = await meter(ctxWith({ ui: {} }), { claude2Credentials: path.join(S.acct2, '.credentials.json') });
  const snap = u.snapshot();
  const ids = snap.providers.map((p) => p.id);
  assert.equal(ids[0], 'claude');
  assert.equal(ids[1], 'claude2');
  const c2 = pv(snap, 'claude2');
  assert.equal(c2.name, 'Claude 2');
  assert.equal(c2.kind, 'subscription');
  assert.equal(c2.state, 'ok');
  assert.equal(c2.plan, 'Pro');
  assert.deepEqual(c2.windows.map((w) => [w.label, w.percent]), [['5h', 42], ['7d', 12]]);
  assert.ok(S.seen.some((s) => s.auth === `Bearer ${ACCT2_TOKEN}`));
  assertNoSecrets(snap);
  assertNoSecrets(S.logs);
});

test('claude2: the folder comes from config.claude2Dir when no path is set', async () => {
  // null drops the sources' override, so the folder comes from config.
  const u = await meter(ctxWith({ ui: {} }, { claude2Dir: S.acct2 }), { claude2Credentials: null });
  assert.equal(pv(u.snapshot(), 'claude2').state, 'ok');
});

test('claude2: a missing credentials file leaves the provider out', async () => {
  const u = await meter(ctxWith({ ui: {} }), { claude2Credentials: path.join(S.dir, 'no-such', '.credentials.json') });
  assert.equal(pv(u.snapshot(), 'claude2'), undefined);
  assert.ok(pv(u.snapshot(), 'claude'));
});

test('claude2: with the setting off the file is never read and no request is sent', async () => {
  const file = path.join(S.acct2, '.credentials.json');
  const reads = [];
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (String(p).includes('acct2')) reads.push(String(p));
    return real.call(this, p, ...rest);
  };
  try {
    const u = await meter(ctxWith({ ui: { claude2Usage: false } }), { claude2Credentials: file });
    assert.equal(pv(u.snapshot(), 'claude2'), undefined);
    assert.equal(pv(u.snapshot(), 'claude').state, 'ok');
  } finally {
    fs.readFileSync = real;
  }
  assert.deepEqual(reads, []);
  assert.equal(S.seen.some((s) => s.auth === `Bearer ${ACCT2_TOKEN}`), false);
});

test('claude2: turning the setting off and on takes effect without a restart', async () => {
  const settings = { ui: { claude2Usage: true } };
  const u = await meter(ctxWith(settings), { claude2Credentials: path.join(S.acct2, '.credentials.json') });
  assert.ok(pv(u.snapshot(), 'claude2'));
  settings.ui.claude2Usage = false;
  await u.refresh();
  assert.equal(pv(u.snapshot(), 'claude2'), undefined);
  settings.ui.claude2Usage = true;
  await u.refresh();
  assert.equal(pv(u.snapshot(), 'claude2').state, 'ok');
});

test('claude2: a failed check keeps the token out of the error and the log', async () => {
  S.status2 = 500;
  const u = await meter(ctxWith({ ui: {} }), { claude2Credentials: path.join(S.acct2, '.credentials.json') });
  const c2 = pv(u.snapshot(), 'claude2');
  assert.equal(c2.state, 'error');
  assertNoSecrets(u.snapshot());
  assertNoSecrets(S.logs);
});

test('setup-claude2: links, a private folder, onboarding file, and no credentials', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(a1, 'projects'));
  fs.writeFileSync(path.join(a1, 'CLAUDE.md'), 'memory');
  fs.writeFileSync(path.join(a1, 'settings.json'), '{}');
  fs.writeFileSync(path.join(a1, '.credentials.json'), 'secret-one');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  for (const k of Object.keys(env)) if (k.startsWith('ANVIL_') && k !== 'ANVIL_CLAUDE1_DIR' && k !== 'ANVIL_CLAUDE2_DIR') delete env[k];

  const run = (args = []) => spawnSync(process.execPath, [SETUP, ...args], { env, encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.lstatSync(path.join(a2, 'CLAUDE.md')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'skills')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'settings.json')).isSymbolicLink());
  assert.equal(fs.existsSync(path.join(a2, 'projects')), true);
  assert.equal(fs.existsSync(path.join(a2, 'agents')), false, 'not in account 1, not linked');
  assert.equal(fs.existsSync(path.join(a2, '.credentials.json')), false);
  assert.equal(fs.statSync(a2).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a2, '.claude.json'), 'utf8')), { hasCompletedOnboarding: true });
  assert.equal(fs.readFileSync(path.join(a1, '.credentials.json'), 'utf8'), 'secret-one');
  assert.ok(first.stdout.split('\n').filter(Boolean).length >= 5, 'one line per item');

  // Running again changes nothing and keeps the onboarding file as it is now.
  fs.writeFileSync(path.join(a2, '.claude.json'), '{"mine":true}');
  const second = run();
  assert.equal(second.status, 0);
  assert.match(second.stdout, /ok CLAUDE\.md: already linked/);
  assert.equal(fs.readFileSync(path.join(a2, '.claude.json'), 'utf8'), '{"mine":true}');
  assert.equal(run(['--check']).status, 0);
});

test('setup-claude2: a real file or folder in the way is moved aside, an empty folder is removed', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(a1, 'CLAUDE.md'), 'account one');
  fs.mkdirSync(path.join(a2, 'skills'), { recursive: true }); // empty: removed
  fs.writeFileSync(path.join(a2, 'CLAUDE.md'), 'my old notes'); // real file: moved aside
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  const r = spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.lstatSync(path.join(a2, 'CLAUDE.md')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(a2, 'skills')).isSymbolicLink());
  const moved = fs.readdirSync(a2).filter((n) => n.startsWith('CLAUDE.md.before-link-'));
  assert.equal(moved.length, 1);
  assert.equal(fs.readFileSync(path.join(a2, moved[0]), 'utf8'), 'my old notes');
});

test('setup-claude2: a folder with files in the way is moved aside, not deleted', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(path.join(a1, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(a2, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(a2, 'agents', 'mine.md'), 'keep me');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  assert.equal(spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' }).status, 0);
  assert.ok(fs.lstatSync(path.join(a2, 'agents')).isSymbolicLink());
  const moved = fs.readdirSync(a2).find((n) => n.startsWith('agents.before-link-'));
  assert.equal(fs.readFileSync(path.join(a2, moved, 'mine.md'), 'utf8'), 'keep me');
});

test('setup-claude2 --check: exit 1 when a link is gone or points elsewhere', () => {
  const root = fs.mkdtempSync(path.join(S.dir, 'setup-'));
  const a1 = path.join(root, 'acct1');
  const a2 = path.join(root, 'acct2');
  fs.mkdirSync(a1);
  fs.writeFileSync(path.join(a1, 'settings.json'), '{}');
  const env = { ...process.env, ANVIL_CLAUDE1_DIR: a1, ANVIL_CLAUDE2_DIR: a2 };
  const check = () => spawnSync(process.execPath, [SETUP, '--check'], { env, encoding: 'utf8' });
  assert.equal(spawnSync(process.execPath, [SETUP], { env, encoding: 'utf8' }).status, 0);
  assert.equal(check().status, 0);
  fs.unlinkSync(path.join(a2, 'settings.json'));
  fs.writeFileSync(path.join(a2, 'settings.json'), '{"copy":true}');
  const bad = check();
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /BAD settings\.json/);
});
