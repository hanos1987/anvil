'use strict';
// Anvil Studio's code renderer (image_render_code), end to end (part of npm run e2e): the PM's per-pixel code and its GLSL shader
// run in the sandbox worker in a real browser, the three examples from docs/studio-image-render-code.md make their pictures, and
// the sandbox is proven: no request reaches a local server from the code (fetch, XHR, WebSocket, importScripts, import(), nested
// workers, storage, DOM), the browser's own policy refuses a worker that tries (eval allowed, network not), an endless loop is
// stopped at max_ms while the page keeps answering, and the errors come back to the PM in words. The browser chain is the one
// studio-image.test.js uses (studio-harness.js). WebGL2 is SwiftShader, on the CPU (the 3D test's flags).
// Run: cd /opt/anvil-pixel-tools && flock /tmp/anvil-pixel-e2e.lock systemd-run --scope -p MemoryMax=6G -p CPUQuota=400% -- env ANVIL_CLAUDE2_DIR=/nonexistent-anvil-test xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/studio-image-code.test.js
// Screenshots go to /tmp/anvil-e2e/studio-image-code-*.png.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');
const path = require('path');
const { start } = require('./studio-harness');

const SHOTS = '/tmp/anvil-e2e';
const DESK = { width: 1280, height: 900 };
const SWIFTSHADER = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
// The sandbox's policy, as server/web.js sends it for the worker file (checked against the real header in the test below).
const WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; worker-src 'none'; frame-ancestors 'none'";
// A small picture: fast on the CPU.
const W = 320, H = 240;

let h, desk, deskPage, probeServer, probeUrl, probeHits = 0, tlsDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
const shot = (pg, name) => pg.screenshot({ path: path.join(SHOTS, name), animations: 'disabled' });
const stateOf = async () => (await h.mock.studio()).publicState();
const imageOf = async () => (await stateOf()).image;
// The pixel at an image point of the composited canvas, as [r, g, b, a] (0 to 255).
const pixelAt = (pg, x, y) => pg.evaluate(([x, y]) => [...document.getElementById('im-canvas').getContext('2d').getImageData(x, y, 1, 1).data], [x, y]);
const pixelUntil = (pg, x, y, ok, what) => until(async () => {
  const p = await pixelAt(pg, x, y);
  return ok(p) ? p : null;
}, what);
const render = (args) => h.mock.studioAction('image_render_code', args, 'PM');
// A rejection's message from the PM's tool call (the mock rejects with the error text).
const failOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e.message;
  }
  assert.fail('the render should have failed');
};
// The top-level picture the PM sees, as the page draws it: the canvas, whole, into a page-side buffer (for counting colors).
const colorsIn = (pg, x0, y0, w, h2) => pg.evaluate(([x0, y0, w, h2]) => {
  const d = document.getElementById('im-canvas').getContext('2d').getImageData(x0, y0, w, h2).data;
  const seen = new Set();
  for (let i = 0; i < d.length; i += 4) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
  return seen.size;
}, [x0, y0, w, h2]);

// What the worker's policy does to a probe worker. The page-side code is not the probe: this is a plain worker the test
// hands the browser in place of the sandbox file, with the same headers (or none, for the control run).
function probeSource() {
  return `
const out = {};
// Same origin as the worker: the route below answers it (and counts it), so a cross-origin rule cannot be the reason either way.
const u = self.location.origin + '/probe-target';
const tryIt = (name, fn) => {
  try {
    return Promise.resolve(fn()).then(() => { out[name] = 'ok'; }, (e) => { out[name] = 'blocked: ' + (e && e.name) + ' ' + String(e && e.message).slice(0, 50); });
  } catch (e) {
    out[name] = 'blocked: ' + (e && e.name) + ' ' + String(e && e.message).slice(0, 50);
    return Promise.resolve();
  }
};
try { out.eval = eval('1 + 1'); } catch (e) { out.eval = 'blocked: ' + e.name; }
Promise.all([
  tryIt('fetch', () => fetch(u + '?k=fetch')),
  tryIt('xhr', () => { const x = new XMLHttpRequest(); x.open('GET', u + '?k=xhr', false); x.send(); }),
  tryIt('importScripts', () => importScripts(u + '?k=import')),
  tryIt('nestedWorker', () => new Promise((res, rej) => {
    const nw = new Worker(u + '?k=nested');
    nw.onmessage = () => res();
    nw.onerror = (e) => { e.preventDefault(); rej(new Error('nested worker refused')); };
  })),
  tryIt('websocket', () => new Promise((res, rej) => { const s = new WebSocket('ws://127.0.0.1:1/'); s.onopen = res; s.onerror = () => rej(new Error('refused')); })),
]).then(() => self.postMessage({ type: 'error', message: 'PROBE ' + JSON.stringify(out) }));
`;
}

// The probe worker's answer, from the message the sandbox would have shown: PROBE {json}.
function probeAnswer(msg) {
  assert.match(msg, /^PROBE /, msg);
  try {
    return JSON.parse(msg.slice(6));
  } catch (e) {
    assert.fail(`the probe answer is not JSON: ${JSON.stringify(msg).slice(0, 600)}`);
  }
}

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  // A local server that counts every request. Nothing from the sandbox may reach it.
  // https, like the page: a worker on the https page may not reach a plain http address (mixed content), so the control would fail for the wrong reason.
  tlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-code-e2e-tls-'));
  const key = path.join(tlsDir, 'key.pem'), cert = path.join(tlsDir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  probeServer = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
    probeHits++;
    // JavaScript, so a control run's importScripts really loads it; the nested worker answers so its load can be seen.
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' });
    res.end(req.url.includes('nested') ? "self.postMessage('hi');" : 'void 0;');
  });
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
  probeUrl = `https://127.0.0.1:${probeServer.address().port}`;
  h = await start({ args: SWIFTSHADER });
  desk = await h.open('desk', DESK);
  deskPage = desk.page;
  await h.mock.studioAction('image_new', { width: W, height: H, background: '#ffffff' }, 'PM');
  await deskPage.evaluate(() => window.A.studio.setMode('image'));
  await deskPage.locator('#im-canvas').waitFor({ state: 'visible' });
});

after(async () => {
  if (h) await h.close();
  if (probeServer) await new Promise((r) => probeServer.close(r));
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true });
});

test('the worker file is served with the sandbox policy, and the helpers file with none', async () => {
  const base = deskPage.url();
  const worker = await deskPage.context().request.get(new URL('imagecode-worker.js', base).href);
  assert.equal(worker.status(), 200);
  const csp = worker.headers()['content-security-policy'];
  assert.equal(csp, WORKER_CSP, 'the worker file carries the sandbox policy from server/web.js');
  const lib = await deskPage.context().request.get(new URL('imagecode-lib.js', base).href);
  assert.equal(lib.status(), 200);
  // The gateway's own frame rule is on every file; the helpers file has no script policy of its own.
  assert.ok(!/default-src|script-src/.test(lib.headers()['content-security-policy'] || ''), 'the helpers file has no script policy of its own');
});

test('the page itself still refuses eval: a same-origin script that calls eval gets EvalError (the page policy has no unsafe-eval)', async () => {
  const ctx = desk.ctx;
  await ctx.route(/\/probe-eval\.js(\?|$)/, (route) => route.fulfill({
    status: 200,
    contentType: 'text/javascript',
    body: "window.__evalResult = (function () { try { eval('1 + 1'); return 'eval ran'; } catch (e) { return 'refused: ' + e.name; } })();",
  }));
  try {
    const r = await deskPage.evaluate(() => new Promise((resolve, reject) => {
      window.__evalResult = undefined;
      const s = document.createElement('script');
      s.src = '/probe-eval.js';
      s.onload = () => resolve(window.__evalResult);
      s.onerror = () => reject(new Error('the probe script did not load'));
      document.head.append(s);
    }));
    assert.equal(r, 'refused: EvalError', 'the page policy refuses eval in a script of its own origin');
  } finally {
    await ctx.unroute(/\/probe-eval\.js(\?|$)/);
  }
});

test('the browser refuses a worker that tries the network, even with no help from the sandbox code (eval still runs, and a control without the policy reaches the route)', async () => {
  const ctx = desk.ctx;
  // Counts what reaches the network layer: the route answers the probe's same-origin requests with JavaScript.
  const reached = { n: 0, kinds: [] };
  const target = async (route) => {
    reached.n++;
    reached.kinds.push(new URL(route.request().url()).searchParams.get('k'));
    await route.fulfill({ status: 200, contentType: 'text/javascript', body: route.request().url().includes('k=nested') ? "self.postMessage('hi');" : 'void 0;' });
  };
  await ctx.route(/\/probe-target(\?|$)/, target);
  const unroute = async () => {
    await ctx.unroute(/\/imagecode-worker\.js(\?|$)/).catch(() => {});
  };
  // The gateway's own answer for the worker file (its headers, the policy included), with the body swapped for the probe.
  await ctx.route(/\/imagecode-worker\.js(\?|$)/, async (route) => {
    const real = await route.fetch();
    await route.fulfill({ response: real, body: probeSource() });
  });
  try {
    const msg = await failOf(render({ code: 'return [0, 0, 0]', region: { x: 0, y: 0, w: 1, h: 1 } }));
    const out = probeAnswer(msg);
    assert.equal(out.eval, 2, 'eval runs in the worker');
    // importScripts is not in this list: the policy's 'self' allows a same-origin script (the known gap, in the doc).
    for (const k of ['fetch', 'xhr', 'websocket', 'nestedWorker']) assert.match(out[k], /^blocked/, `${k} is refused by the browser (${out[k]})`);
    // Only importScripts gets through: 'self' allows a same-origin script, and that is the known gap (documented). Fetch, XHR and nested workers never reach the network.
    assert.deepEqual(reached.kinds.filter((k) => k !== 'import'), [], `no fetch, XHR or nested worker reached the network (reached: ${reached.kinds.join(',') || 'none'})`);
  } finally {
    await unroute();
  }
  // The control: the same probe with no policy header. The request now goes out and the route sees it.
  await ctx.route(/\/imagecode-worker\.js(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: probeSource() }));
  try {
    const msg = await failOf(render({ code: 'return [0, 0, 0]', region: { x: 0, y: 0, w: 1, h: 1 } }));
    const out = probeAnswer(msg);
    assert.equal(out.fetch, 'ok', `without the policy, fetch reaches the network (${out.fetch})`);
    // (The nested worker's own script is not answered by the route, so only the fetch is the control here.)
    assert.ok(reached.n > 0, 'the control request arrived');
  } finally {
    await unroute();
    await ctx.unroute(/\/probe-target(\?|$)/).catch(() => {});
  }
});

test('the sandbox names fail with a clear error back to the PM, and none of them sends a request', async () => {
  const before0 = probeHits;
  const names = [
    ['fetch', `fetch('${probeUrl}/x')`],
    ['XMLHttpRequest', `new XMLHttpRequest()`],
    ['WebSocket', `new WebSocket('ws://127.0.0.1:1/')`],
    ['EventSource', `new EventSource('${probeUrl}/x')`],
    ['importScripts', `importScripts('${probeUrl}/x.js')`],
    ['Worker', `new Worker('${probeUrl}/x.js')`],
    ['SharedWorker', `new SharedWorker('${probeUrl}/x.js')`],
    ['BroadcastChannel', `new BroadcastChannel('x')`],
    ['postMessage', `postMessage('hi')`],
    ['close', `close()`],
    ['document', `document.title`],
    ['window', `window.location`],
    ['self.document', `self.document`],
    ['localStorage', `localStorage.getItem('a')`],
    ['sessionStorage', `sessionStorage.getItem('a')`],
    ['indexedDB', `indexedDB.open('x')`],
    ['caches', `caches.open('x')`],
  ];
  for (const [name, expr] of names) {
    const msg = await failOf(render({ code: `${expr}; return [0, 0, 0];`, region: { x: 0, y: 0, w: 1, h: 1 } }));
    const shown = name.split('.').pop();
    assert.match(msg, new RegExp(`${shown} is not available in the render sandbox`), `${name}: ${msg}`);
  }
  // navigator.sendBeacon does not exist in a worker: a plain TypeError, which says so.
  const beacon = await failOf(render({ code: `navigator.sendBeacon('${probeUrl}/x', 'a'); return [0, 0, 0];`, region: { x: 0, y: 0, w: 1, h: 1 } }));
  assert.match(beacon, /sendBeacon/, beacon);
  // import() cannot be replaced by a name, so it is refused by the browser: its promise fails, and the render says so.
  const imp = await failOf(render({
    code: `if (x === 0 && y === 0) import('${probeUrl}/m.js'); let s = 0; for (let i = 0; i < 40000; i++) s += i; return [s > 0 ? 0 : 1, 0, 0];`,
    region: { x: 0, y: 0, w: 320, h: 120 },
  }));
  assert.match(imp, /a promise failed|import/, imp);
  assert.equal(probeHits, before0, 'no request reached the local server from any of them');
});

test('a syntax error comes back with its message; a runtime error names the first pixel that failed', async () => {
  const syntax = await failOf(render({ code: 'return [1, 0, 0', region: { x: 0, y: 0, w: 4, h: 4 } }));
  assert.match(syntax, /^render_code syntax error: /, syntax);
  const runtime = await failOf(render({ code: 'if (x === 7 && y === 3) throw new Error("boom"); return [0, 0, 0];', region: { x: 0, y: 0, w: 320, h: 240 } }));
  assert.equal(runtime, 'render_code error at pixel 7,3: boom');
});

test('a result that is not a color is a clear error that names the pixel', async () => {
  const number = await failOf(render({ code: 'if (x === 2 && y === 1) return 5; return [0, 0, 0];', region: { x: 0, y: 0, w: 8, h: 8 } }));
  assert.equal(number, 'render_code error at pixel 2,1: returned the number 5, not [r,g,b], [r,g,b,a] or a hex color string');
  const nothing = await failOf(render({ code: 'if (x === 0 && y === 0) return; return [0, 0, 0];', region: { x: 0, y: 0, w: 2, h: 2 } }));
  assert.match(nothing, /^render_code error at pixel 0,0: returned nothing/, nothing);
  const bad = await failOf(render({ code: 'return [1, "x", 0];', region: { x: 0, y: 0, w: 2, h: 2 } }));
  assert.match(bad, /^render_code error at pixel 0,0: channel 2 is the text "x", not a number/, bad);
});

test('an endless loop is stopped at max_ms, and the page answers while it runs', async () => {
  const started = Date.now();
  const run = failOf(render({ code: 'if (x === 0 && y === 0) { while (true) {} } return [0, 0, 0];', region: { x: 0, y: 0, w: 320, h: 240 }, max_ms: 1500 }));
  await sleep(400);
  const t0 = Date.now();
  const answer = await deskPage.evaluate(() => 'pong');
  const roundTrip = Date.now() - t0;
  assert.equal(answer, 'pong');
  assert.ok(roundTrip < 500, `the page answered in ${roundTrip} ms while the code ran`);
  const msg = await run;
  const m = /^render_code stopped after (\d+) ms \(limit 1500 ms\)\. Make the function cheaper, use a smaller region, or fewer samples\.$/.exec(msg);
  assert.ok(m, msg);
  assert.ok(Number(m[1]) >= 1400 && Number(m[1]) < 4000, `stopped after ${m[1]} ms`);
  assert.ok(Date.now() - started < 8000, 'the call came back soon after the limit');
});

test('the code reads the picture with sample(x, y) as it was before this render, and returns a new layer', async () => {
  await h.mock.studioAction('image_fill', { color: '#ff0000' }, 'PM');
  const before = await stateOf();
  const r = await render({
    code: 'const p = sample(x, y); return [1 - p[0], 1 - p[1], 1 - p[2], 1];',
    region: { x: 10, y: 20, w: 40, h: 30 },
    layer_name: 'Inverted red',
  });
  assert.match(r.result, /Rendered 40×30 px at 10,20 into layer L\d+ "Inverted red"/, r.result);
  const img = await imageOf();
  assert.equal(img.layers.length, before.image.layers.length + 1, 'one new layer');
  const active = img.layers.find((l) => l.id === img.active);
  assert.equal(active.name, 'Inverted red');
  assert.equal(active.x, 10);
  assert.equal(active.y, 20);
  // Red under the new layer is cyan on top (the inverse of red is cyan); outside the region it stays red.
  const inside = await pixelUntil(deskPage, 12, 22, (p) => p[0] < 30 && p[1] > 225 && p[2] > 225, 'the inverted pixels');
  assert.ok(inside, 'cyan inside the region');
  const outside = await pixelAt(deskPage, 5, 5);
  assert.ok(outside[0] > 240 && outside[1] < 15, `red outside the region (${outside})`);
});

test('the gradient sky example makes its picture (top blue, horizon pale)', async () => {
  const code = [
    '// Gradient sky: deep blue at the top, pale at the horizon.',
    'const k = y / h;',
    'return [mix(0.25, 0.85, k), mix(0.45, 0.92, k), mix(0.95, 1.0, k)];',
  ].join('\n');
  const r = await render({ code, region: { x: 0, y: 0, w: W, h: H }, layer_name: 'Sky' });
  assert.match(r.result, /Rendered 320×240 px/);
  const top = await until(async () => {
    const p = await pixelAt(deskPage, 160, 2);
    return p[2] > 230 && p[0] < 80 ? p : null;
  }, 'the blue top');
  assert.ok(top[2] > 230, `top ${top}`);
  const bottom = await pixelAt(deskPage, 160, H - 3);
  assert.ok(bottom[0] > 200 && bottom[1] > 210, `horizon ${bottom}`);
  await shot(deskPage, 'studio-image-code-01-sky.png');
});

// The sphere: a sphere tracer in the code, and the same in GLSL. The camera at z = -3 looks at a unit sphere at the origin.
const SPHERE_CODE = [
  '// Raymarched sphere: march a ray per pixel to the surface, then light it from the upper left.',
  'const u = ((x + 0.5) / w) * 2 - 1;',
  'const v = -(((y + 0.5) / h) * 2 - 1);',
  'const ro = [0, 0, -3];',
  'let rd = [u * (w / h), v, 1.6];',
  'const len = Math.hypot(rd[0], rd[1], rd[2]);',
  'rd = rd.map((c) => c / len);',
  'let d = 0, hit = false;',
  'for (let i = 0; i < 64; i++) {',
  '  const p = [ro[0] + rd[0] * d, ro[1] + rd[1] * d, ro[2] + rd[2] * d];',
  '  const dist = Math.hypot(p[0], p[1], p[2]) - 1;',
  '  if (dist < 0.001) { hit = true; break; }',
  '  d += dist;',
  '  if (d > 10) break;',
  '}',
  'if (!hit) return [0.08, 0.1, 0.16];',
  'const p = [ro[0] + rd[0] * d, ro[1] + rd[1] * d, ro[2] + rd[2] * d];',
  'const n = p.map((c) => c / Math.hypot(p[0], p[1], p[2]));',
  'const L = [-0.5, 0.7, -0.6];',
  'const ll = Math.hypot(L[0], L[1], L[2]);',
  'const diff = Math.max(0, (n[0] * L[0] + n[1] * L[1] + n[2] * L[2]) / ll);',
  'return [0.2 + 0.8 * diff, 0.3 + 0.5 * diff, 0.1 + 0.9 * diff];',
].join('\n');
const SPHERE_SHADER = [
  'void mainImage(out vec4 fragColor, in vec2 fragCoord) {',
  '  vec2 uv = fragCoord / iResolution.xy * 2.0 - 1.0;',
  '  uv.y = -uv.y;',
  '  uv.x *= iResolution.x / iResolution.y;',
  '  vec3 ro = vec3(0.0, 0.0, -3.0);',
  '  vec3 rd = normalize(vec3(uv, 1.6));',
  '  float d = 0.0;',
  '  bool hit = false;',
  '  for (int i = 0; i < 64; i++) {',
  '    float dist = length(ro + rd * d) - 1.0;',
  '    if (dist < 0.001) { hit = true; break; }',
  '    d += dist;',
  '    if (d > 10.0) break;',
  '  }',
  '  vec3 col = vec3(0.08, 0.1, 0.16);',
  '  if (hit) {',
  '    vec3 p = ro + rd * d;',
  '    vec3 n = normalize(p);',
  '    float diff = max(0.0, dot(n, normalize(vec3(-0.5, 0.7, -0.6))));',
  '    col = vec3(0.2 + 0.8 * diff, 0.3 + 0.5 * diff, 0.1 + 0.9 * diff);',
  '  }',
  '  fragColor = vec4(col, 1.0);',
  '}',
].join('\n');

test('the raymarched sphere example, as code, puts a lit sphere in the middle and the sky in the corners', async () => {
  const r = await render({ code: SPHERE_CODE, region: { x: 0, y: 0, w: W, h: H }, layer_name: 'Sphere (code)', samples: 2 });
  assert.match(r.result, /2 samples per pixel/);
  const mid = await pixelUntil(deskPage, W / 2, H / 2, (p) => p[0] > 150 && p[1] > 100 && p[2] < 240, 'the sphere in the centre');
  assert.ok(mid[0] > 150 && mid[1] > 100, `sphere at the centre ${mid}`);
  const corner = await pixelUntil(deskPage, 2, 2, (p) => p[2] > 30 && p[2] < 60 && p[0] < 30, 'the sky in the corner');
  assert.ok(corner[2] > 30 && corner[2] < 60 && corner[0] < 30, `sky in the corner ${corner}`);
  await shot(deskPage, 'studio-image-code-02-sphere-code.png');
});

test('the same sphere as a GLSL shader (WebGL2 in the worker); skipped with the reason when WebGL2 is not there', async (t) => {
  let r;
  try {
    r = await render({ shader: SPHERE_SHADER, region: { x: 0, y: 0, w: W, h: H }, t: 0, layer_name: 'Sphere (shader)' });
  } catch (e) {
    if (/WebGL2 is not available/.test(e.message)) {
      console.log(`skipped: ${e.message}`);
      t.skip(e.message);
      return;
    }
    throw e;
  }
  assert.match(r.result, /Rendered 320×240 px .*shader \(WebGL2\)/, r.result);
  const mid = await pixelUntil(deskPage, W / 2, H / 2, (p) => p[0] > 150 && p[1] > 100 && p[2] < 240, 'the shader sphere in the centre');
  assert.ok(mid[0] > 150 && mid[1] > 100, `sphere at the centre ${mid}`);
  const corner = await pixelUntil(deskPage, 2, 2, (p) => p[2] > 30 && p[2] < 60 && p[0] < 30, 'the shader sky in the corner');
  assert.ok(corner[2] > 30 && corner[2] < 60 && corner[0] < 30, `sky in the corner ${corner}`);
  await shot(deskPage, 'studio-image-code-03-sphere-shader.png');
});

test('a shader error comes back with the compiler log, its line counted from the first line of the PM\'s shader', async () => {
  const bad = await failOf(render({ shader: 'void mainImage(out vec4 fragColor, in vec2 fragCoord) {\n  fragColor = vec4(nope, 1.0);\n}', region: { x: 0, y: 0, w: 4, h: 4 } }));
  if (/WebGL2 is not available/.test(bad)) return;
  assert.match(bad, /^render_code shader compile failed: .*line 2:/s, bad);
});

test('the noise clouds example (fbm) makes a picture with many shades', async () => {
  const code = [
    '// Soft clouds: fractal noise drifting with t, sky blue under white.',
    'const n = fbm(x / 64 + t * 0.2, y / 64, 0, 5);',
    'const c = smoothstep(0.35, 0.75, n);',
    'return [mix(0.35, 1, c), mix(0.6, 1, c), mix(0.95, 1, c)];',
  ].join('\n');
  const r = await render({ code, t: 1.5, region: { x: 0, y: 0, w: W, h: H }, layer_name: 'Clouds' });
  assert.match(r.result, /Rendered 320×240 px/);
  const shades = await until(async () => {
    const n = await colorsIn(deskPage, 0, 0, W, H);
    return n > 40 ? n : null;
  }, 'many shades in the clouds');
  assert.ok(shades > 40, `${shades} shades`);
  await shot(deskPage, 'studio-image-code-04-clouds.png');
});

test('the region keeps the picture coordinates, and a region outside the picture is refused', async () => {
  const r = await render({ code: 'return [x / w, y / h, 0];', region: { x: 100, y: 50, w: 20, h: 10 }, layer_name: 'Ramp' });
  assert.match(r.result, /at 100,50 into layer/);
  // The ramp is x / w and y / h of the whole picture: at (100, 50) that is 100/320 and 50/240 of 255.
  const p = await pixelUntil(deskPage, 100, 50, (q) => q[0] > 75 && q[0] < 85 && q[1] > 48 && q[1] < 58, 'the ramp at 100,50');
  assert.ok(p[0] > 75 && p[0] < 85 && p[1] > 48 && p[1] < 58, `the ramp at 100,50 ${p}`);
  const off = await failOf(render({ code: 'return [0, 0, 0];', region: { x: W + 10, y: 0, w: 10, h: 10 } }));
  assert.match(off, /outside the image/, off);
});

test('bad arguments are refused before any page is asked', async () => {
  const both = await failOf(render({ code: 'return [0,0,0];', shader: 'void mainImage(out vec4 f, in vec2 c) { f = vec4(0.0); }' }));
  assert.match(both, /not both/);
  const neither = await failOf(render({}));
  assert.match(neither, /Give code \(the body of a function/);
  const samples = await failOf(render({ code: 'return [0,0,0];', samples: 40 }));
  assert.match(samples, /samples must be a whole number from 1 to 16/);
});

test('no page errors', () => {
  assert.deepEqual(h.errors, []);
});
