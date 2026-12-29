'use strict';
// Anvil renderer: the first-run flow. While GET /api/setup says setup is not done (done: false), the page shows this
// full-page flow instead of the normal UI: step 1 is the list of AI names (server/carrier-defs.js), step 2 chooses what Anvil
// may do (PUT /api/setup/permissions), step 3 picks the PM's model and starts (POST /api/setup/done). A click on a name steps
// aside for a terminal tab that installs and signs in (server/carrier-connect.js), with a slim bar above it; the flow comes back
// by itself after the sign-in. Settings has a First run section that opens steps 1 and 2 again (A.setup.open); then the list has
// its "More" part too, a sign-in returns to the list, and the flow closes after step 2.
(function (A) {
  const S = (A.setup = {});
  const STEP_NAMES = ['Pick your AI', 'Choose what Anvil may do', 'Start'];
  const POLL_MS = 1000;
  const FEW = 4; // models shown for one AI before "Show all"

  let data = null;       // the last GET /api/setup
  let step = 1;
  let reopened = false;  // opened from Settings: the flow closes after step 2 instead of going on
  let root = null;       // the overlay
  let cards = null;      // carrier id -> its row in the list, made once per open of the flow
  let perm = null;       // step 2: { values, list } built from GET /api/setup
  let pmPick = null;     // step 3: the model id picked
  let chosen = null;     // the AI signed in to last: step 3 picks its model first
  let live = null;       // the login tab on show: { id, options, agentId, timer, busy, bar }
  const keyOpen = {};    // carrier id -> true once its "use an API key" box is opened

  const byId = (id) => ((data && data.carriers) || []).find((c) => c.id === id);
  // The first run shows the main names only; opened from Settings, all of them.
  const shown = () => ((data && data.carriers) || []).filter((c) => reopened || c.firstRun);
  // The AIs signed in to that can run the PM: a key for the usage meter does not count.
  const connected = () => shown().filter((c) => c.connected && isCli(c));
  const carrierName = (id) => (byId(id) || {}).name || id;
  // A CLI (not only a key): it is installed and signed in to in a terminal tab.
  const isCli = (c) => c.flow === 'terminal';
  const hint = (text) => A.el('p', { class: 'setup-hint', text });

  // Called once at startup (app.js). Shows the flow when the server says setup is not done. Any other answer, or no answer
  // (an older server), leaves the normal UI as it is.
  S.check = async () => {
    try { data = await A.get('/api/setup'); } catch { return false; }
    if (!data || data.done !== false) return false;
    reopened = false;
    step = 1;
    show();
    return true;
  };
  // Opens the flow at step 1 or 2 from Settings.
  S.open = async (n) => {
    try { data = await A.get('/api/setup'); } catch (err) { A.toast('error', 'Could not load the first-run steps: ' + err.message); return; }
    if (live) endConnect(live);
    reopened = true;
    step = n === 2 ? 2 : 1;
    show();
  };
  S.isOpen = () => !!root && !root.classList.contains('hidden');

  function show() {
    if (!root) {
      root = A.el('div', { class: 'setup', id: 'setup', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'First run' });
      root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && reopened) hide(); });
      document.body.append(root);
    }
    root.classList.remove('hidden');
    if (!cards) cards = {};
    perm = buildPerms();
    paintAll();
    render();
  }
  function hide() {
    if (root) root.classList.add('hidden');
  }
  function goTo(n) {
    step = n;
    render();
  }

  // ---- the frame: a header with the step, the step's content and the buttons under it ------------------
  function render() {
    const body = step === 1 ? stepAgents() : step === 2 ? stepPerms() : stepStart();
    const err = A.el('p', { class: 'form-error hidden', id: 'setup-error', role: 'alert' });
    const close = reopened ? A.el('button', { class: 'btn small', type: 'button', id: 'setup-close', onclick: () => hide() }, 'Back to Anvil') : null;
    const back = step > 1 ? A.el('button', { class: 'btn', type: 'button', id: 'setup-back', onclick: () => goTo(step - 1) }, 'Back') : null;
    const labels = ['Next', reopened ? 'Save and close' : 'Save and continue', 'Start'];
    const go = A.el('button', { class: 'btn primary', type: 'button', id: 'setup-next', onclick: () => (step === 1 ? goTo(2) : step === 2 ? savePerms() : start()) }, labels[step - 1]);
    root.replaceChildren(
      A.el('header', { class: 'setup-top' },
        A.el('img', { class: 'setup-mark', src: 'wordmark.svg', alt: 'Anvil' }),
        A.el('span', { class: 'setup-step-no', text: `Step ${step} of 3: ${STEP_NAMES[step - 1]}` }),
        close),
      A.el('div', { class: 'setup-main' }, body),
      A.el('footer', { class: 'setup-foot' }, err, back, go));
    updateNav();
    const h = root.querySelector('h1');
    if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
  }
  // Next on step 1 waits for one AI that is signed in.
  function updateNav() {
    const go = root && root.querySelector('#setup-next');
    if (go && step === 1) go.disabled = !connected().length;
    // Start waits for the lists of models (loadModels).
    if (go && step === 3) go.disabled = true;
  }
  const showErr = (msg) => {
    const e = root.querySelector('#setup-error');
    if (!e) return;
    e.textContent = msg;
    e.classList.toggle('hidden', !msg);
  };

  // ---- step 1: the list of names -----------------------------------------------------------------------
  function stepAgents() {
    const rows = (first) => shown().filter((c) => !!c.firstRun === first).map((c) => cardFor(c.id).el);
    const more = rows(false);
    return A.el('section', { class: 'setup-step', 'aria-labelledby': 'setup-h' },
      A.el('h1', { id: 'setup-h', text: 'Pick your AI' }),
      A.el('p', { class: 'setup-lead', text: 'Click a name. Anvil opens a terminal and runs the commands shown under it, and you sign in there. You only need one.' }),
      A.el('div', { class: 'setup-list' }, rows(true)),
      ...(more.length ? [A.el('h2', { class: 'setup-more', text: 'More' }), A.el('div', { class: 'setup-list' }, more)] : []));
  }

  // One row, made once. Its inputs stay in the page while its state changes, so typing is not lost.
  function cardFor(id) {
    if (cards[id]) return cards[id];
    const name = A.el('span', { class: 'setup-ai-name' });
    const chip = A.el('span', { class: 'setup-chip' });
    const pick = A.el('button', { class: 'setup-ai-pick', type: 'button', onclick: () => pickAi(id) }, name, chip, A.el('span', { class: 'setup-ai-go', 'aria-hidden': 'true', text: '\u203a' }));
    const note = A.el('p', { class: 'setup-note' });
    const cmds = A.el('code', { class: 'setup-cmd' });
    const again = A.el('button', { class: 'btn small', type: 'button', onclick: () => connect(id, { again: true }) }, 'Sign in again');
    const keyToggle = A.el('button', { class: 'btn small', type: 'button', onclick: () => useKey(id) }, 'Use an API key instead');
    const actions = A.el('div', { class: 'setup-row' }, again, keyToggle);
    const key = keyBox(id);
    const msg = A.el('p', { class: 'setup-msg is-error hidden', role: 'alert' });
    const el = A.el('article', { class: 'setup-ai', dataset: { carrier: id } }, pick,
      A.el('div', { class: 'setup-ai-body' }, A.el('div', { class: 'setup-ai-info' }, note, actions), cmds, key.el, msg));
    cards[id] = { el, name, chip, cmds, note, again, keyToggle, actions, key, msg };
    return cards[id];
  }

  function paintAll() {
    for (const c of (data && data.carriers) || []) { cardFor(c.id); paintCard(c.id); }
  }

  // Shows what the server says about one row: its state, and the commands a click runs now.
  function paintCard(id) {
    const card = cards[id];
    const c = byId(id);
    if (!card || !c) return;
    const cli = isCli(c);
    const keyFlow = c.flow === 'key';
    card.el.classList.toggle('is-connected', !!c.connected);
    card.name.textContent = c.name;
    card.chip.textContent = c.detail || (c.connected ? 'Connected' : 'Not connected');
    card.chip.className = 'setup-chip' + (c.connected ? ' ok' : '');
    card.note.textContent = [c.pays, c.note].filter(Boolean).join(' ');
    // One command on each line, in the order they run. Signed in: a click runs nothing.
    card.cmds.textContent = [...(c.installed ? [] : [c.installCmd]), c.loginCmd, c.statusCmd].join('\n');
    card.cmds.classList.toggle('hidden', !cli || !!c.connected);
    card.again.classList.toggle('hidden', !(cli && c.connected));
    card.keyToggle.classList.toggle('hidden', !(c.keyOption && !keyFlow && !keyOpen[id]));
    card.actions.classList.toggle('hidden', card.again.classList.contains('hidden') && card.keyToggle.classList.contains('hidden'));
    card.key.el.classList.toggle('hidden', !(keyFlow || (c.keyOption && keyOpen[id])));
  }

  // A click on a name. Signed in already: go on with it. A key: its box. Else the terminal tab.
  function pickAi(id) {
    const c = byId(id);
    if (!isCli(c)) { cards[id].key.input.focus(); return; }
    if (!c.connected) { connect(id, {}); return; }
    chosen = id;
    if (reopened) rereadModels(id);
    else goTo(2);
  }
  // The key box needs the program, so a missing one is installed first, in the terminal tab.
  function useKey(id) {
    if (!byId(id).installed) { connect(id, { installOnly: true }); return; }
    openKey(id);
  }
  function openKey(id) {
    keyOpen[id] = true;
    paintCard(id);
    cards[id].key.input.focus();
  }
  async function rereadModels(id) {
    try {
      const r = await A.post(`/api/setup/models/${A.enc(id)}`);
      A.toast('info', r.listed ? `${carrierName(id)}: ${r.models.length} models in the list.` : r.note, 4000);
    } catch (err) { A.toast('error', 'Could not read the models: ' + err.message); }
  }

  // ---- the login tab ----------------------------------------------------------------------------------------
  // Opens the terminal tab and steps aside: the flow hides, so the terminal is what is on screen, under a slim bar.
  // options: again (sign in anew), installOnly (stop once the program is there).
  async function connect(id, options) {
    if (live) return;
    const l = (live = { id, options, agentId: null, timer: null, busy: false, bar: null });
    cards[id].msg.classList.add('hidden');
    hide();
    paintBar(l, 'starting', `Opening ${carrierName(id)}...`);
    try {
      l.agentId = (await A.post(`/api/setup/connect/${A.enc(id)}`, options)).agentId;
      // The tab opens by agent id, and the live message about the new agent may still be on its way.
      const agent = live === l ? await A.get(`/api/agents/${A.enc(l.agentId)}`) : null;
      // "Back to the list" was pressed while the tab was opening.
      if (live !== l) { endConnect(l); return; }
      if (!A.state.agents.some((a) => a.id === agent.id)) A.state.agents.push(agent);
      A.tabs.open(agent.id);
      l.timer = setInterval(() => poll(l), POLL_MS);
    } catch (err) {
      if (live !== l) return;
      await Promise.all([endConnect(l), reload()]);
      show();
      const { msg } = cards[id];
      msg.textContent = `Could not open the terminal (${err.message}). You can run the commands above in your own terminal.`;
      msg.classList.remove('hidden');
    }
  }

  async function poll(l) {
    if (l.busy) return;
    l.busy = true;
    let r = null;
    try {
      r = await A.get(`/api/setup/connect/${A.enc(l.id)}`);
    } catch (err) {
      // 404: the server restarted. Anything else is a lost connection, and the next poll asks again.
      if (err.status === 404) r = { stage: 'closed', message: 'Anvil restarted before the sign-in finished.' };
    }
    l.busy = false;
    if (live !== l || !r) return;
    if (r.stage === 'done') { finished(l, r.message); return; }
    // The x on the tab only hides it, so the page sees that by itself.
    if (r.stage !== 'failed' && r.stage !== 'models' && !A.tabs.map.has(l.agentId)) r = { stage: 'closed', message: 'The terminal tab was closed.' };
    paintBar(l, r.stage, r.message);
  }

  // The bar sits between the tab strip and the view, so it covers nothing.
  function paintBar(l, stage, message) {
    if (!l.bar) {
      l.text = A.el('span', { class: 'setup-bar-text', role: 'status' });
      l.retry = A.el('button', { class: 'btn primary small hidden', type: 'button', id: 'setup-bar-retry', onclick: () => endConnect(l).then(() => connect(l.id, l.options)) }, 'Try again');
      l.bar = A.el('div', { class: 'setup-bar', id: 'setup-bar', role: 'region', 'aria-label': 'Sign-in' }, l.text, l.retry,
        A.el('button', { class: 'btn small', type: 'button', id: 'setup-bar-back', onclick: () => backToList(l) }, 'Back to the list'));
      A.$('#views').before(l.bar);
    }
    const stopped = stage === 'failed' || stage === 'closed';
    if (l.text.textContent !== message) l.text.textContent = message;
    l.bar.classList.toggle('is-error', stopped);
    l.retry.classList.toggle('hidden', !stopped);
  }

  // Drops the bar and closes the login tab, here and on the server (which also ends what runs in it).
  function endConnect(l) {
    clearInterval(l.timer);
    if (l.bar) l.bar.remove();
    if (live === l) live = null;
    if (!l.agentId) return Promise.resolve();
    A.tabs.close(l.agentId);
    return A.post(`/api/setup/connect/${A.enc(l.id)}/close`).catch(() => {});
  }
  async function backToList(l) {
    const closed = endConnect(l);
    step = 1;
    show();
    await closed;
    reload();
  }
  // Signed in: the first run goes on to the permissions; opened from Settings, back to the list.
  async function finished(l, message) {
    await Promise.all([endConnect(l), reload()]);
    step = reopened || l.options.installOnly ? 1 : 2;
    show();
    if (l.options.installOnly) { openKey(l.id); return; }
    chosen = l.id;
    if (reopened) A.toast('info', message, 4000);
  }

  // The API key box. The key is sent and then cleared; after the save only the fingerprint stays on the page.
  function keyBox(id) {
    const input = A.el('input', { class: 'input', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'Paste the API key', 'aria-label': 'API key' });
    const status = A.el('p', { class: 'setup-hint', role: 'status' });
    const go = A.el('button', { class: 'btn primary small', type: 'submit' }, 'Save key');
    const form = A.el('form', { class: 'setup-form hidden', novalidate: true }, input, go, status);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = input.value.trim();
      input.value = '';
      if (!key) { status.textContent = 'Paste the key first.'; return; }
      go.disabled = true;
      try {
        const r = await A.post(`/api/setup/key/${A.enc(id)}`, { key });
        status.textContent = 'Saved. Key fingerprint: ' + r.fingerprint;
        chosen = id;
        await reload();
      } catch (err) {
        status.textContent = err.message;
      } finally {
        go.disabled = false;
      }
    });
    return { el: form, input, status };
  }

  // Fetches the state again and repaints the list and the Next button.
  async function reload() {
    try { data = await A.get('/api/setup'); } catch (err) { A.toast('error', 'Could not reach the server: ' + err.message); return; }
    if (!S.isOpen()) return;
    paintAll();
    updateNav();
  }

  // ---- step 2: what Anvil may do -----------------------------------------------------------------------
  function buildPerms() {
    const p = data && data.permissions;
    const values = JSON.parse(JSON.stringify((p && p.values) || {}));
    const list = A.el('div', { class: 'setup-perms' });
    for (const m of (p && p.meta) || []) list.append(permRow(m, values));
    return { values, list };
  }

  function permRow(m, values) {
    const control = m.kind === 'folders' ? folderControl(m, values) : m.kind === 'choice' ? choiceControl(m, values) : switchControl(m, values);
    return A.el('div', { class: 'setup-perm', dataset: { perm: m.id } },
      A.el('div', { class: 'perm-text' },
        A.el('span', { class: 'perm-label', id: 'perm-' + m.id, text: m.label }),
        A.el('p', { class: 'perm-explain', text: m.explain || '' }),
        carrierHints(m)),
      A.el('div', { class: 'perm-control', 'aria-labelledby': 'perm-' + m.id }, control));
  }

  // The carriers that cannot enforce a switch: greyed, with the reason as a tooltip, and the reason as text on a phone.
  function carrierHints(m) {
    const why = Object.entries(m.enforced || {}).filter(([, v]) => typeof v === 'string');
    if (!why.length) return null;
    return A.el('ul', { class: 'perm-cant' }, why.map(([carrier, reason]) => A.el('li', { class: 'perm-cant-item', title: reason, dataset: { carrier } },
      A.el('b', { text: carrierName(carrier) }), ' ', A.el('span', { class: 'perm-no', text: 'does not enforce this' }), A.el('span', { class: 'perm-why', text: ': ' + reason }))));
  }

  function switchControl(m, values) {
    const cb = A.el('input', { type: 'checkbox', 'aria-labelledby': 'perm-' + m.id });
    cb.checked = !!values[m.id];
    cb.addEventListener('change', () => { values[m.id] = cb.checked; });
    return A.el('label', { class: 'switch-row setup-switch' }, cb, A.el('span', { class: 'switch' }));
  }

  function choiceControl(m, values) {
    const opts = (m.options || []).map((o) => (typeof o === 'string' ? { value: o, label: o } : { value: o.value !== undefined ? o.value : o.id, label: o.label || String(o.value !== undefined ? o.value : o.id) }));
    const btns = opts.map((o) => ({ value: o.value, b: A.el('button', { class: 'seg', type: 'button', role: 'radio', text: o.label }) }));
    const paint = () => btns.forEach(({ value, b }) => { const on = values[m.id] === value; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
    for (const { value, b } of btns) b.addEventListener('click', () => { values[m.id] = value; paint(); });
    paint();
    return A.el('div', { class: 'segmented', role: 'radiogroup', 'aria-labelledby': 'perm-' + m.id }, btns.map((x) => x.b));
  }

  function folderControl(m, values) {
    const list = A.el('ul', { class: 'perm-folders', 'aria-labelledby': 'perm-' + m.id });
    const windows = window.anvil.platform === 'win32';
    const input = A.el('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: windows ? 'C:\\full\\path\\to\\folder' : '/full/path/to/folder', 'aria-label': 'Folder path' });
    const err = A.el('p', { class: 'setup-msg is-error hidden', role: 'alert' });
    const paint = () => {
      const items = Array.isArray(values[m.id]) ? values[m.id] : (values[m.id] = []);
      list.replaceChildren(...(items.length ? items : [null]).map((p, i) => (p === null
        ? A.el('li', { class: 'setup-hint', text: 'None added.' })
        : A.el('li', {}, A.el('code', { text: p }), A.el('button', { class: 'icon-btn', type: 'button', title: 'Remove folder', 'aria-label': 'Remove folder ' + p, onclick: () => { values[m.id].splice(i, 1); paint(); } }, A.icon('x', 16))))));
    };
    const form = A.el('form', { class: 'setup-form', novalidate: true }, input, A.el('button', { class: 'btn small', type: 'submit' }, 'Add folder'));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const p = input.value.trim();
      if (!p) return;
      if (!(windows ? /^([a-z]:[\\/]|\\\\)/i.test(p) : p.startsWith('/'))) { err.textContent = `Use the full path, starting with ${windows ? 'a drive such as C:\\' : '/'}.`; err.classList.remove('hidden'); return; }
      err.classList.add('hidden');
      if (!values[m.id].includes(p)) values[m.id].push(p);
      input.value = '';
      paint();
    });
    paint();
    return A.el('div', { class: 'perm-folder-box' }, list, form, err);
  }

  function stepPerms() {
    if (!perm || !data || !data.permissions) return A.el('section', { class: 'setup-step' }, A.el('p', { class: 'setup-lead', text: 'The permission switches are not ready on this server yet.' }));
    return A.el('section', { class: 'setup-step', 'aria-labelledby': 'setup-h' },
      A.el('h1', { id: 'setup-h', text: 'Choose what Anvil may do' }),
      A.el('p', { class: 'setup-lead', text: 'One switch for each thing. The safe choices are already set. A switch a coding agent cannot enforce is greyed out, with the reason.' }),
      A.el('p', { class: 'setup-warn', text: 'The agent can do whatever the user Anvil runs as can do. Run Anvil as a normal user, not root.' }),
      perm.list);
  }

  async function savePerms() {
    const go = root.querySelector('#setup-next');
    go.disabled = true;
    showErr('');
    try {
      await A.put('/api/setup/permissions', { values: perm.values });
      if (data && data.permissions) data.permissions.values = perm.values;
      if (reopened) { hide(); A.toast('info', 'Permissions saved.', 2500); return; }
      goTo(3);
    } catch (err) {
      showErr(err.message);
    } finally {
      if (go.isConnected) go.disabled = false;
    }
  }

  // ---- step 3: the PM's model and the start -----------------------------------------------------------
  function stepStart() {
    const box = A.el('div', { class: 'setup-models', role: 'radiogroup', 'aria-label': 'Project Manager model' }, hint('Reading the lists of models...'));
    loadModels(box);
    return A.el('section', { class: 'setup-step', 'aria-labelledby': 'setup-h' },
      A.el('h1', { id: 'setup-h', text: 'Start' }),
      A.el('p', { class: 'setup-lead', text: 'Pick the model the Project Manager runs on. You can change it later in Settings.' }),
      box);
  }

  // One group for each AI signed in to, with where its list comes from. One model is picked already: the one Anvil prefers of the
  // AI signed in to last.
  async function loadModels(box) {
    let groups = [];
    let problem = 'There are no models to show.';
    try {
      const ids = connected().map((c) => c.id);
      groups = (await A.get('/api/setup/models')).groups.filter((g) => ids.includes(g.carrier));
    } catch (err) { problem = `Could not read the lists of models (${err.message}).`; }
    if (!box.isConnected) return;
    for (const g of groups) g.models.sort((a, b) => (b.id === g.prefer) - (a.id === g.prefer));
    if (!groups.some((g) => g.models.some((m) => m.id === pmPick))) {
      const first = groups.find((g) => g.carrier === chosen) || groups[0];
      pmPick = first ? first.models[0].id : null;
    }
    box.replaceChildren(...(groups.length ? groups.map(modelGroup)
      : [A.el('p', { class: 'setup-warn', text: `${problem} Start anyway and pick one in Settings.` })]));
    root.querySelector('#setup-next').disabled = false;
  }

  function modelGroup(g) {
    const rows = g.models.map((m) => {
      const known = A.PM_MODELS.find(([id]) => id === m.id);
      const input = A.el('input', { type: 'radio', name: 'setup-pm', value: m.id });
      input.checked = m.id === pmPick;
      input.addEventListener('change', () => { pmPick = input.value; });
      return A.el('label', { class: 'setup-model' }, input, A.el('span', { text: known ? known[1] : m.label || m.id }), A.el('small', { text: m.id }));
    });
    const picked = g.models.findIndex((m) => m.id === pmPick);
    const rest = picked >= FEW ? [] : rows.slice(FEW);
    for (const row of rest) row.classList.add('hidden');
    const all = A.el('button', { class: 'btn small', type: 'button', onclick: () => { for (const row of rest) row.classList.remove('hidden'); all.remove(); } }, `Show all ${rows.length}`);
    return A.el('div', { class: 'setup-model-group', dataset: { carrier: g.carrier } }, A.el('h2', { class: 'setup-ai-name', text: g.name }), hint(g.note), ...rows, rest.length ? all : null);
  }

  async function start() {
    const go = root.querySelector('#setup-next');
    go.disabled = true;
    showErr('');
    try {
      await A.post('/api/setup/done', pmPick ? { pmModel: pmPick } : {});
      if (data) data.done = true;
      hide();
      // The normal UI opens on the PM's chat.
      A.tabs.activate('pm');
    } catch (err) {
      showErr(err.message);
      if (go.isConnected) go.disabled = false;
    }
  }
})(window.A);
