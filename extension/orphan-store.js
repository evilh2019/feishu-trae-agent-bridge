'use strict';

// 孤儿 sideband 登记的 JSON 持久化边界（配合 orphan-replies.js）。
// 设计约定：
// - 本模块是唯一接触 fs 的地方，registry 本身保持纯数据结构；
// - 写入走「同目录临时文件 + rename」原子替换，崩溃/断电不会留下半截 JSON；
// - 读盘对「文件不存在」宽容（首次启动返回空表），对「内容损坏」显式抛错，
//   由调用方记日志后以空表启动，绝不带着坏状态静默运行；
// - 条目形状由 OrphanReplyRegistry.loadSnapshot 二次校验，本模块只校验信封。

const fs = require('fs');
const path = require('path');

const STORE_VERSION = 1;

/**
 * 磁盘信封形状校验：{ version: number, entries: Array, savedAt: number }。
 * 只认数组型 entries，其余一律视为损坏。
 */
function isStoreEnvelope(data) {
  return !!data
    && typeof data === 'object'
    && Number.isFinite(data.version)
    && Array.isArray(data.entries)
    && Number.isFinite(data.savedAt);
}

/**
 * 读取孤儿登记快照。文件不存在返回空数组；JSON 损坏或信封非法时抛错。
 * @param {string} filePath
 * @returns {Array<object>} 未经条目级校验的原始数组（交给 registry.loadSnapshot）
 */
function readOrphanStore(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`orphan store JSON 解析失败 (${filePath}): ${e.message}`);
  }
  if (!isStoreEnvelope(data)) {
    throw new Error(`orphan store 信封形状非法 (${filePath})，拒绝加载`);
  }
  return data.entries;
}

/**
 * 原子写入全量快照（临时文件与目标文件同目录，保证 rename 是同卷原子操作）。
 * @param {string} filePath
 * @param {Array<object>} entries
 * @returns {{tmpPath: string, bytes: number}}
 */
function writeOrphanStoreAtomic(filePath, entries) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const payload = JSON.stringify({
    version: STORE_VERSION,
    entries,
    savedAt: Date.now(),
  }, null, 2);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* 临时文件清理失败可忽略 */ }
    throw e;
  }
  return { tmpPath, bytes: Buffer.byteLength(payload, 'utf8') };
}

/**
 * 空表时移除磁盘文件，保持工作目录干净（与 clearSessionState 同约定）。
 * 文件不存在视为成功。
 */
function removeOrphanStore(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (_) { /* 移除失败不影响内存态运行 */ }
  return false;
}

module.exports = {
  STORE_VERSION,
  isStoreEnvelope,
  readOrphanStore,
  writeOrphanStoreAtomic,
  removeOrphanStore,
};
