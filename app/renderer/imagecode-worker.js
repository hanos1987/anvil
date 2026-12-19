// The sandbox for image_render_code (Studio's code renderer). The PM's code runs here, in a dedicated Web Worker, never in the
// page: the page's CSP forbids eval, and this worker's own CSP (server/web.js, app/main.js) allows it only here, and only with
// the network off (default-src 'none': fetch, XMLHttpRequest, WebSocket, EventSource, sendBeacon and nested workers are refused
// by the browser). On top of that, this file takes the network and storage names off the global object, so the PM's code gets
// an error that says what is not available. The page (imagecode.js) starts a job with a message and stops the worker at max_ms.
// Messages in: { type:'render', mode, code|shader, region, W, H, t, samples, pixels (RGBA of the picture, or null) }.
// Messages out: { type:'progress', done, total }, { type:'done', buffer } (RGBA of the region, transferred), { type:'error', message }.
'use strict';
importScripts('imagecode-lib.js');
const L = self.AnvilImageCodeLib;
// Taken before the names below are blocked: this file's own way to talk to the page and to wait.
const post = self.postMessage.bind(self);
const later = self.setTimeout.bind(self);
const now = Date.now.bind(Date);

// ---- the sandbox: names that are not available to the PM's code ----
const BLOCKED = [
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel',
  'postMessage', 'close', 'indexedDB', 'caches', 'localStorage', 'sessionStorage', 'document', 'window', 'parent', 'top',
  'frames', 'location', 'Notification', 'openDatabase',
];
// Each name is replaced on the global object and on every prototype above it, by an accessor that throws and cannot be
// changed back (not configurable). The PM's code cannot put the real one back.
function block(holder, name) {
  const fail = () => {
    throw new Error(`${name} is not available in the render sandbox`);
  };
  Object.defineProperty(holder, name, { get: fail, set: fail, enumerable: false, configurable: false });
}
for (const name of BLOCKED) {
  for (let obj = self; obj && obj !== Object.prototype; obj = Object.getPrototypeOf(obj)) {
    if (obj !== self && !Object.getOwnPropertyDescriptor(obj, name)) continue;
    try {
      block(obj, name);
    } catch (e) {
      // A prototype that cannot be changed: the global object's own copy above still refuses the name.
    }
  }
}
Object.freeze(Math);
Object.freeze(L.HELPERS);

// The run in progress: a function that fails it from outside (an unhandled rejection or an error after the run began).
let failRun = null;
self.addEventListener('unhandledrejection', (e) => {
  // Always handled here, so the page never sees it as its own error: it belongs to the job, if one is running.
  e.preventDefault();
  if (!failRun) return;
  failRun(`render_code error: a promise failed (${L.errText(e.reason)}). The render function runs at once: it cannot use import(), fetch or other promises.`);
});
self.addEventListener('error', (e) => {
  if (!failRun) return;
  e.preventDefault();
  failRun(`render_code error: ${e.message || 'an error in the render function'}`);
});

// ---- the job ----
const pause = () => new Promise((resolve) => later(resolve, 0));

// The PM's function body as a function of (x, y, w, h, t, sample, helpers...). Strict mode; the names it can see are the parameters.
function compile(code) {
  try {
    return new Function(...L.PARAMS, '"use strict";\n' + code);
  } catch (e) {
    throw new Error(L.syntaxError(L.errText(e)));
  }
}

async function runCode(job, state) {
  const fn = compile(job.code);
  const { region: r, W, H, samples, t } = job;
  const pix = job.pixels; // the picture as it was before this render, or null when the code does not ask for it
  // sample(x, y): the nearest pixel of the picture, [r,g,b,a] 0 to 1; outside the picture it is clear.
  const sample = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y);
    if (!pix || !(ix >= 0 && iy >= 0 && ix < W && iy < H)) return [0, 0, 0, 0];
    const i = (iy * W + ix) * 4;
    return [pix[i] / 255, pix[i + 1] / 255, pix[i + 2] / 255, pix[i + 3] / 255];
  };
  const hp = L.HELPERS;
  const out = new Uint8ClampedArray(r.w * r.h * 4);
  let last = now();
  for (let row = 0; row < r.h; row++) {
    const py = r.y + row;
    for (let col = 0; col < r.w; col++) {
      const px = r.x + col;
      let R = 0, G = 0, B = 0, A = 0;
      for (let s = 0; s < samples; s++) {
        const [u, v] = L.subpixel(s);
        let c;
        try {
          c = L.toRGBA(fn(px + u, py + v, W, H, t, sample, hp.mix, hp.clamp, hp.smoothstep, hp.fract, hp.hash, hp.noise, hp.fbm));
        } catch (e) {
          throw new Error(L.at(px, py, L.errText(e)));
        }
        R += c[0]; G += c[1]; B += c[2]; A += c[3];
      }
      const k = (row * r.w + col) * 4;
      out[k] = (R / samples) * 255;
      out[k + 1] = (G / samples) * 255;
      out[k + 2] = (B / samples) * 255;
      out[k + 3] = (A / samples) * 255;
    }
    // Between rows, now and then, let the message queue run (a failure from a promise can then stop the job).
    if (now() - last > 25) {
      post({ type: 'progress', done: row + 1, total: r.h });
      await pause();
      last = now();
      if (state.failed) return null;
    }
  }
  return out;
}

function compileShader(gl, type, src, stage) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(L.shaderError(stage, gl.getShaderInfoLog(sh)));
  return sh;
}

// The shader on WebGL2, on an OffscreenCanvas the size of the region. Returns the RGBA of the region, top row first.
async function runShader(job) {
  const r = job.region;
  const canvas = new OffscreenCanvas(r.w, r.h);
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error('render_code error: WebGL2 is not available in this window');
  const vs = compileShader(gl, gl.VERTEX_SHADER, '#version 300 es\nin vec2 aPos;\nvoid main() { gl_Position = vec4(aPos, 0.0, 1.0); }\n', 'compile (vertex)');
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, L.wrapShader(job.shader), 'compile');
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(L.shaderError('link', gl.getProgramInfoLog(prog)));
  gl.useProgram(prog);
  gl.uniform3f(gl.getUniformLocation(prog, 'iResolution'), job.W, job.H, 1);
  gl.uniform1f(gl.getUniformLocation(prog, 'iTime'), job.t);
  gl.uniform3f(gl.getUniformLocation(prog, 'iRegion'), r.x, r.y, r.h);
  // One triangle that covers the canvas.
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.viewport(0, 0, r.w, r.h);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const flat = new Uint8Array(r.w * r.h * 4);
  gl.readPixels(0, 0, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, flat);
  // readPixels starts at the bottom row; the picture is top row first.
  const out = new Uint8ClampedArray(flat.length);
  const stride = r.w * 4;
  for (let y = 0; y < r.h; y++) out.set(flat.subarray((r.h - 1 - y) * stride, (r.h - y) * stride), y * stride);
  return out;
}

// Runs one job. Resolves with the RGBA bytes, or rejects with the message the PM sees.
function run(job) {
  const state = { failed: null };
  return new Promise((resolve, reject) => {
    failRun = (message) => {
      state.failed = message;
      reject(new Error(message));
    };
    const work = job.mode === 'shader' ? runShader(job) : runCode(job, state);
    work.then((bytes) => {
      // A promise the code started can fail a moment after the code returns: the result waits a little for it.
      later(() => {
        if (!state.failed) resolve(bytes);
      }, 60);
    }, reject);
  }).finally(() => {
    failRun = null;
  });
}

self.onmessage = (e) => {
  const job = e.data || {};
  if (job.type !== 'render') return;
  run(job).then(
    (bytes) => post({ type: 'done', buffer: bytes.buffer }, [bytes.buffer]),
    (err) => post({ type: 'error', message: L.errText(err) }),
  );
};
