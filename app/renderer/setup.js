'use strict';
// Anvil renderer: the first-run flow. While GET /api/setup says setup is not done (done: false), the page shows this
// full-page flow instead of the normal UI: step 1 plugs in an agent (one card per carrier, each with its login), step 2
// chooses what Anvil may do (PUT /api/setup/permissions), step 3 picks the PM's model and starts (POST /api/setup/done).
// Settings has a First run section that opens steps 1 and 2 again (A.setup.open); then the flow closes after step 2.
(function (A) {
  const S = (A.setup = {});
  // The cards in the order the owner sees them. A carrier the server adds later goes after these.
  const ORDER = ['claude', 'codex', 'agy', 'opencode', 'muse', 'openrouter', 'local'];
  // The CLI login of each agent, named on its card as the command to run in a terminal (the plan's First run table).
  const LOGIN_CMD = { claude: 'claude auth login', codex: 'codex login --device-auth', agy: 'agy login --no-browser', opencode: 'opencode auth login', muse: 'muse login' };
  const STEP_NAMES = ['Plug in your agent', 'Choose what Anvil may do', 'Start'];
  // The sign-in states that are still going on; the others end the session.
  const OPEN = ['waiting-link', 'show-link', 'show-code', 'need-paste'];
  const POLL_MS = 1000;

  let data = null;       // the last GET /api/setup
  let step = 1;
  let reopened = false;  // opened from Settings: the flow closes after step 2 instead of going on
  let root = null;       // the overlay
  let cards = null;      // carrier id -> card, made once per open of the flow
  let perm = null;       // step 2: { values, list } built from GET /api/setup
  let pmPick = null;     // step 3: the model id picked
  const sessions = {};   // carrier id -> the sign-in going on: { session, state, url, code, message, timer, busy }
  const keyOpen = {};    // carrier id -> true once its "use an API key" box is opened

  const byId = (id) => ((data && data.carriers) || []).find((c) => c.id === id);
  const connected = () => ((data && data.carriers) || []).filter((c) => c.connected);
  const carrierName = (id) => (byId(id) || {}).name || id;
  // The model ids name their agent by prefix ("codex/..."); a plain id is Claude's.
  const carrierOf = (id) => (id.includes('/') ? id.split('/')[0] : 'claude');
  // A CLI carrier (not a key or a URL) that is not installed: its card shows the install command and stays grey.
  const isCli = (c) => c.flow !== 'key' && c.flow !== 'url';
  const missing = (c) => c.installed === false && isCli(c);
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
    for (const id of Object.keys(sessions)) endSession(id, true);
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
  // Next on step 1 waits for one connected agent.
  function updateNav() {
    const go = root && root.querySelector('#setup-next');
    if (go && step === 1) go.disabled = !connected().length;
  }
  const showErr = (msg) => {
    const e = root.querySelector('#setup-error');
    if (!e) return;
    e.textContent = msg;
    e.classList.toggle('hidden', !msg);
  };

  // ---- step 1: the agent cards ------------------------------------------------------------------------
  function stepAgents() {
    const ids = [...ORDER, ...((data && data.carriers) || []).map((c) => c.id)].filter((id, i, all) => byId(id) && all.indexOf(id) === i);
    return A.el('section', { class: 'setup-step', 'aria-labelledby': 'setup-h' },
      A.el('h1', { id: 'setup-h', text: 'Plug in your agent' }),
      A.el('p', { class: 'setup-lead', text: 'Log in to at least one agent. You pick the Project Manager\'s model in the last step.' }),
      A.el('div', { class: 'setup-cards' }, ids.map((id) => cardFor(id).el)));
  }

  // One card, made once. Its inputs stay in the page while its state changes, so typing is not lost.
  // Text with a CLI command inside it. The command is a <code> in the monospace font, so "--device-auth" keeps both dashes.
  function withCmd(before, cmd, after) {
    return A.el('span', {}, before, A.el('code', { class: 'setup-inline-cmd', text: cmd }), after);
  }

  function cardFor(id) {
    if (cards[id]) return cards[id];
    const name = A.el('h2', { class: 'setup-card-name' });
    const chip = A.el('span', { class: 'setup-chip' });
    const note = A.el('p', { class: 'setup-note' });
    const detail = A.el('p', { class: 'setup-detail' });
    const cliCmd = A.el('code', { class: 'setup-cmd' });
    const cliRow = A.el('div', { class: 'setup-row' }, cliCmd,
      copyButton(() => (byId(id) || {}).installCmd || ''),
      A.el('button', { class: 'btn small', type: 'button', onclick: () => reload() }, 'Check again'));
    const loginBtn = A.el('button', { class: 'btn primary small', type: 'button', onclick: () => startLogin(id) }, 'Log in');
    const keyToggle = A.el('button', { class: 'btn small', type: 'button', onclick: () => { keyOpen[id] = true; paintCard(id); cards[id].key.input.focus(); } }, 'Use an API key instead');
    const actions = A.el('div', { class: 'setup-row' }, loginBtn, keyToggle);
    const sess = A.el('div', { class: 'setup-session' });
    const paste = pasteBox(id);
    const key = keyBox(id);
    const url = urlBox(id);
    const term = A.el('div', { class: 'setup-term' },
      A.el('button', { class: 'btn small', type: 'button', onclick: () => openTerminal(id) }, 'Open in a terminal'),
      A.el('span', { class: 'setup-hint' }, LOGIN_CMD[id] ? withCmd('Runs ', LOGIN_CMD[id], ' in a terminal tab on this PC.') : 'Opens a terminal tab on this PC.'));
    const msg = A.el('p', { class: 'setup-msg', role: 'status' });
    const el = A.el('article', { class: 'setup-card', dataset: { carrier: id } },
      A.el('div', { class: 'setup-card-head' }, name, chip),
      note, detail, cliRow, actions, sess, paste.el, key.el, url.el, term, msg);
    cards[id] = { id, el, name, chip, note, detail, cliCmd, cliRow, loginBtn, keyToggle, actions, sess, paste, key, url, term, msg };
    return cards[id];
  }

  function paintAll() {
    for (const c of (data && data.carriers) || []) cardFor(c.id);
    for (const id of Object.keys(cards)) paintCard(id);
  }

  // Shows what the server says about one card. Rebuilds only the parts that change: the sign-in area and the buttons.
  function paintCard(id) {
    const card = cards[id];
    const c = byId(id);
    if (!card || !c) return;
    const s = sessions[id];
    const cli = missing(c);
    const working = !!s && OPEN.includes(s.state);
    const keyFlow = c.flow === 'key';
    const keyShown = keyFlow || (!!c.keyOption && !cli && !!keyOpen[id]);
    card.el.classList.toggle('is-missing', cli);
    card.el.classList.toggle('is-connected', !!c.connected);
    card.name.textContent = c.name || id;
    card.chip.textContent = c.connected ? 'Connected' : cli ? 'Not installed' : 'Not connected';
    card.chip.className = 'setup-chip' + (c.connected ? ' ok' : cli ? ' off' : '');
    card.note.textContent = c.note || '';
    card.detail.textContent = c.detail || '';
    card.detail.classList.toggle('hidden', !c.detail);
    card.cliCmd.textContent = c.installCmd || '';
    card.cliRow.classList.toggle('hidden', !cli);
    card.loginBtn.textContent = c.connected ? 'Log in again' : 'Log in';
    card.loginBtn.classList.toggle('hidden', cli || !isCli(c) || working);
    card.keyToggle.classList.toggle('hidden', !(c.keyOption && !keyFlow && !cli && !keyOpen[id]));
    card.actions.classList.toggle('hidden', card.loginBtn.classList.contains('hidden') && card.keyToggle.classList.contains('hidden'));
    card.key.el.classList.toggle('hidden', !keyShown);
    card.url.el.classList.toggle('hidden', c.flow !== 'url');
    const srv = (data && data.localServer) || {};
    if (c.flow === 'url' && !card.url.input.value && srv.url) card.url.input.value = srv.url;
    const pasteOn = !!s && s.state === 'need-paste';
    if (pasteOn && card.paste.el.classList.contains('hidden')) setTimeout(() => card.paste.input.focus(), 0);
    card.paste.el.classList.toggle('hidden', !pasteOn);
    paintSession(id, card, s);
  }

  // The sign-in area of a card: the link, the code, the messages and the buttons for the state it is in.
  function paintSession(id, card, s) {
    card.sess.replaceChildren();
    if (!s) return;
    const open = OPEN.includes(s.state);
    const kids = [];
    if (s.state === 'waiting-link') kids.push(hint('Starting the login...'));
    if (s.state === 'show-link') kids.push(hint('Open the login page and sign in. The page gives you a code to paste here.'));
    if (s.state === 'show-code') {
      kids.push(hint('Open the login page and type this code there. Anvil waits for you.'));
      if (s.code) kids.push(A.el('div', { class: 'setup-row' }, A.el('code', { class: 'setup-code', text: s.code }), copyButton(() => s.code)));
    }
    if (s.state === 'need-paste') kids.push(hint('Paste the code the login page shows into the box below.'));
    if (s.message) kids.push(A.el('p', { class: s.state === 'error' ? 'setup-msg is-error' : 'setup-msg', role: 'status', text: s.message }));
    if (open && s.url) kids.push(A.el('a', { class: 'btn primary small setup-link', href: s.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open the login page'));
    const btns = [];
    if (open) btns.push(A.el('button', { class: 'btn small', type: 'button', onclick: () => cancelLogin(id) }, 'Cancel'));
    if (s.state === 'error') btns.push(A.el('button', { class: 'btn small primary', type: 'button', onclick: () => { endSession(id, false); startLogin(id); } }, 'Try again'));
    if (btns.length) kids.push(A.el('div', { class: 'setup-row' }, ...btns));
    card.sess.append(...kids);
  }

  function copyButton(textOf) {
    return A.el('button', {
      class: 'btn small', type: 'button',
      onclick: () => {
        const t = textOf();
        if (!t) return;
        navigator.clipboard.writeText(t).then(() => A.toast('info', 'Copied.', 2000), () => A.toast('info', t));
      },
    }, 'Copy');
  }

  // ---- logins -------------------------------------------------------------------------------------------
  async function startLogin(id) {
    const s = { session: null, state: 'waiting-link', url: '', code: '', message: '', timer: null, busy: false };
    sessions[id] = s;
    paintCard(id);
    let r;
    try { r = await A.post(`/api/setup/login/${A.enc(id)}/start`); } catch (err) { r = { state: 'error', message: err.message }; }
    if (sessions[id] !== s) return;
    s.session = r.session || null;
    applySession(id, s, r);
  }
  // Takes a reply (from start, a poll or a paste) into the session. A finished one ends; an open one is polled once a second.
  function applySession(id, s, r) {
    if (sessions[id] !== s) return;
    s.state = r.state || 'error';
    s.url = r.url || s.url;
    s.code = r.code || s.code;
    s.message = r.message || '';
    if (s.state === 'done') { endSession(id, false); reload(); return; }
    if (s.state === 'cancelled') { endSession(id, false); paintCard(id); return; }
    if (OPEN.includes(s.state) && s.session && !s.timer) s.timer = setInterval(() => pollOnce(id, s), POLL_MS);
    if (!OPEN.includes(s.state)) { clearInterval(s.timer); s.timer = null; }
    paintCard(id);
  }
  async function pollOnce(id, s) {
    if (s.busy) return;
    s.busy = true;
    let r;
    try { r = await A.get(`/api/setup/login/${A.enc(id)}/${A.enc(s.session)}`); } catch (err) { r = { state: 'error', message: err.message }; }
    s.busy = false;
    applySession(id, s, r);
  }
  // Drops a sign-in from the page; with cancel set it also asks the server to stop it.
  function endSession(id, cancel) {
    const s = sessions[id];
    if (!s) return;
    clearInterval(s.timer);
    delete sessions[id];
    if (cancel && s.session) A.post(`/api/setup/login/${A.enc(id)}/${A.enc(s.session)}/cancel`).catch(() => {});
  }
  function cancelLogin(id) {
    const s = sessions[id];
    endSession(id, true);
    if (s && cards[id]) paintCard(id);
  }

  function pasteBox(id) {
    const input = A.el('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'Paste the code', 'aria-label': 'Code from the login page' });
    const form = A.el('form', { class: 'setup-form hidden', novalidate: true }, input, A.el('button', { class: 'btn primary small', type: 'submit' }, 'Send code'));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = input.value.trim();
      input.value = '';   // the code does not stay in the page
      const s = sessions[id];
      if (!code || !s || !s.session) return;
      A.post(`/api/setup/login/${A.enc(id)}/${A.enc(s.session)}/paste`, { code })
        .then((r) => applySession(id, s, r), (err) => applySession(id, s, { state: s.state, message: err.message }));
    });
    return { el: form, input };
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
        await reload();
      } catch (err) {
        status.textContent = err.message;
      } finally {
        go.disabled = false;
      }
    });
    return { el: form, input, status };
  }

  // The address box of a local model server (flow url).
  function urlBox(id) {
    const input = A.el('input', { class: 'input', type: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'http://127.0.0.1:8080/v1', 'aria-label': 'Server address' });
    const status = A.el('p', { class: 'setup-hint', role: 'status' });
    const go = A.el('button', { class: 'btn primary small', type: 'submit' }, 'Check and save');
    const form = A.el('form', { class: 'setup-form hidden', novalidate: true }, input, go, status);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const url = input.value.trim();
      if (!url) { status.textContent = 'Type the address first.'; return; }
      go.disabled = true;
      status.textContent = 'Checking...';
      try {
        const r = await A.put('/api/setup/local-server', { url });
        const n = Array.isArray(r.models) ? r.models.length : 0;
        status.textContent = n ? `Connected. ${n} model${n === 1 ? '' : 's'} found.` : 'Connected.';
        await reload();
      } catch (err) {
        status.textContent = err.message;
      } finally {
        go.disabled = false;
      }
    });
    return { el: form, input, status };
  }

  // "Open in a terminal": the server opens the CLI's login in a terminal tab. When it cannot, the card says the command to run.
  async function openTerminal(id) {
    const card = cards[id];
    card.msg.classList.remove('is-error');
    card.msg.textContent = 'Opening a terminal...';
    try {
      const r = await A.post(`/api/setup/login/${A.enc(id)}/terminal`);
      card.msg.textContent = 'Opened in a terminal tab. Come back here when the login is done.';
      if (r && r.agentId) A.tabs.open(r.agentId);
    } catch (err) {
      card.msg.classList.add('is-error');
      card.msg.replaceChildren(`Could not open a terminal from here (${err.message}). Run `, A.el('code', { class: 'setup-inline-cmd', text: LOGIN_CMD[id] || 'the login command' }), ' in a terminal on this PC.');
    }
  }

  // Fetches the state again and repaints the cards and the Next button.
  async function reload() {
    try { data = await A.get('/api/setup'); } catch (err) { A.toast('error', 'Could not reach the server: ' + err.message); return; }
    if (!root || root.classList.contains('hidden')) return;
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
    const input = A.el('input', { class: 'input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '/full/path/to/folder', 'aria-label': 'Folder path' });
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
      if (!p.startsWith('/')) { err.textContent = 'Use the full path, starting with /.'; err.classList.remove('hidden'); return; }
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
    const ok = connected().map((c) => c.id);
    // A short list: up to three models for each connected agent, in the order the settings list them.
    const perAgent = {};
    const picks = (A.PM_MODELS || []).filter(([id]) => ok.includes(carrierOf(id))).filter(([id]) => {
      const k = carrierOf(id);
      perAgent[k] = (perAgent[k] || 0) + 1;
      return perAgent[k] <= 3;
    });
    if (!picks.some(([id]) => id === pmPick)) pmPick = picks.length ? picks[0][0] : null;
    const radios = picks.map(([id, label]) => {
      const input = A.el('input', { type: 'radio', name: 'setup-pm', value: id });
      input.checked = id === pmPick;
      input.addEventListener('change', () => { pmPick = input.value; });
      return A.el('label', { class: 'setup-model' }, input, A.el('span', { text: label }), A.el('small', { text: carrierName(carrierOf(id)) }));
    });
    return A.el('section', { class: 'setup-step', 'aria-labelledby': 'setup-h' },
      A.el('h1', { id: 'setup-h', text: 'Start' }),
      A.el('p', { class: 'setup-lead', text: 'Pick the model the Project Manager runs on. You can change it later in Settings.' }),
      radios.length
        ? A.el('div', { class: 'setup-models', role: 'radiogroup', 'aria-label': 'Project Manager model' }, radios)
        : A.el('p', { class: 'setup-warn', text: 'None of the models in the list come from the agents you connected. Start anyway and pick one in Settings.' }));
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
