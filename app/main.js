'use strict';
// Anvil desktop: Electron main process. Opens the window, talks to the backend for the renderer
// (HTTP goes through here so the page needs no CORS), handles the global voice shortcut and pop-out, and lets
// the website tabs (frames) be shown. Only the app's own page may call the bridge.
const { app, BrowserWindow, ipcMain, globalShortcut, session, screen, shell, Menu, clipboard } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { fileURLToPath, pathToFileURL } = require('url');
const { contextMenuItems } = require('./context-menu');
const { isWebUrl } = require('./renderer/link-rules.js');
const { PATHS } = require('../server/paths');
const { launchServer } = require('./server-launch');

const BACKEND_URL = (process.env.ANVIL_URL || 'http://127.0.0.1:11460').replace(/\/+$/, '');
const TMUX_SOCKET = process.env.ANVIL_TMUX_SOCKET || PATHS.socket;
const TOKEN_FILE = PATHS.clientTokenFile;

// Window class on X11 (WM_CLASS) and app id on Wayland. They must match the desktop entry (anvil.desktop, StartupWMClass=Anvil)
// so the dock and taskbar group the window with the Anvil launcher. Electron takes both from the desktop name.
// setName would also move the profile folder, so keep the one the app already uses.
const profileDir = app.getPath('userData');
app.setName('Anvil');
app.setPath('userData', profileDir);
app.setDesktopName('Anvil.desktop');
app.commandLine.appendSwitch('class', 'Anvil'); // Chromium's own hidden window takes this one

// Tests and dev runs can move the profile folder so they never fight over the single-instance lock.
if (process.platform === 'win32') {
  // Keep the desktop profile with the rest of the installation, away from other Electron apps.
  const profile = process.env.ANVIL_USER_DATA || path.join(PATHS.root, 'desktop');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
} else if (process.env.ANVIL_USER_DATA) app.setPath('userData', process.env.ANVIL_USER_DATA);
if (process.env.ANVIL_DISABLE_GPU === '1') app.disableHardwareAcceleration();

// Token: env first, then the file the installer made for the desktop user. Empty means "not readable".
function readToken() {
  if (process.env.ANVIL_TOKEN) return process.env.ANVIL_TOKEN.trim();
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}
let TOKEN = readToken();

// Windows has no service that keeps the server running, so the app starts it when nothing answers, and waits a little for it.
// An ANVIL_URL names a server somebody else looks after.
async function startServer() {
  if (process.platform !== 'win32' || process.env.ANVIL_URL) return;
  const answers = () => fetch(`${BACKEND_URL}/api/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
  if (await answers()) return;
  launchServer();
  for (let i = 0; i < 40 && !(await answers()); i += 1) await new Promise((resolve) => setTimeout(resolve, 250));
  TOKEN = readToken(); // the server writes it on its first start
}

let win = null;
let shortcut = null;

// ---- our own pages -------------------------------------------------------------------------
// The app's two pages. A window may only go to these, and only their top frame gets the bridge's answers and any permission.
// They are loaded by pathToFileURL, not loadFile, so a % in the install folder's name reads back as the same path.
const pagePath = (name) => path.join(__dirname, 'renderer', name);
const APP_PAGES = [pagePath('index.html'), pagePath('iterations.html')];
function isAppPage(url) {
  try { return APP_PAGES.includes(fileURLToPath(url)); } catch { return false; }
}

// ---- window bounds -------------------------------------------------------------------------
const boundsFile = () => path.join(app.getPath('userData'), 'window.json');

function loadBounds() {
  const def = { width: 1500, height: 950 };
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'));
    if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return def;
    if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
      // Only reuse the position if the window would still be on a screen.
      const d = screen.getDisplayMatching({ x: b.x, y: b.y, width: b.width, height: b.height });
      const w = d.workArea;
      const visible = b.x + b.width > w.x + 80 && b.x < w.x + w.width - 80 && b.y >= w.y - 10 && b.y < w.y + w.height - 80;
      if (visible) return { x: b.x, y: b.y, width: b.width, height: b.height, maximized: !!b.maximized };
    }
    return { width: b.width, height: b.height, maximized: !!b.maximized };
  } catch { return def; }
}

let saveTimer = null;
function saveBounds() {
  if (!win || win.isDestroyed()) return;
  const maximized = win.isMaximized();
  const b = maximized ? (win._lastNormal || win.getNormalBounds()) : win.getBounds();
  if (!maximized) win._lastNormal = b;
  try {
    fs.mkdirSync(path.dirname(boundsFile()), { recursive: true });
    fs.writeFileSync(boundsFile(), JSON.stringify({ ...b, maximized }));
  } catch { /* a missing profile folder must never break the app */ }
}
function saveBoundsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveBounds, 400);
}

// The web preferences of the app's pages: the main window and the Iteration Viewer's pop-out get the same ones.
function appWebPreferences() {
  return {
    contextIsolation: true,
    nodeIntegration: false,
    preload: path.join(__dirname, 'preload.js'),
    // The mic and speaker start from button presses and sockets, not clicks on the page.
    autoplayPolicy: 'no-user-gesture-required',
    spellcheck: false,
  };
}

function createWindow() {
  const b = loadBounds();
  win = new BrowserWindow({
    ...b,
    minWidth: 1000,
    minHeight: 650,
    title: 'Anvil',
    backgroundColor: '#0f1218',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: appWebPreferences(),
  });
  win.setMenuBarVisibility(false);
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('resize', saveBoundsSoon);
  win.on('move', saveBoundsSoon);
  win.on('close', saveBounds);
  win.on('closed', () => { win = null; });
  // Links never navigate the app window; real web links open in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!isAppPage(url)) e.preventDefault(); });
  attachContextMenu(win.webContents);
  win.loadURL(pathToFileURL(pagePath('index.html')).href);
}

// Right-click menu for the window and the website tabs. The tabs are frames inside this same webContents, so one
// listener covers both. The renderer calls preventDefault on contextmenu during a hold-to-talk and when the doc
// editor draws its own menu; Chromium then does not emit this event, so no extra check is needed here.
function attachContextMenu(webContents) {
  webContents.on('context-menu', (e, params) => {
    if (!params) return;
    const items = contextMenuItems(params);
    if (!items.length) return;
    const template = [];
    for (const item of items) {
      if (item.separator) {
        // Only add a separator between two real items; the checks below can drop items.
        if (template.length && template[template.length - 1].type !== 'separator') template.push({ type: 'separator' });
        continue;
      }
      if (item.role) {
        template.push({ role: item.role, enabled: item.enabled });
      } else if (item.action === 'copyImage') {
        template.push({ label: item.label, click: () => webContents.copyImageAt(params.x, params.y) });
      } else if (item.action === 'saveImage') {
        // Only web addresses are saved; local files and odd schemes are left out.
        if (!/^https?:\/\//.test(params.srcURL || '')) continue;
        template.push({ label: item.label, click: () => webContents.downloadURL(params.srcURL) });
      } else if (item.action === 'copyLink') {
        if (!/^https?:\/\//.test(params.linkURL || '')) continue;
        template.push({ label: item.label, click: () => clipboard.writeText(params.linkURL) });
      }
    }
    while (template.length && template[template.length - 1].type === 'separator') template.pop();
    if (!template.length) return;
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}

// ---- permissions: the microphone, notifications and pointer lock, only for our own pages -----
function setupPermissions() {
  // Only the top frame of the app's own pages. A frame inside one (a website tab, the Studio preview) gets nothing, and
  // neither does any other local file that ends up in the window.
  const allow = (perm, details) => (perm === 'media' || perm === 'notifications' || perm === 'pointerLock') &&
    !!details && details.isMainFrame === true && isAppPage(details.requestingUrl);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => cb(allow(perm, details)));
  session.defaultSession.setPermissionCheckHandler((wc, perm, origin, details) => allow(perm, details));
}

// ---- website frames: many sites send headers that refuse to be shown inside another page. For sub-frames only (the
// website tabs), X-Frame-Options goes and the frame-ancestors rule leaves the Content-Security-Policy. Every other
// response passes through unchanged.
function frameHeaders(responseHeaders) {
  const out = {};
  for (const [name, values] of Object.entries(responseHeaders || {})) {
    const key = name.toLowerCase();
    if (key === 'x-frame-options') continue;
    if (key === 'content-security-policy') {
      // A header value can hold several policies, split by commas; each policy's directives split by semicolons.
      const kept = values
        .map((v) => v.split(',').map((policy) => policy.split(';').filter((d) => !/^\s*frame-ancestors(\s|$)/i.test(d)).join(';'))
          .filter((p) => p.trim()).join(','))
        .filter(Boolean);
      if (kept.length) out[name] = kept;
      continue;
    }
    out[name] = values;
  }
  return out;
}
// The code renderer's worker (imagecode-worker.js) gets the same policy as on the web (server/web.js WORKER_CSP): eval there, no
// network. Unproven on this desktop build: webRequest may not see file: loads, in which case the worker has only its JS guards.
const WORKER_CSP = "default-src 'none'; script-src 'self' 'unsafe-eval'; worker-src 'none'; frame-ancestors 'none'";
function workerHeaders(responseHeaders) {
  const out = {};
  for (const [name, values] of Object.entries(responseHeaders || {})) {
    if (name.toLowerCase() !== 'content-security-policy') out[name] = values;
  }
  out['Content-Security-Policy'] = [WORKER_CSP];
  return out;
}
function setupFrames() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (/\/imagecode-worker\.js(\?|$)/.test(details.url)) { callback({ responseHeaders: workerHeaders(details.responseHeaders) }); return; }
    if (details.resourceType !== 'subFrame') { callback({}); return; }
    callback({ responseHeaders: frameHeaders(details.responseHeaders) });
  });
}

// ---- IPC -------------------------------------------------------------------------------------
// Only the app's own pages may use these. A website in a tab is a child frame, and some other local file in the window is
// not ours: neither may reach the backend or the token through the bridge.
const fromAppPage = (e) => {
  const frame = e && e.senderFrame;
  return !!frame && !frame.parent && isAppPage(frame.url);
};

// HTTP to the backend. Returns { status, body } (body parsed JSON when possible) or { error }.
ipcMain.handle('anvil:http', async (e, req) => {
  if (!fromAppPage(e)) return { error: 'not allowed from a web page' };
  try {
    const { method = 'GET', path: p, body } = req || {};
    if (typeof p !== 'string' || !p.startsWith('/')) return { error: 'bad path' };
    const headers = { Authorization: `Bearer ${TOKEN}` };
    // A model copied from this computer can be 200 MB, sent as base64 in one answer, which needs more than the usual 20 s.
    const slow = /^\/api\/studio\/3d\/asset\//.test(p);
    const init = { method, headers, signal: AbortSignal.timeout(slow ? 120000 : 20000) };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BACKEND_URL + p, init);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

// Raw bytes to the backend (a video upload): the body is the bytes as they came, with the Content-Type the page gave.
ipcMain.handle('anvil:http-raw', async (e, req) => {
  if (!fromAppPage(e)) return { error: 'not allowed from a web page' };
  try {
    const { method = 'POST', path: p, data, type } = req || {};
    if (typeof p !== 'string' || !p.startsWith('/')) return { error: 'bad path' };
    if (!(data instanceof ArrayBuffer) || typeof type !== 'string' || !type) return { error: 'bad body' };
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': type };
    const res = await fetch(BACKEND_URL + p, { method, headers, body: Buffer.from(data), signal: AbortSignal.timeout(60000) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  }
});

// The id this app sends with its copy tokens (secret_copy): random, made once at start, never saved.
const COPY_CLIENT = crypto.randomBytes(12).toString('hex');

// One POST to the backend for a key copy. Resolves { ok, status, body } or { status, error } where error is the backend's own
// message. The body is never returned on an error, and a reveal's body holds the value, so it is never logged.
async function copyPost(p, body) {
  const res = await fetch(BACKEND_URL + p, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (res.ok) return { ok: true, status: res.status, body: json || {} };
  const message = json && typeof json.error === 'string' ? json.error : `Request failed (${res.status})`;
  return { status: res.status, error: message };
}

// Copies a key handed over by the PM (secret_copy). The value goes from the backend to the clipboard in this process, with
// a one-time token from the same request pair, and never reaches the page. Resolves { ok: true, fingerprint } or { status, error }.
ipcMain.handle('anvil:secret-copy', async (e, id) => {
  if (!fromAppPage(e)) return { error: 'not allowed from a web page' };
  if (typeof id !== 'string' || !/^[0-9a-f]{24}$/.test(id)) return { error: 'bad copy id' };
  try {
    const t = await copyPost(`/api/secret-copy/${id}/token`, { client: COPY_CLIENT });
    if (!t.ok || typeof t.body.token !== 'string') return { status: t.status, error: t.error || 'bad answer from the backend' };
    const r = await copyPost('/api/secret-copy/reveal', { token: t.body.token, client: COPY_CLIENT });
    if (!r.ok || typeof r.body.value !== 'string') return { status: r.status, error: r.error || 'bad answer from the backend' };
    await clipboard.writeText(r.body.value);
    const fingerprint = r.body.fingerprint;
    r.body.value = null; // the value is dropped here; nothing keeps it
    return { ok: true, fingerprint };
  } catch (err) {
    return { error: err && err.message ? err.message : 'The copy failed' };
  }
});

// Pop an agent's tmux session out into a real terminal window.
ipcMain.handle('anvil:popout', (e, id, name) => {
  if (!fromAppPage(e) || process.platform === 'win32') return false; // there is no tmux to attach to on Windows
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id)) return false;
  const title = `Anvil: ${String(name || id).replace(/[^\w .-]/g, '')}`;
  try {
    const child = spawn('gnome-terminal', ['--title', title, '--', 'tmux', '-S', TMUX_SOCKET, 'attach', '-t', `anvil-${id}`], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
});

// The Iteration Viewer's pop-out (app/renderer/iterations.html?view=<id>): one window per viewer, focused again when asked for
// twice. The same web preferences and link rules as the main window. Only the app's own page may ask, and the id is checked.
const iterationWindows = new Map();
ipcMain.handle('anvil:iteration-popout', (e, id) => {
  if (!fromAppPage(e)) return false;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(id)) return false;
  const open = iterationWindows.get(id);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.focus();
    return true;
  }
  const w = new BrowserWindow({
    width: 1400,
    height: 820,
    minWidth: 720,
    minHeight: 420,
    title: 'Anvil: Iterations',
    backgroundColor: '#0f1218',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: appWebPreferences(),
  });
  w.setMenuBarVisibility(false);
  w.once('ready-to-show', () => w.show());
  w.on('closed', () => iterationWindows.delete(id));
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (ev, url) => { if (!isAppPage(url)) ev.preventDefault(); });
  attachContextMenu(w.webContents);
  iterationWindows.set(id, w);
  w.loadURL(`${pathToFileURL(pagePath('iterations.html')).href}?view=${id}`); // the id is checked above
  return true;
});

// Opens a linked folder in the file manager (Open in Files). Only the app's own page may ask, and only for an absolute path
// that has no NUL byte. Resolves '' when it opened, or the error text.
ipcMain.handle('anvil:open-path', async (e, p) => {
  if (!fromAppPage(e)) return 'Not allowed from a web page.';
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) return 'That is not a full folder path.';
  try { return await shell.openPath(p); } catch (err) { return err && err.message ? err.message : 'Could not open it.'; }
});

// Opens a web address in the default browser (a link click the person chose to send outside Anvil). Only the app's own page may ask,
// and only http and https addresses are sent. Resolves true when it was sent, false when refused or when the browser could not open.
ipcMain.handle('anvil:open-external', async (e, url) => {
  if (!fromAppPage(e)) return false;
  if (!isWebUrl(url)) return false;
  try { await shell.openExternal(url); return true; } catch { return false; }
});

// Global "talk" shortcut. The renderer sends the accelerator from settings; returns true if registered.
ipcMain.handle('anvil:set-shortcut', (e, acc) => {
  if (!fromAppPage(e)) return false;
  if (shortcut) { try { globalShortcut.unregister(shortcut); } catch { /* already gone */ } shortcut = null; }
  if (!acc || typeof acc !== 'string') return true;
  try {
    const ok = globalShortcut.register(acc, () => {
      if (win && !win.isDestroyed()) win.webContents.send('anvil:voice-toggle');
    });
    if (ok) shortcut = acc;
    return ok;
  } catch { return false; }
});

ipcMain.on('anvil:info', (e) => {
  // The token only goes to the app's own page.
  e.returnValue = fromAppPage(e) ? { url: BACKEND_URL, token: TOKEN, tokenFile: TOKEN_FILE } : { url: '', token: '', tokenFile: '' };
});

// ---- app lifecycle ---------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(async () => {
    await startServer();
    setupPermissions();
    setupFrames();
    createWindow();
    app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
