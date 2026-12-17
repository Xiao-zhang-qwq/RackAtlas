/* jshint esversion: 2020 */
'use strict';
/**
 * RackAtlas · 账户认证与权限（P4b，核心逻辑公开子集）
 *
 * 逐字摘录自全量工程 lib/auth/captcha.js、lib/auth/permissions.js、lib/auth/password.js
 * 的若干纯函数，并把文件系统/会话存储替换为调用方注入的参数。
 *
 * 公开目的：证明「账户认证与权限」的以下原创设计及版权归属——
 *   ① 图片算式验证码：同一张图只画一道中文算式（如「三 加 四 等于几？」）；
 *      token = v1.<expiresAt>.<nonce>.<hmac>，不存明文答案，HMAC 绑定答案，
 *      常量时间比较、一次性 nonce、过期即拒；
 *   ② 权限作用域树 site → room:<id> → column:<id> → rack:<id>：只使用稳定 ID、
 *      目标→祖先链任一 allow 命中即通过、默认拒绝、root 直通、site-only 动作仅 site；
 *   ③ 密码策略（按 Unicode 码点计长度、必须有字母与数字、不得等于用户名/root）；
 *   ④ 批量目标全查：任一越权整单拒绝，不部分放行。
 *
 * 未公开（由私有仓库 RackAtlas-full 存证）：完整 auth store/generation ledger/
 * 会话、登录/改密/限速/审计链、admin CLI、角色与门户路由、HTTP 路由与前端 UI。
 */

const crypto = require('crypto');
const DIGIT_CN = { 0: '零', 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七', 8: '八', 9: '九' };
const OPERATOR_CN = { add: '加', sub: '减' };
const TTL_MS = 60 * 1000;
const MAX_USED_NONCES = 10000;

function numberToCn(n) {
  let out = '';
  for (const digit of String(n)) out += DIGIT_CN[Number(digit)];
  return out;
}
function hmac(secret, data) {
  return crypto.createHmac('sha256', Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret || ''), 'utf8')).update(data).digest('hex');
}

/* ---- ① 图片算式验证码：一道算式，一张图；token 不含明文答案 ---- */
function createCaptcha(secret, opts = {}) {
  const a = Number.isInteger(opts.a) ? opts.a : 1 + crypto.randomInt(8);
  const b = Number.isInteger(opts.b) ? opts.b : 1 + crypto.randomInt(8);
  const operator = opts.operator === 'sub' ? 'sub' : 'add';
  const answer = operator === 'add' ? a + b : Math.max(1, a - b);
  const nonce = opts.nonce || crypto.randomBytes(16).toString('hex');
  const expiresAt = (opts.now || Date.now()) + TTL_MS;
  const token = `v1.${expiresAt}.${nonce}.${hmac(secret, `${nonce}.${expiresAt}.${answer}`)}`;
  return { token, question: `${numberToCn(a)} ${OPERATOR_CN[operator]} ${numberToCn(b)} 等于几？`, answer };
}
function parseToken(token) {
  if (typeof token !== 'string') return null;
  const p = token.split('.');
  if (p.length !== 4 || p[0] !== 'v1' || !Number.isFinite(Number(p[1])) || !/^[0-9a-f]{32}$/.test(p[2]) || !/^[0-9a-f]{64}$/.test(p[3])) return null;
  return { expiresAt: Number(p[1]), nonce: p[2], mac: p[3] };
}
function verifyCaptcha(secret, token, answer, usedNonces, now = Date.now()) {
  const p = parseToken(token);
  if (!p || now > p.expiresAt) return false;
  if (usedNonces && usedNonces.has(p.nonce)) return false;
  const expected = hmac(secret, `${p.nonce}.${p.expiresAt}.${answer}`);
  const a = Buffer.from(expected, 'hex'), b = Buffer.from(p.mac, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  if (usedNonces) {
    usedNonces.add(p.nonce);
    if (usedNonces.size > MAX_USED_NONCES) usedNonces.delete(usedNonces.values().next().value);
  }
  return true;
}

/* ---- ② 权限作用域树：目标 → 祖先链（具体到上级） ---- */
function ancestorChain(scope, resolver = {}) {
  if (scope === 'site') return ['site'];
  const m = String(scope).match(/^(room|column|rack):(.+)$/);
  if (!m) throw new Error(`非法 scope: ${scope}`);
  const chain = [];
  if (m[1] === 'rack') {
    chain.push(`rack:${m[2]}`);
    const rack = typeof resolver.rack === 'function' ? resolver.rack(m[2]) : null;
    if (rack && rack.columnId) chain.push(`column:${rack.columnId}`);
    if (rack && rack.roomId) chain.push(`room:${rack.roomId}`);
  } else if (m[1] === 'column') {
    chain.push(`column:${m[2]}`);
    const roomId = typeof resolver.column === 'function' ? resolver.column(m[2]) : null;
    if (roomId) chain.push(`room:${roomId}`);
  } else chain.push(`room:${m[2]}`);
  chain.push('site');
  return chain;
}
function evaluate(principal, action, scope, resolver = {}) {
  if (!principal) return false;
  if (principal.user && principal.user.role === 'root') return true;
  const rules = Array.isArray(principal.user && principal.user.permissions) ? principal.user.permissions : [];
  if (!rules.length) return false;
  if (action === 'data.import' && scope !== 'site') return false;
  for (const target of ancestorChain(scope, resolver)) {
    const rule = rules.find((r) => r.scope === target);
    if (rule && Array.isArray(rule.allow) && rule.allow.includes(action)) return true;
  }
  return false;
}
function assertAllTargets(principal, action, targets, resolver = {}) {
  if (principal && principal.user && principal.user.role === 'root') return true;
  return (Array.isArray(targets) ? targets : [targets]).every((t) => evaluate(principal, action, t, resolver));
}

/* ---- ③ 密码策略 ---- */
function validatePasswordPolicy(password, username = '') {
  const value = typeof password === 'string' ? password : '';
  const user = typeof username === 'string' ? username : '';
  const errors = [];
  if (Array.from(value).length < 8) errors.push('TOO_SHORT');
  if (!/\p{L}/u.test(value)) errors.push('MISSING_LETTER');
  if (!/\p{N}/u.test(value)) errors.push('MISSING_DIGIT');
  if (user && value.localeCompare(user, undefined, { sensitivity: 'accent' }) === 0) errors.push('EQUALS_USERNAME');
  if (value.toLowerCase() === 'root') errors.push('RESERVED_ROOT');
  if (Buffer.byteLength(value, 'utf8') > 1024) errors.push('TOO_LONG');
  return { ok: errors.length === 0, errors };
}

module.exports = { numberToCn, createCaptcha, parseToken, verifyCaptcha, ancestorChain, evaluate, assertAllTargets, validatePasswordPolicy, TTL_MS };
