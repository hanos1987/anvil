'use strict';
// Anvil renderer: a website tab. A page opens in a frame under a small address bar: type an address and press Enter,
// reload, or open the page in the real browser. Many sites refuse to be shown inside another app, so the first time a tab
// is shown the server is asked whether the site allows a frame. If it does not, the tab streams the site from the home PC
// instead (webstream.js). "Stream this site" switches to the stream at any time, and "Back to normal view" goes back to the
// frame. In Electron, app/main.js lifts the headers that block frames. A streamed page has a Real Chrome toggle: on, the home
// PC runs the real Chrome (it plays protected video); off, the lighter, faster browser. A.webView(tab, tabApi) returns the view,
// and A.normalizeWebUrl turns what was typed into an address.
(function (A) {
  // What a page in the frame may do: scripts, forms, pop-ups and downloads. It keeps its own origin, so it cannot
  // reach Anvil's page or its data.
  const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';
  const NOT_AN_ADDRESS = 'That does not look like a web address. Try something like example.com.';
  const STREAM_LABEL = 'Streamed from your home PC';

  // Turns typed text into an address. A bare host (example.com) gets https://. Only http and https are accepted.
  // Returns { url } on success, or { error } with the words to show.
  A.normalizeWebUrl = (text) => {
    const typed = String(text || '').trim();
    if (!typed) return { error: 'Type a web address first.' };
    const full = typed.includes('://') ? typed : 'https://' + typed;
    let u;
    try { u = new URL(full); } catch { return { error: NOT_AN_ADDRESS }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Only web addresses (http or https) can be opened.' };
    if (!u.hostname || u.username || u.password) return { error: NOT_AN_ADDRESS };
    return { url: u.href };
  };

  // The view of one website tab. The page loads the first time its tab is shown, so restored tabs cost nothing
  // until they are used.
  A.webView = (entry, tabApi) => {
    let url = entry.url;
    let loaded = false;
    // 'frame': the site in the iframe. 'stream': the site streamed from the home PC.
    let mode = 'frame';
    let stream = null;
    const input = A.el('input', { class: 'web-url', type: 'text', value: url, inputmode: 'url', spellcheck: 'false', autocomplete: 'off', title: 'Press Enter to go to this address', 'aria-label': 'Web address' });
    const reload = A.el('button', { class: 'icon-btn web-reload', type: 'button', title: 'Reload this page', 'aria-label': 'Reload this page' }, A.icon('refresh', 18));
    const streamBtn = A.el('button', { class: 'btn small web-stream-btn', type: 'button', title: 'Show this site as a stream from your home PC', 'aria-label': 'Stream this site' }, A.icon('globe', 16), A.el('span', { class: 'web-stream-text', text: 'Stream this site' }));
    // On a phone the words are hidden (app.css) and the icon alone shows; the name stays on the button.
    const outside = A.el('button', { class: 'btn small web-open', type: 'button', title: 'Open this page in your web browser', 'aria-label': 'Open in browser' }, A.icon('popout', 16), A.el('span', { class: 'web-open-text', text: 'Open in browser' }));
    const frame = A.el('iframe', { class: 'web-frame', title: 'Web page', sandbox: SANDBOX, referrerpolicy: 'no-referrer' });
    const bar = A.el('div', { class: 'web-bar' }, reload, input, streamBtn, outside);
    const note = A.el('div', { class: 'web-note', text: 'Page blank? Some sites refuse to be shown inside another app; use Stream this site, or Open in browser.' });
    // The bar under a streamed page: the label, Back and Forward, the picture quality, and the way back to the frame.
    const back = A.el('button', { class: 'icon-btn web-stream-back', type: 'button', title: 'Back', 'aria-label': 'Back', disabled: true }, A.icon('chevron', 18));
    const forward = A.el('button', { class: 'icon-btn web-stream-forward', type: 'button', title: 'Forward', 'aria-label': 'Forward', disabled: true }, A.icon('chevron', 18));
    const quality = A.el('select', { class: 'web-quality', title: 'Picture quality', 'aria-label': 'Picture quality' },
      ...A.webStreamQualities.map(([v, label]) => A.el('option', { value: v, text: label })));
    quality.value = A.webStreamQuality();
    // The sound: a speaker to mute or turn it on, and a volume. They show once the picture has come (see onLive in showStream).
    const speaker = A.el('button', { class: 'icon-btn web-sound hidden', type: 'button', title: 'Turn sound on', 'aria-label': 'Turn sound on' }, A.icon('speakerOff', 18));
    const volume = A.el('input', { class: 'web-volume hidden', type: 'range', min: '0', max: '100', step: '1', title: 'Volume', 'aria-label': 'Volume' });
    // Real Chrome: pressed while the home PC runs the real browser for this page (the state comes from the stream, see syncEngine).
    // On a phone the words are hidden (app.css) and the icon alone shows; the name stays on the button.
    const realBtn = A.el('button', { class: 'btn small web-real', type: 'button', title: 'Use real Google Chrome on your home PC: plays protected video like Netflix. Off: the lighter, faster browser.', 'aria-label': 'Real Chrome', 'aria-pressed': 'false' }, A.icon('video', 16), A.el('span', { class: 'web-real-text', text: 'Real Chrome' }));
    const normal = A.el('button', { class: 'btn small web-normal', type: 'button', title: 'Show the page in a frame instead', 'aria-label': 'Back to normal view' }, A.el('span', { text: 'Back to normal view' }));
    const streamBar = A.el('div', { class: 'web-stream-bar hidden' }, A.el('span', { class: 'web-stream-label', text: STREAM_LABEL }), back, forward, quality, realBtn, speaker, volume, normal);
    const el = A.el('div', { class: 'view web-view', dataset: { tab: entry.id } }, bar, note, streamBar, frame);

    // Whether the site lets itself be shown in a frame. A failed check lets the frame try, as it did before.
    async function frameOk(to) {
      // The desktop app lifts the headers that block frames (app/main.js), so it only asks for a quick answer: a site that needs
      // the real Chrome still goes straight to the stream there. The web client asks as it always did.
      const desktop = !!(window.anvil && !window.anvil.web);
      try {
        const r = await A.get('/api/web/embeddable?url=' + A.enc(to) + (desktop ? '&quick=1' : ''));
        return r.embeddable !== false;
      } catch (e) {
        return true;
      }
    }

    // Shows the site in the frame. The address is used now, and the tab keeps it for the next time.
    function showFrame() {
      mode = 'frame';
      if (stream) stream.close();
      if (stream) stream.el.classList.add('hidden');
      streamBar.classList.add('hidden');
      note.classList.remove('hidden');
      frame.classList.remove('hidden');
      loaded = true;
      frame.src = url;
    }

    // The speaker and the volume follow the stream's sound: the icon, the label, and whether the button works at all.
    function syncSound(s) {
      const sounding = s.on && !s.muted;
      speaker.replaceChildren(A.icon(sounding ? 'speaker' : 'speakerOff', 18));
      speaker.disabled = !s.supported;
      const label = !s.supported ? 'Sound is not supported in this browser' : sounding ? 'Mute sound' : 'Turn sound on';
      speaker.title = label;
      speaker.setAttribute('aria-label', label);
      volume.value = String(s.volume);
    }

    // The Real Chrome toggle follows the engine the home PC runs this page on (pressed for the real browser).
    function syncEngine(e) {
      realBtn.setAttribute('aria-pressed', e && e.real ? 'true' : 'false');
    }

    // Shows the site streamed from the home PC. The stream is made the first time, and reopened after that.
    function showStream() {
      mode = 'stream';
      loaded = true;
      frame.src = 'about:blank';
      frame.classList.add('hidden');
      note.classList.add('hidden');
      streamBar.classList.remove('hidden');
      if (!stream) {
        stream = A.webStream({
          url,
          onUrl: streamMoved,
          // The sound controls show once a picture has come, and go again when the stream is closed.
          onLive: (on) => { speaker.classList.toggle('hidden', !on); volume.classList.toggle('hidden', !on); },
          onSound: syncSound,
          onEngine: syncEngine,
        });
        el.appendChild(stream.el);
        syncSound(stream.soundState());
      }
      stream.el.classList.remove('hidden');
      stream.go(url);
    }

    // The first show of an address in frame mode: the server decides between the frame and the stream.
    async function show(to) {
      loaded = true;
      const ok = await frameOk(to);
      // The address may have changed while the check ran; the newer one wins.
      if (to !== url) return;
      if (ok) showFrame();
      else showStream();
    }

    // The stream reports where the page has gone: the address bar, the tab, and the Back and Forward buttons follow.
    function streamMoved(info) {
      back.disabled = !info.canBack;
      forward.disabled = !info.canForward;
      if (!info.url || info.url === url || info.url === 'about:blank') return;
      url = info.url;
      if (document.activeElement !== input) input.value = url;
      tabApi.setWeb(entry.id, url);
    }

    // Goes to an address: the stream goes there when it is streamed, and the frame checks it first otherwise.
    function go(to) {
      url = to;
      input.value = to;
      tabApi.setWeb(entry.id, to);
      if (mode === 'stream') {
        loaded = true;
        stream.go(to);
        return;
      }
      show(to);
    }

    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      const r = A.normalizeWebUrl(input.value);
      if (r.error) {
        A.toast('warn', r.error);
        return;
      }
      go(r.url);
    });
    reload.addEventListener('click', () => {
      if (mode === 'stream') { stream.reload(); return; }
      loaded = true;
      frame.src = url;
    });
    streamBtn.addEventListener('click', () => {
      if (mode === 'stream') { stream.go(url); return; }
      showStream();
    });
    back.addEventListener('click', () => { if (stream) stream.back(); });
    forward.addEventListener('click', () => { if (stream) stream.forward(); });
    quality.addEventListener('change', () => { if (stream) stream.setQuality(quality.value); });
    // Pressed means Real Chrome is on: a press turns it off (the light browser), and a press while it is off turns it on.
    realBtn.addEventListener('click', () => {
      if (stream) stream.setEngine(realBtn.getAttribute('aria-pressed') === 'true' ? 'fast' : 'real');
    });
    speaker.addEventListener('click', () => { if (stream) stream.toggleMute(); });
    volume.addEventListener('input', () => { if (stream) stream.setVolume(Number(volume.value)); });
    normal.addEventListener('click', () => showFrame());
    outside.addEventListener('click', () => window.open(url, '_blank', 'noopener'));

    return {
      el,
      // Goes to an address from outside the bar (a link opened in this tab): the same as typing it and pressing Enter.
      go,
      activate() {
        // The stream stays open while another Anvil tab is on screen; showing it again only shows the picture again.
        if (mode === 'stream') { if (stream) stream.setShown(true); return; }
        if (!loaded) show(url);
      },
      // A tab that is not on screen stops sending its pictures; the page and its sound keep going on the home PC.
      deactivate() { if (stream) stream.setShown(false); },
      update() {},
      destroy() { if (stream) stream.destroy(); },
    };
  };
})(window.A);
