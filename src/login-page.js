import { UI_STYLES } from './ui.js';

export function loginPageHtml(next) {
  // 只允许站内路径，不能利用登录页跳转到外站。
  const target = String(next).startsWith('/') && !String(next).startsWith('//') && !/[\\\\\r\n]/.test(next) ? String(next) : '/';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>登录 · CF Monitor</title><style>${UI_STYLES}
body{margin:0;background:var(--ui-bg,#f3f5f8);color:var(--ui-text,#18293f);font-family:"Segoe UI","PingFang SC",sans-serif}
main{max-width:440px;margin:8dvh auto;padding:24px}form{display:grid;gap:14px;padding:24px;background:var(--ui-surface,#fff);border:1px solid var(--ui-line,#d8e0ea);border-radius:12px}
h1{font-size:24px;margin:0}p{line-height:1.6}label{display:grid;gap:8px}input,button{font:inherit;font-size:16px;min-height:44px;padding:10px;border:1px solid #8998ad;border-radius:7px}button{background:#245ac2;color:#fff;cursor:pointer}
#message{min-height:24px;margin:0;color:#9d2230}a{color:#245ac2}</style></head>
<body><main><form id="login"><h1>登录工作台</h1><p>使用你的管理账号登录。终端连接遇到登录失效时，可在这里重新验证身份。</p>
<label>用户名<input id="username" name="username" autocomplete="username" required maxlength="80"></label>
<label>密码<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256"></label>
<button id="submit" type="submit">登录并继续</button><p id="message" role="status"></p><a href="/">返回监控首页</a></form></main>
<script>const target=${JSON.stringify(target).replace(/</g,'\\u003c')};
document.getElementById('login').addEventListener('submit',async function(e){
e.preventDefault();const button=document.getElementById('submit'),message=document.getElementById('message');button.disabled=true;message.textContent='正在验证…';
try{const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({username:document.getElementById('username').value,password:document.getElementById('password').value})});
const result=await response.json();if(!response.ok)throw new Error(result.error||'登录失败，请重试');
document.getElementById('password').value='';location.assign(target);
}catch(error){message.textContent=error.message==='Failed to fetch'?'网络请求失败，请重试。':error.message;button.disabled=false;}
});</script></body></html>`;
}
