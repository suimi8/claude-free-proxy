/**
 * upstream.mjs —— magpie-claude-free-web 上游 Claude 网页端驱动层
 *
 * 从 claude-free-proxy 的 claude-web-client.mjs / image-uploader.mjs / accounts.mjs 移植，
 * 面向插件运行环境改写：
 *   - 不依赖 undici / 共享 dispatcher，直接使用宿主（Bun）的全局 fetch；
 *   - 不持有账号池：一个 auth = 一个 Claude 会话，org 懒发现并缓存；
 *   - 错误分类保持与原版一致（challenge / rate_limit / concurrency / auth / transient / error），
 *     预输出抛错交给 magpie 做跨账号 failover。
 */
import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { nodeFetch as fetch } from './node-fetch.mjs';

export const DEFAULT_BASE = 'https://claude.ai';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export const EXT_BY_MIME = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
});

/* ------------------------------------------------------------------
 * 错误分类（与 claude-free-proxy classify 语义一致）
 * ------------------------------------------------------------------ */

export function isChallenge(text) {
  return /Just a moment|cf-browser-verification|challenge-platform|__cf_chl_|cf-error-details|Attention Required!\s*\|\s*Cloudflare|Sorry, you have been blocked/i.test(text || '');
}

export function parseResetsAt(text) {
  if (!text) return null;
  const m = /resetsAt\\?":\s*\\?"?(\d{9,})/.exec(text);
  if (!m) return null;
  let ts = +m[1];
  if (!Number.isFinite(ts) || ts <= 0) return null;
  if (ts < 1e12) ts *= 1000;
  return ts;
}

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

export function classify(status, text, headers = null) {
  if ((status === 403 || status === 401) && /"error_code"\s*:\s*"account_session_invalid"/.test(text || '')) {
    return { kind: 'session_invalid', retryable: false };
  }
  const cfMitigated = String(getHeader(headers, 'cf-mitigated') ?? '').toLowerCase() === 'challenge';
  if (cfMitigated || isChallenge(text)) return { kind: 'challenge', retryable: true };
  if (status === 429) {
    if (/resetsAt\\?":\s*null/.test(text || '')) return { kind: 'concurrency', retryable: true };
    if (/resetsAt\\?":\s*\d+/.test(text || '')) {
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
  if (status == null || status === 0) return { kind: 'transient', retryable: true };
  if (status >= 500) return { kind: 'transient', retryable: true };
  return { kind: 'error', retryable: false };
}

export function clientGoneError() {
  return Object.assign(new Error('client disconnected'), {
    name: 'AbortError', kind: 'client_gone', retryable: false, status: 499,
  });
}

const MAX_RATE_LIMIT_RESET_WINDOW_MS = 24 * 60 * 60 * 1000;

export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.ceil(now + value * 1000) : undefined;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return undefined;
  const until = /^\d+(?:\.\d+)?$/.test(text) ? Math.ceil(now + Number(text) * 1000)
    : /[a-z]{3}.*\d{2}:\d{2}:\d{2}/i.test(text) ? Date.parse(text) : NaN;
  return Number.isSafeInteger(until) && Math.abs(until) <= 8.64e15 ? Math.max(now, until) : undefined;
}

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
    ? retryAfter
    : getHeader(headers, 'retry-after');
  if (retryAfterHeader != null) {
    const parsed = parseRetryAfter(retryAfterHeader, now);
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

export function upstreamError(msg, status, text, retryAfter = null, headers = null) {
  const hdrs = headers || (retryAfter && typeof retryAfter === 'object' ? retryAfter : null);
  const { kind, retryable, resetsAt, reason } = classify(status, text, hdrs);
  return Object.assign(new Error(msg), {
    status, kind,
    retryable: status !== 429 && retryable, resetsAt, reason,
    upstreamRetryAt: status === 429 ? resolveUpstreamRetryAt(retryAfter, hdrs) : undefined,
  });
}

/* ------------------------------------------------------------------
 * 账号凭据
 * ------------------------------------------------------------------ */

const orgCache = new Map(); // keyHash -> { org, name, plan, at }
const ORG_TTL = 60 * 60 * 1000;

export function keyFingerprint(secret) {
  return createHash('sha256').update(String(secret || '')).digest('hex').slice(0, 16);
}

/* ------------------------------------------------------------------
 * Cloudflare Challenge 风暴熔断保护
 * ------------------------------------------------------------------ */

let stormThreshold = 5;
let stormWindowMs = 60_000;
let stormCooldownMs = 30_000;
const stormEvents = [];
let stormUntil = 0;

function pruneStormEvents(now = Date.now()) {
  while (stormEvents.length && now - stormEvents[0] > stormWindowMs) {
    stormEvents.shift();
  }
}

export function configureCfStorm({ threshold, windowMs, cooldownMs } = {}) {
  if (threshold !== undefined) {
    const n = Number(threshold);
    if (Number.isFinite(n) && n >= 0) stormThreshold = Math.floor(n);
  }
  if (windowMs !== undefined) {
    const n = Number(windowMs);
    if (Number.isFinite(n) && n > 0) stormWindowMs = n;
  }
  if (cooldownMs !== undefined) {
    const n = Number(cooldownMs);
    if (Number.isFinite(n) && n >= 0) stormCooldownMs = n;
  }
  if (stormThreshold === 0) stormUntil = 0;
}

export function noteChallenge(acctKey) {
  void acctKey;
  const now = Date.now();
  stormEvents.push(now);
  pruneStormEvents(now);
  if (stormThreshold > 0 && stormEvents.length >= stormThreshold) {
    stormUntil = Math.max(stormUntil, now + stormCooldownMs);
  }
}

export function noteUpstreamSuccess() {
  stormEvents.length = 0;
  stormUntil = 0;
}

export function cfStormStatus(now = Date.now()) {
  pruneStormEvents(now);
  const active = stormThreshold > 0 && now < stormUntil;
  return {
    active,
    until: now < stormUntil ? stormUntil : 0,
    count: stormEvents.length,
  };
}

export function resetCfStorm() {
  stormEvents.length = 0;
  stormUntil = 0;
}

function assertNoCfStorm() {
  const st = cfStormStatus();
  if (st.active) {
    throw Object.assign(new Error('cloudflare_challenge_storm: backoff active'), {
      status: 503,
      kind: 'cf_storm',
      retryable: true,
      upstreamRetryAt: st.until,
    });
  }
}

/**
 * 从 cookie 字符串或裸凭据中提取 sessionKey
 */
export function extractSessionKey(secret) {
  const raw = String(secret || '').trim();
  if (!raw) return '';
  if (!/sessionKey(?:%3D|=)/i.test(raw)) return raw;
  const m = /sessionKey(?:%3D|=)([^;\s]+)/i.exec(raw);
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]).trim();
  } catch {
    return m[1].trim();
  }
}

/**
 * 把用户粘贴的内容归一成账号凭据：完整 cookie 或裸 sessionKey 均可
 */
export function makeAccount(secret, options = {}) {
  const raw = String(secret || '').trim();
  const acct = {
    base: options.base || DEFAULT_BASE,
    ua: options.ua || DEFAULT_UA,
  };
  acct.sessionKey = extractSessionKey(raw);
  if (/sessionKey=|sessionKey%3D/i.test(raw)) {
    acct.cookie = raw;
  } else {
    acct.cookie = `sessionKey=${acct.sessionKey}`;
  }
  if (typeof options.proxy === 'string' && options.proxy.trim()) {
    acct.proxy = options.proxy.trim();
  }
  if (typeof options.org === 'string' && options.org.trim()) {
    acct.org = options.org.trim();
  }
  return acct;
}

function isCfChallengeResponse(headers, text) {
  return String(getHeader(headers, 'cf-mitigated') || '').toLowerCase() === 'challenge' || isChallenge(text);
}

export async function readTextWithTimeout(res, ms = 15_000, parentSignal = null) {
  if (parentSignal?.aborted) {
    try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
    throw clientGoneError();
  }
  const hasStreamReader = typeof res?.body?.getReader === 'function';
  let timer = null;
  let timedOut = false;
  let aborted = false;
  let onParentAbort = null;
  let reader = null;

  const cancelReader = () => {
    if (reader) {
      try { reader.cancel().catch(() => {}); } catch {}
    } else {
      try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
    }
  };

  let rejectGate;
  const gatePromise = new Promise((_, reject) => {
    rejectGate = reject;
  });
  gatePromise.catch(() => {});

  if (Number.isFinite(ms) && ms > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      rejectGate(Object.assign(new Error(`upstream body timeout after ${ms}ms`), {
        status: 0, kind: 'transient', retryable: true, socketReset: true,
      }));
      cancelReader();
    }, ms);
  }

  if (parentSignal && typeof parentSignal.addEventListener === 'function') {
    onParentAbort = () => {
      aborted = true;
      rejectGate(clientGoneError());
      cancelReader();
    };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    if (!hasStreamReader) {
      if (res?.body === null) return '';
      const textPromise = res.text();
      textPromise.catch(() => {});
      return await Promise.race([textPromise, gatePromise]);
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let out = '';
    for (;;) {
      const readP = reader.read();
      readP.catch(() => {});
      const { done, value } = await Promise.race([readP, gatePromise]);
      if (aborted || (parentSignal?.aborted && !timedOut)) throw clientGoneError();
      if (timedOut) {
        throw Object.assign(new Error(`upstream body timeout after ${ms}ms`), {
          status: 0, kind: 'transient', retryable: true, socketReset: true,
        });
      }
      if (done) break;
      if (value) {
        out += typeof value === 'string'
          ? value
          : decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } catch (e) {
    cancelReader();
    if (aborted || (parentSignal?.aborted && !timedOut)) throw clientGoneError();
    if (timedOut) {
      throw Object.assign(new Error(`upstream body timeout after ${ms}ms`), {
        status: 0, kind: 'transient', retryable: true, socketReset: true,
      });
    }
    if (e?.kind) throw e;
    throw Object.assign(new Error(`upstream body read error: ${e?.message || e}`), {
      status: 0, kind: 'transient', retryable: true, socketReset: isSocketResetError(e),
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (onParentAbort && parentSignal && typeof parentSignal.removeEventListener === 'function') {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
    if (reader) {
      try { reader.releaseLock(); } catch {}
    }
  }
}

/**
 * 懒发现 organization（GET /api/organizations），带 1 小时缓存
 */
export async function ensureOrg(acct, signal) {
  assertNoCfStorm();
  if (acct.org) return acct.org;
  const fp = keyFingerprint(acct.cookie || acct.sessionKey || '');
  const cached = orgCache.get(fp);
  if (cached && Date.now() - cached.at < ORG_TTL) {
    acct.org = cached.org;
    return cached.org;
  }
  const base = acct.base || DEFAULT_BASE;
  await paceUpstream(signal);
  const r = await upstreamFetch(`${base}/api/organizations`, {
    headers: {
      cookie: acct.cookie,
      'user-agent': acct.ua || DEFAULT_UA,
      accept: 'application/json',
      origin: base,
      referer: base + '/',
    },
    proxy: acct?.proxy,
    timeoutMs: 12000,
    signal,
  });
  const txt = await readTextWithTimeout(r, 15_000, signal);
  if (isCfChallengeResponse(r.headers, txt)) {
    noteChallenge(fp);
    if (r.status !== 429) {
      throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
    }
  }
  if (!r.ok) {
    throw upstreamError(`discover_org ${r.status}: ${txt.slice(0, 200)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
  }
  let arr;
  try { arr = JSON.parse(txt); } catch {
    throw Object.assign(new Error('discover_org 响应不是 JSON'), { status: 502, kind: 'transient', retryable: true });
  }
  const list = Array.isArray(arr) ? arr : (arr.data || []);
  const org = list[0]?.uuid;
  if (!org) throw Object.assign(new Error('no organization returned'), { status: 404, kind: 'auth', retryable: false });
  acct.org = org;
  orgCache.set(fp, { org, name: list[0]?.name || '', plan: list[0]?.rate_limit_tier || '', at: Date.now() });
  return org;
}

/* ------------------------------------------------------------------
 * HTTP 请求头与上游调用
 * ------------------------------------------------------------------ */

export function webHeaders(acct, extra = {}) {
  const ua = acct?.ua || DEFAULT_UA;
  const major = (String(ua).match(/Chrome\/(\d+)/) || [])[1] || '140';
  const platform = /Macintosh|Mac OS/i.test(ua) ? '"macOS"' : /Linux/i.test(ua) ? '"Linux"' : '"Windows"';
  const base = acct?.base || DEFAULT_BASE;
  return {
    'cookie': acct?.cookie || `sessionKey=${acct?.sessionKey}`,
    'user-agent': ua,
    'accept': 'application/json, text/event-stream',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    'origin': base,
    'referer': base + '/',
    'sec-ch-ua': `"Chromium";v="${major}", "Not?A_Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': platform,
    ...extra,
  };
}

/**
 * 全局上游请求节奏整形（可选）：UPSTREAM_MAX_RPS 未设置时零开销
 */
let lastAdmitAt = 0;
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

export async function upstreamFetch(url, init = {}, attempts = 2) {
  let lastErr;
  const method = String(init.method || 'GET').toUpperCase();
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      if (e?.name === 'AbortError' || init?.signal?.aborted) throw clientGoneError();
      lastErr = e;
      if (i < attempts - 1 && !init?.signal?.aborted && (isSocketResetError(e) || method === 'GET')) continue;
      throw Object.assign(new Error(`upstream network error: ${e?.message || e}`),
        { status: 0, kind: 'transient', retryable: true, socketReset: isSocketResetError(e) });
    }
  }
  throw lastErr;
}

/**
 * 在上游 Claude 组织下创建临时对话会话
 */
export async function createConversation(acct, name, signal) {
  assertNoCfStorm();
  const uuid = randomUUID();
  const base = acct?.base || DEFAULT_BASE;
  await ensureOrg(acct, signal);
  await paceUpstream(signal);
  const r = await upstreamFetch(`${base}/api/organizations/${acct.org}/chat_conversations`, {
    method: 'POST',
    headers: webHeaders(acct),
    body: JSON.stringify({ uuid, name: (name || 'magpie').slice(0, 60), is_temporary: true }),
    proxy: acct?.proxy,
    timeoutMs: 15000,
    signal,
  });
  const txt = await readTextWithTimeout(r, 15_000, signal);
  if (isCfChallengeResponse(r.headers, txt)) {
    noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
    if (r.status !== 429) {
      throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
    }
  }
  if (r.ok || r.status === 201) {
    return uuid;
  }
  throw upstreamError(`create_conversation ${r.status}: ${txt.slice(0, 300)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
}

/**
 * 发起上游 completion 请求，返回 SSE ReadableStream
 */
export async function callCompletion(acct, convId, body, signal) {
  assertNoCfStorm();
  const base = acct?.base || DEFAULT_BASE;
  const url = `${base}/api/organizations/${acct.org}/chat_conversations/${convId}/completion`;
  await paceUpstream(signal);
  const rawHeadersTimeout = Number(process.env.UPSTREAM_HEADERS_TIMEOUT_MS);
  const headersTimeoutMs = Number.isFinite(rawHeadersTimeout) && rawHeadersTimeout > 0 ? rawHeadersTimeout : 180_000;
  const r = await upstreamFetch(url, {
    method: 'POST',
    headers: webHeaders(acct),
    body: JSON.stringify(body),
    proxy: acct?.proxy,
    timeoutMs: headersTimeoutMs,
    signal,
  });
  if (!r.ok) {
    const txt = await readTextWithTimeout(r, 15_000, signal);
    if (isCfChallengeResponse(r.headers, txt)) {
      noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
      if (r.status !== 429) {
        throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
      }
    }
    throw upstreamError(`completion ${r.status}: ${txt.slice(0, 400)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
  }
  if (String(getHeader(r.headers, 'cf-mitigated') || '').toLowerCase() === 'challenge') {
    try { await r.body?.cancel?.(); } catch {}
    noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
    throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
  }
  const ct = String(getHeader(r.headers, 'content-type') || '').toLowerCase();
  if (ct.includes('text/html')) {
    const txt = await readTextWithTimeout(r, 15_000, signal);
    if (isChallenge(txt)) {
      noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
      throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
    }
    throw Object.assign(new Error(`completion unexpected html response: ${txt.slice(0, 200)}`), {
      status: 502, kind: 'transient', retryable: true,
    });
  }
  return r.body;
}

/* ------------------------------------------------------------------
 * 图片收集与上传
 * ------------------------------------------------------------------ */

export function parseDataUrl(s) {
  const m = /^data:([^;,]+)?(;charset=[^;,]+)?(;base64)?,(.*)$/s.exec(s);
  if (!m) return null;
  const mime = (m[1] || '').toLowerCase();
  if (!mime.startsWith('image/')) return null;
  try {
    const bytes = m[3] ? Buffer.from(m[4], 'base64') : Buffer.from(decodeURIComponent(m[4]), 'utf8');
    if (!bytes.length) return null;
    return { bytes, mime };
  } catch {
    return null;
  }
}

const denied = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  denied.addSubnet(ip, bits, 'ipv4');
}

const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
]) {
  denied.addSubnet(ip, bits, 'ipv6');
}

const ssrfError = (message, status = 400) => Object.assign(new Error(message), { status, retryable: false });

/** 判断 IP 地址是否为公网可路由单播地址 */
export function isPublicIP(address) {
  const n = isIP(address);
  if (n === 4) return !denied.check(address, 'ipv4');
  return n === 6 && !address.includes('%') && global6.check(address, 'ipv6') && !denied.check(address, 'ipv6');
}

/** 校验远程 URL 仅允许标准端口公网 HTTP(S)，禁止 userinfo 与内网/保留主机 */
export function publicURL(value, base) {
  let u;
  try {
    u = new URL(value, base);
  } catch {
    throw ssrfError('无效的远程 URL');
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port) {
    throw ssrfError('仅允许标准端口的公共 HTTP(S) URL，且不能带凭据');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (
    isIP(host)
      ? !isPublicIP(host)
      : !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)
  ) {
    throw ssrfError('不允许访问该网络地址');
  }
  return u;
}

/** 将 DNS 解析直接绑定到 socket，拒绝任何非公网或混杂解析结果 */
export function publicLookup(resolve = lookup) {
  return (host, opts, cb) => {
    resolve(host, { all: true, verbatim: true })
      .then((rows) => {
        if (!rows.length || rows.some((r) => !isPublicIP(r.address))) throw ssrfError('域名未解析到公共地址');
        const family = typeof opts === 'number' ? opts : opts?.family;
        const candidates = rows.filter((r) => !family || r.family === family);
        if (!candidates.length) throw ssrfError('无可用的公共地址');
        if (opts?.all) cb(null, candidates);
        else cb(null, candidates[0].address, candidates[0].family);
      })
      .catch(cb);
  };
}

function requestPublic(u, { signal, accept }) {
  return new Promise((resolve, reject) => {
    const transport = u.protocol === 'https:' ? https : http;
    transport
      .get(
        u,
        {
          agent: false,
          lookup: publicLookup(),
          signal,
          headers: {
            accept,
            'accept-encoding': 'identity',
            'user-agent': 'Mozilla/5.0 (compatible; GatewayFetch/1.0)',
          },
        },
        resolve
      )
      .on('error', reject);
  });
}

/**
 * 下载远程图片（带 SSRF 防护：公网 URL/DNS 校验、最多 4 跳重定向且禁止 HTTPS 降级、
 * 强制 image/* 响应头与 20MB 字节上限）。
 */
export async function fetchImageBytes(
  url,
  signal,
  { maxBytes = MAX_IMAGE_BYTES, timeoutMs = 30000, accept = 'image/*', request = requestPublic } = {}
) {
  let u = publicURL(url);
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  for (let hops = 0; ; hops++) {
    deadline.throwIfAborted();
    const res = await request(u, { signal: deadline, accept });
    try {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        if (hops >= 4 || !res.headers.location) throw ssrfError('重定向无效或次数过多');
        const next = publicURL(res.headers.location, u);
        if (u.protocol === 'https:' && next.protocol !== 'https:') throw ssrfError('不允许 HTTPS 降级重定向');
        u = next;
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) throw ssrfError(`HTTP ${res.statusCode}`, 502);
      const mime = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!mime.startsWith('image/')) throw ssrfError('远程资源不是图片');
      if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
        throw ssrfError('不接受压缩的远程正文', 502);
      }
      if (Number(res.headers['content-length']) > maxBytes) {
        throw ssrfError(`图片过大 ${res.headers['content-length']}B`, 413);
      }
      let used = 0;
      const chunks = [];
      for await (const chunk of res) {
        deadline.throwIfAborted();
        used += chunk.length;
        if (used > maxBytes) throw ssrfError(`图片过大 ${used}B`, 413);
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks, used);
      if (!bytes.length) throw ssrfError('远程图片内容为空');
      return { bytes, mime };
    } finally {
      res.destroy();
    }
  }
}

export async function resolveImage(ref, signal) {
  const s = String(ref || '').trim();
  if (!s) throw new Error('图片引用为空');
  if (s.startsWith('data:')) {
    const p = parseDataUrl(s);
    if (!p) throw new Error('无法解析的图片 data URL');
    if (p.bytes.length > MAX_IMAGE_BYTES) throw new Error(`图片过大 ${p.bytes.length}B`);
    return { ...p, name: `image.${EXT_BY_MIME[p.mime] || 'bin'}` };
  }
  if (/^https?:\/\//i.test(s)) {
    const { bytes, mime } = await fetchImageBytes(s, signal);
    return { bytes, mime, name: `image.${EXT_BY_MIME[mime] || 'bin'}` };
  }
  throw new Error(`不支持的图片引用（仅 data URL / http(s)）: ${s.slice(0, 60)}`);
}

export function imagesOfContent(content) {
  const out = [];
  if (!Array.isArray(content)) return out;
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const t = typeof c.type === 'string' ? c.type : '';
    if (t === 'image_url') {
      const u = typeof c.image_url === 'string' ? c.image_url : c.image_url?.url;
      if (typeof u === 'string' && u) out.push(u);
      continue;
    }
    if (!t.includes('image')) continue;
    const src = c.source;
    if (src && src.type === 'base64' && typeof src.data === 'string') {
      out.push(`data:${src.media_type || 'image/png'};base64,${src.data}`);
    } else if (typeof src?.url === 'string' && src.url) {
      out.push(src.url);
    } else if (typeof c.image_url === 'string' && c.image_url) {
      out.push(c.image_url);
    } else if (typeof c.image_url?.url === 'string' && c.image_url.url) {
      out.push(c.image_url.url);
    } else if (typeof c.url === 'string' && c.url) {
      out.push(c.url);
    } else if (typeof c.data === 'string' && c.data) {
      out.push(`data:${c.media_type || c.mime_type || 'image/png'};base64,${c.data}`);
    }
  }
  return out;
}

export function hasImgBlocks(content) {
  return Array.isArray(content) && imagesOfContent(content).length > 0;
}

export function collectImages(input) {
  const msgs = Array.isArray(input) ? input : (Array.isArray(input?.messages) ? input.messages : []);
  const rendered = m => m && (m.role === 'system' || m.role === 'developer' ||
    m.role === 'user' || m.role === 'assistant' || m.role === 'tool' || m.role === 'function');
  const isSys = m => m.role === 'system' || m.role === 'developer';
  const out = [];
  for (const m of msgs) if (rendered(m) && isSys(m)) out.push(...imagesOfContent(m.content));
  for (const m of msgs) if (rendered(m) && !isSys(m)) out.push(...imagesOfContent(m.content));
  return out;
}

/**
 * 上传单张图片到上游 /api/{org}/upload，换取 file_uuid
 */
export async function uploadOne(acct, img, signal) {
  assertNoCfStorm();
  let r, txt;
  try {
    await ensureOrg(acct, signal);
    await paceUpstream(signal);
    const base = acct.base || DEFAULT_BASE;
    const headers = webHeaders(acct, { 'accept': '*/*', 'referer': `${base}/new` });
    const boundary = `----WebKitFormBoundary${randomUUID().replace(/-/g, '')}`;
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${img.name}"\r\nContent-Type: ${img.mime}\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const bodyBuffer = Buffer.concat([head, img.bytes, tail]);
    headers['content-type'] = `multipart/form-data; boundary=${boundary}`;

    r = await upstreamFetch(`${base}/api/${acct.org}/upload`, {
      method: 'POST',
      headers,
      body: new Uint8Array(bodyBuffer),
      proxy: acct?.proxy,
      timeoutMs: 30000,
      signal,
    });
    txt = await readTextWithTimeout(r, 15_000, signal);
  } catch (err) {
    if (err?.name === 'AbortError' || err?.kind === 'client_gone' || signal?.aborted) throw clientGoneError();
    if (err?.kind) throw err;
    throw Object.assign(new Error(`upload network error: ${err.message || err}`), {
      status: 0, kind: 'transient', retryable: true,
    });
  }
  const cfHit = isCfChallengeResponse(r.headers, txt);
  if (!r.ok) {
    if (cfHit) {
      noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
      if (r.status !== 429) {
        throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
      }
    }
    throw upstreamError(`upload ${r.status}: ${txt.slice(0, 300)}`, r.status, txt, getHeader(r.headers, 'retry-after'), r.headers);
  }
  if (cfHit) {
    noteChallenge(keyFingerprint(acct?.cookie || acct?.sessionKey || ''));
    throw Object.assign(new Error('cloudflare_challenge'), { kind: 'challenge', retryable: true, status: 403 });
  }
  let j;
  try { j = JSON.parse(txt); } catch {
    throw Object.assign(new Error('upload 响应不是 JSON'), { status: 502, kind: 'transient', retryable: true });
  }
  const uuid = j.file_uuid || j.uuid;
  if (!uuid) {
    throw Object.assign(new Error(`upload 没有 file_uuid: ${JSON.stringify(j).slice(0, 200)}`), {
      status: 502, kind: 'transient', retryable: true,
    });
  }
  noteUpstreamSuccess();
  return uuid;
}

/* 图片 uuid 缓存：`${fp}\n${sha256}` -> { uuid, at } */
const IMAGE_CACHE = new Map();
const IMAGE_CACHE_TTL = 60 * 60 * 1000;
const IMAGE_CACHE_MAX = 1000;

function cacheGet(key) {
  const entry = IMAGE_CACHE.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > IMAGE_CACHE_TTL) {
    IMAGE_CACHE.delete(key);
    return undefined;
  }
  IMAGE_CACHE.delete(key);
  IMAGE_CACHE.set(key, entry);
  return entry;
}

function cacheSet(key, uuid) {
  if (IMAGE_CACHE.has(key)) IMAGE_CACHE.delete(key);
  else if (IMAGE_CACHE.size >= IMAGE_CACHE_MAX) {
    const oldest = IMAGE_CACHE.keys().next().value;
    if (oldest !== undefined) IMAGE_CACHE.delete(oldest);
  }
  IMAGE_CACHE.set(key, { uuid, at: Date.now() });
}

/**
 * 批量并发上传图片：可重试错误上抛（交给 magpie failover），格式错误静默降级
 */
export async function uploadImages(acct, images, signal) {
  const tasks = images.map(async (ref, idx) => {
    const imgIndex = idx + 1;
    if (signal?.aborted) throw clientGoneError();
    try {
      const img = await resolveImage(ref, signal);
      const key = `${keyFingerprint(acct.cookie || acct.sessionKey || '')}\n${createHash('sha256').update(img.bytes).digest('hex')}`;
      const hit = cacheGet(key);
      let uuid = hit ? hit.uuid : null;
      if (!uuid) {
        uuid = await uploadOne(acct, img, signal);
        cacheSet(key, uuid);
      }
      return { ok: true, index: imgIndex, uuid };
    } catch (e) {
      if (e?.name === 'AbortError' || e?.kind === 'client_gone' || signal?.aborted) throw clientGoneError();
      if (
        e?.retryable ||
        e?.status === 429 ||
        e?.kind === 'rate_limit' ||
        e?.kind === 'concurrency' ||
        e?.kind === 'challenge' ||
        e?.kind === 'cf_storm' ||
        e?.kind === 'session_invalid' ||
        e?.kind === 'auth'
      ) {
        throw e;
      }
      const reason = String(e.message || e).slice(0, 160);
      console.warn(`[image] 第 ${imgIndex} 张跳过: ${reason}`);
      return { ok: false, index: imgIndex, err: `第 ${imgIndex} 张图片 (#${imgIndex}): ${reason}` };
    }
  });
  const results = await Promise.all(tasks);
  const uuids = results.filter(r => r.ok).map(r => r.uuid);
  const failed = results.filter(r => !r.ok).map(r => r.err);
  const failedIndices = results.filter(r => !r.ok).map(r => r.index);
  return { uuids, failed, failedIndices };
}
