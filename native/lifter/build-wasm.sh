#!/usr/bin/env bash
# Cross-compile remill-lift to wasm32.
set -euo pipefail
JOBS=${JOBS:-$(nproc)}

cd /work/remill
python3 /work/port.py
cp /work/BCCompiler.stub.cmake cmake/BCCompiler.cmake

EH="-fwasm-exceptions"
emcmake cmake -G Ninja -S . -B build-wasm \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/opt/remill \
  -DCMAKE_PREFIX_PATH=/opt/wasm -DCMAKE_FIND_ROOT_PATH=/opt/wasm \
  -DLLVM_DIR=/src/llvm-build/lib/cmake/llvm \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
  -DREMILL_ENABLE_TESTING=OFF -DSLEIGH_EXECUTABLE=/native-tools/sleigh \
  -DCMAKE_CXX_FLAGS="$EH" \
  -DCMAKE_EXE_LINKER_FLAGS="$EH -sNODERAWFS=1 -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB -sEXIT_RUNTIME=1"
cmake --build build-wasm -j "$JOBS" --target remill-lift-22

mkdir -p /dist/bin
cp build-wasm/bin/lift/remill-lift-22.{js,wasm} /dist/bin/

# Relink the same objects for browsers: ES module, in-memory filesystem.
cmake -B build-wasm -DCMAKE_EXE_LINKER_FLAGS="$EH -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sFORCE_FILESYSTEM=1 -sEXPORTED_RUNTIME_METHODS=FS,callMain -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB --profiling-funcs -sASSERTIONS=1 -sSTACK_OVERFLOW_CHECK=2"
cmake --build build-wasm -j "$JOBS" --target remill-lift-22
mkdir -p /dist/web
cp build-wasm/bin/lift/remill-lift-22.{js,wasm} /dist/web/
