import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { TERMINAL_CLIENT_JS } from '../src/terminal-client.js';

function harness(fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ session_id: 'new', ws_url: 'wss://test/ws' }) })) {
  const elements = new Map();
  const timers = new Map();
  const sockets = [];
  let now = 100000;
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: '', textContent: '', style: {}, selectionStart: 0, selectionEnd: 0, focus() {},
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      classList: { add() {}, remove() {}, toggle() {} },
    });
    return elements.get(id);
  };
  const term = { cols: 80, rows: 24, resets: 0, writes: [], reset() { this.resets++; }, write(data) { this.writes.push(data); } };
  const context = vm.createContext({
    window: {}, navigator: {}, document: { readyState: 'loading', getElementById: element, addEventListener() {} },
    location: { href: 'https://test/terminal' }, URL, TextEncoder, Uint8Array, DataView, AbortController,
    Date: class extends Date { static now() { return now; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    confirm: () => true, fetch: fetchImpl,
    setTimeout(fn, ms) { const key = {}; timers.set(key, { fn, ms }); return key; },
    clearTimeout(key) { timers.delete(key); },
    setInterval(fn, ms) { const key = {}; timers.set(key, { fn, ms, interval: true }); return key; },
    clearInterval(key) { timers.delete(key); },
    WebSocket: class {
      constructor(url) { this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); }
      send(data) { this.sent.push(data); }
      close() { this.readyState = 3; if (this.onclose) this.onclose(); }
    },
  });
  const exports = 'globalThis.api = { handleControl, handleFrame, attachSocket, assignSession, sendBinary, doSend, reattach, startSession, sendMultiline, outputSnapshot, copyOutput, showOutput, copyTerminalSelection, copyLink, requestSession,'
    + 'setup: function(t) { term = t; }, stop: function() { intentionalClose = true; },'
    + 'state: function() { return { sessionId, lastAck, terminalReady, connecting, intentionalClose, reconnectTimer, reconnectCountdownTimer, reconnectReason }; } };';
  vm.runInContext(TERMINAL_CLIENT_JS.replace("  if (document.readyState === 'loading')", exports + "\n  if (document.readyState === 'loading')"), context);
  const api = context.api;
  api.setup(term);
  const fire = (ms) => {
    const entry = [...timers].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, '计时器应存在：' + ms);
    if (!entry[1].interval) timers.delete(entry[0]);
    entry[1].fn();
  };
  const fireInterval = (ms) => {
    const entry = [...timers].find(([, timer]) => timer.ms === ms && timer.interval);
    assert.ok(entry, '间隔计时器应存在：' + ms);
    entry[1].fn();
  };
  const open = () => { const ws = sockets.at(-1); ws.readyState = 1; ws.onopen(); return ws; };
  return { api, term, element, timers, sockets, fire, fireInterval, open, context, advance(ms) { now += ms; } };
}

test('输出快照拼接软换行并保留缩进、中文和命令中的空格', () => {
  const h = harness();
  const rows = [['$ echo 中文 ', false], ['完整命令', true], ['  缩进内容  ', false], ['', false]];
  h.term.buffer = { active: { length: rows.length, getLine(i) {
    const row = rows[i];
    return row && { isWrapped: row[1], translateToString(trim) { return trim ? row[0].trimEnd() : row[0]; } };
  } } };
  assert.equal(h.api.outputSnapshot(), '$ echo 中文 完整命令\n  缩进内容');
});

test('复制选区只写入所选文字，空选区不误复制全部', async () => {
  const h = harness();
  const copied = [];
  h.context.navigator.clipboard = { async writeText(text) { copied.push(text); } };
  const field = h.element('output-text');
  field.value = '第一行\n第二行';
  field.setSelectionRange(4, 7);
  assert.equal(await h.api.copyOutput(true), true);
  assert.deepEqual(copied, ['第二行']);
  field.setSelectionRange(0, 0);
  assert.equal(await h.api.copyOutput(true), false);
  assert.equal(copied.length, 1);
});

test('剪贴板权限被拒绝时保留全文选区并明确提示原生复制', async () => {
  const h = harness();
  h.context.navigator.clipboard = { async writeText() { throw new Error('denied'); } };
  h.context.document.execCommand = () => false;
  const field = h.element('output-text');
  field.value = '$ uname -a\nLinux';
  assert.equal(await h.api.copyOutput(false), false);
  assert.equal(field.selectionStart, 0);
  assert.equal(field.selectionEnd, field.value.length);
  assert.match(h.element('output-status').textContent, /长按后选择系统/);
});

const settle = () => new Promise(setImmediate);
function frame(seq) { const data = new ArrayBuffer(5); new DataView(data).setUint32(0, seq); return data; }

test('abort 后普通 pong 不能把界面改回在线，也不能继续发送输入', () => {
  const h = harness();
  h.api.assignSession('old');
  h.api.attachSocket('wss://test/ws');
  const ws = h.open();
  h.api.handleControl({ type: 'ready' });
  h.api.handleControl({ type: 'abort' });
  h.api.handleControl({ type: 'pong' });
  assert.equal(h.api.state().terminalReady, false);
  assert.equal(h.api.sendBinary(new Uint8Array([13])), false);
  assert.equal(ws.sent.filter((x) => typeof x !== 'string').length, 0);
  assert.notEqual(h.element('dot').className, 'dot online');
});

test('Agent=false 的心跳触发恢复，浏览器 WS 在线不等于 PTY 就绪', () => {
  const h = harness();
  h.api.attachSocket('wss://test/ws');
  h.open();
  h.api.handleControl({ type: 'ready' });
  h.api.handleControl({ type: 'pong', agent: false });
  assert.equal(h.api.state().terminalReady, false);
  assert.ok(h.api.state().reconnectTimer);
});

test('重连提示每秒递减，到期只触发一次恢复', () => {
  const calls = [];
  const h = harness(async (url) => {
    calls.push(url);
    return { ok: false, status: 503, json: async () => ({ message: '终端组件仍未就绪', error: 'agent_timeout' }) };
  });
  h.api.assignSession('sid');
  h.api.handleControl({ type: 'abort', message: 'Agent 暂时断开' });
  const initial = h.element('banner-text').textContent;
  assert.match(initial, /Agent 暂时断开，\d+ 秒后重试/);
  h.advance(1000);
  h.fireInterval(1000);
  assert.match(h.element('banner-text').textContent, /Agent 暂时断开，\d+ 秒后重试/);
  assert.notEqual(h.element('banner-text').textContent, initial);
  const timeout = [...h.timers].find(([, timer]) => !timer.interval && timer.ms < 2000);
  assert.ok(timeout);
  h.advance(timeout[1].ms);
  timeout[1].fn();
  timeout[1].fn();
  return settle().then(() => assert.equal(calls.length, 1));
});

test('创建失败的具体原因保留在倒计时提示中', async () => {
  const h = harness(async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'agent_timeout', message: '终端组件响应超时' }),
  }));
  h.api.startSession();
  await settle();
  assert.match(h.element('banner-text').textContent, /终端组件响应超时，\d+ 秒后重试/);
});

test('新会话重置 ack，同一会话重连保留 ack，防止过滤新会话的全部回显', () => {
  const h = harness();
  h.api.assignSession('old');
  h.api.handleFrame(frame(90));
  h.api.assignSession('old');
  assert.equal(h.api.state().lastAck, 90);
  h.api.assignSession('new');
  assert.equal(h.api.state().lastAck, 0);
  h.api.handleFrame(frame(1));
  assert.equal(h.term.writes.length, 2);
});

test('发送背压或未就绪时保留命令；大输入按 16KiB 分块', () => {
  const h = harness();
  h.element('cmd').value = 'echo test';
  h.api.doSend('echo test');
  assert.equal(h.element('cmd').value, 'echo test');
  h.api.attachSocket('wss://test/ws');
  const ws = h.open();
  h.api.handleControl({ type: 'ready' });
  ws.bufferedAmount = 512 * 1024;
  h.api.doSend('echo test');
  assert.equal(h.element('cmd').value, 'echo test');
  ws.bufferedAmount = 0;
  assert.equal(h.api.sendBinary(new Uint8Array(40000)), true);
  assert.deepEqual(ws.sent.filter((x) => typeof x !== 'string').map((x) => x.byteLength), [16384, 16384, 7232]);
});

test('WebSocket 握手卡住时也有就绪超时，随后重新连接', () => {
  const h = harness();
  h.api.assignSession('sid');
  h.api.attachSocket('wss://test/ws');
  h.fire(20000);
  assert.equal(h.sockets[0].readyState, 3);
  assert.ok(h.api.state().reconnectTimer);
});

test('接入新 socket 后旧连接的迟到消息和关闭事件不影响新连接', () => {
  const h = harness();
  h.api.attachSocket('wss://test/old');
  const old = h.open();
  const lateMessage = old.onmessage;
  const lateClose = old.onclose;
  h.api.attachSocket('wss://test/new');
  h.open();
  h.api.handleControl({ type: 'ready' });
  lateMessage({ data: JSON.stringify({ type: 'abort' }) });
  lateClose();
  assert.equal(h.api.state().terminalReady, true);
});

test('心跳长期无回复时主动断开，不保持假在线', () => {
  const h = harness();
  h.api.assignSession('sid');
  h.api.attachSocket('wss://test/ws');
  const ws = h.open();
  h.api.handleControl({ type: 'ready' });
  h.advance(46000);
  h.fire(15000);
  assert.equal(ws.readyState, 3);
  assert.equal(h.api.state().terminalReady, false);
});

test('Agent 重启导致原 PTY 丢失时新建会话，并清空旧 ack', async () => {
  const calls = [];
  const h = harness(async (url) => {
    calls.push(url);
    return url.endsWith('reattach')
      ? { ok: false, status: 410, json: async () => ({ error: 'session_lost' }) }
      : { ok: true, status: 200, json: async () => ({ session_id: 'new', ws_url: 'wss://test/ws' }) };
  });
  h.api.assignSession('old');
  h.api.handleFrame(frame(100));
  h.api.reattach();
  await settle();
  assert.equal(h.api.state().sessionId, 'new');
  assert.equal(h.api.state().lastAck, 0);
  assert.deepEqual(calls, ['/api/term/reattach', '/api/term/session']);
});

test('恢复请求进行中关闭会话，迟到响应不能重新打开终端', async () => {
  let resolve;
  const h = harness(() => new Promise((done) => { resolve = done; }));
  h.api.assignSession('sid');
  h.api.reattach();
  h.api.reattach();
  h.api.handleControl({ type: 'terminate' });
  resolve({ ok: true, status: 200, json: async () => ({ ws_url: 'wss://test/ws' }) });
  await settle();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.api.state().intentionalClose, true);
});

test('创建请求期间关闭页面意图已生效时，清理迟到创建的会话', async () => {
  let resolve;
  const calls = [];
  const h = harness((url) => {
    calls.push(url);
    if (url.endsWith('/close')) return Promise.resolve({ ok: true, json: async () => ({}) });
    return new Promise((done) => { resolve = done; });
  });
  h.api.startSession();
  h.api.stop();
  resolve({ ok: true, status: 200, json: async () => ({ session_id: 'late', ws_url: 'wss://test/ws' }) });
  await settle();
  assert.equal(h.sockets.length, 0);
  assert.deepEqual(calls, ['/api/term/session', '/api/term/close']);
});

test('批量命令遇到连接切换立即停止，将剩余命令保留在输入框', () => {
  const h = harness();
  h.api.attachSocket('wss://test/old');
  h.open();
  h.api.handleControl({ type: 'ready' });
  h.api.sendMultiline('echo one\necho two');
  h.api.attachSocket('wss://test/new');
  const next = h.open();
  h.api.handleControl({ type: 'ready' });
  h.fire(80);
  assert.equal(h.element('cmd').value, 'echo two');
  assert.equal(next.sent.filter((x) => typeof x !== 'string').length, 0);
});


test('终端空选区不复制，选区原文直接写入剪贴板且失败不改变选区', async () => {
  const h = harness(), copied = [];
  let selection = '';
  h.term.getSelection = () => selection;
  h.context.navigator.clipboard = { writeText(text) { copied.push(text); return Promise.resolve(); } };
  h.api.copyTerminalSelection();
  assert.deepEqual(copied, []);
  selection = '中文输出 https://sub.example/?token=AbC%2F%3D';
  h.api.copyTerminalSelection();
  assert.deepEqual(copied, [selection]);
  h.context.navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
  h.api.copyTerminalSelection();
  await new Promise(setImmediate);
  assert.match(h.element('toast').textContent, /Ctrl\+Shift\+C/);
  assert.equal(h.term.getSelection(), selection);
});

test('点击复制完整订阅链接同步调用剪贴板，拒绝时保留完整可选原文', async () => {
  const h = harness(); const seen = [];
  h.context.navigator.clipboard = { writeText(text) { seen.push(text); return Promise.resolve(); } };
  const url = 'https://sub.example/?token=AbC%3D';
  const result = h.api.copyLink(url);
  assert.deepEqual(seen, [url]);
  assert.equal(await result, true);
  h.context.navigator.clipboard.writeText = async () => { throw new Error('denied'); };
  assert.equal(await h.api.copyLink(url), false);
  assert.equal(h.element('output-text').value, url);
  assert.equal(h.element('output-text').selectionEnd, url.length);
});

test('会话接口普通文本401明确提示重新登录，不落入网络失败或自动重试', async () => {
  const h = harness(async () => ({ ok: false, status: 401, json: async () => { throw new Error('not json'); } }));
  h.api.startSession(); await settle();
  assert.match(h.element('banner-text').textContent, /登录已失效/);
  assert.equal(h.api.state().reconnectTimer, null);
  assert.match(h.element('login-again').href, /^\/login\?next=/);
});
