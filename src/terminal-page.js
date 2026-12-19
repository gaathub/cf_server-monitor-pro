import { UI_CLIENT_JS, escapeHtml } from './ui.js';

export function terminalPageHtml(config) {
  const cfg = JSON.stringify({
    nodeId: config.nodeId,
    nodeName: config.nodeName,
    adminPath: config.adminPath,
    theme: config.theme || 'theme1',
    terminalEnabled: config.terminalEnabled !== false,
    agentOs: config.agentOs || 'debian',
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<title>终端 · ${escapeHtml(config.nodeName)}</title>
<link rel="stylesheet" href="/terminal-assets/xterm-6.0.0.css">
<style>
:root{color-scheme:dark;--bg:#101b2b;--panel:#19283b;--line:#35475d;--text:#e2eaf5;--muted:#aabbd0;--accent:#91b8ff;--green:#75d3a9;--danger:#ff9da0;--warn:#f1c46b}

*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--text);overflow:hidden;font:14px/1.5 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
button,textarea,input{font:inherit}
button,a{touch-action:manipulation}
button{cursor:pointer}
button:focus-visible,a:focus-visible,summary:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
#app{position:fixed;left:0;right:0;top:var(--visible-top,0px);height:var(--visible-height,100dvh);display:flex;flex-direction:column;padding-bottom:env(safe-area-inset-bottom)}
header{flex:none;background:var(--panel);border-bottom:1px solid var(--line);padding:12px 20px;display:flex;align-items:center;gap:20px}
.terminal-info{display:flex;align-items:center;gap:10px;min-width:0;flex:1}
.terminal-info>div{min-width:0}
.title{display:block;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{font-size:12px;color:var(--muted)}
.dot{width:8px;height:8px;flex:none;border-radius:50%;background:var(--warn)}
.dot.online{background:var(--green)}
.dot.offline{background:var(--danger)}
.terminal-toolbar{display:flex;align-items:center;gap:8px}
button,.back-link,.terminal-more summary{border:1px solid var(--line);background:#233650;color:var(--text);border-radius:7px;padding:9px 12px;font-size:13px;min-height:40px;white-space:nowrap;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px}
button:hover,.back-link:hover,.terminal-more summary:hover{border-color:var(--accent)}
button.danger{color:var(--danger)}
.copy-primary{background:#245ac2;border-color:#467bdb;color:white}
.terminal-more{position:relative}
.terminal-more summary{cursor:pointer;list-style:none}
.terminal-more summary::-webkit-details-marker{display:none}
.more-menu{position:absolute;right:0;top:48px;width:220px;padding:10px;display:grid;grid-template-columns:1fr 1fr;gap:8px;background:var(--panel);border:1px solid var(--line);border-radius:10px;z-index:30;box-shadow:0 12px 36px #0005}
main{position:relative;flex:1;min-height:0;overflow:hidden;padding:14px 16px 0}
#term{width:100%;height:100%}
#term .xterm-viewport{background:transparent!important}
#banner{position:absolute;left:12px;right:12px;top:8px;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:12px;background:#44341f;border:1px solid #9a773d;color:#ffe2a0;padding:10px 12px;border-radius:8px;font-size:12px}
#banner button{background:transparent;color:#ffe2a0;flex:none}
.dock{flex:none;border-top:1px solid var(--line);background:var(--panel);padding:12px 16px}
.dock-row{display:flex;gap:8px;align-items:end}
.dock textarea{flex:1;min-width:0;resize:none;min-height:44px;max-height:150px;padding:11px 12px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:7px;font:14px/1.4 Consolas,monospace}
.dock .send{background:#245ac2;border-color:#467bdb;padding:11px 20px;font-weight:600}
.hint{font-size:11px;color:var(--muted);display:flex;gap:16px;margin-top:8px}
.keybar{display:none;flex:none;gap:8px;padding:8px 12px;background:var(--panel);border-top:1px solid var(--line);overflow-x:auto}
.keybar button{min-width:44px;min-height:44px;padding:8px}
.keybar button.sticky{border-color:var(--accent)}
.pop{position:fixed;left:50%;bottom:110px;transform:translateX(-50%);width:min(680px,94vw);max-height:46dvh;overflow:auto;z-index:35;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px;box-shadow:0 16px 40px #0006}
.pop .item{padding:12px;border-radius:6px;cursor:pointer;font:13px/1.5 Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.pop .item:hover{background:#233650}
.pop .head{display:flex;gap:8px;align-items:center;padding:4px 4px 12px}
.pop input{flex:1;min-width:0;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:7px;padding:10px}
.empty{color:var(--muted);padding:16px;text-align:center}
.modal{position:fixed;inset:0;z-index:40;background:#07101dcc;display:flex;align-items:center;justify-content:center;padding:16px}
.modal .box{width:min(560px,100%);max-height:90dvh;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:24px;box-shadow:0 24px 64px #0008}
.modal h3{margin:0 0 10px;font-size:18px}
.modal p{font-size:13px;color:var(--muted);margin:0 0 16px}
.modal code{display:block;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);padding:12px;border:1px solid var(--line);border-radius:8px;color:#ffb7bb;max-height:160px;overflow:auto}
.actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap}
.actions .confirm{background:#b92f3a;color:#fff;border-color:#c7464f}
.output-box{width:min(840px,100%)!important}
.output-heading{display:flex;align-items:start;justify-content:space-between;gap:16px}
.output-box textarea{display:block;resize:none;width:100%;height:48dvh;max-height:max(96px,calc(var(--visible-height,100dvh) - 260px));padding:14px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font:13px/1.7 Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;overflow:auto;user-select:text;-webkit-user-select:text}
.output-box label{display:block;font-size:12px;color:var(--muted);margin:0 0 8px}
#output-status{min-height:20px;margin-top:12px}
.output-link{display:flex;align-items:center;gap:10px;margin-top:8px}
.output-link button{flex:1;min-width:0;text-align:left;overflow-wrap:anywhere;white-space:normal;min-height:44px;color:var(--accent)}
.output-link a{flex:none;min-height:44px;display:flex;align-items:center;color:var(--accent)}
.modal{top:var(--visible-top,0px);bottom:auto;height:var(--visible-height,100dvh)}
.modal .box{max-height:calc(var(--visible-height,100dvh) - 24px)}
.keyboard-open header{padding:6px 10px;gap:4px}
.keyboard-open .title,.keyboard-open .back-link,.keyboard-open #btn-reconnect{display:none}
.keyboard-open .terminal-info{flex-basis:auto}
.keyboard-open .terminal-toolbar{width:auto}
.keyboard-open .keybar{padding:2px 6px}
.keyboard-open .keybar button{min-height:44px;padding:4px 8px}
.keyboard-open .dock{padding:6px}
.keyboard-open .dock textarea{max-height:72px}
.keyboard-open #btn-history,.keyboard-open #btn-snippets{display:none}
.toast{position:fixed;left:50%;bottom:160px;transform:translateX(-50%);z-index:50;max-width:90vw;background:#233650;border:1px solid var(--line);border-radius:8px;padding:10px 16px;font-size:13px;opacity:0;pointer-events:none}
.toast.show{opacity:1}
.hidden{display:none!important}

@media(max-width:800px){header{padding:12px;flex-wrap:wrap;gap:10px}
.terminal-info{flex-basis:100%}
.terminal-toolbar{width:100%}
.terminal-toolbar .copy-primary{flex:1}
.terminal-toolbar button,.terminal-toolbar a,.terminal-toolbar summary{min-height:44px}
.meta{display:block;overflow-wrap:anywhere}
.keybar{display:flex}
main{padding:8px 6px 0}
.dock{padding:10px 12px}
.dock-row{display:grid;grid-template-columns:auto 1fr auto}
.dock textarea{grid-column:1/3;grid-row:1;font-size:16px;width:100%}
.dock .send{grid-column:3;grid-row:1}
.dock #btn-history,.dock #btn-snippets{grid-row:2;justify-self:start;min-height:40px}
.hint{display:none}
.modal{padding:10px}
.modal .box{padding:18px}
.output-box textarea{font-size:16px;height:48dvh}
.actions button{min-height:44px}
.output-box .actions{justify-content:stretch}
.output-box .actions button{flex:1}
.pop{bottom:190px}
.back-link{padding:8px}
.toast{bottom:200px}
}

@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}
}

</style>
</head>
<body>
<div id="app">
  <header>
    <div class="terminal-info"><span id="dot" class="dot" aria-hidden="true"></span><div><span class="title">${escapeHtml(config.nodeName)}</span><span class="meta" id="meta" role="status">连接中…</span></div></div>
    <div class="terminal-toolbar">
      <a class="back-link" href="${escapeHtml(config.adminPath)}">返回节点</a>
      <button id="btn-copy-output" class="copy-primary" type="button">复制输出</button>
      <a id="login-again" class="back-link hidden" href="/login">重新登录</a>
      <button id="btn-reconnect" type="button">重连</button>
      <details class="terminal-more"><summary>更多</summary><div class="more-menu">
        <button id="btn-clear" type="button">清屏</button><button id="btn-search" type="button">搜索</button>
        <button id="btn-font-dec" type="button" aria-label="缩小终端字号">A−</button><button id="btn-font-inc" type="button" aria-label="放大终端字号">A+</button>
        <button id="btn-close" class="danger" type="button">结束会话</button>
      </div></details>
    </div>
  </header>
  <main>
    <div id="term"></div>
    <div id="banner" class="hidden">
      <span id="banner-text">连接中断</span>
      <button id="btn-banner-retry" type="button">立即重连</button>
    </div>
  </main>
  <section class="dock">
    <div class="dock-row">
      <button id="btn-history" type="button" title="Alt+↑">历史</button>
      <button id="btn-snippets" type="button">快捷命令</button>
      <textarea id="cmd" aria-label="终端命令" rows="1" spellcheck="false" placeholder="输入命令…"></textarea>
      <button id="btn-send" class="send" type="button">发送</button>
    </div>
    <div class="hint">
      <span>Alt+↑ 历史</span><span>Tab 补全</span><span>Ctrl+Enter 多行</span>
      <span>Ctrl×2 终端</span><span>↑/↓ 历史</span>
    </div>
  </section>
  <div class="keybar" id="keybar">
    <button type="button" data-key="ctrl-c">^C</button>
    <button type="button" data-key="ctrl-d">^D</button>
    <button type="button" data-key="ctrl-l">^L</button>
    <button type="button" data-key="esc">Esc</button>
    <button type="button" data-key="tab">Tab</button>
    <button type="button" data-key="up">↑</button>
    <button type="button" data-key="down">↓</button>
    <button type="button" data-key="left">←</button>
    <button type="button" data-key="right">→</button>
    <button type="button" data-key="home">Home</button>
    <button type="button" data-key="end">End</button>
    <button type="button" data-key="pgup">PgUp</button>
    <button type="button" data-key="pgdn">PgDn</button>
  </div>
</div>

<div id="history-pop" class="pop hidden">
  <div class="head"><input id="history-search" aria-label="搜索历史命令" placeholder="搜索历史命令"><button id="btn-history-clear" type="button">清空</button></div>
  <div id="history-list"></div>
</div>

<div id="snippets-pop" class="pop hidden">
  <div class="head"><span style="flex:1">快捷命令</span><button id="btn-snippet-add" type="button">新增</button></div>
  <div id="snippet-list"></div>
</div>

<div id="modal" class="modal hidden">
  <div class="box">
    <h3 id="modal-title">确认执行</h3>
    <p id="modal-desc"></p>
    <code id="modal-cmd"></code>
    <div class="actions">
      <button id="modal-cancel" type="button">取消</button>
      <button id="modal-ok" class="confirm" type="button">确认执行</button>
    </div>
  </div>
</div>

<div id="output-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="output-title">
  <div class="box output-box">
    <div class="output-heading"><div><h3 id="output-title">复制终端输出</h3><p>这是打开面板时的文字快照；手机可长按选择，刷新后获取新输出。</p></div><button id="btn-output-close" type="button" aria-label="关闭复制面板">关闭</button></div>
    <label for="output-text">终端缓冲区（最多保留 5000 行）</label>
    <textarea id="output-text" readonly spellcheck="false" wrap="soft"></textarea>
    <div class="actions"><button id="btn-output-refresh" type="button">刷新输出</button><button id="btn-output-selection" type="button">复制选区</button><button id="btn-output-all" class="copy-primary" type="button">复制全部</button></div>
    <div id="output-links" aria-label="识别到的链接，点击复制"></div>
    <p id="output-status" role="status">长按文字选择需要的部分，再点“复制选区”。</p>
  </div>
</div>
<div id="toast" class="toast" role="status"></div>
<script>${UI_CLIENT_JS}</script>

<script>window.__TERM_CONFIG__ = ${cfg};</script>
<script src="/terminal-assets/xterm-6.0.0.js"></script>
<script src="/terminal-assets/fit-0.11.0.js"></script>
<script src="/terminal-assets/links-0.12.0.js"></script>
<script src="/terminal-assets/search-0.16.0.js"></script>
<script src="/terminal-assets/unicode11-0.9.0.js"></script>
<script src="${escapeHtml(config.adminPath)}/terminal.js"></script>
</body>
</html>`;
}
