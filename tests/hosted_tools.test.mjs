import test from 'node:test';
import assert from 'node:assert/strict';
import { createHostedToolkit } from '../src/hosted-tools.mjs';

const DECLARED = [
  { name: 'mcp__xiangsu_mcp_manager__health', description: '检查 xiangsu-mcp-manager 是否可访问，并返回当前在线的编辑器实例数量。' },
  { name: 'mcp__xiangsu_mcp_manager__list_instances', description: '列出在线的像塑编辑器实例。' },
  { name: 'exec_command', description: '执行终端命令' },
];

const kit = createHostedToolkit({ settings: { tools: { hostedTools: true } } });

test('tool_search: 多词查询能命中（不再要求整串子串匹配）', async () => {
  const r = await kit.execute('tool_search', { query: 'xiangsu_mcp_manager health' }, { declared: DECLARED });
  assert.match(String(r), /可直接调用/);
  assert.match(String(r), /mcp__xiangsu_mcp_manager__health/);
});

test('tool_search: 中文描述原文也能命中', async () => {
  const r = await kit.execute('tool_search', { query: '检查 xiangsu-mcp-manager 是否可访问' }, { declared: DECLARED });
  assert.match(String(r), /mcp__xiangsu_mcp_manager__health/);
});

test('tool_search: 无命中时列出已声明工具名', async () => {
  const r = await kit.execute('tool_search', { query: '完全不相关xyz' }, { declared: DECLARED });
  assert.match(String(r), /没有匹配/);
  assert.match(String(r), /mcp__xiangsu_mcp_manager__health/);
  assert.match(String(r), /exec_command/);
});

test('tool_search: 结果带"无需加载"引导语', async () => {
  const r = await kit.execute('tool_search', { query: 'health' }, { declared: DECLARED });
  assert.match(String(r), /无需加载/);
});
