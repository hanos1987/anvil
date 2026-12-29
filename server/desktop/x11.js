'use strict';
// The X desktop side of computer use: runs the X tools as the desktop user on the owner's display, reads the screen layout from
// xrandr, and takes screenshots with ImageMagick. Every command is an argument list (never a shell string), and every
// child is kept so the kill switch can stop it.
const { spawn } = require('child_process');

const RUNUSER = '/usr/sbin/runuser';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
// The longest side of a screenshot, in pixels. This is the size the model sees without scaling.
const SHOT_LONG_EDGE = 1568;
// A command that has not finished in this time is stopped.
const COMMAND_MS = 20000;
// After a command exits, its output is read for at most this long. xclip may fork a helper that keeps the pipes open.
const DRAIN_MS = 1000;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// One line of `xrandr --listmonitors`: "+*HDMI-0 1920/160x1080/90+2560+0". The * marks the primary screen.
const MONITOR_RE = /^\s*\d+:\s+\+(\*?)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/;

/**
 * The argument list that runs cmd as the desktop user on the owner's display. env -i clears the environment first, so nothing the Anvil
 * backend holds (its token included) reaches the owner's processes. Only the variables listed here are set.
 * cfg: { user, display, xauthority, uid } as read from the environment in index.js.
 */
function asDesktopUser(cfg, cmd, args = []) {
  return [
    RUNUSER, '-u', cfg.user, '--', 'env', '-i',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    `HOME=/home/${cfg.user}`,
    `USER=${cfg.user}`,
    `LOGNAME=${cfg.user}`,
    'LANG=C.UTF-8',
    `DISPLAY=${cfg.display}`,
    `XAUTHORITY=${cfg.xauthority}`,
    `XDG_RUNTIME_DIR=/run/user/${cfg.uid}`,
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${cfg.uid}/bus`,
    cmd,
    ...args,
  ];
}

/**
 * The argument list that starts cmd as a unit in the desktop user's own systemd user manager (desktop_open). The app then lives in
 * his user session instead of anvil.service's cgroup, so a restart of Anvil does not stop his Chrome. systemd-run
 * returns as soon as the unit has started, so its exit code says whether the launch worked.
 * cfg: { user, display, xauthority, uid } as read from the environment in index.js.
 */
function launchArgv(cfg, cmd, args = []) {
  return [
    SYSTEMD_RUN, `--machine=${cfg.user}@.host`, '--user', '--collect', '--quiet',
    `--setenv=DISPLAY=${cfg.display}`,
    `--setenv=XAUTHORITY=${cfg.xauthority}`,
    `--setenv=XDG_RUNTIME_DIR=/run/user/${cfg.uid}`,
    `--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${cfg.uid}/bus`,
    '--',
    cmd,
    ...args,
  ];
}

/** Screens from `xrandr --listmonitors` text: [{ name, width, height, x, y, primary }]. Other lines are skipped. */
function parseMonitors(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = MONITOR_RE.exec(line);
    if (!m) continue;
    out.push({
      name: m[2],
      width: Number(m[3]),
      height: Number(m[4]),
      x: Number(m[5]),
      y: Number(m[6]),
      primary: m[1] === '*',
    });
  }
  return out;
}

/** One rectangle that covers every screen: the "all" view. Its origin is the top-left corner of the layout. */
function boundingBox(list) {
  const x0 = Math.min(...list.map((m) => m.x));
  const y0 = Math.min(...list.map((m) => m.y));
  const x1 = Math.max(...list.map((m) => m.x + m.width));
  const y1 = Math.max(...list.map((m) => m.y + m.height));
  return { name: 'all', x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** How much a screenshot of this rectangle is scaled down: 1 for small screens, else 1568 over the long edge. */
function shotScale(rect) {
  return Math.min(1, SHOT_LONG_EDGE / Math.max(rect.width, rect.height));
}

/** An ImageMagick offset for one number: "+2560" or "-100". */
function offsetText(n) {
  return `${n < 0 ? '-' : '+'}${Math.abs(n)}`;
}

/** Width and height from a PNG header, or null when the bytes are not a PNG. */
function pngSize(buf) {
  if (!buf || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG) || buf.toString('ascii', 12, 16) !== 'IHDR') {
    return null;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * A PNG of one screen rectangle, scaled so its long edge is at most 1568 px. Null when the grab fails.
 * run is the runner (or a test fake): run(argv, opts) -> { stdout, stderr, code }.
 */
async function grab(run, cfg, rect) {
  const crop = `${rect.width}x${rect.height}${offsetText(rect.x)}${offsetText(rect.y)}`;
  const argv = asDesktopUser(cfg, 'import', [
    '-window', 'root', '-crop', crop, '+repage', '-resize', `${SHOT_LONG_EDGE}x${SHOT_LONG_EDGE}>`, 'png:-',
  ]);
  const out = await run(argv, {});
  if (out.code !== 0 || !pngSize(out.stdout)) return null;
  return out.stdout;
}

/**
 * Parses the output of `xrandr --listmonitors` run as the desktop user. Returns the screens, or [] when the command failed.
 * run is the runner (or a test fake).
 */
async function listMonitors(run, cfg) {
  const out = await run(asDesktopUser(cfg, 'xrandr', ['--listmonitors']), {});
  if (out.code !== 0) return [];
  return parseMonitors(out.stdout.toString('utf8'));
}

/** Stops a child and its process group (the command and anything it started). Safe to call on a finished child. */
function stop(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (e) {
    try {
      child.kill('SIGKILL');
    } catch (e2) {
      // already gone
    }
  }
}

/**
 * A runner: run(argv, { input?, timeout? }) starts argv[0] with the rest as its arguments (no shell) and resolves with
 * { stdout: Buffer, stderr: string, code }. It never rejects. killAll() stops every child that is still running.
 */
function createRunner() {
  const running = new Set();

  /** Runs one command. The result is always resolved, with code 1 or 127 for a command that could not start. */
  function run(argv, opts = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        resolve({ stdout: Buffer.alloc(0), stderr: e.message, code: 1 });
        return;
      }
      const out = [];
      let err = '';
      let done = false;
      let timer = null;
      let drain = null;
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(drain);
        running.delete(child);
        resolve({ stdout: Buffer.concat(out), stderr: err, code: Number.isInteger(code) ? code : 1 });
      };
      running.add(child);
      child.stdout.on('data', (c) => out.push(c));
      child.stderr.on('data', (c) => {
        if (err.length < 4096) err += c.toString('utf8');
      });
      child.stdin.on('error', () => {}); // the command may stop reading early
      child.stdin.end(opts.input);
      child.on('error', (e) => {
        err = e.message;
        finish(e.code === 'ENOENT' ? 127 : 1);
      });
      child.on('exit', (code) => {
        drain = setTimeout(() => finish(code), DRAIN_MS);
      });
      child.on('close', (code) => finish(code));
      timer = setTimeout(() => {
        stop(child);
        finish(124);
      }, opts.timeout || COMMAND_MS);
    });
  }

  /** Stops every command that is still running (the kill switch and shutdown). */
  function killAll() {
    for (const child of running) stop(child);
  }

  return { run, killAll };
}

module.exports = {
  asDesktopUser,
  launchArgv,
  parseMonitors,
  boundingBox,
  shotScale,
  pngSize,
  grab,
  listMonitors,
  createRunner,
  SHOT_LONG_EDGE,
};
