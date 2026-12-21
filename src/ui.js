// 三个工作台页面共用设计变量和导航；主题与自定义 CSS 仍由原有设置加载。
export const UI_STYLES = String.raw`
:root{--ui-bg:#f3f5f8;--ui-surface:#fff;--ui-text:#18293f;--ui-muted:#596a7e;--ui-line:#dce3ec;--ui-accent:#245ac2;--ui-soft:#edf3ff;--ui-good:#16734c;--ui-bad:#bd3539;--ui-radius:12px;--ui-font:"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}

*{box-sizing:border-box}
html{scroll-padding-top:100px}
body{margin:0;background:var(--ui-bg);color:var(--ui-text);font:14px/1.6 var(--ui-font);font-variant-numeric:tabular-nums}
button,input,select,textarea{font:inherit}
button,a,input,select,textarea{touch-action:manipulation}
button,a{ -webkit-tap-highlight-color:transparent}
a{color:var(--ui-accent)}
button{cursor:pointer}
button:disabled{opacity:.45;cursor:not-allowed}
button:focus-visible,a:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:3px solid #6195ed;outline-offset:3px}
button:active{filter:brightness(.92)}
[hidden]{display:none!important}
h1,h2,h3,p{overflow-wrap:anywhere}
h1{font-size:26px;line-height:1.3;letter-spacing:-.6px}
h2{font-size:19px;line-height:1.4}
h3{font-size:16px}
.skip-link{position:fixed;top:-80px;left:16px;z-index:10000;background:var(--ui-surface);padding:12px}
.skip-link:focus{top:12px}

.app-nav{position:fixed;inset:0 auto 0 0;width:204px;background:#14263e;color:#c7d5e6;padding:28px 16px;display:flex;flex-direction:column;z-index:50}
.app-brand{display:flex;align-items:center;gap:10px;color:#fff;text-decoration:none;font-size:17px;font-weight:700;margin:0 8px 36px}
.brand-mark{display:grid;place-items:center;width:32px;height:32px;border:1px solid #7490b6;border-radius:8px;color:#a8c5f9;font:700 18px monospace}
.app-nav nav{display:grid;gap:8px}
.app-nav nav a{display:flex;align-items:center;gap:12px;padding:11px 14px;min-height:44px;border-radius:8px;text-decoration:none;color:inherit}
.app-nav nav a:hover{background:#203954;color:#fff}
.app-nav nav a[aria-current=page]{background:#2c4770;color:#fff}
.nav-symbol{width:18px;height:18px;flex:none}
.nav-foot{margin-top:auto;padding:16px 10px;font-size:12px;color:#9cb0c9;border-top:1px solid #31445f}
.workspace{margin-left:204px;padding:28px 32px 36px;min-width:0}
.container{max-width:1380px;margin:0 auto}
.page-heading{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:24px}
.page-heading h1{margin:0 0 6px}
.page-heading p,.section-caption{margin:0;color:var(--ui-muted);font-size:13px}
.page-heading .page-tag{font-size:12px;padding:6px 10px;border:1px solid var(--ui-line);border-radius:6px;white-space:nowrap}
.header{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:20px}
.header h1{margin:0}
.header-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}

.btn,.toggle-btn,.filter-tag,.ui-button{min-height:40px;border:1px solid var(--ui-line);border-radius:7px;background:var(--ui-surface);color:var(--ui-text);display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 12px;text-decoration:none;font-size:13px;font-weight:600;line-height:1.4;cursor:pointer}
.btn-blue{background:var(--ui-accent);border-color:var(--ui-accent);color:white}
.btn-green{color:#16734c;background:#edf8f2;border-color:#bfdccb}
.btn-red{color:#bd3539;background:#fff3f3;border-color:#edc6c8}
.btn-gray{background:var(--ui-surface);color:var(--ui-muted)}
.btn:hover,.toggle-btn:hover,.filter-tag:hover{border-color:var(--ui-accent)}
.view-controls{display:flex;gap:4px;padding:4px;border:1px solid var(--ui-line);background:#e9eef5;border-radius:9px}
.toggle-btn{background:transparent;border-color:transparent;white-space:nowrap}
.toggle-btn.active{background:var(--ui-surface);color:var(--ui-accent);border-color:var(--ui-line)}
.view-panel{display:none}
.view-panel.active{display:block}
.node-tools{display:flex;gap:12px;flex-wrap:wrap;align-items:end;margin:24px 0 12px}
.node-tools label{display:grid;gap:5px;color:var(--ui-muted);font-size:12px}
.node-tools .search-field{flex:1;min-width:180px;max-width:360px}
input:not([type=checkbox]):not([type=file]):not([type=hidden]),select,textarea{min-width:0;max-width:100%;border:1px solid #b7c5d5;border-radius:7px;padding:10px 12px;background:var(--ui-surface);color:var(--ui-text)}
input[readonly]{background:var(--ui-bg)}
.filter-bar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.filter-tag{min-height:36px;font-size:12px}
.filter-tag.active{background:var(--ui-soft);color:var(--ui-accent);border-color:#a6bde7}
.results-meta{font-size:12px;color:var(--ui-muted);margin:8px 0 16px}

.global-stats{background:var(--ui-surface);border:1px solid var(--ui-line);border-radius:var(--ui-radius);padding:20px 4px;display:flex;flex-direction:column;gap:18px;margin-bottom:24px}
.stats-row{display:flex;align-items:stretch}
.g-item{flex:1;min-width:0;padding:0 20px;border-right:1px solid var(--ui-line)}
.g-item:last-child{border-right:0}
.g-val{font-size:23px;font-weight:650;line-height:1.4;margin:6px 0;overflow-wrap:anywhere}
.g-label{font-size:12px;color:var(--ui-muted)}
.g-sub{font-size:12px;color:var(--ui-muted)}
.metric-unit{font-size:12px;font-weight:400;color:var(--ui-muted);margin-left:6px}
.metric-pair{display:grid;gap:4px;font-size:20px}
.metric-pair small{font-size:11px;font-weight:400;color:var(--ui-muted);display:inline-block;min-width:28px}
.asset-details{padding:12px 20px 0;border-top:1px solid var(--ui-line)}
.asset-details summary{cursor:pointer;font-size:12px;color:var(--ui-muted);min-height:28px}
.asset-details .stats-row{padding:16px 0 4px}
.asset-details .g-item{padding-left:0}
.asset-details .g-val{font-size:18px}
.asset-details .ui-button{font-size:12px;min-height:32px;margin-left:12px}
.group-header{font-size:16px;font-weight:650;margin:24px 0 12px}
.grid-container{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,430px),1fr));gap:16px}
.vps-card{display:flex;gap:20px;padding:20px;background:var(--ui-surface);border:1px solid var(--ui-line);border-radius:var(--ui-radius);text-decoration:none;color:inherit;min-width:0;transition:border-color .15s}
.vps-card:hover{border-color:#91acd2}
.card-left{flex:1.2;min-width:0}
.card-right{flex:1;min-width:0;border-left:1px solid var(--ui-line);padding-left:20px}
.card-title{display:flex;align-items:center;gap:6px;min-width:0;margin-bottom:8px}
.card-title-text{font-size:16px;font-weight:650;overflow-wrap:anywhere}
.card-meta{font-size:12px;color:var(--ui-muted);margin-bottom:4px}
.card-badges{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0}
.badge{padding:2px 6px;border-radius:4px;font-size:11px;background:var(--ui-soft);color:var(--ui-accent)}
.status-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
.status-label{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--ui-good);white-space:nowrap}
.status-label.offline{color:var(--ui-bad)}
.ping-box{font-size:11px;display:grid;grid-template-columns:1fr 1fr;gap:6px 10px;padding-top:10px;margin-top:10px;border-top:1px solid var(--ui-line)}
.ping-box>span{display:flex;justify-content:space-between;gap:5px}
.ping-caption{grid-column:1/-1;color:var(--ui-muted);font-size:11px}
.stat-group{margin-bottom:14px}
.stat-header{display:flex;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:6px}
.stat-bar-full,.stat-bar{height:6px;background:#e5ebf2;border-radius:4px;overflow:hidden}
.stat-bar-full>div,.stat-bar>div{height:100%;border-radius:inherit}
.stat-subtext{font-size:11px;color:var(--ui-muted);margin-top:5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.os-text{font-size:12px;color:var(--ui-muted)}

.table-responsive{max-width:100%;overflow-x:auto;border:1px solid var(--ui-line);border-radius:10px}
.custom-table,.node-table{width:100%;border-collapse:collapse;text-align:left;font-size:13px;background:var(--ui-surface)}
th,td{padding:14px 16px;border-bottom:1px solid var(--ui-line);vertical-align:middle}
th{font-size:12px;font-weight:600;background:var(--ui-bg);color:var(--ui-muted);white-space:nowrap}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:var(--ui-soft)}
.empty-state{padding:32px 20px;border:1px dashed #b7c5d5;border-radius:12px;color:var(--ui-muted);text-align:center}
.empty-state strong{display:block;color:var(--ui-text);margin-bottom:8px}
#map-container{height:480px;border:1px solid var(--ui-line);border-radius:12px;background:#e7edf4;z-index:1}
.custom-map-badge div{display:grid;place-items:center;background:#245ac2;color:white;border:2px solid white;border-radius:50%;width:24px;height:24px;font-size:11px}

.card,.header-card,.chart-card{background:var(--ui-surface);border:1px solid var(--ui-line);border-radius:var(--ui-radius);padding:24px;margin-bottom:24px;min-width:0}
.card h2{margin:0 0 8px}
.section-head{display:flex;justify-content:space-between;gap:16px;align-items:center;margin-bottom:20px}
.node-create{display:flex;align-items:end;gap:12px;flex-wrap:wrap;margin:20px 0}
.node-create label{display:grid;gap:5px;font-size:12px;color:var(--ui-muted)}
.node-create input{width:230px}
.node-actions{display:flex;flex-wrap:wrap;gap:8px}
.install-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.agent-command textarea{display:block;width:100%;box-sizing:border-box;resize:vertical;min-height:90px;max-height:220px;margin:8px 0;padding:10px;border:1px solid var(--ui-line);border-radius:7px;background:var(--ui-surface);color:var(--ui-text);font:13px/1.6 Consolas,monospace;overflow-wrap:anywhere;white-space:pre-wrap}
.agent-command label{margin-top:20px}
.agent-command .actions{display:flex;justify-content:flex-end;margin-top:16px}
.node-table td:nth-child(1){font-weight:600;min-width:120px}
.node-table td:last-child{min-width:350px}
.admin-search{display:grid;gap:6px;max-width:400px;color:var(--ui-muted);font-size:12px;margin:16px 0}
.inline-feedback{background:#fff3f3;border:1px solid #edc6c8;color:#9f2430;padding:12px 16px;border-radius:8px}
.inline-feedback.is-success{background:#edf8f2;border-color:#a7d9be;color:#12643b}
.setting-notice{background:var(--ui-soft);padding:12px;border:1px solid var(--ui-line);border-radius:8px}
.settings-grid{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:24px}
.settings-grid>div{min-width:0}
.form-group{display:flex;flex-direction:column;gap:6px;margin-bottom:20px}
.form-group label,.modal label{font-weight:600;font-size:13px}
.form-group small{font-size:12px;line-height:1.5}
.form-group textarea{font-family:Consolas,monospace;font-size:12px;resize:vertical}
.checkbox-group{display:flex;align-items:start;gap:10px;margin-bottom:12px}
.checkbox-group input{width:18px;height:18px;margin-top:4px;flex:none;accent-color:var(--ui-accent)}
.settings-heading{cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:16px}
.settings-heading::-webkit-details-marker{display:none}
.settings-heading:after{content:'展开设置 +';white-space:nowrap;color:var(--ui-accent);font-size:13px}
details[open]>.settings-heading:after{content:'收起设置 −'}
.settings-save{position:sticky;bottom:12px;padding:12px;background:var(--ui-surface);border:1px solid var(--ui-line);border-radius:10px;display:flex;align-items:center;justify-content:space-between;gap:12px;z-index:5}
.settings-save p{margin:0;font-size:12px;color:var(--ui-muted)}
.detail-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin-bottom:24px}
.detail-grid .chart-card{margin:0}
.chart-full{grid-column:1/-1}
.chart-card canvas{max-width:100%}
.detail-facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px}
.stat-label{font-size:12px;color:var(--ui-muted);margin-bottom:5px}
.stat-val{font-weight:600;overflow-wrap:anywhere}
.data-notice{color:var(--ui-muted);font-size:12px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:12px 0 20px}

.modal{display:none;position:fixed;inset:0;background:rgba(12,25,45,.65);z-index:1000;overflow:auto;padding:20px}
.modal-content{width:min(100%,520px);max-height:90dvh;margin:20px auto;background:var(--ui-surface);color:var(--ui-text);border:1px solid var(--ui-line);border-radius:12px;padding:24px;overflow:auto}
.modal label{display:block;margin-bottom:5px}
.modal input,.modal select{width:100%;margin-bottom:14px}
.theme2,.theme4,.theme5,.theme6,.theme8{--ui-bg:#101b2b;--ui-surface:#19283b;--ui-text:#e2eaf5;--ui-muted:#aabbd0;--ui-line:#35475d;--ui-soft:#263c59;--ui-accent:#91b8ff;--ui-good:#75d3a9;--ui-bad:#ff9da0}
.theme2 .btn-blue,.theme4 .btn-blue,.theme5 .btn-blue,.theme6 .btn-blue,.theme8 .btn-blue{background:#245ac2;color:#fff}

@media(max-width:1100px){.app-nav{width:176px;padding:24px 12px}
.workspace{margin-left:176px;padding:24px}
.grid-container{grid-template-columns:1fr}
.g-val{font-size:20px}
.detail-facts{grid-template-columns:repeat(2,minmax(0,1fr))}
.settings-grid{gap:20px}
}

@media(max-width:800px){.app-nav{position:sticky;inset:auto;top:0;width:100%;padding:10px 16px;display:flex;flex-direction:row;align-items:center;gap:14px}
.app-brand{margin:0;font-size:14px;white-space:nowrap}
.app-nav nav{display:flex;gap:4px;margin-left:auto}
.app-nav nav a{padding:10px;font-size:13px}
.nav-symbol,.nav-foot{display:none}
.workspace{margin:0;padding:24px 20px}
.settings-grid{grid-template-columns:1fr}
.detail-grid{gap:16px}
.stats-row .g-item{padding:0 14px}
.page-heading{align-items:start}
.node-table,.node-table tbody,.node-table tr,.node-table td{display:block}
.node-table thead{display:none}
.node-table tr{padding:16px;border-bottom:1px solid var(--ui-line)}
.node-table tr:last-child{border:0}
.node-table td{border:0;padding:4px 0;min-width:0!important}
.node-table td[data-label]:before{content:attr(data-label);display:inline-block;width:64px;color:var(--ui-muted);font-size:12px;font-weight:400}
.node-table td:last-child{margin-top:12px}
.node-table td:last-child:before{display:none}
.node-table .btn{min-height:44px}
.card{padding:20px}
.modal{padding:12px}
.modal-content{max-height:88dvh;margin:12px auto}
.settings-save{bottom:8px}
}

@media(max-width:540px){.app-nav{flex-wrap:wrap;gap:6px;padding:10px 16px}
.app-brand{width:100%;margin-bottom:2px}
.app-nav nav{margin:0;width:100%;justify-content:space-between}
.app-nav nav a{flex:1;justify-content:center;padding:8px}
.brand-mark{width:26px;height:26px}
.workspace{padding:20px 16px}
.page-heading{margin-bottom:20px}
.page-heading h1,h1{font-size:23px}
.page-tag{display:none}
.header-actions{width:100%}
.view-controls{width:100%}
.toggle-btn{flex:1;padding:8px}
.global-stats{padding:16px 0;gap:14px}
.stats-row{display:grid;grid-template-columns:1fr 1fr;row-gap:18px}
.stats-row .g-item{padding:0 14px;border-right:0}
.g-val{font-size:19px}
.primary-row .g-item:first-child{grid-column:1/-1;display:grid;grid-template-columns:1fr auto;gap:0 12px;align-items:center;border-bottom:1px solid var(--ui-line);padding-bottom:12px}
.primary-row .g-item:first-child .g-val{grid-column:2;grid-row:1/3;font-size:28px}
.metric-pair{font-size:17px}
.asset-details .stats-row{grid-template-columns:1fr}
.g-sub{font-size:11px}
.vps-card{flex-direction:column;gap:16px;padding:18px}
.card-right{border-left:0;border-top:1px solid var(--ui-line);padding:16px 0 0}
.ping-box{grid-template-columns:repeat(2,1fr)}
.card-title-text{font-size:17px}
.detail-grid{grid-template-columns:1fr}
.chart-full{grid-column:auto}
.header-card,.chart-card{padding:18px!important}
.detail-facts{gap:14px}
.node-create label,.node-create input,.node-create .btn{width:100%}
.node-create label{flex:1 1 100%}
.node-tools .search-field{max-width:none;flex-basis:100%}
.node-tools select{min-height:44px}
.section-head{align-items:start}
.card{padding:16px}
.settings-heading:after{font-size:12px}
.settings-save p{max-width:45%}
input:not([type=checkbox]),select,textarea{font-size:16px}
.form-group textarea{font-size:14px}
.btn,.ui-button{min-height:44px}
#map-container{height:380px}
.custom-table{min-width:760px}
.settings-grid{gap:8px}
.modal-content{padding:18px}
.chart-card>div:first-child{flex-wrap:wrap;gap:8px}
}

@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important;scroll-behavior:auto!important}
}

`;

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

export function navigationHtml(adminPath, active, showAdmin = true) {
  const icon = '<svg class="nav-symbol" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 10h18M9 10v10"/></svg>';
  return `<a class="skip-link" href="#workspace">跳到主要内容</a><aside class="app-nav"><a class="app-brand" href="/"><span class="brand-mark" aria-hidden="true">⌁</span>CF Monitor</a><nav aria-label="主导航"><a href="/" ${active === 'overview' ? 'aria-current="page"' : ''}>${icon}监控概览</a>${showAdmin ? `<a href="${escapeHtml(adminPath)}#nodes" ${active === 'admin' ? 'aria-current="page"' : ''}>${icon}节点管理</a><a href="${escapeHtml(adminPath)}#settings">${icon}系统设置</a>` : ''}</nav><div class="nav-foot">服务器监控工作台<br>节点 · 指标 · 终端</div></aside>`;
}

// 所有页面共享的键盘操作：设置深链接、表单标签以及原生弹窗焦点管理。
export const UI_CLIENT_JS = String.raw`
(function(){
  function openSettings(){if(location.hash==='#settings'){var el=document.getElementById('settings');if(el){el.open=true;el.scrollIntoView();}}}
  window.addEventListener('hashchange',openSettings);openSettings();
  document.querySelectorAll('.form-group').forEach(function(group){var label=group.querySelector('label'),input=group.querySelector('input[id],select[id],textarea[id]');if(label&&input)label.htmlFor=input.id;});
  var previous=null,active=null;
  document.querySelectorAll('.modal').forEach(function(modal){
    modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');
    var title=modal.querySelector('h3');if(title){if(!title.id)title.id=modal.id+'-title';modal.setAttribute('aria-labelledby',title.id);}
    new MutationObserver(function(){var visible=getComputedStyle(modal).display!=='none';if(visible&&active!==modal){previous=document.activeElement;active=modal;var first=modal.querySelector('button,input:not([type=hidden]),select,textarea,a');if(first)first.focus();}else if(!visible&&active===modal){active=null;if(previous&&previous.isConnected)previous.focus();}}).observe(modal,{attributes:true,attributeFilter:['style','class']});
  });
  document.addEventListener('keydown',function(e){if(!active)return;var items=Array.from(active.querySelectorAll('button:not(:disabled),input:not([type=hidden]),select,textarea,a[href]')).filter(function(el){return el.getClientRects().length;});if(e.key==='Escape'){var cancel=active.querySelector('#modal-cancel,#btn-output-close,[data-modal-close],[onclick*="closeModal"],[onclick*="closeRankModal"],[onclick*="closeWelcomePopup"]');if(cancel)cancel.click();}if(e.key==='Tab'&&items.length){var first=items[0],last=items[items.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}});
})();
`;
