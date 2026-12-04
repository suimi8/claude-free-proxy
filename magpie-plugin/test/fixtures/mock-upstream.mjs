/**
 * fixtures/mock-upstream.mjs —— 独立 mock claude.ai 上游（供 magpie 真实宿主联调）
 * 任何 completion 都返回 message_start + 文本 "magpie-live-ok" + end_turn
 */
import http from 'node:http';

const PORT = 18788;
const ORG = 'org-test-1';
const UP_UUID = '11111111-2222-3333-4444-555555555555';

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const path = new URL(req.url, `http://127.0.0.1:${PORT}`).pathname;

  if (path === '/api/organizations') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify([{ uuid: ORG, name: 'Mock Org', rate_limit_tier: 'free_claude_3' }]));
  }
  if (/^\/api\/organizations\/[^/]+\/chat_conversations$/.test(path) && req.method === 'POST') {
    const body = JSON.parse(raw || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ uuid: body.uuid || 'conv-1', name: body.name || '' }));
  }
  if (/\/completion$/.test(path) && req.method === 'POST') {
    const events = [
      { type: 'message_start', message: { uuid: UP_UUID, role: 'assistant', model: 'claude-sonnet-5-5', content: [] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'magpie-live-ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    return res.end();
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock upstream on http://127.0.0.1:${PORT}`));
