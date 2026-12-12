'use strict';

// 注入投递判定与重试决策（纯函数，不依赖 vscode，可用 node:test 单测）
//
// 背景：icube.chat.sendToAgentNonBlocking 在本窗口没有挂载会话时，内部会报
// "no session found"，但错误被 .catch(c.error) 吞掉，命令仍 resolve 一个
// sessionId 为空串的对象。因此只有「非空字符串 sessionId」才能证明消息真的
// 进入了可运行会话；空 id 一律按投递失败处理，禁止用桥自己回读到的
// currentSession 去粉饰成假成功（2026-12-12 跨窗口空投事故的根因）。

// 同一阶段的最大尝试次数：首次 + 1 次同阶段重试
const INJECT_EMPTY_RETRY_LIMIT = 2;

// 命令返回值是否携带可证明投递的非空 sessionId
function hasSessionId(result) {
  return !!(
    result &&
    typeof result.sessionId === 'string' &&
    result.sessionId.trim().length > 0
  );
}

// 投递成功时取出 sessionId，否则返回 null
function deliveredSessionId(result) {
  return hasSessionId(result) ? result.sessionId : null;
}

// 同一阶段已经尝试了 attemptCount 次后，是否还允许再试一次。
// attemptCount 从 1 起算：1 → 允许重试；2 及以上 → 升级或失败。
function shouldRetrySameStage(attemptCount) {
  return attemptCount < INJECT_EMPTY_RETRY_LIMIT;
}

/**
 * 同 messageId 的重复投递是否应跳过注入、仅续等 sideband。
 * 2026-12-12 TRA-2632 桥事故：旧重试链把同一条消息在 8 分钟内重复注入 10 次，
 * 在会话里制造了 10 个重复用户轮次。minGapMs 与单次注入的总等待预算对齐：
 * 预算内的重复投递（事件重投、过早递归重试）一律折叠为续等；预算耗尽后的合法
 * 503 自愈重投（距上次注入已超过 minGapMs）不受影响。
 * @param {{lastInjectedAt?: number}|null|undefined} record 该 messageId 的注入记录
 * @param {number} nowMs       当前时间戳
 * @param {number} minGapMs    两次注入允许的最小间隔
 * @returns {boolean} true = 跳过本次注入
 */
function shouldSkipReinject(record, nowMs, minGapMs) {
  if (!record || typeof record.lastInjectedAt !== 'number') {
    return false;
  }
  return nowMs - record.lastInjectedAt < minGapMs;
}

module.exports = {
  INJECT_EMPTY_RETRY_LIMIT,
  hasSessionId,
  deliveredSessionId,
  shouldRetrySameStage,
  shouldSkipReinject,
};
