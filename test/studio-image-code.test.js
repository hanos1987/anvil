'use strict';
process.env.ANVIL_CLAUDE2_DIR = process.env.ANVIL_CLAUDE2_DIR || '/nonexistent-anvil-test'; // never the real second-account folder
// Tests for Studio's code renderer (image_render_code) without a browser: the pure helpers the PM's code can call (mix, clamp,
// smoothstep, fract, hash, noise, fbm), the colour rules and the error texts (app/renderer/imagecode-lib.js), the region and
// argument checks, the registry entry (schema, description, validation, the image edit it asks for) and the MCP tool that wraps it.
// The sandbox itself (the worker, the CSP, the time limit) is proven in a browser: test/e2e/studio-image-code.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const L = require('../app/renderer/imagecode-lib.js');

// ---- helpers the PM's code can call ----
test('clamp, mix, smoothstep and fract do the arithmetic the shaders expect', () => {
  assert.equal(L.clamp(-2, 0, 1), 0);
  assert.equal(L.clamp(0.4, 0, 1), 0.4);
  assert.equal(L.clamp(9, 0, 1), 1);
  assert.equal(L.mix(10, 20, 0.25), 12.5);
  assert.equal(L.smoothstep(0, 1, -1), 0);
  assert.equal(L.smoothstep(0, 1, 2), 1);
  assert.equal(L.smoothstep(0, 1, 0.5), 0.5);
  assert.equal(L.smoothstep(2, 2, 1), 0, 'an empty edge is a step');
  assert.equal(L.smoothstep(2, 2, 3), 1);
  assert.ok(Math.abs(L.fract(-0.25) - 0.75) < 1e-12, 'fract of a negative number wraps up');
  assert.equal(L.fract(3.5), 0.5);
});

test('hash is 0 to 1, the same for the same input, and different for neighbours', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const v = L.hash(i, i * 3, 7);
    assert.ok(v >= 0 && v < 1, `hash ${v}`);
    seen.add(v);
  }
  assert.ok(seen.size > 190, 'the values spread out');
  assert.equal(L.hash(4, 5), L.hash(4, 5));
  assert.notEqual(L.hash(4, 5), L.hash(5, 4));
});

test('noise is 0 to 1, smooth, and its lattice points are the hash values', () => {
  for (let i = 0; i < 400; i++) {
    const v = L.noise(i * 0.137, i * 0.291, i * 0.053);
    assert.ok(v >= 0 && v <= 1, `noise ${v}`);
  }
  assert.ok(Math.abs(L.noise(3, 4) - L.hash(3, 4, 0)) < 1e-12, 'a whole-number point is the hash there');
  const a = L.noise(1.2, 3.4), b = L.noise(1.2001, 3.4);
  assert.ok(Math.abs(a - b) < 1e-3, 'nearby points give nearby values');
});

test('fbm is 0 to 1, adds finer octaves, and takes 1 to 8 octaves', () => {
  for (let i = 0; i < 200; i++) {
    const v = L.fbm(i * 0.3, i * 0.7, 1.5, 6);
    assert.ok(v >= 0 && v <= 1, `fbm ${v}`);
  }
  assert.equal(L.fbm(2.5, 1.5, 0, 1), L.noise(2.5, 1.5, 0), 'one octave is plain noise');
  assert.equal(L.fbm(2.5, 1.5, 0, 99), L.fbm(2.5, 1.5, 0, 8), 'more than 8 counts as 8');
  assert.equal(L.fbm(2.5, 1.5), L.fbm(2.5, 1.5, 0, 4), 'the default is 4 octaves');
  assert.notEqual(L.fbm(2.5, 1.5, 0, 1), L.fbm(2.5, 1.5, 0, 5));
});

test('the helper names are the list the PM is given', () => {
  assert.deepEqual(L.PARAMS, ['x', 'y', 'w', 'h', 't', 'sample', 'mix', 'clamp', 'smoothstep', 'fract', 'hash', 'noise', 'fbm']);
  assert.deepEqual(Object.keys(L.HELPERS).sort(), ['clamp', 'fbm', 'fract', 'hash', 'mix', 'noise', 'smoothstep']);
  for (const name of Object.keys(L.HELPERS)) assert.ok(L.HELPER_NOTES.includes(name), `${name} is in the notes`);
});

// ---- colours ----
test('toRGBA takes [r,g,b], [r,g,b,a], typed arrays and hex strings, clamped to 0 to 1', () => {
  assert.deepEqual(L.toRGBA([1, 0.5, 0]), [1, 0.5, 0, 1]);
  assert.deepEqual(L.toRGBA([0.2, 0.4, 0.6, 0.8]), [0.2, 0.4, 0.6, 0.8]);
  assert.deepEqual(L.toRGBA([2, -1, 0.5]), [1, 0, 0.5, 1], 'out-of-range channels are clamped');
  assert.deepEqual(L.toRGBA(new Float32Array([0, 1, 0])), [0, 1, 0, 1]);
  assert.deepEqual(L.toRGBA('#ff8000'), [1, 128 / 255, 0, 1]);
  assert.deepEqual(L.toRGBA('#f80'), [1, 136 / 255, 0, 1]);
  assert.deepEqual(L.toRGBA('#00000080'), [0, 0, 0, 128 / 255]);
  assert.deepEqual(L.toRGBA('#0f08'), [0, 1, 0, 136 / 255]);
  assert.deepEqual(L.toRGBA('  #ffffff  '), [1, 1, 1, 1], 'spaces around a hex color are allowed');
});

test('toRGBA says in words what is wrong with a result', () => {
  assert.throws(() => L.toRGBA(5), { message: 'returned the number 5, not [r,g,b], [r,g,b,a] or a hex color string' });
  assert.throws(() => L.toRGBA(undefined), { message: 'returned nothing (undefined), not [r,g,b], [r,g,b,a] or a hex color string' });
  assert.throws(() => L.toRGBA(null), /returned null, not/);
  assert.throws(() => L.toRGBA({ r: 1 }), /returned an object, not/);
  assert.throws(() => L.toRGBA(() => 1), /returned a function, not/);
  assert.throws(() => L.toRGBA(Promise.resolve([0, 0, 0])), /returned a Promise \(the render cannot wait\)/);
  assert.throws(() => L.toRGBA('red'), /returned the text "red", which is not a hex color like '#ff8800'/);
  assert.throws(() => L.toRGBA('#ff880'), /not a hex color/, 'five digits is no color');
  assert.throws(() => L.toRGBA([1, 0]), /returned 2 numbers, but it takes 3/);
  assert.throws(() => L.toRGBA([1, 0, 0, 0, 0]), /returned 5 numbers/);
  assert.throws(() => L.toRGBA([1, NaN, 0]), /channel 2 is NaN, not a number from 0 to 1/);
  assert.throws(() => L.toRGBA([1, 'x', 0]), /channel 2 is the text "x", not a number from 0 to 1/);
  assert.throws(() => L.toRGBA([1, 0, 0.5, true]), /channel 4 is the boolean true/);
});

test('parseHex accepts 3, 4, 6 and 8 digits and nothing else', () => {
  assert.deepEqual(L.parseHex('#fff'), L.parseHex('#ffffff'));
  assert.deepEqual(L.parseHex('#ff88'), [1, 1, 136 / 255, 136 / 255]);
  assert.equal(L.parseHex('nope'), null);
  assert.equal(L.parseHex('#ffffffff')[3], 1);
  assert.equal(L.parseHex('#ffffff00')[3], 0);
  assert.equal(L.parseHex('#fffff'), null);
  assert.equal(L.parseHex('ff8800'), null, 'the # is needed');
});

// ---- error texts ----
test('the error texts start the same way every time', () => {
  assert.equal(L.at(7.9, 3.2, 'boom'), 'render_code error at pixel 7,3: boom');
  assert.equal(L.syntaxError('Unexpected token }'), 'render_code syntax error: Unexpected token }');
  assert.equal(L.timeoutError(20001.4, 20000), 'render_code stopped after 20001 ms (limit 20000 ms). Make the function cheaper, use a smaller region, or fewer samples.');
  assert.equal(L.errText(new Error('x')), 'x');
  assert.equal(L.errText('thrown text'), 'thrown text');
  assert.equal(L.errText(null), 'null');
});

test('a shader log is counted from the first line of the PM\'s shader, not the wrapper', () => {
  // The wrapper puts the PM's first line on line 7 (six header lines).
  assert.equal(L.shaderLog("ERROR: 0:7: 'x' : undeclared identifier"), "ERROR line 1: 'x' : undeclared identifier");
  assert.equal(L.shaderLog("ERROR: 0:9: 'y' : bad\nERROR: 0:12: 'z' : worse"), "ERROR line 3: 'y' : bad\nERROR line 6: 'z' : worse");
  assert.equal(L.shaderLog('   '), 'no log');
  assert.equal(L.shaderError('link', 'no good'), 'render_code shader link failed: no good');
});

// ---- anti-aliasing points ----
test('subpixel: sample 0 is the corner, the others lie inside the pixel and differ', () => {
  assert.deepEqual(L.subpixel(0), [0, 0]);
  const pts = [];
  for (let i = 0; i < 16; i++) {
    const [u, v] = L.subpixel(i);
    assert.ok(u >= 0 && u < 1 && v >= 0 && v < 1, `sample ${i} inside the pixel`);
    pts.push(`${u.toFixed(6)},${v.toFixed(6)}`);
  }
  assert.equal(new Set(pts).size, 16, 'no two samples are the same point');
  assert.deepEqual(L.subpixel(1).map((n) => Math.round(n * 1000) / 1000), [0.5, 0.333]);
});

// ---- shaders ----
test('checkShader asks for mainImage and no #version; wrapShader adds the header and the entry point', () => {
  assert.equal(L.checkShader('void mainImage(out vec4 fragColor, in vec2 fragCoord) { fragColor = vec4(1.0); }'), null);
  assert.match(L.checkShader('vec4 main2() { return vec4(0.0); }'), /must define void mainImage/);
  assert.match(L.checkShader('#version 300 es\nvoid mainImage(out vec4 f, in vec2 c) {}'), /leave out #version/);
  assert.match(L.checkShader('   '), /must be text/);
  assert.match(L.checkShader(12), /must be text/);
  const w = L.wrapShader('void mainImage(out vec4 f, in vec2 c) { f = vec4(1.0); }');
  assert.ok(w.startsWith('#version 300 es\n'));
  assert.ok(w.includes('uniform vec3 iResolution;') && w.includes('uniform float iTime;'));
  assert.ok(/void main\(\) \{/.test(w));
  assert.equal(w.split('\n')[6], 'void mainImage(out vec4 f, in vec2 c) { f = vec4(1.0); }', 'the PM\'s first line is line 7');
});

// ---- regions and arguments ----
test('clipRegion: no region is the whole picture; a region is cut to the picture and says so', () => {
  assert.deepEqual(L.clipRegion(undefined, 320, 240), { x: 0, y: 0, w: 320, h: 240, clipped: false });
  assert.deepEqual(L.clipRegion({ x: 10, y: 20, w: 30, h: 40 }, 320, 240), { x: 10, y: 20, w: 30, h: 40, clipped: false });
  assert.deepEqual(L.clipRegion({ x: -5, y: 230, w: 20, h: 20 }, 320, 240), { x: 0, y: 230, w: 15, h: 10, clipped: true });
  assert.throws(() => L.clipRegion({ x: 400, y: 0, w: 10, h: 10 }, 320, 240), /outside the image \(320×240 px\)/);
  assert.throws(() => L.clipRegion({ x: 0, y: 0, w: 0, h: 10 }, 320, 240), /at least 1/);
  assert.throws(() => L.clipRegion({ x: 0, y: 0, w: 'a', h: 10 }, 320, 240), /needs numbers/);
  assert.throws(() => L.clipRegion(7, 320, 240), /must be an object/);
});

test('a region over 16 million pixels is refused with the limit', () => {
  assert.equal(L.clipRegion({ x: 0, y: 0, w: 4096, h: 4096 }, 8192, 8192).w, 4096, 'exactly 16 million is fine');
  assert.throws(() => L.clipRegion({ x: 0, y: 0, w: 5000, h: 4000 }, 8192, 8192), /The region is 5000×4000 px\. The limit is 16 million pixels/);
});

test('checkRender needs code or shader, not both, and checks each option', () => {
  const ok = L.checkRender({ code: 'return [0, 0, 0];' }, 320, 240);
  assert.deepEqual(ok, { mode: 'code', code: 'return [0, 0, 0];', shader: null, region: { x: 0, y: 0, w: 320, h: 240, clipped: false }, t: 0, samples: 1, maxMs: 20000, name: 'Code render' });
  assert.throws(() => L.checkRender({}, 320, 240), /Give code \(the body of a function that returns a color\) or shader/);
  assert.throws(() => L.checkRender({ code: 'return 1;', shader: 'void mainImage(out vec4 f, in vec2 c) {}' }, 320, 240), /Give code or shader, not both/);
  assert.throws(() => L.checkRender({ code: '   ' }, 320, 240), /code must be text/);
  assert.throws(() => L.checkRender({ code: 'x'.repeat(20001) }, 320, 240), /code is 20001 characters\. The limit is 20000/);
  assert.throws(() => L.checkRender({ shader: 'nothing here' }, 320, 240), /must define void mainImage/);
  assert.throws(() => L.checkRender({ code: 'return 1;', samples: 0 }, 320, 240), /samples must be a whole number from 1 to 16/);
  assert.throws(() => L.checkRender({ code: 'return 1;', samples: 1.5 }, 320, 240), /whole number/);
  assert.throws(() => L.checkRender({ code: 'return 1;', samples: 17 }, 320, 240), /from 1 to 16/);
  assert.equal(L.checkRender({ code: 'return 1;', samples: 16 }, 320, 240).samples, 16);
  assert.throws(() => L.checkRender({ code: 'return 1;', t: NaN }, 320, 240), /t \(time in seconds\) must be a number/);
  assert.throws(() => L.checkRender({ code: 'return 1;', max_ms: 50 }, 320, 240), /max_ms must be from 100 to 60000/);
  assert.throws(() => L.checkRender({ code: 'return 1;', max_ms: 60001 }, 320, 240), /max_ms/);
  assert.equal(L.checkRender({ code: 'return 1;', max_ms: 1500.4 }, 320, 240).maxMs, 1500);
  assert.equal(L.checkRender({ code: 'return 1;', layer_name: '  Sky  ' }, 320, 240).name, 'Sky');
  assert.equal(L.checkRender({ code: 'return 1;', layer_name: 'x'.repeat(100) }, 320, 240).name.length, 60);
  assert.equal(L.checkRender({ code: 'return 1;', layer_name: '   ' }, 320, 240).name, 'Code render');
});

test('a shader ignores samples and keeps the time', () => {
  const s = L.checkRender({ shader: 'void mainImage(out vec4 f, in vec2 c) { f = vec4(1.0); }', samples: 8, t: 2.5, region: { x: 4, y: 4, w: 8, h: 8 } }, 320, 240);
  assert.equal(s.mode, 'shader');
  assert.equal(s.samples, 1);
  assert.equal(s.t, 2.5);
  assert.equal(s.code, null);
  assert.deepEqual(s.region, { x: 4, y: 4, w: 8, h: 8, clipped: false });
});

// ---- the registry: the tool, its schema, the checks and the image edit ----
async function registry() {
  return import('../server/studio/registry.mjs');
}
const SHADER = 'void mainImage(out vec4 fragColor, in vec2 fragCoord) { fragColor = vec4(1.0); }';
// A fake of the page's side: the image document and the one op the registry asks for. It records what was asked.
function fakeCtx({ image = { width: 320, height: 240, layers: [{ id: 'L1', name: 'Background', file: null, x: 0, y: 0, w: 0, h: 0, opacity: 1, blend: 'normal', visible: true, locked: false }], active: 'L1', nextId: 2, selection: null, title: 'T' }, reply } = {}) {
  const asked = [];
  const steps = [];
  const ws = {
    state: { image, assets: [] },
    mutate(label, by, fn) {
      steps.push(label);
      const s = { image: ws.state.image };
      const out = fn(s);
      ws.state.image = s.image;
      return out;
    },
  };
  const ctx = {
    ws,
    by: 'PM',
    assetDir: '/nonexistent',
    mode: () => 'image',
    setMode() {},
    image: {
      ask: async (op, args) => {
        asked.push({ op, args });
        return reply ? reply(op, args) : { info: 'Rendered 4×4 px at 0,0 into layer L2 "Code render" in 3 ms (16 pixels, 1 sample per pixel).', doc: args.doc, files: {} };
      },
      resolveDoc: (doc) => doc,
    },
  };
  return { ctx, asked, steps, ws };
}

test('the registry entry is an image tool with a schema the PM can read', async () => {
  const { catalog } = await registry();
  const entry = catalog().find((a) => a.name === 'image_render_code');
  assert.ok(entry, 'image_render_code is in the catalog');
  assert.equal(entry.group, 'image');
  assert.deepEqual(entry.input_schema.required, [], 'code or shader is checked by the tool, so neither is required in the schema');
  assert.deepEqual(Object.keys(entry.input_schema.properties).sort(), ['code', 'layer_name', 'max_ms', 'region', 'samples', 'shader', 't']);
  assert.deepEqual(entry.input_schema.properties.region.required, ['x', 'y', 'w', 'h']);
  assert.equal(entry.input_schema.additionalProperties, false);
  for (const word of ['x, y, w, h, t, sample', 'mix', 'fbm', 'sample(x,y)', 'mainImage', 'iResolution', 'iTime', 'max_ms', 'image_look']) {
    assert.ok(entry.description.includes(word), `the description says ${word}`);
  }
});

test('runActionRich refuses bad input before the page is asked, with the reason', async () => {
  const { runActionRich } = await registry();
  const { ctx, asked } = fakeCtx();
  await assert.rejects(runActionRich(ctx, 'image_render_code', { code: 'return 1;', colour: 'red' }), /Unknown field "colour"/);
  await assert.rejects(runActionRich(ctx, 'image_render_code', { region: { x: 0, y: 0, w: 4 } }), /In "region": Missing "h"/);
  await assert.rejects(runActionRich(ctx, 'image_render_code', { code: 'return 1;', samples: '4' }), /"samples" must be a number/);
  await assert.rejects(runActionRich(ctx, 'image_render_code', {}), /Give code \(the body/);
  await assert.rejects(runActionRich(ctx, 'image_render_code', { code: 'return 1;', samples: 99 }), /from 1 to 16/);
  await assert.rejects(runActionRich(ctx, 'image_render_code', { code: 'return 1;', region: { x: 900, y: 0, w: 4, h: 4 } }), /outside the image/);
  assert.equal(asked.length, 0, 'no page was asked');
});

test('with no picture open the tool says so; with one open it asks the page for render_code and makes one history step', async () => {
  const { runActionRich } = await registry();
  const none = fakeCtx({ image: null });
  await assert.rejects(runActionRich(none.ctx, 'image_render_code', { code: 'return [0,0,0];' }), /No image is open/);
  const { ctx, asked, steps } = fakeCtx();
  const out = await runActionRich(ctx, 'image_render_code', { code: 'return [0,0,0];', region: { x: 0, y: 0, w: 4, h: 4 }, layer_name: 'Dark', max_ms: 3000 });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].op, 'render_code');
  assert.equal(asked[0].args.code, 'return [0,0,0];');
  assert.equal(asked[0].args.max_ms, 3000);
  assert.deepEqual(steps, ['Render code into new layer']);
  assert.match(out.text, /Rendered 4×4 px/);
});

test('a shader asks the same op and its history step says shader', async () => {
  const { runActionRich } = await registry();
  const { ctx, asked, steps } = fakeCtx();
  const out = await runActionRich(ctx, 'image_render_code', { shader: SHADER, t: 1 });
  assert.equal(asked[0].args.shader, SHADER);
  assert.equal(asked[0].args.t, 1);
  assert.deepEqual(steps, ['Render shader into new layer']);
  assert.match(out.text, /Rendered/);
});

test('a page error comes back to the PM as the error text', async () => {
  const { runAction } = await registry();
  const { ctx } = fakeCtx({ reply: async () => { throw new Error('render_code error at pixel 2,1: boom'); } });
  await assert.rejects(runAction(ctx, 'image_render_code', { code: 'return [0,0,0];' }), /render_code error at pixel 2,1: boom/);
});

// ---- the MCP tool (bin/anvil-mcp wraps every catalog entry as studio_<name>) ----
test('the MCP tool studio_image_render_code takes the same arguments as the registry', async () => {
  const { z } = require('zod');
  const { studioTools } = await import('../server/studio/catalog.mjs');
  const tool = studioTools(z).find((t) => t.name === 'studio_image_render_code');
  assert.ok(tool, 'studio_image_render_code exists');
  assert.equal(tool.command, 'image_render_code');
  const schema = z.object(tool.inputSchema);
  assert.equal(schema.safeParse({ code: 'return [1, 0, 0];', region: { x: 0, y: 0, w: 8, h: 8 }, samples: 2 }).success, true);
  assert.equal(schema.safeParse({ shader: SHADER, t: 0.5 }).success, true);
  assert.equal(schema.safeParse({ region: { x: 0, y: 0, w: 8 } }).success, false, 'the region needs all four numbers');
  assert.equal(schema.safeParse({ code: 'return 1;', samples: 'two' }).success, false);
  // zod drops a field it does not know; the registry refuses it (see the test above), so it never reaches a page.
  assert.equal(schema.safeParse({ code: 'return 1;', unknown: 1 }).data.unknown, undefined);
});
