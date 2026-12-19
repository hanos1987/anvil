'use strict';
// Anvil renderer: settings. Applies the UI settings (text sizes, global shortcut) whenever they change
// and builds the settings dialog. Saving sends only what the dialog edits with PUT /api/settings.
(function (A) {
  const S = (A.settings = {});
  A.MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'];
  // The PM may also run on Fable; [id, label] for the header dropdown.
  // agy/ ids run on the Antigravity CLI (agy); the labels follow `agy models`. Claude Sonnet 5.5 is the default PM.
  // claude2/ ids run the same Claude models on the second account (ui.claude2Usage); the project PM select leaves them out.
  A.PM_MODELS = [['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-haiku-5-5', 'Haiku 5.5'], ['claude-fable-5-1', 'Fable 5.1'], ['claude-fable-5-2', 'Fable 5.2'], ['opencode/glm-5.3-flash-free', 'GLM 5.3 Flash (opencode)'],
    ['local/qwen4-35b-a3b', 'Qwen4 35B-A3B (local)'],
    ['codex/gpt-6.3-astra', 'GPT-6.3 Astra (Codex)'], ['codex/gpt-6.2-astra', 'GPT-6.2 Astra (Codex)'], ['codex/gpt-6.2-sol', 'GPT-6.2 Sol (Codex)'],
    ['muse/muse-spark-1.3', 'Muse Spark 1.3 (Muse)'], ['muse/muse-spark-1.2', 'Muse Spark 1.2 (Muse)'], ['muse/muse-ember-1.1', 'Muse Ember 1.1 (Muse)'],
    ['muse/muse-ember-1.0', 'Muse Ember 1.0 (Muse)'], ['muse/muse-wonder-1.0', 'Muse Wonder 1.0 (Muse)'],
    ['agy/gemini-4-carbon-medium', 'Gemini 4 Carbon'], ['agy/gemini-4-carbon-high', 'Gemini 4 Carbon (High)'], ['agy/gemini-4-carbon-low', 'Gemini 4 Carbon (Low)'],
    ['agy/gemini-4-neon-high', 'Gemini 4 Neon (High)'], ['agy/gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'], ['agy/gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'], ['agy/gemini-4-neon-low', 'Gemini 4 Neon (Low)'],
    ['agy/gemini-4-argon-medium', 'Gemini 4 Argon (Medium)'], ['agy/gemini-4-argon-high', 'Gemini 4 Argon (High)'], ['agy/gemini-4-argon-low', 'Gemini 4 Argon (Low)'],
    ['agy/gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'], ['agy/gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'], ['agy/gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'], ['agy/gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
    ['agy/gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'], ['agy/gemini-pro-orchestrator', 'Orchestrator (Carbon)'], ['agy/gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
    ['agy/gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'], ['agy/gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'], ['agy/gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
    ['agy/claude-opus-5-5-high', 'Claude Opus 5.5 (High)'], ['agy/claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'], ['agy/claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
    ['agy/claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'], ['agy/claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'], ['agy/claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
    ['agy/gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'],
    ['claude2/claude-sonnet-5-5', 'Sonnet 5.5 · Claude 2'], ['claude2/claude-opus-5-5', 'Opus 5.5 · Claude 2'], ['claude2/claude-haiku-5-5', 'Haiku 5.5 · Claude 2'], ['claude2/claude-fable-5-1', 'Fable 5.1 · Claude 2'], ['claude2/claude-fable-5-2', 'Fable 5.2 · Claude 2']];
  A.archiveDays = () => { const v = Number((A.state.settings.ui || {}).archiveAfterDays); return Number.isFinite(v) && v > 0 ? v : 30; };
  // The AI usage providers, in the order the Settings boxes list them: [id, label]. The strip shows the ids saved in
  // ui.usageProviders, in that order (usage.js); with none saved it shows the default ones.
  A.USAGE_PROVIDERS = [['claude', 'Claude'], ['codex', 'Codex'], ['gemini', 'Gemini'], ['openrouter', 'OpenRouter'], ['runpod', 'RunPod'], ['deepseek', 'DeepSeek'], ['nemotron', 'Nemotron'], ['meta', 'Meta'], ['local', 'Local GPU'], ['elevenlabs', 'ElevenLabs']];
  A.USAGE_DEFAULT = ['claude', 'codex', 'gemini', 'openrouter', 'runpod', 'local', 'elevenlabs'];
  A.usageShown = () => { const ids = ((A.state.settings || {}).ui || {}).usageProviders; return Array.isArray(ids) && ids.length ? ids : A.USAGE_DEFAULT; };

  // Theme: 'light' (the default), 'dark', or 'system' (follows the computer). The page's CSS reads html[data-theme];
  // the terminals listen for the 'anvil:theme' event that applyTheme sends whenever it runs.
  const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const themeChoice = () => { const t = (A.state.settings.ui || {}).theme; return t === 'dark' || t === 'system' ? t : 'light'; };
  function applyTheme() {
    const choice = themeChoice();
    const name = choice === 'dark' || (choice === 'system' && !!(darkQuery && darkQuery.matches)) ? 'dark' : 'light';
    document.documentElement.dataset.theme = name;
    document.dispatchEvent(new CustomEvent('anvil:theme', { detail: name }));
  }
  // When the computer switches between light and dark, a 'system' theme follows it at once.
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', () => { if (themeChoice() === 'system') applyTheme(); });

  // Big UI on purpose: the "UI font size" setting (default 15) is scaled up 1.2x for the whole page.
  S.apply = () => {
    const ui = A.state.settings.ui || {};
    const size = Math.min(26, Math.max(10, Number(ui.fontSize) || 15));
    document.documentElement.style.setProperty('--ui', String(size * 1.2));
    applyTheme();
  };

  let lastShortcut = null;
  S.registerShortcut = async () => {
    const acc = (A.state.settings.voice || {}).toggleShortcut || '';
    if (acc === lastShortcut) return;
    lastShortcut = acc;
    if (!window.anvil.setToggleShortcut) return;
    try {
      const ok = await window.anvil.setToggleShortcut(acc);
      if (ok === false) A.toast('warn', `Could not register the global shortcut ${acc}. Another program may be using it.`);
    } catch { /* main process unavailable */ }
  };

  A.on('settings', () => { S.apply(); S.registerShortcut(); });
  A.on('snapshot', () => { S.apply(); S.registerShortcut(); });

  // ---- little form controls --------------------------------------------------------------------
  const select = (options, value) => {
    const s = A.el('select', { class: 'input' }, options.map((o) => {
      const [v, label] = Array.isArray(o) ? o : [o, o];
      return A.el('option', { value: v, text: label });
    }));
    s.value = value;
    if (s.value !== String(value) && value) { s.append(A.el('option', { value, text: value })); s.value = value; }
    return s;
  };
  const toggle = (label, checked, hint) => {
    const cb = A.el('input', { type: 'checkbox' });
    cb.checked = !!checked;
    const row = A.el('label', { class: 'switch-row' }, cb, A.el('span', { class: 'switch' }),
      A.el('span', { class: 'switch-text' }, A.el('span', { text: label }), hint ? A.el('small', { text: hint }) : null));
    return { row, get: () => cb.checked };
  };
  const slider = (min, max, step, value, fmt) => {
    const out = A.el('span', { class: 'range-val' });
    const r = A.el('input', { type: 'range', min, max, step });
    r.value = value;
    const upd = () => { out.textContent = fmt(Number(r.value)); };
    r.addEventListener('input', upd);
    upd();
    return { node: A.el('div', { class: 'range' }, r, out), get: () => Number(r.value) };
  };
  const number = (min, max, value) => {
    const n = A.el('input', { class: 'input', type: 'number', min, max, step: 1 });
    n.value = value;
    return { node: n, get: () => Math.min(max, Math.max(min, Math.round(Number(n.value) || min))) };
  };

  // Turn a keydown into an Electron accelerator, or null if it is not a usable combination yet.
  S.accelerator = (e) => {
    const mods = [];
    if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    let key = null;
    const c = e.code || '';
    if (/^Key[A-Z]$/.test(c)) key = c.slice(3);
    else if (/^Digit\d$/.test(c)) key = c.slice(5);
    else if (/^F\d{1,2}$/.test(c)) key = c;
    else key = ({ Space: 'Space', Enter: 'Return', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' })[c] || null;
    if (!key || !mods.length) return null;
    return [...mods, key].join('+');
  };

  // A button that, when clicked, waits for the next key press. mode 'key' keeps e.key, 'accel' builds a shortcut.
  const keyCapture = (value, mode) => {
    let val = value;
    const btn = A.el('button', { type: 'button', class: 'input key-capture', text: val || 'Not set' });
    let capturing = false;
    const stop = () => { capturing = false; btn.classList.remove('capturing'); btn.textContent = val || 'Not set'; };
    btn.addEventListener('click', () => {
      capturing = true;
      btn.classList.add('capturing');
      btn.textContent = mode === 'accel' ? 'Press a combination, e.g. Ctrl+Alt+Space (Esc cancels)' : 'Press a key (Esc cancels)';
    });
    btn.addEventListener('blur', stop);
    btn.addEventListener('keydown', (e) => {
      if (!capturing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') return stop();
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
      if (mode === 'accel') {
        const acc = S.accelerator(e);
        if (!acc) { btn.textContent = 'Needs a modifier (Ctrl/Alt/Shift) and a key'; return; }
        val = acc;
      } else val = e.key;
      stop();
    });
    return { node: btn, get: () => val };
  };

  // ---- the dialog ------------------------------------------------------------------------------
  S.open = async () => {
    const cur = A.state.settings;
    const pm = cur.pm || {}, ag = cur.agents || {}, vo = cur.voice || {}, ui = cur.ui || {};

    const pmModel = select(A.PM_MODELS, pm.model);
    const pmEvents = toggle('Tell the PM when agents finish or need me', pm.autoEvents !== false);
    const digest = number(0, 120, Number.isFinite(pm.digestMinutes) ? pm.digestMinutes : 10);
    const agModel = select(A.MODELS, ag.model);
    const agMode = select([['headed', 'Headed (a terminal tab)'], ['headless', 'Headless (runs in the background)']], ag.defaultMode || 'headed');
    const agRoot = A.el('input', { class: 'input', type: 'text', value: ag.projectsRoot || '/opt' });
    // The Demo City pilot (server/ppm.js): a PM per listed project, off by default. The list is every active project plus any
    // name already listed. The model list has no opencode or agy models (the server refuses them).
    const pilotOn = toggle('Project PMs on', pm.projectPms === true, 'Each project you tick gets its own PM with its own chat. Off: nothing changes.');
    const listedNow = Array.isArray(pm.projectPmProjects) ? pm.projectPmProjects : [];
    const projectNames = [...new Set([...(A.state.projects || []).filter((p) => !p.archived).map((p) => p.name), ...listedNow])];
    const projectPicks = projectNames.map((name) => ({ name, box: toggle(name, listedNow.includes(name)) }));
    const docTrees = toggle('Doc chats in a project\'s doc tree go to its PM', pm.projectPmDocTrees !== false, 'Off: those doc chats stay with the main PM.');
    const ppmModel = select(A.PM_MODELS.filter(([id]) => !id.startsWith('opencode/') && !id.startsWith('agy/') && !id.startsWith('codex/') && !id.startsWith('muse/') && !id.startsWith('claude2/') && !id.startsWith('local/')), pm.projectPmModel || 'claude-sonnet-5-5');
    const ppmIdle = number(1, 1440, Number.isFinite(pm.projectPmIdleMinutes) ? pm.projectPmIdleMinutes : 15);
    // The local Qwen4 model: minutes with no PM turn before its card is freed (server/local-model.js).
    const localIdle = number(1, 240, pm.local && Number.isFinite(pm.local.idleMinutes) ? pm.local.idleMinutes : 20);
    const drivingPms = select([['main-only', 'Only the main PM'], ['all', 'Every PM']], pm.drivingVoice || 'main-only');

    const speak = toggle('Speak the PM\'s replies', vo.speak !== false);
    const autoSend = toggle('Send what I say right away', vo.autoSend !== false, 'Off: it lands in the message box so you can edit it first.');
    const speaker = number(0, 10, Number.isFinite(vo.speaker) ? vo.speaker : 0);
    const speed = slider(0.8, 1.4, 0.05, vo.speed || 1.05, (v) => v.toFixed(2) + 'x');
    const vad = slider(0.1, 0.9, 0.05, vo.vadThreshold || 0.5, (v) => v.toFixed(2));
    const silence = slider(300, 2000, 50, vo.minSilenceMs || 800, (v) => v + ' ms');
    const pttKey = keyCapture(vo.pttKey || 'F8', 'key');
    const toggleKey = keyCapture(vo.toggleShortcut || 'CommandOrControl+Alt+Space', 'accel');
    // Desktop only: a browser cannot register a global shortcut, so this row is hidden there (see app.css).
    const toggleField = A.field('Global talk shortcut', toggleKey.node, 'Press once to start talking, again to stop. Works from any program.');
    toggleField.classList.add('desktop-only');
    const micSel = A.el('select', { class: 'input' }, A.el('option', { value: '', text: 'System default' }));
    const fontUi = slider(11, 22, 1, ui.fontSize || 15, (v) => v + ' px');
    const fontTerm = slider(10, 26, 1, ui.terminalFontSize || 14, (v) => v + ' px');
    const themeSel = select([['light', 'Light'], ['dark', 'Dark'], ['system', 'System']], ui.theme || 'light');
    const linkSel = select([['ask', 'Ask each time'], ['tab', 'Open in Anvil tab'], ['browser', 'Open in default browser']], ui.linkOpen || 'ask');
    const archiveDays = number(1, 3650, A.archiveDays());
    // One switch per usage provider; ticked means the top bar shows it.
    const usageShown = A.usageShown();
    const usagePicks = A.USAGE_PROVIDERS.map(([id, label]) => ({ id, box: toggle(label, usageShown.includes(id)) }));
    // Account 2's usage: on unless it was turned off. The server reads its token only while this is on.
    const claude2Box = toggle('Show Claude 2 usage (reads that account\'s token)', ui.claude2Usage !== false);

    // Mic list: labels only appear once the page has had mic permission, so ask quietly if needed.
    (async () => {
      try {
        let devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        if (devs.length && !devs[0].label) {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
          devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        }
        const saved = A.local.get('micDevice', '');
        devs.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
          .forEach((d) => micSel.append(A.el('option', { value: d.deviceId, text: d.label || 'Microphone' })));
        micSel.value = saved;
        if (micSel.value !== saved) micSel.value = '';
      } catch (err) {
        micSel.append(A.el('option', { value: '', text: 'No microphone found' }));
      }
    })();

    const section = (title, ...rows) => A.el('section', { class: 'set-section' }, A.el('h3', { text: title }), A.el('div', { class: 'set-grid' }, ...rows));

    // The About credit at the foot of the dialog. The name shows the version the backend reports (its health check
    // needs no sign-in); if that call fails, the name stays on its own.
    const aboutName = A.el('span', { text: 'Anvil' });
    A.get('/api/health').then((h) => { if (h && h.version) aboutName.textContent = 'Anvil ' + h.version; }).catch(() => { /* just the name */ });
    const voiceUrl = 'https://huggingface.co/kyutai/pocket-tts-without-voice-cloning';
    const about = A.el('section', { class: 'set-section', id: 'settings-about' },
      A.el('h3', { text: 'About' }),
      A.el('p', { class: 'set-about' }, aboutName),
      A.el('p', { class: 'set-about' }, 'Voice: Pocket TTS by Kyutai (kyutai/pocket-tts-without-voice-cloning), licensed CC-BY-4.0 — ',
        A.el('a', { href: voiceUrl, target: '_blank', rel: 'noopener', text: voiceUrl })));

    // Places: names for addresses or ranges (see the hint). A row is a name box, a range box and a remove button. The
    // server keeps at most PLACE_MAX of them and says so when it refuses a bad one, which the Save error shows.
    const PLACE_MAX = 50;
    const placeList = A.el('div', { class: 'place-list' });
    const placeAdd = A.el('button', { class: 'btn small', type: 'button' }, A.icon('plus', 14), 'Add place');
    // Turns the Add button off once the list is full.
    const placeFull = () => { placeAdd.disabled = placeList.children.length >= PLACE_MAX; };
    // One place as a row of boxes; its remove button takes the row out of the list (nothing is saved until Save).
    const placeRow = (p) => {
      const name = A.el('input', { class: 'input place-name', type: 'text', maxlength: 30, placeholder: 'Name, e.g. work', 'aria-label': 'Place name', value: p.name || '' });
      const range = A.el('input', { class: 'input place-range', type: 'text', placeholder: 'Address or range, e.g. 203.0.113.0/24', 'aria-label': 'Address or range', value: p.range || '' });
      const remove = A.el('button', { class: 'icon-btn', type: 'button', title: 'Remove place', 'aria-label': 'Remove place' }, A.icon('x', 16));
      const row = A.el('div', { class: 'place-row' }, name, range, remove);
      remove.addEventListener('click', () => { row.remove(); placeFull(); });
      return row;
    };
    for (const p of Array.isArray(cur.places) ? cur.places : []) placeList.append(placeRow(p));
    placeAdd.addEventListener('click', () => {
      const row = placeRow({ name: '', range: '' });
      placeList.append(row);
      placeFull();
      row.querySelector('.place-name').focus();
    });
    placeFull();
    // The places as typed. A row left empty is dropped; anything else goes to the server, which checks it.
    const placesFromForm = () => [...placeList.querySelectorAll('.place-row')]
      .map((row) => ({ name: row.querySelector('.place-name').value.trim(), range: row.querySelector('.place-range').value.trim() }))
      .filter((p) => p.name || p.range);
    const placesSection = A.el('section', { class: 'set-section', id: 'settings-places' },
      A.el('h3', { text: 'Places' }),
      A.el('p', { class: 'field-hint place-hint', text: 'Name an address or range so Anvil can say where you are: for example work, or 203.0.113.0/24 as home.' }),
      placeList,
      A.el('div', { class: 'place-add' }, placeAdd));

    // The first-run steps again (setup.js): the settings dialog closes first, so the flow sits over the page alone.
    const firstRunSection = A.el('section', { class: 'set-section', id: 'settings-first-run' },
      A.el('h3', { text: 'First run' }),
      A.el('p', { class: 'field-hint', text: 'Log in an agent again, or change what Anvil may do.' }),
      A.el('div', { class: 'setup-reopen' },
        A.el('button', { class: 'btn small', type: 'button', id: 'fr-agents', onclick: () => { m.close(); A.setup.open(1); } }, 'Plug in an agent'),
        A.el('button', { class: 'btn small', type: 'button', id: 'fr-perms', onclick: () => { m.close(); A.setup.open(2); } }, 'Choose what Anvil may do')));
    const err = A.el('div', { class: 'form-error hidden' });
    const save = A.el('button', { class: 'btn primary', type: 'button' }, 'Save');
    const body = A.el('div', { class: 'modal-body settings-body' },
      A.el('div', { class: 'settings-scroll' },
        section('Project Manager',
          A.field('PM model', pmModel, 'Applies after the PM restarts (it does that by itself).'), pmEvents.row,
          A.field('Agent update digest (minutes)', digest.node, 'Routine agent check-ins are batched; 0 sends every one at once.'),
          A.field('Local model sleeps after idle (minutes)', localIdle.node, 'Qwen4 on the local card stops after this long with no PM turn and gives its GPU back to the jobs it paused.')),
        section('Project PMs',
          pilotOn.row,
          // Not A.field: the list of switches would sit inside a label.
          A.el('div', { class: 'field', style: { gridColumn: '1 / -1' } },
            A.el('span', { class: 'field-label', text: 'Projects with a PM' }),
            ...(projectPicks.length ? projectPicks.map((p) => p.box.row) : [A.el('span', { class: 'field-hint', text: 'No projects yet.' })]),
            A.el('span', { class: 'field-hint', text: 'Changes show after Save.' })),
          docTrees.row,
          A.field('Project PM model', ppmModel, 'Used when a project PM starts.'),
          A.field('Sleep after idle (minutes)', ppmIdle.node, 'A project PM sleeps after this long with nothing to do, and wakes when it has work.'),
          A.field('Driving mode speaks', drivingPms, 'Only the main PM, or every PM. Project PMs report to the main PM when driving.')),
        section('Agents',
          A.field('Default model', agModel), A.field('Default mode', agMode),
          A.field('New projects go in', agRoot)),
        section('Voice',
          speak.row, autoSend.row,
          A.field('Voice (speaker 0 to 10)', speaker.node), A.field('Speaking speed', speed.node),
          A.field('Speech detection sensitivity (hands-free)', vad.node, 'Higher means it needs clearer speech.'),
          A.field('Pause that ends a sentence (hands-free)', silence.node),
          A.field('Hold-to-talk key', pttKey.node), toggleField,
          A.field('Microphone', micSel)),
        section('Interface',
          A.field('Theme', themeSel, 'System follows the computer\'s light or dark setting.'),
          A.field('When I click a link', linkSel, 'Ask each time shows the choice at the link. Remember my choice in that popup sets this too.'),
          A.field('Text size', fontUi.node), A.field('Terminal text size', fontTerm.node),
          A.field('Offer to archive projects idle for (days)', archiveDays.node, 'Shows an Archive? button on projects nobody has worked on for this long.'),
          // Not A.field: its label would wrap the switches, and a label cannot hold other labels.
          A.el('div', { class: 'field', style: { gridColumn: '1 / -1' } },
            A.el('span', { class: 'field-label', text: 'Usage strip shows' }),
            ...usagePicks.map((p) => p.box.row),
            A.el('span', { class: 'field-hint', text: 'Untick the ones you do not use. Changes show after Save. With none ticked, the usual ones show.' })),
          A.el('div', { class: 'field', style: { gridColumn: '1 / -1' } }, claude2Box.row)),
        placesSection,
        firstRunSection,
        about),
      A.el('div', { class: 'modal-actions' }, err,
        A.el('button', { class: 'btn', type: 'button', onclick: () => m.close() }, 'Cancel'), save));

    const m = A.modal({ title: 'Settings', body, wide: true });
    save.addEventListener('click', async () => {
      const patch = {
        pm: {
          model: pmModel.value, autoEvents: pmEvents.get(), digestMinutes: digest.get(),
          projectPms: pilotOn.get(), projectPmProjects: projectPicks.filter((p) => p.box.get()).map((p) => p.name),
          projectPmDocTrees: docTrees.get(), projectPmModel: ppmModel.value, projectPmIdleMinutes: ppmIdle.get(), drivingVoice: drivingPms.value,
          local: { idleMinutes: localIdle.get() },
        },
        agents: { model: agModel.value, defaultMode: agMode.value, projectsRoot: agRoot.value.trim() || '/opt' },
        voice: {
          speak: speak.get(), autoSend: autoSend.get(), speaker: speaker.get(), speed: speed.get(),
          vadThreshold: vad.get(), minSilenceMs: silence.get(), pttKey: pttKey.get(), toggleShortcut: toggleKey.get(),
        },
        ui: {
          theme: themeSel.value, fontSize: fontUi.get(), terminalFontSize: fontTerm.get(), archiveAfterDays: archiveDays.get(),
          linkOpen: linkSel.value,
          usageProviders: usagePicks.filter((p) => p.box.get()).map((p) => p.id),
          claude2Usage: claude2Box.get(),
        },
        places: placesFromForm(),
      };
      // The browser has no shortcut row, so it must not write the default back: that would turn the
      // shortcut on for the desktop app too. Leave the saved value alone.
      if (window.anvil.web) delete patch.voice.toggleShortcut;
      save.disabled = true;
      try {
        const saved = await A.put('/api/settings', patch);
        A.state.settings = saved && saved.pm ? saved : { ...cur, ...patch };
        if (A.local.get('micDevice', '') !== micSel.value) { A.local.set('micDevice', micSel.value); A.voice.resetMic(); }
        A.emit('settings', A.state.settings);
        A.toast('info', 'Settings saved.', 2500);
        m.close();
      } catch (e) {
        save.disabled = false;
        err.textContent = 'Could not save: ' + e.message;
        err.classList.remove('hidden');
      }
    });
  };
})(window.A);
