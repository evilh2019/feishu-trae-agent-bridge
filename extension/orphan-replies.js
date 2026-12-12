'use strict';

// giveup 后的孤儿 sideband 清扫（2026-12-12 TRA-2632 桥事故）。
// 旧链路在最终超时回执后即结束事件处理，Agent 迟到的回复文件即使落盘也不会再
// 发回飞书（实测 22:05 落盘的完工汇报被静默丢弃，用户只收到三条告警）。
// 本模块只做登记/过期/消费的纯数据结构，不碰 vscode/fs，便于 node:test 单测；
// 文件 IO 与实际投递由 extension.js 的 fs.watch 回调 + 定时轮询器驱动。
// 跨重启持久化通过注入 persist 回调 + toSnapshot/loadSnapshot 实现，JSON 原子
// 读写边界在 orphan-store.js，本模块始终不直接接触文件系统。

/**
 * 一条孤儿登记是否仍在宽限期内。
 * @param {{deadlineMs?: number}|null|undefined} record
 * @param {number} nowMs
 */
function isOrphanRecordLive(record, nowMs) {
  return !!record && typeof record.deadlineMs === 'number' && nowMs < record.deadlineMs;
}

/**
 * 把登记 Map 按当前时间拆成存活/过期两组（纯函数，不修改入参）。
 * @param {Map<string, object>} records
 * @param {number} nowMs
 * @returns {{live: Array<[string, object]>, expired: Array<[string, object]>}}
 */
function pruneExpired(records, nowMs) {
  const live = [];
  const expired = [];
  for (const entry of records.entries()) {
    (isOrphanRecordLive(entry[1], nowMs) ? live : expired).push(entry);
  }
  return { live, expired };
}

/**
 * 快照条目形状校验（持久化回放的唯一入口口径）。
 * 时间戳为绝对 epoch 毫秒，天然跨重启/跨进程可比；chatId 允许空字符串。
 * @param {any} entry
 */
function isValidSnapshotEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const { fileName, filePath, chatId, registeredAt, deadlineMs } = entry;
  return (
    typeof fileName === 'string' && fileName.length > 0 &&
    typeof filePath === 'string' && filePath.length > 0 &&
    typeof chatId === 'string' &&
    Number.isFinite(registeredAt) && registeredAt > 0 &&
    Number.isFinite(deadlineMs) && deadlineMs > registeredAt
  );
}

class OrphanReplyRegistry {
  /**
   * @param {{now?: () => number, persist?: (snapshot: Array<object>) => void}} [options]
   *   now 注入时钟，测试可用固定时间；persist 在每次状态变更后收到全量快照，
   *   回调内部应自行吞掉 IO 异常，不得反向打断事件处理流程。
   */
  constructor({ now = () => Date.now(), persist = null } = {}) {
    this._now = now;
    this._persistFn = typeof persist === 'function' ? persist : null;
    /** @type {Map<string, {filePath: string, chatId: string, registeredAt: number, deadlineMs: number}>} */
    this._records = new Map();
  }

  /** 状态变更后触发持久化；无回调时零开销。 */
  _notifyPersist() {
    if (this._persistFn) {
      this._persistFn(this.toSnapshot());
    }
  }

  /**
   * 挂载/替换持久化回调（扩展启动拿到 PATHS 后调用，构造期路径尚未初始化）。
   */
  setPersist(persist) {
    this._persistFn = typeof persist === 'function' ? persist : null;
  }

  /**
   * 全量快照（可直接 JSON.stringify 的普通对象数组）。
   * @returns {Array<{fileName: string, filePath: string, chatId: string, registeredAt: number, deadlineMs: number}>}
   */
  toSnapshot() {
    return Array.from(this._records.entries()).map(([fileName, record]) => ({
      fileName,
      filePath: record.filePath,
      chatId: record.chatId,
      registeredAt: record.registeredAt,
      deadlineMs: record.deadlineMs,
    }));
  }

  /**
   * 启动时回放磁盘快照（合并语义：同 fileName 以磁盘条目为准，内存已有条目不清除）。
   * 畸形条目逐条跳过，单条坏数据不影响其余登记恢复。
   * @param {Array<object>} entries
   * @returns {{loaded: number, skipped: number}}
   */
  loadSnapshot(entries) {
    let loaded = 0;
    let skipped = 0;
    if (!Array.isArray(entries)) {
      return { loaded, skipped };
    }
    for (const entry of entries) {
      if (!isValidSnapshotEntry(entry)) {
        skipped += 1;
        continue;
      }
      this._records.set(entry.fileName, {
        filePath: entry.filePath,
        chatId: entry.chatId,
        registeredAt: entry.registeredAt,
        deadlineMs: entry.deadlineMs,
      });
      loaded += 1;
    }
    return { loaded, skipped };
  }

  /**
   * 登记一条等待迟到 sideband 的记录（同 fileName 重复登记会刷新宽限期）。
   * @param {string} fileName replies 目录下的文件名（即 sideband 期望文件名）
   * @param {{filePath: string, chatId?: string, ttlMs: number}} info
   */
  register(fileName, { filePath, chatId = '', ttlMs }) {
    const nowMs = this._now();
    const record = {
      filePath,
      chatId,
      registeredAt: nowMs,
      deadlineMs: nowMs + ttlMs,
    };
    this._records.set(fileName, record);
    this._notifyPersist();
    return record;
  }

  /** 仅当登记仍在宽限期内时返回记录，过期未清理的记录对调用方不可见。 */
  get(fileName) {
    const record = this._records.get(fileName);
    return record && isOrphanRecordLive(record, this._now()) ? record : null;
  }

  isLive(fileName) {
    return isOrphanRecordLive(this._records.get(fileName), this._now());
  }

  /**
   * 取出并移除登记（投递成功或被新事件接管时调用），保证同一回复只发一次。
   * 不存在返回 null；仅在真实移除时触发一次持久化。
   */
  consume(fileName) {
    const record = this._records.get(fileName);
    if (!record) {
      return null;
    }
    this._records.delete(fileName);
    this._notifyPersist();
    return record;
  }

  /** 移除并返回所有已过宽限期的记录，供轮询器记日志；无过期项时不触发持久化。 */
  prune() {
    const { expired } = pruneExpired(this._records, this._now());
    if (expired.length === 0) {
      return [];
    }
    for (const [fileName] of expired) {
      this._records.delete(fileName);
    }
    this._notifyPersist();
    return expired.map(([, record]) => record);
  }

  /** 当前仍存活的 [fileName, record] 列表（快照）。 */
  liveEntries() {
    const { live } = pruneExpired(this._records, this._now());
    return live;
  }

  get size() {
    return this._records.size;
  }
}

module.exports = {
  OrphanReplyRegistry,
  isOrphanRecordLive,
  pruneExpired,
  isValidSnapshotEntry,
};
