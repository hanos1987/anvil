'use strict';
// Anvil renderer: talking to the backend. HTTP goes through the preload bridge (main process does the
// request, so no CORS); sockets are plain WebSockets with the token in the query and automatic
// reconnect (A.Sock).
(function (A) {
  const bridge = window.anvil;
  A.url = bridge.url;
  A.token = bridge.token;

  class NetError extends Error {}
  A.NetError = NetError;

  // The answer of one request (from the bridge) as the parsed body, or a thrown Error(message). Network trouble throws NetError.
  const answer = (r) => {
    if (r.error) throw new NetError(r.error);
    if (r.status === 401) { const e = new Error('The backend rejected the token (401)'); e.status = 401; throw e; }
    if (r.status >= 400) {
      const msg = r.body && r.body.error ? r.body.error : `Request failed (${r.status})`;
      const e = new Error(msg); e.status = r.status; throw e;
    }
    return r.body;
  };
  // Resolves with the parsed body, or throws Error(message). Network trouble throws NetError.
  A.http = async (method, path, body) => answer(await bridge.http(method, path, body));
  // Sends raw bytes (a video file) with their own Content-Type, not as base64 in JSON. data is an ArrayBuffer, so it crosses
  // the desktop bridge too. Resolves the parsed body like A.http.
  A.postRaw = async (path, blob, type) => answer(await bridge.raw('POST', path, await blob.arrayBuffer(), type));
  A.get = (p) => A.http('GET', p);
  A.post = (p, b) => A.http('POST', p, b === undefined ? {} : b);
  A.put = (p, b) => A.http('PUT', p, b);
  A.del = (p) => A.http('DELETE', p);
  A.enc = encodeURIComponent;
  // The owner's name and label, from GET /api/health (server/local.js). The page starts with the defaults and takes the real
  // ones once, at startup. The name reads inside a sentence ("the owner"), the label is the tag on a chip ("Owner").
  A.owner = { name: 'the owner', label: 'Owner' };
  // The name with a capital letter, for the start of a sentence.
  A.ownerCap = () => A.owner.name.charAt(0).toUpperCase() + A.owner.name.slice(1);
  A.ownerReady = A.get('/api/health').then((h) => {
    if (h && h.owner) A.owner = { name: h.owner.name || A.owner.name, label: h.owner.label || A.owner.label };
  }).catch(() => { /* the defaults stay */ });

  A.wsUrl = (path, query) => {
    const q = new URLSearchParams({ ...(query || {}), token: A.token });
    return A.url.replace(/^http/, 'ws') + path + '?' + q.toString();
  };

  // Reconnecting socket. opts: { path, query(), binary, connectTimeoutMs, onOpen, onMessage, onClose(code, wasOpen), noRetry(code) }
  // Backoff: 0.25 s, 0.5 s, 1 s, 2 s, then every 3 s, each with up to 20% extra so clients don't all retry at once.
  // A socket still connecting after connectTimeoutMs (default 8 s) is dropped and tried again.
  A.Sock = class Sock {
    constructor(opts) {
      this.opts = opts;
      this.ws = null;
      this.tries = 0;
      this.dead = false;
      this.timer = null;
      this.connectTimer = null;
      this.open = false;
      this.connect();
    }
    connect() {
      if (this.dead) return;
      // Only one retry or connect can be pending, so only one live socket exists at a time.
      clearTimeout(this.timer);
      clearTimeout(this.connectTimer);
      let ws;
      try { ws = new WebSocket(A.wsUrl(this.opts.path, this.opts.query && this.opts.query())); } catch { return this.retry(); }
      if (this.opts.binary) ws.binaryType = 'arraybuffer';
      this.ws = ws;
      // A socket stuck in CONNECTING (a dead link behind a proxy) is dropped instead of hanging for minutes.
      this.connectTimer = setTimeout(() => {
        if (this.ws === ws && ws.readyState === 0) this.restart('connect timeout');
      }, this.opts.connectTimeoutMs || 8000);
      ws.onopen = () => {
        if (this.ws !== ws) return;
        clearTimeout(this.connectTimer);
        this.open = true; this.tries = 0;
        if (this.opts.onOpen) this.opts.onOpen(this);
      };
      ws.onmessage = (e) => { if (this.opts.onMessage) this.opts.onMessage(e.data, this); };
      ws.onclose = (e) => {
        // A socket we already let go of is ignored; restart() reported it.
        if (this.ws !== ws) return;
        clearTimeout(this.connectTimer);
        const wasOpen = this.open;
        this.open = false;
        if (this.opts.onClose) this.opts.onClose(e.code, wasOpen, this);
        if (this.dead || (this.opts.noRetry && this.opts.noRetry(e.code))) return;
        this.retry();
      };
      ws.onerror = () => { /* onclose follows */ };
    }
    retry() {
      const steps = [250, 500, 1000, 2000, 3000];
      const wait = steps[Math.min(this.tries++, steps.length - 1)];
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), Math.round(wait * (1 + Math.random() * 0.2)));
    }
    // Drops the current socket now, even if it is stuck, and reconnects at once. reason is for the console.
    restart(reason) {
      if (this.dead) return;
      console.info('Anvil link: restarting (' + reason + ')');
      const wasOpen = this.open;
      this.abandon();
      this.open = false;
      this.tries = 0;
      clearTimeout(this.timer);
      if (this.opts.onClose) this.opts.onClose(4000, wasOpen, this);
      if (this.dead || (this.opts.noRetry && this.opts.noRetry(4000))) return;
      this.connect();
    }
    // Lets go of the current socket. Its handlers go first so a late event cannot reach us, then it is closed.
    abandon() {
      const ws = this.ws;
      this.ws = null;
      clearTimeout(this.connectTimer);
      if (!ws) return;
      ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    // Reconnect right now (the "Retry" button, and when the page comes back). An open socket is left alone; one that is
    // still connecting, or waiting for its next try, is dropped and started again.
    kick() {
      if (this.open || this.dead) return;
      this.restart('kick');
    }
    send(data) { if (this.ws && this.ws.readyState === 1) { this.ws.send(data); return true; } return false; }
    sendJson(obj) { return this.send(JSON.stringify(obj)); }
    close() {
      this.dead = true;
      clearTimeout(this.timer);
      clearTimeout(this.connectTimer);
      if (this.ws) { try { this.ws.close(); } catch { /* already closed */ } }
    }
  };
})(window.A);
