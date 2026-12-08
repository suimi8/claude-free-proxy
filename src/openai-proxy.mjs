/**
 * openai-proxy.mjs —— 高内聚应用装配器与服务引导入口 (Composition Root)
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AccountPool, discoverOrg, DEFAULT_UA, DEFAULT_BASE } from './accounts.mjs';
import { createConfigStore, publicSettings } from './config.mjs';
import { createHostedToolkit } from './hosted-tools.mjs';
import { ROOT, DATA, dataFile } from './paths.mjs';
import { probeQuota } from './quota-probe.mjs';
import { checkKyc } from './kyc.mjs';
import { createUsageLog } from './usage-log.mjs';
import { logOperation, queryOperations, getOperationStats, clearOperations } from './operation-log.mjs';
import { createCfVerifyManager, openClaudeWebBrowser } from './cf-verify.mjs';
import { createUpdateService, versionAsset, withVersionPanel } from './update-service.mjs';
import { VERSION } from './github-releases.mjs';
import { createCompletionEngine, setDefaultEngine } from './completion-engine.mjs';
import { dispatchRequest, createServerContext, maskAccount, parseImportLines, onClientGone } from './gateway-routes.mjs';
import { isLoopbackReq, getReqIp, validateHost, safeCompareKey, isLoopbackIp, isTrustProxyEnabled } from './http-auth.mjs';
import * as promptRenderer from './prompt-renderer.mjs';
import * as pseudoTools from './pseudo-tools.mjs';
import * as externalTools from './external-tools.mjs';
import * as responseAdapter from './responses-api.mjs';
import * as chatProtocol from './chat-protocol.mjs';
import * as claudeWebClient from './claude-web-client.mjs';
import {
  resetSharedDispatcher,
  setSharedProxyConfig,
  applySharedProxyConfig,
  resolveProxyDetails,
} from './network-optimizer.mjs';
import { upstreamBackoffFile, upstreamBackoffFor } from './upstream-backoff.mjs';

// 向后兼容模块导出
export { extractPseudoToolCalls, findToolCallTrigger, unescapeXml, unescapeArg } from './pseudo-tools.mjs';
export { cleanTerminalNoise, escapePromptMarkers, renderPrompt, textOf, pickEffort, countTokens, estimateInputTokens } from './prompt-renderer.mjs';
export { isLoopbackReq, getReqIp, validateHost, safeCompareKey, isLoopbackIp, isTrustProxyEnabled } from './http-auth.mjs';
export { decodeHtmlEntities, searchDuckDuckGo, fetchWebContent } from './external-tools.mjs';
export { newRespId, newItemId, rememberResponse, getResponse, RESP_STORE, responsesInputToMessages, responsesToChat, responsesUsage, responseStatus, respShell, sendResponsesResult, normalizeTool } from './responses-api.mjs';
export { mapStopReason, newChatId, chatUsage, resolveFinish, ant2oaiText, collect, heartbeat, streamToClient } from './chat-protocol.mjs';
export { webHeaders, isChallenge, parseResetsAt, parseLimitReason, parseRateLimitReset, classify, noteChallenge, cfStormActive, clientGoneError, isSocketResetError, upstreamError, upstreamFetch, createConversation, callCompletion, clearChallengeEvents, ClaudeWebClient } from './claude-web-client.mjs';
export { COMPLETION_APIS, MESSAGES_POST_ALIASES, INFERENCE_ROUTES, handleInference, handleAdmin, handleLogs, handleTools, handleStatic, dispatchRequest, maskAccount, parseImportLines, json, readBody, ServerContext, createServerContext } from './gateway-routes.mjs';
export {
  CompletionEngine,
  createCompletionEngine,
  setDefaultEngine,
  getDefaultEngine,
  runCompletion,
  acquireAccount,
  attachStreamRecovery,
  mapModel,
  mapTools,
  prepareContext,
  buildUpstreamBody,
  normalizeSse,
  hasGeneratedOutput,
  isThinkingOutput,
  completionErrorStatus,
  recordCompletion,
  messageToChat,
  modelList,
} from './completion-engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM_FILE = dataFile('upstream.json', process.env.UPSTREAM_FILE);
const ACCOUNTS_FILE = dataFile('accounts.json', process.env.ACCOUNTS_FILE);
const CONFIG_FILE = dataFile('config.json', process.env.CONFIG_FILE);

const KEYS = createConfigStore(CONFIG_FILE);
KEYS.load();
setSharedProxyConfig(KEYS.settings()?.upstreamProxy);
const _srv = KEYS.serverConfig();
const PORT = +(process.env.PORT || _srv.port || 8787), HOST = process.env.HOST || _srv.host || '127.0.0.1';
const isLanExposed = HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1';
const LEGACY_KEY = process.env.LOCAL_API_KEY || '', TZ = process.env.TZ || 'Asia/Shanghai';

if (isLanExposed && KEYS.keyCount() === 0) {
  console.error(`[openai-proxy] 拒绝启动：host=${HOST} 表示对外开放，但 config.json 里没有任何 API Key`);
  process.exit(1);
}

function loadUpstream() {
  try { return JSON.parse(fs.readFileSync(UPSTREAM_FILE, 'utf8')); } catch { return {}; }
}
let UP = loadUpstream();

const LEGACY_KEY_OBJ = {
  id: '_legacy', name: 'LOCAL_API_KEY(env)', enabled: true, expiresAt: null,
  models: [], rpm: 0, tpm: 0, ipWhitelist: [],
  quota: { limitTokens: 0, usedTokens: 0, limitRequests: 0, usedRequests: 0 },
};

function authenticate(req, management = false) {
  const h = req.headers.authorization || req.headers['x-api-key'] || '';
  const raw = String(h).replace(/^Bearer\s+/i, '').trim();
  if (LEGACY_KEY && safeCompareKey(raw, LEGACY_KEY)) {
    return management ? { error: { status: 403, message: '调用 Key 无管理权限', type: 'permission_error' } } : { key: LEGACY_KEY_OBJ };
  }
  if (KEYS.keyCount() === 0) {
    return { error: { status: 401, message: 'no api key configured', type: 'authentication_error' } };
  }
  return KEYS.identify(raw, getReqIp(req), { management });
}

const POOL = new AccountPool(ACCOUNTS_FILE, { strategy: process.env.ACCOUNT_STRATEGY || '' });
upstreamBackoffFor(POOL, upstreamBackoffFile(ACCOUNTS_FILE, PORT));
const USAGE = createUsageLog({ dir: process.env.USAGE_DIR || path.join(DATA, 'usage') });

// 代理侧托管工具（MCP / load_skill / tool_search），配置见 config.json 的 settings.tools
const HOSTED_TOOLS = createHostedToolkit({
  settings: (() => {
    try { return { tools: JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))?.settings?.tools || {} }; } catch { return { tools: {} }; }
  })(),
});
const KYC_CACHE = new Map();

// 启动后预热托管工具枚举（stdio MCP 冷启动较慢，避免首个请求被拖住）
if (HOSTED_TOOLS.enabled) {
  const warmTimer = setTimeout(() => { HOSTED_TOOLS.declarations().catch(() => {}); }, 2500);
  if (typeof warmTimer.unref === 'function') warmTimer.unref();
}

const CFVERIFY = createCfVerifyManager({
  webUrl: () => (UP.web_base || 'https://claude.ai') + '/',
  timeoutMs: +(process.env.CFVERIFY_TIMEOUT_MS || 5 * 60 * 1000),
  onCapture: ({ accountId, cookie, ua, org }) => {
    const prev = POOL.get(accountId);
    if (!prev) return null;
    const account = POOL.set(accountId, { cookie, ua, ...(org ? { org } : {}), ...(prev.enabled !== false ? { enabled: true } : {}), cooldownUntil: 0, clearError: true });
    logOperation({ category: '额度风控', action: '过CF成功', target: account?.label || accountId, status: 'success', detail: '新 cf_clearance 与 UA 已更新入池，冷却已解除', ip: '127.0.0.1' });
    return account ? { id: account.id, label: account.label, org: account.org } : null;
  },
});

let acctTokensCache = { at: 0, map: new Map() };
function accountTokenStats() {
  const now = Date.now();
  if (acctTokensCache.map.size && now - acctTokensCache.at < 30000) return acctTokensCache.map;
  try {
    const u = USAGE.summary('all');
    acctTokensCache = { at: now, map: new Map((u.by_account || []).map(x => [x.account_id, x])) };
  } catch {}
  return acctTokensCache.map;
}

const codeRoot = path.resolve(HERE, '..');
const UI_FILE = [path.join(codeRoot, 'web', 'webui.html'), path.join(ROOT, 'web', 'webui.html'), path.join(ROOT, 'webui.html'), path.join(HERE, 'webui.html')].find(fs.existsSync) || path.join(ROOT, 'web', 'webui.html');
let uiCache = null;
function uiHtml() {
  try {
    const m = fs.statSync(UI_FILE).mtimeMs;
    if (!uiCache || uiCache.mtime !== m) uiCache = { mtime: m, html: fs.readFileSync(UI_FILE, 'utf8') };
    return uiCache.html;
  } catch { return null; }
}

const updates = createUpdateService();

export const completionEngine = createCompletionEngine({
  pool: POOL, usage: USAGE, keys: KEYS, legacyKeyObj: LEGACY_KEY_OBJ, tz: TZ, getUpstream: () => UP,
});
setDefaultEngine(completionEngine);

export const serverContext = createServerContext({
  services: {
    auth: { authenticate, isLoopbackReq, getReqIp, validateHost, safeCompareKey, isLoopbackIp, isTrustProxyEnabled, onClientGone, LEGACY_KEY, LEGACY_KEY_OBJ },
    accounts: { pool: POOL, maskAccount, parseImportLines, accountTokenStats, discoverOrg, checkKyc, probeQuota },
    pool: POOL, kyc: { cache: KYC_CACHE, checkKyc, discoverOrg },
    logs: { USAGE, logOperation, queryOperations, getOperationStats, clearOperations },
    hosted: HOSTED_TOOLS,
    updates: { ...updates, status: () => updates.status(), check: () => updates.check(), install: () => updates.install(), versionAsset, withVersionPanel },
    tools: { searchDuckDuckGo: externalTools.searchDuckDuckGo, fetchWebContent: externalTools.fetchWebContent, decodeHtmlEntities: externalTools.decodeHtmlEntities },
    verify: { cfVerify: CFVERIFY, cfStormActive: claudeWebClient.cfStormActive, clearChallengeEvents: claudeWebClient.clearChallengeEvents, openClaudeWebBrowser },
  },
  engine: { completionEngine, promptRenderer, responseAdapter, chatProtocol },
  config: { keys: KEYS, server: { port: PORT, host: HOST, tz: TZ, uiHtml }, publicSettings, isLanExposed, configFile: CONFIG_FILE, get upstream() { return UP; }, defaultBase: DEFAULT_BASE, defaultUa: DEFAULT_UA },
});

export async function handleRequest(req, res) {
  return dispatchRequest(req, res, serverContext);
}

export const server = http.createServer((req, res) => {
  const control = req.method === 'GET' && ['/readyz', '/v1/version', '/ui/version-panel.js', '/ui/version-panel.css'].includes(req.url);
  const release = control ? () => {} : updates.enter();
  if (!release) {
    res.setHeader('Retry-After', '2');
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { type: 'proxy_error', message: '网关正在切换版本，请稍后重试' } }));
  }
  let handled = false, delivered = false;
  const complete = () => { delivered = true; if (handled) release(); };
  res.once('finish', complete); res.once('close', complete);
  handleRequest(req, res).catch(e => {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.end();
    const status = e.status >= 400 && e.status < 500 ? e.status : 500;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { type: 'request_error', message: status < 500 ? e.message : 'Request failed' } }));
  }).finally(() => { handled = true; if (delivered) release(); });
});
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

setInterval(() => { UP = loadUpstream(); }, 5000).unref();
setInterval(() => {
  POOL.autoRestoreDisabled();
  if (POOL.reloadIfChanged()) console.log(`[pool] accounts.json reloaded: ${POOL.status().total} accounts`);
  POOL.restoreExhausted();
}, 2000).unref();

const isMain = (() => {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const argPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
})();
if (isMain) {
  // 兜底：未捕获的 rejection / 异常必须让 supervisor 识别为崩溃并自动重启（serve.mjs 有指数退避重启）
  process.on('unhandledRejection', e => { console.error('[fatal] unhandledRejection', e); process.exit(1); });
  process.on('uncaughtException', e => { console.error('[fatal] uncaughtException', e); process.exit(1); });
  let lastProxyJson = JSON.stringify(KEYS.settings()?.upstreamProxy || null);
  setInterval(() => {
    if (KEYS.reloadIfChanged()) {
      console.log(`[config] config.json reloaded: keys=${KEYS.keyCount()}`);
      const nextProxyJson = JSON.stringify(KEYS.settings()?.upstreamProxy || null);
      if (nextProxyJson !== lastProxyJson) {
        lastProxyJson = nextProxyJson;
        void applySharedProxyConfig(KEYS.settings()?.upstreamProxy).then(cfg => {
          const info = resolveProxyDetails({ refreshSystemProxy: true });
          console.log(`[openai-proxy] outbound proxy reloaded (${cfg.mode}): ${info.label}`);
        });
      }
    }
  }, 3000).unref();

  let shuttingDown = false;
  const flushAndCloseResources = () => {
    try { updates.close(); } catch (e) { console.warn('[exit] 关闭更新检查器失败:', e?.message || e); }
    try { HOSTED_TOOLS.close?.(); } catch (e) { console.warn('[exit] 关闭托管工具失败:', e?.message || e); }
    try { POOL.flushSave(); } catch (e) { console.warn('[exit] 保存账号池失败:', e?.message || e); }
    try { responseAdapter.saveResponsesCache?.(); } catch (e) { console.warn('[exit] 保存响应缓存失败:', e?.message || e); }
    try { void resetSharedDispatcher(); } catch (e) { console.warn('[exit] 关闭连接池失败:', e?.message || e); }
  };
  const gracefulShutdown = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[exit] 收到 ${reason}，正在优雅退出...`);
    const forceTimer = setTimeout(() => process.exit(0), 3000);
    forceTimer.unref?.();
    flushAndCloseResources();
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
  };
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

  if (process.send) {
    process.on('message', msg => {
      if (msg?.type === 'drain') updates.drain(() => gracefulShutdown('drain'));
      if (msg?.type === 'refused') updates.refuse();
    });
    process.on('disconnect', () => {
      if (!shuttingDown) {
        shuttingDown = true;
        flushAndCloseResources();
        process.exit(0);
      }
    });
  }
  server.listen(PORT, HOST, () => {
    updates.start();
    process.send?.({ type: 'listening', address: server.address().address, port: server.address().port, version: VERSION });
    const st = POOL.status();
    console.log(`[openai-proxy] http://127.0.0.1:${server.address().port}/v1`);
    if (isLanExposed) {
      const nets = Object.values(os.networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal).map(n => n.address);
      for (const ip of nets) console.warn(`[openai-proxy]   http://${ip}:${PORT}/v1`);
    }
    console.log(`[openai-proxy] pool strategy=${st.strategy} accounts=${st.total} enabled=${st.enabled} eligible=${st.eligible_now}`);
    const proxyInfo = resolveProxyDetails({ refreshSystemProxy: true });
    console.log(`[openai-proxy] outbound proxy: ${proxyInfo.label}`);
    if (proxyInfo.bypass_warning) {
      console.warn(`[hint] 检测到系统代理绕过列表仅含 127.* 而缺少精确 127.0.0.1（且未设 NO_PROXY）；`
        + `如 Codex CLI 访问 http://127.0.0.1:${server.address().port} 报 502，可将客户端设为 http://localhost:${server.address().port}/v1 或配置系统环境变量 NO_PROXY=127.0.0.1,localhost,::1（不影响本网关走系统代理）`);
    }
  });
}
