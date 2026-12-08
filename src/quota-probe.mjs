#!/usr/bin/env node
/**
 * quota-probe.mjs —— 主动查询 claude.ai 账号额度
 *
 * 实测结论（2026-11-13，free 档 / default_claude_ai）：
 *   - `/api/organizations/{org}/usage` 所有额度字段都是 null、limits: [] —— 拿不到绝对条数
 *   - `/api/organizations/{org}/rate_limits` 只给并发数（concurrents）与档位
 *   - 唯一带"用量"的数据在 completion 响应的 SSE `message_limit` 事件里，
 *     但只有 windows.5h / windows.7d 的 utilization(0~1) + resets_at，
 *     remaining / perModelLimit / spend 全是 null —— 上游不提供 token 或消息条数配额
 *
 * 因此"主动查额度"= 发一条最小消息把 message_limit 事件取回来，并附带查 rate_limits。
 * 会消耗一次极小的消息（prompt "hi"，默认最便宜的 haiku 模型）。
 */
import { fetch as undiciFetch } from 'undici';
import { getSharedDispatcher } from './network-optimizer.mjs';
import { parseRetryAfter } from './upstream-backoff.mjs';
import { paceUpstream } from './claude-web-client.mjs';

function probeError(stage, status, text, retryAfter) {
  return Object.assign(new Error(`${stage} ${status}: ${text.slice(0, 180)}`), {
    status, responseText: text, upstreamRetryAt: status === 429 ? parseRetryAfter(retryAfter) : undefined,
  });
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

function headers(acct, base) {
  return {
    cookie: acct.cookie || `sessionKey=${acct.sessionKey}`,
    'user-agent': acct.ua || DEFAULT_UA,
    accept: 'application/json',
    origin: base,
    referer: base + '/',
  };
}

/** 查限流档位 / 每模型并发上限（不消耗消息） */
export async function fetchRateLimits(acct, base, H, signal = undefined) {
  signal?.throwIfAborted?.();
  try {
    await paceUpstream(signal);
    signal?.throwIfAborted?.();
    const fetchSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
      : AbortSignal.timeout(12000);
    const r = await undiciFetch(`${base}/api/organizations/${acct.org}/rate_limits`, {
      dispatcher: getSharedDispatcher(),
      headers: H, signal: fetchSignal,
    });
    if (r.status === 429) throw probeError('rate_limits', 429, await r.text(), r.headers.get('retry-after'));
    if (!r.ok) return null;
    const j = await r.json();
    const concurrents = {};
    for (const x of (j.tier_model_rate_limiters || [])) {
      if (x.limiter === 'concurrents') concurrents[x.model_group] = x.value;
    }
    return { tier: j.rate_limit_tier || null, concurrents, spend_threshold: j.spend_threshold ?? null };
  } catch (error) {
    if (error?.status === 429 || signal?.aborted) throw error;
    return null;
  }
}

/**
 * 主动探测一次额度。
 * 默认发一条最小消息（haiku，成本最低）；5h/7d 是账号会话级窗口
 * （resolved.limit.group = "session"，perModelLimit 通常为 false），
 * 因此用 haiku 探测读到的就是当前账号窗口用量。可用 opts.model / PROBE_MODEL 覆盖。
 * @returns {{limit: object|null, rate_limits: object|null, model: string, note: string}}
 */
export async function probeQuota(acct, opts = {}) {
  const base = acct.base || opts.base || 'https://claude.ai';
  const H = headers(acct, base);
  const model = opts.model || process.env.PROBE_MODEL || 'claude-haiku-5-5';
  const prompt = opts.prompt || 'hi';
  const signal = opts.signal;
  signal?.throwIfAborted?.();

  const tracked = opts.pool?.get?.(acct?.id);
  if (tracked) tracked.inflight = (tracked.inflight || 0) + 1;

  try {
    const dispatcher = getSharedDispatcher();
    const rateLimits = await fetchRateLimits(acct, base, H, signal);

    await paceUpstream(signal);
    signal?.throwIfAborted?.();
    const cr = await undiciFetch(`${base}/api/organizations/${acct.org}/chat_conversations`, {
      dispatcher,
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ uuid: crypto.randomUUID(), name: '', is_temporary: true }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    });
    if (!cr.ok) {
      const t = await cr.text();
      throw probeError('create_conversation', cr.status, t, cr.headers.get('retry-after'));
    }
    const conv = await cr.json();

    await paceUpstream(signal);
    signal?.throwIfAborted?.();
    const rr = await undiciFetch(`${base}/api/organizations/${acct.org}/chat_conversations/${conv.uuid}/completion`, {
      dispatcher,
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt, model,
        parent_message_uuid: '00000000-0000-4000-8000-000000000000',
        timezone: opts.timezone || 'Asia/Shanghai',
        attachments: [], files: [], rendering_mode: 'messages', tools: [],
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    });
    if (!rr.ok) {
      const t = await rr.text();
      throw probeError('completion', rr.status, t, rr.headers.get('retry-after'));
    }

    const txt = await rr.text();
    let limit = null, upError = null, reply = '', sawSse = false, sawStop = false;
    for (const line of txt.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const ev = JSON.parse(raw);
        sawSse = true;
        if (ev.type === 'message_limit') limit = ev.message_limit || null;
        else if (ev.type === 'error') upError = ev.error;
        else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
          if (reply.length < 240) reply += ev.delta.text;
        } else if (typeof ev.completion === 'string' && ev.completion) {
          if (reply.length < 240) reply += ev.completion;
        } else if (ev.type === 'message_stop') {
          sawStop = true;
        }
      } catch { /* 单行 JSON 之外的行忽略 */ }
    }
    if (!sawSse && txt.trim()) {
      const isCf = /Just a moment|cf-browser-verification|challenge-platform|__cf_chl_|cf-error-details|Attention Required!\s*\|\s*Cloudflare|Sorry, you have been blocked/i.test(txt);
      throw probeError('completion', isCf ? 403 : 502, txt.slice(0, 180));
    }
    if (upError) {
      const limited = Number(upError.status) === 429 || /^(rate_limit_error|concurrent_limit_reached|exceeded_limit)$/i.test(String(upError.type));
      if (limited) throw probeError('completion', 429, JSON.stringify(upError), rr.headers.get('retry-after'));
      if (Number(upError.status) === 401 || Number(upError.status) === 403) {
        throw probeError('completion', Number(upError.status), JSON.stringify(upError));
      }
      if (!limit) throw new Error(upError.message || 'upstream error');
    }

    return {
      limit,
      rate_limits: rateLimits,
      model,
      reply: reply.trim().slice(0, 200),
      saw_stop: sawStop,
      note: 'free 档按滚动 5h/7d 窗口的消息使用强度限额（账号会话级窗口），上游只返回利用率百分比与重置时间，不返回 token 或消息条数配额',
    };
  } finally {
    if (tracked) {
      const current = opts.pool?.get?.(acct?.id) || tracked;
      current.inflight = Math.max(0, (current.inflight || 1) - 1);
    }
  }
}
