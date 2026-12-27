FROM alpine:latest AS BUILD
RUN apk add --no-cache fastfetch lua

FROM busybox:latest
RUN mkdir -p /usr/bin
COPY --from=BUILD /usr/bin/fastfetch /usr/bin/fastfetch
COPY --from=BUILD /usr/bin/lua /usr/bin/lua