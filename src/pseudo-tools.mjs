/**
 * pseudo-tools.mjs —— 伪工具调用 / XML 工具调用提取与 AST 解析模块
 *
 * 核心功能：
 *   1. 拦截与提取 LLM 幻觉在正文中输出的 XML (<function_calls>, <invoke>, <function>, <param>, <arg>)
 *      以及历史标记格式 ([TOOL_CALL <name> id=<id>] <args>)
 *   2. 支持白名单过滤 (declaredToolNames)：仅当工具名称在白名单中时才提取，防止非工具 XML 被误当成工具
 *   3. 容错解析：处理属性引号缺失、未闭合标签、末尾截断等复杂生成边界
 *   4. XML 实体与转义参数还原 (unescapeXml, unescapeArg)
 */
import { randomUUID } from 'node:crypto';

const XML_NAMED_ENTITIES = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

/**
 * 还原常见 XML 转义实体及十进制/十六进制数字字符引用
 * @param {string} str
 * @returns {string}
 */
export function unescapeXml(str) {
  if (!str || typeof str !== 'string') return str;
  return str.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(lt|gt|quot|apos|amp));/g, (match, dec, hex, named) => {
    if (named) return XML_NAMED_ENTITIES[named];
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return match;
    }
    return String.fromCodePoint(cp);
  });
}

/**
 * 还原并解析参数值：先解 XML 实体，若为合法的 JSON 基本类型或复合类型则自动转换
 * @param {*} val
 * @returns {*}
 */
export function unescapeArg(val) {
  if (typeof val !== 'string') return val;
  const unescaped = unescapeXml(val.trim());
  try {
    const parsed = JSON.parse(unescaped);
    if (typeof parsed === 'number' || typeof parsed === 'boolean' || Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
      return parsed;
    }
  } catch {}
  return unescaped;
}

function unescapePreservingWhitespace(val) {
  if (typeof val !== 'string') return val;
  const unescaped = unescapeXml(val);
  try {
    const parsed = JSON.parse(unescaped.trim());
    if (typeof parsed === 'number' || typeof parsed === 'boolean' || Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
      return parsed;
    }
  } catch {}
  return unescaped;
}

/**
 * 扫描 Markdown 代码围栏（```...```）区间，返回 [startOffset, endOffset] 数组
 * @param {string} text
 * @param {{ includeUnclosed?: boolean }} [options]
 * @returns {Array<[number, number]>}
 */
function getCodeFenceRanges(text, { includeUnclosed = true } = {}) {
  const ranges = [];
  if (!text || !text.includes('```')) return ranges;

  let openFence = null;
  let pos = 0;
  const len = text.length;

  while (pos <= len) {
    const nlIdx = text.indexOf('\n', pos);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    const rawLine = text.slice(pos, lineEnd).replace(/\r$/, '');
    const nextPos = nlIdx === -1 ? len + 1 : nlIdx + 1;

    if (!openFence) {
      const openMatch = /^[ \t]*(`{3,})(.*)$/.exec(rawLine);
      if (openMatch) {
        const ticks = openMatch[1];
        const rest = openMatch[2];
        const closeSameLine = new RegExp('`{' + ticks.length + ',}').exec(rest);
        if (closeSameLine) {
          const openStart = pos + openMatch[0].indexOf(ticks);
          const closeEnd = openStart + ticks.length + closeSameLine.index + closeSameLine[0].length;
          ranges.push([openStart, closeEnd]);
        } else if (!rest.includes('`')) {
          openFence = { start: pos, len: ticks.length };
        }
      } else if (rawLine.includes('```')) {
        const inlineFenceRe = /(`{3,})[^\r\n]*?\1/g;
        let fm;
        while ((fm = inlineFenceRe.exec(rawLine)) !== null) {
          ranges.push([pos + fm.index, pos + fm.index + fm[0].length]);
        }
      }
    } else {
      const closeMatch = new RegExp('^[ \\t]*`{' + openFence.len + ',}[ \\t]*$').exec(rawLine);
      if (closeMatch) {
        ranges.push([openFence.start, Math.min(nextPos, len)]);
        openFence = null;
      }
    }

    if (nlIdx === -1) break;
    pos = nextPos;
  }

  if (openFence && includeUnclosed) {
    ranges.push([openFence.start, len]);
  }
  return ranges;
}

function isOffsetInRanges(offset, ranges) {
  for (const [start, end] of ranges) {
    if (offset >= start && offset < end) return true;
  }
  return false;
}

/**
 * 判断指定字符偏移是否位于 Markdown 代码围栏内部
 * @param {string} text
 * @param {number} offset
 * @returns {boolean}
 */
export function isInsideCodeFence(text, offset) {
  if (!text || typeof text !== 'string' || offset < 0) return false;
  return isOffsetInRanges(offset, getCodeFenceRanges(text, { includeUnclosed: true }));
}

const RESERVED_PSEUDO_NAMES = new Set([
  'tool_search', 'web_search', 'web_search_preview', 'local_shell',
  'image_generation', 'computer_use', 'file_search', 'code_interpreter', 'mcp',
]);

const WEB_SANDBOX_XML_NAMES = new Set([
  'bash_tool', 'str_replace', 'create_file', 'file_create', 'view',
  'present_files', 'repl', 'str_replace_based_edit_tool', 'str_replace_editor',
]);

const JSON_CALL_ENVELOPE_KEYS = new Set([
  'name', 'tool', 'arguments', 'input', 'parameters',
  'id', 'call_id', 'tool_use_id', 'type', 'index',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function scanBalancedJson(text, startPos) {
  const openCh = text[startPos];
  if (openCh !== '[' && openCh !== '{') return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let pos = startPos; pos < text.length; pos++) {
    const ch = text[pos];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { if (inString) escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString) {
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          const expectedClose = openCh === '[' ? ']' : '}';
          if (ch !== expectedClose) return null;
          return { raw: text.slice(startPos, pos + 1), endIndex: pos + 1 };
        }
        if (depth < 0) return null;
      }
    }
  }
  return null;
}

function resolveAllowedJsonToolName(rawName, allowedSet) {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!/^[a-zA-Z0-9_\-\.:]{1,128}$/.test(trimmed)) return null;
  if (!allowedSet) return trimmed;
  if (allowedSet.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  const ciMatches = [...allowedSet].filter((toolName) => toolName.toLowerCase() === lower);
  if (ciMatches.length === 1) return ciMatches[0];
  if (RESERVED_PSEUDO_NAMES.has(lower)) return null;
  const lastSeg = (toolName) => toolName.toLowerCase().slice(toolName.lastIndexOf('__') + 2);
  const tail = [...allowedSet].filter((toolName) => lastSeg(toolName) === lower);
  if (tail.length === 1) return tail[0];
  return null;
}

function normalizeJsonToolCallItem(item, allowedSet) {
  if (!isPlainObject(item)) return null;
  let rawName;
  let rawArgs;
  let id;

  if (isPlainObject(item.function)) {
    const fn = item.function;
    if (
      !Object.hasOwn(fn, 'arguments') &&
      !Object.hasOwn(fn, 'input') &&
      !Object.hasOwn(fn, 'parameters')
    ) {
      return null;
    }
    rawName = fn.name;
    rawArgs = Object.hasOwn(fn, 'arguments')
      ? fn.arguments
      : (Object.hasOwn(fn, 'input') ? fn.input : fn.parameters);
    id = item.id ?? item.call_id;
  } else {
    if (Object.keys(item).some((k) => !JSON_CALL_ENVELOPE_KEYS.has(k))) return null;
    if (
      !Object.hasOwn(item, 'arguments') &&
      !Object.hasOwn(item, 'input') &&
      !Object.hasOwn(item, 'parameters')
    ) {
      return null;
    }
    rawName = item.name ?? item.tool;
    rawArgs = Object.hasOwn(item, 'arguments')
      ? item.arguments
      : (Object.hasOwn(item, 'input') ? item.input : item.parameters);
    id = item.id ?? item.call_id ?? item.tool_use_id;
  }

  const resolvedName = resolveAllowedJsonToolName(rawName, allowedSet);
  if (!resolvedName) return null;

  let argsStr;
  if (typeof rawArgs === 'string') {
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(rawArgs);
    } catch {
      return null;
    }
    if (!isPlainObject(parsedArgs)) return null;
    argsStr = JSON.stringify(parsedArgs);
  } else if (isPlainObject(rawArgs)) {
    argsStr = JSON.stringify(rawArgs);
  } else {
    return null;
  }

  return {
    id: (typeof id === 'string' && id.trim()) ? id.trim() : ('call_' + randomUUID().replace(/-/g, '').slice(0, 9)),
    type: 'function',
    function: {
      name: resolvedName,
      arguments: argsStr,
    },
  };
}

function extractJsonToolCallsFromSlice(slice, allowedSet, fenceRanges = []) {
  const calls = [];
  const spans = [];
  let firstMatchIdx = -1;
  const jsonStartRe = /(?:\[\s*(?=\{\s*"(?:name|tool|type|function|id)"\s*:)|\{\s*"(?:name|tool|tool_calls|type|function)"\s*:)/g;
  let jm;
  while ((jm = jsonStartRe.exec(slice)) !== null) {
    if (isOffsetInRanges(jm.index, fenceRanges)) continue;
    const scanned = scanBalancedJson(slice, jm.index);
    if (!scanned) continue;
    let parsed;
    try {
      parsed = JSON.parse(scanned.raw);
    } catch {
      continue;
    }

    // Advance past valid top-level JSON structures so rejected arrays or ordinary
    // nested objects are never partially matched inside.
    jsonStartRe.lastIndex = scanned.endIndex;

    let rawItems = null;
    if (Array.isArray(parsed)) {
      if (parsed.length > 0) rawItems = parsed;
    } else if (isPlainObject(parsed)) {
      if (
        Array.isArray(parsed.tool_calls) &&
        parsed.tool_calls.length > 0 &&
        Object.keys(parsed).every((k) => k === 'tool_calls' || k === 'type' || k === 'role')
      ) {
        rawItems = parsed.tool_calls;
      } else {
        rawItems = [parsed];
      }
    }
    if (!rawItems) continue;

    const normalized = [];
    let allValid = true;
    for (const item of rawItems) {
      const call = normalizeJsonToolCallItem(item, allowedSet);
      if (!call) {
        allValid = false;
        break;
      }
      normalized.push(call);
    }
    if (!allValid || normalized.length === 0) continue;

    if (firstMatchIdx === -1) firstMatchIdx = jm.index;
    spans.push([jm.index, scanned.endIndex]);
    calls.push(...normalized);
    jsonStartRe.lastIndex = scanned.endIndex;
  }
  return { firstMatchIdx, toolCalls: calls, spans };
}

/**
 * 快速探测文本中是否包含伪工具调用的触发标记，用于流式输出时暂停吐字并进入缓冲模式
 * 自动忽略完整闭合的 Markdown 代码围栏内部示例
 * @param {string} text
 * @returns {number} 首次出现的索引，未匹配返回 -1
 */
export function findToolCallTrigger(text) {
  if (!text || typeof text !== 'string') return -1;
  const triggerRe = /(?:\[TOOL_CALL|<function_calls|<(?:invoke|function_call|function|tool_call|arg_value)\b|(?:\[\s*)?\{\s*"(?:name|tool|tool_calls|function)"\s*:|(?:\[\s*)?\{\s*"type"\s*:\s*"(?:function|tool_use)"\b)/gi;
  const fenceRanges = getCodeFenceRanges(text, { includeUnclosed: false });
  if (fenceRanges.length === 0) {
    const match = triggerRe.exec(text);
    return match ? match.index : -1;
  }
  let match;
  while ((match = triggerRe.exec(text)) !== null) {
    if (!isOffsetInRanges(match.index, fenceRanges)) {
      return match.index;
    }
  }
  return -1;
}

/**
 * 伪工具调用 / XML 工具调用提取器 (Fallback Tool Call Extractor):
 * 在多轮 Agent 会话中，Claude 模型若在正文中输出了工具调用标签，
 * 本函数将其自动解析、提取并从正文中剥离，转换为 OpenAI 标准的 tool_calls 列表。
 *
 * @param {string} fullText - 待解析的完整响应文本
 * @param {string[]|Set<string>|null} [declaredToolNames=null] - 声明工具白名单。
 *   null/undefined：调用方未提供工具声明信息，不过滤（兼容旧行为）；
 *   []（空数组）：请求未声明任何工具，正文中的伪工具标记全部拦截并原样保留为正文。
 * @returns {{ cleanText: string, toolCalls: Array<{ id: string, type: 'function', function: { name: string, arguments: string } }> }}
 */
export function extractPseudoToolCalls(fullText, declaredToolNames = null) {
  if (!fullText || typeof fullText !== 'string') return { cleanText: fullText || '', toolCalls: [], rejectedSandboxCalls: [] };

  const allowedSet = declaredToolNames != null
    ? (declaredToolNames instanceof Set ? declaredToolNames : new Set(Array.isArray(declaredToolNames) ? declaredToolNames : [declaredToolNames]))
    : null;

  // 白名单存在（哪怕为空）即严格过滤：不在名单内的一律不转换，文本保留为正文
  const isAllowed = name => !allowedSet || allowedSet.has(name);
  const fenceRanges = getCodeFenceRanges(fullText, { includeUnclosed: true });

  const toolCalls = [];
  const rejectedSandboxCalls = [];
  const sandboxSpans = [];
  const callSpans = [];

  const expandFunctionCallsStart = (startIdx) => {
    const before = fullText.slice(0, startIdx);
    const fcMatch = /<function_calls\b[^>]*>\s*$/i.exec(before);
    if (fcMatch && !isOffsetInRanges(fcMatch.index, fenceRanges)) {
      return fcMatch.index;
    }
    return startIdx;
  };

  // 1. 匹配 XML <function_calls> 或 <invoke name="..."> 或 <function_call name="..."> 或 <function name="...">
  // 容错：允许任意属性顺序、类型声明以及末尾省略 </invoke> 或 </function_calls>（LLM 生成截断或未闭合）
  const xmlInvokeStartRegex = /<(?:invoke|function_call|function)\b([^>]*?)>/gi;
  const invokeMatches = [];
  let m;
  while ((m = xmlInvokeStartRegex.exec(fullText)) !== null) {
    if (isOffsetInRanges(m.index, fenceRanges)) continue;
    const attrs = m[1];
    const nameMatch = /\bname=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(attrs);
    if (!nameMatch) continue;
    const toolName = nameMatch[1];
    if (!isAllowed(toolName)) {
      // 被拦截的调用不转换；若属于已知 Claude Web 沙盒工具名，则记录跨度以便剥离并触发自动纠偏
      const isSandboxXml = Boolean(allowedSet && WEB_SANDBOX_XML_NAMES.has(toolName.toLowerCase()));
      invokeMatches.push({ allowed: false, isSandboxXml, name: toolName, startIndex: m.index, bodyStart: m.index + m[0].length });
      continue;
    }
    const idMatch = /\bid=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(attrs);
    invokeMatches.push({
      allowed: true,
      name: toolName,
      id: idMatch ? idMatch[1] : undefined,
      startIndex: m.index,
      bodyStart: m.index + m[0].length,
    });
  }

  for (let i = 0; i < invokeMatches.length; i++) {
    const cur = invokeMatches[i];
    if (!cur.allowed) {
      if (!cur.isSandboxXml) continue;
      const nextStart = (i + 1 < invokeMatches.length) ? invokeMatches[i + 1].startIndex : fullText.length;
      const slice = fullText.slice(cur.bodyStart, nextStart);
      const closeMatch = /<\/(?:invoke|function_call|function)>(?:\s*<\/function_calls>)?|<\/function_calls>/i.exec(slice);
      const body = closeMatch ? slice.slice(0, closeMatch.index) : slice;
      const spanEnd = closeMatch ? cur.bodyStart + closeMatch.index + closeMatch[0].length : nextStart;

      const args = {};
      const paramRegex = /<(?:parameter|param|arg)\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/(?:parameter|param|arg)>|(?=<(?:parameter|param|arg)\b)|$))/gi;
      let paramMatch;
      while ((paramMatch = paramRegex.exec(body)) !== null) {
        const pNameMatch = /\bname=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(paramMatch[1]);
        if (!pNameMatch) continue;
        args[pNameMatch[1]] = paramMatch[2] !== undefined ? unescapeArg(paramMatch[2]) : '';
      }
      rejectedSandboxCalls.push({ name: cur.name, rawArgs: JSON.stringify(args) });

      const effectiveStart = expandFunctionCallsStart(cur.startIndex);
      sandboxSpans.push([effectiveStart, spanEnd]);
      continue;
    }
    const nextStart = (i + 1 < invokeMatches.length) ? invokeMatches[i + 1].startIndex : fullText.length;
    let slice = fullText.slice(cur.bodyStart, nextStart);

    // 检查是否有闭合标签 </invoke> 或 </function_call> 或 </function> 或 </function_calls>
    const closeMatch = /<\/(?:invoke|function_call|function)>(?:\s*<\/function_calls>)?|<\/function_calls>/i.exec(slice);
    const body = closeMatch ? slice.slice(0, closeMatch.index) : slice;
    const spanEnd = closeMatch ? cur.bodyStart + closeMatch.index + closeMatch[0].length : nextStart;

    const args = {};
    // 支持闭合的 <parameter ...>...</parameter> / <param ...> / <arg ...>，以及末尾未闭合的参数标签
    const paramRegex = /<(?:parameter|param|arg)\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/(?:parameter|param|arg)>|(?=<(?:parameter|param|arg)\b)|$))/gi;
    let paramMatch;
    let hasParams = false;
    while ((paramMatch = paramRegex.exec(body)) !== null) {
      const pAttrs = paramMatch[1];
      const pNameMatch = /\bname=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(pAttrs);
      if (!pNameMatch) continue;
      hasParams = true;
      const pName = pNameMatch[1];
      const pVal = paramMatch[2] !== undefined ? unescapeArg(paramMatch[2]) : '';
      args[pName] = pVal;
    }
    let argsStr = '{}';
    if (hasParams) {
      argsStr = JSON.stringify(args);
    } else {
      const trimmed = body.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        argsStr = trimmed;
      }
    }

    const effectiveStart = expandFunctionCallsStart(cur.startIndex);
    callSpans.push([effectiveStart, spanEnd]);

    toolCalls.push({
      id: cur.id || ('call_' + randomUUID().replace(/-/g, '').slice(0, 9)),
      type: 'function',
      function: {
        name: cur.name,
        arguments: argsStr
      }
    });
  }

  // 1b. 匹配 <tool_call>...</tool_call>（支持 <arg_key>/<arg_value> 键值形式、XML 包装 JSON 以及 <parameter> 形式）
  if (toolCalls.length === 0) {
    const toolCallStartRe = /<tool_call\b([^>]*?)>/gi;
    const tcMatches = [];
    let tcm;
    while ((tcm = toolCallStartRe.exec(fullText)) !== null) {
      if (isOffsetInRanges(tcm.index, fenceRanges)) continue;
      tcMatches.push({
        attrs: tcm[1],
        startIndex: tcm.index,
        bodyStart: tcm.index + tcm[0].length,
      });
    }

    for (let i = 0; i < tcMatches.length; i++) {
      const tc = tcMatches[i];
      const nextStart = (i + 1 < tcMatches.length) ? tcMatches[i + 1].startIndex : fullText.length;
      const rawSlice = fullText.slice(tc.bodyStart, nextStart);
      const closeMatch = /<\/tool_call>/i.exec(rawSlice);
      const body = closeMatch ? rawSlice.slice(0, closeMatch.index) : rawSlice;
      const spanEnd = closeMatch ? tc.bodyStart + closeMatch.index + closeMatch[0].length : nextStart;

      // 1b-a. 若 <tool_call>（或外层 <arg_value>）内直接包裹了 JSON 工具调用
      if (!/<arg_key\b/i.test(body)) {
        let jsonCandidate = body.trim();
        const outerArgMatch = /^<arg_value\b[^>]*>([\s\S]*?)(?:<\/arg_value>|$)/i.exec(jsonCandidate);
        if (outerArgMatch) jsonCandidate = outerArgMatch[1].trim();
        if (jsonCandidate.startsWith('{') || jsonCandidate.startsWith('[')) {
          const extractedJson = extractJsonToolCallsFromSlice(jsonCandidate, allowedSet);
          if (extractedJson.toolCalls.length > 0) {
            callSpans.push([tc.startIndex, spanEnd]);
            toolCalls.push(...extractedJson.toolCalls);
            continue;
          }
        }
      }

      // 1b-b. XML <arg_key>/<arg_value> 或 <parameter> 形式
      const attrNameMatch = /\bname=["']?([a-zA-Z0-9_\-\.:]+)["']?/i.exec(tc.attrs);
      const tagNameMatch = !attrNameMatch ? /^\s*<(tool_name|name)>([^<]+)<\/\1>/i.exec(body) : null;
      const bareNameMatch = (!attrNameMatch && !tagNameMatch)
        ? /^\s*([a-zA-Z0-9_\-\.:]{1,128})(?=\s*(?:<|$))/i.exec(body)
        : null;
      const rawName = attrNameMatch?.[1] || tagNameMatch?.[2] || bareNameMatch?.[1];
      const resolvedName = resolveAllowedJsonToolName(rawName, allowedSet);
      if (!resolvedName) {
        if (allowedSet && rawName && WEB_SANDBOX_XML_NAMES.has(rawName.toLowerCase())) {
          sandboxSpans.push([tc.startIndex, spanEnd]);
          rejectedSandboxCalls.push({ name: rawName, rawArgs: body.trim().slice(0, 1200) });
        }
        continue;
      }

      const idMatch = /\bid=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(tc.attrs);
      const args = {};
      const argPairRe = /<arg_key\b[^>]*>([\s\S]*?)<\/arg_key>\s*<arg_value\b[^>]*>([\s\S]*?)(?:<\/arg_value>|(?=<arg_key\b)|$)/gi;
      let apm;
      let hasArgPairs = false;
      while ((apm = argPairRe.exec(body)) !== null) {
        const k = unescapeXml(apm[1]).trim();
        if (!k) continue;
        hasArgPairs = true;
        args[k] = unescapePreservingWhitespace(apm[2]);
      }
      if (!hasArgPairs) {
        const paramRegex = /<(?:parameter|param|arg)\b([^>]*?)(?:\/>|>([\s\S]*?)(?:<\/(?:parameter|param|arg)>|(?=<(?:parameter|param|arg)\b)|$))/gi;
        let pm;
        while ((pm = paramRegex.exec(body)) !== null) {
          const pNameMatch = /\bname=["']?([a-zA-Z0-9_\-\.]+)["']?/i.exec(pm[1]);
          if (!pNameMatch) continue;
          args[pNameMatch[1]] = pm[2] !== undefined ? unescapeArg(pm[2]) : '';
        }
      }

      callSpans.push([tc.startIndex, spanEnd]);
      toolCalls.push({
        id: idMatch?.[1] || ('call_' + randomUUID().replace(/-/g, '').slice(0, 9)),
        type: 'function',
        function: {
          name: resolvedName,
          arguments: JSON.stringify(args),
        },
      });
    }
  }

  // 2. 匹配 [TOOL_CALL <name> ...] 标记
  if (toolCalls.length === 0) {
    const markerRegex = /\[TOOL_CALL(?::|\s+)?([a-zA-Z0-9_\-\.]+)(?:\s+id=([a-zA-Z0-9_\-\.]+))?\s*\]/g;
    let match;
    const matches = [];
    while ((match = markerRegex.exec(fullText)) !== null) {
      if (isOffsetInRanges(match.index, fenceRanges)) continue;
      const toolName = match[1];
      if (!isAllowed(toolName)) continue;
      matches.push({
        name: toolName,
        id: match[2],
        startIndex: match.index,
        argsStart: match.index + match[0].length,
      });
    }

    for (let i = 0; i < matches.length; i++) {
      const cur = matches[i];
      const nextStart = (i + 1 < matches.length) ? matches[i + 1].startIndex : fullText.length;
      const rawSlice = fullText.slice(cur.argsStart, nextStart);

      let parsedArgs = '{}';
      let spanEnd = cur.argsStart;
      // 仅匹配紧跟在 [TOOL_CALL ...] 后的 JSON 参数块，避免吞掉后置正文里的花括号
      const wsBeforeBrace = /^[ \t\r\n]*\{/.exec(rawSlice);
      const braceStart = wsBeforeBrace ? wsBeforeBrace[0].length - 1 : -1;
      if (braceStart !== -1) {
        let depth = 0;
        let inString = false;
        let escape = false;
        let braceEnd = -1;
        for (let pos = braceStart; pos < rawSlice.length; pos++) {
          const ch = rawSlice[pos];
          if (escape) { escape = false; continue; }
          if (ch === '\\') { escape = true; continue; }
          if (ch === '"') { inString = !inString; continue; }
          if (!inString) {
            if (ch === '{') depth++;
            else if (ch === '}') {
              depth--;
              if (depth === 0) { braceEnd = pos; break; }
            }
          }
        }
        if (braceEnd !== -1) {
          parsedArgs = rawSlice.slice(braceStart, braceEnd + 1);
          spanEnd = cur.argsStart + braceEnd + 1;
        }
      }
      try {
        JSON.parse(parsedArgs);
      } catch {
        parsedArgs = JSON.stringify({ input: parsedArgs });
      }

      toolCalls.push({
        id: cur.id || ('call_' + randomUUID().replace(/-/g, '').slice(0, 9)),
        type: 'function',
        function: {
          name: cur.name,
          arguments: parsedArgs
        }
      });
      callSpans.push([cur.startIndex, spanEnd]);
    }
  }

  // 3. 匹配纯文本 JSON 工具调用数组或对象 (如 [{"name":"multi_agent_v1__spawn_agent","arguments":{...}}])
  if (toolCalls.length === 0) {
    const extractedJson = extractJsonToolCallsFromSlice(fullText, allowedSet, fenceRanges);
    if (extractedJson.toolCalls.length > 0) {
      for (const [rawStart, rawEnd] of extractedJson.spans) {
        let effStart = rawStart;
        let effEnd = rawEnd;
        while (effStart > 0) {
          const before = fullText.slice(0, effStart);
          const wrapMatch = /(?:<tool_call\b[^>]*>|<arg_value\b[^>]*>)\s*$/i.exec(before);
          if (!wrapMatch) break;
          const wrapIdx = wrapMatch.index;
          if (isOffsetInRanges(wrapIdx, fenceRanges)) break;
          effStart = wrapIdx;
          const after = fullText.slice(effEnd);
          const closeWrap = /^\s*<\/(?:arg_value|tool_call)>/i.exec(after);
          if (closeWrap) effEnd += closeWrap[0].length;
        }
        let trailingClose;
        while ((trailingClose = /^\s*<\/(?:arg_value|tool_call)>/i.exec(fullText.slice(effEnd))) !== null) {
          effEnd += trailingClose[0].length;
        }
        callSpans.push([effStart, effEnd]);
      }
      toolCalls.push(...extractedJson.toolCalls);
    }
  }

  let cleanText = fullText;
  const allSpans = [...callSpans, ...sandboxSpans];
  if (allSpans.length > 0) {
    const sorted = allSpans
      .map(([s, e]) => [Math.max(0, s), Math.min(cleanText.length, e)])
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const span of sorted) {
      if (merged.length && span[0] <= merged[merged.length - 1][1]) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], span[1]);
      } else {
        merged.push([span[0], span[1]]);
      }
    }
    const hadLeadingProse = merged.length > 0 && fullText.slice(0, merged[0][0]).trim().length > 0;
    for (let s = merged.length - 1; s >= 0; s--) {
      cleanText = cleanText.slice(0, merged[s][0]) + cleanText.slice(merged[s][1]);
    }
    cleanText = cleanText
      .replace(/<function_calls\b[^>]*>\s*<\/function_calls>/gi, '')
      .replace(/<function_calls\b[^>]*>\s*$/i, '')
      .replace(/\n{3,}/g, '\n\n');
    cleanText = hadLeadingProse ? cleanText.trimEnd() : cleanText.trim();
  } else {
    cleanText = cleanText.trimEnd();
  }
  return { cleanText, toolCalls, rejectedSandboxCalls };
}
