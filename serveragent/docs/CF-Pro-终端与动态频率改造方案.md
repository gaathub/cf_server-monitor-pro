# CF-Server-Monitor-Pro 改造方案
## Komari 式持续交互网页终端 + K-UI 动态频率

| 项 | 内容 |
|---|---|
| 基线仓库 | `a63414262/CF-Server-Monitor-Pro` @ `main`（tree `ab376dc`，2026-07-09 推送） |
| 频率参考 | `a6216abcd/K-UI` @ `dev`（tree `bd7ac53`，`realtime/src/index.js`） |
| 终端参考 | `komari-monitor/komari`、`komari-monitor/komari-agent`（终端协议与 Linux PTY 实现） |
| 文档目的 | 给出可直接落地的修改方案；所有结论均以两侧真实代码为依据，不做“看起来像”的假设 |
| 已确认选择 | **Python Agent / 不含 Windows 终端 / 公开档 10s / 免费计划（SQLite DO）** |
| 核心结论 | 终端必须新增 **Durable Object + 常驻 Python Agent（Linux PTY）**；动态频率可复用同一套 DO 基础设施，并且**不改 Agent 也能先跑通**，但必须同时修正 5 处连带逻辑，否则网速、离线判定、延迟图会全部失真 |

---

## 0. 一句话结论

1. **动态频率**：在 Worker 里加一个全局 `PresenceHub` Durable Object 统计“正在看面板的人”，按 K-UI 的 **5s / 10s / 30s** 三档把当前档位写进 `settings`，`POST /update` 仍用现成的 `INTERVAL=` 回包下发给 Agent。**完全兼容现有 shell/PowerShell Agent**，不需要先升级 Agent。
2. **持续终端**：Worker 增加 `AgentHub`（每节点一条常驻控制 WS）与 `TerminalRoom`（每会话一个 DO），新增常驻 **Python Agent（Linux `pty`）** 负责 PTY 与流式转发；浏览器用 xterm.js，数据走二进制帧、控制走文本帧，断线保留 5 分钟可重连。**Windows 节点不提供终端，只保留原有指标上报**（按你的选择）。
3. **FinalShell 输入框**：终端底部独立输入区，支持命令历史（Alt 唤起、左右按字段跳转）、Tab 补全、快捷命令面板、自定义参数、同步输入、危险命令二次确认、中文 IME，不干扰 xterm 的原生交互。
4. **灰度**：`frequency_mode` 与 `terminal_enabled` 两个开关默认关闭；先上服务端（零行为变化），再开频率，再逐台装终端 Agent，最后全量。

---

## 1. 需求拆解与验收口径

| 编号 | 你的原话 | 本方案的落地物 | 可测量的验收标准 |
|---|---|---|---|
| R1 | “和 komari 一样的同款持续交互网页终端” | `TerminalRoom` DO + 常驻 Python Agent + xterm.js；PTY 真交互、resize、断线 5 分钟重连、terminate 语义（**仅 Linux/Alpine 节点**） | 打开终端 1s 内出现 shell 提示符；`vim/top/htop` 可正常操作；`stty size` 随窗口变化；关页后 5 分钟内回来能续上且输出不丢（缓冲范围内） |
| R2 | “终端带有和 finalshell 一样的命令输入框” | 底部输入坞：历史、补全、快捷命令、参数、同步输入、危险确认、IME | 输入框可中文输入不误发；Alt+↑ 出历史；Tab 补全；快捷命令一键发送；多标签同步输入；`rm -rf /` 触发确认 |
| R3 | “把 K-UI 的动态频率整合进来” | `PresenceHub` + 三档策略 + 策略校验（与 K-UI 同常量、同边界） | 管理员看板在线→所有 Agent 5s；仅公开看板→10s；无人→30s；策略可在后台改且非法值被拒 |
| R4 | “根据正在查看面板的人群自动调整” | 按角色（admin/public）+ 可见性计数，90s 租约，DO 即时改档并落 `settings` | 关掉最后一个看板标签后 ≤120s 全量回落到 30s；后台标签页不计入；同一人开多标签只按连接计但不放大档位 |
| R5 | “确保与我的需求无偏差” | 第 12 章“偏差自检表”与第 13 章“明确不做” | 逐条对照，不把“HTTP 轮询伪终端”“只改 sleep”当成达标 |

> 术语约定：文中的“面板”指前台大盘、节点详情页、管理员看板；后台设置页不算“正在查看面板”，不参与频率提升。
>
> 终端范围：按已确认选择，**只支持 Linux/Alpine 节点**；Windows 节点的 `agent_os=windows` 在终端入口处禁用，API 返回 `unsupported_os`，原有指标上报与告警不受影响。

---

## 2. 现状核对：为什么必须这么改

### 2.1 代码事实（全部来自基线源码）

| 事实 | 位置 | 影响 |
|---|---|---|
| 单文件 Worker，路由用 `if (url.pathname === ...)` 平铺 | `workers.js:255-1726` | 新增 WS 路由要插在 HTML 之前，且必须早于 `GET /` 的兜底渲染 |
| 没有任何 WebSocket / Durable Object | 全文无 `Upgrade`、`WebSocketPair`、`DurableObject` | 当前**无法**维持浏览器到 Worker 的长连接 |
| 认证是单账号 Basic（`admin` + `API_SECRET`） | `workers.js:73-85` | 浏览器 WS 不能可靠携带 Basic 头，终端必须另发短期票据 |
| Agent 是 shell/PowerShell 脚本，HTTP 轮询 `/update` | `workers.js:1284-1503`、`1055-1283` | Agent 没有长连接，服务端无法主动 push |
| `/install.sh` 匿名可取，安装命令由后台拼装并携带密钥 | `workers.js:135`、`1284` | 终端 token 不能在该路由签发；必须由后台派生后随命令下发 |
| `/install.ps1` 接收 `secret` 但不校验 | `workers.js:1055-1071` | 真正的校验在 `/update`；M7 补上纵深校验 |
| `/update` 回包已带 `INTERVAL=`，Agent 会解析并改睡眠 | `workers.js:1633`、Linux `1439-1451`、Windows `1240-1248` | **动态频率的下发通道已经存在**，这是本方案最省事的支点 |
| Linux 网速写死除以 5 秒 | `workers.js:1432-1433` | 一旦间隔变成 10/30s，网速会**低估 2~6 倍**，必须修 |
| Windows 网速用当前 `$REPORT_INTERVAL` | `workers.js:1192-1195` | 比 Linux 好，但仍不是真实经过时间，间隔切换瞬间会跳变 |
| 三网延迟每 6 轮才跑一次、IP 检测每 60 轮 | `workers.js:1334-1359` | 间隔变 30s 后，延迟从 30s 一次退化到 3 分钟一次 |
| 离线判定默认 30s，直接和 30s 上报打架 | `workers.js:93`、`1645`、`626`、`388` | 空闲档会把所有节点判成离线 |
| 前台大盘每 4 秒整页 AJAX 刷新 | `workers.js:2581-2603` | 这既是“有人看”的信号，也是 Worker 请求量的大头 |
| `report_interval` 是全局单值，默认 5 | `workers.js:92`、`749-750` | 需要扩成三档，并保留旧键做兼容 |
| 仓库根 `workers.js` 与 `src/index.js` 内容完全相同 | 两者 SHA 相同 | 必须收敛为单一入口，否则改一处漏一处 |

### 2.2 与目标的三处硬冲突

1. **“持续交互” vs 无长连接**：shell 脚本每次 `curl` 完就退出，没有常驻进程，也没有 PTY。想做到 Komari 那种“像本地终端一样”的交互，必须有常驻进程持有 PTY，并有一条双向长连接。
2. **“动态频率” vs 写死的 5 秒**：频率一变，网速、延迟、离线三套派生逻辑全部错。只改 `INTERVAL` 回包而不修这些，等于用错误数据换省流量。
3. **“按人群” vs 无在线状态**：Worker 是无状态的，多个 isolate 之间不共享内存。要么落 D1，要么用 Durable Object；D1 每 4 秒写一次在线状态会写放大，DO 才是正确工具。

### 2.3 与 K-UI 的关系（重要）

CF-Server-Monitor-Pro 的 README 第一行写明“CF 探针 pro 版本已经集成进 KUI”。也就是说 **K-UI 是超集**，本方案是把它已经验证过的频率策略“回移”到 CF 单文件版，而不是另造一套：

- K-UI 的频率常量：`ADMIN_STATUS_INTERVAL=5000`、`PUBLIC_STATUS_INTERVAL=10000`、`IDLE_STATUS_INTERVAL=30000`（`realtime/src/index.js:5-7`）。
- 租约 `VIEWER_LEASE_MS=90_000`、票据 60s、看板连接上限 5、公开连接每 IP 1 条（`:9-14`、`:437-478`）。
- 策略校验：admin 5–60、public 10–120、idle 30–600，且 `public >= admin`、`idle >= public`（`:17-23`）。
- 档位选择：有 dashboard 连接→admin，只有 public→public，否则 idle（`:588-592`）。
- K-UI 的 Agent 侧同样从回包 `interval` 更新 `global_interval`，并用它计算网速（`vps/agent.py:1106-1107`、`:597-598`），说明“服务端下发间隔 + Agent 按真实间隔算速度”是已经被验证的路径。

本方案**逐字沿用**这些数值与边界；差异只在“怎么把档位送到 Agent”——K-UI 有常驻 Agent WS 可以即时 push，CF 版先用 `/update` 回包，收敛延迟最多一个空闲档（≤30s，见 4.7）。

| K-UI 组件 | 本方案 | 为什么这样映射 |
|---|---|---|
| `DashboardHub`（看板/公开 WS、票据、计数） | `PresenceHub` | 职责完全相同，直接移植语义 |
| `VpsPresence`（每台 VPS 一个 DO，缓存快照并广播） | **不移植** | CF 版没有“实时快照推送”需求，档位是全局的，写 `settings` 即可 |
| Agent 常驻 WS 收 `status.interval` | `/update` 回包 `INTERVAL=` | 现有 shell/PowerShell Agent 只有 HTTP 轮询 |
| 60s 票据 + 连接上限 + 90s 租约 | 同左 | 浏览器 WS 不能带 Basic，必须票据 |
| `frequencyPolicy` 存 DO | 存 `settings` + DO 内存 | 后台可改、每次上报零额外 DO 读 |

---

## 3. 总体架构

### 3.1 组件图

```mermaid
flowchart LR
  subgraph Browser[浏览器]
    UI[面板 HTML / xterm.js / FinalShell 输入坞]
  end

  subgraph CF[Cloudflare 免费计划]
    W[Worker 单文件路由]
    PH[(PresenceHub DO<br/>全局在线人群)]
    AH[(AgentHub DO<br/>每节点控制连接)]
    TR[(TerminalRoom DO<br/>每会话双向流)]
    D1[(D1: servers/settings/<br/>terminal_audit)]
  end

  subgraph VPS[被控 Linux VPS]
    SA[shell probe<br/>指标上报]
    TA[cfmon-term<br/>常驻 Python Agent + PTY]
  end

  UI -- 4s AJAX / 面板 --> W
  UI -- 在线心跳 WS --> PH
  UI -- 终端票据 + WS --> TR
  W -- 读/写档位 --> D1
  PH -- 档位落库 --> D1
  SA -- POST /update --> W
  W -- INTERVAL= 回包 --> SA
  TA -- 常驻控制 WS --> AH
  AH -- term.open --> TA
  TA -- 终端流 WS --> TR
  TR -- 二进制帧 --> UI
  W -- 路由/鉴权 --> PH
  W -- 路由/鉴权 --> AH
  W -- 路由/鉴权 --> TR
```

### 3.2 新增的三个 Durable Object

| DO | 键 | 职责 | 生命周期 |
|---|---|---|---|
| `PresenceHub` | 固定 `"global"` | 统计 admin/public 可见观看者；裁决档位；把 `{tier,interval,until}` 写入 `settings.presence_state` | 常驻，WS 休眠 + alarm |
| `AgentHub` | `nodeId` | 持有该节点常驻 Agent 的控制 WS；下发 `term.open/term.kill`；记录 Agent 版本/在线 | 常驻，随 Agent 断连清理 |
| `TerminalRoom` | `sessionId` | 一对 WebSocket（浏览器 ↔ Agent 流）；输出序号、环形缓冲、ack/重放；resize/terminate 转发 | 会话级，结束即清理；审计写 D1 |

> 免费计划只支持 **SQLite-backed** DO，迁移必须用 `new_sqlite_classes`，不能用 `new_classes`。单账号免费 100 个 DO 类、5GB 存储；本方案 3 个类，远低于上限。

### 3.3 三条数据流

1. **指标流（保持现状）**：Agent `POST /update` → Worker 计算/落 D1 → 回 `INTERVAL=...`。动态频率只改“回什么值”和“派生数据怎么算”。
2. **人群流（新增）**：面板页开一条 `/api/presence/ws` → `PresenceHub` 记录角色/可见性 → 档位变化时写 `settings`。无额外 4 秒轮询，心跳 25s。
3. **终端流（新增）**：票据 → 建会话 → `AgentHub` 通知 Agent → Agent 连 `TerminalRoom` → 浏览器连 `TerminalRoom` → 二进制帧双向转发。

---

## 4. 动态频率（K-UI 同款）

### 4.1 三档语义（与 K-UI README 完全一致）

| 观看状态 | Agent 常规上报间隔 | 说明 |
|---|---:|---|
| 管理员看板 WS 在线（可见） | **5s** | 配置、排障、看实时曲线 |
| 仅公开大盘/节点页 WS 在线（可见） | **10s** | 公开探针接近实时，同时省 Worker/DO |
| 没有任何观看者 | **30s** | 空闲降频，保持在线与状态更新 |

“常规状态”指周期性的指标上报；以下行为不被节流：

- 终端会话的打开/输入/输出（走独立 WS，永不节流）。
- 配置变更：后台保存后，Agent 在下一次回包生效（最多一个档位）。
- 节点离线判定：阈值随 idle 档同步放宽（`idle×2 + 10s`，见 4.6），所以**不会因为降频误报离线**；代价是空闲时“发现真离线”变慢（30s 档约 70s）。管理员一打开看板就回到 5s，检测随即恢复。

> 说明：CF 版没有 K-UI 那种“core/proxy 状态”与“配置”分离，`/update` 一次就是全量指标，所以“常规状态频率”在这里等价于**整包上报间隔**；终端的交互流量完全独立，不受此间隔影响。

### 4.2 角色判定

| 页面 | 角色 | 判定方式 |
|---|---|---|
| 公开大盘 `/`、节点详情 `/?id=` | `public` | `sys.is_public === 'true'` 时匿名发 public 票 |
| 管理员看板/后台 | `admin` | 票据接口要求 Basic 认证通过 |
| 终端页（管理员正在操作） | `admin` | 终端页也开一条 presence，保证操作期间指标 5s |
| 私有大盘（`is_public=false`） | 不产生 public 票 | 所有观看者都经 Basic，按 admin 计 |
| 后台“系统设置”页 | 不计入 | 不打开 presence WS |

### 4.3 计数与租约

- 浏览器每 25s 发纯文本 `ping`（DO 回 `pong` 并刷新 `lastSeen`）；`view` 用 JSON `{type:"view",visible}`。`lastSeen` 存在 WS attachment 里（休眠不丢）。
- 计入条件：`visible !== false` 且 `now - lastSeen < 90s`。
- `visibilitychange` 发 `{type:"view", visible:false/true}`；后台标签页不计入档位。
- 每个角色连接上限：admin 5、public 5；public 每 IP 1 条（沿用 K-UI 的 `MAX_DASHBOARD_SOCKETS` / `MAX_PUBLIC_SOCKETS`）。
- 关闭页面/断网后，`webSocketClose` 立即触发一次重算并落库；alarm 只是 DO 异常/漏事件时的兜底（30s 检查、租约 90s）。
- 因此正常路径下“最后一个看板关闭 → 全量回落”是 ≤10s（等当前档位的一次上报），120s 是故障兜底上限。
- 面板挂载点：大盘与节点详情页在 `DOMContentLoaded` 后取 `/api/presence/ticket` 并开 WS，每 25s 发纯文本 `ping`，`visibilitychange` 发 `{type:"view",visible}`。大盘是 AJAX 局部刷新（`workers.js:2581-2603`），脚本只在首次加载初始化，不会被反复重建。
- 票据：`POST /api/presence/ticket` 返回 60s HMAC 票据（`role=admin` 需 Basic 通过；`role=public` 还需 `is_public=true`），WS 地址 `/api/presence/ws?ticket=...`；票据复用 5.4 的 HMAC 方案，固定 `node="presence"`、`session=""`，不落库。

### 4.4 档位裁决

```js
// src/frequency.js —— 与 K-UI realtime/src/index.js:5-23 对齐
export const FREQ_DEFAULTS = { admin: 5, public: 10, idle: 30 };

export function normalizePolicy(raw) {
  const admin = Number(raw?.admin), pub = Number(raw?.public), idle = Number(raw?.idle);
  const ok = Number.isInteger(admin) && Number.isInteger(pub) && Number.isInteger(idle)
    && admin >= 5 && admin <= 60
    && pub >= 10 && pub <= 120
    && idle >= 30 && idle <= 600
    && pub >= admin && idle >= pub;
  return ok ? { admin, public: pub, idle } : null;
}

export function pickTier(counts, policy) {
  if (counts.admin > 0) return { tier: 'admin',  seconds: policy.admin };
  if (counts.public > 0) return { tier: 'public', seconds: policy.public };
  return { tier: 'idle', seconds: policy.idle };
}
```

### 4.5 档位如何“送到” Agent

现有 Agent 只会解析回包里的 `INTERVAL=`，所以：

```js
// /update 结尾（替换 workers.js:1633）
const clampInt = (v, lo, hi, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const mode = String(sys.frequency_mode || 'fixed');
let interval = clampInt(sys.report_interval, 1, 600, 5); // fixed 模式保持旧行为
let st = {};
if (mode === 'dynamic') {
  try { st = JSON.parse(sys.presence_state || '{}'); } catch {}
  const fresh = Number(st.until || 0) > Date.now();
  interval = fresh
    ? clampInt(st.interval, 5, 120, 10)
    : clampInt(sys.report_interval_idle, 5, 600, 30);
}
return new Response(
  `INTERVAL=${interval}|CT=${sys.ping_node_ct || 'default'}|CU=${sys.ping_node_cu || 'default'}|CM=${sys.ping_node_cm || 'default'}|TIER=${mode === 'dynamic' ? (st.tier || 'idle') : 'fixed'}`,
  { status: 200 }
);
```

关键点：

- **零额外读**：`sys` 在请求开头已经从 `settings` 全量加载（`workers.js:98`），不需要为每次上报多打一次 DO。
- **有界兜底**：`presence_state.until` 最长 120s；DO 挂了也会在 2 分钟内自动回落到 idle。
- **增量写**：DO 只在“档位变化”和“活跃期每 60s 续租”时写 `settings`，presence 本身一天最多千级写入（指标上报的 `UPDATE servers` 才是 D1 写入大头，属既有成本）。
- **旧 Agent 兼容**：`TIER=` 是新字段，Linux 的 `awk`、Windows 的 `-split '|'` 都只认自己的前缀，不受影响。

### 4.6 必须同时修正的 5 个连带问题（这是“无偏差”的关键）

| # | 问题 | 现状 | 修正 | 不修的后果 |
|---|---|---|---|---|
| 1 | 网速除数 | Linux 写死 `/5`（`workers.js:1432`） | **服务端权威计算**：用 `net_rx/net_tx` 的累计值与 `last_updated` 求真实 Δt；Agent 上报值仅作首轮兜底 | 30s 档网速只有真实值的 1/6 |
| 2 | 离线阈值 | 默认 30s（`workers.js:93/1645/626`） | `effectiveOfflineMs = max(配置值, idle×2 + 10s)`，统一走一个 helper，前台/后台/TG 三处共用 | 30s 档全节点闪离线，TG 狂告警 |
| 3 | TG 告警阈值 | 独立 120s（`workers.js:165`） | `max(alert_threshold, effectiveOffline + 30s)` | 空闲档误报/漏报 |
| 4 | 延迟探测 | 每 6 轮跑一次（`workers.js:1339`） | Agent 改成**按真实时间**每 30s 一次；旧 Agent 退化可接受，但不能更差 | 30s 档延迟图 3 分钟才更新 |
| 5 | 请求尖峰 | 所有 Agent 同相位 | Agent 睡眠加 ±10% 抖动；档位切换后错峰 | 切档瞬间 Worker QPS 尖刺 |

**服务端权威网速**示例（放在 `/update` 的 UPDATE 之前）：

```js
const nowMs = Date.now();
const prevTs = Number(serverExists.last_updated) || 0;
const prevRx = parseFloat(serverExists.net_rx || '0');
const prevTx = parseFloat(serverExists.net_tx || '0');
const curRx = parseFloat(metrics.net_rx || '0');
const curTx = parseFloat(metrics.net_tx || '0');
const dt = (nowMs - prevTs) / 1000;

let inSpeed = metrics.net_in_speed, outSpeed = metrics.net_out_speed;
if (dt > 0.5 && dt < 3600 && curRx >= prevRx && curTx >= prevTx) {
  inSpeed = String(Math.max(0, (curRx - prevRx) / dt));
  outSpeed = String(Math.max(0, (curTx - prevTx) / dt));
}
```

> 这一改动同时修好了 VM 计数器回绕、Agent 卡顿、手动改配置导致的“瞬时归零”问题；即使永远不升级旧 Agent，网速也是对的。

阈值统一 helper（前台/后台/TG 三处共用）：

```js
export function effectiveOfflineMs(sys) {
  const base = (parseInt(sys.offline_threshold || '30', 10) || 30) * 1000;
  if (sys.frequency_mode !== 'dynamic') return base;
  const idle = (parseInt(sys.report_interval_idle || '30', 10) || 30) * 1000;
  return Math.max(base, idle * 2 + 10_000);       // 容忍漏报一轮 + 10s 余量
}
export function effectiveAlertMs(sys) {
  const base = (parseInt(sys.alert_threshold || '120', 10) || 120) * 1000;
  return Math.max(base, effectiveOfflineMs(sys) + 30_000);
}
```

### 4.7 档位收敛延迟（必须如实告知）

| 场景 | 延迟 | 原因 |
|---|---|---|
| 无人 → 有人（看板打开） | 0 ~ idle 档（默认 ≤30s） | 下一次 `/update` 才拿到 5s/10s |
| 有人 → 无人 | ≤10s（正常）/ ≤120s（DO 异常兜底） | `webSocketClose` 立即重算；租约/告警兜底 |
| 管理员档 ↔ 公开档 | 下一次上报 | 同上 |

这不是实现缺陷，而是“HTTP 轮询 Agent”的物理上限。若要像 K-UI 一样**秒级**收敛，见第 9 章 M8：把指标上报也迁到常驻 Python Agent 的同一条 WS 上，服务端直接 push `{type:"policy"}`。**验收 R3/R4 不依赖 M8**，M8 是体验增强。

### 4.8 配置项与后台 UI

`settings` 新增：

| key | 默认 | 范围 | 说明 |
|---|---|---|---|
| `frequency_mode` | `fixed` | `fixed`/`dynamic` | 灰度开关；默认保持现状 |
| `report_interval` | `5` | fixed 1–600（现有后台输入框 1–120）；dynamic 时按 admin 档 5–60 | 复用为 **admin 档**，老用户无感 |
| `report_interval_public` | `10` | 10–120 | public 档 |
| `report_interval_idle` | `30` | 30–600 | idle 档 |
| `presence_state` | `{}` | 内部 | `{tier,interval,until,updated}`，由 DO 写 |

> dynamic 模式下把 `report_interval` 输入框的 `min/max` 改成 5/60，并做三档联动校验（public≥admin、idle≥public）；fixed 模式保持现有 1–120，避免老用户配置被判非法。

后台新增“动态频率”卡片：

- 开关：`固定频率 / 按观看人群自动调整`。
- 三个数字框（带上下限校验，非法组合置灰保存）。
- 实时状态：`当前档位：admin · 5s · 3 位管理员 / 1 位访客`，数据来自 `GET /api/presence/status`（Basic 保护，10s 轮询，仅后台页打开时）。
- 说明文案：公开档 10s 是 K-UI 原设定；若要公开也 5s，把 `public` 下限改 5 即可（但不再与 K-UI 同款）。

### 4.9 成本模型（免费额度是否扛得住）

单节点每天上报次数 `= 86400 / 间隔`：

| 档位 | 单节点/天 | 10 节点/天 |
|---|---:|---:|
| 5s（admin 常开） | 17,280 | 172,800 |
| 10s（public 常开） | 8,640 | 86,400 |
| 30s（无人） | 2,880 | 28,800 |

- Workers 免费额度按 **10 万请求/天** 计（以 Cloudflare 当前定价页为准；免费计划超额是**直接失败**，不会自动转按量）。10 节点只有在“大部分时间无人看”时才能落在免费区内；这是 K-UI 设计 30s 空闲档的原因。
- 上表**未计面板自身的 4 秒轮询**：一个常开标签页就是 21,600/天。10 节点 + 1 个常开公开页在 10s 档约 108k/天，已经超免费。因此要么接受偶尔超限，要么做 M8 的“按档位降轮询/WS 增量推送”。
- 终端消息同样消耗 DO 请求：浏览器按键若逐键发送，重交互会很快吃额度；前端按 16ms 合并、Agent 输出按 64KB/8ms 合并后，消息数可降一个数量级。轻度运维没问题，长时间挂着 `top`/大量 `cat` 要留意免费额度。
- 本方案不增加每次上报的 DO 调用（档位从 `settings` 读），新增的 DO 请求只有：面板 presence WS 心跳（25s/人）、终端消息。相比“每次 `/update` 问一次 DO”省一个数量级。
- 面板每 4 秒整页 AJAX 才是请求大头（一个标签页 21,600/天）。可选的下一步优化：按档位把刷新降到 5/10s，或改成 JSON/WS 增量推送（第 9 章 M8）。**本方案不强制改**，避免影响现有交互。

### 4.10 灰度与回滚

1. 先部署代码，`frequency_mode=fixed`：所有行为与今天完全一致（只多了 DO 类和表）。
2. 打开 `dynamic`，观察 24h：离线误报、TG、网速、图表、Worker 用量。
3. 异常时把开关拨回 `fixed`，Agent 在下一轮回到 `report_interval`；DO 可留着不影响。

---

## 5. 常驻网页终端

### 5.1 目标行为（Komari 对齐清单）

| 能力 | Komari 的做法 | 本方案 |
|---|---|---|
| 真 PTY | Linux `creack/pty`，Windows `conpty` | Linux 用 Python 标准库 `pty`/`termios`/`fcntl` 实现；**Windows 不做**（见 5.12） |
| 双向流 | 二进制帧=终端数据，文本帧=控制 | 同语义；DO→浏览器帧头加 4 字节序号用于重放 |
| 生命周期 | 浏览器 `assigned(request_id)` → Agent 连接 → `ready` | 同：`assigned` → `ready`，错误走 `error` |
| 断线 | `abort`，会话保留 5 分钟，可重连 | 同 5 分钟；额外做 256KB 输出回放 |
| 结束 | `terminate` 是终态，不重连 | 同 |
| resize | 浏览器→服务端→Agent | 同，防抖 150ms |
| 保活 | 30s ping / 75s 读超时 | 同量级；**应用层 ping 走 `webSocketMessage` 并刷新 `lastSeen`**，不用 `setWebSocketAutoResponse`（auto-response 不会执行 JS，会跳过租约刷新） |
| 审计 | 一会话一条日志，结束时更新 | D1 `terminal_audit` 同模型 |
| 多端 | 同一会话只允许一个浏览器 | 同；额外标签页=新会话 |

**与 Komari 终端页的范围对齐**：Komari 的 `/terminal` 是一个工作区，除终端外还有多标签、分屏（`splitTree.ts` / `TerminalPaneTree.tsx`）、可恢复会话列表、搜索、远程文件树/文件编辑、资源监控、背景媒体。本方案对齐其中的**终端交互核心**：多标签、搜索、5 分钟可恢复会话、窗口自适应；分屏在协议上天然支持（一个 pane 一个 session），可作为 M5 的选做项；文件管理与编辑器属于另一套文件协议，列入“明确不做”。这样不会把“同款终端”偷换成“同款文件管理器”，也不会漏掉你要的输入框。

### 5.2 为什么必须新增常驻 Agent（方案对比）

| 方案 | 能否“持续交互” | 代价 | 结论 |
|---|---|---|---|
| A. DO + 常驻 Python Agent + Linux PTY | ✅ 真交互，vim/top 可用 | 新增一个 Python 包 + 一条常驻控制 WS（每个会话再开一条流 WS）；需 Python 3.9+ 与 `websockets` 依赖 | **采用** |
| B. `/update` 回包里带命令，Agent 执行后回传 | ❌ 每命令 1 个轮询周期，无 PTY、无颜色、无全屏程序 | 改动最小 | 仅作为“只读命令执行”降级，不满足 R1 |
| C. Worker `connect()` 直连 VPS SSH | ❌ VPS 多在 NAT 后；要暴露 22 端口；DO 无法持 TCP | 安全风险高 | 否决 |
| D. 浏览器直连 VPS 上的 ttyd/wetty | ❌ 要额外端口/证书/鉴权；与面板割裂 | 运维成本高 | 否决 |

> 明确：**shell 脚本 + HTTP 轮询在物理上做不到“同款持续交互”**。任何声称只改 Worker 就能实现的方案，都是把“命令执行”包装成“终端”。

### 5.3 连接拓扑

```
浏览器 ──(1) POST /api/term/session (Basic)──> Worker ──> AgentHub(node) ──> Agent 控制 WS
浏览器 ──(2) WS /api/term/ws?ticket=... ─────> Worker ──> TerminalRoom(session)
Agent  ──(3) 常驻 WS /api/term/agent ────────> Worker ──> AgentHub(node)
Agent  ──(4) WS /api/term/stream?session=... ─> Worker ──> TerminalRoom(session)
                                     (2)+(4) 配对后开始二进制转发
```

```mermaid
sequenceDiagram
  autonumber
  participant B as 浏览器
  participant W as Worker
  participant A as AgentHub
  participant T as TerminalRoom
  participant G as Python Agent

  B->>W: POST /api/term/session (Basic)
  W->>T: init(session, node)
  W->>A: open(session, cols, rows)
  A->>G: term.open
  W-->>B: session_id + 60s ticket

  B->>W: WS /api/term/ws (session, ticket)
  W->>T: 转发 Upgrade
  G->>W: WS /api/term/stream (session, token)
  W->>T: 转发 Upgrade
  T-->>B: assigned / ready

  B->>T: binary（键盘）
  T->>G: binary（原样）
  G->>T: binary（PTY 输出）
  T->>B: 4B seq + 输出
  B->>T: ack（每秒/64KB）
```

### 5.4 鉴权链

| 步骤 | 凭据 | 校验 | 有效期 |
|---|---|---|---|
| 打开终端页 | Basic `admin:API_SECRET` | 现有 `checkAuth` | 会话级 |
| 建会话 | Basic + `node` | 节点存在、`terminal_enabled`、并发配额 | 即时 |
| 浏览器 WS | 短期票据（HMAC） | `node/session/exp/nonce` 签名 + nonce 单次 | 60s |
| Agent 控制 WS | 每节点派生 token | `HMAC(API_SECRET, "term.v1:"+nodeId+":"+term_epoch)` 重算比对 | 常驻 |
| Agent 流 WS | 同上 + `session` | token 属于该节点，session 属于该节点 | 会话级 |

**票据格式**（无状态、可单次使用）：

```text
v1.<exp>.<nonce>.<role>.<sig>
sig = base64url(HMAC-SHA256(API_SECRET, `${node}.${session}.${exp}.${nonce}.${role}`))
```

- Worker 校验签名与过期，`TerminalRoom` 再用 `used:<nonce>` 防重放（60s 后 alarm 清理）。
- 不使用 Cookie：面板是 Basic 认证，Cookie 方案会引入 CSRF 面；票据只在 URL 里活 60 秒。

**Agent token 的发放（注意 `/install.sh` 是匿名可取的）**：不能在这个路由里“现场生成并落库”，否则任何知道节点 ID 的人都能给自己签一个 root shell 凭据。改为**确定性派生**：

```text
term_token = base64url(HMAC-SHA256(API_SECRET, `term.v1:${nodeId}:${term_epoch}`))
```

- 不落库；校验时用同样公式重算并做常量时间比较。
- `servers.term_epoch` 默认 0；后台“轮换终端凭据”把它 +1，旧 Agent 立即 401，重装即可。
- 安装命令由后台在 `getCmds()`（`workers.js:127-143`）里拼装，本来就已经带 `API_SECRET`，追加 token 不增加暴露面；由于不做 Windows 终端，只需扩展 Linux 分支：
  - Linux：`curl -sL .../install.sh?os=... | bash -s <id> <secret> <term_token>`，脚本读 `$3`。
  - Windows：`install.ps1` **不追加 token**，保持原指标安装逻辑；`agent_os=windows` 的节点直接拒绝终端请求。
- 实现注意：`crypto.subtle.sign` 是异步的，`getCmds()` 要改成 `async` 并在调用处 `await`（或先批量算好 token），否则会拿到 `[object Promise]`。
- 注意 `/install.ps1` 目前**并不校验** `secret`，只是把它写进脚本（`workers.js:1055-1071`）；真正的校验在 `/update`。本方案在 M7 顺手补上 `secret === env.API_SECRET` 的校验（纵深防御，不改变功能）。
- 改 `API_SECRET` 会让所有派生 token 失效（与现有指标 Agent 必须重装的行为一致），属于预期的安全轮换。

### 5.5 会话状态机

```mermaid
stateDiagram-v2
  [*] --> created: POST /api/term/session
  created --> waiting_agent: AgentHub 通知 Agent
  waiting_agent --> ready: Agent 流 WS 到达
  waiting_agent --> failed: 10s 超时 / Agent 不在线
  ready --> suspended: 浏览器断开
  ready --> suspended: Agent 断开
  suspended --> ready: 5 分钟内重连
  suspended --> closed: 超时
  ready --> closed: terminate / shell 退出 / 到达最大时长
  failed --> closed
  closed --> [*]
```

- `waiting_agent` 上限 10s，超时给浏览器 `error{code:"agent_offline"}`，提示“该节点未安装/未启动终端代理”。
- `suspended` 保留 5 分钟（与 Komari 一致），期间 Agent 侧 PTY 不杀。
- 注意：**浏览器断开只进入 `suspended`，Agent 流 WS 保持**；只有 Agent 流断开且 5 分钟内没恢复，才 `terminate` 并杀 PTY。这样断线期间的输出仍在 DO 缓冲里。
- 最大会话时长 12h；空闲（无输入且无输出）30 分钟自动关闭，可配置。

### 5.6 帧协议

> 这里不是把 Komari 的 v2 JSON-RPC 原样搬过来：Komari 是 Gin + 进程内 session map，CF 是 Worker + DO，传输层不同。本方案只对齐**语义**（二进制=PTY、文本=控制、assigned/ready/abort/terminate、5 分钟保留），帧格式按 DO 的约束重写，避免引入一整套 RPC 栈。

#### 0. HTTP 端点（全部在 HTML 兜底路由之前处理）

| 方法 | 路径 | 鉴权 | 作用 |
|---|---|---|---|
| POST | `/api/presence/ticket` | 可选 Basic | 发 presence 票据，返回 `{ticket, role, expires_in}` |
| GET | `/api/presence/ws` | 票据 | 升级到 `PresenceHub` |
| GET | `/api/presence/status` | Basic | 后台卡片读实时人数/档位 |
| POST | `/api/term/session` | Basic | 建会话 `{node,cols,rows}` → `{session_id,ticket,ws_url}` |
| POST | `/api/term/reattach` | Basic | 为已有会话续票 `{session}` → `{ticket,ws_url}` |
| GET | `/api/term/ws` | 票据 | 浏览器终端 WS |
| GET | `/api/term/agent` | 节点 token | Agent 常驻控制 WS |
| GET | `/api/term/stream` | 节点 token | Agent 会话流 WS |
| GET | `/api/term/state` | Basic | 会话列表/状态（后台展示用） |

> 所有 WS 路由都必须放在 `GET /` 的 HTML 渲染之前；`Origin` 不在允许列表直接 403。

#### A. Agent 控制 WS（AgentHub）

| 方向 | 帧 | 负载 | 说明 |
|---|---|---|---|
| S→A | `hello` | `{server_time, policy, features:["term.v1"]}` | 连接即发 |
| A→S | `ready` | `{node_id, version, os, arch}` | Agent 自报 |
| S→A | `term.open` | `{session_id, cols, rows, shell}` | 建会话 |
| S→A | `term.kill` | `{session_id}` | 强制结束 |
| A→S | `term.exited` | `{session_id, code}` | shell 退出 |
| S↔A | `ping`/`pong` | — | 25s 心跳 |
| S→A | `policy` | `{admin,public,idle}` | M8 用；现在可忽略 |

#### B. Agent 流 WS（TerminalRoom）

| 方向 | 帧类型 | 内容 |
|---|---|---|
| A→S | binary | PTY 原始字节（≤8KB/帧，8ms 合并） |
| S→A | binary | 键盘输入原始字节 |
| S→A | text | `{type:"resize",cols,rows}` / `{type:"terminate"}` / `{type:"ping"}` |
| A→S | text | `{type:"terminate"}` / `{type:"pong"}` |

#### C. 浏览器 WS（TerminalRoom）

| 方向 | 帧类型 | 内容 |
|---|---|---|
| S→B | text | `assigned{session_id}` / `ready{...}` / `error{code,message}` / `exit{code}` / `abort{reason}` / `terminate` |
| S→B | binary | `[4B 大端 seq][PTY 数据]`，seq 单调递增 |
| B→S | binary | 键盘原始字节 |
| B→S | text | `{type:"resize",cols,rows}` / `{type:"ack",seq}` / `{type:"resume",ack}` / `{type:"terminate"}` / `{type:"ping"}` |

**前向兼容规则**（照抄 Komari 的思路）：不认识的控制消息忽略；非 JSON 的文本帧按终端内容处理；二进制帧永不解析成控制。

### 5.7 TerminalRoom 的关键实现

- **序号与环形缓冲**：输出帧 `seq++`，内存保留最近 256KB；**浏览器断开/挂起时**把缓冲快照写一次 DO 存储，活跃期间只留内存，避免每秒写存储。DO 万一被驱逐，最多丢最后一次快照之后的输出（重连发 `reset`）。
- **ack 与重放**：浏览器每秒或每收 64KB 回 `ack`；重连带 `resume{ack}`，DO 回放 `seq > ack` 的帧；若 ack 已被淘汰，发 `{type:"reset"}`，浏览器清屏重绘。
- **背压**：Agent 侧 `await ws.send()` 阻塞会自然压住 PTY 读；DO 侧对单会话输出限速 1MB/s，超限丢弃“中间帧”并在恢复时发 `reset`，避免 `yes`/`cat 大文件` 打爆内存。
- **休眠**：用 `ctx.acceptWebSocket()`（Hibernation API），attachment 存 `{role, node, lastAck}`；`webSocketMessage` 被消息唤醒。空闲无输出的终端可以休眠，降低 DO 时长。
- **alarm**：每 60s 检查空闲/最大时长/票据过期；结束时写审计。

### 5.8 重连语义

| 断的是谁 | 行为 | 用户体验 |
|---|---|---|
| 浏览器（刷新/断网/关页） | **不关 Agent 流 WS**；DO 继续接收 PTY 输出并写入环形缓冲，只把浏览器标记为 absent | 5 分钟内回来，`resume{ack}` 回放断点后的输出 |
| Agent（网络抖动，进程仍在） | 流 WS 断开，`abort` 给浏览器，会话挂起 5 分钟；Agent 重连后重新 attach | 可恢复，输出继续 |
| Agent（进程崩溃/重启） | PTY 已随进程消失，无法恢复；`terminate` 给浏览器 | 明确结束，提示“终端代理已重启” |
| 双方都断 / 超过 5 分钟 | DO 发 `terminate` 并清理 | 明确结束，不无限占资源 |

> 与 Komari 的差异：Komari 重连后不保证补发断线期间的输出；本方案用 256KB 环形缓冲补上这一点。这是增强，不改变协议语义。

### 5.9 并发、配额、限流

| 维度 | 限制 | 说明 |
|---|---|---|
| 单节点并发会话 | 2 | 防止误开一堆 shell |
| 单管理员并发标签 | 5 | 前端提示 |
| 单会话输入 | 120 条/s、256KB/s | 防粘贴炸弹 |
| 输入合并 | 16ms 窗口 | 降低 DO 请求数；打字延迟可接受 |
| 单会话输出 | 1MB/s（软限） | 超限合并/丢弃中间帧 |
| 建会话 | 每 IP 6 次/分钟 | AgentHub 计数 |
| 票据 | 60s、单次 | 防重放 |

### 5.10 安全设计（终端=root shell，必须当高危功能）

- **默认关闭**：`terminal_enabled=false`；管理员显式开启。
- **强密码**：`API_SECRET` 是唯一入口，README 明确要求 ≥24 位随机串；建议叠加 Cloudflare Access 或 IP 规则。
- **可选二次确认**：打开终端前弹窗重输 `API_SECRET`；票据只发一次（Komari 用 TOTP，本项目没有 2FA，重输口令是等效的低成本方案）。
- **Origin 校验**：WS 握手校验 `Origin` 与面板域名一致，拒绝跨站。
- **审计**：每次会话写 `terminal_audit`（谁、哪个节点、IP/UA、开始/结束、字节数、结束原因、Agent 版本）；**不记录终端内容**（避免密码/密钥落库）。重连用的 256KB 环形缓冲只用于回放，会话结束即删除，不写 D1。
- **不落盘密钥**：Agent token 由 HMAC 派生，不存库；轮换只改 `term_epoch`。票据只在内存/URL 60s。
- **最小暴露**：终端页 `Cache-Control: no-store`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。
- **危险命令确认在前端做“防手滑”，不是安全边界**；真正的边界是“只有管理员能拿到票据”。

### 5.11 Python Agent 实现（Linux PTY）

**运行时与依赖**

- Python **3.9+**；只依赖 `websockets==12.0`（有 `py3-none-any` 纯 Python wheel，可随包分发，见 5.13）。
- 锁 12.0 的原因：客户端自定义头参数名是 `extra_headers`；13+ 改成了 `additional_headers`，升级时要同步改一行，锁版本可避免“装完才发现 API 变了”。
- 不用 `websocket-client` 的同步线程模型：`asyncio` + `loop.add_reader(master_fd)` 更适合“一个控制连接 + 多个 PTY 会话”的并发，避免线程间写同一连接的锁问题。
- 代码结构（详见 7.2）：`main.py`（重连/信号）、`control.py`（控制 WS）、`stream.py`（会话流 WS）、`pty_session.py`（PTY 生命周期）、`protocol.py`（帧编解码）。

**PTY 启动（`pty.fork()` + 立即 exec）**

```python
import os, pty, fcntl, termios, struct

shell = "/bin/bash"   # 实际从 /etc/passwd + bash/zsh/sh 白名单解析
env = {**os.environ, "TERM": "xterm-256color", "LANG": "C.UTF-8",
       "LC_ALL": "C.UTF-8", "COLORTERM": "truecolor"}

pid, master_fd = pty.fork()
if pid == 0:                                  # 子进程：只做 exec，不跑 Python 逻辑
    try:
        os.execvpe(shell, [shell, "-l"], env)
    finally:
        os._exit(127)

os.set_blocking(master_fd, False)             # 父进程：非阻塞读

def resize(cols: int, rows: int) -> None:
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
```

- `pty.fork()` 会 `setsid()` 并 `TIOCSCTTY`，子进程天然拥有控制终端——这是 `vim`、`top`、Ctrl+C/作业控制正常工作的前提。用 `subprocess` + `openpty` 很容易漏掉这一点。
- fork 只发生在“打开会话”的一瞬间，子进程立刻 `execvpe`；父进程是单线程 asyncio，不持有业务锁，风险可接受。
- shell 只从 `/etc/passwd` 的登录 shell 与 `bash/zsh/sh` 白名单里选；服务端下发的 `shell` 仅作提示，**不执行任意命令**。Alpine 的 `ash` 不加 `-l`（避免参数兼容差异），bash/zsh 才加。
- 退出/关会话：`os.killpg(pid, SIGTERM)`（`pid` 即新进程组），5s 后 `SIGKILL`，再 `os.close(master_fd)`。

**读写与背压**

```python
import asyncio

async def pump_pty(ws):
    loop = asyncio.get_running_loop()
    ready = asyncio.Event()

    def on_readable():
        ready.set()

    loop.add_reader(master_fd, on_readable)
    try:
        while True:
            await ready.wait()
            ready.clear()
            loop.remove_reader(master_fd)      # 发送期间暂停读，形成背压
            try:
                data = os.read(master_fd, 65536)
            except BlockingIOError:
                loop.add_reader(master_fd, on_readable)
                continue
            except OSError:
                break
            if not data:                       # EIO / shell 退出
                break
            await ws.send(data)                # 发送慢时自然等待
            loop.add_reader(master_fd, on_readable)
    finally:
        try:
            loop.remove_reader(master_fd)
        except Exception:
            pass
```

- 输出按 64KB 分块；输入用 `os.write(master_fd, data)`。
- 单块发送 + `await` 天然反压；不需要额外队列，也不会因 `yes`/大文件无限堆内存。DO 侧再按 1MB/s 软限速兜底。

**会话保留与重连**

- 浏览器断开时，**TerminalRoom 不关闭 Agent 流 WS**，继续把 PTY 输出写入 DO 环形缓冲；所以 Python Agent 不需要自己缓存断线期间的输出。
- 只有 DO 在 5 分钟保留期结束后发 `terminate`，Agent 才杀 PTY。
- 控制 WS 断线：指数退避 1s→30s（±20% 抖动）重连；重连后重新 `ready`，已有会话流不受影响。
- 流 WS 断线：按 1s→10s 退避用同一 `session` 重连；DO 还在就重新 attach，已 `terminate` 则退出并杀 PTY。
- 控制 WS 连接：`websockets.connect(f"{base}/api/term/agent", extra_headers={"X-Node-Id": node_id, "X-Node-Token": token}, ping_interval=20, ping_timeout=20)`。
- 心跳：应用层 `{"type":"ping"}` 每 25s；`websockets.connect(..., ping_interval=20, ping_timeout=20)` 处理协议层保活。
- 进程由 systemd/OpenRC 守护，`Restart=always`；SIGTERM 时先杀所有 PTY 再退出。

**Python 的边界**

- 只支持 Linux：依赖 `pty/termios/fcntl/select`，这些在 Windows 上没有等价物（ConPTY 要 `pywinpty` + Windows 服务封装，见 5.12）。
- 运行身份：root（否则无法给任意系统开 shell）；配置 0600，日志不记录终端内容。
- 版本号：`CFMON_TERM_VERSION = "2026.12.1"`，在 `ready` 里上报；AgentHub 顺手写 `servers.term_version`，后台列表显示并可提示升级。

### 5.12 Windows：明确不包含

按你的选择，**本方案不做 Windows 终端**，只保留原有的 PowerShell 指标 Agent：

- `agent_os=windows` 的节点在列表/详情页显示“终端（仅 Linux）”，按钮禁用；`POST /api/term/session` 返回 `400 unsupported_os`。
- `install.ps1` 不追加任何终端逻辑（M7 只补 `secret` 校验），不装 Python、不下载终端组件；Windows 的指标、告警、历史图完全不受影响。
- 这不是遗漏，而是范围决定：Python 在 Windows 上要额外引入 `pywinpty`、Windows 服务包装、ConPTY 兼容矩阵，收益与成本不匹配。
- 如果以后要补：单独里程碑，用 `pywinpty` + `sc.exe`/`servicemanager`，不污染当前 Linux 代码路径。

### 5.13 安装、升级、分发

`GET /install.sh` 现有指标脚本逻辑（`workers.js:1284-1503`）保持不变，只把 wrapper 的参数从 `$1 $2` 扩成 `$1 $2 $3`（最后一行改成 `sh /tmp/cf_install.sh "$1" "$2" "$3"`），并追加“可选组件”：

```sh
# 终端组件（可选，Linux）
TERM_TOKEN="$3"   # 由后台安装命令传入：bash -s <id> <secret> <term_token>
[ -n "$TERM_TOKEN" ] || { echo "跳过终端组件（无 token）"; exit 0; }
command -v python3 >/dev/null || { echo "需要 python3"; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3,9) else 1)' || { echo "需要 Python 3.9+"; exit 1; }

install -d -m 700 /opt/cfmon-term /etc/cfmon-term
curl -fsSL "https://<worker>/dl/cfmon-term.tar.gz" -o /tmp/cfmon-term.tar.gz
tar -xzf /tmp/cfmon-term.tar.gz -C /opt/cfmon-term
python3 -m venv /opt/cfmon-term/venv || { echo "venv 创建失败，请安装 python3-venv / py3-pip"; exit 1; }
/opt/cfmon-term/venv/bin/pip install --no-index --find-links /opt/cfmon-term/wheels websockets==12.0

cat > /etc/cfmon-term/config.json <<EOF
{"worker_url":"https://<worker>","node_id":"<id>","token":"${TERM_TOKEN}"}
EOF
chmod 600 /etc/cfmon-term/config.json

if command -v systemctl >/dev/null 2>&1; then
  install -m 644 /opt/cfmon-term/packaging/cfmon-term.service /etc/systemd/system/
  systemctl daemon-reload && systemctl enable --now cfmon-term
else
  install -m 755 /opt/cfmon-term/packaging/cfmon-term.openrc /etc/init.d/cfmon-term
  rc-update add cfmon-term default && rc-service cfmon-term restart
fi
```

- `$3` 为空时（老安装命令）**跳过整个终端组件**，只装指标探针，避免生成空 token 的坏配置。
- 前置依赖：Debian/Ubuntu `apt-get install -y python3 python3-venv`；Alpine `apk add python3 py3-pip`。脚本检测缺失时明确报错，不静默失败。
- 服务单元：`WorkingDirectory=/opt/cfmon-term`、`Environment=PYTHONPATH=/opt/cfmon-term`、`ExecStart=/opt/cfmon-term/venv/bin/python -m cfmon_term.main`、`Restart=always`；OpenRC 等价。
- 依赖策略：优先 `venv`；不自动往系统 Python 装包（Debian 12+ 的 PEP 668 会直接拒绝），venv 建不起来就让用户先装 `python3-venv`。
- 离线/国内网络：`/dl/cfmon-term.tar.gz` 里带 `wheels/websockets-12.0-py3-none-any.whl`，安装用 `--no-index --find-links`，不访问 PyPI；需要更新时换 tarball 版本即可。
- Worker 路由 `/dl/cfmon-term.tar.gz` 代理仓库 release 资产并加 Cache API；不需要 GitHub 直连。
- tarball 由 `make package`（或 CI）生成，固定包含 `cfmon_term/`、`wheels/`、`packaging/` 三部分；版本号写在 `cfmon_term/__init__.py`。
- 升级：重跑安装命令（token 会轮换，旧连接断开）；Agent 启动时上报版本，后台提示“可升级”。
- 卸载：systemd 用 `systemctl disable --now cfmon-term`，OpenRC 用 `rc-service cfmon-term stop && rc-update del cfmon-term`；再 `rm -rf /opt/cfmon-term /etc/cfmon-term` 及对应 service 文件；不影响指标探针。

---

## 6. 前端：xterm + FinalShell 输入框

### 6.1 入口与页面

- 路由：`GET {admin_path}/terminal?node=<id>`（Basic 保护），独立全屏页，不塞进 160KB 的后台字符串里。
- 节点列表每行、节点详情页各加一个“终端”按钮；`is_public` 前台不显示；`agent_os=windows` 的节点按钮禁用并提示“仅 Linux 支持终端”。
- 首版用独立页（降低与现有 160KB 模板的耦合）；后续若要“点按钮弹浮层”，用 iframe 嵌同一页面即可，WS 协议不变。
- 支持多标签：页内“+ 新标签”，每标签一个独立会话/PTY。
- 不注入自定义 CSS/JS（后台的 `custom_css/custom_script` 会影响 xterm），终端页自成一色。

### 6.2 线框

```
┌──────────────────────────────────────────────────────────────────────┐
│ ● 香港-01  已连接 12ms  │ 5s 实时 │ 会话 00:12:34 │ 重连 清屏 搜索 字体+ 关闭 │
├──────────────────────────────────────────────────────────────────────┤
│                                                                      │
│  root@hk01:~# ls -al                                                 │
│  total 48                                                            │
│  ...                                                      (xterm.js) │
│                                                                      │
├──────────────────────────────────────────────────────────────────────┤
│ [历史▾] [快捷命令] │ > docker ps -a                             [发送] │
│                    │ Alt+↑历史  Tab补全  Ctrl+Enter多行  Ctrl×2终端   │
├──────────────────────────────────────────────────────────────────────┤
│ Ctrl  Esc  Tab  ↑  ↓  ←  →  PgUp  PgDn   （移动端按键条，桌面端可隐藏） │
└──────────────────────────────────────────────────────────────────────┘
```

### 6.3 xterm 配置

- `@xterm/xterm@6.0.0` + `@xterm/addon-fit@0.11.0` + `addon-web-links@0.12.0` + `addon-search@0.16.0` + `addon-unicode11@0.9.0`（jsDelivr，锁定版本；如需保守可整体降到 5.5.0 / fit 0.10.0，API 相同；国内可换 unpkg 回退）。
- 具体引入：

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css">
<script src="https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/lib/xterm.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.11.0/lib/addon-fit.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-web-links@0.12.0/lib/addon-web-links.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-search@0.16.0/lib/addon-search.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@xterm/addon-unicode11@0.9.0/lib/addon-unicode11.js"></script>
```

- `scrollback: 5000`、`fontFamily: "JetBrains Mono, Consolas, monospace"`、`fontSize: 14`、`cursorBlink: true`、`allowProposedApi: true`。
- 主题跟随面板 `theme1..theme6`，但默认深色；16 色板显式定义，保证 `htop`/`vim` 配色正常。
- 数据发送：`term.onData` 与输入坞共用一个写队列，**16ms 合并**成一帧二进制发送；`\r`、`\x03`、`\t`、方向键等控制输入立即 flush，避免回车延迟。
- `FitAddon` + `ResizeObserver`（150ms 防抖）→ 发 `resize`；窗口尺寸变化不重连。
- 复制粘贴：`Ctrl+Shift+C/V`；右键菜单“复制/粘贴/全选”；多行粘贴前确认。
- 搜索：`Ctrl+Shift+F`，SearchAddon 高亮。
- 断线：顶部黄色横幅“连接中断，5 分钟内可恢复”，倒计时 + “立即重连”。
- 可访问性：`screenReaderMode` 可开关；输入框有 `<label>`；焦点可见。

### 6.4 FinalShell 式输入坞（核心）

#### 布局与状态

- 位于 xterm 下方、固定高度（单行 44px，多行自适应到 160px）。
- 左侧：历史按钮、快捷命令按钮；中间：`<textarea>`；右侧：发送按钮、同步开关。
- 状态：`空闲` / `发送中`（禁用 150ms 防连点）/ `确认中`（危险命令）/ `离线`（禁用并提示）。

#### 键位（默认，可配置）

| 键 | 行为 |
|---|---|
| `Enter` | 发送当前行 + `\r` |
| `Shift+Enter` | 换行（不发送） |
| `Ctrl+Enter` | 发送多行（逐行确认） |
| `↑` / `↓` | 历史上下条（光标在首/末行时） |
| `Alt+↑` | 打开历史下拉（模糊搜索） |
| `Alt+←` / `Alt+→` | 按 shell 字段左右跳转（FinalShell 的“左右键选字段”）；可在设置里改为普通 `←/→` 直接跳字段，完全对齐 FinalShell |
| `Tab` | 本地补全候选；无候选则发 `\t` 给远端补全路径 |
| `Esc` | 关闭下拉/确认框；再按一次聚焦终端 |
| `Ctrl` 连按两次 | 焦点切到终端（FinalShell 同款） |
| `Ctrl+L` | 清屏（发 `\x0c`） |
| `Ctrl+C` | 发 `\x03`（中断） |

> 中文输入：监听 `compositionstart/compositionend`，组合输入期间 `Enter` 不发送，避免拼音上屏被当成执行。这是输入框方案相对“直接打 xterm”的最大优势，必须做。
>
> FinalShell 的“左右键选字段”默认只对历史召回的命令生效；本方案默认用 `Alt+←/→`，同时在设置里提供“`←/→` 直接按字段跳转”开关，打开后与 FinalShell 的习惯一致。两种模式都不影响 `Shift+←/→` 选文本。

#### 历史

- 存储：`localStorage["cfmon.term.hist.<nodeId>"]`，结构 `{v:1, items:[{c,n,t}]}`，上限 500 条，去重提前。
- 写入：发送成功即记；连续重复只加计数。
- 读取：上下键单步；Alt+↑ 打开可搜索列表（子串 + 首字母模糊）。
- 清空：面板内“清空历史”，不影响远端 `~/.bash_history`。

#### 快捷命令（快捷命令面板）

- 结构：`{id,name,cmd,params[],confirm?}`，存 `localStorage["cfmon.term.snippets"]`，支持导入/导出 JSON。
- 参数：`{{param}}` 占位符，发送前弹小表单（FinalShell 的“自定义命令参数”）。
- 面板：抽屉式，每行“名称 + 命令预览 + 发送”；支持分组、搜索、拖拽排序。
- 预置 8 条：磁盘、内存、负载、网络、服务状态、日志、Docker、重启（重启需确认）。

#### 危险命令确认

正则命中即弹窗，显示“节点名 + 完整命令 + 影响”，需输入节点名或二次点击确认：

```js
const DANGEROUS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+\/(\s|$)/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\b[^\n]*\bof=\/dev\//i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\b(shutdown|reboot|halt|poweroff)\b/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bchmod\s+-R\s+777\s+\//i,
  /\b(curl|wget)\b[^\n]*\|\s*(ba)?sh\b/i,
];
```

#### 补全

1. 输入以 `cd `/`ls `/`cat ` 等路径类命令开头 → 直接把 `\t` 发给远端，由 shell 补全（真实文件系统）。
2. 否则本地候选 = 历史 + 快捷命令名 + 内置命令表；边输入边在光标后显示灰色 ghost 建议（取最高分历史/快捷命令），`Tab`/`→` 接受，`Tab` 再按循环，`Esc` 关闭。
3. 不做本地路径缓存（需要 SFTP，见“明确不做”）。

#### 同步输入（多标签）

- 工具栏“同步”开关；开启后发送到所有勾选的标签。
- 每个标签有勾选框；默认只同步“当前组”。
- 危险命令在同步模式下**逐标签确认一次总确认**，确认文案列出所有目标节点。

#### 多行粘贴

- 检测 `\n`：弹“检测到 N 行，逐行执行 / 仅粘贴不执行 / 取消”。
- 逐行执行：每行 + `\r`，间隔 80ms，遇到空行/`#` 注释跳过（可关）。
- 仅粘贴：用 bracketed paste（`\x1b[200~ ... \x1b[201~`）写入，不执行。

### 6.5 快捷键总表

| 场景 | 快捷键 |
|---|---|
| 终端聚焦 | `Ctrl+Shift+F` 搜索、`Ctrl+Shift+C/V` 复制粘贴、`Ctrl+Shift+K` 清屏 |
| 输入框聚焦 | 见 6.4 |
| 全局 | `Ctrl+Alt+T` 新建标签、`Ctrl+Alt+W` 关闭标签、`F11` 全屏 |
| 移动端 | 底部按键条：Ctrl/Esc/Tab/方向/PgUp/PgDn/Home/End |

### 6.6 移动端

- 输入框 `font-size:16px` 防 iOS 缩放；`enterkeyhint="send"`。
- 按键条横向滚动；`Ctrl` 为粘滞键（点一次高亮，再点字母组合）。
- 终端区域 `touch-action: pan-y`，双指缩放字体（可选）。
- 断线自动重连 + 前台恢复 `visibilitychange` 立即重连。

### 6.7 与现有面板的兼容

- 终端页不加载 `custom_bg/custom_css/custom_script`；避免半透明主题把 xterm 搞花。
- 字体/主色读取 `sys.theme` 映射，保持视觉一致。
- 节点列表按钮沿用现有卡片/表格样式；移动端不挤压布局（图标按钮）。
- 所有新增文案中文，和现有后台一致。

---

## 7. 文件级修改清单

### 7.1 现有文件

| 文件 | 改动 |
|---|---|
| `wrangler.toml` | 增加 3 个 DO 绑定 + `[[migrations]] new_sqlite_classes`；新增可选 `[vars]`：`TERM_AGENT_VERSION`、`DO_LOCATION_HINT` |
| `src/index.js`（唯一入口） | 路由前插 WS/终端/票据；`sys` 默认值加新键；`/update` 接频率裁决 + 权威网速；`checkOfflineNodes`/渲染改用 `effectiveOfflineMs`；后台 UI 加“动态频率”卡片与“终端”入口；`getCmds()` 生成安装命令时追加派生 token（仅 Linux `$3`）；`/install.sh` 追加 Python 终端组件（`install.ps1` 不追加终端逻辑）；新增 `GET /admin/terminal` 页面；新增 `/dl/cfmon-term.tar.gz` |
| `workers.js`（根） | 改成 `export { default } from './src/index.js'; export * from './src/index.js';`，消除双份源码；或删除并把 `wrangler.toml` 的 `main` 指到 `src/index.js`（二选一，必须只留一个真身） |
| `readme.md` | 新增“网页终端”“动态频率”两节：安装、开关、安全提示、免费额度说明 |
| `nodes.json` | 不动（主题/节点缓存） |

### 7.2 新增文件

| 文件 | 职责 | 预估行数 |
|---|---|---:|
| `src/frequency.js` | 三档常量、策略校验、档位选择、`effectiveOfflineMs` | 120 |
| `src/presence.js` | `PresenceHub` DO：WS、计数、租约、落库、alarm | 260 |
| `src/agent-hub.js` | `AgentHub` DO：控制 WS、`term.open/kill`、版本、票据计数 | 280 |
| `src/terminal-room.js` | `TerminalRoom` DO：双 WS、seq、环形缓冲、ack/重放、限流、超时 | 480 |
| `src/terminal-auth.js` | HMAC 票据签发/校验、nonce、Origin | 120 |
| `src/terminal-page.js` | 终端页 HTML/CSS/JS 模板（xterm + 输入坞） | 900 |
| `src/http.js`（可选） | `json()`、`clampInt()`、CORS/安全头，减重复 | 80 |
| `agent/cfmon_term/__init__.py` | 版本号、包导出 | 20 |
| `agent/cfmon_term/main.py` | 入口、配置加载、控制 WS 重连、信号处理 | 220 |
| `agent/cfmon_term/control.py` | 控制 WS、`term.open/kill`、`ready`、心跳 | 260 |
| `agent/cfmon_term/stream.py` | 会话流 WS、binary/text 帧、resize/terminate | 240 |
| `agent/cfmon_term/pty_session.py` | `openpty`/`Popen`、`add_reader`、背压、进程组回收、5 分钟保留 | 380 |
| `agent/cfmon_term/protocol.py` | 控制帧编解码、版本 | 120 |
| `agent/cfmon_term/config.py` | 0600 配置、token、参数校验 | 90 |
| `agent/pyproject.toml`、`requirements.txt` | 元数据、`websockets==12.0` | 30 |
| `agent/packaging/cfmon-term.service`、`openrc` | systemd / OpenRC 单元 | 40 |
| `agent/packaging/wheels/websockets-12.0-py3-none-any.whl` | 离线依赖（安装时 `--no-index --find-links`） | — |
| `agent/tests/test_pty.py`、`test_protocol.py` | PTY/协议单元测试 | 300 |
| `package.json` + `vitest.config.mjs` | 仅开发依赖（wrangler、vitest、`@cloudflare/vitest-pool-workers`）；不影响部署 | 40 |
| `test/*.test.js` | 单元/集成测试 | 600 |

### 7.3 关键配置

```toml
# wrangler.toml
name = "tanzhen"
main = "src/index.js"
compatibility_date = "2026-06-05"

[[d1_databases]]
binding = "DB"
database_name = "monitor_db"
database_id = ""

[vars]
API_SECRET = "你的密码"

[[durable_objects.bindings]]
name = "PRESENCE"
class_name = "PresenceHub"

[[durable_objects.bindings]]
name = "AGENT_HUB"
class_name = "AgentHub"

[[durable_objects.bindings]]
name = "TERMINAL"
class_name = "TerminalRoom"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["PresenceHub", "AgentHub", "TerminalRoom"]
```

> 注意：`new_sqlite_classes` 是免费计划唯一可用的迁移方式；`new_classes` 需要付费计划。已部署过的项目要追加一个新 tag（如 `v2`），不能复用 `v1`。

### 7.4 关键代码骨架

**PresenceHub 计数与落库**

```js
export class PresenceHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx; this.env = env;
    this.policy = FREQ_DEFAULTS;
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('policy');
      this.policy = normalizePolicy(saved) || FREQ_DEFAULTS;
    });
    // 不要用 setWebSocketAutoResponse：它不执行 JS，会跳过 lastSeen 租约刷新。
  }

  viewers() {
    const n = { admin: 0, public: 0 };
    for (const role of ['admin', 'public']) {
      for (const ws of this.ctx.getWebSockets(role)) {
        const a = ws.deserializeAttachment() || {};
        if (a.visible !== false && Date.now() - (a.lastSeen || 0) < 90_000) n[role]++;
      }
    }
    return n;
  }

  async webSocketMessage(ws, message) {
    const a = ws.deserializeAttachment() || {};
    a.lastSeen = Date.now();
    if (message === 'ping') { ws.serializeAttachment(a); return ws.send('pong'); }
    try {
      const m = JSON.parse(message);
      if (m?.type === 'view') a.visible = m.visible !== false;
    } catch {}
    ws.serializeAttachment(a);
    await this.publish();
  }

  async webSocketClose(ws) {
    await this.publish();
  }

  async publish(force = false) {
    const counts = this.viewers();
    const { tier, seconds } = pickTier(counts, this.policy);
    const now = Date.now();
    const active = counts.admin + counts.public > 0;
    const prev = (await this.ctx.storage.get('state')) || {};
    const until = active ? now + 120_000 : 0;
    if (!force && prev.tier === tier && Number(prev.until) - now > 60_000) return;
    const state = { tier, interval: seconds, until, updated: now };
    await this.ctx.storage.put('state', state);
    // 只在变化/续租时写 D1，避免写放大
    await this.env.DB.prepare(
      "INSERT INTO settings (key,value) VALUES ('presence_state',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
    ).bind(JSON.stringify(state)).run();
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(JSON.stringify({ type: 'state', ...state, counts })); } catch {}
    }
    await this.ctx.storage.setAlarm(now + 30_000);
  }

  async alarm() {
    await this.publish();
    const hasViewers = this.ctx.getWebSockets().length > 0;
    await this.ctx.storage.setAlarm(Date.now() + (hasViewers ? 30_000 : 300_000));
  }
}
```

**浏览器 WS 接入（Worker 侧）**

```js
if (url.pathname === '/api/presence/ws') {
  const role = await verifyPresenceTicket(request, env, sys); // 'admin' | 'public' | null
  if (!role) return new Response('Forbidden', { status: 403 });
  const req = new Request(request);
  req.headers.set('X-Role', role);
  return env.PRESENCE.get(env.PRESENCE.idFromName('global')).fetch(req);
}
```

**TerminalRoom 输出帧（DO 侧）**

```js
sendToBrowser(bytes) {
  if (!this.browser) return;
  const seq = ++this.seq;
  const frame = new Uint8Array(4 + bytes.byteLength);
  new DataView(frame.buffer).setUint32(0, seq);
  frame.set(bytes, 4);
  this.ring.push({ seq, data: frame.slice(4) });
  this.trimRing(256 * 1024);
  try { this.browser.send(frame); } catch { /* 交给 close 处理 */ }
}
```

**最终输入框发送**

```js
function sendLine(cmd) {
  if (!cmd.trim()) return;
  if (hitDangerous(cmd)) { confirmDanger(cmd, () => doSend(cmd)); return; }
  doSend(cmd);
}
function doSend(cmd) {
  if (/[\r\n]/.test(cmd)) { sendMultiline(cmd); return; } // 弹“逐行执行/仅粘贴/取消”
  ws.send(encode(cmd + '\r'));
  rememberHistory(cmd);
  input.value = '';
  input.style.height = '44px';
}
// sendMultiline：逐行执行 = 每行 + '\r'、间隔 80ms、跳过空行；
//                仅粘贴 = `\x1b[200~...\x1b[201~`，不执行。
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return;                 // 中文拼音上屏
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendLine(input.value); }
  else if (e.key === 'ArrowUp' && !e.altKey) { e.preventDefault(); historyPrev(); }
  else if (e.key === 'ArrowUp' && e.altKey) { e.preventDefault(); openHistory(); }
  else if (e.key === 'Tab') { e.preventDefault(); complete(); }
});
```

---

## 8. 数据模型与迁移

### 8.1 `settings` 新键（无需改表结构）

`frequency_mode`、`report_interval_public`、`report_interval_idle`、`presence_state`、`terminal_enabled`、`terminal_max_sessions`、`terminal_idle_minutes`、`terminal_max_hours`、`terminal_require_reauth`。

`sys` 默认值对象（`workers.js:87-95`）同步补齐，确保首次访问不出现 `undefined`。

### 8.2 `servers` 新列

```sql
ALTER TABLE servers ADD COLUMN term_epoch INTEGER DEFAULT 0;
ALTER TABLE servers ADD COLUMN term_version TEXT DEFAULT '';
```

`term_epoch` 是终端凭据的轮换代数：token 由 `HMAC(API_SECRET, "term.v1:"+id+":"+epoch)` 派生，库里只存这一列，不存 token 本身。是否支持终端由 `agent_os` 决定（`windows` 拒绝），不再加 per-node 开关，避免两套开关打架。

`getCmds()` 的调用方（后台列表/详情查询，`workers.js:624`）要把 `term_epoch` 一起 SELECT 出来；否则派生 token 永远用默认 0，后台点“轮换”之后安装命令还是旧 token。

沿用现有“热迁移”模式（`workers.js:28-45`：`PRAGMA table_info` + `ALTER TABLE`，包在 try/catch 里），无需手动执行 SQL。

### 8.3 终端审计表

```sql
CREATE TABLE IF NOT EXISTS terminal_audit (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  actor TEXT,
  ip TEXT,
  ua TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  bytes_in INTEGER DEFAULT 0,
  bytes_out INTEGER DEFAULT 0,
  end_reason TEXT,
  agent_version TEXT
);
CREATE INDEX IF NOT EXISTS idx_term_audit_started ON terminal_audit(started_at DESC);
```

- 创建放在现有 `globalThis.dbInitialized` 初始化块里（`workers.js:10-59`），只跑一次。
- 保留 90 天，后台提供“清理过期审计”按钮（或 alarm 每周清）。
- 不存终端内容；如未来要录屏，走 R2 + 明确开关，不在本方案。

### 8.4 迁移顺序

1. 代码升级（建表/加列/DO 类），`frequency_mode=fixed`、`terminal_enabled=false`。
2. 手动触发一次 `deploy` 让 DO 迁移生效（Deploy Button 不保证执行 migrations，见 9.2）。
3. 打开动态频率。
4. 逐台安装终端 Agent，验证后开全局开关。

---

## 9. 部署、灰度、工作量

### 9.1 里程碑

| 阶段 | 内容 | 产出 | 人日 | 退出标准 |
|---|---|---|---:|---|
| M0 | 入口收敛（`workers.js` 去重）、测试脚手架 | 单一 `src/index.js`、`npm test` | 0.5 | 部署产物不变 |
| M1 | `PresenceHub` + 三档策略 + 票据 + 后台卡片 | 频率可开可关 | 3 | R3 验收通过 |
| M2 | 服务端权威网速、离线阈值、告警阈值、延迟时间驱动、Agent 抖动 | 频率切换数据不失真 | 2 | 5/10/30s 下网速误差 <5% |
| M3 | Python Agent（Linux PTY）+ 打包/安装脚本 | 可上机跑单节点 | 4.5 | 手工会话可用 |
| M4 | `AgentHub`/`TerminalRoom`/票据/协议 | 端到端通 | 5 | 交互、resize、重连 |
| M5 | 终端页 + FinalShell 输入坞 | 可视化交付 | 6 | R1/R2 验收 |
| M7 | 审计、限流、安全头、配额、`install.ps1` 校验 | 可对外开放 | 2 | 安全检查通过 |
| M8 | （可选）指标上报并入 Python Agent，秒级 policy push；面板轮询降频 | 完全对齐 K-UI 收敛速度 | 4 | 切档 <1s |

合计 **23 人日**（不含 M8）；单人约 4.5–5 周，双人并行约 2.5–3 周。关键路径：M3 → M4 → M5。

#### 推荐 PR 拆分（每步都可独立部署/回滚）

| PR | 内容 | 部署后行为 |
|---|---|---|
| PR1 | 入口收敛、DO 声明与空类、`wrangler.toml` 迁移、`package.json`/测试脚手架 | 与现在完全一致（DO 未启用） |
| PR2 | `settings` 新键、后台“动态频率”卡片、`PresenceHub` + 票据 + WS、面板挂载 | 只统计人数；`frequency_mode=fixed`，不影响 Agent |
| PR3 | `/update` 读档位 + 服务端权威网速 + 离线/告警阈值 helper + `TIER=` | 打开 dynamic 即生效；旧 Agent 兼容 |
| PR4 | Python Agent 骨架（配置、控制 WS、PTY、安装脚本、离线 wheel） | 单节点可手工开会话（无 UI） |
| PR5 | `AgentHub`/`TerminalRoom`/流协议/审计 | 端到端可用（可用脚本测试） |
| PR6 | 终端页 + xterm + FinalShell 输入坞 | 可视化交付 |
| PR7 | 限流、Origin/安全头、审计、`install.ps1` 校验 | 可对外开放 |
| PR8 | 文档、成本/告警、M8（可选） | 收尾 |

### 9.2 部署注意

- **Deploy to Cloudflare 按钮**会按 `wrangler.toml` 建 Worker/D1，但 DO migrations 是否被向导执行不确定；上线前用 `npx wrangler deploy` 手动跑一次，确认 `v1` 迁移已应用。
- 免费计划只能用 SQLite DO；本方案已按此设计。若账号/区域不支持 DO，则终端无法落地（只能升级 Workers Paid 或放弃），但动态频率部分仍可单独上线。
- 绑定名 `PRESENCE`/`AGENT_HUB`/`TERMINAL` 一旦上线不要改，改名等于新类。
- DO 位置：`idFromName` 默认就近；国内访问建议用 `locationHint: 'apac'`（在 `get()` 时传参），并在文档里给出手动切换项。

### 9.3 回滚

| 层 | 操作 | 影响 |
|---|---|---|
| 频率 | `frequency_mode=fixed` | 下一轮回到固定间隔，DO 可留 |
| 终端 | `terminal_enabled=false` | 新会话被拒；已开会话自然结束 |
| Agent | `systemctl stop cfmon-term` / 卸载 | 只影响终端，不影响探针 |
| 代码 | 回退 Worker 版本 | DO 类/表保留，不阻塞旧代码 |

---

## 10. 测试与验收

### 10.1 单元测试

- `normalizePolicy`：边界 5/60、10/120、30/600，`public<admin`、`idle<public` 拒绝。
- `pickTier`：0/0→idle、1/0→admin、0/1→public、1/1→admin。
- `effectiveOfflineMs`：fixed/dynamic、idle=600 时阈值 ≥1210s。
- 票据：签名、过期、篡改、nonce 重用。
- `clampInt`、危险命令正则（含误伤用例：`echo "rm -rf /"` 不应拦截？——最终决定：字符串包含也拦，宁可多确认一次）。
- Python Agent：`resize` 后 `stty size` 正确；`killpg` 能回收子进程；控制 WS 断线重连不重复开会话；输出阻塞时不会无限吃内存。

### 10.2 集成测试（`@cloudflare/vitest-pool-workers`）

- Presence：开 2 条 admin + 1 条 public → `presence_state.interval=5`；全关 → alarm 后 30。
- `/update`：dynamic 且 `until` 过期 → 返回 idle；`until` 有效 → 返回对应档。
- 网速：构造 `last_updated=10s 前`、`net_rx` 差 1MB → 断言 100KB/s。
- TerminalRoom：假 Agent（Node ws）连接 → 浏览器连接 → 双向字节 → resize → 断开重连 → 回放 seq。
- 鉴权：无票 401、过期 401、重用 401、跨 Origin 403。

### 10.3 E2E（Playwright）

- 打开终端 → 出现提示符 → 输入 `echo hi` → 看到 `hi`。
- `vim` 打开/退出、`top` 刷新、`Ctrl+C`。
- 输入框：中文输入不误发、Alt+↑ 历史、Tab 补全、快捷命令、危险确认、同步输入两个标签。
- 断网 3s 恢复：横幅出现/消失，输出补回。
- 刷新页面：会话恢复。

### 10.4 压测

- 10 个假 Agent @30s + 2 个看板：Worker 请求/天、D1 写、DO 请求在预算内。
- 终端：`cat` 100MB 文件、`yes` 5s：内存不爆、限速生效、会话可恢复。
- 切档：100 个 Agent 同时从 30→5，观察 Worker QPS 曲线（抖动应摊平）。

### 10.5 验收清单（对应第 1 章）

- [ ] R1：PTY 真交互、resize、5 分钟重连、terminate。
- [ ] R2：输入框 8 项能力（历史/补全/快捷/参数/同步/危险/IME/多行）。
- [ ] R3：5/10/30 三档与 K-UI 常量一致；非法策略被拒。
- [ ] R4：可见性、租约、回落 ≤120s；后台标签不计。
- [ ] R5：网速误差 <5%；无离线误报；延迟图不退化到 3 分钟。

---

## 11. 风险与对策

| 风险 | 概率 | 影响 | 对策 |
|---|---|---|---|
| 免费计划 DO/Worker 额度不够 | 中 | 动态频率或终端不可用 | 默认 idle=30；只在变化时写库；额度不够时先关终端/降频，不默认升级付费 |
| Deploy Button 可能不执行 DO migration | 中 | 部署后 500 | 文档明确 `npx wrangler deploy`；首次上线检查 migration 状态 |
| 国内访问 DO 延迟 | 中 | 打字手感 | `locationHint=apac`；输出 8ms 合并；提供延迟指示 |
| Python 版本过低 / 无 venv | 中 | 终端装不上 | 安装脚本先检查 3.9+；Debian 装 `python3-venv`、Alpine 装 `py3-pip`；建 venv 失败则明确报错并跳过终端，指标不受影响 |
| pip 依赖拉取失败 | 中 | 终端装不上 | 随包分发 `websockets-12.0-py3-none-any.whl`，`--no-index` 离线安装；不依赖 PyPI |
| Python Agent 常驻内存/CPU | 低 | 小内存 VPS 紧张 | 每会话一个 asyncio task；单块 64KB + `await send` 背压，不堆队列；空闲无输出时几乎零 CPU |
| 终端=root shell 被爆破 | 低/高 | 服务器失守 | 强 secret、Cloudflare Access、可选重输口令、审计、默认关闭 |
| 旧 Agent 延迟探测退化 | 高 | 延迟图变稀 | M2 改 Agent；未升级期间在 UI 标注“延迟采样 3 分钟”或暂不开放 idle>30 |
| 面板 4s 轮询打满额度 | 高 | 免费额度耗尽 | 本方案不改；M8 可选降频/WS 推送 |
| 双份 `workers.js` 漂移 | 高 | 改漏 | M0 强制收敛 |
| 上游仓库未声明 License | 低 | 二次分发合规风险 | 改造自用无碍；对外发布前向作者确认授权（Komari 为 MIT，可保留声明复用其 PTY 思路） |
| CDN 的 xterm 被墙 | 低 | 页面空白 | unpkg 回退 + 本地缓存头；必要时 Worker 自托管 |

---

## 12. 偏差自检：哪些做法看似省事但会偏离需求

| 常见“省事”做法 | 为什么偏离 | 本方案如何避免 |
|---|---|---|
| 用 `/update` 回包下发命令，轮询执行 | 不是持续交互，无 PTY、无颜色、无 TUI | 独立 WS + PTY |
| 把 xterm 接在 `fetch` 假流上 | 按键延迟 1 个轮询周期，无法 `vim` | DO 双向 WS |
| 只改 `INTERVAL` 回包 | 网速/离线/延迟全错 | 第 4.6 节 5 项连带修正 |
| 用 D1 表每秒写在线状态 | 写放大、额度爆、延迟高 | DO + 90s 租约 + 变化才写 |
| 用 Cookie 给 WS 鉴权 | CSRF/重放面 | 60s 单次 HMAC 票据 |
| 终端只做 Linux | 按你的决定：Windows 节点无终端，不是遗漏 | Windows 按钮禁用，API 返回 `unsupported_os`；指标/告警照旧 |
| 输入框直接往 xterm 注入按键 | 中文 IME 会误发、无历史/补全 | 独立 textarea + 组合输入保护 |
| 公开档也设 5s | 与 K-UI 原设定不一致，省流目的落空 | 默认 10s，可配置但需明示 |

---

## 13. 明确不做（避免范围蔓延）

- SFTP/文件管理器（FinalShell 的另一半能力；需要另一套文件协议与权限模型）。
- 多用户/RBAC/团队配额（当前是单管理员 Basic）。
- 终端录屏/回放（涉及敏感数据存储；如要做走 R2 + 显式开关）。
- SSH 密码/密钥托管、端口转发、批量命令编排。
- 移动 App、桌面客户端。
- 把 K-UI 的代理/订阅/多用户体系整体搬过来（本方案只回移频率策略）。

---

## 14. 已确认的 4 个选择（本方案按此定稿）

| # | 选择 | 你的决定 | 对方案的影响 |
|---|---|---|---|
| 1 | 终端 Agent | **Python** | 需 Python 3.9+ 与 `websockets==12.0`；用 venv + 离线 wheel 安装；不再需要 Go 工具链或二进制分发 |
| 2 | Windows 终端 | **不包含** | 终端仅 Linux/Alpine；Windows 节点只保留指标上报，按钮禁用、API 拒绝；节省 3 人日 |
| 3 | 公开档间隔 | **10s** | 与 K-UI 原设定一致；公开看板在线时 Agent 10s 上报 |
| 4 | 部署计划 | **免费计划** | 仅用 SQLite-backed DO；不产生月费；额度不足时终端可能不可用，频率部分仍可独立运行 |

> 以上决定已写入第 5、7、9 章；如果以后要补 Windows 终端，按 5.12 的说明用 `pywinpty` 单独立项，不推翻现有 Linux 协议。

---

## 附录 A：新增配置项速查

| key | 默认 | 说明 |
|---|---|---|
| `frequency_mode` | `fixed` | `fixed`/`dynamic` |
| `report_interval` | `5` | admin 档（兼容旧键） |
| `report_interval_public` | `10` | public 档 |
| `report_interval_idle` | `30` | idle 档 |
| `terminal_enabled` | `false` | 终端总开关 |
| `terminal_max_sessions` | `2` | 单节点并发 |
| `terminal_idle_minutes` | `30` | 空闲回收 |
| `terminal_max_hours` | `12` | 最大时长 |
| `terminal_require_reauth` | `true` | 开终端前重输口令 |

## 附录 B：协议消息全集

**Presence**：`hello` `state` `ping` `pong` `view{visible}`。

**Agent 控制**：`hello` `ready` `term.open` `term.kill` `term.exited` `policy` `ping` `pong`。

**Terminal 流**：binary（PTY）、`resize` `terminate` `ping` `pong`。

**浏览器**：`assigned` `ready` `error` `exit` `abort` `terminate`、binary（seq+data）、`resize` `ack` `resume` `terminate` `ping`。

## 附录 C：参考链接

- CF-Server-Monitor-Pro：<https://github.com/a63414262/CF-Server-Monitor-Pro>
- K-UI（dev）：<https://github.com/a6216abcd/K-UI/tree/dev>
- K-UI 频率说明：<https://github.com/a6216abcd/K-UI/blob/dev/README.md>（“实时状态与额度”）
- Komari 终端协议：<https://github.com/komari-monitor/komari/blob/main/web/api/terminal/control.go>
- Komari 会话保留：<https://github.com/komari-monitor/komari/blob/main/web/api/terminal/terminal.go>
- Komari Agent PTY（语义参考，MIT）：<https://github.com/komari-monitor/komari-agent/blob/main/terminal/terminal_unix.go>
- Python `pty` 标准库：<https://docs.python.org/3/library/pty.html>
- Python `websockets`：<https://websockets.readthedocs.io/>
- Cloudflare DO 定价（免费计划仅 SQLite）：<https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Cloudflare Workers 定价（免费请求额度）：<https://developers.cloudflare.com/workers/platform/pricing/>
- Cloudflare DO 限制：<https://developers.cloudflare.com/durable-objects/platform/limits/>
- xterm.js：<https://xtermjs.org/>

---

### 附：本方案的“最小可交付”切片

如果只想先验证价值，不一次性做 23 人日：

1. **M1+M2（5 人日）**：动态频率 + 数据修正。不改 Agent，立刻可上线，直接满足 R3/R4。
2. **M3+M4+M5（15.5 人日）**：Python Agent + 真终端 + 输入框，服务 Linux 节点。
3. **M7（2 人日）**：审计、限流、安全，再对外开放。

频率部分完全独立于终端：即使终端暂时不做，R3/R4 也已成立。这样任何一步停下，系统都处于可用且可回滚的状态。
