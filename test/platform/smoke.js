'use strict';
// Platform check: what of Anvil works on this system (Windows, macOS or Linux). It runs each check on its own, so one that
// fails does not hide the next, and ends with a table of all of them. Used by .github/workflows/platforms.yml.
//
//   node test/platform/smoke.js [--skip install,page] [--only win-user] [--out <folder>]
//
// --skip leaves checks out by name (see CHECKS at the end). --out is where the screenshot and the logs go. The exit code is 1
// when a check failed or could not run.
// Everything happens in a new temp folder: the home folder, Anvil's data, the project and the tmux socket. The AI CLIs are
// stand-ins (stand-in.js). Only `npm ci` writes to this checkout.
// On Windows the checks of windows.js follow. Those are not contained: they install Anvil for the user who runs them, as the
// README says, and install the real AI CLIs, so they are for a throwaway machine such as a CI runner.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const WINDOWS = process.platform === 'win32';
const CLIS = ['claude', 'codex', 'agy', 'muse', 'opencode', 'curl'];
const TOKEN = crypto.randomBytes(32).toString('hex');
const INSTALL_MS = 15 * 60 * 1000;
const CHECK_MS = 2 * 60 * 1000; // the most any other check may take
const WAIT_MS = 20 * 1000; // the most one step inside a check waits

// The PTY child mode: node-pty runs a program here, in a process of its own, because a broken native build can end the process.
if (process.argv[2] === '--pty-child') {
  ptyChild();
  return;
}

const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] || '' : null);
const only = new Set((option('--only') || '').split(',').filter(Boolean));
const skip = new Set((option('--skip') || '').split(',').filter(Boolean));
const outDir = path.resolve(option('--out') || path.join(os.tmpdir(), 'anvil-platform-results'));

// The real path: macOS links its temp folder, and Windows may give a short 8.3 name.
const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-')));
const dir = Object.fromEntries(['home', 'data', 'bin', 'projects', 'logs'].map((name) => [name, path.join(work, name)]));
const project = path.join(dir.projects, 'sample');
const socket = path.join(work, 't.sock'); // short: a socket path may be about 100 characters
const serverLog = path.join(dir.logs, 'server.log');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lastLines = (text, n) => String(text).trim().split(/\r?\n/).slice(-n).join('\n');
// Terminal output without its colours, cursor moves and titles.
const plain = (text) => text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Z]|\x1b[@-Z\\-_78=>]/g, '');

// ---- the environment ----------------------------------------------------------------------------

// This process's environment without Anvil's, GitHub's and the desktop's settings or anything that looks like a secret, and with
// every home and temp folder moved into the work folder.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANVIL_|GITHUB_|ACTIONS_|RUNNER_|XDG_|TMUX|NODE_OPTIONS$|ELECTRON_)|TOKEN|SECRET|PASSWORD|_KEY$/i.test(key)) continue;
    env[/^path$/i.test(key) ? 'PATH' : key] = value; // Windows calls it Path
  }
  const temp = path.join(dir.home, 'tmp');
  const local = path.join(dir.home, 'AppData', 'Local');
  const roaming = path.join(dir.home, 'AppData', 'Roaming');
  for (const folder of [temp, local, roaming]) fs.mkdirSync(folder, { recursive: true });
  const homes = WINDOWS ? { USERPROFILE: dir.home, LOCALAPPDATA: local, APPDATA: roaming, TEMP: temp, TMP: temp } : { TMPDIR: temp };
  return { ...env, HOME: dir.home, ...homes, ...extra };
}

// The server's settings. Every program and folder it may use is a stand-in or in the work folder.
function serverEnv() {
  const env = cleanEnv();
  const bin = (name) => path.join(dir.bin, WINDOWS ? `${name}.exe` : name);
  return {
    ...env,
    PATH: [dir.bin, env.PATH].join(path.delimiter),
    ANVIL_HOME: dir.data,
    ANVIL_PORT: String(port),
    ANVIL_GUEST_PORT: 'off',
    ANVIL_TOKEN: TOKEN,
    ANVIL_TMUX_SOCKET: socket,
    ANVIL_LOCAL_FILE: path.join(work, 'no-local.json'),
    ANVIL_PROMPTS_DIR: path.join(work, 'no-prompts'),
    ANVIL_CLAUDE_BIN: bin('claude'),
    ANVIL_CODEX_BIN: bin('codex'),
    ANVIL_AGY_BIN: bin('agy'),
    ANVIL_MUSE_BIN: bin('muse'),
    ANVIL_OPENCODE_BIN: bin('opencode'),
    ANVIL_CLAUDE2_DIR: path.join(work, 'no-second-account'),
    ANVIL_CLAUDE_PROJECTS: path.join(work, 'no-claude-projects'),
    ANVIL_WRAPPIT_PROJECTS: path.join(work, 'no-wrappit.json'),
    ANVIL_MODELS: path.join(work, 'no-models'),
    ANVIL_VOICE: 'off',
    ANVIL_USAGE: 'off',
  };
}

// Puts the stand-in CLIs in the bin folder: small shell scripts, or on Windows .exe files (launcher.cs says why).
function makeStandIns() {
  const script = path.join(__dirname, 'stand-in.js');
  if (!WINDOWS) {
    for (const name of CLIS) fs.writeFileSync(path.join(dir.bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" ${name} "$@"\n`, { mode: 0o755 });
    return;
  }
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const built = path.join(work, 'launcher.exe');
  const run = spawnSync(compiler, ['/nologo', `/out:${built}`, path.join(__dirname, 'launcher.cs')], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`could not build the stand-in CLIs: ${run.error ? run.error.message : lastLines(run.stdout, 3)}`);
  fs.writeFileSync(path.join(dir.bin, 'launcher.txt'), `${process.execPath}\r\n${script}\r\n`);
  for (const name of CLIS) fs.copyFileSync(built, path.join(dir.bin, `${name}.exe`));
}

// ---- the server ---------------------------------------------------------------------------------

let port = 0;
let server = null; // the running server's process
let serverUp = false; // whether it answered its health check, and was not stopped or found ended since
let startedOnce = false;
let standInsError = null; // why the stand-ins could not be made

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const found = probe.address().port;
      probe.close(() => resolve(found));
    });
  });
}

// One JSON request to the server. An answer that is not 2xx throws with the server's own words.
const api = (method, route, body) => request(port, TOKEN, method, route, body);

async function request(at, token, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${at}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(WAIT_MS),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${route} answered ${res.status}: ${data.error}`);
  return data;
}

// Asks until fn gives something truthy, and returns it. fn may throw while the thing is not there yet.
async function until(what, fn, ms = WAIT_MS) {
  const end = Date.now() + ms;
  let last = '';
  while (Date.now() < end) {
    try {
      const got = await fn();
      if (got) return got;
      last = '';
    } catch (e) {
      last = ` (${e.message})`;
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}${last}`);
}

// Starts the server the way the service does, and waits for its health check.
async function startServer() {
  const log = fs.openSync(serverLog, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { cwd: ROOT, env: serverEnv(), stdio: ['ignore', log, log] });
  fs.closeSync(log);
  let ended = null;
  child.once('error', (e) => { ended = e.message; });
  child.once('exit', (code, signal) => { ended = `it ended with ${signal || `code ${code}`}`; });
  server = child;
  const health = await until('/api/health', async () => {
    if (ended) return { ended };
    return api('GET', '/api/health');
  }, 60 * 1000);
  if (health.ended) throw new Error(`the server did not start: ${health.ended}\n${lastLines(fs.readFileSync(serverLog, 'utf8'), 6)}`);
  serverUp = true;
  startedOnce = true;
  return health;
}

// Stops only the server's own process, as a service restart does.
async function stopServer() {
  serverUp = false;
  if (serverEnded()) return;
  const gone = new Promise((resolve) => server.once('exit', resolve));
  server.kill();
  await Promise.race([gone, sleep(10 * 1000)]);
}

const serverEnded = () => !server || server.exitCode !== null || server.signalCode !== null;

// For a check that needs the server. When an earlier check ended it, it is started again. When it never started, the check shows
// as "not run", not as a failure of its own.
async function needServer() {
  if (serverUp && !serverEnded()) return;
  if (!startedOnce) throw notRun('the server is not running');
  await startServer();
}

const notRun = (why) => Object.assign(new Error(why), { notRun: true });

// ---- terminals ----------------------------------------------------------------------------------

// Opens a terminal the way Anvil's page does, types a command and waits for its answer. Returns the text on the terminal, which
// is also saved under the name given.
// Attaches to a terminal the way Anvil's page does. Gives { text, closed, send, close }: text() is all it has shown so far.
function openTerminal(at, token, agentId, cols) {
  const ws = new WebSocket(`ws://127.0.0.1:${at}/term/${encodeURIComponent(agentId)}?cols=${cols}&rows=40&token=${token}`);
  let text = '';
  let closed = '';
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => { text += typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8'); };
  ws.onclose = (e) => { closed = `the terminal closed: ${e.code} ${e.reason}`; };
  return { text: () => plain(text), closed: () => closed, send: (data) => ws.send(JSON.stringify({ type: 'input', data })), close: () => ws.close() };
}

async function runInTerminal(agentId, command, answer, saveAs) {
  const terminal = openTerminal(port, TOKEN, agentId, 120);
  const shows = (words) => until(`"${words}" on the terminal`, () => {
    if (terminal.text().includes(words)) return true;
    if (terminal.closed()) throw new Error(terminal.closed());
    return false;
  });
  try {
    await shows('stand-in shell ready');
    terminal.send(`${command}\r`);
    await shows(answer);
    return terminal.text();
  } finally {
    save(saveAs, terminal.text());
    terminal.close();
  }
}

// Sends a message to the terminal agent and waits for the stand-in's reply on its screen.
async function askAgent(id, message) {
  await api('POST', `/api/agents/${id}/send`, { text: message });
  return until(`the reply to "${message}"`, async () => {
    const { screen } = await api('GET', `/api/agents/${id}/read`);
    return screen.includes(`fake reply: ${message}`) ? screen : null;
  });
}

function ptyChild() {
  const term = require('node-pty').spawn(process.execPath, ['-p', '6*7*1000+1'], { cols: 80, rows: 24, cwd: os.tmpdir(), env: process.env });
  let text = '';
  term.onData((data) => { text += data; });
  term.onExit(({ exitCode }) => {
    // The last output may come just after the exit.
    setTimeout(() => {
      process.stdout.write(text);
      process.exit(text.includes('42001') ? 0 : exitCode || 1);
    }, 500);
  });
}

// ---- the checks ---------------------------------------------------------------------------------

const made = { terminal: null, headless: null, headed: null }; // the ids of what the checks started

function install() {
  const modules = path.join(ROOT, 'node_modules');
  // npm ci empties this folder first, and through a link that would be somebody else's.
  if (fs.lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) throw notRun('node_modules is a link, and npm ci would empty the folder it points to');
  const log = path.join(dir.logs, 'install.log');
  const fd = fs.openSync(log, 'w');
  // --foreground-scripts puts node-pty's own build output in the log. npm is a .cmd on Windows, which needs a shell.
  const run = spawnSync('npm ci --foreground-scripts --no-audit --no-fund', { cwd: ROOT, env: cleanEnv(), shell: true, stdio: ['ignore', fd, fd], timeout: INSTALL_MS });
  fs.closeSync(fd);
  if (run.status !== 0) throw new Error(`npm ci failed (${run.error ? run.error.message : `code ${run.status}`})\n${lastLines(fs.readFileSync(log, 'utf8'), 12)}`);
  // On a newer Node, Electron's own download step can end early and still report success. The installers run this too.
  const unpack = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'electron-unpack.js')], { cwd: ROOT, env: cleanEnv(), encoding: 'utf8', timeout: INSTALL_MS });
  if (unpack.status !== 0) throw new Error(`Electron could not be unpacked\n${lastLines(`${unpack.stdout}\n${unpack.stderr}`, 8)}`);
  return unpack.stdout.trim() ? `npm ci; ${unpack.stdout.trim()}` : 'npm ci';
}

function pty() {
  const run = spawnSync(process.execPath, [__filename, '--pty-child'], { env: cleanEnv(), encoding: 'utf8', timeout: 30 * 1000 });
  if (run.status !== 0) throw new Error(`node-pty did not run a program (${run.error ? run.error.message : `code ${run.status ?? run.signal}`})\n${lastLines(run.stderr || run.stdout, 24)}`);
  return 'node-pty ran a program and gave its output back';
}

async function start() {
  const health = await startServer();
  return `version ${health.version} answered /api/health`;
}

// The desktop app, on the running server. A fresh install shows the first run's list of AIs, which comes from the server.
async function page() {
  await needServer();
  const { _electron } = require('playwright');
  const errors = [];
  const app = await _electron.launch({
    executablePath: require('electron'),
    // The Linux runner does not let Electron's sandbox start. The app is the same without it.
    args: [...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--disable-gpu', path.join(ROOT, 'app', 'main.js')],
    env: cleanEnv({ ANVIL_URL: `http://127.0.0.1:${port}`, ANVIL_TOKEN: TOKEN, ANVIL_USER_DATA: path.join(work, 'profile'), ANVIL_DISABLE_GPU: '1', ANVIL_TMUX_SOCKET: socket }),
    timeout: 60 * 1000,
  });
  try {
    const win = await app.firstWindow({ timeout: 60 * 1000 });
    win.on('pageerror', (e) => errors.push(e.message));
    win.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    fs.mkdirSync(outDir, { recursive: true });
    const shoot = () => win.screenshot({ path: path.join(outDir, 'page.png'), animations: 'disabled', timeout: 30 * 1000 });
    try {
      await win.getByRole('heading', { name: 'Pick your AI' }).waitFor({ timeout: 30 * 1000 });
      await until('the live connection', () => win.evaluate(() => window.A.state.connected));
    } catch (e) {
      await shoot().catch(() => {}); // it shows how far the page came
      throw e;
    }
    await shoot();
    return `the desktop app shows the first run (page.png)${errors.length ? `, with ${errors.length} page errors (page.log)` : ''}`;
  } finally {
    if (errors.length) save('page.log', errors.join('\n'));
    const child = app.process();
    await Promise.race([app.close().catch(() => {}), sleep(10 * 1000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

// The app's own terminal tab: the first run's sign-in tab, where the stand-in codex opens this system's shell.
async function terminal() {
  await needServer();
  needStandIns();
  const { agentId } = await api('POST', '/api/setup/connect/codex', { again: true });
  await runInTerminal(agentId, 'node -p "6*7*1000+1"', '42001', 'terminal.txt');
  made.terminal = agentId;
  return 'a command typed in a tab ran in the shell, and its output came back';
}

function needStandIns() {
  if (standInsError) throw notRun(standInsError);
}

async function startAgent(mode, task) {
  await api('PUT', '/api/settings', { agents: { projectsRoot: dir.projects } });
  await api('POST', '/api/projects/add', { path: project });
  return api('POST', '/api/agents', { project: 'sample', mode, task });
}

async function headless() {
  await needServer();
  needStandIns();
  const { id } = await startAgent('headless', 'say hello');
  made.headless = id;
  const agent = await until('the agent to finish', async () => {
    const { agent: now } = await api('GET', `/api/agents/${id}/read`);
    return ['done', 'error'].includes(now.status) ? now : null;
  });
  // The stand-in repeats its task after some of Claude's own options, which it does not know.
  if (agent.status !== 'done' || !/^Did: .*say hello$/s.test(agent.lastMessage)) throw new Error(`the agent ended as ${agent.status}: ${agent.lastMessage}`);
  return 'it did its task and its answer came back';
}

async function headed() {
  await needServer();
  needStandIns();
  const { id } = await startAgent('headed', 'first task');
  await askAgent(id, 'second message');
  made.headed = id;
  return 'it started in a terminal and answered a message';
}

async function restart() {
  await needServer();
  await stopServer();
  await startServer();
  const ids = Object.values(made).filter(Boolean);
  const listed = (await api('GET', '/api/agents')).map((a) => a.id);
  const lost = ids.filter((id) => !listed.includes(id));
  if (lost.length) throw new Error(`the server came back without ${lost.length} of its ${ids.length} agents and tabs`);
  return `the server came back and still lists its ${ids.length} agents and tabs`;
}

async function terminalSurvives() {
  if (!made.terminal) throw notRun('no terminal tab was running before the restart');
  await needServer();
  const text = await runInTerminal(made.terminal, 'node -p "7*9*1000+1"', '63001', 'terminal-after-restart.txt');
  if (!text.includes('42001')) throw new Error('the tab answers, but what it showed before the restart is gone');
  return 'the same shell answered again, with its earlier output still there';
}

async function stopAgent() {
  if (!made.headed) throw notRun('no terminal agent was started');
  const stopped = await api('POST', `/api/agents/${made.headed}/stop`);
  if (stopped.status !== 'stopped') throw new Error('the agent did not stop');
  const { agent } = await api('GET', `/api/agents/${made.headed}/read`);
  if (agent.status !== 'stopped') throw new Error('the stopped status did not persist');
  return 'the terminal agent stopped and stayed stopped after reconnecting';
}

async function agentSurvives() {
  if (!made.headed) throw notRun('no terminal agent was running before the restart');
  await needServer();
  const screen = await askAgent(made.headed, 'third message');
  if (!screen.includes('fake reply: second message')) throw new Error('the agent answers, but what it said before the restart is gone');
  return 'the same agent answered again, with its earlier answers still there';
}

// The Project Manager answers a message, the MCP server named in the config it was given lists Anvil's tools, and the hook
// command that guards its tool calls runs and lets one through.
async function projectManager() {
  await needServer();
  needStandIns();
  await api('POST', '/api/pm/send', { text: 'platform check' });
  await until('the Project Manager\'s answer', async () => (await api('GET', '/api/state')).transcript.some((e) => String(e.text).includes('PM heard: platform check')), 60 * 1000);

  const { command, args, env } = JSON.parse(fs.readFileSync(path.join(dir.data, 'mcp.json'), 'utf8')).mcpServers.anvil;
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command, args, env: { ...serverEnv(), ...env }, stderr: 'pipe' });
  let said = '';
  transport.stderr?.on('data', (chunk) => { said += chunk; });
  const client = new Client({ name: 'platform-check', version: '1' });
  let tools;
  try {
    await client.connect(transport);
    tools = (await client.listTools()).tools.map((t) => t.name);
  } catch (e) {
    throw new Error(`the MCP server did not start: ${e.message}\n${lastLines(said, 8)}`);
  } finally {
    await client.close().catch(() => {});
  }
  for (const name of ['start_agent', 'list_projects']) if (!tools.includes(name)) throw new Error(`the MCP server does not list ${name}: ${tools.join(', ')}`);

  // The stand-in writes what it was started with in the PM's folder.
  const last = (name) => JSON.parse(fs.readFileSync(path.join(dir.data, 'pm', name), 'utf8').trim().split('\n').pop());
  const argv = last('launches.jsonl');
  const hook = JSON.parse(argv[argv.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command;
  // claude runs hook commands in Git Bash on Windows.
  const shell = WINDOWS ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '/bin/sh';
  const run = await runProgram(shell, ['-c', hook], { env: { ...serverEnv(), ...last('launch-env.jsonl') }, input: JSON.stringify({ tool_name: 'mcp__anvil__list_projects', tool_input: {} }) });
  if (run.status !== 0 || run.stdout.trim()) throw new Error(`the tool gate hook did not let a tool call through (exit ${run.status})\n${lastLines(`${run.stdout}\n${run.stderr}`, 8)}`);
  return `it answered, its MCP server lists ${tools.length} tools, and its tool gate hook ran`;
}

// Runs a program without blocking this process, so the server stays reachable and time limits still work.
function runProgram(file, args, { env, input, ms = 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), ms);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const CHECKS = [
  ['install', 'Clean install', install, INSTALL_MS + 5000],
  ['pty', 'The native terminal module works', pty],
  ['start', 'The server starts', start],
  ['page', 'The page loads', page, 3 * 60 * 1000],
  ['terminal', 'A terminal tab runs a command', terminal],
  ['headless', 'An agent runs in the background', headless],
  ['headed', 'An agent runs in a terminal', headed],
  ['restart', 'The server restarts', restart],
  ['terminal-survives', 'The terminal tab survives the restart', terminalSurvives],
  ['agent-survives', 'The terminal agent survives the restart', agentSurvives],
  ['stop-agent', 'The terminal agent can be stopped after a restart', stopAgent],
  ['pm', 'The Project Manager answers and has its tools', projectManager],
];
let windows = null; // the Windows checks and their clean-up (windows.js)
if (WINDOWS) {
  windows = require('./windows')({
    ROOT, outDir, dir, sleep, lastLines, save, until, request, openTerminal, runProgram, notRun,
    stopTestServer: stopEverything, packageDir: option('--package'),
  });
  CHECKS.push(...windows.checks);
}

// ---- results ------------------------------------------------------------------------------------

// Everything saved or printed goes through here: the results are public. The token is only good for this run's server, and it is
// taken out all the same, as is any other long hex text (the server makes tokens of that shape for the PM and the agents).
// Real sign-in text never goes into a result. Also remove query strings and code patterns, even next to other words.
const clean = (text) => String(text).replaceAll(TOKEN, '[token]').replace(/\b[0-9a-f]{40,}\b/gi, '[hex removed]')
  .replace(/(https?:\/\/[^\s"'<>?#|]+)[?#][^\s"'<>|]*/g, '$1?[removed]')
  .replace(/[A-Z0-9]{4,5}-[A-Z0-9]{4,6}/g, '[code]');

function save(name, text) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, name), `${clean(text)}\n`);
}

// Runs one check with a time limit. Never throws: the row says what happened.
async function runCheck([name, title, fn, ms = CHECK_MS]) {
  if (skip.has(name)) return { title, result: 'skipped', note: '', seconds: 0 };
  const from = Date.now();
  let timer;
  const row = { title, result: 'pass', note: '' };
  try {
    const limit = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`took more than ${ms / 1000} seconds`)), ms);
    });
    row.note = await Promise.race([Promise.resolve().then(fn), limit]);
  } catch (e) {
    row.result = e.notRun ? 'not run' : 'FAIL';
    row.note = e.message;
    if (serverUp && serverEnded()) {
      serverUp = false;
      row.note += `\nThe server ended during this check:\n${lastLines(fs.readFileSync(serverLog, 'utf8'), 6)}`;
    }
  }
  clearTimeout(timer);
  row.seconds = Math.round((Date.now() - from) / 1000);
  console.log(clean(`${row.result.padEnd(8)}${title} (${row.seconds} s)${row.note ? `\n        ${row.note.replaceAll('\n', '\n        ')}` : ''}`));
  return row;
}

function writeSummary(rows, final) {
  const cell = (text) => clean(plain(text)).replace(/[|<>&`\\]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\r?\n/g, '<br>');
  const text = [
    `### ${process.platform} ${process.arch}, ${os.release()}, Node ${process.versions.node}`,
    '',
    '| Check | Result | Seconds | Note |',
    '|---|---|---|---|',
    ...rows.map((r) => `| ${r.title} | ${r.result === 'FAIL' ? '**FAIL**' : r.result} | ${r.seconds} | ${cell(r.note)} |`),
    '',
  ].join('\n');
  save('summary.md', text);
  if (final && process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// Stops the test server's agents and tabs, then the server.
async function stopEverything() {
  if (serverUp) {
    for (const id of Object.values(made).filter(Boolean)) await api('POST', `/api/agents/${id}/stop`).catch(() => {});
  }
  await stopServer();
}

// Ends everything the checks started, and removes the work folder. Nothing here can change the result.
async function cleanUp() {
  await stopEverything();
  if (!WINDOWS) spawnSync('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore' });
  for (const name of fs.readdirSync(dir.logs)) save(name, fs.readFileSync(path.join(dir.logs, name), 'utf8'));
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.log(`the work folder is still there: ${e.message}`); // Windows keeps files that are in use
  }
}

async function main() {
  const unknown = [...skip, ...only].filter((name) => !CHECKS.some(([known]) => known === name));
  if (unknown.length) throw new Error(`no such check: ${unknown.join(', ')}. The checks: ${CHECKS.map(([known]) => known).join(', ')}`);
  for (const folder of [...Object.values(dir), project]) fs.mkdirSync(folder, { recursive: true });
  port = await freePort();
  try {
    makeStandIns();
  } catch (e) {
    standInsError = e.message;
  }
  const rows = [];
  for (const check of CHECKS) {
    if (only.size && !only.has(check[0])) continue;
    rows.push(await runCheck(check));
    writeSummary(rows, false); // a step that runs out of time still leaves what was found
  }
  writeSummary(rows, true);
  await windows?.cleanUp().catch((e) => console.log(`clean up: ${e.message}`));
  await cleanUp();
  const bad = rows.filter((r) => r.result === 'FAIL' || r.result === 'not run').length;
  console.log(`\n${rows.filter((r) => r.result === 'pass').length} passed, ${bad} failed or not run. Results: ${outDir}`);
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  console.error(clean(e.stack));
  process.exit(1);
});
