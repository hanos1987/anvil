#!/usr/bin/env node
'use strict';
// Test stand-in for one `codex exec --json` run of a Codex worker agent (server/agent-codex.js):
//   codex exec [resume] --json ... -m <slug> -c ... [-s workspace-write] [<thread id>] -- <prompt>
// It prints the JSONL events the real one prints and records every run (argv, cwd, the names of the env vars it got, CODEX_HOME,
// the thread it resumed, the prompt) into <HOME>/.anvil-codex-worker-fake/log.jsonl. The worker env is only PATH, HOME, CODEX_HOME
// and LANG, so the fake finds its log through HOME, which the test points at a temp folder.
// The prompt picks the behaviour: FAIL (turn.failed, exit 1), LIMIT (usage-limit error, exit 1), SLOW (starts, then waits until
// it is killed), CRASH (nothing on stdout, a line on stderr, exit 3), STDERR_LIMIT (nothing on stdout, a limit text on stderr,
// exit 1), RECONNECT (a reconnecting error event, then a normal reply). Anything else is a normal run that echoes the prompt.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const dash = args.indexOf('--');
const prompt = dash >= 0 ? args.slice(dash + 1).join(' ') : '';
const resume = args[1] === 'resume';
const thread = resume ? args[dash - 1] : crypto.randomUUID();

const dir = path.join(process.env.HOME || process.cwd(), '.anvil-codex-worker-fake');
fs.mkdirSync(dir, { recursive: true });
fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({
  pid: process.pid,
  cwd: process.cwd(),
  argv: args,
  prompt,
  resume,
  thread,
  envKeys: Object.keys(process.env).sort(),
  codexHome: process.env.CODEX_HOME || null,
})}\n`);

const out = (o) => fs.writeSync(1, `${JSON.stringify(o)}\n`);
const LIMIT_TEXT = "You've hit your usage limit. Try again in 3 hours 20 minutes.";

if (prompt === 'CRASH') {
  fs.writeSync(2, 'codex boom\n');
  process.exit(3);
}
if (prompt === 'STDERR_LIMIT') {
  fs.writeSync(2, `ERROR: ${LIMIT_TEXT}\n`);
  process.exit(1);
}
out({ type: 'thread.started', thread_id: thread });
out({ type: 'turn.started' });
if (prompt === 'FAIL' || prompt === 'LIMIT') {
  const text = prompt === 'LIMIT' ? LIMIT_TEXT : 'stream disconnected before completion';
  out({ type: 'error', message: text });
  out({ type: 'turn.failed', error: { message: text } });
  process.exit(1);
}
if (prompt === 'SLOW') {
  setInterval(() => {}, 1000);
} else {
  setTimeout(normal, 100);
}

function normal() {
  if (prompt === 'RECONNECT') out({ type: 'error', message: 'Reconnecting... 1/5' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'looking at it', phase: 'commentary' } });
  out({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: '/bin/bash -lc "echo hi > hello.txt"', aggregated_output: '', exit_code: null, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: '/bin/bash -lc "echo hi > hello.txt"', aggregated_output: '', exit_code: 0, status: 'completed' } });
  out({ type: 'item.started', item: { id: 'item_2', type: 'mcp_tool_call', server: 'codex', tool: 'list_mcp_resources', arguments: {}, status: 'in_progress' } });
  out({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: `codex did: ${prompt}`, phase: 'final_answer' } });
  out({ type: 'item.completed', item: { id: 'item_4', type: 'agent_message', text: 'a late commentary', phase: 'commentary' } });
  out({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
  process.exit(0);
}
