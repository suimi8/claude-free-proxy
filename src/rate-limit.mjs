/**
 * rate-limit.mjs —— 认证失败限速器
 *
 * 针对「同一来源 IP 在短时间内连续鉴权失败」的暴力破解防护：
 *   在 windowMs 滑动窗口内失败达到 max 次，则封禁该 IP blockMs 毫秒，期间直接回 429 + Retry-After。
 *
 * 纯内存实现（Map），不落盘；定时清理仅用于回收过期条目，定时器 unref，不会阻止进程退出。
 */

const SWEEP_INTERVAL_MS = 60 * 1000;
const MAX_TRACKED_IPS = 10000;

/**
 * @param {object} [opts]
 * @param {number} [opts.windowMs=60000] 失败计数滑动窗口（毫秒）
 * @param {number} [opts.max=10] 窗口内允许的最大失败次数，达到即封禁
 * @param {number} [opts.blockMs=300000] 封禁时长（毫秒）
 * @param {() => number} [opts.now=Date.now] 时间源（测试可注入）
 * @returns {{ check(ip: string): {blocked: boolean, retryAfterSec: number}, fail(ip: string): {blocked: boolean, retryAfterSec: number}, reset(ip: string): void, size(): number }}
 */
export function createFailureLimiter({ windowMs = 60_000, max = 10, blockMs = 300_000, now = Date.now } = {}) {
  const win = Number(windowMs) > 0 ? Number(windowMs) : 60_000;
  const limit = Number.isFinite(+max) && +max > 0 ? Math.floor(+max) : 10;
  const block = Number(blockMs) > 0 ? Number(blockMs) : 300_000;

  // ip -> { fails: number[] (失败时间戳), blockedUntil: number }
  const entries = new Map();
  let timer = null;

  function prune(list, t) {
    while (list.length && t - list[0] > win) list.shift();
  }

  function sweep() {
    const t = now();
    for (const [ip, e] of entries) {
      prune(e.fails, t);
      if (!e.fails.length && e.blockedUntil <= t) entries.delete(ip);
    }
    if (!entries.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function ensureTimer() {
    if (timer || typeof setInterval !== 'function') return;
    timer = setInterval(sweep, SWEEP_INTERVAL_MS);
    timer.unref?.();
  }

  function entryOf(ip) {
    let e = entries.get(ip);
    if (!e) {
      // 防止被海量伪造来源 IP 撑爆内存：超出上限时淘汰最早的条目
      while (entries.size >= MAX_TRACKED_IPS) {
        entries.delete(entries.keys().next().value);
      }
      e = { fails: [], blockedUntil: 0 };
      entries.set(ip, e);
      ensureTimer();
    }
    return e;
  }

  function state(ip) {
    const e = entries.get(ip);
    const remain = e ? e.blockedUntil - now() : 0;
    if (e && remain > 0) return { blocked: true, retryAfterSec: Math.max(1, Math.ceil(remain / 1000)) };
    return { blocked: false, retryAfterSec: 0 };
  }

  return {
    /** 请求鉴权前调用：是否处于封禁期 */
    check(ip) {
      return state(String(ip ?? ''));
    },

    /** 记一次鉴权失败；达到阈值时开始封禁 */
    fail(ip) {
      const key = String(ip ?? '');
      const e = entryOf(key);
      const t = now();
      prune(e.fails, t);
      e.fails.push(t);
      if (e.fails.length >= limit) {
        e.blockedUntil = t + block;
        e.fails.length = 0;
      }
      return state(key);
    },

    /** 鉴权成功后清除该 IP 的失败计数 */
    reset(ip) {
      entries.delete(String(ip ?? ''));
    },

    /** 当前跟踪的 IP 数（测试 / 排障用） */
    size() {
      return entries.size;
    },
  };
}
