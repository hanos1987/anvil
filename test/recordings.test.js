'use strict';
// Unit & HTTP integration tests for server/recordings.js:
// chunked uploads, idempotent retry on duplicate seq (dropped connection), size caps, real ffmpeg
// WebM->MP4 conversion & graceful fallback, orphan salvage, PM request/stop prompts, and privacy
// (owner-only recording, never guests or project PMs, PM cannot start directly without owner).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const recordingsMod = require('../server/recordings');
const filesMod = require('../server/files');
const serverMod = require('../server/index');
const webMod = require('../server/web');

const CLIP_WEBM = path.join(__dirname, 'fixtures', 'clip.webm');

function mkTempHome(prefix = 'anvil-rec-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mkUnitCtx(home) {
  const bus = new EventEmitter();
  const events = [];
  for (const name of ['recording.request', 'recording.stop', 'recording.state']) {
    bus.on(name, (ev) => events.push({ name, ev }));
  }
  const transcript = [];
  const ctx = {
    config: { home, filesMaxBytes: 200 * 1024 * 1024 },
    bus,
    log: () => {},
  };
  ctx.files = filesMod.create(ctx);
  ctx.pm = {
    addRecording: ({ file, text, durationSec, recovered }) => {
      const entry = {
        id: `e-${transcript.length + 1}`,
        role: 'pm',
        text,
        files: [{ id: file.id, name: file.name, type: file.type, bytes: file.bytes }],
        shown: true,
        recording: { durationSec, recovered },
      };
      transcript.push(entry);
      return entry;
    },
  };
  return { ctx, events, transcript };
}

function reqJson(baseUrl, method, p, { token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(p, baseUrl);
    const hdrs = { ...headers };
    if (token) hdrs.Authorization = `Bearer ${token}`;
    let payload = null;
    if (Buffer.isBuffer(body)) {
      payload = body;
      hdrs['Content-Length'] = payload.length;
    } else if (body !== undefined) {
      payload = Buffer.from(JSON.stringify(body));
      hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: hdrs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('chunked upload, idempotent seq retry after dropped connection, and real ffmpeg WebM->MP4 conversion', async () => {
  const home = mkTempHome();
  try {
    const { ctx, transcript } = mkUnitCtx(home);
    const rec = recordingsMod.create(ctx, { sweepMs: 0 });
    const webm = fs.readFileSync(CLIP_WEBM);
    assert.ok(webm.length > 500, 'fixture clip.webm should be non-empty');

    const started = rec.start({ mimeType: 'video/webm;codecs=vp8', caption: 'Grid demo', audio: false });
    assert.match(started.id, /^rec-[0-9a-f]{12}$/);
    assert.equal(started.maxSeconds, 600);
    assert.equal(started.maxBytes, 100 * 1024 * 1024);

    // Split into 3 chunks and simulate retrying chunk 1 after a dropped response.
    const cut1 = Math.floor(webm.length / 3);
    const cut2 = Math.floor((webm.length * 2) / 3);
    const r0 = rec.chunk(started.id, webm.subarray(0, cut1), { seq: 0 });
    assert.equal(r0.chunks, 1);
    const r1 = rec.chunk(started.id, webm.subarray(cut1, cut2), { seq: 1 });
    assert.equal(r1.chunks, 2);
    // Duplicate retry of seq 1 must be a safe no-op (no double bytes).
    const r1dup = rec.chunk(started.id, webm.subarray(cut1, cut2), { seq: 1 });
    assert.equal(r1dup.duplicate, true);
    assert.equal(r1dup.bytes, cut2);
    // Out-of-order seq 3 must fail with 409.
    assert.throws(() => rec.chunk(started.id, Buffer.from('abc'), { seq: 3 }), (e) => e.status === 409);

    const r2 = rec.chunk(started.id, webm.subarray(cut2), { seq: 2 });
    assert.equal(r2.bytes, webm.length);

    const done = await rec.finish(started.id, { durationSec: 4, reason: 'stopped' });
    assert.equal(done.ok, true);
    assert.equal(done.recording.status, 'done');
    assert.equal(done.recording.file.type, 'video/mp4');
    assert.match(done.recording.file.name, /\.mp4$/);
    assert.ok(done.recording.path && fs.existsSync(done.recording.path));

    // Verify real MP4 header ('ftyp' box) produced by ffmpeg.
    const mp4 = fs.readFileSync(done.recording.path);
    assert.equal(mp4.subarray(4, 8).toString('latin1'), 'ftyp');

    // Verify it is in ctx.files (Range-playable) and posted to PM transcript (chat + Recent media).
    const raw = ctx.files.raw(done.recording.file.id, 'bytes=0-15');
    assert.equal(raw.status, 206);
    assert.equal(transcript.length, 1);
    assert.equal(transcript[0].files[0].id, done.recording.file.id);
    assert.match(transcript[0].text, /Grid demo/);
    assert.match(transcript[0].text, /Screen recording/);

    // Finishing twice is idempotent.
    const again = await rec.finish(started.id, { durationSec: 4 });
    assert.equal(again.recording.file.id, done.recording.file.id);
    assert.equal(transcript.length, 1);
    rec.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('falls back cleanly to original webm when ffmpeg conversion fails', async () => {
  const home = mkTempHome();
  try {
    const { ctx, transcript } = mkUnitCtx(home);
    const rec = recordingsMod.create(ctx, {
      sweepMs: 0,
      convert: async () => { throw new Error('simulated ffmpeg error'); },
    });
    const started = rec.start({ mimeType: 'video/webm' });
    rec.chunk(started.id, Buffer.from('fake-webm-bytes'), { seq: 0 });
    const done = await rec.finish(started.id, { durationSec: 2 });
    assert.equal(done.ok, true);
    assert.equal(done.recording.file.type, 'video/webm');
    assert.match(done.recording.file.name, /\.webm$/);
    assert.equal(transcript.length, 1);
    rec.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('enforces per-chunk and total byte limits with 413', async () => {
  const home = mkTempHome();
  try {
    const { ctx } = mkUnitCtx(home);
    const rec = recordingsMod.create(ctx, { sweepMs: 0, maxBytes: 1000, chunkMaxBytes: 600 });
    const started = rec.start({ mimeType: 'video/mp4' });
    assert.throws(() => rec.chunk(started.id, Buffer.alloc(601), { seq: 0 }), (e) => e.status === 413);
    rec.chunk(started.id, Buffer.alloc(600), { seq: 0 });
    assert.throws(() => rec.chunk(started.id, Buffer.alloc(401), { seq: 1 }), (e) => e.status === 413);
    rec.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('auto-salvages orphaned recording after dropped connection or closed tab', async () => {
  const home = mkTempHome();
  try {
    let clock = 1_700_000_000_000;
    const { ctx, transcript } = mkUnitCtx(home);
    const rec = recordingsMod.create(ctx, {
      sweepMs: 0,
      orphanMs: 10_000,
      now: () => clock,
      convert: async (input, output) => fs.copyFileSync(input, output),
    });
    const started = rec.start({ mimeType: 'video/webm', caption: 'Mid-drop clip' });
    rec.chunk(started.id, Buffer.from('chunk-0-data'), { seq: 0 });
    clock += 5000;
    assert.deepEqual(await rec.recoverOrphans(false), []);
    clock += 15000;
    const salvaged = await rec.recoverOrphans(false);
    assert.deepEqual(salvaged, [started.id]);
    assert.equal(transcript.length, 1);
    assert.match(transcript[0].text, /recovered/i);
    assert.equal(transcript[0].recording.recovered, true);
    rec.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('PM request and stop emit bus events without starting a recording by themselves', () => {
  const home = mkTempHome();
  try {
    const { ctx, events } = mkUnitCtx(home);
    const rec = recordingsMod.create(ctx, { sweepMs: 0 });
    const req = rec.request({ reason: 'Show the grid', caption: 'Grid clip' });
    assert.equal(req.requested, true);
    assert.equal(rec.list().active, null, 'request must never start a recording by itself');
    assert.equal(events.some((e) => e.name === 'recording.request' && e.ev.reason === 'Show the grid'), true);

    const st = rec.stop({ reason: 'done' });
    assert.equal(st.ok, true);
    assert.equal(st.active, false);
    assert.equal(events.some((e) => e.name === 'recording.stop'), true);
    rec.close();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('HTTP privacy & web proxy chunk limit: owner-only capture, PM ask/stop only, guests/unauth refused', async () => {
  const home = mkTempHome();
  let srv;
  let webApp;
  try {
    srv = await serverMod.start({
      env: {
        ...process.env,
        ANVIL_HOME: home,
        ANVIL_PORT: '0',
        ANVIL_GUEST_PORT: 'off',
        ANVIL_VOICE: 'off',
        ANVIL_USAGE: 'off',
        ANVIL_PM: 'off',
        ANVIL_TOKEN: 'owner-secret-token',
      },
      log: () => {},
      recordings: {
        sweepMs: 0,
        convert: async (input, output) => fs.copyFileSync(input, output),
      },
    });
    const base = srv.ctx.config.url;
    const ownerToken = srv.ctx.config.token;
    const pmToken = srv.ctx.pmToken;

    // Unauthenticated / guest: 401
    assert.equal((await reqJson(base, 'POST', '/api/recordings/start', { body: {} })).status, 401);
    assert.equal((await reqJson(base, 'GET', '/api/recordings')).status, 401);

    // Main PM cannot start a recording directly (403 owner-only), but CAN request, stop, and list.
    assert.equal((await reqJson(base, 'POST', '/api/recordings/start', { token: pmToken, body: {} })).status, 403);
    assert.equal((await reqJson(base, 'POST', '/api/recordings/request', { token: pmToken, body: { reason: 'Please film' } })).status, 200);
    assert.equal((await reqJson(base, 'POST', '/api/recordings/stop', { token: pmToken, body: {} })).status, 200);
    assert.equal((await reqJson(base, 'GET', '/api/recordings', { token: pmToken })).status, 200);

    // Owner starts a recording, PM still cannot upload chunks or cancel/finish it (403).
    const st = await reqJson(base, 'POST', '/api/recordings/start', { token: ownerToken, body: { mimeType: 'video/mp4' } });
    assert.equal(st.status, 200);
    const id = st.json.id;
    assert.equal((await reqJson(base, 'POST', `/api/recordings/${id}/chunk?seq=0`, {
      token: pmToken,
      headers: { 'Content-Type': 'video/mp4' },
      body: Buffer.from('nope'),
    })).status, 403);
    assert.equal((await reqJson(base, 'POST', `/api/recordings/${id}/finish`, { token: pmToken, body: {} })).status, 403);

    // Start web gateway relaying to this backend and verify a 1.5 MB chunk (> 1 MB default limit) succeeds,
    // while > 4 MB fails with 413.
    const testOrigin = 'https://anvil.example.test';
    webApp = await webMod.start({
      backendUrl: base,
      masterToken: ownerToken,
      webToken: 'web-secret-token-0123456789abcdef',
      proxySecret: 'proxy-secret-token-0123456789abcdef',
      ownerLogin: 'owner@example.test',
      whois: async () => 'owner@example.test',
      proxy: { host: '127.0.0.1', port: 0, allowFrom: ['127.0.0.1'], origin: testOrigin },
      log: () => {},
    });
    const webBase = `http://127.0.0.1:${webApp.proxyAddress.port}`;
    const webHdrs = {
      'X-Anvil-Token': 'web-secret-token-0123456789abcdef',
      'X-Anvil-Proxy-Secret': 'proxy-secret-token-0123456789abcdef',
      Authorization: 'Basic dGVzdDp0ZXN0',
      Origin: testOrigin,
    };
    const bigChunk = Buffer.alloc(1.5 * 1024 * 1024, 0x42);
    const up = await reqJson(webBase, 'POST', `/api/recordings/${id}/chunk?seq=0`, {
      headers: { ...webHdrs, 'Content-Type': 'video/mp4' },
      body: bigChunk,
    });
    assert.equal(up.status, 200);
    assert.equal(up.json.bytes, bigChunk.length);

    const tooBig = await reqJson(webBase, 'POST', `/api/recordings/${id}/chunk?seq=1`, {
      headers: { ...webHdrs, 'Content-Type': 'video/mp4' },
      body: Buffer.alloc(4 * 1024 * 1024 + 1024),
    });
    assert.equal(tooBig.status, 413);

    // Finish via owner and confirm it shows in GET /api/pm/media (Recent media pane).
    const fin = await reqJson(webBase, 'POST', `/api/recordings/${id}/finish`, {
      headers: webHdrs,
      body: { durationSec: 3 },
    });
    assert.equal(fin.status, 200);
    assert.equal(fin.json.ok, true);

    const media = await reqJson(base, 'GET', '/api/pm/media', { token: ownerToken });
    assert.equal(media.status, 200);
    assert.equal(media.json.items.some((x) => x.kind === 'video' && x.file && x.file.id === fin.json.recording.file.id), true);
  } finally {
    if (webApp) await webApp.close();
    if (srv) await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
