# syntax=docker/dockerfile:1
# Static, non-PIE BusyBox with the default applet set, linked against musl.
#   docker build --output public busybox
FROM alpine:3.22 AS build
RUN apk add --no-cache build-base linux-headers wget bzip2 perl
RUN wget https://busybox.net/downloads/busybox-1.36.1.tar.bz2 \
 && tar xjf busybox-1.36.1.tar.bz2
WORKDIR /busybox-1.36.1
RUN make defconfig \
 && sed -i -e 's/^# CONFIG_STATIC is not set/CONFIG_STATIC=y/' \
      -e 's/^# CONFIG_FEATURE_SH_STANDALONE is not set/CONFIG_FEATURE_SH_STANDALONE=y/' \
      -e 's/^# CONFIG_FEATURE_SH_NOFORK is not set/CONFIG_FEATURE_SH_NOFORK=y/' \
      -e 's/^CONFIG_TC=y/# CONFIG_TC is not set/' \
      -e 's/^CONFIG_EXTRA_CFLAGS=.*/CONFIG_EXTRA_CFLAGS="-fno-pie"/' \
      -e 's/^CONFIG_EXTRA_LDFLAGS=.*/CONFIG_EXTRA_LDFLAGS="-no-pie"/' .config \
 && yes "" | make oldconfig \
 && grep -qx 'CONFIG_BUSYBOX=y' .config \
 && grep -qx 'CONFIG_ECHO=y' .config \
 && grep -qx 'CONFIG_LS=y' .config \
 && grep -qx 'CONFIG_FEATURE_SH_STANDALONE=y' .config \
 && grep -qx 'CONFIG_FEATURE_SH_NOFORK=y' .config \
 && make -j4 \
 && ./busybox --list > /busybox-applets

FROM scratch
# The unstripped binary keeps function names for the compile log.
COPY --from=build /busybox-1.36.1/busybox_unstripped /busybox.elf
COPY --from=build /busybox-applets /busybox-applets
