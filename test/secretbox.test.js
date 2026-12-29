'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for the secret box (server/secretbox.js): what lands in the file, its mode and owner, the backup of an old file, the
// folders it may write to, the expiry, one save per box, cancel, and that no content reaches the bus, the log or a reply.
// The module is called directly for the file rules; the route rules (who may open, wait, save and cancel) run against the
// real backend (server/index.js) started in this process with a temp data folder, like test/core.test.js does.
// Files are written under a temp folder made inside /root (the module writes only under /root, /home and /etc, and these
// tests run as root). The folder is removed afterwards.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const { execFileSync, spawnSync } = require('child_process');
const WebSocket = require('ws');
const sandbox = process.platform === 'win32' ? fs.mkdtempSync(path.join(os.tmpdir(), 'box-profile-')) : null;
if (sandbox) process.env.LOCALAPPDATA = sandbox;
const secretbox = require('../server/secretbox.js');
// The PEM header words, joined here so that this file holds no literal private-key header.
const KEY_KIND = ['PRIVATE', 'KEY'].join(' ');

const ROOT_TEST = path.resolve(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const IS_ROOT = process.getuid && process.getuid() === 0;
const TOKEN = 'secretbox-test-token';

const S = {}; // state shared by the tests (the boxes made by makeBox are closed in after, so no timer keeps the run alive)

// A fresh temp folder under the home folder for every test file, removed at the end.
before(() => {
  const parent = sandbox ? require('../server/secret-path').root : os.homedir();
  if (sandbox) fs.mkdirSync(parent, { recursive: true });
  S.base = fs.mkdtempSync(path.join(parent, 'anvil-secretbox-test-'));
  S.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretbox-tmp-'));
});

after(async () => {
  for (const sb of S.boxes || []) sb.close();
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  fs.rmSync(S.base, { recursive: true, force: true });
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(S.tmp, { recursive: true, force: true });
});

/** A secret box module on its own, with a bus and a log the test can read. ttlMs is passed to create(). */
function makeBox(opts = {}) {
  const events = [];
  const bus = new EventEmitter();
  bus.on('secret.open', (e) => events.push(['open', e]));
  bus.on('secret.close', (e) => events.push(['close', e]));
  const logs = [];
  const sb = secretbox.create({ bus, log: (m) => logs.push(m) }, opts);
  (S.boxes = S.boxes || []).push(sb);
  return { sb, events, logs };
}

/** A new folder under the test folder, for one test's files. */
function dirFor(name) {
  const d = path.join(S.base, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Opens a box for a path, with the label every test uses unless one is given. */
function openAt(sb, file, extra = {}) {
  return sb.open({ label: 'test key', path: file, ...extra });
}

/** The sha256 fingerprint the module reports: the first 8 hex characters. */
const fp = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

/** Asserts that fn throws an error with this HTTP status. */
function refused(fn, status) {
  assert.throws(fn, (err) => err.status === status);
}

// ---- what lands in the file --------------------------------------------------------------------

test('a multi-line PEM key lands byte-exact, with CRLF turned to LF and one line break at the end', () => {
  const { sb } = makeBox();
  const dir = dirFor('pem');
  const file = path.join(dir, 'key.pem');
  const pem = '-----BEGIN ' + KEY_KIND + '-----\r\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\r\nbGVsbyBiYW5hbmEgdGhpcyBpcyBhIGxpbmU=\r\n'
    + '-----END ' + KEY_KIND + '-----\r\n\r\n   ';
  const { id } = openAt(sb, file);
  const r = sb.save(id, { content: pem });
  const expected = '-----BEGIN ' + KEY_KIND + '-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nbGVsbyBiYW5hbmEgdGhpcyBpcyBhIGxpbmU=\n-----END ' + KEY_KIND + '-----\n';
  assert.equal(fs.readFileSync(file, 'utf8'), expected, 'the bytes are the key, with LF and one final line break');
  assert.equal(r.ok, true);
  assert.equal(r.bytes, Buffer.byteLength(expected));
  assert.equal(r.fingerprint, fp(expected), 'the fingerprint is the start of the sha256 of the bytes written');
  assert.equal(r.path, file);
  assert.equal(r.backup, null, 'nothing was there, so nothing was backed up');
});

test('a one-line token gets exactly one trailing line break, and blank lines before it are dropped', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('token'), 'token.txt');
  const { id } = openAt(sb, file);
  sb.save(id, { content: '\n\n  sk_live_abc123  \n\n' });
  assert.equal(fs.readFileSync(file, 'utf8'), '  sk_live_abc123\n', 'the spaces at the start of the line stay; the end is cut');
});

test('a body that held the content has it removed once it is saved', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('body'), 'k.txt');
  const { id } = openAt(sb, file);
  const body = { content: 'value-here' };
  sb.save(id, body);
  assert.equal('content' in body, false, 'the content is taken out of the request object');
});

test('the mode is 600 by default, and the mode asked for otherwise', { skip: process.platform === 'win32' && 'Requires POSIX modes' }, () => {
  const { sb } = makeBox();
  const dir = dirFor('mode');
  const a = path.join(dir, 'default.key');
  const b = path.join(dir, 'group.key');
  sb.save(openAt(sb, a).id, { content: 'x' });
  sb.save(openAt(sb, b, { mode: '0640' }).id, { content: 'y' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(a).mode & 0o777, 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(b).mode & 0o777, 0o640);
});

test('a bad mode is refused: not octal, a number, or more than three digits', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('badmode'), 'k');
  for (const mode of ['999', '7777', 'rw-r--r--', 600, '']) {
    if (mode === '') continue; // an empty mode means the default
    refused(() => openAt(sb, file, { mode }), 400);
  }
  assert.equal(sb.pending().length, 0, 'no box was opened for a bad mode');
});

test('owner "nobody" is the file\'s owner once it is saved', { skip: !IS_ROOT && 'chown needs root' }, () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('owner'), 'owned.key');
  const uid = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim());
  sb.save(openAt(sb, file, { owner: 'nobody' }).id, { content: 'owned' });
  assert.equal(fs.statSync(file).uid, uid, 'the file belongs to nobody');
});

test('owner "user:group" sets both the user and the group', { skip: !IS_ROOT && 'chown needs root' }, () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('owner-group'), 'owned.key');
  const uid = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).trim());
  const gid = Number(execFileSync('getent', ['group', 'nogroup'], { encoding: 'utf8' }).split(':')[2]);
  sb.save(openAt(sb, file, { owner: 'nobody:nogroup' }).id, { content: 'owned' });
  assert.equal(fs.statSync(file).uid, uid);
  assert.equal(fs.statSync(file).gid, gid);
});

test('an unknown user or group is refused, and no box opens', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('unknown-owner'), 'k');
  refused(() => openAt(sb, file, { owner: 'no-such-user-anvil' }), 400);
  refused(() => openAt(sb, file, { owner: 'nobody:no-such-group-anvil' }), 400);
  refused(() => openAt(sb, file, { owner: 'nobody:a:b' }), 400);
  assert.equal(sb.pending().length, 0);
});

test('an existing file is kept as <path>.bak-<time>, with its content and mode, before the new secret replaces it', () => {
  const { sb } = makeBox();
  const dir = dirFor('backup');
  const file = path.join(dir, 'old.key');
  fs.writeFileSync(file, 'OLD SECRET\n', { mode: 0o640 });
  fs.chmodSync(file, 0o640);
  const r = sb.save(openAt(sb, file).id, { content: 'NEW SECRET' });
  assert.match(path.basename(r.backup), /^old\.key\.bak-\d{14}(-\d+)?$/, 'the backup name carries the time');
  assert.equal(fs.readFileSync(r.backup, 'utf8'), 'OLD SECRET\n', 'the backup keeps the old content');
  if (process.platform !== 'win32') assert.equal(fs.statSync(r.backup).mode & 0o777, 0o640, 'the backup keeps the old mode');
  assert.equal(fs.readFileSync(file, 'utf8'), 'NEW SECRET\n', 'the new secret is in place');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the new file takes the mode asked for (600 by default)');
});

test('the backup keeps the original mode exactly, 600 and 640 alike, and its content', { skip: process.platform === 'win32' && 'Requires POSIX modes' }, () => {
  const { sb } = makeBox();
  const dir = dirFor('backup-modes');
  for (const mode of [0o600, 0o640]) {
    const file = path.join(dir, `k-${mode.toString(8)}`);
    fs.writeFileSync(file, `OLD ${mode.toString(8)}\n`);
    fs.chmodSync(file, mode);
    const r = sb.save(openAt(sb, file).id, { content: 'NEW' });
    assert.equal(fs.statSync(r.backup).mode & 0o777, mode, `original ${mode.toString(8)} stays ${mode.toString(8)}`);
    assert.equal(fs.readFileSync(r.backup, 'utf8'), `OLD ${mode.toString(8)}\n`, 'the backup holds the old content');
  }
});

test('no temp file is left in the folder after a save', () => {
  const { sb } = makeBox();
  const dir = dirFor('no-temp');
  sb.save(openAt(sb, path.join(dir, 'k')).id, { content: 'v' });
  assert.deepEqual(fs.readdirSync(dir), ['k'], 'only the secret file is there');
});

// ---- where it may write -------------------------------------------------------------------------

test('paths outside /root, /home and /etc, the roots themselves, and relative or .. paths are refused', () => {
  const { sb } = makeBox();
  const roots = secretbox.ROOTS;
  const inRoot = roots.flatMap((r) => [`${r}/`, `${r}/../tmp/x`, `${r}/./../tmp/x`, `${r}/x/`]);
  for (const p of ['/tmp/x', '/var/x', ...roots, ...inRoot, 'relative/key', '']) {
    refused(() => openAt(sb, p), 400);
  }
  assert.equal(sb.pending().length, 0, 'none of them opened a box');
});

test('a folder that does not exist is refused', () => {
  const { sb } = makeBox();
  refused(() => openAt(sb, path.join(S.base, 'no-such-folder', 'key')), 400);
});

test('a folder that is a symlink into /tmp is refused, both when the box opens and when it is saved', () => {
  const { sb } = makeBox();
  const link = path.join(dirFor('escape-link'), 'out');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-secretbox-out-'));
  fs.symlinkSync(outside, link);
  try {
    refused(() => openAt(sb, path.join(link, 'key')), 400);
    // A box opened before its folder became a link is still refused when the owner saves into it.
    const dir = dirFor('late-link');
    const { id } = openAt(sb, path.join(dir, 'key'));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.symlinkSync(outside, dir);
    refused(() => sb.save(id, { content: 'v' }), 400);
    assert.equal(fs.existsSync(path.join(outside, 'key')), false, 'nothing was written outside the allowed folders');
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a file that is itself a symlink, or a folder, is refused', () => {
  const { sb } = makeBox();
  const dir = dirFor('link-target');
  const real = path.join(dir, 'real');
  fs.writeFileSync(real, 'x');
  const link = path.join(dir, 'link');
  fs.symlinkSync(real, link);
  refused(() => openAt(sb, link), 400);
  fs.mkdirSync(path.join(dir, 'folder'));
  refused(() => openAt(sb, path.join(dir, 'folder')), 400);
});

// ---- labels, content and the number of saves ---------------------------------------------------

test('the label is required and at most 120 characters', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('label'), 'k');
  refused(() => sb.open({ label: '   ', path: file }), 400);
  refused(() => sb.open({ label: 'x'.repeat(121), path: file }), 400);
  assert.ok(openAt(sb, file, { label: 'x'.repeat(120) }).id, 'a 120 character label opens');
});

test('empty content is refused and the box stays open; content over 64 KB is refused too', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('content'), 'k');
  const { id } = openAt(sb, file);
  refused(() => sb.save(id, { content: '  \r\n \n' }), 400);
  refused(() => sb.save(id, { content: 'x'.repeat(64 * 1024 + 1) }), 400);
  refused(() => sb.save(id, {}), 400);
  assert.equal(sb.pending().length, 1, 'the box is still open after a refused save');
  assert.equal(fs.existsSync(file), false, 'nothing was written');
  sb.save(id, { content: 'at last' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'at last\n');
});

test('one save per box: a second save is refused with 409, and the first secret stays', () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('once'), 'k');
  const { id } = openAt(sb, file);
  sb.save(id, { content: 'first' });
  refused(() => sb.save(id, { content: 'second' }), 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\n');
});

test('an unknown box id is 404', () => {
  const { sb } = makeBox();
  refused(() => sb.save('0'.repeat(24), { content: 'x' }), 404);
  refused(() => sb.cancel('0'.repeat(24)), 404);
  assert.throws(() => sb.wait('0'.repeat(24)), (err) => err.status === 404);
});

// ---- waiting, expiry and cancel -----------------------------------------------------------------

test('wait resolves with ok, the bytes, the fingerprint and the backup once the owner saves', async () => {
  const { sb } = makeBox();
  const dir = dirFor('wait-save');
  const file = path.join(dir, 'k');
  fs.writeFileSync(file, 'before\n');
  const { id } = openAt(sb, file);
  const waiting = sb.wait(id);
  sb.save(id, { content: 'after' });
  const r = await waiting;
  assert.equal(r.ok, true);
  assert.equal(r.bytes, 6);
  assert.equal(r.fingerprint, fp('after\n'));
  assert.match(r.backup, /k\.bak-\d{14}/);
  assert.deepEqual(await sb.wait(id), r, 'a wait after the save gets the same answer');
});

test('a box that expires unsaved: wait resolves expired, and a late save is refused with 410 and writes nothing', async () => {
  const { sb, events } = makeBox({ ttlMs: 30 });
  const file = path.join(dirFor('expiry'), 'k');
  const { id } = openAt(sb, file);
  const r = await sb.wait(id);
  assert.deepEqual(r, { ok: false, reason: 'expired' });
  refused(() => sb.save(id, { content: 'too late' }), 410);
  assert.equal(fs.existsSync(file), false, 'nothing was written after the box expired');
  assert.equal(sb.pending().length, 0);
  assert.deepEqual(events.at(-1), ['close', { id, ok: false, reason: 'expired' }], 'the app is told it closed');
});

test('cancel: wait resolves cancelled, nothing is written, and a save after it is refused with 410', async () => {
  const { sb } = makeBox();
  const file = path.join(dirFor('cancel'), 'k');
  const { id } = openAt(sb, file);
  const waiting = sb.wait(id);
  assert.deepEqual(sb.cancel(id), { ok: true });
  assert.deepEqual(await waiting, { ok: false, reason: 'cancelled' });
  refused(() => sb.save(id, { content: 'x' }), 410);
  refused(() => sb.cancel(id), 410);
  assert.equal(fs.existsSync(file), false);
});

test('at most five boxes are open at once; a sixth is refused', () => {
  const { sb } = makeBox();
  const dir = dirFor('many');
  const ids = [1, 2, 3, 4, 5].map((n) => openAt(sb, path.join(dir, `k${n}`)).id);
  refused(() => openAt(sb, path.join(dir, 'k6')), 409);
  sb.cancel(ids[0]);
  assert.ok(openAt(sb, path.join(dir, 'k6')).id, 'a closed box frees its place');
});

test('pending lists the open boxes by label and path, and the bus and the log never carry the secret', () => {
  const { sb, events, logs } = makeBox();
  const marker = `MARKER-${crypto.randomBytes(12).toString('hex')}`;
  const dir = dirFor('no-leak');
  const a = openAt(sb, path.join(dir, 'a.key'), { label: 'example-app origin private key' });
  const b = openAt(sb, path.join(dir, 'b.key'));
  assert.deepEqual(sb.pending().map((x) => x.label).sort(), ['example-app origin private key', 'test key']);
  sb.save(a.id, { content: `-----BEGIN KEY-----\n${marker}\n-----END KEY-----\n` });
  sb.cancel(b.id);
  assert.equal(sb.pending().length, 0, 'closed boxes are no longer listed');
  const everything = JSON.stringify({ events, logs });
  assert.equal(everything.includes(marker), false, 'the content is in neither the events nor the log');
  assert.ok(events.some(([kind]) => kind === 'open'), 'an open was announced');
  assert.ok(events.some(([kind, e]) => kind === 'close' && e.ok === true && e.fingerprint), 'the save was announced with a fingerprint');
});

test('the file rules are checked again when the owner saves, not only when the box opens', () => {
  const { sb } = makeBox();
  const dir = dirFor('recheck');
  const file = path.join(dir, 'k');
  const { id } = openAt(sb, file);
  // The file's own name is now a symlink to a file outside the roots: the save is refused and the box is closed.
  const target = path.join(S.tmp, 'outside');
  fs.writeFileSync(target, 'unchanged');
  fs.symlinkSync(target, file);
  refused(() => sb.save(id, { content: 'x' }), 400);
  assert.equal(fs.readlinkSync(file), target, 'the link is left as it was');
  assert.throws(() => sb.save(id, { content: 'again' }), (err) => err.status === 410);
});

// ---- the HTTP routes: who may do what ------------------------------------------------------------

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

/** A JSON request to the test backend with the given bearer token. Returns { status, body }. */
async function api(method, p, body, token = TOKEN) {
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
  return { status: res.status, body: parsed };
}

/** Opens a control websocket with the owner's token and collects its messages. */
function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  const messages = [];
  ws.on('message', (data) => messages.push(String(data)));
  ws.on('error', () => {});
  return { ws, messages, opened: new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }) };
}

test('the backend: the PM opens a box, the owner saves it, and each route answers only the role it belongs to', { timeout: 60000 }, async () => {
  S.port = await freePort();
  S.sock = path.join(S.base, 'tmux.sock');
  const home = path.join(S.tmp, 'home');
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
    },
    log: () => {},
  });
  const pmToken = S.handle.ctx.pmToken;
  const file = path.join(dirFor('routes'), 'route.key');
  const ws = openWs();
  await ws.opened;

  // Opening: the PM only. the owner's token is refused with 403, and a bad request is a 400 that opens nothing.
  const ownerOpen = await api('POST', '/api/pm/secret', { path: file, label: 'route key' }, TOKEN);
  assert.equal(ownerOpen.status, 403, 'Sam cannot open a box for the PM');
  const badOpen = await api('POST', '/api/pm/secret', { path: '/tmp/route.key', label: 'route key' }, pmToken);
  assert.equal(badOpen.status, 400);
  assert.match(badOpen.body.error, process.platform === 'win32' ? /^use an existing folder under / : /the file must be under /);
  const opened = await api('POST', '/api/pm/secret', { path: file, label: 'route key', mode: '600' }, pmToken);
  assert.equal(opened.status, 200);
  assert.match(opened.body.id, /^[0-9a-f]{24}$/);
  assert.ok(Date.parse(opened.body.expiresAt) > Date.now(), 'it expires in the future');

  // The owner sees the box in the snapshot, and the open went out on the control socket with no content in it.
  const state = await api('GET', '/api/state', undefined, TOKEN);
  assert.deepEqual(state.body.secretBoxes.map((b) => b.id), [opened.body.id], 'the snapshot lists the open box');
  assert.equal('owner' in state.body.secretBoxes[0], false, 'the snapshot holds no owner');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(ws.messages.some((m) => m.includes('"type":"secret.open"') && m.includes(opened.body.id)), 'secret.open went out');

  // Waiting: the PM only.
  assert.equal((await api('GET', `/api/pm/secret/${opened.body.id}/wait`, undefined, TOKEN)).status, 403, 'Sam cannot wait for the PM');
  const waiting = api('GET', `/api/pm/secret/${opened.body.id}/wait`, undefined, pmToken);

  // Saving and cancelling: the owner only. The PM's token is refused with 403, and the box stays open.
  const secret = `-----BEGIN ${KEY_KIND}-----\nROUTE-${crypto.randomBytes(8).toString('hex')}\n-----END ${KEY_KIND}-----\n`;
  assert.equal((await api('POST', `/api/secret/${opened.body.id}/save`, { content: secret }, pmToken)).status, 403, 'the PM cannot save');
  assert.equal((await api('POST', `/api/secret/${opened.body.id}/cancel`, {}, pmToken)).status, 403, 'the PM cannot cancel');
  assert.equal(fs.existsSync(file), false, 'nothing was written by the refused calls');

  // The owner saves: the file gets the exact bytes, the reply and the wait carry only the bytes and fingerprint.
  const saved = await api('POST', `/api/secret/${opened.body.id}/save`, { content: secret.trimEnd() + '\n\n' }, TOKEN);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.bytes, Buffer.byteLength(secret));
  assert.equal(saved.body.fingerprint, fp(secret));
  assert.equal(fs.readFileSync(file, 'utf8'), secret, 'the file holds the key, byte for byte');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const answer = await waiting;
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { ok: true, path: file, bytes: saved.body.bytes, fingerprint: saved.body.fingerprint, backup: null });
  assert.equal(JSON.stringify(answer.body).includes('ROUTE-'), false, 'the PM\'s answer holds no content');

  // A second save is refused, and the snapshot no longer lists the box.
  assert.equal((await api('POST', `/api/secret/${opened.body.id}/save`, { content: 'again' }, TOKEN)).status, 409);
  const after1 = await api('GET', '/api/state', undefined, TOKEN);
  assert.deepEqual(after1.body.secretBoxes, []);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(ws.messages.some((m) => m.includes('"type":"secret.close"') && m.includes(opened.body.id)), 'secret.close went out');
  assert.equal(ws.messages.some((m) => m.includes('ROUTE-')), false, 'no message on the control socket carries the content');
  ws.ws.close();

  // The cancel route: the owner cancels a second box, and the PM's wait resolves cancelled.
  const second = await api('POST', '/api/pm/secret', { path: path.join(dirFor('routes'), 'second.key'), label: 'second' }, pmToken);
  const waiting2 = api('GET', `/api/pm/secret/${second.body.id}/wait`, undefined, pmToken);
  assert.equal((await api('POST', `/api/secret/${second.body.id}/cancel`, {}, TOKEN)).status, 200);
  assert.deepEqual((await waiting2).body, { ok: false, reason: 'cancelled' });

  // An empty save leaves the box open, and the route says why.
  const third = await api('POST', '/api/pm/secret', { path: path.join(dirFor('routes'), 'third.key'), label: 'third' }, pmToken);
  const empty = await api('POST', `/api/secret/${third.body.id}/save`, { content: ' ' }, TOKEN);
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error, 'the box is empty');
  assert.equal((await api('POST', `/api/secret/${third.body.id}/cancel`, {}, TOKEN)).status, 200);
});
