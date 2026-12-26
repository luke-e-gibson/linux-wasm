# syntax=docker/dockerfile:1
FROM alpine:3.22 AS build
RUN apk add --no-cache build-base git cmake linux-headers
WORKDIR /src
RUN git clone --depth 1 https://github.com/fastfetch-cli/fastfetch.git
WORKDIR /src/fastfetch
RUN cmake -B build -S . \
      -DCMAKE_BUILD_TYPE=Release \
      -DBINARY_LINK_TYPE=static \
      -DENABLE_LIBZFS=OFF \
      -DENABLE_DIRECTX_HEADERS=OFF \
      -DBUILD_FLASHFETCH=OFF
RUN cmake --build build -j"$(nproc)"

FROM scratch
COPY --from=build /src/fastfetch/build/fastfetch /fastfetch
ENTRYPOINT ["/fastfetch"]