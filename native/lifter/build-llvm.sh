#!/usr/bin/env bash
# Cross-compile the LLVM libraries to wasm32.
set -euo pipefail
JOBS=${JOBS:-$(nproc)}

# Build only the libraries the lifter links (ninja adds their dependencies),
# with no backends. No install step: remill uses the LLVM build tree directly.
# No exception flags here: LLVM is built without C++ exceptions.
emcmake cmake -G Ninja -S /src/llvm-project/llvm -B /src/llvm-build \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS_RELEASE="-O1 -DNDEBUG" \
  -DCMAKE_C_FLAGS_RELEASE="-O1 -DNDEBUG" \
  -DLLVM_TARGETS_TO_BUILD="" \
  -DLLVM_HOST_TRIPLE=wasm32-unknown-emscripten \
  -DLLVM_NATIVE_TOOL_DIR=/native-tools \
  -DLLVM_ENABLE_THREADS=OFF -DLLVM_ENABLE_ZLIB=OFF -DLLVM_ENABLE_ZSTD=OFF \
  -DLLVM_ENABLE_LIBXML2=OFF -DLLVM_INCLUDE_TESTS=OFF \
  -DLLVM_INCLUDE_EXAMPLES=OFF -DLLVM_INCLUDE_BENCHMARKS=OFF
cmake --build /src/llvm-build -j "$JOBS" --target \
  LLVMSupport LLVMCore LLVMIRReader LLVMBitReader LLVMBitWriter LLVMPasses

