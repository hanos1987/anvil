// Ported from Anvil Studio v0.17.0 (server/web.js, MIT, see LICENSE here). Kept as close to Studio's file as possible, so a
// later Studio version is easy to pull in.
// Web mode page model. The page lives on the server as one HTML string.
// Every element gets a stable data-anvil-id (e1, e2, ...) so the PM and the
// preview can point at the same element. Exports strip those ids.
import { parseHTML } from "linkedom";

const SKIP_TEXT = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);
export const ID_ATTR = "data-anvil-id";

export const STARTER_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My new site</title>
<style id="anvil-page-css">
  body { margin: 0; font-family: system-ui, sans-serif; color: #1d1d1f; background: #fafaf7; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 18px 40px; }
  .logo { font-weight: 800; font-size: 20px; letter-spacing: 0.5px; }
  nav a { margin-left: 22px; color: inherit; text-decoration: none; }
  .hero { padding: 90px 40px; text-align: center; background: linear-gradient(160deg, #ffe7c2, #ffd0d0); }
  .hero h1 { font-size: 48px; margin: 0 0 14px; }
  .hero p { font-size: 19px; max-width: 560px; margin: 0 auto 28px; }
  .cta { background: #1d1d1f; color: #fff; border: 0; border-radius: 999px; padding: 14px 28px; font-size: 16px; cursor: pointer; }
  .features { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; padding: 60px 40px; }
  .card { background: #fff; border-radius: 14px; padding: 24px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
  footer { padding: 30px 40px; text-align: center; color: #777; }
</style>
</head>
<body>
  <header>
    <div class="logo">Forge &amp; Co.</div>
    <nav><a href="#">Work</a><a href="#">About</a><a href="#">Contact</a></nav>
  </header>
  <section class="hero">
    <h1>Build something people love</h1>
    <p>This is a starter page. Click anything to point at it, then ask the PM to change it.</p>
    <button class="cta">Get started</button>
  </section>
  <section class="features">
    <div class="card"><h3>Fast</h3><p>Edits show up live as soon as they land.</p></div>
    <div class="card"><h3>Pointable</h3><p>Click an element and the PM knows exactly which one you mean.</p></div>
    <div class="card"><h3>Undoable</h3><p>Every change is a named step you can roll back.</p></div>
  </section>
  <footer>Made in Anvil Studio</footer>
</body>
</html>`;

export function load(html) {
  return parseHTML(html).document;
}

export function serialize(doc) {
  return doc.toString();
}

// Give every element in <body> (and <body> itself) a unique id; fix duplicates
// that pasted HTML might bring in.
export function tagAll(doc, web) {
  const seen = new Set();
  const els = [doc.body, ...doc.body.querySelectorAll("*")];
  for (const el of els) {
    let id = el.getAttribute(ID_ATTR);
    if (!id || seen.has(id)) {
      id = "e" + web.nextId++;
      el.setAttribute(ID_ATTR, id);
    }
    seen.add(id);
  }
}

export function byId(doc, id) {
  const clean = String(id).replace(/^#/, "");
  return doc.querySelector(`[${ID_ATTR}="${clean}"]`);
}

export function mustGet(doc, id) {
  const el = byId(doc, id);
  if (!el) throw new Error(`No element with id ${id}. Call web_get_outline to see current ids.`);
  return el;
}

function shortText(el, max = 60) {
  if (SKIP_TEXT.has(el.tagName)) return "";
  const t = (el.textContent || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

export function describe(el) {
  if (!el) return "(none)";
  const tag = el.tagName.toLowerCase();
  const cls = (el.getAttribute("class") || "").trim().split(/\s+/).filter(Boolean).map((c) => "." + c).join("");
  const htmlId = el.getAttribute("id") ? `#${el.getAttribute("id")}` : "";
  const text = shortText(el, 50);
  return `[${el.getAttribute(ID_ATTR)}] <${tag}${htmlId}${cls}>${text ? ` "${text}"` : ""}`;
}

export function outline(doc, maxDepth = 8, maxLines = 300) {
  const lines = [];
  const walk = (el, depth) => {
    if (lines.length >= maxLines) return;
    lines.push("  ".repeat(depth) + describe(el));
    if (depth >= maxDepth || SKIP_TEXT.has(el.tagName)) return;
    for (const child of el.children) walk(child, depth + 1);
  };
  walk(doc.body, 0);
  if (lines.length >= maxLines) lines.push(`… (cut at ${maxLines} lines; ask for a smaller max_depth or a subtree)`);
  return lines.join("\n");
}

export function pathOf(el) {
  const parts = [];
  let cur = el;
  while (cur && cur.tagName && cur.tagName !== "HTML") {
    parts.unshift(describe(cur));
    cur = cur.parentElement;
  }
  return parts;
}

export function stripIds(html) {
  const doc = load(html);
  for (const el of doc.querySelectorAll(`[${ID_ATTR}]`)) el.removeAttribute(ID_ATTR);
  return serialize(doc);
}

export function elementInfo(el) {
  const attrs = {};
  for (const a of el.attributes) if (a.name !== ID_ATTR) attrs[a.name] = a.value;
  let outer = stripIds(`<!DOCTYPE html><html><body>${el.outerHTML}</body></html>`);
  outer = outer.replace(/^[\s\S]*?<body>/, "").replace(/<\/body>[\s\S]*$/, "");
  if (outer.length > 4000) outer = outer.slice(0, 4000) + "\n… (truncated)";
  return {
    id: el.getAttribute(ID_ATTR),
    tag: el.tagName.toLowerCase(),
    attributes: attrs,
    text: shortText(el, 300),
    children: el.children.length,
    path: pathOf(el),
    html: outer,
  };
}

export function parseStyle(str) {
  const map = {};
  for (const part of String(str || "").split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    const v = part.slice(i + 1).trim();
    if (k) map[k] = v;
  }
  return map;
}

export function styleToString(map) {
  return Object.entries(map)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
}

// Parse an HTML fragment into nodes owned by doc.
export function fragment(doc, html) {
  const holder = doc.createElement("div");
  holder.innerHTML = html;
  return [...holder.childNodes];
}

export function pageTitle(doc) {
  return doc.querySelector("title")?.textContent?.trim() || "(untitled)";
}

export function ensurePageCss(doc) {
  let style = doc.querySelector("style#anvil-page-css");
  if (!style) {
    style = doc.createElement("style");
    style.setAttribute("id", "anvil-page-css");
    (doc.head || doc.documentElement).appendChild(style);
  }
  return style;
}
