'use strict';
// Anvil renderer: the gallery of a folder linked to a doc (doclinks.js). It opens in the app's dialog (A.modal), titled with the
// folder's name and the count of pictures in it. The list comes from GET .../folders/<fid>/images, and each picture is fetched
// from .../image?name= only when its thumbnail scrolls into view, at most six at a time, so a big folder does not load all at
// once. A tap on a thumbnail shows it full size inside the gallery, in the shared picture viewer (viewer.js). Closing the
// viewer (Escape, its close button, or a click on the dark part) goes back to the grid. Escape on the grid closes the
// gallery, as it does for every dialog. A picture that fails shows "Couldn't load" and a tap tries again. A video in the folder
// (kind 'video' in the list) is a player tile instead: its own controls play it, a tap does not open the viewer, and the file
// streams from the folder's raw route. An animated GIF or WebP is shown as it is stored, so it keeps moving.
// Loaded after viewer.js and before docchat.js; used by doclinks.js.
(function (A) {
  const MAX_IN_FLIGHT = 6;     // picture requests at once

  // Opens the gallery for one linked folder of a doc. docId is the doc, folder is { id, label, path } from the links area.
  A.gallery = {
    open(docId, folder) {
      const base = `/api/docs/${A.enc(docId)}/folders/${A.enc(folder.id)}`;
      const name = folder.label || folder.path;
      const grid = A.el('div', { class: 'gallery-grid' });
      const full = A.el('div', { class: 'gallery-full hidden' });
      const note = A.el('p', { class: 'gallery-note', text: 'Loading the pictures...' });
      const body = A.el('div', { class: 'gallery' }, note, grid, full);

      // Each picture is fetched once and kept for this gallery. The fetches queue behind a limit of six.
      const pics = new Map();     // picture name -> promise of its data: URL
      const waiting = [];
      let inFlight = 0;
      const pump = () => {
        while (inFlight < MAX_IN_FLIGHT && waiting.length) {
          const run = waiting.shift();
          inFlight++;
          run().finally(() => { inFlight--; pump(); });
        }
      };
      const picture = (pname) => {
        if (!pics.has(pname)) {
          const p = new Promise((resolve, reject) => {
            waiting.push(() => A.get(`${base}/image?name=${A.enc(pname)}`).then((r) => {
              if (!r || !r.data) throw new Error('no data');
              return `data:${r.type || 'image/png'};base64,${r.data}`;
            }).then(resolve, reject));
            pump();
          });
          pics.set(pname, p);
          // A failure is forgotten, so a tap on the cell asks again.
          p.catch(() => pics.delete(pname));
        }
        return pics.get(pname);
      };

      // The address of a file in the folder, on the folder's raw route (with the web token, which a media element needs in the query).
      const rawUrl = (name) => `${A.url}${base}/raw?name=${A.enc(name)}&token=${A.enc(A.token)}`;
      // A video tile: a player that fetches its file only when the tile comes into view (load). It says so when it cannot play.
      const videoTile = (cell) => {
        const v = document.createElement('video');
        v.controls = true;
        v.muted = true;
        v.preload = 'metadata';
        v.playsInline = true;
        v.setAttribute('playsinline', '');
        v.setAttribute('aria-label', cell.dataset.name);
        v.addEventListener('error', () => {
          cell.classList.remove('ready');
          cell.classList.add('failed');
          cell.replaceChildren(A.el('span', { class: 'gal-note', text: "Couldn't play this video" }));
        });
        v.src = rawUrl(cell.dataset.name);
        return v;
      };

      // Draws one picture: a cell with a short note until its thumbnail arrives. A video tile is drawn as a player.
      const load = (cell) => {
        if (cell.classList.contains('ready') || cell.classList.contains('loading')) return;
        if (cell.dataset.kind === 'video') {
          cell.classList.add('ready');
          cell.replaceChildren(videoTile(cell));
          return;
        }
        cell.classList.remove('failed');
        cell.classList.add('loading');
        cell.replaceChildren(A.el('span', { class: 'gal-note', text: 'Loading' }));
        picture(cell.dataset.name).then((url) => {
          cell.classList.remove('loading');
          cell.classList.add('ready');
          cell.replaceChildren(A.el('img', { src: url, alt: cell.dataset.name }));
        }, () => {
          cell.classList.remove('loading');
          cell.classList.add('failed');
          cell.replaceChildren(A.el('span', { class: 'gal-note', text: "Couldn't load" }));
        });
      };
      // A thumbnail is loaded when it comes into view (or at once where IntersectionObserver is missing).
      const observer = 'IntersectionObserver' in window
        ? new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            observer.unobserve(en.target);
            load(en.target);
          }
        }, { rootMargin: '200px' })
        : null;

      // One picture full size, inside the gallery, in the shared viewer. Closing the viewer goes back to the grid.
      let viewer = null;
      const showGrid = () => {
        viewer = null;
        full.classList.add('hidden');
        full.replaceChildren();
        grid.classList.remove('hidden');
      };
      const showFull = (pname) => {
        grid.classList.add('hidden');
        full.classList.remove('hidden');
        viewer = A.viewer.open({
          parent: full, load: () => picture(pname), alt: pname, imgClass: 'gallery-full-img', onClose: showGrid,
        });
      };

      const dialog = A.modal({
        title: name,
        body,
        wide: true,
        onClose: () => {
          if (viewer) viewer.close();
          if (observer) observer.disconnect();
        },
      });
      const heading = dialog.root.querySelector('.modal-head h2');
      const setCount = (n) => {
        if (heading) heading.textContent = `${name} · ${n} picture${n === 1 ? '' : 's'}`;
      };

      A.get(`${base}/images`).then((r) => {
        if (!dialog.root.isConnected) return;
        const list = (r && r.images) || [];
        setCount(list.length);
        if (!list.length) { note.textContent = 'This folder has no pictures.'; return; }
        note.remove();
        for (const img of list) {
          // A video is not a button: its player takes the taps, so it never opens the viewer.
          const video = img.kind === 'video';
          const cell = video
            ? A.el('div', { class: 'gal-cell gal-video', title: img.name, 'aria-label': img.name })
            : A.el('button', { class: 'gal-cell', type: 'button', title: img.name, 'aria-label': img.name });
          cell.dataset.name = img.name;
          if (video) cell.dataset.kind = 'video';
          else {
            cell.addEventListener('click', () => {
              if (cell.classList.contains('ready')) showFull(cell.dataset.name);
              else if (cell.classList.contains('failed')) load(cell);
            });
          }
          cell.append(A.el('span', { class: 'gal-note', text: 'Loading' }));
          grid.append(cell);
          if (observer) observer.observe(cell);
          else load(cell);
        }
      }, (err) => {
        if (!dialog.root.isConnected) return;
        note.textContent = "Couldn't read this folder. " + err.message;
      });

      return dialog;
    },
  };
})(window.A);
