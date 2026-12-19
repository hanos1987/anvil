'use strict';
// Builds the shared doc editor into one browser file: app/renderer/doc-editor.js. The renderer loads it with a plain
// <script> tag (no bundler, CSP script-src 'self'), so TipTap and ProseMirror are bundled in here. The output is GENERATED:
// do not edit it by hand. Change app/editor/*.js and run `npm run build:editor`, then commit the regenerated file.
// The header of the output lists every third-party package bundled in, with its copyright line and the MIT licence text.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'app/editor/entry.js');
const OUT = path.join(ROOT, 'app/renderer/doc-editor.js');

// The standard MIT permission notice. Each bundled package's copyright line sits above it in the header.
const MIT_TEXT = [
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
  'of this software and associated documentation files (the "Software"), to deal',
  'in the Software without restriction, including without limitation the rights',
  'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
  'copies of the Software, and to permit persons to whom the Software is',
  'furnished to do so, subject to the following conditions:',
  '',
  'The above copyright notice and this permission notice shall be included in all',
  'copies or substantial portions of the Software.',
  '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
  'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
  'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
  'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
  'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
  'SOFTWARE.',
];

/**
 * The package names (scoped or not) that the bundle took code from, found from the input paths in the esbuild metafile.
 */
function packagesIn(metafile) {
  const names = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}

/**
 * The header lines for one bundled package: name, version, licence, and its copyright lines. A package that is not MIT, or
 * has no copyright line in its licence file, stops the build, so nothing is shipped without its notice.
 */
function packageNotice(name) {
  const dir = path.join(ROOT, 'node_modules', name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (pkg.license !== 'MIT') throw new Error(`${name} is ${pkg.license}, not MIT: check before bundling it`);
  const licenceFile = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  if (!licenceFile) throw new Error(`${name} ships no licence file`);
  const copyrights = fs.readFileSync(licenceFile, 'utf8').split('\n')
    .map((l) => l.trim())
    .filter((l) => /^(Copyright|\(c\)|©)/i.test(l) && !l.includes('*/'));
  if (!copyrights.length) throw new Error(`${name} has no copyright line in ${path.basename(licenceFile)}`);
  return [`${name} ${pkg.version} (MIT)`, ...copyrights.map((c) => `  ${c}`)];
}

/**
 * The comment block at the top of the generated file.
 */
function headerFor(packages) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lines = [
    '/*!',
    ' * GENERATED FILE: do not edit by hand.',
    ' * Source: app/editor/*.js (entry app/editor/entry.js), built by scripts/build-editor.js.',
    ' * Rebuild with: npm run build:editor',
    ` * Anvil version: ${pkg.version}`,
    ' *',
    ' * Shared doc editor for Anvil (window.AnvilDocEditor). It bundles these third-party packages:',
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
 * Bundles the editor, writes app/renderer/doc-editor.js and prints its size.
 */
async function build() {
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    outfile: OUT,
    bundle: true,
    minify: true,
    format: 'iife',
    globalName: 'AnvilDocEditor',
    platform: 'browser',
    target: 'chrome120',
    define: { 'process.env.NODE_ENV': '"production"' },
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
  console.log(`doc-editor.js: ${size} bytes (${(size / 1024).toFixed(1)} KB), ${(gz / 1024).toFixed(1)} KB gzipped`);
  console.log(`bundled packages: ${packages.length}`);
}

// scripts/build-three.js builds its header with these too.
module.exports = { MIT_TEXT, packagesIn, packageNotice };

if (require.main === module) {
  build().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
