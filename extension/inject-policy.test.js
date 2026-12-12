'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  INJECT_EMPTY_RETRY_LIMIT,
  hasSessionId,
  deliveredSessionId,
  shouldRetrySameStage,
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
