#!/usr/bin/env bash
# Sets up Kyutai's Pocket TTS for Anvil's live voice (the Project Manager's speech, on the
# desktop 3090 or the CPU). Run it from the repo folder, on the CPU:
#   systemd-run --scope -p MemoryMax=6G nice -n 10 bash scripts/setup-voice-pocket.sh
# Safe to run again: every step checks what is already there. This script never starts a
# CUDA session, so it does not touch the GPU.
#
# What it builds, all under /opt/anvil-models/pocket-tts/ (not in the repo):
#   venv/   Python 3.12 with pocket-tts 4.0.1 and torch 2.14.1, the same versions as the bench
#           venv in /opt/anvil-models/tts-candidates/pocket-venv. Made with uv when uv exists
#           (it shares uv's cache, so torch is not downloaded again), else with python3.12 -m venv.
#   hf/     the Hugging Face cache: the English model and the alba voice. The server runs with
#           HF_HUB_OFFLINE=1, so it never downloads anything while it runs.
set -euo pipefail

ROOT=/opt/anvil-models/pocket-tts
VENV=$ROOT/venv
HF_DIR=$ROOT/hf
VOICE=alba

# The pins. Everything else is resolved by uv or pip.
PINS=(
  pocket-tts==4.0.1
  torch==2.14.1
  numpy==2.5.4
  scipy==1.18.1
  safetensors==0.8.0
  sentencepiece==0.2.2
  tokenizers==0.23.3
  huggingface-hub==2.3.0
)

# The loader, used both to fetch the weights (online) and to check an offline load.
LOAD_PY='
import sys, time
from pocket_tts import TTSModel
t = time.perf_counter()
model = TTSModel.load_model(language="english")
state = model.get_state_for_audio_prompt(sys.argv[1])
print(f"pocket-tts: english model and voice {sys.argv[1]} loaded in {time.perf_counter() - t:.1f} s, "
      f"sample rate {model.sample_rate}")
'

die() {
  echo "setup-voice-pocket: $*" >&2
  exit 1
}

# 0. Find uv (the copy the bench used first, then one on PATH) and Python 3.12.
UV=""
for cand in /opt/anvil-models/tts-candidates/uvtool/bin/uv "$(command -v uv 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    UV=$cand
    break
  fi
done
PY312=$(command -v python3.12 2>/dev/null || true)
if [ -z "$UV" ] && [ -z "$PY312" ]; then
  die "need uv or python3.12 on this box"
fi
echo "setup-voice-pocket: installer $([ -n "$UV" ] && echo "uv $UV" || echo "python3.12 -m venv $PY312")"

# 1. The virtual environment, Python 3.12.
mkdir -p "$ROOT"
if [ ! -x "$VENV/bin/python" ]; then
  if [ -n "$UV" ]; then
    "$UV" venv --python 3.12 "$VENV"
  else
    "$PY312" -m venv "$VENV"
  fi
fi
"$VENV/bin/python" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 12) else 1)' \
  || die "$VENV is not Python 3.12, delete it and run again"

# 2. The pinned packages. Already-installed pins are skipped by both installers.
if [ -n "$UV" ]; then
  "$UV" pip install --python "$VENV/bin/python" "${PINS[@]}"
else
  "$VENV/bin/python" -m pip install "${PINS[@]}"
fi
"$VENV/bin/python" -I -c '
import sys
from importlib.metadata import version
want = {"pocket-tts": "4.0.1", "torch": "2.14.1"}
bad = [k for k, v in want.items() if version(k).split("+")[0] != v]
sys.exit(0 if not bad else 1)
' || die "installed pocket-tts or torch is not the pinned version"

# 3. The weights and the alba voice, fetched online into HF_HOME (not offline, so they are downloaded once).
mkdir -p "$HF_DIR"
echo "setup-voice-pocket: fetching the english model and voice $VOICE into $HF_DIR"
HF_HOME=$HF_DIR HF_HUB_OFFLINE=0 "$VENV/bin/python" -I -c "$LOAD_PY" "$VOICE" \
  || die "download failed; run again when the box can reach huggingface.co"

# 4. Check that an offline load works from the local cache alone.
HF_HOME=$HF_DIR HF_HUB_OFFLINE=1 "$VENV/bin/python" -I -c "$LOAD_PY" "$VOICE" \
  || die "offline load failed: $HF_DIR is missing files"

echo "setup-voice-pocket: ready"
echo "  venv           $VENV (pocket-tts 4.0.1, torch 2.14.1; $("$VENV/bin/python" -I -c 'import torch; print(torch.__version__)'))"
echo "  weights, voice $HF_DIR (use HF_HOME=$HF_DIR and HF_HUB_OFFLINE=1)"
echo "  disk           venv $(du -sh "$VENV" | cut -f1), hf $(du -sh "$HF_DIR" | cut -f1)"
