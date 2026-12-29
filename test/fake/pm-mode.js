'use strict';
// Fake `claude` in the PM's stream-json mode (SPEC section 6, first bullet). Tests only.
// Behaviour per stdin user message:
//   - starts with "SLOW " : waits 1.5 s before answering
//   - exactly "CRASH"     : exits with code 3 and answers nothing
//   - contains "QUIET"    : the reply starts with "[quiet] "
//   - contains "TOOL"     : first a list_projects tool call, then the reply
//   - contains "DOCCALL {json}": first a doc_update_block tool call with that JSON as its input, then the reply
// The reply is "PM heard: <message>", streamed in two text deltas first. A message with images (content array of
// blocks) adds " [N images]" after the text, so tests can see the image count.
// Every user line is appended to stdin.jsonl in the working directory, so tests can read what claude was sent.
// FAKE_PM_LATE_INIT=1: like the real CLI, print the system/init line only when the first message arrives.
// Every launch appends its argv to launches.jsonl in the working directory, so tests can check flags.
// Every launch also appends the ANVIL_TOKEN and ANVIL_URL it was started with to launch-env.jsonl.
// HOLD: the reply waits until a file named release exists in the working directory (tests hold a turn open this way).
// HANG: the reply never comes (the guest-turn watchdog test).
// DIENOW: the process exits while the message is answered (a crash during a turn).
// GTOOL <name>: a tool call with that name first, then the reply (tests of the guest-turn gate).
// LIMITERR: the turn fails with an error result that says the usage limit was reached (Claude's own wording).
// FAILERR: the turn fails with an error result that is not a limit.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

let started = false;

/** Write one stream-json line to stdout. */
function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Value that follows a flag in argv, or null. */
function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** Text of a user message: content may be a string or an array of blocks. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  return '';
}

/** How many image blocks a user message carries. A plain string carries none. */
function imageCount(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter((b) => b && b.type === 'image').length;
}

/** Resolves once the file release exists in the working directory. */
async function waitForRelease() {
  const file = path.join(process.cwd(), 'release');
  while (!fs.existsSync(file)) await sleep(20);
}

/** One streamed text delta. */
function delta(text) {
  return { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } };
}

/** Answer one user message the way claude does in stream-json mode. */
async function handle(line, sessionId, printInit) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || msg.type !== 'user') return;
  fs.appendFileSync(path.join(process.cwd(), 'stdin.jsonl'), `${line}\n`);
  printInit();
  const raw = msg.message && msg.message.content;
  const content = contentText(raw);
  const images = imageCount(raw);
  if (content === 'CRASH') process.exit(3);
  if (content.includes('DIENOW')) process.exit(3);
  if (content.startsWith('SLOW ')) await sleep(1500);
  if (content.includes('HANG')) await new Promise(() => {});
  if (content.includes('HOLD')) await waitForRelease();
  if (content.includes('LIMITERR')) {
    out({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 7200}`, session_id: sessionId });
    return;
  }
  if (content.includes('FAILERR')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', session_id: sessionId });
    return;
  }
  reply(content, sessionId, images);
}

/** Write the reply for one message: optional tool call, streamed text, final message, result. */
function reply(content, sessionId, images = 0) {
  const quiet = content.includes('QUIET');
  const pics = images > 0 ? ` [${images} image${images === 1 ? '' : 's'}]` : '';
  const text = `${quiet ? '[quiet] ' : ''}PM heard: ${content}${pics}`;
  if (content.includes('TOOL')) {
    out({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__anvil__list_projects', input: {} }] },
    });
  }
  const gtool = /GTOOL (\S+)/.exec(content);
  if (gtool) {
    out({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: gtool[1], input: {} }] },
    });
  }
  const docCall = /DOCCALL (\{.*\})/.exec(content);
  if (docCall) {
    out({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'mcp__anvil__doc_update_block', input: JSON.parse(docCall[1]) }] },
    });
  }
  const half = Math.ceil(text.length / 2);
  out({ type: 'stream_event', event: { type: 'message_start', message: { role: 'assistant' } } });
  out(delta(text.slice(0, half)));
  out(delta(text.slice(half)));
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sessionId });
}

/** Start one fake PM process. Runs once per process, even if called again. */
function run(argv) {
  if (started) return;
  started = true;
  fs.writeFileSync(path.join(process.cwd(), 'fake-pm.pid'), String(process.pid));
  fs.appendFileSync(path.join(process.cwd(), 'launches.jsonl'), `${JSON.stringify(argv)}\n`);
  fs.appendFileSync(path.join(process.cwd(), 'launch-env.jsonl'), `${JSON.stringify({ ANVIL_TOKEN: process.env.ANVIL_TOKEN || null, ANVIL_URL: process.env.ANVIL_URL || null })}\n`);
  const sessionId = flagValue(argv, '--resume') || crypto.randomUUID();
  const init = { type: 'system', subtype: 'init', session_id: sessionId, model: flagValue(argv, '--model') };
  let initPrinted = false;
  const printInit = () => {
    if (initPrinted) return;
    initPrinted = true;
    out(init);
  };
  if (process.env.FAKE_PM_LATE_INIT !== '1') printInit();

  // Messages are answered one at a time, in the order they arrived.
  let chain = Promise.resolve();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    chain = chain.then(() => handle(line, sessionId, printInit));
  });
  rl.on('close', () => {
    chain = chain.then(() => process.exit(0));
  });
}

module.exports = run;
run(process.argv);
