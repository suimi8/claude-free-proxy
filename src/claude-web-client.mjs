/**
 * claude-web-client.mjs —— 上游 Claude 逆向驱动模块
 *
 * 彻底将向 Claude 网页端发起的私有通信协议（会话创建、Completion 发起、上游请求分类、
 * 风暴与重试退避判断）封装成自洽的 Client 驱动层。
 */
import { randomUUID } from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { DEFAULT_UA } from './accounts.mjs';
import { getSharedDispatcher } from './network-optimizer.mjs';
import { parseRetryAfter } from './upstream-backoff.mjs';

/* —— CF challenge 风暴检测：近 5 分钟 challenge 失败次数，供 WebUI 弹横幅提醒批量过CF —— */
export const CF_CHALLENGE_EVENTS = [];
export const CF_STORM_WINDOW_MS = 5 * 60 * 1000;
export const CF_STORM_MIN = +(process.env.CF_STORM_MIN || 10);

/**
 * 记录一次 Cloudflare challenge 拦截事件
 */
export function noteChallenge() {
  const now = Date.now();
  CF_CHALLENGE_EVENTS.push(now);
  while (CF_CHALLENGE_EVENTS.length && now - CF_CHALLENGE_EVENTS[0] > CF_STORM_WINDOW_MS) {
    CF_CHALLENGE_EVENTS.shift();
  }
}

/**
 * 判断当前是否处于 CF challenge 风暴状态
 * @returns {{ active: boolean, count: number, window_min: number, threshold: number }}
 */
export function cfStormActive() {
  const now = Date.now();
  while (CF_CHALLENGE_EVENTS.length && now - CF_CHALLENGE_EVENTS[0] > CF_STORM_WINDOW_MS) {
    CF_CHALLENGE_EVENTS.shift();
  }
  return {
    active: CF_CHALLENGE_EVENTS.length >= CF_STORM_MIN,
    count: CF_CHALLENGE_EVENTS.length,
    window_min: CF_STORM_WINDOW_MS / 60000,
    threshold: CF_STORM_MIN,
  };
}

/**
 * 清空所有 CF challenge 事件（例如手动清空冷却时）
 */
export function resetChallengeStorm() {
  CF_CHALLENGE_EVENTS.length = 0;
}
export const clearChallengeEvents = resetChallengeStorm;

/**
 * 构造访问 Claude Web 接口所需的 HTTP 请求头
 * @param {object} acct - 账号对象
 * @returns {Record<string, string>}
 */
export function webHeaders(acct) {
  const ua = acct?.ua || DEFAULT_UA;
  const major = (String(ua).match(/Chrome\/(\d+)/) || [])[1] || '140';
  const platform = /Macintosh|Mac OS/i.test(ua) ? '"macOS"' : /Linux/i.test(ua) ? '"Linux"' : '"Windows"';
  return {
    'cookie': acct?.cookie || `sessionKey=${acct?.sessionKey}`,
    'user-agent': ua,
    'accept': 'application/json, text/event-stream',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    'origin': acct?.base || 'https://claude.ai',
    'referer': (acct?.base || 'https://claude.ai') + '/',
    'sec-ch-ua': `"Chromium";v="${major}", "Not?A_Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': platform,
  };
}

/**
 * 判断响应正文是否包含 Cloudflare 质询特征
 * @param {string} text
 * @returns {boolean}
 */
export function isChallenge(text) {
  return /Just a moment|cf-browser-verification|challenge-platform|__cf_chl_|cf-error-details|Attention Required!\s*\|\s*Cloudflare|Sorry, you have been blocked/i.test(text || '');
}

/**
 * 从上游 429 响应体里抠出「配额窗口恢复时刻」。
 * 上游把 exceeded_limit 塞在 error.message 里（还是一层转义后的 JSON），所以直接扫文本。
 * @param {string} text
 * @returns {number|null} epoch 毫秒（上游给的是秒）
 */
export function parseResetsAt(text) {
  if (!text) return null;
  const m = /resetsAt\\?":\s*\\?"?(\d{9,})/.exec(text);
  if (!m) return null;
  let ts = +m[1];
  if (!Number.isFinite(ts) || ts <= 0) return null;
  if (ts < 1e12) ts *= 1000;          // 上游给的是秒
  return ts;
}

/**
 * 配额窗口类型（five_hour / seven_day / per_model），只用于展示
 * @param {string} text
 * @returns {string}
 */
export function parseLimitReason(text) {
  const m = /representativeClaim\\?":\s*\\?"?([a-z_]+)/.exec(text || '');
  return m ? m[1] : '';
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const target = name.toLowerCase();
  if (Object.hasOwn(headers, name)) return headers[name];
  if (Object.hasOwn(headers, target)) return headers[target];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

/**
 * 把上游状态码/正文归类成 { kind, retryable, resetsAt, reason }，供池做冷却与 failover 决策
 * @param {number|null} status
 * @param {string} text
 * @param {Headers|Record<string, string>|null} [headers]
 * @returns {{ kind: string, retryable: boolean, resetsAt?: number|null, reason?: string }}
 */
export function classify(status, text, headers = null) {
  if ((status === 403 || status === 401) && /"error_code"\s*:\s*"account_session_invalid"/.test(text || '')) {
    return { kind: 'session_invalid', retryable: false };
  }
  const cfMitigated = String(getHeader(headers, 'cf-mitigated') ?? '').toLowerCase() === 'challenge';
  if (cfMitigated || isChallenge(text)) return { kind: 'challenge', retryable: true };
  if (status === 429) {
    // 上游有两种 429：账号并发满（concurrent_limit_reached，resetsAt 为 null）与
    // 配额用尽（exceeded_limit，resetsAt 是具体时间戳）。实测语料：并发型 103/103 含
    // resetsAt":null、配额型 0/38 含 null —— 所以 null 优先判，再退回 concurr 字样兜底。
    // 并发型等几秒即可恢复，绝不能按配额限流冷却 1~30 分钟。
    if (/resetsAt\\?":\s*null/.test(text || '')) return { kind: 'concurrency', retryable: true };
    if (/resetsAt\\?":\s*\d+/.test(text || '')) {
      // 配额用尽：带上精确恢复时刻 -> 列入「429 耗尽池」，到点自动回有效池
      return {
        kind: 'rate_limit', retryable: true,
        resetsAt: parseResetsAt(text), reason: parseLimitReason(text),
      };
    }
    if (/concurr/i.test(text || '')) return { kind: 'concurrency', retryable: true };
    return { kind: 'rate_limit', retryable: true };
  }
  if (status === 403 && /"error_code"\s*:\s*"region_unavailable"|isn't available in your region/i.test(text || '')) {
    return { kind: 'transient', retryable: true };
  }
  if (status === 401 || status === 403) return { kind: 'auth', retryable: true };
  // 没有状态码 = fetch 网络层失败（DNS/连接重置/超时）；5xx = 上游抖动。
  // 两者都值得重试，且不排除账号（换个账号也可能撞上同一段网络问题）。
  if (status == null || status === 0) return { kind: 'transient', retryable: true };
  if (status >= 500) return { kind: 'transient', retryable: true };
  return { kind: 'error', retryable: false };   // 400 等：换账号也没用，别浪费
}

/**
 * 客户端断连统一错误：不算上游故障，不触发账号冷却/失败计数
 * @returns {Error}
 */
export function clientGoneError() {
  return Object.assign(new Error('client disconnected'), {
    name: 'AbortError', kind: 'client_gone', retryable: false, status: 499,
  });
}

/**
 * 判断网络异常是否为 Socket 重置错误
 * @param {any} e
 * @returns {boolean}
 */
export function isSocketResetError(e) {
  if (!e) return false;
  const code = e.code || e.cause?.code;
  const msg = String(e.message || e.cause?.message || '');
  return code === 'UND_ERR_SOCKET' ||
    code === 'ECONNRESET' ||
    code === 'ECONNABORTED' ||
    code === 'EPIPE' ||
    /other side closed|socket|econnreset|und_err_socket|broken pipe/i.test(msg);
}

function createHeaderTimeoutSignal(parentSignal, timeoutMs) {
  const ctl = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ctl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctl.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        ctl.abort(new Error(`upstream header timeout after ${timeoutMs}ms`));
      }, timeoutMs)
    : null;
  timer?.unref?.();
  return {
    signal: ctl.signal,
    timedOut: () => timedOut,
    clear() {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * 向 Claude 上游发送网络请求并自带长连接与 Socket 抖动自动重试
 * @param {string} url
 * @param {object} init
 * @param {number} attempts
 * @returns {Promise<Response>}
 */
export async function upstreamFetch(url, init = {}, attempts = 2) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const dispatcher = getSharedDispatcher();
      return await undiciFetch(url, { ...init, dispatcher });
    } catch (e) {
      if (e?.name === 'AbortError' || init?.signal?.aborted) throw clientGoneError();
      lastErr = e;
      if (i < attempts - 1 && isSocketResetError(e) && !init?.signal?.aborted) {
        console.warn(`[network] upstreamFetch socket reset (${e?.cause?.code || e.message}), retrying immediately with fresh socket...`);
        continue;
      }
      const inner = e?.cause ? `: ${e.cause.code || e.cause.message || e.cause}` : '';
      throw Object.assign(new Error(`upstream network error: ${e?.message || e}${inner}`),
        { status: 0, kind: 'transient', retryable: true, socketReset: isSocketResetError(e) });
    }
  }
  throw lastErr;
}

const MAX_RATE_LIMIT_RESET_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 解析 x-ratelimit-reset / ratelimit-reset 响应头：
 * 支持 epoch 毫秒 (>= 1e12)、epoch 秒 (>= 1e9)、相对秒数 (<= 86400) 以及 ISO/HTTP 日期字符串，
 * 并限制在 [now, now + 24h] 合理区间内，避免 epoch 秒被误当成相对秒数导致几十年锁定。
 * @param {string|number|null|undefined} value
 * @param {number} [now=Date.now()]
 * @returns {number|undefined}
 */
export function parseRateLimitReset(value, now = Date.now()) {
  if (value == null) return undefined;
  let until = NaN;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value >= 1e15) return undefined;
    if (value >= 1e12) until = Math.ceil(value);
    else if (value >= 1e9) until = Math.ceil(value * 1000);
    else if (value <= 86400) until = now + Math.ceil(value * 1000);
    else return undefined;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const n = Number(text);
      if (!Number.isFinite(n) || n < 0 || n >= 1e15) return undefined;
      if (n >= 1e12) until = Math.ceil(n);
      else if (n >= 1e9) until = Math.ceil(n * 1000);
      else if (n <= 86400) until = now + Math.ceil(n * 1000);
      else return undefined;
    } else if (
      /[a-z]{3}.*\d{2}:\d{2}:\d{2}/i.test(text) ||
      /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(text)
    ) {
      until = Date.parse(text);
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(until) || Math.abs(until) > 8.64e15) return undefined;
  return Math.min(Math.max(now, until), now + MAX_RATE_LIMIT_RESET_WINDOW_MS);
}

function resolveUpstreamRetryAt(retryAfter, headers, now = Date.now()) {
  const retryAfterHeader = (typeof retryAfter === 'string' || typeof retryAfter === 'number')
    ? String(retryAfter)
    : getHeader(headers, 'retry-after');
  if (retryAfterHeader != null) {
    const parsed = parseRetryAfter(String(retryAfterHeader), now);
    if (parsed !== undefined) return parsed;
  }
  for (const key of ['x-ratelimit-reset', 'ratelimit-reset']) {
    const resetVal = getHeader(headers, key);
    if (resetVal != null) {
      const parsed = parseRateLimitReset(resetVal, now);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

/**
 * 封装上游错误并附加分类诊断字段
 * @param {string} msg
 * @param {number} status
 * @param {string} text
 * @param {string|null} [retryAfter]
 * @param {Headers|Record<string, string>|null} [headers]
 * @returns {Error}
 */
export function upstreamError(msg, status, text, retryAfter = null, headers = null) {
  const hdrs = headers || (retryAfter && typeof retryAfter === 'object' ? retryAfter : null);
  const { kind, retryable, resetsAt, reason } = classify(status, text, hdrs);
  return Object.assign(new Error(msg), {
    status, kind,
    retryable: status !== 429 && retryable, resetsAt, reason,
    upstreamRetryAt: status === 429 ? resolveUpstreamRetryAt(retryAfter, hdrs) : undefined,
  });
}

/**
 * 全局上游请求节奏整形（请求间隔法）：把客户端（Claude CLI / Codex CLI 等智能体循环）
 * 的脉冲并发摊平到 UPSTREAM_MAX_RPS 之下，从源头减少边缘频控 429 的触发。
 * 默认关闭（UPSTREAM_MAX_RPS 未设置或 <=0 时零开销、零行为变化）。
 *
 * 实现：单线程事件循环内同步分配时间槽（无 await 穿插，天然原子），
 * 并发调用各自拿到不重叠的槽位后异步等待 —— 等价于令牌桶的最小间隔形态。
 * 只约束「请求发起节奏」，不限制在途流式响应数量（长生成不受影响）。
 */
let lastAdmitAt = 0;

/** 计算当前调用应等待的毫秒数，并占用下一个时间槽（测试可注入时钟） */
export function paceUpstreamDelay(now = Date.now()) {
  const rps = Number(process.env.UPSTREAM_MAX_RPS);
  if (!Number.isFinite(rps) || rps <= 0) return 0;
  const interval = 1000 / rps;
  const slot = Math.max(now, lastAdmitAt + interval);
  lastAdmitAt = slot;
  return slot - now;
}

export async function paceUpstream(signal) {
  if (signal?.aborted) throw clientGoneError();
  const wait = paceUpstreamDelay();
  if (wait <= 0) return;
  await new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(clientGoneError());
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, wait);
    timer.unref?.();
  });
}

/**
 * 在上游 Claude 组织下创建临时对话会话
 * @param {object} acct - 账号凭据对象
 * @param {string} name - 会话标题
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} 会话 UUID
 */
export async function createConversation(acct, name, signal) {
  const uuid = randomUUID();
  const base = acct?.base || 'https://claude.ai';
  await paceUpstream(signal);
  const timeout = createHeaderTimeoutSignal(signal, 15_000);
  let r, txt;
  try {
    r = await upstreamFetch(`${base}/api/organizations/${acct.org}/chat_conversations`, {
      method: 'POST',
      headers: webHeaders(acct),
      body: JSON.stringify({ uuid, name: (name || 'proxy').slice(0, 60), is_temporary: true }),
      signal: timeout.signal,
    });
    txt = await r.text();
  } catch (e) {
    try { r?.body?.cancel?.().catch?.(() => {}); } catch {}
    if (!signal?.aborted && timeout.timedOut()) {
      throw Object.assign(new Error('upstream network error: create_conversation timeout'), {
        status: 0, kind: 'transient', retryable: true, socketReset: false,
      });
    }
    throw e;
  } finally {
    timeout.clear();
  }
  if (r.ok || r.status === 201) return uuid;
  if (r.status !== 429 && (String(getHeader(r.headers, 'cf-mitigated') || '').toLowerCase() === 'challenge' || isChallenge(txt))) {
    throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
  }
  throw upstreamError(`create_conversation ${r.status}: ${txt.slice(0, 300)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
}

/**
 * 发起上游 completion 请求，返回 SSE ReadableStream
 * @param {object} acct - 账号凭据对象
 * @param {string} convId - 会话 UUID
 * @param {object} body - 请求载荷
 * @param {AbortSignal} [signal]
 * @returns {Promise<ReadableStream>}
 */
export async function callCompletion(acct, convId, body, signal) {
  const base = acct?.base || 'https://claude.ai';
  const url = `${base}/api/organizations/${acct.org}/chat_conversations/${convId}/completion`;
  await paceUpstream(signal);
  const rawHeadersTimeout = Number(process.env.UPSTREAM_HEADERS_TIMEOUT_MS);
  const headersTimeoutMs = Number.isFinite(rawHeadersTimeout) && rawHeadersTimeout > 0 ? rawHeadersTimeout : 180_000;
  const hdrTimeout = createHeaderTimeoutSignal(signal, headersTimeoutMs);
  let r;
  try {
    r = await upstreamFetch(url, {
      method: 'POST',
      headers: webHeaders(acct),
      body: JSON.stringify(body),
      signal: hdrTimeout.signal,
    });
  } catch (e) {
    if (!signal?.aborted && hdrTimeout.timedOut()) {
      throw Object.assign(new Error('upstream network error: completion header timeout'), {
        status: 0, kind: 'transient', retryable: true, socketReset: false,
      });
    }
    throw e;
  } finally {
    hdrTimeout.clear();
  }
  if (!r.ok) {
    const errTimeout = createHeaderTimeoutSignal(signal, 15_000);
    let txt = '';
    try {
      const textPromise = r.text();
      textPromise.catch(() => {});
      const abortPromise = errTimeout.signal.aborted
        ? Promise.reject(new Error('error body timeout'))
        : new Promise((_, reject) => {
            errTimeout.signal.addEventListener('abort', () => reject(new Error('error body timeout')), { once: true });
          });
      txt = await Promise.race([textPromise, abortPromise]);
    } catch {
      try { r.body?.cancel?.().catch?.(() => {}); } catch {}
      if (signal?.aborted) throw clientGoneError();
    } finally {
      errTimeout.clear();
    }
    if (r.status !== 429 && (String(getHeader(r.headers, 'cf-mitigated') || '').toLowerCase() === 'challenge' || isChallenge(txt))) {
      throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
    }
    throw upstreamError(`completion ${r.status}: ${txt.slice(0, 400)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
  }
  return r.body;
}

/**
 * 面向对象的 Claude 网页驱动客户端封装
 */
export class ClaudeWebClient {
  constructor(account, options = {}) {
    this.account = account;
    this.options = options;
  }

  getHeaders() {
    return webHeaders(this.account);
  }

  createConversation(name, signal) {
    return createConversation(this.account, name, signal);
  }

  callCompletion(convId, body, signal) {
    return callCompletion(this.account, convId, body, signal);
  }

  fetch(url, init, attempts) {
    return upstreamFetch(url, init, attempts);
  }
}
