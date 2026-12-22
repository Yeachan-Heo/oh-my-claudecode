/* global setTimeout */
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

// Answers each request in order from a queue: { status, headers, body }. Records the request URLs.
async function serveQueue(answers) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const next = answers.shift() ?? { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'queue empty' } } };
    if (next.breakBody) {
      // Headers and the start of a body, then the connection drops: the body read fails after the answer began.
      res.writeHead(next.status, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"id":"msgbatch_');
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    res.writeHead(next.status, { 'content-type': 'application/json', ...(next.headers ?? {}) });
    res.end(JSON.stringify(next.body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.address().port}`, hits };
}

// A loopback port with nothing listening on it: connecting to it is refused before any byte is sent.
async function refusedOrigin() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

// Answers every request with the status and headers, then never sends a body: the connection stays open.
async function serveStalledBody(status) {
  const server = createServer((req, res) => {
    res.on('error', () => {});
    req.socket.on('error', () => {});
    res.writeHead(status, { 'content-type': 'application/json' });
    res.flushHeaders();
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
  it('reads a body that keeps flowing for longer than the idle limit in total', async () => {
    const origin = await serveSteps([
      { wait: 0, text: line('a__1', 'first') },
      { wait: 200, text: line('b__1', 'second') },
      { wait: 200, text: line('c__1', 'third') },
      { wait: 200, text: line('d__1', 'fourth') },
    ]);
    const rows = await client.results({ baseUrl: origin, apiKey: 'k', resultsUrl: `${origin}/results`, idleMs: 300 });
    expect(rows.map((row) => [row.customId, row.text])).toEqual([
      ['a#1', 'first'],
      ['b#1', 'second'],
      ['c#1', 'third'],
      ['d#1', 'fourth'],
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

describe('anthropic wire: refusals before any byte is sent, transient reads, and the list window', () => {
  it('a connection refused before any byte is sent is a definite refusal: nothing was created', async () => {
    const baseUrl = await refusedOrigin();
    const outcome = await client.submit({ baseUrl, apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.definite).toBe(true);
  });

  it('a redirect answer to create is a definite refusal, since the wire does not follow redirects', async () => {
    const { origin } = await serveQueue([{ status: 307, headers: { location: '/elsewhere' }, body: {} }]);
    const outcome = await client.submit({ baseUrl: origin, apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.definite).toBe(true);
  });

  it('a 529 answer to a status read is retried inside the wire, so a blip does not end a wait', async () => {
    const { origin, hits } = await serveQueue([
      { status: 529, headers: { 'retry-after': '0' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } },
      { status: 200, body: { id: 'msgbatch_1', processing_status: 'ended', request_counts: {}, results_url: null } },
    ]);
    const got = await client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_1' });
    expect(got.processingStatus).toBe('ended');
    expect(hits).toHaveLength(2);
  });

  it('list reads the pages inside the window, stops at the first batch older than it, and asks for 1000 per page', async () => {
    const T = Date.parse('2026-12-19T10:00:00Z');
    const at = (ms) => new Date(ms).toISOString();
    const { origin, hits } = await serveQueue([
      { status: 200, body: { data: [{ id: 'b_1', created_at: at(T + 10000) }, { id: 'b_2', created_at: at(T + 5000) }], has_more: true } },
      { status: 200, body: { data: [{ id: 'b_3', created_at: at(T + 4000) }, { id: 'b_4', created_at: at(T + 2000) }], has_more: true } },
      { status: 200, body: { data: [{ id: 'b_5', created_at: at(T - 5000) }], has_more: true } },
    ]);
    const listed = await client.list({ baseUrl: origin, apiKey: 'k', notBefore: T });
    expect(hits).toHaveLength(3);
    expect(hits[0]).toContain('limit=1000');
    expect(hits[1]).toContain('after_id=b_2');
    expect(hits[2]).toContain('after_id=b_4');
    expect(listed.map((batch) => batch.remoteId)).toEqual(['b_1', 'b_2', 'b_3', 'b_4', 'b_5']);
  });
});

describe('anthropic wire: definite refusals, retry limits and the list page cap', () => {
  it('a 529 answer to create is a definite refusal: the overloaded API did not create the batch', async () => {
    const { origin, hits } = await serveQueue([{ status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }]);
    const outcome = await client.submit({ baseUrl: origin, apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.definite).toBe(true);
    expect(hits).toHaveLength(1);
  });

  it('a 500 answer to create is one request and an unknown outcome; creates are never retried inside the wire', async () => {
    const { origin, hits } = await serveQueue([{ status: 500, body: { type: 'error', error: { type: 'api_error', message: 'internal' } } }]);
    const outcome = await client.submit({ baseUrl: origin, apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.definite).toBe(false);
    expect(hits).toHaveLength(1);
  });

  it('a 404 answer to a status read is one request: a client error is not retried', async () => {
    const { origin, hits } = await serveQueue([{ status: 404, body: { type: 'error', error: { type: 'not_found_error', message: 'no batch' } } }]);
    const outcome = await client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_9' }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(hits).toHaveLength(1);
  });

  it('a read that keeps answering 529 gives up after the retry limit and throws the transient error', async () => {
    const overloaded = { status: 529, headers: { 'retry-after': '0' }, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } };
    const { origin, hits } = await serveQueue([overloaded, overloaded, overloaded, overloaded, overloaded]);
    const outcome = await client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_9' }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.transient).toBe(true);
    expect(hits).toHaveLength(4);
  });

  it('a body that stops partway through a status read is read again inside the wire', async () => {
    const { origin, hits } = await serveQueue([
      { status: 200, breakBody: true },
      { status: 200, body: { id: 'msgbatch_2', processing_status: 'ended', request_counts: {}, results_url: null } },
    ]);
    const got = await client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_2' });
    expect(got.processingStatus).toBe('ended');
    expect(hits).toHaveLength(2);
  });

  it('a list that stays inside the window for MAX_PAGES pages throws: a partial list cannot prove a match', async () => {
    const T = Date.parse('2026-12-19T10:00:00Z');
    const answers = Array.from({ length: 20 }, (_, i) => ({
      status: 200,
      body: { data: [{ id: `b_${i}`, created_at: new Date(T + 1000).toISOString() }], has_more: true },
    }));
    const { origin, hits } = await serveQueue(answers);
    const outcome = await client.list({ baseUrl: origin, apiKey: 'k', notBefore: T }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.message).toContain('more than 20 pages');
    expect(hits).toHaveLength(20);
  });

  it('a list answer that says more batches follow but carries an empty page throws: an empty page cannot end a list', async () => {
    const T = Date.parse('2026-12-19T10:00:00Z');
    const { origin } = await serveQueue([{ status: 200, body: { data: [], has_more: true } }]);
    const outcome = await client.list({ baseUrl: origin, apiKey: 'k', notBefore: T }).then(() => null, (error) => error);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.message).toContain('empty page');
  });

  it('a 5xx answer to create names its HTTP status; a connection refused before the request has none', async () => {
    const { origin } = await serveQueue([{ status: 502, body: { type: 'error', error: { type: 'api_error', message: 'bad gateway' } } }]);
    const answered = await client.submit({ baseUrl: origin, apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(answered.status).toBe(502);
    expect(answered.definite).toBe(false);
    const refused = await client.submit({ baseUrl: await refusedOrigin(), apiKey: 'k', requests: [] }).then(() => null, (error) => error);
    expect(refused.status).toBeNull();
  });

  it('status names the creation time of the batch, which collect --batch checks against the window', async () => {
    const { origin } = await serveQueue([{ status: 200, body: { id: 'msgbatch_3', processing_status: 'in_progress', created_at: '2026-12-19T10:00:00Z', request_counts: {}, results_url: null } }]);
    const got = await client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_3' });
    expect(got.createdAt).toBe('2026-12-19T10:00:00Z');
  });
});

describe('anthropic wire: a JSON body that never arrives is bounded by the deadline', () => {
  it('check on a 200 whose body stalls gives up at the deadline as a transient error, instead of hanging', async () => {
    const origin = await serveStalledBody(200);
    const outcome = await Promise.race([
      client.probe({ baseUrl: origin, apiKey: 'k', deadline: Date.now() + 500 }).then(() => null, (error) => error),
      sleep(4000).then(() => 'still hung'),
    ]);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.transient).toBe(true);
  });

  it('a 500 whose body stalls gives up at the deadline and keeps its HTTP status', async () => {
    const origin = await serveStalledBody(500);
    const outcome = await Promise.race([
      client.status({ baseUrl: origin, apiKey: 'k', remoteId: 'msgbatch_1', deadline: Date.now() + 500 }).then(() => null, (error) => error),
      sleep(4000).then(() => 'still hung'),
    ]);
    expect(outcome).toBeInstanceOf(client.WireError);
    expect(outcome.status).toBe(500);
    expect(outcome.transient).toBe(true);
  });
});
