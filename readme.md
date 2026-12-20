<div align="center">

# CF Server Monitor Pro

基于 Cloudflare Workers、D1 和 Durable Objects 的 Serverless 服务器监控面板，支持 Linux/Alpine 双服务 Agent、网页终端、流量统计、动态上报频率和 Windows 指标探针。

</div>

## 部署前先了解

- 本项目的 Worker 运行在 Cloudflare；监控节点是另外安装 Agent 的 VPS 或 Windows 服务器。发布 Worker 不会自动升级已经安装在 VPS 上的 Agent。
- 本仓库已配置 D1 绑定 `DB`、三个 SQLite-backed Durable Objects，以及 DO 首次创建迁移。部署到你自己的 Cloudflare 账户前，必须把 `wrangler.toml` 中的 `database_id` 换成你账户中 `monitor_db` 的真实 ID。
- 推荐使用 GitHub Actions 发布：推送代码会构建和验收；只有从 `main` 手动运行工作流才会创建/更新 Release，并部署带固定 Agent 清单的 Worker。
- 不要把 API 密钥、管理员密码、Cloudflare API Token 或节点安装命令提交到 Git、Issue、聊天或公开日志。

## 部署流程

### 1. Fork 仓库并创建 Cloudflare D1

1. Fork 本仓库到自己的 GitHub 账户，并将代码克隆到本地。
2. 在 Cloudflare Dashboard 打开 **Storage & databases → D1 SQL Database**，创建数据库，名称填 `monitor_db`。
3. 打开新数据库详情，复制 **Database ID**。编辑仓库根目录的 `wrangler.toml`，将 `[[d1_databases]]` 下 `database_id` 替换为此 ID。`database_name` 保持 `monitor_db`，binding 保持 `DB`。
4. 确认 `wrangler.toml` 中 Durable Objects 绑定 `PRESENCE`、`AGENT_HUB`、`TERMINAL` 和首个 migration 都存在，不要删改类名或 migration tag。

> D1 账户和数据库 ID 属于每位部署者自己的 Cloudflare 账户。不要直接使用其他账户中的 ID；如果绑定指向不存在或无权限访问的数据库，认证和节点数据读写会失败。

### 2. 配置 Worker 认证变量和机密

在 Cloudflare Dashboard 打开 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets**，添加以下配置。修改后保存并部署新版本。

| 名称 | 类型 | 用途与建议 |
| --- | --- | --- |
| `API_SECRET` | Secret | Agent 与 Worker 的通信根密钥，也是终端票据签名密钥。设置为高熵随机值，至少 32 字节；不要填空字符串，不要放入 `wrangler.toml` 或 Git。 |
| `ADMIN_USER` | Text（也可设为 Secret） | 首次初始化管理员用户名；建议设置自己的用户名。不填时默认 `admin`。 |
| `ADMIN_PASS` | Secret | 首次初始化后台密码；使用独立强密码。若不设置，首次初始化会以 `API_SECRET` 作为密码，不建议长期这样使用。 |

可在本机安全生成随机值，例如用密码管理器，或在可信终端生成至少 32 字节随机字符串；请不要把生成值贴到聊天或终端截图中。

**首次初始化和后续修改注意事项：** Worker 首次成功访问 D1 时，会将 `API_SECRET` 写入 `runtime_identity` 的 `agent_secret`，并创建管理员认证记录。此后数据库保存值是实际身份来源；仅在 Cloudflare 改 `API_SECRET` 或 `ADMIN_PASS` 不会自动替换已有数据库记录。需要变更时先登录后台使用受控的账号/密码维护流程，并为通信密钥变更安排节点迁移；不要为“修复登录”随意清空 `runtime_identity`，否则可能造成账号或 Agent 通信中断。

### 3. 配置 GitHub Actions 发布凭据

在 GitHub 仓库打开 **Settings → Secrets and variables → Actions → New repository secret**，添加：

| Secret 名称 | 值从哪里取得 | 用途 |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare Dashboard → My Profile → API Tokens 创建的专用 Token | 让发布工作流调用 Wrangler 部署 Worker。只授予目标账户和部署所需权限，不要使用 Global API Key。 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Dashboard 账户主页或 Workers & Pages 页面显示的 Account ID | 指定部署目标 Cloudflare 账户。 |

如果使用 Cloudflare API Token，请为目标账户授予 Workers Scripts 编辑/部署权限；本项目使用 D1 和 Durable Objects 绑定，若 Wrangler 在发布时报告相应资源权限不足，再按报错给该 Token 补充对应的 D1 或 Workers 持久化资源权限。不要把 Token 放入 Worker 变量、仓库文件或 README。

### 4. 推送代码并检查自动验收

将 `wrangler.toml` 中的 D1 ID 和所需源码提交并推送到 `main`。工作流 **二进制 Agent 构建、验收与发布** 会自动运行：

1. 执行 Worker 语法检查、单元测试和 Wrangler dry-run 构建。
2. 在 Linux amd64 与 arm64 原生 Runner 构建静态 Agent，并做竞态、PTY、协议和系统自检。
3. 在 Debian、Ubuntu、Alpine 六种“架构 × 发行版”隔离环境验收首次安装、重复安装、双服务真实握手、失败回滚等生命周期。
4. 生成双架构程序、`manifest.json`、`SHA256SUMS` 并保存为 Actions artifact。

普通 push **不会**创建 Release，也不会部署 Worker。检查 `worker`、两个 `linux` 矩阵项和 `package` 都成功后，再手动发布：

1. GitHub → **Actions** → **二进制 Agent 构建、验收与发布** → **Run workflow**。
2. Branch 选择 `main`，点击绿色 **Run workflow**。
3. 手动运行会重新执行验收；通过后，发布到 `agent-<完整提交号>` 标签的 GitHub Release，上传 amd64/arm64 二进制、清单和 SHA256 文件。
4. 工作流从公开 Release 地址回读文件并核对摘要，再将 `AGENT_BINARY_MANIFEST` 部署到 Cloudflare Worker。部署使用 `--keep-vars` 保留控制台现有变量与 Secrets。
5. 确认 `publish-and-deploy` 为绿色成功。若显示 Skipped，通常代表本次是 push 触发而非 `workflow_dispatch`；若失败，打开失败步骤查看日志。不要把包含机密的安装命令或完整环境变量日志贴到公开位置。

> Release 发布和 Worker 部署是两件事：Release 有文件不代表 Worker 已配置新清单。只有 `publish-and-deploy` 成功后，后台才会生成该固定版本的 Linux/Alpine 安装命令。

### 5. 添加节点并安装或升级 Agent

1. 打开新部署的 Worker HTTPS 地址，使用第一次初始化的管理员账号登录。
2. 后台 **节点列表** 添加节点，选择 Linux（Debian/Ubuntu）、Alpine 或 Windows 对应环境。
3. Linux/Alpine 节点：复制最新安装命令，在目标 VPS 以 `root` 或 `sudo` 执行。命令会下载固定版本安装脚本并校验 SHA256，再安装 amd64/arm64 对应程序。
4. 等待命令输出“安装/升级/修复完成”以及两个服务握手成功；回到面板确认节点在线，并实际打开终端验证。
5. 已安装的旧版节点需先重新执行一次新版后台安装命令，完成迁移并安装 `starmt`；之后每次发布新 Agent，只需在 VPS 终端运行 `starmt` 并选择升级。也可继续重新复制后台节点命令手动升级。Release/Worker 部署不会推送或远程执行 VPS 升级。
6. Windows 节点继续使用面板生成的 PowerShell 指标安装命令；当前不提供 Windows 网页终端。

Linux Agent 以两个独立服务运行：`cf-probe` 负责指标，`cfmon-term` 负责 PTY 终端。探针程序、配置、升级脚本和本地备份集中在 `/opt/cfmonitor`，通过 `starmt` 菜单升级、卸载或查看日志。升级任务由 systemd 独立单元或 OpenRC 后台进程运行，即使重启终端服务导致网页终端断开，任务仍会继续。升级会重启服务并结束正在运行的终端 Shell；升级保留配置和云端历史，卸载会删除本地探针配置及备份。安装器失败时会尝试恢复旧服务；强制中断留下的事务在下一次安装时先恢复再继续。

### 本地开发与手动部署（可选）

适合开发 Worker 本身；这条路径不会自动生成、发布或配置 Agent Release 清单。

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

`pnpm build` 仅执行 Wrangler dry-run，不会部署线上。先按前文创建 D1、填好自己的 `database_id` 并设置 Worker Secret，然后通过已认证的 Wrangler CLI 执行 `pnpm exec wrangler deploy`。首次部署会应用 `wrangler.toml` 中的 Durable Objects migration。需要正式 Agent 下载时仍应走 GitHub Actions 手动发布流程。

## 常见问题排查

- **后台提示认证配置暂不可读取**：先检查 Worker 的 `DB` 绑定是否指向当前账户中的 `monitor_db`，再查看 Worker Logs 中 D1 连接/初始化错误。设置 `ADMIN_USER`、`ADMIN_PASS` 不会绕过数据库持久化。
- **新增 GitHub Secrets 后发布仍提示缺凭据**：确认名称准确为 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`，Secrets 加在正确仓库的 Actions 范围，并从 `main` 手动重跑。
- **构建绿色但 Release job 是 Skipped**：这是 push 验收流程的预期结果；要发布需在 Actions 手动 Run workflow 并选择 `main`。
- **Release 已存在但 VPS 安装显示旧版本**：确认 `publish-and-deploy` 成功并重新从后台复制安装命令；旧 VPS 不会自动升级。
- **安装日志先说恢复旧版，随后又说安装完成**：安装器发现之前被中断的切换，会先回滚到旧版本再继续当前安装。以最后的安装完成及两个握手结果判断本次是否成功；若最终出现“安装失败”或服务握手未确认，检查 VPS 的 `/opt/cfmonitor/install.log` 和 systemd/OpenRC 服务日志。

## 功能概览

- 多节点总览、单节点图表、CPU/内存/磁盘/进程/TCP/UDP、IPv4/IPv6 连通性、三网及字节延迟、累计流量和周期重置。
- 通过 `PresenceHub` 按管理员/公开看板观看状态动态调整上报频率；可在系统设置调整频率策略。
- Linux/Alpine 使用 Go 静态 Agent、真实 PTY、断线重连和网页终端；Windows 保留指标上报。
- Telegram 告警与菜单管理（可选）；主题、背景、CSS/脚本自定义。
- 当前终端为单会话交互；不含 SFTP/文件管理器和终端录屏。

更多 Linux Agent 参数、恢复细节和验收边界见 [agent-go/README.md](agent-go/README.md)。

---

## 🚀 快速使用

Worker 部署并完成管理员初始化后，在后台 **节点列表** 添加服务器，再点击对应行的 **复制安装**。Linux/Alpine 在 VPS 终端执行命令；Windows 使用管理员 PowerShell 执行命令。节点上线后在后台开启所需的动态频率和网页终端选项。

---
## 📸 界面预览

演示站点：https://still-cell-000f.a6856191801.workers.dev 

演示站点已经使用本页提供的CSS个性化代码美化设置，只想简单探针可以不用个性化的CSS代码，直接用默认主题就行

### 1. 前台多节点大盘与单节点实时性能折线图
<img width="3840" height="1738" alt="image" src="https://github.com/user-attachments/assets/aee57ca7-6123-4aa6-adb7-fe132c64cd06" />
<img width="3840" height="1765" alt="image" src="https://github.com/user-attachments/assets/084d95c1-2f8b-44a0-87ff-ed43a8accc09" />
<img width="3840" height="1765" alt="image" src="https://github.com/user-attachments/assets/31803b80-ffa5-4a3e-a589-c972d24836cc" />

### 2. 后台管理与全局设置
<img width="3840" height="1765" alt="image" src="https://github.com/user-attachments/assets/272b6683-fe67-4c4c-806b-fde6ff66ec14" />
<img width="3840" height="1765" alt="image" src="https://github.com/user-attachments/assets/8cb999d0-ca82-4b2c-a9a9-c8b403bf1e9b" />
<img width="3840" height="1765" alt="image" src="https://github.com/user-attachments/assets/bc0f8735-46ec-4cb7-831d-c9a4b9dc555c" />


---

# ⚡ CF-Server-Monitor-Pro (Serverless 探针增强版)

10台VPS以下可以使用cf版本轻量部署，10台VPS以上建议使用docker部署在免费容器northflank https://github.com/a63414262/server-monitor

基于 Cloudflare Workers 和 D1 数据库构建的零成本、高定制化服务器探针大盘。
完全白嫖 Cloudflare 的免费 Serverless 资源，无需额外部署任何服务端 VPS！支持多节点大盘展示、单节点详情图表、全平台 Agent 监控与 Telegram 机器人深度交互。

## ✨ 核心特性

* **🚀 纯 Serverless 架构**：后端与数据库依托 Cloudflare，全球极速访问，彻底告别服务端宕机烦恼。
* **🚀 新增首页访客弹窗**：开启访客首次访问弹窗 (按IP和浏览器缓存控制)。
* **🤖 Telegram 深度管理**：不仅支持节点离线/恢复告警推送，更支持通过 Telegram Bot 快捷菜单直接**添加节点、修改配置、全局设置交互**。
* **🌐 Gossip 去中心化排行**：内置节点互联共识协议，自动加入全网数字资产与在线设备数量的排行榜。
* **📊 全维度高精度监控**：
* 支持 CPU、内存、磁盘、进程数、TCP/UDP 连接数实时折线图。
* **硬核双栈检测**：自动探测 IPv4 与 IPv6 网络连通性。
* **三网延迟监控**：实时获取电信 (CT)、联通 (CU)、移动 (CM) 及字节核心节点的 HTTP Ping 延迟。
* **智能流量统计**：支持总流量累计，**新增按节点设定“重置日”**，每月自动清零重新统计。


* **💻 全平台 Agent 支持**：后台一键生成挂载命令，完美支持 **Linux (Systemd)**、**Alpine (OpenRC)** 及 **Windows (PowerShell)**。
* **🎨 极致视效与高定制性**：
* 卡片、表格、世界地图三种视图无缝切换，本地记忆偏好。
* AJAX 局部无感热更新，数据跳动页面不闪烁。
* 支持自定义背景图片、全局透明光幕风格，预留完全自定义 CSS 与 JS 脚本注入入口。



---

## 🤖 Telegram 机器人配置 (可选)

配置完成后，不仅可以接收掉线告警，还能直接在 TG 发送 `/menu` 调出可视化管理面板。

1. 在 Telegram 搜索 `@BotFather`，创建机器人并获取 **Bot Token**。
2. 搜索 `@userinfobot` 或向你的机器人发送任意消息，获取你的 **Chat ID**。
3. 登录探针后台，在 **Telegram 机器人管理与告警** 模块填入 Token 和 Chat ID。
4. 将状态设置为 **开启告警与管理**，点击保存（系统将自动向 TG 注册 Webhook 和快捷菜单指令）。

---

## 🎨 界面高度自定义 (进阶)

后台支持极其强大的 DIY 功能，在「前端主题风格」中选择 **完全自定义 CSS (Custom Theme)**，即可解锁魔改：

* **更换全屏高清壁纸**：在后台「自定义背景图片」直接贴入图片 URL（开启后卡片会自动变为优雅半透明光幕）。
* **自定义 CSS 注入**：修改卡片颜色、字体、甚至隐藏指定元素。
* **自定义 Script 注入**：支持插入纯原生 JavaScript 特效（如樱花飘落、鼠标跟随粒子等），不依赖第三方库，极速渲染。

### ✨ 自定义背景图片透明主题 CSS 演示

将以下代码填入后台的 **「自定义 CSS 代码」** 输入框中，即可实现超清壁纸与全站透明卡片效果：
https://pic.netbian.com/uploads/allimg/250516/110318-17473645980a8c.jpg  更换成你喜欢的壁纸图片
```css
/* 1. 网页全局背景 */
body.theme6 {
  background: url('https://pic.netbian.com/uploads/allimg/250516/110318-17473645980a8c.jpg') no-repeat center center fixed !important;
  background-size: cover !important;
}

/* 2. Canvas 樱花/特效层级提到最高且开启点击穿透 */
#effect_canvas {
    z-index: 99999999 !important;
    pointer-events: none !important;
}

/* 3. 材质重构：改用暗黑系全透明光幕（彻底解决吃字、看不清的问题） */
.theme6 .consensus-panel,
.theme6 .vps-card, 
.theme6 .global-stats, 
.theme6 .custom-table, 
.theme6 .header-card,
.theme6 .custom-table th,
.theme6 .chart-card,
.theme6 .modal-content {
  background: rgba(15, 23, 42, 0.45) !important; /* 优雅的45%半透明深色黑夜底板，压住复杂的背景干扰 */
  backdrop-filter: none !important; /* 保持100%全透明不浑浊 */
  -webkit-backdrop-filter: none !important;
  border: 1px solid rgba(255, 255, 255, 0.15) !important; /* 极细的半透明白描边，勾勒出外框 */
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.2) !important; 
  border-radius: 12px !important;
}

/* 4. 荧光控光文字：在暗色背景下，亮色字体清晰度直接暴增 */
.theme6 .c-label,
.theme6 .g-label,
.theme6 .stat-label,
.theme6 .card-meta {
  color: #94a3b8 !important; /* 优雅的浅板岩灰，用于次要标签 */
  font-weight: 500 !important;
  text-shadow: none !important;
}

.theme6 .c-val,
.theme6 .g-val,
.theme6 .stat-val,
.theme6 .card-title-text,
.theme6 .card-title,
.theme6 td {
  color: #f8fafc !important; /* 纯净的月光白，无论背景多复杂都能一眼识别 */
  font-weight: 600 !important;
  text-shadow: none !important; 
}

/* 主标题微调（防止顶部标题看不清） */
.theme6 h1 {
  color: #ffffff !important;
  text-shadow: 0 2px 4px rgba(0, 0, 0, 0.5) !important;
}

/* 5. 进度条背景优化，在暗色下面更加醒目 */
.theme6 .stat-bar-full {
  background: rgba(255, 255, 255, 0.1) !important;
  border: 1px solid rgba(255, 255, 255, 0.05) !important;
}

/* 6. 组件及特殊高亮标签微调 */
.theme6 .badge-bw { background: rgba(59, 130, 246, 0.8) !important; color: #fff !important; }
.theme6 .badge-tf { background: rgba(16, 185, 129, 0.8) !important; color: #fff !important; }
.theme6 span[style*="color:#8b5cf6"], 
.theme6 span[style*="color: rgb(139, 92, 246)"] {
  color: #c084fc !important; /* 改为淡紫色荧光 */
  font-weight: 700 !important;
}

/* 7. 确保点击事件可以传导给 body */
.container {
    position: relative;
    z-index: 10;
}

```

### ✨ 炫酷动态特效注入 (0 依赖纯原生)

如果你喜欢二次元或更加生动的展示界面，可以将以下代码完全复制，并粘贴到管理后台的 **「自定义底部 Script 注入」** 输入框中。

这段脚本包含了三种精美的特效，**全部由纯原生 JavaScript 和 Canvas 物理引擎手搓而成，不依赖 jQuery，不需要加载任何外部图片或库，极速渲染且永久有效！**

*   🌸 **樱花飘落**：使用纯数学贝塞尔曲线动态绘制花瓣。
*   ✨ **星光拖尾**：随鼠标移动生成的炫彩粒子跟随拖尾。
*   ❤️ **爱心浮动**：鼠标点击页面任意位置，生成随机颜色的爱心并上浮。
*   ❤️ **背景音乐播放**：实现网易云外链作为背景音乐自动单曲播放。https://music.163.com/song/media/outer/url?id=2614307770.mp3  id=你想替换的网易云音乐的ID即可,删除ID播放背景音乐不开启
```html
<audio id="bgm" autoplay loop preload="auto" style="display:none;">
    <source src="https://music.163.com/song/media/outer/url?id=2614307770.mp3" type="audio/mpeg">
</audio>

<script>
// 1. 强制自动播放逻辑 (监听用户交互触发)
window.addEventListener('click', () => {
    const audio = document.getElementById('bgm');
    if (audio.paused) {
        audio.play().catch(e => console.log("等待用户交互开始播放"));
    }
}, { once: true });

// 2. 🌸 纯原生 Canvas 樱花飘落特效
!function(){
  var canvas = document.createElement("canvas");
  canvas.style.cssText = "position:fixed;top:0;left:0;pointer-events:none;z-index:9999997";
  document.body.appendChild(canvas);
  var ctx = canvas.getContext("2d"), w = window.innerWidth, h = window.innerHeight;
  canvas.width = w; canvas.height = h;
  window.addEventListener("resize", function(){ w=window.innerWidth; h=window.innerHeight; canvas.width=w; canvas.height=h; });
  var petals = [];
  for(var i=0; i<40; i++) petals.push({ x: Math.random()*w, y: Math.random()*h, vx: Math.random()*0.5+0.5, vy: Math.random()*1+1, angle: Math.random()*Math.PI*2, spin: Math.random()*0.05-0.025, size: Math.random()*4+5 });
  function render(){
    ctx.clearRect(0,0,w,h);
    for(var i=0; i<petals.length; i++){
      var p = petals[i];
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.angle);
      ctx.beginPath(); ctx.moveTo(0, -p.size);
      ctx.bezierCurveTo(p.size, -p.size, p.size, p.size, 0, p.size);
      ctx.bezierCurveTo(-p.size, p.size, -p.size, -p.size, 0, -p.size);
      ctx.fillStyle = "rgba(255, 183, 197, 0.7)"; ctx.fill(); ctx.restore();
      p.x += p.vx; p.y += p.vy; p.angle += p.spin;
      if(p.y > h || p.x > w) { p.y = -20; p.x = Math.random()*w; }
    }
    requestAnimationFrame(render);
  }
  render();
}();

// 3. ✨ 纯原生 Canvas 鼠标烟花/星光拖尾特效
!function(){
  var canvas = document.createElement("canvas");
  canvas.style.cssText = "position:fixed;top:0;left:0;pointer-events:none;z-index:9999998";
  document.body.appendChild(canvas);
  var ctx = canvas.getContext("2d"), w = window.innerWidth, h = window.innerHeight;
  canvas.width = w; canvas.height = h;
  window.addEventListener("resize", function(){ w=window.innerWidth; h=window.innerHeight; canvas.width=w; canvas.height=h; });
  var particles = [], mouse = {x: -100, y: -100};
  window.addEventListener("mousemove", function(e){ 
    mouse.x=e.clientX; mouse.y=e.clientY; 
    particles.push({x:mouse.x, y:mouse.y, vx:Math.random()*2-1, vy:Math.random()*2-1, size:Math.random()*3+1.5, color:"hsl("+(Math.random()*360)+", 100%, 75%)"}); 
  });
  function render(){
    ctx.clearRect(0,0,w,h);
    for(var i=0; i<particles.length; i++){
      var p = particles[i];
      ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI*2); ctx.fillStyle=p.color; ctx.fill();
      p.x += p.vx; p.y += p.vy; p.size *= 0.92;
    }
    particles = particles.filter(function(p){ return p.size > 0.5; });
    requestAnimationFrame(render);
  }
  render();
}();

// 4. ❤️ 纯原生 DOM 鼠标点击爱心上浮特效
!function(e,t,a){function n(){c(".heart{width: 10px;height: 10px;position: fixed;background: #f00;transform: rotate(45deg);-webkit-transform: rotate(45deg);-moz-transform: rotate(45deg);}.heart:after,.heart:before{content: '';width: inherit;height: inherit;background: inherit;border-radius: 50%;-webkit-border-radius: 50%;-moz-border-radius: 50%;position: fixed;}.heart:after{top: -5px;}.heart:before{left: -5px;}"),o(),r()}function r(){for(var e=0;e<d.length;e++)d[e].alpha<=0?(t.body.removeChild(d[e].el),d.splice(e,1)):(d[e].y--,d[e].scale+=.004,d[e].alpha-=.013,d[e].el.style.cssText="left:"+d[e].x+"px;top:"+d[e].y+"px;opacity:"+d[e].alpha+";transform:scale("+d[e].scale+","+d[e].scale+") rotate(45deg);background:"+d[e].color+";z-index:9999999");requestAnimationFrame(r)}function o(){var t="function"==typeof e.onclick&&e.onclick;e.onclick=function(e){t&&t(),i(e)}}function i(e){var a=t.createElement("div");a.className="heart",d.push({el:a,x:e.clientX-5,y:e.clientY-5,scale:1,alpha:1,color:s()}),t.body.appendChild(a)}function c(e){var a=t.createElement("style");a.type="text/css";try{a.appendChild(t.createTextNode(e))}catch(t){a.styleSheet.cssText=e}t.getElementsByTagName("head")[0].appendChild(a)}function s(){return"rgb("+~~(255*Math.random())+","+~~(255*Math.random())+","+~~(255*Math.random())+")"}var d=[];e.requestAnimationFrame=function(){return e.requestAnimationFrame||e.webkitRequestAnimationFrame||e.mozRequestAnimationFrame||e.oRequestAnimationFrame||e.msRequestAnimationFrame||function(e){setTimeout(e,1e3/60)}}(),n()}(window,document);
</script>
```

  https://imgapi.cn/api.php?fl=dongman&=4k   api接口可实现背景图片自动轮换   

---

## 卸载节点 Agent

Linux/Alpine VPS 可运行 `starmt`，选择“卸载探针”，并输入 `yes` 确认。卸载会停止并移除 `cf-probe`、`cfmon-term` 两个服务、`/opt/cfmonitor` 下的程序/配置/备份及命令入口；Cloudflare D1 流量历史和系统软件包会保留。也可以在后台节点列表复制该节点的一键卸载命令执行。卸载后可再从后台删除节点记录。

Windows 节点仍按后台生成的 PowerShell 卸载命令操作。不要照搬旧版只停止 `cf-probe` 的命令，因为当前 Linux Agent 还包含独立的终端服务。

---

## 🤝 参与贡献与协议

本项目由纯 Serverless 爱好者开发，功能持续迭代中。
如果你喜欢这个项目，欢迎提交 PR，或者给个 ⭐ **Star** 支持一下！
