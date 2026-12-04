#!/usr/bin/env node
/**
 * mcp-doctor.mjs —— 本机 MCP 服务体检
 *
 * 读取三处配置里的 MCP 定义（Codex config.toml / Claude Code .claude.json / 代理 config.json），
 * 逐项做真实 MCP 握手（initialize + tools/list），输出是否被代理支持、工具数量与失败原因。
 *
 * 用法：node tools/mcp-doctor.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpToolHost } from '../src/mcp-tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HOME = os.homedir();
const CODEX_CONFIG = process.env.CODEX_CONFIG || path.join(HOME, '.codex', 'config.toml');
const CLAUDE_CONFIG = process.env.CLAUDE_CONFIG || path.join(HOME, '.claude.json');

export function resolveProxyConfigPath(env = process.env) {
  if (env.CONFIG_FILE) return path.resolve(env.CONFIG_FILE);
  if (env.DATA_DIR) return path.join(path.resolve(env.DATA_DIR), 'config.json');
  const primary = path.join(ROOT, 'config.json');
  const legacy = path.join(ROOT, 'config', 'config.json');
  return !fs.existsSync(primary) && fs.existsSync(legacy) ? legacy : primary;
}

function unquote(v) {
  const s = String(v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1);
  return s;
}
function stripTomlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}
function splitTomlPath(header) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (const ch of header) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function parseArray(v) {
  const out = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let m;
  while ((m = re.exec(v))) out.push(m[1] ?? m[2] ?? '');
  return out;
}
function parseInlineTable(v) {
  const s = String(v || '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return {};
  const out = {};
  const inner = s.slice(1, -1);
  const re = /(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*("[^"]*"|'[^']*'|[^,}\s]+)/g;
  let m;
  while ((m = re.exec(inner))) {
    const k = m[1] ?? m[2] ?? m[3];
    if (k) out[k] = unquote(m[4]);
  }
  return out;
}
export function resolveHttpHeaders(rawHeaders, bearerTokenEnvVar, envHttpHeaders, env = process.env) {
  const out = {};
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v != null && String(v) !== '') out[k] = String(v);
    }
  }
  if (envHttpHeaders && typeof envHttpHeaders === 'object' && !Array.isArray(envHttpHeaders)) {
    for (const [hdr, envName] of Object.entries(envHttpHeaders)) {
      const val = envName ? env[String(envName)] : undefined;
      if (val != null && val !== '' && !Object.keys(out).some((k) => k.toLowerCase() === hdr.toLowerCase())) {
        out[hdr] = String(val);
      }
    }
  }
  if (bearerTokenEnvVar && env[bearerTokenEnvVar]) {
    const hasAuth = Object.keys(out).some((k) => k.toLowerCase() === 'authorization');
    if (!hasAuth) out.Authorization = `Bearer ${env[bearerTokenEnvVar]}`;
  }
  return out;
}

/** 极简 TOML 子集解析：只处理 [mcp_servers.*] 相关字段 */
export function parseCodexConfig(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const servers = new Map();
  let section = null;
  for (const raw of lines) {
    const line = stripTomlComment(raw);
    if (!line) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      const parts = splitTomlPath(head[1]);
      if (parts[0] === 'mcp_servers' && parts[1]) {
        const name = unquote(parts[1]);
        if (!parts[2]) section = { kind: 'root', name };
        else section = { kind: parts[2], name };
        if (!servers.has(name)) {
          servers.set(name, {
            name, source: 'codex', env: {}, envVars: [],
            rawHeaders: {}, envHttpHeaders: {},
          });
        }
      } else section = null;
      continue;
    }
    if (!section) continue;
    const kv = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1] ?? kv[2] ?? kv[3];
    const val = kv[4];
    const srv = servers.get(section.name);
    if (!srv) continue;
    if (section.kind === 'env') { srv.env[key] = unquote(val); continue; }
    if (section.kind === 'http_headers' || section.kind === 'headers') { srv.rawHeaders[key] = unquote(val); continue; }
    if (section.kind === 'env_http_headers') { srv.envHttpHeaders[key] = unquote(val); continue; }
    if (key === 'command') srv.command = unquote(val);
    else if (key === 'args') srv.args = parseArray(val);
    else if (key === 'url') srv.url = unquote(val);
    else if (key === 'type') srv.type = unquote(val);
    else if (key === 'enabled') srv.enabled = unquote(val) === 'true';
    else if (key === 'env_vars') srv.envVars = parseArray(val);
    else if (key === 'startup_timeout_sec') srv.startupTimeoutSec = Number(unquote(val));
    else if (key === 'bearer_token_env_var') srv.bearerTokenEnvVar = unquote(val);
    else if (key === 'http_headers' || key === 'headers') Object.assign(srv.rawHeaders, parseInlineTable(val));
    else if (key === 'env_http_headers') Object.assign(srv.envHttpHeaders, parseInlineTable(val));
  }
  return [...servers.values()].map((srv) => {
    const headers = resolveHttpHeaders(srv.rawHeaders, srv.bearerTokenEnvVar, srv.envHttpHeaders);
    return { ...srv, headers };
  });
}

export function parseClaudeConfig(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.entries(data.mcpServers || {}).map(([name, v]) => {
      const bearerTokenEnvVar = v?.bearer_token_env_var || v?.bearerTokenEnvVar || undefined;
      return {
        name,
        source: 'claude',
        command: v?.command,
        args: v?.args || [],
        url: v?.url,
        env: v?.env || {},
        headers: resolveHttpHeaders(v?.headers || v?.http_headers, bearerTokenEnvVar, v?.env_http_headers),
        bearerTokenEnvVar,
        enabled: v?.disabled !== true && v?.enabled !== false,
      };
    });
  } catch { return []; }
}

export function parseProxyConfig(file) {
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = data?.settings?.tools?.mcpServers;
    if (!Array.isArray(list)) return [];
    return list.map((v) => {
      const bearerTokenEnvVar = v?.bearer_token_env_var || v?.bearerTokenEnvVar || undefined;
      return {
        name: v.label || v.name || v.url || v.command,
        source: 'proxy',
        command: v.command,
        args: v.args || [],
        url: v.url,
        env: v.env || {},
        headers: resolveHttpHeaders(v?.headers || v?.http_headers, bearerTokenEnvVar, v?.env_http_headers),
        bearerTokenEnvVar,
        enabled: v?.enabled !== false,
      };
    });
  } catch { return []; }
}

export async function probe(entry) {
  const timeout = Math.max(8000, (entry.startupTimeoutSec || 25) * 1000);
  const headers = resolveHttpHeaders(entry.headers, entry.bearerTokenEnvVar, entry.envHttpHeaders);
  const def = entry.url
    ? { label: entry.name, url: entry.url, headers }
    : { label: entry.name, command: entry.command, args: entry.args || [], env: { ...entry.env } };
  for (const k of entry.envVars || []) if (process.env[k] != null) def.env[k] = process.env[k];

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  const host = createMcpToolHost({ servers: [def], timeoutMs: timeout });
  try {
    const t0 = Date.now();
    const tools = await host.declarations();
    const ms = Date.now() - t0;
    console.warn = origWarn;
    const failWarn = warns.find((w) => w.includes('工具列表获取失败'));
    if (failWarn) {
      const hint = entry.bearerTokenEnvVar && !process.env[entry.bearerTokenEnvVar]
        ? `（环境变量 ${entry.bearerTokenEnvVar} 未设置）` : '';
      return {
        ok: false, connected: false, tools: 0, ms, sample: [],
        warns: [...warns, ...(hint ? [hint] : [])],
        error: failWarn + hint,
      };
    }
    return {
      ok: true, connected: true, tools: tools.length, ms,
      sample: tools.slice(0, 4).map((t) => t.name), warns,
    };
  } catch (e) {
    console.warn = origWarn;
    const errMsg = String(e?.message || e);
    return { ok: false, connected: false, tools: 0, ms: 0, sample: [], warns: [...warns, errMsg], error: errMsg };
  } finally {
    console.warn = origWarn;
    host.close();
  }
}

async function main() {
  const proxyConfig = resolveProxyConfigPath();
  const sources = [
    ['codex', parseCodexConfig(process.env.CODEX_CONFIG || CODEX_CONFIG)],
    ['claude', parseClaudeConfig(process.env.CLAUDE_CONFIG || CLAUDE_CONFIG)],
    ['proxy', parseProxyConfig(proxyConfig)],
  ];
  const all = [];
  const seen = new Map();
  for (const [src, list] of sources) {
    for (const s of list) {
      const key = `${s.name}|${s.url || ''}|${s.command || ''}`;
      if (seen.has(key)) { seen.get(key).sources.push(src); continue; }
      s.sources = [src];
      seen.set(key, s);
      all.push(s);
    }
  }
  if (!all.length) { console.log('未发现任何 MCP 配置。'); return; }

  console.log('本机 MCP 体检中（每项做真实握手，stdio 首次启动可能较慢）...\n');
  const rows = [];
  for (const s of all) {
    const transport = s.url ? 'http' : 'stdio';
    const id = `${s.name} [${s.sources.join('/')}]`;
    if (s.enabled === false) { rows.push({ id, transport, status: '⏸ 已禁用（客户端配置）', detail: '' }); continue; }
    const r = await probe(s);
    let status, detail;
    if (!r.connected) {
      status = '❌ 不支持';
      detail = (r.error || r.warns.slice(-1)[0] || '未知失败').slice(0, 200);
    } else if (r.tools === 0) {
      status = '⚠️ 已连接(0工具)';
      detail = `0 个工具（连接与握手正常，服务端返回空列表） · ${r.ms}ms`;
    } else {
      status = '✅ 支持';
      detail = `${r.tools} 个工具 · ${r.ms}ms · ${r.sample.join(', ')}`;
    }
    rows.push({ id, transport, status, detail });
  }

  const w1 = Math.max(...rows.map((r) => r.id.length), 12);
  const w2 = Math.max(...rows.map((r) => r.transport.length), 9);
  const w3 = Math.max(...rows.map((r) => r.status.length), 14);
  console.log('| ' + '服务'.padEnd(w1) + ' | ' + '传输'.padEnd(w2) + ' | ' + '状态'.padEnd(w3) + ' | 说明 |');
  console.log('|' + '-'.repeat(w1 + 2) + '|' + '-'.repeat(w2 + 2) + '|' + '-'.repeat(w3 + 2) + '|------|');
  for (const r of rows) console.log(`| ${r.id.padEnd(w1)} | ${r.transport.padEnd(w2)} | ${r.status.padEnd(w3)} | ${r.detail} |`);
  const ok = rows.filter((r) => r.status.startsWith('✅')).length;
  const empty = rows.filter((r) => r.status.startsWith('⚠️')).length;
  const bad = rows.filter((r) => r.status.startsWith('❌')).length;
  const disabled = rows.filter((r) => r.status.startsWith('⏸')).length;
  console.log(`\n合计 ${rows.length} 个：支持 ${ok} 个${empty ? `，正常连接但 0 工具 ${empty} 个` : ''}，不支持 ${bad} 个，禁用 ${disabled} 个。`);
}

const isEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isEntry) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
