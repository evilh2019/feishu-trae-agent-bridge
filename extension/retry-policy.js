'use strict';

// 等待窗口耗尽后的超时决策（纯函数，不依赖 vscode，便于 node:test 单测）。
// 背景：旧逻辑不区分「Agent 还在跑长任务」和「模型 503 空回复」，600s 窗口一过
// 就发「未响应」提示并把同一条消息重注入会话，长任务因此被误报 + 重复投递。
//
// 2026-12-12 TRA-2632 桥事故后重构：通过 sendToAgentNonBlocking 注入的消息不会
// 驱动会话 running 状态机，getSessionRunningStatus 对这类工作恒返回 WaitingInput
// （实测 13 分钟长任务轮询 5609 次全部 WaitingInput）。因此状态 API 只能当「肯定
// 在跑」的正向信号，不能当「已停下」的反向信号。新语义以 sideband 回复文件为完成
// 信号、以固定总预算为存活护栏：预算内无论状态 API 说什么都续等，预算耗尽且无
// sideband 才进入重发/放弃。

// icube.chat.getSessionRunningStatus 的终态：会话停下等待用户输入 = 本轮回复已结束
const TERMINAL_STATUSES = ['WaitingInput', 'Idle'];

/**
 * 会话是否显式处于处理中。
 * status 为 null/undefined（状态命令失败或从未取到）时返回 false：
 * 未知只代表「状态 API 没给正向信号」，不再被解读为「会话已死」。
 */
function isSessionWorking(status) {
  return !!status && !TERMINAL_STATUSES.includes(status);
}

/**
 * 单个等待窗口耗尽后的动作决策（总预算语义）。
 * @param {object} args
 * @param {string|null} args.status        最新一次 getSessionRunningStatus 结果
 * @param {number} args.attempt            当前轮次（1 = 首轮）
 * @param {number} args.maxRetries         最大重试次数
 * @param {number} args.elapsedMs          距最近一次注入已过去的毫秒数（预算锚点）
 * @param {number} args.totalBudgetMs      单次注入的总等待预算（如 30min 长任务硬顶）
 * @returns {{action: 'extend'|'retry'|'giveup', beyondHardCap: boolean}}
 *   - extend：状态显式运行中，或状态终态/未知但总预算未耗尽 → 续等，不重发、不告警
 *   - retry：总预算耗尽仍无 sideband，且重试额度未用完 → 503 自愈重发路径
 *   - giveup：预算耗尽且重试额度用尽 → 进入最终超时回执 + 孤儿 sideband 宽限
 */
function decideTimeoutAction({ status, attempt, maxRetries, elapsedMs, totalBudgetMs }) {
  // 正向信号：状态 API 明确说在跑，续等；越过预算时打标记供调用方发超长提示
  if (isSessionWorking(status)) {
    return { action: 'extend', beyondHardCap: elapsedMs >= totalBudgetMs };
  }
  // 关键修复：终态/未知不再触发重发。注入型工作对状态 API 不可见，
  // 只要本次注入的总预算还没用完就继续等 sideband。
  if (elapsedMs < totalBudgetMs) {
    return { action: 'extend', beyondHardCap: false };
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
