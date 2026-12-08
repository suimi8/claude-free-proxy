/**
 * hosted-tools.mjs —— 代理侧托管工具装配
 *
 * 由配置 settings.tools 驱动，提供三类由代理自己执行的工具：
 *   1) 代理侧 MCP 服务器（Streamable HTTP）：工具名 mcp__<label>__<tool>
 *   2) load_skill：读取 skills 目录中的 SKILL.md 全文
 *   3) tool_search：在本次请求已声明的工具里按关键词检索（纯本地，无执行器依赖）
 *
 * 这些工具不会发给客户端执行，而是由 src/tool-loop.mjs 在代理内部执行并续写。
 */
import { createMcpToolHost } from './mcp-tools.mjs';
import { createSkillLibrary } from './skills.mjs';

const TOOL_SEARCH_NAME = 'tool_search';
const LOAD_SKILL_NAME = 'load_skill';

export function createHostedToolkit(options = {}) {
  const { settings = {}, logger = console } = options && typeof options === 'object' ? options : {};
  const cfg = (settings && typeof settings === 'object' && settings.tools && typeof settings.tools === 'object' ? settings.tools : {});
  const enabled = cfg.hostedTools === true;
  const servers = Array.isArray(cfg.mcpServers)
    ? cfg.mcpServers.filter((s) => s && typeof s.label === 'string' && (typeof s.url === 'string' || typeof s.command === 'string'))
    : [];
  const skillsDirs = Array.isArray(cfg.skillsDirs) ? cfg.skillsDirs.filter((d) => typeof d === 'string') : [];
  const skillsEnabled = cfg.skillsEnabled !== false;
  // 技能索引默认不注入（全量索引会显著增加每请求 token 且易被模型判为可疑内容）；
  // 需要时在 settings.tools 里设 skillsIndex: true 打开。load_skill 的描述里始终带技能名单。
  const skillsIndexEnabled = cfg.skillsIndex === true;
  const toolSearchEnabled = cfg.toolSearch !== false;

  const mcp = servers.length ? createMcpToolHost({ servers }) : null;
  const skills = skillsDirs.length ? createSkillLibrary({ dirs: skillsDirs }) : null;

  const hostedNames = new Set();
  if (enabled && toolSearchEnabled) hostedNames.add(TOOL_SEARCH_NAME);
  if (enabled && skillsEnabled && skills) hostedNames.add(LOAD_SKILL_NAME);

  async function declarations() {
    if (!enabled) return [];
    const tools = [];
    if (mcp) {
      try {
        const list = await mcp.declarations();
        if (Array.isArray(list)) {
          const keep = new Set();
          for (const t of list) {
            if (!t || typeof t.name !== 'string' || !t.name) continue;
            tools.push(t);
            hostedNames.add(t.name);
            keep.add(t.name);
          }
          // 仅在 MCP 枚举成功时清理已消失的 MCP 工具名（保留 load_skill / tool_search 的登记）
          for (const n of [...hostedNames]) {
            if (n.startsWith('mcp__') && !keep.has(n)) hostedNames.delete(n);
          }
        }
      } catch (e) {
        logger?.warn?.(`[hosted] MCP 工具枚举失败: ${String(e?.message || e).slice(0, 160)}`);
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
      try {
        const names = await skills.names();
        if (Array.isArray(names) && names.length) {
          hostedNames.add(LOAD_SKILL_NAME);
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
      } catch (e) {
        logger?.warn?.(`[hosted] 技能列表枚举失败: ${String(e?.message || e).slice(0, 160)}`);
      }
    }
    return tools;
  }

  async function promptSection() {
    if (!enabled || !skillsEnabled || !skills || !skillsIndexEnabled) return '';
    try {
      const text = await skills.index();
      if (typeof text !== 'string' || !text.trim()) return '';
      return '[SKILLS]\n以下技能可通过 load_skill 读取全文后再执行：\n' + text;
    } catch (e) {
      logger?.warn?.(`[hosted] 技能索引生成失败: ${String(e?.message || e).slice(0, 160)}`);
      return '';
    }
  }

  function isHosted(name) {
    return typeof name === 'string' && hostedNames.has(name);
  }

  async function execute(name, args = {}, info = {}) {
    if (!enabled) return null;
    const safeArgs = args && typeof args === 'object' ? args : {};
    const safeInfo = info && typeof info === 'object' ? info : {};
    if (name === TOOL_SEARCH_NAME) {
      const NL = String.fromCharCode(10);
      const declared = Array.isArray(safeInfo.declared) ? safeInfo.declared : [];
      const raw = String(safeArgs.query ?? '').trim();
      const q = raw.toLowerCase();
      const limit = Number.isFinite(+safeArgs.limit) ? Math.max(1, Math.min(20, +safeArgs.limit)) : 8;
      // 分词打分：多词/中文/描述原文都能命中（整串子串匹配对自然查询几乎必然失败）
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
      const text = await skills.read(String(safeArgs.name ?? ''));
      return text || `未找到技能 "${safeArgs.name || ''}"。`;
    }
    const target = mcp?.resolve ? mcp.resolve(name) : null;
    if (target) return mcp.callTool(target.server, target.tool, safeArgs);
    return null;
  }

  let closed = false;

  return {
    enabled,
    declarations,
    promptSection,
    isHosted,
    execute,
    // 幂等：进程退出路径（drain / SIGINT / SIGTERM）可能被触发多次
    close: () => {
      if (closed) return;
      closed = true;
      mcp?.close?.();
    },
  };
}
