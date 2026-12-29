'use strict';
process.env.ANVIL_OWNER_NAME = 'Sam'; // the owner's name in the PM prompt, as in test/pm.test.js
// Tests for server/permissions.js and the switches' real stops: the PM and worker command lines, the Codex and Muse flags, the
// start refusal, the routes and the sockets. The all-on checks compare with what Anvil built before the switches existed
// (test/fixtures/permissions-*-before.json, taken from the code before this change). The safe defaults are the fresh install's.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const P = require('../server/permissions.js');
const codex = require('../server/agent-codex.js');
const museRun = require('../server/agent-muse.js');
const settingsModule = require('../server/settings.js');
const { pmArgv, REPO } = require('./fixtures/pm-argv.js');
const { bootServer } = require('./fixtures/server-boot.js');
const { ALL_ON } = require('./fixtures/all-on-permissions.js');

const readFixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const normalize = (value) => JSON.parse(JSON.stringify(value).split(REPO).join('<REPO>').split(process.execPath).join('<NODE>'));
const valuesAfter = (argv, flag) => {
  const i = argv.indexOf(flag);
  assert.ok(i >= 0, `missing ${flag}`);
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j += 1) out.push(argv[j]);
  return out;
};
const withSettings = (permissions) => ({ get: () => ({ permissions }) });

test('the safe defaults for a fresh install (contract values)', () => {
  assert.deepEqual(P.DEFAULTS, {
    projectFolders: [],
    runCommands: 'ask',
    startAgents: 'ask-edits',
    readOutside: false,
    internet: true,
    gitCommit: 'off',
    desktop: false,
    sharedBrowser: false,
    voice: false,
    outside: false,
  });
  assert.deepEqual(settingsModule.DEFAULTS.permissions, P.DEFAULTS);
});

test('allOn is the owner\'s Anvil: every switch on, the projects root as the folder', () => {
  assert.deepEqual(P.allOn('/work/root'), {
    projectFolders: ['/work/root'], runCommands: 'on', startAgents: 'on', readOutside: true, internet: true, gitCommit: 'on',
    desktop: true, sharedBrowser: true, voice: true, outside: true,
  });
  assert.deepEqual(ALL_ON, { ...P.allOn(), projectFolders: [] });
});

test('validate keeps only the given keys, cleans folders, and refuses bad values', () => {
  assert.deepEqual(P.validate({ runCommands: 'off', projectFolders: [' /work/a ', '/work/b/'] }), {
    runCommands: 'off', projectFolders: ['/work/a', '/work/b'].map((p) => path.resolve(p)),
  });
  const bad = [
    [{ nope: true }, 'unknown permission'],
    [{ runCommands: 'maybe' }, 'runCommands must be'],
    [{ startAgents: 'yes' }, 'startAgents must be'],
    [{ internet: 'yes' }, 'internet must be true or false'],
    [{ projectFolders: ['relative/path'] }, 'absolute folder path'],
    [{ projectFolders: ['/a', '/a'] }, 'must not repeat'],
    [{ projectFolders: 'x' }, 'list of at most'],
    [null, 'permissions must be an object'],
  ];
  for (const [input, text] of bad) {
    assert.throws(() => P.validate(input), (e) => e.status === 400 && e.message.includes(text), JSON.stringify(input));
  }
});

test('of: a missing block is all on (test stubs only), a saved block fills in the defaults', () => {
  assert.deepEqual(P.of({ get: () => ({}) }), P.allOn());
  assert.deepEqual(P.of(withSettings({ runCommands: 'off' })), { ...P.DEFAULTS, runCommands: 'off' });
});

test('commit with git is on or off; an older "ask" is still taken, and counts and shows as off', () => {
  assert.deepEqual(P.META.find((m) => m.id === 'gitCommit').options, ['on', 'off']);
  assert.deepEqual(P.validate({ gitCommit: 'ask' }), { gitCommit: 'off' });
  assert.throws(() => P.validate({ gitCommit: 'maybe' }), /gitCommit must be on, off/);
  assert.equal(P.of(withSettings({ gitCommit: 'ask' })).gitCommit, 'off');
  assert.equal(P.describe(withSettings({ gitCommit: 'ask' })).values.gitCommit, 'off');
  assert.equal(P.of(withSettings({ gitCommit: 'on' })).gitCommit, 'on');
});

test('of: a whole settings object gives its permissions block over DEFAULTS, and none of its other keys', () => {
  const allOn = P.allOn('/srv/projects');
  const settings = { setup: { done: true }, pm: { model: 'pm-model' }, agents: { model: 'agent-model' }, owner: { name: 'Sam' }, permissions: allOn };
  const values = P.of(settings);
  assert.deepEqual(values, { ...P.DEFAULTS, ...allOn });
  for (const key of ['setup', 'pm', 'agents', 'owner']) assert.equal(key in values, false, `${key} is not a switch`);
  assert.deepEqual(P.describe(settings).values, values);
  assert.deepEqual(P.of({ permissions: { runCommands: 'off' } }), { ...P.DEFAULTS, runCommands: 'off' });
});

test('describe lists the ten switches in order, with labels, kinds and an enforced entry for each carrier', () => {
  const { values, meta } = P.describe(withSettings({ desktop: true }));
  assert.deepEqual(meta.map((m) => m.id), [
    'projectFolders', 'runCommands', 'startAgents', 'readOutside', 'internet', 'gitCommit', 'desktop', 'sharedBrowser', 'voice', 'outside',
  ]);
  assert.equal(values.desktop, true);
  assert.equal(values.voice, false);
  for (const m of meta) {
    assert.ok(m.label && m.explain, m.id);
    assert.deepEqual(Object.keys(m.enforced).sort(), ['agy', 'claude', 'codex', 'muse', 'opencode']);
    for (const v of Object.values(m.enforced)) assert.ok(v === true || (typeof v === 'string' && v.length > 0), `${m.id}: ${v}`);
  }
  const without = P.describe(withSettings({}), { desktopOn: false }).meta.map((m) => m.id);
  assert.deepEqual(without, meta.map((m) => m.id).filter((id) => id !== 'desktop'), 'no desktop control switch where it cannot work');
  assert.deepEqual(meta.find((m) => m.id === 'runCommands').options, ['on', 'ask', 'off']);
  // Server-side switches are enforced for every carrier; the CLI-level ones name the carrier that cannot be stopped.
  assert.equal(meta.find((m) => m.id === 'voice').enforced.agy, true);
  assert.equal(typeof meta.find((m) => m.id === 'readOutside').enforced.codex, 'string');
});

test('claude worker flags: all on is exactly what was built before (auto mode, nothing denied)', () => {
  assert.deepEqual(P.workerClaudeFlags(P.allOn('/work'), { headless: true }), ['--permission-mode', 'auto']);
  assert.deepEqual(P.workerClaudeFlags(P.allOn('/work'), { headless: false }), []);
});

test('claude worker flags: headless safe defaults edit the project only (acceptEdits), stop the risky commands, git writes and the system folders', () => {
  const flags = P.workerClaudeFlags(P.DEFAULTS, { headless: true });
  assert.deepEqual(flags.slice(-2), ['--permission-mode', 'acceptEdits']);
  const deny = valuesAfter(flags, '--disallowedTools');
  for (const rule of P.RISKY_BASH) assert.ok(deny.includes(rule), rule);
  assert.ok(deny.includes('Bash(git push:*)') && deny.includes('Bash(git commit:*)'));
  assert.ok(!deny.includes('Bash'), 'ask does not stop every command');
  assert.ok(!deny.includes('WebFetch'), 'internet is on by default');
  for (const rule of ['Edit(//etc/**)', 'Write(//etc/**)', 'Edit(~/.ssh/**)', 'Write(~/.ssh/**)']) assert.ok(deny.includes(rule), rule);
  // A headless run cannot ask, so the commands and web tools the switches allow are pre-approved (deny still wins).
  assert.deepEqual(valuesAfter(flags, '--allowedTools'), ['Bash', 'WebFetch', 'WebSearch']);
  // The flags end on the permission mode, so the task after them is never read as a tool name.
  assert.equal(flags.indexOf('--allowedTools') < flags.indexOf('--permission-mode'), true);
});

test('claude headed workers keep the CLI ask-before-edit mode: nothing added for ask-edits', () => {
  const headed = P.workerClaudeFlags(P.DEFAULTS, { headless: false });
  assert.equal(headed.includes('--permission-mode'), false);
  assert.equal(headed.includes('--allowedTools'), false);
  assert.deepEqual(valuesAfter(headed, '--disallowedTools').filter((r) => r.startsWith('Edit') || r.startsWith('Write')), []);
});

test('claude headless: readOutside on drops the system-folder denies; runCommands off pre-approves no Bash', () => {
  const open = P.workerClaudeFlags({ ...P.DEFAULTS, readOutside: true }, { headless: true });
  assert.equal(valuesAfter(open, '--disallowedTools').some((r) => r.startsWith('Edit(//etc')), false);
  const noShell = P.workerClaudeFlags({ ...P.DEFAULTS, runCommands: 'off' }, { headless: true });
  assert.deepEqual(valuesAfter(noShell, '--allowedTools'), ['WebFetch', 'WebSearch']);
  assert.ok(valuesAfter(noShell, '--disallowedTools').includes('Bash'));
});

test('claude worker flags block each switch that is off', () => {
  assert.deepEqual(valuesAfter(P.workerClaudeFlags({ ...P.allOn(), runCommands: 'off' }, { headless: false }), '--disallowedTools').includes('Bash'), true);
  const web = valuesAfter(P.workerClaudeFlags({ ...P.allOn(), internet: false }, { headless: false }), '--disallowedTools');
  assert.deepEqual(web, ['WebFetch', 'WebSearch']);
  const commit = valuesAfter(P.workerClaudeFlags({ ...P.allOn(), gitCommit: 'off' }, { headless: false }), '--disallowedTools');
  assert.deepEqual(commit, ['Bash(git commit:*)', 'Bash(git push:*)']);
  // A task after the flags is never read as a tool name: the deny list is always followed by another flag.
  const headless = P.workerClaudeFlags({ ...P.allOn(), runCommands: 'off' }, { headless: true });
  assert.equal(headless[headless.indexOf('--permission-mode')], '--permission-mode');
});

test('the PM: only runCommands off and internet off add deny rules', () => {
  assert.deepEqual(P.pmDisallowed(P.allOn()), []);
  assert.deepEqual(P.pmDisallowed(P.DEFAULTS), []);
  assert.deepEqual(P.pmDisallowed({ ...P.allOn(), runCommands: 'off', internet: false }), ['Bash', 'WebFetch', 'WebSearch']);
});

test('projectAllowed: inside a project folder or the projects root only, unless readOutside is on', () => {
  const root = '/work/sub';
  const p = { ...P.DEFAULTS, projectFolders: ['/work/extra'] };
  assert.equal(P.projectAllowed(p, '/work/extra/app', root), true);
  assert.equal(P.projectAllowed(p, '/work/sub/app', root), true);
  assert.equal(P.projectAllowed(p, '/work/sub', root), true);
  assert.equal(P.projectAllowed(p, '/work/extra2/app', root), false, 'a sibling with the same start is not inside');
  assert.equal(P.projectAllowed(p, '/home/else/app', root), false);
  assert.equal(P.projectAllowed({ ...p, readOutside: true }, '/home/else/app', root), true);
});

test('routeRefusal: a feature that is off answers 403 on its route or socket, and the others pass', () => {
  const off = withSettings({});
  assert.equal(P.routeRefusal(off, '/api/desktop/click').status, 403);
  assert.match(P.routeRefusal(off, '/api/desktop/click').error, process.platform === 'win32' ? /Desktop control does not run on Windows/ : /Desktop control is off/);
  assert.equal(P.routeRefusal(off, '/audio', { socket: true }).status, 403);
  assert.equal(P.routeRefusal(off, '/stream', { socket: true }).status, 403);
  assert.equal(P.routeRefusal(off, '/api/state'), null);
  assert.equal(P.routeRefusal(withSettings({ desktop: true, voice: true, sharedBrowser: true }), '/api/desktop')?.status, process.platform === 'win32' ? 403 : undefined);
});

test('outsideSaved reads the outside switch from the local file, then the saved settings, with the defaults under both', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-perm-outside-'));
  try {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const localFile = path.join(dir, 'local.json');
    const env = { ANVIL_HOME: home, ANVIL_LOCAL_FILE: localFile };
    assert.equal(P.outsideSaved(env), false, 'a fresh install listens nowhere');
    fs.writeFileSync(localFile, JSON.stringify({ settingsDefaults: { permissions: { outside: true } } }));
    assert.equal(P.outsideSaved(env), true, 'the local file turns it on');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ permissions: { outside: false } }));
    assert.equal(P.outsideSaved(env), false, 'the saved settings win over the local file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex: all on builds the same argv as before the switches (headless, resume, headed, headed without a task)', { skip: process.platform === 'win32' && 'Unix argv fixture. Windows launcher arguments are covered in windows.test.js' }, () => {
  const before = readFixture('permissions-codex-argv-before.json');
  const agent = { id: 'a-1', model: 'codex/gpt-6.3-astra', effort: null, projectPath: '/work/proj' };
  const config = { home: '/h', repoDir: REPO };
  const all = P.allOn('/work');
  const now = {
    headless: codex.codexArgs(agent, 'do it', null, all),
    resume: codex.codexArgs(agent, 'more', 'thread-1', all),
    headed: codex.codexHeadedArgv('/usr/bin/codex', config, agent, 'task', all),
    headedNoTask: codex.codexHeadedArgv('/usr/bin/codex', config, agent, '', all),
  };
  assert.deepEqual(normalize(now), before);
});

test('codex: runCommands off turns the shell off; ask keeps it in the workspace-write sandbox; headless never asks', () => {
  const agent = { id: 'a-1', model: 'codex/gpt-6.3-astra', effort: null, projectPath: '/work/proj' };
  const defaults = codex.codexArgs(agent, 'x', null, P.DEFAULTS);
  assert.ok(defaults.includes('approval_policy=never'));
  assert.ok(defaults.includes('workspace-write'));
  assert.equal(defaults.includes('shell_tool'), false, 'ask keeps the shell');
  const off = codex.codexArgs(agent, 'x', null, { ...P.DEFAULTS, runCommands: 'off' });
  assert.equal(off[off.indexOf('shell_tool') - 1], '--disable');
  const on = codex.codexArgs(agent, 'x', null, { ...P.allOn(), startAgents: 'on' });
  assert.ok(on.includes('approval_policy=never'));
  assert.equal(on.includes('shell_tool'), false);
  const headed = codex.codexHeadedArgv('/usr/bin/codex', { home: '/h', repoDir: REPO }, agent, 'task', { ...P.allOn(), runCommands: 'off' });
  assert.ok(headed.includes('shell_tool'));
  const headedAsk = codex.codexHeadedArgv('/usr/bin/codex', { home: '/h', repoDir: REPO }, agent, 'task', P.DEFAULTS);
  assert.equal(headedAsk.includes('shell_tool'), false);
  assert.equal(headedAsk[headedAsk.indexOf('-a') + 1], 'on-request');
});

test('muse: all on builds the same argv as without switches; runCommands and internet map to Muse flags', () => {
  const base = { model: 'muse/some-model', sessionId: 'sess-1', prompt: 'do it' };
  const plain = museRun.museArgs(base);
  assert.deepEqual(museRun.museArgs({ ...base, perms: P.allOn('/work') }), plain);
  assert.ok(plain.includes('never'));
  // Headless: a run cannot answer, so approval is never asked; the shell stays on in Muse's sandbox under ask.
  const ask = museRun.museArgs({ ...base, perms: P.DEFAULTS });
  assert.equal(ask[ask.indexOf('--approval-mode') + 1], 'never');
  assert.equal(ask.includes('--disable-shell'), false);
  const off = museRun.museArgs({ ...base, perms: { ...P.allOn(), runCommands: 'off', internet: false } });
  assert.ok(off.includes('--disable-shell') && off.includes('--disable-web-tools'));
  // The PM's own Muse run is unchanged by the switches (it never had a shell or web tools).
  const pmRun = museRun.museArgs({ ...base, pm: { bridge: '/b.js' }, perms: P.DEFAULTS });
  assert.equal(pmRun[pmRun.indexOf('--approval-mode') + 1], 'never');
});

test('the main PM: all on gives the argv before the switches; the safe defaults give the same; runCommands off denies Bash', async () => {
  const before = readFixture('permissions-pm-argv-before.json');
  const all = await pmArgv({ settings: { permissions: ALL_ON } });
  // Windows denies reads under the user profile instead of /var/lib. Check its rules separately.
  const flags = (argv) => process.platform === 'win32'
    ? argv.map((arg, i) => argv[i - 1] === '--settings' ? JSON.parse(arg).hooks : arg)
    : argv;
  assert.deepEqual(flags(all), flags(before));
  // The safe defaults change only the desktop notes (desktop is off by default), so the rest of the argv is the same.
  const defaults = await pmArgv({ settings: { permissions: P.DEFAULTS } });
  assert.deepEqual(defaults.slice(0, -1), all.slice(0, -1));
  assert.equal(defaults.at(-1).includes('with the desktop_* tools'), false);
  const off = await pmArgv({ settings: { permissions: { ...P.DEFAULTS, runCommands: 'off', internet: false } } });
  assert.deepEqual(valuesAfter(off, '--disallowedTools'), ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch']);
});

test('the PM gets the desktop notes only while the desktop switch is on', async () => {
  const notes = 'with the desktop_* tools'; // a line of server/desktop/pm.md, after the owner's name is filled in
  const withDesktop = await pmArgv({ settings: { permissions: { ...P.DEFAULTS, desktop: true } } });
  const without = await pmArgv({ settings: { permissions: P.DEFAULTS } });
  const prompt = (argv) => argv[argv.indexOf('--append-system-prompt') + 1];
  assert.ok(prompt(withDesktop).includes(notes));
  assert.equal(prompt(without).includes(notes), false);
});

test('the server refuses what is off: desktop routes 403, the voice socket 403, start_agent refused, folder outside refused', async (t) => {
  const outsideFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-perm-proj-'));
  fs.mkdirSync(path.join(outsideFolder, '.wrappit'), { recursive: true });
  fs.writeFileSync(path.join(outsideFolder, '.wrappit', 'PROJECT.md'), '# Outside\n');
  const srv = await bootServer({ projects: [outsideFolder] });
  t.after(async () => {
    await srv.close();
    fs.rmSync(outsideFolder, { recursive: true, force: true });
  });
  const desktop = await srv.api('GET', '/api/desktop');
  assert.equal(desktop.status, 403);
  assert.match(desktop.body.error, process.platform === 'win32' ? /Desktop control does not run on Windows/ : /Desktop control is off/);
  assert.equal((await srv.api('POST', '/api/desktop/click', { x: 1, y: 1 })).status, 403);
  const started = await srv.api('POST', '/api/agents', { project: outsideFolder, mode: 'headless', task: 'x' });
  assert.equal(started.status, 403);
  assert.match(started.body.error, /outside the folders Anvil may use/);
  await new Promise((resolve) => {
    const ws = new (require('ws'))(`ws://127.0.0.1:${srv.port}/audio?token=${srv.token}`);
    ws.on('unexpected-response', (req, res) => {
      assert.equal(res.statusCode, 403);
      resolve();
    });
    ws.on('open', () => { throw new Error('the voice socket opened while voice is off'); });
    ws.on('error', () => resolve());
  });
});

test('PUT /api/setup/permissions: saves the switches, refuses bad ones, and says when a restart is needed', async (t) => {
  const srv = await bootServer({});
  t.after(() => srv.close());
  const put = await srv.api('PUT', '/api/setup/permissions', { values: { startAgents: 'off' } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.body.values.startAgents, 'off');
  assert.deepEqual(put.body.restartNeeded, []);
  const saved = JSON.parse(fs.readFileSync(path.join(srv.home, 'settings.json'), 'utf8'));
  assert.equal(saved.permissions.startAgents, 'off');
  const refused = await srv.api('POST', '/api/agents', { project: 'anything', mode: 'headless', task: 'x' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /Starting coding agents is off/);
  assert.equal((await srv.api('PUT', '/api/setup/permissions', { values: { startAgents: 'maybe' } })).status, 400);
  const outside = await srv.api('PUT', '/api/setup/permissions', { values: { outside: true } });
  assert.deepEqual(outside.body.restartNeeded, ['outside']);
});

test('the guest server does not listen while the outside switch is off', async (t) => {
  const guestPort = await (async () => {
    const s = net.createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const { port } = s.address();
    await new Promise((r) => s.close(r));
    return port;
  })();
  const srv = await bootServer({ env: { ANVIL_GUEST_PORT: String(guestPort) } });
  t.after(() => srv.close());
  assert.ok(srv.logs.some((line) => line.includes('guest server off: the outside switch is off')), srv.logs.join('\n').slice(0, 400));
  const connected = await new Promise((resolve) => {
    const c = net.connect(guestPort, '127.0.0.1');
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
  assert.equal(connected, false);
});

test('the settings file keeps the defaults for a switch that was never saved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-perm-settings-'));
  try {
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const s = settingsModule.create({ config: { home }, bus: { emit() {} } });
    assert.deepEqual(s.get().permissions, P.DEFAULTS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
