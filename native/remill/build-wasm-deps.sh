#!/usr/bin/env bash
# Cross-compile XED, gflags and glog to wasm32.
set -euo pipefail
PREFIX=${PREFIX:-/opt/wasm}
SRC=${SRC:-/src}
JOBS=${JOBS:-$(nproc)}
FLAGS="-fwasm-exceptions"
mkdir -p "$SRC" "$PREFIX/lib/cmake/XED" && cd "$SRC"

clone() { # url ref dir
  [ -d "$3" ] || { git clone -q "$1" "$3" && git -C "$3" checkout -q "$2"; }
}
cm() { # srcdir extra-args...
  local s=$1; shift
  emcmake cmake -G Ninja -S "$s" -B "$s/build-wasm" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" \
    -DCMAKE_PREFIX_PATH="$PREFIX" -DCMAKE_FIND_ROOT_PATH="$PREFIX" \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DBUILD_SHARED_LIBS=OFF \
    -DCMAKE_C_FLAGS="$FLAGS" -DCMAKE_CXX_FLAGS="$FLAGS" "$@"
  cmake --build "$s/build-wasm" -j "$JOBS"
  cmake --install "$s/build-wasm"
}

# Versions match remill's dependencies/ directory.
clone https://github.com/intelxed/mbuild v2024.11.04 mbuild
clone https://github.com/intelxed/xed v2025.06.08 xed
(cd xed && python3 mfile.py install --install-dir="$SRC/xed/kit" \
   --cc=emcc --cxx=em++ --ar=emar --compiler=clang --host-cpu=ia32 \
   --static --opt=2 -j "$JOBS")
cp -r xed/kit/include xed/kit/lib "$PREFIX/"
cp "${XED_CONFIG:-/work/remill/dependencies/XEDConfig.cmake.in}" "$PREFIX/lib/cmake/XED/XEDConfig.cmake"

clone https://github.com/gflags/gflags 52e94563eba1968783864942fedf6e87e3c611f4 gflags
cm gflags
clone https://github.com/google/glog v0.7.1 glog
cm glog -DBUILD_TESTING=OFF -DWITH_UNWIND=none -DGFLAGS_USE_TARGET_NAMESPACE=ON

