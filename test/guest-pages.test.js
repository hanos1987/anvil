'use strict';

// The owner's name in the text the server shows. A generic name, so tests never need a real one.
process.env.ANVIL_OWNER_NAME = 'Sam';
// Tests for server/guest-pages.js: the wrappit page list and share wrapper, and the text rewrite for the guest view. Every
// wrappit call goes through an injected fake (never the real CLI), so nothing real runs. The fake keeps its own page list and
// answers `page list` and `page share` the way the real CLI's output reads. Temp folders for <home>/guest/pages.json.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const guestPages = require('../server/guest-pages.js');

const NOT_SHARED = "Sam hasn't shared this page yet";
const NOT_SHARED_WRITE = "Sam hasn't shared this page for reading yet";
const HREF_RE = /^https:\/\/pages\.wrappit\.dev\/[A-Za-z0-9_-]{20,64}\/?$/;

// Tokens are 20 to 64 characters of letters, digits, '_' and '-'.
const READ_TOKEN = 'AbCdEfGhIjKlMnOpQrSt';
const WRITE_TOKEN = 'WriteTokenWriteToken12';
const READ_URL = `https://pages.wrappit.dev/${READ_TOKEN}/`;
const WRITE_URL = `https://pages.wrappit.dev/${WRITE_TOKEN}/`;

/** The page list as the fixtures start: one read-only link, one viewers-write link, two private pages. */
function startEntries() {
  return [
    { name: 'orbital-pest-control', state: 'link', viewersWrite: true, url: WRITE_URL },
    { name: 'vibe-language', state: 'link', viewersWrite: false, url: READ_URL },
    { name: 'field-notes-plan', state: 'private', viewersWrite: false, url: null },
    { name: 'paper', state: 'private', viewersWrite: false, url: null },
  ];
}

/** One line of `wrappit page list`, as the real CLI prints it. */
function render(e) {
  return `${e.name}  ${e.state}  1.2 MB  -  ${e.viewersWrite ? 'viewers can save  ' : ''}${e.url || ''}`;
}

/**
 * A fake for the wrappit runner. It keeps the page list, prints it for `page list`, and for `page share` turns the named page
 * into a read-only link with the token in shareTokens (or leaves it alone when there is no token, as a failed share would).
 * Every call is recorded. Any other call fails the test.
 */
function fakeWrappit(entries, shareTokens = {}) {
  const calls = [];
  const state = { entries: entries.map((e) => ({ ...e })) };
  const run = async (bin, args, runOpts) => {
    calls.push({ bin, args, cwd: runOpts.cwd, timeout: runOpts.timeout });
    if (args[0] === 'page' && args[1] === 'list') return { stdout: `${state.entries.map(render).join('\n')}\n` };
    if (args[0] === 'page' && args[1] === 'share') {
      const name = args[2];
      const token = shareTokens[name];
      if (token) {
        const e = state.entries.find((x) => x.name === name);
        e.state = 'link';
        e.viewersWrite = false;
        e.url = `https://pages.wrappit.dev/${token}/`;
      }
      return { stdout: '' };
    }
    throw new Error(`unexpected wrappit call: ${args.join(' ')}`);
  };
  return { run, calls, state };
}

/**
 * A guest-pages module on a temp home, with the fake runner and a clock the test moves. The bin is a stub path under the
 * temp folder. The temp folder is removed when the test ends.
 */
function setup(t, { entries = startEntries(), shareTokens = {}, pagesJson } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-pages-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (pagesJson !== undefined) {
    fs.mkdirSync(path.join(home, 'guest'), { recursive: true });
    fs.writeFileSync(path.join(home, 'guest', 'pages.json'), pagesJson);
  }
  const fake = fakeWrappit(entries, shareTokens);
  const bin = path.join(os.tmpdir(), 'guest-pages-stub', 'wrappit');
  const clock = { t: 1_000_000 };
  const gp = guestPages.create({
    config: { home, env: { ANVIL_WRAPPIT_BIN: bin } },
    log: () => {},
    now: () => clock.t,
    run: fake.run,
  });
  return { home, bin, fake, gp, clock };
}

/** The share calls the fake saw. */
function shareCalls(fake) {
  return fake.calls.filter((c) => c.args[0] === 'page' && c.args[1] === 'share');
}

/** All the link hrefs in a list of rewritten pieces. */
function hrefsOf(pieces) {
  return pieces.filter((p) => p.link).map((p) => p.link.href);
}

/** The text a guest reads, from rewritten pieces. */
function visibleText(pieces) {
  return pieces.map((p) => p.text).join('');
}

// ---- wrappit calls ----

test('share runs exactly `page share <name> link --viewers read` and nothing with viewers write', async (t) => {
  const h = setup(t, { shareTokens: { 'field-notes-plan': 'FieldNotesToken123456789' } });
  await h.gp.share('field-notes-plan', { readOnly: true });
  const shares = shareCalls(h.fake);
  assert.equal(shares.length, 1);
  assert.deepEqual(shares[0].args, ['page', 'share', 'field-notes-plan', 'link', '--viewers', 'read']);
  assert.ok(!h.fake.calls.some((c) => c.args.includes('write')), 'no call may ask for viewers write');
});

test('listing runs exactly `page list` in the guest folder, inside the timeout, through the configured bin', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  assert.equal(h.fake.calls.length, 1);
  assert.deepEqual(h.fake.calls[0].args, ['page', 'list']);
  assert.equal(h.fake.calls[0].bin, h.bin);
  assert.equal(h.fake.calls[0].cwd, path.join(h.home, 'guest'));
  assert.equal(h.fake.calls[0].timeout, 30000);
});

test('share refuses a name that is not a page name, before wrappit runs for it', async (t) => {
  const h = setup(t);
  const bad = ['Bad Name', '../etc', 'a;rm -rf /', '-leading', 'Orbital-pest-control', '', 'x'.repeat(90), 'a/b'];
  for (const name of bad) {
    await assert.rejects(h.gp.share(name, { readOnly: true }), /not a page name/, `refuse ${JSON.stringify(name)}`);
  }
  assert.equal(shareCalls(h.fake).length, 0);
});

test('share refuses a name that is not in the wrappit list', async (t) => {
  const h = setup(t);
  await assert.rejects(h.gp.share('not-listed-page', { readOnly: true }), /no wrappit page with that name/);
  assert.equal(shareCalls(h.fake).length, 0);
});

test('share refuses anything but read-only', async (t) => {
  const h = setup(t, { shareTokens: { paper: 'PaperToken1234567890123' } });
  await assert.rejects(h.gp.share('paper', { readOnly: false }), /only read-only sharing/);
  assert.equal(shareCalls(h.fake).length, 0);
});

test('share fails when wrappit does not show the page as a read-only link, and records nothing', async (t) => {
  const h = setup(t); // no token: the fake leaves the page private
  await assert.rejects(h.gp.share('paper', { readOnly: true }), /did not share paper read-only/);
  assert.equal(shareCalls(h.fake).length, 1);
  assert.equal(fs.existsSync(path.join(h.home, 'guest', 'pages.json')), false);
});

test('share records the approval in <home>/guest/pages.json and returns the live url', async (t) => {
  const h = setup(t, { shareTokens: { 'field-notes-plan': 'FieldNotesToken123456789' } });
  const out = await h.gp.share('field-notes-plan', { readOnly: true });
  assert.deepEqual(out, { name: 'field-notes-plan', url: 'https://pages.wrappit.dev/FieldNotesToken123456789/' });
  const saved = JSON.parse(fs.readFileSync(path.join(h.home, 'guest', 'pages.json'), 'utf8'));
  assert.equal(saved['field-notes-plan'].url, out.url);
  assert.equal(typeof saved['field-notes-plan'].at, 'string');
});

test('a broken pages.json stops a share before wrappit runs', async (t) => {
  const h = setup(t, { shareTokens: { paper: 'PaperToken1234567890123' }, pagesJson: '{not json' });
  await assert.rejects(h.gp.share('paper', { readOnly: true }), SyntaxError);
  assert.equal(shareCalls(h.fake).length, 0);
});

test('a viewers-write page is shared read-only and then its name shows as a link', async (t) => {
  const h = setup(t, { shareTokens: { 'orbital-pest-control': 'OrbitalReadToken1234567' } });
  await h.gp.listPages();
  assert.deepEqual(h.gp.rewriteText('orbital-pest-control'), [{ text: NOT_SHARED_WRITE, blocked: true }]);
  await h.gp.share('orbital-pest-control', { readOnly: true });
  assert.deepEqual(shareCalls(h.fake)[0].args, ['page', 'share', 'orbital-pest-control', 'link', '--viewers', 'read']);
  assert.deepEqual(h.gp.rewriteText('orbital-pest-control'), [
    { text: 'orbital-pest-control', link: { href: 'https://pages.wrappit.dev/OrbitalReadToken1234567/', name: 'orbital-pest-control' } },
  ]);
});

test('listing is cached for 30 seconds', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  await h.gp.listPages();
  assert.equal(h.fake.calls.length, 1);
  h.clock.t += 29_000;
  await h.gp.listPages();
  assert.equal(h.fake.calls.length, 1);
  h.clock.t += 2_000;
  await h.gp.listPages();
  assert.equal(h.fake.calls.length, 2);
});

test('the real wrappit is refused in a test run unless a stub is named', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-pages-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // No run injected: the default runner must refuse before it spawns anything.
  const gp = guestPages.create({ config: { home, env: { ANVIL_TEST: '1' } }, log: () => {} });
  await assert.rejects(gp.listPages(), /refusing to run the real wrappit/);
  assert.equal(fs.existsSync(path.join(home, 'guest')), false, 'nothing is made in the guest folder before the refusal');
});

test('testRefusal lets only a stub under the temp folder or test/fake run in a test', () => {
  const stub = path.join(os.tmpdir(), 'stub-folder', 'wrappit');
  const fakeDir = path.resolve(__dirname, 'fake', 'wrappit');
  assert.equal(guestPages.testRefusal({ ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: stub }), null);
  assert.equal(guestPages.testRefusal({ ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: fakeDir }), null);
  assert.ok(guestPages.testRefusal({ ANVIL_TEST: '1' }), 'no bin is refused');
  assert.ok(guestPages.testRefusal({ ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: 'wrappit' }), 'the bare name is refused');
  assert.ok(guestPages.testRefusal({ ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: '/usr/local/bin/wrappit' }), 'a real path is refused');
  assert.ok(guestPages.testRefusal({ ANVIL_TEST: '1', ANVIL_WRAPPIT_BIN: '/opt/x/wrappit' }), 'a wrappit outside the stub folders is refused');
});

// ---- listing ----

test('listPages parses the lines of `wrappit page list`', async (t) => {
  const h = setup(t);
  const list = await h.gp.listPages();
  assert.deepEqual(list, [
    { name: 'orbital-pest-control', state: 'link', url: WRITE_URL, viewersWrite: true },
    { name: 'vibe-language', state: 'link', url: READ_URL, viewersWrite: false },
    { name: 'field-notes-plan', state: 'private', url: null, viewersWrite: false },
    { name: 'paper', state: 'private', url: null, viewersWrite: false },
  ]);
});

test('listPages skips lines that do not look like a page, and drops a url that is not a shared link', async (t) => {
  const h = setup(t);
  const raw = [
    'NAME  STATE  SIZE',
    '',
    'Mixed-Case  link  1 KB  -  https://pages.wrappit.dev/AbCdEfGhIjKlMnOpQrSt/',
    'odd-link  link  1 KB  -  https://pages.wrappit.dev/v/AbCdEfGhIjKlMnOpQrSt',
    `good-page  link  1 KB  -  ${READ_URL}`,
  ];
  const gp = guestPages.create({
    config: { home: h.home, env: {} },
    log: () => {},
    run: async () => ({ stdout: `${raw.join('\n')}\n` }),
  });
  assert.deepEqual(await gp.listPages(), [
    { name: 'odd-link', state: 'link', url: null, viewersWrite: false },
    { name: 'good-page', state: 'link', url: READ_URL, viewersWrite: false },
  ]);
});

// ---- text rewrite for the guest ----

const OWNER_TEXTS = [
  'a https://pages.wrappit.dev/v/AbCdEfGhIjKlMnOpQrSt b',
  'https://wrappit.dev/app/projects',
  'see https://www.wrappit.dev/x and more',
  'http://pages.wrappit.dev/AbCdEfGhIjKlMnOpQrSt/',
  'https://team.wrappit.dev/whatever',
  'https://pages.wrappit.dev/AbCdEfGhIjKlMnOpQrSt/?token=1',
  `https://pages.wrappit.dev:443/AbCdEfGhIjKlMnOpQrSt/`,
  'xhttps://pages.wrappit.dev/v/SecretSecretSecret1234',
  'pages.wrappit.dev/v/SecretSecretSecret1234',
];

test('owner links are removed from the guest text and replaced by the placeholder', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  for (const text of OWNER_TEXTS) {
    const pieces = h.gp.rewriteText(text);
    const blocked = pieces.filter((p) => p.blocked);
    assert.equal(blocked.length, 1, `one blocked piece for ${JSON.stringify(text)}`);
    assert.equal(blocked[0].text, NOT_SHARED);
    assert.equal(pieces.filter((p) => p.link).length, 0, `no link for ${JSON.stringify(text)}`);
    const shown = visibleText(pieces);
    assert.ok(!/wrappit\.dev|Secret|AbCdEf/.test(shown), `nothing of the URL is shown: ${shown}`);
  }
});

test('a wrappit host mention that has a token but no shared-link shape is blocked, not forwarded', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const pieces = h.gp.rewriteText(`go to https://pages.wrappit.dev/${READ_TOKEN}/?x=1 now`);
  assert.deepEqual(pieces, [{ text: 'go to ' }, { text: NOT_SHARED, blocked: true }, { text: ' now' }]);
});

test('an unknown shared-looking token is blocked', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const pieces = h.gp.rewriteText('see https://pages.wrappit.dev/UnknownTokenNobodyShared1/ here');
  assert.deepEqual(pieces, [{ text: 'see ' }, { text: NOT_SHARED, blocked: true }, { text: ' here' }]);
});

test('a read-only shared link in the text becomes a link to that exact url', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const pieces = h.gp.rewriteText(`see ${READ_URL} now`);
  assert.deepEqual(pieces, [
    { text: 'see ' },
    { text: 'vibe-language', link: { href: READ_URL, name: 'vibe-language' } },
    { text: ' now' },
  ]);
});

test('a shared-looking url for a viewers-write page is blocked with the write placeholder', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  assert.deepEqual(h.gp.rewriteText(WRITE_URL), [{ text: NOT_SHARED_WRITE, blocked: true }]);
});

test('a private page name without an approval is replaced by the placeholder', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  assert.deepEqual(h.gp.rewriteText('the field-notes-plan doc'), [
    { text: 'the ' },
    { text: NOT_SHARED, blocked: true },
    { text: ' doc' },
  ]);
});

test('a page the listing shows as private is not linked, even with an old approval in pages.json', async (t) => {
  const approvedUrl = 'https://pages.wrappit.dev/FieldNotesToken123456789/';
  const h = setup(t, { pagesJson: JSON.stringify({ 'field-notes-plan': { url: approvedUrl, at: '2026-11-01T00:00:00.000Z' } }) });
  await h.gp.listPages();
  assert.deepEqual(h.gp.rewriteText('field-notes-plan'), [{ text: NOT_SHARED, blocked: true }]);
  assert.equal(h.gp.sharedUrlFor('field-notes-plan'), null);
  const kept = JSON.parse(fs.readFileSync(path.join(h.home, 'guest', 'pages.json'), 'utf8'));
  assert.equal(kept['field-notes-plan'].url, approvedUrl, 'the record stays on file');
});

test('a page that is private again is shared again by the owner: the new link is used', async (t) => {
  const h = setup(t, { entries: startEntries(), shareTokens: { 'field-notes-plan': 'ReshareToken1234567890' } });
  await h.gp.listPages();
  await h.gp.share('field-notes-plan', { readOnly: true });
  const pieces = h.gp.rewriteText('field-notes-plan');
  assert.deepEqual(hrefsOf(pieces), ['https://pages.wrappit.dev/ReshareToken1234567890/']);
});

test('a page listed as a read-only link works from the listing alone (approval not needed)', async (t) => {
  const h = setup(t, { pagesJson: JSON.stringify({}) });
  await h.gp.listPages();
  assert.equal(h.gp.sharedUrlFor('vibe-language'), READ_URL);
  assert.deepEqual(hrefsOf(h.gp.rewriteText('vibe-language')), [READ_URL]);
});

test('40 concurrent listings run wrappit once (single flight)', async (t) => {
  const h = setup(t);
  const results = await Promise.all(Array.from({ length: 40 }, () => h.gp.listPages()));
  assert.equal(h.fake.calls.length, 1, 'one run for all 40 callers');
  assert.equal(results.length, 40);
  assert.ok(results.every((r) => r === results[0]), 'they all get the same listing');
});

test('a failed listing is remembered for 30 seconds: no run per request, then a retry', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-pages-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const clock = { t: 1_000_000 };
  let runs = 0;
  const gp = guestPages.create({
    config: { home, env: { ANVIL_WRAPPIT_BIN: path.join(os.tmpdir(), 'guest-pages-stub', 'wrappit') } },
    log: () => {},
    now: () => clock.t,
    run: async () => {
      runs += 1;
      throw new Error('wrappit is down');
    },
  });
  await assert.rejects(gp.listPages(), /wrappit is down/);
  await Promise.all(Array.from({ length: 40 }, () => assert.rejects(gp.listPages(), /wrappit is down/)));
  assert.equal(runs, 1, 'the failure is not run again for every request');
  clock.t += 29_000;
  await assert.rejects(gp.listPages());
  assert.equal(runs, 1);
  clock.t += 2_000;
  await assert.rejects(gp.listPages(), /wrappit is down/);
  assert.equal(runs, 2, 'after 30 seconds wrappit is asked again');
});

test('an approval whose url is not a shared link is never used', async (t) => {
  const h = setup(t, {
    pagesJson: JSON.stringify({
      'field-notes-plan': { url: 'https://evil.example/AbCdEfGhIjKlMnOpQrSt/' },
      paper: { url: 'https://pages.wrappit.dev/v/AbCdEfGhIjKlMnOpQrSt' },
    }),
  });
  await h.gp.listPages();
  const pieces = h.gp.rewriteText('field-notes-plan and paper');
  assert.equal(hrefsOf(pieces).length, 0);
  assert.equal(h.gp.sharedUrlFor('field-notes-plan'), null);
});

test('a page name is matched as a whole word, case-sensitively, and needs a hyphen and 6 characters', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  // Longer names around the page name: no match.
  assert.deepEqual(h.gp.rewriteText('vibe-language-old'), [{ text: 'vibe-language-old' }]);
  assert.deepEqual(h.gp.rewriteText('Vibe-language'), [{ text: 'Vibe-language' }]);
  assert.deepEqual(h.gp.rewriteText('xvibe-language'), [{ text: 'xvibe-language' }]);
  // A full stop after the name is a word boundary.
  assert.deepEqual(h.gp.rewriteText('vibe-language.'), [
    { text: 'vibe-language', link: { href: READ_URL, name: 'vibe-language' } },
    { text: '.' },
  ]);
  // No hyphen, so no match, even when the page is listed.
  assert.deepEqual(h.gp.rewriteText('paper'), [{ text: 'paper' }]);
});

test('text with no wrappit reference stays as it is', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  assert.deepEqual(h.gp.rewriteText('see https://example.com/a and plain words'), [{ text: 'see https://example.com/a and plain words' }]);
  assert.deepEqual(h.gp.rewriteText(''), [{ text: '' }]);
  assert.deepEqual(h.gp.rewriteText(undefined), [{ text: '' }]);
});

test('every link href a guest can get is a read-only shared link', async (t) => {
  const h = setup(t, {
    pagesJson: JSON.stringify({ 'field-notes-plan': { url: 'https://pages.wrappit.dev/FieldNotesToken123456789/' } }),
  });
  await h.gp.listPages();
  const inputs = [
    `${READ_URL} ${WRITE_URL} https://pages.wrappit.dev/v/x vibe-language field-notes-plan`,
    `${READ_URL}?x ${READ_URL}#y https://pages.wrappit.dev/${READ_TOKEN} ${READ_URL.slice(0, -1)}`,
    'orbital-pest-control vibe-language vibe-language-x',
  ];
  let links = 0;
  for (const text of inputs) {
    for (const href of hrefsOf(h.gp.rewriteText(text))) {
      links += 1;
      assert.match(href, HREF_RE);
    }
  }
  assert.ok(links >= 3, 'the test found links to check');
});

test('no owner token and no write url reaches a guest through any path', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const all = [...OWNER_TEXTS, WRITE_URL, `${WRITE_URL}/x`, 'orbital-pest-control', 'paper and vibe-language'];
  for (const text of all) {
    const shown = JSON.stringify(h.gp.rewriteText(text));
    assert.ok(!shown.includes(WRITE_TOKEN), `write token hidden in ${JSON.stringify(text)}`);
    assert.ok(!shown.includes('/v/'), `owner path hidden in ${JSON.stringify(text)}`);
  }
});

// ---- references ----

test('pageRefs finds owner, private and shared references, deduped', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const refs = h.gp.pageRefs([
    'owner https://pages.wrappit.dev/v/AbCdEfGhIjKlMnOpQrSt and field-notes-plan',
    'vibe-language',
    READ_URL,
    'orbital-pest-control',
    'field-notes-plan again',
  ]);
  assert.deepEqual(refs, [
    { kind: 'owner', name: null, url: null, viewersWrite: false },
    { kind: 'private', name: 'field-notes-plan', url: null, viewersWrite: false },
    { kind: 'shared', name: 'vibe-language', url: READ_URL, viewersWrite: false },
    { kind: 'shared', name: 'orbital-pest-control', url: null, viewersWrite: true },
  ]);
  assert.ok(!JSON.stringify(refs).includes(WRITE_TOKEN), 'the write url is never returned');
});

test('pageRefs gives nothing for plain text and an empty list', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  assert.deepEqual(h.gp.pageRefs(['just words', '']), []);
  assert.deepEqual(h.gp.pageRefs([]), []);
});

test('sharedUrlFor gives only a read-only shared url or an approved one', async (t) => {
  const approvedUrl = 'https://pages.wrappit.dev/FieldNotesToken123456789/';
  const h = setup(t, { pagesJson: JSON.stringify({ 'field-notes-plan': { url: approvedUrl } }) });
  await h.gp.listPages();
  assert.equal(h.gp.sharedUrlFor('vibe-language'), READ_URL);
  assert.equal(h.gp.sharedUrlFor('orbital-pest-control'), null, 'viewers-write gives nothing');
  assert.equal(h.gp.sharedUrlFor('paper'), null, 'private and not approved gives nothing');
  assert.equal(h.gp.sharedUrlFor('field-notes-plan'), null, 'a page listed as private gives nothing, even if approved before');
  assert.equal(h.gp.sharedUrlFor('nothing-listed-here'), null);
  assert.equal(h.gp.sharedUrlFor('Bad Name'), null);
  assert.equal(h.gp.sharedUrlFor(undefined), null);
});

test('after a share the page reads as shared in the references too', async (t) => {
  const h = setup(t, { shareTokens: { 'field-notes-plan': 'FieldNotesToken123456789' } });
  assert.deepEqual(h.gp.pageRefs(['field-notes-plan']), [], 'nothing is known before a listing');
  await h.gp.listPages();
  await h.gp.share('field-notes-plan', { readOnly: true });
  assert.deepEqual(h.gp.pageRefs(['field-notes-plan']), [
    { kind: 'shared', name: 'field-notes-plan', url: 'https://pages.wrappit.dev/FieldNotesToken123456789/', viewersWrite: false },
  ]);
});

// ---- look-alike hosts in a doc's text are hidden like owner links ----

test('a look-alike of the Wrappit host in doc text (dots, zero-width, percent escapes) is hidden per token', async (t) => {
  const h = setup(t);
  await h.gp.listPages();
  const looks = [
    'see pages.wrappit。dev/v/abc now',
    'see pages.wrappit．dev/v/abc now',
    'see pages.wrappit｡dev/v/abc now',
    'see pages.wrappit​.dev/v/abc now',
    'see wrappit%2Edev/v/abc now',
    'see pages.wrap​pit．dev now',
  ];
  for (const text of looks) {
    const pieces = h.gp.rewriteText(text);
    const shown = visibleText(pieces);
    assert.equal(/wrappit|pageswrappit/i.test(shown), false, `${JSON.stringify(text)} shows ${JSON.stringify(shown)}`);
    assert.equal(pieces.some((p) => p.blocked && p.text === NOT_SHARED), true, text);
    assert.equal(shown.startsWith('see '), true, 'the rest of the text stays');
  }
  // Ordinary words are left alone.
  assert.equal(visibleText(h.gp.rewriteText('the wrap and the pit and dev tools')), 'the wrap and the pit and dev tools');
});

test('share checks the result on a fresh listing, not one that was in flight before the change', async (t) => {
  const h = setup(t, { shareTokens: { paper: 'FreshShareToken1234567890' } });
  await h.gp.listPages();
  const before = h.fake.calls.filter((c) => c.args[0] === 'page' && c.args[1] === 'list').length;
  await h.gp.share('paper', { readOnly: true });
  const lists = h.fake.calls.filter((c) => c.args[0] === 'page' && c.args[1] === 'list').length - before;
  assert.equal(lists, 2, 'one listing before the share and one fresh listing after it');
  assert.equal(h.gp.sharedUrlFor('paper'), 'https://pages.wrappit.dev/FreshShareToken1234567890/');
});
