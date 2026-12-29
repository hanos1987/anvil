'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the text the server shows
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for server/unread.js (unread markers on the PM's replies) and the routes and state that use them.
// The module runs on a temp data folder with a stub bus. The routes run on the real server, in-process (as core.test.js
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
const unreadModule = require('../server/unread.js');
const store = require('../server/store.js');

const REPO = path.resolve(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');
const TOKEN = 'testtoken';

/** A transcript entry as server/pm.js makes it: id, ts, role, plus the fields given. */
let seq = 0;
function entry(role, fields = {}) {
  seq += 1;
  return { id: `e-${seq}`, ts: new Date(Date.UTC(2026, 9, 28, 10, 0, seq)).toISOString(), role, text: `reply ${seq}`, ...fields };
}

/** The module on a data folder (a fresh temp one by default), with the pm.unread events recorded. */
function setup(home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'))) {
  const bus = new EventEmitter();
  const emitted = [];
  bus.on('pm.unread', (u) => emitted.push(u));
  const logs = [];
  const ctx = { config: { home }, bus, store, log: (msg) => logs.push(msg) };
  const unread = unreadModule.create(ctx);
  return {
    home, ctx, bus, emitted, logs, unread,
    cleanup() {
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** The ids of the items in a list, in order. */
const ids = (list) => list.items.map((it) => it.id);

// ---- which PM entries become unread, and why ----

test('add: a plain spoken PM reply is unread, not sticky, with no reasons', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const e = entry('pm', { text: 'The build passed.\nAll green.' });
  s.unread.add(e);
  assert.deepEqual(s.unread.list().items, [
    { id: e.id, ts: e.ts, preview: 'The build passed.', sticky: false, reasons: [], attention: null, docId: null },
  ]);
  assert.deepEqual(s.emitted.at(-1), s.unread.list());
});

test('add: a plain quiet reply is never unread', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: 'Routine step done.', quiet: true }));
  s.unread.add(entry('pm', { text: 'Is it ready? Done.', quiet: true, images: [], files: [] }));
  assert.equal(s.unread.list().count, 0);
  assert.equal(s.emitted.length, 0, 'no change, no event');
});

test('add: a quiet reply that asks a question is unread and sticky', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: 'Both pass.\n**Merge it?**', quiet: true }));
  const it = s.unread.list().items[0];
  assert.deepEqual(it.reasons, ['quiet', 'question']);
  assert.equal(it.sticky, true);
});

test('load: plain quiet replies saved by an earlier version are dropped, and the rest are kept', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  const file = path.join(home, 'pm', 'unread.json');
  const saved = (id, reasons, attention = null) => ({ id, ts: '2026-10-28T10:00:00.000Z', preview: id, sticky: reasons.length > 0, reasons, attention, docId: null });
  const kept = [saved('spoken', []), saved('asks', ['quiet', 'question']), saved('picture', ['quiet', 'image']), saved('file', ['quiet', 'file']),
    saved('flagged', ['quiet', 'attention'], 'Pick one')];
  store.writeJson(file, { items: [saved('old-1', ['quiet']), ...kept, saved('old-2', ['quiet'])] });
  const s = setup(home);
  t.after(() => s.cleanup());
  const want = ['spoken', 'asks', 'picture', 'file', 'flagged'];
  assert.deepEqual(ids(s.unread.list()), want);
  assert.equal(s.unread.list().count, 5);
  assert.deepEqual(store.readJson(file, null).items.map((it) => it.id), want, 'and the saved list is rewritten');
});

test('add: a reply ending in a question is sticky for the question reason, whatever closes the line', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const asks = [
    'Shall I merge it?',
    '(Ready?)',
    '**Ready?**',
    '"Ready?"',
    'Summary first.\n\nDo you want this?\n',
  ];
  for (const text of asks) s.unread.add(entry('pm', { text }));
  const list = s.unread.list();
  assert.equal(list.count, asks.length);
  for (const it of list.items) assert.deepEqual(it.reasons, ['question']);
});

test('add: a question mark that is not at the end of the last line is not a question', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: 'Is it ready? Done.' }));
  s.unread.add(entry('pm', { text: 'What?\nGreat.' }));
  for (const it of s.unread.list().items) {
    assert.deepEqual(it.reasons, []);
    assert.equal(it.sticky, false);
  }
});

test('add: a reply with pictures is sticky for image, and one with files for file', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: 'Here it is.', images: [{ id: 'img-1', type: 'image/png' }] }));
  s.unread.add(entry('pm', { text: 'The log.', files: [{ id: 'file-1', name: 'build.log', type: 'text/plain', bytes: 9 }] }));
  s.unread.add(entry('pm', { text: 'Both.', quiet: true, images: [{ id: 'img-2', type: 'image/png' }] }));
  const [pic, file, both] = s.unread.list().items;
  assert.deepEqual(pic.reasons, ['image']);
  assert.deepEqual(file.reasons, ['file']);
  assert.deepEqual(both.reasons, ['quiet', 'image']);
  assert.ok([pic, file, both].every((it) => it.sticky));
});

test('add: only PM entries become unread; owner, tool, event and system entries never do', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  for (const role of ['owner', 'tool', 'event', 'system']) s.unread.add(entry(role, { quiet: true }));
  s.unread.add(null);
  s.unread.add({});
  assert.equal(s.unread.list().count, 0);
  assert.equal(s.emitted.length, 0, 'no change, no event');
});

test('add: an entry already in the list is not added twice', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const e = entry('pm', { text: 'Once.' });
  s.unread.add(e);
  s.unread.add(e);
  assert.equal(s.unread.list().count, 1);
  assert.equal(s.emitted.length, 1);
});

test('preview: the first non-empty line, trimmed and cut to 120 characters', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: '\n\n   Hello there   \nsecond line' }));
  s.unread.add(entry('pm', { text: 'x'.repeat(300) }));
  s.unread.add(entry('pm', { text: '', images: [{ id: 'img-3', type: 'image/png' }] }));
  const [hello, long, pictureOnly] = s.unread.list().items;
  assert.equal(hello.preview, 'Hello there');
  assert.equal(long.preview.length, 120);
  assert.ok(long.preview.endsWith('...'));
  assert.equal(pictureOnly.preview, '');
});

// ---- ticking, clearing and flagging ----

test('markRead: removes the ids given and tells the app; an unknown id changes nothing', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm', { text: 'A.' });
  const b = entry('pm', { text: 'B.' });
  s.unread.add(a);
  s.unread.add(b);
  const before = s.emitted.length;
  const list = s.unread.markRead([a.id]);
  assert.deepEqual(ids(list), [b.id]);
  assert.equal(list.count, 1);
  assert.deepEqual(s.emitted.at(-1), list);
  assert.equal(s.emitted.length, before + 1);
  s.unread.markRead(['e-nope']);
  assert.equal(s.emitted.length, before + 1, 'no change, no event');
});

test('markRead with auto: quiet and plain entries are removed; entries that need attention are kept', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const plain = entry('pm', { text: 'Plain.' });
  const quiet = entry('pm', { text: 'Quiet?', quiet: true });
  const flagged = entry('pm', { text: 'Flagged.' });
  s.unread.add(plain);
  s.unread.add(quiet);
  s.unread.flag(flagged, 'Decide on the branch');
  assert.deepEqual(ids(s.unread.markRead([plain.id, quiet.id, flagged.id], { auto: true })), [flagged.id]);
  assert.deepEqual(ids(s.unread.markRead([flagged.id])), [], 'an explicit tick clears an entry that needs attention');
});

test('markAllRead: clears everything, sticky included; a second call changes nothing', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.unread.add(entry('pm', { text: 'Plain.' }));
  s.unread.add(entry('pm', { text: 'Quiet?', quiet: true }));
  const list = s.unread.markAllRead();
  assert.deepEqual(list, { items: [], count: 0, attention: 0 });
  const before = s.emitted.length;
  s.unread.markAllRead();
  assert.equal(s.emitted.length, before);
});

test('autoReadOnReply: the plain replies are cleared, sticky ones and flagged ones stay', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const plain = entry('pm', { text: 'Plain.' });
  const quiet = entry('pm', { text: 'Quiet?', quiet: true });
  const flagged = entry('pm', { text: 'Flagged.' });
  s.unread.add(plain);
  s.unread.add(quiet);
  s.unread.add(flagged);
  s.unread.flag(flagged, 'Decide the branch');
  const list = s.unread.autoReadOnReply();
  assert.deepEqual(ids(list), [quiet.id, flagged.id]);
  assert.equal(list.attention, 1);
  const before = s.emitted.length;
  s.unread.autoReadOnReply();
  assert.equal(s.emitted.length, before, 'nothing plain left, no event');
});

test('flag: sets the attention summary, adds the attention reason and makes the entry sticky', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const plain = entry('pm', { text: 'Plain.' });
  const quiet = entry('pm', { text: 'Quiet.', quiet: true });
  s.unread.add(plain);
  s.unread.add(quiet);
  s.unread.flag(plain, 'Approve the deploy');
  s.unread.flag(quiet, 'Pick one');
  const [p, q] = s.unread.list().items;
  assert.equal(p.attention, 'Approve the deploy');
  assert.deepEqual(p.reasons, ['attention']);
  assert.equal(p.sticky, true);
  assert.deepEqual(q.reasons, ['quiet', 'attention']);
  assert.equal(s.unread.list().attention, 2);

  s.unread.flag(plain, 'Approve it now');
  assert.equal(s.unread.list().items[0].attention, 'Approve it now', 'a later flag replaces the summary');
  assert.deepEqual(s.unread.list().items[0].reasons, ['attention'], 'and does not repeat the reason');
});

test('flag: an entry not in the list joins it first; a non-PM entry or an empty summary changes nothing', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const late = entry('pm', { text: 'Never added before.' });
  s.unread.flag(late, 'Need you');
  assert.deepEqual(ids(s.unread.list()), [late.id]);
  assert.equal(s.unread.list().items[0].attention, 'Need you');

  const before = s.emitted.length;
  s.unread.flag(entry('owner', { text: 'Not a PM entry.' }), 'Need you');
  s.unread.flag(late, '   ');
  assert.equal(s.unread.list().count, 1);
  assert.equal(s.emitted.length, before, 'no change, no event');
});

// ---- which doc a reply came from ----

test('docId: a reply tagged with the doc it came from keeps that id; a plain PM reply has none', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const tagged = entry('pm', { text: 'Fixed the table.', docId: 'doc-sub-3' });
  const plain = entry('pm', { text: 'Done.' });
  s.unread.add(tagged);
  s.unread.add(plain);
  const [a, b] = s.unread.list().items;
  assert.equal(a.docId, 'doc-sub-3');
  assert.equal(b.docId, null);
});

test('docId: flag keeps the doc id, both for an entry already in the list and for one that joins it', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const inList = entry('pm', { text: 'Pick one', docId: 'doc-a' });
  s.unread.add(inList);
  s.unread.flag(inList, 'Pick one');
  const late = entry('pm', { text: 'Approve', docId: 'doc-b' });
  s.unread.flag(late, 'Approve');
  const [a, b] = s.unread.list().items;
  assert.equal(a.docId, 'doc-a');
  assert.equal(a.attention, 'Pick one');
  assert.equal(b.docId, 'doc-b');
});

test('docId: an item saved before docId was kept loads with docId null', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  fs.mkdirSync(path.join(s.home, 'pm'), { recursive: true });
  store.writeJson(path.join(s.home, 'pm', 'unread.json'), {
    items: [{ id: 'e-old', ts: '2026-10-01T10:00:00.000Z', preview: 'old', sticky: false, reasons: [], attention: null }],
  });
  const again = unreadModule.create(s.ctx);
  assert.equal(again.list().items[0].docId, null);
  assert.equal(again.list().count, 1);
});

// ---- the cap, the transcript window and the saved file ----

test('cap: over 500 items the oldest go first, and the item that needs attention stays', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const first = entry('pm', { text: 'Flagged early.' });
  s.unread.add(first);
  s.unread.flag(first, 'Decide this');
  for (let i = 0; i < 505; i += 1) s.unread.add(entry('pm', { text: `plain ${i}` }));
  const list = s.unread.list();
  assert.equal(list.count, 500);
  assert.equal(list.items[0].id, first.id);
  assert.equal(list.attention, 1);
  // 506 items were made: the six oldest plain replies went, so the next one up is "plain 6".
  assert.equal(list.items[1].preview, 'plain 6');
  assert.equal(list.items.at(-1).preview, 'plain 504');
});

test('persistence: the list is saved to pm/unread.json, and a new module on the same home reads it back', (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = entry('pm', { text: 'Question?' });
  s.unread.add(a);
  s.unread.flag(entry('pm', { text: 'Decide' }), 'Decide');
  const file = path.join(s.home, 'pm', 'unread.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 2);

  const again = unreadModule.create(s.ctx);
  const list = again.list();
  assert.equal(list.count, 2);
  assert.equal(list.attention, 1);
  assert.equal(list.items[0].id, a.id);
  assert.deepEqual(list.items[0].reasons, ['question']);
});

test('a broken unread.json starts the list empty, is logged, and is replaced by the next change', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-test-'));
  fs.mkdirSync(path.join(home, 'pm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'pm', 'unread.json'), '{"items": [ broken');
  const s = setup(home);
  t.after(() => s.cleanup());
  assert.equal(s.unread.list().count, 0);
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /could not read/);

  s.unread.add(entry('pm', { text: 'Fresh.' }));
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'pm', 'unread.json'), 'utf8'));
  assert.equal(saved.items.length, 1);
});

// ---- the routes and the state snapshot, on the real server ----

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

/** The unread list the server reports now. */
const unreadNow = async () => (await api('GET', '/api/pm/unread')).body;

/** Whether the PM has no turn in flight, as /api/state says. */
const pmIdle = async () => (await api('GET', '/api/state')).body.pm.status === 'idle';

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

  // The PM runs on claude here (the default is an agy model, which would run the real agy).
  fs.mkdirSync(S.home, { recursive: true });
  fs.writeFileSync(path.join(S.home, 'settings.json'), JSON.stringify({ pm: { model: 'claude-sonnet-5-5' } }));

  // An earlier conversation of 400 entries, with its oldest PM reply still unread (a picture, so it stays unread).
  fs.mkdirSync(path.join(S.home, 'pm'), { recursive: true });
  const old = Array.from({ length: 400 }, (_, i) => ({
    id: `e-old-${i}`, ts: '2026-10-01T10:00:00.000Z', role: i % 2 ? 'owner' : 'pm', text: `old ${i}`,
  }));
  fs.writeFileSync(path.join(S.home, 'pm', 'transcript.jsonl'), old.map((e) => `${JSON.stringify(e)}\n`).join(''));
  store.writeJson(path.join(S.home, 'pm', 'unread.json'), {
    items: [{ id: 'e-old-0', ts: old[0].ts, preview: 'old 0', sticky: true, reasons: ['image'], attention: null }],
  });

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

test('unread routes need the token', async () => {
  assert.equal((await api('GET', '/api/pm/unread', undefined, '')).status, 401);
  assert.equal((await api('POST', '/api/pm/unread/read-all', undefined, 'wrong')).status, 401);
  assert.equal((await api('POST', '/api/pm/attention', { summary: 'x' }, '')).status, 401);
});

test('state: the unread list is in the snapshot, and the transcript is only the newest 300 (more says there are older ones)', async () => {
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.unread.count, 1);
  assert.equal(state.unread.items[0].id, 'e-old-0');
  assert.equal(state.transcript.length, 300, 'the oldest unread reply is 400 entries back, and is not sent');
  assert.equal(state.transcript[0].id, 'e-old-100');
  assert.equal(state.transcriptMore, true);
});

test('the control websocket: the snapshot carries unread; ticking sends pm.unread', async () => {
  const conn = await openWs();
  await waitFor('snapshot', () => conn.messages.some((m) => m.type === 'snapshot'));
  const snap = conn.messages.find((m) => m.type === 'snapshot');
  assert.equal(snap.unread.count, 1);

  const read = await api('POST', '/api/pm/unread/read', { ids: ['e-old-0'] });
  assert.equal(read.status, 200);
  assert.equal(read.body.count, 0);
  const sent = await waitFor('pm.unread on the socket', () => conn.messages.find((m) => m.type === 'pm.unread' && m.unread.count === 0));
  assert.deepEqual(sent.unread.items, []);
  conn.ws.close();
});

test('read: ids must be 1 to 200 strings; auto keeps only the ones that need attention', async () => {
  for (const body of [{}, { ids: [] }, { ids: 'e-old-0' }, { ids: [1] }, { ids: [''] }, { ids: Array(201).fill('e-x') }]) {
    const r = await api('POST', '/api/pm/unread/read', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, 'ids must be a list of 1 to 200 ids');
  }
  assert.equal((await unreadNow()).count, 0);
});

test('the PM: a quiet reply is never unread; a plain reply is read when the owner sends the next message', async () => {
  assert.equal((await api('POST', '/api/pm/send', { text: 'QUIET hello' })).status, 200);
  await waitFor('quiet reply in the transcript', async () => (await api('GET', '/api/state')).body.transcript.some((e) => e.role === 'pm' && e.quiet));
  await waitFor('pm idle', pmIdle);
  assert.equal((await unreadNow()).count, 0, 'a quiet reply is not unread');

  assert.equal((await api('POST', '/api/pm/send', { text: 'plain hi' })).status, 200);
  const first = await waitFor('plain reply unread', async () => (await unreadNow()).items[0]);
  assert.equal(first.sticky, false);
  await waitFor('pm idle', pmIdle);

  assert.equal((await api('POST', '/api/pm/send', { text: 'plain again' })).status, 200);
  const next = await waitFor('only the new plain reply is unread', async () => {
    const now = await unreadNow();
    return now.count === 1 && now.items[0].id !== first.id ? now.items[0] : null;
  });
  await waitFor('pm idle', pmIdle);

  // An auto-tick (what the app sends when a row was seen on screen).
  assert.deepEqual((await api('POST', '/api/pm/unread/read', { ids: [next.id], auto: true })).body.items, []);
});

test('needs_attention: the route refuses an empty or long summary; a note while idle flags a new PM entry at once', async () => {
  assert.equal((await api('POST', '/api/pm/attention', { summary: '  ' })).body.error, 'summary is empty');
  assert.equal((await api('POST', '/api/pm/attention', { summary: 'x'.repeat(201) })).status, 400);
  await waitFor('pm idle', pmIdle);

  const ok = await api('POST', '/api/pm/attention', { summary: 'Approve the test deploy' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true });
  const list = await unreadNow();
  assert.equal(list.attention, 1);
  const flagged = list.items.find((it) => it.attention);
  assert.equal(flagged.attention, 'Approve the test deploy');
  assert.ok(flagged.reasons.includes('attention'));
  assert.equal(flagged.preview, 'Approve the test deploy');
});

test('read-all: clears everything, the socket hears it, and the transcript window drops back to 300', async () => {
  const conn = await openWs();
  await waitFor('snapshot', () => conn.messages.some((m) => m.type === 'snapshot'));
  const all = await api('POST', '/api/pm/unread/read-all');
  assert.equal(all.status, 200);
  assert.deepEqual(all.body, { items: [], count: 0, attention: 0 });
  await waitFor('pm.unread on the socket', () => conn.messages.some((m) => m.type === 'pm.unread' && m.unread.count === 0));
  const state = (await api('GET', '/api/state')).body;
  assert.equal(state.transcript.length, 300, 'nothing unread: the last 300 entries');
  conn.ws.close();
});

test('transcript before: the entries before a message, oldest first, up to ?limit= (200 by default, at most 500)', async () => {
  const fifty = await api('GET', '/api/pm/transcript/before/e-old-150?limit=50');
  assert.equal(fifty.status, 200);
  assert.deepEqual(fifty.body.entries.map((e) => e.id), Array.from({ length: 50 }, (_, i) => `e-old-${100 + i}`));
  assert.equal(fifty.body.more, true, 'older entries exist before e-old-100');

  const dflt = await api('GET', '/api/pm/transcript/before/e-old-150');
  assert.equal(dflt.body.entries.length, 150, 'the start of the file is reached, so only 150 come back');
  assert.equal(dflt.body.entries[0].id, 'e-old-0');
  assert.equal(dflt.body.more, false);

  const bad = await api('GET', '/api/pm/transcript/before/e-old-399?limit=abc');
  assert.equal(bad.body.entries.length, 200, 'a bad limit gives the default');
  assert.equal(bad.body.entries[199].id, 'e-old-398');
  assert.equal(bad.body.more, true);

  const big = await api('GET', '/api/pm/transcript/before/e-old-399?limit=5000');
  assert.equal(big.body.entries.length, 399, 'the limit is at most 500');
  assert.equal(big.body.more, false);
});

test('transcript before: needs the owner\'s token, and an id that is in the transcript', async () => {
  assert.equal((await api('GET', '/api/pm/transcript/before/e-old-5', undefined, '')).status, 401);
  const gone = await api('GET', '/api/pm/transcript/before/e-not-there');
  assert.equal(gone.status, 404);
  assert.equal(gone.body.error, 'That message is not in the chat history');
});

test('agents: GET /api/agents/:id needs the token and an agent that exists', async () => {
  assert.equal((await api('GET', '/api/agents/nobody', undefined, '')).status, 401);
  assert.equal((await api('GET', '/api/agents/nobody')).status, 400, 'an unknown agent is refused, as the other agent routes do');
});
