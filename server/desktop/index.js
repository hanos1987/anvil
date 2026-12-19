'use strict';
// Computer use: lets the Project Manager see and drive the owner's X desktop through the Anvil MCP tools. Every action runs
// as the desktop user (see x11.js) after the checks here: the kill switch, a fresh screenshot before a click, the password rule
// and the clipboard rules. Each action leaves one short line in the log, which the PM also gets as a desktop entry.
// Off unless ANVIL_DESKTOP=on. Anything else gives a stub: every action answers 503.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('../store');
const config = require('../config');
const x11 = require('./x11');
const { LEGACY_SAID_KEY } = require('../roles');
const { ownerName } = require('../local');

// A click needs a screenshot at most this old.
const FRESH_MS = 120 * 1000;
// A password is typed only when the owner's words asking for it are this recent (the current task).
const TASK_MS = 3 * 60 * 60 * 1000;
// The log keeps this many lines, and the app gets the newest 30.
const LOG_KEEP = 100;
const LOG_SHOWN = 30;
// The newest screenshots kept on disk.
const KEEP_SHOTS = 40;
const SHOT_RE = /^shot-\d{8}-\d{6}-[0-9a-f]{4}\.png$/;
const TYPE_MAX = 2000;
const CLIP_MAX = 4096;
const PATHS_MAX = 4;
const AMOUNT_MAX = 20;
const KEY_RE = /^[A-Za-z0-9_+\-]+( [A-Za-z0-9_+\-]+){0,9}$/;
const BUTTONS = { left: 1, middle: 2, right: 3 };
const SCROLL = { up: 4, down: 5, left: 6, right: 7 };
// Browsers that desktop_open can name, and app names with a friendlier alias.
const OPEN_APPS = { chrome: 'google-chrome', 'google-chrome': 'google-chrome', firefox: 'firefox' };
const APP_ALIASES = { chrome: 'google-chrome', files: 'nautilus', terminal: 'gnome-terminal' };
const OFF_MSG = `Computer use is switched off (the switch in the Anvil header). Ask ${ownerName()} to turn it back on.`;
const NO_SHOT_MSG = 'Take a desktop_screenshot first: every click needs a fresh look at the screen.';
const COORDS_MSG = 'Take a desktop_screenshot first: coordinates come from the latest screenshot.';
const ASKED_MSG = `Typing into a password field needs ${ownerName()}'s own words from this task asking for it (owner_said).`;

/** Error with an HTTP status, the same way index.js and files.js make them. */
function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/** A time for file names: yyyymmdd-hhmmss in local time. */
function stampOf(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Text in lower case with runs of spaces collapsed, for matching the owner's words. Anything that is not text is empty. */
function squash(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

/** The start of typed text for the log: 40 characters on one line, then "…" when cut. */
function excerpt(text) {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat;
}

/** Reads the desktop settings from the environment. A bad value stops the start, like the other settings. */
function readConfig(env) {
  const user = config.desktopUser(env);
  const display = env.ANVIL_DESKTOP_DISPLAY || ':1';
  const uid = env.ANVIL_DESKTOP_UID || '1000';
  const xauthority = env.ANVIL_DESKTOP_XAUTHORITY || `/run/user/${uid}/gdm/Xauthority`;
  if (user !== null && !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error(`bad ANVIL_DESKTOP_USER: ${user}`);
  if (!/^:\d{1,3}$/.test(display)) throw new Error(`bad ANVIL_DESKTOP_DISPLAY: ${display}`);
  if (!/^\d{1,6}$/.test(uid)) throw new Error(`bad ANVIL_DESKTOP_UID: ${uid}`);
  if (!path.isAbsolute(xauthority)) throw new Error(`bad ANVIL_DESKTOP_XAUTHORITY: ${xauthority}`);
  // The desktop user's home from passwd (/home/<user> when passwd has no entry).
  const entry = user !== null ? config.passwdEntry(user) : null;
  const home = user !== null ? ((entry && entry.home) || `/home/${user}`) : null;
  return { user, home, display, uid, xauthority };
}

/** The folders the clipboard may be saved into: the desktop user's home, and root's home, each with the owner its files get. */
function defaultRoots(cfg) {
  const root = config.passwdEntry(0);
  return [{ dir: cfg.home }, { dir: (root && root.home) || '/root', uid: 0, gid: 0 }];
}

/** Stand-in when computer use is off, or has no desktop user: the status says why, and every action answers 503. */
function stub(message) {
  const refuse = () => {
    throw fail(503, message);
  };
  const status = () => ({ available: false, enabled: false, monitors: null, lastShot: null, log: [], note: message });
  const actions = ['screenshot', 'enabled', 'click', 'double_click', 'move', 'scroll', 'type', 'key', 'open', 'save_clipboard'];
  return {
    routes: [
      { method: 'GET', re: /^\/api\/desktop$/, fn: status },
      ...actions.map((name) => ({ method: 'POST', re: new RegExp(`^/api/desktop/${name}$`), fn: refuse })),
    ],
    status,
    shutdown() {},
  };
}

/**
 * Builds the desktop module. ctx supplies config (home, env), bus and pm (optional: transcript, showImage, desktopNote).
 * overrides (tests only): run(argv, opts) replaces the command runner (the X tools and the app launcher alike), now()
 * replaces the clock (ms), allowedRoots replaces the folders the clipboard may be saved into, and asRoot replaces the check that
 * the backend runs as root.
 */
function create(ctx, overrides = {}) {
  const env = (ctx.config && ctx.config.env) || process.env;
  if (env.ANVIL_DESKTOP !== 'on') return stub('computer use is off here: set ANVIL_DESKTOP=on to turn it on');
  // The X tools start through runuser and systemd-run, which only root may use. Another user gets the reason, not a crash.
  const asRoot = overrides.asRoot !== undefined ? overrides.asRoot : typeof process.getuid === 'function' && process.getuid() === 0;
  if (!asRoot) return stub('computer use needs Anvil to run as root (ANVIL_USER=root), because it starts the X tools as the desktop user');

  const cfg = readConfig(env);
  if (!cfg.user) return stub('computer use has no desktop user: set ANVIL_DESKTOP_USER to the user whose screen it drives');
  const home = ctx.config.home;
  const stateFile = path.join(home, 'desktop', 'state.json');
  const shotsDir = path.join(home, 'desktop', 'shots');
  const runner = x11.createRunner();
  const run = overrides.run || runner.run;
  const now = overrides.now || (() => Date.now());
  const allowedRoots = overrides.allowedRoots || defaultRoots(cfg);

  let enabled = readEnabled();
  let generation = 0;  // goes up each time the switch goes off; a command that started before is refused when it ends
  let monitors = null; // the last good screen layout, or null before the first read
  let shot = null;     // the latest screenshot: { path, monitor, imageWidth, imageHeight, scale, originX, originY, at }
  let fresh = false;   // true from a screenshot until a click, double-click, key, type, scroll or open runs
  const log = [];      // { at, text }, newest last
  let chain = Promise.resolve(); // actions run one at a time, so two calls never mix their clicks and typing

  /** The owner's switch from state.json. Missing means on. A file that cannot be read means off until the owner turns it on. */
  function readEnabled() {
    try {
      const saved = store.readJson(stateFile, null);
      if (saved === null || typeof saved.enabled !== 'boolean') return true;
      return saved.enabled;
    } catch (e) {
      if (typeof ctx.log === 'function') ctx.log(`desktop: state file unreadable, computer use stays off (${e.message})`);
      return false;
    }
  }

  /** Persists the switch. Going off stops every command still running. */
  function setEnabled(value) {
    store.writeJson(stateFile, { enabled: value });
    enabled = value;
    if (!value) {
      generation += 1;
      fresh = false;
      runner.killAll();
    }
  }

  /** Adds one line to the log and tells the PM. Never called with a password or a clipboard value. */
  function note(text) {
    log.push({ at: new Date(now()).toISOString(), text });
    if (log.length > LOG_KEEP) log.splice(0, log.length - LOG_KEEP);
    try {
      if (ctx.pm && typeof ctx.pm.desktopNote === 'function') ctx.pm.desktopNote(text);
    } catch (e) {
      // the log line is kept even when the PM is not there
    }
  }

  /** The reply for a finished action: the log line as "did". */
  function done(text, extra = {}) {
    note(text);
    return { ok: true, did: text, ...extra };
  }

  /** Refuses (423) while the switch is off. The refusal is logged. */
  function requireOn() {
    if (enabled) return;
    note('Refused: computer use is off.');
    throw fail(423, OFF_MSG);
  }

  /** After a command: when the switch went off while it ran, its result is dropped and the call is refused. */
  function checkStill(gen) {
    if (enabled && gen === generation) return;
    note('Refused: computer use is off.');
    throw fail(423, OFF_MSG);
  }

  /** Runs one X tool as the desktop user. A failure is a 500 that names the tool only, never its arguments (they can hold typed text). */
  async function tool(cmd, args) {
    const gen = generation;
    const out = await run(x11.asBen(cfg, cmd, args), {});
    checkStill(gen);
    if (out.code !== 0) throw fail(500, `${cmd} failed (exit ${out.code}).`);
    return out;
  }

  /**
   * Starts an app for the owner through systemd-run, in his user manager (see x11.launchArgv). It waits for systemd-run to
   * exit, so a launch that fails is a 500 with its stderr, and a "Failed" line in the log. what names the app or page.
   */
  async function launch(cmd, args, what) {
    const gen = generation;
    const out = await run(x11.launchArgv(cfg, cmd, args), {});
    checkStill(gen);
    if (out.code !== 0) {
      note(`Failed: ${what} did not open.`);
      throw fail(500, `Could not open ${what}: ${out.stderr.trim() || `systemd-run failed (exit ${out.code}).`}`);
    }
    return out;
  }

  /** Reads the screen layout and keeps it. Returns the last good layout, or null before the first good read. */
  async function refreshMonitors() {
    const list = await x11.listMonitors(run, cfg);
    if (list.length > 0) monitors = list;
    return monitors;
  }

  /** The layout for an action that needs it. A 503 when no layout has ever been read. */
  async function currentMonitors() {
    const list = await refreshMonitors();
    if (!list) throw fail(503, 'The screen layout could not be read.');
    return list;
  }

  /** The screenshot as the app and the PM see it: no scale or origin. */
  function publicShot() {
    if (!shot) return null;
    return {
      path: shot.path,
      monitor: shot.monitor,
      imageWidth: shot.imageWidth,
      imageHeight: shot.imageHeight,
      at: new Date(shot.at).toISOString(),
    };
  }

  /** The state for GET /api/desktop and for the switch's reply. */
  async function status() {
    if (enabled && monitors === null) await refreshMonitors();
    return {
      available: true,
      enabled,
      monitors: monitors ? monitors.map((m) => ({ ...m })) : null,
      lastShot: publicShot(),
      log: log.slice(-LOG_SHOWN).map((l) => ({ at: l.at, text: l.text })),
    };
  }

  /** Writes one screenshot under shots/ (folder 0700, file 0600), then drops the oldest past the limit. Returns its path. */
  function saveShot(png) {
    fs.mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
    let file;
    do {
      file = path.join(shotsDir, `shot-${stampOf(now())}-${crypto.randomBytes(2).toString('hex')}.png`);
    } while (fs.existsSync(file));
    fs.writeFileSync(file, png, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(file, 0o600);
    pruneShots(path.basename(file));
    return file;
  }

  /**
   * Deletes the oldest screenshots past KEEP_SHOTS. Age is the time in the file name, then the file's own time (for
   * shots taken within the same second). The one just saved (keep) is never deleted.
   */
  function pruneShots(keep) {
    const files = fs.readdirSync(shotsDir)
      .filter((n) => SHOT_RE.test(n))
      .map((n) => ({ n, stamp: n.slice(5, 20), t: fs.statSync(path.join(shotsDir, n)).mtimeMs }))
      .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0) || a.t - b.t || (a.n < b.n ? -1 : 1));
    let left = files.length;
    for (const f of files) {
      if (left <= KEEP_SHOTS) break;
      if (f.n === keep) continue;
      fs.rmSync(path.join(shotsDir, f.n), { force: true });
      left -= 1;
    }
  }

  /** The screen rectangle for a monitor name, or the whole layout for "all". 400 for a name that is not there. */
  function rectFor(list, name) {
    if (name === 'all') return x11.boundingBox(list);
    const m = list.find((s) => s.name === name);
    if (!m) throw fail(400, `No screen named ${name}. The screens are ${list.map((s) => s.name).join(', ')}, or "all".`);
    return { name: m.name, x: m.x, y: m.y, width: m.width, height: m.height };
  }

  /** 400 unless x and y are whole numbers, 0 or more. */
  function checkShape(x, y) {
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) {
      throw fail(400, 'x and y must be whole numbers, 0 or more');
    }
  }

  /** Screen point for a point in the latest screenshot. 409 without a screenshot, 400 for out-of-picture numbers. */
  function pointFor(x, y) {
    checkShape(x, y);
    if (!shot) throw fail(409, COORDS_MSG);
    if (x >= shot.imageWidth || y >= shot.imageHeight) {
      throw fail(400, `x must be 0 to ${shot.imageWidth - 1} and y 0 to ${shot.imageHeight - 1} in the latest screenshot`);
    }
    return {
      x: shot.originX + Math.round(x / shot.scale),
      y: shot.originY + Math.round(y / shot.scale),
    };
  }

  /** A click needs a screenshot taken since the last click-free action (see fresh), at most 2 minutes old. */
  function needFresh() {
    if (fresh && shot && now() - shot.at <= FRESH_MS) return;
    note('Refused click: no fresh screenshot.');
    throw fail(409, NO_SHOT_MSG);
  }

  /** A password is typed only with the owner's words from this task asking for it. 403 otherwise. The words are never logged. */
  function requireOwnerAsked(said) {
    const quote = squash(said);
    const entries = ctx.pm && typeof ctx.pm.transcript === 'function' ? ctx.pm.transcript(60) : [];
    const since = now() - TASK_MS;
    const ok = quote.length >= 6 && entries.some((e) => (
      e && e.role === 'owner' && Date.parse(e.ts) >= since && squash(e.text).includes(quote)
    ));
    if (ok) return;
    note(`Refused typing a password: ${ownerName()} has not asked for it in this task.`);
    throw fail(403, ASKED_MSG);
  }

  /** Checks one save path and finds its owner: 400 when the path is not allowed. Nothing is written here. */
  function targetFor(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || path.normalize(p) !== p || p.split('/').includes('..')) {
      throw fail(400, 'Each path must be an absolute path with no ".." in it.');
    }
    const root = allowedRoots.find((r) => p.length > r.dir.length + 1 && p.startsWith(`${r.dir}/`));
    if (!root) {
      throw fail(400, `Only files under ${allowedRoots.map((r) => r.dir).join(' or ')} can be saved.`);
    }
    const owner = root.uid !== undefined ? { uid: root.uid, gid: root.gid } : ownerOf(root.dir);
    const rootReal = realOrNull(root.dir);
    const dirReal = realOrNull(path.dirname(p));
    if (!rootReal || !dirReal) throw fail(400, `The folder for ${p} does not exist, so nothing was saved.`);
    if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}/`)) {
      throw fail(400, 'That path leads out of the allowed folder through a link, so nothing was saved.');
    }
    let stat = null;
    try {
      stat = fs.lstatSync(p);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (stat && !stat.isFile()) throw fail(400, `${p} is not a plain file (a folder or a link), so nothing was saved.`);
    return { path: p, owner, stat };
  }

  /** The real path of a folder, or null when it is not there. */
  function realOrNull(p) {
    try {
      return fs.realpathSync(p);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    }
  }

  /** The uid and gid of a folder, for a root that has no fixed owner. */
  function ownerOf(dir) {
    try {
      const st = fs.statSync(dir);
      return { uid: st.uid, gid: st.gid };
    } catch (e) {
      throw fail(500, `${dir} does not exist, so nothing was saved.`);
    }
  }

  /** Copies an existing file to <path>.bak-<stamp> (0600, same owner). A name already taken gets -2, -3 and so on. */
  function backupOf(t, stamp) {
    let bak = `${t.path}.bak-${stamp}`;
    for (let n = 2; fs.existsSync(bak); n += 1) bak = `${t.path}.bak-${stamp}-${n}`;
    fs.copyFileSync(t.path, bak, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(bak, 0o600);
    fs.chownSync(bak, t.stat.uid, t.stat.gid);
    return bak;
  }

  /** Writes text to a path through a temp file (0600, owned by the target's owner), so a crash never leaves half a file. */
  function writeFileFor(t, text) {
    const tmp = `${t.path}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      fs.chmodSync(tmp, 0o600);
      fs.chownSync(tmp, t.owner.uid, t.owner.gid);
      fs.renameSync(tmp, t.path);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Runs an action after the ones before it. The switch does not wait in this queue. */
  function serial(fn) {
    const next = chain.then(() => fn());
    chain = next.then(() => {}, () => {});
    return next;
  }

  // The actions. Each one checks the switch, then its input, then the rules for it, then runs the X tool.

  /** Screenshot of one screen (or "all"): saved, its size and mapping kept for the next click. */
  async function screenshot(b) {
    requireOn();
    if (b.show !== undefined && typeof b.show !== 'boolean') throw fail(400, 'show must be true or false');
    if (b.caption !== undefined && b.caption !== null && typeof b.caption !== 'string') throw fail(400, 'caption must be text');
    const given = b.monitor === undefined || b.monitor === null ? null : b.monitor;
    if (given !== null && (typeof given !== 'string' || given.length > 40)) throw fail(400, 'monitor must be a screen name or "all"');
    const list = await currentMonitors();
    const primary = list.find((m) => m.primary) || list[0];
    const name = given === null ? primary.name : given;
    const rect = rectFor(list, name);
    const label = name === 'all' ? 'all screens' : name;
    const gen = generation;
    const png = await x11.grab(run, cfg, rect);
    checkStill(gen);
    if (!png) throw fail(500, 'The screenshot failed.');
    const size = x11.pngSize(png);
    const file = saveShot(png);
    shot = {
      path: file,
      monitor: name,
      imageWidth: size.width,
      imageHeight: size.height,
      scale: x11.shotScale(rect),
      originX: rect.x,
      originY: rect.y,
      at: now(),
    };
    fresh = true;
    const text = `Screenshot of ${label} (${size.width}x${size.height}).`;
    let shown = false;
    if (b.show === true) {
      const caption = typeof b.caption === 'string' ? b.caption.trim().slice(0, 200) : '';
      try {
        await ctx.pm.showImage(file, caption || `Screenshot of ${label}`);
        shown = true;
      } catch (e) {
        // the file is still saved; the PM just cannot show it
      }
    }
    return done(text, {
      path: file,
      monitor: name,
      imageWidth: size.width,
      imageHeight: size.height,
      scale: shot.scale,
      screen: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      shown,
    });
  }

  /** Click at a point in the latest screenshot. Needs a fresh screenshot. */
  async function click(b) {
    requireOn();
    const button = b.button === undefined ? 'left' : b.button;
    if (typeof button !== 'string' || !Object.hasOwn(BUTTONS, button)) throw fail(400, 'button must be left, right or middle');
    checkShape(b.x, b.y);
    needFresh();
    const p = pointFor(b.x, b.y);
    fresh = false;
    await tool('xdotool', ['mousemove', '--sync', String(p.x), String(p.y), 'click', String(BUTTONS[button])]);
    return done(`Clicked ${button} at ${b.x},${b.y} (screen ${p.x},${p.y}).`);
  }

  /** Double-click at a point in the latest screenshot. Needs a fresh screenshot. */
  async function doubleClick(b) {
    requireOn();
    checkShape(b.x, b.y);
    needFresh();
    const p = pointFor(b.x, b.y);
    fresh = false;
    await tool('xdotool', ['mousemove', '--sync', String(p.x), String(p.y), 'click', '--repeat', '2', '--delay', '80', '1']);
    return done(`Double-clicked at ${b.x},${b.y} (screen ${p.x},${p.y}).`);
  }

  /** Moves the pointer to a point in the latest screenshot. A screenshot is needed for the point, not a fresh one. */
  async function move(b) {
    requireOn();
    const p = pointFor(b.x, b.y);
    await tool('xdotool', ['mousemove', '--sync', String(p.x), String(p.y)]);
    return done(`Moved the pointer to ${b.x},${b.y} (screen ${p.x},${p.y}).`);
  }

  /** Scrolls in one direction, a number of notches. With x and y, the pointer moves there first. */
  async function scroll(b) {
    requireOn();
    if (typeof b.direction !== 'string' || !Object.hasOwn(SCROLL, b.direction)) {
      throw fail(400, 'direction must be up, down, left or right');
    }
    const amount = b.amount === undefined || b.amount === null ? 3 : b.amount;
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > AMOUNT_MAX) throw fail(400, `amount must be 1 to ${AMOUNT_MAX}`);
    const hasX = b.x !== undefined && b.x !== null;
    const hasY = b.y !== undefined && b.y !== null;
    if (hasX !== hasY) throw fail(400, 'give both x and y to scroll at a point, or neither');
    const args = [];
    if (hasX) {
      const p = pointFor(b.x, b.y);
      args.push('mousemove', '--sync', String(p.x), String(p.y));
    }
    args.push('click', '--repeat', String(amount), String(SCROLL[b.direction]));
    fresh = false;
    await tool('xdotool', args);
    return done(`Scrolled ${b.direction} ${amount}.`);
  }

  /** Types text. A password is typed only with the owner's words asking for it, and its text is never logged. */
  async function type(b) {
    requireOn();
    const text = b.text;
    if (typeof text !== 'string' || text.length < 1 || text.length > TYPE_MAX) {
      throw fail(400, `text must be 1 to ${TYPE_MAX} characters`);
    }
    if (b.password !== undefined && typeof b.password !== 'boolean') throw fail(400, 'password must be true or false');
    const password = b.password === true;
    if (password) requireOwnerAsked(b.owner_said !== undefined ? b.owner_said : b[LEGACY_SAID_KEY]);
    fresh = false;
    await tool('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', text]);
    if (password) return done(`Typed a password (${text.length} characters).`);
    return done(`Typed "${excerpt(text)}" (${text.length} characters).`);
  }

  /** Presses keys: one combo such as ctrl+l, or several separated by spaces. */
  async function key(b) {
    requireOn();
    const combo = b.combo;
    const keys = typeof combo === 'string' && KEY_RE.test(combo) ? combo.split(' ') : null;
    if (!keys || keys.some((k) => k.startsWith('-'))) {
      throw fail(400, 'combo must be keys joined with + such as ctrl+l, or several keys separated by spaces');
    }
    fresh = false;
    await tool('xdotool', ['key', '--clearmodifiers', ...keys]);
    return done(`Pressed ${combo}.`);
  }

  /** Opens a web address (in a browser, or the default app) or starts an app by name, in the owner's systemd user manager. */
  async function open(b) {
    requireOn();
    const target = typeof b.target === 'string' ? b.target.trim() : '';
    if (!target || target.length > 500) throw fail(400, 'target must be a web address or an app name');
    if (b.app !== undefined && b.app !== null && typeof b.app !== 'string') throw fail(400, 'app must be a name');
    const app = typeof b.app === 'string' ? b.app : '';
    if (/^https?:\/\//i.test(target)) {
      try {
        new URL(target);
      } catch (e) {
        throw fail(400, 'target is not a valid web address');
      }
      if (app && !Object.hasOwn(OPEN_APPS, app)) throw fail(400, 'app must be chrome, google-chrome or firefox');
      const bin = app ? OPEN_APPS[app] : '';
      const argv = bin ? [bin, target] : ['xdg-open', target];
      fresh = false;
      await launch(argv[0], argv.slice(1), target);
      return done(bin ? `Opened ${target} in ${bin}.` : `Opened ${target} in the default app.`);
    }
    if (app) throw fail(400, 'app only goes with a web address');
    if (!/^[A-Za-z0-9._-]+$/.test(target)) {
      throw fail(400, 'target must be a web address (http or https) or an app name');
    }
    const name = Object.hasOwn(APP_ALIASES, target) ? APP_ALIASES[target] : target;
    fresh = false;
    await launch('gtk-launch', [name], name);
    return done(`Opened ${name}.`);
  }

  /** Saves the clipboard (one line, at most 4096 characters) into 1 to 4 files, then clears the clipboard. */
  async function saveClipboard(b) {
    requireOn();
    const paths = b.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > PATHS_MAX || !paths.every((p) => typeof p === 'string')) {
      throw fail(400, `paths must be 1 to ${PATHS_MAX} file paths`);
    }
    if (new Set(paths).size !== paths.length) throw fail(400, 'each path can be given once');
    const targets = paths.map(targetFor);
    const gen = generation;
    const got = await run(x11.asBen(cfg, 'xclip', ['-selection', 'clipboard', '-o']), {});
    checkStill(gen);
    if (got.code !== 0) throw fail(400, 'The clipboard is empty or could not be read.');
    const value = got.stdout.toString('utf8').trim();
    if (value === '') throw fail(400, 'The clipboard is empty.');
    if (value.length > CLIP_MAX) throw fail(400, `The clipboard holds ${value.length} characters; the limit is ${CLIP_MAX}.`);
    if (/[\r\n]/.test(value)) throw fail(400, 'The clipboard has more than one line, so it was not saved.');
    const stamp = stampOf(now());
    const backups = [];
    for (const t of targets) {
      if (t.stat) backups.push(backupOf(t, stamp));
    }
    for (const t of targets) writeFileFor(t, `${value}\n`);
    const cleared = await run(x11.asBen(cfg, 'xclip', ['-selection', 'clipboard', '-i']), { input: '' });
    if (cleared.code !== 0) note('Could not clear the clipboard after saving it.');
    const savedTo = targets.map((t) => t.path);
    return done(`Saved the clipboard (${value.length} characters) to ${savedTo.join(', ')}.`, {
      saved: savedTo,
      chars: value.length,
      backups,
    });
  }

  /** Turns the switch on or off. Going off stops everything in flight; the change is kept across restarts. */
  async function setSwitch(b) {
    if (typeof b.enabled !== 'boolean') throw fail(400, 'enabled must be true or false');
    if (b.enabled === enabled) return status();
    setEnabled(b.enabled);
    if (enabled) {
      note(`Computer use switched on by ${ownerName()}.`);
    } else {
      note(`Computer use switched off by ${ownerName()}.`);
      if (ctx.bus) ctx.bus.emit('toast', { level: 'warn', text: 'Computer use is off.' });
    }
    return status();
  }

  const act = (fn) => (m, b) => serial(() => fn(b));
  const routes = [
    { method: 'GET', re: /^\/api\/desktop$/, fn: () => status() },
    { method: 'POST', re: /^\/api\/desktop\/enabled$/, fn: (m, b) => setSwitch(b) },
    { method: 'POST', re: /^\/api\/desktop\/screenshot$/, fn: act(screenshot) },
    { method: 'POST', re: /^\/api\/desktop\/click$/, fn: act(click) },
    { method: 'POST', re: /^\/api\/desktop\/double_click$/, fn: act(doubleClick) },
    { method: 'POST', re: /^\/api\/desktop\/move$/, fn: act(move) },
    { method: 'POST', re: /^\/api\/desktop\/scroll$/, fn: act(scroll) },
    { method: 'POST', re: /^\/api\/desktop\/type$/, fn: act(type) },
    { method: 'POST', re: /^\/api\/desktop\/key$/, fn: act(key) },
    { method: 'POST', re: /^\/api\/desktop\/open$/, fn: act(open) },
    { method: 'POST', re: /^\/api\/desktop\/save_clipboard$/, fn: act(saveClipboard) },
  ];

  /** Stops every command still running. Called when the backend closes. */
  function shutdown() {
    runner.killAll();
  }

  return { routes, status, shutdown };
}

module.exports = { create };
