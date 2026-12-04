import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { AccountPool } from '../src/accounts.mjs';
import { createCompletionEngine, completionErrorStatus } from '../src/completion-engine.mjs';
import { createServerContext, handleInference } from '../src/gateway-routes.mjs';
import { getSharedDispatcher, resetSharedDispatcher } from '../src/network-optimizer.mjs';
import { responsesToChat, sendResponsesResult } from '../src/responses-api.mjs';
import { validatedEvents } from '../src/upstream-events.mjs';

const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'test-model', usage: { input_tokens: 1, output_tokens: 0 } } };
const stop = { type: 'message_stop' };
const stopBlock = index => ({ type: 'content_block_stop', index });
const finish = (reason = 'end_turn') => ({ type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } });
const textBlock = (index, text) => [
  { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
  stopBlock(index),
];
const sse = ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;

function upstreamBody(events, { tail = '', reset = false } = {}) {
  const chunk = Buffer.from(events.map(sse).join('') + tail);
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(chunk);
      } else if (reset) {
        controller.error(Object.assign(new Error('test socket reset'), { code: 'ECONNRESET' }));
      } else {
        controller.close();
      }
    },
  }, { highWaterMark: 0 });
}

async function collect(iter, events = []) {
  for await (const event of iter) events.push(event);
  return events;
}

test('closed content and a partial terminal frame do not prove upstream completion', async () => {
  const text = textBlock(0, 'partial turn');
  for (const [prefix, options, partialFrame] of [
    [[start], {}, false],
    [[start, ...text.slice(0, 2)], {}, false],
    [[start, ...text], {}, false],
    [[start, ...text], { reset: true }, false],
    [[start, ...text, finish()], { tail: 'event: message_stop\ndata: {', reset: true }, true],
    [[start, ...text, finish()], { tail: 'event: message_stop\ndata: {' }, true],
  ]) {
    const received = [];
    await assert.rejects(collect(validatedEvents(upstreamBody(prefix, options)), received), err => {
      assert.equal(err.code, 'UPSTREAM_TRANSPORT_INTERRUPTED');
      assert.equal(!!err.partialFrame, partialFrame);
      if (options.reset) assert.equal(err.transportCause, 'ECONNRESET');
      return true;
    });
    assert.equal(received.some(e => e.type === 'message_stop'), false);
  }
});

test('a terminal delta can recover the missing message_stop, but cannot hide a fatal event', async () => {
  const prefix = [start, ...textBlock(0, 'complete text'), finish('max_tokens')];
  for (const reset of [false, true]) {
    const events = await collect(validatedEvents(upstreamBody(prefix, { reset })));
    assert.deepEqual(events.slice(-2), [finish('max_tokens'), stop]);
  }
  const err = { type: 'error', error: { type: 'invalid_request_error', message: 'explicit upstream failure' } };
  const received = [];
  await assert.rejects(collect(validatedEvents(upstreamBody([...prefix, err])), received), { code: 'UPSTREAM_FATAL_ERROR' });
  assert.equal(received.some(e => e.type === 'message_stop'), false);
});

getSharedDispatcher({ forceDirect: true });
test.after(() => resetSharedDispatcher());

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function harness(t, script, maxFailover = 3, withStats = true) {
  const counts = { completions: 0 };
  const upstream = await listen(t, (req, res) => {
    req.resume();
    if (!req.url.endsWith('/completion')) {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    const reply = script[counts.completions++] || { events: [start, ...textBlock(0, 'unexpected extra attempt'), finish(), stop] };
    res.writeHead(reply.status || 200, { 'content-type': reply.status ? 'application/json' : 'text/event-stream' });
    res.end(reply.status ? '{"error":{"type":"overloaded_error","message":"test overload"}}' : reply.events.map(sse).join(''));
  });
  const pool = new AccountPool(null);
  pool.data.maxFailover = maxFailover;
  pool.data.accounts = Array.from({ length: 5 }, (_, id) => ({
    id: `test-${id}`, label: `local fixture ${id}`, enabled: true, sessionKey: 'fixture-only', org: `test-${id}`,
    base: upstream, stats: { ok: 0, fail: 0 }, inflight: 0, failStreak: 0,
  }));
  const ctx = withStats ? {} : null;
  const context = createServerContext({ engine: {
    completionEngine: createCompletionEngine({ pool }), responseAdapter: { responsesToChat, sendResponsesResult },
  } });
  const gateway = await listen(t, (req, res) => {
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableFinished) gone.abort(); });
    handleInference(req, res, new URL(req.url, 'http://127.0.0.1'), null, ctx, context, gone).catch(err => {
      if (!res.headersSent) res.writeHead(completionErrorStatus(err));
      res.end(err.message);
    });
  });
  return { gateway, counts, ctx, pool };
}

const prompt = 'test prompt';
const routes = [
  { path: '/v1/messages', body: { messages: [{ role: 'user', content: prompt }] }, complete: 'message_stop', failed: 'error',
    output: events => events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('') },
  { path: '/v1/responses', body: { input: prompt }, complete: 'response.completed', failed: 'response.failed',
    output: events => events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join('') },
];

async function requestStream(gateway, route, extra = {}) {
  const response = await fetch(gateway + route.path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-5-5', stream: true, ...route.body, ...extra }),
    signal: AbortSignal.timeout(6000),
  });
  const payload = await response.text();
  assert.equal(response.status, 200, payload);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  return payload.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
}

const incompleteThinking = [
  start,
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'discarded first draft' } },
  stopBlock(0),
];
const successful = [start, ...textBlock(0, 'recovered response'), finish(), stop];

for (const route of routes) {
  test(`${route.path}: recover before visible output without duplicating a turn`, async t => {
    const { gateway, counts, ctx, pool } = await harness(t, [{ status: 503 }, { events: incompleteThinking }, { events: successful }], 2);
    const events = await requestStream(gateway, route);
    assert.equal(counts.completions, 3);
    assert.equal(ctx.attempts, 3);
    assert.equal(route.output(events), 'recovered response');
    assert.equal(events.at(-1).type, route.complete);
    assert.equal(events.filter(e => e.type === route.complete).length, 1);
    assert.equal(events.some(e => e.type === route.failed), false);
    assert.doesNotMatch(JSON.stringify(events), /discarded first draft/);
    assert.ok(pool.accounts().every(account => account.inflight === 0));
  });

  test(`${route.path}: HTTP failover and stream replay share one attempt cap`, async t => {
    const { gateway, counts, pool } = await harness(t, [{ status: 503 }, { events: incompleteThinking }, { events: successful }], 1, false);
    const events = await requestStream(gateway, route);
    assert.equal(counts.completions, 2);
    assert.equal(route.output(events), '');
    assert.equal(events.at(-1).type, route.failed);
    assert.equal(events.some(e => e.type === route.complete), false);
    assert.match(JSON.stringify(events.at(-1)), /transport interrupted/);
    assert.ok(pool.accounts().every(account => account.inflight === 0));
  });

  test(`${route.path}: no replay or successful end after visible output is truncated`, async t => {
    const partial = 'A visible fragment, not a fully completed turn.';
    const { gateway, counts, ctx } = await harness(t, [{ events: [start, ...textBlock(0, partial)] }, { events: successful }]);
    const events = await requestStream(gateway, route);
    assert.equal(counts.completions, 1);
    assert.equal(ctx.attempts, 1);
    assert.equal(ctx.status, 502);
    assert.ok(route.output(events).length > 0);
    assert.ok(partial.startsWith(route.output(events)));
    assert.equal(events.at(-1).type, route.failed);
    assert.equal(events.some(e => e.type === route.complete), false);
  });
}

test('/v1/messages: buffered text stays in order across native text and tool blocks', async t => {
  const tools = [{ name: 'lookup', description: 'fixture', input_schema: { type: 'object', properties: {} } }];
  const events = [start, ...textBlock(0, 'first'), ...textBlock(1, 'second'),
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } },
    stopBlock(2), finish('tool_use')]; // The explicit terminal delta survives the missing marker.
  const { gateway } = await harness(t, [{ events }]);
  const result = await requestStream(gateway, routes[0], { tools });
  assert.deepEqual(result.filter(e => e.index != null).map(e => [e.type, e.index]), [0, 1, 2].flatMap(index => [
    ['content_block_start', index], ['content_block_delta', index], ['content_block_stop', index],
  ]));
  assert.equal(routes[0].output(result), 'firstsecond');
  assert.equal(result.at(-2).delta.stop_reason, 'tool_use');
  assert.equal(result.at(-1).type, 'message_stop');
});
