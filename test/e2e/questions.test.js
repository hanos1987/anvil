'use strict';
// Browser E2E tests for open PM questions red outline:
// - Thin red outline around only the question's own words (no fill, follows wrapped lines)
// - Accessible ("Open question" for screen readers)
// - Skips quotes & URLs with '?', boxes two questions in one reply and mid-paragraph questions
// - Unrelated owner message does NOT clear open questions
// - PM clear_questions clears only answered question while keeping text intact
// - Small × dismisses one question
// - State survives full page reload
// - Red count pill at top of chat when open questions sit above the visible area, jumping to the oldest one
// - Screenshots in light mode, dark mode, and phone width (390x844)
//
// Run under virtual display + resource limits:
//   QUESTIONS_SHOTS_DIR=./screenshots \
//     systemd-run --scope -p MemoryMax=6G -p CPUQuota=200% -- nice -n 15 \
//     xvfb-run -a -s '-screen 0 1280x900x24' node --test test/e2e/questions.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./studio-harness');

const VIEW_DESKTOP = { width: 1280, height: 820 };
const VIEW_PHONE = { width: 390, height: 844 };
const SHOTS_DIR = process.env.QUESTIONS_SHOTS_DIR || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
    await sleep(60);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

let h;

before(async () => {
  h = await harness.start();
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });
});

after(async () => {
  if (h) await h.close();
  assert.deepEqual(h.errors, [], 'no page errors');
});

test('light, dark, and phone rendering: mid-paragraph, wrapping, two questions, quotes/URLs excluded, accessible, clearing, unrelated message, reload, and above-fold red pill', async () => {
  const { ctx, page } = await h.open('q-desktop', VIEW_DESKTOP);
  try {
    // 1. Reply with a quoted question and a link containing '?' -> MUST produce 0 boxes.
    const eNoBox = h.mock.pushPmReply(
      'Earlier you asked "why does studios not have a dropdown?" and I checked https://example.com/debug?mode=studio&v=2 — all clean now.',
    );

    // 2. Reply with a mid-paragraph question (surrounding sentences stay unboxed) and a long wrapping question.
    const eMid = h.mock.pushPmReply(
      'The screen recorder part A tests are all green. Want me to include the thin red question outline in the same restart, or should we wait until after you test the recorder in Image mode? Everything else is ready either way.',
    );

    // 3. Reply with two separate questions in one message.
    const eTwo = h.mock.pushPmReply(
      'Two quick checks before I package it: Should the outline stay transparent with no background fill? And is a small × button on the right edge easy enough to tap on your phone?',
    );

    await until(() => page.locator('.pm-q').count().then((n) => n === 3), '3 open question outlines appear');

    // Verify zero boxes on the quotes/URL-only reply.
    const noBoxCount = await page.locator(`.row[data-id="${eNoBox.id}"] .pm-q`).count();
    assert.equal(noBoxCount, 0, 'quoted question and URL with ? must not be boxed');

    // Verify mid-paragraph reply has 1 box containing ONLY the question, with transparent background, red border, and SR label.
    const midBox = page.locator(`.row[data-id="${eMid.id}"] .pm-q`);
    assert.equal(await midBox.count(), 1);
    const midInfo = await midBox.evaluate((el) => {
      const s = getComputedStyle(el);
      const sr = el.querySelector('.sr');
      return {
        text: el.textContent,
        srText: sr ? sr.textContent : '',
        ariaLabel: el.getAttribute('aria-label'),
        role: el.getAttribute('role'),
        bg: s.backgroundColor,
        borderColor: s.borderTopColor,
        borderWidth: s.borderTopWidth,
        boxDecBreak: s.boxDecorationBreak || s.webkitBoxDecorationBreak,
        rects: el.getClientRects().length,
      };
    });
    assert.match(midInfo.text, /Want me to include the thin red question outline/);
    assert.doesNotMatch(midInfo.text, /The screen recorder part A tests/);
    assert.doesNotMatch(midInfo.text, /Everything else is ready/);
    assert.match(midInfo.srText, /Open question/i);
    assert.equal(midInfo.ariaLabel, 'Open question');
    assert.equal(midInfo.role, 'note');
    assert.equal(midInfo.bg, 'rgba(0, 0, 0, 0)', 'no fill over text');
    assert.equal(midInfo.borderColor, 'rgb(220, 38, 38)', 'light mode red outline');
    assert.ok(midInfo.rects >= 2, 'long question wraps across multiple inline lines');

    // Verify two questions in one reply -> 2 boxes.
    assert.equal(await page.locator(`.row[data-id="${eTwo.id}"] .pm-q`).count(), 2);

    // Verify right-side pane tabs: defaults to Recent media (never switches by itself), shows count 3 on Unanswered questions tab.
    assert.equal(await page.locator('#pm-tab-media').getAttribute('aria-selected'), 'true', 'starts on Recent media (never auto-switches)');
    assert.equal(await page.locator('#pm-tab-questions').getAttribute('aria-selected'), 'false');
    assert.equal(await page.locator('#pm-q-tab-count').innerText(), '3');
    assert.equal(await page.locator('#pm-q-list').isVisible(), false, 'only one pane tab visible at a time');

    // Switch to Unanswered questions tab -> lists all 3 in full, oldest first, with chat label and time; Recent media hides.
    await page.locator('#pm-tab-questions').click();
    await until(() => page.locator('#pm-q-list .pm-q-card').count().then((n) => n === 3), '3 cards in Unanswered questions tab');
    assert.equal(await page.locator('#pm-media-list').isVisible(), false, 'Recent media list hides when Questions tab is open');
    const firstCardText = await page.locator('#pm-q-list .pm-q-card').first().innerText();
    assert.match(firstCardText, /Want me to include the thin red question outline/, 'oldest question is first');
    assert.match(firstCardText, /PM chat/);

    // Light-mode screenshot (shows red question outlines in chat + Unanswered questions tab open in right pane).
    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, 'questions-light.png') });
    }

    // Dark-mode check & screenshot.
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await sleep(120);
    const darkBorder = await midBox.evaluate((el) => getComputedStyle(el).borderTopColor);
    assert.equal(darkBorder, 'rgb(248, 113, 113)', 'dark mode readable red outline');
    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, 'questions-dark.png') });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

    // 4. Unrelated message from Robin MUST NOT clear any open questions!
    await page.locator('#pm-input').fill('Unrelated note: also check disk space later.');
    await page.locator('#pm-send').click();
    await sleep(300);
    assert.equal(await page.locator('.pm-q').count(), 3, 'unrelated message must NOT clear open questions');
    assert.equal(await page.locator('#pm-q-list .pm-q-card').count(), 3);

    // 5. PM clears the first answered question by id -> outline goes away, text stays, card drops off tab!
    const allQs = h.mock.questionsList().items;
    assert.equal(allQs.length, 3);
    h.mock.clearQuestions([allQs[0].id]);
    await until(() => page.locator('.pm-q').count().then((n) => n === 2), 'answered question outline cleared');
    await until(() => page.locator('#pm-q-list .pm-q-card').count().then((n) => n === 2), 'answered question dropped from tab');
    assert.equal(await page.locator('#pm-q-tab-count').innerText(), '2');
    const midRowText = await page.locator(`.row[data-id="${eMid.id}"]`).innerText();
    assert.match(midRowText, /Want me to include the thin red question outline/, 'question text stays after outline clears');

    // 6. Reload the page -> chosen tab (Unanswered questions) AND the 2 open questions survive reload!
    await page.reload({ waitUntil: 'domcontentloaded' });
    await until(() => page.locator('.pm-q').count().then((n) => n === 2), 'open questions survive page reload');
    assert.equal(await page.locator('#pm-tab-questions').getAttribute('aria-selected'), 'true', 'chosen tab remembered across reload');
    assert.equal(await page.locator('#pm-q-list .pm-q-card').count(), 2);
    assert.equal(await page.locator(`.row[data-id="${eMid.id}"] .pm-q`).count(), 0, 'cleared question stays cleared after reload');

    // 7. Push enough messages so the 2 open questions scroll above the visible chat:
    //    - While the right pane is visible on screen, the separate red #pm-q-above pill stays HIDDEN (tab count replaces it).
    //    - When the right pane is folded away, the red #pm-q-above pill APPEARS and clicking it jumps to the oldest question!
    for (let i = 0; i < 14; i += 1) {
      h.mock.pushPmReply(`Status update #${i + 1}: tests are running cleanly and nothing needs your input here.`);
    }
    await sleep(300);
    assert.equal(await page.locator('#pm-q-above').isVisible(), false, 'red above-fold pill hidden while right pane is on screen');

    // Fold the right pane -> red #pm-q-above pill appears!
    await page.locator('#pm-media-fold').click();
    await until(() => page.locator('#pm-q-above').isVisible(), 'red above-fold open questions count appears when pane is folded');
    const pillText = await page.locator('#pm-q-above').innerText();
    assert.match(pillText, /2 open questions/i);

    // Click the red pill -> jumps directly to the oldest open question!
    const oldestQid = h.mock.questionsList().items[0].id;
    await page.locator('#pm-q-above').click();
    await until(async () => {
      const box = page.locator(`.pm-q[data-qid="${oldestQid}"]`);
      if (await box.count() === 0) return false;
      return box.evaluate((el) => {
        const s = document.getElementById('pm-scroll').getBoundingClientRect();
        const r = el.getBoundingClientRect();
        return r.top >= s.top - 10 && r.bottom <= s.bottom + 10;
      });
    }, 'clicking red count pill scrolls oldest open question into view');

    // Unfold right pane, verify clicking a question card jumps & clicking × in the tab dismisses it.
    await page.locator('#pm-media-rail').click();
    await until(() => page.locator('#pm-q-list .pm-q-card').count().then((n) => n === 2), 'pane unfolded with 2 cards');
    await page.locator(`#pm-q-list .pm-q-card[data-qid="${oldestQid}"] .pm-q-card-x`).click();
    await until(() => page.locator('.pm-q').count().then((n) => n === 1), 'clicking × in tab dismisses one question');
    assert.equal(await page.locator('#pm-q-tab-count').innerText(), '1');
    const eTwoText = await page.locator(`.row[data-id="${eTwo.id}"]`).innerText();
    assert.match(eTwoText, /Should the outline stay transparent/, 'dismissed question text stays');
  } finally {
    await ctx.close();
  }

  // 9. Phone width (390x844): right pane is hidden, red #pm-q-above pill works when scrolled, + phone screenshot!
  const { ctx: pCtx, page: pPage } = await h.open('q-phone', VIEW_PHONE);
  try {
    // One open question is already above the 14 status updates -> phone shows the red #pm-q-above count!
    await until(() => pPage.locator('#pm-q-above').isVisible(), 'phone shows red above-fold count since right pane is hidden');
    // Push one fresh wrapping question right at the bottom so phone screenshot shows BOTH the red above-fold count AND wrapped red outline!
    h.mock.pushPmReply(
      'Ready on mobile too. Should we keep this red outline thin on narrow phone screens as well? Tap × anytime to dismiss it.',
    );
    await until(() => pPage.locator('.pm-q').count().then((n) => n >= 2), 'open questions rendered on phone');
    const phoneMetrics = await pPage.evaluate(() => {
      const boxes = [...document.querySelectorAll('.pm-q')];
      const last = boxes[boxes.length - 1];
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
        lastRects: last ? last.getClientRects().length : 0,
        lastBorder: last ? getComputedStyle(last).borderTopColor : '',
        paneVisible: document.getElementById('pm-media') ? getComputedStyle(document.getElementById('pm-media')).display !== 'none' : false,
      };
    });
    assert.equal(phoneMetrics.overflowX, false, 'no horizontal overflow at phone width');
    assert.equal(phoneMetrics.paneVisible, false, 'right pane hidden on phone');
    assert.ok(phoneMetrics.lastRects >= 2, 'question outline wraps cleanly across lines on phone');
    assert.equal(phoneMetrics.lastBorder, 'rgb(220, 38, 38)');

    if (SHOTS_DIR) {
      await pPage.screenshot({ path: path.join(SHOTS_DIR, 'questions-phone.png') });
    }
  } finally {
    await pCtx.close();
  }
});
