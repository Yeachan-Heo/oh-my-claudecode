import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

// The Anthropic wire, tested on its own against a loopback server that streams the results file slowly.
const require = createRequire(import.meta.url);
const client = require('../../../scripts/provider/lib/batch-client-anthropic.cjs');

const line = (customId, text) =>
  `${JSON.stringify({ custom_id: customId, result: { type: 'succeeded', message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } } })}\n`;

// steps: [{ wait, text }] written in order, each after `wait` ms.
const servers = [];
async function serveSteps(steps) {
  const server = createServer((req, res) => {
    res.on('error', () => {});
    req.socket.on('error', () => {});
    res.writeHead(200, { 'content-type': 'application/x-jsonl' });
    (async () => {
      for (const step of steps) {
        await sleep(step.wait);
        if (res.destroyed) return;
        res.write(step.text);
      }
      res.end();
    })();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections?.();
    await new Promise((done) => server.close(() => done()));
  }
});

describe('anthropic wire: the results body is bounded by an idle limit, not a total limit', () => {
  it('reads a slow body whose chunks keep arriving within the idle limit', async () => {
    const origin = await serveSteps([
      { wait: 0, text: line('a__1', 'first') },
      { wait: 100, text: line('b__1', 'second') },
    ]);
    const rows = await client.results({ baseUrl: origin, apiKey: 'k', resultsUrl: `${origin}/results`, idleMs: 400 });
    expect(rows.map((row) => [row.customId, row.text])).toEqual([
      ['a#1', 'first'],
      ['b#1', 'second'],
    ]);
  });

  it('stops a stalled body after the idle limit and reports it as a wire error', async () => {
    const origin = await serveSteps([
      { wait: 0, text: line('a__1', 'first') },
      { wait: 800, text: line('b__1', 'second') },
    ]);
    const outcome = await client.results({ baseUrl: origin, apiKey: 'k', resultsUrl: `${origin}/results`, idleMs: 200 }).then(
      () => null,
      (error) => error,
    );
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.message).toContain('results download stopped');
    expect(outcome.definite).toBe(false);
  });
});
