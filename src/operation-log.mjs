/**
 * 操作审计日志服务 (Operation Audit Logger)
 * 记录反代控制台所有关键操作（账号管理、额度查询、密钥和系统设置等）
 * 支持分类检索、状态过滤、全文搜索与持久化落盘。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './paths.mjs';
import { maskLabel } from './usage-log.mjs';
const LOG_DIR = path.join(DATA, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'operations.jsonl');

const MAX_MEMORY_LOGS = 5000;
// 单文件超过 10MB 轮转，最多保留 3 个历史文件（.1 / .2 / .3）
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ROTATED = 3;
const memoryLogs = [];
// 仅在串行异步队列（以及启动初始化）内读写的落盘字节数，避免并发竞态
let diskBytes = 0;
let writeQueue = Promise.resolve();

function getMaxFileBytes() {
  const n = Number(process.env.OPERATION_LOG_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : MAX_FILE_BYTES;
}

function enqueueOp(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

function ensureLogDir() {
  try {
    if (!fs.existsSync(LOG_DIR)) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
    }
  } catch {}
}

async function ensureLogDirAsync() {
  await fs.promises.mkdir(LOG_DIR, { recursive: true });
}

function fileSize() {
  try { return fs.statSync(LOG_FILE).size; } catch { return 0; }
}

async function fileSizeAsync() {
  try { return (await fs.promises.stat(LOG_FILE)).size; } catch { return 0; }
}

// 启动时同步轮转检查（.2 -> .3、.1 -> .2、主文件 -> .1）
function rotateSync() {
  try {
    for (let i = MAX_ROTATED; i >= 1; i--) {
      const from = i === 1 ? LOG_FILE : `${LOG_FILE}.${i - 1}`;
      const to = `${LOG_FILE}.${i}`;
      if (i === MAX_ROTATED) { try { fs.unlinkSync(to); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      try { fs.renameSync(from, to); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    diskBytes = 0;
  } catch (err) {
    console.warn(`[operation-log] 轮转失败: ${err.code || err.message}`);
    diskBytes = fileSize();
  }
}

function checkRotationSync() {
  const size = fileSize();
  if (size >= getMaxFileBytes()) rotateSync();
  else diskBytes = size;
}

async function rotateAsync() {
  try {
    for (let i = MAX_ROTATED; i >= 1; i--) {
      const from = i === 1 ? LOG_FILE : `${LOG_FILE}.${i - 1}`;
      const to = `${LOG_FILE}.${i}`;
      if (i === MAX_ROTATED) {
        try { await fs.promises.unlink(to); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      try { await fs.promises.rename(from, to); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    diskBytes = 0;
  } catch (err) {
    console.warn(`[operation-log] 轮转失败: ${err.code || err.message}`);
    diskBytes = await fileSizeAsync();
  }
}

async function checkRotationAsync() {
  const maxBytes = getMaxFileBytes();
  const size = await fileSizeAsync();
  if (size >= maxBytes) await rotateAsync();
  else diskBytes = size;
}

function formatTime(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const h = pad(d.getHours());
  const min = pad(d.getMinutes());
  const s = pad(d.getSeconds());
  return `${y}-${m}-${day} ${h}:${min}:${s}`;
}

// 启动时从日志文件加载最近的历史记录到内存
function loadHistory() {
  ensureLogDir();
  if (!fs.existsSync(LOG_FILE)) return;
  try {
    const content = fs.readFileSync(LOG_FILE, 'utf8');
    const lines = content.split(/\r?\n/).filter(Boolean);
    const recent = lines.slice(-MAX_MEMORY_LOGS);
    for (const line of recent) {
      try {
        const item = JSON.parse(line);
        memoryLogs.push(item);
      } catch {}
    }
  } catch (err) {
    console.warn(`[operation-log] 加载历史日志失败: ${err.message}`);
  }
}

loadHistory();
// 启动时确认一次主文件大小
checkRotationSync();

/**
 * 记录一条操作日志
 * @param {Object} opt
 * @param {string} opt.category - 分类：账号管理 | 额度风控 | 系统配置 | 凭据密钥
 * @param {string} opt.action - 操作名称：如 "批量导入", "打开桌面端", "查额度"
 * @param {string} [opt.target] - 操作对象：账号标识、系统等
 * @param {'success'|'failed'} [opt.status='success'] - 状态
 * @param {string} [opt.detail=''] - 详细信息
 * @param {string} [opt.ip=''] - 来源 IP
 * @param {string} [opt.operator='WebUI'] - 操作来源
 */
export function logOperation({
  category = '账号管理',
  action = '未知操作',
  target = '-',
  status = 'success',
  detail = '',
  ip = '',
  operator = 'WebUI',
}) {
  const now = new Date();
  const record = {
    id: `op_${now.getTime()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: now.getTime(),
    time: formatTime(now),
    category: String(category).trim(),
    action: String(action).trim(),
    // 账号邮箱只留打码形式，'all' / 密钥 id 等非邮箱标识原样记录
    target: maskLabel(String(target || '-').trim(), true),
    status: status === 'failed' ? 'failed' : 'success',
    detail: String(detail || '').trim(),
    ip: String(ip || '').replace(/^::ffff:/, ''),
    operator: String(operator || 'WebUI'),
  };

  memoryLogs.push(record);
  if (memoryLogs.length > MAX_MEMORY_LOGS) {
    memoryLogs.shift();
  }

  // 通过单一串行异步队列协调 append 与 rotate，消除并发竞态
  const line = JSON.stringify(record) + '\n';
  const bytes = Buffer.byteLength(line);
  enqueueOp(async () => {
    try {
      await ensureLogDirAsync();
      const maxBytes = getMaxFileBytes();
      if (diskBytes >= maxBytes) await checkRotationAsync();
      await fs.promises.appendFile(LOG_FILE, line, 'utf8');
      diskBytes += bytes;
      if (diskBytes >= maxBytes) await checkRotationAsync();
    } catch (err) {
      console.error('[operations] write failed:', err.code || err.message);
    }
  });

  return record;
}

/**
 * 查询操作日志（支持分类、状态、关键字与分页）
 */
export function queryOperations({
  category = '',
  status = '',
  query = '',
  limit = 100,
  offset = 0,
} = {}) {
  let list = memoryLogs.slice().reverse(); // 最新优先

  if (category && category !== 'all' && category !== '全部') {
    list = list.filter(item => item.category === category);
  }

  if (status && status !== 'all' && status !== '全部') {
    list = list.filter(item => item.status === status);
  }

  if (query) {
    const q = String(query).toLowerCase().trim();
    list = list.filter(item => (
      item.action.toLowerCase().includes(q) ||
      item.target.toLowerCase().includes(q) ||
      item.detail.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q) ||
      item.ip.toLowerCase().includes(q) ||
      item.id.toLowerCase().includes(q)
    ));
  }

  const total = list.length;
  const start = Math.max(0, parseInt(offset, 10) || 0);
  const size = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
  const items = list.slice(start, start + size);

  return {
    total,
    offset: start,
    limit: size,
    items,
  };
}

/**
 * 汇总统计数据
 */
export function getOperationStats() {
  const now = new Date();
  const todayPrefix = formatTime(now).split(' ')[0]; // YYYY-MM-DD

  let todayCount = 0;
  let successCount = 0;
  let failedCount = 0;
  const categories = {};

  for (const item of memoryLogs) {
    if (item.time && item.time.startsWith(todayPrefix)) {
      todayCount++;
    }
    if (item.status === 'success') successCount++;
    else failedCount++;

    categories[item.category] = (categories[item.category] || 0) + 1;
  }

  return {
    total: memoryLogs.length,
    today: todayCount,
    success: successCount,
    failed: failedCount,
    categories,
  };
}

/**
 * 清空操作日志（加入同一串行异步队列，避免与在途 append/rotate 冲突）
 */
export function clearOperations() {
  memoryLogs.length = 0;
  enqueueOp(async () => {
    try {
      await ensureLogDirAsync();
      await fs.promises.writeFile(LOG_FILE, '', 'utf8');
      diskBytes = 0;
    } catch (err) {
      console.warn(`[operation-log] 清空失败: ${err.message}`);
    }
  });
  return true;
}

/**
 * 等待所有已排队的异步落盘与轮转操作完成
 * @returns {Promise<void>}
 */
export function flushOperations() {
  return writeQueue;
}
