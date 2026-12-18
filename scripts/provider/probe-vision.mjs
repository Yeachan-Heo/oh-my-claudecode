/* global process, Buffer */
// Probe for image input in provider sessions (plan step E10-04, probe a). Owner-run: it needs a logged-in Claude Code session,
// so it is not part of the test suite. The script is a recorder, not the gateway. Start it, point a Claude Code session at it
// with ANTHROPIC_BASE_URL=http://127.0.0.1:<port>, paste a PNG into the session and ask the session to read the file with Read.
// For every /v1/messages request the recorder prints how many image blocks the host sent at the top level and inside
// tool_result. A request with image blocks means the host sends image bytes, and the gateway can route them. A request
// without any means the image gets no block, and the vision tool bridge (E15-08) has to carry it. Bodies are not stored.
// Usage: node scripts/provider/probe-vision.mjs [port]   (port 0 or omitted: a free port, printed at start)

import http from 'node:http';

const port = Number(process.argv[2] ?? 0);

// Image blocks of one message: at the top level of its content, and inside the content of its tool_result blocks.
function countImages(content) {
  if (!Array.isArray(content)) return { top: 0, inToolResult: 0 };
  let top = 0;
  let inToolResult = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'image') top += 1;
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      inToolResult += block.content.filter((item) => item && item.type === 'image').length;
    }
  }
  return { top, inToolResult };
}

function summarize(parsed) {
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let top = 0;
  let inToolResult = 0;
  messages.forEach((message, index) => {
    const counts = countImages(message && message.content);
    top += counts.top;
    inToolResult += counts.inToolResult;
    if (counts.top + counts.inToolResult > 0) {
      process.stdout.write(`  message ${index} role=${message.role} top=${counts.top} tool_result=${counts.inToolResult}\n`);
    }
  });
  const verdict = top + inToolResult > 0 ? 'opens (image blocks reach the gateway)' : 'closes (no image block in the request)';
  return { top, inToolResult, verdict };
}

// Minimal answer in the streaming or non-streaming form, so the session finishes the turn.
function answer(res, parsed) {
  const message = { id: 'msg_probe', type: 'message', role: 'assistant', model: parsed.model ?? 'probe', content: [{ type: 'text', text: 'probe' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  if (parsed.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(message));
    return;
  }
  const events = [
    ['message_start', { type: 'message_start', message: { ...message, content: [] } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'probe' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (req.method !== 'POST' || !req.url || !req.url.startsWith('/v1/messages')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"not_found_error","message":"probe"}}');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"probe: body is not JSON"}}');
      return;
    }
    const summary = summarize(parsed);
    process.stdout.write(`${req.url} model=${parsed.model ?? '-'} top=${summary.top} tool_result=${summary.inToolResult} => ${summary.verdict}\n`);
    answer(res, parsed);
  });
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`probe-vision listening on 127.0.0.1:${server.address().port}\n`);
});
