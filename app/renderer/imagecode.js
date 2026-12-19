// Studio's code renderer, page side (image_render_code): starts the sandbox worker (imagecode-worker.js) for one job, stops it at
// max_ms, and puts the result in a new layer. Loaded when the server asks for a render (studio-image.js), after the engine and
// imagecode-lib.js. All the PM's code runs in the worker, so this page never waits on it: the page stays responsive during a run.
(function () {
  'use strict';
  const L = window.AnvilImageCodeLib;
  const WORKER = 'imagecode-worker.js';

  // Runs one job in a new worker. Resolves with the RGBA bytes of the region; rejects with the message the PM sees.
  function runWorker(msg, maxMs) {
    return new Promise((resolve, reject) => {
      let w;
      try {
        w = new Worker(WORKER);
      } catch (e) {
        reject(new Error(`render_code error: the render worker could not start (${L.errText(e)})`));
        return;
      }
      const began = Date.now();
      const finish = (fn, v) => {
        clearTimeout(timer);
        w.terminate();
        fn(v);
      };
      // A loop that never ends is stopped here; the page itself never blocks.
      const timer = setTimeout(() => finish(reject, new Error(L.timeoutError(Date.now() - began, maxMs))), maxMs);
      w.onmessage = (e) => {
        const m = e.data || {};
        if (m.type === 'done') finish(resolve, new Uint8ClampedArray(m.buffer));
        else if (m.type === 'error') finish(reject, new Error(m.message));
      };
      w.onerror = (e) => {
        if (e.preventDefault) e.preventDefault();
        finish(reject, new Error(`render_code error: the render worker failed (${e.message || 'no details'})`));
      };
      const transfer = msg.pixels ? [msg.pixels.buffer] : [];
      w.postMessage({ type: 'render', ...msg }, transfer);
    });
  }

  // The render_code op: a new layer above the active one, at the region, with the picture the code made.
  async function render(work, a) {
    const doc = work.doc;
    const job = L.checkRender(a, doc.width, doc.height);
    const { region: r } = job;
    const began = Date.now();
    // The picture before this render, for sample(x, y): only when the code asks for it.
    let pixels = null;
    if (job.mode === 'code' && /\bsample\b/.test(job.code)) {
      const c = await window.AnvilImage.composite(doc, { work });
      pixels = window.AnvilImage.ctx2d(c).getImageData(0, 0, c.width, c.height).data;
    }
    const bytes = await runWorker({ mode: job.mode, code: job.code, shader: job.shader, region: r, W: doc.width, H: doc.height, t: job.t, samples: job.samples, pixels }, job.maxMs);
    const out = window.AnvilImage.canvas(r.w, r.h);
    window.AnvilImage.ctx2d(out).putImageData(new ImageData(bytes, r.w, r.h), 0, 0);
    const l = work.newLayer(job.name);
    work.put(l, out, r.x, r.y);
    const ms = Date.now() - began;
    const how = job.mode === 'shader' ? 'a shader (WebGL2)' : `${job.samples} sample${job.samples === 1 ? '' : 's'} per pixel`;
    work.info = `Rendered ${r.w}×${r.h} px at ${r.x},${r.y} into layer ${l.id} "${job.name}" in ${ms} ms (${r.w * r.h} pixels, ${how})${r.clipped ? '. The region was cut to the picture' : ''}.`;
  }

  window.AnvilImageCode = { render };
})();
