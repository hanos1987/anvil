'use strict';
// The optional Headroom proxy for the PM's claude process (docs/headroom-proxy.md). When ANVIL_PM_ANTHROPIC_BASE_URL is set to
// a loopback http address, the PM's claude runs send their API calls to that proxy by way of ANTHROPIC_BASE_URL. Before each
// spawn the proxy is checked (GET /health must answer 200); if it does not answer, the PM goes to the direct API. The subscription
// login travels with those calls, so the address is never allowed to be a remote host.

const { spawnSync } = require('child_process');

// Hosts that count as this machine. Anything else is refused, so the login is never sent off the box.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const PROBE_TIMEOUT_MS = 1500;

// The check run in a child process: the URL and the timeout come in as argv, never as part of the script text.
// Exit 0 only when /health answers 200.
const PROBE_SCRIPT = `
const http = require('http');
const url = process.argv[1];
const ms = Number(process.argv[2]) || 1500;
const finish = (ok) => process.exit(ok ? 0 : 1);
const req = http.get(url + '/health', (res) => {
  res.resume();
  finish(res.statusCode === 200);
});
req.setTimeout(ms, () => req.destroy());
req.on('error', () => finish(false));
`;

/**
 * The proxy's base address as a normalised string (no trailing slash), or '' when raw is empty, not a valid URL, not http,
 * or not a loopback host. Credentials, query and fragment are dropped.
 */
function validProxyUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  let u;
  try {
    u = new URL(text);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname)) return '';
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * True when the proxy at baseUrl answers GET /health with 200. Runs a child node process (spawnSync blocks this one while it
 * waits, so the check is short). Never throws: any error is false.
 */
function probeProxySync(baseUrl, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const result = spawnSync(process.execPath, ['-e', PROBE_SCRIPT, String(baseUrl), String(timeoutMs)], {
      timeout: timeoutMs + 500,
      stdio: 'ignore',
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/**
 * The env for the PM's claude process. baseUrl '' means the feature is off: env as it is, inactive. With a proxy that
 * probe() says is up, a copy of env with ANTHROPIC_BASE_URL set and active true. Otherwise env as it is, inactive, with
 * reason 'proxy down' (the direct API).
 */
function pmProxyEnv(env, baseUrl, probe = probeProxySync) {
  if (!baseUrl) return { env, active: false, reason: '' };
  if (probe(baseUrl)) return { env: { ...env, ANTHROPIC_BASE_URL: baseUrl }, active: true, reason: '' };
  return { env, active: false, reason: 'proxy down' };
}

module.exports = { validProxyUrl, probeProxySync, pmProxyEnv };
