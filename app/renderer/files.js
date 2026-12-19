'use strict';
// Anvil renderer: files for the Project Manager. Sends any file (a key, a log, a PDF...) to the backend in chunks, and
// fetches a stored file back as a download. Pictures keep their own path (images.js); isPicture() says which files take
// it. Loaded after images.js and before pm.js. Only A.post and A.get are used for HTTP, so the desktop app and the
// browser client behave the same, and every chunk fits the 1 MB request limit of the web gateway.
(function (A) {
  const MAX = 4;                 // files per message (pictures have their own limit in images.js)
  const MAX_BYTES = 26214400;    // the cap on one file: 25 MB
  const CHUNK = 524288;          // raw bytes per request: about 700 KB once base64 encoded
  // The picture types that take the picture path. Everything else, including HEIC and SVG, is a file.
  const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];

  // True for a file that goes the picture way.
  const isPicture = (file) => PICTURE_TYPES.includes(file.type || '');

  // Human size for the tray and the transcript: "512 B", "2.3 KB", "7.2 MB" (1024-based, one decimal).
  function size(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    const kb = Math.round(bytes / 102.4) / 10;
    if (kb < 1024) return kb.toFixed(1) + ' KB';
    return (Math.round(bytes / 104857.6) / 10).toFixed(1) + ' MB';
  }

  // Base64 text of a Blob (a slice of a file). FileReader gives a data: URL; the prefix up to the comma is dropped.
  function base64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  // ---- uploading --------------------------------------------------------------------------------

  // Sends a file: its metadata first, then the chunks in order. onProgress gets a fraction from 0 to 1. Resolves
  // { id, name, type, bytes } once the server holds the whole file. A failed request throws its message.
  async function upload(file, onProgress) {
    const meta = { name: file.name, size: file.size };
    if (file.type) meta.type = file.type;
    let r = await A.post('/api/pm/files', meta);
    const id = r.id;
    while (!r.done) {
      const start = r.received;   // what the server has so far; the next chunk begins here
      const data = await base64(file.slice(start, start + CHUNK));
      r = await A.post(`/api/pm/files/${A.enc(id)}/chunk`, { offset: start, data });
      if (!r.done && !(r.received > start)) throw new Error("The upload stopped.");
      if (onProgress) onProgress(r.received / file.size);
    }
    if (onProgress) onProgress(1);
    // The last chunk answer carries name, type and bytes. A file done at once (size 0) does not, so ask for them.
    const done = r.name !== undefined ? r : await A.get(`/api/pm/files/${A.enc(id)}`);
    return { id, name: done.name, type: done.type, bytes: done.bytes };
  }

  // ---- downloading ------------------------------------------------------------------------------

  // Base64 text to bytes.
  function bytesOf(text) {
    const bin = atob(text || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Fetches a stored file and saves it: its metadata, then the data chunks until done, then a Blob behind an
  // <a download> link that is clicked once. A file the server no longer has gets a toast. Resolves true when saved.
  async function download(id) {
    try {
      const meta = await A.get(`/api/pm/files/${A.enc(id)}`);
      const parts = [];
      let offset = 0;
      for (;;) {
        const r = await A.get(`/api/pm/files/${A.enc(id)}/data?offset=${offset}`);
        parts.push(bytesOf(r.data));
        if (r.done) break;
        if (!(r.next > offset)) throw new Error("The download stopped.");
        offset = r.next;
      }
      const url = URL.createObjectURL(new Blob(parts, { type: meta.type || 'application/octet-stream' }));
      const link = A.el('a', { href: url, download: meta.name || 'file' });
      document.body.append(link);
      link.click();
      link.remove();
      // Kept for a minute so the save can start; then the object URL is released.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return true;
    } catch (err) {
      if (err.status === 404) A.toast('error', 'This file is no longer stored.');
      else A.toast('error', "Couldn't download that file. " + err.message);
      return false;
    }
  }

  A.files = { MAX, MAX_BYTES, CHUNK, isPicture, size, upload, download };
})(window.A);
