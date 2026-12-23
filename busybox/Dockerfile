# syntax=docker/dockerfile:1
# Static, non-PIE BusyBox with only `echo`, linked against musl.
#   docker build --output public busybox
FROM alpine:3.22 AS build
RUN apk add --no-cache build-base linux-headers wget bzip2 perl
RUN wget https://busybox.net/downloads/busybox-1.36.1.tar.bz2 \
 && tar xjf busybox-1.36.1.tar.bz2
WORKDIR /busybox-1.36.1
RUN make allnoconfig \
 && sed -i -e 's/^# CONFIG_STATIC is not set/CONFIG_STATIC=y/' \
      -e 's/^# CONFIG_BUSYBOX is not set/CONFIG_BUSYBOX=y/' \
      -e 's/^# CONFIG_ECHO is not set/CONFIG_ECHO=y/' \
      -e 's/^CONFIG_EXTRA_CFLAGS=.*/CONFIG_EXTRA_CFLAGS="-fno-pie"/' \
      -e 's/^CONFIG_EXTRA_LDFLAGS=.*/CONFIG_EXTRA_LDFLAGS="-no-pie"/' .config \
 && yes "" | make oldconfig && make -j4

FROM scratch
# The unstripped binary keeps function names for the compile log.
COPY --from=build /busybox-1.36.1/busybox_unstripped /busybox
