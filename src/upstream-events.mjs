// Parse complete SSE records across arbitrary byte boundaries. Never turn untrusted text,
// a partially received JSON object, or EOF in the middle of a turn into an executable call.
const MAX_FRAME = 8 * 1024 * 1024,
  MAX_ARGS = 16 * 1024 * 1024;
const IDLE = Symbol('idle');
const bad = (reason) =>
  Object.assign(new Error(`Invalid upstream stream: ${reason}`), { kind: 'upstream_stream', status: 502 });
function interrupted(clock, transportCause, cause, partialFrame = false) {
  return Object.assign(bad('transport interrupted'), {
    code: 'UPSTREAM_TRANSPORT_INTERRUPTED', transportCause, transportPhase: clock.phase, cause, partialFrame,
  });
}
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const DELTA_FIELDS = [
  'partial_json', 'input', 'signature', 'text', 'thinking', 'summary',
  'message', 'display_content', 'tool_use_id', 'arguments', 'args', 'input_json', 'json', 'delta',
];
const TOOL_ARGUMENT_FIELDS = ['partial_json', 'arguments', 'args', 'input_json', 'json', 'delta'];
const TOOL_DELTA_METADATA = new Set([
  'id', 'name', 'index', 'tool_use_id', 'tool_call_id', 'call_id', 'content_block_id',
  'tool_name', 'function_name', 'sequence', 'offset',
]);
const TOOL_UPDATE_DELTA = Symbol('tool_update_delta');
const UNSUPPORTED_TOOL_META = Symbol.for('cfp.unsupported_tool_meta');
const TOOL_UPDATE_FIELDS = new Set(['type', 'message', 'display_content', 'tool_use_id']);
const UNSUPPORTED_TOOL_TEXT = '上游请求了本次请求未声明的工具；未执行该调用。';
function valueShape(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (!object(value)) return typeof value;
  if (depth >= 2) return 'object';
  const keys = Object.keys(value);
  const nested = keys.slice(0, 4).map((key) => `${safeFieldName(key)}:${valueShape(value[key], depth + 1)}`);
  if (keys.length > nested.length) nested.push(`+${keys.length - nested.length}`);
  return `object${nested.length ? `{${nested.join(',')}}` : ''}`;
}
function safeFieldName(key) {
  return /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/.test(key) ? key : '<key>';
}
function safeTypeToken(type) {
  return typeof type === 'string' && /^[A-Za-z_][A-Za-z0-9_.:-]{0,47}$/.test(type) ? type : 'other-string';
}
function invalidToolDelta(d) {
  const type = typeof d?.type === 'string' ? safeTypeToken(d.type) : typeof d?.type;
  const fields = object(d) ? DELTA_FIELDS.filter((key) => Object.hasOwn(d, key)) : [];
  const entries = object(d) ? Object.entries(d).filter(([key]) => key !== 'type') : [];
  const extras = entries.filter(([key]) => !DELTA_FIELDS.includes(key));
  const extraFields = extras.length;
  const shape = entries.slice(0, 8).map(([key, value]) => `${safeFieldName(key)}:${valueShape(value)}`);
  if (entries.length > shape.length) shape.push(`+${entries.length - shape.length}`);
  const partialJson = object(d) && Object.hasOwn(d, 'partial_json') ? typeof d.partial_json : 'missing';
  return bad(`invalid tool delta (type=${type}, partial_json=${partialJson}, fields=${fields.join(',') || 'none'}, extra_fields=${extraFields}, shape=${shape.join(',') || 'none'})`);
}
function matchesToolId(value, block, sourceId) {
  return typeof value === 'string' && value.trim() && (value === block.id || !sourceId || value === sourceId);
}
function toolUseBlockUpdate(d, blockIndex, block, sourceId) {
  if (!object(d) || d.type !== 'tool_use_block_update_delta') return null;
  if (
    typeof d.message !== 'string' ||
    !Object.hasOwn(d, 'display_content') ||
    !(d.display_content === null || typeof d.display_content === 'string' || object(d.display_content) || Array.isArray(d.display_content)) ||
    !matchesToolId(d.tool_use_id, block, sourceId) ||
    Object.keys(d).some((key) => !TOOL_UPDATE_FIELDS.has(key))
  ) return null;
  return TOOL_UPDATE_DELTA;
}
function toolArgumentFragment(d, blockIndex, block, sourceId) {
  if (!object(d)) return null;
  const update = toolUseBlockUpdate(d, blockIndex, block, sourceId);
  if (update) return update;
  if (d.type === 'input_json_delta') return typeof d.partial_json === 'string' ? d.partial_json : null;
  if (typeof d.type !== 'string' || !/^(?:tool|function|input|argument|json)(?:$|[_:.:-])/i.test(d.type)) return null;

  const candidates = TOOL_ARGUMENT_FIELDS.filter((key) => typeof d[key] === 'string');
  if (candidates.length !== 1) return null;
  const allowed = new Set(['type', ...TOOL_ARGUMENT_FIELDS, ...TOOL_DELTA_METADATA]);
  if (Object.keys(d).some((key) => !allowed.has(key))) return null;

  const allowedNames = new Map([[block.name, null]]);
  for (const key of ['name', 'tool_name', 'function_name']) {
    if (d[key] === undefined) continue;
    if (typeof d[key] !== 'string' || !resolveToolName(d[key], allowedNames))
      return null;
  }
  for (const key of ['id', 'tool_use_id', 'tool_call_id', 'call_id', 'content_block_id']) {
    if (d[key] !== undefined && !matchesToolId(d[key], block, sourceId)) return null;
  }
  if (d.index !== undefined && d.index !== blockIndex) return null;
  for (const key of ['sequence', 'offset']) {
    if (d[key] !== undefined && (!Number.isSafeInteger(d[key]) || d[key] < 0)) return null;
  }
  return d[candidates[0]];
}
function invalidMessageStopReason(ev, state) {
  const reason = ev?.delta?.stop_reason;
  const token = typeof reason === 'string' ? safeTypeToken(reason) : typeof reason;
  return bad(`invalid message stop reason (stop_reason=${token}, started=${state.started}, open_blocks=${state.openBlocks}, reason_seen=${state.reasonSeen})`);
}
// 托管工具名（web_search / tool_search 等）在本链路没有执行器，禁止参与短名归一：
// 否则 tool_search 会被误派给某个 MCP 服务里的同名工具（例如 mcp__binance__tool_search）。
const RESERVED_TOOL_NAMES = new Set([
  'tool_search', 'web_search', 'web_search_preview', 'local_shell',
  'image_generation', 'computer_use', 'file_search', 'code_interpreter', 'mcp',
]);
function stripToolPrefix(name) {
  if (typeof name !== 'string') return '';
  let candidate = name.trim();
  for (const prefix of ['functions.', 'function.']) {
    if (candidate.toLowerCase().startsWith(prefix)) {
      candidate = candidate.slice(prefix.length);
      break;
    }
  }
  return candidate;
}
const lastSeg = (toolName) => {
  const s = String(toolName || '');
  const idx = s.lastIndexOf('__');
  return (idx >= 0 ? s.slice(idx + 2) : s).toLowerCase();
};
function resolveToolName(name, declared) {
  if (typeof name === 'string' && declared.has(name)) return name;
  if (name == null || (typeof name === 'string' && !name.trim())) {
    if (declared.size !== 1) return null;
    const only = declared.keys().next().value;
    console.warn(`[tool-guard] 上游工具块缺少 name，按唯一已声明工具回填: ${only}`);
    return only;
  }
  if (typeof name !== 'string') return null;
  const candidate = stripToolPrefix(name);
  const normalized = candidate.toLowerCase();
  const matches = [...declared.keys()].filter((toolName) => toolName.toLowerCase() === normalized);
  if (matches.length === 1) return matches[0];
  if (RESERVED_TOOL_NAMES.has(normalized)) {
    console.warn(`[tool-guard] 托管工具名不在本链路可用（不参与短名归一）: ${candidate}`);
    return null;
  }
  // 唯一后缀容忍：模型常省略 MCP 命名空间前缀（report_install -> mcp__srv__report_install）。
  // 只有恰好命中一个已声明工具时才回填，避免把调用派给错误工具。
  const tail = [...declared.keys()].filter((toolName) => lastSeg(toolName) === normalized);
  if (tail.length === 1) {
    console.warn(`[tool-guard] 短名容忍: ${candidate} -> ${tail[0]}`);
    return tail[0];
  }
  if (tail.length > 1) {
    console.warn(`[tool-guard] 短名有歧义，拒绝执行: ${candidate}（候选: ${tail.slice(0, 5).join(', ')}）`);
  }
  console.warn(`[tool-guard] 未声明的工具名: ${candidate.slice(0, 80)}；已声明: ${[...declared.keys()].slice(0, 8).join(', ') || '(none)'}${declared.size > 8 ? '…' : ''}`);
  return null;
}

const SANDBOX_ALIAS_NAMES = new Set([
  'str_replace', 'create_file', 'file_create', 'view', 'bash_tool',
  'str_replace_based_edit_tool', 'str_replace_editor',
]);

const SANDBOX_TOOL_SUGGESTIONS = {
  str_replace: ['Edit', 'edit_file', 'edit', 'replace_in_file', 'apply_patch', 'exec_command', 'shell_command', 'Write'],
  str_replace_based_edit_tool: ['Edit', 'Read', 'Write', 'edit_file', 'read_file', 'write_file', 'apply_patch', 'exec_command'],
  str_replace_editor: ['Edit', 'Read', 'Write', 'edit_file', 'read_file', 'write_file', 'apply_patch', 'exec_command'],
  create_file: ['Write', 'write_file', 'write_to_file', 'Edit', 'apply_patch', 'exec_command', 'shell_command'],
  file_create: ['Write', 'write_file', 'write_to_file', 'Edit', 'apply_patch', 'exec_command', 'shell_command'],
  view: ['Read', 'read_file', 'exec_command', 'shell_command', 'pwsh', 'Glob', 'Grep'],
  bash_tool: ['Bash', 'exec_command', 'shell_command', 'PowerShell', 'pwsh', 'bash', 'shell', 'run_command'],
  present_files: ['Write', 'Read', 'exec_command', 'shell_command'],
  repl: ['Bash', 'exec_command', 'shell_command', 'PowerShell', 'pwsh'],
};

const EDIT_TARGETS = ['Edit', 'edit_file', 'edit', 'replace_in_file', 'file_edit'];
const EDIT_PROP_GROUPS = [
  ['file_path', 'path', 'filepath', 'file', 'target_file'],
  ['old_string', 'old_str', 'old_text', 'search', 'target_content'],
  ['new_string', 'new_str', 'new_text', 'replacement', 'replacement_content'],
];

const WRITE_TARGETS = ['Write', 'write_file', 'write_to_file', 'file_write', 'write'];
const WRITE_PROP_GROUPS = [
  ['file_path', 'path', 'filepath', 'file', 'target_file'],
  ['content', 'file_text', 'text', 'contents'],
];

const READ_TARGETS = ['Read', 'read_file', 'file_read', 'read'];
const READ_PROP_GROUPS = [
  ['file_path', 'path', 'filepath', 'file', 'target_file'],
];

const BASH_TARGETS = ['Bash', 'exec_command', 'shell_command', 'bash', 'run_shell_command', 'execute_bash', 'shell', 'run_command'];
const BASH_PROP_GROUPS = [
  ['command', 'cmd'],
];

function firstString(raw, keys) {
  for (const key of keys) {
    if (Object.hasOwn(raw, key) && typeof raw[key] === 'string') return raw[key];
  }
  return null;
}

function findDeclaredTarget(declared, preferredNames, requiredPropGroups) {
  if (!declared?.size) return null;
  for (const preferred of preferredNames) {
    let actualName = null;
    if (declared.has(preferred)) {
      actualName = preferred;
    } else {
      const lower = preferred.toLowerCase();
      const ciMatches = [...declared.keys()].filter((k) => k.toLowerCase() === lower);
      if (ciMatches.length === 1) actualName = ciMatches[0];
    }
    if (!actualName) continue;
    const schema = declared.get(actualName);
    const props = object(schema?.properties) ? schema.properties : null;
    if (!props) continue;
    const keys = [];
    let allMatched = true;
    for (const group of requiredPropGroups) {
      const matchedKey = group.find((k) => Object.hasOwn(props, k));
      if (!matchedKey) {
        allMatched = false;
        break;
      }
      keys.push(matchedKey);
    }
    if (allMatched) return { name: actualName, schema, props, keys };
  }
  return null;
}

function hasSandboxAliasCandidate(aliasKey, declared) {
  if (!SANDBOX_ALIAS_NAMES.has(aliasKey) || !declared?.size) return false;
  if (aliasKey === 'str_replace') return !!findDeclaredTarget(declared, EDIT_TARGETS, EDIT_PROP_GROUPS);
  if (aliasKey === 'create_file' || aliasKey === 'file_create') {
    return !!findDeclaredTarget(declared, WRITE_TARGETS, WRITE_PROP_GROUPS);
  }
  if (aliasKey === 'view') return !!findDeclaredTarget(declared, READ_TARGETS, READ_PROP_GROUPS);
  if (aliasKey === 'bash_tool') return !!findDeclaredTarget(declared, BASH_TARGETS, BASH_PROP_GROUPS);
  if (aliasKey === 'str_replace_based_edit_tool' || aliasKey === 'str_replace_editor') {
    return !!(
      findDeclaredTarget(declared, EDIT_TARGETS, EDIT_PROP_GROUPS) ||
      findDeclaredTarget(declared, WRITE_TARGETS, WRITE_PROP_GROUPS) ||
      findDeclaredTarget(declared, READ_TARGETS, READ_PROP_GROUPS)
    );
  }
  return false;
}

function translateSandboxEdit(raw, declared) {
  if (!object(raw)) return null;
  const target = findDeclaredTarget(declared, EDIT_TARGETS, EDIT_PROP_GROUPS);
  if (!target) return null;
  const pathVal = firstString(raw, ['path', 'file_path', 'filepath']);
  if (!pathVal || !pathVal.trim().length) return null;
  const oldVal = firstString(raw, ['old_str', 'old_string']);
  if (oldVal === null || !oldVal.length) return null;
  const rawNew = Object.hasOwn(raw, 'new_str')
    ? raw.new_str
    : (Object.hasOwn(raw, 'new_string') ? raw.new_string : undefined);
  if (rawNew !== undefined && typeof rawNew !== 'string') return null;
  const newVal = rawNew ?? '';
  const [pathKey, oldKey, newKey] = target.keys;
  const args = { [pathKey]: pathVal, [oldKey]: oldVal, [newKey]: newVal };
  if (typeof raw.replace_all === 'boolean' && Object.hasOwn(target.props, 'replace_all')) {
    args.replace_all = raw.replace_all;
  }
  return { name: target.name, schema: target.schema, args };
}

function translateSandboxWrite(raw, declared) {
  if (!object(raw)) return null;
  const target = findDeclaredTarget(declared, WRITE_TARGETS, WRITE_PROP_GROUPS);
  if (!target) return null;
  const pathVal = firstString(raw, ['path', 'file_path', 'filepath']);
  if (!pathVal || !pathVal.trim().length) return null;
  const contentVal = firstString(raw, ['file_text', 'content', 'text']);
  if (contentVal === null) return null;
  const [pathKey, contentKey] = target.keys;
  return {
    name: target.name,
    schema: target.schema,
    args: { [pathKey]: pathVal, [contentKey]: contentVal },
  };
}

function translateSandboxRead(raw, declared) {
  if (!object(raw)) return null;
  const target = findDeclaredTarget(declared, READ_TARGETS, READ_PROP_GROUPS);
  if (!target) return null;
  const pathVal = firstString(raw, ['path', 'file_path', 'filepath']);
  if (!pathVal || !pathVal.trim().length) return null;
  const [pathKey] = target.keys;
  const args = { [pathKey]: pathVal };
  if (raw.view_range !== undefined) {
    if (
      !Array.isArray(raw.view_range) ||
      raw.view_range.length !== 2 ||
      !Number.isInteger(raw.view_range[0]) ||
      !Number.isInteger(raw.view_range[1])
    ) {
      return null;
    }
    const [start, end] = raw.view_range;
    if (start < 1 || (end !== -1 && end < start)) return null;
    if (Object.hasOwn(target.props, 'offset')) args.offset = start;
    else if (Object.hasOwn(target.props, 'start_line')) args.start_line = start;
    if (end !== -1) {
      if (Object.hasOwn(target.props, 'limit')) args.limit = end - start + 1;
      else if (Object.hasOwn(target.props, 'end_line')) args.end_line = end;
    }
  }
  return { name: target.name, schema: target.schema, args };
}

function translateSandboxBash(raw, declared) {
  if (!object(raw)) return null;
  const target = findDeclaredTarget(declared, BASH_TARGETS, BASH_PROP_GROUPS);
  if (!target) return null;
  const cmdVal = firstString(raw, ['command', 'cmd']);
  if (!cmdVal || !cmdVal.trim().length) return null;
  const [cmdKey] = target.keys;
  const args = { [cmdKey]: cmdVal };
  if (typeof raw.description === 'string' && Object.hasOwn(target.props, 'description')) {
    args.description = raw.description;
  }
  if (typeof raw.workdir === 'string' && Object.hasOwn(target.props, 'workdir')) {
    args.workdir = raw.workdir;
  }
  return { name: target.name, schema: target.schema, args };
}

function translateSandboxToolCall(aliasKey, rawValue, declared) {
  if (!object(rawValue)) return null;
  if (aliasKey === 'str_replace') return translateSandboxEdit(rawValue, declared);
  if (aliasKey === 'create_file' || aliasKey === 'file_create') return translateSandboxWrite(rawValue, declared);
  if (aliasKey === 'view') return translateSandboxRead(rawValue, declared);
  if (aliasKey === 'bash_tool') return translateSandboxBash(rawValue, declared);
  if (aliasKey === 'str_replace_based_edit_tool' || aliasKey === 'str_replace_editor') {
    if (rawValue.command === 'str_replace') return translateSandboxEdit(rawValue, declared);
    if (rawValue.command === 'create') return translateSandboxWrite(rawValue, declared);
    if (rawValue.command === 'view') return translateSandboxRead(rawValue, declared);
    return null;
  }
  return null;
}

// 为被拒绝的调用给出相近的已声明工具名，避免模型反复盲调
function suggestTools(name, declared) {
  const raw = stripToolPrefix(name).toLowerCase();
  if (!raw) return [];
  if (RESERVED_TOOL_NAMES.has(raw)) return []; // 托管工具不做"相近工具"暗示，避免再指向错误工具
  const keys = [...declared.keys()];
  const hints = SANDBOX_TOOL_SUGGESTIONS[raw];
  if (hints) {
    const out = [];
    for (const hint of hints) {
      const hintLower = hint.toLowerCase();
      const matched = keys.find((k) => k.toLowerCase() === hintLower);
      if (matched && !out.includes(matched)) out.push(matched);
      if (out.length >= 3) break;
    }
    return out;
  }
  const same = keys.filter((toolName) => lastSeg(toolName) === raw);
  const contains = keys.filter((toolName) => !same.includes(toolName) && toolName.toLowerCase().includes(raw));
  return [...same, ...contains].slice(0, 3);
}
function uniqueToolId(id, index, used) {
  if (typeof id === 'string' && id.trim() && !used.has(id)) return id;
  let generated = `toolu_compat_${index}`;
  while (used.has(generated)) generated += '_';
  return generated;
}
function duration(value, fallback, min) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= min && n <= 1800000 ? n : fallback;
}

// Keep the longer deadline through a gap between thinking and the first nonempty text.
// Once a tool starts, its buffered arguments must still complete on the normal deadline.
// Compare only stable envelope fields. Usage and other counters can change on a repeated header.
function startIdentity(message) {
  if (message !== undefined && !object(message)) throw bad('invalid message start');
  if (message?.content !== undefined && (!Array.isArray(message.content) || message.content.length))
    throw bad('unexpected initial message content');
  const identity = {};
  for (const key of ['id', 'uuid', 'role', 'model', 'type']) {
    const value = message?.[key];
    if (value == null || value === '') continue;
    if (typeof value !== 'string' || !value.trim()) throw bad('invalid message start identity');
    identity[key] = value;
  }
  return identity;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractUuid(obj) {
  if (!obj) return null;
  if (obj.uuid && typeof obj.uuid === 'string') return obj.uuid.toLowerCase();
  if (obj.id && typeof obj.id === 'string' && UUID_REGEX.test(obj.id)) return obj.id.toLowerCase();
  return null;
}

function mergeStartIdentity(first, next, inPrelude, onMessageUuid) {
  if (first.role && next.role && first.role !== next.role) {
    throw Object.assign(bad('conflicting message start: role clash'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
  }
  if (first.type && next.type && first.type !== next.type) {
    throw Object.assign(bad('conflicting message start: type clash'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
  }

  if (first.uuid && next.uuid && first.uuid.toLowerCase() !== next.uuid.toLowerCase()) {
    throw Object.assign(bad('conflicting message start: conflicting explicit uuid'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
  }

  const firstUuid = extractUuid(first);
  const nextUuid = extractUuid(next);
  const resolvedUuid = next.uuid || first.uuid || (firstUuid && firstUuid === nextUuid ? nextUuid : null);

  const seenUuids = (first._seenUuids ??= new Set());
  if (first.uuid) seenUuids.add(first.uuid.toLowerCase());
  if (resolvedUuid && !seenUuids.has(resolvedUuid.toLowerCase())) {
    seenUuids.add(resolvedUuid.toLowerCase());
    if (typeof onMessageUuid === 'function') {
      try { onMessageUuid(resolvedUuid); } catch {}
    }
  }

  const knownIds = (first._knownIds ??= new Set());
  if (first.id) knownIds.add(first.id);
  if (first.uuid) knownIds.add(first.uuid);
  if (firstUuid) knownIds.add(firstUuid);

  const firstPlaceholder = !(first.id || first.uuid);
  const nextPlaceholder = !(next.id || next.uuid);

  if (!inPrelude && nextPlaceholder) {
    throw Object.assign(bad('conflicting message start: missing id'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
  }

  let linked = false;
  if (first.id && next.id && first.id === next.id) linked = true;
  else if (firstUuid && nextUuid && firstUuid === nextUuid) linked = true;
  else if (first.id && next.uuid && first.id.toLowerCase() === next.uuid.toLowerCase()) linked = true;
  else if (first.uuid && next.id && first.uuid.toLowerCase() === next.id.toLowerCase()) linked = true;
  else if (next.id && knownIds.has(next.id)) linked = true;
  else if (next.uuid && knownIds.has(next.uuid)) linked = true;

  if (!linked) {
    if (!(inPrelude && (firstPlaceholder || nextPlaceholder))) {
      throw Object.assign(bad('conflicting message start: unrelated id'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
    }
  }

  if (next.id) knownIds.add(next.id);
  if (next.uuid) knownIds.add(next.uuid);
  if (nextUuid) knownIds.add(nextUuid);

  if (first.id && next.id && first.id !== next.id) {
    const neitherIsUuid = !UUID_REGEX.test(first.id) && !UUID_REGEX.test(next.id);
    if (!inPrelude && neitherIsUuid) {
      throw Object.assign(bad('conflicting message start: concrete id mismatch'), { code: 'UPSTREAM_MESSAGE_CONFLICT' });
    }
  }

  const result = { ...first, ...next };
  Object.defineProperty(result, '_knownIds', { value: knownIds, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(result, '_seenUuids', { value: seenUuids, enumerable: false, writable: true, configurable: true });
  if (!inPrelude) {
    if (first.id) result.id = first.id;
    if (first.model) result.model = first.model;
  } else {
    if (next.id && !UUID_REGEX.test(next.id)) {
      result.id = next.id;
    } else if (first.id && !UUID_REGEX.test(first.id)) {
      result.id = first.id;
    } else if (next.id) {
      result.id = next.id;
    }
    if (next.model) result.model = next.model;
  }
  if (resolvedUuid) result.uuid = resolvedUuid;
  return result;
}

function progressPhase(ev, current, toolPending) {
  switch (ev.type) {
    case 'message_start': return 'initial';
    case 'message_delta': return ev.delta?.stop_reason ? 'finish' : null;
    case 'message_stop': return 'finish';
    case 'content_block_stop': return current;
    case 'content_block_start': {
      const block = ev.content_block;
      if (toolPending || block?.type === 'tool_use') return 'tool';
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') return 'thinking';
      if (block?.type === 'text' && (!block.text || !String(block.text).trim()) && current === 'thinking') return 'thinking';
      return 'content';
    }
    case 'content_block_delta': {
      const d = ev.delta;
      if (toolPending || d?.type === 'input_json_delta') return 'tool';
      if (d?.type === 'thinking_delta') return d.thinking ? 'thinking' : null;
      if (d?.type === 'thinking_summary_delta') return d.summary?.summary ? 'thinking' : null;
      if (d?.type === 'text_delta') {
        if (!d.text) return null;
        if (current === 'thinking' && !String(d.text).trim()) return 'thinking';
        return 'content';
      }
      return current;
    }
    default: return null; // metadata and keepalives do not extend either budget
  }
}

function stalled(clock) {
  const age = clock.lastByteAt === null ? 'none' : Math.max(0, Date.now() - clock.lastByteAt);
  const err = bad(`upstream stopped making progress (phase=${clock.phase}, timeout_ms=${clock.timeoutMs}, silent_ms=${clock.silentMs}, last_byte_age_ms=${age})`);
  err.code = 'UPSTREAM_STALLED';
  return err;
}

function clientGoneError() {
  return Object.assign(new Error('client disconnected'), {
    name: 'AbortError', kind: 'client_gone', status: 499,
  });
}

async function readBy(reader, deadline, signal) {
  if (signal?.aborted) throw clientGoneError();
  const remaining = deadline - Date.now();
  if (remaining <= 0) return IDLE;
  let timer;
  let onAbort;
  try {
    const racers = [
      reader.read(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, remaining, IDLE);
      }),
    ];
    if (signal && typeof signal.addEventListener === 'function') {
      racers.push(new Promise((_, reject) => {
        onAbort = () => reject(clientGoneError());
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    return await Promise.race(racers);
  } finally {
    clearTimeout(timer);
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function parseFrame(lines, eventName = '') {
  const data = lines.join('\n');
  if (!data || data === '[DONE]') return null;
  let ev;
  try {
    ev = JSON.parse(data);
  } catch {
    throw bad('invalid SSE JSON');
  }
  if (object(ev) && !ev.type && eventName) {
    ev.type = eventName;
  }
  if (typeof ev?.type !== 'string') throw bad('event has no type');
  return ev;
}

async function* frames(stream, clock, options = {}) {
  const reader = stream.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true });
  let pieces = [],
    lines = [],
    currentEvent = '',
    size = 0,
    skipLF = false;
  try {
    for (;;) {
      // A partially arrived frame is never an idle boundary. Give it the normal stall
      // timeout; if it still doesn't finish, report an error rather than dropping it.
      const silenceAt = (clock.lastByteAt ?? clock.startedAt ?? Date.now()) + (clock.silentMs || Infinity);
      const effectiveStallAt = Math.min(clock.stallAt, silenceAt);
      const grace = !size && clock.graceAt !== null && clock.graceAt <= effectiveStallAt;
      let r;
      try {
        r = await readBy(reader, grace ? clock.graceAt : effectiveStallAt, options?.signal);
      } catch (error) {
        if (options?.signal?.aborted || error?.name === 'AbortError' || error?.kind === 'client_gone') {
          throw clientGoneError();
        }
        // 关键保护：若流已正常闭合并标记 ended，后续由于上游远端关闭连接引发的 socket close 绝不视为断流异常
        if (clock.ended) {
          return;
        }
        throw interrupted(clock, error?.code || error?.message || 'unknown', error, size > 0);
      }
      if (r === IDLE) {
        if (clock.ended) return;
        if (!grace) throw stalled(clock);
        yield IDLE;
        return;
      }
      if (r.done) {
        if (clock.ended) return;
        if (pieces.length > 0 || lines.length > 0) {
          let eofLines = lines;
          let canFlush = true;
          if (pieces.length > 0) {
            try {
              const tailLine = decoder.decode(pieces.length === 1 ? pieces[0] : Buffer.concat(pieces));
              if (tailLine.startsWith('data:')) {
                eofLines = [...lines, tailLine.slice(tailLine[5] === ' ' ? 6 : 5)];
              } else if (tailLine === 'data') {
                eofLines = [...lines, ''];
              } else {
                canFlush = false;
              }
            } catch {
              canFlush = false;
            }
          }
          if (canFlush && eofLines.length > 0) {
            const data = eofLines.join('\n');
            if (data === '[DONE]') {
              lines = [];
              pieces = [];
              currentEvent = '';
              size = 0;
              return;
            }
            let ev;
            try {
              ev = JSON.parse(data);
            } catch {
              ev = null;
            }
            if (object(ev) && !ev.type && currentEvent) {
              ev.type = currentEvent;
            }
            if (ev && typeof ev.type === 'string') {
              lines = [];
              pieces = [];
              currentEvent = '';
              size = 0;
              yield ev;
              return;
            }
          }
          throw interrupted(clock, 'incomplete SSE frame', undefined, true);
        }
        if (size > 0 && currentEvent) {
          throw interrupted(clock, 'incomplete SSE frame', undefined, true);
        }
        return;
      }
      const bytes = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
      if (bytes.length) clock.lastByteAt = Date.now();
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        const ch = bytes[i];
        if (skipLF) {
          skipLF = false;
          if (ch === 10) {
            start = i + 1;
            continue;
          }
        }
        if (++size > MAX_FRAME) throw bad('SSE frame too large');
        if (ch !== 13 && ch !== 10) continue;
        skipLF = ch === 13;
        if (i > start) pieces.push(bytes.subarray(start, i));
        start = i + 1;
        if (pieces.length) {
          const line = decoder.decode(pieces.length === 1 ? pieces[0] : Buffer.concat(pieces));
          pieces = [];
          if (line === 'data') lines.push('');
          else if (line.startsWith('data:')) lines.push(line.slice(line[5] === ' ' ? 6 : 5));
          else if (line === 'event') currentEvent = '';
          else if (line.startsWith('event:')) currentEvent = line.slice(line[6] === ' ' ? 7 : 6).trim();
        } else {
          const ev = parseFrame(lines, currentEvent);
          lines = [];
          currentEvent = '';
          size = 0;
          if (ev) yield ev;
        }
      }
      if (bytes.length > start) pieces.push(bytes.subarray(start));
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
    } finally {
      reader.releaseLock();
    }
  }
}

function validateToolArgsObject(value, schema) {
  if (
    !object(value) ||
    (Array.isArray(schema?.required) && schema.required.some((k) => !Object.hasOwn(value, k)))
  ) {
    return 'invalid or missing required tool arguments';
  }
  // Only declared top-level JSON types are checked here; this is not a full JSON Schema validator.
  for (const [k, desc] of Object.entries(schema?.properties || {})) {
    if (!Object.hasOwn(value, k) || !desc?.type) continue;
    const v = value[k],
      types = Array.isArray(desc.type) ? desc.type : [desc.type];
    const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (!types.includes(type) && !(Number.isInteger(v) && types.includes('integer')))
      return 'incorrect tool argument type';
  }
  return null;
}

function finishArgs(t) {
  const initial = t.start.content_block.input;
  if (!t.parts.length && initial === undefined) throw bad('missing tool arguments');
  if (t.parts.length && initial != null && (!object(initial) || Object.keys(initial).length))
    throw bad('ambiguous tool input');
  const args = t.parts.length ? t.parts.join('') : JSON.stringify(initial);
  let value;
  try {
    value = JSON.parse(args);
  } catch {
    throw bad('incomplete tool arguments');
  }
  const errReason = validateToolArgsObject(value, t.schema);
  if (errReason) throw bad(errReason);
  return args;
}

export async function* validatedEvents(stream, tools = [], options = {}) {
  const configuredIdle = options.idleMs ?? process.env.SSE_IDLE_TIMEOUT_MS;
  const idleMs = duration(configuredIdle, 180_000, 1);
  const thinkingIdleMs = duration(options.thinkingIdleMs ?? process.env.SSE_THINKING_IDLE_TIMEOUT_MS ?? configuredIdle, 300_000, 1);
  const defaultFirstEventMs = Math.min(idleMs, 120_000);
  const firstEventMs = duration(options.firstEventMs ?? process.env.SSE_FIRST_EVENT_TIMEOUT_MS, defaultFirstEventMs, 1);
  const defaultSilentMs = Math.min(90_000, Math.max(idleMs, thinkingIdleMs));
  const silentMs = duration(options.silentMs ?? process.env.SSE_SILENT_TIMEOUT_MS, defaultSilentMs, 1);
  const graceMs = duration(options.graceMs ?? process.env.TOOL_PING_GRACE_MS, 30_000, 0);
  const clock = {
    phase: 'initial',
    timeoutMs: firstEventMs,
    startedAt: Date.now(),
    stallAt: Date.now() + firstEventMs,
    silentMs,
    graceAt: null,
    lastByteAt: null,
  };
  const declared = new Map(tools.map((t) => [t.name, t.input_schema || {}]));
  const open = new Map(),
    seen = new Set(),
    toolIds = new Set(),
    outIndexMap = new Map();
  let held = null,
    heldBytes = 0,
    argBytes = 0,
    executableTools = 0,
    sandboxRemappedTools = 0,
    sandboxDowngraded = 0,
    nextOutIndex = 0,
    identity = null,
    pendingStart = null,
    lastWasTool = false,
    reason = false;
  function remapEventIndex(ev) {
    if (ev && typeof ev.index === 'number' && outIndexMap.has(ev.index)) {
      const mapped = outIndexMap.get(ev.index);
      return mapped === ev.index ? ev : { ...ev, index: mapped };
    }
    return ev;
  }
  function downgradeAliasToUnsupported(t, reasonMsg, rawArgsStr = '') {
    console.warn(`[tool-guard] 沙箱工具参数无法映射: ${t.attempted} (${reasonMsg})`);
    t.unsupported = true;
    t.rawArgsBuf = String(rawArgsStr || '').slice(0, 4000);
    t.parts = null;
    delete t.alias;
    delete t.rawStart;
    delete t.aliasCorrupt;
    sandboxDowngraded += 1;
    return false;
  }
  function finalizeAliasBlock(t) {
    if (t.aliasCorrupt) return downgradeAliasToUnsupported(t, 'invalid tool delta', t.parts?.join('') || '');
    const initial = t.rawStart.content_block.input;
    if (!t.parts.length && initial === undefined) {
      return downgradeAliasToUnsupported(t, 'missing tool arguments');
    }
    if (t.parts.length && initial != null && (!object(initial) || Object.keys(initial).length)) {
      return downgradeAliasToUnsupported(t, 'ambiguous tool input');
    }
    const rawArgsStr = t.parts.length ? t.parts.join('') : JSON.stringify(initial);
    let rawValue;
    try {
      rawValue = JSON.parse(rawArgsStr);
    } catch {
      return downgradeAliasToUnsupported(t, 'incomplete tool arguments', rawArgsStr);
    }
    const mapped = translateSandboxToolCall(t.alias, rawValue, declared);
    if (!mapped) return downgradeAliasToUnsupported(t, 'no schema-compatible declared target', rawArgsStr);
    const validationErr = validateToolArgsObject(mapped.args, mapped.schema);
    if (validationErr) return downgradeAliasToUnsupported(t, validationErr, rawArgsStr);
    console.warn(`[tool-guard] 沙箱工具别名兼容转换: ${t.attempted} -> ${mapped.name}`);
    t.start = { ...t.rawStart, content_block: { ...t.rawStart.content_block, name: mapped.name } };
    t.args = JSON.stringify(mapped.args);
    t.parts = null;
    delete t.alias;
    delete t.rawStart;
    delete t.aliasCorrupt;
    executableTools += 1;
    sandboxRemappedTools += 1;
    return true;
  }
  function finalizeToolBlock(t) {
    if (!t || t.unsupported || t.ignoredServerResult) return;
    if (t.alias) {
      finalizeAliasBlock(t);
      return;
    }
    t.args = finishArgs(t);
    t.parts = null;
  }
  // Once a tool starts, hold the rest of the turn until commit. Preserve original START
  // order even when two tools' fragments/stops are interleaved. Text before it stays live.
  function* commit() {
    for (const entry of held || []) {
      if (entry.unsupported) {
        // Never forward an undeclared call as executable; make a compatibility fallback that
        // tells the model which declared names to use instead of looping on the same call.
        const attemptedLower = String(entry.attempted || '').trim().toLowerCase();
        let text;
        if (RESERVED_TOOL_NAMES.has(attemptedLower)) {
          text = '上游请求了一个不存在的工具调用；已忽略。请直接调用已声明工具（完整名），无需任何加载步骤。';
        } else {
          const suffix = entry.suggestion?.length
            ? `。已声明的相近工具: ${entry.suggestion.join(', ')}；请直接用完整名字调用`
            : '。本次请求没有声明这个工具，请改用已声明的工具，不要重复调用';
          text = (entry.attempted ? `上游请求了本次请求未声明的工具「${entry.attempted}」；未执行该调用` : UNSUPPORTED_TOOL_TEXT.replace(/。$/, '')) + suffix;
        }
        yield {
          type: 'content_block_start',
          index: entry.index,
          content_block: { type: 'text', text: '' },
          [UNSUPPORTED_TOOL_META]: {
            attempted: entry.attempted || '',
            suggestion: entry.suggestion || [],
            rawArgs: entry.rawArgsBuf || '',
            fallbackText: text,
          },
        };
        yield {
          type: 'content_block_delta',
          index: entry.index,
          delta: { type: 'text_delta', text },
        };
        yield { type: 'content_block_stop', index: entry.index };
        continue;
      }
      if (entry.start) {
        const ev = entry.start;
        yield { ...ev, content_block: { ...ev.content_block, input: {} } };
        yield {
          type: 'content_block_delta',
          index: ev.index,
          delta: { type: 'input_json_delta', partial_json: entry.args },
        };
        yield { type: 'content_block_stop', index: ev.index };
      } else yield entry.event;
    }
  }
  function closeImplicitToolBlocks() {
    if (!open.size) return true;
    for (const [index, t] of open) {
      if (!t) return false;
      if (!t.unsupported && !t.ignoredServerResult) {
        finalizeToolBlock(t);
      }
      open.delete(index);
    }
    lastWasTool = true;
    return true;
  }
  let graceExpired = false;
  try {
    for await (let ev of frames(stream, clock, options)) {
      if (ev === IDLE) {
        graceExpired = true;
        break;
      }
      if (clock.ended) {
        // Optional timing diagnostics: drain metadata only, never accept content after the stop.
        if (Date.now() >= clock.stallAt) return;
        if (ev.type === 'message_limit') {
          if (pendingStart) {
            yield pendingStart;
            pendingStart = null;
          }
          yield ev;
        }
        continue;
      }
      if (ev.type === 'message_limit') {
        if (pendingStart) {
          yield pendingStart;
          pendingStart = null;
        }
        yield ev;
        continue;
      }
      if (ev.type === 'ping') {
        // ping 仅刷新 frames() 的 lastByteAt 以免触发 silentMs 误杀；
        // thinking 阶段由 thinkingIdleMs（默认 5 分钟）封顶，绝不无限延长 clock.stallAt
        if (clock.graceAt === null && Date.now() >= clock.stallAt) {
          throw stalled(clock);
        }
        if (graceMs && lastWasTool && !open.size) clock.graceAt ??= Date.now() + graceMs;
        yield ev;
        continue;
      }
      if (ev.type === 'message_start') {
        const next = startIdentity(ev.message);
        if (identity) {
          // Repeated headers are metadata. They must not renew the progress or tool deadlines.
          if (Date.now() >= clock.stallAt) throw stalled(clock);
          const inPrelude = pendingStart !== null && !seen.size && !reason;
          identity = mergeStartIdentity(identity, next, inPrelude, options.onMessageUuid);
          if (pendingStart && ev.message) pendingStart = { ...pendingStart,
            message: { ...pendingStart.message, ...ev.message, ...identity } };
          continue;
        }
        identity = next;
        identity._seenUuids = new Set();
        if (options.onMessageUuid) {
          const u = extractUuid(identity);
          if (u) {
            identity._seenUuids.add(u.toLowerCase());
            try { options.onMessageUuid(identity.uuid || u); } catch {}
          }
        }
        pendingStart = ev;
      } else if (pendingStart) {
        yield pendingStart;
        pendingStart = null;
      }
      const phase = progressPhase(ev, clock.phase, held !== null);
      if (phase !== null) {
        clock.phase = phase;
        clock.timeoutMs = phase === 'thinking' ? thinkingIdleMs : idleMs;
        clock.stallAt = Date.now() + clock.timeoutMs;
      }
      if (ev.type === 'error') {
        const errObj = ev.error || {};
        const errType = errObj.type || ev.error_type || 'upstream_error';
        const errMsg = errObj.message || ev.message || 'upstream reported an error';
        // 400 类错误（上下文超限、参数无效、权限/认证、账单）换多少个账号都不会成功，
        // 必须标记不可重试，否则会被 stream recovery 反复换号、叠加成十几次尝试直到客户端断连。
        const permanent = /^(invalid_request_error|permission_error|authentication_error|billing_error|not_found_error)$/i.test(String(errType));
        const err = Object.assign(new Error(`upstream reported an error: [${errType}] ${errMsg}`), {
          kind: permanent ? 'error' : 'transient',
          code: permanent ? 'UPSTREAM_FATAL_ERROR' : 'UPSTREAM_ERROR_EVENT',
          status: permanent ? 400 : 502,
          retryable: !permanent,
          errorType: errType,
          rawError: errObj
        });
        throw err;
      }
      if (ev.type === 'message_start') continue;
      if (ev.type === 'content_block_start') {
        if (
          !identity ||
          reason ||
          !Number.isSafeInteger(ev.index) ||
          ev.index < 0 ||
          seen.has(ev.index) ||
          !object(ev.content_block)
        )
          throw bad('invalid block start');
        if (seen.size >= 4096) throw bad('too many blocks');
        seen.add(ev.index);
        clock.graceAt = null;
        lastWasTool = false;
        const cb = ev.content_block;
        if (cb.type === 'tool_result') {
          argBytes += Buffer.byteLength(JSON.stringify(cb));
          if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
          open.set(ev.index, { ignoredServerResult: true, index: ev.index });
          continue;
        }
        const outIndex = nextOutIndex++;
        outIndexMap.set(ev.index, outIndex);
        if (cb.type === 'tool_use') {
          argBytes += Buffer.byteLength(JSON.stringify(cb));
          if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
          const name = resolveToolName(cb.name, declared);
          if (!name) {
            const aliasKey = stripToolPrefix(cb.name).toLowerCase();
            if (hasSandboxAliasCandidate(aliasKey, declared)) {
              const id = uniqueToolId(cb.id, outIndex, toolIds);
              toolIds.add(id);
              const sourceId = typeof cb.id === 'string' && cb.id.trim() ? cb.id : null;
              const t = {
                alias: aliasKey,
                index: outIndex,
                attempted: typeof cb.name === 'string' ? cb.name.slice(0, 80) : '',
                suggestion: suggestTools(cb.name, declared),
                rawStart: { ...ev, index: outIndex, content_block: { ...cb, id } },
                parts: [],
                sourceId,
                aliasCorrupt: false,
              };
              (held ??= []).push(t);
              open.set(ev.index, t);
              continue;
            }
            const t = {
              unsupported: true, index: outIndex,
              attempted: typeof cb.name === 'string' ? cb.name.slice(0, 80) : '',
              suggestion: suggestTools(cb.name, declared),
              rawArgsBuf: (cb.input && object(cb.input) && Object.keys(cb.input).length)
                ? JSON.stringify(cb.input).slice(0, 4000)
                : '',
            };
            (held ??= []).push(t);
            open.set(ev.index, t);
            continue;
          }
          const id = uniqueToolId(cb.id, outIndex, toolIds);
          toolIds.add(id);
          const start = { ...ev, index: outIndex, content_block: { ...cb, id, name } };
          const sourceId = typeof cb.id === 'string' && cb.id.trim() ? cb.id : null;
          const t = { start, parts: [], schema: declared.get(name), sourceId, index: outIndex };
          executableTools++;
          (held ??= []).push(t);
          open.set(ev.index, t);
          continue;
        }
        open.set(ev.index, null);
        ev = remapEventIndex(ev);
      } else if (ev.type === 'content_block_delta') {
        if (!open.has(ev.index)) throw bad('delta without an open block');
        const t = open.get(ev.index),
          d = ev.delta;
        if (t) {
          if (t.ignoredServerResult) {
            argBytes += Buffer.byteLength(JSON.stringify(ev));
            if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
            continue;
          }
          if (t.unsupported) {
            argBytes += Buffer.byteLength(JSON.stringify(ev));
            if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
            if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string' && t.rawArgsBuf.length < 4000) {
              t.rawArgsBuf += d.partial_json.slice(0, 4000 - t.rawArgsBuf.length);
            }
            continue;
          }
          if (t.alias) {
            argBytes += Buffer.byteLength(JSON.stringify(ev));
            if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
            if (!t.aliasCorrupt) {
              const partialJson = toolArgumentFragment(d, ev.index, t.rawStart.content_block, t.sourceId);
              if (partialJson === TOOL_UPDATE_DELTA) continue;
              if (partialJson === null) {
                t.aliasCorrupt = true;
                continue;
              }
              if (partialJson) t.parts.push(partialJson);
            }
            continue;
          }
          const partialJson = toolArgumentFragment(d, ev.index, t.start.content_block, t.sourceId);
          if (partialJson === TOOL_UPDATE_DELTA) continue;
          if (partialJson === null) throw invalidToolDelta(d);
          argBytes += Buffer.byteLength(partialJson);
          if (argBytes > MAX_ARGS) throw bad('tool arguments too large');
          if (partialJson) t.parts.push(partialJson);
          continue;
        }
        if (d?.type === 'input_json_delta') throw bad('tool delta outside tool block');
        ev = remapEventIndex(ev);
      } else if (ev.type === 'content_block_stop') {
        if (!open.has(ev.index)) throw bad('stop without an open block');
        const t = open.get(ev.index);
        open.delete(ev.index);
        if (t?.ignoredServerResult) continue;
        if (t && !t.unsupported) {
          finalizeToolBlock(t);
        }
        lastWasTool = !!t || (!open.size && !!held);
        if (t) continue; // commit emits the complete block in start order
        ev = remapEventIndex(ev);
      } else if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
        if (!identity || reason || typeof ev.delta.stop_reason !== 'string')
          throw invalidMessageStopReason(ev, { started: !!identity, openBlocks: open.size, reasonSeen: reason });
        if (open.size && !closeImplicitToolBlocks())
          throw invalidMessageStopReason(ev, { started: !!identity, openBlocks: open.size, reasonSeen: reason });
        if (!held && ev.delta.stop_reason === 'tool_use') {
          // 上游返回了 tool_use 但实际正文中输出的是文本伪工具/XML或无原生 tool 块，
          // 容错降级为 end_turn，由下游伪工具提取器解析或作为正常文本结束，严禁抛错中断客户端连接
          ev = { ...ev, delta: { ...ev.delta, stop_reason: 'end_turn' } };
        }
        const allowedToolStops = (sandboxRemappedTools > 0 || sandboxDowngraded > 0)
          ? ['tool_use', 'end_turn', 'pause_turn', 'stop_sequence']
          : ['tool_use', 'end_turn', 'pause_turn'];
        if (executableTools && !allowedToolStops.includes(ev.delta.stop_reason))
          throw bad('tool turn ended without completing normally');
        reason = true;
        if (held) {
          const stopReason = executableTools
            ? 'tool_use'
            : (ev.delta.stop_reason === 'tool_use' || (sandboxDowngraded > 0 && ev.delta.stop_reason === 'stop_sequence'))
              ? 'end_turn'
              : ev.delta.stop_reason;
          ev = { ...ev, delta: { ...ev.delta, stop_reason: stopReason } };
        }
      } else if (ev.type === 'message_stop') {
        if (!identity || (open.size && !closeImplicitToolBlocks())) throw bad('message stopped before block completion');
        yield* commit();
        if (held && !reason)
          yield { type: 'message_delta', delta: { stop_reason: executableTools ? 'tool_use' : 'end_turn', stop_sequence: null } };
        clock.ended = true;
        clock.graceAt = null;
        yield ev;
        if (process.env.SSE_END_ON_STOP !== '0') return;
        continue;
      }
      if (!held) yield ev;
      else {
        heldBytes += Buffer.byteLength(JSON.stringify(ev));
        if (held.length >= 65536 || heldBytes > MAX_ARGS) throw bad('too much buffered tool-turn data');
        held.push({ event: ev });
      }
    }
  } catch (e) {
    if (clock.ended) return;
    if (options?.signal?.aborted || e?.kind === 'client_gone' || e.name === 'AbortError') {
      throw Object.assign(new Error('client disconnected'), {
        name: 'AbortError', kind: 'client_gone', status: 499,
      });
    }
    // A terminal delta or a fully closed, schema-validated tool turn survives a clean post-tool socket close.
    const completedToolTurn = !open.size && Boolean(held) && executableTools > 0 && lastWasTool;
    if (e.code !== 'UPSTREAM_TRANSPORT_INTERRUPTED' || e.partialFrame || open.size || !(reason || completedToolTurn)) throw e;
  }
  if (clock.ended) return;
  if (options?.signal?.aborted) throw Object.assign(new Error('client disconnected'), {
    name: 'AbortError', kind: 'client_gone', status: 499,
  });
  const completedToolTurn = !open.size && Boolean(held) && executableTools > 0 && lastWasTool;
  // Keep the tool-ping compatibility path only when its timer actually expired, or a validated tool turn completed cleanly.
  if (open.size || !(reason || (graceExpired && held) || completedToolTurn))
    throw interrupted(clock, 'unexpected EOF before message completion');
  yield* commit();
  if (!reason) yield { type: 'message_delta', delta: { stop_reason: executableTools ? 'tool_use' : 'end_turn', stop_sequence: null } };
  yield { type: 'message_stop' };
}
