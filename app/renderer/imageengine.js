// Ported from Anvil Studio v0.17.0 (public/imageengine.js, MIT, see server/studio/LICENSE). Kept as close to Studio's file as
// possible, so a later Studio version is easy to pull in. What Anvil changed: the pictures are not loaded from a URL of the page
// (Anvil's page may only show data: pictures, and the desktop app's page is a file: page), but through setLoader's two functions,
// which studio-image.js points at the data routes (a stored layer file, an uploaded picture). Nothing else is different.
// Image mode's pixel engine: layers as canvases, every edit as a named op.
// The same ops serve the person's tools and the PM's commands, so both get the
// same results. apply(op, args, doc) returns the new document plus the PNGs of
// the layers it changed; the server keeps those and records one history step.
(() => {
  const TAU = Math.PI * 2;
  const canvas = (w, h) => {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  };
  const ctx2d = (c) => c.getContext("2d", { willReadFrequently: true });
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);

  function loadImg(url) {
    return new Promise((resolve, reject) => {
      const i = new Image();
      i.decoding = "async";
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error(`Couldn't load the picture ${url}.`));
      i.src = url;
    });
  }
  // Where pictures come from: layer(file) and source(url) give a data: URL (a promise of one).
  let loader = {
    layer: async (file) => `api/img/${file}`,
    source: async (url) => url,
  };
  const loadSource = async (url) => loadImg(await loader.source(url));
  const cache = new Map(); // layer file -> Promise<canvas>, read-only
  function loadFile(file) {
    if (!cache.has(file))
      cache.set(
        file,
        loader.layer(file).then(loadImg).then((img) => {
          const c = canvas(img.naturalWidth, img.naturalHeight);
          ctx2d(c).drawImage(img, 0, 0);
          return c;
        }),
      );
    const p = cache.get(file);
    p.catch(() => cache.delete(file));
    return p;
  }
  const copyOf = (c) => {
    const n = canvas(c.width, c.height);
    ctx2d(n).drawImage(c, 0, 0);
    return n;
  };

  // ---- A working copy of a document ----
  class Work {
    constructor(doc) {
      this.doc = structuredClone(doc);
      this.cv = new Map(); // layer id -> canvas (copies; only these can change)
      this.changed = new Set();
      this.sel = undefined; // doc-sized selection mask canvas, when changed
      this.info = "";
    }
    layer(id) {
      const want = id || this.doc.active;
      const l = this.doc.layers.find((x) => x.id === want);
      if (!l) throw new Error(`No layer ${want}. Call image_get for ids.`);
      return l;
    }
    isEmpty(l) {
      return !l.file && !this.changed.has(l.id);
    }
    async canvasOf(l) {
      if (this.cv.has(l.id)) return this.cv.get(l.id);
      const c = l.file ? copyOf(await loadFile(l.file)) : null;
      if (c) this.cv.set(l.id, c);
      return c;
    }
    // A canvas for painting that covers at least the whole image.
    async editable(l) {
      if (l.locked) throw new Error(`Layer "${l.name}" is locked.`);
      const W = this.doc.width, H = this.doc.height;
      let c = await this.canvasOf(l);
      if (!c) {
        c = canvas(W, H);
        l.x = 0;
        l.y = 0;
      } else {
        const x0 = Math.min(l.x, 0), y0 = Math.min(l.y, 0);
        const x1 = Math.max(l.x + c.width, W), y1 = Math.max(l.y + c.height, H);
        if (x0 < l.x || y0 < l.y || x1 > l.x + c.width || y1 > l.y + c.height) {
          const n = canvas(x1 - x0, y1 - y0);
          ctx2d(n).drawImage(c, l.x - x0, l.y - y0);
          l.x = x0;
          l.y = y0;
          c = n;
        }
      }
      this.cv.set(l.id, c);
      this.changed.add(l.id);
      return c;
    }
    put(l, c, x = l.x, y = l.y) {
      this.cv.set(l.id, c);
      l.x = Math.round(x);
      l.y = Math.round(y);
      this.changed.add(l.id);
    }
    newLayer(name, { above = this.doc.active } = {}) {
      const id = `L${this.doc.nextId++}`;
      const at = Math.max(-1, this.doc.layers.findIndex((l) => l.id === above)) + 1;
      const l = { id, name: name || `Layer ${this.doc.nextId - 1}`, file: null, x: 0, y: 0, w: 0, h: 0, opacity: 1, blend: "normal", visible: true, locked: false };
      this.doc.layers.splice(at, 0, l);
      this.doc.active = id;
      return l;
    }
    async selection() {
      if (this.sel !== undefined) return this.sel;
      this.sel = await selectionCanvas(this.doc);
      this._selFresh = false;
      return this.sel;
    }
    setSelection(maskCanvas) {
      this.sel = maskCanvas;
      this._selFresh = true;
      if (!maskCanvas) return (this.doc.selection = null);
      const bb = alphaBox(maskCanvas);
      this.doc.selection = bb ? { kind: "mask", file: "new:__sel", bbox: bb, invert: false } : null;
      if (!bb) this.sel = null;
    }
    // The selection in a layer's own frame, or null for "everything".
    async maskFor(l, c) {
      const s = await this.selection();
      if (!s) return null;
      const m = canvas(c.width, c.height);
      ctx2d(m).drawImage(s, -l.x, -l.y);
      return m;
    }
    finish() {
      const files = {};
      const canvases = {}; // the PNGs' canvases, so this tab needn't download them again
      for (const id of this.changed) {
        const l = this.doc.layers.find((x) => x.id === id);
        if (!l) continue;
        const c = this.cv.get(id);
        const bb = c && alphaBox(c);
        if (!bb) {
          l.file = null;
          l.w = l.h = 0;
          continue;
        }
        // Keep files small: trim the clear border.
        let out = c;
        if (bb.x || bb.y || bb.w !== c.width || bb.h !== c.height) {
          out = canvas(bb.w, bb.h);
          ctx2d(out).drawImage(c, -bb.x, -bb.y);
          l.x += bb.x;
          l.y += bb.y;
        }
        files[id] = out.toDataURL("image/png");
        canvases[id] = out;
        l.file = `new:${id}`;
        l.w = out.width;
        l.h = out.height;
      }
      if (this._selFresh && this.sel && this.doc.selection?.kind === "mask") {
        files.__sel = this.sel.toDataURL("image/png");
        canvases.__sel = this.sel;
      }
      const out = { doc: this.doc, files, info: this.info };
      Object.defineProperty(out, "canvases", { value: canvases }); // not sent with the JSON
      return out;
    }
  }

  // Bounding box of non-clear pixels, or null.
  function alphaBox(c) {
    const { width: w, height: h } = c;
    const d = ctx2d(c).getImageData(0, 0, w, h).data;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      for (let x = 0; x < w; x++) {
        if (d[row + x * 4 + 3]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          y1 = y;
        }
      }
    }
    return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  function shapePath(sel) {
    const p = new Path2D();
    if (sel.kind === "rect") p.rect(sel.x, sel.y, sel.w, sel.h);
    else if (sel.kind === "ellipse") p.ellipse(sel.x + sel.w / 2, sel.y + sel.h / 2, Math.abs(sel.w / 2), Math.abs(sel.h / 2), 0, 0, TAU);
    else if (sel.kind === "lasso") {
      sel.points.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
      p.closePath();
    }
    return p;
  }

  // The selection as a white mask the size of the image, or null for none.
  async function selectionCanvas(doc) {
    const s = doc.selection;
    if (!s) return null;
    const c = canvas(doc.width, doc.height);
    const g = ctx2d(c);
    g.fillStyle = "#fff";
    if (s.kind === "mask") g.drawImage(await loadFile(s.file), 0, 0);
    else g.fill(shapePath(s));
    if (s.invert) {
      g.globalCompositeOperation = "xor";
      g.fillRect(0, 0, c.width, c.height);
    }
    return c;
  }

  // Paint on a layer through the selection: fn draws in image coordinates.
  async function paint(work, l, fn, { ignoreSelection = false } = {}) {
    const c = await work.editable(l);
    const copy = copyOf(c);
    const g = ctx2d(copy);
    g.save();
    g.translate(-l.x, -l.y);
    await fn(g, copy);
    g.restore();
    const m = ignoreSelection ? null : await work.maskFor(l, c);
    if (!m) return work.put(l, copy);
    g.globalCompositeOperation = "destination-in";
    g.drawImage(m, 0, 0);
    const out = copyOf(c);
    const go = ctx2d(out);
    go.globalCompositeOperation = "destination-out";
    go.drawImage(m, 0, 0);
    go.globalCompositeOperation = "source-over";
    go.drawImage(copy, 0, 0);
    work.put(l, out);
  }
  // Change a layer's pixels through the selection: fn(ImageData) edits or returns new data.
  function pixels(work, l, fn) {
    return paint(work, l, (g, copy) => {
      const cg = ctx2d(copy);
      const id = cg.getImageData(0, 0, copy.width, copy.height);
      const out = fn(id) || id;
      cg.putImageData(out, 0, 0);
    });
  }

  // ---- Colors ----
  function parseColor(str) {
    const g = ctx2d(canvas(1, 1));
    g.fillStyle = "#000";
    g.fillStyle = String(str || "#000");
    g.fillRect(0, 0, 1, 1);
    const d = g.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3]];
  }
  function rgb2hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (mx + mn) / 2;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }
  function hsl2rgb(h, s, l) {
    if (!s) return [l * 255, l * 255, l * 255];
    const hue = (p, q, t) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255];
  }
  // Monotone cubic curve through points [[in,out],...] as a 256 lookup table.
  function curveLut(points) {
    const pts = [...(points || [])].map(([a, b]) => [clamp(+a, 0, 255), clamp(+b, 0, 255)]).sort((a, b) => a[0] - b[0]);
    if (!pts.length || pts[0][0] > 0) pts.unshift([0, pts.length ? Math.min(pts[0][1], 0) : 0]);
    if (pts[pts.length - 1][0] < 255) pts.push([255, 255]);
    const n = pts.length, xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const d = [], m = [];
    for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i] || 1));
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (!d[i]) {
        m[i] = m[i + 1] = 0;
        continue;
      }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        m[i] = t * a * d[i];
        m[i + 1] = t * b * d[i];
      }
    }
    const lut = new Uint8ClampedArray(256);
    let k = 0;
    for (let x = 0; x < 256; x++) {
      while (k < n - 2 && x > xs[k + 1]) k++;
      const h = xs[k + 1] - xs[k] || 1, t = (x - xs[k]) / h;
      const t2 = t * t, t3 = t2 * t;
      lut[x] = (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * h * m[k] + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * h * m[k + 1];
    }
    return lut;
  }

  function adjust(id, a) {
    const d = id.data, k = a.kind;
    const lut = (fn) => {
      const t = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) t[i] = fn(i);
      for (let i = 0; i < d.length; i += 4) if (d[i + 3]) (d[i] = t[d[i]]), (d[i + 1] = t[d[i + 1]]), (d[i + 2] = t[d[i + 2]]);
    };
    if (k === "brightness_contrast") {
      const b = num(a.brightness, 0) * 2.55, c = clamp(num(a.contrast, 0), -100, 100) * 2.55;
      const f = (259 * (c + 255)) / (255 * (259 - c));
      lut((v) => f * (v - 128) + 128 + b);
    } else if (k === "levels") {
      const lo = clamp(num(a.black, 0), 0, 254), hi = clamp(num(a.white, 255), lo + 1, 255), gm = clamp(num(a.gamma, 1), 0.1, 10);
      lut((v) => Math.pow(clamp((v - lo) / (hi - lo), 0, 1), 1 / gm) * 255);
    } else if (k === "curves") {
      const t = curveLut(a.points);
      lut((v) => t[v]);
    } else if (k === "invert") lut((v) => 255 - v);
    else if (k === "posterize") {
      const n = clamp(Math.round(num(a.level, 4)), 2, 32);
      lut((v) => Math.round((Math.round((v / 255) * (n - 1)) / (n - 1)) * 255));
    } else
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        let r = d[i], g = d[i + 1], b = d[i + 2];
        if (k === "grayscale" || k === "threshold") {
          const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          r = g = b = k === "threshold" ? (y >= num(a.level, 128) ? 255 : 0) : y;
        } else if (k === "sepia") {
          [r, g, b] = [r * 0.393 + g * 0.769 + b * 0.189, r * 0.349 + g * 0.686 + b * 0.168, r * 0.272 + g * 0.534 + b * 0.131];
        } else if (k === "color_balance") {
          r += num(a.red, 0) * 1.28;
          g += num(a.green, 0) * 1.28;
          b += num(a.blue, 0) * 1.28;
        } else if (k === "hue_saturation" || k === "vibrance") {
          let [h, s, l] = rgb2hsl(r, g, b);
          if (k === "vibrance") s = clamp(s + (num(a.amount, 0) / 100) * (1 - s) * s * 2, 0, 1);
          else {
            h = (((h + num(a.hue, 0) / 360) % 1) + 1) % 1;
            const sat = num(a.saturation, 0) / 100;
            s = clamp(sat > 0 ? s + (1 - s) * sat : s * (1 + sat), 0, 1);
            const lt = num(a.lightness, 0) / 100;
            l = clamp(lt > 0 ? l + (1 - l) * lt : l * (1 + lt), 0, 1);
          }
          [r, g, b] = hsl2rgb(h, s, l);
        } else throw new Error(`Unknown adjustment ${k}.`);
        d[i] = r;
        d[i + 1] = g;
        d[i + 2] = b;
      }
  }

  // ---- Filters ----
  // Three box blurs approximate a Gaussian. Works on premultiplied color, so edges don't go dark.
  function blurData(id, radius) {
    const { width: w, height: h } = id;
    const src = id.data;
    const r = Math.max(0, radius);
    if (r < 0.5) return id;
    const n = 3, wIdeal = Math.sqrt((12 * r * r) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const mIdeal = (12 * r * r - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const sizes = [0, 1, 2].map((i) => ((i < Math.round(mIdeal) ? wl : wl + 2) - 1) / 2);
    const a = new Float32Array(w * h * 4);
    for (let i = 0; i < a.length; i += 4) {
      const al = src[i + 3] / 255;
      a[i] = src[i] * al;
      a[i + 1] = src[i + 1] * al;
      a[i + 2] = src[i + 2] * al;
      a[i + 3] = src[i + 3];
    }
    const b = new Float32Array(a.length);
    const pass = (from, to, rr, horiz) => {
      const len = horiz ? w : h, lines = horiz ? h : w;
      const iarr = 1 / (rr + rr + 1);
      for (let line = 0; line < lines; line++) {
        const idx = (p) => (horiz ? (line * w + p) * 4 : (p * w + line) * 4);
        for (let ch = 0; ch < 4; ch++) {
          let acc = 0;
          for (let p = -rr - 1; p < rr; p++) acc += from[idx(clamp(p, 0, len - 1)) + ch];
          for (let p = 0; p < len; p++) {
            acc += from[idx(Math.min(p + rr, len - 1)) + ch] - from[idx(Math.max(p - rr - 1, 0)) + ch];
            to[idx(p) + ch] = acc * iarr;
          }
        }
      }
    };
    for (const rr of sizes) {
      if (rr < 1) continue;
      pass(a, b, rr, true);
      pass(b, a, rr, false);
    }
    for (let i = 0; i < a.length; i += 4) {
      const al = a[i + 3];
      src[i + 3] = al;
      const k = al > 0 ? 255 / al : 0;
      src[i] = a[i] * k;
      src[i + 1] = a[i + 1] * k;
      src[i + 2] = a[i + 2] * k;
    }
    return id;
  }
  const makeData = (w, h) => ctx2d(canvas(1, 1)).createImageData(w, h);
  function convolve(id, kernel, { gray = false, bias = 0 } = {}) {
    const { width: w, height: h, data: s } = id;
    const out = makeData(w, h);
    const o = out.data;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0;
        for (let ky = -1; ky <= 1; ky++)
          for (let kx = -1; kx <= 1; kx++) {
            const i = (clamp(y + ky, 0, h - 1) * w + clamp(x + kx, 0, w - 1)) * 4, k = kernel[(ky + 1) * 3 + kx + 1];
            r += s[i] * k;
            g += s[i + 1] * k;
            b += s[i + 2] * k;
          }
        const i = (y * w + x) * 4;
        if (gray) r = g = b = 0.299 * r + 0.587 * g + 0.114 * b;
        o[i] = r + bias;
        o[i + 1] = g + bias;
        o[i + 2] = b + bias;
        o[i + 3] = s[i + 3];
      }
    return out;
  }
  function filter(id, a) {
    const k = a.kind, d = id.data;
    if (k === "blur") return blurData(id, clamp(num(a.radius, num(a.amount, 4)), 0, 250));
    if (k === "sharpen") {
      const amt = clamp(num(a.amount, 1), 0, 5);
      const copy = makeData(id.width, id.height);
      copy.data.set(d);
      const bl = blurData(copy, num(a.radius, 1.5));
      for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = d[i + c] + amt * (d[i + c] - bl.data[i + c]);
      return id;
    }
    if (k === "noise") {
      const amt = clamp(num(a.amount, 20), 0, 100) * 2.55;
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        const n = (Math.random() - 0.5) * amt;
        d[i] += n;
        d[i + 1] += n;
        d[i + 2] += n;
      }
      return id;
    }
    if (k === "pixelate") {
      const s = clamp(Math.round(num(a.size, num(a.amount, 8))), 2, 512), w = id.width, h = id.height;
      for (let by = 0; by < h; by += s)
        for (let bx = 0; bx < w; bx += s) {
          let r = 0, g = 0, b = 0, al = 0, n = 0;
          for (let y = by; y < Math.min(by + s, h); y++)
            for (let x = bx; x < Math.min(bx + s, w); x++) {
              const i = (y * w + x) * 4;
              r += d[i]; g += d[i + 1]; b += d[i + 2]; al += d[i + 3]; n++;
            }
          for (let y = by; y < Math.min(by + s, h); y++)
            for (let x = bx; x < Math.min(bx + s, w); x++) {
              const i = (y * w + x) * 4;
              d[i] = r / n; d[i + 1] = g / n; d[i + 2] = b / n; d[i + 3] = al / n;
            }
        }
      return id;
    }
    if (k === "edges") return convolve(id, [-1, -1, -1, -1, 8, -1, -1, -1, -1], { gray: true });
    if (k === "emboss") return convolve(id, [-2, -1, 0, -1, 1, 1, 0, 1, 2], { gray: true, bias: 0 });
    throw new Error(`Unknown filter ${k}.`);
  }

  // ---- Flood fill (bucket and magic wand) ----
  function flood(id, sx, sy, tol) {
    const { width: w, height: h, data: d } = id;
    const mask = new Uint8Array(w * h);
    sx = Math.floor(sx);
    sy = Math.floor(sy);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return mask;
    const i0 = (sy * w + sx) * 4, r0 = d[i0], g0 = d[i0 + 1], b0 = d[i0 + 2], a0 = d[i0 + 3];
    const near = (p) => {
      const i = p * 4;
      if (a0 === 0 && d[i + 3] === 0) return true;
      return Math.max(Math.abs(d[i] - r0), Math.abs(d[i + 1] - g0), Math.abs(d[i + 2] - b0), Math.abs(d[i + 3] - a0)) <= tol;
    };
    const stack = [sy * w + sx];
    while (stack.length) {
      let p = stack.pop();
      const y = Math.floor(p / w);
      let x = p - y * w;
      while (x > 0 && !mask[p - 1] && near(p - 1)) x--, p--;
      let up = false, down = false;
      for (; x < w && !mask[p] && near(p); x++, p++) {
        mask[p] = 1;
        if (y > 0) {
          const q = p - w;
          if (!mask[q] && near(q)) {
            if (!up) stack.push(q), (up = true);
          } else up = false;
        }
        if (y < h - 1) {
          const q = p + w;
          if (!mask[q] && near(q)) {
            if (!down) stack.push(q), (down = true);
          } else down = false;
        }
      }
    }
    return mask;
  }
  function maskCanvas(mask, w, h) {
    const c = canvas(w, h);
    const g = ctx2d(c);
    const id = g.createImageData(w, h);
    for (let p = 0; p < mask.length; p++) if (mask[p]) (id.data[p * 4] = id.data[p * 4 + 1] = id.data[p * 4 + 2] = 255), (id.data[p * 4 + 3] = 255);
    g.putImageData(id, 0, 0);
    return c;
  }

  // ---- Compositing ----
  async function layerCanvas(l, work) {
    if (work?.cv.has(l.id)) return work.cv.get(l.id);
    return l.file && !String(l.file).startsWith("new:") ? loadFile(l.file) : null;
  }
  async function composite(doc, { work, only, override, background } = {}) {
    const c = canvas(doc.width, doc.height);
    const g = ctx2d(c);
    if (background) {
      g.fillStyle = background;
      g.fillRect(0, 0, c.width, c.height);
    }
    for (const l of doc.layers) {
      if (only ? l.id !== only : !l.visible) continue;
      const ov = override?.(l);
      const lc = ov?.canvas || (await layerCanvas(l, work));
      if (!lc) continue;
      g.globalAlpha = l.opacity;
      g.globalCompositeOperation = l.blend === "normal" ? "source-over" : l.blend;
      g.drawImage(lc, ov?.x ?? l.x, ov?.y ?? l.y);
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-over";
    return c;
  }

  // ---- Drawing shapes ----
  function makePaint(g, spec, fallback) {
    const gr = spec.gradient;
    if (gr && Array.isArray(gr.stops)) {
      const grad = gr.type === "radial" ? g.createRadialGradient(num(gr.cx, 0), num(gr.cy, 0), 0, num(gr.cx, 0), num(gr.cy, 0), Math.max(1, num(gr.r, 100))) : g.createLinearGradient(num(gr.x1, 0), num(gr.y1, 0), num(gr.x2, 100), num(gr.y2, 0));
      for (const [at, col] of gr.stops) grad.addColorStop(clamp(+at, 0, 1), String(col));
      return grad;
    }
    return spec || fallback;
  }
  function smoothPath(points) {
    const p = new Path2D();
    if (!points?.length) return p;
    p.moveTo(points[0][0], points[0][1]);
    if (points.length === 1) p.lineTo(points[0][0] + 0.01, points[0][1]);
    for (let i = 1; i < points.length - 1; i++) {
      const mx = (points[i][0] + points[i + 1][0]) / 2, my = (points[i][1] + points[i + 1][1]) / 2;
      p.quadraticCurveTo(points[i][0], points[i][1], mx, my);
    }
    if (points.length > 1) p.lineTo(points[points.length - 1][0], points[points.length - 1][1]);
    return p;
  }
  function drawShape(g, s) {
    let p;
    const pts = Array.isArray(s.points) ? s.points.filter((q) => Array.isArray(q) && q.length >= 2).map((q) => [+q[0], +q[1]]) : [];
    const k = s.kind;
    if (k === "path") {
      if (!s.d) throw new Error("A path needs d (SVG path data).");
      p = new Path2D(String(s.d));
    } else if (k === "brush") p = smoothPath(pts);
    else if (k === "line" || k === "polyline" || k === "polygon") {
      if (pts.length < 2) throw new Error(`A ${k} needs 2 or more points.`);
      p = new Path2D();
      pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
      if (k === "polygon") p.closePath();
    } else if (k === "rect" || k === "ellipse") {
      const x = num(s.x, 0), y = num(s.y, 0), w = num(s.w, 0), h = num(s.h, 0);
      p = new Path2D();
      if (k === "ellipse") p.ellipse(x + w / 2, y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, TAU);
      else if (s.radius && p.roundRect) p.roundRect(x, y, w, h, s.radius);
      else p.rect(x, y, w, h);
    } else throw new Error(`Unknown shape ${k}.`);
    const lineish = k === "line" || k === "polyline" || k === "brush";
    const fill = s.gradient ? s : s.fill;
    const stroke = s.stroke || (!fill && lineish ? "#000" : null);
    const doFill = fill || (!stroke && !lineish ? "#000" : null);
    g.save();
    g.globalAlpha = clamp(num(s.opacity, 1), 0, 1);
    if (s.blur > 0) g.filter = `blur(${Math.min(200, s.blur)}px)`;
    if (s.erase) g.globalCompositeOperation = "destination-out";
    if (doFill) {
      g.fillStyle = doFill === s ? makePaint(g, s) : String(doFill);
      g.fill(p, s.rule === "evenodd" ? "evenodd" : "nonzero");
    }
    if (stroke) {
      g.strokeStyle = String(stroke);
      g.lineWidth = Math.max(0.1, num(s.width, 3));
      g.lineCap = s.cap || "round";
      g.lineJoin = s.join || "round";
      if (Array.isArray(s.dash)) g.setLineDash(s.dash.map(Number));
      g.stroke(p);
    }
    g.restore();
  }

  // ---- Transforms ----
  function rotatedCanvas(c, deg) {
    const r = (deg * Math.PI) / 180, cos = Math.abs(Math.cos(r)), sin = Math.abs(Math.sin(r));
    const w = Math.ceil(c.width * cos + c.height * sin), h = Math.ceil(c.width * sin + c.height * cos);
    const n = canvas(w, h);
    const g = ctx2d(n);
    g.imageSmoothingQuality = "high";
    g.translate(w / 2, h / 2);
    g.rotate(r);
    g.drawImage(c, -c.width / 2, -c.height / 2);
    return n;
  }
  function flipped(c, dir) {
    const n = canvas(c.width, c.height);
    const g = ctx2d(n);
    if (dir === "vertical") g.setTransform(1, 0, 0, -1, 0, c.height);
    else g.setTransform(-1, 0, 0, 1, c.width, 0);
    g.drawImage(c, 0, 0);
    return n;
  }
  function scaled(c, w, h) {
    const n = canvas(w, h);
    const g = ctx2d(n);
    g.imageSmoothingQuality = "high";
    g.drawImage(c, 0, 0, n.width, n.height);
    return n;
  }

  // ---- The ops ----
  const OPS = {
    async new(work, a) {
      const W = Math.round(clamp(num(a.width, 1024), 1, 8192)), H = Math.round(clamp(num(a.height, 1024), 1, 8192));
      work.doc = { title: a.title || "Untitled", width: W, height: H, layers: [], active: null, selection: null, nextId: 1 };
      const l = work.newLayer("Background");
      const bg = a.background ?? "#ffffff";
      if (bg && bg !== "transparent") {
        const c = canvas(W, H);
        const g = ctx2d(c);
        g.fillStyle = bg;
        g.fillRect(0, 0, W, H);
        work.put(l, c, 0, 0);
      }
      work.info = `New image ${W}×${H}.`;
    },
    async open(work, a) {
      const img = await loadSource(a.url);
      if ((img.naturalWidth || img.width) > 8192 || (img.naturalHeight || img.height) > 8192) throw new Error("That picture is bigger than 8192 px on a side.");
      const c = canvas(img.naturalWidth || img.width, img.naturalHeight || img.height);
      ctx2d(c).drawImage(img, 0, 0, c.width, c.height);
      work.doc = { title: (a.name || "Image").replace(/\.[a-z0-9]+$/i, ""), width: c.width, height: c.height, layers: [], active: null, selection: null, nextId: 1, source: a.url };
      work.put(work.newLayer("Background"), c, 0, 0);
      work.info = `Opened ${a.name || "the picture"}, ${c.width}×${c.height}.`;
    },
    async place(work, a) {
      const img = await loadSource(a.url);
      const c = canvas(a.w || img.naturalWidth || img.width, a.h || img.naturalHeight || img.height);
      const cg = ctx2d(c);
      cg.imageSmoothingQuality = "high";
      cg.drawImage(img, 0, 0, c.width, c.height);
      const l = work.newLayer((a.name || "Picture").replace(/\.[a-z0-9]+$/i, ""));
      const x = num(a.x, Math.round((work.doc.width - c.width) / 2)), y = num(a.y, Math.round((work.doc.height - c.height) / 2));
      work.put(l, c, x, y);
      work.info = `Added ${a.name || "the picture"} as layer ${l.id} at ${Math.round(x)},${Math.round(y)}, ${c.width}×${c.height}.`;
    },
    // image_render_code: the PM's code (or shader) makes a new layer. The work is done by imagecode.js, in a sandbox worker.
    async render_code(work, a) {
      if (!window.AnvilImageCode) throw new Error("The code renderer didn't load.");
      await window.AnvilImageCode.render(work, a);
    },
    async layer(work, a) {
      const doc = work.doc;
      if (a.action === "add") {
        const l = work.newLayer(a.name);
        if (a.fill_color) await paint(work, l, (g) => ((g.fillStyle = a.fill_color), g.fillRect(0, 0, doc.width, doc.height)));
        if (a.opacity !== undefined) l.opacity = a.opacity;
        if (a.blend) l.blend = a.blend;
        work.info = `Added layer ${l.id}.`;
      } else if (a.action === "merge_down") {
        const upper = work.layer(a.layer), i = doc.layers.indexOf(upper);
        if (i < 1) throw new Error("There's no layer below to merge into.");
        const lower = doc.layers[i - 1];
        const cu = await work.canvasOf(upper), cl = await work.canvasOf(lower);
        const boxes = [cu && [upper.x, upper.y, cu.width, cu.height], cl && [lower.x, lower.y, cl.width, cl.height]].filter(Boolean);
        if (boxes.length) {
          const x0 = Math.min(...boxes.map((b) => b[0])), y0 = Math.min(...boxes.map((b) => b[1]));
          const x1 = Math.max(...boxes.map((b) => b[0] + b[2])), y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
          const n = canvas(x1 - x0, y1 - y0);
          const g = ctx2d(n);
          if (cl) g.drawImage(cl, lower.x - x0, lower.y - y0);
          if (cu && upper.visible) {
            g.globalAlpha = upper.opacity;
            g.globalCompositeOperation = upper.blend === "normal" ? "source-over" : upper.blend;
            g.drawImage(cu, upper.x - x0, upper.y - y0);
          }
          work.put(lower, n, x0, y0);
        }
        doc.layers.splice(i, 1);
        doc.active = lower.id;
        work.info = `Merged into ${lower.id}.`;
      } else if (a.action === "flatten") {
        const c = await composite(doc, { work });
        doc.layers = [];
        doc.nextId = Math.max(doc.nextId, 1);
        const l = work.newLayer("Background");
        work.put(l, c, 0, 0);
        work.info = `Flattened into ${l.id}.`;
      } else throw new Error(`Layer action ${a.action} doesn't need the tab.`);
    },
    async select(work, a) {
      const doc = work.doc, W = doc.width, H = doc.height;
      let m = canvas(W, H);
      const g = ctx2d(m);
      g.fillStyle = "#fff";
      const k = a.kind;
      if (k === "rect" || k === "ellipse") {
        if ([a.x, a.y, a.w, a.h].some((v) => typeof v !== "number")) throw new Error("rect and ellipse need x, y, w and h.");
        g.fill(shapePath({ kind: k, x: a.x, y: a.y, w: a.w, h: a.h }));
      } else if (k === "lasso") {
        if (!Array.isArray(a.points) || a.points.length < 3) throw new Error("A lasso needs 3 or more points.");
        g.fill(shapePath({ kind: "lasso", points: a.points }));
      } else if (k === "all") g.fillRect(0, 0, W, H);
      else if (k === "none") m = null;
      else if (k === "wand") {
        const src = a.sample === "layer" ? await composite(doc, { work, only: doc.active }) : await composite(doc, { work });
        m = maskCanvas(flood(ctx2d(src).getImageData(0, 0, W, H), num(a.x, 0), num(a.y, 0), clamp(num(a.tolerance, 32), 0, 255)), W, H);
      } else if (k === "layer_alpha") {
        const l = work.layer(a.layer);
        const lc = await work.canvasOf(l);
        if (lc) g.drawImage(lc, l.x, l.y);
        g.globalCompositeOperation = "source-in";
        g.fillRect(0, 0, W, H);
      } else if (k === "invert") {
        const cur = await work.selection();
        if (!cur) throw new Error("Nothing is selected to invert.");
        g.fillRect(0, 0, W, H);
        g.globalCompositeOperation = "destination-out";
        g.drawImage(cur, 0, 0);
      }
      const mode = k === "invert" || k === "none" ? "replace" : a.mode || "replace";
      if (mode !== "replace" && m) {
        const cur = await work.selection();
        if (cur || mode === "add") {
          const out = canvas(W, H);
          const go = ctx2d(out);
          if (cur) go.drawImage(cur, 0, 0);
          go.globalCompositeOperation = mode === "add" ? "source-over" : mode === "subtract" ? "destination-out" : "destination-in";
          go.drawImage(m, 0, 0);
          m = out;
        }
      }
      work.setSelection(m);
      const bb = work.doc.selection?.bbox;
      work.info = bb ? `Selected about ${bb.w}×${bb.h} px at ${bb.x},${bb.y}.` : "Nothing selected.";
    },
    async fill(work, a) {
      const l = work.layer(a.layer);
      if (typeof a.x === "number" && typeof a.y === "number") {
        const c = await work.editable(l);
        const id = ctx2d(c).getImageData(0, 0, c.width, c.height);
        const mk = maskCanvas(flood(id, a.x - l.x, a.y - l.y, clamp(num(a.tolerance, 32), 0, 255)), c.width, c.height);
        await paint(work, l, (g) => {
          if (a.clear) {
            g.globalCompositeOperation = "destination-out";
            g.drawImage(mk, l.x, l.y);
            return;
          }
          const tint = canvas(c.width, c.height);
          const tg = ctx2d(tint);
          tg.drawImage(mk, 0, 0);
          tg.globalCompositeOperation = "source-in";
          tg.fillStyle = a.color;
          tg.fillRect(0, 0, c.width, c.height);
          g.drawImage(tint, l.x, l.y);
        });
        work.info = a.clear ? "Cleared the area." : `Filled the area with ${a.color}.`;
        return;
      }
      await paint(work, l, (g, copy) => {
        if (a.clear) g.clearRect(l.x, l.y, copy.width, copy.height);
        else {
          g.fillStyle = a.color;
          g.fillRect(l.x, l.y, copy.width, copy.height);
        }
      });
      work.info = `${a.clear ? "Cleared" : `Filled with ${a.color}`} ${work.doc.selection ? "the selection" : "the layer"}.`;
    },
    async draw(work, a) {
      const l = a.new_layer ? work.newLayer(a.new_layer) : work.layer(a.layer);
      await paint(work, l, (g, copy) => {
        for (const s of a.shapes || []) {
          if (!s.hard) {
            drawShape(g, s);
            continue;
          }
          // Pencil: draw solid, then snap every pixel to fully on or off.
          const t = canvas(copy.width, copy.height);
          const tg = ctx2d(t);
          tg.translate(-l.x, -l.y);
          drawShape(tg, { ...s, erase: false, blur: 0, opacity: 1 });
          tg.setTransform(1, 0, 0, 1, 0, 0);
          const id = tg.getImageData(0, 0, t.width, t.height), d = id.data;
          for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 128 ? 255 : 0;
          tg.putImageData(id, 0, 0);
          g.save();
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.globalAlpha = clamp(num(s.opacity, 1), 0, 1);
          if (s.erase) g.globalCompositeOperation = "destination-out";
          g.drawImage(t, 0, 0);
          g.restore();
        }
      });
      work.info = `Drew ${a.shapes.length} shape${a.shapes.length === 1 ? "" : "s"} on ${l.id} "${l.name}".`;
    },
    async text(work, a) {
      const l = a.layer ? work.layer(a.layer) : work.newLayer(`Text: ${String(a.text).replace(/\s+/g, " ").slice(0, 24)}`);
      const size = clamp(num(a.size, 48), 4, 1000);
      const lineHeight = num(a.line_height, size * 1.2);
      await paint(work, l, (g) => {
        g.font = `${a.italic ? "italic " : ""}${a.weight === "bold" ? "bold " : ""}${size}px ${a.font || "system-ui, sans-serif"}`;
        g.textBaseline = "top";
        g.textAlign = a.align || "left";
        g.fillStyle = a.color || "#000";
        String(a.text)
          .split("\n")
          .forEach((line, i) => {
            const y = a.y + i * lineHeight;
            if (a.stroke) {
              g.lineWidth = num(a.stroke_width, Math.max(1, size / 16));
              g.strokeStyle = a.stroke;
              g.lineJoin = "round";
              g.strokeText(line, a.x, y);
            }
            g.fillText(line, a.x, y);
          });
      }, { ignoreSelection: !a.layer });
      work.info = `Wrote the text on ${l.id}.`;
    },
    async adjust(work, a) {
      const l = work.layer(a.layer);
      if (work.isEmpty(l)) throw new Error(`Layer ${l.id} is empty.`);
      await pixels(work, l, (id) => adjust(id, a));
      work.info = `Adjusted ${l.id} (${a.kind.replace(/_/g, " ")}).`;
    },
    async filter(work, a) {
      const l = work.layer(a.layer);
      if (work.isEmpty(l)) throw new Error(`Layer ${l.id} is empty.`);
      await pixels(work, l, (id) => filter(id, a));
      work.info = `Filtered ${l.id} (${a.kind}).`;
    },
    async transform(work, a) {
      const doc = work.doc, W = doc.width, H = doc.height, k = a.kind;
      const each = async (fn) => {
        for (const l of doc.layers) {
          const c = await work.canvasOf(l);
          if (c) await fn(l, c);
        }
      };
      if (k === "crop") {
        let { x, y, w, h } = a;
        if ([x, y, w, h].some((v) => typeof v !== "number")) {
          const s = await work.selection();
          const bb = s && alphaBox(s);
          if (!bb) throw new Error("Give x, y, w and h, or select an area first.");
          ({ x, y, w, h } = bb);
        }
        x = Math.round(clamp(x, 0, W - 1));
        y = Math.round(clamp(y, 0, H - 1));
        w = Math.round(clamp(w, 1, W - x));
        h = Math.round(clamp(h, 1, H - y));
        await each((l, c) => {
          const n = canvas(w, h);
          ctx2d(n).drawImage(c, l.x - x, l.y - y);
          work.put(l, n, 0, 0);
        });
        doc.width = w;
        doc.height = h;
        work.setSelection(null);
        work.info = `Cropped to ${w}×${h}.`;
      } else if (k === "resize") {
        let nw = num(a.width, 0), nh = num(a.height, 0);
        if (!nw && !nh) throw new Error("Give width or height.");
        if (!nw) nw = (W * nh) / H;
        if (!nh) nh = (H * nw) / W;
        nw = Math.round(clamp(nw, 1, 8192));
        nh = Math.round(clamp(nh, 1, 8192));
        const sx = nw / W, sy = nh / H;
        await each((l, c) => work.put(l, scaled(c, c.width * sx, c.height * sy), l.x * sx, l.y * sy));
        doc.width = nw;
        doc.height = nh;
        work.setSelection(null);
        work.info = `Resized to ${nw}×${nh}.`;
      } else if (k === "canvas_size") {
        const nw = Math.round(clamp(num(a.width, W), 1, 8192)), nh = Math.round(clamp(num(a.height, H), 1, 8192));
        const an = a.anchor || "center";
        const fx = /left/.test(an) ? 0 : /right/.test(an) ? 1 : 0.5, fy = /top/.test(an) ? 0 : /bottom/.test(an) ? 1 : 0.5;
        const dx = Math.round((nw - W) * fx), dy = Math.round((nh - H) * fy);
        for (const l of doc.layers) (l.x += dx), (l.y += dy);
        doc.width = nw;
        doc.height = nh;
        work.setSelection(null);
        work.info = `Canvas is now ${nw}×${nh}.`;
      } else if (k === "rotate") {
        const deg = ((Math.round(num(a.degrees, 90) / 90) * 90) % 360 + 360) % 360;
        if (!deg) return;
        await each((l, c) => {
          const n = rotatedCanvas(c, deg);
          const x = deg === 90 ? H - (l.y + c.height) : deg === 180 ? W - (l.x + c.width) : l.y;
          const y = deg === 90 ? l.x : deg === 180 ? H - (l.y + c.height) : W - (l.x + c.width);
          work.put(l, n, x, y);
        });
        if (deg !== 180) [doc.width, doc.height] = [H, W];
        work.setSelection(null);
        work.info = `Rotated the image ${deg}°.`;
      } else if (k === "flip") {
        const v = a.direction === "vertical";
        await each((l, c) => work.put(l, flipped(c, a.direction), v ? l.x : W - (l.x + c.width), v ? H - (l.y + c.height) : l.y));
        work.setSelection(null);
        work.info = `Flipped the image ${v ? "vertically" : "horizontally"}.`;
      } else {
        const l = work.layer(a.layer);
        if (l.locked) throw new Error(`Layer "${l.name}" is locked.`);
        const c = await work.canvasOf(l);
        if (!c) throw new Error(`Layer ${l.id} is empty.`);
        const cx = l.x + c.width / 2, cy = l.y + c.height / 2;
        let n;
        if (k === "layer_scale") {
          let nw = num(a.width, 0), nh = num(a.height, 0);
          const sc = num(a.scale, 0);
          if (sc) (nw = c.width * sc), (nh = c.height * sc);
          if (!nw && !nh) throw new Error("Give scale, or width or height.");
          if (!nw) nw = (c.width * nh) / c.height;
          if (!nh) nh = (c.height * nw) / c.width;
          n = scaled(c, clamp(nw, 1, 16384), clamp(nh, 1, 16384));
        } else if (k === "layer_rotate") n = rotatedCanvas(c, num(a.degrees, 0));
        else if (k === "layer_flip") n = flipped(c, a.direction);
        else throw new Error(`Unknown transform ${k}.`);
        work.put(l, n, cx - n.width / 2, cy - n.height / 2);
        work.info = `Transformed ${l.id}: now ${n.width}×${n.height} at ${Math.round(cx - n.width / 2)},${Math.round(cy - n.height / 2)}.`;
      }
    },
  };

  // ---- Looking and exporting ----
  // A grid drawn over a picture: cw × ch image pixels from ox, oy, shown at sc per pixel. Labels every step image pixels.
  function drawGrid(g, ox, oy, cw, ch, sc, step, outW, outH) {
    g.strokeStyle = "rgba(255,0,128,0.55)";
    g.fillStyle = "rgba(255,0,128,0.9)";
    g.lineWidth = 1;
    g.font = "11px sans-serif";
    for (let x = Math.ceil(ox / step) * step; x < ox + cw; x += step) {
      const sx = (x - ox) * sc;
      g.beginPath(); g.moveTo(sx + 0.5, 0); g.lineTo(sx + 0.5, outH); g.stroke();
      g.fillText(String(x), sx + 2, 11);
    }
    for (let y = Math.ceil(oy / step) * step; y < oy + ch; y += step) {
      const sy = (y - oy) * sc;
      g.beginPath(); g.moveTo(0, sy + 0.5); g.lineTo(outW, sy + 0.5); g.stroke();
      g.fillText(String(y), 2, sy - 2);
    }
  }
  async function look(doc, a = {}) {
    if (a.scale || a.tile) return zoom(doc, a);
    let c = await composite(doc, { only: a.layer || null });
    let ox = 0, oy = 0;
    if (a.region) {
      const x = Math.round(clamp(a.region.x, 0, doc.width - 1)), y = Math.round(clamp(a.region.y, 0, doc.height - 1));
      const w = Math.round(clamp(a.region.w, 1, doc.width - x)), h = Math.round(clamp(a.region.h, 1, doc.height - y));
      const n = canvas(w, h);
      ctx2d(n).drawImage(c, -x, -y);
      c = n;
      ox = x;
      oy = y;
    }
    const size = clamp(Math.round(num(a.size, 768)), 256, 1024);
    const sc = Math.min(1, size / Math.max(c.width, c.height)) || 1;
    const out = canvas(c.width * sc, c.height * sc);
    const g = ctx2d(out);
    // Checkerboard under clear pixels, so "empty" is visible.
    const t = 12;
    if (a.background) (g.fillStyle = a.background), g.fillRect(0, 0, out.width, out.height);
    else for (let y = 0; y < out.height; y += t) for (let x = 0; x < out.width; x += t) (g.fillStyle = (x / t + y / t) % 2 ? "#d9d9d9" : "#f4f4f4"), g.fillRect(x, y, t, t);
    g.imageSmoothingQuality = "high";
    if (sc > 1.5) g.imageSmoothingEnabled = false;
    g.drawImage(c, 0, 0, out.width, out.height);
    if (a.grid) drawGrid(g, ox, oy, c.width, c.height, sc, 100, out.width, out.height);
    const label = `${a.layer ? `layer ${a.layer}` : "image"}${a.region ? ` region ${ox},${oy} ${c.width}×${c.height}` : ""}`;
    return {
      images: [{ label, data: a.format === "png" ? out.toDataURL("image/png") : out.toDataURL("image/jpeg", 0.9) }],
      info: `${label}, shown at ${out.width}×${out.height} (scale ${sc.toFixed(2)}; image pixels = picture pixels ÷ ${sc.toFixed(2)}${ox || oy ? ` + offset ${ox},${oy}` : ""}).`,
    };
  }
  // The pixel helpers (imagepixels.js, window.AnvilPixels), loaded with this engine by studio-image.js.
  const pixelLib = () => {
    if (!window.AnvilPixels) throw new Error("The pixel helpers (imagepixels.js) did not load.");
    return window.AnvilPixels;
  };
  // A PNG's size in bytes, from its data: URL. A picture the PM gets is kept under 1.4 MB (the most the server takes).
  const PNG_LIMIT = 1.4 * 1024 * 1024;
  const pngSize = (url) => (url.length - url.indexOf(",") - 1) * 0.75;
  // The document with one layer only, shown as stored (full opacity, normal blend, visible).
  const onlyLayer = (doc, id) => ({ ...doc, layers: doc.layers.filter((l) => l.id === id).map((l) => ({ ...l, opacity: 1, blend: "normal", visible: true })) });
  const hasLayer = (doc, id) => doc.layers.some((l) => l.id === id);

  // image_look with scale or tile: a region, or one tile of the picture, drawn at scale with nearest-neighbour pixels, as a PNG.
  // With neither region nor tile it shows tile 0,0. Each image pixel is a square of scale × scale picture pixels.
  async function zoom(doc, a) {
    const P = pixelLib();
    if (a.region && a.tile) throw new Error("Give region or tile, not both.");
    const scale = clamp(Math.round(num(a.scale, 1)), 1, 64);
    const cap = Math.floor(1024 / scale); // image pixels a side that fit in 1024 picture pixels
    let r;
    let tile = null;
    let cut = "";
    if (a.region) {
      const q = a.region;
      r = P.clampRect(doc.width, doc.height, q);
      if (!r) throw new Error(`The region is off the picture (the picture is ${doc.width}×${doc.height} px).`);
      if (r.x !== Math.round(q.x) || r.y !== Math.round(q.y) || r.w !== Math.round(q.w) || r.h !== Math.round(q.h)) cut += ` The region was clamped to the picture: x ${r.x}, y ${r.y}, ${r.w}×${r.h}.`;
      if (r.w > cap || r.h > cap) {
        r = { ...r, w: Math.min(r.w, cap), h: Math.min(r.h, cap) };
        cut += ` It was cut to ${r.w}×${r.h} so the picture fits 1024 px a side at scale ${scale}.`;
      }
    } else {
      const size = clamp(Math.round(num(a.tile_size, Math.floor(768 / scale))), 1, cap);
      const col = a.tile ? Math.round(a.tile.col) : 0;
      const row = a.tile ? Math.round(a.tile.row) : 0;
      r = P.tileRect(doc.width, doc.height, size, col, row);
      tile = { col, row, size, ...P.tileCount(doc.width, doc.height, size) };
    }
    const c = await composite(doc, { only: a.layer || null });
    let w = r.w;
    let h = r.h;
    let out;
    let url;
    for (;;) {
      out = canvas(w * scale, h * scale);
      const g = ctx2d(out);
      // Checkerboard under clear pixels, so "empty" is visible.
      const t = 12;
      for (let y = 0; y < out.height; y += t) for (let x = 0; x < out.width; x += t) (g.fillStyle = (x / t + y / t) % 2 ? "#d9d9d9" : "#f4f4f4"), g.fillRect(x, y, t, t);
      g.imageSmoothingEnabled = false;
      g.drawImage(c, r.x, r.y, w, h, 0, 0, out.width, out.height);
      if (a.grid) drawGrid(g, r.x, r.y, w, h, scale, P.gridStep(scale), out.width, out.height);
      url = out.toDataURL("image/png");
      if (pngSize(url) <= PNG_LIMIT || w * h <= 1) break;
      w = Math.max(1, Math.floor(w * 0.75));
      h = Math.max(1, Math.floor(h * 0.75));
      cut += ` The picture was over 1.4 MB as a PNG, so it was drawn smaller: ${w}×${h} image pixels. Use a smaller tile_size or region for the rest.`;
    }
    const sc = `scale ${scale} (each image pixel is ${scale}×${scale} picture pixels)`;
    const where = `image rectangle x ${r.x}-${r.x + w - 1}, y ${r.y}-${r.y + h - 1} (${w}×${h} px), shown at ${out.width}×${out.height}`;
    const lay = a.layer ? `layer ${a.layer}, ` : "";
    let label;
    let info;
    if (tile) {
      label = `${lay}tile ${tile.col},${tile.row}`;
      const more = tile.col + 1 < tile.cols ? `next: tile {col:${tile.col + 1},row:${tile.row}}` : tile.row + 1 < tile.rows ? `next: tile {col:0,row:${tile.row + 1}}` : "That is the last tile.";
      info = `${lay}tile ${tile.col},${tile.row} of ${tile.cols}×${tile.rows} (${tile.size} px tiles): ${where}, ${sc}. ${more}`;
    } else {
      label = `${lay}region ${r.x},${r.y} ${w}×${h}`;
      info = `${lay}region ${r.x},${r.y} ${w}×${h}: ${where}, ${sc}.`;
    }
    info += `${cut} Image pixel = picture pixel ÷ ${scale} + offset ${r.x},${r.y}.`;
    return { images: [{ label, data: url }], info };
  }

  // image_probe: the exact colors of a region (up to 64 × 64 pixels) or of a list of points, as text (imagepixels.js).
  async function probe(doc, a = {}) {
    const P = pixelLib();
    if (a.region && a.points) throw new Error("Give region or points, not both.");
    if (a.layer && !hasLayer(doc, a.layer)) throw new Error(`No layer ${a.layer}. image_get lists the layers.`);
    const what = a.layer ? `layer ${a.layer} "${doc.layers.find((l) => l.id === a.layer).name}"` : "all visible layers";
    const head = `Probe of ${what} on "${doc.title}", ${doc.width}×${doc.height} px. Coordinates are image pixels.`;
    const c = await composite(a.layer ? onlyLayer(doc, a.layer) : doc);
    const g = ctx2d(c);
    if (a.points) {
      if (!Array.isArray(a.points) || !a.points.length || a.points.length > P.MAX_POINTS) throw new Error(`points takes 1 to ${P.MAX_POINTS} [x, y] pairs.`);
      const pts = a.points.map((p) => {
        if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => Number.isFinite(v))) throw new Error("Each point is [x, y], in image pixels.");
        const x = Math.round(p[0]);
        const y = Math.round(p[1]);
        if (x < 0 || y < 0 || x >= doc.width || y >= doc.height) return { x, y, c: null };
        const d = g.getImageData(x, y, 1, 1).data;
        return { x, y, c: [d[0], d[1], d[2], d[3]] };
      });
      return { info: [head, ...P.pointLines(pts)].join("\n") };
    }
    const q = a.region;
    if (!q) throw new Error("Give a region (up to 64×64 pixels) or points.");
    if (!(q.w >= 1 && q.h >= 1)) throw new Error("The region needs w and h of at least 1.");
    if (q.w * q.h > P.MAX_REGION) throw new Error(`A region is at most ${P.MAX_REGION} pixels (64×64); this one is ${q.w}×${q.h}. Probe smaller parts, or give points.`);
    const r = P.clampRect(doc.width, doc.height, q);
    if (!r) throw new Error(`The region is off the picture (the picture is ${doc.width}×${doc.height} px).`);
    const cut = r.x !== Math.round(q.x) || r.y !== Math.round(q.y) || r.w !== Math.round(q.w) || r.h !== Math.round(q.h) ? ` Clamped to the picture: x ${r.x}, y ${r.y}, ${r.w}×${r.h}.` : "";
    const d = g.getImageData(r.x, r.y, r.w, r.h).data;
    const lines = P.regionLines(d, r.w, r.h, { x0: r.x, y0: r.y, format: a.format || "auto" });
    return { info: [head, `Region x ${r.x}, y ${r.y}, ${r.w}×${r.h} px (${r.w * r.h} pixels).${cut}`, ...lines].join("\n") };
  }

  // image_diff: what changed between the picture and an earlier one (the server picks it and says which). Text, and the
  // picture with the changed pixels in magenta and their box in yellow; for a small change on a big picture, the box zoomed
  // with before and now side by side.
  async function diff(doc, a = {}) {
    const P = pixelLib();
    const before = a.before;
    if (!before) throw new Error("No earlier picture to compare with.");
    if (a.layer && !hasLayer(doc, a.layer)) throw new Error(`No layer ${a.layer}. image_get lists the layers.`);
    const W = Math.max(doc.width, before.width);
    const H = Math.max(doc.height, before.height);
    const th = clamp(Math.round(num(a.threshold, 0)), 0, 255);
    // The picture (or only the layer) on a W × H canvas, so both sides line up at the top left.
    const flat = async (d) => {
      const c = canvas(W, H);
      ctx2d(c).drawImage(await composite(a.layer ? onlyLayer(d, a.layer) : d), 0, 0);
      return c;
    };
    const A = await flat(before);
    const B = await flat(doc);
    const res = P.diff(ctx2d(A).getImageData(0, 0, W, H).data, ctx2d(B).getImageData(0, 0, W, H).data, W, H, th);
    const lines = P.diffLines(res, { compared: a.label, layer: a.layer, threshold: th, before: { w: before.width, h: before.height }, now: { w: doc.width, h: doc.height } });
    const images = [];
    if (res.count) {
      const bb = res.bbox;
      // The whole picture, faded to gray, with the changes on top.
      const picture = (size) => {
        const sc = Math.min(1, size / Math.max(W, H));
        const out = canvas(W * sc, H * sc);
        const g = ctx2d(out);
        g.fillStyle = "#ffffff";
        g.fillRect(0, 0, out.width, out.height);
        g.filter = "grayscale(1)";
        g.globalAlpha = 0.35;
        g.imageSmoothingQuality = "high";
        g.drawImage(B, 0, 0, out.width, out.height);
        g.filter = "none";
        g.globalAlpha = 1;
        // The box sits 2 picture pixels outside the change, so it shows around a single pixel too.
        const ox = Math.floor(bb.x * sc) - 2;
        const oy = Math.floor(bb.y * sc) - 2;
        g.strokeStyle = "#ffd400";
        g.lineWidth = 1;
        g.strokeRect(ox + 0.5, oy + 0.5, Math.ceil(bb.w * sc) + 3, Math.ceil(bb.h * sc) + 3);
        // Each change is at least 3 picture pixels square, so a small one shows on a big picture.
        const s = Math.max(3, Math.ceil(sc));
        g.fillStyle = "#ff00ff";
        for (let p = 0; p < res.mask.length; p++) {
          if (!res.mask[p]) continue;
          const x = p % W;
          const y = (p - x) / W;
          g.fillRect(Math.floor((x + 0.5) * sc - s / 2), Math.floor((y + 0.5) * sc - s / 2), s, s);
        }
        return out;
      };
      let size = clamp(Math.round(num(a.size, 768)), 256, 1024);
      let url;
      for (;;) {
        url = picture(size).toDataURL("image/png");
        if (pngSize(url) <= PNG_LIMIT || size <= 256) break;
        size = Math.floor(size * 0.75);
      }
      images.push({ label: "changes (magenta), box in yellow", data: url });
      // A small change on a big picture: the box, with 2 pixels around it, before | now at a zoom that fits 768 px.
      if (Math.max(bb.w, bb.h) <= 64 && Math.max(W, H) > 128) {
        const pad = 2;
        const x0 = Math.max(0, bb.x - pad);
        const y0 = Math.max(0, bb.y - pad);
        const pw = Math.min(W, bb.x + bb.w + pad) - x0;
        const ph = Math.min(H, bb.y + bb.h + pad) - y0;
        const z = Math.max(1, Math.floor(360 / Math.max(pw, ph)));
        const head = 18;
        const gap = 16;
        const out = canvas(pw * z * 2 + gap, ph * z + head);
        const g = ctx2d(out);
        g.fillStyle = "#ffffff";
        g.fillRect(0, 0, out.width, out.height);
        g.imageSmoothingEnabled = false;
        g.fillStyle = "#333333";
        g.font = "12px sans-serif";
        g.fillText("before", 2, 13);
        g.fillText("now", pw * z + gap + 2, 13);
        g.drawImage(A, x0, y0, pw, ph, 0, head, pw * z, ph * z);
        g.drawImage(B, x0, y0, pw, ph, pw * z + gap, head, pw * z, ph * z);
        images.push({ label: `changed area ${x0},${y0} ${pw}×${ph}, before | now`, data: out.toDataURL("image/png") });
      }
    }
    return { images, info: lines.join("\n") };
  }

  async function exportImage(doc, { format = "png", quality = 0.92 } = {}) {
    const mime = format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
    const c = await composite(doc, { background: format === "jpeg" ? "#ffffff" : null });
    return { images: [{ label: "export", data: c.toDataURL(mime, quality) }], info: `${doc.width}×${doc.height} ${format}` };
  }

  // One op on a document. finish: false keeps the result as canvases, for live previews.
  async function apply(op, args = {}, doc, { finish = true } = {}) {
    if (op === "look") return look(doc, args);
    if (op === "export") return exportImage(doc, args);
    if (op === "probe") return probe(doc, args);
    if (op === "diff") return diff(doc, args);
    const fn = OPS[op];
    if (!fn) throw new Error(`Unknown image op ${op}.`);
    if (!doc && op !== "new" && op !== "open") throw new Error("No image is open.");
    const work = new Work(doc || { width: 1, height: 1, layers: [], nextId: 1 });
    await fn(work, args);
    return finish ? work.finish() : work;
  }

  // Run one op on a working copy the caller already has (the editor's local edits).
  async function run(work, op, args = {}) {
    const fn = OPS[op];
    if (!fn || op === "new" || op === "open") throw new Error(`Can't run ${op} locally.`);
    await fn(work, args);
    return work;
  }
  // A canvas this tab already has for a stored layer file.
  const seed = (file, c) => file && c && !String(file).startsWith("new:") && cache.set(file, Promise.resolve(c));

  // A small picture of a stored layer file, as a data: URL (the layers panel's thumbnails).
  async function thumb(file, size = 40) {
    const c = await loadFile(file);
    const k = Math.min(1, size / Math.max(c.width, c.height));
    const t = canvas(c.width * k, c.height * k);
    ctx2d(t).drawImage(c, 0, 0, t.width, t.height);
    return t.toDataURL("image/png");
  }
  const setLoader = (l) => (loader = { ...loader, ...l });

  window.AnvilImage = { apply, run, seed, setLoader, thumb, copy: copyOf, composite, loadFile, Work, selectionCanvas, shapePath, alphaBox, parseColor, canvas, ctx2d, curveLut };
})();
