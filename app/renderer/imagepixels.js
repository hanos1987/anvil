'use strict';
// Pixel facts for Image mode's probe, look (scale and tile) and diff: pure functions over RGBA bytes (4 per pixel, row by
// row, 0-255 each), with no canvas, so the page's engine (imageengine.js) and the node tests share them. In the page this is
// window.AnvilPixels; under require() it is the module. Every coordinate here is an image pixel.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnvilPixels = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MAX_REGION = 4096;   // pixels in one probed region (64 × 64)
  const MAX_POINTS = 256;
  const MAX_PALETTE = 64;    // colors listed; a pixel of a color past these shows as ?
  const MAX_EXAMPLES = 12;   // changed pixels named in a diff
  const SEMI_NOTE = 'The colors of semi-transparent pixels are approximate (the canvas keeps them premultiplied). Their alpha is exact.';

  const hex2 = (v) => v.toString(16).padStart(2, '0');
  const hexOf = (c) => `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}${hex2(c[3])}`;
  // One number for the four bytes of a pixel, so the colors can be counted in a Map.
  const keyOf = (d, i) => ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) >>> 0;

  // The distinct colors of a w × h region, most common first (a tie goes to the one met first). index maps a color's key to its place.
  function palette(d, w, h) {
    const seen = new Map();
    for (let p = 0; p < w * h; p++) {
      const i = p * 4;
      const k = keyOf(d, i);
      const e = seen.get(k);
      if (e) e.n++;
      else seen.set(k, { key: k, c: [d[i], d[i + 1], d[i + 2], d[i + 3]], n: 1 });
    }
    const colors = [...seen.values()].sort((a, b) => b.n - a.n);
    const index = new Map(colors.map((e, i) => [e.key, i]));
    return { colors, index };
  }

  // "Palette (most common first, 2 colors): 0=#ff0000ff 1=#0000ffff".
  function paletteLine(pal) {
    const n = pal.colors.length;
    const shown = pal.colors.slice(0, MAX_PALETTE).map((e, i) => `${i}=${hexOf(e.c)} x${e.n}`);
    const more = n - shown.length;
    return `Palette (most common first, ${n} color${n === 1 ? '' : 's'}): ${shown.join(' ')}${more > 0 ? `, and ${more} more not listed (shown as ?)` : ''}`;
  }

  // [id, count] runs of a list of ids.
  function runsOf(ids) {
    const out = [];
    for (const id of ids) {
      const last = out[out.length - 1];
      if (last && last[0] === id) last[1]++;
      else out.push([id, 1]);
    }
    return out;
  }

  // The rows of a region as text, runs ("0x3 1x1", palette index x count, left to right) or grid ("0 0 0 1"), one line per row.
  // Lines name image coordinates: x0 is where the region starts. A row the same as the one above is said once: "y=1..63 same".
  function rowLines(d, w, h, pal, { x0 = 0, y0 = 0, format = 'runs' } = {}) {
    const texts = [];
    for (let y = 0; y < h; y++) {
      const ids = [];
      for (let x = 0; x < w; x++) {
        const id = pal.index.get(keyOf(d, (y * w + x) * 4));
        ids.push(id < MAX_PALETTE ? id : '?');
      }
      texts.push(format === 'grid' ? ids.join(' ') : runsOf(ids).map(([id, n]) => `${id}x${n}`).join(' '));
    }
    const lines = [];
    for (let y = 0; y < h; ) {
      let e = y;
      while (e + 1 < h && texts[e + 1] === texts[y]) e++;
      lines.push(`y=${y0 + y} x=${x0}: ${texts[y]}`);
      if (e === y + 1) lines.push(`y=${y0 + e} same`);
      else if (e > y) lines.push(`y=${y0 + y + 1}..${y0 + e} same`);
      y = e + 1;
    }
    return lines;
  }

  // Per channel min, max and mean, and the color counts. A semi-transparent pixel adds the note about its color.
  function statLines(d, w, h, pal) {
    const n = w * h;
    const names = ['R', 'G', 'B', 'A'];
    const min = [255, 255, 255, 255];
    const max = [0, 0, 0, 0];
    const sum = [0, 0, 0, 0];
    let clear = 0;
    let semi = 0;
    for (let p = 0; p < n; p++) {
      const i = p * 4;
      for (let c = 0; c < 4; c++) {
        const v = d[i + c];
        if (v < min[c]) min[c] = v;
        if (v > max[c]) max[c] = v;
        sum[c] += v;
      }
      if (d[i + 3] === 0) clear++;
      else if (d[i + 3] < 255) semi++;
    }
    const lines = [`Stats: ${names.map((nm, c) => `${nm} min ${min[c]} max ${max[c]} mean ${(sum[c] / n).toFixed(1)}`).join('; ')}.`];
    lines.push(`Distinct colors: ${pal.colors.length}. Fully transparent pixels: ${clear}. Semi-transparent pixels (alpha 1-254): ${semi}.`);
    if (semi) lines.push(SEMI_NOTE);
    return lines;
  }

  // The whole report for a region: palette, rows and stats, as lines. format is runs, grid or auto (the shorter of the two).
  function regionLines(d, w, h, { x0 = 0, y0 = 0, format = 'auto' } = {}) {
    const pal = palette(d, w, h);
    let rows = rowLines(d, w, h, pal, { x0, y0, format: 'runs' });
    let used = 'runs';
    if (format === 'grid' || format === 'auto') {
      const grid = rowLines(d, w, h, pal, { x0, y0, format: 'grid' });
      if (format === 'grid' || grid.join('\n').length < rows.join('\n').length) (rows = grid), (used = 'grid');
    }
    return [paletteLine(pal), `Rows (${used}${used === 'runs' ? ': palette index x count' : ': one palette index per pixel'}):`, ...rows, ...statLines(d, w, h, pal)];
  }

  // A point's line: its color, or that it is off the picture. points: [{ x, y, c }], c = [r, g, b, a] or null when off the picture.
  function pointLines(points) {
    const lines = points.map(({ x, y, c }) => (c ? `${x},${y} = ${c[0]},${c[1]},${c[2]},${c[3]} ${hexOf(c)}` : `${x},${y} = outside the image`));
    if (points.some((p) => p.c && p.c[3] > 0 && p.c[3] < 255)) lines.push(SEMI_NOTE);
    return lines;
  }

  // How many tiles of tile px fit a W × H picture (the last row and column may be cut short).
  function tileCount(W, H, tile) {
    return { cols: Math.ceil(W / tile), rows: Math.ceil(H / tile) };
  }

  // The part of the picture one tile covers, as { x, y, w, h }. A tile that is not on the picture is an error.
  function tileRect(W, H, tile, col, row) {
    const t = tileCount(W, H, tile);
    if (!Number.isInteger(col) || !Number.isInteger(row) || col < 0 || row < 0 || col >= t.cols || row >= t.rows) {
      throw new Error(`Tile ${col},${row} is not on the picture. It has ${t.cols}×${t.rows} tiles of ${tile} px (columns 0-${t.cols - 1}, rows 0-${t.rows - 1}).`);
    }
    const x = col * tile;
    const y = row * tile;
    return { x, y, w: Math.min(tile, W - x), h: Math.min(tile, H - y) };
  }

  // The part of a region that is on the picture, as { x, y, w, h }, or null when none of it is.
  function clampRect(W, H, r) {
    const x0 = Math.max(0, Math.round(r.x));
    const y0 = Math.max(0, Math.round(r.y));
    const x1 = Math.min(W, Math.round(r.x) + Math.round(r.w));
    const y1 = Math.min(H, Math.round(r.y) + Math.round(r.h));
    return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  // The grid's label step in image pixels: 100 for zooms below 8, and at 8 and up the smallest step that puts labels 64 picture pixels apart.
  function gridStep(scale) {
    if (!(scale >= 8)) return 100;
    return [1, 2, 4, 8, 16, 32, 64, 100, 128, 256].find((s) => s * scale >= 64) || 256;
  }

  // The changed pixels between two w × h pictures. A pixel changed when one channel moves by more than threshold.
  // mask has 1 for each changed pixel; examples are the first changed pixels in reading order.
  function diff(a, b, w, h, threshold = 0) {
    const mask = new Uint8Array(w * h);
    const examples = [];
    let count = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -1;
    let y1 = -1;
    for (let p = 0; p < w * h; p++) {
      const i = p * 4;
      let far = 0;
      for (let c = 0; c < 4; c++) far = Math.max(far, Math.abs(a[i + c] - b[i + c]));
      if (far <= threshold) continue;
      mask[p] = 1;
      count++;
      const x = p % w;
      const y = (p - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (examples.length < MAX_EXAMPLES) examples.push({ x, y, before: [a[i], a[i + 1], a[i + 2], a[i + 3]], after: [b[i], b[i + 1], b[i + 2], b[i + 3]] });
    }
    return { count, total: w * h, mask, examples, bbox: count ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null };
  }

  // The diff as lines of text. meta: { compared, layer, threshold, before: { w, h }, now: { w, h } }.
  function diffLines(res, meta) {
    const lines = [];
    if (meta.compared) lines.push(`Compared with ${meta.compared}.`);
    if (meta.layer) lines.push(`Only layer ${meta.layer} was compared.`);
    if (meta.threshold) lines.push(`Tolerance: ${meta.threshold} per channel.`);
    if (meta.before.w !== meta.now.w || meta.before.h !== meta.now.h) {
      lines.push(`The picture changed size: ${meta.before.w}×${meta.before.h} before, ${meta.now.w}×${meta.now.h} now. Pixels outside a picture count as transparent.`);
    }
    if (!res.count) return [...lines, 'No pixels changed.'];
    const b = res.bbox;
    lines.push(`Changed pixels: ${res.count} of ${res.total} (${((100 * res.count) / res.total).toFixed(2)}%).`);
    lines.push(`Bounding box: x ${b.x}, y ${b.y}, ${b.w}×${b.h} px.`);
    lines.push(`Examples (x,y before->after):`);
    for (const e of res.examples) lines.push(`  ${e.x},${e.y} ${hexOf(e.before)}->${hexOf(e.after)}`);
    if (res.count > res.examples.length) lines.push(`  ... and ${res.count - res.examples.length} more.`);
    return lines;
  }

  return { MAX_REGION, MAX_POINTS, MAX_PALETTE, SEMI_NOTE, hexOf, palette, paletteLine, rowLines, statLines, regionLines, pointLines, tileCount, tileRect, clampRect, gridStep, diff, diffLines };
});
