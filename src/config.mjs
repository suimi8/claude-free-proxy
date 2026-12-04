/**
 * config.mjs —— 配置文件（config.json）读写 + 多 API Key 鉴权 / 限额中心
 *
 * 设计要点：
 *   1. 端口、监听地址、所有 API Key 全部来自 config.json，代码里不内置任何密钥。
 *   2. 首次启动若没有 config.json，自动生成一份并分别生成调用和管理 Key（只写入私有配置）。
 *   3. 每个 key 独立限制：额度（tokens / 请求数）、到期时间、模型范围、RPM、TPM、IP 白名单。
 *   4. 用量在内存累加，debounce 落盘，重启不丢；运行时窗口（_win）不落盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { safeCompareKey } from './http-auth.mjs';   // 仅依赖 node:crypto，不会形成循环 import
import { normalizeProxyConfig, redactProxyUrl } from './network-optimizer.mjs';

export function generateKey() {
  return 'sk-' + randomBytes(18).toString('hex');
}

export function generateId() {
  return 'k_' + randomBytes(4).toString('hex');
}

// Write next to the destination so readers see either the old complete JSON or the new one.
export function writePrivateJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  const tmp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, {force:true}); }
}

/** 默认配置（仅新文件才生成 Key） */
function blankConfig() {
  return {
    version: 1,
    server: { port: 8787, host: '127.0.0.1' },
    // 单价仅用于「约合 ¥」展示，0 表示不展示金额
    settings: {
      pricePerMillionTokens: 0,
      upstreamProxy: { mode: 'auto', protocol: 'http', host: '', port: 0, url: '' },
    },
    keys: [],
  };
}

/** 单个 key 的默认字段 */
function normalizeKey(k) {
  const quota = k.quota || {};
  return {
    id: k.id || generateId(),
    name: k.name || '未命名',
    key: k.key || generateKey(),
    role: k.role === 'admin' ? 'admin' : 'inference',
    enabled: k.enabled !== false,
    createdAt: k.createdAt || Date.now(),
    expiresAt: k.expiresAt ?? null,      // null = 永不过期；数字 = 毫秒时间戳
    models: Array.isArray(k.models) ? k.models : [],   // 空数组 = 全部模型
    rpm: +k.rpm || 0,                    // 0 = 不限
    tpm: +k.tpm || 0,                    // 0 = 不限
    ipWhitelist: Array.isArray(k.ipWhitelist) ? k.ipWhitelist : [],
    quota: {
      limitTokens: +quota.limitTokens || 0,       // 0 = 不限
      usedTokens: +quota.usedTokens || 0,
      limitRequests: +quota.limitRequests || 0,   // 0 = 不限
      usedRequests: +quota.usedRequests || 0,
    },
    lastUsedAt: k.lastUsedAt || null,
    lastIp: k.lastIp || null,
    // 托管工具 / 网页抓取的按 Key 开关：只有显式写了布尔才保留；
    // 不填默认值（保持 undefined），运行时按 role 推导（见 effectiveFlag）。
    ...(typeof k.hostedTools === 'boolean' ? { hostedTools: k.hostedTools } : {}),
    ...(typeof k.webFetch === 'boolean' ? { webFetch: k.webFetch } : {}),
  };
}

/**
 * 按 Key 开关的有效值：显式布尔优先，否则按 role 推导（admin 默认开，inference 默认关）。
 * @param {object} k key 记录
 * @param {'hostedTools'|'webFetch'} field
 */
function effectiveFlag(k, field) {
  return typeof k?.[field] === 'boolean' ? k[field] : k?.role === 'admin';
}

/**
 * settings.tools 校验：目前只规范化 allowedFetchHosts（字符串数组 -> 小写 hostname，去重）。
 * 传入不是普通对象、或没有 allowedFetchHosts 字段 -> 原样返回（不凭空加字段）。
 */
function normalizeTools(tools) {
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) return tools;
  if (!('allowedFetchHosts' in tools)) return tools;
  const out = [];
  if (Array.isArray(tools.allowedFetchHosts)) {
    for (const h of tools.allowedFetchHosts) {
      if (typeof h !== 'string') continue;
      let s = h.trim().toLowerCase();
      if (!s) continue;
      try { s = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'http://' + s).hostname; } catch { continue; }
      if (s && !out.includes(s)) out.push(s);
    }
  }
  // 类型不对（不是数组）一律收敛成 []：绝不让字符串形态进入 includes 判断（子串误配）
  return { ...tools, allowedFetchHosts: out };
}

const WINDOW_MS = 60 * 1000;

export function createConfigStore(file) {
  let data = null;
  let mtime = 0;
  let saveTimer = null;
  let created = false;

  /** 运行时窗口（RPM/TPM 滑动窗口），按 key.id 存，不落盘 */
  const windows = new Map();

  function readDisk() {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    const cfg = { ...blankConfig(), ...parsed };
    cfg.server = { ...blankConfig().server, ...(parsed.server || {}) };
    cfg.settings = { ...blankConfig().settings, ...(parsed.settings || {}) };
    // 浅合并已保留 parsed.settings.tools 子对象；这里只对其中的 allowedFetchHosts 做校验
    const tools = normalizeTools(cfg.settings.tools);
    if (tools !== cfg.settings.tools) cfg.settings.tools = tools;
    cfg.settings.upstreamProxy = normalizeProxyConfig(cfg.settings.upstreamProxy);
    cfg.keys = (Array.isArray(parsed.keys) ? parsed.keys : []).map(normalizeKey);
    return cfg;
  }

  function load() {
    try {
      const st = fs.statSync(file);
      mtime = st.mtimeMs;
      data = readDisk();
      return data;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      data = blankConfig();
      data.keys = [normalizeKey({ name: '调用 Key' }), normalizeKey({ name: '管理 Key', role: 'admin' })];
      created = true;
      writeNow();
      return data;
    }
  }

  /** 合并热加载时内存里的运行时用量计数与最近活跃时间，避免长流请求丢账 */
  function mergePreservedUsage(freshKeys, prevKeys) {
    if (!Array.isArray(prevKeys) || !prevKeys.length) return;
    for (const nk of freshKeys) {
      const old = prevKeys.find(o => o.id === nk.id);
      if (!old) continue;
      nk.quota.usedTokens = Math.max(nk.quota.usedTokens, old.quota.usedTokens);
      nk.quota.usedRequests = Math.max(nk.quota.usedRequests, old.quota.usedRequests);
      if (old.lastUsedAt && (!nk.lastUsedAt || old.lastUsedAt > nk.lastUsedAt)) {
        nk.lastUsedAt = old.lastUsedAt;
        if (old.lastIp) nk.lastIp = old.lastIp;
      }
    }
  }

  /** 落盘：剔除运行时字段（_ 开头） */
  function writeNow() {
    if (!data) return;

    // 关键：写盘前先看磁盘是否被外部改过（用户手工编辑 config.json）。
    // 否则内存里的旧数据会把用户的修改整片覆盖掉——用量是 debounce 写的，
    // 用户改完文件后 1 秒内一次用量落盘就能把改动抹平。
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs !== mtime) {
        const fresh = readDisk();
        mergePreservedUsage(fresh.keys, data.keys);
        data = fresh;
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }

    const out = {
      version: data.version,
      server: data.server,
      settings: data.settings,
      keys: data.keys.map(k => {
        const clean = {};
        for (const [k2, v] of Object.entries(k)) if (!k2.startsWith('_')) clean[k2] = v;
        return clean;
      }),
    };
    writePrivateJson(file, out);
    try { mtime = fs.statSync(file).mtimeMs; } catch (e) { /* ignore */ }
  }

  /** 用量变化很频繁，合并成 1 秒一次写盘 */
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { writeNow(); } catch (e) { console.warn('[config] 保存失败:', e.code || e.name); }
    }, 1000);
    if (saveTimer.unref) saveTimer.unref();
  }

  /** 外部编辑 config.json 时热加载（保留内存里的用量计数，避免被旧文件覆盖） */
  function reloadIfChanged() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === mtime) return false;
      const fresh = readDisk();
      mergePreservedUsage(fresh.keys, data?.keys);
      data = fresh;
      mtime = st.mtimeMs;
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---------------------------------------------------------------- 窗口 / 限额
  function winOf(k) {
    const now = Date.now();
    let w = windows.get(k.id);
    if (!w) { w = []; windows.set(k.id, w); }
    while (w.length && now - w[0].ts > WINDOW_MS) w.shift();
    return w;
  }

  function windowStats(k) {
    const w = winOf(k);
    return { rpm: w.length, tpm: w.reduce((s, e) => s + (e.tokens || 0), 0) };
  }

  /**
   * 按 rawKey 查 key 记录；常量时间比较，不泄露「匹配到第几个」的计时信息。
   * 接受三种入参：raw 字符串、带 Bearer 前缀的字符串、或 identify() 返回的 key 记录对象
   * （记录对象走 .key 再查一次，拿到热加载后的最新记录，避免用过期的内存对象做判断）。
   */
  function lookupKey(rawKey) {
    if (!data) load();
    if (rawKey && typeof rawKey === 'object') {
      if (typeof rawKey.key !== 'string') return null;
      rawKey = rawKey.key;
    }
    const key = String(rawKey || '').replace(/^Bearer\s+/i, '').trim();
    if (!key) return null;
    return data.keys.find(x => safeCompareKey(x.key, key)) || null;
  }

  /** 请求前检查：返回 { key } 或 { error: {status, message, type, hint} } */
  function identify(rawKey, ip, { management = false } = {}) {
    if (!data) load();
    const key = String(rawKey || '').replace(/^Bearer\s+/i, '').trim();
    if (!key) {
      return { error: { status: 401, message: 'missing api key', type: 'authentication_error', hint: '请在请求头带 Authorization: Bearer <key>' } };
    }
    const k = lookupKey(key);
    if (!k) {
      return { error: { status: 401, message: 'invalid api key', type: 'authentication_error', hint: '这个 key 不在 config.json 里' } };
    }
    if (k.enabled === false) {
      return { error: { status: 403, message: 'api key disabled', type: 'permission_error', hint: `key「${k.name}」已被停用` } };
    }
    if (k.expiresAt && Date.now() > k.expiresAt) {
      return { error: { status: 403, message: 'api key expired', type: 'permission_error', hint: `key「${k.name}」已于 ${new Date(k.expiresAt).toLocaleString()} 到期` } };
    }
    if (k.ipWhitelist.length) {
      const bare = String(ip || '').replace(/^::ffff:/, '');
      if (!k.ipWhitelist.includes(bare)) {
        return { error: { status: 403, message: 'ip not allowed', type: 'permission_error', hint: `来源 IP ${bare} 不在白名单` } };
      }
    }
    if (management) {
      return k.role === 'admin' ? { key: k } : { error: { status: 403, type: 'permission_error', message: '权限不足：此 Key 为普通调用 Key，仅限调用 API，无 WebUI 管理权限' } };
    }
    const q = k.quota;
    if (q.limitRequests > 0 && q.usedRequests >= q.limitRequests) {
      return { error: { status: 403, message: 'quota exceeded', type: 'quota_error', hint: `key「${k.name}」请求数已达上限 ${q.limitRequests}` } };
    }
    if (q.limitTokens > 0 && q.usedTokens >= q.limitTokens) {
      return { error: { status: 403, message: 'quota exceeded', type: 'quota_error', hint: `key「${k.name}」额度已用尽（${q.usedTokens}/${q.limitTokens} tokens）` } };
    }
    const st = windowStats(k);
    if (k.rpm > 0 && st.rpm >= k.rpm) {
      return { error: { status: 429, message: 'rpm limit exceeded', type: 'rate_limit_error', hint: `key「${k.name}」每分钟最多 ${k.rpm} 次请求` } };
    }
    if (k.tpm > 0 && st.tpm >= k.tpm) {
      return { error: { status: 429, message: 'tpm limit exceeded', type: 'rate_limit_error', hint: `key「${k.name}」每分钟最多 ${k.tpm} tokens` } };
    }
    return { key: k };
  }

  /** 模型是否允许 */
  function modelAllowed(k, model) {
    if (!k || !k.models || !k.models.length) return true;
    return k.models.includes(model);
  }

  /**
   * 托管工具 / 网页抓取是否对该 Key 开放（主请求已经过 identify，这里只做按 Key 的能力判定）。
   * 与 identify 相同的硬性门槛：key 不存在 / 已停用 / 已过期 -> false。
   * 不计额度、不看 RPM/TPM/配额（请求级限制由 identify 负责）。同步、不抛错。
   * @param {string|object} x 带 .key / .role 的记录对象（即 req.apiKey，与 modelAllowed 同参）直接使用；
   *   字符串则按 identify 同样的方式查找（无副作用）
   * @param {string} [ip] 传了才校验 ipWhitelist（不传 = 沿用主请求 identify 的结论）
   * @returns {boolean}
   */
  function toolAllowed(x, field, ip) {
    const isRecord = !!x && typeof x === 'object'
      && (typeof x.key === 'string' || typeof x.role === 'string');
    const k = isRecord ? x : lookupKey(x);
    if (!k || k.enabled === false) return false;
    if (k.expiresAt && Date.now() > k.expiresAt) return false;
    const wl = Array.isArray(k.ipWhitelist) ? k.ipWhitelist : [];   // legacy 记录对象可能没有该字段
    if (ip != null && wl.length) {
      const bare = String(ip).replace(/^::ffff:/, '');
      if (!wl.includes(bare)) return false;
    }
    return effectiveFlag(k, field);
  }

  /** 该 Key 能否使用代理侧托管工具（未显式设置时：admin 开、inference / 无 role 关） */
  function hostedToolsAllowed(x, ip) {
    return toolAllowed(x, 'hostedTools', ip);
  }

  /** 该 Key 能否使用网页抓取（未显式设置时：admin 开、inference / 无 role 关） */
  function webFetchAllowed(x, ip) {
    return toolAllowed(x, 'webFetch', ip);
  }

  /**
   * 解析当前内存 data.keys 中对应的最新 key 对象：
   * 避免长流请求跨越 reloadIfChanged() 后仍操作已脱离 data.keys 的旧引用导致丢账。
   */
  function resolveLiveKey(keyOrId) {
    if (!keyOrId) return null;
    if (!data) load();
    if (typeof keyOrId === 'string') {
      return data.keys.find(x => x.id === keyOrId) || lookupKey(keyOrId);
    }
    if (typeof keyOrId === 'object') {
      if (keyOrId.id) {
        const hit = data.keys.find(x => x.id === keyOrId.id);
        if (hit) return hit;
      }
      if (typeof keyOrId.key === 'string') return lookupKey(keyOrId.key);
    }
    return null;
  }

  /** 请求开始：计入窗口与请求数 */
  function noteRequest(keyOrId, ip) {
    const k = resolveLiveKey(keyOrId);
    if (!k) return;
    const now = Date.now();
    const w = winOf(k);
    w.push({ ts: now, tokens: 0 });
    k.quota.usedRequests++;
    k.lastUsedAt = now;
    if (ip) k.lastIp = String(ip).replace(/^::ffff:/, '');
    scheduleSave();
  }

  /** 请求结束：累计 token（同时记进当前分钟窗口，供 TPM 判定） */
  function noteTokens(keyOrId, tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n <= 0) return;
    const k = resolveLiveKey(keyOrId);
    if (!k) return;
    const w = winOf(k);
    if (w.length) w[w.length - 1].tokens += n;
    else w.push({ ts: Date.now(), tokens: n });
    k.quota.usedTokens += n;
    scheduleSave();
  }

  // ---------------------------------------------------------------- CRUD
  function list() {
    if (!data) load();
    return data.keys.map(({key, ...k}) => ({
      ...k,
      key_masked: maskKey(key),
      // 托管工具 / 网页抓取的有效权限（显式布尔优先，否则按 role 推导）
      hostedTools: effectiveFlag(k, 'hostedTools'),
      webFetch: effectiveFlag(k, 'webFetch'),
      // 运行时状态
      rpm_current: windowStats(k).rpm,
      tpm_current: windowStats(k).tpm,
      expired: !!(k.expiresAt && Date.now() > k.expiresAt),
      quota_exhausted: (k.quota.limitTokens > 0 && k.quota.usedTokens >= k.quota.limitTokens) ||
        (k.quota.limitRequests > 0 && k.quota.usedRequests >= k.quota.limitRequests),
    }));
  }

  function get(id) {
    if (!data) load();
    return data.keys.find(k => k.id === id) || null;
  }

  function create(input = {}) {
    if (!data) load();
    const k = normalizeKey({ ...input, id: generateId(), createdAt: Date.now() });
    if (!input.key) k.key = generateKey();
    data.keys.push(k);
    writeNow();
    return k;
  }

  function update(id, patch = {}) {
    if (!data) load();
    const k = get(id);
    if (!k) return null;
    const fields = ['name', 'role', 'enabled', 'expiresAt', 'models', 'rpm', 'tpm', 'ipWhitelist', 'key'];
    for (const f of fields) {
      if (patch[f] !== undefined) {
        if (f === 'role') k.role = patch.role === 'admin' ? 'admin' : 'inference';
        else k[f] = patch[f];
      }
    }
    if (patch.quota && typeof patch.quota === 'object') {
      for (const f of ['limitTokens', 'usedTokens', 'limitRequests', 'usedRequests']) {
        if (patch.quota[f] !== undefined) k.quota[f] = +patch.quota[f] || 0;
      }
    }
    if (patch.expiresAt !== undefined) k.expiresAt = patch.expiresAt === null ? null : +patch.expiresAt;
    if (patch.rpm !== undefined) k.rpm = +patch.rpm || 0;
    if (patch.tpm !== undefined) k.tpm = +patch.tpm || 0;
    if (patch.models !== undefined) k.models = Array.isArray(patch.models) ? patch.models : [];
    if (patch.ipWhitelist !== undefined) k.ipWhitelist = Array.isArray(patch.ipWhitelist) ? patch.ipWhitelist : [];
    // 托管工具 / 网页抓取开关：只接受布尔，其它类型忽略（保持 undefined = 按 role 推导）
    if (typeof patch.hostedTools === 'boolean') k.hostedTools = patch.hostedTools;
    if (typeof patch.webFetch === 'boolean') k.webFetch = patch.webFetch;
    writeNow();
    return k;
  }

  function remove(id) {
    if (!data) load();
    const i = data.keys.findIndex(k => k.id === id);
    if (i < 0) return false;
    data.keys.splice(i, 1);
    windows.delete(id);
    writeNow();
    return true;
  }

  /** 重置某个 key 的已用量 */
  function resetUsage(id) {
    const k = get(id);
    if (!k) return false;
    k.quota.usedTokens = 0;
    k.quota.usedRequests = 0;
    windows.delete(id);
    writeNow();
    return true;
  }

  function serverConfig() {
    if (!data) load();
    return {host:data.server.host, port:data.server.port};
  }

  function settings() {
    if (!data) load();
    return data.settings;
  }

  function updateServer(patch = {}) {
    if (!data) load();
    for (const f of ['port', 'host']) if (patch[f] !== undefined) data.server[f] = patch[f];
    writeNow();
    return data.server;
  }

  function updateSettings(patch = {}) {
    if (!data) load();
    if (!data.settings) data.settings = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) data.settings[k] = v;
    }
    if (data.settings.tools !== undefined) data.settings.tools = normalizeTools(data.settings.tools);
    if (data.settings.upstreamProxy !== undefined) data.settings.upstreamProxy = normalizeProxyConfig(data.settings.upstreamProxy);
    writeNow();
    return data.settings;
  }

  function keyCount() {
    if (!data) load();
    return data.keys.length;
  }

  return {
    load, reloadIfChanged, save: writeNow,
    identify, modelAllowed, noteRequest, noteTokens,
    hostedToolsAllowed, webFetchAllowed,
    list, get, create, update, remove, resetUsage,
    serverConfig, updateServer, settings, updateSettings, keyCount,
    wasCreated: () => created,
    snapshot: () => data,
  };
}

export function maskKey(k) {
  if (!k) return '';
  if (k.length <= 12) return '••••';
  return k.slice(0, 8) + '…' + k.slice(-4);
}

// Public projection; never spread the settings object into an HTTP response.
export function publicSettings(settings = {}) {
  const price = Number(settings.pricePerMillionTokens);
  // 只投影 allowedFetchHosts；settings.tools 里的 mcpServers 等可能带凭据，绝不整体外发
  const hosts = Array.isArray(settings?.tools?.allowedFetchHosts)
    ? settings.tools.allowedFetchHosts.filter(h => typeof h === 'string')
    : null;
  const proxyCfg = normalizeProxyConfig(settings.upstreamProxy);
  return {
    price_per_million_tokens: Number.isFinite(price) && price >= 0 ? price : 0,
    upstream_proxy: {
      ...proxyCfg,
      url: redactProxyUrl(proxyCfg.url),
    },
    ...(hosts ? { tools: { allowedFetchHosts: hosts } } : {}),
  };
}
