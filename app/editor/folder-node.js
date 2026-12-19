'use strict';
// The folder block of the shared doc (folderLink): a card that names a folder the owner linked to the doc, with its count of
// pictures. Tapping or clicking the card opens the folder's gallery (the UI gives the callback). The block holds only the
// folder's id. Its name and count come from the UI (getFolder), and a folder the doc no longer has shows as "Folder no
// longer linked": muted, and not clickable. The UI can ask every card to look again (refreshFolders) after a link changes.

const { Node, mergeAttributes } = require('@tiptap/core');

const SVG_NS = 'http://www.w3.org/2000/svg';
// The event that asks every folder card in the page to look its folder up again.
const REFRESH_EVENT = 'anvil-doc-folders-changed';

/**
 * A new element, with a class and its text if they are given.
 */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/**
 * The folder icon: an outline folder, drawn in the text colour.
 */
function folderIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'doc-folder-ico');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.2h8.8A1.5 1.5 0 0 1 21 8.7v8.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
}

/**
 * The words for a count of pictures: "1 picture", "3 pictures", or "" when the count is not known.
 */
function pictureWords(count) {
  if (typeof count !== 'number') return '';
  return `${count} picture${count === 1 ? '' : 's'}`;
}

/**
 * The on-screen view of one folder block: a button with the folder icon, the name and the count. It asks for the folder
 * when it is made, and again when the page says the links changed. Its events stay with the card (ProseMirror does not
 * move the caret for them).
 */
class FolderView {
  constructor({ node, getPos, editor, options }) {
    this.node = node;
    this.getPos = getPos;
    this.editor = editor;
    this.options = options;
    this.folder = null;
    this.destroyed = false;
    this.token = 0;

    this.dom = el('div', 'doc-folder-block');
    this.dom.contentEditable = 'false';
    this.card = el('button', 'doc-folder-card');
    this.card.type = 'button';
    this.card.addEventListener('click', () => this.open());
    this.dom.append(this.card);
    this.onRefresh = () => this.load();
    window.addEventListener(REFRESH_EVENT, this.onRefresh);
    this.load();
  }

  /**
   * Looks the folder up. The answer is null when the doc no longer has it, and a failure shows that the folder could not
   * be read. An answer that comes after a newer one is dropped.
   */
  load() {
    const mine = ++this.token;
    const folderId = this.node.attrs.folderId;
    this.folder = null;
    this.show(el('span', 'doc-folder-name', 'Folder'), el('span', 'doc-folder-meta', 'Loading…'), false, true);
    const get = this.options.getFolder;
    if (typeof get !== 'function') {
      this.gone();
      return;
    }
    Promise.resolve().then(() => get(folderId)).then((folder) => {
      if (this.destroyed || mine !== this.token) return;
      if (!folder) this.gone();
      else this.found(folder);
    }, () => {
      if (this.destroyed || mine !== this.token) return;
      this.show(el('span', 'doc-folder-name', 'Folder'), el('span', 'doc-folder-meta', "Couldn't load this folder"), true, false);
    });
  }

  /**
   * The card for a folder the doc has: its name and count, and a click opens it.
   */
  found(folder) {
    this.folder = folder;
    this.show(el('span', 'doc-folder-name', folder.label || folder.path || 'Folder'),
      el('span', 'doc-folder-meta', pictureWords(folder.count)), false, false);
    this.card.setAttribute('aria-label', `Open the folder ${folder.label || folder.path || ''}`.trim());
  }

  /**
   * The card for a folder the doc no longer has: muted, and not clickable.
   */
  gone() {
    this.folder = null;
    this.show(el('span', 'doc-folder-name', 'Folder no longer linked'), null, false, true);
    this.card.setAttribute('aria-label', 'Folder no longer linked');
  }

  /**
   * Draws the card: the icon, then the given name and words. A muted card (gone or loading) is dimmed; a disabled card
   * takes no clicks. A failed card is dimmed and not clickable either.
   */
  show(name, meta, failed, disabled) {
    const text = el('span', 'doc-folder-text');
    text.append(name);
    if (meta) text.append(meta);
    this.card.replaceChildren(folderIcon(), text);
    this.card.disabled = !!disabled || !this.folder;
    this.card.classList.toggle('doc-folder-muted', !this.folder || !!failed);
  }

  /**
   * Opens the folder's gallery through the UI, when the folder is there.
   */
  open() {
    if (!this.folder || typeof this.options.onFolderOpen !== 'function') return;
    this.options.onFolderOpen(this.folder);
  }

  /**
   * ProseMirror keeps the view while the node keeps its type and folder; a change of folder makes a new view.
   */
  update(node) {
    if (node.type.name !== this.node.type.name || node.attrs.folderId !== this.node.attrs.folderId) return false;
    this.node = node;
    return true;
  }

  /**
   * The card's own events stay with it: ProseMirror does not handle them, so a click opens the gallery and does not move
   * the caret.
   */
  stopEvent() {
    return true;
  }

  /**
   * The card changes its own text, which ProseMirror must not read back.
   */
  ignoreMutation() {
    return true;
  }

  /**
   * Stops listening for the refresh event when the view goes.
   */
  destroy() {
    this.destroyed = true;
    window.removeEventListener(REFRESH_EVENT, this.onRefresh);
  }
}

/**
 * Asks every folder card in the page to look its folder up again. The doc links area calls this after a folder is linked or
 * unlinked.
 */
function refreshFolderCards() {
  window.dispatchEvent(new Event(REFRESH_EVENT));
}

const FolderLink = Node.create({
  name: 'folderLink',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addOptions() {
    return { getFolder: null, onFolderOpen: null };
  },
  addAttributes() {
    return {
      folderId: {
        default: null,
        parseHTML: (node) => node.getAttribute('data-folder-id'),
        renderHTML: (attrs) => (attrs.folderId ? { 'data-folder-id': attrs.folderId } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'div.doc-folder-block[data-folder-id]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes({ class: 'doc-folder-block' }, HTMLAttributes)];
  },
  addNodeView() {
    const options = this.options;
    return ({ node, getPos, editor }) => new FolderView({ node, getPos, editor, options });
  },
});

module.exports = {
  FolderLink,
  refreshFolderCards,
  REFRESH_EVENT,
};
