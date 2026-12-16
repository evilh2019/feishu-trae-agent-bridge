'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OrphanReplyRegistry,
  isOrphanRecordLive,
  pruneExpired,
  isValidSnapshotEntry,
} = require('./orphan-replies');

const TTL_MS = 10 * 60 * 1000;

test('isOrphanRecordLive: 宽限期内存活，到期/畸形记录不存活', () => {
  assert.equal(isOrphanRecordLive({ deadlineMs: 2000 }, 1999), true);
  // 边界：now === deadline 即过期（严格小于）
  assert.equal(isOrphanRecordLive({ deadlineMs: 2000 }, 2000), false);
  assert.equal(isOrphanRecordLive({ deadlineMs: 2000 }, 2001), false);
  assert.equal(isOrphanRecordLive(null, 1000), false);
  assert.equal(isOrphanRecordLive(undefined, 1000), false);
  assert.equal(isOrphanRecordLive({}, 1000), false);
  assert.equal(isOrphanRecordLive({ deadlineMs: 'x' }, 1000), false);
});

test('pruneExpired: 按当前时间把 Map 拆成存活/过期两组且不改入参', () => {
  const records = new Map([
    ['a.txt', { deadlineMs: 2000 }],
    ['b.txt', { deadlineMs: 1000 }],
    ['c.txt', { deadlineMs: 3000 }],
  ]);
  const { live, expired } = pruneExpired(records, 1500);
  assert.deepEqual(live.map(([name]) => name), ['a.txt', 'c.txt']);
  assert.deepEqual(expired.map(([name]) => name), ['b.txt']);
  assert.equal(records.size, 3, '纯函数不得修改入参 Map');
});

test('OrphanReplyRegistry: 登记后可查且在宽限期内存活', () => {
  let now = 1_000_000;
  const registry = new OrphanReplyRegistry({ now: () => now });
  const record = registry.register('om_x.txt', {
    filePath: '/tmp/replies/om_x.txt',
    chatId: 'oc_chat_1',
    ttlMs: TTL_MS,
  });
  assert.equal(record.deadlineMs, 1_000_000 + TTL_MS);
  assert.equal(record.chatId, 'oc_chat_1');
  assert.equal(registry.size, 1);
  assert.equal(registry.isLive('om_x.txt'), true);
  assert.equal(registry.get('om_x.txt').filePath, '/tmp/replies/om_x.txt');

  now += TTL_MS - 1;
  assert.equal(registry.isLive('om_x.txt'), true, '宽限期最后一毫秒仍存活');
  now += 1;
  assert.equal(registry.isLive('om_x.txt'), false, '到期即刻不存活');
  assert.equal(registry.get('om_x.txt'), null, 'get 只返回存活期内的记录');
});

test('OrphanReplyRegistry: 未登记文件的查询均安全返回空值', () => {
  const registry = new OrphanReplyRegistry();
  assert.equal(registry.isLive('missing.txt'), false);
  assert.equal(registry.get('missing.txt'), null);
  assert.equal(registry.consume('missing.txt'), null);
  assert.deepEqual(registry.liveEntries(), []);
});

test('OrphanReplyRegistry: consume 一次性移除，保证同一回复只投递一次', () => {
  let now = 1_000_000;
  const registry = new OrphanReplyRegistry({ now: () => now });
  registry.register('om_x.txt', { filePath: '/tmp/om_x.txt', ttlMs: TTL_MS });
  const first = registry.consume('om_x.txt');
  assert.equal(first.filePath, '/tmp/om_x.txt');
  assert.equal(registry.consume('om_x.txt'), null, '第二次消费必须拿不到');
  assert.equal(registry.size, 0);
});

test('OrphanReplyRegistry: prune 回收过期登记并返回记录，存活登记保留', () => {
  let now = 1_000_000;
  const registry = new OrphanReplyRegistry({ now: () => now });
  // 先登记一条注定过期的记录
  registry.register('dead.txt', { filePath: '/tmp/dead.txt', ttlMs: TTL_MS });
  now += TTL_MS + 1;
  // 时间推进后登记的两条都在宽限期内
  registry.register('live.txt', { filePath: '/tmp/live.txt', ttlMs: TTL_MS });
  registry.register('fresh.txt', { filePath: '/tmp/fresh.txt', ttlMs: TTL_MS });

  const expired = registry.prune();
  assert.deepEqual(expired.map((r) => r.filePath), ['/tmp/dead.txt']);
  assert.equal(registry.size, 2);
  assert.deepEqual(
    registry.liveEntries().map(([name]) => name).sort(),
    ['fresh.txt', 'live.txt'],
  );
});

test('OrphanReplyRegistry: 同文件重复登记刷新宽限期（事件接管场景）', () => {
  let now = 1_000_000;
  const registry = new OrphanReplyRegistry({ now: () => now });
  registry.register('om_x.txt', { filePath: '/tmp/om_x.txt', chatId: 'old', ttlMs: TTL_MS });
  now += TTL_MS - 1000;
  // 旧登记即将过期时重新登记
  registry.register('om_x.txt', { filePath: '/tmp/om_x.txt', chatId: 'new', ttlMs: TTL_MS });
  assert.equal(registry.size, 1, '重复登记不得产生第二条');
  assert.equal(registry.get('om_x.txt').chatId, 'new');
  assert.equal(registry.get('om_x.txt').deadlineMs, now + TTL_MS);
  assert.equal(registry.isLive('om_x.txt'), true);
});

test('OrphanReplyRegistry: chatId 缺省为空字符串而不抛异常', () => {
  const registry = new OrphanReplyRegistry();
  const record = registry.register('om_x.txt', { filePath: '/tmp/om_x.txt', ttlMs: TTL_MS });
  assert.equal(record.chatId, '');
});

// ========== 持久化契约（快照 / 回放 / persist 回调） ==========

test('isValidSnapshotEntry: 合法条目通过，缺字段/坏时间戳/空路径拒绝', () => {
  const valid = { fileName: 'a.txt', filePath: '/tmp/a.txt', chatId: '', registeredAt: 1000, deadlineMs: 2000 };
  assert.equal(isValidSnapshotEntry(valid), true);
  assert.equal(isValidSnapshotEntry(null), false);
  assert.equal(isValidSnapshotEntry('x'), false);
  assert.equal(isValidSnapshotEntry({ ...valid, fileName: '' }), false);
  assert.equal(isValidSnapshotEntry({ ...valid, filePath: 123 }), false);
  assert.equal(isValidSnapshotEntry({ ...valid, chatId: null }), false);
  assert.equal(isValidSnapshotEntry({ ...valid, registeredAt: 'x' }), false);
  assert.equal(isValidSnapshotEntry({ ...valid, registeredAt: 0 }), false);
  assert.equal(isValidSnapshotEntry({ ...valid, deadlineMs: 1000 }), false, 'deadline 必须晚于 registeredAt');
});

test('persist 回调：register/consume/prune 每次真实变更都收到全量快照', () => {
  let now = 1_000_000;
  const snapshots = [];
  const registry = new OrphanReplyRegistry({ now: () => now, persist: (s) => snapshots.push(s) });

  registry.register('a.txt', { filePath: '/tmp/a.txt', ttlMs: TTL_MS });
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].map((e) => e.fileName), ['a.txt']);
  assert.equal(snapshots[0][0].deadlineMs, 1_000_000 + TTL_MS);

  registry.register('b.txt', { filePath: '/tmp/b.txt', chatId: 'oc_1', ttlMs: TTL_MS });
  assert.equal(snapshots.length, 2);
  assert.deepEqual(snapshots[1].map((e) => e.fileName), ['a.txt', 'b.txt']);

  registry.consume('a.txt');
  assert.equal(snapshots.length, 3);
  assert.deepEqual(snapshots[2].map((e) => e.fileName), ['b.txt'], '消费后快照立即收敛');

  // 无变化的操作不得产生写盘
  assert.equal(registry.consume('a.txt'), null);
  assert.equal(snapshots.length, 3, '消费不存在的 key 不触发 persist');
  assert.deepEqual(registry.prune(), []);
  assert.equal(snapshots.length, 3, '无过期项的 prune 不触发 persist');

  now += TTL_MS + 1;
  registry.prune();
  assert.equal(snapshots.length, 4, '真实过期清理触发 persist');
  assert.deepEqual(snapshots[3], [], '全部过期后快照为空数组（调用方据此删除磁盘文件）');
});

test('setPersist: 运行期挂载/替换回调，构造期无回调时零开销', () => {
  const registry = new OrphanReplyRegistry();
  registry.register('a.txt', { filePath: '/tmp/a.txt', ttlMs: TTL_MS });  // 无回调，不报错
  const seen = [];
  registry.setPersist((s) => seen.push(s));
  registry.register('b.txt', { filePath: '/tmp/b.txt', ttlMs: TTL_MS });
  assert.equal(seen.length, 1);
  registry.setPersist(null);
  registry.consume('b.txt');
  assert.equal(seen.length, 1, '置空后不再回调');
});

test('toSnapshot/loadSnapshot: 跨「重启」完整往返，存活判定以绝对时间戳为准', () => {
  // 模拟进程 A：固定时钟下登记两条（live 给 30min 宽限，soon 给 10min 宽限）
  let nowA = 5_000_000;
  const registryA = new OrphanReplyRegistry({ now: () => nowA });
  registryA.register('live.txt', { filePath: '/tmp/live.txt', chatId: 'oc_x', ttlMs: 3 * TTL_MS });
  registryA.register('soon.txt', { filePath: '/tmp/soon.txt', ttlMs: TTL_MS });
  const snapshot = registryA.toSnapshot();
  assert.equal(snapshot.length, 2);
  assert.deepEqual(Object.keys(snapshot[0]).sort(), ['chatId', 'deadlineMs', 'fileName', 'filePath', 'registeredAt']);

  // 模拟进程 B：5 分钟后重启，从快照恢复（时钟不同实例，时间戳是绝对 epoch）
  let nowB = nowA + 5 * 60 * 1000;
  const registryB = new OrphanReplyRegistry({ now: () => nowB });
  const result = registryB.loadSnapshot(snapshot);
  assert.deepEqual(result, { loaded: 2, skipped: 0 });
  assert.equal(registryB.size, 2);
  assert.equal(registryB.isLive('live.txt'), true);
  assert.equal(registryB.get('live.txt').chatId, 'oc_x', 'chatId 随快照恢复，孤儿投递能路由回原对话');

  // 再推进 6 分钟：soon.txt 跨过 deadline，get 不可见但 prune 前仍占内存
  nowB += 6 * 60 * 1000;
  assert.equal(registryB.isLive('soon.txt'), false);
  assert.equal(registryB.get('soon.txt'), null);
  const expired = registryB.prune().map((r) => r.filePath);
  assert.deepEqual(expired, ['/tmp/soon.txt']);
  assert.equal(registryB.isLive('live.txt'), true, '未到期登记跨重启后继续受监护');
});

test('loadSnapshot: 畸形条目逐条跳过且不影响好数据，非数组输入安全返回零计数', () => {
  const registry = new OrphanReplyRegistry({ now: () => 10_000 });
  const result = registry.loadSnapshot([
    { fileName: 'good.txt', filePath: '/tmp/good.txt', chatId: '', registeredAt: 1, deadlineMs: 99_999 },
    null,
    { fileName: 'bad.txt' },
    'not-an-object',
    { fileName: 'bad2.txt', filePath: '/x', chatId: '', registeredAt: 50, deadlineMs: 40 },
  ]);
  assert.deepEqual(result, { loaded: 1, skipped: 4 });
  assert.equal(registry.size, 1);
  assert.equal(registry.isLive('good.txt'), true);
  assert.deepEqual(registry.loadSnapshot(null), { loaded: 0, skipped: 0 });
  assert.deepEqual(registry.loadSnapshot('nope'), { loaded: 0, skipped: 0 });
});

test('loadSnapshot: 合并语义——同 fileName 磁盘条目覆盖内存条目，其余保留', () => {
  const registry = new OrphanReplyRegistry({ now: () => 10_000 });
  registry.register('a.txt', { filePath: '/tmp/old-a.txt', ttlMs: TTL_MS });
  registry.register('b.txt', { filePath: '/tmp/b.txt', ttlMs: TTL_MS });
  registry.loadSnapshot([
    { fileName: 'a.txt', filePath: '/tmp/new-a.txt', chatId: 'oc_z', registeredAt: 1, deadlineMs: 99_999 },
  ]);
  assert.equal(registry.size, 2, '合并不清除内存已有条目');
  assert.equal(registry.get('a.txt').filePath, '/tmp/new-a.txt', '同 key 以磁盘快照为准');
  assert.equal(registry.get('a.txt').chatId, 'oc_z');
  assert.equal(registry.get('b.txt').filePath, '/tmp/b.txt');
});
