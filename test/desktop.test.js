'use strict';

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
// Tests for server/desktop: computer use for the Project Manager. Runs the real module with a fake command runner (no
// X display, no xdotool, no clipboard), a temp data folder and a fake ctx. Nothing here touches DISPLAY :1 or the owner's files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const desktop = require('../server/desktop/index.js');
const x11 = require('../server/desktop/x11.js');

const T0 = Date.parse('2026-10-28T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const RUNUSER = '/usr/sbin/runuser';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
// The desktop user's commands: runuser, then env -i (a clean environment), then only these variables. The user is a test name.
const DESK = 'deskuser';
const AS_OWNER = [
  RUNUSER, '-u', DESK, '--', 'env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', `HOME=/home/${DESK}`, `USER=${DESK}`,
  `LOGNAME=${DESK}`, 'LANG=C.UTF-8', 'DISPLAY=:1', 'XAUTHORITY=/run/user/1000/gdm/Xauthority',
  'XDG_RUNTIME_DIR=/run/user/1000', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
];
// Apps the owner opens: systemd-run in his user manager, with the session variables set on the unit. Then the command.
const LAUNCH = [
  SYSTEMD_RUN, `--machine=${DESK}@.host`, '--user', '--collect', '--quiet', '--setenv=DISPLAY=:1',
  '--setenv=XAUTHORITY=/run/user/1000/gdm/Xauthority', '--setenv=XDG_RUNTIME_DIR=/run/user/1000',
  '--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus', '--',
];
// The three screens of the owner's desktop, in the format of `xrandr --listmonitors`.
const XRANDR = [
  'Monitors: 3',
  ' 0: +*HDMI-0 1920/160x1080/90+2560+0  HDMI-0',
  ' 1: +DP-2 2560/597x1440/336+0+0  DP-2',
  ' 2: +HDMI-1 1920/609x1080/349+4480+0  HDMI-1',
].join('\n');
const P = {
  shot: '/api/desktop/screenshot',
  click: '/api/desktop/click',
  double: '/api/desktop/double_click',
  move: '/api/desktop/move',
  scroll: '/api/desktop/scroll',
  type: '/api/desktop/type',
  key: '/api/desktop/key',
  open: '/api/desktop/open',
  clip: '/api/desktop/save_clipboard',
  enabled: '/api/desktop/enabled',
};
const ACTIONS = ['shot', 'click', 'double', 'move', 'scroll', 'type', 'key', 'open', 'clip'];
const ACTION_BODY = {
  shot: {}, click: { x: 1, y: 1 }, double: { x: 1, y: 1 }, move: { x: 1, y: 1 }, scroll: { direction: 'down' },
  type: { text: 'a' }, key: { combo: 'Return' }, open: { target: 'files' }, clip: { paths: ['/home/user/x.txt'] },
};

/** A PNG header of the given size: the signature and the IHDR chunk. Enough for the size check. */
function pngOf(width, height) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dims = Buffer.alloc(8);
  dims.writeUInt32BE(width, 0);
  dims.writeUInt32BE(height, 4);
  return Buffer.concat([head, dims, Buffer.from([8, 2, 0, 0, 0, 0, 0, 0, 0])]);
}

/** The command an argv runs: the first word after `env` (and its -i and NAME=value words), or after `--` for systemd-run. */
function commandOf(argv) {
  if (argv[0] === SYSTEMD_RUN) return argv[argv.indexOf('--') + 1];
  let i = argv.indexOf('env') + 1;
  while (argv[i] && (argv[i] === '-i' || argv[i].includes('='))) i += 1;
  return argv[i];
}

/**
 * A fake command runner. It records every argv, answers xrandr with the three screens, answers import with a PNG
 * scaled the way ImageMagick would, and keeps a fake clipboard for xclip. Other commands succeed with no output.
 */
function fakeRunner(clipboard = '') {
  const calls = [];
  const state = { clipboard, launchError: '' };
  const run = async (argv, opts = {}) => {
    calls.push({ argv, input: opts.input });
    const cmd = commandOf(argv);
    const ok = (stdout = '') => ({ stdout: Buffer.from(stdout), stderr: '', code: 0 });
    if (argv[0] === SYSTEMD_RUN && state.launchError) {
      return { stdout: Buffer.alloc(0), stderr: state.launchError, code: 1 };
    }
    if (cmd === 'xrandr') return ok(XRANDR);
    if (cmd === 'import') {
      const [w, h] = /^(\d+)x(\d+)/.exec(argv[argv.indexOf('-crop') + 1]).slice(1).map(Number);
      const scale = Math.min(1, 1568 / Math.max(w, h));
      return { stdout: pngOf(Math.round(w * scale), Math.round(h * scale)), stderr: '', code: 0 };
    }
    if (cmd === 'xclip') {
      if (argv.includes('-o')) return ok(state.clipboard);
      state.clipboard = '';
      return ok();
    }
    return ok();
  };
  return { run, calls, state };
}

/**
 * A module with a fake ctx: temp home, fake runner, a bus that records toasts, and a PM stub whose transcript the test
 * sets. overrides.env sets the environment, overrides.allowedRoots the clipboard folders, overrides.clipboard the clipboard.
 */
function setup(overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-desktop-'));
  const bus = new EventEmitter();
  const toasts = [];
  bus.on('toast', (t) => toasts.push(t));
  const s = {
    home,
    bus,
    toasts,
    notes: [],
    shown: [],
    transcript: [],
    clk: { t: T0 },
    runner: fakeRunner(overrides.clipboard || ''),
    pm: null,
    mod: null,
    shotsDir: path.join(home, 'desktop', 'shots'),
    stateFile: path.join(home, 'desktop', 'state.json'),
    cleanup() {
      s.mod.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
  s.pm = {
    transcript: (n) => s.transcript.slice(-n),
    showImage: async (file, caption) => {
      s.shown.push({ file, caption });
    },
    desktopNote: (text) => s.notes.push(text),
  };
  // Computer use is on for the tests, as the desktop user DESK (not a real account).
  s.ctx = { config: { home, env: { ANVIL_DESKTOP: 'on', ANVIL_DESKTOP_USER: DESK, ...(overrides.env || {}) } }, bus, pm: s.pm, log: () => {} };
  s.open = (opts = {}) => desktop.create(s.ctx, {
    run: opts.run || s.runner.run,
    now: () => s.clk.t,
    allowedRoots: overrides.allowedRoots,
  });
  s.mod = s.open();
  return s;
}

/** Calls one route by method and path, the way index.js does. Resolves with the reply; rejects with the HTTP error. */
async function call(s, method, p, body = {}) {
  const route = s.mod.routes.find((r) => r.method === method && r.re.test(p));
  assert.ok(route, `no route ${method} ${p}`);
  return route.fn(route.re.exec(p), body, new URLSearchParams());
}
const post = (s, p, body) => call(s, 'POST', p, body);
const shot = (s, body = {}) => post(s, P.shot, body);

/** Asserts that a call is refused with this HTTP status and, when given, a message that matches. */
async function refused(promise, status, re) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
}

/** The argv of the last X tool run whose command is cmd. */
function lastRun(s, cmd) {
  const hits = s.runner.calls.filter((c) => commandOf(c.argv) === cmd);
  assert.ok(hits.length > 0, `no ${cmd} run`);
  return hits[hits.length - 1].argv;
}

/** The end of the argv of the last xdotool run (after its arguments to runuser). */
function lastXdotool(s) {
  const argv = lastRun(s, 'xdotool');
  return argv.slice(argv.indexOf('xdotool') + 1);
}

/** The argv of every app launch (systemd-run), in the order they ran. */
function launched(s) {
  return s.runner.calls.map((c) => c.argv).filter((argv) => argv[0] === SYSTEMD_RUN);
}

/** Every line the log and the PM heard, as one string. Used to check that a secret never shows up. */
function everything(s) {
  return JSON.stringify({ notes: s.notes, toasts: s.toasts, shown: s.shown });
}

test('the X tools run as the desktop user through runuser, on his display, with his session variables', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await shot(s);
  assert.deepEqual(s.runner.calls[0].argv, [...AS_OWNER, 'xrandr', '--listmonitors']);
  const importArgv = lastRun(s, 'import');
  assert.deepEqual(importArgv.slice(0, AS_OWNER.length), AS_OWNER);
  assert.deepEqual(importArgv.slice(AS_OWNER.length), [
    'import', '-window', 'root', '-crop', '1920x1080+2560+0', '+repage', '-resize', '1568x1568>', 'png:-',
  ]);
  await post(s, P.type, { text: 'hi' });
  assert.deepEqual(lastRun(s, 'xdotool').slice(AS_OWNER.length), ['xdotool', 'type', '--clearmodifiers', '--delay', '12', '--', 'hi']);
});

test('a desktop user with another uid gets the session folders of that uid; ANVIL_DESKTOP_UID still wins', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const { uid, username: name } = os.userInfo();
  for (const [env, want] of [[{ ANVIL_DESKTOP_USER: name }, uid], [{ ANVIL_DESKTOP_USER: name, ANVIL_DESKTOP_UID: '4321' }, 4321]]) {
    const s = setup({ env });
    t.after(() => s.cleanup());
    await shot(s);
    assert.ok(s.runner.calls.some((c) => c.argv.includes(`XDG_RUNTIME_DIR=/run/user/${want}`)), `uid ${want}`);
  }
});

test('a user name with a dot or capitals is taken; one with other characters stops the start', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, (t) => {
  const s = setup({ env: { ANVIL_DESKTOP_USER: 'Sam.Lee' } });
  t.after(() => s.cleanup());
  for (const bad of ['-u', 'sam lee', 'sam/lee', 'sam;id']) {
    s.ctx.config.env.ANVIL_DESKTOP_USER = bad;
    assert.throws(() => s.open(), /bad ANVIL_DESKTOP_USER/, bad);
  }
});

test('monitors: the screens from xrandr, and the status shows them with the switch on', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  assert.deepEqual(x11.parseMonitors(XRANDR).map((m) => [m.name, m.primary]), [['HDMI-0', true], ['DP-2', false], ['HDMI-1', false]]);
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(st.available, true);
  assert.equal(st.enabled, true);
  assert.equal(st.lastShot, null);
  assert.deepEqual(st.log, []);
  assert.deepEqual(st.monitors[0], { name: 'HDMI-0', width: 1920, height: 1080, x: 2560, y: 0, primary: true });
  assert.equal(st.monitors.length, 3);
});

test('screenshot: saved under shots/ (folder 0700, file 0600); the reply has the size and the screen', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const r = await shot(s);
  assert.equal(r.monitor, 'HDMI-0');
  assert.equal(r.imageWidth, 1568);
  assert.equal(r.imageHeight, 882);
  assert.equal(r.scale, 1568 / 1920);
  assert.deepEqual(r.screen, { x: 2560, y: 0, width: 1920, height: 1080 });
  assert.equal(r.shown, false);
  assert.equal(r.did, 'Screenshot of HDMI-0 (1568x882).');
  assert.equal(path.dirname(r.path), s.shotsDir);
  assert.match(path.basename(r.path), /^shot-\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
  assert.equal(fs.statSync(r.path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.shotsDir).mode & 0o777, 0o700);
  assert.equal(x11.pngSize(fs.readFileSync(r.path)).width, 1568);
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(st.lastShot.monitor, 'HDMI-0');
  assert.equal(st.log[st.log.length - 1].text, 'Screenshot of HDMI-0 (1568x882).');
  assert.equal(s.notes[s.notes.length - 1], 'Screenshot of HDMI-0 (1568x882).');
});

test('screenshot "all" covers the whole layout: origin 0,0, 6400x1440', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const r = await shot(s, { monitor: 'all' });
  assert.deepEqual(r.screen, { x: 0, y: 0, width: 6400, height: 1440 });
  assert.equal(r.imageWidth, 1568);
  assert.equal(r.imageHeight, 353);
  assert.equal(lastRun(s, 'import').includes('6400x1440+0+0'), true);
});

test('screenshot: a named screen works; an unknown name or bad fields are 400', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const r = await shot(s, { monitor: 'DP-2' });
  assert.equal(r.monitor, 'DP-2');
  assert.deepEqual(r.screen, { x: 0, y: 0, width: 2560, height: 1440 });
  await refused(shot(s, { monitor: 'VGA-9' }), 400, /No screen named VGA-9/);
  await refused(shot(s, { monitor: 7 }), 400);
  await refused(shot(s, { show: 'yes' }), 400);
  await refused(shot(s, { caption: 5 }), 400);
});

test('screenshot: keeps the newest 40 on disk and deletes the rest', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  let last = null;
  let first = null;
  for (let i = 0; i < 45; i += 1) {
    s.clk.t += 1000;
    last = await shot(s);
    if (i === 0) first = last.path;
  }
  const files = fs.readdirSync(s.shotsDir).sort();
  assert.equal(files.length, 40);
  assert.equal(fs.existsSync(first), false, 'the oldest is gone');
  assert.equal(fs.existsSync(last.path), true, 'the newest is kept');
});

test('screenshot with show: the picture goes to the PM with the caption (or the default one)', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const a = await shot(s, { show: true, caption: '  Here is the form  ' });
  assert.equal(a.shown, true);
  assert.deepEqual(s.shown[0], { file: a.path, caption: 'Here is the form' });
  await shot(s, { show: true });
  assert.equal(s.shown[1].caption, 'Screenshot of HDMI-0');
});

test('clicks: need a fresh screenshot; the point maps from the picture to the screen', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await refused(post(s, P.click, { x: 784, y: 441 }), 409, /Take a desktop_screenshot first/);
  await shot(s);
  const r = await post(s, P.click, { x: 784, y: 441 });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '3520', '540', 'click', '1']);
  assert.equal(r.did, 'Clicked left at 784,441 (screen 3520,540).');
  await shot(s);
  await post(s, P.click, { x: 512, y: 300, button: 'right' });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '3187', '367', 'click', '3']);
  await shot(s);
  await post(s, P.click, { x: 0, y: 0, button: 'middle' });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '2560', '0', 'click', '2']);
  await refused(post(s, P.click, { x: 1, y: 1 }), 409, /Take a desktop_screenshot first/);
  await refused(post(s, P.click, { x: 1, y: 1, button: 'wheel' }), 400);
});

test('a click after more than 120 s is refused as stale; at exactly 120 s it is still fine', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await shot(s);
  s.clk.t += 120001;
  await refused(post(s, P.click, { x: 1, y: 1 }), 409);
  await shot(s);
  s.clk.t += 120000;
  await post(s, P.click, { x: 1, y: 1 });
  assert.equal(s.notes.filter((n) => n === 'Refused click: no fresh screenshot.').length, 1);
});

test('after a click, double-click, key, type, scroll or open, the next click needs a new screenshot', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const steps = [
    ['click', () => post(s, P.click, { x: 1, y: 1 })],
    ['double-click', () => post(s, P.double, { x: 1, y: 1 })],
    ['key', () => post(s, P.key, { combo: 'Return' })],
    ['type', () => post(s, P.type, { text: 'x' })],
    ['scroll', () => post(s, P.scroll, { direction: 'up' })],
    ['open', () => post(s, P.open, { target: 'files' })],
  ];
  for (const [name, step] of steps) {
    await shot(s);
    await step();
    await refused(post(s, P.click, { x: 1, y: 1 }), 409, /Take a desktop_screenshot first/, name);
  }
});

test('move needs a screenshot for its point, but not a fresh one', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await refused(post(s, P.move, { x: 1, y: 1 }), 409, /coordinates come from/);
  await shot(s);
  await post(s, P.click, { x: 1, y: 1 });
  const r = await post(s, P.move, { x: 784, y: 441 });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '3520', '540']);
  assert.equal(r.did, 'Moved the pointer to 784,441 (screen 3520,540).');
  s.clk.t += 10 * HOUR;
  await post(s, P.move, { x: 0, y: 0 });
});

test('points outside the picture, and numbers that are not whole or not 0 or more, are 400', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await shot(s);
  await refused(post(s, P.click, { x: 1568, y: 0 }), 400, /x must be 0 to 1567/);
  await refused(post(s, P.click, { x: 0, y: 882 }), 400, /y 0 to 881/);
  await refused(post(s, P.click, { x: -1, y: 0 }), 400);
  await refused(post(s, P.click, { x: 1.5, y: 0 }), 400);
  await refused(post(s, P.click, { x: '5', y: 0 }), 400);
  await refused(post(s, P.move, { x: 2000, y: 0 }), 400);
});

test('double-click and scroll: their arguments; scroll amounts, directions and pairs are checked', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await shot(s);
  await post(s, P.double, { x: 10, y: 10 });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '2572', '12', 'click', '--repeat', '2', '--delay', '80', '1']);
  await post(s, P.scroll, { direction: 'down' });
  assert.deepEqual(lastXdotool(s), ['click', '--repeat', '3', '5']);
  await post(s, P.scroll, { direction: 'left', amount: 20 });
  assert.deepEqual(lastXdotool(s), ['click', '--repeat', '20', '6']);
  await post(s, P.scroll, { direction: 'up', amount: 2, x: 100, y: 100 });
  assert.deepEqual(lastXdotool(s), ['mousemove', '--sync', '2682', '122', 'click', '--repeat', '2', '4']);
  await refused(post(s, P.scroll, { direction: 'down', amount: 21 }), 400);
  await refused(post(s, P.scroll, { direction: 'down', amount: 0 }), 400);
  await refused(post(s, P.scroll, { direction: 'diagonal' }), 400);
  await refused(post(s, P.scroll, { direction: 'down', x: 5 }), 400);
});

test('key: one combo or several separated by spaces; anything else is 400', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await post(s, P.key, { combo: 'ctrl+shift+t' });
  assert.deepEqual(lastXdotool(s), ['key', '--clearmodifiers', 'ctrl+shift+t']);
  assert.equal(s.notes[s.notes.length - 1], 'Pressed ctrl+shift+t.');
  await post(s, P.key, { combo: 'ctrl+l Return' });
  assert.deepEqual(lastXdotool(s), ['key', '--clearmodifiers', 'ctrl+l', 'Return']);
  const ten = Array.from({ length: 10 }, (_, i) => `k${i}`).join(' ');
  await post(s, P.key, { combo: ten });
  for (const bad of ['ctrl+l;rm -rf /', '', 'a b c d e f g h i j k', '-x', 'ctrl+l\nReturn', 'ctrl+$', 5]) {
    await refused(post(s, P.key, { combo: bad }), 400, /combo must be/);
  }
});

test('type: the text goes to xdotool; the log keeps 40 characters of it', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const r = await post(s, P.type, { text: 'hello world' });
  assert.deepEqual(lastXdotool(s), ['type', '--clearmodifiers', '--delay', '12', '--', 'hello world']);
  assert.equal(r.did, 'Typed "hello world" (11 characters).');
  const long = 'abcdefghij'.repeat(6);
  await post(s, P.type, { text: long });
  assert.equal(s.notes[s.notes.length - 1], `Typed "${long.slice(0, 40)}…" (60 characters).`);
  await post(s, P.type, { text: 'line one\nline two' });
  assert.equal(s.notes[s.notes.length - 1], 'Typed "line one line two" (17 characters).');
  await refused(post(s, P.type, { text: '' }), 400);
  await refused(post(s, P.type, { text: 'x'.repeat(2001) }), 400);
});

test('a password needs the owner\'s own words from this task asking for it: 403 otherwise, and the password never shows', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const secret = ['hunter2', 'SECRET'].join('-');
  await refused(post(s, P.type, { text: secret, password: true }), 403, /Sam's own words/);
  await refused(post(s, P.type, { text: secret, password: true, owner_said: 'the password please' }), 403);
  s.transcript.push({ id: 'e-1', role: 'pm', text: 'Please log in: my password is coming', ts: new Date(T0 - 60000).toISOString() });
  await refused(post(s, P.type, { text: secret, password: true, owner_said: 'log in: my password' }), 403);
  s.transcript.push({ id: 'e-2', role: 'owner', text: 'Log in with my password, thanks', ts: new Date(T0 - 4 * HOUR).toISOString() });
  await refused(post(s, P.type, { text: secret, password: true, owner_said: 'log in with my password' }), 403);
  const twoHoursAgo = new Date(T0 - 2 * HOUR).toISOString();
  s.transcript.push({ id: 'e-3', role: 'owner', text: 'Please log in: my password is hunter2-SECRET, thanks', ts: twoHoursAgo });
  await refused(post(s, P.type, { text: secret, password: true, owner_said: 'short' }), 403);
  const r = await post(s, P.type, { text: secret, password: true, owner_said: 'LOG   IN: my password' });
  assert.deepEqual(lastXdotool(s), ['type', '--clearmodifiers', '--delay', '12', '--', secret]);
  assert.equal(r.did, 'Typed a password (14 characters).');
  assert.equal(everything(s).includes('hunter2'), false, 'the password is in no log line, reply or PM note');
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(JSON.stringify(st).includes('hunter2'), false);
  assert.equal(JSON.stringify(r).includes('hunter2'), false);
});

test('a refused password still leaves no password text in the log', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await refused(post(s, P.type, { text: 'hunter2-SECRET', password: true, owner_said: 'nothing like it' }), 403);
  assert.equal(everything(s).includes('hunter2'), false);
  assert.equal(s.runner.calls.some((c) => commandOf(c.argv) === 'xdotool'), false, 'nothing was typed');
});

test('kill switch: off refuses every action with 423 and stops the work in flight; the switch is kept across restarts', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await shot(s);
  const r = await post(s, P.enabled, { enabled: false });
  assert.equal(r.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.stateFile, 'utf8')), { enabled: false });
  assert.deepEqual(s.toasts, [{ level: 'warn', text: 'Computer use is off.' }]);
  assert.ok(s.notes.includes('Computer use switched off by Sam.'));
  const before = s.runner.calls.length;
  for (const name of ACTIONS) {
    await refused(post(s, P[name], ACTION_BODY[name]), 423, /Computer use is switched off/);
  }
  assert.equal(s.runner.calls.length, before, 'no command ran while off');
  assert.ok(s.notes.includes('Refused: computer use is off.'));
  const status = await call(s, 'GET', '/api/desktop');
  assert.equal(status.enabled, false);
  assert.equal(status.available, true);
  const reopened = s.open();
  assert.equal((await reopened.status()).enabled, false, 'still off after a restart');
  await post(s, P.enabled, { enabled: true });
  assert.ok(s.notes.includes('Computer use switched on by Sam.'));
  await refused(post(s, P.click, { x: 1, y: 1 }), 409, /Take a desktop_screenshot first/);
  await shot(s);
  const again = await post(s, P.click, { x: 1, y: 1 });
  assert.equal(again.ok, true);
});

test('a state file that cannot be read leaves computer use off until the owner turns it on', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  fs.mkdirSync(path.dirname(s.stateFile), { recursive: true });
  fs.writeFileSync(s.stateFile, '{ not json');
  const reopened = s.open();
  t.after(() => reopened.shutdown());
  assert.equal((await reopened.status()).enabled, false);
  await refused(reopened.routes.find((r) => r.re.test(P.shot)).fn({}, {}, new URLSearchParams()), 423);
  await reopened.routes.find((r) => r.re.test(P.enabled)).fn({}, { enabled: true }, new URLSearchParams());
  assert.equal((await reopened.status()).enabled, true);
});

test('the switch takes only true or false', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await refused(post(s, P.enabled, { enabled: 'no' }), 400);
  await refused(post(s, P.enabled, {}), 400);
});

test('switching off while a screenshot is running refuses it, and no picture is saved', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  let reached;
  const atImport = new Promise((resolve) => {
    reached = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const inner = s.runner.run;
  const held = s.open({
    run: async (argv, opts) => {
      if (commandOf(argv) === 'import') {
        reached();
        await gate;
      }
      return inner(argv, opts);
    },
  });
  const route = (p) => held.routes.find((r) => r.method === 'POST' && r.re.test(p));
  const pending = route(P.shot).fn(route(P.shot).re.exec(P.shot), {}, new URLSearchParams());
  await atImport;
  await route(P.enabled).fn(route(P.enabled).re.exec(P.enabled), { enabled: false }, new URLSearchParams());
  release();
  await refused(pending, 423);
  assert.equal(fs.existsSync(s.shotsDir) ? fs.readdirSync(s.shotsDir).length : 0, 0, 'nothing saved');
  held.shutdown();
});

test('the backend not run as root: computer use is off with the reason, every action answers 503, and nothing runs', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.mod.shutdown();
  s.mod = desktop.create(s.ctx, { asRoot: false });
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(st.available, false);
  assert.match(st.note, /run as root/);
  for (const name of ACTIONS) {
    await refused(post(s, P[name], ACTION_BODY[name]), 503, /run as root/);
  }
  assert.equal(s.runner.calls.length, 0, 'nothing ran');
});

test('ANVIL_DESKTOP unset (a fresh install): every action answers 503 and the status says it is off', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup({ env: { ANVIL_DESKTOP: undefined } });
  t.after(() => s.cleanup());
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(st.available, false);
  assert.equal(st.enabled, false);
  for (const name of ACTIONS) {
    await refused(post(s, P[name], ACTION_BODY[name]), 503, /computer use is off/);
  }
  await refused(post(s, P.enabled, { enabled: true }), 503);
  assert.equal(s.runner.calls.length, 0, 'nothing ran');
  assert.equal(fs.existsSync(s.stateFile), false);
});

test('the log shows the newest 30 lines', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  await post(s, P.enabled, { enabled: false });
  for (let i = 0; i < 35; i += 1) await refused(post(s, P.key, { combo: 'a' }), 423);
  const st = await call(s, 'GET', '/api/desktop');
  assert.equal(st.log.length, 30);
  assert.equal(st.log[29].text, 'Refused: computer use is off.');
});

test('open: a web address in a browser or the default app; an app by name, with its alias; via systemd-run', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  const url = 'https://openrouter.ai/settings/keys';
  const r = await post(s, P.open, { target: url, app: 'chrome' });
  assert.deepEqual(launched(s)[0], [...LAUNCH, 'google-chrome', url]);
  assert.equal(r.did, `Opened ${url} in google-chrome.`);
  await post(s, P.open, { target: 'https://example.org' });
  assert.deepEqual(launched(s)[1], [...LAUNCH, 'xdg-open', 'https://example.org']);
  await post(s, P.open, { target: 'files' });
  assert.deepEqual(launched(s)[2], [...LAUNCH, 'gtk-launch', 'nautilus']);
  await post(s, P.open, { target: 'org.gnome.Calculator' });
  assert.deepEqual(launched(s)[3], [...LAUNCH, 'gtk-launch', 'org.gnome.Calculator']);
  for (const bad of [
    { target: '/etc/passwd' },
    { target: 'javascript:alert(1)' },
    { target: 'file:///etc/passwd' },
    { target: 'https://' },
    { target: 'https://example.org', app: 'edge' },
    { target: 'constructor', app: 'x' },
    { target: 'files', app: 'chrome' },
    { target: '' },
  ]) {
    await refused(post(s, P.open, bad), 400);
  }
  assert.equal(launched(s).length, 4, 'nothing else was launched');
});

test('open: a failing launch is a 500 with its stderr and a Failed log line; nothing says Opened', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = setup();
  t.after(() => s.cleanup());
  s.runner.state.launchError = 'Failed to connect to bus: No such file or directory\n';
  await refused(post(s, P.open, { target: 'files' }), 500, /^Could not open nautilus: Failed to connect to bus: No such file or directory$/);
  await refused(post(s, P.open, { target: 'https://example.org' }), 500, /Could not open https:\/\/example\.org: Failed to connect/);
  assert.deepEqual(s.notes, ['Failed: nautilus did not open.', 'Failed: https://example.org did not open.']);
  assert.ok(!s.notes.some((n) => n.startsWith('Opened')), 'no Opened line for a launch that failed');
  s.runner.state.launchError = '';
  s.notes.length = 0;
  await post(s, P.open, { target: 'files' });
  assert.deepEqual(s.notes, ['Opened nautilus.'], 'the next launch works again');
});

// Clipboard saving: the folders are temp folders owned by this test process, so nothing real is written.

/** A module that may save into the test's roots, with the clipboard set to value. */
function clipSetup(value) {
  const dir = path.join(os.tmpdir(), `anvil-desktop-clip-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const s = setup({
    clipboard: value,
    allowedRoots: [{ dir, uid: process.getuid(), gid: process.getgid() }],
  });
  s.dir = dir;
  fs.mkdirSync(dir, { recursive: true });
  const inner = s.cleanup;
  s.cleanup = () => {
    inner();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return s;
}

test('save_clipboard: writes the value to each file (0600, owned by the folder owner) and clears the clipboard', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const value = 'ghp_SECRETVALUE123';
  const s = clipSetup(value);
  t.after(() => s.cleanup());
  fs.mkdirSync(path.join(s.dir, 'sub'));
  const a = path.join(s.dir, 'a.txt');
  const b = path.join(s.dir, 'sub', 'b.txt');
  const r = await post(s, P.clip, { paths: [a, b] });
  assert.equal(fs.readFileSync(a, 'utf8'), `${value}\n`);
  assert.equal(fs.readFileSync(b, 'utf8'), `${value}\n`);
  assert.equal(fs.statSync(a).mode & 0o777, 0o600);
  assert.equal(fs.statSync(b).mode & 0o777, 0o600);
  assert.equal(fs.statSync(a).uid, process.getuid());
  assert.deepEqual(r.saved, [a, b]);
  assert.equal(r.chars, value.length);
  assert.deepEqual(r.backups, []);
  assert.equal(r.did, `Saved the clipboard (${value.length} characters) to ${a}, ${b}.`);
  assert.equal(JSON.stringify(r).includes(value), false, 'the reply never has the value');
  assert.equal(everything(s).includes(value), false, 'nor the log or the PM note');
  assert.equal(s.notes.some((n) => n.includes(value)), false);
  assert.equal(s.runner.state.clipboard, '', 'the clipboard is cleared');
  const cleared = s.runner.calls.filter((c) => commandOf(c.argv) === 'xclip' && c.argv.slice(AS_OWNER.length).includes('-i'));
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].input, '');
  const read = s.runner.calls.find((c) => commandOf(c.argv) === 'xclip' && c.argv.includes('-o'));
  assert.deepEqual(read.argv.slice(AS_OWNER.length), ['xclip', '-selection', 'clipboard', '-o']);
});

test('save_clipboard: an existing file gets a 0600 .bak- copy first; the value is trimmed', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = clipSetup('  tok_abc  ');
  t.after(() => s.cleanup());
  const a = path.join(s.dir, 'a.txt');
  fs.writeFileSync(a, 'old value\n', { mode: 0o644 });
  const r = await post(s, P.clip, { paths: [a] });
  assert.equal(fs.readFileSync(a, 'utf8'), 'tok_abc\n');
  assert.equal(r.chars, 7);
  assert.equal(r.backups.length, 1);
  assert.match(path.basename(r.backups[0]), /^a\.txt\.bak-\d{8}-\d{6}$/);
  assert.equal(fs.readFileSync(r.backups[0], 'utf8'), 'old value\n');
  assert.equal(fs.statSync(r.backups[0]).mode & 0o777, 0o600);
  assert.equal(fs.statSync(a).mode & 0o777, 0o600);
});

test('save_clipboard: an empty, blank, multi-line or too long clipboard is refused and nothing is written', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const target = (s) => path.join(s.dir, 'refused.txt');
  for (const value of ['', '   \n  ', 'one\ntwo', 'x'.repeat(4097)]) {
    const s = clipSetup(value);
    try {
      await refused(post(s, P.clip, { paths: [target(s)] }), 400);
      assert.equal(fs.existsSync(target(s)), false);
      assert.equal(s.runner.state.clipboard, value, 'the clipboard is left alone');
    } finally {
      s.cleanup();
    }
  }
  const ok = clipSetup('x'.repeat(4096));
  t.after(() => ok.cleanup());
  await post(ok, P.clip, { paths: [path.join(ok.dir, 'long.txt')] });
  assert.equal(fs.readFileSync(path.join(ok.dir, 'long.txt'), 'utf8').length, 4097);
});

test('save_clipboard: paths outside the folders, relative, with "..", or duplicated are refused and nothing is written', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = clipSetup('tok');
  t.after(() => s.cleanup());
  const inside = path.join(s.dir, 'x.txt');
  for (const bad of [
    ['/etc/passwd'],
    ['relative/x.txt'],
    [`${s.dir}/../x.txt`],
    [`${s.dir}/`],
    [s.dir],
    [`${s.dir}/nofolder/x.txt`],
    [inside, inside],
    [],
    [inside, '/a', '/b', '/c', '/d'],
    [123],
    ['/tmp/some-other-place.txt'],
  ]) {
    await refused(post(s, P.clip, { paths: bad }), 400);
  }
  assert.equal(fs.existsSync(inside), false);
  assert.equal(s.runner.state.clipboard, 'tok', 'the clipboard is left alone');
});

test('save_clipboard: a symlink to a file or a folder outside the allowed folder is refused', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async (t) => {
  const s = clipSetup('tok');
  t.after(() => s.cleanup());
  const realFile = path.join(s.dir, 'real.txt');
  fs.writeFileSync(realFile, 'keep me\n');
  fs.symlinkSync(realFile, path.join(s.dir, 'link.txt'));
  await refused(post(s, P.clip, { paths: [path.join(s.dir, 'link.txt')] }), 400, /not a plain file/);
  assert.equal(fs.readFileSync(realFile, 'utf8'), 'keep me\n');
  const outside = path.join(s.home, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(s.dir, 'escape'));
  await refused(post(s, P.clip, { paths: [path.join(s.dir, 'escape', 'x.txt')] }), 400, /leads out/);
  assert.equal(fs.existsSync(path.join(outside, 'x.txt')), false);
});

test('save_clipboard: the default folders are the desktop user\'s home and the server user\'s home only; other paths and ".." are refused', { skip: process.platform === 'win32' && 'Requires Linux X11 desktop control' }, async () => {
  const s = setup();
  try {
    for (const bad of ['/tmp/x.txt', '/etc/x.txt', `/home/${DESK}/../etc/x.txt`, `${os.homedir()}/../etc/x.txt`, 'x.txt']) {
      await refused(post(s, P.clip, { paths: [bad] }), 400);
    }
  } finally {
    s.cleanup();
  }
});

test('the runner runs commands with no shell, returns their output, and kill stops what is running', async () => {
  const runner = x11.createRunner();
  const out = await runner.run([process.execPath, '-e', "process.stdout.write('hi')"]);
  assert.equal(out.stdout.toString(), 'hi');
  assert.equal(out.code, 0);
  const missing = await runner.run(['/nonexistent/anvil-test-command']);
  assert.equal(missing.code, 127);
  const started = Date.now();
  const slow = runner.run([process.execPath, '-e', 'setTimeout(() => {}, 60000)']);
  runner.killAll();
  const stopped = await slow;
  assert.notEqual(stopped.code, 0);
  assert.ok(Date.now() - started < 10000, 'killed, not waited for');
});

test('pngSize reads the size from the header and refuses other bytes', () => {
  assert.deepEqual(x11.pngSize(pngOf(1568, 882)), { width: 1568, height: 882 });
  assert.equal(x11.pngSize(Buffer.from('not a picture at all, not one bit of it')), null);
  assert.equal(x11.pngSize(Buffer.alloc(0)), null);
});
