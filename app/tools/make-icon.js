'use strict';
// Writes app/icon.png (512x512) by rendering app/icon.svg in headless Chromium.
// Uses playwright from devDependencies. If its bundled browser is missing, falls back to the newest
// one already in ~/.cache/ms-playwright.
// Run: node app/tools/make-icon.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const N = 512;
const root = path.join(__dirname, '..');
const svgPath = path.join(root, 'icon.svg');
const out = path.join(root, 'icon.png');

// Looks for a browser binary in the playwright cache. Newest version first, and the headless shell
// before the full chromium build when both have the same version.
function cachedBrowser() {
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (!fs.existsSync(cache)) return null;
  const kinds = [
    { prefix: 'chromium_headless_shell-', rank: 0, exes: ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell'] },
    { prefix: 'chromium-', rank: 1, exes: ['chrome-linux64/chrome', 'chrome-linux/chrome'] },
  ];
  const found = [];
  for (const k of kinds) {
    for (const dir of fs.readdirSync(cache)) {
      if (!dir.startsWith(k.prefix)) continue;
      const version = Number(dir.slice(k.prefix.length));
      if (!Number.isFinite(version)) continue;
      for (const exe of k.exes) {
        const file = path.join(cache, dir, exe);
        if (fs.existsSync(file)) found.push({ version, rank: k.rank, file });
      }
    }
  }
  found.sort((a, b) => b.version - a.version || a.rank - b.rank);
  return found.length ? found[0].file : null;
}

// Starts the bundled browser, or the cached one if the bundled one is not installed.
async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (err) {
    const exe = cachedBrowser();
    if (!exe) throw err;
    console.log('bundled browser not found, using', exe);
    return chromium.launch({ executablePath: exe });
  }
}

(async () => {
  // The SVG is pasted into the page as markup so its own size and transparent corners are kept.
  const svg = fs.readFileSync(svgPath, 'utf8').replace(/^<\?xml[^>]*>\s*/, '');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; padding: 0; background: transparent; }
    svg { display: block; }
  </style></head><body>${svg}</body></html>`;

  const browser = await launchBrowser();
  try {
    // deviceScaleFactor 1 keeps the screenshot at exactly N x N pixels.
    const page = await browser.newPage({ viewport: { width: N, height: N }, deviceScaleFactor: 1 });
    await page.setContent(html);
    // omitBackground leaves the area outside the rounded tile transparent.
    await page.screenshot({ path: out, omitBackground: true, clip: { x: 0, y: 0, width: N, height: N } });
  } finally {
    await browser.close();
  }
  console.log('wrote', out, fs.statSync(out).size, 'bytes');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
