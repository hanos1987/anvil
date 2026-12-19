'use strict';
// The stylesheet for the shared doc editor, as one string. entry.js puts it into the page once when the editor is
// created, and the UI can also read it as AnvilDocEditor.css. Nothing here is wider than its box: pictures shrink, tables
// scroll inside their own wrapper, and long words wrap.

const CSS = `
.ProseMirror { outline: none; min-width: 0; max-width: 100%; overflow-wrap: anywhere; word-break: normal; }
.ProseMirror > * + * { margin-top: 0.6em; }
.ProseMirror h1 { font-size: 1.6em; margin: 0.8em 0 0.3em; }
.ProseMirror h2 { font-size: 1.3em; margin: 0.8em 0 0.3em; }
.ProseMirror h3 { font-size: 1.1em; margin: 0.6em 0 0.2em; }
.ProseMirror ul, .ProseMirror ol { padding-left: 1.5em; }
.ProseMirror ul[data-type="taskList"] { list-style: none; padding-left: 0; }
.ProseMirror ul[data-type="taskList"] > li { display: flex; align-items: flex-start; gap: 0.5em; }
/* The box sits in a band exactly one line tall, centred, so it lines up with the first line of the text however many
   lines the item wraps to. The band uses the text's own line height (1lh; 1.55em is the fallback). */
.ProseMirror ul[data-type="taskList"] > li > label { flex: 0 0 auto; display: flex; align-items: center; height: 1.55em; height: 1lh; margin: 0; }
.ProseMirror ul[data-type="taskList"] > li > label input { flex: none; margin: 0; }
.ProseMirror ul[data-type="taskList"] > li > div { min-width: 0; flex: 1 1 auto; }
.ProseMirror ul[data-type="taskList"] > li > div > * { margin: 0; }
.ProseMirror ul[data-type="taskList"] > li > div > * + * { margin-top: 0.4em; }
.ProseMirror blockquote { border-left: 3px solid #c9ccd2; margin-left: 0; padding-left: 0.9em; color: #4a4f57; }
.ProseMirror pre, .ProseMirror code { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.92em; }
.ProseMirror pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f3f4f6; border-radius: 6px; padding: 0.6em 0.8em; }
.ProseMirror code { background: #f3f4f6; border-radius: 3px; padding: 0 0.2em; }
.ProseMirror hr { border: 0; border-top: 1px solid #c9ccd2; margin: 1em 0; }
.ProseMirror mark[data-color] { border-radius: 3px; padding: 0 0.1em; color: inherit; }
.ProseMirror span.doc-comment { border-bottom: 1px dotted rgba(232, 147, 15, 0.9); }
.ProseMirror span.doc-comment.doc-comment-resolved { border-bottom-color: #9aa0a8; }
.ProseMirror span.doc-dot { position: relative; display: inline-block; width: 0.6em; height: 0.6em; margin: 0 0.16em 0 0.06em; border-radius: 50%; background: #e8930f; box-shadow: 0 0 0 2px rgba(232, 147, 15, 0.25); vertical-align: 0.12em; cursor: pointer; user-select: none; }
.ProseMirror span.doc-dot.pm { background: #2d8fb0; box-shadow: 0 0 0 2px rgba(45, 143, 176, 0.25); }
.ProseMirror span.doc-dot.resolved { background: #9aa0a8; box-shadow: none; }
.ProseMirror span.doc-dot.orphan { background: #fff; border: 2px solid #e8930f; box-sizing: border-box; }
.ProseMirror span.doc-dot::after { content: ""; position: absolute; left: -0.9em; top: -0.9em; right: -0.9em; bottom: -0.9em; }
.ProseMirror span.doc-dot:focus-visible { outline: 2px solid #1a1d22; outline-offset: 2px; }
.ProseMirror p.is-editor-empty:first-child::before { content: attr(data-placeholder); float: left; height: 0; color: #9aa0a8; pointer-events: none; }
.ProseMirror .tableWrapper { overflow-x: auto; max-width: 100%; margin: 0.6em 0; }
.ProseMirror table { border-collapse: collapse; table-layout: fixed; width: 100%; }
.ProseMirror th, .ProseMirror td { border: 1px solid #c9ccd2; padding: 0.35em 0.5em; vertical-align: top; min-width: 2.5em; overflow-wrap: anywhere; }
.ProseMirror th { background: #f3f4f6; text-align: left; }
.ProseMirror .selectedCell { background: #e6f0fb; }
.ProseMirror figure.doc-img { display: block; max-width: 100%; margin: 0.6em 0; min-width: 0; }
.ProseMirror figure.doc-img.ProseMirror-selectednode .doc-img-frame { outline: 2px solid #2d8fb0; outline-offset: 2px; }
.doc-img-frame { position: relative; display: block; width: fit-content; max-width: 100%; min-width: 0; }
.doc-img img { display: block; max-width: 100%; height: auto; min-width: 0; }
.doc-img.doc-img-missing .doc-img-frame { min-width: 160px; min-height: 60px; border: 1px dashed #9aa0a8; }
.doc-strokes { position: absolute; left: 0; top: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible; }
.doc-img.drawing .doc-strokes { pointer-events: auto; touch-action: none; cursor: crosshair; }
.doc-img.drawing .doc-img-frame { outline: 2px dashed #2d8fb0; outline-offset: 2px; }
/* The open button: a small corner target on the picture. Hidden until the picture is hovered, focused or selected (always on
   touch screens). It has no pointer events while hidden, so the picture's own click is not blocked. */
.doc-img-open { position: absolute; top: 6px; right: 6px; z-index: 2; display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; min-width: 28px; min-height: 28px; padding: 0; border: 1px solid rgba(255, 255, 255, 0.85); border-radius: 6px; background: rgba(26, 29, 34, 0.72); color: #fff; cursor: pointer; opacity: 0; pointer-events: none; transition: opacity 0.12s; }
.doc-img-frame:hover .doc-img-open, .doc-img:focus-within .doc-img-open, .ProseMirror figure.doc-img.ProseMirror-selectednode .doc-img-open { opacity: 1; pointer-events: auto; }
.doc-img-open svg { display: block; }
.doc-img-open:focus-visible { outline: 2px solid #2d8fb0; outline-offset: 2px; }
.doc-img.drawing .doc-img-open, .doc-img.doc-img-missing .doc-img-open { display: none; }
@media (hover: none) { .doc-img-open { width: 36px; height: 36px; min-width: 36px; min-height: 36px; opacity: 1; pointer-events: auto; } }
.doc-draw-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; max-width: 100%; min-width: 0; }
.doc-draw-bar[hidden] { display: none; }
.doc-draw-bar button { font: inherit; font-size: 13px; min-height: 30px; min-width: 30px; padding: 2px 9px; border: 1px solid #9aa0a8; border-radius: 6px; background: #fff; color: #1a1d22; cursor: pointer; }
.doc-draw-bar button[aria-pressed="true"] { border-color: #2d8fb0; box-shadow: inset 0 0 0 1px #2d8fb0; }
.doc-draw-bar button[data-color] { width: 24px; min-width: 24px; height: 24px; min-height: 24px; padding: 0; border-radius: 50%; }
.doc-draw-bar button[data-color][aria-pressed="true"] { box-shadow: 0 0 0 2px #fff, 0 0 0 4px #2d8fb0; }
.doc-draw-width { width: 110px; max-width: 100%; min-height: 30px; margin: 0; cursor: pointer; accent-color: #2d8fb0; }
/* The comment marks on a picture: the dots sit in its top-left corner, the pins are numbered markers on it at their spot, and
   the Comment and Pin tools sit in its bottom-left corner (shown on hover, focus or selection; always on a touch screen). */
.doc-pic-dots { position: absolute; top: 6px; left: 6px; z-index: 3; display: flex; flex-wrap: wrap; gap: 4px; max-width: calc(100% - 12px); }
.ProseMirror .doc-pic-dots span.doc-dot { box-shadow: 0 0 0 2px #fff; }
.doc-pic-pins { position: absolute; left: 0; top: 0; width: 100%; height: 100%; z-index: 3; pointer-events: none; }
.doc-video .doc-pic-pins { clip-path: inset(0 0 48px 0); }
.ProseMirror span.doc-pin { position: absolute; z-index: 4; box-sizing: border-box; display: flex; align-items: center; justify-content: center; width: 24px; height: 24px; margin: -12px 0 0 -12px; padding: 0; border: 2px solid #fff; border-radius: 50%; background: #e8930f; color: #fff; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4); font: 700 12px/1 system-ui, sans-serif; cursor: pointer; user-select: none; pointer-events: auto; }
.ProseMirror span.doc-pin.pm { background: #2d8fb0; }
.ProseMirror span.doc-pin.resolved { background: #9aa0a8; opacity: 0.6; }
.ProseMirror span.doc-pin.open { box-shadow: 0 0 0 4px rgba(232, 147, 15, 0.35), 0 1px 4px rgba(0, 0, 0, 0.4); }
.ProseMirror span.doc-pin::after { content: ""; position: absolute; left: -10px; top: -10px; right: -10px; bottom: -10px; }
.ProseMirror span.doc-pin:focus-visible { outline: 2px solid #1a1d22; outline-offset: 2px; }
.doc-pic-tools { position: absolute; left: 6px; bottom: 6px; z-index: 3; display: flex; gap: 6px; opacity: 0; pointer-events: none; transition: opacity 0.12s; }
.doc-img-frame:hover .doc-pic-tools, .doc-img:focus-within .doc-pic-tools, .doc-img.pinning .doc-pic-tools,
.ProseMirror figure.doc-img.ProseMirror-selectednode .doc-pic-tools { opacity: 1; pointer-events: auto; }
.doc-img.drawing .doc-pic-tools, .doc-img.drawing .doc-pic-dots, .doc-img.drawing .doc-pic-pins, .doc-img.doc-img-missing .doc-pic-tools { display: none; }
.doc-pic-tool { min-height: 28px; min-width: 28px; padding: 0 8px; border: 1px solid rgba(255, 255, 255, 0.85); border-radius: 6px; background: rgba(26, 29, 34, 0.72); color: #fff; font: 600 12px/1 system-ui, sans-serif; cursor: pointer; }
.doc-pic-tool[aria-pressed="true"] { background: #2d8fb0; border-color: #fff; }
.doc-pic-tool:focus-visible { outline: 2px solid #2d8fb0; outline-offset: 2px; }
.doc-img.pinning .doc-img-frame, .doc-video.pinning .doc-video-player { cursor: crosshair; }
.doc-video-bar .doc-pic-tool { min-height: 30px; padding: 2px 9px; border: 1px solid #9aa0a8; background: #fff; color: #1a1d22; font-size: 13px; font-weight: 500; }
.doc-video-bar .doc-pic-tool[aria-pressed="true"] { background: #2d8fb0; border-color: #2d8fb0; color: #fff; }
@media (hover: none) {
  .doc-pic-tools { opacity: 1; pointer-events: auto; }
  .doc-pic-tool { min-width: 44px; min-height: 44px; }
  .doc-video-bar .doc-pic-tool { min-height: 44px; }
  .ProseMirror span.doc-pin { width: 28px; height: 28px; margin: -14px 0 0 -14px; }
  .ProseMirror span.doc-pin::after { left: -8px; top: -8px; right: -8px; bottom: -8px; }
}
`;

module.exports = { CSS };
