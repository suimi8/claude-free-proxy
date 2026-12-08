/**
 * kyc.mjs —— Claude 账号 KYC 状态查询（只读，不消耗对话额度）
 *
 * 查询思路与分类逻辑移植自 https://github.com/VallierDev/claude-kyc-checker （MIT）：
 *   1. GET {base}/api/organizations            -> 组织列表（uuid / name / capabilities）
 *   2. GET {base}/api/organizations/{uuid}/kyc_status  -> 该组织的 KYC 状态
 *
 * 与根仓库 src/kyc.mjs 的差异：本模块运行于 magpie 插件宿主（Bun / Node），
 * 零外部依赖，通过 nodeFetch（node:http/https）发请求以绕过 Bun/undici TLS 指纹拦截，
 * 并支持 HTTP/HTTPS/SOCKS5 代理、AbortSignal 联动与单账号便捷入口。
 */

import { nodeFetch as fetch } from './node-fetch.mjs';
import { makeAccount, webHeaders, isChallenge, DEFAULT_BASE } from './upstream.mjs';

const STATUS_MAP = {
  not_required: { key: 'not_required', label: '无需 KYC', tone: 'ok', explanation: '升级无需身份验证，可直接升级。' },
  pending: { key: 'pending', label: '审核中', tone: 'warn', explanation: '需要完成 KYC，或正在审核中。' },
  verified: { key: 'verified', label: '已通过', tone: 'ok', explanation: 'KYC 已通过。' },
  approved: { key: 'approved', label: '已通过', tone: 'ok', explanation: 'KYC 已通过（旧版状态 approved）。' },
  denied: { key: 'denied', label: '已拒绝', tone: 'danger', explanation: 'KYC 被拒绝，无法升级。' },
};

const PLAN_CAP_RE = /^(claude_|raven|pro|max|team|enterprise|billing)/i;
const REGION_RE = /region|unavailable in|not available|country|geographic|unsupported (region|country)|access from your|不是可用地区|当前地区/;

/** status 字段 -> 展示信息（未知值原样展示，标记 neutral） */
export function classifyStatus(status) {
  if (status == null || String(status).trim() === '') {
    return { key: 'unknown', raw: status == null ? null : String(status), label: '未知', tone: 'neutral', explanation: '接口未返回 status 字段。' };
  }
  const raw = String(status);
  const mapped = STATUS_MAP[raw];
  if (mapped) return { ...mapped, raw };
  return { key: 'other', raw, label: raw, tone: 'neutral', explanation: '未知状态，请以接口返回值为准。' };
}

/** vendor_inquiry_url -> 链接分类（域名判定，不做网络访问） */
export function classifyInquiryUrl(url) {
  if (url == null || String(url).trim() === '') {
    return { kind: 'none', label: '无验证链接', tone: 'neutral', warning: false, explanation: '当前没有 vendor_inquiry_url。', url: null };
  }
  const raw = String(url).trim();
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); } catch {
    return { kind: 'invalid', label: '链接无效', tone: 'warn', warning: true, explanation: 'vendor_inquiry_url 不是有效的 URL。', url: raw };
  }
  if (host === 'withpersona.com' || host.endsWith('.withpersona.com')) {
    return { kind: 'subscription', label: '订阅 KYC（Persona）', tone: 'ok', warning: false, explanation: '这是常规的订阅 KYC 验证链接（Persona），一般可以正常完成。', url: raw };
  }
  if (host === 'portal.anthropic.com' || host.endsWith('.portal.anthropic.com')) {
    return { kind: 'portal', label: '门户 KYC', tone: 'danger', warning: true, explanation: '这是门户 KYC（portal.anthropic.com）。公开教程称此类验证有封号风险，建议不要进行。', url: raw };
  }
  return { kind: 'unknown', label: '未知类型链接', tone: 'warn', warning: true, explanation: '未能识别该验证链接来源，请谨慎操作。', url: raw };
}

/** 从组织对象提取方案标签（capabilities 里匹配 claude_/raven/pro/max 等） */
export function extractPlan(org) {
  const source = org && typeof org === 'object' ? org : {};
  const caps = Array.isArray(source.capabilities) ? source.capabilities.map(String) : [];
  const planLike = caps.filter(c => PLAN_CAP_RE.test(c));
  const extras = [];
  for (const key of ['billing_type', 'rate_limit_tier', 'plan', 'organization_type']) {
    if (source[key]) extras.push(String(source[key]));
  }
  const labels = planLike.length ? planLike : extras;
  return { capabilities: caps, planLabels: [...new Set(labels)] };
}

/** 组织列表响应归一化（数组 / {data} / {organizations} / 单对象） */
export function normalizeOrganizationsPayload(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.data)) return data.data;
  if (data && Array.isArray(data.organizations)) return data.organizations;
  if (data && data.uuid) return [data];
  return [];
}

function looksLikeRegionBlock(text) {
  return REGION_RE.test(String(text || '').toLowerCase());
}

/** HTTP 失败 -> { code, message }（permission/auth/region/challenge/non_json/http） */
export function describeHttpError(status, isJson, textPreview, data) {
  // 上游应用层明确拒绝（如 Individual Org 的 kyc_status 返回 permission_denied），非登录问题
  if (data && typeof data === 'object') {
    const err = data.error && typeof data.error === 'object' ? data.error : data;
    if (err.type === 'permission_error' || data.code === 'permission_denied') {
      return { code: 'permission', message: '该组织无查询权限（上游 permission_denied，非登录问题）' };
    }
  }
  if (looksLikeRegionBlock(textPreview)) {
    return { code: 'region', message: '当前地区可能无法使用 claude.ai，请求被拒绝。' };
  }
  if (status === 401) return { code: 'auth', message: '登录态失效（HTTP 401），请重新登录该账号' };
  if (status === 403) {
    if (isChallenge(textPreview)) {
      return { code: 'challenge', message: 'Cloudflare 挑战（HTTP 403），cookie 可能过期，稍后重试' };
    }
    return { code: 'auth', message: '登录态失效（HTTP 403），请重新登录该账号' };
  }
  if (isChallenge(textPreview)) {
    return { code: 'challenge', message: `Cloudflare 挑战（HTTP ${status}），cookie 可能过期，稍后重试` };
  }
  if (!isJson) return { code: 'non_json', message: '接口返回了非 JSON 内容（HTTP ' + status + '）。' };
  return { code: 'http', message: '请求失败（HTTP ' + status + '）。' };
}

export function shortenUuid(uuid) {
  const raw = String(uuid || '');
  if (raw.length <= 16) return raw || '—';
  return raw.slice(0, 8) + '…' + raw.slice(-4);
}

/** 将外部 AbortSignal 与 timeoutMs 安全合成为单一 AbortSignal（兼容无 AbortSignal.any 的环境） */
function createLinkedSignal(signal, timeoutMs) {
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const timeoutSignal = hasTimeout && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : null;

  if (signal && timeoutSignal) {
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([signal, timeoutSignal]), cleanup: () => {} };
    }
    const ctrl = new AbortController();
    const onExternalAbort = () => ctrl.abort(signal.reason);
    const onTimeoutAbort = () => ctrl.abort(timeoutSignal.reason);
    if (signal.aborted) ctrl.abort(signal.reason);
    else if (timeoutSignal.aborted) ctrl.abort(timeoutSignal.reason);
    else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
      timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
    }
    return {
      signal: ctrl.signal,
      cleanup: () => {
        signal.removeEventListener('abort', onExternalAbort);
        timeoutSignal.removeEventListener('abort', onTimeoutAbort);
      },
    };
  }
  if (signal && !hasTimeout) return { signal, cleanup: () => {} };
  if (timeoutSignal) return { signal: timeoutSignal, cleanup: () => {} };
  if (!hasTimeout) return { signal: undefined, cleanup: () => {} };

  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      ctrl.abort(signal.reason);
      return { signal: ctrl.signal, cleanup: () => {} };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    },
  };
}

function abortErrorOf(signal) {
  const reason = signal?.reason;
  const msg = reason instanceof Error && reason.message
    ? reason.message
    : (typeof reason === 'string' && reason ? reason : 'aborted');
  return Object.assign(new Error(msg), { name: 'AbortError' });
}

async function readTextAbortable(res, signal) {
  if (signal?.aborted) {
    try { res?.body?.cancel?.().catch?.(() => {}); } catch {}
    throw abortErrorOf(signal);
  }
  if (typeof res?.body?.getReader !== 'function') {
    return res?.body === null ? '' : await res.text();
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let onAbort = null;
  let abortPromise = null;
  if (signal && typeof signal.addEventListener === 'function') {
    abortPromise = new Promise((_, reject) => {
      onAbort = () => {
        reject(abortErrorOf(signal));
        try { reader.cancel().catch(() => {}); } catch {}
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {});
  }
  try {
    let out = '';
    for (;;) {
      const readP = reader.read();
      readP.catch(() => {});
      const { done, value } = abortPromise ? await Promise.race([readP, abortPromise]) : await readP;
      if (signal?.aborted) throw abortErrorOf(signal);
      if (done) break;
      if (value) out += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } catch (e) {
    try { reader.cancel().catch(() => {}); } catch {}
    throw e;
  } finally {
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
    try { reader.releaseLock(); } catch {}
  }
}

async function fetchJson(url, headers, timeoutMs, { proxy, signal } = {}) {
  const linked = createLinkedSignal(signal, timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      proxy,
      timeoutMs,
      signal: linked.signal,
    });
    const text = await readTextAbortable(res, linked.signal);
    let data = null, isJson = false;
    try { data = JSON.parse(text); isJson = true; } catch { /* noop */ }
    return { ok: res.ok, status: res.status, isJson, data, textPreview: text.slice(0, 240) };
  } finally {
    linked.cleanup();
  }
}

/**
 * 查一个账号的 KYC 状态。
 * @param {{ base?: string, headers?: Record<string,string>, proxy?: string, timeoutMs?: number, signal?: AbortSignal }} opts
 *   base    上游地址（默认 https://claude.ai）
 *   headers 认证头（cookie/ua/origin，与 completion 请求同款）
 *   proxy   代理设置（'auto' | 'direct' | 代理 URL）
 * @returns {Promise<object>} 成功 { ok:true, fetchedAt, orgs:[...] }
 *   失败 { ok:false, error:{ code, message } }
 */
export async function checkKyc({ base, headers = {}, proxy = 'auto', timeoutMs = 15000, signal } = {}) {
  const root = (base || DEFAULT_BASE).replace(/\/+$/, '');
  let orgsRes;
  try {
    orgsRes = await fetchJson(`${root}/api/organizations`, headers, timeoutMs, { proxy, signal });
  } catch (e) {
    return { ok: false, error: { code: 'network', message: `网络错误：${e?.message || e}` } };
  }
  if (!orgsRes.ok || !orgsRes.isJson) {
    return { ok: false, error: describeHttpError(orgsRes.status, orgsRes.isJson, orgsRes.textPreview, orgsRes.data) };
  }
  const orgs = normalizeOrganizationsPayload(orgsRes.data);
  const items = [];
  for (const org of orgs) {
    if (signal?.aborted) {
      return { ok: false, error: { code: 'network', message: '网络错误：aborted' } };
    }
    const uuid = org && (org.uuid || org.id);
    if (!uuid) continue;
    const plan = extractPlan(org);
    let kycRes;
    try {
      kycRes = await fetchJson(`${root}/api/organizations/${encodeURIComponent(uuid)}/kyc_status`, headers, timeoutMs, { proxy, signal });
    } catch (e) {
      items.push({
        uuid,
        name: org.name || '未命名组织',
        planLabels: plan.planLabels,
        error: { code: 'network', message: `网络错误：${e?.message || e}` },
      });
      continue;
    }
    if (!kycRes.ok || !kycRes.isJson || !kycRes.data) {
      items.push({
        uuid,
        name: org.name || '未命名组织',
        planLabels: plan.planLabels,
        error: describeHttpError(kycRes.status, kycRes.isJson, kycRes.textPreview, kycRes.data),
      });
      continue;
    }
    const kyc = kycRes.data;
    items.push({
      uuid,
      name: org.name || '未命名组织',
      planLabels: plan.planLabels,
      status: classifyStatus(kyc.status),
      link: classifyInquiryUrl(kyc.vendor_inquiry_url),
      check_kind: kyc.check_kind ?? null,
      created_at: kyc.created_at ?? null,
      updated_at: kyc.updated_at ?? null,
      completed_at: kyc.completed_at ?? null,
    });
  }
  return { ok: true, fetchedAt: new Date().toISOString(), orgs: items };
}

/**
 * 便捷入口：直接传入 sessionKey 或完整 Cookie 查询账号 KYC 状态。
 * @param {string} secret
 * @param {{ base?: string, ua?: string, proxy?: string, timeoutMs?: number, signal?: AbortSignal }} opts
 */
export async function checkAccountKyc(secret, { base, ua, proxy = 'auto', timeoutMs = 15000, signal } = {}) {
  const acct = makeAccount(secret, { base, ua, proxy });
  if (!acct.sessionKey) {
    return { ok: false, error: { code: 'auth', message: '缺少账号凭据（sessionKey/cookie）' } };
  }
  const headers = webHeaders(acct, { accept: 'application/json' });
  return checkKyc({ base: acct.base || DEFAULT_BASE, headers, proxy: acct.proxy, timeoutMs, signal });
}

/**
 * 将 checkKyc / checkAccountKyc 返回值格式化为人类可读的摘要文本。
 * @param {object} result
 * @returns {string}
 */
export function formatKycSummary(result) {
  if (!result || !result.ok) {
    return `KYC 查询失败：${result?.error?.message || '未知错误'}`;
  }
  if (!Array.isArray(result.orgs) || !result.orgs.length) {
    return '未返回任何组织信息';
  }
  return result.orgs.map((org) => (
    `${org.name || shortenUuid(org.uuid)} [${org.planLabels?.join('/') || 'unknown'}]: ${org.error ? org.error.message : `${org.status?.label || '未知'}${org.link && org.link.kind !== 'none' ? `（${org.link.label}${org.link.warning ? ' ⚠️' : ''}）` : ''}`}`
  )).join('；');
}
