# syntax=docker/dockerfile:1
FROM alpine:3.22 AS build
RUN apk add --no-cache build-base git
WORKDIR /src
RUN git clone --depth 1 https://github.com/bellard/quickjs.git
WORKDIR /src/quickjs
RUN CFLAGS="-fno-pie -fno-builtin-fmod" LDFLAGS="-static -no-pie" \
    make -j"$(nproc)" qjs qjsc \
 && readelf -h qjs | grep -q 'Type:.*EXEC' \
 && ! readelf -l qjs | grep -q 'INTERP' \
 && ./qjs -e 'console.log("QuickJS OK")'

FROM scratch
COPY --from=build /src/quickjs/qjs /qjs
ENTRYPOINT ["/qjs"]