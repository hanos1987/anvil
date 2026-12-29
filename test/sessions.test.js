'use strict';
// The session layer without tmux (server/sessions-holder.js and server/holder.js), with real holder processes and real
// programs in them. Runs on every system.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn, spawnSync } = require('child_process');
const sessions = require('../server/sessions');
const wire = require('../server/sessions-wire');
const { keyBytes, REPLY_RE } = require('../server/holder');

const WINDOWS = process.platform === 'win32';
const PROGRAM = path.join(__dirname, 'fake', 'term-program.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-sessions-'));
const home = path.join(root, 'data');
const env = { ...process.env, ANVIL_SESSIONS: 'holder', ANVIL_TOKEN: 'server-token', TMUX: 'someone-elses' };
delete env.SESSION_VAR;
const newLayer = () => sessions.create({ config: { home, env } });
const layer = newLayer();
const names = new Set();
let count = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const record = (name) => wire.readRecord(path.join(layer.socket, `${name}.json`));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return false;
  }
  // A process that has ended but is not yet collected still has its number.
  if (process.platform !== 'linux') return true;
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch (e) {
    return false;
  }
};

const shows = (name, words) => until(`"${words}" in ${name}`, async () => {
  const screen = await layer.capture(name, 200);
  return screen.includes(words) ? screen : null;
});

async function start(argv = [], sessionEnv = {}) {
  const name = `t-${++count}`;
  names.add(name);
  await layer.newSession(name, root, [process.execPath, PROGRAM, ...argv], sessionEnv);
  if (!argv.length) await shows(name, 'ready');
  return name;
}

after(async () => {
  for (const name of names) await layer.kill(name);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('which layer: the holder on Windows or when asked for, tmux otherwise', () => {
  assert.equal(sessions.useHolder({}, 'linux'), false);
  assert.equal(sessions.useHolder({}, 'darwin'), false);
  assert.equal(sessions.useHolder({}, 'win32'), true);
  assert.equal(sessions.useHolder({ ANVIL_SESSIONS: 'holder' }, 'linux'), true);
  assert.equal(typeof layer.attach, 'function');
});

test('a session runs its program with the server env, its own env on top, and 200x50', async () => {
  const name = await start([], { SESSION_VAR: 'mine' });
  assert.equal(await layer.hasSession(name), true);
  const screen = await layer.capture(name);
  for (const line of ['SESSION_VAR=mine', 'ANVIL_TOKEN=server-token', 'TERM=xterm-256color', 'TMUX=(unset)', 'size 200x50']) {
    assert.ok(screen.includes(line), `${line} in:\n${screen}`);
  }
  // As tmux -e: a session value wins over the server's.
  const other = await start([], { ANVIL_TOKEN: 'for-this-session' });
  assert.ok((await layer.capture(other)).includes('ANVIL_TOKEN=for-this-session'));
  assert.equal(await layer.hasSession('t-none'), false);
  await assert.rejects(layer.capture('t-none'), /can't find session/);
});

test('the record is this user\'s alone, and the secret is on no command line', async () => {
  const name = await start();
  const r = record(name);
  assert.match(r.secret, /^[0-9a-f]{64}$/);
  if (!WINDOWS) {
    assert.equal(fs.statSync(path.join(layer.socket, `${name}.json`)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(layer.socket).mode & 0o777, 0o700);
    assert.equal(fs.statSync(r.pipe).mode & 0o077, 0);
  }
  if (process.platform === 'linux') {
    const seen = fs.readFileSync(`/proc/${r.pid}/cmdline`, 'utf8') + fs.readFileSync(`/proc/${r.pid}/environ`, 'utf8');
    assert.ok(!seen.includes(r.secret));
    assert.ok(!seen.includes('server-token'), 'the holder itself does not get the token');
  }
});

test('sendText types the text and presses Enter, and brackets the paste only when the program asked', async () => {
  const name = await start();
  await layer.sendText(name, 'plain words');
  let screen = await shows(name, 'echo: plain words');
  assert.ok(!screen.includes('200~'), screen);
  await layer.sendText(name, 'paste-on');
  await shows(name, 'echo: paste-on');
  await layer.sendText(name, 'now pasted');
  screen = await shows(name, 'echo: now pasted');
  assert.match(screen, /in "\\u001b\[200~now pasted\\u001b\[201~"/);
});

test('sendKeys takes tmux key names', async () => {
  const name = await start();
  await layer.sendKeys(name, 'Down');
  await shows(name, 'in "\\u001b[B"');
  await layer.sendKeys(name, 'Up', 'Enter');
  await shows(name, 'in "\\u001b[A"');
  await shows(name, 'echo: ');
  await layer.sendKeys(name, 'Escape');
  await shows(name, 'in "\\u001b"');
  await layer.sendKeys(name, 'Enter');
  await layer.sendKeys(name, 'a', 'p', 'p', '-', 'k', 'e', 'y', 's', 'Enter');
  await shows(name, 'echo: app-keys');
  await layer.sendKeys(name, 'Down');
  await shows(name, 'in "\\u001bOB"');
  assert.equal(keyBytes('C-c', false), '\x03');
  assert.equal(keyBytes('M-x', false), '\x1bx');
  assert.equal(keyBytes('BTab', false), '\x1b[Z');
  assert.equal(keyBytes('some words', false), 'some words');
});

test('sendText presses Enter again while the text is still in the input box, and reports text left unsent', async () => {
  const slow = await start(['box', '2']);
  await shows(slow, '❯');
  await layer.sendText(slow, 'stuck message', { checkMs: 300 });
  await shows(slow, 'enters 2');
  const never = await start(['box', '0']);
  await shows(never, '❯');
  await assert.rejects(layer.sendText(never, 'stays', { checkMs: 200 }), (e) => e.unsent === true);
  await shows(never, 'enters 3');
});

test('capture joins wrapped lines and gives the scrollback asked for', async () => {
  const name = await start();
  await layer.sendText(name, 'long');
  const screen = await shows(name, 'echo: long');
  assert.ok(screen.includes(`long ${'abcdefghij'.repeat(30)} end`), screen);
  await layer.sendText(name, 'many 200');
  await shows(name, 'echo: many 200');
  const far = await layer.capture(name, 200);
  const near = await layer.capture(name, 10);
  assert.ok(far.includes('row 1\n'));
  assert.ok(!near.includes('row 1\n'));
  assert.equal(near.split('\n').length, 10 + 50 + 1); // ten lines of scrollback and the screen
});

test('a viewer gets the screen and scrollback, then live output; input and size reach the program', async () => {
  const name = await start();
  await layer.sendText(name, 'many 100');
  await shows(name, 'echo: many 100');
  let seen = '';
  let second = '';
  let ended = 0;
  const view = await layer.attach(name, { cols: 100, rows: 30, onData: (d) => { seen += d; }, onExit: () => { ended++; } });
  await until('the redraw', () => seen.includes('echo: many 100'));
  assert.ok(seen.includes('row 1'), 'the scrollback is in the redraw');
  await until('the new size', async () => (await layer.capture(name, 200)).includes('resized 100x30'));
  const other = await layer.attach(name, { cols: 100, rows: 30, onData: (d) => { second += d; } });
  view.write('typed in the page\r');
  await until('live output', () => seen.includes('echo: typed in the page') && second.includes('echo: typed in the page'));
  view.resize(90, 20);
  await shows(name, 'resized 90x20');
  view.close();
  other.close();
  assert.equal(ended, 0);
  await sleep(200);
  assert.equal(await layer.hasSession(name), true);
  await layer.sendText(name, 'still here');
  await shows(name, 'echo: still here');
});

test('the program\'s questions to the terminal are answered once, and a viewer\'s own answer is dropped', async () => {
  const name = await start();
  const view = await layer.attach(name, { cols: 200, rows: 50, onData: () => {} });
  view.write('\x1b[12;1R'); // what the page's terminal would answer
  view.write('\x1b[?1;2c');
  await layer.sendText(name, 'ask');
  await until('the answer', async () => /in "\\u001b\[\d+;\d+R"/.test(await layer.capture(name, 200)));
  const screen = await layer.capture(name, 200);
  assert.ok(!screen.includes('[?1;2c'), screen);
  assert.ok(!screen.includes('[12;1R'), screen);
  view.close();
  for (const reply of ['\x1b[?64;1c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2004;2$y', '\x1bP1$r0m\x1b\\']) assert.match(reply, REPLY_RE);
  for (const key of ['\x1b[A', '\x1bOR', '\x1b[1;2R', '\x1b[1;5R', 'c', '\x1b[200~x\x1b[201~']) assert.doesNotMatch(key, REPLY_RE);
});

test('the sessions outlive the process that started them', async () => {
  const name = 't-restart';
  names.add(name);
  const script = `
    const layer = require(${JSON.stringify(require.resolve('../server/sessions'))}).create({ config: { home: ${JSON.stringify(home)}, env: process.env } });
    layer.newSession('${name}', ${JSON.stringify(root)}, [process.execPath, ${JSON.stringify(PROGRAM)}], {}).then(() => console.log('started'));
  `;
  const run = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 0, run.stderr); // it ended by itself: nothing of the holder keeps it open
  assert.equal(run.stdout.trim(), 'started');
  const later = newLayer();
  assert.equal(await later.hasSession(name), true);
  await later.sendText(name, 'after the restart');
  await shows(name, 'echo: after the restart');
});

test('kill ends the program and what it started, and removes the record', async () => {
  const name = await start();
  await layer.sendText(name, 'child');
  const screen = await shows(name, 'echo: child');
  const child = Number(/child (\d+)/.exec(screen)[1]);
  const { pid, childPid, pipe } = record(name);
  await layer.kill(name);
  assert.equal(await layer.hasSession(name), false);
  assert.equal(record(name), null);
  await until('the processes to end', () => !alive(childPid) && !alive(child) && !alive(pid));
  if (!WINDOWS) assert.equal(fs.existsSync(pipe), false);
  await layer.kill(name); // gone already: nothing happens
});

test('a program that exits ends its session, its holder and its viewers', async () => {
  const name = await start();
  const { pid } = record(name);
  let ended = false;
  await layer.attach(name, { cols: 80, rows: 24, onData: () => {}, onExit: () => { ended = true; } });
  await layer.sendText(name, 'exit 3');
  await until('the end', async () => ended && !(await layer.hasSession(name)));
  assert.equal(record(name), null);
  await until('the holder to end', () => !alive(pid));
});

test('a record with nothing behind it is not a session, whatever its process number says', async () => {
  await layer.ensureServer();
  const file = path.join(layer.socket, 't-stale.json');
  const pipe = WINDOWS ? `\\\\.\\pipe\\anvil-${crypto.randomBytes(16).toString('hex')}` : path.join(root, 'gone.sock');
  fs.writeFileSync(file, JSON.stringify({ pipe, secret: 'ab'.repeat(32), pid: process.pid, childPid: process.pid }));
  assert.equal(await layer.hasSession('t-stale'), false);
  assert.equal(fs.existsSync(file), false);
});

test('without the secret there is no byte of output and no input', async () => {
  const name = await start();
  const r = record(name);
  await assert.rejects(wire.connect({ pipe: r.pipe, secret: crypto.randomBytes(32).toString('hex') }), (e) => e.code === 'EAUTH');

  // A peer that skips the proof and asks anyway.
  const said = await new Promise((resolve) => {
    let text = '';
    const socket = net.connect(r.pipe);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      text += chunk;
      socket.write(`${JSON.stringify({ proof: 'f'.repeat(64) })}\n${JSON.stringify({ op: 'paste', id: 1, text: 'intruder\r' })}\n`);
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(text));
    socket.on('connect', () => socket.write(`${JSON.stringify({ nonce: '0'.repeat(64) })}\n${JSON.stringify({ op: 'capture', id: 1 })}\n`));
  });
  const lines = said.trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map((l) => Object.keys(l).sort()), [['nonce', 'proof']]);
  assert.ok(!said.includes(r.secret) && !said.includes('ready'));

  // A record with the wrong secret does not reach the session either, and leaves it running.
  const file = path.join(layer.socket, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...r, secret: '00'.repeat(32) }));
  assert.equal(await layer.hasSession(name), false);
  await assert.rejects(layer.sendText(name, 'intruder'), /can't find session/);
  fs.writeFileSync(file, JSON.stringify(r));
  assert.equal(await layer.hasSession(name), true);
  assert.ok(!(await layer.capture(name)).includes('intruder'));
});

test('a name in use, a bad name and a missing folder are refused', async () => {
  const name = await start();
  await assert.rejects(layer.newSession(name, root, [process.execPath, PROGRAM]), /duplicate session/);
  await assert.rejects(layer.newSession('../up', root, [process.execPath, PROGRAM]), /bad session name/);
  await assert.rejects(layer.newSession('t-nofolder', path.join(root, 'nope'), [process.execPath, PROGRAM]), (e) => /nope/.test(e.stderr));
  assert.equal(await layer.hasSession('t-nofolder'), false);
});

test('attachArgv attaches a console to a session', async () => {
  const name = await start();
  const [file, ...args] = layer.attachArgv(name);
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  let seen = '';
  child.stdout.on('data', (d) => { seen += d; });
  try {
    await until('the screen', () => seen.includes('ready'));
    child.stdin.write('from a console\r');
    await until('the answer', () => seen.includes('echo: from a console'));
  } finally {
    child.kill();
  }
  assert.equal(await layer.hasSession(name), true);
});

test('the page\'s terminal websocket on a holder session', async () => {
  const name = await start();
  const terminals = require('../server/terminals').create({
    config: { env },
    tmux: layer,
    agents: { get: () => ({ mode: 'headed', tmuxSession: name, projectPath: root }) },
    log: () => {},
  });
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, text: '', closed: null });
  ws.send = (data) => { ws.text += data; };
  ws.close = (code) => { ws.closed = code; ws.readyState = 3; ws.emit('close'); };
  await terminals.attach(ws, 'a-1', { cols: '120', rows: '40' });
  await until('the screen', () => ws.text.includes('ready'));
  await shows(name, 'resized 120x40');
  ws.emit('message', JSON.stringify({ type: 'resize', cols: 110, rows: 33 }));
  await shows(name, 'resized 110x33');
  ws.emit('message', JSON.stringify({ type: 'input', data: 'exit\r' }));
  await until('the close', () => ws.closed === 1000);
});

// tmux is the thing to match: the same program in both must capture the same. Needs tmux, so this is for Linux and macOS.
test('capture gives what tmux capture-pane gives', { skip: WINDOWS || spawnSync('tmux', ['-V']).status !== 0 }, async (t) => {
  const script = [
    "const w = (s) => process.stdout.write(s);",
    "w('spaces at the end   \\r\\n\\r\\n' + 'wrap '.repeat(90) + 'done  \\r\\n');",
    "w('gap\\x1b[5Cafter\\r\\n\\x1b[31mred\\x1b[0m wide 界面 ok\\r\\n');",
    "for (let i = 0; i < 70; i++) w('line ' + i + '\\r\\n');",
    "w('\\x1b[2J\\x1b[Hafter a clear\\r\\nerased\\x1b[2K\\rkept\\r\\n\\x1b[10;20Hplaced\\r\\n');",
    "setInterval(() => {}, 1000);",
  ].join('\n');
  const file = path.join(root, 'screen.js');
  fs.writeFileSync(file, script);
  const tmux = require('../server/tmux').create({ config: { tmuxSocket: path.join(root, 't.sock'), env: { ...env, ANVIL_DESKTOP_USER: '' } } });
  const name = 't-compare';
  names.add(name);
  await tmux.newSession(name, root, [process.execPath, file]);
  t.after(() => tmux.kill(name));
  await layer.newSession(name, root, [process.execPath, file]);
  for (const lines of [200, 20, 0]) {
    let want = '';
    await until('both screens', async () => {
      want = await tmux.capture(name, lines);
      return want.includes('placed') && (await layer.capture(name, lines)).includes('placed');
    });
    assert.equal(await layer.capture(name, lines), want);
  }
});
