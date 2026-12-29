'use strict';
const { ALL_ON } = require('./fixtures/all-on-permissions');

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Guest share tests (server/guest.js and server/guest-chat.js): tokens, expiry and revoke, the pace and chat limits (each
// hit over the guest's HTTP API with an injected clock), the hard ceilings, pause, the PM's routes (turn gating, caps, the
// leak filter), the note lifecycle, the audit log, the sanitizer, and scope. The docs module is the real one; the PM and
// the Wrappit pages are fakes. The scope tests start the real main server (index.js) with a guest port on an ephemeral port.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const guestLib = require('../server/guest.js');
const chatLib = require('../server/guest-chat.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

const STUB = path.join(__dirname, 'fake', 'wrappit-stub.js');
const FAKE_CLAUDE = path.join(__dirname, 'fake-claude.js');
const REPO = path.resolve(__dirname, '..');
const TOKEN = 'testtoken';
// 2026-11-06 09:00:00 UTC: the fake clock starts here.
const T0 = Date.UTC(2026, 10, 6, 9, 0, 0);
// A shared page token of the right shape (20 to 64 characters).
const SHARED_TOKEN = 'abcdefghijklmnopqrstuvwx';
const SHARED_NAME = 'plans-page';
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

// ---- fakes ----

/**
 * A fake Wrappit pages module. A wrappit link whose token is in `shared` becomes a link to that page; any other wrappit
 * link becomes the placeholder (blocked). A name in `privateNames` (whole word) becomes the placeholder too. Plain text
 * passes through. `onList` runs each time the listing is read (a test uses it to change the PM's turn mid-read).
 */
function fakePages(shared = new Map([[SHARED_TOKEN, SHARED_NAME]]), privateNames = [], onList = null) {
  const re = /https?:\/\/pages\.wrappit\.dev\/([A-Za-z0-9_-]{20,64})\/?|[^\s]*wrappit\.dev[^\s]*/g;
  const nameRe = privateNames.length ? new RegExp(`(?<![a-z0-9-])(?:${privateNames.map((n) => n.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join('|')})(?![a-z0-9-])`, 'g') : null;
  const plain = (seg) => {
    if (!nameRe) return seg ? [{ text: seg }] : [];
    const out = [];
    let last = 0;
    for (const m of seg.matchAll(nameRe)) {
      if (m.index > last) out.push({ text: seg.slice(last, m.index) });
      out.push({ text: "Sam hasn't shared this page yet", blocked: true });
      last = m.index + m[0].length;
    }
    if (last < seg.length) out.push({ text: seg.slice(last) });
    return out;
  };
  return {
    listPages: async () => {
      if (onList) onList();
      return [];
    },
    share: async () => {
      throw new Error('not in this test');
    },
    sharedUrlFor: () => null,
    pageRefs: () => [],
    rewriteText(text) {
      const src = String(text);
      const out = [];
      let last = 0;
      for (const m of src.matchAll(re)) {
        if (m.index > last) out.push(...plain(src.slice(last, m.index)));
        const name = m[1] && shared.get(m[1]);
        if (name) out.push({ text: name, link: { href: `https://pages.wrappit.dev/${m[1]}/`, name } });
        else out.push({ text: "Sam hasn't shared this page yet", blocked: true });
        last = m.index + m[0].length;
      }
      if (last < src.length) out.push(...plain(src.slice(last)));
      return out.length ? out : [{ text: '' }];
    },
  };
}

/** A fake PM: it records what the guest code asks of it. turn is what guestTurn() returns; sendErr makes sendGuest throw. */
function fakePm() {
  const pm = {
    turn: null,
    sent: [],
    replied: [],
    stops: 0,
    // Every call the guest code makes to the PM's guest interface (sendGuest, guestTurn, guestReplied, stop).
    calls: 0,
    sendErr: null,
    sendGuest(g) {
      pm.calls += 1;
      if (pm.sendErr) throw pm.sendErr;
      pm.sent.push(g);
    },
    guestTurn() {
      pm.calls += 1;
      return pm.turn;
    },
    guestReplied(name) {
      pm.calls += 1;
      pm.replied.push(name);
    },
    stop() {
      pm.calls += 1;
      pm.stops += 1;
    },
  };
  return pm;
}

// ---- builders and helpers ----

/** A paragraph node with plain text. */
const P = (text) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });

/**
 * A fresh test world: a temp home, the real docs module, a fake PM, fake pages, and a guest module on a fake clock with fake
 * timers (the timers are kept in s.timers; a test fires one to simulate the 20-second wait). Nothing touches the owner's data.
 */
function setup(opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-guest-'));
  const clock = { t: T0, now: () => clock.t, advance: (ms) => (clock.t += ms) };
  const bus = new EventEmitter();
  const docUpdates = [];
  bus.on('doc.update', (e) => docUpdates.push(e));
  const logs = [];
  const pm = fakePm();
  // Code under test must never touch these: any property read throws.
  const forbidden = (name) =>
    new Proxy(
      {},
      {
        get() {
          throw new Error(`${name} must not be touched by guest code`);
        },
      },
    );
  const env = { ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: STUB, ANVIL_DOCS_SEED: 'off', ...(opts.env || {}) };
  const config = { home, env, token: TOKEN, guestProxy: opts.proxy === true, guestBaseUrl: null, guestPort: 0 };
  const timers = [];
  const ctx = {
    config,
    bus,
    store,
    log: (m) => logs.push(m),
    settings: { get: () => ({ pm: { autoEvents: false } }) },
    pm,
    agents: forbidden('agents'),
    voice: forbidden('voice'),
    desktop: forbidden('desktop'),
    projects: forbidden('projects'),
    doclinks: { linkedFolder: () => null },
  };
  const docs = docsModule.create(ctx, {
    now: clock.now,
    setTimeout: () => 0,
    clearTimeout: () => {},
    digestQuietMs: 20000,
    digestMaxMs: 300000,
  });
  ctx.docs = docs;
  const pages = opts.pages || fakePages();
  const g = guestLib.create(ctx, {
    now: clock.now,
    setTimeout: (fn, ms) => {
      const h = { fn, ms, done: false };
      timers.push(h);
      return h;
    },
    clearTimeout: (h) => {
      if (h) h.done = true;
    },
    pages,
    pm: () => (opts.noPm ? null : pm),
  });
  const s = { home, clock, bus, docUpdates, logs, pm, ctx, config, env, docs, pages, g, timers };
  s.cleanup = async () => {
    await g.close();
    fs.rmSync(home, { recursive: true, force: true });
  };
  return s;
}

/** Calls a docs route the way server/index.js does (method, path, body, query). Rejects with the route's error. */
async function docsCall(s, method, p, body, query = '') {
  const route = s.docs.routes.find((r) => r.method === method && r.re.test(p));
  if (!route) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
  return route.fn(route.re.exec(p), body || {}, new URLSearchParams(query));
}

/**
 * A doc with one paragraph per text, the first one in block b1. Returns the saved doc object. Sub-pages are made with
 * parent (a doc id).
 */
async function makeDoc(s, title, texts = ['Hello from Sam'], parent = null) {
  const made = await docsCall(s, 'POST', '/api/docs', parent ? { title, parent } : { title });
  const doc = made.doc || made;
  const docId = doc.id;
  const ops = texts.map((text, i) => (i === 0 ? { op: 'put', id: 'b1', node: P(text) } : { op: 'put', node: P(text) }));
  if (texts.length) await docsCall(s, 'POST', `/api/docs/${docId}/ops`, { ops });
  return s.docs.findDoc(docId);
}

/** Makes an invite for a doc. Returns { inv, token, link }. */
function makeInvite(s, doc, extra = {}) {
  const out = s.g.createInvite({ doc: doc.id, name: extra.name || 'Sam', days: extra.days, limits: extra.limits });
  return { inv: out.invite, token: out.token, link: out.link, id: out.invite.id };
}

/** An HTTP request to the guest server. Returns { status, headers, json, text }. */
async function gReq(port, method, p, { token, body, type = 'application/json', headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    headers['Content-Type'] = type;
  }
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** A route of the guest module's admin table (or the PM table) called the way index.js does. Rejects with its error. */
async function admin(s, table, method, p, body, query = '') {
  const route = table.find((r) => r.method === method && r.re.test(p));
  if (!route) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
  return route.fn(route.re.exec(p), body || {}, new URLSearchParams(query));
}
const pmCall = (s, method, p, body, query) => admin(s, s.g.pmRoutes, method, p, body, query);
const adminCall = (s, method, p, body, query) => admin(s, s.g.routes, method, p, body, query);

/** The error a promise rejects with, or null when it resolves. */
async function errorOf(promise) {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

/** Waits for the event loop to run a few turns (lets a long-poll register before the test acts). */
const tick = () => new Promise((r) => setTimeout(r, 30));

/**
 * Makes the PM's current guest turn for an invite (fresh counters). A guest turn is only for an invite with chat on, so the
 * helper turns chat on for the stored invite (a test that wants chat off turns it off with the owner's update route).
 */
function turnFor(s, inv, extra = {}) {
  const stored = s.g._internals.state().invites.find((x) => x.id === inv.id);
  if (stored) stored.limits.chatEnabled = true;
  s.pm.turn = { turnId: `t-${crypto.randomBytes(3).toString('hex')}`, inviteId: inv.id, name: inv.name, docId: inv.doc, docTitle: 'Root', replies: 0, notes: 0, ...extra };
  return s.pm.turn;
}

/** The guest's chat messages, from the chat route (no long-poll). */
async function chatOf(port, token, since = '') {
  const r = await gReq(port, 'GET', `/g/api/chat${since === '' ? '' : `?since=${since}`}`, { token });
  return r.json;
}

// The audit file of a world, as lines of text.
const auditText = (s) => (fs.existsSync(s.g._internals.files.auditFile) ? fs.readFileSync(s.g._internals.files.auditFile, 'utf8') : '');

// ---- tokens, expiry and revoke ----

test('tokens: only a hash is saved; the header token works; a token in the query string is refused', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token, id } = makeInvite(s, doc);
  assert.match(token, TOKEN_SHAPE);
  const file = fs.readFileSync(s.g._internals.files.invitesFile, 'utf8');
  assert.equal(file.includes(token), false, 'the token is never written');
  assert.equal(file.includes(guestLib.hashToken(token)), true, 'the hash is');
  assert.equal(s.g._internals.inviteFor(token).id, id);
  await s.g.startServer(0).then(async (srv) => {
    t.after(() => srv.close());
    const ok = await gReq(srv.port, 'GET', '/g/api/me', { token });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.name, 'Sam');
    assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token: 'x'.repeat(43) })).json.error, 'unauthorized');
    const q = await gReq(srv.port, 'GET', `/g/api/me?token=${token}`);
    assert.equal(q.status, 401, 'a token in the query string does nothing');
    const none = await gReq(srv.port, 'GET', '/g/api/me');
    assert.deepEqual(none.json, { error: 'unauthorized' }, 'every auth failure has the same body');
  });
});

test('expiry: an invite stops working at its expiry time', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token } = makeInvite(s, doc, { days: 1 / 24 });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 200);
  s.clock.advance(59 * 60 * 1000);
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 200, 'still good at 59 minutes');
  s.clock.advance(2 * 60 * 1000);
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 401, 'expired after an hour');
});

test('revoke: the token stops at once, and the revoke is idempotent', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token, id } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 200);
  const out = s.g.revokeInvite(id, { ip: 'owner' });
  assert.equal(out.invite.status, 'revoked');
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 401);
  s.g.revokeInvite(id, { ip: 'owner' });
  const audits = auditText(s).split('\n').filter((l) => l.includes('"ev":"invite.revoke"'));
  assert.equal(audits.length, 1, 'one revoke line, however many times it is asked');
});

test('auth failures: a client is blocked for a while after ten bad tokens', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  for (let i = 0; i < 10; i += 1) assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token: 'y'.repeat(43) })).status, 401);
  const blocked = await gReq(srv.port, 'GET', '/g/api/me', { token: 'y'.repeat(43) });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

// ---- limits: defaults, ceilings, floors, and bad values ----

test('limits: defaults; ceilings and floors clamp; a bad value or an unknown key is a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const d = makeInvite(s, doc).inv.limits;
  assert.deepEqual(
    [d.notesPerMin, d.notesPerHour, d.notesPerDay, d.dictatedPerDay, d.maxPending],
    [6, 30, 100, 20, 50],
    'the note defaults',
  );
  assert.equal(d.chatEnabled, false, 'chat is off until Sam turns it on');
  assert.deepEqual([d.chatPerHour, d.chatPerDay, d.chatMaxChars, d.chatCooldownSec], [12, 30, 1000, 5], 'the chat defaults');
  const big = makeInvite(s, doc, {
    limits: { notesPerMin: 999, notesPerHour: -5, chatCooldownSec: 0, chatMaxChars: 99999, chatPerHour: 1000, chatPerDay: 500, chatEnabled: true },
  }).inv.limits;
  assert.equal(big.notesPerMin, 20, 'clamped to the ceiling');
  assert.equal(big.notesPerHour, 0, 'below zero is zero');
  assert.equal(big.chatCooldownSec, 2, 'the cooldown has a floor of two seconds');
  assert.equal(big.chatMaxChars, 2000, 'chat text has a ceiling of 2000');
  assert.equal(big.chatPerHour, 60);
  assert.equal(big.chatPerDay, 200);
  assert.equal(big.chatEnabled, true, 'Sam may turn chat on at create');
  const err = await errorOf(Promise.resolve().then(() => s.g.createInvite({ doc: doc.id, name: 'X', limits: { bogus: 1 } })));
  assert.equal(err.status, 400);
  assert.equal(err.message, 'unknown limit bogus');
  assert.equal((await errorOf(Promise.resolve().then(() => s.g.createInvite({ doc: doc.id, name: 'X', limits: { chatEnabled: 'yes' } })))).status, 400);
  assert.equal((await errorOf(Promise.resolve().then(() => s.g.createInvite({ doc: doc.id, name: 'X', limits: { notesPerMin: 'abc' } })))).status, 400);
  const { id } = makeInvite(s, doc);
  const upd = await adminCall(s, 'POST', `/api/guest/invites/${id}/update`, { limits: { chatPerHour: 61, chatMaxChars: 5000 } });
  assert.equal(upd.invite.limits.chatPerHour, 60, 'the update route clamps too');
  assert.equal(upd.invite.limits.chatMaxChars, 2000);
  assert.equal((await errorOf(adminCall(s, 'POST', `/api/guest/invites/${id}/update`, { limits: { nope: 1 } }))).status, 400, 'unknown key on update');
  assert.equal((await errorOf(adminCall(s, 'POST', `/api/guest/invites/${id}/update`, { limits: { chatEnabled: 1 } }))).status, 400);
});

test('limits: the global chat-per-day cap comes from ANVIL_GUEST_CHAT_PER_DAY, with a default of 100', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-guest-'));
  const { _internals } = guestLib.create({ config: { home, env: {} }, bus: new EventEmitter(), docs: {}, log: () => {} }, { pm: () => null });
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(_internals.chatPerDayAll, 100);
  assert.equal(_internals.chatPerDayAllOf({}), 100);
  assert.equal(_internals.chatPerDayAllOf({ ANVIL_GUEST_CHAT_PER_DAY: '' }), 100);
  assert.equal(_internals.chatPerDayAllOf({ ANVIL_GUEST_CHAT_PER_DAY: '7' }), 7);
  assert.equal(_internals.chatPerDayAllOf({ ANVIL_GUEST_CHAT_PER_DAY: 'lots' }), 100);
  assert.equal(_internals.chatPerDayAllOf({ ANVIL_GUEST_CHAT_PER_DAY: '-3' }), 100);
  assert.equal(_internals.chatPerDayAllOf({ ANVIL_GUEST_CHAT_PER_DAY: '99999' }), 10000);
});

// ---- pace caps: each friendly 429, hit over HTTP with the injected clock ----

test('pace: each note cap answers 429 with its friendly message (minute, hour, day, pending, dictation)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const note = (token, extra = {}) => gReq(srv.port, 'POST', '/g/api/notes', { token, body: { doc: doc.id, text: 'A note', ...extra } });

  // Minute: two a minute.
  let tok = makeInvite(s, doc, { limits: { notesPerMin: 2 } }).token;
  assert.equal((await note(tok)).status, 201);
  assert.equal((await note(tok)).status, 201);
  let r = await note(tok);
  assert.equal(r.status, 429);
  assert.match(r.json.message, /^Slow down a little: you can add another note in \d+ seconds\.$/);
  assert.equal(r.json.error, 'minute');
  assert.ok(r.json.retryAfter >= 1 && r.json.retryAfter <= 60);
  assert.ok(Number(r.headers.get('retry-after')) >= 1, 'the Retry-After header is set');
  s.clock.advance(61 * 1000);
  assert.equal((await note(tok)).status, 201, 'a minute later a note is allowed');

  // Hour: two an hour, with a generous minute.
  tok = makeInvite(s, doc, { limits: { notesPerMin: 20, notesPerHour: 2 } }).token;
  assert.equal((await note(tok)).status, 201);
  assert.equal((await note(tok)).status, 201);
  r = await note(tok);
  assert.equal(r.json.error, 'hour');
  assert.match(r.json.message, /^You've added a lot of notes this hour\. Try again in \d+ minutes\.$/);

  // Day: two a day.
  tok = makeInvite(s, doc, { limits: { notesPerMin: 20, notesPerHour: 200, notesPerDay: 2 } }).token;
  assert.equal((await note(tok)).status, 201);
  assert.equal((await note(tok)).status, 201);
  r = await note(tok);
  assert.equal(r.json.error, 'day');
  assert.equal(r.json.message, 'Daily note limit reached. Try again tomorrow.');

  // Pending: two waiting for the owner.
  tok = makeInvite(s, doc, { limits: { notesPerMin: 20, maxPending: 2 } }).token;
  assert.equal((await note(tok)).status, 201);
  assert.equal((await note(tok)).status, 201);
  r = await note(tok);
  assert.equal(r.json.error, 'pending');
  assert.equal(r.json.message, 'You have many notes waiting for review. Wait for Sam to look at them.');

  // Dictation: one a day, typed notes still go.
  tok = makeInvite(s, doc, { limits: { notesPerMin: 20, dictatedPerDay: 1 } }).token;
  assert.equal((await note(tok, { dictated: true })).status, 201);
  r = await note(tok, { dictated: true });
  assert.equal(r.json.error, 'dictated_day');
  assert.equal(r.json.message, 'Dictation limit reached for today. You can still type notes.');
  assert.equal((await note(tok)).status, 201, 'typed notes are not limited by dictation');

  // Dictation off, and notes off.
  tok = makeInvite(s, doc, { limits: { notesPerMin: 20, dictatedPerDay: 0 } }).token;
  r = await note(tok, { dictated: true });
  assert.equal(r.json.error, 'dictation_off');
  tok = makeInvite(s, doc, { limits: { notesPerMin: 0 } }).token;
  r = await note(tok);
  assert.equal(r.json.error, 'off');
  assert.equal(r.status, 429);
});

test('pace: the usage counters show the notes and the dictated notes', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token, id } = makeInvite(s, doc, { limits: { notesPerMin: 20 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/notes', { token, body: { doc: doc.id, text: 'typed' } });
  await gReq(srv.port, 'POST', '/g/api/notes', { token, body: { doc: doc.id, text: 'spoken', dictated: true } });
  const list = (await adminCall(s, 'GET', '/api/guest/invites', undefined, `doc=${doc.id}`)).invites.find((x) => x.id === id);
  assert.equal(list.usage.notes, 2);
  assert.equal(list.usage.dictated, 1);
  assert.equal(list.usage.today.notes, 2);
  assert.equal(list.usage.today.dictated, 1);
  assert.equal(list.usage.chat.messages, 0, 'no chat yet');
});

// ---- pause ----

test('pause: everything but /g/api/me answers 403 "paused"; resume restores it; pause stops a running guest turn', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true, notesPerMin: 20 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  turnFor(s, inv.inv);
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { paused: true });
  assert.equal(s.pm.stops, 1, 'the running guest turn is stopped');
  const me = await gReq(srv.port, 'GET', '/g/api/me', { token: inv.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.paused, true);
  const tree = await gReq(srv.port, 'GET', '/g/api/tree', { token: inv.token });
  assert.equal(tree.status, 403);
  assert.deepEqual(tree.json, { error: 'paused', message: 'Sam has paused your access for now.' });
  assert.equal((await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'x' } })).status, 403);
  assert.equal((await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'hi' } })).status, 403);
  assert.equal((await gReq(srv.port, 'GET', '/g/api/chat', { token: inv.token })).status, 403);
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { paused: false });
  assert.equal((await gReq(srv.port, 'GET', '/g/api/tree', { token: inv.token })).status, 200, 'resumed');
  // Pausing when the turn is for someone else stops nothing.
  const other = makeInvite(s, doc, { name: 'Other' });
  turnFor(s, other.inv);
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { paused: true });
  assert.equal(s.pm.stops, 1, 'a turn for another invite is left alone');
});

test('pause: an open doc long-poll ends with 403 "paused"', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token, id } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const waiting = gReq(srv.port, 'GET', `/g/api/doc/${doc.id}?since=${doc.rev}`, { token });
  await tick();
  assert.equal(s.g._internals.waiterCount(), 1);
  await adminCall(s, 'POST', `/api/guest/invites/${id}/update`, { paused: true });
  const r = await waiting;
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'paused');
});

// ---- the doc long-poll ----

test('doc long-poll: a note wakes the guest\'s wait; a wait with nothing new gives unchanged after its timer', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const waiting = gReq(srv.port, 'GET', `/g/api/doc/${doc.id}?since=${doc.rev}`, { token });
  await tick();
  await gReq(srv.port, 'POST', '/g/api/notes', { token, body: { doc: doc.id, text: 'wake up' } });
  const woke = await waiting;
  assert.equal(woke.status, 200);
  assert.equal(woke.json.id, doc.id);
  // A second wait: fire its timer by hand (the guest's 20 seconds) and expect unchanged.
  const again = gReq(srv.port, 'GET', `/g/api/doc/${doc.id}?since=${doc.rev}`, { token });
  await tick();
  const timer = s.timers.filter((h) => h.ms === 20 * 1000 && !h.done).at(-1);
  assert.ok(timer, 'a 20 second timer is set');
  timer.fn();
  const quiet = await again;
  assert.deepEqual(quiet.json, { unchanged: true, rev: doc.rev });
});

test('doc long-poll: at most four waits per invite (the fifth is a 429)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token, id } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const waits = [1, 2, 3, 4].map(() => gReq(srv.port, 'GET', `/g/api/doc/${doc.id}?since=${doc.rev}`, { token }));
  await tick();
  const fifth = await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}?since=${doc.rev}`, { token });
  assert.equal(fifth.status, 429);
  await adminCall(s, 'POST', `/api/guest/invites/${id}/update`, { paused: true });
  await Promise.all(waits);
});

// ---- chat: the gates, each hit over HTTP ----

test('/g/api/me says chat is off on a default invite, and on once the owner turns it on', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const me = async () => (await gReq(srv.port, 'GET', '/g/api/me', { token: inv.token })).json;
  assert.equal((await me()).chat.enabled, false, 'a default invite has chat off');
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { limits: { chatEnabled: true } });
  assert.equal((await me()).chat.enabled, true);
});

test('chat gates: off by default; length; cooldown; busy; the hour and day caps; the friendly answers', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const send = (token, text, extra = {}) => gReq(srv.port, 'POST', '/g/api/chat', { token, body: { text, ...extra } });

  // Off by default: a friendly 429 and nothing reaches the PM.
  let r = await send(inv.token, 'hello');
  assert.equal(r.status, 429);
  assert.deepEqual(r.json, {
    error: 'chat_off',
    message: 'Chat is off. Sam can turn it on. You can still leave a sticky note with the Note button.',
  });
  assert.equal(s.pm.sent.length, 0);

  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { limits: { chatEnabled: true } });
  // Length.
  r = await send(inv.token, 'x'.repeat(1001));
  assert.equal(r.status, 429);
  assert.equal(r.json.message, 'Messages can be up to 1000 characters.');
  assert.equal((await send(inv.token, '   ')).status, 400, 'an empty message is a 400');

  // A good message goes to the PM, with the invite, name, doc and title.
  r = await send(inv.token, 'hello there');
  assert.equal(r.status, 202);
  assert.equal(typeof r.json.id, 'number');
  assert.deepEqual(s.pm.sent[0], { inviteId: inv.id, name: 'Sam', docId: doc.id, docTitle: 'Plans', text: 'hello there' });

  // Cooldown: five seconds between messages by default.
  r = await send(inv.token, 'again');
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'cooldown');
  assert.equal(r.json.message, 'Give me a few seconds between messages.');
  assert.ok(r.json.retryAfter >= 1 && r.json.retryAfter <= 5);

  // Busy: after the cooldown, the message before has no answer yet.
  s.clock.advance(6 * 1000);
  r = await send(inv.token, 'again');
  assert.equal(r.status, 409);
  assert.equal(r.json.message, 'Still working on your last message.');
  assert.equal(s.pm.sent.length, 1, 'a busy message does not reach the PM');
  const busy = await chatOf(srv.port, inv.token);
  assert.equal(busy.busy, true);
  assert.equal(busy.messages.length, 1);
  assert.equal(busy.messages[0].role, 'guest');

  // The PM answers; the chat is free again.
  turnFor(s, inv.inv);
  assert.equal((await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Hi Sam' })).ok, true);
  assert.equal((await chatOf(srv.port, inv.token)).busy, false);
  s.clock.advance(6 * 1000);
  assert.equal((await send(inv.token, 'and another')).status, 202);
});

test('chat gates: the hour cap and the day cap each answer 429 with their message', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const send = (token, text) => gReq(srv.port, 'POST', '/g/api/chat', { token, body: { text } });
  const answer = (inv) => {
    turnFor(s, inv);
    return pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'ok' });
  };

  // Hour: two messages an hour.
  const hour = makeInvite(s, doc, { limits: { chatEnabled: true, chatPerHour: 2, chatCooldownSec: 2, chatPerDay: 30 } });
  assert.equal((await send(hour.token, 'one')).status, 202);
  await answer(hour.inv);
  s.clock.advance(3000);
  assert.equal((await send(hour.token, 'two')).status, 202);
  await answer(hour.inv);
  s.clock.advance(3000);
  let r = await send(hour.token, 'three');
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'chat_hour');
  assert.match(r.json.message, /^That's a lot of messages this hour\. Try again in \d+ minutes\.$/);
  assert.ok(r.json.retryAfter > 0);

  // Day: one message a day.
  const day = makeInvite(s, doc, { limits: { chatEnabled: true, chatPerDay: 1, chatCooldownSec: 2 } });
  assert.equal((await send(day.token, 'one')).status, 202);
  await answer(day.inv);
  s.clock.advance(3000);
  r = await send(day.token, 'two');
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'chat_day');
  assert.equal(r.json.message, 'Daily chat limit reached. Try again tomorrow.');
});

test('chat gates: the all-guests day cap (ANVIL_GUEST_CHAT_PER_DAY), and the PM refusing a message', async (t) => {
  const s = setup({ env: { ANVIL_GUEST_CHAT_PER_DAY: '1' } });
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const a = makeInvite(s, doc, { name: 'A', limits: { chatEnabled: true, chatCooldownSec: 2 } });
  const b = makeInvite(s, doc, { name: 'B', limits: { chatEnabled: true, chatCooldownSec: 2 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const send = (token, text) => gReq(srv.port, 'POST', '/g/api/chat', { token, body: { text } });
  assert.equal((await send(a.token, 'hi')).status, 202);
  const over = await send(b.token, 'hi');
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'chat_day_all');
  assert.equal(over.json.message, 'Chat is used up for today. Try again tomorrow.');
  assert.equal(s.pm.sent.length, 1);
});

test('chat: when the PM refuses a message, busy (429) and still-working (409) are friendly and nothing is counted', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const c = makeInvite(s, doc, { name: 'C', limits: { chatEnabled: true, chatCooldownSec: 2 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const send = (token, text) => gReq(srv.port, 'POST', '/g/api/chat', { token, body: { text } });
  s.pm.sendErr = Object.assign(new Error('busy'), { status: 429 });
  let r = await send(c.token, 'hi');
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'pm_busy');
  assert.equal(r.json.message, 'The helper is busy right now. Try again in a moment.');
  // The cooldown is kept on a refused send: an immediate retry waits.
  assert.equal((await send(c.token, 'hi')).json.error, 'cooldown');
  s.clock.advance(3000);
  s.pm.sendErr = Object.assign(new Error('again'), { status: 409 });
  r = await send(c.token, 'hi');
  assert.equal(r.status, 409);
  assert.equal(r.json.message, 'Still working on your last message.');
  s.pm.sendErr = null;
  const counted = (await adminCall(s, 'GET', '/api/guest/invites', undefined, `doc=${doc.id}`)).invites.find((x) => x.id === c.id);
  assert.equal(counted.usage.chat.messages, 0, 'refused messages are not counted');
});

test('chat: with no PM running the guest gets a friendly 503', async (t) => {
  const s = setup({ noPm: true });
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const r = await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'hi' } });
  assert.equal(r.status, 503);
  assert.equal(r.json.message, 'The helper is not running right now. Try again in a moment.');
});

test('chat: the usage counters and the chat history (last 100, numbers keep counting after a clear)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true, chatCooldownSec: 2, chatPerHour: 60, chatPerDay: 200 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'first MARKER-CHAT-123' } });
  const counted = (await adminCall(s, 'GET', '/api/guest/invites', undefined, `doc=${doc.id}`)).invites.find((x) => x.id === inv.id);
  assert.equal(counted.usage.chat.messages, 1);
  assert.equal(counted.usage.chat.today.messages, 1);
  assert.ok(counted.usage.chat.lastChatAt);
  const page = await chatOf(srv.port, inv.token, '0');
  assert.equal(page.messages[0].text, 'first MARKER-CHAT-123');
  const first = page.messages[0].n;
  const cleared = await gReq(srv.port, 'DELETE', '/g/api/chat', { token: inv.token });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await chatOf(srv.port, inv.token)).messages, []);
  s.clock.advance(3000);
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'second' } });
  const after = await chatOf(srv.port, inv.token);
  assert.equal(after.messages.length, 1);
  assert.ok(after.messages[0].n > first, 'numbers keep counting after a clear');
  assert.match(auditText(s), /"ev":"chat\.clear"/);
});

test('chat: the history keeps the last 100 messages', () => {
  const chat = { next: 1, messages: [] };
  for (let i = 0; i < 150; i += 1) chatLib.appendMessage(chat, { role: 'guest', text: `m${i}`, ts: 'x' });
  assert.equal(chat.messages.length, 100);
  assert.equal(chat.messages[0].text, 'm50');
  assert.equal(chat.messages[99].n, 150);
});

test('chat long-poll: a PM reply wakes the guest\'s wait; pause ends it; four waits at most', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const waiting = gReq(srv.port, 'GET', '/g/api/chat?since=0', { token: inv.token });
  await tick();
  turnFor(s, inv.inv);
  await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Here you go' });
  const woke = await waiting;
  assert.equal(woke.status, 200);
  assert.equal(woke.json.messages.length, 1);
  assert.deepEqual(
    { role: woke.json.messages[0].role, text: woke.json.messages[0].text },
    { role: 'pm', text: 'Here you go' },
  );
  // Nothing newer: the wait ends with its timer and an empty list.
  const quiet = gReq(srv.port, 'GET', `/g/api/chat?since=${woke.json.messages[0].n}`, { token: inv.token });
  await tick();
  s.timers.filter((h) => h.ms === 20 * 1000 && !h.done).at(-1).fn();
  assert.deepEqual((await quiet).json.messages, []);
  // Pause ends a wait.
  const paused = gReq(srv.port, 'GET', `/g/api/chat?since=${woke.json.messages[0].n}`, { token: inv.token });
  await tick();
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { paused: true });
  assert.equal((await paused).json.error, 'paused');
});

test('chat: the guest sees a shared page as a link, and a page the owner has not shared as the placeholder', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  turnFor(s, inv.inv);
  const shared = await pmCall(s, 'POST', '/api/guest/pm/reply', { text: `Read it at https://pages.wrappit.dev/${SHARED_TOKEN}/ or https://wrappit.dev/v/secret` });
  assert.equal(shared.ok, true);
  const msg = chatLib.messagesAfter(s.g._internals.chatOf(inv.id), null)[0];
  assert.equal(msg.role, 'pm');
  assert.deepEqual(msg.links, [{ href: `https://pages.wrappit.dev/${SHARED_TOKEN}/`, name: SHARED_NAME }]);
  assert.equal(msg.text.includes('wrappit.dev'), false, 'the owner link is gone');
  assert.equal(msg.text.includes('secret'), false);
  assert.equal(msg.text.includes(SHARED_NAME), true, 'the page name stays as the link text');
});

// ---- the PM's routes ----

test('pm routes: 403 with no guest turn, for every route; the turn\'s invite only', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const other = await makeDoc(s, 'Other');
  const inv = makeInvite(s, doc);
  for (const [method, p, body] of [
    ['GET', '/api/guest/pm/pages'],
    ['GET', `/api/guest/pm/page`],
    ['POST', '/api/guest/pm/note', { page_id: doc.id, text: 'x' }],
    ['POST', '/api/guest/pm/reply', { text: 'x' }],
  ]) {
    const err = await errorOf(pmCall(s, method, p, body, `id=${doc.id}`));
    assert.equal(err.status, 403, `${method} ${p} with no turn`);
    assert.equal(err.message, 'no guest turn is running');
  }
  turnFor(s, inv.inv);
  const tree = await pmCall(s, 'GET', '/api/guest/pm/pages');
  assert.deepEqual(tree.pages.map((x) => x.id), [doc.id]);
  const err = await errorOf(pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${other.id}`));
  assert.equal(err.status, 403, 'a doc outside the tree is a 403');
  assert.equal((await errorOf(pmCall(s, 'GET', '/api/guest/pm/page', undefined, ''))).status, 403, 'no id is a 403');
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/note', { page_id: other.id, text: 'x' }))).status, 403);
  // A paused invite is shut for the PM too.
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { paused: true });
  assert.equal((await errorOf(pmCall(s, 'GET', '/api/guest/pm/pages'))).status, 403);
});

test('pm page: plain text with block ids, the owner link removed, the guest\'s view; 40 KB cap', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans', ['Plan one https://wrappit.dev/v/owner-secret-link', 'Second line']);
  const inv = makeInvite(s, doc);
  turnFor(s, inv.inv);
  const page = await pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${doc.id}`);
  assert.equal(page.id, doc.id);
  assert.equal(page.title, 'Plans');
  assert.match(page.text, /^Title: Plans\n\[b1\] /);
  assert.match(page.text, /\n\[b2\] Second line$/);
  assert.equal(page.text.includes('wrappit.dev'), false, 'no owner link');
  assert.equal(page.text.includes('owner-secret-link'), false);
  assert.equal(page.truncated, false);
  // The same text the guest reads.
  const guestView = await (async () => {
    const srv = await s.g.startServer(0);
    try {
      return await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
    } finally {
      await srv.close();
    }
  })();
  assert.equal(JSON.stringify(guestView.json).includes('wrappit.dev'), false, 'the guest copy has no owner link either');
  // A doc over 40 KB is cut.
  const big = await makeDoc(s, 'Big', Array.from({ length: 8 }, () => 'x'.repeat(8000)), doc.id);
  const bigInv = makeInvite(s, big, { name: 'Big' });
  turnFor(s, bigInv.inv, { docId: big.id });
  const cut = await pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${big.id}`);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 40 * 1024 + 80);
  assert.match(cut.text, /cut short: the page is longer than 40 KB/);
});

test('pm note: three per turn; on the owner\'s tray with via pm; the guest\'s own caps are not used', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { notesPerMin: 1, maxPending: 1 } });
  turnFor(s, inv.inv);
  const first = await pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, block_id: 'b1', quote: 'Hello', text: 'Maybe add a date.' });
  assert.equal(first.status, 201);
  assert.equal(first.body.note.via, 'pm');
  assert.equal(first.body.note.status, 'pending');
  await pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'Second.' });
  await pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'Third.' });
  const fourth = await errorOf(pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'Fourth.' }));
  assert.equal(fourth.status, 429, 'the fourth note in one turn is refused');
  const tray = s.g._internals.state().notes.filter((n) => n.invite === inv.id);
  assert.equal(tray.length, 3);
  assert.ok(tray.every((n) => n.via === 'pm'));
  const counted = (await adminCall(s, 'GET', '/api/guest/invites', undefined, `doc=${doc.id}`)).invites.find((x) => x.id === inv.id);
  assert.equal(counted.usage.notes, 0, 'the PM notes do not use the guest\'s note caps');
  const adminNotes = await adminCall(s, 'GET', '/api/guest/notes', undefined, `doc=${doc.id}&status=pending`);
  assert.equal(adminNotes.notes.length, 3);
  // The guest sees its helper\'s notes, tagged.
  const srv = await s.g.startServer(0);
  try {
    const view = await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
    assert.equal(view.json.notes.length, 3);
    assert.equal(view.json.notes[0].via, 'pm');
  } finally {
    await srv.close();
  }
});

test('pm reply: a refused reply does not use up one of the three; six attempts at most per turn', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  const leaks = [
    [`the token is ${TOKEN}`, /a secret/],
    [`hex ${'ab12'.repeat(12)}`, /a long hex code/],
    [`see ${s.home}/notes.txt`, /a file path/],
    ['key ' + ['sk', 'ant', 'api03', 'abc'].join('-'), /a key/],
    ['-----BEGIN RSA ' + 'PRIVATE KEY-----', /a private key/],
    [`home is ${s.home}`, /a file path/],
  ];
  for (const [text, why] of leaks) {
    turnFor(s, inv.inv);
    const err = await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text }));
    assert.equal(err.status, 422, text);
    assert.match(err.message, why);
    assert.match(err.message, /Rephrase it without it\.$/);
  }
  assert.equal(s.pm.replied.length, 0, 'a refused reply is not sent');
  assert.equal(s.g._internals.state().notes.length, 0);
  assert.equal(chatLib.messagesAfter(s.g._internals.chatOf(inv.id), null).length, 0, 'nothing stored');
  // Two refused, then three that go out: the three replies are all there, the fourth is a 429.
  const turn = turnFor(s, inv.inv);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: TOKEN }))).status, 422);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: `${s.home}/x` }))).status, 422);
  assert.deepEqual(await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Hello Sam' }), { ok: true });
  assert.deepEqual(await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Second line' }), { ok: true });
  assert.deepEqual(await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Third line' }), { ok: true });
  assert.equal(turn.replies, 3);
  assert.equal(turn.attempts, 5, 'every attempt is counted for the attempt cap');
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'one more' }))).status, 429);
  assert.deepEqual(s.pm.replied, [inv.inv.name, inv.inv.name, inv.inv.name], 'the PM hears of each reply sent');
  // Six attempts in one turn, all refused: the seventh is a 429 even though no reply went out.
  const sixTurn = turnFor(s, inv.inv);
  for (let i = 0; i < 6; i += 1) assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: TOKEN }))).status, 422);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'fine words' }))).status, 429, 'the attempt cap');
  assert.equal(sixTurn.replies, 0);
  // Empty and too long are 400, and do not count as attempts.
  const emptyTurn = turnFor(s, inv.inv);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: '   ' }))).status, 400);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'x'.repeat(2001) }))).status, 400);
  assert.equal(emptyTurn.attempts || 0, 0);
});

test('pm reply and note: a turn that ends while the page list is read gets nothing', async (t) => {
  const s = setup({ pages: fakePages(new Map(), [], () => { s.pm.turn = { ...s.pm.turn, turnId: 'a-different-turn' }; }) });
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  turnFor(s, inv.inv);
  const reply = await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'Hi there' }));
  assert.equal(reply.status, 403, 'a different turn after the read: refused');
  assert.equal(s.pm.replied.length, 0);
  turnFor(s, inv.inv);
  const note = await errorOf(pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'A note' }));
  assert.equal(note.status, 403);
  assert.equal(s.g._internals.state().notes.length, 0, 'no note from a turn that changed');
});

test('pm: turning chat off mid-turn stops the turn\'s reads, notes and replies', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  turnFor(s, inv.inv);
  assert.ok(await pmCall(s, 'GET', '/api/guest/pm/pages'));
  await adminCall(s, 'POST', `/api/guest/invites/${inv.id}/update`, { limits: { chatEnabled: false } });
  assert.equal((await errorOf(pmCall(s, 'GET', '/api/guest/pm/pages'))).status, 403);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'hi' }))).status, 403);
  assert.equal((await errorOf(pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'x' }))).status, 403);
});

test('chat busy: a message is busy until its turn is seen to end, and the time limit is one minute', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true, chatCooldownSec: 2 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'first' } });
  // The turn is running: busy.
  s.pm.turn = { turnId: 'run-1', inviteId: inv.id, name: 'Sam', docId: doc.id, docTitle: 'Plans', replies: 0, notes: 0 };
  assert.equal((await chatOf(srv.port, inv.token)).busy, true);
  // The turn ends with no reply: the chat is free again, without waiting for the time limit.
  s.pm.turn = null;
  assert.equal((await chatOf(srv.port, inv.token)).busy, false);
  s.clock.advance(3000);
  assert.equal((await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'second' } })).status, 202);
  // Not seen running (queued, say): busy for a minute, then free.
  s.clock.advance(59 * 1000);
  assert.equal((await chatOf(srv.port, inv.token)).busy, true);
  s.clock.advance(2 * 1000);
  assert.equal((await chatOf(srv.port, inv.token)).busy, false, 'a minute is the limit now, not three');
});

// ---- owner links split across marks: the whole run is rewritten as one text ----

test('split owner link: a Wrappit address cut by bold, italic or a comment mark is hidden (guest copy)', () => {
  const s = setup();
  const { sanitizeBlock } = s.g._internals;
  const rewrite = (text) => s.pages.rewriteText(text);
  const para = (...parts) => ({ id: 'b1', node: { type: 'paragraph', content: parts } });
  const cases = [
    [{ type: 'text', text: 'see https://wrap' }, { type: 'text', text: 'pit.dev/v/secret', marks: [{ type: 'bold' }] }],
    [{ type: 'text', text: 'see https://wrap' }, { type: 'text', text: 'pit.dev/v/secret', marks: [{ type: 'italic' }] }],
    [{ type: 'text', text: 'see https://wrap' }, { type: 'text', text: 'pit.dev/v/secret', marks: [{ type: 'comment', attrs: { id: 'cm-12345678' } }] }],
    [{ type: 'text', text: 'see wrappit.', marks: [{ type: 'bold' }] }, { type: 'text', text: 'dev/v/secret' }],
  ];
  for (const parts of cases) {
    const out = JSON.stringify(sanitizeBlock(para(...parts), rewrite));
    assert.equal(out.includes('wrappit'), false, out);
    assert.equal(out.includes('secret'), false, out);
    assert.equal(out.includes("Sam hasn't shared this page yet"), true, 'the placeholder is there');
  }
  // A plain run with no address keeps its marks.
  const kept = sanitizeBlock(para({ type: 'text', text: 'plain ', marks: [{ type: 'bold' }] }, { type: 'text', text: 'words' }), rewrite);
  assert.deepEqual(kept.node.content[0].marks, [{ type: 'bold' }]);
  return s.cleanup();
});

test('split page name: "secret-" in plain text and "plans" in bold is hidden as a private page', () => {
  const s = setup({ pages: fakePages(new Map(), ['secret-plans']) });
  const { sanitizeBlock } = s.g._internals;
  const block = {
    id: 'b1',
    node: { type: 'paragraph', content: [{ type: 'text', text: 'open secret-' }, { type: 'text', text: 'plans', marks: [{ type: 'bold' }] }, { type: 'text', text: ' today' }] },
  };
  const out = JSON.stringify(sanitizeBlock(block, (text) => s.pages.rewriteText(text)));
  assert.equal(out.includes('secret'), false);
  assert.equal(out.includes('plans'), false);
  assert.equal(out.includes("Sam hasn't shared this page yet"), true);
  return s.cleanup();
});

test('split owner link through the PM page read and the guest doc view alike', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans', ['x']);
  // Build the block directly in the doc: a paragraph whose address is cut by a bold run.
  s.docs.findDoc(doc.id).blocks[0].node = {
    type: 'paragraph',
    content: [{ type: 'text', text: 'read https://wrap' }, { type: 'text', text: 'pit.dev/v/secret', marks: [{ type: 'bold' }] }],
  };
  const inv = makeInvite(s, doc);
  turnFor(s, inv.inv);
  const page = await pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${doc.id}`);
  assert.equal(page.text.includes('wrappit'), false, page.text);
  assert.equal(page.text.includes('secret'), false);
  const srv = await s.g.startServer(0);
  try {
    const view = await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
    assert.equal(JSON.stringify(view.json).includes('wrappit'), false);
    assert.equal(JSON.stringify(view.json).includes('secret'), false);
  } finally {
    await srv.close();
  }
});

// ---- the leak filter's corpus: ordinary replies must pass ----

test('leak filter corpus: 30 ordinary replies pass', () => {
  const secret = ['Xq7_pL2-mZ9vBn4c', 'Kd8rTy1wEs5uHg3jFa0oIb6yNl'].join('');
  const ordinary = [
    'Yes I can take a look at that for you now',
    'I found the plan and the notes are in order',
    'The private key is stored in the vault, not in the repo',
    'We can begin the private key rotation next week',
    'Q3-roadmap is due on the 14th, so please review block 4',
    'Block 4 needs two more sign-offs before the 2027 release',
    'The 2026 numbers look fine to me overall',
    'Score: 10/20 on the 3-part test, nicely done',
    'Use the and/or option in the menu',
    'Coffee at 9:30, then the stand-up with Priya',
    'Let me know if the e-mail goes out tomorrow-ish',
    'Here is a list: one, two, three, four, five.',
    'rootbeer is on sale at the store this week',
    'Use the file in the project folder, not the root directory',
    'Sure - the 2024 numbers look fine to me overall',
    'The release tag is v1.2.3-rc.1 and it is fine',
    'I wrote 4 notes; see the page named plans-page',
    'The task-ant pattern is common in the old code',
    'Thanks! Talk soon.',
    'Check the checksum line in the log for the build',
    'The deadline moved from Friday to Monday, so plan for that',
    'Please look at the second paragraph and the third bullet',
    'Priya approved section 2-3 yesterday afternoon',
    'The budget is 45000 dollars, split across four quarters',
    'Let us keep the id numbers short: 12, 13, 14',
    'Sam, the sign-off is on the tray; approve it when you can',
    'Stand-up notes: blockers none, two items in review',
    'See the diagram on page 7 and the table on page 9',
    'That is a fair point; I will rewrite the intro this afternoon',
    'The wiki says the root cause was a timeout in the upload step',
    'We ship on the 3rd, then review the metrics for the first week',
  ];
  assert.ok(ordinary.length >= 25);
  for (const text of ordinary) {
    assert.equal(chatLib.leakReason(text, [secret, 'testtoken'], '/var/lib/anvil'), null, text);
  }
});

test('leak filter: the bypasses and the typo guard still block', () => {
  const secret = ['Xq7_pL2-mZ9vBn4c', 'Kd8rTy1wEs5uHg3jFa0oIb6yNl'].join('');
  const bad = [
    ['t e s t t o k e n', ['testtoken']],
    ['a short piece: Xq7_pL2-mZ9v here', [secret]],
    ['the file is /var/lib/anvil/notes.txt', []],
    ['~/.ssh/id_ed25519', []],
    ['sk‐ant-api03-abc', []],
    ['begin rsa private key', []],
    ['pages.wrappit。dev/v/abc', []],
    ['pages.wrappit．dev', []],
    ['wrappit%2Edev/v/abc', []],
    ['wrap​pit.dev', []],
    ['key Zx9_qT2-pL8vM4nB7cK1dR6sY3wE0uH5', []],
    ['ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12', []],
  ];
  for (const [text, secrets] of bad) assert.notEqual(chatLib.leakReason(text, secrets, '/var/lib/anvil'), null, text);
});

// ---- config: the guest base URL ----

test('config: ANVIL_GUEST_BASE_URL must be https unless it is this machine or a Tailscale name', () => {
  const { load } = require('../server/config.js');
  const base = { ANVIL_TOKEN: 'x'.repeat(12), ANVIL_HOME: os.tmpdir() };
  assert.throws(() => load({ ...base, ANVIL_GUEST_BASE_URL: 'http://example.com' }), /must be https/);
  assert.throws(() => load({ ...base, ANVIL_GUEST_BASE_URL: 'http://ts.net.evil.com' }), /must be https/);
  assert.equal(load({ ...base, ANVIL_GUEST_BASE_URL: 'https://guest.example.com/' }).guestBaseUrl, 'https://guest.example.com');
  assert.equal(load({ ...base, ANVIL_GUEST_BASE_URL: 'http://127.0.0.1:11461' }).guestBaseUrl, 'http://127.0.0.1:11461');
  assert.equal(load({ ...base, ANVIL_GUEST_BASE_URL: 'http://localhost:9' }).guestBaseUrl, 'http://localhost:9');
  assert.equal(load({ ...base, ANVIL_GUEST_BASE_URL: 'http://[::1]:9' }).guestBaseUrl, 'http://[::1]:9');
  assert.equal(load({ ...base, ANVIL_GUEST_BASE_URL: 'http://box.tail1234.ts.net' }).guestBaseUrl, 'http://box.tail1234.ts.net');
});

// ---- notes never touch the PM; the approve / reject / withdraw lifecycle ----

test('guest notes never call the PM and never touch the doc; approval changes the doc once, as a the owner edit', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans', ['Hello from Sam', 'Second']);
  const inv = makeInvite(s, doc, { limits: { notesPerMin: 20, dictatedPerDay: 20 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const before = { calls: s.pm.calls, rev: s.docs.findDoc(doc.id).rev, updates: s.docUpdates.length };
  const n1 = await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, block: 'b1', quote: 'Hello', text: 'Add a line', dictated: true } });
  assert.equal(n1.status, 201);
  const n2 = await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'Withdrawn one' } });
  assert.equal((await gReq(srv.port, 'DELETE', `/g/api/notes/${n2.json.note.id}`, { token: inv.token })).status, 200);
  await gReq(srv.port, 'GET', '/g/api/tree', { token: inv.token });
  await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
  await gReq(srv.port, 'GET', '/g/api/me', { token: inv.token });
  assert.equal(s.pm.calls, before.calls, 'no PM call from note create, withdraw or view');
  assert.equal(s.docs.findDoc(doc.id).rev, before.rev, 'no doc change from a guest note');
  assert.equal(s.docUpdates.length, before.updates, 'no doc.update from a guest note');
  // The owner approves: exactly one doc change.
  const approved = await adminCall(s, 'POST', `/api/guest/notes/${n1.json.note.id}/approve`, { as: 'comment' });
  assert.equal(approved.note.status, 'approved');
  const afterApprove = s.docs.findDoc(doc.id);
  assert.equal(afterApprove.rev, before.rev + 1, 'the approval is one doc change');
  assert.ok(Object.values(afterApprove.comments).some((c) => String(c.text).includes('Sam (guest): Add a line')), 'the comment is in the doc');
  // Edit then approve as a block.
  const n3 = await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'Original words' } });
  const edited = await adminCall(s, 'POST', `/api/guest/notes/${n3.json.note.id}/approve`, { as: 'block', text: 'Edited words' });
  assert.equal(edited.note.resolved.text, 'Edited words');
  assert.ok(s.docs.findDoc(doc.id).blocks.some((b) => b.node.content && b.node.content[0] && b.node.content[0].text === 'Sam (guest): Edited words'));
  // Reject: it disappears from the guest's copy.
  const n4 = await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'No thanks' } });
  await adminCall(s, 'POST', `/api/guest/notes/${n4.json.note.id}/reject`);
  const view = await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
  const shown = view.json.notes.map((n) => n.id);
  assert.equal(shown.includes(n4.json.note.id), false, 'a rejected note is not returned');
  assert.equal(shown.includes(n2.json.note.id), false, 'a withdrawn note is not returned');
  assert.equal(shown.includes(n1.json.note.id), true, 'an approved note is returned');
  assert.equal(view.json.notes.find((n) => n.id === n1.json.note.id).status, 'approved');
  assert.equal((await errorOf(adminCall(s, 'POST', `/api/guest/notes/${n4.json.note.id}/approve`, { as: 'comment' }))).status, 409);
});

test('the audit log has no token, no hash, and no chat or note text', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true, notesPerMin: 20 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'CHAT-SECRET-TEXT-789' } });
  await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'NOTE-SECRET-TEXT-456' } });
  turnFor(s, inv.inv);
  await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'REPLY-SECRET-TEXT-321' });
  await gReq(srv.port, 'DELETE', '/g/api/chat', { token: inv.token });
  const audit = auditText(s);
  assert.equal(audit.includes(TOKEN), false);
  assert.equal(audit.includes(inv.token), false, 'the guest token is never logged');
  assert.equal(audit.includes(guestLib.hashToken(inv.token)), false, 'nor its hash');
  for (const marker of ['CHAT-SECRET-TEXT-789', 'NOTE-SECRET-TEXT-456', 'REPLY-SECRET-TEXT-321']) {
    assert.equal(audit.includes(marker), false, `${marker} is not in the audit log`);
  }
  for (const ev of ['invite.create', 'chat.send', 'chat.reply', 'chat.clear', 'note.create']) {
    assert.match(audit, new RegExp(`"ev":"${ev.replace('.', '\\.')}"`), `${ev} is logged`);
  }
  assert.equal(fs.readFileSync(s.g._internals.files.invitesFile, 'utf8').includes(inv.token), false);
});

test('chat.blocked is logged, with the cap it hit and no text', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'BLOCKED-TEXT-55' } });
  const line = auditText(s).split('\n').find((l) => l.includes('"ev":"chat.blocked"'));
  assert.ok(line, 'a chat.blocked line');
  assert.equal(JSON.parse(line).scope, 'chat_off');
  assert.equal(auditText(s).includes('BLOCKED-TEXT-55'), false);
});

test('approve: a bad "as" is a 400 and the note stays pending', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { notesPerMin: 20 } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const made = await gReq(srv.port, 'POST', '/g/api/notes', { token: inv.token, body: { doc: doc.id, text: 'Pending' } });
  assert.equal((await errorOf(adminCall(s, 'POST', `/api/guest/notes/${made.json.note.id}/approve`, { as: 'nope' }))).status, 400);
  assert.equal(s.g._internals.state().notes.find((n) => n.id === made.json.note.id).status, 'pending');
});

// ---- sanitizer ----

test('sanitizer: owner links removed; video and folder blocks shown as a line; marks cut; picture attributes cut', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { sanitizeBlock } = s.g._internals;
  const rewrite = (text) => s.pages.rewriteText(text);
  const video = sanitizeBlock({ id: 'b1', node: { type: 'video', attrs: { asset: 'asset-000000000000' } } }, rewrite);
  assert.deepEqual(video.node, { type: 'paragraph', content: [{ type: 'text', text: '[not shown to guests]' }] });
  const folder = sanitizeBlock({ id: 'b2', node: { type: 'folderLink', attrs: { folder: 'x' } } }, rewrite);
  assert.equal(folder.node.content[0].text, '[not shown to guests]');
  const marked = sanitizeBlock(
    {
      id: 'b3',
      node: {
        type: 'paragraph',
        content: [{ type: 'text', text: 'plain', marks: [{ type: 'comment', attrs: { id: 'cm-12345678' } }, { type: 'bold' }, { type: 'highlight', attrs: { color: 'red;"><img' } }] }],
      },
    },
    rewrite,
  );
  assert.deepEqual(marked.node.content[0].marks, [{ type: 'bold' }, { type: 'highlight' }], 'comment marks dropped, a bad colour dropped');
  const owner = sanitizeBlock({ id: 'b4', node: { type: 'paragraph', content: [{ type: 'text', text: 'see https://wrappit.dev/v/abc now' }] } }, rewrite);
  assert.equal(JSON.stringify(owner).includes('wrappit.dev'), false);
  assert.equal(JSON.stringify(owner).includes("Sam hasn't shared this page yet"), true);
  const picture = sanitizeBlock(
    { id: 'b5', node: { type: 'docImage', attrs: { asset: 'asset-000000000000', alt: 'A cat', w: 10, h: 20, strokes: [], path: '/etc/x', extra: 'y' } } },
    rewrite,
  );
  assert.deepEqual(Object.keys(picture.node.attrs).sort(), ['alt', 'asset', 'h', 'strokes', 'w']);
  const shared = sanitizeBlock({ id: 'b6', node: { type: 'paragraph', content: [{ type: 'text', text: `open https://pages.wrappit.dev/${SHARED_TOKEN}/` }] } }, rewrite);
  assert.equal(shared.node.content.some((n) => n.marks && n.marks.some((m) => m.type === 'pageLink' && m.attrs.href === `https://pages.wrappit.dev/${SHARED_TOKEN}/`)), true, 'a shared link stays a link');
  assert.equal(JSON.stringify(shared).includes('javascript'), false);
});

test('the guest copy of a doc carries the sanitized blocks only (no author, no comments)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans', ['Visible text']);
  const inv = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const view = await gReq(srv.port, 'GET', `/g/api/doc/${doc.id}`, { token: inv.token });
  assert.equal(view.status, 200);
  assert.deepEqual(Object.keys(view.json).sort(), ['blocks', 'id', 'notes', 'rev', 'title']);
  for (const b of view.json.blocks) assert.deepEqual(Object.keys(b).sort(), ['id', 'node']);
  assert.equal(view.json.blocks[0].node.content[0].text, 'Visible text');
});

// ---- headers ----

test('headers: every guest answer has the strict CSP (images from self and blob) and no CORS or cookies', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const page = await gReq(srv.port, 'GET', '/g/');
  assert.equal(page.status, 200);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /img-src 'self' blob:/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  const denied = await gReq(srv.port, 'GET', '/nope');
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('content-security-policy'), /img-src 'self' blob:/, 'the 403 has the headers too');
});

// ---- scope inside the module: the guest server's allowlist and its refusals ----

test('scope: the guest server answers 403 to every path and method not on its allowlist', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const paths = [
    '/',
    '/g',
    '/g/',
    '/g/guest.js',
    '/g/guest.css',
    '/g/guest.html',
    '/g/api',
    '/g/api/me',
    '/g/api/me/',
    '/g/api/tree',
    `/g/api/doc/${doc.id}`,
    `/g/api/asset/${doc.id}/asset-000000000000`,
    '/g/api/notes',
    '/g/api/notes/n-0000000000',
    '/g/api/chat',
    '/g/api/chat/',
    '/g/api/invites',
    '/api/guest/invites',
    '/api/guest/pm/pages',
    '/api/guest/pm/reply',
    '/api/docs',
    '/ws',
    '/hook',
    '/api/health',
  ];
  const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
  const allowed = (method, p) => guestLib.GUEST_ROUTES.some((r) => r.method === method && r.re.test(new URL(p, 'http://x').pathname));
  let checked = 0;
  for (const p of paths) {
    for (const method of methods) {
      if (allowed(method, p)) continue;
      const r = await gReq(srv.port, method, p, { token, body: method === 'GET' || method === 'HEAD' ? undefined : {} });
      assert.equal(r.status, 403, `${method} ${p} is not allowed`);
      if (method !== 'HEAD') assert.deepEqual(r.json, { error: 'not allowed' });
      checked += 1;
    }
  }
  assert.ok(checked > 100, `checked ${checked} path and method pairs`);
  // An allowed route with no token is a 401 (the static files need no token).
  assert.equal((await gReq(srv.port, 'GET', '/g/api/chat')).status, 401);
  assert.equal((await gReq(srv.port, 'DELETE', '/g/api/chat')).status, 401);
  assert.equal((await gReq(srv.port, 'GET', '/g/')).status, 200);
});

test('scope: an upgrade (websocket) to the guest server is refused', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  for (const p of ['/g/api/me', '/g/api/chat', '/ws', '/g/']) {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: srv.port,
        path: p,
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13', Authorization: `Bearer ${TOKEN}` },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('upgrade', () => reject(new Error(`upgraded ${p}`)));
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403, `upgrade ${p}`);
  }
});

test('scope: the guest module does not reach the PM, agents, voice, desktop or projects by require or by ctx', () => {
  const files = ['server/guest.js', 'server/guest-chat.js', 'server/guest-pages.js'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(REPO, f), 'utf8');
    for (const banned of ['ctx.agents', 'ctx.voice', 'ctx.desktop', 'ctx.projects', "require('./pm')", "require('./agents')", "require('./voice')", "require('./desktop')", "require('./projects')"]) {
      assert.equal(src.includes(banned), false, `${f} must not use ${banned}`);
    }
  }
  // The only PM touch is the injected getter (ctx.pm through opts.pm).
  const src = fs.readFileSync(path.join(REPO, 'server/guest.js'), 'utf8');
  assert.equal(src.includes('ctx.pm'), true);
  assert.equal((src.match(/ctx\.pm\b/g) || []).length, 1, 'ctx.pm is read in one place only');
});

// ---- the guest's data on disk and the PM's shape ----

test('activity: what a guest asked, the PM\'s answer, and the notes it proposed, on the owner\'s tray', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'Can you tidy the plan?' } });
  turnFor(s, inv.inv);
  await pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'Tidy the second line.' });
  await pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'I left a note for Sam.' });
  const list = (await adminCall(s, 'GET', '/api/guest/activity', undefined, `doc=${doc.id}`)).activity;
  assert.equal(list.length, 1);
  assert.equal(list[0].guest, 'Sam');
  assert.equal(list[0].asked, 'Can you tidy the plan?');
  assert.equal(list[0].reply, 'I left a note for Sam.');
  assert.equal(list[0].noteIds.length, 1);
  assert.match(list[0].id, /^act-[0-9a-f]{10}$/);
  const saved = JSON.parse(fs.readFileSync(s.g._internals.activityFile, 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal((await adminCall(s, 'GET', '/api/guest/activity', undefined, 'doc=doc-000000000000')).activity.length, 0, 'another doc tree has none');
});

test('files: a broken guest file keeps the guest server shut for writes (nothing is overwritten)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await s.g.close();
  fs.mkdirSync(path.join(s.home, 'guest'), { recursive: true });
  fs.writeFileSync(path.join(s.home, 'guest', 'invites.json'), '{ broken');
  const g2 = guestLib.create(s.ctx, { pm: () => s.pm, pages: s.pages, now: s.clock.now, setTimeout: () => ({}), clearTimeout: () => {} });
  t.after(() => g2.close());
  const doc = await makeDoc(s, 'Plans');
  const err = await errorOf(Promise.resolve().then(() => g2.createInvite({ doc: doc.id, name: 'X' })));
  assert.equal(err.status, 500);
  assert.equal(fs.readFileSync(path.join(s.home, 'guest', 'invites.json'), 'utf8'), '{ broken', 'the broken file is left as it was');
});

test('guest-chat helpers: the leak filter, the flattened links, and the plain page text', () => {
  assert.equal(chatLib.leakReason('a fine reply', [], '/var/lib/anvil'), null);
  assert.equal(chatLib.leakReason(`x ${TOKEN}`, [TOKEN], '/var/lib/anvil'), 'a secret');
  assert.equal(chatLib.leakReason('file /etc/anvil/x', [], '/var/lib/anvil'), 'a file path');
  assert.equal(chatLib.leakReason('short', ['short'], '/var/lib/anvil'), null, 'a secret shorter than 8 is not matched');
  const flat = chatLib.flattenPieces([{ text: 'a ' }, { text: 'page', link: { href: 'https://pages.wrappit.dev/x/', name: 'page' } }, { text: ' b' }]);
  assert.equal(flat.text, 'a page b');
  assert.deepEqual(flat.links, [{ href: 'https://pages.wrappit.dev/x/', name: 'page' }]);
  const doc = { blocks: [{ id: 'b1', node: { type: 'paragraph' } }] };
  const text = chatLib.pageText(doc, 'T', () => ({ id: 'b1', node: { type: 'paragraph', content: [{ type: 'text', text: 'hi' }] } }));
  assert.equal(text.text, 'Title: T\n[b1] hi');
  assert.throws(() => chatLib.chatFileOf('/tmp', '../evil'), /bad invite id/);
});

// ---- client addresses: forwarding headers are trusted only from loopback behind the proxy ----

/** A request-like object for clientIp: a socket peer and headers. */
const fakeReq = (peer, headers = {}) => ({ socket: { remoteAddress: peer }, headers });

test('clientIp: a spoofed forwarding header is ignored when the peer is not loopback', () => {
  const s = setup({ proxy: true });
  const { clientIp } = s.g._internals;
  const spoof = { 'x-real-ip': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '1.2.3.4' };
  assert.equal(clientIp(fakeReq('203.0.113.9', spoof), true), '203.0.113.9');
  assert.equal(clientIp(fakeReq('::ffff:203.0.113.9', spoof), true), '203.0.113.9');
  return s.cleanup();
});

test('clientIp: with the proxy on and a loopback peer, only x-real-ip counts, and only its first address', () => {
  const s = setup({ proxy: true });
  const { clientIp } = s.g._internals;
  assert.equal(clientIp(fakeReq('127.0.0.1', { 'x-real-ip': '198.51.100.7, 10.0.0.1' }), true), '198.51.100.7');
  assert.equal(clientIp(fakeReq('::ffff:127.0.0.1', { 'x-real-ip': '198.51.100.8' }), true), '198.51.100.8');
  assert.equal(clientIp(fakeReq('::1', { 'x-real-ip': '198.51.100.9' }), true), '198.51.100.9');
  // cf-connecting-ip and x-forwarded-for are never trusted, even from loopback.
  assert.equal(clientIp(fakeReq('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' }), true), '127.0.0.1');
  return s.cleanup();
});

test('clientIp: the proxy off ignores every header; garbage in x-real-ip gives the socket address', () => {
  const s = setup();
  const { clientIp } = s.g._internals;
  assert.equal(clientIp(fakeReq('127.0.0.1', { 'x-real-ip': '198.51.100.7' }), false), '127.0.0.1');
  const on = setup({ proxy: true });
  assert.equal(on.g._internals.clientIp(fakeReq('127.0.0.1', { 'x-real-ip': 'not-an-ip' }), true), '127.0.0.1');
  assert.equal(on.g._internals.clientIp(fakeReq('127.0.0.1', { 'x-real-ip': '1.2.3.4.5' }), true), '127.0.0.1');
  assert.equal(on.g._internals.clientIp(fakeReq('127.0.0.1', { 'x-real-ip': '<script>' }), true), '127.0.0.1');
  assert.equal(on.g._internals.clientIp(fakeReq('127.0.0.1', {}), true), '127.0.0.1');
  return Promise.all([s.cleanup(), on.cleanup()]);
});

test('clientIp: an IPv6 address is keyed by its /64', () => {
  const s = setup();
  const { clientIp, ipKey } = s.g._internals;
  assert.equal(clientIp(fakeReq('2001:db8:1:2:3:4:5:6'), false), '2001:db8:1:2::/64');
  assert.equal(clientIp(fakeReq('2001:db8:1:2:ffff:ffff:ffff:ffff'), false), '2001:db8:1:2::/64', 'the same /64');
  assert.equal(clientIp(fakeReq('2001:db8::1'), false), '2001:db8:0:0::/64');
  assert.equal(clientIp(fakeReq('::ffff:192.0.2.1'), false), '192.0.2.1', 'a mapped IPv4 address is the IPv4 address');
  assert.equal(ipKey('2001:db8:1::1::2'), null, 'two gaps is not an address');
  assert.equal(ipKey('nonsense'), null);
  return s.cleanup();
});

// ---- the auth limits: failures only, one audit line a minute, a global bucket, bounded maps ----

test('auth: a valid token gets past auth while its address is blocked for failures', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const { token } = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  for (let i = 0; i < 10; i += 1) await gReq(srv.port, 'GET', '/g/api/me', { token: 'z'.repeat(43) });
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token: 'z'.repeat(43) })).status, 429, 'a bad token is blocked');
  assert.equal((await gReq(srv.port, 'GET', '/g/api/me', { token })).status, 200, 'the valid token still works');
  assert.equal((await gReq(srv.port, 'GET', '/g/api/tree', { token })).status, 200);
});

test('auth: one auth.fail line per address a minute, carrying the count', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  for (let i = 0; i < 5; i += 1) await gReq(srv.port, 'GET', '/g/api/me', { token: 'q'.repeat(43) });
  const lines = () => auditText(s).split('\n').filter((l) => l.includes('"ev":"auth.fail"')).map((l) => JSON.parse(l));
  assert.equal(lines().length, 1, 'the first failure is written, the next four are not');
  s.clock.advance(61 * 1000);
  await gReq(srv.port, 'GET', '/g/api/me', { token: 'q'.repeat(43) });
  const all = lines();
  assert.equal(all.length, 2);
  assert.equal(all[1].count, 5, 'the second line counts the four waiting failures and itself');
});

test('auth: the global failure bucket answers 429 with no audit line once it is used up', async (t) => {
  const s = setup({ proxy: true });
  t.after(() => s.cleanup());
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const send = (ip, token) => gReq(srv.port, 'GET', '/g/api/me', { token, headers: { 'X-Real-IP': ip } });
  for (let i = 0; i < 600; i += 1) {
    assert.equal((await send(`10.9.${i >> 8}.${i & 255}`, 'f'.repeat(43))).status, 401);
  }
  const before = auditText(s).length;
  const over = await send('10.10.0.1', 'f'.repeat(43));
  assert.equal(over.status, 429, 'the 601st failure in a minute is refused');
  assert.ok(Number(over.headers.get('retry-after')) >= 1);
  assert.equal(auditText(s).length, before, 'and it writes nothing to the audit log');
  const doc = await makeDoc(s, 'Plans');
  const { token } = makeInvite(s, doc);
  assert.equal((await send('10.10.0.2', token)).status, 200, 'a valid token is not affected by the flood');
});

test('maps stay bounded: the auth-failure and audit-throttle maps keep at most 10,000 keys', () => {
  const s = setup();
  const { noteAuthFail, auditThrottled, authFailsSize, throttledSize } = s.g._internals;
  for (let i = 0; i < 10100; i += 1) noteAuthFail(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, 'ua');
  assert.ok(authFailsSize() <= 10000, `auth-failure keys: ${authFailsSize()}`);
  for (let i = 0; i < 10100; i += 1) auditThrottled(`key-${i}`, 'forbidden', { ip: 'x' });
  assert.ok(throttledSize() <= 10000, `throttle keys: ${throttledSize()}`);
  return s.cleanup();
});

// ---- the leak filter: every bypass the review found ----

test('leak filter: each bypass the review found is refused', () => {
  const secret = ['Xq7_pL2-mZ9vBn4c', 'Kd8rTy1wEs5uHg3jFa0oIb6yNl'].join('');
  const home = '/var/lib/anvil';
  const cases = [
    ['t e s t t o k e n', ['testtoken'], 'a secret'],
    ['the token is testtoken', ['testtoken'], 'a secret'],
    ['a short piece: Xq7_pL2-mZ9v here', [secret], 'a secret'],
    ['a piece with spaces: Xq7_ pL2-m Z9vBn4cKd8', [secret], 'a secret'],
    ['the file is /var/lib/anvil/notes.txt', [], 'a file path'],
    ['root/.bashrc is there', [], 'a file path'],
    ['~/.ssh/id_ed25519', [], 'a file path'],
    ['open ~ / .ssh', [], 'a file path'],
    ['sk‐ant-api03-abc', [], 'a key'],
    ['sk‑ant-api03-abc', [], 'a key'],
    ['begin rsa private key', [], 'a private key'],
    ['BEGIN RSA PRIVATE KEY', [], 'a private key'],
    ['pages.wrappit。dev/v/abc', [], 'a Wrappit address'],
    ['pages.wrappit．dev', [], 'a Wrappit address'],
    ['pages.wrappit．dev/v/abc', [], 'a Wrappit address'],
    ['wrappit%2Edev/v/abc', [], 'a Wrappit address'],
    ['wrap​pit.dev', [], 'a Wrappit address'],
    ['pageswrappit', [], 'a Wrappit address'],
    ['key Zx9_qT2-pL8vM4nB7cK1dR6sY3wE0uH5', [], 'a long token-like code'],
    ['ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12 ab12', [], 'a long hex code'],
    [`home is ${home}`, [], 'a file path'],
  ];
  for (const [text, secrets, why] of cases) {
    assert.equal(chatLib.leakReason(text, secrets, home), why, JSON.stringify(text));
  }
  // Ordinary replies pass, including long plain sentences with no punctuation.
  for (const text of ['Yes I can take a look at that for you now', 'I found the plan and the notes are in order', 'See the plans page']) {
    assert.equal(chatLib.leakReason(text, [secret], home), null, text);
  }
});

test('leak filter: a reply with an owner link in percent escapes is refused at the PM route', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  turnFor(s, inv.inv);
  const err = await errorOf(pmCall(s, 'POST', '/api/guest/pm/reply', { text: 'open pages.wrappit%2Edev/v/abc' }));
  assert.equal(err.status, 422);
  turnFor(s, inv.inv);
  const err2 = await errorOf(pmCall(s, 'POST', '/api/guest/pm/note', { page_id: doc.id, text: 'token testtoken' }));
  assert.equal(err2.status, 422, 'a PM note is checked too');
});

// ---- the per-turn read cap ----

test('pm page: at most four reads and 80,000 characters per turn, then a 429 that says to answer from what it has', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await makeDoc(s, 'Big A', Array.from({ length: 8 }, () => 'a'.repeat(8000)));
  const b = await makeDoc(s, 'Big B', Array.from({ length: 8 }, () => 'b'.repeat(8000)), a.id);
  const inv = makeInvite(s, a);
  const turn = turnFor(s, inv.inv);
  const first = await pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${a.id}`);
  assert.ok(first.text.length > 40000, 'a long page');
  const over = await errorOf(pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${b.id}`));
  assert.equal(over.status, 429, 'two long pages are more than 80,000 characters');
  assert.equal(over.message, 'You have read enough pages for this turn. Answer from what you have.');
  assert.equal(turn.reads, 1, 'the refused read is not counted');
  assert.equal(turn.readChars, first.text.length, 'the refused read is not charged');
  // Short pages: the count is the limit.
  const small = await makeDoc(s, 'Small', ['tiny'], a.id);
  const t2 = turnFor(s, inv.inv);
  for (let i = 0; i < 4; i += 1) assert.ok((await pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${small.id}`)).text);
  const fifth = await errorOf(pmCall(s, 'GET', '/api/guest/pm/page', undefined, `id=${small.id}`));
  assert.equal(fifth.status, 429);
  assert.equal(t2.reads, 4, 'four answered reads, the fifth is refused');
});

// ---- chat: the cheap gates run before the page list; counters before the send; a failed save is not a lost count ----

test('chat: a gate that refuses answers before the page list is asked for (no wrappit run)', async (t) => {
  const pages = fakePages();
  let listings = 0;
  const original = pages.listPages;
  pages.listPages = async () => {
    listings += 1;
    return original();
  };
  const s = setup({ pages });
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc);
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const r = await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'hello' } });
  assert.equal(r.status, 429, 'chat is off');
  assert.equal(listings, 0, 'the refusal never asked for the page list');
});

test('chat: a failed save does not lose the counted message (it stays in memory for the next save)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const inv = makeInvite(s, doc, { limits: { chatEnabled: true } });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const original = store.writeJson;
  store.writeJson = () => {
    throw new Error('disk full');
  };
  let r;
  try {
    r = await gReq(srv.port, 'POST', '/g/api/chat', { token: inv.token, body: { text: 'saved in memory' } });
  } finally {
    store.writeJson = original;
  }
  assert.equal(r.status, 202, 'the message still goes to the PM');
  assert.equal(s.pm.sent.length, 1);
  const counted = (await adminCall(s, 'GET', '/api/guest/invites', undefined, `doc=${doc.id}`)).invites.find((x) => x.id === inv.id);
  assert.equal(counted.usage.chat.messages, 1, 'the count is kept');
  assert.equal((await chatOf(srv.port, inv.token)).messages[0].text, 'saved in memory');
});

// ---- inviteUsable ----

test('inviteUsable: true only for an active, unpaused invite with chat on, whose doc is there', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await makeDoc(s, 'Plans');
  const off = makeInvite(s, doc, { name: 'Off' });
  const on = makeInvite(s, doc, { name: 'On', limits: { chatEnabled: true } });
  assert.equal(s.g.inviteUsable('inv-00000000'), false, 'no such invite');
  assert.equal(s.g.inviteUsable(off.id), false, 'chat is off');
  assert.equal(s.g.inviteUsable(on.id), true);
  await adminCall(s, 'POST', `/api/guest/invites/${on.id}/update`, { paused: true });
  assert.equal(s.g.inviteUsable(on.id), false, 'paused');
  await adminCall(s, 'POST', `/api/guest/invites/${on.id}/update`, { paused: false });
  assert.equal(s.g.inviteUsable(on.id), true);
  s.g.revokeInvite(on.id, { ip: 'owner' });
  assert.equal(s.g.inviteUsable(on.id), false, 'revoked');
  const late = makeInvite(s, doc, { name: 'Late', days: 1 / 24, limits: { chatEnabled: true } });
  assert.equal(s.g.inviteUsable(late.id), true);
  s.clock.advance(2 * 60 * 60 * 1000);
  assert.equal(s.g.inviteUsable(late.id), false, 'expired');
});

// ---- sanitizer: alt text is filtered; strokes are rebuilt and capped ----

test('sanitizer: a picture\'s alt text goes through the same filter, and its strokes are rebuilt from known fields', () => {
  const s = setup();
  const { sanitizeBlock } = s.g._internals;
  const rewrite = (text) => s.pages.rewriteText(text);
  const pic = (attrs) => sanitizeBlock({ id: 'b1', node: { type: 'docImage', attrs: { asset: 'asset-000000000000', w: 10, h: 10, alt: 'x', strokes: [], ...attrs } } }, rewrite).node.attrs;
  const alt = pic({ alt: 'see https://wrappit.dev/v/secret' });
  assert.equal(JSON.stringify(alt).includes('wrappit.dev'), false, 'the owner link is out of the alt text');
  assert.equal(JSON.stringify(alt).includes('secret'), false);
  const good = { id: 's1', c: '#d64a1f', w: 0.01, k: 'pen', p: [[0.1, 0.2], [0.3, 0.4]], extra: '<img src=x>' };
  const kept = pic({ strokes: [good] }).strokes;
  assert.deepEqual(kept, [{ id: 's1', c: '#d64a1f', w: 0.01, k: 'pen', p: [[0.1, 0.2], [0.3, 0.4]], points: 2 }], 'the extra field is dropped');
  const arrow = pic({ strokes: [{ id: 's2', c: '#000000', w: 0.5, k: 'arrow', a: [0.1, 0.1, 0.9, 0.9] }] }).strokes;
  assert.equal(arrow.length, 1);
  const bad = [
    { id: 's3', c: '#000000', w: 0.5, k: 'nope', p: [[0.1, 0.1]] },
    { id: 's4', c: 'red', w: 0.5, k: 'pen', p: [[0.1, 0.1]] },
    { id: 's5', c: '#000000', w: 0.5, k: 'pen', p: [[NaN, 0.1]] },
    { id: 's6', c: '#000000', w: 0.5, k: 'pen', p: [[0.1, 0.1, 0.1]] },
    { id: 's7', c: '#000000', w: 0.5, k: 'box', r: [0.1, 0.1, 0.9] },
    { id: 's8', c: '#000000', w: 0.5, k: 'box', r: [0.1, 0.1, 2, 0.9] },
    { id: 'not an id', c: '#000000', w: 0.5, k: 'box', r: [0.1, 0.1, 0.5, 0.5] },
    'a string',
    null,
  ];
  assert.deepEqual(pic({ strokes: bad }).strokes, []);
  assert.deepEqual(pic({ strokes: 'many' }).strokes, []);
  const many = Array.from({ length: 300 }, (_, i) => ({ id: `s${i + 10}`, c: '#000000', w: 0.5, k: 'box', r: [0.1, 0.1, 0.5, 0.5] }));
  assert.equal(pic({ strokes: many }).strokes.length, 200, 'capped at 200 strokes');
  const longPen = { id: 's999', c: '#000000', w: 0.5, k: 'pen', p: Array.from({ length: 2001 }, () => [0.1, 0.1]) };
  assert.equal(pic({ strokes: [longPen] }).strokes.length, 0, 'a pen over 2000 points is dropped');
  return s.cleanup();
});

test('sharing a page wakes the open guest views of every tree that holds it, and no other', async (t) => {
  const pages = fakePages(new Map());
  const SHARED_LATER = 'SharedAfterwardToken123';
  // The page is named in the child doc's text and is private until shared.
  pages.pageRefs = (texts) => (texts.some((x) => String(x).includes('plans-page')) ? [{ kind: 'private', name: 'plans-page', url: null, viewersWrite: false }] : []);
  pages.share = async (name) => ({ name, url: `https://pages.wrappit.dev/${SHARED_LATER}/` });
  const s = setup({ pages });
  t.after(() => s.cleanup());
  const parent = await makeDoc(s, 'Parent');
  const child = await makeDoc(s, 'Child', ['see plans-page'], parent.id);
  const other = await makeDoc(s, 'Unrelated');
  const inTree = makeInvite(s, parent, { name: 'In' });
  const outTree = makeInvite(s, other, { name: 'Out' });
  const srv = await s.g.startServer(0);
  t.after(() => srv.close());
  const parentRev = s.docs.findDoc(parent.id).rev;
  const waitingIn = gReq(srv.port, 'GET', `/g/api/doc/${parent.id}?since=${parentRev}`, { token: inTree.token });
  let outDone = false;
  const waitingOut = gReq(srv.port, 'GET', `/g/api/doc/${other.id}?since=${s.docs.findDoc(other.id).rev}`, { token: outTree.token }).then((r) => {
    outDone = true;
    return r;
  });
  await tick();
  const shared = await adminCall(s, 'POST', '/api/guest/pages/share', { name: 'plans-page', doc: child.id, confirm: true });
  assert.equal(shared.name, 'plans-page');
  const woke = await waitingIn;
  assert.equal(woke.status, 200, 'the guest view of the tree holding the page is woken by the share');
  assert.equal(woke.json.unchanged, undefined, 'woken by the share, not by the 20-second timer');
  await tick();
  assert.equal(outDone, false, 'a tree without the page is not woken');
  await adminCall(s, 'POST', `/api/guest/invites/${outTree.id}/update`, { paused: true });
  assert.equal((await waitingOut).status, 403);
});

// ---- the main server: every route refuses the guest token ----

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

/**
 * The path a route's regex source matches, with each group filled by a sample: enough to send a request to it. The auth
 * check runs before any route is matched, so a sample need not be a real id.
 */
function samplePath(source) {
  const body = source.replace(/^\^/, '').replace(/\$$/, '').replace(/\([^()]*\)/g, 'sample').replace(/\\(.)/g, '$1').replace(/\?/g, '');
  return body.startsWith('/') ? body : `/${body}`;
}

test('scope: a real main server refuses a guest token on every route, /ws, /audio and /term', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-guest-main-'));
  const home = path.join(root, 'home');
  // The guest server listens only while the outside switch is on: the owner's switches, as in his local file.
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: ALL_ON }));
  const env = {
    PATH: process.env.PATH,
    ANVIL_HOME: home,
    ANVIL_PORT: '0',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: path.join(root, 'tmux.sock'),
    ANVIL_CLAUDE_BIN: FAKE_CLAUDE,
    ANVIL_WRAPPIT_BIN: STUB,
    ANVIL_WRAPPIT_PROJECTS: path.join(root, 'wrappit-projects.json'),
    ANVIL_CLAUDE_PROJECTS: path.join(root, 'claude-projects'),
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_DOCS_SEED: 'off',
    ANVIL_MODELS: path.join(root, 'no-models'),
    ANVIL_GUEST_PORT: '0',
    ANVIL_TEST: '1',
  };
  const { start } = require('../server/index.js');
  const handle = await start({ env, log: () => {} });
  t.after(async () => {
    await handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { ctx } = handle;
  const port = ctx.config.port;
  const guestPort = ctx.config.guestPort;
  assert.ok(guestPort > 0, 'the guest server is listening');
  // A real doc and a real invite, made through the main server like the owner does.
  const docRes = await fetch(`http://127.0.0.1:${port}/api/docs`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Scope' }) });
  const made = await docRes.json();
  const docId = (made.doc || made).id;
  const inviteRes = await fetch(`http://127.0.0.1:${port}/api/guest/invites`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc: docId, name: 'Scope' }),
  });
  assert.equal(inviteRes.status, 201);
  const guestToken = (await inviteRes.json()).token;
  assert.match(guestToken, TOKEN_SHAPE);

  // Every route of the main server: the source of each route regex, from the modules' tables and from index.js.
  const tables = [ctx.docs.routes, ctx.doclinks.routes, ctx.desktop.routes, ctx.guest.routes, ctx.guest.pmRoutes || []];
  const sources = new Set(tables.flat().map((r) => r.re.source));
  const indexSrc = fs.readFileSync(path.join(REPO, 'server/index.js'), 'utf8');
  for (const m of indexSrc.matchAll(/re: \/(.+?)\/[a-z]*,/g)) sources.add(m[1]);
  for (const m of indexSrc.matchAll(/const \w+_RE = \/(.+?)\/;/g)) sources.add(m[1]);
  const paths = [...sources].map(samplePath).filter((p) => p !== '/api/health');
  assert.ok(paths.length >= 50, `the main server has ${paths.length} routes to check`);
  for (const p of paths) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: `Bearer ${guestToken}`, 'Content-Type': 'application/json' }, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
      const unavailable = process.platform === 'win32' && /^\/api\/desktop(\/|$)/.test(p);
      assert.equal(r.status, unavailable ? 403 : 401, `${method} ${p} with a guest token`);
      await r.text();
    }
  }
  // The guest token on the websockets: refused.
  for (const p of ['/ws', '/audio', `/term/${docId}`]) {
    const outcome = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${p}?token=${guestToken}`);
      ws.on('open', () => resolve('open'));
      ws.on('error', (err) => resolve(err.message));
    });
    assert.notEqual(outcome, 'open', `${p} refuses the guest token`);
    assert.match(outcome, /401|404|socket hang up|Unexpected/, `${p}: ${outcome}`);
  }
  // The guest server itself: the main route table is not reachable from it, and it refuses upgrades.
  assert.equal((await fetch(`http://127.0.0.1:${guestPort}/api/docs`, { headers: { Authorization: `Bearer ${guestToken}` } })).status, 403);
  // The PM's routes refuse the owner's token when no guest turn is running (index.js wires them; this is the guest module's check).
  const pmProbe = await fetch(`http://127.0.0.1:${port}/api/guest/pm/pages`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.notEqual(pmProbe.status, 200, 'no guest turn, no PM listing');
});
