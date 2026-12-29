'use strict';
// The session layer where there is no tmux: the same functions as server/tmux.js, over one holder process per session
// (server/holder.js). Each session has a record under <config.home>/sessions with its pipe name and secret, so a server that
// starts again finds the sessions that are still running. Run as a script it attaches this console to a session (attachArgv).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const wire = require('./sessions-wire');
const { textSender } = require('./tmux');

const HOLDER = path.join(__dirname, 'holder.js');
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WINDOWS = process.platform === 'win32';
const COLS = 200;
const ROWS = 50;
const START_MS = 20 * 1000;
const REQUEST_MS = 10 * 1000;
const SOCKET_PATH_MAX = 100; // bytes: a Unix socket path may be little more

const failed = (message) => Object.assign(new Error(message), { stderr: message });
const noSession = (name) => failed(`can't find session: ${name}`);
const nothingListens = (err) => err.code === 'ENOENT' || err.code === 'ECONNREFUSED';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Takes a folder away from every account but this one. chmod does that where it means something; on Windows icacls does.
function restrictToUser(dir) {
  if (!WINDOWS) {
    fs.chmodSync(dir, 0o700);
    return;
  }
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const who = execFileSync(path.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = /S-1-[0-9-]+/.exec(who);
  if (!sid) throw new Error('could not tell which Windows user this is');
  execFileSync(path.join(system, 'icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid[0]}:(OI)(CI)F`, '/q'], { stdio: 'ignore', windowsHide: true });
}

// The env of a session's program: what tmux would give it (the server's own env, then the session's values).
function programEnv(base, sessionEnv, platform = process.platform) {
  const env = { ...base };
  delete env.TMUX;
  delete env.TMUX_PANE;
  for (const [key, value] of Object.entries(sessionEnv)) {
    // Windows names are not case sensitive: a second spelling of one would leave which wins to chance.
    if (platform === 'win32') for (const old of Object.keys(env)) if (old.toUpperCase() === key.toUpperCase()) delete env[old];
    env[key] = String(value);
  }
  env.TERM = 'xterm-256color';
  return env;
}

// Starts a holder process and waits until it says its program runs. It is detached, so it outlives this process.
function startHolder(spec, base) {
  const env = { ...base };
  delete env.ANVIL_TOKEN; // the holder has no use for it; what the program gets is in spec.env
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOLDER], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: os.tmpdir(), env });
    let said = '';
    let done = false;
    const end = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill();
      end(failed('the session did not start in time'));
    }, START_MS);
    child.on('error', (e) => end(failed(`could not start the session: ${e.message}`)));
    child.on('exit', (code) => setImmediate(end, failed(`the session ended while starting (code ${code})`)));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      said += chunk;
      if (!said.includes('\n')) return;
      let answer = {};
      try {
        answer = JSON.parse(said.slice(0, said.indexOf('\n')));
      } catch (e) {
        // not the holder's answer
      }
      end(answer.ok ? null : failed(answer.error || 'the session did not start'));
    });
    child.stdin.end(JSON.stringify(spec));
  });
}

// Creates the layer. Uses ctx.config.home for the records and ctx.config.env for the programs.
function create(ctx) {
  const dir = path.join(path.resolve(ctx.config.home), 'sessions');
  const base = ctx.config.env || process.env;
  const starting = new Set();
  let ready = false;

  const recordFile = (name) => {
    if (!NAME_RE.test(String(name))) throw failed(`bad session name: ${name}`);
    return path.join(dir, `${name}.json`);
  };

  function ensureDir() {
    if (ready && fs.existsSync(dir)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    restrictToUser(dir);
    ready = true;
  }

  async function ensureServer() {
    ensureDir();
  }

  // An unguessable name for the pipe (Windows) or socket.
  function newPipe() {
    const random = crypto.randomBytes(16).toString('hex');
    if (WINDOWS) return `\\\\.\\pipe\\anvil-${random}`;
    const short = `${random.slice(0, 16)}.sock`;
    const inDir = path.join(dir, short);
    return Buffer.byteLength(inDir) <= SOCKET_PATH_MAX ? inDir : path.join(os.tmpdir(), `anvil-${short}`);
  }

  // The connection to a session, or null when there is no such session. A record nothing answers for is removed.
  async function open(name) {
    const file = recordFile(name);
    for (let tries = 1; ; tries++) {
      const record = wire.readRecord(file);
      if (!record) return null;
      try {
        return await wire.connect(record);
      } catch (e) {
        if (e.code === 'EAUTH') return null; // something else has that name now: not our session
        // Nothing listens (a restart of the computer, or a holder that was killed): the record is stale. A holder that does
        // not answer counts as gone only when its process is gone too; its number alone proves nothing.
        if (nothingListens(e) || !pidAlive(record.pid)) {
          const now = wire.readRecord(file);
          if (now && now.pipe === record.pipe) {
            fs.rmSync(file, { force: true });
            if (!WINDOWS) fs.rmSync(record.pipe, { force: true });
          }
          return null;
        }
        if (tries >= 2) throw failed(`session ${name} does not answer: ${e.message}`);
      }
    }
  }

  // One request on its own connection, like one tmux command.
  async function ask(name, message, ms = REQUEST_MS) {
    const connection = await open(name);
    if (!connection) throw noSession(name);
    return new Promise((resolve, reject) => {
      const done = (err, data) => {
        clearTimeout(timer);
        connection.socket.destroy();
        if (err) reject(err);
        else resolve(data);
      };
      const timer = setTimeout(() => done(failed(`session ${name} did not answer`)), ms);
      connection.socket.on('close', () => done(noSession(name)));
      connection.onMessage((reply) => {
        if (reply.id !== 1) return;
        done(reply.ok ? null : failed(reply.error), reply.data);
      });
      wire.send(connection.socket, { ...message, id: 1 });
    });
  }

  async function newSession(name, cwd, argv, sessionEnv = {}) {
    const record = recordFile(name);
    if (starting.has(name)) throw failed(`duplicate session: ${name}`);
    starting.add(name);
    try {
      ensureDir();
      if (await hasSession(name)) throw failed(`duplicate session: ${name}`);
      fs.rmSync(record, { force: true });
      const spec = {
        argv: argv.map(String),
        cwd: path.resolve(cwd),
        env: programEnv(base, sessionEnv),
        cols: COLS,
        rows: ROWS,
        record,
        pipe: newPipe(),
        secret: crypto.randomBytes(32).toString('hex'),
        log: path.join(dir, 'holder.log'),
        umask: process.umask(),
      };
      await startHolder(spec, base);
    } finally {
      starting.delete(name);
    }
  }

  // A session that does not answer but whose holder is alive still counts, so that it is not taken for done.
  async function hasSession(name) {
    try {
      const connection = await open(name);
      if (!connection) return false;
      connection.socket.destroy();
      return true;
    } catch (e) {
      return !!e.stderr && /does not answer/.test(e.stderr);
    }
  }

  // Ends the session's program and all it started. Resolves once it is gone.
  async function kill(name) {
    try {
      await ask(name, { op: 'kill' });
    } catch (e) {
      // already gone
    }
  }

  const capture = (name, lines = 80) => ask(name, { op: 'capture', lines });
  const sendKeys = (name, ...keys) => ask(name, { op: 'keys', keys });
  const sendText = textSender({ paste: (name, text) => ask(name, { op: 'paste', text }), capture, sendKeys });

  // A view of a session for a terminal: onData gets the screen and scrollback redrawn, then the output as it comes. onExit is
  // called when the session ends or the connection is lost. close() leaves the program running.
  async function attach(name, { cols, rows, onData, onExit = () => {} }) {
    const connection = await open(name);
    if (!connection) throw noSession(name);
    const { socket } = connection;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      onExit();
    };
    socket.on('close', end);
    connection.onMessage((message) => {
      if (typeof message.out === 'string' && !ended) onData(message.out);
      else if (Object.hasOwn(message, 'exit')) end();
    });
    wire.send(socket, { op: 'attach', id: 1, cols, rows });
    return {
      write: (data) => wire.send(socket, { op: 'input', data }),
      resize: (c, r) => wire.send(socket, { op: 'resize', cols: c, rows: r }),
      close() {
        ended = true;
        socket.destroy();
      },
    };
  }

  // The argv that attaches a console to a session. The page's terminals use attach() instead, with no second terminal.
  function attachArgv(name) {
    return [process.execPath, __filename, ctx.config.home, name];
  }

  return {
    socket: dir,
    ensureServer,
    newSession,
    hasSession,
    kill,
    capture,
    sendText,
    sendKeys,
    attach,
    attachArgv,
  };
}

async function attachConsole(home, name) {
  const { stdin, stdout } = process;
  const view = await create({ config: { home, env: process.env } }).attach(name, {
    cols: stdout.columns || COLS,
    rows: stdout.rows || ROWS,
    onData: (data) => stdout.write(data),
    onExit: () => {
      if (stdin.isTTY) stdin.setRawMode(false);
      stdout.write('', () => process.exit(0));
    },
  });
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.on('data', (data) => view.write(data));
  stdout.on('resize', () => view.resize(stdout.columns, stdout.rows));
}

if (require.main === module) {
  attachConsole(process.argv[2], process.argv[3]).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}

module.exports = { create, programEnv };
