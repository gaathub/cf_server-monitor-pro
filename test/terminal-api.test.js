import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { trafficUpdate } from '../src/traffic.js';
import { loadIdentity, authenticate, changeLogin, loginCookie } from '../src/identity.js';

// 执行真实 Worker 路由，仅替换宿主导入和外部 DB/DO。
const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?;\r?\n/gm, '')
  .replace('export { PresenceHub, AgentHub, TerminalRoom };', '')
  .replace('export default ', 'globalThis.worker = ');
const installerSource = readFileSync(new URL('../src/binary-install.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/, '').replaceAll('export ', '');
const installerContext = vm.createContext({
  installer: readFileSync(new URL('../agent-go/install.sh', import.meta.url), 'utf8'),
  URL, crypto: webcrypto, TextEncoder, Uint8Array, btoa, Blob, CompressionStream, Response,
});
vm.runInContext(installerSource + '\nglobalThis.helpers = { binaryManifest, installScript };', installerContext);
const { binaryManifest, installScript } = installerContext.helpers;

function harness({ agent = false, opened = { opened: true }, identityLoader = loadIdentity, logger = console, manifest = null } = {}) {
  const calls = [];
  const identityRows = new Map();
  const state = { meta: { node: 'node', cols: 80, rows: 24, agentInstance: 'boot-id' }, agent };
  const env = {
    API_SECRET: 'test-password',
    ...(manifest ? { AGENT_BINARY_MANIFEST: JSON.stringify(manifest) } : {}),
    DB: { prepare(sql) { return {
      bind(...values) { this.args = values; return this; },
      async first() { return sql.includes('runtime_identity') ? (identityRows.has(this.args[0]) ? { value: identityRows.get(this.args[0]) } : null) : { id: 'node', agent_os: 'debian' }; },
      async all() { return { results: sql.includes('settings') ? [{ key: 'terminal_enabled', value: 'true' }] : [] }; },
      async run() { if (sql.startsWith('INSERT OR IGNORE INTO runtime_identity') && !identityRows.has(this.args[0])) identityRows.set(this.args[0], this.args[1]); return { meta: { changes: 1 } }; },
    }; } },
    TERMINAL: { idFromName: (id) => id, get: () => ({ async fetch(url, init) {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return Response.json(url.endsWith('/state') ? state : { ok: true });
    } }) },
    AGENT_HUB: { idFromName: (id) => id, get: () => ({ async fetch(url, init) {
      calls.push({ url, body: JSON.parse(init.body) });
      return Response.json(opened);
    } }) },
  };
  const context = vm.createContext({
    URL, Request, Response, TextEncoder, TextDecoder, Uint8Array, atob,
    loadIdentity: identityLoader, authenticate, changeLogin, loginCookie, trafficUpdate,
    binaryManifest, installScript,
    console: logger,
    dbInitialized: true, crypto: { subtle: { digest: (...args) => webcrypto.subtle.digest(...args) }, randomUUID: () => 'created-session' },
    issueTerminalTicket: async () => 'test-ticket',
  });
  vm.runInContext(source, context);
  const request = (path, body) => context.worker.fetch(new Request(path.startsWith('/') ? 'https://test' + path : 'https://test/api/term/' + path, {
    method: 'POST', headers: { Authorization: 'Basic ' + btoa('admin:test-password') }, body: JSON.stringify(body),
  }), env, {});
  return { calls, request };
}

test('认证初始化失败记录安全诊断并保留通用503响应', async () => {
  const logs = [];
  const h = harness({
    identityLoader: async () => { throw new Error('D1 query unavailable'); },
    logger: { error: (...args) => logs.push(args) },
  });
  const response = await h.request('/update', { secret: 'request-secret-must-not-be-logged' });
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '认证配置暂不可读取，请检查数据库绑定与服务日志');
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], '认证配置初始化失败');
  assert.equal(logs[0][1].name, 'Error');
  assert.equal(logs[0][1].message, 'D1 query unavailable');
  assert.doesNotMatch(JSON.stringify(logs), /request-secret-must-not-be-logged/);
});

test('探针升级清单仅接受节点通信密钥并返回带摘要的固定安装脚本', async () => {
  const version = 'a'.repeat(40);
  const manifest = { version, base_url: 'https://downloads.example/agent-' + version,
    files: Object.fromEntries(['amd64', 'arm64'].map(arch => [arch, { name: 'cfmonitor-linux-' + arch, sha256: 'b'.repeat(64) }])) };
  const h = harness({ manifest });
  const denied = await h.request('/agent/upgrade-manifest', { id: 'node', secret: 'wrong' });
  assert.equal(denied.status, 401);
  const response = await h.request('/agent/upgrade-manifest', { id: 'node', secret: 'test-password' });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.version, version);
  assert.equal(data.installer, installScript(manifest));
  assert.match(data.sha256, /^[a-f0-9]{64}$/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('数据流健康时浏览器恢复不受控制连接短暂中断影响', async () => {
  const h = harness({ agent: true, opened: { opened: false, error: 'agent_offline' } });
  assert.equal((await h.request('reattach', { session: 'sid' })).status, 200);
  assert.equal(h.calls.some((x) => x.url.endsWith('/open')), false);
});

test('数据流缺失的恢复请求确认原 PTY，并传递进程实例', async () => {
  const h = harness();
  assert.equal((await h.request('reattach', { session: 'sid' })).status, 200);
  const open = h.calls.find((x) => x.url.endsWith('/open')).body;
  assert.equal(open.resume, true);
  assert.equal(open.expected_instance, 'boot-id');
});

test('恢复确认超时不返回假成功票据', async () => {
  const h = harness({ opened: { opened: false, error: 'agent_timeout' } });
  const res = await h.request('reattach', { session: 'sid' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'agent_timeout');
});

test('原 PTY 丢失时清理旧 Room，返回 410 让前端新建', async () => {
  const h = harness({ opened: { opened: false, error: 'session_lost' } });
  assert.equal((await h.request('reattach', { session: 'sid' })).status, 410);
  assert.equal(h.calls.find((x) => x.url.endsWith('/terminate')).body.reason, 'session_lost');
});

test('新建会话等待 Agent 确认，失败时释放 Room 和会话名额', async () => {
  const h = harness({ opened: { opened: false, error: 'agent_timeout' } });
  const res = await h.request('session', { node: 'node' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'agent_timeout');
  assert.equal(h.calls.find((x) => x.url.endsWith('/terminate')).body.reason, 'agent_timeout');
});
