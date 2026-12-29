'use strict';
// First run: the AI list (server/carrier-defs.js), signing in to one of them in a terminal tab (server/carrier-connect.js), API
// keys, the permissions step (server/permissions.js), and the step that picks the PM's model from the lists the CLIs give
// (server/carrier-models.js). Owner only. "Connected" is cached for 30 s. Anvil never reads a CLI's login itself: only the CLI's
// own status command.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { carrierOf } = require('./carrier');
const { ACCEPTED_PM_MODELS } = require('./settings');
const { fingerprintOf } = require('./secretbox');
const { CARRIERS, isCli, installCommand } = require('./carrier-defs');
const { runCommand, findOnPath, isSignedIn } = require('./carrier-login');
const connectTabs = require('./carrier-connect');
const carrierModels = require('./carrier-models');

const STATUS_TTL_MS = 30 * 1000;
const KEY_MIN = 8;
const KEY_MAX = 512;
const NO_STORE = { 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0', 'X-Content-Type-Options': 'nosniff' };
// The OpenRouter key file: the first one server/usage.js reads.
const OPENROUTER_KEY_FILE = path.join(os.homedir(), '.openrouter_key');

const CARRIER_IDS = Object.keys(CARRIERS);
const CLI_IDS = CARRIER_IDS.filter(isCli); // the ones that can run the PM

const refuse = (status, message) => Object.assign(new Error(message), { status });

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

/** The CLI on the list that a PM model runs on. muse/ models are accepted by prefix; the rest must be in the PM model list. */
function carrierOfPm(pm) {
  if (pm.startsWith('muse/') && pm.length > 5 && !/\s/.test(pm)) return 'muse';
  if (!ACCEPTED_PM_MODELS.includes(pm)) throw refuse(400, 'pmModel must be one of the PM models');
  const carrier = carrierOf(pm) === 'claude2' ? 'claude' : carrierOf(pm);
  if (!isCli(carrier)) throw refuse(400, `pmModel must be a model of ${CLI_IDS.map((id) => CARRIERS[id].name).join(', ')}`);
  return carrier;
}

/**
 * The first-run routes. ctx needs settings (get, update), and agents, tmux and config.home for the login tabs. opts:
 * requireOwner (req) => void, which throws unless the owner is calling (required); statusTtlMs, now and openrouterKeyFile
 * are for tests. Returns { routes, addedModels }. addedModels() gives the models the CLIs listed, for the snapshot.
 */
function create(ctx, opts = {}) {
  if (typeof opts.requireOwner !== 'function') throw new Error('setup needs requireOwner');
  const requireOwner = opts.requireOwner;
  const statusTtlMs = opts.statusTtlMs !== undefined ? opts.statusTtlMs : STATUS_TTL_MS;
  const now = opts.now || (() => Date.now());
  const keyFile = opts.openrouterKeyFile || OPENROUTER_KEY_FILE;
  const statusCache = new Map(); // carrier -> { at, value }
  const modelLists = carrierModels.create(ctx);
  const tabs = connectTabs.create(ctx, { check: (id) => statusOf(id, true), readModels: (id) => modelLists.refresh(id) });

  const param = (m, i) => decodeURIComponent(m[i]);
  const settingsNow = () => ctx.settings.get();
  const doneOf = (settings) => !!(settings.setup && settings.setup.done === true);

  // Whether a carrier is installed and connected. Only fixed words are returned: never the CLI's output.
  async function checkCarrier(carrier) {
    if (carrier === 'openrouter') {
      const ok = fs.existsSync(keyFile);
      return { installed: true, connected: ok, detail: ok ? 'Key saved' : 'No key yet' };
    }
    if (!findOnPath(CARRIERS[carrier].bin)) return { installed: false, connected: false, detail: 'Not installed' };
    const signed = await isSignedIn(carrier);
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
    const def = CARRIERS[id];
    const st = await statusOf(id);
    return {
      id,
      name: def.name,
      pays: def.pays,
      note: def.note,
      firstRun: def.firstRun,
      flow: def.flow,
      keyOption: !!def.key || def.flow === 'key',
      installed: st.installed,
      connected: st.connected,
      detail: st.detail,
      // The commands a click runs, shown before the click.
      installCmd: installCommand(def),
      loginCmd: isCli(id) ? def.login.join(' ') : '',
      statusCmd: isCli(id) ? def.status.join(' ') : '',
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
    if (mod && typeof mod.describe === 'function') return mod.describe(store, ctx.config);
    return { values: store.get().permissions || {}, meta: [] };
  }

  async function overview() {
    const settings = settingsNow();
    const carriers = await Promise.all(CARRIER_IDS.map(carrierInfo));
    return {
      done: doneOf(settings),
      carriers,
      permissions: permissionsOf(ctx.settings),
    };
  }

  // A carrier whose sign-in runs in a terminal tab, or a refusal.
  function cliOf(id) {
    if (!isCli(id)) throw refuse(400, `${Object.hasOwn(CARRIERS, id) ? CARRIERS[id].name : id} has no sign-in here: use its key`);
    return id;
  }

  // The models step 3 offers: one group for each CLI that is signed in.
  async function modelGroups() {
    const groups = await Promise.all(CLI_IDS.map(async (id) => {
      if (!(await statusOf(id)).connected) return null;
      return { carrier: id, name: CARRIERS[id].name, ...(await modelLists.list(id)) };
    }));
    return { groups: groups.filter((g) => g && g.models.length) };
  }

  // Saves a key. The carriers with a key command take it on that command's stdin (never as an argument, never echoed); OpenRouter
  // gets the key file. The reply is a fingerprint (the first 8 hex of its sha256), never the key.
  async function keySave(carrier, b) {
    const key = cleanKey(b.key);
    const fingerprint = fingerprintOf(Buffer.from(key));
    if (carrier === 'openrouter') {
      writeKeyFile(keyFile, key);
    } else if (Object.hasOwn(CARRIERS, carrier) && CARRIERS[carrier].key) {
      const def = CARRIERS[carrier];
      if (!findOnPath(def.bin)) throw refuse(400, `${def.name} is not installed. Install it with: ${installCommand(def)}`);
      const run = await runCommand(def.key, { input: key, timeoutMs: 30000 });
      if (run.code !== 0) throw refuse(400, `${def.name} did not take the key (exit ${run.code})`);
      await modelLists.refresh(carrier);
    } else {
      throw refuse(400, `${Object.hasOwn(CARRIERS, carrier) ? CARRIERS[carrier].name : carrier} does not take a key here`);
    }
    statusCache.delete(carrier);
    return { saved: true, fingerprint };
  }

  // Finishes the first run: needs a signed-in CLI (an OpenRouter key alone runs no PM). A PM model, when one is sent, must be a
  // PM model of a signed-in one. With none sent (Start when no listed model matches a connected agent), the PM and agent models stay as they are.
  async function done(b) {
    if (b.pmModel !== undefined && b.pmModel !== null && typeof b.pmModel !== 'string') throw refuse(400, 'pmModel must be text');
    const pm = typeof b.pmModel === 'string' ? b.pmModel.trim() : '';
    const carrier = pm === '' ? null : carrierOfPm(pm);
    const connected = await Promise.all(CLI_IDS.map((id) => statusOf(id)));
    if (!connected.some((st) => st.connected)) throw refuse(400, `sign in to one of ${CLI_IDS.map((id) => CARRIERS[id].name).join(', ')} first`);
    if (carrier && !(await statusOf(carrier, true)).connected) throw refuse(400, `${CARRIERS[carrier].name} is not connected, so it cannot run the PM`);
    ctx.settings.update(pm === '' ? { setup: { done: true } } : { setup: { done: true }, pm: { model: pm }, agents: { model: pm } });
    // The PM starts now if it is not running (its agent may only have been installed during this step).
    if (ctx.pm && typeof ctx.pm.ensure === 'function') ctx.pm.ensure();
    return { done: true };
  }

  const routes = [
    { method: 'GET', re: /^\/api\/setup$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), overview()) },
    { method: 'POST', re: /^\/api\/setup\/done$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), done(b)) },
    { method: 'POST', re: /^\/api\/setup\/key\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), keySave(param(m, 1), b)) },
    { method: 'GET', re: /^\/api\/setup\/models$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), modelGroups()) },
    // Reads one carrier's list again: { listed, note, prefer, models }.
    { method: 'POST', re: /^\/api\/setup\/models\/([^/]+)$/, headers: NO_STORE, fn: (m, b, q, tag, req) => (requireOwner(req), modelLists.refresh(cliOf(param(m, 1)))) },
    // The login tab: open it (again: true signs in anew, installOnly: true stops after the install), ask how far it is, close it.
    {
      method: 'POST',
      re: /^\/api\/setup\/connect\/([^/]+)$/,
      headers: NO_STORE,
      fn: (m, b, q, tag, req) => (requireOwner(req), tabs.start(cliOf(param(m, 1)), { again: b.again === true, installOnly: b.installOnly === true })),
    },
    {
      method: 'GET',
      re: /^\/api\/setup\/connect\/([^/]+)$/,
      headers: NO_STORE,
      fn: async (m, b, q, tag, req) => {
        requireOwner(req);
        const id = cliOf(param(m, 1));
        const status = await tabs.status(id);
        // The tab only reaches these steps after finding the executable. A fast install can beat the 30 s cache.
        if (['checking', 'login'].includes(status.stage) && statusCache.get(id)?.value.installed === false) statusCache.delete(id);
        return status;
      },
    },
    {
      method: 'POST',
      re: /^\/api\/setup\/connect\/([^/]+)\/close$/,
      headers: NO_STORE,
      fn: async (m, b, q, tag, req) => {
        requireOwner(req);
        const id = cliOf(param(m, 1));
        await tabs.stop(id);
        statusCache.delete(id); // it may have got as far as the install
        return { closed: true };
      },
    },
  ];

  return { routes, addedModels: modelLists.added };
}

module.exports = { create, cleanKey, writeKeyFile };
