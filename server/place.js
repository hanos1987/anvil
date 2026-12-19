'use strict';
// Where the owner's message came from: the client he used (desktop app, Anvil PM app, phone browser or other browser) and
// the place (home, home LAN, Tailscale, a name the owner set in Settings, or unknown). The gateway (server/web.js) passes the
// client and the trusted IP address in two headers; this module turns them into the tag. The IP address is only used
// to pick the place. It is never stored or shown, and the tag has no ip field.
const net = require('net');

// The four client kinds the tag can carry.
const CLIENTS = ['desktop', 'pm-app', 'phone', 'browser'];

// The words for each client in the PM's bracket note: the device phrase, then the client words.
const CLIENT_WORDS = {
  desktop: ['on desktop', 'desktop app'],
  'pm-app': ['on phone', 'Anvil PM app'],
  phone: ['on phone', 'browser'],
  browser: ['on desktop', 'browser'],
};

// Ranges that always mean one place. Checked after the named places from Settings, so a name the owner sets wins for its own range.
const BUILT_IN_PLACES = [
  { place: 'Tailscale', range: '100.64.0.0/10' },
  { place: 'Tailscale', range: 'fd7a:115c:a1e0::/48' },
  { place: 'home LAN', range: '10.0.0.0/8' },
  { place: 'home LAN', range: '172.16.0.0/12' },
  { place: 'home LAN', range: '192.168.0.0/16' },
  { place: 'home LAN', range: 'fc00::/7' },
  // This PC itself: loopback, where the desktop app's own requests come from.
  { place: 'home', range: '127.0.0.0/8' },
  { place: 'home', range: '::1/128' },
];

/**
 * The four bytes of an IPv4 address, or null when the text is not one.
 * @param {string} text - the dotted address
 * @returns {Buffer|null}
 */
function ipv4Bytes(text) {
  if (net.isIPv4(text) !== true) return null;
  return Buffer.from(text.split('.').map((n) => Number(n)));
}

/**
 * The sixteen bytes of an IPv6 address, or null when the text is not one. Handles the "::" shorthand and an
 * embedded IPv4 tail (such as ::ffff:1.2.3.4).
 * @param {string} text - the IPv6 address, without a zone id
 * @returns {Buffer|null}
 */
function ipv6Bytes(text) {
  // An embedded IPv4 tail becomes two 16-bit groups first, so the rest of the parser only sees hex.
  let s = text;
  const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const v4 = ipv4Bytes(tail[1]);
    if (!v4) return null;
    s = `${s.slice(0, tail.index)}:${v4.readUInt16BE(0).toString(16)}:${v4.readUInt16BE(2).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (part) => (part === '' ? [] : part.split(':'));
  let groups;
  if (halves.length === 2) {
    const head = groupsOf(halves[0]);
    const rest = groupsOf(halves[1]);
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array(fill).fill('0'), ...rest];
  } else {
    groups = groupsOf(s);
  }
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
    out.writeUInt16BE(parseInt(groups[i], 16), i * 2);
  }
  return out;
}

/**
 * The raw bytes of an IP address (4 for IPv4, 16 for IPv6), with no mapping applied. null when the text is not an IP.
 * @param {string} text - the address
 * @returns {Buffer|null}
 */
function rawBytes(text) {
  if (typeof text !== 'string') return null;
  // A zone id (fe80::1%eth0) is dropped: the place does not depend on the interface.
  const bare = text.split('%')[0];
  if (net.isIPv4(bare)) return ipv4Bytes(bare);
  if (net.isIPv6(bare)) return ipv6Bytes(bare);
  return null;
}

/**
 * Turns an address and its prefix length into the form the matcher compares. An IPv4-mapped IPv6 address
 * (::ffff:a.b.c.d) becomes the plain IPv4 address, with its prefix made 96 bits shorter.
 * @param {Buffer} bytes - the raw bytes
 * @param {number} prefix - the prefix length in bits, for the raw family
 * @returns {{bytes: Buffer, prefix: number}}
 */
function normalized(bytes, prefix) {
  const mapped = bytes.length === 16 && bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped && prefix >= 96) return { bytes: bytes.subarray(12), prefix: prefix - 96 };
  return { bytes, prefix };
}

/**
 * An IP address or CIDR range read into the form the matcher compares. null when the text is not a valid address or range.
 * A bare address is a range of its own (all its bits). The prefix must be from 0 to 32 for IPv4 and 0 to 128 for IPv6.
 * @param {string} text - such as "192.168.1.0/24", "fd00::/8" or "10.0.0.5"
 * @returns {{bytes: Buffer, prefix: number}|null}
 */
function parseRange(text) {
  if (typeof text !== 'string') return null;
  const str = text.trim();
  const slash = str.indexOf('/');
  const addr = slash < 0 ? str : str.slice(0, slash);
  const bytes = rawBytes(addr);
  if (!bytes) return null;
  const maxBits = bytes.length * 8;
  let prefix = maxBits;
  if (slash >= 0) {
    const digits = str.slice(slash + 1);
    if (!/^\d{1,3}$/.test(digits)) return null;
    prefix = Number(digits);
    if (prefix > maxBits) return null;
  }
  return normalized(bytes, prefix);
}

/**
 * True when the range covers the address: the first `prefix` bits match. Different families never match.
 * @param {{bytes: Buffer, prefix: number}} range - from parseRange
 * @param {{bytes: Buffer}} ip - the address, from rawBytes and normalized
 * @returns {boolean}
 */
function covers(range, ip) {
  if (range.bytes.length !== ip.bytes.length) return false;
  for (let bit = 0; bit < range.prefix; bit += 1) {
    const mask = 0x80 >> (bit % 8);
    const i = bit >> 3;
    if ((range.bytes[i] & mask) !== (ip.bytes[i] & mask)) return false;
  }
  return true;
}

/**
 * The place whose range covers the address with the longest prefix. A tie goes to the entry that comes first.
 * Entries that are not valid ranges, or have no name, are skipped.
 * @param {{bytes: Buffer, prefix: number}} ip - the address, normalized
 * @param {Array<{place: string, range: string}>} list - the places, in order
 * @returns {string|null} the place name, or null when nothing covers the address
 */
function longestMatch(ip, list) {
  let best = null;
  let bestPrefix = -1;
  for (const item of list) {
    if (!item || typeof item.place !== 'string' || !item.place) continue;
    const range = parseRange(item.range);
    if (!range || !covers(range, ip) || range.prefix <= bestPrefix) continue;
    best = item.place;
    bestPrefix = range.prefix;
  }
  return best;
}

/**
 * The place for one IP address. Order: no address is 'unknown'; then the named places from Settings (longest prefix
 * wins); then the built-in ranges: loopback (127.0.0.0/8 and ::1) is 'home', then the Tailscale ranges, then the home
 * LAN ranges; anything else, public addresses included, is 'unknown'. Nothing is guessed.
 * A null address stays 'unknown' even here; the desktop app's requests, which have no address, are given 'home' by
 * tagFor, not by this function.
 * @param {string|null} ip - the trusted address, or null when there is none
 * @param {Array<{name: string, range: string}>} [places] - the named places from Settings
 * @returns {string} 'home', 'home LAN', 'Tailscale', 'unknown' or a name the owner set
 */
function placeOf(ip, places = []) {
  const raw = rawBytes(ip);
  if (!raw) return 'unknown';
  const address = normalized(raw, raw.length * 8);
  const named = (Array.isArray(places) ? places : [])
    .filter((p) => p && typeof p.name === 'string' && p.name)
    .map((p) => ({ place: p.name, range: p.range }));
  const hit = longestMatch(address, named) || longestMatch(address, BUILT_IN_PLACES);
  return hit || 'unknown';
}

/**
 * The client and the trusted IP from the headers the gateway sent. Only the two X-Anvil-Client headers count.
 * No X-Anvil-Client header is the desktop app (it talks to the backend directly). An unknown value is 'browser'.
 * The ip is null when the header is missing or is not an IP address.
 * @param {object} headers - the request headers (lower-case names, as Node gives them)
 * @returns {{client: string, ip: string|null}}
 */
function clientFromHeaders(headers) {
  const h = headers || {};
  const asked = h['x-anvil-client'];
  const client = asked === undefined ? 'desktop' : CLIENTS.includes(asked) ? asked : 'browser';
  const seen = h['x-anvil-client-ip'];
  const ip = typeof seen === 'string' && net.isIP(seen) !== 0 ? seen : null;
  return { client, ip };
}

/**
 * The tag for one request: the client and the place. Never the IP address.
 * A desktop request with no trusted IP (the desktop app talks to the backend directly, with no gateway IP) is on
 * The owner's home PC, so its place is 'home'; with no headers at all, that is the answer too. A gateway request (phone,
 * pm-app or browser) with no IP, or an IP that is not valid, stays 'unknown'. A request that has an IP goes by placeOf.
 * @param {object} headers - the request headers
 * @param {Array<{name: string, range: string}>} [places] - the named places from Settings
 * @returns {{client: string, place: string}}
 */
function tagFor(headers, places = []) {
  const { client, ip } = clientFromHeaders(headers);
  if (client === 'desktop' && ip === null) return { client, place: 'home' };
  return { client, place: placeOf(ip, places) };
}

/**
 * The client part of the PM's bracket note, such as "on phone, Anvil PM app". With inCar, the device phrase is
 * replaced by "in the car" and the client words follow it: "in the car, Anvil PM app".
 * @param {{client: string}} tag - a tag from tagFor (or a checked one)
 * @param {boolean} [inCar] - true when the owner is in the car (his tab's device is 'car')
 * @returns {string}
 */
function clientNote(tag, inCar = false) {
  const [device, words] = CLIENT_WORDS[tag.client];
  return `${inCar ? 'in the car' : device}, ${words}`;
}

module.exports = { CLIENTS, BUILT_IN_PLACES, parseRange, placeOf, clientFromHeaders, tagFor, clientNote };
