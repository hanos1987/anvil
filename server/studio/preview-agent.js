// Ported from Anvil Studio v0.17.0 (public/preview-agent.js, MIT, see LICENSE here). The server reads this file as text and
// puts it at the end of the preview page (server/studio/routes.mjs); it is never loaded by Anvil's own page.
// Runs inside the Web mode preview only. Turns clicks into "pointing",
// handles the text tool and asset drops, and talks to the studio window.
(() => {
  const ID = "data-anvil-id";
  let tool = "select";
  let selected = null;

  const css = document.createElement("style");
  css.setAttribute("data-anvil-agent", "");
  css.textContent = `
    .__anvil_hover { outline: 2px solid #ff7a1a !important; outline-offset: 1px; cursor: crosshair !important; }
    .__anvil_text_hover { outline: 2px dashed #ffb21a !important; cursor: text !important; }
    .__anvil_sel { outline: 2px solid #2f7cff !important; outline-offset: 2px; }
    .__anvil_drop { outline: 3px dashed #19b36b !important; outline-offset: 2px; }
    [contenteditable="true"] { outline: 2px solid #ffb21a !important; background: rgba(255, 178, 26, 0.08); }
  `;
  document.head.appendChild(css);

  const post = (msg) => parent.postMessage({ source: "anvil-preview", ...msg }, "*");
  const target = (node) => (node && node.closest ? node.closest(`[${ID}]`) : null);
  const clearClass = (cls) => document.querySelectorAll("." + cls).forEach((el) => el.classList.remove(cls));

  function markSelected() {
    clearClass("__anvil_sel");
    if (!selected) return;
    const el = document.querySelector(`[${ID}="${selected}"]`);
    if (el && el !== document.body) el.classList.add("__anvil_sel");
  }

  window.addEventListener("message", (e) => {
    const m = e.data || {};
    if (m.source !== "anvil-studio") return;
    if (m.type === "tool") {
      tool = m.tool;
      clearClass("__anvil_hover");
      clearClass("__anvil_text_hover");
    }
    if (m.type === "select") {
      selected = m.id;
      markSelected();
      if (m.scroll) document.querySelector(`[${ID}="${m.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    // Anvil: the parent can't read this frame's scroll spot (the frame has its own origin), so it keeps the last one it
    // was told (see "scroll" below) and hands it back after a reload.
    if (m.type === "scrollTo" && Number.isFinite(m.y)) window.scrollTo(0, m.y);
  });

  // Anvil: tell the parent where the page is scrolled, a few times a second at most.
  let scrollTimer = null;
  window.addEventListener("scroll", () => {
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      post({ type: "scroll", y: Math.round(window.scrollY) });
    }, 200);
  });

  document.addEventListener("mouseover", (e) => {
    if (tool === "interact") return;
    const el = target(e.target);
    clearClass("__anvil_hover");
    clearClass("__anvil_text_hover");
    if (!el || el === document.body) return;
    el.classList.add(tool === "text" ? "__anvil_text_hover" : "__anvil_hover");
  });

  document.addEventListener(
    "click",
    (e) => {
      if (tool === "interact") return;
      const el = target(e.target);
      if (el && el.getAttribute("contenteditable") === "true") return; // typing in it
      e.preventDefault();
      e.stopPropagation();
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const id = el.getAttribute(ID);
      if (tool === "select") {
        selected = id;
        markSelected();
        post({ type: "pick", id, x: e.clientX - rect.left, y: e.clientY - rect.top, rect: { width: rect.width, height: rect.height } });
        return;
      }
      if (tool === "text") {
        if (el.children.length) {
          post({ type: "notice", text: "That element holds other elements. Click a single piece of text, or ask the PM." });
          return;
        }
        const before = el.textContent;
        el.setAttribute("contenteditable", "true");
        el.classList.remove("__anvil_text_hover");
        el.focus();
        const done = () => {
          el.removeEventListener("blur", done);
          el.removeEventListener("keydown", onKey);
          el.removeAttribute("contenteditable");
          if (el.textContent !== before) post({ type: "text", id, text: el.textContent });
        };
        const onKey = (k) => {
          if (k.key === "Enter" && !k.shiftKey) {
            k.preventDefault();
            el.blur();
          }
          if (k.key === "Escape") {
            el.textContent = before;
            el.blur();
          }
        };
        el.addEventListener("blur", done);
        el.addEventListener("keydown", onKey);
      }
    },
    true,
  );

  document.addEventListener("submit", (e) => tool !== "interact" && e.preventDefault(), true);

  // Assets dragged in from the media pane.
  document.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("application/x-anvil-asset")) return;
    e.preventDefault();
    clearClass("__anvil_drop");
    target(e.target)?.classList.add("__anvil_drop");
  });
  document.addEventListener("dragleave", () => clearClass("__anvil_drop"));
  document.addEventListener("drop", (e) => {
    const assetId = e.dataTransfer.getData("application/x-anvil-asset");
    if (!assetId) return;
    e.preventDefault();
    clearClass("__anvil_drop");
    const el = target(e.target) || document.body;
    post({ type: "drop", id: el.getAttribute(ID), assetId });
  });

  post({ type: "ready" });
})();
