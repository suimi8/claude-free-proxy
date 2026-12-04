// 假 stdio MCP 服务：按行读 JSON-RPC，按行回包（仅用于测试）
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    return send({
      jsonrpc: '2.0', id: m.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
    });
  }
  if (m.method === 'tools/list') {
    return send({
      jsonrpc: '2.0', id: m.id,
      result: { tools: [
        { name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
        { name: 'fail', description: '报错', inputSchema: { type: 'object', properties: {} } },
      ] },
    });
  }
  if (m.method === 'tools/call') {
    if (m.params?.name === 'fail') {
      return send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } });
    }
    return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + (m.params?.arguments?.text || '') }] } });
  }
  if (m.id != null) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown method' } });
});
