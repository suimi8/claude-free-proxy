/**
 * external-tools.mjs —— 外挂工具模块（网页搜索、网页内容抓取、HTML实体解码）
 *
 * 彻底解除外挂搜索与核心网关的寄生耦合，提供标准化的外部工具调用接口。
 * 具备高性能 LRU + TTL 缓存与并发请求去重，防范上游防爬频控。
 */
import { fetchPublicBytes } from './public-http.mjs';

// 搜索缓存与网页抓取缓存
const SEARCH_CACHE_TTL = 10 * 60 * 1000; // 10 分钟
const FETCH_CACHE_TTL = 5 * 60 * 1000;   // 5 分钟
const MAX_SEARCH_CACHE = 200;
const MAX_FETCH_CACHE = 100;

export const SEARCH_CACHE = new Map(); // key -> { results, expiresAt }
export const FETCH_CACHE = new Map();  // key -> { content, expiresAt }
const IN_FLIGHT_SEARCHES = new Map();  // key -> { controller, totalWaiters, abortableWaiters, settled, promise }

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const msg = typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'The operation was aborted';
  return Object.assign(new Error(msg), { name: 'AbortError' });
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
 */
async function doFetchDuckDuckGo(cleanQuery, maxCount, signal) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(cleanQuery)}`;
  const { bytes } = await fetchPublicBytes(url, { signal, accept: 'text/html' });
  const html = bytes.toString('utf8');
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
 * 兼容 DeepSeek Search API 的数据格式返回
 * 内置 LRU+TTL 缓存与并发合并
 * @param {string} query
 * @param {number} [count=10]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{url: string, title: string, snippet: string, summary: string, date: null}>>}
 */
export async function searchDuckDuckGo(query, count = 10, signal) {
  if (!query || typeof query !== 'string' || !query.trim()) {
    return [];
  }
  const cleanQuery = query.trim();
  const maxCount = Math.max(1, Math.min(Number.isFinite(count) ? Math.floor(count) : 10, 50));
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
  // 多个请求共享同一次上游搜索：只有当所有等待者都取消离开后，才真正 abort 上游请求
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
      let results = await doFetchDuckDuckGo(cleanQuery, maxCount, controller.signal);

      // 若未搜出结果且原词包含复杂标点，尝试清洗后重试一次
      if ((!results || !results.length) && /["'+\\-]/i.test(cleanQuery)) {
        const simplified = cleanQuery.replace(/["'+\\-]/g, ' ').replace(/\s+/g, ' ').trim();
        if (simplified && simplified !== cleanQuery) {
          try {
            results = await doFetchDuckDuckGo(simplified, maxCount, controller.signal);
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
 * 免费网页抓取（内置 5 分钟 TTL 缓存）
 * @param {string} targetUrl
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function fetchWebContent(targetUrl, signal) {
  if (!targetUrl || typeof targetUrl !== 'string' || !targetUrl.trim()) {
    const err = new Error('url is required');
    err.status = 400;
    throw err;
  }
  const cleanUrl = targetUrl.trim();

  // 缓存命中检查（delete + set 刷新为最新 LRU）
  const cached = FETCH_CACHE.get(cleanUrl);
  if (cached) {
    if (Date.now() < cached.expiresAt) {
      FETCH_CACHE.delete(cleanUrl);
      FETCH_CACHE.set(cleanUrl, cached);
      return cached.content;
    }
    FETCH_CACHE.delete(cleanUrl);
  }

  const { bytes } = await fetchPublicBytes(cleanUrl, { signal, accept: 'text/html,text/plain' });
  const html = bytes.toString('utf8');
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
    expiresAt: Date.now() + FETCH_CACHE_TTL,
  });
  while (FETCH_CACHE.size > MAX_FETCH_CACHE) {
    FETCH_CACHE.delete(FETCH_CACHE.keys().next().value);
  }

  return content;
}
