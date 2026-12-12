'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  STORE_VERSION,
  isStoreEnvelope,
  readOrphanStore,
  writeOrphanStoreAtomic,
  removeOrphanStore,
} = require('./orphan-store');

const tmpDirs = [];
function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-store-'));
  tmpDirs.push(dir);
  return dir;
}
// 进程退出时统一回收临时目录（exit 钩子内只允许同步操作，rmSync 满足）
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  }
});

test('isStoreEnvelope: 只认 version/entries 数组/savedAt 齐全的信封', () => {
  assert.equal(isStoreEnvelope({ version: 1, entries: [], savedAt: 123 }), true);
  assert.equal(isStoreEnvelope({ version: 1, entries: [], savedAt: 123, extra: 'ok' }), true, '多余字段允许');
  assert.equal(isStoreEnvelope(null), false);
  assert.equal(isStoreEnvelope({}), false);
  assert.equal(isStoreEnvelope({ version: 1, savedAt: 123 }), false, '缺 entries');
  assert.equal(isStoreEnvelope({ version: 1, entries: 'x', savedAt: 123 }), false, 'entries 必须是数组');
  assert.equal(isStoreEnvelope({ version: '1', entries: [], savedAt: 123 }), false, 'version 必须是数字');
  assert.equal(isStoreEnvelope({ version: 1, entries: [], savedAt: 'x' }), false, 'savedAt 必须是数字');
});

test('readOrphanStore: 文件不存在时返回空数组（首次启动语义）', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'not-there.json');
  assert.deepEqual(readOrphanStore(filePath), []);
});

test('write→read 完整往返：信封版本、条目内容与写入一致', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'orphan_replies.json');
  const entries = [
    { fileName: 'a.txt', filePath: path.join(dir, 'a.txt'), chatId: 'oc_1', registeredAt: 1000, deadlineMs: 2000 },
    { fileName: 'b.txt', filePath: path.join(dir, 'b.txt'), chatId: '', registeredAt: 3000, deadlineMs: 4000 },
  ];
  writeOrphanStoreAtomic(filePath, entries);
  const back = readOrphanStore(filePath);
  assert.deepEqual(back, entries);

  const envelope = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(envelope.version, STORE_VERSION);
  assert.ok(Number.isFinite(envelope.savedAt) && envelope.savedAt > 0);
});

test('writeOrphanStoreAtomic: 同目录临时文件原子替换，落盘后无 .tmp 残留', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'orphan_replies.json');
  writeOrphanStoreAtomic(filePath, [{ fileName: 'a.txt' }]);
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], '临时文件必须被 rename 收走');

  // 第二次写入覆盖：内容完整替换而非追加
  writeOrphanStoreAtomic(filePath, []);
  assert.deepEqual(readOrphanStore(filePath), []);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('writeOrphanStoreAtomic: 目标目录不存在时自动创建（嵌套路径）', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'nested', 'deep', 'orphan_replies.json');
  writeOrphanStoreAtomic(filePath, [{ fileName: 'a.txt' }]);
  assert.ok(fs.existsSync(filePath));
  assert.deepEqual(readOrphanStore(filePath), [{ fileName: 'a.txt' }]);
});

test('readOrphanStore: 损坏 JSON 显式抛错而不是静默返回空表', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'corrupt.json');
  fs.writeFileSync(filePath, '{ not valid json', 'utf8');
  assert.throws(() => readOrphanStore(filePath), /JSON 解析失败/);
});

test('readOrphanStore: 信封形状非法（含 entries 不是数组）显式抛错', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'bad-envelope.json');
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, entries: { oops: true } }), 'utf8');
  assert.throws(() => readOrphanStore(filePath), /信封形状非法/);
});

test('removeOrphanStore: 存在返回 true 并删除，不存在返回 false 且不抛异常', () => {
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'orphan_replies.json');
  assert.equal(removeOrphanStore(filePath), false, '不存在时 false');
  writeOrphanStoreAtomic(filePath, [{ fileName: 'a.txt' }]);
  assert.equal(removeOrphanStore(filePath), true);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(removeOrphanStore(filePath), false, '再次删除仍是 false');
});

test('端到端「重启」模拟：registry 快照经原子文件被第二个 registry 实例恢复', () => {
  const { OrphanReplyRegistry } = require('./orphan-replies');
  const dir = makeTmpDir();
  const filePath = path.join(dir, 'orphan_replies.json');
  const ttlMs = 10 * 60 * 1000;

  // 进程 A：登记两条并落盘（persist 回调即 extension.js 挂载的同款写法）
  const registryA = new OrphanReplyRegistry({
    now: () => 1_000_000,
    persist: (snapshot) => writeOrphanStoreAtomic(filePath, snapshot),
  });
  registryA.register('a.txt', { filePath: path.join(dir, 'a.txt'), chatId: 'oc_9', ttlMs });
  registryA.register('b.txt', { filePath: path.join(dir, 'b.txt'), ttlMs });
  assert.ok(fs.existsSync(filePath));

  // 进程 B：只读盘恢复，不共享任何内存
  const registryB = new OrphanReplyRegistry({ now: () => 1_000_000 + 60_000 });
  const { loaded, skipped } = registryB.loadSnapshot(readOrphanStore(filePath));
  assert.deepEqual({ loaded, skipped }, { loaded: 2, skipped: 0 });
  assert.equal(registryB.isLive('a.txt'), true);
  assert.equal(registryB.get('a.txt').chatId, 'oc_9');
  assert.equal(registryB.get('b.txt').filePath, path.join(dir, 'b.txt'));

  // 进程 B 消费一条后重写文件，进程 C 再读只能看到剩余一条
  registryB.consume('a.txt');
  writeOrphanStoreAtomic(filePath, registryB.toSnapshot());
  const registryC = new OrphanReplyRegistry({ now: () => 1_000_000 + 120_000 });
  registryC.loadSnapshot(readOrphanStore(filePath));
  assert.equal(registryC.size, 1);
  assert.equal(registryC.isLive('b.txt'), true);
  assert.equal(registryC.get('a.txt'), null);
});
