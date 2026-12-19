#!/usr/bin/env node
'use strict';
// Test stand-in for one `opencode run` turn, as server/pm.js spawns it in opencode mode:
//   opencode run --format json -m <model> [-s <sessionID>] [-f <file>...] -- <message>
// It prints the same JSON events the real one does (step_start, text, tool_use, step_finish) and records every
// run (its argv, the session it continued and the message) into the file ANVIL_OC_LOG names, so a test can check
// what the PM actually passed and that the next turn continues the same session.
//
// The reply depends on the mode in the JSON file ANVIL_OC_MODE_FILE names, read at the start of each run (so a test
// can change it between runs). With no file, or no mode in it, the default is one step that ends with a stop:
//   "multistep": a tool call step (ends in tool-calls), a wait of stepMs, then the reply step (ends in stop).
//   "hang":      prints a first step, then never exits (the free limit ran out).
//   "error":     prints an error event (the free limit message) and exits 1.
//   "refused":   a tool call step that ends in tool-calls, then exit 0 with no stop step (a refused tool call).
//   "linger":    the default reply, then it never exits (its last step printed, the process is still up).
// stepMs is the wait for "multistep": the mode file's stepMs, else ANVIL_OC_STEP_MS, else 0.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
let sessionId = null;
let model = null;
const files = [];
let message;
for (let i = 0; i < args.length; i++) {
  // server/pm.js puts "--" right before the message, so the message may start with "-" or follow a -f list.
  if (args[i] === '--') {
    message = args[i + 1];
    break;
  }
  if (args[i] === '-s') sessionId = args[++i] || null;
  else if (args[i] === '-m') model = args[++i];
  else if (args[i] === '-f') files.push(args[++i]);
}
// Without "--" the message is the last argument, as before.
if (message === undefined) message = args[args.length - 1];
const kept = sessionId || `ses_fake-${Math.random().toString(16).slice(2, 8)}`;

/** The mode for this run: the JSON in ANVIL_OC_MODE_FILE when that file exists and parses, else an empty mode (the default). */
function readMode() {
  const file = process.env.ANVIL_OC_MODE_FILE;
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}
const mode = readMode();
const stepMs = Number(mode.stepMs !== undefined ? mode.stepMs : process.env.ANVIL_OC_STEP_MS) || 0;

// The log: one JSON line per run, so the test can check against argv and session ids.
if (process.env.ANVIL_OC_LOG) {
  fs.mkdirSync(path.dirname(process.env.ANVIL_OC_LOG), { recursive: true });
  fs.appendFileSync(process.env.ANVIL_OC_LOG, `${JSON.stringify({ pid: process.pid, sessionId: kept, askedSession: sessionId, model, files, message, argv: args, modelsFetchOff: process.env.OPENCODE_DISABLE_MODELS_FETCH || null })}\n`);
}

const line = (type, part) => process.stdout.write(`${JSON.stringify({ type, ...(part ? { part: { ...part } } : {}), sessionID: kept })}\n`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The one MCP tool call the fake makes (opencode drops the MCP prefix, so the tool is named anvil_list_projects).
const toolUse = () => line('tool_use', { type: 'tool', tool: 'anvil_list_projects', state: { type: 'completed', status: 'success', input: {} } });

async function main() {
  if (mode.mode === 'hang') {
    line('step_start', { type: 'step-start' });
    // Never exits: the test's watchdog (or a stop) has to end it.
    setInterval(() => {}, 1000);
    return;
  }
  if (mode.mode === 'error') {
    process.stdout.write(`${JSON.stringify({ type: 'error', sessionID: kept, error: { name: 'UnknownError', data: { message: 'Free usage limit reached' } } })}\n`);
    process.exitCode = 1;
    return;
  }
  line('step_start', { type: 'step-start' });
  if (mode.mode === 'refused') {
    toolUse();
    line('step_finish', { type: 'step-finish', reason: 'tool-calls' });
    return;
  }
  if (mode.mode === 'multistep') {
    toolUse();
    line('step_finish', { type: 'step-finish', reason: 'tool-calls' });
    await wait(stepMs);
    line('step_start', { type: 'step-start' });
    line('text', { id: 'p-text', text: `oc reply: ${message || '(silent)'}` });
    line('step_finish', { type: 'step-finish', reason: 'stop' });
    return;
  }
  // The default: one PM text reply and one MCP tool call, in one step.
  if (files.length > 0) line('text', { id: 'p-file', text: `[reads ${files.length} attached file(s)]` });
  toolUse();
  line('text', { id: 'p-text', text: `oc reply: ${message || '(silent)'}` });
  line('step_finish', { type: 'step-finish', reason: 'stop' });
  // "linger": the reply is complete, but the run never exits (the watchdog after the last step has to stop it).
  if (mode.mode === 'linger') setInterval(() => {}, 1000);
}

main();
