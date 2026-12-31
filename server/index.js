'use strict';
require('./local').applyEnv();
// Backend entry point: builds the shared context, serves HTTP (/api, /hook), and the websockets (/ws, /audio, /term).
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const configModule = require('./config');
const store = require('./store');
const permissions = require('./permissions');
const { Reply } = require('./doclinks');
const { ACCEPTED_PM_MODELS, offeredPmModels } = require('./settings');
const { extras } = require('./extras');
const { cleanEffort, effortFor } = require('./effort');
const { tagFor } = require('./place');
const { isHomeLan } = require('./stream');
const { snapshotCopy } = require('./agents');
const carrierUsage = require('./carrier-usage');

const VERSION = require('../package.json').version;
// The build the page checks against (server/build-id.js): a page that loaded before an update shows a reload banner.
const BUILD = require('./build-id').buildId(path.join(__dirname, '..', 'app', 'renderer'), VERSION);
const { ownerName, ownerLabel } = require('./local');
const PING_MS = 20000;
// The newest transcript rows the control websocket's snapshot carries; older ones come from GET /api/pm/transcript/before/:id.
const SNAPSHOT_TRANSCRIPT = 300;
// The rows "Show earlier messages" asks for: the default and the most one request gives.
const EARLIER_DEFAULT = 200;
const EARLIER_MAX = 500;
// Body size limits: 1 MB for every API call, and 8 MB for one image upload (a 5 MB picture in base64 plus its thumbnail).
const BODY_BYTES = 1024 * 1024;
const IMAGE_BODY_BYTES = 8 * 1024 * 1024;
const IMAGE_UPLOAD_PATH = '/api/pm/images';
// A doc picture upload (POST /api/docs/<id>/assets) is a GIF or WebP of up to 20 MB at most, so 28 MB in base64.
const DOC_ASSET_PATH_RE = /^\/api\/docs\/[^/]+\/assets$/;
const DOC_ASSET_BODY_BYTES = 28 * 1024 * 1024;
// A doc video (POST /api/docs/<id>/video) is the raw file, up to 50 MB. The body limit is a little over that, so the doc's own check gives the 50 MB message.
const VIDEO_PATH_RE = /^\/api\/docs\/[^/]+\/video$/;
const VIDEO_BODY_BYTES = 51 * 1024 * 1024;
// An original picture (POST .../original, for a chat picture or a doc picture) is up to 25 MB, so 35 MB in base64. Only these take it.
const ORIGINAL_BODY_BYTES = 35 * 1024 * 1024;
const ORIGINAL_PATH_RE = /^(\/api\/pm\/images\/[^/]+|\/api\/docs\/[^/]+\/assets\/[^/]+)\/original$/;
// The raw bytes of one uploaded or PM-sent file. Handled apart from the JSON routes, since it streams.
const RAW_FILE_RE = /^\/api\/pm\/files\/([^/]+)\/raw$/;
// The raw bytes of one doc picture or video (streamed, with Range), and of a file in a linked folder (its name in ?name=).
const DOC_ASSET_RAW_RE = /^\/api\/docs\/([^/]+)\/assets\/([^/]+)\/raw$/;
const FOLDER_RAW_RE = /^\/api\/docs\/([^/]+)\/folders\/([^/]+)\/raw$/;
// A Studio media upload (POST /api/studio/upload?name=) is the raw file, up to 50 MB (server/studio/routes.mjs checks it too).
const STUDIO_UPLOAD_PATH = '/api/studio/upload';
const STUDIO_UPLOAD_BYTES = 50 * 1024 * 1024;
// Screen recording chunks (POST /api/recordings/:id/chunk): small raw binary pieces sent while recording so proxy upload caps never trip.
const RECORDING_CHUNK_RE = /^\/api\/recordings\/[^/]+\/chunk$/;
const RECORDING_CHUNK_BYTES = 4 * 1024 * 1024;
// Image mode: a layer's PNG (GET, streamed, immutable) by its 24-hex name, and a page's answer or commit (POST, up to 64 MB of PNGs
// as base64 in JSON; the web gateway has the same cap).
const STUDIO_IMG_RE = /^\/api\/studio\/img\/([a-f0-9]{24}\.png)$/;
// The Iteration Viewer's picture (GET, by viewer id): the reference or one listed file, from ?ref= or ?file= (server/iterations.js).
const ITERATION_IMAGE_RE = /^\/api\/iterations\/([^/]+)\/image$/;
const STUDIO_IMAGE_BODY_PATHS = ['/api/studio/image/answer', '/api/studio/image/commit'];
const STUDIO_IMAGE_BYTES = 64 * 1024 * 1024;

// project PM pilot: a project PM (server/ppm.js) has its own token and may call only these routes, by method and path. Anything
// else is refused with PPM_REFUSED. The scope of each one (its own project's agents and docs) is checked by ppmScope.
const PPM_REFUSED = 'project PMs may not use this route';
const PPM_ROUTES = [
  ['POST', /^\/api\/ppm\/report$/],
  ['POST', /^\/api\/ppm\/state$/],
  // The tool gate: the PM's PreToolUse hook asks before each tool call, with the project PM's own token.
  ['GET', /^\/api\/pm\/gate$/],
  ['POST', /^\/api\/pm\/show_image$/],
  ['POST', /^\/api\/pm\/send_file$/],
  ['POST', /^\/api\/pm\/attention$/],
  ['POST', /^\/api\/pm\/attention\/clear$/],
  ['POST', /^\/api\/pm\/questions\/clear$/],
  ['POST', /^\/api\/pm\/pin$/],
  ['GET', /^\/api\/agents$/],
  ['POST', /^\/api\/agents$/],
  ['POST', /^\/api\/agents\/[^/]+\/(send|stop|chat|effort|choice|choice\/cancel)$/],
  ['GET', /^\/api\/agents\/[^/]+\/(read|choice)$/],
  ['GET', /^\/api\/docs$/],
  ['POST', /^\/api\/docs$/],
  ['POST', /^\/api\/docs\/import_markdown$/],
  ['GET', /^\/api\/docs\/[^/]+$/],
  ['GET', /^\/api\/docs\/[^/]+\/pm\/read$/],
  ['POST', /^\/api\/docs\/[^/]+\/(move|show|folders|pm\/(add_block|update_block|tick|remove_block|add_image|add_video|comment))$/],
];

// The project a project PM's role names ('ppm:<project>', from roleOf), or null for any other role.
const ppmProjectOf = (role) => (typeof role === 'string' && role.startsWith('ppm:') ? role.slice(4) : null);

// A name in a body field (a doc id or title, a parent), trimmed; null when the field is missing or blank.
const namedIn = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// The ?limit= of GET /api/pm/transcript/before/:id: a whole number from 1 to EARLIER_MAX, else EARLIER_DEFAULT.
function earlierLimit(text) {
  const n = Math.floor(Number(text));
  if (!Number.isFinite(n) || n < 1) return EARLIER_DEFAULT;
  return Math.min(n, EARLIER_MAX);
}

// Stand-in voice module when voice is switched off.
const voiceOff = () => ({
  attach(ws) {
    ws.close();
  },
  status() {
    return { ready: false, error: 'off' };
  },
  noteActive() {},
});

// Stand-in usage meter when ANVIL_USAGE=off: no key is read and nothing is fetched.
const usageOff = () => ({
  snapshot: () => ({ updatedAt: null, providers: [] }),
  refresh: async () => ({ updatedAt: null, providers: [] }),
  recordAgyTurn: () => null,
  recordAgyError: () => null,
  stop() {},
});

// The real side effects of the local model controller (server/local-model.js): commands, the server's health endpoint, process
// signals, and a process's cgroup from /proc. Commands never throw; a missing binary comes back as a failed command.
function localModelDeps(ctx) {
  return {
    config: ctx.config,
    exec: (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { encoding: 'utf8', timeout: 60000 }, (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || (err ? String(err.message) : ''),
        });
      });
    }),
    fetch: (url, opts) => fetch(url, opts),
    now: () => Date.now(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    fs,
    killPid: (pid, sig) => process.kill(pid, sig),
    log: ctx.log,
    readCgroup: (pid) => {
      try {
        const line = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find((l) => l.startsWith('0::'));
        return line ? line.slice(3) : null;
      } catch (e) {
        return null;
      }
    },
    // The PM's idle setting (pm.local.idleMinutes), read each time a check runs.
    idleMinutes: () => {
      const s = ctx.settings ? ctx.settings.get() : null;
      return s && s.pm && s.pm.local ? s.pm.local.idleMinutes : undefined;
    },
  };
}

// Stand-in PM module when server/pm.js is not there yet.
function pmMissing() {
  return {
    start() {},
    status: () => ({ status: 'down', queue: 0, model: null, sessionId: null }),
    transcript: () => [],
    send: async () => {
      throw new Error('the Project Manager is not running');
    },
    injectEvent() {},
    desktopNote() {},
    showImage: async () => {
      throw new Error('the Project Manager is not running');
    },
    sendFile: async () => {
      throw new Error('the Project Manager is not running');
    },
    secretCopy: () => {
      throw Object.assign(new Error('the Project Manager is not running'), { status: 503 });
    },
    needsAttention: async () => {
      throw new Error('the Project Manager is not running');
    },
    clearQuestions: async () => {
      throw new Error('the Project Manager is not running');
    },
    pinMessage: async () => {
      throw new Error('the Project Manager is not running');
    },
    entry: () => null,
    sendGuest: () => {
      throw Object.assign(new Error('the Project Manager is not running'), { status: 503 });
    },
    guestTurn: () => null,
    guestReplied() {},
    clearGuest() {},
    gate: () => ({ allow: false, reason: 'the Project Manager is not running' }),
    stop: async () => {},
    newConversation: async () => {},
    restart: async () => {},
  };
}

// Loads server/<name>.js and calls its create(ctx). Falls back when the file does not exist yet.
function loadPart(name, ctx, fallback) {
  const file = path.join(__dirname, `${name}.js`);
  if (!fs.existsSync(file)) {
    ctx.log(`${name}.js is missing, using a stub`);
    return fallback();
  }
  const mod = require(file);
  return typeof mod.create === 'function' ? mod.create(ctx) : mod;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

const safeEqual = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Counts the websockets the backend accepts, so the log lines for one socket share its number.
let wsSeq = 0;

// The route for a log line: every terminal shows as /term, and only printable characters are kept.
const wsLabel = (p) => (p.startsWith('/term/') ? '/term' : p.replace(/[^\x21-\x7e]/g, '?').slice(0, 200));

// Logs a websocket the backend accepted: its open now, and its close later with the code, reason, duration and queue.
function trackSocket(log, ws, route) {
  const id = ++wsSeq;
  const openedAt = Date.now();
  ws.wsRoute = route;
  ws.wsId = id;
  log(`ws open ${route} #${id}`);
  ws.on('close', (code, reason) => {
    const dur = ((Date.now() - openedAt) / 1000).toFixed(1);
    const text = String(reason || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
    log(`ws close ${route} #${id} code=${code} reason=${text} dur=${dur} queued=${ws.bufferedAmount}`);
  });
}

// The extra headers for an answer that must never be kept by a browser or a cache (the secret copy reveal). Only its route has them.
const NO_STORE = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0', 'X-Content-Type-Options': 'nosniff' };

// Sends a JSON answer. extra (optional) adds headers, e.g. NO_STORE for one route.
function sendJson(res, status, obj, extra) {
  if (res.headersSent) return;
  const text = JSON.stringify(obj === undefined ? { ok: true } : obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

// The media type of a request's Content-Type, without its parameters: "video/mp4; codecs=avc1" gives "video/mp4".
function mediaTypeOf(header) {
  return String(header || '').split(';')[0].trim().toLowerCase();
}

// Reads a raw body (the bytes as they were sent, not JSON). Resolves with a Buffer; past limit it is a 413, as readBody.
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(fail(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Reads a JSON body. Empty body gives {}; a non-object gives {}. limit is the most bytes allowed (1 MB by default).
function readBody(req, limit = BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(fail(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      let value;
      try {
        value = JSON.parse(text);
      } catch (e) {
        return reject(fail(400, 'invalid JSON'));
      }
      resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
    });
    req.on('error', reject);
  });
}

// Builds the context, starts everything, and listens. Resolves with { ctx, close }.
// overrides.env replaces process.env (tests use it); overrides.log replaces the console logger.
async function start(overrides = {}) {
  const config = configModule.load(overrides.env || process.env);
  const log = overrides.log || ((msg) => console.log(`[anvil] ${msg}`));
  const bus = new EventEmitter();
  bus.setMaxListeners(100);
  const ctx = { config, bus, store, settings: null, projects: null, agents: null, tmux: null, terminals: null, pm: null, voice: null, usage: null, docs: null, doclinks: null, guest: null, tabs: null, log };

  // The PM's own token (memory only). The PM child gets it, not the owner's token, so a guest turn can lock the PM (see authorized).
  ctx.pmToken = crypto.randomBytes(32).toString('hex');
  ctx.settings = require('./settings').create(ctx);
  // Open tabs, saved on the server so every device sees the same list. Made here, so it exists before any route runs.
  ctx.tabs = require('./tabs').create(ctx);
  ctx.projects = require('./projects').create(ctx);
  ctx.tmux = require('./tmux').create(ctx);
  ctx.agents = require('./agents').create(ctx);
  ctx.terminals = require('./terminals').create(ctx);
  ctx.voice = config.voiceEnabled ? loadPart('voice', ctx, voiceOff) : voiceOff();
  // The usage meter reads provider keys from their files, so ANVIL_USAGE=off keeps it out entirely (the tests use this).
  ctx.usage = config.env.ANVIL_USAGE === 'off' ? usageOff() : require('./usage').create(ctx, overrides.usageSources);
  // The local Qwen4 model (server/local-model.js): wakes on its GPU card for a PM turn, and unloads when idle. Made before ctx.pm.
  ctx.localModel = require('./local-model').createLocalModel(localModelDeps(ctx));
  // Images the owner attaches to PM messages. The folder is made here, so it exists before the first upload.
  ctx.images = require('./images').create(ctx);
  // Files the owner attaches (uploaded in chunks) and files the PM sends the owner. The folder is made here, like the images folder.
  ctx.files = require('./files').create(ctx);
  // Unread markers for the PM's replies. The list is saved in the PM folder, so it survives a restart.
  ctx.unread = require('./unread').create(ctx);
  // Open questions asked by the PM (server/questions.js): saved in <home>/pm/questions.json, survive restarts & devices.
  ctx.questions = require('./questions').create(ctx);
  ctx.recordings = require('./recordings').create(ctx, overrides.recordings);
  const systemSummary = overrides.systemSummary || require('./system/summary').create();
  ctx.projectBars = require('./project-bars').create(config.home, () => ctx.projects.list());
  // Pinned messages (the owner's and the PM's). The list is saved in the PM folder, like the unread list.
  ctx.pins = require('./pins').create(ctx);
  // Secret boxes: the owner pastes a secret straight into a file, and the PM is told only that it was saved (server/secretbox.js).
  // Nothing is kept on disk; a test can pass a shorter box time (secretTtlMs).
  // A saved secret box file is remembered for secret copy (server/secretcopy.js), so the PM can hand it to the owner later.
  ctx.secretbox = require('./secretbox').create(ctx, { ttlMs: overrides.secretTtlMs, onWritten: (realPath) => ctx.secretcopy.remember(realPath) });
  // Secret copy: the PM hands the owner a key he copies with one click, and its value never shows in chat (server/secretcopy.js).
  // The grants live in memory; the list of remembered files is kept in the Anvil home (secretcopy/allowed.json).
  ctx.secretcopy = require('./secretcopy').create(ctx, { grantTtlMs: overrides.secretCopyGrantTtlMs, tokenTtlMs: overrides.secretCopyTokenTtlMs });
  // The owner's current view, as each device reports it (POST /api/view). The PM reads it to tag a picture it shows on a doc tab.
  ctx.presence = require('./presence').create(ctx);
  // The Studio modes (M2: Web mode): the shared workspace, its commands, uploads and the keyed preview, in <home>/studio
  // (server/studio/, ES modules ported from Anvil Studio). Its changes go out on the bus as studio.* messages (see below).
  const studioModule = await import('./studio/routes.mjs');
  ctx.studio = studioModule.createStudio({
    home: config.home,
    bus,
    // How many Anvil pages are connected (clients is made further down; this is only called once a request comes in).
    clients: () => clients.size,
    // The Studio mode the owner's device last reported (presence.js), or null for Home.
    mode: () => {
      const v = ctx.presence.latestView();
      return v && v.kind === 'studio' ? v.mode : null;
    },
    pm: () => ctx.pm,
    env: config.env,
    // The folders a file on this computer may be copied from (asset_add_file): the Iteration Viewer's.
    localRoots: () => require('./iterations').rootsNow(config, ctx.settings),
    ownHosts: config.guestBaseUrl ? [new URL(config.guestBaseUrl).hostname] : [],
  });
  // Shared docs (the owner and the PM edit them together). Made before ctx.pm, which the digest reads when it sends.
  ctx.docs = require('./docs').create(ctx);
  // Folders linked to a doc, and the pictures and links it shows. Made after the docs, which it reads (and seeds one link in).
  ctx.doclinks = require('./doclinks').create(ctx, ctx.docs);
  // Guest share: a friend the owner invites into one doc tree, on its own port (the guest server starts after the main one listens).
  ctx.guest = require('./guest').create(ctx);
  ctx.desktop = require('./desktop').create(ctx);
  // The live Iteration Viewer (server/iterations.js): reference and newest pictures of a folder, in <home>/iterations.json.
  ctx.iterations = require('./iterations').create(ctx);
  // The first run (server/setup.js): the agents' logins and keys, the local server address, and the finish step. The owner only.
  ctx.setup = require('./setup').create(ctx, { requireOwner: (req) => requireRole(req, 'owner') });
  // Streamed web tabs: one headless Chrome for the sites that refuse to be shown in a frame (server/stream.js). Nothing starts until one is opened.
  ctx.stream = require('./stream').create(ctx);

  await ctx.tmux.ensureServer();
  await ctx.agents.reconcile();
  // A stopped or removed agent loses its tab, so every device closes it. Only the agent tabs go; done agents keep theirs.
  const dropAgentTab = (id) => ctx.tabs.closeWhere((t) => t.kind === 'agent' && t.id === id);
  // Tabs saved before that: once at startup, an agent tab whose agent is gone or stopped is dropped.
  const knownStatus = new Map(ctx.agents.list().map((a) => [a.id, a.status]));
  ctx.tabs.closeWhere((t) => t.kind === 'agent' && (!knownStatus.has(t.id) || knownStatus.get(t.id) === 'stopped'));

  // PM child processes of this backend for this data folder. The PM is run with --mcp-config <home>/mcp.json,
  // which is how they are told apart from headless runs (no --input-format) and from other data folders.
  function pmPids() {
    const needle = path.join(config.home, 'mcp.json');
    // A project PM's config is in its own folder under <home>/ppm/ (server/ppm.js).
    const ppmNeedle = path.join(config.home, 'ppm') + path.sep;
    return new Promise((resolve) => {
      execFile('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }, (err, stdout) => {
        if (err) return resolve([]);
        const pids = [];
        for (const line of String(stdout).split('\n')) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!m || Number(m[2]) !== process.pid) continue;
          if (m[3].includes('--input-format') && (m[3].includes(needle) || m[3].includes(ppmNeedle))) pids.push(Number(m[1]));
        }
        resolve(pids);
      });
    });
  }

  function state() {
    // The newest 300 transcript entries (transcriptMore: there are older ones). Agents' long texts are cut (snapshotCopy).
    const tail = ctx.pm.transcriptTail(SNAPSHOT_TRANSCRIPT);
    return {
      projects: ctx.projects.list(),
      agents: ctx.agents.list().map((a) => snapshotCopy(a)),
      carrierQueue: ctx.agents.carrierQueue ? ctx.agents.carrierQueue() : [],
      pm: ctx.pm.status(),
      transcript: tail.entries,
      transcriptMore: tail.more,
      unread: ctx.unread.list(),
      questions: ctx.questions.list(),
      pins: ctx.pins.list(),
      settings: ctx.settings.get(),
      // The optional parts this machine has; the page hides what belongs to a missing one.
      extras: extras(config),
      // The models the signed-in CLIs listed (server/carrier-models.js), which join the page's own model list.
      pmModels: ctx.setup.addedModels(),
      tabs: ctx.tabs.get(),
      voice: ctx.voice.status(),
      usage: ctx.usage.snapshot(),
      docs: ctx.docs.list(),
      // The secret boxes still open (their labels and paths only; the content is never kept).
      secretBoxes: ctx.secretbox.pending(),
      // The secret copies still in memory: their copy count and whether they expired (no path, no value).
      secretCopies: ctx.secretcopy.states(),
    };
  }

  /** The project a request's token belongs to when it is a project PM's, else null. */
  const callerProject = (req) => ppmProjectOf(roleOf(req, new URL(req.url, 'http://127.0.0.1'), false));

  /** The project of a request from a project PM, for the routes only a project PM may use. Any other caller is refused (403). */
  function projectOfCaller(req) {
    const project = callerProject(req);
    if (project === null) throw fail(403, 'only a project PM may use this route');
    return project;
  }

  /** Refuses (403) any caller but the owner and the main PM. */
  function requireOwnerOrPm(req) {
    const role = roleOf(req, new URL(req.url, 'http://127.0.0.1'), false);
    if (role !== 'owner' && role !== 'pm') throw fail(403, `only ${ownerName()} or the main PM may use this route`);
  }

  /** Who a Studio change is by, for its history step: "PM" for the main PM's token, "you" for the owner's. */
  const studioBy = (req) => (roleOf(req, new URL(req.url, 'http://127.0.0.1'), false) === 'pm' ? 'PM' : 'you');

  /** The PM a request is for: the caller's own project PM, or else the main PM (pictures, files, attention, pins and the gate). */
  function pmOf(req) {
    const project = callerProject(req);
    return project === null ? ctx.pm : ctx.ppm.get(project);
  }

  /**
   * Whether a project PM may point a route at this file (a picture, a file, a doc import). A file outside the data folder is
   * fine. A file in the data folder is only fine in the project PM's own folder (<home>/ppm/<project>), since the rest of the
   * data folder holds the main PM's folder and the other projects' tokens. Symlinks are followed.
   */
  function ppmFileOk(project, file) {
    const real = (f) => {
      try {
        return fs.realpathSync(f);
      } catch (e) {
        return path.resolve(f);
      }
    };
    const home = real(config.home);
    const target = real(path.resolve(file));
    if (target !== home && !target.startsWith(home + path.sep)) return true;
    const own = path.join(home, 'ppm', project);
    return target === own || target.startsWith(own + path.sep);
  }

  /**
   * A project PM's request, checked against its own project (the project of its token) before its route runs. Refuses (403)
   * what is in another project. A new agent is forced into the project and its own chat, and an agent list is filtered; the
   * server sets these, never the PM. Returns { body, query } for the route. ppmAfter does the steps that come after a route.
   */
  function ppmScope(project, method, p, body, query) {
    for (const key of ['path', 'picture']) {
      if (typeof body[key] === 'string' && !ppmFileOk(project, body[key])) throw fail(403, 'that file is not one a project PM may use');
    }
    // A doc is the project's when its top-level doc is (projectOf). The doc is looked up as the route would look it up.
    const ownDoc = (ref) => {
      const doc = ctx.docs.findDoc(ref);
      if (ctx.docs.projectOf(doc.id) !== project) throw fail(403, 'that doc is in another project');
      return doc;
    };
    // A chat a project PM may name: a doc of its project, or its own project PM ("ppm:<project>"). The PM tab is not its own.
    const ownChat = (chat) => {
      const ref = namedIn(chat);
      if (ref !== null && ref.startsWith('ppm:')) {
        if (ref !== `ppm:${project}`) throw fail(403, 'that chat is in another project');
        return;
      }
      if (ref === null || ref === 'pm') throw fail(403, 'that chat is in another project');
      ownDoc(ref);
    };
    if (method === 'POST' && p === '/api/agents') {
      body.project = project;
      delete body.from;
      if (namedIn(body.chat) === null) body.chat = `ppm:${project}`;
      ownChat(body.chat);
      return { body, query };
    }
    if (method === 'GET' && p === '/api/agents') return { body, query: new URLSearchParams({ project }) };
    const agent = /^\/api\/agents\/([^/]+)\//.exec(p);
    if (agent) {
      if (ctx.agents.get(decodeURIComponent(agent[1])).projectName !== project) throw fail(403, 'that agent is in another project');
      if (method === 'POST' && p.endsWith('/chat')) ownChat(body.chat);
      return { body, query };
    }
    if (method === 'GET' && p === '/api/docs') return { body, query };
    if (method === 'POST' && p === '/api/docs') {
      // A sub-page sits under a doc of the project. A new top-level doc gets the project after it is made (ppmAfter).
      if (namedIn(body.parent) !== null) ownDoc(namedIn(body.parent));
      return { body, query };
    }
    if (method === 'POST' && p === '/api/docs/import_markdown') {
      if (namedIn(body.replace_doc) !== null) ownDoc(namedIn(body.replace_doc));
      if (namedIn(body.parent) !== null) ownDoc(namedIn(body.parent));
      return { body, query };
    }
    const doc = /^\/api\/docs\/([^/]+)(\/|$)/.exec(p);
    if (doc) {
      const found = ownDoc(decodeURIComponent(doc[1]));
      if (method === 'POST' && p.endsWith('/move')) {
        // A sub-page cannot leave its project by going to the top level; a doc can only go under a doc of the project.
        if (namedIn(body.parent) !== null) ownDoc(namedIn(body.parent));
        else if (found.parent) throw fail(403, 'a sub-page cannot leave its project');
      }
      return { body, query };
    }
    // A picture or a file shown in a chat: that chat must be the project's own (no doc means the chat of the turn).
    if (method === 'POST' && (p === '/api/pm/show_image' || p === '/api/pm/send_file') && namedIn(body.doc) !== null) ownChat(body.doc);
    return { body, query };
  }

  /**
   * The steps that come after a route, for a project PM: the doc list shows only the project's docs, and a new top-level doc (or a
   * top-level import) gets the project. out is what the route answered.
   */
  function ppmAfter(project, method, p, body, out) {
    if (method === 'GET' && p === '/api/docs' && out && Array.isArray(out.docs)) {
      return { docs: out.docs.filter((d) => d.project === project) };
    }
    const newTopLevel = (method === 'POST' && p === '/api/docs') || (method === 'POST' && p === '/api/docs/import_markdown' && namedIn(body.replace_doc) === null);
    if (newTopLevel && namedIn(body.parent) === null && out && out.id) {
      ctx.docs.setProject(out.id, project);
      return { ...out, project };
    }
    return out;
  }

  // Each route: method, path pattern, and a handler (match, body, query) returning the JSON reply.
  const param = (m) => decodeURIComponent(m[1]);
  const routes = [
    { method: 'GET', re: /^\/api\/state$/, fn: () => state() },
    { method: 'GET', re: /^\/api\/projects$/, fn: () => ctx.projects.list() },
    { method: 'POST', re: /^\/api\/projects$/, fn: (m, b) => ctx.projects.create(b) },
    { method: 'POST', re: /^\/api\/projects\/add$/, fn: (m, b) => ctx.projects.add(b.path) },
    { method: 'GET', re: /^\/api\/projects\/brief$/, fn: (m, b, q) => ctx.projects.brief(q.get('project') || '') },
    { method: 'POST', re: /^\/api\/projects\/archive$/, fn: (m, b) => ctx.projects.archive(b.project, b.archived) },
    // A project's default chat: { project, chat } (doc id or title, "pm" or null). Returns { ok, project, chat }.
    { method: 'POST', re: /^\/api\/projects\/chat$/, fn: (m, b) => ctx.projects.setChat(b.project, b.chat) },
    { method: 'POST', re: /^\/api\/projects\/refresh$/, fn: (m, b) => ctx.projects.refresh(b.project) },
    { method: 'GET', re: /^\/api\/projects\/todos$/, fn: (m, b, q) => ctx.projects.todos(q.get('project') || '', q.get('all') === '1') },
    { method: 'POST', re: /^\/api\/projects\/todos$/, fn: (m, b) => ctx.projects.addTodo(b.project, b.text) },
    { method: 'POST', re: /^\/api\/projects\/todos\/([^/]+)$/, fn: (m, b) => ctx.projects.updateTodo(b.project, param(m), b.state, b.reason) },
    // The model ids the PM can run on, the ones the signed-in CLIs listed included (the set_pm_model tool shows them).
    { method: 'GET', re: /^\/api\/pm\/models$/, fn: () => ({ models: offeredPmModels(extras(config)) }) },
    {
      method: 'PUT',
      re: /^\/api\/pm\/model$/,
      fn: (m, b) => {
        const model = String(b.model || '');
        if (!ACCEPTED_PM_MODELS.includes(model)) throw fail(400, `model must be one of ${offeredPmModels(extras(config)).join(', ')}`);
        // An effort sent with the model is checked first, so an invalid one saves nothing. Without one, a model change
        // clears the saved effort (settings.update does that), and the same model keeps its effort.
        const pm = { model };
        if (b.effort !== undefined) pm.effort = cleanEffort(b.effort, model);
        ctx.settings.update({ pm });
        return { ok: true, model, effort: effortFor(model, ctx.settings.get().pm.effort) };
      },
    },
    {
      method: 'PUT',
      re: /^\/api\/pm\/effort$/,
      fn: (m, b) => {
        // The field must be sent (null or '' for the default), so a call with no effort does not reset the saved one.
        if (b.effort === undefined) throw fail(400, 'effort is required: low, medium, high, xhigh, max, or null for the default');
        const model = ctx.settings.get().pm.model;
        const effort = cleanEffort(b.effort, model);
        ctx.settings.update({ pm: { effort } });
        return { ok: true, effort: effortFor(model, effort) };
      },
    },
    { method: 'GET', re: /^\/api\/agents$/, fn: (m, b, q) => ctx.agents.list({ project: q.get('project') || undefined }) },
    // One agent in full: its task and last message are not cut, as the snapshot's copies may be (snapshotCopy).
    { method: 'GET', re: /^\/api\/agents\/([^/]+)$/, fn: (m) => ctx.agents.get(param(m)) },
    { method: 'POST', re: /^\/api\/agents$/, fn: (m, b) => {
      const safe = b && typeof b === 'object' ? { ...b } : {};
      delete safe.internal;
      delete safe._fromQueue;
      delete safe.workDir;
      return ctx.agents.start(safe);
    } },
    {
      method: 'POST',
      re: /^\/api\/agents\/([^/]+)\/send$/,
      fn: async (m, b) => ctx.agents.send(param(m), b.text),
    },
    // Changes a running agent's effort without losing its conversation (agents.js setEffort). the owner's and the PM's tokens both
    // reach it, as they reach /send.
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/effort$/, fn: (m, b) => ctx.agents.setEffort(param(m), b.effort) },
    // Moves where a running agent's next events, pictures and files go: { chat } (a doc id or title, "pm" or null for the PM
    // tab). Its old rows stay where they were (agents.js setChat). Returns the agent.
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/chat$/, fn: (m, b) => ctx.agents.setChat(param(m), b.chat) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/stop$/, fn: (m) => ctx.agents.stop(param(m)) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/resume$/, fn: (m, b) => ctx.agents.resume(param(m), b || {}) },
    { method: 'GET', re: /^\/api\/carriers\/limits$/, fn: () => ({ ...ctx.agents.carrierLimits(), usage: carrierUsage.accounts(ctx.usage.snapshot()) }) },
    { method: 'POST', re: /^\/api\/carriers\/([^/]+)\/resume$/, fn: (m, b) => ctx.agents.resumeCarrier(param(m), b || {}) },
    { method: 'DELETE', re: /^\/api\/carriers\/queue\/([^/]+)$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.agents.cancelQueued(param(m))) },
    { method: 'POST', re: /^\/api\/carriers\/queue\/([^/]+)\/cancel$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.agents.cancelQueued(param(m))) },
    // Screen recordings (server/recordings.js): only the owner may start, upload, finish or cancel; the main PM may list, ask (shows a one-click prompt) or stop.
    { method: 'GET', re: /^\/api\/recordings$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.recordings.list()) },
    { method: 'POST', re: /^\/api\/recordings\/start$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.recordings.start(b)) },
    { method: 'POST', re: /^\/api\/recordings\/([^/]+)\/chunk$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.recordings.chunk(param(m), b.buf, { seq: q.get('seq') })) },
    { method: 'POST', re: /^\/api\/recordings\/([^/]+)\/finish$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.recordings.finish(param(m), b)) },
    { method: 'POST', re: /^\/api\/recordings\/([^/]+)\/cancel$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.recordings.cancel(param(m))) },
    { method: 'POST', re: /^\/api\/recordings\/request$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.recordings.request(b)) },
    { method: 'POST', re: /^\/api\/recordings\/stop$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.recordings.stop(b)) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/promote$/, fn: (m) => ctx.agents.promote(param(m)) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/show$/, fn: (m, b) => ctx.agents.show(param(m), { popout: !!b.popout }) },
    // Puts a shared doc's tab in front of the owner. clients is how many screens are connected now (0: it opens when he next opens Anvil).
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/show$/, fn: (m) => ({ ...ctx.docs.show(param(m)), clients: clients.size }) },
    { method: 'GET', re: /^\/api\/agents\/([^/]+)\/read$/, fn: (m) => ctx.agents.read(param(m)) },
    // Claude's menu in a headed agent's terminal (agent-choice.js): read it, pick an option { n, label }, or press Escape on it.
    { method: 'GET', re: /^\/api\/agents\/([^/]+)\/choice$/, fn: (m) => ctx.agents.choice(param(m)) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/choice$/, fn: (m, b) => ctx.agents.choose(param(m), b.n, b.label) },
    { method: 'POST', re: /^\/api\/agents\/([^/]+)\/choice\/cancel$/, fn: (m) => ctx.agents.cancelChoice(param(m)) },
    { method: 'DELETE', re: /^\/api\/agents\/([^/]+)$/, fn: (m) => ctx.agents.remove(param(m)) },
    // One image: { type, data (base64), thumb?, name? }. Returns { id, type, bytes }.
    { method: 'POST', re: /^\/api\/pm\/images$/, fn: (m, b) => ctx.images.save(b) },
    // size=thumb gives the small preview when there is one; size=original gives the full-size copy (404 when none); the default is the full image.
    { method: 'GET', re: /^\/api\/pm\/images\/([^/]+)$/, fn: (m, b, q) => ctx.images.get(param(m), q.get('size') || 'full') },
    // The original of a picture: { type, data (base64) } -> { id, type, bytes }. Sent after the picture itself.
    { method: 'POST', re: /^\/api\/pm\/images\/([^/]+)\/original$/, fn: (m, b) => ctx.images.saveOriginal(param(m), b) },
    // A file, in pieces. start: { name, type?, size } -> { id, chunkBytes, received, done }.
    { method: 'POST', re: /^\/api\/pm\/files$/, fn: (m, b) => ctx.files.start(b) },
    // One piece: { offset, data (base64) } -> { id, received, done }, plus name, type and bytes on the last one.
    { method: 'POST', re: /^\/api\/pm\/files\/([^/]+)\/chunk$/, fn: (m, b) => ctx.files.chunk(param(m), b.offset, b.data) },
    { method: 'GET', re: /^\/api\/pm\/files\/([^/]+)$/, fn: (m) => ctx.files.meta(param(m)) },
    // One piece of a finished file, from ?offset=<n> (default 0): { id, offset, data (base64), next, done }.
    { method: 'GET', re: /^\/api\/pm\/files\/([^/]+)\/data$/, fn: (m, b, q) => ctx.files.data(param(m), q.get('offset')) },
    {
      method: 'POST',
      re: /^\/api\/pm\/send$/,
      // The fourth argument is the client tag for this request (see handleHttp): the owner's client and place.
      fn: async (m, b, q, tag) => {
        const text = String(b.text || '');
        // Up to 4 images, each one an id from POST /api/pm/images. A message may be images only, with no text.
        const images = b.images === undefined || b.images === null ? [] : b.images;
        if (!Array.isArray(images) || !images.every((id) => typeof id === 'string')) throw fail(400, 'images must be a list of ids');
        if (images.length > 4) throw fail(400, 'at most 4 images per message');
        if (!images.every((id) => ctx.images.has(id))) throw fail(400, 'unknown image');
        // Up to 4 files, each one a finished id from POST /api/pm/files. Files may be sent with no text, too.
        const files = b.files === undefined || b.files === null ? [] : b.files;
        if (!Array.isArray(files) || !files.every((id) => typeof id === 'string')) throw fail(400, 'files must be a list of ids');
        if (files.length > 4) throw fail(400, 'at most 4 files per message');
        if (!files.every((id) => ctx.files.has(id))) throw fail(400, 'unknown file');
        if (!text.trim() && images.length === 0 && files.length === 0) throw fail(400, 'message is empty');
        // The page that sent it gets the spoken reply (voice.js noteActive). Missing ids are fine.
        ctx.voice.noteActive(typeof b.clientId === 'string' ? b.clientId : '');
        // The tab the owner had open (b.view, optional) reaches the PM as a note; pm.js checks its fields.
        // A project PM's view (or a doc in its project's tree) takes the message; any other view takes the main PM.
        const target = ctx.ppm ? ctx.ppm.pmFor(b.view) : ctx.pm;
        await target.send(text, b.source || 'typed', images, files, b.view, tag);
        return { ok: true };
      },
    },
    // The PM's tool gate (bin/anvil-pm-gate asks this before each tool call): { allow } or { allow: false, reason }.
    { method: 'GET', re: /^\/api\/pm\/gate$/, fn: (m, b, q, tag, req) => pmOf(req).gate(q.get('tool') || '', q.get('bg') === '1') },
    { method: 'POST', re: /^\/api\/pm\/stop$/, fn: async () => (await ctx.pm.stop(), { ok: true }) },
    { method: 'POST', re: /^\/api\/pm\/new$/, fn: async () => (await ctx.pm.newConversation(), { ok: true }) },
    { method: 'POST', re: /^\/api\/pm\/restart$/, fn: async () => (await ctx.pm.restart(), { ok: true }) },
    // The local Qwen4 model: its state for the PM tab's banner, and a manual release (unload it and resume the paused jobs).
    { method: 'GET', re: /^\/api\/local-model$/, fn: () => ctx.localModel.status() },
    { method: 'POST', re: /^\/api\/local-model\/release$/, fn: () => ctx.localModel.release('manual') },
    // A picture the PM shows the owner from a file on disk: { path (absolute), caption?, doc? }. doc is a doc id or title, or "pm"
    // for the PM tab; without it the picture goes with the chat of the turn. Returns { id, type, bytes }.
    { method: 'POST', re: /^\/api\/pm\/show_image$/, fn: (m, b, q, tag, req) => pmOf(req).showImage(b.path, b.caption, b.doc) },
    // A file on disk the PM sends the owner: { path (absolute), caption?, doc? } (doc as for show_image). Returns { id, name, type, bytes }.
    { method: 'POST', re: /^\/api\/pm\/send_file$/, fn: (m, b, q, tag, req) => pmOf(req).sendFile(b.path, b.caption, b.doc) },
    // Unread PM replies. The list: { items, count, attention }.
    { method: 'GET', re: /^\/api\/pm\/unread$/, fn: () => ctx.unread.list() },
    // Ticks these entry ids: { ids (1 to 200 ids), auto? }. With auto (seen on screen), entries that need attention stay unread.
    {
      method: 'POST',
      re: /^\/api\/pm\/unread\/read$/,
      fn: (m, b) => {
        const ids = b.ids;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 200 || !ids.every((id) => typeof id === 'string' && id !== '')) {
          throw fail(400, 'ids must be a list of 1 to 200 ids');
        }
        return ctx.unread.markRead(ids, { auto: b.auto === true });
      },
    },
    { method: 'POST', re: /^\/api\/pm\/unread\/read-all$/, fn: () => ctx.unread.markAllRead() },
    // The PM's needs_attention note: { summary }. Flags the entry for the owner.
    { method: 'POST', re: /^\/api\/pm\/attention$/, fn: (m, b, q, tag, req) => pmOf(req).needsAttention(b.summary) },
    { method: 'GET', re: /^\/api\/system\/summary$/, headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), systemSummary()) },
    { method: 'GET', re: /^\/api\/project-bars$/, headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.projectBars.list()) },
    { method: 'POST', re: /^\/api\/project-bars$/, headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.projectBars.change(b)) },
    { method: 'GET', re: /^\/api\/pm\/questions$/, fn: () => ctx.questions.list() },
    {
      method: 'POST',
      re: /^\/api\/pm\/questions\/clear$/,
      fn: (m, b, q, tag, req) => {
        const ids = b.ids === undefined ? [] : b.ids;
        if (!Array.isArray(ids) || ids.length > 200 || !ids.every((id) => typeof id === 'string' && id !== '')) {
          throw fail(400, 'ids must be a list of up to 200 ids');
        }
        return pmOf(req).clearQuestions(ids);
      },
    },
    { method: 'POST', re: /^\/api\/pm\/questions\/([^/]+)\/dismiss$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.questions.dismiss(param(m))) },
    // Secret boxes (server/secretbox.js). The PM opens a box and waits for the owner to save or cancel it; only the PM may open or wait,
    // only the owner may save or cancel (requireRole). The content goes straight to the file and is never in a reply.
    { method: 'POST', re: /^\/api\/pm\/secret$/, fn: (m, b, q, tag, req) => (requireRole(req, 'pm'), ctx.secretbox.open(b)) },
    { method: 'GET', re: /^\/api\/pm\/secret\/([^/]+)\/wait$/, fn: (m, b, q, tag, req) => (requireRole(req, 'pm'), ctx.secretbox.wait(param(m))) },
    { method: 'POST', re: /^\/api\/secret\/([^/]+)\/save$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.secretbox.save(param(m), b)) },
    { method: 'POST', re: /^\/api\/secret\/([^/]+)\/cancel$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.secretbox.cancel(param(m))) },
    // Secret copy (server/secretcopy.js). The PM hands over a key (its card goes in the owner's chat); the owner asks for a one-time token
    // for a copy, then gives the token back for the value. The reveal answer is the only one with the value, so it is never cached.
    { method: 'POST', re: /^\/api\/pm\/secret_copy$/, fn: (m, b, q, tag, req) => (requireRole(req, 'pm'), ctx.secretcopy.offer(b)) },
    { method: 'POST', re: /^\/api\/secret-copy\/([^/]+)\/token$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.secretcopy.mint(param(m), b)) },
    { method: 'POST', re: /^\/api\/secret-copy\/reveal$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.secretcopy.reveal(b)) },
    // Pinned messages. The list: { items, count }, newest pin first.
    { method: 'GET', re: /^\/api\/pm\/pins$/, fn: () => ctx.pins.list() },
    // Pins a the owner or PM message: { id }. The id must be a message in the transcript (404 otherwise).
    {
      method: 'POST',
      re: /^\/api\/pm\/pins$/,
      fn: (m, b) => {
        const found = ctx.pm.entry(b.id);
        if (!found) throw fail(404, 'message not found');
        return ctx.pins.pin(found, { by: 'owner' });
      },
    },
    // Unpins one message by its id in the path.
    { method: 'DELETE', re: /^\/api\/pm\/pins\/([^/]+)$/, fn: (m) => ctx.pins.unpin(param(m)) },
    // The entries before one message, for "Show earlier messages": { entries, more } with ?limit= entries (200 by default, at most
    // 500), oldest first. more is true when older entries exist. the owner only. 404 when the id is not in the transcript.
    {
      method: 'GET',
      re: /^\/api\/pm\/transcript\/before\/([^/]+)$/,
      fn: (m, b, q, tag, req) => {
        requireRole(req, 'owner');
        const found = ctx.pm.transcriptBefore(param(m), earlierLimit(q.get('limit')));
        if (!found) throw fail(404, 'That message is not in the chat history');
        return found;
      },
    },
    // The transcript from one message on: { entries }, with 40 entries of context before it. 404 when the id is not in the transcript.
    {
      method: 'GET',
      re: /^\/api\/pm\/transcript\/from\/([^/]+)$/,
      fn: (m) => {
        const entries = ctx.pm.transcriptFrom(param(m));
        if (!entries) throw fail(404, 'That message is not in the chat history');
        return { entries };
      },
    },
    // The PM's pin_message note: { summary, text? }. Pins the PM's reply; with text, that text is pinned as its own message.
    { method: 'POST', re: /^\/api\/pm\/pin$/, fn: (m, b, q, tag, req) => pmOf(req).pinMessage(b.summary, b.text) },
    // Whether a site lets itself be shown in a frame: { embeddable, reason? }. The web tab asks before it opens a site.
    { method: 'GET', re: /^\/api\/web\/embeddable$/, fn: (m, b, q, tag, req) => ctx.stream.embeddable(q.get('url') || '', { lan: isHomeLan(req), quick: q.get('quick') === '1' }) },
    { method: 'GET', re: /^\/api\/pm\/media$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.pm.recentMedia(q.get('limit'))) },
    { method: 'GET', re: /^\/api\/usage$/, fn: () => ctx.usage.snapshot() },
    { method: 'POST', re: /^\/api\/usage\/refresh$/, fn: () => ctx.usage.refresh() },
    { method: 'GET', re: /^\/api\/settings$/, fn: () => ctx.settings.get() },
    { method: 'PUT', re: /^\/api\/settings$/, fn: (m, b) => ctx.settings.update(b) },
    { method: 'GET', re: /^\/api\/tabs$/, fn: () => ({ tabs: ctx.tabs.get() }) },
    { method: 'PUT', re: /^\/api\/tabs$/, fn: (m, b) => ({ tabs: ctx.tabs.set(b && b.tabs) }) },
    // The view the owner has open on this device: { view: { kind: 'doc' | 'pm' | 'agent' | 'web' | 'ppm' | 'studio', docId?, project?, mode? } }
    // -> { ok: true }. A bad view is 400.
    {
      method: 'POST',
      re: /^\/api\/view$/,
      fn: (m, b) => {
        ctx.presence.set(b.view);
        // Opening a project PM's tab wakes that PM (project PM pilot), so it is ready when the owner writes.
        if (b.view && b.view.kind === 'ppm' && ctx.ppm && ctx.ppm.listed(b.view.project)) ctx.ppm.wake(b.view.project, 'opened');
        return { ok: true };
      },
    },
    // project PM pilot: the project PMs (server/ppm.js). A project PM's own routes first: its token names its project.
    { method: 'POST', re: /^\/api\/ppm\/report$/, fn: (m, b, q, tag, req) => ctx.ppm.report(projectOfCaller(req), b) },
    { method: 'POST', re: /^\/api\/ppm\/state$/, fn: (m, b, q, tag, req) => ctx.ppm.setState(projectOfCaller(req), b.text) },
    // The main PM asks a project PM a question, and waits for the answer (at most 10 minutes): { project, question }.
    {
      method: 'POST',
      re: /^\/api\/ppm\/ask$/,
      fn: (m, b, q, tag, req) => {
        requireOwnerOrPm(req);
        return ctx.ppm.ask(b.project, b.question);
      },
    },
    // A project's state card, read by the main PM or the owner. Does not wake the PM.
    {
      method: 'GET',
      re: /^\/api\/ppm\/state$/,
      fn: (m, b, q, tag, req) => {
        requireOwnerOrPm(req);
        return ctx.ppm.getState(q.get('project') || '');
      },
    },
    // Every listed project's PM status: [] while the pilot is off.
    {
      method: 'GET',
      re: /^\/api\/ppm$/,
      fn: (m, b, q, tag, req) => {
        requireOwnerOrPm(req);
        return ctx.ppm.list();
      },
    },
    // A project PM's transcript for the owner's chat: { project, entries }, the last ?tail= rows (default 500, at most 2000). the owner only.
    {
      method: 'GET',
      re: /^\/api\/ppm\/([^/]+)\/transcript$/,
      fn: (m, b, q, tag, req) => {
        requireRole(req, 'owner');
        return ctx.ppm.transcript(param(m), q.get('tail'));
      },
    },
    { method: 'POST', re: /^\/api\/ppm\/([^/]+)\/wake$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.ppm.wake(param(m), ownerLabel())) },
    { method: 'POST', re: /^\/api\/ppm\/([^/]+)\/sleep$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.ppm.sleep(param(m))) },
    // Sets or clears a top-level doc's project (the project whose PM works on it): { project } (a name, or null). the owner only.
    { method: 'POST', re: /^\/api\/docs\/([^/]+)\/project$/, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.docs.setProject(param(m), b.project)) },
    // The Studio modes (server/studio/routes.mjs). the owner and the main PM only: a project PM's token is refused (PPM_ROUTES), and the
    // PM's token is refused during a guest turn like on every route (lockRefusal). Both use the same commands; each change is
    // a named history step by "you" or "PM". The keyed preview (/api/studio/view/<key>/...) takes no token: see handleHttp.
    { method: 'GET', re: /^\/api\/studio\/state$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.publicState()) },
    { method: 'GET', re: /^\/api\/studio\/actions$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.catalog()) },
    { method: 'POST', re: /^\/api\/studio\/action$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.action(b.name, b.input, studioBy(req))) },
    // The raw file, its name in ?name= (handleHttp reads the body as bytes for this path).
    { method: 'POST', re: /^\/api\/studio\/upload$/, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.upload(q.get('name'), b.buf, studioBy(req))) },
    // The page as index.html (a download, not JSON; see route.text in handleHttp).
    {
      method: 'GET',
      re: /^\/api\/studio\/export$/,
      text: true,
      fn: (m, b, q, tag, req) => {
        requireOwnerOrPm(req);
        return { type: 'text/html; charset=utf-8', headers: { 'Content-Disposition': 'attachment; filename="index.html"' }, body: ctx.studio.exportHtml() };
      },
    },
    // Image mode: the layer PNGs as data (JSON, for the desktop app's bridge) or an upload as data for the canvas, the answer to a
    // studio.image_op question, and the page's own edit (409 when the picture changed meanwhile, with the current one).
    { method: 'GET', re: /^\/api\/studio\/image\/data\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.imageData(m[1])) },
    { method: 'GET', re: /^\/api\/studio\/image\/asset\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.imageAsset(decodeURIComponent(m[1]))) },
    // 3D mode: an uploaded model as data, for the page to parse. Its 3d_look pictures come back through the answer route below.
    { method: 'GET', re: /^\/api\/studio\/3d\/asset\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.modelData(decodeURIComponent(m[1]))) },
    { method: 'GET', re: /^\/api\/studio\/3d\/land\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.landData(decodeURIComponent(m[1]))) },
    { method: 'GET', re: /^\/api\/studio\/3d\/land\/([^/]+)\/art$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.landArt(decodeURIComponent(m[1]))) },
    { method: 'GET', re: /^\/api\/studio\/3d\/land\/([^/]+)\/model\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.landModel(decodeURIComponent(m[1]), decodeURIComponent(m[2]))) },
    { method: 'POST', re: /^\/api\/studio\/image\/answer$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.studio.imageAnswer(b)) },
    {
      method: 'POST',
      re: /^\/api\/studio\/image\/commit$/,
      headers: NO_STORE,
      fn: (m, b, q, tag, req) => {
        requireOwnerOrPm(req);
        const r = ctx.studio.imageCommit(b, studioBy(req));
        return r.status === 200 ? r.body : new Reply(r.status, r.body);
      },
    },
    // The preview's address (/api/studio/view/<key>) for the owner's page, and a new key. the owner only: the PM has no use for the key.
    { method: 'GET', re: /^\/api\/studio\/preview-key$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.studio.previewPrefix()) },
    { method: 'POST', re: /^\/api\/studio\/preview-key\/rotate$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireRole(req, 'owner'), ctx.studio.rotateKey()) },
    // The Iteration Viewer (server/iterations.js): the owner and the main PM only (a project PM's token is refused by PPM_ROUTES). Its pictures
    // are GET /api/iterations/<id>/image (rawRoutes below).
    { method: 'GET', re: /^\/api\/iterations$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.iterations.list()) },
    { method: 'POST', re: /^\/api\/iterations$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.iterations.set(b)) },
    { method: 'GET', re: /^\/api\/iterations\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.iterations.detail(param(m))) },
    { method: 'POST', re: /^\/api\/iterations\/([^/]+)\/remove$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.iterations.remove(param(m))) },
    { method: 'POST', re: /^\/api\/iterations\/([^/]+)\/show$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwnerOrPm(req), ctx.iterations.show(param(m))) },
    ...ctx.desktop.routes,
    ...permissions.routes(ctx),
    // The owner's name for the PM and the labels (set_owner_name in bin/anvil-mcp). The name given by ANVIL_OWNER_NAME or the local file still wins.
    { method: 'POST', re: /^\/api\/owner\/name$/, fn: (m, b) => {
      if (!b || typeof b.name !== 'string') throw Object.assign(new Error('name must be text'), { status: 400 });
      ctx.settings.update({ owner: { name: b.name } });
      return { name: require('./local').ownerName() };
    } },
    ...ctx.setup.routes,
    ...ctx.docs.routes,
    ...ctx.doclinks.routes,
    ...ctx.guest.routes,
    // The guest PM routes (/api/guest/pm/...) come from the guest module, when it has them. The guard above refuses them unless
    // a guest turn is running and the PM's token is used.
    ...(ctx.guest && ctx.guest.pmRoutes ? ctx.guest.pmRoutes : []),
    {
      method: 'POST',
      re: /^\/hook$/,
      fn: (m, b, q, tag, req) => {
        // A hook token (see handleHttp) may report only for its own agent.
        if (req.hookAgent && !(b.payload && b.payload.anvilAgentId === req.hookAgent)) throw fail(403, 'a hook token reports for its own agent only');
        // Always 200 once authorized: a hook must never fail loudly.
        try {
          ctx.agents.handleHook(b.event, b.payload);
        } catch (e) {
          log(`hook failed: ${e.message}`);
        }
        return { ok: true };
      },
    },
  ];

  /**
   * Whose token a request carries: 'owner' (config.token), 'pm' (ctx.pmToken, the PM child's own), or null. A query token
   * counts only where allowQuery is set (see handleHttp).
   */
  function roleOf(req, url, allowQuery) {
    const header = req.headers.authorization || '';
    const match = /^Bearer (.+)$/.exec(header);
    const given = match ? match[1] : allowQuery ? url.searchParams.get('token') || '' : '';
    if (given === '') return null;
    if (safeEqual(given, config.token)) return 'owner';
    if (safeEqual(given, ctx.pmToken)) return 'pm';
    // A project PM's own token: 'ppm:<project>' while that PM is up (server/ppm.js compares it the same way).
    return ctx.ppm ? ctx.ppm.roleOf(given) : null;
  }

  /**
   * Refuses the request (403) unless it carries the given role's token. Used by the secret box routes, which each belong to one role.
   */
  function requireRole(req, role) {
    if (roleOf(req, new URL(req.url, 'http://127.0.0.1'), false) !== role) {
      throw fail(403, role === 'pm' ? 'only the PM may use this route' : `only ${ownerName()} may use this route`);
    }
  }

  /**
   * True when the request carries the owner's token, or the PM's token too when pmOk is set. Websockets pass pmOk false, so the
   * PM's token cannot open them.
   */
  function authorized(req, url, allowQuery, pmOk = true) {
    const role = roleOf(req, url, allowQuery);
    // A project PM's token passes here like the main PM's; handleHttp then checks its routes (PPM_ROUTES). Websockets pass pmOk false.
    return role === 'owner' || (pmOk && (role === 'pm' || ppmProjectOf(role) !== null));
  }

  // Every guest route except the PM's own (/api/guest/pm/...) is the owner's: the PM's token is refused on it, turn or no turn.
  const GUEST_NOT_PM_RE = /^\/api\/guest\/(?!pm\/)/;

  /**
   * The guest-turn lock (see pm.guestTurn in server/pm.js). Returns the reason a request is refused, or null when it may go on.
   * While a guest turn runs, the PM's token may call only GET /api/pm/gate and the guest PM routes (/api/guest/pm/...). The
   * guest PM routes need the PM's token and a running guest turn, so the owner's token and an idle PM are refused on them.
   */
  function lockRefusal(role, method, p) {
    const turn = ctx.pm && typeof ctx.pm.guestTurn === 'function' ? ctx.pm.guestTurn() : null;
    // Any PM (the main one or a project PM) may not use the guest routes that are the owner's.
    if (role !== 'owner' && GUEST_NOT_PM_RE.test(p)) return 'the PM may not use this route';
    if (/^\/api\/guest\/pm\//.test(p)) {
      if (role !== 'pm') return 'the guest PM routes are for the PM only';
      return turn ? null : 'no guest turn is running';
    }
    if (role === 'pm' && turn && !(method === 'GET' && p === '/api/pm/gate')) return 'locked: guest turn';
    return null;
  }

  // The routes that stream one file's bytes (GET or HEAD). Each one reads the file for the Range the request sent, and
  // answers with the stream answer of server/files.js or server/docs.js. A web page can only send its token in the query
  // string, so these take ?token= too (see handleHttp).
  const rawRoutes = [
    { re: RAW_FILE_RE, read: (m, q, range, ifRange) => ctx.files.raw(decodeURIComponent(m[1]), range, ifRange) },
    { re: DOC_ASSET_RAW_RE, read: (m, q, range) => ctx.docs.raw(decodeURIComponent(m[1]), decodeURIComponent(m[2]), range) },
    { re: FOLDER_RAW_RE, read: (m, q, range) => ctx.doclinks.raw(decodeURIComponent(m[1]), decodeURIComponent(m[2]), q.get('name'), range) },
    // A layer PNG of Image mode (the owner or the main PM; a project PM is refused above). Never reachable through the keyed preview.
    { re: STUDIO_IMG_RE, read: (m) => ctx.studio.imageRaw(m[1]) },
    // A picture of an Iteration Viewer: the reference (?ref=1) or a listed file (?file=<name>). The page adds ?v=mtime-size.
    { re: ITERATION_IMAGE_RE, read: (m, q) => ctx.iterations.image(decodeURIComponent(m[1]), { ref: q.get('ref') === '1', file: q.get('file') }) },
  ];

  // Streams a file's bytes (GET or HEAD). read(range, ifRange) gives the answer { status, headers, path, start, end }, or throws with
  // a status. A bad range or a missing file gets a JSON error, like the other routes.
  function sendRaw(req, res, read) {
    let r;
    try {
      r = read(req.headers.range, req.headers['if-range']);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log(`error on ${req.method} raw file: ${e.message}`);
      return sendJson(res, status, { error: e.message });
    }
    if (r.status === 416) {
      const text = JSON.stringify({ error: 'range not satisfiable' });
      res.writeHead(416, { ...r.headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
      return res.end(text);
    }
    res.writeHead(r.status, r.headers);
    // HEAD and empty files have no body to send.
    if (req.method === 'HEAD' || r.headers['Content-Length'] === 0) return res.end();
    const stream = fs.createReadStream(r.path, { start: r.start, end: r.end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    // A permission switch that is off refuses its routes (server/permissions.js), before anything else runs.
    const offRoute = permissions.routeRefusal(ctx.settings, p);
    if (offRoute) return sendJson(res, offRoute.status, { error: offRoute.error });
    if (req.method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true, version: VERSION, build: BUILD, owner: { name: ownerName(), label: ownerLabel() } });
    // The Studio preview (GET or HEAD /api/studio/view/<key>/preview or .../asset/<file>): no token, the key in the path is
    // checked in constant time, and a wrong key is a 404. It opens the page and the Studio uploads, nothing else.
    if (ctx.studio && ctx.studio.isView(p)) return ctx.studio.serveView(req, res);
    // GET or HEAD for a file's bytes, not JSON (see rawRoutes). These routes alone also take the token from ?token=.
    const raw = req.method === 'GET' || req.method === 'HEAD' ? rawRoutes.find((r) => r.re.test(p)) : undefined;
    if (raw) {
      if (!authorized(req, url, true)) return sendJson(res, 401, { error: 'unauthorized' });
      // No project PM route reads a raw file (the files and doc pictures are the main PM's and the owner's).
      if (ppmProjectOf(roleOf(req, url, true)) !== null) return sendJson(res, 403, { error: PPM_REFUSED });
      const locked = lockRefusal(roleOf(req, url, true), req.method, p);
      if (locked) return sendJson(res, 403, { error: locked });
      return sendRaw(req, res, (range, ifRange) => raw.read(raw.re.exec(p), url.searchParams, range, ifRange));
    }
    // A headed Codex agent's hook token (agents.hookAgentFor) opens POST /hook and nothing else: not a query token, not any other
    // route or method, not a websocket. It has no role, so it never reaches the guest lock as owner or pm.
    const given = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (req.method === 'POST' && p === '/hook' && given && !safeEqual(given[1], config.token)) req.hookAgent = ctx.agents.hookAgentFor(given[1]);
    if (!req.hookAgent && !authorized(req, url, false)) return sendJson(res, 401, { error: 'unauthorized' });
    // The guest-turn lock comes before routing, so a refused route is refused whether or not it exists.
    const role = req.hookAgent ? null : roleOf(req, url, false);
    const project = ppmProjectOf(role);
    const locked = lockRefusal(role, req.method, p);
    if (locked) return sendJson(res, 403, { error: locked });
    // A project PM may call only its own routes (PPM_ROUTES). Any other path is refused, whether or not it exists.
    if (project !== null && !PPM_ROUTES.some(([method, re]) => method === req.method && re.test(p))) {
      return sendJson(res, 403, { error: PPM_REFUSED });
    }
    const route = routes.find((r) => r.method === req.method && r.re.test(p));
    if (!route) return sendJson(res, 404, { error: 'not found' });
    let body = {};
    if (req.method === 'POST' && VIDEO_PATH_RE.test(p)) {
      // A video is the file itself: the bytes, with the Content-Type that says which kind (see docs.js uploadVideo).
      body = { type: mediaTypeOf(req.headers['content-type']), buf: await readRawBody(req, VIDEO_BODY_BYTES) };
    } else if (req.method === 'POST' && p === STUDIO_UPLOAD_PATH) {
      // A Studio upload is the file itself, as Studio sends it.
      body = { buf: await readRawBody(req, STUDIO_UPLOAD_BYTES) };
    } else if (req.method === 'POST' && RECORDING_CHUNK_RE.test(p)) {
      // One piece of an active screen recording: raw binary bytes, capped at 4 MB.
      body = { type: mediaTypeOf(req.headers['content-type']), buf: await readRawBody(req, RECORDING_CHUNK_BYTES) };
    } else if (req.method !== 'GET') {
      let limit = BODY_BYTES;
      if (req.method === 'POST' && STUDIO_IMAGE_BODY_PATHS.includes(p)) limit = STUDIO_IMAGE_BYTES;
      if (req.method === 'POST' && p === IMAGE_UPLOAD_PATH) limit = IMAGE_BODY_BYTES;
      if (req.method === 'POST' && DOC_ASSET_PATH_RE.test(p)) limit = DOC_ASSET_BODY_BYTES;
      if (req.method === 'POST' && ORIGINAL_PATH_RE.test(p)) limit = ORIGINAL_BODY_BYTES;
      body = await readBody(req, limit);
    }
    // The client and place of this request (server/place.js), from the headers the gateway set. No IP is kept.
    const tag = tagFor(req.headers, ctx.settings.get().places);
    try {
      // A project PM's request is checked for its project first, and its steps after the route are done (see ppmScope, ppmAfter).
      const scoped = project !== null ? ppmScope(project, req.method, p, body, url.searchParams) : { body, query: url.searchParams };
      let out = await route.fn(route.re.exec(p), scoped.body, scoped.query, tag, req);
      if (project !== null) out = ppmAfter(project, req.method, p, scoped.body, out);
      // A route that needs another status (a new folder link is 201) answers with a Reply; everything else is 200.
      if (out instanceof Reply) sendJson(res, out.status, out.body);
      else if (route.text) {
        // A route that answers with a file (the Studio export): { type, headers, body }.
        const buf = Buffer.from(out.body);
        res.writeHead(200, { 'Content-Type': out.type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...out.headers });
        res.end(buf);
      } else sendJson(res, 200, out, route.headers);
    } catch (e) {
      const status = e.status || 500;
      if (status === 500) log(`error on ${req.method} ${p}: ${e.message}`);
      sendJson(res, status, { error: e.message }, route.headers);
    }
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((e) => {
      log(`request failed: ${e.message}`);
      sendJson(res, e.status || 500, { error: e.message });
    });
  });

  // Control websocket: a snapshot on connect, then live events.
  const controlWss = new WebSocketServer({ noServer: true });
  const audioWss = new WebSocketServer({ noServer: true });
  const termWss = new WebSocketServer({ noServer: true });
  // Streamed web tabs: pictures and input, up to 256 KB a message (no compression: the pictures are already JPEG).
  const streamWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 });
  const clients = new Set();

  const sendWs = (ws, msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  function broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) ws.send(text);
    }
  }

  function onControl(ws) {
    ws.isAlive = true;
    clients.add(ws);
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (e) {
        return;
      }
      if (msg && msg.type === 'ping') sendWs(ws, { type: 'pong' });
    });
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
    sendWs(ws, { type: 'snapshot', build: BUILD, ...state() });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const termMatch = /^\/term\/([^/]+)$/.exec(p);
    let target = null;
    if (p === '/ws') target = controlWss;
    else if (p === '/audio') target = audioWss;
    else if (termMatch) target = termWss;
    else if (p === '/stream') target = streamWss;
    if (!target) {
      log(`ws refused 404 ${wsLabel(p)}`);
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // Websockets take the owner's token only: the PM's own token is refused here.
    if (!authorized(req, url, true, false)) {
      log(`ws refused 401 ${wsLabel(p)}`);
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // The voice and shared-browser sockets are refused while their switch is off (server/permissions.js).
    if (permissions.routeRefusal(ctx.settings, p, { socket: true })) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    target.handleUpgrade(req, socket, head, (ws) => {
      trackSocket(log, ws, wsLabel(p));
      if (target === controlWss) onControl(ws);
      else if (target === audioWss) ctx.voice.attach(ws, Object.fromEntries(url.searchParams), tagFor(req.headers, ctx.settings.get().places));
      else if (target === streamWss) ctx.stream.attach(ws, Object.fromEntries(url.searchParams), { lan: isHomeLan(req) });
      else ctx.terminals.attach(ws, decodeURIComponent(termMatch[1]), Object.fromEntries(url.searchParams));
    });
  });

  // Bus events -> control websocket messages.
  bus.on('agent.update', (agent) => broadcast({ type: 'agent.update', agent }));
  bus.on('agent.removed', ({ id }) => broadcast({ type: 'agent.removed', id }));
  bus.on('agents.queue', (queue) => broadcast({ type: 'agents.queue', queue }));
  // A stopped agent's tab closes; a done or failed one keeps its tab. Removing an agent stops it first, so the tab goes then too.
  bus.on('agent.update', (agent) => { if (agent.status === 'stopped') dropAgentTab(agent.id); });
  bus.on('agent.removed', ({ id }) => dropAgentTab(id));
  bus.on('projects', (projects) => broadcast({ type: 'projects', projects }));
  bus.on('pm.status', (status) => broadcast({ type: 'pm.status', status }));
  bus.on('pm.entry', (entry) => broadcast({ type: 'pm.entry', entry }));
  bus.on('pm.unread', (unread) => broadcast({ type: 'pm.unread', unread }));
  bus.on('pm.questions', (questions) => broadcast({ type: 'pm.questions', questions }));
  bus.on('pm.pins', (pins) => broadcast({ type: 'pm.pins', pins }));
  // Secret boxes: a box opened, and a box closed (saved, cancelled or expired). Neither carries the content.
  bus.on('secret.open', (ev) => broadcast({ type: 'secret.open', box: ev.box }));
  bus.on('secret.close', (ev) => broadcast({ type: 'secret.close', ...ev }));
  // Secret copies: a copy was made (its copy count and whether it expired). Neither carries the value or the path.
  bus.on('secretcopy.state', (ev) => broadcast({ type: 'secretcopy.state', ...ev }));
  bus.on('doc.update', (ev) => broadcast({ type: 'doc.update', ...ev }));
  bus.on('doc.list', (list) => broadcast({ type: 'doc.list', docs: list.docs }));
  // A project PM's partial reply carries its id as pm (the main PM's carries none).
  bus.on('pm.partial', ({ turnId, text, docId, pm }) => broadcast({ type: 'pm.partial', turnId, text, docId, ...(pm ? { pm } : {}) }));
  // A project PM's status (project PM pilot): { project, state, model, lastActive }. pm.status stays the main PM's.
  bus.on('ppm.status', (status) => broadcast({ type: 'ppm.status', status }));
  bus.on('settings', (settings) => broadcast({ type: 'settings', settings }));
  bus.on('pm.models', (models) => broadcast({ type: 'pm.models', models }));
  bus.on('tabs', (tabs) => broadcast({ type: 'tabs', tabs }));
  bus.on('voice.transcript', ({ text, final }) => broadcast({ type: 'voice.transcript', text, final }));
  // An agent's terminal (agentId, popout) or a shared doc's tab (docId, page) to bring to the front.
  bus.on('focus', ({ agentId, popout, docId, page }) => broadcast({ type: 'focus', agentId, popout, docId, page }));
  bus.on('toast', ({ level, text }) => broadcast({ type: 'toast', level, text }));
  // Screen recordings (server/recordings.js): a PM prompt to start, a stop request, or a finished/active state update.
  bus.on('recording.request', (ev) => broadcast({ type: 'recording.request', ...ev }));
  bus.on('recording.stop', (ev) => broadcast({ type: 'recording.stop', ...ev }));
  bus.on('recording.state', (ev) => broadcast({ type: 'recording.state', ...ev }));
  bus.on('usage', (usage) => broadcast({ type: 'usage', usage }));
  // The guest review numbers ({ pending, unseen, docs }) changed: the owner's app shows the badge on the doc's Share button and tab.
  bus.on('guest.notes', (attention) => broadcast({ type: 'guest.notes', ...attention }));
  // The Studio modes (server/studio/routes.mjs): the workspace after a change (a burst is sent once, 30 ms after it stops), a
  // mode the PM switched every page to, a pane it opened or closed, and a new preview key (the pages ask for it again).
  bus.on('studio.state', (state) => broadcast({ type: 'studio.state', state }));
  bus.on('studio.mode', ({ mode }) => broadcast({ type: 'studio.mode', mode }));
  bus.on('studio.ui', ({ pane, open }) => broadcast({ type: 'studio.ui', pane, open }));
  bus.on('studio.key', () => broadcast({ type: 'studio.key' }));
  // Image mode's pixel work and 3D mode's look: a question for whichever Anvil page is open (it answers with POST
  // /api/studio/image/answer).
  bus.on('studio.image_op', ({ id, op, args }) => broadcast({ type: 'studio.image_op', id, op, args }));
  // An Iteration Viewer to bring to the front (the PM's iteration_view_show): every open page switches to it.
  bus.on('iterations.show', ({ id }) => broadcast({ type: 'iterations.show', id }));

  const pingTimer = setInterval(() => {
    for (const ws of clients) {
      if (!ws.isAlive) {
        log(`ws ping-timeout ${ws.wsRoute} #${ws.wsId}`);
        ws.terminate();
        clients.delete(ws);
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, PING_MS);
  pingTimer.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  config.port = port;
  config.url = `http://127.0.0.1:${port}`;
  log(`version ${VERSION} listening on ${config.url}`);
  // The guest server, on 127.0.0.1 at its own port (ANVIL_GUEST_PORT; off turns it off). A port that is taken is logged,
  // and the backend still starts; the guest server is then down until the next start.
  // The guest server listens only while the outside switch is on (server/permissions.js).
  if (config.guestPort !== null && !permissions.of(ctx.settings).outside) log('guest server off: the outside switch is off');
  else if (config.guestPort !== null) {
    try {
      const guest = await ctx.guest.startServer(config.guestPort);
      config.guestPort = guest.port;
      log(`guest server listening on 127.0.0.1:${guest.port}`);
    } catch (err) {
      log(`guest server did not start: ${err.message}`);
    }
  }
  ctx.projects.startBackground();
  // The PM is made after listening, so it reads the real port (matters when ANVIL_PORT=0).
  ctx.pm = loadPart('pm', ctx, pmMissing);
  // The project PMs of the project PM pilot (server/ppm.js). Nothing starts until one is used; with the pilot off, nothing happens.
  ctx.ppm = require('./ppm').create(ctx);
  // Agents saved before they had an owner chat get one now, from the PM transcript (server/chat-owner.js). Only the first
  // start does anything: a record that has the chat field is left alone.
  ctx.agents.migrateChats(ctx.pm.transcript(Infinity));
  ctx.pm.start();
  const weeklyAlert = carrierUsage.monitor({
    home: config.home, settings: () => ctx.settings.get(),
    send: message => ctx.pm.injectEvent('[Anvil event] ' + message), log,
  });
  bus.on('usage', weeklyAlert);
  weeklyAlert(ctx.usage.snapshot());
  // A local model unit that survived a restart is adopted; jobs left paused by a crash are resumed (server/local-model.js).
  ctx.localModel.recover().catch((err) => log(`local model recover failed: ${err.message}`));

  async function close() {
    clearInterval(pingTimer);
    for (const ws of clients) ws.terminate();
    clients.clear();
    for (const wss of [controlWss, audioWss, termWss, streamWss]) wss.close();
    if (ctx.agents.close) ctx.agents.close();
    bus.off('usage', weeklyAlert);
    ctx.usage.stop();
    // Clears the local model's timers only: the unit and any paused jobs survive a restart (server/local-model.js).
    ctx.localModel.stop();
    await ctx.stream.shutdown();
    ctx.secretbox.close();
    ctx.secretcopy.close();
    ctx.docs.close();
    ctx.studio.close();
    ctx.desktop.shutdown();
    await ctx.guest.close();
    await ctx.projects.close();
    if (ctx.recordings) ctx.recordings.close();
    const pmChildren = await pmPids();
    if (ctx.ppm) ctx.ppm.shutdown();
    if (ctx.pm.shutdown) await ctx.pm.shutdown();
    else if (ctx.pm.close) await ctx.pm.close();
    // shutdown() only sends SIGTERM. Wait for the PM child to be gone, then force it if it is stuck.
    for (let waited = 0; pmChildren.some(pidAlive) && waited < 3000; waited += 100) await sleep(100);
    for (const pid of pmChildren) {
      if (pidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (e) {
          // gone
        }
      }
    }
    if (ctx.voice.close) await ctx.voice.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  // routes is the HTTP table itself (tests walk it to check the guest-turn lock on every route).
  return { ctx, close, routes };
}

module.exports = { start };

if (require.main === module) {
  // Before the first program is looked up: a CLI the first run installs lands in ~/.local/bin.
  require('./carrier-login').addUserBin();
  start().catch((err) => {
    console.error(`[anvil] failed to start: ${err.message}`);
    process.exit(1);
  });
}
