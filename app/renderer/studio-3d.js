'use strict';
// Anvil renderer: Studio's 3D mode (registered with studio.js). The viewport is Studio's own scene3d.js (public/scene3d.js,
// v0.17.0, MIT), kept as close to it as possible: it draws the server's scene with three.js, and turns clicks and gizmo drags
// back into commands, so the PM sees the same scene data. three.js is one generated file (three-bundle.js, window.AnvilThree)
// loaded when 3D mode is first needed: when the mode is entered, or when the PM asks to look while another mode or Home shows.
// What Anvil changed:
// - The toolbar, the scene list, the history and the selection bar are built here (Studio's were in app.js), and every command
//   goes to POST /api/studio/action.
// - Frames are drawn only when something changed, and none while 3D mode is not on show. Play mode draws while it runs. When
//   WebGL runs on the CPU, there is no smoothing, the land draws less, and the picture is coarse while the camera moves.
// - Models come as data (GET /api/studio/3d/asset/<file>) and are parsed here; what is inside them (buffers, textures) is
//   decoded without fetch, since the page's CSP allows no blob: or data: fetches.
// - A look (3d_look) is asked with studio.image_op, as Image mode's work is, and answered on its route.
// - A land can be open under the scene (studio-3d-land.js): layers in the left pane, clicks point at its things, the gizmo
//   moves its props and circles, play mode walks on it. Its changes are commands, as everything else is.
// The PM is told what the owner points at with the view context (selected(): "o3 'north wall'", or a land id like "p120"); the server
// says what that is.
(function (A) {
  const TOOL_NAMES = { select: 'Select', move: 'Move', rotate: 'Rotate', scale: 'Scale', box_select: 'Box select' };
  const TOOL_KEYS = { q: 'select', w: 'move', e: 'rotate', r: 'scale', b: 'box_select' };
  const SHAPES = ['box', 'sphere', 'cylinder', 'cone', 'plane', 'torus', 'capsule'];
  const DEG = Math.PI / 180;
  // The most one look picture may be (the server's and the PM's cap is the same).
  const MAX_PICTURE_BYTES = 1536 * 1024;
  // An asset dragged from the Media strip (studio-common.js).
  const DRAG_TYPE = 'application/x-anvil-asset';
  // Bump when the way models are measured changes, so old readings get redone.
  const MEASURE_VERSION = 2;
  // A scene object's id; every other id is a thing on the open land.
  const SCENE_ID = /^o\d+$/;
  const LAYER_NAMES = {
    terrain: 'Terrain', props: 'Props', colliders: 'Collision circles', bare: 'Bare circles (nothing drawn)', building: 'Building ground, nothing drawn',
    bridges: 'Bridges', art: 'Painted map', roads: 'Roads', minimap: 'Minimap', mismatch: 'Minimap vs buildings', edges: 'Ground edges',
    biomes: 'Biome edges', graves: 'Graves', camps: 'Camps and places', cover: 'Fields and cover', signs: 'Signs', water: 'Water',
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  let on = false;            // 3D mode is on show
  let tool = 'select';       // the cursor tool
  let serverTool = null;     // the server's tool3d when it was last seen (a change from the PM is taken up here)
  let localSel = null;       // an object just picked, before the server confirms it ('' is "nothing")
  let pointed = null;        // what T in play mode last pointed at: { id, note }
  let lastSelected = '';     // what selected() last said, so a change is reported to the server
  let view = null;           // the viewport once made; false when WebGL can't start
  let making = null;         // the promise of making it
  let shownAssets = '';      // the models the "Add model" list was last built from
  let captures = Promise.resolve(); // looks are answered one at a time
  const els = {};

  const state = () => A.studioCommon.state;
  const run = (name, input) => A.studioCommon.run(name, input);
  const selId = () => (localSel !== null ? localSel : (state() && state().selected3d) || '');
  const objectOf = (id) => (state() && state().scene ? state().scene.objects.find((o) => o.id === id) : null) || null;
  const landId = (id) => !!id && !SCENE_ID.test(id);
  const openLand = () => (state() && state().land && !state().land.error ? state().land : null);
  const isModel = (a) => a.type === 'model' && /^assets\/[^/]+\.(glb|gltf)$/i.test(a.url);

  // ---- picking and pointing ------------------------------------------------------------------------

  // Selects at once on this page; the server follows.
  function select(id) {
    localSel = id;
    paintSelection();
    if (view) view.sync(state());
    A.studio.refreshLeft();
    report();
    return run('3d_select', { id }).then(async (answer) => {
      // The answer can be here before the state message with the pick in it: the state is asked for then, so the pick does not
      // drop out in between (the PM would be told that nothing is pointed at).
      if (localSel === id && answer !== null && state() && (state().selected3d || '') !== id) await A.studioCommon.loadState();
      if (localSel !== id) return;
      localSel = null;
      if (view && on) view.sync(state());
    });
  }

  // What the PM is told the owner points at: "o3 'north wall'" or a land id, and how far away it was when the owner pointed in play mode.
  function selected() {
    const id = selId();
    const o = objectOf(id);
    if (!o && !(landId(id) && openLand())) return '';
    const note = pointed && pointed.id === id ? ` (${pointed.note})` : '';
    return `${o ? `${o.id} '${o.name}'` : id}${note}`.slice(0, 160);
  }
  // Tells the server when that line has changed.
  function report() {
    const now = selected();
    if (now === lastSelected) return;
    lastSelected = now;
    if (on) A.tabs.reportView();
  }

  function pickTool(t) {
    tool = t;
    paintTools();
    if (view) view.sync(state());
    return run('set_tool', { tool: t, mode: '3d' });
  }

  // Graves, ground and the like can be pointed at but not changed.
  const removable = (id) => SCENE_ID.test(id) || /^(p|n|c|nc|b)\d+$/.test(id);
  function removeSelected() {
    const id = selId();
    if (id && removable(id)) run('3d_remove', { id });
  }
  function toggleCollision() {
    const id = selId();
    const has = view && view.land.collisionOf(id);
    if (has !== null && has !== undefined) run('3d_collider', { id, on: !has });
  }
  function duplicateSelected() {
    const id = selId();
    if (id) run('3d_duplicate', { id }).then(selectAdded);
  }
  // The new object is selected, so it can be moved at once.
  function selectAdded(text) {
    const m = /\b([on]\d+)\b/.exec(text || '');
    if (m) select(m[1]);
  }

  // ---- models: parsed here, with everything inside them decoded without fetch -----------------------

  function base64Bytes(text) {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function dataBytes(uri) {
    const comma = uri.indexOf(',');
    const body = uri.slice(comma + 1);
    return /;base64$/i.test(uri.slice(0, comma)) ? base64Bytes(body) : new TextEncoder().encode(decodeURIComponent(body));
  }

  // A GLTFLoader plugin. GLTFLoader's own way reads a data: buffer with fetch and a texture inside the file through a blob:
  // address, and the page's CSP refuses both. Anything that points outside the file is refused.
  const embedded = (THREE) => (parser) => {
    const outside = () => Promise.reject(new Error('This model points at other files.'));
    const loadBuffer = parser.loadBuffer.bind(parser);
    parser.loadBuffer = (index) => {
      const { uri } = parser.json.buffers[index];
      if (uri === undefined) return loadBuffer(index);
      return uri.startsWith('data:') ? Promise.resolve(dataBytes(uri).buffer) : outside();
    };
    parser.loadImageSource = (index) => {
      if (parser.sourceCache[index] !== undefined) return parser.sourceCache[index].then((t) => t.clone());
      const def = parser.json.images[index];
      const uri = typeof def.uri === 'string' ? def.uri : '';
      let bytes;
      if (def.bufferView !== undefined) bytes = parser.getDependency('bufferView', def.bufferView);
      else bytes = uri.startsWith('data:') ? Promise.resolve(dataBytes(uri)) : outside();
      const type = def.mimeType || (/^data:([^;,]+)/.exec(uri) || [])[1] || 'image/png';
      const loaded = bytes
        .then((b) => createImageBitmap(new Blob([b], { type }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
        .then((bitmap) => {
          const texture = new THREE.Texture(bitmap);
          texture.needsUpdate = true;
          texture.userData.mimeType = type;
          return texture;
        });
      parser.sourceCache[index] = loaded;
      return loaded;
    };
    return { name: 'ANVIL_embedded_data' };
  };

  // An uploaded model's bytes.
  async function modelBytes(url) {
    const m = /^assets\/([^/]+)$/.exec(url);
    if (!m) throw new Error('Only uploaded models open here.');
    const r = await A.get(`/api/studio/3d/asset/${A.enc(decodeURIComponent(m[1]))}`);
    if (!r || typeof r.data !== 'string') throw new Error('The model did not load.');
    return dataBytes(r.data).buffer;
  }

  // ---- the viewport (Studio's scene3d.js) ----------------------------------------------------------

  // Whether WebGL here is worked out on the CPU (no graphics card in use).
  function onTheCpu() {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return false;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software/i.test(name);
  }

  // Makes the viewport in #three-viewport, or null when this browser can't start WebGL.
  function makeViewport(THREE) {
    const host = els.viewport;
    const slow = onTheCpu();
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: !slow });
    } catch {
      return null;
    }
    const sharp = slow ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(sharp);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    const canvas = renderer.domElement;
    host.prepend(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 2000);
    camera.position.set(6, 5, 8);

    scene.add(new THREE.HemisphereLight(0xdfe7ff, 0x2a2622, 1.1));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(5, 10, 4);
    scene.add(sun);
    const grid = new THREE.GridHelper(40, 40, 0x50586a, 0x2c313b);
    scene.add(grid);
    const axes = new THREE.AxesHelper(1);
    scene.add(axes);
    const land = A.studioLand.create({
      THREE,
      scene,
      slow,
      parse: (bytes) => new Promise((ok, fail) => loader.parse(bytes, '', (g) => ok(g.scene), fail)),
      changed: () => {
        paintSelection(); // what is pointed at may have changed with the land
        requestDraw();
      },
      status: (text) => {
        els.progress.textContent = text;
        els.progress.classList.toggle('hidden', !text);
      },
    });
    let framedLand = ''; // the land this camera has been placed for
    let seenGoto = 0;

    const orbit = new THREE.OrbitControls(camera, canvas);
    orbit.enableDamping = true;
    orbit.target.set(0, 0.5, 0);
    orbit.update();

    const gizmo = new THREE.TransformControls(camera, canvas);
    const gizmoHelper = gizmo.getHelper();
    scene.add(gizmoHelper);
    gizmo.addEventListener('dragging-changed', (e) => (orbit.enabled = !e.value));

    const selBox = new THREE.Box3Helper(new THREE.Box3(), 0xf0a33c);
    selBox.visible = false;
    scene.add(selBox);
    // The box selection: a yellow dot over each prop or circle picked (state().land.selected, box-select.mjs).
    const picksGeo = new THREE.BufferGeometry();
    const picks = new THREE.Points(picksGeo, new THREE.PointsMaterial({ color: 0xffe600, size: 9, sizeAttenuation: false, depthTest: false }));
    picks.frustumCulled = false;
    picks.renderOrder = 10;
    picks.visible = false;
    scene.add(picks);

    // ---- drawing, only when something changed ----
    let queued = 0;
    let frames = 0;
    let last = 0;
    function requestDraw() {
      if (!queued && on) queued = requestAnimationFrame(draw);
    }
    function draw(now) {
      queued = 0;
      const dt = Math.min(Math.max(0, now - last) / 1000, 0.05);
      last = now;
      if (!on || host.offsetParent === null) {
        stopPlay(); // left 3D mode
        return;
      }
      if (play.on) {
        if (!play.frozen) stepPlay(dt);
        placePlayCamera();
        refreshSelection();
      } else {
        orbit.update(); // while the camera still glides, this asks for the next frame
        if (gizmo.dragging) refreshSelection();
      }
      land.cull(camera);
      // On the CPU with a land open: half the pixels while the camera is moving, all of them once it rests.
      const ratio = slow && land.shown && (orbiting || (play.on && !play.frozen && play.keys.size)) ? sharp / 2 : sharp;
      if (ratio !== renderer.getPixelRatio()) renderer.setPixelRatio(ratio);
      renderer.render(scene, camera);
      frames++;
      if (play.on && !play.frozen) requestDraw();
    }
    let orbiting = false;
    orbit.addEventListener('start', () => (orbiting = true));
    orbit.addEventListener('end', () => {
      orbiting = false;
      requestDraw();
    });
    orbit.addEventListener('change', requestDraw);
    gizmo.addEventListener('change', requestDraw);
    canvas.addEventListener('webglcontextrestored', requestDraw);

    // One drag = one history step. The object stays where you left it while the
    // server saves it, even if an older state arrives in between.
    const pendingXform = new Set();
    const FIELD = { translate: 'position', rotate: 'rotation', scale: 'scale' };
    const r3 = (n) => Math.round(n * 1000) / 1000;
    const within = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    // A land prop or circle, moved by the gizmo: only what changed is sent. Moving along the ground sends [x, z], so it stays on it.
    let grabbed = null;
    gizmo.addEventListener('mouseDown', () => {
      const node = gizmo.object;
      grabbed = node ? { position: node.position.clone(), scale: node.scale.x } : null;
    });
    function landDrag(node) {
      const id = node.userData.id;
      const input = { id };
      if (gizmo.mode === 'translate') {
        const { x, y, z } = node.position;
        if (grabbed && node.position.distanceTo(grabbed.position) < 0.005) return;
        input.position = node.userData.kind === 'collider' || (grabbed && Math.abs(y - grabbed.position.y) < 0.005) ? [r3(x), r3(z)] : [r3(x), r3(y), r3(z)];
      } else if (gizmo.mode === 'rotate') {
        input.rotation = [0, r3((2 * Math.atan2(node.quaternion.y, node.quaternion.w)) / DEG), 0];
      } else {
        // Land props scale evenly: the axis that was pulled decides.
        const was = grabbed ? grabbed.scale : 1;
        const s = r3(within(Math.abs(node.scale.toArray().reduce((a, b) => (Math.abs(b - was) > Math.abs(a - was) ? b : a), was)), 0.001, 1000));
        input.scale = [s, s, s];
      }
      run('3d_update', input).then((done) => { if (done === null) sync(state()); });
    }

    gizmo.addEventListener('mouseUp', () => {
      const node = gizmo.object;
      if (node && land.proxy === node) return landDrag(node);
      const o = node && objectOf(node.userData.id);
      if (!o) return;
      const field = FIELD[gizmo.mode];
      const value = field === 'position' ? node.position.toArray().map((n) => r3(within(n, -10000, 10000)))
        : field === 'rotation' ? [node.rotation.x, node.rotation.y, node.rotation.z].map((a) => r3(a / DEG))
          : node.scale.toArray().map((n) => r3(within(Math.abs(n), 0.001, 1000)));
      if (value.every((n, i) => n === r3(o[field][i]))) return;
      pendingXform.add(o.id);
      run('3d_update', { id: o.id, [field]: value }).then((done) => {
        pendingXform.delete(o.id);
        if (done === null) sync(state()); // refused: back to where it is
      });
    });

    // Unit shapes, matching the sizes in server/studio/scene.mjs.
    const GEO = {
      box: () => new THREE.BoxGeometry(1, 1, 1),
      sphere: () => new THREE.SphereGeometry(0.5, 32, 16),
      cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 32),
      cone: () => new THREE.ConeGeometry(0.5, 1, 32),
      plane: () => new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
      torus: () => new THREE.TorusGeometry(0.35, 0.15, 16, 48).rotateX(Math.PI / 2),
      capsule: () => new THREE.CapsuleGeometry(0.3, 1, 8, 16),
    };

    const nodes = new Map(); // object id -> { node, key }
    const loader = new THREE.GLTFLoader();
    loader.register(embedded(THREE));
    const modelCache = new Map(); // url -> Promise<gltf scene>
    let loadingModels = 0; // models still downloading, so a capture can wait for them

    function loadModel(url) {
      if (!modelCache.has(url)) {
        const loading = modelBytes(url).then((bytes) => new Promise((ok, fail) => loader.parse(bytes, '', (g) => ok(g.scene), fail)));
        loading.catch(() => modelCache.delete(url)); // the next look at it tries again
        modelCache.set(url, loading);
      }
      return modelCache.get(url);
    }

    function makeNode(o, S) {
      if (o.kind !== 'model') {
        const mat = new THREE.MeshStandardMaterial({ color: o.color, roughness: 0.8, side: o.kind === 'plane' ? THREE.DoubleSide : THREE.FrontSide });
        return new THREE.Mesh(GEO[o.kind](), mat);
      }
      const g = new THREE.Group();
      const asset = S.assets.find((a) => a.id === o.asset_id);
      if (!asset) return g;
      loadingModels++;
      loadModel(asset.url)
        .finally(() => loadingModels--)
        .then((src) => {
          // Plain clone() leaves a rigged (skinned) mesh tied to the original
          // skeleton, which is never in the scene, so the copy draws nowhere.
          // SkeletonUtils gives each copy its own bones.
          const copy = THREE.SkeletonUtils.clone(src);
          // Measure before parenting, so the size and center are the model's own,
          // not shifted by where the object already sits in the scene.
          copy.updateMatrixWorld(true);
          copy.traverse((n) => {
            if (n.isSkinnedMesh) {
              n.skeleton.update(); // bone matrices are empty until the first render
              n.boundingBox = null;
              n.boundingSphere = null;
            }
          });
          const m = S.measured && S.measured[o.id];
          if (!m || m.v !== MEASURE_VERSION || m.asset_id !== o.asset_id) {
            const box = new THREE.Box3().setFromObject(copy, true);
            if (!box.isEmpty()) {
              const size = box.getSize(new THREE.Vector3()).toArray();
              const center = box.getCenter(new THREE.Vector3()).toArray();
              // No toast when refused: the object may be gone by now.
              A.post('/api/studio/action', { name: '3d_report_bounds', input: { id: o.id, asset_id: o.asset_id, size, center, v: MEASURE_VERSION } }).catch(() => {});
            }
          }
          g.add(copy);
          refreshSelection();
          requestDraw();
        })
        .catch(() => A.toast('warn', `Couldn't load ${asset.name} in the viewport.`));
      return g;
    }

    // A shape's own geometry and material are freed; a model's are shared with the cache.
    function drop(node) {
      if (gizmo.object === node) gizmo.detach();
      scene.remove(node);
      if (node.isMesh) {
        node.geometry.dispose();
        node.material.dispose();
      }
    }

    function sync(S) {
      if (!S || !S.scene) return;
      scene.background = new THREE.Color(S.scene.background);
      const seen = new Set();
      for (const o of S.scene.objects) {
        seen.add(o.id);
        const key = o.kind === 'model' ? `model:${o.asset_id}` : o.kind;
        let entry = nodes.get(o.id);
        if (entry && entry.key !== key) {
          drop(entry.node);
          entry = null;
        }
        if (!entry) {
          entry = { node: makeNode(o, S), key };
          entry.node.userData.id = o.id;
          scene.add(entry.node);
          nodes.set(o.id, entry);
        }
        const n = entry.node;
        if ((gizmo.object !== n || !gizmo.dragging) && !pendingXform.has(o.id)) {
          n.position.fromArray(o.position);
          n.rotation.set(o.rotation[0] * DEG, o.rotation[1] * DEG, o.rotation[2] * DEG, 'XYZ');
          n.scale.fromArray(o.scale);
        }
        if (n.material && o.kind !== 'model') n.material.color.set(o.color);
        n.name = o.name;
      }
      for (const [id, entry] of nodes) {
        if (!seen.has(id)) {
          drop(entry.node);
          nodes.delete(id);
        }
      }
      // The open land, under the scene. When it has to load first, this runs again once it is there.
      const loaded = land.apply(S.land);
      if (land.loading) loaded.then(() => sync(state()), () => {});
      else loaded.catch(() => {});
      grid.visible = axes.visible = !land.shown;
      const far = land.shown ? 6000 : 2000;
      if (camera.far !== far) {
        camera.far = far;
        camera.near = land.shown ? 0.3 : 0.05;
        camera.updateProjectionMatrix();
      }
      placeForLand(S.land);
      // The box selection, lifted a little so each dot shows above its prop.
      const marks = land.shown && S.land && S.land.selected ? S.land.selected : [];
      picks.visible = marks.length > 0;
      if (marks.length) {
        const at = new Float32Array(marks.length * 3);
        marks.forEach(([x, y, z], i) => at.set([x, y + 0.8, z], i * 3));
        picksGeo.setAttribute('position', new THREE.BufferAttribute(at, 3));
      }
      const id = localSel !== null ? localSel : S.selected3d;
      land.select(land.shown && landId(id) ? id : '');
      attachGizmo(id);
      refreshSelection();
      requestDraw();
    }

    function attachGizmo(id) {
      if (gizmo.object && !gizmo.object.parent) gizmo.detach(); // the land made its selected object again
      const held = land.proxy;
      const sel = held && held.userData.id === id ? held : id && nodes.get(id) && nodes.get(id).node;
      const circle = sel === held && !!held && held.userData.kind === 'collider';
      const mode = circle ? (tool === 'move' ? 'translate' : null) : { move: 'translate', rotate: 'rotate', scale: 'scale' }[tool];
      if (sel && mode && on && !play.on) {
        if (gizmo.object !== sel) gizmo.attach(sel);
        gizmo.setMode(mode);
        // A circle stays on the ground; a land prop only turns about y.
        const turning = sel === held && mode === 'rotate';
        gizmo.showX = gizmo.showZ = !turning;
        gizmo.showY = !circle;
      } else if (gizmo.object) gizmo.detach();
    }

    // Puts the camera over the land: the whole of it, or looking down at one place from the south.
    function goTo(x, z, height = 45) {
      const y = land.heightAt(x, z);
      orbit.target.set(x, y, z);
      camera.position.set(x, y + height, z + height * 1.2);
      orbit.update();
      requestDraw();
    }
    function overview() {
      const s = land.size;
      if (!s) return;
      orbit.target.set(s.x, 0, s.z);
      camera.position.set(s.x, s.half * 1.3, s.z + s.half * 1.3);
      orbit.update();
      requestDraw();
    }
    // A land is framed once when it first shows, then the view goes where the PM turns it (3d_goto).
    function placeForLand(st) {
      if (!land.shown) {
        if (!st) framedLand = '';
        return;
      }
      if (framedLand !== land.name) {
        framedLand = land.name;
        overview();
        A.studio.refreshLeft();
        paintTools();
      }
      if (st.goto && st.goto.seq !== seenGoto) {
        seenGoto = st.goto.seq;
        goTo(st.goto.x, st.goto.z);
      }
    }

    function refreshSelection() {
      const id = selId();
      const sel = id && nodes.get(id) && nodes.get(id).node;
      const spot = !sel && land.shown ? land.boxOf(id) : null;
      selBox.visible = !!sel || !!spot;
      if (sel) selBox.box.setFromObject(sel);
      else if (spot) selBox.box.copy(spot);
    }

    // ---- clicking ----
    const ray = new THREE.Raycaster();
    const rayAt = (e) => {
      const r = canvas.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    };
    // The object a ray hit belongs to (a model's meshes are deep inside its node).
    const owner = (hit) => {
      let n = hit.object;
      while (n && !n.userData.id) n = n.parent;
      return n;
    };

    // Click to select and point. A drag (orbiting) isn't a click, and neither is a press on the gizmo's handles.
    let down = null;
    canvas.addEventListener('pointerdown', (e) => {
      down = e.button === 0 ? { x: e.clientX, y: e.clientY, handle: !!(gizmo.object && gizmo.axis) } : null;
    });
    // Box select: with that tool a press starts a rectangle, and the orbit camera waits so the drag does not turn the view.
    let box = null; // { x0, y0, x1, y1, mode } in pixels, while the rectangle is dragged
    const band = A.el('div', { class: 'three-band hidden' });
    band.style.cssText = 'position:absolute;pointer-events:none;border:1px dashed #ffe600;background:rgba(255,230,0,.12);';
    host.append(band);
    const round2 = (n) => Math.round(n * 100) / 100;
    function paintBand() {
      const show = !!box && Math.hypot(box.x1 - box.x0, box.y1 - box.y0) > 4;
      band.classList.toggle('hidden', !show);
      if (!show) return;
      const h = host.getBoundingClientRect();
      band.style.left = `${Math.min(box.x0, box.x1) - h.left}px`;
      band.style.top = `${Math.min(box.y0, box.y1) - h.top}px`;
      band.style.width = `${Math.abs(box.x1 - box.x0)}px`;
      band.style.height = `${Math.abs(box.y1 - box.y0)}px`;
    }
    canvas.addEventListener('pointerdown', (e) => {
      if (tool !== 'box_select' || play.on || e.button !== 0) return;
      box = { x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, mode: e.shiftKey ? 'add' : e.ctrlKey || e.metaKey ? 'remove' : 'replace' };
      orbit.enabled = false;
      canvas.setPointerCapture(e.pointerId);
    }, true);
    canvas.addEventListener('pointermove', (e) => {
      if (!box) return;
      box.x1 = e.clientX;
      box.y1 = e.clientY;
      paintBand();
    });
    canvas.addEventListener('pointercancel', () => {
      box = null;
      if (!play.on) orbit.enabled = !gizmo.dragging;
      paintBand();
    });
    // The ground under the rectangle's corners is what the pick covers: exact on flat ground, close on the land's hills.
    function boxPick(drawn) {
      const r = canvas.getBoundingClientRect();
      const polygon = [];
      for (const [x, y] of [[drawn.x0, drawn.y0], [drawn.x1, drawn.y0], [drawn.x1, drawn.y1], [drawn.x0, drawn.y1]]) {
        ray.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), camera);
        const over = land.shown ? land.groundPoint(ray.ray) : null;
        if (!over) return A.toast('info', 'Drag the box over the land, so its corners reach the ground.');
        polygon.push([round2(over.point.x), round2(over.point.z)]);
      }
      return run('3d_select_many', { polygon, mode: drawn.mode });
    }
    // A shift or ctrl click with the Box select tool adds or removes one prop or circle; any other click points, as before.
    function choose(id, e) {
      const modified = e.shiftKey || e.ctrlKey || e.metaKey;
      if (tool !== 'box_select' || !modified || !/^(p|n|c|nc)\d+$/.test(id)) return select(id);
      return run('3d_select_many', { ids: [id], mode: e.shiftKey ? 'add' : 'remove' });
    }
    canvas.addEventListener('pointerup', (e) => {
      const from = down;
      down = null;
      const drawn = box;
      box = null;
      if (!play.on) orbit.enabled = !gizmo.dragging;
      paintBand();
      if (drawn && Math.hypot(e.clientX - drawn.x0, e.clientY - drawn.y0) > 4) return boxPick(drawn);
      if (play.on || !from || from.handle || gizmo.dragging) return;
      if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > (e.pointerType === 'touch' ? 10 : 4)) return;
      rayAt(e);
      const hit = ray.intersectObjects([...nodes.values()].map((x) => x.node), true)[0];
      const n = hit && owner(hit);
      if (hit && !n) return;
      let id = n ? n.userData.id : '';
      if (land.shown) {
        const r = canvas.getBoundingClientRect();
        const found = land.pick(ray, camera, { w: r.width, h: r.height }, e.clientX - r.left, e.clientY - r.top);
        id = n && (!found || hit.distance <= found.distance) ? n.userData.id : found ? found.id : '';
      }
      return choose(id, e);
    });

    // Hovering a gameplay marker names it in a small label by the pointer. One look per frame, none while dragging or playing.
    const tipEl = A.el('div', { class: 'three-tip hidden', role: 'tooltip' });
    host.append(tipEl);
    let hoverAt = null; // where the pointer was over the canvas (client pixels), until the frame looks
    let hoverFrame = 0;
    function showMarkerTip() {
      hoverFrame = 0;
      const at = hoverAt;
      const r = canvas.getBoundingClientRect();
      const m = at && land.shown && land.markerCount ? land.hover(camera, { w: r.width, h: r.height }, at.x - r.left, at.y - r.top) : land.hover(null);
      tipEl.classList.toggle('hidden', !m);
      if (!m) return;
      const h = host.getBoundingClientRect();
      tipEl.replaceChildren(A.el('strong', { text: m.label || m.id }), A.el('span', { text: `${A.studioLand.markerStyle(m.category).name} · ${m.kind}` }));
      tipEl.style.left = `${at.x - h.left + 14}px`;
      tipEl.style.top = `${at.y - h.top + 14}px`;
    }
    const lookLater = () => {
      if (!hoverFrame) hoverFrame = requestAnimationFrame(showMarkerTip);
    };
    canvas.addEventListener('pointermove', (e) => {
      hoverAt = e.buttons || play.on ? null : { x: e.clientX, y: e.clientY };
      lookLater();
    });
    canvas.addEventListener('pointerleave', () => {
      hoverAt = null;
      lookLater();
    });

    // Drop a .glb from the media pane onto the viewport.
    host.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      host.classList.add('dropping');
    });
    host.addEventListener('dragleave', () => host.classList.remove('dropping'));
    host.addEventListener('drop', (e) => {
      host.classList.remove('dropping');
      const id = e.dataTransfer.getData(DRAG_TYPE);
      if (!id) return;
      e.preventDefault();
      const a = state().assets.find((x) => x.id === id);
      if (!a || !isModel(a)) return A.toast('info', 'Only uploaded .glb or .gltf models go in the scene.');
      // Land it where it was dropped, on the ground.
      rayAt(e);
      const p = new THREE.Vector3();
      const over = land.shown ? land.groundPoint(ray.ray) : null;
      if (over) p.copy(over.point);
      const onGround = over || ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), p);
      const r2 = (n) => Math.round(n * 100) / 100;
      run('3d_add_model', { asset_id: id, ...(onGround ? { position: [r2(p.x), over ? r2(p.y) : 0, r2(p.z)] } : {}) }).then(selectAdded);
    });

    // Frame the selection, or the whole scene.
    function frame() {
      const id = selId();
      const target = (id && nodes.get(id) && nodes.get(id).node) || null;
      const spot = !target && land.shown ? land.boxOf(id) : null;
      if (land.shown && !target && !spot) return overview();
      const box = new THREE.Box3();
      if (spot) box.copy(spot).expandByScalar(4);
      else if (target) box.setFromObject(target);
      else for (const { node } of nodes.values()) box.expandByObject(node);
      if (box.isEmpty()) box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1, 1));
      const center = box.getCenter(new THREE.Vector3());
      const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.5);
      const dir = camera.position.clone().sub(orbit.target).normalize();
      orbit.target.copy(center);
      camera.position.copy(center).addScaledVector(dir, radius / Math.sin((camera.fov * DEG) / 2));
      orbit.update();
      requestDraw();
    }

    // ---------- Sandbox play mode ----------
    // Walk the live scene in first person. Edits from the PM or the editor keep
    // landing in the same three.js scene, so nothing restarts. Press T to talk:
    // the game freezes, whatever the crosshair is on is attached to the message,
    // and clicking the viewport picks up from the same spot.
    const EYE = 1.6, RADIUS = 0.3, STEP = 0.45, GRAVITY = 20, JUMP = 7;
    const play = { on: false, frozen: true, pos: new THREE.Vector3(), vy: 0, yaw: 0, pitch: 0, grounded: true, keys: new Set(), saved: null, look: null };

    function paintPaused() {
      els.paused.textContent = play.frozen ? 'Frozen. Click the viewport to keep playing.' : '';
      els.paused.classList.toggle('hidden', !play.frozen);
    }
    function startPlay() {
      if (!on || play.on) return;
      // Walking and looking need keys and a mouse.
      if (!window.matchMedia('(any-pointer: fine)').matches) return A.toast('info', 'Play mode needs a mouse and a keyboard.');
      play.on = true;
      play.frozen = true;
      play.saved = { cam: camera.position.clone(), target: orbit.target.clone() };
      // On the land the walk starts where the camera looks, not under where it hangs.
      if (land.shown) play.pos.set(orbit.target.x, land.heightAt(orbit.target.x, orbit.target.z), orbit.target.z);
      else play.pos.set(camera.position.x, 0, camera.position.z);
      const dir = orbit.target.clone().sub(camera.position);
      play.yaw = Math.atan2(-dir.x, -dir.z);
      play.pitch = 0;
      play.vy = 0;
      play.look = null;
      play.keys.clear();
      orbit.enabled = false;
      gizmo.detach();
      host.classList.add('playing');
      paintPaused();
      paintTools();
      resumePlay();
      requestDraw();
    }
    function stopPlay() {
      if (!play.on) return;
      play.on = false;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      camera.position.copy(play.saved.cam);
      orbit.target.copy(play.saved.target);
      camera.up.set(0, 1, 0);
      orbit.enabled = true;
      orbit.update();
      host.classList.remove('playing');
      paintTools();
      sync(state());
    }
    function resumePlay() {
      const locking = canvas.requestPointerLock && canvas.requestPointerLock();
      if (locking && locking.catch) locking.catch(() => {}); // the viewport says it is frozen; a click tries again
    }
    document.addEventListener('pointerlockchange', () => {
      if (!play.on) return;
      play.frozen = document.pointerLockElement !== canvas;
      play.keys.clear();
      paintPaused();
      requestDraw();
    });
    canvas.addEventListener('click', () => play.on && play.frozen && resumePlay());
    document.addEventListener('mousemove', (e) => {
      if (!play.on || play.frozen) return;
      play.yaw -= e.movementX * 0.0022;
      play.pitch = Math.max(-1.5, Math.min(1.5, play.pitch - e.movementY * 0.0022));
    });
    const keyName = (e) => (e.key === ' ' ? 'space' : e.key.toLowerCase());
    document.addEventListener('keydown', (e) => {
      if (!play.on || play.frozen || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = keyName(e);
      if (k === 't') {
        e.preventDefault();
        talkAboutLook();
      } else if (k === 'q') {
        e.preventDefault();
        stopPlay();
      } else if (['w', 'a', 's', 'd', 'space', 'shift'].includes(k)) {
        e.preventDefault();
        play.keys.add(k);
      }
    });
    document.addEventListener('keyup', (e) => {
      if (play.keys.delete(keyName(e))) requestDraw();
    });

    // What the crosshair is on.
    function lookAt() {
      ray.setFromCamera(new THREE.Vector2(0, 0), camera);
      const size = { w: canvas.clientWidth, h: canvas.clientHeight };
      const found = land.shown ? land.pick(ray, camera, size, size.w / 2, size.h / 2) : null;
      const h = lookHit();
      if (h && (!found || h.hit.distance <= found.distance)) return { id: h.node.userData.id, distance: h.hit.distance };
      return found && found.distance < 60 ? found : null;
    }

    function lookHit() {
      ray.setFromCamera(new THREE.Vector2(0, 0), camera);
      ray.far = 60;
      const hit = ray.intersectObjects([...nodes.values()].map((x) => x.node), true)[0];
      ray.far = Infinity;
      const n = hit && owner(hit);
      return n ? { node: n, hit } : null;
    }

    function talkAboutLook() {
      const h = lookAt();
      play.frozen = true;
      play.keys.clear();
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      paintPaused();
      if (h) {
        pointed = { id: h.id, note: `looking at it in play mode, ${h.distance.toFixed(1)} m away` };
        select(h.id);
      }
      A.docChat.show();
      A.pm.focusInput();
    }

    // Solid boxes for walking: each object's world bounds, updated every frame so
    // live edits change what you bump into right away.
    function colliders() {
      const out = [];
      for (const { node, key } of nodes.values()) {
        if (key === 'plane') {
          const b = new THREE.Box3().setFromObject(node);
          b.min.y -= 0.02;
          out.push(b);
        } else out.push(new THREE.Box3().setFromObject(node));
      }
      return out;
    }

    function stepPlay(dt) {
      const k = play.keys;
      const speed = k.has('shift') ? (land.shown ? 14 : 7) : 3.5;
      const fwd = new THREE.Vector3(-Math.sin(play.yaw), 0, -Math.cos(play.yaw));
      const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
      const move = new THREE.Vector3();
      if (k.has('w')) move.add(fwd);
      if (k.has('s')) move.sub(fwd);
      if (k.has('d')) move.add(right);
      if (k.has('a')) move.sub(right);
      if (move.lengthSq()) move.normalize().multiplyScalar(speed * dt);
      if (k.has('space') && play.grounded) {
        play.vy = JUMP;
        play.grounded = false;
      }
      const boxes = colliders();
      // Horizontal: try x and z separately so you slide along walls. Low ledges you step onto.
      for (const axis of ['x', 'z']) {
        const next = play.pos.clone();
        next[axis] += move[axis];
        let blocked = false;
        for (const b of boxes) {
          const overlap = next.x + RADIUS > b.min.x && next.x - RADIUS < b.max.x && next.z + RADIUS > b.min.z && next.z - RADIUS < b.max.z;
          if (!overlap || b.max.y <= play.pos.y + 0.01 || b.min.y >= play.pos.y + EYE) continue;
          if (b.max.y - play.pos.y <= STEP && play.grounded) next.y = Math.max(next.y, b.max.y);
          else blocked = true;
        }
        // The land's collision circles stop a walker as they stop the game's hero.
        if (land.shown && land.blocked(play.pos, next.x, next.z, RADIUS)) blocked = true;
        if (!blocked) play.pos.copy(next);
      }
      // Vertical: gravity down to the highest surface under you (the ground: y = 0, or the land's height).
      play.vy -= GRAVITY * dt;
      const ground = land.shown ? land.heightAt(play.pos.x, play.pos.z) : 0;
      // Walking downhill keeps the feet on the ground.
      if (land.shown && play.grounded && play.vy <= 0 && play.pos.y - ground < STEP) play.pos.y = ground;
      let floor = ground;
      for (const b of boxes) {
        const under = play.pos.x + RADIUS > b.min.x && play.pos.x - RADIUS < b.max.x && play.pos.z + RADIUS > b.min.z && play.pos.z - RADIUS < b.max.z;
        if (under && b.max.y <= play.pos.y + STEP) floor = Math.max(floor, b.max.y);
      }
      play.pos.y += play.vy * dt;
      if (play.pos.y <= floor) {
        play.pos.y = floor;
        play.vy = 0;
        play.grounded = true;
      } else play.grounded = false;
      if (play.pos.y < -50 && !land.shown) play.pos.set(0, 0, 4); // fell off the world
    }

    function placePlayCamera() {
      camera.position.set(play.pos.x, play.pos.y + EYE, play.pos.z);
      camera.rotation.set(play.pitch, play.yaw, 0, 'YXZ');
      camera.updateMatrixWorld();
      // On the land the crosshair is only asked on T (it looks through thousands of props); the line says where you are.
      const h = lookHit();
      const label = h ? `${h.node.userData.id} "${h.node.name}" · ${h.hit.distance.toFixed(1)} m` : land.shown ? `at ${Math.round(play.pos.x)}, ${Math.round(play.pos.z)}` : '';
      if (label !== play.look) els.look.textContent = play.look = label;
    }

    function resize() {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      requestDraw();
    }
    new ResizeObserver(resize).observe(host);

    // ---------- PM vision: render the scene to pictures for the PM ----------
    const VIEW_DIRS = {
      front: [0, 0.12, 1],
      back: [0, 0.12, -1],
      left: [-1, 0.12, 0],
      right: [1, 0.12, 0],
      top: [0, 1, 0.0001],
      three_quarter: [1, 0.7, 1],
    };

    function sceneBox(id) {
      const box = new THREE.Box3();
      if (id) {
        const n = nodes.get(id) && nodes.get(id).node;
        if (n) box.setFromObject(n);
      } else for (const { node } of nodes.values()) box.expandByObject(node);
      if (box.isEmpty()) box.setFromCenterAndSize(new THREE.Vector3(0, 0.5, 0), new THREE.Vector3(2, 1, 2));
      return box;
    }

    function describeFrame(cam, size) {
      const lines = [];
      const v = new THREE.Vector3();
      for (const [id, { node }] of nodes) {
        const b = new THREE.Box3().setFromObject(node);
        if (b.isEmpty()) continue;
        const pts = [];
        for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) pts.push(v.set(x, y, z).clone().project(cam));
        const front = pts.filter((p) => p.z < 1);
        if (!front.length) {
          lines.push(`  ${id} "${node.name}": behind the camera`);
          continue;
        }
        const xs = front.map((p) => ((p.x + 1) / 2) * size);
        const ys = front.map((p) => ((1 - p.y) / 2) * size);
        const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        if (x1 < 0 || y1 < 0 || x0 > size || y0 > size) {
          lines.push(`  ${id} "${node.name}": out of frame`);
          continue;
        }
        const c = (n) => Math.round(Math.max(0, Math.min(size, n)));
        lines.push(`  ${id} "${node.name}": box from (${c(x0)},${c(y0)}) to (${c(x1)},${c(y1)}) px`);
        if (lines.length >= 40) break;
      }
      return lines.join('\n');
    }

    // Where the land's things near the asked place land in a picture, by id.
    function describeMarks(marks, cam, size) {
      const v = new THREE.Vector3();
      return (marks || []).map((m) => {
        v.set(m.x, m.y + 0.5, m.z).project(cam);
        const x = Math.round(((v.x + 1) / 2) * size);
        const y = Math.round(((1 - v.y) / 2) * size);
        return v.z < 1 && x >= 0 && y >= 0 && x <= size && y <= size ? `  ${m.id} ${m.name}: at (${x},${y}) px` : '';
      }).filter(Boolean).join('\n');
    }

    // A JPEG data: URL of the canvas, at a lower quality if it is over the cap.
    function jpeg(source) {
      let data = '';
      for (const q of [0.88, 0.7, 0.5]) {
        data = source.toDataURL('image/jpeg', q);
        if (data.length * 0.75 < MAX_PICTURE_BYTES) break;
      }
      return data;
    }

    // req carries the server's scene, so the pictures show what the PM's commands have made, even before studio.state arrives.
    async function captureViews(req) {
      sync(req);
      if (req.land) await land.apply(req.land);
      const t0 = performance.now();
      while (loadingModels > 0 && performance.now() - t0 < 10000) await wait(100);
      sync(req);
      if (req.land) await land.apply(req.land);
      const size = Math.max(64, Math.min(1024, req.size || 512));
      const rt = new THREE.WebGLRenderTarget(size, size, { samples: slow ? 0 : 4, colorSpace: THREE.SRGBColorSpace });
      const cam = new THREE.PerspectiveCamera(50, 1, 0.05, 2000);
      const box = sceneBox(req.target);
      let center = box.getCenter(new THREE.Vector3());
      let radius = Math.max(0.05, box.getSize(new THREE.Vector3()).length() / 2);
      // On the land: a place and how far around it, or the whole land. These are fitted to the square picture's sides.
      const place = req.at || (land.shown && !req.target ? { ...land.size, y: 0, radius: land.size.half } : null);
      if (place && land.shown) {
        center = new THREE.Vector3(place.x, place.y, place.z);
        radius = place.radius;
      }
      const reach = (fov) => (place && land.shown ? 1 / Math.tan((fov * DEG) / 2) : 1 / Math.sin((fov * DEG) / 2));
      const pad = req.padding || 1.25;
      const picture = document.createElement('canvas');
      picture.width = picture.height = size;
      const ctx2d = picture.getContext('2d');
      // The selection box is drawn around what is selected, and only when asked for.
      const hidden = [gizmoHelper, ...(req.showSelection ? [] : [selBox])].filter((o) => o.visible);
      hidden.forEach((o) => (o.visible = false));
      const images = [];
      const info = [];
      try {
        for (const name of req.views || ['current']) {
          if (name === 'current') {
            cam.fov = camera.fov;
            cam.position.copy(camera.position);
            cam.quaternion.copy(camera.quaternion);
            if (req.target || req.at) {
              // Same direction as the person's camera, moved to fit the target.
              const dir = camera.position.clone().sub(orbit.target).normalize();
              const dist = radius * pad * reach(cam.fov);
              cam.position.copy(center).addScaledVector(dir, dist);
              cam.up.set(0, 1, 0);
              cam.lookAt(center);
            }
          } else {
            const d = VIEW_DIRS[name];
            if (!d) continue;
            cam.fov = 40;
            const dist = radius * pad * reach(cam.fov);
            const dir = new THREE.Vector3(...d);
            if (land.shown && name !== 'top') dir.y = Math.max(dir.y, 0.55); // over the trees and hills, not inside them
            cam.position.copy(center).addScaledVector(dir.normalize(), dist);
            cam.up.set(0, name === 'top' ? 0 : 1, name === 'top' ? -1 : 0);
            cam.lookAt(center);
          }
          const dist = cam.position.distanceTo(center);
          cam.near = Math.max(0.01, Math.min(land.shown ? 0.5 : 0.05, dist / 200));
          cam.far = Math.max(land.shown ? 6000 : 2000, dist + radius * 20);
          cam.aspect = 1;
          cam.updateProjectionMatrix();
          cam.updateMatrixWorld();
          land.cull(cam, true);

          const prev = renderer.getRenderTarget();
          renderer.setRenderTarget(rt);
          renderer.render(scene, cam);
          const px = new Uint8Array(size * size * 4);
          renderer.readRenderTargetPixels(rt, 0, 0, size, size, px);
          renderer.setRenderTarget(prev);
          // WebGL rows start at the bottom; flip them for the picture.
          const img = ctx2d.createImageData(size, size);
          const row = size * 4;
          for (let y = 0; y < size; y++) img.data.set(px.subarray((size - 1 - y) * row, (size - y) * row), y * row);
          ctx2d.putImageData(img, 0, 0);
          const label = `${name}${req.target ? ` of ${req.target}` : req.at ? ` around ${Math.round(req.at.x)},${Math.round(req.at.z)}` : ''}`;
          images.push({ label, mime: 'image/jpeg', data: jpeg(picture) });
          const r = (n) => Math.round(n * 100) / 100;
          info.push(`${label}: camera at ${cam.position.toArray().map(r).join(',')} looking at ${(name === 'current' && !req.target && !req.at ? orbit.target : center).toArray().map(r).join(',')}\n${[describeFrame(cam, size), describeMarks(req.marks, cam, size)].filter(Boolean).join('\n')}`);
        }
      } finally {
        hidden.forEach((o) => (o.visible = true));
        rt.dispose();
        land.cull(camera, true);
        if (on) sync(state()); // the page may be ahead of what was asked
      }
      if (loadingModels > 0) info.push('Some models were still loading, so they may be missing from the picture.');
      return { images, info: info.join('\n') };
    }

    return {
      sync,
      resize,
      frame,
      requestDraw,
      capture: captureViews,
      startPlay,
      stopPlay,
      get playing() { return play.on; },
      land,
      goTo,
      overview,
      rebuild: () => ({ rebuildMs: land.rebuild() }),
      // The PM's window check: the rebuild first when asked, then the window's browser and GPU, and the land as it is drawn.
      windowCheck(req) {
        const rebuildMs = req.rebuild ? land.rebuild() : null;
        const gl = renderer.getContext();
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const param = (k) => gl.getParameter(gl[k]);
        const ext = (name) => !!gl.getExtension(name);
        return {
          rebuildMs,
          window: {
            href: location.href, userAgent: navigator.userAgent, hidden: document.hidden,
            innerWidth, innerHeight, devicePixelRatio, screen: `${screen.width}x${screen.height}`,
            slow, uptimeMs: Math.round(performance.now()), loadedAt: new Date(performance.timeOrigin).toISOString(),
          },
          renderer: {
            gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
            vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
            version: param('VERSION'), maxTexture: param('MAX_TEXTURE_SIZE'), maxRenderbuffer: param('MAX_RENDERBUFFER_SIZE'),
            maxVertexTextureUnits: param('MAX_VERTEX_TEXTURE_IMAGE_UNITS'), maxTextureUnits: param('MAX_TEXTURE_IMAGE_UNITS'),
            extensions: { EXT_color_buffer_float: ext('EXT_color_buffer_float'), OES_texture_float_linear: ext('OES_texture_float_linear') },
          },
          ...land.windowCheck(req, camera.position),
        };
      },
      // For the tests and for looking into a problem: frames drawn, what is in the three.js scene, and where a point lands.
      stats: () => ({ frames, ids: [...nodes.keys()], loading: loadingModels, playing: play.on, frozen: play.frozen, gizmo: gizmo.object ? gizmo.object.userData.id : null, land: { ...land.stats(), shown: land.shown, loading: land.loading }, player: play.on ? play.pos.toArray() : null }),
      // For the tests and screenshots: puts the camera somewhere, and draws one frame now, resolving how long it took in ms.
      setCamera(position, target) {
        camera.position.fromArray(position);
        orbit.target.fromArray(target);
        orbit.update();
        camera.updateMatrixWorld(); // screenOf is right before the next frame
        requestDraw();
      },
      timeFrame() {
        const t0 = performance.now();
        land.cull(camera, true);
        renderer.render(scene, camera);
        const gl = renderer.getContext();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); // waits for the frame
        return performance.now() - t0;
      },
      markerStats: () => land.markerStats(),
      // The draw order of the land's flat ground layers, by kind (the test hook drawOrder).
      drawOrder: () => land.drawOrder(),
      // Where a gameplay marker's icon is on the page (the tests click it).
      markerScreen(id) {
        const p = land.markerPoint(id);
        return p ? this.screenOf(p.toArray()) : null;
      },
      screenOf(point) {
        const p = new THREE.Vector3(...point).project(camera);
        const r = canvas.getBoundingClientRect();
        return [r.left + ((p.x + 1) / 2) * r.width, r.top + ((1 - p.y) / 2) * r.height];
      },
    };
  }

  // Loads three.js and makes the viewport, once. Resolves false when WebGL can't start.
  function viewport() {
    if (view !== null) return Promise.resolve(view);
    if (!making) {
      making = A.lazy.load(['three']).then(() => {
        view = makeViewport(window.AnvilThree) || false;
        if (view) els.msg.classList.add('hidden');
        else els.msg.textContent = "This browser couldn't start WebGL, so the 3D viewport can't draw. The scene still works through the PM and the scene list.";
        paintTools();
        return view;
      });
      making.catch(() => {
        making = null;
        els.msg.textContent = 'The 3D viewport did not load.';
      });
    }
    return making;
  }

  // ---- the PM's look, asked of whichever page is open ------------------------------------------------

  // What each op asks of the viewport (the PM's look, its window check, and the window's rebuild on its own).
  const OPS = {
    '3d_look': (v, args) => v.capture(args),
    '3d_window_check': (v, args) => v.windowCheck(args),
    '3d_window_rebuild': (v) => v.rebuild(),
  };
  async function onOp(m) {
    if (!m || typeof m.id !== 'string' || !Object.hasOwn(OPS, m.op)) return;
    const reply = async (body) => {
      try {
        await A.post('/api/studio/image/answer', { id: m.id, ...body });
      } catch {
        // 404: another page answered first.
      }
    };
    try {
      // A page in the background lets one in front answer first.
      if (document.hidden) await wait(1500);
      const v = await viewport();
      if (!v) {
        // And one that can't draw lets every other page go first.
        await wait(5000);
        return reply({ error: "The open Anvil window can't start WebGL, so it can't draw the scene. Read it as data with 3d_get." });
      }
      const job = captures.then(() => OPS[m.op](v, m.args || {}));
      captures = job.catch(() => {});
      await reply(await job);
    } catch (err) {
      await reply({ error: (err && err.message) || String(err) });
    }
  }

  // ---- the toolbar ---------------------------------------------------------------------------------

  function button(label, attrs, onClick) {
    return A.el('button', { class: 'studio-tool', type: 'button', onclick: onClick, ...attrs }, label);
  }

  function buildTools() {
    const tools = A.$('#studio-tools');
    A.clear(tools);
    const group = (label, ...kids) => A.el('div', { class: 'studio-tool-group', role: 'group', 'aria-label': label }, ...kids);
    const shape = A.el('select', { class: 'studio-tool three-add', id: 'three-add-shape', 'aria-label': 'Add shape' },
      A.el('option', { value: '', text: 'Add shape' }),
      ...SHAPES.map((k) => A.el('option', { value: k, text: k[0].toUpperCase() + k.slice(1) })));
    shape.addEventListener('change', () => {
      const kind = shape.value;
      shape.value = '';
      shape.blur(); // so the tool keys work again
      if (kind) run('3d_add', { kind }).then(selectAdded);
    });
    const model = A.el('select', { class: 'studio-tool three-add', id: 'three-add-model', 'aria-label': 'Add model' });
    model.addEventListener('change', () => {
      const id = model.value;
      model.value = '';
      model.blur();
      if (id) run('3d_add_model', { asset_id: id }).then(selectAdded);
    });
    tools.append(
      group('Cursor', ...Object.entries(TOOL_NAMES).map(([id, name]) =>
        button(name, { dataset: { tool: id }, title: `${name} (${Object.keys(TOOL_KEYS).find((k) => TOOL_KEYS[k] === id).toUpperCase()})` }, () => pickTool(id)))),
      group('Add', shape, model),
      group('View', button('Frame', { id: 'three-frame', title: 'Point the camera at the selection' }, () => view && view.frame())),
      group('History', button('Undo', { id: 'three-undo' }, () => run('undo')), button('Redo', { id: 'three-redo' }, () => run('redo'))),
      A.el('div', { class: 'studio-tool-group hidden', id: 'three-land-group', role: 'group', 'aria-label': 'Land' },
        landList(),
        button('Overview', { id: 'three-overview', title: 'See the whole land' }, () => view && view.overview())),
      group('Play', button('Play', { id: 'three-play', title: 'Walk around the scene in first person. Edits keep landing while you play.' }, (e) => {
        e.currentTarget.blur(); // Space jumps; it must not press the button again
        if (!view) return;
        if (view.playing) view.stopPlay();
        else view.startPlay();
      })),
    );
    shownAssets = '';
    paintTools();
  }

  // Which land is open (both the owner and the PM see the same one).
  function landList() {
    const list = A.el('select', { class: 'studio-tool three-add', id: 'three-land', 'aria-label': 'Land' });
    list.addEventListener('change', () => {
      const name = list.value;
      list.blur();
      if (name) run('3d_open_land', { name });
      else run('3d_close_land');
    });
    return list;
  }
  function paintLand() {
    const st = state();
    const group = A.$('#three-land-group');
    if (!group || !st) return;
    const names = st.lands || [];
    const open = st.land ? st.land.name : '';
    group.classList.toggle('hidden', !names.length && !open);
    const list = A.$('#three-land');
    const key = JSON.stringify([names, open]);
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      A.clear(list);
      list.append(A.el('option', { value: '', text: open ? 'Close land' : 'Open land' }), ...names.map((n) => A.el('option', { value: n, text: n })));
      list.value = open;
    }
    A.$('#three-overview').classList.toggle('hidden', !openLand());
  }

  // The uploaded models in the "Add model" list, rebuilt only when they change (an open list is not pulled away).
  function paintModels() {
    const list = A.$('#three-add-model');
    if (!list) return;
    const models = state() ? state().assets.filter(isModel) : [];
    const key = JSON.stringify(models.map((a) => [a.id, a.name]));
    if (key === shownAssets) return;
    shownAssets = key;
    A.clear(list);
    list.append(A.el('option', { value: '', text: models.length ? 'Add model' : 'Add model: upload a .glb' }),
      ...models.map((a) => A.el('option', { value: a.id, text: `${a.name} (${a.id})` })));
  }

  function paintTools() {
    const st = state();
    const tools = A.$('#studio-tools');
    if (!on) return;
    for (const b of tools.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', tool === b.dataset.tool ? 'true' : 'false');
    const undo = A.$('#three-undo');
    const redo = A.$('#three-redo');
    if (undo) undo.disabled = !(st && st.canUndo);
    if (redo) redo.disabled = !(st && st.canRedo);
    const play = A.$('#three-play');
    if (play) {
      play.disabled = !view;
      play.textContent = view && view.playing ? 'Stop' : 'Play';
      play.setAttribute('aria-pressed', view && view.playing ? 'true' : 'false');
    }
    const frame = A.$('#three-frame');
    if (frame) frame.disabled = !view;
    paintModels();
    paintLand();
  }

  // The bar under the viewport: what is pointed at, with Duplicate, Collision, Delete and Clear.
  function paintSelection() {
    const id = selId();
    const o = objectOf(id);
    const onLand = !o && landId(id) && openLand() ? id : '';
    const it = onLand && state().pointer && state().pointer.id === id ? state().pointer : null;
    els.selText.textContent = o ? `${o.id} '${o.name}' · ${o.kind} · at ${o.position.map((n) => Math.round(n * 100) / 100).join(', ')}`
      : it ? `${it.id} ${it.name} · ${it.type} · at ${it.pos.join(', ')} · ${it.layer}`
        : onLand || (openLand() ? 'Click anything on the land to point at it.' : 'Click an object to point at it.');
    const collision = onLand && view ? view.land.collisionOf(id) : null;
    els.dup.classList.toggle('hidden', !o && !/^(p|n)\d+$/.test(onLand));
    els.del.classList.toggle('hidden', !o && !(onLand && removable(onLand)));
    els.col.classList.toggle('hidden', collision === null);
    els.col.textContent = collision ? 'Collision off' : 'Collision on';
    els.clear.classList.toggle('hidden', !o && !onLand);
    // A box selection says so, and Clear empties it.
    const many = (state() && state().selectedMany3d) || [];
    if (many.length) {
      els.selText.textContent = `Box selection: ${many.length} things (shift adds, ctrl removes, Clear empties it)`;
      els.clear.classList.remove('hidden');
    }
  }

  // ---- the left pane: the land's layers and places, the scene list, History, Commands ------------------------

  function left(pane, panel) {
    A.clear(panel);
    const st = state();
    if (!st) return panel.append(A.el('p', { class: 'web-empty', text: 'Loading…' }));
    if (pane === 'history') return A.studioCommon.historyRows(panel);
    if (pane === 'commands') return A.studioCommon.commandRows(panel, () => on);
    if (st.land) landPane(panel, st.land);
    if (!st.scene.objects.length) {
      if (!st.land) panel.append(A.el('p', { class: 'web-empty', text: 'The scene is empty. Add a shape, or ask the PM to build something.' }));
      return;
    }
    const list = A.el('div', { class: 'three-scene', role: 'list', 'aria-label': 'Scene' });
    for (const o of st.scene.objects) {
      list.append(A.el('button', { class: 'three-row' + (o.id === selId() ? ' selected' : ''), type: 'button', role: 'listitem', dataset: { id: o.id }, title: `${o.kind} ${o.name}`, onclick: () => select(o.id) },
        A.el('span', { class: 'three-swatch', style: { background: o.color } }),
        A.el('span', { class: 'three-id', text: o.id }),
        A.el('span', { class: 'three-name', text: o.name })));
    }
    panel.append(list);
  }

  function landPane(panel, land) {
    if (land.error) return panel.append(A.el('p', { class: 'web-empty', text: land.error }));
    const layers = A.el('div', { class: 'three-layers', role: 'group', 'aria-label': 'Layers' }, A.el('div', { class: 'three-head', text: `${land.title} layers` }));
    for (const [id, name] of Object.entries(LAYER_NAMES)) {
      const box = A.el('input', { type: 'checkbox', dataset: { layer: id } });
      box.checked = !!land.layers[id];
      box.addEventListener('change', () => run('3d_layers', { layer: id, on: box.checked }));
      layers.append(A.el('label', { class: 'three-layer' }, box, A.el('span', { text: name })));
    }
    // The gameplay markers: one toggle a category, with its colour, when the land has markers.
    for (const cat of land.markers ? land.markers.categories : []) {
      const style = A.studioLand.markerStyle(cat);
      const box = A.el('input', { type: 'checkbox', dataset: { layer: `gp_${cat}` } });
      box.checked = !!land.layers[`gp_${cat}`];
      box.addEventListener('change', () => run('3d_layers', { layer: `gp_${cat}`, on: box.checked }));
      layers.append(A.el('label', { class: 'three-layer' }, box, A.el('span', { class: 'three-swatch', style: { background: style.color } }), A.el('span', { text: style.name })));
    }
    for (const id of ['art', 'minimap'].filter((l) => land.layers[l])) {
      const solid = A.el('input', { type: 'range', min: '0.1', max: '1', step: '0.1', class: 'three-solid', 'aria-label': 'Map strength' });
      solid.value = String(land.opacity);
      solid.addEventListener('change', () => run('3d_layers', { layer: id, on: true, opacity: Number(solid.value) }));
      layers.append(A.el('label', { class: 'three-layer' }, A.el('span', { text: 'Map strength' }), solid));
      break;
    }
    panel.append(layers);
    const places = view ? view.land.places().filter((p) => p.kind === 'village') : [];
    if (places.length) {
      panel.append(A.el('div', { class: 'three-places', role: 'group', 'aria-label': 'Places' },
        ...places.map((p) => A.el('button', { class: 'three-place', type: 'button', onclick: () => view.goTo(p.x, p.z) }, p.name))));
    }
  }

  // ---- state and keys -------------------------------------------------------------------------------------

  function onState(st) {
    // A tool the PM set (the server's tool3d changed) is taken up here.
    if (st.tool3d !== serverTool) tool = serverTool = st.tool3d;
    if (!on) return;
    paintTools();
    if (view) view.sync(st);
    paintSelection();
    A.studio.refreshLeft();
    report();
  }

  // Q W E R pick the tool, Delete removes, Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y undo and redo: only while 3D mode shows, and not
  // while a field has the focus. Play mode has its own keys.
  function onKey(e) {
    if (!on || e.defaultPrevented || (view && view.playing)) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (document.querySelector('#modal-root > *')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'z' || k === 'y')) {
      e.preventDefault();
      run(k === 'y' || e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.key === 'Delete' && selId()) {
      e.preventDefault();
      removeSelected();
    } else if (Object.prototype.hasOwnProperty.call(TOOL_KEYS, k)) {
      e.preventDefault();
      pickTool(TOOL_KEYS[k]);
    }
  }

  function init() {
    els.work = A.$('#three-work');
    els.viewport = A.$('#three-viewport');
    els.msg = A.$('#three-msg');
    els.paused = A.$('#three-paused');
    els.look = A.$('#three-look');
    els.selText = A.$('#three-sel-text');
    els.dup = A.$('#three-dup');
    els.del = A.$('#three-del');
    els.clear = A.$('#three-sel-clear');
    els.col = A.$('#three-col');
    els.progress = A.$('#three-progress');
    els.col.addEventListener('click', toggleCollision);
    els.dup.addEventListener('click', duplicateSelected);
    els.del.addEventListener('click', removeSelected);
    els.clear.addEventListener('click', () => select(''));
    A.studioCommon.onState(onState);
    A.on('studio.image_op', onOp);
    document.addEventListener('keydown', onKey);
    A.on('snapshot', () => { if (on) A.studioCommon.loadState(); });
  }

  init();
  A.studio3d = {
    stats: () => (view ? view.stats() : null),
    screenOf: (p) => (view ? view.screenOf(p) : null),
    // The ground height in metres at (x, z) on the open land (its terrain edits included), or null with no land shown.
    landHeight: (x, z) => (view && view.land.shown ? view.land.heightAt(x, z) : null),
    // The window check's read of the open land (what the window has), and the test-only corruption of its heights.
    windowCheck: (req) => (view ? view.windowCheck(req) : null),
    __corruptHeights: (x, z, cm) => (view ? view.land.__corruptHeights(x, z, cm) : 0),
    // The gameplay markers as drawn (their count by category, the one under the pointer) and where one's icon is on the page.
    markerStats: () => (view ? view.markerStats() : null),
    markerScreen: (id) => (view ? view.markerScreen(id) : null),
    // The renderOrder of each flat ground layer by kind, low to high: the art and minimap, the water, the zone fills, the icons.
    drawOrder: () => (view ? view.drawOrder() : null),
    setCamera: (position, target) => view && view.setCamera(position, target),
    timeFrame: () => (view ? view.timeFrame() : 0),
    selected,
  };
  A.studio.register('3d', {
    pageLabel: 'Scene',
    enter() {
      on = true;
      els.work.classList.remove('hidden');
      buildTools();
      paintSelection();
      lastSelected = '';
      Promise.all([A.studioCommon.loadState(), viewport()]).then(() => {
        if (!on) return;
        const st = state();
        if (st) onState(st);
        if (view) view.resize();
      }, () => {});
      A.studio.refreshLeft();
    },
    leave() {
      if (view) view.stopPlay();
      on = false;
      els.work.classList.add('hidden');
      A.clear(A.$('#studio-tools'));
    },
    left,
    media: (body) => A.studioCommon.media(body),
    selected,
  });
})(window.A);
