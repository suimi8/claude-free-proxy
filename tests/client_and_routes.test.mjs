import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { probeQuota } from '../src/quota-probe.mjs';
import { getSharedDispatcher } from '../src/network-optimizer.mjs';

import {
  webHeaders,
  isChallenge,
  parseResetsAt,
  parseLimitReason,
  classify,
  noteChallenge,
  cfStormActive,
  clearChallengeEvents,
  clientGoneError,
  isSocketResetError,
  upstreamError,
  createConversation,
  callCompletion,
  ClaudeWebClient,
} from '../src/claude-web-client.mjs';

import {
  COMPLETION_APIS,
  MESSAGES_POST_ALIASES,
  INFERENCE_ROUTES,
  createServerContext,
  handleStatic,
  handleTools,
  handleLogs,
  handleAdmin,
  handleInference,
  dispatchRequest,
  maskAccount,
  parseImportLines,
  json,
} from '../src/gateway-routes.mjs';
import { AccountPool } from '../src/accounts.mjs';
import { upstreamBackoffFor } from '../src/upstream-backoff.mjs';

// ======================================================================
// 1. claude-web-client 模块单元测试
// ======================================================================
test('claude-web-client: webHeaders 生成符合规范的请求头', () => {
  const acct1 = { sessionKey: 'sk-test-123', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0 Safari/537.36' };
  const h1 = webHeaders(acct1);
  assert.equal(h1['cookie'], 'sessionKey=sk-test-123');
  assert.equal(h1['user-agent'], acct1.ua);
  assert.equal(h1['content-type'], 'application/json');
  assert.equal(h1['sec-ch-ua-platform'], '"Windows"');

  const acct2 = { cookie: 'sessionKey=custom; cf_clearance=abc', base: 'https://custom.claude.ai', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0.0.0 Safari/537.36' };
  const h2 = webHeaders(acct2);
  assert.equal(h2['cookie'], 'sessionKey=custom; cf_clearance=abc');
  assert.equal(h2['origin'], 'https://custom.claude.ai');
  assert.equal(h2['referer'], 'https://custom.claude.ai/');
  assert.equal(h2['sec-ch-ua-platform'], '"macOS"');
});

test('claude-web-client: isChallenge, parseResetsAt, parseLimitReason, classify 解析准确', () => {
  assert.equal(isChallenge('Just a moment... Enable JavaScript and cookies'), true);
  assert.equal(isChallenge('cf-browser-verification required'), true);
  assert.equal(isChallenge('{"error":{"message":"Normal error"}}'), false);

  // parseResetsAt
  assert.equal(parseResetsAt('{"resetsAt":1700000000}'), 1700000000000);
  assert.equal(parseResetsAt('{"resetsAt\\":\\"1700000000000\\"}'), 1700000000000);
  assert.equal(parseResetsAt('{"resetsAt":null}'), null);
  assert.equal(parseResetsAt(''), null);

  // parseLimitReason
  assert.equal(parseLimitReason('{"representativeClaim":"five_hour"}'), 'five_hour');
  assert.equal(parseLimitReason(''), '');

  // classify
  const c1 = classify(403, 'Just a moment...');
  assert.equal(c1.kind, 'challenge');
  assert.equal(c1.retryable, true);

  const c2 = classify(429, '{"resetsAt":null,"error":"concurrent_limit_reached"}');
  assert.equal(c2.kind, 'concurrency');
  assert.equal(c2.retryable, true);

  const c3 = classify(429, '{"resetsAt":1700000000,"representativeClaim":"five_hour"}');
  assert.equal(c3.kind, 'rate_limit');
  assert.equal(c3.resetsAt, 1700000000000);
  assert.equal(c3.reason, 'five_hour');

  const c4 = classify(401, 'Unauthorized');
  assert.equal(c4.kind, 'auth');

  const c5 = classify(502, 'Bad Gateway');
  assert.equal(c5.kind, 'transient');

  const c6 = classify(400, 'Bad Request');
  assert.equal(c6.kind, 'error');
  assert.equal(c6.retryable, false);
});

test('claude-web-client: CF challenge 风暴事件滑动窗口与判定', () => {
  clearChallengeEvents();
  assert.equal(cfStormActive().active, false);

  for (let i = 0; i < 9; i++) noteChallenge();
  assert.equal(cfStormActive().active, false);

  noteChallenge(); // 达到 10 次
  assert.equal(cfStormActive().active, true);
  assert.equal(cfStormActive().count >= 10, true);

  clearChallengeEvents();
  assert.equal(cfStormActive().active, false);
});

test('claude-web-client: clientGoneError 与 isSocketResetError', () => {
  const err = clientGoneError();
  assert.equal(err.name, 'AbortError');
  assert.equal(err.kind, 'client_gone');
  assert.equal(err.status, 499);

  assert.equal(isSocketResetError({ code: 'UND_ERR_SOCKET' }), true);
  assert.equal(isSocketResetError({ code: 'ECONNRESET' }), true);
  assert.equal(isSocketResetError({ cause: { code: 'ETIMEDOUT' } }), true);
  assert.equal(isSocketResetError(new Error('other side closed')), true);
  assert.equal(isSocketResetError(new Error('general error')), false);
  assert.equal(isSocketResetError(null), false);
});

test('claude-web-client: ClaudeWebClient 驱动类实例创建与方法透传', () => {
  const acct = { id: 'a1', sessionKey: 'sk-123', org: 'org-test' };
  const client = new ClaudeWebClient(acct);
  assert.equal(typeof client.getHeaders, 'function');
  assert.equal(typeof client.createConversation, 'function');
  assert.equal(typeof client.callCompletion, 'function');
  assert.equal(typeof client.fetch, 'function');

  const headers = client.getHeaders();
  assert.equal(headers['cookie'], 'sessionKey=sk-123');
});

// ======================================================================
// 2. gateway-routes 模块单元测试
// ======================================================================
test('gateway-routes: maskAccount 账号脱敏转换', () => {
  const acct = {
    id: 'acc_1',
    label: '测试账号',
    source: 'manual',
    enabled: true,
    org: 'org_xyz',
    base: 'https://claude.ai',
    sessionKey: 'sk-ant-sid02-secret-key-12345',
    cooldownUntil: Date.now() + 30000,
    stats: { ok: 10, fail: 1, lastError: '429' },
  };
  const masked = maskAccount(acct);
  assert.equal(masked.id, 'acc_1');
  assert.equal(masked.session_key, '••••');
  assert.ok(masked.cooldown_remaining_s > 0);
  assert.equal(masked.ok, 10);
  assert.equal(masked.fail, 1);
  assert.equal(masked.last_error, '429');
});

test('gateway-routes: parseImportLines 多格式凭据解析', () => {
  // 1. JSON 数组
  const jsonArr = JSON.stringify([
    { sessionKey: 'sk-ant-sid02-key1', label: 'acc 1' },
    { sessionKey: 'sk-ant-sid02-key2', label: 'acc 2' }
  ]);
  const res1 = parseImportLines(jsonArr);
  assert.equal(res1.length, 2);
  assert.equal(res1[0].sessionKey, 'sk-ant-sid02-key1');
  assert.equal(res1[0].label, 'acc 1');

  // 2. JSONL
  const jsonl = '{"sessionKey":"sk-ant-sid02-jsonl1","label":"acc l1"}\n{"sessionKey":"sk-ant-sid02-jsonl2","label":"acc l2"}';
  const res2 = parseImportLines(jsonl);
  assert.equal(res2.length, 2);
  assert.equal(res2[1].sessionKey, 'sk-ant-sid02-jsonl2');

  // 3. 分割线 ----
  const customLines = 'sk-ant-sid02-delim1 ---- 账号A\n账号B ---- sk-ant-sid02-delim2';
  const res3 = parseImportLines(customLines);
  assert.equal(res3.length, 2);
  assert.equal(res3[0].sessionKey, 'sk-ant-sid02-delim1');
  assert.equal(res3[0].label, '账号A');

  // 4. 单行 Cookie
  const cookieLine = 'sessionKey=sk-ant-sid02-rawcookie; cf_clearance=xyz';
  const res4 = parseImportLines(cookieLine);
  assert.equal(res4.length, 1);
  assert.equal(res4[0].sessionKey, 'sk-ant-sid02-rawcookie');
});

function mockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = '';
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    Object.assign(res.headers, headers);
  };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.write = chunk => { res.body += chunk; return true; };
  res.end = chunk => { if (chunk) res.body += chunk; res.emit('finish'); return res; };
  return res;
}

test('gateway-routes: handleStatic 处理基础探活与版本', async () => {
  const res1 = mockRes();
  const req1 = { method: 'GET', url: '/readyz' };
  const handled1 = await handleStatic(req1, res1, new URL('http://127.0.0.1/readyz'), {});
  assert.ok(handled1);
  assert.equal(res1.statusCode, 200);
  assert.ok(res1.body.includes('ready'));

  const res2 = mockRes();
  const req2 = { method: 'GET', url: '/v1/version' };
  const helpers2 = { updates: { status: () => ({ current: '0.5.5' }) } };
  const handled2 = await handleStatic(req2, res2, new URL('http://127.0.0.1/v1/version'), helpers2);
  assert.ok(handled2);
  assert.equal(res2.statusCode, 200);
  assert.ok(res2.body.includes('0.5.5'));
});

test('gateway-routes: handleTools 处理搜索与内容抓取', async () => {
  const res1 = mockRes();
  const req1 = { method: 'GET', url: '/v1/tools/search?q=test' };
  const helpers1 = {
    searchDuckDuckGo: async (q, count) => [{ url: 'https://example.com', title: 'Test' }]
  };
  const handled1 = await handleTools(req1, res1, new URL('http://127.0.0.1' + req1.url), null, helpers1);
  assert.ok(handled1);
  assert.equal(res1.statusCode, 200);
  assert.ok(res1.body.includes('https://example.com'));

  const res2 = mockRes();
  const req2 = { method: 'GET', url: '/v1/tools/fetch?url=https://example.com' };
  const helpers2 = {
    fetchWebContent: async url => 'example page content'
  };
  const handled2 = await handleTools(req2, res2, new URL('http://127.0.0.1' + req2.url), null, helpers2);
  assert.ok(handled2);
  assert.equal(res2.statusCode, 200);
  assert.ok(res2.body.includes('example page content'));
});

test('gateway-routes: handleLogs 查询审计与用量', async () => {
  const res1 = mockRes();
  const req1 = { method: 'GET', url: '/v1/operations' };
  const helpers1 = {
    queryOperations: () => ({ operations: [], total: 0 }),
    getOperationStats: () => ({ total: 0 }),
  };
  const handled1 = await handleLogs(req1, res1, new URL('http://127.0.0.1' + req1.url), helpers1);
  assert.ok(handled1);
  assert.equal(res1.statusCode, 200);
  assert.ok(res1.body.includes('"ok":true'));
});

test('gateway-routes: 管理端点回环门禁（本机放行 / 远程拒绝）', async () => {
  // 回归：曾把条件写反成 isLoopback(req)，导致本机 WebUI 登录全部 403「远程管理未启用」。
  const original = process.env.ALLOW_REMOTE_ADMIN;
  delete process.env.ALLOW_REMOTE_ADMIN;
  try {
    const ctx = {
      auth: {
        authenticate: () => ({ key: { role: 'admin', key: 'sk-test' } }),
        isLoopbackReq: req => req.socket?.remoteAddress === '127.0.0.1' || req.socket?.remoteAddress === '::1',
        getReqIp: req => req.socket?.remoteAddress,
      },
      logs: { handleLogs: () => false },
      tools: {},
    };
    // 本机回环：不应被「远程管理未启用」拦下（handler 未命中会走到别的分支，但绝不能是 403 该文案）
    const localRes = mockRes();
    await dispatchRequest({ method: 'GET', url: '/v1/accounts', headers: { host: '127.0.0.1:8787' }, socket: { remoteAddress: '127.0.0.1' } }, localRes, ctx);
    assert.ok(!localRes.body.includes('远程管理未启用'));

    // 非回环：必须 403
    const remoteRes = mockRes();
    await dispatchRequest({ method: 'GET', url: '/v1/accounts', headers: { host: 'example.com' }, socket: { remoteAddress: '203.0.113.7' } }, remoteRes, ctx);
    assert.equal(remoteRes.statusCode, 403);
    assert.ok(remoteRes.body.includes('远程管理未启用'));

    // ALLOW_REMOTE_ADMIN=1 时非回环放行
    process.env.ALLOW_REMOTE_ADMIN = '1';
    const allowedRes = mockRes();
    await dispatchRequest({ method: 'GET', url: '/v1/accounts', headers: { host: 'example.com' }, socket: { remoteAddress: '203.0.113.7' } }, allowedRes, ctx);
    assert.ok(!allowedRes.body.includes('远程管理未启用'));
  } finally {
    if (original === undefined) delete process.env.ALLOW_REMOTE_ADMIN;
    else process.env.ALLOW_REMOTE_ADMIN = original;
  }
});

test('gateway-routes: dispatchRequest 跨站检测与基础路由派发', async () => {
  // 1. 跨站拦截
  const res1 = mockRes();
  const req1 = {
    method: 'GET',
    url: '/v1/models',
    headers: { host: '127.0.0.1:8787', origin: 'http://evil.com' },
  };
  await dispatchRequest(req1, res1, {});
  assert.equal(res1.statusCode, 403);
  assert.ok(res1.body.includes('不允许跨站访问'));

  // 2. OPTIONS 请求返回 204
  const res2 = mockRes();
  const req2 = {
    method: 'OPTIONS',
    url: '/v1/chat/completions',
    headers: { host: '127.0.0.1:8787' },
  };
  await dispatchRequest(req2, res2, {});
  assert.equal(res2.statusCode, 204);
});

test('gateway-routes & accounts: 任意状态账号（停用/耗尽/冷却/失效/仅cookie缺org/全池退避）均支持查额度测活与管理操作', async t => {
  const pool = new AccountPool(null);
  t.after(() => {
    for (const ev of ['beforeExit', 'SIGINT', 'SIGTERM']) process.off(ev, pool._exitHandler);
  });

  const now = Date.now();
  pool.data.accounts = [
    {
      id: 'acc-disabled', label: '停用号', enabled: false,
      sessionKey: 'sk-ant-dis-1', org: 'org-dis', stats: { ok: 0, fail: 1, lastError: 'old err' },
    },
    {
      id: 'acc-exhausted', label: '耗尽号', enabled: true,
      sessionKey: 'sk-ant-exh-1', org: 'org-exh',
      exhaustedUntil: now + 3_600_000, exhaustedReason: 'five_hour', exhaustedAt: now,
      stats: { ok: 0, fail: 1, lastError: 'exceeded_limit' },
    },
    {
      id: 'acc-cooldown', label: '冷却号', enabled: true,
      sessionKey: 'sk-ant-cd-1', org: 'org-cd',
      cooldownUntil: now + 120_000, retryAfterUntil: now + 120_000, failStreak: 2,
      stats: { ok: 0, fail: 2, lastError: '429' },
    },
    {
      id: 'acc-invalid', label: '失效号', enabled: true,
      sessionKey: 'sk-ant-inv-1', org: 'org-inv',
      sessionInvalid: true, autoDisabledAt: now,
      stats: { ok: 0, fail: 2, lastError: 'invalid session' },
    },
    {
      id: 'acc-cookie-noorg', label: '仅Cookie缺Org', enabled: false,
      cookie: 'sessionKey=sk-ant-cookie-1; cf_clearance=cf_tok', org: '',
      stats: { ok: 0, fail: 0 },
    },
  ];

  const probeCalls = [];
  const discoverCalls = [];
  const kycCalls = [];
  const cfCalls = [];
  let cfBatchItems = [];
  const webCalls = [];
  let failMode = null;

  const ctx = createServerContext({
    services: {
      pool,
      accounts: {
        probeQuota: async (acct, opts = {}) => {
          probeCalls.push({ id: acct.id, org: acct.org, cookie: acct.cookie || null, model: opts.model || null, prompt: opts.prompt || null });
          if (failMode === '429-disabled' && acct.id === 'acc-disabled') {
            throw Object.assign(new Error('edge 429'), { status: 429, responseText: 'rate limited' });
          }
          if (failMode === 'region-403' && acct.id === 'acc-disabled') {
            const errTxt = JSON.stringify({ type: 'error', error: { type: 'permission_error', message: "Claude isn't available in your region.", details: { error_code: 'region_unavailable' } } });
            throw Object.assign(new Error(`create_conversation 403: ${errTxt}`), { status: 403, responseText: errTxt });
          }
          return {
            model: opts.model || 'claude-haiku-5-5',
            reply: opts.prompt ? 'pong' : '',
            limit: { windows: { '5h': { utilization: 0.25 }, '7d': { utilization: 0.1 } }, remaining: 0.75 },
            rate_limits: {},
          };
        },
        discoverOrg: async (sk, base, ua, opts) => {
          discoverCalls.push({ sk, opts });
          return { org: 'org-discovered-' + sk.slice(-4), name: 'Discovered Org', plan: 'pro' };
        },
      },
      kyc: {
        cache: new Map(),
        checkKyc: async ({ headers }) => {
          kycCalls.push(headers.cookie);
          return { ok: true, orgs: [{ name: 'Org', status: { label: '已通过' } }] };
        },
      },
      verify: {
        cfVerify: {
          start: (id, sk) => { cfCalls.push({ id, sk }); return { ok: true, flowId: 'cf-' + id }; },
          startBatch: items => { cfBatchItems = items; return { ok: true, flowId: 'batch-1' }; },
        },
        openClaudeWebBrowser: async params => { webCalls.push(params); return { browser: 'Chrome', pid: 1234 }; },
      },
      auth: {
        isLoopbackReq: () => true,
        getReqIp: () => '127.0.0.1',
      },
    },
    config: { publicSettings: () => ({}), upstream: { web_base: 'https://claude.ai' } },
  });

  async function call(method, pathname, body) {
    const res = mockRes();
    const u = new URL('http://127.0.0.1:8787' + pathname);
    const req = { method, url: pathname, headers: { host: '127.0.0.1:8787' }, socket: { remoteAddress: '127.0.0.1' } };
    const handled = await handleAdmin(req, res, u, body, ctx);
    assert.equal(handled, true);
    return { status: res.statusCode, data: JSON.parse(res.body) };
  }

  // 1. 停用/耗尽/冷却/失效/仅cookie缺org 五类账号全部可直接查额度
  for (const id of ['acc-disabled', 'acc-exhausted', 'acc-cooldown', 'acc-invalid', 'acc-cookie-noorg']) {
    const r = await call('POST', `/v1/accounts/${id}/quota`, {});
    assert.equal(r.status, 200, id);
    assert.equal(r.data.ok, true, id);
    assert.equal(r.data.cached, false, id);
  }
  assert.equal(pool.get('acc-disabled').enabled, false);
  assert.equal(pool.get('acc-exhausted').exhaustedUntil, 0);
  assert.equal(pool.get('acc-invalid').sessionInvalid, false);
  assert.equal(pool.get('acc-invalid').autoDisabledAt, 0);
  assert.equal(pool.get('acc-cookie-noorg').org, 'org-discovered-ie-1');

  // 2. 全池处于上游退避时，非强制返回 cached，{ force: true } 仍可主动探测；
  //    且对停用账号 force 探测返回 429 不会锁死全局退避门控
  const limiter = upstreamBackoffFor(pool);
  limiter.limited(now + 30_000, now);
  const cachedRes = await call('POST', '/v1/accounts/acc-cooldown/quota', {});
  assert.equal(cachedRes.status, 200);
  assert.equal(cachedRes.data.cached, true);
  const forcedRes = await call('POST', '/v1/accounts/acc-cooldown/quota', { force: true });
  assert.equal(forcedRes.status, 200);
  assert.equal(forcedRes.data.cached, false);
  assert.equal(forcedRes.data.ok, true);

  // 恢复全局 open 状态后验证：停用号 force 429 不触发全池 backoff
  const pr = limiter.admit(null, now + 31_000);
  limiter.recovered(pr);
  assert.equal(limiter.status().state, 'open');
  failMode = '429-disabled';
  const dis429 = await call('POST', '/v1/accounts/acc-disabled/quota', { force: true });
  failMode = null;
  assert.equal(dis429.status, 429);
  assert.equal(limiter.status().state, 'open');

  // 3. 测活 /test 默认真实请求模型 (claude-sonnet-5-5)，对停用/失效/仅cookie账号均可用，并支持 ?model= 与 ?mode=org
  pool.get('acc-invalid').sessionInvalid = true;
  const beforeTestCalls = probeCalls.length;
  const tDisabled = await call('GET', '/v1/accounts/acc-disabled/test');
  assert.equal(tDisabled.status, 200);
  assert.equal(tDisabled.data.ok, true);
  assert.equal(tDisabled.data.mode, 'model');
  assert.equal(tDisabled.data.model, 'claude-sonnet-5-5');
  assert.equal(tDisabled.data.reply, 'pong');
  assert.equal(typeof tDisabled.data.latency_ms, 'number');
  assert.equal(probeCalls.length, beforeTestCalls + 1);
  assert.equal(probeCalls.at(-1).model, 'claude-sonnet-5-5');
  assert.equal(probeCalls.at(-1).prompt, 'hi');

  const tHaiku = await call('GET', '/v1/accounts/acc-cooldown/test?model=claude-haiku-5-5');
  assert.equal(tHaiku.status, 200);
  assert.equal(tHaiku.data.model, 'claude-haiku-5-5');
  assert.equal(probeCalls.at(-1).model, 'claude-haiku-5-5');

  const beforeOrgOnly = probeCalls.length;
  const tOrgOnly = await call('GET', '/v1/accounts/acc-disabled/test?mode=org');
  assert.equal(tOrgOnly.status, 200);
  assert.equal(tOrgOnly.data.mode, 'org');
  assert.equal(probeCalls.length, beforeOrgOnly);

  failMode = 'region-403';
  const tRegionFail = await call('GET', '/v1/accounts/acc-disabled/test');
  failMode = null;
  assert.equal(tRegionFail.status, 403);
  assert.equal(tRegionFail.data.ok, false);
  assert.match(tRegionFail.data.error.message, /region_unavailable/);

  const tInvalid = await call('GET', '/v1/accounts/acc-invalid/test');
  assert.equal(tInvalid.status, 200);
  assert.equal(pool.get('acc-invalid').sessionInvalid, false);
  const tCookie = await call('GET', '/v1/accounts/acc-cookie-noorg/test');
  assert.equal(tCookie.status, 200);
  assert.ok(discoverCalls.some(c => c.opts?.cookie?.includes('cf_clearance=cf_tok')));

  // 4. KYC 对停用与仅cookie账号可用（单查 + 全查）
  const kycSingle = await call('GET', '/v1/kyc?id=acc-disabled');
  assert.equal(kycSingle.status, 200);
  assert.equal(kycSingle.data.results['acc-disabled'].ok, true);
  const kycAll = await call('GET', '/v1/kyc');
  assert.equal(Object.keys(kycAll.data.results).length, 5);
  assert.ok(kycCalls.some(c => c.includes('cf_clearance=cf_tok')));

  // 5. 过CF（单账号/批量）及打开网页端均支持从 cookie 提取 sessionKey，且停用号也可操作
  const cf1 = await call('POST', '/v1/accounts/acc-cookie-noorg/cfverify', {});
  assert.equal(cf1.status, 200);
  assert.deepEqual(cfCalls[0], { id: 'acc-cookie-noorg', sk: 'sk-ant-cookie-1' });
  const cfb = await call('POST', '/v1/cfverify/batch', { ids: ['acc-disabled', 'acc-cookie-noorg'] });
  assert.equal(cfb.status, 200);
  assert.equal(cfb.data.total, 2);
  assert.equal(cfBatchItems[1].sessionKey, 'sk-ant-cookie-1');
  const ow = await call('POST', '/v1/accounts/acc-cookie-noorg/open-web', {});
  assert.equal(ow.status, 200);
  assert.equal(webCalls[0].sessionKey, 'sk-ant-cookie-1');

  // 6. clear-cooldowns 在 force=true 时清理 retryAfterUntil / exhausted / sessionInvalid，默认 force=false 保留 retryAfterUntil
  pool.get('acc-exhausted').exhaustedUntil = now + 3_600_000;
  pool.get('acc-invalid').sessionInvalid = true;
  pool.get('acc-cooldown').retryAfterUntil = now + 120_000;
  await call('POST', '/v1/accounts/clear-cooldowns', {});
  assert.ok(pool.get('acc-cooldown').retryAfterUntil > 0);
  assert.ok(pool.get('acc-exhausted').exhaustedUntil > 0);
  assert.equal(pool.get('acc-invalid').sessionInvalid, true);

  await call('POST', '/v1/accounts/clear-cooldowns', { clearExhausted: true, force: true });
  assert.equal(pool.get('acc-cooldown').retryAfterUntil, 0);
  assert.equal(pool.get('acc-exhausted').exhaustedUntil, 0);
  assert.equal(pool.get('acc-invalid').sessionInvalid, false);
});

test('claude-web-client & quota-probe: region_unavailable 不误判 auth、CF HTML 200 拦截识别与真实 SSE 回复提取', async t => {
  assert.equal(isChallenge('Attention Required! | Cloudflare ... cf-error-details'), true);
  assert.equal(classify(403, '{"type":"error","error":{"details":{"error_code":"region_unavailable"}}}').kind, 'transient');
  assert.equal(classify(401, 'Unauthorized').kind, 'auth');

  getSharedDispatcher({ forceDirect: true });
  let mode = 'sse';
  const server = createServer((req, res) => {
    req.resume();
    if (req.url.endsWith('/rate_limits')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ rate_limit_tier: 'default_claude_ai', tier_model_rate_limiters: [] }));
    }
    if (req.url.endsWith('/chat_conversations')) {
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ uuid: 'conv-123' }));
    }
    if (req.url.endsWith('/completion')) {
      if (mode === 'cf_html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<html><title>Attention Required! | Cloudflare</title><body>Sorry, you have been blocked</body></html>');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_limit\ndata: {"type":"message_limit","message_limit":{"windows":{"5h":{"utilization":0.12}}}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(''));
    }
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await probeQuota({ sessionKey: 'sk-ant-test', org: 'org-1', base }, { model: 'claude-sonnet-5-5', prompt: 'hi' });
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.equal(r.reply, 'hi ok');
  assert.equal(r.saw_stop, true);
  assert.equal(r.limit.windows['5h'].utilization, 0.12);

  mode = 'cf_html';
  await assert.rejects(
    probeQuota({ sessionKey: 'sk-ant-test', org: 'org-1', base }, { model: 'claude-sonnet-5-5', prompt: 'hi' }),
    e => e.status === 403 && /Cloudflare/i.test(e.message)
  );
});

test('gateway-routes & config: POST /v1/pool 热更新自定义出站代理并自动脱敏凭据', async t => {
  const { createConfigStore, publicSettings } = await import('../src/config.mjs');
  const { setSharedProxyConfig, resetSharedDispatcher } = await import('../src/network-optimizer.mjs');
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfp-proxy-cfg-'));
  const pool = new AccountPool(null);
  t.after(async () => {
    for (const ev of ['beforeExit', 'SIGINT', 'SIGTERM']) process.off(ev, pool._exitHandler);
    setSharedProxyConfig({ mode: 'auto' });
    await resetSharedDispatcher();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const keys = createConfigStore(path.join(tmpDir, 'config.json'));
  keys.load();
  const ctx = createServerContext({
    services: { pool, auth: { isLoopbackReq: () => true, getReqIp: () => '127.0.0.1' } },
    config: { keys, publicSettings },
  });

  const resSave = mockRes();
  await handleAdmin(
    { method: 'POST', url: '/v1/pool', headers: { host: '127.0.0.1:8787' }, socket: { remoteAddress: '127.0.0.1' } },
    resSave,
    new URL('http://127.0.0.1:8787/v1/pool'),
    { upstreamProxy: { mode: 'custom', protocol: 'http', url: 'http://user:secret@127.0.0.1:7897' } },
    ctx,
  );
  assert.equal(resSave.statusCode, 200);
  const dataSave = JSON.parse(resSave.body);
  assert.equal(dataSave.upstream_proxy.mode, 'custom');
  assert.equal(dataSave.upstream_proxy.url, 'http://127.0.0.1:7897');
  assert.equal(dataSave.upstream_proxy_effective.mode, 'custom');
  assert.equal(dataSave.upstream_proxy_effective.url, 'http://127.0.0.1:7897');

  const resBad = mockRes();
  await handleAdmin(
    { method: 'POST', url: '/v1/pool', headers: { host: '127.0.0.1:8787' }, socket: { remoteAddress: '127.0.0.1' } },
    resBad,
    new URL('http://127.0.0.1:8787/v1/pool'),
    { upstreamProxy: { mode: 'custom', host: '', port: 0 } },
    ctx,
  );
  assert.equal(resBad.statusCode, 400);
});

test('gateway-routes & completion-engine: POST /v1/messages/count_tokens 通过真实 CompletionEngine 正确计数', async t => {
  const { createCompletionEngine } = await import('../src/completion-engine.mjs');
  const promptRenderer = await import('../src/prompt-renderer.mjs');
  const pool = new AccountPool(null);
  t.after(() => {
    for (const ev of ['beforeExit', 'SIGINT', 'SIGTERM']) process.off(ev, pool._exitHandler);
  });

  const engine = createCompletionEngine({ pool });
  const ctx = createServerContext({
    services: { pool },
    engine: { completionEngine: engine, promptRenderer },
    config: {},
  });
  const res = mockRes();
  const req = { method: 'POST', url: '/v1/messages/count_tokens', headers: { host: 'localhost:8787' } };
  const body = { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }] };
  const handled = await handleInference(req, res, new URL('http://localhost:8787/v1/messages/count_tokens'), body, null, ctx);
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  const parsed = JSON.parse(res.body);
  assert.ok(parsed.input_tokens > 0);
});
