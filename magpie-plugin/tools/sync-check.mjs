/**
 * sync-check.mjs —— 校验根仓库 src/ 与 magpie-plugin/src/ 之间的代码同步与语义不变量
 *
 * 运行：node magpie-plugin/tools/sync-check.mjs
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = new URL('../../', import.meta.url);

function readNormalized(relPath) {
  return readFileSync(new URL(relPath, REPO_ROOT), 'utf8').replace(/\r\n/g, '\n');
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunctionBlock(source, fnName) {
  const re = new RegExp(`export\\s+function\\s+${fnName}\\b[\\s\\S]*?\\n\\}`);
  const match = re.exec(source);
  return match ? match[0] : '';
}

const IDENTICAL_PAIRS = [
  ['src/upstream-events.mjs', 'magpie-plugin/src/events.mjs'],
  ['src/pseudo-tools.mjs', 'magpie-plugin/src/pseudo-tools.mjs'],
  ['src/context-optimizer.mjs', 'magpie-plugin/src/hosted/context-optimizer.mjs'],
  ['src/skills.mjs', 'magpie-plugin/src/hosted/skills.mjs'],
  ['src/tool-loop.mjs', 'magpie-plugin/src/hosted/tool-loop.mjs'],
];

let failed = 0;

function report(ok, label, detail = '') {
  const tag = ok ? 'PASS' : 'FAIL';
  const suffix = detail ? ` (${detail})` : '';
  console.log(`[${tag}] ${label}${suffix}`);
  if (!ok) failed++;
}

for (const [rootRel, pluginRel] of IDENTICAL_PAIRS) {
  try {
    const hRoot = sha256(readNormalized(rootRel));
    const hPlugin = sha256(readNormalized(pluginRel));
    report(
      hRoot === hPlugin,
      `identical: ${rootRel} <-> ${pluginRel}`,
      hRoot === hPlugin ? hRoot.slice(0, 12) : `${hRoot.slice(0, 12)} !== ${hPlugin.slice(0, 12)}`,
    );
  } catch (err) {
    report(false, `identical: ${rootRel} <-> ${pluginRel}`, err?.message || String(err));
  }
}

try {
  const protocolSrc = readNormalized('magpie-plugin/src/protocol.mjs');
  const fnBlock = extractFunctionBlock(protocolSrc, 'escapePromptMarkers');
  const hasXmlEscaping = fnBlock.includes('function_calls|function_call|invoke');
  report(
    hasXmlEscaping,
    'invariant: magpie-plugin/src/protocol.mjs escapePromptMarkers XML escaping',
    hasXmlEscaping ? 'function_calls|function_call|invoke' : 'missing XML tag escaping in escapePromptMarkers',
  );
} catch (err) {
  report(false, 'invariant: magpie-plugin/src/protocol.mjs escapePromptMarkers XML escaping', err?.message || String(err));
}

try {
  const upstreamSrc = readNormalized('magpie-plugin/src/upstream.mjs');
  const isChallengeBlock = extractFunctionBlock(upstreamSrc, 'isChallenge');
  const classifyBlock = extractFunctionBlock(upstreamSrc, 'classify');
  const hasChallengeMarkers = isChallengeBlock.includes('__cf_chl_') && isChallengeBlock.includes('cf-error-details');
  const hasRegionUnavailable = classifyBlock.includes('region_unavailable');
  const ok = hasChallengeMarkers && hasRegionUnavailable;
  const missing = [];
  if (!isChallengeBlock.includes('__cf_chl_')) missing.push('isChallenge:__cf_chl_');
  if (!isChallengeBlock.includes('cf-error-details')) missing.push('isChallenge:cf-error-details');
  if (!hasRegionUnavailable) missing.push('classify:region_unavailable');
  report(
    ok,
    'invariant: magpie-plugin/src/upstream.mjs challenge & region_unavailable',
    ok ? '__cf_chl_, cf-error-details, region_unavailable' : `missing ${missing.join(', ')}`,
  );
} catch (err) {
  report(false, 'invariant: magpie-plugin/src/upstream.mjs challenge & region_unavailable', err?.message || String(err));
}

try {
  const mcpRoot = readNormalized('src/mcp-tools.mjs').replaceAll("'claude-free-proxy'", "'magpie-claude-free-web'");
  const mcpPlugin = readNormalized('magpie-plugin/src/hosted/mcp-host.mjs');
  const hRoot = sha256(mcpRoot);
  const hPlugin = sha256(mcpPlugin);
  report(
    hRoot === hPlugin,
    "adapted: src/mcp-tools.mjs ('claude-free-proxy' -> 'magpie-claude-free-web') <-> magpie-plugin/src/hosted/mcp-host.mjs",
    hRoot === hPlugin ? hRoot.slice(0, 12) : `${hRoot.slice(0, 12)} !== ${hPlugin.slice(0, 12)}`,
  );
} catch (err) {
  report(false, 'adapted: src/mcp-tools.mjs <-> magpie-plugin/src/hosted/mcp-host.mjs', err?.message || String(err));
}

const REQUIRED_PLUGIN_FILES = [
  'magpie-plugin/src/cf-verify.mjs',
  'magpie-plugin/src/kyc.mjs',
  'magpie-plugin/src/conversation-reuse.mjs',
  'magpie-plugin/src/external-tools.mjs',
  'magpie-plugin/tools/cf-verify.mjs',
  'magpie-plugin/tools/kyc-check.mjs',
];

for (const rel of REQUIRED_PLUGIN_FILES) {
  const ok = existsSync(new URL(rel, REPO_ROOT));
  report(ok, `exists: ${rel}`, ok ? 'present' : 'missing');
}

function collectFiles(dirUrl) {
  const out = [];
  for (const ent of readdirSync(dirUrl, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const childUrl = new URL(ent.isDirectory() ? `${ent.name}/` : ent.name, dirUrl);
    if (ent.isDirectory()) out.push(...collectFiles(childUrl));
    else if (ent.isFile()) out.push(childUrl);
  }
  return out;
}

try {
  const pluginRootUrl = new URL('magpie-plugin/', REPO_ROOT);
  const pluginRootPath = fileURLToPath(pluginRootUrl);
  const files = collectFiles(pluginRootUrl);
  const offenders = [];
  const undiciRefRe = /['"]undici(?:\/[^'"]*)?['"]|\b(?:import|require)\b[^\n;]*\bundici\b/;
  for (const fUrl of files) {
    const fPath = fileURLToPath(fUrl);
    if (fPath === fileURLToPath(import.meta.url)) continue;
    const text = readFileSync(fUrl, 'utf8');
    if (undiciRefRe.test(text)) {
      offenders.push(fPath.slice(pluginRootPath.length).replace(/\\/g, '/'));
    }
  }
  report(
    offenders.length === 0,
    "invariant: zero files under magpie-plugin/ import or reference 'undici'",
    offenders.length === 0 ? `${files.length} files scanned` : `found in: ${offenders.join(', ')}`,
  );
} catch (err) {
  report(false, "invariant: zero files under magpie-plugin/ import or reference 'undici'", err?.message || String(err));
}

process.exit(failed > 0 ? 1 : 0);
