import test from 'node:test';
import assert from 'node:assert/strict';
import { loadIdentity, authenticate, changeLogin, loginCookie } from '../src/identity.js';

function database() {
  const rows = new Map();
  return { rows, prepare(sql) {
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      async run() {
        if (sql.startsWith('INSERT OR IGNORE') && !rows.has(args[0])) rows.set(args[0], args[1]);
        if (sql.startsWith('UPDATE runtime_identity')) rows.set('admin', args[0]);
        return { meta: { changes: 1 } };
      },
      async first() { return rows.has(args[0]) ? { value: rows.get(args[0]) } : null; },
    };
  } };
}
function request(username, password) {
  return new Request('https://test/admin', { headers: { Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64') } });
}

test('已有账号及通信密钥跨环境变量丢失、修改后仍保留，不存明文口令', async () => {
  const DB = database();
  const old = { DB, API_SECRET: 'original-secret', ADMIN_USER: '中文用户', ADMIN_PASS: 'initial-password' };
  const first = await loadIdentity(old);
  assert.equal(first.admin.iterations, 100_000);
  assert.equal(await authenticate(request('中文用户', 'initial-password'), first), true);
  assert.equal([...DB.rows.values()].some(x => x.includes('initial-password')), false);
  const deployed = await loadIdentity({ DB, API_SECRET: '', ADMIN_USER: 'replacement', ADMIN_PASS: 'replacement-password' });
  assert.equal(deployed.secret, 'original-secret');
  assert.equal(deployed.admin.username, '中文用户');
  assert.equal(await authenticate(request('replacement', 'replacement-password'), deployed), false);
  const result = await changeLogin({ DB }, deployed, { current_password: 'initial-password', username: '新用户名', password: 'new-password:with-colon' });
  assert.equal(result.ok, true);
  const updated = await loadIdentity({ DB });
  assert.equal(updated.secret, 'original-secret');
  assert.equal(await authenticate(request('新用户名', 'new-password:with-colon'), updated), true);
  assert.equal(await authenticate(request('中文用户', 'initial-password'), updated), false);
});

test('未初始化和损坏认证记录不能绕过登录；错误原密码不允许改账号', async () => {
  const DB = database();
  assert.equal(await authenticate(request('admin', ''), await loadIdentity({ DB })), false);
  const identity = await loadIdentity({ DB, API_SECRET: 'original-secret' });
  assert.equal((await changeLogin({ DB }, identity, { current_password: 'wrong', username: 'admin', password: 'long-new-password' })).status, 403);
  DB.rows.set('admin', '{}');
  await assert.rejects(() => loadIdentity({ DB }), /认证记录无效/);
});

test('数据库初始化失败关闭，不回退到临时环境账号', async () => {
  const DB = { prepare() { return { run: async () => { throw new Error('数据库不可用'); } }; } };
  await assert.rejects(() => loadIdentity({ DB, API_SECRET: 'should-not-fallback' }), /数据库不可用/);
});



test('登录Cookie可独立用于Safari会话请求，修改密码后旧Cookie和Basic缓存同时失效', async () => {
  const DB = database();
  const identity = await loadIdentity({ DB, API_SECRET: 'secret', ADMIN_PASS: 'old-long-password' });
  assert.equal(await authenticate(request('admin', 'old-long-password'), identity), true);
  const cookie = await loginCookie(identity);
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  const req = new Request('https://test/api/term/session', { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(await authenticate(req, identity), true);
  assert.equal((await changeLogin({ DB }, identity, { current_password: 'old-long-password', username: 'admin', password: 'new-long-password' })).ok, true);
  const updated = await loadIdentity({ DB });
  assert.equal(await authenticate(req, updated), false);
  assert.equal(await authenticate(request('admin', 'old-long-password'), updated), false);
  assert.equal(updated.secret, 'secret');
});

test('数据库假成功但没有写入时关闭认证，不使用临时配置冒充持久化', async () => {
  const DB = { prepare() { return { bind() { return this; }, async first() { return null; }, async run() { return {}; } }; } };
  await assert.rejects(() => loadIdentity({ DB, API_SECRET: 'secret' }), /持久化未确认/);
});
