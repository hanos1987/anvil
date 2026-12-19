'use strict';
// Anvil renderer: the tree of shared docs, as plain rules with no page and no server. A doc has one parent at most (a
// top-level doc has none), and any doc may be a parent. The levels count from the top: a top-level doc is level 1, its
// sub-page level 2, and so on down to MAX_LEVELS (4). The rules take the list of docs ({ id, parent, created }, as the server
// lists them) and return ids, so they can be tested without a browser. docs.js wraps them for the app (A.docs.depthOf and the
// rest), and the pages row, the tabs and the Move to... dialog use those. Every walk is guarded, so a loop in the data (which
// the server does not allow) cannot hang the app.
(function (root) {
  const MAX_LEVELS = 4;   // the deepest level a doc may be at

  // The docs by id, as a Map (a doc missing from the list is not in it).
  function indexOf(docs) {
    return new Map((docs || []).map((d) => [d.id, d]));
  }

  // The children of each doc, by parent id, oldest first: by created, then by id, so the order does not depend on the list's
  // order (the list is newest first). A doc with no created value (an old doc) sorts first as ''.
  function childMap(docs) {
    const kids = new Map();
    for (const d of docs || []) {
      if (!d.parent) continue;
      if (!kids.has(d.parent)) kids.set(d.parent, []);
      kids.get(d.parent).push(d);
    }
    for (const list of kids.values()) {
      list.sort((a, b) => {
        const ca = a.created || '';
        const cb = b.created || '';
        if (ca !== cb) return ca < cb ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    }
    return kids;
  }

  // The path from the top-level doc down to id, as ids: [top, ..., id]. An id not in the list gives []. A loop stops the walk.
  function ancestorsOf(docs, id) {
    const byId = indexOf(docs);
    const chain = [];
    const seen = new Set();
    let cur = id;
    while (byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      chain.unshift(cur);
      cur = byId.get(cur).parent || null;
    }
    return chain;
  }

  // The level of a doc: the number of docs on its path, so a top-level doc is 1 and a doc not in the list is 0.
  function depthOf(docs, id) {
    return ancestorsOf(docs, id).length;
  }

  // The top-level doc a doc belongs to (the doc itself when it is top-level, or when it is not in the list).
  function topOf(docs, id) {
    return ancestorsOf(docs, id)[0] || id;
  }

  // The direct children of a doc, as ids, oldest first.
  function childrenOf(docs, id) {
    return (childMap(docs).get(id) || []).map((d) => d.id);
  }

  // How many levels a doc has below it: 0 for a doc with no sub-pages, 1 when it has children only, and so on.
  function heightOf(docs, id) {
    const kids = childMap(docs);
    const path = new Set();   // the docs on the walk now, so a loop ends
    const walk = (cur) => {
      if (path.has(cur)) return 0;
      path.add(cur);
      let best = 0;
      for (const c of kids.get(cur) || []) best = Math.max(best, 1 + walk(c.id));
      path.delete(cur);
      return best;
    };
    return walk(id);
  }

  // Every doc below a doc, as ids: the children, their children, and so on, level by level (the doc itself is not in it).
  function descendantsOf(docs, id) {
    const kids = childMap(docs);
    const out = [];
    const seen = new Set([id]);
    const queue = [id];
    for (let i = 0; i < queue.length; i += 1) {
      for (const c of kids.get(queue[i]) || []) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        out.push(c.id);
        queue.push(c.id);
      }
    }
    return out;
  }

  // True when pageId is rootId itself or a doc below it.
  function isUnder(docs, pageId, rootId) {
    return pageId === rootId || ancestorsOf(docs, pageId).includes(rootId);
  }

  // True when a doc may take a sub-page: its level is below MAX_LEVELS.
  function canAddChild(docs, id) {
    return depthOf(docs, id) > 0 && depthOf(docs, id) < MAX_LEVELS;
  }

  // Why a doc cannot move under a target (a doc id, or null for the top level), or null when it can. 'itself' means the target
  // is the moved doc or one of its sub-pages (a cycle); 'depth' means the moved doc with its sub-pages would reach past
  // MAX_LEVELS under the target. The top level is always allowed (a valid tree never goes past MAX_LEVELS there).
  function moveProblem(docs, movedId, targetId) {
    if (!targetId) return null;
    if (isUnder(docs, targetId, movedId)) return 'itself';
    if (depthOf(docs, targetId) + 1 + heightOf(docs, movedId) > MAX_LEVELS) return 'depth';
    return null;
  }

  const api = { MAX_LEVELS, ancestorsOf, depthOf, topOf, childrenOf, heightOf, descendantsOf, isUnder, canAddChild, moveProblem };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AnvilDocTree = api;
})(typeof window !== 'undefined' ? window : globalThis);
