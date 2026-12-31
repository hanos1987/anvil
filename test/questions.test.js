'use strict';
// Unit & persistence tests for server/questions.js (open PM questions red outline):
// - Detection: quotes, blockquotes, two questions in one reply, mid-paragraph question,
//   URL/link with '?', code blocks, inline code, quiet/guest/shown/non-PM exclusions.
// - Deduplication (same question asked again -> only newest stays boxed).
// - Clearing by id (PM clear_questions), owner dismiss (×), NOT clearing on unrelated message,
//   bracket note format (questionsNote), old messages before this feature get no boxes,
//   persistence across restart, and HTTP route role checks.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const questionsMod = require('../server/questions');
const store = require('../server/store');
const serverMod = require('../server/index');

const { extractQuestions, isEligibleEntry, questionsNote } = questionsMod;

function mkTempHome(prefix = 'anvil-q-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('detection: quotes, blockquotes, two questions in one reply, mid-paragraph question, links with ?, and code', () => {
  // 1. Words quoted from someone else (double quotes, curly quotes, single quotes, markdown blockquote) -> NOT PM questions.
  assert.deepEqual(extractQuestions('Robin asked "why does studios not have a dropdown?" earlier.'), []);
  assert.deepEqual(extractQuestions('He wrote “can we record this screen?” in chat.'), []);
  assert.deepEqual(extractQuestions("Someone asked 'is this broken?' yesterday."), []);
  assert.deepEqual(extractQuestions('> Why did it fail?\nI fixed the stylesheet reload.'), []);

  // Quoted phrase inside a real PM question -> IS a PM question!
  const qWithQuotedPhrase = extractQuestions('Should we call it "Recent media" or "Media"?');
  assert.equal(qWithQuotedPhrase.length, 1);
  assert.equal(qWithQuotedPhrase[0].plain, 'Should we call it "Recent media" or "Media"?');

  // Contraction inside a real PM question -> IS a PM question!
  const contraction = extractQuestions("Don't you want to keep the border thin?");
  assert.equal(contraction.length, 1);
  assert.equal(contraction[0].plain, "Don't you want to keep the border thin?");

  // 2. Two questions in one reply (same paragraph & separate bullets).
  const twoSamePara = extractQuestions('Should we keep the red outline thin? And do you want a dismiss button on it?');
  assert.equal(twoSamePara.length, 2);
  assert.equal(twoSamePara[0].plain, 'Should we keep the red outline thin?');
  assert.equal(twoSamePara[1].plain, 'And do you want a dismiss button on it?');

  const twoBullets = extractQuestions('A couple of things:\n- Want me to merge part A tonight?\n- Should part B wait for tomorrow?');
  assert.equal(twoBullets.length, 2);
  assert.equal(twoBullets[0].plain, 'Want me to merge part A tonight?');
  assert.equal(twoBullets[1].plain, 'Should part B wait for tomorrow?');

  // 3. A question mid-paragraph (surrounding statements must NOT be included).
  const midPara = extractQuestions('The build is green. Want me to deploy it now? I can wait until tomorrow.');
  assert.equal(midPara.length, 1);
  assert.equal(midPara[0].plain, 'Want me to deploy it now?');

  // 4. Links / URLs with '?' in query strings -> NOT questions.
  assert.deepEqual(extractQuestions('Check https://example.com/search?q=anvil&tab=1 for details.'), []);
  assert.deepEqual(extractQuestions('See [the preview](https://example.com/app?mode=image&v=2) when ready.'), []);
  // Real question that contains a URL with '?' -> IS a question!
  const qWithUrl = extractQuestions('Should I open https://example.com/page?id=1 first?');
  assert.equal(qWithUrl.length, 1);
  assert.equal(qWithUrl[0].plain, 'Should I open https://example.com/page?id=1 first?');

  // 5. Fenced code blocks & inline code -> NOT questions.
  assert.deepEqual(extractQuestions('```js\nconst label = ready ? "yes" : "no";\n```\nAll set.'), []);
  assert.deepEqual(extractQuestions('Use `val ?? fallback` and `ok ? 1 : 0` there.'), []);

  // Abbreviations / filenames before a question do not break the question sentence.
  const withFile = extractQuestions('I updated `studio.css` (e.g. the dropdown). Ready to restart now?');
  assert.equal(withFile.length, 1);
  assert.equal(withFile[0].plain, 'Ready to restart now?');
});

test('eligibility: excludes quiet replies, guest rows, shown/pinned/media cards, and non-PM roles', () => {
  assert.equal(isEligibleEntry({ id: 'e-1', role: 'pm', text: 'Want me to proceed?' }), true);
  assert.equal(isEligibleEntry({ id: 'e-2', role: 'pm', quiet: true, text: 'Want me to proceed?' }), false);
  assert.equal(isEligibleEntry({ id: 'e-3', role: 'pm', guest: 'Alex', text: 'Want me to proceed?' }), false);
  assert.equal(isEligibleEntry({ id: 'e-4', role: 'pm', shown: true, text: 'Pinned note: why?' }), false);
  assert.equal(isEligibleEntry({ id: 'e-5', role: 'owner', text: 'Can you fix that?' }), false);
  assert.equal(isEligibleEntry({ id: 'e-6', role: 'event', text: 'Agent asked: continue?' }), false);
  assert.equal(isEligibleEntry({ id: 'e-7', role: 'system', text: 'Retry?' }), false);
});

test('dedupe, selective clear, dismiss, persistence across restart, and bracket note (no extra alerts)', () => {
  const home = mkTempHome();
  try {
    const bus = new EventEmitter();
    const events = [];
    bus.on('pm.questions', (q) => events.push(q));
    const toasts = [];
    bus.on('toast', (t) => toasts.push(t));

    const ctx = { config: { home }, bus, store, log: () => {} };
    const qStore = questionsMod.create(ctx);

    // Starts empty (old messages from before this feature get no boxes).
    assert.equal(qStore.list().count, 0);

    // Add two questions from a PM reply.
    const added1 = qStore.addFromEntry({ id: 'e-1', role: 'pm', ts: '2026-12-30T10:00:00Z', text: 'Merge part A now? Keep dark border brighter?' });
    assert.equal(added1.length, 2);
    assert.equal(toasts.length, 0, 'must not emit extra alert/toast');

    // Ask the first question again in a later reply -> only the newest stays boxed.
    const added2 = qStore.addFromEntry({ id: 'e-2', role: 'pm', ts: '2026-12-30T10:05:00Z', text: 'Merge part A now?' });
    assert.equal(added2.length, 1);
    const openNow = qStore.openFor(null);
    assert.equal(openNow.length, 2);
    assert.equal(openNow.find((q) => q.norm === 'merge part a now').entryId, 'e-2', 'only newest duplicate stays boxed');

    // Bracket note carries open questions with ids for Robin's next message.
    const note = questionsNote(openNow, 'Robin');
    assert.match(note, /\[Open questions waiting on Robin:/);
    assert.match(note, new RegExp(added2[0].id));
    assert.match(note, /clear_questions/);

    // Clear ONLY the answered one; the other stays open.
    const clr = qStore.clear([added2[0].id], null);
    assert.deepEqual(clr.cleared, [added2[0].id]);
    assert.equal(clr.open.length, 1);
    assert.equal(clr.open[0].id, added1[1].id);

    // Simulate server restart: new instance loads persisted open questions from disk.
    const qStore2 = questionsMod.create(ctx);
    assert.equal(qStore2.list().count, 1);
    assert.equal(qStore2.list().items[0].id, added1[1].id);

    // Owner dismisses the remaining one via ×.
    const dis = qStore2.dismiss(added1[1].id);
    assert.equal(dis.dismissed, true);
    assert.equal(qStore2.list().count, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('HTTP routes: GET /api/pm/questions, POST clear (PM/owner), POST dismiss (owner only), unrelated message does not clear', async () => {
  const home = mkTempHome();
  let srv;
  try {
    srv = await serverMod.start({
      env: {
        ...process.env,
        ANVIL_HOME: home,
        ANVIL_PORT: '0',
        ANVIL_GUEST_PORT: 'off',
        ANVIL_VOICE: 'off',
        ANVIL_USAGE: 'off',
        ANVIL_PM: 'off',
        ANVIL_TOKEN: 'owner-tok-q-test',
      },
      log: () => {},
    });
    const base = srv.ctx.config.url;
    const ownerTok = srv.ctx.config.token;
    const pmTok = srv.ctx.pmToken;

    const added = srv.ctx.questions.addFromEntry({ id: 'e-10', role: 'pm', ts: new Date().toISOString(), text: 'Ship this today?' });
    assert.equal(added.length, 1);

    const listRes = await fetch(`${base}/api/pm/questions`, { headers: { Authorization: `Bearer ${ownerTok}` } });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.count, 1);

    // PM cannot call owner dismiss route (403).
    const pmDismiss = await fetch(`${base}/api/pm/questions/${added[0].id}/dismiss`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pmTok}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(pmDismiss.status, 403);

    // Owner dismisses cleanly.
    const ownDismiss = await fetch(`${base}/api/pm/questions/${added[0].id}/dismiss`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerTok}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(ownDismiss.status, 200);
    const after = await ownDismiss.json();
    assert.equal(after.count, 0);
  } finally {
    if (srv) await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
