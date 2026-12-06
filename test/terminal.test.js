import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

// 模拟持久存储和 hibernation 重建；不依赖线上 Cloudflare 或真实计时。
const source = readFileSync(new URL('../src/terminal.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/, 'class DurableObject {}\n')
  .replaceAll('export class ', 'class ') + '\nglobalThis.units = { AgentHub, TerminalRoom };';

class Socket {
  readyState = 1;
  sent = [];
  attachment = {};
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
}

class Storage {
  constructor(data = new Map()) { this.data = data; }
  async get(key) { return structuredClone(this.data.get(key)); }
  async put(key, value) {
    const pairs = typeof key === 'string' ? [[key, value]] : Object.entries(key);
    for (const [name, item] of pairs) {
      if (item?.byteLength > 128 * 1024) throw new Error('单值超限');
      this.data.set(name, structuredClone(item));
    }
  }
  async delete(keys) { for (const key of [keys].flat()) this.data.delete(key); }
  async list({ prefix }) { return new Map([...this.data].filter(([k]) => k.startsWith(prefix)).sort()); }
  async setAlarm(time) { this.alarm = time; }
  async deleteAll() { this.data.clear(); }
  async transaction(callback) {
    const staged = new Storage(structuredClone(this.data));
    await callback(staged);
    this.data = staged.data;
  }
}

function harness(storage = new Storage()) {
  let now = 1_000_000;
  const timers = new Map();
  const sockets = new Map();
  const kills = [];
  const ctx = {
    storage, blocked: Promise.resolve(),
    blockConcurrencyWhile(fn) { this.blocked = this.blocked.then(fn); return this.blocked; },
    getWebSockets(tag) { return [...sockets].filter(([, tags]) => tags.includes(tag)).map(([ws]) => ws); },
    getTags(ws) { return sockets.get(ws) || []; },
    acceptWebSocket(ws, tags) { sockets.set(ws, tags); },
  };
  const env = {
    DB: { prepare: () => ({ bind() { return this; }, async run() {} }) },
    AGENT_HUB: { idFromName: (id) => id, get: () => ({ fetch: async (_url, init) => { kills.push(JSON.parse(init.body)); } }) },
  };
  const context = vm.createContext({
    console, Uint8Array, ArrayBuffer, DataView, atob, URL, crypto: { randomUUID },
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, ms) { const key = {}; timers.set(key, { fn, ms }); return key; },
    clearTimeout(key) { timers.delete(key); },
    WebSocketPair: class { constructor() { this[0] = new Socket(); this[1] = new Socket(); } },
    Response: class {
      constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.ok = this.status < 300; }
      async json() { return JSON.parse(this.body); }
    },
  });
  vm.runInContext(source, context);
  const socket = (role) => {
    const ws = new Socket();
    ws.serializeAttachment({ lastSeen: now });
    ctx.acceptWebSocket(ws, [role]);
    return ws;
  };
  return { ...context.units, ctx, env, socket, timers, kills, advance(ms) { now += ms; } };
}

async function roomHarness(storage) {
  const h = harness(storage);
  h.room = new h.TerminalRoom(h.ctx, h.env);
  await h.ctx.blocked;
  if (!h.room.meta) await h.room.init(new Request('https://room/init', {
    method: 'POST', body: JSON.stringify({ session: 'sid', node: 'node', audit: false }),
  }));
  return h;
}

test('逐帧提交输出编号：未满 64 帧也能在 DO 重建后继续输入回显', async () => {
  const h = await roomHarness();
  const browser = h.socket('browser');
  browser.send = (frame) => {
    assert.equal(h.ctx.storage.data.get('seq'), new DataView(frame.buffer).getUint32(0));
    browser.sent.push(frame);
  };
  await Promise.all([h.room.pushOutput(new Uint8Array([65])), h.room.pushOutput(new Uint8Array([66]))]);
  const rebuilt = await roomHarness(h.ctx.storage);
  const next = rebuilt.socket('browser');
  await rebuilt.room.pushOutput(new Uint8Array([67]));
  assert.equal(new DataView(next.sent[0].buffer).getUint32(0), 3);
  rebuilt.room.replay(1);
  assert.deepEqual(next.sent.slice(1).map((frame) => new DataView(frame.buffer).getUint32(0)), [2, 3]);
});

test('回放缓冲分块存储并裁剪到 256KiB，避免单值超限', async () => {
  const h = await roomHarness();
  for (let i = 0; i < 6; i++) await h.room.pushOutput(new Uint8Array(65536));
  assert.equal(h.room.ring.length, 4);
  const restored = await roomHarness(h.ctx.storage);
  assert.deepEqual(Array.from(restored.room.ring, (x) => x.seq), [3, 4, 5, 6]);
  const browser = restored.socket('browser');
  restored.room.replay(1);
  assert.equal(JSON.parse(browser.sent[0]).type, 'reset');
});

test('迁移旧 ring 且拒绝过大的 ack 跳过后续回显', async () => {
  const storage = new Storage(new Map([['seq', 0], ['ring', [{ seq: 8, data: 'WA==' }]]]));
  const h = await roomHarness(storage);
  assert.equal(h.room.seq, 8);
  assert.equal(storage.data.has('ring'), false);
  const browser = h.socket('browser');
  h.room.replay(100);
  assert.equal(JSON.parse(browser.sent[0]).type, 'reset');
  assert.equal(new DataView(browser.sent[1].buffer).getUint32(0), 8);
});

test('Agent 缺失不静默吞输入，普通 pong 明确返回 agent=false', async () => {
  const h = await roomHarness();
  const browser = h.socket('browser');
  await h.room.webSocketMessage(browser, new Uint8Array([13]).buffer);
  assert.equal(JSON.parse(browser.sent[0]).type, 'abort');
  assert.equal(h.room.meta.bytesIn, 0);
  await h.room.onBrowserControl({ type: 'ping' });
  assert.equal(JSON.parse(browser.sent[1]).agent, false);
});

test('只有当前 Agent 转发输入，旧 socket 的消息和关闭不影响新连接', async () => {
  const h = await roomHarness();
  const browser = h.socket('browser');
  const old = h.socket('agent');
  old.close();
  const current = h.socket('agent');
  await h.room.webSocketMessage(old, JSON.stringify({ type: 'terminate' }));
  await h.room.webSocketClose(old);
  assert.equal(h.room.closed, false);
  await h.room.webSocketMessage(browser, new Uint8Array([65, 13]).buffer);
  assert.equal(current.sent[0].byteLength, 2);
  assert.equal(h.room.meta.bytesIn, 2);
});

test('独立 Agent 心跳刷新存活时间，不刷新空闲计时；resize 持久保存', async () => {
  const h = await roomHarness();
  const agent = h.socket('agent');
  const activity = h.room.meta.lastActivity;
  h.advance(55000);
  await h.room.webSocketMessage(agent, JSON.stringify({ type: 'ping' }));
  h.advance(55000);
  assert.equal(h.room.agentSocket(), agent);
  assert.equal(h.room.meta.lastActivity, activity);
  await h.room.onBrowserControl({ type: 'resize', cols: 132, rows: 40 });
  assert.equal((await h.ctx.storage.get('meta')).cols, 132);
});

test('从未连上 Agent 的会话也按保留期回收，并通过控制通道回收 PTY', async () => {
  const h = await roomHarness();
  const browser = h.socket('browser');
  h.advance(301000);
  await h.room.alarm();
  assert.equal(h.room.closed, true);
  assert.equal(JSON.parse(browser.sent[0]).reason, 'agent_absent_timeout');
  assert.deepEqual(h.kills, [{ session_id: 'sid' }]);
});

test('只有心跳的会话仍会到达空闲上限，避免 PTY 永久占用', async () => {
  const h = await roomHarness();
  h.socket('browser');
  const agent = h.socket('agent');
  h.advance(31 * 60000);
  await h.room.webSocketMessage(agent, JSON.stringify({ type: 'ping' }));
  await h.room.alarm();
  assert.equal(h.room.closed, true);
});

test('term.open 必须确认；12 秒超时返回失败而非假成功', async () => {
  const h = harness();
  const hub = new h.AgentHub(h.ctx, h.env);
  h.socket('agent');
  const result = hub.open(new Request('https://hub/open', { method: 'POST', body: JSON.stringify({ session_id: 'sid' }) }));
  await new Promise(setImmediate);
  const timer = [...h.timers.values()].find((x) => x.ms === 12000);
  assert.ok(timer);
  timer.fn();
  const response = await result;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'agent_timeout');
});

test('控制断线后短暂保留待确认请求，新 Agent 恢复后迁移并重新确认', async () => {
  const h = harness();
  const hub = new h.AgentHub(h.ctx, h.env);
  const agent = h.socket('agent');
  const first = hub.requestOpen(agent, 'sid', {});
  const firstId = JSON.parse(agent.sent[0]).request_id;
  const second = hub.requestOpen(agent, 'sid', {});
  assert.equal((await first).ok, false);
  await hub.webSocketMessage(agent, JSON.stringify({ type: 'term.opened', session_id: 'sid', ok: true, request_id: firstId }));
  assert.equal(hub.pending.size, 1);
  agent.close();
  await hub.webSocketClose(agent);
  assert.equal(hub.pending.size, 1);
  const replacement = h.socket('agent');
  await hub.webSocketMessage(replacement, JSON.stringify({ type: 'ready', node_id: 'node', version: 'test', instance: 'new' }));
  const migrated = JSON.parse(replacement.sent.at(-1));
  assert.equal(migrated.type, 'term.open');
  assert.notEqual(migrated.request_id, JSON.parse(agent.sent[1]).request_id);
  await hub.webSocketMessage(replacement, JSON.stringify({ type: 'term.opened', session_id: 'sid', ok: true, request_id: JSON.parse(agent.sent[1]).request_id }));
  assert.equal(hub.pending.size, 1);
  await hub.webSocketMessage(replacement, JSON.stringify({ type: 'term.opened', session_id: 'sid', ok: true, request_id: migrated.request_id }));
  assert.equal((await second).ok, true);
  assert.equal(hub.pending.size, 0);
});

test('控制断线且没有替代 Agent 时，恢复窗口到期后才失败', async () => {
  const h = harness();
  const hub = new h.AgentHub(h.ctx, h.env);
  const agent = h.socket('agent');
  const pending = hub.requestOpen(agent, 'sid', {});
  await hub.webSocketClose(agent);
  const timer = [...h.timers.values()].find((x) => x.ms === 3000);
  assert.ok(timer);
  timer.fn();
  assert.equal((await pending).reason, 'agent_disconnected');
  assert.equal(hub.pending.size, 0);
});

test('JSON 控制心跳有回执，term.opened 校验 request_id 后才完成', async () => {
  const h = harness();
  const hub = new h.AgentHub(h.ctx, h.env);
  const agent = h.socket('agent');
  const ack = hub.requestOpen(agent, 'sid', { resume: true, expected_instance: 'boot-id' });
  const open = JSON.parse(agent.sent[0]);
  assert.equal(open.resume, true);
  assert.equal(open.expected_instance, 'boot-id');
  h.advance(55000);
  await hub.webSocketMessage(agent, JSON.stringify({ type: 'ping' }));
  assert.equal(JSON.parse(agent.sent[1]).type, 'pong');
  h.advance(55000);
  assert.equal(hub.agentSocket(), agent);
  await hub.webSocketMessage(agent, JSON.stringify({ type: 'term.opened', session_id: 'sid', ok: true, request_id: open.request_id }));
  assert.equal((await ack).ok, true);
});
