'use strict';
// Tests for the Headroom proxy setting: server/pm-proxy.js (the URL check, the health probe, the env) and how server/pm.js uses it
// for the PM's claude process. The fake claude (test/fake/pm-only-claude.js) runs behind a wrapper that records the env it got.
// Real loopback servers run in child processes, because the health probe is a blocking spawnSync. Never touches the real claude.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const proxy = require('../server/pm-proxy.js');
const pmModule = require('../server/pm.js');
const { load: loadConfig } = require('../server/config.js');

const REPO = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fake', 'pm-only-claude.js');

/** A child node process serving GET /health with the given status. Resolves with its base url and a close(). */
function healthServer(status) {
  const script = `
    const http = require('http');
    const status = Number(process.argv[1]);
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === '/health' ? status : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, String(status)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl >= 0) {
        const port = Number(out.slice(0, nl));
        resolve({ url: `http://127.0.0.1:${port}`, close: () => child.kill('SIGTERM') });
      }
    });
    child.on('error', reject);
  });
}

/** A port with nothing listening on it (it was free a moment ago). */
function closedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * A stand-in binary that records the ANTHROPIC_BASE_URL it got (one JSON line in recFile) and then runs `target` (the fake
 * claude or codex). With no target it exits 1 at once.
 */
function recordingBin(home, name, recFile, target) {
  const file = path.join(home, name + '.js');
  const run = target ? `require(${JSON.stringify(target)});` : 'process.exit(1);';
  fs.writeFileSync(file, `#!${process.execPath}
'use strict';
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(recFile)}, JSON.stringify({ base: process.env.ANTHROPIC_BASE_URL ?? null }) + '\\n');
${run}
`, { mode: 0o755 });
  return file;
}

/**
 * A claude stand-in for the mid-session test: the first run answers every message with an error result about a refused connection,
 * later runs (the flag file exists) are the fake claude.
 */
function refusingClaude(home, recFile, flagFile) {
  const file = path.join(home, 'refusing-claude.js');
  fs.writeFileSync(file, `#!${process.execPath}
'use strict';
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(recFile)}, JSON.stringify({ base: process.env.ANTHROPIC_BASE_URL ?? null }) + '\\n');
if (fs.existsSync(${JSON.stringify(flagFile)})) {
  require(${JSON.stringify(FAKE)});
} else {
  fs.writeFileSync(${JSON.stringify(flagFile)}, '1');
  const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: 'refused-1', model: 'x' });
  require('readline').createInterface({ input: process.stdin }).on('line', () => {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API Error: Unable to connect to API (ECONNREFUSED)', session_id: 'refused-1' });
  });
}
`, { mode: 0o755 });
  return file;
}

/**
 * A PM on a temp home, with the stub settings and a recording claude (and codex or opencode) binary. pm: the PM's settings,
 * config: extra config fields (the proxy URL, for one).
 */
function setup({ pm = {}, config = {}, claudeFor } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-pmproxy-test-'));
  const bus = new EventEmitter();
  let settings = { pm: { model: 'claude-sonnet-5-5', autoEvents: true, driving: false, digestMinutes: 0, ...pm } };
  const logLines = [];
  const rec = path.join(home, 'bin-env.jsonl');
  const claudeBin = claudeFor ? claudeFor(home, rec) : recordingBin(home, 'claude', rec, FAKE);
  const ctx = {
    config: {
      home, port: 11999, token: 'testtoken', claudeBin, repoDir: REPO, imagesMaxBytes: 50 * 1024 * 1024, filesMaxBytes: 50 * 1024 * 1024,
      ...config,
    },
    bus,
    store: require('../server/store.js'),
    settings: {
      get: () => settings,
      update(patch) {
        settings = { ...settings, pm: { ...settings.pm, ...(patch.pm || {}) } };
        bus.emit('settings', settings);
        return settings;
      },
    },
    log: (msg) => logLines.push(msg),
  };
  const entries = [];
  bus.on('pm.entry', (e) => entries.push(e));
  const pm2 = pmModule.create(ctx);
  return {
    ctx, home, pm: pm2, entries, logLines, rec,
    /** The ANTHROPIC_BASE_URL of each launch, in order (null: not set). */
    launches: () => (fs.existsSync(rec) ? fs.readFileSync(rec, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).base) : []),
    cleanup() {
      pm2.shutdown();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Poll until check() returns a truthy value, or fail after ms. */
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const idle = (s) => () => s.pm.status().status === 'idle' && typeof s.pm.status().sessionId === 'string';
const replies = (s) => s.entries.filter((e) => e.role === 'pm').map((e) => e.text);
const systemTexts = (s) => s.entries.filter((e) => e.role === 'system').map((e) => e.text);

/** Keeps ANTHROPIC_BASE_URL unset in this process for the test, and puts it back after. */
function withoutAnthropicEnv(t) {
  const before = process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_BASE_URL;
  t.after(() => {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = before;
  });
}

test('validProxyUrl: loopback http addresses only, normalised without a trailing slash', () => {
  assert.equal(proxy.validProxyUrl('http://127.0.0.1:8793'), 'http://127.0.0.1:8793');
  assert.equal(proxy.validProxyUrl('http://localhost:8793/'), 'http://localhost:8793');
  assert.equal(proxy.validProxyUrl('  http://[::1]:8793/  '), 'http://[::1]:8793');
  assert.equal(proxy.validProxyUrl('https://evil.example'), '');
  assert.equal(proxy.validProxyUrl('http://10.0.0.5:8793'), '');
  assert.equal(proxy.validProxyUrl('http://evil.example:8793'), '');
  assert.equal(proxy.validProxyUrl('junk'), '');
  assert.equal(proxy.validProxyUrl(''), '');
  assert.equal(proxy.validProxyUrl(undefined), '');
});

test('config: the proxy URL is taken only when it is loopback; a remote one is ignored and flagged', () => {
  const token = 'testtoken';
  const ok = loadConfig({ ANVIL_TOKEN: token, ANVIL_PM_ANTHROPIC_BASE_URL: 'http://127.0.0.1:8793' });
  assert.equal(ok.pmAnthropicBaseUrl, 'http://127.0.0.1:8793');
  assert.equal(ok.pmAnthropicBaseUrlIgnored, false);
  const bad = loadConfig({ ANVIL_TOKEN: token, ANVIL_PM_ANTHROPIC_BASE_URL: 'https://evil.example' });
  assert.equal(bad.pmAnthropicBaseUrl, '');
  assert.equal(bad.pmAnthropicBaseUrlIgnored, true);
  const unset = loadConfig({ ANVIL_TOKEN: token });
  assert.equal(unset.pmAnthropicBaseUrl, '');
  assert.equal(unset.pmAnthropicBaseUrlIgnored, false);
});

test('pmProxyEnv: unset means no ANTHROPIC_BASE_URL and no probe', () => {
  let probed = false;
  const env = { PATH: '/bin' };
  const out = proxy.pmProxyEnv(env, '', () => { probed = true; return true; });
  assert.equal(probed, false);
  assert.equal(out.active, false);
  assert.equal(out.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(out.env, env);
});

test('pmProxyEnv: a healthy proxy sets ANTHROPIC_BASE_URL on a copy; a down one leaves the env alone (direct API)', () => {
  const env = { PATH: '/bin' };
  const up = proxy.pmProxyEnv(env, 'http://127.0.0.1:8793', () => true);
  assert.equal(up.active, true);
  assert.equal(up.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8793');
  assert.equal(env.ANTHROPIC_BASE_URL, undefined, 'the caller env is not changed');

  const down = proxy.pmProxyEnv(env, 'http://127.0.0.1:8793', () => false);
  assert.equal(down.active, false);
  assert.equal(down.reason, 'proxy down');
  assert.equal(down.env.ANTHROPIC_BASE_URL, undefined);
});

test('probeProxySync: 200 is up; 500 and a closed port are down', async () => {
  const good = await healthServer(200);
  const bad = await healthServer(500);
  const port = await closedPort();
  try {
    assert.equal(proxy.probeProxySync(good.url), true);
    assert.equal(proxy.probeProxySync(bad.url), false);
    assert.equal(proxy.probeProxySync(`http://127.0.0.1:${port}`), false);
    assert.equal(proxy.probeProxySync('not a url'), false, 'a bad address is false, never a throw');
  } finally {
    good.close();
    bad.close();
  }
});

test('the PM claude gets ANTHROPIC_BASE_URL when the setting is on and the proxy answers', async (t) => {
  withoutAnthropicEnv(t);
  const proxyServer = await healthServer(200);
  t.after(() => proxyServer.close());
  const s = setup({ config: { pmAnthropicBaseUrl: proxyServer.url } });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(s.launches(), [proxyServer.url]);
  assert.ok(s.logLines.includes(`pm: claude via headroom proxy ${proxyServer.url}`));
});

test('the PM claude goes direct when the proxy is down, with a log line saying so', async (t) => {
  withoutAnthropicEnv(t);
  const port = await closedPort();
  const url = `http://127.0.0.1:${port}`;
  const s = setup({ config: { pmAnthropicBaseUrl: url } });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(s.launches(), [null]);
  assert.ok(s.logLines.includes(`pm: headroom proxy ${url} is down, using the direct API`));
});

test('the setting unset: no ANTHROPIC_BASE_URL and no proxy line', async (t) => {
  withoutAnthropicEnv(t);
  const s = setup();
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(s.launches(), [null]);
  assert.equal(s.logLines.some((l) => l.includes('headroom')), false);
});

test('a non-loopback URL in the config is never used, and the PM logs only that it was ignored', async (t) => {
  withoutAnthropicEnv(t);
  // What config.load hands pm.js for a remote URL: an empty URL with the ignored flag set.
  const s = setup({ config: { pmAnthropicBaseUrl: '', pmAnthropicBaseUrlIgnored: true } });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(s.launches(), [null]);
  assert.ok(s.logLines.some((l) => l.includes('ANVIL_PM_ANTHROPIC_BASE_URL is not a loopback http address')));
  assert.equal(s.logLines.some((l) => l.includes('evil.example')), false);
});

test('codex and opencode runs never get ANTHROPIC_BASE_URL, even with the setting on', async (t) => {
  withoutAnthropicEnv(t);
  const proxyServer = await healthServer(200);
  t.after(() => proxyServer.close());
  for (const model of ['codex/gpt-6.2-astra', 'opencode/glm-5.3-flash-free']) {
    const isCodex = model.startsWith('codex/');
    const s = setup({ pm: { model }, config: { pmAnthropicBaseUrl: proxyServer.url } });
    // The runner is a recording stand-in: it writes its env, then exits 1 (the turn fails; only the env is checked).
    const runner = path.join(s.home, isCodex ? 'codex-env.jsonl' : 'opencode-env.jsonl');
    const bin = recordingBin(s.home, isCodex ? 'codex' : 'opencode', runner, null);
    s.ctx.config[isCodex ? 'codexBin' : 'opencodeBin'] = bin;
    s.ctx.config.codexHome = path.join(s.home, 'codex-home');
    s.pm.start();
    s.pm.send('hello');
    try {
      await until(() => fs.existsSync(runner), `a ${model} run`);
      const seen = fs.readFileSync(runner, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).base);
      assert.ok(seen.length >= 1, `${model} ran`);
      assert.ok(seen.every((base) => base === null), `${model} never gets ANTHROPIC_BASE_URL`);
    } finally {
      s.cleanup();
    }
  }
});

test('mid-session: a refused connection on a turn restarts claude, which then goes direct when the proxy is gone', async (t) => {
  withoutAnthropicEnv(t);
  const proxyServer = await healthServer(200);
  let proxyStopped = false;
  t.after(() => { if (!proxyStopped) proxyServer.close(); });
  const s = setup({
    config: { pmAnthropicBaseUrl: proxyServer.url },
    claudeFor: (home, rec) => refusingClaude(home, rec, path.join(home, 'refused-once')),
  });
  t.after(() => s.cleanup());
  s.pm.start();
  await until(idle(s), 'idle');
  assert.deepEqual(s.launches(), [proxyServer.url]);

  // The proxy goes away; the next turn fails with a refused connection, and the PM restarts claude.
  proxyServer.close();
  proxyStopped = true;
  s.pm.send('hello');
  await until(() => s.launches().length === 2, 'the restarted claude');
  assert.deepEqual(s.launches(), [proxyServer.url, null], 'the restart re-checked the proxy and went direct');
  assert.ok(systemTexts(s).some((text) => text.includes('compression proxy failed')));
  assert.ok(s.logLines.some((l) => l.includes('is down, using the direct API')));
  // The message that failed is sent again on the new process, and it gets its reply.
  await until(() => replies(s).length >= 1, 'the reply after the restart');
});
