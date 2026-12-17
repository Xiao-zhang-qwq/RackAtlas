/* jshint esversion: 2020 */
'use strict';
/**
 * 账户认证与权限（P4b）· 可运行自检
 *
 *   node examples/auth-demo.js
 *
 * 纯内存运行：不联网、不启动服务、不读写任何数据文件。
 * 覆盖：图片算式验证码 HMAC token / 一次性 nonce / 过期 → 权限祖先链 / root 直通
 *      / site-only 动作 → 密码策略 → 批量目标全查（任一越权整单拒绝）。
 */
const assert = require('node:assert/strict');
const { createCaptcha, parseToken, verifyCaptcha, ancestorChain, evaluate, assertAllTargets, validatePasswordPolicy, numberToCn } = require('../lib/auth-public-demo');

const log = (n, text) => console.log(`  ${n}. ${text}`);
const secret = Buffer.from('rack45-auth-public-demo-secret!!');

/* 1. 图片算式验证码：题面就是图上的中文算式，token 不泄露答案、不能用第二次 */
const c = createCaptcha(secret, { a: 3, b: 4, operator: 'add', now: 1000000 });
assert.equal(c.question, '三 加 四 等于几？');
assert.equal(c.answer, 7);
assert.equal(numberToCn(9), '九');
assert.match(c.token, /^v1\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
assert.deepEqual(Object.keys(parseToken(c.token)).sort(), ['expiresAt', 'mac', 'nonce'], 'token 只含过期时间、nonce 与 HMAC，不含答案字段');
const used = new Set();
assert.equal(verifyCaptcha(secret, c.token, 7, used, 1000001), true);
assert.equal(verifyCaptcha(secret, c.token, 7, used, 1000001), false, '一次性 nonce 必须拒绝重放');
assert.equal(verifyCaptcha(secret, c.token, 8, new Set(), 1000001), false, '错误答案必须拒绝');
assert.equal(verifyCaptcha(secret, c.token, 7, new Set(), 1000000 + 60001), false, '过期必须拒绝');
log('1', '图片算式验证码：题目「三 加 四 等于几？」→7；HMAC token 不含明文答案，重放/错答/过期全拒');

/* 2. 权限作用域树：目标 → 祖先链（只认稳定 ID） */
const resolver = { rack: (id) => ({ rk_1: { columnId: 'cl_1', roomId: 'rm_1' } }[id] || null), column: () => 'rm_1' };
assert.deepEqual(ancestorChain('rack:rk_1', resolver), ['rack:rk_1', 'column:cl_1', 'room:rm_1', 'site']);
assert.deepEqual(ancestorChain('room:rm_1'), ['room:rm_1', 'site']);
const alice = { user: { role: 'user', permissions: [{ scope: 'room:rm_1', allow: ['view', 'edit'] }] } };
assert.equal(evaluate(alice, 'view', 'rack:rk_1', resolver), true, 'room 级 allow 覆盖其下 rack');
assert.equal(evaluate(alice, 'delete', 'rack:rk_1', resolver), false, '未 allow 的动作默认拒绝');
assert.equal(evaluate({ user: { role: 'user', permissions: [] } }, 'view', 'site'), false, '空权限默认拒绝');
assert.equal(evaluate({ user: { role: 'root', permissions: [] } }, 'delete', 'site'), true, 'root 直通');
log('2', '权限祖先链：room:rm_1 的 allow 覆盖其下 rack；默认拒绝；root 直通');

/* 3. site-only 动作：data.import 只能 site 级 / 批量目标任一越权整单拒绝 */
assert.equal(evaluate({ user: { role: 'user', permissions: [{ scope: 'site', allow: ['data.import'] }] } }, 'data.import', 'site'), true);
assert.equal(evaluate({ user: { role: 'user', permissions: [{ scope: 'room:rm_1', allow: ['data.import'] }] } }, 'data.import', 'site'), false);
assert.equal(assertAllTargets(alice, 'edit', ['rack:rk_1', 'room:rm_1'], resolver), true);
assert.equal(assertAllTargets(alice, 'edit', ['rack:rk_1', 'room:rm_2'], resolver), false, '批量目标任一越权必须整单拒绝');
log('3', 'site-only 动作仅 site 可放行；批量目标全查，任一越权整单拒绝');

/* 4. 密码策略：按码点长度，必须有字母和数字，不能等于用户名或 root */
assert.equal(validatePasswordPolicy('abc12345', 'alice').ok, true);
assert.equal(validatePasswordPolicy('abc1234', 'alice').ok, false);
assert.equal(validatePasswordPolicy('abcdefgh', 'alice').ok, false);
assert.equal(validatePasswordPolicy('12345678', 'alice').ok, false);
assert.equal(validatePasswordPolicy('alice', 'alice').ok, false);
assert.equal(validatePasswordPolicy('root', 'alice').ok, false);
log('4', '密码策略：≥8 码点、含字母和数字、不得等于用户名/root');

console.log('\n全部断言通过：图片算式验证码 / 权限祖先链 / root 直通 / site-only / 密码策略 / 批量全查。');
console.log('注意：本演示不含 auth store、会话、限流、审计链、HTTP 路由与任何前端界面，完整实现由私有仓库存证。');
