/**
 * usage.mjs —— auth.usage 钩子：主动探测 claude.ai 免费档额度窗口
 *
 * 移植自 claude-free-proxy quota-probe.mjs：上游只在 completion 响应的
 * message_limit 事件里带 5h/7d 窗口利用率（0~1）与 resets_at，因此
 * "查额度" = 发一条最小消息把 message_limit 取回来。
 * 结果按账号（规范化 sessionKey 指纹）缓存（默认 10 分钟，错误 60 秒），
 * 并带同账号 in-flight 去重与全局探测并发/间隔闸门，避免批量刷新踩踏上游。
 */
import { randomUUID } from 'node:crypto';
import {
  webHeaders,
  makeAccount,
  ensureOrg,
  keyFingerprint,
  extractSessionKey,
  isChallenge,
  classify,
  cfStormStatus,
  noteChallenge,
  noteUpstreamSuccess,
  paceUpstream,
  readTextWithTimeout,
  DEFAULT_BASE,
} from './upstream.mjs';
import { nodeFetch as fetch } from './node-fetch.mjs';

const cache = new Map(); // fp -> { at, ttl, result }
const inFlight = new Map(); // fp -> Promise

let CACHE_TTL_MS = 10 * 60 * 1000;
const ERROR_CACHE_TTL_MS = 60_000;
const MAX_CONCURRENT_PROBES = 2;
const PROBE_SPACING_MS = 250;

let activeProbes = 0;
let lastProbeStartAt = 0;
let gateEpoch = 0;
let probeTimer = null;
const probeWaiters = [];

export function setUsageCacheTtl(ms) {
  if (Number.isFinite(ms) && ms >= 0) CACHE_TTL_MS = ms;
}

export function clearUsageCache() {
  cache.clear();
  inFlight.clear();
  gateEpoch++;
  activeProbes = 0;
  lastProbeStartAt = 0;
  if (probeTimer) {
    clearTimeout(probeTimer);
    probeTimer = null;
  }
  if (probeWaiters.length > 0) pumpProbeQueue();
}

function pumpProbeQueue() {
  if (probeTimer) return;
  while (activeProbes < MAX_CONCURRENT_PROBES && probeWaiters.length > 0) {
    const now = Date.now();
    const waitMs = lastProbeStartAt > 0 ? Math.max(0, lastProbeStartAt + PROBE_SPACING_MS - now) : 0;
    if (waitMs > 0) {
      probeTimer = setTimeout(() => {
        probeTimer = null;
        pumpProbeQueue();
      }, waitMs);
      if (typeof probeTimer.unref === 'function') probeTimer.unref();
      return;
    }
    const next = probeWaiters.shift();
    activeProbes++;
    lastProbeStartAt = Date.now();
    next();
  }
}

function withProbeGate(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      const myEpoch = gateEpoch;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (myEpoch === gateEpoch && activeProbes > 0) activeProbes--;
        pumpProbeQueue();
      };
      Promise.resolve().then(fn).then(
        (val) => { release(); resolve(val); },
        (err) => { release(); reject(err); },
      );
    };
    probeWaiters.push(run);
    pumpProbeQueue();
  });
}

function windowsFromMessageLimit(limit) {
  const windows = [];
  if (!limit || typeof limit !== 'object') return windows;
  const raw = limit.windows && typeof limit.windows === 'object' ? limit.windows : {};
  const defs = [
    ['5h', '5 hours', 5 * 3600],
    ['7d', '7 days', 7 * 24 * 3600],
  ];
  for (const [key, name, span] of defs) {
    const w = raw[key];
    const usedRaw = w?.utilization ?? w?.utilization_percent;
    if (!w || !Number.isFinite(+usedRaw)) continue;
    const used = +usedRaw <= 1 ? Math.round(+usedRaw * 1000) / 10 : Math.round(+usedRaw * 10) / 10;
    let resetsAt;
    const ra = w.resets_at ?? w.resetsAt;
    if (Number.isFinite(+ra)) resetsAt = +ra < 1e12 ? +ra * 1000 : +ra;
    windows.push({ name, used, resetsAt, span });
  }
  return windows;
}

function cacheResult(fp, result) {
  const ttl = result?.error ? Math.min(CACHE_TTL_MS, ERROR_CACHE_TTL_MS) : CACHE_TTL_MS;
  cache.set(fp, { at: Date.now(), ttl, result });
  return result;
}

function isCfMitigated(headers) {
  return String(headers?.get?.('cf-mitigated') || '').toLowerCase() === 'challenge';
}

async function runProbe(secret, fp, { base, ua, org, proxy, timezone, signal }) {
  if (signal?.aborted) {
    return { error: 'aborted', windows: [], signIn: 'kept' };
  }
  if (cfStormStatus().active) {
    return { error: 'cloudflare challenge storm backoff active', windows: [], signIn: 'kept' };
  }

  const acct = makeAccount(secret, { base, ua, proxy, org });
  const effectiveBase = acct.base || DEFAULT_BASE;
  const H = webHeaders(acct, { 'accept': 'application/json' });

  try {
    // Step 1: 发现 org（若已提供 metadata.org 则内部自动跳过）
    await ensureOrg(acct, signal);

    // Step 2: 创建临时会话
    await paceUpstream(signal);
    const convUuid = randomUUID();
    const cr = await fetch(`${effectiveBase}/api/organizations/${acct.org}/chat_conversations`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ uuid: convUuid, name: '', is_temporary: true }),
      proxy: acct.proxy,
      timeoutMs: 15_000,
      signal,
    });
    const probeText = await readTextWithTimeout(cr, 15_000, signal);
    if (isCfMitigated(cr.headers) || isChallenge(probeText)) {
      try { noteChallenge(fp); } catch {}
      return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
    }
    if (!cr.ok) {
      const cls = classify(cr.status, probeText, cr.headers);
      if (cls.kind === 'session_invalid') {
        return cacheResult(fp, { error: `create_conversation ${cr.status}: ${probeText.slice(0, 160)}`, windows: [], signIn: 'expired' });
      }
      if (cls.kind === 'challenge') {
        try { noteChallenge(fp); } catch {}
        return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
      }
      return cacheResult(fp, { error: `create_conversation ${cr.status}: ${probeText.slice(0, 160)}`, windows: [], signIn: 'kept' });
    }

    let convId = convUuid;
    if (probeText.trim()) {
      try {
        const conv = JSON.parse(probeText);
        if (conv?.uuid) convId = conv.uuid;
      } catch { /* 空响应或非 JSON 时沿用本地生成的 convUuid */ }
    }

    // Step 3: 最小 completion 探测读取 message_limit
    await paceUpstream(signal);
    const rr = await fetch(`${effectiveBase}/api/organizations/${acct.org}/chat_conversations/${convId}/completion`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: 'hi',
        // haiku 成本最低；5h/7d 是账号会话级窗口，探测结果代表整个账号的当前用量
        model: process.env.PROBE_MODEL || 'claude-haiku-5-5',
        parent_message_uuid: '00000000-0000-4000-8000-000000000000',
        timezone: timezone || process.env.TZ || 'Asia/Shanghai',
        attachments: [], files: [], rendering_mode: 'messages', tools: [],
      }),
      proxy: acct.proxy,
      timeoutMs: 30_000,
      signal,
    });
    if (!rr.ok) {
      const t = await readTextWithTimeout(rr, 15_000, signal);
      const cls = classify(rr.status, t, rr.headers);
      if (cls.kind === 'challenge') {
        try { noteChallenge(fp); } catch {}
        return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
      }
      if (cls.kind === 'session_invalid') {
        return cacheResult(fp, { error: `completion ${rr.status}: ${t.slice(0, 160)}`, windows: [], signIn: 'expired' });
      }
      return cacheResult(fp, { error: `completion ${rr.status}: ${t.slice(0, 160)}`, windows: [], signIn: 'kept' });
    }

    const txt = await readTextWithTimeout(rr, 30_000, signal);
    if (isCfMitigated(rr.headers)) {
      try { noteChallenge(fp); } catch {}
      return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
    }
    let limit = null, upError = null, sawSse = false;
    for (const line of txt.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const ev = JSON.parse(raw);
        sawSse = true;
        if (ev.type === 'message_limit') limit = ev.message_limit || null;
        else if (ev.type === 'error') upError = ev.error;
      } catch { /* 忽略非 JSON 行 */ }
    }

    if (!sawSse && txt.trim()) {
      if (isChallenge(txt)) {
        try { noteChallenge(fp); } catch {}
        return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
      }
      return cacheResult(fp, { error: `completion unexpected non-SSE response: ${txt.slice(0, 160)}`, windows: [], signIn: 'kept' });
    }

    if (upError) {
      const upStatus = Number.isFinite(Number(upError.status))
        ? Number(upError.status)
        : (upError.error_code === 'account_session_invalid' ? 403 : 0);
      const upText = typeof upError === 'string' ? upError : JSON.stringify(upError);
      const upCls = classify(upStatus, upText);
      if (upCls.kind === 'session_invalid') {
        return cacheResult(fp, { error: String(upError.message || 'account_session_invalid').slice(0, 160), windows: [], signIn: 'expired' });
      }
      if (upCls.kind === 'challenge') {
        try { noteChallenge(fp); } catch {}
        return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
      }
      if (!limit) {
        return cacheResult(fp, { error: String(upError.message || 'upstream error').slice(0, 160), windows: [], signIn: 'kept' });
      }
    }

    try { noteUpstreamSuccess(); } catch {}
    const windows = windowsFromMessageLimit(limit);
    const result = {
      plan: 'claude-free',
      windows,
      ...(windows.length ? {} : { note: '上游未返回用量窗口（free 档按滚动 5h/7d 窗口的强度限额）' }),
      signIn: 'renewed',
    };
    return cacheResult(fp, result);
  } catch (e) {
    if (signal?.aborted || e?.kind === 'client_gone' || e?.name === 'AbortError') {
      return { error: String(e?.message || 'aborted').slice(0, 200), windows: [], signIn: 'kept' };
    }
    if (e?.kind === 'cf_storm') {
      return { error: 'cloudflare challenge storm backoff active', windows: [], signIn: 'kept' };
    }
    if (e?.kind === 'session_invalid') {
      return cacheResult(fp, { error: String(e?.message || e).slice(0, 200), windows: [], signIn: 'expired' });
    }
    if (e?.kind === 'challenge') {
      try { noteChallenge(fp); } catch {}
      return cacheResult(fp, { error: 'cloudflare challenge', windows: [], signIn: 'kept' });
    }
    return cacheResult(fp, { error: String(e?.message || e).slice(0, 200), windows: [], signIn: 'kept' });
  }
}

/**
 * 探测一次额度（带缓存、in-flight 去重与并发间隔闸门）。失败返回 { error, windows: [] }，绝不抛给 magpie。
 */
export async function probeUsage(secret, options = {}) {
  const { base, ua, org, proxy, timezone, force, signal } = options;
  if (signal?.aborted) {
    return { error: 'aborted', windows: [], signIn: 'kept' };
  }
  const fp = keyFingerprint(extractSessionKey(secret));

  if (force !== true) {
    const hit = cache.get(fp);
    if (hit) {
      const baseTtl = hit.result?.error ? Math.min(CACHE_TTL_MS, ERROR_CACHE_TTL_MS) : CACHE_TTL_MS;
      const ttl = hit.ttl != null ? Math.min(CACHE_TTL_MS, hit.ttl) : baseTtl;
      if (Date.now() - hit.at < ttl) return hit.result;
      cache.delete(fp);
    }
  }

  if (cfStormStatus().active) {
    return { error: 'cloudflare challenge storm backoff active', windows: [], signIn: 'kept' };
  }

  if (force !== true && inFlight.has(fp)) return inFlight.get(fp);

  const p = withProbeGate(() => runProbe(secret, fp, { base, ua, org, proxy, timezone, signal }))
    .finally(() => {
      if (inFlight.get(fp) === p) inFlight.delete(fp);
    });
  inFlight.set(fp, p);
  return p;
}

/**
 * 把 completion 流里的 message_limit 事件记入缓存（零成本更新用量窗口）
 */
export function noteUsageLimit(secret, messageLimit) {
  try {
    const windows = windowsFromMessageLimit(messageLimit);
    if (!windows.length) return;
    const fp = keyFingerprint(extractSessionKey(secret));
    const result = { plan: 'claude-free', windows, signIn: 'renewed' };
    cache.set(fp, { at: Date.now(), result });
  } catch { /* 用量缓存失败不影响主流程 */ }
}
