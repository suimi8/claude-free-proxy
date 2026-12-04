/**
 * http-auth.mjs —— HTTP 网络边界安全与认证辅助模块
 *
 * 核心功能：
 *   1. isLoopbackReq(req, trustProxy)：检测请求是否来自本地回环（防反向代理伪造、支持 TRUST_PROXY、兼容 IPv6 大小写）
 *   2. getReqIp(req, trustProxy)：安全提取请求客户端真实 IP
 *   3. validateHost(req, allowedHost)：HTTP Host 标头安全校验（防 DNS 重绑定攻击）
 *   4. safeCompareKey(a, b)：时间恒定比较 API Key，消除计时侧信道攻击 (Timing Attack)
 */
import { timingSafeEqual, createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';

/**
 * 是否启用反向代理信任 (TRUST_PROXY=1 / true / yes)
 * @returns {boolean}
 */
export function isTrustProxyEnabled() {
  const val = process.env.TRUST_PROXY;
  return val === '1' || val === 'true' || val === 'yes';
}

/**
 * 校验 IP 字符串是否为回环地址 (IPv4: 127.0.0.0/8, IPv6: ::1, 0:0:0:0:0:0:0:1)
 * 兼容 ::ffff: 映射及大小写
 * @param {string} ip
 * @returns {boolean}
 */
export function isLoopbackIp(ip) {
  if (!ip || typeof ip !== 'string') return false;
  const clean = ip.trim().replace(/^::ffff:/i, '').toLowerCase();
  if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') return true;
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(clean) || /^127\./.test(clean)) return true;
  return false;
}

/**
 * 提取请求的真实客户端 IP。
 * 仅在 trustProxy 显式启用时才读取 X-Forwarded-For 或 X-Real-IP 标头，杜绝未经验证的 IP 伪造。
 * X-Forwarded-For 取最后一跳（最右侧，由直连本服务的代理写入）；最左侧由客户端自报可伪造。
 * @param {object} req - HTTP 请求对象
 * @param {boolean} [trustProxy=isTrustProxyEnabled()] - 是否信任代理头
 * @returns {string} 客户端 IP 字符串
 */
export function getReqIp(req, trustProxy = isTrustProxyEnabled()) {
  const rawSocketIp = (req?.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
  if (trustProxy) {
    const forwarded = req?.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
    // 取最后一跳：X-Forwarded-For 由各层代理依次追加，最右侧是距本服务最近的一跳（即直连代理看到的客户端）；
    // 最左侧由客户端自报、可任意伪造，不能作为来源 IP
    const parts = forwarded.split(',').map(s => s.trim().replace(/^::ffff:/i, '')).filter(Boolean);
    const lastIp = parts.length ? parts[parts.length - 1] : '';
    if (lastIp) return lastIp;
    }
    const realIp = req?.headers?.['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim().replace(/^::ffff:/i, '');
    }
  }
  return rawSocketIp;
}

/**
 * 缺陷 4 修复：判定请求是否来自受信任的本地回环
 *
 * 安全原则：
 * 1. 物理连接层 (req.socket.remoteAddress) 必须是回环 IP。如果直接连接来自外部公网 IP，
 *    即使请求头伪造 X-Forwarded-For: 127.0.0.1 也绝不认定为回环请求。
 * 2. 如果开启了 TRUST_PROXY（如部署在本地 nginx / docker 之后）：
 *    物理连接为回环时，进一步验证真实客户端 IP。若 X-Forwarded-For 表明外部用户通过 nginx 访问，
 *    同样拒绝认定为本地回环管理员请求。
 * 3. 完整支持 IPv6 (::1, ::ffff:127.0.0.1) 大小写与展开格式。
 *
 * @param {object} req - HTTP 请求对象
 * @param {boolean} [trustProxy=isTrustProxyEnabled()] - 是否信任代理头
 * @returns {boolean}
 */
export function isLoopbackReq(req, trustProxy = isTrustProxyEnabled()) {
  const socketIp = (req?.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
  if (!isLoopbackIp(socketIp)) {
    return false;
  }
  if (trustProxy) {
    const clientIp = getReqIp(req, true);
    return isLoopbackIp(clientIp);
  }
  return true;
}

/**
 * 解析并校验 Host 标头或白名单条目，正确剥离端口而不破坏 IPv6 字面量 `[::1]:8787`
 * @param {string} value
 * @param {{ allowBareIpv6?: boolean }} [opts]
 * @returns {{ host: string, port: string } | null}
 */
function parseHostHeader(value, { allowBareIpv6 = false } = {}) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s || /[\x00-\x20\x7f/\\?#@;,<>"'`]/.test(s)) return null;

  if (allowBareIpv6 && isIPv6(s)) {
    try {
      return { host: new URL(`http://[${s}]`).hostname, port: '' };
    } catch {
      return null;
    }
  }

  if (s.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
    if (!m || !isIPv6(m[1])) return null;
    if (m[2] !== undefined) {
      const p = Number(m[2]);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
    }
    try {
      return { host: new URL(`http://[${m[1]}]`).hostname, port: m[2] || '' };
    } catch {
      return null;
    }
  }

  const m = /^([^:[\]]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  }
  try {
    const u = new URL(`http://${m[1]}`);
    if (u.pathname !== '/' || u.search || u.hash || u.username || u.password || !u.hostname) return null;
    return { host: u.hostname, port: m[2] || '' };
  } catch {
    return null;
  }
}

function hostMatchesTarget(parsedReq, rawTarget) {
  const target = parseHostHeader(String(rawTarget ?? ''), { allowBareIpv6: true });
  if (!target) return false;
  if (target.port) return parsedReq.host === target.host && parsedReq.port === target.port;
  return parsedReq.host === target.host;
}

/**
 * 校验 Host 标头格式是否合法，并在指定 allowedHost 时验证白名单以防 DNS Rebinding 攻击
 * @param {object} req - HTTP 请求对象
 * @param {string|string[]|Set<string>} [allowedHost] - 允许的主机名或主机列表
 * @returns {boolean}
 */
export function validateHost(req, allowedHost) {
  if (!req || !req.headers) return false;
  const parsed = parseHostHeader(req.headers.host);
  if (!parsed) return false;

  if (!allowedHost) return true;

  if (Array.isArray(allowedHost) || allowedHost instanceof Set) {
    const list = Array.from(allowedHost);
    return list.some(target => hostMatchesTarget(parsed, target));
  }

  return hostMatchesTarget(parsed, allowedHost);
}

/**
 * 时间恒定比较 API Key，消除针对密钥比较的计时侧信道攻击 (Timing Attack)
 * 先将两值进行 SHA-256 散列以保证 Buffer 长度严格一致（32 字节），再执行 crypto.timingSafeEqual
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeCompareKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!a || !b) return false;
  try {
    const hashA = createHash('sha256').update(a).digest();
    const hashB = createHash('sha256').update(b).digest();
    return timingSafeEqual(hashA, hashB);
  } catch {
    return false;
  }
}
