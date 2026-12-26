# syntax=docker/dockerfile:1
# Compile the guest execution runtime to a wasm32 relocatable object.
ARG EMSDK_VERSION=4.0.9
FROM emscripten/emsdk:${EMSDK_VERSION} AS build
COPY runtime.c /work/runtime.c
RUN mkdir -p /out \
 && /emsdk/upstream/bin/clang --target=wasm32-unknown-unknown -O2 -ffreestanding \
      -fno-builtin -mbulk-memory -c /work/runtime.c -o /out/runtime.o

FROM scratch
COPY --from=build /out /
