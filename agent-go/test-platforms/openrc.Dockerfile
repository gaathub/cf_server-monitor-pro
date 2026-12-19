FROM alpine:3.22
RUN apk add --no-cache openrc curl ca-certificates coreutils tini && mkdir -p /run/openrc
# 容器网卡由 Docker 配置；OpenRC 的 net 依赖只确认容器已有网络，不改宿主机网络。
RUN printf '#!/sbin/openrc-run\ndescription="Docker configured network"\nstart() { ip link show eth0 >/dev/null; }\n' > /etc/init.d/net && chmod 755 /etc/init.d/net

# OpenRC 监督进程退出后必须由 PID 1 回收；tail 无法充当 init。仅 CI 镜像使用 tini。
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/bin/sh", "-c", "mkdir -p /run/openrc; touch /run/openrc/softlevel; exec tail -f /dev/null"]
