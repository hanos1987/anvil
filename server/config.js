'use strict';
// Reads Anvil's settings from the environment, and creates the token files on first run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const local = require('./local');
const { DEFAULT_REAL_SITES } = require('./stream-video');
const { validProxyUrl } = require('./pm-proxy');
const { PATHS, paths } = require('./paths');

const TOKEN_FILE = PATHS.tokenFile;
const CLIENT_TOKEN_FILE = PATHS.clientTokenFile;
// The folder of the second Claude account (claude2/<model> runs with CLAUDE_CONFIG_DIR set to it).
const DEFAULT_CLAUDE2_DIR = path.join(os.homedir(), '.claude-second');

// True when the second Claude account has signed in: its folder holds a .credentials.json. Only the file's existence is
// checked; the file is never read.
function claude2SignedIn(dir) {
  return !!dir && fs.existsSync(path.join(dir, '.credentials.json'));
}

// The passwd entry for a user name or a uid: { name, uid, gid, home }, or null when there is none.
function passwdEntry(key) {
  try {
    const line = execFileSync('getent', ['passwd', String(key)], { encoding: 'utf8' }).trim();
    const f = line.split(':');
    const uid = Number(f[2]);
    const gid = Number(f[3]);
    if (!f[0] || !Number.isInteger(uid) || !Number.isInteger(gid)) return null;
    return { name: f[0], uid, gid, home: f[5] || null };
  } catch (e) {
    return null;
  }
}

// The desktop user (computer use, the clipboard folders, the X tools): ANVIL_DESKTOP_USER, else the user with uid 1000, else null.
function desktopUser(env = process.env) {
  if (env.ANVIL_DESKTOP_USER) return env.ANVIL_DESKTOP_USER;
  const entry = passwdEntry(1000);
  return entry ? entry.name : null;
}

// Why computer use (server/desktop) cannot work here, or null when it can: it needs ANVIL_DESKTOP=on, the backend running as root
// (the X tools start through runuser and systemd-run, which only root may use) and a desktop user.
function desktopRefusal(env = process.env, asRoot = typeof process.getuid === 'function' && process.getuid() === 0, platform = process.platform) {
  if (platform === 'win32') return 'computer use does not run on Windows: it is for Linux with X11 only';
  if (env.ANVIL_DESKTOP !== 'on') return 'computer use is off here: set ANVIL_DESKTOP=on to turn it on';
  if (!asRoot) return 'computer use needs Anvil to run as root (ANVIL_USER=root), because it starts the X tools as the desktop user';
  if (!desktopUser(env)) return 'computer use has no desktop user: set ANVIL_DESKTOP_USER to the user whose screen it drives';
  return null;
}

// Group id the client token file is handed to: the group ANVIL_GROUP names, else the primary group of the desktop user. Null when
// there is none.
function clientTokenGid(env = process.env) {
  try {
    if (env.ANVIL_GROUP) {
      const line = execFileSync('getent', ['group', env.ANVIL_GROUP], { encoding: 'utf8' });
      const gid = Number(line.split(':')[2]);
      return Number.isInteger(gid) ? gid : null;
    }
    const user = desktopUser(env);
    const entry = user ? passwdEntry(user) : null;
    return entry ? entry.gid : null;
  } catch (e) {
    return null;
  }
}

// A whole-number setting from the environment, or the fallback when it is unset or empty. Throws when it is junk or below min.
// The effort values the Qwen4 chat template takes (llama-server's --reasoning-effort). Anything else gets an HTTP 500 per request.
const LOCAL_EFFORTS = ['xhigh', 'high', 'low', 'off'];

function wholeSetting(env, name, fallback, min) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const n = Number(env[name]);
  if (!Number.isInteger(n) || n < min) throw new Error(`bad ${name}: ${env[name]}`);
  return n;
}

// Returns the backend token. On first run it writes the server token (root only) and the client copy. On Windows both are in the
// user's own Anvil folder (server/paths.js).
function readOrCreateToken(env) {
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true, mode: 0o755 });
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  fs.writeFileSync(CLIENT_TOKEN_FILE, token + '\n', { mode: 0o640 });
  const gid = clientTokenGid(env);
  if (gid !== null && process.getuid && process.getuid() === 0) {
    fs.chownSync(CLIENT_TOKEN_FILE, 0, gid);
  }
  return token;
}

// Builds the config object. `env` defaults to process.env; tests pass their own map.
function load(env = process.env) {
  const port = Number(env.ANVIL_PORT || 11460);
  if (!Number.isInteger(port) || port < 0) throw new Error(`bad ANVIL_PORT: ${env.ANVIL_PORT}`);
  // Size cap for the saved images folder, in megabytes (decimals allowed for tests). Default 500.
  const imagesMb = Number(env.ANVIL_IMAGES_MAX_MB || 500);
  if (!Number.isFinite(imagesMb) || imagesMb <= 0) throw new Error(`bad ANVIL_IMAGES_MAX_MB: ${env.ANVIL_IMAGES_MAX_MB}`);
  // Size cap for the saved files folder (files the owner attaches and files the PM sends), in megabytes. Default 500.
  const filesMb = Number(env.ANVIL_FILES_MAX_MB || 500);
  if (!Number.isFinite(filesMb) || filesMb <= 0) throw new Error(`bad ANVIL_FILES_MAX_MB: ${env.ANVIL_FILES_MAX_MB}`);
  // The guest server (server/guest.js): its port on 127.0.0.1, null when ANVIL_GUEST_PORT=off. 0 picks a free port (tests).
  let guestPort = 11461;
  if (env.ANVIL_GUEST_PORT === 'off') guestPort = null;
  else if (env.ANVIL_GUEST_PORT !== undefined && env.ANVIL_GUEST_PORT !== '') guestPort = Number(env.ANVIL_GUEST_PORT);
  if (guestPort !== null && (!Number.isInteger(guestPort) || guestPort < 0)) throw new Error(`bad ANVIL_GUEST_PORT: ${env.ANVIL_GUEST_PORT}`);
  // The public address the invite links start with. Default: the guest server's own address (set once it listens).
  const guestBaseUrl = env.ANVIL_GUEST_BASE_URL ? env.ANVIL_GUEST_BASE_URL.trim().replace(/\/+$/, '') : null;
  if (guestBaseUrl !== null && !/^https?:\/\/[^/\s]+$/.test(guestBaseUrl)) throw new Error(`bad ANVIL_GUEST_BASE_URL: ${env.ANVIL_GUEST_BASE_URL}`);
  // An invite link must be https, except on this machine (127.0.0.1, localhost, [::1]) or on a Tailscale name (*.ts.net).
  if (guestBaseUrl !== null) {
    const u = new URL(guestBaseUrl);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.hostname.endsWith('.ts.net');
    if (u.protocol !== 'https:' && !local) throw new Error(`ANVIL_GUEST_BASE_URL must be https (http is only for 127.0.0.1, localhost, [::1] or *.ts.net): ${env.ANVIL_GUEST_BASE_URL}`);
  }
  const windows = process.platform === 'win32';
  const places = paths(env);
  const home = env.ANVIL_HOME || places.data;
  // The local model's paths and card (see localModel below). Unset is null: the model is then not set up.
  const localGguf = env.ANVIL_LOCAL_GGUF || null;
  const localServerBin = env.ANVIL_LOCAL_SERVER_BIN || null;
  const localGpuUuid = env.ANVIL_LOCAL_GPU_UUID || null;
  const localDisplayGpu = env.ANVIL_DISPLAY_GPU_UUID || null;
  // The agy binary in the home folder of the account Anvil runs as (its installer's place), when it is there.
  const userAgy = path.join(os.homedir(), '.local', 'bin', 'agy');
  const userMuse = path.join(os.homedir(), '.local', 'bin', 'muse');
  return {
    env,
    home,
    port,
    url: `http://127.0.0.1:${port}`,
    guestPort,
    guestBaseUrl,
    // Behind our proxy (Cloudflare or nginx) the client's address comes from its headers, not the socket. Off by default.
    guestProxy: env.ANVIL_GUEST_PROXY === '1',
    token: env.ANVIL_TOKEN || readOrCreateToken(env),
    tmuxSocket: env.ANVIL_TMUX_SOCKET || places.socket,
    claudeBin: env.ANVIL_CLAUDE_BIN || 'claude',
    // The second Claude account's config folder (the claude2/<model> ids). Tests point it at a fake folder.
    claude2Dir: env.ANVIL_CLAUDE2_DIR || DEFAULT_CLAUDE2_DIR,
    // The Headroom proxy the PM's claude runs go through (docs/headroom-proxy.md): a loopback http address, or '' for the direct
    // API. A value that is not loopback is ignored, and pmAnthropicBaseUrlIgnored says so (the value itself is never logged).
    pmAnthropicBaseUrl: validProxyUrl(env.ANVIL_PM_ANTHROPIC_BASE_URL),
    pmAnthropicBaseUrlIgnored: !!String(env.ANVIL_PM_ANTHROPIC_BASE_URL || '').trim() && !validProxyUrl(env.ANVIL_PM_ANTHROPIC_BASE_URL),
    // The binary one opencode-mode PM turn runs (model ids like opencode/<model>). Tests set a fake here.
    opencodeBin: env.ANVIL_OPENCODE_BIN || 'opencode',
    // The binary agy-mode PM turns and worker agents run (model ids like agy/<model>). Tests set a fake here.
    agyBin: env.ANVIL_AGY_BIN || (fs.existsSync(userAgy) ? userAgy : 'agy'),
    // The binary Codex-mode PM turns and worker agents run (model ids like codex/<slug>), and the folder that holds its login. Tests set a fake binary here.
    codexBin: env.ANVIL_CODEX_BIN || 'codex',
    // The binary Muse-mode PM turns and worker agents run (model ids like muse/<id>). Tests set a fake binary here.
    museBin: env.ANVIL_MUSE_BIN || (fs.existsSync(userMuse) ? userMuse : 'muse'),
    // Null when unset: the Codex CLI then uses its own folder.
    codexHome: env.ANVIL_CODEX_HOME || null,
    modelsDir: env.ANVIL_MODELS || places.models,
    imagesMaxBytes: Math.round(imagesMb * 1024 * 1024),
    filesMaxBytes: Math.round(filesMb * 1024 * 1024),
    // Voice has not been run on Windows, so it is off there unless ANVIL_VOICE=on asks for it.
    voiceEnabled: windows ? env.ANVIL_VOICE === 'on' : env.ANVIL_VOICE !== 'off',
    // The shared browser needs Linux (systemd and a user of its own).
    sharedBrowserOn: !windows,
    // Whether computer use (server/desktop) can work here. Without it the switch, the tools and the prompt text are not offered.
    desktopOn: desktopRefusal(env) === null,
    // Streamed web tabs (server/stream.js): Chrome's path, and whether a streamed page may reach addresses on this machine and
    // the home network (ANVIL_STREAM_ALLOW_LOCAL=1, for tests). A direct request from the home LAN may reach them anyway.
    streamChrome: env.ANVIL_STREAM_CHROME || '/usr/bin/google-chrome',
    streamAllowLocal: env.ANVIL_STREAM_ALLOW_LOCAL === '1',
    // The sites that open in the real engine (server/stream-video.js) when a tab is on auto. ANVIL_STREAM_REAL_SITES is a comma list.
    streamRealSites: env.ANVIL_STREAM_REAL_SITES ? env.ANVIL_STREAM_REAL_SITES.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : DEFAULT_REAL_SITES.slice(),
    wrappitProjectsFile: env.ANVIL_WRAPPIT_PROJECTS || path.join(os.homedir(), '.config', 'wrappit', 'projects.json'),
    // The folders the Iteration Viewer may read pictures from (server/iterations.js), colon separated. Read-only; the default is /opt
    // and the files folder, plus the projects folders in the settings. ANVIL_ITERATION_ROOTS replaces all of them.
    iterationRootsSet: !!env.ANVIL_ITERATION_ROOTS,
    iterationRoots: env.ANVIL_ITERATION_ROOTS
      ? env.ANVIL_ITERATION_ROOTS.split(path.delimiter).map((s) => s.trim()).filter(Boolean)
      : [...(windows ? [] : ['/opt']), path.join(home, 'files')],
    // A folder of keys the PM may hand the owner to copy (secret_copy, server/secretcopy.js). Unset is null. Checked there, not here.
    secretsDir: env.ANVIL_SECRETS_DIR ? env.ANVIL_SECRETS_DIR.trim() : null,
    // The local Qwen4 model (server/local-model.js): its GGUF file and server binary, the card it runs on (by UUID; never the
    // display card), and the server's port, context size, CPU expert layers, free memory it needs and its systemd unit name.
    // pauseMinMiB, pollMs, wakeTimeoutMs and idleMinutes are fixed here; the PM's own idle setting overrides idleMinutes.
    localModel: {
      gguf: localGguf,
      serverBin: localServerBin,
      gpuUuid: localGpuUuid,
      gpuLabel: env.ANVIL_LOCAL_GPU_LABEL || null,
      displayGpuUuid: localDisplayGpu,
      // The local model runs only when its file, its server and its card are all set, and the card is not the display card.
      configured: !windows && !!(localGguf && localServerBin && localGpuUuid && localGpuUuid !== localDisplayGpu),
      port: wholeSetting(env, 'ANVIL_LOCAL_PORT', 8816, 1),
      ctxSize: wholeSetting(env, 'ANVIL_LOCAL_CTX', 65536, 1),
      cpuMoe: wholeSetting(env, 'ANVIL_LOCAL_CPU_MOE', 22, 0),
      needMiB: wholeSetting(env, 'ANVIL_LOCAL_NEED_MIB', 18000, 1),
      // One of xhigh, high, low or off; anything else falls back to low. effortBad keeps the bad word, so the server logs it once.
      effort: LOCAL_EFFORTS.includes(env.ANVIL_LOCAL_EFFORT) ? env.ANVIL_LOCAL_EFFORT : 'low',
      effortBad: env.ANVIL_LOCAL_EFFORT && !LOCAL_EFFORTS.includes(env.ANVIL_LOCAL_EFFORT) ? env.ANVIL_LOCAL_EFFORT : null,
      unit: env.ANVIL_LOCAL_UNIT || 'anvil-qwen4',
      pauseMinMiB: 512,
      pollMs: 10000,
      wakeTimeoutMs: 300000,
      idleMinutes: 20,
    },
    repoDir: path.resolve(__dirname, '..'),
  };
}

module.exports = { load, TOKEN_FILE, CLIENT_TOKEN_FILE, DEFAULT_CLAUDE2_DIR, claude2SignedIn, passwdEntry, desktopUser, desktopRefusal };
