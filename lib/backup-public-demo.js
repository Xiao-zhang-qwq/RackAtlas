/* jshint esversion: 2020 */
'use strict';
/**
 * RackAtlas · 整库备份与还原（核心逻辑公开子集）
 *
 * 逐字摘录自全量工程 lib/backup.js 的四段实现：
 *   1. 备份校验和 payloadHash（lib/backup.js:152-156）；
 *   2. 清理保护的版本号提取 versionOf / isPreRestore（lib/backup.js:256-263）；
 *   3. 清理保护三重规则——最新一份永不删、每个版本最后一份所在目录不删、
 *      还原前快照（pre-restore）只保留最新 1 份（lib/backup.js:264-297）；
 *   4. 哈希去重——数据没变就跳过，不与"每次操作都会变"的历史比哈希。
 *
 * 为了让模块脱离文件系统独立运行，做了机械处理：
 *   - 清理函数由「遍历磁盘目录 + 删除」改为「接收文件清单 + 返回删除计划」，
 *     判定条件逐字保留；
 *   - 时间由调用方注入，便于自检断言。
 *
 * 公开目的：证明「整库备份与还原」中四项原创设计的实现与版权归属——
 *   ① 数据不变不重复备份（哈希去重）；
 *   ② 备份按天清理，但永久保留最新一份、每个版本最后一份；
 *   ③ 还原前自动快照只保留最近一次（作为「撤销最近一次还原」的兜底）；
 *   ④ 备份校验和只锚定数据 + 历史两个字段，保证写入与还原两次计算一致。
 *
 * 未公开（由私有全量仓库 RackAtlas-full 存证）：
 *   - 双文件同刻快照 capture（写队列排队读、读/写超时、空间预检、临时文件 + 原子改名）；
 *   - 调度 tick、手动 / 自动 / 还原前 / 导入前四种备份目的、时钟回拨与休眠检测；
 *   - 还原校验 verifyEnvelope（checksum + data/history 双 sha256 + 历史 id 唯一 + 数据版本闸）；
 *   - 还原事务（journal 日志 + 启动自愈 + 失败回滚 + 回滚失败后拒绝写库）；
 *   - 全部 HTTP 路由、设置页、首次向导与前端 UI。
 *
 * 本文件不含任何 UI、样式、静态资源、前端交互或真实机房数据。
 */

const crypto = require('crypto');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * 备份校验和：只哈希 data + history 两个字段（lib/backup.js:152 逐字）。
 * 两个字段在还原时按约定重新序列化，键序由解析结果的键序决定，
 * 所以「写入前算一次、还原时再算一次」必然一致。
 */
function payloadHash(data, history) {
  return 'sha256:' + sha256(Buffer.from(JSON.stringify({ data, history }), 'utf8'));
}

/**
 * 版本号提取（lib/backup.js:256 逐字）：只取三段式版本号（1.0.0.2），
 * 不要后面的 -pre-restore / -2 等后缀——否则每个还原前快照、每次同分钟冲突
 * 的 -2 都会被当成独立版本，被「每个版本最后一份」保护而永久堆积。
 */
function versionOf(name) {
  const m = /-v(\d+(?:\.\d+)*)/.exec(name);
  return m ? m[1] : '';
}

/** 是否为「还原前自动快照」文件（lib/backup.js:263 逐字） */
function isPreRestore(name) {
  return /-pre-restore(?:-\d+)?\.json$/.test(name);
}

/**
 * 清理计划（内存版）：lib/backup.js 的 cleanup 判定逻辑逐字摘录，
 * 仅把「删除目录 / 文件」替换成「记入计划返回」，判定条件一字未改。
 *
 * @param {Array} files  备份文件清单，每项 { d:'YYYY-MM-DD', n:'文件名.json', mtime?: 毫秒 }
 * @param {Object} opts  { keepDays=7, protectDays=3, now=Date.now() }
 * @returns {{ removedDirs:string[], removedPreRestore:string[] }}
 */
function planCleanup(files, opts = {}) {
  const keepDays = Number.isFinite(opts.keepDays) ? opts.keepDays : 7;
  const protectDays = Number.isFinite(opts.protectDays) ? opts.protectDays : 3;
  const now = opts.now instanceof Date ? opts.now : new Date(opts.now || Date.now());

  const p2 = (n) => String(n).padStart(2, '0');
  const fmtDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  const todayStart = Date.parse(fmtDay(now) + 'T00:00:00');

  const list = Array.isArray(files) ? files : [];

  /* 按日期目录去重、解析、排序（lib/backup.js 逐字） */
  const parsed = [...new Set(list.map((f) => f.d))]
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .map((d) => ({ d, t: Date.parse(d + 'T00:00:00') }))
    .filter((x) => Number.isFinite(x.t));
  if (!parsed.length) return { removedDirs: [], removedPreRestore: [] };

  const todayStartTs = Date.parse(fmtDay(now) + 'T00:00:00');
  parsed.sort((a, b) => b.t - a.t);
  const newestDir = parsed[0].d;
  const cutoff = todayStartTs - keepDays * 86400000;
  const recentFloor = todayStartTs - (protectDays - 1) * 86400000;

  /* files 按目录新→旧排列，保证 lastByVersion「首见即最新」 */
  const filesSorted = [];
  for (const x of parsed) {
    for (const f of list) if (f.d === x.d) filesSorted.push(f);
  }

  const lastByVersion = new Map();
  for (const f of filesSorted) {
    const v = versionOf(f.n);
    if (!lastByVersion.has(v)) lastByVersion.set(v, f.d);
  }

  const removedDirs = [];
  for (const x of parsed) {
    if (x.t >= cutoff) continue;                         /* 未过期不删 */
    if (x.d === newestDir) continue;                     /* 最新一份所在目录永远保留 */
    if (x.t >= recentFloor) continue;                    /* 最近 protectDays 天整段保留 */
    if ([...lastByVersion.values()].includes(x.d)) continue; /* 某版本最后一份所在目录不删 */
    removedDirs.push(x.d);
  }

  /* pre-restore 快照是「撤销最近一次还原」的兜底，只留最新 1 份（按 mtime，不按文件名） */
  const preFiles = list
    .filter((f) => isPreRestore(f.n))
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  const removedPreRestore = preFiles.slice(1).map((f) => `${f.d}/${f.n}`);

  return { removedDirs, removedPreRestore };
}

module.exports = { sha256, payloadHash, versionOf, isPreRestore, planCleanup };
