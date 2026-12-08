/**
 * chat-protocol.mjs —— OpenAI Chat & 补全协议序列化引擎
 *
 * 负责 OpenAI Chat 协议映射、SSE 流式数据帧下发、非流式事件收集组装以及保持连接的心跳。
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { extractPseudoToolCalls, findToolCallTrigger, isInsideCodeFence } from './pseudo-tools.mjs';

/**
 * 背压感知写入函数：支持当写缓冲区打满时等待 drain 事件，并在连接关闭或异常时快速中断
 * @param {object} res HTTP 响应流
 * @param {string|Buffer} data 要写入的数据
 * @returns {Promise<boolean>} 是否成功写入
 */
export async function safeWrite(res, data) {
  if (!res || res.destroyed || res.writableEnded) return false;
  const canContinue = res.write(data);
  if (!canContinue && canContinue !== undefined && !res.destroyed && !res.writableEnded) {
    if (typeof res.once === 'function') {
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      res.once('close', onAbort);
      res.once('error', onAbort);
      try {
        await once(res, 'drain', { signal: ac.signal });
      } catch {
        return false;
      } finally {
        res.removeListener?.('close', onAbort);
        res.removeListener?.('error', onAbort);
      }
    }
  }
  return !res.destroyed && !res.writableEnded;
}

/**
 * 将上游停机原因映射为 OpenAI finish_reason
 * @param {string} r
 * @returns {string}
 */
export function mapStopReason(r) {
  switch (r) {
    case 'tool_use': return 'tool_calls';
    case 'max_tokens': return 'length';
    case 'stop_sequence': return 'stop';
    case 'refusal': return 'content_filter';
    default: return 'stop';
  }
}

/**
 * 生成新 Chat Completion ID
 * @returns {string}
 */
export function newChatId() {
  return `chatcmpl-${randomUUID()}`;
}

/**
 * 从上游请求体的 tools 列表提取声明的工具名白名单
 * @param {Array<{name: string}>|null} tools
 * @returns {string[]|null} tools 为 null/undefined 时返回 null（表示无工具声明信息，不做过滤）
 */
export function declaredNamesOf(tools) {
  if (tools == null) return null;
  return tools.map(t => t?.name).filter(Boolean);
}

/**
 * 计算 Chat Completion 格式的 usage
 * @param {object} ctx
 * @returns {{prompt_tokens: number, completion_tokens: number, total_tokens: number}}
 */
export function chatUsage(ctx) {
  const inTokens = ctx?.input_tokens ?? 0;
  const outTokens = ctx?.output_tokens ?? 0;
  return {
    prompt_tokens: inTokens,
    completion_tokens: outTokens,
    total_tokens: inTokens + outTokens,
  };
}

/**
 * 确定最终完成原因：只要包含有效 tool_calls，优先以 tool_calls 为准
 * @param {object} result
 * @returns {string}
 */
export function resolveFinish(result) {
  if (result?.toolCalls?.length) return 'tool_calls';
  return mapStopReason(result?.stop);
}

/**
 * 将内部/上游收集到的完整结果序列化为 OpenAI Chat Completion 响应对象
 * @param {object} result
 * @param {string} model
 * @param {object} ctx
 * @returns {object}
 */
export function ant2oaiText(result, model, ctx) {
  const toolCalls = result?.toolCalls?.length ? result.toolCalls : undefined;
  const text = toolCalls && !result?.text ? null : (result?.text || null);
  const message = { role: 'assistant', content: text };
  if (result?.reasoning) message.reasoning_content = result.reasoning; // 思考摘要
  if (toolCalls) message.tool_calls = toolCalls;
  return {
    id: `chatcmpl-${result?.id || randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: result?.model || model,
    choices: [{
      index: 0,
      message,
      finish_reason: resolveFinish(result),
    }],
    usage: chatUsage(ctx),
  };
}

/**
 * 非流式：吃完整个上游 SSE 事件流再组装成结构化数据
 * 包含伪工具指令检测与兜底转换。
 *
 * @param {AsyncIterable} events
 * @param {object} ctx
 * @param {string[]|null} [declaredNames] 请求声明的工具名白名单；缺省时取 ctx._tools（runCompletion 写入）。
 *   两者都没有（null）时不过滤；空数组表示请求未声明工具，正文伪工具标记不转换。
 * @returns {Promise<{text: string, toolCalls: Array, stop: string|null, model: string|null, id: string|null, limit: any, reasoning: string}>}
 */
export async function collect(events, ctx, declaredNames) {
  let text = '';
  const thoughtBlocks = new Map();
  const toolCalls = [];
  const slot = new Map();
  const emptyObjTools = new Set();
  let stop = null, model = null, id = null, limit = null;

  for await (const ev of events) {
    switch (ev.type) {
      case 'message_start':
        id = ev.message?.id;
        model = ev.message?.model;
        break;
      case 'content_block_start': {
        const cb = ev.content_block || {};
        if (cb.type === 'text' && cb.text) {
          text += cb.text;
        } else if (cb.type === 'thinking' && cb.thinking) {
          const prev = thoughtBlocks.get(ev.index) || '';
          thoughtBlocks.set(ev.index, prev + cb.thinking);
        } else if (cb.type === 'tool_use') {
          const idx = slot.size;
          slot.set(ev.index, idx);
          const initialArgs = typeof cb.input === 'string'
            ? cb.input
            : (cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0
              ? JSON.stringify(cb.input)
              : '');
          if (!initialArgs && cb.input && typeof cb.input === 'object') {
            emptyObjTools.add(idx);
          }
          toolCalls.push({ id: cb.id, type: 'function', function: { name: cb.name, arguments: initialArgs } });
        }
        break;
      }
      case 'content_block_delta': {
        const d = ev.delta || {};
        if (d.type === 'text_delta') {
          text += d.text || '';
        } else if (d.type === 'thinking_summary_delta' || d.type === 'thinking_delta') {
          const s = d.type === 'thinking_delta' ? (d.thinking || '') : (d.summary?.summary || '');
          if (s) {
            const prev = thoughtBlocks.get(ev.index) || '';
            const separator = prev && d.type === 'thinking_summary_delta' ? '\n' : '';
            thoughtBlocks.set(ev.index, prev + separator + s);
          }
        } else if (d.type === 'input_json_delta') {
          const idx = slot.get(ev.index);
          if (toolCalls[idx]) toolCalls[idx].function.arguments += d.partial_json || '';
        }
        break;
      }
      case 'content_block_stop': {
        const idx = slot.get(ev.index);
        if (idx !== undefined && emptyObjTools.has(idx) && toolCalls[idx] && !toolCalls[idx].function.arguments) {
          toolCalls[idx].function.arguments = '{}';
        }
        break;
      }
      case 'message_delta':
        if (ev.delta?.stop_reason) stop = ev.delta.stop_reason;
        break;
      case 'message_limit':
        limit = ev.message_limit;
        break;
      case 'error':
        throw new Error(ev.error?.message || 'upstream error');
      default:
        break;
    }
  }

  for (const idx of emptyObjTools) {
    if (toolCalls[idx] && !toolCalls[idx].function.arguments) {
      toolCalls[idx].function.arguments = '{}';
    }
  }

  // 兜底补救：如果模型在正文中输出了伪工具指令/XML或JSON调用，自动提取并追加到 toolCalls
  if (text) {
    const extracted = extractPseudoToolCalls(text, declaredNames !== undefined ? declaredNames : declaredNamesOf(ctx?._tools));
    if (extracted.toolCalls.length > 0) {
      console.log(`[tool_fallback] (非流式) 拦截到模型正文输出伪工具/XML指令，已自动转换为 ${extracted.toolCalls.length} 个原生 tool_calls`);
      return {
        text: extracted.cleanText,
        toolCalls: [...toolCalls, ...extracted.toolCalls],
        stop: 'tool_use',
        model,
        id,
        limit,
        reasoning: [...thoughtBlocks.values()].join('\n'),
      };
    }
    if (extracted.rejectedSandboxCalls?.length > 0) {
      text = extracted.cleanText;
    }
  }

  return {
    text,
    toolCalls,
    stop,
    model,
    id,
    limit,
    reasoning: [...thoughtBlocks.values()].join('\n'),
  };
}

/**
 * 维持客户端 SSE 连接心跳（定期下发 keep-alive / ping / 空增量 chunk）
 * @param {object} res
 * @param {string|boolean} [mode='openai'] 'openai' | 'anthropic' | 'responses'
 * @param {object} [options={}] { chatId, model, intervalMs }
 * @returns {() => void} 停止心跳回调
 */
export function heartbeat(res, mode = 'openai', options = {}) {
  const isAnthropic = mode === true || mode === 'anthropic';
  const isResponses = mode === 'responses';
  const created = Math.floor(Date.now() / 1000);
  const chatId = options?.chatId || `chatcmpl-ping-${created}`;
  const model = options?.model || 'claude-proxy';
  const intervalMs = options?.intervalMs || 8000; // 8s 周期，充分抢在 Cursor/Codex/代理的 15s/30s/300s 空闲断开前

  let lastSentAt = Date.now();
  let writing = false;
  let stopped = false;
  res._markSseActivity = () => { lastSentAt = Date.now(); };

  const ping = async (initial = false) => {
    if (stopped || writing) return;
    if (!res?.destroyed && !res?.writableEnded) {
      if (!initial && Date.now() - lastSentAt < Math.max(10, intervalMs * 0.75)) {
        return; // 近期已有真实事件或文本块下发，无需重复刷心跳
      }
      writing = true;
      try {
        if (isResponses) {
          await safeWrite(res, ': keep-alive\n\n');
        } else if (isAnthropic) {
          await safeWrite(res, ': keep-alive\n\nevent: ping\ndata: {"type": "ping"}\n\n');
        } else {
          // 先发送 SSE 标准注释保持中间网络通道
          const ok = await safeWrite(res, ': keep-alive\n\n');
          // 定时轮询保活阶段（非初次握手），追加下发合法的空增量事件包 (delta: {})
          // 彻底解决 Cursor / Codex / 各种客户端在长时间思考时报 "idle timeout waiting for SSE"
          if (ok && !initial) {
            const emptyChunk = JSON.stringify({
              id: chatId,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta: {} }],
            });
            await safeWrite(res, `data: ${emptyChunk}\n\n`);
          }
        }
        lastSentAt = Date.now();
      } finally {
        writing = false;
      }
    }
  };

  ping(true).catch(() => {});
  const timer = setInterval(() => { ping(false).catch(() => {}); }, intervalMs);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * 流式：把上游事件逐个转成 OpenAI chunk 写出到客户端
 *
 * @param {object} res HTTP 响应对象
 * @param {object} run 执行运行器
 * @param {string} model 模型名称
 * @param {string} chatId 会话 ID
 * @param {boolean} includeUsage 是否在末尾 chunk 输出 usage
 */
export async function streamToClient(res, run, model, chatId, includeUsage = false) {
  const ctx = run?.ctx;
  const created = Math.floor(Date.now() / 1000);
  const stopHeartbeat = heartbeat(res, 'openai', { chatId, model });

  let aborted = false;
  const closeUpstreamStream = () => {
    try { run?.stream?.cancel?.().catch?.(() => {}); } catch {}
    try { run?.stream?.destroy?.(); } catch {}
  };
  const onClientDisconnect = () => {
    if (res?.writableEnded || res?.writableFinished) return;
    aborted = true;
    closeUpstreamStream();
    try { run?.release?.(false, 'client disconnected'); } catch {}
  };

  res?.once?.('close', onClientDisconnect);
  res?.once?.('error', onClientDisconnect);

  const send = async (choices, usage) => {
    if (aborted || res?.destroyed || res?.writableEnded) return false;
    res._markSseActivity?.();
    const data = { id: chatId, object: 'chat.completion.chunk', created, model, choices };
    if (includeUsage) data.usage = usage ?? null;
    const ok = await safeWrite(res, 'data: ' + JSON.stringify(data) + '\n\n');
    if (!ok) aborted = true;
    return ok;
  };
  const chunk = async (delta, finish_reason = null) => await send([{ index: 0, delta, finish_reason }]);
  const slot = new Map();
  let nextToolCallIndex = 0;
  let stop = null;
  let accumulatedText = '';
  let sentTextLength = 0;
  let ignoredTriggerUntil = 0;
  let pseudoToolMode = false;
  let finishedToolEmitted = false;
  const SAFE_WINDOW = 36;
  // 仅当请求声明了同名工具时才把正文伪工具标记转成 tool_calls；run 不带 upBody 时不过滤
  const declaredNames = run?.upBody ? declaredNamesOf(run.upBody.tools) : null;

  const resetTextSegment = () => {
    accumulatedText = '';
    sentTextLength = 0;
    ignoredTriggerUntil = 0;
    pseudoToolMode = false;
  };

  const appendText = async (piece) => {
    if (!piece) return true;
    const from = Math.max(ignoredTriggerUntil, accumulatedText.length - SAFE_WINDOW);
    accumulatedText += piece;
    if (pseudoToolMode) {
      // 处于伪工具拦截状态，静默缓冲，不向客户端发 content
      return true;
    }
    let toolIdx = -1;
    let scanFrom = from;
    while (scanFrom < accumulatedText.length) {
      const rel = findToolCallTrigger(accumulatedText.slice(scanFrom));
      if (rel === -1) break;
      const absIdx = scanFrom + rel;
      if (!isInsideCodeFence(accumulatedText, absIdx)) {
        toolIdx = absIdx;
        break;
      }
      ignoredTriggerUntil = Math.max(ignoredTriggerUntil, absIdx + 1);
      scanFrom = absIdx + 1;
    }
    if (toolIdx !== -1) {
      pseudoToolMode = true;
      if (toolIdx > sentTextLength) {
        const ok = await chunk({ content: accumulatedText.slice(sentTextLength, toolIdx) });
        if (!ok) { aborted = true; return false; }
        sentTextLength = toolIdx;
      }
    } else {
      const safeLen = Math.max(0, accumulatedText.length - SAFE_WINDOW);
      if (safeLen > sentTextLength) {
        const ok = await chunk({ content: accumulatedText.slice(sentTextLength, safeLen) });
        if (!ok) { aborted = true; return false; }
        sentTextLength = safeLen;
      }
    }
    return true;
  };

  const flushFallbackToolsIfNeeded = async () => {
    if (aborted || !accumulatedText) return;
    let outText = accumulatedText;
    if (pseudoToolMode || findToolCallTrigger(accumulatedText) !== -1) {
      const extracted = extractPseudoToolCalls(accumulatedText, declaredNames);
      if (extracted.toolCalls.length > 0) {
        console.log(`[tool_fallback] (流式) 拦截到模型输出伪工具/XML指令，已自动下发 ${extracted.toolCalls.length} 个原生 tool_calls 给客户端`);
        if (extracted.cleanText.length > sentTextLength) {
          await chunk({ content: extracted.cleanText.slice(sentTextLength) });
        }
        for (let i = 0; i < extracted.toolCalls.length; i++) {
          if (aborted || res?.destroyed || res?.writableEnded) break;
          const tc = extracted.toolCalls[i];
          await chunk({
            tool_calls: [{
              index: nextToolCallIndex++,
              id: tc.id,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments,
              },
            }],
          });
        }
        finishedToolEmitted = true;
        stop = 'tool_use';
        resetTextSegment();
        return;
      }
      if (extracted.rejectedSandboxCalls?.length > 0) {
        outText = extracted.cleanText;
      }
    }
    if (outText.length > sentTextLength) {
      await chunk({ content: outText.slice(sentTextLength) });
    }
    resetTextSegment();
  };

  try {
    for await (const ev of run.events()) {
      if (aborted || res?.destroyed || res?.writableEnded) {
        break;
      }
      if (ev.type === 'ping') {
        res._markSseActivity?.();
        const ok = await safeWrite(res, ': keep-alive\n\n');
        if (!ok) { aborted = true; break; }
        continue;
      }
      const d = ev.delta || {}, cb = ev.content_block || {};
      if (ev.type === 'message_start') {
        const ok = await chunk({ role: 'assistant', content: '' });
        if (!ok) { aborted = true; break; }
      }
      if (ev.type === 'content_block_start') {
        if (cb.type === 'text' && cb.text) {
          if (!(await appendText(cb.text))) break;
        } else if (cb.type === 'thinking' && cb.thinking) {
          const ok = await chunk({ reasoning_content: cb.thinking });
          if (!ok) { aborted = true; break; }
        } else if (cb.type === 'tool_use') {
          await flushFallbackToolsIfNeeded();
          if (aborted || res?.destroyed || res?.writableEnded) break;
          const inlineArgs = typeof cb.input === 'string'
            ? cb.input
            : (cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length > 0
              ? JSON.stringify(cb.input)
              : '');
          const entry = { index: nextToolCallIndex++, id: cb.id, name: cb.name, started: false };
          slot.set(ev.index, entry);
          if (inlineArgs) {
            entry.started = true;
            const ok = await chunk({
              tool_calls: [{
                index: entry.index,
                id: entry.id,
                type: 'function',
                function: { name: entry.name, arguments: inlineArgs },
              }],
            });
            if (!ok) { aborted = true; break; }
          }
        }
      }
      if (ev.type === 'content_block_delta') {
        if (d.type === 'text_delta') {
          if (!(await appendText(d.text || ''))) break;
        } else if (d.type === 'input_json_delta') {
          const s = slot.get(ev.index);
          if (s) {
            const partial = d.partial_json || '';
            if (s.started && !partial) continue;
            const tc = s.started
              ? { index: s.index, function: { arguments: partial } }
              : { index: s.index, id: s.id, type: 'function', function: { name: s.name, arguments: partial } };
            s.started = true;
            const ok = await chunk({ tool_calls: [tc] });
            if (!ok) { aborted = true; break; }
          }
        } else if (d.thinking || d.summary?.summary) {
          const ok = await chunk({ reasoning_content: d.thinking || d.summary.summary });
          if (!ok) { aborted = true; break; }
        }
      }
      if (ev.type === 'content_block_stop') {
        const s = slot.get(ev.index);
        if (s && !s.started) {
          s.started = true;
          const ok = await chunk({
            tool_calls: [{
              index: s.index,
              id: s.id,
              type: 'function',
              function: { name: s.name, arguments: '{}' },
            }],
          });
          if (!ok) { aborted = true; break; }
        }
      }
      if (ev.type === 'message_delta') {
        await flushFallbackToolsIfNeeded();
        if (d.stop_reason) stop = d.stop_reason;
      }
    }
    if (!aborted && !res?.destroyed && !res?.writableEnded) {
      await flushFallbackToolsIfNeeded();
      for (const s of slot.values()) {
        if (aborted || res?.destroyed || res?.writableEnded) break;
        if (!s.started) {
          s.started = true;
          await chunk({
            tool_calls: [{
              index: s.index,
              id: s.id,
              type: 'function',
              function: { name: s.name, arguments: '{}' },
            }],
          });
        }
      }
      if (!aborted && !res?.destroyed && !res?.writableEnded) {
        await chunk({}, (slot.size || finishedToolEmitted) ? 'tool_calls' : mapStopReason(stop));
        if (includeUsage) await send([], chatUsage(ctx));
        if (!res.destroyed && !res.writableEnded) {
          res.end('data: [DONE]\n\n');
        }
      }
    }
  } finally {
    res?.removeListener?.('close', onClientDisconnect);
    res?.removeListener?.('error', onClientDisconnect);
    stopHeartbeat?.();
    if (aborted) {
      closeUpstreamStream();
      try { run?.release?.(false, 'client aborted'); } catch {}
    }
  }
}
