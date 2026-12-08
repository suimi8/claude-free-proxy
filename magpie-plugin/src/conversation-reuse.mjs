/**
 * conversation-reuse.mjs —— 同一会话纯文本多轮对话的上游会话复用存储
 *
 * 按 (accountKey, model, session, system, messages 历史摘要) 构造单调递增前缀哈希，
 * 同一对话下一轮命中前缀缓存时，只向 Claude Web /completion 发送最新一条 user 消息
 * 与 parent_message_uuid，避免每轮新建对话并重传整段历史。
 */
import { createHash } from 'node:crypto';

export const SESSION_HEADERS = Object.freeze([
  'x-magpie-conversation',
  'x-magpie-session',
  'x-opencode-session',
  'x-conversation-id',
  'x-session-id',
]);

/**
 * 从请求头中按优先级提取会话 ID（大小写无关）
 */
export function extractSessionId(headers) {
  if (!headers || typeof headers !== 'object') return '';

  if (typeof headers.get === 'function' && !(headers instanceof Map)) {
    for (const name of SESSION_HEADERS) {
      const raw = headers.get(name);
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed) return trimmed;
      }
    }
    return '';
  }

  const normalized = new Map();
  const entries = headers instanceof Map
    ? headers.entries()
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers);

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [k, v] = entry;
    if (typeof k !== 'string' || v == null) continue;
    const val = Array.isArray(v) ? v.find((item) => typeof item === 'string' && item.trim()) : v;
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    const lower = k.toLowerCase();
    if (trimmed && !normalized.has(lower)) {
      normalized.set(lower, trimmed);
    }
  }

  for (const name of SESSION_HEADERS) {
    const hit = normalized.get(name);
    if (hit) return hit;
  }
  return '';
}

function extractPureText(content) {
  if (typeof content === 'string') return content;
  if (
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === 'text' &&
    typeof content[0].text === 'string'
  ) {
    return content[0].text;
  }
  return null;
}

/**
 * 创建进程内有界 TTL 会话复用存储
 */
export function createConversationReuseStore({ ttlMs = 5 * 60 * 1000, maxEntries = 1024 } = {}) {
  const continuations = new Map();

  function beginTurn(body, { accountKey = '', model = '', session = '', enabled = false, hasImages = false } = {}) {
    if (
      !enabled ||
      typeof session !== 'string' ||
      !session ||
      session.startsWith('fp:') ||
      hasImages ||
      body?.tools?.length ||
      body?.functions?.length
    ) {
      return null;
    }

    const messages = body?.messages;
    if (!Array.isArray(messages) || messages.length === 0 || messages.at(-1)?.role !== 'user') {
      return null;
    }

    const history = createHash('sha256').update(
      JSON.stringify([accountKey, model, session, body.system ?? null])
    );
    const append = (role, digest) => history.update(JSON.stringify([role, digest]));

    let parentKey;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (
        !m ||
        !['system', 'developer', 'user', 'assistant'].includes(m.role) ||
        m.tool_calls?.length ||
        m.function_call ||
        m.name
      ) {
        return null;
      }
      const text = extractPureText(m.content);
      if (typeof text !== 'string') return null;
      if (i === messages.length - 1) {
        parentKey = history.copy().digest('hex');
      }
      append(m.role, createHash('sha256').update(text, 'utf16le').digest('hex'));
    }

    // 单写者同步认领：命中即从 Map 删除，避免并发或回退产生分叉复用
    const now = Date.now();
    const cached = continuations.get(parentKey);
    continuations.delete(parentKey);
    let parent = cached && (cached.expiresAt != null ? cached.expiresAt > now : now - cached.at <= ttlMs)
      ? cached
      : null;

    const reply = createHash('sha256');
    let uuid;
    let lastAssistantUuid = null;
    let textBlock = false;
    let valid = true;
    let ended = false;
    let normalStop = false;
    let hasOutput = false;
    let saved = false;
    let discarded = false;
    let restored = false;

    return {
      get parent() {
        return parent;
      },
      get hasOutput() {
        return hasOutput;
      },
      get lastAssistantUuid() {
        return lastAssistantUuid;
      },
      observe(ev) {
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (b?.type === 'tool_use' || (b?.type === 'text' && b.text) || (b?.type === 'thinking' && b.thinking)) {
            hasOutput = true;
          }
        } else if (ev.type === 'content_block_delta') {
          const d = ev.delta;
          if (
            (d?.type === 'text_delta' && d.text) ||
            (d?.type === 'input_json_delta' && d.partial_json) ||
            (d?.type === 'thinking_delta' && d.thinking) ||
            (d?.type === 'thinking_summary_delta' && d.summary?.summary)
          ) {
            hasOutput = true;
          }
        } else if (ev.type === 'message_stop') {
          hasOutput = true;
        }
        if (ev.type === 'message_start' && typeof ev.message?.uuid === 'string' && ev.message.uuid) {
          lastAssistantUuid = ev.message.uuid;
        }

        if (!valid || saved || discarded) return;
        if (ev.type === 'message_start') {
          if (typeof ev.message?.uuid === 'string' && ev.message.uuid) {
            uuid = ev.message.uuid;
          }
        } else if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (textBlock || b?.type !== 'text' || typeof (b?.text ?? '') !== 'string') {
            valid = false;
            return;
          }
          textBlock = true;
          reply.update(b?.text ?? '', 'utf16le');
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type !== 'text_delta' || typeof ev.delta?.text !== 'string') {
            valid = false;
            return;
          }
          reply.update(ev.delta.text, 'utf16le');
        } else if (ev.type === 'message_delta' && ev.delta?.stop_reason) {
          normalStop = ev.delta.stop_reason === 'end_turn';
        } else if (ev.type === 'message_stop') {
          ended = true;
        }
      },
      clearParent() {
        parent = null;
      },
      restore() {
        if (saved || discarded || restored || hasOutput || !parent) return false;
        restored = true;
        const ts = Date.now();
        const alive = parent.expiresAt != null ? parent.expiresAt > ts : ts - parent.at <= ttlMs;
        if (!alive) return false;
        if (!continuations.has(parentKey)) {
          continuations.set(parentKey, parent);
          while (continuations.size > maxEntries) {
            continuations.delete(continuations.keys().next().value);
          }
          return true;
        }
        return false;
      },
      discard() {
        discarded = true;
        parent = null;
      },
      save(convId) {
        if (discarded || saved || !valid || !textBlock || !normalStop || !ended || typeof uuid !== 'string' || !uuid || !convId) {
          return false;
        }
        saved = true;
        append('assistant', reply.digest('hex'));
        const key = history.digest('hex');
        const savedAt = Date.now();
        continuations.delete(key);
        continuations.set(key, { conv_id: convId, parent_uuid: uuid, at: savedAt, expiresAt: savedAt + ttlMs });
        while (continuations.size > maxEntries) {
          continuations.delete(continuations.keys().next().value);
        }
        return true;
      },
    };
  }

  return {
    beginTurn,
    stats: () => ({ size: continuations.size, ttlMs, maxEntries }),
    clear: () => continuations.clear(),
  };
}
