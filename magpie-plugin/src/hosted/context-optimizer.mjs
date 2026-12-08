/**
 * context-optimizer.mjs - 媒体与长上下文性能优化模块
 *
 * 背景与目标：
 * 在长对话（如 15 轮以上）中，用户历史中积累了多张图片和巨量工具调用结果，
 * 导致每次向反代或上游发请求都要全量上传所有历史旧图片、传输海量 Prompt，
 * 进而导致首字延迟（TTFB）极慢并浪费带宽与上下文窗口。
 *
 * 本模块导出纯函数：
 * 1. pruneMessageImages(messages, keepRecentTurns = 2, maxImages = 3)
 *    智能扫描 messages 列表，计算每条消息距离最后的轮次。
 *    仅最近 keepRecentTurns 轮（且总数不超过 maxImages 张）的图片保留真实图片内容，
 *    更早的历史图片自动降级为文本占位：[历史图片: 早期对话已接收并分析完毕]。
 *
 * 2. pruneToolOutputs(messages, options = {})
 *    智能修剪早期的 tool/function 输出。最近 2 轮的工具结果保留完整；
 *    早期的工具结果如果超过 2000 字符，保留头部 15 行 + 尾部 15 行，
 *    中间替换为 "... [已省略中间 N 行输出] ..."，且严格保证不损坏 JSON 结构或消息数组结构。
 * 3. compactContextToBudget(messages, options = {})
 *    基于 token 预算的三阶段渐进式上下文自动压缩：
 *    - 阶段 1：收紧历史工具输出与 tool_calls/tool_use 大参数；
 *    - 阶段 2：移除历史 thinking 块并折叠早期长文本对话；
 *    - 阶段 3：按完整交互步（绝不拆散 tool_use/tool_result 配对）滑窗淘汰早期轮次，
 *      保留全部 system/developer、首轮用户意图、确定性压缩摘要与最新完整对话窗口。
 */

export const IMAGE_PLACEHOLDER = '[历史图片: 早期对话已接收并分析完毕]';
export const DEFAULT_MAX_CONTEXT_TOKENS = 140_000;

function safeJsonStringify(val) {
  if (typeof val === 'string') return val;
  if (val == null) return '';
  try {
    return JSON.stringify(val) || '';
  } catch {
    return '';
  }
}

/**
 * CJK 感知的轻量 token 估算（与 prompt-renderer / protocol 口径一致）
 * @param {string} text
 * @returns {number}
 */
export function estimateTextTokens(text) {
  if (!text || typeof text !== 'string') return 0;
  const cjk = (text.match(/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

function estimateContentTokens(content) {
  if (content == null) return 0;
  if (typeof content === 'string') return estimateTextTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const block of content) {
      if (typeof block === 'string') {
        total += estimateTextTokens(block);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      if (isImageBlock(block)) {
        total += 100;
        continue;
      }
      if (block.type === 'text' || block.type === 'input_text') {
        total += estimateTextTokens(block.text);
      } else if (block.type === 'thinking') {
        total += estimateTextTokens(block.thinking || block.text);
      } else if (block.type === 'tool_use') {
        total += estimateTextTokens(block.name) + estimateTextTokens(safeJsonStringify(block.input)) + 16;
      } else if (block.type === 'tool_result') {
        total += estimateContentTokens(block.content) + 16;
      } else {
        total += estimateTextTokens(safeJsonStringify(block));
      }
    }
    return total;
  }
  if (typeof content === 'object') {
    return estimateTextTokens(safeJsonStringify(content));
  }
  return 0;
}

/**
 * 估算单条内部消息占用的 token 数
 * @param {object} msg
 * @returns {number}
 */
export function estimateMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  let total = 12 + estimateContentTokens(msg.content);
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const fn = tc.function || {};
      const args = typeof fn.arguments === 'string' ? fn.arguments : safeJsonStringify(fn.arguments);
      total += 12 + estimateTextTokens(fn.name) + estimateTextTokens(args);
    }
  }
  if (msg.function_call && typeof msg.function_call === 'object') {
    const args = typeof msg.function_call.arguments === 'string'
      ? msg.function_call.arguments
      : safeJsonStringify(msg.function_call.arguments);
    total += 12 + estimateTextTokens(msg.function_call.name) + estimateTextTokens(args);
  }
  return total;
}

/**
 * 估算消息列表总 token 数
 * @param {Array} messages
 * @returns {number}
 */
export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

/**
 * 估算请求固定开销（system 提示 + 工具 schema + 基础协议封装）
 * @param {object} [opts]
 * @returns {number}
 */
export function estimateOverheadTokens({ system, tools, functions } = {}) {
  let total = 200;
  if (system != null) total += estimateContentTokens(system);
  const rawTools = Array.isArray(tools) && tools.length
    ? tools
    : (Array.isArray(functions) && functions.length ? functions : null);
  if (rawTools) total += estimateTextTokens(safeJsonStringify(rawTools));
  return total;
}

/**
 * 判断后续下一条交互消息（跳过 system/developer）是否为 tool/function 结果消息
 * @param {Array} messages
 * @param {number} idx
 * @returns {boolean}
 */
function isToolResultOnlyUserMessage(msg) {
  return Boolean(
    msg
    && typeof msg === 'object'
    && msg.role === 'user'
    && Array.isArray(msg.content)
    && msg.content.length > 0
    && msg.content.every(b => b && typeof b === 'object' && b.type === 'tool_result')
  );
}

function hasFollowingToolMessage(messages, idx) {
  for (let j = idx + 1; j < messages.length; j++) {
    const next = messages[j];
    if (!next || typeof next !== 'object') continue;
    if (next.role === 'system' || next.role === 'developer') continue;
    return next.role === 'tool' || next.role === 'function' || isToolResultOnlyUserMessage(next);
  }
  return false;
}

/**
 * 判断 assistant 消息是否构成一次工具调用轮次推进
 * @param {object} m
 * @param {number} idx
 * @param {Array} messages
 * @returns {boolean}
 */
function isAssistantToolStep(m, idx, messages) {
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
  if (m.function_call && typeof m.function_call === 'object') return true;
  if (Array.isArray(m.content) && m.content.some(b => b && b.type === 'tool_use')) return true;
  return hasFollowingToolMessage(messages, idx);
}

/**
 * 计算 messages 列表中每条消息距离末尾的对话轮次（Turn Distance）。
 * 0 表示当前/最新轮次，1 表示倒数第二轮，以此类推。
 * 系统/开发者消息返回 Infinity。
 *
 * @param {Array} messages
 * @returns {number[]} 每个索引对应的轮次距离
 */
export function computeTurnDistances(messages) {
  if (!Array.isArray(messages)) return [];
  const hasAssistant = messages.some(m => m && m.role === 'assistant');
  const turns = new Array(messages.length).fill(0);
  let currentTurn = -1;
  let prevRole = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') {
      turns[i] = Math.max(0, currentTurn);
      continue;
    }
    const role = m.role;
    if (role === 'system' || role === 'developer') {
      turns[i] = -1; // 系统提示词不计入交互轮次
      continue;
    }

    if (role === 'user') {
      if (isToolResultOnlyUserMessage(m)) {
        // Anthropic 纯 tool_result user 消息隶属前一个 assistant 工具步，不重复递增轮次
        if (currentTurn === -1) currentTurn = 0;
        prevRole = 'tool_result';
        turns[i] = currentTurn;
      } else {
        // 若无 assistant 消息（如纯 user 消息列表测试），每条 user 视为独立一轮；
        // 若存在 assistant 交互，连续的 user 消息属于同一交互轮次（如图片与文字拆开发送）
        if (!hasAssistant || prevRole !== 'user' || currentTurn === -1) {
          currentTurn++;
        }
        prevRole = 'user';
        turns[i] = currentTurn;
      }
    } else if (role === 'assistant') {
      if (currentTurn === -1) {
        currentTurn = 0;
      } else if (prevRole !== 'user' && isAssistantToolStep(m, i, messages)) {
        // 连续 assistant -> tool / tool_result 托管或客户端工具循环按轮递增，确保长循环旧结果可被剪枝
        currentTurn++;
      }
      prevRole = 'assistant';
      turns[i] = currentTurn;
    } else {
      if (currentTurn === -1) {
        currentTurn = 0;
      }
      prevRole = role;
      turns[i] = currentTurn;
    }
  }

  const maxTurn = Math.max(0, currentTurn);
  return turns.map(t => (t === -1 ? Infinity : maxTurn - t));
}

/**
 * 判定一个内容块或对象是否为图片
 * @param {*} block
 * @returns {boolean}
 */
export function isImageBlock(block) {
  if (!block) return false;
  if (typeof block === 'string') {
    return block.startsWith('data:image/');
  }
  if (typeof block !== 'object') return false;

  const type = typeof block.type === 'string' ? block.type : '';
  if (type === 'image_url' || type === 'input_image' || type === 'image') return true;
  if (type.includes('image')) return true;

  if (block.image_url != null) return true;

  const src = block.source;
  if (src && typeof src === 'object') {
    if (src.type === 'base64' || src.type === 'url') {
      if (typeof src.media_type === 'string' && src.media_type.startsWith('image/')) return true;
      if (type.includes('image')) return true;
    }
  }

  return false;
}

/**
 * 将图片块降级替换为文本占位块
 * @param {*} originalBlock
 * @returns {object}
 */
function createPrunedImageBlock(originalBlock) {
  if (originalBlock && typeof originalBlock === 'object') {
    if (originalBlock.type === 'input_image') {
      return { type: 'input_text', text: IMAGE_PLACEHOLDER };
    }
  }
  return { type: 'text', text: IMAGE_PLACEHOLDER };
}

/**
 * 智能修剪消息列表中的图片。
 *
 * 智能扫描 messages 列表，计算每条消息距离最后的轮次。
 * 只有最近 keepRecentTurns 轮（或不超过 maxImages 张）的图片保留真实的 image_url / data base64 内容；
 * 更早的历史图片自动替换为文本占位 `[历史图片: 早期对话已接收并分析完毕]`，杜绝把早期久远的图片每次都重复上传给上游。
 *
 * @param {Array} messages - 消息列表
 * @param {number} [keepRecentTurns=2] - 最近保留的轮次数（默认 2 轮）
 * @param {number} [maxImages=3] - 最大保留图片总张数（默认 3 张，超出时保留最新图片）
 * @returns {Array} 修剪后的全新消息列表（纯函数，绝不原地修改原数组）
 */
export function pruneMessageImages(messages, keepRecentTurns = 2, maxImages = 3) {
  if (!Array.isArray(messages)) return messages;
  if (messages.length === 0) return [];

  const turnDistances = computeTurnDistances(messages);

  // 1. 收集全部图片位置与轮次信息（含 Anthropic tool_result 嵌套 content 中的图片）
  const imageEntries = []; // { msgIndex, blockIndex, nestedIndex, turnDist, block }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const dist = turnDistances[i];

    if (Array.isArray(m.content)) {
      for (let j = 0; j < m.content.length; j++) {
        const block = m.content[j];
        if (isImageBlock(block)) {
          imageEntries.push({ msgIndex: i, blockIndex: j, nestedIndex: null, turnDist: dist, block });
          continue;
        }
        if (block && typeof block === 'object' && block.type === 'tool_result') {
          if (Array.isArray(block.content)) {
            for (let k = 0; k < block.content.length; k++) {
              const sub = block.content[k];
              if (isImageBlock(sub)) {
                imageEntries.push({ msgIndex: i, blockIndex: j, nestedIndex: k, turnDist: dist, block: sub });
              }
            }
          } else if (typeof block.content === 'string' && block.content.startsWith('data:image/')) {
            imageEntries.push({ msgIndex: i, blockIndex: j, nestedIndex: -1, turnDist: dist, block: block.content });
          } else if (isImageBlock(block.content)) {
            imageEntries.push({ msgIndex: i, blockIndex: j, nestedIndex: -2, turnDist: dist, block: block.content });
          }
        }
      }
    } else if (typeof m.content === 'string' && m.content.startsWith('data:image/')) {
      imageEntries.push({ msgIndex: i, blockIndex: -1, nestedIndex: null, turnDist: dist, block: m.content });
    } else if (isImageBlock(m.content)) {
      imageEntries.push({ msgIndex: i, blockIndex: -2, nestedIndex: null, turnDist: dist, block: m.content });
    }
  }

  // 2. 计算保留集合：
  //    - 属于最近 keepRecentTurns 轮（turnDist < keepRecentTurns）
  //    - 最多保留 maxImages 张（优先保留最新/最后出现的图片）
  const eligible = imageEntries.filter(e => e.turnDist < keepRecentTurns);
  const keepLimit = Math.max(0, maxImages);
  const keptEntries = keepLimit > 0 ? eligible.slice(-keepLimit) : [];
  const keptSet = new Set(keptEntries);

  // 3. 构造全新消息列表
  const result = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') {
      result.push(m);
      continue;
    }

    const msgImages = imageEntries.filter(e => e.msgIndex === i);
    if (msgImages.length === 0) {
      result.push({ ...m });
      continue;
    }

    const newMsg = { ...m };
    if (Array.isArray(m.content)) {
      newMsg.content = m.content.map((block, j) => {
        const directEntry = msgImages.find(e => e.blockIndex === j && e.nestedIndex === null);
        if (directEntry) {
          return keptSet.has(directEntry) ? block : createPrunedImageBlock(block);
        }
        const nestedEntries = msgImages.filter(e => e.blockIndex === j && e.nestedIndex !== null);
        if (nestedEntries.length === 0) return block;

        const newBlock = { ...block };
        if (Array.isArray(block.content)) {
          newBlock.content = block.content.map((sub, k) => {
            const entry = nestedEntries.find(e => e.nestedIndex === k);
            if (!entry) return sub;
            return keptSet.has(entry) ? sub : createPrunedImageBlock(sub);
          });
        } else if (typeof block.content === 'string') {
          const entry = nestedEntries.find(e => e.nestedIndex === -1);
          if (entry && !keptSet.has(entry)) {
            newBlock.content = IMAGE_PLACEHOLDER;
          }
        } else if (typeof block.content === 'object' && block.content !== null) {
          const entry = nestedEntries.find(e => e.nestedIndex === -2);
          if (entry && !keptSet.has(entry)) {
            newBlock.content = createPrunedImageBlock(block.content);
          }
        }
        return newBlock;
      });
    } else if (typeof m.content === 'string') {
      const entry = msgImages.find(e => e.blockIndex === -1 && e.nestedIndex === null);
      if (entry && !keptSet.has(entry)) {
        newMsg.content = IMAGE_PLACEHOLDER;
      }
    } else if (typeof m.content === 'object' && m.content !== null) {
      const entry = msgImages.find(e => e.blockIndex === -2 && e.nestedIndex === null);
      if (entry && !keptSet.has(entry)) {
        newMsg.content = createPrunedImageBlock(m.content);
      }
    }

    result.push(newMsg);
  }

  return result;
}

/**
 * 修剪单段纯文本输出：
 * 保留头部 headLines 行 + 尾部 tailLines 行，中间替换为 `... [已省略中间 N 行输出] ...`
 *
 * @param {string} text
 * @param {number} [headLines=15]
 * @param {number} [tailLines=15]
 * @param {number} [maxChars=2000]
 * @returns {string}
 */
export function pruneLines(text, headLines = 15, tailLines = 15, maxChars = 2000) {
  if (typeof text !== 'string') return text;
  if (text.length <= maxChars) return text;

  const lines = text.split(/\r?\n/);
  if (lines.length > headLines + tailLines) {
    const head = lines.slice(0, headLines);
    const tail = lines.slice(-tailLines);
    const omitted = lines.length - headLines - tailLines;
    const folded = [...head, `... [已省略中间 ${omitted} 行输出] ...`, ...tail].join('\n');
    if (folded.length < text.length && folded.length <= Math.max(maxChars * 2, text.length * 0.9)) {
      return folded;
    }
  }

  // 若行数 <= headLines + tailLines，但总字符长（如多行密集长输出，超出 maxChars）：
  if (lines.length > 2 && lines.length <= headLines + tailLines) {
    const halfHead = Math.min(headLines, Math.floor((lines.length - 1) / 2));
    const halfTail = Math.min(tailLines, Math.floor((lines.length - 1) / 2));
    const omitted = lines.length - halfHead - halfTail;
    if (omitted > 0) {
      const head = lines.slice(0, halfHead);
      const tail = lines.slice(-halfTail);
      const folded = [...head, `... [已省略中间 ${omitted} 行输出] ...`, ...tail].join('\n');
      if (folded.length <= maxChars || (folded.length < text.length * 0.85)) {
        return folded;
      }
    }
  }

  // 单行或少数行仍远超 maxChars 的极端超长输出：按字符折半折叠
  const keepChars = Math.min(800, Math.max(20, Math.floor(maxChars / 2)));
  if (text.length > keepChars * 2 + 100) {
    const head = text.slice(0, keepChars);
    const tail = text.slice(-keepChars);
    const omittedChars = text.length - keepChars * 2;
    const folded = `${head}\n... [已省略中间 ${omittedChars} 字符输出] ...\n${tail}`;
    return folded.length < text.length ? folded : text;
  }

  return text;
}

/**
 * 按总序列化长度逐步截断数组（保留前若干项并附加省略提示）
 * @param {Array} items
 * @param {number} maxChars
 * @param {number} [totalCount=items.length]
 * @returns {Array}
 */
function shrinkArrayByLength(items, maxChars, totalCount = items.length) {
  let serialized;
  try {
    serialized = JSON.stringify(items);
  } catch {
    return items;
  }
  if (!serialized || serialized.length <= maxChars || items.length <= 1) return items;

  const kept = [];
  let used = 2; // []
  for (let i = 0; i < items.length; i++) {
    const itemJson = JSON.stringify(items[i]) ?? 'null';
    const addLen = itemJson.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && used + addLen + 70 > maxChars) {
      const omitted = Math.max(1, totalCount - kept.length);
      kept.push(`... [已省略其余 ${omitted} 项，原文共 ${serialized.length} 字符] ...`);
      return kept;
    }
    kept.push(items[i]);
    used += addLen;
  }
  return items;
}

/**
 * 按总序列化长度逐步截断对象（保留前若干键并附加 _omitted 提示）
 * @param {object} res
 * @param {number} maxChars
 * @param {number} [totalKeys]
 * @returns {object}
 */
function shrinkObjectByLength(res, maxChars, totalKeys) {
  let serialized;
  try {
    serialized = JSON.stringify(res);
  } catch {
    return res;
  }
  const entries = Object.entries(res).filter(([k]) => k !== '_omitted');
  const originalKeyCount = totalKeys ?? entries.length;
  if (!serialized || serialized.length <= maxChars || entries.length <= 1) return res;

  const kept = {};
  let used = 2; // {}
  let keptCount = 0;
  for (const [k, v] of entries) {
    const valJson = JSON.stringify(v);
    if (valJson === undefined) continue;
    const addLen = JSON.stringify(k).length + 1 + valJson.length + (keptCount > 0 ? 1 : 0);
    if (keptCount > 0 && used + addLen + 85 > maxChars) {
      const omitted = Math.max(1, originalKeyCount - keptCount);
      kept['_omitted'] = `... [已省略其余 ${omitted} 个键，原文共 ${serialized.length} 字符] ...`;
      return kept;
    }
    kept[k] = v;
    used += addLen;
    keptCount++;
  }
  return res;
}

/**
 * 递归安全修剪 JSON 结构，确保 JSON 语义有效且不被破坏
 * @param {*} obj
 * @param {object} opts
 * @returns {*}
 */
function pruneJsonObject(obj, opts) {
  const { maxChars, headLines, tailLines } = opts;
  if (typeof obj === 'string') {
    return obj.length > maxChars ? pruneLines(obj, headLines, tailLines, maxChars) : obj;
  }
  if (obj === null || typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    let pruned;
    if (obj.length > headLines + tailLines) {
      const head = obj.slice(0, headLines).map(item => pruneJsonObject(item, opts));
      const tail = obj.slice(-tailLines).map(item => pruneJsonObject(item, opts));
      const omitted = obj.length - headLines - tailLines;
      pruned = [...head, `... [已省略中间 ${omitted} 行输出] ...`, ...tail];
    } else {
      pruned = obj.map(item => pruneJsonObject(item, opts));
    }
    return shrinkArrayByLength(pruned, maxChars, obj.length);
  }

  const entries = Object.entries(obj);
  let res;
  if (entries.length > headLines + tailLines) {
    const head = entries.slice(0, headLines);
    const tail = entries.slice(-tailLines);
    const omitted = entries.length - headLines - tailLines;
    res = {};
    for (const [k, v] of head) res[k] = pruneJsonObject(v, opts);
    res['_omitted'] = `... [已省略中间 ${omitted} 行输出] ...`;
    for (const [k, v] of tail) res[k] = pruneJsonObject(v, opts);
  } else {
    res = {};
    for (const [key, value] of entries) {
      res[key] = pruneJsonObject(value, opts);
    }
  }
  return shrinkObjectByLength(res, maxChars, entries.length);
}

/**
 * 修剪工具内容（支持纯文本、JSON 字符串以及 JSON 对象/数组）
 *
 * @param {*} content
 * @param {object} options
 * @returns {*}
 */
export function pruneToolContent(content, options = {}) {
  const maxChars = options.maxChars ?? options.maxToolChars ?? 2000;
  const headLines = options.headLines ?? 15;
  const tailLines = options.tailLines ?? 15;
  const opts = { maxChars, headLines, tailLines };

  if (typeof content === 'string') {
    if (content.length <= maxChars) return content;

    // 智能检查是否为 JSON 字符串，优先保留 JSON 语义结构
    const trimmed = content.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(content);
        const prunedObj = pruneJsonObject(parsed, opts);
        const compact = JSON.stringify(prunedObj);
        const isMultiLine = content.includes('\n');
        let serialized = isMultiLine ? JSON.stringify(prunedObj, null, 2) : compact;
        // 绝不因 pretty-print 越剪越长；若格式化后反超原文或超出 maxChars 而紧凑版更短，改用紧凑版
        if (serialized.length >= content.length || (isMultiLine && serialized.length > maxChars && compact.length < serialized.length)) {
          serialized = compact;
        }
        if (serialized.length < content.length) {
          return serialized;
        }
        // 兜底：若紧凑 JSON 仍不比原文短，改走文本行/字符折叠
        const linePruned = pruneLines(content, headLines, tailLines, maxChars);
        return linePruned.length < content.length ? linePruned : content;
      } catch {
        // 非合法 JSON，按纯文本行修剪
      }
    }

    return pruneLines(content, headLines, tailLines, maxChars);
  }

  if (typeof content === 'object' && content !== null) {
    if (Array.isArray(content)) {
      return content.map(item => pruneToolContent(item, options));
    }
    return pruneJsonObject(content, opts);
  }

  return content;
}

/**
 * 智能修剪早期的 tool/function 输出。
 *
 * 最近 2 轮的工具结果保留完整；
 * 早期的工具结果如果超过 2000 字符，保留头部 15 行 + 尾部 15 行，
 * 中间替换为 `... [已省略中间 N 行输出] ...`。
 * 严格保证不损坏 JSON 结构或消息数组结构。
 *
 * @param {Array} messages - 消息列表
 * @param {object} [options={}] - 配置项
 * @param {number} [options.keepRecentTurns=2] - 最近保留完整输出的轮次数（默认 2 轮）
 * @param {number} [options.maxChars=2000] - 超过该字符数才修剪（默认 2000）
 * @param {number} [options.headLines=15] - 保留头部行数（默认 15）
 * @param {number} [options.tailLines=15] - 保留尾部行数（默认 15）
 * @returns {Array} 修剪后的全新消息列表（纯函数，绝不原地修改原数组）
 */
export function pruneToolOutputs(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  if (messages.length === 0) return [];

  const keepRecentTurns = options.keepRecentTurns ?? 2;
  const turnDistances = computeTurnDistances(messages);

  const result = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') {
      result.push(m);
      continue;
    }

    const dist = turnDistances[i];
    // 最近 2 轮的工具结果保留完整
    if (dist < keepRecentTurns) {
      result.push({ ...m });
      continue;
    }

    const role = m.role;
    // 检查是否为工具输出消息（OpenAI 的 tool / function，或 Anthropic 的 tool_result）
    if (role === 'tool' || role === 'function') {
      result.push({
        ...m,
        content: pruneToolContent(m.content, options),
      });
    } else if (role === 'user' && Array.isArray(m.content) && m.content.some(c => c && c.type === 'tool_result')) {
      // Anthropic 格式的 tool_result 块
      const newContent = m.content.map(b => {
        if (b && b.type === 'tool_result') {
          return {
            ...b,
            content: pruneToolContent(b.content, options),
          };
        }
        return b;
      });
      result.push({
        ...m,
        content: newContent,
      });
    } else {
      result.push({ ...m });
    }
  }

  return result;
}

function isToolResultUserMessage(msg) {
  return Boolean(
    msg
    && typeof msg === 'object'
    && msg.role === 'user'
    && Array.isArray(msg.content)
    && msg.content.some(b => b && b.type === 'tool_result')
  );
}

/**
 * 将对话消息切分为不可拆分的步级原子单元，确保 assistant tool_use/tool_calls
 * 与对应的 tool / function / tool_result 永远成对保留或成对淘汰。
 * @param {Array} convMsgs
 * @returns {Array<Array>}
 */
function partitionHistoryUnits(convMsgs) {
  const units = [];
  let i = 0;
  while (i < convMsgs.length) {
    const m = convMsgs[i];
    if (!m || typeof m !== 'object') {
      units.push([m]);
      i++;
      continue;
    }
    const next = convMsgs[i + 1];
    const hasToolCalls = m.role === 'assistant' && (
      (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
      || (Array.isArray(m.content) && m.content.some(b => b && b.type === 'tool_use'))
      || (next && (next.role === 'tool' || next.role === 'function' || isToolResultUserMessage(next)))
    );
    if (hasToolCalls) {
      let j = i + 1;
      while (j < convMsgs.length) {
        const follow = convMsgs[j];
        if (follow && (follow.role === 'tool' || follow.role === 'function' || isToolResultUserMessage(follow))) {
          j++;
        } else {
          break;
        }
      }
      units.push(convMsgs.slice(i, j));
      i = j;
    } else {
      units.push([m]);
      i++;
    }
  }
  return units;
}

function buildTruncatedJsonObject(raw, maxChars) {
  let cap = Math.max(0, maxChars - 36);
  let obj = cap > 0 ? { _truncated: true, preview: raw.slice(0, cap) } : { _truncated: true };
  let serialized = JSON.stringify(obj);
  while (serialized.length > maxChars && cap > 0) {
    const excess = serialized.length - maxChars;
    cap = Math.max(0, cap - Math.max(8, Math.ceil(excess / 2) + 4));
    obj = cap > 0 ? { _truncated: true, preview: raw.slice(0, cap) } : { _truncated: true };
    serialized = JSON.stringify(obj);
  }
  return { obj, serialized };
}

function shrinkToolCallArguments(orig, maxChars) {
  if (typeof orig !== 'string' || orig.length <= maxChars) return orig;
  const trimmed = orig.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(orig);
      for (const ratio of [0.8, 0.45]) {
        const jsonCap = Math.max(40, Math.floor(maxChars * ratio));
        const candidate = JSON.stringify(pruneJsonObject(parsed, { maxChars: jsonCap, headLines: 3, tailLines: 3 }));
        if (candidate && candidate.length <= maxChars && candidate.length < orig.length) {
          return candidate;
        }
      }
    } catch {
      // 非法 JSON 走安全 JSON 包装兜底
    }
  }
  const { serialized } = buildTruncatedJsonObject(orig, maxChars);
  return serialized.length < orig.length ? serialized : orig;
}

function shrinkToolUseInput(input, maxChars) {
  if (!input || typeof input !== 'object') return input;
  const raw = safeJsonStringify(input);
  if (raw.length <= maxChars) return input;
  for (const ratio of [0.8, 0.45]) {
    const jsonCap = Math.max(40, Math.floor(maxChars * ratio));
    const pruned = pruneJsonObject(input, { maxChars: jsonCap, headLines: 3, tailLines: 3 });
    const len = safeJsonStringify(pruned).length;
    if (len <= maxChars && len < raw.length) return pruned;
  }
  const { obj, serialized } = buildTruncatedJsonObject(raw, maxChars);
  return serialized.length < raw.length ? obj : input;
}

function pruneOldToolCallArgs(messages, { keepRecentTurns = 2, maxChars = 500 } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const turnDistances = computeTurnDistances(messages);

  return messages.map((m, idx) => {
    if (!m || typeof m !== 'object' || m.role !== 'assistant' || turnDistances[idx] < keepRecentTurns) {
      return m && typeof m === 'object' ? { ...m } : m;
    }
    let nextMsg = m;
    let cloned = false;

    if (Array.isArray(m.tool_calls)) {
      const nextCalls = m.tool_calls.map(tc => {
        if (!tc?.function || typeof tc.function.arguments !== 'string' || tc.function.arguments.length <= maxChars) {
          return tc;
        }
        const shortened = shrinkToolCallArguments(tc.function.arguments, maxChars);
        if (!shortened || shortened === tc.function.arguments) return tc;
        return { ...tc, function: { ...tc.function, arguments: shortened } };
      });
      if (nextCalls.some((c, k) => c !== m.tool_calls[k])) {
        nextMsg = { ...m, tool_calls: nextCalls };
        cloned = true;
      }
    }

    if (Array.isArray(m.content)) {
      const nextContent = m.content.map(b => {
        if (!b || b.type !== 'tool_use' || !b.input || typeof b.input !== 'object') return b;
        const prunedInput = shrinkToolUseInput(b.input, maxChars);
        if (prunedInput === b.input) return b;
        return { ...b, input: prunedInput };
      });
      if (nextContent.some((c, k) => c !== m.content[k])) {
        nextMsg = cloned ? { ...nextMsg, content: nextContent } : { ...m, content: nextContent };
        cloned = true;
      }
    }

    return cloned ? nextMsg : { ...m };
  });
}

function foldPlainText(text, headLines, tailLines, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const lineFolded = pruneLines(text, headLines, tailLines, maxChars);
  if (lineFolded.length <= maxChars) return lineFolded;
  const keep = Math.max(40, Math.floor((maxChars - 36) / 2));
  if (text.length > keep * 2 + 40) {
    const omitted = text.length - keep * 2;
    const hardFolded = `${text.slice(0, keep)}\n... [已省略 ${omitted} 字符] ...\n${text.slice(-keep)}`;
    if (hardFolded.length < lineFolded.length) return hardFolded;
  }
  return lineFolded;
}

function foldOldProseAndThinking(messages, {
  keepRecentTurns = 2,
  maxChars = 800,
  headLines = 4,
  tailLines = 4,
  stripThinking = true,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const turnDistances = computeTurnDistances(messages);
  const firstUserIdx = messages.findIndex(m => m && m.role === 'user' && !isToolResultUserMessage(m));

  return messages.map((m, idx) => {
    if (!m || typeof m !== 'object') return m;
    if (m.role === 'system' || m.role === 'developer' || turnDistances[idx] < keepRecentTurns) {
      return { ...m };
    }
    const limit = idx === firstUserIdx ? Math.max(maxChars, 4000) : maxChars;

    if (typeof m.content === 'string') {
      const folded = foldPlainText(m.content, headLines, tailLines, limit);
      return folded === m.content ? { ...m } : { ...m, content: folded };
    }

    if (Array.isArray(m.content)) {
      let changed = false;
      let filtered = m.content;
      if (stripThinking && m.content.some(b => b && b.type === 'thinking')) {
        filtered = m.content.filter(b => !(b && b.type === 'thinking'));
        if (filtered.length === 0) {
          filtered = [{ type: 'text', text: '[已省略早期思考过程]' }];
        }
        changed = true;
      }
      const nextContent = filtered.map(b => {
        if (typeof b === 'string') {
          const folded = foldPlainText(b, headLines, tailLines, limit);
          if (folded !== b) changed = true;
          return folded;
        }
        if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') {
          const folded = foldPlainText(b.text, headLines, tailLines, limit);
          if (folded !== b.text) {
            changed = true;
            return { ...b, text: folded };
          }
        }
        return b;
      });
      return changed ? { ...m, content: nextContent } : { ...m };
    }

    return { ...m };
  });
}

function extractInlineText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(b => {
      if (typeof b === 'string') return b;
      if (b && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string') return b.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function summarizeLine(raw, maxLen = 140) {
  const clean = String(raw || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
    .replace(/\s+/g, ' ');
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function collectToolArgHints(obj, targetSet) {
  if (!obj || typeof obj !== 'object' || targetSet.size >= 15) return;
  const HINT_KEYS = ['file_path', 'path', 'filepath', 'target_file', 'TargetFile', 'command', 'cmd', 'pattern', 'query', 'url'];
  for (const k of HINT_KEYS) {
    if (targetSet.size >= 15) break;
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) {
      const s = v.trim().replace(/\s+/g, ' ');
      targetSet.add(s.length > 72 ? `${s.slice(0, 71)}…` : s);
    }
  }
}

function buildCompactedDigest(droppedUnits, maxChars = 2400) {
  let droppedMsgCount = 0;
  const userSnippets = [];
  const seenUser = new Set();
  const toolCounts = new Map();
  const argHints = new Set();
  let lastAssistantNote = '';

  for (const unit of droppedUnits) {
    for (const m of unit) {
      droppedMsgCount++;
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'user' && !isToolResultUserMessage(m)) {
        const snippet = summarizeLine(extractInlineText(m.content), 140);
        if (snippet && !seenUser.has(snippet) && userSnippets.length < 6) {
          seenUser.add(snippet);
          userSnippets.push(snippet);
        }
      } else if (m.role === 'assistant') {
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            const name = tc?.function?.name;
            if (name) toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
            if (typeof tc?.function?.arguments === 'string') {
              try { collectToolArgHints(JSON.parse(tc.function.arguments), argHints); } catch {}
            } else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') {
              collectToolArgHints(tc.function.arguments, argHints);
            }
          }
        }
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b && b.type === 'tool_use') {
              if (b.name) toolCounts.set(b.name, (toolCounts.get(b.name) || 0) + 1);
              if (b.input && typeof b.input === 'object') collectToolArgHints(b.input, argHints);
            }
          }
        }
        const assistantNote = summarizeLine(extractInlineText(m.content), 220);
        if (assistantNote) lastAssistantNote = assistantNote;
      }
    }
  }

  const lines = [`[自动上下文压缩摘要 — 已折叠早期 ${droppedUnits.length} 步历史（共 ${droppedMsgCount} 条消息）]`];
  if (userSnippets.length > 0) {
    lines.push('早期用户请求：');
    for (const s of userSnippets) lines.push(`- ${s}`);
  }
  if (toolCounts.size > 0) {
    const topTools = [...toolCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, cnt]) => `${name}×${cnt}`);
    lines.push(`涉及工具调用：${topTools.join('、')}`);
  }
  if (argHints.size > 0) {
    lines.push(`涉及路径/目标：${[...argHints].join('；')}`);
  }
  if (lastAssistantNote) {
    lines.push(`折叠前最近进展：${lastAssistantNote}`);
  }

  const out = lines.join('\n');
  return out.length > maxChars ? `${out.slice(0, Math.max(80, maxChars - 4))}\n...` : out;
}

function shrinkSingleMessage(msg, charCap) {
  if (!msg || typeof msg !== 'object') return msg;
  const copy = { ...msg };
  if (typeof msg.content === 'string' && msg.content.length > charCap) {
    if (msg.role === 'tool' || msg.role === 'function') {
      const pruned = pruneToolContent(msg.content, { maxChars: charCap, headLines: 3, tailLines: 3 });
      copy.content = (typeof pruned === 'string' && pruned.length <= charCap)
        ? pruned
        : foldPlainText(typeof pruned === 'string' ? pruned : msg.content, 3, 3, charCap);
    } else {
      copy.content = foldPlainText(msg.content, 3, 3, charCap);
    }
  } else if (Array.isArray(msg.content)) {
    copy.content = msg.content.map(b => {
      if (typeof b === 'string' && b.length > charCap) return foldPlainText(b, 3, 3, charCap);
      if (!b || typeof b !== 'object') return b;
      if ((b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string' && b.text.length > charCap) {
        return { ...b, text: foldPlainText(b.text, 3, 3, charCap) };
      }
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.length > charCap) {
        return { ...b, thinking: foldPlainText(b.thinking, 2, 2, charCap) };
      }
      if (b.type === 'tool_use' && b.input && typeof b.input === 'object') {
        const prunedInput = shrinkToolUseInput(b.input, charCap);
        if (prunedInput !== b.input) return { ...b, input: prunedInput };
      }
      if (b.type === 'tool_result') {
        const nextToolContent = pruneToolContent(b.content, { maxChars: charCap, headLines: 3, tailLines: 3 });
        if (nextToolContent !== b.content) return { ...b, content: nextToolContent };
      }
      return b;
    });
  }
  if (Array.isArray(msg.tool_calls)) {
    copy.tool_calls = msg.tool_calls.map(tc => {
      if (!tc?.function || typeof tc.function.arguments !== 'string' || tc.function.arguments.length <= charCap) return tc;
      return { ...tc, function: { ...tc.function, arguments: shrinkToolCallArguments(tc.function.arguments, charCap) } };
    });
  }
  if (msg.function_call && typeof msg.function_call === 'object' && typeof msg.function_call.arguments === 'string' && msg.function_call.arguments.length > charCap) {
    copy.function_call = {
      ...msg.function_call,
      arguments: shrinkToolCallArguments(msg.function_call.arguments, charCap),
    };
  }
  return copy;
}

function shrinkUnitToBudget(unit, budgetTokens) {
  if (estimateMessagesTokens(unit) <= budgetTokens) return unit;
  let best = unit;
  for (const cap of [2400, 1200, 600, 300, 200, 120]) {
    best = unit.map(m => shrinkSingleMessage(m, cap));
    if (estimateMessagesTokens(best) <= budgetTokens) return best;
  }
  return best;
}

/**
 * 基于 Token 预算的三阶段自动上下文压缩器（纯函数，不修改原数组）。
 * 仅在估算总 token 数超过 maxContextTokens 时触发，依次通过：
 * 1) 收紧旧工具输出与参数；2) 剔除旧 thinking 与折叠长 prose；3) 步级滑窗+摘要。
 *
 * @param {Array} messages
 * @param {object} [options={}]
 * @returns {Array}
 */
export function compactContextToBudget(messages, options = {}) {
  if (!Array.isArray(messages)) return messages;
  if (messages.length === 0) return [];

  if (options.maxContextTokens === 0 || options.maxContextTokens === false) {
    return messages;
  }
  const maxContextTokens = Number.isFinite(+options.maxContextTokens) && +options.maxContextTokens > 0
    ? Math.floor(+options.maxContextTokens)
    : DEFAULT_MAX_CONTEXT_TOKENS;
  const overheadTokens = Math.max(0, Number.isFinite(+options.overheadTokens) ? Math.floor(+options.overheadTokens) : 0);

  const beforeTokens = estimateMessagesTokens(messages) + overheadTokens;
  if (beforeTokens <= maxContextTokens) return messages;

  const beforeMessages = messages.length;
  const keepRecentTurns = options.keepRecentTurns ?? 2;

  // 阶段 1：激进折叠历史工具结果与旧 tool_calls / tool_use 大参数
  let cur = pruneToolOutputs(messages, {
    keepRecentTurns: Math.min(keepRecentTurns, 2),
    maxChars: 1200,
    headLines: 6,
    tailLines: 6,
  });
  let curTokens = estimateMessagesTokens(cur) + overheadTokens;
  if (curTokens > maxContextTokens) {
    cur = pruneToolOutputs(cur, { keepRecentTurns: 1, maxChars: 400, headLines: 3, tailLines: 3 });
    cur = pruneOldToolCallArgs(cur, { keepRecentTurns: 2, maxChars: 500 });
    curTokens = estimateMessagesTokens(cur) + overheadTokens;
  }
  if (curTokens <= maxContextTokens) {
    options.onCompacted?.({
      stage: 1,
      beforeTokens,
      afterTokens: curTokens,
      maxContextTokens,
      beforeMessages,
      afterMessages: cur.length,
      droppedUnits: 0,
      droppedMessages: 0,
    });
    return cur;
  }

  // 阶段 2：剔除历史 thinking 块并折叠早期纯文本对白
  cur = foldOldProseAndThinking(cur, { keepRecentTurns: 2, maxChars: 800, headLines: 4, tailLines: 4, stripThinking: true });
  curTokens = estimateMessagesTokens(cur) + overheadTokens;
  if (curTokens > maxContextTokens) {
    cur = foldOldProseAndThinking(cur, { keepRecentTurns: 1, maxChars: 300, headLines: 2, tailLines: 2, stripThinking: true });
    curTokens = estimateMessagesTokens(cur) + overheadTokens;
  }
  if (curTokens <= maxContextTokens) {
    options.onCompacted?.({
      stage: 2,
      beforeTokens,
      afterTokens: curTokens,
      maxContextTokens,
      beforeMessages,
      afterMessages: cur.length,
      droppedUnits: 0,
      droppedMessages: 0,
    });
    return cur;
  }

  // 阶段 3：按步级原子单元滑窗淘汰早期历史并生成确定性摘要
  const systemMsgs = [];
  const convMsgs = [];
  for (const m of cur) {
    if (m && (m.role === 'system' || m.role === 'developer')) {
      systemMsgs.push(m);
    } else {
      convMsgs.push(m);
    }
  }

  const units = partitionHistoryUnits(convMsgs);
  if (units.length === 0) return systemMsgs;

  const systemTokens = estimateMessagesTokens(systemMsgs);
  const convBudget = Math.max(300, maxContextTokens - overheadTokens - systemTokens);
  const firstUserKept = units.length > 2
    && units[0].length === 1
    && units[0][0]
    && units[0][0].role === 'user'
    && !isToolResultUserMessage(units[0][0]);

  let firstUserMsgs = [];
  if (firstUserKept) {
    const capChars = Math.max(400, Math.min(6000, Math.floor(convBudget * 0.4)));
    firstUserMsgs = [shrinkSingleMessage(units[0][0], capChars)];
  }
  const firstUserTokens = estimateMessagesTokens(firstUserMsgs);
  const startBound = firstUserKept ? 1 : 0;
  const remainingAfterFirst = Math.max(200, convBudget - firstUserTokens);

  const unitTokenCosts = units.map(u => estimateMessagesTokens(u));
  let totalRestTokens = 0;
  for (let u = startBound; u < units.length; u++) totalRestTokens += unitTokenCosts[u];

  const digestBudgetTokens = Math.min(900, Math.max(150, Math.floor(convBudget * 0.12)));
  const willDrop = totalRestTokens > remainingAfterFirst;
  const packBudget = willDrop
    ? Math.max(200, remainingAfterFirst - digestBudgetTokens)
    : remainingAfterFirst;

  let tailStartIdx = units.length - 1;
  let keptTailUnits = [shrinkUnitToBudget(units[tailStartIdx], packBudget)];
  let tailTokens = estimateMessagesTokens(keptTailUnits[0]);

  for (let u = units.length - 2; u >= startBound; u--) {
    const cost = unitTokenCosts[u];
    if (tailTokens + cost <= packBudget) {
      keptTailUnits.unshift(units[u]);
      tailTokens += cost;
      tailStartIdx = u;
    } else {
      break;
    }
  }

  const droppedUnits = units.slice(startBound, tailStartIdx);
  let digestMsg = null;
  let droppedMessages = 0;
  if (droppedUnits.length > 0) {
    for (const u of droppedUnits) droppedMessages += u.length;
    let digestChars = Math.min(2400, digestBudgetTokens * 3);
    digestMsg = { role: 'user', content: buildCompactedDigest(droppedUnits, digestChars) };
    // CJK 字符按 1 char ≈ 1 token 计费，超预算时继续收紧摘要长度以严守 maxContextTokens
    while (estimateMessageTokens(digestMsg) > digestBudgetTokens && digestChars > 96) {
      digestChars = Math.max(96, Math.floor(digestChars * 0.7));
      digestMsg = { role: 'user', content: buildCompactedDigest(droppedUnits, digestChars) };
    }
  }

  const keptTailMsgs = keptTailUnits.flat();
  const mergeUserMsgs = (a, b) => {
    const toContentBlocks = (content) => {
      if (Array.isArray(content)) return content;
      if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
      if (content == null) return [];
      return [{ type: 'text', text: safeJsonStringify(content) }];
    };
    if (typeof a.content === 'string' && typeof b.content === 'string') {
      return {
        ...a,
        content: a.content && b.content ? `${a.content}\n\n${b.content}` : (a.content || b.content),
      };
    }
    return {
      ...a,
      content: [...toContentBlocks(a.content), ...toContentBlocks(b.content)],
    };
  };

  let headMsgs = [...firstUserMsgs];
  let tailMsgs = [...keptTailMsgs];
  if (digestMsg) {
    if (headMsgs.length > 0) {
      // 保留首条 user 与摘要为独立消息，同时避免相邻两个 role: 'user'
      headMsgs.push({ ...digestMsg, role: 'assistant' });
    } else if (tailMsgs[0]?.role === 'user') {
      tailMsgs[0] = mergeUserMsgs(digestMsg, tailMsgs[0]);
    } else {
      headMsgs.push(digestMsg);
    }
  } else {
    while (headMsgs.length > 0 && headMsgs[headMsgs.length - 1]?.role === 'user' && tailMsgs[0]?.role === 'user') {
      headMsgs[headMsgs.length - 1] = mergeUserMsgs(headMsgs[headMsgs.length - 1], tailMsgs[0]);
      tailMsgs = tailMsgs.slice(1);
    }
  }

  const finalMsgs = [
    ...systemMsgs,
    ...headMsgs,
    ...tailMsgs,
  ];
  const afterTokens = estimateMessagesTokens(finalMsgs) + overheadTokens;

  options.onCompacted?.({
    stage: 3,
    beforeTokens,
    afterTokens,
    maxContextTokens,
    beforeMessages,
    afterMessages: finalMsgs.length,
    droppedUnits: droppedUnits.length,
    droppedMessages,
  });

  return finalMsgs;
}

/**
 * 组合优化器：同时执行媒体图片修剪、长工具输出修剪与超长上下文自动预算压缩
 * @param {Array} messages
 * @param {object} [options={}]
 * @returns {Array}
 */
export function optimizeContext(messages, options = {}) {
  const keepRecentTurns = options.keepRecentTurns ?? 2;
  const maxImages = options.maxImages ?? 3;
  const step1 = pruneMessageImages(messages, keepRecentTurns, maxImages);
  const step2 = pruneToolOutputs(step1, options);
  return compactContextToBudget(step2, options);
}
