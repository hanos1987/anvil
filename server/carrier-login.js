'use strict';
// Carrier logins for the first run (server/setup.js). Runs a CLI's own login command in a hidden terminal (node-pty), reads
// what it prints, and reports the link, the one-time code to type on the website, or a prompt asking for the code to be
// pasted back. The CLI's own status command then decides "signed in". Credential files are never read here: only the
// CLI's own output and exit codes. Codes are never kept: a pasted code is cut out of the output before anything is stored.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pty = require('node-pty');

// The CLIs first run can log in to. bin: the program on PATH. argv: the login command (null: not run from here). statusArgv: the
// CLI's own status command; exit code 0 and no "not signed in" words mean signed in. flow: 'link-paste' (a link, then the code is
// pasted back), 'device-code' (a link and a code typed on the website), or 'menu' (a menu: needs a terminal).
const CLIS = {
  claude: { name: 'Claude', bin: 'claude', argv: ['claude', 'auth', 'login'], statusArgv: ['claude', 'auth', 'status'], flow: 'link-paste' },
  codex: { name: 'Codex', bin: 'codex', argv: ['codex', 'login', '--device-auth'], statusArgv: ['codex', 'login', 'status'], flow: 'device-code' },
  agy: { name: 'Antigravity (agy)', bin: 'agy', argv: ['agy', 'login', '--no-browser'], statusArgv: ['agy', 'login', '--status'], flow: 'link-paste' },
  opencode: { name: 'opencode', bin: 'opencode', argv: null, statusArgv: ['opencode', 'auth', 'list'], flow: 'menu' },
  muse: { name: 'Muse', bin: 'muse', argv: ['muse', 'login'], statusArgv: ['muse', 'usage', '--json'], flow: 'device-code' },
};

const MAX_OUTPUT = 4000; // characters of CLI output kept (the newest ones)
const MAX_MESSAGE = 200; // characters of a message shown to the user
const MIN_CODE = 4; // a pasted code is at least this long (a shorter one would be cut out of the output everywhere)

// ANSI escape sequences (colours, cursor moves, titles), and the control characters that are not line breaks or tabs.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// A link is https and ends where a space comes, so a link split across two output chunks is not taken half-read.
const LINK_RE = /https:\/\/[^\s"'<>`()[\]{}]+(?=\s)/;
const PASTE_RE = /paste (?:the |your )?(?:authorization |auth )?code|enter (?:the |your )?(?:authorization |auth |verification )?code|code here/i;
const DEVICE_CODE_RE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/;
const OK_RE = /logged in|login (?:was )?successful|successfully (?:logged|signed|authenticated)|authenticated successfully/i;
const FAIL_RE = /\berror\b|\bfailed\b|\bdenied\b|\binvalid\b|\bexpired\b/i;
const NOT_SIGNED_RE = /not (?:logged|signed) in|not authenticated|logged out|no credentials|not logged|sign in required|login required|\b0 credentials|"?logged_?in"?\s*:\s*false/i;

/** Removes the ANSI escape sequences and the control characters (line breaks and tabs stay). */
function stripAnsi(text) {
  return String(text).replace(ANSI_RE, '').replace(/\r/g, '').replace(CONTROL_RE, '');
}

/** The first https link in the text (trailing punctuation cut), or null. */
function findLink(text) {
  const m = LINK_RE.exec(String(text));
  return m ? m[0].replace(/[.,;:]+$/, '') : null;
}

/** The one-time code shown for typing on a website (XXXX-XXXX), or null. */
function findDeviceCode(text) {
  const m = DEVICE_CODE_RE.exec(String(text));
  return m ? m[0] : null;
}

/** True when the CLI is asking for a code to be pasted back. */
function asksForPaste(text) {
  return PASTE_RE.test(String(text));
}

/** True when a status run ({ code, output }) says signed in: exit 0 and no "not signed in" words in its output. */
function signedInFrom(run) {
  return !!run && run.code === 0 && !NOT_SIGNED_RE.test(String(run.output || ''));
}

// The last non-empty line of the text, cut to MAX_MESSAGE characters.
function lastLine(text) {
  const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, MAX_MESSAGE) : '';
}

/** The first program named bin on PATH (the file must be executable), or null. Reads PATH at the time of the call. */
function findOnPath(bin, pathEnv = process.env.PATH || '') {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch {
      // not in this folder
    }
  }
  return null;
}

/**
 * Runs a command with no shell. opts: env, timeoutMs, input (written to its stdin, plus a newline, and never captured),
 * capture (keep the output, newest MAX_OUTPUT characters, ANSI removed). Resolves { code, output }; a command that cannot
 * start gives code 127. Never rejects.
 */
function runCommand(argv, opts = {}) {
  return new Promise((resolve) => {
    const capture = opts.capture === true && opts.input === undefined;
    let out = '';
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        env: opts.env || process.env,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve({ code: 127, output: '' });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs || 20000);
    if (capture) {
      const add = (d) => {
        out = (out + String(d)).slice(-MAX_OUTPUT);
      };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
    }
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: 127, output: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 1 : code, output: stripAnsi(out) });
    });
    if (opts.input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(`${opts.input}\n`);
    }
  });
}

/**
 * Starts a CLI's login (cli: an entry of CLIS with argv set). opts: env, check (async () => true when signed in now).
 * Returns a handle: snapshot() gives { state, url?, code?, message? } where state is waiting-link, show-link, show-code,
 * need-paste, done, error or cancelled; paste(code) writes the code the CLI asked for; cancel() stops the login.
 * The output kept is capped, and a pasted code is removed from it at once. Nothing here is logged.
 */
function startLogin(cli, opts = {}) {
  const env = opts.env || process.env;
  const check = async () => {
    try {
      return (await opts.check()) === true;
    } catch {
      return false;
    }
  };
  let output = '';
  let url = null;
  let devCode = null;
  let asked = false;
  let pasted = false;
  let ended = false;
  let settling = false;
  let okSeen = false;
  let retries = 0;
  let final = null; // { state, message? } once the login is over
  const secrets = []; // the codes the user pasted: cut out of the output and never shown

  const redact = (text) => secrets.reduce((t, s) => t.split(s).join('[code]'), text);
  const failMessage = () => {
    const line = redact(lastLine(output));
    return line || 'The login stopped before it finished. Try again, or use "open in a terminal".';
  };

  let proc = null;
  try {
    proc = pty.spawn(cli.argv[0], cli.argv.slice(1), { name: 'xterm-256color', cols: 120, rows: 30, cwd: os.homedir(), env });
  } catch {
    final = { state: 'error', message: `${cli.name} could not start` };
  }

  function kill() {
    try {
      if (proc) proc.kill();
    } catch {
      // already gone
    }
  }

  // Decides done or error: a signed-in check is the only "done". While the CLI still runs after its success words, the check is
  // run again a few times, since the CLI may still be writing its login.
  async function settle() {
    if (settling || final) return;
    settling = true;
    const signed = await check();
    settling = false;
    if (final) return;
    if (signed) {
      final = { state: 'done' };
      kill();
      return;
    }
    if (ended) {
      final = { state: 'error', message: failMessage() };
      return;
    }
    if (okSeen && retries < 5) {
      retries += 1;
      const again = setTimeout(settle, 2000);
      again.unref();
    }
  }

  function feed(chunk) {
    if (final) return;
    output = redact(`${output}${stripAnsi(chunk)}`).slice(-MAX_OUTPUT);
    if (!url) url = findLink(output);
    if (cli.flow === 'device-code' && !devCode) devCode = findDeviceCode(output);
    if (cli.flow === 'link-paste' && asksForPaste(output)) asked = true;
    if (pasted && FAIL_RE.test(output) && !OK_RE.test(output)) {
      final = { state: 'error', message: failMessage() };
      kill();
      return;
    }
    if (!okSeen && OK_RE.test(output)) {
      okSeen = true;
      settle();
    }
  }

  if (proc) {
    proc.onData(feed);
    proc.onExit(() => {
      ended = true;
      settle();
    });
  }

  function snapshot() {
    if (final) return final.message ? { state: final.state, message: final.message } : { state: final.state };
    const out = { state: 'waiting-link' };
    if (url) {
      out.state = 'show-link';
      out.url = url;
    }
    if (devCode) {
      out.state = 'show-code';
      out.code = devCode;
    }
    if (asked) out.state = 'need-paste';
    return out;
  }

  return {
    snapshot,
    /** Writes the pasted code to the CLI. Throws 409 when no code is asked for, 400 when the code is too short. */
    paste(code) {
      if (final) throw Object.assign(new Error('this login is over'), { status: 409 });
      if (!asked) throw Object.assign(new Error('no code is asked for right now'), { status: 409 });
      if (typeof code !== 'string' || code.length < MIN_CODE) throw Object.assign(new Error(`the code must be at least ${MIN_CODE} characters`), { status: 400 });
      secrets.push(code);
      asked = false;
      pasted = true;
      output = '';
      try {
        proc.write(`${code}\r`);
      } catch {
        final = { state: 'error', message: 'the login is no longer running' };
      }
    },
    cancel() {
      if (!final) final = { state: 'cancelled' };
      kill();
      secrets.length = 0;
    },
  };
}

module.exports = { CLIS, startLogin, runCommand, findOnPath, signedInFrom, stripAnsi, findLink, findDeviceCode, asksForPaste };
