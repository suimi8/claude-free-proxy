/**
 * magpie-claude-free-web —— magpie provider 插件入口
 *
 * 把 Claude Desktop 免费网页会话（claude.ai）变成 magpie 的 provider：
 *   - auth：每个账号粘贴一个 sessionKey（或整段 cookie），支持批量导入，org 自动发现
 *   - loader.fetch：接收 magpie 网关翻译好的 Anthropic Messages 请求，
 *     转成上游 /completion 载荷，流式返回标准 Anthropic SSE；另支持 /messages/count_tokens
 *   - 托管工具（可选）：代理侧 MCP / skills / tool_search 由插件代执行并续写
 *   - 预输出失败直接抛错，由 magpie 做跨账号 failover
 *
 * 模块只导出一个 default（OpenCode v1 形态），不要在这里导出其它函数。
 */
import {
  makeAccount,
  clientGoneError,
  cfStormStatus,
  configureCfStorm,
  extractSessionKey,
  keyFingerprint,
  resetCfStorm,
  collectImages,
} from './src/upstream.mjs';
import {
  messageToChat,
  mapModel,
  buildUpstreamBody,
  estimateInputTokens,
} from './src/protocol.mjs';
import {
  runAttempt,
  postProcessEvents,
  openCommittedStream,
  sseResponse,
  collectMessage,
  normalizeUpstreamError,
  prepareContextBody,
} from './src/stream.mjs';
import { createHostedToolkit } from './src/hosted/hosted.mjs';
import { wrapRunWithHostedTools } from './src/hosted/tool-loop.mjs';
import { probeUsage, noteUsageLimit, clearUsageCache } from './src/usage.mjs';
import { IMPORT_FROM, importSignInTexts } from './src/import-accounts.mjs';
import { verifyCfSingle, loginWithBrowser, openClaudeWebBrowser } from './src/cf-verify.mjs';
import { checkAccountKyc, formatKycSummary } from './src/kyc.mjs';
import { extractSessionId, createConversationReuseStore } from './src/conversation-reuse.mjs';
import { createMagpieWebTools } from './src/external-tools.mjs';

const PROVIDER_ID = 'claude-free';
const GATEWAY_BASE = 'https://claude-free.magpie-plugin.invalid/v1';
const CARD_ACTIONS = [
  { id: 'cf-verify', label: '过 CF 验证', confirm: '将弹出系统浏览器窗口完成 Cloudflare 验证并自动回写新 cookie 与 UA，确定继续？' },
  { id: 'kyc-check', label: '检查 KYC' },
  { id: 'open-web', label: '打开网页端' },
];
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORTS = new Set(EFFORT_LEVELS);
const VARIANTS = Object.fromEntries(
  EFFORT_LEVELS.map((level) => [level, { output_config: { effort: level } }])
);

const DEFAULT_MODELS = {
  'claude-sonnet-5-5': {
    name: 'Claude Sonnet 5.5 (Free Web)',
    limit: { context: 200000, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ['text', 'image'], output: ['text'] },
    attachment: true,
    variants: VARIANTS,
  },
  'claude-haiku-5-5': {
    name: 'Claude Haiku 5.5 (Free Web)',
    limit: { context: 200000, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ['text', 'image'], output: ['text'] },
    attachment: true,
    variants: VARIANTS,
  },
};

const DEFAULTS = {
  // 上游地址（镜像站可改）
  base: 'https://claude.ai',
  // 思考档位：low / medium / high / xhigh / max
  effort: 'max',
  // 时区（缺省取进程 TZ）
  timezone: null,
  // 上游代理（'auto' 跟随环境变量/系统代理，'direct' 直连，或具体代理 URL）
  proxy: 'auto',
  // 代理侧托管工具开关与配置
  hostedTools: false,
  mcpServers: [],
  skillsDirs: [],
  skillsEnabled: true,
  toolSearch: true,
  skillsIndex: false,
  // 托管工具单请求最多续写轮数
  maxSteps: 8,
  // 上下文瘦身与自动预算压缩
  pruneContext: true,
  pruneMaxToolChars: 8000,
  pruneKeepRecentTools: 4,
  pruneMaxImages: 3,
  maxContextTokens: 140_000,
  // 首个 thinking 块到来时即提交 SSE 流；默认关闭使思考阶段失败仍可跨账号重试
  commitOnThinking: false,
  // 收到 message_start/thinking 进度后预输出最多等待毫秒数；超时则先提交 SSE 并发 ping 保活，防 Codex 空闲断连
  commitWaitMs: 15_000,
  // Cloudflare challenge 连续触发阈值（达到后进入全池退避期）
  cfStormThreshold: 5,
  // 每个账号的并发上限（magpie.maxConcurrency 同义）
  maxConcurrency: 1,
  // 同一会话连续纯文本对话复用上游对话
  reuseConversation: false,
  reuseTtlMs: 5 * 60 * 1000,
  // 托管网页搜索与抓取工具开关与域名白名单
  webTools: false,
  allowedFetchHosts: [],
};

// 全局共享的进程退出清理集合，避免多次实例化插件重复挂 process listener 触发 MaxListenersExceededWarning
const ACTIVE_TOOLKITS = new Set();
let exitHooksInstalled = false;

function closeAllToolkits() {
  for (const tk of [...ACTIVE_TOOLKITS]) {
    ACTIVE_TOOLKITS.delete(tk);
    try { tk.close?.(); } catch {}
  }
}

function ensureExitHooks() {
  if (exitHooksInstalled || typeof process === 'undefined' || typeof process.on !== 'function') return;
  exitHooksInstalled = true;
  for (const sig of ['beforeExit', 'SIGINT', 'SIGTERM']) {
    process.on(sig, closeAllToolkits);
  }
}

function readMagpieOptions(input) {
  try {
    const raw = typeof input?.magpie?.options === 'function' ? input.magpie.options(PROVIDER_ID) : null;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

async function readBody(req, init) {
  const raw = init?.body;
  if (raw == null) {
    if (typeof Request !== 'undefined' && req instanceof Request) {
      return await req.clone().text();
    }
    return '';
  }
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return new TextDecoder('utf-8').decode(raw);
  if (raw instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(raw));
  if (typeof raw.getReader === 'function' || typeof raw.pipe === 'function' ||
      (typeof ReadableStream !== 'undefined' && raw instanceof ReadableStream)) {
    if (typeof raw.getReader === 'function') {
      const reader = raw.getReader();
      const decoder = new TextDecoder('utf-8');
      const chunks = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (typeof value === 'string') {
            const tail = decoder.decode();
            if (tail) chunks.push(tail);
            chunks.push(value);
          } else if (value != null) {
            chunks.push(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) chunks.push(tail);
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      return chunks.join('');
    }
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    for await (const chunk of raw) {
      if (typeof chunk === 'string') {
        const tail = decoder.decode();
        if (tail) chunks.push(tail);
        chunks.push(chunk);
      } else if (chunk != null) {
        chunks.push(decoder.decode(chunk, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) chunks.push(tail);
    return chunks.join('');
  }
  if (typeof raw[Symbol.asyncIterator] === 'function') {
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    for await (const chunk of raw) {
      if (typeof chunk === 'string') {
        const tail = decoder.decode();
        if (tail) chunks.push(tail);
        chunks.push(chunk);
      } else if (chunk != null) {
        chunks.push(decoder.decode(chunk, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) chunks.push(tail);
    return chunks.join('');
  }
  return String(raw);
}

function appendAnthropicSystem(system, extraText) {
  if (!extraText) return system;
  if (system == null || system === '') return extraText;
  if (typeof system === 'string') return `${system}\n\n${extraText}`;
  if (Array.isArray(system)) return [...system, { type: 'text', text: extraText }];
  return system;
}

function normalizeAnthropicRequest(body) {
  const outFmt = body.output_config?.format || body.output_format;
  const toolChoice = body.tool_choice;
  const tcType = typeof toolChoice === 'string' ? toolChoice : toolChoice?.type;
  let system = body.system;
  let tools = body.tools;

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

  const isStructuredOutput = Boolean(outFmt && (outFmt.type === 'json_schema' || outFmt.type === 'json_object'));
  const skipHostedTools =
    tcType === 'none' ||
    tcType === 'tool' ||
    (Array.isArray(body.tools) && body.tools.length === 0) ||
    isStructuredOutput;
  const disableToolCorrection = tcType === 'none' || isStructuredOutput;

  return { system, tools, tcType, outFmt, skipHostedTools, disableToolCorrection };
}

function errorWithStatus(e) {
  if (e instanceof Error) return e;
  const err = new Error(typeof e === 'string' ? e : JSON.stringify(e));
  err.status = 502;
  err.kind = 'transient';
  err.retryable = true;
  return err;
}

function isAbortLike(e) {
  return e?.name === 'AbortError' || e?.kind === 'client_gone';
}

/**
 * 预输出失败统一转成 Anthropic error JSON + 对应 HTTP 状态码：
 * AI SDK 会把它转成带 statusCode 的 APICallError，magpie 按状态码做跨账号 failover
 * （429 换号、401 要求重登、403 冷却、502/503 瞬时/退避重试）。
 */
function anthropicErrorResponse(e) {
  const err = errorWithStatus(normalizeUpstreamError(e));
  const raw = Number.isFinite(+err.status) && +err.status >= 400 ? Math.min(599, Math.floor(+err.status)) : 502;
  // 按错误类别决定 magpie 的换号语义，而不是照搬上游状态码：
  //  - challenge / cf_storm（Cloudflare）：503，提示风控退避或换账号
  //  - transient / upstream_stream：可重试，用 502 让网关换账号
  //  - 429：限流/并发，保持 429（magpie 据此冷却并换号）
  //  - session_invalid / auth：401，提示重新登录（仅 session_invalid 标记凭据失效）
  //  - 其余 4xx（请求本身有问题）：原样返回，换号无意义
  let status = raw;
  if (err.kind === 'challenge' || err.kind === 'cf_storm') status = 503;
  else if (err.kind === 'transient' || err.kind === 'upstream_stream') status = 502;
  else if (err.kind === 'rate_limit' || err.kind === 'concurrency') status = 429;
  else if (err.kind === 'session_invalid' || err.kind === 'auth') status = 401;
  else if (raw === 499) status = 502;
  const type = status === 429 ? 'rate_limit_error'
    : status === 401 ? 'authentication_error'
    : status === 403 ? 'permission_error'
    : status === 404 ? 'not_found_error'
    : status === 400 ? 'invalid_request_error'
    : 'api_error';
  const headers = { 'content-type': 'application/json' };
  if (err.kind !== 'session_invalid') {
    headers['X-Magpie-Sign-In'] = 'kept';
  }
  const until = Math.max(Number(err.resetsAt) || 0, Number(err.upstreamRetryAt) || 0);
  const now = Date.now();
  if (until > now) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil((until - now) / 1000)));
  } else if (err.kind === 'concurrency') {
    headers['Retry-After'] = '5';
  } else if (status === 429) {
    headers['Retry-After'] = '15';
  }
  return new Response(JSON.stringify({
    type: 'error',
    error: { type, message: String(err.message || err).slice(0, 500) },
  }), { status, headers });
}

export default {
  id: PROVIDER_ID,
  server: ClaudeFreeWebPlugin,
};

async function ClaudeFreeWebPlugin(input, options = {}) {
  if (options?.cfStormThreshold !== undefined) {
    configureCfStorm({ threshold: Number(options.cfStormThreshold) });
  }

  function currentOptions() {
    return { ...DEFAULTS, ...(options || {}), ...readMagpieOptions(input) };
  }

  const initOpts = currentOptions();
  const reuseStore = createConversationReuseStore({
    ttlMs: Number.isFinite(+initOpts?.reuseTtlMs) && +initOpts.reuseTtlMs > 0
      ? +initOpts.reuseTtlMs
      : DEFAULTS.reuseTtlMs,
  });

  // 托管工具宿主：按当前配置签名懒创建，选项热更新时关闭旧实例并重建
  let toolkit = null;
  let toolkitSig = '';

  function closeToolkit() {
    if (!toolkit) return;
    ACTIVE_TOOLKITS.delete(toolkit);
    try { toolkit.close?.(); } catch {}
    toolkit = null;
    toolkitSig = '';
  }

  function getToolkit(curOpts = currentOptions()) {
    const cfg = {
      hostedTools: curOpts.hostedTools === true,
      mcpServers: curOpts.mcpServers,
      skillsDirs: curOpts.skillsDirs,
      skillsEnabled: curOpts.skillsEnabled !== false,
      toolSearch: curOpts.toolSearch !== false,
      skillsIndex: curOpts.skillsIndex === true,
      webTools: curOpts.webTools === true,
      allowedFetchHosts: curOpts.allowedFetchHosts,
      proxy: curOpts.proxy,
    };
    let sig;
    try { sig = JSON.stringify(cfg); } catch { sig = String(Math.random()); }
    if (toolkit && sig === toolkitSig) return toolkit;
    closeToolkit();
    ensureExitHooks();
    toolkit = createHostedToolkit({ settings: { tools: cfg } });
    toolkitSig = sig;
    ACTIVE_TOOLKITS.add(toolkit);
    return toolkit;
  }

  async function parseMessagesRequest(req, init) {
    const signal = init?.signal ?? (typeof Request !== 'undefined' && req instanceof Request ? req.signal : undefined);
    if (signal?.aborted) throw clientGoneError();

    let body;
    try {
      body = JSON.parse(await readBody(req, init));
    } catch (e) {
      if (isAbortLike(e)) throw e;
      return { error: anthropicErrorResponse(Object.assign(new Error('invalid JSON body'), { status: 400 })) };
    }
    if (!body || typeof body !== 'object') {
      return { error: anthropicErrorResponse(Object.assign(new Error('request body must be an object'), { status: 400 })) };
    }

    const validContent = (content) => typeof content === 'string' || (Array.isArray(content) &&
      content.every(block => block && typeof block === 'object' && !Array.isArray(block)));
    if (!Array.isArray(body.messages) || !body.messages.length ||
        body.messages.some(m => !validContent(m?.content))) {
      return {
        error: anthropicErrorResponse(Object.assign(
          new Error('messages[].content must be a string or an array of blocks'), { status: 400 })),
      };
    }
    return { body, signal };
  }

  /**
   * 完整推理管线：Anthropic Messages 内部体 -> 上游 -> 事件流。
   * 返回 { events, ctx, upBody, model }；预输出失败直接抛错。
   */
  async function buildRun(secret, internalBody, { signal, metadata, curOpts, tk, reuseTurn = null, includeSkills = true }) {
    const optsNow = curOpts || currentOptions();
    const toolkitNow = tk || getToolkit(optsNow);
    const acct = makeAccount(secret, {
      base: metadata?.base || optsNow.base,
      ua: metadata?.ua,
      org: metadata?.org,
      proxy: metadata?.proxy || optsNow.proxy,
    });
    // 批量导入时保存了 org，直接使用；否则 ensureOrg 会自动发现并缓存
    if (metadata?.org && typeof metadata.org === 'string') acct.org = metadata.org;
    let skillsSection = '';
    if (includeSkills) {
      try { skillsSection = await toolkitNow.promptSection(); } catch { /* 技能索引失败不阻断 */ }
    }
    const runOptions = {
      ...optsNow,
      timezone: optsNow.timezone || process.env.TZ || undefined,
      _skillsSection: skillsSection,
    };
    const { events, ctx, upBody, model } = await runAttempt({
      acct,
      internalBody,
      options: runOptions,
      signal,
      onMessageLimit: (limit) => noteUsageLimit(secret, limit),
      reuseTurn,
    });
    const declaredToolNames = (upBody.tools || []).map(t => t?.name).filter(Boolean);
    const thinkingDisabled = Boolean(
      internalBody?.thinking?.type === 'disabled' ||
      (typeof internalBody?.reasoning_effort === 'string' && /^(none|off)$/i.test(internalBody.reasoning_effort.trim()))
    );
    const eventsOut = postProcessEvents(events, {
      declaredToolNames,
      modelName: model,
      ctx,
      signal,
      thinkingDisabled,
    });
    return { events: eventsOut, ctx, upBody, model, release: () => {} };
  }

  /**
   * 本地估算输入 token（/v1/messages/count_tokens）。
   */
  async function handleCountTokens(req, init) {
    const parsed = await parseMessagesRequest(req, init);
    if (parsed.error) return parsed.error;
    const body = parsed.body;
    const curOpts = currentOptions();
    const model = mapModel(body.model);
    const { system, tools } = normalizeAnthropicRequest(body);
    const internal = {
      model: body.model,
      thinking: body.thinking,
      effort: body.output_config?.effort,
      reasoning_effort: body.reasoning_effort,
      system,
      messages: body.messages.flatMap(messageToChat),
      tools,
    };
    const { body: prepared, pruneEnabled, pruneMaxChars, pruneKeepRecent } = prepareContextBody(internal, {
      ...curOpts,
      _silent: true,
    });
    const upBody = buildUpstreamBody(prepared, model, {
      tz: curOpts.timezone || process.env.TZ || undefined,
      effortDefault: curOpts.effort,
      pruneEnabled,
      pruneMaxChars,
      pruneKeepRecent,
    });
    return new Response(JSON.stringify({ input_tokens: estimateInputTokens(upBody) }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-token-count-source': 'local-estimate',
      },
    });
  }

  /**
   * magpie 网关 -> 插件 fetch 的入口：req 是 baseURL 拼好的 URL/Request，
   * body 是 Anthropic Messages JSON。
   */
  async function handleGatewayRequest(secret, req, init, metadata) {
    const signal = init?.signal ?? (typeof Request !== 'undefined' && req instanceof Request ? req.signal : undefined);
    if (signal?.aborted) throw clientGoneError();

    const storm = cfStormStatus();
    if (storm?.active) {
      const until = Number(storm.resetsAt || storm.until || storm.untilMs ||
        (storm.remainingMs ? Date.now() + storm.remainingMs : 0)) || 0;
      return anthropicErrorResponse(Object.assign(
        new Error(storm.reason || 'Cloudflare challenge storm backoff active'),
        { status: 503, kind: 'cf_storm', resetsAt: until, upstreamRetryAt: until }
      ));
    }

    const parsed = await parseMessagesRequest(req, init);
    if (parsed.error) return parsed.error;
    const body = parsed.body;

    const curOpts = currentOptions();
    const tk = getToolkit(curOpts);

    const reqHeaders = new Headers(
      init?.headers ?? (typeof Request !== 'undefined' && req instanceof Request ? req.headers : undefined)
    );
    const headerEffort = reqHeaders.get('x-magpie-effort')?.trim().toLowerCase();

    let effort = body.output_config?.effort;
    let reasoningEffort = body.reasoning_effort;
    let thinking = body.thinking;
    if (headerEffort) {
      if (headerEffort === 'none' || headerEffort === 'off') {
        effort = undefined;
        reasoningEffort = headerEffort;
        thinking = { type: 'disabled' };
      } else if (headerEffort === 'minimal') {
        effort = 'low';
      } else if (EFFORTS.has(headerEffort)) {
        effort = headerEffort;
      }
    }
    const thinkingDisabled = Boolean(
      thinking?.type === 'disabled' ||
      (typeof reasoningEffort === 'string' && /^(none|off)$/i.test(reasoningEffort.trim()))
    );

    const isStream = body.stream === true;
    const { system, tools, skipHostedTools, disableToolCorrection } = normalizeAnthropicRequest(body);

    // Anthropic Messages -> 内部 Chat 消息（tool_use/tool_result 展开为 tool_calls/tool 消息）
    const internal = {
      model: body.model,
      stream: isStream,
      thinking,
      effort,
      reasoning_effort: reasoningEffort,
      system,
      messages: body.messages.flatMap(messageToChat),
      tools,
    };

    // 先记录客户端自己声明的工具名（在追加托管工具之前）：即便后续注入失败，
    // 代理也不能"代执行"与客户端同名的工具
    const clientToolNames = new Set((internal.tools || [])
      .map(t => (typeof t === 'string' ? '' : (t?.name || t?.function?.name || '')))
      .filter(Boolean));

    // 托管工具声明并入（客户端同名或末段同名工具优先，防覆盖）
    let hosted = null;
    let hostedDecls = [];
    if (tk.enabled && !skipHostedTools) {
      hosted = tk;
      try {
        hostedDecls = await hosted.declarations();
      } catch (e) {
        console.warn(`[hosted] 声明获取失败: ${String(e?.message || e).slice(0, 160)}`);
        hostedDecls = [];
      }
      const lastSeg = (n) => {
        const s = String(n || '');
        const i = s.lastIndexOf('__');
        return (i >= 0 ? s.slice(i + 2) : s).toLowerCase();
      };
      const existingSegs = new Set([...clientToolNames].map(lastSeg));
      const merged = [...(internal.tools || [])];
      let dropped = 0;
      for (const d of hostedDecls) {
        if (!d || typeof d.name !== 'string' || !d.name) continue;
        if (clientToolNames.has(d.name) || existingSegs.has(lastSeg(d.name))) {
          dropped++;
          continue;
        }
        merged.push(d);
      }
      if (dropped > 0) console.log(`[hosted] 跳过 ${dropped} 个与客户端声明重复的托管工具`);
      internal.tools = merged.length ? merged : undefined;
    }

    const sessionId = extractSessionId(reqHeaders);
    const reuseTurn = reuseStore.beginTurn(internal, {
      accountKey: keyFingerprint(extractSessionKey(secret)),
      model: mapModel(internal.model),
      session: sessionId,
      enabled: curOpts.reuseConversation === true,
      hasImages: collectImages(internal).length > 0,
    });

    const first = await buildRun(secret, internal, {
      signal,
      metadata,
      curOpts,
      tk,
      reuseTurn,
      includeSkills: !skipHostedTools,
    });

    const allowToolCorrection = clientToolNames.size > 0 && !disableToolCorrection;
    let finalEvents = first.events;
    if (hosted?.enabled || allowToolCorrection) {
      // tool-loop 约定 run.events 是返回生成器的函数，rerun 结果同样要包一层
      const asRun = (r) => ({ ...r, events: () => r.events });
      const wrapped = wrapRunWithHostedTools(asRun(first), {
        rerun: async (nextBody) => asRun(await buildRun(secret, nextBody, {
          signal,
          metadata,
          curOpts,
          tk,
          includeSkills: !skipHostedTools,
        })),
        execute: (name, args, info) => (hosted?.enabled
          ? hosted.execute(name, args, { ...(info || {}), signal })
          : Promise.resolve(null)),
        isHosted: (name) => Boolean(hosted?.enabled && !clientToolNames.has(name) && hosted.isHosted(name)),
        body: internal,
        ctx: { _tools: first.upBody?.tools || [] },
        maxSteps: curOpts.maxSteps,
        maxCorrectionRetries: allowToolCorrection ? 2 : 0,
        throwOnPreOutputRerunError: true,
        warn: (msg) => console.warn(String(msg).slice(0, 300)),
      });
      finalEvents = wrapped.events();
    }

    if (!isStream) {
      // 非流式：消费完整事件流；任何失败在返回前抛出/转换
      let message;
      try {
        message = await collectMessage(finalEvents, { model: first.model, signal, thinkingDisabled });
      } catch (e) {
        if (isAbortLike(e)) throw e;
        return anthropicErrorResponse(e);
      }
      return new Response(JSON.stringify(message), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // 预输出提交：首个实质输出之前失败 -> 转 error Response 给 magpie 换号 failover
    const state = await openCommittedStream(finalEvents, {
      maxBuffered: 8192,
      commitOnThinking: curOpts.commitOnThinking === true,
      maxWaitMs: Number.isFinite(+curOpts.commitWaitMs) ? Math.max(0, +curOpts.commitWaitMs) : DEFAULTS.commitWaitMs,
      signal,
    });
    if (!state.ok) {
      if (isAbortLike(state.error)) throw state.error;
      return anthropicErrorResponse(state.error);
    }
    return sseResponse(state.events, { signal });
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const prev = cfg.provider[PROVIDER_ID] || {};
      const prevModels = prev.models || {};
      const mergedModels = { ...prevModels };
      for (const [id, def] of Object.entries(DEFAULT_MODELS)) {
        const existing = prevModels[id] || {};
        mergedModels[id] = {
          ...def,
          ...existing,
          limit: { ...def.limit, ...(existing.limit || {}) },
          modalities: { ...def.modalities, ...(existing.modalities || {}) },
          variants: { ...def.variants, ...(existing.variants || {}) },
        };
      }
      cfg.provider[PROVIDER_ID] = {
        name: 'Claude Free (Desktop Web)',
        npm: '@ai-sdk/anthropic', // magpie 把任意 agent 的请求翻译成 Anthropic Messages
        api: GATEWAY_BASE,
        ...prev,
        models: mergedModels,
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: Number.isFinite(+initOpts.maxConcurrency) && +initOpts.maxConcurrency >= 1
        ? Math.min(1000, Math.floor(+initOpts.maxConcurrency)) : DEFAULTS.maxConcurrency,
      options: [
        {
          key: 'hostedTools',
          type: 'boolean',
          label: 'Hosted tools (MCP / skills / tool_search)',
          description: 'Execute configured MCP servers, load_skill, and tool_search inside the plugin and continue generation.',
          labels: { zh: '代理侧托管工具（MCP / skills / tool_search）' },
          descriptions: { zh: '开启后由插件代执行配置的 MCP 服务、load_skill 与 tool_search 并自动回灌续写。' },
          default: false,
        },
        {
          key: 'pruneContext',
          type: 'boolean',
          label: 'Context pruning & auto-compaction',
          description: 'Fold old large tool outputs, trim excess historical images, and auto-compact older turns when exceeding maxContextTokens.',
          labels: { zh: '上下文瘦身与自动压缩' },
          descriptions: { zh: '折叠较早的大体积工具输出、修剪过多历史图片，并在超出 maxContextTokens 预算时自动压缩早期轮次上下文。' },
          default: true,
        },
        {
          key: 'skillsIndex',
          type: 'boolean',
          label: 'Inject skills index into system prompt',
          description: 'Append the skills summary list to the system prompt when hosted skills are enabled.',
          labels: { zh: '系统提示注入技能索引' },
          descriptions: { zh: '开启托管技能后，把技能摘要列表附加到系统提示中（默认仅在 load_skill 描述中列出）。' },
          default: false,
        },
        {
          key: 'commitOnThinking',
          type: 'boolean',
          label: 'Commit SSE stream on thinking',
          description: 'Treat the first thinking delta as committed output (disabled by default so thinking-phase stalls/drops return 502 and fail over to another account).',
          labels: { zh: '思考阶段即提交 SSE 流' },
          descriptions: { zh: '默认关闭：思考阶段卡死或断流时返回 502 自动切换账号重试；开启后则在首个 thinking 增量到达时立即提交 SSE 流。' },
          default: false,
        },
        {
          key: 'reuseConversation',
          type: 'boolean',
          label: 'Reuse upstream conversations',
          description: 'Reuse the upstream claude.ai conversation for consecutive plain-text turns in the same session, sending only the latest user message.',
          labels: { zh: '复用上游对话' },
          descriptions: { zh: '同一会话连续纯文本多轮对话时复用上游对话，仅发送最新一条用户消息与 parent_message_uuid。' },
          default: false,
        },
        {
          key: 'webTools',
          type: 'boolean',
          label: 'Enable hosted web search & fetch tools',
          description: 'Expose built-in web_search and web_fetch when hostedTools is enabled.',
          labels: { zh: '启用托管网页搜索与抓取工具' },
          descriptions: { zh: '开启托管工具后，额外提供内置的 web_search 与 web_fetch（带 SSRF 防护与域名白名单）。' },
          default: false,
        },
      ],
      methods: [
        {
          type: 'api',
          label: 'Claude sessionKey（或整段 cookie）',
          labels: { zh: 'Claude sessionKey（或整段 cookie）' },
          placeholder: 'sk-ant-sid01-…（也可粘贴整段 cookie，org 自动发现）',
        },
        {
          type: 'oauth',
          label: 'Browser sign-in / Cloudflare capture',
          labels: { zh: '浏览器登录 / 过 CF 抓取完整 Cookie' },
          async authorize() {
            const curOpts = currentOptions();
            return {
              url: '',
              instructions: '将弹出系统 Chrome/Edge 浏览器窗口打开 claude.ai/login，请完成登录与 Cloudflare 验证；捕获到有效凭据后自动保存。',
              method: 'auto',
              async callback() {
                const r = await loginWithBrowser({ base: curOpts.base, proxy: curOpts.proxy });
                if (!r.ok) return { type: 'failed', error: r.message || '浏览器登录未完成' };
                return {
                  type: 'success',
                  provider: PROVIDER_ID,
                  key: r.cookie,
                  ...(r.email ? { accountId: r.email } : {}),
                  metadata: {
                    ...(r.org ? { org: r.org } : {}),
                    ...(r.ua ? { ua: r.ua } : {}),
                    base: curOpts.base,
                  },
                };
              },
            };
          },
        },
      ],
      importFrom: IMPORT_FROM.en,
      importFroms: IMPORT_FROM.froms,
      import: (texts, { signal } = {}) => importSignInTexts(Array.isArray(texts) ? texts : [texts], { signal }),
      async loader(getAuth) {
        const initAuth = await getAuth();
        if (initAuth?.type !== 'api' || !initAuth.key) return {};
        return {
          baseURL: GATEWAY_BASE,
          apiKey: 'claude-free-web',
          async fetch(req, init) {
            try {
              const latest = (await getAuth()) ?? initAuth;
              if (latest?.type !== 'api' || !latest.key) {
                return anthropicErrorResponse(Object.assign(new Error('not signed in'), { status: 401, kind: 'session_invalid' }));
              }
              const rawUrl = typeof req === 'string' ? req : (req instanceof URL ? req.href : req?.url || '');
              let pathname = '';
              if (rawUrl) {
                try { pathname = new URL(rawUrl, GATEWAY_BASE).pathname; } catch { pathname = ''; }
              }
              if (/\/messages\/count_tokens\/?$/.test(pathname)) {
                return await handleCountTokens(req, init);
              }
              if (!pathname || /\/messages\/?$/.test(pathname)) {
                return await handleGatewayRequest(latest.key, req, init, latest.metadata);
              }
              return anthropicErrorResponse(Object.assign(new Error(`unsupported endpoint: ${pathname}`), { status: 404 }));
            } catch (e) {
              // 客户端取消原样上抛；其余失败统一转成带状态码的 Anthropic error Response，
              // 让 AI SDK/magpie 能按 statusCode 做跨账号 failover
              if (isAbortLike(e)) throw e;
              return anthropicErrorResponse(e);
            }
          },
        };
      },
      // magpie 专属：额度窗口（5h / 7d 利用率），带 10 分钟缓存
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api' || !auth.key) return { error: 'not signed in', windows: [], signIn: 'kept' };
        const curOpts = currentOptions();
        const res = await probeUsage(auth.key, {
          base: auth.metadata?.base || curOpts.base,
          ua: auth.metadata?.ua,
          org: auth.metadata?.org,
          proxy: auth.metadata?.proxy || curOpts.proxy,
          timezone: curOpts.timezone || undefined,
        });
        return input?.magpie?.cardActions ? { ...res, actions: CARD_ACTIONS } : res;
      },
      async action(getAuth, id, provider) {
        const auth = await getAuth();
        if (auth?.type !== 'api' || !auth.key) {
          return { outcome: 'failed', message: '当前账号未登录' };
        }
        const curOpts = currentOptions();
        const base = auth.metadata?.base || curOpts.base;
        const proxy = auth.metadata?.proxy || curOpts.proxy;

        if (id === 'kyc-check') {
          const r = await checkAccountKyc(auth.key, { base, ua: auth.metadata?.ua, proxy });
          return { outcome: r.ok ? 'done' : 'failed', message: formatKycSummary(r) };
        }

        if (id === 'cf-verify') {
          const r = await verifyCfSingle({
            accountId: auth.accountId || 'claude-free',
            sessionKey: auth.key,
            base,
            proxy,
          });
          if (!r.ok) {
            return {
              outcome: r.state === 'cancelled' || r.state === 'closed' ? 'cancelled' : 'failed',
              message: r.message || '过 CF 验证未完成',
            };
          }
          const nextAuth = {
            ...auth,
            key: r.cookie,
            ...(r.email && !auth.accountId ? { accountId: r.email } : {}),
            metadata: {
              ...(auth.metadata || {}),
              ...(r.org ? { org: r.org } : {}),
              ...(r.ua ? { ua: r.ua } : {}),
              base,
            },
          };
          if (typeof input?.client?.auth?.set === 'function') {
            try {
              await input.client.auth.set({ path: { id: provider?.id ?? PROVIDER_ID }, body: nextAuth });
            } catch (e) {
              return { outcome: 'failed', message: `保存新凭据失败: ${e?.message || e}` };
            }
          }
          resetCfStorm();
          clearUsageCache();
          return {
            outcome: 'done',
            message: `✅ cf_clearance 已更新（org=${r.org || '-'}，plan=${r.plan || '-'}）`,
          };
        }

        if (id === 'open-web') {
          try {
            const r = await openClaudeWebBrowser({
              sessionKey: extractSessionKey(auth.key),
              org: auth.metadata?.org || '',
              cookie: auth.key,
              ua: auth.metadata?.ua || '',
              proxy,
              targetUrl: `${String(base || 'https://claude.ai').replace(/\/+$/, '')}/new`,
            });
            return { outcome: 'done', message: `已在 ${r.browser} 中打开网页端（PID=${r.pid}）` };
          } catch (e) {
            return { outcome: 'failed', message: e?.message || String(e) };
          }
        }

        return { outcome: 'failed', message: `未知操作: ${id}` };
      },
    },

    tool: (() => {
      const baseTools = createMagpieWebTools();
      const wrapDynamic = (toolName) => ({
        ...baseTools[toolName],
        async execute(args, ctx) {
          const curOpts = currentOptions();
          const liveTools = createMagpieWebTools({
            allowedFetchHosts: curOpts.allowedFetchHosts,
            proxy: curOpts.proxy,
          });
          return liveTools[toolName].execute(args, ctx);
        },
      });
      return {
        web_search: wrapDynamic('web_search'),
        web_fetch: wrapDynamic('web_fetch'),
      };
    })(),

    provider: {
      id: PROVIDER_ID,
      async models(provider) {
        // 模型列表静态声明于 config；账号侧无独立模型目录
        return provider?.models || {};
      },
    },

    dispose() {
      closeToolkit();
      reuseStore.clear();
    },
  };
}
