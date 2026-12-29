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
