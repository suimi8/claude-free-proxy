/**
 * stream.mjs —— 插件侧流式管线
 *
 * runAttempt：单账号一次上游补全（图片上传 → 建会话 → completion → 事件校验 + 用量记账）。
 * postProcessEvents：/v1/messages 同款后处理 —— message_start 信封规范化、thinking 摘要
 *   转标准 thinking_delta、正文缓冲 + 伪工具/XML 兜底提取、终止事件暂存。
 * bufferUntilOutput：预输出缓冲 —— 首个实质输出（正文/工具）之前上游失败直接抛错，
 *   让 magpie 换账号 failover；正文已开始后才真正向下游提交 SSE。
 * sseResponse / collectMessage：Anthropic Messages 的流式与非流式两种出口。
 */
import { randomUUID } from 'node:crypto';
import { validatedEvents } from './events.mjs';
import { extractPseudoToolCalls, findToolCallTrigger, isInsideCodeFence } from './pseudo-tools.mjs';
import {
  optimizeContext,
  estimateOverheadTokens,
  DEFAULT_MAX_CONTEXT_TOKENS,
} from './hosted/context-optimizer.mjs';
import {
  collectImages, uploadImages, ensureOrg, createConversation, callCompletion, clientGoneError, noteUpstreamSuccess,
} from './upstream.mjs';
import {
  mapModel, buildUpstreamBody, estimateInputTokens, textOf,
} from './protocol.mjs';

const SAFE_WINDOW = 36;

/**
 * 单账号跑一次上游补全，返回 { events, ctx, upBody, model }
 * 任何预输出失败（建会话/上传/首包）都会抛错 —— 由 magpie 做跨账号 failover
 */
export async function runAttempt({ acct, internalBody, options = {}, signal, onMessageLimit, reuseTurn = null }) {
  const ctx = { startedAt: Date.now(), input_tokens: 0, output_tokens: 0, attempts: 1 };
  const model = mapModel(internalBody.model);
  ctx.model = model;

  const pruneEnabled = options.pruneContext !== false;
  const pruneMaxChars = Number.isFinite(+options.pruneMaxToolChars) && +options.pruneMaxToolChars > 0
    ? +options.pruneMaxToolChars : undefined;
  const pruneKeepRecent = Number.isFinite(+options.pruneKeepRecentTools) && +options.pruneKeepRecentTools >= 0
    ? Math.floor(+options.pruneKeepRecentTools) : undefined;
  const pruneMaxImages = Number.isFinite(+options.pruneMaxImages) && +options.pruneMaxImages >= 0
    ? Math.floor(+options.pruneMaxImages) : 3;
  const rawMaxCtx = options.maxContextTokens;
  const maxContextTokens = rawMaxCtx === 0 || rawMaxCtx === false
    ? 0
    : (Number.isFinite(+rawMaxCtx) && +rawMaxCtx > 0 ? Math.floor(+rawMaxCtx) : DEFAULT_MAX_CONTEXT_TOKENS);

  // 1. 上下文优化：修剪历史旧图片、冗长工具输出，并在超预算时三阶段自动压缩上下文
  let body = internalBody;
  let compacted = false;
  if (pruneEnabled && Array.isArray(body?.messages)) {
    const overheadTokens = estimateOverheadTokens({
      system: body.system,
      tools: body.tools,
      functions: body.functions,
    });
    body = {
      ...body,
      messages: optimizeContext(body.messages, {
        keepRecentTurns: Math.max(2, pruneKeepRecent ?? 4),
        maxImages: pruneMaxImages,
        maxChars: pruneMaxChars ?? 8000,
        maxContextTokens,
        overheadTokens,
        onCompacted: (info) => {
          compacted = true;
          console.log(`[context] 自动压缩上下文: ${info.beforeTokens} -> ${info.afterTokens} tokens (limit=${info.maxContextTokens}, stage=${info.stage}, msgs=${info.beforeMessages}->${info.afterMessages}, droppedTurns=${info.droppedUnits})`);
        },
      }),
    };
  }

  // 2. 构建上游请求体（prompt 渲染 + tools 归一化 + effort）
  const upBody = buildUpstreamBody(body, model, {
    tz: options.timezone,
    effortDefault: options.effort || 'max',
    skillsSection: options._skillsSection || '',
    pruneEnabled,
    pruneMaxChars,
    pruneKeepRecent,
  });
  ctx.input_tokens = estimateInputTokens(upBody);
  ctx._tools = upBody.tools || [];

  // 3. 图片收集与上传
  const images = collectImages(body);
  let reqBody = upBody;
  if (images.length) {
    const up = await uploadImages(acct, images, signal);
    reqBody = { ...upBody, files: up.uuids };
    if (up.failed.length) {
      reqBody.prompt = `${upBody.prompt}\n\n[系统提示] 本次有 ${up.failed.length} 张图片上传失败，你无法看到它们：${up.failed.join('；')}`;
    }
    if (up.uuids.length) console.log(`[image] ${up.uuids.length} 张已上传, ${up.failed.length} 张失败`);
  }

  // 4. 建会话或复用上游会话并发起 completion（触发上下文压缩时重新开启干净上游会话）
  let conv, stream;
  if (reuseTurn?.parent && !images.length && !compacted) {
    const hist = (body.messages || []).filter(m => m.role !== 'system' && m.role !== 'developer');
    const lastText = textOf(hist[hist.length - 1]?.content) || 'hi';
    const reuseBody = { ...upBody, prompt: lastText, parent_message_uuid: reuseTurn.parent.parent_uuid };
    await ensureOrg(acct, signal);
    try {
      conv = reuseTurn.parent.conv_id;
      stream = await callCompletion(acct, conv, reuseBody, signal);
      ctx.reused_upstream = true;
    } catch (e) {
      if ((e?.status === 400 || e?.status === 404) && !signal?.aborted) {
        console.warn(`[reuse] 上游会话复用失效 (${e.status})，回退新建对话`);
        conv = await createConversation(acct, 'magpie', signal);
        stream = await callCompletion(acct, conv, reqBody, signal);
        ctx.reused_upstream = false;
      } else {
        throw e;
      }
    }
  } else {
    conv = await createConversation(acct, 'magpie', signal);
    stream = await callCompletion(acct, conv, reqBody, signal);
    ctx.reused_upstream = false;
  }
  ctx.conv_id = conv;

  // 5. 事件校验 + 用量记账
  const events = normalizeAndValidate(stream, upBody.tools, ctx, { signal, onMessageLimit, reuseTurn });
  return { events, ctx, upBody, model };
}

/**
 * validatedEvents + 用量统计（normalizeSse 的插件版）
 */
async function* normalizeAndValidate(stream, tools, ctx, { signal, onMessageLimit, reuseTurn = null }) {
  let textStr = '';
  let thinkStr = '';
  let jsonStr = '';
  let totals = null;
  function outputUsage() {
    if (!totals) {
      const text = estimateTokensOf(textStr), thinking = estimateTokensOf(thinkStr);
      totals = { text, thinking, output: text + thinking + estimateTokensOf(jsonStr) };
    }
    return totals;
  }
  let sawStopReason = false;
  let notedSuccess = false;
  try {
    for await (let ev of validatedEvents(stream, tools, { signal })) {
      if (ev.type === 'message_limit') {
        try { onMessageLimit?.(ev.message_limit); } catch {}
        continue;
      }
      reuseTurn?.observe(ev);
      if (!notedSuccess && (ev.type === 'message_start' || ev.type === 'content_block_delta')) {
        notedSuccess = true;
        try { noteUpstreamSuccess(); } catch {}
      }
      if (ev.type === 'message_start' && ev.message) {
        ev = { ...ev, message: { ...ev.message, usage: { ...ev.message?.usage, input_tokens: ctx.input_tokens, output_tokens: 0 } } };
      }
      if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        if (typeof d.text === 'string' && d.text) textStr += d.text;
        else if (typeof d.partial_json === 'string' && d.partial_json) jsonStr += d.partial_json;
        else if (typeof d.thinking === 'string' && d.thinking) thinkStr += d.thinking;
        else if (typeof d.summary?.summary === 'string' && d.summary.summary) thinkStr += d.summary.summary;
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
      if (ev.type === 'message_stop' && !signal?.aborted) {
        reuseTurn?.save(ctx.conv_id);
      }
      yield ev;
    }
  } finally {
    const { output } = outputUsage();
    ctx.output_tokens = output;
    ctx.latency_ms = Date.now() - ctx.startedAt;
  }
}

function estimateTokensOf(s) {
  if (!s) return 0;
  let cjk = 0, other = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xf900 && cp <= 0xfaff)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/**
 * /v1/messages 同款流式后处理：
 *  - message_start 重写为标准 Anthropic 信封（AI SDK 兼容）
 *  - thinking_summary_delta → thinking_delta（AI SDK 不认 summary 变体）
 *  - 文本块缓冲（safe window）+ 伪工具/XML 兜底提取（仅无原生 tool_use 时）
 *  - message_delta 终止事件暂存到 message_stop 之后下发
 */
export async function* postProcessEvents(events, { declaredToolNames = [], modelName = 'claude', ctx = {}, signal = null } = {}) {
  const summaryBlocks = new Set();
  const blockIndexMap = new Map();
  let hasExtractedTools = false;
  let nextBlockIndex = 0;
  let text = null;
  let terminalDelta = null;
  let stopped = false;

  const mapIdx = (rawIdx) => (typeof rawIdx === 'number' && blockIndexMap.has(rawIdx) ? blockIndexMap.get(rawIdx) : rawIdx);

  const writeText = async function* (value, limit = value.length) {
    if (limit <= text.sent) return;
    yield {
      type: 'content_block_delta', index: text.index,
      delta: { type: 'text_delta', text: value.slice(text.sent, limit) },
    };
    text.sent = limit;
  };

  const flushText = async function* (allowFallback = false) {
    if (!text) return false;
    const extracted = allowFallback && text.trigger !== -1 && declaredToolNames.length
      ? extractPseudoToolCalls(text.value, declaredToolNames) : null;
    yield* writeText(extracted?.toolCalls.length ? extracted.cleanText : text.value);
    yield { type: 'content_block_stop', index: text.index };
    text = null;
    for (const tc of extracted?.toolCalls || []) {
      hasExtractedTools = true;
      const index = nextBlockIndex++;
      yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tc.id, name: tc.function.name, input: {} } };
      yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: tc.function.arguments } };
      yield { type: 'content_block_stop', index };
    }
    return !!(extracted?.toolCalls.length);
  };

  const appendText = async function* (value) {
    if (text.trigger === -1) {
      const from = Math.max(text.ignoredTriggerUntil, text.value.length - SAFE_WINDOW);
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
      const limit = text.trigger === -1 ? Math.max(0, text.value.length - SAFE_WINDOW) : text.trigger;
      yield* writeText(text.value, limit);
    } else {
      text.value += value;
    }
  };

  try {
    for await (const ev of events) {
      if (signal?.aborted) throw clientGoneError();
      if (stopped) continue;
      if (ev.type === 'message_start') {
        const m = ev.message || {};
        const rawId = (typeof m.uuid === 'string' && m.uuid) || (typeof m.id === 'string' ? m.id : '');
        yield {
          type: 'message_start',
          message: {
            id: rawId || `msg_${randomUUID()}`,
            type: 'message',
            role: 'assistant',
            model: (typeof m.model === 'string' && m.model) || m.model || modelName,
            content: [],
            stop_sequence: null,
            stop_reason: null,
            usage: { input_tokens: ctx?.input_tokens || 0, output_tokens: 0 },
          },
        };
        continue;
      }
      if (ev.type === 'content_block_start') {
        yield* flushText(true);
        const outIdx = nextBlockIndex++;
        if (typeof ev.index === 'number') blockIndexMap.set(ev.index, outIdx);
        const cb = ev.content_block || {};
        if (cb.type === 'text' && declaredToolNames.length && !ev[Symbol.for('cfp.unsupported_tool_meta')]) {
          text = {
            upstreamIndex: ev.index, index: outIdx, value: '', sent: 0,
            trigger: -1, ignoredTriggerUntil: 0, closed: false,
          };
          yield { ...ev, index: outIdx, content_block: { ...cb, text: '' } };
          yield* appendText(cb.text || '');
          continue;
        }
        yield { ...ev, index: outIdx };
        continue;
      }
      if (ev.type === 'content_block_delta') {
        const outIdx = mapIdx(ev.index);
        const d = ev.delta || {};
        if (d.type === 'thinking_summary_delta' || d.type === 'thinking_delta') {
          const s = d.type === 'thinking_delta' ? (d.thinking || '') : (d.summary?.summary || '');
          if (s) {
            yield {
              type: 'content_block_delta', index: outIdx,
              delta: { type: 'thinking_delta', thinking: (summaryBlocks.has(outIdx) ? '\n' : '') + s },
            };
            summaryBlocks.add(outIdx);
          }
          continue;
        }
        if (d.type === 'text_delta' && text?.upstreamIndex === ev.index) {
          yield* appendText(d.text || '');
          continue;
        }
        yield typeof ev.index === 'number' ? { ...ev, index: outIdx } : ev;
        continue;
      }
      if (ev.type === 'content_block_stop') {
        if (text?.upstreamIndex === ev.index) {
          text.closed = true;
          yield* flushText(true);
          continue;
        }
        yield typeof ev.index === 'number' ? { ...ev, index: mapIdx(ev.index) } : ev;
        continue;
      }
      if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
        terminalDelta = ev;
        continue;
      }
      if (ev.type === 'message_stop') {
        const fallback = yield* flushText(true);
        if (fallback || hasExtractedTools) {
          terminalDelta = {
            ...(terminalDelta || {}),
            type: 'message_delta',
            delta: {
              ...(terminalDelta?.delta || {}),
              stop_reason: 'tool_use',
              stop_sequence: terminalDelta?.delta?.stop_sequence ?? null,
            },
            usage: terminalDelta?.usage || {
              input_tokens: ctx?.input_tokens || 0,
              output_tokens: ctx?.output_tokens || 0,
            },
          };
        }
        if (terminalDelta) yield terminalDelta;
        stopped = true;
      }
      yield ev;
    }
    if (!stopped) {
      throw Object.assign(new Error('upstream stream interrupted; response may be incomplete'), {
        status: 502, kind: 'upstream_stream', retryable: true,
      });
    }
  } catch (e) {
    if (signal?.aborted && e?.kind !== 'client_gone' && e?.name !== 'AbortError') throw clientGoneError();
    throw e;
  }
}

function isSubstantiveEvent(ev, { commitOnThinking = false } = {}) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type === 'content_block_delta') {
    const d = ev.delta || {};
    return (d.type === 'text_delta' && !!d.text) ||
      (d.type === 'input_json_delta' && !!d.partial_json) ||
      (commitOnThinking && d.type === 'thinking_delta' && !!d.thinking);
  }
  if (ev.type === 'content_block_start') {
    const b = ev.content_block || {};
    return b.type === 'tool_use' || (b.type === 'text' && !!b.text);
  }
  return ev.type === 'message_stop';
}

const TIMED_OUT = Symbol('timed_out');

/**
 * 预输出提交：在返回 Response 之前先消费事件流，直到出现首个实质输出
 * （正文/工具调用，及可选的 thinking_delta）或流结束。若已开始接收思考/信封进度，
 * 超过 maxWaitMs（默认 15s）尚未等到可见正文时也会提前提交并配合 SSE ping 保活，
 * 防止下游客户端（如 Codex 300s idle timeout）一直收不到响应头与事件而断流。
 * ping 心跳等非实质事件随缓冲一起提交；若流以零事件结束则返回 502。
 */
export async function openCommittedStream(events, { maxBuffered = 8192, commitOnThinking = false, maxWaitMs = 15_000 } = {}) {
  const it = events[Symbol.asyncIterator]();
  const pending = [];
  let sawProgress = false;
  let deadline = null;
  let inFlight = null;
  const waitBudgetMs = Number.isFinite(+maxWaitMs) && +maxWaitMs > 0 ? +maxWaitMs : 0;

  while (pending.length < maxBuffered) {
    let ev;
    try {
      const nextP = it.next();
      let r;
      if (deadline !== null) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          nextP.catch(() => {});
          inFlight = nextP;
          break;
        }
        let timer;
        r = await Promise.race([
          nextP,
          new Promise((resolve) => {
            timer = setTimeout(resolve, remaining, TIMED_OUT);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        if (r === TIMED_OUT) {
          nextP.catch(() => {});
          inFlight = nextP;
          break;
        }
      } else {
        r = await nextP;
      }
      if (r.done) break;
      ev = r.value;
    } catch (e) {
      return { ok: false, error: e };
    }
    if (isSubstantiveEvent(ev, { commitOnThinking })) {
      pending.push(ev);
      break;
    }
    pending.push(ev);
    if (!sawProgress && (
      ev?.type === 'message_start' ||
      (ev?.type === 'content_block_delta' && (ev.delta?.type === 'thinking_delta' || ev.delta?.type === 'thinking_summary_delta'))
    )) {
      sawProgress = true;
      if (waitBudgetMs > 0) deadline = Date.now() + waitBudgetMs;
    }
  }
  if (pending.length === 0) {
    return {
      ok: false,
      error: Object.assign(new Error('empty upstream event stream'), {
        status: 502, kind: 'upstream_stream', retryable: true,
      }),
    };
  }
  async function* committed() {
    for (const p of pending) yield p;
    if (inFlight) {
      const firstAfter = await inFlight;
      if (firstAfter.done) return;
      yield firstAfter.value;
    }
    for (;;) {
      const r = await it.next();
      if (r.done) return;
      yield r.value;
    }
  }
  return { ok: true, events: committed() };
}

/**
 * 将事件流包装成 Anthropic SSE 的 Response（AI SDK 直接可解析）
 */
export function sseResponse(events, { signal = null, heartbeatMs = 8000 } = {}) {
  const encoder = new TextEncoder();
  let heartbeatTimer = null;
  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  const body = new ReadableStream({
    async start(controller) {
      const closed = () => signal?.aborted;
      let stopped = false;
      let lastSentAt = Date.now();
      if (heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (stopped || closed()) { clearHeartbeat(); return; }
          if (Date.now() - lastSentAt < Math.max(10, heartbeatMs * 0.75)) return;
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\nevent: ping\ndata: {"type":"ping"}\n\n'));
            lastSentAt = Date.now();
          } catch {
            clearHeartbeat();
          }
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      }
      try {
        for await (const ev of events) {
          if (closed()) break;
          if (ev.type === 'error') {
            const type = ev.error?.status === 429 || ev.errorType === 'rate_limit_error' ? 'rate_limit_error' : 'api_error';
            const message = ev.error?.message || ev.message || 'upstream error';
            controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`));
            lastSentAt = Date.now();
            stopped = true;
            break;
          }
          if (ev.type === 'message_stop') stopped = true;
          controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
          lastSentAt = Date.now();
        }
        if (!stopped && !closed()) {
          // 上游异常中断时补一个 error 事件，保证客户端不悬挂
          console.warn('[stream] mid-response stream ended without message_stop');
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: 'upstream stream interrupted; response may be incomplete' },
          })}\n\n`));
        }
      } catch (e) {
        if (e?.kind !== 'client_gone' && e?.name !== 'AbortError' && !closed()) {
          console.warn(`[stream] mid-response error: status=${e?.status || 502} kind=${e?.kind || 'unknown'} code=${e?.code || ''} cause=${e?.transportCause || e?.cause?.code || ''} phase=${e?.transportPhase || ''} partial=${e?.partialFrame ? 1 : 0} msg=${String(e?.message || e).slice(0, 300)}`);
          try {
            const type = e?.status === 429 || e?.kind === 'rate_limit' ? 'rate_limit_error' : 'api_error';
            const message = String(e?.message || e).slice(0, 500);
            controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`));
          } catch { /* 流已关闭 */ }
        }
      } finally {
        clearHeartbeat();
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      clearHeartbeat();
      try { events.return?.(); } catch { /* ignore */ }
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}

/**
 * 非流式出口：把事件流收集成一个完整的 Anthropic message JSON
 */
export async function collectMessage(events, { model, signal = null } = {}) {
  let id = `msg_${randomUUID()}`;
  let replyModel = model || 'claude';
  const content = [];
  let stop = 'end_turn';
  let usage = { input_tokens: 0, output_tokens: 0 };
  let openTool = null;
  let textBuf = null;
  let thinkBuf = null;

  const pushText = () => {
    if (textBuf && textBuf.value) content.push({ type: 'text', text: textBuf.value });
    textBuf = null;
  };
  const pushThinking = () => {
    if (thinkBuf && thinkBuf.value) content.push({ type: 'thinking', thinking: thinkBuf.value, signature: '' });
    thinkBuf = null;
  };

  for await (const ev of events) {
    if (signal?.aborted) throw clientGoneError();
    if (ev.type === 'message_start') {
      id = ev.message?.id || id;
      replyModel = ev.message?.model || replyModel;
      continue;
    }
    if (ev.type === 'content_block_start') {
      const cb = ev.content_block || {};
      if (cb.type === 'tool_use') {
        pushText(); pushThinking();
        openTool = { id: cb.id, name: cb.name, parts: [] };
      } else if (cb.type === 'thinking') {
        pushText();
        thinkBuf = { value: '' };
      } else if (cb.type === 'text') {
        pushThinking();
        textBuf = { value: '' };
      }
      continue;
    }
    if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta' && textBuf) textBuf.value += d.text || '';
      else if (d.type === 'thinking_delta' && thinkBuf) thinkBuf.value += d.thinking || '';
      else if (d.type === 'input_json_delta' && openTool) openTool.parts.push(d.partial_json || '');
      continue;
    }
    if (ev.type === 'content_block_stop') {
      if (openTool) {
        let input = {};
        const args = openTool.parts.join('');
        try { input = JSON.parse(args); } catch { input = args ? { input: args } : {}; }
        content.push({ type: 'tool_use', id: openTool.id, name: openTool.name, input });
        openTool = null;
      }
      continue;
    }
    if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
      if (ev.usage) usage = { ...usage, ...ev.usage };
      continue;
    }
    if (ev.type === 'error') {
      const type = ev.error?.status === 429 ? 'rate_limit_error' : 'api_error';
      throw Object.assign(new Error(ev.error?.message || 'upstream error'), { status: ev.error?.status || 502, anthropicType: type });
    }
  }
  pushText(); pushThinking();
  return {
    id,
    type: 'message',
    role: 'assistant',
    model: replyModel,
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: {
      input_tokens: usage.input_tokens || 0,
      output_tokens: usage.output_tokens || 0,
    },
  };
}

export { clientGoneError };
