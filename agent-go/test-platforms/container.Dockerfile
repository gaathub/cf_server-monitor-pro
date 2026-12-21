ARG IMAGE=debian:bookworm-slim
FROM ${IMAGE}
RUN if command -v apk >/dev/null; then apk add --no-cache curl ca-certificates coreutils tini; \
    else apt-get update && apt-get install -y --no-install-recommends curl ca-certificates coreutils tini && rm -rf /var/lib/apt/lists/*; fi
# 模拟已有业务容器，不安装 systemd/OpenRC，也不开放特权或可写 cgroup。
CMD ["sh", "-c", "exec tini -- tail -f /dev/null"]
