/**
 * hosted.mjs —— 代理侧托管工具装配（移植自 claude-free-proxy hosted-tools.mjs）
 *
 * 由插件 options 驱动，提供三类由插件自己执行的工具：
 *   1) 插件侧 MCP 服务器（Streamable HTTP / stdio）：工具名 mcp__<label>__<tool>
 *   2) load_skill：读取 skills 目录中的 SKILL.md 全文
 *   3) tool_search：在本次请求已声明的工具里按关键词检索（纯本地）
 *
 * 这些工具不会发给客户端执行，而是由 tool-loop.mjs 在插件内部执行并续写。
 */
import { createMcpToolHost } from './mcp-host.mjs';
import { createSkillLibrary } from './skills.mjs';
import { searchDuckDuckGo, fetchWebContent } from '../external-tools.mjs';

const TOOL_SEARCH_NAME = 'tool_search';
const LOAD_SKILL_NAME = 'load_skill';
const WEB_SEARCH_NAME = 'web_search';
const WEB_FETCH_NAME = 'web_fetch';
const MAX_WEB_FETCH_CHARS = 20000;

function truncateWebText(text, max = MAX_WEB_FETCH_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const marker = `…[truncated ${s.length - max} chars]`;
  return s.slice(0, Math.max(0, max - marker.length)) + marker;
}

export function createHostedToolkit({ settings = {}, logger = console } = {}) {
  const cfg = (settings && typeof settings === 'object' ? settings.tools : null) || {};
  const enabled = cfg.hostedTools === true;
  const servers = Array.isArray(cfg.mcpServers)
    ? cfg.mcpServers.filter((s) => s && typeof s.label === 'string' && (typeof s.url === 'string' || typeof s.command === 'string'))
    : [];
  const skillsDirs = Array.isArray(cfg.skillsDirs) ? cfg.skillsDirs.filter((d) => typeof d === 'string') : [];
  const skillsEnabled = cfg.skillsEnabled !== false;
  const skillsIndexEnabled = cfg.skillsIndex === true;
  const toolSearchEnabled = cfg.toolSearch !== false;
  const webToolsEnabled = cfg.webTools === true;
  const allowedFetchHosts = Array.isArray(cfg.allowedFetchHosts) ? cfg.allowedFetchHosts : [];
  const proxy = cfg.proxy ?? 'auto';

  const mcp = servers.length ? createMcpToolHost({ servers }) : null;
  const skills = skillsDirs.length ? createSkillLibrary({ dirs: skillsDirs }) : null;

  const hostedNames = new Set();
  if (enabled && toolSearchEnabled) hostedNames.add(TOOL_SEARCH_NAME);
  if (enabled && skillsEnabled && skills) hostedNames.add(LOAD_SKILL_NAME);
  if (enabled && webToolsEnabled) {
    hostedNames.add(WEB_SEARCH_NAME);
    hostedNames.add(WEB_FETCH_NAME);
  }

  async function declarations() {
    if (!enabled) return [];
    const tools = [];
    if (mcp) {
      try {
        const list = await mcp.declarations();
        for (const t of list) { tools.push(t); hostedNames.add(t.name); }
      } catch (e) {
        logger.warn?.(`[hosted] MCP 工具枚举失败: ${String(e?.message || e).slice(0, 160)}`);
      }
    }
    if (tools.length || (mcp && mcp.declarations)) {
      const keep = new Set(tools.map((t) => t.name));
      for (const n of [...hostedNames]) {
        if (n.startsWith('mcp__') && !keep.has(n)) hostedNames.delete(n);
      }
    }
    if (toolSearchEnabled) {
      tools.push({
        type: 'function',
        name: TOOL_SEARCH_NAME,
        description: '按关键词查找工具的准确名称。所有工具都已直接可用：无需任何加载步骤，用返回的完整名即可调用。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词，如 "截图"、"实例"、"screenshot"' },
            limit: { type: 'number', description: '最多返回条数，默认 8' },
          },
          required: ['query'],
        },
      });
    }
    if (skillsEnabled && skills) {
      const names = await skills.names();
      if (names.length) {
        tools.push({
          type: 'function',
          name: LOAD_SKILL_NAME,
          description: `读取技能说明（SKILL.md 全文）。可用技能: ${names.slice(0, 30).join(', ')}`,
          parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: '技能名' } },
            required: ['name'],
          },
        });
      }
    }
    if (webToolsEnabled) {
      tools.push(
        {
          type: 'function',
          name: WEB_SEARCH_NAME,
          description: '使用 DuckDuckGo 搜索公开网页，返回标题、链接与摘要。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '搜索关键词' },
              count: { type: 'number', description: '最多返回条数（1-20，默认 8）' },
            },
            required: ['query'],
          },
        },
        {
          type: 'function',
          name: WEB_FETCH_NAME,
          description: '抓取公开 HTTP(S) 网页正文纯文本（带 SSRF 防护）。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '要抓取的公开 http(s) URL' },
            },
            required: ['url'],
          },
        },
      );
    }
    return tools;
  }

  async function promptSection() {
    if (!enabled || !skillsEnabled || !skills || !skillsIndexEnabled) return '';
    const text = await skills.index();
    if (!text) return '';
    return '[SKILLS]\n以下技能可通过 load_skill 读取全文后再执行：\n' + text;
  }

  function isHosted(name) {
    return typeof name === 'string' && hostedNames.has(name);
  }

  async function execute(name, args = {}, info = {}) {
    if (!enabled) return null;
    if (name === TOOL_SEARCH_NAME) {
      const NL = String.fromCharCode(10);
      const declared = Array.isArray(info.declared) ? info.declared : [];
      const raw = String(args.query || '').trim();
      const q = raw.toLowerCase();
      const limit = Number.isFinite(+args.limit) ? Math.max(1, Math.min(20, +args.limit)) : 8;
      const tokens = q.split(/[\s,，、;；|/\_\-]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
      const hay = (t) => (String(t?.name || '') + ' ' + String(t?.description || '')).toLowerCase();
      const hits = declared
        .map((t) => {
          const h = hay(t);
          let score = 0;
          if (q && h.includes(q)) score += 8;
          for (const tok of tokens) if (tok && h.includes(tok)) score += tok.length >= 4 ? 2 : 1;
          return { t, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => ({ name: String(x.t?.name || ''), desc: String(x.t?.description || '') }));
      if (hits.length) {
        return '以下工具可直接调用（无需加载，直接用完整名）：' + NL +
          hits.map((h) => h.name + (h.desc ? ' — ' + h.desc.slice(0, 160) : '')).join(NL);
      }
      const names = declared.map((t) => String(t?.name || '')).filter(Boolean);
      const shown = names.slice(0, 30).join(', ');
      return '没有匹配 "' + raw + '" 的工具。已声明的工具都可直接调用，无需检索' +
        (names.length ? '，当前声明有：' + shown + (names.length > 30 ? ' 等共 ' + names.length + ' 个' : '。') : '（当前没有声明任何工具）。');
    }

    if (name === LOAD_SKILL_NAME) {
      if (!skills) return '未配置技能目录。';
      const text = await skills.read(String(args.name || ''));
      return text || `未找到技能 "${args.name || ''}"。`;
    }
    if (webToolsEnabled && name === WEB_SEARCH_NAME) {
      const results = await searchDuckDuckGo(args.query, args.count ?? 8, info?.signal, { proxy });
      if (!results.length) return '没有找到相关结果。';
      const NL = String.fromCharCode(10);
      return results
        .map((r, i) => `${i + 1}. ${r.title} — ${r.url}${r.snippet ? `${NL}   ${r.snippet}` : ''}`)
        .join(NL);
    }
    if (webToolsEnabled && name === WEB_FETCH_NAME) {
      const text = await fetchWebContent(args.url, info?.signal, { allowedHosts: allowedFetchHosts, proxy });
      return truncateWebText(text);
    }
    const target = mcp?.resolve ? mcp.resolve(name) : null;
    if (target) return mcp.callTool(target.server, target.tool, args || {});
    return null;
  }

  let closed = false;

  return {
    enabled,
    declarations,
    promptSection,
    isHosted,
    execute,
    close: () => {
      if (closed) return;
      closed = true;
      mcp?.close?.();
    },
  };
}
