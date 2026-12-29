'use strict';
// Anvil renderer: inline players for audio and video files in the transcript. A file the player takes (kindOf) shows a
// player instead of its chip: audio gets one compact row, video a 16:9 box with a control bar and a big play button
// while paused. The download button is the chip's tap (A.files.attach). The media is read from the backend's raw
// route with the token in the query, because a media element cannot send headers. A player whose connection broke loads
// again by itself and goes on where it was. One that cannot play swaps for a line, a Try again and the download button.
// Nothing plays on its own. Loaded after files.js and before pm.js.
(function (A) {
  const AUDIO_EXT = ['.mp3', '.wav', '.ogg', '.m4a', '.flac'];
  const VIDEO_EXT = ['.mp4', '.webm', '.mov'];
  // The marks the player draws itself. A.icon has the rest (download, speaker, speakerOff).
  const PATHS = {
    play: '<path d="M7.5 5.2v13.6L18.5 12z" fill="currentColor"/>',
    pause: '<rect x="6.5" y="5.5" width="4" height="13" rx="1" fill="currentColor"/><rect x="13.5" y="5.5" width="4" height="13" rx="1" fill="currentColor"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  };

  // 'audio' or 'video' for a file the player takes, or null (the file keeps its chip). The extension decides first, as
  // on the server; a type that starts with audio/ or video/ decides only when the extension says nothing.
  function kindOf(file) {
    const name = String(file.name || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    if (AUDIO_EXT.includes(ext)) return 'audio';
    if (VIDEO_EXT.includes(ext)) return 'video';
    const type = String(file.type || '').toLowerCase();
    if (type.startsWith('audio/')) return 'audio';
    if (type.startsWith('video/')) return 'video';
    return null;
  }

  // The address the media element loads: the backend's raw route, with the token in the query.
  const url = (id) => A.url + '/api/pm/files/' + A.enc(id) + '/raw?token=' + A.enc(A.token);

  // m:ss, or h:mm:ss past an hour. A length not known yet (NaN, Infinity) reads as 0:00.
  function clock(sec) {
    const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  // One of PATHS as an inline SVG, drawn the same way A.icon draws its marks.
  function icon(name) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ico');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.9');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = PATHS[name];
    return s;
  }

  // A round button with an icon. Its hit area is 40 px (see chat.css).
  const button = (cls, label, ico) => A.el('button', { class: 'media-btn ' + cls, type: 'button', title: label, 'aria-label': label }, ico);

  // The file's name and size above the player, like the chip's text, and the download button that goes with it. The size gives
  // way to the percent while the file is fetched, and a Retry button shows when it stopped.
  function headAndDownload(file) {
    const label = A.el('span', { class: 'media-size' });
    const retry = A.el('button', { class: 'dl-retry', type: 'button', text: 'Retry' });
    const dl = button('media-dl', 'Download ' + (file.name || 'file'), A.icon('download', 18));
    A.files.attach(dl, file, label, retry);
    return { head: A.el('div', { class: 'media-head' }, A.el('span', { class: 'media-name', text: file.name || 'file' }), label, retry), dl };
  }

  // How often a player loads again by itself, and the waits before it. A broken connection (2) gets all of them. "Not
  // supported" (4) is also what a refused first request looks like, so it gets one. A file that does not decode (3) gets none.
  const RELOAD_WAITS = [1000, 3000, 6000];
  const RELOADS = { 2: RELOAD_WAITS.length, 4: 1 };

  // The player for one audio or video file, as an element for the transcript.
  function player(file) {
    const video = kindOf(file) === 'video';
    // Nothing is fetched until the player comes near the screen (A.onScreen), so a long chat does not pull every file on open.
    // Until then the element has no source; Play sets it at once. Without IntersectionObserver the source is set now.
    const lazy = 'IntersectionObserver' in window;
    // The media element has no controls of its own: the page draws them all, so both kinds look the same.
    const media = A.el(video ? 'video' : 'audio', { preload: lazy ? 'none' : 'metadata', playsinline: true });
    let sourced = false;
    const source = () => {
      if (sourced) return;
      sourced = true;
      media.setAttribute('preload', 'metadata');
      media.setAttribute('src', url(file.id));
    };
    const playBtn = button('media-play', 'Play', icon('play'));
    const seek = A.el('input', { class: 'media-seek', type: 'range', min: '0', max: '0', step: '0.1', value: '0', 'aria-label': 'Seek' });
    const time = A.el('span', { class: 'media-time' });
    const muteBtn = button('media-mute', 'Mute', A.icon('speaker', 18));
    const vol = A.el('input', { class: 'media-vol', type: 'range', min: '0', max: '1', step: '0.05', value: '1', 'aria-label': 'Volume' });
    const { head, dl } = headAndDownload(file);
    // Video only: the big play button in the middle while paused, and the full screen button on the bar.
    const bigBtn = video ? button('media-big', 'Play', icon('play')) : null;
    const fsBtn = video ? button('media-fs', 'Full screen', icon('expand')) : null;
    // The part that takes the keys and goes full screen: the video box, or the audio row.
    const body = video
      ? A.el('div', { class: 'media-box', tabindex: '0', 'aria-label': 'Video player' }, media, bigBtn,
        A.el('div', { class: 'media-bar' }, seek, playBtn, time, muteBtn, vol, fsBtn, dl))
      : A.el('div', { class: 'media-row', tabindex: '0', 'aria-label': 'Audio player' }, media, playBtn, seek, time, muteBtn, vol, dl);
    const wrap = A.el('div', { class: 'media-player ' + (video ? 'media-video' : 'media-audio') }, head, body);

    // Swaps the player for a line, a Try again and the download button, once. The media stops first.
    let failed = false;
    function swap() {
      if (failed) return;
      failed = true;
      media.pause();
      const again = A.el('button', { class: 'dl-retry', type: 'button', text: 'Try again' });
      const parts = headAndDownload(file);
      const card = A.el('div', { class: 'media-fail' }, parts.head,
        A.el('div', { class: 'media-fail-row' },
          A.el('span', { class: 'media-fail-text', text: "Can't play this in Anvil. Download it instead." }), again, parts.dl));
      again.addEventListener('click', () => card.replaceWith(player(file)));
      wrap.replaceWith(card);
    }
    // A play() that fails swaps the player, except one a pause interrupted on purpose. A source that failed has media.error
    // set, and its error event decides.
    const broke = (err) => { if (!(err && err.name === 'AbortError') && !media.error) swap(); };

    // The error event: loads the file again after a short wait and goes on at the same second, or swaps the player.
    let reloads = 0;
    let wanted = false;      // the owner pressed Play and has not paused since
    function onError() {
      if (failed) return;
      if (reloads >= ((media.error && RELOADS[media.error.code]) || 0)) { swap(); return; }
      const at = media.currentTime;
      setTimeout(() => {
        media.addEventListener('loadedmetadata', () => { if (at) media.currentTime = at; }, { once: true });
        media.load();
        if (wanted) { const p = media.play(); if (p && p.catch) p.catch(() => {}); }
      }, RELOAD_WAITS[reloads++]);
    }

    // Play and pause, from the buttons, a click on the picture, or the space bar on the focused player.
    function toggle() {
      if (!media.paused) { wanted = false; media.pause(); return; }
      wanted = true;
      source();
      const p = media.play();
      if (p && p.catch) p.catch(broke);
    }

    // The play state: the button shows the other action, and the wrapper gets .playing (hides the big button).
    function sync() {
      const on = !media.paused && !media.ended;
      wrap.classList.toggle('playing', on);
      for (const b of [playBtn, bigBtn]) {
        if (!b) continue;
        b.replaceChildren(icon(on ? 'pause' : 'play'));
        b.setAttribute('aria-label', on ? 'Pause' : 'Play');
        b.title = on ? 'Pause' : 'Play';
      }
    }

    // The time: "m:ss / m:ss" (the length is 0 until the file says what it is), or Loading while playback waits for data.
    let loading = false;
    const showTime = () => { time.textContent = loading ? 'Loading' : clock(media.currentTime) + ' / ' + clock(media.duration); };
    const setLoading = (on) => { loading = on; showTime(); };

    // The volume: the range follows the element, and the mute button shows a speaker with or without a cross.
    function volSync() {
      const off = media.muted || media.volume === 0;
      vol.value = String(media.volume);
      muteBtn.replaceChildren(A.icon(off ? 'speakerOff' : 'speaker', 18));
      muteBtn.setAttribute('aria-label', media.muted ? 'Unmute' : 'Mute');
      muteBtn.title = media.muted ? 'Unmute' : 'Mute';
    }

    // Full screen on the box (the video and its bar); Escape leaves it by itself.
    if (fsBtn) {
      const fullEl = () => document.fullscreenElement || document.webkitFullscreenElement;
      const fsSync = () => {
        const on = fullEl() === body;
        fsBtn.replaceChildren(icon(on ? 'shrink' : 'expand'));
        fsBtn.setAttribute('aria-label', on ? 'Leave full screen' : 'Full screen');
        fsBtn.title = on ? 'Leave full screen' : 'Full screen';
      };
      body.addEventListener('fullscreenchange', fsSync);
      body.addEventListener('webkitfullscreenchange', fsSync);
      fsBtn.addEventListener('click', () => {
        let p;
        if (fullEl() === body) p = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen();
        else p = body.requestFullscreen ? body.requestFullscreen() : body.webkitRequestFullscreen();
        Promise.resolve(p).catch(() => {});
      });
      if (!(body.requestFullscreen || body.webkitRequestFullscreen)) fsBtn.hidden = true;
    }

    // The media events and the controls.
    media.addEventListener('play', sync);
    media.addEventListener('pause', sync);
    // A pause from outside the page (a headset button, the lock screen) counts too.
    media.addEventListener('pause', () => { if (media.paused) wanted = false; });
    media.addEventListener('ended', sync);
    media.addEventListener('ended', () => { wanted = false; });
    media.addEventListener('error', onError);
    media.addEventListener('waiting', () => setLoading(true));
    for (const ev of ['playing', 'canplay', 'pause', 'error']) media.addEventListener(ev, () => setLoading(false));
    media.addEventListener('loadedmetadata', () => {
      seek.max = Number.isFinite(media.duration) ? media.duration : 0;
      showTime();
    });
    // The scrub bar follows the playback, but not while the owner is dragging it: the change event ends the drag.
    let scrubbing = false;
    media.addEventListener('timeupdate', () => {
      if (!scrubbing) seek.value = String(media.currentTime);
      showTime();
    });
    media.addEventListener('volumechange', volSync);
    seek.addEventListener('input', () => { scrubbing = true; media.currentTime = Number(seek.value); showTime(); });
    seek.addEventListener('change', () => { scrubbing = false; });
    vol.addEventListener('input', () => { media.muted = false; media.volume = Number(vol.value); });
    muteBtn.addEventListener('click', () => { media.muted = !media.muted; volSync(); });
    playBtn.addEventListener('click', toggle);
    if (bigBtn) bigBtn.addEventListener('click', toggle);
    if (video) media.addEventListener('click', toggle);
    // The space bar toggles play when the player itself has the focus (not a button inside it, which takes space as a click).
    body.addEventListener('keydown', (e) => {
      if (e.target !== body || e.key !== ' ') return;
      e.preventDefault();
      toggle();
    });

    // The source is set when the player is on screen (at once where the browser has no IntersectionObserver).
    A.onScreen(wrap, source);
    sync();
    volSync();
    showTime();
    return wrap;
  }

  A.media = { kindOf, url, player };
})(window.A);
