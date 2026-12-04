/**
 * network-optimizer.mjs —— 网络连接池、代理支持与健康调度模块
 *
 * 核心职责：
 * 1. createUpstreamDispatcher(options)
 *    使用 undici (Node 18+ 原生内置连接引擎) 构建高性能复用连接池：
 *    - 避免每次请求重复进行 TLS 握手（省去 400~600ms 握手开销）；
 *    - 自动侦测并支持代理环境（options.proxy 或 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）；
 *    - 返回 ProxyAgent 或长连接 Agent。
 *
 * 2. scoreAccountHealth(account, preferredId, options)
 *    计算账号的实时健康度评分：
 *    - 会话粘性加分：当 account.id === preferredId 且额度健康时大幅加分（锁定 Anthropic Prompt Cache）；
 *    - 剩余额度收益：额度越充足得分越高；低于警戒阈值施加降级惩罚；
 *    - 429 规避惩罚：近期 10 分钟内有 429 或限频记录的账号扣分，防止频繁踩雷与 failover 雪崩；
 *    - 并发负载惩罚：当前 inflight 在途并发越低得分越高，避免局部过载。
 *
 * 3. selectOptimalAccount(accounts, triedIds, preferredId, options)
 *    综合过滤可用账号并按健康评分由高到低优选最佳账号。
 */

import { execFileSync } from 'node:child_process';
import { Agent, Dispatcher, ProxyAgent, Socks5ProxyAgent } from 'undici';

/** 默认连接池参数 */
export const DEFAULT_DISPATCHER_CONFIG = {
  keepAliveTimeout: 4_000,      // 空闲连接保持 4s (防止 Cloudflare 边际网关 5s 提前断开导致的重用失效)
  keepAliveMaxTimeout: 600_000, // 最大存活 10 分钟（严禁设为 15s，否则会导致长文本深度思考/流式生成中途被 Undici 重置切断连接！）
  maxSockets: 512,              // 最大连接数（512 高并发吞吐保障）
  pipelining: 0,                // 保持 0（防止 HTTP/1.1 管道队列队头阻塞）
};

/** 默认健康评分权重配置 */
export const DEFAULT_HEALTH_CONFIG = {
  baseScore: 100,               // 基准分
  preferredBonus: 80,           // 会话粘性加分（足以覆盖额度差异，优先保障 Prompt Cache）
  cfClearanceBonus: 15,         // 持有 cf_clearance 通行证加分（裸 sessionKey 极易触发边缘 429）
  quotaWeight: 40,              // 剩余额度权重（0..1 对应 0..40 分）
  lowQuotaThreshold: 0.2,       // 额度健康警戒线（低于 20% 视为不健康）
  lowQuotaPenalty: 60,          // 额度危险惩罚
  inflightPenaltyPerReq: 20,    // 每 1 个在途请求扣分
  recentRateLimitWindowMs: 10 * 60 * 1000, // 429 考察窗口：10 分钟
  recentRateLimitPenalty: 60,   // 近期 429 惩罚分
  cooldownPenalty: 2000,        // 冷却期重罚
  exhaustedPenalty: 5000,       // 额度耗尽池重罚
  disabledPenalty: 10000,       // 禁用状态重罚
};

const DEFAULT_PROXY_CONFIG = Object.freeze({
  mode: 'auto', // 'auto' | 'custom' | 'direct'
  protocol: 'http', // 'http' | 'https' | 'socks5'
  host: '',
  port: 0,
  url: '',
});

let _sharedProxyConfig = { ...DEFAULT_PROXY_CONFIG };
let _sysProxyCache = { at: 0, data: null };
const SYS_PROXY_TTL_MS = 5_000;

function formatProxyHost(host) {
  const h = String(host || '').trim();
  if (!h) return '';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

export function redactProxyUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return s;
  }
}

export function normalizeProxyUrl(raw, fallbackProtocol = 'http') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let candidate = s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `${fallbackProtocol}://${candidate}`;
  } else {
    candidate = candidate.replace(/^socks5h?:\/\//i, 'socks5://').replace(/^socks:\/\//i, 'socks5://');
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return '';
  }
  const proto = parsed.protocol.replace(':', '').toLowerCase();
  if (!['http', 'https', 'socks5'].includes(proto) || !parsed.hostname) return '';
  const portNum = parsed.port ? Number(parsed.port) : 0;
  if (parsed.port && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)) return '';
  return parsed.toString().replace(/\/$/, '');
}

/**
 * 解析 Windows 注册表 Internet Settings 的 ProxyServer 字符串
 * 支持 `127.0.0.1:7897`、`http://...`、`http=127.0.0.1:7897;https=...;socks=...` 等常见格式
 */
export function parseWindowsProxyServer(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!s.includes('=')) {
    return normalizeProxyUrl(s, 'http');
  }
  const map = new Map();
  for (const seg of s.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const scheme = seg.slice(0, idx).trim().toLowerCase();
    const addr = seg.slice(idx + 1).trim();
    if (scheme && addr) map.set(scheme, addr);
  }
  for (const [scheme, proto] of [['https', 'http'], ['http', 'http'], ['socks', 'socks5'], ['socks5', 'socks5']]) {
    if (map.has(scheme)) {
      const normalized = normalizeProxyUrl(map.get(scheme), proto);
      if (normalized) return normalized;
    }
  }
  return '';
}

function parseScutilProxyOutput(out) {
  const txt = String(out || '');
  const getVal = key => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(txt);
    return m ? m[1].trim() : '';
  };
  if (getVal('HTTPSEnable') === '1' && getVal('HTTPSProxy') && getVal('HTTPSPort')) {
    return normalizeProxyUrl(`${formatProxyHost(getVal('HTTPSProxy'))}:${getVal('HTTPSPort')}`, 'http');
  }
  if (getVal('HTTPEnable') === '1' && getVal('HTTPProxy') && getVal('HTTPPort')) {
    return normalizeProxyUrl(`${formatProxyHost(getVal('HTTPProxy'))}:${getVal('HTTPPort')}`, 'http');
  }
  if (getVal('SOCKSEnable') === '1' && getVal('SOCKSProxy') && getVal('SOCKSPort')) {
    return normalizeProxyUrl(`${formatProxyHost(getVal('SOCKSProxy'))}:${getVal('SOCKSPort')}`, 'socks5');
  }
  return '';
}

export function readSystemProxySetting({ refresh = false, platform = process.platform, reader } = {}) {
  const now = Date.now();
  if (!reader && !refresh && _sysProxyCache.data && now - _sysProxyCache.at < SYS_PROXY_TTL_MS) {
    return _sysProxyCache.data;
  }
  let res = { enabled: false, url: '', bypass: '' };
  try {
    if (typeof reader === 'function') {
      res = reader() || res;
    } else if (platform === 'win32') {
      const raw = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true },
      );
      const enableMatch = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(raw);
      const enabled = enableMatch ? Number(enableMatch[1]) === 1 : false;
      const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(raw);
      const overrideMatch = /ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i.exec(raw);
      const url = enabled && serverMatch ? parseWindowsProxyServer(serverMatch[1]) : '';
      res = { enabled: Boolean(enabled && url), url, bypass: overrideMatch ? overrideMatch[1].trim() : '' };
    } else if (platform === 'darwin') {
      const raw = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500,
      });
      const url = parseScutilProxyOutput(raw);
      res = { enabled: Boolean(url), url, bypass: '' };
    }
  } catch {
    res = { enabled: false, url: '', bypass: '' };
  }
  if (!reader) {
    _sysProxyCache = { at: now, data: res };
  }
  return res;
}

export function normalizeProxyConfig(raw = {}, { strict = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw Object.assign(new Error('upstreamProxy 必须是对象'), { status: 400 });
    return { ...DEFAULT_PROXY_CONFIG };
  }
  const modeRaw = String(raw.mode || 'auto').trim().toLowerCase();
  const mode = ['auto', 'custom', 'direct'].includes(modeRaw) ? modeRaw : 'auto';
  if (strict && raw.mode != null && !['auto', 'custom', 'direct'].includes(modeRaw)) {
    throw Object.assign(new Error('upstreamProxy.mode 仅支持 auto / custom / direct'), { status: 400 });
  }
  let protocol = String(raw.protocol || 'http').trim().toLowerCase();
  if (protocol === 'socks' || protocol === 'socks5h') protocol = 'socks5';
  if (!['http', 'https', 'socks5'].includes(protocol)) {
    if (strict) throw Object.assign(new Error('upstreamProxy.protocol 仅支持 http / https / socks5'), { status: 400 });
    protocol = 'http';
  }
  let host = typeof raw.host === 'string' ? raw.host.trim() : '';
  let port = raw.port === '' || raw.port == null ? 0 : Math.floor(Number(raw.port));
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    if (strict) throw Object.assign(new Error('upstreamProxy.port 必须是 1~65535 的整数'), { status: 400 });
    port = 0;
  }
  if (/[\x00-\x20\s/?#@;<>]/.test(host)) {
    if (strict) throw Object.assign(new Error('upstreamProxy.host 格式无效'), { status: 400 });
    host = '';
  }
  let url = typeof raw.url === 'string' ? raw.url.trim() : '';
  if (url) {
    const norm = normalizeProxyUrl(url, protocol);
    if (!norm) {
      if (strict) throw Object.assign(new Error('upstreamProxy.url 格式无效'), { status: 400 });
      url = '';
    } else {
      url = norm;
      try {
        const u = new URL(norm);
        if (!host) host = u.hostname;
        if (!port && u.port) port = Number(u.port);
        const p = u.protocol.replace(':', '').toLowerCase();
        if (['http', 'https', 'socks5'].includes(p)) protocol = p;
      } catch {}
    }
  }
  if (!url && host && port > 0) {
    const built = normalizeProxyUrl(`${formatProxyHost(host)}:${port}`, protocol);
    if (built) url = built;
  }
  if (strict && mode === 'custom' && !url) {
    throw Object.assign(new Error('自定义代理模式需要填写有效的代理 IP/主机 与端口 (1~65535)'), { status: 400 });
  }
  return { mode, protocol, host, port, url };
}

export function setSharedProxyConfig(cfg = {}) {
  _sharedProxyConfig = normalizeProxyConfig(cfg);
  _sysProxyCache = { at: 0, data: null };
  return { ..._sharedProxyConfig };
}

export function getSharedProxyConfig() {
  return { ..._sharedProxyConfig };
}

export async function applySharedProxyConfig(cfg = {}) {
  const next = setSharedProxyConfig(cfg);
  await resetSharedDispatcher();
  return next;
}

export function hasWindowsWildcardBypassIssue(sysProxy = readSystemProxySetting(), env = process.env) {
  if (process.platform !== 'win32' || !sysProxy?.enabled) return false;
  const bypass = String(sysProxy.bypass || '');
  const noProxy = String(env.NO_PROXY || env.no_proxy || '');
  const bypassHasExact = /(?:^|;)\s*127\.0\.0\.1(?:\s*;|$)|(?:^|;)\s*127\.0\.0\.0\/8(?:\s*;|$)/.test(bypass);
  const envHas127 = /(?:^|,)\s*(?:127\.0\.0\.1|127\.0\.0\.0\/8)(?:\s*,|$)/.test(noProxy);
  return !bypassHasExact && !envHas127;
}

/**
 * 侦测详细代理配置（用于 Dispatcher 构建与 WebUI 状态诊断）
 */
export function resolveProxyDetails(options = {}) {
  const env = options.env || process.env;
  if (options.forceDirect) {
    return { mode: 'direct', source: 'force_direct', url: null, label: '强制直连 (forceDirect)' };
  }
  if (options.proxy) {
    if (typeof options.proxy === 'string') {
      const norm = normalizeProxyUrl(options.proxy, 'http') || options.proxy.trim();
      return { mode: 'custom', source: 'options', url: norm, label: `指定代理 ${redactProxyUrl(norm)}` };
    }
    return { mode: 'custom', source: 'options', url: options.proxy, label: `指定代理 ${redactProxyUrl(options.proxy?.uri || '')}` };
  }

  const cfg = options.proxyConfig ? normalizeProxyConfig(options.proxyConfig) : _sharedProxyConfig;
  if (cfg.mode === 'direct') {
    return { mode: 'direct', source: 'direct_config', url: null, label: '强制直连（仅走 TUN / 本地网络栈）' };
  }
  if (cfg.mode === 'custom') {
    const customUrl = cfg.url || (cfg.host && cfg.port > 0 ? normalizeProxyUrl(`${formatProxyHost(cfg.host)}:${cfg.port}`, cfg.protocol) : '');
    if (customUrl) {
      return { mode: 'custom', source: 'custom_config', url: customUrl, label: `自定义代理 ${redactProxyUrl(customUrl)}` };
    }
    return { mode: 'custom', source: 'custom_incomplete', url: null, label: '自定义代理配置不完整，已回退直连' };
  }

  const envProxy =
    env.HTTPS_PROXY || env.https_proxy ||
    env.HTTP_PROXY  || env.http_proxy  ||
    env.ALL_PROXY   || env.all_proxy;
  if (envProxy && envProxy.trim()) {
    const norm = normalizeProxyUrl(envProxy, 'http') || envProxy.trim();
    return { mode: 'auto', source: 'env', url: norm, label: `环境变量代理 ${redactProxyUrl(norm)}` };
  }

  const sys = options.systemProxy !== undefined ? options.systemProxy : readSystemProxySetting({ refresh: !!options.refreshSystemProxy });
  if (sys?.enabled && sys.url) {
    return {
      mode: 'auto',
      source: 'system_proxy',
      url: sys.url,
      label: `系统代理 ${redactProxyUrl(sys.url)}`,
      bypass_warning: hasWindowsWildcardBypassIssue(sys, env),
    };
  }
  return { mode: 'auto', source: 'tun_or_direct', url: null, label: '系统路由 / TUN 直连（未开启系统 HTTP 代理）' };
}

/**
 * 侦测代理配置（按优先级：forceDirect -> options.proxy -> sharedProxyConfig / 环境变量 / 系统代理）
 * @param {object} [options]
 * @returns {string|object|null}
 */
export function resolveProxySetting(options = {}) {
  return resolveProxyDetails(options).url;
}

function isLoopbackOrigin(origin) {
  if (!origin) return false;
  try {
    const host = new URL(String(origin)).hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.');
  } catch {
    return false;
  }
}

class LoopbackBypassDispatcher extends Dispatcher {
  constructor(upstream, direct) {
    super();
    this.upstream = upstream;
    this.direct = direct;
  }
  dispatch(opts, handler) {
    const target = isLoopbackOrigin(opts?.origin) ? this.direct : this.upstream;
    return target.dispatch(opts, handler);
  }
  async close() {
    await Promise.allSettled([this.upstream.close?.(), this.direct.close?.()]);
  }
  async destroy(err) {
    await Promise.allSettled([this.upstream.destroy?.(err), this.direct.destroy?.(err)]);
  }
}

/**
 * 创建高性能的上游连接池 Dispatcher
 * @param {object} [options]
 * @param {string|object} [options.proxy] - 显式指定的代理地址（如 http://127.0.0.1:7897）
 * @param {boolean} [options.forceDirect] - 是否强制直连（忽略系统/环境变量代理）
 * @param {number} [options.keepAliveTimeout]
 * @param {number} [options.keepAliveMaxTimeout]
 * @param {number} [options.maxSockets]
 * @param {object} [options.agentOptions] - 传递给 undici Agent / ProxyAgent 的其他参数
 * @returns {Dispatcher}
 */
export function createUpstreamDispatcher(options = {}) {
  const proxy = resolveProxySetting(options);

  const keepAliveTimeout = options.keepAliveTimeout ?? DEFAULT_DISPATCHER_CONFIG.keepAliveTimeout;
  const keepAliveMaxTimeout = options.keepAliveMaxTimeout ?? DEFAULT_DISPATCHER_CONFIG.keepAliveMaxTimeout;
  const maxSockets = options.maxSockets ?? DEFAULT_DISPATCHER_CONFIG.maxSockets;
  const pipelining = options.pipelining ?? DEFAULT_DISPATCHER_CONFIG.pipelining;

  const agentDefaults = {
    keepAliveTimeout,
    keepAliveMaxTimeout,
    maxSockets,
    // 超时与长连接保护：给上游深度思考和生成预留充足时间，防止 Undici 误判 socket/body 超时
    headersTimeout: 600_000, // 10 分钟超长思维链与大 Prompt Prefill 保护
    bodyTimeout: 0,          // 流式生成不设 body 超时
    allowH2: false,          // 强制 HTTP/1.1：Cloudflare 对 Undici HTTP/2 握手指纹拦截（403 挑战），HTTP/1.1 携带 cf_clearance 可完美通行
    pipelining,              // 保持 0（杜绝队头阻塞）
    connect: {
      timeout: 30_000,       // 30s 握手超时（防网络或代理首包抖动）
      keepAlive: true,
      keepAliveInitialDelay: 5_000, // 5s 开启 TCP keep-alive 探测，保障长文本推理跨 NAT/防火墙长连接存活
      autoSelectFamily: true, // IPv4/IPv6 双栈优化
      ...(options.agentOptions?.connect || {}),
    },
    ...(options.agentOptions || {}),
  };

  if (proxy) {
    const uri = typeof proxy === 'string' ? proxy : String(proxy?.uri || '');
    let proxyDispatcher;
    if (/^socks/i.test(uri)) {
      proxyDispatcher = new Socks5ProxyAgent(uri, agentDefaults);
    } else if (typeof proxy === 'string') {
      proxyDispatcher = new ProxyAgent({
        uri: proxy,
        ...agentDefaults,
      });
    } else if (typeof proxy === 'object' && proxy !== null) {
      proxyDispatcher = new ProxyAgent({
        ...proxy,
        ...agentDefaults,
      });
    }
    if (proxyDispatcher) {
      return new LoopbackBypassDispatcher(proxyDispatcher, new Agent(agentDefaults));
    }
  }

  return new Agent(agentDefaults);
}

/**
 * 把窗口的 resets_at 解析为 epoch 毫秒；缺失/无效返回 0。
 * 保留已经过去的时间，用于判断读数是否过期。
 */
export function windowResetTimestamp(v) {
  if (v == null) return 0;
  let t = 0;
  if (typeof v === 'number' && Number.isFinite(v)) {
    t = v < 1e12 ? v * 1000 : v;
  } else if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{9,}$/.test(s)) t = Number(s) < 1e12 ? Number(s) * 1000 : Number(s);
    else { const p = Date.parse(s); if (Number.isFinite(p)) t = p; }
  }
  return t > 0 && t <= 8.64e15 ? t : 0;
}

/**
 * 窗口读数是否仍属于当前周期：resets_at 已过 => 旧周期数据，不能用于展示/调度。
 * 没有 resets_at 或无法解析时不做过期推断（兼容测试与上游字段缺失）。
 */
export function windowLive(w, now = Date.now()) {
  if (!w || typeof w !== 'object') return false;
  const resetAt = windowResetTimestamp(w.resets_at ?? w.resetsAt);
  return !resetAt || resetAt > now;
}

/**
 * 判定账号是否持有 Cloudflare 通行证 (cf_clearance)
 * @param {object} account
 * @returns {boolean}
 */
export function hasCfClearance(account) {
  return !!(account?.cookie && /cf_clearance=/i.test(account.cookie));
}

/**
 * 提取账号剩余额度比例（0..1）
 * 兼容 accounts.mjs 的 windows 结构以及显式 remaining 字段，并过滤已过期窗口读数
 * @param {object} account
 * @param {number} [now]
 * @returns {number} 0..1 之间的比例
 */
export function getQuotaRemaining(account, now = Date.now()) {
  if (!account) return 0;
  if (account.exhaustedUntil && account.exhaustedUntil > now) return 0;

  // 显式字段兼容
  if (typeof account.remainingQuota === 'number') return Math.max(0, Math.min(1, account.remainingQuota));
  if (typeof account.quotaRemaining === 'number') return Math.max(0, Math.min(1, account.quotaRemaining));
  if (typeof account.remaining === 'number') return Math.max(0, Math.min(1, account.remaining));

  const w = account.quota?.windows;
  if (w && typeof w === 'object') {
    let min = null;
    for (const k of ['5h', '7d']) {
      if (!windowLive(w[k], now)) continue;
      const u = w[k].utilization ?? w[k].utilised ?? w[k].used;
      if (typeof u !== 'number') continue;
      const used = u > 1 ? u / 100 : u;
      const r = Math.max(0, Math.min(1, 1 - used));
      min = min == null ? r : Math.min(min, r);
    }
    if (min !== null) return min;
  }

  // 尚未产生上游 quota 数据或均已过期时，视为全新充足
  return 1.0;
}

/**
 * 判定账号在指定时间窗口内（默认 10 分钟）是否有 429 或限频记录
 * @param {object} account
 * @param {number} [now]
 * @param {number} [windowMs]
 * @returns {boolean}
 */
export function hasRecentRateLimit(account, now = Date.now(), windowMs = DEFAULT_HEALTH_CONFIG.recentRateLimitWindowMs) {
  if (!account) return false;

  // 显式标记
  if (account.recentRateLimit === true || account.hasRecent429 === true) return true;

  // 明确的限频时间戳记录
  if (account.lastRateLimitAt && (now - account.lastRateLimitAt < windowMs)) return true;
  if (account.last429At && (now - account.last429At < windowMs)) return true;
  if (account.exhaustedAt && (now - account.exhaustedAt < windowMs)) return true;

  // 账号最后一次报错记录
  const lastUsedAt = account.stats?.lastUsedAt || 0;
  if (lastUsedAt && (now - lastUsedAt < windowMs)) {
    const lastErr = String(account.stats?.lastError || '');
    if (/429|exceeded_limit|rate_limit|rate\s*limit|quota/i.test(lastErr)) {
      return true;
    }
  }

  // 错误计数（rate_limit 连续失败记录且近期使用过）
  if (account.streaks?.rate_limit > 0 && lastUsedAt && (now - lastUsedAt < windowMs)) {
    return true;
  }

  return false;
}

/**
 * 计算账号的健康评分
 *
 * 评分准则：
 * 1. 会话粘性加分：当 account.id === preferredId 且额度健康（>= 20% 且未耗尽），给予大幅加分，保护 Prompt Cache；
 * 2. 额度收益：剩余额度越充足得分越高（+0~40分）；低于 20% 警戒线施加低额度惩罚；
 * 3. 429 惩罚：近期 10 分钟内有 429 或限频记录的降分（-60分及连败扣分）；
 * 4. 并发惩罚：当前正在处理的在途并发请求数（inflight）越少得分越高（每个 -20 分）；
 * 5. 状态严惩：处于冷却期、耗尽池或被禁用的账号给予重罚。
 *
 * @param {object} account
 * @param {string|null} [preferredId]
 * @param {object} [customConfig]
 * @returns {number} 健康评分（越高越健康）
 */
export function scoreAccountHealth(account, preferredId = null, customConfig = {}) {
  if (!account || typeof account !== 'object') return -Infinity;

  const cfg = { ...DEFAULT_HEALTH_CONFIG, ...customConfig };
  const now = Date.now();
  let score = cfg.baseScore;

  // 1. 硬性状态检查（重度降分）
  if (account.enabled === false) {
    score -= cfg.disabledPenalty;
  }
  if (account.exhaustedUntil && account.exhaustedUntil > now) {
    score -= cfg.exhaustedPenalty;
  }
  if (account.cooldownUntil && account.cooldownUntil > now) {
    score -= cfg.cooldownPenalty;
  }

  // 2. 额度健康评估
  const quotaRem = getQuotaRemaining(account, now);
  score += Math.round(quotaRem * cfg.quotaWeight);

  const isHealthyQuota = quotaRem >= cfg.lowQuotaThreshold &&
    !(account.exhaustedUntil && account.exhaustedUntil > now);

  if (!isHealthyQuota) {
    // 额度告急：扣除危险惩罚分
    score -= cfg.lowQuotaPenalty;
  }

  const recent429 = hasRecentRateLimit(account, now, cfg.recentRateLimitWindowMs);

  // 3. 会话粘性加分（Prompt Cache 保护）；近期撞 429 时不强行粘性锁定
  if (preferredId && account.id === preferredId && isHealthyQuota && !recent429) {
    score += cfg.preferredBonus;
  }

  // 3.5 CF 通行证加分（裸 sessionKey 极易触发边缘 429，同条件下优先持有 cf_clearance 的账号）
  if (hasCfClearance(account)) {
    score += cfg.cfClearanceBonus;
  }

  // 4. 并发负载惩罚（inflight 越少得分越高）
  const inflight = Math.max(0, account.inflight || 0);
  score -= inflight * cfg.inflightPenaltyPerReq;

  const maxCap = account.maxConcurrency || account.cap || 3;
  if (inflight >= maxCap) {
    // 达到或超过并发上限，额外施加过载惩罚
    score -= 100;
  }

  // 5. 10 分钟内 429 / 限频记录惩罚
  if (recent429) {
    score -= cfg.recentRateLimitPenalty;
    const streak = account.streaks?.rate_limit || 0;
    if (streak > 1) {
      score -= (streak - 1) * 20;
    }
  }

  // 6. 微调：成功率与连续失败轻微影响
  if (account.stats?.ok) {
    score += Math.min(10, Math.floor(account.stats.ok / 10));
  }
  if (account.failStreak && account.failStreak > 0) {
    score -= Math.min(30, account.failStreak * 5);
  }

  return score;
}

/**
 * 从候选账号列表中按健康评分由高到低排序，选出最佳健康账号
 *
 * @param {Array<object>} accounts - 待选账号列表
 * @param {Set<string>|Array<string>} [triedIds=new Set()] - 本轮 failover 已经试过的账号 ID 集合
 * @param {string|null} [preferredId=null] - 会话首选账号 ID
 * @param {object} [options={}] - 调度选项
 * @param {number} [options.perAccountConcurrency=3] - 默认单账号并发上限
 * @param {boolean} [options.allowInCooldown=false] - 是否允许选中冷却中的账号（通常为 false）
 * @returns {object|null} 选出的最优账号对象，无可用账号时返回 null
 */
export function selectOptimalAccount(accounts, triedIds = new Set(), preferredId = null, options = {}) {
  if (!Array.isArray(accounts) || accounts.length === 0) return null;

  const now = Date.now();
  const tried = triedIds instanceof Set
    ? triedIds
    : new Set(Array.isArray(triedIds) ? triedIds : (triedIds ? [triedIds] : []));

  const defaultCap = options.perAccountConcurrency || 3;

  // 过滤出具备可用资格的候选账号
  const eligible = accounts.filter(a => {
    if (!a || typeof a !== 'object') return false;
    // 排除已尝试过的
    if (tried.has(a.id)) return false;
    // 排除已禁用的
    if (a.enabled === false) return false;
    // 排除缺失核心凭据的
    if (a.sessionKey !== undefined && !a.sessionKey) return false;
    // 排除仍处于 429 耗尽池的
    if (a.exhaustedUntil && a.exhaustedUntil > now) return false;
    // 排除仍处于冷却期的
    if (!options.allowInCooldown && a.cooldownUntil && a.cooldownUntil > now) return false;
    // 排除并发槽位已满的
    const cap = a.maxConcurrency || a.cap || defaultCap;
    if ((a.inflight || 0) >= cap) return false;

    return true;
  });

  if (eligible.length === 0) return null;

  // 计算健康评分并排序
  const scored = eligible.map(a => ({
    account: a,
    score: scoreAccountHealth(a, preferredId, options),
  }));

  scored.sort((x, y) => {
    // 1. 健康分高的优先
    if (y.score !== x.score) return y.score - x.score;
    // 2. 分数相同时，在途并发更少的优先
    const infDiff = (x.account.inflight || 0) - (y.account.inflight || 0);
    if (infDiff !== 0) return infDiff;
    // 3. 持有 cf_clearance 的优先（避免裸 sessionKey 边缘 429）
    const cfDiff = (hasCfClearance(y.account) ? 1 : 0) - (hasCfClearance(x.account) ? 1 : 0);
    if (cfDiff !== 0) return cfDiff;
    // 4. 闲置更久的优先（负载均衡）
    const lastX = x.account.stats?.lastUsedAt || 0;
    const lastY = y.account.stats?.lastUsedAt || 0;
    return lastX - lastY;
  });

  return scored[0].account;
}

/**
 * 诊断辅助：对当前账号池输出健康度排序清单与详细评分
 * @param {Array<object>} accounts
 * @param {Set<string>|Array<string>} [triedIds=new Set()]
 * @param {string|null} [preferredId=null]
 * @param {object} [options={}]
 * @returns {Array<{account: object, score: number, quota: number, inflight: number, recentRateLimit: boolean}>}
 */
export function rankAccountsByHealth(accounts, triedIds = new Set(), preferredId = null, options = {}) {
  if (!Array.isArray(accounts)) return [];
  const tried = triedIds instanceof Set
    ? triedIds
    : new Set(Array.isArray(triedIds) ? triedIds : (triedIds ? [triedIds] : []));
  const now = Date.now();

  return accounts
    .filter(a => a && !tried.has(a.id))
    .map(a => ({
      account: a,
      score: scoreAccountHealth(a, preferredId, options),
      quota: getQuotaRemaining(a),
      inflight: a.inflight || 0,
      recentRateLimit: hasRecentRateLimit(a, now),
      isPreferred: preferredId ? a.id === preferredId : false,
    }))
    .sort((x, y) => y.score - x.score);
}

// 单例共享 Dispatcher 缓存（避免重复构建）
let _sharedDispatcher = null;

/**
 * 获取全局共享的 Dispatcher 实例
 * @param {object} [options]
 * @returns {ProxyAgent|Agent}
 */
export function getSharedDispatcher(options = {}) {
  if (!_sharedDispatcher) {
    _sharedDispatcher = createUpstreamDispatcher(options);
  }
  return _sharedDispatcher;
}

/**
 * 优雅关闭并释放指定 Dispatcher
 * @param {object} dispatcher
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<void>}
 */
export async function closeDispatcherGracefully(dispatcher, timeoutMs = 3000) {
  if (!dispatcher) return;
  try {
    if (typeof dispatcher.close === 'function') {
      const closePromise = dispatcher.close();
      if (timeoutMs > 0) {
        let timer;
        const timeoutPromise = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); });
        await Promise.race([closePromise, timeoutPromise]);
        clearTimeout(timer);
        if (typeof dispatcher.destroy === 'function' && !dispatcher.destroyed) {
          try { await dispatcher.destroy(); } catch {}
        }
      } else {
        await closePromise;
      }
    } else if (typeof dispatcher.destroy === 'function') {
      await dispatcher.destroy();
    }
  } catch {}
}

/**
 * 重置全局共享的 Dispatcher 实例（支持同步触发与异步优雅退出）
 * @param {object} [options]
 * @param {number} [options.timeoutMs=3000] - 优雅退出超时毫秒数
 * @returns {Promise<void>}
 */
export function resetSharedDispatcher(options = {}) {
  const current = _sharedDispatcher;
  _sharedDispatcher = null;
  if (!current) return Promise.resolve();
  const timeoutMs = options?.timeoutMs ?? 3000;
  return closeDispatcherGracefully(current, timeoutMs);
}
