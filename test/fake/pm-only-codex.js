#!/usr/bin/env node
'use strict';
// Test stand-in for one `codex exec --json` turn, as server/pm.js spawns it in codex mode:
//   codex exec [resume] --json ... -m <slug> -c ... [<thread id>] [-i <image>] -- <message>
// It prints the JSONL events the real one prints (thread.started, item.started/completed, turn.completed) and records every
// run (argv, the env it got, its cwd, the thread it resumed, the prompt) into <HOME>/.anvil-codex-fake/log.jsonl, so a test can
// check what the PM passed: the resume form, no token, and the working folder. The PM gives Codex a small env (PATH, HOME,
// CODEX_HOME, LANG), so the fake finds its files through HOME, which a test points at a temp folder.
//
// The reply depends on the mode in the JSON file <HOME>/.anvil-codex-fake/mode.json, read at the start of each run. With no file the
// default is a reply that echoes the last paragraph of the message ("codex reply: ...") after one Anvil tool call when the
// message contains TOOL:
//   "limit":  an error event and turn.failed with a usage-limit text, exit 1.
//   "fail":   turn.failed with a plain error text, exit 1.
//   "stderr-limit": nothing on stdout, a usage-limit text on stderr, exit 1.
//   "crash":  nothing on stdout, exit 3.
//   "hang":   never prints and never exits.
//   "slow":   the normal reply, 700 ms late.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const message = dash >= 0 ? argv.slice(dash + 1).join(' ') : '';
const head = dash >= 0 ? argv.slice(0, dash) : argv;
const resume = head[1] === 'resume';
let model = null;
const images = [];
let asked = null;
for (let i = 0; i < head.length; i++) {
  if (head[i] === '-m') model = head[++i];
  else if (head[i] === '-c' || head[i] === '--disable' || head[i] === '-s') i++;
  else if (head[i] === '-i') images.push(head[++i]);
  else if (resume && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(head[i])) asked = head[i];
}
const thread = asked || crypto.randomUUID();

const dir = path.join(process.env.HOME || '/tmp', '.anvil-codex-fake');
function readMode() {
  const file = path.join(dir, 'mode.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}
const mode = readMode();

{
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({
    pid: process.pid, threadId: thread, askedThread: asked, resume, model, images, message, argv, env: process.env, cwd: process.cwd(),
  })}\n`);
}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const last = message.trim().split('\n\n').pop().trim();

if (mode.mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (mode.mode === 'crash') {
  process.exitCode = 3;
} else if (mode.mode === 'stderr-limit') {
  process.stderr.write("ERROR: You've hit your usage limit. Try again in 3 hours.\n");
  process.exitCode = 1;
} else if (mode.mode === 'limit' || mode.mode === 'fail') {
  out({ type: 'thread.started', thread_id: thread });
  out({ type: 'turn.started' });
  const text = mode.mode === 'limit' ? "You've hit your usage limit. Try again in 3 hours 20 minutes." : 'stream disconnected before completion';
  out({ type: 'error', message: text });
  out({ type: 'turn.failed', error: { message: text } });
  process.exitCode = 1;
} else {
  setTimeout(normal, mode.mode === 'slow' ? 700 : 0);
}

function normal() {
  out({ type: 'thread.started', thread_id: thread });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'thinking about it', phase: 'commentary' } });
  if (message.includes('TOOL')) {
    out({ type: 'item.started', item: { id: 'item_1', type: 'mcp_tool_call', server: 'anvil', tool: 'list_projects', arguments: {}, result: null, error: null, status: 'in_progress' } });
    out({ type: 'item.completed', item: { id: 'item_1', type: 'mcp_tool_call', server: 'anvil', tool: 'list_projects', arguments: {}, result: { content: [{ type: 'text', text: 'No projects.' }] }, error: null, status: 'completed' } });
  }
  out({ type: 'item.started', item: { id: 'item_2', type: 'mcp_tool_call', server: 'codex', tool: 'list_mcp_resources', arguments: {}, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: `codex reply: ${last}`, phase: 'final_answer' } });
  out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
}
