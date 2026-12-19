ARG IMAGE=debian:bookworm-slim
FROM ${IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv curl ca-certificates coreutils && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
