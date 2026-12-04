/**
 * protocol.mjs —— Anthropic Messages 请求 → 内部消息 → 上游 prompt 的协议转换层
 *
 * 从 claude-free-proxy 的 prompt-renderer.mjs / completion-engine.mjs / responses-api.mjs
 * (normalizeTool) 移植，供 magpie 插件把网关翻译好的 Anthropic Messages 请求
 * 转换成 Claude 网页端 /completion 需要的单条 prompt + tools 载荷。
 */
import { randomUUID } from 'node:crypto';
import { hasImgBlocks } from './upstream.mjs';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const PRUNE_MAX_TOOL_CHARS = +(process.env.PRUNE_MAX_TOOL_CHARS || 8000);
export const PRUNE_KEEP_RECENT_TOOLS = +(process.env.PRUNE_KEEP_RECENT_TOOLS || 4);

/**
 * 清理 ANSI 颜色与终端控制码，规范化行结束符并去除覆盖式重绘进度条
 */
export function cleanTerminalNoise(text) {
  if (!text || typeof text !== 'string') return text;
  let s = text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
  s = s.replace(/\r\n/g, '\n');
  if (s.includes('\r')) {
    s = s.split('\n').map(l => {
      const idx = l.lastIndexOf('\r');
      return idx >= 0 ? l.slice(idx + 1) : l;
    }).join('\n');
  }
  return s;
}

/**
 * 转义消息文本中的对话标记及 XML 伪工具标签，防止用户或第三方工具返回内容伪造角色边界与工具调用
 */
export function escapePromptMarkers(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/\[(SYSTEM|USER|ASSISTANT|TOOL_CALL|TOOL_RESULT)/gi, '[\u200B$1')
    .replace(/<(\/?)(function_calls|function_call|invoke|tool_call|arg_key|arg_value)\b/gi, '<$1\u200B$2');
}

/**
 * 递归提取多类型内容块的纯文本表示
 */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => {
      if (typeof c === 'string') return c;
      if (!c || typeof c !== 'object') return '';
      if (typeof c.type === 'string' && c.type.includes('image')) return '[image]';
      if (typeof c.text === 'string') return c.text;
      if (typeof c.content === 'string') return c.content;
      if (Array.isArray(c.content)) return textOf(c.content);
      if (typeof c.refusal === 'string') return c.refusal;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    try { return JSON.stringify(content); } catch { return ''; }
  }
  return '';
}

export function pruneToolText(text, maxChars = PRUNE_MAX_TOOL_CHARS) {
  if (!text || text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.floor(maxChars * 0.3);
  const omitted = text.length - (headLen + tailLen);
  if (omitted <= 300) return text;
  const head = text.slice(0, headLen);
  const tail = text.slice(-tailLen);
  return `${head}\n\n[...反代智能瘦身: 中间省略 ${omitted} 字符 (历史工具输出已折叠，不影响当前任务)...]\n\n${tail}`;
}

/**
 * 将多轮 messages 历史渲染成一段结构化 prompt 文本（含工具调用指令）
 */
export function renderPrompt(body, opts = {}) {
  const parts = [];
  const systems = [];
  if (typeof body.system === 'string') systems.push(body.system);
  else if (Array.isArray(body.system)) {
    for (const s of body.system) {
      const t = typeof s === 'string' ? s : s?.text;
      if (t != null) systems.push(t);
    }
  }

  const msgs = body.messages || [];

  const pruneEnabled = opts.pruneEnabled !== false && process.env.PRUNE_CONTEXT !== 'off';
  const pruneMaxChars = opts.pruneMaxChars ?? PRUNE_MAX_TOOL_CHARS;
  const pruneKeepRecent = opts.pruneKeepRecent ?? PRUNE_KEEP_RECENT_TOOLS;

  const toolIndices = [];
  for (let idx = 0; idx < msgs.length; idx++) {
    const role = msgs[idx]?.role;
    if (role === 'tool' || role === 'function') toolIndices.push(idx);
  }

  const recentToolThresholdIdx = pruneKeepRecent <= 0
    ? Infinity
    : (toolIndices.length > pruneKeepRecent
      ? toolIndices[toolIndices.length - pruneKeepRecent]
      : -1);

  let prunedCount = 0;
  let savedChars = 0;

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'system' || m.role === 'developer') {
      systems.push(textOf(m.content));
      continue;
    }
    if (m.role === 'user') {
      const uText = escapePromptMarkers(cleanTerminalNoise(textOf(m.content)));
      parts.push(`[USER]\n${uText}`);
    } else if (m.role === 'assistant') {
      let t = escapePromptMarkers(textOf(m.content));
      for (const tc of m.tool_calls || []) {
        t += `\n[TOOL_CALL ${tc.function?.name || 'unknown'}${tc.id ? ' id=' + tc.id : ''}] ${tc.function?.arguments || '{}'}`;
      }
      parts.push(`[ASSISTANT]\n${t || '(no content)'}`);
    } else if (m.role === 'tool' || m.role === 'function') {
      let rawText = cleanTerminalNoise(textOf(m.content));
      if (pruneEnabled && i < recentToolThresholdIdx && rawText.length > pruneMaxChars) {
        const pruned = pruneToolText(rawText, pruneMaxChars);
        savedChars += (rawText.length - pruned.length);
        prunedCount++;
        rawText = pruned;
      }
      const safeRawText = escapePromptMarkers(rawText);
      const label = m.name && m.tool_call_id ? `${m.name} id=${m.tool_call_id}` : (m.name || m.tool_call_id || '');
      parts.push(`[TOOL_RESULT ${label}${m.is_error === true ? ' is_error=true' : ''}]\n${safeRawText}`);
    }
  }

  const hasTools = (Array.isArray(body?.tools) && body.tools.length > 0) ||
                   (Array.isArray(body?.functions) && body.functions.length > 0);
  if (hasTools) {
    systems.push(buildToolCallingInstruction(body));
  }

  if (opts.skillsSection) systems.push(opts.skillsSection);

  let prompt = '';
  if (systems.length) prompt += `[SYSTEM]\n${systems.join('\n\n')}\n\n`;
  prompt += parts.join('\n\n');
  if (hasTools && parts.length > 0) {
    const tailReminder = buildToolTailReminder(body);
    if (tailReminder) prompt += `\n\n${tailReminder}`;
  }

  if (prunedCount > 0 && savedChars > 0 && typeof opts.onPruned === 'function') {
    opts.onPruned({ prunedCount, savedChars });
  }

  return prompt.trim() || 'hi';
}

/**
 * 思考档位映射：优先插件 options.effort，其次请求里的 effort / reasoning_effort / thinking
 */
export function pickEffort(body, defaultEffort = 'max') {
  const curDef = EFFORTS.includes(String(defaultEffort || '').toLowerCase())
    ? String(defaultEffort).toLowerCase() : 'max';
  if (!body || typeof body !== 'object') return curDef;
  const norm = v => (typeof v === 'string' && EFFORTS.includes(v.toLowerCase())) ? v.toLowerCase() : null;
  const direct = norm(body.effort);
  if (direct) return direct;
  const re = typeof body.reasoning_effort === 'string' ? body.reasoning_effort.toLowerCase() : '';
  if (re === 'none' || re === 'off') return null;
  if (re === 'minimal') return 'low';
  const mapped = norm(re);
  if (mapped) return mapped;
  const th = body.thinking;
  if (th && typeof th === 'object') {
    if (th.type === 'disabled') return null;
    if (th.type === 'enabled') {
      const b = +th.budget_tokens || 0;
      return b >= 10000 ? 'max' : b >= 4096 ? 'xhigh' : 'high';
    }
  }
  return curDef;
}

export function countTokens(s) {
  if (!s) return 0;
  const str = String(s);
  let cjk = 0, other = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x3000 && cp <= 0x303f) ||
        (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xf900 && cp <= 0xfaff)) {
      cjk++;
    } else other++;
  }
  return Math.ceil(cjk + other / 4);
}

export function estimateInputTokens({ prompt, tools }) {
  return Math.max(1, countTokens(prompt) + (tools ? countTokens(JSON.stringify(tools)) : 0));
}

// 托管型工具（web_search / tool_search / mcp 等）由客户端或上游自行执行，插件侧不伪造同名空壳函数
const HOSTED_TOOL_TYPES = new Set([
  'web_search', 'web_search_preview', 'web_search_preview_2025_03_11',
  'local_shell', 'image_generation', 'computer_use', 'computer_use_preview',
  'tool_search', 'mcp', 'file_search', 'code_interpreter',
]);

const WEB_SANDBOX_TOOL_NAMES = [
  'str_replace', 'create_file', 'view', 'bash_tool',
  'present_files', 'repl', 'str_replace_based_edit_tool',
];

function extractDeclaredToolNames(body) {
  const rawTools = Array.isArray(body?.tools) && body.tools.length > 0
    ? body.tools
    : (Array.isArray(body?.functions) ? body.functions : []);
  const names = [];
  const seen = new Set();
  for (const t of rawTools) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.type === 'string' && HOSTED_TOOL_TYPES.has(t.type)) continue;
    const f = (t.function && typeof t.function === 'object') ? t.function : t;
    const rawName = String(f.name || t.name || '').trim().slice(0, 64);
    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    names.push(rawName);
  }
  return names;
}

function buildToolCallingInstruction(body) {
  const declaredNames = extractDeclaredToolNames(body);
  const declaredLower = new Set(declaredNames.map((n) => n.toLowerCase()));
  const findDeclared = (candidates) => {
    for (const cand of candidates) {
      const target = cand.toLowerCase();
      const hit = declaredNames.find((n) => n.toLowerCase() === target);
      if (hit) return hit;
    }
    return null;
  };
  const absentSandbox = WEB_SANDBOX_TOOL_NAMES
    .filter((n) => !declaredLower.has(n))
    .map((n) => `"${n}"`);
  absentSandbox.push('"/mnt/skills"');

  const hints = [];
  if (!declaredLower.has('str_replace')) {
    const editTool = findDeclared(['Edit', 'edit_file', 'edit', 'replace_in_file', 'file_edit', 'apply_patch']);
    if (editTool) hints.push(`use "${editTool}" instead of "str_replace"`);
  }
  if (!declaredLower.has('view')) {
    const readTool = findDeclared(['Read', 'read_file', 'file_read', 'read', 'exec_command', 'shell_command']);
    if (readTool) hints.push(`use "${readTool}" instead of "view"`);
  }
  if (!declaredLower.has('create_file')) {
    const writeTool = findDeclared(['Write', 'write_file', 'write_to_file', 'file_write', 'write', 'apply_patch']);
    if (writeTool) hints.push(`use "${writeTool}" instead of "create_file"`);
  }
  if (!declaredLower.has('bash_tool')) {
    const shellTool = findDeclared(['Bash', 'bash', 'PowerShell', 'shell', 'run_command', 'exec_command', 'shell_command']);
    if (shellTool) hints.push(`use "${shellTool}" instead of "bash_tool"`);
  }

  const isCodexShell = (declaredLower.has('exec_command') || declaredLower.has('shell_command')) && !declaredLower.has('read');
  const codexGuard = isCodexShell
    ? ' Use declared tools (such as exec_command / apply_patch) to read files, edit files, or run commands; NEVER call "view" or use "view_image" to read text/code files.'
    : '';
  const rule4Tail = (hints.length
    ? ` Instead, use the declared tools (e.g., ${hints.join('; ')}).`
    : ' Answer or execute directly using available declared tools.') + codexGuard;

  let rule5 = '5. All tools are declared in the tools list; call them directly by their full names, including MCP tools such as mcp__<service>__<tool>.';
  if (declaredNames.length > 0) {
    const shown = declaredNames.slice(0, 50);
    const more = declaredNames.length > 50 ? `, ... (+${declaredNames.length - 50} more)` : '';
    rule5 = `5. Call declared tools directly by their exact full names (including MCP tools such as mcp__<service>__<tool>). Declared tools: ${shown.join(', ')}${more}.`;
  }

  return (
    '[TOOL CALLING INSTRUCTION]\n' +
    '1. You are equipped with real tools via native tool_use. Invoke only the tools explicitly declared in the tools list.\n' +
    '2. The tags "[TOOL_CALL ...]" and "[TOOL_RESULT ...]" in previous messages are historical conversation transcription markers only.\n' +
    '3. CRITICAL: When calling tools (including parallel tool calls), you MUST invoke native tool calls (tool_use). NEVER output literal "[TOOL_CALL ...]", "<function_calls>", "<invoke>", "<tool_call>", "<arg_key>", "<arg_value>", or raw JSON tool-call arrays/objects like [{"name":"...","arguments":{...}}] in your response content.\n' +
    `4. Internal web/container sandbox tools (${absentSandbox.join(', ')}) do NOT exist in this session and MUST NEVER be called.${rule4Tail}\n` +
    rule5
  );
}

function buildToolTailReminder(body) {
  const declaredNames = extractDeclaredToolNames(body);
  if (declaredNames.length === 0) return '';
  const declaredLower = new Set(declaredNames.map((n) => n.toLowerCase()));
  const findDeclared = (candidates) => {
    for (const cand of candidates) {
      const target = cand.toLowerCase();
      const hit = declaredNames.find((n) => n.toLowerCase() === target);
      if (hit) return hit;
    }
    return null;
  };
  const absentSandbox = WEB_SANDBOX_TOOL_NAMES
    .filter((n) => !declaredLower.has(n))
    .map((n) => `"${n}"`);
  const shown = declaredNames.slice(0, 25);
  const more = declaredNames.length > 25 ? `, ... (+${declaredNames.length - 25} more)` : '';
  const shellName = findDeclared(['exec_command', 'shell_command']);
  const editName = findDeclared(['apply_patch', 'Edit', 'edit_file']);
  const isCodexShell = Boolean(shellName) && !declaredLower.has('read') && !declaredLower.has('read_file');

  let actionHint = '';
  if (isCodexShell) {
    actionHint = ` To read files or inspect directories, call "${shellName}" (NEVER call "view" or "view_image" for text/code files); to edit files, use "${editName || shellName}".`;
  } else {
    const pairs = [];
    const readTool = !declaredLower.has('view') ? findDeclared(['Read', 'read_file']) : null;
    const editTool = !declaredLower.has('str_replace') ? findDeclared(['Edit', 'edit_file']) : null;
    const writeTool = !declaredLower.has('create_file') ? findDeclared(['Write', 'write_file']) : null;
    const bashTool = !declaredLower.has('bash_tool') ? findDeclared(['Bash', 'bash']) : null;
    if (readTool) pairs.push(`"${readTool}" not "view"`);
    if (editTool) pairs.push(`"${editTool}" not "str_replace"`);
    if (writeTool) pairs.push(`"${writeTool}" not "create_file"`);
    if (bashTool) pairs.push(`"${bashTool}" not "bash_tool"`);
    if (pairs.length) actionHint = ` Use ${pairs.join(', ')}.`;
  }
  const banClause = absentSandbox.length ? ` NEVER call ${absentSandbox.join('/')}.` : '';
  return `[TOOL REMINDER] Invoke ONLY declared native tool_use (${shown.join(', ')}${more}).${banClause}${actionHint} Never output raw JSON or <tool_call> XML tool-call text.`;
}

/**
 * 工具定义归一化（认 OpenAI function / Anthropic input_schema / parameters 等形状）
 */
export function normalizeTool(t) {
  if (!t || typeof t !== 'object') return null;
  if (typeof t.type === 'string' && HOSTED_TOOL_TYPES.has(t.type)) return null;
  const f = (t.function && typeof t.function === 'object') ? t.function : t;
  const name = String(f.name || t.name || '');
  if (!name) return null;
  const schema = f.parameters || f.input_schema || t.parameters || t.input_schema ||
    t.schema || (t.format && typeof t.format === 'object' ? t.format : null) ||
    (t.custom && typeof t.custom === 'object' ? t.custom : null);
  return {
    type: 'function',
    name: name.slice(0, 64),
    description: String(f.description || t.description || '').slice(0, 1000),
    parameters: (schema && typeof schema === 'object' && !Array.isArray(schema))
      ? schema : { type: 'object', properties: {} },
  };
}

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
 * 映射请求模型名称至上游 Claude 免费档支持的模型
 */
export function mapModel(m) {
  if (m != null && typeof m !== 'string') throw Object.assign(new Error('model must be a string'), { status: 400 });
  const s = (m || '').toLowerCase();
  if (s.includes('haiku')) return 'claude-haiku-5-5';
  // free 档没有 Opus / Fable 权限，统一映射到 Sonnet
  return 'claude-sonnet-5-5';
}

/**
 * 把 Anthropic Messages 的消息列表转换成内部 Chat Completion 消息列表：
 * assistant 的 tool_use → tool_calls；user 的 tool_result → role:'tool' 消息。
 * 与 claude-free-proxy completion-engine.messageToChat 行为一致。
 */
export function messageToChat({ role, content }) {
  if (!Array.isArray(content)) return [{ role, content }];
  const payload = blocks => hasImgBlocks(blocks) ? blocks : textOf(blocks);
  if (role === 'assistant') {
    const calls = content.filter(b => b.type === 'tool_use').map(b => ({
      id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
    }));
    return [{ role, content: payload(content), tool_calls: calls.length ? calls : undefined }];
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
 * 构建发往上游 Claude Web 的请求体
 */
export function buildUpstreamBody(body, model, {
  tz = null,
  effortDefault = 'max',
  skillsSection = '',
  pruneEnabled = true,
  pruneMaxChars,
  pruneKeepRecent,
} = {}) {
  const timezone = tz || process.env.TZ || 'Asia/Shanghai';
  const out = {
    prompt: renderPrompt(body, { pruneEnabled, pruneMaxChars, pruneKeepRecent, skillsSection }),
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
  const effort = pickEffort(body, effortDefault);
  if (effort) out.effort = effort;
  return out;
}
