'use strict';
// Anvil renderer: one shared doc, as its tab shows it. The doc is a white sheet on the grey canvas: a toolbar on top (text,
// lists, tables, pictures, drawings, highlights, comments, export), the title and the editor on the sheet. A comment is a dot in the
// text: a press on the dot opens its box (the comment, its replies, a reply box, Resolve and Delete), and a box can be
// pinned open by a click. A comment can also sit on a picture or a video, as a whole or as a numbered pin on it (commentOnPicture). The editor is the bundle in doc-editor.js (AnvilDocEditor); docs.js keeps the copy on the server
// in step with it. A.docView(entry, tabApi) returns the tab's view: { el, activate, deactivate, update, destroy, setPage }. The
// right-click and long-press menu is docmenu.js. The Project Manager chat can sit beside the doc (docchat.js): the doc's
// body holds the column and the chat's panel goes beside the main part.
// The tab can show the doc's sub-pages too (up to 4 levels deep): a row under the toolbar has the path from the doc down to the
// page on show, then the sub-pages of that page as chips, then +. A chip or a step of the path swaps the page in the same tab
// (tabs.js T.setPage, which keeps the page in the tab's entry). The view's id is the page on show; root is the tab's doc.
(function (A) {
  const LONG_PRESS_MS = 500;   // how long a finger rests before the menu opens
  const MOVE_SLOP_PX = 8;      // how far a finger may move and still count as a long press
  const HOVER_CLOSE_MS = 180;  // how long the pointer may be away from a dot before a hovered box closes
  const HIGHLIGHT_NAMES = ['Yellow', 'Green', 'Blue', 'Pink'];
  // The folder hooks of each doc whose sheet is made, by doc id: insert (put a folder block in) and refresh (its folder
  // blocks look their folders up again). The Links area uses them (doclinks.js).
  const sheets = new Map();

  // The highlight colours as [hex, name] pairs. The editor has the list; this is only the fallback.
  function highlights() {
    const list = window.AnvilDocEditor && window.AnvilDocEditor.highlightColours;
    const hex = list && list.length ? list : ['#ffe066', '#b9f3a1', '#a5d8ff', '#ffc9de'];
    return hex.map((h, i) => [h, HIGHLIGHT_NAMES[i] || 'Colour ' + (i + 1)]);
  }

  // Sets aria-pressed on a toggle button, as the screen reader and the tests read it.
  function setPressed(b, on) {
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  A.docView = (entry, tabApi) => {
    const root = entry.id;                 // the tab's doc (Main)
    let id = entry.page || entry.id;       // the page on show: the doc itself, or one of its sub-pages
    let s = null;            // the sync session, from activate until destroy
    let handle = null;       // the editor, made when the doc first loads
    let last = null;         // the selection the editor last reported
    let closed = false;
    let active = false;      // the tab is the one on screen (the sheet is attached only then)
    let gen = 0;             // counts the page changes, so a picture added to an old page is not put in a new one
    let pressTimer = null;   // the long-press timer on a touch screen
    let pressAt = null;      // where the finger went down
    let suppress = false;    // the click after a long press is eaten
    let replaceTarget = null;
    let everFocused = false; // the caret has been in the editor (a folder block goes after the caret, else at the end)

    // ---- the sheet -------------------------------------------------------------------------------
    // The title sits at the top of the sheet. It is a one-line box that grows to wrap a long title (an input would clip it).
    // The editor mounts below it, with a line of loading text until the doc is in.
    const title = A.el('textarea', { class: 'doc-title', rows: '1', placeholder: 'Untitled', 'aria-label': 'Document title', autocomplete: 'off', spellcheck: 'true' });
    const mount = A.el('div', { class: 'doc-editor' }, A.el('p', { class: 'doc-loading', text: 'Loading…' }));
    const page = A.el('div', { class: 'doc-page' }, title, mount);

    const wrap = A.el('div', { class: 'doc-wrap' }, page);
    const scroll = A.el('div', { class: 'doc-scroll' }, wrap);

    // ---- the toolbar -------------------------------------------------------------------------------
    const status = A.el('span', { class: 'doc-status', role: 'status', 'aria-live': 'polite', text: 'Loading…' });
    const icon = (name) => A.icon(name, 16);
    const sep = () => A.el('span', { class: 'doc-sep', 'aria-hidden': 'true' });
    // One toolbar button. The label is its name and its tooltip; content is what shows (an icon or a short word).
    function tool(name, label, content, onClick) {
      const b = A.el('button', { class: 'doc-tool', type: 'button', dataset: { cmd: name }, title: label, 'aria-label': label }, content);
      b.addEventListener('click', onClick);
      return b;
    }
    const undoBtn = tool('undo', 'Undo (Ctrl+Z)', icon('undo'), () => handle && handle.cmd.undo());
    const redoBtn = tool('redo', 'Redo (Ctrl+Shift+Z)', icon('redo'), () => handle && handle.cmd.redo());
    const h1Btn = tool('h1', 'Heading 1', 'H1', () => handle && handle.cmd.heading(last && last.heading === 1 ? 0 : 1));
    const h2Btn = tool('h2', 'Heading 2', 'H2', () => handle && handle.cmd.heading(last && last.heading === 2 ? 0 : 2));
    const boldBtn = tool('bold', 'Bold (Ctrl+B)', A.el('b', { text: 'B' }), () => handle && handle.cmd.bold());
    const italicBtn = tool('italic', 'Italic (Ctrl+I)', A.el('i', { text: 'I' }), () => handle && handle.cmd.italic());
    const bulletBtn = tool('bullet', 'Bulleted list', icon('list'), () => handle && handle.cmd.bullet());
    const taskBtn = tool('task', 'Checklist', icon('tasks'), () => handle && handle.cmd.task());
    const tableBtn = tool('table', 'Insert a table (3 by 3)', icon('table'), () => handle && handle.cmd.table(3, 3));
    const imageBtn = tool('image', 'Insert a picture', icon('image'), () => pictureMenu());
    // Add drawing: a blank sketch at the caret's block, opened in draw mode (addBlankCanvas). The pen nib is drawn here, since the
    // shared icon set has no pen yet; it is the same 24 by 24 outline style as the rest.
    const penIcon = () => {
      const s = A.icon('', 16);
      s.innerHTML = '<path d="M4 20l1-4.5L15.5 5a2.1 2.1 0 0 1 3 3L8 18.5z"/><path d="M13.5 7l3 3"/>';
      return s;
    };
    const drawBtn = tool('drawing', 'Add drawing', penIcon(), () => addBlankCanvas(null));
    const hlBtn = tool('highlight', 'Highlight', 'Highlight', () => toggleColours());
    const commentBtn = tool('comment', 'Comment on the selected words or picture', 'Comment', () => toolbarComment());
    // The export makes a page on Wrappit, so the button is there only when the server has the wrappit command.
    const exportBtn = !A.extras.wrappit ? null : tool('export', 'Export to a Wrappit page', [icon('download'), A.el('span', { class: 'doc-tool-word', text: 'Export' })], () => openExport());
    // Share with a friend (guest-share.js): a read-only copy of the tree for a friend, and the notes they leave. Its count is the unseen notes.
    const shareBtn = tool('share', 'Share this doc with a friend', [icon('hands'), A.el('span', { class: 'doc-tool-word', text: 'Share' })], () => A.guestShare.open(root));
    A.guestShare.watch(shareBtn, root);

    // The colour row under the highlight button. It shows only while the button is pressed.
    const colourRow = A.el('div', { class: 'doc-colours', role: 'group', 'aria-label': 'Highlight colour', hidden: true });
    for (const [hex, name] of highlights()) {
      const b = A.el('button', { class: 'doc-swatch', type: 'button', title: name + ' highlight', 'aria-label': name + ' highlight', style: { background: hex } });
      b.addEventListener('click', () => { toggleColours(false); if (handle) handle.cmd.highlight(hex); });
      colourRow.append(b);
    }
    const noHighlight = A.el('button', { class: 'toggle-btn tiny', type: 'button', title: 'Remove the highlight from the selected words' }, 'No highlight');
    noHighlight.addEventListener('click', () => { toggleColours(false); if (handle) handle.cmd.highlight(null); });
    colourRow.append(noHighlight);

    const toolbar = A.el('div', { class: 'doc-toolbar', role: 'toolbar', 'aria-label': 'Document tools' },
      undoBtn, redoBtn, sep(), h1Btn, h2Btn, boldBtn, italicBtn, sep(),
      bulletBtn, taskBtn, tableBtn, imageBtn, drawBtn, hlBtn, commentBtn, sep(),
      colourRow,
      A.el('div', { class: 'doc-tool-end' }, status, shareBtn, exportBtn));
    // A press on a tool keeps the editor's selection: the button does not take the focus.
    toolbar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });

    // The file pickers for pictures: one for new pictures, one for replacing a picture.
    const fileIn = A.el('input', { type: 'file', accept: 'image/*,image/gif,image/webp,video/mp4,video/webm', multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
    const replaceIn = A.el('input', { type: 'file', accept: 'image/*', hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
    // The body is a row: the doc column (toolbar and scroll) and, when the chat is up, the chat's panel beside it.
    // The pages row: the path to the page on show, its sub-pages in order, and + (a new sub-page). renderPages draws it (below).
    const pagesEl = A.el('div', { class: 'doc-pages', role: 'group', 'aria-label': 'Pages of this document' });
    const main = A.el('div', { class: 'doc-main' }, toolbar, pagesEl, scroll);
    const body = A.el('div', { class: 'doc-body' }, main);
    const el = A.el('div', { class: 'view doc-view', dataset: { doc: id, root } }, body, fileIn, replaceIn);

    // ---- the pages row: the path to the page on show, its sub-pages, and + ---------------------------
    // The row has three parts. The path runs from the tab's doc down to the page on show: each step is a button (the tab's doc is
    // labelled Main), except the page on show, which is the last step and is marked. Then the sub-pages of the page on show, as
    // chips. Then + (a new sub-page of the page on show, off at the deepest level). A step or a chip swaps the page in this tab
    // through the tab (tabs.js T.setPage), which keeps the page in its entry. A sub-page's chip has a ⋯ button with Rename, Move to...
    // and Delete. A top-level doc's step has a ⋯ with Move to... (Delete is the drawer's trash).
    const addPageBtn = A.el('button', { class: 'doc-page-add', type: 'button', title: 'New sub-page', 'aria-label': 'New sub-page' }, A.icon('plus', 16));
    addPageBtn.addEventListener('click', () => newPageDialog(id));

    // A blue dot after a page's name when a reply in that page, or in a sub-page under it, is unread (unread.js). Drawn only then.
    function unreadDot(pageId) {
      return A.unread.docHasUnread(pageId) ? A.el('i', { class: 'unread-page-dot', title: 'Unread messages', 'aria-hidden': 'true' }) : null;
    }

    // One chip for a sub-page of the page on show: its name (the button that shows the page), and its ⋯ button.
    function pageChip(pageId, label) {
      const name = A.el('button', { class: 'doc-page-name', type: 'button', title: label, text: label });
      name.addEventListener('click', () => tabApi.setPage(root, pageId));
      const more = A.el('button', { class: 'doc-page-more', type: 'button', title: 'Sub-page menu', 'aria-label': `Menu for ${label}`, text: '⋯' });
      more.addEventListener('click', () => pageMenu(pageId, more));
      return A.el('div', { class: 'doc-page-chip', dataset: { page: pageId } }, name, unreadDot(pageId), more);
    }

    // One step of the path. The tab's doc is labelled Main. A step is a button unless it is the page on show (marked with
    // aria-current) or sits above the tab's doc (only when the doc was moved under another one: then it is just its name). A
    // top-level doc's step has the ⋯ with Move to...
    function crumb(docId, current) {
      const label = docId === root ? 'Main' : A.docs.titleOf(docId);
      const reachable = A.docs.isUnder(docId, root);
      const kids = [];
      if (current || !reachable) {
        kids.push(A.el('span', { class: 'doc-crumb-text', text: label }));
      } else {
        const b = A.el('button', { class: 'doc-crumb-name', type: 'button', title: label, text: label });
        b.addEventListener('click', () => tabApi.setPage(root, docId));
        kids.push(b);
      }
      const dot = unreadDot(docId);
      if (dot) kids.push(dot);
      const sum = A.docs.summary(docId);
      if (sum && !sum.parent) {
        const more = A.el('button', { class: 'doc-page-more doc-crumb-more', type: 'button', title: 'Document menu', 'aria-label': `Menu for ${label}`, text: '⋯' });
        more.addEventListener('click', () => {
          const r = more.getBoundingClientRect();
          const items = [{ act: 'move', label: 'Move to...', onPick: () => A.docs.moveDialog(docId) }];
          const project = A.docs.projectItem(docId, r.left, r.bottom + 6, () => more.focus());
          docMenu(more, project ? items.concat([project]) : items, 'Document menu');
        });
        kids.push(more);
      }
      return A.el('span', { class: 'doc-crumb' + (current ? ' current' : ''), dataset: { page: docId }, 'aria-current': current ? 'page' : undefined }, ...kids);
    }

    // Draws the row again: the path to the page on show, its sub-pages in order, then +. Called when the page changes and when
    // the list changes. A page the list does not have (gone) shows the doc.
    function renderPages() {
      if (closed) return;
      const cur = A.docs.exists(id) ? id : root;
      const path = A.docs.ancestorsOf(cur);
      const steps = path.length ? path : [root];
      const parts = [];
      steps.forEach((d, i) => {
        if (i) parts.push(A.el('span', { class: 'doc-crumb-sep', 'aria-hidden': 'true', text: '›' }));
        parts.push(crumb(d, i === steps.length - 1));
      });
      const nav = A.el('nav', { class: 'doc-crumbs', 'aria-label': 'Path to this page' }, parts);
      const chips = A.docs.subPages(cur).map((d) => pageChip(d.id, d.title || 'Untitled'));
      const full = !A.docs.canAddChild(cur);
      addPageBtn.disabled = full;
      addPageBtn.title = full ? `Sub-pages go ${A.docs.MAX_LEVELS} levels deep at most` : 'New sub-page';
      addPageBtn.setAttribute('aria-label', addPageBtn.title);
      pagesEl.replaceChildren(nav, ...chips, addPageBtn);
    }

    // Opens the menu under a button: the items, and the focus goes back to the button when it closes.
    function docMenu(anchor, items, label) {
      const r = anchor.getBoundingClientRect();
      A.docMenu.show(r.left, r.bottom + 6, items, { label, restore: () => anchor.focus() });
    }

    // The menu of a sub-page's ⋯ button: Rename, Move to... and Delete. Delete asks first (DOC.remove).
    function pageMenu(pageId, anchor) {
      docMenu(anchor, [
        { act: 'rename', label: 'Rename', onPick: () => renamePageDialog(pageId) },
        { act: 'move', label: 'Move to...', onPick: () => A.docs.moveDialog(pageId) },
        { act: 'delete', label: 'Delete', onPick: () => A.docs.remove(pageId) },
      ], 'Sub-page menu');
    }

    // The + dialog: the name of a new sub-page of the page on show (parent). Enter makes it (an empty name is Untitled), and the
    // tab shows it.
    function newPageDialog(parent) {
      const input = A.el('input', { class: 'input', type: 'text', id: 'doc-new-page-title', placeholder: 'Untitled', autocomplete: 'off', 'aria-label': 'Name of the new sub-page' });
      const err = A.el('div', { class: 'form-error hidden' });
      const go = A.el('button', { class: 'btn primary', type: 'submit' }, 'Create');
      const form = A.el('form', { class: 'modal-body', novalidate: true },
        A.field('Name', input),
        A.el('div', { class: 'modal-actions' }, err,
          A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), go));
      const m = A.modal({ title: 'New sub-page', body: form });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        err.classList.add('hidden');
        go.disabled = true;
        try {
          const doc = await A.docs.create(input.value.trim() || 'Untitled', parent);
          m.close();
          tabApi.setPage(root, doc.id);
        } catch (error) {
          err.textContent = error.message;
          err.classList.remove('hidden');
          go.disabled = false;
        }
      });
    }

    // The rename dialog of a sub-page: its name in a box. Enter saves it (an empty name is Untitled).
    function renamePageDialog(pageId) {
      const sum = A.docs.summary(pageId);
      const input = A.el('input', { class: 'input', type: 'text', value: sum ? sum.title || '' : '', placeholder: 'Untitled', autocomplete: 'off', 'aria-label': 'Name of the sub-page' });
      const err = A.el('div', { class: 'form-error hidden' });
      const save = A.el('button', { class: 'btn primary', type: 'submit' }, 'Save');
      const form = A.el('form', { class: 'modal-body', novalidate: true },
        A.field('Name', input),
        A.el('div', { class: 'modal-actions' }, err,
          A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), save));
      const m = A.modal({ title: 'Rename sub-page', body: form });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        err.classList.add('hidden');
        save.disabled = true;
        try {
          await A.docs.rename(pageId, input.value.trim() || 'Untitled');
          m.close();
        } catch (error) {
          err.textContent = error.message;
          err.classList.remove('hidden');
          save.disabled = false;
        }
      });
    }

    // ---- the editor's words -----------------------------------------------------------------------

    // Shows the toolbar state the editor reports: which marks are on, and whether undo and redo can run.
    function onSelection(info) {
      last = info;
      setPressed(boldBtn, info.bold);
      setPressed(italicBtn, info.italic);
      setPressed(h1Btn, info.heading === 1);
      setPressed(h2Btn, info.heading === 2);
      setPressed(bulletBtn, info.bullet);
      setPressed(taskBtn, info.task);
      setPressed(hlBtn, !!info.highlight);
      setPressed(commentBtn, !!info.comment);
      undoBtn.disabled = !info.canUndo;
      redoBtn.disabled = !info.canRedo;
    }

    // Makes the editor once the doc is in. Until then the sheet says it is loading. The editor bundle loads on first use
    // (lazy.js): when it is not in yet, the sheet is made as soon as it is.
    function build() {
      if (handle || !s || closed) return;
      if (!window.AnvilDocEditor) {
        status.textContent = 'Loading the editor…';
        A.docs.loadEditor().then(() => {
          if (!closed && s && !handle) api.onLoad();
        }, () => {
          if (closed) return;
          mount.replaceChildren(A.el('p', { class: 'doc-loading', text: 'The document editor did not load. Open the doc again to retry.' }));
          status.textContent = 'Editor missing';
        });
        return;
      }
      mount.replaceChildren();
      window.AnvilDocEditor.setOwnerLabel(A.owner.label);
      handle = window.AnvilDocEditor.create({
        element: mount,
        blocks: s.blocks,
        comments: s.comments,
        getAssetUrl: (asset) => A.docs.assetUrl(id, asset),
        getVideoUrl: (asset) => A.docs.rawUrl(id, asset),
        // A folder block shows the folder's name and count, and a click opens its gallery.
        getFolder: (folderId) => A.doclinks.folderInfo(id, folderId),
        onFolderOpen: (folder) => A.gallery.open(id, folder),
        onChange: (blocks, ops) => {
          if (s) s.localOps(ops);
          placeThread();
        },
        onSelection,
        onImageAction: (name) => el.classList.toggle('doc-drawing', name === 'draw-start'),
        // A picture opens full size in the viewer: from its corner button, or a second click on it. The viewer shows the
        // picture's marks, and can mark it up when the doc is editable (the marks are saved back into the block). A zoomed
        // view asks for the full-resolution original, when the server has one. An animated picture has neither: it has no
        // marks, and its file is the picture itself, so it keeps moving.
        onImageOpen: (info) => A.viewer.open({
          load: () => A.docs.assetUrl(id, info.asset),
          loadOriginal: info.animated ? null : () => (typeof A.docs.originalUrl === 'function' ? A.docs.originalUrl(id, info.asset) : Promise.resolve(null)),
          caption: info.alt,
          markup: info.markable ? {
            strokes: info.strokes,
            aspect: info.h / info.w,
            onSave: handle && handle.editor.isEditable ? (list) => (handle ? handle.cmd.setStrokes(info.bid, list) : false) : null,
          } : null,
        }),
        onImageFiles: (files, pos) => addPictures(files, pos),
        // A comment on a picture or video: the whole one (pin null), or a pin at a point of it (its own tools, or the menu).
        onPictureComment: (bid, pin) => commentOnPicture(bid, pin),
      });
      sheets.set(id, { insert: insertFolder, refresh: refreshFolderBlocks });
    }

    // Puts a folder block in this doc, after the caret's block; at the end when the caret was never in the sheet.
    function insertFolder(folder) {
      if (!handle || closed) return false;
      handle.cmd.folder(folder.id, !everFocused);
      return true;
    }
    // The folder blocks look their folders up again (a folder was linked or unlinked).
    function refreshFolderBlocks() {
      if (handle && !closed) handle.refreshFolders();
    }

    // Puts the focus back in the editor at once. (The editor's own focus command waits a frame, which is too late for a
    // menu that has just closed and wants the caret back.)
    function focusEditor() {
      if (handle && !closed) handle.editor.view.focus();
    }

    // The top-level block the caret is in, as its id, or null.
    function caretBlock() {
      if (!handle) return null;
      const $from = handle.editor.state.selection.$from;
      return $from.depth >= 1 ? $from.node(1).attrs.bid : null;
    }
    // Puts the caret at the end of a block, so the next insert goes in after that block.
    function caretToEnd(bid) {
      const ed = handle.editor;
      const doc = ed.state.doc;
      let at = -1;
      let size = 0;
      doc.forEach((n, off) => { if (at < 0 && n.attrs.bid === bid) { at = off; size = n.nodeSize; } });
      if (at < 0) return;
      const sel = ed.state.selection.constructor.near(doc.resolve(at + size - 1), -1);
      ed.view.dispatch(ed.state.tr.setSelection(sel));
    }
    // Puts the caret at a document position (a drop point), if it is still in the doc.
    function caretAt(pos) {
      const ed = handle.editor;
      const at = Math.max(1, Math.min(pos, ed.state.doc.content.size - 1));
      try { ed.commands.setTextSelection(at); } catch (err) { /* keep the caret where it is */ }
    }

    // Adds pictures and videos from files (a picker, a paste, or a drop). Each is uploaded, then put in after the current block.
    // A drop passes its position, and the blocks go in there. A video shows an "Uploading video" note until it is in.
    async function addPictures(files, pos) {
      const list = Array.from(files || []);
      const at = id;
      const g = gen;
      const pics = [];
      for (const f of list) {
        if (closed || g !== gen) return;
        try {
          if (String(f.type || '').startsWith('video/')) {
            const note = A.toast('info', 'Uploading video…', 120000);
            try {
              pics.push({ video: true, info: await A.docs.uploadVideo(at, f) });
            } finally {
              note.remove();
            }
          } else {
            pics.push({ video: false, info: await A.docs.uploadPicture(at, f) });
          }
        } catch (err) {
          A.toast('warn', err.message || "Couldn't add that picture.");
        }
        if (closed || g !== gen) return;
      }
      if (closed || g !== gen || !handle || !pics.length) return;
      if (typeof pos === 'number') caretAt(pos);
      // Each one goes in after the same block, so the last goes in first to keep the order the files had.
      const anchor = caretBlock();
      for (const pic of pics.reverse()) {
        if (anchor) caretToEnd(anchor);
        if (pic.video) handle.cmd.video(pic.info);
        else handle.cmd.image(pic.info);
      }
    }

    // Swaps the picture of a block for another file.
    async function replacePicture(bid, file) {
      const at = id;
      const g = gen;
      try {
        const pic = await A.docs.uploadPicture(at, file);
        if (!closed && handle && g === gen) handle.cmd.replaceImage(bid, pic);
      } catch (err) {
        A.toast('warn', err.message || "Couldn't replace that picture.");
      }
    }

    // Add drawing: a blank sketch, a white sheet (the sheet's own colour in the dark theme) at 1600 by 1000, uploaded as an
    // ordinary PNG picture and put in after the block afterBid, or after the caret's block when none is given. It opens in draw mode.
    // The anchor is read before the upload, so the caret moving meanwhile does not change where it goes.
    async function addBlankCanvas(afterBid) {
      if (!handle || closed) return;
      const at = id;
      const g = gen;
      const anchor = afterBid || caretBlock();
      const dark = document.documentElement.dataset.theme === 'dark';
      const plan = A.images.blankCanvasPlan(dark, getComputedStyle(page).backgroundColor);
      let pic;
      try {
        pic = await A.docs.uploadPicture(at, await A.images.blankCanvasFile(plan));
      } catch (err) {
        A.toast('warn', err.message || "Couldn't add the blank canvas.");
        return;
      }
      if (closed || g !== gen || !handle) return;
      handle.cmd.canvas(pic, anchor);
    }

    // The picture button's menu: Upload picture (the file picker, as before) and Add drawing. The menu is keyboard
    // friendly: the button opens it with Enter, the arrow keys move between the two, and Escape gives the focus back.
    function pictureMenu() {
      const r = imageBtn.getBoundingClientRect();
      A.docMenu.show(r.left, r.bottom + 6, [
        { act: 'upload-picture', label: 'Upload picture', onPick: () => fileIn.click() },
        { act: 'blank-canvas', label: 'Add drawing', onPick: () => addBlankCanvas(null) },
      ], { label: 'Picture menu', restore: () => handle && focusEditor() });
    }

    // Copies a picture to the clipboard as an image.
    function copyPicture(bid) {
      handle.cmd.copyImage(bid).then(
        () => A.toast('info', 'Picture copied.'),
        (err) => A.toast('warn', err.message || "Couldn't copy the picture."));
    }

    // The clipboard refused (or is missing): the keys do the same job.
    function pasteRefused() {
      A.toast('info', 'Use Ctrl+V (Ctrl+Shift+V for plain text)');
    }
    // Paste from the menu: a picture is added as a picture, rich text goes in as it is, and anything else as plain text.
    async function pasteRich() {
      const clip = navigator.clipboard;
      if (!clip || typeof clip.read !== 'function') return pasteRefused();
      let items;
      try {
        items = await clip.read();
      } catch (err) {
        return pasteRefused();
      }
      for (const it of items) {
        const type = it.types.find((t) => t === 'image/png' || t === 'image/jpeg');
        if (type) {
          const blob = await it.getType(type);
          return addPictures([new File([blob], 'pasted-picture', { type })]);
        }
      }
      for (const it of items) {
        if (it.types.includes('text/html')) {
          const html = await (await it.getType('text/html')).text();
          if (handle && !closed) {
            focusEditor();
            handle.editor.commands.insertContent(html);
          }
          return undefined;
        }
      }
      for (const it of items) {
        if (it.types.includes('text/plain')) {
          const text = await (await it.getType('text/plain')).text();
          if (handle && !closed) {
            focusEditor();
            handle.cmd.pastePlain(text);
          }
          return undefined;
        }
      }
      return undefined;
    }
    // Paste as plain text from the menu.
    async function pastePlain() {
      const clip = navigator.clipboard;
      if (!clip || typeof clip.readText !== 'function') return pasteRefused();
      let text;
      try {
        text = await clip.readText();
      } catch (err) {
        return pasteRefused();
      }
      if (handle && !closed) {
        focusEditor();
        handle.cmd.pastePlain(text);
      }
      return undefined;
    }

    // ---- highlights and export ------------------------------------------------------------------------

    // Shows or hides the colour row. Without a value it flips.
    function toggleColours(on) {
      const open = on === undefined ? colourRow.hidden : on;
      colourRow.hidden = !open;
      setPressed(hlBtn, open);
    }

    // The export menu: one item that makes a Wrappit page of the doc.
    function openExport() {
      const r = exportBtn.getBoundingClientRect();
      A.docMenu.show(r.left, r.bottom + 6, [{ act: 'export', label: 'Export to Wrappit page', onPick: () => A.docs.exportPage(id) }],
        { label: 'Export', restore: () => exportBtn.focus() });
    }

    // ---- comments: a dot in the text, and the box it opens ----------------------------------------
    // The box is a card on the sheet. It is made here, and placed under its dot (placeThread).
    const thread = A.el('div', { class: 'doc-thread', hidden: true, role: 'dialog', 'aria-label': 'Comment' });
    page.append(thread);
    // Each comment is a dot in front of its words (the editor draws it). A pointer over a dot opens its box, and a click
    // pins it open until a click outside or Escape. The box is a card on the sheet, placed under its dot. A new comment
    // opens its box as the composer, before it is sent.
    let openCid = null;      // the comment whose box is open, or null
    let pinned = false;      // the box stays open until a click outside (a click on the dot, or a new comment)
    let composingCid = null; // the comment whose box is the composer for a new one (not sent yet)
    let composingAnchor = null; // the place of that composer on a picture or video ({ block, x?, y? }), or null for words
    let wordHere = null;     // the word under the last right-click, when nothing was selected: { from, to }
    let draftReply = '';     // the reply being typed, kept when the box is drawn again
    let boxKey = '';         // what the box last showed; an unchanged box is not drawn again, so the text in it stays
    let focusReply = false;  // the reply box takes the focus when the box is drawn next (after a reply)
    let hoverTimer = null;   // the wait before a box opened by hover closes
    let mouseAt = null;      // where the mouse was last seen on the page: { x, y }
    let stillAt = null;      // where the mouse was when the box last closed, until it moves: a dot there opens nothing

    // The margin dots and the pins of pictures (the editor draws both): a pin is a span.doc-pin, and it is the mark the box goes
    // under when it is there. dotOf is the mark of a comment on screen, if any.
    const DOT_SEL = 'span.doc-dot, span.doc-pin';
    const dotOf = (cid) => mount.querySelector(`span.doc-pin[data-cid="${cid}"]`) || mount.querySelector(`span.doc-dot[data-cid="${cid}"]`);
    // The picture or video block with this id, as the editor has it: { id, node }, or null (a block that is gone, or not a picture).
    function pictureBlock(bid) {
      if (!handle || !bid) return null;
      const b = handle.getBlocks().find((x) => x.id === bid);
      return b && (b.node.type === 'docImage' || b.node.type === 'video') ? b : null;
    }
    // The frame of a picture or video on screen (the box goes under it when its mark is not drawn yet), or null.
    function pictureFrame(bid) {
      const fig = bid ? mount.querySelector(`[data-bid="${bid}"]`) : null;
      return fig ? fig.querySelector('.doc-img-frame, .doc-video-frame') : null;
    }
    // A letter, a figure, an apostrophe or a dash: the parts of a word.
    const WORD_RE = /[\p{L}\p{N}_'’-]/u;

    // The words a comment is on, as the editor has them now: each block's marked words, the blocks joined by a space.
    function anchorText(cid) {
      if (!handle) return '';
      const out = [];
      const walk = (n, acc) => {
        if (n.type === 'text' && (n.marks || []).some((m) => m.type === 'comment' && m.attrs && m.attrs.cid === cid)) acc.push(n.text || '');
        for (const k of n.content || []) walk(k, acc);
      };
      for (const b of handle.getBlocks()) {
        const acc = [];
        walk(b.node, acc);
        if (acc.length) out.push(acc.join(''));
      }
      return out.join(' ').trim();
    }

    // The whole word a point is in, as { from, to } (positions), or null when the point is not in a word.
    function wordAtPoint(pos) {
      const doc = handle.editor.state.doc;
      const $p = doc.resolve(pos);
      if (!$p.parent.isTextblock) return null;
      const start = $p.start();
      const end = $p.end();
      const isWord = (a, b) => WORD_RE.test(doc.textBetween(a, b));
      let from = pos;
      let to = pos;
      while (from > start && isWord(from - 1, from)) from -= 1;
      while (to < end && isWord(to, to + 1)) to += 1;
      return from < to ? { from, to } : null;
    }

    // Opens the box of a comment. pin keeps it open until a click outside; composing makes it the composer for a new one, on
    // the words marked already, or on the picture or video given as anchor ({ block, x?, y? }).
    function openThread(cid, pin, composing, anchor) {
      if (cid !== openCid) {
        draftReply = '';
        boxKey = '';
      }
      pinned = pin || (cid === openCid && pinned);
      openCid = cid;
      composingCid = composing ? cid : null;
      composingAnchor = composing ? anchor || null : null;
      thread.hidden = false;
      renderThread();
      syncDots();
    }

    // Shuts the box. A new comment that was never sent loses its mark, since its words are not a comment after all.
    function closeThread(refocus) {
      if (openCid === null) return;
      const unsent = composingCid;
      openCid = null;
      pinned = false;
      stillAt = mouseAt;
      composingCid = null;
      composingAnchor = null;
      boxKey = '';
      clearTimeout(hoverTimer);
      thread.hidden = true;
      thread.replaceChildren();
      if (unsent && handle) handle.cmd.uncomment(unsent);
      syncDots();
      if (refocus && handle) focusEditor();
    }

    // Puts the box under its dot, or above it when there is no room below, and keeps it inside the sheet.
    function placeThread() {
      if (openCid === null || thread.hidden) return;
      const d = dotOf(openCid) || (composingCid === openCid && composingAnchor ? pictureFrame(composingAnchor.block) : null);
      if (!d) {
        if (composingCid === null) closeThread(false);
        return;
      }
      const sheet = page.getBoundingClientRect();
      const dot = d.getBoundingClientRect();
      const w = thread.offsetWidth;
      const h = thread.offsetHeight;
      const left = Math.max(8, Math.min(dot.left - sheet.left - 6, sheet.width - w - 8));
      let top = dot.bottom - sheet.top + 6;
      if (top + h > sheet.height - 8 && dot.top - sheet.top - h - 6 >= 8) top = dot.top - sheet.top - h - 6;
      thread.style.left = `${left}px`;
      thread.style.top = `${Math.max(8, top)}px`;
    }

    // Marks the dot (or pin) of the open box, so it looks pressed.
    function syncDots() {
      mount.querySelectorAll(DOT_SEL).forEach((d) => d.classList.toggle('open', d.dataset.cid === openCid));
    }

    // Draws the box for the open comment: the composer for a new one, or the comment with its replies and its actions.
    // A box that has not changed is left as it is, so what is typed in it stays where it is.
    function renderThread() {
      if (openCid === null) return;
      const cid = openCid;
      const composing = composingCid === cid;
      const c = s && s.comments[cid];
      if (!composing && !c) {
        closeThread(false);
        return;
      }
      const place = placeOf(cid, composing ? composingAnchor : c && c.anchor, composing);
      const key = JSON.stringify([cid, composing, place.line, c || null]);
      if (key !== boxKey) {
        boxKey = key;
        if (composing) drawComposer(cid, place);
        else drawComment(cid, c, place);
      }
      placeThread();
    }

    // The place of a comment, for its box: the words it is on, else the picture or video (and its pin number), else nothing.
    // line is the sentence the box shows. A new pin's number counts it in after the pins already made.
    function placeOf(cid, anchor, composing) {
      const words = anchorText(cid);
      if (words) return { words, line: words, none: false };
      const pic = anchor ? pictureBlock(anchor.block) : null;
      if (!pic) return { words: '', line: 'Not on any words', none: true };
      const kind = pic.node.type === 'video' ? 'video' : 'picture';
      if (anchor.x === undefined) return { words: '', line: `On the ${kind}`, none: false };
      const comments = (s && s.comments) || {};
      const all = composing ? Object.assign({}, comments, { [cid]: { ts: new Date().toISOString(), anchor } }) : comments;
      // The pin's number is the editor's to count. Without the bundle the box says the picture, and the number comes with it.
      if (!window.AnvilDocEditor) return { words: '', line: `On the ${kind}`, none: false };
      const n = window.AnvilDocEditor.pinNumbers(all).get(cid);
      return { words: '', line: `On pin ${n} of the ${kind}`, none: false };
    }

    // The place of a comment for the box, as a line of text (see placeOf).
    function quoteOf(place) {
      return A.el('div', { class: 'doc-quote' + (place.none ? ' doc-quote-none' : ''), text: place.line });
    }

    // The composer: the words, a text box, and Cancel and Comment.
    function drawComposer(cid, place) {
      const input = A.el('textarea', { class: 'input doc-composer-input', rows: '3', 'aria-label': 'Comment', placeholder: 'Write a comment' });
      const save = A.el('button', { class: 'btn small primary', type: 'button' }, 'Comment');
      const cancel = A.el('button', { class: 'btn small', type: 'button' }, 'Cancel');
      save.addEventListener('click', () => submitNew(cid, input));
      cancel.addEventListener('click', () => closeThread(true));
      input.addEventListener('keydown', (e) => {
        if (A.enterSends(e)) {
          e.preventDefault();
          submitNew(cid, input);
        }
      });
      thread.replaceChildren(
        A.el('div', { class: 'doc-thread-head' }, A.el('span', { class: 'doc-thread-title', text: 'New comment' })),
        quoteOf(place),
        input,
        A.el('div', { class: 'doc-composer-actions' }, cancel, save));
      input.focus({ preventScroll: true });
      // Marking the words ran an editor command that gives the editor focus, and the editor does that on the next frame. That
      // comes after the focus above, so the focus is put on the box again once it has run (or the first keys would go to the text).
      requestAnimationFrame(() => {
        if (input.isConnected && composingCid === cid && document.activeElement !== input) input.focus({ preventScroll: true });
      });
    }

    // Sends a new comment: its record goes out with the next batch, and its box turns into the comment's own box.
    function submitNew(cid, input) {
      const text = input.value.trim();
      if (!text) {
        input.focus();
        return;
      }
      if (!handle || !s) return;
      const anchor = composingAnchor;
      composingCid = null;
      composingAnchor = null;
      boxKey = '';
      s.addComment(cid, text, anchor);
      renderThread();
      syncDots();
    }

    // The box of a saved comment: who and when, its state, the words, the text, the replies, a reply box, and the actions.
    function drawComment(cid, c, place) {
      const pm = c.by === 'pm';
      const close = A.el('button', { class: 'icon-btn doc-thread-close', type: 'button', title: 'Close', 'aria-label': 'Close comment' }, A.icon('x', 14));
      close.addEventListener('click', () => closeThread(true));
      const head = A.el('div', { class: 'doc-thread-head' },
        A.el('span', { class: 'doc-chip' + (pm ? ' pm' : ''), text: pm ? 'PM' : A.owner.label }),
        A.el('span', { class: 'doc-time', text: A.ago(c.ts) }),
        A.el('span', { class: 'doc-state', text: c.resolved ? 'Resolved' : 'Open' }),
        close);
      const replies = (c.replies || []).map((r) => A.el('div', { class: 'doc-reply' },
        A.el('div', { class: 'doc-card-top' },
          A.el('span', { class: 'doc-chip' + (r.by === 'pm' ? ' pm' : ''), text: r.by === 'pm' ? 'PM' : A.owner.label }),
          A.el('span', { class: 'doc-time', text: A.ago(r.ts) })),
        A.el('div', { class: 'doc-comment-text', text: r.text || '' })));

      const replyBox = A.el('textarea', { class: 'input doc-composer-input', rows: '2', 'aria-label': 'Reply', placeholder: 'Reply' });
      replyBox.value = draftReply;
      replyBox.addEventListener('input', () => { draftReply = replyBox.value; });
      const sendReply = () => {
        const text = replyBox.value.trim();
        if (!text) {
          replyBox.focus();
          return;
        }
        if (!s) return;
        draftReply = '';
        focusReply = true;
        s.addReply(cid, text, 'reply-' + A.docs.randomId(8));
      };
      replyBox.addEventListener('keydown', (e) => {
        if (A.enterSends(e)) {
          e.preventDefault();
          sendReply();
        }
      });
      const send = A.el('button', { class: 'btn small primary', type: 'button' }, 'Reply');
      send.addEventListener('click', sendReply);

      const resolve = A.el('button', { class: 'btn small', type: 'button' }, c.resolved ? 'Reopen' : 'Resolve');
      resolve.addEventListener('click', () => { if (s) s.setResolved(cid, !c.resolved); });
      const del = A.el('button', { class: 'btn small quiet', type: 'button' }, 'Delete');
      del.addEventListener('click', () => {
        closeThread(false);
        if (handle) handle.cmd.uncomment(cid);
        if (s) s.deleteComment(cid);
      });

      thread.replaceChildren(...[
        head,
        quoteOf(place),
        A.el('div', { class: 'doc-comment-text', text: c.text || '' }),
        replies.length ? A.el('div', { class: 'doc-replies' }, replies) : null,
        A.el('div', { class: 'doc-reply-form' }, replyBox, A.el('div', { class: 'doc-composer-actions' }, send)),
        A.el('div', { class: 'doc-card-actions' }, resolve, del),
      ].filter(Boolean));
      if (focusReply) {
        focusReply = false;
        replyBox.focus({ preventScroll: true });
      }
    }

    // A dot was pressed (a click, or Enter or Space on it): its box opens pinned, or closes when it is the pinned one.
    function pressDot(cid) {
      if (composingCid === cid) return;
      if (openCid === cid && pinned) closeThread(false);
      else openThread(cid, true, false);
    }

    // Closes a box that a hover opened, after a short wait (the pointer may come back to it in that time).
    function scheduleHoverClose() {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        hoverTimer = null;
        if (!pinned) closeThread(false);
      }, HOVER_CLOSE_MS);
    }
    // Whether a node is a dot or the box (the pointer moving between them keeps the box open).
    const onBox = (node) => !!node && typeof node.closest === 'function' && (!!node.closest(DOT_SEL) || node.closest('.doc-thread') === thread);

    // A mouse over a dot opens its box, unless a pinned box is open. Touch and pen get the click instead.
    // Typing draws the dots again, and the browser then says the mouse came over the new dot even when it never moved. So a
    // box closed with the mouse on its dot (Escape, or a second click) does not open again until the mouse moves.
    function onMouseMove(e) {
      if (e.pointerType !== 'mouse') return;
      mouseAt = { x: e.clientX, y: e.clientY };
      if (stillAt && (stillAt.x !== e.clientX || stillAt.y !== e.clientY)) stillAt = null;
    }
    document.addEventListener('pointermove', onMouseMove, true);
    mount.addEventListener('pointerover', (e) => {
      const d = e.target && e.target.closest ? e.target.closest(DOT_SEL) : null;
      if (!d || e.pointerType !== 'mouse' || pinned || closed) return;
      if (stillAt && stillAt.x === e.clientX && stillAt.y === e.clientY) return;
      clearTimeout(hoverTimer);
      if (d.dataset.cid !== openCid) openThread(d.dataset.cid, false, false);
    });
    mount.addEventListener('pointerout', (e) => {
      const d = e.target && e.target.closest ? e.target.closest(DOT_SEL) : null;
      if (!d || e.pointerType !== 'mouse' || pinned || openCid === null) return;
      if (onBox(e.relatedTarget)) return;
      scheduleHoverClose();
    });
    thread.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') clearTimeout(hoverTimer); });
    thread.addEventListener('pointerout', (e) => {
      if (e.pointerType !== 'mouse' || pinned || openCid === null || onBox(e.relatedTarget)) return;
      scheduleHoverClose();
    });
    // A press on a dot keeps the editor's focus and caret where they were: the dot is not a place to type.
    mount.addEventListener('mousedown', (e) => {
      if (e.target.closest && e.target.closest(DOT_SEL)) e.preventDefault();
    });
    // A click on a dot pins its box (or unpins and closes it), and Enter or Space does the same from the keyboard.
    mount.addEventListener('click', (e) => {
      const d = e.target && e.target.closest ? e.target.closest(DOT_SEL) : null;
      if (!d) return;
      e.preventDefault();
      pressDot(d.dataset.cid);
    });
    mount.addEventListener('keydown', (e) => {
      const d = e.target && e.target.closest ? e.target.closest(DOT_SEL) : null;
      if (!d || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      pressDot(d.dataset.cid);
    });

    // A press outside the box and its dots closes the box. Escape closes it too (an unsent comment is dropped).
    function onOutside(e) {
      if (openCid === null || closed) return;
      if (thread.contains(e.target) || (mount.contains(e.target) && onBox(e.target))) return;
      closeThread(false);
    }
    function onEscape(e) {
      if (e.key !== 'Escape' || openCid === null || closed) return;
      closeThread(true);
    }
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onEscape);

    // Makes a new comment on the selected words (or, when nothing was selected, on the word under the last right-click), or on
    // a picture or video that is selected as a whole, and opens its composer. Gives false when there is nothing to comment on.
    function commentOnSelection(useWord) {
      if (!handle || closed) return false;
      if (handle.editor.state.selection.empty) {
        if (!useWord || !wordHere) return false;
        handle.editor.commands.setTextSelection(wordHere);
      }
      wordHere = null;
      closeThread(false);
      const cid = 'cm-' + A.docs.randomId(6);
      const made = handle.cmd.comment(cid);
      if (!made) return false;
      openThread(cid, true, true, made.bid ? { block: made.bid } : null);
      return true;
    }
    // A new comment on a picture or video: the whole one (pin null), or a pin at pin ({ x, y }, 0 to 1 of the picture). Its
    // composer opens; the picture has no words, so nothing is marked in the text.
    function commentOnPicture(bid, pin) {
      if (!handle || closed || !pictureBlock(bid)) return false;
      wordHere = null;
      closeThread(false);
      const cid = 'cm-' + A.docs.randomId(6);
      openThread(cid, true, true, pin ? { block: bid, x: pin.x, y: pin.y } : { block: bid });
      return true;
    }
    // The toolbar's Comment: on the selected words, or on the picture or video that is selected as a whole.
    function toolbarComment() {
      if (!last || last.empty) {
        A.toast('info', 'Select some words first, then press Comment.');
        return;
      }
      if (!commentOnSelection(false)) A.toast('warn', 'Select the words first, then try again.');
    }

    // ---- the title ------------------------------------------------------------------------------------

    // Makes the title box as tall as its text, so a long title wraps instead of clipping.
    function fitTitle() {
      title.style.height = 'auto';
      title.style.height = title.scrollHeight + 'px';
    }
    // Puts the doc's title in the box, unless the owner is typing in it.
    function syncTitle() {
      if (s && document.activeElement !== title) title.value = s.title || '';
      fitTitle();
    }
    title.addEventListener('input', () => {
      title.value = title.value.replace(/[\r\n]+/g, ' ');
      fitTitle();
      if (s) s.setTitle(title.value);
    });
    // A title is one line: Enter moves on to the text.
    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (handle) focusEditor();
      }
    });
    // The window's size changes the sheet, so the title is fitted again and an open box is placed again.
    const onResize = () => { fitTitle(); placeThread(); };
    window.addEventListener('resize', onResize);
    title.addEventListener('blur', () => { if (s) s.send(); });

    // ---- the menu on the page -------------------------------------------------------------------------

    // The menu items for a point: a picture's or a video's items, the selection's, the clipboard's and the insert ones. Groups
    // are divided by lines, and the groups that do not apply are left out. block is the block under the point (see blockAtPoint)
    // or null; an animated picture has no Draw item, since it cannot be drawn on.
    function menuItems(block) {
      const c = handle.cmd;
      const hasSel = !!last && !last.empty;
      const groups = [];
      if (block && block.type === 'video') {
        groups.push(pictureCommentRows(block));
        groups.push([{ act: 'video-delete', label: 'Delete video', onPick: () => c.deleteBlock(block.bid) }]);
      } else if (block) {
        const picture = block.bid;
        const items = [];
        if (!block.animated) items.push({ act: 'img-draw', label: 'Draw on image', onPick: () => c.drawImage(picture) });
        items.push(
          { act: 'img-copy', label: 'Copy image', onPick: () => copyPicture(picture) },
          { act: 'img-replace', label: 'Replace image…', onPick: () => { replaceTarget = picture; replaceIn.click(); } },
          { act: 'img-delete', label: 'Delete image', onPick: () => c.deleteBlock(picture) });
        groups.push(pictureCommentRows(block), items);
      }
      // The words' rows (highlight, comment on the words) are for text only: a picture has no words to mark.
      if (!block && (hasSel || wordHere)) {
        const rows = [];
        if (hasSel) {
          rows.push({ label: 'Highlight', row: highlights().map(([hex, name]) => ({ act: 'highlight', colour: hex, label: name, onPick: () => c.highlight(hex) })) });
          if (last.highlight) rows.push({ act: 'unhighlight', label: 'Remove highlight', onPick: () => c.highlight(null) });
        }
        rows.push({ act: 'add-comment', label: 'Add comment', onPick: () => commentOnSelection(true) });
        groups.push(rows);
      }
      groups.push([
        { act: 'cut', label: 'Cut', disabled: !hasSel, onPick: () => c.cutSelection() },
        { act: 'copy', label: 'Copy', disabled: !hasSel, onPick: () => c.copySelection() },
        { act: 'paste', label: 'Paste', onPick: pasteRich },
        { act: 'paste-plain', label: 'Paste as plain text', onPick: pastePlain },
        { act: 'select-all', label: 'Select all', onPick: () => c.selectAll() },
      ]);
      groups.push([
        { act: 'insert-image', label: 'Insert picture…', onPick: () => fileIn.click() },
        { act: 'insert-canvas', label: 'Add drawing', onPick: () => addBlankCanvas(block && block.type === 'docImage' ? block.bid : null) },
        { act: 'insert-task', label: 'Checklist', onPick: () => c.task() },
        { act: 'insert-h1', label: 'Heading 1', onPick: () => c.heading(1) },
        { act: 'insert-h2', label: 'Heading 2', onPick: () => c.heading(2) },
        { act: 'insert-h3', label: 'Heading 3', onPick: () => c.heading(3) },
        { act: 'insert-table', label: 'Table (3 by 3)', onPick: () => c.table(3, 3) },
      ]);
      const out = [];
      groups.forEach((g, i) => {
        if (i) out.push({ sep: true });
        out.push(...g);
      });
      return out;
    }

    // The comment rows of a picture or video: a comment on the whole of it, and, when the point is on it, a pin at that spot.
    function pictureCommentRows(block) {
      const rows = [{ act: 'add-comment', label: 'Add comment', onPick: () => commentOnPicture(block.bid, null) }];
      if (block.pin) rows.push({ act: 'add-comment-here', label: 'Add comment here', onPick: () => commentOnPicture(block.bid, block.pin) });
      return rows;
    }

    // Opens the menu at a point. With no selection, the caret moves to the point first (not for a picture or a video).
    function openMenuAt(x, y) {
      if (!handle || closed) return;
      const hit = handle.blockAtPoint(x, y);
      const block = hit && (hit.type === 'docImage' || hit.type === 'video') ? hit : null;
      wordHere = null;
      if (!block && (!last || last.empty)) {
        const pos = handle.editor.view.posAtCoords({ left: x, top: y });
        if (pos) {
          handle.editor.commands.setTextSelection(pos.pos);
          wordHere = wordAtPoint(pos.pos);
        }
      }
      A.docMenu.show(x, y, menuItems(block), { label: 'Document menu', restore: () => handle && focusEditor() });
    }

    // Right-click on the sheet. The title keeps the browser's own menu.
    page.addEventListener('contextmenu', (e) => {
      if (e.target === title || !handle || (e.target.closest && e.target.closest('.doc-thread'))) return;
      e.preventDefault();
      openMenuAt(e.clientX, e.clientY);
    });

    // A finger held still for the long-press time opens the menu. A second finger, or a move, cancels it.
    function cancelPress() {
      clearTimeout(pressTimer);
      pressTimer = null;
      pressAt = null;
    }
    page.addEventListener('touchstart', (e) => {
      cancelPress();
      // A finger that draws on a picture is drawing, not holding: a still finger in the middle of a stroke opens nothing.
      const drawing = e.target.closest && e.target.closest('.doc-img.drawing');
      if (e.touches.length !== 1 || !handle || e.target === title || drawing || (e.target.closest && e.target.closest('.doc-thread'))) return;
      const t = e.touches[0];
      pressAt = { x: t.clientX, y: t.clientY };
      pressTimer = setTimeout(() => {
        pressTimer = null;
        pressAt = null;
        suppress = true;
        openMenuAt(t.clientX, t.clientY);
      }, LONG_PRESS_MS);
    }, { passive: true });
    page.addEventListener('touchmove', (e) => {
      if (!pressAt) return;
      const t = e.touches[0];
      if (!t || e.touches.length !== 1 || Math.hypot(t.clientX - pressAt.x, t.clientY - pressAt.y) > MOVE_SLOP_PX) cancelPress();
    }, { passive: true });
    page.addEventListener('touchend', (e) => {
      cancelPress();
      if (suppress) {
        e.preventDefault();
        setTimeout(() => { suppress = false; }, 400);
      }
    });
    page.addEventListener('touchcancel', cancelPress);
    // The click that follows a long press is not a click.
    page.addEventListener('click', (e) => {
      if (suppress) {
        suppress = false;
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    // ---- wiring ---------------------------------------------------------------------------------------

    fileIn.addEventListener('change', () => {
      addPictures(fileIn.files);
      fileIn.value = '';
    });
    replaceIn.addEventListener('change', () => {
      const file = replaceIn.files && replaceIn.files[0];
      const bid = replaceTarget;
      replaceIn.value = '';
      replaceTarget = null;
      if (file && bid) replacePicture(bid, file);
    });
    // Leaving the editor sends what the owner has typed, so nothing waits for the debounce.
    mount.addEventListener('focusout', () => { if (s) s.send(); });
    mount.addEventListener('focusin', () => { everFocused = true; });


    // What the doc session tells the view: the copy is in, the doc changed, the status words, or the doc was deleted.
    const api = {
      onLoad() {
        if (closed || !s) return;
        if (!handle) build();
        else handle.setBlocks(s.blocks);
        if (!handle) return;
        handle.setComments(s.comments);
        syncTitle();
        renderThread();
        syncDots();
      },
      onRemote(ops, dirty) {
        if (closed || !handle) return;
        handle.applyRemote(ops, { skipIds: Array.from(dirty) });
        placeThread();
      },
      onMeta() {
        if (closed || !s) return;
        if (handle) handle.setComments(s.comments);
        syncTitle();
        renderThread();
        syncDots();
      },
      onStatus(text, offline) {
        status.textContent = text;
        status.classList.toggle('warn', !!offline);
      },
      onGone() {
        title.disabled = true;
        status.textContent = 'Deleted';
      },
    };

    // ---- the page on show ------------------------------------------------------------------------

    // Takes the sheet down: the comment box, the menu, the session and the editor. The tab, its view and the chat stay.
    function dropSheet() {
      closeThread(false);
      A.docMenu.close(false);
      cancelPress();
      clearTimeout(hoverTimer);
      if (sheets.get(id) && sheets.get(id).insert === insertFolder) sheets.delete(id);
      if (s) s.detach(api);
      if (handle) handle.destroy();
      handle = null;
      s = null;
      last = null;
    }
    // Clears the sheet for a page that is about to load: the title, the status and the loading line.
    function resetSheet() {
      title.value = '';
      title.disabled = false;
      fitTitle();
      status.textContent = 'Loading…';
      status.classList.remove('warn');
      mount.replaceChildren(A.el('p', { class: 'doc-loading', text: 'Loading…' }));
    }
    // Puts the page on show in the chat and opens its session (the first attach loads it).
    function attachSheet() {
      if (closed) return;
      // The chat comes first, so the PM view is in place before the doc starts to load. It is scoped to the page on show.
      A.docChat.attach(body, id);
      if (s) return;
      s = A.docs.session(id);
      s.attach(api);
      fitTitle();
    }

    // Shows another page of this doc in the tab (a sub-page, or the doc itself). The sheet is taken down and put up on the new
    // page; the tab, its view and the chat stay. The tab calls this (tabs.js T.setPage) after it has kept the page in its entry.
    function setPage(pageId) {
      if (closed || pageId === id) return;
      dropSheet();
      gen += 1;
      id = pageId;
      el.dataset.doc = id;
      resetSheet();
      renderPages();
      if (active) attachSheet();
    }

    // The pages row is drawn again when the list changes (a sub-page added, renamed or deleted), and when a reply is read or
    // comes in (the unread dots).
    const unsubPages = A.docs.onChange(renderPages);
    const unsubUnread = A.unread.onChange(renderPages);
    renderPages();

    return {
      el,
      setPage,
      activate() {
        if (closed) return;
        active = true;
        renderPages();
        attachSheet();
      },
      deactivate() {
        active = false;
        A.docChat.release(body);
        if (s) s.send();
      },
      update() {},
      destroy() {
        if (closed) return;
        closed = true;
        dropSheet();
        // The chat goes back to the PM tab before this view is taken out of the page.
        A.docChat.release(body);
        window.removeEventListener('resize', onResize);
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onEscape);
        document.removeEventListener('pointermove', onMouseMove, true);
        unsubPages();
        unsubUnread();
      },
    };
  };

  // The Links area's entry points: put a folder block in a doc whose sheet is open (false when it is not), and make the
  // folder blocks of an open sheet look their folders up again.
  A.docView.insertFolder = (docId, folder) => {
    const sheet = sheets.get(docId);
    return sheet ? sheet.insert(folder) : false;
  };
  A.docView.refreshFolders = (docId) => {
    const sheet = sheets.get(docId);
    if (sheet) sheet.refresh();
  };
})(window.A);
