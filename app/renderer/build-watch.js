'use strict';
// Anvil renderer: notices when the server runs a newer build than this page. The page keeps the first build the server
// names (GET /api/health, or the control websocket's snapshot). A later answer with another build shows a small banner:
// "Anvil was updated. Reload to get the new version." Once the page has been idle or hidden for QUIET_MS with nothing
// typed (no draft in any box, no field focused, no dialog open), it reloads by itself. A draft is never lost.
window.A = window.A || {};
(function (A) {
  const POLL_MS = 60000; // the health check, at most this often, and only while the tab is visible
  const TICK_MS = 2000; // how often the page asks whether it may reload now
  let loaded = null; // the build this page runs
  let stale = false; // the server has moved on to another build
  let banner = null;
  let quietSince = Date.now(); // the last touch, or the moment the tab was hidden

  // Tests may shorten the quiet time (the owner waits 30 s).
  A.buildWatch = { quietMs: 30000 };

  // A typed draft in any visible box, or a field with the cursor in it.
  const busy = () => {
    const field = document.activeElement;
    if (field && (/^(INPUT|TEXTAREA|SELECT)$/.test(field.tagName) || field.isContentEditable)) return true;
    const draft = [...document.querySelectorAll('textarea, input, [contenteditable="true"]')].some((el) => {
      if (['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(el.type)) return false;
      const text = el.isContentEditable ? el.textContent : el.value;
      return !!String(text || '').trim() && el.getClientRects().length > 0;
    });
    if (draft) return true;
    // A dialog that is open: the owner is deciding something. A.modal (util.js) puts it in #modal-root and takes it out on close.
    return !!document.querySelector('#modal-root [role="dialog"], dialog[open]');
  };

  const touch = () => { quietSince = Date.now(); };
  for (const type of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart', 'scroll']) {
    document.addEventListener(type, touch, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', touch);

  function showBanner() {
    if (banner) return;
    const reload = A.el('button', { class: 'build-banner-reload', type: 'button', text: 'Reload' });
    reload.addEventListener('click', () => location.reload());
    banner = A.el('div', { class: 'build-banner', role: 'status' },
      A.el('span', { text: 'Anvil was updated. Reload to get the new version.' }), reload);
    document.body.append(banner);
  }

  // Called with the build a server answer names (or nothing). The first build is the page's own.
  function seen(build) {
    if (!build || typeof build !== 'string') return;
    if (loaded === null) { loaded = build; return; }
    if (build !== loaded && !stale) { stale = true; showBanner(); }
  }

  // Asks the server for its build. Skipped while the tab is hidden, so a background tab costs nothing.
  async function poll() {
    if (document.hidden) return;
    try {
      const h = await A.get('/api/health');
      seen(h && h.build);
    } catch { /* the connection state already shows the server is down */ }
  }

  setInterval(() => {
    if (!stale || Date.now() - quietSince < A.buildWatch.quietMs || busy()) return;
    location.reload();
  }, TICK_MS);
  setInterval(poll, POLL_MS);

  // ---- stylesheet self-recovery ---------------------------------------------------------------
  // If one of index.html's stylesheets fails to load (e.g. a 502 or dropped connection during a
  // restart or proxy hiccup), the browser leaves link.sheet === null forever even after the server
  // is healthy again. Watch the initial page stylesheets and retry any failed one in place
  // (preserving cascade order) with a cache-busting query param.
  const CSS_MAX_RETRIES = 4;
  const pageSheets = new Set(document.querySelectorAll('link[rel="stylesheet"]'));
  const cssRetries = new Map(); // baseHref -> { tries, timer }
  const cssBase = (href) => String(href || '').replace(/([?&])_r=\d+(&|$)/, (_, a, b) => (b === '&' ? a : '')).replace(/[?&]$/, '');

  function sameOriginSheet(link) {
    const raw = link.getAttribute('href');
    if (!raw || raw.startsWith('data:')) return false;
    try {
      const u = new URL(raw, location.href);
      return u.origin === location.origin || u.protocol === 'file:';
    } catch { return false; }
  }

  function sheetLoaded(link) {
    if (!link.sheet) return false;
    try { return link.sheet.cssRules.length > 0; } catch { return true; }
  }

  function retryDelay(tries) {
    const base = typeof window.__ANVIL_CSS_RETRY_MS === 'number' && window.__ANVIL_CSS_RETRY_MS > 0
      ? window.__ANVIL_CSS_RETRY_MS
      : (A.buildWatch.cssRetryMs || 1500);
    return base * Math.min(8, 1 << Math.max(0, tries - 1));
  }

  function retryLink(link) {
    if (!link || !link.isConnected || !sameOriginSheet(link) || sheetLoaded(link)) return;
    const base = cssBase(link.getAttribute('href'));
    let st = cssRetries.get(base);
    if (!st) { st = { tries: 0, timer: null }; cssRetries.set(base, st); }
    if (st.timer || st.tries >= CSS_MAX_RETRIES) return;
    st.tries += 1;
    const attempt = st.tries;
    st.timer = setTimeout(() => {
      st.timer = null;
      if (!link.isConnected || sheetLoaded(link)) { cssRetries.delete(base); return; }
      const sep = base.includes('?') ? '&' : '?';
      const fresh = document.createElement('link');
      fresh.rel = 'stylesheet';
      fresh.href = `${base}${sep}_r=${attempt}`;
      fresh.addEventListener('load', () => {
        if (sheetLoaded(fresh)) {
          cssRetries.delete(base);
          pageSheets.delete(link);
          pageSheets.add(fresh);
          if (link.isConnected) link.remove();
        } else {
          fresh.remove();
          retryLink(link);
        }
      }, { once: true });
      fresh.addEventListener('error', () => {
        fresh.remove();
        retryLink(link);
      }, { once: true });
      link.after(fresh);
    }, retryDelay(attempt));
  }

  function repairStylesheets() {
    for (const link of [...pageSheets]) {
      if (!link.isConnected) { pageSheets.delete(link); continue; }
      if (!sheetLoaded(link)) retryLink(link);
    }
  }

  if (document.readyState === 'complete') repairStylesheets();
  else window.addEventListener('load', repairStylesheets, { once: true });
  window.addEventListener('online', repairStylesheets);
  if (A.on) {
    A.on('snapshot', () => {
      for (const st of cssRetries.values()) { if (!st.timer) st.tries = 0; }
      if (document.readyState === 'complete') repairStylesheets();
    });
  }

  A.buildWatch.seen = seen;
  A.buildWatch.poll = poll;
  A.buildWatch.busy = busy;
  A.buildWatch.isStale = () => stale;
  A.buildWatch.repairStylesheets = repairStylesheets;
  poll();
})(window.A);
