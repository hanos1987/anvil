'use strict';
// Anvil mock backend for UI tests. Speaks the HTTP API, /ws, /audio and /term from SPEC.md with
// in-memory projects, agents and a PM that echoes. Used by ui.test.js; can also run on its own:
//   ANVIL_PORT=11460 ANVIL_TOKEN=dev node test/e2e/mock-backend.js
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
// The shared docs run the real server modules (docs.js, and the store it saves with). The wrappit stub stands in for the CLI.
const docsModule = require('../../server/docs');
const recordingsModule = require('../../server/recordings');
const questionsModule = require('../../server/questions');
const chatOwner = require('../../server/chat-owner');
// The Studio modes run the real server module too (server/studio/routes.mjs, loaded with import()), and the view check of
// server/presence.js for a studio view.
const presenceModule = require('../../server/presence');
const store = require('../../server/store');
const { PM_MODELS, ACCEPTED_PM_MODELS } = require('../../server/settings');
const { CARRIERS } = require('../../server/carrier-defs');
const { carrierOf } = require('../../server/carrier');
const WRAPPIT_STUB = path.join(__dirname, '..', 'fake', 'wrappit-stub.js');
// The owner's name as the page gets it from GET /api/health (the code has no name of its own: a fresh install says 'the owner').
const OWNER_NAME = 'Morgan';
// Real media for the doc and folder video tests (made with ffmpeg, see test/fixtures): a 2-second WebM with sound, a 2-second
// MP4 (H.264, for the upload checks only: Chromium here plays WebM), and two GIFs, one animated and one still.
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const CLIP_WEBM = fs.readFileSync(path.join(FIXTURES, 'clip.webm'));
const CLIP_MP4 = fs.readFileSync(path.join(FIXTURES, 'clip.mp4'));
const ANIM_GIF = fs.readFileSync(path.join(FIXTURES, 'anim.gif'));
// The items of a folder whose path has 'clips' in it: a video (kind 'video') and an animated GIF, for the gallery tests.
// Every other folder keeps the three pictures (FOLDER_PICS). The folder raw route serves the files as the real server does.
const CLIP_ITEMS = [
  { name: 'clip.webm', kind: 'video', type: 'video/webm', buf: CLIP_WEBM },
  { name: 'loop.gif', kind: 'image', type: 'image/gif', buf: ANIM_GIF },
];

const MODELS = { pm: 'claude-sonnet-5-6', agent: 'claude-opus-5-6' };
const { effortFor: effortOf } = require('../../server/effort');
const hex = (n) => crypto.randomBytes(n).toString('hex');
const now = () => new Date().toISOString();

// The picture limits the real server keeps to: PNG or JPEG only, and 700 kB a picture (the page shrinks to fit).
const PICTURE_TYPES = ['image/png', 'image/jpeg'];
const MAX_PICTURE_BYTES = 700000;
const MAX_PICTURES_PER_MESSAGE = 4;
// The original of a picture (the full-size copy the page sends after it) may be 25 MB, as the server keeps to.
const MAX_ORIGINAL_BYTES = 26214400;

// The file limits the real server keeps to: 25 MB a file, 512 KB raw a chunk, four files a message.
const FILE_MAX_BYTES = 26214400;
const FILE_CHUNK = 524288;
const MAX_FILES_PER_MESSAGE = 4;
const FILE_ID = /^file-[0-9a-f]{12}$/;
const FILE_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

// Width and height read from a PNG or JPEG header, so the tests can check what the page really sent.
function pictureSize(buf) {
  if (buf.length > 24 && buf.toString('latin1', 1, 4) === 'PNG') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const mk = buf[i + 1];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

// The bytes of a stored file for a media element (the raw route): one byte range (206 with Content-Range), the whole
// file (200), or 416 when the range is past the end. Enough for the page's players; multi-range is not needed.
function serveRaw(req, res, f, seen) {
  const size = f.bytes;
  const head = { 'accept-ranges': 'bytes', etag: `"${f.id}-${size}"`, 'content-type': f.type };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let status = 200;
  let start = 0;
  let end = size - 1;
  if (range && (range[1] !== '' || range[2] !== '')) {
    if (range[1] === '') start = Math.max(0, size - Number(range[2]));
    else start = Number(range[1]);
    if (range[1] !== '' && range[2] !== '') end = Math.min(Number(range[2]), size - 1);
    if (start >= size || start > end) {
      seen.mediaReads.push({ id: f.id, status: 416, range: req.headers.range });
      res.writeHead(416, { ...head, 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    status = 206;
    head['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  seen.mediaReads.push({ id: f.id, status, range: req.headers.range || '' });
  // A test can break this file's reads (breakRaw): cut after so many bytes, or refused when that is 0.
  const cut = f.breaks && f.breaks.length ? f.breaks.shift() : null;
  if (cut === 0) { res.destroy(); return; }
  res.writeHead(status, { ...head, 'content-length': end - start + 1 });
  if (cut) { res.write(f.buf.subarray(start, Math.min(start + cut, end + 1)), () => setTimeout(() => res.destroy(), 300)); return; }
  res.end(f.buf.subarray(start, end + 1));
}

// A small PNG with a colour gradient, made in memory (zlib only), for the PM's own pictures in tests.
function gradientPng(w, h, hue) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = Math.round((x / w) * 255);
      raw[o + 1] = hue;
      raw[o + 2] = Math.round((y / h) * 255);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

// A short sine-wave WAV (16-bit mono PCM) as base64, so the UI has something real to play.
function sineWav(seconds = 0.6, hz = 440, rate = 16000) {
  const n = Math.floor(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 800, (n - i) / 800);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000 * env), 44 + i * 2);
  }
  return buf.toString('base64');
}

// The checks the server makes on settings.places: at most 50; a name of 1 to 30 characters with no square brackets; a
// range that is an IPv4 address or a CIDR range. Returns the reason for a refusal, or null when the list is fine.
function placesError(places) {
  if (places === undefined) return null;
  if (!Array.isArray(places) || places.length > 50) return 'places: a list of up to 50 places';
  for (const p of places) {
    const name = String((p && p.name) || '');
    if (!name || name.length > 30 || /[[\]]/.test(name)) return `place name "${name}" must be 1 to 30 characters with no square brackets`;
    if (!/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(String((p && p.range) || ''))) return `"${(p && p.range) || ''}" is not an IP address or a range like 203.0.113.0/24`;
  }
  return null;
}

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v;
  }
  return out;
}

// The AI usage the backend reports (the shape the usage strip draws). Times are relative to now. RunPod is stale:
// its last check failed with HTTP 500, so its last good numbers stay on the strip.
function usageFixture() {
  const t = Date.now();
  const at = (ms) => new Date(t + ms).toISOString();
  const H = 3600000;
  const MIN = 60000;
  return {
    updatedAt: at(-MIN),
    providers: [
      {
        id: 'codex', name: 'Codex', plan: 'Plus', kind: 'subscription', state: 'ok',
        windows: [
          { label: '5h', percent: 9, resetsAt: at(2 * H + 14 * MIN), severity: null },
          { label: '7d', percent: 92, resetsAt: at(30 * H), severity: null },
        ],
        money: null, local: null, agy: null, note: null, error: null, fetchedAt: at(-MIN), checkedAt: at(-MIN), intervalMs: 300000,
      },
      {
        id: 'gemini', name: 'Gemini', plan: 'Antigravity', kind: 'tracked', state: 'ok',
        windows: [], money: null, local: null,
        agy: {
          w5h: { tokens: 12450, inputTokens: 9000, outputTokens: 3450, turns: 8 },
          w7d: { tokens: 184200, inputTokens: 140000, outputTokens: 44200, turns: 64 },
          families: [
            { id: 'neon', label: 'Neon', w5h: { tokens: 8000, turns: 4 }, w7d: { tokens: 120000, turns: 32 }, resetsAt: null },
            { id: 'carbon', label: 'Carbon', w5h: { tokens: 4450, turns: 4 }, w7d: { tokens: 64200, turns: 32 }, resetsAt: null },
          ],
          resetsAt: null,
          quotaFamily: null,
          quotaReason: null,
        },
        note: 'local tracking · 5h & 7d rolling', error: null, fetchedAt: at(-MIN), checkedAt: at(-MIN), intervalMs: 60000,
      },
      {
        id: 'openrouter', name: 'OpenRouter', plan: null, kind: 'credits', state: 'error', windows: [], money: null, local: null,
        note: null, error: 'key rejected (HTTP 401)', fetchedAt: null, checkedAt: at(-2 * MIN), intervalMs: 600000,
      },
      {
        id: 'runpod', name: 'RunPod', plan: null, kind: 'balance', state: 'stale', windows: [],
        money: { used: null, limit: null, balance: 362.47, perHour: 0, currency: 'USD' }, local: null, note: 'spend cap $80/h',
        error: 'HTTP 500', fetchedAt: at(-10 * MIN), checkedAt: at(-MIN), intervalMs: 300000,
      },
      {
        id: 'local', name: 'Local', plan: null, kind: 'local', state: 'ok', windows: [], money: null, note: 'free', error: null,
        local: {
          servers: [{ port: 8790, up: false }, { port: 8792, up: false }, { port: 8812, up: false }, { port: 8813, up: false }],
          gpus: [
            { index: 0, name: 'NVIDIA GeForce RTX 3090', busId: '00000000:01:00.0', util: 99, memUsedMiB: 15574, memTotalMiB: 24576 },
            { index: 1, name: 'NVIDIA GeForce RTX 3090', busId: '00000000:02:00.0', util: 33, memUsedMiB: 2274, memTotalMiB: 24576 },
          ],
        },
        fetchedAt: at(-30000), checkedAt: at(-30000), intervalMs: 30000,
      },
    ],
  };
}

function seed() {
  const t = Date.now();
  const iso = (ms) => new Date(t - ms).toISOString();
  const day = 86400000;
  // partOf is the parent project's path and group the group path, outermost first, as the backend reports them.
  const proj = (name, summary, daysIdle, sizeBytes, extra) => ({
    name, path: '/opt/' + name, wrappit: true, summary, agents: 0,
    lastWorked: daysIdle === null ? null : new Date(t - daysIdle * day - 3600000).toISOString(),
    daysIdle, sizeBytes, archived: false, todos: 0, notesBehind: 0, partOf: null, group: [], ...(extra || {}),
  });
  // The tree: Games > Puzzle > puzzlebox (with an archived child), Games > hover-racer > hover-racer-track > hover-racer-neural
  // (and an archived child), Tools > mill (archived, with an active child) and wrappit, Old > old-bot (archived),
  // Racer > racer-engine > crowd-sim > walk-cycle-motion-capture (a long name three levels down), and Racer > Racer Model
  // > stars-discovery. Anvil stands on its own. Hover Racer is 12 days idle, but its children were worked on more recently.
  const projects = [
    proj('anvil', "Anvil is a desktop coding harness: a voice Project Manager that runs real Claude Code agents.", 1, 1288490189, { notesBehind: 4 }),
    proj('puzzlebox', 'A fuzzy match-three puzzle game, built by the AAA studio prompt.', 0, 356515840, { group: ['Games', 'Puzzle'] }),
    proj('puzzlebox-demo', 'A short demo cut of the puzzle.', 90, 52428800, { partOf: '/opt/puzzlebox', archived: true }),
    proj('hover-racer', 'Hover racer in Three.js with neural tracks.', 12, 3006477107, { group: ['Games'] }),
    proj('hover-racer-track', 'The track builder for the racer.', 2, 734003200, { partOf: '/opt/hover-racer' }),
    proj('hover-racer-neural', 'The neural track generator.', 5, 157286400, { partOf: '/opt/hover-racer-track' }),
    proj('hover-racer-v1', 'The first racer, kept for reference.', 150, 209715200, { partOf: '/opt/hover-racer', archived: true }),
    proj('wrappit', 'Keeps a plain-English note on every file of a project.', 45, 90177536, { group: ['Tools'] }),
    proj('mill', 'A small tool that cuts sprite sheets.', 60, 41943040, { group: ['Tools'], archived: true }),
    proj('mill-ui', 'The window for the sprite cutter.', 2, 18874368, { partOf: '/opt/mill' }),
    proj('old-bot', 'An old Discord bot nobody touches.', 120, 12582912, { group: ['Old'], archived: true }),
    // Racer > racer-engine > crowd-sim > walk-cycle-motion-capture is a three-deep partOf chain with a long name.
    proj('racer-engine', 'The Racer engine: animation, humans, shaders and weather.', 4, 2147483648, { group: ['Racer'] }),
    proj('crowd-sim', 'Human figures for the engine.', 6, 524288000, { partOf: '/opt/racer-engine' }),
    proj('walk-cycle-motion-capture', 'Motion capture takes for the walk cycle.', 3, 734003200, { partOf: '/opt/crowd-sim' }),
    proj('stars-discovery', 'Star field discovery for Racer.', 5, 419430400, { group: ['Racer', 'Racer Model'] }),
  ];
  const mk = (o) => ({ id: 'a-' + hex(3), mode: 'headed', model: 'claude-opus-5-5', task: '', createdAt: iso(600000), updatedAt: iso(30000), sessionId: null, tmuxSession: null, pid: null, lastMessage: '', attention: '', costUsd: null, exitCode: null, ...o });
  const agents = [
    mk({ name: 'anvil-1', projectPath: '/opt/anvil', projectName: 'anvil', status: 'working', task: 'Build the Electron app', lastMessage: 'Reading SPEC.md section 5 and sketching the renderer modules.', tmuxSession: 'anvil-x', chat: null, chatSource: 'started-in' }),
    mk({ name: 'puzzlebox-1', projectPath: '/opt/puzzlebox', projectName: 'puzzlebox', status: 'attention', task: 'Tune the level 12 difficulty', attention: 'Claude needs your permission to use Bash', lastMessage: 'Running the level simulator.', tmuxSession: 'anvil-y' }),
    mk({ name: 'hover-racer-1', projectPath: '/opt/hover-racer', projectName: 'hover-racer', mode: 'headless', status: 'done', model: 'claude-sonnet-5-5', task: 'Fix the track spline bug', sessionId: 'sess-1', costUsd: 0.42, lastMessage: 'Fixed the track spline bug and added a regression test. All 14 tests pass.' }),
    mk({ name: 'wrappit-1', projectPath: '/opt/wrappit', projectName: 'wrappit', mode: 'headless', status: 'error', model: 'claude-haiku-5-5', task: 'Verify notes', lastMessage: 'boom', updatedAt: iso(900000) }),
    mk({ name: 'stars-1', projectPath: '/opt/stars-discovery', projectName: 'stars-discovery', status: 'working', task: 'Plate-solve the field frames', lastMessage: 'Solving frame 14 of 60.' }),
    mk({ name: 'walk-1', projectPath: '/opt/walk-cycle-motion-capture', projectName: 'walk-cycle-motion-capture', mode: 'headless', model: 'claude-sonnet-5-5', status: 'done', task: 'Export take 7', lastMessage: 'Exported take 7 with the new rig. Ready for review.' }),
  ];
  const e = (role, text, ago, extra) => ({ id: 'e-' + hex(4), ts: iso(ago), role, text, ...(extra || {}) });
  const transcript = [
    e('system', 'New conversation.', 900000),
    e('owner', 'What is going on across my projects?', 840000, { source: 'voice' }),
    e('tool', 'list_projects', 836000, { tool: { name: 'list_projects', input: {} } }),
    e('tool', 'list_agents', 835000, { tool: { name: 'list_agents', input: {} } }),
    e('pm', 'You have **4 projects** and 4 agents:\n\n- `anvil-1` is building the desktop app\n- `puzzlebox-1` is waiting on a permission\n- `hover-racer-1` finished its spline fix\n\nWant me to look at the puzzlebox permission request?', 830000),
    e('event', '[Anvil event] Agent "hover-racer-1" (a-91c3d2, project hover-racer, headless) finished its turn.\nFixed the track spline bug and added a regression test. All 14 tests pass.', 300000),
    e('pm', 'Noted that hover-racer-1 is done.', 295000, { quiet: true }),
    e('owner', 'Check the build from my phone.', 290000, { tag: { client: 'pm-app', place: 'Tailscale' } }),
  ];
  const todo = (id, title, added, state) => ({ id, title, by: 'owner', added, state: state || 'open' });
  const todos = {
    '/opt/anvil': [todo(1, 'Write the install notes', '2026-10-20'), todo(2, 'Add a dark/light toggle', '2026-10-22'), todo(3, 'Show cost per agent', '2026-10-24'), todo(4, 'Fix pop-out on Wayland', '2026-10-18', 'done')],
    '/opt/puzzlebox': [todo(1, 'Tune level 12', '2026-10-21')],
    '/opt/wrappit': [todo(1, 'Faster fill for big repos', '2026-10-10'), todo(2, 'Page share by link', '2026-10-12')],
    '/opt/stars-discovery': [todo(1, 'Plate-solve the field frames', '2026-10-23'), todo(2, 'Check the star catalogue', '2026-10-25')],
    '/opt/walk-cycle-motion-capture': [todo(1, 'Export take 7 for review', '2026-10-24')],
  };
  return { projects, agents, transcript, todos };
}

function create({ port = 0, token = 'testtoken', setupDone = true, ownerName = OWNER_NAME } = {}) {
  const base = seed();
  // The build the server says it runs (GET /api/health, the snapshot) and the owner's name: a test changes them to act like an update.
  let buildNow = 'build-1';
  let ownerNow = ownerName;
  // Streamed web tabs run the real server/stream.js, in a temp folder, with addresses on this machine allowed (the test pages
  // are on 127.0.0.1). The home PC's gateway and LAN rules are not part of the mock: every request counts as not from the LAN.
  const streamHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mock-stream-'));
  const stream = require('../../server/stream').create({
    config: { home: streamHome, streamAllowLocal: true, streamChrome: process.env.ANVIL_STREAM_CHROME || '/usr/bin/google-chrome' },
    log: () => {},
  });
  const state = {
    projects: base.projects,
    agents: base.agents,
    transcript: base.transcript,
    todos: base.todos,
    pm: { status: 'idle', queue: 0, model: MODELS.pm, sessionId: 'mock-session', effort: effortOf(MODELS.pm, null) },
    settings: {
      pm: { model: 'claude-sonnet-5-6', autoEvents: true, driving: false, drivingVoice: 'main-only', digestMinutes: 10, effort: null,
        projectPms: false, projectPmProjects: [], projectPmDocTrees: true, projectPmModel: 'claude-sonnet-5-6', projectPmIdleMinutes: 15 },
      agents: { model: 'claude-sonnet-5-6', defaultMode: 'headed', projectsRoot: '/opt' },
      voice: { speak: true, speaker: 0, speed: 1.05, autoSend: true, handsFree: false, vadThreshold: 0.5, minSilenceMs: 800, pttKey: 'F8', toggleShortcut: 'CommandOrControl+Alt+Space' },
      ui: { theme: 'light', fontSize: 15, terminalFontSize: 14, archiveAfterDays: 30 },
    },
    voice: { ready: true, error: null },
    usage: usageFixture(),
    unread: { items: [] },
    pins: { items: [] },
    // The open tabs as the server keeps them (null: never saved), see PUT /api/tabs.
    tabs: null,
  };
  // What the tests look at.
  const seen = {
    settingsPuts: [], tabsPuts: [], archives: [], todoChanges: [], modelPuts: [], effortPuts: [], posts: [], audioFrames: 0, audioBytes: 0, audioJson: [], audioClients: [], pmClientIds: [], audioConnections: 0, termInputs: [], termResizes: [], wsConnections: 0, pmSends: [], pmViews: [], usageRefreshes: 0,
    uploads: [], originalUploads: [], pictureReads: [], fileUploads: [], fileChunks: [], mediaReads: [],
    // The guest share: the Wrappit pages shared read-only, and the notes the owner approved (or rejected).
    guestShares: [], guestDecisions: [],
    // The digests the PM was sent about the owner's doc edits (the text of each injected event).
    docEvents: [],
    // Every view the page reported (POST /api/view), in order.
    views: [],
  };
  // Pictures in memory, by id: { id, type, data, thumb, name, bytes }. A picture can be pruned (the server's size cap).
  const pictures = new Map();
  // Pending menus per agent id (see setChoice), and what the tests see of the answers sent to them.
  const choices = new Map();
  seen.choicePicks = [];
  seen.choiceCancels = [];
  // Test switches: a delay on each upload, and one upload that fails with a given status and message.
  let uploadDelay = 0;
  let earlierOn = false;        // the snapshot says when there are older rows, and serves them (see offerEarlier)
  let liveOwnerTag = null;      // the tag the server would give the owner's next typed message (see setLiveOwnerTag)
  let reportedView = null;    // the doc view the page reported last (POST /api/view), or null: pmShowImage tags its picture with it
  let uploadFail = null;
  const ctlSockets = new Set();
  const audioSockets = new Set();
  const allSockets = new Set();
  const ptys = new Set();
  let server = null;
  let wss = null;

  const openTodos = (p) => (state.todos[p.path] || []).filter((x) => x.state === 'open');
  // The Harbor Demo pilot as the settings say it (chat-owner.js pilotFrom): null while pm.projectPms is off.
  const pilot = () => chatOwner.pilotFrom(state.settings);
  const projectView = (p) => ({ ...p, agents: state.agents.filter((a) => a.projectPath === p.path).length, todos: openTodos(p).length, chat: chatOwner.liveKey((state.projectChats || {})[p.name] || null, docs, pilot()) });
  // An agent as the backend sends it: its owner chat's name and whether the owner is confirmed (server/agents.js clone).
  const ownerView = (a) => ({ ...a, chatTitle: chatOwner.chatTitle(a.chat, docs, pilot()) || chatOwner.PM_TAB, chatConfirmed: chatOwner.confirmed(a.chatSource) });
  const broadcastProjects = () => broadcast({ type: 'projects', projects: state.projects.map(projectView) });
  const publicState = () => ({
    projects: state.projects.map(projectView), agents: state.agents.map(ownerView), pm: state.pm,
    transcript: chatWindow(), settings: state.settings, voice: state.voice, usage: state.usage,
    unread: unreadView(), questions: questions ? questions.list() : { items: [], count: 0 }, pins: pinsView(), docs: docs.list(), tabs: state.tabs,
    ...(earlierOn ? { transcriptMore: state.transcript.length > chatWindow().length } : {}),
  });
  // The chat the page is sent: the last 300 entries, reaching back to the oldest pinned one of the last 2000 (the server does
  // the same, so a pinned message can be jumped to).
  const chatWindow = () => {
    const tail = state.transcript.slice(-2000);
    let start = Math.max(0, tail.length - 300);
    const first = tail.findIndex((e) => state.pins.items.some((i) => i.id === e.id));
    if (first >= 0 && first < start) start = first;
    return tail.slice(start);
  };
  const broadcast = (msg) => { const s = JSON.stringify(msg); for (const c of ctlSockets) if (c.readyState === 1) c.send(s); };

  const setPm = (patch) => { state.pm = { ...state.pm, ...patch }; broadcast({ type: 'pm.status', status: state.pm }); };
  const pushEntry = (role, text, extra) => {
    const entry = { id: 'e-' + hex(4), ts: now(), role, text, ...(extra || {}) };
    state.transcript.push(entry);
    broadcast({ type: 'pm.entry', entry });
    if (unreadAdd(entry)) unreadChanged();
    return entry;
  };

  // ---- project PMs (Harbor Demo pilot, server/ppm.js) ---------------------------------------------------
  // What the app sees of a project PM: it starts asleep, wakes when its tab is opened (the view) or the owner writes to it, answers
  // with an echo as the main PM does, and sends its rows and reply with pm: 'ppm:<project>'. Only the projects that
  // pm.projectPmProjects lists count, and only while pm.projectPms is on.
  const ppmStates = new Map();  // project -> { state, model, lastActive }
  const ppmRows = new Map();    // project -> its rows, in order
  seen.ppmSends = [];
  const ppmListed = () => (state.settings.pm.projectPms === true && Array.isArray(state.settings.pm.projectPmProjects) ? state.settings.pm.projectPmProjects : []);
  const ppmStatusOf = (project) => ({ project, state: 'asleep', model: state.settings.pm.projectPmModel, lastActive: null, ...(ppmStates.get(project) || {}) });
  const ppmSet = (project, patch) => {
    ppmStates.set(project, { ...ppmStatusOf(project), ...patch });
    broadcast({ type: 'ppm.status', status: ppmStatusOf(project) });
  };
  const ppmPush = (project, role, text, extra) => {
    const entry = { id: 'p-' + hex(4), ts: now(), role, text, pm: 'ppm:' + project, ...(extra || {}) };
    ppmRows.set(project, [...(ppmRows.get(project) || []), entry]);
    broadcast({ type: 'pm.entry', entry });
    return entry;
  };
  // the owner's message to a project PM: its row, then the thinking state, then the echo a moment later (with the doc tag for a doc chat).
  function ppmSend(project, text, docId) {
    const tag = docId ? { docId } : {};
    seen.ppmSends.push({ project, text, docId: docId || null });
    ppmSet(project, { state: 'thinking' });
    ppmPush(project, 'owner', text, tag);
    setTimeout(() => {
      const reply = 'echo from ' + project + ' PM: ' + text;
      broadcast({ type: 'pm.partial', turnId: 'pt-' + hex(3), text: reply, docId: docId || null, pm: 'ppm:' + project });
      ppmPush(project, 'pm', reply, tag);
      ppmSet(project, { state: 'idle', lastActive: now() });
    }, 500);
  }
  // The project PM a message goes to: a project PM's view, or a doc view whose doc is in a listed project's tree (when doc trees go
  // to the PM). Null for the main PM.
  function ppmTargetOf(view) {
    if (!view || typeof view !== 'object') return null;
    if (view.kind === 'ppm' && ppmListed().includes(view.project)) return view.project;
    if (view.kind === 'doc' && typeof view.docId === 'string' && state.settings.pm.projectPmDocTrees !== false) {
      const project = docs.projectOf(view.docId);
      if (project && ppmListed().includes(project)) return project;
    }
    return null;
  }

  // ---- unread PM replies (server/unread.js, same rules) -------------------------------------------
  // A PM entry is unread until the owner reads it. Only entries that need his attention need an explicit tick (or Mark all read).
  // Every other entry is cleared when the owner sends a message, or when the page sees it on screen with the window focused.
  const QUESTION = /\?[\s"'`)*_\]]*$/;
  const lastLine = (t) => String(t || '').split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
  const firstLine = (t) => String(t || '').split('\n').map((s) => s.trim()).find(Boolean) || '';
  function unreadView() {
    const items = state.unread.items;
    return { items, count: items.length, attention: items.filter((i) => i.attention !== null).length };
  }
  function unreadChanged() { broadcast({ type: 'pm.unread', unread: unreadView() }); }
  // Adds a PM entry to the unread list. Returns true when it was added.
  function unreadAdd(entry) {
    if (entry.role !== 'pm' || state.unread.items.some((i) => i.id === entry.id)) return false;
    const reasons = [];
    if (entry.quiet) reasons.push('quiet');
    if (QUESTION.test(lastLine(entry.text))) reasons.push('question');
    if (Array.isArray(entry.images) && entry.images.length) reasons.push('image');
    if (Array.isArray(entry.files) && entry.files.length) reasons.push('file');
    if (reasons.length === 1 && reasons[0] === 'quiet') return false;   // a plain quiet reply is never unread
    state.unread.items.push({ id: entry.id, ts: entry.ts, preview: firstLine(entry.text).slice(0, 120), sticky: reasons.length > 0, reasons, attention: null });
    return true;
  }
  // Removes the given ids (auto: entries that need attention stay). Returns the list.
  function unreadRead(ids, auto) {
    const want = new Set(ids);
    const before = state.unread.items.length;
    state.unread.items = state.unread.items.filter((i) => !want.has(i.id) || (auto && i.attention));
    if (state.unread.items.length !== before) unreadChanged();
    return unreadView();
  }
  function unreadReadAll() {
    if (state.unread.items.length) { state.unread.items = []; unreadChanged(); }
    return unreadView();
  }
  // the owner sent a message, so every plain reply counts as read.
  function unreadAutoOnReply() {
    const before = state.unread.items.length;
    state.unread.items = state.unread.items.filter((i) => i.sticky);
    if (state.unread.items.length !== before) unreadChanged();
  }
  // The PM flags a reply for the owner. In a turn that is running it flags the turn's last PM reply; otherwise it adds one.
  function needsAttention(summary) {
    const s = String(summary || '').trim();
    if (!s) throw Object.assign(new Error('summary is empty'), { code: 400 });
    if (s.length > 200) throw Object.assign(new Error('summary is longer than 200 characters'), { code: 400 });
    let entry = null;
    if (state.pm.status === 'thinking') {
      const lastOwner = state.transcript.map((e) => e.role).lastIndexOf('owner');
      entry = state.transcript.slice(lastOwner + 1).filter((e) => e.role === 'pm').at(-1) || null;
    }
    if (!entry) entry = pushEntry('pm', s, { attention: true });
    if (!state.unread.items.some((i) => i.id === entry.id)) unreadAdd(entry);
    let item = state.unread.items.find((i) => i.id === entry.id);
    // A plain quiet reply is not in the list until it is flagged.
    if (!item) state.unread.items.push(item = { id: entry.id, ts: entry.ts, preview: firstLine(entry.text).slice(0, 120), sticky: true, reasons: ['quiet'], attention: null });
    item.attention = s;
    if (!item.reasons.includes('attention')) item.reasons.push('attention');
    item.sticky = true;
    unreadChanged();
  }
  // ---- pins (server/pins.js, same rules) ----------------------------------------------------------
  // the owner's pins and the PM's: a PM reply or an owner message, newest pin first. A pin keeps a short copy of the message.
  const pinsView = () => ({ items: state.pins.items, count: state.pins.items.length });
  const pinsChanged = () => broadcast({ type: 'pm.pins', pins: pinsView() });
  // The message with this id, from the tail of the transcript (the server looks in the last 5000 lines), or null.
  const entryById = (id) => state.transcript.slice(-5000).find((e) => e.id === id) || null;
  // The first line of the text (160 characters at most), or "Picture" / "File: name" for a message with no text.
  function pinPreview(e) {
    const line = firstLine(e.text).slice(0, 160);
    if (line) return line;
    if (Array.isArray(e.images) && e.images.length) return 'Picture';
    if (Array.isArray(e.files) && e.files.length) return 'File: ' + e.files[0].name;
    return '';
  }
  // Pins a PM reply or an owner message. Pinning one that is already pinned moves it to the top, and keeps its summary unless
  // a new one is given. Returns the list.
  function pinEntry(entry, { summary = null, by = 'owner' } = {}) {
    if (entry.role !== 'pm' && entry.role !== 'owner') throw Object.assign(new Error('only messages can be pinned'), { code: 400 });
    const prev = state.pins.items.find((i) => i.id === entry.id);
    const item = {
      id: entry.id, ts: entry.ts, role: entry.role, preview: pinPreview(entry),
      text: String(entry.text || '').slice(0, 4000),
      images: Array.isArray(entry.images) ? entry.images.length : 0,
      files: Array.isArray(entry.files) ? entry.files.map((f) => f.name) : [],
      summary: summary || (prev ? prev.summary : null), by, pinnedAt: now(),
    };
    state.pins.items = [item, ...state.pins.items.filter((i) => i.id !== entry.id)].slice(0, 200);
    pinsChanged();
    return pinsView();
  }
  // Removes a pin. An unknown id changes nothing. Returns the list.
  function unpinEntry(id) {
    const before = state.pins.items.length;
    state.pins.items = state.pins.items.filter((i) => i.id !== id);
    if (state.pins.items.length !== before) pinsChanged();
    return pinsView();
  }
  // The PM pins its own reply (the pin_message tool). The mock settles it at once: in a running turn that is the turn's last
  // PM reply, otherwise a new reply is added and pinned. The server waits for the turn to end instead.
  function pinMessage(summary) {
    const s = String(summary || '').trim();
    if (!s) throw Object.assign(new Error('summary is empty'), { code: 400 });
    if (s.length > 200) throw Object.assign(new Error('summary is longer than 200 characters'), { code: 400 });
    let entry = null;
    if (state.pm.status === 'thinking') {
      const lastOwner = state.transcript.map((e) => e.role).lastIndexOf('owner');
      entry = state.transcript.slice(lastOwner + 1).filter((e) => e.role === 'pm').at(-1) || null;
    }
    if (!entry) entry = pushEntry('pm', s, { pinned: true });
    pinEntry(entry, { summary: s, by: 'pm' });
    return { ok: true };
  }
  const touch = (a, patch) => {
    Object.assign(a, patch, { updatedAt: now() });
    broadcast({ type: 'agent.update', agent: ownerView(a) });
    return a;
  };
  // A stopped or removed agent loses its tab in the saved list, as the real server does (see server/index.js).
  const dropAgentTab = (id) => {
    if (!state.tabs) return;
    const keep = state.tabs.filter((t) => !(t.kind === 'agent' && t.id === id));
    if (keep.length === state.tabs.length) return;
    state.tabs = keep;
    broadcast({ type: 'tabs', tabs: state.tabs });
  };
  const findAgent = (k) => {
    const a = state.agents.find((x) => x.id === k || x.name === k);
    if (!a) throw Object.assign(new Error('unknown agent: ' + k), { code: 400 });
    return a;
  };
  const findProject = (k) => {
    const p = state.projects.find((x) => x.path === k || x.name.toLowerCase() === String(k).toLowerCase());
    if (!p) throw Object.assign(new Error('unknown project: ' + k), { code: 400 });
    return p;
  };

  // Stores a picture and returns its id. The server does the same: an id like img-<12 hex>. original stays null until
  // the page (or a test, see setPictureOriginal) sends one; a pruned picture takes its original with it.
  function storePicture({ type, data, thumb, name }) {
    const id = 'img-' + hex(6);
    pictures.set(id, { id, type, data, thumb: thumb || data, name: name || 'picture', bytes: Buffer.from(data, 'base64').length, original: null });
    return id;
  }
  // Files, like the server keeps them: the name made safe, the type from the upload (or octet-stream), and the bytes.
  // A file is listed only once done. An upload from the owner is { from: 'owner' }; one the PM sends is { from: 'pm' }.
  const files = new Map();
  let fileChunkFail = null;   // one chunk request that fails with a given status and message
  // The file name the server keeps: slashes become underscores, control characters go, no leading dot.
  function safeName(name) {
    let s = String(name || '').replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (s.startsWith('.')) s = '_' + s.slice(1);
    return s && s !== '.' && s !== '..' ? s.slice(0, 150) : 'file';
  }
  const fileType = (t) => { const s = String(t || '').toLowerCase(); return FILE_TYPE.test(s) ? s : 'application/octet-stream'; };
  // What the transcript and the upload answers carry: { id, name, type, bytes }.
  const fileMeta = (f) => ({ id: f.id, name: f.name, type: f.type, bytes: f.bytes });
  // The PM sends the owner a file from disk, as the send_file tool does: a stored file and a PM entry with its chip. Shown, so
  // voice does not speak it.
  function pmShareFile({ name, type, data, caption }) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    const f = { id: 'file-' + hex(6), name: safeName(name), type: fileType(type), bytes: buf.length, from: 'pm', done: true, received: buf.length, buf };
    files.set(f.id, f);
    return pushEntry('pm', caption || '', { files: [fileMeta(f)], shown: true });
  }

  // Mock PM: shows "thinking", then echoes after 500 ms. A message with "show me" gets a picture back, as the
  // PM's show_image tool would send one; pmShowImage() does the same on demand. Files ride along as { id, name, type, bytes }.
  // docId (or null): the doc whose chat the owner sent it from. The entries carry it, as the server's do.
  function pmSend(text, source, pics, atts, docId) {
    const n = (pics || []).length;
    const k = (atts || []).length;
    const tag = docId ? { docId } : {};
    seen.pmSends.push({ text, source, images: (pics || []).map((p) => p.id), ...(k ? { files: atts.map((f) => f.id) } : {}) });
    unreadAutoOnReply();
    pushEntry('owner', text, { source: source || 'typed', ...(n ? { images: pics } : {}), ...(k ? { files: atts } : {}), ...(liveOwnerTag ? { tag: liveOwnerTag } : {}), ...tag });
    setPm({ status: 'thinking' });
    setTimeout(() => {
      const what = n ? `${n} picture${n === 1 ? '' : 's'}` : `${k} file${k === 1 ? '' : 's'}`;
      const reply = 'echo: ' + (text || what);
      broadcast({ type: 'pm.partial', turnId: 't1', text: reply, docId: docId || null });
      pushEntry('pm', reply, tag);
      if (/show me/i.test(text)) pmShowImage('Here is the picture you asked for.');
      setPm({ status: 'idle' });
    }, 500);
  }
  // The PM shows the owner a picture: a PM entry with images [{ id, type }] and an optional caption. As the server does, it carries
  // the doc the owner has open on his device (the last doc view the page reported), so that doc's chat shows it.
  function pmShowImage(caption) {
    const id = storePicture({ type: 'image/png', data: gradientPng(360, 240, 120), name: 'sample.png' });
    const tag = reportedView ? { docId: reportedView.docId } : {};
    return pushEntry('pm', caption || '', { images: [{ id, type: 'image/png' }], shown: true, ...tag });
  }

  // ---- a doc's links area and linked folders (the server's routes, answered here) ------------------------------------
  // The links area of a doc: the pictures in its chat entries, the links in the owner's messages from its chat, and its folders.
  // Folders are kept per doc. A path must be a full path (starting with /); a path with "missing" in it is not there. A folder
  // holds three pictures (FOLDER_PICS); "broken.png" answers with an error, so the gallery can show that it failed.
  const docFolders = new Map();    // doc id -> [{ id, label, path }]
  const FOLDER_PICS = [{ name: 'beach.png', hue: 30 }, { name: 'hills/sunset.png', hue: 200 }, { name: 'broken.png', hue: 0 }];
  const folderPicData = new Map(FOLDER_PICS.map((x) => [x.name, gradientPng(120, 80, x.hue)]));
  function docLinks(docId) {
    const images = [];
    const links = [];
    for (const e of state.transcript) {
      if (e.docId !== docId) continue;
      for (const p of Array.isArray(e.images) ? e.images : []) images.push({ id: p.id, ts: e.ts });
      if (e.role === 'owner') for (const u of String(e.text || '').match(/https?:\/\/\S+/g) || []) links.push({ url: u, ts: e.ts });
    }
    const folders = (docFolders.get(docId) || []).map((f) => ({ id: f.id, label: f.label, path: f.path }));
    return { images, links, folders };
  }
  function folderOf(docId, fid) {
    const f = (docFolders.get(docId) || []).find((x) => x.id === fid);
    if (!f) throw Object.assign(new Error('folder not found'), { code: 404 });
    return f;
  }

  // ---- shared docs (server/docs.js, the real module) ----------------------------------------------
  // Runs on a temp folder (removed when the process exits). Its bus events go out on /ws like the real backend's, and
  // the PM's digest is recorded in seen.docEvents instead of being sent to a PM. Exports run a wrapper that starts the
  // wrappit test stub, so nothing reaches the real wrappit.
  const docHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mock-home-'));
  process.once('exit', () => { try { fs.rmSync(docHome, { recursive: true, force: true }); } catch { /* gone */ } });
  const wrappitBin = path.join(docHome, 'wrappit-wrapper');
  fs.writeFileSync(wrappitBin, `#!/bin/sh\nexec "${process.execPath}" "${WRAPPIT_STUB}" "$@"\n`, { mode: 0o755 });
  const docBus = new EventEmitter();
  docBus.on('doc.update', (ev) => broadcast({ type: 'doc.update', ...ev }));
  docBus.on('doc.list', (l) => broadcast({ type: 'doc.list', docs: l.docs }));
  docBus.on('focus', ({ agentId, popout, docId, page }) => broadcast({ type: 'focus', agentId, popout, docId, page }));
  docBus.on('pm.questions', (q) => broadcast({ type: 'pm.questions', questions: q }));
  const questions = questionsModule.create({
    config: { home: docHome },
    bus: docBus,
    store,
    log: () => {},
  });
  docBus.on('recording.request', (ev) => broadcast({ type: 'recording.request', ...ev }));
  docBus.on('recording.stop', (ev) => broadcast({ type: 'recording.stop', ...ev }));
  docBus.on('recording.state', (ev) => broadcast({ type: 'recording.state', ...ev }));
  let recChunkFail = null;
  const recordings = recordingsModule.create({
    config: { home: docHome },
    bus: docBus,
    files: {
      importLocal: (srcPath, opts = {}) => {
        const buf = fs.readFileSync(srcPath);
        const id = 'file-' + hex(6);
        const name = safeName(opts.name || path.basename(srcPath));
        const type = opts.type || 'video/mp4';
        const storedPath = path.join(docHome, `${id}-${name}`);
        fs.copyFileSync(srcPath, storedPath);
        const f = { id, name, type, bytes: buf.length, from: 'pm', done: true, received: buf.length, buf, path: storedPath };
        files.set(id, f);
        return { id, name, type, bytes: buf.length };
      },
      read: (id) => {
        const f = files.get(id);
        return f ? { id: f.id, name: f.name, type: f.type, bytes: f.bytes, path: f.path || null } : null;
      },
    },
    pm: {
      addRecording: ({ file, text, durationSec, recovered }) => {
        const entry = {
          id: 'e-' + hex(4),
          ts: now(),
          role: 'pm',
          text: String(text || 'Screen recording'),
          files: [{ id: file.id, name: file.name, type: file.type, bytes: file.bytes }],
          shown: true,
          recording: { durationSec: Number(durationSec) || 0, recovered: !!recovered },
        };
        state.transcript.push(entry);
        broadcast({ type: 'pm.entry', entry });
        return entry;
      },
    },
    log: () => {},
  }, { sweepMs: 0 });
  const docs = docsModule.create({
    config: { home: docHome, env: { ANVIL_WRAPPIT_BIN: wrappitBin, ANVIL_DOCS_DIGEST_MS: '300' } },
    bus: docBus,
    store,
    // The saved tabs, as server/tabs.js keeps them here: get gives a copy (or null), and set saves the list and tells every page.
    tabs: {
      get: () => (state.tabs ? JSON.parse(JSON.stringify(state.tabs)) : null),
      set: (list) => { state.tabs = list; broadcast({ type: 'tabs', tabs: list }); return list; },
    },
    settings: { get: () => ({ pm: { autoEvents: true } }) },
    pm: { injectEvent: (text) => seen.docEvents.push(text) },
    // The folders a doc has linked, as doclinks.js answers (the folder block's check on save).
    doclinks: { linkedFolder: (docId, fid) => (docFolders.get(docId) || []).find((f) => f.id === fid) || null },
    log: () => {},
  });

  // ---- Studio modes (server/studio/routes.mjs, the real module) ----------------------------------------
  // Its own data folder, so the workspace, uploads and preview key are the test's own. Its studio.* events go out on /ws as
  // server/index.js sends them. The mode the PM is told comes from the last studio view the page reported.
  const studioHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mock-studio-'));
  process.once('exit', () => { try { fs.rmSync(studioHome, { recursive: true, force: true }); } catch { /* gone */ } });
  const studioBus = new EventEmitter();
  studioBus.on('studio.state', (st) => broadcast({ type: 'studio.state', state: st }));
  studioBus.on('studio.mode', ({ mode }) => broadcast({ type: 'studio.mode', mode }));
  studioBus.on('studio.ui', ({ pane, open }) => broadcast({ type: 'studio.ui', pane, open }));
  studioBus.on('studio.key', () => broadcast({ type: 'studio.key' }));
  // Image mode: a question for whichever page is open, as server/index.js sends it.
  studioBus.on('studio.image_op', ({ id, op, args }) => broadcast({ type: 'studio.image_op', id, op, args }));
  const studioPresence = presenceModule.create({});
  let studioView = null;
  const studioReady = import('../../server/studio/routes.mjs').then((mod) => mod.createStudio({
    home: studioHome,
    bus: studioBus,
    clients: () => ctlSockets.size,
    mode: () => (studioView ? studioView.mode : null),
    // chat_show_media: the picture is noted as the PM's, as pmShowImage would.
    pm: () => ({ showImage: async (file, caption) => { seen.studioShown.push({ file, caption }); }, sendFile: async (file, caption) => { seen.studioShown.push({ file, caption }); } }),
  }));
  seen.studioShown = [];

  // ---- Iteration Viewer (server/iterations.js, the real module): its own store, and a picture folder the test fills (iterRoot).
  const iterHome = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mock-iter-'));
  const iterRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mock-iter-pics-'));
  process.once('exit', () => { for (const d of [iterHome, iterRoot]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } } });
  const iterBus = new EventEmitter();
  iterBus.on('iterations.show', ({ id }) => broadcast({ type: 'iterations.show', id }));
  // The folders it may read: the server's ANVIL_ITERATION_ROOTS when that is set (the screenshot run uses the real review folders), else the test's own.
  const iterRoots = process.env.ANVIL_ITERATION_ROOTS ? process.env.ANVIL_ITERATION_ROOTS.split(':') : [iterRoot];
  const iterations = require('../../server/iterations.js').create({ config: { home: iterHome, iterationRoots: iterRoots }, bus: iterBus, log: () => {} });

  // ---- guest share (server/guest.js answers these routes; in memory here, so the UI tests need no invite store) -------
  // An invite and a note as the server keeps them: the token only as a hash, the note's status pending until the owner decides.
  // The Wrappit pages are the ones the doc tree links, as the wrappit list gives them; the tests seed them (setGuestPages).
  const guest = { invites: [], notes: [], pages: [], activity: [] };
  const GUEST_BASE = 'http://127.0.0.1:11461/g/';
  const GUEST_MAX_DAYS = 30;
  // The ids of a doc and every doc below it (the tree an invite gives), from the docs the real module lists.
  const guestTree = (root) => {
    const ids = new Set([root]);
    for (let grew = true; grew;) {
      grew = false;
      for (const d of docs.list()) {
        if (d.parent && ids.has(d.parent) && !ids.has(d.id)) { ids.add(d.id); grew = true; }
      }
    }
    return ids;
  };
  const inviteStatus = (inv) => (inv.revoked ? 'revoked' : Date.parse(inv.expires) <= Date.now() ? 'expired' : 'active');
  // The pace limits an invite starts with, and the hard ceiling each one may be set to (guest.js keeps to the same numbers).
  const GUEST_LIMITS = {
    notesPerMin: { def: 6, max: 20 }, notesPerHour: { def: 30, max: 200 }, notesPerDay: { def: 100, max: 500 }, dictatedPerDay: { def: 20, max: 100 }, maxPending: { def: 50, max: 100 },
    // The guest chat limits (addendum 3): a floor and a ceiling each. Chat itself is a switch (limits.chatEnabled), off at first.
    chatPerHour: { def: 12, min: 0, max: 60 }, chatPerDay: { def: 30, min: 0, max: 200 }, chatMaxChars: { def: 1000, min: 1, max: 2000 }, chatCooldownSec: { def: 5, min: 2, max: 120 },
  };
  const defaultLimits = () => ({ ...Object.fromEntries(Object.entries(GUEST_LIMITS).map(([k, v]) => [k, v.def])), chatEnabled: false });
  // The local day as YYYY-MM-DD (the server keeps a guest's day counts by its local day).
  const localDay = () => { const d = new Date(); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
  const inviteView = (inv) => {
    const mine = guest.notes.filter((n) => n.invite === inv.id);
    return {
      id: inv.id, name: inv.name, doc: inv.doc, created: inv.created, expires: inv.expires, revoked: inv.revoked, lastUsed: inv.lastUsed,
      status: inviteStatus(inv), notes: { pending: mine.filter((n) => n.status === 'pending').length, total: mine.length },
      paused: inv.paused, limits: { ...inv.limits }, usage: JSON.parse(JSON.stringify(inv.usage)),
    };
  };
  const noteView = (n) => ({ ...n });
  // The counts the server sends: the pending notes, the unseen ones, and the unseen ones of each doc.
  const guestAttention = () => {
    const pending = guest.notes.filter((n) => n.status === 'pending');
    const unseen = pending.filter((n) => !n.seen);
    const docCounts = {};
    for (const n of unseen) docCounts[n.doc] = (docCounts[n.doc] || 0) + 1;
    return { pending: pending.length, unseen: unseen.length, docs: docCounts };
  };
  const guestChanged = () => broadcast({ type: 'guest.notes', ...guestAttention() });
  // The guest routes. Returns true when one of them answered (send has written the response).
  async function guestRoute(m, p, body, url, send) {
    let g;
    if (m === 'GET' && p === '/api/guest/attention') { send(200, guestAttention()); return true; }
    if (m === 'GET' && p === '/api/guest/invites') {
      const doc = url.searchParams.get('doc') || '';
      send(200, { invites: guest.invites.filter((i) => i.doc === doc).map(inviteView) });
      return true;
    }
    if (m === 'POST' && p === '/api/guest/invites') {
      const name = String(body.name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
      if (!name) throw Object.assign(new Error('Give the friend a name.'), { code: 400 });
      if (!docs.hasDoc(body.doc)) throw Object.assign(new Error('That doc is not there.'), { code: 404 });
      const days = body.days === undefined ? 7 : Number(body.days);
      if (!Number.isInteger(days) || days < 1 || days > GUEST_MAX_DAYS) throw Object.assign(new Error('The link works for 1 to 30 days.'), { code: 400 });
      const token = crypto.randomBytes(32).toString('base64url');
      const inv = {
        id: 'inv-' + hex(4), name, doc: body.doc, created: now(), expires: new Date(Date.now() + days * 86400000).toISOString(),
        revoked: null, lastUsed: null, hash: crypto.createHash('sha256').update(token).digest('hex'),
        paused: false, limits: defaultLimits(),
        usage: { notes: 0, dictated: 0, today: { date: localDay(), notes: 0, dictated: 0 }, lastNoteAt: null, lastSeenAt: null, chat: { messages: 0, today: { date: localDay(), messages: 0 }, lastChatAt: null } },
      };
      guest.invites.push(inv);
      send(201, { invite: inviteView(inv), token, link: GUEST_BASE + '#t=' + token });
      return true;
    }
    // the owner changes an invite: paused (a boolean) and/or limits (any of the five, each clamped to 0..its ceiling).
    if (m === 'POST' && (g = /^\/api\/guest\/invites\/([^/]+)\/update$/.exec(p))) {
      const inv = guest.invites.find((i) => i.id === decodeURIComponent(g[1]));
      if (!inv) throw Object.assign(new Error('no such invite'), { code: 404 });
      if (body.paused !== undefined) {
        if (typeof body.paused !== 'boolean') throw Object.assign(new Error('paused must be true or false'), { code: 400 });
        inv.paused = body.paused;
      }
      if (body.limits !== undefined) {
        if (!body.limits || typeof body.limits !== 'object' || Array.isArray(body.limits)) throw Object.assign(new Error('limits must be an object'), { code: 400 });
        for (const [k, v] of Object.entries(body.limits)) {
          if (k === 'chatEnabled') {
            if (typeof v !== 'boolean') throw Object.assign(new Error('chatEnabled must be true or false'), { code: 400 });
            inv.limits.chatEnabled = v;
            continue;
          }
          if (!(k in GUEST_LIMITS)) throw Object.assign(new Error('no such limit: ' + k), { code: 400 });
          const n = Math.trunc(Number(v));
          if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error(k + ' must be a whole number, 0 or more'), { code: 400 });
          const lo = GUEST_LIMITS[k].min ?? 0;
          inv.limits[k] = Math.min(GUEST_LIMITS[k].max, Math.max(lo, n));
        }
      }
      send(200, { invite: inviteView(inv) });
      return true;
    }
    if (m === 'POST' && (g = /^\/api\/guest\/invites\/([^/]+)\/revoke$/.exec(p))) {
      const inv = guest.invites.find((i) => i.id === decodeURIComponent(g[1]));
      if (!inv) throw Object.assign(new Error('no such invite'), { code: 404 });
      if (!inv.revoked) inv.revoked = now();
      guestChanged();
      send(200, { invite: inviteView(inv) });
      return true;
    }
    if (m === 'GET' && p === '/api/guest/notes') {
      const root = url.searchParams.get('doc') || '';
      const status = url.searchParams.get('status') || '';
      const tree = guestTree(root);
      const notes = guest.notes.filter((n) => (tree.has(n.doc) || guest.invites.some((i) => i.id === n.invite && i.doc === root))
        && (!status || n.status === status));
      send(200, { notes: notes.map(noteView) });
      return true;
    }
    if (m === 'POST' && p === '/api/guest/notes/seen') {
      const tree = guestTree(body.doc);
      for (const n of guest.notes) if (tree.has(n.doc)) n.seen = true;
      guestChanged();
      send(200, guestAttention());
      return true;
    }
    if (m === 'POST' && (g = /^\/api\/guest\/notes\/([^/]+)\/(approve|reject)$/.exec(p))) {
      const n = guest.notes.find((x) => x.id === decodeURIComponent(g[1]));
      if (!n || n.status !== 'pending') throw Object.assign(new Error('That note is not waiting any more.'), { code: 404 });
      if (g[2] === 'reject') {
        n.status = 'rejected';
        n.resolved = { as: 'reject', at: now(), text: null };
        seen.guestDecisions.push({ id: n.id, as: 'reject' });
        guestChanged();
        send(200, { note: noteView(n) });
        return true;
      }
      const as = body.as;
      if (as !== 'comment' && as !== 'block') throw Object.assign(new Error('as must be comment or block'), { code: 400 });
      const text = body.text === undefined ? n.text : String(body.text).trim();
      if (!text || text.length > 1000) throw Object.assign(new Error('The note needs 1 to 1000 characters.'), { code: 400 });
      // The real module writes the note into the doc (applyGuestNote); until it is there the mock only records the decision.
      let ref = null;
      if (typeof docs.applyGuestNote === 'function') ref = await docs.applyGuestNote(n.doc, { blockId: n.block, quote: n.quote, text, guest: n.guest, as });
      n.status = 'approved';
      n.resolved = { as: body.text === undefined ? as : 'edit_' + as, at: now(), text };
      seen.guestDecisions.push({ id: n.id, as, edited: body.text !== undefined, text });
      guestChanged();
      send(200, { note: noteView(n), ref });
      return true;
    }
    if (m === 'GET' && p === '/api/guest/activity') {
      const root = url.searchParams.get('doc') || '';
      const tree = guestTree(root);
      const activity = guest.activity.filter((a) => tree.has(a.doc) || guest.invites.some((i) => i.id === a.invite && i.doc === root));
      send(200, { activity: activity.map((a) => ({ ...a })) });
      return true;
    }
    if (m === 'GET' && p === '/api/guest/pages') {
      send(200, { pages: guest.pages.map((x) => ({ ...x })) });
      return true;
    }
    if (m === 'POST' && p === '/api/guest/pages/share') {
      if (body.confirm !== true) throw Object.assign(new Error('Say confirm to share a page.'), { code: 400 });
      const pg = guest.pages.find((x) => x.name && x.name === body.name && x.kind !== 'owner');
      if (!pg) throw Object.assign(new Error('That page is not linked in this doc.'), { code: 404 });
      const token = crypto.randomBytes(16).toString('base64url');
      pg.shared = true;
      pg.url = `https://pages.wrappit.dev/${token}/`;
      seen.guestShares.push({ name: pg.name, doc: body.doc });
      guestChanged();
      send(200, { name: pg.name, url: pg.url });
      return true;
    }
    return false;
  }

  // ---- first run (GET /api/setup and its connect, models, key, permission and done routes) ------------
  // The list is the real one (server/carrier-defs.js), with every CLI installed. A sign-in shows the terminal of an agent of the
  // mock and is done on the second poll. Nothing here logs in to a real account; test/e2e/setup.test.js runs the real server too.
  const PERM_META = [
    { id: 'projectFolders', label: 'Project folders', kind: 'folders', explain: 'The folders the agent may read and change. Empty means only the default projects folder.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'runCommands', label: 'Run commands', kind: 'choice', options: [{ value: 'on', label: 'On' }, { value: 'ask', label: 'Ask first' }, { value: 'off', label: 'Off' }], explain: 'The agent can run shell commands as the user Anvil runs as. Ask first stops risky ones (delete, install, system changes).', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'startAgents', label: 'Start coding agents', kind: 'choice', options: [{ value: 'on', label: 'On' }, { value: 'ask-edits', label: 'Ask before edits' }, { value: 'off', label: 'Off' }], explain: 'The PM can start coding agents in your projects.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'readOutside', label: 'Read outside project folders', kind: 'bool', explain: 'Read anywhere else in your home folder. Secret folders are always blocked.', enforced: { claude: true, codex: 'Codex cannot limit reads outside its sandbox folders in this mode.', agy: true, opencode: true, muse: true } },
    { id: 'internet', label: 'Internet access for agents', kind: 'bool', explain: 'Web search and fetch for the agents.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'gitCommit', label: 'Commit with git', kind: 'choice', options: [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }], explain: 'On: agents may commit and push in your projects. Off: they may do neither.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'desktop', label: 'Desktop control', kind: 'bool', explain: 'See the screen and move the mouse and keyboard. Linux X11 only.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: 'Muse has no desktop control hook in this build.' } },
    { id: 'sharedBrowser', label: 'Shared browser', kind: 'bool', explain: 'A browser the agent drives and you watch.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'voice', label: 'Microphone and voice', kind: 'bool', explain: 'Talk to the PM and hear its replies.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
    { id: 'outside', label: 'Guest page and outside access', kind: 'bool', explain: 'Let other people or devices reach Anvil.', enforced: { claude: true, codex: true, agy: true, opencode: true, muse: true } },
  ];
  const setupState = {
    done: setupDone,
    carriers: Object.entries(CARRIERS).map(([id, c]) => ({
      id, name: c.name, pays: c.pays, note: c.note, firstRun: c.firstRun, flow: c.flow, keyOption: !!c.key || c.flow === 'key', installed: true, connected: false,
      detail: c.flow === 'terminal' ? 'Not signed in' : '', installCmd: c.install || '', loginCmd: (c.login || []).join(' '), statusCmd: (c.status || []).join(' '),
    })),
    values: { projectFolders: [], runCommands: 'ask', startAgents: 'ask-edits', readOutside: false, internet: true, gitCommit: 'off', desktop: false, sharedBrowser: false, voice: false, outside: false },
    polls: 0, // of the sign-in going on
  };
  seen.setupConnects = [];
  seen.setupKeys = [];
  seen.setupPerms = [];
  seen.setupDone = [];
  const setupView = () => ({
    done: setupState.done, carriers: setupState.carriers.map((c) => ({ ...c })),
    permissions: { values: { ...setupState.values, projectFolders: [...setupState.values.projectFolders] }, meta: PERM_META },
  });
  const setupConnect = (c) => { c.connected = true; c.detail = 'Signed in'; };
  // The first-run routes; returns true when it answered.
  async function setupRoute(m, p, body, send) {
    let x;
    if (m === 'GET' && p === '/api/setup') { send(200, setupView()); return true; }
    if (m === 'PUT' && p === '/api/setup/permissions') {
      // A test can make the next save refused with a given reason (seen.setupPermsError), as the real server may do.
      if (seen.setupPermsError) throw Object.assign(new Error(seen.setupPermsError), { code: 400 });
      const v = body.values || {};
      if (!['on', 'ask', 'off'].includes(v.runCommands)) throw Object.assign(new Error('runCommands must be on, ask or off'), { code: 400 });
      for (const k of Object.keys(setupState.values)) if (k in v) setupState.values[k] = v[k];
      seen.setupPerms.push({ ...v });
      send(200, { values: { ...setupState.values } });
      return true;
    }
    if (m === 'POST' && p === '/api/setup/done') {
      if (!setupState.carriers.some((c) => c.connected && c.flow === 'terminal')) throw Object.assign(new Error('Log in to at least one agent first.'), { code: 400 });
      seen.setupDone.push(body.pmModel || null);
      if (body.pmModel) state.settings.pm.model = body.pmModel;
      setupState.done = true;
      send(200, { done: true });
      return true;
    }
    if ((x = /^\/api\/setup\/key\/([^/]+)$/.exec(p)) && m === 'POST') {
      const c = setupState.carriers.find((k) => k.id === decodeURIComponent(x[1]));
      if (!c) throw Object.assign(new Error('unknown agent'), { code: 404 });
      if (typeof body.key !== 'string' || !body.key.trim()) throw Object.assign(new Error('Paste the key first.'), { code: 400 });
      seen.setupKeys.push({ carrier: c.id, key: body.key });
      setupConnect(c);
      const fingerprint = 'sha256:' + crypto.createHash('sha256').update(body.key).digest('hex').slice(0, 12);
      send(200, { saved: true, fingerprint });
      return true;
    }
    if (m === 'GET' && p === '/api/setup/models') {
      const groups = setupState.carriers.filter((c) => c.connected && c.flow === 'terminal').map((c) => ({
        carrier: c.id, name: c.name, listed: false, note: "Anvil's own list, not checked against your account.", prefer: CARRIERS[c.id].models.prefer || null,
        models: PM_MODELS.filter((id) => carrierOf(id) === c.id).map((id) => ({ id, label: '' })),
      }));
      send(200, { groups });
      return true;
    }
    if ((x = /^\/api\/setup\/connect\/([^/]+)(\/close)?$/.exec(p))) {
      const c = setupState.carriers.find((k) => k.id === decodeURIComponent(x[1]));
      const agentId = state.agents.find((a) => a.mode === 'headed').id;
      if (x[2]) { send(200, { closed: true }); return true; }
      if (m === 'POST') { setupState.polls = 0; seen.setupConnects.push(c.id); send(200, { agentId }); return true; }
      if (++setupState.polls < 2) { send(200, { stage: 'login', message: `Sign in to ${c.name} in the terminal below.`, agentId }); return true; }
      setupConnect(c);
      send(200, { stage: 'done', message: `Signed in to ${c.name}.`, agentId });
      return true;
    }
    return false;
  }

  // ---- HTTP ------------------------------------------------------------------------------------
  const authed = (req, url) => (req.headers.authorization || '') === 'Bearer ' + token || url.searchParams.get('token') === token;

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/api/health') return send(200, { ok: true, version: 'mock', build: buildNow, owner: { name: ownerNow, label: ownerNow } });
    // The Studio preview takes no token: the key in its path opens it (server/index.js does the same).
    const studio = await studioReady;
    if (studio.isView(url.pathname)) return studio.serveView(req, res);
    if (!authed(req, url)) return send(401, { error: 'unauthorized' });
    let body = {};
    if (req.method === 'POST' && url.pathname === '/api/studio/upload') {
      // A Studio upload is the raw file, as the gateway passes it on.
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = { buf: Buffer.concat(chunks) };
      seen.posts.push({ method: req.method, path: url.pathname, body: { bytes: body.buf.length } });
    } else if (req.method === 'POST' && /^\/api\/docs\/[^/]+\/video$/.test(url.pathname)) {
      // A video is the file itself, as the gateway passes it on: its bytes, and the type from its Content-Type (not JSON).
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = { type: String(req.headers['content-type'] || '').split(';')[0].trim(), buf: Buffer.concat(chunks) };
      seen.posts.push({ method: req.method, path: url.pathname, body: { type: body.type, bytes: body.buf.length } });
    } else if (req.method === 'POST' && /^\/api\/recordings\/[^/]+\/chunk$/.test(url.pathname)) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = { type: String(req.headers['content-type'] || '').split(';')[0].trim(), buf: Buffer.concat(chunks) };
      seen.posts.push({ method: req.method, path: url.pathname, body: { type: body.type, bytes: body.buf.length } });
    } else if (req.method === 'POST' || req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}; } catch { return send(400, { error: 'bad json' }); }
      // Image mode's answers and commits carry layer PNGs: only their label and size are noted.
      seen.posts.push({ method: req.method, path: url.pathname, body: /^\/api\/studio\/image\//.test(url.pathname) ? { label: body.label, error: body.error, id: body.id } : /^\/api\/setup\/key\//.test(url.pathname) ? {} : body });
    }
    const p = url.pathname;
    const m = req.method;
    let r, mm0;
    try {
      if (m === 'GET' && p === '/api/state') return send(200, publicState());
      // The Studio routes (server/index.js has them; the mock's one token is the owner's, so every change is by "you").
      // The Iteration Viewer's routes (server/index.js has them, the same paths and answers). The picture is streamed as it is.
      if (p.startsWith('/api/iterations')) {
        const hit = /^\/api\/iterations\/([^/]+)(\/image|\/remove|\/show)?$/.exec(p);
        const id = hit ? decodeURIComponent(hit[1]) : null;
        try {
          if (m === 'GET' && p === '/api/iterations') return send(200, iterations.list());
          if (m === 'POST' && p === '/api/iterations') return send(200, iterations.set(body));
          if (hit && m === 'GET' && !hit[2]) return send(200, iterations.detail(id));
          if (hit && m === 'POST' && hit[2] === '/remove') return send(200, iterations.remove(id));
          if (hit && m === 'POST' && hit[2] === '/show') return send(200, iterations.show(id));
          if (hit && hit[2] === '/image' && (m === 'GET' || m === 'HEAD')) {
            const pic = iterations.image(id, { ref: url.searchParams.get('ref') === '1', file: url.searchParams.get('file') });
            res.writeHead(200, pic.headers);
            if (m === 'HEAD') return res.end();
            return fs.createReadStream(pic.path).pipe(res);
          }
        } catch (e) {
          return send(e.status || 500, { error: e.message });
        }
      }
      if (p.startsWith('/api/studio/')) {
        try {
          if (m === 'GET' && p === '/api/studio/state') return send(200, studio.publicState());
          if (m === 'GET' && p === '/api/studio/actions') return send(200, studio.catalog());
          if (m === 'POST' && p === '/api/studio/action') return send(200, await studio.action(body.name, body.input, 'you'));
          if (m === 'POST' && p === '/api/studio/upload') return send(200, await studio.upload(url.searchParams.get('name'), body.buf, 'you'));
          // Image mode (the same routes as server/index.js): a layer's PNG, as data and as bytes, an upload as data, the page's
          // answer to a question, and its own edit (a 409 carries the current picture).
          let im;
          if (m === 'GET' && (im = /^\/api\/studio\/image\/data\/([a-f0-9]{24}\.png)$/.exec(p))) return send(200, studio.imageData(im[1]));
          if (m === 'GET' && (im = /^\/api\/studio\/image\/asset\/([^/]+)$/.exec(p))) return send(200, studio.imageAsset(decodeURIComponent(im[1])));
          if (m === 'GET' && (im = /^\/api\/studio\/img\/([a-f0-9]{24}\.png)$/.exec(p))) {
            const r = studio.imageRaw(im[1]);
            res.writeHead(r.status, r.headers);
            return fs.createReadStream(r.path).pipe(res);
          }
          if (m === 'GET' && (im = /^\/api\/studio\/3d\/asset\/([^/]+)$/.exec(p))) return send(200, studio.modelData(decodeURIComponent(im[1])));
          if (m === 'GET' && (im = /^\/api\/studio\/3d\/land\/([^/]+)$/.exec(p))) return send(200, studio.landData(decodeURIComponent(im[1])));
          if (m === 'GET' && (im = /^\/api\/studio\/3d\/land\/([^/]+)\/art$/.exec(p))) return send(200, studio.landArt(decodeURIComponent(im[1])));
          if (m === 'GET' && (im = /^\/api\/studio\/3d\/land\/([^/]+)\/model\/([^/]+)$/.exec(p))) return send(200, studio.landModel(decodeURIComponent(im[1]), decodeURIComponent(im[2])));
          if (m === 'POST' && p === '/api/studio/image/answer') return send(200, studio.imageAnswer(body));
          if (m === 'POST' && p === '/api/studio/image/commit') {
            const r = studio.imageCommit(body, 'you');
            return send(r.status, r.body);
          }
          if (m === 'GET' && p === '/api/studio/preview-key') return send(200, studio.previewPrefix());
          if (m === 'POST' && p === '/api/studio/preview-key/rotate') return send(200, studio.rotateKey());
          if (m === 'GET' && p === '/api/studio/export') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment; filename="index.html"' });
            return res.end(studio.exportHtml());
          }
        } catch (e) {
          return send(e.status || 500, { error: e.message });
        }
        return send(404, { error: 'not found: ' + m + ' ' + p });
      }
      if (m === 'GET' && p === '/api/web/embeddable') return send(200, await stream.embeddable(url.searchParams.get('url') || '', { lan: false, quick: url.searchParams.get('quick') === '1' }));
      if (m === 'GET' && p === '/api/projects') return send(200, state.projects.map(projectView));
      if (m === 'POST' && p === '/api/projects') {
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(body.name || '')) throw Object.assign(new Error('bad project name'), { code: 400 });
        const proj = { name: body.name, path: '/opt/' + body.name, wrappit: true, summary: body.description || '', agents: 0, lastWorked: now(), daysIdle: 0, sizeBytes: 4096, archived: false, todos: 0, notesBehind: 0 };
        state.projects.push(proj);
        state.projects.sort((a, b) => a.name.localeCompare(b.name));
        broadcast({ type: 'projects', projects: state.projects.map(projectView) });
        return send(200, projectView(proj));
      }
      if (m === 'POST' && p === '/api/projects/add') {
        if (!body.path || !body.path.startsWith('/')) throw Object.assign(new Error('not a directory: ' + body.path), { code: 400 });
        const proj = { name: body.path.split('/').filter(Boolean).pop(), path: body.path, wrappit: false, summary: '', agents: 0, lastWorked: null, daysIdle: null, sizeBytes: null, archived: false, todos: 0, notesBehind: 0 };
        state.projects.push(proj);
        state.projects.sort((a, b) => a.name.localeCompare(b.name));
        broadcast({ type: 'projects', projects: state.projects.map(projectView) });
        return send(200, projectView(proj));
      }
      if (m === 'POST' && p === '/api/projects/archive') {
        const proj = findProject(body.project);
        proj.archived = !!body.archived;
        seen.archives.push({ project: proj.name, archived: proj.archived });
        broadcastProjects();
        return send(200, projectView(proj));
      }
      if (m === 'GET' && p === '/api/projects/todos') {
        const proj = findProject(url.searchParams.get('project'));
        const all = url.searchParams.get('all') === '1';
        return send(200, (state.todos[proj.path] || []).filter((x) => all || x.state === 'open'));
      }
      if (m === 'POST' && p === '/api/projects/todos') {
        const proj = findProject(body.project);
        if (!body.text || !String(body.text).trim()) throw Object.assign(new Error('text is required'), { code: 400 });
        const list = (state.todos[proj.path] = state.todos[proj.path] || []);
        list.push({ id: Math.max(0, ...list.map((x) => x.id)) + 1, title: String(body.text).trim(), by: 'owner', added: now().slice(0, 10), state: 'open' });
        broadcastProjects();
        return send(200, list.filter((x) => x.state === 'open'));
      }
      if (m === 'POST' && (mm0 = /^\/api\/projects\/todos\/([^/]+)$/.exec(p))) {
        const proj = findProject(body.project);
        const list = state.todos[proj.path] || [];
        const item = list.find((x) => String(x.id) === decodeURIComponent(mm0[1]));
        if (!item) throw Object.assign(new Error('unknown to-do: ' + mm0[1]), { code: 400 });
        const next = { done: 'done', open: 'open', start: 'start', decline: 'declined' }[body.state];
        if (!next) throw Object.assign(new Error('bad state: ' + body.state), { code: 400 });
        item.state = next;
        seen.todoChanges.push({ project: proj.name, id: item.id, state: body.state });
        broadcastProjects();
        return send(200, list.filter((x) => x.state === 'open'));
      }
      if (m === 'PUT' && p === '/api/pm/model') {
        if (!ACCEPTED_PM_MODELS.includes(body.model)) throw Object.assign(new Error('unknown model: ' + body.model), { code: 400 });
        seen.modelPuts.push(body.model);
        // Like the real server: an effort sent with the model is saved with it; a model change without one clears the saved effort.
        const switched = body.model !== state.settings.pm.model;
        const effort = body.effort !== undefined ? body.effort || null : switched ? null : state.settings.pm.effort;
        // Like the real PM: the new model shows up in pm.status a moment later.
        setTimeout(() => {
          state.settings = deepMerge(state.settings, { pm: { model: body.model, effort } });
          broadcast({ type: 'settings', settings: state.settings });
          setPm({ model: body.model, effort: effortOf(body.model, effort) });
          pushEntry('system', 'Switched to ' + body.model + '.');
        }, 500);
        return send(200, state.settings);
      }
      if (m === 'PUT' && p === '/api/pm/effort') {
        if (body.effort === undefined) throw Object.assign(new Error('effort is required: low, medium, high, xhigh, max, or null for the default'), { code: 400 });
        const effort = body.effort || null;
        if (effort !== null && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) throw Object.assign(new Error('effort must be low, medium, high, xhigh or max'), { code: 400 });
        seen.effortPuts.push(effort);
        const model = state.settings.pm.model;
        setTimeout(() => {
          state.settings = deepMerge(state.settings, { pm: { effort } });
          broadcast({ type: 'settings', settings: state.settings });
          setPm({ effort: effortOf(model, effort) });
        }, 500);
        return send(200, { ok: true, effort: effortOf(model, effort) });
      }
      // The open tabs, shared by every device. A save goes to every open page as a 'tabs' message, the sender's too.
      if (m === 'GET' && p === '/api/tabs') return send(200, { tabs: state.tabs });
      if (m === 'PUT' && p === '/api/tabs') {
        seen.tabsPuts.push(body.tabs);
        state.tabs = body.tabs;
        broadcast({ type: 'tabs', tabs: state.tabs });
        return send(200, { tabs: state.tabs });
      }
      // The view the owner has open on this device. Kept for pmShowImage, as the server's presence (server/presence.js) keeps it.
      // A view with no kind, or an unknown one, is 400.
      if (m === 'POST' && p === '/api/view') {
        const v = body.view;
        if (!v || typeof v !== 'object' || !['doc', 'pm', 'agent', 'web', 'ppm', 'studio'].includes(v.kind)) throw Object.assign(new Error('kind must be one of doc, pm, agent, web, ppm, studio'), { code: 400 });
        // A studio view is checked by the server's own rules (a mode, and a short selected line).
        if (v.kind === 'studio') {
          try { studioPresence.set(v); } catch (e) { throw Object.assign(new Error(e.message), { code: 400 }); }
        }
        studioView = v.kind === 'studio' ? v : null;
        seen.views.push(v);
        reportedView = v.kind === 'doc' && typeof v.docId === 'string' ? v : null;
        // A project PM wakes when its tab is opened (server/index.js: the view wakes it).
        if (v.kind === 'ppm' && ppmListed().includes(v.project) && ppmStatusOf(v.project).state === 'asleep') ppmSet(v.project, { state: 'idle' });
        return send(200, { ok: true });
      }
      if (m === 'GET' && p === '/api/ppm') return send(200, ppmListed().map(ppmStatusOf));
      // A project PM's saved rows (server/ppm.js transcript): the newest ?tail= rows, 404 for a project with no project PM.
      const ppmTranscript = /^\/api\/ppm\/([^/]+)\/transcript$/.exec(p);
      if (m === 'GET' && ppmTranscript) {
        const project = decodeURIComponent(ppmTranscript[1]);
        if (!ppmListed().includes(project)) return send(404, { error: `no project PM for ${project}` });
        const tail = Number(url.searchParams.get('tail') || 500);
        return send(200, { project, entries: (ppmRows.get(project) || []).slice(-tail) });
      }
      if (m === 'GET' && p === '/api/projects/brief') {
        const proj = findProject(url.searchParams.get('project'));
        return send(200, { project: projectView(proj), brief: proj.summary, recentCommits: '' });
      }
      if (m === 'GET' && p === '/api/agents') {
        const q = url.searchParams.get('project');
        return send(200, (q ? state.agents.filter((a) => a.projectPath === findProject(q).path) : state.agents).map(ownerView));
      }
      const one = m === 'GET' && /^\/api\/agents\/([^/]+)$/.exec(p);
      if (one) return send(200, ownerView(findAgent(decodeURIComponent(one[1]))));
      if (m === 'POST' && p === '/api/agents') {
        const proj = findProject(body.project);
        const mode = body.mode || state.settings.agents.defaultMode;
        if (mode === 'headless' && !body.task) throw Object.assign(new Error('task required for headless agents'), { code: 400 });
        const n = 1 + state.agents.filter((a) => a.projectPath === proj.path).length;
        const a = {
          id: 'a-' + hex(3), name: body.name || `${proj.name}-${n}`, projectPath: proj.path, projectName: proj.name, mode,
          model: body.model || state.settings.agents.model, status: mode === 'headed' ? (body.task ? 'working' : 'waiting') : 'working',
          task: body.task || '', createdAt: now(), updatedAt: now(), sessionId: mode === 'headless' ? 'sess-' + hex(2) : null,
          tmuxSession: mode === 'headed' ? 'anvil-mock' : null, pid: null, lastMessage: '', attention: '', costUsd: null, exitCode: null,
          chat: null, chatSource: 'none',
        };
        state.agents.push(a);
        broadcast({ type: 'agent.update', agent: ownerView(a) });
        if (mode === 'headless') setTimeout(() => touch(a, { status: 'done', lastMessage: 'Did: ' + a.task, costUsd: 0.01 }), 1500);
        return send(200, a);
      }
      // The chat errors are the backend's: a chat that does not exist is a 400 (chat-owner.js resolveChat).
      const chatErr = (fn) => { try { return fn(); } catch (e) { throw Object.assign(new Error(e.message), { code: e.status || 500 }); } };
      let cm;
      if (m === 'POST' && (cm = /^\/api\/agents\/([^/]+)\/chat$/.exec(p))) {
        const a = findAgent(decodeURIComponent(cm[1]));
        a.chat = chatErr(() => chatOwner.resolveChat(body.chat, docs, pilot()));
        a.chatSource = 'explicit';
        return send(200, ownerView(touch(a, {})));
      }
      if (m === 'POST' && p === '/api/projects/chat') {
        const proj = findProject(body.project);
        const key = chatErr(() => chatOwner.resolveChat(body.chat, docs, pilot()));
        state.projectChats = { ...(state.projectChats || {}), [proj.name]: key };
        broadcastProjects();
        return send(200, { ok: true, project: proj.name, chat: key });
      }
      let mm;
      if ((mm = /^\/api\/agents\/([^/]+)\/(send|stop|promote|show|read)$/.exec(p))) {
        const a = findAgent(decodeURIComponent(mm[1]));
        const act = mm[2];
        if (m === 'GET' && act === 'read') {
          const screen = a.mode === 'headless'
            ? `tool: Read\ntool: Edit\n${a.lastMessage || 'Working...'}\n`
            : `$ claude\nfake-claude ready\n> ${a.task}\n`;
          return send(200, { agent: a, screen });
        }
        if (m === 'POST') {
          if (act === 'send') {
            if (a.mode === 'headless' && a.status === 'working') throw Object.assign(new Error('agent is working'), { code: 400 });
            touch(a, { status: 'working' });
            setTimeout(() => touch(a, { status: a.mode === 'headless' ? 'done' : 'waiting', lastMessage: 'fake reply: ' + body.text }), 800);
            return send(200, a);
          }
          if (act === 'stop') {
            const stopped = touch(a, { status: 'stopped' });
            dropAgentTab(a.id);
            return send(200, stopped);
          }
          if (act === 'promote') {
            if (a.mode !== 'headless' || !a.sessionId) throw Object.assign(new Error('cannot promote'), { code: 400 });
            return send(200, touch(a, { mode: 'headed', status: 'waiting', tmuxSession: 'anvil-mock' }));
          }
          if (act === 'show') { broadcast({ type: 'focus', agentId: a.id, popout: !!body.popout }); return send(200, { ok: true }); }
        }
      }
      // A headed agent's menu. GET gives the pending one (or null). POST { n, label } picks an option: 409 when there is no
      // such option or its label is not the one given, and the pick clears the menu. POST .../cancel clears it too (409
      // when there is none), as Escape does on claude's screen.
      if ((mm = /^\/api\/agents\/([^/]+)\/choice(\/cancel)?$/.exec(p))) {
        const a = findAgent(decodeURIComponent(mm[1]));
        if (m === 'GET' && !mm[2]) return send(200, { agentId: a.id, choice: choices.get(a.id) || null });
        if (m === 'POST' && mm[2]) {
          if (!choices.has(a.id)) throw Object.assign(new Error('no choice is pending'), { code: 409 });
          seen.choiceCancels.push({ id: a.id });
          choices.delete(a.id);
          return send(200, { agentId: a.id, choice: null });
        }
        if (m === 'POST') {
          const choice = choices.get(a.id);
          const opt = choice && choice.options.find((o) => o.n === body.n);
          if (!opt || (body.label !== undefined && body.label !== opt.label)) {
            throw Object.assign(new Error('that choice is gone; the screen changed'), { code: 409 });
          }
          seen.choicePicks.push({ id: a.id, n: body.n, label: body.label });
          choices.delete(a.id);
          return send(200, { agentId: a.id, choice: null });
        }
      }
      if (m === 'DELETE' && (mm = /^\/api\/agents\/([^/]+)$/.exec(p))) {
        const a = findAgent(decodeURIComponent(mm[1]));
        state.agents = state.agents.filter((x) => x !== a);
        dropAgentTab(a.id);
        broadcast({ type: 'agent.removed', id: a.id });
        return send(200, { ok: true });
      }
      // Pictures: upload (POST), fetch a thumbnail, the full picture or the original (GET ?size=). Pruned pictures answer 404.
      if (m === 'POST' && p === '/api/pm/images') {
        if (uploadDelay) await new Promise((resolve) => setTimeout(resolve, uploadDelay));
        if (uploadFail) { const f = uploadFail; uploadFail = null; return send(f.status, { error: f.message }); }
        if (!PICTURE_TYPES.includes(body.type) || typeof body.data !== 'string' || !body.data) throw Object.assign(new Error('bad image'), { code: 400 });
        const bytes = Buffer.from(body.data, 'base64');
        if (bytes.length > MAX_PICTURE_BYTES) throw Object.assign(new Error('picture too big'), { code: 413 });
        const size = pictureSize(bytes);
        if (!size) throw Object.assign(new Error('bad image'), { code: 400 });
        const id = storePicture({ type: body.type, data: body.data, thumb: body.thumb, name: body.name });
        seen.uploads.push({ id, type: body.type, name: body.name, bytes: bytes.length, width: size.width, height: size.height, thumb: body.thumb ? Buffer.from(body.thumb, 'base64').length : 0, thumbSize: body.thumb ? pictureSize(Buffer.from(body.thumb, 'base64')) : null });
        return send(200, { id, type: body.type, bytes: bytes.length });
      }
      // The original of a picture, sent after the picture: { type, data } -> { id, type, bytes }. Checked like the server:
      // a gone picture is 404, a bad type or data 400, and an original over 25 MB 413. A new one replaces the old.
      let po;
      if (m === 'POST' && (po = /^\/api\/pm\/images\/([^/]+)\/original$/.exec(p))) {
        const id = decodeURIComponent(po[1]);
        const got = pictures.get(id);
        if (!got) throw Object.assign(new Error('image not found'), { code: 404 });
        if (!PICTURE_TYPES.includes(body.type) || typeof body.data !== 'string' || !body.data) throw Object.assign(new Error('bad image'), { code: 400 });
        const bytes = Buffer.from(body.data, 'base64');
        const size = pictureSize(bytes);
        if (!size) throw Object.assign(new Error('data is not a PNG or JPEG file'), { code: 400 });
        if (bytes.length > MAX_ORIGINAL_BYTES) throw Object.assign(new Error('original is too big'), { code: 413 });
        got.original = { type: body.type, data: body.data, bytes: bytes.length };
        seen.originalUploads.push({ id, type: body.type, bytes: bytes.length, width: size.width, height: size.height });
        return send(200, { id, type: body.type, bytes: bytes.length });
      }
      let pic;
      if (m === 'GET' && (pic = /^\/api\/pm\/images\/([^/]+)$/.exec(p))) {
        const size = url.searchParams.get('size') || 'full';
        if (!['thumb', 'full', 'original'].includes(size)) throw Object.assign(new Error('bad size: ' + size), { code: 400 });
        const id = decodeURIComponent(pic[1]);
        seen.pictureReads.push({ id, size });
        const got = pictures.get(id);
        if (!got) throw Object.assign(new Error('image is gone'), { code: 404 });
        // An original is given only when one was stored; there is no fallback to the picture.
        if (size === 'original') {
          if (!got.original) throw Object.assign(new Error('original not found'), { code: 404 });
          return send(200, { id, type: got.original.type, data: got.original.data });
        }
        return send(200, { id, type: got.type, data: size === 'thumb' ? got.thumb : got.data });
      }
      // Files: a chunked upload (POST the meta, then POST each chunk), then a download (GET the meta, GET the data).
      let fm;
      if (m === 'POST' && p === '/api/pm/files') {
        const size = body.size;
        if (!Number.isInteger(size) || size < 0) throw Object.assign(new Error('size must be a whole number of bytes'), { code: 400 });
        if (size > FILE_MAX_BYTES) throw Object.assign(new Error(`file is ${(size / 1048576).toFixed(1)} MB; the limit is 25 MB`), { code: 413 });
        const f = { id: 'file-' + hex(6), name: safeName(body.name), type: fileType(body.type), bytes: size, from: 'owner', done: size === 0, received: 0, buf: Buffer.alloc(size) };
        files.set(f.id, f);
        if (f.done) seen.fileUploads.push(fileMeta(f));
        return send(200, { id: f.id, chunkBytes: FILE_CHUNK, received: 0, done: f.done });
      }
      if (m === 'POST' && (fm = /^\/api\/pm\/files\/([^/]+)\/chunk$/.exec(p))) {
        const id = decodeURIComponent(fm[1]);
        if (!FILE_ID.test(id)) throw Object.assign(new Error('bad file id'), { code: 400 });
        const f = files.get(id);
        if (!f || f.from !== 'owner') throw Object.assign(new Error('upload not found'), { code: 404 });
        if (fileChunkFail) { const x = fileChunkFail; fileChunkFail = null; return send(x.status, { error: x.message }); }
        if (f.done) throw Object.assign(new Error('upload already done'), { code: 400 });
        if (body.offset !== f.received) throw Object.assign(new Error(`offset must be ${f.received}`), { code: 400 });
        const data = typeof body.data === 'string' ? body.data : '';
        if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw Object.assign(new Error('data must be base64'), { code: 400 });
        const raw = Buffer.from(data, 'base64');
        if (raw.length > FILE_CHUNK) throw Object.assign(new Error('chunk is over 524288 bytes'), { code: 400 });
        if (f.received + raw.length > f.bytes) throw Object.assign(new Error('chunk goes past the declared size'), { code: 400 });
        raw.copy(f.buf, f.received);
        seen.fileChunks.push({ id, offset: body.offset, bytes: raw.length });
        f.received += raw.length;
        f.done = f.received === f.bytes;
        const out = { id, received: f.received, done: f.done };
        if (f.done) {
          Object.assign(out, { name: f.name, type: f.type, bytes: f.bytes });
          seen.fileUploads.push(fileMeta(f));
        }
        return send(200, out);
      }
      // The media players read the bytes here, with the token in the query (see media.js).
      if (m === 'GET' && (fm = /^\/api\/pm\/files\/([^/]+)\/raw$/.exec(p))) {
        const id = decodeURIComponent(fm[1]);
        if (!FILE_ID.test(id)) throw Object.assign(new Error('bad file id'), { code: 400 });
        const f = files.get(id);
        if (!f || !f.done) throw Object.assign(new Error('file not found'), { code: 404 });
        return serveRaw(req, res, f, seen);
      }
      if (m === 'GET' && (fm = /^\/api\/pm\/files\/([^/]+)$/.exec(p))) {
        const id = decodeURIComponent(fm[1]);
        if (!FILE_ID.test(id)) throw Object.assign(new Error('bad file id'), { code: 400 });
        const f = files.get(id);
        if (!f || !f.done) throw Object.assign(new Error('file not found'), { code: 404 });
        return send(200, { ...fileMeta(f), from: f.from });
      }
      if (m === 'GET' && (fm = /^\/api\/pm\/files\/([^/]+)\/data$/.exec(p))) {
        const id = decodeURIComponent(fm[1]);
        if (!FILE_ID.test(id)) throw Object.assign(new Error('bad file id'), { code: 400 });
        const f = files.get(id);
        if (!f || !f.done) throw Object.assign(new Error('file not found'), { code: 404 });
        const raw = url.searchParams.get('offset') === null ? '0' : url.searchParams.get('offset');
        const offset = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isInteger(offset) || offset > f.bytes) throw Object.assign(new Error(`offset must be a whole number from 0 to ${f.bytes}`), { code: 400 });
        const next = Math.min(f.bytes, offset + FILE_CHUNK);
        return send(200, { id, offset, data: f.buf.subarray(offset, next).toString('base64'), next, done: next >= f.bytes });
      }
      if (m === 'POST' && p === '/api/pm/send') {
        const ids = Array.isArray(body.images) ? body.images : [];
        if (ids.length > MAX_PICTURES_PER_MESSAGE) throw Object.assign(new Error('at most 4 pictures'), { code: 400 });
        const pics = ids.map((id) => {
          const got = pictures.get(id);
          if (!got) throw Object.assign(new Error('unknown image: ' + id), { code: 400 });
          return { id, type: got.type };
        });
        const fids = body.files === undefined ? [] : body.files;
        if (!Array.isArray(fids) || !fids.every((x) => typeof x === 'string')) throw Object.assign(new Error('files must be a list of ids'), { code: 400 });
        if (fids.length > MAX_FILES_PER_MESSAGE) throw Object.assign(new Error('at most 4 files per message'), { code: 400 });
        const atts = fids.map((id) => {
          const got = files.get(id);
          if (!got || !got.done) throw Object.assign(new Error('unknown file: ' + id), { code: 400 });
          return fileMeta(got);
        });
        if (!String(body.text || '').trim() && !pics.length && !atts.length) throw Object.assign(new Error('empty message'), { code: 400 });
        seen.pmClientIds.push(body.clientId);
        // The tab the owner had open, as the client sent it (null on the PM tab). pmSends keeps its own shape.
        seen.pmViews.push(body.view);
        const docId = body.view && body.view.kind === 'doc' && typeof body.view.docId === 'string' ? body.view.docId : null;
        const ppmTo = ppmTargetOf(body.view);
        if (ppmTo) { ppmSend(ppmTo, String(body.text || ''), docId); return send(200, { ok: true }); }
        pmSend(String(body.text || ''), body.source, pics, atts, docId);
        return send(200, { ok: true });
      }
      if (m === 'GET' && p === '/api/pm/unread') return send(200, unreadView());
      if (m === 'POST' && p === '/api/pm/unread/read') {
        const ids = body.ids;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200 || !ids.every((x) => typeof x === 'string')) throw Object.assign(new Error('ids must be a list of 1 to 200 ids'), { code: 400 });
        return send(200, unreadRead(ids, body.auto === true));
      }
      if (m === 'POST' && p === '/api/pm/unread/read-all') return send(200, unreadReadAll());
      if (m === 'POST' && p === '/api/pm/attention') { needsAttention(body.summary); return send(200, { ok: true }); }
      if (m === 'GET' && p === '/api/pm/questions') return send(200, questions.list());
      if (m === 'POST' && p === '/api/pm/questions/clear') {
        const ids = Array.isArray(body.ids) ? body.ids : [];
        return send(200, questions.clear(ids));
      }
      let qm;
      if (m === 'POST' && (qm = /^\/api\/pm\/questions\/([^/]+)\/dismiss$/.exec(p))) {
        return send(200, questions.dismiss(decodeURIComponent(qm[1])));
      }
      if (m === 'GET' && p === '/api/pm/pins') return send(200, pinsView());
      // The chat from 40 entries before a message to the end (so a pin the page was not sent can be shown). 404 when the
      // message is not in the chat history at all.
      if (m === 'GET' && (mm0 = /^\/api\/pm\/transcript\/from\/([^/]+)$/.exec(p))) {
        const at = state.transcript.findIndex((e) => e.id === decodeURIComponent(mm0[1]));
        if (at < 0) return send(404, { error: 'That message is not in the chat history' });
        return send(200, { entries: state.transcript.slice(Math.max(0, at - 40)) });
      }
      // The rows before the oldest one on show ("Show earlier messages"), as the server answers.
      if (m === 'GET' && (mm0 = /^\/api\/pm\/transcript\/before\/([^/]+)$/.exec(p))) {
        const at = state.transcript.findIndex((e) => e.id === decodeURIComponent(mm0[1]));
        if (at < 0) return send(404, { error: 'That message is not in the chat history' });
        const from = Math.max(0, at - (Number(url.searchParams.get('limit')) || 200));
        return send(200, { entries: state.transcript.slice(from, at), more: from > 0 });
      }
      if (m === 'POST' && p === '/api/pm/pins') {
        const entry = entryById(String(body.id || ''));
        if (!entry) throw Object.assign(new Error('message not found'), { code: 404 });
        return send(200, pinEntry(entry, { by: 'owner' }));
      }
      if (m === 'DELETE' && (mm0 = /^\/api\/pm\/pins\/([^/]+)$/.exec(p))) return send(200, unpinEntry(decodeURIComponent(mm0[1])));
      if (m === 'POST' && p === '/api/pm/pin') return send(200, pinMessage(body.summary));
      if (m === 'POST' && p === '/api/pm/stop') { setPm({ status: 'idle', queue: 0 }); pushEntry('system', 'Stopped.'); return send(200, { ok: true }); }
      if (m === 'POST' && p === '/api/pm/new') {
        // Like the real PM: history stays, a divider line is added.
        pushEntry('system', 'New conversation.');
        return send(200, { ok: true });
      }
      if (m === 'POST' && p === '/api/pm/restart') { setPm({ status: 'idle' }); return send(200, { ok: true }); }
      if (m === 'GET' && p === '/api/usage') return send(200, state.usage);
      if (m === 'POST' && p === '/api/usage/refresh') {
        seen.usageRefreshes++;
        state.usage = { ...state.usage, updatedAt: now() };
        return send(200, state.usage);
      }
      if (m === 'GET' && p === '/api/settings') return send(200, state.settings);
      if (m === 'GET' && p === '/api/recordings') return send(200, recordings.list());
      if (m === 'POST' && p === '/api/recordings/start') return send(200, recordings.start(body));
      if (m === 'POST' && p === '/api/recordings/request') return send(200, recordings.request(body));
      if (m === 'POST' && p === '/api/recordings/stop') return send(200, recordings.stop(body));
      let recM;
      if (m === 'POST' && (recM = /^\/api\/recordings\/([^/]+)\/chunk$/.exec(p))) {
        if (recChunkFail) { const x = recChunkFail; recChunkFail = null; return send(x.status, { error: x.message }); }
        return send(200, recordings.chunk(decodeURIComponent(recM[1]), body.buf, { seq: url.searchParams.get('seq') }));
      }
      if (m === 'POST' && (recM = /^\/api\/recordings\/([^/]+)\/finish$/.exec(p))) return send(200, await recordings.finish(decodeURIComponent(recM[1]), body));
      if (m === 'POST' && (recM = /^\/api\/recordings\/([^/]+)\/cancel$/.exec(p))) return send(200, recordings.cancel(decodeURIComponent(recM[1])));
      if (m === 'PUT' && p === '/api/settings') {
        seen.settingsPuts.push(body);
        const refused = placesError(body.places);
        if (refused) return send(400, { error: refused });
        state.settings = deepMerge(state.settings, body);
        broadcast({ type: 'settings', settings: state.settings });
        return send(200, state.settings);
      }
      if (p.startsWith('/api/setup') && await setupRoute(m, p, body, send)) return;
      if (m === 'POST' && p === '/hook') return send(200, { ok: true });
      if (p.startsWith('/api/guest/') && await guestRoute(m, p, body, url, send)) return;
      let lk;
      if (m === 'GET' && (lk = /^\/api\/docs\/([^/]+)\/links$/.exec(p))) return send(200, docLinks(decodeURIComponent(lk[1])));
      if (m === 'POST' && (lk = /^\/api\/docs\/([^/]+)\/folders$/.exec(p))) {
        const docId = decodeURIComponent(lk[1]);
        const fpath = String(body.path || '').trim();
        if (!fpath) throw Object.assign(new Error('Type the full path of a folder, starting with /.'), { code: 400 });
        if (!fpath.startsWith('/')) throw Object.assign(new Error('Use the full path of the folder, starting with /.'), { code: 400 });
        if (fpath.includes('missing')) throw Object.assign(new Error(`That folder is not there: ${fpath}`), { code: 400 });
        const folder = { id: 'f-' + hex(4), label: String(body.label || '').trim() || path.basename(fpath), path: fpath };
        docFolders.set(docId, [...(docFolders.get(docId) || []), folder]);
        return send(201, folder);
      }
      if (m === 'DELETE' && (lk = /^\/api\/docs\/([^/]+)\/folders\/([^/]+)$/.exec(p))) {
        const docId = decodeURIComponent(lk[1]);
        folderOf(docId, decodeURIComponent(lk[2]));
        docFolders.set(docId, docFolders.get(docId).filter((f) => f.id !== decodeURIComponent(lk[2])));
        return send(200, { ok: true });
      }
      if (m === 'GET' && (lk = /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/images$/.exec(p))) {
        const f = folderOf(decodeURIComponent(lk[1]), decodeURIComponent(lk[2]));
        if (f.path.includes('clips')) return send(200, { images: CLIP_ITEMS.map((x) => ({ name: x.name, bytes: x.buf.length, kind: x.kind })) });
        return send(200, { images: FOLDER_PICS.map((x) => ({ name: x.name, bytes: 1200, kind: 'image' })) });
      }
      if (m === 'GET' && (lk = /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/image$/.exec(p))) {
        const f = folderOf(decodeURIComponent(lk[1]), decodeURIComponent(lk[2]));
        const name = url.searchParams.get('name') || '';
        if (f.path.includes('clips')) {
          const item = CLIP_ITEMS.find((x) => x.name === name);
          if (!item) throw Object.assign(new Error('no such picture'), { code: 404 });
          // A video is not a picture: the JSON route refuses it, as the server does (415).
          if (item.kind === 'video') throw Object.assign(new Error('video: use the /raw route'), { code: 415 });
          return send(200, { type: item.type, data: item.buf.toString('base64') });
        }
        if (!FOLDER_PICS.some((x) => x.name === name)) throw Object.assign(new Error('no such picture'), { code: 404 });
        if (name === 'broken.png') throw Object.assign(new Error('could not read the picture'), { code: 500 });
        return send(200, { type: 'image/png', data: folderPicData.get(name) });
      }
      // The raw bytes of a file in a linked folder, with Range (a media element asks for ranges): the web token is in the query.
      if (m === 'GET' && (lk = /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/raw$/.exec(p))) {
        const f = folderOf(decodeURIComponent(lk[1]), decodeURIComponent(lk[2]));
        const item = f.path.includes('clips') ? CLIP_ITEMS.find((x) => x.name === url.searchParams.get('name')) : null;
        if (!item) throw Object.assign(new Error('no such file'), { code: 404 });
        return serveRaw(req, res, { id: item.name, bytes: item.buf.length, type: item.type, buf: item.buf }, seen);
      }
      // The raw bytes of a doc picture or video: the real server's answer (docs.raw, with its Range rules), streamed from the file.
      if (m === 'GET' && (lk = /^\/api\/docs\/([^/]+)\/assets\/([^/]+)\/raw$/.exec(p))) {
        const ans = docs.raw(decodeURIComponent(lk[1]), decodeURIComponent(lk[2]), req.headers.range);
        seen.mediaReads.push({ id: decodeURIComponent(lk[2]), status: ans.status, range: req.headers.range || '' });
        res.writeHead(ans.status, ans.headers);
        if (ans.start === null) return res.end();
        return fs.createReadStream(ans.path, { start: ans.start, end: ans.end }).pipe(res);
      }
      // Puts a doc's tab in front of the owner (POST /api/docs/<ref>/show): the real docs.show, with clients as index.js gives it.
      const projDoc = /^\/api\/docs\/([^/]+)\/project$/.exec(p);
      if (m === 'POST' && projDoc) {
        try { return send(200, docs.setProject(decodeURIComponent(projDoc[1]), body.project)); } catch (e) { return send(e.status || 500, { error: e.message }); }
      }
      const showDoc = /^\/api\/docs\/([^/]+)\/show$/.exec(p);
      if (m === 'POST' && showDoc) return send(200, { ...docs.show(decodeURIComponent(showDoc[1])), clients: ctlSockets.size });
      // The shared docs: the real routes, the owner's and the PM's helper routes alike (the PM's writes say by: 'pm').
      const dr = docs.routes.find((x) => x.method === m && x.re.test(p));
      if (dr) {
        try {
          // The query string goes to the route too (server/index.js passes url.searchParams), e.g. ?subpages=delete.
          return send(200, await dr.fn(dr.re.exec(p), body, url.searchParams));
        } catch (e) {
          return send(e.status || 500, { error: e.message });
        }
      }
      r = { error: 'not found: ' + m + ' ' + p };
      return send(404, r);
    } catch (err) {
      const status = err.code || err.status;
      return send([400, 404, 413, 415, 416].includes(status) ? status : 500, { error: err.message });
    }
  }

  // ---- sockets ---------------------------------------------------------------------------------
  function onControl(ws) {
    seen.wsConnections++;
    ctlSockets.add(ws);
    ws.send(JSON.stringify({ type: 'snapshot', build: buildNow, ...publicState() }));
    ws.on('message', (d) => { try { if (JSON.parse(d).type === 'ping') ws.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ } });
    ws.on('close', () => ctlSockets.delete(ws));
  }

  function onAudio(ws, client) {
    seen.audioConnections++;
    seen.audioClients.push(client || '');
    audioSockets.add(ws);
    ws.on('message', (d, isBinary) => {
      if (isBinary) { seen.audioFrames++; seen.audioBytes += d.length; return; }
      let m;
      try { m = JSON.parse(d.toString()); } catch { return; }
      seen.audioJson.push(m);
      if (m.type === 'ptt.end') {
        const text = 'test transcript';
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'transcript', text, final: true }));
          broadcast({ type: 'voice.transcript', text, final: true });
          if (state.settings.voice.autoSend) pmSend(text, 'voice');
          if (state.settings.voice.speak) ws.send(JSON.stringify({ type: 'tts.chunk', entryId: 'e-tts', seq: 0, last: true, wav: sineWav(0.8) }));
        }, 100);
      }
    });
    ws.on('close', () => audioSockets.delete(ws));
  }

  function onTerm(ws, id, url) {
    const a = state.agents.find((x) => x.id === id);
    if (!a || a.mode !== 'headed') { ws.close(4404, 'no such session'); return; }
    const cols = parseInt(url.searchParams.get('cols'), 10) || 120;
    const rows = parseInt(url.searchParams.get('rows'), 10) || 40;
    const term = pty.spawn('bash', ['--noprofile', '--norc'], {
      name: 'xterm-256color', cols, rows, cwd: '/tmp',
      env: { PATH: process.env.PATH, HOME: '/tmp', TERM: 'xterm-256color', PS1: '\\[\\e[1;32m\\]user@anvil\\[\\e[0m\\]:\\[\\e[1;34m\\]~/' + a.projectName + '\\[\\e[0m\\]$ ' },
    });
    ptys.add(term);
    term.write(`echo "mock terminal for ${a.name}"\r`);
    term.onData((d) => { if (ws.readyState === 1) ws.send(Buffer.from(d)); });
    term.onExit(() => { ptys.delete(term); if (ws.readyState === 1) ws.close(4404, 'session ended'); });
    ws.on('message', (d) => {
      let m;
      try { m = JSON.parse(d.toString()); } catch { return; }
      if (m.type === 'input') { seen.termInputs.push(m.data); term.write(m.data); }
      else if (m.type === 'resize') { seen.termResizes.push({ cols: m.cols, rows: m.rows }); try { term.resize(m.cols, m.rows); } catch { /* bad size */ } }
    });
    ws.on('close', () => { try { term.kill(); } catch { /* gone */ } ptys.delete(term); });
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => { route(req, res).catch((e) => { res.writeHead(500); res.end(String(e)); }); });
      wss = new WebSocketServer({ noServer: true });
      server.on('connection', (s) => { allSockets.add(s); s.on('close', () => allSockets.delete(s)); });
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url, 'http://x');
        if (!authed(req, url)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (url.pathname === '/ws') onControl(ws);
          else if (url.pathname === '/audio') onAudio(ws, url.searchParams.get('client'));
          else if (url.pathname.startsWith('/term/')) onTerm(ws, decodeURIComponent(url.pathname.slice(6)), url);
          else if (url.pathname === '/stream') stream.attach(ws, Object.fromEntries(url.searchParams), { lan: false });
          else ws.close(4404);
        });
      });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(api); });
    });
  }

  // Stop listening and drop every connection (like the backend dying). State is kept for a restart.
  function close() {
    const stopping = stream.shutdown().catch(() => {});
    return stopping.then(() => new Promise((resolve) => {
      for (const t of ptys) { try { t.kill(); } catch { /* gone */ } }
      ptys.clear();
      docs.close();
      studioReady.then((st) => st.close()).catch(() => {});
      for (const s of allSockets) s.destroy();
      ctlSockets.clear(); audioSockets.clear();
      if (!server) return resolve();
      const s = server;
      server = null;
      s.close(() => resolve());
    })).finally(() => fs.rmSync(streamHome, { recursive: true, force: true }));
  }

  const api = {
    get port() { return port; },
    get url() { return `http://127.0.0.1:${port}`; },
    token, state, seen, listen, close,
    // The Studio side (server/studio/routes.mjs): its object, and one command run as the PM would run it (by "PM").
    studio: () => studioReady,
    // The Iteration Viewer: the module (set, detail, remove) and the folder its pictures are made in.
    iterations, iterRoot,
    studioAction: async (name, input = {}, by = 'PM') => (await studioReady).action(name, input, by),
    // The shared docs: the module itself (its create and routes), the folder its docs live in, and the stored docs' list.
    docs: docsModule,
    home: docHome,
    focus: (agentId, popout) => broadcast({ type: 'focus', agentId, popout: !!popout }),
    tool: (name, text) => pushEntry('tool', text, { tool: { name, input: {} } }),
    // A PM reply, as the PM would add it: unread until the owner reads it (sticky kinds need a tick). Returns the entry.
    pmEntry: (text, extra) => pushEntry('pm', text, extra),
    // A message from the owner, as the page would show it (for pins: a picture or a file can be given in extra).
    ownerEntry: (text, extra) => pushEntry('owner', text, extra),
    // A row with any role, as an older transcript stores it (the owner's old role word): the page must draw it like the owner's.
    rawEntry: (role, text, extra) => pushEntry(role, text, extra),
    // Whether the snapshot says there are older rows than the ones it carries, as the real server does (off: the button never shows).
    offerEarlier: (on) => { earlierOn = !!on; },
    // The build the server now says it runs (an update), and the owner's name ("" on a fresh install).
    setBuild: (b) => { buildNow = b; },
    setOwnerName: (n) => { ownerNow = n; },
    // The reply streaming in, as the server sends it (pm.partial): the text so far, and the doc whose chat it is for (null: the PM tab).
    pmPartial: (text, docId) => broadcast({ type: 'pm.partial', turnId: 't-partial', text, docId: docId || null }),
    // The PM's status, e.g. { status: 'thinking' } or { status: 'idle' }. setPm pushes it to every open page.
    pmStatus: (patch) => setPm(patch),
    // Test seed: an agent added to the agent list (the drawer counts stay as they are in the other tests), told to the pages.
    addAgent: (a) => {
      const at = new Date().toISOString();
      const full = { mode: 'headed', model: MODELS.agent, task: '', createdAt: at, updatedAt: at, sessionId: null, tmuxSession: null, pid: null, lastMessage: '', attention: '', costUsd: null, exitCode: null, chat: null, chatSource: null, ...a };
      state.agents.push(full);
      broadcast({ type: 'agent.update', agent: ownerView(full) });
      return full;
    },
    toast: (level, text) => broadcast({ type: 'toast', level, text }),
    // Replaces the usage and pushes it to every open page, like the backend does when a check finishes.
    setUsage: (usage) => { state.usage = usage; broadcast({ type: 'usage', usage }); },
    // Changes settings on the server's side and pushes them to every page, like the backend does when another client saves.
    setSettings: (patch) => { state.settings = deepMerge(state.settings, patch); broadcast({ type: 'settings', settings: state.settings }); },
    // The device tag the next typed or spoken message from the owner gets, as the server adds it (null: none).
    setLiveOwnerTag: (tag) => { liveOwnerTag = tag; },
    update: (name, patch) => touch(findAgent(name), patch),
    // The menu an agent shows now: { question, options: [{ n, label }], selected }, or null for none. GET /choice answers it.
    setChoice: (name, choice) => { const a = findAgent(name); if (choice) choices.set(a.id, choice); else choices.delete(a.id); },
    // Replaces the saved tabs and pushes them to every open page, like PUT /api/tabs from another device does.
    setTabs: (list) => { state.tabs = list; broadcast({ type: 'tabs', tabs: list }); },
    audioOpen: () => audioSockets.size,
    controlOpen: () => ctlSockets.size,
    // Pictures: a delay on every upload (ms), one failing upload, a pruned picture (the server's size cap), and the
    // PM showing a picture on demand.
    setUploadDelay: (ms) => { uploadDelay = ms; },
    failNextUpload: (status, message) => { uploadFail = { status, message }; },
    prunePicture: (id) => pictures.delete(id),
    // Seeds the original of a stored chat picture, as the page would send it: { type, data (base64) }. Throws 404 when the
    // picture is gone. Doc pictures take setAssetOriginal instead.
    setPictureOriginal: (id, { type, data }) => {
      const got = pictures.get(id);
      if (!got) throw Object.assign(new Error('image not found'), { code: 404 });
      got.original = { type, data, bytes: Buffer.from(data, 'base64').length };
    },
    // Seeds the original of a doc picture through the real docs route (POST .../assets/<asset>/original), so the same checks
    // apply. Takes { type, data (base64) }; throws with the route's status (400, 404 or 413) when it refuses.
    setAssetOriginal: (docId, asset, original) => {
      const p = `/api/docs/${encodeURIComponent(docId)}/assets/${encodeURIComponent(asset)}/original`;
      const route = docs.routes.find((x) => x.method === 'POST' && x.re.test(p));
      return route.fn(route.re.exec(p), original, new URLSearchParams());
    },
    // The guest share (see guestRoute): the state itself, a note a guest left (on the invite that covers its doc), and the
    // Wrappit pages the doc tree links (what the page list would show: { kind, name, state, viewersWrite, shared?, url? }).
    guest,
    addGuestNote: ({ doc, text, guest: who, quote = '', block = null, dictated = false, via = null }) => {
      const inv = guest.invites.find((i) => guestTree(i.doc).has(doc) && inviteStatus(i) === 'active');
      if (!inv) throw new Error('no active invite covers ' + doc);
      // via: 'pm' when the assistant suggested the note in a guest chat turn (the tray tags it).
      const n = { id: 'n-' + hex(5), invite: inv.id, guest: who || inv.name, doc, block, quote, text, dictated, via, ts: now(), status: 'pending', seen: false, resolved: null };
      guest.notes.push(n);
      // The counters the server keeps for the owner's usage line.
      const u = inv.usage;
      if (u.today.date !== localDay()) u.today = { date: localDay(), notes: 0, dictated: 0 };
      u.notes += 1; u.today.notes += 1; u.lastNoteAt = n.ts;
      if (dictated) { u.dictated += 1; u.today.dictated += 1; }
      guestChanged();
      return noteView(n);
    },
    setGuestPages: (pages) => { guest.pages = pages.map((x) => ({ ...x })); },
    // A chat exchange of a guest, as the server records it for the tray (GET /api/guest/activity): what the guest asked, what the
    // helper replied, and the ids of the notes it suggested. It counts one chat message on the invite's usage, as the server does.
    addGuestActivity: ({ doc, guest: who, asked = '', reply = '', noteIds = [], ts = now() }) => {
      const inv = guest.invites.find((i) => guestTree(i.doc).has(doc) && inviteStatus(i) === 'active');
      if (!inv) throw new Error('no active invite covers ' + doc);
      const a = { id: 'act-' + hex(4), invite: inv.id, guest: who || inv.name, doc, ts, asked, reply, noteIds: [...noteIds] };
      guest.activity.push(a);
      if (asked) {
        const c = inv.usage.chat;
        if (c.today.date !== localDay()) c.today = { date: localDay(), messages: 0 };
        c.messages += 1; c.today.messages += 1; c.lastChatAt = ts;
      }
      return { ...a };
    },
    pmShowImage: (caption) => pmShowImage(caption),
    // An agent whose owner chat is only a guess (the migration's), named guess-1 in anvil. Only the owner-chat test asks for it,
    // so every other test sees no check line under the agent list. guessAgent(false) takes it away again.
    guessAgent: (on) => {
      state.agents = state.agents.filter((a) => a.name !== 'guess-1');
      if (on) state.agents.push({ id: 'a-' + hex(3), mode: 'headed', model: 'claude-opus-5-5', task: '', createdAt: now(), updatedAt: now(), sessionId: null, tmuxSession: null, pid: null, name: 'guess-1', projectPath: '/opt/anvil', projectName: 'anvil', status: 'waiting', lastMessage: '', attention: '', costUsd: null, exitCode: null, chat: null, chatSource: 'migrated-started-in' });
    },
    // The streamed web tabs' status (the browser, its tabs), for the e2e checks.
    streamStatus: () => stream.status(),
    // Files: one chunk request that fails with a given status and message, a stored file gone (the server's cap), the
    // PM sending the owner a file (returns the PM entry), and the bytes of a stored file (null when there is none).
    failNextFileChunk: (status, message) => { fileChunkFail = { status, message }; },
    failNextRecordingChunk: (status, message) => { recChunkFail = { status, message }; },
    triggerRecordingRequest: (body) => recordings.request(body),
    triggerRecordingStop: (body) => recordings.stop(body),
    recordingsList: () => recordings.list(),
    pushPmReply: (text, extra = {}) => {
      const entry = { id: 'e-' + hex(4), ts: now(), role: 'pm', text: String(text || ''), ...extra };
      state.transcript.push(entry);
      if (unreadAdd(entry)) unreadChanged();
      questions.addFromEntry(entry);
      broadcast({ type: 'pm.entry', entry });
      return entry;
    },
    questionsList: () => questions.list(),
    clearQuestions: (ids) => questions.clear(ids),
    pruneFile: (id) => files.delete(id),
    pmShareFile: (opts) => pmShareFile(opts),
    // The next raw reads of a file break: each number is how many bytes get through before the connection drops (0: none).
    breakRaw: (id, cuts) => { files.get(id).breaks = [...cuts]; },
    fileBytes: (id) => { const f = files.get(id); return f && f.done ? Buffer.from(f.buf) : null; },
  };
  return api;
}

module.exports = { create, sineWav, gradientPng };

if (require.main === module) {
  create({ port: Number(process.env.ANVIL_PORT) || 11460, token: process.env.ANVIL_TOKEN || 'dev' }).listen().then((m) => {
    console.log('[mock-anvil] listening on', m.url);
  });
}
