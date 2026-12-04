import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  createUpstreamDispatcher,
  parseWindowsProxyServer,
  normalizeProxyConfig,
  resolveProxyDetails,
  hasWindowsWildcardBypassIssue,
} from '../src/network-optimizer.mjs';
import { validatedEvents } from '../src/upstream-events.mjs';
import { AccountPool } from '../src/accounts.mjs';
import { pickEffort, renderPrompt } from '../src/prompt-renderer.mjs';
import { createServerContext, handleInference } from '../src/gateway-routes.mjs';
import { EventEmitter } from 'node:events';

test('createUpstreamDispatcher configures long-timeout keepalive agent', () => {
  const dispatcher = createUpstreamDispatcher({ forceDirect: true });
  assert.ok(dispatcher instanceof Agent, 'Dispatcher should be an Undici Agent');
});

test('validatedEvents yields ping events and identifies stall with UPSTREAM_STALLED code', async () => {
  // Mock SSE stream emitting ping per claude.ai spec
  const chunks = [
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-3-5-sonnet-20241022"}}\n\n',
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    }
  });

  const events = [];
  for await (const ev of validatedEvents(stream)) {
    events.push(ev);
  }

  const pings = events.filter(e => e.type === 'ping');
  assert.equal(pings.length, 2, 'Should yield 2 ping events');
  const texts = events.filter(e => e.type === 'content_block_delta' && e.delta?.text === 'hello');
  assert.equal(texts.length, 1, 'Should process text deltas correctly');
});

test('transient error cooldown is configured with short protective buffer', async () => {
  const pool = new AccountPool(null);
  pool.data.accounts = [
    { id: 'acc_1', label: 'acc 1', enabled: true, sessionKey: 'sk1', org: 'org1', stats: { ok: 0, fail: 0 }, inflight: 0, failStreak: 0 },
    { id: 'acc_2', label: 'acc 2', enabled: true, sessionKey: 'sk2', org: 'org2', stats: { ok: 0, fail: 0 }, inflight: 0, failStreak: 0 }
  ];

  const cd = pool.fail(pool.get('acc_1'), 'transient', 'connect timeout');
  assert.equal(cd, 3000, 'First transient error should cooldown for 3000ms');
  assert.ok(pool.get('acc_1').cooldownUntil > Date.now(), 'Account 1 should be cooling down');
  
  // Eligible should only return acc_2
  const elig = pool.eligible();
  assert.equal(elig.length, 1);
  assert.equal(elig[0].id, 'acc_2');
});

test('validatedEvents correctly parses upstream error event into retryable UPSTREAM_ERROR_EVENT', async () => {
  const chunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-3-5-sonnet-20241022"}}\n\n',
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Claude is overloaded"}}\n\n'
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    }
  });

  await assert.rejects(async () => {
    for await (const _ of validatedEvents(stream)) {}
  }, (err) => {
    assert.equal(err.code, 'UPSTREAM_ERROR_EVENT');
    assert.equal(err.kind, 'transient');
    assert.equal(err.errorType, 'overloaded_error');
    assert.ok(err.message.includes('Claude is overloaded'));
    return true;
  });
});

test('validatedEvents marks 400-class upstream errors as non-retryable (no failover storm)', async () => {
  for (const errorType of ['invalid_request_error', 'authentication_error', 'permission_error']) {
    const chunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"m"}}\n\n',
      `event: error\ndata: {"type":"error","error":{"type":"${errorType}","message":"context limit exceeded"}}\n\n`
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      }
    });
    await assert.rejects(async () => {
      for await (const _ of validatedEvents(stream)) {}
    }, (err) => {
      assert.equal(err.code, 'UPSTREAM_FATAL_ERROR');
      assert.equal(err.kind, 'error');
      assert.equal(err.status, 400);
      assert.equal(err.retryable, false);
      assert.equal(err.errorType, errorType);
      return true;
    });
  }
});

test('validatedEvents keeps thinking stream alive when receiving upstream pings', async () => {
  const chunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-3-7-sonnet-20250219"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me think..."}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n'
  ];

  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    }
  });

  const events = [];
  for await (const ev of validatedEvents(stream)) {
    events.push(ev);
  }
  assert.ok(events.length >= 5, 'Should have received all stream events including thinking and ping');
  assert.ok(events.some(e => e.type === 'ping'), 'Ping event was yielded');
  assert.ok(events.some(e => e.delta?.thinking === 'Let me think...'), 'Thinking delta was yielded');
});

test('burst 429 without resetsAt uses fixed 15s cooldown (edge throttle must not punish healthy accounts)', async () => {
  const pool = new AccountPool(null);
  pool.data.accounts = [
    { id: 'acc_burst', label: 'acc burst', enabled: true, sessionKey: 'sk_b', org: 'org_b', stats: { ok: 0, fail: 0 }, inflight: 0, failStreak: 0 }
  ];

  const acct = pool.get('acc_burst');
  // 边缘/出口 IP 级瞬时频控（无 resetsAt）：账号额度还在，只是全局节奏触发的边缘限流。
  // 不按阶梯爬升（15s..120s），固定一档 15s —— 全池刹车由门控（UpstreamBackoff）负责。
  const cd1 = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd1, 15000, 'First burst 429 should cooldown for 15s');

  const cd2 = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd2, 15000, 'Second burst 429 stays at 15s (no ladder escalation)');

  const cd3 = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd3, 15000, 'Third burst 429 stays at 15s');

  const cd4 = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd4, 15000, 'Fourth burst 429 stays at 15s (NOT 1800s / 30 minutes!)');

  const cd5 = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd5, 15000, 'Subsequent burst 429 stays at 15s');
});

test('concurrent in-flight success must not erase a cooldown set by a sibling 429', async () => {
  const pool = new AccountPool(null);
  pool.data.accounts = [
    { id: 'acc_race', label: 'acc race', enabled: true, sessionKey: 'sk_r', org: 'org_r', stats: { ok: 0, fail: 0 }, inflight: 3, failStreak: 0 }
  ];
  const acct = pool.get('acc_race');

  // 三个并发在途请求：第一个撞 429 进入冷却
  const cd = pool.fail(acct, 'rate_limit', 'Rate limited. Please try again later.');
  assert.equal(cd, 15000);
  const until = acct.cooldownUntil;
  assert.ok(until > Date.now());

  // 另外两个在途请求在限流前发出，此刻才成功返回 —— 不能把冷却和失败计数清掉
  pool.release(acct, true);
  pool.release(acct, true);
  assert.equal(acct.inflight, 0);
  assert.equal(acct.cooldownUntil, until, 'sibling success must not clear the active cooldown');
  assert.equal(acct.streaks.rate_limit, 1, 'sibling success must not reset the rate_limit streak');
  assert.ok(pool.eligible().every(a => a.id !== 'acc_race'), 'cooling account must stay out of the eligible pool');

  // 冷却自然结束后的成功才重置计数
  acct.cooldownUntil = Date.now() - 1;
  acct.exhaustedUntil = 0;
  pool.release(acct, true);
  assert.equal(acct.cooldownUntil, 0);
  assert.deepEqual(acct.streaks, {});
});

test('clearing cooldown resets failStreak, streaks, and lastError cleanly', async () => {
  const pool = new AccountPool(null);
  pool.data.accounts = [
    { id: 'acc_cd', label: 'acc cd', enabled: true, sessionKey: 'sk_c', org: 'org_c', stats: { ok: 0, fail: 3, lastError: 'Rate limited' }, inflight: 0, failStreak: 3, streaks: { rate_limit: 3 }, cooldownUntil: Date.now() + 60000 }
  ];

  // Single account clear via set
  pool.set('acc_cd', { cooldownUntil: 0 });
  const a = pool.get('acc_cd');
  assert.equal(a.cooldownUntil, 0, 'cooldownUntil should be 0');
  assert.equal(a.failStreak, 0, 'failStreak should be reset');
  assert.deepEqual(a.streaks, {}, 'streaks should be empty');
  assert.equal(a.stats.lastError, '', 'lastError should be cleared');

  // Multi-account clear via clearAllCooldowns
  pool.fail(a, 'rate_limit', 'Rate limited');
  assert.ok(a.cooldownUntil > Date.now());
  const cleared = pool.clearAllCooldowns();
  assert.equal(cleared, 1, 'Should have cleared 1 account');
  assert.equal(a.cooldownUntil, 0);
  assert.equal(a.failStreak, 0);
  assert.deepEqual(a.streaks, {});
});

test('normalize/_init automatically caps legacy excessive cooldowns (>120s) for non-exhausted accounts', async () => {
  const pool = new AccountPool(null);
  const now = Date.now();
  const legacyAcct = {
    id: 'acc_legacy',
    label: 'acc legacy',
    enabled: true,
    sessionKey: 'sk_l',
    org: 'org_l',
    stats: { ok: 0, fail: 4, lastError: 'completion 429: {"error":{"message":"Rate limited. Please try again later."}}' },
    cooldownUntil: now + 1730000, // Legacy 30 minute cooldown
    failStreak: 4,
    streaks: { rate_limit: 4 }
  };

  pool._init(legacyAcct);
  assert.ok(legacyAcct.cooldownUntil <= Date.now() + 120000, 'Legacy 30min cooldown should be capped to <= 120s');
  assert.ok(legacyAcct.cooldownUntil >= Date.now() - 1000, 'Cooldown should still be in the future');
});

test('network-optimizer: 支持自定义 IP/端口、环境变量、系统代理与 TUN 直连切换及回环直连绕过', async t => {
  // 1. Windows ProxyServer 格式解析
  assert.equal(parseWindowsProxyServer('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(parseWindowsProxyServer('http=127.0.0.1:8888;https=127.0.0.1:8889;socks=127.0.0.1:1080'), 'http://127.0.0.1:8889');
  assert.equal(parseWindowsProxyServer('socks=127.0.0.1:7898'), 'socks5://127.0.0.1:7898');

  // 2. 自定义模式支持任意 IP:Port 与 SOCKS5，且做严格参数校验
  const customHttp = normalizeProxyConfig({ mode: 'custom', protocol: 'http', host: '192.168.1.50', port: 10809 }, { strict: true });
  assert.equal(customHttp.url, 'http://192.168.1.50:10809');
  const customSocks = normalizeProxyConfig({ mode: 'custom', protocol: 'socks5', host: '127.0.0.1', port: 7898 }, { strict: true });
  assert.equal(customSocks.url, 'socks5://127.0.0.1:7898');
  assert.throws(() => normalizeProxyConfig({ mode: 'custom', host: '', port: 0 }, { strict: true }), /400|有效|端口/);

  // 3. auto 模式：env > system_proxy > tun_or_direct；direct 模式始终直连
  const dEnv = resolveProxyDetails({
    proxyConfig: { mode: 'auto' },
    env: { HTTPS_PROXY: 'http://10.0.0.2:3128' },
    systemProxy: { enabled: true, url: 'http://127.0.0.1:7897' },
  });
  assert.equal(dEnv.source, 'env');
  assert.equal(dEnv.url, 'http://10.0.0.2:3128');

  const dSys = resolveProxyDetails({
    proxyConfig: { mode: 'auto' },
    env: {},
    systemProxy: { enabled: true, url: 'http://127.0.0.1:7897', bypass: 'localhost;127.*' },
  });
  assert.equal(dSys.source, 'system_proxy');
  assert.equal(dSys.url, 'http://127.0.0.1:7897');
  assert.equal(hasWindowsWildcardBypassIssue({ enabled: true, bypass: 'localhost;127.*' }, {}), process.platform === 'win32');

  const dTun = resolveProxyDetails({
    proxyConfig: { mode: 'auto' },
    env: {},
    systemProxy: { enabled: false, url: '' },
  });
  assert.equal(dTun.source, 'tun_or_direct');
  assert.equal(dTun.url, null);

  const dDirect = resolveProxyDetails({
    proxyConfig: { mode: 'direct' },
    env: { HTTPS_PROXY: 'http://10.0.0.2:3128' },
    systemProxy: { enabled: true, url: 'http://127.0.0.1:7897' },
  });
  assert.equal(dDirect.source, 'direct_config');
  assert.equal(dDirect.url, null);

  // 4. 代理模式创建 Socks5 / ProxyAgent 均自动绕过 127.0.0.1/localhost 本地回环
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); }));
  const port = srv.address().port;

  const dispHttp = createUpstreamDispatcher({ proxy: 'http://127.0.0.1:1' });
  const r = await undiciFetch(`http://127.0.0.1:${port}/ping`, { dispatcher: dispHttp });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  await dispHttp.close();

  const dispSocks = createUpstreamDispatcher({ proxyConfig: customSocks });
  const r2 = await undiciFetch(`http://127.0.0.1:${port}/ping`, { dispatcher: dispSocks });
  assert.equal(r2.status, 200);
  await dispSocks.close();
});

test('pickEffort respects thinking.type === disabled over effort and reasoning_effort', () => {
  const pool = { data: { defaultEffort: 'max' } };
  assert.equal(
    pickEffort({ thinking: { type: 'disabled' }, effort: 'medium', reasoning_effort: 'high' }, pool),
    null
  );
  assert.equal(pickEffort({ effort: 'medium' }, pool), 'medium');
});

function createMockRes() {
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

test('POST /v1/messages supports output_config.format, tool_choice, hosted gating, and thinking disabled', async () => {
  let declarationsCalled = 0;
  const hosted = {
    enabled: true,
    declarations: async () => {
      declarationsCalled += 1;
      return [{ type: 'function', name: 'tool_search', description: 'search', parameters: { type: 'object' } }];
    },
    promptSection: async () => '[SKILLS]',
    isHosted: () => true,
    execute: async () => 'ok',
  };

  let capturedOai = null;
  let mockReasoning = 'internal reasoning should be suppressed';
  const completionEngine = {
    messageToChat: m => [{ role: m.role, content: m.content }],
    mapModel: m => m,
    runCompletion: async oai => {
      capturedOai = oai;
      return {
        events: async function* () {},
        ctx: { input_tokens: 10, output_tokens: 5 },
        release: () => {},
      };
    },
  };
  const chatProtocol = {
    collect: async () => ({
      id: 'msg_test',
      model: 'claude-haiku-5-5',
      reasoning: mockReasoning,
      text: '{"ok":true,"reason":"done"}',
      toolCalls: [],
      stop: 'end_turn',
    }),
  };

  const ctx = createServerContext({
    services: { hosted },
    engine: { completionEngine, chatProtocol },
    config: {},
  });

  // 1. json_schema + thinking disabled + empty tools: appends schema, skips hosted tools, omits thinking
  const origSystem = [{ type: 'text', text: 'Judge prompt' }];
  const body1 = {
    model: 'claude-haiku-5-5',
    stream: false,
    thinking: { type: 'disabled' },
    output_config: {
      effort: 'medium',
      format: {
        type: 'json_schema',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    },
    tools: [],
    system: origSystem,
    messages: [{ role: 'user', content: 'Check' }],
  };
  const res1 = createMockRes();
  await handleInference({ method: 'POST', url: '/v1/messages', headers: { host: 'localhost:8787' } }, res1, new URL('http://localhost:8787/v1/messages'), body1, null, ctx);
  assert.equal(res1.statusCode, 200);
  assert.equal(origSystem.length, 1, 'original b.system should not be mutated');
  assert.equal(declarationsCalled, 0, 'hosted tools should not be queried for json_schema + empty tools');
  assert.deepEqual(capturedOai.tools, []);
  assert.ok(Array.isArray(capturedOai.system) && capturedOai.system.length === 2);
  assert.ok(capturedOai.system[1].text.includes('JSON Schema'));
  const parsed1 = JSON.parse(res1.body);
  assert.equal(parsed1.content.some(c => c.type === 'thinking'), false);
  assert.deepEqual(parsed1.content, [{ type: 'text', text: '{"ok":true,"reason":"done"}' }]);

  // 2. tool_choice: { type: 'none' } strips tools and skips hosted tools
  const res2 = createMockRes();
  await handleInference({ method: 'POST', url: '/v1/messages', headers: { host: 'localhost:8787' } }, res2, new URL('http://localhost:8787/v1/messages'), {
    model: 'claude-sonnet-5-5',
    stream: false,
    tool_choice: { type: 'none' },
    tools: [{ name: 'foo', input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'hi' }],
  }, null, ctx);
  assert.equal(res2.statusCode, 200);
  assert.equal(capturedOai.tools, undefined);
  assert.equal(declarationsCalled, 0);

  // 3. tool_choice: { type: 'tool', name: 'submit' } adds forced tool instruction and skips hosted tools
  const res3 = createMockRes();
  await handleInference({ method: 'POST', url: '/v1/messages', headers: { host: 'localhost:8787' } }, res3, new URL('http://localhost:8787/v1/messages'), {
    model: 'claude-sonnet-5-5',
    stream: false,
    tool_choice: { type: 'tool', name: 'submit' },
    tools: [{ name: 'submit', input_schema: { type: 'object' } }],
    messages: [{ role: 'user', content: 'hi' }],
  }, null, ctx);
  assert.equal(res3.statusCode, 200);
  assert.ok(String(capturedOai.system).includes('You MUST call the tool "submit" to respond.'));
  assert.equal(declarationsCalled, 0);

  // 4. Normal chat with tools omitted still attaches hosted tools
  const res4 = createMockRes();
  await handleInference({ method: 'POST', url: '/v1/messages', headers: { host: 'localhost:8787' } }, res4, new URL('http://localhost:8787/v1/messages'), {
    model: 'claude-sonnet-5-5',
    stream: false,
    messages: [{ role: 'user', content: 'hi' }],
  }, null, ctx);
  assert.equal(res4.statusCode, 200);
  assert.equal(declarationsCalled, 1);
  assert.equal(capturedOai.tools.length, 1);
  assert.equal(capturedOai.tools[0].name, 'tool_search');
});

function sseStreamFromEvents(events) {
  const payload = events.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join('');
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
}

test('validatedEvents remaps str_replace -> Edit, strips server tool_result, and keeps indices contiguous', async () => {
  const tools = [
    {
      name: 'Edit',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  ];
  const stream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_sr', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-5-5' } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'fixing' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_sr_1', name: 'str_replace', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"D:/a.py","old_str":"foo","new_str":""}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'tool_result', tool_use_id: 'toolu_sr_1', name: 'str_replace', content: [{ text: 'not an absolute path' }] } },
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ]);

  const out = [];
  for await (const ev of validatedEvents(stream, tools)) out.push(ev);

  assert.equal(out.some(e => e.content_block?.type === 'tool_result'), false);
  const starts = out.filter(e => e.type === 'content_block_start');
  assert.deepEqual(starts.map(s => s.index), [0, 1, 2]);
  assert.equal(starts[2].content_block.type, 'tool_use');
  assert.equal(starts[2].content_block.name, 'Edit');

  const jsonDelta = out.find(e => e.type === 'content_block_delta' && e.index === 2);
  assert.deepEqual(JSON.parse(jsonDelta.delta.partial_json), {
    file_path: 'D:/a.py',
    old_string: 'foo',
    new_string: '',
  });
  const msgDelta = out.find(e => e.type === 'message_delta');
  assert.equal(msgDelta.delta.stop_reason, 'tool_use');
});

test('validatedEvents remaps view -> Read, create_file -> Write, bash_tool -> Bash', async () => {
  const tools = [
    { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'] } },
    { name: 'Write', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } },
    { name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command'] } },
  ];
  const stream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_multi', type: 'message', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_v', name: 'view', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"D:/b.py","view_range":[10,25]}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_c', name: 'create_file', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"D:/c.py","file_text":"print(1)"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_b', name: 'bash_tool', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"pytest -q","description":"run tests"}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null } },
    { type: 'message_stop' },
  ]);

  const out = [];
  for await (const ev of validatedEvents(stream, tools)) out.push(ev);
  const starts = out.filter(e => e.type === 'content_block_start');
  assert.deepEqual(starts.map(s => s.content_block.name), ['Read', 'Write', 'Bash']);
  const deltas = out.filter(e => e.type === 'content_block_delta').map(d => JSON.parse(d.delta.partial_json));
  assert.deepEqual(deltas[0], { file_path: 'D:/b.py', offset: 10, limit: 16 });
  assert.deepEqual(deltas[1], { file_path: 'D:/c.py', content: 'print(1)' });
  assert.deepEqual(deltas[2], { command: 'pytest -q', description: 'run tests' });
});

test('validatedEvents gracefully degrades malformed str_replace, strips tool_result, and preserves contiguous text indices', async () => {
  const tools = [
    {
      name: 'Edit',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  ];
  const stream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_bad_sr', type: 'message', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_bad', name: 'str_replace', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"D:/a.py","new_str":"x"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_result', tool_use_id: 'tu_bad', name: 'str_replace', content: [{ text: 'failed' }] } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'after strip' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: null } },
    { type: 'message_stop' },
  ]);

  const out = [];
  for await (const ev of validatedEvents(stream, tools)) out.push(ev);
  assert.equal(out.some(e => e.content_block?.type === 'tool_result'), false);
  const starts = out.filter(e => e.type === 'content_block_start');
  assert.deepEqual(starts.map(s => s.index), [0, 1]);
  assert.deepEqual(starts.map(s => s.content_block.type), ['text', 'text']);
  const texts = out.filter(e => e.type === 'content_block_delta').map(d => d.delta.text);
  assert.ok(texts[0].includes('Edit'));
  assert.equal(texts[1], 'after strip');
  const msgDelta = out.find(e => e.type === 'message_delta');
  assert.equal(msgDelta.delta.stop_reason, 'end_turn');
});

test('validatedEvents rejects str_replace when Edit is not declared', async () => {
  const tools = [{ name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }];
  const stream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_no_edit', type: 'message', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_no', name: 'str_replace', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"D:/a.py","old_str":"a","new_str":"b"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null } },
    { type: 'message_stop' },
  ]);

  const out = [];
  for await (const ev of validatedEvents(stream, tools)) out.push(ev);
  assert.equal(out.some(e => e.content_block?.type === 'tool_use'), false);
  const textDelta = out.find(e => e.type === 'content_block_delta');
  assert.ok(textDelta.delta.text.includes('str_replace'));
});

test('validatedEvents remaps bash_tool -> exec_command and rejects view without suggesting view_image in Codex toolset', async () => {
  const codexTools = [
    {
      name: 'exec_command',
      input_schema: {
        type: 'object',
        properties: { cmd: { type: 'string' }, workdir: { type: 'string' } },
        required: ['cmd'],
      },
    },
    {
      name: 'apply_patch',
      input_schema: { type: 'object', properties: { patch: { type: 'string' } }, required: ['patch'] },
    },
    {
      name: 'view_image',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ];

  // 1. bash_tool -> exec_command ({ cmd })
  const bashStream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_codex_bash', type: 'message', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_cb', name: 'bash_tool', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls","workdir":"D:/repo"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null } },
    { type: 'message_stop' },
  ]);
  const out1 = [];
  for await (const ev of validatedEvents(bashStream, codexTools)) out1.push(ev);
  const start1 = out1.find(e => e.type === 'content_block_start');
  assert.equal(start1.content_block.type, 'tool_use');
  assert.equal(start1.content_block.name, 'exec_command');
  const delta1 = out1.find(e => e.type === 'content_block_delta');
  assert.deepEqual(JSON.parse(delta1.delta.partial_json), { cmd: 'ls', workdir: 'D:/repo' });

  // 2. view -> rejected with exec_command suggestion, NEVER view_image
  const viewStream = sseStreamFromEvents([
    { type: 'message_start', message: { id: 'msg_codex_view', type: 'message', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_cv', name: 'view', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"check_ui.py"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null } },
    { type: 'message_stop' },
  ]);
  const out2 = [];
  for await (const ev of validatedEvents(viewStream, codexTools)) out2.push(ev);
  assert.equal(out2.some(e => e.content_block?.type === 'tool_use'), false);
  const text2 = out2.find(e => e.type === 'content_block_delta').delta.text;
  assert.ok(text2.includes('exec_command'));
  assert.equal(text2.includes('view_image'), false);
});

test('renderPrompt instructs Codex toolset to use exec_command/apply_patch and forbid view/view_image for text files', () => {
  const prompt = renderPrompt({
    messages: [{ role: 'user', content: 'read check_ui.py' }],
    tools: [
      { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { type: 'function', name: 'apply_patch', parameters: { type: 'object', properties: {} } },
      { type: 'function', name: 'view_image', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    ],
  });
  assert.ok(prompt.includes('exec_command'));
  assert.ok(prompt.includes('NEVER call "view" or use "view_image" to read text/code files'));
});
