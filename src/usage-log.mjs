#!/usr/bin/env node
/**
 * usage-log.mjs —— 请求级 token 用量日志与聚合
 *
 * 输入按渲染后的上下文和 tools 估算，输出包含正文、思考和工具参数。
 * 汉字等 CJK 字符各计 1，其余每 4 个字符计 1，
 * 每条日志带 estimated: true，绝不冒充官方计费数字。
 *
 * 按天存 usage/YYYY-MM-DD.jsonl（追加写、重启不丢、不覆盖），
 * 提供：分账号 / 分模型 / 按小时 / 全局汇总 / 请求明细。
 *
 * 聚合走内存索引：启动时把保留期内的日志读一次，按「天 × 账号 × 模型」分桶，
 * record() 增量累加，summary() 只做桶合并，不再反复读盘。
 * 超过 USAGE_RETENTION_DAYS（默认 90）的日志文件在启动时与每天删除一次。
 *
 * 缓存命中口径（与 new-api 类看板一致）：
 *   cache_hit_rate = cached_tokens / input_tokens
 *   new_input      = input - cached
 *
 * 前缀链（关键）：Anthropic prompt cache 是「最长公共前缀」语义。
 * 每次请求对 system + tools + 历史消息的【每一个前缀】都算一个 hash，
 * 与同账号近 5 分钟内的记录比对，取最长命中 —— 这样多轮对话的命中率
 * 会随着轮次自然上升，而不是每轮都 miss。
 *
 * CACHE_MODE=off|stats|reuse：
 *   off   不统计缓存
 *   stats 只统计可命中的重复前缀（默认，完全不改变上游请求）
 *   reuse 真正复用上游会话并只发增量（见 openai-proxy.mjs / README）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isCjkCodePoint } from './stream-metrics.mjs';

const DAY = 24 * 60 * 60 * 1000;
const RETENTION_DAYS_DEFAULT = 90;
const IDX_MAX = 10_000;
const RECENT_MAX = 50;
const DAY_FILE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const sha = s => createHash('sha1').update(s).digest('hex').slice(0, 16);

/**
 * 日志打码。邮箱只留本地部分首字符与域名（a***@domain.com）；
 * 其余首尾各留 2 个字符。emailsOnly 为真时非邮箱字符串原样返回。
 */
export function maskLabel(label, emailsOnly = false) {
  const s = String(label ?? '');
  const m = /^([^\s@]+)@([^\s@]+)$/.exec(s);
  if (m) return m[1].slice(0, 1) + '***@' + m[2];
  if (emailsOnly || !s) return s;
  return s.length <= 4 ? s.slice(0, 1) + '***' : s.slice(0, 2) + '***' + s.slice(-2);
}

function dayFile(dir, ts) {
  const d = new Date(ts);
  return path.join(dir,
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.jsonl`);
}
function hourKey(ts) {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:00`;
}
const LOG_READ_CHUNK_BYTES = 64 * 1024;

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

/**
 * 从文件尾部按 64KB 分块倒序逐行扫描（严格按 0x0A 字节切分，避免截断多字节 UTF-8 字符）。
 * 每处理完一个块检查 shouldStop()，凑够所需条数后立即停止读盘。
 */
function forEachLineReverse(file, onLine, shouldStop) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const totalSize = fs.fstatSync(fd).size;
    if (totalSize === 0) return;
    let pos = totalSize;
    let carry = null;

    while (pos > 0) {
      const readSize = Math.min(LOG_READ_CHUNK_BYTES, pos);
      const start = pos - readSize;
      const chunk = Buffer.allocUnsafe(readSize);
      const bytesRead = fs.readSync(fd, chunk, 0, readSize, start);
      if (bytesRead <= 0) break;
      const slice = bytesRead === readSize ? chunk : chunk.subarray(0, bytesRead);
      const combined = carry ? Buffer.concat([slice, carry]) : slice;

      let parseStart = 0;
      if (start > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl === -1) {
          carry = combined;
          pos = start;
          continue;
        }
        carry = firstNl > 0 ? Buffer.from(combined.subarray(0, firstNl)) : null;
        parseStart = firstNl + 1;
      } else {
        carry = null;
      }

      let lineEnd = combined.length;
      while (lineEnd > parseStart) {
        const nlIdx = combined.lastIndexOf(0x0a, lineEnd - 1);
        const lineStart = nlIdx >= parseStart ? nlIdx + 1 : parseStart;
        if (lineEnd > lineStart) {
          const raw = combined.subarray(lineStart, lineEnd).toString('utf8').trim();
          if (raw) onLine(raw);
        }
        lineEnd = nlIdx;
      }

      if (shouldStop?.()) return;
      pos = start;
    }

    if (carry && carry.length) {
      const raw = carry.toString('utf8').trim();
      if (raw) onLine(raw);
    }
  } catch {
    /* ignore missing or unreadable day files */
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function countCjkAndOther(str) {
  let cjk = 0, other = 0;
  for (const ch of str) {
    if (isCjkCodePoint(ch.codePointAt(0))) cjk++;
    else other++;
  }
  return { cjk, other };
}

// summary() 用到的全部聚合量；from / to 是该桶内最早、最晚的 ts。
const AGG_SUMS = ['requests', 'ok', 'input', 'output', 'cached', 'newInput', 'hits', 'latencySum',
  'tpsSum', 'tpsN', 'textTokSum', 'writeMsSum', 'thinkMsSum', 'idleMsSum', 'idleN'];
class Agg {
  constructor() {
    Object.assign(this, { requests: 0, ok: 0, input: 0, output: 0, cached: 0, newInput: 0, hits: 0, latencySum: 0,
      tpsSum: 0, tpsN: 0, textTokSum: 0, writeMsSum: 0, thinkMsSum: 0, idleMsSum: 0, idleN: 0, from: Infinity, to: -Infinity });
  }
  add(e) {
    this.requests++;
    if (e.ok) this.ok++;
    this.input += e.input_tokens || 0;
    this.output += e.output_tokens || 0;
    this.cached += e.cached_tokens || 0;
    this.newInput += e.new_input_tokens ?? 0;
    if (e.cache_hit) this.hits++;
    this.latencySum += e.latency_ms || 0;
    if (e.tps > 0) { this.tpsSum += e.tps; this.tpsN++; }
    this.textTokSum += e.text_tokens || 0;
    this.writeMsSum += e.write_ms || 0;
    this.thinkMsSum += e.think_ms || 0;
    if (e.idle_ms > 0) { this.idleMsSum += e.idle_ms; this.idleN++; }
    const ts = e.ts || 0;
    if (ts < this.from) this.from = ts;
    if (ts > this.to) this.to = ts;
  }
  merge(o) {
    for (const k of AGG_SUMS) this[k] += o[k];
    if (o.from < this.from) this.from = o.from;
    if (o.to > this.to) this.to = o.to;
  }
}
const hourZero = () => ({ requests: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0 });
// 最近 N 条的环形缓冲，按 ts 升序保持有序，summary().logs 直接取用
function pushRecent(list, e) {
  let i = list.length;
  while (i > 0 && list[i - 1].ts > e.ts) i--;
  if (i === 0 && list.length >= RECENT_MAX) return;
  list.splice(i, 0, e);
  if (list.length > RECENT_MAX) list.shift();
}
function bumpHour(map, hk, e) {
  const h = map.get(hk) || hourZero();
  h.requests++; h.input_tokens += e.input_tokens || 0; h.output_tokens += e.output_tokens || 0; h.cached_tokens += e.cached_tokens || 0;
  map.set(hk, h);
}

/**
 * 稳定前缀链。返回从短到长的候选（含 system+tools 的空历史基线）。
 * 注意：history 只取「最后一条用户消息之前」的消息，最后一条是本次新增输入。
 */
export function prefixOf(body, accountId = '', model = '') {
  const systems = [];
  if (typeof body?.system === 'string') systems.push(body.system);
  else if (Array.isArray(body?.system)) systems.push(...body.system.map(s => (typeof s === 'string' ? s : s?.text || '')));
  const msgs = (body?.messages || []).filter(m => m.role !== 'system' && m.role !== 'developer');
  const head = {
    system: systems.join('\n'),
    tools: JSON.stringify(body?.tools || []),
  };
  const headStr = JSON.stringify(head);
  const headCounts = countCjkAndOther(headStr);
  let accCjk = headCounts.cjk;
  let accOther = headCounts.other;
  let acc = headStr.length;
  const base = sha(`${accountId}|${model}|${headStr}|0`);
  const candidates = [{ hash: base, tokens: Math.ceil(accCjk + accOther / 4) }];
  for (let i = 0; i < msgs.length - 1; i++) {
    const m = msgs[i];
    const seg = JSON.stringify({ r: m.role, c: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') });
    const segCounts = countCjkAndOther(seg);
    accCjk += segCounts.cjk;
    accOther += segCounts.other + 1;
    acc += seg.length + 1;
    candidates.push({
      hash: sha(`${accountId}|${model}|${headStr}|${i + 1}|${sha(seg)}|${candidates[i].hash}`),
      tokens: Math.ceil(accCjk + accOther / 4),
    });
  }
  return {
    hash: candidates[candidates.length - 1].hash,       // 最长前缀
    tokens: candidates[candidates.length - 1].tokens,  // 最长前缀的估算 token
    candidates,                                        // 短 -> 长
    chars: acc,
  };
}

export function createUsageLog(opts = {}) {
  const dir = opts.dir;
  const mode = opts.mode || process.env.CACHE_MODE || 'stats';
  const ttl = +(opts.ttlMs || process.env.CACHE_TTL_MS || 5 * 60 * 1000);
  const retentionDays = Math.max(1, +(opts.retentionDays || process.env.USAGE_RETENTION_DAYS) || RETENTION_DAYS_DEFAULT);
  const defaultPricePerMillionTokens = opts.pricePerMillionTokens;
  const getPricePerMillionTokens = typeof opts.getPricePerMillionTokens === 'function' ? opts.getPricePerMillionTokens : null;
  fs.mkdirSync(dir, { recursive: true });

  // hash -> 最近一次出现（内存索引，重启后由当天日志重建）
  const idx = new Map();
  function key(accountId, hash) { return `${accountId}|${hash}`; }
  function remember(k, ts, tokens) {
    idx.set(k, { ts, tokens });
    while (idx.size > IDX_MAX) idx.delete(idx.keys().next().value);
  }
  function rebuild(rows) {
    for (const e of rows) {
      if (e.ok === false) continue;
      for (const c of (e.prefix_candidates || [])) {
        const k = key(e.account_id, c.hash);
        const prev = idx.get(k);
        if (!prev || prev.ts < e.ts) remember(k, e.ts, c.tokens);
      }
    }
  }
  function cleanupExpired() {
    const now = Date.now();
    for (const [k, v] of idx) if (now - v.ts > ttl) idx.delete(k);
  }

  // 内存聚合索引：byDay[天] = { total, hours, recent, cells[账号][模型] = { agg, label, hours, recent } }
  const byDay = new Map();
  function track(day, e) {
    let d = byDay.get(day);
    if (!d) byDay.set(day, d = { total: new Agg(), hours: new Map(), recent: [], cells: new Map() });
    d.total.add(e);
    const hk = hourKey(e.ts);
    bumpHour(d.hours, hk, e);
    pushRecent(d.recent, e);
    const ak = e.account_id || 'unknown', mk = e.model || 'unknown';
    let models = d.cells.get(ak);
    if (!models) d.cells.set(ak, models = new Map());
    let c = models.get(mk);
    if (!c) models.set(mk, c = { agg: new Agg(), label: e.account_label || ak, hours: new Map(), recent: [] });
    c.agg.add(e);
    bumpHour(c.hours, hk, e);
    pushRecent(c.recent, e);
  }

  function purgeExpired() {
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays).getTime();
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      const m = DAY_FILE.exec(name);
      if (!m) continue;
      if (new Date(+m[1], +m[2] - 1, +m[3]).getTime() >= cutoff) continue;
      try { fs.unlinkSync(path.join(dir, name)); }
      catch (err) { console.warn('[usage] purge failed:', err.message); }
    }
  }
  function loadIndex() {
    purgeExpired();
    const today = path.basename(dayFile(dir, Date.now()), '.jsonl');
    let names;
    try { names = fs.readdirSync(dir).filter(f => DAY_FILE.test(f)).sort(); }
    catch { names = []; }
    for (const name of names) {
      const rows = readLines(path.join(dir, name));
      for (const e of rows) track(path.basename(name, '.jsonl'), e);
      if (name.slice(0, -6) === today) rebuild(rows);
    }
  }
  loadIndex();

  function record(e) {
    const ts = e.ts || Date.now();
    const candidates = e.prefix_candidates || [];
    const entry = {
      ts,
      account_id: e.account_id || '',
      account_label: maskLabel(e.account_label),
      model: e.model || '',
      api: e.api || 'chat.completions',
      attempts: e.attempts ?? 1,
      input_tokens: e.input_tokens || 0,
      output_tokens: e.output_tokens || 0,
      cached_tokens: 0,
      new_input_tokens: e.input_tokens || 0,
      cache_hit: false,
      matched_prefix: '',
      cache_mode: mode,
      prefix_hash: e.prefix_hash || '',
      prefix_tokens: e.prefix_tokens || 0,
      prefix_candidates: candidates.map(c => ({ hash: c.hash, tokens: c.tokens })),
      // 会话句柄只在 reuse 模式下写入日志，stats / off 模式置 null
      conv_id: mode === 'reuse' ? (e.conv_id || '') : null,
      parent_uuid: mode === 'reuse' ? (e.parent_uuid || '') : null,
      reused_upstream: !!e.reused_upstream,
      status: e.status ?? 200,
      ok: e.ok !== false,
      latency_ms: e.latency_ms ?? 0,
      ttfb_ms: e.ttfb_ms ?? null,
      effort: e.effort || '',
      // ---- 真实输出速度（时间轴拆开，不让思考/空闲混进分母）----
      text_tokens: e.text_tokens || 0,
      think_tokens: e.think_tokens || 0,
      gen_ms: e.gen_ms || 0,        // 整个吐字窗口（首增量 -> 末增量）
      write_ms: e.write_ms || 0,    // 真正在写正文的时间（首正文 -> 末正文）
      think_ms: e.think_ms || 0,    // 思考期
      idle_ms: e.idle_ms || 0,      // 末增量之后的空闲（上游吊连接）
      tps: e.tps || 0,              // 真实出字速度：正文 token / 书写秒数
      tps_e2e: e.tps_e2e || 0,      // 端到端吐字速度（含思考摘要）
      tps_legacy: e.tps_legacy || 0, // 老口径（输出 ÷ 收尾前全部时间），仅对比用
      error: e.error || '',
      estimated: true,
    };

    // 最长公共前缀命中
    if (mode !== 'off' && entry.ok && candidates.length) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i];
        const prev = idx.get(key(entry.account_id, c.hash));
        if (prev && ts - prev.ts <= ttl && prev.tokens > 0) {
          entry.cached_tokens = Math.min(entry.input_tokens, prev.tokens);
          entry.matched_prefix = c.hash;
          entry.cache_hit = entry.cached_tokens > 0;
          break;
        }
      }
    }
    entry.new_input_tokens = Math.max(0, entry.input_tokens - entry.cached_tokens);

    try { fs.appendFileSync(dayFile(dir, ts), JSON.stringify(entry) + '\n', 'utf8'); }
    catch (err) { console.warn('[usage] append failed:', err.message); }

    track(path.basename(dayFile(dir, ts), '.jsonl'), entry);

    if (!entry.ok) return entry;
    for (const c of candidates) {
      const k = key(entry.account_id, c.hash);
      const prev = idx.get(k);
      if (!prev || prev.ts <= ts) remember(k, ts, c.tokens);
    }
    return entry;
  }

  // Statistics may match a partial prefix. Only an exact, successfully delivered text transcript
  // can own an upstream parent. Handles are process-local and claimed synchronously, once.
  const continuations = new Map();
  function beginTurn(body, owner, accountId, model, session) {
    if (mode !== 'reuse' || !session || session.startsWith('fp:') || body.tools?.length) return null;
    const messages = body.messages;
    if (!Array.isArray(messages) || messages.at(-1)?.role !== 'user') return null;
    const history = createHash('sha256').update(JSON.stringify([owner, accountId, model, session, body.system ?? null]));
    const append = (role, digest) => history.update(JSON.stringify([role, digest]));
    let parentKey;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || !['system','developer','user','assistant'].includes(m.role) || m.tool_calls?.length || m.function_call || m.name) return null;
      const text = typeof m.content === 'string' ? m.content :
        Array.isArray(m.content) && m.content.length === 1 && m.content[0]?.type === 'text' ? m.content[0].text : null;
      if (typeof text !== 'string') return null;
      if (i === messages.length - 1) parentKey = history.copy().digest('hex');
      append(m.role, createHash('sha256').update(text, 'utf16le').digest('hex'));
    }
    const cached = continuations.get(parentKey);
    const parent = cached && Date.now() - cached.at <= ttl ? cached : null;
    continuations.delete(parentKey);
    const reply = createHash('sha256');
    let uuid, textBlock = false, valid = true, ended = false, normalStop = false;
    let hasOutput = false, parentHandled = false, saved = false;
    return {
      parent,
      observe(ev) {
        if (!ev) return;
        if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (b?.type === 'tool_use' || (b?.type === 'text' && b.text)) hasOutput = true;
        } else if (ev.type === 'content_block_delta') {
          const d = ev.delta;
          if ((d?.type === 'text_delta' && d.text) ||
              (d?.type === 'input_json_delta' && d.partial_json) ||
              (d?.type === 'thinking_delta' && d.thinking) ||
              (d?.type === 'thinking_summary_delta' && d.summary?.summary)) {
            hasOutput = true;
          }
        } else if (ev.type === 'message_stop') {
          hasOutput = true;
        }
        if (!valid) return;
        if (ev.type === 'message_start') uuid = ev.message?.uuid;
        if (ev.type === 'content_block_start') {
          const b = ev.content_block;
          if (textBlock || b?.type !== 'text' || typeof (b.text ?? '') !== 'string') { valid = false; return; }
          textBlock = true;
          reply.update(b.text ?? '', 'utf16le');
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type !== 'text_delta' || typeof ev.delta.text !== 'string') { valid = false; return; }
          reply.update(ev.delta.text, 'utf16le');
        } else if (ev.type === 'message_delta' && ev.delta?.stop_reason) normalStop = ev.delta.stop_reason === 'end_turn';
        else if (ev.type === 'message_stop') ended = true;
      },
      restore() {
        if (parentHandled || hasOutput || !parent) return false;
        parentHandled = true;
        if (Date.now() - parent.at > ttl) return false;
        if (!continuations.has(parentKey)) {
          continuations.set(parentKey, parent);
          if (continuations.size > 1024) continuations.delete(continuations.keys().next().value);
          return true;
        }
        return false;
      },
      discard() {
        parentHandled = true;
      },
      save(convId) {
        parentHandled = true;
        if (saved || !valid || !textBlock || !normalStop || !ended || typeof uuid !== 'string' || !uuid) return;
        saved = true;
        append('assistant', reply.digest('hex'));
        const key = history.digest('hex');
        continuations.delete(key);
        continuations.set(key, { conv_id: convId, parent_uuid: uuid, at: Date.now() });
        if (continuations.size > 1024) continuations.delete(continuations.keys().next().value);
      },
      finish(ok, { convId, stale = false } = {}) {
        if (ok) {
          this.save(convId);
        } else if (stale) {
          this.discard();
        } else {
          this.restore();
        }
      },
    };
  }

  function rangeFilesDesc(range = 'today') {
    const now = Date.now();
    if (range === 'today') return [dayFile(dir, now)];
    if (range === 'yesterday') return [dayFile(dir, now - DAY)];
    if (range === '7d') return Array.from({ length: 7 }, (_, i) => dayFile(dir, now - i * DAY));
    try {
      return fs.readdirSync(dir)
        .filter(f => f.endsWith('.jsonl'))
        .sort()
        .reverse()
        .map(f => path.join(dir, f));
    } catch {
      return [];
    }
  }

  function buildLogFilter(query = {}) {
    const accountId = query.accountId ? String(query.accountId) : '';
    const statusRaw = query.status != null ? String(query.status).trim().toLowerCase() : '';
    const statusNum = /^\d{3}$/.test(statusRaw) ? Number(statusRaw) : null;
    const q = query.q != null ? String(query.q).trim().toLowerCase() : '';
    return row => {
      if (accountId && row.account_id !== accountId) return false;
      if (statusRaw && statusRaw !== 'all' && statusRaw !== '全部') {
        if (statusRaw === 'ok' || statusRaw === 'success') {
          if (row.ok === false) return false;
        } else if (statusRaw === 'err' || statusRaw === 'error' || statusRaw === 'failed') {
          if (row.ok !== false) return false;
        } else if (statusNum !== null) {
          if (Number(row.status) !== statusNum) return false;
        }
      }
      if (q) {
        const hit = [row.account_label, row.account_id, row.model, row.api, row.error, row.status]
          .some(v => v != null && String(v).toLowerCase().includes(q));
        if (!hit) return false;
      }
      return true;
    };
  }

  function rangeDays(range) {
    const now = Date.now();
    const days = new Set();
    const add = ts => days.add(path.basename(dayFile(dir, ts), '.jsonl'));
    if (range === 'today') add(now);
    else if (range === 'yesterday') add(now - DAY);
    else if (range === '7d') { for (let i = 0; i < 7; i++) add(now - i * DAY); }
    else for (const day of byDay.keys()) days.add(day);
    return [...days].sort();
  }

  function summary(range = 'today', filter = {}) {
    const days = rangeDays(range);
    const total = new Agg(), hours = new Map(), accounts = new Map(), models = new Map(), cells = [], recent = [];
    const byAccount = !!filter.accountId, byModel = !!filter.model, filtered = byAccount || byModel;
    const mergeHours = map => {
      for (const [hk, h] of map) {
        const t = hours.get(hk) || { hour: hk, requests: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0 };
        t.requests += h.requests; t.input_tokens += h.input_tokens; t.output_tokens += h.output_tokens; t.cached_tokens += h.cached_tokens;
        hours.set(hk, t);
      }
    };
    for (const day of days) {
      const d = byDay.get(day);
      if (!d) continue;
      if (!filtered) { total.merge(d.total); mergeHours(d.hours); }
      for (const [ak, mset] of d.cells) {
        if (byAccount && ak !== filter.accountId) continue;
        for (const [mk, c] of mset) {
          if (byModel && mk !== filter.model) continue;
          if (filtered) { total.merge(c.agg); mergeHours(c.hours); }
          cells.push([ak, mk, c]);
        }
      }
    }
    for (const [ak, mk, c] of cells) {
      const a = accounts.get(ak) || accounts.set(ak, { account_id: ak, account_label: c.label, agg: new Agg() }).get(ak);
      a.agg.merge(c.agg);
      const m = models.get(mk) || models.set(mk, new Agg()).get(mk);
      m.merge(c.agg);
      if (filtered) recent.push(...c.recent);
    }
    if (!filtered) for (const day of days) { const r = byDay.get(day)?.recent; if (r) recent.push(...r); }
    recent.sort((a, b) => a.ts - b.ts);

    const byAccountRows = [...accounts.values()].map(a => ({
      account_id: a.account_id, account_label: a.account_label, requests: a.agg.requests, ok_requests: a.agg.ok,
      input_tokens: a.agg.input, output_tokens: a.agg.output, cached_tokens: a.agg.cached, new_input_tokens: a.agg.newInput, cache_hits: a.agg.hits,
    }));
    for (const a of byAccountRows) {
      a.total_tokens = a.input_tokens + a.output_tokens;
      a.cache_hit_rate = a.input_tokens ? a.cached_tokens / a.input_tokens : 0;
    }
    const byModelRows = [...models.entries()].map(([model, m]) => ({ model, requests: m.requests, input_tokens: m.input, output_tokens: m.output, total_tokens: m.input + m.output }));
    const totalTokens = total.input + total.output;
    const rawPrice = filter.pricePerMillionTokens ?? filter.price_per_million_tokens
      ?? (getPricePerMillionTokens ? getPricePerMillionTokens() : defaultPricePerMillionTokens);
    const price = Number(rawPrice);
    const cost = Number.isFinite(price) && price > 0
      ? +(((totalTokens / 1_000_000) * price).toFixed(6))
      : null;

    return {
      range, from: total.requests ? total.from : null, to: total.requests ? total.to : null,
      total_requests: total.requests, ok_requests: total.ok,
      total_input_tokens: total.input, total_output_tokens: total.output, total_tokens: totalTokens,
      new_input_tokens: total.newInput, cached_tokens: total.cached,
      cache_hit_rate: total.input ? total.cached / total.input : 0,
      cache_hit_requests: total.hits,
      cache_hit_request_rate: total.requests ? total.hits / total.requests : 0,
      avg_latency_ms: total.requests ? Math.round(total.latencySum / total.requests) : 0,
      // ---- 真实输出速度（正文 token ÷ 真正在写正文的时间）----
      avg_tps: total.tpsN ? +(total.tpsSum / total.tpsN).toFixed(1) : 0,
      avg_tps_weighted: total.writeMsSum > 0 ? +((total.textTokSum / (total.writeMsSum / 1000)).toFixed(1)) : 0,
      avg_think_ms: total.ok ? Math.round(total.thinkMsSum / total.ok) : 0,
      avg_idle_ms: total.idleN ? Math.round(total.idleMsSum / total.idleN) : 0,
      cost, estimated: true, cache_mode: mode, cache_ttl_ms: ttl,
      hourly: [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
      by_account: byAccountRows.sort((a, b) => b.total_tokens - a.total_tokens),
      by_model: byModelRows.sort((a, b) => b.total_tokens - a.total_tokens),
      logs: recent.slice(-RECENT_MAX).reverse(),
    };
  }

  function logs(query = {}) {
    const offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    const rawLimit = query.limit === undefined || query.limit === null || query.limit === '' ? 100 : Number(query.limit);
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 100;
    if (limit === 0) return [];
    const need = offset + limit;
    const files = rangeFilesDesc(query.range || 'today');
    const matches = buildLogFilter(query);
    const collected = [];

    for (const file of files) {
      if (collected.length >= need) break;
      forEachLineReverse(
        file,
        line => {
          let row;
          try { row = JSON.parse(line); } catch { return; }
          if (row && matches(row)) collected.push(row);
        },
        () => collected.length >= need
      );
    }

    collected.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return collected.slice(offset, offset + limit);
  }

  setInterval(purgeExpired, DAY).unref();
  setInterval(cleanupExpired, 60_000).unref();
  return { record, summary, logs, beginTurn, prefixOf, mode, ttl, dir, retentionDays };
}
