'use strict';

// 等待窗口耗尽后的超时决策（纯函数，不依赖 vscode，便于 node:test 单测）。
// 背景：旧逻辑不区分「Agent 还在跑长任务」和「模型 503 空回复」，600s 窗口一过
// 就发「未响应」提示并把同一条消息重注入会话，长任务因此被误报 + 重复投递。

// icube.chat.getSessionRunningStatus 的终态：会话停下等待用户输入 = 本轮回复已结束
const TERMINAL_STATUSES = ['WaitingInput', 'Idle'];

/**
 * 会话是否仍在处理。
 * status 为 null/undefined（状态命令失败或从未取到）时返回 false：
 * 未知不能当成「仍在运行」，调用方回退到保守的重发语义，避免无限等待。
 */
function isSessionWorking(status) {
  return !!status && !TERMINAL_STATUSES.includes(status);
}

/**
 * 单个等待窗口耗尽后的动作决策。
 * @param {object} args
 * @param {string|null} args.status     最新一次 getSessionRunningStatus 结果
 * @param {number} args.attempt         当前轮次（1 = 首轮）
 * @param {number} args.maxRetries      最大重试次数
 * @param {number} args.elapsedMs       距开始等待已过去的毫秒数
 * @param {number} args.hardCapMs       长任务硬上限（仅用于提示标记，不改变续等动作）
 * @returns {{action: 'extend'|'retry'|'giveup', beyondHardCap: boolean}}
 *   - extend：会话仍在运行 → 续等，不重发、不发未响应告警
 *   - retry：会话已终态/状态未知且 sideband 缺失，重试额度未用完 → 旧的 503 自愈路径
 *   - giveup：重试额度用尽 → 进入宽限期与最终超时回执
 */
function decideTimeoutAction({ status, attempt, maxRetries, elapsedMs, hardCapMs }) {
  if (isSessionWorking(status)) {
    return { action: 'extend', beyondHardCap: elapsedMs >= hardCapMs };
  }
  if (attempt <= maxRetries) {
    return { action: 'retry', beyondHardCap: false };
  }
  return { action: 'giveup', beyondHardCap: false };
}

/**
 * 长任务进度提示限频：距上一次提示达到间隔才允许再发。
 */
function shouldSendProgressNotice(nowMs, lastNoticeAtMs, intervalMs) {
  return nowMs - lastNoticeAtMs >= intervalMs;
}

module.exports = {
  TERMINAL_STATUSES,
  isSessionWorking,
  decideTimeoutAction,
  shouldSendProgressNotice,
};
