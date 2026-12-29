'use strict';
// Runs a carrier's CLI for the first run: finds it on PATH, runs its status and other short commands, and reads "signed in" from
// the CLI's own answer. Used by the server (server/setup.js) and by the login tab's script (bin/anvil-connect). Credential files
// are never read here: only the CLI's own output and exit codes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CARRIERS } = require('./carrier-defs');

const MAX_OUTPUT = 4000; // characters of CLI output kept (the newest ones), unless the caller asks for more

// ANSI escape sequences (colours, cursor moves, titles), and the control characters that are not line breaks or tabs.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const NOT_SIGNED_RE = /not (?:logged|signed) in|not authenticated|logged out|no credentials|not logged|sign in required|login required|\b0 credentials|"?logged_?in"?\s*:\s*false/i;

/** Removes the ANSI escape sequences and the control characters (line breaks and tabs stay). */
function stripAnsi(text) {
  return String(text).replace(ANSI_RE, '').replace(/\r/g, '').replace(CONTROL_RE, '');
}

/** True when a status run ({ code, output }) says signed in: exit 0 and no "not signed in" words in its output. */
function signedInFrom(run) {
  return !!run && run.code === 0 && !NOT_SIGNED_RE.test(String(run.output || ''));
}

/**
 * Adds the folder the vendors' installers use (~/.local/bin) to the end of env.PATH when it is not there. Done before anything is
 * looked up, so a CLI installed while Anvil runs is found without a restart.
 */
function addUserBin(env = process.env) {
  const dir = path.join(os.homedir(), '.local', 'bin');
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  if (!dirs.includes(dir)) env.PATH = [...dirs, dir].join(path.delimiter);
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
 * capture (keep the output, newest maxOutput characters, ANSI removed), stdoutOnly (leave stderr out of the output). Resolves
 * { code, output }; a command that cannot start gives code 127. Never rejects.
 */
function runCommand(argv, opts = {}) {
  return new Promise((resolve) => {
    const capture = opts.capture === true && opts.input === undefined;
    const maxOutput = opts.maxOutput || MAX_OUTPUT;
    const withErr = capture && opts.stdoutOnly !== true;
    let out = '';
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        env: opts.env || process.env,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', capture ? 'pipe' : 'ignore', withErr ? 'pipe' : 'ignore'],
        windowsHide: true,
      });
    } catch {
      resolve({ code: 127, output: '' });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs || 20000);
    const add = (d) => {
      out += d;
      if (out.length > maxOutput) out = out.slice(-maxOutput);
    };
    for (const stream of [capture && child.stdout, withErr && child.stderr]) if (stream) stream.setEncoding('utf8').on('data', add);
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

/** Whether the carrier's CLI says it is signed in now, from its own status command. */
async function isSignedIn(id) {
  return signedInFrom(await runCommand(CARRIERS[id].status, { timeoutMs: 20000, capture: true }));
}

module.exports = { runCommand, findOnPath, addUserBin, isSignedIn, signedInFrom, stripAnsi };
