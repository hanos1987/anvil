// Game Studio, stage 1 (Blockout): the game projects and their Blockout doc, kept as plain files under <home>/studio/games/.
// A project is <id>/game.json: its sections, each with items, its stage checks, and a log. Every item has a stable address
// (blockout/<section>/<item>), and every stage check has one too (checks/<stage>/<check>). The doc is never sent whole: the
// tools read one address, write one, or ask where a new thing belongs (whereText below).
// Search is local text scoring (no model, no network), cached per revision. Messages between a project and the main PM are
// lines of <id>/messages.jsonl. Every file is written to a temp file and renamed, so a crash never leaves half of one.
// Nothing here reads the Vibe engine (game.engine) or the Blender back end (game.backends): both are reserved hooks.
import fs from "node:fs";
import path from "node:path";

export const STAGES = ["blockout", "assets", "animation", "look", "audio", "performance", "ship"];
// The stages that work now. The others show a placeholder in the renderer, and the owner may still move to them.
export const READY = ["blockout"];
export const STATUSES = ["todo", "draft", "done"];
export const LIMITS = { title: 80, text: 4000, items: 200, games: 40, message: 500, read: 1500, brief: 1200, msgKeep: 200, nameList: 10 };

const DOC = "blockout";
const ROOT_CHECKS = "checks";
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GAME_ID = /^g-[a-z0-9][a-z0-9-]{0,37}$/;
// Search weights: an item's title and id count most, then its hint and text. BM25 constants are the usual ones.
const W = { title: 3, id: 2, hint: 1, text: 1 };
const K1 = 1.2;
const B = 0.75;

/**
 * The Blockout template: everything a studio writes down before it makes a game. Each section is [id, title, hint, keywords,
 * items]; each item is [id, title, hint]. Keywords are the words a person says for a section ("boss" for enemies, "fps" for
 * the frame rate, "warning" for telegraphs, "stranger" for a first-time player). A new game copies this; its items start with
 * no text.
 */
export const TEMPLATE = [
  ["pitch", "The idea and the rules we stick to", "What the game is, what the first playable has to show, and the rules we check every choice against.",
    ["pitch", "promise", "promises", "pillar", "pillars", "idea", "concept", "theme", "genre", "hook", "vision", "tagline", "proof", "slice", "prototype", "vertical", "rules", "rule", "goal", "summary", "one line", "stranger", "playtest", "one-line", "elevator"],
    [
      ["promise", "The one-line idea", "Say the game in one line: what the player does, and what happens because of it. Example: push the crate and the bridge drops."],
      ["slice-proof", "What the first playable shows", "The first playable has to show the idea works: a situation where the outcome isn't obvious, something you do, a clear result, and a retry."],
      ["pillars", "Rules we stick to", "Three rules every choice has to pass. Example: every fight has to be readable."],
      ["audience", "Audience and platform", "Who plays it, on what device, and for how long each time."],
    ]],
  ["fantasy", "How it should feel to play", "The feeling we're going for, and who the player gets to be.",
    ["fantasy", "feel", "feeling", "feels", "power", "role", "emotion", "identity", "mood", "vibe", "dream", "reference", "references", "inspiration"],
    [
      ["fantasy", "The feeling", "The one feeling to protect, in a few words, and who the player is while they feel it."],
      ["references", "Reference games and movies", "Games and movies that set the mood, with the one thing we take from each."],
    ]],
  ["loop", "What you do over and over", "What the player does every 30 seconds, every 5 minutes, and over a whole session.",
    ["loop", "gameplay", "repeat", "again", "routine", "habit", "cycle", "minute", "session", "core", "action", "rhythm", "first", "opening", "start", "return"],
    [
      ["s30", "30 seconds", "The smallest action you repeat, from start to reward, in about 30 seconds."],
      ["m5", "5 minutes", "One small goal with a choice in it. About 5 minutes from start to finish."],
      ["session", "A whole session", "How a play session starts, how it builds, and why someone comes back for another."],
      ["first-session", "The first five minutes", "A choice, its result, a way back from a mistake, and a reason to play again."],
    ]],
  ["controls", "Controls and camera", "How the player moves, aims and looks, on keyboard, pad and touch.",
    ["control", "controls", "controller", "keyboard", "phone", "input", "key", "keys", "button", "pad", "gamepad", "mouse", "touch", "camera", "view", "aim", "look", "steer", "host", "browser", "fullscreen", "focus", "shortcut", "shortcuts", "pause", "cancel"],
    [
      ["camera", "Camera", "Where the camera sits, how it follows you, and what it never does."],
      ["action-map", "Every button and what it does", "Each action, and which keys, buttons and taps do it. Include cancel, pause and getting unstuck."],
      ["host-keys", "Browser shortcuts", "Browser keys that can break play: tab switches, leaving fullscreen, and how to get back in."],
    ]],
  ["kit", "What the player can do and carry", "Everything the player can do or carry: moves, the main action, powers and health.",
    ["kit", "carry", "ability", "abilities", "move", "moves", "jump", "dash", "weapon", "weapons", "tool", "tools", "item", "items", "skill", "skills", "primary", "health", "hp", "heal", "inventory", "gear", "equipment"],
    [
      ["move", "Movement", "Basic movement: walk, run and jump, and the actions they add up to."],
      ["primary", "Main action", "The action the player uses most. What it hits, and what it costs to use."],
      ["abilities", "Abilities", "Powers the player finds or unlocks, and what each one costs to use."],
      ["health", "Health", "How the player takes damage and heals, and what ends a run."],
    ]],
  ["enemies", "Enemies and dangers", "Who fights the player, what they do, and how the player learns them.",
    ["enemy", "enemies", "monster", "monsters", "foe", "foes", "boss", "bosses", "threat", "threats", "danger", "dangers", "hazard", "hazards", "creature", "creatures", "mob", "npc", "ai", "attack", "attacks", "patrol", "chase", "hop", "spawn", "telegraph", "telegraphs", "warning", "warnings", "warn", "learn", "hp", "health"],
    [
      ["roster", "Enemy list", "Each enemy in one line: what it does and what it teaches the player."],
      ["telegraphs", "Warnings before an attack", "For each threat: what the player sees, what they decide, and how long the warning lasts next to the real damage."],
    ]],
  ["world", "The world and its levels", "The places, in the order you play them, and what each one is for.",
    ["world", "level", "levels", "map", "area", "areas", "stage", "zone", "biome", "place", "location", "scene", "room", "dungeon", "setting", "lore", "route", "routes", "graph", "branch", "branches", "landmark", "landmarks", "shortcut", "shortcuts", "order", "path"],
    [
      ["setting", "Setting", "Where and when it happens, in a line or two, and the look in one word."],
      ["levels", "Levels in order", "Each level in order: its name, its job, and about how long it takes."],
      ["route-graph", "Map of the routes", "Where you enter, the choices, the goals, shortcuts, side paths and the way back. Mark what we're least sure of."],
    ]],
  ["progression", "What you unlock and what things cost", "What the player gains over time, and what it costs them.",
    ["progression", "economy", "unlock", "unlocks", "gain", "earn", "spend", "reward", "rewards", "currency", "coin", "coins", "gold", "xp", "upgrade", "upgrades", "price", "prices", "cost", "costs", "what it costs", "much", "shop", "balance", "grind", "curve", "wait", "difficulty", "mode", "modes", "hard", "easy"],
    [
      ["unlocks", "Unlock order", "What unlocks when, and what the player can do first."],
      ["economy", "Money and points", "What coins or points exist, how they come in, and what they get spent on."],
      ["difficulty", "Difficulty modes", "The difficulty modes, what each one changes, and how a player moves between them."],
      ["rewards", "What players get", "A useful reward for each kind of player, and the longest wait before the next one."],
    ]],
  ["ui", "Screens, from title to results", "Every screen, from the title to play to results, and how to get from one to the next.",
    ["ui", "menu", "menus", "screen", "screens", "title", "hud", "results", "result", "pause", "settings", "flow", "button", "interface", "gameover", "death", "win", "lose", "score", "teach", "teaching", "tutorial", "hint", "hints", "tooltip", "recovery", "checkpoint", "checkpoints", "retry", "restart", "skip", "stranger", "playtest", "help"],
    [
      ["title", "Title screen", "What the title screen shows, and the first choice it offers."],
      ["hud", "On-screen info", "What stays on screen during play, like health, time, score and prompts. Say what each number counts, like seconds or hit points."],
      ["menus", "Menus and settings", "Every menu and setting in one list, and how you get to each one."],
      ["results", "Results", "The screen after a level or a death: what it shows and what the player does next."],
      ["teaching", "Teaching the player", "The first thing they should get right, the mistake they will likely make, and when a hint shows and goes away."],
      ["recovery", "Retrying after you lose", "Checkpoints, how fast you get back into the action, skips, and what happens if a scripted wait gets stuck."],
    ]],
  ["audio", "How it should sound", "What the sound and music need to do. Not the files themselves.",
    ["audio", "sound", "sounds", "music", "sfx", "voice", "voices", "song", "songs", "ambience", "ambient", "mix", "theme", "score", "track", "silence", "cue", "cues", "credit", "credits", "licence", "license", "source", "sources", "loud", "quiet", "volume"],
    [
      ["music", "Music", "The mood for each level or moment, and how it shifts when the player acts."],
      ["cues", "Sounds for key moments", "Each key moment: what the player should feel from the sound, how much it matters, and what they see if sound is off."],
      ["credits", "Credits", "Who made each sound and track, where it came from, and its license. One list, for the credits."],
    ]],
  ["tech", "Size and speed limits", "The limits the build has to hit, set before anything gets made.",
    ["tech", "budget", "performance", "perf", "fps", "frame", "frames", "framerate", "hz", "millisecond", "milliseconds", "ms", "p95", "p99", "percentile", "stutter", "lag", "slow", "download", "size", "megabyte", "megabytes", "mb", "weight", "weigh", "heavy", "memory", "ram", "laptop", "device", "browser", "load", "startup", "start", "cold", "warm", "limit", "debug", "cheat"],
    [
      ["download", "Download size", "The most the first load can weigh, in megabytes."],
      ["fps", "Frame rate", "The target frame rate as a time budget per frame. Judge it by the slow frames, not the average."],
      ["startup", "Startup", "How long until something shows, the game responds, and you can play. Cold start and warm start."],
      ["laptop", "Target laptop", "The ordinary laptop it has to run on: processor, graphics, memory and browser."],
      ["debug", "Test tools stay out of the release", "Cheat keys and test tools. All off in the build players get."],
    ]],
  ["cuts", "What we cut if time runs out", "What is out of this version. So it never sneaks back in.",
    ["cut", "cuts", "scope", "later", "out", "drop", "dropped", "postpone", "defer", "v2", "sequel", "maybe", "never", "must", "required", "time", "skip", "deadline"],
    [
      ["must", "Must have", "What this version can't ship without, one line each. Everything else can be cut."],
      ["cut-first", "Cut first", "The first things to drop if time or budget runs short, one line each, with the reason."],
      ["later", "Later", "Ideas for after release. Not building them now."],
    ]],
  ["decisions", "Choices we made and why", "Each choice: what limited us, what we could do, what we picked, and what would make us rethink it.",
    ["decision", "decisions", "choice", "chose", "pick", "picked", "why", "reason", "revisit", "rethink", "constraint", "limit", "option", "options"],
    [
      ["log", "Each choice", "One entry per choice: what limited us, the options, what we picked, and what would make us rethink it."],
    ]],
  ["questions", "Things we don't know yet", "What isn't decided yet, and who decides it.",
    ["question", "questions", "open", "decide", "unknown", "unknowns", "unsure", "sure", "todo", "ask", "unclear", "undecided", "claim", "observed", "inferred", "untested", "guess"],
    [
      ["open", "Open questions", "One question per item. Once you have an answer, mark it: seen it work, guessing, or not tested yet."],
    ]],
];

/**
 * The stage checks: short exit checks per stage, stored on the game as checks/<stage>/<id> (status todo or done, optional
 * evidence text). Only blockout's list is live in the UI now.
 */
export const CHECKS = {
  blockout: [
    ["promise", "You can say the game in one line: what the player does, and what happens because of it."],
    ["slice", "The first playable shows the idea works."],
    ["blind-test", "Someone new plays with no help: they make a choice, see what happened, and try again on their own."],
    ["budget", "Download size, frame rate and target laptop each have a number."],
    ["cuts", "The cut list is written, and the must-have list is short."],
  ],
  assets: [
    ["scale-pivot", "Each model's size and turn point are right, checked from normal play distance."],
    ["grounded", "Things sit on what holds them up. The shape you bump into matches what you see."],
    ["rights", "Who made each asset, where it came from, and its license are written down."],
    ["size", "Fits inside the download size limit."],
  ],
  animation: [
    ["contacts", "Feet stay planted, even on moving platforms."],
    ["one-mover", "Only one thing moves a character: the animation or the code, never both."],
    ["steps", "Footstep sounds play only when a foot really lands."],
  ],
  look: [
    ["hierarchy", "You can spot the two most important things at play size, with the on-screen info showing."],
    ["smallest-window", "Still readable in the smallest window we support."],
    ["no-hue-only", "No level or state shown by color alone. Add a shape or a label too."],
  ],
  audio: [
    ["cues-covered", "Each key moment has a sound, and something you can see if you can't hear it."],
    ["muted-play", "You can play and understand everything with the sound off."],
    ["credits-match", "The credits match where each sound came from and its license."],
  ],
  performance: [
    ["ms-budget", "Each frame has a time budget in milliseconds, for the target frame rate."],
    ["percentiles", "Frame times are measured, not averaged: the slow frames fit the budget too."],
    ["cold-warm", "The first-time stutter and the cold start are both measured."],
    ["laptop-measured", "Measured on the target laptop, not on the dev machine."],
  ],
  ship: [
    ["packaged-clean", "The shipped build has no cheat keys, test switches or leftover files."],
    ["blind-review", "Someone who hasn't seen it plays the shipped build."],
    ["notes", "Release notes say what a player can do now that they couldn't before."],
    ["unverified-listed", "Anything we didn't test is listed as untested."],
  ],
};


// Words that carry no meaning for a search ("where does the boss go" searches for boss).
const STOP = new Set((
  "a about add all also an and any are as at be big but by can could do does doing for from go goes good have how i if in into is it its "
  + "just like make me many more most my need new no not now of on once or our out put should so some such than that the their then "
  + "there these they this to too up us use want was we what when where which who why will with would you your "
  + "before after each every comes come happen happens per while during"
).split(" "));

/** A light stemmer: plurals, -es, -ing and -ed. The same function runs on the query and on the doc, so it only has to agree. */
function stem(w) {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(ss|sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 3 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/** The searchable words of a text: lowercase, no stop words, stemmed. */
export function words(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)).map(stem);
}

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

const clip = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 3))}...` : s);

/** Trims a text field and checks its length. undefined and null mean "not given". */
function clean(value, max, what) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw fail(400, `${what} must be text.`);
  const s = value.trim();
  if (s.length > max) throw fail(400, `${what} is ${s.length} characters; the most is ${max}.`);
  return s;
}

function status(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (!STATUSES.includes(value)) throw fail(400, `Status must be one of ${STATUSES.join(", ")}.`);
  return value;
}

/** An item's title when none is given: its id, with dashes as spaces and a capital. */
const titleOf = (id) => {
  const s = id.replace(/-/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const stageName = (id) => id.charAt(0).toUpperCase() + id.slice(1);

/** The stages for the UI and the full game: id, name, and whether it works now. */
export function stageList() {
  return STAGES.map((id) => ({ id, name: stageName(id), ready: READY.includes(id) }));
}

/**
 * Reads an address. The doc: "blockout", "blockout/<section>" or "blockout/<section>/<item>". The checks: "checks",
 * "checks/<stage>" or "checks/<stage>/<check>". Returns { root, section, item } with null for the parts not given (for checks,
 * section is the stage). A wrong address is a 400 that names what is valid.
 */
export function parseAddress(text) {
  const parts = String(text || "").trim().toLowerCase().replace(/^\/+|\/+$/g, "").split("/");
  if (parts[0] === ROOT_CHECKS) {
    if (parts.length > 3) throw fail(400, "A check address is checks, checks/<stage> or checks/<stage>/<check>.");
    if (parts[1] && !STAGES.includes(parts[1])) throw fail(400, `No stage "${parts[1]}". Stages: ${STAGES.join(", ")}.`);
    if (parts[2] && !ITEM_ID.test(parts[2])) throw fail(400, `"${parts[2]}" is not a valid id: a-z, 0-9 and dashes, up to 40 characters.`);
    return { root: ROOT_CHECKS, section: parts[1] || null, item: parts[2] || null };
  }
  if (parts[0] !== DOC) {
    if (STAGES.includes(parts[0])) throw fail(400, `The ${parts[0]} stage has no doc yet. Its checks are checks/${parts[0]}/<check>.`);
    throw fail(400, "An address starts with blockout (like blockout/enemies/roster) or checks (like checks/blockout/promise).");
  }
  if (parts.length > 3) throw fail(400, "An address is blockout, blockout/<section> or blockout/<section>/<item>.");
  for (const p of parts.slice(1)) {
    if (!ITEM_ID.test(p)) throw fail(400, `"${p}" is not a valid id: a-z, 0-9 and dashes, up to 40 characters.`);
  }
  return { root: DOC, section: parts[1] || null, item: parts[2] || null };
}

function findSection(game, id) {
  const sec = game.sections.find((s) => s.id === id);
  if (!sec) throw fail(400, `No section "${id}". Sections: ${game.sections.map((s) => s.id).join(", ")}.`);
  return sec;
}

function findItem(sec, id) {
  const it = sec.items.find((i) => i.id === id);
  if (!it) throw fail(404, `No item blockout/${sec.id}/${id}. In ${sec.id}: ${sec.items.map((i) => i.id).join(", ") || "nothing yet"}.`);
  return it;
}

/** One check of a stage, by id. */
function findCheck(game, stage, id) {
  const list = game.checks[stage] || [];
  const c = list.find((x) => x.id === id);
  if (!c) throw fail(404, `No check "${id}" in ${stage}. Checks: ${list.map((x) => x.id).join(", ")}.`);
  return c;
}

const doneOf = (list) => list.filter((c) => c.status === "done").length;

/** A new game's sections, from the template. Every item starts todo with no text. */
function templateSections() {
  return TEMPLATE.map(([id, title, hint, keywords, items]) => ({
    id,
    title,
    hint,
    keywords: [...keywords],
    items: items.map(([iid, ititle, ihint]) => ({ id: iid, title: ititle, text: "", status: "todo", hint: ihint })),
  }));
}

/** A new game's checks: every stage's list, all todo. */
function templateChecks() {
  const out = {};
  for (const stage of STAGES) out[stage] = (CHECKS[stage] || []).map(([id, title]) => ({ id, title, status: "todo", text: "" }));
  return out;
}

/** The short form of a game for the project list. */
function summaryOf(g) {
  return { id: g.id, name: g.name, stage: g.stage, rev: g.rev, updated: g.updated, items: g.sections.reduce((n, s) => n + s.items.length, 0) };
}

/** Message lines for the inbox: "#3 main>proj 12:04 text". The clock is the server's own. */
export function inboxText(msgs) {
  return msgs.map((m) => {
    const d = new Date(m.ts);
    const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return `#${m.n} ${m.from === "main" ? "main>proj" : "proj>main"} ${hhmm} ${m.text}`;
  }).join("\n");
}

/**
 * The search index of a game: every item and every check with its weighted word counts, and the sections with their keyword
 * sets. A check has section -1 (no section bonus).
 */
function indexOf(game) {
  const sections = game.sections.map((s) => ({
    n: s.items.length,
    draft: s.items.filter((i) => i.status === "draft").length,
    kw: new Set(s.keywords.flatMap(words)),
    head: new Set(words(s.title)),
    hint: new Set(words(s.hint)),
  }));
  const items = [];
  const entry = (section, addr, it, hint) => {
    const tf = new Map();
    let len = 0;
    const add = (list, w) => {
      for (const t of list) {
        tf.set(t, (tf.get(t) || 0) + w);
        len += w;
      }
    };
    add(words(it.title), W.title);
    add(words(it.id), W.id);
    add(words(hint), W.hint);
    add(words(it.text), W.text);
    items.push({ section, addr, title: it.title, status: it.status, titleWords: new Set(words(it.title)), idWords: new Set(words(it.id)), tf, len });
  };
  game.sections.forEach((s, si) => {
    for (const it of s.items) entry(si, `blockout/${s.id}/${it.id}`, it, it.hint);
  });
  for (const stage of STAGES) {
    for (const c of game.checks[stage] || []) entry(-1, `checks/${stage}/${c.id}`, c, "");
  }
  const N = items.length || 1;
  const avg = items.reduce((a, x) => a + x.len, 0) / N || 1;
  const df = new Map();
  for (const x of items) for (const t of x.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  return { sections, items, N, avg, df };
}

/** Scores every entry for the query words q (unique, stemmed). BM25 over the entry, plus a bonus when its section matches. */
function scoreAll(idx, q) {
  return idx.items.map((x) => {
    let s = 0;
    for (const t of q) {
      const f = x.tf.get(t);
      if (!f) continue;
      const n = idx.df.get(t) || 0;
      const idf = Math.log(1 + (idx.N - n + 0.5) / (n + 0.5));
      s += (idf * (f * (K1 + 1))) / (f + K1 * (1 - B + B * (x.len / idx.avg)));
    }
    const sec = x.section >= 0 ? idx.sections[x.section] : null;
    let bonus = 0;
    if (sec) {
      for (const t of q) {
        if (sec.kw.has(t)) bonus += 2;
        if (sec.head.has(t)) bonus += 2;
        if (sec.hint.has(t)) bonus += 0.5;
      }
    }
    return { x, score: s + 0.5 * bonus };
  });
}

/** An id for a new item from the query's first words, not one the section already has. */
function slugFor(raw, taken) {
  const base = raw.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)).slice(0, 3).join("-").slice(0, 40).replace(/-+$/, "") || "new-item";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base.slice(0, 36)}-${n}`;
  return id;
}

/**
 * The answer to "where does X go?": one line for the slot, its section (or stage, for a check), and up to three neighbours
 * with their addresses. The slot is an update when an existing item or check is named (all of its title words, or all of its
 * id words, are in the query); otherwise it is an add in the best section. Plain text, under 600 characters.
 */
function whereText(game, idx, query) {
  const raw = String(query || "").replace(/\s+/g, " ").trim();
  const shown = clip(raw, 60);
  const q = [...new Set(words(raw))];
  if (!q.length) return "where: say what the thing is, in a few words.";
  const qs = new Set(q);
  const ranked = scoreAll(idx, q).filter((r) => r.score > 0).sort((a, b) => b.score - a.score);
  if (!ranked.length) return `where "${shown}": nothing matches. Sections: ${game.sections.map((s) => s.id).join(", ")}.`;
  const names = (set) => set.size > 0 && [...set].every((t) => qs.has(t));
  const hit = ranked.find((r) => names(r.x.titleWords) || names(r.x.idWords));
  const best = hit || ranked[0];
  const isCheck = best.x.section < 0;
  let head;
  let where;
  if (hit || isCheck) {
    head = `update ${best.x.addr}`;
    if (isCheck) {
      const stage = best.x.addr.split("/")[1];
      const list = game.checks[stage];
      where = `stage: ${stageName(stage)} (${doneOf(list)}/${list.length} checks done)`;
    }
  } else {
    const sec = game.sections[best.x.section];
    head = `add blockout/${sec.id}/${slugFor(raw, new Set(sec.items.map((i) => i.id)))}`;
  }
  if (!where) {
    const sec = game.sections[best.x.section];
    const drafts = sec.items.filter((i) => i.status === "draft").length;
    where = `section: ${sec.title} (${plural(sec.items.length, "item")}, ${drafts} draft)`;
  }
  // The neighbours: the top entries, except the slot itself when it is an update (an add keeps the top entry as a neighbour).
  const near = ranked.filter((r) => r !== (hit || (isCheck ? best : null))).slice(0, 3).map((r) => `${r.x.addr} "${clip(r.x.title, 24)}" [${r.x.status}]`);
  const lines = [`where "${shown}": ${head}`, where];
  if (near.length) lines.push(`near: ${near.join("; ")}`);
  return clip(lines.join("\n"), 580);
}

/** The short starting context for a project's own PM: name, stage, pitch line, item counts, check progress, the tools. */
function briefOf(game) {
  const promise = game.sections[0].items.find((i) => i.id === "promise");
  const pitch = promise && promise.text ? clip(promise.text.replace(/\s+/g, " "), 160) : "not written yet";
  return [
    `Game "${clip(game.name, 80)}" (${game.id}). Stage: ${game.stage}${READY.includes(game.stage) ? "" : " (not built yet)"}.`,
    `Idea: ${pitch}`,
    `Sections (items): ${game.sections.map((s) => `${s.id} ${s.items.length}`).join(", ")}`,
    `Checks (done/total): ${STAGES.map((s) => `${s} ${doneOf(game.checks[s])}/${game.checks[s].length}`).join(", ")}`,
    "Addresses look like blockout/<section>/<item> or checks/<stage>/<check>. Tools: game_where (find where a new thing goes), game_get (read one address), game_set (add or change one), game_tell and game_inbox (messages with the main PM).",
    "Don't ask for the whole doc. Find the address first.",
  ].join("\n");
}

/**
 * The project store, in <dir> (the games folder, <home>/studio/games). onChange({ game, rev, list, msg }) is called after each
 * change: list is true when the project list changed (a project added, renamed, moved, selected or removed), and msg is the
 * number of a new message.
 */
export function createGameStore({ dir, now = () => new Date(), onChange = () => {} }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cache = new Map();
  const idxCache = new Map();
  const gamePath = (id) => path.join(dir, id);
  const gameFile = (id) => path.join(gamePath(id), "game.json");
  const msgFile = (id) => path.join(gamePath(id), "messages.jsonl");
  const currentFile = path.join(dir, "current.json");

  function writeAtomic(file, text) {
    fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  function save(g) {
    fs.mkdirSync(gamePath(g.id), { recursive: true, mode: 0o700 });
    writeAtomic(gameFile(g.id), `${JSON.stringify(g, null, 2)}\n`);
    cache.set(g.id, g);
  }

  /** The ids of the game folders on disk, sorted. */
  function ids() {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return names.filter((n) => GAME_ID.test(n) && fs.existsSync(gameFile(n))).sort();
  }

  /** One game by id, or null. A bad id is null too, so no path outside the folder is ever read. */
  function load(id) {
    if (!GAME_ID.test(String(id || ""))) return null;
    if (cache.has(id)) return cache.get(id);
    try {
      const g = JSON.parse(fs.readFileSync(gameFile(id), "utf8"));
      cache.set(id, g);
      return g;
    } catch {
      return null;
    }
  }

  function names(games) {
    return games.slice(0, LIMITS.nameList).map((g) => `${g.id} (${g.name})`).join(", ") || "none yet";
  }

  function mustGame(id) {
    const g = load(id);
    if (!g) throw fail(404, `No game "${id}". Games: ${names(ids().map(load).filter(Boolean))}.`);
    return g;
  }

  /** Runs fn on a copy of the game, bumps its rev, saves it and tells the bus. fn returns the reply object. */
  function change(id, fn, { list = false } = {}) {
    const g = structuredClone(mustGame(id));
    const out = fn(g);
    g.rev += 1;
    g.updated = now().toISOString();
    save(g);
    idxCache.delete(id);
    onChange({ game: id, rev: g.rev, list });
    return { ...out, rev: g.rev };
  }

  function list() {
    return ids().map(load).filter(Boolean)
      .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id.localeCompare(b.id)))
      .map(summaryOf);
  }

  function current() {
    try {
      const { id } = JSON.parse(fs.readFileSync(currentFile, "utf8"));
      return load(id) ? id : null;
    } catch {
      return null;
    }
  }

  /** The game a tool means: the one named (id or name, ignoring case), else the selected one, else the only one. */
  function resolve(ref) {
    const all = ids().map(load).filter(Boolean);
    const r = String(ref || "").trim();
    if (r) {
      const g = all.find((x) => x.id === r) || all.find((x) => x.name.toLowerCase() === r.toLowerCase());
      if (!g) throw fail(404, `No game "${r}". Games: ${names(all)}.`);
      return g;
    }
    const cur = current();
    if (cur) return load(cur);
    if (all.length === 1) return all[0];
    if (!all.length) throw fail(404, "There are no game projects yet. Start one with game_new.");
    throw fail(400, `Name a game: ${names(all)}.`);
  }

  function create(name) {
    const title = clean(name, LIMITS.title, "The name");
    if (!title) throw fail(400, "A game needs a name.");
    if (ids().length >= LIMITS.games) throw fail(400, `There are ${LIMITS.games} game projects already. Remove one first.`);
    const slug = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30).replace(/-+$/, "") || "game";
    let id = `g-${slug}`;
    for (let n = 2; fs.existsSync(gamePath(id)); n += 1) id = `g-${slug}-${n}`;
    const at = now().toISOString();
    const g = {
      id, name: title, stage: "blockout", rev: 1, created: at, updated: at,
      pm: { key: `gpm:${id}`, state: "none" },
      engine: null,
      backends: {},
      sections: templateSections(),
      checks: templateChecks(),
    };
    save(g);
    writeAtomic(currentFile, `${JSON.stringify({ id })}\n`);
    onChange({ game: id, rev: 1, list: true });
    return g;
  }

  function setCurrent(id) {
    if (id !== null && id !== undefined && id !== "") mustGame(id);
    const next = id || null;
    writeAtomic(currentFile, `${JSON.stringify({ id: next })}\n`);
    if (next) onChange({ game: next, rev: load(next).rev, list: true });
    return next;
  }

  function rename(id, name) {
    const title = clean(name, LIMITS.title, "The name");
    if (!title) throw fail(400, "A game needs a name.");
    return change(id, (g) => {
      g.name = title;
      return { ok: true, name: title };
    }, { list: true });
  }

  function setStage(id, stage) {
    if (!STAGES.includes(stage)) throw fail(400, `Stage must be one of ${STAGES.join(", ")}.`);
    return change(id, (g) => {
      g.stage = stage;
      return { ok: true, stage };
    }, { list: true });
  }

  /** Adds or updates the item at a blockout address: title, text (or append), status. Creates the item when it is not there. */
  function setItem(id, addr, args) {
    if (!addr.section || !addr.item) throw fail(400, "set needs an item address: blockout/<section>/<item>, like blockout/enemies/roster, or a check: checks/<stage>/<check>.");
    const title = clean(args.title, LIMITS.title, "A title");
    const text = clean(args.text, LIMITS.text, "Text");
    const st = status(args.status);
    return change(id, (g) => {
      const sec = findSection(g, addr.section);
      const address = `blockout/${sec.id}/${addr.item}`;
      const found = sec.items.find((i) => i.id === addr.item);
      if (!found) {
        if (sec.items.length >= LIMITS.items) throw fail(400, `${sec.id} has ${LIMITS.items} items already.`);
        const body = text || "";
        sec.items.push({ id: addr.item, title: title || titleOf(addr.item), text: body, status: st || (body ? "draft" : "todo"), hint: "" });
        return { ok: true, address, created: true };
      }
      if (title === undefined && text === undefined && st === undefined) throw fail(400, "Nothing to change: give title, text, status or append.");
      if (title === "") throw fail(400, "A title cannot be empty.");
      if (title !== undefined) found.title = title;
      if (text !== undefined) {
        const joined = args.append && found.text ? `${found.text}\n${text}` : text;
        if (joined.length > LIMITS.text) throw fail(400, `The text would be ${joined.length} characters; the most is ${LIMITS.text}. Shorten it or replace it.`);
        found.text = joined;
      }
      // Text on a todo item makes it a draft, unless a status is given.
      if (st !== undefined) found.status = st;
      else if (found.text && found.status === "todo") found.status = "draft";
      return { ok: true, address, created: false };
    });
  }

  /** Sets the status (todo or done) and the evidence text of a stage check. Checks are fixed: no new ones, no removals, no titles. */
  function setCheck(id, addr, args) {
    if (!addr.section || !addr.item) throw fail(400, "set needs a check address: checks/<stage>/<check>.");
    if (args.title !== undefined && args.title !== null) throw fail(400, "Checks keep their titles. Set status (todo or done) and text.");
    const st = status(args.status);
    if (st === "draft") throw fail(400, "A check is todo or done.");
    const text = clean(args.text, LIMITS.text, "Text");
    if (st === undefined && text === undefined) throw fail(400, "Nothing to change: give status or text.");
    return change(id, (g) => {
      const c = findCheck(g, addr.section, addr.item);
      if (st !== undefined) c.status = st;
      if (text !== undefined) {
        const joined = args.append && c.text ? `${c.text}\n${text}` : text;
        if (joined.length > LIMITS.text) throw fail(400, `The text would be ${joined.length} characters; the most is ${LIMITS.text}.`);
        c.text = joined;
      }
      return { ok: true, address: `checks/${addr.section}/${addr.item}`, created: false };
    });
  }

  /** Adds or updates one address: a blockout item, or a stage check (setCheck). */
  function set(id, args = {}) {
    const addr = parseAddress(args.address);
    if (addr.root === ROOT_CHECKS) return setCheck(id, addr, args);
    return setItem(id, addr, args);
  }

  /** Removes one item (a section, the doc and a check cannot be removed). */
  function remove(id, address) {
    const addr = parseAddress(address);
    if (addr.root === ROOT_CHECKS) throw fail(400, "Checks are fixed; set their status instead.");
    if (!addr.section || !addr.item) throw fail(400, "remove needs an item address: blockout/<section>/<item>.");
    return change(id, (g) => {
      const sec = findSection(g, addr.section);
      const at = sec.items.findIndex((i) => i.id === addr.item);
      if (at < 0) findItem(sec, addr.item);
      sec.items.splice(at, 1);
      return { ok: true, address: `blockout/${sec.id}/${addr.item}` };
    });
  }

  /** One address read as text. The doc gives its section index; a section its item lines; an item its text (capped). Checks: readChecks. */
  function read(id, address) {
    const g = mustGame(id);
    const addr = parseAddress(address);
    if (addr.root === ROOT_CHECKS) return readChecks(g, addr);
    if (!addr.section) {
      return [`blockout: ${g.name} (${g.sections.length} sections; game_get a section for its items)`,
        ...g.sections.map((s) => `${s.id} ${s.title} (${plural(s.items.length, "item")}, ${s.items.filter((i) => i.status === "draft").length} draft)`)].join("\n");
    }
    const sec = findSection(g, addr.section);
    if (!addr.item) {
      return [`blockout/${sec.id} ${sec.title}`, ...sec.items.map((i) => `${i.id} [${i.status}] ${i.title}`)].join("\n");
    }
    const it = findItem(sec, addr.item);
    const head = `blockout/${sec.id}/${it.id} [${it.status}] ${it.title}`;
    if (!it.text) return `${head}\n(no text yet)${it.hint ? ` Hint: ${it.hint}` : ""}`;
    const body = it.text.length > LIMITS.read ? `${it.text.slice(0, LIMITS.read)}\n...(${it.text.length} characters; the first ${LIMITS.read} shown)` : it.text;
    return `${head}\n${body}`;
  }

  /** Checks as text: checks (each stage's progress), checks/<stage> (id, status, title; no text), checks/<stage>/<check> (its text). */
  function readChecks(g, addr) {
    if (!addr.section) {
      return ["checks: the checks for each stage (game_get checks/<stage> for its list)", ...STAGES.map((s) => `${s} ${doneOf(g.checks[s])}/${g.checks[s].length} done`)].join("\n");
    }
    const list = g.checks[addr.section];
    if (!addr.item) {
      return [`checks/${addr.section} ${stageName(addr.section)} checks (${doneOf(list)}/${list.length} done)`,
        ...list.map((c) => `${c.id} [${c.status}] ${c.title}`)].join("\n");
    }
    const c = findCheck(g, addr.section, addr.item);
    const head = `checks/${addr.section}/${c.id} [${c.status}] ${c.title}`;
    if (!c.text) return `${head}\n(no evidence yet)`;
    return `${head}\n${c.text.length > LIMITS.read ? `${c.text.slice(0, LIMITS.read)}\n...` : c.text}`;
  }

  /** Where a new or existing thing goes, as text (whereText). The index is rebuilt only when the game's rev moved. */
  function where(id, query) {
    const g = mustGame(id);
    const hit = idxCache.get(id);
    const idx = hit && hit.rev === g.rev ? hit.idx : indexOf(g);
    idxCache.set(id, { rev: g.rev, idx });
    return whereText(g, idx, query);
  }

  function brief(id) {
    return briefOf(mustGame(id));
  }

  /** Appends a message to the project's log. from is "main" (the main PM) or "project" (the project's own PM). */
  function message(id, { from, text: body } = {}) {
    const g = mustGame(id);
    if (from !== "main" && from !== "project") throw fail(400, 'from must be "main" or "project".');
    const text = clean(body, LIMITS.message, "A message");
    if (!text) throw fail(400, "A message needs text.");
    const all = readAll(id);
    const n = all.length ? all[all.length - 1].n + 1 : 1;
    fs.appendFileSync(msgFile(id), `${JSON.stringify({ n, from, ts: now().toISOString(), text })}\n`, { mode: 0o600 });
    onChange({ game: id, rev: g.rev, list: false, msg: n });
    return { ok: true, n };
  }

  function readAll(id) {
    let lines = [];
    try {
      lines = fs.readFileSync(msgFile(id), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
    return lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  /** The newest n messages (default 5, at most the last 200 kept). */
  function messages(id, n = 5) {
    mustGame(id);
    const want = Math.min(Math.max(Number(n) || 5, 1), LIMITS.msgKeep);
    return readAll(id).slice(-want);
  }

  return {
    dir, list, current, setCurrent, resolve, get: (id) => mustGame(id), create, rename, setStage,
    set, remove, read, where, brief, message, messages,
  };
}
