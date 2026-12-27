FROM debian:latest
RUN apt-get update && apt-get install -y --no-install-recommends fastfetch lua5.4 && rm -rf /var/lib/apt/lists/* && ln -sf lua5.4 /usr/bin/lua