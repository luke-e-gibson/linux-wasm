# syntax=docker/dockerfile:1
# Native precache baker. The build stage reuses the pinned Remill sources and
# the LLVM 22 toolchain from the remill wasm builder, compiles Remill natively,
# and then builds the C++ precache tool against it.
ARG JOBS=4
FROM remill-wasm-build AS build
ARG JOBS

# The wasm stage applied port.py in-place; restore the pristine Remill source
# for the native build.
RUN git -C /work/remill checkout -- . \
 && rm -rf /work/remill/build-wasm

RUN CC=clang-22 CXX=clang++-22 LLVM_PREFIX="$(llvm-config-22 --prefix)" \
 && cmake -G Ninja -S /work/remill/dependencies -B /work/remill/dependencies/build-native \
      -DUSE_EXTERNAL_LLVM=ON -DCMAKE_PREFIX_PATH="$LLVM_PREFIX" \
 && cmake --build /work/remill/dependencies/build-native -j "${JOBS}" \
 && cmake -G Ninja -S /work/remill -B /work/remill/build-native \
      -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_PREFIX_PATH="$LLVM_PREFIX;/work/remill/dependencies/install" \
      -DCMAKE_INSTALL_PREFIX=/opt/remill -DREMILL_ENABLE_TESTING=OFF \
 && cmake --build /work/remill/build-native -j "${JOBS}" \
 && cmake --install /work/remill/build-native

# The remaining build-time assets: semantics bitcode plus the wasm builtins
# archive used by wasm-ld.
RUN mkdir -p /opt/precache-assets \
 && cp /opt/remill/share/remill/22/semantics/amd64.bc /opt/precache-assets/amd64.bc \
 && embuilder build libcompiler_rt \
 && cp "$(em-config CACHE)/sysroot/lib/wasm32-emscripten/libcompiler_rt.a" \
      /opt/precache-assets/builtins.a

COPY CMakeLists.txt precache.cpp /src/precache/
RUN cmake -G Ninja -S /src/precache -B /tmp/precache-build -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_PREFIX_PATH="/opt/remill;/work/remill/dependencies/install;/usr/lib/llvm-22" \
 && cmake --build /tmp/precache-build -j "${JOBS}"

# Collect the binary, wasm-ld and all shared libraries it needs for the slim
# runtime image.
RUN set -eux; \
    mkdir -p /runtime-libs/usr/local/bin; \
    cp /tmp/precache-build/precache /runtime-libs/usr/local/bin/precache; \
    cp -L "$(readlink -f /usr/bin/wasm-ld-22)" /runtime-libs/usr/local/bin/wasm-ld-22; \
    for f in $(ldd /tmp/precache-build/precache /usr/bin/wasm-ld-22 \
        | awk '/=> \// { print $3 } /^[[:space:]]*\/lib/ { print $1 }' | sort -u); do \
      case "$f" in \
        /lib64/*) continue ;; \
        /lib/*) dest="/usr$f" ;; \
        *) dest="$f" ;; \
      esac; \
      mkdir -p "/runtime-libs$(dirname "$dest")"; \
      cp -L "$f" "/runtime-libs$dest"; \
    done

# Minimal runtime image: the precache binary, its assets, and the shared
# libraries required by the binary and wasm-ld.
FROM ubuntu:24.04 AS runtime
COPY --from=build /runtime-libs/ /
COPY --from=build /opt/precache-assets/ /opt/precache-assets/
WORKDIR /work
ENTRYPOINT ["precache"]
