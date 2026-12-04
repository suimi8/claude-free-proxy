/**
 * tool-loop.mjs —— 托管工具的"代执行 + 续写"层
 *
 * 背景：claude-free-proxy 只转发普通函数工具，客户端负责执行。托管工具
 * （代理侧 MCP、load_skill、tool_search）需要代理自己执行，并把结果回灌上游
 * 继续生成。本模块把一次上游事件流包成"可能多轮"的流：遇到托管工具的
 * tool_use 时不发给客户端，本地执行后用工具结果构造新一轮请求（rerun），
 * 再把新一轮的事件接着流出去，内容块索引统一重编号。
 */

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_SEARCH_ROUNDS = 4; // 每轮检索都是一次完整上游补全（成本高），默认只允许 4 轮；可用 HOSTED_MAX_SEARCH_ROUNDS 调整 // 仅含 tool_search 的轮次不消耗执行预算，单独限额防失控
const MAX_TOOL_RESULT_CHARS = 30000; // 单个工具结果回灌上限（MCP 侧已截到 20000，这里对其它来源与异常文本兜底）

/**
 * 解析"正整数上限"类配置；NaN / 非数值 / 非正数一律回退默认值，
 * 避免 NaN 让 `>=` 恒为 false 从而失去上限
 */
function positiveInt(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 工具结果回灌前的总长防御：超过上限的部分截掉并标注
 */
function clipToolResult(text) {
  const value = String(text ?? '');
  return value.length > MAX_TOOL_RESULT_CHARS
    ? `${value.slice(0, MAX_TOOL_RESULT_CHARS)}…[truncated ${value.length - MAX_TOOL_RESULT_CHARS} chars]`
    : value;
}

/**
 * 包装一个 run，使其支持托管工具的服务器端执行与自动续写。
 * @param {object} run 初次 run（含 events/release/ctx/stream）
 * @param {object} opts
 * @param {(body: object) => Promise<object>} opts.rerun 用新的消息体再跑一轮，返回新的 run
 * @param {(name: string, args: object, info: object) => Promise<string|null>} opts.execute
 *        执行托管工具；返回文本结果，null 表示不认识该工具（不应发生，调用方已用 resolve 判定）
 * @param {(name: string) => boolean} opts.isHosted 判定某个工具名是否由代理执行
 * @param {object} opts.body 原始消息体（用于构造续写请求）
 * @param {object} [opts.ctx] 请求级 ctx（提供 declared 工具快照等）
 * @param {number} [opts.maxSteps]
 * @param {(msg: string) => void} [opts.warn]
 * @param {boolean} [opts.throwOnPreOutputRerunError=false]
 *        若在尚未向客户端输出任何内容块前 rerun 失败，是否直接抛出异常（供插件侧跨账号 failover）
 * @returns {object} 与 run 同形的对象（events 被替换为合并流）
 */
export function wrapRunWithHostedTools(run, opts = {}) {
  const {
    rerun, execute, isHosted, body, ctx = {},
    maxSteps = DEFAULT_MAX_STEPS, warn = () => {}, throwOnPreOutputRerunError = false,
  } = opts;
  const maxSearchRounds = positiveInt(process.env.HOSTED_MAX_SEARCH_ROUNDS, DEFAULT_MAX_SEARCH_ROUNDS);
  const stepsLimit = positiveInt(maxSteps, DEFAULT_MAX_STEPS);
  if (typeof rerun !== 'function' || typeof execute !== 'function' || typeof isHosted !== 'function' || !body) {
    return run;
  }

  // 当前活跃的 run：协议层调用 release 时释放它。中间轮次在续写成功后已立即释放，
  // 不再攒到整个流结束（否则单请求循环期间会同时占住多个账号槽位）
  let active = run;
  const events = async function* merged() {
    let current = run;
    let currentBody = body;
    let baseIndex = 0;
    let step = 0;
    let searchRounds = 0;
    let emittedClientContent = false;

    for (;;) {
      // 上一轮结束后的收尾事件（message_delta / message_stop）先暂存，等判定是否续写
      let pendingDelta = null;
      let pendingStop = null;
      let maxIndex = -1;
      let iterText = '';
      let blockSeq = 0;
      const buffered = new Map(); // index -> { id, name, parts[], input, seq }
      const passthrough = new Map(); // index -> { id, name, parts[], input, seq }（透传给客户端的工具调用，续写时要写进 assistant 消息）

      for await (const ev of current.events()) {
        if (ev.type === 'ping') { yield ev; continue; }
        if (ev.type === 'message_start') {
          if (baseIndex === 0) yield ev;
          continue;
        }
        if (ev.type === 'message_delta') { pendingDelta = ev; continue; }
        if (ev.type === 'message_stop') { pendingStop = ev; continue; }

        const idx = typeof ev.index === 'number' ? ev.index : null;
        if (idx != null && idx > maxIndex) maxIndex = idx;

        if (ev.type === 'content_block_start') {
          const cb = ev.content_block || {};
          if (cb.type === 'tool_use' && typeof cb.name === 'string' && isHosted(cb.name)) {
            buffered.set(idx, { id: cb.id, name: cb.name, parts: [], input: cb.input, seq: blockSeq++ });
            continue;
          }
          if (cb.type === 'tool_use' && typeof cb.name === 'string' && idx != null) {
            passthrough.set(idx, { id: cb.id, name: cb.name, parts: [], input: cb.input, seq: blockSeq++ });
          }
          emittedClientContent = true;
          yield { ...ev, index: idx == null ? ev.index : idx + baseIndex };
          continue;
        }

        if (ev.type === 'content_block_delta') {
          const buf = buffered.get(idx);
          if (buf) {
            const d = ev.delta || {};
            if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') buf.parts.push(d.partial_json);
            continue;
          }
          const passed = passthrough.get(idx);
          if (passed) {
            const d = ev.delta || {};
            if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') passed.parts.push(d.partial_json);
          }
          const d = ev.delta || {};
          if (d.type === 'text_delta' && typeof d.text === 'string') iterText += d.text;
          emittedClientContent = true;
          yield { ...ev, index: idx == null ? ev.index : idx + baseIndex };
          continue;
        }

        if (ev.type === 'content_block_stop') {
          if (buffered.has(idx)) continue;
          emittedClientContent = true;
          yield { ...ev, index: idx == null ? ev.index : idx + baseIndex };
          continue;
        }

        yield ev;
      }

      // 没有托管工具调用：正常收尾
      const calls = [...buffered.entries()].map(([idx, c]) => ({ idx, ...c }));
      if (!calls.length) {
        if (pendingDelta) yield pendingDelta;
        if (pendingStop) yield pendingStop;
        return;
      }

      const searchOnly = calls.every((c) => c.name === 'tool_search');
      if (searchOnly) {
        searchRounds += 1;
        if (searchRounds > maxSearchRounds) {
          warn(`[tool-loop] 工具检索轮数已达 ${maxSearchRounds}，提前结束`);
          yield {
            type: 'content_block_start', index: maxIndex + 1 + baseIndex,
            content_block: { type: 'text', text: '' },
          };
          yield {
            type: 'content_block_delta', index: maxIndex + 1 + baseIndex,
            delta: { type: 'text_delta', text: '（工具检索次数已达上限。所有工具都已声明，无需检索，请直接用完整名调用，例如 mcp__<服务>__<工具>）' },
          };
          yield { type: 'content_block_stop', index: maxIndex + 1 + baseIndex };
          yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: pendingDelta?.usage || { input_tokens: 0, output_tokens: 0 } };
          yield { type: 'message_stop' };
          return;
        }
      } else if (step >= stepsLimit) {
        warn(`[tool-loop] 超过最大续写步数 ${stepsLimit}，提前结束`);
        yield {
          type: 'content_block_start', index: maxIndex + 1 + baseIndex,
          content_block: { type: 'text', text: '' },
        };
        yield {
          type: 'content_block_delta', index: maxIndex + 1 + baseIndex,
          delta: { type: 'text_delta', text: `（已达单次请求最多 ${stepsLimit} 轮工具调用上限，请再次发消息继续）` },
        };
        yield { type: 'content_block_stop', index: maxIndex + 1 + baseIndex };
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: pendingDelta?.usage || { input_tokens: 0, output_tokens: 0 } };
        yield { type: 'message_stop' };
        return;
      }

      // 逐个执行托管工具
      const inlineInputText = (input) => (
        input && typeof input === 'object' && Object.keys(input).length ? JSON.stringify(input) : ''
      );
      const results = [];
      for (const c of calls) {
        const argsText = c.parts.join('') || inlineInputText(c.input) || '{}';
        let parsed = {};
        try { parsed = JSON.parse(argsText); } catch { parsed = {}; }
        let text;
        try {
          text = await execute(c.name, parsed, { ctx, declared: ctx?._tools || [] });
          if (text == null) text = `工具 ${c.name} 没有返回结果`;
        } catch (e) {
          text = `工具 ${c.name} 执行失败: ${String(e?.message || e).slice(0, 300)}`;
        }
        results.push({ idx: c.idx, seq: c.seq, id: c.id, name: c.name, argsText, text: clipToolResult(text) });
        warn(`[tool-loop] 第 ${step + 1} 轮托管工具执行: ${c.name} -> ${String(text).slice(0, 120)}`);
      }

      // 构造续写消息：assistant(tool_calls) + 每个托管工具的 tool_result。
      // tool_calls 按块索引保留本轮的生成顺序，并同时写入透传给客户端的工具调用——
      // 它们的结果本轮不存在（客户端尚未执行），但不写的话续写时模型会以为自己没调用过而重复发起
      const toolCallsByIdx = new Map();
      for (const [idx, c] of passthrough) {
        const argsText = c.parts.join('') || inlineInputText(c.input) || '{}';
        toolCallsByIdx.set(idx, { id: c.id, type: 'function', function: { name: c.name, arguments: argsText } });
      }
      for (const r of results) {
        const sortKey = typeof r.idx === 'number' ? r.idx : 1e9 + r.seq;
        toolCallsByIdx.set(sortKey, { id: r.id, type: 'function', function: { name: r.name, arguments: r.argsText } });
      }
      const asst = {
        role: 'assistant',
        content: iterText || '',
        tool_calls: [...toolCallsByIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call),
      };
      const toolMsgs = results.map((r) => ({
        role: 'tool', tool_call_id: r.id, name: r.name, content: r.text,
      }));
      const nextBody = { ...currentBody, messages: [...(currentBody.messages || []), asst, ...toolMsgs] };

      baseIndex += maxIndex + 1;
      if (!searchOnly) step += 1;

      let next;
      try {
        next = await rerun(nextBody);
      } catch (e) {
        if (throwOnPreOutputRerunError && !emittedClientContent) throw e;
        warn(`[tool-loop] 续写请求失败: ${String(e?.message || e).slice(0, 200)}`);
        yield {
          type: 'content_block_start', index: baseIndex,
          content_block: { type: 'text', text: '' },
        };
        yield {
          type: 'content_block_delta', index: baseIndex,
          delta: { type: 'text_delta', text: `（续写失败：${String(e?.message || e).slice(0, 200)}）` },
        };
        yield { type: 'content_block_stop', index: baseIndex };
        yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: pendingDelta?.usage || { input_tokens: 0, output_tokens: 0 } };
        yield { type: 'message_stop' };
        return;
      }
      currentBody = nextBody;
      // 上一轮事件已被完整消费：立即释放它占用的账号槽位。每个 run 的 release 只作用于
      // 自己那条（可能经历过故障转移的）流，不会碰到下一轮的账号
      if (current !== next) {
        try { current.release?.(true); } catch { /* 释放失败不影响续写 */ }
      }
      active = current = next;
    }
  };

  return {
    ...run,
    events,
    release: (...args) => {
      try { active.release?.(...args); } catch { /* ignore */ }
    },
  };
}
