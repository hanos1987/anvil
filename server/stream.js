'use strict';
// Streamed web tabs: one headless Chrome on the home PC, driven over the DevTools protocol. Each streamed tab is one Chrome
// page. Its pictures go to the app as JPEG frames over the /stream websocket, and the app's mouse, keyboard, touch and
// clipboard input goes back the same way. Only http and https addresses are opened. Addresses on the home network are
// refused unless the request comes straight from the home LAN (isHomeLan). Also here: frameVerdict, which says whether a
// site lets itself be shown in a frame, so the web tab can choose between the frame and the stream.
// The browser runs as its own system user (anvil-stream, made by scripts/setup-stream-user.sh) with its sandbox on, and it
// talks DevTools over pipes, so no port is open for it.
// A socket that drops does not close its page: the tab is kept for a while, and the app comes back to it with its session id.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { PATHS } = require('./paths');
const dns = require('dns');
const http = require('http');
const https = require('https');
const { spawn, spawnSync } = require('child_process');
const { WebSocket } = require('ws');
const audio = require('./stream-audio');
const video = require('./stream-video');
const { isRealSite } = video;

// A streamed tab whose app has gone away keeps its page this long, so the app can come back to it (see onSocketClose). Then it closes.
const DETACH_MS = 2 * 60 * 60 * 1000;
// The app's socket is pinged this often. Two pings in a row with no pong and the socket is dropped (its tab is detached).
const PING_MS = 30 * 1000;
const PING_MISSES = 2;
// A browser with no tab for this long is stopped.
const BROWSER_IDLE_MS = 2 * 60 * 1000;
const MAX_TABS = 8;
// The memory cap for the browser: the MemoryMax of its systemd unit. Without systemd (a user who is not root) a watchdog
// on the process group does it instead.
const MEM_MAX = '3G';
const MEM_LIMIT = 3 * 1024 * 1024 * 1024;
// The real engine's browser has more room: 4 GB, the same for its unit and for the watchdog.
const REAL_MEM_MAX = '4G';
const REAL_MEM_LIMIT = 4 * 1024 * 1024 * 1024;
// The video of a real tab: a socket that is this full is not sent to (the frames are dropped until a key frame).
const VIDEO_BUFFER_MAX = 2 * 1024 * 1024;
// A change of size or quality waits this long, so a drag of the window starts one capture, not many.
const VIDEO_DEBOUNCE_MS = 120;
// How long the control pipes may take to get a reader (the helper and the capture supervisor start up).
const CTL_OPEN_MS = 2000;
// Keys and text wait this long after the last click of the real engine, so a click and then typing keep their order.
const KEY_SETTLE_MS = 30;
// The engines a tab may ask for. Anything else is 'auto'.
const ENGINES = ['auto', 'real', 'fast'];
// The buttons of the real engine, as the XTest helper numbers them.
const XBUTTON = { left: 1, middle: 2, right: 3 };
// The words for a tab that asks for the real engine while another real tab is streaming.
const REAL_BUSY = 'Real Chrome is already streaming in another tab. Close that one first, or switch this tab off Real Chrome.';
// The words for a /dev/null the browser user cannot write to (see devNullCheck).
const DEV_NULL_WORDS = 'stream: /dev/null is not writable by the browser user (it should be crw-rw-rw- root:root)';
const PAGE_BYTES = 4096;
// Input: a token bucket per socket, and a socket that keeps sending past the limit is closed.
const RATE = 200;
const BURST = 400;
const FLOOD_WINDOW_MS = 5000;
const FLOOD_MAX = 1000;
// Text and paste, and the text copied back, are capped at 100 KB.
const TEXT_MAX = 100 * 1024;
// A frame is not sent while the socket holds more than this, so a slow phone does not build up a queue.
const BUFFER_MAX = 1024 * 1024;
const SIZE = { minW: 320, maxW: 2560, minH: 240, maxH: 1600, defaultW: 1280, defaultH: 800 };
const QUALITY = { low: { jpeg: 40, fps: 8 }, med: { jpeg: 60, fps: 12 }, high: { jpeg: 80, fps: 15 } };
// The system user the browser runs as (scripts/setup-stream-user.sh makes it). Never root.
const STREAM_USER = 'anvil-stream';
// How the browser gets its DevTools pipes: fd 3 (it reads) is its stdin and fd 4 (it writes) is its stdout. The shell hands
// them over, then becomes the browser. systemd-run --pipe gives a unit only stdin and stdout, so this is how fds 3 and 4 reach it.
// The unit's stderr is kept as fd 5 for the sound (stream-audio.js); Chrome's own stderr goes to /dev/null. The sound server
// is started in between (audio.prelude), and it sets AUDIO_FLAG for Chrome.
const PIPE_HANDOFF = 'exec 3<&0 4>&1 5>&2 </dev/null >/dev/null 2>/dev/null; ';
// The shell of the real engine: the pipes, the sound server, then the display, the capture and the input helper (see
// server/stream-video.js), and then Chrome with the flag the sound decided on.
function realShell() {
  return `${PIPE_HANDOFF}${audio.prelude()}${video.prelude(SIZE.maxW, SIZE.maxH)}exec "$0" "$@" "$AUDIO_FLAG" 5>&-`;
}

// The /dev/null check, before any browser starts: a Chrome shell that cannot write to /dev/null dies at its first redirect,
// and every tab then shows only a generic failure. Takes a stat-like object (null when the file could not be read). Returns
// the words to show, or null when /dev/null is fine (a character device that everyone can read and write).
function devNullCheck(st) {
  if (!st || typeof st.isCharacterDevice !== 'function' || !st.isCharacterDevice() || (st.mode & 0o666) !== 0o666) return DEV_NULL_WORDS;
  return null;
}

// The sites of the real engine: the config list when there is one, else the defaults.
function realSitesOf(config) {
  return Array.isArray(config.streamRealSites) ? config.streamRealSites : video.DEFAULT_REAL_SITES;
}

// A size for the real engine: clamped as usual, then rounded down to even numbers (the video needs them).
function evenSize(w, h) {
  const s = clampSize(w, h);
  return { w: s.w - (s.w % 2), h: s.h - (s.h % 2) };
}

// Makes a control pipe's writer: the pipe is opened write only and never blocks. A pipe with no reader yet is retried for a
// little while (its reader is a shell or helper that is still starting). Rejects when it never gets one.
async function openCtl(file) {
  const end = Date.now() + CTL_OPEN_MS;
  for (;;) {
    try {
      return fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (e) {
      if ((e.code !== 'ENOENT' && e.code !== 'ENXIO') || Date.now() >= end) throw e;
    }
    await sleep(50);
  }
}

// Writes one line to a control pipe. A line that does not fit (the pipe is full) or a pipe that is gone is dropped.
function writeCtl(fd, line) {
  if (fd === null || fd === undefined || !line) return;
  try {
    fs.writeSync(fd, line);
  } catch (e) {
    // dropped: the pipe is full, or its reader has gone
  }
}
// How long the browser may take to answer its first command.
const START_MS = 20000;
const DNS_TTL_MS = 30000;
const DNS_MAX = 500;
// The frame check: five seconds in all, and up to three redirects.
const FRAME_CHECK_MS = 5000;
const FRAME_HOPS = 3;
// A tap is a touch that does not move far and ends quickly.
const TAP_SLOP = 8;
const TAP_MS = 600;
// Close codes the app does not retry on (4000 and up): refused, too many messages, taken over by a newer socket (4004).
const CLOSE = { refused: 4002, abuse: 4003, taken: 4004 };
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
const FAILED_OPEN = 'The page could not be opened. It may be on a home network, or it may not be reachable.';
const NOT_AN_ADDRESS = 'That does not look like a web address. Try something like example.com.';
const ONLY_WEB = 'Only web addresses (http or https) can be streamed.';
const PRIVATE_ADDRESS = 'That address is on a home network, so it cannot be streamed from here.';
const NO_STREAM = 'That address cannot be streamed. It may be on a home network, or it may not exist.';
const LOGIN_IN_ADDRESS = 'Addresses with a login in them cannot be streamed.';
const SPECIAL_VK = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20, Escape: 27, ' ': 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Insert: 45, Delete: 46, Meta: 91,
};

// The browsers started here, so a crash of Anvil can still stop them at exit: a systemd unit to kill, or a process group.
const liveBrowsers = new Set();
process.on('exit', () => {
  for (const b of liveBrowsers) {
    if (b.unit) spawnSync('systemctl', ['kill', '--kill-whom=all', '--signal=SIGKILL', b.unit], { stdio: 'ignore' });
    else killGroup(b.pgid, 'SIGKILL');
  }
});

// Sends a signal to a whole process group (the browser and its children). A group that is gone is no error.
function killGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch (e) {
    // already gone
  }
}

// Sends a signal to everything one browser runs: every process of its systemd unit, or its process group.
function signalBrowser(b, signal) {
  if (!b.unit) return killGroup(b.pgid, signal);
  spawn('systemctl', ['kill', '--kill-whom=all', `--signal=${signal}`, b.unit], { stdio: 'ignore' }).on('error', () => {});
  return undefined;
}

// Whether systemd-run can start a unit as the browser's user here. Checked once, the first time it is needed.
let systemdOk = null;
function systemdUsable(user) {
  if (systemdOk === null) {
    try {
      systemdOk = spawnSync('systemd-run', ['--quiet', '--wait', '--collect', '-p', `User=${user}`, '--', '/bin/true'], { timeout: 20000, stdio: 'ignore' }).status === 0;
    } catch (e) {
      systemdOk = false;
    }
  }
  return systemdOk;
}

// Resolves with the promise, or rejects with msg when ms run out first.
function withTimeout(p, ms, msg) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resident memory, in bytes, of every process in a process group. Read from /proc, so it is for Linux only.
function groupRss(pgid) {
  let total = 0;
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      // The fields after the command name: state, parent, process group, ...
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(after[2]) !== pgid) continue;
      const statm = fs.readFileSync(`/proc/${name}/statm`, 'utf8').split(' ');
      total += Number(statm[1]) * PAGE_BYTES;
    } catch (e) {
      // the process ended while it was read
    }
  }
  return total;
}

// True when a host name or IP address is one a streamed page must not reach: this machine, the home network's private
// ranges, link-local, carrier-grade NAT, multicast, and the cloud metadata names. Takes a host the way URL.hostname gives it.
function hostBlocked(host) {
  let h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === '' || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (net.isIPv4(h)) return blockedV4(h);
  if (net.isIPv6(h)) return blockedV6(h);
  return false;
}

// IPv4: this network, 10/8, 127/8, 100.64/10, 169.254/16, 172.16/12, 192.168/16, and 224 and up.
function blockedV4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

// The eight 16-bit groups of an IPv6 address. A dotted IPv4 tail is turned into two groups first.
function v6Groups(ip) {
  let s = ip;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const o = dotted[1].split('.').map(Number);
    s = s.slice(0, -dotted[1].length) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const [head, tail] = s.split('::');
  const left = head ? head.split(':') : [];
  if (tail === undefined) return left.map((g) => parseInt(g, 16));
  const right = tail ? tail.split(':') : [];
  const zeros = Array(Math.max(0, 8 - left.length - right.length)).fill('0');
  return [...left, ...zeros, ...right].map((g) => parseInt(g, 16));
}

// IPv6: unspecified and loopback, the IPv4 ranges through a mapped address, unique local (fc00::/7), link-local (fe80::/10),
// site-local (fec0::/10) and multicast (ff00::/8). An address that does not parse is refused.
function blockedV6(ip) {
  const g = v6Groups(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  const headZero = g.slice(0, 5).every((x) => x === 0);
  if (headZero && g[5] === 0xffff) return blockedV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  if (g.slice(0, 7).every((x) => x === 0) && g[7] <= 1) return true;
  const first = g[0];
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

// True when a request comes straight from the home network, not through the gateway. The gateway tags every request it
// relays with X-Anvil-Client; a direct connection (the desktop app, on this machine or on the LAN) does not carry it. The
// source address must be loopback or a private address.
function isHomeLan(req) {
  if (req.headers['x-anvil-client'] !== undefined) return false;
  const ip = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (net.isIPv4(ip)) {
    return ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  }
  if (net.isIPv6(ip)) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip);
  return false;
}

// Checks an address without looking it up: http or https only, a host, no login, and no blocked host unless allowLocal.
// Returns { url } with the normalized address, or { error } with the words to show.
function checkUrl(text, allowLocal = false) {
  let u;
  try {
    u = new URL(String(text || ''));
  } catch (e) {
    return { error: NOT_AN_ADDRESS };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: ONLY_WEB };
  if (!u.hostname) return { error: NOT_AN_ADDRESS };
  if (u.username || u.password) return { error: LOGIN_IN_ADDRESS };
  if (!allowLocal && hostBlocked(u.hostname)) return { error: PRIVATE_ADDRESS };
  return { url: u.href };
}

// A short cache of name lookups, so every request of a page does not ask the resolver again.
const dnsCache = new Map();

// True when a host may be reached: the name rules, and then every address the name resolves to. A name that does not
// resolve is refused. With allowLocal the check is skipped (the home LAN, and the tests).
async function addressAllowed(host, allowLocal) {
  if (allowLocal) return true;
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (hostBlocked(h)) return false;
  if (net.isIP(h)) return true;
  const hit = dnsCache.get(h);
  if (hit && hit.until > Date.now()) return hit.ok;
  let ok = false;
  try {
    const all = await dns.promises.lookup(h, { all: true });
    ok = all.length > 0 && all.every((a) => !hostBlocked(a.address));
  } catch (e) {
    ok = false;
  }
  if (dnsCache.size >= DNS_MAX) dnsCache.clear();
  dnsCache.set(h, { ok, until: Date.now() + DNS_TTL_MS });
  return ok;
}

// checkUrl plus the address check. Resolves with { url } or { error }.
async function vetUrl(text, allowLocal) {
  const r = checkUrl(text, allowLocal);
  if (r.error) return r;
  if (!(await addressAllowed(new URL(r.url).hostname, allowLocal))) return { error: NO_STREAM };
  return r;
}

// Whether one request a streamed page makes may go out. Pictures, scripts and the rest are checked the same way as an
// address; data: and blob: stay inside the page and are let through, and anything else (file:, chrome:, ...) is refused.
async function requestAllowed(text, allowLocal) {
  let u;
  try {
    u = new URL(String(text));
  } catch (e) {
    return false;
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return true;
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return addressAllowed(u.hostname, allowLocal);
}

// A tap or a key coordinate, clamped to the viewport. Anything not a number is 0.
const coord = (v, max) => Math.min(max, Math.max(0, Number(v) || 0));
// Where a pointer lands in the viewport (vw x vh). The point (x, y) is in the picture space the app was showing, pw x ph pixels.
// The point is scaled to the viewport, and clamped to its last pixel. Without a usable picture size, the point is only clamped
// to the viewport, as coord does it (so an app that sends no picture size still works).
function mapPoint(x, y, pw, ph, vw, vh) {
  const known = (n) => Number.isFinite(n) && n > 0;
  if (known(pw) && known(ph) && known(vw) && known(vh)) {
    return {
      x: Math.min(vw - 1, Math.max(0, Math.round((Number(x) || 0) * vw / pw))),
      y: Math.min(vh - 1, Math.max(0, Math.round((Number(y) || 0) * vh / ph))),
    };
  }
  return { x: coord(x, vw), y: coord(y, vh) };
}
// The width and height of a JPEG, read from its frame header (the SOF0, SOF1 or SOF2 marker). Walks the segments from the start
// of the file, skipping each one by its length. Null when the bytes are not a JPEG with a frame header.
function jpegSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    // Fill bytes (0xFF) before a marker are skipped.
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (i + 9 > buf.length) return null;
      const h = buf.readUInt16BE(i + 5);
      const w = buf.readUInt16BE(i + 7);
      return w > 0 && h > 0 ? { w, h } : null;
    }
    // A marker with no length (start of image, end of image, restart markers, and the stuffed zero byte).
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    // Any other segment has a length (two bytes, counting themselves) and is skipped whole.
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

// A scroll amount, clamped.
const delta = (v) => Math.min(5000, Math.max(-5000, Number(v) || 0));
// A click count from 1 to 3.
const clicks = (n) => Math.min(3, Math.max(1, Math.round(Number(n)) || 1));
// A short string from a message, or '' when it is not one.
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// The Windows virtual-key code Chrome expects with a key: from the special keys, the letter or digit of the physical key,
// or the F keys. 0 when there is none.
function vkOf(key, code) {
  if (SPECIAL_VK[key] !== undefined) return SPECIAL_VK[key];
  const letter = /^Key([A-Z])$/.exec(code || '');
  if (letter) return letter[1].charCodeAt(0);
  const digit = /^Digit([0-9])$/.exec(code || '');
  if (digit) return 48 + Number(digit[1]);
  const f = /^F([1-9]|1[0-2])$/.exec(key);
  if (f) return 111 + Number(f[1]);
  return 0;
}

// Fits a requested viewport to the allowed sizes. A missing size gets the default.
function clampSize(w, h) {
  const fit = (v, lo, hi, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
  };
  return { w: fit(w, SIZE.minW, SIZE.maxW, SIZE.defaultW), h: fit(h, SIZE.minH, SIZE.maxH, SIZE.defaultH) };
}

// A token bucket: a socket may send `burst` messages at once, then `rate` a second. take() is false when over the limit.
// The clock is passed in by the tests.
class TokenBucket {
  constructor(rate, burst, now = () => Date.now()) {
    this.rate = rate;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.at = now();
  }

  take() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.at) / 1000) * this.rate);
    this.at = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// The reason a site refuses to be shown in a frame, from its answer's headers: X-Frame-Options DENY or SAMEORIGIN, or a
// CSP frame-ancestors other than * (Anvil's origin is never the site's own). Returns the reason, or null.
function refusalOf(headers) {
  const xfo = String(headers['x-frame-options'] || '').trim().toUpperCase();
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN') return 'x-frame-options';
  for (const policy of [].concat(headers['content-security-policy'] || [])) {
    for (const directive of String(policy).split(';')) {
      const d = directive.trim();
      if (!/^frame-ancestors(\s|$)/i.test(d)) continue;
      if (d.slice('frame-ancestors'.length).trim() !== '*') return 'frame-ancestors';
    }
  }
  return null;
}

// The headers of one answer, with no cookies and no body read. Rejects on a network error or a timeout.
function headersOf(u, method, ms) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: { 'User-Agent': 'Anvil-frame-check', Accept: '*/*' }, timeout: ms }, (res) => {
      res.on('error', () => {});
      const out = { status: res.statusCode, headers: res.headers };
      res.destroy();
      resolve(out);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// Whether a site can be shown in a frame. Resolves { embeddable: true } or { embeddable: false, reason }. A HEAD is tried
// first (GET when HEAD fails or is refused), redirects are followed up to three times, and each new address must pass the
// same rules. Anything that goes wrong, a host that is not allowed, or the five-second limit, means embeddable: true, so the
// frame gets its own try.
async function frameVerdict(text, allowLocal, timeoutMs = FRAME_CHECK_MS) {
  const ok = { embeddable: true };
  const deadline = Date.now() + timeoutMs;
  const first = checkUrl(text, allowLocal);
  if (first.error) return ok;
  let target = new URL(first.url);
  for (let hop = 0; hop <= FRAME_HOPS; hop++) {
    if (!(await addressAllowed(target.hostname, allowLocal))) return ok;
    if (deadline - Date.now() <= 0) return ok;
    let res = null;
    try {
      res = await headersOf(target, 'HEAD', deadline - Date.now());
    } catch (e) {
      res = null;
    }
    if (!res || res.status === 405 || res.status === 501) {
      try {
        res = await headersOf(target, 'GET', Math.max(1, deadline - Date.now()));
      } catch (e) {
        return ok;
      }
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      try {
        target = new URL(res.headers.location, target);
      } catch (e) {
        return ok;
      }
      if (checkUrl(target.href, allowLocal).error) return ok;
      continue;
    }
    const reason = refusalOf(res.headers);
    return reason ? { embeddable: false, reason } : ok;
  }
  return ok;
}

// A DevTools connection over pipes: one JSON message each way, each ended by a NUL byte. Commands carry ids and are answered
// by their replies; every event is passed to onEvent with the session it belongs to. When the pipe ends, the commands still
// waiting fail and onClose runs.
class Cdp {
  constructor(out, inp) {
    this.out = out;
    this.nextId = 1;
    this.waiting = new Map();
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.onEvent = () => {};
    this.onClose = () => {};
    inp.on('data', (chunk) => this.feed(chunk));
    inp.on('end', () => this.end());
    inp.on('close', () => this.end());
    inp.on('error', () => {});
    out.on('error', () => {});
  }

  // Adds the bytes the browser sent, and handles every whole message among them.
  feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    let at = this.buf.indexOf(0);
    while (at !== -1) {
      const text = this.buf.subarray(0, at).toString('utf8');
      this.buf = this.buf.subarray(at + 1);
      this.message(text);
      at = this.buf.indexOf(0);
    }
  }

  // One message from the browser: a reply to a command, or an event. A message that is not JSON is skipped.
  message(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (msg.id !== undefined) {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message || 'command failed'));
      else w.resolve(msg.result || {});
      return;
    }
    try {
      this.onEvent(msg.method, msg.params || {}, msg.sessionId);
    } catch (e) {
      // a bad event is not allowed to stop the others
    }
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('the browser connection is closed'));
      const id = this.nextId++;
      this.waiting.set(id, { resolve, reject });
      this.out.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  // The pipe has ended: the commands still waiting fail, and the owner is told once.
  end() {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiting.values()) w.reject(new Error('the browser connection is closed'));
    this.waiting.clear();
    this.onClose();
  }

  close() {
    try {
      this.out.end();
    } catch (e) {
      // already closed
    }
    this.end();
  }
}

// The streamed-tab service. ctx supplies config (home, streamAllowLocal, streamChrome) and log. opts are for the tests:
// detachMs (how long a tab with no app keeps its page), pingMs (the socket ping), browserIdleMs (the timers), allowLocal and
// chromeBin (instead of the config). The detach time comes from config.streamDetachMs, or ANVIL_STREAM_DETACH_MS.
function create(ctx, opts = {}) {
  const config = ctx.config || {};
  const log = ctx.log || (() => {});
  const detachMs = opts.detachMs || Number(config.streamDetachMs) || Number(process.env.ANVIL_STREAM_DETACH_MS) || DETACH_MS;
  const pingMs = opts.pingMs || PING_MS;
  const browserIdleMs = opts.browserIdleMs || BROWSER_IDLE_MS;
  const chromeBin = opts.chromeBin || config.streamChrome || '/usr/bin/google-chrome';
  const defaultLocal = opts.allowLocal !== undefined ? !!opts.allowLocal : !!config.streamAllowLocal;
  // The browser's own folders in the Anvil data folder: its home, and its profile (never the owner's).
  const home = config.home || PATHS.data;
  const streamHome = path.join(home, 'stream-home');
  const profileDir = path.join(home, 'stream-profile');
  // The real engine's own profile, never shared with the fast browser.
  const realProfileDir = path.join(home, 'stream-profile-real');
  const realSites = realSitesOf(config);
  // The user the browser runs as. Tests give another one to check that a missing user is refused.
  const streamUser = opts.streamUser || STREAM_USER;
  // Root starts the browser as streamUser. Anyone else (a developer's own machine) starts it as themselves, sandbox on.
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  // Streamed tabs that hold a page, or are opening one. Also the count the MAX_TABS limit checks.
  const active = new Set();
  // The session ids (see openTab) of the tabs that hold a page. A socket that comes back with one resumes that tab.
  const sessions = new Map();
  // Two browser slots: the fast (headless) one and the real one. Each has its running browser (or null), the launch in progress
  // (which tabs that ask at once share), and the timer that stops it once none of its tabs is left.
  const slots = {
    fast: { browser: null, starting: null, stopTimer: null },
    real: { browser: null, starting: null, stopTimer: null },
  };
  // Which slot a tab uses. A tab that has not been given an engine yet counts as fast, so its browser is not stopped under it.
  const slotOf = (tab) => (tab.kind === 'real' ? 'real' : 'fast');
  // True when a tab that holds a page is on the real engine (see openTab).
  const usesVideo = (tab) => tab.kind === 'real' && tab.h264 === true;
  // Whether any tab of a slot is left.
  const tabsOn = (kind) => [...active].some((t) => slotOf(t) === kind);

  // Sends one JSON message to the app, unless the socket is already closed.
  function sendJson(tab, obj) {
    if (tab.ws.readyState === WebSocket.OPEN) tab.ws.send(JSON.stringify(obj));
  }
  const sendErr = (tab, msg) => sendJson(tab, { t: 'err', msg });

  // Pings one socket every pingMs. A socket that has missed PING_MISSES pongs in a row is dropped, which detaches its tab.
  function startPing(tab) {
    tab.missed = 0;
    tab.pinger = setInterval(() => {
      if (tab.ws.readyState !== WebSocket.OPEN) return;
      if (tab.missed >= PING_MISSES) {
        log('stream: tab dropped, its socket missed its pings');
        return tab.ws.terminate();
      }
      tab.missed += 1;
      return tab.ws.ping();
    }, pingMs);
    tab.pinger.unref();
  }
  function stopPing(tab) {
    clearInterval(tab.pinger);
    tab.pinger = null;
  }

  // Ends a tab: tells the app why, and closes the socket with a code (the app does not retry the 4000 codes).
  function endTab(tab, code, msg) {
    if (msg) sendErr(tab, msg);
    if (tab.ws.readyState === WebSocket.OPEN) tab.ws.close(code, String(code));
    closeTab(tab);
  }

  // Frees a tab: its Chrome page is closed, and when no tab is left the browser stops after a short wait.
  function closeTab(tab) {
    if (tab.closed) return;
    tab.closed = true;
    clearTimeout(tab.detachTimer);
    clearTimeout(tab.trail);
    clearTimeout(tab.videoTimer);
    stopPing(tab);
    if (tab.sid) sessions.delete(tab.sid);
    active.delete(tab);
    releaseReal(tab);
    const b = tab.browser;
    if (b && tab.targetId) {
      b.owned.delete(tab.targetId);
      if (tab.sessionId) b.sessions.delete(tab.sessionId);
      if (!b.exited) b.cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
    }
    log('stream: tab closed');
    const kind = slotOf(tab);
    if (!tabsOn(kind)) scheduleStop(kind);
  }

  function scheduleStop(kind) {
    const slot = slots[kind];
    clearTimeout(slot.stopTimer);
    slot.stopTimer = setTimeout(() => {
      if (!tabsOn(kind) && slot.browser) stopBrowser(slot.browser);
    }, browserIdleMs);
    slot.stopTimer.unref();
  }

  // A real tab lets go of the page: its video stops, and the helper releases any button it holds. Used when the tab ends, drops
  // off, or hands its page to another socket. A tab of the fast engine has none of this.
  function releaseReal(tab) {
    const b = tab.browser;
    clearTimeout(tab.videoTimer);
    tab.videoTimer = null;
    if (tab.kind !== 'real' || !b || b.exited) return;
    videoStop(tab);
    writeCtl(b.inputFd, video.RELEASE_LINE);
  }

  // The app's socket closed (or dropped). A tab that never got its page is closed. A tab with a page is detached: nothing is
  // sent to the socket any more and the picture stops, but the page keeps running (its sound too) for detachMs, so the app can
  // come back to it with its sid. After that the tab closes like any other.
  function onSocketClose(tab) {
    stopPing(tab);
    if (tab.closed) return;
    if (!tab.live) return closeTab(tab);
    tab.attached = false;
    tab.latest = null;
    clearTimeout(tab.trail);
    tab.trail = null;
    releaseReal(tab);
    tryCmd(tab, 'Page.stopScreencast');
    clearTimeout(tab.detachTimer);
    tab.detachTimer = setTimeout(() => closeTab(tab), detachMs);
    tab.detachTimer.unref();
    log('stream: tab detached');
  }

  // The app closed its Anvil tab: the page is closed at once, and the socket with it.
  function closeNow(tab) {
    const ws = tab.ws;
    closeTab(tab);
    if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'closed');
  }

  // The app says whether its tab is hidden (another Anvil tab, another browser tab, a sleeping screen). Hidden: the picture stops,
  // and the page keeps running, sound included. Visible: the picture starts again, with a fresh frame at once.
  async function visibility(tab, hidden) {
    tab.hidden = hidden === true;
    if (!live(tab)) return undefined;
    if (tab.hidden) {
      tab.latest = null;
      if (usesVideo(tab)) return videoStop(tab);
      return tryCmd(tab, 'Page.stopScreencast');
    }
    if (usesVideo(tab)) {
      tab.needKey = true;
      return videoRun(tab);
    }
    await restartScreencast(tab);
    return freshFrame(tab);
  }

  // The newest picture of the page, taken now (not waiting for the page to change). It goes out through sendLatest. It is labelled
  // with the size in its own JPEG header (scrollbars and all); when that cannot be read, with the last picture's size, then the
  // window's.
  async function freshFrame(tab) {
    if (!live(tab) || tab.hidden || usesVideo(tab)) return undefined;
    const r = await pictureCmd(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: QUALITY[tab.q].jpeg });
    const size = jpegSize(Buffer.from(r.data, 'base64')) || { w: tab.picW || tab.w, h: tab.picH || tab.h };
    tab.picW = size.w;
    tab.picH = size.h;
    tab.latest = { data: r.data, w: size.w, h: size.h };
    return sendLatest(tab);
  }

  // The app comes back with the sid of a tab. The new socket takes over the live page without a reload, so its scroll, its
  // playing sound and its state are kept. An old socket that is still open is closed with 4004 (taken over), and the app does
  // not retry that. An unknown or closed sid is answered with ok false, and the app opens a fresh tab instead.
  async function resumeTab(tab, msg) {
    const old = sessions.get(msg.resume);
    if (!old || old.closed || !old.live || !old.browser) return sendJson(tab, { t: 'resume', ok: false });
    tab.opened = true;
    for (const k of ['sid', 'browser', 'targetId', 'sessionId', 'mainFrame', 'wanted', 'w', 'h', 'picW', 'picH', 'q', 'interval', 'buttons', 'live', 'hidden', 'kind', 'engine', 'auto', 'noVideo']) {
      tab[k] = old[k];
    }
    // The old record lets go of the page. It is marked closed, so closing it later does not close the page.
    const oldWs = old.ws;
    releaseReal(old);
    old.closed = true;
    clearTimeout(old.trail);
    clearTimeout(old.detachTimer);
    stopPing(old);
    active.delete(old);
    active.add(tab);
    clearTimeout(slots[slotOf(tab)].stopTimer);
    sessions.set(tab.sid, tab);
    old.browser.sessions.set(tab.sessionId, tab);
    if (oldWs.readyState === WebSocket.OPEN) oldWs.close(CLOSE.taken, 'taken over');
    sendJson(tab, { t: 'resume', ok: true });
    sendJson(tab, { t: 'engine', real: tab.kind === 'real', auto: tab.auto === true });
    // The size and quality the app has now. The picture starts again, unless the tab is hidden, with a fresh frame.
    const size = tab.kind === 'real' ? evenSize(msg.w, msg.h) : clampSize(msg.w, msg.h);
    tab.w = size.w;
    tab.h = size.h;
    if (QUALITY[msg.q]) tab.q = msg.q;
    tab.interval = 1000 / QUALITY[tab.q].fps;
    tab.h264 = old.h264 === true && msg.h264 === true && !tab.noVideo;
    if (tab.kind === 'real') {
      if (usesVideo(tab)) {
        tab.needKey = true;
        videoRun(tab);
      } else {
        await sizeWindow(tab);
        if (!tab.hidden) {
          await restartScreencast(tab);
          await freshFrame(tab);
        }
      }
      return sendNav(tab);
    }
    await cmd(tab, 'Emulation.setDeviceMetricsOverride', metricsParams(tab));
    if (!tab.hidden) {
      await restartScreencast(tab);
      await freshFrame(tab);
    }
    return sendNav(tab);
  }

  // How the browser is started, worked out once. As root it runs as streamUser, in a systemd unit (see launch): the unit has its
  // own mount namespace, no privileges, a memory cap and the lowest priority. Root with no working systemd-run is refused,
  // rather than run some other way that cannot also hide the rest of the data folder. Anyone else starts it as themselves.
  let mode = null;
  function startMode() {
    if (mode) return mode;
    if (!isRoot) {
      mode = { via: 'direct' };
      return mode;
    }
    const uid = spawnSync('id', ['-u', streamUser], { encoding: 'utf8' });
    if (uid.status !== 0) throw new Error(`the streaming browser user ${streamUser} is not set up (run scripts/setup-stream-user.sh)`);
    if (!systemdUsable(streamUser)) throw new Error('systemd-run cannot start the streaming browser as its user here');
    const gid = spawnSync('id', ['-g', streamUser], { encoding: 'utf8' });
    mode = { via: 'systemd', uid: Number(uid.stdout), gid: Number(gid.stdout) };
    return mode;
  }

  // Makes the browser's home and profile folders if they are not there. They belong to its user, and are private to it (700).
  function prepareFolders(uid, gid, dirs) {
    for (const dir of dirs) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (uid !== undefined) fs.chownSync(dir, uid, gid);
      fs.chmodSync(dir, 0o700);
    }
  }

  // The folder the browser program really sits in (its wrapper script links into it). The browser's unit may read that folder.
  function programDir(bin) {
    try {
      return path.dirname(fs.realpathSync(bin));
    } catch (e) {
      return path.dirname(bin);
    }
  }

  // Starts Chrome in its unit, as streamUser: its mount namespace shows only its program folder, its home and its profile
  // (not the rest of the data folder, /opt, /root, /home or /mnt). The DevTools pipes are its stdin and stdout, handed on as
  // fds 3 and 4 (PIPE_HANDOFF). The sandbox stays on. Resolves with the browser record once its DevTools connection answers.
  async function launch(kind, size) {
    // The /dev/null check comes first: nothing starts when the browser could not run its shell at all.
    let devNull = null;
    try {
      devNull = fs.statSync('/dev/null');
    } catch (e) {
      // no stat: devNullCheck refuses it
    }
    const devNullWords = devNullCheck(devNull);
    if (devNullWords) {
      log(devNullWords);
      throw Object.assign(new Error(devNullWords), { words: devNullWords });
    }
    const real = kind === 'real';
    const how = startMode();
    prepareFolders(how.uid, how.gid, real ? [streamHome, realProfileDir] : [streamHome, profileDir]);
    const args = real ? realArgs(size) : [
      '--headless=new', `--user-data-dir=${profileDir}`,
      // WebGL2 via software SwiftShader (no GPU device in the unit); Chrome 137+ needs --enable-unsafe-swiftshader.
      '--disable-gpu', '--disable-gpu-compositing', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-features=Vulkan', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
      '--disable-breakpad', '--js-flags=--max-old-space-size=512', '--renderer-process-limit=4',
      '--remote-debugging-pipe',
    ];
    // The sound server's folder (XDG_RUNTIME_DIR). In the unit it is /run/<name>, a RuntimeDirectory only the browser's user
    // can use. Without root it is a private folder of its own. Pulse and PipeWire look only there, so no desktop sound is seen.
    // The real engine's video socket and control pipes live in the same folder.
    const runName = how.via === 'systemd' ? `anvil-stream-${process.pid}-${crypto.randomBytes(4).toString('hex')}` : null;
    const runDir = runName ? `/run/${runName}` : fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-audio-'));
    // No DISPLAY, and no GPU device: the fast browser is headless and uses no graphics card. The real one gets its display
    // from the shell (see realShell), and still has no GPU device.
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: streamHome, CUDA_VISIBLE_DEVICES: '',
      XDG_RUNTIME_DIR: runDir, PIPEWIRE_RUNTIME_DIR: runDir, PULSE_SERVER: `unix:${runDir}/pulse/native`, PULSE_SINK: 'anvil_sink',
    };
    const shell = ['/bin/sh', '-c', real ? realShell() : audio.wrap(PIPE_HANDOFF), chromeBin, ...args];
    let proc;
    let unit = null;
    if (how.via === 'systemd') {
      // A random name: a browser that is still stopping must not hold the name of the next one.
      unit = `${runName}.service`;
      const props = [
        `User=${streamUser}`, `Group=${streamUser}`,
        'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectSystem=strict', 'ProtectHome=yes',
        `TemporaryFileSystem=${home}`, `BindPaths=${streamHome} ${real ? realProfileDir : profileDir}`,
        'TemporaryFileSystem=/opt', `BindReadOnlyPaths=${programDir(chromeBin)}`, 'InaccessiblePaths=/mnt /run/user -/run/pulse',
        `RuntimeDirectory=${runName}`, 'RuntimeDirectoryMode=0700',
        `MemoryMax=${real ? REAL_MEM_MAX : MEM_MAX}`, 'Nice=19', 'CPUWeight=20', 'TimeoutStopSec=5',
      ];
      const setenv = Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`);
      // The real shell has $ in it ($R, $DISPLAY, $$): systemd must not expand those.
      const expand = real ? ['--expand-environment=no'] : [];
      const sdArgs = ['--pipe', '--wait', '--collect', '--quiet', ...expand, `--unit=${unit}`, ...props.flatMap((p) => ['-p', p]), ...setenv, '--', ...shell];
      proc = spawn('systemd-run', sdArgs, { stdio: ['pipe', 'pipe', 'pipe'], env });
    } else {
      // Not root: as this user, at the lowest priority, in its own process group (for the stop and the memory watchdog).
      proc = spawn('nice', ['-n', '19', ...shell], { stdio: ['pipe', 'pipe', 'pipe'], detached: true, env });
    }
    const b = {
      kind, proc, unit, pgid: proc.pid, args, cdp: null, sessions: new Map(), owned: new Set(), exited: false, watch: null, audio: null, runDir: unit ? null : runDir,
      // The real engine's folder (its sockets and pipes), its control pipes and its video, and what it has sent so far.
      ctlDir: runDir, videoFd: null, inputFd: null, video: null, videoTab: null, xAt: 0, stats: { aus: 0, keys: 0, bytes: 0 },
    };
    // The unit's stderr is the sound: the status line, then Ogg. It is always read, so the pipe never backs up.
    b.audio = new audio.AudioChannel();
    b.audio.on('head', () => audioHead(b));
    b.audio.on('packet', (p) => audioPacket(b, p));
    b.audio.on('down', (why) => audioDown(b, why));
    proc.stderr.on('data', (d) => b.audio.push(d));
    proc.stderr.on('error', () => {});
    proc.on('error', () => onExit(b));
    proc.on('exit', () => onExit(b));
    liveBrowsers.add(b);
    b.cdp = new Cdp(proc.stdin, proc.stdout);
    b.cdp.onEvent = (method, params, sessionId) => onBrowserEvent(b, method, params, sessionId);
    b.cdp.onClose = () => onExit(b);
    try {
      // Downloads are refused, and every new page is watched so a pop-up can be closed.
      await withTimeout(b.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }), START_MS, 'the browser did not start in time');
      await b.cdp.send('Target.setDiscoverTargets', { discover: true });
      // The real engine: its video socket, and the control pipes of the display (the shell made them before Chrome).
      if (real) await setupVideo(b, how);
    } catch (e) {
      await stopBrowser(b);
      throw e;
    }
    // The sound server reports before Chrome starts, so its state is known by now. A late report counts as no sound.
    await withTimeout(b.audio.ready, 2000, 'no sound report').catch(() => {});
    // Not root: the memory limit is a watchdog on the whole group. In the unit, MemoryMax does it.
    if (how.via !== 'systemd') {
      const limit = real ? REAL_MEM_LIMIT : MEM_LIMIT;
      b.watch = setInterval(() => {
        if (groupRss(b.pgid) > limit) {
          log('stream: browser over its memory limit, stopping it');
          stopBrowser(b);
        }
      }, 5000);
      b.watch.unref();
    }
    log(real ? 'stream: real browser started' : 'stream: browser started');
    return b;
  }

  // The real engine's arguments: headful kiosk Chrome on the private display, at the first tab's size. Never headless, never
  // automation flags, and no DevTools port (the pipe only). The device scale is 1, so X pixels are CSS pixels whatever the host's
  // GTK or Xft settings say.
  function realArgs(size) {
    return [
      `--user-data-dir=${realProfileDir}`, '--kiosk', '--window-position=0,0', `--window-size=${size.w},${size.h}`, '--force-device-scale-factor=1',
      '--disable-blink-features=AutomationControlled', '--password-store=basic', '--hide-crash-restore-bubble', '--deny-permission-prompts',
      // WebGL2 via software SwiftShader (no GPU device in the unit); Chrome 137+ needs --enable-unsafe-swiftshader.
      '--disable-gpu', '--disable-gpu-compositing', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-features=Vulkan,Translate', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-breakpad',
      '--js-flags=--max-old-space-size=1024', '--renderer-process-limit=4', '--remote-debugging-pipe', 'about:blank',
    ];
  }

  // The real engine's video and input: a unix socket where ffmpeg connects (one connection per capture run), and the two
  // control pipes (video-ctl for the capture, input-ctl for the helper). The socket belongs to the browser's user.
  async function setupVideo(b, how) {
    const sock = path.join(b.ctlDir, 'video.sock');
    fs.rmSync(sock, { force: true });
    const server = net.createServer((conn) => onVideoConnection(b, conn));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    b.video = { server, conn: null };
    if (how.via === 'systemd') fs.chownSync(sock, how.uid, how.gid);
    b.videoFd = await openCtl(path.join(b.ctlDir, 'video-ctl'));
    b.inputFd = await openCtl(path.join(b.ctlDir, 'input-ctl'));
  }

  // One capture connection (ffmpeg's). Each one gets a fresh splitter; every access unit goes to the tabs that are on video.
  // Only the newest connection is kept: an older one that is still open is dropped.
  function onVideoConnection(b, conn) {
    if (b.video && b.video.conn && b.video.conn !== conn) b.video.conn.destroy();
    if (b.video) b.video.conn = conn;
    const splitter = new video.H264Splitter();
    splitter.on('au', (au) => onAccessUnit(b, au));
    conn.on('data', (d) => splitter.push(d));
    conn.on('error', () => {});
    // The splitter is not ended here: the unit cut at the end of a capture is partial, and the app must not get it.
    conn.on('close', () => {
      if (b.video && b.video.conn === conn) b.video.conn = null;
    });
  }

  // One access unit of the capture: counted, then sent to each real tab that is on video, attached, not hidden and open. A
  // tab whose socket is backed up does not get it, and waits for the next key unit (needKey).
  function onAccessUnit(b, au) {
    b.stats.aus += 1;
    b.stats.bytes += au.data.length;
    if (au.key) b.stats.keys += 1;
    let out = null;
    for (const tab of b.sessions.values()) {
      if (!usesVideo(tab) || !live(tab) || !tab.attached || tab.hidden || tab.ws.readyState !== WebSocket.OPEN) continue;
      if (tab.ws.bufferedAmount > VIDEO_BUFFER_MAX) {
        tab.needKey = true;
        continue;
      }
      if (tab.needKey && !au.key) continue;
      tab.needKey = false;
      out = out || video.frame(au.data, au.key, Date.now());
      tab.ws.send(out, { binary: true });
    }
  }

  // Closes a browser's video and control parts: the socket, the connection, and the two pipes.
  function closeVideo(b) {
    if (b.video) {
      try {
        if (b.video.conn) b.video.conn.destroy();
        b.video.server.close();
      } catch (e) {
        // already closed
      }
      b.video = null;
    }
    for (const key of ['videoFd', 'inputFd']) {
      if (b[key] !== null) {
        try {
          fs.closeSync(b[key]);
        } catch (e) {
          // already closed
        }
        b[key] = null;
      }
    }
  }

  // Starts the capture of one real tab: the picture for its window size and quality. Debounced, so a drag of the window is one
  // capture. Only a tab that is on video, live, attached and not hidden gets one.
  function videoRun(tab) {
    if (!usesVideo(tab) || !live(tab) || tab.hidden || !tab.attached || !tab.browser) return undefined;
    clearTimeout(tab.videoTimer);
    tab.videoTimer = setTimeout(() => {
      tab.videoTimer = null;
      sendRun(tab);
    }, VIDEO_DEBOUNCE_MS);
    return undefined;
  }

  // Writes the run line for a tab now (see videoRun). The window is resized by the line too.
  function sendRun(tab) {
    if (!usesVideo(tab) || !live(tab) || tab.hidden || !tab.attached || tab.browser.exited) return;
    const q = video.VIDEO_QUALITY[tab.q];
    const line = video.runLine(tab.w, tab.h, q.fps, q.kbps);
    if (!line) return;
    // The picture is the size of the window it is captured at (see pointOf).
    tab.picW = tab.w;
    tab.picH = tab.h;
    tab.browser.videoTab = tab;
    writeCtl(tab.browser.videoFd, line);
  }

  // Stops the capture, if this tab is the one running it. The tab's pending start is cancelled too.
  function videoStop(tab) {
    clearTimeout(tab.videoTimer);
    tab.videoTimer = null;
    const b = tab.browser;
    if (!b || b.exited || b.videoTab !== tab) return;
    b.videoTab = null;
    writeCtl(b.videoFd, video.STOP_LINE);
  }

  // Resizes a real tab's window without a capture (a tab that is not on video). Sizes are whole, even numbers.
  async function sizeWindow(tab) {
    if (!tab.browser || tab.browser.exited) return;
    writeCtl(tab.browser.videoFd, video.sizeLine(tab.w, tab.h));
  }

  // Writes one input line of a real tab's browser. A button line also marks the time, for the key settle (see xSettle).
  function inputLine(tab, line, button) {
    if (!line || !tab.browser || tab.browser.exited) return;
    if (button) tab.browser.xAt = Date.now();
    writeCtl(tab.browser.inputFd, line);
  }

  // Keys, text and copy of a real tab wait until KEY_SETTLE_MS after its last click, so a click and then typing keep their order.
  async function xSettle(tab) {
    if (tab.kind !== 'real' || !tab.browser) return;
    const wait = tab.browser.xAt + KEY_SETTLE_MS - Date.now();
    if (wait > 0) await sleep(wait);
  }

  // The browser for the tabs, started when first needed. Tabs that ask while it starts share the one launch.
  function ensureBrowser(kind, size) {
    const slot = slots[kind];
    if (slot.browser && !slot.browser.exited) return Promise.resolve(slot.browser);
    if (!slot.starting) {
      slot.starting = launch(kind, size)
        .then((b) => {
          slot.browser = b;
          return b;
        })
        .catch((e) => {
          log(`stream: browser did not start: ${e.message}`);
          throw e;
        })
        .finally(() => {
          slot.starting = null;
        });
    }
    return slot.starting;
  }

  // The browser has ended, by itself or on purpose. Its tabs are told and closed (the app may reconnect).
  function onExit(b) {
    if (b.exited) return;
    b.exited = true;
    clearInterval(b.watch);
    liveBrowsers.delete(b);
    if (b.cdp) b.cdp.close();
    if (slots[b.kind].browser === b) slots[b.kind].browser = null;
    for (const tab of [...b.sessions.values()]) {
      sendErr(tab, 'The streaming browser stopped. Reconnecting...');
      if (tab.ws.readyState === WebSocket.OPEN) tab.ws.close(1011, 'browser');
      closeTab(tab);
    }
    closeVideo(b);
    signalBrowser(b, 'SIGKILL');
    if (b.audio) b.audio.down();
    // Not root: the sound folder is private to this browser, so it goes with it. (The unit's folder is removed by systemd.)
    if (b.runDir) fs.rmSync(b.runDir, { recursive: true, force: true });
    log('stream: browser stopped');
  }

  // Stops the browser: a polite stop first, then a kill after three seconds.
  async function stopBrowser(b) {
    if (slots[b.kind].browser === b) slots[b.kind].browser = null;
    if (b.exited) return;
    const gone = new Promise((resolve) => b.proc.once('exit', resolve));
    signalBrowser(b, 'SIGTERM');
    await Promise.race([gone, sleep(3000)]);
    if (!b.exited) signalBrowser(b, 'SIGKILL');
    onExit(b);
  }

  // Events from the browser. Without a session they are about targets: a pop-up from one of our pages is closed at once.
  // With a session they belong to one streamed tab.
  function onBrowserEvent(b, method, params, sessionId) {
    if (!sessionId) {
      if (method === 'Target.targetCreated') {
        const info = params.targetInfo || {};
        if (info.openerId && b.owned.has(info.openerId) && !b.owned.has(info.targetId)) {
          b.cdp.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
        }
      }
      return;
    }
    const tab = b.sessions.get(sessionId);
    if (tab) tabEvent(tab, method, params);
  }

  // A command to the tab's own page, which never fails the caller.
  function tryCmd(tab, method, params) {
    try {
      return tab.browser.cdp.send(method, params || {}, tab.sessionId).catch(() => {});
    } catch (e) {
      return Promise.resolve();
    }
  }
  // A command to the tab's own page: its answer, or a rejection.
  function cmd(tab, method, params) {
    return tab.browser.cdp.send(method, params || {}, tab.sessionId);
  }
  const live = (tab) => tab.live && !tab.closed;
  // A command about the picture. While the page goes to another address the browser refuses it for a moment ("Not attached to an
  // active page"), and the tab would stay without a picture: it is sent again then, for about two seconds.
  async function pictureCmd(tab, method, params) {
    for (let tries = 1; ; tries++) {
      try {
        return await cmd(tab, method, params);
      } catch (e) {
        if (tries >= 40 || !live(tab) || !/not attached to an active page/i.test(e.message)) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  function tabEvent(tab, method, p) {
    switch (method) {
      case 'Page.screencastFrame':
        return onFrame(tab, p);
      case 'Page.frameNavigated':
        if (p.frame.parentId) return undefined;
        tab.mainFrame = p.frame.id;
        return onMainFrame(tab, p.frame.url);
      case 'Page.navigatedWithinDocument':
        if (p.frameId === tab.mainFrame) sendNav(tab);
        return undefined;
      case 'Page.loadEventFired':
        return sendNav(tab);
      case 'Page.javascriptDialogOpening':
        // A dialog would hold the page still, so it is answered yes.
        return tryCmd(tab, 'Page.handleJavaScriptDialog', { accept: true });
      case 'Inspector.targetCrashed':
        return sendErr(tab, 'The page crashed. Press Reload to try again.');
      case 'Fetch.requestPaused':
        return onPaused(tab, p);
      default:
        return undefined;
    }
  }

  // A picture from the page. It is acknowledged at once (Chrome waits for that). Chrome sends a picture only when the page
  // changes, so a picture that comes too soon is not dropped: it is kept, and the newest one goes out when the frame rate
  // allows (sendLatest). Otherwise the last change of a page could stay off the screen until the next change.
  function onFrame(tab, p) {
    tryCmd(tab, 'Page.screencastFrameAck', { sessionId: p.sessionId });
    // A tab on video gets its pictures from the capture, so a screencast picture left from before is not sent.
    if (usesVideo(tab)) return;
    const meta = p.metadata || {};
    // The page's viewport in this picture: pointer messages are mapped to it (see pointOf).
    if (meta.deviceWidth && meta.deviceHeight) {
      tab.picW = meta.deviceWidth;
      tab.picH = meta.deviceHeight;
    }
    tab.latest = { data: p.data, w: meta.deviceWidth || tab.w, h: meta.deviceHeight || tab.h };
    const wait = tab.lastFrame + tab.interval - Date.now();
    if (wait > 0) {
      if (!tab.trail) tab.trail = setTimeout(() => { tab.trail = null; sendLatest(tab); }, wait);
      return;
    }
    sendLatest(tab);
  }

  // Sends the newest picture, unless the socket is closed or backed up (then it is tried again shortly).
  function sendLatest(tab) {
    if (!tab.latest || tab.closed || tab.hidden) return;
    if (tab.ws.readyState !== WebSocket.OPEN) return;
    if (tab.ws.bufferedAmount > BUFFER_MAX) {
      if (!tab.trail) tab.trail = setTimeout(() => { tab.trail = null; sendLatest(tab); }, 100);
      return;
    }
    const f = tab.latest;
    tab.latest = null;
    tab.lastFrame = Date.now();
    sendJson(tab, { t: 'frame', data: f.data, w: f.w, h: f.h });
  }

  // The main frame changed address. A page that landed somewhere not allowed is sent back to a blank page.
  function onMainFrame(tab, url) {
    if (url.startsWith('chrome-error:')) {
      sendErr(tab, FAILED_OPEN);
      return sendNav(tab);
    }
    if (url !== 'about:blank' && !checkUrl(url, tab.allowLocal).url) {
      sendErr(tab, FAILED_OPEN);
      tryCmd(tab, 'Page.navigate', { url: 'about:blank' });
      return undefined;
    }
    return sendNav(tab);
  }

  // Every request the page makes is answered: let through when its address is allowed, else failed.
  function onPaused(tab, p) {
    const fail = () => tryCmd(tab, 'Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
    requestAllowed(p.request.url, tab.allowLocal)
      .then((ok) => (ok ? tryCmd(tab, 'Fetch.continueRequest', { requestId: p.requestId }) : fail()))
      .catch(fail);
  }

  // Tells the app the page's address, title and whether Back and Forward can be used.
  async function sendNav(tab) {
    if (!live(tab)) return;
    try {
      const [hist, info] = await Promise.all([
        cmd(tab, 'Page.getNavigationHistory'),
        tab.browser.cdp.send('Target.getTargetInfo', { targetId: tab.targetId }),
      ]);
      const target = info.targetInfo || {};
      // A page that failed to load shows the address that was asked for, not the browser's error page.
      const url = String(target.url || '').startsWith('chrome-error:') ? tab.wanted : target.url;
      sendJson(tab, {
        t: 'url',
        url,
        title: target.title || '',
        canBack: hist.currentIndex > 0,
        canForward: hist.currentIndex < hist.entries.length - 1,
      });
    } catch (e) {
      // the page went away
    }
  }

  // The screencast settings of a tab: JPEG at its quality, at its viewport size.
  const screencastParams = (tab) => ({ format: 'jpeg', quality: QUALITY[tab.q].jpeg, maxWidth: tab.w, maxHeight: tab.h, everyNthFrame: 1 });
  const metricsParams = (tab) => ({ width: tab.w, height: tab.h, deviceScaleFactor: 1, mobile: false });
  // The picture is started again when its size or quality changes.
  async function restartScreencast(tab) {
    await tryCmd(tab, 'Page.stopScreencast');
    tab.interval = 1000 / QUALITY[tab.q].fps;
    await pictureCmd(tab, 'Page.startScreencast', screencastParams(tab));
  }

  // The first message of a socket: opens the address in a new Chrome page. A tab that cannot be opened is closed with the
  // words to show.
  async function openTab(tab, msg) {
    if (typeof msg.resume === 'string' && !tab.opened) return resumeTab(tab, msg);
    if (tab.opened) return sendErr(tab, 'This tab is already open.');
    tab.opened = true;
    if (active.size >= MAX_TABS) return endTab(tab, CLOSE.refused, `${MAX_TABS} streamed tabs are open already. Close one first.`);
    // The slot is taken now, before any wait, so a burst of opens cannot pass the limit.
    active.add(tab);
    tab.engine = ENGINES.includes(msg.engine) ? msg.engine : 'auto';
    tab.h264 = msg.h264 === true;
    tab.q = QUALITY[msg.q] ? msg.q : 'med';
    tab.interval = 1000 / QUALITY[tab.q].fps;
    const vet = await vetUrl(msg.url, tab.allowLocal);
    if (vet.error) return endTab(tab, CLOSE.refused, vet.error);
    if (tab.closed) return undefined;
    tab.wanted = vet.url;
    // The real engine is asked for, or chosen by the site list when the engine is auto.
    const real = tab.engine === 'real' || (tab.engine === 'auto' && isRealSite(vet.url, realSites));
    // The check and the claim below run in one step, with nothing waiting in between, so two opens cannot both take the real
    // engine. Only one real tab at a time: an attached one refuses this tab; a detached one is closed to make room.
    if (real) {
      if ([...active].some((t) => t !== tab && t.kind === 'real' && t.attached)) return endTab(tab, CLOSE.refused, REAL_BUSY);
      for (const t of [...active]) {
        if (t !== tab && t.kind === 'real' && !t.attached) closeTab(t);
      }
    }
    tab.kind = real ? 'real' : 'fast';
    tab.auto = real && tab.engine === 'auto';
    clearTimeout(slots[tab.kind].stopTimer);
    const size = real ? evenSize(msg.w, msg.h) : clampSize(msg.w, msg.h);
    tab.w = size.w;
    tab.h = size.h;
    sendJson(tab, { t: 'engine', real, auto: tab.auto });
    try {
      const b = await ensureBrowser(tab.kind, size);
      if (tab.closed) return undefined;
      tab.browser = b;
      const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank' });
      tab.targetId = targetId;
      b.owned.add(targetId);
      if (tab.closed) {
        b.owned.delete(targetId);
        b.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
        return undefined;
      }
      const { sessionId } = await b.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      tab.sessionId = sessionId;
      b.sessions.set(sessionId, tab);
      if (tab.closed) {
        b.sessions.delete(sessionId);
        return undefined;
      }
      await cmd(tab, 'Page.enable');
      // Every request is checked before it goes out (see onPaused).
      await cmd(tab, 'Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      // The real engine's window is the viewport, so it is never laid out by the page (no device metrics override).
      if (!real) await cmd(tab, 'Emulation.setDeviceMetricsOverride', metricsParams(tab));
      // The page counts as focused, so its timers and sound keep going while the app is in the background.
      await tryCmd(tab, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      tab.live = true;
      // The session id: the app sends it back with its next open, if this socket drops (see resumeTab). It is kept
      // for the tab's life and never logged.
      tab.sid = crypto.randomBytes(16).toString('hex');
      sessions.set(tab.sid, tab);
      sendJson(tab, { t: 'session', sid: tab.sid });
      if (usesVideo(tab)) {
        // The picture comes from the capture: it starts with a key picture, and no screencast runs.
        tab.needKey = true;
        videoRun(tab);
      } else {
        if (real) await sizeWindow(tab);
        await cmd(tab, 'Page.startScreencast', screencastParams(tab));
      }
      log('stream: tab opened');
      const r = await cmd(tab, 'Page.navigate', { url: tab.wanted });
      if (r.errorText) sendErr(tab, FAILED_OPEN);
      return undefined;
    } catch (e) {
      log('stream: tab could not be opened');
      // A launch that failed for a known reason (see devNullCheck) says that reason; anything else gets the generic words.
      return endTab(tab, CLOSE.refused, e.words || 'The streaming browser could not open this page.');
    }
  }

  // The viewport changes size: the page is laid out at the new size and the picture follows.
  async function resize(tab, msg) {
    if (!live(tab)) return undefined;
    if (tab.kind === 'real') return resizeReal(tab, msg);
    const size = clampSize(msg.w, msg.h);
    if (size.w === tab.w && size.h === tab.h) return undefined;
    tab.w = size.w;
    tab.h = size.h;
    await cmd(tab, 'Emulation.setDeviceMetricsOverride', metricsParams(tab));
    return restartScreencast(tab);
  }

  // A real tab's window is resized (no device metrics): on video the capture is started again at the new size; otherwise the
  // window is resized and the screencast follows, unless the tab is hidden.
  async function resizeReal(tab, msg) {
    const size = evenSize(msg.w, msg.h);
    if (size.w === tab.w && size.h === tab.h) return undefined;
    tab.w = size.w;
    tab.h = size.h;
    if (usesVideo(tab)) return videoRun(tab);
    await sizeWindow(tab);
    if (tab.hidden) return undefined;
    return restartScreencast(tab);
  }

  // Goes to an address typed in the bar. Only allowed addresses reach the page.
  async function navigate(tab, text) {
    // Still opening: the address is kept, and the open goes there once the page exists.
    if (!live(tab) && (!tab.opened || tab.closed)) return undefined;
    const vet = await vetUrl(text, tab.allowLocal);
    if (vet.error) return sendErr(tab, vet.error);
    // An auto tab on the fast engine does not go to a real site itself: the app opens that site in a fresh real tab.
    if (tab.kind === 'fast' && tab.engine === 'auto' && isRealSite(vet.url, realSites)) {
      return sendJson(tab, { t: 'engine', real: true, auto: true, reopen: vet.url });
    }
    tab.wanted = vet.url;
    if (!live(tab)) return undefined;
    const r = await cmd(tab, 'Page.navigate', { url: vet.url });
    if (r.errorText) sendErr(tab, FAILED_OPEN);
    return undefined;
  }

  // Back (-1) or Forward (+1) through the page's history, when there is an entry that way.
  async function historyStep(tab, step) {
    if (!live(tab)) return undefined;
    const h = await cmd(tab, 'Page.getNavigationHistory');
    const entry = h.entries[h.currentIndex + step];
    if (entry) await cmd(tab, 'Page.navigateToHistoryEntry', { entryId: entry.id });
    return undefined;
  }

  async function setQuality(tab, q) {
    if (!live(tab) || !QUALITY[q]) return undefined;
    tab.q = q;
    if (usesVideo(tab)) return videoRun(tab);
    return restartScreencast(tab);
  }

  // Where a pointer message lands on the page: its point, in the picture space it names (pw, ph), mapped to the picture the tab
  // last sent (picW, picH; the window's size until one has gone out). See mapPoint.
  function pointOf(tab, msg) {
    return mapPoint(msg.x, msg.y, msg.pw, msg.ph, tab.picW || tab.w, tab.picH || tab.h);
  }

  // A mouse press, release or move. The buttons still held are kept, so a drag moves with them down.
  function mouse(tab, msg) {
    if (!live(tab)) return undefined;
    const { x, y } = pointOf(tab, msg);
    const button = BUTTON_BITS[msg.button] ? msg.button : 'left';
    if (tab.kind === 'real') return realMouse(tab, msg, x, y, button);
    if (msg.kind === 'move') {
      return cmd(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: tab.buttons });
    }
    if (msg.kind === 'down') {
      tab.buttons |= BUTTON_BITS[button];
      return cmd(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: tab.buttons, clickCount: clicks(msg.clicks) });
    }
    if (msg.kind === 'up') {
      tab.buttons &= ~BUTTON_BITS[button];
      return cmd(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: tab.buttons, clickCount: clicks(msg.clicks) });
    }
    return undefined;
  }

  // A mouse event of the real engine: the helper makes it on the display, so the page gets a real (trusted) event. Buttons are
  // numbered as X numbers them (see XBUTTON).
  function realMouse(tab, msg, x, y, button) {
    if (msg.kind === 'move') return inputLine(tab, video.moveLine(x, y));
    if (msg.kind === 'down') return inputLine(tab, video.buttonLine('d', XBUTTON[button], x, y), true);
    if (msg.kind === 'up') return inputLine(tab, video.buttonLine('u', XBUTTON[button], x, y), true);
    return undefined;
  }

  function wheel(tab, msg) {
    if (!live(tab)) return undefined;
    const { x, y } = pointOf(tab, msg);
    return cmd(tab, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: delta(msg.dx), deltaY: delta(msg.dy),
    });
  }

  // A key press or release. Enter also carries its text, so a form or a text box gets the newline.
  async function key(tab, msg) {
    if (!live(tab)) return undefined;
    const k = str(msg.key, 32);
    if (!k) return undefined;
    const mods = Math.min(15, Math.max(0, Math.round(Number(msg.mods)) || 0));
    const vk = vkOf(k, str(msg.code, 32));
    const params = { key: k, code: str(msg.code, 32), modifiers: mods, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
    if (tab.kind === 'real') {
      await xSettle(tab);
      if (!live(tab)) return undefined;
    }
    if (msg.kind === 'up') return cmd(tab, 'Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
    if (msg.kind !== 'down') return undefined;
    if (k === 'Enter') params.text = '\r';
    return cmd(tab, 'Input.dispatchKeyEvent', { ...params, type: 'keyDown' });
  }

  // Typed characters, and pasted text: inserted as they are. The text is never logged.
  async function typed(tab, text) {
    if (!live(tab) || typeof text !== 'string' || !text) return undefined;
    if (Buffer.byteLength(text) > TEXT_MAX) return sendErr(tab, 'That text is too long to send (100 KB at most).');
    if (tab.kind === 'real') {
      await xSettle(tab);
      if (!live(tab)) return undefined;
    }
    return cmd(tab, 'Input.insertText', { text });
  }

  // The selected text of the page, sent back so the app can put it on the clipboard.
  async function copy(tab) {
    if (!live(tab)) return undefined;
    if (tab.kind === 'real') {
      await xSettle(tab);
      if (!live(tab)) return undefined;
    }
    const r = await cmd(tab, 'Runtime.evaluate', {
      expression: 'window.getSelection ? String(window.getSelection()) : ""',
      returnByValue: true,
    });
    const value = r.result && typeof r.result.value === 'string' ? r.result.value : '';
    return sendJson(tab, { t: 'clip', text: value.slice(0, TEXT_MAX) });
  }

  // One finger. A tap (short, and it does not move) is a click; a drag scrolls the page, as a wheel.
  async function touchInput(tab, msg) {
    if (!live(tab)) return undefined;
    const { x, y } = pointOf(tab, msg);
    if (msg.kind === 'start') {
      tab.touch = { x, y, at: Date.now(), moved: false, lastX: x, lastY: y };
      return undefined;
    }
    const t = tab.touch;
    if (!t) return undefined;
    if (msg.kind === 'move') {
      if (!t.moved && Math.hypot(x - t.x, y - t.y) < TAP_SLOP) return undefined;
      t.moved = true;
      const dx = t.lastX - x;
      const dy = t.lastY - y;
      t.lastX = x;
      t.lastY = y;
      return cmd(tab, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: delta(dx), deltaY: delta(dy) });
    }
    if (msg.kind === 'end') {
      tab.touch = null;
      if (t.moved || Date.now() - t.at > TAP_MS) return undefined;
      // A real tap is a click by the helper: press and release at the spot.
      if (tab.kind === 'real') {
        inputLine(tab, video.buttonLine('d', 1, x, y), true);
        return inputLine(tab, video.buttonLine('u', 1, x, y), true);
      }
      await cmd(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
      await cmd(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cmd(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    }
    return undefined;
  }

  // One message from the app. Each kind has its own handler; an unknown kind is ignored.
  // The sound of the browser, one mix for all its tabs. A tab gets the packets only after it asked for sound on the socket it
  // has now (audioWs), and was told the stream's start (audioSent). A socket that is full drops packets: nothing is queued.
  function audioOn(tab, head) {
    tab.audioSent = tab.ws;
    sendJson(tab, audio.stateOn(head));
  }
  // The client's switch: sound on (after the user's click) or off. Sound is refused with words when the sound server is not up.
  function audioRequest(tab, on) {
    const b = tab.browser;
    if (!on || !live(tab) || !b || b.exited) {
      tab.audioWs = null;
      tab.audioSent = null;
      return sendJson(tab, { t: 'audio', state: 'off', why: 'stopped' });
    }
    if (!b.audio || !b.audio.up) return sendJson(tab, { t: 'audio', state: 'off', why: 'unavailable' });
    tab.audioWs = tab.ws;
    if (b.audio.head) audioOn(tab, b.audio.head);
    return undefined;
  }
  // The stream's start is known (the OpusHead has come): every tab that asked for sound gets its start.
  function audioHead(b) {
    for (const tab of b.sessions.values()) {
      if (tab.audioWs && tab.audioWs === tab.ws && tab.audioSent !== tab.ws) audioOn(tab, b.audio.head);
    }
  }
  // One Opus packet of the sound: to each tab that has its start on this socket and can take it.
  function audioPacket(b, p) {
    let out = null;
    for (const tab of b.sessions.values()) {
      if (!live(tab) || tab.audioSent !== tab.ws || tab.ws.readyState !== WebSocket.OPEN) continue;
      if (tab.ws.bufferedAmount > audio.BUFFER_MAX) continue;
      out = out || audio.frame(p.data, Date.now());
      tab.ws.send(out, { binary: true });
    }
  }
  // The sound is over (the browser ended, or the sound server stopped): the tabs that had it are told why.
  function audioDown(b, why) {
    for (const tab of b.sessions.values()) {
      if (!tab.audioWs && !tab.audioSent) continue;
      tab.audioWs = null;
      tab.audioSent = null;
      sendJson(tab, { t: 'audio', state: 'off', why: why || 'stopped' });
    }
  }

  // The app's H.264 decoder failed: a real tab goes on with JPEG frames (the screencast), for the rest of its life.
  async function noVideo(tab) {
    if (tab.kind !== 'real' || tab.noVideo) return undefined;
    tab.noVideo = true;
    tab.h264 = false;
    videoStop(tab);
    if (!live(tab)) return undefined;
    await sizeWindow(tab);
    if (tab.hidden) return undefined;
    await restartScreencast(tab);
    return freshFrame(tab);
  }

  async function handle(tab, msg) {
    switch (msg.t) {
      case 'open':
        return openTab(tab, msg);
      case 'resize':
        return resize(tab, msg);
      case 'nav':
        return navigate(tab, msg.url);
      case 'back':
        return historyStep(tab, -1);
      case 'forward':
        return historyStep(tab, 1);
      case 'reload':
        return live(tab) ? cmd(tab, 'Page.reload', {}) : undefined;
      case 'quality':
        return setQuality(tab, msg.q);
      case 'mouse':
        return mouse(tab, msg);
      case 'wheel':
        return wheel(tab, msg);
      case 'key':
        return key(tab, msg);
      case 'text':
      case 'paste':
        return typed(tab, msg.text);
      case 'copy':
        return copy(tab);
      case 'vis':
        return visibility(tab, msg.hidden);
      case 'close':
        return closeNow(tab);
      case 'touch':
        return touchInput(tab, msg);
      case 'audio':
        return audioRequest(tab, msg.on);
      case 'novideo':
        return noVideo(tab);
      default:
        return undefined;
    }
  }

  // One message from the socket: rate-limited, parsed, and handed to handle.
  function onMessage(tab, data) {
    if (tab.closed) return;
    if (!tab.bucket.take()) {
      const now = Date.now();
      if (now - tab.floodAt > FLOOD_WINDOW_MS) {
        tab.floodAt = now;
        tab.flood = 0;
      }
      tab.flood += 1;
      if (tab.flood > FLOOD_MAX) endTab(tab, CLOSE.abuse, 'Too many messages.');
      return;
    }
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    Promise.resolve()
      .then(() => handle(tab, msg))
      .catch(() => sendErr(tab, 'That did not work on the page.'));
  }

  // A new streamed socket (the /stream websocket). meta.lan says the request came straight from the home network.
  // Nothing is opened until the app sends its open message. A socket with a page stays as long as it answers its pings.
  function attach(ws, query, meta = {}) {
    const tab = {
      ws,
      allowLocal: meta.lan === true || defaultLocal,
      opened: false,
      live: false,
      closed: false,
      attached: true,
      hidden: false,
      sid: null,
      detachTimer: null,
      pinger: null,
      missed: 0,
      targetId: null,
      sessionId: null,
      browser: null,
      wanted: '',
      mainFrame: null,
      w: SIZE.defaultW,
      h: SIZE.defaultH,
      // The size of the picture the app was last sent (the page's viewport, in pixels). Pointer messages are mapped to it.
      // 0 until a picture has gone out.
      picW: 0,
      picH: 0,
      q: 'med',
      interval: 1000 / QUALITY.med.fps,
      lastFrame: 0,
      latest: null,
      trail: null,
      buttons: 0,
      touch: null,
      bucket: new TokenBucket(RATE, BURST),
      flood: 0,
      floodAt: 0,
      // The engine: what the app asked for, whether the tab is on the real engine, whether that came from the site list, and
      // whether the app wants H.264 (see openTab). noVideo is set when the app's decoder failed.
      engine: 'auto',
      kind: null,
      auto: false,
      h264: false,
      noVideo: false,
      needKey: false,
      videoTimer: null,
    };
    ws.on('message', (data) => onMessage(tab, data));
    ws.on('pong', () => {
      tab.missed = 0;
    });
    ws.on('close', () => onSocketClose(tab));
    ws.on('error', () => {});
    startPing(tab);
    return tab;
  }

  // The frame check for an address (see frameVerdict). The home LAN and the allow-local setting may reach home addresses.
  // A site on the real list is never framed: it answers at once, with no header fetch. With quick (the app's first check) no
  // header is fetched at all, so a site that is not real is let through to its own frame try.
  async function embeddable(text, meta = {}) {
    if (isRealSite(text, realSites)) return { embeddable: false, reason: 'real-chrome', real: true };
    if (meta.quick === true) return { embeddable: true, real: false };
    const verdict = await frameVerdict(text, meta.lan === true || defaultLocal);
    return { ...verdict, real: false };
  }

  // Stops every streamed tab and both browsers. Called when the backend closes.
  async function shutdown() {
    for (const tab of [...active]) endTab(tab, 1001, 'The streaming browser is stopping.');
    for (const kind of ['fast', 'real']) clearTimeout(slots[kind].stopTimer);
    for (const kind of ['fast', 'real']) {
      if (slots[kind].browser) await stopBrowser(slots[kind].browser);
    }
  }

  // What the browsers are doing, for the tests and for a status check: whether the fast one runs, its flags, its profile
  // folder. The real engine's answer is under real: its tabs, its flags, whether it has a video connection, and the pictures
  // it has sent.
  function status() {
    const b = slots.fast.browser && !slots.fast.browser.exited ? slots.fast.browser : null;
    const r = slots.real.browser && !slots.real.browser.exited ? slots.real.browser : null;
    const detached = [...active].filter((t) => !t.attached).length;
    return {
      running: !!b, tabs: active.size, detached, profileDir, args: b ? [...b.args] : [], pgid: b ? b.pgid : null, unit: b ? b.unit : null, audio: !!(b && b.audio && b.audio.up),
      real: {
        running: !!r,
        tabs: [...active].filter((t) => t.kind === 'real').length,
        args: r ? [...r.args] : [],
        unit: r ? r.unit : null,
        audio: !!(r && r.audio && r.audio.up),
        video: !!(r && r.video && r.video.conn),
        aus: r ? r.stats.aus : 0,
        keys: r ? r.stats.keys : 0,
        profileDir: realProfileDir,
      },
    };
  }

  // Test helper: runs an expression in the newest streamed page and returns its value.
  async function evalForTest(expression) {
    const tab = [...active].reverse().find((t) => live(t));
    if (!tab) throw new Error('no streamed tab is open');
    const r = await cmd(tab, 'Runtime.evaluate', { expression, returnByValue: true });
    return r.result ? r.result.value : undefined;
  }

  return { attach, embeddable, shutdown, status, evalForTest, profileDir, realProfileDir };
}

module.exports = {
  create, checkUrl, hostBlocked, isHomeLan, refusalOf, frameVerdict, TokenBucket, clampSize, CLOSE, QUALITY, groupRss, STREAM_USER, PIPE_HANDOFF,
  realShell, devNullCheck, DEV_NULL_WORDS, evenSize, mapPoint, jpegSize,
};
