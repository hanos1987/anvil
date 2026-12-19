#!/usr/bin/env node
'use strict';
// Test stand-in for one `muse exec --json` run, as server/agent-muse.js and server/pm.js spawn it:
//   muse exec --json --approval-mode never ... --session-id <id> [--model <id>] [--reasoning-effort <e>] [-c KEY=VALUE]...
//     (--prompt-file <file> | -- <prompt>)
// It prints the JSONL events the real CLI prints for a run (a session link, a text delta, and the terminal event with the
// whole answer), in the same record shape. Like the real CLI it refuses a TMPDIR inside its working folder. Every run is
// recorded (argv, session id, prompt, cwd, TMPDIR, the env names it got, whether its prompt file was there) into
// <HOME>/.anvil-muse-fake/log.jsonl, so a test can check what Anvil passed. The fake finds its files through HOME.
//
// The reply depends on the mode in <HOME>/.anvil-muse-fake/mode.json (a JSON string), read at the start of each run. With no file the
// reply echoes the last paragraph of the prompt ("muse reply: ..."). Modes:
//   "fail":   a run.terminal.failed event with a reason, exit 1.
//   "limit":  nothing on stdout, a usage-limit text on stderr, exit 1.
//   "crash":  nothing on stdout, exit 3.
//   "hang":   never prints and never exits.
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = process.env.HOME || os.homedir();
const dir = path.join(home, '.anvil-muse-fake');
const logFile = path.join(dir, 'log.jsonl');
const modeFile = path.join(dir, 'mode.json');
fs.mkdirSync(dir, { recursive: true });

const argv = process.argv.slice(2);
function valueOf(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
}
const dash = argv.indexOf('--');
const head = dash >= 0 ? argv.slice(0, dash) : argv;
const promptFile = valueOf('--prompt-file');
const cfg = argv.flatMap((a, i) => (a === '-c' ? [argv[i + 1]] : []));

if (head[0] !== 'exec') {
  process.stderr.write('fake muse: only exec is faked\n');
  process.exit(2);
}

const tmp = process.env.TMPDIR || '';
const cwd = process.cwd();
if (!tmp || (tmp + path.sep).startsWith(cwd + path.sep) || tmp === cwd) {
  process.stderr.write('runtime host failed to start: TMPDIR produced a root inside the configured workspace or repository\n');
  process.exit(2);
}

const prompt = promptFile ? fs.readFileSync(promptFile, 'utf8') : (dash >= 0 ? argv.slice(dash + 1).join(' ') : '');
const sessionId = valueOf('--session-id');
const promptFileWasThere = !!promptFile && fs.existsSync(promptFile);

let mode = null;
try {
  mode = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
} catch {
  mode = null;
}

fs.appendFileSync(logFile, `${JSON.stringify({
  argv,
  sessionId,
  model: valueOf('--model'),
  effort: valueOf('--reasoning-effort'),
  prompt,
  promptFile,
  promptFileWasThere,
  cwd,
  tmp,
  env: Object.keys(process.env).filter((k) => /^(PATH|HOME|LANG|TMPDIR|META_API_KEY|ANVIL_)/.test(k)).sort(),
  cfg,
})}\n`);

if (mode === 'hang') {
  setInterval(() => {}, 1000);
  return;
}
if (mode === 'crash') process.exit(3);
if (mode === 'limit') {
  process.stderr.write('Error: usage limit reached for this plan\n');
  process.exit(1);
}

const lastParagraph = prompt.trim().split(/\n\s*\n/).pop();
const reply = `muse reply: ${lastParagraph}`;
const record = (payloadType, payload, stream = 'run') => ({
  schema_version: 1,
  stream: { kind: 'session', id: sessionId },
  record_type: 'event',
  durability: 'durable',
  payload_type: payloadType,
  payload_schema_version: 1,
  payload: { run_stream: { kind: stream }, ...payload },
});
const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

out(record('session.run.linked', { kind: 'session_run_linked' }));
if (mode === 'fail') {
  out(record('run.terminal.failed', { kind: 'run_terminal', terminal: 'failed', text: '', reason: 'the model refused the request' }));
  process.exit(1);
}
const half = Math.ceil(reply.length / 2);
out(record('run.output.delta', { kind: 'run_output_delta', text: reply.slice(0, half) }));
out(record('run.output.delta', { kind: 'run_output_delta', text: reply.slice(half) }));
out(record('run.terminal.completed', { kind: 'run_terminal', terminal: 'completed', text: reply, reason: null }));
