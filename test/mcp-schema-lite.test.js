'use strict';
// Schema-lite mode of bin/anvil-mcp (ANVIL_SCHEMA_LITE=1, set for the local model): tools/list drops the counts and patterns that
// llama-server's grammar cannot take, and the limits move into the description text. Normal mode is unchanged, and a call still
// checks the full zod schema. Starts the real server over stdio; the backend is not reached (no call gets that far).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const BIN = path.join(__dirname, '..', 'bin', 'anvil-mcp');

/** The tools a server lists, with its own environment only (the test's own ANVIL_SCHEMA_LITE never leaks in). */
async function listTools(lite) {
  const env = { ANVIL_URL: 'http://127.0.0.1:9', ANVIL_TOKEN: 'testtoken' };
  if (lite) env.ANVIL_SCHEMA_LITE = '1';
  const client = new Client({ name: 'anvil-mcp-schema-lite-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env }));
  try {
    const { tools } = await client.listTools();
    return { tools, client };
  } catch (err) {
    await client.close();
    throw err;
  }
}

/** Counts how many times a JSON key appears anywhere in a tool list. */
const countKey = (tools, key) => (JSON.stringify(tools).match(new RegExp(`"${key}"`, 'g')) || []).length;

test('normal mode still shows minItems and maxItems (the studio_3d_shape points list)', async () => {
  const { tools, client } = await listTools(false);
  try {
    assert.ok(tools.length > 100, 'the full tool list is there');
    assert.ok(countKey(tools, 'maxItems') > 0, 'maxItems is in the normal schemas');
    assert.ok(countKey(tools, 'minItems') > 0, 'minItems is in the normal schemas');
    const shape = tools.find((t) => t.name === 'studio_3d_shape');
    assert.equal(shape.inputSchema.properties.points.description, '[[x, z], ...] in meters, on the land');
    assert.equal(shape.inputSchema.properties.points.maxItems, 2000);
  } finally {
    await client.close();
  }
});

test('lite mode lists every tool with no minItems, maxItems, minLength, maxLength, pattern or uniqueItems anywhere', async () => {
  const { tools, client } = await listTools(true);
  try {
    assert.ok(tools.length > 100, 'the same tools are listed');
    for (const key of ['minItems', 'maxItems', 'minLength', 'maxLength', 'pattern', 'uniqueItems', 'minProperties', 'maxProperties']) {
      assert.equal(countKey(tools, key), 0, `no ${key} in any tool schema`);
    }
    // The limit is still written for the model, in the description of the array it applies to.
    const shape = tools.find((t) => t.name === 'studio_3d_shape');
    const points = shape.inputSchema.properties.points;
    assert.equal(points.description, '[[x, z], ...] in meters, on the land (at most 2000 items)');
    assert.equal(points.items.description, '(exactly 2 items)');
    // Properties named like the dropped keys are kept, and their schemas are still there.
    assert.equal(shape.inputSchema.properties.action.type, 'string', 'other properties keep their types');
  } finally {
    await client.close();
  }
});

test('lite mode keeps the same tool names, descriptions and required lists as normal mode', async () => {
  const normal = await listTools(false);
  const lite = await listTools(true);
  try {
    assert.deepEqual(lite.tools.map((t) => t.name), normal.tools.map((t) => t.name));
    for (let i = 0; i < normal.tools.length; i += 1) {
      assert.equal(lite.tools[i].description, normal.tools[i].description, `description of ${normal.tools[i].name}`);
      assert.deepEqual(lite.tools[i].inputSchema.required || [], normal.tools[i].inputSchema.required || [], `required of ${normal.tools[i].name}`);
    }
  } finally {
    await normal.client.close();
    await lite.client.close();
  }
});

test('lite mode still refuses a call that breaks the full schema (the limits hold on calls)', async () => {
  const { client } = await listTools(true);
  try {
    const r = await client.callTool({ name: 'studio_3d_shape', arguments: { action: 'list', points: [[1, 2, 3]] } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /to have <=2 items/);
  } finally {
    await client.close();
  }
});

test('listed schemas take no unknown fields and carry no 2^53 limit, and a text limit counts an emoji as two', async () => {
  const { tools, client } = await listTools(false);
  try {
    const brief = tools.find((t) => t.name === 'project_brief');
    assert.equal(brief.inputSchema.additionalProperties, false);
    assert.equal(countKey(tools, 'propertyNames'), 0);
    assert.ok(!JSON.stringify(tools).includes(String(Number.MAX_SAFE_INTEGER)), 'no 2^53 limit');
    const r = await client.callTool({ name: 'guest_reply', arguments: { text: '\u{1F600}'.repeat(1001) } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /at most 2000 character/);
  } finally {
    await client.close();
  }
});
