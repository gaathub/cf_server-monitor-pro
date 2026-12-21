# CF Monitor 静态 Agent

同一 Linux 可执行文件运行两个服务：cf-probe 负责指标，cfmon-term 负责完整 PTY。保留既有 /update、终端控制与流协议；Windows 继续使用 Worker 原 PowerShell 探针。

首次使用、容器启动命令示例及近期迁移注意事项见 [项目 README](../readme.md#6-现有业务容器安装与启动命令)，容器指标和重建限制见 [容器探针与环境自动识别](../docs/容器探针与自动识别.md)。本页列出参数与实现边界；具体提交是否通过验收以对应 Actions 记录为准。

## 配置和运行

探针程序、安装器、管理菜单、配置、日志和版本备份集中在 /opt/cfmonitor；配置权限为 0600。后台首次安装提供 worker_url、node_id、secret、token；重新执行安装会合并保留 shell、网卡规则和内存预算。升级旧安装时会迁移 /etc/cfmonitor/config.json 或 /etc/cfmon-term/config.json。/usr/local/bin/cfmonitor 与 /usr/local/bin/starmt 是指向集中目录的命令入口。

在 VPS 终端运行 `starmt` 可打开升级、卸载和最近日志菜单。升级使用现有节点通信密钥向 Worker 取得最新正式 Release 的配套安装脚本，校验脚本 SHA256 后执行原安装器的双握手与失败回滚。systemd 使用独立 transient unit；OpenRC 使用独立后台进程，因此停止网页终端服务不会连带停止升级任务。卸载需输入 `yes` 确认，会移除探针目录、私有配置、本地备份、服务定义和命令入口，保留云端历史流量及系统包。

- probe / terminal：独立常驻进程，各自监督、退避和内存软目标（默认 64 / 128 MiB）。
- health：检查相应进程、版本、最近实际后端响应；不是只检查 PID。
- configure：从标准输入读取并合并 JSON，经校验后原子保存；不把凭据写入日志。
- limits：输出经过范围校验的硬预算（默认指标 128 MiB，终端及其 Shell 512 MiB）。可通过 probe_hard_mib / terminal_hard_mib 修改，重新运行修复命令应用。
- self-test：实际系统采集与真实 PTY 输出自检；version 输出固定构建提交。

report_interval 为本地初始值，在线时兼容 Worker 返回 INTERVAL/CT/CU/CM。ping_ct / ping_cu / ping_cm、shell、include_interfaces / exclude_interfaces、memory_mib、status_dir 均可配置。网卡规则默认空，统计所有接口；改变规则不能扣除已有历史。

## 安装与失败恢复

后台命令不包含版本号，执行时通过 HTTPS 请求 Worker 的 /install.sh。Worker 读取本仓库最新正式 Release 的 manifest.json，再从该清单对应的提交目录读取 install.sh 并验证摘要；不依赖 AGENT_BINARY_MANIFEST，后台无需填写版本。命令核对同一响应头中的脚本摘要后执行。节点配置经 gzip 压缩后嵌入命令，减少复制长度；脚本固定本次选定的版本、架构和二进制摘要，避免安装期间 Release 更新造成文件混用。完成程序/PTY自检和配置校验后备份本次变化文件，再切换两服务。未确认实际 /update 与终端控制响应会回滚。备份最多三份，升级不重置配置和已有 D1 流量；强制中断留下的事务在下一次执行时先恢复。

最新版本指 GitHub 标记为 Latest 的正式 Release，不使用草稿或预发布，也不要求用户选择提交号。旧 Release 若缺少配套安装文件会明确停止，不拿 Worker 当前模板拼接旧程序。已运行的节点不会自动升级；主动运行安装命令或在 starmt 选择升级时才取最新版本。首次切换到此流程后，需要从后台重新复制一次安装命令；之后保存的新版命令也会在执行时读取最新正式版。

OpenRC 使用 supervise-daemon、限频重启和可用的 cgroup v2。未开放控制器时明确显示硬上限不能验收，不改宿主机控制器。Go 软目标与整个 Shell 的硬上限不同，达到硬上限可能结束终端会话。

日志在 /opt/cfmonitor/install.log 和 /opt/cfmonitor/upgrade.log（步骤和失败原因，不含凭据）。服务正常时不写采样正文，短状态写入 /run；系统日志按现有 journal/syslog 策略管理。旧 Python 目录保留在已经安装的 VPS 上供旧服务回滚，脚本不安装或卸载系统 Python。

升级会结束原 PTY，不承诺零中断、命令恢复或网络断线时输出的端到端恰好一次投递。浏览器回放仍由原 Worker Room 提供；VPS 不持久保存终端正文。

## 构建、验收与发布

GitHub Actions 在 amd64 / arm64 原生 Linux 执行 race 回归，CGO_ENABLED=0 构建，并在 Debian/Ubuntu/Alpine 三种容器中执行真实采集和 PTY 协议测试。ELF 不允许动态加载器。推送到 main 或 codex 分支只运行验收并保存 artifacts；不会发布 Release 或部署 Worker。

正式发布时，在 GitHub Actions 手动运行“二进制 Agent 构建、验收与发布”，选择最新 main。全部构建和隔离验收通过后，工作流先确认待发布提交仍为 main 最新提交，再创建草稿 Release，上传 amd64/arm64 程序、配套 install.sh、manifest.json 和 SHA256SUMS；草稿下载回读验证通过才转正式并设为 Latest，避免安装用户读到半成品。随后从公开 HTTPS 地址回读核对摘要，最后部署自动读取最新正式 Release 的 Worker。已正式发布的文件不会被重复上传覆盖。

manifest.json 的 format 为 1，包含 version、带完整提交号目录的 HTTPS base_url、两架构文件的 name/sha256/bytes，以及 installer.name/sha256。提交号仅供内部配套校验与追溯，用户无需指定。安装入口、菜单升级和正式发布共用这一份清单；不再需要在 Cloudflare 配置固定下载版本，遗留 AGENT_BINARY_MANIFEST 不再被读取。

仓库 Settings → Secrets and variables → Actions 需要配置 CLOUDFLARE_API_TOKEN 和 CLOUDFLARE_ACCOUNT_ID。API Token 应限于目标 Cloudflare 账户并具有部署 Workers 所需权限。发布任务仅在手动从 main 启动时执行；普通推送只构建测试，不发布或部署。部署使用 --keep-vars 保留控制台已有变量和密钥。失败时工作流会停止并显示失败步骤；现有 D1 agent_secret 不由发布流程修改。

SHA256 用于检测下载内容是否匹配清单，不代替独立发布签名。

CI 对双架构和 Debian/Ubuntu/Alpine 六种隔离环境执行真实安装、服务、升级、回滚与 PTY 验收；这不代表真实 VPS 的开机启动、断电恢复、生产后端行为或 24 小时观察已完成。
