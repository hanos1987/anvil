'use strict';
// The holder of one session, where there is no tmux (server/sessions-holder.js starts it, detached, so that it and its program
// go on when the server stops). It owns a terminal (node-pty, ConPTY on Windows) with one program in it, keeps the screen and
// scrollback in a headless xterm, and serves them on a named pipe to peers that know the session's secret. It ends when the
// program does, and takes its record with it.
//
// What to run comes as one JSON object on stdin (never on the command line or in the environment, where others could read it):
// { argv, cwd, env, cols, rows, record, pipe, secret, log }. One JSON line on stdout says whether the program started.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const wire = require('./sessions-wire');
const { programFor } = require('./holder-argv');

const WINDOWS = process.platform === 'win32';
const SCROLLBACK = 10000; // as much as the page's own terminal keeps
const PENDING_HIGH = 4 * 1024 * 1024; // output waiting to be read into the screen: the program is paused above this
const PENDING_LOW = 1024 * 1024;
const VIEWER_BACKLOG = 32 * 1024 * 1024; // a viewer that does not read is dropped
const KEY_GAP_MS = 5; // between two keys, so a program does not read them as one

const KEYS = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', BTab: '\x1b[Z', Space: ' ', BSpace: '\x7f',
  IC: '\x1b[2~', DC: '\x1b[3~', PPage: '\x1b[5~', PageUp: '\x1b[5~', PgUp: '\x1b[5~', NPage: '\x1b[6~', PageDown: '\x1b[6~', PgDn: '\x1b[6~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS', F5: '\x1b[15~', F6: '\x1b[17~',
  F7: '\x1b[18~', F8: '\x1b[19~', F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};
const CURSOR_KEYS = { Up: 'A', Down: 'B', Right: 'C', Left: 'D', Home: 'H', End: 'F' };
// What a terminal answers when a program asks it something. The holder's own screen answers these, so a viewer's answer to the
// same question is dropped, or the program would get it twice.
const REPLY_RE = /^(?:\x1b\[\??(?!1;[2-8]R)\d+;\d+R|\x1b\[[?>][\d;]*c|\x1b\[0n|\x1b\[\??\d+;\d+\$y|\x1bP[\s\S]*\x1b\\)$/;

// A key by its tmux name, as the bytes a terminal sends. Anything that is no key name is typed as it is, as tmux does.
function keyBytes(key, applicationCursor) {
  if (Object.hasOwn(CURSOR_KEYS, key)) return `\x1b${applicationCursor ? 'O' : '['}${CURSOR_KEYS[key]}`;
  if (Object.hasOwn(KEYS, key)) return KEYS[key];
  const ctrl = /^C-([a-zA-Z@[\\\]^_])$/.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1].toUpperCase().charCodeAt(0) & 0x1f);
  const meta = /^M-(.+)$/.exec(key);
  if (meta) return `\x1b${keyBytes(meta[1], applicationCursor)}`;
  return key;
}

const clamp = (n, lo, hi, fallback) => (Number.isFinite(Number(n)) ? Math.min(hi, Math.max(lo, Math.round(Number(n)))) : fallback);

function run(spec) {
  const pty = require('node-pty');
  const { Terminal } = require('@xterm/headless');
  const { SerializeAddon } = require('@xterm/addon-serialize');

  const screen = new Terminal({
    cols: spec.cols,
    rows: spec.rows,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
    scrollOnEraseInDisplay: true, // what a clear screen wipes goes to the scrollback, as in tmux
    ...(WINDOWS ? { windowsPty: { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) || 0 } } : {}),
  });
  const serializer = new SerializeAddon();
  screen.loadAddon(serializer);

  // Two modes a redraw needs that the serializer leaves out: a hidden cursor, and how the mouse is reported.
  let cursorHidden = false;
  let mouseEncoding = 0;
  const mode = (on) => (params) => {
    for (const p of params) {
      if (p === 25) cursorHidden = !on;
      if (p === 1006 || p === 1016) mouseEncoding = on ? p : 0;
    }
    return false; // the terminal still handles it
  };
  screen.parser.registerCsiHandler({ prefix: '?', final: 'h' }, mode(true));
  screen.parser.registerCsiHandler({ prefix: '?', final: 'l' }, mode(false));

  const viewers = new Set(); // connections that get the output
  const attached = new WeakSet(); // connections that may type and resize
  const connections = new Set();
  const killers = []; // { socket, id } that asked for the kill, answered once the program is gone
  let term = null;
  let exited = false;
  let ending = false;
  let killing = false;
  let pending = 0;
  let paused = false;

  // Runs fn once everything the program has written so far is on the screen.
  const settled = (fn) => screen.write('', fn);

  const guard = (fn) => {
    if (!term || exited) return;
    try {
      fn();
    } catch (e) {
      // the program ended under us (node-pty throws on a terminal that has exited)
    }
  };
  const type = (data) => guard(() => term.write(data));

  function resize(cols, rows) {
    const c = clamp(cols, 2, 1000, screen.cols);
    const r = clamp(rows, 2, 500, screen.rows);
    if (c === screen.cols && r === screen.rows) return;
    guard(() => {
      term.resize(c, r);
      screen.resize(c, r);
    });
  }

  // As `tmux capture-pane -p -J -S -lines`: that many lines of scrollback and the whole screen, wrapped lines joined.
  function capture(lines) {
    const normal = screen.buffer.normal;
    const active = screen.buffer.active; // the other screen has no scrollback of its own
    const rows = [];
    for (let y = Math.max(0, normal.baseY - lines); y < normal.baseY; y++) rows.push(normal.getLine(y));
    for (let y = 0; y < screen.rows; y++) rows.push(active.getLine(active.baseY + y));
    const out = [];
    rows.forEach((line, i) => {
      const goesOn = !!rows[i + 1] && rows[i + 1].isWrapped;
      const text = line ? line.translateToString(!goesOn) : '';
      if (line && line.isWrapped && out.length) out[out.length - 1] += text;
      else out.push(text);
    });
    return `${out.join('\n')}\n`;
  }

  function redraw() {
    return `${serializer.serialize({ scrollback: SCROLLBACK })}${mouseEncoding ? `\x1b[?${mouseEncoding}h` : ''}${cursorHidden ? '\x1b[?25l' : ''}`;
  }

  const signalTree = (signal) => {
    try {
      process.kill(-term.pid, signal); // the program leads its own process group
    } catch (e) {
      try {
        process.kill(term.pid, signal);
      } catch (err) {
        // already gone
      }
    }
  };

  // Ends the program and everything it started. finish() follows from its exit.
  function killProgram() {
    if (killing || exited) return;
    killing = true;
    if (!WINDOWS) {
      signalTree('SIGHUP'); // what closing a tmux session sends
      setTimeout(() => {
        if (!exited) signalTree('SIGKILL');
        setTimeout(() => finish(), 1000);
      }, 1000);
      return;
    }
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(term.pid), '/T', '/F'], { windowsHide: true }, () => {
      setTimeout(() => {
        guard(() => term.kill()); // only if taskkill did not end it: node-pty can crash on a kill after the exit
        setTimeout(() => finish(), 1000);
      }, 1500);
    });
  }

  function removeRecord() {
    const record = wire.readRecord(spec.record);
    if (record && record.pipe === spec.pipe) fs.rmSync(spec.record, { force: true });
  }

  // The program has ended: the record goes first, so that the session is gone for anyone who asks, then everyone is told.
  function finish(exitCode = null) {
    if (ending) return;
    ending = true;
    exited = true;
    try {
      removeRecord();
    } catch (e) {
      log(e);
    }
    server.close();
    settled(() => {
      for (const { socket, id } of killers) wire.send(socket, { id, ok: true });
      for (const socket of viewers) wire.send(socket, { exit: exitCode });
      for (const socket of connections) socket.end();
      // The connections closing let the process end. node-pty keeps a worker alive on Windows, hence the exit.
      const done = () => process.exit(0);
      setTimeout(done, 1000).unref();
      const wait = setInterval(() => {
        if (!connections.size) {
          clearInterval(wait);
          done();
        }
      }, 20);
    });
  }

  function answer(socket, message) {
    const { op, id } = message;
    const reply = (data) => wire.send(socket, { id, ok: true, data });
    if (op === 'input') {
      if (attached.has(socket) && typeof message.data === 'string' && !REPLY_RE.test(message.data)) type(message.data);
    } else if (op === 'resize') {
      if (attached.has(socket)) resize(message.cols, message.rows); // the last to ask sets the size, as in tmux
    } else if (op === 'attach') {
      attached.add(socket);
      resize(message.cols, message.rows);
      settled(() => {
        if (socket.destroyed) return;
        reply();
        wire.send(socket, { out: redraw() });
        viewers.add(socket); // output parsed from here on is sent as it comes
      });
    } else if (op === 'capture') {
      settled(() => reply(capture(clamp(message.lines, 0, SCROLLBACK, 80))));
    } else if (op === 'paste' && typeof message.text === 'string') {
      // As tmux paste-buffer -p: line breaks become Enter, and the paste is bracketed when the program asked for that.
      settled(() => {
        const text = message.text.replace(/\r?\n/g, '\r');
        type(screen.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
        reply();
      });
    } else if (op === 'keys' && Array.isArray(message.keys)) {
      settled(() => {
        const keys = message.keys.map(String);
        const next = (i) => {
          if (i >= keys.length) return reply();
          type(keyBytes(keys[i], screen.modes.applicationCursorKeysMode));
          setTimeout(next, KEY_GAP_MS, i + 1);
        };
        next(0);
      });
    } else if (op === 'kill') {
      killers.push({ socket, id });
      killProgram();
    } else {
      wire.send(socket, { id, ok: false, error: 'unknown request' });
    }
  }

  const hello = { pid: process.pid };
  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on('close', () => {
      connections.delete(socket);
      viewers.delete(socket);
    });
    wire.accept(socket, spec.secret, hello, () => (message) => answer(socket, message));
  });

  function startProgram() {
    if (!fs.statSync(spec.cwd).isDirectory()) throw new Error(`not a folder: ${spec.cwd}`);
    const { file, args } = programFor(spec.argv, spec.env, spec.cwd);
    term = pty.spawn(file, args, { name: 'xterm-256color', cols: spec.cols, rows: spec.rows, cwd: spec.cwd, env: spec.env });
    screen.onData(type); // the screen's answers to the program's questions (cursor position and the like)
    term.onData((data) => {
      pending += data.length;
      if (!paused && pending > PENDING_HIGH) {
        paused = true;
        guard(() => term.pause());
      }
      screen.write(data, () => {
        pending -= data.length;
        if (paused && pending < PENDING_LOW) {
          paused = false;
          guard(() => term.resume());
        }
        for (const socket of viewers) {
          if (socket.writableLength > VIEWER_BACKLOG) socket.destroy();
          else wire.send(socket, { out: data });
        }
      });
    });
    term.onExit(({ exitCode }) => finish(exitCode));
    // Only now: a record means a session that runs.
    const record = { pipe: spec.pipe, secret: spec.secret, pid: process.pid, childPid: term.pid };
    fs.writeFileSync(spec.record, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' });
  }

  const say = (message, then) => process.stdout.write(`${JSON.stringify(message)}\n`, then);
  const giveUp = (err) => {
    if (term) signalTree('SIGKILL');
    say({ ok: false, error: err.message }, () => process.exit(1));
  };

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, killProgram);

  function log(err) {
    try {
      fs.appendFileSync(spec.log, `${new Date().toISOString()} ${process.pid} ${(err && err.stack) || err}\n`, { mode: 0o600 });
    } catch (e) {
      // nowhere to write it
    }
  }
  // A late error from node-pty must not take the program down with it.
  process.on('uncaughtException', log);

  if (!WINDOWS) process.umask(0o077); // the socket is this user's alone; the program gets the usual mask back below
  server.once('error', giveUp);
  server.listen(spec.pipe, () => {
    if (!WINDOWS) process.umask(spec.umask);
    server.on('error', log);
    try {
      startProgram();
    } catch (e) {
      giveUp(e);
      return;
    }
    say({ ok: true });
  });
}

function main() {
  process.stdout.on('error', () => {}); // the server may be gone before the answer is read
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    let spec;
    try {
      spec = JSON.parse(input);
    } catch (e) {
      process.exit(2); // the error would quote the input, which holds the secret
    }
    try {
      run(spec);
    } catch (e) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: e.message })}\n`, () => process.exit(1));
    }
  });
}

if (require.main === module) main();

module.exports = { keyBytes, REPLY_RE };
