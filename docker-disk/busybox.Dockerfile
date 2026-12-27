FROM alpine:latest AS BUILD
RUN apk add --no-cache fastfetch

FROM busybox:latest
RUN mkdir -p /usr/bin
COPY --from=BUILD /usr/bin/fastfetch /usr/bin/fastfetch
