const vscode = require('vscode');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  decideTimeoutAction,
  shouldSendProgressNotice,
} = require('./retry-policy');
const {
  hasSessionId,
  shouldRetrySameStage,
  shouldSkipReinject,
} = require('./inject-policy');
const { OrphanReplyRegistry } = require('./orphan-replies');
const {
  readOrphanStore,
  writeOrphanStoreAtomic,
  removeOrphanStore,
} = require('./orphan-store');

let outputChannel;

// ========== 可配置项 ==========
// 环境相关配置一律从环境变量读取，代码库不保存任何本机实值（profile/open_id 属个人标识）。
// macOS 图形界面启动的 Trae 不继承 shell 环境，需用 launchctl setenv 注入后再启动 Trae。
const CONFIG = {
  // lark-cli 路径（留空则走 findLarkCli 自动探测；兼容旧变量名 LARK_CLI_PATH）
  LARK_CLI: process.env.FEISHU_BRIDGE_LARK_CLI || process.env.LARK_CLI_PATH || '',
  // lark-cli profile 名称（通过 lark-cli config 命令配置）
  LARK_PROFILE: process.env.FEISHU_BRIDGE_LARK_PROFILE || 'xiaot1',
  // 飞书用户 open_id（从飞书开放平台获取，格式: ou_xxx）
  FEISHU_USER_ID: process.env.FEISHU_BRIDGE_USER_ID || '',
  // Bridge 工作目录（留空使用用户主目录下的 feishu-trae-agent-bridge）
  WORK_DIR: process.env.FEISHU_BRIDGE_WORK_DIR || '',
  // lark-cli event consume 超时（默认 3600s = 1 小时）
  BRIDGE_TIMEOUT: process.env.FEISHU_BRIDGE_TIMEOUT || '3600s',
};

// ========== 自动探测 lark-cli ==========
function findLarkCli() {
  if (CONFIG.LARK_CLI && fs.existsSync(CONFIG.LARK_CLI)) {
    return CONFIG.LARK_CLI;
  }
  const os = require('os');
  // 优先扫描「版本号目录」（Trae 升级后目录名会变，如 1.0.3 → 1.0.4），取最新版本
  const larkBases = [
    path.join(os.homedir(), '.trae-cn', 'plugins', 'trae-remote-official', 'lark'),
    path.join(os.homedir(), '.trae-cn', 'plugins', 'lark'),
  ];
  for (const base of larkBases) {
    const found = scanLarkVersionDir(base);
    if (found) return found;
  }
  const candidates = [
    process.env.LARK_CLI_PATH,
    path.join(os.homedir(), '.trae-cn', 'plugins', 'trae-remote-official', 'lark', 'bin', 'lark-cli.exe'),
    path.join(os.homedir(), '.trae-cn', 'plugins', 'lark', 'bin', 'lark-cli.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Trae CN', 'resources', 'app', 'plugins', 'lark', 'bin', 'lark-cli.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// 扫描形如 1.2.3 的版本目录，返回最新版本下的 lark-cli.exe
function scanLarkVersionDir(base) {
  try {
    if (!fs.existsSync(base)) return null;
    const versions = fs.readdirSync(base)
      .filter((n) => /^\d+\.\d+\.\d+$/.test(n))
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 3; i++) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      });
    for (const v of versions) {
      const p = path.join(base, v, 'bin', 'lark-cli.exe');
      if (fs.existsSync(p)) return p;
    }
  } catch (e) { /* 忽略 */ }
  return null;
}

// ========== 初始化配置 ==========
function initPaths() {
  const os = require('os');
  const workDir = CONFIG.WORK_DIR || path.join(os.homedir(), 'feishu-trae-agent-bridge');
  if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });
  const repliesDir = path.join(workDir, 'replies');
  if (!fs.existsSync(repliesDir)) fs.mkdirSync(repliesDir, { recursive: true });

  return {
    LARK_CLI: findLarkCli(),
    LARK_PROFILE: CONFIG.LARK_PROFILE,
    FEISHU_USER_ID: CONFIG.FEISHU_USER_ID,
    REPLIES_DIR: repliesDir,
    SESSION_STATE_FILE: path.join(workDir, 'session_state.json'),
    ORPHAN_STORE_FILE: path.join(workDir, 'orphan_replies.json'),
    BRIDGE_PID_FILE: path.join(workDir, 'bridge.pid'),
    BRIDGE_LOCK_DIR: path.join(workDir, '.bridge.lock'),
    BRIDGE_TIMEOUT: CONFIG.BRIDGE_TIMEOUT,
    LOG_FILE: path.join(workDir, 'bridge.log'),
    WORK_DIR: workDir,
  };
}

let PATHS; // 运行时配置，由 activate() 初始化

// ========== 单实例锁 ==========
// Trae 可能同时存在多个 extension host（Plugin helper），每个都会 activate 一次。
// 同一个 app 下多个 lark-cli event consume 会互相抢事件/重复投递，因此只有
// 抢到锁的实例才启动 consume；其它实例只记日志、不启动。
let bridgeLockHeld = false;
const BRIDGE_LOCK_OWNER = 'owner.pid';

function isPidAlive(pid) {
  if (!pid || Number.isNaN(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // 进程存在但无权限
  }
}

function acquireBridgeLock() {
  const lockDir = PATHS.BRIDGE_LOCK_DIR;
  try {
    fs.mkdirSync(lockDir); // 原子创建
  } catch (e) {
    if (e.code !== 'EEXIST') {
      log(`[单实例] 创建锁失败: ${e.message}`);
      return false;
    }
    let ownerPid = null;
    try {
      ownerPid = parseInt(fs.readFileSync(path.join(lockDir, BRIDGE_LOCK_OWNER), 'utf8').trim(), 10);
    } catch (_) { /* 忽略 */ }
    if (isPidAlive(ownerPid)) {
      log(`[单实例] 锁已被 PID ${ownerPid} 持有，本实例跳过 consume`);
      return false;
    }
    log(`[单实例] 发现残留锁（持有者 PID ${ownerPid || '未知'} 已不在），回收后重试`);
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
    try { fs.mkdirSync(lockDir); } catch (_) { return false; }
  }
  try {
    fs.writeFileSync(path.join(lockDir, BRIDGE_LOCK_OWNER), String(process.pid), 'utf8');
  } catch (_) { /* 忽略 */ }
  bridgeLockHeld = true;
  log(`[单实例] 已获取桥接锁 (PID ${process.pid}, lock=${lockDir})`);
  return true;
}

function releaseBridgeLock() {
  if (!bridgeLockHeld) return;
  bridgeLockHeld = false;
  try { fs.rmSync(PATHS.BRIDGE_LOCK_DIR, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  log('[单实例] 已释放桥接锁');
}

let bridgeProcess = null;
let isBridgeRunning = false;
let bridgeManuallyStopped = false;   // 手动停止标志：为 true 时不自动重启
let bridgeRestartTimer = null;      // 自动重启定时器
let bridgeRestartAttempts = 0;      // 连续重启次数（用于指数退避）
const BRIDGE_RESTART_BASE_DELAY = 3000;   // 自动重启基础延迟（毫秒）
const BRIDGE_RESTART_MAX_DELAY = 60000;   // 自动重启最大退避延迟（毫秒）
let processedEventIds = new Set();  // 事件去重
let messageQueue = [];  // 消息处理队列
let isProcessing = false;  // 是否正在处理消息
let replyWatcher = null;  // fs.watch 目录监听器
let watchDetectedFiles = new Set();  // fs.watch 检测到的待处理文件
let timingMap = new Map();  // 消息各阶段时间戳 { messageId: { t0, t1, t2, ... } }
// 2026-12-12 TRA-2632 桥事故三项治理：
// 1) injectionRecords：同 messageId 注入去重，重试在最小间隔内只续等不重投
// 2) orphanReplies + orphanSweepTimer：giveup 后继续监听迟到 sideband，宽限期内仍发回飞书
// 3) orphanInFlight：防止 fs.watch 与轮询器对同一文件双投递
const injectionRecords = new Map();  // messageId -> { firstInjectedAt, lastInjectedAt, count }
const orphanReplies = new OrphanReplyRegistry();
let orphanSweepTimer = null;
const orphanInFlight = new Set();

/**
 * 记录一次已确认的注入投递（拿到非空 sessionId 之后调用），并机会式回收陈旧记录。
 * 预算锚点取 lastInjectedAt：每次合法重投都重新获得一个完整总预算窗口。
 */
function recordInjection(messageId) {
  const nowMs = Date.now();
  const prior = injectionRecords.get(messageId);
  const record = {
    firstInjectedAt: prior?.firstInjectedAt || nowMs,
    lastInjectedAt: nowMs,
    count: (prior?.count || 0) + 1,
  };
  injectionRecords.set(messageId, record);
  for (const [id, rec] of injectionRecords) {
    if (id !== messageId && nowMs - rec.lastInjectedAt > REINJECT_MIN_GAP_MS * 2) {
      injectionRecords.delete(id);
    }
  }
  return record;
}

// ========== 通用扩展点：入站拦截器（供独立「增强扩展」注册；本扩展不含任何具体增强逻辑）==========
// 增强扩展侧用法：
//   const api = vscode.extensions.getExtension('<基座扩展 id>').exports;
//   api.registerInboundInterceptor(async (content) => '要前插到消息前的文本，或返回空串');
// 拦截器在每条入站消息进入 Trae Agent 会话前被 await 调用，返回值前插到 agentMessage；异常一律捕获（fail-safe）。
const inboundInterceptors = [];
function registerInboundInterceptor(fn) {
  if (typeof fn !== 'function') throw new TypeError('registerInboundInterceptor: fn 必须是函数');
  inboundInterceptors.push(fn);
  return { dispose() { const i = inboundInterceptors.indexOf(fn); if (i >= 0) inboundInterceptors.splice(i, 1); } };
}

// ========== 网关：适配器注册表 + 出站钩子（通用；本块不含任何具体传输逻辑）==========
// 设计见 docs/gateway-architecture.md §四：
//   传输 adapter  = { id, configure?(cfg), start?(ctx), stop?() }  —— 每个外部系统一个，自己管连接/收发
//   出站钩子 hook = (reply, ctx) -> Promise<string>               —— 只改"回复文本"，不碰传输
// 每个 adapter 的 start/stop 独立 try/catch（错误隔离）：一个 adapter 崩溃不影响其它 adapter 与主链路。
const adapterRegistry = new Map();   // id -> { adapter, running, startedAt }
const outboundHooks = [];

function registerAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('registerAdapter: adapter 必须是对象');
  if (!adapter.id || typeof adapter.id !== 'string') throw new TypeError('registerAdapter: adapter.id 必填');
  if (adapterRegistry.has(adapter.id)) {
    log(`[gateway] 适配器已存在，忽略重复注册: ${adapter.id}`);
    return adapterRegistry.get(adapter.id).adapter;
  }
  adapterRegistry.set(adapter.id, { adapter, running: false, startedAt: null });
  log(`[gateway] 已注册适配器: ${adapter.id}`);
  return adapter;
}

function listAdapters() {
  return Array.from(adapterRegistry.values()).map((e) => ({ id: e.adapter.id, running: e.running, startedAt: e.startedAt }));
}

async function startAdapter(id) {
  const entry = adapterRegistry.get(id);
  if (!entry) { log(`[gateway] startAdapter: 未知适配器 ${id}`); return false; }
  if (entry.running) { log(`[gateway] 适配器已在运行: ${id}`); return true; }
  try {
    if (typeof entry.adapter.configure === 'function') entry.adapter.configure({ logger: log });
    let started = true;
    if (typeof entry.adapter.start === 'function') {
      const r = await entry.adapter.start({ logger: log });
      if (r === false) started = false;
    }
    if (!started) {
      entry.running = false;
      log(`[gateway] 适配器未启动（适配器自行判定，如单实例锁被其他实例持有）: ${id}`);
      return false;
    }
    entry.running = true;
    entry.startedAt = Date.now();
    log(`[gateway] ✅ 适配器已启动: ${id}`);
    return true;
  } catch (err) {
    // 错误隔离：单个 adapter 启动失败只记日志、不抛出，不影响调用方与其它 adapter
    entry.running = false;
    log(`[gateway] ❌ 适配器启动失败（已隔离）: ${id}, error=${err && err.message ? err.message.substring(0, 120) : err}`);
    return false;
  }
}

async function stopAdapter(id) {
  const entry = adapterRegistry.get(id);
  if (!entry) { log(`[gateway] stopAdapter: 未知适配器 ${id}`); return false; }
  try {
    if (typeof entry.adapter.stop === 'function') await entry.adapter.stop();
    log(`[gateway] 适配器已停止: ${id}`);
  } catch (err) {
    log(`[gateway] ⚠️ 适配器停止异常（已隔离）: ${id}, error=${err && err.message ? err.message.substring(0, 120) : err}`);
  }
  entry.running = false;
  return true;
}

// 逐个启动/停止；各自 try/catch，互为隔离
async function startAllAdapters() {
  for (const id of adapterRegistry.keys()) await startAdapter(id);
}
async function stopAllAdapters() {
  for (const id of adapterRegistry.keys()) await stopAdapter(id);
}

function registerOutboundHook(fn) {
  if (typeof fn !== 'function') throw new TypeError('registerOutboundHook: fn 必须是函数');
  outboundHooks.push(fn);
  return { dispose() { const i = outboundHooks.indexOf(fn); if (i >= 0) outboundHooks.splice(i, 1); } };
}

// 依次 await 各出站钩子加工回复文本；best-effort，任何异常只记日志并保留上一步文本
async function applyOutboundHooks(reply, ctx) {
  let out = reply;
  for (const fn of outboundHooks) {
    try {
      const r = await fn(out, ctx);
      if (typeof r === 'string') out = r;
    } catch (e) {
      log(`[gateway] 出站钩子异常（已忽略）: ${e && e.message ? e.message.substring(0, 120) : e}`);
    }
  }
  return out;
}

// ========== 飞书持久 Session 管理（按对话 chat_id 隔离，每个飞书对话固定一个 Trae 会话） ==========
let feishuSessionId = null;        // 当前处理对话的 session ID（处理前由 chatSessions 载入）
let feishuSessionLastUsed = 0;      // session 最后使用时间戳
const chatSessions = new Map();     // chat_id -> { sessionId, lastUsed }
const DEFAULT_CHAT_KEY = 'default'; // 事件缺 chat_id 时的兜底 key
let activeChatId = '';              // 当前正在处理的飞书对话 id（队列串行处理，供回复路由使用）
const pendingNewChats = new Set();  // 收到 /new 或超时重置后，该对话下一条消息强制新建 session
const SESSION_RESET_TIMEOUT = 12 * 60 * 60 * 1000;  // 12 小时无消息自动重置（放宽阈值，避免因消息间隔而频繁丢上下文）
const MAX_RETRIES = 10;              // Agent 无回复（如模型 503 空回复）时，最多自动重发 10 次
const FIRST_WAIT_MS = 600000;        // 首轮等待窗口（容纳长任务）
const RETRY_WAIT_MS = 45000;         // 重试轮次等待窗口（失败后快速重发）
// 长任务保护：等待窗口耗尽时，若 getSessionRunningStatus 显示会话仍在运行，则续等而不是
// 重发——旧逻辑无法区分「还在干活」和「503 空回复」，长任务会被误报「未响应」并重复注入。
const LONG_TASK_HARD_CAP_MS = 30 * 60 * 1000;        // 运行超过 30 分钟：发一次超长提示，之后继续静默续等
const PROGRESS_NOTICE_INTERVAL_MS = 10 * 60 * 1000;  // 运行中续等的进度提示限频（每 10 分钟至多一条）
const ACK_DELAY_MS = 45000;                           // 注入成功后 45s 仍无回复：自动发「已开工」回执
// giveup 后孤儿 sideband 宽限：事件处理已结束，但 Agent 迟到的回复文件在宽限期内
// 落盘仍要发回飞书（旧链路直接丢弃，2026-12-12 事故中完工汇报因此永远没送达）。
const ORPHAN_GRACE_MS = 10 * 60 * 1000;               // 孤儿登记存活 10 分钟
const ORPHAN_SWEEP_MS = 30 * 1000;                    // 轮询清扫间隔（fs.watch 漏报兜底 + 过期清理）
// 同 messageId 两次注入的最小间隔，与单次注入总预算对齐：预算内的重复事件/过早重试
// 一律折叠为续等；预算耗尽后的合法 503 自愈重投（间隔必然 ≥ 预算）不受影响。
const REINJECT_MIN_GAP_MS = LONG_TASK_HARD_CAP_MS;
const SESSION_RESET_COMMANDS = ['/新对话', '/reset', '/new', '/重置对话'];
// 注入超时：sendToAgentNonBlocking 内部会 await openViewContainer，某些窗口（如 Solo 会话窗）
// 可能永不返回。没有超时会让整条链路永久挂起，sideband 超时与失败回执都不会触发。
const INJECT_TIMEOUT_MS = 8000;
// 同一阶段拿到空 sessionId 后，重试前的短延迟：等 openViewContainer 首次挂载的
// chat 视图完成 session store hydration（竞态窗口通常在百毫秒级，1s 足够覆盖）。
const INJECT_RETRY_DELAY_MS = 1000;

// 统一的注入调用：加超时 + 阶段日志；超时抛 code=BRIDGE_INJECT_TIMEOUT 的错误
async function sendToAgentCommand(inputs, options, phase) {
  const started = Date.now();
  log(`[Session] 注入(${phase}) 开始...`);
  try {
    const r = await withTimeout(
      vscode.commands.executeCommand('icube.chat.sendToAgentNonBlocking', inputs, options),
      INJECT_TIMEOUT_MS
    );
    log(`[Session] 注入(${phase}) 返回 (${Date.now() - started}ms)`);
    return r;
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg.startsWith('Timeout after ')) {
      const err = new Error(`注入超时(${phase}, ${Date.now() - started}ms): Trae 未响应发送命令`);
      err.code = 'BRIDGE_INJECT_TIMEOUT';
      throw err;
    }
    throw e;
  }
}

// 带投递验证的注入。sendToAgentNonBlocking 在本窗口无挂载会话时内部报
// "no session found"，但错误被 .catch 吞掉、命令仍 resolve 空 sessionId，
// 所以只有非空 sessionId 才能证明消息进入了可运行会话。
// 空 id 时短延迟同阶段重试一次（覆盖视图挂载 hydration 竞态）；仍空则返回
// ok:false，由上层按 reuse → panel → new 逐级升级，绝不伪造落点。
async function injectWithVerify(inputs, options, phase) {
  let lastResult = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await sendToAgentCommand(inputs, options, `${phase}#${attempt}`);
    lastResult = result;
    if (hasSessionId(result)) {
      if (attempt > 1) {
        log(`[Session] ✅ ${phase} 阶段第 ${attempt} 次注入确认投递: ${result.sessionId.substring(0, 12)}...`);
      }
      return { ok: true, result, sessionId: result.sessionId };
    }
    if (shouldRetrySameStage(attempt)) {
      log(`[Session] ⚠️ ${phase} 阶段第 ${attempt} 次注入返回空 sessionId（本窗口无挂载会话），${INJECT_RETRY_DELAY_MS}ms 后同阶段重试`);
      await sleep(INJECT_RETRY_DELAY_MS);
    }
  }
  log(`[Session] ❌ ${phase} 阶段两次注入均返回空 sessionId，升级到下一策略`);
  return { ok: false, result: lastResult, sessionId: null };
}

function log(msg) {
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const line = `[${ts}] ${msg}`;
  outputChannel.appendLine(line);
  try {
    if (PATHS) {
      fs.appendFileSync(PATHS.LOG_FILE, line + '\n');
    }
  } catch (e) { /* 忽略 */ }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms))
  ]);
}

async function healthCheck() {
  log('=== 健康检查 ===');
  log(`VSCode 版本: ${vscode.version}`);

  const criticalCommands = [
    'workbench.action.chat.toggle',
    'workbench.action.chat.submit',
    'workbench.action.chat.newChat',
    'workbench.action.chat.clear',
    'editor.action.clipboardPasteAction',
  ];

  log('');
  log('--- 关键命令存在性检查 ---');
  const allCommands = await vscode.commands.getCommands(true);
  for (const cmd of criticalCommands) {
    const exists = allCommands.includes(cmd);
    log(`  ${exists ? '[OK]' : '[MISSING]'} ${cmd}`);
  }

  log('');
  log('--- chat 相关命令（含 trae） ---');
  const chatCmds = allCommands.filter(c => /chat/i.test(c));
  log(`  共 ${chatCmds.length} 个 chat 相关命令:`);
  chatCmds.sort().forEach(c => log(`    - ${c}`));

  log('');
  log('=== 健康检查完成 ===');
  outputChannel.show(true);
  vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 健康检查完成，查看 Output 面板');
}

async function testIcubeSend() {
  log('=== 测试 icube 原生 API ===');

  const testMessage = '[xiaot1-bridge icube 测试] 请回复 pong';

  try {
    log(`测试消息: "${testMessage}"`);
    log('');

    log('[1/6] 获取初始 session ID...');
    let sessionId = await vscode.commands.executeCommand('icube.chat.getCurrentSessionId');
    log(`  当前 session: ${sessionId || '(无)'}`);

    log('[2/6] 发送消息 via icube.chat.sendToAgentNonBlocking...');
    log(`  inputs: ["${testMessage}"]`);
    log(`  选项: newSession=true (创建独立 session 避免干扰当前对话)`);
    const sendResult = await vscode.commands.executeCommand(
      'icube.chat.sendToAgentNonBlocking',
      [testMessage],
      { enableUnstableFields: true, newSession: true }
    );
    log(`  发送结果: ${JSON.stringify(sendResult)?.substring(0, 300)}`);

    log('[3/6] 获取新 session ID...');
    sessionId = await vscode.commands.executeCommand('icube.chat.getCurrentSessionId');
    log(`  新 session: ${sessionId || '(无)'}`);

    log('[4/6] 轮询 getSessionRunningStatus 等待回复...');
    const maxWait = 90000;
    const startTime = Date.now();
    let status = null;
    let pollCount = 0;
    let lastStatus = null;

    while (Date.now() - startTime < maxWait) {
      await sleep(500);
      pollCount++;
      try {
        status = await vscode.commands.executeCommand('icube.chat.getSessionRunningStatus');
        if (status !== lastStatus) {
          log(`  [轮询 ${pollCount}] status=${status}, elapsed=${Date.now() - startTime}ms`);
          lastStatus = status;
        }
        if (status === 'WaitingInput' || status === 'Idle') {
          log(`  回复完成! status=${status}`);
          break;
        }
      } catch (e) {
        if (pollCount <= 3) log(`  [轮询 ${pollCount}] 错误: ${e.message}`);
      }
    }

    if (Date.now() - startTime >= maxWait) {
      log(`  [超时] 90秒内未完成, 最后状态: ${status}`);
    }

    log('[5/6] 尝试获取回复内容...');
    try {
      const debugInfo = await vscode.commands.executeCommand('icube.chat.copyLastTurnDebugInfo');
      log(`  copyLastTurnDebugInfo: ${JSON.stringify(debugInfo)?.substring(0, 500)}`);
    } catch (e) {
      log(`  copyLastTurnDebugInfo 失败: ${e.message}`);
    }

    log('[6/6] 再次获取 session ID...');
    sessionId = await vscode.commands.executeCommand('icube.chat.getCurrentSessionId');
    log(`  最终 session: ${sessionId || '(无)'}`);

    log('');
    log('=== icube 测试完成 ===');
    log('请检查 chat 面板是否有测试消息和回复');
    outputChannel.show(true);
    vscode.window.showInformationMessage('Feishu Trae Agent Bridge: icube 测试完成，查看 Output');

  } catch (error) {
    log(`[ERROR] ${error.message}`);
    if (error.stack) log(error.stack);
    outputChannel.show(true);
    vscode.window.showErrorMessage(`icube 测试失败: ${error.message}`);
  }
}

async function probeApis() {
  log('=== 探测可用 API ===');
  log('');

  // 1. 枚举所有 icube.* 命令
  log('--- [1] 所有 icube.* 命令 ---');
  const allCmds = await vscode.commands.getCommands(true);
  const icubeCmds = allCmds.filter(c => c.startsWith('icube.')).sort();
  log(`  共 ${icubeCmds.length} 个 icube.* 命令:`);
  icubeCmds.forEach(c => log(`    - ${c}`));
  log('');

  // 2. 重点探测 chat 相关的"读取类"命令（无副作用）
  log('--- [2] 尝试调用读取类 icube.chat.* 命令 ---');
  const readCmds = [
    'icube.chat.getCurrentSessionId',
    'icube.chat.getHistory',
    'icube.chat.getMessages',
    'icube.chat.getLastReply',
    'icube.chat.getLastTurn',
    'icube.chat.getLastMessage',
    'icube.chat.getConversation',
    'icube.chat.getSession',
    'icube.chat.getSessionInfo',
    'icube.chat.listSessions',
    'icube.chat.getAllSessions',
    'icube.chat.getRunningStatus',
    'icube.chat.getSessionRunningStatus',
    'icube.chat.copyLastTurnDebugInfo',
    'icube.chat.getLastTurnDebugInfo',
    'icube.chat.export',
    'icube.chat.exportSession',
    'icube.chat.getReply',
    'icube.chat.getResponse',
  ];
  for (const cmd of readCmds) {
    try {
      const result = await vscode.commands.executeCommand(cmd);
      const str = JSON.stringify(result);
      log(`  [OK] ${cmd}: ${str ? str.substring(0, 200) : '(undefined)'}`);
    } catch (e) {
      log(`  [FAIL] ${cmd}: ${e.message.substring(0, 100)}`);
    }
  }
  log('');

  // 3. 尝试带参数的读取命令（用当前 session ID）
  log('--- [3] 带 session ID 尝试读取 ---');
  const sessionId = await vscode.commands.executeCommand('icube.chat.getCurrentSessionId');
  log(`  当前 session: ${sessionId}`);
  if (sessionId) {
    const paramCmds = [
      'icube.chat.getHistory',
      'icube.chat.getMessages',
      'icube.chat.getSession',
      'icube.chat.getSessionInfo',
      'icube.chat.getConversation',
      'icube.chat.export',
      'icube.chat.exportSession',
      'icube.chat.copySession',
      'icube.chat.readSession',
    ];
    for (const cmd of paramCmds) {
      // 尝试不同的参数形式
      const argVariants = [
        [sessionId],
        [{ sessionId }],
        [{ id: sessionId }],
        [sessionId, { limit: 10 }],
      ];
      for (const args of argVariants) {
        try {
          const result = await vscode.commands.executeCommand(cmd, ...args);
          const str = JSON.stringify(result);
          if (str && str !== 'null' && str !== 'undefined') {
            log(`  [OK] ${cmd}(${JSON.stringify(args).substring(0, 80)}): ${str.substring(0, 200)}`);
            break;
          }
        } catch (e) {
          // 静默
        }
      }
    }
  }
  log('');

  // 4. 探测 webview 相关
  log('--- [4] webview 相关探测 ---');
  const webviewCmds = allCmds.filter(c => /webview|chat.*view|view.*chat/i.test(c));
  log(`  webview 相关命令 (${webviewCmds.length}):`);
  webviewCmds.sort().forEach(c => log(`    - ${c}`));
  log('');

  // 5. 探测 output channel 相关
  log('--- [5] output channel 命令 ---');
  const outputCmds = allCmds.filter(c => /output|log/i.test(c) && /chat|trae|agent/i.test(c));
  log(`  output/log + chat 相关命令 (${outputCmds.length}):`);
  outputCmds.sort().forEach(c => log(`    - ${c}`));
  log('');

  // 6. 尝试访问 vscode.window 的 webview 相关 API
  log('--- [6] vscode.window API 探测 ---');
  const windowKeys = Object.keys(vscode.window).filter(k => /chat|webview|view|tab/i.test(k));
  log(`  vscode.window 相关属性: ${windowKeys.join(', ') || '(无)'}`);

  // 检查 window.tabGroups
  if (vscode.window.tabGroups) {
    try {
      const tabs = vscode.window.tabGroups.all;
      log(`  tabGroups: ${tabs.length} 个 group`);
      for (const group of tabs) {
        log(`    group: ${group.viewColumn}, ${group.tabs.length} tabs`);
        for (const tab of group.tabs) {
          const label = tab.label || '';
          const input = tab.input;
          const inputType = input ? input.constructor?.name || typeof input : 'null';
          log(`      - "${label}" (input: ${inputType})`);
          // 如果是 webview tab，尝试获取 webview
          if (input && typeof input === 'object') {
            const inputKeys = Object.keys(input);
            log(`        input keys: ${inputKeys.join(', ')}`);
            if (input.viewType || input.webview) {
              log(`        viewType: ${input.viewType}, has webview: ${!!input.webview}`);
            }
          }
        }
      }
    } catch (e) {
      log(`  tabGroups 探测失败: ${e.message}`);
    }
  }
  log('');

  // 7. 探测 icube 其他模块
  log('--- [7] icube 非聊天模块（可能有上下文/历史相关） ---');
  const icubeOther = icubeCmds.filter(c => !c.startsWith('icube.chat.'));
  const categories = {};
  icubeOther.forEach(c => {
    const cat = c.split('.').slice(0, 2).join('.');
    if (!categories[cat]) categories[cat] = [];
    categories[cat].push(c);
  });
  Object.keys(categories).sort().forEach(cat => {
    log(`  ${cat} (${categories[cat].length}):`);
    categories[cat].forEach(c => log(`    - ${c}`));
  });
  log('');

  // === 追加 webview 深度探测 ===
  log('');
  log('--- [8] webview 深度探测 ---');
  log('');

  // [8a] webview/view 相关命令
  log('  [8a] webview/view 相关命令:');
  const wvCmds = allCmds.filter(c => /webview|chatView|chat\.view|chat.*panel|panel.*chat/i.test(c)).sort();
  log(`    共 ${wvCmds.length} 个:`);
  wvCmds.forEach(c => log(`      - ${c}`));
  log('');

  // [8b] icube.webview.sendCommand 参数探索（加 3s 超时防卡死）
  log('  [8b] icube.webview.sendCommand 参数探索:');
  const sendCmd = 'icube.webview.sendCommand';
  const trials = [
    { label: '无参数', args: [] },
    { label: '字符串', args: ['test'] },
    { label: 'viewType 字符串', args: ['chat'] },
    { label: '对象 {command}', args: [{ command: 'ping' }] },
    { label: '对象 {viewType, command}', args: [{ viewType: 'chat', command: 'ping' }] },
    { label: '对象 {id, command}', args: [{ id: 'chat', command: 'ping' }] },
    { label: '对象 {viewId, command}', args: [{ viewId: 'chat', command: 'ping' }] },
    { label: '两参数 字符串,字符串', args: ['chat', 'ping'] },
    { label: '两参数 字符串,对象', args: ['chat', { command: 'ping' }] },
    { label: '三参数', args: ['chat', 'ping', {}] },
  ];
  for (const t of trials) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand(sendCmd, ...t.args), 3000);
      log(`    [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 150) || '(undefined)'}`);
    } catch (e) {
      const msg = (e.message || String(e)).substring(0, 150);
      if (msg.includes('timeout') || msg.includes('Timeout')) {
        log(`    [TIMEOUT] ${t.label}: 3s 超时（命令可能卡死）`);
      } else {
        log(`    [FAIL] ${t.label}: ${msg}`);
      }
    }
  }
  log('');

  // [8c] 尝试常见 chat webview viewType
  log('  [8c] 查找 chat webview viewType:');
  const possibleViewTypes = [
    'chat', 'workbench.chat', 'workbench.panel.chat',
    'icube.chat', 'icube.chatView', 'icube.ai.chat',
    'trae.chat', 'trae.panel.chat', 'workbench.view.chat',
    'workbench.view.extension.chat',
  ];
  for (const vt of possibleViewTypes) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.webview.sendCommand', vt, 'ping'), 3000);
      log(`    [OK] viewType="${vt}": ${JSON.stringify(r)?.substring(0, 100) || '(undefined)'}`);
    } catch (e) {
      const msg = (e.message || String(e)).substring(0, 120);
      if (!/not found|no such|invalid|cannot/i.test(msg)) {
        log(`    [?] viewType="${vt}": ${msg}`);
      }
    }
  }
  log('');

  // [8d] workbench.view.* 命令
  log('  [8d] workbench.view.* 命令:');
  const viewCmds = allCmds.filter(c => c.startsWith('workbench.view.')).sort();
  log(`    共 ${viewCmds.length} 个:`);
  viewCmds.forEach(c => log(`      - ${c}`));
  log('');

  // [8e] icube 中含 history/export/get/list/read 的命令
  log('  [8e] icube 中含 history/export/get/list/read 的命令:');
  const historyCmds = allCmds
    .filter(c => c.startsWith('icube.') && /history|export|get.*message|get.*reply|list.*session|read|snapshot/i.test(c))
    .sort();
  log(`    共 ${historyCmds.length} 个:`);
  historyCmds.forEach(c => log(`      - ${c}`));
  log('');

  // [8f] icube.chat.recordReplay 探索
  log('  [8f] icube.chat.recordReplay 探索:');
  const rrCmds = allCmds.filter(c => c.startsWith('icube.chat.recordReplay')).sort();
  log(`    命令: ${rrCmds.join(', ') || '(无)'}`);
  for (const cmd of rrCmds) {
    try {
      const r = await vscode.commands.executeCommand(cmd);
      log(`    [OK] ${cmd}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] ${cmd}: ${e.message.substring(0, 100)}`);
    }
  }
  log('');

  // [8g] chat snapshot 相关
  log('  [8g] chat snapshot 相关:');
  try {
    const r = await vscode.commands.executeCommand('icube.common.commands.tooling.applyChatSnapshotPatch');
    log(`    [OK] applyChatSnapshotPatch: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
  } catch (e) {
    log(`    [FAIL] applyChatSnapshotPatch: ${(e.message || String(e)).substring(0, 120)}`);
  }
  log('');

  // [9] icube.imBridge.feishu.* 探测（Trae 内置飞书桥！）
  log('  [9] icube.imBridge.feishu.* 探测:');
  const feishuCmds = allCmds.filter(c => c.startsWith('icube.imBridge.feishu')).sort();
  log(`    共 ${feishuCmds.length} 个:`);
  for (const cmd of feishuCmds) {
    const shortName = cmd.replace('icube.imBridge.feishu.', '');
    // 只读/查询类命令尝试调用
    if (/checkBound|getBot|getEvents|getSession|getWorkspace|listSession|getChannel|getEnabled|getGroup|resolveSession/.test(shortName)) {
      try {
        const r = await withTimeout(vscode.commands.executeCommand(cmd), 3000);
        log(`    [OK] ${shortName}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
      } catch (e) {
        log(`    [FAIL] ${shortName}: ${(e.message || String(e)).substring(0, 120)}`);
      }
    } else {
      log(`    [SKIP] ${shortName} (写操作，跳过)`);
    }
  }
  log('');

  // [10] webview URL / DevTools 探测
  log('  [10] webview URL / DevTools 探测:');
  const wvUrlCmds = [
    'workbench.action.webview.getWebviewUrl',
    'workbench.action.webview.openDeveloperTools',
    'workbench.action.webview.reloadWebviewAction',
    'workbench.action.webview.onPortChanges',
    'workbench.action.openWebviewInBrowser',
  ];
  for (const cmd of wvUrlCmds) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand(cmd), 3000);
      log(`    [OK] ${cmd}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] ${cmd}: ${(e.message || String(e)).substring(0, 120)}`);
    }
  }
  log('');

  // [11] icube.component.sendMessage 探测
  log('  [11] icube.component.sendMessage 探测:');
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.component.sendMessage'), 3000);
    log(`    [OK] sendMessage: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
  } catch (e) {
    log(`    [FAIL] sendMessage: ${(e.message || String(e)).substring(0, 120)}`);
  }
  log('');

  log('=== 探测完成 ===');
  outputChannel.show(true);
  vscode.window.showInformationMessage('Feishu Trae Agent Bridge: API 探测完成，查看 Output');
}

async function testChatSend() {
  log('=== 开始测试 chat 发送 (Clipboard Hack) ===');

  const testMessage = '[xiaot1-bridge MVP 测试] 请回复 pong';

  try {
    log(`测试消息: "${testMessage}"`);
    log('');

    log('[1/6] 打开 chat (workbench.action.chat.toggle)...');
    await vscode.commands.executeCommand('workbench.action.chat.toggle');
    await sleep(1200);
    log('  完成');

    log('[2/6] 写入剪贴板...');
    await vscode.env.clipboard.writeText(testMessage);
    await sleep(200);
    log('  完成');

    log('[3/6] 尝试聚焦 chat 输入框...');
    const focusCmds = [
      'workbench.action.chat.focusInput',
      'chat.focusInput',
      'workbench.action.focusChatInput',
    ];
    let focused = false;
    for (const cmd of focusCmds) {
      try {
        await vscode.commands.executeCommand(cmd);
        log(`  ${cmd} 成功`);
        focused = true;
        break;
      } catch (e) {
        // 命令不存在，继续尝试下一个
      }
    }
    if (!focused) {
      log('  未找到聚焦命令，依赖 chat 打开时自动聚焦');
    }
    await sleep(500);

    log('[4/6] 粘贴文本 (editor.action.clipboardPasteAction)...');
    await vscode.commands.executeCommand('editor.action.clipboardPasteAction');
    await sleep(600);
    log('  完成');

    log('[5/6] 提交 (workbench.action.chat.submit)...');
    await vscode.commands.executeCommand('workbench.action.chat.submit');
    log('  提交命令已发送');

    log('[6/6] 等待回复 (15秒)...');
    await sleep(15000);
    log('  等待结束');

    log('');
    log('=== 测试完成 ===');
    log('请检查 chat 面板是否有测试消息和回复');
    outputChannel.show(true);
    vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 测试完成，请检查 chat 面板');

  } catch (error) {
    log(`[ERROR] ${error.message}`);
    if (error.stack) log(error.stack);
    outputChannel.show(true);
    vscode.window.showErrorMessage(`Feishu Trae Agent Bridge 测试失败: ${error.message}`);
  }
}

async function probeFeishuBridge() {
  log('=== 探测 Trae 原生飞书桥 ===');
  log('');

  // [1] 获取配置文件路径
  log('--- [1] getChannelConfigPath ---');
  let configFilePath = null;
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.getChannelConfigPath'), 3000);
    log(`  [OK] ${JSON.stringify(r) || '(undefined)'}`);
    // 返回的是对象 {dir, file, userId}
    if (r && typeof r === 'object' && r.file) {
      // file 是 URI 格式: file:///c%3A/Users/...
      const uri = decodeURIComponent(r.file);
      const fsPath = uri.replace(/^file:\/\//, '').replace(/^\//, '');
      configFilePath = fsPath;  // 先设置路径，即使文件不存在也需要
      log(`  配置文件路径: ${fsPath}`);
      try {
        const content = fs.readFileSync(fsPath, 'utf8');
        log(`  现有配置内容:\n${content}`);
      } catch (e) {
        log(`  [INFO] 配置文件不存在，需要创建 (${e.message.substring(0, 80)})`);
      }
    } else if (typeof r === 'string' && r.length > 0) {
      configFilePath = r;
      try {
        const content = fs.readFileSync(r, 'utf8');
        log(`  现有配置内容:\n${content}`);
      } catch (e) {
        log(`  [INFO] 配置文件不存在，需要创建 (${e.message.substring(0, 80)})`);
      }
    }
  } catch (e) {
    log(`  [FAIL] ${e.message.substring(0, 120)}`);
  }
  log('');

  // [2] 探测 login 参数签名（用错误信息反推）
  log('--- [2] feishu.login 参数探索 ---');
  const loginTrials = [
    { label: '无参数', args: [] },
    { label: '字符串', args: ['test'] },
    { label: '对象 {appId}', args: [{ appId: 'test' }] },
    { label: '对象 {app_id}', args: [{ app_id: 'test' }] },
    { label: '对象 {appId, appSecret}', args: [{ appId: 'test', appSecret: 'test' }] },
    { label: '对象 {app_id, app_secret}', args: [{ app_id: 'test', app_secret: 'test' }] },
    { label: '对象 {token}', args: [{ token: 'test' }] },
    { label: '对象 {credentials}', args: [{ credentials: { appId: 'test', appSecret: 'test' } }] },
  ];
  for (const t of loginTrials) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.login', ...t.args), 3000);
      log(`  [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
    } catch (e) {
      log(`  [FAIL] ${t.label}: ${(e.message || String(e)).substring(0, 150)}`);
    }
  }
  log('');

  // [3] 探测 reply 参数签名
  log('--- [3] feishu.reply 参数探索 ---');
  const replyTrials = [
    { label: '无参数', args: [] },
    { label: '字符串', args: ['test'] },
    { label: '对象 {message}', args: [{ message: 'test' }] },
    { label: '对象 {text}', args: [{ text: 'test' }] },
    { label: '对象 {content}', args: [{ content: 'test' }] },
    { label: '对象 {sessionId, text}', args: [{ sessionId: 'test', text: 'hello' }] },
    { label: '两参数 字符串,字符串', args: ['sessionId', 'text'] },
  ];
  for (const t of replyTrials) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.reply', ...t.args), 3000);
      log(`  [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
    } catch (e) {
      log(`  [FAIL] ${t.label}: ${(e.message || String(e)).substring(0, 150)}`);
    }
  }
  log('');

  // [4] 探测 streamStart 参数签名
  log('--- [4] feishu.streamStart 参数探索 ---');
  const streamTrials = [
    { label: '无参数', args: [] },
    { label: '字符串', args: ['test'] },
    { label: '对象 {sessionId}', args: [{ sessionId: 'test' }] },
    { label: '对象 {sessionId, text}', args: [{ sessionId: 'test', text: 'hello' }] },
  ];
  for (const t of streamTrials) {
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.streamStart', ...t.args), 3000);
      log(`  [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
    } catch (e) {
      log(`  [FAIL] ${t.label}: ${(e.message || String(e)).substring(0, 150)}`);
    }
  }
  log('');

  // [5] 探测 getEnabled / setEnabled
  log('--- [5] imBridge.getEnabled / setEnabled ---');
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.getEnabled'), 3000);
    log(`  [OK] getEnabled: ${JSON.stringify(r) || '(undefined)'}`);
  } catch (e) {
    log(`  [FAIL] getEnabled: ${e.message.substring(0, 120)}`);
  }
  // 尝试 setEnabled(true)
  log('  尝试 setEnabled(true):');
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.setEnabled', true), 3000);
    log(`    [OK] setEnabled(true): ${JSON.stringify(r) || '(undefined)'}`);
  } catch (e) {
    log(`    [FAIL] setEnabled(true): ${(e.message || String(e)).substring(0, 150)}`);
  }
  log('');

  // [5b] 如果有配置文件，写入真实凭据并启用桥
  if (configFilePath) {
    log('--- [5b] 写入真实飞书配置并启用桥 ---');
    // 使用 WSL .env 中的凭据
    const realConfig = {
      appId: 'APP_ID_PLACEHOLDER',
      appSecret: 'APP_SECRET_PLACEHOLDER',
      brand: 'feishu',
      enabled: true
    };
    try {
      const path = require('path');
      const dir = path.dirname(configFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        log(`  [INFO] 已创建目录: ${dir}`);
      }
      fs.writeFileSync(configFilePath, JSON.stringify(realConfig, null, 2), 'utf8');
      log(`  [OK] 配置文件写入成功`);
      const content = fs.readFileSync(configFilePath, 'utf8');
      log(`  配置内容:\n${content}`);
    } catch (e) {
      log(`  [FAIL] 写入配置: ${e.message.substring(0, 150)}`);
    }

    // [5c] 写入后尝试启用桥
    log('  [5c] 写入配置后再次 setEnabled(true)...');
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.setEnabled', true), 5000);
      log(`    [OK] setEnabled(true): ${JSON.stringify(r) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] setEnabled: ${(e.message || String(e)).substring(0, 150)}`);
    }

    // [5d] 尝试 login
    log('  [5d] 尝试 feishu.login()...');
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.login'), 5000);
      log(`    [OK] login: ${JSON.stringify(r)?.substring(0, 300) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] login: ${(e.message || String(e)).substring(0, 150)}`);
    }

    // [5e] 检查绑定状态
    log('  [5e] 检查绑定状态...');
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.checkBound'), 3000);
      log(`    [OK] checkBound: ${JSON.stringify(r) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] checkBound: ${(e.message || String(e)).substring(0, 150)}`);
    }

    // [5e2] 如果未绑定，尝试用各种参数调用 login
    log('  [5e2] 尝试带参数 login...');
    if (configFilePath) {
      try {
        const currentConfig = fs.readFileSync(configFilePath, 'utf8');
        log(`    当前配置:\n${currentConfig}`);
      } catch (e) {
        log(`    读取配置失败: ${e.message.substring(0, 80)}`);
      }
    }
    const loginTrials = [
      { label: 'login({appId, appSecret})', args: [{ appId: 'APP_ID_PLACEHOLDER', appSecret: 'APP_SECRET_PLACEHOLDER' }] },
      { label: 'login({app_id, app_secret})', args: [{ app_id: 'APP_ID_PLACEHOLDER', app_secret: 'APP_SECRET_PLACEHOLDER' }] },
      { label: 'login({appId, appSecret, brand})', args: [{ appId: 'APP_ID_PLACEHOLDER', appSecret: 'APP_SECRET_PLACEHOLDER', brand: 'feishu' }] },
      { label: 'login("APP_ID_PLACEHOLDER", "APP_SECRET_PLACEHOLDER")', args: ['APP_ID_PLACEHOLDER', 'APP_SECRET_PLACEHOLDER'] },
    ];
    for (const t of loginTrials) {
      try {
        const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.login', ...t.args), 5000);
        log(`    [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
      } catch (e) {
        log(`    [FAIL] ${t.label}: ${(e.message || String(e)).substring(0, 150)}`);
      }
    }

    // [5e3] 尝试写入 snake_case 格式的配置
    log('  [5e3] 尝试 snake_case 格式配置...');
    const snakeConfig = {
      app_id: 'APP_ID_PLACEHOLDER',
      app_secret: 'APP_SECRET_PLACEHOLDER',
      brand: 'feishu',
      enabled: true
    };
    try {
      fs.writeFileSync(configFilePath, JSON.stringify(snakeConfig, null, 2), 'utf8');
      log(`    [OK] snake_case 配置已写入`);
      log('    [5e3b] setEnabled(true) + login...');
      await withTimeout(vscode.commands.executeCommand('icube.imBridge.setEnabled', true), 3000);
      const r2 = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.login'), 5000);
      log(`    login 结果: ${JSON.stringify(r2)?.substring(0, 200) || '(undefined)'}`);
      const r3 = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.checkBound'), 3000);
      log(`    checkBound: ${JSON.stringify(r3) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] ${e.message.substring(0, 150)}`);
    }

    // [5e4] 尝试列出所有 icube.imBridge.* 命令
    log('  [5e4] 列出所有 imBridge.* 命令...');
    try {
      const allCmds = await vscode.commands.getCommands(true);
      const imBridgeCmds = allCmds.filter(c => c.startsWith('icube.imBridge.'));
      log(`    共 ${imBridgeCmds.length} 个 imBridge.* 命令:`);
      for (const c of imBridgeCmds) {
        log(`      - ${c}`);
      }
    } catch (e) {
      log(`    [FAIL] ${(e.message || String(e)).substring(0, 150)}`);
    }

    // [5e5] 尝试 feishu.connect / feishu.authorize / feishu.oauth
    log('  [5e5] 尝试其他 feishu 连接命令...');
    const altCmds = ['icube.imBridge.feishu.connect', 'icube.imBridge.feishu.authorize', 'icube.imBridge.feishu.oauth'];
    for (const cmd of altCmds) {
      try {
        const r = await withTimeout(vscode.commands.executeCommand(cmd), 3000);
        log(`    [OK] ${cmd}: ${JSON.stringify(r)?.substring(0, 200) || '(undefined)'}`);
      } catch (e) {
        log(`    [FAIL] ${cmd}: ${(e.message || String(e)).substring(0, 120)}`);
      }
    }

    // [5f] 获取事件列表
    log('  [5f] 获取事件列表...');
    try {
      const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.getEvents'), 5000);
      log(`    [OK] getEvents: ${JSON.stringify(r)?.substring(0, 500) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] getEvents: ${(e.message || String(e)).substring(0, 150)}`);
    }

    // [5g] 探索 sessionBind 流程
    log('  [5g] 探索 sessionBind 流程...');
    const sessionBindTrials = [
      { label: 'sessionBind.login()', args: [] },
      { label: 'sessionBind.login("")', args: [''] },
      { label: 'sessionBind.login("APP_ID_PLACEHOLDER")', args: ['APP_ID_PLACEHOLDER'] },
      { label: 'sessionBind.login("APP_ID_PLACEHOLDER", "APP_SECRET_PLACEHOLDER")', args: ['APP_ID_PLACEHOLDER', 'APP_SECRET_PLACEHOLDER'] },
      { label: 'sessionBind.confirm()', args: [] },
      { label: 'sessionBind.cancel()', args: [] },
      { label: 'getWorkspaceBot()', args: [] },
      { label: 'resolveSessionByAppId()', args: [] },
      { label: 'getBotName()', args: [] },
      { label: 'getBotAvatarUrl()', args: [] },
    ];
    for (const t of sessionBindTrials) {
      try {
        const cmdName = 'icube.imBridge.feishu.' + t.label.split('(')[0];
        const r = await withTimeout(vscode.commands.executeCommand(cmdName, ...t.args), 5000);
        log(`    [OK] ${t.label}: ${JSON.stringify(r)?.substring(0, 300) || '(undefined)'}`);
      } catch (e) {
        log(`    [FAIL] ${t.label}: ${(e.message || String(e)).substring(0, 150)}`);
      }
    }

    // [5g2] 直接调用 sessionBind.login 获取原始错误（不用 withTimeout）
    log('  [5g2] 直接调用 sessionBind.login 获取原始错误...');
    try {
      const r = await vscode.commands.executeCommand('icube.imBridge.feishu.sessionBind.login');
      log(`    [OK] sessionBind.login() 原始结果: ${JSON.stringify(r)?.substring(0, 300) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] sessionBind.login() 原始错误: ${(e.message || String(e)).substring(0, 200)}`);
      // 检查错误详情
      if (e && e.stack) {
        log(`    [STACK] ${e.stack.substring(0, 300)}`);
      }
    }

    // [5g3] 尝试 feishu.login 不带 timeout
    log('  [5g3] 直接调用 feishu.login 获取原始错误...');
    try {
      const r = await vscode.commands.executeCommand('icube.imBridge.feishu.login');
      log(`    [OK] feishu.login() 原始结果: ${JSON.stringify(r)?.substring(0, 300) || '(undefined)'}`);
    } catch (e) {
      log(`    [FAIL] feishu.login() 原始错误: ${(e.message || String(e)).substring(0, 200)}`);
    }

    // [5g4] 尝试 lark-cli 工具
    log('  [5g4] 探索 lark-cli 工具...');
    const larkCliPath = PATHS?.LARK_CLI || findLarkCli();
    try {
      if (larkCliPath && fs.existsSync(larkCliPath)) {
        log(`    [FOUND] lark-cli.exe 存在`);
        log(`    路径: ${larkCliPath}`);
      } else {
        log(`    [NOT FOUND] lark-cli.exe 不存在`);
      }
    } catch (e) {
      log(`    [ERROR] ${e.message.substring(0, 80)}`);
    }

    // [5g5] 尝试读取 .app.json
    log('  [5g5] 读取 .app.json...');
    try {
      const os = require('os');
      const appJsonPath = path.join(os.homedir(), '.trae-cn', 'plugins', 'trae-remote-official', 'lark', '.app.json');
      if (fs.existsSync(appJsonPath)) {
        const content = fs.readFileSync(appJsonPath, 'utf8');
        log(`    [FOUND] .app.json:\n${content.substring(0, 500)}`);
      } else {
        log(`    [NOT FOUND] .app.json 不存在`);
      }
    } catch (e) {
      log(`    [ERROR] ${e.message.substring(0, 80)}`);
    }

    // [5h] 探索 IM_BRIDGE_CONFIG 环境变量
    log('  [5h] 探索 IM_BRIDGE_CONFIG 环境变量...');
    const os = require('os');
    const homeDir = os.homedir();
    const envPaths = [
      path.join(homeDir, '.trae-cn', 'im_bridge_config.json'),
      path.join(homeDir, '.trae-cn', 'im_bridge_config.json'),
      path.join(homeDir, '.trae-cn', 'plugins', 'trae-remote-official', 'im_bridge_config.json'),
    ];
    for (const p of envPaths) {
      try {
        if (fs.existsSync(p)) {
          const content = fs.readFileSync(p, 'utf8');
          log(`    [FOUND] ${p}:\n${content.substring(0, 300)}`);
        } else {
          log(`    [NOT FOUND] ${p}`);
        }
      } catch (e) {
        log(`    [ERROR] ${p}: ${e.message.substring(0, 80)}`);
      }
    }
    // 搜索包含 IM_BRIDGE 的文件
    log('  [5h2] 搜索 .trae-cn 下的 im_bridge 相关文件...');
    try {
      const baseDir = path.join(homeDir, '.trae-cn');
      const files = fs.readdirSync(baseDir);
      for (const f of files) {
        if (f.toLowerCase().includes('bridge') || f.toLowerCase().includes('im_bridge')) {
          log(`    [FOUND] ${f}`);
        }
      }
      // 搜索 plugins 目录
      const pluginsDir = path.join(baseDir, 'plugins');
      if (fs.existsSync(pluginsDir)) {
        const plugins = fs.readdirSync(pluginsDir);
        for (const p of plugins) {
          log(`    插件: ${p}`);
          const pluginPath = path.join(pluginsDir, p);
          try {
            const subFiles = fs.readdirSync(pluginPath, { recursive: true });
            for (const sf of subFiles) {
              if (typeof sf === 'string' && (sf.includes('bridge') || sf.includes('im_bridge') || sf.includes('config'))) {
                log(`      [MATCH] ${sf}`);
              }
            }
          } catch (e) {}
        }
      }
    } catch (e) {
      log(`    [ERROR] 搜索失败: ${e.message.substring(0, 100)}`);
    }
  } else {
    log('--- [5b] 跳过: configFilePath 为 null ---');
  }
  log('');

  // [6] 再次检查绑定状态
  log('--- [6] checkBound (绑定状态) ---');
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.imBridge.feishu.checkBound'), 3000);
    log(`  [OK] checkBound: ${JSON.stringify(r) || '(undefined)'}`);
  } catch (e) {
    log(`  [FAIL] checkBound: ${e.message.substring(0, 120)}`);
  }
  log('');

  // [7] getProductDataFolderPath（查找 Trae 数据目录，可能含配置）
  log('--- [7] getProductDataFolderPath ---');
  try {
    const r = await withTimeout(vscode.commands.executeCommand('icube.common.commands.getProductDataFolderPath'), 3000);
    log(`  [OK] ${JSON.stringify(r) || '(undefined)'}`);
  } catch (e) {
    log(`  [FAIL] ${e.message.substring(0, 120)}`);
  }
  log('');

  log('=== 飞书桥探测完成 ===');
  outputChannel.show(true);
  vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 飞书桥探测完成，查看 Output');
}

// ========== 完整飞书桥接链路 ==========

async function startFullBridge(opts) {
  const isRestart = !!(opts && opts.isRestart === true);
  log(isRestart ? '=== [保活] 自动重启完整飞书桥接 ===' : '=== 启动完整飞书桥接 ===');

  // 清除手动停止标志（允许后续保活自动重启）
  bridgeManuallyStopped = false;

  // 重新探测 lark-cli 路径（兼容 Trae 升级后版本目录变化）
  const detected = findLarkCli();
  if (detected) {
    if (detected !== PATHS.LARK_CLI) log(`[lark-cli] 自动探测到路径: ${detected}`);
    PATHS.LARK_CLI = detected;
  }

  // 确保 session 状态已从文件恢复（覆盖 activate 之后可能的变更）
  loadSessionState();

  if (isBridgeRunning) {
    log('桥接已在运行，先停止...');
    stopFullBridge({ keepLock: true });
    await sleep(1000);
    bridgeManuallyStopped = false;  // stopFullBridge 会置 true，这里重新清除
  }

  // 单实例锁：多 extension host 并发 activate 时，只有持锁者启动 consume
  if (!bridgeLockHeld && !acquireBridgeLock()) {
    log('[单实例] 另一实例正在运行桥接，本实例不启动 consume（避免重复事件/重复回复）');
    isBridgeRunning = false;
    return false;
  }

  // 创建 replies 目录
  if (!fs.existsSync(PATHS.REPLIES_DIR)) {
    fs.mkdirSync(PATHS.REPLIES_DIR, { recursive: true });
    log(`创建 replies 目录: ${PATHS.REPLIES_DIR}`);
  }

  // 清理旧的 sideband 文件（仅手动启动时清理；自动重启时保留，避免误删正在处理的回复）
  if (!isRestart) {
    try {
      const oldFiles = fs.readdirSync(PATHS.REPLIES_DIR);
      for (const f of oldFiles) {
        fs.unlinkSync(path.join(PATHS.REPLIES_DIR, f));
      }
      log(`清理 ${oldFiles.length} 个旧 sideband 文件`);
    } catch (e) { /* 忽略 */ }
  } else {
    log('[保活] 自动重启，跳过 sideband 文件清理');
  }

  // 先回放磁盘上的孤儿登记，再启动监听/轮询：保证上一进程未走完宽限期的
  // 迟到 sideband 在本进程一上线就处于受监护状态（跨重启持久化，2026-12-12）。
  attachOrphanPersistence();
  // 启动 fs.watch 目录监听（零延迟检测 sideband 文件）
  setupReplyWatcher();
  // 启动孤儿 sideband 轮询清扫（fs.watch 漏报兜底 + 宽限过期清理）
  startOrphanSweeper();

  // 启动 lark-cli event consume
  const args = [
    '--profile', PATHS.LARK_PROFILE,
    'event', 'consume', 'im.message.receive_v1',
    '--as', 'bot',
    '--timeout', PATHS.BRIDGE_TIMEOUT
  ];

  // 启动前清理上一轮可能残留的孤儿 lark-cli（Trae 异常退出时会残留）
  await killOrphanLarkCli();

  log(`启动 lark-cli: ${PATHS.LARK_CLI} ${args.join(' ')}`);
  bridgeProcess = spawn(PATHS.LARK_CLI, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  isBridgeRunning = true;

  // 记录当前 PID，供下次启动清理孤儿进程
  try {
    fs.writeFileSync(PATHS.BRIDGE_PID_FILE, String(bridgeProcess.pid), 'utf8');
  } catch (e) { /* 忽略 */ }

  log(`lark-cli event consume 已启动 (PID: ${bridgeProcess.pid})`);
  log('等待飞书消息...');
  log('发送 "Feishu Trae Agent Bridge: Stop Full Bridge" 命令停止');
  log('');

  // 监听 stdout（事件 JSON）
  let stdoutBuffer = '';
  let eventCount = 0;
  bridgeProcess.stdout.on('data', (data) => {
    stdoutBuffer += data.toString();
    let lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop();  // 保留最后一行（可能不完整）
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('{')) {
        try {
          const event = JSON.parse(trimmed);
          eventCount++;
          const eventId = event.event_id?.substring(0, 16) || 'unknown';
          const msgType = event.message_type || 'unknown';
          const content = event.content?.substring(0, 50) || '';
          log(`[lark-cli] [事件#${eventCount}] 收到事件: eventId=${eventId}..., type=${msgType}, content="${content}"`);
          enqueueEvent(event);
        } catch (e) {
          // 非 JSON，忽略
          log(`[lark-cli] 解析 stdout JSON 失败: ${e.message?.substring(0, 80)}, line="${trimmed?.substring(0, 80)}"`);
        }
      }
    }
  });

  bridgeProcess.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    if (msg) log(`[lark-cli] ${msg}`);
    // 连接成功 → 重置退避计数
    if (msg.includes('connected') || msg.includes('ready event_key')) {
      if (bridgeRestartAttempts > 0) {
        log(`[保活] 连接已恢复，重置重启计数 (原 ${bridgeRestartAttempts} 次)`);
        bridgeRestartAttempts = 0;
      }
    }
  });

  bridgeProcess.on('error', (err) => {
    log(`[保活] lark-cli 进程错误: ${err.message}`);
    isBridgeRunning = false;
    bridgeProcess = null;
    if (!bridgeManuallyStopped) scheduleBridgeRestart(-1, 'spawn-error');
  });

  bridgeProcess.on('exit', (code, signal) => {
    log(`lark-cli event consume 已退出 (code: ${code}, signal: ${signal})`);
    isBridgeRunning = false;
    bridgeProcess = null;
    // 非手动停止 → 自动重启（保活）
    if (bridgeManuallyStopped) {
      log('[保活] 手动停止，不自动重启');
    } else {
      scheduleBridgeRestart(code, signal);
    }
  });

  // 启动队列处理器
  processQueue();

  outputChannel.show(true);
  vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 完整桥接已启动，等待飞书消息');
}

function stopFullBridge(opts) {
  const keepLock = !!(opts && opts.keepLock === true);
  // 标记为手动停止：阻止保活机制自动重启
  bridgeManuallyStopped = true;
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer);
    bridgeRestartTimer = null;
    log('[保活] 已取消待执行的重启');
  }
  cleanupReplyWatcher();
  if (bridgeProcess) {
    log('停止 lark-cli event consume...');
    try {
      bridgeProcess.kill();
    } catch (e) { /* 忽略 */ }
    bridgeProcess = null;
    isBridgeRunning = false;
    log('桥接已停止');
    vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 桥接已停止');
  } else {
    log('桥接未运行');
  }
  messageQueue = [];
  isProcessing = false;
  if (!keepLock) releaseBridgeLock();
}

// 内置适配器：飞书。传输逻辑仍在本扩展原位（startFullBridge/stopFullBridge），此处仅包一层描述符注册进网关。
const feishuAdapter = {
  id: 'feishu',
  configure() { /* 预留：适配器级配置 */ },
  start() { return startFullBridge(); },
  stop() { return stopFullBridge(); }
};

// 保活：安排自动重启（指数退避，最长 BRIDGE_RESTART_MAX_DELAY）
function scheduleBridgeRestart(code, signal) {
  if (bridgeManuallyStopped) {
    log('[保活] 已手动停止，不重启');
    return;
  }
  if (bridgeRestartTimer) {
    log('[保活] 已有待执行的重启计划，跳过');
    return;
  }
  bridgeRestartAttempts++;
  const delay = Math.min(
    BRIDGE_RESTART_BASE_DELAY * Math.pow(2, bridgeRestartAttempts - 1),
    BRIDGE_RESTART_MAX_DELAY
  );
  log(`[保活] lark-cli 已退出 (code=${code}, signal=${signal})，${delay}ms 后自动重启 (第 ${bridgeRestartAttempts} 次)`);
  bridgeRestartTimer = setTimeout(() => {
    bridgeRestartTimer = null;
    if (bridgeManuallyStopped) {
      log('[保活] 定时器触发时已手动停止，取消重启');
      return;
    }
    if (isBridgeRunning) {
      log('[保活] 桥接已在运行，取消本次重启');
      return;
    }
    log('[保活] 正在自动重启桥接...');
    startFullBridge({ isRestart: true }).catch((e) => log(`[保活] 自动重启失败: ${e.message}`));
  }, delay);
}

// ========== 孤儿进程清理 ==========
// Trae 异常退出时子进程 lark-cli 可能残留，导致下次启动出现双连接（消息重复）。
// 策略：启动前读取上次记录的 PID，先校验其进程名确为 lark-cli.exe 再清理，避免误杀被回收的 PID。
function execFileAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

// 查询指定 PID 的进程名；进程不存在时返回 null
function getProcessName(pid) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const line = stdout.trim();
      if (!line || line.startsWith('INFO:')) return resolve(null);
      const m = line.match(/^"([^"]+)"/);
      resolve(m ? m[1] : null);
    });
  });
}

async function killOrphanLarkCli() {
  let oldPid = null;
  try {
    if (fs.existsSync(PATHS.BRIDGE_PID_FILE)) {
      oldPid = parseInt(fs.readFileSync(PATHS.BRIDGE_PID_FILE, 'utf8').trim(), 10);
    }
  } catch (e) { /* 忽略 */ }

  if (!oldPid || Number.isNaN(oldPid)) {
    log('[孤儿清理] 无历史 PID 记录，跳过');
    return;
  }

  const name = await getProcessName(oldPid);
  if (!name) {
    log(`[孤儿清理] 历史 PID ${oldPid} 已不存在，无需清理`);
    return;
  }
  if (!name.toLowerCase().includes('lark-cli')) {
    log(`[孤儿清理] 历史 PID ${oldPid} 现为 "${name}"，非 lark-cli，跳过（避免误杀）`);
    return;
  }

  log(`[孤儿清理] 发现残留 lark-cli 进程 (PID ${oldPid})，正在清理...`);
  try {
    await execFileAsync('taskkill', ['/F', '/PID', String(oldPid)]);
    log(`[孤儿清理] ✅ 残留进程 PID ${oldPid} 已清理`);
  } catch (e) {
    log(`[孤儿清理] 清理失败: ${e.message}`);
  }
}

function setupReplyWatcher() {
  if (replyWatcher) return;
  try {
    replyWatcher = fs.watch(PATHS.REPLIES_DIR, { persistent: false }, (eventType, filename) => {
      if (!filename) return;
      if (filename.endsWith('.txt')) {
        log(`[fs.watch] 检测到文件事件: type=${eventType}, filename=${filename}`);
        watchDetectedFiles.add(filename);
        // giveup 后的迟到 sideband：主事件循环已结束，由孤儿通道直接投递
        if (orphanReplies.isLive(filename)) {
          deliverOrphanReply(filename);
        }
      }
    });
    log(`[fs.watch] replies 目录监听器已启动 (dir=${PATHS.REPLIES_DIR})`);
  } catch (e) {
    log(`[fs.watch] 启动失败: ${e.message}`);
  }
}

function cleanupReplyWatcher() {
  if (replyWatcher) {
    try { replyWatcher.close(); } catch (e) { /* 忽略 */ }
    replyWatcher = null;
    watchDetectedFiles.clear();
    log('[fs.watch] 目录监听器已关闭');
  }
  if (orphanSweepTimer) {
    clearInterval(orphanSweepTimer);
    orphanSweepTimer = null;
    orphanInFlight.clear();
    log('[ORPHAN] 轮询清扫器已关闭');
  }
}

/**
 * sideband 文件双读一致性校验（模块级共享口径）：
 * 50ms 内两次读取长度一致才认定写入完成，否则返回 null 等下一轮。
 * handleFeishuEvent 内嵌的 tryReadSideband 与孤儿投递通道共用本函数。
 */
async function readStableSideband(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const firstRead = fs.readFileSync(filePath, 'utf8').trim();
    if (!firstRead) return null;
    await sleep(50);
    if (!fs.existsSync(filePath)) return null;
    const secondRead = fs.readFileSync(filePath, 'utf8').trim();
    if (secondRead && secondRead.length === firstRead.length) {
      return secondRead;
    }
    log(`[sideband] 文件仍在写入中: 首次${firstRead.length}字节, 二次${secondRead.length}字节, 等待下一轮 (${path.basename(filePath)})`);
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * 投递 giveup 后迟到的孤儿 sideband（TRA-2632 桥事故兜底 1）。
 * 由 fs.watch 回调与定时轮询器共同驱动；in-flight 去重保证只投递一次，
 * 文件校验复用 readStableSideband 的双读一致性口径，未就绪时保留登记等下一轮。
 */
async function deliverOrphanReply(fileName) {
  if (!orphanReplies.isLive(fileName) || orphanInFlight.has(fileName)) {
    return;
  }
  const record = orphanReplies.get(fileName);
  if (!record) return;
  orphanInFlight.add(fileName);
  try {
    const content = await readStableSideband(record.filePath);
    if (content === null) {
      // 文件未落盘/仍在写/已过期：存活期内留给下一次 watch 事件或轮询
      if (!orphanReplies.isLive(fileName)) {
        orphanReplies.consume(fileName);
      }
      return;
    }
    orphanReplies.consume(fileName);
    try { fs.unlinkSync(record.filePath); } catch (e) { /* 已被删则忽略 */ }
    log(`[ORPHAN] 迟到 sideband 校验通过，发回飞书: ${fileName}, ${content.length} 字符`);
    await sendFeishuReply(content, record.chatId || null);
  } catch (e) {
    log(`[ORPHAN] 投递失败（保留登记等待轮询）: ${fileName}, ${e.message}`);
  } finally {
    orphanInFlight.delete(fileName);
  }
}

/**
 * 孤儿登记轮询器：fs.watch 在某些落盘时序下会漏报，定时扫描存活登记兜底，
 * 同时清理已过宽限期的登记，避免 Map 无限增长。
 */
function startOrphanSweeper() {
  if (orphanSweepTimer) return;
  orphanSweepTimer = setInterval(() => {
    try {
      for (const record of orphanReplies.prune()) {
        log(`[ORPHAN] 宽限到期未等到 sideband，清理登记: ${path.basename(record.filePath)}`);
      }
      for (const [fileName, record] of orphanReplies.liveEntries()) {
        if (fs.existsSync(record.filePath)) {
          deliverOrphanReply(fileName);
        }
      }
    } catch (e) {
      log(`[ORPHAN] 轮询清扫异常: ${e.message}`);
    }
  }, ORPHAN_SWEEP_MS);
  if (typeof orphanSweepTimer.unref === 'function') orphanSweepTimer.unref();
  log(`[ORPHAN] 轮询清扫器已启动 (interval=${ORPHAN_SWEEP_MS}ms, grace=${ORPHAN_GRACE_MS / 60000}min)`);
}

/**
 * 挂载孤儿登记的 JSON 持久化并回放磁盘快照（跨重启存活，2026-12-12）。
 * 幂等：桥在同宿主进程内保活重启时会再次调用，快照按 fileName 合并、磁盘为准。
 * IO 失败只记日志：持久化是韧性增强，任何磁盘异常都不得阻断事件主链路。
 */
function attachOrphanPersistence() {
  const storeFile = PATHS.ORPHAN_STORE_FILE;
  let entries = [];
  try {
    entries = readOrphanStore(storeFile);
  } catch (e) {
    log(`[ORPHAN] 持久化快照读取失败，以空表启动: ${e.message}`);
    entries = [];
  }
  const { loaded, skipped } = orphanReplies.loadSnapshot(entries);
  if (loaded > 0 || skipped > 0) {
    log(`[ORPHAN] 持久化快照回放: 恢复 ${loaded} 条孤儿登记，跳过畸形条目 ${skipped} 条 (${storeFile})`);
  }
  orphanReplies.setPersist((snapshot) => {
    try {
      if (snapshot.length === 0) {
        if (removeOrphanStore(storeFile)) {
          log('[ORPHAN] 登记已清空，移除孤儿快照文件');
        }
        return;
      }
      const { bytes } = writeOrphanStoreAtomic(storeFile, snapshot);
      log(`[ORPHAN] 孤儿登记已持久化: ${snapshot.length} 条, ${bytes} 字节`);
    } catch (e) {
      log(`[ORPHAN] 持久化写入失败（不影响内存态运行）: ${e.message}`);
    }
  });
  log('[ORPHAN] 持久化回调已挂载（跨重启宽限窗口生效）');
}

function enqueueEvent(event) {
  const eventId = event.event_id;
  const messageId = event.message_id;
  const content = event.content;
  const senderId = event.sender_id;

  const now = Date.now();
  timingMap.set(messageId, { t0: now, eventId });
  log(`[enqueueEvent] [PERF] T0 事件接收: ${now}ms, messageId=${messageId?.substring(0, 16)}..., eventId=${eventId?.substring(0, 16)}..., 内容长度=${content?.length || 0}`);
  log(`[enqueueEvent] 开始处理事件: eventId=${eventId?.substring(0, 16)}..., messageId=${messageId?.substring(0, 16)}..., content="${content?.substring(0, 50)}"`);

  // 去重
  if (processedEventIds.has(eventId)) {
    log(`[enqueueEvent] [SKIP] 重复事件，已处理过: ${eventId?.substring(0, 16)}...`);
    return;
  }
  processedEventIds.add(eventId);
  log(`[enqueueEvent] 事件去重检查通过，已加入处理集合 (集合大小: ${processedEventIds.size})`);

  // 限制去重集合大小
  if (processedEventIds.size > 100) {
    const arr = Array.from(processedEventIds);
    processedEventIds = new Set(arr.slice(-50));
    log(`[enqueueEvent] 去重集合已裁剪: ${arr.length} → ${processedEventIds.size}`);
  }

  // 清理超过 5 分钟的 timingMap 旧条目
  if (timingMap.size > 20) {
    const now = Date.now();
    let cleaned = 0;
    for (const [key, val] of timingMap) {
      if (val.t0 && now - val.t0 > 300000) {
        timingMap.delete(key);
        cleaned++;
      }
    }
    if (cleaned > 0) log(`[enqueueEvent] timingMap 清理: 删除 ${cleaned} 条过期条目, 剩余 ${timingMap.size} 条`);
  }

  log(`[收到] 飞书消息: "${content}" (event: ${eventId?.substring(0, 8)}..., from: ${senderId?.substring(0, 10)}...)`);
  messageQueue.push(event);
  log(`[队列] 事件已入队，当前 ${messageQueue.length} 条待处理 (eventId=${eventId?.substring(0, 16)}...)`);
  processQueue();
}

async function processQueue() {
  if (isProcessing) {
    log(`[processQueue] 已有任务在处理中，跳过 (队列剩余: ${messageQueue.length})`);
    return;
  }
  isProcessing = true;
  log(`[processQueue] 开始处理队列，共 ${messageQueue.length} 条待处理`);

  let processedCount = 0;
  let errorCount = 0;

  while (messageQueue.length > 0) {
    const event = messageQueue.shift();
    processedCount++;
    const eventId = event?.event_id?.substring(0, 16) || 'unknown';
    const messageId = event?.message_id?.substring(0, 16) || 'unknown';
    log(`[processQueue] [${processedCount}] 处理事件: eventId=${eventId}..., messageId=${messageId}..., 队列剩余: ${messageQueue.length}`);

    try {
      await handleFeishuEvent(event);
      log(`[processQueue] [${processedCount}] ✅ 事件处理完成: eventId=${eventId}...`);
    } catch (e) {
      errorCount++;
      log(`[processQueue] [${processedCount}] ❌ 事件处理失败: eventId=${eventId}..., error=${e.message?.substring(0, 100)}`);
      if (event?.message_id) {
        try {
          const errMsg = `处理失败: ${e.message?.substring(0, 100) || '未知错误'}`;
          log(`[processQueue] [${processedCount}] 发送错误回复到飞书: ${errMsg}`);
          await sendFeishuReply(errMsg);
        } catch (sendErr) {
          log(`[processQueue] [${processedCount}] ❌ 错误回复发送也失败: ${sendErr.message?.substring(0, 80)}`);
        }
      }
    }
  }

  log(`[processQueue] 队列处理完成: 处理 ${processedCount} 条, 成功 ${processedCount - errorCount}, 失败 ${errorCount}`);
  isProcessing = false;
}

// ========== Session 状态持久化（文件存储，重启恢复） ==========

function loadSessionState() {
  log(`[Session] [load] 开始从文件加载 session 状态: ${PATHS.SESSION_STATE_FILE}`);
  try {
    const fileExists = fs.existsSync(PATHS.SESSION_STATE_FILE);
    log(`[Session] [load] 文件存在: ${fileExists}`);

    if (!fileExists) {
      log(`[Session] [load] session_state.json 不存在，跳过加载 (首次启动或已被清理)`);
      return false;
    }

    const rawContent = fs.readFileSync(PATHS.SESSION_STATE_FILE, 'utf8');
    log(`[Session] [load] 文件原始内容 (${rawContent.length} 字符): ${rawContent.substring(0, 200)}`);

    const data = JSON.parse(rawContent);
    log(`[Session] [load] JSON 解析成功, 顶层键: ${Object.keys(data).join(', ')}`);

    // 兼容：旧版单会话格式（顶层 feishuSessionId）无法判断归属哪个对话，忽略并空状态启动
    if (!data || !data.chats || typeof data.chats !== 'object') {
      log(`[Session] [load] ⚠️ 无 chats 映射（旧格式或空文件），按空状态启动`);
      return false;
    }

    const now = Date.now();
    let restored = 0;
    for (const [chatKey, entry] of Object.entries(data.chats)) {
      if (!entry || !entry.sessionId) continue;
      if (entry.lastUsed && now - entry.lastUsed > SESSION_RESET_TIMEOUT) {
        log(`[Session] [load] 对话 ${chatKey.substring(0, 12)}... 的 session 已超时，丢弃`);
        continue;
      }
      chatSessions.set(chatKey, { sessionId: entry.sessionId, lastUsed: entry.lastUsed || 0 });
      restored++;
    }
    log(`[Session] [load] ✅ 恢复 ${restored} 个对话的 session 映射`);
    return restored > 0;
  } catch (e) {
    log(`[Session] [load] ❌ 加载失败: ${e.message}`);
    log(`[Session] [load] 错误堆栈: ${e.stack?.substring(0, 300) || '无'}`);
    return false;
  }
}

function saveSessionState() {
  log(`[Session] [save] 开始持久化 session 状态 (${chatSessions.size} 个对话)`);

  try {
    if (chatSessions.size === 0) {
      log(`[Session] [save] ⚠️ 无对话 session，跳过保存`);
      return;
    }

    const chats = {};
    for (const [chatKey, entry] of chatSessions) {
      if (entry && entry.sessionId) chats[chatKey] = { sessionId: entry.sessionId, lastUsed: entry.lastUsed || 0 };
    }
    const data = { version: 2, chats, savedAt: Date.now() };

    const jsonStr = JSON.stringify(data, null, 2);
    log(`[Session] [save] 准备写入 JSON (${jsonStr.length} 字符): ${jsonStr.substring(0, 200)}`);

    const dir = path.dirname(PATHS.SESSION_STATE_FILE);
    if (!fs.existsSync(dir)) {
      log(`[Session] [save] 目录不存在，创建: ${dir}`);
      fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(PATHS.SESSION_STATE_FILE, jsonStr);
    log(`[Session] [save] ✅ 写入成功: ${PATHS.SESSION_STATE_FILE}`);

    // 验证写入
    const verify = fs.readFileSync(PATHS.SESSION_STATE_FILE, 'utf8');
    log(`[Session] [save] 验证: 读回 ${verify.length} 字符, 与写入一致=${verify === jsonStr}`);
  } catch (e) {
    log(`[Session] [save] ❌ 保存失败: ${e.message}`);
    log(`[Session] [save] 错误堆栈: ${e.stack?.substring(0, 300) || '无'}`);
  }
}

function clearSessionState() {
  log(`[Session] [clear] 开始清除 session_state.json`);
  chatSessions.clear();
  try {
    if (fs.existsSync(PATHS.SESSION_STATE_FILE)) {
      fs.unlinkSync(PATHS.SESSION_STATE_FILE);
      log(`[Session] [clear] ✅ 文件已删除: ${PATHS.SESSION_STATE_FILE}`);
    } else {
      log(`[Session] [clear] 文件不存在，无需清除`);
    }
  } catch (e) {
    log(`[Session] [clear] ❌ 清除失败: ${e.message}`);
  }
}

// ========== 飞书 Session 管理函数 ==========

// chatKey 缺省时重置全部对话（命令面板手动重置）；否则只重置指定对话
function resetFeishuSession(reason, chatKey) {
  if (chatKey) {
    const oldId = chatSessions.get(chatKey)?.sessionId || null;
    chatSessions.delete(chatKey);
    saveSessionState();
    log(`[Session] 重置对话 ${chatKey.substring(0, 12)} 的 session (原因: ${reason || '未说明'})${oldId ? ', 旧 session: ' + oldId.substring(0, 12) + '...' : ''}`);
  } else {
    clearSessionState();
    log(`[Session] 重置全部对话 session (原因: ${reason || '未说明'})`);
  }
}

async function trySendToAgent(message, sidebandFile, chatKey, rawContent) {
  const key = chatKey || DEFAULT_CHAT_KEY;
  // 1. 检查是否为 session 重置指令（比对用户原始输入，而非包装后的 agent 消息）
  const strippedMsg = (rawContent || '').trim();
  if (SESSION_RESET_COMMANDS.some(cmd => strippedMsg === cmd)) {
    resetFeishuSession('用户指令', chatKey);
    pendingNewChats.add(key);  // 下一条消息强制新建，避免被“复用当前面板会话”策略抢回旧话题
    return { resetCommand: true, replyText: '已重置对话，新消息将创建新 session' };
  }

  // 2. 检查 session 超时（阈值已放宽到 12 小时，正常使用不会因间隔而丢上下文）
  if (feishuSessionId && Date.now() - feishuSessionLastUsed > SESSION_RESET_TIMEOUT) {
    resetFeishuSession(`超时 (${SESSION_RESET_TIMEOUT / 3600000}小时无消息)`, chatKey);
    pendingNewChats.add(key);  // 超时后同样强制新建
  }

  // 强制新建标记：仅 /new、重置或超时后的首条消息为 true
  const forceNew = pendingNewChats.has(key);

  // 3. 复用已有 session —— 关键约束：agent 只在「当前聚焦的面板会话」里运行。
  //    定向发往后台存档会话只会写入历史、不触发 agent（返回无 sessionId）。
  //    因此策略：仅当确认落到「能运行的会话」才算复用成功；否则回退到当前聚焦面板保证一定回复。
  let sendResult = null;
  let currentSession = null;
  let landedSessionId = null;   // 本条消息最终确认落入的 session
  try {
    // 同一条 icube 命令通道：上一次挂起的 openViewContainer 可能让后续命令全部不返回，
    // 因此连只读的 getCurrentSessionId 也必须加超时，否则整条链路仍会永久挂起。
    currentSession = (await withTimeout(
      vscode.commands.executeCommand('icube.chat.getCurrentSessionId'),
      3000
    )) || null;
  } catch (e) {
    const probeMsg = e?.message || String(e);
    log(`[Session] 读取当前会话失败: ${probeMsg.substring(0, 50)}`);
    if (probeMsg.startsWith('Timeout after ')) {
      const err = new Error('注入超时(probe, 3000ms): getCurrentSessionId 无返回，icube 命令通道可能已被上一次挂起的注入阻塞');
      err.code = 'BRIDGE_INJECT_TIMEOUT';
      return { injectTimeout: err };
    }
  }
  if (forceNew) {
    log('[Session] 已标记强制新建（/new 或重置）');
  } else {
    log(`[Session] 当前面板会话: ${currentSession ? currentSession.substring(0, 12) + '...' : '(无)'}；已存 session: ${feishuSessionId ? feishuSessionId.substring(0, 12) + '...' : '(无)'}`);
  }

  // A. 有存档且未强制新建 → 复用
  // 注意：sendToAgentNonBlocking 的实现不读 options.sessionId，它只发给本窗口
  // getCurrentSession()，支持的选项只有 newSession/agentName/modelName；传 sessionId
  // 仅作前向兼容。命令在本窗口无挂载会话时会吞掉 "no session found" 并 resolve 空 id，
  // 所以这里只认非空返回 id——空 id 一律视为未投递，升级到面板/新建策略，禁止粉饰。
  let reused = false;
  let injectTimeout = null;    // 注入超时：同一窗口后续策略也会超时，需立即终止
  if (feishuSessionId && !forceNew) {
    const samePanel = currentSession === feishuSessionId;
    log(`[Session] 复用存档 session: ${feishuSessionId.substring(0, 12)}...${samePanel ? '（即当前面板）' : ''}`);
    try {
      const v = await injectWithVerify(
        [message],
        { enableUnstableFields: true, sessionId: feishuSessionId },
        'reuse'
      );
      if (v.ok) {
        sendResult = v.result;
        reused = true;
        landedSessionId = v.sessionId;
        if (v.sessionId === feishuSessionId) {
          log('[Session] ✅ 复用成功（已确认投递到存档会话）');
        } else {
          // 非空 id 即证明消息进入了本窗口的可运行会话；以真实落点更新映射，
          // 不再保留可能已跨窗口失效的存档 id（跨窗口时旧存档本来就够不着）。
          log(`[Session] ✅ 消息确认投递到本窗口活动会话 ${v.sessionId.substring(0, 12)}...（与存档不同，以真实落点更新映射）`);
        }
      } else {
        log('[Session] ⚠️ 复用阶段未确认投递（空 sessionId）→ 升级到面板/新建策略');
      }
    } catch (e) {
      log(`[Session] 复用发送失败: ${e.message?.substring(0, 60)}`);
      if (e.code === 'BRIDGE_INJECT_TIMEOUT') injectTimeout = e;
    }
  }

  // 注超时后，同一窗口的回退/新建策略同样会超时 → 直接终止，交给上层回执
  if (injectTimeout) {
    log('[Session] ❌ 注入超时：跳过回退与新建策略（同一扩展宿主内的重试也会超时）');
    return { injectTimeout };
  }

  // B. 复用未成功 → 回退：优先发到「当前聚焦面板」（agent 必运行）；无面板/回退失败才新建
  if (!reused) {
    if (!forceNew && currentSession) {
      log(`[Session] ⚠️ 存档会话不可运行${feishuSessionId ? '（' + feishuSessionId.substring(0, 12) + '...）' : ''}，回退发送到当前面板: ${currentSession.substring(0, 12)}...`);
      try {
        // 命令不读传入的 sessionId，只发本窗口当前活动会话；传 id 仅作前向兼容。
        // 空返回不再用 currentSession 粉饰：保持 landedSessionId=null，落入新建分支。
        const v = await injectWithVerify(
          [message],
          { enableUnstableFields: true, sessionId: currentSession },
          'panel'
        );
        if (v.ok) {
          sendResult = v.result;
          landedSessionId = v.sessionId;
        }
      } catch (e) {
        log(`[Session] 回退发送到当前面板失败: ${e.message?.substring(0, 60)}`);
        sendResult = null;
        if (e.code === 'BRIDGE_INJECT_TIMEOUT') {
          log('[Session] ❌ 注入超时：跳过新建 session 策略');
          return { injectTimeout: e };
        }
      }
    }
    if (!landedSessionId) {
      // 首次消息 / /new 或重置 / 跨窗口空投（面板阶段空 id）/ 回退失败
      // → newSession 在持锁窗口本地新建并挂载 side chat，保证真实投递
      const why = forceNew ? '强制新建 session' : (currentSession ? '回退未确认投递，创建新 session' : '无当前面板，创建新 session');
      log(`[Session] ${why}`);
      try {
        const v = await injectWithVerify(
          [message],
          { enableUnstableFields: true, newSession: true },
          'new'
        );
        if (v.ok) {
          sendResult = v.result;
          landedSessionId = v.sessionId;
        }
        log(`[Session] 新 session 创建结果: ${landedSessionId ? landedSessionId.substring(0, 12) + '...' : '无（空 sessionId）'}`);
      } catch (e) {
        log(`[Session] 新建 session 失败: ${e.message?.substring(0, 60)}`);
        sendResult = null;
        if (e.code === 'BRIDGE_INJECT_TIMEOUT') {
          log('[Session] ❌ 注入超时：终止发送');
          return { injectTimeout: e };
        }
      }
    }
  }

  // C. 只有命令明确返回 sessionId 才算注入生效。
  //    不再用「回读当前会话」兜底：回读到的可能只是窗口共享的 currentSessionId，
  //    与实际落点无关（18:37 实测空投后回读仍返回 6b1cba...），会把映射污染成假成功。
  const finalSessionId = landedSessionId || null;
  if (!finalSessionId) {
    log('[Session] ❌ 注入未生效：复用/面板/新建三条策略都没有返回 sessionId');
    return { injectFailed: true };
  }
  if (finalSessionId !== feishuSessionId) {
    log(`[Session] 保存对话 ${key.substring(0, 12)} 的 session: ${finalSessionId.substring(0, 12)}...`);
  }
  feishuSessionId = finalSessionId;
  feishuSessionLastUsed = Date.now();
  chatSessions.set(key, { sessionId: finalSessionId, lastUsed: feishuSessionLastUsed });
  pendingNewChats.delete(key);  // 已成功发送，清除强制新建标记
  saveSessionState();

  return { sendResult };
}

async function handleFeishuEvent(event, attempt = 1) {
  const content = event.content || '';
  const messageId = event.message_id || '';
  const senderId = event.sender_id || '';
  const chatType = event.chat_type || 'p2p';
  const chatId = event.chat_id || '';
  const eventId = event.event_id || '';
  // 按对话隔离：每个飞书对话（chat_id）固定映射到一个 Trae 会话
  const chatKey = chatId || DEFAULT_CHAT_KEY;

  // 载入该对话专属的 session（互不干扰），并记录当前对话 id 供回复路由
  const saved = chatSessions.get(chatKey);
  feishuSessionId = saved?.sessionId || null;
  feishuSessionLastUsed = saved?.lastUsed || 0;
  activeChatId = chatId;

  const t1 = Date.now();
  if (timingMap.has(messageId)) {
    const existing = timingMap.get(messageId);
    timingMap.set(messageId, { ...existing, t1 });
  }
  log(`[handleFeishuEvent] [PERF] T1 开始处理: ${t1}ms, 距T0=${t1 - (timingMap.get(messageId)?.t0 || t1)}ms, messageId=${messageId?.substring(0, 16)}...`);
  log(`[handleFeishuEvent] 开始处理: messageId=${messageId?.substring(0, 16)}..., chatType=${chatType}, chat=${chatKey?.substring(0, 12)}..., messageType=${event.message_type || 'text'}, content="${content?.substring(0, 50)}"`);

  // 只处理文本消息
  if (event.message_type && event.message_type !== 'text') {
    log(`[handleFeishuEvent] [SKIP] 非文本消息: ${event.message_type}, messageId=${messageId?.substring(0, 16)}..., 已回复不支持提示`);
    timingMap.delete(messageId);
    await sendFeishuReply(`暂不支持 ${event.message_type} 类型消息`);
    return;
  }

  // sideband 文件路径
  const sidebandFile = path.join(PATHS.REPLIES_DIR, `${messageId}.txt`);
  log(`[handleFeishuEvent] sideband 文件路径: ${sidebandFile}`);

  // 清理 watchDetectedFiles 中的残留条目（只保留当前消息的）
  const expectedBase = `${messageId}.txt`;
  if (watchDetectedFiles.size > 0) {
    const beforeSize = watchDetectedFiles.size;
    for (const f of watchDetectedFiles) {
      if (f !== expectedBase) watchDetectedFiles.delete(f);
    }
    const afterSize = watchDetectedFiles.size;
    log(`[handleFeishuEvent] watchDetectedFiles 清理: ${beforeSize} → ${afterSize} (保留当前消息的条目)`);
  }

  // 同 messageId 的重复事件接管：先撤掉旧的孤儿登记，避免新处理流程与孤儿通道双投递
  const supersededOrphan = orphanReplies.consume(expectedBase);
  if (supersededOrphan) {
    log(`[handleFeishuEvent] [ORPHAN] 同 messageId 新事件接管，移除旧孤儿登记 (messageId=${messageId?.substring(0, 16)}...)`);
  }

  // 如果存在遗留文件（上次超时未清理），先删除
  if (fs.existsSync(sidebandFile)) {
    log(`[handleFeishuEvent] 发现遗留 sideband 文件，删除中... (messageId=${messageId?.substring(0, 16)}...)`);
    try { fs.unlinkSync(sidebandFile); log(`[handleFeishuEvent] ✅ 遗留文件已删除`); } catch (e) { log(`[handleFeishuEvent] ⚠️ 删除遗留文件失败: ${e.message?.substring(0, 80)}`); }
  }

  // 1. 发送消息到 Trae Agent（附 sideband 指令 + 持久 session 复用）
  // 通用扩展点：依次 await 各入站拦截器（增强扩展注册，如经验库召回）；best-effort，失败不阻塞
  let injectPrefix = '';
  if (inboundInterceptors.length > 0) {
    const tHook = Date.now();
    for (const fn of inboundInterceptors) {
      try {
        const seg = await fn(content);
        if (seg) injectPrefix += seg + '\n\n';
      } catch (e) {
        log(`[handleFeishuEvent] 入站拦截器异常（已忽略）: ${e.message?.substring(0, 120)}`);
      }
    }
    log(`[handleFeishuEvent] 入站拦截器: ${inboundInterceptors.length} 个, 前插 ${injectPrefix.length} 字符 (${Date.now() - tHook}ms)`);
  }
  const agentMessage = `${injectPrefix}[飞书消息] 用户说：${content}\n\n[系统指令] 请将回复内容写入文件：${sidebandFile}`;
  log(`[handleFeishuEvent] 准备发送到 Agent: messageId=${messageId?.substring(0, 16)}..., 当前 feishuSessionId=${feishuSessionId ? feishuSessionId.substring(0, 12) + '...' : 'null'}`);

  let sendResult = null;
  const t0 = timingMap.get(messageId)?.t0 || Date.now();
  const t2 = Date.now();
  timingMap.set(messageId, { ...timingMap.get(messageId), t0, t2 });
  // 注入去重（TRA-2632 桥事故兜底 2）：同 messageId 在最小间隔内的重复投递
  // （lark 事件重投、递归重试）不再重复进入会话，直接跳到 sideband 等待段。
  const priorInjection = injectionRecords.get(messageId);
  const skipReinject = shouldSkipReinject(priorInjection, Date.now(), REINJECT_MIN_GAP_MS);
  if (skipReinject) {
    const gapSec = Math.round((Date.now() - priorInjection.lastInjectedAt) / 1000);
    log(`[handleFeishuEvent] [DEDUPE] messageId=${messageId?.substring(0, 16)}... 距上次注入 ${gapSec}s < ${REINJECT_MIN_GAP_MS / 60000}min（历史第 ${priorInjection.count} 次注入），跳过重复注入，仅续等 sideband`);
  }
  // 注：if 包裹层为去重分支而设，内部 try/catch 缩进保持原样以最小化 diff
  if (!skipReinject) {
  try {
    log(`[handleFeishuEvent] [PERF] T2 开始发送Agent: ${t2}ms, 距T0=${t2 - t0}ms, messageId=${messageId?.substring(0, 16)}...`);
    const result = await trySendToAgent(agentMessage, sidebandFile, chatKey, content);
    const t3 = Date.now();
    timingMap.set(messageId, { ...timingMap.get(messageId), t3 });
    log(`[handleFeishuEvent] [PERF] T3 Agent发送完成: ${t3}ms, 发送耗时=${t3 - t2}ms, 距T0=${t3 - t0}ms`);

    // 注入超时（Trae 命令无返回）：不再尝试其它策略，直接回执飞书
    if (result.injectTimeout) {
      log(`[handleFeishuEvent] ❌ 注入超时，回复飞书: ${result.injectTimeout.message?.substring(0, 80)}`);
      timingMap.delete(messageId);
      await sendFeishuReply('桥接注入超时：Trae 未响应发送命令，消息没有进入会话。请稍后重发。');
      return;
    }

    // 处理 session 重置指令
    if (result.resetCommand) {
      log(`[handleFeishuEvent] 用户触发重置指令，回复: ${result.replyText?.substring(0, 50)}`);
      timingMap.delete(messageId);
      await sendFeishuReply(result.replyText);
      return;
    }

    // 注入未生效（命令返回空 sessionId，消息等于空投）：不再等 600s sideband
    if (result.injectFailed) {
      log('[handleFeishuEvent] ❌ 注入未生效（无 sessionId），回复飞书');
      timingMap.delete(messageId);
      await sendFeishuReply('桥接注入未生效：Trae 没有返回可运行的 sessionId，消息未进入会话。请确认目标窗口已打开 Chat 面板后重试。');
      return;
    }

    sendResult = result.sendResult;
    const sessionId = sendResult?.sessionId;
    log(`[handleFeishuEvent] ✅ Agent 发送成功, sessionId: ${sessionId?.substring(0, 12) || '(无)'}, messageId=${messageId?.substring(0, 16)}...`);
    // 确认进入可运行会话后再登记注入，作为去重与总预算锚点的依据
    const injectionRecord = recordInjection(messageId);
    log(`[handleFeishuEvent] [DEDUPE] 注入登记: 第 ${injectionRecord.count} 次, messageId=${messageId?.substring(0, 16)}...`);

    // 自动「已开工」回执：长任务在 600s 首轮窗口内先给用户确定性反馈，不必依赖 Agent 自觉写文件。
    // 定时器到期自检：回复文件已被消费（短任务已回完）则静默跳过。
    if (attempt === 1) {
      const ackTimer = setTimeout(async () => {
        try {
          if (fs.existsSync(sidebandFile)) return;
          await sendFeishuReply('✅ 已收到消息，Agent 开始处理。完成后会自动回复，长任务可能需要数分钟，无需重发。');
        } catch (_) { /* 回执失败不影响主链路 */ }
      }, ACK_DELAY_MS);
      if (typeof ackTimer.unref === 'function') ackTimer.unref();
    }
  } catch (e) {
    log(`[handleFeishuEvent] ❌ Agent 发送失败: ${e.message?.substring(0, 100)}, messageId=${messageId?.substring(0, 16)}...`);
    log(`[handleFeishuEvent] ❌ 错误堆栈: ${e.stack?.substring(0, 200) || '无'}`);

    // 如果 session 复用失败，尝试重置 session 后重试
    if (feishuSessionId) {
      log(`[handleFeishuEvent] 检测到对话 ${chatKey?.substring(0, 12)}... 有保存的 session (${feishuSessionId?.substring(0, 12)}...), 重置后重试...`);
      resetFeishuSession('复用失败', chatKey);
      try {
        const retryResult = await sendToAgentCommand(
          [agentMessage],
          { enableUnstableFields: true, newSession: true },
          'retry'
        );
        // 与 trySendToAgent 同一判定口径：空 sessionId = 消息没有进入任何可运行会话，
        // 继续往下只会傻等 sideband 到超时，直接回执失败并终止。
        if (!hasSessionId(retryResult)) {
          log(`[handleFeishuEvent] ❌ 重置重试返回空 sessionId（消息未投递），终止, messageId=${messageId?.substring(0, 16)}...`);
          timingMap.delete(messageId);
          await sendFeishuReply('Agent 发送失败：Trae 未返回可运行的会话（空 sessionId），请确认聊天面板可用后重试。');
          return;
        }
        feishuSessionId = retryResult.sessionId;
        feishuSessionLastUsed = Date.now();
        chatSessions.set(chatKey, { sessionId: feishuSessionId, lastUsed: feishuSessionLastUsed });
        saveSessionState();
        log(`[handleFeishuEvent] ✅ 重试成功, 新 sessionId: ${feishuSessionId.substring(0, 12)}..., messageId=${messageId?.substring(0, 16)}...`);
        sendResult = retryResult;
        // 重置会话后的重试同样是一次确认投递，登记后去重与预算锚点才能覆盖该路径
        recordInjection(messageId);
      } catch (e2) {
        log(`[handleFeishuEvent] ❌ 重试也失败: ${e2.message?.substring(0, 100)}, messageId=${messageId?.substring(0, 16)}...`);
        log(`[handleFeishuEvent] ❌ 错误回复发送到飞书`);
        timingMap.delete(messageId);
        await sendFeishuReply(`Agent 发送失败: ${e2.message?.substring(0, 80) || '未知错误'}`);
        return;
      }
    } else {
      log(`[handleFeishuEvent] 无保存的 session，直接发送错误回复`);
      timingMap.delete(messageId);
      await sendFeishuReply(`Agent 发送失败: ${e.message?.substring(0, 80) || '未知错误'}`);
      return;
    }
  }
  }

  // 2. fs.watch + 自适应轮询：零延迟检测 sideband 文件
  const t4 = Date.now();
  timingMap.set(messageId, { ...timingMap.get(messageId), t4 });
  const perfT0 = t0;
  log(`[handleFeishuEvent] [PERF] T4 开始等待Agent回复: ${t4}ms, 距T0=${t4 - perfT0}ms, messageId=${messageId?.substring(0, 16)}...`);
  const maxWait = attempt === 1 ? FIRST_WAIT_MS : RETRY_WAIT_MS;
  log(`[handleFeishuEvent] 开始等待 Agent 回复 (sideband=${sidebandFile}, 第 ${attempt} 轮, 最大等待=${Math.floor(maxWait / 1000)}s, messageId=${messageId?.substring(0, 16)}...)`);
  const startTime = Date.now();
  // 总预算锚点：递归重试会重置 startTime，但注入记录的 lastInjectedAt 跨轮次保留。
  // 注入型工作对状态 API 不可见（恒返回 WaitingInput），续等时长以「距最近一次
  // 确认注入」为准，而不是单轮 startTime（见 retry-policy 的总预算语义）。
  const budgetAnchor = injectionRecords.get(messageId)?.lastInjectedAt || startTime;
  let status = null;
  let lastStatus = null;
  let pollCount = 0;
  let watchHitCount = 0;
  // 长任务续等状态：内层等待窗口耗尽时，按会话真实运行状态决定续等还是重发（见 retry-policy）
  let windowDeadline = Date.now() + maxWait;
  let lastProgressNoticeAt = startTime;
  let hardCapNoticeSent = false;

  // 辅助：尝试读取 sideband 文件（含完整性校验）
  // 关键策略：连续读取两次 + 间隔 50ms + 长度一致 = 文件写入完成
  // 防止 Agent 正在写入时读到半截内容
  async function tryReadSideband() {
    // 双读一致性口径已抽到模块级 readStableSideband，孤儿投递通道共用同一实现
    return readStableSideband(sidebandFile);
  }

  // 立即首次检查（此时 Agent 已完成，文件应为最终状态，直接读取）
  log(`[handleFeishuEvent] 立即首次检查 sideband 文件...`);
  if (fs.existsSync(sidebandFile)) {
    try {
      const content = fs.readFileSync(sidebandFile, 'utf8').trim();
      if (content) {
        const t5 = Date.now();
        timingMap.set(messageId, { ...timingMap.get(messageId), t5 });
        log(`[handleFeishuEvent] ✅ 立即检查命中: Agent 回复已就绪 (${content.length} 字符, ${Math.floor((Date.now() - startTime) / 1000)}s): ${content.substring(0, 80)}...`);
        fs.unlinkSync(sidebandFile);
        log(`[handleFeishuEvent] 已删除 sideband 文件，发送回复到飞书`);
        const t6 = Date.now();
        sendFeishuReply(content).then(() => {
          const t7 = Date.now();
          timingMap.set(messageId, { ...timingMap.get(messageId), t6, t7 });
          const p = timingMap.get(messageId) || {};
          log(`[PERF-END] ╔══════════════════════════════════════════════════════╗`);
          log(`[PERF-END] ║ 飞书消息处理完成 (立即路径)`);
          log(`[PERF-END] ║ messageId: ${messageId?.substring(0, 16)}...`);
          log(`[PERF-END] ║ T0→T1 入队→处理: ${(p.t1||0) - (p.t0||0)}ms`);
          log(`[PERF-END] ║ T1→T2 处理→发送: ${(p.t2||0) - (p.t1||0)}ms`);
          log(`[PERF-END] ║ T2→T3 发送→完成: ${(p.t3||0) - (p.t2||0)}ms`);
          log(`[PERF-END] ║ T3→T4 完成→等待: ${(p.t4||0) - (p.t3||0)}ms`);
          log(`[PERF-END] ║ T4→T5 等待→文件: ${(p.t5||0) - (p.t4||0)}ms`);
          log(`[PERF-END] ║ T5→T7 文件→飞书: ${(p.t7||0) - (p.t5||0)}ms`);
          log(`[PERF-END] ║ TOTAL T0→T7: ${(p.t7||0) - (p.t0||0)}ms`);
          log(`[PERF-END] ╚══════════════════════════════════════════════════════╝`);
          timingMap.delete(messageId);
        });
        return;
      }
    } catch (e) {
      log(`[handleFeishuEvent] ⚠️ 立即检查读取异常: ${e.message?.substring(0, 80)}`);
    }
  } else {
    log(`[handleFeishuEvent] 立即检查: sideband 文件尚未生成，进入轮询等待`);
  }

  // 外层续等循环：内层窗口耗尽后，若会话仍在运行则刷新窗口继续等；只有会话终态/状态未知
  // 且 sideband 缺失才 break 到下方旧的重发逻辑。内层循环体保持原缩进以缩小 diff。
  while (true) {
  while (Date.now() < windowDeadline) {
    const elapsed = Date.now() - startTime;
    let replyContent = null;

    // fs.watch 零延迟检测：如果 watcher 检测到该文件名
    const baseName = path.basename(sidebandFile);
    if (watchDetectedFiles.has(baseName)) {
      watchHitCount++;
      watchDetectedFiles.delete(baseName);
      log(`[handleFeishuEvent] [轮询#${++pollCount}] fs.watch 检测到 sideband 文件 (第${watchHitCount}次命中, elapsed=${Math.floor(elapsed / 1000)}s)`);
      // tryReadSideband 内置双重读取校验（50ms 间隔 + 长度一致性）
      replyContent = await tryReadSideband();
      if (replyContent) {
        const t5 = Date.now();
        timingMap.set(messageId, { ...timingMap.get(messageId), t5 });
        log(`[handleFeishuEvent] ✅ fs.watch 路径: 收到 Agent 回复 (${replyContent.length} 字符, ${Math.floor(elapsed / 1000)}s): ${replyContent.substring(0, 80)}...`);
        fs.unlinkSync(sidebandFile);
        log(`[handleFeishuEvent] 已删除 sideband 文件，发送回复到飞书 (fs.watch 路径)`);
        const t6 = Date.now();
        sendFeishuReply(replyContent).then(() => {
          const t7 = Date.now();
          timingMap.set(messageId, { ...timingMap.get(messageId), t6, t7 });
          const p = timingMap.get(messageId) || {};
          log(`[PERF-END] ╔══════════════════════════════════════════════════════╗`);
          log(`[PERF-END] ║ 飞书消息处理完成 (fs.watch 路径)`);
          log(`[PERF-END] ║ messageId: ${messageId?.substring(0, 16)}...`);
          log(`[PERF-END] ║ T0→T1 入队→处理: ${(p.t1||0) - (p.t0||0)}ms`);
          log(`[PERF-END] ║ T1→T2 处理→发送: ${(p.t2||0) - (p.t1||0)}ms`);
          log(`[PERF-END] ║ T2→T3 发送→完成: ${(p.t3||0) - (p.t2||0)}ms`);
          log(`[PERF-END] ║ T3→T4 完成→等待: ${(p.t4||0) - (p.t3||0)}ms`);
          log(`[PERF-END] ║ T4→T5 等待→文件: ${(p.t5||0) - (p.t4||0)}ms`);
          log(`[PERF-END] ║ T5→T7 文件→飞书: ${(p.t7||0) - (p.t5||0)}ms`);
          log(`[PERF-END] ║ TOTAL T0→T7: ${(p.t7||0) - (p.t0||0)}ms`);
          log(`[PERF-END] ╚══════════════════════════════════════════════════════╝`);
          timingMap.delete(messageId);
        });
        return;
      } else {
        log(`[handleFeishuEvent] [轮询#${pollCount}] fs.watch 命中但文件校验未通过 (仍在写入或读取为空), 继续等待`);
      }
    }

    // 自适应间隔：前30秒500ms，之后200ms，状态完成后100ms
    let interval = elapsed < 30000 ? 500 : 200;
    if (status === 'WaitingInput' || status === 'Idle') {
      interval = 100;
    }
    await sleep(interval);

    // 轮询 fallback：tryReadSideband 含双重读取校验
    replyContent = await tryReadSideband();
    if (replyContent) {
      const t5 = Date.now();
      timingMap.set(messageId, { ...timingMap.get(messageId), t5 });
      log(`[handleFeishuEvent] ✅ 轮询路径: 收到 Agent 回复 (${replyContent.length} 字符, ${Math.floor(elapsed / 1000)}s, poll#${pollCount}): ${replyContent.substring(0, 80)}...`);
      fs.unlinkSync(sidebandFile);
      log(`[handleFeishuEvent] 已删除 sideband 文件，发送回复到飞书 (轮询路径)`);
      const t6 = Date.now();
      sendFeishuReply(replyContent).then(() => {
        const t7 = Date.now();
        timingMap.set(messageId, { ...timingMap.get(messageId), t6, t7 });
        const p = timingMap.get(messageId) || {};
        log(`[PERF-END] ╔══════════════════════════════════════════════════════╗`);
        log(`[PERF-END] ║ 飞书消息处理完成 (轮询路径)`);
        log(`[PERF-END] ║ messageId: ${messageId?.substring(0, 16)}...`);
        log(`[PERF-END] ║ T0→T1 入队→处理: ${(p.t1||0) - (p.t0||0)}ms`);
        log(`[PERF-END] ║ T1→T2 处理→发送: ${(p.t2||0) - (p.t1||0)}ms`);
        log(`[PERF-END] ║ T2→T3 发送→完成: ${(p.t3||0) - (p.t2||0)}ms`);
        log(`[PERF-END] ║ T3→T4 完成→等待: ${(p.t4||0) - (p.t3||0)}ms`);
        log(`[PERF-END] ║ T4→T5 等待→文件: ${(p.t5||0) - (p.t4||0)}ms`);
        log(`[PERF-END] ║ T5→T7 文件→飞书: ${(p.t7||0) - (p.t5||0)}ms`);
        log(`[PERF-END] ║ TOTAL T0→T7: ${(p.t7||0) - (p.t0||0)}ms`);
        log(`[PERF-END] ╚══════════════════════════════════════════════════════╝`);
        timingMap.delete(messageId);
      });
      return;
    }

    // 检查 session 状态（仅变化时记录）
    pollCount++;
    if (pollCount % 20 === 0) {
      log(`[handleFeishuEvent] [心跳] 已轮询${pollCount}次, elapsed=${Math.floor(elapsed / 1000)}s, watchHits=${watchHitCount}, status=${status || '未知'}`);
    }
    try {
      status = await vscode.commands.executeCommand('icube.chat.getSessionRunningStatus');
      if (status !== lastStatus) {
        log(`[handleFeishuEvent] [状态变化] ${lastStatus || '(初始)'} → ${status} (${Math.floor(elapsed / 1000)}s, poll#${pollCount})`);
        lastStatus = status;
      }
    } catch (e) {
      // 忽略偶发错误
    }
  }

    // ── 等待窗口耗尽：总预算语义决策。状态 API 只作「肯定在跑」的正向信号，
    //    终态/未知在预算内一律续等，sideband 文件才是完成信号（TRA-2632 桥事故修复）──
    let freshStatus = null;
    try {
      freshStatus = await vscode.commands.executeCommand('icube.chat.getSessionRunningStatus');
    } catch (_) {
      // 状态命令失败 → 按未知处理：不解读为「已死」，续等与否完全交给总预算
    }
    status = freshStatus;
    const decision = decideTimeoutAction({
      status: freshStatus,
      attempt,
      maxRetries: MAX_RETRIES,
      elapsedMs: Date.now() - budgetAnchor,
      totalBudgetMs: LONG_TASK_HARD_CAP_MS,
    });
    if (decision.action === 'extend') {
      const waitedMin = Math.floor((Date.now() - budgetAnchor) / 60000);
      if (decision.beyondHardCap && !hardCapNoticeSent) {
        hardCapNoticeSent = true;
        try {
          await sendFeishuReply(`⏳ Agent 已持续处理超过 ${Math.floor(LONG_TASK_HARD_CAP_MS / 60000)} 分钟仍在运行，桥接继续等待回复，无需重发。`);
        } catch (_) { /* 忽略 */ }
        lastProgressNoticeAt = Date.now();
      } else if (shouldSendProgressNotice(Date.now(), lastProgressNoticeAt, PROGRESS_NOTICE_INTERVAL_MS)) {
        try {
          await sendFeishuReply(`⏳ Agent 仍在处理中（已等待 ${waitedMin} 分钟），完成后自动回复，无需重发。`);
        } catch (_) { /* 忽略 */ }
        lastProgressNoticeAt = Date.now();
      }
      log(`[handleFeishuEvent] [LONG-TASK] 续等一个窗口 ${Math.floor(FIRST_WAIT_MS / 1000)}s，不重发 (status=${freshStatus || '未知'}, elapsed=${waitedMin}m, 预算=${LONG_TASK_HARD_CAP_MS / 60000}m, messageId=${messageId?.substring(0, 16)}...)`);
      windowDeadline = Date.now() + FIRST_WAIT_MS;
      continue;
    }
    log(`[handleFeishuEvent] [TIMEOUT] 总预算耗尽且 sideband 缺失(status=${freshStatus || '未知'})，跳出续等循环进入重发/兜底 (messageId=${messageId?.substring(0, 16)}...)`);
    break;
  }

  // 超时处理：先检查 sideband 文件是否已就绪，防止消息丢失
  log(`[handleFeishuEvent] [TIMEOUT] ${Math.floor((Date.now() - startTime) / 1000)}秒等待超时, 共轮询${pollCount}次, watch命中${watchHitCount}次, 检查 sideband 文件 (messageId=${messageId?.substring(0, 16)}...)`);

  // 总预算耗尽仍无 sideband（典型为模型 503 空回复）：若还有重试额度，自动重发消息继续等待。
  // 长任务在预算内的续等（含状态 API 恒终态的注入型工作）已在上方循环处理，不会走到这里。
  // 递归重投会经过注入去重闸门：距上次注入已达整段预算，判定为合法自愈，不会被折叠。
  if (attempt <= MAX_RETRIES) {
    log(`[handleFeishuEvent] [RETRY ${attempt}/${MAX_RETRIES}] ❌ 第 ${attempt} 轮总预算耗尽且无回复，自动重发（下一轮等待 ${Math.floor(RETRY_WAIT_MS / 1000)}s）...`);
    if (attempt === 1) {
      try { await sendFeishuReply(`（Agent 未响应，正在自动重试，最多 ${MAX_RETRIES} 次…）`); } catch (e) { /* 忽略 */ }
    }
    timingMap.delete(messageId);
    return handleFeishuEvent(event, attempt + 1);
  }

  // 重试次数用尽，进入宽限期兜底
  // 给 Agent 额外 30 秒宽限期（Agent 可能刚好写完）
  for (let i = 0; i < 6; i++) {
    await sleep(5000);
    const fileExists = fs.existsSync(sidebandFile);
    log(`[handleFeishuEvent] [RETRY ${i + 1}/6] 宽限期等待中... 文件${fileExists ? '✅已出现' : '❌未出现'}`);
    if (fileExists) break;
  }

  if (fs.existsSync(sidebandFile)) {
    // 文件已就绪，尝试读取并发送实际回复
    log(`[handleFeishuEvent] [RECOVERY] 宽限期后发现 sideband 文件，尝试读取回复...`);
    try {
      const replyContent = fs.readFileSync(sidebandFile, 'utf8').trim();
      if (replyContent) {
        const t5 = Date.now();
        timingMap.set(messageId, { ...timingMap.get(messageId), t5 });
        // 双重读取校验
        await sleep(50);
        const secondRead = fs.readFileSync(sidebandFile, 'utf8').trim();
        if (secondRead.length === replyContent.length) {
          log(`[handleFeishuEvent] [RECOVERY] ✅ 读取成功 (${replyContent.length} 字符), 发送到飞书`);
          fs.unlinkSync(sidebandFile);
          const t6 = Date.now();
          sendFeishuReply(replyContent).then(() => {
            const t7 = Date.now();
            timingMap.set(messageId, { ...timingMap.get(messageId), t6, t7 });
            const p = timingMap.get(messageId) || {};
            log(`[PERF-END] ╔══════════════════════════════════════════════════════╗`);
            log(`[PERF-END] ║ 飞书消息处理完成 (RECOVERY路径)`);
            log(`[PERF-END] ║ messageId: ${messageId?.substring(0, 16)}...`);
            log(`[PERF-END] ║ T0→T1 入队→处理: ${(p.t1||0) - (p.t0||0)}ms`);
            log(`[PERF-END] ║ T1→T2 处理→发送: ${(p.t2||0) - (p.t1||0)}ms`);
            log(`[PERF-END] ║ T2→T3 发送→完成: ${(p.t3||0) - (p.t2||0)}ms`);
            log(`[PERF-END] ║ T3→T4 完成→等待: ${(p.t4||0) - (p.t3||0)}ms`);
            log(`[PERF-END] ║ T4→T5 等待→文件: ${(p.t5||0) - (p.t4||0)}ms`);
            log(`[PERF-END] ║ T5→T7 文件→飞书: ${(p.t7||0) - (p.t5||0)}ms`);
            log(`[PERF-END] ║ TOTAL T0→T7: ${(p.t7||0) - (p.t0||0)}ms`);
            log(`[PERF-END] ╚══════════════════════════════════════════════════════╝`);
            timingMap.delete(messageId);
          });
          return;
        } else {
          log(`[handleFeishuEvent] [RECOVERY] ⚠️ 文件仍在写入中 (首次${replyContent.length}字节, 二次${secondRead.length}字节), 尝试直接发送`);
          fs.unlinkSync(sidebandFile);
          sendFeishuReply(replyContent).then(() => {
            const t7 = Date.now();
            const p = timingMap.get(messageId) || {};
            log(`[PERF-END] [RECOVERY-部分] TOTAL T0→${t7}ms (直接发送, ${(p.t5||0) - (p.t4||0)}ms等待)`);
            timingMap.delete(messageId);
          });
          return;
        }
      }
    } catch (e) {
      log(`[handleFeishuEvent] [RECOVERY] ❌ 读取失败: ${e.message?.substring(0, 80)}`);
    }
    // 文件存在但读失败，清理并报错
    if (fs.existsSync(sidebandFile)) {
      try { fs.unlinkSync(sidebandFile); } catch (e) { /* 忽略 */ }
      log(`[handleFeishuEvent] [RECOVERY] 已清理损坏的 sideband 文件`);
    }
  }

  // 兜底 1（TRA-2632 桥事故）：giveup 不等于丢弃。登记孤儿 sideband，
  // 接下来 ORPHAN_GRACE_MS 内文件一旦落盘（fs.watch 或 30s 轮询），仍发回原对话。
  orphanReplies.register(expectedBase, {
    filePath: sidebandFile,
    chatId,
    ttlMs: ORPHAN_GRACE_MS,
  });
  log(`[handleFeishuEvent] [ORPHAN] 已登记孤儿 sideband，宽限 ${ORPHAN_GRACE_MS / 60000}min 内迟到回复仍会发回飞书: ${expectedBase}`);

  // 重试次数用尽，发送超时通知
  const tTimeout = Date.now();
  const p = timingMap.get(messageId) || {};
  log(`[handleFeishuEvent] [TIMEOUT] ❌ sideband 文件始终未出现, 发送超时通知到飞书 (messageId=${messageId?.substring(0, 16)}...)`);
  log(`[PERF-END] ╔══════════════════════════════════════════════════════╗`);
  log(`[PERF-END] ║ 飞书消息处理超时`);
  log(`[PERF-END] ║ messageId: ${messageId?.substring(0, 16)}...`);
  log(`[PERF-END] ║ T0→T1 入队→处理: ${(p.t1||0) - (p.t0||0)}ms`);
  log(`[PERF-END] ║ T1→T2 处理→发送: ${(p.t2||0) - (p.t1||0)}ms`);
  log(`[PERF-END] ║ T2→T3 发送→完成: ${(p.t3||0) - (p.t2||0)}ms`);
  log(`[PERF-END] ║ T3→T4 完成→等待: ${(p.t4||0) - (p.t3||0)}ms`);
  log(`[PERF-END] ║ T4→TIMEOUT: ${tTimeout - (p.t4||tTimeout)}ms (轮询+宽限期)`);
  log(`[PERF-END] ║ TOTAL T0→TIMEOUT: ${tTimeout - (p.t0||tTimeout)}ms`);
  log(`[PERF-END] ╚══════════════════════════════════════════════════════╝`);
  timingMap.delete(messageId);
  await sendFeishuReply('（Agent 回复读取超时，请重新发送消息）');
}

async function sendFeishuReply(replyText, chatIdOverride = null) {
  // 网关出站边界：依次应用出站钩子（增强扩展可加工回复文本）；无钩子时零开销
  let outText = replyText;
  if (outboundHooks.length > 0) {
    const tHook = Date.now();
    outText = await applyOutboundHooks(replyText, { adapterId: 'feishu', peer: PATHS.FEISHU_USER_ID });
    log(`[sendFeishuReply] 出站钩子: ${outboundHooks.length} 个, ${replyText?.length || 0} → ${outText?.length || 0} 字符 (${Date.now() - tHook}ms)`);
  }
  const textLength = outText?.length || 0;
  log(`[sendFeishuReply] 准备发送回复: ${textLength} 字符, 前50字符: "${outText?.substring(0, 50)}"`);
  // 孤儿投递发生在原事件处理结束之后，全局 activeChatId 可能已被后续消息改写，
  // 因此允许调用方显式指定目标对话；默认仍走当前活动对话。
  const targetChatId = chatIdOverride || activeChatId;
  return new Promise((resolve) => {
    // 使用 --content 参数（JSON 格式），安全处理特殊字符
    const contentJson = JSON.stringify({ text: outText });
    // 路由：优先回复到消息来源对话（chat_id，群/单聊均可），无则回退到配置的单聊用户
    const args = [
      '--profile', PATHS.LARK_PROFILE,
      'im', '+messages-send',
      '--as', 'bot'
    ];
    if (targetChatId) {
      args.push('--chat-id', targetChatId);
    } else {
      args.push('--user-id', PATHS.FEISHU_USER_ID);
    }
    args.push('--content', contentJson);
    log(`[sendFeishuReply] 路由目标: ${targetChatId ? 'chat_id=' + targetChatId.substring(0, 12) + '...' : 'user_id=' + (PATHS.FEISHU_USER_ID || '').substring(0, 10) + '...'}`);

    execFile(PATHS.LARK_CLI, args, { maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        log(`[sendFeishuReply] ❌ 飞书回复失败: ${error.message?.substring(0, 100)}`);
        if (stderr) log(`[sendFeishuReply] stderr: ${stderr?.substring(0, 200)}`);
      } else {
        try {
          const result = JSON.parse(stdout.trim().split('\n').pop());
          if (result.ok) {
            log(`[sendFeishuReply] ✅ 回复已发送到飞书 (message_id: ${result.data?.message_id?.substring(0, 16)}..., text=${textLength}字符)`);
          } else {
            log(`[sendFeishuReply] ⚠️ 飞书回复返回非ok: ${stdout?.substring(0, 150)}`);
          }
        } catch (e) {
          log(`[sendFeishuReply] ✅ 回复已发送 (非JSON响应): ${stdout?.substring(0, 80)}`);
        }
      }
      resolve();
    });
  });
}

function activate(context) {
  PATHS = initPaths();
  outputChannel = vscode.window.createOutputChannel('Feishu Trae Agent Bridge');

  log('========================================');
  log('Feishu Trae Agent Bridge 扩展已激活');
  log(`版本: 0.2.3 (孤儿 sideband 登记 JSON 持久化，宽限窗口跨重启存活；含 0.2.2 总预算语义/注入去重/孤儿宽限投递)`);
  log(`激活时间: ${new Date().toISOString()}`);
  log(`lark-cli: ${PATHS.LARK_CLI || '(未找到)'}`);
  log(`工作目录: ${PATHS.WORK_DIR}`);
  log('========================================');
  log('');

  // 恢复持久化的 session 状态
  loadSessionState();

  log('');
  log('可用命令:');
  log('  - Feishu Trae Agent Bridge: Health Check (健康检查)');
  log('  - Feishu Trae Agent Bridge: Test Chat Send (Clipboard Hack)');
  log('  - Feishu Trae Agent Bridge: Test Chat Send (icube Native API) ← 推荐');
  log('  - Feishu Trae Agent Bridge: Probe APIs (探索可用接口)');
  log('  - Feishu Trae Agent Bridge: Probe Feishu Bridge (探测原生飞书桥)');
  log('  - Feishu Trae Agent Bridge: Start Full Bridge (启动完整飞书桥接) ← 新');
  log('  - Feishu Trae Agent Bridge: Stop Full Bridge (停止飞书桥接) ← 新');
  log('  - Feishu Trae Agent Bridge: Reset Feishu Session (重置飞书持久会话) ← v0.1.0+');
  log('');
  log('飞书指令: /新对话 或 /reset 可在飞书中重置会话');
  log('');
  log('通过 Ctrl+Shift+P 搜索 "Feishu Trae Agent Bridge" 调用');
  log('');

  const healthCmd = vscode.commands.registerCommand('xiaot1.bridge.health', healthCheck);
  const testCmd = vscode.commands.registerCommand('xiaot1.bridge.test', testChatSend);
  const testIcubeCmd = vscode.commands.registerCommand('xiaot1.bridge.testIcube', testIcubeSend);
  const probeCmd = vscode.commands.registerCommand('xiaot1.bridge.probe', probeApis);
  const probeFeishuCmd = vscode.commands.registerCommand('xiaot1.bridge.probeFeishu', probeFeishuBridge);
  const startCmd = vscode.commands.registerCommand('xiaot1.bridge.start', startFullBridge);
  const stopCmd = vscode.commands.registerCommand('xiaot1.bridge.stop', stopFullBridge);
  const resetSessionCmd = vscode.commands.registerCommand('xiaot1.bridge.resetSession', () => {
    resetFeishuSession('手动重置 (命令面板)');
    vscode.window.showInformationMessage('Feishu Trae Agent Bridge: 飞书 session 已重置');
  });

  // 网关命令：查看/启停适配器（生命周期可独立控制，互不影响）
  const gwListCmd = vscode.commands.registerCommand('xiaot1.bridge.gateway.list', () => {
    const items = listAdapters();
    log(`[gateway] 适配器列表: ${JSON.stringify(items)}`);
    vscode.window.showInformationMessage(`Gateway 适配器: ${items.map((a) => `${a.id}(${a.running ? '运行中' : '已停止'})`).join(', ') || '(无)'}`);
  });
  const gwStartAllCmd = vscode.commands.registerCommand('xiaot1.bridge.gateway.startAll', async () => {
    await startAllAdapters();
    log(`[gateway] startAll 完成: ${JSON.stringify(listAdapters())}`);
    vscode.window.showInformationMessage('Gateway: 全部适配器已启动');
  });
  const gwStopAllCmd = vscode.commands.registerCommand('xiaot1.bridge.gateway.stopAll', async () => {
    await stopAllAdapters();
    log(`[gateway] stopAll 完成: ${JSON.stringify(listAdapters())}`);
    vscode.window.showInformationMessage('Gateway: 全部适配器已停止');
  });
  const gwToggleCmd = vscode.commands.registerCommand('xiaot1.bridge.gateway.toggle', async () => {
    const items = listAdapters();
    if (items.length === 0) { vscode.window.showWarningMessage('Gateway: 无适配器'); return; }
    const pick = await vscode.window.showQuickPick(
      items.map((a) => ({ label: a.id, description: a.running ? '运行中' : '已停止' })),
      { placeHolder: '选择要切换启停的适配器' }
    );
    if (!pick) return;
    const cur = listAdapters().find((a) => a.id === pick.label);
    if (cur && cur.running) await stopAdapter(cur.id); else await startAdapter(cur.id);
    const now = listAdapters().find((a) => a.id === cur.id);
    log(`[gateway] toggle ${cur.id} → ${now && now.running ? '运行中' : '已停止'}`);
    vscode.window.showInformationMessage(`Gateway: ${cur.id} → ${now && now.running ? '运行中' : '已停止'}`);
  });

  context.subscriptions.push(healthCmd, testCmd, testIcubeCmd, probeCmd, probeFeishuCmd, startCmd, stopCmd, resetSessionCmd,
    gwListCmd, gwStartAllCmd, gwStopAllCmd, gwToggleCmd);

  // 网关：把飞书逻辑原位注册成内置 adapter（传输逻辑不搬家，仅包一层描述符）
  registerAdapter(feishuAdapter);
  log(`[gateway] 已注册适配器: ${listAdapters().map((a) => a.id).join(', ')}`);

  // 保活：激活时经网关自动启动桥接，保证飞书消息随时可达（startAdapter 内含 try/catch 隔离）
  log('[保活] 扩展已激活，经网关自动启动飞书桥接...');
  startAdapter('feishu')
    .then((ok) => { if (!ok) log('[保活] 飞书适配器启动失败，详见上文 gateway 日志'); })
    .catch((e) => log(`[保活] 自动启动异常: ${e.message}`));

  // 暴露给其他扩展的公开 API：VS Code 的 extension.exports 取 activate() 的返回值（不是 module.exports）
  return {
    registerInboundInterceptor,
    registerAdapter,
    registerOutboundHook,
    listAdapters,
    startAdapter,
    stopAdapter,
    startAllAdapters,
    stopAllAdapters
  };
}

function deactivate() {
  // 标记手动停止并清理定时器，避免扩展卸载后残留重启
  bridgeManuallyStopped = true;
  if (bridgeRestartTimer) {
    clearTimeout(bridgeRestartTimer);
    bridgeRestartTimer = null;
  }
  if (bridgeProcess) {
    try { bridgeProcess.kill(); } catch (e) { /* 忽略 */ }
    bridgeProcess = null;
  }
  releaseBridgeLock();
  // 关闭 fs.watch 与孤儿 sideband 轮询器（均为扩展宿主侧资源，不随子进程退出）
  cleanupReplyWatcher();
  // 持久化 session 状态，重启后恢复
  saveSessionState();
  if (outputChannel) {
    log('Feishu Trae Agent Bridge 扩展已停用 (session 状态已持久化)');
  }
}

module.exports = {
  activate,
  deactivate,
  // 网关公开 API（消费方应经 extension.exports 取 activate() 返回值；此处导出便于本地调试）
  registerInboundInterceptor,
  registerAdapter,
  registerOutboundHook,
  listAdapters,
  startAdapter,
  stopAdapter,
  startAllAdapters,
  stopAllAdapters
};
