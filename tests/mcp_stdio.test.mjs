import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMcpToolHost } from '../src/mcp-tools.mjs';

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'fake_mcp_stdio.mjs');

test('mcp(stdio): 握手、枚举、调用与错误前缀', async () => {
  const host = createMcpToolHost({
    servers: [{ label: 'fake-local', command: process.execPath, args: [FIXTURE] }],
    timeoutMs: 8000,
  });
  try {
    const decls = await host.declarations();
    const names = decls.map((d) => d.name).sort();
    assert.deepEqual(names, ['mcp__fake_local__echo', 'mcp__fake_local__fail']);

    const out = await host.callTool('fake-local', 'echo', { text: '你好' });
    assert.equal(out, 'echo:你好');

    const err = await host.callTool('fake-local', 'fail', {});
    assert.match(err, /^ERROR:/);
    assert.match(err, /boom/);
  } finally {
    host.close();
  }
});

test('mcp(stdio): 命令不存在时不抛异常，declarations 返回空', async () => {
  const host = createMcpToolHost({
    servers: [{ label: 'missing', command: 'definitely-not-exists-xyz', args: [] }],
    timeoutMs: 3000,
  });
  try {
    assert.deepEqual(await host.declarations(), []);
  } finally {
    host.close();
  }
});
