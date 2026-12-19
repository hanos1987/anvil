'use strict';
// The video block of the shared doc (video): an MP4 or WebM that the owner added, played in the doc with its own controls. The
// file is never changed. The block holds its asset id, a caption under it, and whether it plays by itself while it is in
// view (autoplay, always muted). A video of 15 seconds or less loops. The bytes come from the server's raw route (the UI gives
// getVideoUrl), which streams them with Range, so seeking works. The video, its caption and its toolbar are the block's own:
// the editor does not take their keys or clicks, except that a click on the video selects the block, as a picture's does.
// The block is an atom, like a picture: Delete removes it, and the right-click menu has Delete video (docview.js).
// Comments on a video work as on a picture (image-node.js): Comment and Pin sit in the video's bar, and the marks (dots and
// pins) sit over the picture, never over the bottom strip where the player's controls are.

const { Node, mergeAttributes } = require('@tiptap/core');
const pins = require('./pins.js');

// A video this many seconds long or shorter loops.
const LOOP_MAX_SECONDS = 15;
// The share of the video that must be in view before an autoplay video plays (and below which it pauses).
const PLAY_SHARE = 0.5;

/**
 * A new element, with a class if one is given.
 */
function el(tag, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

/**
 * The on-screen view of one video block: the figure, the player, the caption and the toolbar with the autoplay toggle.
 * The player's own controls do the rest (play, seek, volume, full screen).
 */
class VideoView {
  constructor({ node, getPos, editor, options }) {
    this.node = node;
    this.getPos = getPos;
    this.editor = editor;
    this.options = options;
    this.src = null;
    this.observer = null;

    this.dom = el('figure', 'doc-video');
    this.dom.contentEditable = 'false';
    this.frame = el('div', 'doc-video-frame');
    this.video = el('video', 'doc-video-player');
    this.video.controls = true;
    this.video.preload = 'metadata';
    this.video.playsInline = true;
    this.video.setAttribute('playsinline', '');
    // Loops only a short clip. The length is known once the metadata has loaded.
    this.video.addEventListener('loadedmetadata', () => { this.video.loop = this.video.duration <= LOOP_MAX_SECONDS; });
    this.video.addEventListener('error', () => this.dom.classList.add('doc-video-failed'));
    // A press on the video selects the block, the way a press on a picture does.
    this.video.addEventListener('mousedown', () => this.select());

    // The comment marks: the dots in the top-left corner and the pins over the picture (clipped above the controls strip).
    this.marksKey = '';
    this.dots = el('div', 'doc-pic-dots');
    this.pinLayer = el('div', 'doc-pic-pins');
    this.pinMode = false;
    // Set when the press that placed a pin is going on, so its click does not start or pause the video.
    this.pinPress = false;
    this.outsideDown = (e) => {
      if (!this.dom.contains(e.target)) this.endPin();
    };
    this.frame.addEventListener('pointerdown', (e) => this.onPress(e), true);
    // The click that ends a pin press does not reach the player, which would otherwise play or pause the video.
    this.frame.addEventListener('click', (e) => {
      if (!this.pinPress) return;
      this.pinPress = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    this.frame.append(this.video, this.dots, this.pinLayer);

    this.caption = el('input', 'doc-video-caption');
    this.caption.type = 'text';
    this.caption.placeholder = 'Add a caption';
    this.caption.setAttribute('aria-label', 'Video caption');
    this.caption.addEventListener('change', () => this.commit({ caption: this.caption.value.trim() }));

    this.autoBox = el('input');
    this.autoBox.type = 'checkbox';
    this.autoBox.addEventListener('change', () => this.commit({ autoplay: this.autoBox.checked }));
    const autoLabel = el('label', 'doc-video-auto');
    autoLabel.append(this.autoBox, document.createTextNode(' Autoplay when in view'));
    this.commentBtn = pins.toolButton('Comment', 'Comment on this video');
    this.commentBtn.addEventListener('click', (e) => {
      e.preventDefault();
      this.comment(null);
    });
    this.pinBtn = pins.toolButton('Pin', 'Pin a comment');
    this.pinBtn.setAttribute('aria-pressed', 'false');
    this.pinBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (this.pinMode) this.endPin();
      else this.startPin();
    });
    this.bar = el('div', 'doc-video-bar');
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'Video tools');
    this.bar.append(autoLabel, this.commentBtn, this.pinBtn);

    this.dom.append(this.frame, this.caption, this.bar);
    pins.registerMarks(this.dom, this);
    this.sync();
  }

  /**
   * Draws the comment marks the marks plugin gives this video: a dot for each comment, and a numbered pin for each pin. A list
   * that is the same as the last one is not drawn again.
   */
  setMarks(list) {
    const key = pins.marksKey(list);
    if (key === this.marksKey) return;
    this.marksKey = key;
    const m = pins.buildMarks(list);
    this.dots.replaceChildren(...m.dots);
    this.pinLayer.replaceChildren(...m.pins);
  }

  /**
   * Asks the UI for a comment on this video: the whole video (pt null), or a pin at pt ({ x, y }, 0 to 1 of the video).
   */
  comment(pt) {
    if (typeof this.options.onPictureComment === 'function') this.options.onPictureComment(this.node.attrs.bid, pt);
  }

  /**
   * Starts pin mode: the next click on the video (above its controls) places a pin.
   */
  startPin() {
    if (this.pinMode || !this.editor.isEditable) return;
    this.pinMode = true;
    this.dom.classList.add('pinning');
    this.pinBtn.setAttribute('aria-pressed', 'true');
    document.addEventListener('pointerdown', this.outsideDown, true);
  }

  /**
   * Ends pin mode, if it is on.
   */
  endPin() {
    if (!this.pinMode) return;
    this.pinMode = false;
    this.dom.classList.remove('pinning');
    this.pinBtn.setAttribute('aria-pressed', 'false');
    document.removeEventListener('pointerdown', this.outsideDown, true);
  }

  /**
   * A press on the video (captured before the player sees it). In pin mode a press above the controls strip places a pin
   * there, and the press goes no further, so the video does not pause or play. A press on the strip is left to the player.
   */
  onPress(e) {
    this.pinPress = false;
    if (!this.pinMode || e.button !== 0 || pins.isControl(e.target)) return;
    const pt = pins.pinPoint(e, this.video, pins.CONTROLS_PX);
    if (!pt) return;
    e.preventDefault();
    e.stopPropagation();
    this.pinPress = true;
    this.endPin();
    this.comment(pt);
  }

  /**
   * Brings the screen in line with the node: the player's address, the caption, the toggle and autoplay.
   */
  sync() {
    const a = this.node.attrs;
    const src = a.asset && typeof this.options.getVideoUrl === 'function' ? this.options.getVideoUrl(a.asset) : '';
    if (src !== this.src) {
      this.src = src;
      if (src) this.video.src = src;
      else this.video.removeAttribute('src');
      this.dom.classList.remove('doc-video-failed');
    }
    this.dom.classList.toggle('doc-video-missing', !src);
    // The caption is not written over while the owner is typing in it.
    if (this.caption !== document.activeElement && this.caption.value !== (a.caption || '')) this.caption.value = a.caption || '';
    this.autoBox.checked = !!a.autoplay;
    this.syncAutoplay();
  }

  /**
   * Starts or stops watching the view: on while autoplay is on, off (and paused) when it is not.
   */
  syncAutoplay() {
    const on = !!this.node.attrs.autoplay && typeof IntersectionObserver === 'function';
    if (on && !this.observer) {
      this.observer = new IntersectionObserver((entries) => {
        for (const en of entries) {
          if (en.isIntersecting && en.intersectionRatio >= PLAY_SHARE) this.play();
          else this.pause();
        }
      }, { threshold: [0, PLAY_SHARE] });
      this.observer.observe(this.dom);
    } else if (!on && this.observer) {
      this.observer.disconnect();
      this.observer = null;
      this.pause();
    }
  }

  /**
   * Plays the video muted, since it starts without a tap. A browser that refuses the play is left at rest.
   */
  play() {
    this.video.muted = true;
    const p = this.video.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }

  /**
   * Pauses the video if it is playing.
   */
  pause() {
    if (!this.video.paused) this.video.pause();
  }

  /**
   * Selects this block as a whole in the editor, so Delete removes it.
   */
  select() {
    const pos = this.getPos();
    if (typeof pos === 'number') this.editor.commands.setNodeSelection(pos);
  }

  /**
   * Sets some attributes of this block in one transaction. The node is found again by position, as the picture block does.
   */
  commit(attrs) {
    const pos = this.getPos();
    if (typeof pos !== 'number') return;
    const node = this.editor.state.doc.nodeAt(pos);
    if (!node || node.type.name !== 'video') return;
    this.editor.view.dispatch(this.editor.state.tr.setNodeMarkup(pos, undefined, Object.assign({}, node.attrs, attrs)));
  }

  /**
   * The caption, the toggle and the player keep their own keys and clicks; the editor does not see them.
   */
  stopEvent(event) {
    const t = event.target;
    if (this.pinMode) return true;
    return this.bar.contains(t) || this.caption.contains(t) || this.video.contains(t)
      || this.dots.contains(t) || this.pinLayer.contains(t);
  }

  /**
   * The block changes its own controls, which ProseMirror must not read back.
   */
  ignoreMutation() {
    return true;
  }

  /**
   * The node was changed by the editor (a new asset, a new caption or autoplay). The view follows it.
   */
  update(node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.sync();
    return true;
  }

  /**
   * The block was removed from the doc: the watch stops and the player lets go of the file.
   */
  destroy() {
    this.endPin();
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }
}

const VideoBlock = Node.create({
  name: 'video',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addOptions() {
    return { getVideoUrl: null, onPictureComment: null };
  },
  addAttributes() {
    return {
      asset: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-asset'),
        renderHTML: (attrs) => (attrs.asset ? { 'data-asset': attrs.asset } : {}),
      },
      caption: {
        default: '',
        parseHTML: (el) => el.getAttribute('data-caption') || '',
        renderHTML: (attrs) => (attrs.caption ? { 'data-caption': attrs.caption } : {}),
      },
      autoplay: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-autoplay') === 'true',
        renderHTML: (attrs) => (attrs.autoplay ? { 'data-autoplay': 'true' } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'figure.doc-video[data-asset]' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    return ['figure', mergeAttributes({ class: 'doc-video' }, HTMLAttributes),
      ['figcaption', (node.attrs && node.attrs.caption) || '']];
  },
  addNodeView() {
    const options = this.options;
    return ({ node, getPos, editor }) => new VideoView({ node, getPos, editor, options });
  },
});

module.exports = {
  VideoBlock,
  LOOP_MAX_SECONDS,
  PLAY_SHARE,
};
