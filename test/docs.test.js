'use strict';

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for server/doccore.js (the doc rules) and server/docs.js (the shared docs on the server): the seed, the files,
// the ops and the last-write-wins merge, stroke and picture storage, the flattened copies of marked-up pictures, the PM's
// routes, the digest for the PM, the HTML export, and one run of the real server with its control websocket. Temp data folders and a stub bus, a fake clock
// for the digest timers, and a fake wrappit (test/fake/wrappit-stub.js) for the export. Nothing touches the owner's data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const zlib = require('node:zlib');
const WebSocket = require('ws');
const core = require('../server/doccore.js');
const docsModule = require('../server/docs.js');
const store = require('../server/store.js');

const STUB = path.join(__dirname, 'fake', 'wrappit-stub.js');
const TOKEN = 'testtoken';
// 2026-10-30 09:00:00 UTC: the fake clock starts here.
const T0 = Date.UTC(2026, 9, 30, 9, 0, 0);
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---- small builders ----

/** A paragraph node with plain text ('' gives an empty paragraph). */
const P = (text) => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
/** A heading node. */
const H = (text, level = 2) => ({ type: 'heading', attrs: { level }, content: [{ type: 'text', text }] });
/** A task list with one item per text, unticked unless the index is in `checked`. */
const TASKS = (texts, checked = []) => ({
  type: 'taskList',
  content: texts.map((t, i) => ({ type: 'taskItem', attrs: { checked: checked.includes(i) }, content: [P(t)] })),
});
/** An op that puts a block: no id means a new block at the end. */
const put = (node, after) => (after === undefined ? { op: 'put', node } : { op: 'put', node, after });

/** A PNG file's bytes: the signature and an IHDR chunk with the size, padded out to `bytes` long when it is bigger. */
function pngBytes(w = 4, h = 3, bytes = 0) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const body = Buffer.concat([SIG, ihdr]);
  return bytes > body.length ? Buffer.concat([body, Buffer.alloc(bytes - body.length)]) : body;
}

/** The start of a JPEG file with its size in the frame header. */
function jpegBytes(w = 5, h = 2) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
}

/** A 32-bit little-endian number as four bytes. */
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/**
 * A GIF file's bytes (GIF89a): a w x h screen with `frames` images, a graphic control block before each one after the
 * first, and the trailer. bytes pads it with zeros after the trailer to that many bytes.
 */
function gifBytes({ w = 4, h = 3, frames = 1, bytes = 0 } = {}) {
  const parts = [Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8, 0x00, 0x00, 0x00])];
  for (let i = 0; i < frames; i += 1) {
    if (i > 0) parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, 0x00, 0x02, 0x01, 0x00, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  const out = Buffer.concat(parts);
  return bytes > out.length ? Buffer.concat([out, Buffer.alloc(bytes - out.length)]) : out;
}

/**
 * A WebP file's bytes: a lossy (VP8) or lossless (VP8L) still of w x h, or an animated one (a VP8X with the animation bit,
 * an ANIM chunk and an ANMF). bytes pads it with an EXIF chunk to that many bytes (an even number is exact).
 */
function webpBytes({ w = 4, h = 3, kind = 'lossy', bytes = 0 } = {}) {
  const chunk = (name, data) => Buffer.concat([Buffer.from(name, 'latin1'), u32(data.length), data, Buffer.alloc(data.length % 2)]);
  const parts = [];
  if (kind === 'anim') {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x12;
    vp8x.writeUIntLE(w - 1, 4, 3);
    vp8x.writeUIntLE(h - 1, 7, 3);
    parts.push(chunk('VP8X', vp8x), chunk('ANIM', Buffer.alloc(6)), chunk('ANMF', Buffer.alloc(0)));
  } else if (kind === 'lossless') {
    const vp8l = Buffer.alloc(5);
    vp8l[0] = 0x2f;
    vp8l.writeUInt32LE((w - 1) | ((h - 1) << 14), 1);
    parts.push(chunk('VP8L', vp8l));
  } else {
    parts.push(chunk('VP8 ', Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, w >> 8, h & 255, h >> 8])));
  }
  let body = Buffer.concat(parts);
  const rest = bytes - 12 - body.length - 8;
  if (bytes && rest > 0) body = Buffer.concat([body, chunk('EXIF', Buffer.alloc(rest))]);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), u32(4 + body.length), Buffer.from('WEBP', 'latin1'), body]);
}

/** An MP4 file's bytes: an ftyp box (its 'ftyp' at byte 4), padded out with zeros to `bytes` (at least 24). */
function mp4Bytes(bytes = 24) {
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.from('isommp41', 'latin1')]);
  return bytes > ftyp.length ? Buffer.concat([ftyp, Buffer.alloc(bytes - ftyp.length)]) : ftyp;
}

/** A WebM file's bytes: the EBML header (1A 45 DF A3), padded out with zeros to `bytes`. */
function webmBytes(bytes = 16) {
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(Math.max(0, bytes - 4))]);
}

/** Three strokes in the colours the app offers: a red box, a green arrow and an amber pen. */
const STROKES = () => [
  { id: 's-aaaaaa', k: 'box', c: '#d64a1f', w: 0.01, r: [0.1, 0.1, 0.5, 0.4] },
  { id: 's-bbbbbb', k: 'arrow', c: '#3f9a5a', w: 0.008, a: [0.1, 0.9, 0.5, 0.5] },
  { id: 's-cccccc', k: 'pen', c: '#e8930f', w: 0.006, p: [[0.2, 0.2], [0.3, 0.35], [0.4, 0.3]] },
];

// A CRC-32 table, for the chunks of a PNG the tests write.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
/** The CRC-32 of some bytes, as a number. */
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A real PNG of w x h: a smooth colour gradient, built with zlib, so a renderer can draw it (pngBytes is only a header).
 * It has an IHDR, one IDAT and the IEND, each chunk with its CRC.
 */
function realPngBytes(w, h) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const row = w * 3 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * row + 1 + x * 3;
      raw[i] = Math.round((x * 255) / Math.max(1, w - 1));
      raw[i + 1] = Math.round((y * 255) / Math.max(1, h - 1));
      raw[i + 2] = 128;
    }
  }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** A fake clock: advance(ms) moves time on and runs each timer that comes due on the way, in order. */
function fakeClock() {
  let t = T0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout(fn, ms) {
      seq += 1;
      timers.set(seq, { at: t + ms, fn });
      return seq;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) {
          if (tm.at <= end && (!next || tm.at < next.tm.at)) next = { id, tm };
        }
        if (!next) break;
        timers.delete(next.id);
        t = next.tm.at;
        next.tm.fn();
      }
      t = end;
    },
  };
}

/**
 * The docs module on a data folder (a fresh temp one by default), with a stub bus that records what goes out, a fake
 * clock, a fake PM that records the digests, and the settings. opts.env adds to the env (the seed is off, and the export
 * uses the stub wrappit, by default; an opts.env value of undefined removes one).
 */
function setup(opts = {}) {
  const home = opts.home || fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-'));
  const bus = new EventEmitter();
  const updates = [];
  const lists = [];
  bus.on('doc.update', (e) => updates.push(e));
  bus.on('doc.list', (e) => lists.push(e));
  const injected = [];
  const injectedIds = [];
  const logs = [];
  const clock = fakeClock();
  const settings = { autoEvents: true };
  // The folders each doc has linked (what doclinks.js keeps in links.json): docId -> [{ id, label, path }].
  const folders = new Map();
  const ctx = {
    // The stub wrappit by default, so no export here reaches the real one. ANVIL_TEST marks a test run for the export guard.
    config: { home, env: { ANVIL_DOCS_SEED: 'off', ANVIL_WRAPPIT_BIN: STUB, ANVIL_TEST: '1', ...(opts.env || {}) } },
    bus,
    store,
    log: (msg) => logs.push(msg),
    settings: { get: () => ({ pm: { autoEvents: settings.autoEvents } }) },
    pm: { injectEvent: (text, docId) => { injected.push(text); injectedIds.push(docId); } },
    doclinks: { linkedFolder: (docId, fid) => (folders.get(docId) || []).find((f) => f.id === fid) || null },
  };
  /** Links a folder to a doc, as doclinks.js does: its id, its label. */
  const linkFolder = (docId, id, label) => folders.set(docId, [...(folders.get(docId) || []), { id, label, path: `/pics/${label}` }]);
  /** Takes a folder off a doc, as doclinks.js does when the owner unlinks it. */
  const unlinkFolder = (docId, id) => folders.set(docId, (folders.get(docId) || []).filter((f) => f.id !== id));
  const mod = docsModule.create(ctx, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    digestQuietMs: 20000,
    digestMaxMs: 300000,
  });
  return {
    home, bus, updates, lists, injected, injectedIds, logs, clock, settings, mod, linkFolder, unlinkFolder,
    cleanup() {
      mod.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/**
 * Calls a route of the module the way server/index.js does: by method and path, and the query string (such as
 * subpages=delete) as the URL's search params. Returns a promise of the reply; a failing route rejects with its error
 * (status and message), as it does over HTTP.
 */
async function call(s, method, p, body, query = '') {
  const route = s.mod.routes.find((r) => r.method === method && r.re.test(p));
  if (!route) throw Object.assign(new Error(`no route ${method} ${p}`), { status: 404 });
  return route.fn(route.re.exec(p), body || {}, new URLSearchParams(query));
}

/** The error a call throws. Fails the test when the call does not throw. */
async function errorOf(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail('expected the call to fail');
}

/** The owner's ops on a doc (cid is the sender's id). */
const ownerOps = (s, id, ops, cid = 'client-1') => call(s, 'POST', `/api/docs/${id}/ops`, { ops, by: 'owner', cid });
/** The PM's ops on a doc. */
const pmOps = (s, id, ops) => call(s, 'POST', `/api/docs/${id}/ops`, { ops, by: 'pm' });
/** A new doc (it starts with one empty paragraph, b1). */
const newDoc = (s, title = 'Notes') => call(s, 'POST', '/api/docs', { title });
/** The full doc. */
const getDoc = (s, id) => call(s, 'GET', `/api/docs/${id}`);
/** A picture uploaded to a doc: returns the asset id. */
async function upload(s, id, buf, type = 'image/png') {
  return (await call(s, 'POST', `/api/docs/${id}/assets`, { type, data: buf.toString('base64') })).asset;
}
/**
 * A doc with exactly these blocks, in order, as b1, b2, ... (the empty paragraph a new doc starts with is removed
 * first, so the ids are predictable). Returns the doc.
 */
async function docWith(s, nodes, title = 'Notes') {
  const doc = await newDoc(s, title);
  const ops = [{ op: 'del', id: 'b1' }, ...nodes.map((n, i) => ({ op: 'put', id: `b${i + 1}`, node: n }))];
  await ownerOps(s, doc.id, ops);
  return getDoc(s, doc.id);
}
/** The block with this id. */
const blockOf = (doc, id) => doc.blocks.find((b) => b.id === id);
/** The plain text of a block's node, one line. */
const textOfBlock = (doc, id) => core.plainText(blockOf(doc, id).node);

// ---- the seed ----

test('seed: a fresh folder gets "Getting started" with four sections, each with a short paragraph, once', async (t) => {
  const s = setup({ env: { ANVIL_DOCS_SEED: 'on' } });
  t.after(() => s.cleanup());
  const { docs } = await call(s, 'GET', '/api/docs');
  assert.equal(docs.length, 1);
  const doc = await getDoc(s, docs[0].id);
  assert.equal(doc.title, 'Getting started');
  assert.equal(doc.blocks.length, 8);
  const heads = doc.blocks.filter((b) => b.node.type === 'heading').map((b) => core.plainText(b.node));
  assert.deepEqual(heads, ['Writing', 'Checklists', 'Pictures', 'Sub-pages']);
  doc.blocks.forEach((b, i) => {
    if (i % 2 === 0) assert.equal(b.node.type, 'heading');
    else assert.ok(core.plainText(b.node).length > 0, 'each section has a paragraph of text');
  });
  assert.ok(fs.existsSync(path.join(s.home, 'docs', '.seeded')), 'the .seeded marker is written');
});

test('seed: a reload does not make it again', async (t) => {
  const s = setup({ env: { ANVIL_DOCS_SEED: 'on' } });
  t.after(() => s.cleanup());
  const again = setup({ home: s.home, env: { ANVIL_DOCS_SEED: 'on' } });
  t.after(() => again.mod.close());
  const { docs } = await call(again, 'GET', '/api/docs');
  assert.equal(docs.length, 1);
  assert.equal(docs[0].blocks, 8);
});

test('seed: a folder with the .seeded marker gets no doc', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', '.seeded'), 'earlier\n');
  const s = setup({ home, env: { ANVIL_DOCS_SEED: 'on' } });
  t.after(() => s.mod.close());
  assert.deepEqual(s.mod.list(), []);
});

test('seed: ANVIL_DOCS_SEED=off skips it and leaves no marker', (t) => {
  const s = setup({ env: { ANVIL_DOCS_SEED: 'off' } });
  t.after(() => s.cleanup());
  assert.deepEqual(s.mod.list(), []);
  assert.ok(!fs.existsSync(path.join(s.home, 'docs', '.seeded')));
});

// ---- create, list, get, delete ----

test('create: a title is trimmed, the doc starts with one empty paragraph, and the list hears about it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, '  Plans  ');
  assert.equal(doc.title, 'Plans');
  assert.equal(doc.rev, 1);
  assert.equal(doc.by, 'owner');
  assert.match(doc.id, /^doc-[0-9a-f]{12}$/);
  assert.equal(doc.blocks.length, 1);
  assert.equal(doc.blocks[0].id, 'b1');
  assert.equal(doc.blocks[0].node.type, 'paragraph');
  assert.equal(s.injected.length, 0, 'a new doc is not a digest of changes');
  assert.equal(s.lists.at(-1).docs[0].id, doc.id);
  assert.deepEqual(await getDoc(s, doc.id), doc);
});

test('create: no title gives "Untitled"; a title over 200 characters is a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.equal((await newDoc(s, '   ')).title, 'Untitled');
  const err = await errorOf(newDoc(s, 'x'.repeat(201)));
  assert.equal(err.status, 400);
});

test('list: newest first; delete removes the doc, its folder and its place in the list', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await newDoc(s, 'First');
  s.clock.advance(60000);
  const b = await newDoc(s, 'Second');
  assert.deepEqual((await call(s, 'GET', '/api/docs')).docs.map((d) => d.id), [b.id, a.id]);
  const summary = s.mod.list()[0];
  assert.deepEqual(Object.keys(summary).sort(), ['blocks', 'by', 'created', 'id', 'parent', 'project', 'rev', 'title', 'updated']);
  assert.equal(summary.blocks, 1);

  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${a.id}`), { ok: true });
  assert.equal(fs.existsSync(path.join(s.home, 'docs', a.id)), false);
  assert.equal((await errorOf(getDoc(s, a.id))).status, 404);
  assert.deepEqual((await call(s, 'GET', '/api/docs')).docs.map((d) => d.id), [b.id]);
  assert.deepEqual(s.lists.at(-1).docs.map((d) => d.id), [b.id]);
});

test('names: _ is the only doc; with several docs it is a 409 listing them; titles match case-insensitively', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.equal((await errorOf(call(s, 'GET', '/api/docs/_/pm/read'))).status, 404, 'no docs yet');
  const only = await newDoc(s, 'Game Notes');
  assert.equal((await call(s, 'GET', '/api/docs/_/pm/read')).text.split('\n')[0].includes(only.id), true);
  assert.equal((await call(s, 'GET', '/api/docs/game%20notes/pm/read')).text.split('\n')[0].includes(only.id), true);
  const other = await newDoc(s, 'Other');
  const err = await errorOf(call(s, 'GET', '/api/docs/_/pm/read'));
  assert.equal(err.status, 409);
  assert.match(err.message, new RegExp(`"Game Notes" \\[${only.id}\\]`));
  assert.match(err.message, new RegExp(`"Other" \\[${other.id}\\]`));
  await newDoc(s, 'game NOTES');
  assert.equal((await errorOf(call(s, 'GET', '/api/docs/Game%20Notes/pm/read'))).status, 409, 'two titles match');
  assert.equal((await errorOf(call(s, 'GET', '/api/docs/Nope/pm/read'))).status, 404);
});

// ---- sub-pages: up to 4 levels deep, the move, the list, the delete, and the one-time move ----


/** A saved doc file as the server wrote it before sub-pages existed (no parent), with extra fields on top. */
function writeSavedDoc(home, id, title, extra = {}) {
  const doc = {
    id, title, rev: 2, created: '2026-10-01T09:00:00.000Z', updated: '2026-10-02T09:00:00.000Z', by: 'owner', nextBlock: 3,
    blocks: [{ id: 'b1', node: H('Ideas') }, { id: 'b2', node: P('Low-poly platformer') }], comments: {}, ...extra,
  };
  fs.mkdirSync(path.join(home, 'docs', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', id, 'doc.json'), JSON.stringify(doc, null, 2));
  return doc;
}

/** A temp home folder for a migration test, removed when the test ends. */
function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('subpages: a doc made with a parent (an id or a title) is its sub-page, and the list says so', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Game ideas');
  assert.equal(top.parent, null, 'a new top-level doc has parent null');
  const byId = await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  assert.equal(byId.parent, top.id);
  assert.equal((await getDoc(s, byId.id)).parent, top.id);
  const byTitle = await call(s, 'POST', '/api/docs', { title: 'Tower', parent: '  game IDEAS ' });
  assert.equal(byTitle.parent, top.id);
  assert.equal((await call(s, 'POST', '/api/docs', { title: 'Plain', parent: '' })).parent, null, 'an empty parent is no parent');
  await newDoc(s, 'Solo');
  const parents = Object.fromEntries((await call(s, 'GET', '/api/docs')).docs.map((d) => [d.title, d.parent]));
  assert.deepEqual(parents, { 'Game ideas': null, 'Chapter one': top.id, Tower: top.id, Plain: null, Solo: null });
  assert.equal(s.lists.at(-1).docs.length, 5, 'the list event has the sub-pages too');
  assert.ok(s.updates.some((u) => u.id === byId.id), 'a sub-page sends its doc.update');
});

test('subpages: a parent that is not there is a 404, and two docs with its title a 409', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Game ideas');
  assert.equal((await errorOf(call(s, 'POST', '/api/docs', { title: 'X', parent: 'Nope' }))).status, 404);
  await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  assert.equal((await errorOf(call(s, 'POST', '/api/docs', { title: 'X', parent: 7 }))).status, 400, 'a parent is text');
  await newDoc(s, 'GAME ideas');
  assert.equal((await errorOf(call(s, 'POST', '/api/docs', { title: 'Y', parent: 'game ideas' }))).status, 409);
  assert.deepEqual(s.mod.list().map((d) => d.title).sort(), ['Chapter one', 'GAME ideas', 'Game ideas']);
});

test('subpages: a sub-page can be a parent, down to level 4; a level 5 is a 400 and nothing is saved', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const l1 = await newDoc(s, 'Level one');
  const l2 = await call(s, 'POST', '/api/docs', { title: 'Level two', parent: l1.id });
  const l3 = await call(s, 'POST', '/api/docs', { title: 'Level three', parent: 'level TWO' });
  const l4 = await call(s, 'POST', '/api/docs', { title: 'Level four', parent: l3.id });
  assert.equal(l4.parent, l3.id, 'a level-4 doc is made');
  assert.equal(s.mod.findDoc(l4.id).parent, l3.id);
  const folders = fs.readdirSync(path.join(s.home, 'docs')).length;
  const five = await errorOf(call(s, 'POST', '/api/docs', { title: 'Level five', parent: l4.id }));
  assert.equal(five.status, 400);
  assert.equal(five.message, 'that would be 5 levels deep; sub-pages go 4 levels at most');
  assert.equal(s.mod.list().length, 4, 'the refused doc is not in the list');
  assert.equal(fs.readdirSync(path.join(s.home, 'docs')).length, folders, 'and has no folder');
});

test('subpages: a move to itself, or under one of its own sub-pages, is a 400 and nothing moves', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Top');
  const mid = await call(s, 'POST', '/api/docs', { title: 'Mid', parent: top.id });
  const leaf = await call(s, 'POST', '/api/docs', { title: 'Leaf', parent: mid.id });
  const before = fs.readFileSync(path.join(s.home, 'docs', top.id, 'doc.json'), 'utf8');
  const lists = s.lists.length;
  for (const parent of [top.id, 'Top', mid.id, 'Leaf']) {
    const err = await errorOf(call(s, 'POST', `/api/docs/${top.id}/move`, { parent }));
    assert.equal(err.status, 400);
    assert.equal(err.message, 'a doc cannot go under itself or under one of its sub-pages');
  }
  const midErr = await errorOf(call(s, 'POST', `/api/docs/${mid.id}/move`, { parent: leaf.id }));
  assert.equal(midErr.status, 400, 'a sub-page cannot go under its own sub-page either');
  assert.equal(fs.readFileSync(path.join(s.home, 'docs', top.id, 'doc.json'), 'utf8'), before, 'the top doc file is unchanged');
  assert.equal(s.mod.findDoc(top.id).parent, null);
  assert.equal(s.mod.findDoc(mid.id).parent, top.id);
  assert.equal(s.lists.length, lists, 'no list event');
});

test('subpages: a move that would take the tree past 4 levels is a 400 and nothing changes on disk', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const alpha = await newDoc(s, 'Alpha');
  const beta = await call(s, 'POST', '/api/docs', { title: 'Beta', parent: alpha.id }); // level 2
  const other = await newDoc(s, 'Other');
  const delta = await call(s, 'POST', '/api/docs', { title: 'Delta', parent: other.id });
  await call(s, 'POST', '/api/docs', { title: 'Echo', parent: delta.id }); // Other's tree is 3 levels tall
  const file = path.join(s.home, 'docs', other.id, 'doc.json');
  const before = fs.readFileSync(file, 'utf8');
  const lists = s.lists.length;
  const err = await errorOf(call(s, 'POST', `/api/docs/${other.id}/move`, { parent: beta.id }));
  assert.equal(err.status, 400);
  assert.equal(err.message, 'moving "Other" under "Beta" would make 5 levels deep, with its sub-pages; sub-pages go 4 levels at most');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'Other is unchanged on disk');
  assert.equal(s.mod.findDoc(other.id).parent, null);
  assert.equal(s.lists.length, lists, 'no list event');
  // The same tree under a level-1 doc is 4 levels, which is allowed.
  assert.equal((await call(s, 'POST', `/api/docs/${other.id}/move`, { parent: alpha.id })).parent, alpha.id);
});

test('subpages: a move under a doc, to the top level and back keeps the doc whole, and a reload keeps its parent', async (t) => {
  const home = tempHome(t);
  const s = setup({ home });
  t.after(() => s.mod.close());
  const top = await newDoc(s, 'Top');
  const other = await newDoc(s, 'Other');
  const sub = await call(s, 'POST', '/api/docs', { title: 'Sub', parent: top.id });
  await pmOps(s, sub.id, [put(P('Some words'))]);
  const before = await getDoc(s, sub.id);
  const moved = await call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: other.id });
  assert.equal(moved.parent, other.id);
  assert.equal(moved.title, 'Sub');
  const after = await getDoc(s, sub.id);
  assert.equal(after.parent, other.id);
  assert.equal(after.rev, before.rev, 'the rev is the same');
  assert.deepEqual(after.blocks, before.blocks, 'the blocks are the same');
  assert.equal(after.title, before.title, 'the title is the same');
  assert.equal(after.updated, before.updated, 'updated is the same');
  assert.equal(s.lists.at(-1).docs.find((d) => d.id === sub.id).parent, other.id, 'the list event has the new parent');
  assert.equal((await call(s, 'POST', `/api/docs/${sub.id}/move`, {})).parent, null, 'no parent means the top level');
  assert.equal((await getDoc(s, sub.id)).parent, null);
  await call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: 'top' });
  assert.equal(s.mod.findDoc(sub.id).parent, top.id);
  s.mod.close();
  const again = setup({ home });
  t.after(() => again.mod.close());
  assert.equal(again.mod.findDoc(sub.id).parent, top.id, 'after a reload the parent is still there');
  assert.equal(again.mod.findDoc(sub.id).rev, before.rev);
  assert.deepEqual(again.mod.findDoc(sub.id).blocks, before.blocks);
});

test('subpages: a move to the parent a doc already has changes nothing: no write and no list event', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Top');
  const sub = await call(s, 'POST', '/api/docs', { title: 'Sub', parent: top.id });
  const file = path.join(s.home, 'docs', sub.id, 'doc.json');
  const text = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;
  const lists = s.lists.length;
  assert.equal((await call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: top.id })).parent, top.id);
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'the file is the same');
  assert.equal(fs.statSync(file).mtimeMs, mtime, 'the file is not written');
  assert.equal(s.lists.length, lists, 'no doc.list event');
  const solo = await newDoc(s, 'Solo');
  const soloLists = s.lists.length;
  assert.equal((await call(s, 'POST', `/api/docs/${solo.id}/move`, {})).parent, null);
  assert.equal(s.lists.length, soloLists, 'a top-level doc moved to none sends no event either');
});

test('subpages: a move with an unknown parent is a 404, an ambiguous title a 409, and a parent that is not text a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Top');
  const sub = await newDoc(s, 'Sub');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: 'Nope' }))).status, 404);
  await newDoc(s, 'TOP');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: 'top' }))).status, 409);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${sub.id}/move`, { parent: 7 }))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/Nope/move`, { parent: top.id }))).status, 404, 'an unknown doc is a 404');
  assert.equal(s.mod.findDoc(sub.id).parent, null, 'nothing moved');
});

test('subpages: deleting a doc with grandchildren is a 409 that counts them all, and nothing is deleted', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Top');
  const mid = await call(s, 'POST', '/api/docs', { title: 'Mid', parent: top.id });
  const leaf = await call(s, 'POST', '/api/docs', { title: 'Leaf', parent: mid.id });
  const err = await errorOf(call(s, 'DELETE', `/api/docs/${top.id}`));
  assert.equal(err.status, 409);
  assert.equal(err.message, '"Top" has 2 sub-pages (Mid, Leaf); they are deleted with it. Say so to delete it.');
  const midErr = await errorOf(call(s, 'DELETE', `/api/docs/${mid.id}`));
  assert.equal(midErr.status, 409, 'a sub-page with its own sub-pages is refused the same way');
  assert.equal(midErr.message, '"Mid" has 1 sub-page (Leaf); it is deleted with it. Say so to delete it.');
  assert.equal(s.mod.list().length, 3);
  for (const id of [top.id, mid.id, leaf.id]) assert.ok(fs.existsSync(path.join(s.home, 'docs', id, 'doc.json')), `${id} is still saved`);
});

test('subpages: subpages=delete takes every sub-page at any depth with its folder; a sub-page with sub-pages takes only its branch', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Top');
  const mid = await call(s, 'POST', '/api/docs', { title: 'Mid', parent: top.id });
  const leaf = await call(s, 'POST', '/api/docs', { title: 'Leaf', parent: mid.id });
  const side = await call(s, 'POST', '/api/docs', { title: 'Side', parent: top.id });
  await upload(s, leaf.id, pngBytes());
  const other = await newDoc(s, 'Unrelated');
  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${mid.id}`, undefined, 'subpages=delete'), { ok: true });
  assert.deepEqual(s.mod.list().map((d) => d.id).sort(), [top.id, side.id, other.id].sort(), 'Mid and its leaf are gone; Top and Side stay');
  assert.equal(fs.existsSync(path.join(s.home, 'docs', leaf.id)), false, 'the grandchild folder is gone');
  assert.equal(fs.existsSync(path.join(s.home, 'docs', mid.id)), false, 'the sub-page folder is gone');
  assert.equal(s.mod.findDoc(side.id).parent, top.id);
  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${top.id}`, undefined, 'subpages=delete'), { ok: true });
  assert.deepEqual(s.mod.list().map((d) => d.id), [other.id]);
  assert.deepEqual(s.lists.at(-1).docs.map((d) => d.id), [other.id]);
  assert.equal(fs.existsSync(path.join(s.home, 'docs', side.id)), false, 'Side went with Top');
});

test('subpages: a doc saved before sub-pages has parent null in the list and after a reload', (t) => {
  const home = tempHome(t);
  writeSavedDoc(home, 'doc-aaaaaaaaaaaa', 'Old notes');
  const s = setup({ home });
  t.after(() => s.mod.close());
  assert.equal(s.mod.list()[0].parent, null);
  assert.equal(s.mod.findDoc('doc-aaaaaaaaaaaa').parent, null);
});

test('subpages: the summaries carry created (the doc\'s own) and parent; a saved doc with no created gets created null, and a stable summary', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Game ideas');
  const sub = await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  const rows = Object.fromEntries((await call(s, 'GET', '/api/docs')).docs.map((d) => [d.id, d]));
  assert.equal(rows[sub.id].created, (await getDoc(s, sub.id)).created, 'the summary has the same created as the doc');
  assert.ok(rows[sub.id].created, 'created is a time');
  assert.equal(rows[sub.id].parent, top.id, 'the summary has the parent');
  assert.equal(rows[top.id].parent, null, 'a top-level summary has parent null');

  // JSON.stringify leaves an undefined field out, so this file has no created at all, as a doc saved before it existed.
  const home = tempHome(t);
  writeSavedDoc(home, 'doc-bbbbbbbbbbbb', 'No created', { created: undefined });
  const old = setup({ home });
  t.after(() => old.mod.close());
  const first = old.mod.list().find((d) => d.id === 'doc-bbbbbbbbbbbb');
  assert.equal(first.created, null, 'no created in the file: created is null, not undefined');
  assert.deepEqual(old.mod.list().find((d) => d.id === 'doc-bbbbbbbbbbbb'), first, 'the same summary every time');
  assert.equal(old.mod.findDoc('doc-bbbbbbbbbbbb').title, 'No created');
});

test('subpages: deleting a doc that has sub-pages is a 409 that names them, and nothing is deleted', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Getting started');
  const a = await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  const b = await call(s, 'POST', '/api/docs', { title: 'X', parent: top.id });
  await upload(s, top.id, pngBytes());
  const err = await errorOf(call(s, 'DELETE', `/api/docs/${top.id}`));
  assert.equal(err.status, 409);
  assert.equal(err.message, '"Getting started" has 2 sub-pages (Chapter one, X); they are deleted with it. Say so to delete it.');
  const other = await errorOf(call(s, 'DELETE', `/api/docs/${top.id}`, undefined, 'subpages=yes'));
  assert.equal(other.status, 409, 'only subpages=delete is a yes');
  assert.equal(s.mod.list().length, 3);
  for (const id of [top.id, a.id, b.id]) assert.ok(fs.existsSync(path.join(s.home, 'docs', id, 'doc.json')), `${id} is still saved`);
  assert.equal(fs.readdirSync(path.join(s.home, 'docs', top.id, 'assets')).length, 1, 'its pictures stay');
});

test('subpages: subpages=delete deletes the doc and all its sub-pages, with their folders; other docs stay', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Getting started');
  const a = await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  const b = await call(s, 'POST', '/api/docs', { title: 'X', parent: top.id });
  await upload(s, a.id, pngBytes());
  await upload(s, top.id, jpegBytes(), 'image/jpeg');
  const other = await newDoc(s, 'Unrelated');
  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${top.id}`, undefined, 'subpages=delete'), { ok: true });
  assert.deepEqual(s.mod.list().map((d) => d.id), [other.id]);
  for (const id of [top.id, a.id, b.id]) assert.equal(fs.existsSync(path.join(s.home, 'docs', id)), false, `${id} is gone`);
  assert.deepEqual(s.lists.at(-1).docs.map((d) => d.id), [other.id]);
  assert.equal((await errorOf(getDoc(s, a.id))).status, 404);
});

test('subpages: deleting a sub-page is a plain delete; its parent and the other sub-pages stay', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const top = await newDoc(s, 'Getting started');
  const a = await call(s, 'POST', '/api/docs', { title: 'Chapter one', parent: top.id });
  const b = await call(s, 'POST', '/api/docs', { title: 'X', parent: top.id });
  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${a.id}`), { ok: true });
  assert.deepEqual(s.mod.list().map((d) => d.id).sort(), [top.id, b.id].sort());
  assert.equal(s.mod.list().find((d) => d.id === b.id).parent, top.id);
  assert.deepEqual(await call(s, 'DELETE', `/api/docs/${b.id}`, undefined, 'subpages=delete'), { ok: true });
  assert.deepEqual(s.mod.list().map((d) => d.id), [top.id]);
});

// ---- ops ----

test('ops: put inserts after a block, at the start (after null), or at the end (no after); a move and a replace', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('one'), H('Mechanics')]);
  assert.deepEqual(doc.blocks.map((b) => b.id), ['b1', 'b2', 'b3']);

  let r = await ownerOps(s, doc.id, [put(P('two'), 'b2')]);
  assert.equal(r.applied[0].id, 'b4', 'the next server id');
  let now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1', 'b2', 'b4', 'b3']);

  await ownerOps(s, doc.id, [{ op: 'put', node: P('top'), after: null }]);
  now = await getDoc(s, doc.id);
  assert.equal(now.blocks[0].id, 'b5');

  await ownerOps(s, doc.id, [{ op: 'put', id: 'c-abc123', node: P('the end') }]);
  now = await getDoc(s, doc.id);
  assert.equal(now.blocks.at(-1).id, 'c-abc123');

  await ownerOps(s, doc.id, [{ op: 'put', id: 'b2', node: P('moved'), after: 'c-abc123' }]);
  now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b5', 'b1', 'b4', 'b3', 'c-abc123', 'b2']);

  await ownerOps(s, doc.id, [{ op: 'put', id: 'b2', node: P('replaced') }]);
  now = await getDoc(s, doc.id);
  assert.equal(now.blocks.at(-1).id, 'b2', 'a replace with no after keeps the place');
  assert.equal(textOfBlock(now, 'b2'), 'replaced');
});

test('ops: del removes a block; an unknown id is ignored and changes nothing (no new rev)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('a'), P('b')]);
  const out = await ownerOps(s, doc.id, [{ op: 'del', id: 'b1' }, { op: 'del', id: 'b99' }]);
  assert.deepEqual(out.applied, [{ op: 'del', id: 'b1' }]);
  const now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b2']);
  const rev = now.rev;
  const none = await ownerOps(s, doc.id, [{ op: 'del', id: 'b99' }]);
  assert.deepEqual(none, { rev, applied: [] });
  assert.equal((await getDoc(s, doc.id)).rev, rev);
});

test('ops: one batch is one rev, and the event carries the ops, who, and the sender id', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const before = s.updates.length;
  const out = await ownerOps(s, doc.id, [put(P('x')), put(P('y')), { op: 'title', title: 'Renamed' }], 'web-9');
  assert.equal(out.rev, 2);
  assert.equal(s.updates.length, before + 1, 'one event for the batch');
  const ev = s.updates.at(-1);
  assert.equal(ev.id, doc.id);
  assert.equal(ev.rev, 2);
  assert.equal(ev.title, 'Renamed');
  assert.equal(ev.by, 'owner');
  assert.equal(ev.cid, 'web-9');
  assert.equal(ev.ops.length, 3);
  assert.deepEqual(ev.ops[2], { op: 'title', title: 'Renamed' });
  assert.equal(s.lists.at(-1).docs[0].rev, 2, 'the list is sent too');
});

test('ops: a bad op is a 400 and the whole batch is refused, so the doc does not change', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const cases = [
    [{ op: 'nope' }],
    [{ op: 'put', id: 'a b', node: P('x') }],
    [{ op: 'put', node: { type: 'video' } }],
    [{ op: 'put', node: { type: 'heading', attrs: { level: 4 }, content: [] } }],
    [{ op: 'put', node: { type: 'table' }, after: 5 }],
    [{ op: 'title', title: '   ' }],
    [{ op: 'del', id: 'x/y' }],
    [{ op: 'comment', id: 'c1' }],
    ['not an op'],
  ];
  for (const ops of cases) {
    const err = await errorOf(ownerOps(s, doc.id, [put(P('fine')), ...ops]));
    assert.equal(err.status, 400, JSON.stringify(ops));
  }
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/ops`, { ops: [], by: 'alice' }))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/ops`, { ops: 'x' }))).status, 400);
  const now = await getDoc(s, doc.id);
  assert.equal(now.rev, 1);
  assert.equal(now.blocks.length, 1, 'the good op in a refused batch did not stick');
});

test('ops: last write wins for one block; two clients on different blocks both survive', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('start'), P('other')]);
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b1', node: P('from A') }], 'client-a');
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b1', node: P('from B') }], 'client-b');
  let now = await getDoc(s, doc.id);
  assert.equal(textOfBlock(now, 'b1'), 'from B', 'the later arrival wins');
  assert.deepEqual(s.updates.slice(-2).map((e) => e.cid), ['client-a', 'client-b']);

  await ownerOps(s, doc.id, [{ op: 'put', id: 'b1', node: P('A edits one') }], 'client-a');
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b2', node: P('B edits two') }], 'client-b');
  now = await getDoc(s, doc.id);
  assert.equal(textOfBlock(now, 'b1'), 'A edits one');
  assert.equal(textOfBlock(now, 'b2'), 'B edits two');
});

test('comments: a new one needs text; an update keeps who and when; resolve and uncomment', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('anchor')]);
  assert.equal((await errorOf(ownerOps(s, doc.id, [{ op: 'comment', id: 'c1' }]))).status, 400);
  const first = await ownerOps(s, doc.id, [{ op: 'comment', id: 'c1', text: 'too close?' }]);
  assert.equal(first.applied[0].by, 'owner');
  let now = await getDoc(s, doc.id);
  const { by, ts } = now.comments.c1;
  assert.deepEqual(now.comments.c1, { id: 'c1', text: 'too close?', by: 'owner', ts: now.comments.c1.ts, resolved: false, replies: [] });
  s.clock.advance(5000);
  await pmOps(s, doc.id, [{ op: 'comment', id: 'c1', text: 'too close to VVVVVV?', resolved: true }]);
  now = await getDoc(s, doc.id);
  assert.equal(now.comments.c1.text, 'too close to VVVVVV?');
  assert.equal(now.comments.c1.resolved, true);
  assert.equal(now.comments.c1.by, by, 'the author stays');
  assert.equal(now.comments.c1.ts, ts, 'the time stays');
  await ownerOps(s, doc.id, [{ op: 'uncomment', id: 'c1' }, { op: 'uncomment', id: 'c9' }]);
  assert.deepEqual((await getDoc(s, doc.id)).comments, {});
});

test('replies: a reply op adds to the comment, by the caller at the time; a rid makes a retry add nothing; a missing comment is skipped', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('anchor')]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'c1', text: 'too close?' }]);
  const first = await ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: '  Keep it.  ' }]);
  assert.equal(first.applied.length, 1);
  assert.equal(first.applied[0].op, 'reply');
  assert.match(first.applied[0].reply.id, /^[A-Za-z0-9_-]{1,24}$/, 'the reply id is in the block id style');
  assert.deepEqual(first.applied[0].reply, { id: first.applied[0].reply.id, text: 'Keep it.', by: 'owner', ts: first.applied[0].reply.ts });
  s.clock.advance(5000);
  await pmOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'Agreed', rid: 'reply-pm01' }]);
  let now = await getDoc(s, doc.id);
  assert.equal(now.comments.c1.replies.length, 2);
  assert.equal(now.comments.c1.replies[1].by, 'pm');
  assert.equal(now.comments.c1.replies[1].ts, new Date(T0 + 5000).toISOString());
  assert.equal(now.comments.c1.text, 'too close?', 'the comment itself is kept');

  const again = await pmOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'Agreed', rid: 'reply-pm01' }]);
  assert.equal(again.applied.length, 0, 'the same rid is not added twice');
  assert.equal((await getDoc(s, doc.id)).comments.c1.replies.length, 2);

  const gone = await ownerOps(s, doc.id, [{ op: 'reply', id: 'c9', text: 'nobody' }]);
  assert.equal(gone.applied.length, 0);
  assert.equal((await errorOf(ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: '   ' }]))).status, 400, 'a reply needs text');
  assert.equal((await errorOf(ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'x', rid: 'a b' }]))).status, 400);
  assert.equal((await errorOf(ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'x'.repeat(4001) }]))).status, 400);
});

test('replies: a comment saved before replies existed reads as having none, and a new comment starts with []', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('anchor')]);
  const old = await getDoc(s, doc.id);
  old.comments.c0 = { id: 'c0', text: 'from before', by: 'owner', ts: '2026-10-01T00:00:00.000Z', resolved: false };
  fs.writeFileSync(path.join(s.home, 'docs', doc.id, 'doc.json'), JSON.stringify(old));
  const again = setup({ home: s.home });
  t.after(() => again.cleanup());
  const { text } = await call(again, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.match(text, /^\[c0\] Sam, open, not on any words: from before$/m);
  const r = await ownerOps(again, doc.id, [{ op: 'reply', id: 'c0', text: 'now a reply' }]);
  assert.equal(r.applied.length, 1);
  assert.equal((await getDoc(again, doc.id)).comments.c0.replies.length, 1);
});

test('digest: a reply from the owner is a comment change, named "new reply" under its section', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Notes');
  await ownerOps(s, doc.id, [
    { op: 'put', id: 'b2', node: H('Art direction') },
    { op: 'put', id: 'b3', node: { type: 'paragraph', content: [{ type: 'text', text: 'Gravity flip', marks: [{ type: 'comment', attrs: { cid: 'c1' } }] }] } },
    { op: 'comment', id: 'c1', text: 'too close?' },
  ]);
  s.clock.advance(20000);
  await ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'Keep the hook' }]);
  s.clock.advance(20000);
  assert.equal(s.injected[s.injected.length - 1], [
    '[Anvil doc] Sam edited "Notes" (1 change since your last look):',
    '- Art direction: new reply "Keep the hook"',
    'Use doc_read to see it.',
  ].join('\n'));
});

// ---- saving and reloading ----

test('persistence: a reload gives the same doc, byte for byte as the object', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('one'), TASKS(['a', 'b'], [1])]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'c1', text: 'hi' }]);
  const asset = await upload(s, doc.id, pngBytes());
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 4, h: 3, alt: 'pic', strokes: STROKES() } })]);
  const before = await getDoc(s, doc.id);
  const again = setup({ home: s.home });
  t.after(() => again.mod.close());
  assert.deepEqual(await getDoc(again, doc.id), before);
  assert.equal(JSON.stringify(await getDoc(again, doc.id)), JSON.stringify(before));
});

test('persistence: a broken doc file is skipped and left as it was', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'doc-0123456789ab';
  fs.mkdirSync(path.join(home, 'docs', id), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', id, 'doc.json'), '{ broken');
  const s = setup({ home });
  t.after(() => s.mod.close());
  assert.deepEqual(s.mod.list(), []);
  assert.equal(fs.readFileSync(path.join(home, 'docs', id, 'doc.json'), 'utf8'), '{ broken');
  assert.ok(s.logs.some((m) => /could not read/.test(m)));
});

// ---- strokes ----

test('strokes: a picture keeps its strokes through a reload, and its bytes do not change', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const bytes = pngBytes(640, 480, 2000);
  const asset = await upload(s, doc.id, bytes);
  const strokes = STROKES();
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 640, h: 480, alt: '', strokes } })]);
  const again = setup({ home: s.home });
  t.after(() => again.mod.close());
  const back = await getDoc(again, doc.id);
  const img = back.blocks.find((b) => b.node.type === 'docImage');
  assert.deepEqual(img.node.attrs.strokes, strokes);
  const file = path.join(s.home, 'docs', doc.id, 'assets', `${asset}.png`);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('strokes: a shorter list (an undo) is what is kept after a reload', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const strokes = STROKES();
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes } })]);
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b2', node: { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: strokes.slice(0, 1) } } }]);
  const again = setup({ home: s.home });
  t.after(() => again.mod.close());
  const img = (await getDoc(again, doc.id)).blocks.find((b) => b.node.type === 'docImage');
  assert.equal(img.node.attrs.strokes.length, 1);
  assert.equal(img.node.attrs.strokes[0].id, 's-aaaaaa');
});

test('strokes: over 20000 points, or a malformed stroke, is a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const img = (strokes) => put({ type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes } });
  const pen = (p) => ({ id: 's-aaaaaa', k: 'pen', c: '#d64a1f', w: 0.006, p });
  const many = Array.from({ length: 20001 }, () => [0.5, 0.5]);
  assert.equal((await errorOf(ownerOps(s, doc.id, [img([pen(many)])]))).status, 400);
  await ownerOps(s, doc.id, [img([pen(many.slice(1))])]);
  assert.equal((await getDoc(s, doc.id)).blocks.at(-1).node.attrs.strokes[0].p.length, 20000, 'exactly 20000 is fine');
  const bad = [
    { ...pen([[0.1, 0.1]]), k: 'blob' },
    { ...pen([[0.1, 0.1]]), c: 'red' },
    { ...pen([[0.1, 0.1]]), w: 0 },
    { ...pen([[0.1, 0.1]]), w: 2 },
    { ...pen([]) },
    { ...pen([[0.1]]) },
    { id: 's-aaaaaa', k: 'arrow', c: '#d64a1f', w: 0.01, a: [0.1, 0.2, 0.3] },
    { id: 's-aaaaaa', k: 'box', c: '#d64a1f', w: 0.01, r: [0.1, 0.2, 'x', 0.4] },
    { id: 'bad id!', k: 'pen', c: '#d64a1f', w: 0.01, p: [[0.1, 0.1]] },
    'not a stroke',
  ];
  for (const stroke of bad) {
    assert.equal((await errorOf(ownerOps(s, doc.id, [img([stroke])]))).status, 400, JSON.stringify(stroke).slice(0, 80));
  }
});

test('strokes: coordinates outside 0..1 are clamped, not refused', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: [{ id: 's-aaaaaa', k: 'pen', c: '#d64a1f', w: 0.006, p: [[-0.2, 1.4]] }] } })]);
  const img = (await getDoc(s, doc.id)).blocks.find((b) => b.node.type === 'docImage');
  assert.deepEqual(img.node.attrs.strokes[0].p, [[0, 1]]);
});

// ---- pictures ----

test('assets: a PNG and a JPEG are stored; get gives back the same bytes', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const png = pngBytes(8, 8);
  const up = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/png', data: png.toString('base64') });
  assert.match(up.asset, /^asset-[0-9a-f]{12}$/);
  assert.deepEqual(up, { asset: up.asset, type: 'image/png', bytes: png.length });
  const got = await call(s, 'GET', `/api/docs/${doc.id}/assets/${up.asset}`);
  assert.deepEqual(got, { asset: up.asset, type: 'image/png', data: png.toString('base64') });
  const jpg = jpegBytes();
  const up2 = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/jpeg', data: jpg.toString('base64') });
  assert.equal(up2.type, 'image/jpeg');
  assert.equal((await call(s, 'GET', `/api/docs/${doc.id}/assets/${up2.asset}`)).data, jpg.toString('base64'));
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${up2.asset}.jpg`)));
});

test('assets: wrong bytes, a data: prefix, or a type we do not take are a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const post = (body) => call(s, 'POST', `/api/docs/${doc.id}/assets`, body);
  assert.equal((await errorOf(post({ type: 'image/png', data: jpegBytes().toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/png', data: `data:image/png;base64,${pngBytes().toString('base64')}` }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/gif', data: pngBytes().toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/png', data: '' }))).status, 400);
});

test('assets: over 5 MB is a 413', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const big = pngBytes(10, 10, 5 * 1024 * 1024 + 1);
  const err = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/png', data: big.toString('base64') }));
  assert.equal(err.status, 413);
  assert.match(err.message, /5 MB/);
});

test('assets: a bad asset id is a 400, an unknown one a 404, and an asset belongs to its doc only', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await newDoc(s, 'A');
  const b = await newDoc(s, 'B');
  const asset = await upload(s, a.id, pngBytes());
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${a.id}/assets/xyz`))).status, 400);
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${a.id}/assets/asset-000000000000`))).status, 404);
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${b.id}/assets/${asset}`))).status, 404, 'not in the other doc');
  const img = { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: [] } };
  assert.equal((await errorOf(ownerOps(s, b.id, [put(img)]))).status, 400);
  assert.equal((await ownerOps(s, a.id, [put(img)])).applied.length, 1);
});

// ---- comments on pictures and videos: a whole picture, or a pin at a point on it ----

/** A doc with a text block (b1), a picture (b2) and a video (b3) in it. Returns { doc, pic, vid }. */
async function pictureDoc(s, title = 'Pins') {
  const doc = await newDoc(s, title);
  const pic = await upload(s, doc.id, pngBytes(4, 3));
  const vid = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes() })).asset;
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    { op: 'put', id: 'b1', node: P('Intro') },
    { op: 'put', id: 'b2', node: { type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [] } } },
    { op: 'put', id: 'b3', node: { type: 'video', attrs: { asset: vid, caption: '', autoplay: false } } },
  ]);
  return { doc: await getDoc(s, doc.id), pic, vid };
}
/** The PM's comment route on a doc (body as the route takes it). */
const pmCommentOn = (s, docId, body) => call(s, 'POST', `/api/docs/${docId}/pm/comment`, body);

test('anchor: a comment op on a picture or video keeps its place; the block must be one, the pin needs x and y, and the numbers are kept 0 to 1', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s);
  const put1 = (cid, extra) => ownerOps(s, doc.id, [{ op: 'comment', id: cid, text: 'hi', ...extra }]);
  await put1('cm-aaaaaaaa', { anchor: { block: 'b2' } });
  assert.deepEqual((await getDoc(s, doc.id)).comments['cm-aaaaaaaa'].anchor, { block: 'b2' }, 'a whole picture');
  await put1('cm-bbbbbbbb', { anchor: { block: 'b3', x: 1.4, y: -0.2 } });
  assert.deepEqual((await getDoc(s, doc.id)).comments['cm-bbbbbbbb'].anchor, { block: 'b3', x: 1, y: 0 }, 'clamped to 0 to 1');
  const bad = async (cid, anchor) => (await errorOf(put1(cid, { anchor }))).status;
  assert.equal(await bad('cm-cccccccc', { block: 'b1' }), 400, 'a text block is not a picture');
  assert.equal(await bad('cm-cccccccc', { block: 'b9' }), 400, 'no such block');
  assert.equal(await bad('cm-cccccccc', { block: 'b2', x: 0.5 }), 400, 'x without y');
  assert.equal(await bad('cm-cccccccc', { block: 'b2', y: 0.5 }), 400, 'y without x');
  assert.equal(await bad('cm-cccccccc', { block: 'b2', x: '0.5', y: 0.5 }), 400, 'a number, not text');
  assert.equal(await bad('cm-cccccccc', 'b2'), 400, 'an anchor is an object');
  assert.equal(await bad('cm-cccccccc', {}), 400, 'an anchor needs a block');
  assert.equal((await getDoc(s, doc.id)).comments['cm-cccccccc'], undefined, 'nothing was saved for the refused ones');
});

test('anchor: a later text, resolve or reply keeps the place; an anchor sent with an update is not read; replies and resolve work on it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-dddddddd', text: 'pin', anchor: { block: 'b2', x: 0.2, y: 0.3 } }]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-dddddddd', resolved: true }]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-dddddddd', text: 'pin, edited', anchor: { block: 'b3' } }]);
  let now = (await getDoc(s, doc.id)).comments['cm-dddddddd'];
  assert.deepEqual(now.anchor, { block: 'b2', x: 0.2, y: 0.3 }, 'kept from the making');
  assert.equal(now.text, 'pin, edited');
  assert.equal(now.resolved, true);
  await ownerOps(s, doc.id, [{ op: 'reply', id: 'cm-dddddddd', text: 'agreed' }]);
  now = (await getDoc(s, doc.id)).comments['cm-dddddddd'];
  assert.equal(now.replies.length, 1);
  assert.equal(now.replies[0].text, 'agreed');
  const reply = await pmCommentOn(s, doc.id, { reply_to: 'cm-dddddddd', text: 'thanks' });
  assert.equal(reply.ref, 'cm-dddddddd.r2');
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-dddddddd', resolved: false }]);
  assert.deepEqual((await getDoc(s, doc.id)).comments['cm-dddddddd'].anchor, { block: 'b2', x: 0.2, y: 0.3 });
});

test('pins: the PM comments on a picture ref with x and y; a pin is numbered by creation on its picture, and a whole picture has no pin number', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s);
  // The fake clock moves on between comments, so each one has its own time (the number is by time, then id).
  const first = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'top left', x: 0.1, y: 0.1 });
  assert.equal(first.picture, true);
  assert.equal(first.on, null);
  assert.equal(first.pin, 1);
  s.clock.advance(1000);
  const second = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'bottom', x: 0.5, y: 0.9 });
  assert.equal(second.pin, 2);
  s.clock.advance(1000);
  const whole = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'the whole picture' });
  assert.equal(whole.pin, null);
  assert.equal(whole.picture, true);
  s.clock.advance(1000);
  const onVideo = await pmCommentOn(s, doc.id, { ref: 'b3', text: 'at the start', x: 0, y: 1 });
  assert.equal(onVideo.pin, 1, 'each picture counts its own pins');
  const now = await getDoc(s, doc.id);
  assert.deepEqual(now.comments[first.ref].anchor, { block: 'b2', x: 0.1, y: 0.1 });
  assert.deepEqual(now.comments[whole.ref].anchor, { block: 'b2' });
  assert.deepEqual(now.comments[onVideo.ref].anchor, { block: 'b3', x: 0, y: 1 });
  assert.equal(core.pinNumber(now, second.ref), 2);
  assert.equal(core.pinNumber(now, whole.ref), null);
  assert.equal(core.pinNumber(now, first.ref), 1);
});

test('pins: a quote on a picture is a 400 that says why; x or y on words, or without a ref, is a 400; a comment on words is as before', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s);
  const err = async (body) => (await errorOf(pmCommentOn(s, doc.id, body))).message;
  assert.match(await err({ ref: 'b2', text: 'x', quote: 'anything' }), /picture or video, which has no words/);
  assert.match(await err({ ref: 'b1', text: 'x', x: 0.5, y: 0.5 }), /a picture or video: give its ref/);
  assert.match(await err({ ref: 'b2', text: 'x', x: 0.5 }), /both x and y/);
  assert.match(await err({ text: 'x', x: 0.5, y: 0.5 }), /give its ref/);
  assert.match(await err({ ref: 'b2', text: 'x', x: '0.5', y: 0.5 }), /x must be a number from 0 to 1/);
  assert.equal((await pmCommentOn(s, doc.id, { ref: 'b1', text: 'on words', quote: 'Intro' })).on, 'Intro');
  const clamped = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'out of range', x: 2, y: -1 });
  assert.deepEqual((await getDoc(s, doc.id)).comments[clamped.ref].anchor, { block: 'b2', x: 1, y: 0 });
});

test('read: a comment on a picture reads "on picture" with its pin and percentages, replies follow, and a comment whose picture is gone reads not on any words', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s);
  const pin = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'the sign', x: 0.354, y: 0.6 });
  const whole = await pmCommentOn(s, doc.id, { ref: 'b2', text: 'whole' });
  const vidPin = await pmCommentOn(s, doc.id, { ref: 'b3', text: 'the start', x: 0, y: 0.5 });
  await pmCommentOn(s, doc.id, { reply_to: pin.ref, text: 'noted' });
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-eeeeeeee', resolved: true }]).catch(() => null);
  const lines = () => call(s, 'GET', `/api/docs/${doc.id}/pm/read`).then((r) => r.text.split('\n'));
  let text = await lines();
  assert.ok(text.includes(`[${pin.ref}] PM, open, on picture b2 at pin 1 (35%,60%): the sign`), text.join('\n'));
  assert.ok(text.includes(`  [${pin.ref}.r1] PM: noted`));
  assert.ok(text.includes(`[${whole.ref}] PM, open, on picture b2: whole`));
  assert.ok(text.includes(`[${vidPin.ref}] PM, open, on video b3 at pin 1 (0%,50%): the start`));

  // Resolving shows in the line; deleting the picture leaves its comments as orphans, and nothing else changes.
  await ownerOps(s, doc.id, [{ op: 'comment', id: pin.ref, resolved: true }]);
  await ownerOps(s, doc.id, [{ op: 'del', id: 'b2' }]);
  text = await lines();
  assert.ok(text.includes(`[${pin.ref}] PM, resolved, not on any words: the sign`), text.join('\n'));
  assert.ok(text.includes(`[${whole.ref}] PM, open, not on any words: whole`));
  assert.ok(text.includes(`[${vidPin.ref}] PM, open, on video b3 at pin 1 (0%,50%): the start`), 'the video comment is not touched');
  assert.equal((await getDoc(s, doc.id)).comments[whole.ref].anchor.block, 'b2', 'the place is kept, just gone');
});

test('pins: the export names a comment on a picture by its place, and the page is still made', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const { doc } = await pictureDoc(s, 'Export pins');
  await pmCommentOn(s, doc.id, { ref: 'b2', text: 'the sign', x: 0.354, y: 0.6 });
  await pmCommentOn(s, doc.id, { ref: 'b2', text: 'whole' });
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
  assert.equal(out.published, true);
  const html = fs.readFileSync(out.file, 'utf8');
  assert.ok(html.includes(' on picture b2 at pin 1 (35%,60%): the sign'), 'the pin is named');
  assert.ok(html.includes(' on picture b2: whole'));
});

test('digest: a comment the owner makes on a picture is named under its section', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Art'), P('x')]);
  const pic = await upload(s, doc.id, pngBytes(4, 3));
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b3', node: { type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [] } }, after: 'b2' }]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'cm-ffffffff', text: 'Love this', anchor: { block: 'b3', x: 0.5, y: 0.5 } }]);
  s.clock.advance(25000);
  assert.equal(s.injected.length, 1, 'one digest for the picture and the comment');
  assert.match(s.injected[0], /- Art: [^\n]*added an image; new comment "Love this"/);
});

test('pinNumber: pins on one picture count 1, 2, ... by creation time and then id; a comment on words or on a whole picture is not a pin', () => {
  const T1 = '2026-11-03T10:00:00.000Z';
  const T2 = '2026-11-03T10:05:00.000Z';
  const doc = core.newDoc('doc-000000000001', 'P', 'owner', T1);
  const ops = [
    { op: 'put', node: { type: 'docImage', attrs: { asset: 'asset-000000000001', w: 4, h: 3, alt: '', strokes: [] } } },
    { op: 'put', node: { type: 'paragraph', content: [{ type: 'text', text: 'words here' }] } },
  ];
  const hasAsset = () => 'image/png';
  let next = core.applyOps(doc, ops, 'owner', T1, { hasAsset }).doc;
  // A later pin with an earlier id, made first in time: it is pin 1. The pins are made in batches, so each has its own time.
  next = core.applyOps(next, [{ op: 'comment', id: 'cm-bbbbbbbb', text: 'later id, earlier time', anchor: { block: 'b1', x: 0.1, y: 0.1 } }], 'owner', T1, { hasAsset }).doc;
  next = core.applyOps(next, [{ op: 'comment', id: 'cm-aaaaaaaa', text: 'earlier id, later time', anchor: { block: 'b1', x: 0.9, y: 0.9 } }], 'owner', T2, { hasAsset }).doc;
  next = core.applyOps(next, [{ op: 'comment', id: 'cm-cccccccc', text: 'whole', anchor: { block: 'b1' } }], 'owner', T2, { hasAsset }).doc;
  next = core.applyOps(next, [{ op: 'comment', id: 'cm-dddddddd', text: 'on words', quote: undefined }], 'owner', T2, { hasAsset }).doc;
  assert.equal(core.pinNumber(next, 'cm-bbbbbbbb'), 1, 'made first, though its id sorts later');
  assert.equal(core.pinNumber(next, 'cm-aaaaaaaa'), 2);
  assert.equal(core.pinNumber(next, 'cm-cccccccc'), null, 'a whole picture');
  assert.equal(core.pinNumber(next, 'cm-dddddddd'), null, 'no place');
  assert.equal(core.pinNumber(next, 'cm-nope0000'), null, 'no such comment');
});

// ---- pictures that move and videos: GIF, WebP, MP4 and WebM in the doc's assets ----

const MB_ = 1024 * 1024;

test('media: a GIF and a WebP are kept as sent, byte for byte, and come back with their own types', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const dir = path.join(s.home, 'docs', doc.id, 'assets');
  const gif = gifBytes({ frames: 3, w: 8, h: 6 });
  const up = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/gif', data: gif.toString('base64') });
  assert.deepEqual(up, { asset: up.asset, type: 'image/gif', bytes: gif.length });
  assert.deepEqual(await call(s, 'GET', `/api/docs/${doc.id}/assets/${up.asset}`), { asset: up.asset, type: 'image/gif', data: gif.toString('base64') });
  assert.ok(gif.equals(fs.readFileSync(path.join(dir, `${up.asset}.gif`))), 'the file on disk is the same bytes');
  const webp = webpBytes({ kind: 'anim', w: 9, h: 5 });
  const up2 = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/webp', data: webp.toString('base64') });
  assert.equal(up2.type, 'image/webp');
  assert.equal((await call(s, 'GET', `/api/docs/${doc.id}/assets/${up2.asset}`)).data, webp.toString('base64'));
  assert.ok(webp.equals(fs.readFileSync(path.join(dir, `${up2.asset}.webp`))));
});

test('media: the first bytes must be the type sent: a GIF sent as WebP, a WAVE as WebP, an unknown type, and a video in the picture route are 400s', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const post = (body) => call(s, 'POST', `/api/docs/${doc.id}/assets`, body);
  const wave = Buffer.concat([Buffer.from('RIFF', 'latin1'), u32(4), Buffer.from('WAVE', 'latin1')]);
  assert.equal((await errorOf(post({ type: 'image/webp', data: gifBytes().toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/webp', data: wave.toString('base64') }))).status, 400, 'a RIFF that is not WebP');
  assert.equal((await errorOf(post({ type: 'image/gif', data: webpBytes().toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/tiff', data: gifBytes().toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/gif', data: '' }))).status, 400);
  const video = await errorOf(post({ type: 'video/mp4', data: mp4Bytes().toString('base64') }));
  assert.equal(video.status, 400);
  assert.match(video.message, /video/, 'a video is sent to its own route');
});

test('media: a GIF or WebP up to 20 MB is taken; over 20 MB is a 413 that names the limit', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const big = gifBytes({ bytes: 20 * MB_ });
  const up = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/gif', data: big.toString('base64') });
  assert.equal(up.bytes, 20 * MB_);
  const over = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/webp', data: webpBytes({ kind: 'anim', bytes: 20 * MB_ + 1 }).toString('base64') }));
  assert.equal(over.status, 413);
  assert.match(over.message, /WebP is 20\.\d\d MB; WebP files are limited to 20 MB/);
});

test('video: an MP4 or WebM sent as the raw file is kept byte for byte, and its Content-Type must match its bytes', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const dir = path.join(s.home, 'docs', doc.id, 'assets');
  const mp4 = mp4Bytes(3000);
  const up = await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4 });
  assert.deepEqual(up, { asset: up.asset, type: 'video/mp4', bytes: mp4.length });
  assert.ok(mp4.equals(fs.readFileSync(path.join(dir, `${up.asset}.mp4`))));
  const webm = webmBytes(2000);
  const up2 = await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/webm', buf: webm });
  assert.equal(up2.type, 'video/webm');
  assert.ok(webm.equals(fs.readFileSync(path.join(dir, `${up2.asset}.webm`))));
  const post = (body) => call(s, 'POST', `/api/docs/${doc.id}/video`, body);
  assert.equal((await errorOf(post({ type: 'video/webm', buf: mp4 }))).status, 400, 'an MP4 sent as WebM');
  assert.equal((await errorOf(post({ type: 'video/mp4', buf: Buffer.alloc(0) }))).status, 400, 'empty');
  assert.equal((await errorOf(post({ type: 'image/png', buf: pngBytes() }))).status, 400, 'not a video type');
  assert.equal((await errorOf(post({ type: 'video/mp4', buf: pngBytes() }))).status, 400, 'a PNG sent as MP4');
  // The JSON route does not take a video either: it says where it goes.
  const json = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'video/mp4', data: mp4.toString('base64') }));
  assert.equal(json.status, 400);
  assert.match(json.message, /POST \/api\/docs\/<id>\/video/);
});

test('video: exactly 50 MB is allowed; over 50 MB is a 413 that names the limit', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const exact = mp4Bytes(50 * MB_);
  assert.equal((await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: exact })).bytes, 50 * MB_);
  const over = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes(50 * MB_ + 1) }));
  assert.equal(over.status, 413);
  assert.match(over.message, /MP4 is 50\.00 MB; MP4 files are limited to 50 MB/);
});

test('video: the JSON GET is a 415 that says to use the raw route; the raw route streams it with Range, HEAD and the bad ranges', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const mp4 = mp4Bytes(1000);
  for (let i = 24; i < mp4.length; i += 1) mp4[i] = i % 251;
  const { asset } = await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4 });
  const json = await errorOf(call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`));
  assert.equal(json.status, 415);
  assert.equal(json.message, 'video: use the /raw route');
  const file = path.join(s.home, 'docs', doc.id, 'assets', `${asset}.mp4`);

  const whole = s.mod.raw(doc.id, asset, undefined);
  assert.equal(whole.status, 200);
  assert.deepEqual(whole.headers, { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'X-Content-Type-Options': 'nosniff', 'Content-Length': 1000 });
  assert.equal(whole.path, file);
  assert.deepEqual([whole.start, whole.end], [0, 999]);
  const first = s.mod.raw(doc.id, asset, 'bytes=0-9');
  assert.equal(first.status, 206);
  assert.equal(first.headers['Content-Range'], 'bytes 0-9/1000');
  assert.equal(first.headers['Content-Length'], 10);
  assert.deepEqual([first.start, first.end], [0, 9]);
  const open = s.mod.raw(doc.id, asset, 'bytes=5-');
  assert.deepEqual([open.status, open.start, open.end, open.headers['Content-Length']], [206, 5, 999, 995]);
  const suffix = s.mod.raw(doc.id, asset, 'bytes=-4');
  assert.deepEqual([suffix.status, suffix.start, suffix.end, suffix.headers['Content-Range']], [206, 996, 999, 'bytes 996-999/1000']);
  const past = s.mod.raw(doc.id, asset, 'bytes=900-5000');
  assert.deepEqual([past.status, past.end], [206, 999], 'an end past the file is cut to the last byte');
  const far = s.mod.raw(doc.id, asset, 'bytes=5000-');
  assert.equal(far.status, 416);
  assert.equal(far.headers['Content-Range'], 'bytes */1000');
  assert.deepEqual([far.start, far.end], [null, null]);
  assert.equal(s.mod.raw(doc.id, asset, 'bytes=-0').status, 416, 'a suffix of nothing is not a range');
  assert.equal(s.mod.raw(doc.id, asset, 'bytes=9-3').status, 200, 'an end before the start is ignored');
  assert.equal(s.mod.raw(doc.id, asset, 'bytes=abc').status, 200, 'junk is ignored');
  // WebM and pictures stream too, with their own type.
  const { asset: web } = await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/webm', buf: webmBytes(100) });
  assert.equal(s.mod.raw(doc.id, web, undefined).headers['Content-Type'], 'video/webm');
  const { asset: pic } = await call(s, 'POST', `/api/docs/${doc.id}/assets`, { type: 'image/gif', data: gifBytes().toString('base64') });
  assert.equal(s.mod.raw(doc.id, pic, undefined).headers['Content-Type'], 'image/gif');
  assert.equal((await errorOf(Promise.resolve().then(() => s.mod.raw(doc.id, 'asset-000000000000', undefined)))).status, 404);
  assert.equal((await errorOf(Promise.resolve().then(() => s.mod.raw(doc.id, 'xyz', undefined)))).status, 400);
  const other = await newDoc(s, 'Other');
  assert.equal((await errorOf(Promise.resolve().then(() => s.mod.raw(other.id, asset, undefined)))).status, 404, 'not in the other doc');
});

test('media: the type of a file is read from its first bytes: a GIF, WebP, MP4 and WebM are told apart, a WAVE and text are not media', () => {
  assert.equal(core.mediaType(gifBytes()), 'image/gif');
  assert.equal(core.mediaType(Buffer.from('GIF87a')), 'image/gif');
  assert.equal(core.mediaType(webpBytes()), 'image/webp');
  assert.equal(core.mediaType(mp4Bytes()), 'video/mp4');
  assert.equal(core.mediaType(webmBytes()), 'video/webm');
  assert.equal(core.mediaType(pngBytes()), 'image/png');
  assert.equal(core.mediaType(jpegBytes()), 'image/jpeg');
  assert.equal(core.mediaType(Buffer.concat([Buffer.from('RIFF', 'latin1'), u32(4), Buffer.from('WAVE', 'latin1')])), null);
  assert.equal(core.mediaType(Buffer.from('hello world')), null);
  assert.equal(core.mediaType(Buffer.alloc(0)), null);
  assert.equal(core.imageType(mp4Bytes()), null, 'a video is not a picture');
  assert.equal(core.imageType(webpBytes()), 'image/webp');
});

test('media: the picture size of a GIF, and of a WebP in each of its three forms; an animated one is told apart', () => {
  assert.deepEqual(core.imageSize(gifBytes({ w: 300, h: 200 })), { w: 300, h: 200 });
  assert.deepEqual(core.imageSize(webpBytes({ w: 320, h: 240, kind: 'lossy' })), { w: 320, h: 240 });
  assert.deepEqual(core.imageSize(webpBytes({ w: 17, h: 9, kind: 'lossless' })), { w: 17, h: 9 });
  assert.deepEqual(core.imageSize(webpBytes({ w: 640, h: 480, kind: 'anim' })), { w: 640, h: 480 });
  assert.equal(core.imageSize(Buffer.from('GIF89a')), null, 'too short for a size');
  assert.equal(core.isAnimated(gifBytes({ frames: 1 })), false);
  assert.equal(core.isAnimated(gifBytes({ frames: 2 })), true);
  assert.equal(core.isAnimated(gifBytes({ frames: 7 })), true);
  assert.equal(core.isAnimated(webpBytes({ kind: 'anim' })), true);
  assert.equal(core.isAnimated(webpBytes({ kind: 'lossy' })), false);
  assert.equal(core.isAnimated(pngBytes()), false);
});

test('video block: a video of the doc, with a caption and autoplay; a picture in a video block, a video in a picture block, and a video inside a list are 400s', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const vid = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes() })).asset;
  const pic = await upload(s, doc.id, pngBytes(4, 3));
  // The new block takes the next free id (b2: the doc's own empty paragraph is b1).
  await ownerOps(s, doc.id, [put({ type: 'video', attrs: { asset: vid, caption: 'Turn', autoplay: true } })]);
  const now = await getDoc(s, doc.id);
  assert.deepEqual(blockOf(now, 'b2').node.attrs, { asset: vid, caption: 'Turn', autoplay: true, bid: 'b2', by: 'owner' });
  await ownerOps(s, doc.id, [put({ type: 'video', attrs: { asset: vid } })]);
  assert.deepEqual(blockOf(await getDoc(s, doc.id), 'b3').node.attrs, { asset: vid, caption: '', autoplay: false, bid: 'b3', by: 'owner' }, 'the defaults');
  const bad = (node) => errorOf(ownerOps(s, doc.id, [put(node)]));
  assert.equal((await bad({ type: 'video', attrs: { asset: pic } })).status, 400, 'a picture is not a video');
  assert.equal((await bad({ type: 'video', attrs: { asset: 'asset-000000000000' } })).status, 400, 'not in the doc');
  assert.equal((await bad({ type: 'video', attrs: { asset: vid, autoplay: 'yes' } })).status, 400);
  assert.equal((await bad({ type: 'video', attrs: { asset: vid, caption: 7 } })).status, 400);
  assert.equal((await bad({ type: 'video', content: [P('x')], attrs: { asset: vid } })).status, 400, 'a video has no content');
  assert.equal((await bad({ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'video', attrs: { asset: vid } }] }] })).status, 400, 'a block of its own');
  assert.equal((await bad({ type: 'docImage', attrs: { asset: vid, w: 4, h: 3, alt: '', strokes: [] } })).status, 400, 'a video in a picture block');
  assert.equal((await bad({ type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [], animated: 'yes' } })).status, 400, 'animated is true or false');
  // An animated picture keeps the flag; a picture that is not animated has none stored.
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [], animated: true } })]);
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [], animated: false } })]);
  const last = (await getDoc(s, doc.id)).blocks;
  assert.equal(last[3].node.attrs.animated, true);
  assert.equal('animated' in last[4].node.attrs, false);
});

test('add_image: a GIF that moves is an animated picture, a still GIF or WebP is not, and a WebP that moves is too; each is an image block', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Motion')]);
  const add = (name, bytes) => {
    const file = path.join(s.home, name);
    fs.writeFileSync(file, bytes);
    return call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, section: 'Motion' });
  };
  const moving = await add('moving.gif', gifBytes({ frames: 4, w: 30, h: 20 }));
  assert.equal(moving.kind, 'image');
  const still = await add('still.gif', gifBytes({ frames: 1, w: 30, h: 20 }));
  const webp = await add('moving.webp', webpBytes({ kind: 'anim', w: 50, h: 40 }));
  const webpStill = await add('still.webp', webpBytes({ kind: 'lossy', w: 50, h: 40 }));
  const now = await getDoc(s, doc.id);
  const attrsOf = (ref) => blockOf(now, ref).node.attrs;
  assert.deepEqual(attrsOf(moving.ref), { asset: moving.asset, w: 30, h: 20, alt: '', strokes: [], animated: true, bid: moving.ref, by: 'pm' });
  assert.equal('animated' in attrsOf(still.ref), false);
  assert.equal(attrsOf(webp.ref).animated, true);
  assert.equal(attrsOf(webp.ref).w, 50);
  assert.equal('animated' in attrsOf(webpStill.ref), false);
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${moving.asset}.gif`)), 'stored as the GIF');
});

test('add_video: an MP4 or WebM becomes a video block with its caption; add_video refuses a picture, text and a missing file; add_image takes a video too', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Clips')]);
  const mp4 = path.join(s.home, 'clip.mp4');
  fs.writeFileSync(mp4, mp4Bytes(2000));
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: mp4, section: 'clips', caption: 'The hall' });
  assert.equal(out.kind, 'video');
  assert.match(out.asset, /^asset-[0-9a-f]{12}$/);
  assert.equal(out.ref, 'b2', 'the doc\'s only block is the heading, so the video is b2');
  const now = await getDoc(s, doc.id);
  assert.deepEqual(blockOf(now, 'b2').node, { type: 'video', attrs: { asset: out.asset, caption: 'The hall', autoplay: false, bid: 'b2', by: 'pm' } });
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${out.asset}.mp4`)));
  const webm = path.join(s.home, 'clip.webm');
  fs.writeFileSync(webm, webmBytes(500));
  const viaImage = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: webm, section: 'Clips' });
  assert.equal(viaImage.kind, 'video', 'add_image makes a video block for a video file');
  const png = path.join(s.home, 'shot.png');
  fs.writeFileSync(png, pngBytes());
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: png, section: 'Clips' }))).status, 400);
  const text = path.join(s.home, 'notes.txt');
  fs.writeFileSync(text, 'just words');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: text, section: 'Clips' }))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: path.join(s.home, 'nope.mp4'), section: 'Clips' }))).status, 404);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: mp4, section: 'Nope' }))).status, 404);
  const huge = path.join(s.home, 'huge.mp4');
  fs.writeFileSync(huge, mp4Bytes(50 * MB_ + 1));
  const big = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_video`, { path: huge, section: 'Clips' }));
  assert.equal(big.status, 413);
  assert.match(big.message, /50 MB/);
});

test('read: a video reads as its file, with autoplay and its caption; an animated picture reads as animated', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const vid = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes() })).asset;
  const pic = await upload(s, doc.id, gifBytes({ frames: 2 }), 'image/gif');
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    { op: 'put', id: 'b2', node: { type: 'video', attrs: { asset: vid, caption: 'Turn', autoplay: true } } },
    { op: 'put', id: 'b3', node: { type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: '', strokes: [], animated: true } } },
  ]);
  const lines = (await call(s, 'GET', `/api/docs/${doc.id}/pm/read`)).text.split('\n');
  assert.match(lines[1], /^\[b2\] \(video, file .*[\\/]assets[\\/]asset-[0-9a-f]{12}\.mp4, autoplay, caption "Turn"\)$/);
  assert.match(lines[2], /^\[b3\] \(image 4x3, file .*\.gif, animated\)$/);
});

test('digest: a video the owner adds reads "added a video" under its section', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Clips')]);
  const vid = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes() })).asset;
  await ownerOps(s, doc.id, [put({ type: 'video', attrs: { asset: vid, caption: '' } }, 'b1')]);
  s.clock.advance(25000);
  assert.equal(s.injected.length, 1);
  assert.match(s.injected[0], /- Clips: added a video/);
});

test('export: a video that fits is embedded in a player; a video too big for the page is a line that says so, and the page is still published', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Clips');
  // Two 5 MB videos are 6.7 MB each on the page as base64: the first fits beside the small one, the second does not.
  const small = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes(1000) })).asset;
  const five = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes(5 * MB_) })).asset;
  const later = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes(5 * MB_) })).asset;
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    put({ type: 'video', attrs: { asset: small, caption: 'Short', autoplay: false } }),
    put({ type: 'video', attrs: { asset: five, caption: 'Long', autoplay: true } }),
    put({ type: 'video', attrs: { asset: later, caption: 'Later', autoplay: false } }),
  ]);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
  assert.equal(out.published, true, 'the page is still published');
  const html = fs.readFileSync(out.file, 'utf8');
  assert.equal(html.split('<video ').length - 1, 2, 'the first two are embedded, in order');
  assert.ok(html.includes('data:video/mp4;base64,'));
  assert.equal(html.split('[video not included in this page]').length - 1, 1, 'the third is a line');
  assert.ok(html.includes('<figcaption>Short</figcaption>') && html.includes('<figcaption>Long</figcaption>') && html.includes('<figcaption>Later</figcaption>'), 'every caption shows');
  assert.ok(html.includes('autoplay muted loop'), 'autoplay is muted, so browsers allow it');
  assert.ok(!/<script/i.test(html));
  assert.ok(Buffer.byteLength(html) <= 9 * MB_, 'under the export limit');
});

test('export: a video of 9 MB or more is never embedded: its line says so, and the page is published with the rest', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Big');
  const huge = (await call(s, 'POST', `/api/docs/${doc.id}/video`, { type: 'video/mp4', buf: mp4Bytes(10 * MB_) })).asset;
  const pic = await upload(s, doc.id, pngBytes(4, 3));
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    put({ type: 'video', attrs: { asset: huge, caption: '', autoplay: false } }),
    put({ type: 'docImage', attrs: { asset: pic, w: 4, h: 3, alt: 'pic', strokes: [] } }),
  ]);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
  assert.equal(out.published, true);
  const html = fs.readFileSync(out.file, 'utf8');
  assert.ok(html.includes('[video not included in this page]'));
  assert.ok(!html.includes('data:video/mp4'));
  assert.ok(html.includes('data:image/png;base64,'), 'the picture is still there');
});

// ---- originals: the full-size copy of a picture, kept beside its display copy ----

test('originals: one is stored beside the picture; size=original gives it back; the plain GET is still the picture', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const display = pngBytes(8, 8);
  const asset = await upload(s, doc.id, display);
  const orig = jpegBytes(640, 480);
  const up = await call(s, 'POST', `/api/docs/${doc.id}/assets/${asset}/original`, { type: 'image/jpeg', data: orig.toString('base64') });
  assert.deepEqual(up, { asset, type: 'image/jpeg', bytes: orig.length });
  const dir = path.join(s.home, 'docs', doc.id, 'assets');
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${asset}.orig.jpg`, `${asset}.png`].sort());
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, `${asset}.orig.jpg`)).mode & 0o777, 0o600);
  assert.deepEqual(await call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original'), { asset, type: 'image/jpeg', data: orig.toString('base64') });
  const picture = { asset, type: 'image/png', data: display.toString('base64') };
  assert.deepEqual(await call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`), picture, 'no size: the picture, as before');
  assert.deepEqual(await call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=full'), picture, 'any other size: the picture');
});

test('originals: none stored is a 404 for size=original, with no fallback to the picture; a bad or unknown asset id is a 400 or 404', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const err = await errorOf(call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original'));
  assert.equal(err.status, 404);
  assert.equal(err.message, 'original not found');
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${doc.id}/assets/xyz`, undefined, 'size=original'))).status, 400);
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${doc.id}/assets/asset-000000000000`, undefined, 'size=original'))).status, 404);
});

test('originals: a new one replaces the earlier original, including one of the other type', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const dir = path.join(s.home, 'docs', doc.id, 'assets');
  const url = `/api/docs/${doc.id}/assets/${asset}/original`;
  const original = () => call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original');
  await call(s, 'POST', url, { type: 'image/png', data: pngBytes(100, 100, 300).toString('base64') });
  const jpg = jpegBytes(200, 200);
  await call(s, 'POST', url, { type: 'image/jpeg', data: jpg.toString('base64') });
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${asset}.orig.jpg`, `${asset}.png`].sort(), 'the png original is gone');
  assert.deepEqual(await original(), { asset, type: 'image/jpeg', data: jpg.toString('base64') });
  const png = pngBytes(100, 100, 300);
  await call(s, 'POST', url, { type: 'image/png', data: png.toString('base64') });
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${asset}.orig.png`, `${asset}.png`].sort(), 'the jpeg original is gone');
  assert.deepEqual(await original(), { asset, type: 'image/png', data: png.toString('base64') });
});

test('originals: wrong bytes, a data: prefix, a type we do not take, or no data are a 400, and the earlier original stays', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const url = `/api/docs/${doc.id}/assets/${asset}/original`;
  const good = pngBytes(20, 20, 300);
  await call(s, 'POST', url, { type: 'image/png', data: good.toString('base64') });
  const post = (body) => call(s, 'POST', url, body);
  assert.equal((await errorOf(post({ type: 'image/png', data: jpegBytes().toString('base64') }))).status, 400, 'a JPEG sent as PNG');
  assert.equal((await errorOf(post({ type: 'image/png', data: `data:image/png;base64,${good.toString('base64')}` }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/gif', data: good.toString('base64') }))).status, 400);
  assert.equal((await errorOf(post({ type: 'image/png', data: '' }))).status, 400);
  assert.equal((await errorOf(post({}))).status, 400);
  assert.deepEqual(await call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original'), { asset, type: 'image/png', data: good.toString('base64') });
});

test('originals: exactly 25 MB is allowed; over 25 MB is a 413, and the earlier original stays', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  const url = `/api/docs/${doc.id}/assets/${asset}/original`;
  const ok = pngBytes(10, 10, 25 * 1024 * 1024);
  assert.equal((await call(s, 'POST', url, { type: 'image/png', data: ok.toString('base64') })).bytes, ok.length);
  const over = pngBytes(10, 10, 25 * 1024 * 1024 + 1);
  const err = await errorOf(call(s, 'POST', url, { type: 'image/png', data: over.toString('base64') }));
  assert.equal(err.status, 413);
  assert.match(err.message, /25 MB/);
  assert.equal((await call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original')).data, ok.toString('base64'));
});

test('originals: a bad asset id is a 400, an asset of another doc or a doc that is not there a 404, and nothing is written', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await newDoc(s, 'A');
  const b = await newDoc(s, 'B');
  const asset = await upload(s, a.id, pngBytes());
  const jpg = { type: 'image/jpeg', data: jpegBytes().toString('base64') };
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${a.id}/assets/xyz/original`, jpg))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${a.id}/assets/asset-000000000000/original`, jpg))).status, 404);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${b.id}/assets/${asset}/original`, jpg))).status, 404, 'not in the other doc');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/doc-000000000000/assets/${asset}/original`, jpg))).status, 404);
  assert.deepEqual(fs.readdirSync(path.join(s.home, 'docs', a.id, 'assets')), [`${asset}.png`]);
  assert.equal(fs.existsSync(path.join(s.home, 'docs', b.id, 'assets')), false);
});

test('originals: deleting the doc takes its originals with its folder', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, pngBytes());
  await call(s, 'POST', `/api/docs/${doc.id}/assets/${asset}/original`, { type: 'image/jpeg', data: jpegBytes().toString('base64') });
  await call(s, 'DELETE', `/api/docs/${doc.id}`);
  assert.equal(fs.existsSync(path.join(s.home, 'docs', doc.id)), false);
  assert.equal((await errorOf(call(s, 'GET', `/api/docs/${doc.id}/assets/${asset}`, undefined, 'size=original'))).status, 404);
});

// ---- who edited last (by) ----

/** Takes the by field out of a doc's saved file, as the docs saved before it was added had it. */
function dropBy(home, id) {
  const file = path.join(home, 'docs', id, 'doc.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete doc.by;
  fs.writeFileSync(file, JSON.stringify(doc));
}

test('by: the summary shows who edited last, in the list, the events and after a reload', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('one')]);
  assert.equal((await call(s, 'GET', '/api/docs')).docs[0].by, 'owner');
  await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Ideas', kind: 'paragraph', text: 'from the PM' });
  assert.equal((await call(s, 'GET', '/api/docs')).docs[0].by, 'pm');
  assert.equal(s.lists.at(-1).docs[0].by, 'pm', 'the doc.list event');
  assert.equal(s.mod.list()[0].by, 'pm');
  const again = setup({ home: s.home });
  t.after(() => again.mod.close());
  assert.equal((await call(again, 'GET', '/api/docs')).docs[0].by, 'pm', 'after a reload');
  assert.equal((await getDoc(again, doc.id)).by, 'pm');

  await ownerOps(s, doc.id, [put(P('from Sam'))]);
  assert.equal((await call(s, 'GET', '/api/docs')).docs[0].by, 'owner');
  assert.equal(s.lists.at(-1).docs[0].by, 'owner');
  const third = setup({ home: s.home });
  t.after(() => third.mod.close());
  assert.equal((await call(third, 'GET', '/api/docs')).docs[0].by, 'owner', 'after a reload');
  assert.equal((await getDoc(third, doc.id)).by, 'owner');
});

test('by: a new doc is the owner\'s, and a batch that changes nothing leaves the editor as it was', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Mine');
  assert.equal(doc.by, 'owner');
  await pmOps(s, doc.id, [put(P('the PM'))]);
  await ownerOps(s, doc.id, [{ op: 'del', id: 'b99' }]);
  assert.equal((await getDoc(s, doc.id)).by, 'pm', 'nothing applied from Sam, so still the PM');
});

test('by: an old doc file with no by takes the editor of its last block, and the owner when there is none', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const pm = await docWith(s, [P('a')], 'Edited by the PM');
  await pmOps(s, pm.id, [put(P('b'))]);
  const owner = await docWith(s, [P('a')], 'Edited by Sam');
  const emptyId = 'doc-0123456789ab';
  fs.mkdirSync(path.join(s.home, 'docs', emptyId), { recursive: true });
  fs.writeFileSync(path.join(s.home, 'docs', emptyId, 'doc.json'), JSON.stringify(core.newDoc(emptyId, 'Empty', 'pm', '2026-10-30T09:00:00.000Z')));
  for (const id of [pm.id, owner.id, emptyId]) dropBy(s.home, id);
  const old = setup({ home: s.home });
  t.after(() => old.mod.close());
  const byId = Object.fromEntries((await call(old, 'GET', '/api/docs')).docs.map((d) => [d.id, d.by]));
  assert.equal(byId[pm.id], 'pm');
  assert.equal(byId[owner.id], 'owner');
  assert.equal(byId[emptyId], 'owner', 'no blocks: Sam');
});

// ---- the digest for the PM ----

test('digest: many changes from the owner are one PM event, sent after he has been quiet for 20 seconds', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Notes');
  await ownerOps(s, doc.id, [put(H('Ideas'))]);
  s.clock.advance(20000);
  assert.equal(s.injected.length, 1, 'the first change goes out on its own');
  s.injected.length = 0;
  for (let i = 0; i < 30; i += 1) {
    await ownerOps(s, doc.id, [put(P(`line ${i}`))]);
    s.clock.advance(3000);
  }
  assert.equal(s.injected.length, 0, 'still typing: nothing yet');
  s.clock.advance(16000);
  assert.equal(s.injected.length, 0, 'quiet for 19 seconds: not yet');
  s.clock.advance(1000);
  assert.equal(s.injected.length, 1, 'quiet for 20 seconds: one event');
  const [text] = s.injected;
  assert.ok(text.startsWith('[Anvil doc] Sam edited "Notes" (30 changes since your last look):\n'), text);
  assert.ok(text.includes('- Ideas: added "line 0"; added "line 1"'));
  assert.ok(text.endsWith('\nUse doc_read to see it.'));
  for (const line of text.split('\n')) assert.ok(line.length <= 120, `a line is at most 120 characters: ${line}`);
  s.clock.advance(60000);
  assert.equal(s.injected.length, 1, 'no second event for the same changes');
});

test('digest: the event carries the id of the doc it is about', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Notes');
  await ownerOps(s, doc.id, [put(H('Ideas'))]);
  s.clock.advance(20000);
  s.injected.length = 0;
  s.injectedIds.length = 0;
  await ownerOps(s, doc.id, [put(P('a thought'))]);
  s.clock.advance(20000);
  assert.equal(s.injected.length, 1);
  assert.deepEqual(s.injectedIds, [doc.id], 'the digest names its doc');
});

test('docOfToolInput: the doc the input names; else the one doc a block ref is in; else the only doc; else null', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await newDoc(s, 'Plans');
  await ownerOps(s, a.id, [{ op: 'put', id: 'c-aaaaaa', node: P('in plans') }]);
  const b = await newDoc(s, 'Ideas');
  await ownerOps(s, b.id, [{ op: 'put', id: 'c-bbbbbb', node: P('in ideas') }]);
  const of = s.mod.docOfToolInput;
  // A title, an id, and `_` (refused with two docs, so null)
  assert.equal(of({ doc: 'plans' }), a.id);
  assert.equal(of({ doc: b.id }), b.id);
  assert.equal(of({ doc: '_' }), null);
  assert.equal(of({ doc: 'Nope' }), null, 'a doc that is not there gives null, not an error');
  // The input names a doc, so it wins over a ref that is in another doc
  assert.equal(of({ doc: 'Plans', ref: 'c-bbbbbb' }), a.id);
  // No doc named: a block ref that exactly one doc holds, after: works the same
  assert.equal(of({ ref: 'c-bbbbbb' }), b.id);
  assert.equal(of({ ref: 'c-aaaaaa.1' }), a.id, 'an item ref uses its block');
  assert.equal(of({ after: 'c-aaaaaa' }), a.id);
  // A ref in both docs (b1 is in each), or none at all, with two docs: null
  assert.equal(of({ ref: 'b1' }), null);
  assert.equal(of({}), null);
  assert.equal(of({ ref: 'Ideas' }), null, 'a word that is no block id gives null');
  assert.equal(of(null), null);
  // One doc only: any input with no name or ref is that doc
  const solo = setup();
  t.after(() => solo.cleanup());
  const only = await newDoc(solo, 'Only');
  assert.equal(solo.mod.docOfToolInput({}), only.id);
  assert.equal(solo.mod.docOfToolInput({ ref: 'b9' }), only.id);
});

test('hasDoc: true for a saved doc id, false for anything else', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Notes');
  assert.equal(s.mod.hasDoc(doc.id), true);
  assert.equal(s.mod.hasDoc('doc-000000000000'), false);
  assert.equal(s.mod.hasDoc('Notes'), false, 'a title is not an id');
  assert.equal(s.mod.hasDoc(null), false);
  assert.equal(s.mod.hasDoc(['x']), false);
});

test('digest: a new change restarts the quiet timer', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  await ownerOps(s, doc.id, [put(H('Ideas'))]);
  s.clock.advance(15000);
  await ownerOps(s, doc.id, [put(P('x'))]);
  s.clock.advance(15000);
  assert.equal(s.injected.length, 0, '15 seconds after the last change: not yet');
  s.clock.advance(5000);
  assert.equal(s.injected.length, 1);
  assert.ok(s.injected[0].includes('(2 changes since your last look)'));
});

test('digest: at most five minutes after the first unsent change, even while the owner keeps typing', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  for (let i = 0; i <= 30; i += 1) {
    await ownerOps(s, doc.id, [put(P(`tick ${i}`))]);
    if (i < 30) s.clock.advance(10000);
  }
  assert.equal(s.injected.length, 1, 'the longest wait (300 seconds from the first change) sent one');
  assert.ok(s.injected[0].includes('(30 changes since your last look)'), s.injected[0].split('\n')[0]);
  s.clock.advance(10000);
  assert.equal(s.injected.length, 1, 'the newest change waits for its own quiet time');
  s.clock.advance(10000);
  assert.equal(s.injected.length, 2);
  assert.ok(s.injected[1].includes('(1 change since your last look)'));
});

test('digest: the PM\'s own edits never trigger it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  await pmOps(s, doc.id, [put(H('From the PM')), put(P('and more'))]);
  s.clock.advance(10 * 60 * 1000);
  assert.deepEqual(s.injected, []);
});

test('digest: with pm.autoEvents off nothing is sent, now or when it is turned on later', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  s.settings.autoEvents = false;
  await ownerOps(s, doc.id, [put(H('Ideas'))]);
  s.clock.advance(60000);
  assert.deepEqual(s.injected, []);
  s.settings.autoEvents = true;
  s.clock.advance(10 * 60 * 1000);
  assert.deepEqual(s.injected, [], 'nothing held from before');
});

test('digest: the text names the section and the change (added, ticked, marked up, new comment)', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Notes');
  // The new doc's empty paragraph is b1, so the heading is b2 and the list b3.
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b2', node: H('Checklist') }, { op: 'put', id: 'b3', node: TASKS(['Pick an engine', 'Pick a name']) }]);
  s.clock.advance(20000);
  assert.equal(s.injected[0], [
    '[Anvil doc] Sam edited "Notes" (2 changes since your last look):',
    '- added section "Checklist"',
    '- Checklist: added "Pick an engine / Pick a name"',
    'Use doc_read to see it.',
  ].join('\n'));

  const list = blockOf(await getDoc(s, doc.id), 'b3').node;
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b3', node: { ...list, content: [{ ...list.content[0], attrs: { checked: true } }, list.content[1]] } }]);
  s.clock.advance(20000);
  assert.equal(s.injected[1], [
    '[Anvil doc] Sam edited "Notes" (1 change since your last look):',
    '- Checklist: ticked "Pick an engine"',
    'Use doc_read to see it.',
  ].join('\n'));

  const asset = await upload(s, doc.id, pngBytes());
  await ownerOps(s, doc.id, [
    { op: 'put', id: 'b4', node: H('Art direction') },
    { op: 'put', id: 'b5', node: { type: 'paragraph', content: [{ type: 'text', text: 'Gravity flip', marks: [{ type: 'comment', attrs: { cid: 'c1' } }] }] } },
    { op: 'put', id: 'b6', node: { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: [] } } },
  ]);
  s.clock.advance(20000);
  await ownerOps(s, doc.id, [
    { op: 'put', id: 'b6', node: { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: STROKES() } } },
    { op: 'comment', id: 'c1', text: 'too close to VVVVVV?' },
  ]);
  s.clock.advance(20000);
  assert.equal(s.injected[3].split('\n')[1], '- Art direction: marked up an image (3 strokes); new comment "too close to VVVVVV?"');
});

// ---- the PM's routes ----

test('add_block: the block goes at the end of the section, before the next heading of the same or higher level', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('a'), H('Sub', 3), P('c'), H('Mechanics')]);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { by: 'pm', section: 'ideas', kind: 'paragraph', text: 'new' });
  assert.equal(out.ref, 'b6');
  assert.deepEqual(out.doc.blocks.map((b) => b.id), ['b1', 'b2', 'b3', 'b4', 'b6', 'b5']);
  assert.equal(blockOf(out.doc, 'b6').by, 'pm');
  assert.equal(blockOf(out.doc, 'b6').node.attrs.by, 'pm');
  assert.equal(out.doc.rev, doc.rev + 1);
});

test('add_block: a section that is not there is a 404 listing the sections; create_section makes it at the end', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('a'), H('Mechanics')]);
  const err = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Risks', kind: 'bullet', text: 'Fall' }));
  assert.equal(err.status, 404);
  assert.equal(err.message, 'no section "Risks". Sections: Ideas, Mechanics');
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Risks', kind: 'bullet', text: 'Fall', create_section: true });
  const blocks = out.doc.blocks.slice(-2);
  assert.equal(blocks[0].node.type, 'heading');
  assert.equal(core.plainText(blocks[0].node), 'Risks');
  assert.equal(blocks[0].node.attrs.level, 2);
  assert.equal(out.ref, `${blocks[1].id}.1`);
  assert.equal(core.plainText(blocks[1].node), 'Fall');
});

test('add_block: a bullet after a bullet list joins it; a numbered block after it starts a new list', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Tasks'), { type: 'bulletList', content: [{ type: 'listItem', content: [P('one')] }] }]);
  const joined = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Tasks', kind: 'bullet', text: 'two' });
  assert.equal(joined.ref, 'b2.2');
  assert.equal(blockOf(joined.doc, 'b2').node.content.length, 2);
  assert.equal(joined.doc.blocks.length, 2, 'no new block');
  const numbered = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Tasks', kind: 'numbered', text: 'three' });
  assert.equal(numbered.doc.blocks.length, 3);
  assert.equal(numbered.doc.blocks[2].node.type, 'orderedList');
  assert.equal(numbered.ref, 'b3.1');
});

test('add_block: after a ref puts the block right after that block; a missing ref is a 404', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Ideas'), P('a'), P('b')]);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { kind: 'quote', text: 'after a', after: 'b2' });
  assert.deepEqual(out.doc.blocks.map((b) => b.id), ['b1', 'b2', 'b4', 'b3']);
  assert.equal(out.ref, 'b4');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { kind: 'quote', text: 'x', after: 'b77' }))).status, 404);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Ideas', kind: 'table', text: 'x' }))).status, 400);
});

test('update_block: text replaces the plain text and drops the marks; an item ref and a one-item list work', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const marked = { type: 'paragraph', content: [{ type: 'text', text: 'old', marks: [{ type: 'bold' }] }] };
  const doc = await docWith(s, [marked, { type: 'bulletList', content: [{ type: 'listItem', content: [P('x')] }, { type: 'listItem', content: [P('y')] }] }, TASKS(['only'])]);
  let out = await call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b1', text: 'plain' });
  assert.equal(out.ref, 'b1');
  let now = await getDoc(s, doc.id);
  assert.deepEqual(blockOf(now, 'b1').node.content, [{ type: 'text', text: 'plain' }]);
  out = await call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b2.2', text: 'changed' });
  assert.equal(out.ref, 'b2.2');
  now = await getDoc(s, doc.id);
  assert.equal(textOfBlock(now, 'b2'), 'x / changed');
  await call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b3', text: 'renamed' });
  assert.equal(textOfBlock(await getDoc(s, doc.id), 'b3'), 'renamed');
  assert.equal(blockOf(await getDoc(s, doc.id), 'b3').by, 'pm');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b2', text: 'x' }))).status, 400, 'two items: say which');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b1', done: true }))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b1' }))).status, 400, 'nothing to change');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/update_block`, { ref: 'b9', text: 'x' }))).status, 404);
});

test('tick: an item ref ticks that item; a one-item list takes its plain ref; other things are refused', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [TASKS(['first', 'second']), TASKS(['solo']), P('text')]);
  let out = await call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b1.2' });
  assert.deepEqual(out, { ref: 'b1.2', done: true });
  let now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks[0].node.content.map((it) => it.attrs.checked), [false, true]);
  assert.equal(blockOf(now, 'b1').by, 'pm');
  out = await call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b1.2', done: false });
  assert.deepEqual(out, { ref: 'b1.2', done: false });
  out = await call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b2' });
  assert.deepEqual(out, { ref: 'b2.1', done: true });
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b1' }))).status, 400, 'two items: say which');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b3' }))).status, 400);
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/tick`, { ref: 'b1.9' }))).status, 404);
});

test('add_image: a PNG from disk goes at the end of the section with a caption under it', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Art direction'), P('x')]);
  const file = path.join(s.home, 'shot.png');
  fs.writeFileSync(file, pngBytes(640, 360));
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, section: 'art', caption: 'The hall' });
  assert.match(out.asset, /^asset-[0-9a-f]{12}$/);
  assert.equal(out.ref, 'b3');
  const now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1', 'b2', 'b3', 'b4']);
  assert.deepEqual(now.blocks[2].node.attrs, { asset: out.asset, w: 640, h: 360, alt: 'The hall', strokes: [], bid: 'b3', by: 'pm' });
  assert.equal(textOfBlock(now, 'b4'), 'The hall');
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${out.asset}.png`)));
});

// ---- flattened copies: a marked-up picture's strokes drawn on a PNG beside it ----

// Whether a renderer is on the PATH: the flatten tests need one (they are skipped without it).
const HAS_RENDERER = process.platform === 'win32' ? !!require('../server/programs').findProgram('rsvg-convert') : spawnSync('sh', ['-c', 'command -v rsvg-convert >/dev/null || command -v convert >/dev/null']).status === 0;

/** The flattened copies in a doc's assets folder, by file name (sorted). */
const markedFiles = (s, docId) => fs.readdirSync(path.join(s.home, 'docs', docId, 'assets')).filter((n) => /\.marked-[0-9a-f]{8}\.png$/.test(n)).sort();

/** Waits until the check gives true, looking every 50 ms for up to ms. Returns what the check gave last. */
async function waitFor(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

test('flattened: a save with strokes writes a PNG of the same size beside the asset; the original bytes do not change', { skip: !HAS_RENDERER && 'no rsvg-convert or convert on the PATH' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const bytes = realPngBytes(160, 120);
  const asset = await upload(s, doc.id, bytes);
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 160, h: 120, alt: '', strokes: STROKES() } })]);
  assert.ok(await waitFor(() => markedFiles(s, doc.id).length === 1), 'the flattened copy appears');
  const [name] = markedFiles(s, doc.id);
  assert.match(name, new RegExp(`^${asset}\\.marked-[0-9a-f]{8}\\.png$`), 'named beside the asset');
  const dir = path.join(s.home, 'docs', doc.id, 'assets');
  const copy = fs.readFileSync(path.join(dir, name));
  assert.equal(core.imageType(copy), 'image/png');
  assert.deepEqual(core.imageSize(copy), { w: 160, h: 120 }, 'the same pixel size as the picture');
  assert.ok(!copy.equals(bytes), 'the strokes are drawn on, so the copy differs');
  assert.deepEqual(fs.readFileSync(path.join(dir, `${asset}.png`)), bytes, 'the original asset is untouched');
});

test('flattened: new strokes give a new file name and the old copy is removed; clearing the strokes removes every copy', { skip: !HAS_RENDERER && 'no rsvg-convert or convert on the PATH' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, realPngBytes(160, 120));
  const strokes = STROKES();
  const picture = (list) => [{ op: 'put', id: 'b2', node: { type: 'docImage', attrs: { asset, w: 160, h: 120, alt: '', strokes: list } } }];
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 160, h: 120, alt: '', strokes } })]);
  assert.ok(await waitFor(() => markedFiles(s, doc.id).length === 1));
  const first = markedFiles(s, doc.id)[0];
  await ownerOps(s, doc.id, picture(strokes.slice(0, 2)));
  assert.ok(await waitFor(() => markedFiles(s, doc.id).length === 1 && markedFiles(s, doc.id)[0] !== first), 'a new name, and the old copy is gone');
  const second = markedFiles(s, doc.id)[0];
  assert.notEqual(second, first);
  await ownerOps(s, doc.id, picture([]));
  assert.ok(await waitFor(() => markedFiles(s, doc.id).length === 0), 'no strokes, no copies');
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${asset}.png`)), 'the picture itself stays');
});

test('flattened: doc_read names the copy and the file is there at once, even before the save wait has run', { skip: !HAS_RENDERER && 'no rsvg-convert or convert on the PATH' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, realPngBytes(160, 120));
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 160, h: 120, alt: '', strokes: STROKES() } })]);
  assert.deepEqual(markedFiles(s, doc.id), [], 'the save has not drawn the copy yet');
  const { text } = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  const line = text.split('\n').find((l) => l.startsWith('[b2] '));
  const m = /^\[b2\] \(image 160x120, file (\S+), 3 strokes: red box, green arrow, amber pen, flattened (\S+)\)$/.exec(line);
  assert.ok(m, `the picture line: ${line}`);
  assert.equal(m[1], path.join(s.home, 'docs', doc.id, 'assets', `${asset}.png`));
  assert.equal(path.dirname(m[2]), path.dirname(m[1]), 'beside the asset');
  assert.ok(fs.existsSync(m[2]), 'the named file exists when the read is given');
  assert.deepEqual(core.imageSize(fs.readFileSync(m[2])), { w: 160, h: 120 });
});

test('flattened: a read draws a missing copy again, so a copy deleted by hand (or lost in a restart) comes back', { skip: !HAS_RENDERER && 'no rsvg-convert or convert on the PATH' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, realPngBytes(64, 48));
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 64, h: 48, alt: '', strokes: STROKES() } })]);
  assert.ok(await waitFor(() => markedFiles(s, doc.id).length === 1));
  const [name] = markedFiles(s, doc.id);
  fs.rmSync(path.join(s.home, 'docs', doc.id, 'assets', name));
  const { text } = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.ok(text.includes(`flattened ${path.join(s.home, 'docs', doc.id, 'assets', name)})`), 'the same name is in the read');
  assert.deepEqual(markedFiles(s, doc.id), [name]);
});

test('flattened: a moving picture (an animated GIF) gets no copy, and its read has no flattened path', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, gifBytes({ w: 8, h: 6, frames: 2 }), 'image/gif');
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 8, h: 6, alt: '', strokes: STROKES(), animated: true } })]);
  const { text } = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.ok(!text.includes('flattened'), text);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.deepEqual(markedFiles(s, doc.id), []);
});

test('flattened: with no SVG tool the save still works, the read has no flattened path, and the reason is logged once', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const asset = await upload(s, doc.id, realPngBytes(40, 30));
  const oldPath = process.env.PATH;
  process.env.PATH = path.join(s.home, 'no-tools-here');
  t.after(() => { process.env.PATH = oldPath; });
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset, w: 40, h: 30, alt: '', strokes: STROKES() } })]);
  const first = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  const second = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.ok(!first.text.includes('flattened'));
  assert.ok(!second.text.includes('flattened'));
  assert.equal(s.logs.filter((m) => /no SVG tool/.test(m)).length, 1, 'said once, not on every read');
  assert.deepEqual(markedFiles(s, doc.id), []);
  assert.equal((await getDoc(s, doc.id)).blocks[1].node.attrs.strokes.length, 3, 'the strokes are kept');
});

test('add_image after: the picture lands right after the ref, its caption under it; section or after is required; after wins; a video works too', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Art direction'), P('one'), P('two'), P('three')]);
  const file = path.join(s.home, 'shot.png');
  fs.writeFileSync(file, pngBytes(640, 360));
  const out = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, after: 'b2', caption: 'The hall' });
  assert.equal(out.kind, 'image');
  assert.equal(out.ref, 'b5');
  let now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1', 'b2', 'b5', 'b6', 'b3', 'b4'], 'right after b2, caption after the picture');
  assert.equal(textOfBlock(now, 'b6'), 'The hall');
  // The section and after together: after wins.
  const both = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, section: 'Art direction', after: 'b4' });
  now = await getDoc(s, doc.id);
  assert.equal(now.blocks.at(-1).id, both.ref, 'after b4 (the end), not the section end');
  // A list item ref is a block ref (the picture goes after the list).
  const list = await docWith(s, [TASKS(['a', 'b']), P('tail')]);
  const under = await call(s, 'POST', `/api/docs/${list.id}/pm/add_image`, { path: file, after: 'b1.2' });
  assert.deepEqual((await getDoc(s, list.id)).blocks.map((b) => b.id), ['b1', under.ref, 'b2']);
  // A video after a block.
  const clip = path.join(s.home, 'clip.webm');
  fs.writeFileSync(clip, webmBytes());
  const vid = await call(s, 'POST', `/api/docs/${list.id}/pm/add_image`, { path: clip, after: 'b2', caption: 'Turn' });
  assert.equal(vid.kind, 'video');
  assert.deepEqual((await getDoc(s, list.id)).blocks.map((b) => b.id), ['b1', under.ref, 'b2', vid.ref]);
  // Neither is a 400, an unknown block a 404, and nothing is added by those.
  const before = (await getDoc(s, doc.id)).blocks.length;
  const neither = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, caption: 'x' }));
  assert.equal(neither.status, 400);
  assert.equal(neither.message, 'section or after is required: the heading text, or a block ref such as b7');
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, after: 'b99' }))).status, 404);
  assert.equal((await getDoc(s, doc.id)).blocks.length, before);
});

// ---- folder blocks: a block that links to a folder the doc has linked ----

/** A folder block node for a folder id. */
const FOLDER = (folderId) => ({ type: 'folderLink', attrs: { folderId } });
/** A doc whose blocks are these nodes (b1, b2, ...), with the folders given linked to it first. */
async function docWithFolders(s, folders, nodes) {
  const doc = await newDoc(s, 'Notes');
  for (const [fid, label] of folders) s.linkFolder(doc.id, fid, label);
  await ownerOps(s, doc.id, [{ op: 'del', id: 'b1' }, ...nodes.map((n, i) => ({ op: 'put', id: `b${i + 1}`, node: n }))]);
  return getDoc(s, doc.id);
}

test('folder block: a folder the doc has linked can be inserted; one it has not is a 400 and nothing is saved', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWithFolders(s, [['f-1a2b3c4d', 'Sketches']], [P('a')]);
  const out = await ownerOps(s, doc.id, [put(FOLDER('f-1a2b3c4d'), 'b1')]);
  assert.deepEqual(out.applied, [{ op: 'put', id: 'b2', node: { type: 'folderLink', attrs: { folderId: 'f-1a2b3c4d', bid: 'b2', by: 'owner' } }, after: 'b1' }]);
  const now = await getDoc(s, doc.id);
  assert.equal(now.blocks[1].node.type, 'folderLink');
  const rev = now.rev;
  const err = await errorOf(ownerOps(s, doc.id, [put(FOLDER('f-99999999'))]));
  assert.equal(err.status, 400);
  assert.equal(err.message, 'that folder is not linked to this doc: link it first');
  assert.equal((await getDoc(s, doc.id)).rev, rev, 'the doc is not changed');
  const other = await newDoc(s, 'Other');
  assert.equal((await errorOf(ownerOps(s, other.id, [put(FOLDER('f-1a2b3c4d'))]))).status, 400, 'a folder of another doc is refused');
});

test('folder block: a folder id that is not f- and eight hex digits, content, or a nested block is a 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWithFolders(s, [['f-1a2b3c4d', 'Sketches']], [P('a')]);
  const refuse = async (node) => (await errorOf(ownerOps(s, doc.id, [put(node)]))).status;
  assert.equal(await refuse({ type: 'folderLink', attrs: { folderId: 'Sketches' } }), 400);
  assert.equal(await refuse({ type: 'folderLink', attrs: {} }), 400);
  assert.equal(await refuse({ type: 'folderLink' }), 400);
  assert.equal(await refuse({ type: 'folderLink', attrs: { folderId: 'f-1a2b3c4d' }, content: [{ type: 'text', text: 'x' }] }), 400);
  assert.equal(await refuse({ type: 'bulletList', content: [{ type: 'listItem', content: [FOLDER('f-1a2b3c4d')] }] }), 400, 'a folder inside a list is refused');
  assert.equal((await getDoc(s, doc.id)).blocks.length, 1);
});

test('folder block: doc_read shows the folder by its name and id, and says so when it is no longer linked', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWithFolders(s, [['f-1a2b3c4d', 'Sketches']], [P('intro'), FOLDER('f-1a2b3c4d')]);
  const read = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.match(read.text, /^\[b2\] folder: Sketches \(f-1a2b3c4d\)$/m);
  // The folder is unlinked: the block stays, and reads as no longer linked.
  s.unlinkFolder(doc.id, 'f-1a2b3c4d');
  const gone = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  assert.match(gone.text, /^\[b2\] folder: no longer linked \(f-1a2b3c4d\)$/m);
});

test('folder block: the digest says "added folder block"; a move of a block whose folder was unlinked is allowed', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWithFolders(s, [['f-1a2b3c4d', 'Sketches']], [P('a'), P('b')]);
  s.clock.advance(30000);
  s.injected.length = 0;
  await ownerOps(s, doc.id, [put(FOLDER('f-1a2b3c4d'), 'b2')]);
  s.clock.advance(30000);
  assert.equal(s.injected.length, 1);
  assert.match(s.injected[0], /^- added folder block$/m);
  // The folder is unlinked: moving its block (still the same folder) is not refused; a different folder is.
  s.unlinkFolder(doc.id, 'f-1a2b3c4d');
  await ownerOps(s, doc.id, [{ op: 'put', id: 'b3', node: FOLDER('f-1a2b3c4d'), after: null }]);
  assert.equal((await getDoc(s, doc.id)).blocks[0].id, 'b3');
  assert.equal((await errorOf(ownerOps(s, doc.id, [{ op: 'put', id: 'b3', node: FOLDER('f-2b3c4d5e'), after: null }]))).status, 400);
});

test('folder block: the HTML export shows the folder name as a link-like line, never a picture; no folder reads as no longer linked', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWithFolders(s, [['f-1a2b3c4d', 'Sketches']], [FOLDER('f-1a2b3c4d'), FOLDER('f-2b3c4d5e')].slice(0, 1));
  await ownerOps(s, doc.id, [put(FOLDER('f-1a2b3c4d'))]);
  s.unlinkFolder(doc.id, 'f-1a2b3c4d');
  await call(s, 'POST', `/api/docs/${doc.id}/export`, { name: 'Brainstorm' });
  const html = fs.readFileSync(path.join(s.home, 'docs', doc.id, 'export', 'index.html'), 'utf8');
  assert.match(html, /<p class="doc-folder doc-folder-gone">Folder no longer linked<\/p>/);
  assert.equal(/<img/.test(html), false, 'no picture');
  s.linkFolder(doc.id, 'f-1a2b3c4d', 'Sketches');
  await call(s, 'POST', `/api/docs/${doc.id}/export`, { name: 'Brainstorm' });
  const again = fs.readFileSync(path.join(s.home, 'docs', doc.id, 'export', 'index.html'), 'utf8');
  assert.match(again, /<p class="doc-folder">Folder: Sketches<\/p>/);
});

test('remove_block: a text block and a picture block are removed by their ref; the rest keep their ids and order', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Art direction'), P('keep me'), P('drop me')]);
  const file = path.join(s.home, 'shot.png');
  fs.writeFileSync(file, pngBytes(640, 360));
  const pic = await call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: file, section: 'Art direction' });
  const before = await getDoc(s, doc.id);
  assert.deepEqual(before.blocks.map((b) => b.id), ['b1', 'b2', 'b3', pic.ref]);
  const text = await call(s, 'POST', `/api/docs/${doc.id}/pm/remove_block`, { ref: 'b3' });
  assert.equal(text.ref, 'b3');
  assert.equal(text.doc.title, 'Notes');
  let now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1', 'b2', pic.ref]);
  assert.equal(now.blocks[2].node.type, 'docImage');
  assert.equal(now.blocks[2].by, 'pm');
  const img = await call(s, 'POST', `/api/docs/${doc.id}/pm/remove_block`, { ref: pic.ref });
  assert.equal(img.ref, pic.ref);
  now = await getDoc(s, doc.id);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1', 'b2']);
  assert.equal(now.by, 'pm');
  // The picture file stays in the doc's folder: nothing is pruned.
  assert.ok(fs.existsSync(path.join(s.home, 'docs', doc.id, 'assets', `${pic.asset}.png`)));
});

test('remove_block: a list item ref is a 400, an unknown block a 404, and the doc is not changed by either', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [TASKS(['one', 'two'])]);
  const remove = (ref) => call(s, 'POST', `/api/docs/${doc.id}/pm/remove_block`, { ref });
  const item = await errorOf(remove('b1.2'));
  assert.equal(item.status, 400);
  assert.equal(item.message, 'remove a whole block: use b1, not b1.2');
  const unknown = await errorOf(remove('b9'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.message, 'no block b9');
  assert.equal((await errorOf(remove('!!'))).status, 400);
  const now = await getDoc(s, doc.id);
  assert.equal(now.rev, doc.rev);
  assert.deepEqual(now.blocks.map((b) => b.id), ['b1']);
});

test('add_image: a relative path, a missing file, a text file, or an unknown section are refused', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [H('Art direction')]);
  const add = (body) => call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { section: 'Art direction', ...body });
  assert.equal((await errorOf(add({ path: 'shot.png' }))).status, 400);
  assert.equal((await errorOf(add({ path: path.join(s.home, 'missing.png') }))).status, 404);
  const text = path.join(s.home, 'notes.txt');
  fs.writeFileSync(text, 'just words');
  assert.equal((await errorOf(add({ path: text }))).status, 400);
  const pic = path.join(s.home, 'ok.png');
  fs.writeFileSync(pic, pngBytes());
  assert.equal((await errorOf(call(s, 'POST', `/api/docs/${doc.id}/pm/add_image`, { path: pic, section: 'Nope' }))).status, 404);
  assert.equal((await errorOf(add({ path: pic, caption: 'x'.repeat(10001) }))).status, 400);
});

test('read: the doc as the PM reads it, with refs, marks, comments, (PM) and the picture file', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Game ideas');
  const asset = await upload(s, doc.id, pngBytes(4, 3));
  const anchored = {
    type: 'paragraph',
    content: [
      { type: 'text', text: 'Low-poly ' },
      { type: 'text', text: 'gravity-flip platformer', marks: [{ type: 'highlight', attrs: { color: '#ffe27a' } }, { type: 'comment', attrs: { cid: 'c1' } }] },
      { type: 'text', text: ' flip the world.' },
    ],
  };
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    { op: 'put', id: 'b1', node: H('Ideas') },
    { op: 'put', id: 'b2', node: anchored },
    { op: 'put', id: 'b3', node: TASKS(['todo', 'done'], [1]) },
    { op: 'put', id: 'b4', node: P('') },
    { op: 'put', id: 'b5', node: { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: '', strokes: STROKES() } } },
    { op: 'comment', id: 'c1', text: 'too close to VVVVVV?' },
  ]);
  await call(s, 'POST', `/api/docs/${doc.id}/pm/add_block`, { section: 'Ideas', kind: 'paragraph', text: 'from the PM' });
  const { text } = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  const lines = text.split('\n');
  assert.equal(lines[0], `# Game ideas   [${doc.id}, rev 3]`);
  assert.equal(lines[1], '## Ideas   [b1]');
  assert.equal(lines[2], '[b2] Low-poly ==gravity-flip platformer=={c1} flip the world.');
  assert.equal(lines[3], '[b3.1] [ ] todo');
  assert.equal(lines[4], '[b3.2] [x] done');
  assert.equal(lines[5], '[b4] (empty)');
  // The picture has markup, so its flattened copy is named too (when a tool drew it; this test's PNG is a stub it can draw).
  assert.match(lines[6], /^\[b5\] \(image 4x3, file .*[\\/]assets[\\/]asset-[0-9a-f]{12}\.png, 3 strokes: red box, green arrow, amber pen(, flattened .*\.marked-[0-9a-f]{8}\.png)?\)$/);
  assert.equal(lines[7], '[b6] from the PM (PM)');
  assert.equal(lines[8], 'Comments:');
  assert.equal(lines[9], '[c1] Sam, open, on "gravity-flip platformer" in [b2]: too close to VVVVVV?');
  assert.equal(lines.length, 10);
});

test('read: comments show their refs, the words and block they are on, and their replies with refs; an orphan says so', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('Gravity flip is the hook')]);
  await ownerOps(s, doc.id, [
    { op: 'put', id: 'b1', node: { type: 'paragraph', content: [{ type: 'text', text: 'Gravity flip', marks: [{ type: 'comment', attrs: { cid: 'c3' } }] }, { type: 'text', text: ' is the hook' }] } },
    { op: 'comment', id: 'c3', text: 'too close to VVVVVV?' },
    { op: 'comment', id: 'c4', text: 'where did the words go?' },
  ]);
  await ownerOps(s, doc.id, [{ op: 'reply', id: 'c3', text: 'Nope, it is fine' }]);
  await pmOps(s, doc.id, [{ op: 'reply', id: 'c3', text: 'Agreed' }]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'c3', resolved: true }]);
  const { text } = await call(s, 'GET', `/api/docs/${doc.id}/pm/read`);
  const lines = text.split('\n');
  assert.equal(lines.length, 7);
  assert.equal(lines[2], 'Comments:');
  assert.equal(lines[3], '[c3] Sam, resolved, on "Gravity flip" in [b1]: too close to VVVVVV?');
  assert.equal(lines[4], '  [c3.r1] Sam: Nope, it is fine');
  assert.equal(lines[5], '  [c3.r2] PM: Agreed');
  assert.equal(lines[6], '[c4] Sam, open, not on any words: where did the words go?');
});

test('pm/comment: a comment on quoted words, on the first word with no quote, replies, and the refusals', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Plans');
  await ownerOps(s, doc.id, [
    { op: 'put', id: 'b1', node: { type: 'paragraph', content: [{ type: 'text', text: 'Low-poly ' }, { type: 'text', text: 'gravity', marks: [{ type: 'bold' }] }, { type: 'text', text: ' flip platformer' }] } },
    { op: 'put', id: 'b2', node: P('Second line') },
    { op: 'put', id: 'b3', node: TASKS(['first item', 'second item']) },
  ]);
  const ownerBy = (await getDoc(s, doc.id)).blocks[0].by;
  const pmPost = (body) => call(s, 'POST', `/api/docs/${doc.id}/pm/comment`, body);

  // The words may run across two text pieces: the bold stays, and the comment is added to the same words.
  const first = await pmPost({ text: 'too close to VVVVVV?', ref: 'b1', quote: 'gravity flip' });
  assert.equal(first.on, 'gravity flip');
  assert.match(first.ref, /^cm-[0-9a-f]{8}$/);
  let now = await getDoc(s, doc.id);
  assert.equal(now.comments[first.ref].by, 'pm');
  assert.deepEqual(now.comments[first.ref].replies, []);
  assert.equal(now.blocks[0].by, ownerBy, "a comment is not an edit: Sam's block keeps Sam as its author");
  assert.deepEqual(now.blocks[0].node.content.map((n) => n.text), ['Low-poly ', 'gravity', ' flip', ' platformer']);
  assert.deepEqual(now.blocks[0].node.content.map((n) => (n.marks || []).map((m) => m.type).join('+')), ['', 'bold+comment', 'comment', '']);

  // No quote: the first word of the block. A list item takes its own ref, and only its own words are marked.
  const second = await pmPost({ text: 'first word only', ref: 'b2' });
  assert.equal(second.on, 'Second');
  const item = await pmPost({ text: 'on the second item', ref: 'b3.2', quote: 'second' });
  assert.equal(item.on, 'second');
  const orphan = await pmPost({ text: 'on no words' });
  assert.equal(orphan.on, null);
  now = await getDoc(s, doc.id);
  assert.equal(now.blocks[2].node.content[0].content[0].content[0].text, 'first item', 'the other item is left as it was');
  assert.equal(now.blocks[2].node.content[1].content[0].content[0].marks[0].type, 'comment');
  assert.equal(now.comments[orphan.ref].text, 'on no words');
  const empty = await pmPost({ text: 'first word again', ref: 'b1', quote: '' });
  assert.equal(empty.on, 'Low-poly');

  // Replies: .r1, .r2 by the count so far; a reply ref is taken as its comment.
  const reply = await pmPost({ text: 'Agreed', reply_to: first.ref });
  assert.equal(reply.ref, `${first.ref}.r1`);
  const reply2 = await pmPost({ text: 'Also', reply_to: `${first.ref}.r1` });
  assert.equal(reply2.ref, `${first.ref}.r2`);
  now = await getDoc(s, doc.id);
  assert.deepEqual(now.comments[first.ref].replies.map((r) => [r.by, r.text]), [['pm', 'Agreed'], ['pm', 'Also']]);

  // Refused calls change nothing: the rev stays where it was.
  const rev = now.rev;
  const refusals = [
    [{ text: 'x', ref: 'b1', quote: 'not in here' }, 400, 'the words "not in here" are not in b1'],
    [{ text: 'x', ref: 'b9', quote: 'gravity' }, 404, 'no block b9'],
    [{ text: 'x', quote: 'gravity' }, 400, 'quote needs ref'],
    [{ text: '   ', ref: 'b1' }, 400, 'a comment needs text'],
    [{ text: 'x', reply_to: 'c9' }, 404, 'no comment c9'],
    [{ text: 'x', reply_to: first.ref, ref: 'b1' }, 400, 'reply_to is for a reply'],
    [{ text: '   ', reply_to: first.ref }, 400, 'a reply needs text'],
    [{ text: 'x', ref: 'b3', quote: 'nothing' }, 400, 'are not in b3'],
    [{ text: 'x', ref: 'b5' }, 404, 'no block b5'],
  ];
  for (const [body, status, msg] of refusals) {
    const err = await errorOf(pmPost(body));
    assert.equal(err.status, status, JSON.stringify(body));
    assert.ok(err.message.includes(msg), `${JSON.stringify(body)}: ${err.message}`);
  }
  assert.equal((await getDoc(s, doc.id)).rev, rev, 'nothing was saved');
});

test('read: a new doc reads as its title and one empty block', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Empty');
  assert.equal((await call(s, 'GET', `/api/docs/${doc.id}/pm/read`)).text, `# Empty   [${doc.id}, rev 1]\n[b1] (empty)`);
});

test('the PM routes use a doc named by its title, and refuse a bad ref with 400', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await newDoc(s, 'Plans');
  const out = await call(s, 'POST', '/api/docs/plans/pm/add_block', { section: 'x', kind: 'paragraph', text: 'y' }).catch((e) => e);
  assert.equal(out.status, 404, 'no section x yet, and it does not create one');
  assert.equal((await errorOf(call(s, 'POST', '/api/docs/_/pm/tick', { ref: '!!' }))).status, 400);
});

// ---- export ----

test('export: the replies sit under their comment in the list at the bottom of the page', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const doc = await docWith(s, [P('Gravity flip')]);
  await ownerOps(s, doc.id, [{ op: 'comment', id: 'c1', text: 'ok?' }]);
  await ownerOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'yes <b>' }]);
  await pmOps(s, doc.id, [{ op: 'reply', id: 'c1', text: 'keep it' }]);
  const html = core.toHtml(await getDoc(s, doc.id), () => null);
  assert.ok(html.includes('<strong>c1</strong> (Sam, open): ok?<ul><li>Sam: yes &lt;b&gt;</li><li>PM: keep it</li></ul></li>'), html);
});

test('export: a page with the picture inlined, the strokes as SVG, highlights as <mark>, comments, and no script', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s, 'Export <me>');
  const asset = await upload(s, doc.id, pngBytes(4, 3));
  await ownerOps(s, doc.id, [
    { op: 'del', id: 'b1' },
    { op: 'put', id: 'b1', node: H('Art') },
    { op: 'put', id: 'b2', node: { type: 'paragraph', content: [{ type: 'text', text: 'hi <script>', marks: [{ type: 'highlight', attrs: { color: '#ffe27a' } }, { type: 'comment', attrs: { cid: 'c1' } }] }] } },
    { op: 'put', id: 'b3', node: { type: 'docImage', attrs: { asset, w: 4, h: 3, alt: 'pic', strokes: STROKES() } } },
    { op: 'comment', id: 'c1', text: 'ok?' },
  ]);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
  assert.equal(out.published, true);
  const name = `doc-export-me-${doc.id.slice(4, 10)}`;
  assert.equal(out.url, `https://wrappit.test/p/${name}`, 'published under the doc\'s own name');
  assert.equal(out.file, path.join(s.home, 'docs', doc.id, 'export', 'index.html'));
  const html = fs.readFileSync(out.file, 'utf8');
  assert.ok(html.includes('data:image/png;base64,'));
  assert.ok(html.includes('<svg') && html.includes('<polyline') && html.includes('<rect') && html.includes('<polygon'));
  assert.ok(html.includes('<mark data-color="#ffe27a">'));
  assert.ok(html.includes('<title>Export &lt;me&gt;</title>'));
  assert.ok(html.includes('hi &lt;script&gt;'));
  assert.ok(!/<script/i.test(html), 'no script');
  assert.ok(html.includes('<section class="comments">') && html.includes('ok?'));
  const pages = JSON.parse(fs.readFileSync(path.join(s.home, 'docs', doc.id, '.wrappit', 'test-pages.json'), 'utf8'));
  assert.equal(pages.at(-1).folder, path.join(s.home, 'docs', doc.id, 'export'));
  assert.equal(pages.at(-1).name, name, 'the stub got -name');
});

test('export: two docs with one title publish under different names, so neither overwrites the other', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const a = await newDoc(s, 'Plans');
  const b = await newDoc(s, 'Plans');
  const outA = await call(s, 'POST', `/api/docs/${a.id}/export`, {});
  const outB = await call(s, 'POST', `/api/docs/${b.id}/export`, {});
  const nameA = `doc-plans-${a.id.slice(4, 10)}`;
  const nameB = `doc-plans-${b.id.slice(4, 10)}`;
  assert.notEqual(nameA, nameB);
  assert.equal(outA.url, `https://wrappit.test/p/${nameA}`);
  assert.equal(outB.url, `https://wrappit.test/p/${nameB}`);
  const pagesOf = (doc) => JSON.parse(fs.readFileSync(path.join(s.home, 'docs', doc.id, '.wrappit', 'test-pages.json'), 'utf8'));
  assert.deepEqual(pagesOf(a).map((p) => p.name), [nameA]);
  assert.deepEqual(pagesOf(b).map((p) => p.name), [nameB]);
  assert.equal(pagesOf(b).at(-1).folder, path.join(s.home, 'docs', b.id, 'export'), 'each doc publishes its own folder');
});

test('export: a title with no letters or digits publishes under the doc id instead', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s, '!!! ???');
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
  assert.equal(out.url, `https://wrappit.test/p/doc-${doc.id}-${doc.id.slice(4, 10)}`);
});

test('export name: the title in lower case with dashes, cut to 40 characters, then the start of the doc id', () => {
  const id = 'doc-0123456789ab';
  const named = (title) => core.exportPageName({ id, title });
  assert.equal(named('Plans'), 'doc-plans-012345');
  assert.equal(named('  Hello,  World!! 3D — Café  '), 'doc-hello-world-3d-caf-012345');
  assert.equal(named('Week 1: the (big) plan'), 'doc-week-1-the-big-plan-012345');
  assert.equal(named('a'.repeat(50)), `doc-${'a'.repeat(40)}-012345`, 'cut to 40');
  // Forty characters of "word-" end in a dash, which is trimmed after the cut.
  assert.equal(named('word '.repeat(12)), 'doc-word-word-word-word-word-word-word-word-012345');
  assert.equal(named('!!! ???'), `doc-${id}-012345`, 'empty slug falls back to the doc id');
  assert.equal(named(''), `doc-${id}-012345`);
});

test('export: when wrappit is missing the page is still written, and published is false', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: path.join(os.tmpdir(), 'no-such-wrappit-bin') } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, { name: 'x' });
  assert.equal(out.published, false);
  assert.ok(out.message.length > 0);
  assert.equal(out.url, undefined);
  assert.ok(fs.existsSync(out.file));
});

test('export: a test run with no stub set refuses to run wrappit, even one on the PATH; the page is still written', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: undefined } });
  t.after(() => s.cleanup());
  // A fake wrappit first on the PATH that leaves a marker file if it ever runs.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-path-'));
  const marker = path.join(bin, 'ran.txt');
  fs.writeFileSync(path.join(bin, 'wrappit'), `#!/bin/sh\necho ran > '${marker}'\necho https://wrappit.test/p/fake\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const doc = await newDoc(s, 'Refused');
  const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, { name: 'Refused' });
  assert.equal(out.published, false);
  assert.match(out.message, /refusing/);
  assert.equal(out.url, undefined);
  assert.ok(fs.existsSync(out.file), 'the page is kept');
  assert.equal(fs.existsSync(marker), false, 'the wrappit on the PATH never ran');
});

test('export: a test run refuses wrappit by bare name or by a real path, and runs a stub named wrappit in a temp folder', async (t) => {
  // The bare name is a PATH lookup, so it is the real CLI.
  const bare = setup({ env: { ANVIL_WRAPPIT_BIN: 'wrappit' } });
  t.after(() => bare.cleanup());
  const bareDoc = await newDoc(bare, 'Bare name');
  const refusedBare = await call(bare, 'POST', `/api/docs/${bareDoc.id}/export`, {});
  assert.equal(refusedBare.published, false);
  assert.match(refusedBare.message, /refusing/);
  // A wrappit at a real path outside the temp folder and test/fake is refused too.
  const real = setup({ env: { ANVIL_WRAPPIT_BIN: '/usr/local/bin/wrappit' } });
  t.after(() => real.cleanup());
  const realDoc = await newDoc(real, 'Real path');
  const refusedPath = await call(real, 'POST', `/api/docs/${realDoc.id}/export`, {});
  assert.equal(refusedPath.published, false);
  assert.match(refusedPath.message, /refusing/);
  // A stub named wrappit under the temp folder runs.
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-stub-'));
  require('./fake/program').link(stubDir, 'wrappit', STUB);
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const ok = setup({ env: { ANVIL_WRAPPIT_BIN: path.join(stubDir, 'wrappit') } });
  t.after(() => ok.cleanup());
  const okDoc = await newDoc(ok, 'Stub folder');
  const out = await call(ok, 'POST', `/api/docs/${okDoc.id}/export`, {});
  assert.equal(out.published, true);
});

test('export: every default setup() export goes to the stub, so each one is recorded and published there', async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const titles = ['Plans', 'Notes', '!!! ???'];
  for (const title of titles) {
    const doc = await newDoc(s, title);
    const out = await call(s, 'POST', `/api/docs/${doc.id}/export`, {});
    assert.equal(out.published, true, `${title}: published`);
    assert.equal(out.url, `https://wrappit.test/p/${core.exportPageName(doc)}`, `${title}: the stub's link`);
    const pages = JSON.parse(fs.readFileSync(path.join(s.home, 'docs', doc.id, '.wrappit', 'test-pages.json'), 'utf8'));
    assert.equal(pages.at(-1).name, core.exportPageName(doc), `${title}: the stub got the name`);
  }
});

test('export: a page over 9 MB is a 413 and nothing is published', async (t) => {
  const s = setup({ env: { ANVIL_WRAPPIT_BIN: STUB } });
  t.after(() => s.cleanup());
  const doc = await newDoc(s);
  const a = await upload(s, doc.id, pngBytes(10, 10, 5 * 1024 * 1024));
  const b = await upload(s, doc.id, pngBytes(10, 10, 5 * 1024 * 1024));
  await ownerOps(s, doc.id, [put({ type: 'docImage', attrs: { asset: a, w: 10, h: 10, alt: '', strokes: [] } }), put({ type: 'docImage', attrs: { asset: b, w: 10, h: 10, alt: '', strokes: [] } })]);
  const err = await errorOf(call(s, 'POST', `/api/docs/${doc.id}/export`, {}));
  assert.equal(err.status, 413);
  assert.match(err.message, /nothing was published/);
  assert.equal(fs.existsSync(path.join(s.home, 'docs', doc.id, 'export', 'index.html')), false);
});

test('pure: the HTML page escapes the title and draws each stroke kind; the PM text names colours and a plain doc', () => {
  const doc = core.newDoc('doc-000000000002', '<b>&', 'owner', '2026-10-30T09:00:00.000Z');
  const pic = core.toHtml({ ...doc, rev: 1, blocks: [] }, () => null);
  assert.ok(pic.includes('<title>&lt;b&gt;&amp;</title>'));
  assert.ok(pic.includes('<!doctype html>'));
  assert.equal(core.describeStrokes([{ c: '#123456', k: 'pen' }, { c: '#D64A1F', k: 'box' }]), 'other pen, red box');
  assert.equal(core.imageSize(pngBytes(640, 480)).w, 640);
  assert.deepEqual(core.imageSize(jpegBytes(5, 2)), { w: 5, h: 2 });
  assert.equal(core.imageSize(Buffer.from('nope')), null);
  assert.equal(core.imageType(jpegBytes()), 'image/jpeg');
});

// ---- the core rules, directly ----

test('refs: b7 and b7.2 resolve; a bad ref is 400, an unknown block or item 404, an item of a non-list 400', () => {
  const blocks = [
    { id: 'b1', node: H('Ideas') },
    { id: 'b2', node: { type: 'bulletList', content: [{ type: 'listItem', content: [P('a')] }, { type: 'listItem', content: [P('b')] }] } },
  ];
  assert.deepEqual(core.parseRef('b2.2'), { id: 'b2', item: 2 });
  assert.deepEqual(core.parseRef('b2'), { id: 'b2', item: null });
  assert.equal(core.parseRef('b2.0'), null);
  assert.equal(core.resolveRef(blocks, 'b2.2').item, 2);
  assert.equal(core.resolveRef(blocks, 'b2').index, 1);
  assert.equal(core.resolveRef(blocks, 'b2.2').id, 'b2');
  assert.equal(core.resolveRef(blocks, 'b1').block.id, 'b1');
  assert.equal(core.parseRef('b7 x'), null);
  assert.equal(core.parseRef(undefined), null);
});

test('refs: the status codes for a ref', () => {
  const blocks = [{ id: 'b1', node: H('Ideas') }, { id: 'b2', node: P('a') }];
  const code = (ref) => {
    try {
      core.resolveRef(blocks, ref);
      return 200;
    } catch (e) {
      return e.status;
    }
  };
  assert.equal(code('b2.1'), 400, 'a paragraph has no items');
  assert.equal(code('b9'), 404);
  assert.equal(code('b1.1'), 400);
  assert.equal(code('!!'), 400);
});

test('applyOps is atomic and does not touch the doc it was given', () => {
  const doc = core.newDoc('doc-000000000003', 'T', 'owner', '2026-10-30T09:00:00.000Z');
  const first = core.applyOps(doc, [put(H('Ideas')), put(P('a'))], 'owner', 'now');
  const snapshot = JSON.stringify(first.doc);
  assert.throws(() => core.applyOps(first.doc, [put(P('b')), { op: 'put', node: { type: 'nope' } }], 'owner', 'later'), (e) => e.status === 400);
  assert.equal(JSON.stringify(first.doc), snapshot, 'the input is unchanged');
  assert.equal(first.doc.rev, 1);
  const second = core.applyOps(first.doc, [], 'pm', 'later');
  assert.equal(second.doc.rev, 1, 'an empty batch is not a change');
  assert.equal(second.doc.by, 'owner');
});

test('buildNode: each kind, a new line becomes a line break, a heading level 1 to 3 only', () => {
  assert.deepEqual(core.buildNode('paragraph', 'a\nb').content, [{ type: 'text', text: 'a' }, { type: 'hardBreak' }, { type: 'text', text: 'b' }]);
  assert.equal(core.buildNode('heading', 'x', { level: 3 }).attrs.level, 3);
  assert.equal(core.buildNode('bullet', 'x').type, 'bulletList');
  assert.equal(core.buildNode('numbered', 'x').type, 'orderedList');
  assert.equal(core.buildNode('task', 'x').content[0].type, 'taskItem');
  assert.equal(core.buildNode('quote', 'x').type, 'blockquote');
  assert.throws(() => core.buildNode('video', 'x'), (e) => e.status === 400);
});

// ---- the real server, one run ----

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
 * Starts the real server on a temp home, with the wrappit stub, voice and usage off, and a tmux socket of its own. Returns
 * { base, port }: the address of the server. The server is stopped and the folders removed when the test ends.
 */
async function startRealServer(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-docs-http-'));
  const runDir = `/run/anvil-test-${crypto.randomUUID().slice(0, 8)}`;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
  const sock = path.join(runDir, 'tmux.sock');
  const claudeProjects = path.join(root, 'claude-projects');
  fs.mkdirSync(claudeProjects, { recursive: true });
  const wrappitList = path.join(root, 'wrappit-projects.json');
  fs.writeFileSync(wrappitList, '[]');
  // A wrappit on the PATH and in ANVIL_WRAPPIT_BIN that is the stub, so this run never reaches the real wrappit.
  const stubBin = path.join(root, 'bin');
  fs.mkdirSync(stubBin);
  fs.symlinkSync(STUB, path.join(stubBin, 'wrappit'));
  const port = await freePort();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ANVIL_') && k !== 'TMUX')),
    PATH: `${stubBin}:${process.env.PATH}`,
    ANVIL_WRAPPIT_BIN: STUB,
    ANVIL_HOME: path.join(root, 'home'),
    ANVIL_PORT: String(port),
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: sock,
    ANVIL_CLAUDE_BIN: path.join(__dirname, 'fake-claude.js'),
    ANVIL_WRAPPIT_PROJECTS: wrappitList,
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
    ANVIL_MODELS: path.join(root, 'no-models'),
    ANVIL_CLAUDE_PROJECTS: claudeProjects,
  };
  const { start } = require('../server/index.js');
  const handle = await start({ env, log: () => {} });
  t.after(async () => {
    await handle.close();
    spawnSync('tmux', ['-S', sock, 'kill-server'], { stdio: 'ignore' });
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}`, port };
}

test('the real server: docs are in GET /api/state, and an edit goes out on the control socket as doc.update', async (t) => {
  const { base, port } = await startRealServer(t);
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

  const denied = await fetch(`${base}/api/docs`);
  assert.equal(denied.status, 401);

  const state = await (await fetch(`${base}/api/state`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(state.docs.length, 1, 'the starter doc is in the state');
  assert.equal(state.docs[0].title, 'Getting started');
  const docId = state.docs[0].id;

  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`);
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => ws.close());

  const res = await fetch(`${base}/api/docs/${docId}/ops`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ops: [{ op: 'put', id: 'c-abc123', node: P('hello from the web'), after: 'b2' }], cid: 'web-1' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.rev, 2);
  assert.equal(body.applied[0].id, 'c-abc123');

  const deadline = Date.now() + 5000;
  let update = null;
  while (!update && Date.now() < deadline) {
    update = messages.find((m) => m.type === 'doc.update');
    if (!update) await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(update, 'the socket heard doc.update');
  assert.equal(update.id, docId);
  assert.equal(update.rev, 2);
  assert.equal(update.by, 'owner');
  assert.equal(update.cid, 'web-1');
  assert.equal(update.ops[0].op, 'put');
  assert.ok(messages.some((m) => m.type === 'doc.list' && m.docs[0].id === docId));
});

test('the real server: an original takes a body of up to 25 MB, for a doc picture and a chat picture, past the 8 MB picture limit', async (t) => {
  const { base } = await startRealServer(t);
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const json = async (res) => ({ status: res.status, body: await res.json() });
  const small = JSON.stringify({ type: 'image/png', data: pngBytes(8, 8).toString('base64') });

  const state = await (await fetch(`${base}/api/state`, { headers })).json();
  const docId = state.docs[0].id;
  const asset = (await json(await fetch(`${base}/api/docs/${docId}/assets`, { method: 'POST', headers, body: small }))).body.asset;
  const chat = (await json(await fetch(`${base}/api/pm/images`, { method: 'POST', headers, body: small }))).body.id;

  // 9 MB is over the 8 MB limit of a picture upload, so only the original's own limit lets it through.
  const orig = pngBytes(10, 10, 9 * 1024 * 1024);
  const body = JSON.stringify({ type: 'image/png', data: orig.toString('base64') });
  const docOrig = await json(await fetch(`${base}/api/docs/${docId}/assets/${asset}/original`, { method: 'POST', headers, body }));
  assert.equal(docOrig.status, 200);
  assert.equal(docOrig.body.bytes, orig.length);
  const chatOrig = await json(await fetch(`${base}/api/pm/images/${chat}/original`, { method: 'POST', headers, body }));
  assert.equal(chatOrig.status, 200);
  const got = await json(await fetch(`${base}/api/pm/images/${chat}?size=original`, { headers }));
  assert.equal(got.body.data, orig.toString('base64'));
});

test('the real server: a video goes up as its raw body and streams with Range over HTTP; HEAD gives its length; the token may be in the query; a 9 MB GIF goes up in one body', async (t) => {
  const { base } = await startRealServer(t);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const state = await (await fetch(`${base}/api/state`, { headers: auth })).json();
  const docId = state.docs[0].id;
  const mp4 = mp4Bytes(2 * MB_);
  for (let i = 24; i < mp4.length; i += 1) mp4[i] = i % 251;
  const up = await fetch(`${base}/api/docs/${docId}/video`, { method: 'POST', headers: { ...auth, 'Content-Type': 'video/mp4' }, body: mp4 });
  assert.equal(up.status, 200);
  const { asset, bytes } = await up.json();
  assert.equal(bytes, mp4.length);
  const url = `${base}/api/docs/${docId}/assets/${asset}/raw`;
  const part = await fetch(url, { headers: { ...auth, Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${mp4.length}`);
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), mp4.subarray(10, 20));
  const tail = await fetch(url, { headers: { ...auth, Range: 'bytes=-4' } });
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), mp4.subarray(mp4.length - 4));
  const head = await fetch(url, { method: 'HEAD', headers: auth });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(mp4.length));
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  const query = await fetch(`${url}?token=${TOKEN}`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(query.status, 206, 'the token in the query is enough for this route');
  assert.equal((await fetch(`${url}?token=nope`)).status, 401);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { ...auth, Range: `bytes=${mp4.length}-` } })).status, 416);
  const json = await fetch(`${base}/api/docs/${docId}/assets/${asset}`, { headers: auth });
  assert.equal(json.status, 415);
  assert.deepEqual(await json.json(), { error: 'video: use the /raw route' });
  assert.equal((await fetch(`${base}/api/docs/${docId}/assets/asset-000000000000/raw`, { headers: auth })).status, 404);
  // A 9 MB GIF is past the old 8 MB limit for a picture upload, and goes up in one JSON body.
  const gif = gifBytes({ bytes: 9 * MB_ });
  const body = JSON.stringify({ type: 'image/gif', data: gif.toString('base64') });
  const g = await fetch(`${base}/api/docs/${docId}/assets`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body });
  assert.equal(g.status, 200);
  assert.equal((await g.json()).bytes, gif.length);
});

test('show: POST /api/docs/<ref>/show puts the top-level doc\'s tab in the saved list and sends focus; a sub-page gives its top-level doc the tab on that page', async (t) => {
  const { base, port } = await startRealServer(t);
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  const post = (p, body = {}) => fetch(`${base}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const savedTabs = async () => (await (await fetch(`${base}/api/tabs`, { headers })).json()).tabs;

  // An agent's tab is already open on this device's list, so the doc's tab is added after it, not in its place.
  const put = await fetch(`${base}/api/tabs`, { method: 'PUT', headers, body: JSON.stringify({ tabs: [{ kind: 'agent', id: 'a-keep' }] }) });
  assert.equal(put.status, 200);
  const top = await (await post('/api/docs', { title: 'Show check' })).json();
  const sub = await (await post('/api/docs', { title: 'Show sub-page', parent: top.id })).json();

  // No screen is connected yet: the tab is saved and the reply says so.
  const first = await post(`/api/docs/${top.id}/show`);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, docId: top.id, page: null, title: 'Show check', clients: 0 });
  assert.deepEqual(await savedTabs(), [{ kind: 'agent', id: 'a-keep' }, { kind: 'doc', id: top.id }]);

  const messages = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`);
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => ws.close());
  const focusWith = (want) => messages.some((m) => m.type === 'focus' && Object.entries(want).every(([k, v]) => m[k] === v));
  const until = async (fn, what) => {
    const deadline = Date.now() + 5000;
    while (!fn() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(fn(), what);
  };

  // A top-level doc is shown on Main: focus carries its id and no page.
  const again = await post(`/api/docs/${top.id}/show`);
  assert.deepEqual(await again.json(), { ok: true, docId: top.id, page: null, title: 'Show check', clients: 1 });
  await until(() => focusWith({ docId: top.id, page: null }), 'the socket heard focus for the doc');

  // A sub-page: the top-level doc's one tab shows that page, and the reply names the sub-page.
  const subShow = await post(`/api/docs/${encodeURIComponent('Show sub-page')}/show`);
  assert.deepEqual(await subShow.json(), { ok: true, docId: top.id, page: sub.id, title: 'Show sub-page', clients: 1 });
  await until(() => focusWith({ docId: top.id, page: sub.id }), 'the socket heard focus for the sub-page');
  assert.deepEqual(await savedTabs(), [{ kind: 'agent', id: 'a-keep' }, { kind: 'doc', id: top.id, page: sub.id }], 'the same tab, now on the sub-page');

  // Showing the top-level doc again puts its tab back on Main, still one tab.
  await post(`/api/docs/${top.id}/show`);
  assert.deepEqual(await savedTabs(), [{ kind: 'agent', id: 'a-keep' }, { kind: 'doc', id: top.id }]);

  // A doc that is not there is refused as the other doc routes refuse it, and nothing is saved or sent.
  const focusBefore = messages.filter((m) => m.type === 'focus').length;
  const missing = await post('/api/docs/doc-000000000000/show');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'no doc "doc-000000000000"' });
  assert.deepEqual(await savedTabs(), [{ kind: 'agent', id: 'a-keep' }, { kind: 'doc', id: top.id }]);
  assert.equal(messages.filter((m) => m.type === 'focus').length, focusBefore);
});
