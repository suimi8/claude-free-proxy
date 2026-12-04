/**
 * fixtures/stdio-mcp.mjs —— 测试用 stdio MCP 服务器
 * 从 stdin 逐行读 JSON-RPC，向 stdout 逐行写响应（与 MCP stdio 传输一致）
 */
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id == null) return; // 通知不回包
  let result;
  if (msg.method === 'initialize') {
    result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stdio-mcp', version: '1.0' } };
  } else if (msg.method === 'tools/list') {
    result = { tools: [{ name: 'shout', description: 'Uppercase the given text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] };
  } else if (msg.method === 'tools/call') {
    result = { content: [{ type: 'text', text: `SHOUT:${msg.params?.arguments?.text ?? ''}` }] };
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }) + '\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
});
process.stdin.on('end', () => process.exit(0));
