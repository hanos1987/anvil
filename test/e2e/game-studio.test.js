'use strict';
// Game Studio end-to-end test (part of npm run e2e): the Game Studio mode on the bar, a project made from the Blockout template (14
// sections), an item edited and saved through the API, the stages, a second project whose items do not leak into the first, and the
// Studios menu still reaching Web and 3D; the layout at 1366 x 768 and on a phone (390 x 844). Screenshots go to docs/shots/:
// game-studio-blockout.png (1600 x 1000), game-studio-blockout-1366.png and game-studio-blockout-phone.png.
// The browser chain is the one studio.test.js uses (studio-harness.js): Chromium -> nginx stand-in -> the real gateway -> the mock
// backend. Run: cd /opt/anvil && xvfb-run -a -s '-screen 0 1600x1000x24' node --test test/e2e/game-studio.test.js
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { start } = require('./studio-harness');
const { clickMode } = require('./mode-tabs');

const SHOTS = path.join(__dirname, '..', '..', 'docs', 'shots');
const WIDE = { width: 1600, height: 1000 };
const LAPTOP = { width: 1366, height: 768 };
const PHONE = { width: 390, height: 844 };
// The sections of the Blockout template: the 13 from the brief, and the decision log (decisions). The decision log's place in the
// list is the server template's; this test checks that it is there.
const TEMPLATE = ['pitch', 'fantasy', 'loop', 'controls', 'kit', 'enemies', 'world', 'progression', 'ui', 'audio', 'tech', 'cuts', 'questions'];
const SECTIONS = 14;

let h, pg, kiln = null, ember = null;
// The page's width is not wider than the window (no sideways scroll on the page).
const fits = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const box = (p, sel) => p.locator(sel).first().boundingBox();
const fontPx = (p, sel) => p.locator(sel).first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() is truthy; fail with a message after the timeout. A throw counts as not yet.
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}
// The game as the server has it, read from the page (the page's own token; nothing is typed in).
const apiGame = (id) => pg.evaluate((gid) => window.A.get(`/api/studio/games/${encodeURIComponent(gid)}`), id);
const currentId = () => pg.evaluate(() => window.A.local.get('game.current', null));
const sectionCount = () => pg.locator('.game-sec').count();
// The items of a game, flat, with their section.
const allItems = (g) => g.sections.flatMap((s) => s.items.map((i) => ({ ...i, sec: s.id })));
// How many item title boxes on the page hold this text (input values are not text content, so this reads the values).
const titled = (text) => pg.locator('.game-item-title').evaluateAll((els, t) => els.filter((e) => e.value === t).length, text);
const shown = (sel) => pg.locator(sel).first().isVisible().catch(() => false);

before(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  h = await start();
  const c = await h.open('game', WIDE);
  pg = c.page;
});

after(async () => {
  if (h) await h.close();
});

test('Game Studio is on the bar after Home, opens an empty state, and a new game starts from the 14-section template', async () => {
  const bar = await pg.locator('#mode-tabs > *').allTextContents();
  assert.deepEqual(bar, ['Home', 'Game Studio', 'Studios']);
  await clickMode(pg, 'game');
  await until(() => shown('#game-work'), 'the Game Studio view');
  await until(async () => (await pg.evaluate(() => window.A.studio.mode)) === 'game', 'Game Studio is the mode on show');
  await until(async () => (await pg.locator('#studio-mode-name').textContent()).trim() === 'Game Studio', 'the mode name says Game Studio');
  assert.equal(await pg.evaluate(() => window.A.studio.mode), 'game');
  assert.equal((await pg.locator('#studio-mode-name').textContent()).trim(), 'Game Studio');
  assert.ok(!(await pg.locator('#studio .doc-chat').isVisible().catch(() => false)), 'no PM chat beside Game Studio');
  // The right pane's form is there whether or not a game exists; the new game's name goes in it.
  await pg.locator('#game-new-name').fill('Kiln');
  await pg.locator('#game-new-btn').click();
  await until(async () => (await sectionCount()) === SECTIONS, 'the 14 template sections show');
  const sections = await pg.locator('.game-sec').evaluateAll((els) => els.map((e) => e.dataset.sec));
  assert.equal(sections.length, SECTIONS);
  assert.ok(sections.includes('decisions'), 'the decision log is a section');
  assert.deepEqual(sections.filter((x) => x !== 'decisions'), TEMPLATE);
  kiln = await currentId();
  assert.ok(kiln, 'the new game is the project on show');
  const g = await apiGame(kiln);
  assert.equal(g.name, 'Kiln');
  assert.equal(g.stage, 'blockout');
  assert.equal(g.sections.length, SECTIONS);
  assert.equal(await pg.locator('#game-projects .game-proj[aria-current="true"] .game-proj-name').textContent(), 'Kiln');
  assert.equal(await pg.locator('#game-pm-slot').getAttribute('data-game'), kiln);
  assert.equal(await pg.locator('#game-pm-slot').getAttribute('data-pm-key'), `gpm:${kiln}`);
  assert.ok(await pg.locator('#game-pm-slot .game-pm-note').isVisible(), 'the PM slot says live PM sessions come later');
});

test('an item is added to Pitch, given a title and text, and both are saved through the API', async () => {
  const pitch = pg.locator('.game-sec[data-sec="pitch"]');
  await pitch.locator('.game-add').click();
  const title = pitch.locator('.game-item-title').last();
  await until(() => title.evaluate((el) => document.activeElement === el), 'the new item title has the focus');
  await title.fill('One line pitch');
  await title.press('Tab');
  const text = pitch.locator('.game-item-text').last();
  await text.fill('A courier who cannot stop moving.');
  await text.press('Tab');
  const saved = await until(async () => {
    const g = await apiGame(kiln);
    return allItems(g).find((i) => i.sec === 'pitch' && i.title === 'One line pitch' && i.text === 'A courier who cannot stop moving.');
  }, 'the item is saved through the API');
  // The address the item shows is the one the server keeps.
  assert.equal(await pitch.locator('.game-item-addr').last().textContent(), `blockout/pitch/${saved.id}`);
  assert.equal(await pitch.locator('.game-item-status').last().inputValue(), 'todo');
  // A status change saves too.
  await pitch.locator('.game-item-status').last().selectOption('done');
  await until(async () => allItems(await apiGame(kiln)).some((i) => i.id === saved.id && i.status === 'done'), 'the status is saved');
});

test('the stage bar moves the project between stages; a stage that is not built shows its card, and the stage is kept', async () => {
  await pg.locator('.game-stage[data-stage="assets"]').click();
  await until(async () => (await pg.locator('.game-card:not(.hidden) .game-card-text').textContent()).trim() === "Assets isn't built yet. Here's what it will check:", 'the Assets card');
  assert.equal(await pg.locator('.game-doc').isVisible(), false, 'the doc is not shown in Assets');
  await until(async () => (await apiGame(kiln)).stage === 'assets', 'the stage is saved for this project');
  await pg.locator('.game-stage[data-stage="ship"]').click();
  await until(async () => (await pg.locator('.game-card:not(.hidden) .game-card-text').textContent()).trim() === "Ship isn't built yet. Here's what it will check:", 'the Ship card');
  await pg.locator('.game-stage[data-stage="blockout"]').click();
  await until(async () => (await pg.locator('.game-sec').first().isVisible()) === true, 'the Blockout doc is back');
  await until(async () => (await apiGame(kiln)).stage === 'blockout', 'Blockout is saved again');
});

test('the Blockout checklist: a tick saves through the API, the evidence saves, and a later stage lists its checks read-only', async () => {
  const promise = pg.locator('.game-check[data-check="promise"]');
  await promise.locator('.game-check-box').check();
  await until(async () => (await apiGame(kiln)).checks.blockout.find((c) => c.id === 'promise').status === 'done', 'the tick is saved through the API');
  await until(async () => (await pg.locator('.game-checks-title').textContent()) === 'Before you move on · 1 of 5', 'the checks heading counts 1 of 5');
  await promise.locator('.game-check-open').click();
  const note = promise.locator('.game-check-text');
  await note.fill('Said it to a friend, who tried it');
  await note.press('Tab');
  await until(async () => (await apiGame(kiln)).checks.blockout.find((c) => c.id === 'promise').text === 'Said it to a friend, who tried it', 'the evidence is saved through the API');
  assert.equal((await apiGame(kiln)).checks.blockout.find((c) => c.id === 'promise').status, 'done', 'and the tick stays');
  // Assets lists its own checks, read-only, on its card.
  await pg.locator('.game-stage[data-stage="assets"]').click();
  await until(async () => (await pg.locator('.game-check-ro > li').count()) > 0, 'the Assets checks show');
  await until(async () => (await pg.locator('.game-check-ro > li').count()) === (await apiGame(kiln)).checks.assets.length, 'the Assets card lists all its checks');
  assert.equal(await pg.locator('.game-check-ro > li').count(), (await apiGame(kiln)).checks.assets.length);
  assert.equal(await pg.locator('.game-check-box:visible').count(), 0, 'and no tick boxes on the card');
  await pg.locator('.game-stage[data-stage="blockout"]').click();
  await until(async () => (await pg.locator('.game-check-box').first().isVisible()) === true, 'the Blockout checklist is back');
});

test('a second game starts empty: the first game\'s items do not show in it, and the list scopes each', async () => {
  await pg.locator('#game-new-name').fill('Ember');
  await pg.locator('#game-new-btn').click();
  await until(async () => (await currentId()) !== kiln, 'Ember is the project on show');
  ember = await currentId();
  await until(async () => (await sectionCount()) === SECTIONS, 'Ember has the template too');
  assert.equal(await titled('One line pitch'), 0, 'Kiln\'s item is not in Ember');
  assert.ok(!allItems(await apiGame(ember)).some((i) => i.title === 'One line pitch'), 'and not in Ember on the server');
  assert.equal(await pg.locator('#game-pm-slot').getAttribute('data-game'), ember, 'the PM slot follows the project on show');
  assert.equal(await pg.locator(`#game-projects .game-proj[data-game="${kiln}"]`).count(), 1);
  assert.equal(await pg.locator(`#game-projects .game-proj[data-game="${ember}"][aria-current="true"]`).count(), 1);
  // Back to Kiln from the list: its item is there again, and the choice is kept on this device.
  await pg.locator(`#game-projects .game-proj[data-game="${kiln}"]`).click();
  await until(async () => (await titled('One line pitch')) === 1, 'Kiln\'s item is back');
  assert.equal(await currentId(), kiln);
  await until(async () => (await pg.locator('#game-projects .game-proj[aria-current="true"] .game-proj-name').textContent()) === 'Kiln', 'Kiln is the row on show');
  assert.equal(await pg.locator('#game-projects .game-proj[aria-current="true"] .game-proj-name').textContent(), 'Kiln');
});

test('the Studios menu still reaches Web and 3D from Game Studio, and Game Studio comes back with the project kept', async () => {
  await clickMode(pg, 'web');
  await until(() => shown('#web-work'), 'Web mode shows its work');
  await until(async () => (await pg.locator('#studios-btn').textContent()) === 'Studios: Web', 'the Studios menu says Web');
  await until(async () => !(await shown('#game-work')), 'the game view is gone while Web is on');
  await clickMode(pg, '3d');
  await until(() => shown('#three-work'), '3D mode shows its view');
  await until(async () => (await pg.locator('#studios-btn').textContent()) === 'Studios: 3D', 'the Studios menu says 3D');
  await clickMode(pg, 'game');
  await until(() => shown('#game-work'), 'Game Studio is back');
  await until(async () => (await pg.locator('.game-sec').count()) === SECTIONS, 'the doc sections are back');
  assert.equal(await currentId(), kiln);
  assert.equal(await pg.locator('.game-sec').count(), SECTIONS);
});

test('the Preview pane is a sandboxed frame with the gray-box placeholder, and setPreview refuses what is not a web address', async () => {
  const frame = pg.locator('#game-preview');
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'scripts only, never same-origin');
  assert.equal(await frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await pg.locator('.game-preview-empty').textContent(), 'Nothing to play yet. When the plain-shapes version is ready, it runs here.');
  assert.ok(await pg.locator('.game-preview-empty').isVisible(), 'the placeholder shows on a desktop');
  await pg.evaluate(() => window.A.gameStudio.setPreview('javascript:alert(1)'));
  assert.equal(await frame.getAttribute('src'), null, 'a javascript: address is refused');
  await pg.evaluate(() => window.A.gameStudio.setPreview('/api/studio/view/none'));
  await until(async () => (await frame.getAttribute('src')) === '/api/studio/view/none', 'a server address goes in the frame');
  await pg.evaluate(() => window.A.gameStudio.setPreview(''));
  assert.ok(await pg.locator('.game-preview-empty').isVisible(), 'and the placeholder comes back');
});

test('the layout holds at 1366 x 768 (a laptop): no sideways scroll, the stage bar and the project list reachable', async () => {
  const c = await h.open('laptop', LAPTOP);
  const lp = c.page;
  await clickMode(lp, 'game');
  await until(async () => (await lp.locator('.game-sec').count()) === SECTIONS, 'the doc shows at 1366');
  assert.ok(await fits(lp), 'no sideways scroll at 1366');
  assert.ok(await lp.locator('.game-stages').isVisible(), 'the stage bar shows');
  assert.ok(await lp.locator('.game-stage[data-stage="ship"]').isVisible(), 'the last stage is on the bar');
  assert.ok(await lp.locator('#game-projects').isVisible(), 'the project list shows beside the doc');
  assert.ok(await lp.locator('#game-new-name').isVisible(), 'and the new game form');
  assert.equal(await lp.locator('.game-projects-btn').isVisible(), false, 'no Projects button on a laptop');
  await lp.screenshot({ path: path.join(SHOTS, 'game-studio-blockout-1366.png'), animations: 'disabled' });
});

test('the layout holds on a phone (390 x 844): touch targets 40 px, 16 px inputs, the projects in a sheet, the preview folded', async () => {
  const c = await h.open('phone', PHONE);
  const pp = c.page;
  await pp.locator('#btn-menu').click();
  await pp.locator('#drawer').waitFor({ state: 'visible' });
  await pp.locator('#drawer-mode-select').selectOption('game');
  await pp.locator('#drawer').waitFor({ state: 'hidden' });
  await until(async () => (await pp.locator('.game-sec').count()) === SECTIONS, 'the doc shows on the phone');
  assert.ok(await fits(pp), 'no sideways scroll on a phone');
  assert.ok(await pp.locator('.game-preview-body').isHidden(), 'the preview starts folded');
  assert.ok(await pp.locator('.game-right').isHidden(), 'the right pane is a sheet, closed');
  const btn = await box(pp, '.game-projects-btn');
  assert.ok(btn && btn.height >= 40, `the Projects button is a 40 px target (${btn && btn.height})`);
  const stage = await box(pp, '.game-stage');
  assert.ok(stage && stage.height >= 40, `a stage is a 40 px target (${stage && stage.height})`);
  assert.equal(await fontPx(pp, '.game-name'), 16, 'the game name input is 16 px');
  // The stage bar scrolls sideways: the last stage is reached by scrolling it into view.
  const ship = pp.locator('.game-stage[data-stage="ship"]');
  await ship.scrollIntoViewIfNeeded();
  assert.ok(await ship.isVisible(), 'the last stage is reachable on the bar');
  // The projects: the button opens the sheet, the list is in it, and a pick closes it.
  await pp.locator('.game-projects-btn').click();
  await until(() => pp.locator('#game-right').isVisible(), 'the projects sheet opens');
  assert.ok(await pp.locator(`#game-projects .game-proj[data-game="${kiln}"]`).isVisible(), 'the project list is in the sheet');
  await pp.screenshot({ path: path.join(SHOTS, 'game-studio-blockout-phone.png'), animations: 'disabled' });
  await pp.locator(`#game-projects .game-proj[data-game="${kiln}"]`).click();
  await until(async () => pp.locator('#game-right').isHidden(), 'a pick closes the sheet');
  assert.ok(await fits(pp), 'still no sideways scroll after the sheet');
});

test('the Blockout view at 1600 x 1000, with a project on show (screenshot docs/shots/game-studio-blockout.png)', async () => {
  // the owner sees Kiln with its one item written and the stage bar on Blockout.
  await until(async () => (await titled('One line pitch')) === 1, 'Kiln\'s pitch is on the page');
  await pg.screenshot({ path: path.join(SHOTS, 'game-studio-blockout.png'), animations: 'disabled' });
  assert.ok(fs.existsSync(path.join(SHOTS, 'game-studio-blockout.png')));
  assert.deepEqual(h.errors.filter((e) => e.startsWith('game:')), [], 'no page errors on the Game Studio page');
});
