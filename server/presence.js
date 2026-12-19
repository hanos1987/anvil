'use strict';
// The owner's current view, as the last device that reported it says: a doc (or one of its sub-pages), the Project Manager tab,
// an agent, a website, a project's PM tab (ppm, project PM pilot), or a Studio mode (studio: Doc, Web, Image, 3D, App, CAD or Game Studio). Every device reports its view (POST /api/view), so the
// device the owner is using wins: only the latest report counts. The voice decision reads chatKeyOfView, which has no age limit.
// docId() (the view header and the PM tag on pictures) expires a doc view after DOC_VIEW_MS. Kept in memory: a restart
// drops it; the next report sets it.
const { PROJECT_PM_PREFIX } = require('./chat-owner');

// A doc view older than this no longer counts: the owner has most likely moved on without the page telling us.
const DOC_VIEW_MS = 30 * 60 * 1000;
const KINDS = ['doc', 'pm', 'agent', 'web', 'ppm', 'studio'];
// The Studio modes (app/renderer/studio.js); Home is the tabs, so it is never a studio view.
// 'views' is the live Iteration Viewer (app/renderer/iterations.js): it has no PM chat beside it.
const STUDIO_MODES = ['doc', 'web', 'image', '3d', 'app', 'cad', 'views', 'game'];
// The most of a studio view's pointed element that is kept (its short description, like <h1.title> "Hello").
const SELECTED_MAX = 160;

/** A refusal with status 400, as the other modules give. */
function refuse(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Build the presence module. ctx.docs (optional) is checked for a doc's id when it has hasDoc, so a report about a doc that
 * is gone is refused. The latest report is { kind, at, docId? }, with docId only for a doc view, and { kind, at, project }
   for a project PM view, and { kind: 'studio', mode, at, selected? } for a Studio mode.
 */
function create(ctx) {
  let latest = null;

  /**
   * Keeps a device's report of the owner's view. view is { kind, docId? , project? }: kind is one of doc, pm, agent, web or ppm. A
   * docId is kept only for a doc view, and must then be the id of a doc that exists. A ppm view needs a project (a name,
   * trimmed). A studio view needs a mode (one of STUDIO_MODES); its selected (optional) is a string of at most SELECTED_MAX
   * characters on one line. meta.at (optional, ms since 1970) is when the view was reported; it defaults to now. A bad view is refused
   * with status 400 and the last report is kept.
   */
  function set(view, meta = {}) {
    if (!view || typeof view !== 'object' || Array.isArray(view)) throw refuse('view must be an object');
    if (!KINDS.includes(view.kind)) throw refuse(`kind must be one of ${KINDS.join(', ')}`);
    const at = meta && Number.isFinite(meta.at) ? meta.at : Date.now();
    if (view.kind === 'ppm') {
      if (typeof view.project !== 'string' || view.project.trim() === '') throw refuse('a project PM view needs a project');
      latest = { kind: 'ppm', project: view.project.trim(), at };
      return;
    }
    if (view.kind === 'studio') {
      if (!STUDIO_MODES.includes(view.mode)) throw refuse(`a studio view needs a mode: one of ${STUDIO_MODES.join(', ')}`);
      const out = { kind: 'studio', mode: view.mode, at };
      if (view.selected !== undefined && view.selected !== null) {
        if (typeof view.selected !== 'string' || view.selected.length > SELECTED_MAX || /[\r\n]/.test(view.selected)) throw refuse('selected must be one short line');
        if (view.selected.trim()) out.selected = view.selected.trim();
      }
      latest = out;
      return;
    }
    if (view.kind !== 'doc') {
      latest = { kind: view.kind, at };
      return;
    }
    if (typeof view.docId !== 'string' || view.docId === '') throw refuse('a doc view needs a docId');
    if (ctx.docs && typeof ctx.docs.hasDoc === 'function' && !ctx.docs.hasDoc(view.docId)) throw refuse('no such doc');
    latest = { kind: 'doc', docId: view.docId, at };
  }

  /**
   * The doc the owner has open, when the latest report is a doc view that is less than DOC_VIEW_MS old. Null for any other view,
   * for a stale one, and before any report.
   */
  function docId() {
    if (!latest || latest.kind !== 'doc') return null;
    if (Date.now() - latest.at > DOC_VIEW_MS) return null;
    return latest.docId;
  }

  /**
   * The chat key of the owner's view (see server/chat-owner.js): the doc id of the latest doc view, however old (no age limit,
   * unlike docId()), "ppm:<project>" for the latest project PM view, else null (the PM tab, an agent, a website, or no
   * report yet).
   */
  function chatKeyOfView() {
    if (!latest) return null;
    if (latest.kind === 'doc') return latest.docId;
    if (latest.kind === 'ppm') return PROJECT_PM_PREFIX + latest.project;
    return null;
  }

  /**
   * A copy of the latest report: { kind, at }, plus docId for a doc view and project for a project PM view. Null before any
   * report (mode, and selected when there is one, for a studio view). Unlike docId(), it does not expire a doc view.
   */
  function latestView() {
    return latest ? { ...latest } : null;
  }

  return { set, docId, chatKeyOfView, latestView };
}

module.exports = { create, DOC_VIEW_MS, STUDIO_MODES };
