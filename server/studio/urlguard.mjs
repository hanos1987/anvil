// Anvil's guard for the web addresses Studio keeps in the media pane (asset_add_url, chat_show_media with add_to_media).
// Studio only stores the link and the owner's browser loads it later, so the server never fetches it. The guard is about where that
// browser would go: only http(s), and never this computer, the home network, the tailnet or Anvil's own site, so a linked
// "asset" can't point the owner's browser at Anvil's API or a device at home. The checks are on the address as written (the
// hostname or IP literal, after the URL parser has tidied it); nothing is looked up in DNS.
import net from "node:net";

// Host names that always mean this computer or a private network.
const LOCAL_NAMES = ["localhost"];
const LOCAL_SUFFIXES = [".localhost", ".local", ".ts.net", ".home.arpa", ".internal"];
// Anvil's own public host(s): none by default. They are named in ANVIL_STUDIO_OWN_HOSTS (comma separated); the routes add the guest site's host.
export const DEFAULT_OWN_HOSTS = [];

// IPv4 ranges as [first octets, prefix length]: this network, loopback, private, CGNAT and the tailnet, link-local, and the
// multicast and reserved blocks at the top.
const V4_BLOCKS = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
];

const v4num = (ip) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);

function v4Blocked(ip) {
  const n = v4num(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4num(base);
    return n >= start && n < start + size;
  });
}

// The 8 groups of an IPv6 address as numbers (a trailing IPv4 part counts as two groups), or null.
function v6groups(ip) {
  let text = ip.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const n = v4num(tail[1]);
    text = text.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  const all = [...left, ...Array(Math.max(0, fill)).fill("0"), ...right];
  if (all.length !== 8) return null;
  return all.map((g) => parseInt(g || "0", 16));
}

function v6Blocked(ip) {
  const g = v6groups(ip);
  if (!g) return true;
  const zeroTo = (i) => g.slice(0, i).every((x) => x === 0);
  if (zeroTo(8)) return true; // :: (unspecified)
  if (zeroTo(7) && g[7] === 1) return true; // ::1 loopback
  // An IPv4 address inside IPv6 (::ffff:a.b.c.d, or the old ::a.b.c.d form): checked as IPv4.
  if (zeroTo(5) && (g[5] === 0xffff || g[5] === 0)) return v4Blocked(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (the tailnet's fd7a:115c:a1e0::/48 too)
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** The hosts that count as Anvil's own: the defaults, plus any named in env.ANVIL_STUDIO_OWN_HOSTS (comma separated). */
export function ownHostsFrom(env = {}, extra = []) {
  const named = String(env.ANVIL_STUDIO_OWN_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([...DEFAULT_OWN_HOSTS, ...named, ...extra.map((h) => String(h).toLowerCase()).filter(Boolean)])];
}

/** True for an upload's own address in the media pane: assets/<one file name>, with no folder and no dot-dot. */
export function isUploadUrl(url) {
  if (typeof url !== "string" || !/^assets\/[^/?#\\]+$/.test(url)) return false;
  let name;
  try {
    name = decodeURIComponent(url.slice(7));
  } catch {
    return false;
  }
  return name !== "" && !name.startsWith(".") && !/[/\\\0]/.test(name);
}

/**
 * Checks a web address for the media pane. Returns the address as the URL parser writes it (so quotes and spaces are
 * escaped), or throws an Error that says why it was refused. ownHosts: Anvil's own host names (each also refuses its
 * subdomains).
 */
export function checkAssetUrl(url, ownHosts = DEFAULT_OWN_HOSTS) {
  let u;
  try {
    u = new URL(String(url || "").trim());
  } catch {
    throw new Error("Use an http(s) address.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Use an http(s) address.");
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) throw new Error("Use an http(s) address.");
  const refuse = (why) => {
    throw new Error(`That address is refused: ${why}. Use a file on the public web.`);
  };
  if (net.isIPv4(host)) {
    if (v4Blocked(host)) refuse("it points at this computer or a private network");
  } else if (net.isIPv6(host)) {
    if (v6Blocked(host)) refuse("it points at this computer or a private network");
  } else {
    if (LOCAL_NAMES.includes(host) || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) refuse("it points at this computer or a private network");
    if (!host.includes(".")) refuse("a name with no dot is a local name");
    if (ownHosts.some((own) => host === own || host.endsWith("." + own))) refuse("it is Anvil's own site");
  }
  return u.href;
}
