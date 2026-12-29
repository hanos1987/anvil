'use strict';
// Anvil renderer: what the Studio modes share (loaded after studio.js, before a mode's own file). The workspace command runner,
// the workspace's state (GET /api/studio/state, then the studio.state messages), the left pane's History and Commands lists and
// the Media strip (Upload, + Link and the assets, with Edit on a picture that opens it in Image mode).
// The state is kept here even while no mode that uses it is on show, so a mode that is entered finds the latest at once.
(function (A) {
  let st = null;               // the workspace's public state (server/studio/workspace.mjs publicState)
  const listeners = [];
  let commands = null;         // the command list (GET /api/studio/actions), fetched once
  let linkOpen = false;        // the + Link row in the Media strip is open
  let prefix = null;           // the keyed preview path (like /api/studio/view/<key>), for an upload's thumbnail in the browser

  // Runs one workspace command. A refusal shows as a toast; the answer's text comes back (or null).
  async function run(name, input) {
    try {
      const r = await A.post('/api/studio/action', { name, input: input || {} });
      return r && typeof r.result === 'string' ? r.result : '';
    } catch (e) {
      A.toast('error', e.message);
      return null;
    }
  }

  function setState(next) {
    if (!next || typeof next !== 'object') return;
    st = next;
    for (const fn of [...listeners]) fn(st);
  }

  async function loadState() {
    try {
      setState(await A.get('/api/studio/state'));
    } catch (e) {
      A.toast('error', `The Studio workspace did not load: ${e.message}`);
    }
    return st;
  }

  async function loadKey() {
    try {
      const r = await A.get('/api/studio/preview-key');
      prefix = r && typeof r.prefix === 'string' ? r.prefix : null;
    } catch {
      prefix = null;
    }
    return prefix;
  }

  // ---- the left pane's lists --------------------------------------------------------------------------

  function historyRows(panel) {
    if (!st || !st.history.length) return panel.append(A.el('p', { class: 'web-empty', text: 'No changes yet.' }));
    const list = A.el('ol', { class: 'web-history', 'aria-label': 'History' });
    for (const h of st.history.slice().reverse()) {
      list.append(A.el('li', { class: 'web-history-row' },
        A.el('span', { class: 'web-history-label', text: h.label }),
        A.el('span', { class: 'web-history-by', text: `${h.by || 'you'} · ${A.fmtTime ? A.fmtTime(h.at) : ''}` })));
    }
    panel.append(list);
  }

  // isOn: () => true while the mode that asked is still on show (the list is drawn again when the commands have loaded).
  function commandRows(panel, isOn) {
    if (!commands) {
      panel.append(A.el('p', { class: 'web-empty', text: 'Loading…' }));
      A.get('/api/studio/actions').then((r) => {
        commands = Array.isArray(r) ? r : (r && r.actions) || [];
        if (isOn() && A.studio.pane === 'commands') A.studio.refreshLeft();
      }, () => {});
      return;
    }
    panel.append(A.el('p', { class: 'web-cmd-intro', text: 'The PM has each of these as a studio_ tool. Ask for any of them in the chat.' }));
    const list = A.el('ul', { class: 'web-cmds' });
    for (const c of commands) list.append(A.el('li', { class: 'web-cmd', title: c.description }, A.el('code', { text: c.name }), A.el('span', { text: A.firstLine(c.description) })));
    panel.append(list);
  }

  // ---- the Media strip ---------------------------------------------------------------------------------

  // The file name of an upload (its assets/ address), or null for a web address.
  const uploadName = (url) => (/^assets\/[^/]+$/.test(url) ? url.slice(7) : null);
  // An asset dragged from the Media strip carries its id under this type (preview-agent.js reads the same one).
  const DRAG_TYPE = 'application/x-anvil-asset';

  function button(label, attrs, onClick) {
    return A.el('button', { class: 'studio-tool', type: 'button', onclick: onClick, ...attrs }, label);
  }

  function assetTile(a) {
    const file = uploadName(a.url);
    // An uploaded picture shows itself in the browser (through the keyed asset route, which the page's own address serves);
    // anything else, and the desktop app (whose page may not load pictures from the backend), a label.
    const thumb = a.type === 'image' && file && prefix && window.anvil && window.anvil.web
      ? A.el('img', { class: 'web-asset-img', src: `${A.url}${prefix}/asset/${file}`, alt: '', loading: 'lazy', draggable: 'false' })
      : A.el('span', { class: 'web-asset-kind', text: a.type });
    // An uploaded picture can be opened for editing: Image mode (this page switches itself when the command is done, since the
    // server may not know yet that it has left Image mode).
    const open = async () => { if ((await run('image_open', { source: a.id })) !== null) A.studio.setMode('image'); };
    const edit = a.type === 'image' && file
      ? A.el('button', { class: 'web-asset-edit', type: 'button', dataset: { edit: a.id }, title: `Edit ${a.name || a.id} in Image mode`, onclick: open }, 'Edit')
      : null;
    const tile = A.el('div', { class: 'web-asset', draggable: 'true', dataset: { asset: a.id }, title: `${a.name || a.url}\nDrag onto the preview to place it.` },
      thumb,
      A.el('span', { class: 'web-asset-name', text: a.name || a.url }),
      A.el('span', { class: 'web-asset-id', text: a.id + (file ? '' : ' · link') }),
      edit,
      A.el('button', { class: 'web-asset-x', type: 'button', 'aria-label': `Remove ${a.name || a.id}`, title: 'Remove from Media', onclick: () => run('asset_remove', { id: a.id }) }, '×'));
    tile.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(DRAG_TYPE, a.id);
      e.dataTransfer.effectAllowed = 'copy';
    });
    return tile;
  }

  async function uploadFiles(files) {
    for (const f of files) {
      try {
        await A.postRaw(`/api/studio/upload?name=${A.enc(f.name)}`, f, f.type || 'application/octet-stream');
      } catch (e) {
        A.toast('error', `${f.name}: ${e.message}`);
      }
    }
  }

  const KIND_BY_EXT = [[/\.(png|jpe?g|gif|webp|avif|svg)$/i, 'image'], [/\.(mp4|webm|mov|m4v)$/i, 'video'], [/\.(mp3|wav|ogg|m4a|flac)$/i, 'audio'], [/\.(glb|gltf)$/i, 'model']];
  const kindOf = (url) => (KIND_BY_EXT.find(([re]) => re.test(url.split(/[?#]/)[0])) || [null, 'other'])[1];

  // Fills the Media strip's body. The preview key is asked for once (the thumbnails in the browser need it) and the strip is
  // drawn again when it has come.
  function media(body) {
    if (prefix === null && window.anvil && window.anvil.web) loadKey().then((p) => { if (p) A.studio.refreshMedia(); });
    A.clear(body);
    const input = A.el('input', { type: 'file', multiple: true, class: 'hidden', id: 'web-upload-input' });
    input.addEventListener('change', () => { uploadFiles([...input.files]); input.value = ''; });
    const bar = A.el('div', { class: 'web-media-bar' },
      button('Upload', { id: 'web-upload' }, () => input.click()),
      button('+ Link', { id: 'web-link', 'aria-expanded': linkOpen ? 'true' : 'false' }, () => { linkOpen = !linkOpen; A.studio.refreshMedia(); }),
      input);
    body.append(bar);
    if (linkOpen) {
      const url = A.el('input', { class: 'input web-link-url', type: 'url', placeholder: 'https://… a picture, video or sound on the web', 'aria-label': 'Web address' });
      const add = async () => {
        const v = url.value.trim();
        if (!v) return;
        if ((await run('asset_add_url', { url: v, type: kindOf(v) })) !== null) { linkOpen = false; A.studio.refreshMedia(); }
      };
      url.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
      body.append(A.el('div', { class: 'web-link-row' }, url, button('Add', { id: 'web-link-add' }, add)));
      setTimeout(() => url.focus(), 0);
    }
    const assets = st ? st.assets : [];
    const row = A.el('div', { class: 'web-assets', role: 'list', 'aria-label': 'Media' });
    if (!assets.length) row.append(A.el('p', { class: 'web-empty', text: 'Nothing here yet. Upload a file, or add a link to a picture or video on the web.' }));
    for (const a of assets) row.append(assetTile(a));
    body.append(row);
  }

  A.studioCommon = {
    run,
    loadState,
    loadKey,
    get state() { return st; },
    // Calls fn(state) at every studio.state message and when the state is loaded.
    onState(fn) { listeners.push(fn); },
    historyRows,
    commandRows,
    media,
  };
  A.on('studio.state', setState);
})(window.A);
