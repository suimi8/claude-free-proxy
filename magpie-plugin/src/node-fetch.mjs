/**
 * node-fetch.mjs —— 面向 Cloudflare 上游的 Node HTTP 栈 fetch
 *
 * 背景：实测同一账号、同一请求，Bun 原生 fetch（以及外部 undici）访问
 * claude.ai 会被 Cloudflare 以 "Just a moment..." 403 拦截，而 node:https
 * 在 Node 与 Bun 中都能正常通过（201/200）。magpie 插件宿主是 Bun，
 * 因此所有发往 claude.ai 的请求必须走 node:http/https，不能用全局 fetch。
 *
 * 返回标准 Response（Web ReadableStream 作为 body），因此上层的
 * res.text() / res.body.getReader() / res.headers.get() 用法保持不变。
 * 支持 http（本地 mock / 镜像站）与 https、HTTP/HTTPS/SOCKS5 代理隧道、
 * 自动解压、响应头超时、重定向凭据剥离与 AbortSignal。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 30_000;
const SYS_PROXY_TTL_MS = 5_000;
const MAX_TUNNEL_HEADER_BYTES = 64 * 1024;
const TCP_KEEPALIVE_DELAY_MS = 5_000;
const IDLE_FREE_SOCKET_MS = 4_000;

const freeSocketIdle = new WeakMap();

function clearFreeSocketIdle(sock) {
  const rec = freeSocketIdle.get(sock);
  if (!rec) return;
  clearTimeout(rec.timer);
  sock.removeListener?.('close', rec.onClose);
  freeSocketIdle.delete(sock);
}

function isSocketInFreePool(agent, sock) {
  const map = agent?.freeSockets;
  if (!map || typeof map !== 'object') return false;
  for (const list of Object.values(map)) {
    if (Array.isArray(list) && list.includes(sock)) return true;
  }
  return false;
}

function installAgentHygiene(agent) {
  agent.on?.('free', (sock) => {
    if (!sock || sock.destroyed || !isSocketInFreePool(agent, sock)) return;
    clearFreeSocketIdle(sock);
    const onClose = () => clearFreeSocketIdle(sock);
    const timer = setTimeout(() => {
      clearFreeSocketIdle(sock);
      if (!sock.destroyed && isSocketInFreePool(agent, sock)) {
        try { sock.destroy(); } catch {}
      }
    }, IDLE_FREE_SOCKET_MS);
    timer.unref?.();
    sock.once?.('close', onClose);
    freeSocketIdle.set(sock, { timer, onClose });
  });
  return agent;
}

// 空闲连接 4s 回收（低于 Cloudflare 边缘约 5s 空闲断开阈值），TCP keep-alive 初始探测延迟 5s
const directHttpAgent = installAgentHygiene(new http.Agent({
  keepAlive: true,
  keepAliveMsecs: TCP_KEEPALIVE_DELAY_MS,
  maxSockets: 64,
  maxFreeSockets: 16,
}));
const directHttpsAgent = installAgentHygiene(new https.Agent({
  keepAlive: true,
  keepAliveMsecs: TCP_KEEPALIVE_DELAY_MS,
  maxSockets: 64,
  maxFreeSockets: 16,
}));

let _sysProxyCache = { at: 0, data: null };

function tuneSocket(sock) {
  try {
    clearFreeSocketIdle(sock);
    sock?.setKeepAlive?.(true, TCP_KEEPALIVE_DELAY_MS);
    sock?.setNoDelay?.(true);
  } catch {}
}

function createAbortError(signal) {
  const reason = signal?.reason;
  const msg = reason instanceof Error && reason.message
    ? reason.message
    : (typeof reason === 'string' && reason ? reason : 'aborted');
  return Object.assign(new Error(msg), { name: 'AbortError' });
}

function formatProxyHost(host) {
  const h = String(host || '').trim();
  if (!h) return '';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

/**
 * 规范化代理 URL（支持 http / https / socks5 / socks5h / socks）。
 * 无效则返回空字符串。
 */
export function normalizeProxyUrl(raw, fallbackProtocol = 'http') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let candidate = s;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    candidate = `${fallbackProtocol}://${candidate}`;
  } else {
    candidate = candidate
      .replace(/^socks5h?:\/\//i, 'socks5://')
      .replace(/^socks:\/\//i, 'socks5://');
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

function stripPortAndBrackets(entry) {
  let e = String(entry || '').trim().toLowerCase();
  if (!e) return '';
  if (e.startsWith('[')) {
    const closeIdx = e.indexOf(']');
    if (closeIdx !== -1) return e.slice(1, closeIdx);
    return e.replace(/^\[/, '');
  }
  const firstColon = e.indexOf(':');
  if (firstColon !== -1 && e.indexOf(':', firstColon + 1) === -1) {
    e = e.slice(0, firstColon);
  }
  return e;
}

/**
 * 判断目标主机名是否命中 NO_PROXY / no_proxy 列表
 */
export function matchesNoProxy(hostname, noProxy) {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const rawList = String(noProxy || '').trim();
  if (!host || !rawList) return false;
  for (const rawEntry of rawList.split(/[,\s;]+/)) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    const entry = stripPortAndBrackets(trimmed).replace(/\.$/, '');
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry.startsWith('*.')) {
      const domain = entry.slice(1); // '.domain.com'
      if (host.endsWith(domain) || host === domain.slice(1)) return true;
      continue;
    }
    if (entry.startsWith('.')) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true;
    } else {
      if (host === entry || host.endsWith(`.${entry}`)) return true;
    }
  }
  return false;
}

function matchesWindowsBypass(hostname, bypass) {
  const host = String(hostname || '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const raw = String(bypass || '').trim();
  if (!host || !raw) return false;
  for (const seg of raw.split(';')) {
    const rule = seg.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '<local>') {
      if (!host.includes('.') && !net.isIP(host)) return true;
      continue;
    }
    const clean = stripPortAndBrackets(rule).replace(/\.$/, '');
    if (!clean) continue;
    if (clean === '*') return true;
    if (clean.includes('*')) {
      const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
      continue;
    }
    if (matchesNoProxy(host, clean)) return true;
  }
  return false;
}

function parseWindowsProxyServer(raw, targetProtocol = 'https:') {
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
  const order = targetProtocol === 'http:'
    ? [['http', 'http'], ['https', 'http'], ['socks', 'socks5'], ['socks5', 'socks5']]
    : [['https', 'http'], ['http', 'http'], ['socks', 'socks5'], ['socks5', 'socks5']];
  for (const [scheme, proto] of order) {
    if (map.has(scheme)) {
      const normalized = normalizeProxyUrl(map.get(scheme), proto);
      if (normalized) return normalized;
    }
  }
  return '';
}

function parseScutilProxyOutput(out, targetProtocol = 'https:') {
  const txt = String(out || '');
  const getVal = (key) => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(txt);
    return m ? m[1].trim() : '';
  };
  const tryHttps = () => (getVal('HTTPSEnable') === '1' && getVal('HTTPSProxy') && getVal('HTTPSPort'))
    ? normalizeProxyUrl(`${formatProxyHost(getVal('HTTPSProxy'))}:${getVal('HTTPSPort')}`, 'http')
    : '';
  const tryHttp = () => (getVal('HTTPEnable') === '1' && getVal('HTTPProxy') && getVal('HTTPPort'))
    ? normalizeProxyUrl(`${formatProxyHost(getVal('HTTPProxy'))}:${getVal('HTTPPort')}`, 'http')
    : '';
  const trySocks = () => (getVal('SOCKSEnable') === '1' && getVal('SOCKSProxy') && getVal('SOCKSPort'))
    ? normalizeProxyUrl(`${formatProxyHost(getVal('SOCKSProxy'))}:${getVal('SOCKSPort')}`, 'socks5')
    : '';

  if (targetProtocol === 'http:') {
    return tryHttp() || tryHttps() || trySocks() || '';
  }
  return tryHttps() || tryHttp() || trySocks() || '';
}

function readSystemProxySetting(targetProtocol = 'https:') {
  const now = Date.now();
  if (_sysProxyCache.data && now - _sysProxyCache.at < SYS_PROXY_TTL_MS) {
    return _sysProxyCache.data;
  }
  let res = { enabled: false, url: '', rawServer: '', rawScutil: '', bypass: '' };
  try {
    if (process.platform === 'win32') {
      const raw = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true },
      );
      const enableMatch = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(raw);
      const enabled = enableMatch ? Number(enableMatch[1]) === 1 : false;
      const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(raw);
      const overrideMatch = /ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i.exec(raw);
      const rawServer = serverMatch ? serverMatch[1].trim() : '';
      const url = enabled && rawServer ? parseWindowsProxyServer(rawServer, targetProtocol) : '';
      res = {
        enabled: Boolean(enabled && url),
        url,
        rawServer: enabled ? rawServer : '',
        rawScutil: '',
        bypass: overrideMatch ? overrideMatch[1].trim() : '',
      };
    } else if (process.platform === 'darwin') {
      const raw = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500,
      });
      const url = parseScutilProxyOutput(raw, targetProtocol);
      res = { enabled: Boolean(url), url, rawServer: '', rawScutil: raw, bypass: '' };
    }
  } catch {
    res = { enabled: false, url: '', rawServer: '', rawScutil: '', bypass: '' };
  }
  _sysProxyCache = { at: now, data: res };
  return res;
}

/**
 * 解析目标 URL 应当使用的代理地址，未配置或命中回环/绕过规则则返回空字符串
 */
export function resolveProxy(targetUrl, proxyOpt) {
  if (proxyOpt === 'direct' || proxyOpt === false) return '';
  if (typeof proxyOpt === 'string' && proxyOpt.trim() && proxyOpt.trim().toLowerCase() !== 'auto') {
    return normalizeProxyUrl(proxyOpt);
  }
  let u;
  try {
    u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return '';
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('127.');
  if (isLoopback) return '';

  const noProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (noProxy && matchesNoProxy(host, noProxy)) return '';

  const envKeys = u.protocol === 'http:'
    ? ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
    : ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const k of envKeys) {
    const val = process.env[k];
    if (val && val.trim()) {
      const norm = normalizeProxyUrl(val);
      if (norm) return norm;
    }
  }

  const sys = readSystemProxySetting(u.protocol);
  if (!sys?.enabled) return '';
  if (sys.bypass && matchesWindowsBypass(host, sys.bypass)) return '';
  if (sys.rawServer) return parseWindowsProxyServer(sys.rawServer, u.protocol);
  if (sys.rawScutil) return parseScutilProxyOutput(sys.rawScutil, u.protocol);
  return sys.url || '';
}

function cloneHeadersCI(rawHeaders) {
  const out = {};
  const entries = rawHeaders instanceof Headers
    ? rawHeaders.entries()
    : Object.entries(rawHeaders || {});
  for (const [k, v] of entries) {
    if (v == null) continue;
    const lower = k.toLowerCase();
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower) delete out[existing];
    }
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function hasHeaderCI(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some(k => k.toLowerCase() === target);
}

function deleteHeaderCI(headers, name) {
  const target = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) delete headers[k];
  }
}

function normalizeBody(body) {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  return Buffer.from(String(body));
}

function parseIPv6ToBuffer(ip) {
  let addr = ip;
  // Handle IPv4-mapped IPv6 like ::ffff:127.0.0.1
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Parts = addr.slice(lastColon + 1).split('.').map(Number);
    if (v4Parts.length !== 4 || v4Parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
      throw new Error(`invalid IPv6 address: ${ip}`);
    }
    const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
    const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) throw new Error(`invalid IPv6 address: ${ip}`);
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error(`invalid IPv6 address: ${ip}`);
  }
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(parseInt(groups[i] || '0', 16), i * 2);
  }
  return buf;
}

/**
 * 轻量套接字字节读取器：用于在 CONNECT / SOCKS5 握手阶段精确读取并保留多余字节
 */
function createSocketReader(socket) {
  let buf = Buffer.alloc(0);
  let endedErr = null;
  let waiter = null;

  const wake = () => {
    if (!waiter) return;
    const w = waiter;
    waiter = null;
    w();
  };

  const onData = (chunk) => {
    const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    wake();
  };
  const onEnd = () => {
    if (!endedErr) endedErr = new Error('proxy socket closed during handshake');
    wake();
  };
  const onError = (err) => {
    if (!endedErr) endedErr = err || new Error('proxy socket error');
    wake();
  };

  socket.on('data', onData);
  socket.once('end', onEnd);
  socket.once('close', onEnd);
  socket.on('error', onError);

  const waitMore = () => new Promise((resolve, reject) => {
    if (endedErr) { reject(endedErr); return; }
    waiter = () => {
      if (endedErr && !buf.length) reject(endedErr);
      else resolve();
    };
  });

  return {
    async readExact(n) {
      while (buf.length < n) {
        if (endedErr) throw endedErr;
        await waitMore();
      }
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      return out;
    },
    async readUntil(marker) {
      for (;;) {
        const idx = buf.indexOf(marker);
        if (idx !== -1) {
          const out = buf.subarray(0, idx);
          buf = buf.subarray(idx + marker.length);
          return out;
        }
        if (buf.length > MAX_TUNNEL_HEADER_BYTES) {
          throw new Error('proxy CONNECT response headers too large');
        }
        if (endedErr) throw endedErr;
        await waitMore();
      }
    },
    finish() {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('error', onError);
      socket.pause();
      if (buf.length > 0) {
        socket.unshift(buf);
        buf = Buffer.alloc(0);
      }
    },
    cleanup() {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      socket.removeListener('error', onError);
    },
  };
}

function waitSocketConnect(socket, isTls, abortState) {
  return new Promise((resolve, reject) => {
    if (abortState.aborted) {
      reject(abortState.error);
      return;
    }
    const eventName = isTls ? 'secureConnect' : 'connect';
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      reject(abortState.error);
    };
    const cleanup = () => {
      socket.removeListener(eventName, onConnect);
      socket.removeListener('error', onError);
      abortState.offAbort(onAbort);
    };
    socket.once(eventName, onConnect);
    socket.once('error', onError);
    abortState.onAbort(onAbort);
  });
}

async function connectHttpTunnel(proxyParsed, targetUrl, abortState) {
  const proxyProto = proxyParsed.protocol;
  const proxyHost = proxyParsed.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxyParsed.port) || (proxyProto === 'https:' ? 443 : 80);
  const isTlsProxy = proxyProto === 'https:';

  const socket = isTlsProxy
    ? tls.connect({
      host: proxyHost,
      port: proxyPort,
      servername: net.isIP(proxyHost) ? undefined : proxyHost,
    })
    : net.connect({ host: proxyHost, port: proxyPort });
  abortState.trackSocket(socket);

  const reader = createSocketReader(socket);
  try {
    await waitSocketConnect(socket, isTlsProxy, abortState);
    tuneSocket(socket);
    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'http:' ? 80 : 443);
    const targetHostHeader = targetUrl.hostname;
    const lines = [
      `CONNECT ${targetHostHeader}:${targetPort} HTTP/1.1`,
      `Host: ${targetHostHeader}:${targetPort}`,
    ];
    if (proxyParsed.username || proxyParsed.password) {
      const user = proxyParsed.username ? decodeURIComponent(proxyParsed.username) : '';
      const pass = proxyParsed.password ? decodeURIComponent(proxyParsed.password) : '';
      const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      lines.push(`Proxy-Authorization: Basic ${token}`);
    }
    lines.push('', '');
    socket.write(lines.join('\r\n'));

    const rawHeaders = await reader.readUntil('\r\n\r\n');
    const statusLine = rawHeaders.toString('latin1').split('\r\n')[0] || '';
    const m = /^HTTP\/\d+\.\d+\s+(\d{3})/i.exec(statusLine);
    const code = m ? Number(m[1]) : 0;
    if (code !== 200) {
      throw new Error(`proxy CONNECT failed: ${statusLine || 'invalid response'}`);
    }
    reader.finish();
    const targetHostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const tlsSocket = tls.connect({
      socket,
      servername: net.isIP(targetHostname) ? undefined : targetHostname,
    });
    abortState.trackSocket(tlsSocket);
    tuneSocket(tlsSocket);
    return tlsSocket;
  } catch (err) {
    reader.cleanup();
    if (!socket.destroyed) socket.destroy();
    throw err;
  }
}

async function connectSocks5Tunnel(proxyParsed, targetUrl, abortState) {
  const proxyHost = proxyParsed.hostname.replace(/^\[|\]$/g, '');
  const proxyPort = Number(proxyParsed.port) || 1080;
  const socket = net.connect({ host: proxyHost, port: proxyPort });
  abortState.trackSocket(socket);

  const reader = createSocketReader(socket);
  try {
    await waitSocketConnect(socket, false, abortState);
    tuneSocket(socket);
    const hasAuth = Boolean(proxyParsed.username || proxyParsed.password);
    socket.write(Buffer.from(hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));

    const methodSel = await reader.readExact(2);
    if (methodSel[0] !== 0x05) throw new Error(`SOCKS5 invalid version: ${methodSel[0]}`);
    const method = methodSel[1];
    if (method === 0xff) throw new Error('SOCKS5 no acceptable authentication method');
    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication');
      const userBuf = Buffer.from(proxyParsed.username ? decodeURIComponent(proxyParsed.username) : '', 'utf8');
      const passBuf = Buffer.from(proxyParsed.password ? decodeURIComponent(proxyParsed.password) : '', 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255 bytes');
      }
      socket.write(Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]));
      const authResp = await reader.readExact(2);
      if (authResp[1] !== 0x00) throw new Error(`SOCKS5 authentication failed: status=${authResp[1]}`);
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 unsupported auth method: ${method}`);
    }

    const targetHostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'http:' ? 80 : 443);
    const ipKind = net.isIP(targetHostname);
    let atyp;
    let addrBytes;
    if (ipKind === 4) {
      atyp = 0x01;
      addrBytes = Buffer.from(targetHostname.split('.').map(Number));
    } else if (ipKind === 6) {
      atyp = 0x04;
      addrBytes = parseIPv6ToBuffer(targetHostname);
    } else {
      atyp = 0x03;
      const domBuf = Buffer.from(targetHostname, 'utf8');
      if (domBuf.length > 255) throw new Error('SOCKS5 target hostname exceeds 255 bytes');
      addrBytes = Buffer.concat([Buffer.from([domBuf.length]), domBuf]);
    }
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBytes, portBuf]));

    const replyHead = await reader.readExact(4);
    if (replyHead[0] !== 0x05) throw new Error(`SOCKS5 invalid reply version: ${replyHead[0]}`);
    if (replyHead[1] !== 0x00) throw new Error(`SOCKS5 connect failed: rep=${replyHead[1]}`);
    const bndAtyp = replyHead[3];
    if (bndAtyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (bndAtyp === 0x04) {
      await reader.readExact(16 + 2);
    } else if (bndAtyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0] + 2);
    } else {
      throw new Error(`SOCKS5 invalid bound address type: ${bndAtyp}`);
    }

    reader.finish();
    if (targetUrl.protocol === 'https:') {
      const tlsSocket = tls.connect({
        socket,
        servername: ipKind ? undefined : targetHostname,
      });
      abortState.trackSocket(tlsSocket);
      tuneSocket(tlsSocket);
      return tlsSocket;
    }
    return socket;
  } catch (err) {
    reader.cleanup();
    if (!socket.destroyed) socket.destroy();
    throw err;
  }
}

function buildDecodedStream(res, responseHeaders, method, status, { signal, activeReq, trackedSockets } = {}) {
  if (method === 'HEAD' || status === 204 || status === 304) {
    res.resume();
    return null;
  }
  const ce = String(res.headers['content-encoding'] || '').trim().toLowerCase();
  let decoder = null;
  if (ce === 'gzip' || ce === 'x-gzip') decoder = zlib.createGunzip();
  else if (ce === 'deflate') decoder = zlib.createInflate();
  else if (ce === 'br') decoder = zlib.createBrotliDecompress();

  const swallowError = () => {};
  res.on('error', swallowError);

  const source = decoder || res;
  if (decoder) {
    decoder.on('error', swallowError);
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
    res.on('error', (err) => {
      if (!decoder.destroyed) decoder.destroy(err);
    });
    decoder.once('close', () => {
      if (!res.destroyed) res.destroy();
    });
    res.pipe(decoder);
  }

  let closed = false;
  let startedFlow = false;
  let ctrl = null;
  let onBodyAbort = null;

  const cleanup = () => {
    source.removeListener('data', onData);
    source.removeListener('end', onEnd);
    source.removeListener('error', onError);
    source.removeListener('close', onClose);
    res.removeListener('close', onResClose);
    if (signal && onBodyAbort) {
      signal.removeEventListener?.('abort', onBodyAbort);
      onBodyAbort = null;
    }
  };

  const destroyUnderlying = (err, fromCancel = false) => {
    if (decoder && !decoder.destroyed) {
      try { decoder.destroy(err); } catch {}
    }
    if (!res.destroyed) {
      if (fromCancel && res.complete) {
        try { res.resume(); } catch {}
      } else {
        try { res.destroy(err); } catch {}
      }
    }
    const shouldTearDownConn = !fromCancel || !res.complete;
    if (shouldTearDownConn && activeReq && !activeReq.destroyed) {
      try { activeReq.destroy(err); } catch {}
    }
    if (shouldTearDownConn && trackedSockets) {
      for (const s of trackedSockets) {
        if (!s.destroyed) {
          try { s.destroy(err); } catch {}
        }
      }
    }
  };

  const failStream = (err) => {
    if (closed) return;
    closed = true;
    cleanup();
    try { ctrl?.error(err); } catch {}
  };

  const closeStream = () => {
    if (closed) return;
    closed = true;
    cleanup();
    try { ctrl?.close(); } catch {}
  };

  const onData = (chunk) => {
    if (closed || !ctrl) return;
    try {
      const view = Buffer.isBuffer(chunk)
        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : (chunk instanceof Uint8Array ? chunk : Buffer.from(chunk));
      ctrl.enqueue(view);
      if (ctrl.desiredSize !== null && ctrl.desiredSize <= 0) {
        source.pause();
      }
    } catch (e) {
      failStream(e);
      destroyUnderlying(e);
    }
  };

  const onEnd = () => {
    closeStream();
  };

  const onError = (err) => {
    failStream(err);
  };

  const onClose = () => {
    if (closed) return;
    if (source.readableEnded) {
      closeStream();
    } else {
      failStream(Object.assign(new Error('stream closed prematurely'), { code: 'ECONNRESET' }));
    }
  };

  const onResClose = () => {
    if (closed) return;
    if (!res.complete && !res.readableEnded) {
      const err = Object.assign(new Error('stream closed prematurely'), { code: 'ECONNRESET' });
      if (decoder && !decoder.destroyed) {
        try { decoder.destroy(err); } catch {}
      }
      failStream(err);
    }
  };

  onBodyAbort = () => {
    const abortErr = createAbortError(signal);
    failStream(abortErr);
    destroyUnderlying(abortErr);
  };

  return new ReadableStream({
    start(controller) {
      ctrl = controller;
      if (signal?.aborted) {
        onBodyAbort();
        return;
      }
      if (source.readableEnded) {
        closeStream();
        return;
      }
      source.once('end', onEnd);
      source.on('error', onError);
      source.once('close', onClose);
      res.once('close', onResClose);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onBodyAbort, { once: true });
      }
    },
    pull() {
      if (closed) return;
      if (!startedFlow) {
        startedFlow = true;
        source.on('data', onData);
      } else {
        source.resume();
      }
    },
    cancel() {
      closed = true;
      cleanup();
      destroyUnderlying(undefined, true);
    },
  });
}

function requestOnce(url, options = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }

    const method = String(options.method || 'GET').toUpperCase();
    const headers = cloneHeadersCI(options.headers);
    const payload = normalizeBody(options.body);
    if (payload && !hasHeaderCI(headers, 'content-length')) {
      headers['content-length'] = String(payload.length);
    }

    const rawTimeout = options.timeoutMs;
    const timeoutMs = rawTimeout === undefined ? DEFAULT_TIMEOUT_MS : Number(rawTimeout);
    const useTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;

    let settled = false;
    let timer = null;
    let activeReq = null;
    const trackedSockets = new Set();
    const abortListeners = new Set();

    const abortState = {
      aborted: false,
      error: null,
      trackSocket(s) {
        if (!s) return;
        trackedSockets.add(s);
        // Guard against unhandled error events during setup/teardown
        const noop = () => {};
        s.on('error', noop);
        s.once('close', () => {
          s.removeListener('error', noop);
          trackedSockets.delete(s);
        });
      },
      onAbort(fn) { abortListeners.add(fn); },
      offAbort(fn) { abortListeners.delete(fn); },
    };

    const clearHeaderTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const cleanupSignal = () => {
      if (options.signal && onSignalAbort) {
        options.signal.removeEventListener?.('abort', onSignalAbort);
      }
    };

    const failAll = (err) => {
      clearHeaderTimer();
      cleanupSignal();
      if (!abortState.aborted) {
        abortState.aborted = true;
        abortState.error = err;
        for (const fn of [...abortListeners]) {
          try { fn(); } catch { /* ignore */ }
        }
      }
      if (activeReq && !activeReq.destroyed) {
        try { activeReq.destroy(err); } catch { /* ignore */ }
      }
      for (const s of trackedSockets) {
        if (!s.destroyed) {
          try { s.destroy(err); } catch { /* ignore */ }
        }
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const onSignalAbort = () => {
      failAll(createAbortError(options.signal));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onSignalAbort();
        return;
      }
      options.signal.addEventListener('abort', onSignalAbort, { once: true });
    }

    if (useTimeout) {
      timer = setTimeout(() => {
        failAll(Object.assign(new Error(`request timeout after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      timer.unref?.();
    }

    const proxyUrl = resolveProxy(u, options.proxy);

    (async () => {
      let lib = u.protocol === 'http:' ? http : https;
      let reqOpts;

      if (!proxyUrl) {
        const targetHostname = u.hostname.replace(/^\[|\]$/g, '');
        reqOpts = {
          hostname: targetHostname,
          port: u.port || (u.protocol === 'http:' ? 80 : 443),
          path: `${u.pathname}${u.search}`,
          method,
          headers,
          agent: u.protocol === 'http:' ? directHttpAgent : directHttpsAgent,
          servername: u.protocol === 'https:' && !net.isIP(targetHostname) ? targetHostname : undefined,
        };
      } else {
        const p = new URL(proxyUrl);
        if (p.protocol === 'socks5:') {
          const tunnelSocket = await connectSocks5Tunnel(p, u, abortState);
          const targetHostname = u.hostname.replace(/^\[|\]$/g, '');
          reqOpts = {
            hostname: targetHostname,
            port: u.port || (u.protocol === 'http:' ? 80 : 443),
            path: `${u.pathname}${u.search}`,
            method,
            headers,
            agent: false,
            createConnection: () => tunnelSocket,
          };
        } else if (u.protocol === 'https:') {
          const tunnelSocket = await connectHttpTunnel(p, u, abortState);
          const targetHostname = u.hostname.replace(/^\[|\]$/g, '');
          reqOpts = {
            hostname: targetHostname,
            port: u.port || 443,
            path: `${u.pathname}${u.search}`,
            method,
            headers,
            agent: false,
            createConnection: () => tunnelSocket,
          };
        } else {
          // HTTP target over HTTP/HTTPS proxy: absolute-form URI
          const proxyHost = p.hostname.replace(/^\[|\]$/g, '');
          const isHttpsProxy = p.protocol === 'https:';
          lib = isHttpsProxy ? https : http;
          deleteHeaderCI(headers, 'host');
          headers['host'] = u.host;
          if ((p.username || p.password) && !hasHeaderCI(headers, 'proxy-authorization')) {
            const user = p.username ? decodeURIComponent(p.username) : '';
            const pass = p.password ? decodeURIComponent(p.password) : '';
            headers['proxy-authorization'] = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
          }
          reqOpts = {
            hostname: proxyHost,
            port: p.port || (isHttpsProxy ? 443 : 80),
            path: u.toString(),
            method,
            headers,
            agent: false,
            servername: isHttpsProxy && !net.isIP(proxyHost) ? proxyHost : undefined,
          };
        }
      }

      if (abortState.aborted || settled) return;

      activeReq = lib.request(reqOpts, (res) => {
        // 响应头到达立即清除头超时定时器，避免长 SSE 流被误杀；
        // 但将 options.signal 交接给响应体流，确保响应体卡死时仍可中止并释放连接
        clearHeaderTimer();
        cleanupSignal();
        if (settled || abortState.aborted) {
          res.resume();
          return;
        }
        if (options.signal?.aborted) {
          res.destroy();
          failAll(createAbortError(options.signal));
          return;
        }
        settled = true;
        const responseHeaders = new Headers(cloneHeadersCI(res.headers));
        const status = res.statusCode || 502;
        const webStream = buildDecodedStream(res, responseHeaders, method, status, {
          signal: options.signal,
          activeReq,
          trackedSockets,
        });
        resolve(new Response(webStream, { status, headers: responseHeaders }));
      });
      activeReq.on('socket', (s) => tuneSocket(s));

      activeReq.on('error', (e) => {
        failAll(e);
      });

      if (payload) activeReq.write(payload);
      activeReq.end();
    })().catch((err) => {
      failAll(err);
    });
  });
}

/**
 * fetch 兼容入口（仅覆盖插件用到的能力）
 * @param {string|URL} input
 * @param {{method?:string, headers?:object|Headers, body?:any, signal?:AbortSignal, redirect?:'follow'|'manual', proxy?:string|false, timeoutMs?:number}} [init]
 */
export async function nodeFetch(input, init = {}) {
  let url = String(input);
  const headers = cloneHeadersCI(init.headers);
  let method = String(init.method || 'GET').toUpperCase();
  let body = init.body;
  const redirect = init.redirect || 'follow';

  for (let hop = 0; hop < 5; hop++) {
    const res = await requestOnce(url, {
      method,
      headers,
      body,
      signal: init.signal,
      proxy: init.proxy,
      timeoutMs: init.timeoutMs,
    });
    if (redirect === 'manual' || ![301, 302, 303, 307, 308].includes(res.status)) return res;
    const loc = res.headers.get('location');
    if (!loc) return res;
    try { await res.body?.cancel?.(); } catch { /* drain */ }
    if (init.signal?.aborted) {
      throw createAbortError(init.signal);
    }

    const prevUrl = new URL(url);
    const nextUrl = new URL(loc, url);
    if (
      prevUrl.protocol === 'https:' &&
      nextUrl.protocol === 'http:' &&
      (hasHeaderCI(headers, 'cookie') || hasHeaderCI(headers, 'authorization'))
    ) {
      throw new Error('refusing HTTPS downgrade redirect with credentials');
    }
    if (nextUrl.origin !== prevUrl.origin) {
      deleteHeaderCI(headers, 'cookie');
      deleteHeaderCI(headers, 'authorization');
      deleteHeaderCI(headers, 'proxy-authorization');
      deleteHeaderCI(headers, 'x-api-key');
    }

    url = nextUrl.toString();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      deleteHeaderCI(headers, 'content-length');
      deleteHeaderCI(headers, 'content-type');
    }
  }
  throw new Error('too many redirects');
}

export default nodeFetch;
