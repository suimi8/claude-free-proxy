/**
 * test_mcp_tools.mjs —— MCP Streamable HTTP 客户端（src/mcp-tools.mjs）测试
 *
 * 用 http.createServer 起一个本地假 MCP 服务（随机端口），覆盖：
 *   1. initialize -> notifications/initialized -> tools/list 握手顺序、请求头、会话头回传
 *   2. declarations 名称规则 mcp__<label>__<tool>（label 带连字符）
 *   3. SSE（text/event-stream）形式的响应解析，且跳过 id 不匹配的通知
 *   4. tools/call 文本拼接、JSON 兜底截断、isError 前缀
 *   5. listTools 缓存命中与过期后重新拉取
 *   6. 服务器不可达时 declarations() 返回 [] 且不抛异常
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMcpToolHost } from '../src/mcp-tools.mjs';

/**
 * 以普通 JSON 形式响应
 * @param {import('node:http').ServerResponse} res
 * @param {object} payload
 * @param {string} [sessionId]
 */
function sendJson(res, payload, sessionId) {
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(200, headers);
  res.end(JSON.stringify(payload));
}

/**
 * 以 SSE 形式响应：先发一条 id 不匹配的通知，再发真正的结果
 * @param {import('node:http').ServerResponse} res
 * @param {object} payload
 * @param {string} [sessionId]
 */
function sendSse(res, payload, sessionId) {
  const headers = {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(200, headers);
  res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}\n\n`);
  res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
  res.end();
}

/**
 * 启动假 MCP Streamable HTTP 服务
 * @param {{ tools?: Array, mode?: 'json'|'sse', onCall?: (params: object) => object }} [options]
 * @returns {Promise<{ url: string, record: object, dispose: () => Promise<void> }>}
 */
async function startFakeMcp(options = {}) {
  const mode = options.mode === 'sse' ? 'sse' : 'json';
  const record = {
    methods: [],        // 收到的 JSON-RPC 方法序列
    requests: [],       // 完整请求记录（含 headers/body）
    toolsListCalls: 0,  // tools/list 次数（缓存断言用）
    callParams: [],     // tools/call 参数
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      if (body.method) record.methods.push(body.method);
      record.requests.push({ method: body.method, headers: req.headers, body });

      const respond = (payload, sessionId) => {
        if (mode === 'sse') sendSse(res, payload, sessionId);
        else sendJson(res, payload, sessionId);
      };

      if (body.method === 'initialize') {
        respond(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-mcp', version: '0.0.1' },
            },
          },
          'session-abc',
        );
        return;
      }

      // 通知（notifications/initialized 等）：无 id，返回 202 空体
      if (!('id' in body) || body.id == null) {
        res.writeHead(202).end();
        return;
      }

      if (body.method === 'tools/list') {
        record.toolsListCalls += 1;
        respond({ jsonrpc: '2.0', id: body.id, result: { tools: options.tools || [] } });
        return;
      }

      if (body.method === 'tools/call') {
        const params = body.params || {};
        record.callParams.push(params);
        const outcome = options.onCall ? options.onCall(params) : { content: [{ type: 'text', text: 'ok' }] };
        if (outcome && outcome.error) {
          respond({ jsonrpc: '2.0', id: body.id, error: outcome.error });
          return;
        }
        respond({ jsonrpc: '2.0', id: body.id, result: outcome });
        return;
      }

      respond({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `未实现的方法 ${body.method}` } });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    record,
    async dispose() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('握手顺序、请求头、会话头与 declarations 名称规则（label 带连字符）', async () => {
  const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] };
  const fake = await startFakeMcp({
    tools: [
      { name: 'echo', description: '回显输入', inputSchema: schema },
      { name: 'no_schema', description: '缺 inputSchema 的工具' },
    ],
  });
  const host = createMcpToolHost({ servers: [{ label: 'fake-mcp', url: fake.url }] });

  try {
    const list = await host.listTools();
    assert.equal(list.length, 2);
    assert.deepEqual(list[0], { server: 'fake-mcp', name: 'echo', description: '回显输入', inputSchema: schema });
    // inputSchema 缺失时降级为空对象 schema
    assert.deepEqual(list[1].inputSchema, { type: 'object', properties: {} });

    const decls = await host.declarations();
    // 命中缓存，不会再发 tools/list
    assert.deepEqual(decls.map((item) => item.name), ['mcp__fake_mcp__echo', 'mcp__fake_mcp__no_schema']);
    assert.equal(decls[0].type, 'function');
    assert.deepEqual(decls[0].parameters, schema);
    assert.equal(decls[0].description, '回显输入');

    // 握手顺序：initialize -> notifications/initialized -> tools/list
    assert.deepEqual(fake.record.methods.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/list']);

    const initReq = fake.record.requests.find((item) => item.method === 'initialize');
    assert.equal(initReq.body.jsonrpc, '2.0');
    assert.deepEqual(initReq.body.params, {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'claude-free-proxy', version: '1.0' },
    });
    // 必备请求头
    assert.equal(initReq.headers['content-type'], 'application/json');
    assert.equal(initReq.headers.accept, 'application/json, text/event-stream');
    assert.equal(initReq.headers['mcp-session-id'], undefined);

    // initialized 是通知，不能带 id
    const initializedReq = fake.record.requests.find((item) => item.method === 'notifications/initialized');
    assert.ok(initializedReq, '应当发送 notifications/initialized');
    assert.equal('id' in initializedReq.body, false);

    // 会话头在后续请求中回传
    const toolsListReq = fake.record.requests.find((item) => item.method === 'tools/list');
    assert.equal(toolsListReq.headers['mcp-session-id'], 'session-abc');

    // has / resolve 基于缓存
    assert.equal(host.has('mcp__fake_mcp__echo'), true);
    assert.deepEqual(host.resolve('mcp__fake_mcp__echo'), { server: 'fake-mcp', tool: 'echo' });
    assert.equal(host.has('mcp__fake_mcp__missing'), false);
    assert.equal(host.resolve('mcp__other__echo'), null);
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('SSE（text/event-stream）响应可以被正确解析', async () => {
  const fake = await startFakeMcp({
    mode: 'sse',
    tools: [{ name: 'sse_tool', description: 'SSE 工具', inputSchema: { type: 'object', properties: {} } }],
    onCall: () => ({ content: [{ type: 'text', text: '来自 SSE 的结果' }] }),
  });
  const host = createMcpToolHost({ servers: [{ label: 'sse-server', url: fake.url }] });

  try {
    const list = await host.listTools();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'sse_tool');
    assert.equal(list[0].server, 'sse-server');

    const decls = await host.declarations();
    assert.equal(decls[0].name, 'mcp__sse_server__sse_tool');

    // 握手与调用同样走 SSE 流
    assert.equal(await host.callTool('sse-server', 'sse_tool', { a: 1 }), '来自 SSE 的结果');
    assert.deepEqual(fake.record.callParams, [{ name: 'sse_tool', arguments: { a: 1 } }]);
    assert.deepEqual(fake.record.methods.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/list']);
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('tools/call 文本拼接、无文本时的 JSON 兜底与 isError 前缀', async () => {
  const fake = await startFakeMcp({
    tools: [
      { name: 'multi', description: '多段文本' },
      { name: 'fail', description: '执行失败' },
      { name: 'empty', description: '无文本内容' },
      { name: 'huge', description: '超大内容' },
    ],
    onCall: (params) => {
      if (params.name === 'multi') {
        return {
          content: [
            { type: 'text', text: '第一段' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            { type: 'text', text: '第二段' },
          ],
        };
      }
      if (params.name === 'fail') {
        return { isError: true, content: [{ type: 'text', text: '工具执行失败' }] };
      }
      if (params.name === 'huge') {
        return { content: [], blob: 'x'.repeat(25000) };
      }
      return { content: [] };
    },
  });
  const host = createMcpToolHost({ servers: [{ label: 'call-srv', url: fake.url }] });

  try {
    // 所有 type==='text' 的 text 按顺序拼接
    assert.equal(await host.callTool('call-srv', 'multi', { x: 1 }), '第一段第二段');
    // isError 为 true：返回 "ERROR: ..." 而不抛异常
    await assert.doesNotReject(host.callTool('call-srv', 'fail', {}));
    assert.equal(await host.callTool('call-srv', 'fail', {}), 'ERROR: 工具执行失败');
    // 无文本时退回 JSON.stringify(result)
    assert.equal(await host.callTool('call-srv', 'empty', {}), JSON.stringify({ content: [] }));
    // 超过 20000 字符的部分被截断
    const huge = await host.callTool('call-srv', 'huge', {});
    assert.equal(huge.length, 20000);
    // arguments 原样透传
    assert.deepEqual(fake.record.callParams.at(-1), { name: 'huge', arguments: {} });
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('JSON-RPC error 会抛出带 server/method 信息的异常', async () => {
  const fake = await startFakeMcp({
    tools: [{ name: 'boom', description: '总是报错' }],
    onCall: () => ({ error: { code: -32000, message: '工具炸了' } }),
  });
  const host = createMcpToolHost({ servers: [{ label: 'err-srv', url: fake.url }] });

  try {
    await assert.rejects(host.callTool('err-srv', 'boom', {}), (err) => {
      assert.match(err.message, /err-srv/);
      assert.match(err.message, /tools\/call/);
      assert.match(err.message, /工具炸了/);
      assert.equal(err.server, 'err-srv');
      assert.equal(err.method, 'tools/call');
      return true;
    });
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('listTools 结果缓存命中与过期后重新拉取', async () => {
  const fake = await startFakeMcp({
    tools: [{ name: 'cached', description: '缓存工具', inputSchema: { type: 'object', properties: {} } }],
  });
  const host = createMcpToolHost({ servers: [{ label: 'cache-srv', url: fake.url }], cacheTtlMs: 60_000 });

  try {
    const first = await host.listTools();
    const second = await host.listTools();
    await host.declarations();
    assert.deepEqual(first, second);
    // 缓存命中：三次读取只触发一次 tools/list
    assert.equal(fake.record.toolsListCalls, 1);
    assert.equal(fake.record.methods.filter((item) => item === 'tools/list').length, 1);
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('缓存过期后会重新拉取 tools/list', async () => {
  const fake = await startFakeMcp({ tools: [{ name: 'ttl_tool', description: '短 TTL' }] });
  const host = createMcpToolHost({ servers: [{ label: 'ttl-srv', url: fake.url }], cacheTtlMs: 40 });

  try {
    await host.listTools();
    await new Promise((resolve) => setTimeout(resolve, 90));
    await host.listTools();
    assert.equal(fake.record.toolsListCalls, 2);
  } finally {
    host.close();
    await fake.dispose();
  }
});

test('服务器不可达时 declarations() 返回 [] 且不抛异常、只告警一次', async () => {
  // 先占一个随机端口再释放，得到一个必然连不上的地址
  const probe = http.createServer((req, res) => res.end());
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warns.push(args.map((item) => String(item)).join(' '));
  };

  const host = createMcpToolHost({
    servers: [{ label: 'ghost-srv', url: `http://127.0.0.1:${port}/mcp` }],
    timeoutMs: 500,
  });

  try {
    await assert.doesNotReject(host.declarations());
    assert.deepEqual(await host.declarations(), []);
    assert.equal(warns.length, 1, '失败告警只应出现一次');
    assert.match(warns[0], /ghost-srv/);

    assert.deepEqual(await host.listTools(), []);
    assert.equal(warns.length, 1, '重复调用不应重复告警');
    assert.equal(host.has('mcp__ghost_srv__anything'), false);
    assert.equal(host.resolve('mcp__ghost_srv__anything'), null);
  } finally {
    console.warn = originalWarn;
    host.close();
  }
});
