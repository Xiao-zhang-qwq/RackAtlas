/* jshint esversion: 2020 */
'use strict';
/**
 * 整库备份与还原 · 可运行自检
 *
 *   node examples/backup-demo.js
 *
 * 纯内存运行：不联网、不启动服务、不读写任何数据文件、不写磁盘。
 * 覆盖：备份校验和锚定 data+history → 哈希去重判定 → 版本号提取（后缀归真）
 *      → 清理三重保护（最新一份 / 每版本最后一份 / 还原前快照只留最新 1 份）。
 */
const assert = require('node:assert/strict');
const { payloadHash, versionOf, isPreRestore, planCleanup, sha256 } = require('../lib/backup-public-demo');

const log = (n, text) => console.log(`  ${n}. ${text}`);

/* 1. 备份校验和：只锚定 data + history，两次计算一致 */
const dataA = { version: 3, rooms: [{ id: 'rm_a', name: '示例机房' }] };
const dataB = { version: 3, rooms: [] };
const histA = [{ id: 'h1', action: 'create-room' }];
assert.equal(payloadHash(dataA, histA), payloadHash(dataA, histA), '相同输入哈希必须一致');
assert.notEqual(payloadHash(dataA, histA), payloadHash(dataB, histA), '数据不同哈希必须不同');
assert.notEqual(payloadHash(dataA, histA), payloadHash(dataA, []), '历史不同哈希必须不同');
log('1', '校验和锚定 data + history，写入与还原两次计算一致，任意字段变化都会改变哈希');

/* 2. 哈希去重：数据没变就不重复备份 */
const rawA1 = JSON.stringify(dataA);
const rawA2 = JSON.stringify(dataA);   /* 内容相同 */
const rawB = JSON.stringify(dataB);    /* 内容不同 */
assert.equal(sha256(rawA1), sha256(rawA2), '相同数据哈希一致 → 应跳过');
assert.notEqual(sha256(rawA1), sha256(rawB), '数据变化哈希不同 → 应重新备份');
log('2', '去重只看数据哈希（历史每次操作都变，跟它比会导致备份频率失控）');

/* 3. 版本号提取：-pre-restore / -2 后缀不能污染版本号 */
assert.equal(versionOf('20261208-1000-v1.0.0.2.json'), '1.0.0.2');
assert.equal(versionOf('20261208-1000-v1.0.0.2-pre-restore.json'), '1.0.0.2', '还原前快照应归入原版本');
assert.equal(versionOf('20261208-1000-v1.0.0.2-2.json'), '1.0.0.2', '同分钟冲突的 -2 应归入原版本');
assert.equal(versionOf('20261208-1000-v1.0.0.2-10.json'), '1.0.0.2', '-10 也应归入原版本');
assert.equal(isPreRestore('20261208-1000-v1.0.0.2-pre-restore.json'), true);
assert.equal(isPreRestore('20261208-1000-v1.0.0.2.json'), false);
log('3', '版本号只取三段式（1.0.0.2），-pre-restore / -2 / -10 后缀不破坏「每个版本最后一份」保护');

/* 4. 清理三重保护 */
const now = new Date('2026-12-08T12:00:00');
const files = [
  { d: '2026-11-28', n: '20261128-1000-v1.0.0.2.json' },          /* 过期，且 12-08 有同版本 → 非最后一份，应删 */
  { d: '2026-11-30', n: '20261130-1000-v1.0.0.1.json' },          /* 过期，但 v1.0.0.1 唯一 → 版本最后一份，应保留 */
  { d: '2026-12-06', n: '20261206-1000-v1.0.0.2.json' },          /* 在保护期内，应保留 */
  { d: '2026-12-08', n: '20261208-1000-v1.0.0.2.json' },          /* 最新目录，应保留 */
  { d: '2026-12-08', n: '20261208-1000-v1.0.0.2-pre-restore.json', mtime: 100 }, /* 较早的还原前快照 */
  { d: '2026-12-08', n: '20261208-1100-v1.0.0.2-pre-restore.json', mtime: 200 }, /* 较新的还原前快照 */
];
const plan = planCleanup(files, { keepDays: 7, protectDays: 3, now });
assert.deepEqual(plan.removedDirs, ['2026-11-28'], '只删过期的、非版本最后一份的、非最新目录');
assert.deepEqual(plan.removedPreRestore, ['2026-12-08/20261208-1000-v1.0.0.2-pre-restore.json'],
  '还原前快照只保留最新 1 份（按 mtime，不按文件名）');
log('4', '过期目录删除，最新目录 / 版本最后一份 / 保护期内目录保留');
log('5', '还原前快照只留最新 1 份，作为「撤销最近一次还原」的兜底');

console.log('\n全部断言通过：校验和 / 哈希去重 / 版本号提取 / 清理三重保护 / 还原前快照只留最新。');
console.log('注意：本演示不含快照落盘、调度、还原事务（journal/自愈/回滚）、HTTP 路由与任何前端界面，完整实现由私有仓库存证。');
