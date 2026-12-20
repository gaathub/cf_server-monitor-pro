#!/bin/sh
# 由已认证后台注入固定版本和摘要；配置通过标准输入传递，禁止 set -x。
set -eu
umask 077
CFMON_RELEASE_VERSION=@VERSION@
URL_AMD64=@URL_AMD64@
SHA_AMD64=@SHA_AMD64@
URL_ARM64=@URL_ARM64@
SHA_ARM64=@SHA_ARM64@
ROOT=/opt/cfmonitor
BIN=$ROOT/cfmonitor
CONFIG=$ROOT/config.json
BACKUPS=$ROOT/backups
LOCK=/run/cfmonitor-install.lock
LOG=$ROOT/install.log
PENDING=$ROOT/pending-upgrade
LEGACY_BACKUPS=/var/lib/cfmonitor/backups
LEGACY_PENDING=/var/lib/cfmonitor/pending-upgrade
PENDING_FILE=$PENDING
TMP=
BACKUP=
SWITCHED=0
COMPLETE=0
STEP=检查系统

say() { printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" | tee -a "$LOG"; }
service_action() {
  if [ "$MANAGER" = systemd ]; then
    if [ "$1" = start ]; then systemctl reset-failed "$2" >/dev/null 2>&1 || :; fi
    systemctl "$1" "$2";
  else rc-service "$2" "$1"; fi
}
restore() {
  say '升级未通过，正在恢复本次变更文件；现有终端会话无法恢复。'
  service_action stop cf-probe >/dev/null 2>&1 || :
  service_action stop cfmon-term >/dev/null 2>&1 || :
  while IFS= read -r path; do
    if [ -f "$BACKUP$path.absent" ]; then rm -f "$path";
    else cp -p "$BACKUP$path" "$path"; fi
  done < "$BACKUP/changed"
  [ "$MANAGER" != systemd ] || systemctl daemon-reload
  for role in cf-probe cfmon-term; do
    if [ -f "$BACKUP/$role.enabled" ]; then
      if [ "$MANAGER" = systemd ]; then systemctl enable "$role" >/dev/null 2>&1;
      else rc-update add "$role" default >/dev/null 2>&1; fi
    else
      if [ "$MANAGER" = systemd ]; then systemctl disable "$role" >/dev/null 2>&1 || :;
      else rc-update del "$role" default >/dev/null 2>&1 || :; fi
    fi
    if [ -f "$BACKUP/$role.running" ]; then
      if ! service_action start "$role"; then say "错误：旧服务 $role 恢复失败，请检查服务日志。"; return 1; fi
    fi
  done
  # 新架构旧版本可验证业务握手；旧 Shell/Python 仅能验证服务恢复，明确区别。
  if [ -x "$BIN" ] && [ -f "$CONFIG" ]; then
    if ! wait_health; then say '错误：旧版本文件已恢复，但后端握手尚未恢复。'; return 1; fi
    say '旧版本文件、服务和后端握手已恢复。'
  else say '旧版服务及其原有文件已恢复；请在面板确认节点上报和终端，不冒充业务验收通过。'; fi
}
finish() {
  result=$?
  trap - EXIT HUP INT TERM
  if [ "$COMPLETE" != 1 ]; then
    say "安装失败，步骤：$STEP；日志：$LOG（不包含口令和终端正文）。"
    result=1
    if [ "$SWITCHED" = 1 ]; then
      if restore; then rm -f "$PENDING"; else say '自动恢复未完全通过，请根据日志检查两个服务。'; fi
    fi
  fi
  rm -f "$BIN.new" "$CONFIG.new" /etc/systemd/system/cf-probe.service.new /etc/systemd/system/cfmon-term.service.new /etc/init.d/cf-probe.new /etc/init.d/cfmon-term.new
  if [ "$COMPLETE" = 1 ]; then rm -f "$PENDING"; fi
  [ -z "$TMP" ] || rm -rf "$TMP"
  rm -f "$LOCK/pid"
  rmdir "$LOCK" 2>/dev/null || :
  exit "$result"
}
wait_health() {
  attempts=0
  while [ "$attempts" -lt 45 ]; do
    if "$BIN" health --role probe --config "$CONFIG" >/dev/null 2>&1 &&
       "$BIN" health --role terminal --config "$CONFIG" >/dev/null 2>&1; then return 0; fi
    attempts=$((attempts + 1))
    sleep 2
  done
  return 1
}

[ "$(id -u)" = 0 ] || { echo '请使用 root 或 sudo 执行安装。' >&2; exit 1; }
[ "$(uname -s)" = Linux ] || { echo '仅支持 Linux；Windows 请使用原指标探针。' >&2; exit 1; }
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64; DOWNLOAD=$URL_AMD64; SHA=$SHA_AMD64 ;;
  aarch64|arm64) ARCH=arm64; DOWNLOAD=$URL_ARM64; SHA=$SHA_ARM64 ;;
  *) echo '暂不支持此架构；未修改系统。' >&2; exit 1 ;;
esac
[ -r /etc/os-release ] || { echo '缺少系统发行版信息。' >&2; exit 1; }
. /etc/os-release
case "$ID" in
  debian|ubuntu) MANAGER=systemd; command -v systemctl >/dev/null; [ -d /run/systemd/system ] ;;
  alpine) MANAGER=openrc; command -v rc-service >/dev/null; command -v supervise-daemon >/dev/null ;;
  *) echo '本轮仅支持 Debian、Ubuntu、Alpine；未修改系统。' >&2; exit 1 ;;
esac
[ -c /dev/ptmx ] && [ -d /dev/pts ] || { echo '缺少交互终端 /dev/pts，请检查容器配置。' >&2; exit 1; }
mkdir -p "$ROOT"
chmod 700 "$ROOT"
if [ ! -f "$LOG" ] && [ -f /var/log/cfmonitor/install.log ]; then cp -p /var/log/cfmonitor/install.log "$LOG"; fi
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -r "$LOCK/pid" ] && ! kill -0 "$(cat "$LOCK/pid")" 2>/dev/null; then
    rm -f "$LOCK/pid"; rmdir "$LOCK"; mkdir "$LOCK"
  else echo '另一个安装正在运行，或安装锁需要人工检查。' >&2; exit 1; fi
fi
echo "$$" > "$LOCK/pid"
[ ! -f "$LOG" ] || [ "$(wc -c < "$LOG")" -lt 65536 ] || mv -f "$LOG" "$LOG.previous"
trap finish EXIT
trap 'exit 1' HUP INT TERM
say "开始固定版本 $CFMON_RELEASE_VERSION；系统 $ID；架构 $ARCH；服务管理 $MANAGER。"
STEP=检查上次中断的升级
if [ -r "$PENDING" ]; then BACKUP=$(cat "$PENDING");
elif [ -r "$LEGACY_PENDING" ]; then PENDING_FILE=$LEGACY_PENDING; BACKUP=$(cat "$LEGACY_PENDING"); fi
if [ -n "$BACKUP" ]; then
  case "$BACKUP" in
    "$BACKUPS"/*) [ -f "$BACKUP/changed" ] ;;
    "$LEGACY_BACKUPS"/*) [ -f "$BACKUP/changed" ] ;;
    *) say '中断记录路径无效，拒绝修改系统。'; exit 1 ;;
  esac
  say '发现上次中断的切换，先恢复旧版本再继续。'
  restore || exit 1
  rm -f "$PENDING_FILE"
  BACKUP=
fi
if [ "${1:-}" = --uninstall ]; then
  STEP=卸载双服务
  say '正在停止两个服务；现有终端 Shell 会结束，本地探针目录和配置将删除，云端流量会保留。'
  for role in cf-probe cfmon-term; do
    service_action stop "$role" >/dev/null 2>&1 || :
    if [ "$MANAGER" = systemd ]; then
      if systemctl is-active --quiet "$role"; then say "无法停止 $role，保留文件并退出。"; exit 1; fi
      systemctl disable "$role" >/dev/null 2>&1 || :
      rm -f "/etc/systemd/system/$role.service"
    else
      if rc-service "$role" status >/dev/null 2>&1; then say "无法停止 $role，保留文件并退出。"; exit 1; fi
      rc-update del "$role" default >/dev/null 2>&1 || :
      rm -f "/etc/init.d/$role"
    fi
  done
  [ "$MANAGER" != systemd ] || systemctl daemon-reload
  rm -f "$BIN" /run/cfmonitor/probe.json /run/cfmonitor/terminal.json
  rm -f /usr/local/bin/cfmonitor /usr/local/bin/starmt
  rm -f /etc/cfmonitor/config.json /var/lib/cfmonitor/pending-upgrade /var/log/cfmonitor/install.log /var/log/cfmonitor/install.log.previous
  rm -rf /var/lib/cfmonitor/backups
  rmdir /etc/cfmonitor /var/lib/cfmonitor /var/log/cfmonitor 2>/dev/null || :
  rm -rf "$ROOT"
  COMPLETE=1
  echo '双服务、探针目录、配置、本地备份及命令入口已卸载；云端流量和系统运行环境未删除。'
  exit 0
fi
STEP=检查基础下载工具
if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null || [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then
  say '补齐 curl、可信 CA 和 SHA256 基础工具，不安装语言运行环境。'
  if [ "$MANAGER" = openrc ]; then apk add --no-cache curl ca-certificates coreutils;
  else apt-get update && apt-get install -y --no-install-recommends curl ca-certificates coreutils; fi
fi
mkdir -p "$BACKUPS" /run/cfmonitor
chmod 700 "$ROOT" "$BACKUPS" /run/cfmonitor
# 已持有安装锁，清理上次强制中断留下的私有暂存；不触碰配置和备份。
for directory in "$ROOT"/.install.*; do
  [ -d "$directory" ] || continue
  rm -rf "$directory"
done
TMP=$(mktemp -d "$ROOT"/.install.XXXXXXXX)
cp "$0" "$TMP/installer.sh"
STEP=下载和校验程序
curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
  --connect-timeout 10 --max-time 180 --retry 2 --max-filesize 33554432 "$DOWNLOAD" -o "$TMP/cfmonitor"
[ -s "$TMP/cfmonitor" ] || { say '下载没有生成非空程序文件。'; exit 1; }
printf '%s  %s\n' "$SHA" "$TMP/cfmonitor" | sha256sum -c - >/dev/null
chmod 700 "$TMP/cfmonitor"
[ "$("$TMP/cfmonitor" version)" = "$CFMON_RELEASE_VERSION" ] || { say '程序版本与固定清单不一致。'; exit 1; }
"$TMP/cfmonitor" self-test
STEP=验证配置
if [ -f "$CONFIG" ]; then cp -p "$CONFIG" "$TMP/config.json";
elif [ -f /etc/cfmonitor/config.json ]; then cp -p /etc/cfmonitor/config.json "$TMP/config.json";
elif [ -f /etc/cfmon-term/config.json ]; then cp -p /etc/cfmon-term/config.json "$TMP/config.json"; fi
# 新安装从后台接收完整身份；升级/修复可传 {}，保留原配置和网卡规则。
"$TMP/cfmonitor" configure --config "$TMP/config.json"
mkdir -p "$BACKUPS" /run/cfmonitor
chmod 700 "$ROOT" "$BACKUPS" /run/cfmonitor
STEP=生成独立服务
# limits 只输出经 Go 校验的两个整数，不输出密钥；不执行配置中任意文本。
"$TMP/cfmonitor" limits --config "$TMP/config.json" > "$TMP/limits"
read -r PROBE_HARD TERMINAL_HARD < "$TMP/limits"
if [ "$MANAGER" = systemd ]; then
  SERVICE_DIR=/etc/systemd/system
  for role in probe terminal; do
    if [ "$role" = probe ]; then NAME=cf-probe; MEMORY=${PROBE_HARD}M; else NAME=cfmon-term; MEMORY=${TERMINAL_HARD}M; fi
    cat > "$TMP/$NAME" <<EOF
[Unit]
Description=CF Monitor $role
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=6
[Service]
Type=simple
ExecStart=$BIN $role --config $CONFIG
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
KillMode=control-group
MemoryAccounting=yes
MemoryMax=$MEMORY
UMask=0077
StandardOutput=journal
StandardError=journal
LogRateLimitIntervalSec=60s
LogRateLimitBurst=10
[Install]
WantedBy=multi-user.target
EOF
  done
else
  SERVICE_DIR=/etc/init.d
  for role in probe terminal; do
    if [ "$role" = probe ]; then NAME=cf-probe; MEMORY=$((PROBE_HARD * 1048576)); else NAME=cfmon-term; MEMORY=$((TERMINAL_HARD * 1048576)); fi
    cat > "$TMP/$NAME" <<EOF
#!/sbin/openrc-run
description="CF Monitor $role"
supervisor=supervise-daemon
command=$BIN
command_args="$role --config $CONFIG"
respawn_delay=10
respawn_max=6
respawn_period=120
output_logger="logger -t $NAME"
error_logger="logger -t $NAME"
depend() { need net; after firewall; }
start_pre() {
    # 不调整宿主机的控制器；仅尝试使用已经开放的 cgroup v2 内存控制。
    group=/sys/fs/cgroup/cfmonitor-$role
    if mkdir -p "\$group" 2>/dev/null && [ -f "\$group/memory.max" ] &&
       echo $MEMORY > "\$group/memory.max" 2>/dev/null && echo \$\$ > "\$group/cgroup.procs" 2>/dev/null; then
        einfo '独立服务内存硬上限已设置'
    else ewarn '此 VPS 的 cgroup 内存硬上限未生效；保留 Go 软目标和有界缓冲'; fi
}
EOF
  done
fi
cat > "$TMP/starmt" <<'EOF'
#!/bin/sh
ROOT=/opt/cfmonitor
BIN=$ROOT/cfmonitor
CONFIG=$ROOT/config.json
INSTALLER=$ROOT/installer.sh
LOG=$ROOT/upgrade.log
while :; do
  printf '\nCF Monitor 探针管理\n1) 升级探针\n2) 卸载探针\n3) 查看最近日志\n0) 退出\n请选择：'
  IFS= read -r choice || exit 0
  case "$choice" in
    1)
      if [ "$(id -u)" != 0 ]; then echo '请使用 root 或 sudo 运行 starmt。'; continue; fi
      if [ -d /run/systemd/system ]; then
        if systemctl is-active --quiet cfmonitor-upgrade.service; then echo '升级任务已在运行。';
        else systemd-run --unit=cfmonitor-upgrade --collect --no-block "$BIN" upgrade --config "$CONFIG" >>"$LOG" 2>&1 && echo '升级已在系统后台启动；可重新运行 starmt 查看日志。'; fi
      elif command -v start-stop-daemon >/dev/null 2>&1; then
        if [ -r "$ROOT/upgrade.pid" ] && kill -0 "$(cat "$ROOT/upgrade.pid")" 2>/dev/null; then echo '升级任务已在运行。';
        else rm -f "$ROOT/upgrade.pid"; start-stop-daemon --start --background --make-pidfile --pidfile "$ROOT/upgrade.pid" --exec "$BIN" -- upgrade --config "$CONFIG" >>"$LOG" 2>&1 && echo '升级已在系统后台启动；可重新运行 starmt 查看日志。'; fi
      else echo '找不到可用的系统后台任务管理器。'; fi
      ;;
    2)
      if [ "$(id -u)" != 0 ]; then echo '请使用 root 或 sudo 运行 starmt。'; continue; fi
      printf '这会删除探针、配置和本地备份，确认卸载请输入 yes：'
      IFS= read -r confirm || exit 0
      [ "$confirm" = yes ] || { echo '已取消。'; continue; }
      if [ -d /run/systemd/system ]; then
        systemd-run --unit=cfmonitor-uninstall --collect --no-block /bin/sh "$INSTALLER" --uninstall && echo '卸载任务已交给系统后台执行。'
      elif command -v start-stop-daemon >/dev/null 2>&1; then
        start-stop-daemon --start --background --exec /bin/sh -- "$INSTALLER" --uninstall && echo '卸载任务已交给系统后台执行。'
      else echo '找不到可用的系统后台任务管理器。'; fi
      exit 0
      ;;
    3)
      if [ -d /run/systemd/system ]; then journalctl -u cfmonitor-upgrade -n 40 --no-pager 2>/dev/null || echo '暂无 systemd 升级日志。';
      elif [ -f "$LOG" ]; then tail -n 40 "$LOG"; else echo '尚无升级日志。'; fi
      ;;
    0) exit 0 ;;
    *) echo '请输入 0、1、2 或 3。' ;;
  esac
done
EOF
ln -s "$BIN" "$TMP/cfmonitor-link"
ln -s "$ROOT/starmt-menu" "$TMP/starmt-link"
STEP=备份本次变化文件
BACKUP="$BACKUPS/$(date -u '+%Y%m%dT%H%M%SZ')-$$"
mkdir "$BACKUP"
: > "$BACKUP/changed"
for role in cf-probe cfmon-term; do
  if [ "$MANAGER" = systemd ]; then
    systemctl is-active --quiet "$role" && touch "$BACKUP/$role.running" || :
    systemctl is-enabled --quiet "$role" && touch "$BACKUP/$role.enabled" || :
  else
    rc-service "$role" status >/dev/null 2>&1 && touch "$BACKUP/$role.running" || :
    [ -e "/etc/runlevels/default/$role" ] && touch "$BACKUP/$role.enabled" || :
  fi
done
# 白名单路径，不遍历或备份整个项目/系统。缺失标记支持首次安装失败撤销。
for pair in "cfmonitor:$BIN" "config.json:$CONFIG" "installer.sh:$ROOT/installer.sh" "starmt:$ROOT/starmt-menu" "cfmonitor-link:/usr/local/bin/cfmonitor" "starmt-link:/usr/local/bin/starmt" "cf-probe:$SERVICE_DIR/cf-probe" "cfmon-term:$SERVICE_DIR/cfmon-term"; do
  from=${pair%%:*}; path=${pair#*:}
  [ "$MANAGER" != systemd ] || case "$from" in cf-probe|cfmon-term) path="$path.service";; esac
  case "$from" in
    cfmonitor-link) [ -L "$path" ] && [ "$(readlink "$path")" = "$BIN" ] && continue ;;
    starmt-link) [ -L "$path" ] && [ "$(readlink "$path")" = "$ROOT/starmt-menu" ] && continue ;;
    *) [ -f "$path" ] && cmp -s "$TMP/$from" "$path" && continue ;;
  esac
  printf '%s\n' "$path" >> "$BACKUP/changed"
  mkdir -p "$BACKUP$(dirname "$path")"
  if [ -f "$path" ]; then cp -p "$path" "$BACKUP$path"; else : > "$BACKUP$path.absent"; fi
done
STEP=切换程序和服务
say '即将重启两个独立服务；正在运行的终端 Shell 会结束，配置和已有流量不会清零。'
# 先持久记录事务；SIGKILL 或断电后，下一次相同命令先恢复旧版。
printf '%s\n' "$BACKUP" > "$PENDING.new"
mv -f "$PENDING.new" "$PENDING"
SWITCHED=1
service_action stop cf-probe >/dev/null 2>&1 || :
service_action stop cfmon-term >/dev/null 2>&1 || :
while IFS= read -r path; do
  case "$path" in
    "$BIN") from=cfmonitor; mode=755 ;;
    "$CONFIG") from=config.json; mode=600 ;;
    "$ROOT/installer.sh") from=installer.sh; mode=700 ;;
    "$ROOT/starmt-menu") from=starmt; mode=700 ;;
    /usr/local/bin/cfmonitor) from=cfmonitor-link; mode=777 ;;
    /usr/local/bin/starmt) from=starmt-link; mode=777 ;;
    */cf-probe|*/cf-probe.service) from=cf-probe; mode=755 ;;
    */cfmon-term|*/cfmon-term.service) from=cfmon-term; mode=755 ;;
    *) say '备份路径无效，拒绝继续。'; exit 1 ;;
  esac
  case "$from" in
    cfmonitor-link|starmt-link) cp -P "$TMP/$from" "$path.new" ;;
    *) install -m "$mode" "$TMP/$from" "$path.new" ;;
  esac
  mv -f "$path.new" "$path"
done < "$BACKUP/changed"
if [ "$MANAGER" = systemd ]; then
  systemctl daemon-reload
  systemctl enable cf-probe cfmon-term >/dev/null
else rc-update add cf-probe default; rc-update add cfmon-term default; fi
# 清除本机临时健康状态，避免把切换前的成功当成新版本握手成功。
rm -f /run/cfmonitor/probe.json /run/cfmonitor/terminal.json
service_action start cf-probe
service_action start cfmon-term
STEP=确认指标上报及终端控制握手
wait_health || { say '90 秒内未确认两个后端握手，拒绝报告升级成功。'; exit 1; }
STEP=核对实际内存限制
for role in cf-probe cfmon-term; do
  if [ "$MANAGER" = systemd ]; then
    group=$(systemctl show "$role" -p ControlGroup --value)
  else
    if [ "$role" = cf-probe ]; then group=/cfmonitor-probe; else group=/cfmonitor-terminal; fi
  fi
  if [ -n "$group" ] && [ -r "/sys/fs/cgroup$group/memory.max" ]; then
    value=$(cat "/sys/fs/cgroup$group/memory.max")
    say "$role 的实际 cgroup 内存上限：$value 字节（max 表示没有硬上限）。"
  else say "$role 的内存硬上限无法核实；不能列为硬上限验收通过。"; fi
done
STEP=清理旧备份
# 目录名由本安装器生成，仅清理固定备份根下第四份及更旧版本。
count=0
for directory in $(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d | sort -r); do
  count=$((count + 1))
  if [ "$count" -gt 3 ]; then
    case "$directory" in "$BACKUPS"/*) rm -rf "$directory" ;; *) exit 1 ;; esac
  fi
done
COMPLETE=1
rm -f /etc/cfmonitor/config.json
 rmdir /etc/cfmonitor 2>/dev/null || :
rm -f /var/lib/cfmonitor/pending-upgrade /var/log/cfmonitor/install.log /var/log/cfmonitor/install.log.previous
rm -rf /var/lib/cfmonitor/backups
rmdir /var/lib/cfmonitor /var/log/cfmonitor 2>/dev/null || :
say "安装/升级/修复完成：$CFMON_RELEASE_VERSION；两个服务的实际后端握手已确认。"
say '程序、配置、管理脚本和本地备份集中在 /opt/cfmonitor；starmt 与 cfmonitor 命令为兼容入口。'
say '旧 Python 运行目录如存在，会保留供旧版回滚；本安装不安装或卸载系统 Python。'
