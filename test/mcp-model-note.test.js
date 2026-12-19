'use strict';
// bin/anvil-mcp start_agent: a modelNote in the backend's answer (the agent was moved to another carrier) is added to the tool
// result as a "Note:" line, and nothing is added when there is none. A stub backend answers; nothing real is touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const BIN = path.join(__dirname, '..', 'bin', 'anvil-mcp');
const NOTE = 'Claude is out of usage, so this agent runs on codex/gpt-6.2-astra instead of claude-opus-5-5';
let stub;
let client;

before(async () => {
  stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const agent = { id: 'a-333333', name: 'anvil-3', projectName: 'anvil', mode: 'headless', status: 'working' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body.task === 'swap' ? { ...agent, modelNote: NOTE } : agent));
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  client = new Client({ name: 'anvil-mcp-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { ANVIL_LOCAL_FILE: '/nonexistent-anvil-local', ANVIL_URL: `http://127.0.0.1:${stub.address().port}`, ANVIL_TOKEN: 'testtoken' },
  }));
});

after(async () => {
  if (client) await client.close();
  await new Promise((resolve) => stub.close(resolve));
});

test('start_agent adds the backend\'s modelNote as a Note line', async () => {
  const res = await client.callTool({ name: 'start_agent', arguments: { project: 'anvil', task: 'swap', mode: 'headless' } });
  assert.equal(res.content[0].text, `Started anvil-3 [a-333333] in anvil (headless). Status: working.\nNote: ${NOTE}`);
});

test('start_agent without a modelNote answers as before', async () => {
  const res = await client.callTool({ name: 'start_agent', arguments: { project: 'anvil', task: 'plain', mode: 'headless' } });
  assert.equal(res.content[0].text, 'Started anvil-3 [a-333333] in anvil (headless). Status: working.');
});
