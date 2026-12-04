/**
 * mcp-tools.mjs —— MCP Streamable HTTP 客户端与工具宿主
 *
 * 核心功能：
 *   1. JSON-RPC 2.0 over HTTP POST，兼容 application/json 与 text/event-stream(SSE) 两种响应体，
 *      SSE 侧按行解析 data: {...}，只取与本次请求 id 匹配的 JSON-RPC 消息（跳过进度通知等干扰消息）
 *   2. 握手流程 initialize -> notifications/initialized(无 id) -> tools/list；
 *      若响应头带回 Mcp-Session-Id 则后续请求全部携带（每个 server 独立保存）
 *   3. tools/list 结果按 server 分别缓存（cacheTtlMs，默认 60s），支撑 declarations/has/resolve 的同步查询
 *   4. tools/call 拼接 result.content 中所有 type==='text' 的文本；超过 20000 字符截断并标注（无文本时退回 JSON，同样截断）；
 *      isError 为 true 时以 "ERROR: " 前缀返回而不是抛异常
 *   5. 每个 HTTP 请求用 AbortController + timeoutMs 超时；拉取失败只 console.warn 一次，绝不抛给调用方
 *   6. stdio 子进程生命周期：启动失败（error / 握手前退出）指数退避（1s 起、上限 60s），
 *      退避期内的请求直接失败；空闲超过 idleMs（MCP_IDLE_MS，默认 30 分钟）回收子进程，下次请求自动重启
 */
import { setTimeout as rawSetTimeout } from 'node:timers';
import { spawn } from 'node:child_process';

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_NAME = 'magpie-claude-free-web';
const CLIENT_VERSION = '1.0';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_CACHE_TTL_MS = 60000;
const MAX_INLINE_RESULT = 20000;
const MAX_BUFFER_CHARS = 8 * 1024 * 1024; // SSE 与 stdio 单次缓冲上限（8MB），防止异常流导致 OOM
const MAX_TOOLS_PAGES = 20;               // tools/list 游标分页最大页数上限
const DEFAULT_IDLE_MS = 30 * 60 * 1000; // stdio 子进程空闲回收阈值；环境变量 MCP_IDLE_MS 可覆盖，0 表示关闭
const DEFAULT_IDLE_SWEEP_MS = 60_000;   // 空闲检查间隔
const RESTART_BACKOFF_BASE_MS = 1000;   // 启动失败后的退避起点，每次失败翻倍
const RESTART_BACKOFF_MAX_MS = 60_000;
const TERMINATE_GRACE_MS = 2000;        // 先关 stdin 让服务自行退出，超时仍存活再强杀

// stdio 子进程仅透传必要基础 OS/运行环境，过滤 LOCAL_API_KEY / CREDENTIAL_SECRET / DATA_ENCRYPTION_KEY / GATEWAY_INSTANCE 等网关敏感变量
const SAFE_BASE_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'USERNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TMP', 'TEMP', 'TZ',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
  'WINDIR', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
]);

/**
 * 解析非负整数配置；NaN / 负数回退默认值
 * @param {*} value
 * @param {number} fallback
 * @returns {number}
 */
function nonNegInt(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * 工具结果超长时截断并在末尾标注（标注本身计入上限，结果总长不超过 max）
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function truncateResult(text, max = MAX_INLINE_RESULT) {
  if (text.length <= max) return text;
  const marker = `…[truncated ${text.length - max} chars]`;
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}

/**
 * 将名称中的非 [A-Za-z0-9_] 字符替换为下划线（工具名前缀用）
 * @param {string} label
 * @returns {string}
 */
function sanitizeLabel(label) {
  const text = String(label == null ? '' : label).trim();
  return text.replace(/[^A-Za-z0-9_]/g, '_');
}

/**
 * 是否为普通对象（排除 null 与数组）
 * @param {*} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 宽松 JSON 解析，失败返回 null
 * @param {string} text
 * @returns {*}
 */
function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * 截断过长文本，便于写入错误信息
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function shorten(text, max = 200) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * JSON.stringify 的安全版本（循环引用/undefined 兜底）
 * @param {*} value
 * @returns {string}
 */
function safeStringify(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

/**
 * 归一化 tools/list 返回的工具条目，inputSchema 缺失时降级为空对象 schema
 * @param {*} raw
 * @returns {{ name: string, description: string, inputSchema: object } | null}
 */
function normalizeTool(raw) {
  if (!isPlainObject(raw) || typeof raw.name !== 'string' || !raw.name) return null;
  return {
    name: raw.name,
    description: typeof raw.description === 'string' ? raw.description : '',
    inputSchema: isPlainObject(raw.inputSchema) ? raw.inputSchema : { type: 'object', properties: {} },
  };
}

/**
 * 从单条/批量 JSON-RPC 载荷中挑选本次请求对应的消息
 * 优先匹配 id，其次接受携带 error 且 id 为空的容错消息
 * @param {*} payload
 * @param {number|string} id
 * @returns {object|null}
 */
function pickMessage(payload, id) {
  const list = Array.isArray(payload) ? payload : [payload];
  let fallback = null;
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    if (!('result' in item) && !('error' in item)) continue;
    if (item.id === id) return item;
    if (item.id == null && item.error) fallback = item;
  }
  return fallback;
}

/**
 * 处理一个 SSE 事件的 data 行集合，返回匹配 id 的消息
 * @param {string[]} dataLines
 * @param {number|string} id
 * @returns {object|null}
 */
function handleSseEvent(dataLines, id) {
  if (!dataLines.length) return null;
  // 常规情况：一个事件一条 data，整段就是合法 JSON
  const joined = tryParseJson(dataLines.join('\n'));
  if (joined != null) {
    const matched = pickMessage(joined, id);
    if (matched) return matched;
  }
  // 兜底：服务端把多条消息塞进同一个事件的多个 data 行
  for (const line of dataLines) {
    const parsed = tryParseJson(line);
    if (parsed == null) continue;
    const matched = pickMessage(parsed, id);
    if (matched) return matched;
  }
  return null;
}

/**
 * 解析完整的 SSE 文本（非流式兜底路径）
 * @param {string} text
 * @param {number|string} id
 * @returns {object|null}
 */
function parseSseText(text, id) {
  const lines = String(text).split(/\r\n|\n|\r/);
  let dataLines = [];
  let matched = null;
  for (const line of lines) {
    if (line === '') {
      matched = matched || handleSseEvent(dataLines, id);
      dataLines = [];
      if (matched) return matched;
      continue;
    }
    if (line.startsWith(':')) continue; // 注释/心跳
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    if (field !== 'data') continue;
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    dataLines.push(value);
  }
  return matched || handleSseEvent(dataLines, id);
}

/**
 * 创建 MCP 工具宿主
 * @param {{ servers?: Array<{ label: string, url: string, headers?: object }>, timeoutMs?: number, cacheTtlMs?: number, idleMs?: number, sweepMs?: number }} [options]
 *   idleMs：stdio 子进程空闲多久后回收（缺省读环境变量 MCP_IDLE_MS，再缺省 30 分钟；0 = 不回收）
 *   sweepMs：空闲检查间隔（缺省 60s）
 * @returns {{
 *   listTools: () => Promise<Array<{ server: string, name: string, description: string, inputSchema: object }>>,
 *   declarations: () => Promise<Array<{ type: 'function', name: string, description: string, parameters: object }>>,
 *   has: (name: string) => boolean,
 *   resolve: (name: string) => { server: string, tool: string } | null,
 *   callTool: (server: string, tool: string, args: object, options?: { signal?: AbortSignal } | AbortSignal) => Promise<string>,
 *   close: () => void
 * }}
 */
export function createMcpToolHost({ servers = [], timeoutMs = DEFAULT_TIMEOUT_MS, cacheTtlMs = DEFAULT_CACHE_TTL_MS, idleMs, sweepMs } = {}) {
  const requestTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const cacheTtl = Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const idleLimit = idleMs !== undefined
    ? nonNegInt(idleMs, DEFAULT_IDLE_MS)
    : nonNegInt(process.env.MCP_IDLE_MS, DEFAULT_IDLE_MS);
  const idleSweep = nonNegInt(sweepMs, DEFAULT_IDLE_SWEEP_MS) || DEFAULT_IDLE_SWEEP_MS;

  // 每个 server 独立的状态：会话头、握手进度、工具缓存、在途请求
  const states = [];
  for (const item of Array.isArray(servers) ? servers : []) {
    if (!isPlainObject(item)) continue;
    const hasHttp = typeof item.url === 'string' && !!item.url;
    const hasStdio = typeof item.command === 'string' && !!item.command;
    if (!hasHttp && !hasStdio) continue;
    const label = String(item.label || item.url || item.command);
    states.push({
      label,
      namespace: sanitizeLabel(label) || 'server',
      transport: hasHttp ? 'http' : 'stdio',
      url: hasHttp ? item.url : null,
      command: hasStdio ? item.command : null,
      args: hasStdio && Array.isArray(item.args) ? item.args.map(String) : [],
      env: hasStdio && isPlainObject(item.env) ? item.env : {},
      envVars: hasStdio
        ? (Array.isArray(item.env_vars)
            ? item.env_vars.filter((v) => typeof v === 'string' && v.trim())
            : (isPlainObject(item.env_vars) ? item.env_vars : null))
        : null,
      child: null,          // stdio 子进程
      pending: new Map(),   // stdio 在途请求 id -> { resolve, reject, timer }
      lineBuffer: '',       // stdio 输出行缓冲
      lastUsedAt: 0,        // stdio 最近一次使用时间（空闲回收依据）
      idleTimer: null,      // stdio 空闲检查定时器（首次启动子进程时创建）
      killTimers: new Set(), // 强杀兜底定时器
      notBefore: 0,         // 启动失败退避：该时间戳之前不再尝试 spawn
      restartDelayMs: 0,    // 当前退避时长（握手成功后归零）
      stderrWarned: false,
      headers: isPlainObject(item.headers) ? item.headers : {},
      sessionId: null,     // Mcp-Session-Id（每个 server 独立保存）
      ready: false,        // 是否已完成 initialize + notifications/initialized
      readyPromise: null,  // 握手去重
      toolsCache: null,    // tools/list 结果缓存
      expiresAt: 0,        // 缓存过期时间戳
      loadPromise: null,   // tools/list 拉取去重
      warned: false,       // 失败告警只打一次
      controllers: new Set(), // 在途 AbortController，close() 时统一中断
    });
  }

  let closed = false;
  let nextId = 1;

  /**
   * 组装请求头：强制携带 MCP 要求的 content-type 与 accept
   * @param {object} state
   * @returns {object}
   */
  function buildHeaders(state) {
    const headers = {
      ...state.headers,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    if (state.sessionId) headers['mcp-session-id'] = state.sessionId;
    return headers;
  }

  /**
   * 构造带 server/method 上下文的错误
   * @param {object} state
   * @param {string} method
   * @param {string} message
   * @param {Error} [cause]
   * @returns {Error}
   */
  function wrapError(state, method, message, cause) {
    const error = new Error(`MCP ${state.label} ${method} 失败：${message}`);
    error.server = state.label;
    error.method = method;
    if (cause) error.cause = cause;
    return error;
  }

  function makeCancelledError(state, method, signal, cause) {
    const fallbackCause = cause || (signal?.reason instanceof Error ? signal.reason : undefined);
    const err = wrapError(state, method, '请求已取消', fallbackCause);
    err.name = 'AbortError';
    return err;
  }

  function waitWithSignal(promise, state, method, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(makeCancelledError(state, method, signal));
    if (typeof signal.addEventListener !== 'function') return promise;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(makeCancelledError(state, method, signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  /**
   * 构造隔离后的 stdio 子进程环境变量：只继承安全基础 OS 环境，再叠加显式 env_vars / env
   * @param {object} state
   * @returns {object}
   */
  function buildChildEnv(state) {
    const env = {};
    const isWin = process.platform === 'win32';
    const setCaseAware = (target, key, val) => {
      if (val == null) return;
      if (isWin) {
        const upper = key.toUpperCase();
        for (const existing of Object.keys(target)) {
          if (existing.toUpperCase() === upper && existing !== key) {
            delete target[existing];
          }
        }
      }
      target[key] = String(val);
    };

    for (const [key, val] of Object.entries(process.env)) {
      if (val !== undefined && SAFE_BASE_ENV_KEYS.has(key.toUpperCase())) {
        env[key] = val;
      }
    }
    if (Array.isArray(state.envVars)) {
      for (const name of state.envVars) {
        const val = process.env[name];
        if (val !== undefined) setCaseAware(env, name, val);
      }
    } else if (isPlainObject(state.envVars)) {
      for (const [k, v] of Object.entries(state.envVars)) {
        setCaseAware(env, k, v);
      }
    }
    if (isPlainObject(state.env)) {
      for (const [k, v] of Object.entries(state.env)) {
        setCaseAware(env, k, v);
      }
    }
    return env;
  }

  /**
   * 读取并丢弃响应体（通知类请求用）
   * @param {Response} res
   */
  async function drainBody(res) {
    try {
      await res.text();
    } catch {
      /* 通知无需结果，读取失败可忽略 */
    }
  }

  /**
   * 流式读取 SSE 响应，拿到匹配 id 的消息后立即中断读取，避免服务端不关流时挂死
   * @param {Response} res
   * @param {number} id
   * @param {object} state
   * @param {string} method
   * @returns {Promise<object>}
   */
  async function readSseMessage(res, id, state, method) {
    const reader = res.body?.getReader?.();
    if (!reader) throw wrapError(state, method, 'SSE 响应没有可读的响应体');
    const decoder = new TextDecoder();
    let buffer = '';
    let message = null;
    let dataLines = [];
    let eventChars = 0;

    // 处理一行 SSE 文本；返回匹配到的消息或 null
    const consumeLine = (line) => {
      if (line === '') {
        const matched = handleSseEvent(dataLines, id);
        dataLines = [];
        eventChars = 0;
        return matched;
      }
      if (line.startsWith(':')) return null; // 注释/心跳
      const idx = line.indexOf(':');
      const field = idx === -1 ? line : line.slice(0, idx);
      if (field !== 'data') return null;
      let value = idx === -1 ? '' : line.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      eventChars += value.length;
      if (eventChars + buffer.length > MAX_BUFFER_CHARS) {
        throw wrapError(state, method, 'SSE 响应缓冲超过上限（8MB）');
      }
      dataLines.push(value);
      return null;
    };

    try {
      while (!message) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.length + eventChars > MAX_BUFFER_CHARS) {
            throw wrapError(state, method, 'SSE 响应缓冲超过上限（8MB）');
          }
          if (buffer.length) {
            for (const line of buffer.split(/\r\n|\n|\r/)) {
              message = message || consumeLine(line);
            }
          }
          // 末尾事件可能缺少空行分隔
          message = message || handleSseEvent(dataLines, id);
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length + eventChars > MAX_BUFFER_CHARS) {
          throw wrapError(state, method, 'SSE 响应缓冲超过上限（8MB）');
        }
        const segments = buffer.split(/\r\n|\n|\r/);
        buffer = segments.pop() ?? '';
        for (const line of segments) {
          message = message || consumeLine(line);
          if (message) break;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* 已结束的流取消失败可忽略 */
      }
    }
    if (!message) throw wrapError(state, method, 'SSE 流结束但未收到匹配本次请求的结果');
    return message;
  }

  /**
   * 按 content-type 读取响应并取出匹配本次 id 的 JSON-RPC 消息
   * @param {Response} res
   * @param {number} id
   * @param {object} state
   * @param {string} method
   * @returns {Promise<object>}
   */
  async function readResponseMessage(res, id, state, method) {
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return readSseMessage(res, id, state, method);
    }

    const text = await res.text();
    if (!res.ok) {
      const parsed = tryParseJson(text);
      const matched = parsed != null ? pickMessage(parsed, id) : null;
      if (matched) return matched;
      throw wrapError(state, method, `HTTP ${res.status} ${shorten(text, 200)}`.trim());
    }

    const parsed = tryParseJson(text);
    if (parsed != null) {
      const matched = pickMessage(parsed, id);
      if (matched) return matched;
      throw wrapError(state, method, '响应中没有匹配本次请求的 JSON-RPC 结果');
    }
    // 服务端未声明 SSE content-type 时，按 SSE 文本兜底解析
    const fromSse = parseSseText(text, id);
    if (fromSse) return fromSse;
    throw wrapError(state, method, `无法解析的响应：${shorten(text, 200)}`);
  }

  /**
   * 发送一次 JSON-RPC 请求/通知
   * @param {object} state
   * @param {string} method
   * @param {object} params
   * @param {{ notification?: boolean }} [options]
   * @returns {Promise<*>} result（通知返回 null）
   */
  /**
   * 启动（或复用）stdio MCP 子进程，按行解析 JSON-RPC 消息
   * @param {object} state
   * @returns {import('node:child_process').ChildProcess}
   */
  function spawnChild(state) {
    if (state.child) return state.child;
    const child = spawn(state.command, state.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildChildEnv(state),
    });
    state.child = child;
    state.lineBuffer = '';

    const failPending = (reason) => {
      for (const [, p] of state.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.cleanup?.();
        p.reject(wrapError(state, p.method || 'stdio', reason));
      }
      state.pending.clear();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      state.lineBuffer += chunk;
      if (state.lineBuffer.length > MAX_BUFFER_CHARS) {
        state.lineBuffer = '';
        failPending('stdio 输出行缓冲超过上限（8MB）');
        detachChild(state);
        terminateChild(state, child);
        return;
      }
      let nl;
      while ((nl = state.lineBuffer.indexOf('\n')) >= 0) {
        const line = state.lineBuffer.slice(0, nl).trim();
        state.lineBuffer = state.lineBuffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && msg.id != null && state.pending.has(msg.id)) {
          const p = state.pending.get(msg.id);
          state.pending.delete(msg.id);
          if (p.timer) clearTimeout(p.timer);
          p.cleanup?.();
          if (msg.error) p.reject(wrapError(state, p.method || 'stdio', msg.error.message || 'JSON-RPC 错误'));
          else p.resolve(msg.result);
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      const text = String(d).trim();
      if (text && !state.stderrWarned) {
        state.stderrWarned = true;
        console.warn('[mcp] ' + state.label + ' stderr: ' + text.slice(0, 200));
      }
    });

    // 子进程不在了：重置状态并拒绝该 server 的全部在途请求。只处理"当前子进程"——
    // 已被替换 / 已被回收的旧进程迟到的 exit / error，不得清掉新进程的状态或在途请求
    const onGone = (reason, failedToStart) => {
      if (state.child !== child) return;
      // 启动失败 / 握手前就退出：否则每个请求都会再 spawn 一次，用指数退避压住重试频率
      if (failedToStart || !state.ready) {
        state.restartDelayMs = state.restartDelayMs > 0
          ? Math.min(state.restartDelayMs * 2, RESTART_BACKOFF_MAX_MS)
          : RESTART_BACKOFF_BASE_MS;
        state.notBefore = Date.now() + state.restartDelayMs;
      }
      detachChild(state);
      failPending(reason);
    };
    child.on('exit', (code) => onGone('进程退出（code=' + code + '）', false));
    child.on('error', (e) => onGone(e?.message || '子进程启动失败', true));
    // 写入只做了同步 try/catch；EPIPE 等异步错误必须有人接住，否则会以未捕获异常打挂整个网关
    child.stdin.on('error', (e) => {
      if (state.child === child) failPending(e?.message || '写入子进程失败');
    });
    if (idleLimit > 0 && !state.idleTimer) {
      state.idleTimer = setInterval(() => reapIdleChild(state), idleSweep);
      if (typeof state.idleTimer.unref === 'function') state.idleTimer.unref();
    }
    return child;
  }

  /**
   * 摘下子进程引用并作废握手与工具缓存。结束子进程前先调用，
   * 这样它随后的 exit 事件会被 onGone 的引用比对挡掉，不会误伤之后新起的子进程
   * @param {object} state
   */
  function detachChild(state) {
    state.child = null;
    state.ready = false;
    state.toolsCache = null;
    state.expiresAt = 0;
    state.lineBuffer = '';
  }

  /**
   * 结束子进程：先关 stdin（EOF）让服务自行退出，宽限期后仍存活才强杀。
   * uvx / pip 启动器这类"启动器 → 真正服务"的进程链会随 EOF 整链退出；
   * 直接 kill 只杀掉启动器，会把真正的服务进程留成孤儿
   * @param {object} state
   * @param {import('node:child_process').ChildProcess} child
   */
  function terminateChild(state, child) {
    try { child.stdin?.end(); } catch { /* ignore */ }
    const forceKill = rawSetTimeout(() => {
      state.killTimers.delete(forceKill);
      try { child.kill(); } catch { /* ignore */ }
    }, TERMINATE_GRACE_MS);
    if (typeof forceKill.unref === 'function') forceKill.unref();
    state.killTimers.add(forceKill);
    child.once('exit', () => {
      clearTimeout(forceKill);
      state.killTimers.delete(forceKill);
    });
  }

  /**
   * 空闲回收：无在途请求且超过 idleLimit 未使用，则结束子进程，下次请求自动重启
   * @param {object} state
   */
  function reapIdleChild(state) {
    const child = state.child;
    if (closed || !child || state.pending.size > 0 || Date.now() - state.lastUsedAt < idleLimit) return;
    detachChild(state);
    terminateChild(state, child);
  }

  /**
   * stdio 请求：写一行 JSON-RPC，等 stdout 上同 id 的响应
   */
  function stdioRequest(state, payload, method, id, notification, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(makeCancelledError(state, method, signal));
      }
      if (Date.now() < state.notBefore) {
        const waitSec = Math.ceil((state.notBefore - Date.now()) / 1000);
        return reject(wrapError(state, method, `子进程启动失败，退避中（约 ${waitSec}s 后才会重试启动）`));
      }
      let child;
      try { child = spawnChild(state); } catch (e) {
        return reject(wrapError(state, method, e?.message || '子进程启动失败', e));
      }
      if (notification) {
        try { child.stdin.write(JSON.stringify(payload) + '\n'); } catch { /* 通知失败可忽略 */ }
        return resolve(null);
      }
      let onAbort = null;
      const cleanup = () => {
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const timer = rawSetTimeout(() => {
        state.pending.delete(id);
        cleanup();
        reject(wrapError(state, method, '请求超时（' + requestTimeout + 'ms）'));
      }, requestTimeout);
      if (typeof timer.unref === 'function') timer.unref();
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          state.pending.delete(id);
          clearTimeout(timer);
          cleanup();
          reject(makeCancelledError(state, method, signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      state.pending.set(id, { resolve, reject, timer, method, cleanup });
      try {
        child.stdin.write(JSON.stringify(payload) + '\n');
      } catch (e) {
        state.pending.delete(id);
        if (timer) clearTimeout(timer);
        cleanup();
        reject(wrapError(state, method, e?.message || '写入子进程失败', e));
      }
    });
  }

  async function request(state, method, params, { notification = false, signal } = {}) {
    if (closed) throw wrapError(state, method, '工具宿主已关闭');
    if (signal?.aborted) throw makeCancelledError(state, method, signal);
    const id = notification ? undefined : nextId++;
    const payload = notification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params };

    if (state.transport === 'stdio') {
      if (closed) throw wrapError(state, method, '工具宿主已关闭');
      state.lastUsedAt = Date.now();
      return await stdioRequest(state, payload, method, id, notification, signal);
    }

    const controller = new AbortController();
    let timedOut = false;
    let userAborted = false;
    let onAbort = null;
    const timer = rawSetTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, requestTimeout);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => {
        userAborted = true;
        try { controller.abort(); } catch { /* ignore */ }
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    state.controllers.add(controller);

    try {
      let res;
      try {
        res = await fetch(state.url, {
          method: 'POST',
          headers: buildHeaders(state),
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (err) {
        if (userAborted || signal?.aborted) {
          throw makeCancelledError(state, method, signal, err);
        }
        const reason = (timedOut || err?.name === 'AbortError')
          ? `请求超时（${requestTimeout}ms）`
          : err?.message || '网络请求失败';
        throw wrapError(state, method, reason, err);
      }

      // 若已携带过 mcp-session-id 且服务端返回 404/400（会话失效/过期），重置握手与会话状态以允许下次自动重握手
      const hadSessionId = Boolean(state.sessionId);
      if (!res.ok && hadSessionId && (res.status === 404 || res.status === 400)) {
        state.ready = false;
        state.sessionId = '';
      } else {
        // 会话头一旦下发就必须在后续请求中回传（每个 server 独立保存）
        const sessionId = res.headers.get('mcp-session-id');
        if (sessionId) state.sessionId = sessionId;
      }

      if (notification) {
        await drainBody(res);
        return null;
      }

      let message;
      try {
        message = await readResponseMessage(res, id, state, method);
      } catch (err) {
        if (userAborted || signal?.aborted) {
          throw makeCancelledError(state, method, signal, err);
        }
        if (timedOut) {
          throw wrapError(state, method, `请求超时（${requestTimeout}ms）`, err);
        }
        throw err;
      }
      if (message.error) {
        const code = message.error.code != null ? `[${message.error.code}] ` : '';
        throw wrapError(state, method, `${code}${message.error.message || 'JSON-RPC 错误'}`);
      }
      return message.result;
    } finally {
      clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      state.controllers.delete(controller);
    }
  }

  /**
   * 确保已完成握手（并发调用共享同一个 Promise）
   * @param {object} state
   * @returns {Promise<void>}
   */
  async function ensureReady(state) {
    if (state.ready) return;
    if (!state.readyPromise) {
      state.readyPromise = (async () => {
        await request(state, 'initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
        });
        // 通知消息不带 id
        await request(state, 'notifications/initialized', {}, { notification: true });
        state.ready = true;
        state.restartDelayMs = 0;
      })().finally(() => {
        state.readyPromise = null;
      });
    }
    return state.readyPromise;
  }

  /**
   * 真正拉取 tools/list 并写入缓存
   * @param {object} state
   * @returns {Promise<Array<{ name: string, description: string, inputSchema: object }>>}
   */
  async function loadTools(state) {
    await ensureReady(state);
    const tools = [];
    const seenCursors = new Set();
    let cursor = null;
    for (let page = 0; page < MAX_TOOLS_PAGES; page += 1) {
      const params = cursor ? { cursor } : {};
      const result = await request(state, 'tools/list', params);
      const raw = Array.isArray(result?.tools) ? result.tools : [];
      for (const item of raw) {
        const normalized = normalizeTool(item);
        if (normalized) tools.push(normalized);
      }
      const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    state.toolsCache = tools;
    state.expiresAt = Date.now() + cacheTtl;
    state.warned = false;
    return tools;
  }

  /**
   * 读取（必要时拉取）某个 server 的工具列表；任何异常都被吞掉并返回空数组
   * @param {object} state
   * @returns {Promise<Array<{ name: string, description: string, inputSchema: object }>>}
   */
  async function getServerTools(state) {
    // 工具缓存有效时不会真正发 MCP 请求，这里也算一次"使用"，否则持续有流量时子进程仍会被判为空闲
    if (state.transport === 'stdio' && state.child) state.lastUsedAt = Date.now();
    if (state.toolsCache && Date.now() < state.expiresAt) return state.toolsCache;
    try {
      if (!state.loadPromise) {
        state.loadPromise = loadTools(state).finally(() => {
          state.loadPromise = null;
        });
      }
      return await state.loadPromise;
    } catch (err) {
      if (!state.warned) {
        state.warned = true;
        console.warn(`[mcp] ${state.label} 工具列表获取失败，本次跳过：${err?.message || err}`);
      }
      return [];
    }
  }

  /**
   * 汇总所有 server 的工具（单个 server 失败不影响其余）
   * @returns {Promise<Array<{ server: string, name: string, description: string, inputSchema: object }>>}
   */
  async function listTools() {
    const results = await Promise.allSettled(states.map((state) => getServerTools(state)));
    const tools = [];
    for (let i = 0; i < states.length; i += 1) {
      const settled = results[i];
      const items = settled.status === 'fulfilled' ? settled.value : [];
      for (const item of items) {
        tools.push({
          server: states[i].label,
          name: item.name,
          description: item.description,
          inputSchema: item.inputSchema,
        });
      }
    }
    return tools;
  }

  /**
   * 生成 OpenAI function calling 形式的工具声明，名称规则 mcp__<label>__<tool>
   * @returns {Promise<Array<{ type: 'function', name: string, description: string, parameters: object }>>}
   */
  async function declarations() {
    const tools = await listTools();
    return tools.map((tool) => {
      const state = states.find((item) => item.label === tool.server);
      const namespace = state ? state.namespace : sanitizeLabel(tool.server);
      return {
        type: 'function',
        name: `mcp__${namespace}__${tool.name}`,
        description: tool.description,
        parameters: isPlainObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
      };
    });
  }

  /**
   * 把声明名解析回 { server, tool }，仅基于已缓存数据（同步）
   * @param {string} name
   * @returns {{ server: string, tool: string } | null}
   */
  function resolve(name) {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
    for (const state of states) {
      const prefix = `mcp__${state.namespace}__`;
      if (!name.startsWith(prefix)) continue;
      const toolName = name.slice(prefix.length);
      if (!toolName) continue;
      const cached = state.toolsCache;
      if (!cached) continue;
      if (cached.some((item) => item.name === toolName)) return { server: state.label, tool: toolName };
    }
    return null;
  }

  /**
   * 该声明名是否已存在（基于缓存）
   * @param {string} name
   * @returns {boolean}
   */
  function has(name) {
    return resolve(name) !== null;
  }

  /**
   * 调用指定 server 的工具，返回可读文本
   * @param {string} server
   * @param {string} tool
   * @param {object} args
   * @param {{ signal?: AbortSignal } | AbortSignal} [options]
   * @returns {Promise<string>}
   */
  async function callTool(server, tool, args = {}, options = {}) {
    const state = states.find((item) => item.label === server) || null;
    if (!state) throw new Error(`未配置的 MCP server：${server}`);
    const signal = options instanceof AbortSignal ? options : options?.signal;
    if (signal?.aborted) throw makeCancelledError(state, 'tools/call', signal);
    await waitWithSignal(ensureReady(state), state, 'tools/call', signal);
    const result = await request(state, 'tools/call', {
      name: tool,
      arguments: isPlainObject(args) ? args : {},
    }, { signal });

    // 拼接所有文本块；超长结果截断（JSON 兜底路径同样处理）
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .filter((item) => isPlainObject(item) && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('');

    const body = truncateResult(text || safeStringify(result ?? null));
    return result?.isError === true ? `ERROR: ${body}` : body;
  }

  /**
   * 关闭宿主（幂等）：中断在途请求、结束子进程并清理定时器，清空会话与缓存
   */
  function close() {
    if (closed) return;
    closed = true;
    for (const state of states) {
      if (state.idleTimer) {
        clearInterval(state.idleTimer);
        state.idleTimer = null;
      }
      const child = state.child;
      if (child) {
        detachChild(state);
        terminateChild(state, child);
      }
      for (const [, p] of state.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.cleanup?.();
        try { p.reject(wrapError(state, p.method || 'stdio', '宿主已关闭')); } catch { /* ignore */ }
      }
      state.pending.clear();
      for (const controller of state.controllers) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      state.controllers.clear();
      state.sessionId = null;
      state.ready = false;
      state.readyPromise = null;
      state.toolsCache = null;
      state.expiresAt = 0;
      state.loadPromise = null;
      state.warned = false;
      state.notBefore = 0;
      state.restartDelayMs = 0;
    }
  }

  return { listTools, declarations, has, resolve, callTool, close };
}

export default createMcpToolHost;
