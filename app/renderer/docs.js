'use strict';
// Anvil renderer: the shared docs, on the client side. A doc is a Word-style page that the owner and the PM edit together, live.
// This file keeps the list of docs (A.state.docs, from the snapshot and the doc.list messages), one sync session per open
// doc, the pictures (upload and fetch), the drawer list and the + Document dialog. The sync session sends the owner's edits to the
// server in batches (one request at a time, in order, retried when the server is away), and applies the changes the PM or
// another page makes to the open editor. The page itself is docview.js; its right-click menu is docmenu.js. A doc can have
// sub-pages, and those can have sub-pages, up to 4 levels deep: the rules for that are doc-tree.js, and the tree helpers here
// (DOC.ancestorsOf and the rest) read the list with them.
(function (A) {
  const DOC = (A.docs = { sessions: new Map(), assets: new Map(), lastBy: new Map() });
  const TREE = window.AnvilDocTree;   // the tree rules (doc-tree.js), loaded before this file
  A.state.docs = A.state.docs || [];
  const SAVE_DELAY_MS = 600;   // quiet time before the owner's edits are sent
  const PM_FLASH_MS = 4000;    // how long "PM edited just now" shows
  const RETRY_MAX_MS = 15000;  // the longest wait between tries when the server is away
  const RESYNC_MS = 3000;      // the wait before a failed fetch of the whole doc is tried again
  const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

  // A random string of letters and digits, for ids. The server checks what it is given; this only has to be unlikely to repeat.
  DOC.randomId = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => ALNUM[b % ALNUM.length]).join('');
  // The id of this page. The server echoes it on every change this page sends, so the echo is not applied twice.
  const CID = DOC.randomId(12);

  // The bundle's block helpers, or a no-op when the bundle did not load (the view then says so).
  const applyOps = (blocks, ops) => (window.AnvilDocEditor ? window.AnvilDocEditor.applyOps(blocks, ops) : blocks);
  // The editor bundle (doc-editor.js) is loaded when a doc first needs it (lazy.js). Resolves when it is in; rejects when it
  // cannot load, and the loader has said so.
  DOC.loadEditor = () => A.lazy.load(['doc-editor']);

  // ---- the list of docs ----------------------------------------------------------------------------

  // The summary of a doc from the list, or null.
  DOC.summary = (id) => A.state.docs.find((d) => d.id === id) || null;
  DOC.exists = (id) => !!DOC.summary(id);
  // The name a tab or a row shows for a doc.
  DOC.titleOf = (id) => {
    const d = DOC.summary(id);
    return d ? (d.title || 'Untitled') : 'Document';
  };
  // The top-level docs. The drawer list and the + Document picks show these; a sub-page is not an entry of its own there.
  DOC.topLevel = () => A.state.docs.filter((d) => !d.parent);
  // The sub-pages of a doc, oldest first: by created, with a doc that has none (an old doc) sorting first as ''. Equal
  // created values are told apart by id, so the order does not depend on the order the list came in (the list is newest first).
  DOC.subPages = (rootId) => A.state.docs.filter((d) => d.parent === rootId).sort((a, b) => {
    const ca = a.created || '';
    const cb = b.created || '';
    if (ca !== cb) return ca < cb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // ---- the tree: levels, paths and moves (the rules are in doc-tree.js) -------------------------------

  // The deepest level a doc may be at: a top-level doc is level 1.
  DOC.MAX_LEVELS = TREE.MAX_LEVELS;
  // The ids from the top-level doc down to a doc, the doc last ([] when the list does not have it).
  DOC.ancestorsOf = (id) => TREE.ancestorsOf(A.state.docs, id);
  // The level of a doc (1 for a top-level doc, 0 when the list does not have it).
  DOC.depthOf = (id) => TREE.depthOf(A.state.docs, id);
  // The top-level doc a doc belongs to (the doc itself when it is top-level).
  DOC.topOf = (id) => TREE.topOf(A.state.docs, id);
  // The levels a doc has below it (0 for a doc with no sub-pages).
  DOC.heightOf = (id) => TREE.heightOf(A.state.docs, id);
  // Every doc below a doc, as ids (its sub-pages, their sub-pages, and so on).
  DOC.descendantsOf = (id) => TREE.descendantsOf(A.state.docs, id);
  // True when pageId is rootId or a doc below it.
  DOC.isUnder = (pageId, rootId) => TREE.isUnder(A.state.docs, pageId, rootId);
  // True when a doc may take a sub-page (it is above the deepest level).
  DOC.canAddChild = (id) => TREE.canAddChild(A.state.docs, id);

  // Who wants to hear when the list changes (the open doc views redraw their page chips). Each one returns a function that
  // stops it.
  const listeners = new Set();
  DOC.onChange = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  // The list changed: the drawer is drawn again, and the listeners are told.
  function changed() {
    renderList();
    for (const fn of [...listeners]) fn();
  }

  // Puts a doc (a summary or a full doc) at the top of the list, so a new doc shows before the list message comes.
  function upsert(doc) {
    const sum = {
      id: doc.id, title: doc.title, rev: doc.rev, updated: doc.updated, by: doc.by,
      blocks: Array.isArray(doc.blocks) ? doc.blocks.length : (doc.blocks || 0),
      parent: doc.parent || null, created: doc.created,
    };
    A.state.docs = [sum].concat(A.state.docs.filter((d) => d.id !== doc.id));
  }

  // ---- one open doc: the sync session ----------------------------------------------------------------

  // The state of one doc while a view has it open (or while the owner's last edits still wait to be sent). blocks is the doc as the
  // server last said it was, with the owner's sent edits applied; pending holds the ops not yet acknowledged, in order.
  class Session {
    constructor(id) {
      this.id = id;
      this.loaded = false;
      this.gone = false;
      this.syncing = false;
      this.rev = 0;             // the last rev this page has applied
      this.title = '';
      this.titleChanged = false;
      this.blocks = [];
      this.comments = {};
      this.pending = [];
      this.busy = null;         // the request in flight, as a promise
      this.queue = [];          // live changes that arrived while the doc was loading
      this.apis = new Set();    // the open views
      this.offline = false;
      this.failures = 0;
      this.retryTimer = null;
      this.resyncTimer = null;
      this.pmUntil = 0;
      this.later = A.debounce(() => this.send(), SAVE_DELAY_MS);
      this.titleLater = A.debounce(() => { this.queueTitle(); this.later(); }, SAVE_DELAY_MS);
      this.stale = false;       // the block copy missed ops, since the editor bundle was not in (see staleBlocks)
      this.staleWait = null;    // the load the stale copy waits for
    }

    // The block ops applied to a copy of the blocks. The ops need the editor bundle (applyOps). Without it they are not applied,
    // so the copy is marked stale and fetched again once the bundle is in (staleBlocks).
    blocksWith(blocks, ops) {
      if (window.AnvilDocEditor || !ops.length) return applyOps(blocks, ops);
      this.staleBlocks();
      return blocks;
    }

    // Loads the editor bundle, then fetches the doc again if the copy is still stale. One wait at a time; a failed load leaves the
    // copy stale, and the view asks for the bundle again on its next try.
    staleBlocks() {
      this.stale = true;
      if (this.staleWait) return;
      this.staleWait = DOC.loadEditor().then(() => {
        this.staleWait = null;
        if (this.stale && !this.syncing && !this.gone && DOC.sessions.get(this.id) === this) {
          this.stale = false;
          this.resync();
        }
      }, () => { this.staleWait = null; });
    }

    // A view opens the doc: it is told when the copy is in, and again after each reload.
    attach(api) {
      this.apis.add(api);
      if (this.loaded) api.onLoad();
      else this.resync();
    }

    // A view lets go. The session stays while the owner's edits still wait to be sent.
    detach(api) {
      this.apis.delete(api);
      this.send();
      this.maybeDrop();
    }

    // Forgets the session once nothing needs it: no view, nothing unsent.
    maybeDrop() {
      if (this.apis.size || this.pending.length || this.busy || this.syncing) return;
      clearTimeout(this.retryTimer);
      clearTimeout(this.resyncTimer);
      if (DOC.sessions.get(this.id) === this) DOC.sessions.delete(this.id);
    }

    // The owner's ops from the editor. They wait for the debounce, then go out as one batch.
    localOps(ops) {
      this.pending.push(...ops);
      this.later();
      this.status();
    }

    // The title input. It is sent as one title op after the debounce, or at once when the view flushes.
    setTitle(t) {
      this.title = t;
      this.titleChanged = true;
      this.titleLater();
      this.status();
    }

    // Puts the queued title change into the pending ops, once.
    queueTitle() {
      if (!this.titleChanged) return;
      this.titleChanged = false;
      this.pending.push({ op: 'title', title: this.title });
    }

    // Whether a title change is still waiting to be sent, so the server's title does not overwrite it.
    titleWaiting() {
      return this.titleChanged || this.pending.some((o) => o.op === 'title');
    }

    // Adds a comment record here at once, and queues the op that saves it. anchor is the comment's place on a picture or a
    // video ({ block, x?, y? }, see the server's cleanAnchor), or null for a comment on words. The place is set when the
    // comment is made, so it goes out with the op only then.
    addComment(cid, text, anchor) {
      const rec = { id: cid, text, by: 'owner', ts: new Date().toISOString(), resolved: false, replies: [] };
      const op = { op: 'comment', id: cid, text };
      if (anchor) {
        rec.anchor = anchor;
        op.anchor = anchor;
      }
      this.comments[cid] = rec;
      this.pending.push(op);
      this.later();
      this.notifyMeta();
      this.status();
    }

    // Adds a reply to a comment here at once, and queues the op that saves it. rid is the reply's id, made here, so the
    // server's copy and this one are the same reply (and a batch sent twice adds it once).
    addReply(cid, text, rid) {
      const c = this.comments[cid];
      if (!c) return;
      const reply = { id: rid, text, by: 'owner', ts: new Date().toISOString() };
      this.comments[cid] = Object.assign({}, c, { replies: (c.replies || []).concat([reply]) });
      this.pending.push({ op: 'reply', id: cid, text, rid });
      this.later();
      this.notifyMeta();
      this.status();
    }

    // Marks a comment resolved, or open again.
    setResolved(cid, on) {
      const c = this.comments[cid];
      if (!c) return;
      this.comments[cid] = Object.assign({}, c, { resolved: on });
      this.pending.push({ op: 'comment', id: cid, resolved: on });
      this.later();
      this.notifyMeta();
      this.status();
    }

    // Removes a comment record. The view takes its mark out of the text.
    deleteComment(cid) {
      delete this.comments[cid];
      this.pending.push({ op: 'uncomment', id: cid });
      this.later();
      this.notifyMeta();
      this.status();
    }

    // Sends the pending ops as one batch. Only one request is in flight at a time; a call during one waits for it.
    send() {
      if (this.busy) return this.busy;
      this.queueTitle();
      if (!this.pending.length || this.gone) return Promise.resolve(true);
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      const batch = this.pending.slice();
      this.busy = this.post(batch).finally(() => {
        this.busy = null;
        this.status();
        this.maybeDrop();
      });
      return this.busy;
    }

    // One request with the batch. On success the batch leaves the pending list. A refused batch (bad op) is dropped with a
    // message; a missing doc ends the session; anything else (server away, network) is tried again with a growing wait.
    async post(batch) {
      try {
        const r = await A.post(`/api/docs/${A.enc(this.id)}/ops`, { ops: batch, by: 'owner', cid: CID });
        this.pending.splice(0, batch.length);
        this.failures = 0;
        this.setOffline(false);
        // The server's rev is ours only when nothing else came in between; the echo of this batch sets it otherwise.
        if (r && r.rev === this.rev + 1) this.rev = r.rev;
        if (this.pending.length) setTimeout(() => this.send(), 0);
        return true;
      } catch (err) {
        if (err.status === 404) {
          this.markGone();
          return false;
        }
        if (err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)) {
          this.pending.splice(0, batch.length);
          A.toast('error', 'Some changes could not be saved: ' + err.message, 9000);
          return false;
        }
        this.failures += 1;
        this.setOffline(true);
        const wait = Math.min(RETRY_MAX_MS, 2000 * 2 ** (this.failures - 1));
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.send(), wait);
        return false;
      }
    }

    // Sends everything pending, one batch after another. False when a batch could not be sent.
    async drain() {
      for (let i = 0; i < 20 && this.pending.length; i += 1) {
        if (!(await this.send())) return false;
      }
      return true;
    }

    // Fetches the whole doc, after sending what this page still has. Live changes wait in the queue meanwhile.
    async resync() {
      if (this.syncing || this.gone) return;
      this.syncing = true;
      try {
        await this.drain();
        const doc = await A.get(`/api/docs/${A.enc(this.id)}`);
        this.setDoc(doc);
      } catch (err) {
        this.syncing = false;
        if (err.status === 404) {
          this.markGone();
          return;
        }
        // Nobody is looking at this doc any more, so there is no point in asking again.
        if (!this.apis.size && !this.pending.length) {
          this.maybeDrop();
          return;
        }
        clearTimeout(this.resyncTimer);
        this.resyncTimer = setTimeout(() => this.resync(), RESYNC_MS);
      }
    }

    // Takes in a fresh copy of the doc. The views reload only when the copy is newer than what they show.
    setDoc(doc) {
      const first = !this.loaded;
      const changed = first || doc.rev !== this.rev;
      this.syncing = false;
      this.stale = false;   // a fresh copy from the server; blocksWith marks it again if it still cannot apply ops
      this.loaded = true;
      this.rev = doc.rev;
      if (!this.titleWaiting()) this.title = doc.title;
      this.comments = doc.comments || {};
      this.blocks = this.blocksWith(doc.blocks.map((b) => ({ id: b.id, node: b.node, by: b.by })), this.pending.filter(isBlockOp));
      if (changed) this.apis.forEach((a) => a.onLoad());
      this.status();
      for (const m of this.queue.splice(0)) this.remote(m);
    }

    // The doc is gone (deleted on the server). The views say so; the tab closes when the list message comes.
    markGone() {
      this.gone = true;
      this.pending = [];
      clearTimeout(this.retryTimer);
      clearTimeout(this.resyncTimer);
      this.apis.forEach((a) => a.onGone());
      A.toast('info', 'That document was deleted.');
    }

    // One doc change from the server (a doc.update message). Changes are applied in rev order; a gap means some were missed,
    // so the whole doc is fetched again.
    remote(msg) {
      if (this.gone) return;
      if (this.syncing || !this.loaded) {
        this.queue.push(msg);
        return;
      }
      if (msg.rev <= this.rev) return;
      if (msg.rev !== this.rev + 1) {
        this.queue.push(msg);
        this.resync();
        return;
      }
      this.rev = msg.rev;
      this.apply(msg);
    }

    // Applies one change: the blocks to the open editors (not the ones with unsent edits), the comments and title to the views.
    apply(msg) {
      const own = msg.cid === CID;
      const ops = Array.isArray(msg.ops) ? msg.ops : [];
      const blockOps = ops.filter(isBlockOp);
      let meta = false;
      this.blocks = this.blocksWith(this.blocks, blockOps);
      for (const o of ops) {
        if (o.op === 'title') {
          if (!this.titleWaiting()) this.title = o.title;
          meta = true;
        } else if (o.op === 'comment') {
          // The replies stay: the echo of a comment's text or state does not carry them. The place stays too, unless the echo has one.
          const old = this.comments[o.id];
          const rec = { id: o.id, text: o.text, by: o.by, ts: o.ts, resolved: !!o.resolved, replies: old ? old.replies || [] : [] };
          const anchor = o.anchor !== undefined ? o.anchor : old && old.anchor;
          if (anchor) rec.anchor = anchor;
          this.comments[o.id] = rec;
          meta = true;
        } else if (o.op === 'reply') {
          const c = this.comments[o.id];
          if (c && o.reply && !(c.replies || []).some((r) => r.id === o.reply.id)) {
            this.comments[o.id] = Object.assign({}, c, { replies: (c.replies || []).concat([o.reply]) });
          }
          meta = true;
        } else if (o.op === 'uncomment') {
          delete this.comments[o.id];
          meta = true;
        }
      }
      if (msg.by) DOC.lastBy.set(this.id, msg.by);
      if (own) {
        if (meta) this.notifyMeta();
        return;
      }
      if (blockOps.length) {
        const dirty = new Set(this.pending.filter(isBlockOp).map((o) => o.id));
        this.apis.forEach((a) => a.onRemote(blockOps, dirty));
      }
      if (meta) this.notifyMeta();
      if (msg.by === 'pm') this.flashPm();
    }

    // Shows "PM edited just now" for a few seconds after the PM changes the doc.
    flashPm() {
      this.pmUntil = Date.now() + PM_FLASH_MS;
      this.status();
      setTimeout(() => this.status(), PM_FLASH_MS + 50);
    }

    setOffline(on) {
      if (this.offline === on) return;
      this.offline = on;
      this.status();
    }

    // The words for the toolbar status: deleted, offline, saving, the PM's last edit, or saved.
    statusText() {
      if (this.gone) return 'Deleted';
      if (this.offline) return 'Offline, retrying';
      if (this.busy || this.pending.length || this.titleChanged) return 'Saving…';
      if (this.pmUntil > Date.now()) return 'PM edited just now';
      return 'Saved';
    }

    status() {
      const text = this.statusText();
      this.apis.forEach((a) => a.onStatus(text, this.offline));
    }

    notifyMeta() {
      this.apis.forEach((a) => a.onMeta());
    }
  }

  // Block ops change the page; title and comment ops are kept apart.
  const isBlockOp = (o) => o.op === 'put' || o.op === 'del';

  // The session for a doc, made if there is none.
  function sessionOf(id) {
    let s = DOC.sessions.get(id);
    if (!s) {
      s = new Session(id);
      DOC.sessions.set(id, s);
    }
    return s;
  }

  // The session of a doc, for a view to attach to (session.attach(api), session.detach(api)).
  DOC.session = sessionOf;
  // Sends a doc's unsent edits now (the view calls this when the editor loses focus).
  DOC.flush = (id) => {
    const s = DOC.sessions.get(id);
    if (s) s.send();
  };

  // ---- pictures -------------------------------------------------------------------------------------

  // The data: URL of a picture in a doc, cached. A picture that cannot be loaded is forgotten, so the next try asks again.
  DOC.assetUrl = (docId, asset) => {
    const key = docId + '/' + asset;
    if (!DOC.assets.has(key)) {
      const p = A.get(`/api/docs/${A.enc(docId)}/assets/${A.enc(asset)}`).then((r) => `data:${r.type};base64,${r.data}`, (err) => {
        DOC.assets.delete(key);
        A.toast('warn', "A picture in this document couldn't be loaded.");
        throw err;
      });
      DOC.assets.set(key, p);
    }
    return DOC.assets.get(key);
  };

  // The width and height of a picture from its data: URL.
  function naturalSize(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => reject(new Error("Couldn't read that picture."));
      img.src = url;
    });
  }

  // The original of a picture in a doc as a data: URL, cached like assetUrl (its key ends in /original). Resolves null when
  // none was stored (404). A 404 is not kept, so the next open asks again; other failures are forgotten too, with no toast,
  // since the viewer falls back to the picture.
  DOC.originalUrl = (docId, asset) => {
    const key = docId + '/' + asset + '/original';
    if (!DOC.assets.has(key)) {
      const p = A.get(`/api/docs/${A.enc(docId)}/assets/${A.enc(asset)}?size=original`).then((r) => `data:${r.type};base64,${r.data}`, (err) => {
        if (err.status === 404) return null;
        DOC.assets.delete(key);
        throw err;
      });
      DOC.assets.set(key, p);
      p.then((url) => { if (!url) DOC.assets.delete(key); }, () => {});
    }
    return DOC.assets.get(key);
  };

  // Makes a picture from a file ready for a doc (images.js): a still is shrunk and re-encoded, and an animated GIF or WebP
  // goes up as its own bytes, so it keeps moving. A still's original, when there is one, follows in the background. Resolves
  // { asset, w, h, animated }, the info the editor needs for the picture block.
  DOC.uploadPicture = async (docId, file) => {
    const prep = await A.images.prepareForDoc(file);
    const r = await A.post(`/api/docs/${A.enc(docId)}/assets`, { type: prep.type, data: prep.data });
    A.images.sendOriginal(`/api/docs/${A.enc(docId)}/assets/${A.enc(r.asset)}/original`, prep.original);
    const url = `data:${prep.type};base64,${prep.data}`;
    DOC.assets.set(docId + '/' + r.asset, Promise.resolve(url));
    const size = await naturalSize(url);
    return { asset: r.asset, w: size.w, h: size.h, animated: prep.animated };
  };

  // The address a doc's video (or picture) streams from: the raw route, with the web token in the query because a media element
  // cannot send headers. The server streams it with Range, so the player can seek.
  DOC.rawUrl = (docId, asset) => `${A.url}/api/docs/${A.enc(docId)}/assets/${A.enc(asset)}/raw?token=${A.enc(A.token)}`;

  // Sends a video file to a doc as the file itself (no base64). Resolves { asset }. A file that is not an MP4 or WebM, or is
  // over 50 MB, is refused here with the words to show; the server checks it again.
  DOC.uploadVideo = async (docId, file) => {
    const problem = A.images.videoProblem(file);
    if (problem) throw new Error(problem);
    const r = await A.postRaw(`/api/docs/${A.enc(docId)}/video`, file, file.type);
    return { asset: r.asset };
  };

  // ---- creating, deleting, exporting ----------------------------------------------------------------

  // Makes a new doc on the server. With a parent (a doc id) it is a sub-page of that doc. Resolves the full doc.
  DOC.create = async (title, parent) => {
    const doc = await A.post('/api/docs', parent ? { title, parent } : { title });
    upsert(doc);
    changed();
    return doc;
  };

  // Renames a doc (a sub-page, from its chip's menu). It is sent as this page's own title change, so the open views follow it.
  // Rejects with the server's message when the rename is refused.
  DOC.rename = (id, title) => A.post(`/api/docs/${A.enc(id)}/ops`, { ops: [{ op: 'title', title }], by: 'owner', cid: CID });

  // Moves a doc under another top-level doc (parent is that doc's id), or to the top level (parent null). The server refuses a
  // cycle or a move past the deepest level (400, with the reason as the message). The list takes the doc's new summary.
  DOC.move = async (id, parent) => {
    const doc = await A.post(`/api/docs/${A.enc(id)}/move`, { parent });
    upsert(doc);
    changed();
    return doc;
  };

  // Why a doc cannot move under a target (an id, or null for the top level): the words the Move to... dialog shows, or '' when
  // it can move there.
  DOC.moveRefusal = (id, target) => {
    const why = TREE.moveProblem(A.state.docs, id, target);
    if (why === 'itself') return 'That is this doc or one of its sub-pages.';
    if (why === 'depth') return `Too deep: sub-pages go ${DOC.MAX_LEVELS} levels at most.`;
    return '';
  };

  // The Move to... dialog for a doc: its title in the heading, None (top level) first, then the other top-level docs. A choice the
  // rules refuse is off, with the reason under it. The current parent is picked at first. Save moves the doc and closes the dialog;
  // the tabs stay on the pages they show (a page that is no longer under its tab's doc shows Main, tabs.js). Enter saves; Cancel
  // closes.
  DOC.moveDialog = (id) => {
    const d = DOC.summary(id);
    if (!d) return;
    const title = d.title || 'Untitled';
    const current = d.parent || null;
    let picked = current;
    const err = A.el('div', { class: 'form-error hidden' });
    const save = A.el('button', { class: 'btn primary', type: 'submit' }, 'Save');
    const choices = [{ id: null, label: 'None (top level)' }]
      .concat(DOC.topLevel().filter((t) => t.id !== id).map((t) => ({ id: t.id, label: t.title || 'Untitled' })));
    const key = (x) => x || 'none';
    const options = choices.map((c) => {
      const why = DOC.moveRefusal(id, c.id);
      const b = A.el('button', { class: 'doc-pick doc-move-option', type: 'button', dataset: { target: key(c.id) }, disabled: !!why },
        A.el('span', { text: c.label }), why ? A.el('span', { class: 'doc-move-why', text: why }) : null);
      b.addEventListener('click', () => { picked = c.id; paint(); });
      return b;
    });
    // The choice on screen is marked with aria-pressed; the others are not.
    function paint() {
      for (const b of options) b.setAttribute('aria-pressed', b.dataset.target === key(picked) ? 'true' : 'false');
    }
    paint();
    const list = A.el('div', { class: 'doc-pick-list', role: 'group', 'aria-label': 'Move to' }, options);
    const form = A.el('form', { class: 'modal-body', novalidate: true },
      A.field('Move under', list),
      A.el('div', { class: 'modal-actions' }, err,
        A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), save));
    const m = A.modal({ title: `Move "${title}"`, body: form });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (picked === current) {
        m.close();
        return;
      }
      err.classList.add('hidden');
      save.disabled = true;
      try {
        await DOC.move(id, picked);
        m.close();
      } catch (error) {
        err.textContent = error.message;
        err.classList.remove('hidden');
        save.disabled = false;
      }
    });
  };

  // ---- the project of a top-level doc (Demo City pilot) -----------------------------------------
  // The project whose PM works on a top-level doc. The doc menu gets one item, "Project PM: <name>" or "Project PM: none", while
  // the pilot lists a project (or the doc has one already). The item opens a small picker at the same point: None first, then the
  // pilot's projects, the doc's own marked. A sub-page has none (it takes its top-level doc's project). Null when there is no item.
  DOC.projectItem = (id, x, y, restore) => {
    const d = DOC.summary(id);
    if (!d || d.parent) return null;
    const current = d.project || null;
    if (!current && !(A.ppm && A.ppm.projects().length)) return null;
    return { act: 'project', label: `Project PM: ${current || 'none'}`, onPick: () => DOC.projectPicker(id, x, y, restore) };
  };
  // The picker of a doc's project, shown as a menu at the point. Picking a row sets the project (POST /api/docs/<id>/project).
  DOC.projectPicker = (id, x, y, restore) => {
    const d = DOC.summary(id);
    if (!d) return;
    const current = d.project || null;
    const names = A.ppm ? A.ppm.projects().slice() : [];
    if (current && !names.includes(current)) names.push(current);
    const items = [null, ...names].map((name) => ({
      act: 'project-' + (name || 'none'),
      label: (name || 'None') + (name === current ? ' (current)' : ''),
      onPick: () => DOC.setProject(id, name).catch((e) => A.toast('error', `Couldn't set the project PM: ${e.message}`)),
    }));
    A.docMenu.show(x, y, items, { label: 'Project PM', restore });
  };
  // Sets (null clears) the project of a top-level doc. The server's summary replaces the doc in the list.
  DOC.setProject = async (id, project) => {
    const doc = await A.post(`/api/docs/${A.enc(id)}/project`, { project });
    upsert(doc);
    changed();
    return doc;
  };

  // Deletes a doc after the owner confirms. A doc with sub-pages (at any depth) names all of them in the confirm, and they go with it
  // (the server is asked to delete them too). The tab closes when the server's list message comes; a sub-page that is shown goes
  // back to Main.
  DOC.remove = async (id) => {
    const title = DOC.titleOf(id);
    const subs = DOC.descendantsOf(id).map((x) => DOC.titleOf(x));
    const pictures = 'and its pictures are deleted for good. This cannot be undone.';
    let text = `"${title}" ${pictures}`;
    if (subs.length) {
      const names = subs.join(', ');
      const count = `${subs.length} sub-page${subs.length === 1 ? '' : 's'}`;
      text = `"${title}" and its ${count} (${names}) and their pictures are deleted for good. This cannot be undone.`;
    }
    const ok = await A.confirm('Delete this document?', text, 'Delete');
    if (!ok) return;
    try {
      await A.del(`/api/docs/${A.enc(id)}${subs.length ? '?subpages=delete' : ''}`);
      A.toast('info', subs.length ? 'Document and its sub-pages deleted.' : 'Document deleted.');
    } catch (err) {
      // A 409 means the server found sub-pages this page did not know of: nothing is deleted, and the message says so.
      if (err.status === 409) A.toast('warn', err.message);
      else A.toast('error', "Couldn't delete the document: " + err.message);
    }
  };

  // Makes the doc a standalone page on Wrappit. The toast says what happened, with a copy button when there is a link.
  DOC.exportPage = async (id) => {
    A.toast('info', 'Making the page…', 3000);
    try {
      const r = await A.post(`/api/docs/${A.enc(id)}/export`, {});
      if (r.published && r.url) {
        A.toast('info', 'Page published: ' + r.url, 9000, { action: { label: 'Copy link', fn: () => copyLink(r.url) } });
      } else {
        A.toast(r.published ? 'info' : 'warn', r.message || (r.published ? 'Published.' : "Couldn't publish the page."), 9000);
      }
    } catch (err) {
      A.toast('error', "Couldn't make the page: " + err.message, 9000);
    }
  };

  // Copies a link to the clipboard, or says that it could not.
  function copyLink(url) {
    try {
      navigator.clipboard.writeText(url).then(() => A.toast('info', 'Link copied.'), () => A.toast('info', url));
    } catch (err) {
      A.toast('info', url);
    }
  }

  // ---- the drawer list ------------------------------------------------------------------------------

  // One row of the list: the title, when it was last changed, a PM chip when the PM changed it last, a ⋯ button (Move to...) and a
  // trash button.
  function card(d) {
    const title = d.title || 'Untitled';
    const pm = (DOC.lastBy.get(d.id) || d.by) === 'pm';
    const open = () => A.tabs.openDoc(d.id);
    const more = A.el('button', {
      class: 'icon-btn doc-more', type: 'button', title: 'Document menu', 'aria-label': `Menu for ${title}`, text: '⋯',
      onclick: (e) => {
        e.stopPropagation();
        const r = more.getBoundingClientRect();
        // The menu would sit under the drawer, so the drawer closes first (a trash click does the same). The menu opens after two
        // frames: closing the drawer scrolls and moves focus, and a scroll would close a menu that is already up.
        if (A.drawer) A.drawer.close();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const items = [{ act: 'move', label: 'Move to...', onPick: () => DOC.moveDialog(d.id) }];
          const project = DOC.projectItem(d.id, r.left, r.bottom + 6, () => more.focus());
          A.docMenu.show(r.left, r.bottom + 6, project ? items.concat([project]) : items,
            { label: 'Document menu', restore: () => more.focus() });
        }));
      },
    });
    const trash = A.el('button', {
      class: 'icon-btn doc-trash', type: 'button', title: 'Delete this document', 'aria-label': `Delete ${title}`,
      onclick: (e) => { e.stopPropagation(); DOC.remove(d.id); },
    }, A.icon('trash', 16));
    const row = A.el('div', { class: 'doc-card', role: 'button', tabindex: '0', dataset: { doc: d.id, updated: d.updated }, 'aria-label': title },
      A.el('div', { class: 'doc-card-main' },
        A.el('span', { class: 'doc-card-title', text: title }),
        A.el('span', { class: 'doc-card-meta' },
          A.el('span', { class: 'doc-card-ago', text: 'updated ' + A.ago(d.updated) }),
          pm ? A.el('span', { class: 'doc-chip pm', text: 'PM' }) : null)),
      more, trash);
    row.addEventListener('click', open);
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    return row;
  }

  // Draws the list, newest first. Only the top-level docs are in it (a sub-page is reached from its doc's tab). An empty list says
  // how to start one.
  function renderList() {
    const list = A.$('#doc-list');
    if (!list) return;
    A.clear(list);
    const docs = DOC.topLevel();
    if (!docs.length) {
      list.append(A.el('div', { class: 'side-empty', text: 'No documents yet. Press + Document to start one.' }));
      return;
    }
    for (const d of docs) list.append(card(d));
  }

  // Updates only the "updated 3 min ago" words, so the list is not redrawn every minute.
  function refreshAgo() {
    for (const row of document.querySelectorAll('#doc-list .doc-card[data-updated]')) {
      const span = row.querySelector('.doc-card-ago');
      if (span) span.textContent = 'updated ' + A.ago(row.dataset.updated);
    }
  }

  // ---- the + Document dialog ------------------------------------------------------------------------

  // The dialog: the docs to open, and a title for a new one. Enter in the title makes it.
  DOC.dialog = () => {
    const input = A.el('input', { class: 'input', type: 'text', id: 'doc-new-title', placeholder: 'Untitled', autocomplete: 'off', 'aria-label': 'Title of the new document' });
    const err = A.el('div', { class: 'form-error hidden' });
    const go = A.el('button', { class: 'btn primary', type: 'submit' }, 'Create');
    const picks = DOC.topLevel().map((d) => A.el('button', { class: 'doc-pick', type: 'button', dataset: { doc: d.id } },
      A.el('span', { text: d.title || 'Untitled' }), A.el('small', { text: A.ago(d.updated) })));
    const pickList = picks.length
      ? A.el('div', { class: 'doc-pick-list' }, picks)
      : A.el('div', { class: 'side-empty', text: 'No documents yet.' });
    const form = A.el('form', { class: 'modal-body', novalidate: true },
      A.field('Open one', pickList),
      A.field('New document', input),
      A.el('div', { class: 'modal-actions' }, err,
        A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
    const m = A.modal({ title: 'Documents', body: form });
    picks.forEach((b) => b.addEventListener('click', () => {
      m.close();
      A.tabs.openDoc(b.dataset.doc);
    }));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.classList.add('hidden');
      go.disabled = true;
      try {
        const doc = await DOC.create(input.value.trim() || 'Untitled');
        m.close();
        A.tabs.openDoc(doc.id);
      } catch (error) {
        err.textContent = error.message;
        err.classList.remove('hidden');
        go.disabled = false;
      }
    });
  };

  // ---- wiring ---------------------------------------------------------------------------------------

  A.on('docs', changed);
  A.on('doc.update', (m) => {
    const s = DOC.sessions.get(m.id);
    if (s) s.remote(m);
  });
  // A (re)connect: the list is new, and every open doc is fetched again in case changes were missed.
  A.on('snapshot', () => {
    changed();
    for (const s of [...DOC.sessions.values()]) s.resync();
  });
  // The owner's unsent edits go out when the page is hidden, so nothing waits behind a closed window.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) for (const s of DOC.sessions.values()) s.send();
  });
  setInterval(refreshAgo, 60000);

  document.addEventListener('DOMContentLoaded', () => {
    A.$('#btn-new-doc').addEventListener('click', () => DOC.dialog());
    renderList();
  });
})(window.A);
