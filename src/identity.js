import { safeEqual, signTicket, verifyTicket } from './terminal-auth.js';

const encoder = new TextEncoder();
const schemaReady = new WeakMap();
// Cloudflare Workers 的 Web Crypto PBKDF2 上限为 100,000 次迭代。
const ITERATIONS = 100_000;
// 仅短暂缓存验证成功的凭据摘要，避免原有 Basic 客户端每次刷新重复做昂贵派生。
// 缓存不保存口令，含账号版本且最多 128 项；改密码立即失效。
const verifiedBasic = new Map();

// 认证数据独立于普通 settings，不能被全局设置保存或公开页面序列化带出。
async function identitySchema(db) {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = db.prepare('CREATE TABLE IF NOT EXISTS runtime_identity (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    schemaReady.set(db, ready);
    ready.catch(() => schemaReady.delete(db));
  }
  await ready;
}

function hex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function unhex(value) {
  return Uint8Array.from(value.match(/../g) || [], v => Number.parseInt(v, 16));
}
async function passwordHash(password, salt, iterations = ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: unhex(salt), iterations,
  }, key, 256)));
}
function validAdmin(record) {
  return record && typeof record.username === 'string'
    && /^[a-f0-9]{32}$/.test(record.salt || '') && /^[a-f0-9]{64}$/.test(record.hash || '')
    && record.iterations === ITERATIONS;
}
async function makeAdmin(username, password) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { username, salt, hash: await passwordHash(password, salt), iterations: ITERATIONS };
}
async function readValue(db, key) {
  const row = await db.prepare('SELECT value FROM runtime_identity WHERE key = ?').bind(key).first();
  return typeof row?.value === 'string' ? row.value : '';
}

export async function loadIdentity(env) {
  await identitySchema(env.DB);
  let secret = await readValue(env.DB, 'agent_secret');
  if (!secret && env.API_SECRET) {
    // 首次迁移只接受服务端已有的有效配置；空值和后续部署绝不轮换密钥。
    await env.DB.prepare('INSERT OR IGNORE INTO runtime_identity (key, value) VALUES (?, ?)')
      .bind('agent_secret', String(env.API_SECRET)).run();
    secret = await readValue(env.DB, 'agent_secret');
    if (!secret) throw new Error('通信密钥持久化未确认');
  }
  let admin = null;
  const saved = await readValue(env.DB, 'admin');
  if (saved) {
    try { admin = JSON.parse(saved); } catch { throw new Error('数据库认证记录损坏，请通过受控恢复流程处理'); }
    if (!validAdmin(admin)) throw new Error('数据库认证记录无效');
  } else {
    const password = String(env.ADMIN_PASS || secret || '');
    if (password) {
      const record = await makeAdmin(String(env.ADMIN_USER || 'admin').trim() || 'admin', password);
      await env.DB.prepare('INSERT OR IGNORE INTO runtime_identity (key, value) VALUES (?, ?)')
        .bind('admin', JSON.stringify(record)).run();
      const actual = await readValue(env.DB, 'admin');
      if (!actual) throw new Error('账号持久化未确认');
      admin = JSON.parse(actual);
      if (!validAdmin(admin)) throw new Error('初始化认证记录失败');
    }
  }
  return { secret, admin };
}

export async function verifyPassword(record, password) {
  return validAdmin(record) && safeEqual(await passwordHash(password, record.salt, record.iterations), record.hash);
}

export async function authenticate(request, identity) {
  if (!identity.admin) return false;
  const cookie = /(?:^|;\s*)cfmon_session=([^;]+)/.exec(request.headers.get('Cookie') || '');
  if (cookie && identity.secret) {
    const ticket = await verifyTicket({ API_SECRET: identity.secret }, cookie[1]);
    if (ticket?.node === 'login' && ticket.role === 'admin' && ticket.authVersion === identity.admin.salt) return true;
  }
  const header = request.headers.get('Authorization') || '';
  const match = /^Basic\s+(\S+)$/i.exec(header);
  if (!match || match[1].length > 8192) return false;
  const cacheKey = identity.admin.salt + ':' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(match[1]))));
  const cached = verifiedBasic.get(cacheKey);
  if (cached && cached > Date.now()) return true;
  let bytes;
  try { bytes = Uint8Array.from(atob(match[1]), c => c.charCodeAt(0)); } catch { return false; }
  const candidates = [new TextDecoder().decode(bytes), Array.from(bytes, b => String.fromCharCode(b)).join('')];
  for (const text of new Set(candidates)) {
    const colon = text.indexOf(':');
    if (colon < 0 || !safeEqual(text.slice(0, colon), identity.admin.username)) continue;
    if (await verifyPassword(identity.admin, text.slice(colon + 1))) {
      if (verifiedBasic.size >= 128) verifiedBasic.delete(verifiedBasic.keys().next().value);
      verifiedBasic.set(cacheKey, Date.now() + 60_000);
      return true;
    }
  }
  return false;
}

export async function loginCookie(identity) {
  if (!identity.secret) throw new Error('尚未初始化通信密钥');
  const ticket = await signTicket({ API_SECRET: identity.secret }, {
    node: 'login', role: 'admin', session: '', nonce: crypto.randomUUID(),
    authVersion: identity.admin.salt, exp: Date.now() + 12 * 60 * 60_000,
  });
  return 'cfmon_session=' + ticket + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200';
}

export async function changeLogin(env, identity, data) {
  if (!await verifyPassword(identity.admin, String(data.current_password || ''))) {
    return { error: '原密码不正确', status: 403 };
  }
  const username = String(data.username || '').trim();
  const password = String(data.password || '');
  if (!username || username.length > 80 || /[:\r\n\x00]/.test(username)) return { error: '用户名需为 1–80 字符，且不能包含冒号或换行', status: 400 };
  if (password.length < 12 || password.length > 256) return { error: '新密码需为 12–256 字符', status: 400 };
  const record = await makeAdmin(username, password);
  await env.DB.prepare("UPDATE runtime_identity SET value = ? WHERE key = 'admin'").bind(JSON.stringify(record)).run();
  return { ok: true, message: '登录信息已保存，请使用新账号密码重新登录。' };
}
