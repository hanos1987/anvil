'use strict';
// First run (docs/plans/anvil-shell.md, "First run"): the agents the user plugs in (CLI logins, API keys, a local server URL),
// the permissions step (server/permissions.js), and the step that picks the PM's model. Owner only. Logins run in
// server/carrier-login.js. The login sessions live in memory (a restart drops them), and "connected" is cached for 30 s.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { carrierOf } = require('./carrier');
const { PM_MODELS } = require('./settings');
const { fingerprintOf } = require('./secretbox');
const { CLIS, startLogin, runCommand, findOnPath, signedInFrom } = require('./carrier-login');

const LOGIN_TTL_MS = 10 * 60 * 1000;
const STATUS_TTL_MS = 30 * 1000;
const LOCAL_TIMEOUT_MS = 4000;
const KEY_MIN = 8;
const KEY_MAX = 512;
const URL_MAX = 300;
const NO_STORE = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0', 'X-Content-Type-Options': 'nosniff' };
// The OpenRouter key file: the first one server/usage.js reads.
const OPENROUTER_KEY_FILE = path.join(os.homedir(), '.openrouter_key');

// Every carrier the first run shows, in the order of the cards. The CLI ones take their program, login and status from
// server/carrier-login.js; the key and URL ones have no CLI.
const CARRIERS = {
  claude: { name: 'Claude', installCmd: 'npm install -g @anthropic-ai/claude-code', keyOption: false, note: 'Sign in with your Claude account. Anvil shows the link and the box for the code.' },
  codex: { name: 'Codex', installCmd: 'npm install -g @openai/codex', keyOption: true, note: 'Open the link and type the code on the website. Nothing is pasted back here.' },
  agy: { name: 'Antigravity (agy)', installCmd: "See the vendor's install page for Antigravity.", keyOption: false, note: 'Open the link, then paste the code back here.' },
  opencode: { name: 'opencode', installCmd: 'npm install -g opencode-ai', keyOption: false, note: 'Its login is a menu. Use "open in a terminal" to pick a provider.' },
  muse: { name: 'Muse', installCmd: "See the vendor's install page for Muse.", keyOption: true, note: 'Approve the code shown in your browser.' },
  openrouter: { name: 'OpenRouter', installCmd: '', keyOption: true, flow: 'key', note: 'Paste an API key. It is saved in a file only your user can read.' },
  local: { name: 'Local model server', installCmd: '', keyOption: false, flow: 'url', note: 'An OpenAI-style server address, for a model on your own GPU.' },
};
const CARRIER_IDS = Object.keys(CARRIERS);
// The command each CLI card opens in a terminal tab (the login itself, not the status check). openrouter and local have none:
// their tab is a plain shell.
const TERMINAL_ARGV = {
  claude: ['claude', 'auth', 'login'],
  codex: ['codex', 'login'],
  agy: ['agy', 'login'],
  opencode: ['opencode', 'auth', 'login'],
  muse: ['muse', 'login'],
};

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refuse = (status, message) => Object.assign(new Error(message), { status });
const randomId = () => crypto.randomBytes(8).toString('hex');

/** Writes the OpenRouter key file the way server/usage.js reads it: folder made 700 when missing, file 600, renamed into place. */
function writeKeyFile(file, key) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.key-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${key}\n`);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // the temp file was never made
    }
    throw err;
  }
}

/** A key from the request: trimmed, KEY_MIN to KEY_MAX characters, no spaces. The value is never put in a message. */
function cleanKey(v) {
  const key = typeof v === 'string' ? v.trim() : '';
  if (key.length < KEY_MIN || key.length > KEY_MAX || /\s/.test(key)) throw refuse(400, `the key must be ${KEY_MIN} to ${KEY_MAX} characters with no spaces`);
  return key;
}

/** A local server address: empty clears it; otherwise an http or https address (origin and path, no query or login). */
function cleanServerUrl(v) {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return '';
  const text = typeof v === 'string' ? v.trim() : '';
  if (text.length > URL_MAX) throw refuse(400, `the server address is longer than ${URL_MAX} characters`);
  let u;
  try {
    u = new URL(text);
  } catch {
    throw refuse(400, 'the server address must be a full http or https address');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw refuse(400, 'the server address must start with http:// or https://');
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/** The carrier a PM model runs on. muse/ models are accepted by prefix; the rest must be in the PM model list. */
function carrierOfPm(pm) {
  if (pm.startsWith('muse/') && pm.length > 5 && !/\s/.test(pm)) return 'muse';
  if (!PM_MODELS.includes(pm)) throw refuse(400, 'pmModel must be one of the PM models');
  const carrier = carrierOf(pm);
  return carrier === 'claude2' ? 'claude' : carrier;
}

/**
 * The first-run routes and the login sessions. ctx needs settings (get, update). opts: requireOwner (req) => void, which
 * throws unless the owner is calling (required); loginTtlMs, statusTtlMs, now, openrouterKeyFile, localTimeoutMs for tests.
 * Returns { routes, close }. close() stops any login still running.
 */
function create(ctx, opts = {}) {
  if (typeof opts.requireOwner !== 'function') throw new Error('setup needs requireOwner');
  const requireOwner = opts.requireOwner;
  const loginTtlMs = opts.loginTtlMs || LOGIN_TTL_MS;
  const statusTtlMs = opts.statusTtlMs !== undefined ? opts.statusTtlMs : STATUS_TTL_MS;
  const localTimeoutMs = opts.localTimeoutMs || LOCAL_TIMEOUT_MS;
  const now = opts.now || (() => Date.now());
  const keyFile = opts.openrouterKeyFile || OPENROUTER_KEY_FILE;
  const sessions = new Map(); // carrier -> { id, login, expiresAt, timer }: at most one login per carrier
  const statusCache = new Map(); // carrier -> { at, value }

  const param = (m, i) => decodeURIComponent(m[i]);
  const settingsNow = () => ctx.settings.get();
  const doneOf = (settings) => !!(settings.setup && settings.setup.done === true);
  const localUrlOf = (settings) => (settings.setup && typeof settings.setup.localUrl === 'string' ? settings.setup.localUrl : '');
  const builtinLocal = () => !!(ctx.config && ctx.config.localModel && ctx.config.localModel.configured === true);

  // Probes an OpenAI-style server: GET <url>/models. Never throws; the answer says whether it replied, and the model ids.
  async function probeModels(url) {
    try {
      const res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(localTimeoutMs) });
      if (!res.ok) return { ok: false, message: `The server answered ${res.status}` };
      const body = await res.json();
      const models = Array.isArray(body && body.data)
        ? body.data.map((m) => (m && typeof m.id === 'string' ? m.id : null)).filter(Boolean).slice(0, 50)
        : [];
      return { ok: true, models };
    } catch {
      return { ok: false, message: 'No answer from that address' };
    }
  }

  // Whether a carrier is installed and connected. Only fixed words are returned: never the CLI's output.
  async function checkCarrier(carrier) {
    if (carrier === 'openrouter') {
      const ok = fs.existsSync(keyFile);
      return { installed: true, connected: ok, detail: ok ? 'Key saved' : 'No key yet' };
    }
    if (carrier === 'local') {
      // A saved server address is checked. Without one, the built-in local model counts when its file, server and card are set
      // (server/config.js localModel.configured); it wakes when a turn uses it, so it is connected before it runs.
      const url = localUrlOf(settingsNow());
      if (url) {
        const r = await probeModels(url);
        return { installed: true, connected: r.ok, detail: r.ok ? 'Server answers' : r.message };
      }
      if (builtinLocal()) return { installed: true, connected: true, detail: 'The built-in local model is set up (it wakes when a turn uses it)' };
      return { installed: true, connected: false, detail: 'No server address yet' };
    }
    const cli = CLIS[carrier];
    if (!findOnPath(cli.bin)) return { installed: false, connected: false, detail: 'Not installed' };
    const signed = signedInFrom(await runCommand(cli.statusArgv, { timeoutMs: 20000, capture: true }));
    return { installed: true, connected: signed, detail: signed ? 'Signed in' : 'Not signed in' };
  }

  // The cached check for one carrier (cached for statusTtlMs). force skips the cache.
  async function statusOf(carrier, force = false) {
    const hit = statusCache.get(carrier);
    if (!force && hit && now() - hit.at < statusTtlMs) return hit.value;
    const value = await checkCarrier(carrier);
    statusCache.set(carrier, { at: now(), value });
    return value;
  }

  async function carrierInfo(id) {
    const meta = CARRIERS[id];
    const st = await statusOf(id);
    const cli = CLIS[id];
    return {
      id,
      name: meta.name,
      installed: st.installed,
      installCmd: meta.installCmd,
      connected: st.connected,
      detail: st.detail,
      flow: meta.flow || (cli ? cli.flow : 'url'),
      note: meta.note,
      keyOption: meta.keyOption,
    };
  }

  // The permissions part: server/permissions.js describe(store) once that file exists; until then the saved values, no meta.
  // It gets the settings store (not a copy of the settings), so its values are the saved switches over DEFAULTS.
  function permissionsOf(store) {
    let mod = null;
    try {
      mod = require('./permissions');
    } catch (err) {
      if (err.code !== 'MODULE_NOT_FOUND') throw err;
    }
    if (mod && typeof mod.describe === 'function') return mod.describe(store);
    return { values: store.get().permissions || {}, meta: [] };
  }

  async function overview() {
    const settings = settingsNow();
    const carriers = await Promise.all(CARRIER_IDS.map(carrierInfo));
    return {
      done: doneOf(settings),
      carriers,
      permissions: permissionsOf(ctx.settings),
      localServer: { url: localUrlOf(settings) || null },
    };
  }

  // Sessions. A session is dropped on cancel, on expiry (its timer, and when read late), or when a new login starts.
  function dropSession(carrier, id) {
    const s = sessions.get(carrier);
    if (!s || (id !== undefined && s.id !== id)) return;
    clearTimeout(s.timer);
    s.login.cancel();
    sessions.delete(carrier);
  }

  function sessionFor(carrier, id) {
    const s = sessions.get(carrier);
    if (!s || s.id !== id) throw refuse(404, 'that login was not found');
    if (now() >= s.expiresAt) {
      dropSession(carrier, id);
      throw refuse(404, 'that login expired: start it again');
    }
    return s;
  }

  function loginCli(carrier) {
    if (!CLIS[carrier]) throw refuse(400, `${CARRIERS[carrier] ? CARRIERS[carrier].name : carrier} has no login here: use its key or address`);
    return CLIS[carrier];
  }

  async function loginStart(carrier) {
    const cli = loginCli(carrier);
    const meta = CARRIERS[carrier];
    if (!cli.argv) throw refuse(400, `${meta.name} logs in through a menu: use "open in a terminal" instead`);
    if (!findOnPath(cli.bin)) throw refuse(400, `${meta.name} is not installed. Install it with: ${meta.installCmd}`);
    dropSession(carrier);
    const login = startLogin(cli, { check: async () => (await statusOf(carrier, true)).connected });
    const s = { id: randomId(), login, expiresAt: now() + loginTtlMs, timer: null };
    s.timer = setTimeout(() => dropSession(carrier, s.id), loginTtlMs);
    s.timer.unref();
    sessions.set(carrier, s);
    return { session: s.id, ...login.snapshot() };
  }

  function loginGet(carrier, id) {
    const s = sessionFor(carrier, id);
    return { session: s.id, ...s.login.snapshot() };
  }

  function loginPaste(carrier, id, b) {
    const s = sessionFor(carrier, id);
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    if (code.length < 4 || code.length > 512 || /\s/.test(code)) throw refuse(400, 'the code must be 4 to 512 characters with no spaces');
    s.login.paste(code);
    return { session: s.id, ...s.login.snapshot() };
  }

  // "Open in a terminal": the carrier's login (or a plain shell for a key or address carrier) in a terminal tab. The page opens
  // a tab by agent id, so the tab is made by ctx.agents.openShell({ name, argv, cwd }) (an agent whose tmux session runs argv;
  // server/terminals.js attaches to it). Without that, the answer is 501 and the card shows the command to run instead.
  async function loginTerminal(carrier) {
    const meta = CARRIERS[carrier];
    if (!meta) throw refuse(404, 'that carrier was not found');
    const argv = TERMINAL_ARGV[carrier] || [process.env.SHELL || '/bin/sh'];
    if (!ctx.agents || typeof ctx.agents.openShell !== 'function') throw refuse(501, 'terminal tabs are not available on this server');
    const agent = await ctx.agents.openShell({ name: `${meta.name} login`, argv, cwd: os.homedir() });
    return { agentId: agent.id };
  }

  function loginCancel(carrier, id) {
    sessionFor(carrier, id);
    dropSession(carrier, id);
    return { state: 'cancelled' };
  }

  // Saves a key. codex and muse take it on stdin from their own key command (never as an argument, never echoed); OpenRouter
  // gets the key file. The reply is a fingerprint (the first 8 hex of its sha256), never the key.
  async function keySave(carrier, b) {
    const key = cleanKey(b.key);
    const fingerprint = fingerprintOf(Buffer.from(key));
    if (carrier === 'openrouter') {
      writeKeyFile(keyFile, key);
    } else if (carrier === 'codex' || carrier === 'muse') {
      const cli = CLIS[carrier];
      if (!findOnPath(cli.bin)) throw refuse(400, `${CARRIERS[carrier].name} is not installed. Install it with: ${CARRIERS[carrier].installCmd}`);
      const argv = carrier === 'codex' ? ['codex', 'login', '--with-api-key'] : ['muse', 'auth', 'set', '--api-key-stdin'];
      const run = await runCommand(argv, { input: key, timeoutMs: 30000 });
      if (run.code !== 0) throw refuse(400, `${CARRIERS[carrier].name} did not take the key (exit ${run.code})`);
    } else {
      throw refuse(400, `${CARRIERS[carrier] ? CARRIERS[carrier].name : carrier} does not take a key here`);
    }
    statusCache.delete(carrier);
    return { saved: true, fingerprint };
  }

  // Saves the local server address (empty clears it) and says whether it answers.
  async function localServer(b) {
    const url = cleanServerUrl(b.url);
    ctx.settings.update({ setup: { localUrl: url } });
    statusCache.delete('local');
    if (!url) return { ok: false, models: [], message: 'No server address set' };
    const r = await probeModels(url);
    return r.ok ? { ok: true, models: r.models } : { ok: false, models: [], message: r.message };
  }

  // Finishes the first run: needs a connected carrier. A PM model, when one is sent, must be a PM model of a connected carrier.
  // With none sent (Start when no listed model matches a connected agent), the PM and agent models stay as they are.
  async function done(b) {
    if (b.pmModel !== undefined && b.pmModel !== null && typeof b.pmModel !== 'string') throw refuse(400, 'pmModel must be text');
    const pm = typeof b.pmModel === 'string' ? b.pmModel.trim() : '';
    const carrier = pm === '' ? null : carrierOfPm(pm);
    const connected = await Promise.all(CARRIER_IDS.map((id) => statusOf(id)));
    if (!connected.some((st) => st.connected)) throw refuse(400, 'connect at least one agent first');
    if (carrier && !(await statusOf(carrier, true)).connected) throw refuse(400, `${CARRIERS[carrier].name} is not connected, so it cannot run the PM`);
    ctx.settings.update(pm === '' ? { setup: { done: true } } : { setup: { done: true }, pm: { model: pm }, agents: { model: pm } });
    // The PM starts now if it is not running (its agent may only have been installed during this step).
    if (ctx.pm && typeof ctx.pm.ensure === 'function') ctx.pm.ensure();
    return { done: true };
  }

  const routes = [
    { method: 'GET', re: /^\/api\/setup$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), overview()) },
    { method: 'POST', re: /^\/api\/setup\/done$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), done(b)) },
    { method: 'PUT', re: /^\/api\/setup\/local-server$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), localServer(b)) },
    { method: 'POST', re: /^\/api\/setup\/key\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), keySave(param(m, 1), b)) },
    { method: 'POST', re: /^\/api\/setup\/login\/([^/]+)\/start$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), loginStart(param(m, 1))) },
    {
      method: 'GET',
      re: /^\/api\/setup\/login\/([^/]+)\/([0-9a-f]{16})$/,
      headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireOwner(req), loginGet(param(m, 1), param(m, 2))),
    },
    {
      method: 'POST',
      re: /^\/api\/setup\/login\/([^/]+)\/([0-9a-f]{16})\/paste$/,
      headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireOwner(req), loginPaste(param(m, 1), param(m, 2), b)),
    },
    { method: 'POST', re: /^\/api\/setup\/login\/([^/]+)\/terminal$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), loginTerminal(param(m, 1))) },
    {
      method: 'POST',
      re: /^\/api\/setup\/login\/([^/]+)\/([0-9a-f]{16})\/cancel$/,
      headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireOwner(req), loginCancel(param(m, 1), param(m, 2))),
    },
  ];

  function close() {
    for (const carrier of [...sessions.keys()]) dropSession(carrier);
  }

  return { routes, close };
}

module.exports = { create, CARRIERS, cleanServerUrl, cleanKey, writeKeyFile };
