'use strict';
// Web gateway: serves the Anvil renderer to a browser and relays its API and websockets to the backend.
// Two listeners use the same rules: a TCP one behind nginx on the site (ANVIL_PROXY_ORIGIN), and a unix socket behind `tailscale serve`.
// Runs as a plain user, not root, so a bug here cannot read or change the root-owned backend files.
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { WebSocket, WebSocketServer } = require('ws');

const DEFAULT_CONFIG = '/etc/anvil/web.json';
const DEFAULT_MASTER_FILE = '/etc/anvil/client-token';
const DEFAULT_BACKEND = 'http://127.0.0.1:11460';
// The site addresses (ANVIL_PROXY_ORIGIN, ANVIL_TAILSCALE_ORIGIN, or the config file's origin) have no default: a listener
// with no address refuses its requests (see proxyGate and tailscaleGate).
const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 1024 * 1024;
// One image upload may be bigger (a 5 MB picture in base64 plus its thumbnail). Only this path and method get it.
const IMAGE_BODY_BYTES = 8 * 1024 * 1024;
const IMAGE_UPLOAD_PATH = '/api/pm/images';
// A doc picture upload is a GIF or WebP of up to 20 MB, so 28 MB in base64. Only this path and POST get it.
const DOC_ASSET_BODY_BYTES = 28 * 1024 * 1024;
const DOC_ASSET_PATH_RE = /^\/api\/docs\/[^/]+\/assets$/;
// A doc video is the raw file, up to 50 MB (the limit is a little over, as the backend's is). Only this path and POST get it.
const VIDEO_BODY_BYTES = 51 * 1024 * 1024;
const VIDEO_PATH_RE = /^\/api\/docs\/[^/]+\/video$/;
// The original of a picture (chat or doc) is up to 25 MB, so 35 MB in base64. Only these paths and POST get it.
const ORIGINAL_BODY_BYTES = 35 * 1024 * 1024;
const ORIGINAL_PATH_RE = /^(\/api\/pm\/images\/[^/]+|\/api\/docs\/[^/]+\/assets\/[^/]+)\/original$/;
// One file's raw bytes. Its own route, because a media player can only send the web token in the query string. The same
// goes for a doc picture or video (streamed with Range) and a file in a linked folder (its name in the query string).
const RAW_FILE_RE = /^\/api\/pm\/files\/[^/]+\/raw$/;
const DOC_ASSET_RAW_RE = /^\/api\/docs\/[^/]+\/assets\/[^/]+\/raw$/;
const FOLDER_RAW_RE = /^\/api\/docs\/[^/]+\/folders\/[^/]+\/raw$/;
// A layer PNG of Studio's Image mode (immutable; the page's token is checked here like the other raw files).
const STUDIO_IMG_RE = /^\/api\/studio\/img\/[a-f0-9]{24}\.png$/;
// A picture of an Iteration Viewer (server/iterations.js): the reference or a listed file, by ?token= like the others.
const ITERATION_IMAGE_RE = /^\/api\/iterations\/[^/]+\/image$/;
const RAW_PATHS = [RAW_FILE_RE, DOC_ASSET_RAW_RE, FOLDER_RAW_RE, STUDIO_IMG_RE, ITERATION_IMAGE_RE];
// A Studio media upload is the raw file, up to 50 MB (the backend's limit too). Only this path and POST get it.
const STUDIO_UPLOAD_BYTES = 50 * 1024 * 1024;
const STUDIO_UPLOAD_PATH = '/api/studio/upload';
// Screen recording chunks: up to 4 MB per chunk so each upload stays small behind proxies.
const RECORDING_CHUNK_BYTES = 4 * 1024 * 1024;
const RECORDING_CHUNK_RE = /^\/api\/recordings\/[^/]+\/chunk$/;
// Image mode's answer and commit carry layer PNGs as base64 in JSON: up to 64 MB (the backend's limit too).
const STUDIO_IMAGE_BYTES = 64 * 1024 * 1024;
const STUDIO_IMAGE_PATHS = ['/api/studio/image/answer', '/api/studio/image/commit'];
// The Studio preview (server/studio/routes.mjs): the page and its uploads, opened by the key in the path. It takes no web token
// (the page's frame has an origin of its own and no token), so the backend checks the key. GET and HEAD only.
const STUDIO_VIEW_RE = /^\/api\/studio\/view\/[^/]+\/(preview|asset\/[^/]+)$/;
// Headers from the backend's preview answer that go on to the browser. Its Content-Security-Policy replaces the gateway's
// frame rule (and X-Frame-Options goes), so Anvil's page may frame the preview; nothing else may.
const VIEW_HEADERS = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'X-Content-Type-Options', 'Content-Security-Policy', 'Cache-Control', 'Content-Disposition'];
// Headers from the backend's raw answer that go on to the browser. Anything else from the backend is dropped.
const RAW_HEADERS = ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'X-Content-Type-Options', 'Cache-Control'];
// The guest server (server/guest.js) on the PC, reached through the proxy listener under /g/. Only the guest page files and
// the guest API get through, with no owner login: the invite token is checked by the guest server itself.
const DEFAULT_GUEST_PORT = 11461;
const GUEST_PAGE_PATHS = new Set(['/g/', '/g/guest.js', '/g/guest.css']);
const GUEST_API_RE = /^\/g\/api\/[A-Za-z0-9._~%/-]{1,200}$/;
const GUEST_QUERY_MAX = 300;
const GUEST_BODY_BYTES = 16 * 1024;
// The guest server holds a long-poll for up to 20 s, so the upstream waits 30 s and the browser's socket waits 35 s.
const GUEST_TIMEOUT_MS = 30000;
const GUEST_CLIENT_MS = 35000;
// The only Authorization shape that goes up: the guest server's own bearer token. Anything else is left out.
const GUEST_BEARER_RE = /^Bearer [A-Za-z0-9_-]{20,200}$/;
// Headers from the guest server's answer that go on to the browser. Anything else from it is dropped.
const GUEST_RESPONSE_HEADERS = [
  'Content-Type',
  'Content-Length',
  'Content-Security-Policy',
  'X-Content-Type-Options',
  'Referrer-Policy',
  'Cache-Control',
  'Retry-After',
  'Cross-Origin-Resource-Policy',
  'X-Frame-Options',
];
const PING_MS = 15000;
// The streamed tabs' socket (server/stream.js) is the only one that gets the video and audio limits below.
const STREAM_ROUTE = '/stream';
// A video frame is dropped once the browser's queue is over this, until the next key frame gets through.
const VIDEO_QUEUE_MAX = 256 * 1024;
// An audio packet is dropped once the browser's queue is over this.
const AUDIO_QUEUE_MAX = 512 * 1024;
// A JPEG picture that does not fit in the queue is retried this often.
const JPEG_RETRY_MS = 100;
// The first byte of a binary frame from the stream backend: 0x02 is video (byte 1 is 1 for a key frame), 0x01 is audio.
const FRAME_AUDIO = 0x01;
const FRAME_VIDEO = 0x02;
// The start of a JPEG picture sent as text by the stream backend.
const JPEG_FRAME_HEAD = '{"t":"frame"';
// Counts the relayed sockets, so the log lines for one socket share its number.
let socketSeq = 0;
const WHOIS_TIMEOUT_MS = 3000;
const WHOIS_HIT_MS = 60000;
const WHOIS_MISS_MS = 5000;
const WHOIS_CACHE_MAX = 500;
const CONNECT_TIMEOUT_MS = 10000;
const INDEX_FILE = 'app/renderer/index.html';
// The Iteration Viewer's pop-out page (app/renderer/iterations.html): served like the index, with the same token meta.
const ITERATIONS_FILE = 'app/renderer/iterations.html';
// The line in index.html that allows the page to open websockets to the local backend only.
const CSP_FROM = 'connect-src ws://127.0.0.1:* ws://localhost:*';
// The code renderer's worker (imagecode-worker.js) runs the PM's code with eval, so its own policy allows eval there and nothing
// else: default-src 'none' refuses fetch, sockets and sendBeacon, and worker-src 'none' refuses nested workers. The page's policy
// is not inherited by a worker script that has its own headers, so this one is the one that counts for it.
const WORKER_PATH = '/app/renderer/imagecode-worker.js';
const WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; worker-src 'none'; frame-ancestors 'none'";

// Headers on every response. The page's own meta CSP still applies on top of the frame rule.
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

// Files outside app/renderer that the page needs. Nothing else outside that folder is served.
const FIXED_FILES = new Map([
  ['/app/icon.png', 'app/icon.png'],
  ['/node_modules/@xterm/xterm/css/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ['/node_modules/@xterm/xterm/lib/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
  ['/node_modules/@xterm/addon-fit/lib/addon-fit.js', 'node_modules/@xterm/addon-fit/lib/addon-fit.js'],
]);
// A plain file name directly inside app/renderer, or one file inside its fonts folder.
const RENDERER_FILE = /^\/app\/renderer\/((?:fonts\/)?[A-Za-z0-9_.-]+)$/;
// The websocket routes the backend has (/stream is the streamed web tabs, server/stream.js).
const WS_ROUTE = /^(\/ws|\/audio|\/term\/[\w.-]+|\/stream)$/;
// The routes that take permessage-deflate from the browser. /audio and /stream stay uncompressed, and so does the
// gateway's own connection to the backend.
const DEFLATE_ROUTE = /^(\/ws|\/term\/[\w.-]+)$/;
const WS_DEFLATE = { threshold: 1024, zlibDeflateOptions: { level: 4 }, serverNoContextTakeover: true, clientNoContextTakeover: true };
// Packing. Files on disk are packed once per change, at a high level. Pages and API answers are packed on each
// request, so they use a low level. An API answer is packed only from 1 KB up.
const STATIC_BR_QUALITY = 8;
const STATIC_GZIP_LEVEL = 9;
const LIVE_QUALITY = 4;
const LIVE_MIN_BYTES = 1024;
const PACKED_TYPES = new Set(['.html', '.js', '.css', '.json', '.svg', '.ttf']);
const API_TEXT_RE = /^(text\/|application\/json|application\/[\w.-]+\+json)/i;
const INDEX_BASE = '/app/renderer/';
// A script or link with a src or href (the lazy <link rel="anvil-lazy"> too), and a url() in CSS.
const PAGE_REF_RE = /(<(?:script|link)\b[^>]*?\s(?:src|href)=)(["'])([^"'<>]*)\2/gi;
const CSS_URL_RE = /url\((["']?)([^"')\s]+)\1\)/g;
const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);
// The client the page runs in, from its User-Agent: the Anvil PM app, a phone browser, or any other browser.
const PM_APP_UA = /AnvilPM/i;
const PHONE_UA = /Mobi|Android|iPhone|iPad/;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

// Reads the master token file and trims it. The error never includes the file's contents.
function readMasterToken(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    throw new Error(`cannot read the master token file ${file} (${e.code || 'error'})`);
  }
}

// True for one concrete IP address: not empty, and not a wildcard such as 0.0.0.0 or ::.
function concreteIp(value) {
  return typeof value === 'string' && net.isIP(value) !== 0 && !/^[:.0]+$/.test(value);
}

// Turns an IPv4-mapped IPv6 address (::ffff:1.2.3.4) into the plain IPv4 address.
function stripMapped(ip) {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// Scheme, host and port of an origin, as a browser sends it (no path, no trailing slash).
function originOf(value) {
  return new URL(String(value)).origin;
}

// The origin of a value, or null when the value is not set.
function optionalOrigin(value) {
  return value ? originOf(value) : null;
}

// Compares two strings in constant time.
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Escapes text for use inside an HTML attribute.
function escapeHtml(text) {
  const marks = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, (c) => marks[c]);
}

// The request path for a log line: no query string, and only printable characters.
function safePath(url) {
  return String(url || '').split('?')[0].replace(/[^\x21-\x7e]/g, '?').slice(0, 200);
}

// Fills in the defaults and refuses a config that would be unsafe. Used by loadConfig and by start.
function prepare(input, env = process.env) {
  const cfg = { ...input };
  if (typeof cfg.webToken !== 'string' || cfg.webToken.length < MIN_SECRET_LENGTH) {
    throw new Error(`webToken must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (typeof cfg.proxySecret !== 'string' || cfg.proxySecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`proxySecret must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (typeof cfg.ownerLogin !== 'string' || !cfg.ownerLogin) throw new Error('ownerLogin is missing');
  // The master token comes from its file unless a test passes it directly.
  if (cfg.masterToken === undefined) cfg.masterToken = readMasterToken(cfg.masterTokenFile || DEFAULT_MASTER_FILE);
  if (typeof cfg.masterToken !== 'string' || !cfg.masterToken.trim()) throw new Error('the master token is empty');
  cfg.backendUrl = cfg.backendUrl || DEFAULT_BACKEND;
  if (new URL(cfg.backendUrl).protocol !== 'http:') throw new Error('backendUrl must be an http:// address');

  if (cfg.proxy) {
    const p = cfg.proxy;
    if (!concreteIp(p.host)) throw new Error('proxy.host must be one concrete IP address (not 0.0.0.0, :: or empty)');
    if (!Number.isInteger(p.port) || p.port < 0 || p.port > 65535) throw new Error('proxy.port must be a port number');
    if (!Array.isArray(p.allowFrom) || !p.allowFrom.every((ip) => net.isIP(ip) !== 0)) {
      throw new Error('proxy.allowFrom must be a list of IP addresses');
    }
    cfg.proxy = {
      host: p.host,
      port: p.port,
      allowFrom: p.allowFrom.map(stripMapped),
      origin: optionalOrigin(p.origin || env.ANVIL_PROXY_ORIGIN),
    };
  }
  // The guest route rides on the proxy listener, so it cannot be set without one.
  if (cfg.guest) {
    const g = cfg.guest;
    if (!cfg.proxy) throw new Error('guest needs the proxy listener');
    const port = g.port === undefined ? DEFAULT_GUEST_PORT : g.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('guest.port must be a port number from 1 to 65535');
    if (typeof g.origin !== 'string' || !g.origin) throw new Error('guest.origin is missing');
    let origin;
    try {
      origin = originOf(g.origin);
    } catch (e) {
      throw new Error('guest.origin must be a web address');
    }
    cfg.guest = { port, origin };
  }
  if (cfg.tailscale) {
    const t = cfg.tailscale;
    if (typeof t.socket !== 'string' || !t.socket) throw new Error('tailscale.socket is missing');
    cfg.tailscale = { socket: t.socket, origin: optionalOrigin(t.origin || env.ANVIL_TAILSCALE_ORIGIN) };
  }
  if (!cfg.proxy && !cfg.tailscale) throw new Error('no listener is set (proxy or tailscale)');
  return cfg;
}

// Settings that only tests may pass to start(). A config file that names one of them is ignored,
// so the file cannot swap in its own master token, whois or log function.
const TEST_ONLY = ['masterToken', 'repoDir', 'whois', 'log', 'pingMs', 'guestTimeoutMs'];

// Reads the JSON config file named by ANVIL_WEB_CONFIG (default /etc/anvil/web.json) and checks it.
function loadConfig(env = process.env) {
  const file = env.ANVIL_WEB_CONFIG || DEFAULT_CONFIG;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // The parser's own message can quote part of the file, so it is not repeated here.
    throw new Error(`cannot read the config file ${file} (${e.code || 'not valid JSON'})`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} must hold a JSON object`);
  for (const key of TEST_ONLY) delete raw[key];
  return prepare(raw, env);
}

// Default whois: asks the local tailscale who owns an address. Answers are cached, so a busy page
// does not start the tailscale command on every request. Resolves with the login, or null.
const whoisCache = new Map();
function tailscaleWhois(ip) {
  const hit = whoisCache.get(ip);
  if (hit && hit.until > Date.now()) return Promise.resolve(hit.login);
  return new Promise((resolve) => {
    execFile('tailscale', ['whois', '--json', ip], { encoding: 'utf8', timeout: WHOIS_TIMEOUT_MS }, (err, stdout) => {
      let login = null;
      if (!err) {
        try {
          login = JSON.parse(stdout).UserProfile.LoginName || null;
        } catch (e) {
          login = null;
        }
      }
      if (whoisCache.size >= WHOIS_CACHE_MAX) whoisCache.clear();
      whoisCache.set(ip, { login, until: Date.now() + (login ? WHOIS_HIT_MS : WHOIS_MISS_MS) });
      resolve(login);
    });
  });
}

// Origin and fetch-metadata rule for both gates. Returns the reason to refuse, or null. crossOk lets a cross-site GET or HEAD
// through: the Studio preview's own pictures are asked for by a sandboxed frame, whose origin is its own, so the browser calls
// them cross-site.
function originReason(req, origin, upgrade, crossOk = false) {
  if (upgrade || (req.method !== 'GET' && req.method !== 'HEAD')) {
    return req.headers.origin === origin ? null : 'origin';
  }
  if (crossOk) return null;
  return req.headers['sec-fetch-site'] === 'cross-site' ? 'cross-site' : null;
}

// The backend's preview CSP with its frame-ancestors rule narrowed to 'self': through the gateway the only page that frames the
// preview is Anvil's own, on this origin (the backend also allows file:, for the desktop app's page).
function sameOriginFrames(csp) {
  const parts = String(csp).split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors(\s|$)/i.test(d));
  parts.push("frame-ancestors 'self'");
  return parts.join('; ');
}

// True for a GET or HEAD of the Studio preview (STUDIO_VIEW_RE), matched on the decoded path like routeHttp does.
function isStudioView(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  try {
    return STUDIO_VIEW_RE.test(decodeURIComponent(String(req.url || '').split('?')[0]));
  } catch (e) {
    return false;
  }
}

// Proxy gate: the request must come from nginx on the site (ANVIL_PROXY_ORIGIN), with its secret and the Basic login it checked.
async function proxyGate(app, req, upgrade, crossOk = false) {
  const { cfg } = app;
  if (!cfg.proxy.origin) return 'no-proxy-origin';
  const ip = stripMapped(req.socket.remoteAddress || '');
  if (!cfg.proxy.allowFrom.includes(ip)) return 'source';
  const secret = req.headers['x-anvil-proxy-secret'];
  if (typeof secret !== 'string' || !safeEqual(secret, cfg.proxySecret)) return 'secret';
  if (!/^Basic /.test(req.headers.authorization || '')) return 'basic';
  if ((await app.whois(ip)) !== cfg.ownerLogin) return 'owner';
  return originReason(req, cfg.proxy.origin, upgrade, crossOk);
}

// The device's address on the tailscale listener: the first entry of x-forwarded-for, as tailscale serve sets it.
// tailscaleGate checks it with whois before this is used.
function tailscaleIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
}

// Tailscale gate: the request must come through `tailscale serve` (no Funnel) from the owner's account.
async function tailscaleGate(app, req, upgrade, crossOk = false) {
  const { cfg } = app;
  if (!cfg.tailscale.origin) return 'no-tailscale-origin';
  if (req.headers['tailscale-funnel-request'] !== undefined) return 'funnel';
  if (req.headers['tailscale-user-login'] !== cfg.ownerLogin) return 'login';
  const ip = tailscaleIp(req);
  if (net.isIP(ip) === 0 || (await app.whois(ip)) !== cfg.ownerLogin) return 'owner';
  return originReason(req, cfg.tailscale.origin, upgrade, crossOk);
}

// Runs the gate for one listener. Resolves with the refusal reason, or null when the request may go on.
// A gate that throws refuses the request, so a failure never lets it through. crossOk: see originReason.
async function gate(app, kind, req, upgrade, crossOk = false) {
  try {
    return kind === 'proxy' ? await proxyGate(app, req, upgrade, crossOk) : await tailscaleGate(app, req, upgrade, crossOk);
  } catch (e) {
    return 'error';
  }
}

/**
 * Guest gate, for /g/ on the proxy listener only. The request must come from nginx (an allowed address and the proxy
 * secret). It carries no owner login: the invite token is the only sign-in, and the guest server checks it. An Origin
 * header, when there is one, must be the guest site exactly. The Host header is not used. Returns the refusal reason,
 * or null. A check that throws refuses the request.
 */
function guestGate(app, req) {
  try {
    const { cfg } = app;
    const ip = stripMapped(req.socket.remoteAddress || '');
    if (!cfg.proxy.allowFrom.includes(ip)) return 'source';
    const secret = req.headers['x-anvil-proxy-secret'];
    if (typeof secret !== 'string' || !safeEqual(secret, cfg.proxySecret)) return 'secret';
    if (req.headers.origin !== undefined && req.headers.origin !== cfg.guest.origin) return 'origin';
    return null;
  } catch (e) {
    return 'error';
  }
}

// True for the guest route's own paths: /g itself and anything under /g/. Matched on the raw path, before any decoding.
function isGuestPath(url) {
  const p = String(url || '').split('?')[0];
  return p === '/g' || p.startsWith('/g/');
}

/**
 * The two headers the backend gets with each relayed request, built fresh here so a browser cannot choose them.
 * X-Anvil-Client is the client kind from the User-Agent (or x-anvil-client 'pm-app'). X-Anvil-Client-Ip is the
 * trusted address, and is left out when there is none: the tailscale listener's whois-checked address, or on the
 * proxy listener the cf-connecting-ip header when it is an IP. The proxy's x-forwarded-for and the socket address are
 * never used. The address is never logged.
 */
function forwardedHeaders(kind, req) {
  const ua = String(req.headers['user-agent'] || '');
  let client = 'browser';
  if (req.headers['x-anvil-client'] === 'pm-app' || PM_APP_UA.test(ua)) client = 'pm-app';
  else if (PHONE_UA.test(ua)) client = 'phone';
  const out = { 'X-Anvil-Client': client };
  let ip = '';
  if (kind === 'proxy') {
    const seen = req.headers['cf-connecting-ip'];
    ip = typeof seen === 'string' && net.isIP(seen) !== 0 ? seen : '';
  } else {
    ip = tailscaleIp(req);
  }
  if (ip && net.isIP(ip) !== 0) out['X-Anvil-Client-Ip'] = ip;
  return out;
}

// Writes one response with the security headers. Node drops the body of HEAD responses by itself.
function send(res, status, headers, body = '') {
  const text = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers, 'Content-Length': text.length });
  res.end(text);
}

// Writes a JSON response.
function sendJson(res, status, obj, headers = {}) {
  send(res, status, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(obj));
}

// Writes the plain 404 used for every route that does not exist.
function notFound(res) {
  send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'not found');
}

// Collects a request body up to the size limit. Past the limit it rejects with status 413 and keeps no more chunks.
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > limit) {
        tooBig = true;
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooBig) resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

// Packs a body with br or gzip. Live answers use the low level, and files on disk the high one.
function packBody(enc, body, live) {
  if (enc === 'br') {
    return brotliAsync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: live ? LIVE_QUALITY : STATIC_BR_QUALITY } });
  }
  return gzipAsync(body, { level: live ? LIVE_QUALITY : STATIC_GZIP_LEVEL });
}

// The best of the listed encodings that the browser takes, in the order listed. A coding with q=0 is not taken.
function pickEncoding(req, allowed) {
  const weights = new Map();
  for (const part of String(req.headers['accept-encoding'] || '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map((x) => /^\s*q\s*=\s*([\d.]+)/.exec(x)).find(Boolean);
    weights.set(name.trim(), q ? Number(q[1]) : 1);
  }
  return allowed.find((enc) => (weights.get(enc) ?? weights.get('*') ?? 0) > 0) || null;
}

// Sends a body packed when the browser takes it. Used for the page, which must not be stored but may be packed.
async function sendPacked(req, res, status, headers, body) {
  const enc = pickEncoding(req, ['br', 'gzip']);
  const text = Buffer.from(body);
  if (!enc) return send(res, status, headers, text);
  return send(res, status, { ...headers, 'Content-Encoding': enc, Vary: 'Accept-Encoding' }, await packBody(enc, text, true));
}

// The repo file for an allowed static path, or null when the path is not on the list.
function allowedFile(p) {
  if (FIXED_FILES.has(p)) return FIXED_FILES.get(p);
  const m = RENDERER_FILE.exec(p);
  return m && !m[1].split('/').pop().startsWith('.') ? `app/renderer/${m[1]}` : null;
}

// The mtime and size of a regular file as one string, or null when the path is missing or is not a regular file.
async function fileSig(file) {
  try {
    const st = await fs.promises.lstat(file);
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : null;
  } catch (e) {
    return null;
  }
}

// True when every file a cached copy was built from still has the mtime and size it had.
async function depsCurrent(deps) {
  for (const d of deps) {
    if ((await fileSig(d.file)) !== d.sig) return false;
  }
  return true;
}

// A short content hash. It is the strong ETag and the ?v= value in page and stylesheet URLs.
function hashOf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

// The served file a page or stylesheet URL points at, with its cached copy, or null. A URL with a query, a fragment
// or a scheme is left alone, and so is a stylesheet's link to another stylesheet (that would loop).
async function localFile(app, ref, base, inCss) {
  if (/[?#]/.test(ref) || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return null;
  let urlPath;
  try {
    urlPath = new URL(ref, `http://127.0.0.1${base}`).pathname;
  } catch (e) {
    return null;
  }
  const rel = allowedFile(urlPath);
  if (!rel || (inCss && /\.css$/i.test(rel))) return null;
  const entry = await staticEntry(app, urlPath);
  return entry && { rel, entry };
}

// Adds ?v=<hash> to a stylesheet's relative url() links. The files they point at are added to deps, so the copy is
// rebuilt when one of them changes.
async function rewriteCss(app, urlPath, text, deps) {
  const base = urlPath.slice(0, urlPath.lastIndexOf('/') + 1);
  const found = await Promise.all([...text.matchAll(CSS_URL_RE)].map((m) => localFile(app, m[2], base, true)));
  let i = 0;
  return text.replace(CSS_URL_RE, (whole, q, ref) => {
    const hit = found[i++];
    if (!hit) return whole;
    deps.push({ file: path.join(app.repoDir, hit.rel), sig: hit.entry.sig });
    return `url(${q}${ref}?v=${hit.entry.hash}${q})`;
  });
}

// Adds ?v=<hash> to each local script and link in the page, so a file's URL changes when its content does. Returns
// the page and the versioned URL of each local script in the body, for addPreloads().
async function versionPage(app, html) {
  const found = await Promise.all([...html.matchAll(PAGE_REF_RE)].map((m) => localFile(app, m[3], INDEX_BASE, false)));
  const bodyAt = html.search(/<body\b/i);
  const scripts = [];
  let i = 0;
  const out = html.replace(PAGE_REF_RE, (whole, pre, q, ref, at) => {
    const hit = found[i++];
    if (!hit) return whole;
    const url = `${ref}?v=${hit.entry.hash}`;
    if (/^<script\b/i.test(pre) && bodyAt >= 0 && at > bodyAt) scripts.push(url);
    return `${pre}${q}${url}${q}`;
  });
  return { html: out, scripts };
}

// Puts a preload link for each script just before the CSP meta. Chromium's preload scanner stops at a meta CSP, so
// without these the scripts come one round trip at a time. A page with no CSP meta gets no links.
function addPreloads(html, scripts) {
  const csp = /<meta\s[^>]*http-equiv=["']?content-security-policy\b/i.exec(html);
  if (!csp || scripts.length === 0) return html;
  const links = scripts.map((url) => `<link rel="preload" as="script" href="${url}">\n  `).join('');
  return html.slice(0, csp.index) + links + html.slice(csp.index);
}

// The served copies of the files, by file path. Each one is kept until its file changes (see staticEntry).
const staticCache = new Map();

// The served copy of one allowed file. It is read from disk again only when the file's mtime or size has changed,
// or for CSS when a file it links to has. Its hash is taken from the copy that is sent, so a CSS copy hashes its
// rewritten links.
async function staticEntry(app, urlPath) {
  const rel = allowedFile(urlPath);
  if (!rel) return null;
  const file = path.join(app.repoDir, rel);
  const sig = await fileSig(file);
  if (!sig) return null;
  const hit = staticCache.get(file);
  if (hit && hit.sig === sig && (await depsCurrent(hit.deps))) return hit;
  const raw = await fs.promises.readFile(file);
  const deps = [];
  const body = /\.css$/i.test(rel) ? Buffer.from(await rewriteCss(app, urlPath, raw.toString('utf8'), deps)) : raw;
  const hash = hashOf(body);
  const entry = { sig, deps, body, hash, etag: `"${hash}"`, variants: new Map() };
  staticCache.set(file, entry);
  return entry;
}

// The packed copy of an entry for one encoding. It is packed once, and kept with the entry, so a new version packs again.
function variantOf(entry, enc) {
  if (!entry.variants.has(enc)) {
    const job = packBody(enc, entry.body, false).catch((err) => {
      entry.variants.delete(enc);
      throw err;
    });
    entry.variants.set(enc, job);
  }
  return entry.variants.get(enc);
}

// True when an If-None-Match header names this ETag, or is "*". Weak and strong tags compare the same here.
function etagMatches(header, tag) {
  if (!header) return false;
  return String(header)
    .split(',')
    .some((t) => {
      const x = t.trim().replace(/^W\//, '');
      return x === '*' || x === tag;
    });
}

// Serves the renderer page with the web token in a meta tag and the websocket rule for this listener's origin.
// The page is never stored, but its links carry the hashes of the files they point at.
async function serveIndex(app, req, kind, res, file = INDEX_FILE) {
  const { cfg } = app;
  const page = await fs.promises.readFile(path.join(app.repoDir, file), 'utf8');
  const meta = `<meta name="anvil-web" content="${escapeHtml(JSON.stringify({ token: cfg.webToken }))}">`;
  const headTag = /<head\b[^>]*>/i;
  let html = headTag.test(page) ? page.replace(headTag, (tag) => tag + meta) : meta + page;
  const host = new URL(cfg[kind].origin).host;
  html = html.split(CSP_FROM).join(`connect-src 'self' wss://${host}`);
  const paged = await versionPage(app, html);
  html = addPreloads(paged.html, paged.scripts);
  return sendPacked(req, res, 200, { 'Content-Type': TYPES['.html'] }, html);
}

// Serves one allowed file read-only from the repo. Everything else is a 404. A ?v= that matches the file's hash
// may be cached for a year. Any other request is revalidated by its ETag, and a matching If-None-Match gets a 304.
async function serveFile(app, req, res, p) {
  const entry = await staticEntry(app, p);
  if (!entry) return notFound(res);
  const ext = path.extname(p).toLowerCase();
  const v = new URL(req.url, 'http://127.0.0.1').searchParams.get('v');
  const cache = v === entry.hash ? 'private, max-age=31536000, immutable' : 'private, no-cache';
  const enc = PACKED_TYPES.has(ext) ? pickEncoding(req, ['br', 'gzip']) : null;
  const tag = enc ? `"${entry.hash}-${enc}"` : entry.etag;
  const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', ETag: tag, 'Cache-Control': cache, Vary: 'Accept-Encoding' };
  if (enc) headers['Content-Encoding'] = enc;
  if (p === WORKER_PATH) headers['Content-Security-Policy'] = WORKER_CSP;
  if (etagMatches(req.headers['if-none-match'], tag)) {
    res.writeHead(304, { ...SECURITY_HEADERS, ...headers });
    return res.end();
  }
  const body = enc ? await variantOf(entry, enc) : entry.body;
  send(res, 200, headers, body);
}

// Relays one /api request to the backend. The browser's web token is checked here, and the backend only ever
// sees the master token as a Bearer header plus the body and Content-Type.
async function relayApi(app, kind, req, res) {
  const { cfg } = app;
  const token = req.headers['x-anvil-token'];
  if (typeof token !== 'string' || !safeEqual(token, cfg.webToken)) {
    app.log(`denied ${kind} token ${req.method} ${safePath(req.url)}`);
    return sendJson(res, 401, { error: 'unauthorized' });
  }
  // The image upload, a doc picture, a doc video and an original get the bigger limits. The path is compared without its query string.
  const urlPath = req.url.split('?')[0];
  let limit = MAX_BODY_BYTES;
  if (req.method === 'POST' && urlPath === IMAGE_UPLOAD_PATH) limit = IMAGE_BODY_BYTES;
  if (req.method === 'POST' && DOC_ASSET_PATH_RE.test(urlPath)) limit = DOC_ASSET_BODY_BYTES;
  if (req.method === 'POST' && VIDEO_PATH_RE.test(urlPath)) limit = VIDEO_BODY_BYTES;
  if (req.method === 'POST' && ORIGINAL_PATH_RE.test(urlPath)) limit = ORIGINAL_BODY_BYTES;
  if (req.method === 'POST' && urlPath === STUDIO_UPLOAD_PATH) limit = STUDIO_UPLOAD_BYTES;
  if (req.method === 'POST' && RECORDING_CHUNK_RE.test(urlPath)) limit = RECORDING_CHUNK_BYTES;
  if (req.method === 'POST' && STUDIO_IMAGE_PATHS.includes(urlPath)) limit = STUDIO_IMAGE_BYTES;
  let body;
  try {
    body = await readBody(req, limit);
  } catch (e) {
    if (e.status !== 413) throw e;
    sendJson(res, 413, { error: 'body too large' }, { Connection: 'close' });
    // Drop the connection once the answer is out, so the rest of a huge body is not read.
    res.once('finish', () => req.socket.destroy());
    return;
  }
  const target = new URL(cfg.backendUrl);
  const headers = { Authorization: `Bearer ${cfg.masterToken}`, ...forwardedHeaders(kind, req) };
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  const up = http.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    path: req.url,
    method: req.method,
    headers,
  });
  // If the browser goes away, stop the backend request too.
  let gone = false;
  res.on('close', () => {
    gone = true;
    up.destroy();
  });
  up.on('response', (ures) => sendApiAnswer(req, res, ures));
  up.on('error', (e) => {
    if (gone) return;
    if (res.headersSent) return res.destroy();
    app.log(`backend unreachable (${e.code || e.message}) ${req.method} ${safePath(req.url)}`);
    sendJson(res, 502, { error: 'backend unreachable' });
  });
  up.end(body);
}

// Sends one /api answer back, still with no-store. A JSON or text answer of 1 KB or more is packed when the browser
// takes it. It is streamed through the packer once the size is known, so only the first 1 KB is held back. Any other
// answer is sent whole, as before.
function sendApiAnswer(req, res, ures) {
  const type = ures.headers['content-type'] || '';
  const extra = type ? { 'Content-Type': type } : {};
  const enc = req.method !== 'HEAD' && !ures.headers['content-encoding'] && API_TEXT_RE.test(type) ? pickEncoding(req, ['br', 'gzip']) : null;
  const parts = [];
  let size = 0;
  let packer = null;
  ures.on('data', (chunk) => {
    if (packer) {
      if (!packer.write(chunk)) {
        ures.pause();
        packer.once('drain', () => ures.resume());
      }
      return;
    }
    parts.push(chunk);
    size += chunk.length;
    if (!enc || size < LIVE_MIN_BYTES) return;
    packer =
      enc === 'br'
        ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: LIVE_QUALITY } })
        : zlib.createGzip({ level: LIVE_QUALITY });
    packer.on('error', () => res.destroy());
    packer.pipe(res);
    res.writeHead(ures.statusCode, { ...SECURITY_HEADERS, ...extra, 'Content-Encoding': enc, Vary: 'Accept-Encoding' });
    for (const part of parts) packer.write(part);
    parts.length = 0;
  });
  ures.on('end', () => (packer ? packer.end() : send(res, ures.statusCode, extra, Buffer.concat(parts))));
  ures.on('error', () => res.destroy());
}

// Streams one file from the backend for GET and HEAD. The web token comes from ?token= and is checked here. The backend
// gets the master token as a Bearer header and the Range and If-Range headers, and the query string without the token (a folder file's
// name is in it). Its answer is piped, not buffered.
function relayRaw(app, kind, req, res) {
  const { cfg } = app;
  const query = new URL(req.url, 'http://127.0.0.1').searchParams;
  const token = query.get('token') || '';
  query.delete('token');
  if (!safeEqual(token, cfg.webToken)) {
    app.log(`denied ${kind} token ${req.method} ${safePath(req.url)}`);
    return sendJson(res, 401, { error: 'unauthorized' });
  }
  const target = new URL(cfg.backendUrl);
  const headers = { Authorization: `Bearer ${cfg.masterToken}`, ...forwardedHeaders(kind, req) };
  if (req.headers.range) headers.Range = req.headers.range;
  if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
  const left = query.toString();
  const up = http.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    path: req.url.split('?')[0] + (left ? `?${left}` : ''),
    method: req.method,
    headers,
  });
  // If the browser goes away, stop the backend request too.
  res.on('close', () => up.destroy());
  up.on('response', (ures) => {
    const out = { ...SECURITY_HEADERS };
    // The same name as a security header replaces it, so each header is sent once.
    for (const h of RAW_HEADERS) {
      if (ures.headers[h.toLowerCase()] !== undefined) out[h] = ures.headers[h.toLowerCase()];
    }
    res.writeHead(ures.statusCode, out);
    ures.on('error', () => res.destroy());
    ures.pipe(res);
  });
  up.on('error', (e) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    app.log(`backend unreachable (${e.code || e.message}) ${req.method} ${safePath(req.url)}`);
    sendJson(res, 502, { error: 'backend unreachable' });
  });
  up.end();
}

// Relays one Studio preview request (GET or HEAD) to the backend. No web token is asked for and none goes on: the key in the
// path is the only thing that opens it, and the backend checks it (a wrong one is a 404). No query string goes on (the page
// adds ?rev= only so a change loads fresh). The backend's own CSP replaces the gateway's frame rule, so Anvil's page may frame
// the preview; an answer without one keeps the gateway's DENY.
function relayView(app, kind, req, res) {
  const { cfg } = app;
  const target = new URL(cfg.backendUrl);
  const headers = { ...forwardedHeaders(kind, req) };
  if (req.headers.range) headers.Range = req.headers.range;
  const up = http.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    path: req.url.split('?')[0],
    method: req.method,
    headers,
  });
  res.on('close', () => up.destroy());
  up.on('response', (ures) => {
    const out = { ...SECURITY_HEADERS };
    if (ures.headers['content-security-policy'] !== undefined) {
      delete out['X-Frame-Options'];
      delete out['Content-Security-Policy'];
    }
    for (const h of VIEW_HEADERS) {
      if (ures.headers[h.toLowerCase()] !== undefined) out[h] = ures.headers[h.toLowerCase()];
    }
    if (out['Content-Security-Policy'] !== undefined) out['Content-Security-Policy'] = sameOriginFrames(out['Content-Security-Policy']);
    res.writeHead(ures.statusCode, out);
    ures.on('error', () => res.destroy());
    ures.pipe(res);
  });
  up.on('error', () => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    app.log(`backend unreachable ${req.method} studio preview`);
    sendJson(res, 502, { error: 'backend unreachable' });
  });
  up.end();
}

// Encoded slashes, encoded backslashes and encoded dot pairs. Refused in the raw path and again once decoded.
const GUEST_ENCODED_BAD_RE = /%2f|%5c|%2e%2e/i;

/**
 * Checks one guest request's method, path and query string. The page files take GET and HEAD. The guest API takes GET,
 * DELETE and POST, and its path must match GUEST_API_RE with no encoded slash or backslash and no dot segment, decoded or not.
 * Returns true when the request may be relayed.
 */
function guestAllowed(method, p, query) {
  // The query string is what comes after the ?, and it is limited to printable characters.
  const qs = query.replace(/^\?/, '');
  if (qs.length > GUEST_QUERY_MAX || /[^\x21-\x7e]/.test(qs)) return false;
  if (GUEST_PAGE_PATHS.has(p)) return method === 'GET' || method === 'HEAD';
  if (!GUEST_API_RE.test(p)) return false;
  if (method !== 'GET' && method !== 'DELETE' && method !== 'POST') return false;
  if (GUEST_ENCODED_BAD_RE.test(p)) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(p);
  } catch (e) {
    return false;
  }
  if (decoded.includes('\\') || decoded.includes('\0') || GUEST_ENCODED_BAD_RE.test(decoded)) return false;
  return !decoded.split('/').some((seg) => seg === '.' || seg === '..');
}

/**
 * The headers the guest server gets, from a short allowlist: Authorization (only in the guest bearer shape), Content-Type,
 * Accept, User-Agent (clipped to 200 characters) and X-Real-IP (the visitor address nginx checked, when it is an address).
 * Nothing else from the browser goes up, and the Host is the guest server's own. A POST body's length is set here too.
 */
function guestHeaders(req, port, body) {
  const headers = { Host: `127.0.0.1:${port}` };
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && GUEST_BEARER_RE.test(auth)) headers.Authorization = auth;
  if (typeof req.headers['content-type'] === 'string') headers['Content-Type'] = req.headers['content-type'];
  if (typeof req.headers.accept === 'string') headers.Accept = req.headers.accept;
  if (typeof req.headers['user-agent'] === 'string') headers['User-Agent'] = req.headers['user-agent'].slice(0, 200);
  const seen = req.headers['x-real-ip'];
  if (typeof seen === 'string' && net.isIP(seen) !== 0) headers['X-Real-IP'] = seen;
  if (body) headers['Content-Length'] = body.length;
  return headers;
}

/**
 * Relays one guest request to the guest server on 127.0.0.1, with the same path and query. A POST body is read first,
 * up to 16 KB. The answer is streamed back with only the allowlisted headers. If the browser goes away, the guest request
 * is stopped too. An upstream error gives 502 and a timeout gives 504, each with no detail. Nothing here is logged but the
 * method and the path.
 */
async function relayGuest(app, req, res) {
  const { cfg } = app;
  req.socket.setTimeout(GUEST_CLIENT_MS);
  let body;
  if (req.method === 'POST') {
    try {
      body = await readBody(req, GUEST_BODY_BYTES);
    } catch (e) {
      if (e.status !== 413) throw e;
      sendJson(res, 413, { error: 'body too large' }, { Connection: 'close' });
      // Drop the connection once the answer is out, so the rest of a big body is not read.
      res.once('finish', () => req.socket.destroy());
      return;
    }
  }
  const port = cfg.guest.port;
  const up = http.request({
    hostname: '127.0.0.1',
    port,
    path: req.url,
    method: req.method,
    headers: guestHeaders(req, port, body),
    timeout: cfg.guestTimeoutMs || GUEST_TIMEOUT_MS,
  });
  // If the browser goes away, stop the guest server's request too.
  let gone = false;
  let timedOut = false;
  res.on('close', () => {
    gone = true;
    up.destroy();
  });
  up.on('timeout', () => {
    timedOut = true;
    up.destroy();
  });
  up.on('response', (ures) => {
    const out = { ...SECURITY_HEADERS };
    // The same name as a security header replaces it, so each header is sent once.
    for (const h of GUEST_RESPONSE_HEADERS) {
      if (ures.headers[h.toLowerCase()] !== undefined) out[h] = ures.headers[h.toLowerCase()];
    }
    res.writeHead(ures.statusCode, out);
    ures.on('aborted', () => res.destroy());
    ures.on('error', () => res.destroy());
    ures.pipe(res);
  });
  up.on('error', () => {
    if (gone) return;
    if (res.headersSent) return res.destroy();
    if (timedOut) return sendJson(res, 504, { error: 'guest server timeout' });
    app.log(`guest unreachable ${req.method} ${safePath(req.url)}`);
    sendJson(res, 502, { error: 'guest server unreachable' });
  });
  up.end(body);
}

// Routes one request under /g/ that has passed the guest gate. Anything not on the allowlist is a 403 "not allowed".
async function routeGuest(app, req, res) {
  const raw = req.url.split('?')[0];
  if (!guestAllowed(req.method, raw, req.url.slice(raw.length))) {
    app.log(`denied guest route ${req.method} ${safePath(req.url)}`);
    return sendJson(res, 403, { error: 'not allowed' });
  }
  return relayGuest(app, req, res);
}

// Entry point for a /g/ request. The guest route exists only on the proxy listener and only when the config names it.
// Otherwise it is a 404 before any gate runs. On the proxy listener the guest gate runs first, then the guest routes.
async function guestHttp(app, kind, req, res) {
  if (kind !== 'proxy' || !app.cfg.guest) return notFound(res);
  const reason = guestGate(app, req);
  if (reason) {
    app.log(`denied ${kind} guest ${reason} ${req.method} ${safePath(req.url)}`);
    return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'forbidden');
  }
  return routeGuest(app, req, res);
}

// Routes one HTTP request that has passed the gate: the page, the static files, the API, or a 404.
async function routeHttp(app, kind, req, res) {
  let p;
  try {
    p = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    return notFound(res);
  }
  // Dot segments and backslashes are refused before any routing, so "/api/../hook" cannot reach /hook.
  if (p.includes('\\') || p.includes('\0') || p.split('/').some((seg) => seg === '.' || seg === '..')) {
    return notFound(res);
  }
  // The Studio preview for GET or HEAD: no web token, the backend checks the key in the path.
  if (STUDIO_VIEW_RE.test(p) && (req.method === 'GET' || req.method === 'HEAD')) return relayView(app, kind, req, res);
  // A file's bytes for GET or HEAD. Its web token comes from ?token=, so this is checked before the /api relay.
  if (RAW_PATHS.some((re) => re.test(p)) && (req.method === 'GET' || req.method === 'HEAD')) return relayRaw(app, kind, req, res);
  if (p.startsWith('/api/')) return relayApi(app, kind, req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
  if (p === '/') return send(res, 302, { Location: 'app/renderer/' });
  if (p === '/app/renderer/' || p === '/app/renderer/index.html') return serveIndex(app, req, kind, res);
  if (p === '/app/renderer/iterations.html') return serveIndex(app, req, kind, res, ITERATIONS_FILE);
  return serveFile(app, req, res, p);
}

// Entry point for every HTTP request on a listener: the gate first, then the routes.
async function onHttp(app, kind, req, res) {
  if (isGuestPath(req.url)) return guestHttp(app, kind, req, res);
  // The owner gate runs for the Studio preview too (nginx's login, the proxy secret, the owner): only its cross-site rule is
  // left out, since the preview's frame asks for its pictures from an origin of its own.
  const view = isStudioView(req);
  const reason = await gate(app, kind, req, false, view);
  if (reason) {
    app.log(`denied ${kind} ${reason} ${req.method} ${view ? 'studio preview' : safePath(req.url)}`);
    return send(res, 403, { 'Content-Type': 'text/plain; charset=utf-8' }, 'forbidden');
  }
  return routeHttp(app, kind, req, res);
}

// Refuses a websocket upgrade with a plain HTTP status line, then drops the socket.
function refuse(socket, line) {
  const headers = Object.entries(SECURITY_HEADERS).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n${headers}\r\n`);
  socket.destroy();
}

// Close code to pass on. 1005 (no code given) becomes 1000, and codes that must not be sent on the wire become 1011.
function mapCode(code) {
  if (code === 1005) return 1000;
  const sendable = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
  return sendable ? code : 1011;
}

// The close reason as a string, or undefined when there is none.
function reasonText(reason) {
  return reason && reason.length ? reason.toString() : undefined;
}

// The close reason for a log line: printable characters only, at most 60 of them.
function logReason(reason) {
  return String(reasonText(reason) || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 60);
}

// The text of an error for a log line. A URL or a token in it is replaced, so a log never shows either.
function errorWhy(err) {
  const text = String((err && (err.message || err.code)) || 'error');
  return text.replace(/[^\x20-\x7e]+/g, ' ').replace(/\S*(:\/\/|token=)\S*/g, '<redacted>').slice(0, 120);
}

// The route for a log line: every terminal shows as /term, so a terminal's id is not logged.
function routeLabel(route) {
  return route.startsWith('/term/') ? '/term' : route;
}

// True for a JPEG picture from the stream backend: a text message that starts with the frame head.
function isJpegFrame(data, binary) {
  if (binary) return false;
  const head = Buffer.isBuffer(data) ? data.subarray(0, JPEG_FRAME_HEAD.length).toString('utf8') : String(data).slice(0, JPEG_FRAME_HEAD.length);
  return head === JPEG_FRAME_HEAD;
}

// Decides what to do with one message from the stream backend, given the browser's queue (bufferedAmount).
// Returns 'send', 'drop' or 'hold'. state is { needKey, dropped }: a dropped video frame is counted, and after one the
// frames are dropped until a key frame gets through (needKey). Audio is dropped while the queue is over its limit. A
// JPEG that does not fit is held, and the caller keeps only the newest one. Every other message is sent at once.
function streamVerdict(data, binary, bufferedAmount, state) {
  if (binary) {
    if (data[0] === FRAME_VIDEO) {
      const key = data[1] === 1;
      if (state.needKey) {
        // Waiting for a key frame: a key frame is sent once the queue has room, anything else is dropped.
        if (key && bufferedAmount <= VIDEO_QUEUE_MAX) {
          state.needKey = false;
          return 'send';
        }
        state.dropped += 1;
        return 'drop';
      }
      if (bufferedAmount > VIDEO_QUEUE_MAX) {
        state.needKey = true;
        state.dropped += 1;
        return 'drop';
      }
      return 'send';
    }
    if (data[0] === FRAME_AUDIO && bufferedAmount > AUDIO_QUEUE_MAX) return 'drop';
    return 'send';
  }
  if (isJpegFrame(data, binary) && bufferedAmount > VIDEO_QUEUE_MAX) return 'hold';
  return 'send';
}

// Relays one browser websocket to a new websocket on the backend, both ways, text and binary as they were sent.
// kind is the listener it came in on (proxy or tailscale), for the log lines. On /stream the backend's video, audio and
// pictures wait for the browser when its queue is full (see streamVerdict).
function relay(app, client, url, route, kind, headers = {}) {
  const upstream = new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS, headers });
  const queued = [];
  const label = routeLabel(route);
  const id = ++socketSeq;
  const openedAt = Date.now();
  const flow = { needKey: false, dropped: 0 };
  // The newest JPEG that did not fit, and the timer that retries it.
  let held = null;
  let retry = null;
  let logged = false;
  let upOpen = false;
  app.sockets.add(client);
  client.waiting = false;
  client.missed = 0;
  client.wsRoute = label;
  client.wsId = id;
  client.closedBy = null;
  client.on('pong', () => {
    client.waiting = false;
    client.missed = 0;
  });
  client.on('error', () => {});
  app.log(`ws open ${label} ${kind} #${id}`);

  // Closes the browser side, if it is still open.
  const closeClient = (code, reason) => {
    if (client.readyState === WebSocket.OPEN) client.close(code, reason);
  };

  // Logs the close once, whichever side closed first.
  const logClose = (by, code, reason) => {
    if (logged) return;
    logged = true;
    const dur = ((Date.now() - openedAt) / 1000).toFixed(1);
    app.log(`ws close ${label} #${id} by=${by} code=${code} reason=${logReason(reason)} dur=${dur} queued=${client.bufferedAmount} dropped=${flow.dropped}`);
  };

  // Stops the retry timer for a held picture, if there is one.
  const stopRetry = () => {
    if (retry) clearInterval(retry);
    retry = null;
    held = null;
  };

  // Sends the held picture once the browser's queue has room. A newer picture replaces it (see the message handler).
  const retryHeld = () => {
    if (client.readyState !== WebSocket.OPEN) return stopRetry();
    if (!held || client.bufferedAmount > VIDEO_QUEUE_MAX) return;
    const data = held;
    stopRetry();
    client.send(data, { binary: false });
  };

  // Messages from the browser that came before the backend was ready are sent now, in order.
  client.on('message', (data, binary) => {
    if (upOpen) upstream.send(data, { binary });
    else queued.push([data, binary]);
  });
  client.on('close', (code, reason) => {
    app.sockets.delete(client);
    logClose(client.closedBy || 'client', code, reason);
    stopRetry();
    if (upstream.readyState === WebSocket.OPEN) upstream.close(mapCode(code), reasonText(reason));
    else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
  });

  upstream.on('open', () => {
    upOpen = true;
    for (const [data, binary] of queued.splice(0)) upstream.send(data, { binary });
  });
  upstream.on('message', (data, binary) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (label !== STREAM_ROUTE) return client.send(data, { binary });
    const verdict = streamVerdict(data, binary, client.bufferedAmount, flow);
    if (verdict === 'send') {
      // A picture on its way replaces an older one that is still held.
      if (isJpegFrame(data, binary)) stopRetry();
      client.send(data, { binary });
    } else if (verdict === 'hold') {
      held = data;
      if (!retry) retry = setInterval(retryHeld, JPEG_RETRY_MS);
    }
  });
  upstream.on('error', (err) => {
    if (!logged) app.log(`upstream failed ${label} #${id} ${errorWhy(err)}`);
    closeClient(1011);
  });
  // A failure before the backend opened the socket is reported to the browser as 1011.
  upstream.on('close', (code, reason) => {
    logClose('backend', code, reason);
    stopRetry();
    if (upOpen) closeClient(mapCode(code), reasonText(reason));
    else closeClient(1011);
  });
}

// Handles a websocket upgrade: the gate, then the route and the web token, then the relay to the backend.
async function handleUpgrade(app, kind, req, socket, head) {
  socket.on('error', () => {});
  // The guest routes have no websocket, so an upgrade under /g is refused before the gate runs.
  if (isGuestPath(req.url)) return refuse(socket, '404 Not Found');
  const reason = await gate(app, kind, req, true);
  if (socket.destroyed) return;
  if (reason) {
    app.log(`denied ${kind} ${reason} ${req.method} ${safePath(req.url)}`);
    return refuse(socket, '403 Forbidden');
  }
  const i = req.url.indexOf('?');
  const route = i < 0 ? req.url : req.url.slice(0, i);
  if (!WS_ROUTE.test(route)) {
    app.log(`denied ${kind} route ${req.method} ${safePath(req.url)}`);
    return refuse(socket, '404 Not Found');
  }
  const params = new URLSearchParams(i < 0 ? '' : req.url.slice(i + 1));
  if (!safeEqual(params.get('token') || '', app.cfg.webToken)) {
    app.log(`denied ${kind} token ${req.method} ${safePath(req.url)}`);
    return refuse(socket, '401 Unauthorized');
  }
  // The browser's web token is swapped for the master token, and the rest of the query is kept.
  params.set('token', app.cfg.masterToken);
  const target = new URL(app.cfg.backendUrl);
  target.protocol = 'ws:';
  target.pathname = route;
  target.search = params.toString();
  const headers = forwardedHeaders(kind, req);
  const server = DEFLATE_ROUTE.test(route) ? app.wssDeflate : app.wss;
  server.handleUpgrade(req, socket, head, (client) => relay(app, client, target.toString(), route, kind, headers));
}

// One ping round for every browser websocket. A socket that stays silent for two rounds is dropped,
// so a dead phone connection does not hang around. Each miss is logged, and the drop is logged as a ping timeout.
function pingRound(app) {
  for (const ws of app.sockets) {
    if (ws.waiting) {
      ws.missed += 1;
      app.log(`ws ping-miss ${ws.wsRoute} #${ws.wsId} missed=${ws.missed} queued=${ws.bufferedAmount}`);
    }
    if (ws.missed >= 2) {
      app.log(`ws ping-timeout ${ws.wsRoute} #${ws.wsId}`);
      app.sockets.delete(ws);
      // Set before the terminate, so the close log says the ping dropped it.
      ws.closedBy = 'ping';
      ws.terminate();
      continue;
    }
    ws.waiting = true;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }
}

// One HTTP server for a listener. Its websocket upgrades go through the same gate.
function listenerFor(app, kind) {
  const srv = http.createServer((req, res) => {
    onHttp(app, kind, req, res).catch((e) => {
      app.log(`request failed: ${e.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'server error' });
    });
  });
  srv.on('upgrade', (req, socket, head) => {
    handleUpgrade(app, kind, req, socket, head).catch((e) => {
      app.log(`upgrade failed ${kind} ${safePath(req.url)} ${errorWhy(e)}`);
      socket.destroy();
    });
  });
  return srv;
}

// Promise wrapper for listen(). Resolves once the server is listening.
function listen(srv, ...args) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(...args, () => {
      srv.off('error', reject);
      resolve();
    });
  });
}

// Removes an old socket file left by a previous run. Anything that is not a socket is never deleted.
function removeStaleSocket(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (!stat.isSocket()) throw new Error(`${file} exists and is not a socket`);
  fs.unlinkSync(file);
}

// Starts the gateway. Resolves with { close(), proxyAddress, tailscalePath }. opts takes the config fields,
// plus test hooks: masterToken, whois, repoDir, log and pingMs.
async function start(opts = {}) {
  const cfg = prepare(opts);
  const app = {
    cfg,
    log: (msg) => (cfg.log || console.log)(`[anvil-web] ${msg}`),
    whois: cfg.whois || tailscaleWhois,
    repoDir: cfg.repoDir || path.resolve(__dirname, '..'),
    // Uncompressed, for /audio and /stream. The browser side of /ws and /term/* uses wssDeflate.
    wss: new WebSocketServer({ noServer: true, perMessageDeflate: false }),
    wssDeflate: new WebSocketServer({ noServer: true, perMessageDeflate: WS_DEFLATE }),
    sockets: new Set(),
  };
  const timer = setInterval(() => pingRound(app), cfg.pingMs || PING_MS);
  timer.unref();
  const servers = [];

  // Stops everything this start() made. Used on failure and by the caller.
  const close = async () => {
    clearInterval(timer);
    for (const ws of app.sockets) ws.terminate();
    app.sockets.clear();
    app.wss.close();
    app.wssDeflate.close();
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections();
          }),
      ),
    );
    if (cfg.tailscale) fs.rmSync(cfg.tailscale.socket, { force: true });
  };

  let proxyAddress = null;
  try {
    if (cfg.proxy) {
      const srv = listenerFor(app, 'proxy');
      servers.push(srv);
      await listen(srv, cfg.proxy.port, cfg.proxy.host);
      proxyAddress = srv.address();
      app.log(`proxy listening on ${cfg.proxy.host}:${proxyAddress.port}`);
    }
    if (cfg.tailscale) {
      const srv = listenerFor(app, 'tailscale');
      servers.push(srv);
      removeStaleSocket(cfg.tailscale.socket);
      await listen(srv, cfg.tailscale.socket);
      fs.chmodSync(cfg.tailscale.socket, 0o600);
      app.log(`tailscale listening on ${cfg.tailscale.socket}`);
    }
  } catch (e) {
    await close();
    throw e;
  }

  return { close, proxyAddress, tailscalePath: cfg.tailscale ? cfg.tailscale.socket : null };
}

const SETTINGS_TIMEOUT_MS = 5000;

// Asks the backend for its settings with the master token. Resolves with the status and the body text. Rejects when the
// backend cannot be reached or does not answer in time.
function fetchBackendSettings(cfg) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${cfg.masterToken}` };
    const req = http.request(`${cfg.backendUrl}/api/settings`, { headers, timeout: SETTINGS_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the backend did not answer in time')));
    req.on('error', reject);
    req.end();
  });
}

// Whether the outside switch is on, for main. The saved switch is read from the local file and the data folder. On a real
// install both are root-only, so when this user cannot read them the backend is asked instead. Any other error, a bad answer
// or an unreachable backend throws: the gateway never starts on an answer it does not know.
async function outsideOn(env, cfg, {
  readSaved = (e) => require('./permissions').outsideSaved(e),
  fetchSettings = fetchBackendSettings,
} = {}) {
  let saved;
  try {
    saved = readSaved(env);
  } catch (err) {
    if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
    console.log('[anvil-web] this user cannot read the settings files, so the backend was asked for the outside switch');
    const answer = await fetchSettings(cfg);
    if (answer.status !== 200) throw new Error(`the backend answered ${answer.status} for its settings`);
    let body;
    try {
      body = JSON.parse(answer.text);
    } catch (e) {
      throw new Error('the backend settings are not JSON');
    }
    const outside = body && body.permissions ? body.permissions.outside : undefined;
    if (typeof outside !== 'boolean') throw new Error('the backend settings have no outside switch');
    return outside;
  }
  if (typeof saved !== 'boolean') throw new Error('the saved outside switch is not true or false');
  return saved;
}

module.exports = { start, loadConfig, streamVerdict, outsideOn };

// Command line: reads ANVIL_WEB_CONFIG and runs until stopped.
async function main() {
  // Read the config first: it is the gateway's own file, which this user can read.
  const cfg = loadConfig(process.env);
  // The gateway listens only while the outside switch is on (server/permissions.js). Off: it logs why and returns.
  if (!(await outsideOn(process.env, cfg))) {
    console.log('[anvil-web] not started: the outside switch is off in Anvil\'s permissions');
    return;
  }
  const handle = await start(cfg);
  const stop = () => handle.close().then(() => process.exit(0), () => process.exit(1));
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[anvil-web] failed to start: ${err.message}`);
    process.exit(1);
  });
}
