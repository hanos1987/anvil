'use strict';
// Anvil renderer: files for the Project Manager. Sends any file (a key, a log, a PDF...) to the backend in chunks, and
// fetches a stored file back as a download that goes on after a break. Pictures keep their own path (images.js); isPicture()
// says which files take it. Loaded after images.js and before pm.js. Uploads use A.post and A.get only, so the desktop app and the browser client
// behave the same, and every chunk fits the 1 MB request limit of the web gateway. A browser downloads the raw file as one stream.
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

  const STALL_MS = 20000;        // a try that brings no byte for this long is dropped
  const TRIES = 8;               // tries in a row that bring nothing before the download counts as stopped
  const WAITS = [500, 1000, 2000, 4000, 8000];   // the wait before each new try; the last one repeats
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The downloads by file id: { id, meta, parts, got, etag, state, promise }. state is 'busy', 'waiting' (between tries) or
  // 'stopped'. A stopped one keeps what it has, so Retry goes on from there. A saved one leaves the map.
  const jobs = new Map();
  const painters = new Map();    // file id -> the paint functions of the buttons that show it

  // Tells every button of this file how its download stands. A button that a redraw left off the page is dropped.
  function paint(id) {
    const set = painters.get(id);
    if (!set) return;
    for (const p of set) if (p(jobs.get(id)) === false) set.delete(p);
    if (!set.size) painters.delete(id);
  }

  // Adds bytes to a download, and repaints when the whole percent changed.
  const percent = (job) => (job.meta && job.meta.bytes ? Math.floor((job.got / job.meta.bytes) * 100) : 0);
  function add(job, bytes) {
    const before = percent(job);
    job.parts.push(bytes);
    job.got += bytes.length;
    if (job.state !== 'busy' || percent(job) !== before) { job.state = 'busy'; paint(job.id); }
  }

  // The browser's way: one stream of the raw file, from the first byte still missing to the end. If-Range makes sure the
  // rest belongs to the same copy; when the stored file changed, what we have is dropped and the next try starts over.
  async function streamRest(job) {
    const ctl = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), STALL_MS); };
    alive();
    try {
      const headers = {};
      if (job.got) headers.Range = `bytes=${job.got}-`;
      if (job.got && job.etag) headers['If-Range'] = job.etag;
      const res = await fetch(A.media.url(job.id), { headers, credentials: 'same-origin', cache: 'no-store', signal: ctl.signal });
      const from = /^bytes (\d+)-/.exec(res.headers.get('Content-Range') || '');
      if (job.got && (res.status === 200 || res.status === 416 || (from && Number(from[1]) !== job.got))) {
        ctl.abort();
        Object.assign(job, { meta: null, parts: [], got: 0, etag: null });
        throw new Error('The file changed.');
      }
      if (!res.ok) throw Object.assign(new Error(`Request failed (${res.status})`), { status: res.status });
      // Another size than the one we read: the stored file was replaced in between, so its size is asked for again.
      const total = from ? /\/(\d+)$/.exec(res.headers.get('Content-Range')) : [0, res.headers.get('Content-Length')];
      if (total && total[1] && Number(total[1]) !== job.meta.bytes) {
        ctl.abort();
        Object.assign(job, { meta: null, parts: [], got: 0, etag: null });
        throw new Error('The file changed.');
      }
      job.etag = res.headers.get('ETag');
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        alive();
        add(job, value);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // The desktop app's way: base64 pieces over its bridge (the page there may not fetch), from the first byte still missing.
  async function piecesRest(job) {
    for (;;) {
      const r = await A.get(`/api/pm/files/${A.enc(job.id)}/data?offset=${job.got}`);
      if (!r.done && !(r.next > job.got)) throw new Error('The download stopped.');
      add(job, bytesOf(r.data));
      if (r.done) return;
    }
  }

  // Runs a download to the end. A break is tried again by itself, and any new byte starts the count of tries over. It throws
  // on an answer that will not get better (the file is gone, the token is refused), or after TRIES tries with nothing new.
  async function fetchAll(job) {
    let misses = 0;
    for (;;) {
      const before = job.got;
      let last = new Error('The download stopped.');
      try {
        if (!job.meta) job.meta = await A.get(`/api/pm/files/${A.enc(job.id)}`);
        if (job.got < job.meta.bytes) await (window.anvil.web ? streamRest : piecesRest)(job);
        if (job.got >= job.meta.bytes) return;
      } catch (err) {
        if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) throw err;
        last = err;
      }
      misses = job.got > before ? 1 : misses + 1;
      if (misses >= TRIES) throw last;
      job.state = 'waiting';
      paint(job.id);
      await sleep(WAITS[Math.min(misses, WAITS.length) - 1]);
    }
  }

  // Hands the bytes to the browser: a Blob behind an <a download> link that is clicked once.
  function save(job) {
    const url = URL.createObjectURL(new Blob(job.parts, { type: job.meta.type || 'application/octet-stream' }));
    const link = A.el('a', { href: url, download: job.meta.name || 'file' });
    document.body.append(link);
    link.click();
    link.remove();
    // Kept for a minute so the save can start; then the object URL is released.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Fetches a stored file and saves it. One that stopped goes on where it was, and one that is running is not started twice.
  // A file the server no longer has gets a toast. Resolves true when saved.
  function download(id) {
    const job = jobs.get(id) || { id, meta: null, parts: [], got: 0, etag: null, state: 'stopped', promise: null };
    if (job.state !== 'stopped') return job.promise;
    jobs.set(id, job);
    job.state = 'busy';
    job.promise = (async () => {
      try {
        await fetchAll(job);
        save(job);
        jobs.delete(id);
        return true;
      } catch (err) {
        job.state = 'stopped';
        if (err.status === 404) { jobs.delete(id); A.toast('error', 'This file is no longer stored.'); }
        else A.toast('error', "Couldn't download that file. Tap Retry to go on from where it stopped.");
        return false;
      } finally {
        paint(id);
      }
    })();
    paint(id);
    return job.promise;
  }

  // Wires a download button. label is the element with the file's size: it shows the percent while the file comes in, and where
  // it stopped. retry is shown then; a retry that is a button of its own starts the download too (in a chip it is only a mark).
  function attach(btn, file, label, retry) {
    let since = Date.now();
    const show = (job) => {
      // Off the page, and not just made (a new row is wired before it is added): a redraw left it behind.
      if (!btn.isConnected && Date.now() - since > 10000) return false;
      const state = job ? job.state : 'idle';
      const pct = job ? percent(job) + '%' : '';
      btn.classList.toggle('busy', state === 'busy' || state === 'waiting');
      label.classList.toggle('dl-on', state !== 'idle');
      retry.hidden = state !== 'stopped';
      label.textContent = state === 'busy' ? `Downloading ${pct}` : state === 'waiting' ? `Reconnecting, ${pct}` : state === 'stopped' ? `Stopped at ${pct}` : size(file.bytes);
      return true;
    };
    const watch = () => {
      since = Date.now();
      paint(file.id);            // drops the ones left behind
      if (!painters.has(file.id)) painters.set(file.id, new Set());
      painters.get(file.id).add(show);
      show(jobs.get(file.id));
    };
    const go = () => { watch(); download(file.id); };
    btn.addEventListener('click', go);
    if (retry.tagName === 'BUTTON') retry.addEventListener('click', go);
    watch();
  }

  A.files = { MAX, MAX_BYTES, CHUNK, isPicture, size, upload, download, attach };
})(window.A);
