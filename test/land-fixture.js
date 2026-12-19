'use strict';
// A small made-up land snapshot (the folder server/studio/land.mjs reads) for the 3D mode tests: 240 m square, a road with a
// bridge over a strip of water, a house, a signpost, trees, one of every other thing, and prop models made here. Not a test itself.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 240;
const FROM = -120;

// A .glb of one box, standing on y = 0: a plain color, or one picture on every side.
function boxGlb([w, h, d], color, picture = null) {
  const corners = [[-w / 2, 0, -d / 2], [w / 2, 0, -d / 2], [w / 2, h, -d / 2], [-w / 2, h, -d / 2], [-w / 2, 0, d / 2], [w / 2, 0, d / 2], [w / 2, h, d / 2], [-w / 2, h, d / 2]];
  const faces = [[1, 0, 3, 2], [4, 5, 6, 7], [0, 4, 7, 3], [5, 1, 2, 6], [3, 7, 6, 2], [0, 1, 5, 4]];
  const pos = [];
  const uv = [];
  const index = [];
  faces.forEach((f, n) => {
    f.forEach((c, k) => {
      pos.push(...corners[c]);
      uv.push(...[[0, 1], [1, 1], [1, 0], [0, 0]][k]);
    });
    index.push(n * 4, n * 4 + 1, n * 4 + 2, n * 4, n * 4 + 2, n * 4 + 3);
  });
  const views = [Buffer.from(new Float32Array(pos).buffer), Buffer.from(new Float32Array(uv).buffer), Buffer.from(new Uint16Array(index).buffer), ...(picture ? [picture.buf] : [])];
  let at = 0;
  const bufferViews = views.map((v) => {
    const view = { buffer: 0, byteOffset: at, byteLength: v.length };
    at += Math.ceil(v.length / 4) * 4;
    return view;
  });
  const bin = Buffer.alloc(at);
  views.forEach((v, i) => v.copy(bin, bufferViews[i].byteOffset));
  const webp = picture && picture.mime === 'image/webp';
  const json = {
    asset: { version: '2.0' },
    ...(webp ? { extensionsUsed: ['EXT_texture_webp'], extensionsRequired: ['EXT_texture_webp'] } : {}),
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: picture ? { baseColorTexture: { index: 0 }, metallicFactor: 0 } : { baseColorFactor: [...color, 1], metallicFactor: 0 } }],
    ...(picture ? { textures: [webp ? { extensions: { EXT_texture_webp: { source: 0 } } } : { source: 0 }], images: [{ bufferView: 3, mimeType: picture.mime }] } : {}),
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };
  let text = JSON.stringify(json);
  while (Buffer.byteLength(text) % 4) text += ' ';
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const body = Buffer.concat([chunk('JSON', Buffer.from(text)), chunk('BIN\0', bin)]);
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}

// A w x h PNG; rgb(x, y) gives each pixel.
function png(w, h, rgb) {
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb(x, y), y * (1 + w * 3) + 1 + x * 3);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const water = (x) => x >= -60 && x < -48;
const road = (z) => z >= 0 && z < 4;
const painted = (x, z) => x >= 20 && x < 26 && z >= -20 && z < -14;

function landData({ gameCommit = 'fixture', idShift = 0 } = {}) {
  const n = SIZE / 2 + 1;
  const heights = Buffer.alloc(n * n * 2);
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const x = FROM + ix * 2;
      const z = FROM + iz * 2;
      const hill = 8 * Math.exp(-((x - 60) ** 2 + (z + 60) ** 2) / 300);
      heights.writeInt16LE(Math.round((water(x) && !road(z) ? -1 : hill) * 100), (iz * n + ix) * 2);
    }
  }
  const cols = SIZE / 2;
  const classes = ['field', 'mainRoad', 'sidePath', 'water', 'cliff', 'woods', 'building'];
  const ground = Buffer.alloc(cols * cols);
  const biomes = Buffer.alloc(cols * cols);
  const paintedCells = [];
  for (let row = 0; row < cols; row++) {
    for (let col = 0; col < cols; col++) {
      const x = FROM + col * 2 + 1;
      const z = FROM + row * 2 + 1;
      ground[row * cols + col] = road(z) ? 1 : water(x) ? 3 : painted(x, z) ? 6 : x > 70 ? 5 : 0;
      biomes[row * cols + col] = x > 40 ? 1 : 0;
      if (painted(x, z)) paintedCells.push({ x, z });
    }
  }
  // The names and places of the first props are what the tests click and edit.
  const named = [
    ['cottage_thatch', 10, -16, 0, 1],
    ['tree_oak', -10, -12, 0, 1],
    ['plank_bridge', -57, 2, Math.PI / 2, 1],
    ['plank_bridge', -51, 2, Math.PI / 2, 1],
    ['signpost', 4, 8, 0.5, 1],
  ];
  for (let i = 0; i < 300; i++) named.push(['tree_oak', 40 + (i % 20) * 3.7, 20 + Math.floor(i / 20) * 5.3, i, 0.8]);
  const props = named.map(([name, x, z, yaw, scale], i) => ({ id: `p${i + idShift}`, name, x, y: 0, z, yaw, scale }));
  const colliders = [
    { id: 'c0', x: 12, z: -16, r: 2, src: 'prop', owner: `p${idShift}` },
    { id: 'c1', x: -10, z: -12, r: 0.5, src: 'prop', owner: `p${1 + idShift}` },
    { id: 'c2', x: 23, z: -17, r: 1.5, src: 'edge', owner: null, kind: 'building', bare: true },
    { id: 'c3', x: -55, z: -20, r: 1.5, src: 'edge', owner: null, kind: 'water', bare: true },
    { id: 'c4', x: 0, z: 30, r: 1, src: 'gate', owner: null },
  ];
  return {
    format: 1,
    land: 'testland',
    name: 'Test land',
    sizeM: SIZE,
    origin: { x: FROM, z: FROM },
    meta: { made: '2026-12-11T00:00:00.000Z', gameCommit },
    heights: { step: 2, n, data: heights.toString('base64') },
    ground: { cellM: 2, cols, classes, data: ground.toString('base64') },
    props,
    colliders,
    models: { cottage_thatch: { file: 'models/cottage_thatch.glb' }, tree_oak: { file: 'models/tree_oak.glb' }, plank_bridge: { file: 'models/plank_bridge.glb' }, signpost: { file: 'models/signpost.glb' }, barrel: { file: 'models/barrel.glb' } },
    bridges: [{ id: 'b0', x: -54, z: 2, yaw: Math.PI / 2, length: 12, width: 3.8, deckY: 0, source: 'crossing', kind: 'bridge', model: 'plank_bridge', pieces: [`p${2 + idShift}`, `p${3 + idShift}`] }],
    minimap: { width: 4, height: 4, data: Buffer.alloc(48, 120).toString('base64') },
    mismatch: { buildingNames: ['cottage_thatch'], wallNames: [], paintedNoBuilding: paintedCells, buildingNotPainted: [`p${idShift}`] },
    biomes: { cellM: 2, cols, names: ['Golden fields', 'Old orchard'], data: biomes.toString('base64') },
    graves: [{ id: 'grave0', kind: 'graveMound', x: -30, y: 0, z: -40, yaw: 0, site: 'place:2' }],
    camps: [{ id: 'camp0', kind: 'hunt', x: -90, y: 0, z: 60, yaw: 0 }],
    pois: [{ id: 'place:1', kind: 'village', x: 0, y: 0, z: -6, yaw: 0, name: 'Test village' }, { id: 'place:2', kind: 'graves', x: -30, y: 0, z: -40, yaw: 0, name: 'Old graves' }],
    cover: [{ id: 'cover0', kind: 'wheat', points: [{ x: -100, z: -100 }, { x: -70, z: -100 }, { x: -70, z: -70 }, { x: -100, z: -70 }] }],
    signs: [{ id: 'sign0', kind: 'sign', x: 4, y: 0, z: 8, yaw: 0, prop: `p${4 + idShift}`, ways: [{ arrow: '>', place: 'Test village', yaw: 1.57 }] }],
    roads: [{ id: 'road0', kind: 'main', width: 8, paintedWidth: 4.6, points: [{ x: -120, z: 2 }, { x: 0, z: 2 }, { x: 120, z: 2 }] }],
    mapArt: { file: 'map.png', width: 8, height: 8, x0: FROM, z0: FROM, metresPerPixel: { x: SIZE / 8, z: SIZE / 8 } },
  };
}

// Writes the land into dir. picture ({ buf, mime }) paints the house; change(data) can alter land.json before it is written.
// A small made-up gameplay.json for the fixture land (x -120..120, z -120..120): one or two markers of every category.
const GAMEPLAY = {
  version: 1,
  land: 'testland',
  categories: ['npc', 'interact', 'spawn', 'trigger', 'event', 'pickup', 'spawnpoint', 'boss', 'quest', 'shop', 'other'],
  markers: [
    { id: 'npc_mara', category: 'npc', kind: 'villager', label: 'Mara the baker', x: 10, y: 0, z: -16, radius: null, shape: null, facing: 90, source: 'fixture', info: { dialogue: 'Fresh bread!' } },
    { id: 'interact_well', category: 'interact', kind: 'well', label: 'Village well', x: 30, y: 0, z: -10, radius: 2.5, shape: null, facing: null, source: 'fixture', info: { action: 'drink' } },
    { id: 'spawn_wolves', category: 'spawn', kind: 'wolf_pack', label: 'Wolf den', x: -60, y: 0, z: 50, radius: 12, shape: null, facing: null, source: 'fixture', info: { mob: 'wolf', count: 3, respawn_s: 120 } },
    { id: 'trigger_gate', category: 'trigger', kind: 'zone', label: 'Gate cutscene', x: 0, y: 0, z: 30, radius: null, shape: [[-10, 25], [10, 25], [10, 35], [-10, 35]], facing: null, source: 'fixture', info: { fires: 'gate_open' } },
    { id: 'event_fair', category: 'event', kind: 'festival', label: 'Harvest fair', x: 50, y: 0, z: 40, radius: 15, shape: null, facing: null, source: 'fixture', info: { when: 'autumn' } },
    { id: 'pickup_herb', category: 'pickup', kind: 'herb', label: 'Moonherb', x: -30, y: 0, z: -40, radius: 1.5, shape: null, facing: null, source: 'fixture', info: { item: 'moonherb' } },
    { id: 'spawnpoint_start', category: 'spawnpoint', kind: 'player_start', label: 'Player start', x: 0, y: 0, z: 0, radius: null, shape: null, facing: 180, source: 'fixture', info: {} },
    { id: 'boss_troll', category: 'boss', kind: 'troll', label: 'Bridge troll', x: -48, y: 0, z: -90, radius: 20, shape: null, facing: null, source: 'fixture', info: { hp: 900 } },
    { id: 'quest_giver', category: 'quest', kind: 'giver', label: 'Lost goat', x: 70, y: 0, z: -60, radius: 3, shape: null, facing: null, source: 'fixture', info: { quest: 'lost_goat' } },
    { id: 'shop_smith', category: 'shop', kind: 'smith', label: 'Smithy', x: -20, y: 0, z: 20, radius: 4, shape: null, facing: 0, source: 'fixture', info: { stock: ['axe', 'nails'] } },
    { id: 'other_note', category: 'other', kind: 'note', label: 'Odd stone', x: 90, y: 0, z: 90, radius: null, shape: null, facing: null, source: 'fixture', info: {} },
  ],
};

function writeLand(dir, { picture = null, gameCommit, idShift, change, gameplay = false } = {}) {
  fs.mkdirSync(path.join(dir, 'models'), { recursive: true, mode: 0o700 });
  const models = {
    cottage_thatch: boxGlb([5, 4, 5], [0.8, 0.02, 0.02], picture),
    tree_oak: boxGlb([1.5, 5, 1.5], [0.02, 0.2, 0.02]),
    plank_bridge: boxGlb([3.8, 0.3, 6], [0.3, 0.15, 0.05]),
    signpost: boxGlb([0.4, 2.2, 0.4], [0.9, 0.8, 0.1]),
    barrel: boxGlb([1, 1.2, 1], [0.1, 0.1, 0.8]),
  };
  for (const [name, buf] of Object.entries(models)) fs.writeFileSync(path.join(dir, 'models', `${name}.glb`), buf, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'map.png'), png(8, 8, (x, y) => [x * 30, 90, y * 30]), { mode: 0o600 });
  const data = landData({ gameCommit, idShift });
  if (change) change(data);
  fs.writeFileSync(path.join(dir, 'land.json'), JSON.stringify(data), { mode: 0o600 });
  if (gameplay) fs.writeFileSync(path.join(dir, 'gameplay.json'), JSON.stringify(typeof gameplay === 'object' ? gameplay : GAMEPLAY), { mode: 0o600 });
  return data;
}

module.exports = { writeLand, landData, boxGlb, png, GAMEPLAY };
