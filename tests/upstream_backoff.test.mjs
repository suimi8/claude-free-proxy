import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountPool } from '../src/accounts.mjs';
import { createCompletionEngine } from '../src/completion-engine.mjs';
import { createServerContext, dispatchRequest } from '../src/gateway-routes.mjs';
import { getSharedDispatcher, resetSharedDispatcher } from '../src/network-optimizer.mjs';
import { responsesToChat, sendResponsesResult } from '../src/responses-api.mjs';
import { parseRetryAfter, retryAfterSeconds, UpstreamBackoff, upstreamBackoffFile, upstreamBackoffFor } from '../src/upstream-backoff.mjs';

const now = Date.UTC(2026, 11, 3, 5);
const generic = { type: 'rate_limit_error', message: 'Rate limited. Please try again later.' };
const start = { type: 'message_start', message: { id: 'msg_mock', role: 'assistant', content: [] } };
const text = [
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ready' } },
  { type: 'content_block_stop', index: 0 },
];
const finished = [start, ...text,
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
];

getSharedDispatcher({ forceDirect: true });
test.after(() => resetSharedDispatcher());

// 本文件验证的是上游退避门控（gate）自身的语义，基线沿用「429 直接上报客户端」的旧行为；
// 429 自动换号（默认开启）的端到端行为在文件末尾的独立用例中单独开启验证。
process.env.FAILOVER_ON_429 = '0';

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

async function until(predicate) {
  const end = performance.now() + 2500;
  while (!predicate() && performance.now() < end) await delay(10);
  assert.ok(predicate(), 'expected state transition');
}

async function harness(t, { completions = [], creates = [], accounts = 3, probeQuota, waitMs = 2000 } = {}) {
  const counts = { creates: 0, completions: 0 };
  const upstream = await listen(t, async (req, res) => {
    req.resume();
    const completion = req.url.endsWith('/completion');
    const reply = (completion ? completions[counts.completions++] : creates[counts.creates++]) || {};
    await reply.beforeReply?.();
    const status = reply.status ?? (completion ? 200 : 201);
    const streaming = status === 200 && completion;
    res.writeHead(status, { 'content-type': streaming ? 'text/event-stream' : 'application/json', ...reply.headers });
    res.end(streaming ? (reply.events || finished).map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
      : JSON.stringify(reply.error ? { error: reply.error } : {}));
  });
  const pool = new AccountPool(null);
  pool.data.waitTimeoutMs = waitMs;
  pool.data.perAccountConcurrency = 1;
  pool.data.accounts = Array.from({ length: accounts }, (_, i) => ({
    id: `test-${i}`, label: `local fixture ${i}`, enabled: true, sessionKey: 'fixture-only', org: `test-${i}`,
    base: upstream, stats: { ok: 0, fail: 0 }, inflight: 0, failStreak: 0,
  }));
  t.after(() => {
    for (const event of ['beforeExit', 'SIGINT', 'SIGTERM']) process.off(event, pool._exitHandler);
  });
  const usage = [];
  const engine = createCompletionEngine({ pool, usage: { record: entry => usage.push({ ...entry }) } });
  const context = createServerContext({
    services: { pool, accounts: { probeQuota }, auth: { getReqIp: req => req.socket.remoteAddress } },
    config: { publicSettings: () => ({}) },
    engine: { completionEngine: engine, responseAdapter: { responsesToChat, sendResponsesResult } },
  });
  const gateway = await listen(t, (req, res) => {
    dispatchRequest(req, res, context).catch(error => res.destroy(error));
  });
  async function send(api = 'messages', signal = AbortSignal.timeout(6000)) {
    const body = api === 'responses' ? { input: 'fixture' } : { messages: [{ role: 'user', content: 'fixture' }] };
    const response = await fetch(`${gateway}/v1/${api}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', stream: true, ...body }),
      signal,
    });
    const data = await response.text();
    return { data, status: response.status, retry: response.headers.get('retry-after') };
  }
  async function get(path, method = 'GET', expectedStatus = 200) {
    const response = await fetch(gateway + path, { method, signal: AbortSignal.timeout(6000) });
    const body = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(body));
    return body;
  }
  async function expectAvailability(state, count, localCount, retryAt = null) {
    const [list, health, config] = await Promise.all([get('/v1/accounts'), get('/healthz'), get('/v1/pool')]);
    for (const summary of [list, health.pool, config]) {
      assert.equal(summary.eligible_now, count);
      assert.equal(summary.valid_pool, count);
      assert.equal(summary.local_eligible_now, localCount);
      assert.deepEqual(summary.upstream_backoff, { state, retry_at: retryAt });
    }
    assert.equal(health.ok, count > 0);
    for (const accounts of [list.accounts, health.accounts]) {
      assert.equal(accounts.filter(a => a.available).length, count);
      assert.ok(accounts.every(a => (a.pool === 'valid') === a.available));
    }
    return list;
  }
  return { pool, engine, counts, send, get, usage, expectAvailability };
}

test('Retry-After accepts seconds and HTTP dates and rejects malformed values', () => {
  assert.equal(parseRetryAfter('240', now), now + 240_000);
  assert.equal(parseRetryAfter(new Date(now + 61_000).toUTCString(), now), now + 61_000);
  assert.equal(parseRetryAfter('0', now), now);
  for (const value of [null, '', '-1', 'NaN', '1.5', '60, 120', '9'.repeat(40)]) {
    assert.equal(parseRetryAfter(value, now), undefined);
  }
  assert.equal(retryAfterSeconds(now + 2001, now), 3);
});

test('shared fallback backoff escalates only after a new rejected probe, not concurrent old replies', () => {
  const gate = new UpstreamBackoff();
  assert.equal(gate.limited(undefined, now), now + 15_000);
  assert.equal(gate.limited(undefined, now + 1000), now + 15_000);
  assert.throws(() => gate.admit(null, now + 2000), { status: 429, retryAt: now + 15_000 });
  const token = gate.admit(null, now + 15_000);
  assert.equal(gate.admit(token, now + 15_000), token);
  assert.throws(() => gate.admit(null, now + 15_000), { code: 'UPSTREAM_RATE_BACKOFF' });
  assert.equal(gate.limited(undefined, now + 15_000), now + 45_000);
  gate.recovered(token);
  assert.throws(() => gate.admit(null, now + 16_000), { retryAt: now + 45_000 });
  assert.equal(gate.limited(now + 75_000, now + 16_000), now + 75_000);
  assert.equal(gate.limited(now + 20_000, now + 17_000), now + 75_000);
});

test('a restarted gate keeps its deadline and needs one recovery request after it expires', t => {
  const dir = mkdtempSync(join(tmpdir(), 'backoff-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accountFile = join(dir, 'accounts.json');
  const file = upstreamBackoffFile(accountFile, 8787);
  const retryAt = now + 240_000;
  const first = new UpstreamBackoff(file);
  assert.equal(first.status(now).state, 'open');
  first.limited(retryAt, now);

  const reloaded = new UpstreamBackoff(file);
  assert.deepEqual(reloaded.status(now + 5000), { state: 'backoff', retry_at: retryAt });
  assert.throws(() => reloaded.admit(null, now + 5000), { status: 429, retryAt });
  assert.equal(new UpstreamBackoff(upstreamBackoffFile(accountFile, 8788)).status(now).state, 'open');
  assert.equal(reloaded.status(retryAt).state, 'awaiting_probe');
  const oldProbe = reloaded.admit(null, retryAt);
  assert.equal(reloaded.status(retryAt).state, 'probing');
  const restartedDuringProbe = new UpstreamBackoff(file);
  assert.equal(restartedDuringProbe.status(retryAt).state, 'awaiting_probe');
  const probe = restartedDuringProbe.admit(null, retryAt);
  restartedDuringProbe.recovered(oldProbe);
  assert.throws(() => restartedDuringProbe.admit(null, retryAt), { status: 429 });
  restartedDuringProbe.recovered(probe);
  assert.deepEqual(new UpstreamBackoff(file).status(retryAt), { state: 'open', retry_at: null });
});

test('an unreadable saved state is not treated as recovered', t => {
  const dir = mkdtempSync(join(tmpdir(), 'backoff-state-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(Date, 'now', () => now);
  const file = upstreamBackoffFile(join(dir, 'accounts.json'), 8787);
  writeFileSync(file, '{');
  const warn = t.mock.method(console, 'warn', () => {});
  const gate = new UpstreamBackoff(file);
  assert.deepEqual(gate.status(), { state: 'backoff', retry_at: now + 120_000 });
  assert.equal(warn.mock.callCount(), 1);
});

test('generic HTTP 429 stops the request and gates both APIs until one probe gets output', async t => {
  let stamp = now;
  t.mock.method(Date, 'now', () => stamp);
  let enterProbe, unblockProbe;
  const entered = new Promise(resolve => { enterProbe = resolve; });
  const hold = new Promise(resolve => { unblockProbe = resolve; });
  t.after(unblockProbe);
  const { counts, send, pool, usage, expectAvailability } = await harness(t, { completions: [
    { status: 429, error: generic, headers: { 'Retry-After': '240' } },
    { beforeReply: () => { enterProbe(); return hold; } },
  ] });
  await expectAvailability('open', 3, 3);
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.retry, '240');
  assert.equal(JSON.parse(limited.data).error.type, 'rate_limit_error');
  assert.equal(usage.at(-1).attempts, 1);
  const [account] = pool.accounts().filter(a => a.stats.fail === 1);
  assert.equal(account.retryAfterUntil, now + 240_000);
  const reloaded = JSON.parse(JSON.stringify(account));
  pool._init(reloaded);
  assert.equal(reloaded.cooldownUntil, now + 240_000);
  assert.equal(reloaded.exhaustedUntil, 0);
  pool.clearAllCooldowns();
  assert.equal(account.cooldownUntil, now + 240_000);
  stamp += 4000;
  const paused = await send('responses');
  assert.equal(paused.status, 429);
  assert.equal(paused.retry, '236');
  assert.deepEqual(counts, { creates: 1, completions: 1 });
  assert.equal(usage.at(-1).attempts, 0);
  const pausedList = await expectAvailability('backoff', 0, 2, now + 240_000);
  assert.equal(pausedList.total, 3);
  assert.equal(pausedList.accounts.filter(a => a.unavailable_reason === 'upstream_backoff').length, 2);
  assert.equal(pausedList.accounts.find(a => a.id === account.id).unavailable_reason, 'cooldown');

  stamp = now + 240_000;
  const waiting = await expectAvailability('awaiting_probe', 0, 3);
  assert.ok(waiting.accounts.every(a => a.unavailable_reason === 'upstream_awaiting_probe'));
  assert.deepEqual(counts, { creates: 1, completions: 1 }); // Status reads do not send a probe.
  const probe = send('responses');
  await entered;
  let queued;
  try {
    const testing = await expectAvailability('probing', 0, 2);
    assert.equal(testing.accounts.filter(a => a.unavailable_reason === 'upstream_probing').length, 2);
    queued = send();
    await until(() => upstreamBackoffFor(pool).waiting === 1);
    assert.equal((await expectAvailability('probing', 0, 2)).waiting_for_upstream, 1);
    assert.deepEqual(counts, { creates: 2, completions: 2 });
  } finally {
    unblockProbe();
  }
  assert.match((await probe).data, /event: response\.completed/);
  assert.match((await queued).data, /event: message_stop/);
  await expectAvailability('open', 3, 3);
  assert.deepEqual(counts, { creates: 3, completions: 3 });
  assert.ok(pool.accounts().every(account => account.inflight === 0));
});

test('availability excludes blocked accounts but keeps soft quota preferences eligible as fallback', async t => {
  t.mock.method(Date, 'now', () => now);
  const { pool, expectAvailability, counts } = await harness(t, { accounts: 8 });
  const [, low, disabled, exhausted, missing, cooling, busy, elapsed] = pool.accounts();
  low.quota = { windows: { '5h': { utilization: 0.9 } } };
  disabled.enabled = false;
  exhausted.exhaustedUntil = now + 40_000;
  missing.org = '';
  cooling.cooldownUntil = now + 5000;
  busy.inflight = 1;
  elapsed.exhaustedUntil = now;
  elapsed.cooldownUntil = now;
  const snapshot = await expectAvailability('open', 3, 3);
  assert.equal(snapshot.exhausted_pool, 1);
  assert.equal(snapshot.next_restore_at, now + 40_000);
  assert.deepEqual(snapshot.accounts.map(a => a.unavailable_reason), [
    null, null, 'disabled', 'exhausted', 'missing_credentials', 'cooldown', 'busy', null,
  ]);
  assert.deepEqual(snapshot.accounts.filter(a => a.available).map(a => a.id), pool.eligible().map(a => a.id));
  assert.equal(snapshot.accounts.find(a => a.id === low.id).low_quota, true);
  assert.deepEqual(counts, { creates: 0, completions: 0 });
});

test('429 when creating a conversation gates new requests before completion or another create', async t => {
  t.mock.method(Date, 'now', () => now);
  const date = new Date(now + 52_000).toUTCString();
  const { counts, send } = await harness(t, { creates: [{ status: 429, error: generic, headers: { 'Retry-After': date } }] });
  const first = await send('responses');
  assert.equal(first.status, 429);
  assert.equal(first.retry, '52');
  assert.equal((await send()).retry, '52');
  assert.deepEqual(counts, { creates: 1, completions: 0 });
});

for (const kind of ['quota', 'concurrency']) {
  test(`explicit ${kind} limit stops that request without gating unrelated requests`, async t => {
    t.mock.method(Date, 'now', () => now);
    const detail = kind === 'quota' ? { resetsAt: (now + 90_000) / 1000, representativeClaim: 'five_hour' } : { resetsAt: null };
    const { counts, send, pool } = await harness(t, { completions: [
      { status: 429, error: { ...generic, message: JSON.stringify(detail) }, headers: { 'Retry-After': '130' } },
    ] });
    const first = await send();
    assert.equal(first.status, 429);
    assert.equal(first.retry, '130');
    assert.equal(counts.completions, 1);
    const [account] = pool.accounts().filter(a => a.stats.fail === 1);
    assert.equal(account.exhaustedUntil || 0, kind === 'quota' ? now + 90_000 : 0);
    assert.equal(account.cooldownUntil, now + 130_000);
    assert.equal((await send('responses')).status, 200);
    assert.equal(counts.completions, 2);
  });
}

for (const api of ['messages', 'responses']) {
  test(`${api}: an SSE rate-limit event terminates the stream without replay and gates the pool`, async t => {
    t.mock.method(Date, 'now', () => now);
    const { counts, send, usage, pool } = await harness(t, { completions: [{ events: [start, { type: 'error', error: generic }] }] });
    const result = await send(api);
    assert.equal(result.status, 200); // The streaming response already sent its headers.
    assert.match(result.data, api === 'responses' ? /event: response\.failed[\s\S]*rate_limit_exceeded/ : /event: error[\s\S]*rate_limit_error/);
    assert.doesNotMatch(result.data, /event: (message_stop|response\.completed)/);
    assert.equal(counts.completions, 1);
    assert.equal(usage.at(-1).status, 429);
    assert.equal(usage.at(-1).attempts, 1);
    assert.equal(pool.accounts().reduce((sum, a) => sum + a.stats.fail, 0), 1);
    const later = await send(api);
    assert.equal(later.status, 429);
    assert.equal(later.retry, '15');
    assert.deepEqual(counts, { creates: 1, completions: 1 });
    assert.ok(pool.accounts().every(account => account.inflight === 0));
  });
}


test('a new request waits through a short Retry-After and uses its original HTTP connection', async t => {
  let resumeAt = 0, attemptedAt = 0;
  const { send, counts, pool, usage } = await harness(t, { completions: [
    { status: 429, error: generic, headers: { 'Retry-After': '1' } },
    { beforeReply: () => { attemptedAt = Date.now(); } },
  ] });
  assert.equal((await send()).status, 429);
  const gate = upstreamBackoffFor(pool);
  resumeAt = gate.status().retry_at;
  const pending = send('responses');
  await until(() => gate.waiting === 1);
  assert.equal(counts.creates, 1);
  assert.ok(pool.accounts().every(a => a.inflight === 0));
  assert.match((await pending).data, /event: response\.completed/);
  assert.ok(attemptedAt >= resumeAt);
  assert.deepEqual(counts, { creates: 2, completions: 2 });
  assert.deepEqual(usage.map(x => x.attempts), [1, 1]);
});

test('canceling a queued business request removes it without acquiring or calling upstream', async t => {
  const { send, counts, pool, usage } = await harness(t);
  const gate = upstreamBackoffFor(pool);
  gate.limited(Date.now() + 1500);
  const ac = new AbortController();
  const canceled = assert.rejects(send('messages', ac.signal), { name: 'AbortError' });
  await until(() => gate.waiting === 1);
  ac.abort();
  await canceled;
  await until(() => gate.waiting === 0 && usage.length > 0);
  assert.equal(usage[0].status, 499);
  assert.equal(usage[0].attempts, 0);
  assert.deepEqual(counts, { creates: 0, completions: 0 });
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});

test('a slow probe or a full queue returns a bounded 429; extending Retry-After releases over-budget clients', async () => {
  const gate = new UpstreamBackoff();
  gate.limited(undefined, Date.now() - 20_000);
  const probe = gate.admit();
  const error = { status: 429, code: 'UPSTREAM_RATE_BACKOFF' };
  await assert.rejects(gate.waitForAdmission(null, Date.now() + 50), error);
  const waiting = Array.from({ length: 8 }, () => assert.rejects(gate.waitForAdmission(null, Date.now() + 1500), error));
  assert.equal(gate.waiting, 8);
  await assert.rejects(gate.waitForAdmission(null, Date.now() + 1500), error);
  const until = gate.limited(Date.now() + 60_000);
  await Promise.all(waiting);
  gate.recovered(probe);
  assert.equal(gate.waiting, 0);
  assert.equal(gate.status().retry_at, until);
});

test('quota lookup during recovery serves the dated measurement and never releases the business probe', async t => {
  let reads = 0;
  const { get, pool, counts } = await harness(t, { probeQuota: async () => {
    reads++;
    return { limit: { windows: { '5h': { utilization: 0 }, '7d': { utilization: 0.21 } } } };
  } });
  const gate = upstreamBackoffFor(pool);
  const path = '/v1/accounts/test-0/quota';
  const fresh = await get(path, 'POST');
  assert.equal(fresh.cached, false);
  assert.equal(fresh.ok, true);
  gate.limited(undefined, Date.now() - 20_000);
  const probe = gate.admit();
  const stored = await get(path, 'POST');
  assert.equal(stored.ok, true);
  assert.equal(stored.cached, true);
  assert.ok(stored.as_of);
  assert.equal(stored.upstream_backoff.state, 'probing');
  assert.equal(stored.quota['7d'].utilization, 0.21);
  assert.equal(stored.account.available, false);
  const empty = await get('/v1/accounts/test-1/quota', 'POST');
  assert.equal(empty.cached, true);
  assert.equal(empty.ok, false);
  assert.equal(reads, 1);
  gate.abandon(probe);
  assert.equal(gate.status().state, 'awaiting_probe');
  assert.deepEqual(counts, { creates: 0, completions: 0 });
});

test('a quota metadata 429 honors Retry-After and pauses later quota lookups and business traffic', async t => {
  const { probeQuota } = await import('../src/quota-probe.mjs');
  const { get, pool, send, counts } = await harness(t, {
    creates: [{ status: 429, headers: { 'retry-after': '90' }, error: generic }], probeQuota,
  });
  const before = Date.now();
  await get('/v1/accounts/test-0/quota', 'POST', 429);
  const gate = upstreamBackoffFor(pool).status();
  assert.equal(gate.state, 'backoff');
  assert.ok(gate.retry_at >= before + 90_000);
  assert.equal((await get('/v1/accounts/test-1/quota', 'POST')).cached, true);
  assert.equal((await send()).status, 429);
  assert.deepEqual(counts, { creates: 1, completions: 0 });
});

test('a quota rejection preserves both measured windows and any independent inflight call', async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const body = JSON.stringify({ type: 'exceeded_limit', representativeClaim: 'seven_day', resetsAt });
  const { get, pool } = await harness(t, { probeQuota: async () => {
    throw Object.assign(new Error('completion 429'), { status: 429, responseText: body });
  } });
  pool.data.perAccountConcurrency = 2;
  const acct = pool.accounts()[0];
  acct.inflight = 1;
  pool.updateQuota(acct, { windows: { '5h': { utilization: 0 }, '7d': { utilization: 0.21 } } });
  const reading = structuredClone(acct.quota);
  await get('/v1/accounts/test-0/quota', 'POST', 429);
  assert.equal(acct.inflight, 1);
  assert.equal(acct.exhaustedUntil, resetsAt * 1000);
  assert.equal(upstreamBackoffFor(pool).status().state, 'open');
  assert.deepEqual(acct.quota, reading);
});

// ---------------------------------------------------------------------------
// 429 自动换号（默认开启，FAILOVER_ON_429 未设置）：端到端验证换号行为
// ---------------------------------------------------------------------------

function enableFailoverOn429(t) {
  const prev = process.env.FAILOVER_ON_429;
  delete process.env.FAILOVER_ON_429;
  t.after(() => { process.env.FAILOVER_ON_429 = prev; });
}

test('429 自动换号: 配额型 429 停用该账号后，同一请求在新鲜账号上自动完成', async t => {
  enableFailoverOn429(t);
  t.mock.method(Date, 'now', () => now);
  const detail = { resetsAt: (now + 90_000) / 1000, representativeClaim: 'five_hour' };
  const { counts, send, pool } = await harness(t, { completions: [
    { status: 429, error: { ...generic, message: JSON.stringify(detail) }, headers: { 'Retry-After': '130' } },
  ] });
  const first = await send();
  assert.equal(first.status, 200);
  assert.equal(first.retry, null);
  assert.equal(counts.completions, 2);   // 两次 completion：test-0 撞 429，test-1 成功
  assert.match(first.data, /event: (message_stop|response\.completed)/);
  const [failed] = pool.accounts().filter(a => a.stats.fail === 1);
  assert.equal(failed.exhaustedUntil, now + 90_000);   // 配额型 429 精确进耗尽池
  assert.equal(upstreamBackoffFor(pool).status().state, 'open');   // 门控未被关闭
  assert.ok(pool.accounts().filter(a => a.stats.ok === 1).length >= 1);
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});

test('429 自动换号: 首字输出前的流内 rate_limit 事件无缝换号，客户端拿到完整响应', async t => {
  enableFailoverOn429(t);
  t.mock.method(Date, 'now', () => now);
  const detail = { resetsAt: (now + 90_000) / 1000, representativeClaim: 'five_hour' };
  const { counts, send, pool, usage } = await harness(t, { completions: [
    { events: [start, { type: 'error', error: { ...generic, message: JSON.stringify(detail) } }] },
  ] });
  const first = await send();
  assert.equal(first.status, 200);
  assert.match(first.data, /event: message_stop/);
  assert.doesNotMatch(first.data, /event: (error|response\.failed)/);
  assert.equal(counts.completions, 2);   // test-0 流内 429，test-1 完整重放
  const [failed] = pool.accounts().filter(a => a.stats.fail === 1);
  assert.equal(failed.exhaustedUntil, now + 90_000);
  assert.equal(usage.at(-1).status, 200);
  assert.equal(usage.at(-1).attempts, 2);
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});

test('429 自动换号: 通用边缘 429 在存在可用备选账号时不锁死全池，自动切换备选账号完成请求', async t => {
  enableFailoverOn429(t);
  t.mock.method(Date, 'now', () => now);
  const { counts, send, pool } = await harness(t, {
    accounts: 3,
    completions: [{ status: 429, error: generic }],
  });
  const first = await send();
  assert.equal(first.status, 200);
  assert.equal(counts.completions, 2);
  assert.match(first.data, /event: message_stop/);
  // 只有撞 429 的账号进入 15s 冷却，全局 UpstreamBackoff 保持 open，剩余账号仍立即可用
  assert.equal(pool.accounts().filter(a => a.stats.fail === 1).length, 1);
  assert.equal(upstreamBackoffFor(pool).status().state, 'open');
  assert.equal(pool.eligible(now).length, 2);
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});

test('429 自动换号: 所有可用备选账号均撞通用 429 时触发全局 UpstreamBackoff', async t => {
  enableFailoverOn429(t);
  t.mock.method(Date, 'now', () => now);
  const { counts, send, pool } = await harness(t, {
    accounts: 2,
    completions: [
      { status: 429, error: generic },
      { status: 429, error: generic },
    ],
  });
  const res = await send();
  assert.equal(res.status, 429);
  assert.equal(counts.completions, 2);
  assert.equal(upstreamBackoffFor(pool).status().state, 'backoff');
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});

test('429 自动换号: 流内通用 429 换号不锁池且跨重试累加排除已失败账号', async t => {
  enableFailoverOn429(t);
  t.mock.method(Date, 'now', () => now);
  const { counts, send, pool } = await harness(t, {
    accounts: 3,
    completions: [
      { events: [start, { type: 'error', error: generic }] },
      { events: [start, { type: 'error', error: generic }] },
    ],
  });
  const res = await send();
  assert.equal(res.status, 200);
  assert.match(res.data, /event: message_stop/);
  assert.equal(counts.completions, 3); // 依次换号 test-0 -> test-1 -> test-2，未回弹到 test-0
  assert.equal(pool.accounts().filter(a => a.stats.fail === 1).length, 2);
  assert.equal(pool.accounts().filter(a => a.stats.ok === 1).length, 1);
  assert.equal(upstreamBackoffFor(pool).status().state, 'open');
  assert.ok(pool.accounts().every(a => a.inflight === 0));
});
