export const TERMINAL_CLIENT_JS = String.raw`
(function () {
  'use strict';

  var cfg = window.__TERM_CONFIG__ || {};
  var NODE_ID = cfg.nodeId || '';
  var ADMIN_PATH = cfg.adminPath || '/admin';
  var $ = function (id) { return document.getElementById(id); };

  var term = null;
  var fit = null;
  var searchAddon = null;
  var socket = null;
  var sessionId = '';
  var lastAck = 0;
  var lastAckSent = 0;
  var ackBytes = 0;
  var intentionalClose = false;
  var reconnectTimer = null;
  var reconnectCountdownTimer = null;
  var reconnectDueAt = 0;
  var reconnectReason = '';
  var reconnectAttempts = 0;
  var pingTimer = null;
  var pingSentAt = 0;
  var latency = 0;
  var pendingInput = [];
  var flushTimer = null;
  var ctrlArmed = false;
  var ctrlTimer = null;
  var modalOk = null;
  var historyIndex = -1;
  var historyDraft = '';
  var renderTimer = null;
  var readyTimer = null;
  var terminalReady = false;
  var connecting = false;
  var lastMessageAt = 0;

  var HIST_KEY = 'cfmon.term.hist.' + NODE_ID;
  var SNIP_KEY = 'cfmon.term.snippets';

  var DANGEROUS = [
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+\/(\s|$)/i,
    /\bmkfs(\.\w+)?\b/i,
    /\bdd\b[^\n]*\bof=\/dev\//i,
    /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    /\b(shutdown|reboot|halt|poweroff)\b/i,
    />\s*\/dev\/sd[a-z]/i,
    /\bchmod\s+-R\s+777\s+\//i,
    /\b(curl|wget)\b[^\n]*\|\s*(ba)?sh\b/i
  ];

  function toast(text) {
    var el = $('toast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  // 从 xterm 的已解析缓冲区提取纯文本；软换行不应截断长命令。
  function outputSnapshot() {
    if (!term || !term.buffer) return '';
    var buffer = term.buffer.active;
    var lines = [];
    for (var i = 0; i < buffer.length; i++) {
      var line = buffer.getLine(i);
      if (!line) continue;
      var next = buffer.getLine(i + 1);
      var text = line.translateToString(!(next && next.isWrapped));
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.join('\n').replace(/\n+$/, '');
  }

  function showOutput() {
    $('output-text').value = outputSnapshot();
    $('output-status').textContent = $('output-text').value ? '长按文字选择需要的部分，再点“复制选区”。' : '当前没有输出；终端产生内容后可点击“刷新输出”。';
    $('output-modal').classList.remove('hidden');
    $('output-text').focus({ preventScroll: true });
  }

  function copyOutput(selectedOnly) {
    var field = $('output-text');
    var text = selectedOnly ? field.value.slice(field.selectionStart, field.selectionEnd) : field.value;
    if (!text) {
      $('output-status').textContent = selectedOnly ? '请先长按或拖动选择文字，也可以直接复制全部。' : '当前没有可复制的输出。';
      return Promise.resolve(false);
    }
    // Clipboard API 被浏览器拒绝时保留原文和选区，支持系统原生复制菜单。
    function fallback() {
      var start = selectedOnly ? field.selectionStart : 0;
      var end = selectedOnly ? field.selectionEnd : field.value.length;
      field.focus(); field.setSelectionRange(start, end);
      var copied = false;
      try { copied = document.execCommand('copy'); } catch (e) {}
      $('output-status').textContent = copied ? '已复制到剪贴板。' : '浏览器未允许自动复制；文字已选中，请长按后选择系统“复制”。';
      return copied;
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) return Promise.resolve(fallback());
    return navigator.clipboard.writeText(text).then(function () {
      $('output-status').textContent = '已复制到剪贴板。';
      return true;
    }, fallback);
  }

  function copyLink(url) {
    // 从点击事件同步调用 Clipboard API，保留 Safari 的用户操作资格。
    function fallback() {
      $('output-text').value = url;
      $('output-modal').classList.remove('hidden');
      $('output-text').focus({ preventScroll: true });
      $('output-text').setSelectionRange(0, url.length);
      $('output-status').textContent = '浏览器未允许自动复制；链接已选中，请使用系统“复制”。';
      return false;
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) return Promise.resolve(fallback());
    return navigator.clipboard.writeText(url).then(function () { toast('完整链接已复制'); return true; }, fallback);
  }

  function copyTerminalSelection() {
    var text = term && term.getSelection();
    if (!text) return;
    function fallback() {
      // 自动复制失败时不抢走终端焦点或清除选区，仍可使用系统复制快捷键。
      toast('浏览器未允许自动复制，请按 Ctrl+Shift+C 复制选区');
    }
    if (!navigator.clipboard || !navigator.clipboard.writeText) { fallback(); return; }
    navigator.clipboard.writeText(text).then(function () { toast('选中内容已复制'); }, fallback);
  }

  function setStatus(kind, text) {
    var dot = $('dot');
    if (dot) dot.className = 'dot ' + (kind || '');
    var meta = $('meta');
    if (meta) meta.textContent = text || '';
  }

  function setBanner(show, text) {
    var b = $('banner');
    if (!b) return;
    if (text) $('banner-text').textContent = text;
    b.classList.toggle('hidden', !show);
  }

  function wsURL(raw) {
    try { return new URL(raw, location.href).toString(); }
    catch (e) { return raw; }
  }

  function sendControl(obj) {
    if (!socket || socket.readyState !== 1) return false;
    try { socket.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
  }

  function sendBinary(bytes) {
    if (!terminalReady || !socket || socket.readyState !== 1) {
      toast('终端尚未就绪，输入未发送，请恢复后重试');
      return false;
    }
    if (socket.bufferedAmount + bytes.byteLength > 512 * 1024) {
      toast('待发送内容过多，请稍后分段发送');
      return false;
    }
    try {
      for (var offset = 0; offset < bytes.byteLength; offset += 16384) socket.send(bytes.subarray(offset, offset + 16384));
      return true;
    } catch (e) {
      terminalReady = false;
      toast('发送中断，请确认命令执行情况后重试');
      scheduleReconnect('发送通道中断');
      return false;
    }
  }

  function flushInput() {
    flushTimer = null;
    if (!pendingInput.length) return;
    var text = pendingInput.join('');
    pendingInput = [];
    if (!text) return;
    sendBinary(new TextEncoder().encode(text));
  }

  function queueInput(text) {
    if (!text) return;
    if (!terminalReady) { toast('终端正在恢复，输入未发送'); return; }
    pendingInput.push(text);
    if (/[\r\n\x03\x04\x0c\t]/.test(text)) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      flushInput();
      return;
    }
    if (!flushTimer) flushTimer = setTimeout(flushInput, 16);
  }

  function assignSession(id) {
    if (sessionId === id) return;
    sessionId = id;
    lastAck = 0;
    lastAckSent = 0;
    ackBytes = 0;
    pendingInput = [];
    if (term) term.reset();
  }

  function scheduleAck(len) {
    ackBytes += len || 0;
    var now = Date.now();
    if (now - lastAckSent > 900 || ackBytes > 65536) {
      lastAckSent = now;
      ackBytes = 0;
      sendControl({ type: 'ack', seq: lastAck });
    }
  }

  function handleControl(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'assigned' && msg.session_id) {
      assignSession(msg.session_id);
      return;
    }
    if (msg.type === 'ready') {
      if (intentionalClose) return;
      terminalReady = true;
      clearTimeout(readyTimer);
      clearReconnectSchedule();
      setBanner(false);
      setStatus('online', '已连接 · ' + NODE_ID + (latency ? ' · ' + latency + 'ms' : ''));
      reconnectAttempts = 0;
      if (term) sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
      return;
    }
    if (msg.type === 'pong') {
      if (pingSentAt) latency = Math.max(0, Date.now() - pingSentAt);
      if (msg.agent === false) {
        terminalReady = false;
        setBanner(true, '终端组件连接中断，正在恢复…');
        setStatus('', '恢复中');
        scheduleReconnect('终端组件连接中断');
      } else if (terminalReady) {
        setStatus('online', '已连接 · ' + NODE_ID + (latency ? ' · ' + latency + 'ms' : ''));
      }
      return;
    }
    if (msg.type === 'reset') {
      try { term.reset(); } catch (e) {}
      lastAck = 0;
      return;
    }
    if (msg.type === 'abort') {
      terminalReady = false;
      pendingInput = [];
      setBanner(true, '连接中断，正在尝试恢复…');
      setStatus('', '已中断');
      if (msg.message) toast(msg.message);
      scheduleReconnect(msg.message ? '连接中断：' + msg.message : '连接中断');
      return;
    }
    if (msg.type === 'error') {
      toast(msg.message || '终端错误');
      return;
    }
    if (msg.type === 'exit' || msg.type === 'terminate') {
      terminalReady = false;
      intentionalClose = true;
      clearTimeout(readyTimer);
      clearReconnectSchedule();
      clearInterval(pingTimer);
      setStatus('offline', '会话已结束');
      setBanner(false);
      toast('终端会话已结束');
    }
  }

  function handleFrame(buffer) {
    if (!buffer || buffer.byteLength < 4) return;
    var view = new DataView(buffer);
    var seq = view.getUint32(0);
    if (seq <= lastAck) return;
    var data = new Uint8Array(buffer, 4);
    lastAck = seq;
    try { term.write(data); } catch (e) {}
    scheduleAck(data.byteLength);
  }

  function attachSocket(url) {
    terminalReady = false;
    pendingInput = [];
    clearReconnectSchedule();
    clearInterval(pingTimer);
    clearTimeout(readyTimer);
    if (socket) {
      try { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; socket.close(); } catch (e) {}
    }
    var ws = new WebSocket(wsURL(url));
    socket = ws;
    socket.binaryType = 'arraybuffer';

    socket.onopen = function () {
      if (socket !== ws) return;
      lastMessageAt = Date.now();
      setBanner(false);
      setStatus('', '终端启动中…');
      doFit();
      // 首次接入也回放，避免漏掉浏览器连接前产生的 shell 提示符。
      sendControl({ type: 'resume', ack: lastAck });
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(function () {
        if (!socket || socket.readyState !== 1) return;
        if (Date.now() - lastMessageAt > 45000) {
          terminalReady = false;
          setStatus('', '连接超时');
          socket.close();
          scheduleReconnect('连接超时');
          return;
        }
        pingSentAt = Date.now();
        sendControl({ type: 'ping' });
      }, 15000);
      armReadyWatchdog();
    };

    socket.onmessage = function (ev) {
      if (socket !== ws) return;
      lastMessageAt = Date.now();
      if (typeof ev.data === 'string') {
        try { handleControl(JSON.parse(ev.data)); } catch (e) {}
        return;
      }
      handleFrame(ev.data);
    };

    socket.onclose = function () {
      if (socket !== ws) return;
      terminalReady = false;
      clearTimeout(readyTimer);
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (intentionalClose) return;
      setBanner(true, '连接中断，5 分钟内可恢复…');
      setStatus('', '已断开');
      scheduleReconnect('连接中断');
    };

    socket.onerror = function () {
      try { ws.close(); } catch (e) {}
    };
    // 包括 WebSocket 握手卡住的情况，不能只在 onopen 后开始计时。
    armReadyWatchdog();
  }

  function clearReconnectSchedule() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (reconnectCountdownTimer) clearInterval(reconnectCountdownTimer);
    reconnectTimer = null;
    reconnectCountdownTimer = null;
    reconnectDueAt = 0;
    reconnectReason = '';
  }

  function renderReconnectCountdown() {
    var seconds = Math.max(0, Math.ceil((reconnectDueAt - Date.now()) / 1000));
    setBanner(true, (reconnectReason || '连接中断') + '，' + seconds + ' 秒后重试…');
  }

  function scheduleReconnect(reason) {
    if (intentionalClose) return;
    if (reason) reconnectReason = reason;
    if (reconnectTimer) {
      renderReconnectCountdown();
      return;
    }
    reconnectAttempts += 1;
    var delay = Math.min(15000, 700 * Math.pow(1.7, Math.min(6, reconnectAttempts)));
    reconnectDueAt = Date.now() + delay;
    renderReconnectCountdown();
    reconnectCountdownTimer = setInterval(renderReconnectCountdown, 1000);
    reconnectTimer = setTimeout(function () {
      if (reconnectCountdownTimer) clearInterval(reconnectCountdownTimer);
      reconnectCountdownTimer = null;
      reconnectTimer = null;
      reconnectDueAt = 0;
      reconnectReason = '';
      reattach();
    }, delay);
  }

  function shortUA(ua) {
    var s = String(ua || '');
    if (/iphone|ipad|ios/i.test(s)) return 'iPhone/iPad';
    if (/android/i.test(s)) return 'Android';
    if (/windows/i.test(s)) return 'Windows';
    if (/mac os|macintosh/i.test(s)) return 'macOS';
    if (/linux/i.test(s)) return 'Linux';
    return s ? s.slice(0, 24) : '未知设备';
  }

  function timeText(ts) {
    var n = Number(ts) || 0;
    if (!n) return '未知时间';
    try { return new Date(n).toLocaleString(); } catch (e) { return '未知时间'; }
  }

  function failStart(message) {
    terminalReady = false;
    setStatus('offline', '会话创建失败');
    toast(message);
    setBanner(true, message);
  }

  function requestSession(path, body) {
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, 20000);
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      signal: controller.signal,
      body: JSON.stringify(body)
    }).then(function (res) {
      if (res.status === 401) {
        $('login-again').href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
        $('login-again').classList.remove('hidden');
        return { ok: false, status: 401, data: { error: 'login_required', message: '登录已失效，请点击“重新登录”后连接终端。' } };
      }
      return res.json().catch(function () { return { error: 'invalid_response', message: '会话接口响应异常（HTTP ' + res.status + '），请检查站点访问策略。' }; })
        .then(function (data) { return { ok: res.ok && !data.error, status: res.status, data: data }; });
    }).finally(function () { clearTimeout(timeout); });
  }

  function closeSession(id) {
    return requestSession('/api/term/close', { session: id }).catch(function () {});
  }

  function releaseSession() {
    if (!sessionId) return;
    try {
      fetch('/api/term/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ session: sessionId }),
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  function armReadyWatchdog() {
    clearTimeout(readyTimer);
    readyTimer = setTimeout(function () {
      if (!sessionId || intentionalClose || terminalReady) return;
      setStatus('', '等待终端响应…');
      setBanner(true, '终端组件未响应，正在重新确认会话…');
      if (socket) { try { socket.close(); } catch (e) {} }
      scheduleReconnect('终端组件未响应');
    }, 20000);
  }

  function startSession(retried) {
    if (connecting) return;
    connecting = true;
    intentionalClose = false;
    terminalReady = false;
    setStatus('', '正在建立会话…');
    requestSession('/api/term/session', { node: NODE_ID, cols: term.cols, rows: term.rows }).then(function (r) {
      connecting = false;
      if (intentionalClose) {
        if (r.ok) closeSession(r.data.session_id);
        return;
      }
      if (r.ok) {
        assignSession(r.data.session_id);
        setBanner(false);
        attachSocket(r.data.ws_url);
        return;
      }
      var data = r.data || {};
      if (data.error === 'session_limit' && !retried && data.sessions && data.sessions.length) {
        var lines = data.sessions.slice(0, 5).map(function (s, i) {
          return (i + 1) + '. ' + (s.ip || '未知 IP') + ' · ' + shortUA(s.ua) + ' · ' + timeText(s.started_at);
        }).join('\n');
        var ask = '该节点终端会话已达上限（' + (data.limit || 5) + ' 个）：\n' + lines
          + '\n\n是否结束最早的一个会话并继续？';
        if (window.confirm(ask)) {
          closeSession(data.sessions[0].id).then(function () { startSession(true); });
        } else {
          failStart('已取消：请先关闭一个旧终端会话');
        }
        return;
      }
      failStart(data.message || '创建会话失败');
      if (/^agent_(offline|timeout|disconnected|send_failed|stopping)$/.test(data.error || '')) {
        scheduleReconnect(data.message || '终端组件暂不可用');
      }
    }).catch(function () {
      connecting = false;
      if (intentionalClose) return;
      failStart('无法连接服务器，请检查网络');
      scheduleReconnect('无法连接服务器');
    });
  }

  function reattach() {
    if (connecting) return;
    if (!sessionId) { startSession(); return; }
    connecting = true;
    intentionalClose = false;
    terminalReady = false;
    requestSession('/api/term/reattach', { session: sessionId }).then(function (r) {
      connecting = false;
      if (intentionalClose) return;
      if (!r.ok) {
        if (r.status === 401) { clearReconnectSchedule(); failStart(r.data.message); return; }
        if (r.status === 404 || r.status === 410) {
          assignSession('');
          setStatus('', '会话已结束，正在新建…');
          startSession();
          return;
        }
        throw new Error(r.data && r.data.error ? r.data.error : '恢复失败');
      }
      attachSocket(r.data.ws_url);
    }).catch(function (e) {
      connecting = false;
      if (intentionalClose) return;
      setBanner(true, e.message || '恢复失败');
      scheduleReconnect(e.message || '恢复失败');
    });
  }

  function doFit() {
    if (!fit) return;
    try { fit.fit(); } catch (e) {}
    if (socket && socket.readyState === 1) {
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows });
    }
  }

  function debounceFit() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(doFit, 140);
  }

  function historyLoad() {
    try {
      var raw = JSON.parse(localStorage.getItem(HIST_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter(function (x) { return typeof x === 'string' && x; }) : [];
    } catch (e) { return []; }
  }
  function historySave(items) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(items.slice(0, 500))); } catch (e) {}
  }
  function remember(cmd) {
    if (!cmd) return;
    var items = historyLoad().filter(function (x) { return x !== cmd; });
    items.unshift(cmd);
    historySave(items);
  }
  function historyPrev() {
    var items = historyLoad();
    if (!items.length) return;
    if (historyIndex < 0) { historyDraft = $('cmd').value; historyIndex = 0; }
    else historyIndex = Math.min(items.length - 1, historyIndex + 1);
    $('cmd').value = items[historyIndex];
    $('cmd').setSelectionRange($('cmd').value.length, $('cmd').value.length);
  }
  function historyNext() {
    var items = historyLoad();
    if (historyIndex < 0) return;
    historyIndex -= 1;
    $('cmd').value = historyIndex < 0 ? historyDraft : items[historyIndex];
    $('cmd').setSelectionRange($('cmd').value.length, $('cmd').value.length);
  }

  function openHistory() {
    $('snippets-pop').classList.add('hidden');
    $('history-pop').classList.remove('hidden');
    $('history-search').value = '';
    renderHistory('');
    $('history-search').focus();
  }
  function renderHistory(q) {
    var box = $('history-list');
    var items = historyLoad().filter(function (x) { return !q || x.toLowerCase().indexOf(q.toLowerCase()) >= 0; });
    box.innerHTML = '';
    if (!items.length) { box.innerHTML = '<div class="empty">暂无历史</div>'; return; }
    items.slice(0, 200).forEach(function (cmd) {
      var el = document.createElement('div');
      el.className = 'item';
      el.textContent = cmd;
      el.addEventListener('click', function () {
        $('cmd').value = cmd;
        $('history-pop').classList.add('hidden');
        $('cmd').focus();
      });
      box.appendChild(el);
    });
  }

  function defaultSnippets() {
    return [
      { name: '磁盘', cmd: 'df -h' },
      { name: '内存', cmd: 'free -h' },
      { name: '负载', cmd: 'uptime' },
      { name: '网络', cmd: 'ip addr' },
      { name: '服务状态', cmd: 'systemctl status nginx --no-pager' },
      { name: '系统日志', cmd: 'journalctl -n 80 --no-pager' },
      { name: 'Docker', cmd: 'docker ps -a' },
      { name: '重启', cmd: 'reboot' }
    ];
  }
  function snippetsLoad() {
    try {
      var raw = JSON.parse(localStorage.getItem(SNIP_KEY) || 'null');
      if (Array.isArray(raw) && raw.length) return raw;
    } catch (e) {}
    return defaultSnippets();
  }
  function snippetsSave(items) {
    try { localStorage.setItem(SNIP_KEY, JSON.stringify(items)); } catch (e) {}
  }
  function openSnippets() {
    $('history-pop').classList.add('hidden');
    $('snippets-pop').classList.remove('hidden');
    renderSnippets();
  }
  function renderSnippets() {
    var box = $('snippet-list');
    var items = snippetsLoad();
    box.innerHTML = '';
    items.forEach(function (item, idx) {
      var el = document.createElement('div');
      el.className = 'item';
      el.textContent = (item.name || '命令') + '  ' + (item.cmd || '');
      el.addEventListener('click', function () {
        $('snippets-pop').classList.add('hidden');
        var expanded = expandSnippet(item.cmd || '');
        if (expanded === null) return;
        $('cmd').value = expanded;
        $('cmd').focus();
        sendLine(expanded);
      });
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = '删';
      del.style.cssText = 'float:right;margin-left:8px;padding:2px 6px;font-size:11px;';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var arr = snippetsLoad().filter(function (_, i) { return i !== idx; });
        snippetsSave(arr);
        renderSnippets();
      });
      el.appendChild(del);
      box.appendChild(el);
    });
  }

  function isDangerous(cmd) {
    return DANGEROUS.some(function (re) { return re.test(cmd); });
  }

  function expandSnippet(text) {
    var re = /\{\{(\w+)\}\}/g;
    var out = String(text || '');
    var seen = {};
    var m;
    while ((m = re.exec(text))) {
      var name = m[1];
      if (seen[name] !== undefined) continue;
      var value = prompt('参数 ' + name);
      if (value === null) return null;
      seen[name] = value;
      out = out.split('{{' + name + '}}').join(value);
    }
    return out;
  }

  function jumpField(dir) {
    var el = $('cmd');
    var value = el.value;
    var pos = el.selectionStart || 0;
    var target = pos;
    if (dir < 0) {
      var left = value.slice(0, pos).replace(/\s+$/, '');
      var idx = left.lastIndexOf(' ');
      target = idx < 0 ? 0 : idx + 1;
    } else {
      var rest = value.slice(pos);
      var mm = rest.match(/^\s*\S+/);
      target = pos + (mm ? mm[0].length : 0);
    }
    el.setSelectionRange(target, target);
  }

  function showModal(title, desc, cmd, okText, onOk) {
    $('modal-title').textContent = title;
    $('modal-desc').textContent = desc || '';
    $('modal-cmd').textContent = cmd || '';
    $('modal-ok').textContent = okText || '确认执行';
    modalOk = onOk;
    $('modal').classList.remove('hidden');
    $('modal-ok').focus();
  }
  function closeModal() {
    $('modal').classList.add('hidden');
    modalOk = null;
  }

  function sendMultiline(cmd) {
    var lines = cmd.split(/\r?\n/).filter(function (x) { return x.trim() !== ''; });
    if (!lines.length) return false;
    var i = 0;
    var targetSocket = socket;
    var tick = function () {
      if (i >= lines.length) return;
      var line = lines[i];
      if (line.trim() && !/^\s*#/.test(line)) {
        if (socket !== targetSocket || !sendBinary(new TextEncoder().encode(line + '\r'))) {
          $('cmd').value = lines.slice(i).join('\n');
          toast('批量发送已暂停，未发送的命令已保留');
          return false;
        }
        remember(line);
      }
      i += 1;
      setTimeout(tick, 80);
      return true;
    };
    return tick();
  }

  function doSend(cmd) {
    if (!cmd || !cmd.trim()) return;
    if (/\r?\n/.test(cmd)) {
      if (!confirm('检测到 ' + cmd.split(/\r?\n/).filter(Boolean).length + ' 行命令，将逐行执行，是否继续？')) return;
      if (!sendMultiline(cmd)) return;
    } else {
      if (!sendBinary(new TextEncoder().encode(cmd + '\r'))) return;
      remember(cmd);
    }
    $('cmd').value = '';
    $('cmd').style.height = '38px';
    $('cmd').focus();
  }

  function sendLine(cmd) {
    if (!cmd || !cmd.trim()) return;
    if (isDangerous(cmd)) {
      showModal(
        '危险命令确认',
        '目标节点：' + (cfg.nodeName || NODE_ID) + '。该命令可能造成数据丢失或服务中断，请确认。',
        cmd,
        '仍要执行',
        function () { closeModal(); doSend(cmd); }
      );
      return;
    }
    doSend(cmd);
  }

  function complete() {
    var value = $('cmd').value;
    if (!value) return;
    var m = value.match(/(\S+)$/);
    if (!m) return;
    var token = m[1];
    var pool = historyLoad().concat(snippetsLoad().map(function (s) { return s.cmd || ''; }));
    var set = {};
    pool.forEach(function (s) {
      if (s && s.toLowerCase().indexOf(token.toLowerCase()) === 0) set[s] = 1;
    });
    var candidates = Object.keys(set).sort();
    if (!candidates.length) {
      sendBinary(new TextEncoder().encode('\t'));
      return;
    }
    var pick = candidates[0];
    $('cmd').value = value.slice(0, value.length - token.length) + pick;
  }

  function keySequence(name) {
    var map = {
      esc: '\x1b', tab: '\t', up: '\x1b[A', down: '\x1b[B',
      right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F',
      pgup: '\x1b[5~', pgdn: '\x1b[6~',
      'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-l': '\x0c'
    };
    return map[name] || '';
  }

  function bindUI() {
    var more = document.querySelector('.terminal-more');
    // 菜单内完成操作、点击外部或键盘移出菜单时统一收起。
    more.addEventListener('click', function (e) {
      if (e.target.closest('button')) more.open = false;
    });
    document.addEventListener('pointerdown', function (e) {
      if (!more.contains(e.target)) more.open = false;
    });
    document.addEventListener('focusin', function (e) {
      if (!more.contains(e.target)) more.open = false;
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && more.open) { more.open = false; more.querySelector('summary').focus(); }
    });
    var selectingOutput = false;
    $('term').addEventListener('pointerdown', function (e) {
      selectingOutput = e.pointerType === 'mouse' && e.button === 0;
    });
    // xterm 在 document 的 mouseup 中完成选区；随后同步复制，保留用户操作资格。
    window.addEventListener('mouseup', function (e) {
      if (!selectingOutput || e.button !== 0) return;
      selectingOutput = false;
      copyTerminalSelection();
    });
    document.addEventListener('pointercancel', function () { selectingOutput = false; });
    window.addEventListener('blur', function () { selectingOutput = false; });
    $('btn-send').addEventListener('click', function () { sendLine($('cmd').value); });
    $('btn-history').addEventListener('click', openHistory);
    $('btn-snippets').addEventListener('click', openSnippets);
    $('btn-history-clear').addEventListener('click', function () {
      historySave([]);
      renderHistory($('history-search').value);
    });
    $('history-search').addEventListener('input', function (e) { renderHistory(e.target.value); });
    $('btn-snippet-add').addEventListener('click', function () {
      var name = prompt('快捷命令名称');
      if (!name) return;
      var cmd = prompt('命令内容');
      if (!cmd) return;
      var items = snippetsLoad();
      items.push({ name: name, cmd: cmd });
      snippetsSave(items);
      renderSnippets();
    });

    $('modal-cancel').addEventListener('click', closeModal);
    $('modal-ok').addEventListener('click', function () {
      var fn = modalOk;
      closeModal();
      if (fn) fn();
    });
    $('modal').addEventListener('click', function (e) {
      if (e.target === $('modal')) closeModal();
    });

    $('btn-reconnect').addEventListener('click', function () {
      clearReconnectSchedule();
      if (sessionId) reattach(); else startSession();
    });
    $('btn-copy-output').addEventListener('click', showOutput);
    $('btn-output-refresh').addEventListener('click', showOutput);
    $('btn-output-all').addEventListener('click', function () { copyOutput(false); });
    $('btn-output-selection').addEventListener('click', function () { copyOutput(true); });
    $('btn-output-close').addEventListener('click', function () {
      $('output-modal').classList.add('hidden');
      $('btn-copy-output').focus();
    });
    $('btn-banner-retry').addEventListener('click', function () {
      clearReconnectSchedule();
      if (sessionId) reattach(); else startSession();
    });
    $('btn-clear').addEventListener('click', function () { try { term.clear(); } catch (e) {} });
    $('btn-search').addEventListener('click', function () {
      var q = prompt('搜索终端内容');
      if (q && searchAddon) searchAddon.findNext(q);
    });
    $('btn-font-dec').addEventListener('click', function () {
      term.options.fontSize = Math.max(10, (term.options.fontSize || 14) - 1);
      doFit();
    });
    $('btn-font-inc').addEventListener('click', function () {
      term.options.fontSize = Math.min(28, (term.options.fontSize || 14) + 1);
      doFit();
    });
    $('btn-close').addEventListener('click', function () {
      intentionalClose = true;
      releaseSession();
      if (socket) { try { socket.close(); } catch (e) {} }
      // 由后台新标签页打开时直接关掉标签页；否则退回后台。
      try { window.close(); } catch (e) {}
      setTimeout(function () { location.href = ADMIN_PATH; }, 150);
    });

    var cmd = $('cmd');
    cmd.addEventListener('input', function () {
      cmd.style.height = 'auto';
      cmd.style.height = Math.min(150, Math.max(38, cmd.scrollHeight)) + 'px';
    });
    cmd.addEventListener('keydown', function (e) {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendLine(cmd.value);
        return;
      }
      if (e.key === 'Enter' && e.ctrlKey) {
        e.preventDefault();
        sendLine(cmd.value);
        return;
      }
      if (e.key === 'ArrowUp' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        historyPrev();
        return;
      }
      if (e.key === 'ArrowDown' && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        historyNext();
        return;
      }
      if (e.key === 'ArrowUp' && e.altKey) {
        e.preventDefault();
        openHistory();
        return;
      }
      if (e.key === 'ArrowLeft' && e.altKey) {
        e.preventDefault();
        jumpField(-1);
        return;
      }
      if (e.key === 'ArrowRight' && e.altKey) {
        e.preventDefault();
        jumpField(1);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        complete();
        return;
      }
      if (e.key === 'Escape') {
        $('history-pop').classList.add('hidden');
        $('snippets-pop').classList.add('hidden');
        closeModal();
      }
    });

    document.addEventListener('keydown', function (e) {
      if (!$('output-modal').classList.contains('hidden')) return;
      if (e.key === 'Control') {
        if (ctrlArmed) {
          ctrlArmed = false;
          if (ctrlTimer) { clearTimeout(ctrlTimer); ctrlTimer = null; }
          term.focus();
        } else {
          ctrlArmed = true;
          ctrlTimer = setTimeout(function () { ctrlArmed = false; }, 420);
        }
      }
    });

    $('keybar').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-key]');
      if (!btn) return;
      var key = btn.getAttribute('data-key');
      if (key === 'ctrl') { btn.classList.toggle('sticky'); return; }
      var seq = keySequence(key);
      if (seq) queueInput(seq);
      term.focus();
    });

    document.addEventListener('click', function (e) {
      if (!e.target.closest('#history-pop') && !e.target.closest('#btn-history')) {
        $('history-pop').classList.add('hidden');
      }
      if (!e.target.closest('#snippets-pop') && !e.target.closest('#btn-snippets')) {
        $('snippets-pop').classList.add('hidden');
      }
    });

    // 键盘改变可视区域时，整个工作区跟随可视窗口，不让输入框独自把页面推离。
    var resizeViewport = function () {
      var viewport = window.visualViewport;
      var height = viewport ? viewport.height : window.innerHeight;
      var top = viewport ? viewport.offsetTop : 0;
      document.documentElement.style.setProperty('--visible-height', height + 'px');
      document.documentElement.style.setProperty('--visible-top', top + 'px');
      $('app').style.height = height + 'px';
      $('app').classList.toggle('keyboard-open', height < window.innerHeight * 0.78);
      debounceFit();
    };
    window.addEventListener('resize', resizeViewport);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', resizeViewport);
      window.visualViewport.addEventListener('scroll', resizeViewport);
    }
    resizeViewport();
    if (window.ResizeObserver) new ResizeObserver(debounceFit).observe($('term'));

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && socket && socket.readyState > 1) reattach();
    });

    window.addEventListener('pageshow', function (e) {
      if (e && e.persisted && socket && socket.readyState > 1) reattach();
    });

    // 页面真正被关闭/离开时立即释放会话；进入 bfcache（切后台/前进后退）不动它。
    window.addEventListener('pagehide', function (e) {
      if (e && e.persisted) return;
      releaseSession();
    });
  }

  function boot() {
    if (!window.Terminal) {
      setStatus('offline', 'xterm 资源加载失败');
      toast('终端资源加载失败，请刷新页面；仍失败时检查本站静态资源请求');
      return;
    }
    // 管理员正在操作终端时，也把指标频率保持在 admin 档（5s）。
    (function presence() {
      var pws = null, phb = null, stopped = false;
      function connect() {
        if (stopped) return;
        fetch('/api/presence/ticket', { method: 'POST', credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (!d || !d.ticket) return;
            var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            pws = new WebSocket(proto + '//' + location.host + '/api/presence/ws?ticket=' + encodeURIComponent(d.ticket));
            pws.onopen = function () {
              clearInterval(phb);
              phb = setInterval(function () { if (pws && pws.readyState === 1) pws.send('ping'); }, 25000);
            };
            pws.onclose = function () { clearInterval(phb); if (!stopped) setTimeout(connect, 5000); };
            pws.onerror = function () { try { pws.close(); } catch (e) {} };
          }).catch(function () { setTimeout(connect, 5000); });
      }
      document.addEventListener('visibilitychange', function () {
        if (pws && pws.readyState === 1) pws.send(JSON.stringify({ type: 'view', visible: !document.hidden }));
      });
      window.addEventListener('pagehide', function () { stopped = true; if (pws) { try { pws.close(); } catch (e) {} } });
      connect();
    })();
    term = new window.Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 14,
      fontFamily: '"JetBrains Mono", Consolas, "Courier New", monospace',
      allowProposedApi: true,
      theme: {
        background: '#101b2b', foreground: '#e2eaf5', cursor: '#91b8ff',
        selectionBackground: 'rgba(56,189,248,.35)',
        black: '#0f172a', red: '#f87171', green: '#34d399', yellow: '#fbbf24',
        blue: '#60a5fa', magenta: '#c084fc', cyan: '#22d3ee', white: '#e2e8f0',
        brightBlack: '#475569', brightRed: '#fca5a5', brightGreen: '#6ee7b7',
        brightYellow: '#fde68a', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9', brightWhite: '#f8fafc'
      }
    });
    if (window.FitAddon && window.FitAddon.FitAddon) {
      fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
    }
    if (window.WebLinksAddon && window.WebLinksAddon.WebLinksAddon) {
      term.loadAddon(new window.WebLinksAddon.WebLinksAddon(function (event, url) {
        event.preventDefault();
        if (!term.getSelection()) copyLink(url);
      }));
    }
    if (window.SearchAddon && window.SearchAddon.SearchAddon) {
      searchAddon = new window.SearchAddon.SearchAddon();
      term.loadAddon(searchAddon);
    }
    if (window.Unicode11Addon && window.Unicode11Addon.Unicode11Addon) {
      try {
        term.loadAddon(new window.Unicode11Addon.Unicode11Addon());
        term.unicode.activeVersion = '11';
      } catch (e) {}
    }

    term.open($('term'));
    doFit();
    term.onData(function (data) { queueInput(data); });

    term.attachCustomKeyEventHandler(function (e) {
      if (e.type !== 'keydown') return true;
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
        var sel = term.getSelection();
        showOutput();
        if (sel) { $('output-text').value = sel; copyOutput(false); }
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') {
        navigator.clipboard.readText().then(function (text) { queueInput(text); }).catch(function () {});
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyK') { term.clear(); return false; }
      if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
        var q = prompt('搜索终端内容');
        if (q && searchAddon) searchAddon.findNext(q);
        return false;
      }
      return true;
    });

    bindUI();
    startSession();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
`;
