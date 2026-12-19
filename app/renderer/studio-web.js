'use strict';
// Anvil renderer: Studio's Web mode (registered with studio.js). The toolbar has the cursor tools (Select, Interact, Text), the
// preview widths (Desktop, Tablet, Phone), Undo, Redo and Export. The center has three views: Preview (the page in a sandboxed
// frame), Flow (the page's flow as boxes and arrows) and Code (the page's HTML, to edit and Apply). The left pane shows the page
// outline (a click selects), the history and the command list; the Media strip (studio-common.js) shows the workspace's assets,
// with Upload and + Link, and an asset dragged onto the preview is placed there.
// The workspace lives on the server (server/studio): every change here is a command sent to POST /api/studio/action, the same
// commands the PM's studio_* tools run, and the server pushes the new state to every page (studio.state on the websocket).
// The preview frame:
// - sandbox="allow-scripts" and nothing else, so the page runs in its own opaque origin and can't reach Anvil or its token.
// - Its address is the keyed preview route (GET /api/studio/preview-key gives it; no token in it), with ?rev= so a change
//   reloads it.
// - Its messages (preview-agent.js) are taken only from the frame's own window, and what is sent to it is the tool, the
//   selected id and a scroll spot, never a secret.
(function (A) {
  const DEVICES = [
    { id: 'desktop', name: 'Desktop', width: null },
    { id: 'tablet', name: 'Tablet', width: 768 },
    { id: 'phone', name: 'Phone', width: 390 },
  ];
  const TOOL_NAMES = { select: 'Select', interact: 'Interact', text: 'Text' };

  let st = null;          // the workspace's public state (server/studio/workspace.mjs publicState)
  let prefix = null;      // the keyed preview path, like /api/studio/view/<key>
  let on = false;         // Web mode is on show
  let view = 'preview';   // the center's view: preview, flow or code
  let device = A.local.get('studio.web.device', 'desktop');
  let loadedSrc = '';     // the address the frame was last given
  let scrollY = 0;        // where the preview was scrolled, handed back after a reload
  let codeDirty = false;  // the Code view's text was changed and not applied
  const els = {};

  // ---- talking to the server -------------------------------------------------------------------

  // Runs one workspace command (studio-common.js): a refusal shows as a toast, and the answer's text comes back (or null).
  const run = (name, input) => A.studioCommon.run(name, input);

  async function loadState() {
    setState(await A.studioCommon.loadState());
  }

  async function loadKey() {
    try {
      const r = await A.get('/api/studio/preview-key');
      prefix = r && typeof r.prefix === 'string' ? r.prefix : null;
    } catch {
      prefix = null;
    }
    paintFrame();
    // The uploads' pictures in Media load from the keyed address too.
    if (on) A.studio.refreshMedia();
  }

  // ---- the toolbar ---------------------------------------------------------------------------------

  function button(label, attrs, onClick) {
    return A.el('button', { class: 'studio-tool', type: 'button', onclick: onClick, ...attrs }, label);
  }

  function buildTools() {
    const tools = A.$('#studio-tools');
    A.clear(tools);
    const group = (label, ...kids) => A.el('div', { class: 'studio-tool-group', role: 'group', 'aria-label': label }, ...kids);
    tools.append(
      group('Cursor', ...Object.entries(TOOL_NAMES).map(([id, name]) => button(name, { dataset: { tool: id }, 'aria-pressed': 'false' }, () => run('set_tool', { tool: id })))),
      group('Preview width', ...DEVICES.map((d) => button(d.name, { dataset: { device: d.id }, 'aria-pressed': 'false' }, () => setDevice(d.id)))),
      group('History', button('Undo', { id: 'web-undo' }, () => run('undo')), button('Redo', { id: 'web-redo' }, () => run('redo'))),
      group('Export', button('Export', { id: 'web-export', title: 'Download the page as index.html' }, exportPage)),
    );
    paintTools();
  }

  function paintTools() {
    const tools = A.$('#studio-tools');
    for (const b of tools.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', st && st.tool === b.dataset.tool ? 'true' : 'false');
    for (const b of tools.querySelectorAll('[data-device]')) b.setAttribute('aria-pressed', device === b.dataset.device ? 'true' : 'false');
    const undo = A.$('#web-undo');
    const redo = A.$('#web-redo');
    if (undo) undo.disabled = !(st && st.canUndo);
    if (redo) redo.disabled = !(st && st.canRedo);
  }

  function setDevice(id) {
    device = id;
    A.local.set('studio.web.device', id);
    const d = DEVICES.find((x) => x.id === id) || DEVICES[0];
    els.stage.style.width = d.width ? d.width + 'px' : '';
    els.stage.dataset.device = d.id;
    paintTools();
  }

  // The page with Anvil's ids taken out, as a download called index.html. Assets stay as assets/<file> addresses.
  async function exportPage() {
    try {
      const html = await A.get('/api/studio/export');
      const url = URL.createObjectURL(new Blob([String(html)], { type: 'text/html' }));
      const a = A.el('a', { href: url, download: 'index.html' });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      A.toast('error', `Export failed: ${e.message}`);
    }
  }

  // ---- the center: Preview, Flow and Code ----------------------------------------------------------

  function setView(id) {
    view = id;
    for (const t of els.tabs) t.setAttribute('aria-selected', t.dataset.view === id ? 'true' : 'false');
    els.preview.classList.toggle('hidden', id !== 'preview');
    els.flow.classList.toggle('hidden', id !== 'flow');
    els.code.classList.toggle('hidden', id !== 'code');
    if (id === 'flow') paintFlow();
    if (id === 'code' && !codeDirty) loadCode();
  }

  // The frame's address follows the key and the workspace's revision; a new address reloads it. The scroll spot is kept.
  function paintFrame() {
    if (!on || !prefix || !st) return;
    const src = `${A.url}${prefix}/preview?rev=${st.rev}`;
    if (src === loadedSrc) return;
    loadedSrc = src;
    els.frame.src = src;
  }

  // Sends one message to the preview. Its origin is opaque (the sandbox), so the target can only be '*'; nothing secret is sent.
  function tell(msg) {
    const w = els.frame.contentWindow;
    if (w) w.postMessage({ source: 'anvil-studio', ...msg }, '*');
  }

  // Messages from the preview agent. Only the frame's own window counts: anything else posting here is ignored.
  function onMessage(e) {
    if (!els.frame || e.source !== els.frame.contentWindow) return;
    const m = e.data;
    if (!m || typeof m !== 'object' || m.source !== 'anvil-preview') return;
    if (m.type === 'ready') {
      tell({ type: 'tool', tool: st ? st.tool : 'select' });
      if (st && st.selected) tell({ type: 'select', id: st.selected });
      if (scrollY) tell({ type: 'scrollTo', y: scrollY });
    } else if (m.type === 'scroll' && Number.isFinite(m.y)) scrollY = m.y;
    else if (m.type === 'pick' && typeof m.id === 'string') run('web_select', { id: m.id });
    else if (m.type === 'text' && typeof m.id === 'string' && typeof m.text === 'string') run('web_set_text', { id: m.id, text: m.text });
    else if (m.type === 'drop' && typeof m.assetId === 'string' && typeof m.id === 'string') run('asset_place', { asset_id: m.assetId, target_id: m.id });
    else if (m.type === 'notice' && typeof m.text === 'string') A.toast('info', m.text.slice(0, 200));
  }

  // The bar over the preview naming the selected element, with Clear.
  function paintSelection() {
    const info = st && st.selectedInfo;
    els.selbar.classList.toggle('hidden', !info);
    els.selText.textContent = info ? `${info.tag} · ${info.id}${info.text ? ` · "${info.text.slice(0, 80)}"` : ''}` : '';
  }

  // The flow: one box per step, placed where the workspace keeps it, with an arrow for each link.
  function paintFlow() {
    if (!st || view !== 'flow') return;
    const { boxes, links } = st.flow;
    A.clear(els.flowBoxes);
    A.clear(els.flowSvg);
    if (!boxes.length) {
      els.flowBoxes.append(A.el('p', { class: 'web-empty', text: 'No flow yet. Ask the PM to sketch the page\'s flow, or add boxes with studio_flow_add_box.' }));
      return;
    }
    const W = 180, H = 70;
    const at = new Map(boxes.map((b) => [b.id, b]));
    let maxX = 0, maxY = 0;
    for (const b of boxes) {
      maxX = Math.max(maxX, b.x + W);
      maxY = Math.max(maxY, b.y + H);
      els.flowBoxes.append(A.el('div', { class: 'web-flow-box', dataset: { box: b.id }, style: { left: b.x + 'px', top: b.y + 'px', width: W + 'px' } },
        A.el('div', { class: 'web-flow-title', text: b.title }),
        b.kind ? A.el('div', { class: 'web-flow-kind', text: b.kind }) : null,
        b.notes ? A.el('div', { class: 'web-flow-notes', text: b.notes }) : null));
    }
    const ns = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      return n;
    };
    els.flowSvg.setAttribute('width', maxX + 40);
    els.flowSvg.setAttribute('height', maxY + 40);
    const marker = svgEl('marker', { id: 'web-flow-arrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' });
    marker.append(svgEl('path', { d: 'M0,0 L10,5 L0,10 z', class: 'web-flow-head' }));
    const defs = svgEl('defs', {});
    defs.append(marker);
    els.flowSvg.append(defs);
    for (const l of links) {
      const a = at.get(l.from), b = at.get(l.to);
      if (!a || !b) continue;
      els.flowSvg.append(svgEl('line', { x1: a.x + W, y1: a.y + H / 2, x2: b.x, y2: b.y + H / 2, class: 'web-flow-link', 'marker-end': 'url(#web-flow-arrow)' }));
    }
  }

  // The Code view: the page as it would be exported. Apply replaces the whole page (one step, so Undo brings the old one back).
  async function loadCode() {
    try {
      els.codeText.value = String(await A.get('/api/studio/export'));
      codeDirty = false;
    } catch (e) {
      A.toast('error', `The page's code did not load: ${e.message}`);
    }
  }

  async function applyCode() {
    const html = els.codeText.value;
    if (!html.trim()) return A.toast('warn', 'The page is empty. Undo is there if you need the old one.');
    if ((await run('web_replace_page', { html })) !== null) codeDirty = false;
  }

  // ---- the left pane: Page outline, History, Commands -------------------------------------------------

  // The outline's lines ("  [e5] <h1> "Title"") as rows, indented by depth. A click selects the element.
  function outlineRows(panel) {
    const list = A.el('div', { class: 'web-outline', role: 'list', 'aria-label': 'Page outline' });
    for (const line of String(st.outline || '').split('\n')) {
      const m = /^( *)\[(e\d+)\] (.*)$/.exec(line);
      if (!m) {
        if (line.trim()) list.append(A.el('div', { class: 'web-outline-more', text: line.trim() }));
        continue;
      }
      const depth = m[1].length / 2;
      const row = A.el('button', {
        class: 'web-outline-row' + (st.selected === m[2] ? ' selected' : ''), type: 'button', role: 'listitem',
        dataset: { id: m[2] }, style: { paddingLeft: 6 + depth * 12 + 'px' }, title: m[3],
        onclick: () => run('web_select', { id: m[2] }).then(() => tell({ type: 'select', id: m[2], scroll: true })),
      }, A.el('span', { class: 'web-outline-text', text: m[3] }));
      list.append(row);
    }
    panel.append(list);
  }

  function left(pane, panel) {
    A.clear(panel);
    if (!st) return panel.append(A.el('p', { class: 'web-empty', text: 'Loading…' }));
    if (pane === 'history') A.studioCommon.historyRows(panel);
    else if (pane === 'commands') A.studioCommon.commandRows(panel, () => on);
    else outlineRows(panel);
  }

  // ---- state ----------------------------------------------------------------------------------------

  function setState(next) {
    if (!next || typeof next !== 'object') return;
    const prevSel = st && st.selected;
    const prevTool = st && st.tool;
    const prevAssets = st && JSON.stringify(st.assets);
    st = next;
    if (!on) return;
    paintTools();
    paintSelection();
    paintFrame();
    if (st.tool !== prevTool) tell({ type: 'tool', tool: st.tool });
    if (st.selected !== prevSel) {
      tell({ type: 'select', id: st.selected || '' });
      A.tabs.reportView();
    }
    A.studio.refreshLeft();
    if (JSON.stringify(st.assets) !== prevAssets) A.studio.refreshMedia();
    paintFlow();
    if (view === 'code' && !codeDirty) loadCode();
  }

  // The element the owner is pointing at, for the PM: one line, "[e5] <h1> "Title"".
  function selected() {
    const info = st && st.selectedInfo;
    if (!info) return '';
    const text = String(info.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return `[${info.id}] <${info.tag}>${text ? ` "${text}"` : ''}`.slice(0, 160);
  }

  function init() {
    els.work = A.$('#web-work');
    els.frame = A.$('#studio-frame');
    els.stage = A.$('#web-stage');
    els.preview = A.$('#web-preview');
    els.flow = A.$('#web-flow');
    els.flowBoxes = A.$('#web-flow-boxes');
    els.flowSvg = A.$('#web-flow-svg');
    els.code = A.$('#web-code');
    els.codeText = A.$('#web-code-text');
    els.selbar = A.$('#web-selbar');
    els.selText = A.$('#web-sel-text');
    els.tabs = [...document.querySelectorAll('#web-work .web-tab')];
    for (const t of els.tabs) t.addEventListener('click', () => setView(t.dataset.view));
    A.$('#web-sel-clear').addEventListener('click', () => run('web_select', { id: '' }));
    A.$('#web-code-apply').addEventListener('click', applyCode);
    A.$('#web-code-reload').addEventListener('click', () => { codeDirty = false; loadCode(); });
    els.codeText.addEventListener('input', () => { codeDirty = true; });
    window.addEventListener('message', onMessage);
    A.on('studio.state', setState);
    A.on('studio.key', () => { if (on) loadKey(); else prefix = null; });
    // After a reconnect the state may have moved on while the socket was down.
    A.on('snapshot', () => { if (on) loadState(); });
  }

  A.studio.register('web', {
    enter() {
      if (!els.work) init();
      on = true;
      els.work.classList.remove('hidden');
      buildTools();
      setDevice(device);
      setView(view);
      paintSelection();
      loadState().then(() => (prefix ? paintFrame() : loadKey()));
    },
    leave() {
      on = false;
      els.work.classList.add('hidden');
      A.clear(A.$('#studio-tools'));
      // The frame is emptied, so the page in it stops running while Web mode is not on show.
      loadedSrc = '';
      els.frame.src = 'about:blank';
    },
    left,
    media: (body) => A.studioCommon.media(body),
    selected,
  });
})(window.A);
