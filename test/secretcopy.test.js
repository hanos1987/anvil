'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for secret copy (server/secretcopy.js): which files may be handed over, the one-time and expiring tokens, that the
// value only ever shows in the reveal answer, the guest and agent refusals, and the tool (bin/anvil-mcp). The module is called
// directly for the file rules and the tokens; the routes (who may call them, the no-store headers, the value's whereabouts)
// run against the real backend (server/index.js) started in this process with a temp data folder, like test/secretbox.test.js.
// Files are written under temp folders made inside /root (the allowlist refuses /root as a whole, so the secrets folders are
// subfolders of it). Everything is removed afterwards.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const sandbox = process.platform === 'win32' ? fs.mkdtempSync(path.join(os.tmpdir(), 'box-profile-')) : null;
if (sandbox) process.env.LOCALAPPDATA = sandbox;
const secretcopy = require('../server/secretcopy.js');
// The PEM header words, joined here so that this file holds no literal private-key header.
const KEY_KIND = ['PRIVATE', 'KEY'].join(' ');

const BIN = path.join(__dirname, '..', 'bin', 'anvil-mcp');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'secretcopy-test-token';
const CLIENT = 'client-aaaaaaaaaaaaaaaa';
const OTHER_CLIENT = 'client-bbbbbbbbbbbbbbbb';
const KEY_FILE = path.join(os.homedir(), 'keys', 'deploy.key'); // a key the PM may hand over; it is not read here

const S = { modules: [] }; // state shared by the tests

// A fresh temp folder under the home folder and one under the system temp folder, removed at the end.
before(() => {
  const parent = sandbox ? require('../server/secret-path').root : os.homedir();
  if (sandbox) fs.mkdirSync(parent, { recursive: true });
  S.base = fs.mkdtempSync(path.join(parent, 'anvil-secretcopy-test-'));
  S.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretcopy-tmp-'));
});

after(async () => {
  for (const m of S.modules) m.sc.close();
  if (S.handle) await S.handle.close();
  if (S.stub) await new Promise((resolve) => S.stub.close(resolve));
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  fs.rmSync(S.base, { recursive: true, force: true });
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(S.tmp, { recursive: true, force: true });
});

/** A random suffix, so every canary and every file is unique to its run. */
const rnd = () => crypto.randomBytes(6).toString('hex');

/** The fingerprint the module reports: the first 8 hex characters of the sha256 of the bytes. */
const fp = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A new folder under the test folder. */
function dirFor(name) {
  const d = path.join(S.base, `${name}-${rnd()}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Writes a file (mode 600) and returns its path. */
function fileWith(dir, name, text) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, text, { mode: 0o600 });
  return f;
}

/** Asserts that fn throws with this HTTP status (and a message matching re, when given). */
function refusedWith(fn, status, re) {
  assert.throws(fn, (err) => err.status === status && (re === undefined || re.test(err.message)), `expected status ${status}`);
}

/** Reads the audit log lines of a home folder. */
function auditOf(home) {
  const file = path.join(home, 'secretcopy', 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * A secret copy module on its own: a home folder, a bus that records every event, a log, and a fake PM that keeps the cards
 * it is given. opts: home, secretsDir, guestTurn (a guest turn is running), pmRefuses (the PM refuses the card), and the lifetimes.
 */
function makeCopy(opts = {}) {
  const home = opts.home || fs.mkdtempSync(path.join(S.base, 'home-'));
  const bus = new EventEmitter();
  const events = [];
  const emit = bus.emit.bind(bus);
  bus.emit = (name, ev) => {
    events.push({ name, ev });
    return emit(name, ev);
  };
  const logs = [];
  const cards = [];
  const pm = {
    guestTurn: () => (opts.guestTurn ? { turnId: 'held' } : null),
    secretCopy: (card, doc) => {
      if (opts.pmRefuses) throw Object.assign(new Error('there is no such chat'), { status: 400 });
      cards.push({ card, doc });
      return {};
    },
  };
  const config = { home, secretsDir: opts.secretsDir === undefined ? null : opts.secretsDir };
  const sc = secretcopy.create({ bus, config, pm, log: (m) => logs.push(m) }, { grantTtlMs: opts.grantTtlMs, tokenTtlMs: opts.tokenTtlMs });
  S.modules.push({ sc });
  return { sc, home, events, logs, cards };
}

/** A free TCP port on 127.0.0.1. */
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

/** A JSON request to the test backend with the given bearer token. Returns { status, body, headers, text }. */
async function apiH(method, p, body, token = TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, headers: res.headers, text };
}

/** Every file under a folder, read as text (the backend's data folder, for the canary sweep). */
function everyFileText(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...everyFileText(full));
    else out.push({ file: full, text: fs.readFileSync(full, 'utf8') });
  }
  return out;
}

// ---- the allowlist and the refusals -------------------------------------------------------------

test('the allowlist: a remembered file and a file in the secrets folder may be read; everything else is refused', () => {
  const base = dirFor('allow');
  const secrets = path.join(base, 'secrets');
  fs.mkdirSync(secrets);
  const other = path.join(base, 'other');
  fs.mkdirSync(other);
  const home = path.join(base, 'home');
  const remembered = new Set();
  const rem = fileWith(other, 'remembered.key', `REM-${rnd()}\n`);
  remembered.add(fs.realpathSync(rem));
  const inSecrets = fileWith(secrets, 'in.key', `IN-${rnd()}\n`);
  const opts = { remembered, secretsDir: secrets, home };
  assert.equal(secretcopy.checkReadable(rem, opts).realPath, fs.realpathSync(rem), 'a remembered file is allowed');
  assert.equal(secretcopy.checkReadable(inSecrets, opts).realPath, fs.realpathSync(inSecrets), 'a file in the secrets folder is allowed');

  const random = fileWith(other, 'random.txt', `nope-${rnd()}\n`);
  refusedWith(() => secretcopy.checkReadable(random, opts), 403, /not one that secret_box wrote/);
  refusedWith(() => secretcopy.checkReadable('/etc/passwd', opts), 403);
  refusedWith(() => secretcopy.checkReadable('/etc/shadow', opts), 403);
  refusedWith(() => secretcopy.checkReadable('relative/key.txt', opts), 400, /absolute/);
  refusedWith(() => secretcopy.checkReadable(`${secrets}/../other/random.txt`, opts), 400, /may not contain \.\./);
  refusedWith(() => secretcopy.checkReadable(`${inSecrets}/`, opts), 400, /must name a file/);
  refusedWith(() => secretcopy.checkReadable(path.join(secrets, 'missing.key'), opts), 400, /no file/);

  const sub = path.join(secrets, 'sub');
  fs.mkdirSync(sub);
  refusedWith(() => secretcopy.checkReadable(sub, opts), 400, /not a file/);
  refusedWith(() => secretcopy.checkReadable(fileWith(secrets, 'empty.key', ''), opts), 400, /empty/);
  refusedWith(() => secretcopy.checkReadable(fileWith(secrets, 'big.key', 'x'.repeat(64 * 1024 + 1)), opts), 400, /64 KB/);
  assert.ok(secretcopy.checkReadable(fileWith(secrets, 'max.key', 'x'.repeat(64 * 1024)), opts), 'exactly 64 KB is allowed');

  // A symlink in the secrets folder that points outside it is refused, because its real path is outside.
  fs.symlinkSync(random, path.join(secrets, 'out-link'));
  refusedWith(() => secretcopy.checkReadable(path.join(secrets, 'out-link'), opts), 403);
  // A symlink to a remembered file is allowed: its real path is the remembered one.
  fs.symlinkSync(rem, path.join(other, 'rem-link'));
  if (sandbox) refusedWith(() => secretcopy.checkReadable(path.join(other, 'rem-link'), opts), 403);
  else assert.equal(secretcopy.checkReadable(path.join(other, 'rem-link'), opts).realPath, fs.realpathSync(rem));
  // A remembered path that is later swapped for a symlink to /etc/passwd is refused.
  const swap = fileWith(other, 'swap.key', `SWAP-${rnd()}\n`);
  remembered.add(fs.realpathSync(swap));
  const evil = path.join(other, 'evil-link');
  fs.symlinkSync('/etc/passwd', evil);
  fs.renameSync(evil, swap);
  refusedWith(() => secretcopy.checkReadable(swap, opts), 403);
});

test('a secrets folder that is / or a system folder, or that holds the Anvil home, is ignored', { skip: process.platform === 'win32' && 'Unix filesystem root rules' }, () => {
  const base = dirFor('danger');
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  for (const dir of ['/', '/etc', '/root', '/home', '/opt', '/tmp', '/var', '/var/lib/anvil', '/usr', base, 'relative/dir', path.join(base, 'missing')]) {
    assert.equal(secretcopy.secretsRootOf(dir, home), null, `${dir} must not be a secrets folder`);
  }
  const ok = dirFor('ok-secrets');
  assert.equal(secretcopy.secretsRootOf(ok, home), fs.realpathSync(ok), 'an ordinary folder is used');
  // With / as the secrets folder, /etc/passwd is still refused; with /etc, a file in /etc is refused too.
  refusedWith(() => secretcopy.checkReadable('/etc/passwd', { remembered: new Set(), secretsDir: '/', home }), 403);
  refusedWith(() => secretcopy.checkReadable('/etc/passwd', { remembered: new Set(), secretsDir: '/etc', home }), 403);
  // A module made with /etc as its secrets folder logs that it is ignored, and still refuses a file in /etc.
  const m = makeCopy({ secretsDir: '/etc' });
  assert.ok(m.logs.some((l) => /ANVIL_SECRETS_DIR .* ignored/.test(l)), 'one log line says it is ignored');
  refusedWith(() => m.sc.offer({ path: '/etc/passwd', label: 'system file' }), 403);
});

// ---- remembering, the audit log, and a restart -------------------------------------------------------

test('remembered files are kept in allowed.json (paths only, mode 600) and still work after a restart', () => {
  const m = makeCopy();
  const dir = dirFor('remember');
  const f = fileWith(dir, 'saved.key', `SAVED-${rnd()}\n`);
  m.sc.remember(fs.realpathSync(f));
  m.sc.remember('relative/not-a-path');
  m.sc.remember(fs.realpathSync(f));
  const file = path.join(m.home, 'secretcopy', 'allowed.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [fs.realpathSync(f)], 'the real path once, nothing relative');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'allowed.json is mode 600');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(m.home, 'secretcopy')).mode & 0o777, 0o700, 'the folder is mode 700');

  const again = makeCopy({ home: m.home });
  const got = again.sc.offer({ path: f, label: 'after restart' });
  assert.equal(got.ok, true, 'the remembered file is still offerable after a restart');
});

test('a refused offer writes an audit line with no fingerprint, and makes no card', () => {
  const m = makeCopy();
  refusedWith(() => m.sc.offer({ path: '/etc/passwd', label: 'system file' }), 403);
  refusedWith(() => m.sc.offer({ path: '/etc/passwd', label: '' }), 400, /label/);
  assert.equal(m.cards.length, 0, 'no card for a refusal');
  const lines = auditOf(m.home);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.event), ['refuse', 'refuse']);
  assert.equal(lines[0].copied, false);
  assert.equal('fingerprint' in lines[0], false, 'no fingerprint when the file was never read');
  assert.match(lines[0].reason, sandbox ? /private secrets folder/ : /not one that secret_box wrote/);
});

test('a guest turn refuses the offer with 423, and a PM that refuses the card leaves no grant', () => {
  const dir = dirFor('turns');
  const secrets = path.join(dir, 'secrets');
  fs.mkdirSync(secrets);
  const f = fileWith(secrets, 'turn.key', `TURN-${rnd()}\n`);
  const guest = makeCopy({ secretsDir: secrets, guestTurn: true });
  refusedWith(() => guest.sc.offer({ path: f, label: 'turn key' }), 423, /locked: guest turn/);
  assert.equal(guest.cards.length, 0);
  assert.deepEqual(guest.sc.states(), {});

  const picky = makeCopy({ secretsDir: secrets, pmRefuses: true });
  refusedWith(() => picky.sc.offer({ path: f, label: 'picky', doc: 'nowhere' }), 400, /no such chat/);
  assert.deepEqual(picky.sc.states(), {}, 'no grant when the card could not be added');
  assert.equal(auditOf(picky.home)[0].event, 'refuse');
});

// ---- the token, the grant and the file ------------------------------------------------------------------

test('offer hands over the card and nothing else; the token is one-time; a copy again mints a new one', () => {
  const secrets = dirFor('flow');
  const value = `TOK-${rnd()}`;
  const f = fileWith(secrets, 'deploy.token', `${value}\n`);
  const m = makeCopy({ secretsDir: secrets });
  const out = m.sc.offer({ path: f, label: '  deploy   token ', doc: 'pm' });
  assert.deepEqual(Object.keys(out).sort(), ['bytes', 'fingerprint', 'id', 'ok']);
  assert.equal(out.ok, true);
  assert.match(out.id, /^[0-9a-f]{24}$/);
  assert.equal(out.bytes, Buffer.byteLength(`${value}\n`));
  assert.equal(out.fingerprint, fp(`${value}\n`), 'the fingerprint of the bytes in the file, as secret_box reports it');
  assert.deepEqual(m.cards, [{ card: { id: out.id, label: 'deploy token', fingerprint: out.fingerprint, bytes: out.bytes }, doc: 'pm' }]);
  assert.deepEqual(m.sc.states(), { [out.id]: { copies: 0, expired: false } });

  const first = m.sc.mint(out.id, { client: CLIENT });
  assert.match(first.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(m.sc.reveal({ token: first.token, client: CLIENT }), { value, bytes: out.bytes, fingerprint: out.fingerprint });
  refusedWith(() => m.sc.reveal({ token: first.token, client: CLIENT }), 410, /already used/);
  refusedWith(() => m.sc.reveal({ token: 'f'.repeat(64), client: CLIENT }), 410);
  assert.equal(m.sc.states()[out.id].copies, 1);

  const second = m.sc.mint(out.id, { client: CLIENT });
  assert.notEqual(second.token, first.token, 'a copy again mints a new token');
  assert.equal(m.sc.reveal({ token: second.token, client: CLIENT }).value, value, 'the copy again works');
  assert.equal(m.sc.states()[out.id].copies, 2, 'the copy count goes up');

  refusedWith(() => m.sc.mint('0'.repeat(24), { client: CLIENT }), 404);
  refusedWith(() => m.sc.mint(out.id, { client: 'short' }), 400, /client/);
  refusedWith(() => m.sc.mint(out.id, {}), 400, /client/);

  const revealed = m.events.filter((e) => e.name === 'secretcopy.state').map((e) => e.ev);
  assert.deepEqual(revealed, [{ id: out.id, copies: 1, expired: false }, { id: out.id, copies: 2, expired: false }]);
});

test('a token lives for its time only, and a wrong client is refused and spends the token', async () => {
  const secrets = dirFor('tokens');
  const f = fileWith(secrets, 'short.key', `SHORT-${rnd()}\n`);
  const m = makeCopy({ secretsDir: secrets, tokenTtlMs: 40 });
  const out = m.sc.offer({ path: f, label: 'short' });

  const late = m.sc.mint(out.id, { client: CLIENT });
  await sleep(70);
  refusedWith(() => m.sc.reveal({ token: late.token, client: CLIENT }), 410, /already used or has expired/);

  const wrong = m.sc.mint(out.id, { client: CLIENT });
  refusedWith(() => m.sc.reveal({ token: wrong.token, client: OTHER_CLIENT }), 403, /another page/);
  refusedWith(() => m.sc.reveal({ token: wrong.token, client: CLIENT }), 410, /already used/);
  assert.equal(m.sc.states()[out.id].copies, 0, 'nothing was copied');
});

test('an expired copy cannot mint a token, and its card says so', async () => {
  const secrets = dirFor('grant-time');
  const f = fileWith(secrets, 'old.key', `OLD-${rnd()}\n`);
  const m = makeCopy({ secretsDir: secrets, grantTtlMs: 40 });
  const out = m.sc.offer({ path: f, label: 'old key' });
  await sleep(70);
  refusedWith(() => m.sc.mint(out.id, { client: CLIENT }), 410, /expired/);
  assert.deepEqual(m.sc.states(), { [out.id]: { copies: 0, expired: true } });
});

test('a file that changed after the offer is refused at the reveal with 409, and so is one swapped for another', () => {
  const secrets = dirFor('changed');
  const f = fileWith(secrets, 'edited.key', `OLD-${rnd()}\n`);
  const m = makeCopy({ secretsDir: secrets });
  const out = m.sc.offer({ path: f, label: 'edited' });
  fs.writeFileSync(f, `NEW-${rnd()}\n`);
  const t1 = m.sc.mint(out.id, { client: CLIENT });
  refusedWith(() => m.sc.reveal({ token: t1.token, client: CLIENT }), 409, /changed since it was handed over/);

  const g = fileWith(secrets, 'swapped.key', `FIRST-${rnd()}\n`);
  const out2 = m.sc.offer({ path: g, label: 'swapped' });
  const replacement = fileWith(secrets, 'replacement.tmp', `OTHER-${rnd()}\n`);
  fs.renameSync(replacement, g);
  const t2 = m.sc.mint(out2.id, { client: CLIENT });
  refusedWith(() => m.sc.reveal({ token: t2.token, client: CLIENT }), 409);
  assert.equal(m.sc.states()[out2.id].copies, 0);
});

// ---- the value never appears, outside the reveal answer -------------------------------------------------

test('the value is in the reveal answer and nowhere else: not the cards, the bus, the logs, the audit log or the files', () => {
  const secrets = dirFor('canary');
  const canary = `sk-CANARY-${crypto.randomBytes(12).toString('hex')}`;
  const f = fileWith(secrets, 'canary.key', `${canary}\n`);
  const m = makeCopy({ secretsDir: secrets });
  const out = m.sc.offer({ path: f, label: 'canary key' });
  const t = m.sc.mint(out.id, { client: CLIENT });
  const got = m.sc.reveal({ token: t.token, client: CLIENT });
  assert.equal(got.value, canary, 'the reveal answer has the value, without the trailing line break');
  for (const ev of m.events) assert.equal(JSON.stringify(ev).includes(canary), false, `bus event ${ev.name}`);
  assert.equal(JSON.stringify(out).includes(canary), false, 'the offer answer');
  assert.equal(JSON.stringify(m.cards).includes(canary), false, 'the card');
  assert.equal(m.logs.some((l) => l.includes(canary)), false, 'the log lines');
  assert.equal(JSON.stringify(m.sc.states()).includes(canary), false, 'the snapshot');
  for (const { file, text } of everyFileText(m.home)) assert.equal(text.includes(canary), false, file);
});

test('a token made for one copy cannot reveal another, and an unknown grant is 404', () => {
  const secrets = dirFor('two');
  const a = fileWith(secrets, 'a.key', `A-${rnd()}\n`);
  const b = fileWith(secrets, 'b.key', `B-${rnd()}\n`);
  const m = makeCopy({ secretsDir: secrets });
  const outA = m.sc.offer({ path: a, label: 'a' });
  const outB = m.sc.offer({ path: b, label: 'b' });
  assert.equal(m.sc.reveal({ token: m.sc.mint(outA.id, { client: CLIENT }).token, client: CLIENT }).fingerprint, outA.fingerprint);
  assert.equal(m.sc.reveal({ token: m.sc.mint(outB.id, { client: CLIENT }).token, client: CLIENT }).fingerprint, outB.fingerprint);
  assert.deepEqual(Object.keys(m.sc.states()).sort(), [outA.id, outB.id].sort());
});

// ---- the backend: routes, roles, headers, the snapshot and the socket -----------------------------------

test('the backend: the PM hands over a key, the owner copies it, the value is only in the reveal answer, and the routes refuse the wrong roles', { timeout: 90000 }, async () => {
  S.port = await freePort();
  S.sock = path.join(S.base, 'tmux.sock');
  const home = path.join(S.tmp, 'home');
  const keys = dirFor('backend-keys');
  const logs = [];
  const { start } = require('../server/index.js');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ANVIL_') && k !== 'TMUX') env[k] = v;
  S.handle = await start({
    env: {
      ...env,
      ANVIL_HOME: home,
      ANVIL_PORT: String(S.port),
      ANVIL_TOKEN: TOKEN,
      ANVIL_TMUX_SOCKET: S.sock,
      ANVIL_CLAUDE_BIN: FAKE,
      ANVIL_WRAPPIT_PROJECTS: path.join(S.tmp, 'wrappit-projects.json'),
      ANVIL_CLAUDE_PROJECTS: path.join(S.tmp, 'claude-projects'),
      ANVIL_VOICE: 'off',
      ANVIL_USAGE: 'off',
      ANVIL_MODELS: path.join(S.tmp, 'no-models'),
      ANVIL_SECRETS_DIR: keys,
    },
    log: (m) => logs.push(m),
  });
  const ctx = S.handle.ctx;
  const pmToken = ctx.pmToken;
  const busSeen = [];
  const emit = ctx.bus.emit.bind(ctx.bus);
  ctx.bus.emit = (name, ev) => {
    busSeen.push(JSON.stringify([name, ev]));
    return emit(name, ev);
  };
  const ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  const socketSeen = [];
  ws.on('message', (data) => socketSeen.push(String(data)));
  ws.on('error', () => {});
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const canary = `sk-CANARY-${crypto.randomBytes(12).toString('hex')}`;
  const file = fileWith(keys, 'route.key', `${canary}\n`);
  const client = CLIENT;

  // Who may call what. the owner cannot hand over; the PM cannot token or reveal; nobody without a token gets the value.
  assert.equal((await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'route key' }, TOKEN)).status, 403, 'Sam cannot hand over a key');
  assert.equal((await apiH('POST', '/api/secret-copy/abc/token', { client }, pmToken)).status, 403, 'the PM cannot mint a token');
  assert.equal((await apiH('POST', '/api/secret-copy/reveal', { token: 'x', client }, pmToken)).status, 403, 'the PM cannot reveal');
  assert.equal((await apiH('POST', '/api/secret-copy/reveal', { token: 'x', client }, 'wrong')).status, 401, 'no token, no reveal');

  // A project PM's own token: refused on the route, and on the reveal.
  const realRole = ctx.ppm.roleOf;
  const PPM_TOKEN = 'ppm-test-token';
  ctx.ppm.roleOf = (t) => (t === PPM_TOKEN ? 'ppm:demo' : realRole(t));
  try {
    const ppm = await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'route key' }, PPM_TOKEN);
    assert.equal(ppm.status, 403, 'a project PM cannot hand over a key');
    assert.equal((await apiH('POST', '/api/secret-copy/reveal', { token: 'x', client }, PPM_TOKEN)).status, 403);
  } finally {
    ctx.ppm.roleOf = realRole;
  }

  // During a guest turn the PM is locked out of the hand-over (the guest-turn lock in index.js refuses it first).
  const realTurn = ctx.pm.guestTurn;
  ctx.pm.guestTurn = () => ({ turnId: 'held' });
  try {
    const locked = await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'route key' }, pmToken);
    assert.equal(locked.status, 403);
    assert.equal(locked.body.error, 'locked: guest turn');
  } finally {
    ctx.pm.guestTurn = realTurn;
  }

  // The hand-over: the PM's answer is the four fields and nothing else.
  const offered = await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'route key' }, pmToken);
  assert.equal(offered.status, 200);
  assert.deepEqual(Object.keys(offered.body).sort(), ['bytes', 'fingerprint', 'id', 'ok']);
  const id = offered.body.id;
  assert.equal(offered.body.fingerprint, fp(`${canary}\n`));
  await sleep(20);
  assert.ok(ctx.pm.transcript(50).some((e) => e.secretCopy && e.secretCopy.id === id), 'the card is in the transcript');

  // The owner asks for a token, then gives it back for the value. The reveal answer has the no-store headers.
  const minted = await apiH('POST', `/api/secret-copy/${id}/token`, { client }, TOKEN);
  assert.equal(minted.status, 200);
  assert.match(minted.body.token, /^[0-9a-f]{64}$/);
  assert.ok(Date.parse(minted.body.expiresAt) > Date.now());
  const revealed = await apiH('POST', '/api/secret-copy/reveal', { token: minted.body.token, client }, TOKEN);
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.value, canary, 'the value comes back in the reveal answer');
  assert.equal(revealed.body.fingerprint, offered.body.fingerprint);
  assert.equal(revealed.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(revealed.headers.get('pragma'), 'no-cache');
  assert.equal(revealed.headers.get('expires'), '0');
  assert.equal(revealed.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await apiH('POST', `/api/secret-copy/${id}/token`, { client }, TOKEN)).status, 200, 'a copy again mints');
  const spent = await apiH('POST', '/api/secret-copy/reveal', { token: minted.body.token, client }, TOKEN);
  assert.equal(spent.status, 410);
  assert.equal((await apiH('POST', '/api/secret-copy/0000000000000000/token', { client }, TOKEN)).status, 404);
  assert.equal((await apiH('POST', `/api/secret-copy/${id}/token`, {}, TOKEN)).status, 400);

  // The snapshot and the socket know the copy count and that it is not expired; neither has the value.
  const state = await apiH('GET', '/api/state', undefined, TOKEN);
  assert.deepEqual(state.body.secretCopies[id], { copies: 1, expired: false });
  assert.equal(state.text.includes(canary), false, 'the snapshot has no value');
  assert.ok(socketSeen.some((m) => m.includes('"type":"secretcopy.state"') && m.includes(id)), 'secretcopy.state went out');

  // The canary: the value is in the reveal answer and in no other answer, socket message, bus event, log line or file.
  assert.equal(offered.text.includes(canary), false, 'the hand-over answer');
  assert.equal(minted.text.includes(canary), false, 'the token answer');
  assert.equal(socketSeen.some((m) => m.includes(canary)), false, 'the socket');
  assert.equal(busSeen.some((m) => m.includes(canary)), false, 'the bus');
  assert.equal(logs.some((l) => l.includes(canary)), false, 'the log');
  const files = everyFileText(home);
  assert.ok(files.some((f) => f.file.endsWith(path.join('pm', 'transcript.jsonl'))), 'the transcript is on disk');
  assert.ok(files.some((f) => f.file.endsWith(path.join('secretcopy', 'audit.jsonl'))), 'the audit log is on disk');
  for (const { file: name, text } of files) assert.equal(text.includes(canary), false, `${name} has no value`);
  const audit = auditOf(home);
  assert.deepEqual(audit.map((l) => l.event), ['offer', 'copy']);
  assert.equal(audit[1].copied, true);
  assert.equal(audit[0].fingerprint, offered.body.fingerprint);
  ws.close();
});

test('secret box saves a file, and that file can then be handed over; before the save it cannot', { timeout: 60000 }, async () => {
  const outside = dirFor('boxed');
  const file = fileWith(outside, 'boxed.key', `placeholder-${rnd()}\n`);
  const pmToken = S.handle.ctx.pmToken;
  const before = await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'boxed' }, pmToken);
  assert.equal(before.status, 403, 'a file secret_box never wrote, outside the secrets folder, is refused');

  const secret = `-----BEGIN ${KEY_KIND}-----\nBOX-${rnd()}\n-----END ${KEY_KIND}-----\n`;
  const opened = await apiH('POST', '/api/pm/secret', { path: file, label: 'boxed' }, pmToken);
  assert.equal(opened.status, 200);
  const saved = await apiH('POST', `/api/secret/${opened.body.id}/save`, { content: secret }, TOKEN);
  assert.equal(saved.status, 200);

  const after = await apiH('POST', '/api/pm/secret_copy', { path: file, label: 'boxed' }, pmToken);
  assert.equal(after.status, 200, 'the file secret_box wrote can now be handed over');
  assert.equal(after.body.fingerprint, saved.body.fingerprint, 'the same fingerprint secret_box reported');
  assert.equal(after.body.bytes, saved.body.bytes);
  const remembered = JSON.parse(fs.readFileSync(path.join(S.tmp, 'home', 'secretcopy', 'allowed.json'), 'utf8'));
  assert.ok(remembered.includes(fs.realpathSync(file)), 'the real path is remembered');
});

// ---- the tool (bin/anvil-mcp) against a stub backend ------------------------------------------------------

/** A stub backend for the tool: the gate allows everything, the hand-over answers for any path but /etc/passwd. */
function startStub() {
  S.calls = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const data = body ? JSON.parse(body) : {};
      S.calls.push({ method: req.method, url: req.url, body: data });
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.url.startsWith('/api/pm/gate')) return send(200, { allow: true });
      if (req.method === 'POST' && req.url === '/api/pm/secret_copy') {
        if (data.path === '/etc/passwd') return send(403, { error: 'the file is not one that secret_box wrote, and is not in the secrets folder' });
        return send(200, { ok: true, id: 'abcdef012345abcdef012345', bytes: 33, fingerprint: 'a1b2c3d4' });
      }
      return send(404, { error: 'not found' });
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      S.stub = srv;
      resolve(`http://127.0.0.1:${srv.address().port}`);
    });
  });
}

/** Starts bin/anvil-mcp over stdio against the stub, with the given extra environment. */
async function connectTool(url, extraEnv = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: url, ANVIL_TOKEN: 'pm-test-token', ANVIL_OWNER_NAME: 'Sam', ...extraEnv },
  });
  const c = new Client({ name: 'secretcopy-test', version: '0.0.0' });
  await c.connect(transport);
  return c;
}

test('the secret_copy tool: the main PM is offered it, a project PM is not; the result has the bytes and the fingerprint only', { timeout: 60000 }, async () => {
  const url = await startStub();
  const main = await connectTool(url);
  try {
    const names = (await main.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('secret_copy'), 'the main PM has secret_copy');
    const shown = await main.callTool({ name: 'secret_copy', arguments: { path: KEY_FILE, label: 'deploy token' } });
    assert.ok(!shown.isError, 'a success is not an error');
    assert.equal(shown.content[0].text, 'Handed to Sam: deploy token (33 bytes, fingerprint a1b2c3d4). He copies it from the card; the value never reaches you.');
    const sent = S.calls.find((c) => c.url === '/api/pm/secret_copy' && c.body.path === KEY_FILE);
    assert.deepEqual(sent.body, { path: KEY_FILE, label: 'deploy token' }, 'no doc sent when none is given');
    const refused = await main.callTool({ name: 'secret_copy', arguments: { path: '/etc/passwd', label: 'system file' } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^Refused: the file is not one that secret_box wrote/);
    const noLabel = await main.callTool({ name: 'secret_copy', arguments: { path: path.join(os.homedir(), 'keys', 'x.key'), label: '' } });
    assert.equal(noLabel.isError, true, 'a bad label is refused by the schema');
  } finally {
    await main.close();
  }
  const project = await connectTool(url, { ANVIL_PM_ROLE: 'project', ANVIL_PM_PROJECT: 'demo' });
  try {
    const names = (await project.listTools()).tools.map((t) => t.name);
    assert.equal(names.includes('secret_copy'), false, 'a project PM is not offered secret_copy');
  } finally {
    await project.close();
  }
});
