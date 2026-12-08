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
  estimateTextTokens,
  DEFAULT_MAX_CONTEXT_TOKENS,
} from './hosted/context-optimizer.mjs';
import {
  collectImages, uploadImages, ensureOrg, createConversation, callCompletion, clientGoneError, noteUpstreamSuccess, upstreamError,
} from './upstream.mjs';
import {
  mapModel, buildUpstreamBody, estimateInputTokens, textOf, cleanTerminalNoise, escapePromptMarkers,
} from './protocol.mjs';

const SAFE_WINDOW = 36;
const IN_BAND_RATE_LIMIT_RE = /^(rate_limit_error|concurrent_limit_reached|exceeded_limit)$/i;
const IN_BAND_RATE_LIMIT_MSG_RE = /\[(rate_limit_error|concurrent_limit_reached|exceeded_limit)\]|exceeded_limit|concurrent_limit_reached|rate_limit_error/i;

export function isInBandRateLimitError(e) {
  if (!e || typeof e !== 'object') return false;
  if (IN_BAND_RATE_LIMIT_RE.test(String(e.errorType || ''))) return true;
  if (IN_BAND_RATE_LIMIT_RE.test(String(e.rawError?.type || ''))) return true;
  if (Number(e.rawError?.status) === 429 || Number(e.rawError?.status_code) === 429) return true;
  if (e.code === 'UPSTREAM_ERROR_EVENT' && IN_BAND_RATE_LIMIT_MSG_RE.test(String(e.message || ''))) return true;
  return false;
}

export function normalizeUpstreamError(e) {
  if (!e || typeof e !== 'object') return e;
  if (e.status === 429 && (e.kind === 'rate_limit' || e.kind === 'concurrency')) return e;
  if (isInBandRateLimitError(e)) {
    let rawJson = '';
    if (e.rawError && typeof e.rawError === 'object' && Object.keys(e.rawError).length > 0) {
      try { rawJson = JSON.stringify(e.rawError); } catch {}
    }
    const classifyText = rawJson ? `${rawJson}\n${e.message || ''}` : String(e.message || e.errorType || '');
    const limited = upstreamError(e.message || 'rate_limit_error', 429, classifyText);
    if (e.errorType) limited.errorType = e.errorType;
    if (e.rawError) limited.rawError = e.rawError;
    return limited;
  }
  return e;
}

function isFatalReuseError(e, signal = null) {
  if (!e || signal?.aborted || e.kind === 'client_gone' || e.name === 'AbortError') return false;
  if (e.code === 'UPSTREAM_MESSAGE_CONFLICT' || e.code === 'UPSTREAM_FATAL_ERROR') return true;
  const st = Number(e.status);
  if (st === 400 || st === 404) return true;
  return e.kind === 'error' && e.retryable === false;
}

/**
 * 与 runAttempt 一致的上下文修剪/压缩准备，供 /v1/messages 与 /v1/messages/count_tokens 共享
 */
export function prepareContextBody(internalBody, options = {}) {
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

  let body = internalBody;
  let compacted = false;
  if (pruneEnabled && Array.isArray(body?.messages)) {
    const skillsOverhead = typeof options._skillsSection === 'string' && options._skillsSection
      ? estimateTextTokens(options._skillsSection)
      : 0;
    const overheadTokens = estimateOverheadTokens({
      system: body.system,
      tools: body.tools,
      functions: body.functions,
    }) + skillsOverhead;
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
          if (!options._silent) {
            console.log(`[context] 自动压缩上下文: ${info.beforeTokens} -> ${info.afterTokens} tokens (limit=${info.maxContextTokens}, stage=${info.stage}, msgs=${info.beforeMessages}->${info.afterMessages}, droppedTurns=${info.droppedUnits})`);
          }
        },
      }),
    };
  }
  return { body, compacted, pruneEnabled, pruneMaxChars, pruneKeepRecent };
}

/**
 * 单账号跑一次上游补全，返回 { events, ctx, upBody, model }
 * 任何预输出失败（建会话/上传/首包）都会抛错 —— 由 magpie 做跨账号 failover
 */
export async function runAttempt({ acct, internalBody, options = {}, signal, onMessageLimit, reuseTurn = null }) {
  const ctx = { startedAt: Date.now(), input_tokens: 0, output_tokens: 0, attempts: 1 };
  const model = mapModel(internalBody.model);
  ctx.model = model;

  // 1. 上下文优化：修剪历史旧图片、冗长工具输出，并在超预算时三阶段自动压缩上下文
  const { body, compacted, pruneEnabled, pruneMaxChars, pruneKeepRecent } = prepareContextBody(internalBody, options);
  if (compacted) {
    // 发生上下文压缩时，绝不复用旧会话句柄，也绝不将未压缩历史哈希绑定到已压缩的新会话
    reuseTurn?.discard?.();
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
    try {
      const up = await uploadImages(acct, images, signal);
      reqBody = { ...upBody, files: up.uuids };
      if (up.failed.length) {
        reqBody.prompt = `${upBody.prompt}\n\n[系统提示] 本次有 ${up.failed.length} 张图片上传失败，你无法看到它们：${up.failed.join('；')}`;
      }
      if (up.uuids.length) console.log(`[image] ${up.uuids.length} 张已上传, ${up.failed.length} 张失败`);
    } catch (e) {
      if (isFatalReuseError(e, signal)) reuseTurn?.discard?.();
      else reuseTurn?.restore?.();
      throw e;
    }
  }

  // 4. 建会话或复用上游会话并发起 completion（触发上下文压缩时重新开启干净上游会话）
  let conv, stream;
  if (reuseTurn?.parent && !images.length && !compacted) {
    const hist = (body.messages || []).filter(m => m.role !== 'system' && m.role !== 'developer');
    const rawLastText = textOf(hist[hist.length - 1]?.content);
    const lastText = escapePromptMarkers(cleanTerminalNoise(rawLastText)) || 'hi';
    const reuseBody = { ...upBody, prompt: lastText, parent_message_uuid: reuseTurn.parent.parent_uuid };
    try {
      await ensureOrg(acct, signal);
    } catch (e) {
      if (isFatalReuseError(e, signal)) reuseTurn.discard?.();
      else reuseTurn.restore?.();
      throw e;
    }
    try {
      conv = reuseTurn.parent.conv_id;
      stream = await callCompletion(acct, conv, reuseBody, signal);
      ctx.reused_upstream = true;
    } catch (e) {
      if ((e?.status === 400 || e?.status === 404) && !signal?.aborted) {
        console.warn(`[reuse] 上游会话复用失效 (${e.status})，回退新建对话`);
        // 丢弃失效的旧 parent（不再归还），但允许新会话成功后正常保存新续接句柄
        reuseTurn.clearParent?.();
        try {
          conv = await createConversation(acct, 'magpie', signal);
          stream = await callCompletion(acct, conv, reqBody, signal);
          ctx.reused_upstream = false;
        } catch (fallbackErr) {
          if (isFatalReuseError(fallbackErr, signal)) reuseTurn.discard?.();
          else reuseTurn.restore?.();
          throw fallbackErr;
        }
      } else {
        if (isFatalReuseError(e, signal)) reuseTurn.discard?.();
        else reuseTurn.restore?.();
        throw e;
      }
    }
  } else {
    try {
      conv = await createConversation(acct, 'magpie', signal);
      stream = await callCompletion(acct, conv, reqBody, signal);
      ctx.reused_upstream = false;
    } catch (e) {
      if (isFatalReuseError(e, signal)) reuseTurn?.discard?.();
      else reuseTurn?.restore?.();
      throw e;
    }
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
      if (ev.type === 'content_block_start') {
        const cb = ev.content_block || {};
        if (cb.type === 'text' && typeof cb.text === 'string' && cb.text) textStr += cb.text;
        else if (cb.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking) thinkStr += cb.thinking;
        else if (cb.type === 'tool_use') {
          if (typeof cb.input === 'string' && cb.input) jsonStr += cb.input;
          else if (cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0) jsonStr += JSON.stringify(cb.input);
        }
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
  } catch (e) {
    const err = normalizeUpstreamError(e);
    if (isFatalReuseError(err, signal)) reuseTurn?.discard?.();
    else reuseTurn?.restore?.();
    throw err;
  } finally {
    // 若迭代器在产生实质输出前被提前 .return() 关闭，归还未使用句柄（已保存/丢弃/有输出时为 no-op）
    reuseTurn?.restore?.();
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
const SANDBOX_FALLBACK_MAP = {
  bash_tool: ['Bash', 'exec_command', 'shell_command', 'PowerShell', 'pwsh', 'bash', 'shell', 'run_command'],
  repl: ['Bash', 'exec_command', 'shell_command', 'PowerShell', 'pwsh'],
  str_replace: ['Edit', 'edit_file', 'edit', 'replace_in_file', 'apply_patch', 'exec_command', 'shell_command', 'Write'],
  str_replace_based_edit_tool: ['Edit', 'Read', 'Write', 'edit_file', 'read_file', 'write_file', 'apply_patch', 'exec_command'],
  str_replace_editor: ['Edit', 'Read', 'Write', 'edit_file', 'read_file', 'write_file', 'apply_patch', 'exec_command'],
  create_file: ['Write', 'write_file', 'write_to_file', 'Edit', 'apply_patch', 'exec_command', 'shell_command'],
  file_create: ['Write', 'write_file', 'write_to_file', 'Edit', 'apply_patch', 'exec_command', 'shell_command'],
  view: ['Read', 'read_file', 'exec_command', 'shell_command', 'pwsh', 'Glob', 'Grep'],
  present_files: ['Write', 'Read', 'exec_command', 'shell_command'],
};

function suggestSandboxFallback(attempted, declaredToolNames = []) {
  const hints = SANDBOX_FALLBACK_MAP[String(attempted || '').toLowerCase()];
  if (!hints || !declaredToolNames.length) return [];
  const out = [];
  for (const h of hints) {
    const hl = h.toLowerCase();
    const match = declaredToolNames.find((n) => String(n).toLowerCase() === hl);
    if (match && !out.includes(match)) out.push(match);
    if (out.length >= 3) break;
  }
  return out;
}

export async function* postProcessEvents(events, { declaredToolNames = [], modelName = 'claude', ctx = {}, signal = null, thinkingDisabled = false } = {}) {
  const summaryBlocks = new Set();
  const blockIndexMap = new Map();
  const suppressedThinkingIndices = new Set();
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
    const strippedSandbox = Boolean(extracted?.rejectedSandboxCalls?.length);
    yield* writeText((extracted?.toolCalls.length || strippedSandbox) ? extracted.cleanText : text.value);
    yield { type: 'content_block_stop', index: text.index };
    text = null;
    for (const tc of extracted?.toolCalls || []) {
      hasExtractedTools = true;
      const index = nextBlockIndex++;
      yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tc.id, name: tc.function.name, input: {} } };
      yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: tc.function.arguments } };
      yield { type: 'content_block_stop', index };
    }
    if (!extracted?.toolCalls.length && strippedSandbox) {
      const first = extracted.rejectedSandboxCalls[0];
      const suggestion = suggestSandboxFallback(first.name, declaredToolNames);
      const hint = suggestion.length
        ? `（工具 ${first.name} 在当前会话不存在；请改用已声明工具 ${suggestion.join(' / ')}）`
        : `（工具 ${first.name} 在当前会话不存在，请改用已声明的会话工具）`;
      const index = nextBlockIndex++;
      yield {
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
        [Symbol.for('cfp.unsupported_tool_meta')]: {
          attempted: first.name,
          rawArgs: first.rawArgs,
          suggestion,
          silentIfPassed: true,
        },
      };
      yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: hint } };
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
          yield { ...ev, index: outIdx, content_block: { ...cb, text: '' } };
          yield* appendText(cb.text || '');
          continue;
        }
        yield { ...ev, index: outIdx };
        continue;
      }
      if (ev.type === 'content_block_delta') {
        if (typeof ev.index === 'number' && suppressedThinkingIndices.has(ev.index)) {
          continue;
        }
        const outIdx = mapIdx(ev.index);
        const d = ev.delta || {};
        if (thinkingDisabled && (d.type === 'thinking_delta' || d.type === 'thinking_summary_delta' || d.type === 'signature_delta')) {
          continue;
        }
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
        if (typeof ev.index === 'number' && suppressedThinkingIndices.has(ev.index)) {
          suppressedThinkingIndices.delete(ev.index);
          continue;
        }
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
const ABORTED = Symbol('aborted');

/**
 * 预输出提交：在返回 Response 之前先消费事件流，直到出现首个实质输出
 * （正文/工具调用，及可选的 thinking_delta）或流结束。若已开始接收思考/信封进度，
 * 超过 maxWaitMs（默认 15s）尚未等到可见正文时也会提前提交并配合 SSE ping 保活，
 * 防止下游客户端（如 Codex 300s idle timeout）一直收不到响应头与事件而断流。
 * ping 心跳等非实质事件随缓冲一起提交；若流以零事件结束则返回 502。
 */
export async function openCommittedStream(events, { maxBuffered = 8192, commitOnThinking = false, maxWaitMs = 15_000, signal = null } = {}) {
  const it = events[Symbol.asyncIterator]();
  const pending = [];
  let sawProgress = false;
  let deadline = null;
  let inFlight = null;
  const waitBudgetMs = Number.isFinite(+maxWaitMs) && +maxWaitMs > 0 ? +maxWaitMs : 0;

  while (pending.length < maxBuffered) {
    if (signal?.aborted) {
      await it.return?.().catch?.(() => {});
      return { ok: false, error: clientGoneError() };
    }
    let ev;
    let timer = null;
    let onAbort = null;
    try {
      const nextP = it.next();
      let r;
      const racers = [nextP];
      if (deadline !== null) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          nextP.catch(() => {});
          inFlight = nextP;
          break;
        }
        racers.push(new Promise((resolve) => {
          timer = setTimeout(resolve, remaining, TIMED_OUT);
          timer.unref?.();
        }));
      }
      if (signal && typeof signal.addEventListener === 'function') {
        racers.push(new Promise((resolve) => {
          onAbort = () => resolve(ABORTED);
          signal.addEventListener('abort', onAbort, { once: true });
        }));
      }
      r = racers.length === 1 ? await nextP : await Promise.race(racers);
      if (r === ABORTED || signal?.aborted) {
        nextP.catch(() => {});
        await it.return?.().catch?.(() => {});
        return { ok: false, error: clientGoneError() };
      }
      if (r === TIMED_OUT) {
        nextP.catch(() => {});
        inFlight = nextP;
        break;
      }
      if (r.done) break;
      ev = r.value;
    } catch (e) {
      await it.return?.().catch?.(() => {});
      if (signal?.aborted) return { ok: false, error: clientGoneError() };
      return { ok: false, error: normalizeUpstreamError(e) };
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (isSubstantiveEvent(ev, { commitOnThinking })) {
      pending.push(ev);
      break;
    }
    pending.push(ev);
    if (!sawProgress && (
      ev?.type === 'message_start' ||
      ev?.type === 'content_block_start' ||
      (ev?.type === 'content_block_delta' && (ev.delta?.type === 'thinking_delta' || ev.delta?.type === 'thinking_summary_delta'))
    )) {
      sawProgress = true;
      if (waitBudgetMs > 0) deadline = Date.now() + waitBudgetMs;
    }
  }
  if (pending.length === 0) {
    await it.return?.().catch?.(() => {});
    return {
      ok: false,
      error: Object.assign(new Error('empty upstream event stream'), {
        status: 502, kind: 'upstream_stream', retryable: true,
      }),
    };
  }
  async function* committed() {
    try {
      for (const p of pending) yield p;
      if (inFlight) {
        const firstAfter = await inFlight;
        inFlight = null;
        if (firstAfter.done) return;
        yield firstAfter.value;
      }
      for (;;) {
        const r = await it.next();
        if (r.done) return;
        yield r.value;
      }
    } finally {
      if (inFlight) inFlight.catch(() => {});
      await it.return?.().catch?.(() => {});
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
  let cancelled = false;
  let iter = null;
  let iterClosed = false;
  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  const closeIterator = () => {
    if (iterClosed) return;
    const target = iter || events;
    if (target && typeof target.return === 'function') {
      iterClosed = true;
      try {
        Promise.resolve(target.return()).catch(() => {});
      } catch { /* ignore */ }
    }
  };
  const body = new ReadableStream({
    async start(controller) {
      const closed = () => cancelled || Boolean(signal?.aborted);
      let stopped = false;
      let lastSentAt = Date.now();
      const openBlocks = new Set();
      let onSignalAbort = null;
      if (signal && typeof signal.addEventListener === 'function') {
        onSignalAbort = () => {
          cancelled = true;
          clearHeartbeat();
          closeIterator();
        };
        signal.addEventListener('abort', onSignalAbort, { once: true });
      }
      const safeEnqueue = (chunk) => {
        if (closed()) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          lastSentAt = Date.now();
          return true;
        } catch {
          cancelled = true;
          return false;
        }
      };
      const closeOpenBlocks = () => {
        for (const idx of openBlocks) {
          safeEnqueue(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`);
        }
        openBlocks.clear();
      };
      if (!safeEnqueue(': keep-alive\n\n')) {
        stopped = true;
      }
      if (!stopped && heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (stopped || closed()) { clearHeartbeat(); return; }
          if (Date.now() - lastSentAt < Math.max(10, heartbeatMs * 0.75)) return;
          if (!safeEnqueue(': keep-alive\n\nevent: ping\ndata: {"type":"ping"}\n\n')) {
            clearHeartbeat();
          }
        }, heartbeatMs);
        heartbeatTimer.unref?.();
      }
      try {
        iter = events[Symbol.asyncIterator]();
        for (;;) {
          if (closed()) break;
          const r = await iter.next();
          if (r.done || closed()) break;
          const ev = r.value;
          if (ev.type === 'error') {
            closeOpenBlocks();
            const isRateLimit = ev.error?.status === 429
              || IN_BAND_RATE_LIMIT_RE.test(String(ev.error?.type || ev.errorType || ''));
            const type = isRateLimit ? 'rate_limit_error' : 'api_error';
            const message = ev.error?.message || ev.message || 'upstream error';
            safeEnqueue(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`);
            stopped = true;
            break;
          }
          if (ev.type === 'content_block_start' && typeof ev.index === 'number') {
            openBlocks.add(ev.index);
          } else if (ev.type === 'content_block_stop' && typeof ev.index === 'number') {
            openBlocks.delete(ev.index);
          }
          if (ev.type === 'message_stop') stopped = true;
          if (!safeEnqueue(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)) {
            break;
          }
        }
        if (!stopped && !closed()) {
          // 上游异常中断时先关闭未闭合块再补一个 error 事件，保证客户端不悬挂
          console.warn('[stream] mid-response stream ended without message_stop');
          closeOpenBlocks();
          safeEnqueue(`event: error\ndata: ${JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: 'upstream stream interrupted; response may be incomplete' },
          })}\n\n`);
        }
      } catch (e) {
        const err = normalizeUpstreamError(e);
        if (err?.kind !== 'client_gone' && err?.name !== 'AbortError' && !closed()) {
          console.warn(`[stream] mid-response error: status=${err?.status || 502} kind=${err?.kind || 'unknown'} code=${err?.code || ''} cause=${err?.transportCause || err?.cause?.code || ''} phase=${err?.transportPhase || ''} partial=${err?.partialFrame ? 1 : 0} msg=${String(err?.message || err).slice(0, 300)}`);
          closeOpenBlocks();
          const type = (err?.status === 429 || err?.kind === 'rate_limit' || err?.kind === 'concurrency')
            ? 'rate_limit_error' : 'api_error';
          const message = String(err?.message || err).slice(0, 500);
          safeEnqueue(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`);
        }
      } finally {
        clearHeartbeat();
        if (onSignalAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onSignalAbort);
        }
        closeIterator();
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      cancelled = true;
      clearHeartbeat();
      closeIterator();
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
export async function collectMessage(events, { model, signal = null, thinkingDisabled = false } = {}) {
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
    if (!thinkingDisabled && thinkBuf && thinkBuf.value) {
      content.push({ type: 'thinking', thinking: thinkBuf.value, signature: '' });
    }
    thinkBuf = null;
  };
  const pushTool = () => {
    if (!openTool) return;
    let input = {};
    const args = openTool.parts.join('');
    if (args) {
      try { input = JSON.parse(args); } catch { input = { input: args }; }
    } else if (openTool.inlineInput !== undefined) {
      input = openTool.inlineInput;
    }
    content.push({ type: 'tool_use', id: openTool.id, name: openTool.name, input });
    openTool = null;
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
        pushTool(); pushText(); pushThinking();
        let inlineInput;
        if (typeof cb.input === 'string' && cb.input) {
          try { inlineInput = JSON.parse(cb.input); } catch { inlineInput = { input: cb.input }; }
        } else if (cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0) {
          inlineInput = cb.input;
        }
        openTool = { id: cb.id, name: cb.name, parts: [], inlineInput };
      } else if (cb.type === 'thinking' || cb.type === 'redacted_thinking') {
        pushTool(); pushText(); pushThinking();
        if (!thinkingDisabled && cb.type === 'thinking') {
          thinkBuf = { value: typeof cb.thinking === 'string' ? cb.thinking : '' };
        }
      } else if (cb.type === 'text') {
        pushTool(); pushText(); pushThinking();
        textBuf = { value: typeof cb.text === 'string' ? cb.text : '' };
      }
      continue;
    }
    if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta' && textBuf) textBuf.value += d.text || '';
      else if (!thinkingDisabled && d.type === 'thinking_delta' && thinkBuf) thinkBuf.value += d.thinking || '';
      else if (!thinkingDisabled && d.type === 'thinking_summary_delta' && thinkBuf && d.summary?.summary) {
        thinkBuf.value += (thinkBuf.value ? '\n' : '') + d.summary.summary;
      } else if (d.type === 'input_json_delta' && openTool) openTool.parts.push(d.partial_json || '');
      continue;
    }
    if (ev.type === 'content_block_stop') {
      pushTool();
      continue;
    }
    if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
      if (ev.usage) usage = { ...usage, ...ev.usage };
      continue;
    }
    if (ev.type === 'error') {
      const isRateLimit = ev.error?.status === 429
        || IN_BAND_RATE_LIMIT_RE.test(String(ev.error?.type || ev.errorType || ''));
      if (isRateLimit) {
        let rawJson = '';
        try { rawJson = JSON.stringify(ev.error || ev); } catch {}
        throw upstreamError(ev.error?.message || ev.message || 'rate_limit_error', 429, rawJson || String(ev.error?.message || ''));
      }
      throw Object.assign(new Error(ev.error?.message || 'upstream error'), { status: ev.error?.status || 502, anthropicType: 'api_error' });
    }
  }
  pushTool(); pushText(); pushThinking();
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
