'use strict';
// The optional parts of Anvil (server/extras.js): the local model, the second Claude account, the opencode models, the
// wrappit command and computer use. On a machine without them the models, tools, buttons and panels that need them are not offered, and a new project is a plain git
// repo. On a machine with them everything shows. No real account, model or wrappit is touched.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { parseHTML } = require('linkedom');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { extras, extrasText, hasProgram } = require('../server/extras');
const { load, desktopRefusal } = require('../server/config');
const { PM_MODELS, offeredPmModels } = require('../server/settings');
const projectsModule = require('../server/projects');
const { tempDir } = require('./fake/temp-dir');

const REPO = path.join(__dirname, '..');
const NONE = { local: false, claude2: false, opencode: false, wrappit: false, desktop: false };
const ALL = { local: true, claude2: true, opencode: true, wrappit: true, desktop: true };
const optional = (id) => id.startsWith('local/') || id.startsWith('claude2/') || id.startsWith('opencode/');
const read = (name) => fs.readFileSync(path.join(REPO, 'app', 'renderer', name), 'utf8');

/** A folder with a link to each named program of this machine, to use as the whole PATH. */
function binWith(...names) {
  if (process.platform === 'win32' && names.includes('git')) return path.dirname(require('../server/programs').findProgram('git'));
  const dir = tempDir('anvil-extras-bin-');
  for (const name of names) fs.symlinkSync(execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim(), path.join(dir, name));
  return dir;
}

// ---- what this machine has ----

test('extras: nothing on a fresh machine, each part once it is there', () => {
  const bin = tempDir('anvil-extras-bin-');
  const claude2Dir = tempDir('anvil-extras-acct-');
  const config = { localModel: { configured: false }, claude2Dir, env: { PATH: bin } };
  assert.deepEqual(extras(config), NONE);
  assert.equal(extrasText(config), '');

  fs.writeFileSync(path.join(bin, 'wrappit'), 'not a program', { mode: 0o644 });
  assert.equal(hasProgram('wrappit', config.env), false, 'a file that cannot be run does not count');
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'wrappit.cmd'), '');
  else fs.chmodSync(path.join(bin, 'wrappit'), 0o755);
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'opencode.cmd' : 'opencode'), '', { mode: 0o755 });
  fs.writeFileSync(path.join(claude2Dir, '.credentials.json'), '{}');
  config.localModel.configured = true;
  config.desktopOn = true;
  assert.deepEqual(extras(config), ALL, 'looked up again on every call');
  assert.equal(extrasText(config), 'local,claude2,opencode,wrappit,desktop');
  config.opencodeBin = path.join(bin, 'missing');
  assert.equal(extras(config).opencode, false, 'the opencode program Anvil is set to run is the one looked for');
});

test('offeredPmModels leaves out the optional models that are missing', () => {
  assert.deepEqual(offeredPmModels(NONE), PM_MODELS.filter((id) => !optional(id)));
  assert.deepEqual(offeredPmModels(ALL), PM_MODELS);
  assert.equal(offeredPmModels({ local: true }).some((id) => id.startsWith('claude2/')), false);
  assert.deepEqual(offeredPmModels({ local: true }).filter(optional), ['local/qwen4-35b-a3b'], 'the local model does not bring the opencode ones');
});

// ---- the PM's tools (bin/anvil-mcp) ----

async function toolList(names) {
  const client = new Client({ name: 'anvil-extras-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(REPO, 'bin', 'anvil-mcp')],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: 'http://127.0.0.1:9', ANVIL_TOKEN: 'testtoken', ...(names === undefined ? {} : { ANVIL_EXTRAS: names }) },
  }));
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}
test('computer use can work only with ANVIL_DESKTOP=on, as root and with a desktop user; the config and the PM\'s tools follow', { skip: process.platform === 'win32' && 'Linux root and X11 only' }, async () => {
  const on = { ANVIL_DESKTOP: 'on', ANVIL_DESKTOP_USER: 'deskuser' };
  assert.equal(desktopRefusal(on, true), null);
  assert.match(desktopRefusal({ ANVIL_DESKTOP_USER: 'deskuser' }, true), /ANVIL_DESKTOP=on/);
  assert.match(desktopRefusal(on, false), /run as root/);
  const env = { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_TOKEN: 'tok' };
  assert.equal(load({ ...env, ANVIL_DESKTOP_USER: 'deskuser' }).desktopOn, false, 'a fresh install');
  assert.equal(load({ ...env, ...on }).desktopOn, process.getuid() === 0);

  const desktopTools = async (names) => (await toolList(names)).filter((t) => t.name.startsWith('desktop_')).length;
  assert.equal(await desktopTools('wrappit'), 0);
  assert.equal(await desktopTools('desktop'), 9);
});

const TODO_TOOLS = ['project_todos', 'add_todo', 'update_todo'];

test('anvil-mcp without the extras: no to-do tools, no local, opencode or second-account model in any tool', async () => {
  const tools = await toolList(undefined);
  assert.deepEqual(tools.filter((t) => TODO_TOOLS.includes(t.name)), []);
  const model = tools.find((t) => t.name === 'set_pm_model').inputSchema.properties.model;
  assert.equal(model.enum.some(optional), false);
  assert.ok(model.enum.includes('claude-opus-5-6') && model.enum.includes('codex/gpt-6.2-astra'));
  for (const name of ['set_pm_model', 'start_agent']) {
    const words = tools.find((t) => t.name === name).inputSchema.properties.model.description;
    assert.doesNotMatch(words, /claude2|second Claude|local\/|Qwen|opencode/, name);
  }
});

test('anvil-mcp with the extras: the tools and the models are there', async () => {
  const tools = await toolList('local,claude2,opencode,wrappit');
  assert.equal(tools.filter((t) => TODO_TOOLS.includes(t.name)).length, 3);
  const model = tools.find((t) => t.name === 'set_pm_model').inputSchema.properties.model;
  assert.deepEqual(model.enum, PM_MODELS);
  assert.match(model.description, /opencode\/glm-5\.3-flash-free.*local\/qwen4-35b-a3b.*claude2\//);
});

// ---- the page ----

/** Runs the named renderer files on index.html with a small A. Returns A, the document and the events the page sent. */
function page(...files) {
  const { window, document } = parseHTML(read('index.html'));
  const sent = [];
  const A = (window.A = { state: { settings: {}, projects: [], selectedProject: null }, on() {}, emit: (name) => sent.push(name), $: (sel) => document.querySelector(sel) });
  window.anvil = {};
  for (const file of files) new Function('window', 'document', read(file))(window, document);
  return { A, document, sent };
}

test('the page lists the local, opencode and second-account models only when the server has them', () => {
  const { A, sent } = page('settings.js');
  const ids = () => A.PM_MODELS.map(([id]) => id);
  assert.equal(ids().some(optional) || A.MODELS.some(optional), false, 'none before the server says so');
  A.setExtras(undefined);
  assert.deepEqual(sent, [], 'an unchanged list sends no event');

  A.setExtras(ALL);
  assert.deepEqual([...ids()].sort(), [...PM_MODELS].sort(), 'the page and the server offer the same models');
  assert.equal(ids().indexOf('local/qwen4-35b-a3b'), ids().indexOf('opencode/glm-5.3-flash-free') + 1);
  assert.equal(ids().indexOf('opencode/glm-5.3-flash-free'), ids().indexOf('claude-fable-5-2') + 1);
  assert.ok(ids().slice(-5).every((id) => id.startsWith('claude2/')) && A.MODELS.includes('claude2/claude-opus-5-6'));
  assert.deepEqual(sent, ['pm.models']);
  A.setExtras(ALL);
  assert.equal(ids().length, PM_MODELS.length, 'a second snapshot adds nothing twice');

  A.setExtras({ local: true });
  assert.equal(ids().indexOf('local/qwen4-35b-a3b'), ids().indexOf('claude-fable-5-2') + 1, 'the same place without opencode');
  assert.equal(ids().some((id) => id.startsWith('opencode/')), false);

  A.setExtras({ claude2: true });
  assert.equal(ids().some((id) => id.startsWith('local/')), false);
  A.setExtras(NONE);
  assert.equal(ids().some(optional) || A.MODELS.some(optional), false, 'gone again');
});

test('the To do panel stays hidden without the wrappit command', async () => {
  const { A, document } = page('settings.js', 'todos.js');
  const asked = [];
  Object.assign(A, { enc: encodeURIComponent, get: async (url) => { asked.push(url); return []; } });
  A.todos.render = () => {};
  A.state.projects = [{ name: 'alpha', path: '/p/alpha' }];
  A.state.selectedProject = '/p/alpha';
  const panel = document.querySelector('#todo-panel');
  await A.todos.load();
  assert.equal(panel.classList.contains('hidden'), true);
  assert.deepEqual(asked, [], 'the server is not asked');
  A.setExtras({ wrappit: true });
  await A.todos.load();
  assert.equal(panel.classList.contains('hidden'), false);
  assert.equal(asked.length, 1);
});

// ---- new projects ----

/** The projects module on temp folders, with bin as the whole PATH. */
function projectsOn(bin) {
  const root = tempDir('anvil-extras-proj-');
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const logs = [];
  const projects = projectsModule.create({
    config: { home, wrappitProjectsFile: path.join(root, 'none.json'), env: { ...require('../server/programs').baseEnv(), PATH: bin, HOME: home, ANVIL_CLAUDE_PROJECTS: path.join(root, 'claude') } },
    settings: { get: () => ({ agents: { projectsRoot: path.join(root, 'made') } }) },
    bus: new EventEmitter(),
    log: (msg) => logs.push(msg),
  });
  return { projects, logs, dir: path.join(root, 'made', 'delta') };
}

test('a new project without the wrappit command is a folder with its own git repo, on the list', async () => {
  const { projects, logs, dir } = projectsOn(binWith('git', 'du'));
  const made = await projects.create({ name: 'delta', description: 'Delta counts birds.' });
  assert.equal(made.path, dir);
  assert.equal(made.summary, 'Delta counts birds.');
  assert.ok(fs.existsSync(path.join(dir, '.git', 'HEAD')));
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# delta\n\nDelta counts birds.\n');
  assert.equal(fs.existsSync(path.join(dir, '.wrappit')), false);
  assert.deepEqual(projects.list().map((p) => p.name), ['delta']);

  await projects.refresh('delta');
  assert.equal((await projects.brief('delta')).todos.length, 0);
  assert.deepEqual(logs.filter((l) => /wrappit|to-dos|notes/.test(l)), [], 'nothing complains that wrappit is missing');
  await assert.rejects(projects.create({ name: 'delta' }), /already exists/);
  await projects.close();
});

test('a new project without git says so and leaves no folder behind', async () => {
  const { projects, dir } = projectsOn(tempDir('anvil-extras-bin-'));
  await assert.rejects(projects.create({ name: 'delta' }), /git is not installed/);
  assert.equal(fs.existsSync(dir), false);
  await projects.close();
});
