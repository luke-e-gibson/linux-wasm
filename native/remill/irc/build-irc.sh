#!/usr/bin/env bash
set -euo pipefail
emcmake cmake -G Ninja -S /irc -B /tmp/irc -DCMAKE_BUILD_TYPE=Release \
  -DLLVM_DIR=/src/llvm-build/lib/cmake/llvm \
  -DLLD_DIR=/src/llvm-build/lib/cmake/lld
cmake --build /tmp/irc -j "${JOBS:-4}"
mkdir -p /out
cp /tmp/irc/irc.js /tmp/irc/irc.wasm /out/
embuilder build libcompiler_rt   # 128-bit multiply/divide helpers
cp "$(em-config CACHE)/sysroot/lib/wasm32-emscripten/libcompiler_rt.a" /out/builtins.a
