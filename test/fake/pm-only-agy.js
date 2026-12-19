#!/usr/bin/env node
'use strict';
// Test stand-in for one `agy -p` turn, as server/pm.js spawns it in agy mode:
//   agy -p <message> --output-format json --model <model> [--conversation <id>]
// It prints the one JSON object the real one prints when the turn is over ({conversation_id, status, response, ...}) and
// records every run (its argv, the conversation it resumed and the message) into the file ANVIL_AGY_LOG names, so a test
// can check what the PM passed and that the next turn resumes the same conversation.
//
// The reply depends on the mode in the JSON file ANVIL_AGY_MODE_FILE names, read at the start of each run. With no file,
// or no mode in it, the default is a SUCCESS reply that echoes the last paragraph of the message:
//   "error":   status FAILED with an empty response, exit 0.
//   "crash":   nothing on stdout, a message on stderr, exit 3.
//   "garbage": text that is not JSON, exit 0.
//   "hang":    never prints and never exits (the free limit ran out).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
let message;
let model = null;
let conversation = null;
// Go-style flag parsing (agy's own): the value after -p is taken as it is, even when it starts with "-".
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-p') message = args[++i];
  else if (args[i] === '--model') model = args[++i];
  else if (args[i] === '--conversation') conversation = args[++i] || null;
}
const kept = conversation || crypto.randomUUID();

/** The mode for this run: the JSON in ANVIL_AGY_MODE_FILE when that file exists and parses, else an empty mode (the default). */
function readMode() {
  const file = process.env.ANVIL_AGY_MODE_FILE;
  if (!file) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}
const mode = readMode();

if (process.env.ANVIL_AGY_LOG) {
  fs.mkdirSync(path.dirname(process.env.ANVIL_AGY_LOG), { recursive: true });
  fs.appendFileSync(process.env.ANVIL_AGY_LOG, `${JSON.stringify({ pid: process.pid, sessionId: kept, askedSession: conversation, model, message, argv: args })}\n`);
}

const text = String(message === undefined ? '' : message);
const last = text.trim().split('\n\n').pop().trim();
if (mode.mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode.mode === 'crash') {
  process.stderr.write(mode.stderr || 'agy: crashed\n');
  process.exitCode = 3;
} else if (mode.mode === 'garbage') {
  process.stdout.write('not json at all\n');
} else if (mode.mode === 'error') {
  process.stdout.write(`${JSON.stringify({
    conversation_id: kept, status: 'FAILED', response: '', duration_seconds: 0.1,
    ...(mode.error ? { error: mode.error } : {}),
  })}\n`);
} else {
  process.stdout.write(`${JSON.stringify({
    conversation_id: kept, status: 'SUCCESS', response: `agy reply: ${last}\n`, duration_seconds: 0.1,
    num_turns: mode.num_turns !== undefined ? mode.num_turns : 1,
    usage: mode.usage || { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })}\n`);
}
