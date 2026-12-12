'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TERMINAL_STATUSES,
  isSessionWorking,
  decideTimeoutAction,
  shouldSendProgressNotice,
} = require('./retry-policy');

// 与 extension.js 生产常量保持同一量级的测试夹具
const BUDGET_MS = 30 * 60 * 1000;       // 单次注入总等待预算 30min
const TEN_MIN_MS = 10 * 60 * 1000;

test('isSessionWorking: 运行态为 true，终态与未知为 false', () => {
  assert.equal(isSessionWorking('Running'), true);
  assert.equal(isSessionWorking('Generating'), true);
  for (const terminal of TERMINAL_STATUSES) {
    assert.equal(isSessionWorking(terminal), false, `${terminal} 应视为终态`);
  }
  assert.equal(isSessionWorking(null), false);
  assert.equal(isSessionWorking(undefined), false);
  assert.equal(isSessionWorking(''), false);
});

test('decideTimeoutAction: 会话显式运行中始终 extend，绝不触发重发', () => {
  const base = { status: 'Running', attempt: 1, maxRetries: 10, elapsedMs: TEN_MIN_MS, totalBudgetMs: BUDGET_MS };
  assert.deepEqual(decideTimeoutAction(base), { action: 'extend', beyondHardCap: false });
  // 即使重试额度已用完，运行中仍然续等
  assert.deepEqual(
    decideTimeoutAction({ ...base, attempt: 11 }),
    { action: 'extend', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 运行超过总预算只打 beyondHardCap 标记，动作仍是 extend', () => {
  const decision = decideTimeoutAction({
    status: 'Running',
    attempt: 1,
    maxRetries: 10,
    elapsedMs: BUDGET_MS,
    totalBudgetMs: BUDGET_MS,
  });
  assert.deepEqual(decision, { action: 'extend', beyondHardCap: true });
});

test('TRA-2632 事故复刻：终态状态在总预算内必须 extend，不得 retry（注入型工作对状态 API 不可见）', () => {
  // 实测：13 分钟长任务轮询 5609 次 getSessionRunningStatus 全部返回 WaitingInput，
  // 旧逻辑因此在 600s 处误判「未响应」并重复注入 10 次。新语义下预算内一律续等。
  for (const terminal of TERMINAL_STATUSES) {
    const decision = decideTimeoutAction({
      status: terminal,
      attempt: 1,
      maxRetries: 10,
      elapsedMs: 13 * 60 * 1000,
      totalBudgetMs: BUDGET_MS,
    });
    assert.deepEqual(decision, { action: 'extend', beyondHardCap: false }, `${terminal} 在预算内不应触发重发`);
  }
});

test('decideTimeoutAction: 状态未知（null）在总预算内同样 extend，未知不再被解读为「已死」', () => {
  assert.deepEqual(
    decideTimeoutAction({ status: null, attempt: 1, maxRetries: 10, elapsedMs: TEN_MIN_MS, totalBudgetMs: BUDGET_MS }),
    { action: 'extend', beyondHardCap: false },
  );
  assert.deepEqual(
    decideTimeoutAction({ status: undefined, attempt: 5, maxRetries: 10, elapsedMs: BUDGET_MS - 1, totalBudgetMs: BUDGET_MS }),
    { action: 'extend', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 预算耗尽且有重试额度 → retry（503/空回复自愈路径保留）', () => {
  for (const terminal of TERMINAL_STATUSES) {
    assert.deepEqual(
      decideTimeoutAction({ status: terminal, attempt: 1, maxRetries: 10, elapsedMs: BUDGET_MS, totalBudgetMs: BUDGET_MS }),
      { action: 'retry', beyondHardCap: false },
    );
  }
  assert.deepEqual(
    decideTimeoutAction({ status: null, attempt: 10, maxRetries: 10, elapsedMs: BUDGET_MS + 5000, totalBudgetMs: BUDGET_MS }),
    { action: 'retry', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 预算边界精确——elapsedMs 等于预算即离开续等', () => {
  const args = { status: 'WaitingInput', attempt: 1, maxRetries: 10, totalBudgetMs: BUDGET_MS };
  assert.deepEqual(
    decideTimeoutAction({ ...args, elapsedMs: BUDGET_MS - 1 }),
    { action: 'extend', beyondHardCap: false },
  );
  assert.deepEqual(
    decideTimeoutAction({ ...args, elapsedMs: BUDGET_MS }),
    { action: 'retry', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 预算耗尽且重试额度用尽 → giveup（进入孤儿 sideband 宽限）', () => {
  assert.deepEqual(
    decideTimeoutAction({ status: 'Idle', attempt: 11, maxRetries: 10, elapsedMs: BUDGET_MS, totalBudgetMs: BUDGET_MS }),
    { action: 'giveup', beyondHardCap: false },
  );
  assert.deepEqual(
    decideTimeoutAction({ status: null, attempt: 11, maxRetries: 10, elapsedMs: BUDGET_MS * 2, totalBudgetMs: BUDGET_MS }),
    { action: 'giveup', beyondHardCap: false },
  );
});

test('shouldSendProgressNotice: 间隔边界限频', () => {
  assert.equal(shouldSendProgressNotice(600_000, 0, 600_000), true);
  assert.equal(shouldSendProgressNotice(599_999, 0, 600_000), false);
  assert.equal(shouldSendProgressNotice(1_200_000, 600_000, 600_000), true);
  assert.equal(shouldSendProgressNotice(1_199_999, 600_000, 600_000), false);
});
