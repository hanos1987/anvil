/**
 * speech-text.js
 * Pure helpers for Anvil's voice: they turn chat text into speakable sentences,
 * encode speech as WAV, resample audio and spot filler-only speech.
 * No I/O and no native code, so the unit tests can run them without models.
 */

/**
 * Turn a chat message into plain text that reads well when spoken.
 * Code blocks become one spoken line, links become "a link", long file paths
 * become their last segment and markdown symbols are removed.
 * Newlines are kept so the sentence splitter can use them as breaks.
 * @param {string} input - raw message text
 * @returns {string} text ready for splitSentences()
 */
function cleanForSpeech(input) {
  let t = String(input || '').replace(/\r\n?/g, '\n');

  // A leading [quiet] tag is a marker for the text window, never for speech.
  t = t.replace(/^\s*\[quiet\]\s*/i, '');

  // Code blocks (closed, or still open at the end of the text) become one line.
  t = t.replace(/```[\s\S]*?(```|$)/g, '\nI put the code on screen.\n');

  // Inline code keeps its words; the backticks go.
  t = t.replace(/`([^`]*)`/g, '$1');

  // Links and images keep their label and lose the address.
  t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');

  // Bare web addresses are read as "a link".
  t = t.replace(/\b(?:https?:\/\/|www\.)\S+/gi, 'a link');

  // HTML tags are not spoken.
  t = t.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');

  // Long paths (more than 30 characters) are spoken as their last segment.
  t = t.replace(/\S+/g, (tok) => {
    const core = tok.replace(/^[("'`[]+|[)"'`\].,;:!?]+$/g, '');
    if (core.length <= 30 || !core.includes('/')) return tok;
    const parts = core.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : tok;
  });

  // Markdown block markers: headings, quotes, list bullets, rules.
  t = t.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  t = t.replace(/^[ \t]*>[ \t]?/gm, '');
  t = t.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '');
  t = t.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,}|={3,})[ \t]*$/gm, '');

  // Emphasis markers keep the words inside them.
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1');
  t = t.replace(/~~([^~]+)~~/g, '$1');
  t = t.replace(/\*([^*\n]+)\*/g, '$1');
  t = t.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1$2');

  // Whatever symbols are left would be read out loud badly; underscores become spaces.
  t = t.replace(/[#*_~|<>{}\[\]\\^]/g, ' ');

  // Tidy spaces inside each line and drop the empty lines.
  return t
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Split cleaned text into sentences that are each at most maxLen characters.
 * Breaks happen at newlines and after . ! ? ; a piece that is still too long
 * is cut at the last space before the limit. Pieces with no letters or digits
 * (for example "...") are dropped.
 * @param {string} text - output of cleanForSpeech()
 * @param {number} [maxLen=300] - longest sentence allowed
 * @returns {string[]} sentences in reading order
 */
function splitSentences(text, maxLen = 300) {
  const out = [];
  for (const line of String(text || '').split(/\n+/)) {
    for (const part of line.split(/(?<=[.!?])\s+/)) {
      let rest = part.trim();
      while (rest.length > maxLen) {
        let cut = rest.lastIndexOf(' ', maxLen);
        if (cut <= 0) cut = maxLen;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) out.push(rest);
    }
  }
  return out.filter((s) => /[\p{L}\p{N}]/u.test(s));
}

/**
 * Encode mono float samples as a 16-bit PCM WAV file (44-byte header).
 * Samples outside -1..1 are clamped; NaN becomes silence.
 * @param {Float32Array} samples - audio in -1..1
 * @param {number} sampleRate - e.g. 24000
 * @returns {Buffer} a complete WAV file
 */
function encodeWav(samples, sampleRate) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  // RIFF header.
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  // fmt chunk: PCM, mono, 16 bits.
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  // data chunk.
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const x = Number.isFinite(samples[i]) ? Math.max(-1, Math.min(1, samples[i])) : 0;
    buf.writeInt16LE(Math.round(x < 0 ? x * 32768 : x * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Linear resampling, enough for speech going into the recognizer.
 * @param {Float32Array} samples - input audio
 * @param {number} inRate - input sample rate
 * @param {number} outRate - wanted sample rate
 * @returns {Float32Array} resampled audio
 */
function resampleLinear(samples, inRate, outRate) {
  if (inRate === outRate) return Float32Array.from(samples);
  const ratio = inRate / outRate;
  const n = Math.floor(samples.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = pos - i0;
    out[i] = samples[i0] + (samples[i1] - samples[i0]) * frac;
  }
  return out;
}

/** Words the speech recognizer writes for hesitations. */
const FILLERS = new Set(['uh', 'uhh', 'um', 'umm', 'erm', 'er', 'eh', 'ah', 'hmm', 'hm', 'mm', 'mhm']);

/**
 * True when a transcript holds nothing but hesitation sounds, or no words at all.
 * Such transcripts are not sent to the Project Manager.
 * @param {string} text - recognizer output
 * @returns {boolean}
 */
function isFillerOnly(text) {
  const s = String(text || '');
  if (!/[\p{L}\p{N}]/u.test(s)) return true;
  const words = s.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
  return words.every((w) => FILLERS.has(w));
}

/**
 * Build a function that says whether an index sits inside an unclosed ``` code fence.
 * A fence marker opens or closes a block; an index is inside when an odd number of markers come before it.
 * @param {string} text - the streamed message so far
 * @returns {(i: number) => boolean}
 */
function fenceChecker(text) {
  const marks = [];
  for (let k = text.indexOf('```'); k !== -1; k = text.indexOf('```', k + 3)) marks.push(k);
  return (i) => {
    // Binary search: how many markers start before index i.
    let lo = 0;
    let hi = marks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid] < i) lo = mid + 1;
      else hi = mid;
    }
    return lo % 2 === 1;
  };
}

/**
 * Find the first clause break (comma, semicolon or colon followed by a space, or a dash) in [from, to).
 * @param {string} text
 * @param {number} from - first index to look at
 * @param {number} to - stop before this index
 * @param {(i: number) => boolean} inFence - fence checker for the text
 * @returns {number} the index just after the break character, or -1
 */
function clauseBreak(text, from, to, inFence) {
  for (let j = from; j < to; j++) {
    if (inFence(j)) continue;
    const c = text[j];
    const after = text[j + 1] || '';
    const before = text[j - 1] || '';
    if ((c === ',' || c === ';' || c === ':') && /\s/.test(after)) return j + 1;
    if (c === '–' || c === '—') return j + 1;
    if (c === '-' && /\s/.test(before) && /\s/.test(after)) return j + 1;
  }
  return -1;
}

/**
 * Cut the speakable sentences out of a message that is still streaming in.
 * The text is cumulative (the whole message so far), and `from` is how far the previous call got.
 * A sentence ends at . ! or ? followed by a space, or at a newline, and only when it has a letter or a digit
 * (so "1." in a list is not a sentence). Nothing inside a ``` fence is cut, even when it is still open.
 * The first sentence of a message is cut early: when it runs past 90 characters it is split at the first
 * clause break after 25 characters, so the first audio starts sooner.
 * @param {string} text - the message text so far (raw markdown)
 * @param {number} [from=0] - index where the last cut ended
 * @returns {{pieces: string[], next: number}} the new sentences in order, and the index to resume from
 */
function cutSpeakable(text, from = 0) {
  const s = String(text || '');
  const inFence = fenceChecker(s);
  const pieces = [];
  let pos = from;
  for (;;) {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    if (pos >= s.length) break;
    const start = pos;
    const first = from === 0 && pieces.length === 0;

    // Find the end of the next complete sentence.
    let end = -1;
    let next = -1;
    for (let i = start; i < s.length; i++) {
      if (inFence(i)) continue;
      const c = s[i];
      let candidate = -1;
      if (c === '\n') candidate = i;
      else if (/[.!?]/.test(c) && i + 1 < s.length && /\s/.test(s[i + 1])) candidate = i + 1;
      if (candidate === -1) continue;
      if (/\p{L}/u.test(s.slice(start, candidate))) {
        end = candidate;
        next = candidate;
        break;
      }
    }

    if (end === -1) {
      // Not finished yet. The first sentence may still be split early once it is long enough.
      if (first && s.length - start >= 90 && !inFence(start)) {
        const cut = clauseBreak(s, start + 25, s.length, inFence);
        if (cut !== -1) {
          pieces.push(s.slice(start, cut).trim());
          pos = cut;
          continue;
        }
      }
      break;
    }

    // A long first sentence is split at its first clause break after 25 characters.
    if (first && end - start > 90) {
      const cut = clauseBreak(s, start + 25, end, inFence);
      if (cut !== -1) {
        pieces.push(s.slice(start, cut).trim());
        pos = cut;
        continue;
      }
    }
    pieces.push(s.slice(start, end).trim());
    pos = next;
  }
  return { pieces: pieces.filter((p) => /[\p{L}\p{N}]/u.test(p)), next: pos };
}

/**
 * Tell whether a streaming message is a [quiet] message. The Project Manager reads the tag only at the start
 * of a reply, after trimming spaces, so it is checked the same way here.
 * 'quiet': the tag is there, so nothing is spoken. 'maybe': the text so far could still become the tag,
 * so speech waits. 'no': an ordinary reply.
 * @param {string} text - the message text so far
 * @returns {'quiet'|'maybe'|'no'}
 */
function quietState(text) {
  const lead = String(text || '').trimStart();
  if (lead.startsWith('[quiet]')) return 'quiet';
  if ('[quiet]'.startsWith(lead)) return 'maybe';
  return 'no';
}

module.exports = {
  cleanForSpeech,
  splitSentences,
  encodeWav,
  resampleLinear,
  isFillerOnly,
  cutSpeakable,
  quietState,
};
