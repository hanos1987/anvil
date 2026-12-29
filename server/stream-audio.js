'use strict';
// The sound of a streamed tab. Each browser has its own private sound server, started inside its systemd unit (or inside
// its process group when Anvil is not root), with no link to any real sound device or to a desktop session: a PipeWire
// daemon with one null sink named anvil_sink, the PulseAudio socket of PipeWire, and WirePlumber to link the browser's
// streams to that sink. Chrome's sound goes only into anvil_sink. Here, the Opus stream of that sink's monitor is
// captured by ffmpeg, written as Ogg to the unit's stderr (fd 5 in the shell), and read back by this file: the Ogg pages
// are split into Opus packets, and each packet goes to the app over the /stream websocket. If the sound server does not
// come up, Chrome starts muted (--mute-audio) and nothing is captured. Sound is one mix for the whole browser: every
// streamed tab of one browser hears the same sound, and only the tabs that asked for it get packets.
const { EventEmitter } = require('events');

// The first line the shell writes on the unit's stderr says whether the sound server is up. Everything after it is Ogg.
const STATUS_ON = 'anvil-audio: on';
const STATUS_OFF = 'anvil-audio: unavailable';
// Ogg data that goes with no status line, or a stream with no OpusHead, is given up after this long.
const HEAD_MS = 8000;
// A packet is not sent to a socket that already holds this much data: it is dropped, never queued.
const BUFFER_MAX = 256 * 1024;
// The binary message type for one audio packet (byte 0), before the timestamp and the packet.
const FRAME_AUDIO = 0x01;
const OGG_MAGIC = Buffer.from('OggS');
const OPUS_HEAD = Buffer.from('OpusHead');
const OPUS_TAGS = Buffer.from('OpusTags');

// The configuration of the sound server: one null sink, and no devices, no bus services and no realtime scheduling.
const PIPEWIRE_CONF = `context.properties = {
    link.max-buffers = 16
    core.daemon = true
    core.name = pipewire-0
    default.clock.rate = 48000
    default.clock.quantum = 1024
    default.clock.min-quantum = 256
    default.clock.max-quantum = 2048
}
context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.* = support/libspa-support
}
context.modules = [
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-metadata }
    { name = libpipewire-module-spa-node-factory }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-link-factory }
    { name = libpipewire-module-access }
]
context.objects = [
    { factory = metadata
        args = { metadata.name = default }
    }
    { factory = spa-node-factory
        args = {
            factory.name = support.node.driver
            node.name = Dummy-Driver
            priority.driver = 20000
        }
    }
    { factory = adapter
        args = {
            factory.name = support.null-audio-sink
            node.name = "anvil_sink"
            node.description = "Anvil private sink"
            media.class = "Audio/Sink"
            object.linger = true
            audio.position = [ FL FR ]
            audio.rate = 48000
        }
    }
]
`;
const PULSE_CONF = `context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.* = support/libspa-support
}
context.modules = [
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-metadata }
    { name = libpipewire-module-protocol-pulse
        args = { server.address = [ "unix:native" ] }
    }
]
`;

// The shell part that starts the sound server and the capture, run inside the browser's shell before Chrome (see
// PIPE_HANDOFF in stream.js). It uses XDG_RUNTIME_DIR, which the caller sets to a folder only this browser can use, and it
// expects fd 5 to be the unit's stderr. It sets AUDIO_FLAG to the Chrome flag that goes with the result: --mute-audio when
// the sound server is not up, and the autoplay flag when it is. The sound server gets its own private D-Bus (so nothing
// reaches the desktop bus), and its daemons get no stdin, stdout or stderr and not fds 3, 4 or 5.
function prelude() {
  return [
    'R="$XDG_RUNTIME_DIR"',
    `cat > "$R/pipewire.conf" <<'CONF'\n${PIPEWIRE_CONF}CONF`,
    `cat > "$R/pulse.conf" <<'CONF'\n${PULSE_CONF}CONF`,
    'anvil_wait() { i=0; while [ ! -e "$1" ] && [ "$i" -lt 60 ]; do sleep 0.05; i=$((i+1)); done; }',
    'export DBUS_SESSION_BUS_ADDRESS="unix:path=$R/bus"',
    'dbus-daemon --session --fork --nopidfile --address="unix:path=$R/bus" 3<&- 4<&- 5>&- >/dev/null 2>&1',
    'pipewire -c "$R/pipewire.conf" 3<&- 4<&- 5>&- >/dev/null 2>&1 &',
    'anvil_wait "$R/pipewire-0"',
    'pipewire-pulse -c "$R/pulse.conf" 3<&- 4<&- 5>&- >/dev/null 2>&1 &',
    'anvil_wait "$R/pulse/native"',
    // Up when the sink's monitor has its port: WirePlumber makes it, and without it nothing can be captured. On a busy computer
    // WirePlumber sometimes starts and never does its work, so it is started again after three to four seconds, twice at most.
    'AUDIO=no; n=0',
    'while [ "$AUDIO" = no ] && [ "$n" -lt 3 ] && [ -e "$R/pulse/native" ]; do',
    '  wireplumber 3<&- 4<&- 5>&- >/dev/null 2>&1 &',
    '  WP=$!; n=$((n+1)); T0=$(date +%s)',
    '  while [ $(($(date +%s) - T0)) -lt 4 ]; do',
    '    if timeout 1 pw-link -o 2>/dev/null | grep -q "^anvil_sink:monitor"; then AUDIO=yes; break; fi',
    '    sleep 0.1',
    '  done',
    '  [ "$AUDIO" = yes ] || kill "$WP" 2>/dev/null',
    'done',
    'AUDIO_FLAG=--mute-audio',
    'if [ "$AUDIO" = yes ]; then',
    // The status line goes first, so it is never mixed into the Ogg bytes.
    `  printf '%s\\n' '${STATUS_ON}' >&5`,
    // Without a new start, an ffmpeg that ends early would leave the browser with no sound for good. It gets 20 starts, a quarter
    // of a second apart.
    '  (i=0; while [ "$i" -lt 20 ]; do',
    '    ffmpeg -nostdin -hide_banner -loglevel error -f pulse -name anvil-capture -i anvil_sink.monitor -ac 2 -ar 48000 -c:a libopus -application lowdelay -b:a 64k -frame_duration 20 -page_duration 20000 -flush_packets 1 -f ogg pipe:1 >&5 2>/dev/null',
    '    sleep 0.25; i=$((i+1))',
    '  done) 3<&- 4<&- </dev/null &',
    '  AUDIO_FLAG=--autoplay-policy=no-user-gesture-required',
    'else',
    `  printf '%s\\n' '${STATUS_OFF}' >&5`,
    'fi',
  ].join('\n') + '\n';
}

// The whole shell that starts Chrome: the handoff of its pipes (given by the caller), the sound server, then Chrome with the
// flag the sound server decided on. Chrome's stdin and stdout are the DevTools pipes, and fd 5 is the sound (see prelude).
function wrap(handoff) {
  return `${handoff}${prelude()}exec "$0" "$@" "$AUDIO_FLAG" 5>&-`;
}

// The CRC of an Ogg page: CRC-32 with the polynomial 0x04c11db7, no reflection, starting at 0 (the page's own CRC field is
// zeroed while it is computed).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();
function oggCrc(buf) {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  return crc;
}

// Reads Ogg pages from a byte stream and gives back the packets in them. A page whose CRC is wrong is skipped, and the
// reader looks for the next 'OggS' after it, so garbage in front of the first page does no harm. A packet that runs over
// pages is joined back together. Each packet comes with the granule position of the page it ends on (-1 when none).
class OggReader {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.buf = Buffer.alloc(0);
    this.partial = [];
    this.bad = 0;
  }

  // Adds bytes and emits every packet that is now complete.
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const at = this.buf.indexOf(OGG_MAGIC);
      if (at < 0) {
        // Keep the last three bytes: they may be the start of 'OggS' split across two chunks.
        if (this.buf.length > 3) this.buf = this.buf.subarray(this.buf.length - 3);
        return;
      }
      if (at > 0) this.buf = this.buf.subarray(at);
      if (this.buf.length < 27) return;
      const segs = this.buf[26];
      if (this.buf.length < 27 + segs) return;
      let body = 0;
      for (let i = 0; i < segs; i++) body += this.buf[27 + i];
      const total = 27 + segs + body;
      if (this.buf.length < total) return;
      const page = this.buf.subarray(0, total);
      const want = page.readUInt32LE(22);
      const check = Buffer.from(page);
      check.fill(0, 22, 26);
      if (oggCrc(check) !== want) {
        this.bad++;
        this.buf = this.buf.subarray(1);
        continue;
      }
      this.page(page, segs);
      this.buf = this.buf.subarray(total);
    }
  }

  // Splits one good page into its packets: a segment of 255 bytes goes on to the next segment, anything shorter ends a packet.
  page(page, segs) {
    const granule = Number(page.readBigInt64LE(6));
    let pos = 27 + segs;
    for (let i = 0; i < segs; i++) {
      const len = page[27 + i];
      this.partial.push(page.subarray(pos, pos + len));
      pos += len;
      if (len < 255) {
        // A packet that ends on the last segment of the page carries the page's granule; any other gets -1.
        this.onPacket(Buffer.concat(this.partial), i === segs - 1 ? granule : -1);
        this.partial = [];
      }
    }
  }
}

// One browser's sound: the status line, then the Ogg stream of Opus packets. Emits 'head' (the OpusHead bytes, once),
// 'packet' ({ data, granule }) for each Opus packet, and 'down' when the sound is not there (or stopped).
class AudioChannel extends EventEmitter {
  constructor() {
    super();
    this.up = false;
    this.head = null;
    this.stopped = false;
    this.pre = Buffer.alloc(0);
    this.statusDone = false;
    this.ready = new Promise((resolve) => {
      this.readyResolve = resolve;
    });
    this.ogg = new OggReader((data, granule) => this.onPacket(data, granule));
    this.headTimer = null;
  }

  // Bytes from the unit's stderr. The first line is the status; the rest is Ogg.
  push(chunk) {
    if (this.stopped) return;
    let data = chunk;
    if (!this.statusDone) {
      this.pre = Buffer.concat([this.pre, chunk]);
      const nl = this.pre.indexOf(0x0a);
      if (nl < 0 && this.pre.length < 64) return;
      this.statusDone = true;
      const line = nl < 0 ? '' : this.pre.subarray(0, nl).toString('latin1');
      data = nl < 0 ? Buffer.alloc(0) : this.pre.subarray(nl + 1);
      this.pre = Buffer.alloc(0);
      if (line === STATUS_ON) this.setUp();
      else this.readyResolve(false);
    }
    // With no sound server, the bytes after the status line are not read at all.
    if (this.up && data.length) this.ogg.push(data);
  }

  // The sound server is up: the browser's sound can be sent, once the OpusHead has come. Gives up after HEAD_MS without it.
  setUp() {
    this.up = true;
    this.readyResolve(true);
    this.headTimer = setTimeout(() => {
      if (!this.head) this.down('unavailable');
    }, HEAD_MS);
    this.headTimer.unref();
  }

  onPacket(data, granule) {
    if (data.length >= OPUS_HEAD.length && data.subarray(0, OPUS_HEAD.length).equals(OPUS_HEAD)) {
      if (this.head) return;
      this.head = data;
      clearTimeout(this.headTimer);
      this.emit('head', data);
      return;
    }
    if (data.length >= OPUS_TAGS.length && data.subarray(0, OPUS_TAGS.length).equals(OPUS_TAGS)) return;
    if (!this.up || !this.head) return;
    this.emit('packet', { data, granule });
  }

  // The sound is over: for good, by the browser's end or by an error. Tabs are told once.
  down(why) {
    if (this.stopped) return;
    const was = this.up;
    this.stopped = true;
    this.up = false;
    clearTimeout(this.headTimer);
    if (!this.statusDone) this.readyResolve(false);
    if (was || why) this.emit('down', why);
  }
}

// The app's copy of the sound for one packet: byte 0 is 0x01, bytes 1 to 8 are the time in milliseconds (a float64, little
// endian, from Date.now when the packet got here), and the rest is one Opus packet.
function frame(packet, now) {
  const out = Buffer.allocUnsafe(9 + packet.length);
  out[0] = FRAME_AUDIO;
  out.writeDoubleLE(now, 1);
  packet.copy(out, 9);
  return out;
}

// The app's copy of the stream's start: the codec, rate and channels, and the OpusHead (base64) the decoder needs.
function stateOn(head) {
  return { t: 'audio', state: 'on', codec: 'opus', rate: 48000, ch: 2, head: head.toString('base64') };
}

module.exports = { prelude, wrap, OggReader, AudioChannel, frame, stateOn, oggCrc, BUFFER_MAX, STATUS_ON, STATUS_OFF };
