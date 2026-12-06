import { DurableObject } from 'cloudflare:workers';

const SESSION_RETENTION_MS = 5 * 60_000;
const MAX_SESSION_MS = 12 * 60 * 60_000;
const IDLE_MS = 30 * 60_000;
const RING_BYTES = 256 * 1024;
const HEARTBEAT_MS = 60_000;
const OPEN_TIMEOUT_MS = 12_000;
const OPEN_RECONNECT_GRACE_MS = 3_000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function fromB64(value) {
  const bin = atob(String(value || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class AgentHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    // session_id -> resolve(term.opened 回执)，用于把“会话真的开出来了”告诉 Worker。
    this.pending = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ws' || url.pathname === '/api/term/agent') return this.accept(request);
    if (url.pathname === '/open') return this.open(request);
    if (url.pathname === '/kill') {
      const body = await request.json();
      const ws = this.agentSocket();
      if (ws) ws.send(JSON.stringify({ type: 'term.kill', session_id: body.session_id }));
      return json({ delivered: !!ws });
    }
    if (url.pathname === '/status') return this.status();
    return json({ error: 'not found' }, 404);
  }

  async accept(request) {
    const nodeId = request.headers.get('X-Node-Id') || '';
    if (!nodeId) return json({ error: 'missing node' }, 400);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ nodeId, version: '', connectedAt: Date.now(), lastSeen: Date.now() });
    this.ctx.acceptWebSocket(server, ['agent']);
    server.send(JSON.stringify({ type: 'hello', server_time: Date.now(), features: ['term.v1'] }));
    return new Response(null, { status: 101, webSocket: client });
  }

  agentSocket() {
    return this.ctx.getWebSockets('agent').filter((ws) => {
      const a = ws.deserializeAttachment() || {};
      return ws.readyState === 1 && Date.now() - a.lastSeen < HEARTBEAT_MS;
    }).sort((a, b) => {
      const aa = a.deserializeAttachment() || {};
      const ba = b.deserializeAttachment() || {};
      return Number(ba.connectedAt || 0) - Number(aa.connectedAt || 0);
    })[0] || null;
  }

  async open(request) {
    let body = {};
    try { body = await request.json(); } catch {}
    if (!body.session_id) return json({ error: 'missing session' }, 400);
    const ws = this.agentSocket();
    if (!ws) return json({ online: false, opened: false, error: 'agent_offline' }, 409);
    const sessionId = String(body.session_id);
    const ack = await this.requestOpen(ws, sessionId, {
      cols: Number(body.cols) || 80,
      rows: Number(body.rows) || 24,
      resume: !!body.resume,
      expected_instance: String(body.expected_instance || ''),
    });
    if (!ack.ok) {
      return json({ online: true, opened: false, error: ack.reason || 'agent_error' }, 409);
    }
    return json({ online: true, opened: true, acked: true });
  }

  requestOpen(ws, sessionId, size) {
    const previous = this.pending.get(sessionId);
    if (previous) previous.finish({ ok: false, reason: 'agent_disconnected' });
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const entry = { ws, sessionId, size, requestId: '', finish: null, retryTimer: null };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (entry.retryTimer) clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
        this.pending.delete(sessionId);
        resolve(result);
      };
      entry.finish = finish;
      timer = setTimeout(() => finish({ ok: false, reason: 'agent_timeout' }), OPEN_TIMEOUT_MS);
      this.pending.set(sessionId, entry);
      this.sendOpen(entry, ws);
    });
  }

  sendOpen(entry, ws) {
    if (!entry || entry.finish === undefined || !this.pending.has(entry.sessionId)) return;
    entry.ws = ws;
    entry.requestId = crypto.randomUUID();
    try {
      ws.send(JSON.stringify({
        type: 'term.open',
        session_id: entry.sessionId,
        cols: entry.size.cols,
        rows: entry.size.rows,
        resume: entry.size.resume,
        expected_instance: entry.size.expected_instance,
        request_id: entry.requestId,
      }));
    } catch {
      entry.finish({ ok: false, reason: 'agent_send_failed' });
    }
  }

  recoverPending(ws) {
    for (const entry of this.pending.values()) {
      if (entry.ws !== ws) continue;
      const replacement = this.agentSocket();
      if (replacement && replacement !== ws) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
        this.sendOpen(entry, replacement);
        continue;
      }
      if (entry.retryTimer) continue;
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = null;
        if (!this.pending.has(entry.sessionId)) return;
        const current = this.agentSocket();
        if (current && current !== ws) this.sendOpen(entry, current);
        else entry.finish({ ok: false, reason: 'agent_disconnected' });
      }, OPEN_RECONNECT_GRACE_MS);
    }
  }

  async migratePending(ws) {
    for (const entry of this.pending.values()) {
      if (entry.ws === ws) continue;
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
      this.sendOpen(entry, ws);
    }
    for (const old of this.ctx.getWebSockets('agent')) {
      if (old === ws) continue;
      try { old.close(1000, 'replaced'); } catch {}
    }
  }

  async status() {
    const ws = this.agentSocket();
    const a = ws ? (ws.deserializeAttachment() || {}) : {};
    return json({ online: !!ws, node_id: a.nodeId || '', version: a.version || '', instance: a.instance || '', connected_at: a.connectedAt || 0 });
  }

  async webSocketMessage(ws, message) {
    if (message === 'ping') {
      const a = ws.deserializeAttachment() || {};
      a.lastSeen = Date.now();
      ws.serializeAttachment(a);
      try { ws.send('pong'); } catch {}
      return;
    }
    let data = null;
    try { data = JSON.parse(message); } catch {}
    if (!data) return;
    const attachment = ws.deserializeAttachment() || {};
    attachment.lastSeen = Date.now();
    ws.serializeAttachment(attachment);
    if (data.type === 'ping') {
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch {}
      return;
    }
    if (data.type === 'ready') {
      const a = ws.deserializeAttachment() || {};
      a.version = String(data.version || '').slice(0, 40);
      a.nodeId = String(data.node_id || a.nodeId || '');
      a.lastSeen = Date.now();
      a.instance = String(data.instance || '');
      ws.serializeAttachment(a);
      if (a.nodeId) {
        try {
          await this.env.DB.prepare('UPDATE servers SET term_version = ? WHERE id = ?')
            .bind(a.version, a.nodeId).run();
        } catch {}
      }
      if (this.agentSocket() === ws) await this.migratePending(ws);
      return;
    }
    if (data.type === 'term.opened') {
      const sid = String(data.session_id || '');
      const entry = sid ? this.pending.get(sid) : null;
      if (entry && entry.ws === ws && data.request_id === entry.requestId) {
        entry.finish({ ok: !!data.ok, reason: String(data.reason || 'agent_error') });
      }
      return;
    }
  }

  async webSocketClose(ws) {
    this.recoverPending(ws);
  }

  async webSocketError(ws) {
    this.recoverPending(ws);
    try { ws.close(1011, 'control_error'); } catch {}
  }
}

export class TerminalRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.meta = null;
    this.ring = [];
    this.seq = 0;
    this.lastAck = 0;
    this.closed = false;
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get('meta')) || null;
      this.seq = Number(await ctx.storage.get('seq')) || 0;
      this.lastAck = Number(await ctx.storage.get('lastAck')) || 0;
      const saved = await ctx.storage.get('ring');
      const chunks = await ctx.storage.list({ prefix: 'out:' });
      this.ring = [...chunks].map(([key, data]) => ({ seq: Number(key.slice(4)), data: new Uint8Array(data) }));
      // 兼容已有会话：一次迁移旧缓冲，之后每帧独立保存，避免超过单值大小限制。
      if (!this.ring.length && Array.isArray(saved)) {
        this.ring = saved
          .map((x) => ({ seq: Number(x.seq) || 0, data: fromB64(x.data) }))
          .filter((x) => x.seq > 0 && x.data.length);
      }
      this.seq = Math.max(this.seq, ...this.ring.map((x) => x.seq));
      if (saved) {
        await ctx.storage.transaction(async (tx) => {
          for (const item of this.ring) await tx.put(this.outputKey(item.seq), item.data);
          await tx.put('seq', this.seq);
          await tx.delete('ring');
        });
      }
    });
  }

  browserSocket() {
    return this.ctx.getWebSockets('browser').find((ws) => ws.readyState === 1) || null;
  }
  agentSocket() {
    return this.ctx.getWebSockets('agent').filter((ws) => {
      const a = ws.deserializeAttachment() || {};
      return ws.readyState === 1 && Date.now() - a.lastSeen < HEARTBEAT_MS;
    }).sort((a, b) => {
      const aa = a.deserializeAttachment() || {};
      const ba = b.deserializeAttachment() || {};
      return Number(ba.connectedAt || 0) - Number(aa.connectedAt || 0);
    })[0] || null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/init' && request.method === 'POST') return this.init(request);
    if (url.pathname === '/browser' || url.pathname === '/api/term/ws') return this.acceptBrowser(request);
    if (url.pathname === '/agent' || url.pathname === '/api/term/stream') return this.acceptAgent(request);
    if (url.pathname === '/state') return this.state();
    if (url.pathname === '/terminate' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch {}
      await this.terminate(body.reason || 'worker');
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }

  async init(request) {
    let body = {};
    try { body = await request.json(); } catch {}
    if (!body.session || !body.node) return json({ error: 'bad session' }, 400);
    if (this.meta) return json({ ok: true, existing: true });
    this.meta = {
      session: String(body.session),
      node: String(body.node),
      name: String(body.name || ''),
      createdAt: Date.now(),
      cols: Number(body.cols) || 80,
      rows: Number(body.rows) || 24,
      bytesIn: 0,
      bytesOut: 0,
      actor: String(body.actor || 'admin'),
      ip: String(body.ip || ''),
      ua: String(body.ua || ''),
      used: [],
      absentSince: Date.now(),
      agentAbsentSince: Date.now(),
      lastActivity: Date.now(),
    };
    await this.ctx.storage.put('meta', this.meta);
    // Worker 侧在创建会话时已经写入审计行（含并发配额校验），这里默认不重复写。
    if (body.audit !== false) {
      try {
        await this.env.DB.prepare(
          `INSERT INTO terminal_audit (id, node_id, actor, ip, ua, started_at, bytes_in, bytes_out, end_reason)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, '')`
        ).bind(this.meta.session, this.meta.node, this.meta.actor, this.meta.ip, this.meta.ua, this.meta.createdAt).run();
      } catch (e) {
        console.error('终端审计写入失败', e && e.message);
      }
    }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return json({ ok: true });
  }

  async state() {
    return json({
      meta: this.meta,
      seq: this.seq,
      last_ack: this.lastAck,
      browser: !!this.browserSocket(),
      agent: !!this.agentSocket(),
      closed: this.closed,
    });
  }

  async acceptBrowser(request) {
    if (!this.meta) return json({ error: 'session not found' }, 404);
    if (this.closed) return json({ error: 'session closed' }, 410);
    const nonce = request.headers.get('X-Nonce') || '';
    if (nonce) {
      if (Array.isArray(this.meta.used) && this.meta.used.includes(nonce)) {
        return json({ error: 'ticket reused' }, 401);
      }
      this.meta.used = [...(this.meta.used || []).slice(-20), nonce];
      await this.ctx.storage.put('meta', this.meta);
    }
    for (const ws of this.ctx.getWebSockets('browser')) {
      try { ws.close(1000, 'replaced'); } catch {}
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ role: 'browser', at: Date.now() });
    this.ctx.acceptWebSocket(server, ['browser']);
    this.meta.absentSince = 0;
    await this.ctx.storage.put('meta', this.meta);
    try {
      server.send(JSON.stringify({ type: 'assigned', session_id: this.meta.session }));
      if (this.agentSocket()) server.send(JSON.stringify({ type: 'ready', shell: this.meta.shell || '' }));
    } catch {}
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async acceptAgent(request) {
    if (!this.meta) return json({ error: 'session not found' }, 404);
    if (this.closed) return json({ error: 'session closed' }, 410);
    for (const ws of this.ctx.getWebSockets('agent')) {
      try { ws.close(1000, 'replaced'); } catch {}
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ role: 'agent', lastSeen: Date.now() });
    this.ctx.acceptWebSocket(server, ['agent']);
    const instance = request.headers.get('X-Agent-Instance') || '';
    if (instance) this.meta.agentInstance = instance;
    const browser = this.browserSocket();
    if (browser) {
      this.meta.absentSince = 0;
      await this.ctx.storage.put('meta', this.meta);
      try { browser.send(JSON.stringify({ type: 'ready', shell: this.meta.shell || '' })); } catch {}
    }
    this.meta.agentAbsentSince = 0;
    await this.ctx.storage.put('meta', this.meta);
    try { server.send(JSON.stringify({ type: 'ready' })); } catch {}
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (!this.meta || this.closed) return;
    const tags = this.ctx.getTags(ws);
    const isBrowser = tags.includes('browser');
    const isAgent = tags.includes('agent');
    // 被新连接替换的旧 socket 不再允许转发或结束新会话。
    if (isBrowser && ws !== this.browserSocket()) return;
    if (isAgent) {
      if (this.ctx.getWebSockets('agent').find((s) => s.readyState === 1) !== ws) return;
      const a = ws.deserializeAttachment() || {};
      a.lastSeen = Date.now();
      ws.serializeAttachment(a);
    }

    if (typeof message === 'string') {
      let data = null;
      try { data = JSON.parse(message); } catch {}
      if (!data) return;
      if (isBrowser) return this.onBrowserControl(data);
      if (isAgent) return this.onAgentControl(data);
      return;
    }

    const bytes = message instanceof ArrayBuffer ? new Uint8Array(message) : message;
    this.meta.lastActivity = Date.now();
    if (isBrowser) {
      const agent = this.agentSocket();
      if (agent) {
        this.meta.bytesIn = Number(this.meta.bytesIn || 0) + bytes.byteLength;
        try { agent.send(bytes); } catch { await this.markAgentAbsent(agent); }
        await this.ctx.storage.put('meta', this.meta);
      } else {
        const browser = this.browserSocket();
        if (browser) browser.send(JSON.stringify({ type: 'abort', reason: 'agent_unavailable', message: '终端暂不可用，本次输入未发送，请恢复后确认重试。' }));
      }
      return;
    }
    if (isAgent) {
      this.meta.bytesOut = Number(this.meta.bytesOut || 0) + bytes.byteLength;
      await this.pushOutput(bytes);
    }
  }

  async onBrowserControl(data) {
    if (data.type === 'resize') {
      this.meta.cols = Math.max(2, Math.min(500, Number(data.cols) || 80));
      this.meta.rows = Math.max(2, Math.min(300, Number(data.rows) || 24));
      const agent = this.agentSocket();
      if (agent) {
        try { agent.send(JSON.stringify({ type: 'resize', cols: this.meta.cols, rows: this.meta.rows })); } catch {}
      }
      await this.ctx.storage.put('meta', this.meta);
      return;
    }
    if (data.type === 'ack') {
      this.lastAck = Math.max(this.lastAck, Number(data.seq) || 0);
      return;
    }
    if (data.type === 'resume') {
      this.replay(Number(data.ack) || 0);
      return;
    }
    if (data.type === 'ping') {
      const agent = this.agentSocket();
      if (agent) {
        try { agent.send(JSON.stringify({ type: 'ping' })); } catch { await this.markAgentAbsent(agent); }
      }
      const browser = this.browserSocket();
      if (browser) { try { browser.send(JSON.stringify({ type: 'pong', agent: !!this.agentSocket(), ts: Date.now() })); } catch {} }
      return;
    }
    if (data.type === 'terminate') {
      await this.terminate('user');
    }
  }

  async onAgentControl(data) {
    if (data.type === 'terminate') {
      await this.terminate('agent_exit');
      return;
    }
    if (data.type === 'ping') {
      const agent = this.agentSocket();
      if (agent) { try { agent.send(JSON.stringify({ type: 'pong' })); } catch {} }
    }
  }

  outputKey(seq) {
    return 'out:' + String(seq).padStart(10, '0');
  }

  async pushOutput(bytes) {
    // 在存储提交后才发给浏览器；短暂阻止并发，保证编号、回放和发送顺序一致。
    return this.ctx.blockConcurrencyWhile(async () => {
      const seq = ++this.seq;
      const frame = new Uint8Array(4 + bytes.byteLength);
      new DataView(frame.buffer).setUint32(0, seq);
      frame.set(bytes, 4);

      const copy = new Uint8Array(bytes);
      this.ring.push({ seq, data: copy });
      const removed = [];
      let total = this.ring.reduce((sum, item) => sum + item.data.byteLength, 0);
      while (total > RING_BYTES && this.ring.length > 1) {
        const item = this.ring.shift();
        total -= item.data.byteLength;
        removed.push(this.outputKey(item.seq));
      }
      await this.ctx.storage.transaction(async (tx) => {
        await tx.put({ seq, meta: this.meta, [this.outputKey(seq)]: copy });
        if (removed.length) await tx.delete(removed);
      });

      const browser = this.browserSocket();
      if (browser) {
        try { browser.send(frame); } catch {
          await this.markBrowserAbsent();
        }
      } else if (!this.meta.absentSince) {
        await this.markBrowserAbsent();
      }
    });
  }

  replay(ack) {
    const browser = this.browserSocket();
    if (!browser) return;
    const first = this.ring.length ? this.ring[0].seq : 0;
    if (ack > this.seq || (ack > 0 && first > 0 && ack < first - 1)) {
      try { browser.send(JSON.stringify({ type: 'reset' })); } catch {}
      ack = 0;
    }
    for (const item of this.ring) {
      if (item.seq <= ack) continue;
      const frame = new Uint8Array(4 + item.data.byteLength);
      new DataView(frame.buffer).setUint32(0, item.seq);
      frame.set(item.data, 4);
      try { browser.send(frame); } catch { break; }
    }
  }

  async markBrowserAbsent() {
    if (!this.meta || this.closed) return;
    if (!this.meta.absentSince) {
      this.meta.absentSince = Date.now();
      try {
        await this.ctx.storage.put('meta', this.meta);
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      } catch {}
    }
  }

  async markAgentAbsent(ws) {
    try { ws.close(1011, 'agent_disconnected'); } catch {}
    if (!this.meta.agentAbsentSince) this.meta.agentAbsentSince = Date.now();
    await this.ctx.storage.put('meta', this.meta);
    const browser = this.browserSocket();
    if (browser) {
      try { browser.send(JSON.stringify({ type: 'abort', reason: 'agent_disconnected' })); } catch {}
    }
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  async webSocketClose(ws) {
    if (this.closed) return;
    const tags = this.ctx.getTags(ws);
    if (tags.includes('browser')) {
      // 如果旧浏览器 socket 关闭时已经有新 socket 顶替，不要把新连接标成 absent。
      const current = this.browserSocket();
      if (current && current !== ws) return;
      await this.markBrowserAbsent();
      return;
    }
    if (tags.includes('agent')) {
      const currentAgent = this.agentSocket();
      if (currentAgent && currentAgent !== ws) return;
      await this.markAgentAbsent(ws);
    }
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'socket_error'); } catch {}
    return this.webSocketClose(ws);
  }

  async terminate(reason) {
    if (this.closed) return;
    this.closed = true;
    const browser = this.browserSocket();
    const agent = this.agentSocket();
    for (const ws of [browser, agent]) {
      if (!ws) continue;
      try { ws.send(JSON.stringify({ type: 'terminate', reason })); } catch {}
      try { ws.close(1000, 'terminate'); } catch {}
    }
    if (this.meta) {
      // stream 已断开时仍通过控制连接回收 PTY；Agent 本地保留期限负责兜底。
      try {
        const hub = this.env.AGENT_HUB.get(this.env.AGENT_HUB.idFromName(this.meta.node));
        await hub.fetch('https://hub/kill', { method: 'POST', body: JSON.stringify({ session_id: this.meta.session }) });
      } catch (e) { console.warn('终端清理控制消息未送达', this.meta.session, e.message); }
      try {
        await this.env.DB.prepare(
          `UPDATE terminal_audit SET ended_at = ?, bytes_in = ?, bytes_out = ?, end_reason = ?
           WHERE id = ?`
        ).bind(
          Date.now(),
          Number(this.meta.bytesIn || 0),
          Number(this.meta.bytesOut || 0),
          String(reason || '').slice(0, 40),
          this.meta.session,
        ).run();
      } catch (e) {
        console.error('终端审计更新失败', e && e.message);
      }
    }
    try { await this.ctx.storage.deleteAll(); } catch {}
  }

  async alarm() {
    if (this.closed || !this.meta) return;
    const now = Date.now();
    const browser = this.browserSocket();
    const agent = this.agentSocket();
    if (!agent && !this.meta.agentAbsentSince) {
      this.meta.agentAbsentSince = now;
      await this.ctx.storage.put('meta', this.meta);
    }

    if (!browser && !agent) {
      const browserGone = this.meta.absentSince && now - this.meta.absentSince > SESSION_RETENTION_MS;
      const agentGone = this.meta.agentAbsentSince && now - this.meta.agentAbsentSince > SESSION_RETENTION_MS;
      if (browserGone || agentGone) return this.terminate('no_sockets');
      await this.ctx.storage.setAlarm(now + 60_000);
      return;
    }
    if (!agent && this.meta.agentAbsentSince && now - this.meta.agentAbsentSince > SESSION_RETENTION_MS) {
      return this.terminate('agent_absent_timeout');
    }
    if (!browser && this.meta.absentSince && now - this.meta.absentSince > SESSION_RETENTION_MS) {
      return this.terminate('browser_absent_timeout');
    }
    if (now - this.meta.createdAt > MAX_SESSION_MS) return this.terminate('max_duration');
    if (browser && now - (this.meta.lastActivity || this.meta.createdAt) > IDLE_MS) return this.terminate('idle_timeout');

    await this.ctx.storage.setAlarm(now + 60_000);
  }
}
