#!/usr/bin/env bash
set -euo pipefail
JOBS=${JOBS:-$(nproc)}
# Incremental: add the WebAssembly backend and lld to the existing LLVM build.
cmake -S /src/llvm-project/llvm -B /src/llvm-build -DLLVM_TARGETS_TO_BUILD=WebAssembly \
  -DLLVM_ENABLE_PROJECTS=lld -DLLD_BUILD_TOOLS=OFF
cmake --build /src/llvm-build -j "$JOBS" --target lldWasm lldCommon \
  LLVMWebAssemblyCodeGen LLVMWebAssemblyAsmParser LLVMWebAssemblyDesc \
  LLVMWebAssemblyInfo LLVMPasses LLVMIRReader

emcmake cmake -G Ninja -S /irc -B /tmp/irc -DCMAKE_BUILD_TYPE=Release \
  -DLLVM_DIR=/src/llvm-build/lib/cmake/llvm \
  -DLLD_DIR=/src/llvm-build/lib/cmake/lld
cmake --build /tmp/irc -j "$JOBS"

mkdir -p /out
cp /tmp/irc/irc.js /tmp/irc/irc.wasm /out/
/emsdk/upstream/bin/clang --target=wasm32-unknown-unknown -O2 -ffreestanding \
  -fno-builtin -mbulk-memory -c /irc/runtime.c -o /out/runtime.o
embuilder build libcompiler_rt   # 128-bit multiply/divide helpers
cp "$(em-config CACHE)/sysroot/lib/wasm32-emscripten/libcompiler_rt.a" /out/builtins.a
