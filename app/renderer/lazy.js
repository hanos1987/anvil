'use strict';
// Anvil renderer: loads the big libraries only when a view needs them. index.html lists each one as
// <link rel="anvil-lazy" data-name="..." href="..."> (data-label is the name a toast gives it). A.lazy.load(names) adds the
// stylesheet or script once and resolves when the browser has run it. A caller that comes while it is loading waits for the
// same load. A load that fails is forgotten, so the next call tries again, and a toast says so. The href is read from the
// element, so it works under file:// (Electron) and with any ?v= hash the web gateway adds.
(function (A) {
  'use strict';
  // name -> promise, while the library loads and once it has loaded.
  const loads = new Map();

  // The link element that names a library, or null.
  const entryOf = (name) => document.querySelector(`link[rel~="anvil-lazy"][data-name="${name}"]`);

  // Adds the stylesheet or script for one entry, and resolves when the browser has loaded it.
  function addTag(entry) {
    const url = entry.href;   // resolved against the page's address
    const css = /\.css([?#]|$)/i.test(url);
    return new Promise((resolve, reject) => {
      const el = document.createElement(css ? 'link' : 'script');
      if (css) {
        el.rel = 'stylesheet';
        el.href = url;
      } else {
        el.src = url;
        el.async = false;   // scripts run in the order they are added
      }
      el.onload = () => resolve();
      el.onerror = () => {
        el.remove();
        reject(new Error(`could not load ${entry.dataset.name}`));
      };
      document.head.append(el);
    });
  }

  // One library, loaded once. quiet: no toast on a failure (the background warm-up).
  function loadOne(name, quiet) {
    if (loads.has(name)) return loads.get(name);
    const entry = entryOf(name);
    if (!entry) return Promise.reject(new Error(`no library called ${name}`));
    const p = addTag(entry).catch((err) => {
      loads.delete(name);   // the next call tries again
      if (!quiet && A.toast) A.toast('error', `Couldn't load ${entry.dataset.label || name}. It will be tried again when you need it.`);
      throw err;
    });
    loads.set(name, p);
    return p;
  }

  // Loads the named libraries in order (one that needs another comes after it). Resolves when all are in; rejects when one
  // fails, so the caller can show its own message. The rejection is handled by the caller.
  function load(names, quiet = false) {
    const list = Array.isArray(names) ? names : [names];
    let chain = null;
    for (const name of list) chain = chain ? chain.then(() => loadOne(name, quiet)) : loadOne(name, quiet);
    return chain || Promise.resolve();
  }

  A.lazy = { load };

  // The background warm-up: once the page has its first snapshot, on a wide screen and when the browser is idle, the editor and
  // the terminal are loaded, so the first doc or terminal opens at once. Nothing waits for it, and a phone does not do it.
  let warmed = false;
  function warm() {
    if (warmed || !window.matchMedia || !window.matchMedia('(min-width: 821px)').matches) return;
    warmed = true;
    const run = () => {
      load(['doc-editor'], true).catch(() => {});
      load(['xterm-css', 'xterm', 'xterm-fit'], true).catch(() => {});
    };
    if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 2000);
  }
  A.on('snapshot', warm);
})(window.A);
