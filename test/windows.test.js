'use strict';
// The Windows side, as far as it can be checked on any system: where files go, how programs are found and started, the command
// lines the AI CLIs get, and what scripts/install.ps1 says. Whether it all works on Windows is what test/platform/ shows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./fake/temp-dir');
const { paths } = require('../server/paths');
const programs = require('../server/programs');
const { CARRIERS, isCli, installCommand } = require('../server/carrier-defs');
const codex = require('../server/agent-codex');
const projects = require('../server/projects');
const permissions = require('../server/permissions');

const REPO = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');

/** An empty file that may be run. */
function program(dir, name, text = '') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

test('paths: Windows keeps everything under %LOCALAPPDATA%\\Anvil', () => {
  const places = paths({ LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' }, 'win32');
  assert.equal(places.root, 'C:\\Users\\sam\\AppData\\Local\\Anvil');
  for (const [name, value] of Object.entries(places)) assert.ok(value.startsWith(places.root), `${name} is ${value}`);
  assert.equal(paths({ USERPROFILE: 'C:\\Users\\sam' }, 'win32').root, places.root);
});

test('paths: Linux keeps its places', () => {
  const places = paths({}, 'linux');
  assert.deepEqual([places.config, places.data, places.run, places.tokenFile], ['/etc/anvil', '/var/lib/anvil', '/run/anvil', '/etc/anvil/token']);
});

test('programs: Windows finds .exe and .cmd on the path and in the installers\' folders, not a bare script', () => {
  const home = tempDir('anvil-win-');
  const env = { Path: path.join(home, 'bin'), USERPROFILE: home, LOCALAPPDATA: path.join(home, 'local') };
  const find = (name) => programs.findProgram(name, { env, platform: 'win32' });
  program(path.join(home, 'bin'), 'codex'); // the shell script npm leaves next to codex.cmd
  assert.equal(find('codex'), null);
  assert.equal(find('claude'), null);
  assert.equal(find('claude.exe'), null);
  const claude = program(path.join(home, '.local', 'bin'), 'claude.exe');
  const agy = program(path.join(home, 'local', 'agy', 'bin'), 'agy.exe');
  const cmd = program(path.join(home, 'bin'), 'codex.cmd');
  assert.deepEqual([find('claude'), find('agy'), find('codex')], [claude, agy, cmd]);
});

test('programs: a .cmd runs through cmd.exe, and never with text cmd.exe would read', () => {
  const home = tempDir('anvil-win-');
  const cmd = program(home, 'tool.cmd', '@echo off\r\n');
  const options = { env: { PATH: home, ComSpec: 'C:\\Windows\\System32\\cmd.exe', USERPROFILE: home }, platform: 'win32' };
  const run = programs.command(['tool', '--version'], options);
  assert.equal(run.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(run.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.ok(run.args[3].includes(cmd) && run.args[3].includes('--version'));
  assert.throws(() => programs.command(['tool', 'a & del *'], options), /cmd\.exe/);
  assert.deepEqual(programs.terminalArgv(['tool', 'x'], options), ['C:\\Windows\\System32\\cmd.exe', '/d', '/c', cmd, 'x']);
  assert.deepEqual(programs.command(['tool', 'a & b'], { platform: 'linux' }), { file: 'tool', args: ['a & b'], options: {} });
  assert.deepEqual(programs.terminalArgv(['tool'], { platform: 'linux' }), ['tool']);
});

test('programs: an npm shim is stepped past, so any text can be passed', () => {
  const home = tempDir('anvil-win-');
  const script = program(path.join(home, 'node_modules', 'tool'), 'cli.js');
  program(home, 'tool.cmd', '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n');
  const run = programs.command(['tool', 'say "hello" & more'], { env: { PATH: home, USERPROFILE: home }, platform: 'win32' });
  assert.deepEqual(run, { file: process.execPath, args: [script, 'say "hello" & more'], options: {} });
});

test('programs: a Windows program gets the variables Windows needs, and rule paths in Claude\'s form', () => {
  const env = { SystemRoot: 'C:\\Windows', Path: 'C:\\x', SECRET: 'no' };
  assert.deepEqual(programs.baseEnv(env, 'win32'), { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(programs.baseEnv(env, 'linux'), {});
  assert.equal(programs.rulePath('C:\\Users\\sam\\x', 'win32'), '//c/Users/sam/x');
  assert.equal(programs.rulePath('/etc/anvil/token', 'linux'), '//etc/anvil/token');
});

test('every CLI has a Windows install command, the README\'s PowerShell kind; Linux keeps its own', () => {
  for (const [id, def] of Object.entries(CARRIERS).filter(([name]) => isCli(name))) {
    assert.match(installCommand(def, 'win32'), /irm https:\/\/\S+\.ps1 \| iex$/, id);
    assert.equal(installCommand(def, 'linux'), def.install, id);
    assert.match(installCommand(def, 'linux'), /^curl /, id);
  }
});

test('codex in a tab: Windows uses Node where Linux uses sh and env', () => {
  const config = { home: '/h', repoDir: REPO };
  const agent = { id: 'a1', model: 'codex/gpt-test', effort: 'high', projectPath: path.join(REPO, 'x') };
  const linux = codex.codexHeadedArgv('codex', config, agent, 'task', null, 'linux');
  assert.equal(linux[0], '/bin/sh');
  assert.match(linux[2], /^exec env -i /);
  const windows = codex.codexHeadedArgv('codex', config, agent, 'task', null, 'win32');
  assert.deepEqual(windows.slice(0, 2), [process.execPath, path.join(REPO, 'bin', 'anvil-clean-env.js')]);
  assert.equal(windows[3], 'codex');
  assert.ok(windows.some((a) => a.startsWith('hooks.Stop=') && a.includes('command="node \\"')), 'the hook starts with node');
  assert.ok(!windows.includes('/bin/sh'));
});

test('anvil-clean-env.js passes on only the named variables', () => {
  const script = 'console.log(JSON.stringify([process.env.KEPT, process.env.DROPPED, process.env.TERM]))';
  const run = spawnSync(process.execPath, [path.join(REPO, 'bin', 'anvil-clean-env.js'), 'KEPT,TERM', process.execPath, '-e', script], { env: { PATH: process.env.PATH, KEPT: 'yes', DROPPED: 'no' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), ['yes', null, 'xterm-256color']);
});

test('claude\'s folder name for a project: every mark becomes a dash on Windows', () => {
  assert.equal(projects.claudeSlug('C:\\Users\\sam\\my app', 'win32'), 'C--Users-sam-my-app');
});

test('what does not run on Windows is refused with a plain reason', () => {
  const on = permissions.allOn();
  assert.deepEqual(permissions.routeRefusal({ permissions: on }, '/api/desktop', { platform: 'win32' }), { status: 403, error: 'Desktop control does not run on Windows.' });
  assert.match(permissions.routeRefusal({ permissions: on }, '/stream', { socket: true, platform: 'win32' }).error, /does not run on Windows/);
  assert.equal(permissions.routeRefusal({ permissions: on }, '/api/desktop', { platform: 'linux' }), null);
  const shown = permissions.describe({}, { desktopOn: false, sharedBrowserOn: false }).meta.map((m) => m.id);
  assert.ok(!shown.includes('desktop') && !shown.includes('sharedBrowser'));
});

test('install.ps1 checks for Node and git, needs no administrator, and only stops Anvil from its own folder', () => {
  const script = read('scripts', 'install.ps1');
  for (const words of ['winget install OpenJS.NodeJS.LTS', 'winget install Git.Git', '22.12.0', 'npm ci', '[switch]$Uninstall', 'SetAccessRuleProtection($true, $false)', 'Protect-AnvilPath $data $true', 'Protect-AnvilPath $file $false', 'DoNotVerify', 'CreationDate -gt $cur.CreationDate', 'the server on port $port is still answering']) {
    assert.ok(script.includes(words), words);
  }
  assert.doesNotMatch(script, /RunAs|#Requires -RunAsAdministrator|HKLM:|New-Service|taskkill/i);
  // Every stop names paths in this folder.
  const stops = script.match(/Stop-OwnProcess @\([^)]*\)/g);
  assert.ok(stops.length >= 3);
  for (const stop of stops) assert.match(stop, /^Stop-OwnProcess @\("\$repo\\[^,]*(, "\$repo\\[^"]*")?\)$/);
  assert.equal(script.match(/Stop-Process/g).length, 1);
});

test('the README\'s Windows steps are the installer\'s', () => {
  const readme = read('README.md');
  const windows = readme.slice(readme.indexOf('## Windows'), readme.indexOf('## First run'));
  for (const words of ['winget install OpenJS.NodeJS.LTS', 'winget install Git.Git', 'scripts\\install.ps1', 'scripts\\install.ps1 -Uninstall', 'git pull', 'experimental']) {
    assert.ok(windows.includes(words), words);
  }
});

test('public Windows results omit sign-in text on success and failure, even when words run together', async () => {
  for (const id of ['codex', 'muse']) {
    for (const stage of ['login', 'failed']) {
      const saved = [];
      const prompt = 'Enter code TEST-1234Then visit https://example.invalid/?private';
      const { checks } = require('./platform/windows')({
        readToken: () => '',
        save: (...args) => saved.push(args),
        sleep: async () => {},
        request: async () => ({ carriers: [{ id, installed: true }], stage, message: prompt, agentId: 'test' }),
        openTerminal: () => ({
          closed: () => stage === 'failed' ? prompt : '',
          text: () => '> ' + CARRIERS[id].login.join(' ') + '\n' + prompt,
          close() {},
        }),
      });
      const run = checks.find(([key]) => key === 'win-' + id)[2];
      const result = await run().catch((e) => e.message);
      assert.match(result, stage === 'login' ? /prompt appeared/ : /did not get/);
      assert.doesNotMatch(result, /TEST|1234|private|example/);
      assert.deepEqual(saved, []);
    }
  }
});

test('an explicit JS runner can receive arbitrary text directly, while PATH ignores bare JS files', () => {
  const dir = tempDir('anvil-script-');
  const file = program(dir, 'runner.js');
  const opts = { platform: 'win32', env: { PATH: dir, USERPROFILE: dir } };
  assert.equal(programs.findProgram('runner', opts), null);
  assert.equal(programs.findProgram(file, opts), file);
  const args = [file, 'two words & more'];
  assert.deepEqual(programs.terminalArgv(args, opts), [process.execPath, ...args]);
  assert.deepEqual(programs.command(args, opts), { file: process.execPath, args, options: {} });
});

test('Windows secret files require a drive path without streams, device names or traversal', () => {
  const { local } = require('../server/secret-path');
  assert.ok(local('D:/My Files/example.txt'));
  for (const file of ['D:/x/../file', 'D:/x/file:stream', 'D:/x/NUL.txt', '//server/share/file', 'D:relative', '//?/C:/device']) {
    assert.equal(local(file), false, file);
  }
});
