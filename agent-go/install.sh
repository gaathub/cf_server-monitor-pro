#!/bin/sh
# 由 Release 构建注入配套版本和摘要；配置通过标准输入传递，禁止 set -x。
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

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_INFO=$(printf '\033[36m')
  C_OK=$(printf '\033[32m')
  C_WARN=$(printf '\033[33m')
  C_ERROR=$(printf '\033[31m')
  C_TITLE=$(printf '\033[1;36m')
  C_RESET=$(printf '\033[0m')
else
  C_INFO= C_OK= C_WARN= C_ERROR= C_TITLE= C_RESET=
fi
emit() {
  emit_kind=$1
  emit_message=$2
  case "$emit_kind" in
    ok) emit_label='成功'; emit_mark='✓'; emit_color=$C_OK ;;
    warn) emit_label='提醒'; emit_mark='!'; emit_color=$C_WARN ;;
    error) emit_label='失败'; emit_mark='×'; emit_color=$C_ERROR ;;
    *) emit_label='进度'; emit_mark='›'; emit_color=$C_INFO ;;
  esac
  emit_stamp=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  if [ -d "$ROOT" ]; then printf '%s [%s] %s\n' "$emit_stamp" "$emit_label" "$emit_message" >> "$LOG"; fi
  if [ "$emit_kind" = error ]; then
    printf '  %s%s [%s]%s %s\n' "$emit_color" "$emit_mark" "$emit_label" "$C_RESET" "$emit_message" >&2
  else
    printf '  %s%s [%s]%s %s\n' "$emit_color" "$emit_mark" "$emit_label" "$C_RESET" "$emit_message"
  fi
}
info() { emit info "$*"; }
success() { emit ok "$*"; }
warning() { emit warn "$*"; }
failure() { emit error "$*"; }
step() {
  STEP=$1
  printf '\n  %s◆ %s%s\n' "$C_TITLE" "$STEP" "$C_RESET"
  if [ -d "$ROOT" ]; then printf '%s [阶段] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$STEP" >> "$LOG"; fi
}
service_action() {
  if [ "$MANAGER" = systemd ]; then
    if [ "$1" = start ]; then systemctl reset-failed "$2" >/dev/null 2>&1 || :; fi
    systemctl "$1" "$2" >> "$LOG" 2>&1
  elif [ "$MANAGER" = openrc ]; then rc-service "$2" "$1" >> "$LOG" 2>&1
  else
    "$ROOT/services/$2" "$1" >> "$LOG" 2>&1
  fi
}
restore() {
  warning '升级未通过，正在恢复本次变更文件；现有终端会话无法恢复。'
  service_action stop cf-probe >/dev/null 2>&1 || :
  service_action stop cfmon-term >/dev/null 2>&1 || :
  while IFS= read -r path; do
    if [ -f "$BACKUP$path.absent" ]; then rm -f "$path";
    else cp -p "$BACKUP$path" "$path"; fi
  done < "$BACKUP/changed"
  [ "$MANAGER" != systemd ] || systemctl daemon-reload
  for role in cf-probe cfmon-term; do
    if [ "$MANAGER" = container ]; then :
    elif [ -f "$BACKUP/$role.enabled" ]; then
      if [ "$MANAGER" = systemd ]; then systemctl enable "$role" >/dev/null 2>&1;
      else rc-update add "$role" default >/dev/null 2>&1; fi
    else
      if [ "$MANAGER" = systemd ]; then systemctl disable "$role" >/dev/null 2>&1 || :;
      else rc-update del "$role" default >/dev/null 2>&1 || :; fi
    fi
    if [ -f "$BACKUP/$role.running" ]; then
      if ! service_action start "$role"; then failure "旧服务 $role 恢复失败，请检查服务日志。"; return 1; fi
    fi
  done
  # 新架构旧版本可验证业务握手；旧 Shell/Python 仅能验证服务恢复，明确区别。
  if [ -x "$BIN" ] && [ -f "$CONFIG" ]; then
    if ! wait_health; then failure '旧版本文件已恢复，但后端握手尚未恢复。'; return 1; fi
    success '旧版本文件、服务和后端握手已恢复。'
  else warning '旧版服务及其原有文件已恢复；请在面板确认节点上报和终端。'; fi
}
finish() {
  result=$?
  trap - EXIT HUP INT TERM
  if [ "$COMPLETE" != 1 ]; then
    failure "安装失败，步骤：$STEP；详细记录：$LOG（不包含口令和终端正文）。"
    result=1
    if [ "$SWITCHED" = 1 ]; then
      if restore; then rm -f "$PENDING"; else failure '自动恢复未完全通过，请根据日志检查两个服务。'; fi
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

[ "$(id -u)" = 0 ] || { failure '请使用 root 或 sudo 执行安装。'; exit 1; }
[ "$(uname -s)" = Linux ] || { failure '仅支持 Linux；Windows 请使用原指标探针。'; exit 1; }
step '检查系统环境'
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64; DOWNLOAD=$URL_AMD64; SHA=$SHA_AMD64 ;;
  aarch64|arm64) ARCH=arm64; DOWNLOAD=$URL_ARM64; SHA=$SHA_ARM64 ;;
  *) failure '暂不支持此架构；未修改系统。'; exit 1 ;;
esac
[ -r /etc/os-release ] || { failure '缺少系统发行版信息。'; exit 1; }
. /etc/os-release
# 首次安装的容器判断由校验后的 Agent 完成；已有服务入口用于下载前恢复和卸载。
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then MANAGER=systemd
elif command -v rc-service >/dev/null 2>&1 && command -v supervise-daemon >/dev/null 2>&1 && [ -f /run/openrc/softlevel ]; then MANAGER=openrc
elif [ -x "$ROOT/services/cf-probe" ] || [ -x "$ROOT/services/cfmon-term" ]; then MANAGER=container
else MANAGER=pending; fi
if [ "${1:-}" = --uninstall ] && [ "$MANAGER" = pending ]; then
  failure '未找到已安装的探针服务入口，无法确认卸载方式。'; exit 1
fi
[ -c /dev/ptmx ] && [ -d /dev/pts ] || { failure '缺少交互终端 /dev/pts，请检查容器配置。'; exit 1; }
mkdir -p "$ROOT"
chmod 700 "$ROOT"
if [ ! -f "$LOG" ] && [ -f /var/log/cfmonitor/install.log ]; then cp -p /var/log/cfmonitor/install.log "$LOG"; fi
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -r "$LOCK/pid" ] && ! kill -0 "$(cat "$LOCK/pid")" 2>/dev/null; then
    rm -f "$LOCK/pid"; rmdir "$LOCK"; mkdir "$LOCK"
  else failure '另一个安装正在运行，或安装锁需要人工检查。'; exit 1; fi
fi
echo "$$" > "$LOCK/pid"
[ ! -f "$LOG" ] || [ "$(wc -c < "$LOG")" -lt 65536 ] || mv -f "$LOG" "$LOG.previous"
trap finish EXIT
trap 'exit 1' HUP INT TERM
info "基础环境：$ID / $ARCH；目标版本 $CFMON_RELEASE_VERSION。"
step '检查上次中断的安装'
if [ -r "$PENDING" ]; then BACKUP=$(cat "$PENDING");
elif [ -r "$LEGACY_PENDING" ]; then PENDING_FILE=$LEGACY_PENDING; BACKUP=$(cat "$LEGACY_PENDING"); fi
if [ -n "$BACKUP" ]; then
  case "$BACKUP" in
    "$BACKUPS"/*) [ -f "$BACKUP/changed" ] ;;
    "$LEGACY_BACKUPS"/*) [ -f "$BACKUP/changed" ] ;;
    *) failure '中断记录路径无效，拒绝修改系统。'; exit 1 ;;
  esac
  if [ "$MANAGER" = pending ]; then
    # 首次安装在服务脚本落盘前被强杀时，可用已校验备份清单确定恢复方式。
    if grep -Fxq "$ROOT/services/cf-probe" "$BACKUP/changed"; then MANAGER=container
    else failure '无法确认中断事务的服务管理方式，保留备份并停止。'; exit 1; fi
  fi
  warning '发现上次中断的切换，先恢复旧版本再继续。'
  restore || exit 1
  rm -f "$PENDING_FILE"
  BACKUP=
fi
if [ "${1:-}" = --uninstall ]; then
  step '卸载探针与服务'
  warning '正在停止两个服务；当前终端 Shell 会结束，本地探针目录和配置将删除，云端流量会保留。'
  for role in cf-probe cfmon-term; do
    service_action stop "$role" >/dev/null 2>&1 || :
    if [ "$MANAGER" = systemd ]; then
      if systemctl is-active --quiet "$role"; then failure "无法停止 $role，保留文件并退出。"; exit 1; fi
      systemctl disable "$role" >/dev/null 2>&1 || :
      rm -f "/etc/systemd/system/$role.service"
    elif [ "$MANAGER" = openrc ]; then
      if rc-service "$role" status >/dev/null 2>&1; then failure "无法停止 $role，保留文件并退出。"; exit 1; fi
      rc-update del "$role" default >/dev/null 2>&1 || :
      rm -f "/etc/init.d/$role"
    else
      if service_action status "$role"; then failure "无法停止 $role，保留文件并退出。"; exit 1; fi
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
  success '双服务、探针目录、配置、本地备份及命令入口已卸载。'
  info '云端流量与系统运行环境均已保留。'
  exit 0
fi
step '准备下载与校验工具'
if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null || [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then
  info '正在准备 curl、可信 CA 和 SHA256 工具；不会安装语言运行环境。'
  if command -v apk >/dev/null 2>&1; then
    if ! apk add --no-cache curl ca-certificates coreutils >> "$LOG" 2>&1; then failure "依赖准备失败；详细记录：$LOG"; exit 1; fi
  elif command -v apt-get >/dev/null 2>&1; then
    if ! apt-get update >> "$LOG" 2>&1 || ! apt-get install -y --no-install-recommends curl ca-certificates coreutils >> "$LOG" 2>&1; then failure "依赖准备失败；详细记录：$LOG"; exit 1; fi
  else
    failure '请先在容器中准备 curl、ca-certificates 和 sha256sum，再重新安装。'; exit 1
  fi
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
step '下载并验证正式版程序'
if ! curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
  --connect-timeout 10 --max-time 180 --retry 2 --max-filesize 33554432 "$DOWNLOAD" -o "$TMP/cfmonitor" > "$TMP/download.log" 2>&1; then
  printf '\n下载工具诊断：\n' >> "$LOG"
  cat "$TMP/download.log" >> "$LOG"
  failure "程序下载失败；详细记录：$LOG"
  exit 1
fi
[ -s "$TMP/cfmonitor" ] || { failure '下载没有生成有效程序文件。'; exit 1; }
if ! printf '%s  %s\n' "$SHA" "$TMP/cfmonitor" | sha256sum -c - >/dev/null 2>&1; then failure '程序 SHA256 校验失败，拒绝安装。'; exit 1; fi
chmod 700 "$TMP/cfmonitor"
[ "$("$TMP/cfmonitor" version)" = "$CFMON_RELEASE_VERSION" ] || { failure '程序版本与固定清单不一致，拒绝安装。'; exit 1; }
step '自动识别主机与容器环境'
if ! ENVIRONMENT=$("$TMP/cfmonitor" environment 2>> "$LOG"); then
  failure "环境检测程序执行失败，请确认后台与探针下载版本配套发布；未切换现有服务；详细记录：$LOG"; exit 1
fi
case "$ENVIRONMENT" in
  container\|*) SCOPE=container; [ "$MANAGER" != pending ] || MANAGER=container ;;
  host\|*)
    SCOPE=host
    if [ "$MANAGER" = pending ] || [ "$MANAGER" = container ]; then
      warning "检测结果：${ENVIRONMENT#*|}。"
      failure '未发现运行中的 systemd/OpenRC，也无法确认容器隔离；请提供沙盒平台名称及上述检测结果。未切换现有服务。'
      exit 1
    fi
    ;;
  *) failure '环境检测结果无效，未切换现有服务。'; exit 1 ;;
esac
case "$ID" in
  debian|ubuntu|alpine) : ;;
  *) [ "$MANAGER" = container ] || { failure '普通服务器目前支持 Debian、Ubuntu、Alpine。'; exit 1; } ;;
esac
success "环境已识别：$ID / $ARCH / $MANAGER；依据：${ENVIRONMENT#*|}。"
if "$TMP/cfmonitor" self-test > "$TMP/self-test.log" 2>&1; then
  success '程序自检通过。'
else
  printf '\n程序自检诊断：\n' >> "$LOG"
  cat "$TMP/self-test.log" >> "$LOG"
  if [ "$SCOPE" = container ]; then warning '请确认沙盒提供可读取的 /proc、当前容器 cgroup 和 /dev/pts；不会回退采集宿主机指标。'; fi
  failure "程序自检失败，未切换现有服务；详细记录：$LOG"
  exit 1
fi
step '验证节点配置'
if [ -f "$CONFIG" ]; then cp -p "$CONFIG" "$TMP/config.json";
elif [ -f /etc/cfmonitor/config.json ]; then cp -p /etc/cfmonitor/config.json "$TMP/config.json";
elif [ -f /etc/cfmon-term/config.json ]; then cp -p /etc/cfmon-term/config.json "$TMP/config.json"; fi
# 新安装从后台接收完整身份；升级/修复可传 {}，保留原配置和网卡规则。
if "$TMP/cfmonitor" configure --scope "$SCOPE" --config "$TMP/config.json" > "$TMP/configure.log" 2>&1; then
  success '节点配置已安全保存。'
else
  printf '\n配置校验诊断：\n' >> "$LOG"
  cat "$TMP/configure.log" >> "$LOG"
  failure "节点配置验证失败，未切换现有服务；详细记录：$LOG"
  exit 1
fi
mkdir -p "$BACKUPS" /run/cfmonitor
chmod 700 "$ROOT" "$BACKUPS" /run/cfmonitor
step '生成独立服务与管理菜单'
# limits 只输出经 Go 校验的两个整数，不输出密钥；不执行配置中任意文本。
if ! "$TMP/cfmonitor" limits --config "$TMP/config.json" > "$TMP/limits" 2>> "$LOG"; then failure "无法读取服务资源限制；详细记录：$LOG"; exit 1; fi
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
elif [ "$MANAGER" = openrc ]; then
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
else
  SERVICE_DIR=$ROOT/services
  mkdir -p "$SERVICE_DIR"
  for role in probe terminal; do
    if [ "$role" = probe ]; then NAME=cf-probe; else NAME=cfmon-term; fi
    cat > "$TMP/$NAME" <<EOF
#!/bin/sh
exec $BIN service --role $role --config $CONFIG --action "\${1:-status}"
EOF
  done
fi
cat > "$TMP/container-start" <<'EOF'
#!/bin/sh
# 可在现有容器启动脚本中调用；传入业务命令时保持 exec 和原有停止信号语义。
set -eu
start_result=0
for service in cf-probe cfmon-term; do
  if ! "/opt/cfmonitor/services/$service" start; then
    printf '  ! [提醒] %s 启动失败，请运行 starmt 查看日志；业务启动继续。\n' "$service" >&2
    start_result=1
  fi
done
if [ "$#" -gt 0 ]; then exec "$@"; fi
exit "$start_result"
EOF
cat > "$TMP/starmt" <<'EOF'
#!/bin/sh
ROOT=/opt/cfmonitor
BIN=$ROOT/cfmonitor
CONFIG=$ROOT/config.json
INSTALLER=$ROOT/installer.sh
LOG=$ROOT/upgrade.log
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_TITLE=$(printf '\033[1;36m'); C_OK=$(printf '\033[32m'); C_WARN=$(printf '\033[33m'); C_ERROR=$(printf '\033[31m'); C_RESET=$(printf '\033[0m')
else C_TITLE= C_OK= C_WARN= C_ERROR= C_RESET=; fi
menu_note() { printf '  %s› [提示]%s %s\n' "$C_TITLE" "$C_RESET" "$*"; }
menu_ok() { printf '  %s✓ [已启动]%s %s\n' "$C_OK" "$C_RESET" "$*"; }
menu_warn() { printf '  %s! [注意]%s %s\n' "$C_WARN" "$C_RESET" "$*"; }
menu_error() { printf '  %s× [错误]%s %s\n' "$C_ERROR" "$C_RESET" "$*" >&2; }
if [ "${1:-}" = start ]; then exec "$ROOT/container-start"; fi
while :; do
  printf '\n%s╭──────────────────────────────╮%s\n' "$C_TITLE" "$C_RESET"
  printf '%s│       CF Monitor 探针管理    │%s\n' "$C_TITLE" "$C_RESET"
  printf '%s├──────────────────────────────┤%s\n' "$C_TITLE" "$C_RESET"
  printf '  1  升级探针（后台运行）\n  2  卸载探针\n  3  查看最近日志\n  4  查看连接状态\n  5  重启容器内探针\n  0  退出菜单\n'
  printf '%s╰──────────────────────────────╯%s\n' "$C_TITLE" "$C_RESET"
  printf '  请选择 [0-5]：'
  IFS= read -r choice || exit 0
  case "$choice" in
    1)
      if [ "$(id -u)" != 0 ]; then menu_error '请使用 root 或 sudo 运行 starmt。'; continue; fi
      if [ -d /run/systemd/system ]; then
        if systemctl is-active --quiet cfmonitor-upgrade.service; then menu_warn '升级任务已经在后台运行。';
        elif systemd-run --unit=cfmonitor-upgrade --collect --no-block "$BIN" upgrade --config "$CONFIG" >>"$LOG" 2>&1; then menu_ok '升级任务已交给系统后台运行。'; menu_note "完成后可再次运行 starmt 查看结果；日志：$LOG";
        else menu_error '无法启动后台升级，请检查 systemd 状态。'; fi
      elif [ -f "$ROOT/services/cf-probe" ]; then
        if "$BIN" background --task upgrade --config "$CONFIG"; then menu_ok '升级任务已独立运行，关闭终端不会取消。'; menu_note "结果见：$LOG"; else menu_error '无法启动后台升级。'; fi
      elif command -v start-stop-daemon >/dev/null 2>&1; then
        if [ -r "$ROOT/upgrade.pid" ] && kill -0 "$(cat "$ROOT/upgrade.pid")" 2>/dev/null; then menu_warn '升级任务已经在后台运行。';
        else rm -f "$ROOT/upgrade.pid"; if start-stop-daemon --start --background --make-pidfile --pidfile "$ROOT/upgrade.pid" --exec "$BIN" -- upgrade --config "$CONFIG" >>"$LOG" 2>&1; then menu_ok '升级任务已交给系统后台运行。'; menu_note "完成后可再次运行 starmt 查看结果；日志：$LOG"; else menu_error '无法启动后台升级，请检查 OpenRC 状态。'; fi; fi
      else menu_error '找不到可用的系统后台任务管理器。'; fi
      ;;
    2)
      if [ "$(id -u)" != 0 ]; then menu_error '请使用 root 或 sudo 运行 starmt。'; continue; fi
      menu_warn '这会移除探针、配置和本地备份；云端历史数据会保留。'
      printf '  确认卸载请输入 yes：'
      IFS= read -r confirm || exit 0
      [ "$confirm" = yes ] || { menu_note '操作已取消，没有卸载任何内容。'; continue; }
      if [ -d /run/systemd/system ]; then
        if systemd-run --unit=cfmonitor-uninstall --collect --no-block /bin/sh "$INSTALLER" --uninstall; then menu_ok '卸载任务已交给系统后台运行。'; menu_note '当前终端可能断开；请重新连接检查卸载结果。'; else menu_error '无法启动后台卸载。'; fi
      elif [ -f "$ROOT/services/cf-probe" ]; then
        if "$BIN" background --task uninstall --config "$CONFIG"; then menu_ok '卸载任务已独立运行。'; else menu_error '无法启动后台卸载。'; fi
      elif command -v start-stop-daemon >/dev/null 2>&1; then
        if start-stop-daemon --start --background --exec /bin/sh -- "$INSTALLER" --uninstall; then menu_ok '卸载任务已交给系统后台运行。'; menu_note '当前终端可能断开；请重新连接检查卸载结果。'; else menu_error '无法启动后台卸载。'; fi
      else menu_error '找不到可用的系统后台任务管理器。'; fi
      exit 0
      ;;
    3)
      printf '\n  最近升级记录\n  ──────────────────────────────\n'
      if [ -d /run/systemd/system ]; then journalctl -u cfmonitor-upgrade -n 40 --no-pager 2>/dev/null || menu_note '暂无 systemd 升级记录。';
      elif [ -f "$LOG" ]; then tail -n 40 "$LOG"; else menu_note '暂无升级记录。'; fi
      if [ -f "$ROOT/services/cf-probe" ]; then
        for role in probe terminal; do
          printf '\n  %s 运行日志\n' "$role"
          [ ! -f "$ROOT/$role.log" ] || tail -n 20 "$ROOT/$role.log"
        done
      fi
      ;;
    4)
      for role in probe terminal; do "$BIN" health --role "$role" --config "$CONFIG" || :; done
      ;;
    5)
      if [ ! -f "$ROOT/services/cf-probe" ]; then menu_note '普通服务器请使用系统服务管理器重启。'; continue; fi
      # 维护进程与当前终端分离后再停终端；复用安装器的服务/握手/回滚流程。
      if "$BIN" background --task restart --config "$CONFIG"; then menu_ok '已启动后台重启，请稍后重新连接。'; else menu_error '重启任务启动失败。'; fi
      ;;
    0) menu_note '已退出探针管理菜单。'; exit 0 ;;
    *) menu_error '请输入 0 至 5。' ;;
  esac
done
EOF
ln -s "$BIN" "$TMP/cfmonitor-link"
ln -s "$ROOT/starmt-menu" "$TMP/starmt-link"
step '备份即将替换的文件'
BACKUP="$BACKUPS/$(date -u '+%Y%m%dT%H%M%SZ')-$$"
mkdir "$BACKUP"
: > "$BACKUP/changed"
for role in cf-probe cfmon-term; do
  if [ "$MANAGER" = systemd ]; then
    systemctl is-active --quiet "$role" && touch "$BACKUP/$role.running" || :
    systemctl is-enabled --quiet "$role" && touch "$BACKUP/$role.enabled" || :
  elif [ "$MANAGER" = openrc ]; then
    rc-service "$role" status >/dev/null 2>&1 && touch "$BACKUP/$role.running" || :
    [ -e "/etc/runlevels/default/$role" ] && touch "$BACKUP/$role.enabled" || :
  else
    service_action status "$role" && touch "$BACKUP/$role.running" || :
  fi
done
# 白名单路径，不遍历或备份整个项目/系统。缺失标记支持首次安装失败撤销。
for pair in "cfmonitor:$BIN" "config.json:$CONFIG" "installer.sh:$ROOT/installer.sh" "container-start:$ROOT/container-start" "starmt:$ROOT/starmt-menu" "cfmonitor-link:/usr/local/bin/cfmonitor" "starmt-link:/usr/local/bin/starmt" "cf-probe:$SERVICE_DIR/cf-probe" "cfmon-term:$SERVICE_DIR/cfmon-term"; do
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
step '安装程序并重启服务'
warning '即将重启两个独立服务；当前终端 Shell 会结束，配置和已有流量不会清零。'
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
    "$ROOT/container-start") from=container-start; mode=700 ;;
    "$ROOT/starmt-menu") from=starmt; mode=700 ;;
    /usr/local/bin/cfmonitor) from=cfmonitor-link; mode=777 ;;
    /usr/local/bin/starmt) from=starmt-link; mode=777 ;;
    */cf-probe|*/cf-probe.service) from=cf-probe; mode=755 ;;
    */cfmon-term|*/cfmon-term.service) from=cfmon-term; mode=755 ;;
    *) failure '备份路径无效，拒绝继续。'; exit 1 ;;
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
elif [ "$MANAGER" = openrc ]; then rc-update add cf-probe default; rc-update add cfmon-term default; fi
# 清除本机临时健康状态，避免把切换前的成功当成新版本握手成功。
rm -f /run/cfmonitor/probe.json /run/cfmonitor/terminal.json
service_action start cf-probe
service_action start cfmon-term
step '确认探针上报与终端连接'
wait_health || { failure '90 秒内未确认两个后端握手，不能报告安装成功。'; exit 1; }
success '指标探针已连接，网页终端控制握手已确认。'
step '核对服务资源限制'
if [ "$MANAGER" = container ]; then
  info '容器模式：探针与业务共享容器资源限制，保留 Go 软内存目标，不修改业务 cgroup。'
  warning '后台常驻已启动；容器重启自启需在原启动流程调用 /opt/cfmonitor/container-start（也可运行 starmt start）。'
  warning '删除重建容器前，需将安装目录持久化并保留启动调用，或在镜像中预装。'
  info 'CPU/内存按当前容器统计；磁盘为容器可见文件系统容量，不能当作独占磁盘配额。'
else
for role in cf-probe cfmon-term; do
  if [ "$MANAGER" = systemd ]; then
    group=$(systemctl show "$role" -p ControlGroup --value)
  else
    if [ "$role" = cf-probe ]; then group=/cfmonitor-probe; else group=/cfmonitor-terminal; fi
  fi
  if [ -n "$group" ] && [ -r "/sys/fs/cgroup$group/memory.max" ]; then
    value=$(cat "/sys/fs/cgroup$group/memory.max")
    info "$role 的实际 cgroup 内存上限：$value 字节（max 表示没有硬上限）。"
  else warning "$role 的内存硬上限无法核实；不能列为硬上限验收通过。"; fi
done
fi
step '整理本地备份'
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
printf '\n%s╭────────────────────────────────────────────╮%s\n' "$C_OK" "$C_RESET"
printf '%s│           探针安装 / 升级完成              │%s\n' "$C_OK" "$C_RESET"
printf '%s╰────────────────────────────────────────────╯%s\n' "$C_OK" "$C_RESET"
success "版本：$CFMON_RELEASE_VERSION；指标与终端握手均已确认。"
info '快捷菜单：运行 starmt（普通账号可用 sudo starmt）'
info '菜单支持：升级探针、卸载探针、查看最近日志。'
info "安装日志：$LOG"
info '回到监控面板确认节点在线后，即可重新打开网页终端。'
info '旧 Python 运行目录如存在会保留供旧版回滚；本安装不会安装或卸载系统 Python。'
