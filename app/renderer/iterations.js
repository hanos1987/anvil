'use strict';
// Anvil renderer: the live Iteration Viewer (server/iterations.js). One component, mount(el, opts), is used by the Views mode
// (studio.js, inside the Anvil page, with no PM chat) and by the pop-out page (iterations.html, which has no PM at all). The
// reference picture fills the left half and the latest iteration the right half, side by side at the same height, each with a
// label (its file name and time). A click on either shows it full size. Under them is a strip of the earlier iterations: a
// click shows one on the right, and "Back to latest" goes back to the live one. The viewer list and the picture list are polled
// every 2 s, paused while the page is hidden. A new picture is loaded first and swapped in only once it has loaded.
(function (A) {
  const POLL_MS = 2000;
  // The viewer last picked on this device (the Views mode's dropdown), so the mode comes back on the same viewer.
  const KEY = 'iterations.viewer';
  const mounted = new Set();

  // A picture's address: the reference (?ref=1) or a listed file (?file=). The page's token rides in the query (as the other raw files do).
  const picUrl = (id, what, v) => `${A.url}/api/iterations/${A.enc(id)}/image?${what}&v=${v}&token=${A.enc(A.token)}`;
  // The time of a picture for its label: the clock time today, the date and time before that.
  function timeText(ms) {
    const d = new Date(ms);
    const today = d.toDateString() === new Date().toDateString();
    return today
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  const fileNameOf = (p) => String(p || '').split(/[\\/]/).pop();

  // The static layout. Names and times are filled in with textContent, never with markup from the server.
  function half(kind, title) {
    return `<figure class="iter-half iter-${kind}">
      <button type="button" class="iter-zoom" disabled><img alt="" hidden><span class="iter-empty" hidden></span></button>
      <figcaption><span class="iter-cap-title">${title}</span><span class="iter-cap-name"></span><time class="iter-cap-time"></time></figcaption>
    </figure>`;
  }

  // Mounts the viewer in el. opts: { view } the viewer id to start on, { standalone } for the pop-out page (no Pop out button).
  // Returns { select(id), unmount() }.
  function mount(el, opts) {
    const o = opts || {};
    const standalone = !!o.standalone;
    const root = document.createElement('div');
    root.className = 'iter';
    root.innerHTML = `<div class="iter-bar">
        <label class="iter-pick"><span class="iter-label">Viewer</span><select class="iter-select"></select></label>
        <span class="iter-counter" aria-live="polite"></span>
        <button type="button" class="iter-latest" hidden>Back to latest</button>
        <span class="iter-note" role="status"></span>
        ${standalone ? '' : '<button type="button" class="iter-popout">Pop out</button>'}
      </div>
      <div class="iter-pair">
        ${half('ref', 'Reference')}
        ${half('new', 'Latest')}
        <p class="iter-msg" hidden></p>
      </div>
      <div class="iter-strip" aria-label="Earlier iterations" hidden></div>
      <div class="iter-full" hidden><div class="iter-full-box"><img alt=""></div></div>`;
    el.append(root);

    const select = root.querySelector('.iter-select');
    const counter = root.querySelector('.iter-counter');
    const note = root.querySelector('.iter-note');
    const latestBtn = root.querySelector('.iter-latest');
    const popBtn = root.querySelector('.iter-popout');
    const msg = root.querySelector('.iter-msg');
    const strip = root.querySelector('.iter-strip');
    const full = root.querySelector('.iter-full');
    const fullImg = full.querySelector('img');
    const figs = { ref: root.querySelector('.iter-ref'), new: root.querySelector('.iter-new') };

    const st = {
      alive: true,
      id: o.view || null,
      viewers: [],
      listKey: '',
      detail: null,
      // 'latest' follows the newest picture; otherwise the file name of the iteration the owner picked.
      pick: 'latest',
      timer: null,
      running: false,
      again: false,
      thumbs: new Map(),
      thumbsOf: null,
    };
    if (!standalone && !st.id) st.id = A.local.get(KEY, null);

    // Fills one half: the picture (loaded first, then swapped in), its caption, or an empty line when there is nothing to show.
    function setHalf(fig, key, src, name, mtime, empty) {
      const img = fig.querySelector('img');
      const emptyEl = fig.querySelector('.iter-empty');
      const zoom = fig.querySelector('.iter-zoom');
      fig.querySelector('.iter-cap-name').textContent = name || '';
      fig.querySelector('.iter-cap-time').textContent = mtime ? timeText(mtime) : '';
      fig.dataset.want = key;
      if (!src) {
        fig.dataset.shown = '';
        img.hidden = true;
        emptyEl.hidden = false;
        emptyEl.textContent = empty;
        zoom.disabled = true;
        return;
      }
      if (fig.dataset.shown === key) return;
      const pre = new Image();
      pre.onload = () => {
        if (fig.dataset.want !== key || !st.alive) return;
        img.src = src;
        img.hidden = false;
        emptyEl.hidden = true;
        fig.dataset.shown = key;
        zoom.disabled = false;
      };
      pre.onerror = () => {
        if (fig.dataset.want !== key || !st.alive) return;
        fig.dataset.shown = '';
        img.hidden = true;
        emptyEl.hidden = false;
        emptyEl.textContent = 'This picture could not be loaded.';
        zoom.disabled = true;
      };
      pre.src = src;
    }

    // The earlier-iterations strip: one thumbnail per listed picture, kept between polls so the scroll position stays.
    function paintStrip(items, viewerId, shownName) {
      if (st.thumbsOf !== viewerId) {
        strip.textContent = '';
        st.thumbs.clear();
        st.thumbsOf = viewerId;
      }
      const names = new Set(items.map((it) => it.name));
      for (const [name, node] of st.thumbs) {
        if (!names.has(name)) {
          node.remove();
          st.thumbs.delete(name);
        }
      }
      const latestName = items.length ? items[items.length - 1].name : null;
      items.forEach((it, i) => {
        let node = st.thumbs.get(it.name);
        if (!node) {
          node = document.createElement('button');
          node.type = 'button';
          node.className = 'iter-thumb';
          node.dataset.name = it.name;
          const img = document.createElement('img');
          img.alt = '';
          img.loading = 'lazy';
          const num = document.createElement('span');
          num.className = 'iter-thumb-n';
          num.textContent = String(it.n);
          node.append(img, num);
          node.addEventListener('click', () => {
            // The newest one goes back to following the live picture; an older one stays put.
            st.pick = it.name === latestName ? 'latest' : it.name;
            paint();
          });
          st.thumbs.set(it.name, node);
        }
        const v = `${it.mtime}-${it.size}`;
        const img = node.querySelector('img');
        if (node.dataset.v !== v) {
          node.dataset.v = v;
          img.src = picUrl(viewerId, `file=${A.enc(it.name)}`, v);
        }
        node.querySelector('.iter-thumb-n').textContent = String(it.n);
        node.classList.toggle('on', it.name === shownName);
        node.setAttribute('aria-label', `Iteration ${it.n}: ${it.name}`);
        if (strip.children[i] !== node) strip.insertBefore(node, strip.children[i] || null);
      });
      strip.hidden = items.length === 0;
    }

    // Brings the left-and-right pair, the counter, the strip and the viewer list in line with the last answer.
    function paint() {
      const d = st.detail;
      select.value = st.id || '';
      if (!st.viewers.length) {
        msg.textContent = 'No iteration viewers yet. Ask the PM to set one up.';
        msg.hidden = false;
        for (const f of Object.values(figs)) f.hidden = true;
        counter.textContent = '';
        latestBtn.hidden = true;
        strip.hidden = true;
        return;
      }
      if (!d) {
        msg.textContent = 'Loading…';
        msg.hidden = false;
        for (const f of Object.values(figs)) f.hidden = true;
        return;
      }
      msg.hidden = true;
      figs.ref.hidden = false;
      figs.new.hidden = false;
      document.title = `Iterations: ${d.viewer.name}`;

      const ref = d.reference;
      const refKey = ref ? `ref:${ref.mtime}-${ref.size}` : 'none';
      setHalf(
        figs.ref,
        `${d.viewer.id}|${refKey}`,
        ref ? picUrl(d.viewer.id, 'ref=1', `${ref.mtime}-${ref.size}`) : '',
        ref ? ref.name : fileNameOf(d.viewer.reference_path),
        ref ? ref.mtime : 0,
        ref ? '' : 'The reference picture is not there (or not inside the allowed folders).'
      );

      const items = d.iterations || [];
      const latest = items.length ? items[items.length - 1] : null;
      if (st.pick !== 'latest' && !items.some((it) => it.name === st.pick)) st.pick = 'latest';
      const shown = st.pick === 'latest' ? latest : items.find((it) => it.name === st.pick);
      const key = shown ? `${d.viewer.id}|${shown.name}|${shown.mtime}-${shown.size}` : 'none';
      setHalf(
        figs.new,
        key,
        shown ? picUrl(d.viewer.id, `file=${A.enc(shown.name)}`, `${shown.mtime}-${shown.size}`) : '',
        shown ? shown.name : '',
        shown ? shown.mtime : 0,
        'No iteration yet.'
      );

      if (!shown) counter.textContent = 'No iteration yet';
      else counter.textContent = `Iteration ${shown.n} of ${d.count}${st.pick === 'latest' ? ' · live' : ''}`;
      latestBtn.hidden = st.pick === 'latest';
      paintStrip(items, d.viewer.id, shown ? shown.name : null);
    }

    function paintSelect() {
      const key = JSON.stringify(st.viewers);
      if (key === st.listKey) return;
      st.listKey = key;
      select.textContent = '';
      if (!st.viewers.length) {
        select.append(new Option('No viewers', ''));
        select.disabled = true;
        return;
      }
      select.disabled = false;
      for (const v of st.viewers) select.append(new Option(v.name, v.id));
    }

    // Keeps the viewer picked when it is still there; otherwise the remembered one, otherwise the first.
    function chooseId() {
      const ids = st.viewers.map((v) => v.id);
      if (st.id && ids.includes(st.id)) return;
      const saved = !standalone ? A.local.get(KEY, null) : null;
      const next = ids.includes(saved) ? saved : ids[0] || null;
      if (next !== st.id) {
        st.id = next;
        st.detail = null;
        st.pick = 'latest';
        strip.textContent = '';
        st.thumbs.clear();
        st.thumbsOf = null;
      }
    }

    // One round: the viewer list, then the picked viewer's pictures. Schedules the next round unless the page is hidden.
    async function poll() {
      if (!st.alive) return;
      if (document.hidden) return;
      st.running = true;
      try {
        const list = await A.http('GET', '/api/iterations');
        if (!st.alive) return;
        st.viewers = Array.isArray(list) ? list : [];
        chooseId();
        paintSelect();
        if (st.id) {
          const d = await A.http('GET', `/api/iterations/${A.enc(st.id)}`);
          if (!st.alive) return;
          st.detail = d;
        } else st.detail = null;
        note.textContent = '';
        paint();
      } catch (e) {
        if (!st.alive) return;
        if (e && e.status === 404 && !st.id) {
          // An older server has no Iteration Viewer routes: nothing to poll.
          note.textContent = 'This Anvil server has no Iteration Viewer yet.';
          st.running = false;
          return;
        }
        if (e && e.status === 404) {
          // The viewer was removed between two polls: the next round picks another one.
          st.detail = null;
          st.id = null;
        } else note.textContent = e && e.status === 401 ? 'Anvil refused the sign-in; reload the page.' : 'Anvil is not reachable right now. Trying again.';
        if (st.viewers.length === 0) paint();
      }
      st.running = false;
      if (!st.alive) return;
      if (st.again) {
        st.again = false;
        kick();
        return;
      }
      if (!document.hidden) st.timer = setTimeout(poll, POLL_MS);
    }

    // Polls now (after a pick, a show or the page coming back), without a second round running beside the first.
    function kick() {
      if (!st.alive) return;
      if (st.running) {
        st.again = true;
        return;
      }
      clearTimeout(st.timer);
      poll();
    }

    // The full-size view: the same picture as the half that was clicked, scrollable; Esc or a click closes it.
    function openFull(fig) {
      const img = fig.querySelector('img');
      if (!fig.dataset.shown || !img.src) return;
      fullImg.src = img.src;
      full.hidden = false;
      full.scrollTop = 0;
      document.addEventListener('keydown', onKey);
    }
    function closeFull() {
      full.hidden = true;
      fullImg.removeAttribute('src');
      document.removeEventListener('keydown', onKey);
    }
    function onKey(e) {
      if (e.key === 'Escape') closeFull();
    }

    select.addEventListener('change', () => {
      st.id = select.value || null;
      st.detail = null;
      st.pick = 'latest';
      strip.textContent = '';
      st.thumbs.clear();
      st.thumbsOf = null;
      if (!standalone && st.id) A.local.set(KEY, st.id);
      paint();
      kick();
    });
    latestBtn.addEventListener('click', () => {
      st.pick = 'latest';
      paint();
    });
    figs.ref.querySelector('.iter-zoom').addEventListener('click', () => openFull(figs.ref));
    figs.new.querySelector('.iter-zoom').addEventListener('click', () => openFull(figs.new));
    full.addEventListener('click', closeFull);
    if (popBtn) {
      popBtn.addEventListener('click', () => {
        if (!st.id) return;
        // In the desktop app the pop-out is its own window; in a browser it is a new tab of the same page.
        if (window.anvil && typeof window.anvil.iterationPopout === 'function') {
          window.anvil.iterationPopout(st.id);
          return;
        }
        const url = new URL('iterations.html', location.href);
        url.search = `?view=${A.enc(st.id)}`;
        window.open(url.href, '_blank');
      });
    }
    const onVis = () => {
      if (!document.hidden) kick();
    };
    document.addEventListener('visibilitychange', onVis);

    const inst = {
      select(id) {
        if (typeof id !== 'string') return;
        st.id = id;
        st.pick = 'latest';
        st.detail = null;
        kick();
      },
      unmount() {
        st.alive = false;
        clearTimeout(st.timer);
        document.removeEventListener('visibilitychange', onVis);
        document.removeEventListener('keydown', onKey);
        mounted.delete(inst);
        root.remove();
      },
    };
    mounted.add(inst);
    kick();
    return inst;
  }

  // Whether this Anvil server has the Iteration Viewer. An older server answers 404 for GET /api/iterations: then the Views
  // entry is hidden. Any other failure keeps the entry (the server may simply be down for a moment).
  let probing = null;
  function probe() {
    if (!probing) {
      probing = A.http('GET', '/api/iterations').then(
        () => true,
        (e) => !(e && e.status === 404)
      );
    }
    return probing;
  }

  // Brings a viewer to the front (the websocket's iterations.show): remembered for this device, and shown by every open view.
  function show(id) {
    if (typeof id !== 'string' || id === '') return;
    A.local.set(KEY, id);
    for (const m of mounted) m.select(id);
  }

  A.iterations = { mount, probe, show };

  // The Views mode of the Studio switcher (studio.js): the viewer fills the whole workspace, with no chat and no left pane.
  if (A.studio) {
    let inst = null;
    A.studio.register('views', {
      enter() {
        inst = mount(A.$('#studio-views'), {});
      },
      leave() {
        if (inst) inst.unmount();
        inst = null;
      },
    });
  }

  // The pop-out page (iterations.html): the viewer named by ?view=, with the theme the app uses.
  const page = document.getElementById('iterations-standalone');
  if (page) {
    const view = new URLSearchParams(location.search).get('view');
    const dark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    A.http('GET', '/api/settings')
      .then((s) => {
        const t = s && s.ui ? s.ui.theme : null;
        const name = t === 'dark' || (t === 'system' && !!(dark && dark.matches)) ? 'dark' : 'light';
        document.documentElement.dataset.theme = name;
      })
      .catch(() => {
        document.documentElement.dataset.theme = 'light';
      });
    mount(page, { standalone: true, view });
  }
})(window.A);
