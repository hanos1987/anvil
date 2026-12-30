'use strict';
// scripts/install.sh: which user the service runs as, which user's group gets to read the client token, and what the service unit is
// filled with. Only those lines
// of the script run here, in a shell with stand-ins for getent and id. The script itself is never run, and nothing on the machine is read.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { tempDir } = require('./fake/temp-dir');

const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'install.sh'), 'utf8');
const picks = script.slice(script.indexOf('# The user the backend runs as:'), script.indexOf('# The Node that runs the backend'));

/**
 * What the script picks with these settings: { user, home, desktop, group, warning }. uid 1000 is "first" ('' = no such user), a user's
 * group is "<name>-group" and its home /home/<name>. unit is the text of the installed service file, or null when there is none.
 */
function pick(env, { first = 'first', unit = null } = {}) {
  const dir = tempDir('anvil-install-');
  const file = path.join(dir, 'anvil.service');
  if (unit !== null) fs.writeFileSync(file, unit);
  const stubs = `set -euo pipefail
UNIT='${file}'
getent() {
  if [ "$2" = 1000 ]; then [ -n '${first}' ] || return 2; echo '${first}:x:1000:1000::/home/${first}:/bin/bash'; return; fi
  if [ "$2" = root ]; then echo 'root:x:0:0::/root:/bin/bash'; return; fi
  [ "$2" != nobody-here ] || return 2
  echo "$2:x:1001:1001::/home/$2:/bin/bash"
}
id() { echo "$2-group"; }
`;
  const r = spawnSync('/bin/bash', ['-c', `${stubs}${picks}printf '%s\\n' "$SVC_USER" "$SVC_HOME" "$DESKTOP_USER" "$GROUP"`], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [user, home, desktop, group] = r.stdout.split('\n');
  return { user, home, desktop, group, warning: r.stderr };
}
/** The desktop user and the group, as "user group". */
const token = (env, opts) => { const p = pick(env, opts); return `${p.desktop} ${p.group}`.trim(); };

test('install.sh: the service runs as the user who ran sudo, with their home', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.ok(picks.includes('SVC_USER='), 'the lines are found in the script');
  assert.deepEqual(pick({ SUDO_USER: 'sam' }), { user: 'sam', home: '/home/sam', desktop: 'sam', group: 'sam-group', warning: '' });
});

test('install.sh: ANVIL_USER wins over the installed service and the sudo user, root included', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  const unit = '[Service]\nUser=kim\n';
  assert.equal(pick({ ANVIL_USER: 'svc', SUDO_USER: 'sam' }, { unit }).user, 'svc');
  assert.deepEqual(pick({ ANVIL_USER: 'root', SUDO_USER: 'sam' }, { unit }), { user: 'root', home: '/root', desktop: 'sam', group: 'sam-group', warning: '' });
});

test('install.sh: an update keeps the user of the installed service', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.deepEqual(pick({ SUDO_USER: 'sam' }, { unit: '[Unit]\n[Service]\nType=simple\nUser=kim\nWorkingDirectory=/x\n' }),
    { user: 'kim', home: '/home/kim', desktop: 'kim', group: 'kim-group', warning: '' });
  assert.deepEqual(pick({ SUDO_USER: 'sam' }, { unit: '[Service]\nUser=root\n' }), { user: 'root', home: '/root', desktop: 'sam', group: 'sam-group', warning: '' });
  assert.equal(pick({ SUDO_USER: 'sam' }, { unit: '[Service]\nType=simple\n' }).user, 'root', 'no User= line means root');
  assert.equal(pick({}, { unit: '[Service]\nUser=kim\n' }).user, 'kim', 'from a root shell too');
});

test('install.sh: with no sudo user the service runs as root, and one line says why', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  for (const env of [{}, { SUDO_USER: 'root' }, { SUDO_USER: '' }]) {
    const p = pick(env);
    assert.equal(p.user, 'root');
    assert.match(p.warning, /^warning: the service will run as root, because no other user ran sudo\. .*ANVIL_USER=<user>\n$/);
  }
});

test('install.sh: the client token goes to ANVIL_DESKTOP_USER, else the service user, else the sudo user, else uid 1000', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.equal(token({ ANVIL_DESKTOP_USER: 'desk', ANVIL_USER: 'svc', SUDO_USER: 'sam' }), 'desk desk-group');
  assert.equal(token({ ANVIL_USER: 'svc', SUDO_USER: 'sam' }), 'svc svc-group');
  assert.equal(token({ ANVIL_USER: 'root', SUDO_USER: 'sam' }), 'sam sam-group');
  assert.equal(token({ SUDO_USER: 'sam' }), 'sam sam-group');
  assert.equal(token({ SUDO_USER: 'root' }), 'first first-group');
  assert.equal(token({}), 'first first-group');
  assert.equal(token({}, { first: '' }), '', 'no such user: no group, and the script says so later');
});

test('install.sh: ANVIL_GROUP wins over every user', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.equal(token({ ANVIL_GROUP: 'team', ANVIL_USER: 'svc' }), 'svc team');
});

// The lines that fill the unit's placeholders, run on the real deploy/anvil.service. Gives the unit's text.
const fill = script.slice(script.indexOf('sed_escape() {'), script.indexOf('chmod 0755 "$REPO/bin/anvil-app"'));
function unit(desktopUser, svcUser = 'root') {
  const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), REPO: path.join(__dirname, '..'), SVC_USER: svcUser, SVC_HOME: '/home/svc', NODE_BIN: '/usr/bin/node', DESKTOP_USER: desktopUser };
  return execFileSync('/bin/bash', ['-c', `set -euo pipefail\n${fill}cat "$UNIT_TMP"\nrm -f "$UNIT_TMP"`], { env, encoding: 'utf8' });
}
const desktopLines = (text) => text.split('\n').filter((l) => l.includes('ANVIL_DESKTOP_USER'));

test('install.sh: the service gets the desktop user the script picked, and no line when there is none', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.deepEqual(desktopLines(unit('sam')), ['Environment=ANVIL_DESKTOP_USER=sam']);
  assert.deepEqual(desktopLines(unit('sam', 'svc')), ['Environment=ANVIL_DESKTOP_USER=sam']);
  assert.deepEqual(desktopLines(unit('a&b|c/d')), ['Environment=ANVIL_DESKTOP_USER=a&b|c/d'], 'escaped like the other values');
  assert.deepEqual(desktopLines(unit('')), []);
  for (const text of [unit('sam'), unit('sam', 'svc'), unit('')]) {
    assert.doesNotMatch(text, /@[A-Z_]+@/, 'no placeholder is left');
    assert.match(text, /^Environment=MUSE_CONTRIBUTOR_MODE=0$/m);
  }
});

// Since Electron 42 the program is downloaded by a script of its own, which the repo's postinstall runs. The launcher and
// install.sh run and check the file that script writes.
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const PROGRAM = 'node_modules/electron/dist/electron';
const fetchStep = script.slice(script.indexOf('if [ ! -f node_modules/electron/dist/electron ]'), script.indexOf("# 2. Electron's sandbox helper"));

test('package.json: npm ci fetches the Electron program that the launcher and install.sh use', () => {
  assert.equal(pkg.scripts.postinstall, 'node scripts/mac-pty.js && node node_modules/electron/install.js');
  assert.ok(fs.existsSync(path.join(root, 'node_modules/electron/install.js')), 'the installer is in the pinned Electron package');
  assert.ok(fs.readFileSync(path.join(root, 'bin', 'anvil-app'), 'utf8').includes(`exec "$REPO/${PROGRAM}"`));
  if (process.platform !== 'linux') return;
  assert.equal(fs.readFileSync(path.join(root, 'node_modules/electron/path.txt'), 'utf8'), path.basename(PROGRAM));
  assert.ok(fs.existsSync(path.join(root, PROGRAM)), 'the program the launcher runs is there after npm ci');
});

test('install.sh: the Electron program is fetched only when it is missing', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.ok(fetchStep.includes('install.js'), 'the lines are found in the script');
  const run = (dir) => execFileSync('/bin/bash', ['-c', `set -euo pipefail\nchown() { echo "chown $*"; }\nNODE_BIN=echo\n${fetchStep}`], { cwd: dir, encoding: 'utf8' });
  const dir = tempDir('anvil-electron-');
  assert.equal(run(dir), 'node_modules/electron/install.js\nchown -R --reference=node_modules/electron node_modules/electron/dist node_modules/electron/path.txt\n');
  fs.mkdirSync(path.join(dir, path.dirname(PROGRAM)), { recursive: true });
  fs.writeFileSync(path.join(dir, PROGRAM), '');
  assert.equal(run(dir), '');
});

const depsStep = script.slice(script.indexOf('# 1. Dependencies'), script.indexOf("# npm ci downloads Electron's program"));

test('install.sh: npm ci runs with no node_modules and after package-lock.json changed, not when up to date', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.ok(depsStep.includes('npm ci'), 'the lines are found in the script');
  const dir = tempDir('anvil-deps-');
  const run = () => execFileSync('/bin/bash', ['-c', `set -euo pipefail\nnpm() { echo "npm $*"; }\n${depsStep}`], { cwd: dir, encoding: 'utf8' });
  const at = (file, seconds) => fs.utimesSync(path.join(dir, file), seconds, seconds);
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
  assert.equal(run(), 'npm ci\n', 'no node_modules');
  for (const name of ['ws', 'electron']) fs.mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), '{}');
  at('package-lock.json', 1000);
  at('node_modules/.package-lock.json', 2000);
  assert.equal(run(), '', 'up to date');
  at('package-lock.json', 3000);
  assert.equal(run(), 'npm ci\n', 'the lockfile is newer');
  // An npm ci that could not finish (permission denied, say) can leave node_modules half removed.
  at('package-lock.json', 1000);
  fs.rmSync(path.join(dir, 'node_modules/.package-lock.json'));
  assert.equal(run(), 'npm ci\n', 'npm\'s own record of the install is gone');
  fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), '{}');
  fs.rmdirSync(path.join(dir, 'node_modules/ws'));
  assert.equal(run(), 'npm ci\n', 'a package is gone');
});

// scripts/install-web.sh: user lookup, Tailscale-only config (no TCP proxy), and ProtectHome handling for repos under /home.
const webScript = fs.readFileSync(path.join(root, 'scripts', 'install-web.sh'), 'utf8');
const webPicks = webScript.slice(webScript.indexOf("# The gateway's user and group:"), webScript.indexOf('# 1. The gateway runs'));
const webUnitFill = webScript.slice(webScript.indexOf('sed_escape() {'), webScript.indexOf('install -m 0644 "$UNIT_TMP"'));

function pickWeb(env, { first = 'first', backendUnit = null } = {}) {
  const dir = tempDir('anvil-web-install-');
  const file = path.join(dir, 'anvil.service');
  if (backendUnit !== null) fs.writeFileSync(file, backendUnit);
  const stubs = `set -euo pipefail
BACKEND_UNIT='${file}'
getent() {
  if [ "$2" = 1000 ]; then [ -n '${first}' ] || return 2; echo '${first}:x:1000:1000::/home/${first}:/bin/bash'; return; fi
  echo "$2:x:1001:1001::/home/$2:/bin/bash"
}
id() { echo "$2-group"; }
`;
  const r = spawnSync('/bin/bash', ['-c', `${stubs}${webPicks}printf '%s\\n' "$DESKTOP_USER" "$GROUP"`], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [desktop, group] = r.stdout.split('\n');
  return { desktop, group };
}

test('install-web.sh: picks ANVIL_DESKTOP_USER, else anvil.service user (not root), else SUDO_USER, else uid 1000', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  assert.deepEqual(pickWeb({ ANVIL_DESKTOP_USER: 'desk', SUDO_USER: 'sam' }, { backendUnit: '[Service]\nUser=kim\n' }), { desktop: 'desk', group: 'desk-group' });
  assert.deepEqual(pickWeb({ SUDO_USER: 'sam' }, { backendUnit: '[Service]\nUser=kim\n' }), { desktop: 'kim', group: 'kim-group' });
  assert.deepEqual(pickWeb({ SUDO_USER: 'sam' }, { backendUnit: '[Service]\nUser=root\n' }), { desktop: 'sam', group: 'sam-group' });
  assert.deepEqual(pickWeb({}), { desktop: 'first', group: 'first-group' });
});

test('install-web.sh: ProtectHome stays yes outside /home and /root, and uses tmpfs + BindReadOnlyPaths inside /home', { skip: process.platform === 'win32' && 'Requires Bash and the Linux service installer' }, () => {
  const render = (repoPath) => {
    const env = { PATH: process.env.PATH, TMPDIR: os.tmpdir(), REPO: root, ROOT_HOME: '/root', DESKTOP_USER: 'sam', GROUP: 'sam-group', NODE_BIN: '/usr/bin/node' };
    const stub = `realpath() { printf '%s\\n' '${repoPath}'; }\n`;
    return execFileSync('/bin/bash', ['-c', `set -euo pipefail\n${stub}${webUnitFill}cat "$UNIT_TMP"\nrm -f "$UNIT_TMP"`], { env, encoding: 'utf8' });
  };
  const optUnit = render('/opt/anvil');
  assert.match(optUnit, /^ProtectHome=yes$/m);
  assert.doesNotMatch(optUnit, /BindReadOnlyPaths=/);
  assert.doesNotMatch(optUnit, /@[A-Z_]+@/);

  const homeUnit = render('/home/sam/anvil');
  assert.match(homeUnit, /^ProtectHome=tmpfs$/m);
  assert.match(homeUnit, /^BindReadOnlyPaths=\/home\/sam\/anvil$/m);
  assert.match(homeUnit, /^WorkingDirectory=\/home\/sam\/anvil$/m);
  assert.doesNotMatch(homeUnit, /@[A-Z_]+@/);
});

test('install-web.sh: never uses tailscale funnel and supports Tailscale-only setup without a TCP proxy', () => {
  assert.doesNotMatch(webScript, /tailscale\s+funnel\s+--bg/i);
  assert.ok(webScript.includes('tailscale serve --bg --https=11460 unix:/run/anvil-web/ts.sock'));
  assert.ok(webScript.includes('ANVIL_WEB_TAILSCALE_ORIGIN is not set'));
});
