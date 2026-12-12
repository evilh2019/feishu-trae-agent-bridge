'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TERMINAL_STATUSES,
  isSessionWorking,
  decideTimeoutAction,
  shouldSendProgressNotice,
} = require('./retry-policy');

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

test('decideTimeoutAction: 会话运行中始终 extend，绝不触发重发', () => {
  const base = { status: 'Running', attempt: 1, maxRetries: 10, elapsedMs: 600_000, hardCapMs: 1_800_000 };
  assert.deepEqual(decideTimeoutAction(base), { action: 'extend', beyondHardCap: false });
  // 即使重试额度已用完，运行中仍然续等
  assert.deepEqual(
    decideTimeoutAction({ ...base, attempt: 11 }),
    { action: 'extend', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 运行超过硬上限只打 beyondHardCap 标记，动作仍是 extend', () => {
  const decision = decideTimeoutAction({
    status: 'Running',
    attempt: 1,
    maxRetries: 10,
    elapsedMs: 1_800_000,
    hardCapMs: 1_800_000,
  });
  assert.deepEqual(decision, { action: 'extend', beyondHardCap: true });
});

test('decideTimeoutAction: 终态无 sideband 且有额度 → retry（503/空回复自愈）', () => {
  for (const terminal of TERMINAL_STATUSES) {
    assert.deepEqual(
      decideTimeoutAction({ status: terminal, attempt: 1, maxRetries: 10, elapsedMs: 600_000, hardCapMs: 1_800_000 }),
      { action: 'retry', beyondHardCap: false },
    );
  }
});

test('decideTimeoutAction: 状态未知保守走 retry，不允许无限续等', () => {
  assert.deepEqual(
    decideTimeoutAction({ status: null, attempt: 1, maxRetries: 10, elapsedMs: 600_000, hardCapMs: 1_800_000 }),
    { action: 'retry', beyondHardCap: false },
  );
});

test('decideTimeoutAction: 非运行态且重试额度用尽 → giveup', () => {
  assert.deepEqual(
    decideTimeoutAction({ status: 'Idle', attempt: 11, maxRetries: 10, elapsedMs: 900_000, hardCapMs: 1_800_000 }),
    { action: 'giveup', beyondHardCap: false },
  );
  assert.deepEqual(
    decideTimeoutAction({ status: null, attempt: 11, maxRetries: 10, elapsedMs: 900_000, hardCapMs: 1_800_000 }),
    { action: 'giveup', beyondHardCap: false },
  );
});

test('shouldSendProgressNotice: 间隔边界限频', () => {
  assert.equal(shouldSendProgressNotice(600_000, 0, 600_000), true);
  assert.equal(shouldSendProgressNotice(599_999, 0, 600_000), false);
  assert.equal(shouldSendProgressNotice(1_200_000, 600_000, 600_000), true);
  assert.equal(shouldSendProgressNotice(1_199_999, 600_000, 600_000), false);
});
