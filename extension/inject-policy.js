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

module.exports = {
  INJECT_EMPTY_RETRY_LIMIT,
  hasSessionId,
  deliveredSessionId,
  shouldRetrySameStage,
};
