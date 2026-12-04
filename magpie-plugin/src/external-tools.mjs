/**
 * external-tools.mjs —— Magpie 插件外挂网页工具模块（web_search / web_fetch）
 *
 * 零外部依赖，仅使用 Node/Bun 内置模块与插件已有基础设施：
 *   - SSRF 防护（publicURL + publicLookup + 禁止 HTTPS 降级重定向 + 可选域名白名单）
 *   - 代理支持（resolveProxy + nodeFetch）与直连防 DNS 重绑定（http/https + publicLookup）
 *   - gzip / deflate / br 响应解压与严格字节上限（maxBytes）
 *   - LRU + TTL 缓存与并发搜索去重（in-flight deduplication）
 */
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { publicURL, publicLookup } from './upstream.mjs';
import { resolveProxy, nodeFetch } from './node-fetch.mjs';

// 搜索缓存与网页抓取缓存
const SEARCH_CACHE_TTL = 10 * 60 * 1000; // 10 分钟
const FETCH_CACHE_TTL = 5 * 60 * 1000;   // 5 分钟
const MAX_SEARCH_CACHE = 200;
const MAX_FETCH_CACHE = 100;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 4;
const USER_AGENT = 'Mozilla/5.0 (compatible; MagpieWebTool/1.0)';

export const SEARCH_CACHE = new Map(); // key -> { results, expiresAt }
export const FETCH_CACHE = new Map();  // key -> { content, finalUrl, expiresAt }
const IN_FLIGHT_SEARCHES = new Map();  // key -> { controller, totalWaiters, abortableWaiters, settled, promise }

const toolError = (message, status = 400) => Object.assign(new Error(message), { status, retryable: false });

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const msg = typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'The operation was aborted';
  return Object.assign(new Error(msg), { name: 'AbortError' });
}

function normalizeHost(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/**
 * 判断主机名是否命中允许列表：
 * - allowedHosts 非数组或为空时不做限制，返回 true
 * - 命中规则本身或其子域（host === rule || host.endsWith('.' + rule)）返回 true
 * @param {string} hostname
 * @param {string[]} [allowedHosts]
 * @returns {boolean}
 */
export function isHostAllowed(hostname, allowedHosts = []) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return true;
  const host = normalizeHost(hostname);
  if (!host) return false;
  return allowedHosts.some((raw) => {
    if (typeof raw !== 'string') return false;
    const rule = normalizeHost(raw.trim());
    return Boolean(rule) && (host === rule || host.endsWith(`.${rule}`));
  });
}

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()];
}

function raceAbort(signal, onAbort, fn) {
  const work = Promise.resolve().then(fn);
  // 避免流被提前销毁/中止后异步产生未捕获 rejection
  work.catch(() => {});
  if (!signal) return work;
  if (signal.aborted) {
    try { onAbort?.(); } catch {}
    return Promise.reject(makeAbortError(signal));
  }
  let onAbortHandler;
  const abortPromise = new Promise((_, reject) => {
    onAbortHandler = () => {
      try { onAbort?.(); } catch {}
      reject(makeAbortError(signal));
    };
    signal.addEventListener('abort', onAbortHandler, { once: true });
  });
  return Promise.race([work, abortPromise]).finally(() => {
    if (onAbortHandler) signal.removeEventListener?.('abort', onAbortHandler);
  });
}

function requestDirect(u, { signal, accept }) {
  return new Promise((resolve, reject) => {
    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.get(
      u,
      {
        agent: false,
        lookup: publicLookup(),
        signal,
        headers: {
          accept,
          'accept-encoding': 'gzip, deflate, br',
          'user-agent': USER_AGENT,
        },
      },
      resolve,
    );
    req.on('error', reject);
  });
}

function createDecompressor(ce) {
  if (!ce || ce === 'identity') return null;
  if (ce === 'gzip' || ce === 'x-gzip') return zlib.createGunzip();
  if (ce === 'deflate') return zlib.createInflate();
  if (ce === 'br') return zlib.createBrotliDecompress();
  throw toolError(`不支持的远程内容编码: ${ce}`, 502);
}

async function readNodeBody(res, { maxBytes, deadline }) {
  const ce = String(getHeader(res.headers, 'content-encoding') || '').trim().toLowerCase();
  const cl = Number(getHeader(res.headers, 'content-length'));
  if ((!ce || ce === 'identity') && Number.isFinite(cl) && cl > maxBytes) {
    throw toolError('远程正文超过大小限制', 413);
  }
  const decoder = createDecompressor(ce);
  let src = null;
  if (decoder) {
    src = typeof res.pipe === 'function' ? res : Readable.from(res);
    src.on('error', (err) => {
      if (!decoder.destroyed) decoder.destroy(err);
    });
    src.pipe(decoder);
  }
  const stream = decoder || res;
  const destroyAll = () => {
    try { decoder?.destroy?.(); } catch {}
    if (src && src !== res) {
      try { src.destroy?.(); } catch {}
    }
    try { res.destroy?.(); } catch {}
  };

  return raceAbort(deadline, destroyAll, async () => {
    let used = 0;
    const chunks = [];
    try {
      for await (const chunk of stream) {
        deadline.throwIfAborted();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        used += buf.length;
        if (used > maxBytes) throw toolError('远程正文超过大小限制', 413);
        chunks.push(buf);
      }
      return Buffer.concat(chunks, used);
    } finally {
      destroyAll();
    }
  });
}

async function readWebResponseBody(res, { maxBytes, deadline }) {
  const cl = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw toolError('远程正文超过大小限制', 413);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const cancelBody = () => {
    try { reader.cancel().catch(() => {}); } catch {}
  };
  return raceAbort(deadline, cancelBody, async () => {
    let used = 0;
    const chunks = [];
    try {
      for (;;) {
        deadline.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        used += buf.length;
        if (used > maxBytes) throw toolError('远程正文超过大小限制', 413);
        chunks.push(buf);
      }
      return Buffer.concat(chunks, used);
    } finally {
      cancelBody();
      try { reader.releaseLock(); } catch {}
    }
  });
}

/**
 * 抓取公开 HTTP(S) 文本内容（带完整 SSRF 防护、域名白名单、代理与自动解压）
 * @param {string} url
 * @param {object} [opts]
 * @returns {Promise<{ text: string, mime: string, url: string }>}
 */
export async function fetchPublicText(
  url,
  {
    signal,
    accept = 'text/html,text/plain',
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    allowedHosts = [],
    proxy = 'auto',
    request,
  } = {},
) {
  let u = publicURL(url);
  if (!isHostAllowed(u.hostname, allowedHosts)) {
    throw toolError(`域名不在允许列表中: ${u.hostname}`, 403);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;

  for (let hops = 0; ; hops++) {
    deadline.throwIfAborted();

    const useInjected = typeof request === 'function';
    const proxyUrl = useInjected ? '' : resolveProxy(u.toString(), proxy);
    const useProxy = Boolean(proxyUrl);

    const res = useInjected
      ? await request(u, { signal: deadline, accept })
      : useProxy
        ? await nodeFetch(u.toString(), {
            method: 'GET',
            redirect: 'manual',
            proxy,
            timeoutMs,
            signal: deadline,
            headers: {
              accept,
              'user-agent': USER_AGENT,
            },
          })
        : await requestDirect(u, { signal: deadline, accept });

    const destroyRes = () => {
      if (useProxy) {
        try { res?.body?.cancel?.().catch(() => {}); } catch {}
      } else {
        try { res?.destroy?.(); } catch {}
      }
    };

    try {
      const statusCode = useProxy ? res.status : res.statusCode;
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        const location = getHeader(res.headers, 'location');
        if (hops >= MAX_REDIRECTS || !location) {
          throw toolError('重定向无效或次数过多', 400);
        }
        const next = publicURL(location, u);
        if (u.protocol === 'https:' && next.protocol !== 'https:') {
          throw toolError('不允许 HTTPS 降级重定向', 400);
        }
        if (!isHostAllowed(next.hostname, allowedHosts)) {
          throw toolError(`域名不在允许列表中: ${next.hostname}`, 403);
        }
        u = next;
        continue;
      }

      if (statusCode < 200 || statusCode >= 300) {
        throw toolError(`远程 HTTP ${statusCode}`, 502);
      }

      const mime = String(getHeader(res.headers, 'content-type') || '')
        .split(';')[0]
        .trim()
        .toLowerCase();

      const bytes = useProxy
        ? await readWebResponseBody(res, { maxBytes, deadline })
        : await readNodeBody(res, { maxBytes, deadline });

      return { text: bytes.toString('utf8'), mime, url: u.toString() };
    } finally {
      destroyRes();
    }
  }
}

/**
 * 加入一次进行中的共享搜索（区分总等待数与可取消等待数）：
 * - 不带 signal 的等待者同样计入 totalWaiters，防止带 signal 的等待者取消时误伤仍在等待结果的其他调用方
 * - 只有当所有等待者均已取消离开（totalWaiters <= 0）且上游尚未完成时才 abort 共享请求
 * @param {{ controller: AbortController, totalWaiters: number, abortableWaiters: number, settled: boolean, promise: Promise }} flight
 * @param {AbortSignal} [signal]
 */
export function joinInFlight(flight, signal) {
  if (!signal) {
    flight.totalWaiters += 1;
    return flight.promise.finally(() => {
      flight.totalWaiters -= 1;
    });
  }
  if (signal.aborted) {
    if (flight.totalWaiters <= 0 && !flight.settled) flight.controller.abort();
    return Promise.reject(makeAbortError(signal));
  }
  flight.totalWaiters += 1;
  flight.abortableWaiters += 1;
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      if (typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      flight.totalWaiters -= 1;
      flight.abortableWaiters -= 1;
      if (flight.totalWaiters <= 0 && !flight.settled) {
        flight.controller.abort();
      }
      reject(makeAbortError(signal));
    };
    if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    flight.promise.then(
      (res) => {
        if (done) return;
        done = true;
        cleanup();
        flight.totalWaiters -= 1;
        flight.abortableWaiters -= 1;
        resolve(res);
      },
      (err) => {
        if (done) return;
        done = true;
        cleanup();
        flight.totalWaiters -= 1;
        flight.abortableWaiters -= 1;
        reject(err);
      },
    );
  });
}

/**
 * 清除外挂工具所有缓存（测试或维护用）
 */
export function clearExternalToolsCache() {
  SEARCH_CACHE.clear();
  FETCH_CACHE.clear();
  IN_FLIGHT_SEARCHES.clear();
}

/**
 * 获取外挂工具缓存运行状态
 */
export function getExternalToolsCacheStats() {
  const now = Date.now();
  let searchActive = 0;
  for (const item of SEARCH_CACHE.values()) {
    if (item.expiresAt > now) searchActive++;
  }
  let fetchActive = 0;
  for (const item of FETCH_CACHE.values()) {
    if (item.expiresAt > now) fetchActive++;
  }
  return {
    searchEntries: SEARCH_CACHE.size,
    searchActive,
    fetchEntries: FETCH_CACHE.size,
    fetchActive,
    inFlightSearches: IN_FLIGHT_SEARCHES.size,
  };
}

const HTML_NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeSafeCodePoint(match, cp) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return match;
  }
  return String.fromCodePoint(cp);
}

/**
 * HTML 实体解码工具
 * @param {string} str
 * @returns {string}
 */
export function decodeHtmlEntities(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g, (match, dec, hex, named) => {
    if (named) return HTML_NAMED_ENTITIES[named];
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return decodeSafeCodePoint(match, cp);
  });
}

/**
 * 底层执行一次 DuckDuckGo 页面解析
 * @param {string} cleanQuery
 * @param {number} maxCount
 * @param {AbortSignal} [signal]
 * @param {object} [opts]
 */
async function doFetchDuckDuckGo(cleanQuery, maxCount, signal, opts = {}) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
  const { text: html } = await fetchPublicText(url, {
    signal,
    accept: 'text/html',
    proxy: opts.proxy ?? 'auto',
    request: opts.request,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
  });
  const results = [];
  const parts = html.split(/class="[^"]*result\s+results_links[^"]*"/i);

  for (let i = 1; i < parts.length && results.length < maxCount; i++) {
    const chunk = parts[i];
    const titleMatch = chunk.match(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const snippetMatch = chunk.match(/<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i);

    if (titleMatch) {
      let rawUrl = titleMatch[1];
      if (rawUrl.includes('uddg=')) {
        try {
          const u = new URL(rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl);
          const decoded = u.searchParams.get('uddg');
          if (decoded) rawUrl = decoded;
        } catch {}
      }

      const title = decodeHtmlEntities(titleMatch[2].replace(/<[^>]+>/g, '').trim());
      const snippet = snippetMatch ? decodeHtmlEntities(snippetMatch[1].replace(/<[^>]+>/g, '').trim()) : '';

      if (rawUrl && title) {
        results.push({
          url: rawUrl,
          title,
          snippet: snippet || title,
          summary: snippet || title,
          date: null,
        });
      }
    }
  }

  return results;
}

/**
 * 免费 DuckDuckGo 网页搜索
 * 内置 LRU+TTL 缓存与并发合并
 * @param {string} query
 * @param {number} [count=10]
 * @param {AbortSignal} [signal]
 * @param {object} [opts]
 * @returns {Promise<Array<{url: string, title: string, snippet: string, summary: string, date: null}>>}
 */
export async function searchDuckDuckGo(query, count = 10, signal, opts = {}) {
  if (!query || typeof query !== 'string' || !query.trim()) {
    return [];
  }
  const cleanQuery = query.trim();
  const parsedCount = typeof count === 'number'
    ? count
    : (typeof count === 'string' && count.trim() ? Number(count) : NaN);
  const maxCount = Math.max(1, Math.min(Number.isFinite(parsedCount) ? Math.floor(parsedCount) : 10, 50));
  const cacheKey = `${cleanQuery.toLowerCase()}:${maxCount}`;

  // 1. 尝试读取缓存（命中时 delete + set 刷新为最新 LRU）
  const cached = SEARCH_CACHE.get(cacheKey);
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      SEARCH_CACHE.delete(cacheKey);
      SEARCH_CACHE.set(cacheKey, cached);
      return cached.results;
    }
    SEARCH_CACHE.delete(cacheKey);
  }

  // 2. 并发合并（In-flight deduplication）
  if (IN_FLIGHT_SEARCHES.has(cacheKey)) {
    return joinInFlight(IN_FLIGHT_SEARCHES.get(cacheKey), signal);
  }

  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }

  const controller = new AbortController();
  const flight = { controller, totalWaiters: 0, abortableWaiters: 0, settled: false, promise: null };
  flight.promise = (async () => {
    try {
      let results = await doFetchDuckDuckGo(cleanQuery, maxCount, controller.signal, opts);

      // 若未搜出结果且原词包含复杂标点，尝试清洗后重试一次
      if ((!results || !results.length) && /["'+\\-]/i.test(cleanQuery)) {
        const simplified = cleanQuery.replace(/["'+\\-]/g, ' ').replace(/\s+/g, ' ').trim();
        if (simplified && simplified !== cleanQuery) {
          try {
            results = await doFetchDuckDuckGo(simplified, maxCount, controller.signal, opts);
          } catch {}
        }
      }

      // 写入缓存
      if (Array.isArray(results)) {
        if (SEARCH_CACHE.has(cacheKey)) SEARCH_CACHE.delete(cacheKey);
        SEARCH_CACHE.set(cacheKey, {
          results,
          expiresAt: Date.now() + SEARCH_CACHE_TTL,
        });
        while (SEARCH_CACHE.size > MAX_SEARCH_CACHE) {
          SEARCH_CACHE.delete(SEARCH_CACHE.keys().next().value);
        }
      }
      return results;
    } finally {
      flight.settled = true;
      IN_FLIGHT_SEARCHES.delete(cacheKey);
    }
  })();

  IN_FLIGHT_SEARCHES.set(cacheKey, flight);
  return joinInFlight(flight, signal);
}

/**
 * 免费网页抓取（内置 5 分钟 TTL 缓存，命中缓存前始终校验 URL 与 allowedHosts）
 * @param {string} targetUrl
 * @param {AbortSignal} [signal]
 * @param {object} [opts]
 * @returns {Promise<string>}
 */
export async function fetchWebContent(targetUrl, signal, opts = {}) {
  if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
    throw toolError('url is required', 400);
  }
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const cleanUrl = targetUrl.trim();
  const allowedHosts = Array.isArray(opts.allowedHosts) ? opts.allowedHosts : [];

  // 始终在读取缓存前完成 SSRF 与域名白名单校验，防止通过缓存绕过变更后的 allowedHosts
  const initialUrl = publicURL(cleanUrl);
  if (!isHostAllowed(initialUrl.hostname, allowedHosts)) {
    throw toolError(`域名不在允许列表中: ${initialUrl.hostname}`, 403);
  }

  // 缓存命中检查（同时确认最终落点域名也仍被允许）
  const cached = FETCH_CACHE.get(cleanUrl);
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      let finalAllowed = true;
      if (cached.finalUrl) {
        try {
          finalAllowed = isHostAllowed(new URL(cached.finalUrl).hostname, allowedHosts);
        } catch {
          finalAllowed = false;
        }
      }
      if (finalAllowed) {
        FETCH_CACHE.delete(cleanUrl);
        FETCH_CACHE.set(cleanUrl, cached);
        return cached.content;
      }
    } else {
      FETCH_CACHE.delete(cleanUrl);
    }
  }

  const { text: html, url: finalUrl } = await fetchPublicText(cleanUrl, {
    signal,
    accept: 'text/html,text/plain',
    allowedHosts,
    proxy: opts.proxy ?? 'auto',
    request: opts.request,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes,
  });

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const content = text.slice(0, 50000);

  if (FETCH_CACHE.has(cleanUrl)) FETCH_CACHE.delete(cleanUrl);
  FETCH_CACHE.set(cleanUrl, {
    content,
    finalUrl,
    expiresAt: Date.now() + FETCH_CACHE_TTL,
  });
  while (FETCH_CACHE.size > MAX_FETCH_CACHE) {
    FETCH_CACHE.delete(FETCH_CACHE.keys().next().value);
  }

  return content;
}

/**
 * 构造适配 Magpie `tool:` hook 形态的外挂网页工具集
 * @param {{ allowedFetchHosts?: string[], proxy?: string|false, request?: Function }} [opts]
 */
export function createMagpieWebTools({ allowedFetchHosts = [], proxy = 'auto', request } = {}) {
  return {
    web_search: {
      description: 'Search the public web via DuckDuckGo and return matching page titles, URLs, and snippets.',
      args: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query' },
          count: { type: 'number', description: 'Max results (1-20, default 8)' },
        },
        required: ['query'],
      },
      async execute(args, ctx) {
        const results = await searchDuckDuckGo(args?.query, args?.count ?? 8, ctx?.abort ?? ctx?.signal, { proxy, request });
        return {
          query: String(args?.query || '').trim(),
          count: results.length,
          results,
        };
      },
    },
    web_fetch: {
      description: 'Fetch and extract plain text from a public HTTP(S) web page (with SSRF protection).',
      args: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to fetch' },
        },
        required: ['url'],
      },
      async execute(args, ctx) {
        const content = await fetchWebContent(args?.url, ctx?.abort ?? ctx?.signal, {
          allowedHosts: allowedFetchHosts,
          proxy,
          request,
        });
        return {
          url: String(args?.url || '').trim(),
          content,
          length: content.length,
        };
      },
    },
  };
}
