'use strict';
// Anvil renderer: the desktop control switch, at the right end of the top bar. It shows whether the Project
// Manager may see and drive the owner's desktop. One click switches control off at once. Turning it back on asks first.
// The backend keeps the switch (and logs every change); this file only draws it and asks the server to change it.
// The button is hidden when the backend says computer use is not available, or is an older backend without the route.
(function (A) {
  const D = (A.desktop = { btn: null, label: null, enabled: null, available: false, busy: false, gone: false, timer: null });
  const POLL_MS = 5000;

  // The button's own styles, injected once. Colours come from the tokens in app.css.
  const CSS = `
.desk-brand { grid-area: brand; justify-self: end; display: flex; align-items: center; gap: 8px; min-width: 0; }
.desk-switch { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 999px; background: transparent; border: 1px solid var(--line-2); color: var(--dim); font-size: .78rem; font-weight: 600; line-height: 1; white-space: nowrap; }
.desk-switch:hover:not(:disabled) { background: var(--card); color: var(--text); }
.desk-switch:disabled { opacity: .6; cursor: progress; }
.desk-switch.off { color: var(--red); border-color: var(--red); background: rgba(255, 100, 100, .1); }
.desk-switch.off:hover:not(:disabled) { background: rgba(255, 100, 100, .18); color: var(--red); }
.desk-switch .ico { width: 16px; height: 16px; }
@media (max-width: 760px) {
  .desk-switch { width: 32px; height: 32px; padding: 0; justify-content: center; }
  .desk-switch .desk-label { display: none; }
}`;

  // A monitor icon, drawn here because util.js has none. Same style as the other icons (stroke = currentColor).
  function monitorIcon() {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'ico');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.9');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.innerHTML = '<rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M9 20h6M12 16v4"/>';
    return s;
  }

  // Draws the button from D.enabled and D.available.
  function draw() {
    if (!D.btn) return;
    const on = D.enabled !== false;
    D.btn.classList.toggle('hidden', !D.available);
    D.btn.classList.toggle('off', !on);
    D.btn.setAttribute('aria-pressed', String(on));
    D.label.textContent = on ? 'Computer on' : 'Computer off';
    D.btn.setAttribute('aria-label', on ? 'Turn off computer use' : 'Turn on computer use');
    D.btn.title = on
      ? 'The Project Manager can see and control your desktop. Click to switch that off now.'
      : 'Computer use is off: the Project Manager cannot see or touch your desktop. Click to let it again.';
  }

  // Takes the server's switch state (the same shape from GET and from POST) and draws it.
  function apply(data) {
    if (!data) return;
    D.available = data.available !== false;
    D.enabled = data.enabled !== false;
    draw();
  }

  // Reads the switch from the backend. An older backend has no such route: the button goes away for good.
  async function load() {
    if (D.gone) return;
    try {
      apply(await A.get('/api/desktop'));
    } catch (err) {
      if (err.status === 404) {
        D.gone = true;
        clearInterval(D.timer);
        D.available = false;
        draw();
      }
    }
  }

  // The click: off takes effect at once; on asks the owner first.
  async function toggle() {
    if (D.busy || !D.btn) return;
    const turnOn = D.enabled === false;
    if (turnOn) {
      const yes = await A.confirm('Desktop control', 'Let the Project Manager control your desktop again?', 'Turn on');
      if (!yes) return;
    }
    D.busy = true;
    D.btn.disabled = true;
    try {
      apply(await A.post('/api/desktop/enabled', { enabled: turnOn }));
    } catch (err) {
      A.toast('error', 'Could not change desktop control: ' + err.message, 5000);
      load();
    } finally {
      D.busy = false;
      D.btn.disabled = false;
    }
  }

  // Builds the button, puts it in the brand cell at the right end of the top bar, and starts the 5 s check.
  function init() {
    const bar = document.getElementById('topbar');
    if (!bar) return;
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.append(style);

    D.label = A.el('span', { class: 'desk-label', text: 'Desktop on' });
    D.btn = A.el('button', {
      id: 'desktop-switch', class: 'desk-switch hidden', type: 'button', 'aria-label': 'Desktop control',
      'aria-pressed': 'true', onclick: toggle,
    }, monitorIcon(), D.label);

    // The button sits alone in the brand slot of the top bar's grid (the wordmark stays on the left, in the menu group).
    const brand = A.el('div', { class: 'desk-brand' });
    brand.append(D.btn);
    A.$('#system-summary-button').before(brand);

    // A desktop action in the PM transcript changes what the button should show, so check straight away.
    A.on('pm.entry', (entry) => {
      if (entry && typeof entry.text === 'string' && entry.text.startsWith('desktop:')) load();
    });
    load();
    D.timer = setInterval(load, POLL_MS);
  }

  document.addEventListener('DOMContentLoaded', init);
})(window.A);
