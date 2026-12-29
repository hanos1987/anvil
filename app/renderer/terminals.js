'use strict';
// Anvil renderer: agent tab contents. A headed agent is a real terminal (xterm.js over /term/:id), and when Claude waits
// on a menu (the folder trust question, a permission yes or no, a numbered list) a bar under it shows the options as
// buttons. A headless agent is a read-only log that refreshes while the agent works, plus a follow-up box.
// A.agentView(agent) returns { el, activate(), update(agent), destroy() }.
(function (A) {
  // The terminal colours. The background and text follow the page's CSS variables, so the terminal matches the
  // light or dark theme; the 16 ANSI colours have one set for each theme so they stay readable on it.
  const ANSI = {
    dark: {
      black: '#1b2130', red: '#ff6b6b', green: '#4fd68a', yellow: '#f5c451', blue: '#6aa7ff', magenta: '#c490ff', cyan: '#4fd1d9', white: '#d7ddea',
      brightBlack: '#5d6881', brightRed: '#ff8a8a', brightGreen: '#7ae6a6', brightYellow: '#ffd87a', brightBlue: '#92bfff', brightMagenta: '#d6adff', brightCyan: '#7fe3ea', brightWhite: '#ffffff',
    },
    light: {
      black: '#1a1d22', red: '#c0392b', green: '#2f7d4a', yellow: '#9a6b00', blue: '#2f6fb5', magenta: '#8a4fb8', cyan: '#1f7f8f', white: '#7a808a',
      brightBlack: '#5f656e', brightRed: '#d64a1f', brightGreen: '#3f9a5a', brightYellow: '#b07a00', brightBlue: '#2d6cc4', brightMagenta: '#9b5fd0', brightCyan: '#2d8fb0', brightWhite: '#1a1d22',
    },
  };
  // The live terminals, so a theme change can recolour each one.
  const liveTerms = new Set();
  // Reads the page's CSS variables and builds the xterm theme from them. Falls back to the dark colours when a
  // variable is missing (for example before the stylesheet has loaded).
  function termTheme() {
    const cs = getComputedStyle(document.documentElement);
    const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
    const dark = document.documentElement.dataset.theme === 'dark';
    return {
      background: v('--panel', dark ? '#1a1b1f' : '#f6f6f7'), foreground: v('--text', dark ? '#ebe9e4' : '#1a1d22'),
      cursor: '#e8930f', cursorAccent: v('--panel', dark ? '#1a1b1f' : '#f6f6f7'),
      selectionBackground: 'rgba(232,147,15,.25)',
      ...ANSI[dark ? 'dark' : 'light'],
    };
  }
  // S.apply() sends 'anvil:theme' on the document when the theme changes: recolour every open terminal.
  document.addEventListener('anvil:theme', () => {
    const t = termTheme();
    for (const term of liveTerms) term.options.theme = t;
  });
  const MONO = '"JetBrains Mono", "Fira Code", "DejaVu Sans Mono", "Liberation Mono", monospace';

  // Header shared by both kinds of views.
  function header(agent, buttons) {
    const chip = A.chip(agent.status);
    const sub = A.el('span', { class: 'view-sub' });
    const title = A.el('div', { class: 'view-title col' },
      A.el('div', { class: 'title-row' }, A.el('h1', { text: agent.name }), chip), sub);
    const fill = (a) => {
      sub.textContent = a.shell ? 'Terminal' : `${a.projectName} · ${a.mode} · ${a.model || ''}`;
      A.setChip(chip, a.status);
    };
    fill(agent);
    return { el: A.el('div', { class: 'view-head' }, title, A.el('div', { class: 'view-actions' }, buttons)), fill };
  }

  async function stopAgent(agent) {
    try { await A.post(`/api/agents/${A.enc(agent.id)}/stop`); } catch (err) { A.toast('error', 'Could not stop: ' + err.message); }
  }
  async function removeAgent(agent) {
    if (!(await A.confirm('Remove this agent?', `"${agent.name}" is stopped if it is running and removed from the list.`, 'Remove'))) return;
    try { await A.del(`/api/agents/${A.enc(agent.id)}`); } catch (err) { A.toast('error', 'Could not remove: ' + err.message); }
  }
  const removeButton = (getAgent) => {
    const b = A.el('button', { class: 'btn quiet', title: 'Remove this agent from the list' }, A.icon('trash', 18), 'Remove');
    b.addEventListener('click', () => removeAgent(getAgent()));
    return b;
  };
  const running = (a) => ['starting', 'working', 'waiting', 'attention'].includes(a.status);

  // How often the menu is asked for while the tab is on show (the agent's own update also asks, see update()).
  const CHOICE_POLL_MS = 1500;
  // An agent that has ended has no menu to answer.
  const endedAgent = (a) => a.status === 'stopped' || a.status === 'done';

  // ---- headed: terminal ------------------------------------------------------------------------
  function terminalView(agent, tabApi) {
    let cur = agent;
    let term = null, fit = null, sock = null, ro = null;
    let opened = false, opening = false, active = false, ended = false, destroyed = false;
    const holder = A.el('div', { class: 'term-holder' });
    const overlay = A.el('div', { class: 'term-overlay hidden' });
    const body = A.el('div', { class: 'term-body' }, holder, overlay);
    // Claude's menu, when it waits for one: docked under the terminal (see paintChoice).
    const bar = A.el('div', { class: 'choice-bar hidden' });

    // Desktop only: the browser has no way to open a terminal window, so the web client hides this button.
    const popBtn = A.el('button', { class: 'btn desktop-only', title: 'Open this session in a real terminal window' }, A.icon('popout', 18), 'Pop out');
    popBtn.addEventListener('click', async () => {
      if (!window.anvil.popout) return;
      const ok = await window.anvil.popout(cur.id, cur.name);
      if (ok === false) A.toast('error', 'Could not open a terminal window.');
    });
    const stopBtn = A.el('button', { class: 'btn' }, A.icon('stop', 18), 'Stop');
    stopBtn.addEventListener('click', () => stopAgent(cur));
    const closeBtn = A.el('button', { class: 'btn', title: 'Close this tab. The agent keeps running.' }, A.icon('x', 18), 'Close tab');
    closeBtn.addEventListener('click', () => tabApi.close(cur.id));
    const h = header(agent, [...(window.anvil.platform === 'win32' ? [] : [popBtn]), stopBtn, closeBtn, removeButton(() => cur)]);
    const el = A.el('div', { class: 'view agent-view term-view', dataset: { agent: agent.id } }, h.el, body, bar);

    // ---- choices: Claude's menu ----------------------------------------------------------------
    // While this tab is on show and the agent has not ended, the menu is asked for every CHOICE_POLL_MS, and again after
    // each update of the agent. A tap sends the option; a 409 means the screen changed, so the bar is asked again.
    let choiceTimer = null, polling = false, sending = false, shownKey = null;
    async function pollChoice() {
      if (polling || destroyed) return;
      polling = true;
      try {
        const r = await A.get(`/api/agents/${A.enc(cur.id)}/choice`);
        if (!destroyed) paintChoice(r.choice);
      } catch (err) { /* a failed read is asked again on the next poll */ }
      polling = false;
    }
    // Starts or stops the timer as the tab and the agent say, and hides the bar when there is nothing to answer.
    // poll: ask now as well, once.
    function syncChoicePolling(poll) {
      const want = active && !destroyed && !endedAgent(cur);
      if (!want) {
        if (choiceTimer) clearInterval(choiceTimer);
        choiceTimer = null;
        paintChoice(null);
        return;
      }
      if (!choiceTimer) choiceTimer = setInterval(pollChoice, CHOICE_POLL_MS);
      if (poll) pollChoice();
    }
    // Shows the menu in the bar: its question, one button per option (the highlighted one is the primary button), and Esc.
    // Hides the bar for no menu. Only repaints when the menu changed, so a button is not rebuilt under a tap.
    function paintChoice(choice) {
      const key = choice ? JSON.stringify(choice) : '';
      if (key === shownKey) return;
      shownKey = key;
      A.clear(bar);
      bar.classList.toggle('hidden', !choice);
      if (!choice) return;
      const q = A.el('div', { class: 'choice-q', text: choice.question || 'Claude is waiting for a choice', title: choice.question || '' });
      const opts = A.el('div', { class: 'choice-opts' });
      for (const o of choice.options) {
        const b = A.el('button', { class: 'btn choice-opt' + (o.n === choice.selected ? ' primary' : ''), type: 'button', title: o.label }, o.label);
        b.addEventListener('click', () => sendChoice(`/api/agents/${A.enc(cur.id)}/choice`, { n: o.n, label: o.label }));
        opts.append(b);
      }
      const esc = A.el('button', { class: 'btn quiet choice-esc', type: 'button', title: 'Cancel this choice (Escape)' }, 'Esc');
      esc.addEventListener('click', () => sendChoice(`/api/agents/${A.enc(cur.id)}/choice/cancel`));
      opts.append(esc);
      bar.append(q, opts);
    }
    // Sends one answer (an option, or Esc). The buttons wait for the answer. The screen the answer leaves is painted, and
    // an answer that was refused says so and asks again.
    async function sendChoice(p, body) {
      if (sending) return;
      sending = true;
      for (const b of bar.querySelectorAll('button')) b.disabled = true;
      let failed = false;
      try {
        const r = await A.post(p, body);
        shownKey = null;
        if (!destroyed) paintChoice(r.choice);
      } catch (err) {
        failed = true;
        if (err.status === 409) A.toast('warn', 'That choice is gone; the screen changed');
        else A.toast('error', 'Could not send the choice: ' + err.message);
      }
      sending = false;
      if (failed && !destroyed) { shownKey = null; pollChoice(); }
    }

    function dims() {
      try { const d = fit.proposeDimensions(); if (d && d.cols > 1 && d.rows > 1) return d; } catch { /* not laid out yet */ }
      return { cols: 120, rows: 40 };
    }

    function connect() {
      if (sock || destroyed) return;
      sock = new A.Sock({
        path: '/term/' + A.enc(cur.id),
        binary: true,
        query: () => { const x = dims(); return { cols: x.cols, rows: x.rows }; },
        noRetry: (code) => code === 4404 || ended,
        onOpen: () => { overlay.classList.add('hidden'); term.reset(); sendResize(); },
        onMessage: (data) => {
          if (typeof data === 'string') term.write(data);
          else term.write(new Uint8Array(data));
        },
        onClose: (code) => {
          if (code === 4404) {
            ended = true;
            A.clear(overlay).append(A.el('div', { class: 'term-ended' }, A.el('h2', { text: 'This terminal session has ended' }),
              A.el('p', { text: 'The agent is not running in tmux any more.' })));
            overlay.classList.remove('hidden');
          }
        },
      });
    }

    function sendResize() {
      if (!sock || !sock.open || !term) return;
      sock.sendJson({ type: 'resize', cols: term.cols, rows: term.rows });
    }

    // The terminal's files load the first time it is shown (lazy.js). The socket opens only once the terminal exists, so no output
    // can come in before it. A load that fails shows a note here, and showing the tab again tries once more.
    function open() {
      if (opened || opening) return;
      opening = true;
      const failed = () => {
        opening = false;
        if (destroyed) return;
        A.clear(overlay).append(A.el('div', { class: 'term-ended' }, A.el('h2', { text: 'The terminal did not load' }),
          A.el('p', { text: 'Show this tab again to try once more.' })));
        overlay.classList.remove('hidden');
      };
      A.lazy.load(['xterm-css', 'xterm', 'xterm-fit']).then(() => {
        // The files are in, but a script that did not start leaves no Terminal behind: that is a failure too.
        if (typeof Terminal !== 'function' || !window.FitAddon) return failed();
        opening = false;
        if (destroyed) return;
        opened = true;
        makeTerm();
        if (active) requestAnimationFrame(focusTerm);
      }, failed);
    }
    function focusTerm() {
      if (!term) return;
      try { fit.fit(); } catch { /* not laid out yet */ }
      term.focus();
    }
    // Copies the selected text. navigator.clipboard is missing on a plain http address that is not localhost, and it can refuse;
    // the textarea does the job then, and the focus goes back to the terminal.
    async function copySelection(text) {
      const clip = navigator.clipboard;
      if (clip && typeof clip.writeText === 'function') {
        try { await clip.writeText(text); return; } catch { /* the textarea below is the last try */ }
      }
      const ok = A.copyThroughTextarea(text);
      if (term) term.focus();
      if (!ok) A.toast('warn', 'The browser blocked the copy. Right-click the selected text to copy it.');
    }
    function makeTerm() {
      term = new Terminal({
        fontSize: (A.state.settings.ui || {}).terminalFontSize || 14, fontFamily: MONO, theme: termTheme(),
        cursorBlink: true, scrollback: 10000, allowProposedApi: true, convertEol: false,
      });
      liveTerms.add(term);
      fit = new FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(holder);
      fit.fit();
      term.onData((data) => { if (sock) sock.sendJson({ type: 'input', data }); });
      term.attachCustomKeyEventHandler((e) => {
        // Ctrl+Shift+C copies the selection (plain Ctrl+C stays an interrupt for the agent).
        if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
          const sel = term.getSelection();
          if (sel) {
            e.preventDefault(); // browsers use the same keys for their developer tools, which would take the focus
            copySelection(sel);
          }
          return false;
        }
        return true;
      });
      term.onResize(() => sendResize());
      ro = new ResizeObserver(A.debounce(() => { if (active && opened) { try { fit.fit(); } catch { /* hidden */ } } }, 40));
      ro.observe(holder);
      connect();
    }

    return {
      el,
      get kind() { return 'headed'; },
      activate() {
        active = true;
        open();
        requestAnimationFrame(focusTerm);
        syncChoicePolling(true);
      },
      deactivate() { active = false; syncChoicePolling(false); },
      update(a) {
        cur = a;
        h.fill(a);
        stopBtn.disabled = !running(a);
        popBtn.disabled = !running(a);
        if (active) syncChoicePolling(true);
      },
      applyFont(size) { if (term) { term.options.fontSize = size; try { fit.fit(); } catch { /* hidden */ } } },
      destroy() {
        destroyed = true;
        syncChoicePolling(false);
        if (sock) sock.close();
        if (ro) ro.disconnect();
        if (term) { liveTerms.delete(term); term.dispose(); }
      },
      // For tests and debugging: what the terminal currently shows.
      text() {
        if (!term) return '';
        const b = term.buffer.active;
        const out = [];
        for (let i = 0; i < b.length; i++) { const l = b.getLine(i); if (l) out.push(l.translateToString(true)); }
        return out.join('\n');
      },
    };
  }

  // ---- headless: log + follow-up -----------------------------------------------------------------
  function logView(agent, tabApi) {
    let cur = agent;
    let timer = null, active = false, loading = false, lastScreen = null;
    let gone = false, fullKey = null;   // gone: the view is destroyed; fullKey: the copy whose full agent was asked for
    const meta = A.el('div', { class: 'log-meta' });
    const log = A.el('pre', { class: 'log', tabindex: '0', text: 'Loading...' });
    const input = A.el('textarea', { class: 'follow-input', rows: 2, placeholder: 'Follow-up for this agent', 'aria-label': 'Follow-up message' });
    const sendBtn = A.el('button', { class: 'btn primary' }, A.icon('send', 18), 'Send follow-up');
    const hint = A.el('div', { class: 'input-hint' });

    const promoteBtn = A.el('button', { class: 'btn', title: 'Continue this session in an interactive terminal tab' }, A.icon('terminal', 18), 'Open as terminal');
    const stopBtn = A.el('button', { class: 'btn' }, A.icon('stop', 18), 'Stop');
    const closeBtn = A.el('button', { class: 'btn', title: 'Close this tab. The agent keeps running.' }, A.icon('x', 18), 'Close tab');
    const h = header(agent, [promoteBtn, stopBtn, closeBtn, removeButton(() => cur)]);

    promoteBtn.addEventListener('click', async () => {
      promoteBtn.disabled = true;
      try { await A.post(`/api/agents/${A.enc(cur.id)}/promote`); } catch (err) { A.toast('error', 'Could not open as terminal: ' + err.message); }
      promoteBtn.disabled = false;
    });
    stopBtn.addEventListener('click', () => stopAgent(cur));
    closeBtn.addEventListener('click', () => tabApi.close(cur.id));
    async function sendFollow() {
      const text = input.value.trim();
      if (!text) return;
      sendBtn.disabled = true;
      try {
        await A.post(`/api/agents/${A.enc(cur.id)}/send`, { text });
        input.value = '';
        A.toast('info', 'Follow-up sent.', 2200);
      } catch (err) { A.toast('error', 'Could not send: ' + err.message); }
      refreshControls();
      refresh();
    }
    sendBtn.addEventListener('click', sendFollow);
    input.addEventListener('keydown', (e) => {
      if (A.enterSends(e)) { e.preventDefault(); sendFollow(); }
    });

    const el = A.el('div', { class: 'view agent-view log-view', dataset: { agent: agent.id } }, h.el, meta,
      A.el('div', { class: 'log-wrap' }, log),
      A.el('div', { class: 'follow' }, input, A.el('div', { class: 'follow-side' }, sendBtn, hint)));

    function refreshControls() {
      const working = cur.status === 'working' || cur.status === 'starting';
      sendBtn.disabled = working || !cur.sessionId;
      input.disabled = working;
      hint.textContent = working ? 'Wait for the agent to finish its turn.' : !cur.sessionId ? 'No session yet to continue.' : A.touchInput() ? 'Tap Send to send' : 'Enter to send';
      promoteBtn.disabled = working || !cur.sessionId;
      stopBtn.disabled = !running(cur);
      A.clear(meta);
      // A copy from the snapshot may be cut (snapshotCopy): it ends in an ellipsis until the full agent is in (fetchFull).
      if (cur.task) meta.append(A.el('div', { class: 'meta-item' }, A.el('b', { text: 'Task ' }), cur.task + (cur.clipped ? '…' : '')));
      if (cur.costUsd !== null && cur.costUsd !== undefined) meta.append(A.el('div', { class: 'meta-item' }, A.el('b', { text: 'Cost ' }), '$' + Number(cur.costUsd).toFixed(2)));
      if (cur.status === 'error' && cur.lastMessage) meta.append(A.el('div', { class: 'meta-item err' }, cur.lastMessage + (cur.clipped ? '…' : '')));
    }
    // A cut copy is replaced by the full agent, once per copy. The copy is kept when the request fails; the next update asks again.
    function fetchFull() {
      if (!cur.clipped) return;
      const key = `${cur.id}|${cur.updatedAt}`;
      if (fullKey === key) return;
      fullKey = key;
      A.fullAgent(cur.id).then((full) => {
        if (gone || !cur.clipped || full.id !== cur.id) return;   // an update that came first is newer
        cur = full;
        refreshControls();
      }, () => { fullKey = null; });
    }

    async function refresh() {
      if (loading) return;
      loading = true;
      try {
        const r = await A.get(`/api/agents/${A.enc(cur.id)}/read`);
        const screen = String((r && r.screen) || '').trim() || 'No output yet.';
        if (screen !== lastScreen) {
          const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
          log.textContent = screen;
          lastScreen = screen;
          if (near) log.scrollTop = log.scrollHeight;
        }
      } catch (err) { if (lastScreen === null) log.textContent = 'Could not read this agent: ' + err.message; }
      loading = false;
    }
    function schedule() {
      clearInterval(timer);
      timer = setInterval(() => { if (active && cur.status === 'working') refresh(); }, 2000);
    }

    refreshControls();
    fetchFull();
    return {
      el,
      get kind() { return 'headless'; },
      activate() { active = true; refresh().then(() => { log.scrollTop = log.scrollHeight; }); schedule(); },
      deactivate() { active = false; },
      update(a) {
        const was = cur.status;
        cur = a;
        h.fill(a);
        refreshControls();
        fetchFull();
        if (was !== a.status || a.status === 'working') { if (active) refresh(); }
      },
      applyFont() {},
      destroy() { gone = true; clearInterval(timer); },
      text() { return log.textContent; },
    };
  }

  A.agentView = (agent, tabApi) => (agent.mode === 'headed' ? terminalView(agent, tabApi) : logView(agent, tabApi));
  A.removeAgent = removeAgent;
  A.agentRunning = running;
})(window.A);
