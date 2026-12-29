'use strict';
// Tests for downloading a stored file (app/renderer/files.js): a stream that breaks goes on from the byte it reached, a stalled
// one is dropped and tried again, a file that changed starts over, Retry keeps what is there, a file that is gone is said once,
// and the desktop app's pieces are tried again too. Also what the button and its size line show on the way. The real util.js,
// media.js and files.js run in a node:vm context on a linkedom page, with a fake fetch and a fast clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const RENDERER = path.join(__dirname, '..', 'app', 'renderer');
const read = (f) => fs.readFileSync(path.join(RENDERER, f), 'utf8');
const BODY = crypto.randomBytes(100000);
const FILE = { id: 'file-1', name: 'clip.bin', bytes: BODY.length };
const ETAG = '"one"';

/**
 * The page. serve(range, n, init) answers the nth fetch of the raw file; range is the first byte asked for (0 with no Range).
 * get(path, n) answers the nth A.get. The waits run 200 times faster, so the 20 s stall limit is 100 ms.
 */
function load({ web = true, serve, get, body = () => BODY } = {}) {
  const { document, window } = parseHTML('<html><body><div id="toasts"></div></body></html>');
  const saved = [];
  const fetches = [];
  let gets = 0;
  const A = {};
  const ctx = {
    window: { A, anvil: { web } }, document, console, AbortController, Blob, Uint8Array, atob,
    URL: { createObjectURL: (blob) => { saved.push(blob); return 'blob:x'; }, revokeObjectURL() {} },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms / 200); if (ms >= 60000) t.unref(); return t; },
    clearTimeout,
    fetch: async (url, init) => {
      const range = /^bytes=(\d+)-$/.exec(init.headers.Range || '');
      fetches.push({ url, headers: { ...init.headers } });
      return serve(range ? Number(range[1]) : 0, fetches.length, init);
    },
  };
  window.HTMLAnchorElement && (window.HTMLAnchorElement.prototype.click = () => {});
  vm.createContext(ctx);
  for (const f of ['util.js', 'files.js', 'media.js']) vm.runInContext(read(f), ctx);
  A.url = 'http://127.0.0.1:1';
  A.token = 'tok';
  A.enc = encodeURIComponent;
  const toasts = [];
  A.toast = (level, text) => toasts.push(text);
  A.get = async (p) => (get ? get(p, ++gets) : { id: FILE.id, name: FILE.name, type: 'application/octet-stream', bytes: body().length });
  // One wired button: its label records every text it showed.
  const btn = document.createElement('button');
  const label = document.createElement('span');
  const retry = document.createElement('button');
  document.body.append(btn, label, retry);
  A.files.attach(btn, FILE, label, retry);
  const bytesSaved = async (i = 0) => Buffer.from(await saved[i].arrayBuffer());
  return { A, saved, fetches, toasts, btn, label, retry, bytesSaved };
}

/** An answer with BODY from `from`, cut after `upTo` bytes: then it breaks ('break'), hangs ('hang') or ends ('end'). */
function answer(from, { upTo = BODY.length, then = 'end', etag = ETAG, init, body = BODY } = {}) {
  let at = from;
  const stream = new ReadableStream({
    start(c) { if (init) init.signal.addEventListener('abort', () => { try { c.error(new Error('aborted')); } catch { /* done */ } }); },
    pull(c) {
      if (at < upTo) { const end = Math.min(at + 10000, upTo); c.enqueue(new Uint8Array(body.subarray(at, end))); at = end; return undefined; }
      if (then === 'break') { c.error(new Error('connection lost')); return undefined; }
      if (then === 'hang') return new Promise(() => {});
      c.close();
      return undefined;
    },
  });
  const headers = { ETag: etag };
  if (from) headers['Content-Range'] = `bytes ${from}-${body.length - 1}/${body.length}`;
  return new Response(stream, { status: from ? 206 : 200, headers });
}

test('a whole download is one request, saved byte for byte, and the size line comes back', async () => {
  const s = load({ serve: (from) => answer(from) });
  assert.equal(s.label.textContent, '97.7 KB');
  assert.equal(s.retry.hidden, true);
  const p = s.A.files.download(FILE.id);
  assert.equal(s.btn.classList.contains('busy'), true);
  assert.equal(s.label.textContent, 'Downloading 0%');
  assert.equal(await p, true);
  assert.equal(s.fetches.length, 1);
  assert.equal(s.fetches[0].headers.Range, undefined);
  assert.ok((await s.bytesSaved()).equals(BODY));
  assert.equal(s.label.textContent, '97.7 KB');
  assert.equal(s.btn.classList.contains('busy'), false);
});

test('a stream that breaks goes on from the byte it reached, for the same copy only', async () => {
  const s = load({ serve: (from, n) => (n === 1 ? answer(from, { upTo: 40000, then: 'break' }) : answer(from)) });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.equal(s.fetches.length, 2);
  assert.equal(s.fetches[1].headers.Range, 'bytes=40000-');
  assert.equal(s.fetches[1].headers['If-Range'], ETAG);
  assert.ok((await s.bytesSaved()).equals(BODY));
  assert.deepEqual(s.toasts, []);
});

test('a stream that ends early, a refused try (502) and one with no byte for the stall time are all tried again', async () => {
  const s = load({
    serve: (from, n, init) => {
      if (n === 1) return answer(from, { upTo: 20000 });
      if (n === 2) return new Response('{}', { status: 502 });
      if (n === 3) return answer(from, { upTo: 60000, then: 'hang', init });
      return answer(from);
    },
  });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.deepEqual(s.fetches.map((f) => f.headers.Range), [undefined, 'bytes=20000-', 'bytes=20000-', 'bytes=60000-']);
  assert.ok((await s.bytesSaved()).equals(BODY));
});

test('a file that changed on the server starts over, and only the new bytes are saved', async () => {
  const other = crypto.randomBytes(50000);
  let now = BODY;
  const s = load({
    body: () => now,
    serve: (from, n) => {
      if (n === 1) { const r = answer(from, { upTo: 30000, then: 'break' }); now = other; return r; }
      return answer(0, { body: other, upTo: other.length, etag: '"two"' });   // the range is ignored: 200 with the whole new file
    },
  });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.ok((await s.bytesSaved()).equals(other));
});

test('a file replaced by a longer one after its size was read is saved whole, also when the stream breaks past the old size', async () => {
  const longer = crypto.randomBytes(90000);
  let asked = 0;
  const s = load({
    get: () => ({ id: FILE.id, name: FILE.name, type: 'video/mp4', bytes: ++asked === 1 ? 30000 : longer.length }),
    serve: (from, n) => {
      const r = answer(from, { body: longer, upTo: n === 1 ? 50000 : longer.length, then: n === 1 ? 'break' : 'end', etag: '"two"' });
      if (!from) r.headers.set('Content-Length', String(longer.length));
      return r;
    },
  });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.ok((await s.bytesSaved()).equals(longer));
});

test('after too many empty tries it stops, says so, and Retry goes on with what is there', async () => {
  let down = true;
  const s = load({
    serve: (from, n) => {
      if (n === 1) return answer(from, { upTo: 50000, then: 'break' });
      if (down) throw new TypeError('Failed to fetch');
      return answer(from);
    },
  });
  assert.equal(await s.A.files.download(FILE.id), false);
  assert.equal(s.label.textContent, 'Stopped at 50%');
  assert.equal(s.retry.hidden, false);
  assert.equal(s.btn.classList.contains('busy'), false);
  assert.equal(s.toasts.length, 1);
  assert.equal(s.saved.length, 0, 'half a file is never saved');
  const tries = s.fetches.length;
  down = false;
  s.retry.dispatchEvent(new (s.btn.ownerDocument.defaultView.Event)('click'));
  assert.equal(s.retry.hidden, true);
  assert.equal(await s.A.files.download(FILE.id), true, 'a second call joins the one that runs');
  assert.equal(s.fetches.length, tries + 1);
  assert.equal(s.fetches.at(-1).headers.Range, 'bytes=50000-');
  assert.ok((await s.bytesSaved()).equals(BODY));
});

test('a file that is gone is said once and not tried again', async () => {
  const gone = Object.assign(new Error('file not found'), { status: 404 });
  let asked = 0;
  const s = load({ get: () => { asked += 1; throw gone; }, serve: () => { throw new Error('not reached'); } });
  assert.equal(await s.A.files.download(FILE.id), false);
  assert.equal(asked, 1);
  assert.deepEqual(s.toasts, ['This file is no longer stored.']);
  assert.equal(s.retry.hidden, true, 'nothing to retry');
});

test('the desktop app reads pieces over its bridge, and a failed piece is asked for again', async () => {
  const PIECE = 30000;
  const offsets = [];
  let failed = false;
  const s = load({
    web: false,
    serve: () => { throw new Error('the desktop page may not fetch'); },
    get: (p) => {
      const m = /data\?offset=(\d+)$/.exec(p);
      if (!m) return { id: FILE.id, name: FILE.name, type: 'text/plain', bytes: BODY.length };
      const from = Number(m[1]);
      offsets.push(from);
      if (from === 60000 && !failed) { failed = true; throw new Error('backend unreachable'); }
      const next = Math.min(from + PIECE, BODY.length);
      return { offset: from, data: BODY.subarray(from, next).toString('base64'), next, done: next === BODY.length };
    },
  });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.deepEqual(offsets, [0, 30000, 60000, 60000, 90000]);
  assert.ok((await s.bytesSaved()).equals(BODY));
  assert.equal(s.fetches.length, 0);
});

test('a file of 0 bytes is saved without asking for its bytes', async () => {
  const s = load({ body: () => Buffer.alloc(0), serve: () => { throw new Error('not reached'); } });
  assert.equal(await s.A.files.download(FILE.id), true);
  assert.equal((await s.bytesSaved()).length, 0);
});

test('a button drawn while the file comes in shows the percent at once', async () => {
  let go;
  const wait = new Promise((r) => { go = r; });
  const s = load({ serve: async (from) => { await wait; return answer(from); } });
  const p = s.A.files.download(FILE.id);
  const doc = s.btn.ownerDocument;
  const [b, l, r] = ['button', 'span', 'span'].map((t) => doc.createElement(t));
  s.A.files.attach(b, FILE, l, r);
  assert.equal(b.classList.contains('busy'), true);
  assert.equal(l.textContent, 'Downloading 0%');
  go();
  await p;
  assert.equal(l.textContent, '97.7 KB');
});
