#!/usr/bin/env node
'use strict';
// Test stand-in for Antigravity CLI (agy) worker agents: supports both headless (-p <task> --output-format stream-json)
// and headed (tmux interactive TUI with '>' prompt box and accept-edits placeholder). Logs every launch (argv, cwd,
// relevant env vars, and parsed --settings file) to ANVIL_FAKE_AGY_LOG so tests can verify flags and isolation.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-p' || a === '--print' || a === '--prompt') opts.print = args[++i];
  else if (a === '-i' || a === '--prompt-interactive') opts.initial = args[++i];
  else if (a === '--output-format') opts.outputFormat = args[++i];
  else if (a === '--model') opts.model = args[++i];
  else if (a === '--mode') opts.mode = args[++i];
  else if (a === '--settings') opts.settings = args[++i];
  else if (a === '--conversation' || a === '-r' || a === '--resume') opts.conversation = args[++i];
}

let settings = null;
if (opts.settings) {
  try {
    settings = opts.settings.trim().startsWith('{')
      ? JSON.parse(opts.settings)
      : JSON.parse(fs.readFileSync(opts.settings, 'utf8'));
  } catch {
    settings = null;
  }
}

const sessionId = opts.conversation || crypto.randomUUID();
const logFile = process.env.ANVIL_FAKE_AGY_LOG || path.join(process.cwd(), '.fake-agy-log.jsonl');
fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.appendFileSync(logFile, `${JSON.stringify({
  pid: process.pid,
  cwd: process.cwd(),
  argv: args,
  opts,
  settings,
  sessionId,
  env: {
    ANVIL_AGENT_ID: process.env.ANVIL_AGENT_ID,
    ANVIL_NO_MCP: process.env.ANVIL_NO_MCP,
    ANVIL_TOKEN: process.env.ANVIL_TOKEN,
    ANVIL_URL: process.env.ANVIL_URL,
    ANVIL_HOME: process.env.ANVIL_HOME,
  },
})}\n`);

function out(line) {
  fs.writeSync(1, `${JSON.stringify(line)}\n`);
}

function headless() {
  const task = String(opts.print === undefined ? '' : opts.print);
  out({
    event: 'init',
    conversation_id: sessionId,
    init: { model: opts.model, cwd: process.cwd(), permission_mode: settings && settings.toolPermission },
  });
  out({
    event: 'step_update',
    step_update: { conversation_id: sessionId, step_index: 0, state: 'DONE', step_type: 'user_input' },
  });
  if (task === 'CRASH') {
    fs.writeSync(2, 'agy boom\n');
    process.exit(2);
  }
  if (task === 'FAIL_RESULT') {
    out({
      event: 'result',
      result: { conversation_id: sessionId, status: 'FAILED', response: '', error: 'quota exhausted' },
    });
    process.exit(0);
  }
  if (task === 'QUOTA_429') {
    out({
      event: 'result',
      result: {
        conversation_id: sessionId,
        status: 'FAILED',
        response: '',
        error: 'HTTP 429 RESOURCE_EXHAUSTED: Your quota will reset after 2h15m',
      },
    });
    process.exit(0);
  }
  if (task === 'ERROR_EVENT') {
    out({ event: 'error', error: { message: 'stream exploded' } });
    process.exit(1);
  }
  setTimeout(() => {
    out({
      event: 'step_update',
      step_update: {
        conversation_id: sessionId, step_index: 1, state: 'ACTIVE', step_type: 'tool',
        tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo ok' } },
      },
    });
    out({
      event: 'step_update',
      step_update: {
        conversation_id: sessionId, step_index: 1, state: 'DONE', step_type: 'tool',
        tool_name: 'run_command', tool_info: { name: 'run_command', output: 'ok\n' },
      },
    });
    const reply = `agy did: ${task}`;
    const mid = Math.max(1, Math.floor(reply.length / 2));
    out({
      event: 'step_update',
      step_update: { conversation_id: sessionId, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: reply.slice(0, mid) },
    });
    out({
      event: 'step_update',
      step_update: { conversation_id: sessionId, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: `${reply.slice(mid)}\n` },
    });
    out({
      event: 'result',
      result: {
        conversation_id: sessionId, status: 'SUCCESS', response: `${reply}\n`, duration_seconds: 0.2, num_turns: 1,
        usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
      },
    });
    process.exit(0);
  }, 150);
}

// Interactive TUI mode (in tmux): draws agy's '>' input box between two rules, with the accept-edits hint when empty.
function interactive() {
  const START = '\x1b[200~';
  const END = '\x1b[201~';
  const RULE = '─'.repeat(80);
  const HINT = 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)';
  const history = [`Antigravity CLI fake (${opts.model || 'unknown'})`];
  if (opts.conversation) history.push(`resumed conversation: ${opts.conversation}`);
  let input = '';
  let inbuf = '';
  let pasting = false;

  function draw() {
    const shown = input || HINT;
    const rows = [
      ...history.slice(-18),
      '',
      RULE,
      `> ${shown}`,
      RULE,
      `? for shortcuts   ${opts.mode || 'default'} · ${opts.model || ''}`,
    ];
    fs.writeSync(1, `\x1b[H${rows.map((r) => `${r}\x1b[K`).join('\n')}\x1b[J`);
  }

  function submit(text) {
    const clean = text.trim();
    if (!clean) return;
    if (clean === '/exit') process.exit(0);
    history.push(`> ${clean}`);
    history.push(`agy tui reply: ${clean}`);
    draw();
  }

  function onKeys(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (ch === '\x1b') {
        const esc = /^\x1b(\[[0-9;?]*[@-~]|O[@-~])/.exec(chunk.slice(i));
        i += esc ? esc[0].length - 1 : 0;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        const text = input;
        input = '';
        submit(text);
      } else if (ch === '\x7f' || ch === '\b') {
        input = input.slice(0, -1);
      } else if (ch >= ' ') {
        input += ch;
      }
    }
    draw();
  }

  function onData(chunk) {
    inbuf += String(chunk);
    for (;;) {
      if (pasting) {
        const end = inbuf.indexOf(END);
        if (end < 0) return;
        input += inbuf.slice(0, end).replace(/\r\n?/g, ' ');
        inbuf = inbuf.slice(end + END.length);
        pasting = false;
        draw();
        continue;
      }
      const start = inbuf.indexOf(START);
      if (start < 0) {
        onKeys(inbuf);
        inbuf = '';
        return;
      }
      onKeys(inbuf.slice(0, start));
      inbuf = inbuf.slice(start + START.length);
      pasting = true;
    }
  }

  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  fs.writeSync(1, '\x1b[?2004h');
  process.stdin.on('data', onData);
  if (opts.initial) submit(opts.initial);
  draw();
}

if (opts.print !== undefined) headless();
else interactive();
