'use strict';
// Muse runs (models "muse/<id>", Meta's Muse CLI). Headless: one `muse exec --json` per run, for a PM turn or a worker agent's
// run. Anvil makes a session id for each conversation and passes it as --session-id on every run; Muse keeps the session in its
// own store, so a later run with the same id continues it. This file holds the parts that need no agent or PM state: the model
// check, env, argv, the temp folder rule, the prompt file and the reading of Muse's JSONL events. server/pm.js and
// server/agents.js own the processes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PM_MODELS } = require('./settings');
const { isLimitError } = require('./pm-failover');
const { MUSE_EFFORTS } = require('./effort');
const programs = require('./programs');

const MUSE_PREFIX = 'muse/';

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// The Muse model id: the id after the prefix.
const museSlug = (model) => String(model || '').slice(MUSE_PREFIX.length);

// A muse model must be muse/<id> and one of the Muse ids Anvil lists (a 400 otherwise).
function checkModel(model) {
  if (!museSlug(model)) throw fail(400, 'muse model name is empty');
  if (!PM_MODELS.includes(model)) throw fail(400, `unknown muse model: ${model}`);
}

// The folder Muse uses as its TMPDIR. Muse refuses a TMPDIR inside the workspace (a project or the PM's folder), so this is
// made once per server under the system temp folder, which no project folder is. It is made again if the system clears it.
let tmpDir = null;
function museTmpDir() {
  if (!tmpDir || !fs.existsSync(tmpDir)) tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-muse-'));
  return tmpDir;
}

// The env a Muse run gets: only what the CLI needs, never the server's own env. HOME is the real home (Muse keeps its login
// there). META_API_KEY is passed only when the server has one, since Muse takes that key over its login. MUSE_CONTRIBUTOR_MODE
// (0 in deploy/anvil.service: Meta may not train on the prompts and code) is passed on as it is set.
function museEnv() {
  return {
    ...programs.baseEnv(),
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || os.homedir(),
    LANG: process.env.LANG || 'C.UTF-8',
    TMPDIR: museTmpDir(),
    ...(process.env.META_API_KEY ? { META_API_KEY: process.env.META_API_KEY } : {}),
    ...(process.env.MUSE_CONTRIBUTOR_MODE ? { MUSE_CONTRIBUTOR_MODE: process.env.MUSE_CONTRIBUTOR_MODE } : {}),
  };
}

// A new conversation's id for Muse's --session-id.
const newSessionId = () => crypto.randomUUID();

// Writes a PM prompt to a new private file (mode 0600) in the temp folder, outside every working folder. Returns its path; the
// caller removes it with removeFile when the run ends.
function writePromptFile(text) {
  const file = path.join(museTmpDir(), `prompt-${crypto.randomBytes(8).toString('hex')}.txt`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

/**
 * Argv after the program for one Muse run. opts.sessionId: the conversation's id. opts.model: "muse/<id>" (no --model when it is
 * not given). opts.effort: one of MUSE_EFFORTS, else Muse's own default. The prompt is a --prompt-file (opts.promptFile, the PM's
 * long prompt) or the text after "--" (a worker's task). Approval is never asked: a headless run has no one to answer. The PM also
 * gets no shell, no workspace writes and no web tools, and only the Anvil MCP server (opts.pm.bridge: bin/anvil-mcp-codex.js, which
 * reads its token from mcp.json itself; the bridge folder comes in as ANVIL_HOME, never the token). The owner's personal rules
 * and skills stay out of every run.
 */
function museArgs(opts) {
  const o = opts || {};
  // The switches (server/permissions.js, opts.perms) for a worker: a headless run has no one to answer, so approval is never asked
  // (runCommands ask keeps the shell inside Muse's sandbox, which is on by default); off turns the shell off; internet off turns
  // the web tools off. Without perms, or with all on, the flags are the same as before.
  const p = o.perms && !o.pm ? o.perms : null;
  const approval = 'never';
  const args = [
    'exec', '--json', '--approval-mode', approval, '--disable-request-user-input', '--no-foreign-personal-context',
    '--session-id', String(o.sessionId),
  ];
  const slug = museSlug(o.model);
  if (slug) args.push('--model', slug);
  if (MUSE_EFFORTS.includes(o.effort)) args.push('--reasoning-effort', o.effort);
  if (p && p.runCommands === 'off') args.push('--disable-shell');
  if (p && !p.internet) args.push('--disable-web-tools');
  if (o.pm) {
    args.push(
      '--disable-shell', '--disable-write', '--disable-web-tools',
      '-c', 'mcpServers.anvil.command="node"',
      '-c', `mcpServers.anvil.args=[${JSON.stringify(o.pm.bridge)}]`,
      '-c', 'mcpServers.anvil.env.ANVIL_HOME="${ANVIL_HOME}"',
    );
  }
  if (o.promptFile) args.push('--prompt-file', o.promptFile);
  else args.push('--', String(o.prompt || ''));
  return args;
}

/**
 * What one Muse JSONL event means for a run, or null. Kinds: text (a piece of the answer), done (the run completed; text is the
 * whole answer), failed (text: the reason). A run ends with a run.terminal.* event; anything but "completed" is a failure.
 */
function readEvent(ev) {
  if (!ev || typeof ev !== 'object' || typeof ev.payload_type !== 'string') return null;
  const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
  if (ev.payload_type === 'run.output.delta') return typeof p.text === 'string' ? { kind: 'text', text: p.text } : null;
  if (ev.payload_type.startsWith('run.terminal.')) {
    const text = typeof p.text === 'string' ? p.text.trim() : '';
    if (p.terminal === 'completed') return { kind: 'done', text };
    return { kind: 'failed', text: String(p.reason || text || p.terminal || 'muse failed') };
  }
  return null;
}

// A failure text the PM can tell is a usage limit: the Muse text, led by "usage limit" when it is limit-like.
function failText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim() || 'muse failed';
  return isLimitError(t) && !/usage limit/i.test(t) ? `Muse usage limit reached: ${t}` : t;
}

// Readable lines of one Muse event for read_agent: the answer when the run completes, nothing for the other events. null when
// it is not a Muse event.
function humanLines(ev) {
  if (!ev || typeof ev !== 'object' || typeof ev.payload_type !== 'string') return null;
  const e = readEvent(ev);
  return e && e.kind === 'done' && e.text ? e.text.split('\n') : [];
}

module.exports = { MUSE_PREFIX, checkModel, museEnv, museTmpDir, newSessionId, writePromptFile, removeFile, museArgs, readEvent, failText, humanLines };
