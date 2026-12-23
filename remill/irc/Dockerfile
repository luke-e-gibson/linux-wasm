# syntax=docker/dockerfile:1
# Needs the lifter's build stage tagged first:
#   docker build --target wasm -t remill-wasm-build ..
FROM remill-wasm-build AS build
ARG JOBS=4
COPY . /irc
RUN JOBS=${JOBS} bash /irc/build-irc.sh

FROM scratch
COPY --from=build /out /
