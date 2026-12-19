'use strict';
// Anvil renderer: the Links and images area at the top of a doc's chat (docchat.js). For the doc in view it shows what the
// chat has brought in: the pictures sent in its messages, the links in them, and the folders the owner linked to the doc. A
// picture opens full size, a link opens in the browser (a new tab on the web), and a folder opens the gallery (gallery.js).
// Each folder also has an Insert in doc button, which puts a folder block in the doc's sheet (docview.js), and on the
// desktop app an Open in Files button. The group of folders ends with the form that links a new one; the server's answer
// to a bad path is shown in the form. The area's open or closed state is kept for this viewer.
// The lists come from GET /api/docs/<id>/links, fetched when the chat attaches to the doc and again when a tagged entry
// arrives (docchat.js calls refresh). Loaded before docchat.js.
(function (A) {
  const SHOW_LINKS = 5;        // links shown before "Show all"

  let section, toggle, countText, body, status, imagesBox, linksBox, linksMore, foldersBox, addForm, addPath, addLabel, addBtn, addErr;
  let docId = null;            // the doc the area shows, or null (the area is hidden)
  let data = null;             // { images, links, folders } as the server last sent them for docId; null while loading
  let seq = 0;                 // counts the fetches, so an answer that comes late is dropped
  let showAllLinks = false;    // the Links group shows every link (not kept)

  // The last part of a path, for a folder with no label: "/home/you/Pictures/trip" -> "trip".
  const lastName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

  // Makes the sheet's folder blocks look their folders up again, after a folder is linked or unlinked (docview.js).
  const refreshBlocks = (id) => { if (A.docView && typeof A.docView.refreshFolders === 'function') A.docView.refreshFolders(id); };

  // A group of the area: its title, then its content.
  const group = (title, ...kids) => A.el('div', { class: 'dl-group' }, A.el('div', { class: 'dl-title', text: title }), ...kids);

  // Puts the area's open or closed state on the screen and keeps it for this viewer.
  function setOpen(on) {
    A.local.set('docChat.linksOpen', on);
    body.classList.toggle('hidden', !on);
    section.classList.toggle('closed', !on);
    toggle.setAttribute('aria-expanded', on ? 'true' : 'false');
  }

  // Makes the area once: the head (a toggle with the counts), the body with the three groups, and the form that links a folder.
  function build() {
    toggle = A.el('button', { class: 'doclinks-head', type: 'button', 'aria-controls': 'doclinks-body' },
      A.icon('chevron', 14), A.el('span', { class: 'doclinks-title', text: 'Links and images' }));
    countText = A.el('span', { class: 'doclinks-count' });
    toggle.append(countText);
    toggle.addEventListener('click', () => setOpen(body.classList.contains('hidden')));

    status = A.el('p', { class: 'dl-status hidden' });
    imagesBox = A.el('div', { class: 'dl-thumbs' });
    linksBox = A.el('ul', { class: 'dl-links' });
    linksMore = A.el('button', { class: 'btn small dl-more hidden', type: 'button' });
    linksMore.addEventListener('click', () => { showAllLinks = !showAllLinks; renderLinks(); });
    foldersBox = A.el('div', { class: 'dl-folders' });

    addPath = A.el('input', { class: 'input dl-path', type: 'text', placeholder: '/home/you/Documents/...', 'aria-label': 'Full path of the folder',
      autocomplete: 'off', spellcheck: 'false' });
    addLabel = A.el('input', { class: 'input dl-label', type: 'text', placeholder: 'Name (optional)', 'aria-label': 'Name for the folder, optional',
      autocomplete: 'off' });
    addBtn = A.el('button', { class: 'btn small primary', type: 'submit' }, 'Add');
    addErr = A.el('p', { class: 'dl-err hidden', role: 'alert' });
    addForm = A.el('form', { class: 'dl-add', 'aria-label': 'Link a folder' },
      A.el('div', { class: 'dl-add-row' }, addPath, addLabel, addBtn), addErr);
    addForm.addEventListener('submit', (e) => { e.preventDefault(); addFolder(); });

    body = A.el('div', { class: 'doclinks-body', id: 'doclinks-body' }, status,
      group('Images', imagesBox),
      group('Links', linksBox, linksMore),
      group('Folders', foldersBox, addForm));
    section = A.el('section', { class: 'doclinks hidden', 'aria-label': 'Links and images' }, toggle, body);
    setOpen(A.local.get('docChat.linksOpen', true) !== false);
    return section;
  }

  // Draws the three groups from data (or the loading line while data is null).
  function paint() {
    if (!section) return;
    const loading = !data;
    status.textContent = loading ? 'Loading...' : '';
    status.classList.toggle('hidden', !loading);
    const d = data || { images: [], links: [], folders: [] };
    const parts = [];
    if (d.images.length) parts.push(`${d.images.length} picture${d.images.length === 1 ? '' : 's'}`);
    if (d.links.length) parts.push(`${d.links.length} link${d.links.length === 1 ? '' : 's'}`);
    if (d.folders.length) parts.push(`${d.folders.length} folder${d.folders.length === 1 ? '' : 's'}`);
    countText.textContent = parts.join(' · ');
    renderImages();
    renderLinks();
    renderFolders();
  }

  // ---- pictures ----------------------------------------------------------------------------------
  // A small thumbnail of a picture; a tap opens it full size (A.images.open). A picture the server no longer has says so.
  function thumb(id) {
    const btn = A.el('button', { class: 'dl-thumb', type: 'button', title: 'Open the picture', 'aria-label': 'Open the picture' });
    btn.addEventListener('click', () => A.images.open(id));
    A.images.thumb(id).then((url) => {
      if (url === null) { btn.classList.add('gone'); btn.append(A.el('span', { class: 'dl-thumb-note', text: 'Gone' })); return; }
      btn.append(A.el('img', { src: url, alt: 'Picture' }));
    }, () => {
      btn.classList.add('failed');
      btn.append(A.el('span', { class: 'dl-thumb-note', text: "Couldn't load" }));
    });
    return btn;
  }
  function renderImages() {
    A.clear(imagesBox);
    if (!data || !data.images.length) { imagesBox.append(A.el('p', { class: 'dl-empty', text: 'No pictures yet.' })); return; }
    for (const p of data.images) imagesBox.append(thumb(p.id));
  }

  // ---- links -------------------------------------------------------------------------------------
  // A link opens in the browser: a new tab on the web, the system browser on the desktop. Only web addresses are links.
  function linkItem(url) {
    const text = String(url);
    const li = A.el('li', { class: 'dl-link-item' });
    if (/^https?:\/\//i.test(text)) li.append(A.el('a', { class: 'dl-link', href: text, target: '_blank', rel: 'noopener noreferrer', title: text, text }));
    else li.append(A.el('span', { class: 'dl-link-text', title: text, text }));
    return li;
  }
  function renderLinks() {
    A.clear(linksBox);
    const items = data ? data.links : [];
    const shown = showAllLinks ? items : items.slice(0, SHOW_LINKS);
    for (const l of shown) linksBox.append(linkItem(l.url));
    if (!items.length) linksBox.append(A.el('li', { class: 'dl-empty', text: 'No links yet.' }));
    const more = items.length > SHOW_LINKS;
    linksMore.classList.toggle('hidden', !more);
    linksMore.textContent = showAllLinks ? 'Show fewer' : `Show all ${items.length}`;
    linksMore.setAttribute('aria-expanded', showAllLinks ? 'true' : 'false');
  }

  // ---- folders -----------------------------------------------------------------------------------
  // A folder row: a button with its label and path (a tap opens the gallery), an Insert in doc button, then on the desktop
  // app an Open in Files button, and an unlink button.
  function folderRow(f) {
    const name = f.label || lastName(f.path);
    const open = A.el('button', { class: 'dl-folder-open', type: 'button', title: 'Open the pictures in this folder' },
      A.icon('folder', 18),
      A.el('span', { class: 'dl-folder-text' }, A.el('span', { class: 'dl-folder-name', text: name }), A.el('span', { class: 'dl-folder-path', text: f.path })));
    open.addEventListener('click', () => { if (docId) A.gallery.open(docId, f); });
    const kids = [open];
    const put = A.el('button', { class: 'btn small dl-folder-put', type: 'button', title: 'Put a block for this folder in the doc', 'aria-label': 'Insert ' + name + ' in doc' }, 'Insert in doc');
    put.addEventListener('click', () => insertFolder(f));
    kids.push(put);
    if (window.anvil && typeof window.anvil.openPath === 'function') {
      const files = A.el('button', { class: 'icon-btn dl-folder-files', type: 'button', title: 'Open in Files', 'aria-label': 'Open ' + name + ' in Files' },
        A.icon('popout', 16));
      files.addEventListener('click', async () => {
        const err = await window.anvil.openPath(f.path);
        if (err) A.toast('error', "Couldn't open that folder. " + err);
      });
      kids.push(files);
    }
    const rm = A.el('button', { class: 'icon-btn dl-folder-rm', type: 'button', title: 'Unlink this folder', 'aria-label': 'Unlink ' + name }, A.icon('x', 16));
    rm.addEventListener('click', () => removeFolder(f));
    kids.push(rm);
    return A.el('div', { class: 'dl-folder' }, ...kids);
  }
  function renderFolders() {
    A.clear(foldersBox);
    const items = data ? data.folders : [];
    if (!items.length) foldersBox.append(A.el('p', { class: 'dl-empty', text: 'No folders linked yet. Add one below.' }));
    for (const f of items) foldersBox.append(folderRow(f));
  }

  // Puts a folder block in the doc in view: after the caret's block, or at the end when the caret was never in the sheet.
  // The block is saved like any edit the owner makes (docview.js puts it through the editor).
  function insertFolder(f) {
    const id = docId;
    if (!id) return;
    const done = !!(A.docView && typeof A.docView.insertFolder === 'function') && A.docView.insertFolder(id, f);
    if (done) A.toast('info', 'Added the folder to the doc.');
    else A.toast('warn', 'Open the doc first, then insert the folder.');
  }

  // Unlinks a folder (the files stay where they are). The row goes at once; a failure is a toast.
  async function removeFolder(f) {
    const id = docId;
    if (!id) return;
    try {
      await A.del(`/api/docs/${A.enc(id)}/folders/${A.enc(f.id)}`);
    } catch (err) {
      A.toast('error', "Couldn't unlink that folder. " + err.message);
      return;
    }
    refreshBlocks(id);
    if (id !== docId || !data) return;
    data.folders = data.folders.filter((x) => x.id !== f.id);
    renderFolders();
  }

  // Links a folder to the doc. The server's message for a bad path is shown in the form, and the typed path stays.
  function showErr(text) {
    addErr.textContent = text;
    addErr.classList.toggle('hidden', !text);
  }
  async function addFolder() {
    const id = docId;
    const path = addPath.value.trim();
    const label = addLabel.value.trim();
    if (!id) return;
    if (!path) { showErr('Type the full path of a folder, starting with /.'); addPath.focus(); return; }
    addBtn.disabled = true;
    try {
      const folder = await A.post(`/api/docs/${A.enc(id)}/folders`, label ? { path, label } : { path });
      if (id !== docId) return;
      addPath.value = '';
      addLabel.value = '';
      showErr('');
      if (data) data.folders = data.folders.concat([folder]);
      renderFolders();
      refreshBlocks(id);
    } catch (err) {
      if (id === docId) { showErr(err.message); addPath.focus(); }
    } finally {
      addBtn.disabled = false;
    }
  }

  // ---- fetching ----------------------------------------------------------------------------------
  // Fetches the doc's links area. An answer for a doc that is no longer in view, or an older fetch, is dropped.
  async function load() {
    const id = docId;
    if (!id) return;
    const mine = ++seq;
    try {
      const r = await A.get(`/api/docs/${A.enc(id)}/links`);
      if (mine !== seq || id !== docId) return;
      data = { images: r.images || [], links: r.links || [], folders: r.folders || [] };
      status.textContent = '';
      paint();
    } catch {
      if (mine !== seq || id !== docId) return;
      status.textContent = "Couldn't load the links and images. They show again when you open the chat next.";
      status.classList.remove('hidden');
    }
  }

  A.doclinks = {
    // The area, for docchat.js to put in the chat above the PM view. It stays hidden until a doc is set.
    build,

    // A folder block's folder in a doc: { id, label, path, count }, count being its pictures (null when they cannot be
    // listed), or null when the doc no longer has the folder. The sheet calls this for each folder block (docview.js).
    async folderInfo(docId, fid) {
      const r = await A.get(`/api/docs/${A.enc(docId)}/links`);
      const f = (r.folders || []).find((x) => x.id === fid);
      if (!f) return null;
      let count = null;
      try {
        count = ((await A.get(`/api/docs/${A.enc(docId)}/folders/${A.enc(fid)}/images`)).images || []).length;
      } catch (err) {
        count = null;
      }
      return { id: f.id, label: f.label, path: f.path, count };
    },

    // Shows the area for a doc (its lists are fetched), or hides it for null.
    setDoc(id) {
      docId = id || null;
      data = null;
      showAllLinks = false;
      if (!section) return;
      section.classList.toggle('hidden', !docId);
      addErr.classList.add('hidden');
      paint();
      if (docId) load();
    },

    // Fetches the lists again for the doc in view (after a tagged entry arrives).
    refresh() {
      if (docId) load();
    },
  };
})(window.A);
