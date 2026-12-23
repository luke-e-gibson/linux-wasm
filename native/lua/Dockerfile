# syntax=docker/dockerfile:1
FROM alpine:3.22 AS build
RUN apk add --no-cache build-base binutils wget
WORKDIR /src
RUN wget -O lua.tar.gz "https://www.lua.org/ftp/lua-5.4.8.tar.gz" \
 && tar xzf lua.tar.gz
WORKDIR /src/lua-5.4.8
RUN make linux MYCFLAGS="-fno-pie -fno-builtin-fmod" MYLDFLAGS="-static -no-pie" \
 && readelf -h src/lua | grep -q 'Type:.*EXEC' \
 && ! readelf -l src/lua | grep -q 'INTERP'

FROM scratch
COPY --from=build /src/lua-5.4.8/src/lua /lua
