# cfmon-term (Linux terminal agent)

在 **Linux / Alpine** 节点上为 CF-Server-Monitor-Pro 提供真实 PTY 终端。

当前版本：**2026.12.6**。本次终端修复需要同时部署 Worker 并升级 VPS Agent：先部署 Worker，再在面板复制该节点的最新安装命令，在 VPS 重新执行。仅刷新页面或只更新 Worker 无法修复旧 Agent 的 PTY 读写和心跳问题。升级会重启 Agent，现有终端会话会结束。

## 依赖

- Python 3.9+
- `websockets==12.0`（仓库 `packaging/wheels/` 已带离线 wheel）

## 手动安装

```bash
install -d -m 700 /opt/cfmon-term /etc/cfmon-term
tar -xzf cfmon-term.tar.gz -C /opt/cfmon-term
python3 -m venv /opt/cfmon-term/venv
/opt/cfmon-term/venv/bin/pip install --no-index \
  --find-links /opt/cfmon-term/packaging/wheels websockets==12.0

cat > /etc/cfmon-term/config.json <<'EOF'
{"worker_url":"https://your-worker.example.com","node_id":"<node-uuid>","token":"<term-token>"}
EOF
chmod 600 /etc/cfmon-term/config.json

install -m 644 /opt/cfmon-term/packaging/cfmon-term.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cfmon-term
```

OpenRC（Alpine）用 `packaging/cfmon-term.openrc` 安装到 `/etc/init.d/cfmon-term`，再 `rc-update add cfmon-term default && rc-service cfmon-term restart`。

## 配置

`/etc/cfmon-term/config.json`：

| 字段 | 说明 |
|---|---|
| `worker_url` | Worker 根地址，例如 `https://monitor.example.com` |
| `node_id` | 面板节点的 UUID |
| `token` | 安装命令里 `$3` 的终端 token（由 `API_SECRET` 派生） |
| `shell` | 可选，默认取登录 shell / bash / sh |

也可用环境变量 `CFMON_WORKER_URL`、`CFMON_NODE_ID`、`CFMON_TOKEN` 覆盖。

## 运行

```bash
/opt/cfmon-term/venv/bin/python -m cfmon_term.main --config /etc/cfmon-term/config.json --debug
```

Agent 会：

- 维持一条 `wss://.../api/term/agent` 控制连接，接收 `term.open`；
- 为每个会话打开 `wss://.../api/term/stream?session=...`，用 `pty.fork()` 启动登录 shell；
- 支持窗口 resize、PTY 输出 64KB 分块、断线重连（同一 session 保留 5 分钟）；
- 不记录终端内容到日志。

> Windows 不支持本 Agent；Windows 节点只保留指标探针。

## 恢复与服务监督

- 控制连接和各会话数据连接均主动发送心跳；短时断网保留原 PTY 最长 5 分钟。浏览器离开后，服务端同样最多保留 5 分钟；页面保持打开但无终端输入输出达到 30 分钟时回收会话。
- Agent 进程重启后，原 PTY 无法保留。页面会识别原会话丢失并创建新会话，不会把空连接显示为可输入。
- 每个节点只允许一个 Agent 进程；手动调试前应先停止服务，避免重复启动。
- systemd 保留异常自动重启；OpenRC 改用 supervise-daemon，退出后间隔 3 秒重新启动。启动状态检查仅确认服务进程运行，是否连上 Worker 仍需看控制连接日志。

## 排查线上问题

- 版本：执行 /opt/cfmon-term/venv/bin/python -m cfmon_term.main --version，应显示 2026.12.6。
- systemd 日志：执行 journalctl -u cfmon-term -n 100 --no-pager；查看“控制连接已建立”、HTTP 拒绝状态、断线和 PTY 启动/写入错误。
- 进程是否反复退出：执行 systemctl show cfmon-term -p MainPID -p NRestarts -p ExecMainStatus，并结合上述日志时间判断。
- OpenRC：执行 rc-service cfmon-term status，并查看 /var/log/cfmon-term.log。升级旧服务配置后需要执行 rc-service cfmon-term restart。
- 若 Agent 持续在线但会话仍失败，记录浏览器 /api/term/session 或 /api/term/reattach 的错误字段，与同一时刻的 Agent 日志核对；不要仅凭指标探针在线推断终端控制连接在线。

本地回归测试模拟 Linux 文件描述符、WebSocket 和计时器，不能代替真实 Linux PTY 与 Cloudflare 部署后的端到端验证。
