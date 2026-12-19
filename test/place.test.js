'use strict';
// Tests for server/place.js and the places part of server/settings.js: the client kind, the place of an address,
// named places, IPv4-mapped addresses, and that the tag never carries an IP.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const place = require('../server/place.js');
const settings = require('../server/settings.js');

const NAMED = [
  { name: 'mobile data', range: '100.100.0.0/16' },
  { name: 'office', range: '100.64.5.0/24' },
  { name: 'cafe', range: '203.0.113.0/24' },
];

test('client from headers: no header is the desktop app, the four kinds are kept', () => {
  assert.equal(place.clientFromHeaders({}).client, 'desktop');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': 'pm-app' }).client, 'pm-app');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': 'phone' }).client, 'phone');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': 'browser' }).client, 'browser');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': 'desktop' }).client, 'desktop');
});

test('client from headers: an unknown or spoofed client value falls back to browser', () => {
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': 'root' }).client, 'browser');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': '' }).client, 'browser');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client': ['pm-app', 'phone'] }).client, 'browser');
});

test('client from headers: the ip is kept only when it is a valid IP address', () => {
  assert.equal(place.clientFromHeaders({ 'x-anvil-client-ip': '100.64.1.2' }).ip, '100.64.1.2');
  assert.equal(place.clientFromHeaders({ 'x-anvil-client-ip': '2001:db8::1' }).ip, '2001:db8::1');
  assert.equal(place.clientFromHeaders({}).ip, null);
  assert.equal(place.clientFromHeaders({ 'x-anvil-client-ip': 'not an ip' }).ip, null);
  assert.equal(place.clientFromHeaders({ 'x-anvil-client-ip': ['100.64.1.2'] }).ip, null);
});

test('no ip is unknown; loopback is home; public addresses are unknown', () => {
  assert.equal(place.placeOf(null), 'unknown');
  assert.equal(place.placeOf(null, NAMED), 'unknown');
  assert.equal(place.placeOf('127.0.0.1'), 'home');
  assert.equal(place.placeOf('127.255.0.1'), 'home');
  assert.equal(place.placeOf('::1'), 'home');
  assert.equal(place.placeOf('::ffff:127.0.0.1'), 'home');
  assert.equal(place.placeOf('8.8.8.8'), 'unknown');
  assert.equal(place.placeOf('2001:4860:4860::8888'), 'unknown');
  assert.equal(place.placeOf('not an ip'), 'unknown');
});

test('Tailscale: 100.64.0.0/10 and fd7a:115c:a1e0::/48', () => {
  assert.equal(place.placeOf('100.64.0.1'), 'Tailscale');
  assert.equal(place.placeOf('100.127.255.254'), 'Tailscale');
  assert.equal(place.placeOf('100.128.0.1'), 'unknown');
  assert.equal(place.placeOf('fd7a:115c:a1e0::53'), 'Tailscale');
  // The rest of fc00::/7 is home LAN, not Tailscale.
  assert.equal(place.placeOf('fd00::1'), 'home LAN');
});

test('home LAN: 10/8, 172.16/12, 192.168/16 and fc00::/7', () => {
  assert.equal(place.placeOf('10.0.0.5'), 'home LAN');
  assert.equal(place.placeOf('10.255.255.255'), 'home LAN');
  assert.equal(place.placeOf('172.16.0.1'), 'home LAN');
  assert.equal(place.placeOf('172.31.255.255'), 'home LAN');
  assert.equal(place.placeOf('172.32.0.1'), 'unknown');
  assert.equal(place.placeOf('192.168.1.20'), 'home LAN');
  assert.equal(place.placeOf('192.169.0.1'), 'unknown');
  assert.equal(place.placeOf('fc00::1'), 'home LAN');
});

test('named places win over the built-in ranges, and cover addresses the built-ins do not', () => {
  // 100.100.x is not Tailscale, so the name is the only answer; 100.64.5.x is in both, and the name is more specific.
  assert.equal(place.placeOf('100.100.3.4', NAMED), 'mobile data');
  assert.equal(place.placeOf('100.64.5.9', NAMED), 'office');
  assert.equal(place.placeOf('100.64.6.9', NAMED), 'Tailscale');
  assert.equal(place.placeOf('203.0.113.7', NAMED), 'cafe');
  assert.equal(place.placeOf('203.0.113.7'), 'unknown');
});

test('a named place wins over home for a loopback address given explicitly', () => {
  const laptop = [{ name: 'laptop', range: '127.0.0.0/8' }];
  assert.equal(place.placeOf('127.0.0.1', laptop), 'laptop');
  assert.equal(place.placeOf('::1', [{ name: 'loopback v6', range: '::1/128' }]), 'loopback v6');
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'phone', 'x-anvil-client-ip': '127.0.0.1' }, laptop), { client: 'phone', place: 'laptop' });
  // With no name covering it, loopback is home.
  assert.equal(place.placeOf('127.0.0.1', NAMED), 'home');
});

test('longest prefix wins; a tie goes to the first name in the list', () => {
  const wide = [{ name: 'wide', range: '198.51.0.0/16' }, { name: 'narrow', range: '198.51.100.0/24' }];
  assert.equal(place.placeOf('198.51.100.5', wide), 'narrow');
  assert.equal(place.placeOf('198.51.7.5', wide), 'wide');
  const tie = [{ name: 'first', range: '198.51.100.0/24' }, { name: 'second', range: '198.51.100.0/24' }];
  assert.equal(place.placeOf('198.51.100.5', tie), 'first');
  // A bare address is /32, longer than /24, so it wins even though it comes second.
  const notTie = [{ name: 'first', range: '198.51.100.0/24' }, { name: 'second', range: '198.51.100.7' }];
  assert.equal(place.placeOf('198.51.100.7', notTie), 'second');
});

test('a bare address is a range of its own; IPv6 names work too', () => {
  const list = [{ name: 'desk', range: '198.51.100.7' }, { name: 'v6 home', range: '2001:db8:1::/48' }];
  assert.equal(place.placeOf('198.51.100.7', list), 'desk');
  assert.equal(place.placeOf('198.51.100.8', list), 'unknown');
  assert.equal(place.placeOf('2001:db8:1:5::9', list), 'v6 home');
  assert.equal(place.placeOf('2001:db8:2::9', list), 'unknown');
});

test('IPv4-mapped IPv6 addresses are read as the IPv4 address', () => {
  assert.equal(place.placeOf('::ffff:192.168.1.20'), 'home LAN');
  assert.equal(place.placeOf('::ffff:100.64.0.9'), 'Tailscale');
  assert.equal(place.placeOf('::ffff:203.0.113.7', NAMED), 'cafe');
  assert.equal(place.placeOf('::ffff:8.8.8.8'), 'unknown');
  // A named range written in the mapped form matches the same IPv4 address.
  const mapped = [{ name: 'mapped', range: '::ffff:198.51.100.0/120' }];
  assert.equal(place.placeOf('198.51.100.9', mapped), 'mapped');
  assert.equal(place.placeOf('::ffff:198.51.100.9', mapped), 'mapped');
});

test('parseRange: valid addresses and prefixes only', () => {
  assert.ok(place.parseRange('10.0.0.0/8'));
  assert.ok(place.parseRange('0.0.0.0/0'));
  assert.ok(place.parseRange('fd00::/128'));
  assert.ok(place.parseRange('fd00::1'));
  assert.equal(place.parseRange('10.0.0.0/33'), null);
  assert.equal(place.parseRange('fd00::/129'), null);
  assert.equal(place.parseRange('10.0.0.0/-1'), null);
  assert.equal(place.parseRange('10.0.0.0/'), null);
  assert.equal(place.parseRange('10.0.0/8'), null);
  assert.equal(place.parseRange('nope'), null);
  assert.equal(place.parseRange(42), null);
});

test('tagFor: the client and the place, and the returned tag has no ip field', () => {
  const tag = place.tagFor({ 'x-anvil-client': 'pm-app', 'x-anvil-client-ip': '100.64.0.9' }, NAMED);
  assert.deepEqual(tag, { client: 'pm-app', place: 'Tailscale' });
  assert.ok(!('ip' in tag));
  assert.ok(!JSON.stringify(tag).includes('100.64.0.9'));
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'phone', 'x-anvil-client-ip': '203.0.113.7' }, NAMED), { client: 'phone', place: 'cafe' });
  assert.deepEqual(place.tagFor({}), { client: 'desktop', place: 'home' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client-ip': 'not an ip' }), { client: 'desktop', place: 'home' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'desktop', 'x-anvil-client-ip': '203.0.113.7' }), { client: 'desktop', place: 'unknown' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'browser', 'x-anvil-client-ip': '127.0.0.1' }), { client: 'browser', place: 'home' });
  // A gateway request with no usable IP is not the desktop app, so it stays unknown.
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'phone' }), { client: 'phone', place: 'unknown' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'pm-app', 'x-anvil-client-ip': 'not an ip' }), { client: 'pm-app', place: 'unknown' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'browser' }), { client: 'browser', place: 'unknown' });
  assert.deepEqual(place.tagFor({ 'x-anvil-client': 'browser', 'x-anvil-client-ip': '192.168.1.3' }), { client: 'browser', place: 'home LAN' });
  assert.deepEqual(Object.keys(place.tagFor({ 'x-anvil-client-ip': '10.1.1.1' })).sort(), ['client', 'place']);
});

test('clientNote: the device phrase and the client words, with the car replacing the device', () => {
  assert.equal(place.clientNote({ client: 'desktop' }), 'on desktop, desktop app');
  assert.equal(place.clientNote({ client: 'pm-app' }), 'on phone, Anvil PM app');
  assert.equal(place.clientNote({ client: 'phone' }), 'on phone, browser');
  assert.equal(place.clientNote({ client: 'browser' }), 'on desktop, browser');
  assert.equal(place.clientNote({ client: 'pm-app' }, true), 'in the car, Anvil PM app');
  assert.equal(place.clientNote({ client: 'browser' }, true), 'in the car, browser');
});

test('settings: places default to an empty list, and a valid list is saved cleaned', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-place-settings-'));
  const s = settings.create({ config: { home }, bus: new EventEmitter() });
  assert.deepEqual(settings.DEFAULTS.places, []);
  assert.deepEqual(s.get().places, []);
  const saved = s.update({ places: [{ name: '  mobile data ', range: ' 100.100.0.0/16 ' }, { name: 'Cafe', range: '2001:db8::/32' }] });
  assert.deepEqual(saved.places, [{ name: 'mobile data', range: '100.100.0.0/16' }, { name: 'Cafe', range: '2001:db8::/32' }]);
  // Arrays replace on merge: the second save is the whole list.
  assert.deepEqual(s.update({ places: [] }).places, []);
});

test('settings: a bad places list is refused with status 400 and nothing is saved', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-place-settings-'));
  const s = settings.create({ config: { home }, bus: new EventEmitter() });
  s.update({ places: [{ name: 'keep', range: '10.9.0.0/16' }] });
  const bad = [
    'nope',
    [1],
    [{ name: '', range: '10.0.0.0/8' }],
    [{ name: '   ', range: '10.0.0.0/8' }],
    [{ name: 'x'.repeat(31), range: '10.0.0.0/8' }],
    [{ name: 'has [brackets]', range: '10.0.0.0/8' }],
    [{ name: 'line\nbreak', range: '10.0.0.0/8' }],
    [{ name: 'home LAN', range: '10.0.0.0/8' }],
    [{ name: 'Tailscale', range: '10.0.0.0/8' }],
    [{ name: 'UNKNOWN', range: '10.0.0.0/8' }],
    [{ name: 'ok', range: 'not a range' }],
    [{ name: 'ok', range: '10.0.0.0/40' }],
    [{ name: 'ok', range: 'fd00::/129' }],
    [{ name: 'ok' }],
    Array.from({ length: 51 }, (_, i) => ({ name: `p${i}`, range: '10.0.0.0/8' })),
  ];
  for (const places of bad) {
    assert.throws(() => s.update({ places }), (e) => e.status === 400, JSON.stringify(places).slice(0, 80));
  }
  assert.deepEqual(s.get().places, [{ name: 'keep', range: '10.9.0.0/16' }]);
  // Exactly 30 characters and exactly 50 places are fine.
  assert.equal(s.update({ places: [{ name: 'x'.repeat(30), range: '10.0.0.0/8' }] }).places[0].name.length, 30);
  assert.equal(s.update({ places: Array.from({ length: 50 }, (_, i) => ({ name: `p${i}`, range: '10.0.0.0/8' })) }).places.length, 50);
});
