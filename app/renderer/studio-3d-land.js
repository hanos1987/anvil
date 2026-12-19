'use strict';
// Anvil renderer: 3D mode's land, drawn under the scene (studio-3d.js makes one per viewport). The server says which land is
// open, which layers are on and what the edits change (studio.state's land); the land itself is fetched once as data
// (GET /api/studio/3d/land/<name>, its models one by one and its painted map). Built to stay usable on a CPU renderer:
// - terrain in 200 m tiles, coarse from far away;
// - props as one InstancedMesh per model part, only the nearest ones in view up to a triangle budget; the rest are dots.
//   The budget and the distances are smaller when the CPU does the drawing (env.slow).
// Heights, ids and coordinates are the snapshot's (read by server/studio/land.mjs): metres, x east, z south, y up, yaw in radians.
(function (A) {
  // The most prop triangles drawn at once, how far props are drawn as models, and from where the ground is coarse.
  const DRAW = { fast: { triangles: 800000, far: 400, coarseAt: 280 }, slow: { triangles: 100000, far: 160, coarseAt: 130 } };
  const TILE_CELLS = 100;   // a terrain tile's side, in height samples
  const LOADERS = 4;        // models fetched at once
  const HASH_M = 8;         // the side of a collision lookup cell
  // Water cells are drawn as grassy mud on the ground; the water's own look and the bed by depth come from WATER (see WATER_FRAG).
  const GROUND = { field: '#a9954a', mainRoad: '#c2a577', sidePath: '#a88f68', water: '#7d7650', cliff: '#7d766f', woods: '#41582f', building: '#935a43' };
  const WATER = { shallow: '#8ff0dc', deep: '#0a3a40', foam: '#f2fbf8', sky: '#c6e4ee', sand: '#d9c28f', silt: '#7d6a4c', deepSilt: '#2b2822', bank: 2 };
  const BY_SRC = { edge: '#e8e3d5', prop: '#ffd34d', gate: '#ff4040', cave: '#b06cff', waystone: '#58d7ff', added: '#7dff6a' };
  const BY_KIND = { woods: '#7bd35b', water: '#59b7ff', cliff: '#c9c2b8', building: '#ff8fc6' };
  const COVER = { wheat: '#ffe066', orchard: '#7be07b', scorched: '#ff6a3d' };
  const BRIDGE = { bridge: '#ffffff', broken: '#ff5050', ford: '#54e0ff' };
  const SPOT_PREFIX = /^(ground|cell):/;
  // The gameplay markers' categories: the layer is gp_<category>; the panes show the name and the swatch shows the colour.
  const MARKER_STYLE = {
    npc: { name: 'NPCs', color: '#5cf27a' },
    interact: { name: 'Interact', color: '#3dd6b0' },
    spawn: { name: 'Mob spawns', color: '#ff4d4d' },
    trigger: { name: 'Triggers', color: '#d05cff' },
    event: { name: 'Events', color: '#ffe14d' },
    pickup: { name: 'Pickups', color: '#4dd8ff' },
    spawnpoint: { name: 'Spawn points', color: '#ff8ad8' },
    boss: { name: 'Bosses', color: '#ff8c1a' },
    quest: { name: 'Quests', color: '#7d9bff' },
    shop: { name: 'Shops', color: '#e0b84a' },
    other: { name: 'Other', color: '#b8bcc6' },
  };
  const MARKER_CATEGORIES = Object.keys(MARKER_STYLE);
  const MARKER_LIFT = 2;    // a marker's icon stands this high above the ground at its x and z (its stem reaches down)
  const RING_STEPS = 48;    // the sides of a marker's radius ring
  const DEG = Math.PI / 180; // a marker's facing is in degrees

  const bytes = (b64) => {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const r1 = (n) => Math.round(n * 10) / 10;
  const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  // The bed class under a point, as BED_MAP picks it: wet on a water cell (sand, silt, deep silt by depth; the shader's mixes are half
  // way at 0.4 m and 1.5 m), else grassy mud on a bank (bank is 0 to 1), else dry. The server mirrors it (server/studio/window-check.mjs).
  function bedClass(depth, wet, bank = 0) {
    if (wet) return depth < 0.4 ? 'sand' : depth < 1.5 ? 'silt' : 'deepSilt';
    return bank * (1 - smooth(0, 1, -depth)) > 0.5 ? 'mud' : 'dry';
  }

  // The ground under the water: the bed's colour by depth (the water level less the ground's height, in metres), and grassy mud on
  // the banks. The ground's own colour is kept where the water layer is off. Added to the terrain's Lambert material.
  const BED_DECL = `
uniform float uWaterLevel;
uniform float uWaterOn;
uniform sampler2D uWaterCells;
uniform vec3 uSand;
uniform vec3 uSilt;
uniform vec3 uDeepSilt;
uniform vec3 uBank;
varying float vWorldY;
`;
  const BED_MAP = `#include <map_fragment>
{
  // The water cells' flag in red, the banks' in green (waterTexture). Sand to 0.4 m, mud to 1.5 m, dark silt past that.
  vec4 flags = texture2D(uWaterCells, vMapUv);
  float depth = uWaterLevel - vWorldY;
  vec3 bed = mix(uSand, uSilt, smoothstep(0.3, 0.5, depth));
  bed = mix(bed, uDeepSilt, smoothstep(1.3, 1.7, depth));
  float wet = uWaterOn * flags.r;
  // Banks: strongest at the water's edge, fading out about a metre above it.
  float bank = uWaterOn * flags.g * (1.0 - flags.r) * (1.0 - smoothstep(0.0, 1.0, -depth));
  diffuseColor.rgb = mix(mix(diffuseColor.rgb, uBank, 0.6 * bank), bed, wet);
}
`;
  // The water plane: a depth-aware surface. The depth at each fragment is the plane's height less the ground's (the heights are a
  // texture, bilinear). Clear over the shallows, dark teal in the deep, a soft shore and a foam line. Ripples are a few sine
  // waves; with env.slow there is one and time stands still (SLOW), which keeps the CPU's frames cheap.
  const WATER_VERT = `
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;
  const WATER_FRAG = `
uniform sampler2D uHeights;
uniform vec2 uOrigin;
uniform float uStep;
uniform float uTime;
uniform vec3 uSun;
uniform vec3 uShallow;
uniform vec3 uDeep;
uniform vec3 uFoam;
uniform vec3 uSky;
varying vec3 vWorld;
#ifdef SLOW
#define WAVES 1
#else
#define WAVES 3
#endif

// The ground's height at (x, z): bilinear between the height samples (one texel each, in metres, row by row from the south).
float groundAt(vec2 p) {
  ivec2 size = textureSize(uHeights, 0);
  vec2 f = clamp((p - uOrigin) / uStep, vec2(0.0), vec2(size) - 1.0001);
  ivec2 a = ivec2(floor(f));
  ivec2 b = min(a + 1, size - 1);
  vec2 w = f - vec2(a);
  float h00 = texelFetch(uHeights, a, 0).r;
  float h10 = texelFetch(uHeights, ivec2(b.x, a.y), 0).r;
  float h01 = texelFetch(uHeights, ivec2(a.x, b.y), 0).r;
  float h11 = texelFetch(uHeights, b, 0).r;
  return mix(mix(h00, h10, w.x), mix(h01, h11, w.x), w.y);
}

// The slope of the ripples at p (metres of height per metre).
vec2 slopeAt(vec2 p) {
  vec2 g = vec2(0.0);
  for (int i = 0; i < WAVES; i++) {
    float fi = float(i);
    vec2 d = vec2(cos(0.7 + 2.1 * fi), sin(0.7 + 2.1 * fi));
    float k = 2.2 + 1.7 * fi;
    float ph = dot(d, p) * k + uTime * (1.2 + 0.6 * fi);
    g += d * (0.012 * k * cos(ph) / (1.0 + fi));
  }
  return g;
}

void main() {
  float depth = vWorld.y - groundAt(vWorld.xz);
  if (depth <= 0.005) discard; // dry ground: nothing to draw
  vec2 g = slopeAt(vWorld.xz);
  vec3 N = normalize(vec3(-g.x, 1.0, -g.y));
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 L = normalize(uSun);
  float fresnel = 0.02 + 0.98 * pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 5.0);
  // Clear in the shallows (alpha ~0 to 0.4 m, so the bed shows), near opaque past about 2 m.
  float t = smoothstep(0.0, 2.0, depth);
  vec3 col = mix(uShallow, uDeep, t);
  float alpha = 0.92 * pow(t, 1.3) * smoothstep(0.0, 0.12, depth);
  // Foam: a thin line at the shore, broken up across the ripples.
  float edge = 1.0 - smoothstep(0.0, 0.15, depth);
  float breakup = smoothstep(0.1, 0.9, 0.5 + 0.5 * sin(vWorld.x * 3.7) * sin(vWorld.z * 2.9 + uTime * 0.5));
  float foam = edge * breakup * 0.85;
  col = mix(col, uFoam, foam);
  col = mix(col, uSky, fresnel * 0.5);
  float glint = pow(clamp(dot(reflect(-L, N), V), 0.0, 1.0), 80.0);
  col += vec3(1.0, 0.97, 0.88) * glint * 0.7;
  alpha = clamp(mix(alpha, 0.85, foam) + fresnel * 0.4 * (1.0 - alpha), 0.0, 1.0);
  gl_FragColor = vec4(col, alpha);
  #include <colorspace_fragment>
}
`;

  // env: { THREE, scene, slow, parse(ArrayBuffer) -> Promise<Object3D>, changed() (something to draw), status(text) }
  function create(env) {
    const THREE = env.THREE;
    const draw = env.slow ? DRAW.slow : DRAW.fast;
    const root = new THREE.Group();
    root.name = 'land';
    root.visible = false;
    env.scene.add(root);

    let data = null;      // what was loaded: see load()
    let loadedKey = '';
    let wanted = null;    // the latest land state asked for
    let loading = null;   // { key, promise }
    let dirty = true;     // the props need choosing again
    let lastCam = null;   // where they were last chosen from
    let picked = '';      // the id that is selected
    let hovered = null;   // the gameplay marker under the pointer (hover)
    let proxy = null;     // the selected prop or circle as an object of its own (for the gizmo)
    const stats = { drawn: 0, dots: 0, triangles: 0, loadMs: 0, models: 0 };
    // What the depth-aware shaders read, shared by the ground and the water plane: the level and the clock change without a rebuild;
    // the height and cell textures are made again with the ground (fixedLayers, redrawShapes).
    const colourU = (hex) => ({ value: new THREE.Color(hex) });
    const waterU = {
      uWaterLevel: { value: 0 }, uWaterOn: { value: 0 }, uTime: { value: 0 },
      uHeights: { value: null }, uWaterCells: { value: null }, uOrigin: { value: new THREE.Vector2() }, uStep: { value: 1 },
      uSun: { value: new THREE.Vector3(5, 10, 4).normalize() },
      uSand: colourU(WATER.sand), uSilt: colourU(WATER.silt), uDeepSilt: colourU(WATER.deepSilt), uBank: colourU(GROUND.water),
      uShallow: colourU(WATER.shallow), uDeep: colourU(WATER.deep), uFoam: colourU(WATER.foam), uSky: colourU(WATER.sky),
    };

    // ---- heights and ground ----
    function heightAt(x, z) {
      const { step, n, h, ox, oz } = data;
      const fx = Math.max(0, Math.min(n - 1, (x - ox) / step));
      const fz = Math.max(0, Math.min(n - 1, (z - oz) / step));
      const ix = Math.min(n - 2, Math.floor(fx));
      const iz = Math.min(n - 2, Math.floor(fz));
      const u = fx - ix;
      const v = fz - iz;
      const at = (i, j) => h[j * n + i] / 100;
      return (at(ix, iz) * (1 - u) + at(ix + 1, iz) * u) * (1 - v) + (at(ix, iz + 1) * (1 - u) + at(ix + 1, iz + 1) * u) * v;
    }
    const cellIndex = (x, z) => {
      const col = Math.floor((x - data.ox) / data.cellM);
      const row = Math.floor((z - data.oz) / data.cellM);
      return col < 0 || row < 0 || col >= data.cols || row >= data.cols ? -1 : row * data.cols + col;
    };

    // ---- terrain ----
    function texture(rgba, side) {
      const t = new THREE.DataTexture(rgba, side, side, THREE.RGBAFormat);
      t.colorSpace = THREE.SRGBColorSpace;
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.generateMipmaps = true;
      t.needsUpdate = true;
      return t;
    }
    function groundTexture() {
      const colors = data.d.ground.classes.map((c) => new THREE.Color(GROUND[c] || '#888888').getHex(THREE.SRGBColorSpace));
      const rgba = new Uint8Array(data.cols * data.cols * 4);
      data.cells.forEach((c, i) => {
        const hex = colors[c] ?? 0x888888;
        rgba.set([hex >> 16, (hex >> 8) & 255, hex & 255, 255], i * 4);
      });
      return texture(rgba, data.cols);
    }
    function minimapTexture() {
      const m = data.d.minimap;
      if (!m || m.width !== m.height) return null;
      const rgb = bytes(m.data);
      const rgba = new Uint8Array(m.width * m.height * 4);
      for (let i = 0; i < m.width * m.height; i++) rgba.set([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], 255], i * 4);
      // Cells the shapes changed take their new ground colour (the minimap has one cell per ground cell).
      if (data.shapesKey !== 'null' && m.width === data.cols) {
        for (let i = 0; i < data.cells.length; i++) {
          if (data.cells[i] === data.baseCells[i]) continue;
          const hex = parseInt((GROUND[data.d.ground.classes[data.cells[i]]] || '#888888').slice(1), 16);
          rgba.set([hex >> 16, (hex >> 8) & 255, hex & 255, 255], i * 4);
        }
      }
      // Water cells are the land colour here too, not blue (the water itself is drawn over the ground).
      if (m.width === data.cols) {
        const water = data.d.ground.classes.indexOf('water');
        const hex = parseInt(GROUND.field.slice(1), 16);
        for (let i = 0; i < data.cells.length; i++) {
          if (data.cells[i] === water) rgba.set([hex >> 16, (hex >> 8) & 255, hex & 255, 255], i * 4);
        }
      }
      return texture(rgba, m.width);
    }
    // A picture the shaders read by texel: no colour space, no mipmaps, straight values in and out.
    function flagTexture(rgba, side) {
      const t = new THREE.DataTexture(rgba, side, side, THREE.RGBAFormat);
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
      return t;
    }
    // Per ground cell: red is 255 on a water cell; green is 255 on a land cell within WATER.bank metres of water (the banks).
    function waterTexture() {
      const { cols, cellM, cells } = data;
      const water = data.d.ground.classes.indexOf('water');
      const reach = Math.max(1, Math.round(WATER.bank / cellM));
      const rgba = new Uint8Array(cols * cols * 4);
      for (let row = 0; row < cols; row++) {
        for (let col = 0; col < cols; col++) {
          const k = row * cols + col;
          if (cells[k] === water) {
            rgba[k * 4] = 255;
            continue;
          }
          let near = false;
          for (let r = Math.max(0, row - reach); r <= Math.min(cols - 1, row + reach) && !near; r++) {
            for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach) && !near; c++) {
              near = cells[r * cols + c] === water && (r - row) ** 2 + (c - col) ** 2 <= reach * reach;
            }
          }
          if (near) rgba[k * 4 + 1] = 255;
        }
      }
      return flagTexture(rgba, cols);
    }
    // The snapshot's heights as the water's ground: one texel per height sample, in metres.
    function heightsTexture() {
      const f = new Float32Array(data.h.length);
      for (let k = 0; k < f.length; k++) f[k] = data.h[k] / 100;
      data.heightsArray = f;
      const t = new THREE.DataTexture(f, data.n, data.n, THREE.RedFormat, THREE.FloatType);
      t.magFilter = THREE.NearestFilter;
      t.minFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
      return t;
    }
    // Puts a new texture on a shared uniform, and frees the one it had.
    function setTexture(uniform, make) {
      uniform.value?.dispose();
      uniform.value = make();
    }
    // The ground: the land's colours, with the water cells' bed and the banks by depth (BED_DECL, BED_MAP). Lit as before.
    function groundMaterial() {
      const material = new THREE.MeshLambertMaterial({ map: groundTexture() });
      material.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, waterU);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nvarying float vWorldY;')
          .replace('#include <project_vertex>', '#include <project_vertex>\nvWorldY = (modelMatrix * vec4(transformed, 1.0)).y;');
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\n' + BED_DECL)
          .replace('#include <map_fragment>', BED_MAP);
      };
      return material;
    }
    // The water plane, at the level (its group's height): the depth-aware shader (WATER_FRAG). SLOW when the CPU draws.
    function waterMaterial() {
      return new THREE.ShaderMaterial({
        uniforms: waterU,
        vertexShader: WATER_VERT,
        fragmentShader: WATER_FRAG,
        defines: env.slow ? { SLOW: 1 } : {},
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
    }
    // One tile's mesh at every `every`-th height sample, with a short skirt that hides the seams between detail levels.
    function tileGeometry(i0, j0, i1, j1, every, center) {
      const is = [];
      for (let i = i0; i < i1; i += every) is.push(i);
      is.push(i1);
      const js = [];
      for (let j = j0; j < j1; j += every) js.push(j);
      js.push(j1);
      const w = is.length + 2;
      const d = js.length + 2;
      const pos = new Float32Array(w * d * 3);
      const uv = new Float32Array(w * d * 2);
      const normal = new Float32Array(w * d * 3); // from the heights, so the skirt does not shade the tile's edge
      const height = (i, j) => data.h[Math.max(0, Math.min(data.n - 1, j)) * data.n + Math.max(0, Math.min(data.n - 1, i))] / 100;
      const n = new THREE.Vector3();
      const at = (list, k) => list[Math.max(0, Math.min(list.length - 1, k - 1))];
      for (let b = 0; b < d; b++) {
        for (let a = 0; a < w; a++) {
          const skirt = a === 0 || b === 0 || a === w - 1 || b === d - 1;
          const i = at(is, a);
          const j = at(js, b);
          const x = data.ox + i * data.step;
          const z = data.oz + j * data.step;
          const k = b * w + a;
          pos.set([x - center.x, data.h[j * data.n + i] / 100 - (skirt ? 3 : 0), z - center.z], k * 3);
          uv.set([(x - data.ox) / data.size, (z - data.oz) / data.size], k * 2);
          n.set(height(i - every, j) - height(i + every, j), 2 * every * data.step, height(i, j - every) - height(i, j + every)).normalize();
          normal.set([n.x, n.y, n.z], k * 3);
        }
      }
      const index = [];
      for (let b = 0; b < d - 1; b++) {
        for (let a = 0; a < w - 1; a++) {
          const k = b * w + a;
          index.push(k, k + w, k + 1, k + 1, k + w, k + w + 1);
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
      g.setIndex(index);
      g.userData.grid = { w, d };
      return g;
    }
    function terrain() {
      const tiles = [];
      const at = new Date().toISOString();
      const last = data.n - 1;
      for (let j = 0; j < last; j += TILE_CELLS) {
        for (let i = 0; i < last; i += TILE_CELLS) {
          const i1 = Math.min(last, i + TILE_CELLS);
          const j1 = Math.min(last, j + TILE_CELLS);
          const center = new THREE.Vector3(data.ox + ((i + i1) / 2) * data.step, 0, data.oz + ((j + j1) / 2) * data.step);
          tiles.push({ row: j / TILE_CELLS, col: i / TILE_CELLS, i0: i, j0: j, i1, j1, center, builtAt: at, near: tileGeometry(i, j, i1, j1, 1, center), far: tileGeometry(i, j, i1, j1, 4, center) });
        }
      }
      return tiles;
    }
    // The tiles with one material: the ground itself, or a picture laid over it (renderOrder 1, see overlay).
    function sheet(material, renderOrder = 0) {
      const group = new THREE.Group();
      for (const t of data.tiles) {
        const lod = new THREE.LOD();
        lod.position.copy(t.center);
        lod.addLevel(tag(new THREE.Mesh(t.near, material), renderOrder ? 'sheet' : 'terrain', renderOrder), 0);
        lod.addLevel(tag(new THREE.Mesh(t.far, material), renderOrder ? 'sheet' : 'terrain', renderOrder), draw.coarseAt);
        group.add(lod);
      }
      return group;
    }
    // A mesh's kind (for the draw-order test hook, drawOrder) and its renderOrder. Transparent things are sorted far to near by
    // their centre, and a tile's centre can be nearer the camera than a flat thing's centre: renderOrder fixes the order instead.
    // Ground order: the picture and the minimap 1, the water 2, zone fills and the flat marks 3; the marker icons 4 and 5 stay on top.
    function tag(mesh, kind, renderOrder = 0) {
      mesh.userData.draw = kind;
      mesh.renderOrder = renderOrder;
      return mesh;
    }
    const overlay = (map) => new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });

    // ---- lines and markers laid on the ground ----
    function lines(points, colors, color) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
      if (colors) g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      return new THREE.LineSegments(g, new THREE.LineBasicMaterial(colors ? { vertexColors: true } : { color }));
    }
    // A straight piece, cut up so it follows the ground.
    function drape(out, x1, z1, x2, z2, lift, piece = 4) {
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / piece));
      for (let k = 0; k < n; k++) {
        for (const t of [k / n, (k + 1) / n]) {
          const x = x1 + (x2 - x1) * t;
          const z = z1 + (z2 - z1) * t;
          out.push(x, heightAt(x, z) + lift, z);
        }
      }
    }
    function marks(list, geometry, color, lift, opts = {}) {
      const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial({ color, ...opts }), Math.max(1, list.length));
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      list.forEach((it, i) => {
        const size = it.size ?? 1;
        m.compose(new THREE.Vector3(it.x, heightAt(it.x, it.z) + lift, it.z), q.setFromAxisAngle(up, it.yaw || 0), new THREE.Vector3(size, size, size));
        mesh.setMatrixAt(i, m);
      });
      mesh.count = list.length;
      return mesh;
    }
    const flat = (g) => g.rotateX(-Math.PI / 2);

    // Roads, fields and the lines between kinds of ground: drawn from the lists given, so the shapes' edits can draw them again.
    function roadLines(list) {
      const points = [];
      const colors = [];
      for (const road of list) {
        const c = new THREE.Color(road.kind === 'main' ? '#ffffff' : '#ffc27a');
        const from = points.length;
        for (let i = 1; i < road.points.length; i++) drape(points, road.points[i - 1].x, road.points[i - 1].z, road.points[i].x, road.points[i].z, 0.35);
        for (let k = from; k < points.length; k += 3) colors.push(c.r, c.g, c.b);
      }
      return lines(points, colors);
    }
    function coverLines(list) {
      const points = [];
      const colors = [];
      for (const area of list) {
        const c = new THREE.Color(COVER[area.kind] || '#ffffff');
        const from = points.length;
        area.points.forEach((p, i) => {
          const q = area.points[(i + 1) % area.points.length];
          drape(points, p.x, p.z, q.x, q.z, 0.5);
        });
        for (let k = from; k < points.length; k += 3) colors.push(c.r, c.g, c.b);
      }
      return lines(points, colors);
    }
    // A line wherever two cells of different kinds meet.
    function borders(cells, color, lift) {
      const points = [];
      const { cols, cellM, ox, oz } = data;
      const edge = (x1, z1, x2, z2) => points.push(x1, heightAt(x1, z1) + lift, z1, x2, heightAt(x2, z2) + lift, z2);
      for (let row = 0; row < cols; row++) {
        for (let col = 0; col < cols; col++) {
          const k = row * cols + col;
          const x = ox + col * cellM;
          const z = oz + row * cellM;
          if (col + 1 < cols && cells[k] !== cells[k + 1]) edge(x + cellM, z, x + cellM, z + cellM);
          if (row + 1 < cols && cells[k] !== cells[k + cols]) edge(x, z + cellM, x + cellM, z + cellM);
        }
      }
      return lines(points, null, color);
    }

    // The ground, biome and road or field shapes as the server's changes say they are now (the snapshot's where none changed).
    // Resolves to whether anything did change.
    function applyShapes(shapes) {
      const key = JSON.stringify(shapes || null);
      if (key === data.shapesKey) return false;
      data.shapesKey = key;
      data.cells = Uint8Array.from(data.baseCells);
      for (const [start, len, v] of shapes?.ground || []) data.cells.fill(v, start, start + len);
      if (data.baseBiomes) {
        data.biomes = Uint8Array.from(data.baseBiomes);
        for (const [start, len, v] of shapes?.biome || []) data.biomes.fill(v, start, start + len);
      }
      data.vec = { roads: shapes?.roads ?? data.d.roads ?? [], cover: shapes?.cover ?? data.d.cover ?? [] };
      return true;
    }
    // Draws again what the shapes change: the terrain colours, the lines between kinds, the minimap, the roads and fields.
    function redrawShapes() {
      data.groundMat.map.dispose();
      data.groundMat.map = groundTexture();
      data.groundMat.needsUpdate = true;
      setTexture(waterU.uWaterCells, waterTexture);
      swap('edges', borders(data.cells, '#101010', 0.15));
      swap('biomes', data.biomes ? borders(data.biomes, '#ff3df0', 0.6) : new THREE.Group());
      swap('roads', roadLines(data.vec.roads));
      swap('cover', coverLines(data.vec.cover));
      swap('minimap', minimapLayer());
    }
    // Puts a new layer where an old one of the same name was, and frees the old one.
    function swap(name, next) {
      const old = data.layers[name];
      root.remove(old);
      old.traverse((n) => {
        if (n.geometry) n.geometry.dispose();
        for (const m of [].concat(n.material || [])) m.dispose();
      });
      next.name = name;
      data.layers[name] = next;
      root.add(next);
    }
    function minimapLayer() {
      const mini = minimapTexture();
      return mini ? sheet(overlay(mini), 1) : new THREE.Group();
    }

    // ---- the layers that don't change with edits ----
    function fixedLayers() {
      const d = data.d;
      const layers = {};
      setTexture(waterU.uHeights, heightsTexture);
      setTexture(waterU.uWaterCells, waterTexture);
      data.groundMat = groundMaterial();
      layers.terrain = sheet(data.groundMat);
      layers.minimap = minimapLayer();
      layers.art = new THREE.Group();
      layers.roads = roadLines(data.vec.roads);
      {
        // Edges and biome lines are drawn from the cells as the shapes leave them.
        layers.edges = borders(data.cells, '#101010', 0.15);
        layers.biomes = data.biomes ? borders(data.biomes, '#ff3df0', 0.6) : new THREE.Group();
      }
      {
        const group = new THREE.Group();
        const cells = (d.mismatch && d.mismatch.paintedNoBuilding) || [];
        group.add(tag(marks(cells, flat(new THREE.PlaneGeometry(data.cellM * 0.9, data.cellM * 0.9)), '#ff8c1a', 0.3, { transparent: true, opacity: 0.75, side: THREE.DoubleSide }), 'marks', 3));
        group.userData.rings = new THREE.Group(); // drawn buildings the map does not paint: they follow edits (changedLayers)
        group.add(group.userData.rings);
        layers.mismatch = group;
      }
      layers.graves = marks(d.graves || [], new THREE.BoxGeometry(0.9, 0.35, 1.9), '#d9d4c7', 0.18);
      {
        const group = new THREE.Group();
        group.add(marks(d.camps || [], new THREE.ConeGeometry(1.4, 3, 8), '#ff8a2b', 1.5));
        const pois = d.pois || [];
        group.add(marks(pois.filter((p) => p.kind !== 'smoke'), new THREE.OctahedronGeometry(1.3), '#4fe3ff', 4));
        group.add(marks(pois.filter((p) => p.kind === 'smoke'), new THREE.OctahedronGeometry(1.1), '#555a66', 4));
        layers.camps = group;
      }
      layers.cover = coverLines(data.vec.cover);
      {
        const group = new THREE.Group();
        group.add(marks(d.signs || [], new THREE.BoxGeometry(0.3, 2.4, 0.3), '#fff0b0', 1.2));
        const points = [];
        for (const s of d.signs || []) {
          const y = heightAt(s.x, s.z) + 2.4;
          for (const way of s.ways || []) points.push(s.x, y, s.z, s.x + Math.sin(way.yaw) * 3, y, s.z + Math.cos(way.yaw) * 3);
        }
        group.add(lines(points, null, '#fff0b0'));
        layers.signs = group;
      }
      {
        // The water: one flat plane at the water level (its group moves up and down in show()). It only shows where the ground dips below it.
        const plane = tag(new THREE.Mesh(new THREE.PlaneGeometry(d.sizeM, d.sizeM).rotateX(-Math.PI / 2), waterMaterial()), 'water', 2);
        plane.position.set(d.origin.x + d.sizeM / 2, 0, d.origin.z + d.sizeM / 2);
        layers.water = new THREE.Group();
        layers.water.add(plane);
      }
      markerLayers(wanted ? wanted.markers : null, layers);
      for (const name of ['colliders', 'bare', 'building', 'bridges', 'props']) layers[name] = new THREE.Group();
      for (const [name, layer] of Object.entries(layers)) {
        layer.name = name;
        root.add(layer);
      }
      return layers;
    }

    // The snapshot's heights with the terrain edits (pairs of [index, centimetres]) added to them.
    // The packed pairs the server sends (land-water.mjs packPairs): a varint index gap, then an int16 of centimetres each.
    function unpackPairs(text) {
      const b = bytes(text || '');
      const out = [];
      let at = 0;
      let idx = 0;
      while (at < b.length) {
        let gap = 0;
        let shift = 0;
        let byte;
        do {
          if (at >= b.length) return out;
          byte = b[at++];
          gap += (byte & 127) * 2 ** shift;
          shift += 7;
        } while (byte & 128);
        if (at + 2 > b.length) break;
        idx += gap;
        out.push([idx, ((b[at] | (b[at + 1] << 8)) << 16) >> 16]);
        at += 2;
      }
      return out;
    }
    function pairsOnto(h, pairs) {
      for (const [i, d] of pairs || []) h[i] = Math.max(-32768, Math.min(32767, h[i] + d));
    }
    // The ground as the terrain edits make it: the heights are made again, and the layers that read them too. The props, the
    // painted map's picture and the water stay as they are.
    function groundFrom(packed) {
      data.h = data.baseH.slice();
      const pairs = unpackPairs(packed);
      pairsOnto(data.h, pairs);
      data.pairsApplied = pairs.length;
      if (packed !== data.groundKey) data.terrainAt = new Date().toISOString();
      data.groundKey = packed;
      const props = data.layers.props;
      for (const name of Object.keys(data.layers)) {
        if (name === 'props') continue;
        const g = data.layers[name];
        root.remove(g);
        g.traverse((n) => {
          if (n.geometry) n.geometry.dispose();
          for (const m of [].concat(n.material || [])) {
            if (m.map && m.map !== data.artMap) m.map.dispose();
            m.dispose();
          }
        });
      }
      data.tiles = terrain();
      data.layers = fixedLayers();
      data.builtAt = new Date().toISOString();
      root.remove(data.layers.props);
      data.layers.props = props;
      if (data.artMap && data.artKey) data.layers.art.add(sheet(overlay(data.artMap), 1));
      changedLayers();
      dirty = true;
      makeProxy();
    }
    // The painted map (the one the server says is on now) is fetched when it is wanted, and again when it changes.
    function loadArt() {
      const art = wanted && wanted.art;
      if (!art) return null;
      const key = [art.file, art.x0, art.z0, art.width, art.height, art.metresPerPixel.x, art.metresPerPixel.z].join(' ');
      if (data.artKey !== key) {
        dropArt();
        data.artKey = key;
        data.artPromise = fetchArt(art, key);
      }
      return data.artPromise;
    }
    async function fetchArt(art, key) {
      const mine = data;
      try {
        const r = await A.get(`/api/studio/3d/land/${A.enc(mine.name)}/art`);
        const [head, body] = r.data.split(',');
        const bitmap = await createImageBitmap(new Blob([bytes(body)], { type: head.slice(5).split(';')[0] }), { colorSpaceConversion: 'none' });
        if (data !== mine || mine.artKey !== key) return;
        const map = new THREE.Texture(bitmap);
        map.flipY = false;
        map.colorSpace = THREE.SRGBColorSpace;
        const wide = art.width * art.metresPerPixel.x;
        const tall = art.height * art.metresPerPixel.z;
        map.repeat.set(data.size / wide, data.size / tall);
        map.offset.set((data.ox - art.x0) / wide, (data.oz - art.z0) / tall);
        map.needsUpdate = true;
        data.artMap = map;
        data.layers.art.add(sheet(overlay(map), 1));
        show();
        env.changed();
      } catch (err) {
        mine.artKey = '';
        A.toast('warn', `The painted map did not load: ${err.message}`);
      }
    }
    // Takes the painted map off the scene (its sheet and picture), before another one goes on.
    function dropArt() {
      data.artMap = null;
      for (const child of [...data.layers.art.children]) {
        data.layers.art.remove(child);
        child.traverse((n) => {
          if (n.geometry) n.geometry.dispose();
          for (const m of [].concat(n.material || [])) {
            if (m.map) m.map.dispose();
            m.dispose();
          }
        });
      }
    }

    // ---- props ----
    // A model's parts, with their place inside the model baked in, and cheap materials.
    function partsOf(object) {
      const parts = [];
      const box = new THREE.Box3();
      let triangles = 0;
      object.updateMatrixWorld(true);
      object.traverse((n) => {
        if (!n.isMesh) return;
        const geometry = n.geometry.clone().applyMatrix4(n.matrixWorld);
        geometry.computeBoundingBox();
        box.union(geometry.boundingBox);
        triangles += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3;
        const lambert = (m) => new THREE.MeshLambertMaterial({
          color: m.color, map: m.map, vertexColors: m.vertexColors, side: m.side, alphaTest: m.alphaTest,
          transparent: m.transparent, opacity: m.opacity,
          emissive: m.emissive, emissiveMap: m.emissiveMap, emissiveIntensity: m.emissiveIntensity,
        });
        parts.push({ geometry, material: Array.isArray(n.material) ? n.material.map(lambert) : lambert(n.material) });
      });
      return { parts, box, triangles, radius: box.getBoundingSphere(new THREE.Sphere()).radius, middle: (box.min.y + box.max.y) / 2 };
    }
    function dotColor(name) {
      if (data.buildings.has(name)) return [0.55, 0.16, 0.08];
      if (/tree|pine|fir|oak|birch|willow/.test(name)) return [0.03, 0.12, 0.02];
      if (/boulder|rock|cliff|stone|wall/.test(name)) return [0.25, 0.24, 0.22];
      if (/bush|hay|wheat|shrub/.test(name)) return [0.35, 0.24, 0.04];
      return [0.5, 0.35, 0.2];
    }
    function makeProps() {
      const count = new Map();
      for (const p of data.d.props) count.set(p.name, (count.get(p.name) || 0) + 1);
      for (const [name, model] of data.models) {
        model.room = (count.get(name) || 0) + 2100; // edits can add or swap at most this many more
        model.meshes = model.parts.map((part) => {
          const mesh = new THREE.InstancedMesh(part.geometry, part.material, model.room);
          mesh.count = 0;
          mesh.frustumCulled = false;
          mesh.userData.ids = [];
          data.layers.props.add(mesh);
          return mesh;
        });
      }
      const dots = new THREE.BufferGeometry();
      const room = data.d.props.length + 2100;
      dots.setAttribute('position', new THREE.BufferAttribute(new Float32Array(room * 3), 3));
      dots.setAttribute('color', new THREE.BufferAttribute(new Float32Array(room * 3), 3));
      data.dots = new THREE.Points(dots, new THREE.PointsMaterial({ size: 3.2, vertexColors: true }));
      data.dots.frustumCulled = false;
      data.layers.props.add(data.dots);
    }

    // Chooses what is drawn from this camera: the nearest props in view as meshes, the rest as dots.
    function cull(camera, force) {
      // The ripples move with the clock each time a frame is drawn; on the CPU they stay still (SLOW in WATER_FRAG).
      if (!env.slow) waterU.uTime.value = (performance.now() / 1000) % 1000;
      if (!data || !root.visible) return;
      const dir = camera.getWorldDirection(new THREE.Vector3());
      if (!force && !dirty && lastCam && lastCam.pos.distanceTo(camera.position) < 2 && lastCam.dir.dot(dir) > 0.998) return;
      lastCam = { pos: camera.position.clone(), dir };
      dirty = false;
      camera.updateMatrixWorld();
      const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const sphere = new THREE.Sphere();
      const near = [];
      for (const p of data.items) {
        const model = data.models.get(p.name);
        p.drawn = false;
        if (!model || p.id === picked) continue;
        const dist = Math.hypot(p.x - camera.position.x, p.y - camera.position.y, p.z - camera.position.z);
        if (dist > draw.far) continue;
        sphere.center.set(p.x, p.y + model.middle * p.scale, p.z);
        sphere.radius = model.radius * p.scale;
        if (frustum.intersectsSphere(sphere)) near.push({ p, model, dist });
      }
      near.sort((a, b) => a.dist - b.dist);
      for (const model of data.models.values()) model.used = 0;
      const m = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      const at = new THREE.Vector3();
      const size = new THREE.Vector3();
      let triangles = 0;
      let drawn = 0;
      for (const { p, model } of near) {
        if (triangles + model.triangles > draw.triangles || model.used >= model.room) continue;
        m.compose(at.set(p.x, p.y, p.z), q.setFromAxisAngle(up, p.yaw), size.setScalar(p.scale));
        for (const mesh of model.meshes) {
          mesh.setMatrixAt(model.used, m);
          mesh.userData.ids[model.used] = p.id;
        }
        model.used++;
        triangles += model.triangles;
        p.drawn = true;
        drawn++;
      }
      for (const model of data.models.values()) {
        for (const mesh of model.meshes) {
          mesh.count = model.used;
          mesh.instanceMatrix.needsUpdate = true;
          mesh.boundingSphere = null;
        }
      }
      const pos = data.dots.geometry.attributes.position;
      const col = data.dots.geometry.attributes.color;
      let n = 0;
      for (const p of data.items) {
        if (p.drawn || p.id === picked || n >= pos.count) continue;
        pos.setXYZ(n, p.x, p.y + 1, p.z);
        col.setXYZ(n, ...dotColor(p.name));
        n++;
      }
      data.dots.geometry.setDrawRange(0, n);
      pos.needsUpdate = true;
      col.needsUpdate = true;
      Object.assign(stats, { drawn, dots: n, triangles });
    }

    // ---- what edits change ----
    function empty(group) {
      for (const child of [...group.children]) {
        group.remove(child);
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
        if (child.isInstancedMesh) child.dispose();
      }
    }
    function effective(changes) {
      const items = [];
      for (const p of data.d.props) {
        const c = changes.props[p.id];
        if (c === undefined) items.push(p);
        else if (c) items.push({ ...c, id: p.id });
      }
      for (const p of changes.addedProps) items.push({ ...p });
      const circles = [];
      for (const c of data.d.colliders) {
        const e = changes.colliders[c.id];
        if (e === undefined) circles.push(c);
        else if (e) circles.push({ ...c, ...e });
      }
      for (const c of changes.addedColliders) circles.push({ ...c, src: 'added', owner: null });
      data.items = items;
      data.byId = new Map(items.map((p) => [p.id, p]));
      data.circles = circles;
      data.circleById = new Map(circles.map((c) => [c.id, c]));
      data.hash = new Map();
      for (const c of circles) {
        for (let i = Math.floor((c.x - c.r) / HASH_M); i <= Math.floor((c.x + c.r) / HASH_M); i++) {
          for (let j = Math.floor((c.z - c.r) / HASH_M); j <= Math.floor((c.z + c.r) / HASH_M); j++) {
            const key = `${i},${j}`;
            if (data.hash.has(key)) data.hash.get(key).push(c);
            else data.hash.set(key, [c]);
          }
        }
      }
    }
    function rings(list, colorOf, lift) {
      const points = [];
      const colors = [];
      const steps = 16;
      const around = [];
      for (let k = 0; k <= steps; k++) around.push([Math.cos((k / steps) * Math.PI * 2), Math.sin((k / steps) * Math.PI * 2)]);
      const color = new THREE.Color();
      for (const c of list) {
        color.set(colorOf(c));
        const y = heightAt(c.x, c.z) + lift;
        for (let k = 0; k < steps; k++) {
          points.push(c.x + around[k][0] * c.r, y, c.z + around[k][1] * c.r, c.x + around[k + 1][0] * c.r, y, c.z + around[k + 1][1] * c.r);
          colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
        }
      }
      return lines(points, colors);
    }
    // Filled discs, so circles read from high up.
    const discs = (list, color) => tag(marks(list.map((c) => ({ x: c.x, z: c.z, size: c.r })), flat(new THREE.CircleGeometry(1, 16)), color, 0.2, { transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide }), 'marks', 3);

    function changedLayers() {
      const { colliders, bare, building, bridges, mismatch } = data.layers;
      for (const g of [colliders, bare, building, bridges, mismatch.userData.rings]) empty(g);
      colliders.add(rings(data.circles, (c) => (c.src === 'edge' ? BY_KIND[c.kind] : BY_SRC[c.src]) || '#ffffff', 0.25));
      const noModel = data.circles.filter((c) => c.bare && c.kind !== 'building');
      bare.add(rings(data.circles.filter((c) => c.bare), () => '#ff2d2d', 0.3), discs(noModel, '#ff2d2d'));
      const walls = data.circles.filter((c) => c.bare && c.kind === 'building');
      building.add(rings(walls, () => '#ff2df0', 0.35), discs(walls, '#ff2df0'));
      {
        const points = [];
        const colors = [];
        for (const b of bridgesNow()) {
          const color = new THREE.Color(BRIDGE[b.kind] || '#ffffff');
          const along = [Math.sin(b.yaw) * (b.length / 2), Math.cos(b.yaw) * (b.length / 2)];
          const side = [Math.cos(b.yaw) * ((b.width || 3) / 2), -Math.sin(b.yaw) * ((b.width || 3) / 2)];
          const corners = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([a, s]) => [b.x + along[0] * a + side[0] * s, b.z + along[1] * a + side[1] * s]);
          const y = b.deckY + 0.6;
          corners.forEach((c, i) => {
            const d = corners[(i + 1) % 4];
            points.push(c[0], y, c[1], d[0], y, d[1]);
            colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
          });
        }
        bridges.add(lines(points, colors));
      }
      {
        const list = ((data.d.mismatch && data.d.mismatch.buildingNotPainted) || []).map((id) => data.byId.get(id)).filter(Boolean)
          .map((p) => ({ x: p.x, z: p.z, r: (data.models.get(p.name)?.radius || 4) * p.scale }));
        mismatch.userData.rings.add(rings(list, () => '#2d7bff', 0.8));
      }
    }
    // Bridges where their first deck piece now is.
    function bridgesNow() {
      const was = data.baseById;
      const out = [];
      for (const b of data.d.bridges || []) {
        const pieces = (b.pieces || []).filter((id) => was.has(id));
        if (!pieces.length) {
          out.push(b);
          continue;
        }
        const first = pieces.find((id) => data.byId.has(id));
        if (!first) continue;
        const now = data.byId.get(first);
        const old = was.get(first);
        out.push({ ...b, x: b.x + now.x - old.x, z: b.z + now.z - old.z, deckY: b.deckY + now.y - old.y });
      }
      return out;
    }

    // ---- gameplay markers (st.markers: the land's gameplay file, one list) ----
    // One group a category, made again only when that category's markers change (the group's sig: its markers as JSON). Each icon is one
    // InstancedMesh; the stems, radius rings, zones and facing arrows are lines and fills in the category's colour. An edited marker
    // has a white outline behind its icon. Markers of a category the layer list has off are not drawn and not picked.
    const MARKER_ICONS = {
      npc: () => new THREE.CapsuleGeometry(0.25, 0.6, 4, 8),
      interact: () => new THREE.OctahedronGeometry(0.45).scale(0.8, 1.4, 0.8),
      spawn: () => new THREE.ConeGeometry(0.4, 0.9, 8).rotateX(Math.PI),
      trigger: () => new THREE.CylinderGeometry(0.45, 0.45, 0.2, 3),
      event: () => new THREE.TetrahedronGeometry(0.5),
      pickup: () => new THREE.IcosahedronGeometry(0.35, 0),
      spawnpoint: () => new THREE.ConeGeometry(0.3, 0.9, 4).rotateX(Math.PI / 2),
      boss: () => new THREE.ConeGeometry(0.6, 1.6, 6),
      quest: () => joined([new THREE.BoxGeometry(0.16, 0.6, 0.16).translate(0, 0.2, 0), new THREE.SphereGeometry(0.11, 8, 6).translate(0, -0.25, 0)]),
      shop: () => new THREE.CylinderGeometry(0.4, 0.4, 0.12, 16),
      other: () => new THREE.SphereGeometry(0.3, 10, 8),
    };
    const markerIcon = (cat) => (MARKER_ICONS[cat] || MARKER_ICONS.other)();
    // One geometry from several, each in its place (the exclamation's bar and dot).
    function joined(parts) {
      const at = [];
      for (const g of parts) {
        const p = g.toNonIndexed().getAttribute('position');
        for (let i = 0; i < p.count; i++) at.push(p.getX(i), p.getY(i), p.getZ(i));
        g.dispose();
      }
      return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
    }
    // Makes the marker layers from the state's markers, category by category: a category whose markers did not change keeps its group.
    function markerLayers(markers, layers) {
      const list = markers ? markers.list : [];
      data.markersKey = markers ? markers.key : '';
      data.markers = list;
      data.markerById = new Map(list.map((m) => [m.id, m]));
      const byCat = {};
      for (const m of list) (byCat[m.category] ||= []).push(m);
      for (const cat of MARKER_CATEGORIES) {
        const name = `gp_${cat}`;
        const items = byCat[cat] || [];
        const sig = JSON.stringify(items);
        const old = layers[name];
        if (old && old.userData.sig === sig) continue;
        if (old) {
          root.remove(old);
          old.traverse((n) => {
            if (n.geometry) n.geometry.dispose();
            for (const m of [].concat(n.material || [])) m.dispose();
          });
          delete layers[name];
        }
        if (!items.length) continue;
        const group = markerGroup(cat, items);
        group.name = name;
        group.userData.sig = sig;
        layers[name] = group;
        root.add(group);
      }
      return layers;
    }
    function markerGroup(cat, items) {
      const color = MARKER_STYLE[cat].color;
      const group = new THREE.Group();
      group.userData.count = items.length;
      const at = (m, size) => ({ x: m.x, z: m.z, yaw: (m.facing ?? 0) * DEG, size });
      // The icons and their outlines are drawn over the land (depthTest off): a marker in a house is still there to see and to click.
      const over = { depthTest: false };
      const icon = marks(items.map((m) => at(m, 1)), markerIcon(cat), color, MARKER_LIFT, over);
      tag(icon, 'icons', 5);
      group.add(icon);
      const edited = items.filter((m) => m.edited);
      if (edited.length) {
        const outline = marks(edited.map((m) => at(m, 1.35)), markerIcon(cat), '#ffffff', MARKER_LIFT, { ...over, side: THREE.BackSide });
        tag(outline, 'outline', 4);
        group.add(outline);
      }
      const stems = [];
      const rings = [];
      const fill = [];
      const edges = [];
      const arrows = [];
      for (const m of items) {
        const ground = heightAt(m.x, m.z);
        stems.push(m.x, ground, m.z, m.x, ground + MARKER_LIFT - 0.7, m.z);
        if (m.radius > 0) {
          for (let k = 0; k < RING_STEPS; k++) {
            const a = (k / RING_STEPS) * Math.PI * 2;
            const b = ((k + 1) / RING_STEPS) * Math.PI * 2;
            drape(rings, m.x + Math.cos(a) * m.radius, m.z + Math.sin(a) * m.radius, m.x + Math.cos(b) * m.radius, m.z + Math.sin(b) * m.radius, 0.25);
          }
        }
        if (Array.isArray(m.shape) && m.shape.length > 2) {
          const contour = m.shape.map(([x, z]) => new THREE.Vector2(x, z));
          for (const tri of THREE.ShapeUtils.triangulateShape(contour, [])) {
            for (const i of tri) fill.push(m.shape[i][0], heightAt(m.shape[i][0], m.shape[i][1]) + 0.15, m.shape[i][1]);
          }
          m.shape.forEach(([x, z], i) => {
            const [x2, z2] = m.shape[(i + 1) % m.shape.length];
            drape(edges, x, z, x2, z2, 0.2);
          });
        }
        if (m.facing != null) {
          const yaw = m.facing * DEG;
          const y = ground + MARKER_LIFT;
          const tipX = m.x + Math.sin(yaw) * 2.5;
          const tipZ = m.z + Math.cos(yaw) * 2.5;
          arrows.push(m.x, y, m.z, tipX, y, tipZ);
          for (const side of [-0.5, 0.5]) {
            const back = yaw + Math.PI + side;
            arrows.push(tipX, y, tipZ, tipX + Math.sin(back) * 0.7, y, tipZ + Math.cos(back) * 0.7);
          }
        }
      }
      const addLines = (points, colour) => { if (points.length) group.add(lines(points, null, colour)); };
      addLines(stems, color);
      addLines(rings, color);
      addLines(arrows, color);
      addLines(edges, new THREE.Color(color).lerp(new THREE.Color('#ffffff'), 0.5));
      if (fill.length) {
        const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(fill, 3));
        group.add(tag(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })), 'zones', 3));
      }
      return group;
    }
    // The marker whose icon is nearest the pointer (within 14 pixels), among the categories whose layers are on.
    function markerNear(camera, size, px, py) {
      if (!data || !data.markers.length) return null;
      const on = wanted.layers;
      const list = [];
      for (const m of data.markers) if (on[`gp_${m.category}`]) list.push({ x: m.x, z: m.z, m });
      const hit = nearestOnScreen(list, camera, size, px, py, 14, MARKER_LIFT);
      return hit ? hit.m : null;
    }
    // The marker under the pointer, for its label (studio-3d.js) and markerStats; null with none, and with no camera (the pointer left).
    function hover(camera, size, px, py) {
      hovered = data && root.visible && camera ? markerNear(camera, size, px, py) : null;
      return hovered;
    }
    // Where a marker's icon is in the land's space (for a click the tests make), or null.
    function markerPoint(id) {
      const m = data && data.markerById.get(id);
      return m ? new THREE.Vector3(m.x, heightAt(m.x, m.z) + MARKER_LIFT, m.z) : null;
    }
    // What is drawn of the markers: the count of each category whose layer is on, and the marker under the pointer (if its layer is on).
    function markerStats() {
      const drawn = {};
      for (const cat of MARKER_CATEGORIES) {
        const g = data && root.visible ? data.layers[`gp_${cat}`] : null;
        if (g && g.visible) drawn[cat] = g.userData.count;
      }
      const under = hovered && wanted.layers[`gp_${hovered.category}`] ? hovered.id : null;
      return { drawn, hover: under, shown: Object.keys(drawn) };
    }
    // The draw order of the flat things on the ground, by kind (the test hook): each kind's renderOrder values, low to high.
    function drawOrder() {
      const out = {};
      if (!data) return out;
      root.traverse((n) => {
        if (!n.isMesh || !n.userData.draw) return;
        (out[n.userData.draw] ||= []).push(n.renderOrder);
      });
      for (const kind of Object.keys(out)) out[kind] = [...new Set(out[kind])].sort((a, b) => a - b);
      return out;
    }

    // ---- the selected one ----
    function makeProxy() {
      if (proxy) {
        root.remove(proxy);
        proxy.traverse((n) => { if (n.userData.own) { n.geometry.dispose(); n.material.dispose(); } });
        proxy = null;
      }
      if (!data || !picked) return;
      const p = data.byId.get(picked);
      let circle = data.circleById.get(picked);
      let off = false;
      if (!circle && data.baseCircle.has(picked)) {
        circle = data.baseCircle.get(picked); // turned off: still shown where it was, so it can be turned on again
        off = true;
      }
      if (p) {
        const model = data.models.get(p.name);
        proxy = new THREE.Group();
        for (const part of model ? model.parts : []) proxy.add(new THREE.Mesh(part.geometry, part.material));
        proxy.position.set(p.x, p.y, p.z);
        proxy.rotation.y = p.yaw;
        proxy.scale.setScalar(p.scale);
        proxy.userData.kind = 'prop';
      } else if (circle) {
        const ring = new THREE.Mesh(flat(new THREE.RingGeometry(Math.max(0.05, circle.r - 0.12), circle.r + 0.12, 32)), new THREE.MeshBasicMaterial({ color: off ? '#8a8f99' : '#ffe600', side: THREE.DoubleSide, depthTest: false }));
        ring.userData.own = true;
        proxy = new THREE.Group();
        proxy.add(ring);
        proxy.position.set(circle.x, heightAt(circle.x, circle.z) + 0.4, circle.z);
        proxy.userData.kind = 'collider';
      }
      if (proxy) {
        proxy.userData.id = picked;
        root.add(proxy);
      }
    }
    // Where a selected thing is that has no object of its own: a box to frame and outline.
    function boxOf(id) {
      if (!data || !id) return null;
      if (proxy && proxy.userData.id === id) return new THREE.Box3().setFromObject(proxy);
      if (id.startsWith('m:')) {
        const m = data.markerById.get(id.slice(2));
        if (!m) return null;
        const y = heightAt(m.x, m.z);
        return new THREE.Box3(new THREE.Vector3(m.x - 1, y, m.z - 1), new THREE.Vector3(m.x + 1, y + MARKER_LIFT + 1, m.z + 1));
      }
      let spot = null;
      let half = 1;
      if (SPOT_PREFIX.test(id)) {
        const [x, z] = id.split(':')[1].split(',').map(Number);
        spot = { x, z };
        half = id.startsWith('cell') ? data.cellM / 2 : 0.5;
      } else {
        for (const key of ['bridges', 'graves', 'camps', 'pois', 'signs', 'roads', 'cover']) {
          const it = (data.vec[key] || data.d[key] || []).find((x) => x.id === id);
          if (!it) continue;
          if (it.points) {
            const box = new THREE.Box3();
            for (const q of it.points) box.expandByPoint(new THREE.Vector3(q.x, heightAt(q.x, q.z), q.z));
            return box;
          }
          spot = key === 'bridges' ? bridgesNow().find((b) => b.id === id) || it : it;
          half = key === 'bridges' ? spot.length / 2 : 1.5;
        }
      }
      if (!spot) return null;
      const y = heightAt(spot.x, spot.z);
      return new THREE.Box3(new THREE.Vector3(spot.x - half, y, spot.z - half), new THREE.Vector3(spot.x + half, y + 2, spot.z + half));
    }
    function select(id) {
      if (id === picked && (proxy || !id)) return;
      picked = id || '';
      dirty = true;
      makeProxy();
    }

    // ---- loading ----
    async function load(st) {
      const t0 = performance.now();
      env.status(`Loading ${st.title || st.name}…`);
      const r = await A.get(`/api/studio/3d/land/${A.enc(st.name)}`);
      const d = r.data;
      const heights = bytes(d.heights.data);
      const next = {
        d,
        name: r.name,
        size: d.sizeM,
        ox: d.origin.x,
        oz: d.origin.z,
        step: d.heights.step,
        n: d.heights.n,
        h: new Int16Array(heights.buffer),
        cellM: d.ground.cellM,
        cols: d.ground.cols,
        cells: bytes(d.ground.data),
        biomes: d.biomes && d.biomes.cols === d.ground.cols ? bytes(d.biomes.data) : null,
        // The snapshot's own ground and biome, which the shapes of the edits are laid on again each time they change.
        baseCells: bytes(d.ground.data),
        baseBiomes: d.biomes && d.biomes.cols === d.ground.cols ? bytes(d.biomes.data) : null,
        shapesKey: 'null',
        vec: { roads: d.roads || [], cover: d.cover || [] },
        buildings: new Set((d.mismatch && d.mismatch.buildingNames) || []),
        baseById: new Map(d.props.map((p) => [p.id, p])),
        baseCircle: new Map(d.colliders.map((c) => [c.id, c])),
        models: new Map(),
        artPromise: null,
        artKey: '',
      };
      // The snapshot's heights stay as they are; the terrain edits go on top of a copy.
      next.baseH = next.h.slice();
      const pairs = unpackPairs(st.terrain);
      pairsOnto(next.h, pairs);
      next.pairsApplied = pairs.length;
      next.terrainAt = new Date().toISOString();
      next.groundKey = st.terrain || '';
      const names = Object.keys(d.models || {}).filter((n) => d.models[n]);
      let done = 0;
      const queue = [...names];
      await Promise.all(Array.from({ length: LOADERS }, async () => {
        for (let name = queue.shift(); name; name = queue.shift()) {
          try {
            const m = await A.get(`/api/studio/3d/land/${A.enc(st.name)}/model/${A.enc(name)}`);
            next.models.set(name, partsOf(await env.parse(bytes(m.data.slice(m.data.indexOf(',') + 1)).buffer)));
          } catch (err) {
            A.toast('warn', `Couldn't load the model ${name}: ${err.message}`);
          }
          env.status(`Loading ${st.title || st.name}… models ${++done}/${names.length}`);
        }
      }));
      clear();
      data = next;
      waterU.uOrigin.value.set(data.ox, data.oz);
      waterU.uStep.value = data.step;
      data.tiles = terrain();
      data.layers = fixedLayers();
      data.builtAt = new Date().toISOString();
      makeProps();
      stats.models = data.models.size;
      stats.loadMs = Math.round(performance.now() - t0);
      data.changesKey = '';
    }
    function clear() {
      makeProxyOff();
      for (const child of [...root.children]) {
        root.remove(child);
        child.traverse((n) => {
          if (n.geometry) n.geometry.dispose();
          for (const m of [].concat(n.material || [])) {
            if (m.map) m.map.dispose();
            m.dispose();
          }
          if (n.isInstancedMesh) n.dispose();
        });
      }
      for (const k of ['uHeights', 'uWaterCells']) {
        waterU[k].value?.dispose();
        waterU[k].value = null;
      }
      data = null;
      loadedKey = '';
    }
    function makeProxyOff() {
      if (proxy) root.remove(proxy);
      proxy = null;
    }

    // Layer visibility and the pictures' strength.
    function show() {
      const st = wanted;
      if (st.water) {
        data.layers.water.position.y = st.water.level;
        waterU.uWaterLevel.value = st.water.level;
      }
      waterU.uWaterOn.value = st.layers.water ? 1 : 0;
      for (const [name, layer] of Object.entries(data.layers)) layer.visible = !!st.layers[name];
      for (const name of ['art', 'minimap']) {
        // A picture set with its own opacity lies at that; otherwise both lie at the layer's opacity.
        const solid = name === 'art' && st.art && typeof st.art.opacity === 'number' ? st.art.opacity : st.opacity;
        data.layers[name].traverse((n) => { if (n.material) n.material.opacity = solid; });
      }
      return st.layers.art ? loadArt() : null;
    }

    // Brings the drawing to the state the server says. Resolves true when the land is drawn.
    function apply(st) {
      wanted = st;
      if (!st || st.error) {
        root.visible = false;
        env.status(st && st.error ? st.error : '');
        return Promise.resolve(false);
      }
      const key = `${st.name}:${st.version}`;
      if (key !== loadedKey) {
        if (!loading || loading.key !== key) {
          const mine = { key };
          mine.promise = load(st).then(() => {
            loadedKey = key;
            env.status('');
          }).catch((err) => {
            env.status(`The land did not load: ${err.message}`);
            throw err;
          }).finally(() => { if (loading === mine) loading = null; });
          loading = mine;
        }
        return loading.promise.then(() => (wanted === st ? apply(st) : apply(wanted)));
      }
      root.visible = true;
      const ground = st.terrain || '';
      if (ground !== data.groundKey) groundFrom(ground);
      if ((st.markers ? st.markers.key : '') !== data.markersKey) markerLayers(st.markers, data.layers);
      const changes = JSON.stringify(st.changes);
      if (changes !== data.changesKey) {
        data.changesKey = changes;
        const shaped = applyShapes(st.changes.shapes);
        effective(st.changes);
        if (shaped) redrawShapes();
        changedLayers();
        dirty = true;
        makeProxy();
      }
      const art = show();
      env.changed();
      return Promise.resolve(art).then(() => true);
    }

    // ---- clicking and walking ----
    // Where a ray meets the ground, or null.
    function groundPoint(ray) {
      const p = new THREE.Vector3();
      let t = 0;
      let last = 0;
      for (let i = 0; i < 4000 && t < 4000; i++) {
        ray.at(t, p);
        const over = p.y - heightAt(p.x, p.z);
        if (over <= 0) {
          let lo = last;
          let hi = t;
          for (let k = 0; k < 20; k++) {
            const mid = (lo + hi) / 2;
            ray.at(mid, p);
            if (p.y > heightAt(p.x, p.z)) lo = mid;
            else hi = mid;
          }
          ray.at(hi, p);
          return cellIndex(p.x, p.z) < 0 ? null : { point: p, distance: hi };
        }
        last = t;
        t += Math.max(0.3, Math.min(20, over * 0.4));
      }
      return null;
    }
    // The nearest of list (things with x, z) on screen, within reach pixels of (px, py).
    function nearestOnScreen(list, camera, size, px, py, reach, lift) {
      const v = new THREE.Vector3();
      let best = null;
      let bestD = reach;
      for (const it of list) {
        v.set(it.x, (it.y ?? heightAt(it.x, it.z)) + lift, it.z).project(camera);
        if (v.z > 1) continue;
        const d = Math.hypot(((v.x + 1) / 2) * size.w - px, ((1 - v.y) / 2) * size.h - py);
        if (d < bestD) {
          best = it;
          bestD = d;
        }
      }
      return best;
    }
    const insidePolygon = (points, x, z) => {
      let inside = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const a = points[i];
        const b = points[j];
        if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
      }
      return inside;
    };
    const fromSegment = (x, z, a, b) => {
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz || 1)));
      return Math.hypot(x - a.x - dx * t, z - a.z - dz * t);
    };

    /**
     * What a click is on, as { id, distance }, or null. raycaster is set to the click; (px, py) is it in pixels of a canvas of
     * size {w, h}. A selected prop wins, then a gameplay marker under the pointer, a prop in front, markers, circles, far dots, bridges,
     * roads, painted cells, cover, the ground.
     */
    function pick(raycaster, camera, size, px, py) {
      if (!data || !root.visible) return null;
      const on = wanted.layers;
      const ground = groundPoint(raycaster.ray);
      if (proxy) {
        const hit = raycaster.intersectObject(proxy, true)[0];
        if (hit) return { id: picked, distance: hit.distance };
      }
      // A marker's icon is drawn over everything (depthTest off), so a click on it is that marker, even inside a house.
      const mark = markerNear(camera, size, px, py);
      if (mark) return { id: `m:${mark.id}`, distance: ground ? ground.distance : Infinity };
      if (on.props) {
        const hit = raycaster.intersectObjects(data.layers.props.children.filter((m) => m.isInstancedMesh && m.count), false)[0];
        if (hit && (!ground || hit.distance < ground.distance + 0.5)) return { id: hit.object.userData.ids[hit.instanceId], distance: hit.distance };
      }
      const distance = ground ? ground.distance : Infinity;
      const found = (id) => ({ id, distance });
      const d = data.d;
      const markers = [...(on.graves ? d.graves || [] : []), ...(on.signs ? d.signs || [] : []), ...(on.camps ? d.camps || [] : [])];
      const marker = nearestOnScreen(markers.map((m) => ({ id: m.id, x: m.x, z: m.z })), camera, size, px, py, 12, 1.2)
        || (on.camps ? nearestOnScreen((d.pois || []).map((m) => ({ id: m.id, x: m.x, z: m.z })), camera, size, px, py, 12, 4) : null);
      if (marker) return found(marker.id);
      const x = ground ? ground.point.x : 0;
      const z = ground ? ground.point.z : 0;
      if (ground && (on.colliders || on.bare || on.building)) {
        const shown = (c) => on.colliders || (on.bare && c.bare) || (on.building && c.bare && c.kind === 'building');
        const inside = (data.hash.get(`${Math.floor(x / HASH_M)},${Math.floor(z / HASH_M)}`) || []).filter((c) => shown(c) && Math.hypot(c.x - x, c.z - z) <= c.r + 0.3);
        inside.sort((a, b) => Math.hypot(a.x - x, a.z - z) - a.r - (Math.hypot(b.x - x, b.z - z) - b.r));
        if (inside.length) return found(inside[0].id);
      }
      if (on.props) {
        const dot = nearestOnScreen(data.items.filter((p) => !p.drawn), camera, size, px, py, 6, 1);
        if (dot) return { id: dot.id, distance: Math.min(distance, camera.position.distanceTo(new THREE.Vector3(dot.x, dot.y, dot.z))) };
      }
      if (!ground) return null;
      if (on.bridges) {
        const b = bridgesNow().find((q) => {
          const dx = x - q.x;
          const dz = z - q.z;
          return Math.abs(dx * Math.sin(q.yaw) + dz * Math.cos(q.yaw)) <= q.length / 2 && Math.abs(dx * Math.cos(q.yaw) - dz * Math.sin(q.yaw)) <= (q.width || 3) / 2 + 0.5;
        });
        if (b) return found(b.id);
      }
      if (on.roads) {
        const road = data.vec.roads.find((q) => q.points.some((p, i) => i && fromSegment(x, z, q.points[i - 1], p) <= 1.5));
        if (road) return found(road.id);
      }
      const k = cellIndex(x, z);
      if (on.mismatch && d.ground.classes[data.cells[k]] === 'building') {
        const middle = (v, o) => o + (Math.floor((v - o) / data.cellM) + 0.5) * data.cellM;
        return found(`cell:${r1(middle(x, data.ox))},${r1(middle(z, data.oz))}`);
      }
      if (on.cover) {
        const area = data.vec.cover.find((c) => insidePolygon(c.points, x, z));
        if (area) return found(area.id);
      }
      return found(`ground:${r1(x)},${r1(z)}`);
    }

    // Whether a walker of this radius at (x, z) would be pushing into a circle it isn't already leaving.
    function blocked(from, x, z, radius) {
      if (!data || !root.visible) return false;
      for (const c of data.hash.get(`${Math.floor(x / HASH_M)},${Math.floor(z / HASH_M)}`) || []) {
        const d = Math.hypot(c.x - x, c.z - z);
        if (d < c.r + radius && d < Math.hypot(c.x - from.x, c.z - from.z)) return true;
      }
      return false;
    }

    // ---- the window check (studio-3d.js windowCheck) ----
    // What the window has, read back: the heights and textures the drawing reads, each tile as it is drawn, and the points asked
    // about (the ground, the water's depth and the bed class by the shader's rule). Reads only.
    const textureInfo = (t) => (t && t.image ? { size: `${t.image.width}x${t.image.height}`, format: t.format, type: t.type } : null);
    // The height the water shader reads at (x, z): bilinear between the texels (groundAt in WATER_FRAG).
    function textureAt(x, z) {
      const n = data.n;
      const fx = Math.max(0, Math.min(n - 1.0001, (x - data.ox) / data.step));
      const fz = Math.max(0, Math.min(n - 1.0001, (z - data.oz) / data.step));
      const ix = Math.floor(fx);
      const iz = Math.floor(fz);
      const bx = Math.min(ix + 1, n - 1);
      const bz = Math.min(iz + 1, n - 1);
      const u = fx - ix;
      const v = fz - iz;
      const at = (i, j) => data.heightsArray[j * n + i];
      return (at(ix, iz) * (1 - u) + at(bx, iz) * u) * (1 - v) + (at(ix, bz) * (1 - u) + at(bx, bz) * u) * v;
    }
    // eye: the camera's position. req: { points: [[x, z]], tiles: boolean }. Resolves { land, tiles, samples }; land is null with no land drawn.
    function windowCheck(req, eye) {
      if (!data || !root.visible) return { land: null, tiles: [], samples: [] };
      const r3 = (n) => Math.round(n * 1000) / 1000;
      const n = data.n;
      const classes = data.d.ground.classes;
      const water = waterU.uWaterLevel.value;
      const waterOn = waterU.uWaterOn.value === 1;
      const flags = waterU.uWaterCells.value ? waterU.uWaterCells.value.image.data : null;
      const sample = (x, z) => {
        const h = heightAt(x, z);
        const k = cellIndex(x, z);
        const cls = k < 0 ? 'outside' : classes[data.cells[k]] ?? 'unknown';
        const wet = waterOn && !!flags && k >= 0 && flags[k * 4] >= 128;
        const bank = waterOn && !!flags && k >= 0 ? flags[k * 4 + 1] / 255 : 0;
        const depth = water - h;
        return { x, z, height: r3(h), textureHeight: r3(textureAt(x, z)), depth: r3(depth), cls, wet, bank: r3(bank), bed: bedClass(depth, wet, bank) };
      };
      // The edits per tile, by the tile of the height point each one changes (the server counts them the same way).
      const tileCount = Math.ceil((n - 1) / TILE_CELLS);
      const pairs = new Map();
      for (const [idx] of unpackPairs(data.groundKey)) {
        const row = Math.min(tileCount - 1, Math.floor(Math.floor(idx / n) / TILE_CELLS));
        const col = Math.min(tileCount - 1, Math.floor((idx % n) / TILE_CELLS));
        pairs.set(`${row},${col}`, (pairs.get(`${row},${col}`) || 0) + 1);
      }
      const tiles = !req.tiles ? [] : data.tiles.map((t, k) => {
        const lod = data.layers.terrain.children[k];
        const visible = !!lod && lod.visible && data.layers.terrain.visible;
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        let count = 0;
        for (let j = t.j0; j <= t.j1; j++) {
          for (let i = t.i0; i <= t.i1; i++) {
            const v = data.h[j * n + i] / 100;
            min = Math.min(min, v);
            max = Math.max(max, v);
            sum += v;
            count++;
          }
        }
        // The drawn near mesh against the heights: the vertices inside the tile's skirt, every second one.
        const pos = t.near.getAttribute('position');
        const { w, d } = t.near.userData.grid;
        let mesh = 0;
        for (let b = 1; b < d - 1; b += 2) {
          for (let a = 1; a < w - 1; a += 2) {
            const v = b * w + a;
            const i = Math.round((pos.getX(v) + t.center.x - data.ox) / data.step);
            const j = Math.round((pos.getZ(v) + t.center.z - data.oz) / data.step);
            mesh = Math.max(mesh, Math.abs(pos.getY(v) - data.h[j * n + i] / 100));
          }
        }
        return {
          row: t.row, col: t.col,
          x0: data.ox + t.i0 * data.step, z0: data.oz + t.j0 * data.step, x1: data.ox + t.i1 * data.step, z1: data.oz + t.j1 * data.step,
          lod: visible ? lod.getCurrentLevel() : null,
          visible,
          dist: r3(Math.hypot(t.center.x - eye.x, t.center.y - eye.y, t.center.z - eye.z)),
          builtAt: t.builtAt,
          pairs: pairs.get(`${t.row},${t.col}`) || 0,
          min: r3(min), max: r3(max), mean: r3(sum / count),
          nearVertices: pos.count,
          farVertices: t.far.getAttribute('position').count,
          meshHeightMismatch: r3(mesh),
        };
      });
      const cells = {};
      for (const c of data.cells) {
        const name = classes[c] ?? 'unknown';
        cells[name] = (cells[name] || 0) + 1;
      }
      const shapes = (wanted && wanted.changes && wanted.changes.shapes) || {};
      return {
        land: {
          name: data.name,
          groundKeyLength: data.groundKey.length,
          pairsApplied: data.pairsApplied,
          n, step: data.step, origin: { x: data.ox, z: data.oz }, sizeM: data.size,
          water: { level: r3(water), on: waterOn },
          layers: Object.keys(data.layers).filter((name) => data.layers[name].visible),
          changesKeyLength: (data.changesKey || '').length,
          shapeRuns: Object.values(shapes).reduce((s, v) => s + (Array.isArray(v) ? v.length : 0), 0),
          cells,
          coarseAt: draw.coarseAt,
          builtAt: data.builtAt,
          terrainAt: data.terrainAt,
          textures: {
            uHeights: textureInfo(waterU.uHeights.value),
            uWaterCells: textureInfo(waterU.uWaterCells.value),
            ground: textureInfo(data.groundMat.map),
            art: textureInfo(data.artMap),
          },
        },
        tiles,
        samples: (req.points || []).map(([x, z]) => sample(x, z)),
      };
    }
    // The repair: the ground made again from the snapshot and the terrain edits (every tile, the height and water textures, the
    // water plane), then the layers shown as the server says. Returns the time it took in ms, or null with no land drawn.
    function rebuild() {
      if (!data || !wanted) return null;
      const t0 = performance.now();
      groundFrom(data.groundKey);
      show();
      return Math.round((performance.now() - t0) * 10) / 10;
    }
    // For the tests only: moves the heights within 4 samples of (x, z) by cm, and nothing else, so the window draws ground the server
    // does not have (its tiles and textures are not made again). Only a call does this. Returns how many samples moved.
    function __corruptHeights(x, z, cm) {
      if (!data) return 0;
      const ci = Math.round((x - data.ox) / data.step);
      const cj = Math.round((z - data.oz) / data.step);
      let moved = 0;
      for (let j = cj - 4; j <= cj + 4; j++) {
        for (let i = ci - 4; i <= ci + 4; i++) {
          if (i < 0 || j < 0 || i >= data.n || j >= data.n) continue;
          const k = j * data.n + i;
          data.h[k] = Math.max(-32768, Math.min(32767, data.h[k] + cm));
          moved++;
        }
      }
      return moved;
    }

    return {
      apply,
      cull,
      pick,
      select,
      boxOf,
      blocked,
      windowCheck,
      rebuild,
      __corruptHeights,
      hover,
      markerPoint,
      markerStats,
      drawOrder,
      get markerCount() { return data ? data.markers.length : 0; },
      heightAt: (x, z) => (data ? heightAt(x, z) : 0),
      groundPoint: (ray) => (data && root.visible ? groundPoint(ray) : null),
      get shown() { return !!data && root.visible; },
      get name() { return data ? data.name : ''; },
      get size() { return data ? { x: data.ox + data.size / 2, z: data.oz + data.size / 2, half: data.size / 2 } : null; },
      get loading() { return !!loading; },
      // The selected prop or circle as an object the gizmo can hold.
      get proxy() { return proxy; },
      // Whether a prop's (or one circle's) collision is on: null when it has none.
      collisionOf(id) {
        if (!data) return null;
        if (data.circleById.has(id)) return true;
        if (data.baseCircle.has(id)) return false;
        const owned = data.d.colliders.filter((c) => c.owner === id);
        return owned.length ? owned.some((c) => data.circleById.has(c.id)) : null;
      },
      places: () => (data ? (data.d.pois || []).filter((p) => p.name) : []),
      stats: () => ({
        ...stats,
        // The water as drawn: its level, whether the layer is on, and whether the plane is the depth-aware shader.
        water: { level: waterU.uWaterLevel.value, on: waterU.uWaterOn.value === 1, depthAware: !!data && !!data.layers.water.children[0]?.material?.isShaderMaterial },
      }),
    };
  }

  A.studioLand = { create, bedClass, markerStyle: (cat) => MARKER_STYLE[cat] || MARKER_STYLE.other };
})(window.A);
