#!/usr/bin/env bash
# Sets up the CUDA build of sherpa-onnx for Anvil's voice (speech on the desktop 3090).
# Run as root from the Anvil folder, with the two library folders named (see below):
#   sudo env ANVIL_CUDNN_LIB=<folder> ANVIL_CURAND_LIB=<folder> ./scripts/setup-voice-gpu.sh
# Safe to run again: every step checks what is already there. This script never starts
# a CUDA session, so it does not touch the GPU.
#
# What it builds, all under /opt/anvil-models/sherpa-onnx-gpu/ (not in the repo):
#   dl-v1.13.8-cuda12/        the release tarball, checked against its sha256
#   sherpa-v1.13.8-cuda12/    the tarball unpacked (lib/ has the GPU C API and onnxruntime)
#   runtime/node_modules/     the npm JS package plus the Node addon, with the GPU libraries
#                             next to the addon (its RUNPATH is $ORIGIN)
#   cuda12-libs/              symlinks to the CUDA 12 runtime, cuBLAS, cuRAND and cuDNN 9
#                             that the machine already has (the child sets LD_LIBRARY_PATH to this)
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "run as root: sudo $0" >&2
  exit 1
fi

# The two CUDA library folders differ from machine to machine, so the repo does not set them.
if [ -z "${ANVIL_CUDNN_LIB:-}" ] || [ -z "${ANVIL_CURAND_LIB:-}" ]; then
  cat >&2 <<'EOF'
setup-voice-gpu: set ANVIL_CUDNN_LIB and ANVIL_CURAND_LIB first.
  ANVIL_CUDNN_LIB   the folder that holds libcudnn*.so.9
  ANVIL_CURAND_LIB  the folder that holds libcurand.so.10
  Both come from the NVIDIA wheels: pip install nvidia-cudnn-cu12 nvidia-curand-cu12 (in any venv).
  Then: sudo env ANVIL_CUDNN_LIB=<folder> ANVIL_CURAND_LIB=<folder> ./scripts/setup-voice-gpu.sh
EOF
  exit 1
fi

VERSION=1.13.8
TARBALL=sherpa-onnx-v1.13.8-cuda-12.x-cudnn-9.x-onnxruntime1.28.2-linux-x64-gpu.tar.bz2
URL=https://github.com/k2-fsa/sherpa-onnx/releases/download/v$VERSION/$TARBALL
SHA256=2132af1ae8c84c84f86ac091e4311839287851d2bf5e660332ebce3898a1e0b2

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NPM=$REPO/node_modules
GPU_ROOT=/opt/anvil-models/sherpa-onnx-gpu

# Existing CUDA 12 libraries on this box, linked (not copied) into cuda12-libs.
CUDA_LIB=/usr/local/cuda-12.8/targets/x86_64-linux/lib
CUDNN_LIB=$ANVIL_CUDNN_LIB
CURAND_LIB=$ANVIL_CURAND_LIB

DL=$GPU_ROOT/dl-v$VERSION-cuda12
SRC=$GPU_ROOT/sherpa-v$VERSION-cuda12
RT=$GPU_ROOT/runtime/node_modules
CL=$GPU_ROOT/cuda12-libs

die() {
  echo "setup-voice-gpu: $*" >&2
  exit 1
}

# 0. The npm package this build must match.
installed=$(node -p "require('$NPM/sherpa-onnx-node/package.json').version" 2>/dev/null || echo none)
[ "$installed" = "$VERSION" ] || die "sherpa-onnx-node is $installed in $NPM, need $VERSION (npm ci first)"

# 1. Download the tarball (skipped when it is already there with the right hash).
mkdir -p "$DL"
if [ ! -f "$DL/sherpa-gpu.tar.bz2" ] || ! echo "$SHA256  $DL/sherpa-gpu.tar.bz2" | sha256sum -c --status 2>/dev/null; then
  curl -fL --retry 3 -o "$DL/sherpa-gpu.tar.bz2.part" "$URL"
  mv "$DL/sherpa-gpu.tar.bz2.part" "$DL/sherpa-gpu.tar.bz2"
fi
echo "$SHA256  $DL/sherpa-gpu.tar.bz2" | sha256sum -c --status || die "sha256 mismatch for $DL/sherpa-gpu.tar.bz2"

# 2. Unpack it (the archive has one top folder; strip it). Only when the GPU library is missing.
if [ ! -f "$SRC/lib/libonnxruntime_providers_cuda.so" ]; then
  mkdir -p "$SRC"
  tar -C "$SRC" --strip-components=1 -xjf "$DL/sherpa-gpu.tar.bz2"
fi

# 3. Runtime tree: the JS package and the addon, with the GPU C API and onnxruntime beside the addon.
mkdir -p "$RT/sherpa-onnx-node" "$RT/sherpa-onnx-linux-x64"
cp -a "$NPM/sherpa-onnx-node/." "$RT/sherpa-onnx-node/"
cp -a "$NPM/sherpa-onnx-linux-x64/index.js" "$NPM/sherpa-onnx-linux-x64/package.json" \
  "$NPM/sherpa-onnx-linux-x64/sherpa-onnx.node" "$RT/sherpa-onnx-linux-x64/"
for f in libsherpa-onnx-c-api.so libonnxruntime.so libonnxruntime_providers_cuda.so libonnxruntime_providers_shared.so; do
  cp -L "$SRC/lib/$f" "$RT/sherpa-onnx-linux-x64/$f"
done

# 4. CUDA 12 libraries the GPU onnxruntime loads at run time, as links into the existing installs.
mkdir -p "$CL"
link() { # link <source file> <name in cuda12-libs>
  [ -e "$1" ] || die "missing library: $1"
  ln -sfn "$1" "$CL/$2"
}
link "$CUDA_LIB/libcudart.so.12.8.90" libcudart.so.12
link "$CUDA_LIB/libcublas.so.12.8.5.5" libcublas.so.12
link "$CUDA_LIB/libcublasLt.so.12.8.5.5" libcublasLt.so.12
link "$CURAND_LIB/libcurand.so.10" libcurand.so.10
for f in "$CUDNN_LIB"/libcudnn*.so.9; do
  link "$f" "$(basename "$f")"
done

# 5. Check that every library resolves. Nothing is loaded into a GPU context here.
missing=$(LD_LIBRARY_PATH="$CL" ldd "$RT/sherpa-onnx-linux-x64/libonnxruntime_providers_cuda.so" | grep "not found" || true)
[ -z "$missing" ] || die "CUDA provider cannot find: $missing"
missing=$(ldd "$RT/sherpa-onnx-linux-x64/sherpa-onnx.node" | grep "not found" || true)
[ -z "$missing" ] || die "addon cannot find: $missing"
ldd "$RT/sherpa-onnx-linux-x64/sherpa-onnx.node" | grep -q "$RT/sherpa-onnx-linux-x64/libsherpa-onnx-c-api.so" \
  || die "addon does not load the GPU C API from $RT"

echo "setup-voice-gpu: ready"
echo "  tarball sha256 $SHA256 ($VERSION, CUDA 12, cuDNN 9)"
echo "  addon dir      $RT/sherpa-onnx-linux-x64"
echo "  node package   $RT/sherpa-onnx-node (load with require() from that path)"
echo "  CUDA libs      $CL (set LD_LIBRARY_PATH to it for the child process)"
