#!/usr/bin/env node
/* global console, process */
// Test double for the `headroom` CLI. `headroom proxy --host H --port P --mode M` serves
// GET /health with 200 on H:P until it receives SIGTERM. Every invocation appends its argv and
// HEADROOM_BEACON to the file named by FAKE_HEADROOM_LOG (JSON lines).
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const args = process.argv.slice(2);
const logFile = process.env.FAKE_HEADROOM_LOG;
if (logFile) {
  appendFileSync(logFile, `${JSON.stringify({ args, beacon: process.env.HEADROOM_BEACON ?? null })}\n`);
}

if (args[0] !== 'proxy') {
  console.error('fake headroom: only the proxy subcommand is served');
  process.exit(2);
}

const valueOf = (flag) => {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
};
const host = valueOf('--host');
const port = Number(valueOf('--port'));
const mode = valueOf('--mode');
if (!host || !Number.isInteger(port) || !['cache', 'token'].includes(mode)) {
  console.error('fake headroom: bad arguments');
  process.exit(2);
}

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
    return;
  }
  res.writeHead(404);
  res.end();
});

// Exit at once: an open keep-alive connection would otherwise hold server.close().
const stop = () => process.exit(0);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
server.listen(port, host);
