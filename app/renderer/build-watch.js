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

  A.buildWatch.seen = seen;
  A.buildWatch.poll = poll;
  A.buildWatch.busy = busy;
  A.buildWatch.isStale = () => stale;
  poll();
})(window.A);
