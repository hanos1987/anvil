'use strict';
// Builds three.js for 3D mode into one browser file: app/renderer/three-bundle.js (window.AnvilThree). The renderer loads it
// with a plain <script> tag when 3D mode first needs it (lazy.js; CSP script-src 'self', so no import map), so three and the
// add-ons the viewport uses are bundled in here. The output is GENERATED: do not edit it by hand. Change the list below or the
// three version in package.json and run `npm run build:three`, then commit the regenerated file.
// The header of the output lists every third-party package bundled in, with its copyright line and the MIT licence text.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const esbuild = require('esbuild');
const { MIT_TEXT, packagesIn, packageNotice } = require('./build-editor');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'app/renderer/three-bundle.js');

// What window.AnvilThree holds: all of three, and these add-ons.
const ENTRY = [
  "export * from 'three';",
  "export { OrbitControls } from 'three/addons/controls/OrbitControls.js';",
  "export { TransformControls } from 'three/addons/controls/TransformControls.js';",
  "export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';",
  "import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';",
  'export { SkeletonUtils };',
].join('\n');

/**
 * The comment block at the top of the generated file.
 */
function headerFor(packages) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lines = [
    '/*!',
    ' * GENERATED FILE: do not edit by hand.',
    ' * Source: the entry list in scripts/build-three.js, built by it.',
    ' * Rebuild with: npm run build:three',
    ` * Anvil version: ${pkg.version}`,
    ' *',
    ' * three.js for Anvil\'s 3D mode (window.AnvilThree). It bundles these third-party packages:',
    ...packages.flatMap((p) => p.map((l) => ` * ${l}`)),
    ' *',
    ' * All of the bundled code is under the MIT License, which reads:',
    ...MIT_TEXT.map((l) => (l ? ` * ${l}` : ' *')),
    ' */',
    '',
  ];
  return lines.join('\n');
}

/**
 * Bundles three, writes app/renderer/three-bundle.js and prints its size.
 */
async function build() {
  const result = await esbuild.build({
    stdin: { contents: ENTRY, resolveDir: ROOT, sourcefile: 'three-entry.js' },
    outfile: OUT,
    bundle: true,
    minify: true,
    format: 'iife',
    globalName: 'AnvilThree',
    platform: 'browser',
    target: 'chrome120',
    metafile: true,
    write: false,
    logLevel: 'warning',
  });
  const code = result.outputFiles[0].text;
  const packages = packagesIn(result.metafile).map(packageNotice);
  const text = headerFor(packages) + code;
  fs.writeFileSync(OUT, text);
  const size = Buffer.byteLength(text);
  const gz = zlib.gzipSync(text).length;
  console.log(`three-bundle.js: ${size} bytes (${(size / 1024).toFixed(1)} KB), ${(gz / 1024).toFixed(1)} KB gzipped`);
  console.log(`bundled packages: ${packages.length}`);
}

build().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
