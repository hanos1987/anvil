"""
voice-tts.py
Child process that runs Kyutai's Pocket TTS for Anvil's live voice, the voice the Project Manager
speaks with. server/voice-tts.js starts it and watches it. It reads requests on stdin (one JSON
object per line) and writes answers on stdout. Speech is streamed: the first audio chunk of a
sentence is sent as soon as the model makes it, so the voice starts before the sentence is done.

Protocol (newline-delimited JSON; stdout carries only protocol lines, logs go to stderr):
  start:    ready {type, device, sampleRate, voice, loadMs} once loaded and warm, or
            fatal {type, message} then exit code 2 when the load fails.
  generate: zero or more chunk {id, type, seq, pcm} (pcm is base64 of 16-bit little-endian mono),
            then exactly one done {id, type, chunks, audioMs, genMs, cancelled}, or error {id, type, message}.
  cancel:   the generation for that id stops at the next model chunk, or is dropped while queued;
            it ends with done and cancelled true. An unknown or finished id is ignored.
  ping:     pong {id, type}, answered at once, even while a sentence is being spoken.
  stdin closes: the process stops speaking and exits 0 without waiting for the model.

Requests are handled one at a time in arrival order. The model runs on the GPU (--device cuda)
or the CPU (--device cpu, with --threads torch threads).
"""
import argparse
import base64
import json
import os
import queue
import sys
import threading
import time

# Keep a private handle to the real stdout for the protocol. Then point fd 1 and sys.stdout at
# stderr, so nothing a library prints (Python or native code) can corrupt the protocol lines.
_PROTOCOL_FD = os.dup(1)
os.dup2(2, 1)
sys.stdout = sys.stderr
_protocol_out = os.fdopen(_PROTOCOL_FD, "w", buffering=1, encoding="utf-8")

import numpy as np  # noqa: E402
import torch  # noqa: E402
from pocket_tts import TTSModel  # noqa: E402

# Text spoken once after load so the first real sentence does not pay the warm-up cost. Not timed.
WARMUP = "Warming up the voice."
# Samples are scaled to this before the int16 conversion (the same scale the bench uses).
PCM_SCALE = 32767.0
# Exit code for a load failure, as the protocol says.
EXIT_FATAL = 2

# Protocol writes come from two threads (the reader answers ping and cancel), so they take this lock.
_write_lock = threading.Lock()
# Guards _waiting and _active. A job moves from _waiting to _active when the generator takes it.
_state_lock = threading.Lock()
# Requests that are queued and not started yet, by id.
_waiting = {}
# The request being spoken now, or None.
_active = None
# Requests in arrival order. None is the stop mark the reader puts after stdin closes.
_queue = queue.Queue()
# Set when stdin closes: no more sentences are started.
_closing = threading.Event()


class Job:
    """One generate request, from arrival to its done line."""

    def __init__(self, req_id, text):
        """
        Hold one request.
        @param req_id - the id the caller chose (echoed on every line for this request)
        @param text - the sentence to speak
        """
        self.id = req_id
        self.text = text
        # Set by cancel or by stdin closing. It is also the stop event the model checks.
        self.cancel = threading.Event()


def emit(obj):
    """
    Write one protocol line to the real stdout and flush it.
    If stdout is gone the parent has gone, so the process exits: it must not hold GPU memory.
    @param obj - a JSON-serializable dict
    """
    line = json.dumps(obj, separators=(",", ":"))
    try:
        with _write_lock:
            _protocol_out.write(line + "\n")
            _protocol_out.flush()
    except OSError:
        os._exit(0)


def log(msg):
    """
    Write one log line to stderr, where the server's journal keeps it.
    @param msg - text to write
    """
    print(f"voice-tts: {msg}", file=sys.stderr, flush=True)


def to_pcm(chunk):
    """
    Turn one model chunk (a float tensor) into 16-bit little-endian mono samples.
    Values are clipped to [-1, 1] first, so a loud peak never wraps around.
    @param chunk - 1-D float tensor from the model
    @returns numpy int16 array
    """
    samples = chunk.detach().float().cpu().numpy().reshape(-1)
    samples = np.clip(samples, -1.0, 1.0)
    return np.rint(samples * PCM_SCALE).astype("<i2")


def send_chunk(job_id, seq, pcm):
    """
    Send one audio chunk line for a request.
    @param job_id - the request id
    @param seq - position of this chunk within the request (0 is the first)
    @param pcm - numpy int16 samples
    """
    emit({"id": job_id, "type": "chunk", "seq": seq, "pcm": base64.b64encode(pcm.tobytes()).decode("ascii")})


def run_job(model, state, rate, job, coalesce_samples):
    """
    Speak one request: stream the model's chunks to the parent, then send done (or error).
    The first chunk goes out at once. Later chunks are joined until they hold at least
    coalesce_samples of audio, and the rest is sent before done. A cancel stops the stream at the
    next model chunk, and the audio not yet sent is dropped.
    @param model - the loaded TTSModel
    @param state - the voice state from get_state_for_audio_prompt
    @param rate - the model's sample rate (24000)
    @param job - the Job to speak
    @param coalesce_samples - how many samples later chunks must hold before they are sent
    """
    if not job.text or not str(job.text).strip():
        emit({"id": job.id, "type": "error", "message": "text is empty"})
        return
    started = time.perf_counter()
    seq = 0
    sent_samples = 0
    pending = []
    pending_count = 0
    gen = None
    try:
        # no_grad, not inference_mode: inference tensors made on this thread break the library's
        # in-place updates on its own worker threads (the error the bench hit).
        with torch.no_grad():
            gen = model.generate_audio_stream(state, job.text, stop=job.cancel)
            for chunk in gen:
                # Checked between model chunks: a cancel (or a closing stdin) drops the rest.
                if job.cancel.is_set():
                    break
                pcm = to_pcm(chunk)
                if seq == 0:
                    send_chunk(job.id, seq, pcm)
                    seq += 1
                    sent_samples += pcm.size
                    continue
                pending.append(pcm)
                pending_count += pcm.size
                if pending_count >= coalesce_samples:
                    joined = np.concatenate(pending)
                    send_chunk(job.id, seq, joined)
                    seq += 1
                    sent_samples += joined.size
                    pending = []
                    pending_count = 0
            if pending and not job.cancel.is_set():
                joined = np.concatenate(pending)
                send_chunk(job.id, seq, joined)
                seq += 1
                sent_samples += joined.size
    except Exception as e:  # a bad sentence must not stop the process
        log(f"generate {job.id} failed: {e!r}")
        emit({"id": job.id, "type": "error", "message": str(e) or repr(e)})
        return
    finally:
        if gen is not None:
            gen.close()
    gen_ms = (time.perf_counter() - started) * 1000.0
    emit({
        "id": job.id,
        "type": "done",
        "chunks": seq,
        "audioMs": int(round(sent_samples * 1000.0 / rate)),
        "genMs": int(round(gen_ms)),
        "cancelled": job.cancel.is_set(),
    })


def cancel_job(req_id):
    """
    Cancel a request. A queued one is dropped and answered with done at once. The one being spoken
    is told to stop, and its own loop answers. An unknown or finished id does nothing.
    @param req_id - the id to cancel
    """
    with _state_lock:
        queued = _waiting.pop(req_id, None)
        if queued is not None:
            queued.cancel.set()
        elif _active is not None and _active.id == req_id:
            _active.cancel.set()
            return
        else:
            return
    emit({"id": req_id, "type": "done", "chunks": 0, "audioMs": 0, "genMs": 0, "cancelled": True})


def queue_job(req_id, text):
    """
    Accept a generate request from stdin and put it in line.
    A request whose id is already waiting or speaking is refused with an error.
    @param req_id - the id the caller chose
    @param text - the sentence to speak
    """
    job = Job(req_id, text)
    with _state_lock:
        busy = req_id in _waiting or (_active is not None and _active.id == req_id)
        if not busy:
            _waiting[req_id] = job
    if busy:
        emit({"id": req_id, "type": "error", "message": f"id {req_id} is already in use"})
        return
    _queue.put(job)


def handle_line(line):
    """
    Act on one request line from stdin.
    @param line - one line of JSON text
    """
    try:
        req = json.loads(line)
    except ValueError as e:
        emit({"type": "error", "message": f"bad request line: {e}"})
        return
    if not isinstance(req, dict):
        emit({"type": "error", "message": "request must be a JSON object"})
        return
    req_id = req.get("id")
    op = req.get("op")
    if op == "ping":
        emit({"id": req_id, "type": "pong"})
    elif op == "cancel":
        cancel_job(req_id)
    elif op == "generate":
        if not isinstance(req_id, (int, str)) or isinstance(req_id, bool):
            emit({"type": "error", "message": "generate needs an id (number or string)"})
            return
        text = req.get("text")
        if not isinstance(text, str):
            emit({"id": req_id, "type": "error", "message": "text must be a string"})
            return
        queue_job(req_id, text)
    else:
        emit({"id": req_id, "type": "error", "message": f"unknown op {op!r}"})


def read_requests():
    """
    Read stdin on its own thread until it closes. Each line is handled as it arrives, so a cancel
    gets through while a sentence is still being spoken. On close, the speaking one is stopped and
    the main thread is told to exit.
    """
    try:
        for raw in sys.stdin:
            line = raw.strip()
            if line:
                handle_line(line)
    except (OSError, ValueError):
        pass
    _closing.set()
    with _state_lock:
        if _active is not None:
            _active.cancel.set()
    _queue.put(None)


def load_model(device, voice, threads):
    """
    Load the English model and the voice on the device, then run one untimed warm-up sentence.
    @param device - 'cuda' or 'cpu'
    @param voice - built-in voice name, e.g. 'alba'
    @param threads - torch CPU threads (ignored on CUDA)
    @returns (model, state, load_ms)
    """
    if device == "cuda":
        # The GPU child is the first thing the kernel should kill under memory pressure.
        try:
            with open("/proc/self/oom_score_adj", "w") as f:
                f.write("500")
        except OSError:
            pass
    else:
        torch.set_num_threads(threads)
    started = time.perf_counter()
    # Not under inference_mode: the library runs part of generation on its own threads, and
    # inference tensors made here would break its in-place updates there.
    model = TTSModel.load_model(language="english")
    model.to(device)
    state = model.get_state_for_audio_prompt(voice)
    load_ms = int(round((time.perf_counter() - started) * 1000.0))
    for _ in model.generate_audio_stream(state, WARMUP):
        pass
    return model, state, load_ms


def parse_args():
    """
    Read the command line flags.
    @returns argparse namespace with device, voice, threads and coalesce_ms
    """
    p = argparse.ArgumentParser(description="Pocket TTS for Anvil's live voice")
    p.add_argument("--device", choices=["cuda", "cpu"], required=True)
    p.add_argument("--voice", default="alba", help="built-in voice name")
    p.add_argument("--threads", type=int, default=6, help="torch CPU threads (cpu only)")
    p.add_argument("--coalesce-ms", type=int, default=120, help="audio joined into one later chunk, in ms")
    return p.parse_args()


def main():
    """
    Load the model, say ready, then speak requests in arrival order until stdin closes.
    A load failure says fatal and exits with code 2.
    """
    global _active
    args = parse_args()
    # The reader starts first, so a stdin close during the load is seen at once, and requests
    # that arrive during the load wait in line.
    threading.Thread(target=read_requests, daemon=True).start()
    try:
        if args.device == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("CUDA is not available to torch in this process")
        model, state, load_ms = load_model(args.device, args.voice, args.threads)
    except Exception as e:
        emit({"type": "fatal", "message": str(e) or repr(e)})
        log(f"load failed: {e!r}")
        sys.exit(EXIT_FATAL)

    rate = int(model.sample_rate)
    coalesce_samples = int(round(rate * max(0, args.coalesce_ms) / 1000.0))
    emit({"type": "ready", "device": args.device, "sampleRate": rate, "voice": args.voice, "loadMs": load_ms})
    log(f"ready on {args.device}, voice {args.voice}, load {load_ms} ms")

    while True:
        job = _queue.get()
        if job is None or _closing.is_set():
            break
        with _state_lock:
            # A job cancelled while queued was already answered and removed.
            if _waiting.get(job.id) is not job:
                continue
            del _waiting[job.id]
            _active = job
        try:
            run_job(model, state, rate, job, coalesce_samples)
        finally:
            with _state_lock:
                _active = None
    _protocol_out.flush()
    log("stdin closed, exiting")
    # The library starts worker threads of its own. Exit without waiting for them, so GPU memory
    # is given back now.
    os._exit(0)


if __name__ == "__main__":
    main()
