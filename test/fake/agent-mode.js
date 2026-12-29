'use strict';
// Fake claude for agent tests. Headless mode (-p <task>) and interactive mode (tmux), as in SPEC section 6.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawnSync } = require('child_process');

const VALUE_FLAGS = new Set([
  '--model', '--settings', '--output-format', '--input-format', '--permission-mode', '--resume',
  '--mcp-config', '--allowedTools', '--disallowedTools', '--append-system-prompt', '--session-id', '--effort',
]);

// Splits argv into the flags Anvil uses and the positional words (the task).
function parseArgs(argv) {
  const opts = {};
  const positional = [];
  let print = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-p' || a === '--print') {
      print = true;
    } else if (a.startsWith('--')) {
      if (VALUE_FLAGS.has(a)) opts[a.slice(2)] = argv[++i];
    } else {
      positional.push(a);
    }
  }
  return { opts, positional, print };
}

const { opts, positional, print } = parseArgs(process.argv.slice(2));
if (process.platform === 'win32' && opts.settings && process.env.ANVIL_AGENT_ID) {
  const dir = path.join(path.dirname(opts.settings), 'agents', process.env.ANVIL_AGENT_ID);
  if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'test-argv.json'), JSON.stringify(process.argv.slice(2)));
}
const cwd = process.cwd();

// Writes one line to stdout synchronously, so nothing is lost when the process exits.
function out(text) {
  // On Windows an interactive console needs the TTY stream's Unicode conversion.
  // Sending raw UTF-8 bytes through the console code page loses the menu cursor and prompt box.
  if (process.platform === 'win32' && process.stdout.isTTY) process.stdout.write(text);
  else fs.writeSync(1, text);
}

// The hooks from the --settings file, as claude would run them.
function settingsHooks() {
  if (!opts.settings) return {};
  try {
    return JSON.parse(fs.readFileSync(opts.settings, 'utf8')).hooks || {};
  } catch (e) {
    return {};
  }
}

// Runs every command hook for an event: sh -c <command>, payload on stdin, the process env.
function runHooks(event, payload) {
  const groups = settingsHooks()[event] || [];
  const body = JSON.stringify({ hook_event_name: event, ...payload });
  for (const group of groups) {
    for (const hook of group.hooks || []) {
      if (hook.type !== 'command') continue;
      spawnSync(hook.args ? hook.command : 'sh', hook.args || ['-c', hook.command], { input: body, env: process.env, stdio: ['pipe', 'ignore', 'ignore'] });
    }
  }
}

// Headless mode: one init line, a SessionStart hook, then a reply and a result, or a failure.
function headless() {
  const task = positional.join(' ');
  const sessionId = opts.resume || crypto.randomUUID();
  const base = { session_id: sessionId, cwd };
  // effort: the --effort the run got (null when none), so tests can check it in the stream file.
  out(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: opts.model, effort: opts.effort || null }) + '\n');
  runHooks('SessionStart', { ...base, source: 'startup' });
  if (task === 'FAIL') {
    fs.writeSync(2, 'boom\n');
    process.exit(2);
  }
  setTimeout(() => {
    const reply = `Did: ${task}`;
    out(JSON.stringify({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: reply }] } }) + '\n');
    out(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: reply, total_cost_usd: 0.01, session_id: sessionId,
    }) + '\n');
    runHooks('Stop', { ...base, last_assistant_message: reply });
    process.exit(0);
  }, 300);
}

// Trust screen, shown first in a folder that has a .fake-trust marker file. The file's text picks the variant:
// "standard" uses the real wording, "reworded" changes the answer line so the watcher must refuse to press Enter.
// Down and Up move the highlight, Enter on "Yes" continues, Enter on "No, exit" exits, like claude's screen.
function trustGate(next) {
  let variant = null;
  try {
    variant = fs.readFileSync(path.join(cwd, '.fake-trust'), 'utf8').trim();
  } catch (e) {
    variant = null;
  }
  if (!variant) return next();
  const yesText = variant === 'reworded' ? 'Yes, trust this directory' : 'Yes, I trust this folder';
  let selected = 0;
  const draw = () => {
    const rows = [
      ' Quick safety check: Is this a project you created or one you trust? Work with it only if you do.',
      `${selected === 0 ? ' ❯' : '  '} No, exit`,
      `${selected === 1 ? ' ❯' : '  '} ${yesText}`,
      ' Enter to confirm · Esc to cancel',
    ];
    // Redraw in place (home, then clear to the end of the screen). A full clear would leave the old frame in tmux history.
    out(`\x1b[H${rows.map((row) => `${row}\x1b[K`).join('\n')}\x1b[J`);
  };
  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  const onData = (chunk) => {
    const keys = String(chunk);
    if (/\x1b\[B|\x1bOB/.test(keys)) selected = 1;
    else if (/\x1b\[A|\x1bOA/.test(keys)) selected = 0;
    else if (keys.includes('\r') || keys.includes('\n')) {
      if (selected === 0) process.exit(1);
      stdin.off('data', onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      // Clear the screen and its scrollback, so the question does not stay in the pane history.
      out('\x1b[H\x1b[2J\x1b[3J');
      next();
      return;
    }
    draw();
  };
  stdin.on('data', onData);
  draw();
}

// The variant from a .fake-box marker file in the folder, or null when there is none (plain line mode).
// "normal" takes every Enter, "swallow" ignores the first Enter after a paste, "stuck" ignores every Enter.
function boxVariant() {
  try {
    return fs.readFileSync(path.join(cwd, '.fake-box'), 'utf8').trim() || 'normal';
  } catch (e) {
    return null;
  }
}

// Bytes at the end of s that could be the start of a marker, held back until the next chunk arrives.
function partialTail(s, marker) {
  for (let k = Math.min(marker.length - 1, s.length); k > 0; k--) {
    if (marker.startsWith(s.slice(-k))) return k;
  }
  return 0;
}

// Prompt box mode: a screen like claude's input box, read in raw mode. Bracketed paste is understood: a paste of
// more than 200 characters or with newlines shows as "[Pasted text #N +X lines]" until it is sent. A typed Enter
// sends the box to the transcript, runs the UserPromptSubmit and Stop hooks, and prints "fake reply: <text>".
// Ignored Enters are logged to .fake-box-log in the folder, so a test can see what happened.
function promptBox(variant, { base, transcriptPath, initial }) {
  const START = '\x1b[200~';
  const END = '\x1b[201~';
  const RULE = '─'.repeat(60);
  const replies = ['fake-claude ready']; // lines shown above the box, newest last
  let parts = []; // the box: typed text, or a long paste as a placeholder with its full text
  let pasteCount = 0;
  let inbuf = '';
  let pasting = false;
  let pasteBuf = '';
  let swallowNext = false;

  const shown = () => parts.map((p) => p.shown).join('');
  const full = () => parts.map((p) => p.full).join('');

  // Adds one typed character to the box.
  function typed(ch) {
    const last = parts[parts.length - 1];
    if (last && last.typed) {
      last.shown += ch;
      last.full += ch;
    } else {
      parts.push({ typed: true, shown: ch, full: ch });
    }
  }

  // Adds pasted text: short single-line text is typed, anything longer becomes a placeholder.
  function paste(text) {
    const clean = text.replace(/\r\n?/g, '\n');
    if (clean.length <= 200 && !clean.includes('\n')) {
      for (const ch of clean) typed(ch);
      return;
    }
    pasteCount += 1;
    parts.push({ typed: false, shown: `[Pasted text #${pasteCount} +${clean.split('\n').length} lines]`, full: clean });
  }

  // Removes the last character, or the last paste placeholder.
  function backspace() {
    const last = parts[parts.length - 1];
    if (!last) return;
    if (!last.typed) {
      parts.pop();
      return;
    }
    last.shown = last.shown.slice(0, -1);
    last.full = last.full.slice(0, -1);
    if (!last.shown) parts.pop();
  }

  // Redraws the whole screen in place (home, then clear to the end). Claude's rule lines go around the box.
  function draw() {
    const rows = [...replies.slice(-20), '', RULE, `❯ ${shown()}`, RULE, '  ⏵⏵ auto mode on (shift+tab to cycle)'];
    out(`\x1b[H${rows.map((row) => `${row}\x1b[K`).join('\n')}\x1b[J`);
  }

  // Sends the text: hooks, the reply on screen, and the transcript line, as the interactive line mode does.
  function submitPrompt(text) {
    parts = [];
    // /effort <level> is claude's own command: it prints one line, fires no hooks and keeps the conversation. The file
    // .fake-effort records each change so a test can read it.
    const effortCmd = /^\/effort (low|medium|high|xhigh|max)$/.exec(text);
    if (effortCmd) {
      replies.push(`Set effort level to ${effortCmd[1]} (this session only): fake`);
      draw();
      fs.appendFileSync(path.join(cwd, '.fake-effort'), `effort ${effortCmd[1]}\n`);
      return;
    }
    runHooks('UserPromptSubmit', { ...base(), prompt: text });
    const reply = `fake reply: ${text}`;
    replies.push(...reply.split('\n'));
    draw();
    fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }) + '\n');
    runHooks('Stop', { ...base(), last_assistant_message: reply });
  }

  // An Enter key: sends the box, unless this variant ignores it.
  function submit() {
    if (variant === 'stuck' || (variant === 'swallow' && swallowNext)) {
      if (variant === 'swallow') swallowNext = false;
      fs.appendFileSync(path.join(cwd, '.fake-box-log'), `ignored Enter (${variant})\n`);
      return;
    }
    const text = full().trim();
    if (text) submitPrompt(text);
  }

  // Handles typed keys, skipping escape sequences (arrows and the like).
  function keys(text) {
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\x1b') {
        const esc = /^\x1b(\[[0-9;?]*[@-~]|O[@-~])/.exec(text.slice(i));
        i += esc ? esc[0].length : 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') submit();
      else if (ch === '\x7f' || ch === '\b') backspace();
      else if (ch >= ' ') typed(ch);
      i += 1;
    }
    draw();
  }

  // Reads input chunks, splitting out bracketed pastes. A marker cut across two chunks is joined.
  function onInput(chunk) {
    inbuf += String(chunk);
    for (;;) {
      if (pasting) {
        const end = inbuf.indexOf(END);
        if (end < 0) {
          const hold = partialTail(inbuf, END);
          pasteBuf += inbuf.slice(0, inbuf.length - hold);
          inbuf = inbuf.slice(inbuf.length - hold);
          return;
        }
        pasteBuf += inbuf.slice(0, end);
        inbuf = inbuf.slice(end + END.length);
        pasting = false;
        paste(pasteBuf);
        if (variant === 'swallow') swallowNext = true;
        draw();
        continue;
      }
      const start = inbuf.indexOf(START);
      if (start < 0) {
        const hold = partialTail(inbuf, START);
        keys(inbuf.slice(0, inbuf.length - hold));
        inbuf = inbuf.slice(inbuf.length - hold);
        return;
      }
      keys(inbuf.slice(0, start));
      inbuf = inbuf.slice(start + START.length);
      pasting = true;
      pasteBuf = '';
    }
  }

  const stdin = process.stdin;
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  out('\x1b[?2004h'); // bracketed paste on, as claude turns it on
  stdin.on('data', onInput);
  if (initial) submitPrompt(initial);
  draw();
}

// A numbered permission menu, drawn in raw mode like trustGate. Up and Down move the '❯' (both arrow forms, and several
// keys at once), Enter prints "chose: <label>", a lone Escape prints "menu cancelled". Then stdin goes back to line mode
// through onDone. Labels: "Yes", "Yes, and don't ask again" and "No", as claude's permission menu has them.
function permissionMenu(onDone) {
  const options = ['Yes', "Yes, and don't ask again", 'No'];
  let selected = 0;
  const draw = () => {
    const rows = [
      ' Bash command',
      '   rm -rf build',
      ' Do you want to proceed?',
      ...options.map((label, i) => `${i === selected ? ' ❯' : '  '} ${i + 1}. ${label}`),
    ];
    out(`\x1b[H${rows.map((row) => `${row}\x1b[K`).join('\n')}\x1b[J`);
  };
  const stdin = process.stdin;
  const finish = (text) => {
    stdin.off('data', onData);
    if (stdin.isTTY) stdin.setRawMode(false);
    // Clear the screen and its scrollback, so the menu's frames do not stay in the pane history (as trustGate does).
    out(`\x1b[H\x1b[2J\x1b[3J${text}\n`);
    onDone();
  };
  const onData = (chunk) => {
    for (const m of String(chunk).matchAll(/\x1b\[([AB])|\x1bO([AB])|([\r\n])|\x1b(?![[O])/g)) {
      const arrow = m[1] || m[2];
      if (arrow === 'B') selected = Math.min(selected + 1, options.length - 1);
      else if (arrow === 'A') selected = Math.max(selected - 1, 0);
      else if (m[3]) return finish(`chose: ${options[selected]}`);
      else return finish('menu cancelled');
    }
    draw();
  };
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', onData);
  stdin.resume();
  draw();
}

// Interactive mode: runs in tmux. Each typed line gets a reply; ASK asks for permission; MENU draws a permission menu;
// /exit ends the session.
function interactive() {
  const session = opts.resume || crypto.randomUUID();
  const transcript = path.join(os.tmpdir(), `fake-claude-${session}.jsonl`);
  const base = () => ({ session_id: session, cwd, transcript_path: transcript });
  // The line reader. It is closed while a menu has stdin, and opened again after.
  let rl = null;
  const endOnClose = () => process.exit(0);
  const openLines = () => {
    rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', handle);
    rl.on('close', endOnClose);
  };

  function handle(line) {
    // Strip control characters (Escape, carriage return) so only real text counts.
    const text = line.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!text) {
      out('> ');
      return;
    }
    if (text === '/exit') {
      runHooks('SessionEnd', { ...base(), reason: 'prompt_input_exit' });
      process.exit(0);
    }
    if (text === 'MENU') {
      rl.off('close', endOnClose);
      rl.close();
      permissionMenu(() => {
        openLines();
        out('> ');
      });
      return;
    }
    runHooks('UserPromptSubmit', { ...base(), prompt: text });
    if (text === 'ASK') {
      const message = 'Claude needs your permission to use Bash';
      out(`${message}\n`);
      runHooks('Notification', { ...base(), notification_type: 'permission_prompt', message });
      out('> ');
      return;
    }
    const reply = `fake reply: ${text}`;
    out(`${reply}\n> `);
    fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }) + '\n');
    runHooks('Stop', { ...base(), last_assistant_message: reply });
  }

  // Claude runs SessionStart only after the trust question is answered.
  trustGate(() => {
    runHooks('SessionStart', { ...base(), source: 'startup' });
    const box = boxVariant();
    if (box !== null) {
      promptBox(box, { base, transcriptPath: transcript, initial: positional.join(' ') });
      return;
    }
    out('fake-claude ready\n> ');
    if (positional.length) handle(positional.join(' '));
    openLines();
  });
}

if (print) headless();
else interactive();
