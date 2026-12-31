'use strict';
// Thin wrapper around tmux on Anvil's own socket. Every call uses an argv array, never a shell string.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { desktopUser } = require('./config');

const CONF = path.join(__dirname, 'tmux.conf');
const SOCKET_DIR_MODE = 0o755;
const SOCKET_MODE = 0o777;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Claude Code draws its input box between two rule lines: 20 or more box-drawing dashes and nothing else,
// starting with '❯'. Antigravity CLI (agy) draws the same two rule lines with '>' and shows a mode hint while empty.
const RULE_RE = /^\s*─{20,}\s*$/;
const PROMPT_PREFIX_RE = /^[❯>]/;
// agy shows one of these hints inside an empty input box when a non-default mode is active.
const AGY_PLACEHOLDER_RE = /^(?:Accept-edits|Plan|Auto) mode: .+\(shift\+tab to cycle\)$/;
// Timings for sendText. Overridable per call, so tests can run quickly.
const TIMING = {
  pollMs: 100, // how often the screen is captured while waiting
  settleMinMs: 150, // a paste is never taken as done sooner than this
  settleMaxMs: 2000, // and is waited for at most this long
  checkMs: 1500, // how long the box gets to clear after each Enter
  enterDelayMs: 0, // a wait before Enter when no input box is on screen (Codex's TUI needs about a second)
};
// Enter presses before sendText gives up and reports the text as unsent.
const ENTER_TRIES = 3;

// A numbered option in a menu, such as "❯ 1. Yes", "> 1. Yes" or "2. No".
const MENU_OPTION_RE = /^([❯>]\s*)?\d+\.\s/;
// Indicators that a busy CLI (Claude Code, Codex, agy) accepted the message into its input queue.
const QUEUED_SCREEN_RE = /press\s+(?:up|↑)\s+to\s+edit\s+queued|\bqueued\s+messages?\b|\b\d+\s+queued\b|\bmessage\s+queued\b|\bqueue\s*\(\d+\)|\[queued\]|\btab\s+to\s+queue\b/i;
// Indicators that a headed CLI is actively running a turn (spinner or interrupt hint).
const BUSY_SCREEN_RE = /esc\s+to\s+(?:interrupt|cancel)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✶✻✽✢]\s+\S.*?(?:\(\d+[smh]|…|\.\.\.)/i;

/** True when the captured screen shows that a message was queued on a busy agent. */
function isQueuedScreen(screen) {
  return QUEUED_SCREEN_RE.test(String(screen || ''));
}

/** True when the captured screen shows the agent is actively working on a turn. */
function isBusyScreen(screen) {
  return BUSY_SCREEN_RE.test(String(screen || ''));
}

// The text in Claude Code's or agy's input box on a captured screen. Returns null when there is no input box to read:
// no box on screen, or a menu or dialog drawn between the rules. Those must never get extra Enters, since an
// Enter there picks an option. So a box counts only when its first line starts with '❯' or '>' (the input prompt),
// and it does not hold two or more numbered option lines.
// The box is the region between the last two rule lines. Its prompt sign ('❯' or '>') is removed.
// Lines are trimmed and joined with newlines. An empty box (or agy's empty-box mode hint) gives ''.
function promptBoxText(screen) {
  const lines = String(screen || '').split('\n');
  let bottom = -1;
  let top = -1;
  // Search upward for the last rule line, then the rule line above it.
  for (let i = lines.length - 1; i >= 0 && top < 0; i--) {
    if (!RULE_RE.test(lines[i])) continue;
    if (bottom < 0) bottom = i;
    else top = i;
  }
  if (top < 0) return null;
  const inside = lines.slice(top + 1, bottom).map((line) => line.trim());
  // A dialog's question or an empty region: not the input prompt.
  if (!inside.length || !PROMPT_PREFIX_RE.test(inside[0])) return null;
  // Two or more numbered options: a menu (for example "Do you want to proceed?"), not typed text.
  if (inside.filter((line) => MENU_OPTION_RE.test(line)).length >= 2) return null;
  inside[0] = inside[0].replace(PROMPT_PREFIX_RE, '').trim();
  const text = inside.join('\n').trim();
  return AGY_PLACEHOLDER_RE.test(text) ? '' : text;
}

// What settling waits on: the box text when there is a box, otherwise the whole screen.
function screenKey(screen) {
  const box = promptBoxText(screen);
  return box === null ? screen : box;
}

// Creates the tmux wrapper for ctx.config.tmuxSocket. Uses ctx.config.env for every call.
function create(ctx) {
  const sock = ctx.config.tmuxSocket;
  const env = ctx.config.env;

  // Runs tmux on Anvil's socket. `input`, when given, is written to the command's stdin.
  function tmux(args, input) {
    return new Promise((resolve, reject) => {
      const child = execFile('tmux', ['-S', sock, '-f', CONF, ...args], { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          err.stderr = String(stderr || '').trim();
          reject(err);
          return;
        }
        resolve(String(stdout));
      });
      if (input !== undefined) child.stdin.end(input);
    });
  }

  // Creates the socket folder (0755). If the server is already up, lets the app user attach and opens the socket.
  async function postStart() {
    const user = desktopUser(env || process.env);
    if (user) {
      try {
        await tmux(['server-access', '-a', user]);
      } catch (e) {
        // the desktop user may not exist on this machine
      }
    }
    try {
      fs.chmodSync(sock, SOCKET_MODE);
    } catch (e) {
      // no socket yet
    }
  }

  function ensureSocketDir() {
    fs.mkdirSync(path.dirname(sock), { recursive: true, mode: SOCKET_DIR_MODE });
  }

  async function ensureServer() {
    ensureSocketDir();
    if (fs.existsSync(sock)) await postStart();
  }

  // Starts a detached session running argv in cwd, with extra env vars set for that session only.
  async function newSession(name, cwd, argv, sessionEnv = {}) {
    ensureSocketDir();
    const envArgs = [];
    for (const [key, value] of Object.entries(sessionEnv)) envArgs.push('-e', `${key}=${value}`);
    await tmux(['new-session', '-d', '-s', name, '-c', cwd, '-x', '200', '-y', '50', ...envArgs, '--', ...argv]);
    await postStart();
  }

  async function hasSession(name) {
    try {
      await tmux(['has-session', '-t', name]);
      return true;
    } catch (e) {
      return false;
    }
  }

  async function kill(name) {
    try {
      await tmux(['kill-session', '-t', name]);
    } catch (e) {
      // already gone
    }
  }

  // The last `lines` lines of the screen, as plain text.
  function capture(name, lines = 80) {
    return tmux(['capture-pane', '-p', '-J', '-S', `-${lines}`, '-t', name]);
  }

  function sendKeys(name, ...keys) {
    return tmux(['send-keys', '-t', name, ...keys]);
  }

  // Waits until the paste has landed: two captures in a row match, after at least settleMinMs. Gives up after settleMaxMs.
  async function waitForPaste(name, t) {
    const started = Date.now();
    let last = screenKey(await capture(name));
    for (;;) {
      await sleep(t.pollMs);
      const key = screenKey(await capture(name));
      const waited = Date.now() - started;
      if ((waited >= t.settleMinMs && key === last) || waited >= t.settleMaxMs) return;
      last = key;
    }
  }

  // After an Enter, polls the box until it is empty, queued, or checkMs has passed. Returns { left, screen }.
  async function boxAfterEnter(name, t) {
    const end = Date.now() + t.checkMs;
    let box = '';
    let lastScreen = '';
    do {
      await sleep(t.pollMs);
      lastScreen = await capture(name);
      if (isQueuedScreen(lastScreen)) return { left: '', screen: lastScreen, queued: true };
      box = promptBoxText(lastScreen);
      if (box === '' || box === null) return { left: box, screen: lastScreen, queued: false };
    } while (Date.now() < end);
    return { left: box, screen: lastScreen, queued: false };
  }

  // Types text into the session as one bracketed paste, then presses Enter. If the input box is on screen, checks
  // that Enter cleared or queued it, and presses Enter again (ENTER_TRIES in all) while the text is still there.
  // If the text is still in the box after the last try, throws an error with `unsent` set (and `busy` if the agent is mid-turn).
  // With no box on screen (an unknown screen) there is nothing to check: one Enter, as before.
  async function sendText(name, text, timing = {}) {
    const t = { ...TIMING, ...timing };
    const buffer = `anvil-${name}`;
    await tmux(['load-buffer', '-b', buffer, '-'], String(text));
    await tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', name]);
    await waitForPaste(name, t);
    const beforeEnter = await capture(name);
    if (promptBoxText(beforeEnter) === null) {
      if (t.enterDelayMs > 0) await sleep(t.enterDelayMs);
      await sendKeys(name, 'Enter');
      return;
    }
    let lastScreen = beforeEnter;
    for (let tries = 1; tries <= ENTER_TRIES; tries++) {
      await sendKeys(name, 'Enter');
      const res = await boxAfterEnter(name, t);
      lastScreen = res.screen;
      // Empty, queued on a busy agent, or gone from the screen (cannot be checked any more): the message went in.
      if (res.queued || res.left === '' || res.left === null) return;
    }
    const err = new Error(`message left unsent in the prompt box after ${ENTER_TRIES} tries`);
    err.unsent = true;
    err.busy = isBusyScreen(lastScreen);
    throw err;
  }

  // The argv that attaches a terminal to a session (used by the /term websocket).
  function attachArgv(name) {
    return ['tmux', '-S', sock, 'attach', '-t', name];
  }

  return {
    socket: sock,
    ensureServer,
    newSession,
    hasSession,
    kill,
    capture,
    sendText,
    sendKeys,
    attachArgv,
  };
}

module.exports = { create, promptBoxText, isQueuedScreen, isBusyScreen };
