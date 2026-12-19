'use strict';
// The real Chrome engine of a streamed tab (see server/stream.js). Real Chrome runs headful, kiosk mode, on a private Xvfb
// display inside its own systemd unit. Its picture is captured by ffmpeg (x11grab, H.264 in Annex B) and sent over a unix
// socket to this server, which cuts it into access units (one per frame) and sends them to the app. The mouse and the
// touch taps are made by a small helper (xinput.py, XTest), so the page gets real input events. Also here: which sites
// use the real engine, the quality table, the lines written to the shell's control pipes, the shell that starts the
// display, the capture and the helper, and the splitter that cuts the H.264 stream.
// Nothing in this file talks to the browser over DevTools; stream.js does that.
const { EventEmitter } = require('events');

// The sites that open in the real engine when a tab is on auto. A host matches an entry when it is the entry or ends with '.' + entry.
const DEFAULT_REAL_SITES = [
  'netflix.com', 'disneyplus.com', 'max.com', 'hulu.com', 'primevideo.com', 'peacocktv.com', 'paramountplus.com',
  'tv.apple.com', 'open.spotify.com', 'crunchyroll.com',
];

// True when the address's host is one of the sites in the list (or under one of them). A list that is not an array means
// the default list. An address that does not parse is not a real site.
function isRealSite(url, list) {
  const sites = Array.isArray(list) ? list : DEFAULT_REAL_SITES;
  let host;
  try {
    host = new URL(String(url)).hostname.toLowerCase().replace(/\.$/, '');
  } catch (e) {
    return false;
  }
  if (!host) return false;
  return sites.some((d) => {
    const name = String(d).toLowerCase().replace(/\.$/, '');
    return name !== '' && (host === name || host.endsWith(`.${name}`));
  });
}

// The picture settings of each quality: frames a second, and the bit rate in kilobits a second.
const VIDEO_QUALITY = {
  low: { fps: 24, kbps: 1500 },
  med: { fps: 30, kbps: 4000 },
  high: { fps: 30, kbps: 8000 },
};

// True for a whole number, not below min. Anything else (a string, a fraction, NaN) is not a number the lines take.
const isInt = (v, min) => Number.isSafeInteger(v) && v >= min;

// The line that starts the picture: 'run W H F B' (pixels wide and high, frames a second, kilobits a second). Null when
// a value is not a whole number above zero.
function runLine(w, h, fps, kbps) {
  if (!isInt(w, 1) || !isInt(h, 1) || !isInt(fps, 1) || !isInt(kbps, 1)) return null;
  return `run ${w} ${h} ${fps} ${kbps}\n`;
}
// The line that stops the picture.
const STOP_LINE = 'stop\n';
// The line that only resizes the window (for a real tab that is not on video). Null when a value is not a whole number above zero.
function sizeLine(w, h) {
  if (!isInt(w, 1) || !isInt(h, 1)) return null;
  return `size ${w} ${h}\n`;
}

// The lines for the XTest helper: move the pointer, press or release a button at a point, and let go of every button.
// Coordinates are whole numbers from 0 up. Null when a value is not one of those.
function moveLine(x, y) {
  if (!isInt(x, 0) || !isInt(y, 0)) return null;
  return `m ${x} ${y}\n`;
}
// The line that presses ('d') or releases ('u') a button (1 left, 2 middle, 3 right) at a point.
function buttonLine(kind, button, x, y) {
  if ((kind !== 'd' && kind !== 'u') || ![1, 2, 3].includes(button) || !isInt(x, 0) || !isInt(y, 0)) return null;
  return `${kind} ${button} ${x} ${y}\n`;
}
// The line that releases every button the helper holds (a tab that lets go of the page, or drops off).
const RELEASE_LINE = 'r\n';

// The XTest helper: a Python 3 program with no third-party modules. It reads lines from the FIFO it is given and makes the
// pointer and button events on the display (DISPLAY and XAUTHORITY come from the environment). The FIFO is opened read and
// write, so it never sees end of file. Bad lines are skipped. It exits when the display goes away: Xlib exits the process on a
// lost connection, and a sync every second finds that out when no input comes. No backslashes here, so the text can sit in a
// template string as it is.
const XINPUT_PY = `import ctypes
import os
import select
import sys

X11 = ctypes.CDLL('libX11.so.6')
XTST = ctypes.CDLL('libXtst.so.6')
X11.XOpenDisplay.restype = ctypes.c_void_p
X11.XOpenDisplay.argtypes = [ctypes.c_char_p]
X11.XFlush.restype = ctypes.c_int
X11.XFlush.argtypes = [ctypes.c_void_p]
X11.XSync.restype = ctypes.c_int
X11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
X11.XCloseDisplay.restype = ctypes.c_int
X11.XCloseDisplay.argtypes = [ctypes.c_void_p]
XTST.XTestFakeMotionEvent.restype = ctypes.c_int
XTST.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
XTST.XTestFakeButtonEvent.restype = ctypes.c_int
XTST.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]

dpy = X11.XOpenDisplay(None)
if not dpy:
    sys.exit(1)
held = set()


def flush():
    X11.XFlush(dpy)


def motion(x, y):
    XTST.XTestFakeMotionEvent(dpy, -1, x, y, 0)


def press(button, down):
    XTST.XTestFakeButtonEvent(dpy, button, 1 if down else 0, 0)
    if down:
        held.add(button)
    else:
        held.discard(button)


def handle(line):
    parts = line.split()
    if not parts:
        return
    cmd = parts[0]
    if cmd == 'm' and len(parts) == 3:
        motion(int(parts[1]), int(parts[2]))
    elif cmd in ('d', 'u') and len(parts) == 4:
        button = int(parts[1])
        if button not in (1, 2, 3):
            return
        motion(int(parts[2]), int(parts[3]))
        press(button, cmd == 'd')
    elif cmd == 'r' and len(parts) == 1:
        for button in sorted(held):
            press(button, False)
    flush()


def main():
    fd = os.open(sys.argv[1], os.O_RDWR)
    buf = b''
    while True:
        ready, _, _ = select.select([fd], [], [], 1.0)
        if not ready:
            X11.XSync(dpy, 0)
            continue
        data = os.read(fd, 4096)
        if not data:
            break
        buf += data
        while bytes([10]) in buf:
            line, buf = buf.split(bytes([10]), 1)
            try:
                handle(line.decode('utf-8', 'replace'))
            except Exception:
                pass
        if len(buf) > 4096:
            buf = b''
    X11.XCloseDisplay(dpy)


main()
`;

// The shell part that starts the display, the capture and the helper, and the supervisor of the capture. It runs after the
// sound (audio.prelude) and before Chrome, in the same shell (see realShell in stream.js), so R, XDG_RUNTIME_DIR and fd 5 are
// set. The screen is maxW x maxH: Xvfb cannot change its size, so the window is resized with xdotool instead.
// The supervisor reads the control pipe video-ctl: 'run W H F B' starts ffmpeg on the window (killing the old one first),
// 'size W H' only resizes the window, 'stop' stops the capture. Every background child gets its own closed fds.
function prelude(maxW, maxH) {
  if (!isInt(maxW, 1) || !isInt(maxH, 1)) throw new Error('the screen size must be whole numbers');
  return [
    // Xvfb needs this folder for its socket, and the X clients look there.
    'mkdir -p -m 1777 /tmp/.X11-unix 2>/dev/null',
    // The display's cookie: the server gets it in its own file, and the clients get it in theirs.
    'COOKIE=$(od -An -N16 -tx1 /dev/urandom | tr -d " \\n")',
    'xauth -q -f "$R/xserver.auth" add :0 MIT-MAGIC-COOKIE-1 "$COOKIE" 3<&- 4<&- 5>&- >/dev/null 2>&1',
    `Xvfb -displayfd 7 -extension GLX -screen 0 ${maxW}x${maxH}x24 -nolisten tcp -nolisten local -auth "$R/xserver.auth" 7>"$R/display" 3<&- 4<&- 5>&- </dev/null >"$R/xvfb.log" 2>&1 &`,
    'i=0; while [ ! -s "$R/display" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done',
    'export DISPLAY=":$(head -n1 "$R/display")"',
    'export XAUTHORITY="$R/Xauthority"',
    'xauth -q -f "$XAUTHORITY" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$COOKIE" 3<&- 4<&- 5>&- >/dev/null 2>&1',
    'mkfifo -m 600 "$R/video-ctl" "$R/input-ctl"',
    `cat > "$R/xinput.py" <<'PY'\n${XINPUT_PY}PY`,
    'python3 -I "$R/xinput.py" "$R/input-ctl" 3<&- 4<&- 5>&- </dev/null >/dev/null 2>&1 &',
    // The Chrome process: the shell becomes it (exec keeps this PID), so this is its PID.
    'CHROME_PID=$$',
    '( exec 6<>"$R/video-ctl"; VPID=""',
    '  isnum() { case "$1" in ""|*[!0-9]*) return 1;; esac; return 0; }',
    // Chrome may not have shown its window yet, so the window is looked for up to 40 times, 0.05 s apart. The size is checked
    // after each resize, and the resize is tried again (5 times at most) when the window did not take it.
    '  winsize() {',
    '    WID=""; n=0',
    '    while [ -z "$WID" ] && [ "$n" -lt 40 ]; do',
    '      WID=$(xdotool search --onlyvisible --pid "$CHROME_PID" 6<&- 2>/dev/null | sort -n | head -n1)',
    '      [ -n "$WID" ] || { n=$((n+1)); sleep 0.05; }',
    '    done',
    '    [ -n "$WID" ] || return 0',
    '    t=0',
    '    while [ "$t" -lt 5 ]; do',
    '      xdotool windowsize "$WID" "$1" "$2" 6<&- 2>/dev/null',
    '      G=$(xdotool getwindowgeometry --shell "$WID" 6<&- 2>/dev/null)',
    '      if [ "$(echo "$G" | sed -n "s/^WIDTH=//p")" = "$1" ] && [ "$(echo "$G" | sed -n "s/^HEIGHT=//p")" = "$2" ]; then break; fi',
    '      t=$((t+1))',
    '    done',
    '    return 0',
    '  }',
    '  while read -r CMD VW VH VF VB <&6; do',
    '    case "$CMD" in run|stop) if [ -n "$VPID" ]; then kill "$VPID" 2>/dev/null; wait "$VPID" 2>/dev/null; VPID=""; fi;; esac',
    '    case "$CMD" in',
    '      size) isnum "$VW" && isnum "$VH" || continue; winsize "$VW" "$VH";;',
    '      run) isnum "$VW" && isnum "$VH" && isnum "$VF" && isnum "$VB" || continue',
    '        winsize "$VW" "$VH"',
    '        ffmpeg -nostdin -hide_banner -loglevel error -f x11grab -draw_mouse 0 -framerate "$VF" -video_size "${VW}x${VH}" -i "$DISPLAY+0,0" -c:v libx264 -preset veryfast -tune zerolatency -profile:v main -pix_fmt yuv420p -b:v "${VB}k" -maxrate "${VB}k" -bufsize "$((VB/2))k" -g "$((VF*2))" -x264-params aud=1:repeat-headers=1 -f h264 "unix:$R/video.sock" 3<&- 4<&- 5>&- 6<&- </dev/null >/dev/null 2>"$R/ffmpeg.log" &',
    '        VPID=$!;;',
    '    esac',
    '  done ) 3<&- 4<&- 5>&- </dev/null >/dev/null 2>&1 &',
  ].join('\n') + '\n';
}

// The first byte of a video message to the app (0x02), before the flags, the time and the access unit.
const FRAME_VIDEO = 0x02;
// An access unit bigger than this is dropped (a runaway stream), not sent.
const AU_MAX = 8 * 1024 * 1024;
const START = Buffer.from([0, 0, 1]);
const NAL_IDR = 5;
const NAL_AUD = 9;

// Cuts an H.264 Annex B byte stream into access units. An access unit starts at its access unit delimiter (NAL type 9) and
// runs up to the next one; it is emitted then, with its start codes, and it is a key when it has an IDR slice (NAL type 5).
// Start codes may be split across chunks, 3 and 4 bytes both work, and the bytes before the first delimiter are dropped.
// end() emits the access unit in progress.
class H264Splitter extends EventEmitter {
  constructor() {
    super();
    // Bytes not yet emitted, and where the next start-code search begins.
    this.buf = Buffer.alloc(0);
    this.pos = 0;
    // Whether an access unit has started (its delimiter was seen), where it starts, and whether it has an IDR slice.
    this.begun = false;
    this.start = 0;
    this.key = false;
  }

  // Adds bytes, and emits every access unit that is now complete.
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      const at = this.buf.indexOf(START, this.pos);
      if (at < 0) {
        this.pos = Math.max(this.pos, this.buf.length - 2);
        break;
      }
      // The NAL header byte is not here yet: wait for more bytes before reading this start code.
      if (at + 3 >= this.buf.length) {
        this.pos = at;
        break;
      }
      // A four-byte start code (00 00 00 01) begins one byte earlier, and the access unit keeps it.
      const cut = at > 0 && this.buf[at - 1] === 0 ? at - 1 : at;
      const type = this.buf[at + 3] & 0x1f;
      if (type === NAL_AUD) {
        if (this.begun) this.emitAu(cut);
        this.begun = true;
        this.start = cut;
        this.key = false;
      } else if (type === NAL_IDR && this.begun) {
        this.key = true;
      }
      this.pos = at + 3;
    }
    this.trim();
  }

  // Emits the access unit that runs from its delimiter to end, unless it is too big.
  emitAu(end) {
    const data = this.buf.subarray(this.start, end);
    if (data.length > AU_MAX) return;
    this.emit('au', { data, key: this.key });
  }

  // Drops what is no longer needed: the bytes before the first delimiter, and an access unit that has grown too big.
  // What is kept is the last bytes that may start a start code, or the access unit in progress.
  trim() {
    if (this.begun && this.buf.length - this.start > AU_MAX) this.begun = false;
    if (!this.begun) {
      // One byte before the search position is kept too: it may be the zero that starts a four-byte start code.
      const keep = Math.max(0, Math.min(this.pos, this.buf.length - 2) - 1);
      this.buf = this.buf.subarray(keep);
      this.pos -= keep;
      return;
    }
    this.buf = this.buf.subarray(this.start);
    this.pos -= this.start;
    this.start = 0;
  }

  // The stream has ended: the access unit in progress is emitted as it is, and the splitter is empty again.
  end() {
    if (this.begun) this.emitAu(this.buf.length);
    this.begun = false;
    this.key = false;
    this.buf = Buffer.alloc(0);
    this.pos = 0;
    this.start = 0;
  }
}

// The app's copy of one access unit: byte 0 is 0x02, byte 1 is 1 for a key (0 otherwise), bytes 2 to 9 are the time in
// milliseconds (a float64, little endian, from Date.now when the unit was cut), and the rest is the access unit.
function frame(au, key, now) {
  const out = Buffer.allocUnsafe(10 + au.length);
  out[0] = FRAME_VIDEO;
  out[1] = key ? 1 : 0;
  out.writeDoubleLE(now, 2);
  au.copy(out, 10);
  return out;
}

module.exports = {
  DEFAULT_REAL_SITES, isRealSite, VIDEO_QUALITY, runLine, STOP_LINE, sizeLine, moveLine, buttonLine, RELEASE_LINE,
  XINPUT_PY, prelude, H264Splitter, frame, FRAME_VIDEO, AU_MAX,
};
