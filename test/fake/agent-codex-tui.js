#!/usr/bin/env node
'use strict';
// Test stand-in for the interactive `codex` TUI of a HEADED Codex agent (server/agents.js, server/agent-codex.js), run in tmux:
//   codex --dangerously-bypass-hook-trust -s workspace-write -a on-request -m <slug> -c ... -c 'hooks.<Event>=[...]' [--] [<task>]
// Like the real one it draws a "›" prompt (no input box between rules), and it runs the hook command from each `hooks.<Event>` override
// in its argv (through `sh -c`, with its own env, the way Codex does), feeding the hook the JSON Codex would: session_id,
// transcript_path, cwd, hook_event_name and the event's own fields. So the backend sees real posts from bin/anvil-hook.
// Every launch is logged (argv, cwd, the full env, the hook commands) as one JSON line to <CODEX_HOME>/fake-tui-log.jsonl.
// The task picks the scenario, and anything typed later is a new prompt:
//   PLAIN...    UserPromptSubmit, Stop with the last message "codex tui did: <task>"
//   APPROVE...  UserPromptSubmit, PermissionRequest (a long command when the task has LONG), then waits for a key: y or p runs it
//               (PostToolUse, a pause, Stop), Escape denies it (Interrupt only)
//   NULLSTOP... Stop with last_assistant_message null and a rollout file under CODEX_HOME holding the answer
//   NULLKEEP... Stop with last_assistant_message null and no transcript at all
//   otherwise   the same as PLAIN
// Typed text: "/quit" runs SessionEnd and exits; any other text is a prompt, answered "codex tui reply: <text>".
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const hooks = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '-c') continue;
  const m = /^hooks\.(\w+)=\[\{hooks=\[\{type="command",command="(.*)"\}\]\}\]$/.exec(args[i + 1] || '');
  if (m) hooks[m[1]] = JSON.parse(`"${m[2]}"`);
}
// The task is what follows the last `-c <value>` pair, after an optional `--`.
const afterFlags = args.slice(args.lastIndexOf('-c') + 2).filter((a) => a !== '--');
const task = afterFlags.join(' ');

const codexHome = process.env.CODEX_HOME || process.cwd();
fs.mkdirSync(codexHome, { recursive: true });
fs.appendFileSync(path.join(codexHome, 'fake-tui-log.jsonl'), `${JSON.stringify({
  pid: process.pid, cwd: process.cwd(), argv: args, task, env: process.env, hooks,
})}\n`);

const sessionId = `codex-sess-${process.pid}`;
const rollout = path.join(codexHome, 'sessions', `rollout-${process.pid}.jsonl`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs the hook command for one event with the payload on stdin and this process's own env.
function hook(event, extra = {}) {
  const command = hooks[event];
  if (!command) return;
  const payload = { session_id: sessionId, transcript_path: rollout, cwd: process.cwd(), hook_event_name: event, model: 'gpt-6.2-astra', permission_mode: 'default', ...extra };
  const node = /^node "([^"]+)" (\w+)$/.exec(command);
  spawnSync(node ? process.execPath : '/bin/sh', node ? node.slice(1) : ['-c', command], { input: JSON.stringify(payload), env: process.env, timeout: 8000 });
}

const lines = [`OpenAI Codex (fake) cwd=${process.cwd()}`];
function draw() {
  fs.writeSync(1, `\x1b[H${[...lines.slice(-30), '', '› ', '  ? for shortcuts'].map((r) => `${r}\x1b[K`).join('\n')}\x1b[J`);
}

let waitingKey = null; // set while an approval prompt is up
let busy = false;

async function turn(text) {
  busy = true;
  hook('UserPromptSubmit', { turn_id: 't1', prompt: text });
  lines.push(`› ${text}`);
  draw();
  await sleep(250);
  if (text.startsWith('APPROVE')) {
    const command = text.includes('LONG') ? `echo ${'x'.repeat(900)}` : 'curl -sI https://example.com';
    hook('PermissionRequest', { turn_id: 't1', tool_name: 'Bash', tool_input: { command, description: 'Allow the requested curl command to access example.com once?' } });
    lines.push('Would you like to run the following command?', `$ ${command}`, '› 1. Yes, proceed (y)', "  2. Yes, and don't ask again (p)", '  3. No, and tell Codex what to do differently (esc)');
    draw();
    const key = await new Promise((resolve) => { waitingKey = resolve; });
    waitingKey = null;
    if (key === 'esc') {
      hook('Interrupt', { turn_id: 't1' });
      lines.push('■ Conversation interrupted');
      draw();
      busy = false;
      return;
    }
    hook('PostToolUse', { turn_id: 't1', tool_name: 'Bash', tool_input: { command }, tool_response: 'HTTP/2 200', tool_use_id: 'call1' });
    await sleep(500);
  }
  let said = text.startsWith('NULL') ? null : `codex tui ${task === text ? 'did' : 'reply'}: ${text}`;
  if (text.startsWith('NULLSTOP')) {
    fs.mkdirSync(path.dirname(rollout), { recursive: true });
    const msg = { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `from the rollout: ${text}` }], phase: 'final_answer' } };
    fs.writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: {} })}\n${JSON.stringify(msg)}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } })}\n`);
  }
  if (said) lines.push(said);
  hook('Stop', { turn_id: 't1', stop_hook_active: false, last_assistant_message: said, transcript_path: text.startsWith('NULLKEEP') ? null : rollout });
  draw();
  busy = false;
}

let typed = '';
let inbuf = '';
function onData(chunk) {
  inbuf += String(chunk);
  // A bracketed paste arrives as ESC[200~ text ESC[201~; Enter is \r.
  for (;;) {
    const start = inbuf.indexOf('\x1b[200~');
    const end = inbuf.indexOf('\x1b[201~');
    if (start >= 0 && end > start) {
      typed += inbuf.slice(start + 6, end).replace(/\r\n?/g, ' ');
      inbuf = inbuf.slice(0, start) + inbuf.slice(end + 6);
      continue;
    }
    break;
  }
  if (inbuf.includes('\x1b[200~')) return; // paste not finished
  const rest = inbuf;
  inbuf = '';
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (waitingKey) {
      if (ch === 'y' || ch === 'p') waitingKey(ch);
      else if (ch === '\x1b') waitingKey('esc');
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      const text = typed.trim();
      typed = '';
      if (text === '/quit') {
        hook('SessionEnd', { reason: 'other' });
        process.exit(0);
      }
      if (text && !busy) turn(text);
    } else if (ch >= ' ') {
      typed += ch;
    }
  }
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
fs.writeSync(1, '\x1b[?2004h');
process.stdin.on('data', onData);
draw();
hook('SessionStart', { source: 'startup' });
if (task) turn(task);
