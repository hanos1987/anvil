'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for server/pins.js (pinned messages) and the routes and state that use them.
// The module runs on a temp data folder with a stub bus. The routes run on the real server, in-process (as unread.test.js
// does), with the test-only fake claude for the PM and a temp tmux socket. Nothing touches the owner's data or the real claude.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const WebSocket = require('ws');
const pinsModule = require('../server/pins.js');
const store = require('../server/store.js');

const REPO = path.resolve(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'testtoken';

/** A transcript entry as server/pm.js makes it: id, ts, role, plus the fields given. */
let seq = 0;
function entry(role, fields = {}) {
  seq += 1;
  return { id: `p-${seq}`, ts: new Date(Date.UTC(2026, 9, 28, 11, 0, seq)).toISOString(), role, text: `message ${seq}`, ...fields };
}

/** The module on a data folder (a fresh temp one by default), with the pm.pins events recorded. */
function setup(home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'))) {
  const bus = new EventEmitter();
  const emitted = [];
  bus.on('pm.pins', (p) => emitted.push(p));
  const logs = [];
  const ctx = { config: { home }, bus, store, log: (msg) => logs.push(msg) };
  const pins = pinsModule.create(ctx);
  return {
    home, ctx, bus, emitted, logs, pins,
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** The ids of the items in a list, in order. */
const ids = (list) => list.items.map((it) => it.id);

/** A pin item without its pinnedAt time, which changes from run to run. */
const withoutTime = (it) => {
  const { pinnedAt, ...rest } = it;
  assert.match(pinnedAt, /^\d{4}-\d{2}-\d{2}T/, 'pinnedAt is an ISO time');
  return rest;
};

// ---- what can be pinned, and what the list holds ----

test('pin: a PM reply is listed with its text, who wrote it and who pinned it', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const e = entry('pm', { text: '  \nInstall steps:\nnpm install' });
  const list = s.pins.pin(e, { by: 'pm', summary: 'Install steps' });
  assert.deepEqual(withoutTime(list.items[0]), {
    id: e.id,
    ts: e.ts,
    role: 'pm',
    preview: 'Install steps:',
    text: '  \nInstall steps:\nnpm install',
    images: 0,
    files: [],
    summary: 'Install steps',
    by: 'pm',
  });
  assert.equal(list.count, 1);
  assert.deepEqual(s.emitted.at(-1), list);
});

test('pin: a the owner message with a picture or a file shows Picture or File: name as its preview', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const pic = entry('owner', { text: '', images: [{ id: 'img-1', type: 'image/png' }] });
  const doc = entry('owner', { text: '', files: [{ id: 'f-1', name: 'build.log', type: 'text/plain', bytes: 3 }] });
  const both = entry('pm', { text: 'See both', images: [{ id: 'img-2', type: 'image/png' }, { id: 'img-3', type: 'image/jpeg' }] });
  s.pins.pin(pic, { by: 'owner' });
  s.pins.pin(doc, { by: 'owner' });
  const list = s.pins.pin(both, { by: 'owner' });
  assert.equal(list.items[0].preview, 'See both', 'text wins over the picture');
  assert.equal(list.items[0].images, 2);
  assert.deepEqual(ids(list), [both.id, doc.id, pic.id], 'newest pin first');
  const docItem = list.items.find((it) => it.id === doc.id);
  assert.equal(docItem.preview, 'File: build.log');
  assert.deepEqual(docItem.files, ['build.log']);
  const picItem = list.items.find((it) => it.id === pic.id);
  assert.equal(picItem.preview, 'Picture');
  assert.equal(picItem.images, 1);
  assert.equal(picItem.by, 'owner');
  assert.equal(picItem.summary, null);
});

test('pin: the preview is the first non-empty line, cut to 160 characters with an ellipsis', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const long = entry('pm', { text: `${'a'.repeat(200)}\nsecond line` });
  const list = s.pins.pin(long, { by: 'owner' });
  assert.equal(list.items[0].preview.length, 160);
  assert.ok(list.items[0].preview.endsWith('...'));
  assert.equal(list.items[0].text, long.text, 'the text itself is not cut here');
});

test('pin: the text kept is at most 4000 characters', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const list = s.pins.pin(entry('pm', { text: 'b'.repeat(5000) }), { by: 'owner' });
  assert.equal(list.items[0].text.length, 4000);
});

test('pin: only the owner and PM messages can be pinned; anything else is refused with 400 and nothing changes', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  for (const role of ['tool', 'event', 'system']) {
    assert.throws(() => s.pins.pin(entry(role), { by: 'owner' }), (e) => e.status === 400 && e.message === 'only messages can be pinned');
  }
  assert.throws(() => s.pins.pin(null, { by: 'owner' }), (e) => e.status === 400);
  assert.equal(s.pins.list().count, 0);
  assert.equal(s.emitted.length, 0);
});

test('pin again: the message moves to the top, keeps its summary unless one is given, and takes the new pinner', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm', { text: 'A' });
  const b = entry('pm', { text: 'B' });
  s.pins.pin(a, { by: 'pm', summary: 'First summary' });
  s.pins.pin(b, { by: 'pm' });
  assert.deepEqual(ids(s.pins.list()), [b.id, a.id]);

  let list = s.pins.pin(a, { by: 'owner' });
  assert.deepEqual(ids(list), [a.id, b.id], 'moved to the top');
  assert.equal(list.count, 2);
  assert.equal(list.items[0].summary, 'First summary', 'no summary given: the old one stays');
  assert.equal(list.items[0].by, 'owner');

  list = s.pins.pin(a, { by: 'pm', summary: '  Second summary  ' });
  assert.equal(list.items[0].summary, 'Second summary');
  assert.equal(list.count, 2);
});

test('unpin: removes the message; an unknown id changes nothing and sends no event', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm');
  const b = entry('owner');
  s.pins.pin(a, { by: 'owner' });
  s.pins.pin(b, { by: 'owner' });
  const before = s.emitted.length;

  assert.deepEqual(ids(s.pins.unpin(a.id)), [b.id]);
  assert.equal(s.pins.has(a.id), false);
  assert.equal(s.pins.has(b.id), true);
  assert.equal(s.emitted.length, before + 1);

  const same = s.pins.unpin('nope');
  assert.deepEqual(ids(same), [b.id]);
  assert.equal(s.emitted.length, before + 1, 'no event for an unknown id');
});

test('every real change sends pm.pins with the list; the list handed out is a copy', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm', { text: 'kept' });
  s.pins.pin(a, { by: 'owner' });
  assert.equal(s.emitted.length, 1);
  assert.deepEqual(s.emitted[0], s.pins.list());

  const list = s.pins.list();
  list.items[0].text = 'changed by the caller';
  list.items[0].files.push('x');
  assert.equal(s.pins.list().items[0].text, 'kept');
  assert.deepEqual(s.pins.list().items[0].files, []);
});

test('the list is at most 200 pins: the oldest pins go first', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const first = entry('pm', { text: 'first' });
  s.pins.pin(first, { by: 'owner' });
  let last = null;
  for (let i = 0; i < 200; i += 1) {
    last = entry('owner', { text: `later ${i}` });
    s.pins.pin(last, { by: 'owner' });
  }
  const list = s.pins.list();
  assert.equal(list.count, 200);
  assert.equal(list.items[0].id, last.id, 'newest pin first');
  assert.equal(s.pins.has(first.id), false, 'the oldest pin is gone');
});

test('the list is saved in <home>/pm/pins.json and read back by a new module', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm', { text: 'keep me' });
  s.pins.pin(a, { by: 'pm', summary: 'Keep' });
  const saved = JSON.parse(fs.readFileSync(path.join(s.home, 'pm', 'pins.json'), 'utf8'));
  assert.equal(saved.items[0].id, a.id);
  assert.equal(saved.items[0].summary, 'Keep');

  const again = pinsModule.create({ config: { home: s.home }, bus: new EventEmitter(), store });
  assert.deepEqual(ids(again.list()), [a.id]);
});

test('a broken pins.json starts the list empty, is logged, and is replaced by the next change', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'pm', 'pins.json'), '{"items": [ broken');
  const s = setup(home);
  t.after(() => s.cleanup());
  assert.equal(s.pins.list().count, 0);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /could not read/);

  s.pins.pin(entry('pm', { text: 'Fresh.' }), { by: 'owner' });
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'pm', 'pins.json'), 'utf8'));
  assert.equal(saved.items.length, 1);
});

// ---- the routes, the socket and the state snapshot, on the real server ----

const S = {};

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

// JSON request to the test server. Returns { status, body }.
async function api(method, p, body, token = TOKEN) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${S.port}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

// Polls fn until it returns a truthy value. Throws after the timeout.
async function waitFor(label, fn, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// Opens the control websocket with the test token and collects its messages.
function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${S.port}/ws?token=${TOKEN}`);
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  ws.on('error', () => {});
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

/** The pin lines the socket has heard so far. */
const pinEvents = (conn) => conn.messages.filter((m) => m.type === 'pm.pins');

before(async () => {
  S.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  S.runDir = `/run/anvil-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(S.runDir, { recursive: true, mode: 0o755 });
  S.sock = path.join(S.runDir, 'tmux.sock');
  S.home = path.join(S.root, 'home');
  S.bin = path.join(S.root, 'bin');
  S.projects = path.join(S.root, 'projects');
  S.wrappitList = path.join(S.root, 'wrappit-projects.json');
  S.claudeProjects = path.join(S.root, 'claude-projects');
  for (const dir of [S.bin, S.projects, S.claudeProjects]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(S.wrappitList, '[]');
  fs.symlinkSync(path.join(__dirname, 'fake', 'wrappit-stub.js'), path.join(S.bin, 'wrappit'));

  // An earlier conversation of 400 entries (PM replies and the owner's, alternating), then one system line at the end.
  fs.mkdirSync(path.join(S.home, 'pm'), { recursive: true });
  const old = Array.from({ length: 400 }, (_, i) => ({
    id: `e-old-${i}`, ts: '2026-10-01T10:00:00.000Z', role: i % 2 ? 'owner' : 'pm', text: `old ${i}`,
  }));
  old.push({ id: 'e-sys', ts: '2026-10-01T10:05:00.000Z', role: 'system', text: 'Switched to something.' });
  fs.writeFileSync(path.join(S.home, 'pm', 'transcript.jsonl'), old.map((e) => `${JSON.stringify(e)}\n`).join(''));

  const port = await freePort();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANVIL_') && k !== 'TMUX')),
    PATH: `${S.bin}:${process.env.PATH}`,
    ANVIL_HOME: S.home,
    ANVIL_PORT: String(port),
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: S.sock,
    ANVIL_CLAUDE_BIN: FAKE,
    ANVIL_WRAPPIT_PROJECTS: S.wrappitList,
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_MODELS: path.join(S.root, 'no-models'),
    ANVIL_CLAUDE_PROJECTS: S.claudeProjects,
  };
  S.port = port;
  const { start } = require('../server/index.js');
  S.handle = await start({ env, log: () => {} });
});

after(async () => {
  if (S.handle) await S.handle.close();
  if (S.sock) spawnSync('tmux', ['-S', S.sock, 'kill-server'], { stdio: 'ignore' });
  if (S.runDir) fs.rmSync(S.runDir, { recursive: true, force: true });
  if (S.root) fs.rmSync(S.root, { recursive: true, force: true });
});

test('pins routes need the token', async () => {
  assert.equal((await api('GET', '/api/pm/pins', undefined, '')).status, 401);
  assert.equal((await api('POST', '/api/pm/pins', { id: 'e-old-0' }, 'wrong')).status, 401);
  assert.equal((await api('DELETE', '/api/pm/pins/e-old-0', undefined, '')).status, 401);
  assert.equal((await api('POST', '/api/pm/pin', { summary: 'x' }, '')).status, 401);
});

test('the list starts empty', async () => {
  assert.deepEqual((await api('GET', '/api/pm/pins')).body, { items: [], count: 0 });
});

test('pinning: an unknown or missing id is 404, a system line is 400', async () => {
  let r = await api('POST', '/api/pm/pins', { id: 'nope' });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'message not found');
  r = await api('POST', '/api/pm/pins', {});
  assert.equal(r.status, 404);
  r = await api('POST', '/api/pm/pins', { id: 'e-sys' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'only messages can be pinned');
  assert.equal((await api('GET', '/api/pm/pins')).body.count, 0);
});

test('pin a PM reply and a the owner message: newest pin first, and the socket hears each change', async () => {
  const conn = await openWs();
  await waitFor('snapshot', () => conn.messages.some((m) => m.type === 'snapshot'));

  let r = await api('POST', '/api/pm/pins', { id: 'e-old-0' });
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 1);
  assert.equal(r.body.items[0].id, 'e-old-0');
  assert.equal(r.body.items[0].role, 'pm');
  assert.equal(r.body.items[0].by, 'owner');
  assert.equal(r.body.items[0].preview, 'old 0');
  assert.equal(r.body.items[0].summary, null);

  r = await api('POST', '/api/pm/pins', { id: 'e-old-1' });
  assert.deepEqual(r.body.items.map((it) => it.id), ['e-old-1', 'e-old-0']);
  assert.equal(r.body.items[0].role, 'owner');

  const sent = await waitFor('pm.pins on the socket', () => pinEvents(conn).find((m) => m.pins.count === 2));
  assert.deepEqual(sent.pins.items.map((it) => it.id), ['e-old-1', 'e-old-0']);
  conn.ws.close();
});

test('pinning again moves the message to the top; the list stays two', async () => {
  const r = await api('POST', '/api/pm/pins', { id: 'e-old-0' });
  assert.deepEqual(r.body.items.map((it) => it.id), ['e-old-0', 'e-old-1']);
  assert.equal(r.body.count, 2);
});

test('state: the snapshot has the pins; the transcript is the newest 300 (a pinned message further back comes by P.jump)', async () => {
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.pins.count, 2);
  assert.deepEqual(state.pins.items.map((it) => it.id), ['e-old-0', 'e-old-1']);
  assert.equal(state.transcript.length, 300, 'the pins 400 entries back are not sent');
  assert.equal(state.transcript[0].id, 'e-old-101', 'the file has 401 rows by now; the last 300 start at e-old-101');
  assert.equal(state.transcriptMore, true);
});

test('unpin: DELETE removes the message; an unknown id is still 200 and changes nothing', async () => {
  const conn = await openWs();
  await waitFor('snapshot', () => conn.messages.some((m) => m.type === 'snapshot'));
  const gone = await api('DELETE', '/api/pm/pins/e-old-1');
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.body.items.map((it) => it.id), ['e-old-0']);
  await waitFor('pm.pins on the socket', () => pinEvents(conn).some((m) => m.pins.count === 1));

  const before = pinEvents(conn).length;
  const nope = await api('DELETE', '/api/pm/pins/nope');
  assert.equal(nope.status, 200);
  assert.equal(nope.body.count, 1);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pinEvents(conn).length, before, 'no event for an unknown id');
  conn.ws.close();
});

test('state: with one pin left, the snapshot still has the newest 300 and the pin list', async () => {
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.pins.count, 1);
  assert.equal(state.transcript.length, 300);
});

test('the PM pin route: summary is required and at most 200 characters; a pin is a PM line pinned by the PM', async () => {
  assert.equal((await api('POST', '/api/pm/pin', { summary: '  ' })).body.error, 'summary is empty');
  assert.equal((await api('POST', '/api/pm/pin', { summary: 'x'.repeat(201) })).status, 400);

  const ok = await api('POST', '/api/pm/pin', { summary: 'Install steps: npm install' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  const list = (await api('GET', '/api/pm/pins')).body;
  assert.equal(list.count, 2);
  assert.equal(list.items[0].role, 'pm');
  assert.equal(list.items[0].by, 'pm');
  assert.equal(list.items[0].summary, 'Install steps: npm install');
  assert.equal(list.items[0].text, 'Install steps: npm install');

  const state = (await api('GET', '/api/state')).body;
  const line = state.transcript.at(-1);
  assert.equal(line.role, 'pm');
  assert.equal(line.pinned, true);
});

test('nothing pinned: the transcript window drops back to the last 300 entries', async () => {
  const list = (await api('GET', '/api/pm/pins')).body;
  for (const it of list.items) await api('DELETE', `/api/pm/pins/${encodeURIComponent(it.id)}`);
  assert.deepEqual((await api('GET', '/api/pm/pins')).body, { items: [], count: 0 });
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.transcript.length, 300);
});

test('transcript from a message: 40 entries of context before it, then everything after; an unknown id is 404', async () => {
  const file = path.join(S.home, 'pm', 'transcript.jsonl');
  const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const idx = all.findIndex((e) => e.id === 'e-old-100');
  const r = await api('GET', '/api/pm/transcript/from/e-old-100');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.entries.map((e) => e.id), all.slice(idx - 40).map((e) => e.id));
  assert.equal(r.body.entries[0].id, 'e-old-60');
  assert.equal(r.body.entries[40].id, 'e-old-100');

  const nope = await api('GET', '/api/pm/transcript/from/e-not-there');
  assert.equal(nope.status, 404);
  assert.deepEqual(nope.body, { error: 'That message is not in the chat history' });
  assert.equal((await api('GET', '/api/pm/transcript/from/e-old-100', undefined, '')).status, 401);
});
