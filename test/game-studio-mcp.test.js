'use strict';
// Game Studio's MCP tools (bin/anvil-mcp): the six game_* tools, the main PM's set, a project PM's set under ANVIL_GAME (its own
// game only, game_new not offered, no game argument in the schemas), and the sizes of the replies. The stub backend is the real
// Game Studio store (createStudio in a temp home), so the replies are the ones Anvil would send. Nothing touches a real Anvil.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const REPO = path.join(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'anvil-mcp');
const TOKEN = 'game-mcp-test-token';
const GAME_TOOLS = ['game_get', 'game_inbox', 'game_new', 'game_set', 'game_tell', 'game_where'];

let studio;
let stub;
let stubUrl;
let home;
// Every request the stub got: { method, path, body }.
let seen = [];

/** The stub's answer: the tool routes and the project list, through the real store. Anything else is a 404. */
function route(method, p, body) {
  let m;
  try {
    if (method === 'POST' && (m = /^\/api\/studio\/game\/(where|get|set|new|tell|inbox)$/.exec(p))) return { status: 200, json: studio.gameTool(m[1], body) };
    if (method === 'GET' && p === '/api/studio/games') return { status: 200, json: studio.gameList() };
    return { status: 404, json: { error: `no route ${method} ${p}` } };
  } catch (err) {
    return { status: err.status || 500, json: { error: err.message } };
  }
}

function handleStub(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : undefined;
    seen.push({ method: req.method, path: url.pathname, body });
    const answer = req.headers.authorization !== `Bearer ${TOKEN}` ? { status: 401, json: { error: 'unauthorized' } } : route(req.method, url.pathname, body);
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.json));
  });
}

/** An MCP client on bin/anvil-mcp, with the given environment (the stub's address and token are added). */
async function connect(env = {}) {
  const client = new Client({ name: 'anvil-mcp-game-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: { ANVIL_URL: stubUrl, ANVIL_TOKEN: TOKEN, ...env } }));
  return client;
}

/** Calls one tool: its text and whether it is an error. */
async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  return { text: res.content[0].text, isError: res.isError === true };
}

async function toolsOf(client) {
  const { tools } = await client.listTools();
  return tools;
}

const clients = [];
async function open(env) {
  const c = await connect(env);
  clients.push(c);
  return c;
}

before(async () => {
  const { createStudio } = await import(path.join(REPO, 'server', 'studio', 'routes.mjs'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-game-mcp-test-'));
  studio = createStudio({ home, bus: new EventEmitter() });
  studio.gameNew('Alpha Quest');
  studio.gameNew('Beta Quest');
  stub = http.createServer(handleStub);
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubUrl = `http://127.0.0.1:${stub.address().port}`;
});

after(async () => {
  for (const c of clients) await c.close();
  await new Promise((resolve) => stub.close(resolve));
  studio.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('the main PM is offered the six game tools, with the game argument and short descriptions', async () => {
  const client = await open({});
  const tools = await toolsOf(client);
  const names = tools.map((t) => t.name);
  for (const name of GAME_TOOLS) assert.ok(names.includes(name), `${name} is offered`);
  const where = tools.find((t) => t.name === 'game_where');
  assert.ok(where.inputSchema.properties.game, 'the game argument is there');
  assert.ok(where.description.length < 200, `the description is short (${where.description.length})`);
  for (const t of tools.filter((x) => x.name.startsWith('game_'))) assert.ok(t.description.length < 200, t.name);
});

test('the main PM: where, get, set, tell and inbox reply in short plain text, and the selected game answers', async () => {
  const client = await open({});
  const before = seen.length;
  const where = await call(client, 'game_where', { query: 'where does the boss go' });
  assert.equal(where.isError, false);
  assert.match(where.text.split('\n')[0], /add blockout\/enemies\/boss$/);
  assert.equal(seen[before].path, '/api/studio/game/where');
  assert.ok(where.text.length < 600, `where: ${where.text.length} bytes`);

  const get = await call(client, 'game_get', { address: 'blockout/enemies/roster' });
  assert.match(get.text, /^blockout\/enemies\/roster \[todo\] Enemy list/);
  assert.ok(get.text.length < 1600);

  const sec = await call(client, 'game_get', { address: 'blockout/enemies' });
  assert.match(sec.text, /^blockout\/enemies Enemies and dangers\n/);
  assert.ok(!sec.text.includes('Each enemy type'), 'a section has no item text');
  const stage = await call(client, 'game_get', { address: 'checks/blockout' });
  assert.match(stage.text, /^checks\/blockout Blockout checks \(0\/5 done\)\npromise \[todo\] /);
  const check = await call(client, 'game_set', { address: 'checks/blockout/promise', status: 'done', text: 'One verb: push the crate.' });
  assert.equal(check.text, 'Updated checks/blockout/promise (rev 2).');

  const set = await call(client, 'game_set', { address: 'blockout/enemies/strawling', text: 'Hops on the spot.' });
  assert.equal(set.text, 'Added blockout/enemies/strawling (rev 3).');
  assert.equal(seen.at(-1).body.address, 'blockout/enemies/strawling', 'the selected game is Beta Quest, the last made');

  const tell = await call(client, 'game_tell', { game: 'Beta Quest', text: 'Boss phase two, please.' });
  assert.match(tell.text, /^Sent to Beta Quest \(#1\)\.$/);
  const inbox = await call(client, 'game_inbox', { n: 3 });
  assert.match(inbox.text, /^#1 main>proj \d\d:\d\d Boss phase two, please\.$/);
});

test('the main PM: a game named that is not there is an error that names the games', async () => {
  const client = await open({});
  const r = await call(client, 'game_get', { game: 'Gamma', address: 'blockout' });
  assert.equal(r.isError, true);
  assert.match(r.text, /No game "Gamma"\. Games: g-alpha-quest \(Alpha Quest\), g-beta-quest \(Beta Quest\)\./);
  const bad = await call(client, 'game_set', { address: 'blockout/enemys/x', text: 'a' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /No section "enemys"\. Sections: pitch/);
});

test('game_new: starts a game from the template, one line, and the main PM is the only one offered it', async () => {
  const client = await open({});
  const r = await call(client, 'game_new', { name: 'Gamma Quest' });
  assert.match(r.text, /^Started "Gamma Quest" as g-gamma-quest from the Blockout template\./);
  assert.ok(r.text.length < 200);
});

test('a project PM with ANVIL_GAME: its own game only, no game_new, and its messages go up', async () => {
  const client = await open({ ANVIL_PM_ROLE: 'project', ANVIL_GAME: 'g-alpha-quest' });
  const tools = await toolsOf(client);
  const names = tools.map((t) => t.name);
  for (const name of ['game_where', 'game_get', 'game_set', 'game_tell', 'game_inbox']) assert.ok(names.includes(name), `${name} is offered`);
  assert.ok(!names.includes('game_new'), 'a project PM starts no game');
  assert.ok(tools.find((t) => t.name === 'game_where').inputSchema.properties.game, 'the game argument is there, to be refused if it is another game');

  const where = await call(client, 'game_where', { query: 'dragon kin' });
  assert.match(where.text, /nothing matches/);
  const set = await call(client, 'game_set', { address: 'blockout/enemies/dragon-kin', title: 'Dragon kin', text: 'Breathes fire.' });
  assert.equal(set.text, 'Added blockout/enemies/dragon-kin (rev 2).');
  assert.equal(studio.gameGet('g-beta-quest').sections.find((s) => s.id === 'enemies').items.some((i) => i.id === 'dragon-kin'), false, 'Beta Quest is untouched');
  assert.equal(studio.gameGet('g-alpha-quest').sections.find((s) => s.id === 'enemies').items.some((i) => i.id === 'dragon-kin'), true);

  const other = await call(client, 'game_get', { game: 'g-beta-quest', address: 'blockout' });
  assert.equal(other.isError, true);
  assert.equal(other.text, 'This PM works on g-alpha-quest only.');
  const sent = seen.length;
  await call(client, 'game_get', { game: 'g-beta-quest', address: 'blockout' });
  assert.equal(seen.length, sent, 'a refused game is never sent to Anvil');

  const up = await call(client, 'game_tell', { text: 'Dragon kin is in. Want fire rules?' });
  assert.equal(up.text, 'Sent up to the main PM (#1).');
  assert.equal(studio.gameGet('g-alpha-quest').rev > 1, true);
  assert.equal(seen.at(-1).body.from, 'project');
  const main = await open({});
  assert.match((await call(main, 'game_inbox', { game: 'g-alpha-quest' })).text, /^#1 proj>main \d\d:\d\d Dragon kin is in\. Want fire rules\?$/);
});

test('a project PM with no ANVIL_GAME: none of the game tools', async () => {
  const client = await open({ ANVIL_PM_ROLE: 'project' });
  const names = (await toolsOf(client)).map((t) => t.name);
  for (const name of GAME_TOOLS) assert.ok(!names.includes(name), `${name} is not offered`);
});

test('reply sizes: the replies the PM gets are small (sample printed)', async (t) => {
  const client = await open({ ANVIL_PM_ROLE: 'project', ANVIL_GAME: 'g-alpha-quest' });
  const where = await call(client, 'game_where', { query: 'how big can the download be' });
  const get = await call(client, 'game_get', { address: 'blockout/tech/download' });
  const set = await call(client, 'game_set', { address: 'blockout/tech/download', text: '40 MB at most, first load.', status: 'draft' });
  const samples = { game_where: where.text, game_get: get.text, game_set: set.text };
  for (const [name, text] of Object.entries(samples)) t.diagnostic(`${name} (${Buffer.byteLength(text)} bytes):\n${text}`);
  assert.ok(Buffer.byteLength(where.text) < 600);
  assert.ok(Buffer.byteLength(set.text) < 120);
  assert.ok(Buffer.byteLength(get.text) < 1700);
});
