'use strict';
// Browser E2E tests for the built-in Anvil screen recorder (app/renderer/recorder.js + server/web.js + server/recordings.js).
// Uses fake <canvas>.captureStream() screen sources (CPU only, no real screen capture) across the full web gateway chain:
// Chromium -> HTTPS stand-in (/anvil/) -> real server/web.js -> mock-backend (running real server/recordings.js + real ffmpeg).
// Tests:
// 1. Reachable from every mode (Home + Image mode), popover defaults (mic OFF, limits shown), full Record -> Stop -> MP4 in chat & Recent media, plus screenshots.
// 2. Stopping from the browser's own sharing bar (videoTrack 'ended') saves the clip cleanly.
// 3. Dropped connection mid-recording (503 on chunk upload) shows Reconnecting, retries cleanly, and saves the whole clip.
// 4. PM request_screen_recording shows one-click prompt without starting by itself; Start + PM stop_screen_recording saves clip.
// 5. Unsupported browser (phone / no getDisplayMedia) hides Record button and shows plain unsupported message on PM request.
// 6. Desktop Electron capture path uses window.anvil.screenSourceId() + chromeMediaSource: 'desktop'.
//
// Run under virtual display + resource limits:
//   systemd-run --scope -p MemoryMax=6G -p CPUQuota=200% -- nice -n 15 \
//     xvfb-run -a -s '-screen 0 1280x900x24' node --test test/e2e/recorder.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./studio-harness');

const VIEW = { width: 1280, height: 820 };
const SHOTS_DIR = process.env.RECORDER_SHOTS_DIR || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) { last = e; }
    await sleep(80);
  }
  assert.fail('timed out waiting for: ' + what + (last instanceof Error ? ' (' + last.message + ')' : ''));
}

// Init script injected before page scripts: provides a deterministic animated fake screen stream
// (CPU-only <canvas>.captureStream) for getDisplayMedia and tracks constraints & mic calls.
const FAKE_SCREEN_INIT = `
(() => {
  const state = (window.__recTest = {
    displayCalls: [],
    userMediaCalls: [],
    activeStream: null,
    activeTrack: null,
    stopFromBrowserBar() {
      if (!state.activeTrack) return false;
      state.activeTrack.stop();
      state.activeTrack.dispatchEvent(new Event('ended'));
      return true;
    },
  });

  function makeFakeVideoStream() {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 180;
    c.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:320px;height:180px;pointer-events:none;';
    (document.body || document.documentElement).appendChild(c);
    const g = c.getContext('2d');
    let frame = 0;
    const draw = () => {
      g.fillStyle = '#141923';
      g.fillRect(0, 0, c.width, c.height);
      g.strokeStyle = '#334155';
      for (let x = 0; x < c.width; x += 32) {
        g.beginPath(); g.moveTo(x, 0); g.lineTo(x, c.height); g.stroke();
      }
      g.fillStyle = '#f59e0b';
      g.fillRect((frame * 9) % (c.width - 48), 64, 48, 48);
      g.fillStyle = '#f8fafc';
      g.font = '14px sans-serif';
      g.fillText('Frame ' + frame, 12, 24);
      frame += 1;
    };
    draw();
    const timer = setInterval(draw, 50);
    const stream = c.captureStream(15);
    const vt = stream.getVideoTracks()[0];
    const cleanup = () => { clearInterval(timer); c.remove(); };
    vt.addEventListener('ended', cleanup);
    const origStop = vt.stop.bind(vt);
    vt.stop = () => { cleanup(); origStop(); };
    state.activeStream = stream;
    state.activeTrack = vt;
    return stream;
  }

  const md = navigator.mediaDevices || {};
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getDisplayMedia: async (constraints) => {
        state.displayCalls.push(constraints || {});
        return makeFakeVideoStream();
      },
      getUserMedia: async (constraints) => {
        state.userMediaCalls.push(constraints || {});
        if (constraints && constraints.video && constraints.video.mandatory && constraints.video.mandatory.chromeMediaSource === 'desktop') {
          return makeFakeVideoStream();
        }
        // Fake silent audio track when mic is requested.
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const dest = ctx.createMediaStreamDestination();
        return dest.stream;
      },
    },
  });
})();
`;

const UNSUPPORTED_INIT = `
(() => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {},
  });
})();
`;

let h;

before(async () => {
  h = await harness.start();
  if (SHOTS_DIR) fs.mkdirSync(SHOTS_DIR, { recursive: true });
});

after(async () => {
  if (h) await h.close();
  assert.deepEqual(h.errors, [], 'no page errors');
});

test('Record button works from Image mode & Home, defaults to picture-only, records & saves MP4 to chat and Recent media', async () => {
  const { ctx, page } = await h.open('rec-main', VIEW, { init: FAKE_SCREEN_INIT });
  try {
    // Speed up timeslice slightly so a ~1.5 s recording produces multiple real chunks.
    await page.evaluate(() => { window.A.recorder._timesliceMs = 450; });

    // 1. Visible on Home mode
    await until(() => page.locator('#rec-btn').isVisible(), 'Record button visible on Home');

    // 2. Switch to Image mode (Robin's exact context!) and confirm still reachable
    await page.locator('#studios-btn').click();
    await page.locator('#studios-menu .studios-item[data-mode="image"]').click();
    await until(() => page.locator('#rec-btn').isVisible(), 'Record button visible in Image mode');

    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, 'recorder-button.png') });
    }

    // 3. Open popover: verify mic switch is OFF by default and limits are shown
    await page.locator('#rec-btn').click();
    await until(() => page.locator('#rec-pop').isVisible(), 'Record popover opens');
    const popInfo = await page.evaluate(() => ({
      micChecked: document.getElementById('rec-mic').checked,
      limits: document.getElementById('rec-limits').textContent,
      note: document.getElementById('rec-pop-note').textContent,
    }));
    assert.equal(popInfo.micChecked, false, 'microphone defaults to OFF');
    assert.match(popInfo.limits, /10 min.*100 MB/i);
    assert.match(popInfo.note, /this tab is offered first/i);

    // 4. Click Start recording
    await page.locator('#rec-go').click();
    await until(() => page.locator('#rec-active').isVisible(), 'red recording sign appears');
    assert.equal(await page.locator('#rec-btn').isVisible(), false, 'idle button hides while recording');

    // Verify browser getDisplayMedia was called with preferCurrentTab: true and picture-only (no mic call).
    const calls = await page.evaluate(() => ({
      display: window.__recTest.displayCalls,
      userMedia: window.__recTest.userMediaCalls,
    }));
    assert.equal(calls.display.length, 1);
    assert.equal(calls.display[0].preferCurrentTab, true);
    assert.equal(calls.display[0].audio, false);
    assert.equal(calls.userMedia.length, 0, 'microphone was not requested');

    // Wait > 1.1 s so live timer advances and multiple chunks upload.
    await sleep(1250);
    const activeText = await page.locator('#rec-active').innerText();
    assert.match(activeText, /REC/i);
    assert.match(activeText, /00:0[1-9]\s*\/\s*10:00/);
    assert.match(activeText, /Stop/i);

    if (SHOTS_DIR) {
      await page.screenshot({ path: path.join(SHOTS_DIR, 'recorder-active.png') });
    }

    // 5. Click Stop -> saves MP4 and appears in BOTH PM chat and Recent media pane.
    const recId = await page.evaluate(() => window.A.recorder.state() && window.A.recorder.state().id);
    assert.ok(recId, 'active recording id exists');
    await page.locator('#rec-stop').click();
    await until(() => page.locator('#rec-btn').isVisible(), 'returns to idle Record button after Stop');

    const rec = await until(() => {
      return h.mock.recordingsList().items.find((x) => x.id === recId && x.status === 'done') || null;
    }, 'recording finished on server');
    assert.equal(rec.file.type, 'video/mp4', 'converted to mp4 via ffmpeg');
    assert.match(rec.file.name, /\.mp4$/);
    assert.ok(rec.chunks >= 1, 'uploaded in chunks');

    // Switch back to Home mode and verify the clip is in BOTH the PM chat AND the Recent media pane.
    await page.locator('#mode-tabs .mode-tab[data-mode="home"]').click();
    await until(() => page.locator(`.pm-media-card[data-kind="video"]`).count().then((n) => n >= 1), 'video card appears in Recent media pane');
    const chatHasClip = await page.evaluate((fileName) => {
      const views = document.getElementById('views');
      const txt = views ? views.textContent : '';
      return txt.includes(fileName) || txt.includes('Screen recording');
    }, rec.file.name);
    assert.equal(chatHasClip, true, 'saved recording appears in PM chat');
  } finally {
    await ctx.close();
  }
});

test('stopping from the browser sharing bar (track ended) cleanly saves the clip', async () => {
  const { ctx, page } = await h.open('rec-browser-bar', VIEW, { init: FAKE_SCREEN_INIT });
  try {
    await page.evaluate(() => { window.A.recorder._timesliceMs = 400; });
    await page.locator('#rec-btn').click();
    await page.locator('#rec-go').click();
    await until(() => page.locator('#rec-active').isVisible(), 'recording started');
    await sleep(950);

    const recId = await page.evaluate(() => window.A.recorder.state() && window.A.recorder.state().id);
    assert.ok(recId, 'active recording id exists');
    // Simulate clicking the browser's native "Stop sharing" bar.
    const triggered = await page.evaluate(() => window.__recTest.stopFromBrowserBar());
    assert.equal(triggered, true);

    await until(() => page.locator('#rec-btn').isVisible(), 'UI returns to idle after browser bar stop');
    const rec = await until(() => {
      return h.mock.recordingsList().items.find((x) => x.id === recId && x.status === 'done') || null;
    }, 'clip saved after browser bar stop');
    assert.equal(rec.reason, 'browser-bar');
    assert.equal(rec.file.type, 'video/mp4');
  } finally {
    await ctx.close();
  }
});

test('dropped connection mid-recording retries chunk upload and still saves the full clip', async () => {
  const { ctx, page } = await h.open('rec-drop', VIEW, { init: FAKE_SCREEN_INIT });
  try {
    await page.evaluate(() => { window.A.recorder._timesliceMs = 400; });
    // Fail the first chunk upload with 503 (simulated proxy/network drop).
    h.mock.failNextRecordingChunk(503, 'temporary gateway drop');

    await page.locator('#rec-btn').click();
    await page.locator('#rec-go').click();
    await until(() => page.locator('#rec-active').isVisible(), 'recording started');

    // Wait long enough for chunk 0 to fail (503), show Reconnecting, retry after 400 ms, and succeed.
    await until(
      () => page.evaluate(() => {
        const s = window.A.recorder.state();
        return s && s.uploadedChunks >= 2;
      }),
      'chunks recovered and uploaded after 503 drop',
      10000,
    );

    const recId = await page.evaluate(() => window.A.recorder.state() && window.A.recorder.state().id);
    await page.locator('#rec-stop').click();
    await until(() => page.locator('#rec-btn').isVisible(), 'returned to idle');

    const rec = await until(() => {
      return h.mock.recordingsList().items.find((x) => x.id === recId && x.status === 'done') || null;
    }, 'clip saved whole after dropped chunk');
    assert.equal(rec.file.type, 'video/mp4');
    assert.ok(rec.bytes > 0);
  } finally {
    await ctx.close();
  }
});

test('PM request_screen_recording shows one-click prompt without auto-starting; PM stop_screen_recording stops it', async () => {
  const { ctx, page } = await h.open('rec-pm-tools', VIEW, { init: FAKE_SCREEN_INIT });
  try {
    await page.evaluate(() => { window.A.recorder._timesliceMs = 400; });

    h.mock.triggerRecordingRequest({ reason: 'Record the grid drawing in Image mode', caption: 'Grid clip' });
    await until(() => page.locator('#rec-prompt').isVisible(), 'PM recording prompt banner appears');
    const text = await page.locator('#rec-prompt').innerText();
    assert.match(text, /Record the grid drawing in Image mode/);
    assert.equal(await page.evaluate(() => window.A.recorder.isRecording()), false, 'PM request must NEVER start recording by itself');
    assert.equal(await page.locator('#rec-prompt-mic').isChecked(), false, 'prompt mic switch defaults to OFF');

    // Person clicks Start recording in the one-click prompt.
    await page.locator('#rec-prompt-start').click();
    await until(() => page.locator('#rec-active').isVisible(), 'recording starts only after person clicks');
    assert.equal(await page.locator('#rec-prompt').isVisible(), false, 'prompt closes once started');
    await sleep(950);

    // PM calls stop_screen_recording.
    const recId = await page.evaluate(() => window.A.recorder.state() && window.A.recorder.state().id);
    h.mock.triggerRecordingStop({ reason: 'pm-stop' });
    await until(() => page.locator('#rec-btn').isVisible(), 'recording stops on PM stop signal');

    const rec = await until(() => {
      return h.mock.recordingsList().items.find((x) => x.id === recId && x.status === 'done') || null;
    }, 'clip saved on PM stop');
    assert.equal(rec.reason, 'pm-stop');
    assert.equal(rec.caption, 'Grid clip');
  } finally {
    await ctx.close();
  }
});

test('unsupported browser (phone / no getDisplayMedia) hides Record button and says so plainly on PM request', async () => {
  const { ctx, page } = await h.open('rec-unsupported', { width: 390, height: 844 }, { init: UNSUPPORTED_INIT });
  try {
    assert.equal(await page.evaluate(() => window.A.recorder.isSupported()), false);
    assert.equal(await page.locator('#rec-btn').isVisible(), false, 'Record button hidden on unsupported browser');

    h.mock.triggerRecordingRequest({ reason: 'Try recording' });
    await until(() => page.locator('#rec-prompt').isVisible(), 'unsupported notice shown for PM request');
    const txt = await page.locator('#rec-prompt').innerText();
    assert.match(txt, /isn't supported in this browser/i);
    assert.equal(await page.locator('#rec-prompt-start').count(), 0, 'no Start button when unsupported');
  } finally {
    await ctx.close();
  }
});

test('desktop Electron path uses window.anvil.screenSourceId() to capture the Anvil window itself', async () => {
  const { ctx, page } = await h.open('rec-desktop', VIEW, { init: FAKE_SCREEN_INIT });
  try {
    await page.evaluate(() => {
      window.anvil.screenSourceId = async () => 'window:42:0';
      window.A.recorder._timesliceMs = 400;
    });
    await page.locator('#rec-btn').click();
    await page.locator('#rec-go').click();
    await until(() => page.locator('#rec-active').isVisible(), 'desktop recording started');
    const calls = await page.evaluate(() => ({
      display: window.__recTest.displayCalls,
      userMedia: window.__recTest.userMediaCalls,
    }));
    assert.equal(calls.display.length, 0, 'desktop app does not call browser getDisplayMedia');
    assert.equal(calls.userMedia.length, 1);
    assert.equal(calls.userMedia[0].video.mandatory.chromeMediaSource, 'desktop');
    assert.equal(calls.userMedia[0].video.mandatory.chromeMediaSourceId, 'window:42:0');
    await sleep(600);
    await page.locator('#rec-stop').click();
    await until(() => page.locator('#rec-btn').isVisible(), 'desktop recording stopped cleanly');
  } finally {
    await ctx.close();
  }
});
