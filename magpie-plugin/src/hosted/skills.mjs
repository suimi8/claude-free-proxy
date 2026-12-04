/**
 * skills.mjs —— Skills 库（技能目录扫描 + frontmatter 解析 + 紧凑索引 + 按名读取）
 *
 * 目录约定：
 *   <root>/<技能目录>/SKILL.md
 *   SKILL.md 开头可由两条 --- 包裹一段 YAML frontmatter，本模块只关心其中的
 *   name 与 description 两个字段（其余字段、嵌套结构与注释一律忽略）。
 *
 * 设计要点：
 *   1. 扫描结果缓存 30 秒，避免每个请求都遍历磁盘；
 *   2. 目录不存在 / 不可读只告警一次并跳过，绝不向调用方抛异常；
 *   3. index() 产出可预测长度的紧凑文本（每行一条技能），可直接塞进系统提示词；
 *   4. read() 大小写不敏感定位，返回 SKILL.md 全文并按 maxFileChars 截断。
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** 索引里单条 description 的最大字符数（超出截断并补省略号） */
const DESCRIPTION_MAX_CHARS = 160;

/** 扫描结果缓存时长：30 秒 */
const SCAN_TTL_MS = 30 * 1000;

/** 技能入口文件名 */
const SKILL_FILE = 'SKILL.md';

/** 索引行分隔符与省略号 */
const ELLIPSIS = '…';
const NEWLINE = '\n';

/** frontmatter 中真正需要读取的字段 */
const WANTED_FIELDS = new Set(['name', 'description']);

/**
 * 按“字符”（Unicode 码点）截断，避免把代理对（emoji 等）切成半个
 * @param {string} text
 * @param {number} maxChars
 * @returns {string} 长度不超过 maxChars 的字符串
 */
function clipChars(text, maxChars) {
  const source = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (limit === 0) return '';
  const chars = Array.from(source);
  return chars.length <= limit ? source : chars.slice(0, limit).join('');
}

/**
 * 截断并补省略号，结果长度不超过 maxChars（省略号本身也占一个字符位）
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function clipWithEllipsis(text, maxChars) {
  const source = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (limit === 0) return '';
  if (Array.from(source).length <= limit) return source;
  if (limit === 1) return ELLIPSIS;
  return clipChars(source, limit - 1) + ELLIPSIS;
}

/** 按码点比较名字，保证跨平台、跨 ICU 版本的稳定排序 */
function compareName(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 去掉包裹的引号并还原常见转义（仅处理常见的单行引号标量）
 * @param {string} raw
 * @returns {string}
 */
function unquote(raw) {
  const text = String(raw ?? '').trim();
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return text;
  if (text.length < 2 || text[text.length - 1] !== quote) return text;
  const inner = text.slice(1, -1);
  if (quote === "'") return inner.replace(/''/g, "'");
  const escapes = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', '/': '/' };
  return inner.replace(/\\(["\\/nrt])/g, (_, ch) => escapes[ch] ?? ch);
}

/**
 * 解析 frontmatter 块（已去掉 --- 包裹行）中的 name / description。
 * 支持：单行标量、引号标量、普通缩进续行、| 与 > 块标量、整行注释。
 * 解析失败或字段缺失时对应值为 undefined，由调用方回退。
 * @param {string[]} lines
 * @returns {{ name?: string, description?: string }}
 */
function parseFrontmatterBlock(lines) {
  /** @type {{ name?: string, description?: string }} */
  const fields = {};
  /** @type {{ key: string, head: string, mode: 'plain'|'literal'|'folded', parts: string[] } | null} */
  let pending = null;

  /** 结算当前字段：续行按块标量规则拼接（字面块保留换行，其余折成空格） */
  const commit = () => {
    if (!pending) return;
    const { key, head, mode, parts } = pending;
    const pieces = [head, ...parts].filter(item => item !== '');
    const value = mode === 'literal' ? pieces.join(NEWLINE) : pieces.join(' ');
    fields[key] = value.trim();
    pending = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) continue; // 空行：不影响单行字段
    if (/^\s*#/.test(line)) continue; // 整行注释
    const indent = line.length - line.trimStart().length;

    // 缩进行：属于上一个字段的续行 / 块标量内容
    if (pending && indent > 0) {
      pending.parts.push(line.trim());
      continue;
    }

    const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(line);
    commit(); // 遇到新的顶层键，先结算上一个字段
    if (!match || indent > 0) continue; // 嵌套映射（缩进键）一律忽略

    const key = match[1];
    if (!WANTED_FIELDS.has(key)) continue; // 只关心 name / description
    const rest = match[2].trim();
    if (/^[|>][-+]?$/.test(rest)) {
      pending = { key, head: '', mode: rest[0] === '|' ? 'literal' : 'folded', parts: [] };
    } else {
      pending = { key, head: unquote(rest), mode: 'plain', parts: [] };
    }
  }
  commit();
  return fields;
}

/**
 * 解析 SKILL.md 文本的 frontmatter；没有头部（或未闭合）时返回空对象
 * @param {string} rawText
 * @returns {{ name?: string, description?: string }}
 */
function parseFrontmatter(rawText) {
  const text = String(rawText ?? '')
    .replace(/^\uFEFF/, '') // 去 BOM
    .replace(/\r\n?/g, NEWLINE); // 统一换行
  const lines = text.split(NEWLINE);

  let cursor = 0;
  while (cursor < lines.length && lines[cursor].trim() === '') cursor += 1; // 允许开头空行
  if (cursor >= lines.length || lines[cursor].trim() !== '---') return {};

  const block = [];
  let closed = false;
  for (cursor += 1; cursor < lines.length; cursor += 1) {
    const trimmed = lines[cursor].trim();
    if (trimmed === '---' || trimmed === '...') {
      closed = true;
      break;
    }
    block.push(lines[cursor]);
  }
  if (!closed) return {}; // 头部未闭合：按无 frontmatter 处理（name 回退目录名）
  return parseFrontmatterBlock(block);
}

/**
 * 创建 Skills 库实例
 *
 * @param {object} [options]
 * @param {string[]} [options.dirs] 若干 skills 根目录（绝对路径）
 * @param {number} [options.maxIndexChars] index() 文本的字符上限（超出截断并补 "…"）
 * @param {number} [options.maxFileChars] read() 返回内容的字符上限（超出直接截断）
 * @returns {{ names: () => Promise<string[]>, index: () => Promise<string>, read: (name: string) => Promise<string | null> }}
 */
export function createSkillLibrary({ dirs = [], maxIndexChars = 6000, maxFileChars = 40000 } = {}) {
  const roots = (Array.isArray(dirs) ? dirs : [dirs])
    .filter(dir => typeof dir === 'string' && dir.trim())
    .map(dir => path.resolve(dir.trim()));

  const warned = new Set(); // 已告警过的目录，保证同一目录只 warn 一次
  /** @type {{ at: number, skills: { name: string, description: string, file: string }[] } | null} */
  let cache = null;
  /** @type {Promise<{ name: string, description: string, file: string }[]> | null} */
  let inflight = null;

  /** 目录不可读：告警一次并跳过，绝不抛出 */
  function warnOnce(root, err) {
    if (warned.has(root)) return;
    warned.add(root);
    const reason = (err && (err.code || err.message)) || 'unknown';
    console.warn(`[skills] 跳过不可读的技能目录：${root}（${reason}）`);
  }

  /**
   * 扫描单个根目录
   * @param {string} root
   * @returns {Promise<{ name: string, description: string, file: string }[]>}
   */
  async function scanRoot(root) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
      warnOnce(root, err);
      return [];
    }

    // 目录项排序：让“同名保留第一个”在不同平台上都有稳定结果
    entries.sort((a, b) => compareName(a.name, b.name));

    const skills = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const file = path.join(root, entry.name, SKILL_FILE);
      let text;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        continue; // 没有 SKILL.md 或读不到：不是技能目录
      }
      let meta = {};
      try {
        meta = parseFrontmatter(text);
      } catch {
        meta = {}; // 解析异常按“无 frontmatter”处理，不影响其他技能
      }
      const name = String(meta.name || '').trim() || entry.name; // 缺 name 用目录名
      const description = String(meta.description || '').trim();
      skills.push({ name, description, file });
    }
    return skills;
  }

  /** 读取（或复用缓存中的）扫描结果 */
  async function loadSkills() {
    if (cache && Date.now() - cache.at < SCAN_TTL_MS) return cache.skills;
    if (inflight) return inflight; // 并发调用共享同一次磁盘扫描

    inflight = (async () => {
      const groups = await Promise.all(roots.map(root => scanRoot(root)));
      const seen = new Set();
      const merged = [];
      for (const group of groups) {
        for (const skill of group) {
          if (seen.has(skill.name)) continue; // 同名不同目录：保留第一个
          seen.add(skill.name);
          merged.push(skill);
        }
      }
      merged.sort((a, b) => compareName(a.name, b.name));
      cache = { at: Date.now(), skills: merged };
      return merged;
    })();

    try {
      return await inflight;
    } finally {
      inflight = null;
    }
  }

  /**
   * 全部技能名（按 name 排序）
   * @returns {Promise<string[]>}
   */
  async function names() {
    const skills = await loadSkills();
    return skills.map(skill => skill.name); // 每次返回新数组，调用方可随意修改
  }

  /**
   * 紧凑索引文本：每行 "- name — description"（无 description 时只写 name），
   * 单条 description 截到 160 字符，整体超过 maxIndexChars 时截断并补 "…"。
   * @returns {Promise<string>}
   */
  async function index() {
    const skills = await loadSkills();
    const lines = skills.map(skill => {
      // 描述折成单行，保证“一条技能一行”，再按长度截断
      const description = clipWithEllipsis(
        skill.description.replace(/\s+/g, ' ').trim(),
        DESCRIPTION_MAX_CHARS,
      );
      return description ? `- ${skill.name} — ${description}` : `- ${skill.name}`;
    });
    return clipWithEllipsis(lines.join(NEWLINE), maxIndexChars);
  }

  /**
   * 按名字读取技能正文（先命中已扫描结果，再读文件全文并截断）
   * @param {string} name
   * @returns {Promise<string | null>} 未命中返回 null
   */
  async function read(name) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return null;

    const skills = await loadSkills();
    const lower = wanted.toLowerCase();
    // 大小写不敏感定位：优先完全同名，其次忽略大小写的首个命中（保证确定性）
    const hit = skills.find(skill => skill.name === wanted)
      || skills.find(skill => skill.name.toLowerCase() === lower);
    if (!hit) return null;

    try {
      const text = await readFile(hit.file, 'utf8');
      return clipChars(text, maxFileChars);
    } catch {
      cache = null; // 文件已消失：作废缓存，下次调用重新扫描
      return null;
    }
  }

  return { names, index, read };
}
