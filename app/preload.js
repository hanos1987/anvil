'use strict';
// Anvil preload: the only bridge between the page and Electron. contextIsolation stays on.
// Beyond the spec's url/token/popout/setToggleShortcut/onVoiceToggle it exposes http(), because the
// page is a file:// page and the backend sends no CORS headers; main does the request for it.
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('anvil:info');

contextBridge.exposeInMainWorld('anvil', {
  url: info.url,
  token: info.token,
  tokenFile: info.tokenFile,
  http: (method, path, body) => ipcRenderer.invoke('anvil:http', { method, path, body }),
  // Raw bytes (an ArrayBuffer) with their Content-Type, for a video upload. Main sends them as they are.
  raw: (method, path, data, type) => ipcRenderer.invoke('anvil:http-raw', { method, path, data, type }),
  // Copies a key the PM handed over (secret_copy) to the clipboard in main; the value never comes back here.
  // Resolves { ok: true, fingerprint } or { status, error }.
  secretCopy: (id) => ipcRenderer.invoke('anvil:secret-copy', id),
  popout: (id, name) => ipcRenderer.invoke('anvil:popout', id, name),
  // Opens (or focuses) the Iteration Viewer's own window for one viewer id. Resolves true when it was sent.
  iterationPopout: (id) => ipcRenderer.invoke('anvil:iteration-popout', id),
  // Opens a folder in the system's file manager. Resolves '' on success, or the error text.
  openPath: (p) => ipcRenderer.invoke('anvil:open-path', p),
  // Opens a web address in the default browser. Resolves true when it was sent; main refuses anything but http and https.
  openExternal: (url) => ipcRenderer.invoke('anvil:open-external', url),
  // Media source id of the Anvil desktop window itself, for the built-in screen recorder.
  screenSourceId: () => ipcRenderer.invoke('anvil:screen-source-id'),
  setToggleShortcut: (acc) => ipcRenderer.invoke('anvil:set-shortcut', acc),
  onVoiceToggle: (cb) => {
    ipcRenderer.on('anvil:voice-toggle', () => cb());
  },
});
