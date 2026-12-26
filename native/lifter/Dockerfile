# syntax=docker/dockerfile:1
# remill-lift compiled to WebAssembly (runs under Node.js).
ARG EMSDK_VERSION=4.0.9
ARG LLVM_TAG=llvmorg-22.1.8
ARG REMILL_REF=66c488c9911fd9b368e4d0c9647d74239f8bba8b

FROM emscripten/emsdk:${EMSDK_VERSION} AS emsdk

# ---------- sources and tools ----------
FROM ubuntu:24.04 AS base
ARG LLVM_TAG
ARG REMILL_REF
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates cmake git gnupg lsb-release ninja-build python3 \
      python-is-python3 software-properties-common wget g++ \
 && wget -q https://apt.llvm.org/llvm.sh && bash llvm.sh 22 \
 && apt-get install -y --no-install-recommends llvm-22-dev \
 && rm -rf llvm.sh /var/lib/apt/lists/*
# sleigh's patch step runs `git am`, which needs an identity
RUN git config --global user.email docker@localhost \
 && git config --global user.name docker
RUN git clone https://github.com/lifting-bits/remill /work/remill \
 && git -C /work/remill checkout -q ${REMILL_REF}
RUN git clone --depth 1 --branch ${LLVM_TAG} \
      https://github.com/llvm/llvm-project /src/llvm-project

# ---------- native build: semantics bitcode, .sla specs, code generators ----------
FROM base AS native
ARG JOBS=4
WORKDIR /work/remill
ENV CC=clang-22 CXX=clang++-22
RUN LLVM_PREFIX="$(llvm-config-22 --prefix)" \
 && cmake -G Ninja -S dependencies -B dependencies/build \
      -DUSE_EXTERNAL_LLVM=ON -DCMAKE_PREFIX_PATH="$LLVM_PREFIX" \
 && cmake --build dependencies/build -j ${JOBS} \
 && cmake -G Ninja -B build -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_PREFIX_PATH="$LLVM_PREFIX;/work/remill/dependencies/install" \
      -DCMAKE_INSTALL_PREFIX=/opt/remill -DREMILL_ENABLE_TESTING=OFF \
 && cmake --build build -j ${JOBS} \
 && cmake --install build
RUN cmake -G Ninja -S /src/llvm-project/llvm -B /tmp/tblgen \
      -DCMAKE_BUILD_TYPE=Release -DLLVM_TARGETS_TO_BUILD="" \
 && cmake --build /tmp/tblgen -j ${JOBS} --target llvm-tblgen llvm-min-tblgen \
 && mkdir /native-tools \
 && cp /tmp/tblgen/bin/llvm-tblgen /tmp/tblgen/bin/llvm-min-tblgen /native-tools/ \
 && cp "$(find /work/remill/build -type f -name sleigh -executable | head -n1)" /native-tools/sleigh \
 && test -d /opt/remill/share/sleigh/specfiles \
 && test -d /opt/remill/share/remill/22/semantics

# ---------- cross build ----------
FROM base AS wasm
ARG JOBS=4
COPY --from=emsdk /emsdk /emsdk
ENV EMSDK=/emsdk EM_CONFIG=/emsdk/.emscripten \
    PATH=/emsdk:/emsdk/upstream/emscripten:$PATH
COPY --from=native /native-tools /native-tools
# One layer per step, so a failure in remill doesn't recompile LLVM.
COPY build-wasm-deps.sh /work/
RUN JOBS=${JOBS} bash /work/build-wasm-deps.sh
COPY build-llvm.sh /work/
RUN JOBS=${JOBS} bash /work/build-llvm.sh
COPY build-wasm.sh port.py BCCompiler.stub.cmake /work/
RUN JOBS=${JOBS} bash /work/build-wasm.sh

# ---------- just the files: docker build --target artifacts -o dist . ----------
FROM scratch AS artifacts
COPY --from=wasm /dist/bin /bin
COPY --from=wasm /dist/web /web
COPY --from=native /opt/remill/share /share

# ---------- runtime ----------
FROM node:22-bookworm-slim AS runtime
# Paths are compiled into the binary, so keep /opt/remill.
COPY --from=artifacts / /opt/remill/
# Fail the image build if the wasm lifter cannot actually lift.
RUN node /opt/remill/bin/remill-lift-22.js --arch amd64 --address 0x1000 \
      --bytes 4801d8c3 --ir_out /tmp/smoke.ll && test -s /tmp/smoke.ll
ENTRYPOINT ["node", "/opt/remill/bin/remill-lift-22.js"]
