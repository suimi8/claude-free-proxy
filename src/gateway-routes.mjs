/**
 * gateway-routes.mjs —— 轻量路由分发与控制器模块
 *
 * 将 API 网关核心请求生命周期彻底解耦为高内聚的领域控制器：
 *   - handleInference: 推理端点 (/v1/chat/completions, /v1/messages, /v1/responses, /v1/models, /v1/messages/count_tokens)
 *   - handleAdmin: 管理端点 (/v1/accounts*, /v1/keys*, /v1/pool*, /v1/cfverify*, /v1/kyc*)
 *   - handleLogs: 审计与用量端点 (/v1/usage*, /v1/operations*)
 *   - handleTools: 外部搜索与抓取端点 (/v1/tools/search, /v1/tools/fetch)
 *   - handleStatic: 探活、版本与静态 WebUI (/readyz, /healthz, /v1/version*, /)
 *   - dispatchRequest: 统一路由派发入口
 */
import http from 'node:http';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { extractPseudoToolCalls, findToolCallTrigger, isInsideCodeFence } from './pseudo-tools.mjs';
import { classify, webHeaders } from './claude-web-client.mjs';
import { DEFAULT_BASE, DEFAULT_UA } from './accounts.mjs';
import { wrapRunWithHostedTools } from './tool-loop.mjs';
import { safeWrite } from './chat-protocol.mjs';
import { getResponse } from './responses-api.mjs';
import { isLoopbackIp, validateHost } from './http-auth.mjs';
import { createFailureLimiter } from './rate-limit.mjs';
import { recordUpstreamRateLimit, retryAfterSeconds, upstreamBackoffFor } from './upstream-backoff.mjs';
import { probeQuota } from './quota-probe.mjs';
import { applySharedProxyConfig, normalizeProxyConfig, resolveProxyDetails, redactProxyUrl } from './network-optimizer.mjs';

function effectiveProxySummary() {
  const info = resolveProxyDetails();
  return {
    mode: info.mode,
    source: info.source,
    url: typeof info.url === 'string' ? redactProxyUrl(info.url) : '',
    label: info.label,
    bypass_warning: !!info.bypass_warning,
  };
}

// 请求体大小分级：推理路由保持 readBody 默认的 64MB（图片 base64 需要）；管理/工具路由收紧
const ADMIN_BODY_LIMIT = 1 * 1024 * 1024;        // 普通管理路由与 tools 路由
const ADMIN_IMPORT_BODY_LIMIT = 8 * 1024 * 1024;  // batch-import / accounts POST（批量凭据文本）

// 认证失败限速：1 分钟内同一 IP 失败 10 次 → 封禁 5 分钟（回环地址豁免）
const AUTH_FAIL_LIMITER = createFailureLimiter({ windowMs: 60_000, max: 10, blockMs: 300_000 });

// WebUI 含大量内联 script/style，故 script/style 保留 'unsafe-inline'
const CSP_HEADER = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

export const COMPLETION_APIS = new Map([
  ['/v1/chat/completions', 'chat.completions'],
  ['/v1/messages', 'messages'],
  ['/v1/responses', 'responses'],
]);

export const MESSAGES_POST_ALIASES = new Map([
  ['/v1/v1/messages', '/v1/messages'],
  ['/v1/v1/messages/count_tokens', '/v1/messages/count_tokens'],
]);

export const INFERENCE_ROUTES = new Set([
  ...COMPLETION_APIS.keys(),
  '/v1/models',
  '/v1/messages/count_tokens',
  '/v1/tools/search', '/tools/search', '/v1/search', '/search',
  '/v1/tools/fetch', '/tools/fetch', '/v1/fetch', '/fetch',
]);

const RESPONSES_ITEM_RE = /^\/v1\/responses\/[^/]+$/;

function isResponsesItemRequest(req, pathname) {
  return req.method === 'GET' && RESPONSES_ITEM_RE.test(pathname);
}

function defaultErrorStatus(e) {
  if (!e) return 500;
  if (e.name === 'AbortError') return 499;
  return e.status >= 400 && e.status < 600 ? e.status : 500;
}

/**
 * 归纳 429 限流原因，区分边缘限流、配额耗尽、并发限流与全局退避，供日志与管理提示使用。
 */
function describe429(err, isInference = false) {
  const msg = String(err?.message || '');
  if (err?.code === 'UPSTREAM_RATE_BACKOFF') {
    return {
      category: 'global_backoff',
      label: '全局退避',
      hint: '上游处于全局 429 退避期，请按 Retry-After 等待',
    };
  }
  if (err?.kind === 'concurrency') {
    return {
      category: 'concurrency',
      label: '并发限流',
      hint: '上游并发已满，请按 Retry-After 等待',
    };
  }
  if (err?.resetsAt > Date.now()) {
    const claim = err.reason ? `（${err.reason}）` : '';
    return {
      category: 'quota_exhausted',
      label: err.reason ? `配额耗尽(${err.reason})` : '配额耗尽',
      hint: `上游配额窗口未恢复${claim}，请按 Retry-After 等待`,
    };
  }
  if (/no eligible account/i.test(msg)) {
    return {
      category: 'pool_unavailable',
      label: '无可用账号',
      // 不对外透露账号池规模与耗尽情况
      hint: isInference ? 'Service busy, please retry later' : '账号池暂无可用账号（冷却或配额耗尽中）',
    };
  }
  return {
    category: 'edge_rate_limit',
    label: '边缘限流',
    hint: '上游触发边缘限流/瞬时频控，请按 Retry-After 等待',
  };
}

/**
 * 响应 JSON 结果辅助函数
 */
export function json(res, code, obj, headers = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': b.length,
    ...headers,
  });
  res.end(b);
  return true;
}

function makeJsonSender(context) {
  const fn = context?.json || json;
  return (res, code, obj, headers) => {
    fn(res, code, obj, headers);
    return true;
  };
}

/**
 * 读取并解析请求体 JSON
 */
export async function readBody(req, limit = 64 * 1024 * 1024) {
  if (!req || typeof req[Symbol.asyncIterator] !== 'function') return {};
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > limit) throw Object.assign(new Error('payload too large'), { status: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw Object.assign(new Error('invalid JSON body'), { status: 400 });
  }
}

/**
 * 客户端断连检测
 */
export function onClientGone(res) {
  const ac = new AbortController();
  const cleanup = () => {
    if (typeof res?.off === 'function') {
      res.off('close', onClose);
      res.off('finish', onFinish);
    } else if (typeof res?.removeListener === 'function') {
      res.removeListener('close', onClose);
      res.removeListener('finish', onFinish);
    }
  };
  const onClose = () => {
    cleanup();
    if (!res.writableFinished) ac.abort();
  };
  const onFinish = () => cleanup();
  if (typeof res?.once === 'function') {
    res.once('close', onClose);
    res.once('finish', onFinish);
  } else if (typeof res?.on === 'function') {
    res.on('close', onClose);
    res.on('finish', onFinish);
  }
  ac.cleanup = cleanup;
  return ac;
}

/**
 * 账号脱敏对象生成
 */
export function maskAccount(a) {
  if (!a) return null;
  const sk = a.sessionKey || '';
  return {
    id: a.id,
    label: a.label,
    source: a.source,
    enabled: a.enabled,
    org: a.org,
    base: a.base,
    session_key: sk ? '••••' : '',
    cooldown_remaining_s: Math.max(0, Math.ceil(((a.cooldownUntil || 0) - Date.now()) / 1000)),
    ok: a.stats?.ok ?? a.ok ?? 0,
    fail: a.stats?.fail ?? a.fail ?? 0,
    last_error: a.stats?.lastError ?? a.last_error ?? '',
  };
}

/**
 * 导入凭据文本解析器：支持整段 JSON、JSONL、多字段分割（----、逗号、制表符）以及原始 sessionKey
 */
export function parseImportLines(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];

  if ((raw.startsWith('[') && raw.endsWith(']')) || (raw.startsWith('{') && raw.endsWith('}'))) {
    try {
      const parsed = JSON.parse(raw);
      const items = [];
      const extractItem = it => {
        if (!it) return;
        if (typeof it === 'string') {
          const m = /(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(it.trim());
          if (m) items.push({ sessionKey: m[1], label: '' });
        } else if (typeof it === 'object') {
          const sk = it.sessionKey || it.session_key || it.key || it.token || it.cookie || '';
          if (sk && typeof sk === 'string' && sk.includes('sk-ant-')) {
            const m = /(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(sk.trim());
            if (m) items.push({ sessionKey: m[1], label: String(it.label || it.name || it.remark || '').trim(), org: String(it.org || '').trim() });
          }
        }
      };

      if (Array.isArray(parsed)) {
        for (const item of parsed) extractItem(item);
        if (items.length) return items;
      } else if (typeof parsed === 'object') {
        const arr = parsed.accounts || parsed.keys || parsed.items || parsed.data || parsed.list;
        if (Array.isArray(arr)) {
          for (const item of arr) extractItem(item);
          if (items.length) return items;
        }
        extractItem(parsed);
        if (items.length) return items;
      }
    } catch { /* 不是合法完整 JSON，回退到按行解析 */ }
  }

  const lines = raw.split(/\r?\n/);
  const items = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line);
        const sk = obj.sessionKey || obj.session_key || obj.key || obj.token || obj.cookie || '';
        if (sk && typeof sk === 'string' && sk.includes('sk-ant-')) {
          const m = /(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(sk.trim());
          if (m) {
            items.push({ sessionKey: m[1], label: String(obj.label || obj.name || obj.remark || '').trim(), org: String(obj.org || '').trim() });
            continue;
          }
        }
      } catch {}
    }

    let sk = '';
    let label = '';
    if (line.includes('----')) {
      const parts = line.split('----').map(s => s.trim());
      const skIdx = parts.findIndex(p => p.includes('sk-ant-'));
      if (skIdx >= 0) {
        sk = (/(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(parts[skIdx]) || [])[0] || parts[skIdx];
        label = parts.find((_, i) => i !== skIdx) || '';
      }
    } else if (line.includes(',') || line.includes('\t')) {
      const parts = line.split(/[\t,]/).map(s => s.trim());
      const skIdx = parts.findIndex(p => p.includes('sk-ant-'));
      if (skIdx >= 0) {
        sk = (/(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(parts[skIdx]) || [])[0] || parts[skIdx];
        label = parts.find((_, i) => i !== skIdx) || '';
      }
    } else {
      const m = /(?:sessionKey=)?(sk-ant-sid02-[A-Za-z0-9_-]+|sk-ant-[A-Za-z0-9_-]+)/.exec(line);
      if (m) {
        sk = m[1];
        const rem = line.replace(m[0], '').replace(/^[;,=\s]+|[;,=\s]+$/g, '').trim();
        if (rem && !rem.includes('cf_clearance') && rem.length < 50) label = rem;
      }
    }
    if (sk) {
      items.push({ sessionKey: sk, label });
    }
  }
  return items;
}

/**
 * ServerContext —— 结构化服务容器
 *
 * 将散装依赖按领域严格拆分为:
 * - ctx.services: 基础设施与业务领域服务 (auth, accounts, pool, kyc, logs, updates, tools, verify)
 * - ctx.engine: 模型推理与协议引擎 (completionEngine, promptRenderer, responseAdapter, chatProtocol)
 * - ctx.config: 运行配置与环境 (keys, server, publicSettings, isLanExposed, upstream, defaultBase, defaultUa)
 */
// ---------------------------------------------------------------------------
// 托管工具（代理侧 MCP / load_skill / tool_search）接入
// ---------------------------------------------------------------------------
// 客户端请求体 -> 客户端自己声明的工具名集合（在追加托管工具之前记录）
const CLIENT_TOOL_NAMES = new WeakMap();

function clientToolNamesOf(body) {
  return (Array.isArray(body?.tools) ? body.tools : [])
    .map((t) => t?.name || t?.function?.name)
    .filter(Boolean);
}

/**
 * 按 Key 的能力开关（KEYS.hostedToolsAllowed / webFetchAllowed，由 config.mjs 提供）判定是否放行
 * - 未提供该函数（旧版 context / 测试）→ 放行
 * - 旧版 env Key（LEGACY_KEY_OBJ）在 config.json 里没有记录、无处配置开关 → 沿用升级前行为（放行）
 * - 判定抛错 → 拒绝
 */
function keyToolAllowed(keys, req, legacyKeyObj, fnName) {
  if (typeof keys?.[fnName] !== 'function') return true;
  const k = req?.apiKey;
  if (k && legacyKeyObj && k === legacyKeyObj) return true;
  try {
    return keys[fnName](k) !== false;
  } catch (e) {
    console.warn(`[auth] Key 能力判定(${fnName})异常，按拒绝处理:`, String(e?.message || e).slice(0, 200));
    return false;
  }
}

/** 当前 Key 是否允许使用托管工具 */
function hostedToolsAllowedFor(req, keys, legacyKeyObj) {
  return keyToolAllowed(keys, req, legacyKeyObj, 'hostedToolsAllowed');
}

async function attachHostedTools(hosted, body) {
  if (!hosted?.enabled || !body) return;
  // 先记录客户端声明的工具名：即便后续注入失败，代理也不能"代执行"与客户端同名的工具
  if (!CLIENT_TOOL_NAMES.has(body)) CLIENT_TOOL_NAMES.set(body, new Set(clientToolNamesOf(body)));
  try {
    const extra = await hosted.declarations();
    if (extra.length) {
      const existing = (Array.isArray(body.tools) ? body.tools : [])
        .map((t) => t?.name || t?.function?.name)
        .filter(Boolean);
      const existingSet = new Set(existing);
      const lastSeg = (n) => {
        const s = String(n || '');
        const idx = s.lastIndexOf('__');
        return (idx >= 0 ? s.slice(idx + 2) : s).toLowerCase();
      };
      const existingSegs = new Set(existing.map(lastSeg));
      // 同名或同"工具段"已由客户端声明时跳过，避免同一能力重复声明
      const kept = extra.filter((t) => !existingSet.has(t.name) && !existingSegs.has(lastSeg(t.name)));
      if (kept.length) body.tools = [...(Array.isArray(body.tools) ? body.tools : []), ...kept];
      const dropped = extra.length - kept.length;
      if (dropped > 0) console.log('[hosted] 跳过 ' + dropped + ' 个与客户端声明重复的托管工具');
    }
    const section = await hosted.promptSection();
    if (section && Array.isArray(body.messages)) {
      const sysMsg = { role: 'system', content: section };
      Object.defineProperty(sysMsg, Symbol.for('cfp.hosted_tools_section'), { value: true });
      body.messages.unshift(sysMsg);
    }
  } catch (e) {
    console.warn('[hosted] 注入托管工具失败:', String(e?.message || e).slice(0, 200));
  }
}

function resolveHostedMaxSteps() {
  const n = Number(process.env.HOSTED_MAX_STEPS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 6;
}

function wrapHostedRun(run, { hosted, body, model, g, req, ctx, runCompletionFn, audit = null, disableToolCorrection = false }) {
  try {
    // 客户端自己声明了同名工具时，该工具由客户端执行，代理不拦截
    const clientNames = CLIENT_TOOL_NAMES.get(body) || new Set(clientToolNamesOf(body));
    const allowCorrection = clientNames.size > 0 && !disableToolCorrection;
    if (!hosted?.enabled && !allowCorrection) return run;
    // 托管工具执行审计：执行前记一条 success，抛错时补记一条 failed
    const logOp = audit?.logOperation;
    const executeAudited = async (name, args, info) => {
      if (!hosted?.enabled) return null;
      if (!logOp) return hosted.execute(name, args, info);
      let detail = '';
      try { detail = JSON.stringify(args || {}).slice(0, 200); } catch { detail = String(args).slice(0, 200); }
      const base = { category: '托管工具', action: name, target: audit.keyLabel, ip: audit.ip, operator: 'hosted' };
      try {
        logOp({ ...base, status: 'success', detail });
      } catch {}
      try {
        return await hosted.execute(name, args, info);
      } catch (e) {
        try { logOp({ ...base, status: 'failed', detail: `${detail} | 失败: ${String(e?.message || e).slice(0, 160)}` }); } catch {}
        throw e;
      }
    };
    return wrapRunWithHostedTools(run, {
      body, ctx,
      maxSteps: resolveHostedMaxSteps(),
      maxCorrectionRetries: allowCorrection ? 2 : 0,
      isHosted: (name) => Boolean(hosted?.enabled && !clientNames.has(name) && hosted.isHosted(name)),
      execute: executeAudited,
      rerun: (nextBody) => runCompletionFn(nextBody, model, g.signal, req, ctx),
      warn: (msg) => console.warn(msg),
    });
  } catch {
    return run;
  }
}

/**
 * 按当前 Key 的 ACL 决定是否接入托管工具，并准备审计所需上下文
 * @returns {{hosted: object|null, audit: {logOperation: Function, ip: string, keyLabel: string}|null}}
 */
function hostedSetup(srv, req) {
  const hosted = srv?.hosted || null;
  if (!hosted?.enabled) return { hosted: null, audit: null };
  const keys = srv.config?.keys || srv.KEYS;
  if (!hostedToolsAllowedFor(req, keys, srv.services?.auth?.LEGACY_KEY_OBJ || srv.LEGACY_KEY_OBJ)) {
    console.log(`[hosted] Key ${req?.apiKey?.id || '-'} 未开通托管工具权限，本次请求不注入托管工具`);
    return { hosted: null, audit: null };
  }
  const logOperation = srv.services?.logs?.logOperation || srv.logOperation || null;
  if (typeof logOperation !== 'function') return { hosted, audit: null };
  const getReqIpFn = srv.services?.auth?.getReqIp || srv.getReqIp;
  const k = req?.apiKey;
  return {
    hosted,
    audit: {
      logOperation,
      ip: getReqIpFn ? getReqIpFn(req) : '',
      keyLabel: k?.id || k?.name || '-',
    },
  };
}

export class ServerContext {
  constructor({ services = {}, engine = {}, config = {} } = {}) {
    this.services = services;
    this.engine = engine;
    this.config = config;
    this.isServerContext = true;

    // 返回支持扁平向后兼容回退的代理容器
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);

        // 扁平回退：services
        const s = target.services;
        if (s) {
          if (prop in s) return s[prop];
          if (s.auth && prop in s.auth) return s.auth[prop];
          if (s.accounts && prop in s.accounts) return s.accounts[prop];
          if (s.logs && prop in s.logs) return s.logs[prop];
          if (s.tools && prop in s.tools) return s.tools[prop];
          if (s.verify && prop in s.verify) return s.verify[prop];
          if (s.updates && prop in s.updates) return s.updates[prop];
          if (prop === 'POOL') return s.pool || s.accounts?.pool;
          if (prop === 'USAGE') return s.logs?.USAGE;
          if (prop === 'CFVERIFY') return s.verify?.cfVerify || s.verify?.CFVERIFY;
          if (prop === 'KYC_CACHE') return s.kyc?.cache;
        }

        // 扁平回退：engine
        const e = target.engine;
        if (e) {
          if (prop in e) return e[prop];
          if (e.completionEngine && prop in e.completionEngine) {
            const val = e.completionEngine[prop];
            return typeof val === 'function' ? val.bind(e.completionEngine) : val;
          }
          if (e.chatProtocol && prop in e.chatProtocol) return e.chatProtocol[prop];
          if (e.responseAdapter && prop in e.responseAdapter) return e.responseAdapter[prop];
          if (e.promptRenderer && prop in e.promptRenderer) return e.promptRenderer[prop];
        }

        // 扁平回退：config
        const c = target.config;
        if (c) {
          if (prop in c) return c[prop];
          if (prop === 'KEYS') return c.keys;
          if (prop === 'UP') return c.upstream;
          if (prop === 'CONFIG_FILE') return c.configFile;
          if (prop === 'DEFAULT_BASE') return c.defaultBase;
          if (prop === 'DEFAULT_UA') return c.defaultUa;
          if (c.server && prop in c.server) return c.server[prop];
        }

        return undefined;
      },
    });
  }
}

/**
 * 工厂函数：创建 ServerContext 实例
 */
export function createServerContext(options = {}) {
  return new ServerContext(options);
}

/**
 * 适配器：将传入的 context 或散装 helpers 规范化为 ServerContext
 */
export function resolveServerContext(contextOrHelpers) {
  if (!contextOrHelpers) return new ServerContext();
  if (contextOrHelpers.isServerContext) return contextOrHelpers;
  if (contextOrHelpers.services && contextOrHelpers.engine && contextOrHelpers.config) {
    return new ServerContext(contextOrHelpers);
  }

  const h = contextOrHelpers;
  return new ServerContext({
    services: {
      auth: {
        authenticate: h.authenticate,
        isLoopbackReq: h.isLoopbackReq,
        getReqIp: h.getReqIp,
        safeCompareKey: h.safeCompareKey,
        validateHost: h.validateHost,
        onClientGone: h.onClientGone || onClientGone,
        LEGACY_KEY: h.LEGACY_KEY,
        LEGACY_KEY_OBJ: h.LEGACY_KEY_OBJ,
      },
      accounts: {
        pool: h.POOL,
        maskAccount: h.maskAccount || maskAccount,
        parseImportLines: h.parseImportLines || parseImportLines,
        accountTokenStats: h.accountTokenStats,
        discoverOrg: h.discoverOrg,
        checkKyc: h.checkKyc,
        probeQuota: h.probeQuota,
      },
      pool: h.POOL,
      kyc: {
        cache: h.KYC_CACHE,
        checkKyc: h.checkKyc,
        discoverOrg: h.discoverOrg,
      },
      logs: {
        USAGE: h.USAGE,
        logOperation: h.logOperation,
        queryOperations: h.queryOperations,
        getOperationStats: h.getOperationStats,
        clearOperations: h.clearOperations,
      },
      updates: h.updates,
      tools: {
        searchDuckDuckGo: h.searchDuckDuckGo,
        fetchWebContent: h.fetchWebContent,
        decodeHtmlEntities: h.decodeHtmlEntities,
      },
      verify: {
        cfVerify: h.CFVERIFY,
        cfStormActive: h.cfStormActive,
        clearChallengeEvents: h.clearChallengeEvents,
        openClaudeWebBrowser: h.openClaudeWebBrowser,
      },
    },
    engine: {
      completionEngine: {
        runCompletion: h.runCompletion,
        mapModel: h.mapModel,
        modelList: h.modelList,
        prepareContext: h.prepareContext,
        buildUpstreamBody: h.buildUpstreamBody,
        normalizeSse: h.normalizeSse,
        completionErrorStatus: h.completionErrorStatus,
        recordCompletion: h.recordCompletion,
        messageToChat: h.messageToChat,
        estimateInputTokens: h.estimateInputTokens,
      },
      promptRenderer: {
        renderPrompt: h.renderPrompt,
        textOf: h.textOf,
        pickEffort: h.pickEffort,
      },
      responseAdapter: {
        responsesToChat: h.responsesToChat,
        newRespId: h.newRespId,
        RESP_STORE: h.RESP_STORE,
        sendResponsesResult: h.sendResponsesResult,
      },
      chatProtocol: {
        newChatId: h.newChatId,
        streamToClient: h.streamToClient,
        collect: h.collect,
        ant2oaiText: h.ant2oaiText,
        heartbeat: h.heartbeat,
      },
    },
    config: {
      keys: h.KEYS,
      configFile: h.CONFIG_FILE,
      publicSettings: h.publicSettings,
      upstream: h.UP,
      defaultBase: h.DEFAULT_BASE || DEFAULT_BASE,
      defaultUa: h.DEFAULT_UA || DEFAULT_UA,
      uiHtml: h.uiHtml,
      withVersionPanel: h.withVersionPanel,
      versionAsset: h.versionAsset,
    },
  });
}

// --------------------------------------------------------------------------------
// 1. handleStatic: 探活、版本检查与静态管理页面控制器
// --------------------------------------------------------------------------------
export async function handleStatic(req, res, url, context = {}) {
  const ctx = resolveServerContext(context);
  const sendJson = makeJsonSender(ctx);
  const updates = ctx.services?.updates;
  const pool = ctx.services?.pool || ctx.POOL;
  const config = ctx.config;
  const engine = ctx.engine;

  // GET /readyz (免鉴权基础存活探针)
  if (req.method === 'GET' && url.pathname === '/readyz') {
    return sendJson(res, 200, { status: 'ready' }, {
      'x-gateway-service': 'claude-desktop-proxy',
      ...(process.env.GATEWAY_INSTANCE ? { 'x-gateway-instance': process.env.GATEWAY_INSTANCE } : {}),
    });
  }

  // GET /v1/version
  if (req.method === 'GET' && url.pathname === '/v1/version') {
    return sendJson(res, 200, updates?.status ? updates.status() : (ctx.updates?.status ? ctx.updates.status() : {}));
  }

  // 静态版本面板静态资源
  const versionAsset = updates?.versionAsset || config?.versionAsset || ctx.versionAsset;
  if (req.method === 'GET' && versionAsset && versionAsset(url.pathname, res)) {
    return true;
  }

  // WebUI 管理界面
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui' || url.pathname === '/ui/')) {
    const rawHtml = config?.server?.uiHtml ? config.server.uiHtml() : (config?.uiHtml ? config.uiHtml() : (ctx.uiHtml ? ctx.uiHtml() : null));
    const withVersionPanel = updates?.withVersionPanel || config?.withVersionPanel || ctx.withVersionPanel;
    let html = withVersionPanel ? withVersionPanel(rawHtml) : rawHtml;
    if (!html) {
      return sendJson(res, 500, { error: { message: 'webui.html 不在反代同目录，无法提供管理界面', type: 'proxy_error' } });
    }
    const b = Buffer.from(html);
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': b.length,
      'cache-control': 'no-store',
    });
    return res.end(b);
  }

  // POST /v1/version/check 与 POST /v1/version/install (需在鉴权后触发)
  if (url.pathname === '/v1/version/check' || url.pathname === '/v1/version/install') {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: { message: 'Method not allowed' } });
    }
    const checking = url.pathname.endsWith('/check');
    if (!updates) {
      return sendJson(res, 500, { error: { message: 'Update service unavailable', type: 'proxy_error' } });
    }
    const data = checking ? await updates.check() : await updates.install();
    return sendJson(res, checking ? 200 : 202, data);
  }

  // GET /healthz (需管理员权限)
  if (req.method === 'GET' && url.pathname === '/healthz') {
    const up = config?.upstream || ctx.UP || {};
    const age = up?.web_cookie_at > 0 ? Math.max(0, Math.round((Date.now() - up.web_cookie_at) / 1000)) : null;
    const st = pool?.status ? pool.status() : (ctx.POOL?.status ? ctx.POOL.status() : { eligible_now: 0, accounts: [] });
    const upBase = up?.web_base || config?.defaultBase || ctx.DEFAULT_BASE || 'https://claude.ai';
    const models = engine?.completionEngine?.modelList ? engine.completionEngine.modelList() : (ctx.modelList ? ctx.modelList() : []);
    const keys = config?.keys || ctx.KEYS;
    return sendJson(res, 200, {
      ok: st.eligible_now > 0,
      upstream: `${upBase}/api/organizations/{org}/chat_conversations/{id}/completion`,
      plan: up?.plan || 'unknown',
      cookie_age_seconds: age,
      models: models.map(m => m.id),
      local_auth: keys?.keyCount?.() > 0 ? 'on' : 'off',
      api_keys: keys?.keyCount?.() || 0,
      pool: {
        strategy: st.strategy,
        total: st.total,
        enabled: st.enabled,
        valid_pool: st.valid_pool,
        exhausted_pool: st.exhausted_pool,
        next_restore_at: st.next_restore_at,
        eligible_now: st.eligible_now,
        local_eligible_now: st.local_eligible_now,
        upstream_backoff: st.upstream_backoff,
        waiting_for_upstream: st.waiting_for_upstream,
        per_account_concurrency: st.per_account_concurrency,
        min_quota_remaining: st.min_quota_remaining,
        max_failover: st.max_failover,
        wait_timeout_ms: st.wait_timeout_ms,
        session_affinity: st.session_affinity !== false,
        prune_context: st.prune_context,
        prune_max_tool_chars: st.prune_max_tool_chars,
        prune_keep_recent_tools: st.prune_keep_recent_tools,
        max_context_tokens: st.max_context_tokens,
        default_effort: st.default_effort,
      },
      accounts: (st.accounts || []).map(a => ({
        id: a.id, label: a.label, enabled: a.enabled,
        inflight: a.inflight, capacity: a.capacity,
        cooldown_remaining_s: a.cooldown_remaining_s,
        exhausted: a.exhausted,
        exhausted_until: a.exhausted_until,
        exhausted_reason: a.exhausted_reason,
        pool: a.pool,
        available: a.available,
        unavailable_reason: a.unavailable_reason,
        ok: a.ok, fail: a.fail, last_error: a.last_error,
        quota_5h: a.quota_5h,
      })),
    });
  }

  return false;
}

// --------------------------------------------------------------------------------
// 2. handleTools: 外部搜索与抓取控制器
// --------------------------------------------------------------------------------
export async function handleTools(req, res, url, body = null, context = {}, signal = null) {
  const ctx = resolveServerContext(context);
  const sendJson = makeJsonSender(ctx);
  // tools 路由请求体只有 query / url，收紧到 1MB
  const parseBodyRaw = ctx.readBody || readBody;
  const parseBody = r => parseBodyRaw(r, ADMIN_BODY_LIMIT);
  const tools = ctx.services?.tools || ctx.tools || ctx;
  const sig = signal || ctx?.gone?.signal;
  const keys = ctx.config?.keys || ctx.KEYS;

  const isSearchPath = url.pathname === '/v1/tools/search' || url.pathname === '/tools/search'
    || url.pathname === '/v1/search' || url.pathname === '/search';
  if (isSearchPath) {
    try {
      let query = '';
      let count = 10;
      if (req.method === 'POST') {
        const b = body || await parseBody(req);
        query = b.query || b.q || b.prompt || b.ori_question || '';
        count = +(b.count || b.max_results || b.maxResults || 10);
      } else if (req.method === 'GET') {
        query = url.searchParams.get('query') || url.searchParams.get('q') || '';
        count = +(url.searchParams.get('count') || 10);
      } else {
        return sendJson(res, 405, { error: { message: 'Method Not Allowed', type: 'invalid_request_error' } });
      }

      if (!query) {
        return sendJson(res, 200, { results: [] });
      }

      const searchDuckDuckGo = tools.searchDuckDuckGo || ctx.searchDuckDuckGo;
      const results = await searchDuckDuckGo(query, Math.min(Math.max(1, count), 30), sig);
      console.log(`[web-search] 返回 ${results.length} 条搜索结果`);
      return sendJson(res, 200, { results });
    } catch (e) {
      console.error('[web-search] 搜索异常:', e.message);
      return sendJson(res, e.status || 502, { error: { message: `搜索失败: ${e.message}`, type: 'search_error' } });
    }
  }

  const isFetchPath = url.pathname === '/v1/tools/fetch' || url.pathname === '/tools/fetch'
    || url.pathname === '/v1/fetch' || url.pathname === '/fetch';
  if (isFetchPath) {
    try {
      let targetUrl = '';
      if (req.method === 'POST') {
        const b = body || await parseBody(req);
        targetUrl = b.url || '';
      } else if (req.method === 'GET') {
        targetUrl = url.searchParams.get('url') || '';
      } else {
        return sendJson(res, 405, { error: { message: 'Method Not Allowed', type: 'invalid_request_error' } });
      }

      if (!targetUrl) {
        return sendJson(res, 400, { error: { message: 'url is required', type: 'invalid_request_error' } });
      }

      // 按 Key 开关：webFetch 关闭的 Key 不允许抓取（旧版 env Key 无处配置开关，沿用旧行为放行）
      if (!keyToolAllowed(keys, req, ctx.services?.auth?.LEGACY_KEY_OBJ || ctx.LEGACY_KEY_OBJ, 'webFetchAllowed')) {
        return sendJson(res, 403, { error: { type: 'permission_error', message: 'web fetch disabled for this key' } });
      }

      // 可选域名白名单：settings.tools.allowedFetchHosts 非空时，仅允许命中条目本身或其子域
      let hosts;
      try { hosts = keys?.settings?.()?.tools?.allowedFetchHosts; } catch { hosts = undefined; }
      if (Array.isArray(hosts) && hosts.length) {
        let host = '';
        try { host = new URL(targetUrl).hostname.toLowerCase(); } catch { host = ''; }
        const list = hosts.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().toLowerCase());
        const allowed = host !== '' && list.some(x => host === x || host.endsWith('.' + x));
        if (!allowed) {
          return sendJson(res, 403, { error: { type: 'permission_error', message: 'web fetch host not allowed for this gateway' } });
        }
      }

      const fetchWebContent = tools.fetchWebContent || ctx.fetchWebContent;
      const content = await fetchWebContent(targetUrl, sig);
      return sendJson(res, 200, { content });
    } catch (e) {
      console.error('[web-fetch] 抓取异常:', e.message);
      return sendJson(res, e.status || 502, { error: { message: `抓取失败: ${e.message}`, type: 'fetch_error' } });
    }
  }

  return false;
}

// --------------------------------------------------------------------------------
// 3. handleLogs: 操作审计与用量统计控制器
// --------------------------------------------------------------------------------
export async function handleLogs(req, res, url, context = {}) {
  const ctx = resolveServerContext(context);
  const sendJson = makeJsonSender(ctx);
  const logs = ctx.services?.logs || ctx.logs || ctx;
  const auth = ctx.services?.auth || ctx.auth || ctx;
  const pool = ctx.services?.pool || ctx.POOL;

  // GET /v1/operations: 查询审计日志
  if (url.pathname === '/v1/operations' && req.method === 'GET') {
    const category = url.searchParams.get('category') || '';
    const status = url.searchParams.get('status') || '';
    const q = url.searchParams.get('q') || '';
    const limit = +(url.searchParams.get('limit') || 100);
    const offset = +(url.searchParams.get('offset') || 0);
    const result = (logs.queryOperations || ctx.queryOperations)({ category, status, query: q, limit, offset });
    const stats = (logs.getOperationStats || ctx.getOperationStats)();
    return sendJson(res, 200, { ok: true, ...result, stats });
  }

  // POST /v1/operations/clear: 清空审计日志 (本机回环，或显式开启 ALLOW_REMOTE_ADMIN=1)
  if (url.pathname === '/v1/operations/clear' && req.method === 'POST') {
    const isLoopbackReq = auth.isLoopbackReq || ctx.isLoopbackReq;
    if (isLoopbackReq && !isLoopbackReq(req) && process.env.ALLOW_REMOTE_ADMIN !== '1') {
      return sendJson(res, 403, { error: { message: '清空操作日志需本机访问（远程部署请设置 ALLOW_REMOTE_ADMIN=1）', type: 'permission_error' } });
    }
    const clearOperations = logs.clearOperations || ctx.clearOperations;
    const logOperation = logs.logOperation || ctx.logOperation;
    const getReqIp = auth.getReqIp || ctx.getReqIp;
    if (clearOperations) clearOperations();
    if (logOperation) {
      logOperation({
        category: '系统配置',
        action: '清空日志',
        target: 'operations',
        status: 'success',
        detail: '操作审计日志已被清空',
        ip: getReqIp ? getReqIp(req) : '',
      });
    }
    return sendJson(res, 200, { ok: true, message: '操作日志已清空' });
  }

  // GET /v1/usage: 用量汇总
  if (req.method === 'GET' && url.pathname === '/v1/usage') {
    const range = url.searchParams.get('range') || 'today';
    const accountId = url.searchParams.get('accountId') || '';
    const model = url.searchParams.get('model') || '';
    const USAGE = logs.USAGE || ctx.USAGE;
    const keys = ctx.config?.keys || ctx.KEYS;
    let pricePerMillionTokens = 0;
    try { pricePerMillionTokens = Number(keys?.settings?.()?.pricePerMillionTokens) || 0; } catch {}
    const s = USAGE ? USAGE.summary(range, { accountId, model, pricePerMillionTokens }) : {};
    const accounts = pool?.status ? pool.status().accounts : (ctx.POOL?.status ? ctx.POOL.status().accounts : []);
    s.accounts_all = (accounts || []).map(a => ({
      id: a.id, label: a.label, enabled: a.enabled,
      tokens_in_est: a.tokens_in_est, tokens_out_est: a.tokens_out_est,
      total_tokens_est: (a.tokens_in_est || 0) + (a.tokens_out_est || 0),
      quota_remaining: a.quota_remaining,
    }));
    // 落盘的 account_label 已打码（a***@domain），管理端接口用账号池里的真实 label 回填
    restoreAccountLabels(s.by_account, pool);
    restoreAccountLabels(s.logs, pool);
    return sendJson(res, 200, s);
  }

  // GET /v1/usage/logs: 用量流水日志
  if (req.method === 'GET' && url.pathname === '/v1/usage/logs') {
    const USAGE = logs.USAGE || ctx.USAGE;
    const rows = USAGE ? USAGE.logs({
      range: url.searchParams.get('range') || 'today',
      accountId: url.searchParams.get('accountId') || '',
      status: url.searchParams.get('status') || '',
      q: url.searchParams.get('q') || '',
      offset: +(url.searchParams.get('offset') || 0),
      limit: +(url.searchParams.get('limit') || 100),
    }) : [];
    restoreAccountLabels(rows, pool);
    return sendJson(res, 200, { logs: rows });
  }

  return false;
}

/**
 * 用账号池中的真实 label 回填用量记录里被打码的 account_label（找不到对应账号则保留原值）
 * @param {Array<{account_id?: string, account_label?: string}>} rows
 * @param {object} [pool]
 */
function restoreAccountLabels(rows, pool) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  let byId;
  try {
    const list = pool?.accounts ? pool.accounts() : [];
    if (!Array.isArray(list)) return rows;
    byId = new Map(list.filter(a => a && a.id && a.label).map(a => [a.id, a.label]));
  } catch { return rows; }
  for (const r of rows) {
    const label = r && byId.get(r.account_id);
    if (typeof label === 'string' && label) r.account_label = label;
  }
  return rows;
}

// --------------------------------------------------------------------------------
// 4. handleAdmin: 账号、密钥、池配置与过CF管理控制器
// --------------------------------------------------------------------------------
export async function handleAdmin(req, res, url, body = null, context = {}, signal = null) {
  const ctx = resolveServerContext(context);
  const sendJson = makeJsonSender(ctx);
  // 管理路由请求体分级：普通路由 1MB，批量导入 / 新增账号 8MB
  const parseBodyRaw = ctx.readBody || readBody;
  const parseBody = r => parseBodyRaw(r, ADMIN_BODY_LIMIT);
  const parseImportBody = r => parseBodyRaw(r, ADMIN_IMPORT_BODY_LIMIT);
  const BODY_ERROR = Symbol('body_error');
  const readJsonBody = async (parser) => {
    if (body != null) return body;
    try {
      const parsed = await parser(req);
      return parsed ?? {};
    } catch (e) {
      if (e?.status === 413 || e?.status === 400) {
        sendJson(res, e.status, { error: { message: e.message, type: 'invalid_request_error' } });
        return BODY_ERROR;
      }
      throw e;
    }
  };
  const sig = signal || ctx?.gone?.signal || undefined;
  const accounts = ctx.services?.accounts || ctx;
  const pool = ctx.services?.pool || accounts?.pool || ctx.POOL;
  const kyc = ctx.services?.kyc || ctx;
  const verify = ctx.services?.verify || ctx;
  const logs = ctx.services?.logs || ctx;
  const auth = ctx.services?.auth || ctx;
  const config = ctx.config || ctx;
  const toMask = accounts?.maskAccount || ctx.maskAccount || maskAccount;
  const extractSessionKey = acct => {
    if (acct?.sessionKey) return String(acct.sessionKey).trim();
    const m = /(?:^|;\s*)sessionKey=([^;\s]+)/i.exec(String(acct?.cookie || ''));
    return m ? m[1].trim() : '';
  };

  // 1. API Keys 管理路由 (/v1/keys)
  if (url.pathname === '/v1/keys' || url.pathname.startsWith('/v1/keys/')) {
    const rest = url.pathname.slice('/v1/keys'.length).replace(/^\//, '');
    const parts = rest ? rest.split('/') : [];
    const kid = parts[0] || '';
    const action = parts[1] || '';
    const keys = config.keys || ctx.KEYS;
    const publicSettingsFn = config.publicSettings || ctx.publicSettings;
    const configFile = config.configFile || ctx.CONFIG_FILE;
    const logOp = logs.logOperation || ctx.logOperation;
    const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
    const keyTarget = k => k?.id || k?.name || kid || '-';
    const logKey = (action, target, detail) => {
      if (logOp) logOp({ category: '密钥管理', action, target, status: 'success', detail, ip: reqIp, operator: 'WebUI' });
    };
    // hostedTools / webFetch 仅布尔值才透传给 KEYS，其余（缺省/非布尔）一律剔除即忽略
    const aclAttrs = b => {
      const out = { ...(b && typeof b === 'object' ? b : {}) };
      for (const f of ['hostedTools', 'webFetch']) if (typeof out[f] !== 'boolean') delete out[f];
      return out;
    };

    if (!kid && req.method === 'GET') {
      return sendJson(res, 200, {
        keys: keys.list(),
        settings: publicSettingsFn(keys.settings()),
        config_file: path.basename(configFile),
      });
    }
    if (!kid && req.method === 'POST') {
      const b = body || await parseBody(req);
      const k = keys.create(aclAttrs(b));
      logKey('创建', keyTarget(k), `名称: ${k.name || '-'}${k.role ? `, 角色: ${k.role}` : ''}${typeof b.hostedTools === 'boolean' ? `, 托管工具: ${b.hostedTools}` : ''}${typeof b.webFetch === 'boolean' ? `, 联网抓取: ${b.webFetch}` : ''}`);
      return sendJson(res, 201, { key: keys.list().find(x => x.id === k.id), secret: k.key });
    }
    if (kid && action === 'reset' && req.method === 'POST') {
      const ok = keys.resetUsage(kid);
      if (ok) logKey('重置用量', keyTarget(keys.get?.(kid), kid), '已清零该 Key 的 tokens / 请求数用量');
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    if (kid && req.method === 'PATCH') {
      const b = body || await parseBody(req);
      const k = keys.update(kid, aclAttrs(b));
      if (!k) return sendJson(res, 404, { error: { message: 'key not found', type: 'invalid_request_error' } });
      logKey('修改', keyTarget(k), `更新字段: ${Object.keys(b).join(', ')}`);
      return sendJson(res, 200, { key: keys.list().find(x => x.id === kid) });
    }
    if (kid && req.method === 'DELETE') {
      const before = keys.get?.(kid) || keys.list?.().find(x => x.id === kid);
      const ok = keys.remove(kid);
      if (ok) logKey('删除', keyTarget(before), `Key ${kid} 已删除`);
      return sendJson(res, ok ? 200 : 404, { ok });
    }
    return sendJson(res, 405, { error: { message: 'method not allowed', type: 'invalid_request_error' } });
  }

  // 2. 账号列表查询 (GET /v1/accounts)
  if (url.pathname === '/v1/accounts' && req.method === 'GET') {
    const keys = config.keys || ctx.KEYS;
    const publicSettingsFn = config.publicSettings || ctx.publicSettings;
    const st = pool.status();
    const setts = keys?.settings() || {};
    Object.assign(st, publicSettingsFn(setts));
    st.upstream_proxy_effective = effectiveProxySummary();
    st.server = keys?.serverConfig();
    const cfStorm = verify.cfStormActive || ctx.cfStormActive;
    st.cf_storm = cfStorm ? cfStorm() : { active: false };
    const cfVerify = verify.cfVerify || ctx.CFVERIFY;
    st.cf_batch = cfVerify?.activeBatch ? cfVerify.activeBatch() : null;
    try {
      const tokenStatsFn = accounts.accountTokenStats || ctx.accountTokenStats;
      const byId = tokenStatsFn ? tokenStatsFn() : new Map();
      for (const a of st.accounts) {
        const x = byId.get(a.id);
        if (!x) continue;
        a.tokens_total = x.total_tokens;
        a.tokens_in = x.input_tokens;
        a.tokens_out = x.output_tokens;
        a.tokens_cached = x.cached_tokens;
        a.tokens_new_input = x.new_input_tokens;
        a.requests_total = x.requests;
        a.tokens_source = 'usage-log';
      }
    } catch { /* 容错 */ }
    return sendJson(res, 200, st);
  }

  // 3. KYC 状态查询 (GET /v1/kyc)
  if (url.pathname === '/v1/kyc' && req.method === 'GET') {
    const wantId = url.searchParams.get('id');
    const fresh = url.searchParams.get('fresh') === '1';
    const TTL = 5 * 60 * 1000;
    let targets = pool.accounts().filter(a => a.sessionKey || a.cookie);
    if (wantId) {
      targets = targets.filter(a => a.id === wantId);
      if (!targets.length) {
        return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      }
    }
    const results = {};
    const todo = [];
    const kycCache = kyc.cache || ctx.KYC_CACHE;
    const checkKycFn = kyc.checkKyc || ctx.checkKyc;
    const webHeadersFn = ctx.webHeaders || webHeaders;
    const upBase = config.upstream?.web_base || ctx.UP?.web_base || DEFAULT_BASE;

    for (const a of targets) {
      const hit = kycCache?.get(a.id);
      if (!fresh && hit && Date.now() - hit.at < TTL) results[a.id] = hit.data;
      else todo.push(a);
    }
    let idx = 0;
    const workers = Array.from({ length: Math.min(3, todo.length) }, async () => {
      while (idx < todo.length) {
        const a = todo[idx++];
        try {
          const data = await checkKycFn({ base: a.base || upBase, headers: webHeadersFn(a) });
          kycCache?.set(a.id, { at: Date.now(), data });
          results[a.id] = data;
        } catch (e) {
          results[a.id] = { ok: false, error: { code: 'network', message: String(e?.message || e) } };
        }
      }
    });
    await Promise.all(workers);
    const logOp = logs.logOperation || ctx.logOperation;
    const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
    if (logOp) {
      logOp({
        category: '额度风控',
        action: '查询KYC',
        target: wantId ? (targets[0]?.label || wantId) : `全部账号(${targets.length})`,
        status: 'success',
        detail: `已查询 ${targets.length} 个账号 (重新探测: ${todo.length}, 缓存: ${targets.length - todo.length})`,
        ip: reqIp,
      });
    }
    return sendJson(res, 200, { results, checked: todo.length, cached: targets.length - todo.length });
  }

  // 4. 添加单账号 (POST /v1/accounts)
  if (url.pathname === '/v1/accounts' && req.method === 'POST') {
    const b = body || await parseImportBody(req);
    if (!b.sessionKey) {
      return sendJson(res, 400, { error: { message: 'sessionKey is required', type: 'invalid_request_error' } });
    }
    let org = b.org || '';
    if (!org) {
      try {
        const discoverOrgFn = accounts.discoverOrg || ctx.discoverOrg;
        const d = await discoverOrgFn(b.sessionKey, b.base || undefined, b.ua || undefined);
        org = d.org;
      } catch (e) {
        return sendJson(res, e.status || 502, {
          error: { message: `org 自动发现失败: ${e.message}（可手动传 org 字段）`, type: 'proxy_error' },
        });
      }
    }
    const { account, created } = pool.add({ ...b, org });
    const logOp = logs.logOperation || ctx.logOperation;
    const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
    if (logOp) {
      logOp({
        category: '账号管理',
        action: created ? '添加账号' : '更新账号',
        target: account.label || account.id,
        status: 'success',
        detail: `${created ? '新增账号成功' : '更新账号成功'} (org: ${account.org || '-'})`,
        ip: reqIp,
      });
    }
    return sendJson(res, created ? 201 : 200, { created, account: toMask(account) });
  }

  // 5. 账号子路径路由 (/v1/accounts/*)
  if (url.pathname.startsWith('/v1/accounts/')) {
    const rest = url.pathname.slice('/v1/accounts/'.length);
    const id = rest;

    // 批量导入 (本机回环，或显式开启 ALLOW_REMOTE_ADMIN=1)
    if (rest === 'batch-import' && req.method === 'POST') {
      const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
      if (isLoopback && !isLoopback(req) && process.env.ALLOW_REMOTE_ADMIN !== '1') {
        return sendJson(res, 403, { error: { message: '批量导入凭据只能在运行反代的机器上操作（远程部署请设置 ALLOW_REMOTE_ADMIN=1）', type: 'permission_error' } });
      }
      const b = await readJsonBody(parseImportBody);
      if (b === BODY_ERROR) return true;
      let rawItems = [];
      const parseImportLinesFn = accounts.parseImportLines || ctx.parseImportLines || parseImportLines;
      if (Array.isArray(b.items)) {
        rawItems = b.items;
      } else if (typeof b.text === 'string') {
        rawItems = parseImportLinesFn(b.text);
      }
      if (!rawItems.length) {
        return sendJson(res, 400, { error: { message: '未解析出任何有效的 sessionKey', type: 'invalid_request_error' } });
      }
      const onConflict = b.onConflict || 'update';
      const seen = new Set();
      const unique = [];
      for (const it of rawItems) {
        const k = String(it.sessionKey || '').trim();
        if (!k || seen.has(k)) continue;
        seen.add(k);
        unique.push({ sessionKey: k, label: (it.label || '').trim(), org: (it.org || '').trim() });
      }

      const results = {
        total: unique.length,
        imported: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        accounts: [],
        errors: [],
      };

      const CONCURRENCY = 4;
      let idx = 0;
      const discoverOrgFn = accounts.discoverOrg || ctx.discoverOrg;
      const upBase = config.upstream?.web_base || ctx.UP?.web_base || DEFAULT_BASE;
      const defaultUa = config.defaultUa || ctx.DEFAULT_UA || DEFAULT_UA;

      const workers = Array.from({ length: Math.min(CONCURRENCY, unique.length) }, async () => {
        while (idx < unique.length) {
          const item = unique[idx++];
          const existing = pool.accounts().find(a => a.sessionKey === item.sessionKey);
          if (existing && onConflict === 'skip') {
            results.skipped++;
            results.accounts.push({ id: existing.id, label: existing.label, status: 'skipped' });
            continue;
          }
          let org = item.org;
          let name = '';
          if (!org) {
            try {
              const d = await discoverOrgFn(item.sessionKey, upBase, defaultUa);
              org = d.org;
              name = d.name || '';
            } catch (e) {
              results.failed++;
              results.errors.push({ sessionKey: item.sessionKey.slice(0, 16) + '...', error: e.message });
              continue;
            }
          }
          const label = item.label || name || (existing ? existing.label : `账号 ${results.imported + results.updated + 1}`);
          try {
            const { account, created } = pool.add({
              sessionKey: item.sessionKey,
              label,
              org,
              source: 'batch_import',
              enabled: true,
            });
            if (created) results.imported++;
            else results.updated++;
            results.accounts.push({ id: account.id, label: account.label, org: account.org, status: created ? 'created' : 'updated' });
          } catch (e) {
            // 单条失败（如域名黑名单拦截）不影响整批导入
            results.failed++;
            results.errors.push({ sessionKey: item.sessionKey.slice(0, 16) + '...', error: e.message });
          }
        }
      });
      await Promise.all(workers);
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      if (logOp) {
        logOp({
          category: '账号管理',
          action: '批量导入',
          target: `${unique.length}个凭据`,
          status: (results.imported + results.updated > 0) ? 'success' : 'failed',
          detail: `成功导入: ${results.imported} 新增, ${results.updated} 更新, ${results.skipped} 跳过, ${results.failed} 失败`,
          ip: reqIp,
        });
      }
      return sendJson(res, 200, results);
    }

    // 凭据反查
    if (rest === 'lookup' && req.method === 'POST') {
      const b = body || await parseBody(req);
      const sk = String(b.sessionKey || '').trim();
      if (!sk) {
        return sendJson(res, 400, { error: { message: 'sessionKey is required', type: 'invalid_request_error' } });
      }
      const hit = pool.accounts().find(x => x.sessionKey === sk);
      if (hit) {
        return sendJson(res, 200, {
          matched: true,
          account: {
            id: hit.id, label: hit.label, org: hit.org || '',
            enabled: !!hit.enabled, source: hit.source || 'manual',
          },
        });
      }
      try {
        const discoverOrgFn = accounts.discoverOrg || ctx.discoverOrg;
        const d = await discoverOrgFn(sk, b.base || undefined, b.ua || undefined);
        return sendJson(res, 200, { matched: false, org: d.org, name: d.name || '', plan: d.plan || '' });
      } catch (e) {
        return sendJson(res, e.status || 502, { error: { message: `查询失败: ${e.message}`, type: 'proxy_error' } });
      }
    }

    // 清空全部冷却 / 重置受限状态
    if (rest === 'clear-cooldowns' && req.method === 'POST') {
      const b = await readJsonBody(parseBody);
      if (b === BODY_ERROR) return true;
      const clearExhausted = !!b?.clearExhausted;
      const force = !!b?.force;
      const cleared = pool.clearAllCooldowns(clearExhausted, force);
      const clearChall = verify.clearChallengeEvents || ctx.clearChallengeEvents;
      if (clearChall) clearChall();
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      if (logOp) {
        logOp({
          category: '额度风控',
          action: '清空所有冷却',
          target: (clearExhausted || force) ? '全量账号(含受限/耗尽池)' : '全量账号(冷却中)',
          status: 'success',
          detail: `已清空 ${cleared} 个账号的冷却与连续失败状态` + ((clearExhausted || force) ? '（含 429 耗尽与受限状态）' : ''),
          ip: reqIp,
        });
      }
      return sendJson(res, 200, { ok: true, cleared });
    }

    // 导出防护 (410 Gone)
    if (rest === 'export' || id.endsWith('/credentials')) {
      return sendJson(res, 410, { error: { type: 'permission_error', message: '明文凭据不再通过 HTTP 导出；请在主机上管理私有数据文件。' } });
    }

    // 连通性 / 真实模型测活（默认真实向目标模型发起一次最小对话；传 ?mode=org 时仅检查组织接口）
    if (req.method === 'GET' && id.endsWith('/test')) {
      const acct = pool.get(id.slice(0, -'/test'.length));
      if (!acct) return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      const sk = extractSessionKey(acct);
      if (!sk && !acct.cookie) {
        return sendJson(res, 400, { error: { message: '账号缺少 sessionKey 或 cookie，无法测试', type: 'invalid_request_error' } });
      }
      const mode = url.searchParams.get('mode') === 'org' ? 'org' : 'model';
      const rawModel = String(url.searchParams.get('model') || process.env.TEST_MODEL || 'claude-sonnet-5-5').trim();
      const mapModelFn = ctx.engine?.completionEngine?.mapModel || ctx.mapModel;
      const testModel = /^claude-/i.test(rawModel)
        ? rawModel
        : (mapModelFn ? mapModelFn(rawModel) : (/haiku/i.test(rawModel) ? 'claude-haiku-5-5' : 'claude-sonnet-5-5'));
      const discoverOrgFn = accounts.discoverOrg || ctx.discoverOrg;
      const probeQuotaFn = accounts.probeQuota || ctx.probeQuota || probeQuota;
      const upBase = config.upstream?.web_base || ctx.UP?.web_base || DEFAULT_BASE;
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      const t0 = Date.now();
      try {
        let d = { org: acct.org || '', name: '', plan: '' };
        if (discoverOrgFn) {
          d = await discoverOrgFn(
            sk,
            acct.base || upBase,
            acct.ua,
            ...(acct.cookie ? [{ cookie: acct.cookie }] : []),
          );
          if (!acct.org && d?.org) pool.set(acct.id, { org: d.org });
        }
        const probeAccount = {
          ...acct,
          ...(sk ? { sessionKey: sk } : {}),
          ...(d?.org ? { org: acct.org || d.org } : {}),
        };
        if (mode !== 'org' && !probeAccount.org) {
          throw Object.assign(new Error('无法确定组织 org UUID，无法向模型发起测试请求'), { status: 400 });
        }
        let r = null;
        if (mode !== 'org') {
          r = await probeQuotaFn(probeAccount, {
            base: upBase, model: testModel, prompt: 'hi', pool,
            ...(sig ? { signal: sig } : {}),
          });
          if (r?.limit) {
            pool.updateQuota(acct, { ...r.limit, rate_limits: r.rate_limits, probedAt: Date.now() }, { clearStaleExhausted: true });
          }
        }
        const healPatch = {};
        if (!acct.org && d?.org) healPatch.org = d.org;
        if (acct.sessionInvalid) healPatch.sessionInvalid = false;
        if (acct.stats?.lastError) healPatch.clearError = true;
        if (Object.keys(healPatch).length) pool.set(acct.id, healPatch);
        const latencyMs = Date.now() - t0;
        const usedModel = mode === 'org' ? null : (r?.model || testModel);
        if (logOp) {
          logOp({
            category: '额度风控',
            action: mode === 'org' ? '连通性测试' : '模型测活',
            target: acct.label || acct.id,
            status: 'success',
            detail: mode === 'org'
              ? `组织: ${d?.name || d?.org || acct.org}, 计划: ${d?.plan || 'free'}, 耗时: ${latencyMs}ms`
              : `模型: ${usedModel}, 耗时: ${latencyMs}ms, 组织: ${d?.name || d?.org || probeAccount.org}${r?.reply ? `, 回复: ${String(r.reply).slice(0, 60)}` : ''}`,
            ip: reqIp,
          });
        }
        return sendJson(res, 200, {
          ok: true,
          mode,
          org: d?.org || probeAccount.org,
          name: d?.name || '',
          plan: d?.plan || '',
          model: usedModel,
          reply: mode === 'org' ? '' : (r?.reply || ''),
          latency_ms: latencyMs,
          ...(r?.limit ? {
            quota: {
              '5h': r.limit?.windows?.['5h'] || null,
              '7d': r.limit?.windows?.['7d'] || null,
            },
          } : {}),
          account: pool.status().accounts.find(x => x.id === acct.id),
        });
      } catch (e) {
        if (sig?.aborted && e?.name === 'AbortError') throw e;
        const latencyMs = Date.now() - t0;
        const status = e.status || (/429/.test(e.message) ? 429 : 502);
        const rawErr = e.responseText || e.message || '';
        const classifyFn = ctx.classify || classify;
        const c = classifyFn(status, rawErr);
        let info429 = null;
        if (status === 429) {
          info429 = describe429(Object.assign({}, e, c), false);
        }
        const isRegion = status === 403 && /"error_code"\s*:\s*"region_unavailable"|isn't available in your region/i.test(rawErr);
        const tag = info429 ? `429:${info429.label}`
          : c.kind === 'session_invalid' ? '会话失效(account_session_invalid)'
          : isRegion ? 'IP地区受限(region_unavailable)'
          : c.kind === 'challenge' ? '触发Cloudflare验证'
          : `HTTP ${status}`;
        if (logOp) {
          logOp({
            category: '额度风控',
            action: mode === 'org' ? '连通性测试' : '模型测活',
            target: acct.label || acct.id,
            status: 'failed',
            detail: `[${tag}]${mode === 'org' ? '' : ` 模型=${testModel}`} (${latencyMs}ms) ${e.message}`,
            ip: reqIp,
          });
        }
        return sendJson(res, status, {
          ok: false,
          mode,
          model: mode === 'org' ? null : testModel,
          latency_ms: latencyMs,
          error: info429
            ? { message: `模型测活失败（${info429.label}）: ${e.message}`, type: 'rate_limit_error', hint: info429.hint, rate_limit_reason: info429.category, kind: c.kind }
            : { message: `模型测活失败（${tag}）: ${e.message}`, type: 'proxy_error', kind: c.kind },
        });
      }
    }

    // 主动探测额度
    if (req.method === 'POST' && id.endsWith('/quota')) {
      const acct = pool.get(id.slice(0, -'/quota'.length));
      if (!acct) return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      const b = await readJsonBody(parseBody);
      if (b === BODY_ERROR) return true;
      const force = Boolean(b?.force || url.searchParams.get('force') === '1');
      const probeQuotaFn = accounts.probeQuota || ctx.probeQuota || probeQuota;
      const discoverOrgFn = accounts.discoverOrg || ctx.discoverOrg;
      const upBase = config.upstream?.web_base || ctx.UP?.web_base || 'https://claude.ai';
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);

      // 非强制查询且全池处于上游退避/探测保护期时，直接返回上次缓存读数；强制查询及任意单账号状态均可主动探测
      const limiter = ctx.upstreamBackoff || upstreamBackoffFor(pool);
      const snapshot = pool.status();
      const row = snapshot.accounts.find(a => a.id === acct.id);
      if (!force && snapshot.upstream_backoff?.state && snapshot.upstream_backoff.state !== 'open') {
        const q = acct.quota;
        return sendJson(res, 200, {
          ok: Boolean(q?.windows?.['5h'] || q?.windows?.['7d']), cached: true, as_of: q?.updatedAt ?? null,
          quota: q?.windows || {}, rate_limits: q?.rate_limits ?? null, upstream_backoff: snapshot.upstream_backoff,
          account: row,
        });
      }
      const sk = extractSessionKey(acct);
      if (!sk && !acct.cookie) {
        return sendJson(res, 400, {
          ok: false,
          error: { message: '账号缺少 sessionKey 或 cookie，无法查额度', type: 'invalid_request_error' },
        });
      }
      const probeAccount = { ...acct, ...(sk ? { sessionKey: sk } : {}) };
      try {
        if (!probeAccount.org && discoverOrgFn) {
          const d = await discoverOrgFn(
            probeAccount.sessionKey || '',
            probeAccount.base || upBase,
            probeAccount.ua,
            ...(probeAccount.cookie ? [{ cookie: probeAccount.cookie }] : []),
          );
          if (d?.org) {
            probeAccount.org = d.org;
            pool.set(acct.id, { org: d.org });
          }
        }
        const r = await probeQuotaFn(probeAccount, { base: upBase, pool, ...(sig ? { signal: sig } : {}) });
        if (r.limit) {
          pool.updateQuota(acct, { ...r.limit, rate_limits: r.rate_limits, probedAt: Date.now() }, { clearStaleExhausted: true });
        }
        const st = pool.status().accounts.find(x => x.id === acct.id);
        const u5 = Math.round((r.limit?.windows?.['5h']?.utilization ?? 0) * 100);
        const u7 = Math.round((r.limit?.windows?.['7d']?.utilization ?? 0) * 100);
        if (logOp) {
          logOp({
            category: '额度风控',
            action: '主动查额度',
            target: acct.label || acct.id,
            status: 'success',
            detail: `探测模型 ${r.model || 'claude-sonnet-5-5'} · 会话5h用量: ${u5}%, 7天周额度用量: ${u7}% (剩余: ${Math.round((r.limit?.remaining ?? 1) * 100)}%)`,
            ip: reqIp,
          });
        }
        return sendJson(res, 200, {
          ok: !!r.limit, cached: false,
          // 探测使用的模型组：5h 窗口按模型组分别计量，必须让界面/调用方知道读的是哪一组
          probe_model: r.model || null,
          quota: {
            '5h': r.limit?.windows?.['5h'] || null,
            '7d': r.limit?.windows?.['7d'] || null,
            remaining: r.limit?.remaining ?? null,
            per_model_limit: r.limit?.perModelLimit ?? null,
            spend: r.limit?.resolved?.spend ?? null,
            representative_claim: r.limit?.representativeClaim || null,
            resolved_limit: r.limit?.resolved?.limit || null,
          },
          rate_limits: r.rate_limits,
          account: st,
          note: r.note,
        });
      } catch (e) {
        if (sig?.aborted && e?.name === 'AbortError') throw e;
        const status = e.status || (/429/.test(e.message) ? 429 : 502);
        const classifyFn = ctx.classify || classify;
        const c = classifyFn(status, e.responseText || e.message);
        let info429 = null;
        if (c.kind === 'session_invalid') {
          pool.fail(acct, c.kind, e.message, { probe: true, sessionKey: probeAccount.sessionKey });
        } else if (status === 429) {
          // A rejection describes a limit, not a new utilization measurement.
          const limited = Object.assign(new Error(e.message), c, {
            kind: c.kind === 'concurrency' ? 'concurrency' : 'rate_limit', upstreamRetryAt: e.upstreamRetryAt,
          });
          if (force && (!row?.enabled || row?.exhausted || snapshot.upstream_backoff?.state !== 'open')) {
            const now = Date.now();
            const resetsAt = limited.resetsAt > now && limited.resetsAt <= 8.64e15 ? limited.resetsAt : undefined;
            limited.resetsAt = resetsAt;
            const cooldown = pool.fail(acct, limited.kind, e.message, {
              resetsAt, reason: limited.reason, retryAfterUntil: e.upstreamRetryAt, probe: true,
            });
            limited.retryAt = e.upstreamRetryAt || (now + (cooldown || 5000));
          } else {
            recordUpstreamRateLimit(pool, limiter, acct, limited, { probe: true });
          }
          info429 = describe429(limited, false);
          const ra = retryAfterSeconds(limited.retryAt);
          if (ra) res.setHeader('Retry-After', String(ra));
        } else if (c.kind === 'auth') {
          pool.fail(acct, c.kind, e.message, { probe: true });
        }
        const snap = pool.status();
        const st = snap.accounts.find(x => x.id === acct.id);
        if (logOp) {
          logOp({
            category: '额度风控',
            action: '主动查额度',
            target: acct.label || acct.id,
            status: 'failed',
            detail: info429 ? `[429:${info429.label}] ${e.message}` : e.message,
            ip: reqIp,
          });
        }
        return sendJson(res, status, {
          ok: false,
          error: info429
            ? { message: `额度探测失败（${info429.label}）: ${e.message}`, type: 'rate_limit_error', hint: info429.hint, rate_limit_reason: info429.category }
            : { message: `额度探测失败: ${e.message}`, type: 'proxy_error' },
          upstream_backoff: snap.upstream_backoff,
          account: st,
        });
      }
    }

    // 单账号过CF发起
    if (req.method === 'POST' && id.endsWith('/cfverify')) {
      const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
      if (isLoopback && !isLoopback(req)) {
        return sendJson(res, 403, {
          error: { message: '过CF流程会弹出本机浏览器窗口，只能在运行反代的机器上操作（需本机回环访问）', type: 'permission_error' },
        });
      }
      const acctId = id.slice(0, -'/cfverify'.length);
      const acct = pool.get(acctId);
      if (!acct) return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      const sk = extractSessionKey(acct);
      if (!sk) return sendJson(res, 400, { error: { message: '该账号缺少 sessionKey（需含 sk-ant-... 以拉起浏览器验证）', type: 'invalid_request_error' } });
      const cfVerify = verify.cfVerify || ctx.CFVERIFY;
      const r = cfVerify.start(acctId, sk);
      if (!r.ok) return sendJson(res, 409, { error: { message: r.error, type: 'invalid_request_error' } });
      console.log(`[cfverify] 账号 ${acctId} 发起手动过CF (flow=${r.flowId}${r.reused ? ' 复用进行中的流程' : ''})`);
      return sendJson(res, 200, { ok: true, flowId: r.flowId, reused: !!r.reused });
    }

    // 调起网页浏览器端登录
    if (req.method === 'POST' && (id.endsWith('/open-web') || rest === 'open-web')) {
      const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
      if (isLoopback && !isLoopback(req)) {
        return sendJson(res, 403, { error: { message: '打开网页端只能在运行反代的机器上操作（需本机访问）', type: 'permission_error' } });
      }
      const acctId = id.endsWith('/open-web') ? id.slice(0, -'/open-web'.length) : '';
      let sk = '';
      let org = '';
      let cookie = '';
      let ua = '';
      if (acctId) {
        const a = pool.get(acctId);
        if (!a) return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
        sk = extractSessionKey(a);
        org = a.org || '';
        cookie = a.cookie || '';
        ua = a.ua || '';
      } else {
        const b = body || await parseBody(req);
        sk = extractSessionKey(b);
        org = b.org || '';
        cookie = b.cookie || '';
        ua = b.ua || '';
      }
      if (!sk) return sendJson(res, 400, { error: { message: 'sessionKey is required', type: 'invalid_request_error' } });
      const openClaudeWebBrowserFn = verify.openClaudeWebBrowser || ctx.openClaudeWebBrowser;
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);

      try {
        const r = await openClaudeWebBrowserFn({ sessionKey: sk, org, cookie, ua });
        if (logOp) {
          logOp({
            category: '客户端调起',
            action: '打开网页端',
            target: acctId || '当前账号',
            status: 'success',
            detail: `在 ${r.browser} 浏览器打开官方网页端并登录 (PID: ${r.pid || '-'})`,
            ip: reqIp,
          });
        }
        return sendJson(res, 200, { ok: true, message: `已成功在 ${r.browser} 浏览器中打开官方网页端并登录！`, ...r });
      } catch (e) {
        if (logOp) {
          logOp({
            category: '客户端调起',
            action: '打开网页端',
            target: acctId || '当前账号',
            status: 'failed',
            detail: e.message,
            ip: reqIp,
          });
        }
        return sendJson(res, 500, { error: { message: `调起浏览器失败: ${e.message}`, type: 'proxy_error' } });
      }
    }

    // 修改账号 (PATCH)
    if (req.method === 'PATCH') {
      const b = body || await parseBody(req);
      const a = pool.set(id, b);
      if (!a) return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      const isClearCd = b.cooldownUntil === 0;
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      if (logOp) {
        logOp({
          category: isClearCd ? '额度风控' : '账号管理',
          action: isClearCd ? '清空冷却' : '修改账号',
          target: a.label || id,
          status: 'success',
          detail: isClearCd ? '手动清空 429 冷却与重试等待' : `更新设置: ${Object.keys(b).join(', ')}`,
          ip: reqIp,
        });
      }
      return sendJson(res, 200, { account: toMask(a) });
    }

    // 删除账号 (DELETE)
    if (req.method === 'DELETE') {
      const a = pool.get(id);
      const lbl = a?.label || id;
      if (!pool.remove(id)) {
        return sendJson(res, 404, { error: { message: 'account not found', type: 'invalid_request_error' } });
      }
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      if (logOp) {
        logOp({
          category: '账号管理',
          action: '删除账号',
          target: lbl,
          status: 'success',
          detail: `账号 ${id} 已从账号池彻底移除`,
          ip: reqIp,
        });
      }
      return sendJson(res, 200, { removed: id });
    }
  }

  // 6. 过CF状态与批量控制端点 (/v1/cfverify/*)
  if (/^\/v1\/cfverify\/[^/]+\/state$/.test(url.pathname) && req.method === 'GET') {
    const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
    if (isLoopback && !isLoopback(req)) {
      return sendJson(res, 403, { error: { message: '过CF流程只能在运行反代的机器上查看（需本机回环访问）', type: 'permission_error' } });
    }
    const fid = url.pathname.split('/')[3];
    const cfVerify = verify.cfVerify || ctx.CFVERIFY;
    const s = cfVerify.state(fid);
    return sendJson(res, s ? 200 : 404, s || { error: { message: '过CF流程不存在或已过期', type: 'invalid_request_error' } });
  }

  if (url.pathname === '/v1/cfverify/batch' && req.method === 'POST') {
    const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
    if (isLoopback && !isLoopback(req)) {
      return sendJson(res, 403, { error: { message: '批量过CF会弹出本机浏览器窗口，只能在运行反代的机器上操作（需本机回环访问）', type: 'permission_error' } });
    }
    const b = await readJsonBody(parseBody);
    if (b === BODY_ERROR) return true;
    const ids = Array.isArray(b?.ids) ? b.ids.filter(x => typeof x === 'string' && x) : [];
    if (!ids.length) {
      return sendJson(res, 400, { error: { message: 'ids 数组为空', type: 'invalid_request_error' } });
    }
    const items = [];
    const skipped = [];
    for (const aid of ids) {
      const acct = pool.get(aid);
      const sk = extractSessionKey(acct);
      if (acct && sk) items.push({ id: aid, sessionKey: sk });
      else skipped.push(aid);
    }
    const cfVerify = verify.cfVerify || ctx.CFVERIFY;
    const r = cfVerify.startBatch(items);
    if (!r.ok) return sendJson(res, 409, { error: { message: r.error, type: 'invalid_request_error' } });
    console.log(`[cfverify] 批量过CF发起：${items.length} 个账号${skipped.length ? `（跳过 ${skipped.length} 个无效 id）` : ''}`);
    return sendJson(res, 200, { ok: true, flowId: r.flowId, total: items.length, skipped, reused: !!r.reused });
  }

  if (/^\/v1\/cfverify\/[^/]+\/cancel$/.test(url.pathname) && req.method === 'POST') {
    const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq;
    if (isLoopback && !isLoopback(req)) {
      return sendJson(res, 403, { error: { message: '过CF流程只能在运行反代的机器上操作（需本机回环访问）', type: 'permission_error' } });
    }
    const fid = url.pathname.split('/')[3];
    const cfVerify = verify.cfVerify || ctx.CFVERIFY;
    const ok = cfVerify.cancel(fid);
    if (!ok) {
      return sendJson(res, 404, {
        ok: false,
        error: { message: '流程不存在或已结束', type: 'invalid_request_error' },
        message: '流程不存在或已结束',
      });
    }
    const cur = typeof cfVerify.state === 'function' ? cfVerify.state(fid) : null;
    const isBatch = Boolean(cur?.batch);
    return sendJson(res, 200, {
      ok: true,
      message: isBatch ? '已请求取消，当前账号完成后停止' : '已取消当前过CF流程',
    });
  }

  // 7. 账号池配置 (/v1/pool)
  if (url.pathname === '/v1/pool') {
    const keys = config.keys || ctx.KEYS;
    const publicSettingsFn = config.publicSettings || ctx.publicSettings;
    if (req.method === 'GET') {
      const st = pool.status();
      const setts = keys?.settings() || {};
      return sendJson(res, 200, {
        eligible_now: st.eligible_now,
        valid_pool: st.valid_pool,
        local_eligible_now: st.local_eligible_now,
        upstream_backoff: st.upstream_backoff,
        waiting_for_upstream: st.waiting_for_upstream,
        strategy: st.strategy,
        per_account_concurrency: st.per_account_concurrency,
        min_quota_remaining: st.min_quota_remaining,
        max_failover: st.max_failover,
        wait_timeout_ms: st.wait_timeout_ms,
        session_affinity: st.session_affinity !== false,
        prune_context: st.prune_context,
        prune_max_tool_chars: st.prune_max_tool_chars,
        prune_keep_recent_tools: st.prune_keep_recent_tools,
        max_context_tokens: st.max_context_tokens,
        default_effort: st.default_effort,
        domain_blacklist: st.domain_blacklist || [],
        ...publicSettingsFn(setts),
        upstream_proxy_effective: effectiveProxySummary(),
        server: keys?.serverConfig(),
      });
    }
    if (req.method === 'POST') {
      const b = body || await parseBody(req);
      const logOp = logs.logOperation || ctx.logOperation;
      const reqIp = (auth.getReqIp || ctx.getReqIp)(req);
      try {
        const patch = {};
        if (typeof b.pricePerMillionTokens === 'number' && Number.isFinite(b.pricePerMillionTokens) && b.pricePerMillionTokens >= 0) {
          patch.pricePerMillionTokens = b.pricePerMillionTokens;
        }
        const proxyRaw = b.upstreamProxy ?? b.upstream_proxy;
        if (proxyRaw !== undefined) {
          patch.upstreamProxy = normalizeProxyConfig(proxyRaw, { strict: true });
        }
        const cfg = pool.configure(b);
        if (Object.keys(patch).length && keys?.updateSettings) {
          keys.updateSettings(patch);
        }
        if (patch.upstreamProxy !== undefined) {
          await applySharedProxyConfig(patch.upstreamProxy);
        }
        const proxySummary = effectiveProxySummary();
        if (logOp) {
          logOp({
            category: '系统配置',
            action: '修改系统设置',
            target: 'pool/settings',
            status: 'success',
            detail: `调度策略: ${b.strategy || '-'}, 并发: ${b.perAccountConcurrency || '-'}, 额度阈值: ${b.minQuotaRemaining != null ? Math.round(b.minQuotaRemaining * 100) + '%' : '-'}`
              + (patch.upstreamProxy ? `, 出站代理: ${proxySummary.label}` : ''),
            ip: reqIp,
          });
        }
        return sendJson(res, 200, {
          ...cfg,
          ...publicSettingsFn(keys?.settings()),
          upstream_proxy_effective: proxySummary,
        });
      } catch (e) {
        if (logOp) {
          logOp({
            category: '系统配置',
            action: '修改系统设置',
            target: 'pool/settings',
            status: 'failed',
            detail: e.message,
            ip: reqIp,
          });
        }
        return sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
      }
    }
  }

  return false;
}

// --------------------------------------------------------------------------------
// 5. handleInference: 模型与核心推理端点控制器
// --------------------------------------------------------------------------------
export async function handleInference(req, res, url, body = null, ctx = null, context = {}, gone = null) {
  const srv = resolveServerContext(context);
  const sendJson = makeJsonSender(srv);
  const parseBody = srv.readBody || readBody;
  const g = gone || srv?.gone || { signal: null };
  const engine = srv.engine || srv;
  const completionEngine = engine.completionEngine || srv.completionEngine || srv;
  const chatProtocol = engine.chatProtocol || srv.chatProtocol || srv;
  const responseAdapter = engine.responseAdapter || srv.responseAdapter || srv;
  const promptRenderer = engine.promptRenderer || srv.promptRenderer || srv;
  const keys = srv.config?.keys || srv.KEYS;

  // GET /v1/models
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const models = completionEngine.modelList ? completionEngine.modelList() : (srv.modelList ? srv.modelList() : []);
    return sendJson(res, 200, { object: 'list', data: models });
  }

  // POST /v1/chat/completions (OpenAI Chat API)
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const b = body || await parseBody(req);
    if (!Array.isArray(b?.messages) || !b.messages.length || b.messages.some(m => !m || typeof m.role !== 'string')) {
      return sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'messages must be a nonempty array of messages' } });
    }
    const mapModelFn = completionEngine.mapModel || srv.mapModel;
    const model = mapModelFn(b.model);
    if (ctx) ctx.model = model;
    if (req.apiKey && keys && !keys.modelAllowed(req.apiKey, model)) {
      return sendJson(res, 403, { error: { message: `模型 ${model} 不在该 Key 的允许范围内`, type: 'permission_error' } });
    }

    const runCompletionFn = completionEngine.runCompletion ? (...a) => completionEngine.runCompletion(...a) : srv.runCompletion;
    const { hosted, audit } = hostedSetup(srv, req);
    await attachHostedTools(hosted, b);
    const initialRun = await runCompletionFn(b, model, g.signal, req, ctx);
    const run = wrapHostedRun(initialRun, { hosted, body: b, model, g, req, ctx, runCompletionFn, audit });
    const newChatIdFn = chatProtocol.newChatId || srv.newChatId;
    const chatId = newChatIdFn ? newChatIdFn() : `chatcmpl-${randomUUID()}`;

    try {
      if (b.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders?.();
        const streamToClientFn = chatProtocol.streamToClient || srv.streamToClient;
        return await streamToClientFn(res, run, model, chatId, b.stream_options?.include_usage === true);
      }

      const collectFn = chatProtocol.collect || srv.collect;
      const ant2oaiTextFn = chatProtocol.ant2oaiText || srv.ant2oaiText;
      const result = await collectFn(run.events(), run.ctx);
      return sendJson(res, 200, ant2oaiTextFn(result, model, run.ctx));
    } catch (streamErr) {
      const errorStatusFn = completionEngine.completionErrorStatus || srv.completionErrorStatus || defaultErrorStatus;
      const errStatus = streamErr?.status ?? (ctx?.status >= 400 ? ctx.status : errorStatusFn(streamErr));
      if (ctx) {
        ctx.status = errStatus;
        if (!ctx.error) ctx.error = streamErr?.message;
      }
      run.release(false, streamErr.message);
      if (b.stream) {
        if (streamErr?.kind !== 'client_gone' && !res.writableEnded && !res.destroyed) {
          const type = errStatus === 429 ? 'rate_limit_error' : 'proxy_error';
          try { res.write(`data: ${JSON.stringify({ error: { message: streamErr.message, type } })}\n\n`); } catch {}
          try { res.write('data: [DONE]\n\n'); } catch {}
          try { res.end(); } catch {}
        }
        return;
      }
      throw streamErr;
    } finally {
      run.release();
    }
  }

  // POST /v1/responses (OpenAI Responses API)
  if (req.method === 'POST' && url.pathname === '/v1/responses') {
    const rb = body || await parseBody(req);
    if (!rb || typeof rb !== 'object' || Array.isArray(rb)) {
      return sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'request body must be an object' } });
    }
    if (rb.stream != null && typeof rb.stream !== 'boolean') {
      return sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'stream must be a boolean', param: 'stream' } });
    }
    const responsesToChatFn = responseAdapter.responsesToChat || srv.responsesToChat;
    const chat = responsesToChatFn(rb, req.keyScope);
    if (!chat.messages.length) {
      return sendJson(res, 400, { error: { message: 'input is required', type: 'invalid_request_error', param: 'input' } });
    }
    const mapModelFn = completionEngine.mapModel || srv.mapModel;
    const model = mapModelFn(rb.model);
    if (ctx) ctx.model = model;
    if (req.apiKey && keys && !keys.modelAllowed(req.apiKey, model)) {
      return sendJson(res, 403, { error: { message: `模型 ${model} 不在该 Key 的允许范围内`, type: 'permission_error' } });
    }
    const newRespIdFn = responseAdapter.newRespId || srv.newRespId;
    const id = newRespIdFn ? newRespIdFn() : `resp_${randomUUID().replace(/-/g, '')}`;
    const stream = rb.stream === true;

    const baseMessages = chat.messages;
    chat.messages = chat.messages.map(m => ({ ...m }));
    const runCompletionFn = completionEngine.runCompletion ? (...a) => completionEngine.runCompletion(...a) : srv.runCompletion;
    const { hosted, audit } = hostedSetup(srv, req);
    await attachHostedTools(hosted, chat);
    const initialRun = await runCompletionFn(chat, model, g.signal, req, ctx);
    const run = wrapHostedRun(initialRun, { hosted, body: chat, model, g, req, ctx, runCompletionFn, audit });
    let stopHeartbeat;
    try {
      if (stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders?.();
        const heartbeatFn = chatProtocol.heartbeat || srv.heartbeat;
        stopHeartbeat = heartbeatFn ? heartbeatFn(res, 'responses') : null;
      }
      const sendResponsesResultFn = responseAdapter.sendResponsesResult || srv.sendResponsesResult;
      return await sendResponsesResultFn(res, run, model, id, rb, baseMessages, req.keyScope);
    } catch (e) {
      run.release(false, e.message);
      throw e;
    } finally {
      stopHeartbeat?.();
      run.release();
    }
  }

  // GET /v1/responses/:id
  if (isResponsesItemRequest(req, url.pathname)) {
    const id = url.pathname.slice('/v1/responses/'.length);
    // 带过期（TTL）与归属校验的读取；不存在 / 已过期 / 非本人创建一律 404
    const getResponseFn = responseAdapter.getResponse || getResponse;
    const hit = getResponseFn(id);
    if (!hit || hit.owner !== req.keyScope) {
      return sendJson(res, 404, {
        error: { message: `response ${id} not found (不存在、已过期或不属于当前 Key)`, type: 'invalid_request_error' },
      });
    }
    return sendJson(res, 200, hit.response);
  }

  function appendAnthropicSystem(system, extraText) {
    if (!extraText) return system;
    if (system == null || system === '') return extraText;
    if (typeof system === 'string') return `${system}\n\n${extraText}`;
    if (Array.isArray(system)) return [...system, { type: 'text', text: extraText }];
    return system;
  }

  // POST /v1/messages & POST /v1/messages/count_tokens (Anthropic Messages API)
  if (req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens')) {
    const b = body || await parseBody(req);
    const validContent = content => typeof content === 'string' || (Array.isArray(content) &&
      content.every(block => block && typeof block === 'object' && !Array.isArray(block)));
    if (!Array.isArray(b?.messages) || !b.messages.length || b.messages.some(m => !validContent(m?.content))) {
      return sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'messages[].content must be a string or an array of blocks' } });
    }
    const messageToChatFn = completionEngine.messageToChat || srv.messageToChat;
    const outFmt = b.output_config?.format || b.output_format;
    const toolChoice = b.tool_choice;
    const tcType = typeof toolChoice === 'string' ? toolChoice : toolChoice?.type;
    const thinkingDisabled = b.thinking?.type === 'disabled';
    let system = b.system;
    let tools = b.tools;
    if (outFmt && outFmt.type === 'json_schema') {
      system = appendAnthropicSystem(
        system,
        'Respond with a single valid JSON value only — no markdown fences, no prose. ' +
        `It must match this JSON Schema${outFmt.name ? ` (${outFmt.name})` : ''}:\n` +
        JSON.stringify(outFmt.schema || {}),
      );
    } else if (outFmt && outFmt.type === 'json_object') {
      system = appendAnthropicSystem(
        system,
        'Respond with a single valid JSON value only — no markdown fences, no prose.',
      );
    }
    if (tcType === 'none') {
      tools = undefined;
    } else if (tcType === 'tool' && typeof toolChoice?.name === 'string' && toolChoice.name.trim()) {
      system = appendAnthropicSystem(system, `You MUST call the tool "${toolChoice.name.trim()}" to respond.`);
    } else if (tcType === 'any') {
      system = appendAnthropicSystem(system, 'You MUST call at least one of the declared tools to respond.');
    }
    const oai = {
      model: b.model,
      stream: !!b.stream,
      thinking: b.thinking,
      effort: b.output_config?.effort,
      reasoning_effort: b.reasoning_effort,
      system,
      messages: b.messages.flatMap(messageToChatFn),
      tools,
    };
    const mapModelFn = completionEngine.mapModel || srv.mapModel;
    const model = mapModelFn(oai.model);
    if (ctx) ctx.model = model;
    if (req.apiKey && keys && !keys.modelAllowed(req.apiKey, model)) {
      return sendJson(res, 403, { error: { message: `模型 ${model} 不在该 Key 的允许范围内`, type: 'permission_error' } });
    }

    if (url.pathname === '/v1/messages/count_tokens') {
      const prepareContextFn = completionEngine.prepareContext ? completionEngine.prepareContext.bind(completionEngine) : srv.prepareContext;
      const buildUpstreamBodyFn = completionEngine.buildUpstreamBody ? completionEngine.buildUpstreamBody.bind(completionEngine) : srv.buildUpstreamBody;
      const estimateInputTokensFn = promptRenderer.estimateInputTokens || srv.estimateInputTokens;
      const prepared = buildUpstreamBodyFn(prepareContextFn(oai), model);
      return sendJson(res, 200, { input_tokens: estimateInputTokensFn(prepared) }, { 'x-token-count-source': 'local-estimate' });
    }

    const runCompletionFn = completionEngine.runCompletion ? (...a) => completionEngine.runCompletion(...a) : srv.runCompletion;
    // 托管工具接入：hosted.declarations() 产出 {name, description, parameters}，
    // completion-engine.mapTools 的 normalizeTool 同时认 parameters / input_schema，无需在此改形
    const skipHostedTools =
      tcType === 'none' ||
      tcType === 'tool' ||
      (Array.isArray(b.tools) && b.tools.length === 0) ||
      (outFmt && (outFmt.type === 'json_schema' || outFmt.type === 'json_object'));
    const { hosted, audit } = hostedSetup(srv, req);
    if (!skipHostedTools) await attachHostedTools(hosted, oai);
    const initialRun = await runCompletionFn(oai, model, g.signal, req, ctx);
    const run = wrapHostedRun(initialRun, {
      hosted: skipHostedTools ? null : hosted,
      body: oai, model, g, req, ctx, runCompletionFn, audit,
      disableToolCorrection: tcType === 'none' || Boolean(outFmt && (outFmt.type === 'json_schema' || outFmt.type === 'json_object')),
    });

    try {
      if (oai.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.flushHeaders?.();

        const send = async o => {
          res?._markSseActivity?.();
          if (!await safeWrite(res, `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`)) {
            throw Object.assign(new Error('client disconnected'), { kind: 'client_gone', status: 499, name: 'AbortError' });
          }
        };
        const heartbeatFn = chatProtocol.heartbeat || srv.heartbeat;
        const stopHeartbeat = heartbeatFn ? heartbeatFn(res, 'anthropic') : () => {};
        const summaryBlocks = new Set();
        const blockIndexMap = new Map();
        const openBlocks = new Set();
        const suppressedThinkingIndices = new Set();
        const declaredToolNames = (run.upBody?.tools || []).map(t => t?.name).filter(Boolean);
        let hasExtractedTools = false;
        let nextBlockIndex = 0;
        let text = null;
        let terminalDelta;
        let stopped = false;
        const safeWindow = 36;

        const mapIdx = (rawIdx) => (typeof rawIdx === 'number' && blockIndexMap.has(rawIdx) ? blockIndexMap.get(rawIdx) : rawIdx);

        const writeText = async (value, limit = value.length) => {
          if (limit <= text.sent) return;
          await send({ type: 'content_block_delta', index: text.index,
            delta: { type: 'text_delta', text: value.slice(text.sent, limit) } });
          text.sent = limit;
        };
        const flushText = async (allowFallback = false) => {
          if (!text) return false;
          const extracted = allowFallback && text.trigger !== -1 && declaredToolNames.length
            ? extractPseudoToolCalls(text.value, declaredToolNames) : null;
          await writeText((extracted?.toolCalls.length || extracted?.rejectedSandboxCalls?.length) ? extracted.cleanText : text.value);
          await send({ type: 'content_block_stop', index: text.index });
          openBlocks.delete(text.index);
          text = null;
          for (const tc of extracted?.toolCalls || []) {
            hasExtractedTools = true;
            const index = nextBlockIndex++;
            await send({ type: 'content_block_start', index,
              content_block: { type: 'tool_use', id: tc.id, name: tc.function.name, input: {} } });
            openBlocks.add(index);
            await send({ type: 'content_block_delta', index,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments } });
            await send({ type: 'content_block_stop', index });
            openBlocks.delete(index);
          }
          return !!extracted?.toolCalls.length;
        };
        const appendText = async value => {
          if (text.trigger === -1) {
            const from = Math.max(text.ignoredTriggerUntil, text.value.length - safeWindow);
            text.value += value;
            let scanFrom = from;
            while (scanFrom < text.value.length) {
              const rel = findToolCallTrigger(text.value.slice(scanFrom));
              if (rel === -1) break;
              const absIdx = scanFrom + rel;
              if (!isInsideCodeFence(text.value, absIdx)) {
                text.trigger = absIdx;
                break;
              }
              text.ignoredTriggerUntil = Math.max(text.ignoredTriggerUntil, absIdx + 1);
              scanFrom = absIdx + 1;
            }
            const limit = text.trigger === -1 ? Math.max(0, text.value.length - safeWindow) : text.trigger;
            await writeText(text.value, limit);
          } else {
            text.value += value;
          }
        };

        try {
          for await (const ev of run.events()) {
            if (stopped || ev.type === 'message_limit') continue;
            if (ev.type === 'content_block_start') {
              // A new block must not overtake buffered text or its stop event.
              await flushText(true);
              const cb = ev.content_block || {};
              if (thinkingDisabled && (cb.type === 'thinking' || cb.type === 'redacted_thinking')) {
                if (typeof ev.index === 'number') suppressedThinkingIndices.add(ev.index);
                continue;
              }
              const outIdx = nextBlockIndex++;
              if (typeof ev.index === 'number') blockIndexMap.set(ev.index, outIdx);
              if (cb.type === 'text' && declaredToolNames.length && !ev[Symbol.for('cfp.unsupported_tool_meta')]) {
                text = {
                  upstreamIndex: ev.index, index: outIdx, value: '', sent: 0,
                  trigger: -1, ignoredTriggerUntil: 0, closed: false,
                };
                await send({ ...ev, index: outIdx, content_block: { ...cb, text: '' } });
                openBlocks.add(outIdx);
                await appendText(cb.text || '');
                continue;
              }
              await send({ ...ev, index: outIdx });
              openBlocks.add(outIdx);
              continue;
            }
            if (ev.type === 'content_block_delta') {
              if (typeof ev.index === 'number' && suppressedThinkingIndices.has(ev.index)) {
                continue;
              }
              const outIdx = mapIdx(ev.index);
              const d = ev.delta || {};
              if (d.type === 'thinking_summary_delta' || d.type === 'thinking_delta') {
                if (thinkingDisabled) continue;
                const s = d.type === 'thinking_delta' ? (d.thinking || '') : (d.summary?.summary || '');
                if (s) {
                  await send({ type: 'content_block_delta', index: outIdx,
                    delta: { type: 'thinking_delta', thinking: (summaryBlocks.has(outIdx) ? '\n' : '') + s } });
                  summaryBlocks.add(outIdx);
                }
                continue;
              }
              if (d.type === 'text_delta' && text?.upstreamIndex === ev.index) {
                await appendText(d.text || '');
                continue;
              }
              await send(typeof ev.index === 'number' ? { ...ev, index: outIdx } : ev);
              continue;
            }
            if (ev.type === 'content_block_stop') {
              if (typeof ev.index === 'number' && suppressedThinkingIndices.has(ev.index)) {
                suppressedThinkingIndices.delete(ev.index);
                continue;
              }
              if (text?.upstreamIndex === ev.index) {
                text.closed = true;
                await flushText(true);
                continue;
              }
              const outIdx = typeof ev.index === 'number' ? mapIdx(ev.index) : ev.index;
              await send(typeof ev.index === 'number' ? { ...ev, index: outIdx } : ev);
              openBlocks.delete(outIdx);
              continue;
            }
            if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
              terminalDelta = ev;
              continue;
            }
            if (ev.type === 'message_stop') {
              const fallback = await flushText(true);
              if (fallback || hasExtractedTools) {
                terminalDelta = { ...terminalDelta, type: 'message_delta',
                  delta: { ...terminalDelta?.delta, stop_reason: 'tool_use' } };
              }
              if (terminalDelta) await send(terminalDelta);
              stopped = true;
            }
            await send(ev);
          }
          if (!stopped) throw Object.assign(new Error('upstream stream interrupted; response may be incomplete'), { status: 502 });
        } catch (e) {
          const errorStatusFn = completionEngine.completionErrorStatus || srv.completionErrorStatus || defaultErrorStatus;
          const errStatus = e.status ?? (ctx?.status >= 400 ? ctx.status : errorStatusFn(e));
          if (ctx) {
            ctx.status = errStatus;
            if (!ctx.error) ctx.error = e.message;
          }
          run.release(false, e.message);
          if (e.kind !== 'client_gone' && !res.destroyed && !res.writableEnded) {
            console.warn(`[gateway] Messages mid-stream error: status=${errStatus} code=${e.code || e.kind || ''} cause=${e.transportCause || e.cause?.code || ''} phase=${e.transportPhase || ''} partial=${e.partialFrame ? 1 : 0} msg=${String(e.message || e).slice(0, 300)}`);
            try {
              for (const idx of openBlocks) {
                await send({ type: 'content_block_stop', index: idx });
              }
              openBlocks.clear();
              const type = errStatus === 429 ? 'rate_limit_error' : 'api_error';
              await send({ type: 'error', error: { type, message: e.message } });
            } catch (err) {
              if (err.kind !== 'client_gone') console.warn('[gateway] Could not send Messages error:', err.message);
            }
          }
        } finally {
          stopHeartbeat();
          if (!res.destroyed && !res.writableEnded) res.end();
        }
        return;
      }

      const collectFn = chatProtocol.collect || srv.collect;
      const result = await collectFn(run.events(), run.ctx);
      const content = [];
      if (result.reasoning && !thinkingDisabled) {
        content.push({ type: 'thinking', thinking: result.reasoning, signature: '' });
      }
      if (result.text) content.push({ type: 'text', text: result.text });
      for (const tc of result.toolCalls) {
        let input = {};
        try {
          input = JSON.parse(tc.function.arguments);
        } catch {
          input = { input: tc.function.arguments };
        }
        content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
      }
      return sendJson(res, 200, {
        id: result.id || 'msg_' + randomUUID(),
        type: 'message',
        role: 'assistant',
        model: result.model || model,
        content,
        stop_reason: result.toolCalls.length ? 'tool_use' : (result.stop || 'end_turn'),
        stop_sequence: null,
        usage: { input_tokens: run.ctx.input_tokens, output_tokens: run.ctx.output_tokens },
      });
    } catch (e) {
      run.release(false, e.message);
      throw e;
    } finally {
      run.release();
    }
  }

  return false;
}

// --------------------------------------------------------------------------------
// 6. dispatchRequest: 统一路由派发入口
// --------------------------------------------------------------------------------
export async function dispatchRequest(req, res, context = {}) {
  const ctx = resolveServerContext(context);
  const sendJson = makeJsonSender(ctx);
  const auth = ctx.services?.auth || ctx;
  const keys = ctx.config?.keys || ctx.KEYS;
  const pool = ctx.services?.pool || ctx.POOL;
  const completionEngine = ctx.engine?.completionEngine || ctx;

  let url;
  try {
    url = new URL(req.url, 'http://gateway.invalid');
  } catch {
    return sendJson(res, 400, { error: { message: 'Invalid URL' } });
  }

  if (req.headers?.host != null) {
    const allowedHosts = process.env.ALLOWED_HOSTS
      ? process.env.ALLOWED_HOSTS.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    const hostOk = (auth.validateHost || validateHost)(req, allowedHosts?.length ? allowedHosts : undefined);
    if (!hostOk) {
      return sendJson(res, allowedHosts?.length ? 403 : 400, {
        error: { type: allowedHosts?.length ? 'permission_error' : 'invalid_request_error', message: 'Invalid Host header' },
      });
    }
  }

  const origin = req.headers.origin;
  if ((origin && !['http://' + req.headers.host, 'https://' + req.headers.host].includes(origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
    return sendJson(res, 403, { error: { type: 'permission_error', message: '不允许跨站访问' } });
  }

  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('content-security-policy', CSP_HEADER);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // 1. 免鉴权基础探活与 WebUI 前端资源
  const isEarlyStatic = (req.method === 'GET' && (url.pathname === '/readyz' || url.pathname === '/v1/version' || url.pathname === '/' || url.pathname === '/ui' || url.pathname === '/ui/'))
    || (req.method === 'GET' && (url.pathname.startsWith('/ui/') || url.pathname.endsWith('.js') || url.pathname.endsWith('.css')));
  if (isEarlyStatic) {
    const handled = await handleStatic(req, res, url, ctx);
    if (handled) return;
  }

  // 2. 路由前缀别名转换 (如 DSH 客户端追加的 /v1/v1/messages)
  const messagesPath = req.method === 'POST' && MESSAGES_POST_ALIASES.get(url.pathname);
  if (messagesPath) url.pathname = messagesPath;

  const inference = INFERENCE_ROUTES.has(url.pathname) || isResponsesItemRequest(req, url.pathname);
  const authenticateFn = auth.authenticate || ctx.authenticate || (() => ({ key: {} }));

  // 认证失败限速：非回环来源在窗口内连续鉴权失败达阈值后直接 429（回环地址豁免）
  const isLoopback = auth.isLoopbackReq || ctx.isLoopbackReq || (r => isLoopbackIp(r?.socket?.remoteAddress));
  const getReqIpFn = auth.getReqIp || ctx.getReqIp;
  const clientIp = getReqIpFn ? getReqIpFn(req) : String(req.socket?.remoteAddress || '');
  const limitAuth = !isLoopback(req);
  if (limitAuth) {
    const rl = AUTH_FAIL_LIMITER.check(clientIp);
    if (rl.blocked) {
      return sendJson(res, 429, {
        error: {
          message: 'too many failed authentication attempts',
          type: 'rate_limit_error',
          hint: `该来源 IP 因连续鉴权失败被临时限速，请 ${rl.retryAfterSec} 秒后重试`,
        },
      }, { 'retry-after': String(rl.retryAfterSec) });
    }
  }

  const authRes = authenticateFn(req, !inference);
  if (authRes.error) {
    // 仅 401（缺失/无效 Key）计入失败：这是暴力猜 Key 的信号；403（停用/过期/额度/权限不足）是有效 Key 的正常拒绝，不计
    if (limitAuth && authRes.error.status === 401) {
      const rl = AUTH_FAIL_LIMITER.fail(clientIp);
      if (rl.blocked) console.warn(`[auth] 来源 ${clientIp || '-'} 鉴权失败达上限，已限速 ${rl.retryAfterSec}s`);
    }
    return sendJson(res, authRes.error.status, { error: authRes.error });
  }
  if (limitAuth) AUTH_FAIL_LIMITER.reset(clientIp);

  // 管理端点默认只允许本机回环；非回环且未显式开启 ALLOW_REMOTE_ADMIN=1 时拒绝。
  // 注意：此处必须是「非回环才拒绝」。写成 isLoopback(req) 会导致本机登录全部 403。
  if (!inference && typeof isLoopback === 'function' && !isLoopback(req) && process.env.ALLOW_REMOTE_ADMIN !== '1') {
    return sendJson(res, 403, { error: { message: '远程管理未启用', type: 'permission_error' } });
  }
  req.apiKey = authRes.key;

  // 3. 需管理员鉴权的版本控制端点
  if (url.pathname === '/v1/version/check' || url.pathname === '/v1/version/install') {
    return await handleStatic(req, res, url, ctx);
  }

  const legacyKeyObj = auth.LEGACY_KEY_OBJ || ctx.LEGACY_KEY_OBJ;
  const legacyKey = auth.LEGACY_KEY ?? ctx.LEGACY_KEY ?? '';
  req.keyScope = createHash('sha256').update(authRes.key === legacyKeyObj ? legacyKey : (authRes.key?.key || '')).digest('hex');

  // 各领域 handler 未命中路由时返回 false，统一回 404（不留下挂起的请求）
  const orNotFound = handled => handled || sendJson(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });

  const isKeysPath = url.pathname === '/v1/keys' || url.pathname.startsWith('/v1/keys/');

  const api = req.method === 'POST' && COMPLETION_APIS.get(url.pathname);
  if (api && req.apiKey !== legacyKeyObj && keys?.noteRequest) {
    const getReqIpFn = auth.getReqIp || ctx.getReqIp;
    keys.noteRequest(req.apiKey, getReqIpFn ? getReqIpFn(req) : '');
  }

  const clientGoneFn = auth.onClientGone || ctx.onClientGone || onClientGone;
  const gone = isKeysPath ? null : clientGoneFn(res);
  const usage = api ? { api, startedAt: Date.now(), attempts: 0, input_tokens: 0, output_tokens: 0 } : null;

  // 核心模型与推理端点（供下方路由匹配与错误脱敏判定共用）
  const isInference = (req.method === 'GET' && url.pathname === '/v1/models')
    || (req.method === 'POST' && url.pathname === '/v1/chat/completions')
    || (req.method === 'POST' && url.pathname === '/v1/responses')
    || isResponsesItemRequest(req, url.pathname)
    || (req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/messages/count_tokens'));

  try {
    // 4. API Keys 管理路由
    if (isKeysPath) {
      return orNotFound(await handleAdmin(req, res, url, null, ctx));
    }
    // 5. 需鉴权的基础信息探活
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return await handleStatic(req, res, url, ctx);
    }

    // 6. 网页搜索与抓取端点
    const isSearchPath = url.pathname === '/v1/tools/search' || url.pathname === '/tools/search'
      || url.pathname === '/v1/search' || url.pathname === '/search';
    const isFetchPath = url.pathname === '/v1/tools/fetch' || url.pathname === '/tools/fetch'
      || url.pathname === '/v1/fetch' || url.pathname === '/fetch';
    if (isSearchPath || isFetchPath) {
      return orNotFound(await handleTools(req, res, url, null, ctx, gone.signal));
    }

    // 7. 账号管理、KYC、过CF验证与调度池管理
    const isAccountsPath = url.pathname === '/v1/accounts' || url.pathname.startsWith('/v1/accounts/') || url.pathname === '/v1/kyc';
    const isCfVerifyPath = url.pathname.startsWith('/v1/cfverify/');
    const isPoolPath = url.pathname === '/v1/pool';
    if (isAccountsPath || isCfVerifyPath || isPoolPath) {
      return orNotFound(await handleAdmin(req, res, url, null, ctx, gone?.signal));
    }

    // 8. 审计与用量流水
    const isLogsPath = url.pathname === '/v1/operations' || url.pathname === '/v1/operations/clear'
      || url.pathname === '/v1/usage' || url.pathname === '/v1/usage/logs';
    if (isLogsPath) {
      return orNotFound(await handleLogs(req, res, url, ctx));
    }

    // 9. 核心模型与推理端点
    if (isInference) {
      return await handleInference(req, res, url, null, usage, ctx, gone);
    }

    return sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
  } catch (e) {
    const errorStatusFn = completionEngine?.completionErrorStatus || ctx.completionErrorStatus || defaultErrorStatus;
    if (usage) {
      usage.status ??= errorStatusFn(e);
      usage.error = e.message;
    }
    if (e?.name === 'AbortError') {
      console.log('[req] client disconnected -> upstream aborted');
      return;
    }
    if (res.headersSent || res.destroyed) {
      console.warn(`[req] ${String(e?.message || e).slice(0, 200)}（连接已断，跳过回写）`);
      return;
    }
    let msg = String(e?.message || e);
    const kind = e.kind;
    const code = errorStatusFn(e);

    let hint;
    let retryAfter;
    if (code === 429) {
      retryAfter = retryAfterSeconds(e.retryAt) ?? 2;
      if (kind === 'concurrency') {
        hint = '上游并发已满，请按 Retry-After 等待';
      } else if (/no eligible account/i.test(msg)) {
        // 不对外透露账号池规模与耗尽情况
        hint = 'Service busy, please retry later';
      } else if (e.resetsAt > Date.now()) {
        hint = '上游配额窗口未恢复，请按 Retry-After 等待';
      } else {
        hint = '上游正在限流，请按 Retry-After 等待';
      }
      if (isInference) msg = 'Rate limited. Please try again later.';
    } else if (code === 401) {
      hint = '所有账号登录态失效，请在账号池中更新已授权的会话'
        + '（401/403 连续 3 次的账号会被自动禁用 60 分钟，PATCH /v1/accounts/{id} {"enabled":true} 可立即恢复）';
    }

    // 推理路径的 5xx 错误脱敏：不向客户端暴露上游响应体 / DNS 错误 / 内部路径；完整信息保留在 usage.error 与本地日志
    if (isInference && code >= 500) {
      console.warn(`[req] 推理请求失败 (${code})，已对外脱敏: ${msg.slice(0, 300)}`);
      msg = 'Upstream request failed';
      hint = undefined;
    }

    return sendJson(res, code, {
      error: {
        message: msg,
        type: code === 401 ? 'authentication_error' : code === 429 ? 'rate_limit_error' : (code >= 400 && code < 500 ? 'invalid_request_error' : 'proxy_error'),
        hint,
      },
    }, retryAfter ? { 'retry-after': String(retryAfter) } : undefined);
  } finally {
    gone?.cleanup?.();
    if (usage) {
      const status = gone.signal.aborted ? 499 : (usage.status ?? res.statusCode);
      const error = status === 499 ? 'client disconnected' : usage.error || (status >= 400 ? http.STATUS_CODES[status] : '');
      const recordCompletionFn = completionEngine?.recordCompletion?.bind(completionEngine) || ctx.recordCompletion;
      if (recordCompletionFn) recordCompletionFn(usage, status, error);
    }
  }
}
