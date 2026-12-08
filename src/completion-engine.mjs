/**
 * completion-engine.mjs —— 核心推理与模型调度引擎
 *
 * 负责模型映射、工具规范化、上下文优化、上游请求体构建、SSE 流规范化、
 * 账号池智能调度与故障转移（Failover）以及首字前故障重试机制（Stream Recovery）。
 */
import { randomUUID } from 'node:crypto';
import {
  optimizeContext,
  estimateOverheadTokens,
  DEFAULT_MAX_CONTEXT_TOKENS,
} from './context-optimizer.mjs';
import {
  renderPrompt,
  textOf,
  pickEffort,
  countTokens,
  estimateInputTokens,
  cleanTerminalNoise,
  escapePromptMarkers,
} from './prompt-renderer.mjs';
import { normalizeTool } from './responses-api.mjs';
import { collectImages, uploadImages, hasImgBlocks } from './image-uploader.mjs';
import { validatedEvents } from './upstream-events.mjs';
import { getConversationKey, CONV_ROUTING } from './conversation-router.mjs';
import { prefixOf } from './usage-log.mjs';
import { sleep } from './accounts.mjs';
import {
  noteChallenge,
  clientGoneError,
  createConversation,
  callCompletion,
  upstreamError,
} from './claude-web-client.mjs';
import { recordUpstreamRateLimit, upstreamBackoffFor } from './upstream-backoff.mjs';

let _defaultEngine = null;

export function setDefaultEngine(engine) {
  _defaultEngine = engine;
}

export function getDefaultEngine() {
  return _defaultEngine;
}

/**
 * 将多模态消息及历史工具结果块转换为统一的 Chat Completion 消息列表
 */
export function messageToChat({ role, content }) {
  if (!Array.isArray(content)) return [{ role, content }];
  const payload = blocks => hasImgBlocks(blocks) ? blocks : textOf(blocks);
  if (role === 'assistant') {
    const calls = content.filter(b => b.type === 'tool_use').map(b => ({
      id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
    }));
    const bodyBlocks = calls.length ? content.filter(b => b.type !== 'tool_use') : content;
    return [{ role, content: payload(bodyBlocks), tool_calls: calls.length ? calls : undefined }];
  }
  if (role !== 'user' || !content.some(b => b.type === 'tool_result')) {
    return [{ role, content: payload(content) }];
  }
  const messages = [];
  let siblings = [];
  for (const block of content) {
    if (block.type !== 'tool_result') {
      siblings.push(block);
      continue;
    }
    if (siblings.length) messages.push({ role, content: payload(siblings) });
    siblings = [];
    messages.push({
      role: 'tool',
      tool_call_id: block.tool_use_id,
      is_error: block.is_error === true,
      content: payload(block.content),
    });
  }
  if (siblings.length) messages.push({ role, content: payload(siblings) });
  return messages;
}

/**
 * 映射请求模型名称至上游 Claude 支持的模型
 */
export function mapModel(m) {
  if (m != null && typeof m !== 'string') throw Object.assign(new Error('model must be a string'), { status: 400 });
  const s = (m || '').toLowerCase();
  if (s.includes('haiku')) return 'claude-haiku-5-5';
  // free 档没有 Opus / Fable 权限，统一映射到 Sonnet
  return 'claude-sonnet-5-5';
}

/**
 * 工具定义归一化：把各种协议形状统一成内部 function 形状
 */
export function mapTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const out = [];
  for (const t of tools) {
    const n = normalizeTool(t);
    if (!n) continue;
    out.push({ name: n.name, description: n.description, input_schema: n.parameters });
  }
  return out.length ? out : undefined;
}

/**
 * 上下文优化：修剪历史旧图片与冗长工具输出，大幅减小 prompt 体积
 */
export function prepareContext(body, pool = null) {
  const p = pool || (this instanceof CompletionEngine ? this.pool : null) || getDefaultEngine()?.pool;
  if (p?.data?.pruneContext !== false && Array.isArray(body?.messages)) {
    const maxToolChars = +(p?.data?.pruneMaxToolChars || 8000);
    let maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS;
    if (typeof p?.data?.maxContextTokens === 'number' && Number.isFinite(p.data.maxContextTokens) && p.data.maxContextTokens >= 0) {
      maxContextTokens = p.data.maxContextTokens;
    } else {
      const rawMaxCtx = String(process.env.MAX_CONTEXT_TOKENS ?? '').trim().toLowerCase();
      if (rawMaxCtx === '0' || rawMaxCtx === 'off' || rawMaxCtx === 'false') {
        maxContextTokens = 0;
      } else {
        const envCtx = rawMaxCtx !== '' ? Number(rawMaxCtx) : NaN;
        if (Number.isFinite(envCtx) && envCtx >= 8000) maxContextTokens = Math.floor(envCtx);
      }
    }
    const overheadTokens = estimateOverheadTokens({
      system: body.system,
      tools: body.tools,
      functions: body.functions,
    });
    return {
      ...body,
      messages: optimizeContext(body.messages, {
        keepRecentTurns: Math.max(2, +(p?.data?.pruneKeepRecentTools || 4)),
        maxImages: 3,
        maxChars: maxToolChars,
        maxContextTokens,
        overheadTokens,
        onCompacted: (info) => {
          console.log(`[context] 自动压缩上下文: ${info.beforeTokens} -> ${info.afterTokens} tokens (limit=${info.maxContextTokens}, stage=${info.stage}, msgs=${info.beforeMessages}->${info.afterMessages}, droppedTurns=${info.droppedUnits})`);
        },
      }),
    };
  }
  return body;
}

/**
 * 构建发往上游 Claude Web 的请求体
 */
export function buildUpstreamBody(body, model, { pool = null, tz = null } = {}) {
  const p = pool || (this instanceof CompletionEngine ? this.pool : null) || getDefaultEngine()?.pool;
  const timezone = tz || (this instanceof CompletionEngine ? this.tz : null) || getDefaultEngine()?.tz || process.env.TZ || 'Asia/Shanghai';
  const out = {
    prompt: renderPrompt(body, {
      pool: p,
      onPruned: ({ prunedCount, savedChars }) => {
        console.log(`[prune] 上下文智能瘦身: 修剪了 ${prunedCount} 处历史工具大输出, 节省约 ${savedChars} 字符 (~${Math.round(savedChars / 4)} Tokens)`);
      },
    }),
    model,
    parent_message_uuid: randomUUID(),
    timezone,
    attachments: [],
    files: [],
    rendering_mode: 'messages',
  };
  const rawTools = body.tools || (Array.isArray(body.functions) ? body.functions : null);
  const tools = mapTools(rawTools);
  if (tools) out.tools = tools;
  const effort = pickEffort(body, p);
  if (effort) out.effort = effort;
  return out;
}

/**
 * 收集来自上游校验事件的时间线与用量信息，并生成规范化流事件
 */
export async function* normalizeSse(stream, acct, ctx, pool = null, options = {}) {
  let textStr = '';
  let thinkStr = '';
  let jsonStr = '';
  let totals;
  function outputUsage() {
    if (!totals) {
      const text = countTokens(textStr), thinking = countTokens(thinkStr);
      totals = { text, thinking, output: text + thinking + countTokens(jsonStr) };
    }
    return totals;
  }
  let sawStopReason = false;
  let firstDeltaAt = null;
  let firstTextAt = null;
  let lastDeltaAt = null;
  let lastTextAt = null;

  try {
    for await (let ev of validatedEvents(stream, ctx?._tools, options)) {
      ctx?._turn?.observe(ev);
      if (ev.type === 'message_limit' && acct && pool) {
        pool.updateQuota(acct, ev.message_limit);
      }
      if (ev.type === 'message_start' && ctx) {
        if (ev.message?.uuid) ctx.parent_uuid = ev.message.uuid;
        ev = { ...ev, message: { ...ev.message, usage: { ...ev.message?.usage, input_tokens: ctx.input_tokens, output_tokens: 0 } } };
      }
      if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        const now = Date.now();
        const piece = (typeof d.text === 'string' ? d.text.length : 0) +
          (typeof d.partial_json === 'string' ? d.partial_json.length : 0) +
          (typeof d.thinking === 'string' ? d.thinking.length : 0) +
          (typeof d.summary?.summary === 'string' ? d.summary.summary.length : 0);
        if (piece) {
          if (firstDeltaAt == null) firstDeltaAt = now;
          lastDeltaAt = now;
          if (ctx && ctx.ttfb_ms == null) ctx.ttfb_ms = now - ctx.startedAt;
        }
        if (typeof d.text === 'string' && d.text) {
          textStr += d.text;
          if (firstTextAt == null) firstTextAt = now;
          lastTextAt = now;
        } else if (typeof d.partial_json === 'string' && d.partial_json) {
          jsonStr += d.partial_json;
        } else if (typeof d.thinking === 'string' && d.thinking) {
          thinkStr += d.thinking;
        } else if (typeof d.summary?.summary === 'string' && d.summary.summary) {
          thinkStr += d.summary.summary;
        }
      }
      if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
        sawStopReason = true;
        ev = { ...ev, usage: { ...ev.usage, input_tokens: ctx?.input_tokens || 0, output_tokens: outputUsage().output } };
      } else if (ev.type === 'message_stop' && !sawStopReason) {
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { input_tokens: ctx?.input_tokens || 0, output_tokens: outputUsage().output },
        };
      }
      yield ev;
    }
  } finally {
    const { text: textTokens, thinking: thinkTokens, output: outTokens } = outputUsage();
    // 仅当本次尝试确有产出时才累加（failover 时无产出的失败尝试不记账）
    if (acct && pool && outTokens > 0) {
      if (typeof pool.addTokens === 'function') pool.addTokens(acct, 0, outTokens);
      else if (typeof pool.noteTokens === 'function') pool.noteTokens(acct, 0, outTokens);
    }
    if (ctx) {
      const end = Date.now();
      ctx.output_tokens = outTokens;
      ctx.text_tokens = textTokens;
      ctx.think_tokens = thinkTokens;
      ctx.latency_ms = end - ctx.startedAt;

      ctx.gen_ms = (firstDeltaAt != null && lastDeltaAt != null) ? lastDeltaAt - firstDeltaAt : 0;
      ctx.write_ms = (firstTextAt != null && lastTextAt != null) ? lastTextAt - firstTextAt : 0;
      ctx.think_ms = (firstDeltaAt != null && firstTextAt != null) ? Math.max(0, firstTextAt - firstDeltaAt) : 0;
      ctx.idle_ms = (lastDeltaAt != null) ? Math.max(0, end - lastDeltaAt) : 0;

      const MIN_WIN = 100;
      ctx.tps = ctx.write_ms >= MIN_WIN ? (textTokens / (ctx.write_ms / 1000)) : 0;
      ctx.tps_e2e = ctx.gen_ms >= MIN_WIN ? (outTokens / (ctx.gen_ms / 1000)) : 0;
      const legacyWin = end - ctx.startedAt - (ctx.ttfb_ms ?? 0);
      ctx.tps_legacy = legacyWin >= MIN_WIN ? (outTokens / (legacyWin / 1000)) : 0;
    }
  }
}

/**
 * 根据异常类型映射 HTTP 响应状态码
 */
export function completionErrorStatus(e) {
  if (!e) return 500;
  if (e.name === 'AbortError') return 499;
  const kind = e.kind;
  return kind === 'challenge' || kind === 'transient' || kind === 'upstream_stream' ? 502
      : kind === 'rate_limit' || kind === 'concurrency' || e.status === 429 ? 429
      : kind === 'auth' || e.status === 401 || e.status === 403 ? 401
      : e.status >= 400 && e.status < 500 ? e.status : 500;
}

/**
 * 记录单次推理调用的用量日志
 */
export function recordCompletion(ctx, status, error = '', usage = null) {
  if (!ctx) return;
  ctx.status = status;
  ctx.ok = status >= 200 && status < 300;
  ctx.error = String(error).slice(0, 200);
  ctx.latency_ms = Date.now() - (ctx.startedAt || Date.now());
  if (usage?.record) usage.record(ctx);
}

/**
 * 判定事件是否已经产生了用户可见实质性输出或工具调用
 * @param {object} ev
 * @param {boolean} [includeThinking=false] - 是否将深度思考增量计入可见输出（流式恢复自愈时默认为 false，思考阶段断连仍可无缝重试换号）
 */
export function hasGeneratedOutput(ev, includeThinking = false) {
  if (!ev) return false;
  if (ev.type === 'content_block_start') {
    const block = ev.content_block || {};
    // 纯思考块开始 (type === 'thinking') 或空文本块尚未产生任何正文，不视为已产生实质性输出
    return block.type === 'tool_use' || (block.type === 'text' && !!block.text);
  }
  if (ev.type !== 'content_block_delta') return false;
  const delta = ev.delta || {};
  if (delta.type === 'text_delta' && !!delta.text) return true;
  if (delta.type === 'input_json_delta' && !!delta.partial_json) return true;
  if (includeThinking) {
    if (delta.type === 'thinking_delta' && !!delta.thinking) return true;
    if (delta.type === 'thinking_summary_delta' && !!delta.summary?.summary) return true;
  }
  return false;
}

/**
 * 判定事件是否为思考增量
 */
export function isThinkingOutput(ev) {
  if (!ev || ev.type !== 'content_block_delta') return false;
  const delta = ev.delta || {};
  return (delta.type === 'thinking_delta' && !!delta.thinking) ||
    (delta.type === 'thinking_summary_delta' && !!delta.summary?.summary);
}

/**
 * 等待并获取可用账号（带超时等待，让 429 冷却中的账号有机会恢复）
 * 兼容 (exclude, signal, preferredId, pool) 与 (pool, exclude, signal, preferredId) 两种调用形态
 */
export async function acquireAccount(arg1, arg2, arg3, arg4, retryDeadline = Infinity, checkAdmission = null, waitDeadline = Infinity) {
  let pool, exclude, signal, preferredId;
  if (arg1 && typeof arg1.acquire === 'function') {
    pool = arg1;
    exclude = arg2;
    signal = arg3;
    preferredId = arg4;
  } else {
    exclude = arg1;
    signal = arg2;
    preferredId = arg3;
    pool = arg4 || this?.pool || getDefaultEngine()?.pool;
  }
  if (!pool) return null;
  const waitMs = +(pool?.data?.waitTimeoutMs ?? pool?.opts?.waitTimeoutMs ?? 30000);
  const deadline = Math.min(Date.now() + waitMs, retryDeadline, waitDeadline);
  for (;;) {
    if (signal?.aborted || Date.now() >= retryDeadline) return null;
    checkAdmission?.();
    const a = pool.acquire(exclude, preferredId);
    if (a) return a;
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) return null;
    await sleep(Math.min(250, remaining));
  }
}

function makeRetryBudget(pool, attempts = 0) {
  const configured = Number(pool?.data?.maxFailover ?? pool?.opts?.maxFailover ?? 3);
  const window = Number(process.env.ACCOUNT_QUEUE_BUDGET_MS || 30_000);
  const maxFailover = Number.isFinite(configured) ? Math.min(20, Math.max(0, Math.floor(configured))) : 3;
  return { attempts, maxAttempts: 1 + maxFailover, windowMs: Number.isFinite(window) ? Math.max(0, window) : 30_000, deadline: Infinity };
}

function retryAllowed(budget) {
  return budget.attempts < budget.maxAttempts && Date.now() < budget.deadline;
}

/**
 * 429 自动换号开关（默认开启；设 FAILOVER_ON_429=0 恢复旧行为：429 直接上报客户端）。
 * 撞到限流的账号已被池停用（配额型进耗尽池 / 瞬时型进短冷却），池里往往还有大量新鲜账号；
 * 换号继续重试由 maxFailover 预算兜底，不会连环烧池。
 */
function failoverOn429() {
  return process.env.FAILOVER_ON_429 !== '0';
}

// Start the window after the first failure, not at the start of a healthy long generation.
function beginRetry(budget) {
  if (budget.deadline === Infinity) budget.deadline = Date.now() + budget.windowMs;
  return retryAllowed(budget);
}

const retryDelay = (ms, budget) => sleep(Math.min(ms, Math.max(0, budget.deadline - Date.now())));

/**
 * 挂载首字输出前的自动故障转移流包装器（Stream Recovery）
 */
export function attachStreamRecovery(run, body, model, signal, req, ctx, deps = {}) {
  const engine = (this instanceof CompletionEngine ? this : null) || deps.engine || getDefaultEngine();
  const pool = deps.pool || engine?.pool;
  const runCompletionFn = deps.runCompletion || engine?.runCompletion || runCompletion;
  const retryBudget = deps.retryBudget || makeRetryBudget(pool, 1);
  const failedIds = new Set(deps.excludedAccounts || []);
  if (run?.triedIds) for (const id of run.triedIds) failedIds.add(id);
  const convSession = getConversationKey(body, req);
  const convKey = deps.convKey ?? (convSession && `${req?.keyScope}:${convSession}`);
  let current = run;
  let consumed = false;
  const initialRelease = run.release;
  run.release = (...args) => current === run ? initialRelease(...args) : current.release(...args);
  run.events = () => {
    if (consumed) throw new Error('completion stream already consumed');
    consumed = true;
    return (async function* () {
      const isStream = Boolean(body?.stream);
      let committed = false;
      let retries = 0;
      let conflictRetries = 0;
      let pending = [];
      let pendingBytes = 0;
      for (;;) {
        try {
          for await (const event of normalizeSse(current.stream, current.account, ctx, pool, { signal })) {
            // HTTP 200 without output can still carry an in-band rate limit.
            if (event.type === 'message_stop' || hasGeneratedOutput(event)) current.confirmRecovery?.();
            // ping 事件属于保活心跳包，不携带实质回答内容，优先下发给下游以重置客户端 SSE idle 计时器
            if (event.type === 'ping') {
              yield event;
              continue;
            }
            // 流式模式下产生首个实质性可见输出才提交并开始向下游下发；
            // 思考阶段全量缓冲在 pending 中，若在此期间上游发生断流或超时，仍可保留无缝自动故障转移换号重试能力；
            // 非流式模式下全量缓冲保障整段重试自愈能力
            if (isStream && !committed && hasGeneratedOutput(event, false)) {
              for (const buffered of pending) yield buffered;
              pending = [];
              pendingBytes = 0;
              committed = true;
            }
            if (committed) yield event;
            else {
              const eventBytes = Buffer.byteLength(JSON.stringify(event));
              if (pending.length >= 8192 || pendingBytes + eventBytes > 8 * 1024 * 1024) {
                for (const buffered of pending) yield buffered;
                pending = [];
                pendingBytes = 0;
                committed = true;
                yield event;
              } else {
                pending.push(event);
                pendingBytes += eventBytes;
              }
            }
          }
          for (const buffered of pending) yield buffered;
          return;
        } catch (error) {
          if (/^(rate_limit_error|concurrent_limit_reached|exceeded_limit)$/i.test(String(error.errorType)) || error.rawError?.status === 429) {
            const limited = upstreamError(error.message, 429, JSON.stringify(error.rawError) || error.message);
            const now = Date.now();
            const resetsAt = limited.resetsAt > now && limited.resetsAt <= 8.64e15 ? limited.resetsAt : undefined;
            const isGeneric429 = limited.kind !== 'concurrency' && !resetsAt;
            const failed = current;
            if (failed.account?.id) failedIds.add(failed.account.id);
            const hasBackup = !pool || typeof pool.eligible !== 'function'
              ? true
              : pool.eligible(now, failedIds).length > 0;
            // 429 自动换号（首字输出前）：
            // 通用 429 且仍有可用备选账号（且非恢复探针）时，仅冷却当前账号并换号，绝不锁死全池；
            // 已向客户端提交过输出、无可用备选账号、探针失败或重试预算耗尽时，才触发全局退避上报。
            if (!committed && failoverOn429() && retries < 3 && !signal?.aborted
                && (!isGeneric429 || (!failed.isProbe && hasBackup)) && beginRetry(retryBudget)) {
              failed.release(false, limited, 'rate_limit', { accountOnly: true });
              if (ctx) { ctx.status = 429; ctx.error = limited.message; }
              if (convKey) CONV_ROUTING.delete(convKey);
              retries++;
              try {
                console.log(`[stream] rate limit on ${failed.account.label} -> 429 自动换号至备选账号 (第${retries}次)`);
                current = await runCompletionFn.call(engine, body, model, signal, req, ctx, [...failedIds], false, {
                  ...deps,
                  pool,
                  engine,
                  retryBudget,
                  convKey,
                });
                if (current?.triedIds) for (const id of current.triedIds) failedIds.add(id);
              } catch (retryError) {
                console.warn(`[stream] pre-output recovery unavailable: kind=${retryError?.kind || 'unknown'} status=${retryError?.status || 0}`);
                if (signal?.aborted) throw clientGoneError();
                if (retryError?.code === 'UPSTREAM_RATE_BACKOFF' || (retryError?.status === 429 && retryError?.retryAt)) {
                  throw retryError;
                }
                throw limited;
              }
              if (ctx) {
                delete ctx.status;
                ctx.error = '';
                ctx.ttfb_ms = null;
                ctx.gen_ms = 0;
                ctx.write_ms = 0;
                ctx.think_ms = 0;
                ctx.idle_ms = 0;
                ctx.tps = 0;
                ctx.tps_e2e = 0;
                ctx.tps_legacy = 0;
              }
              pending = [];
              pendingBytes = 0;
              continue;
            }
            failed.release(false, limited);
            if (ctx) { ctx.status = 429; ctx.error = limited.message; }
            if (convKey) CONV_ROUTING.delete(convKey);
            throw limited;
          }
          // 400 类上游错误（上下文超限等）换号重试没有意义，直接抛给客户端
          if (error.retryable === false || error.kind === 'error') {
            if (ctx && error.status) { ctx.status = error.status; ctx.error = error.message; }
            throw error;
          }
          const conflict = error.code === 'UPSTREAM_MESSAGE_CONFLICT';
          if (conflict) conflictRetries++;
          const isTransportOrStall = error.code === 'UPSTREAM_TRANSPORT_INTERRUPTED' ||
            error.code === 'UPSTREAM_STALLED' ||
            error.code === 'UPSTREAM_ERROR_EVENT' ||
            error.kind === 'transient' ||
            /stopped making progress|stalled|transport interrupted|fetch failed|timeout|upstream reported an error/i.test(error.message || '');
          if (committed || current.confirmRecovery || retries >= 3 || conflictRetries > 1 || signal?.aborted || error.kind === 'client_gone' ||
              (!conflict && !isTransportOrStall) || !beginRetry(retryBudget)) throw error;
          const failed = current;
          failed.release(false, error.message, 'neutral');
          retries++;
          try {
            console.log(`[stream] pre-output failure (${error.message || error.code}) on ${failed.account.label} -> 自动故障转移至备选账号 (第${retries}次)`);
            const nextExcluded = new Set(failedIds);
            if (failed.account?.id && !conflict) nextExcluded.add(failed.account.id);
            const others = pool ? pool.eligible(Date.now(), nextExcluded) : [];
            if (others.length > 0 && !conflict && failed.account?.id) failedIds.add(failed.account.id);
            current = await runCompletionFn.call(engine, body, model, signal, req, ctx, [...failedIds], false, {
              ...deps,
              pool,
              engine,
              retryBudget,
              convKey,
            });
            if (current?.triedIds) for (const id of current.triedIds) failedIds.add(id);
          } catch (retryError) {
            console.warn(`[stream] pre-output recovery unavailable: kind=${retryError?.kind || 'unknown'} status=${retryError?.status || 0}`);
            if (signal?.aborted) throw clientGoneError();
            if (retryError?.status === 429 || retryError?.kind === 'client_gone' || retryError?.kind === 'error') {
              if (ctx && retryError.status === 429) ctx.status = 429;
              throw retryError;
            }
            throw error;
          }
          // 重试是全新一次尝试：清掉上一次失败尝试残留的计时字段，否则 ttfb_ms 的 == null 守卫会沿用旧值
          if (ctx) {
            delete ctx.status;
            ctx.error = '';
            ctx.ttfb_ms = null;
            ctx.gen_ms = 0;
            ctx.write_ms = 0;
            ctx.think_ms = 0;
            ctx.idle_ms = 0;
            ctx.tps = 0;
            ctx.tps_e2e = 0;
            ctx.tps_legacy = 0;
          }
          pending = [];
          pendingBytes = 0;
        }
      }
    })();
  };
  return run;
}

/**
 * 核心：选一个账号跑一次 completion，失败自动换下一个账号（failover）
 */
export async function runCompletion(body, model, signal, req, ctx, excludedAccounts = [], withRecovery = true, deps = {}) {
  const engine = (this instanceof CompletionEngine ? this : null) || deps.engine || getDefaultEngine() || {};
  const pool = deps.pool || engine.pool;
  const usage = deps.usage || engine.usage;
  const keys = deps.keys || engine.keys;
  const legacyKeyObj = deps.legacyKeyObj || engine.legacyKeyObj;
  const tz = deps.tz || engine.tz || process.env.TZ || 'Asia/Shanghai';

  if (!pool) throw new Error('AccountPool is required for runCompletion');
  if (signal?.aborted) throw clientGoneError();
  const backoff = upstreamBackoffFor(pool);
  const retryBudget = deps.retryBudget || makeRetryBudget(pool);
  const waitMs = Number(pool.data?.waitTimeoutMs ?? pool.opts?.waitTimeoutMs ?? 30_000);
  const admissionDeadline = Date.now() + waitMs;

  const session = getConversationKey(body, req);
  const convKey = session && `${req?.keyScope}:${session}`;
  let preferredId = convKey ? CONV_ROUTING.get(convKey)?.accountId : null;

  const originalBody = body;
  body = prepareContext(body, pool);
  const bodyModified = Array.isArray(originalBody?.messages) && Array.isArray(body?.messages)
    && (body.messages.length !== originalBody.messages.length
      || body.messages.some((m, i) => m?.role !== originalBody.messages[i]?.role || m?.content !== originalBody.messages[i]?.content));
  const upBody = buildUpstreamBody(body, model, { pool, tz });
  const inputTokens = estimateInputTokens(upBody);
  const images = collectImages(body);
  const tried = new Set(excludedAccounts);
  let lastErr = null;
  let failovers = 0;
  let queueWaits = 0;
  let inplaceTransientWaits = 0;

  for (;;) {
    if (signal?.aborted) throw clientGoneError();
    if (!retryAllowed(retryBudget)) break;
    const deadline = Math.min(admissionDeadline, retryBudget.deadline);
    const targetPref = (preferredId && !tried.has(preferredId)) ? preferredId : null;
    let probe, acct;
    try {
      probe = await backoff.waitForAdmission(signal, deadline);
      const canWaitUntil = Math.min(Date.now() + retryBudget.windowMs, deadline);
      if (!pool.accounts().some(a => a.enabled && !a.sessionInvalid && a.sessionKey && a.org && !tried.has(a.id) &&
          Math.max(a.cooldownUntil || 0, a.exhaustedUntil || 0) <= canWaitUntil)) break;
      acct = await acquireAccount(pool, tried, signal, targetPref, retryBudget.deadline, () => backoff.check(probe), deadline);
    } catch (error) {
      if (signal?.aborted) throw clientGoneError();
      throw error;
    } finally {
      if (!acct) backoff.abandon(probe);
    }
    if (!acct) break;

    const sessionKey = acct.sessionKey;
    const admit = () => {
      if (signal?.aborted) throw clientGoneError();
      probe = backoff.admit(probe);
    };
    let turn = null;
    try {
      admit();
      retryBudget.attempts++;
      if (ctx) {
        ctx.attempts = (ctx.attempts || 0) + 1;
        Object.assign(ctx, {
          account_id: acct.id, account_label: acct.label, input_tokens: 0,
          conv_id: '', parent_uuid: '', reused_upstream: false,
        });
      }
      if (convKey) {
        CONV_ROUTING.set(convKey, { accountId: acct.id, at: Date.now() });
      }

      const pfx = prefixOf(body, JSON.stringify([req?.keyScope, acct.id]), model);
      const hist = (body.messages || []).filter(m => m.role !== 'system' && m.role !== 'developer');
      turn = !images.length && ctx && ctx.attempts === 1 && usage?.beginTurn
        ? usage.beginTurn(originalBody, req?.keyScope, acct.id, model, session) : null;
      if (ctx) {
        ctx._turn = turn;
        Object.assign(ctx, {
          _tools: upBody.tools || [], effort: upBody.effort || '',
          prefix_hash: pfx.hash, prefix_tokens: pfx.tokens, prefix_candidates: pfx.candidates,
        });
      }
      let reuse = turn?.parent;

      let conv, reqBody = upBody;
      if (images.length) {
        const up = await uploadImages(acct, images, signal);
        reqBody = { ...upBody, files: up.uuids };
        if (up.failed.length) {
          reqBody.prompt = `${upBody.prompt}\n\n[系统提示] 本次有 ${up.failed.length} 张图片上传失败，你无法看到它们：${up.failed.join('；')}`;
        }
        if (ctx) {
          ctx.image_files = up.uuids.length;
          if (up.failed.length) ctx.image_errors = up.failed.join('; ').slice(0, 200);
        }
        if (up.uuids.length) console.log(`[image] ${acct.label}: ${up.uuids.length} 张已上传, ${up.failed.length} 张失败`);
      }
      if (reuse) {
        conv = reuse.conv_id;
        const last = (originalBody.messages || []).at(-1) || hist[hist.length - 1];
        const rawReusePrompt = textOf(last?.content) || 'hi';
        reqBody = {
          ...upBody,
          prompt: escapePromptMarkers(cleanTerminalNoise(rawReusePrompt)) || 'hi',
          parent_message_uuid: reuse.parent_uuid,
        };
        if (ctx) ctx.reused_upstream = true;
      } else {
        admit();
        conv = await createConversation(acct, 'proxy', signal);
      }
      if (ctx) {
        ctx.conv_id = conv;
        ctx.input_tokens = inputTokens;
      }

      admit();
      let stream;
      try {
        stream = await callCompletion(acct, conv, reqBody, signal);
      } catch (callErr) {
        if (reuse && (callErr?.status === 404 || callErr?.status === 400)) {
          console.warn(`[reuse] stale conversation ${conv} (${callErr.status}), falling back to fresh conversation`);
          turn?.discard?.();
          reuse = null;
          if (ctx) ctx.reused_upstream = false;
          reqBody = upBody;
          admit();
          conv = await createConversation(acct, 'proxy', signal);
          if (ctx) ctx.conv_id = conv;
          admit();
          stream = await callCompletion(acct, conv, reqBody, signal);
        } else {
          throw callErr;
        }
      }
      let released = false;
      const activeTurn = turn;
      const isStaleOrFatalTurnErr = (why) => {
        if (!why) return false;
        const st = Number(why?.status);
        if (st === 400 || st === 404) return true;
        if (why?.code === 'UPSTREAM_MESSAGE_CONFLICT' || why?.code === 'UPSTREAM_FATAL_ERROR') return true;
        return /^upstream reported an error: \[(invalid_request_error|permission_error|authentication_error|billing_error|not_found_error)\]/.test(String(why?.message || why));
      };
      const release = (ok = true, why = '', kind = 'transient', opts = {}) => {
        if (released) return;
        released = true;
        if (!ok && why?.status === 429 && why.code !== 'UPSTREAM_RATE_BACKOFF') {
          activeTurn?.restore?.();
          if (opts.accountOnly) {
            const now = Date.now();
            const resetsAt = why.resetsAt > now && why.resetsAt <= 8.64e15 ? why.resetsAt : undefined;
            why.resetsAt = resetsAt;
            const cooldown = pool.fail(acct, why.kind, why.message, {
              resetsAt, reason: why.reason, retryAfterUntil: why.upstreamRetryAt,
            });
            why.retryAt = now + cooldown;
          } else {
            recordUpstreamRateLimit(pool, backoff, acct, why);
          }
          backoff.abandon(probe);
        } else {
          if (ok && !signal?.aborted) backoff.recovered(probe);
          else backoff.abandon(probe);
          releaseAccount(ok, why, kind);
        }
        if (req?.apiKey && keys && req.apiKey !== legacyKeyObj) {
          keys.noteTokens(req.apiKey, (ctx?.input_tokens || 0) + (ctx?.output_tokens || 0));
        }
      };
      const releaseAccount = (ok, why, kind) => {
        if (ok && !signal?.aborted) {
          if (reuse || !bodyModified) activeTurn?.save?.(conv);
          else activeTurn?.discard?.();
        } else if (isStaleOrFatalTurnErr(why)) {
          activeTurn?.discard?.();
        } else {
          activeTurn?.restore?.();
        }
        if (signal?.aborted) { pool.release(acct, false); }
        else if (ok) pool.release(acct, true);
        else if (kind === 'neutral') pool.release(acct, false);
        // 客户端断连不是上游故障：只释放占用，不计失败、不触发冷却
        else if (why?.kind === 'client_gone' || why === 'client disconnected' || why === 'client aborted') pool.release(acct, false);
        // 上下文超限等 400 类错误是请求本身的问题，不是账号故障：释放占用但不冷却
        else if (/^upstream reported an error: \[(invalid_request_error|permission_error|authentication_error|billing_error|not_found_error)\]/.test(String(why))) pool.release(acct, false);
        else pool.fail(acct, kind, why || 'stream failed');
        if (!ok && ctx) {
          if (ctx.status == null) ctx.status = /^upstream reported an error: \[(invalid_request_error|permission_error|authentication_error|billing_error|not_found_error)\]/.test(String(why)) ? 400 : 502;
          ctx.error = why;
        }
      };
      if (failovers > 0 || queueWaits > 0) {
        console.log(`[pool] ${failovers > 0 ? 'failover' : 'queued'} -> ${acct.label} (waits=${queueWaits})`);
      }
      if (ctx?.input_tokens && pool) {
        if (typeof pool.addTokens === 'function') pool.addTokens(acct, ctx.input_tokens, 0);
        else if (typeof pool.noteTokens === 'function') pool.noteTokens(acct, ctx.input_tokens, 0);
      }
      const run = {
        stream, upBody: reqBody, account: acct, release, ctx,
        isProbe: Boolean(probe), triedIds: new Set(tried),
      };
      if (probe) run.confirmRecovery = () => {
        backoff.recovered(probe);
        run.confirmRecovery = null;
      };
      const streamDeps = {
        ...deps,
        pool,
        runCompletion: engine?.runCompletion ? engine.runCompletion.bind(engine) : runCompletion,
        engine,
        retryBudget,
        excludedAccounts: [...tried],
        convKey,
      };
      return withRecovery ? attachStreamRecovery.call(engine, run, body, model, signal, req, ctx, streamDeps) : run;
    } catch (e) {
      if (turn) {
        if (e?.status === 404 || e?.status === 400 || e?.code === 'UPSTREAM_MESSAGE_CONFLICT') {
          turn.discard?.();
        } else {
          turn.restore?.();
        }
      }
      if (e?.status === 429 && e.code !== 'UPSTREAM_RATE_BACKOFF') {
        lastErr = e;
        const now = Date.now();
        const resetsAt = e.resetsAt > now && e.resetsAt <= 8.64e15 ? e.resetsAt : undefined;
        const isGeneric429 = e.kind !== 'concurrency' && !resetsAt;
        const hasBackup = pool.eligible(now, new Set([...tried, acct.id])).length > 0;
        // 通用 429 在仍有健康备选账号且非恢复探针时，仅冷却当前账号并换号重试，绝不锁死全池；
        // 仅当无备选账号、恢复探针撞限流、或重试预算耗尽时才触发全局 UpstreamBackoff。
        if (failoverOn429() && (!isGeneric429 || (!probe && hasBackup)) && !signal?.aborted && beginRetry(retryBudget)) {
          if (isGeneric429 || (!probe && hasBackup)) {
            e.resetsAt = resetsAt;
            const cooldown = pool.fail(acct, e.kind, e.message, {
              resetsAt, reason: e.reason, retryAfterUntil: e.upstreamRetryAt,
            });
            e.retryAt = now + cooldown;
          } else {
            recordUpstreamRateLimit(pool, backoff, acct, e);
          }
          backoff.abandon(probe);
          tried.add(acct.id);
          failovers++;
          if (convKey) {
            CONV_ROUTING.delete(convKey);
            if (preferredId === acct.id) preferredId = null;
          }
          await retryDelay(300 + Math.floor(Math.random() * 200), retryBudget);
          continue;
        }
        recordUpstreamRateLimit(pool, backoff, acct, e);
        backoff.abandon(probe);
        if (convKey) {
          CONV_ROUTING.delete(convKey);
          if (preferredId === acct.id) preferredId = null;
        }
        if (signal?.aborted) throw clientGoneError();
        throw e;
      }
      backoff.abandon(probe);
      if (e?.name === 'AbortError' || signal?.aborted) {
        pool.release(acct, false);
        throw clientGoneError();
      }
      if (e?.code === 'UPSTREAM_RATE_BACKOFF') {
        pool.release(acct, false);
        throw e;
      }
      lastErr = e;
      const kind = e.kind || 'error';
      if (kind === 'challenge') noteChallenge();
      if (e?.socketReset) {
        console.warn(`[pool] ${acct.label} socket reset (${e.message}) -> neutral release (不触发账号冷却), 换号或重试`);
        pool.release(acct, false);
      } else {
        const cool = pool.fail(acct, kind, e.message, { resetsAt: e.resetsAt, reason: e.reason, sessionKey });
        console.warn(`[pool] ${acct.label} ${kind} -> cooldown ${Math.round(cool / 1000)}s: ${String(e.message).slice(0, 160)}`);
      }
      if (probe || !e.retryable || !beginRetry(retryBudget)) break;
      if (kind === 'transient') {
        queueWaits++;
        const others = pool.eligible(Date.now(), tried).filter(a => a.id !== acct.id);
        if (others.length) {
          tried.add(acct.id);
          console.log(`[pool] ${acct.label} transient(${e.message}) -> 立即切换其他可用备选账号(剩${others.length}个)`);
          await retryDelay(50, retryBudget);
          continue;
        }
        inplaceTransientWaits++;
        if (inplaceTransientWaits > 3) {
          tried.add(acct.id);
          failovers++;
          console.log(`[pool] ${acct.label} transient(${e.message}) -> 原地等待已达 ${inplaceTransientWaits - 1} 次上限，跳过该账号`);
          continue;
        }
        await retryDelay(Math.min(5000, 500 * queueWaits), retryBudget);
        continue;
      }
      tried.add(acct.id);
      failovers++;
      if (convKey && preferredId === acct.id) {
        CONV_ROUTING.delete(convKey);
        preferredId = null;
      }
      await retryDelay(300, retryBudget);
    }
  }
  if (signal?.aborted) throw clientGoneError();
  throw lastErr || Object.assign(new Error('no eligible account (all cooling down or disabled)'),
    { kind: 'rate_limit', retryable: false, status: 429 });
}

/**
 * 获取可用模型列表
 */
export function modelList(upstreamModels) {
  const defaultModels = ['claude-sonnet-5-5', 'claude-haiku-5-5'];
  const baseModels = Array.isArray(upstreamModels) && upstreamModels.length ? upstreamModels : defaultModels;
  const ids = (process.env.MODELS
    ? process.env.MODELS.split(',')
    : baseModels
  ).map(s => s.trim()).filter(Boolean);
  const now = Math.floor(Date.now() / 1000);
  return ids.map(id => ({ id, object: 'model', created: now, owned_by: 'anthropic' }));
}

/**
 * CompletionEngine 核心引擎封装类
 */
export class CompletionEngine {
  constructor({ pool, usage, keys, legacyKeyObj, tz = process.env.TZ || 'Asia/Shanghai', getUpstream } = {}) {
    this.pool = pool;
    this.usage = usage;
    this.keys = keys;
    this.legacyKeyObj = legacyKeyObj;
    this.tz = tz;
    this.getUpstream = typeof getUpstream === 'function' ? getUpstream : (() => ({}));
    if (!_defaultEngine) {
      _defaultEngine = this;
    }
  }

  modelList() {
    const up = this.getUpstream();
    return modelList(up.models);
  }

  mapModel(m) {
    return mapModel(m);
  }

  mapTools(tools) {
    return mapTools(tools);
  }

  messageToChat(msg) {
    return messageToChat(msg);
  }

  prepareContext(body) {
    return prepareContext(body, this?.pool);
  }

  buildUpstreamBody(body, model) {
    return buildUpstreamBody(body, model, { pool: this?.pool, tz: this?.tz });
  }

  normalizeSse(stream, acct, ctx, options = {}) {
    return normalizeSse(stream, acct, ctx, this.pool, options);
  }

  completionErrorStatus(e) {
    return completionErrorStatus(e);
  }

  recordCompletion(ctx, status, error = '') {
    return recordCompletion(ctx, status, error, this.usage);
  }

  hasGeneratedOutput(ev) {
    return hasGeneratedOutput(ev);
  }

  isThinkingOutput(ev) {
    return isThinkingOutput(ev);
  }

  acquireAccount(exclude, signal, preferredId) {
    return acquireAccount(this.pool, exclude, signal, preferredId);
  }

  attachStreamRecovery(run, body, model, signal, req, ctx) {
    return attachStreamRecovery.call(this, run, body, model, signal, req, ctx, {
      pool: this.pool,
      engine: this,
      runCompletion: this.runCompletion.bind(this),
    });
  }

  runCompletion(body, model, signal, req, ctx, excludedAccounts = [], withRecovery = true, { retryBudget } = {}) {
    return runCompletion.call(this, body, model, signal, req, ctx, excludedAccounts, withRecovery, {
      retryBudget,
      pool: this.pool,
      usage: this.usage,
      keys: this.keys,
      legacyKeyObj: this.legacyKeyObj,
      tz: this.tz,
      engine: this,
    });
  }
}

/**
 * 创建 CompletionEngine 实例的工厂函数
 */
export function createCompletionEngine(options = {}) {
  return new CompletionEngine(options);
}
