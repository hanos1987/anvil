'use strict';
// Anvil renderer: the browser stand-in for the Electron preload. In the desktop app preload.js puts
// window.anvil in place; in a normal browser (desktop or phone) this file does the same job over plain
// HTTP and WebSockets to the gateway that served this page, so the rest of the renderer never knows the
// difference. Loaded before util.js. Does nothing when window.anvil already exists (Electron).
(function () {
  if (window.anvil) return;

  // The page's own address without the query, the hash and /app/renderer/..., so API paths can be
  // joined onto it. Behind a path prefix (example.com/anvil/) that prefix stays in front of every request.
  const here = new URL(location.href);
  here.search = '';
  here.hash = '';
  const url = here.origin + here.pathname.replace(/\/app\/renderer(\/.*)?$/, '').replace(/\/+$/, '');

  // The access token comes from the page itself: the gateway puts it in a meta tag when it serves the page.
  // A missing or broken tag leaves the token empty, and the down screen says what to do about it.
  let token = '';
  try {
    const meta = document.querySelector('meta[name="anvil-web"]');
    const data = meta ? JSON.parse(meta.getAttribute('content') || '{}') : {};
    token = typeof data.token === 'string' ? data.token : '';
  } catch { /* leave the token empty */ }

  // Same contract as the desktop main process (anvil:http): resolves { status, body } with the body parsed
  // as JSON when it can be, or { error } when the request never got an answer. The token goes in
  // X-Anvil-Token and not Authorization, because the browser's own sign-in (the gateway's Basic auth)
  // travels in Authorization and must not be replaced. A raw body (raw = { data, type }: the bytes and their
  // Content-Type) goes as it is, with no JSON around it.
  async function http(method, path, body, raw) {
    if (typeof path !== 'string' || !path.startsWith('/')) return { error: 'bad path' };
    const headers = { 'X-Anvil-Token': token };
    const init = { method, headers, credentials: 'same-origin', cache: 'no-store' };
    if (raw) { headers['Content-Type'] = raw.type; init.body = raw.data; }
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    // Like the desktop app, a request that gets no answer within 20 seconds fails.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    init.signal = ctl.signal;
    try {
      const res = await fetch(url + path, init);
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = text; }
      return { status: res.status, body: json };
    } catch (err) {
      return { error: err && err.message ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  // raw(method, path, data, type): the same answer as http, for a body of raw bytes (see api.js postRaw).
  const raw = (method, path, data, type) => http(method, path, undefined, { data, type });
  // No popout, setToggleShortcut or onVoiceToggle here: a browser has no separate windows and no global
  // keys. The code that uses them checks first, and the CSS hides the controls (class desktop-only).
  window.anvil = { web: true, url, token, tokenFile: '', http, raw };
  document.documentElement.classList.add('web');
})();
