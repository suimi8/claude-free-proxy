import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapRunWithHostedTools } from '../src/tool-loop.mjs';

const ev = {
  start: (index) => ({ type: 'message_start', message: { id: 'm' + index, role: 'assistant', content: [] } }),
  text: (index, t) => ([
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text: t } },
    { type: 'content_block_stop', index },
  ]),
  tool: (index, name, args) => ([
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 't' + index, name } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
    { type: 'content_block_stop', index },
  ]),
  done: (stop = 'end_turn') => ([
    { type: 'message_delta', delta: { stop_reason: stop }, usage: { input_tokens: 3, output_tokens: 2 } },
    { type: 'message_stop' },
  ]),
};

function fakeRun(events) {
  let released = false;
  return {
    ctx: {},
    events: async function* () { for (const e of events) yield e; },
    release: () => { released = true; },
    wasReleased: () => released,
  };
}

async function collect(run) {
  const out = [];
  for await (const e of run.events()) out.push(e);
  return out;
}

test('tool-loop: 无托管工具时原样透传', async () => {
  const events = [ev.start(0), ...ev.text(0, '你好'), ...ev.done()];
  const run = fakeRun(events);
  const wrapped = wrapRunWithHostedTools(run, {
    body: { messages: [] },
    isHosted: () => false,
    execute: async () => '',
    rerun: async () => { throw new Error('不应续写'); },
  });
  const out = await collect(wrapped);
  assert.equal(out.length, events.length);
  assert.deepEqual(out.map((e) => e.type), events.map((e) => e.type));
});

test('tool-loop: 托管工具被代理执行并续写，索引单调递增', async () => {
  const round1 = [ev.start(0), ...ev.text(0, '我先读技能'), ...ev.tool(1, 'load_skill', { name: 'xiangsu-effect-editor' }), ...ev.done('tool_use')];
  const round2 = [ev.start(0), ...ev.text(0, '技能内容如下…'), ...ev.done()];
  const runs = [fakeRun(round1), fakeRun(round2)];
  let call = 0;
  const executed = [];
  const wrapped = wrapRunWithHostedTools(runs[0], {
    body: { messages: [{ role: 'user', content: '读技能' }] },
    isHosted: (n) => n === 'load_skill',
    execute: async (name, args) => { executed.push([name, args.name]); return '# SKILL\n内容'; },
    rerun: async (body) => {
      call += 1;
      // 续写消息应包含 assistant(tool_calls) 与 tool 结果
      const last = body.messages.at(-1);
      assert.equal(last.role, 'tool');
      assert.equal(last.content, '# SKILL\n内容');
      const asst = body.messages.at(-2);
      assert.equal(asst.role, 'assistant');
      assert.equal(asst.tool_calls[0].function.name, 'load_skill');
      return runs[1];
    },
  });
  const out = await collect(wrapped);
  assert.deepEqual(executed, [['load_skill', 'xiangsu-effect-editor']]);
  assert.equal(call, 1);
  // 不输出托管工具的 tool_use 块
  assert.equal(out.filter((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use').length, 0);
  // 文本合并
  const text = out.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.equal(text, '我先读技能技能内容如下…');
  // 只有一次收尾
  assert.equal(out.filter((e) => e.type === 'message_delta').length, 1);
  assert.equal(out.filter((e) => e.type === 'message_stop').length, 1);
  // 索引单调递增（第二轮块索引平移）
  const idx = out.filter((e) => e.type === 'content_block_start').map((e) => e.index);
  assert.deepEqual(idx, [0, 2]); // 第一轮 text=0（tool 被吞掉后索引 1 空出），第二轮 text 平移为 2
});

test('tool-loop: 客户端工具照常透出且不触发续写', async () => {
  const events = [ev.start(0), ...ev.text(0, '调用终端'), ...ev.tool(1, 'exec_command', { cmd: 'ls' }), ...ev.done('tool_use')];
  const run = fakeRun(events);
  let rerunCalled = false;
  const wrapped = wrapRunWithHostedTools(run, {
    body: { messages: [] },
    isHosted: (n) => n === 'load_skill',
    execute: async () => '',
    rerun: async () => { rerunCalled = true; return run; },
  });
  const out = await collect(wrapped);
  assert.equal(rerunCalled, false);
  const toolStart = out.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.equal(toolStart.content_block.name, 'exec_command');
  assert.equal(out.filter((e) => e.type === 'message_delta').length, 1);
});

test('tool-loop: 超过最大步数时收尾并提示', async () => {
  const endless = [ev.start(0), ...ev.tool(0, 'load_skill', { name: 'a' }), ...ev.done('tool_use')];
  const run = fakeRun(endless);
  const wrapped = wrapRunWithHostedTools(run, {
    body: { messages: [] },
    maxSteps: 2,
    isHosted: (n) => n === 'load_skill',
    execute: async () => 'x',
    rerun: async () => fakeRun(endless),
  });
  const out = await collect(wrapped);
  const text = out.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.match(text, /上限/);
  assert.equal(out.filter((e) => e.type === 'message_stop').length, 1);
});

test('tool-loop: 执行异常时把错误文本回灌并继续', async () => {
  const r1 = [ev.start(0), ...ev.tool(0, 'load_skill', { name: 'b' }), ...ev.done('tool_use')];
  const r2 = [ev.start(0), ...ev.text(0, '出错说明'), ...ev.done()];
  let seen = '';
  const wrapped = wrapRunWithHostedTools(fakeRun(r1), {
    body: { messages: [] },
    isHosted: (n) => n === 'load_skill',
    execute: async () => { throw new Error('boom'); },
    rerun: async (body) => { seen = body.messages.at(-1).content; return fakeRun(r2); },
  });
  const out = await collect(wrapped);
  assert.match(seen, /boom/);
  assert.match(out.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join(''), /出错说明/);
});

test('tool-loop: 仅 tool_search 的轮次不消耗执行预算', async () => {
  const searchRound = [ev.start(0), ...ev.tool(0, 'tool_search', { query: 'health' }), ...ev.done('tool_use')];
  const realRound = [ev.start(0), ...ev.tool(0, 'load_skill', { name: 'a' }), ...ev.done('tool_use')];
  const finalRound = [ev.start(0), ...ev.text(0, '完成'), ...ev.done()];
  const runs = [fakeRun(searchRound), fakeRun(realRound), fakeRun(finalRound)];
  let i = 0;
  const wrapped = wrapRunWithHostedTools(runs[0], {
    body: { messages: [] },
    maxSteps: 1,
    isHosted: (n) => n === 'tool_search' || n === 'load_skill',
    execute: async (n) => (n === 'tool_search' ? 'mcp__x__health — 检查' : 'skill text'),
    rerun: async () => { i += 1; return runs[i]; },
  });
  const out = await collect(wrapped);
  const text = out.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.match(text, /完成/);
  assert.equal(out.filter((e) => e.type === 'message_stop').length, 1);
});

test('tool-loop: 连续多轮托管工具调用保留完整前序调用与返回历史', async () => {
  const round1 = [ev.start(0), ...ev.tool(0, 'tool_search', { query: 'alpha' }), ...ev.done('tool_use')];
  const round2 = [ev.start(0), ...ev.tool(0, 'load_skill', { name: 'beta' }), ...ev.done('tool_use')];
  const round3 = [ev.start(0), ...ev.text(0, '全部完成'), ...ev.done()];
  const runs = [fakeRun(round1), fakeRun(round2), fakeRun(round3)];
  const seenBodies = [];
  let idx = 0;

  const wrapped = wrapRunWithHostedTools(runs[0], {
    body: { messages: [{ role: 'user', content: '执行多轮任务' }] },
    maxSteps: 4,
    isHosted: (n) => n === 'tool_search' || n === 'load_skill',
    execute: async (n, args) => (n === 'tool_search' ? `found:${args.query}` : `skill:${args.name}`),
    rerun: async (nextBody) => {
      seenBodies.push(structuredClone(nextBody.messages));
      idx += 1;
      return runs[idx];
    },
  });

  const out = await collect(wrapped);
  const text = out.filter((e) => e.delta?.type === 'text_delta').map((e) => e.delta.text).join('');
  assert.equal(text, '全部完成');
  assert.equal(seenBodies.length, 2);
  // 第 1 次续写：user + asst(tool_search) + tool(found:alpha)
  assert.equal(seenBodies[0].length, 3);
  assert.equal(seenBodies[0][1].tool_calls[0].function.name, 'tool_search');
  assert.equal(seenBodies[0][2].content, 'found:alpha');
  // 第 2 次续写：必须保留第 1 轮全部历史 + 第 2 轮 asst(load_skill) + tool(skill:beta)
  assert.equal(seenBodies[1].length, 5);
  assert.equal(seenBodies[1][1].tool_calls[0].function.name, 'tool_search');
  assert.equal(seenBodies[1][2].content, 'found:alpha');
  assert.equal(seenBodies[1][3].tool_calls[0].function.name, 'load_skill');
  assert.equal(seenBodies[1][4].content, 'skill:beta');
});
