// The pure parts of Studio's code renderer (image_render_code): the helpers the PM's code can call (mix, clamp, smoothstep, fract,
// hash, noise, fbm), the colour rules, the error texts, the sub-pixel points for anti-aliasing, the shader wrapper and the checks
// on the arguments. No DOM and no network: plain arithmetic. It loads three ways: in the sandbox worker (imagecode-worker.js,
// importScripts), in the page (imagecode.js, a lazy script), and in node (server/studio/registry.mjs and the unit tests).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnvilImageCodeLib = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMITS = {
    maxSide: 8192,            // the picture's longest side (imagedoc.MAX_SIDE)
    maxPixels: 16 * 1024 * 1024,
    maxCode: 20000,           // characters of code
    maxSamples: 16,
    defaultMs: 20000,
    minMs: 100,
    maxMs: 60000,
  };
  // The names the PM's function gets, in order (the sandbox passes them in this order).
  const PARAMS = ['x', 'y', 'w', 'h', 't', 'sample', 'mix', 'clamp', 'smoothstep', 'fract', 'hash', 'noise', 'fbm'];

  // ---- helpers the PM's code can call ----
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const mix = (a, b, t) => a + (b - a) * t;
  function smoothstep(e0, e1, x) {
    if (e1 === e0) return x < e0 ? 0 : 1;
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  const fract = (x) => x - Math.floor(x);
  // A hash of up to three numbers, 0 to 1: the same input always gives the same output.
  function hash(x, y = 0, z = 0) {
    const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
    return s - Math.floor(s);
  }
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  // Smooth value noise, 0 to 1, in 2 or 3 dimensions.
  function noise(x, y = 0, z = 0) {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const u = fade(x - xi), v = fade(y - yi), w = fade(z - zi);
    const c = (dx, dy, dz) => hash(xi + dx, yi + dy, zi + dz);
    const x00 = mix(c(0, 0, 0), c(1, 0, 0), u), x10 = mix(c(0, 1, 0), c(1, 1, 0), u);
    const x01 = mix(c(0, 0, 1), c(1, 0, 1), u), x11 = mix(c(0, 1, 1), c(1, 1, 1), u);
    return mix(mix(x00, x10, v), mix(x01, x11, v), w);
  }
  // Fractal noise: octaves of noise added up, 0 to 1. Each octave is finer and quieter. octaves is 1 to 8 (default 4).
  function fbm(x, y = 0, z = 0, octaves = 4) {
    const n = Number.isFinite(octaves) ? clamp(Math.floor(octaves), 1, 8) : 4;
    let sum = 0, amp = 0.5, total = 0, f = 1;
    for (let i = 0; i < n; i++) {
      sum += amp * noise(x * f, y * f, z * f);
      total += amp;
      amp *= 0.5;
      f *= 2;
    }
    return sum / total;
  }
  const HELPERS = { clamp, mix, smoothstep, fract, hash, noise, fbm };

  // ---- colours ----
  const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  // '#rgb', '#rgba', '#rrggbb' or '#rrggbbaa' as [r,g,b,a] 0 to 1, or null.
  function parseHex(text) {
    const m = HEX.exec(text);
    if (!m) return null;
    let h = m[1];
    if (h.length <= 4) h = h.split('').map((c) => c + c).join('');
    const n = (i) => parseInt(h.slice(i, i + 2), 16) / 255;
    return [n(0), n(2), n(4), h.length === 8 ? n(6) : 1];
  }
  // A short description of any value, for the error text.
  function describe(v) {
    if (v === undefined) return 'nothing (undefined)';
    if (v === null) return 'null';
    if (typeof v === 'number') return Number.isNaN(v) ? 'NaN' : `the number ${v}`;
    if (typeof v === 'string') return `the text "${v.slice(0, 40)}"`;
    if (typeof v === 'boolean') return `the boolean ${v}`;
    if (typeof v === 'function') return 'a function';
    if (v && typeof v.then === 'function') return 'a Promise (the render cannot wait)';
    return 'an object';
  }
  // What the PM's function returned, as [r,g,b,a] 0 to 1 (clamped). Accepts [r,g,b] or [r,g,b,a] with numbers, or a hex string.
  // Throws with the reason in words (the caller adds the pixel).
  function toRGBA(v) {
    if (typeof v === 'string') {
      const c = parseHex(v.trim());
      if (!c) throw new Error(`returned ${describe(v)}, which is not a hex color like '#ff8800'`);
      return c;
    }
    if (!Array.isArray(v) && !ArrayBuffer.isView(v)) {
      throw new Error(`returned ${describe(v)}, not [r,g,b], [r,g,b,a] or a hex color string`);
    }
    if (v.length !== 3 && v.length !== 4) throw new Error(`returned ${v.length} numbers, but it takes 3 ([r,g,b]) or 4 ([r,g,b,a])`);
    const out = [0, 0, 0, 1];
    for (let i = 0; i < v.length; i++) {
      const n = v[i];
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`channel ${i + 1} is ${describe(n)}, not a number from 0 to 1`);
      out[i] = clamp(n, 0, 1);
    }
    return out;
  }

  // ---- error texts ----
  // The text of an error thrown by the PM's code (an Error, or anything thrown).
  const errText = (e) => (e && typeof e.message === 'string' ? e.message : String(e));
  const at = (x, y, msg) => `render_code error at pixel ${Math.floor(x)},${Math.floor(y)}: ${msg}`;
  const syntaxError = (msg) => `render_code syntax error: ${msg}`;
  const timeoutError = (ms, limit) => `render_code stopped after ${Math.round(ms)} ms (limit ${limit} ms). Make the function cheaper, use a smaller region, or fewer samples.`;
  // A shader compile or link failure, with the log. The log's line numbers are the wrapper's: shaderLog moves them back.
  function shaderError(stage, log) {
    return `render_code shader ${stage} failed: ${shaderLog(log)}`;
  }

  // ---- anti-aliasing: where each sample sits inside its pixel ----
  // Sample i of a pixel, as [u,v] in [0,1). Sample 0 is the corner; the rest follow a Halton (2,3) sequence, so any count spreads out well.
  function radical(i, base) {
    let f = 1, r = 0;
    for (let n = i; n > 0; n = Math.floor(n / base)) {
      f /= base;
      r += f * (n % base);
    }
    return r;
  }
  const subpixel = (i) => (i ? [radical(i, 2), radical(i, 3)] : [0, 0]);

  // ---- shaders ----
  const SHADER_HEAD = `#version 300 es
precision highp float;
uniform vec3 iResolution;
uniform float iTime;
uniform vec3 iRegion;
out vec4 iOutColor;
`;
  const SHADER_TAIL = `
void main() {
  // fragCoord is the centre of the image pixel, with the top-left corner as the origin (y down), like the code renderer's x and y.
  vec2 fragCoord = vec2(iRegion.x + gl_FragCoord.x, iRegion.y + iRegion.z - gl_FragCoord.y);
  mainImage(iOutColor, fragCoord);
}
`;
  const HEAD_LINES = SHADER_HEAD.split('\n').length - 1;
  const SHADER_MAIN = /\bvoid\s+mainImage\s*\(/;
  // Null when the shader can be wrapped, else the reason.
  function checkShader(src) {
    if (typeof src !== 'string' || !src.trim()) return 'shader must be text: a GLSL fragment shader with void mainImage(out vec4 fragColor, in vec2 fragCoord)';
    if (!SHADER_MAIN.test(src)) return 'shader must define void mainImage(out vec4 fragColor, in vec2 fragCoord)';
    if (/#\s*version/.test(src)) return 'leave out #version in shader: Studio adds it (GLSL ES 3.00)';
    return null;
  }
  const wrapShader = (src) => SHADER_HEAD + src + SHADER_TAIL;
  // The compiler's log with its line numbers counted from the PM's first line.
  function shaderLog(log) {
    return String(log || '').replace(/\0/g, '').trim().replace(/(ERROR|WARNING): 0:(\d+):/g, (m, kind, line) => `${kind} line ${Math.max(1, Number(line) - HEAD_LINES)}:`) || 'no log';
  }

  // ---- arguments ----
  // The region clipped to the picture: { x, y, w, h, clipped }. No region is the whole picture.
  function clipRegion(region, W, H) {
    if (region === undefined || region === null) return { x: 0, y: 0, w: W, h: H, clipped: false };
    if (typeof region !== 'object') throw new Error('region must be an object with x, y, w and h');
    const { x, y, w, h } = region;
    if (![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error('region needs numbers x, y, w and h');
    if (w < 1 || h < 1) throw new Error('region w and h must be at least 1');
    const x0 = clamp(Math.round(x), 0, W), y0 = clamp(Math.round(y), 0, H);
    const x1 = clamp(Math.round(x + w), 0, W), y1 = clamp(Math.round(y + h), 0, H);
    if (x1 <= x0 || y1 <= y0) throw new Error(`The region is outside the image (${W}×${H} px).`);
    const out = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    out.clipped = out.x !== Math.round(x) || out.y !== Math.round(y) || out.w !== Math.round(w) || out.h !== Math.round(h);
    if (out.w * out.h > LIMITS.maxPixels) {
      throw new Error(`The region is ${out.w}×${out.h} px. The limit is 16 million pixels: use a smaller region.`);
    }
    return out;
  }

  // Checks the arguments of image_render_code for a picture of W by H px. Returns what the renderer needs, or throws the reason.
  function checkRender(a, W, H) {
    a = a || {};
    const hasCode = a.code !== undefined && a.code !== null;
    const hasShader = a.shader !== undefined && a.shader !== null;
    if (hasCode === hasShader) {
      throw new Error(hasCode ? 'Give code or shader, not both.' : 'Give code (the body of a function that returns a color) or shader (a GLSL fragment shader).');
    }
    if (hasCode) {
      if (typeof a.code !== 'string' || !a.code.trim()) throw new Error('code must be text: the body of a function that returns a color.');
      if (a.code.length > LIMITS.maxCode) throw new Error(`code is ${a.code.length} characters. The limit is ${LIMITS.maxCode}.`);
    } else {
      const bad = checkShader(a.shader);
      if (bad) throw new Error(bad);
    }
    const samples = a.samples === undefined || a.samples === null ? 1 : a.samples;
    if (!Number.isInteger(samples) || samples < 1 || samples > LIMITS.maxSamples) throw new Error('samples must be a whole number from 1 to 16.');
    const t = a.t === undefined || a.t === null ? 0 : a.t;
    if (typeof t !== 'number' || !Number.isFinite(t)) throw new Error('t (time in seconds) must be a number.');
    const ms = a.max_ms === undefined || a.max_ms === null ? LIMITS.defaultMs : a.max_ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < LIMITS.minMs || ms > LIMITS.maxMs) throw new Error('max_ms must be from 100 to 60000.');
    const name = typeof a.layer_name === 'string' && a.layer_name.trim() ? a.layer_name.trim().slice(0, 60) : 'Code render';
    return {
      mode: hasCode ? 'code' : 'shader',
      code: hasCode ? a.code : null,
      shader: hasShader ? a.shader : null,
      region: clipRegion(a.region, W, H),
      t,
      samples: hasCode ? samples : 1,
      maxMs: Math.round(ms),
      name,
    };
  }

  // The PM-facing description of the helpers, for the registry and the docs (one place for the list).
  const HELPER_NOTES = 'mix(a,b,t), clamp(v,lo,hi), smoothstep(e0,e1,x), fract(x), hash(x,y,z?) 0-1, noise(x,y,z?) 0-1, fbm(x,y,z?,octaves?) 0-1, sample(x,y) -> [r,g,b,a] of the picture before this render, and Math';

  return {
    LIMITS, PARAMS, HELPERS, HELPER_NOTES,
    clamp, mix, smoothstep, fract, hash, noise, fbm,
    parseHex, toRGBA, describe, errText, at, syntaxError, timeoutError, shaderError,
    subpixel, checkShader, wrapShader, shaderLog,
    clipRegion, checkRender,
  };
});
