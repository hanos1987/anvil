'use strict';
// The login tab of the first run. A click on a name in the list opens a normal terminal tab that runs bin/anvil-connect, which
// installs the CLI when it is missing and signs in. The script says how far it is in a small report file ({ stage, reason }),
// written with report() and read here. The page asks status() once a second for the bar above the terminal. When the script says
// done, the server asks the CLI itself before it believes it, then reads the models. Nothing the user types in the tab is read.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store');
const { CARRIERS } = require('./carrier-defs');

const SCRIPT = path.join(__dirname, '..', 'bin', 'anvil-connect');
const STAGES = ['installing', 'login', 'checking', 'done', 'failed'];

// Why an attempt failed, in words for the terminal and the bar. The report file holds the key, never a text.
const REASONS = {
  'no-installer': (def, tool) => (process.platform === 'win32'
    ? 'The install needs Windows PowerShell, which was not found on this computer.'
    : `The install needs ${tool}, which is not on this computer. On Ubuntu or Debian: sudo apt install ${tool}`),
  'install-failed': (def) => `${def.name} was not installed. The terminal says why.`,
  'not-found': (def) => `The install ended, but the program ${def.bin} was not found.`,
  'login-failed': () => 'The sign-in did not finish. The terminal says why.',
  'not-signed-in': (def) => `${def.name} says it is not signed in.`,
  'server-check': (def) => `The terminal says signed in, but ${def.name} tells Anvil it is not.`,
  cancelled: () => 'It was cancelled.',
};
const reasonText = (id, reason) => (Object.hasOwn(REASONS, reason) ? REASONS[reason](CARRIERS[id], CARRIERS[id].install.split(' ')[0]) : 'It did not finish. The terminal says why.');

/** Writes the script's report. No file: the script was started by hand, so nobody reads it. */
function report(file, stage, reason) {
  if (file) store.writeJson(file, reason ? { stage, reason } : { stage });
}

/** The script's last report, or { stage: 'starting' } while there is none (or it cannot be read). */
function readReport(file) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (r && STAGES.includes(r.stage)) return { stage: r.stage, reason: typeof r.reason === 'string' ? r.reason : '' };
  } catch {
    // nothing written yet
  }
  return { stage: 'starting', reason: '' };
}

/**
 * The login tabs, at most one for each carrier. ctx needs agents.openShell, agents.remove, tmux and config.home. opts: check
 * (async (id) => { installed, connected }, asked of the CLI now), readModels (async (id) => its model list is read again).
 * Returns { start, status, stop }.
 */
function create(ctx, opts) {
  const dir = ctx.config && ctx.config.home ? path.join(ctx.config.home, 'sign-in-tabs') : null;
  const runs = new Map(); // carrier -> { agentId, session, file, installOnly, finishing, result }
  const starting = new Map(); // carrier -> the start going on, so a double click opens one tab
  // Reports left by a server that stopped in the middle of a login.
  if (dir) fs.rmSync(dir, { recursive: true, force: true });

  const drop = (file) => fs.rmSync(file, { force: true });

  /** Closes the carrier's login tab and what runs in it. */
  async function stop(id) {
    const run = runs.get(id);
    if (!run) return;
    runs.delete(id);
    // The tab may be gone already: the owner can remove it by hand.
    await ctx.agents.remove(run.agentId).catch(() => {});
    drop(run.file);
  }

  async function open(id, { again, installOnly }) {
    if (!dir || !ctx.agents || typeof ctx.agents.openShell !== 'function') throw Object.assign(new Error('terminal tabs are not available on this server'), { status: 501 });
    await stop(id);
    const file = path.join(dir, `${id}-${crypto.randomBytes(8).toString('hex')}.json`);
    const argv = [process.execPath, SCRIPT, id, '--report', file, ...(again ? ['--again'] : []), ...(installOnly ? ['--install-only'] : [])];
    const agent = await ctx.agents.openShell({ name: `${CARRIERS[id].name} sign-in`, argv, cwd: os.homedir() });
    runs.set(id, { agentId: agent.id, session: agent.tmuxSession, file, installOnly, finishing: false, result: null });
    return { agentId: agent.id };
  }

  /** Opens the login tab. again: sign in even when signed in already. installOnly: stop once the CLI is there. */
  function start(id, options) {
    if (!starting.has(id)) starting.set(id, open(id, options).finally(() => starting.delete(id)));
    return starting.get(id);
  }

  // The script says done: the CLI is asked from here too, then its models are read.
  async function finish(id, run) {
    const def = CARRIERS[id];
    const now = await opts.check(id);
    if (run.installOnly) {
      run.result = now.installed ? { stage: 'done', message: `${def.name} is installed.` } : { stage: 'failed', message: reasonText(id, 'not-found') };
      return;
    }
    if (!now.connected) {
      run.result = { stage: 'failed', message: reasonText(id, 'server-check') };
      return;
    }
    await opts.readModels(id);
    run.result = { stage: 'done', message: `Signed in to ${def.name}.` };
  }

  /** How far the login tab is: { stage, message, agentId }. stage is one of STAGES, 'starting', 'models' or 'closed'. */
  async function status(id) {
    const run = runs.get(id);
    if (!run) throw Object.assign(new Error('that sign-in is no longer running'), { status: 404 });
    const { name } = CARRIERS[id];
    const say = (stage, message) => ({ stage, message, agentId: run.agentId });
    const { stage, reason } = readReport(run.file);
    if (stage === 'done') {
      if (!run.finishing) {
        run.finishing = true;
        finish(id, run).catch((err) => {
          run.result = { stage: 'failed', message: `Anvil could not finish: ${err.message}` };
        });
      }
      if (run.result) return say(run.result.stage, run.result.message);
      return say('models', run.installOnly ? `Checking that ${name} is installed...` : `Signed in to ${name}. Reading its list of models...`);
    }
    if (!(await ctx.tmux.hasSession(run.session))) return say('closed', 'The terminal was closed before the sign-in finished.');
    if (stage === 'failed') return say(stage, reasonText(id, reason));
    if (stage === 'installing') return say(stage, `Installing ${name}...`);
    if (stage === 'login') return say(stage, `Sign in to ${name} in the terminal below. Anvil goes on by itself when you are done.`);
    return say(stage, stage === 'checking' ? 'Checking the sign-in...' : `Opening ${name}...`);
  }

  return { start, status, stop };
}

module.exports = { create, report, reasonText };
