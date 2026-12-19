'use strict';
// Anvil renderer: pictures for the Project Manager. Turns a picture file into what the server takes (a full
// picture and a small thumbnail, both base64), uploads it, and fetches thumbnails and full pictures back for the
// transcript and the full-screen viewer (viewer.js). A picture that was shrunk also gets an original: the whole picture
// at up to 8000 px, sent after it so the viewer can show the detail. An animated GIF or WebP keeps moving: its own bytes
// are the original (chat) or the picture (doc), never re-encoded. Doc videos (MP4 or WebM) are sent as the file itself.
// Also keeps a page-wide drop guard so a file dropped anywhere in the window never navigates it. Loaded before pm.js.
// Everything goes through A.post, A.postRaw and A.get, so the desktop app and the browser client behave the same.
// Also makes the blank sketch that the doc's Add drawing button puts in: a white (or, in the dark theme, sheet-coloured) PNG.
(function (A) {
  const MAX = 4;               // pictures per message
  const MAX_EDGE = 1568;       // longest side in pixels: Claude's useful maximum
  const MAX_BYTES = 700000;    // the cap on one picture. base64 adds a third and the nginx body limit is 1 MB, so the thumbnail fits too
  const THUMB_EDGE = 320;      // longest side of the thumbnail
  const QUALITIES = [0.85, 0.75, 0.65, 0.5]; // JPEG qualities tried in turn
  const MAX_ORIGINAL_EDGE = 8000;              // longest side of the original in pixels
  const MAX_ORIGINAL_BYTES = 25 * 1024 * 1024; // the cap on one original (the server refuses more)
  const ORIGINAL_QUALITIES = [0.92, 0.85, 0.75]; // JPEG qualities tried in turn for an original
  const MOVING_TYPES = ['image/gif', 'image/webp']; // the types that can be animated
  const ANIMATED_DOC_BYTES = 20 * 1024 * 1024;  // the most an animated GIF or WebP takes in a doc (the server's cap)
  const VIDEO_TYPES = ['video/mp4', 'video/webm'];
  const VIDEO_MAX_BYTES = 50 * 1024 * 1024;     // the most one video takes in a doc (the server's cap)
  const PNG_DOC_BYTES = 5 * 1024 * 1024;        // the most one PNG picture takes in a doc (the server's cap)

  // The thumbnail of each picture id as a data: URL, or null when the server no longer has the picture.
  // Only successes and 404s are kept; other errors are forgotten so the next draw tries again.
  const thumbs = new Map();
  // The original of each picture id as a data: URL. Only successes are kept: a 404 (no original yet, or none at all)
  // and any failure are forgotten, so the next open asks the server again.
  const originals = new Map();
  // The ids of chat pictures known to move: sent from this page as an animated GIF or WebP, or an original that moved when
  // it was fetched. The server's entry does not say which pictures move, so a picture not in this set shows as a still.
  const animatedIds = new Set();

  // ---- animated pictures and videos (pure: bytes and sizes in, answers out) -------------------

  // True when the bytes start with the text s at byte offset at.
  const hasTag = (b, at, s) => b.length >= at + s.length && Array.from(s).every((c, i) => b[at + i] === c.charCodeAt(0));

  // The type of a picture from its first bytes: 'image/gif', 'image/webp', or null for anything else.
  function sniff(b) {
    if (hasTag(b, 0, 'GIF8')) return 'image/gif';
    if (hasTag(b, 0, 'RIFF') && hasTag(b, 8, 'WEBP')) return 'image/webp';
    return null;
  }

  // The frames of a GIF, counted up to 2: one frame is a still, two or more move. The blocks after the header are walked
  // one by one (an extension, then an image with its data, then the trailer). A damaged file stops the count where it breaks.
  function gifFrames(b) {
    // The colour table after a header or an image, when its flags say there is one: 3 bytes an entry, 2 to the power of size+1.
    const colours = (flags, p) => (flags & 0x80 ? p + 3 * (2 << (flags & 7)) : p);
    // The data sub-blocks from p: each is a length byte and that many bytes, and a zero length ends them.
    const skipSub = (p) => {
      let q = p;
      while (q < b.length && b[q] !== 0) q += b[q] + 1;
      return q + 1;
    };
    if (b.length < 13) return 0;
    let p = colours(b[10], 13);   // the header and logical screen descriptor are 13 bytes
    let frames = 0;
    while (p < b.length && frames < 2) {
      const tag = b[p];
      if (tag === 0x3b) break;                                // the trailer
      if (tag === 0x21) { p = skipSub(p + 2); continue; }     // an extension: its label, then its sub-blocks
      if (tag !== 0x2c) break;                                // not a block: damaged
      frames += 1;
      if (p + 10 > b.length) break;
      p = skipSub(colours(b[p + 9], p + 10) + 1);             // the image: its own colours, the code size byte, then its data
    }
    return frames;
  }

  // Whether a WebP has an ANIM chunk, which an animated WebP has before its frames (ANMF chunks).
  function webpMoves(b) {
    let p = 12;
    while (p + 8 <= b.length) {
      if (hasTag(b, p, 'ANIM')) return true;
      const size = b[p + 4] + b[p + 5] * 0x100 + b[p + 6] * 0x10000 + b[p + 7] * 0x1000000;
      p += 8 + size + (size % 2);   // chunks are padded to an even length
    }
    return false;
  }

  // True when the bytes are an animated GIF or WebP. Any other bytes, or a still picture of either type, are false.
  function isAnimated(bytes) {
    const type = sniff(bytes);
    if (type === 'image/gif') return gifFrames(bytes) > 1;
    if (type === 'image/webp') return webpMoves(bytes);
    return false;
  }

  // True when the bytes are an animated picture of the given type. A file whose name or type says GIF but whose bytes say
  // otherwise is not, so it takes the still path.
  function movesAs(type, bytes) {
    return Boolean(bytes) && MOVING_TYPES.includes(type) && sniff(bytes) === type && isAnimated(bytes);
  }

  // What a doc does with a picture file, from its type, its size and its bytes (null for a file that is not GIF or WebP):
  // keep is true when an animated picture goes up as its own bytes; tooBig is true when it is animated but over the doc cap,
  // which is refused. Anything else is { keep: false, tooBig: false } and is shrunk like a still picture.
  function docPlan(type, size, bytes) {
    if (!movesAs(type, bytes)) return { keep: false, tooBig: false };
    if (size > ANIMATED_DOC_BYTES) return { keep: false, tooBig: true };
    return { keep: true, tooBig: false };
  }

  // The words to show when a file cannot go into a doc as a video, or '' when it can: only MP4 and WebM, up to 50 MB.
  function videoProblem(file) {
    if (!VIDEO_TYPES.includes(file.type || '')) return 'Only MP4 and WebM videos can go in a doc.';
    if (file.size > VIDEO_MAX_BYTES) return 'That video is over 50 MB, the most a doc takes.';
    return '';
  }

  // The bytes of a file that could be animated, or null for any other type (only those are read).
  async function readMoving(file) {
    return MOVING_TYPES.includes(file.type || '') ? new Uint8Array(await file.arrayBuffer()) : null;
  }

  // The doc plan for a file, read from its bytes (see docPlan). Resolves { keep, tooBig }.
  async function mediaPlan(file) {
    return docPlan(file.type || '', file.size, await readMoving(file));
  }

  // ---- reading and shrinking ------------------------------------------------------------------

  // Decodes the file with the browser. A file it cannot read (HEIC, a damaged file) gets a plain message.
  async function decode(file) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      throw new Error("Couldn't read that image. Try a JPEG or PNG.");
    }
  }

  // Draws the picture at w x h on a new canvas. JPEG has no transparency, so it is drawn on white.
  function draw(bitmap, w, h, white) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (white) { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); }
    g.imageSmoothingQuality = 'high';
    g.drawImage(bitmap, 0, 0, w, h);
    return c;
  }

  // Encodes a canvas. Resolves a Blob, or null when the browser could not encode it.
  const encode = (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));

  // Blob to base64 text. FileReader gives a data: URL; the prefix up to the comma is dropped.
  function base64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(',') + 1)); };
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  // The display copy: the picture shrunk to MAX_EDGE, then to MAX_BYTES. PNG, GIF and WebP are tried as PNG first, so a
  // sharp drawing stays sharp, and kept if they fit the cap. Otherwise JPEG at falling quality. If nothing fits, the
  // sides shrink by a quarter and the whole sequence runs again. Resolves { type, data, bytes, edge }, where edge is the
  // longest side it was made at.
  async function encodeDisplay(bitmap, tryPng) {
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    let w = Math.round(bitmap.width * scale);
    let h = Math.round(bitmap.height * scale);
    for (let pass = 0; pass < 8; pass++) {
      if (tryPng) {
        const blob = await encode(draw(bitmap, w, h, false), 'image/png');
        if (blob && blob.size <= MAX_BYTES) return { type: 'image/png', data: await base64(blob), bytes: blob.size, edge: Math.max(w, h) };
      }
      for (const q of QUALITIES) {
        const blob = await encode(draw(bitmap, w, h, true), 'image/jpeg', q);
        if (blob && blob.size <= MAX_BYTES) return { type: 'image/jpeg', data: await base64(blob), bytes: blob.size, edge: Math.max(w, h) };
      }
      w = Math.round(w * 0.75);
      h = Math.round(h * 0.75);
    }
    throw new Error("That picture is too big to send, even when it's made smaller.");
  }

  // Where the original starts: the whole picture at most MAX_ORIGINAL_EDGE on its longest side. Null when the display
  // copy already shows the whole picture (shownEdge is its longest side, w and h the picture's size), so no original is
  // needed. Ordinary small pictures never get one.
  function originalPlan(w, h, shownEdge) {
    const longest = Math.max(w, h);
    if (!(longest > shownEdge)) return null;
    const scale = Math.min(1, MAX_ORIGINAL_EDGE / longest);
    return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  }

  // The original: the whole picture at the size originalPlan gave, re-encoded (so camera metadata is dropped here too)
  // and kept if it fits MAX_ORIGINAL_BYTES. Same order as the display copy: PNG first for PNG, GIF and WebP sources,
  // then JPEG at falling quality, then the sides shrink by a quarter. Resolves { type, data, bytes }, or null when nothing fits.
  async function encodeOriginal(bitmap, plan, tryPng) {
    let w = plan.w;
    let h = plan.h;
    for (let pass = 0; pass < 8; pass++) {
      if (tryPng) {
        const blob = await encode(draw(bitmap, w, h, false), 'image/png');
        if (blob && blob.size <= MAX_ORIGINAL_BYTES) return { type: 'image/png', data: await base64(blob), bytes: blob.size };
      }
      for (const q of ORIGINAL_QUALITIES) {
        const blob = await encode(draw(bitmap, w, h, true), 'image/jpeg', q);
        if (blob && blob.size <= MAX_ORIGINAL_BYTES) return { type: 'image/jpeg', data: await base64(blob), bytes: blob.size };
      }
      w = Math.max(1, Math.round(w * 0.75));
      h = Math.max(1, Math.round(h * 0.75));
    }
    return null;
  }

  // Turns a picture into { type, data, bytes, thumb, thumbUrl, original, animated }. original is { type, data, bytes } or
  // null: it is only made when the display copy was shrunk (see originalPlan). If the original cannot be made, the display
  // copy still goes, so its failure is not an error here. An animated GIF or WebP that fits the original cap is its own
  // original, as it was picked (animated is true), and the display copy is its first frame.
  async function prepare(file) {
    if (!/^image\//.test(file.type || '')) throw new Error('That is not a picture.');
    const moving = movesAs(file.type, await readMoving(file)) && file.size <= MAX_ORIGINAL_BYTES;
    const bitmap = await decode(file);
    try {
      const thumbScale = Math.min(1, THUMB_EDGE / Math.max(bitmap.width, bitmap.height));
      const thumbBlob = await encode(draw(bitmap, Math.round(bitmap.width * thumbScale), Math.round(bitmap.height * thumbScale), true), 'image/jpeg', 0.8);
      const thumb = await base64(thumbBlob);
      const thumbUrl = 'data:image/jpeg;base64,' + thumb;

      const tryPng = /^image\/(png|gif|webp)$/.test(file.type);
      const display = await encodeDisplay(bitmap, tryPng);
      if (moving) {
        const original = { type: file.type, data: await base64(file), bytes: file.size };
        return { type: display.type, data: display.data, bytes: display.bytes, thumb, thumbUrl, original, animated: true };
      }
      const plan = originalPlan(bitmap.width, bitmap.height, display.edge);
      const original = plan ? await encodeOriginal(bitmap, plan, tryPng).catch(() => null) : null;
      return { type: display.type, data: display.data, bytes: display.bytes, thumb, thumbUrl, original, animated: false };
    } finally {
      bitmap.close();
    }
  }

  // A picture for a doc: { type, data, bytes, animated, original }. An animated GIF or WebP that fits the doc cap goes up as
  // its own bytes, with no canvas, so it keeps moving. Any other picture is prepared as a still (prepare). An animated one over
  // the cap is refused with a message. The original is only ever set for a still, and goes up after the picture (see docs.js).
  async function prepareForDoc(file) {
    const plan = await mediaPlan(file);
    if (plan.tooBig) throw new Error('That animated picture is over 20 MB, the most a doc takes. Make it smaller, or use a still picture.');
    if (plan.keep) return { type: file.type, data: await base64(file), bytes: file.size, animated: true, original: null };
    return Object.assign(await prepare(file), { animated: false });
  }

  // ---- blank sketches (a doc picture drawn on from nothing) ------------------------------------

  // The size of a blank sketch, and its backdrop: white in the light theme; in the dark theme the doc sheet's own colour, so the
  // sketch sits on the sheet and is not a white box. DARK_PAPER is the sheet's colour when the page cannot tell it.
  // The size is 1600 by 1000 in both themes. Returns { w, h, colour }. paper is the sheet's background as CSS gives it,
  // such as 'rgb(32, 33, 38)'.
  const BLANK_W = 1600;
  const BLANK_H = 1000;
  const WHITE = '#ffffff';
  const DARK_PAPER = '#202126';
  const WHITE_RE = /^(#fff(fff)?|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i;
  const PAPER_RE = /^(#[0-9a-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\))$/i;
  function blankCanvasPlan(dark, paper) {
    let colour = WHITE;
    if (dark) {
      const p = String(paper || '').trim();
      colour = PAPER_RE.test(p) && !WHITE_RE.test(p) ? p : DARK_PAPER;
    }
    return { w: BLANK_W, h: BLANK_H, colour };
  }

  // A blank sketch as a PNG file, drawn on a canvas in the plan's colour. The picture is an ordinary doc picture: it goes up
  // through uploadPicture like any PNG, and its strokes are data kept on the block. Resolves a File. Rejects when the browser
  // cannot encode it, or when it is over the 5 MB a doc takes as a PNG (a blank sheet is far under it).
  async function blankCanvasFile(plan) {
    const p = plan || blankCanvasPlan(false, null);
    const c = document.createElement('canvas');
    c.width = p.w;
    c.height = p.h;
    const g = c.getContext('2d');
    if (!g) throw new Error("Couldn't make the blank canvas.");
    g.fillStyle = p.colour;
    g.fillRect(0, 0, p.w, p.h);
    const blob = await encode(c, 'image/png');
    if (!blob) throw new Error("Couldn't make the blank canvas.");
    if (blob.size > PNG_DOC_BYTES) throw new Error('That blank canvas is too big to add.');
    return new File([blob], 'blank-canvas.png', { type: 'image/png' });
  }

  // Sends the original of a picture once its display copy is up. Best effort: the picture is already saved, so a failure
  // is swallowed and the display copy keeps working. Nothing waits for it.
  function sendOriginal(url, original) {
    if (original) A.post(url, { type: original.type, data: original.data }).catch(() => {});
  }

  // Sends a prepared picture. Resolves { id, type, bytes }. The thumbnail is remembered under the new id, so the
  // transcript does not fetch it again once the message is sent. The original, if there is one, follows in the background.
  async function upload(prep, name) {
    const r = await A.post('/api/pm/images', { type: prep.type, data: prep.data, thumb: prep.thumb, name: name || 'picture' });
    thumbs.set(r.id, Promise.resolve(prep.thumbUrl));
    if (prep.animated) animatedIds.add(r.id);
    sendOriginal(`/api/pm/images/${A.enc(r.id)}/original`, prep.original);
    return r;
  }

  // ---- fetching ---------------------------------------------------------------------------------

  // A GET answer { type, data } as a data: URL, or null when there is no data.
  const dataUrl = (r, fallbackType) => (r && r.data ? `data:${r.type || fallbackType};base64,${r.data}` : null);

  // The thumbnail as a data: URL, cached by id so a redrawn transcript does not ask again.
  // Resolves null when the server has pruned the picture (404).
  A.images = {
    MAX, MAX_EDGE, MAX_BYTES, MAX_ORIGINAL_EDGE, MAX_ORIGINAL_BYTES, ANIMATED_DOC_BYTES, VIDEO_TYPES, VIDEO_MAX_BYTES,
    prepare, prepareForDoc, upload, originalPlan, sendOriginal, blankCanvasPlan, blankCanvasFile,
    isAnimated, movesAs, docPlan, mediaPlan, videoProblem,
  };
  // Whether a chat picture (by id) is known to move (see animatedIds).
  A.images.knownAnimated = (id) => animatedIds.has(id);
  A.images.thumb = (id) => {
    if (!thumbs.has(id)) {
      const p = A.get(`/api/pm/images/${A.enc(id)}?size=thumb`).then((r) => dataUrl(r, 'image/jpeg'), (err) => {
        if (err.status === 404) return null;
        thumbs.delete(id);
        throw err;
      });
      thumbs.set(id, p);
    }
    return thumbs.get(id);
  };
  // The full picture as a data: URL. Resolves null when it is gone.
  A.images.full = async (id) => {
    try {
      return dataUrl(await A.get(`/api/pm/images/${A.enc(id)}?size=full`), 'image/jpeg');
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  };
  // The original as a data: URL, cached by id. Resolves null when none was stored (404); a 404 or a failure is forgotten
  // (see originals), with no toast, since the viewer falls back to the full picture.
  A.images.originalUrl = (id) => {
    if (!originals.has(id)) {
      const p = A.get(`/api/pm/images/${A.enc(id)}?size=original`).then((r) => {
        if (r && MOVING_TYPES.includes(r.type)) animatedIds.add(id);
        return dataUrl(r, 'image/jpeg');
      }, (err) => {
        if (err.status === 404) return null;
        throw err;
      });
      originals.set(id, p);
      p.then((url) => { if (!url) originals.delete(id); }, () => originals.delete(id));
    }
    return originals.get(id);
  };

  // ---- viewer -----------------------------------------------------------------------------------

  // Shows one picture full size in the shared viewer (viewer.js). Escape, the close button, or a click on the dark part
  // closes it, and focus goes back to whatever had it before. The viewer loads the original on demand (loadOriginal) for
  // zooming in; when there is none, it keeps the full picture.
  // An animated picture opens as its original, so it keeps moving; the viewer never zooms into a still copy of it.
  A.images.open = (id) => {
    const moving = animatedIds.has(id);
    A.viewer.open({
      load: () => (moving ? A.images.originalUrl(id).then((url) => url || A.images.full(id)) : A.images.full(id)),
      loadOriginal: moving ? null : () => A.images.originalUrl(id),
      alt: 'Picture you sent',
    });
  };

  // ---- drop guard -------------------------------------------------------------------------------

  // A file dropped anywhere in the window must not make the window open it. Dropping onto the composer is handled
  // there; this only stops the browser's default for files.
  const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files'));
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });
  A.images.hasFiles = hasFiles;
})(window.A);
