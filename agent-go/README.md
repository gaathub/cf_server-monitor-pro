# CF Monitor 静态 Agent（待 Linux 集成验收）

同一 Linux 可执行文件运行两个服务：cf-probe 负责指标，cfmon-term 负责完整 PTY。保留既有 /update、终端控制与流协议；Windows 继续使用 Worker 原 PowerShell 探针。

## 配置和运行

配置默认位于 /etc/cfmonitor/config.json，权限 0600。后台首次安装提供 worker_url、node_id、secret、token；重新执行安装会合并保留 shell、网卡规则和内存预算。兼容旧 /etc/cfmon-term/config.json 和 CFMON_* 环境变量。服务无交互，不等待回车。

- probe / terminal：独立常驻进程，各自监督、退避和内存软目标（默认 64 / 128 MiB）。
- health：检查相应进程、版本、最近实际后端响应；不是只检查 PID。
- configure：从标准输入读取并合并 JSON，经校验后原子保存；不把凭据写入日志。
- limits：输出经过范围校验的硬预算（默认指标 128 MiB，终端及其 Shell 512 MiB）。可通过 probe_hard_mib / terminal_hard_mib 修改，重新运行修复命令应用。
- self-test：实际系统采集与真实 PTY 输出自检；version 输出固定构建提交。

report_interval 为本地初始值，在线时兼容 Worker 返回 INTERVAL/CT/CU/CM。ping_ct / ping_cu / ping_cm、shell、include_interfaces / exclude_interfaces、memory_mib、status_dir 均可配置。网卡规则默认空，统计所有接口；改变规则不能扣除已有历史。

## 安装与失败恢复

后台命令只允许 HTTPS，下载脚本并核对脚本摘要后执行。脚本固定版本、架构和二进制摘要，完成程序/PTY自检和配置校验后备份本次变化文件，再切换两服务。未确认实际 /update 与终端控制响应会回滚。备份最多三份，配置和已有 D1 流量不重置；强制中断留下的事务在下一次执行时先恢复。

OpenRC 使用 supervise-daemon、限频重启和可用的 cgroup v2。未开放控制器时明确显示硬上限不能验收，不改宿主机控制器。Go 软目标与整个 Shell 的硬上限不同，达到硬上限可能结束终端会话。

日志在 /var/log/cfmonitor/install.log（本次步骤和失败原因，不含凭据）。服务正常时不写采样正文，短状态写入 /run；系统日志按现有 journal/syslog 策略管理。旧 Python 目录保留在已经安装的 VPS 上供旧服务回滚，脚本不安装或卸载系统 Python。

升级会结束原 PTY，不承诺零中断、命令恢复或网络断线时输出的端到端恰好一次投递。浏览器回放仍由原 Worker Room 提供；VPS 不持久保存终端正文。

## 构建与上线边界

GitHub Actions 在 amd64 / arm64 原生 Linux 执行 race 回归，CGO_ENABLED=0 构建，并在 Debian/Ubuntu/Alpine 三种容器中执行真实采集和 PTY 协议测试。ELF 不允许动态加载器。产物只保存 artifacts，不运行正式发布或部署。

固定清单包含 version（40 位提交）、files 两架构的 name/sha256/bytes。验收后发布者另行上传这批产物，在清单增加包含该提交目录的 HTTPS base_url，再将完整 JSON 设置为服务端 AGENT_BINARY_MANIFEST。未配置时后台显示尚未验收发布，安装入口返回 503；不自动追逐 latest。SHA256 不代替独立发布签名。

目前本机完成跨架构编译，Linux 启动/服务/回滚、真实 cgroup 和 24 小时观察仍需验证。不能把交叉编译或容器自检冒充六种完整系统安装、重启和升级验收。
