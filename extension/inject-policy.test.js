'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  INJECT_EMPTY_RETRY_LIMIT,
  hasSessionId,
  deliveredSessionId,
  shouldRetrySameStage,
  shouldSkipReinject,
} = require('./inject-policy');

test('hasSessionId: 只有非空字符串才算投递成功', () => {
  assert.equal(hasSessionId(undefined), false);
  assert.equal(hasSessionId(null), false);
  assert.equal(hasSessionId({}), false);
  assert.equal(hasSessionId({ sessionId: '' }), false);
  assert.equal(hasSessionId({ sessionId: '   ' }), false, '纯空白 id 视为空');
  assert.equal(hasSessionId({ sessionId: 123 }), false, '非字符串 id 视为空');
  assert.equal(hasSessionId({ sessionId: null }), false);
  // 正常投递
  assert.equal(hasSessionId({ sessionId: '6b1d24a16f5d' }), true);
  assert.equal(hasSessionId({ sessionId: ' 6b1d24a1 ' }), true, '带空白的非空 id 仍有效');
});

test('deliveredSessionId: 成功返回 id，失败返回 null（不抛异常）', () => {
  assert.equal(deliveredSessionId({ sessionId: 'abc123' }), 'abc123');
  assert.equal(deliveredSessionId({ sessionId: '' }), null);
  assert.equal(deliveredSessionId(null), null);
  assert.equal(deliveredSessionId(undefined), null);
});

test('shouldRetrySameStage: 首次空 id 允许一次重试，之后必须升级', () => {
  assert.equal(INJECT_EMPTY_RETRY_LIMIT, 2);
  assert.equal(shouldRetrySameStage(1), true, '第 1 次失败后允许重试');
  assert.equal(shouldRetrySameStage(2), false, '第 2 次仍失败 → 升级到下一阶段');
  assert.equal(shouldRetrySameStage(3), false);
});

test('hasSessionId: 复刻跨窗口空投的真实返回值，必须判失败', () => {
  // 实测日志：window1 报 "no session found" 后命令 resolve { sessionId: '' }
  const crossWindowDrop = { sessionId: '' };
  assert.equal(hasSessionId(crossWindowDrop), false);
  assert.equal(deliveredSessionId(crossWindowDrop), null);
});

test('shouldSkipReinject: 无历史记录或记录畸形时允许注入', () => {
  const minGap = 30 * 60 * 1000;
  assert.equal(shouldSkipReinject(null, 1000, minGap), false);
  assert.equal(shouldSkipReinject(undefined, 1000, minGap), false);
  assert.equal(shouldSkipReinject({}, 1000, minGap), false);
  assert.equal(shouldSkipReinject({ lastInjectedAt: 'not-a-number' }, 1000, minGap), false);
  assert.equal(shouldSkipReinject({ lastInjectedAt: null }, 1000, minGap), false);
});

test('shouldSkipReinject: 最小间隔内的重复投递折叠为续等（TRA-2632 重复注入治理）', () => {
  const minGap = 30 * 60 * 1000;
  const injectedAt = 1_000_000;
  const record = { lastInjectedAt: injectedAt, count: 1 };
  // 同一时刻重复事件 → 跳过
  assert.equal(shouldSkipReinject(record, injectedAt, minGap), true);
  // 8 分钟内的递归重试（事故中的真实节奏）→ 跳过
  assert.equal(shouldSkipReinject(record, injectedAt + 8 * 60 * 1000, minGap), true);
  // 差 1ms 到间隔 → 仍跳过
  assert.equal(shouldSkipReinject(record, injectedAt + minGap - 1, minGap), true);
});

test('shouldSkipReinject: 达到/超过最小间隔的合法自愈重投不受影响（503 场景保留）', () => {
  const minGap = 30 * 60 * 1000;
  const injectedAt = 1_000_000;
  const record = { lastInjectedAt: injectedAt, count: 1 };
  // 边界：恰好一个完整预算周期 → 允许重投
  assert.equal(shouldSkipReinject(record, injectedAt + minGap, minGap), false);
  // 预算耗尽后的重试 → 允许
  assert.equal(shouldSkipReinject(record, injectedAt + minGap + 5000, minGap), false);
});
