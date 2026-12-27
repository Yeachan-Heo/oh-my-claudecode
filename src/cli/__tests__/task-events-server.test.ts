import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { OutgoingMessage, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { startTaskEventsServer, type TaskEventsServer } from '../../lib/task-events-server.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const SESSION = 'serve-session';

let TMP: string;
let LOGS: string;
let server: TaskEventsServer;
const opened: Array<{ close: () => void }> = [];

const env = (extra: Record<string, string> = {}) => ({
  HOME: TMP,
  USERPROFILE: TMP,
  OMC_TASK_LIST: '1',
  OMC_TASK_JOURNAL: '1',
  OMC_TASK_LIST_LOG_DIR: LOGS,
  OMC_TASK_JOURNAL_RETAIN_ROWS: '5',
  OMC_TASK_JOURNAL_RETAIN_DAYS: '0',
  OMC_TASK_EVENTS_HEARTBEAT_MS: '50',
  ...extra,
});

/** One list change of the session, as the PostToolUse hook saves it: the list of n tasks (an agent's append changes nothing). */
const save = (n: number, processEnv: NodeJS.ProcessEnv = env()) =>
  L.recordListCall({ session_id: SESSION, tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `use-${n}` }, processEnv);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await sleep(10);
}

interface Reply {
  status: number;
  body: string;
}

/** A request that ends with its body: the JSON reads. */
function get(port: number, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res: IncomingMessage) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** An event stream: resolves at the response headers; text keeps growing while it is open. */
function open(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; text: () => string; ended: () => boolean; close: () => void }> {
  return new Promise((resolve, reject) => {
    let text = '';
    let ended = false;
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res: IncomingMessage) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('error', () => { /* a stream closed by the test */ });
      res.on('end', () => { ended = true; });
      const stream = { status: res.statusCode ?? 0, text: () => text, ended: () => ended, close: () => req.destroy() };
      opened.push(stream);
      resolve(stream);
    });
    req.on('error', (error) => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error); });
    req.end();
  });
}

const seqsOf = (body: string) => (JSON.parse(body).records as Array<{ seq: number }>).map((r) => r.seq);

/** A raw request line, sent as it is (a client that is not a browser): the status line of the answer, or '' when the socket closes with none. */
function rawRequest(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const socket: Socket = connect(port, '127.0.0.1', () => socket.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { text += chunk; });
    socket.on('error', (error) => { if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve(text); else reject(error); });
    socket.on('close', () => resolve(text));
  });
}

/** A GET with the Host or Origin header given (the default Host is the loopback address of the port). */
function getWithHeaders(port: number, path: string, headers: Record<string, string>): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res: IncomingMessage) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-task-events-server-'));
  LOGS = join(TMP, 'logs');
  mkdirSync(LOGS, { recursive: true });
  // eight changes, then the rows floor of five keeps the records 4 to 8
  for (let n = 1; n <= 8; n += 1) save(n);
  L.pruneJournal(env());
  server = await startTaskEventsServer({ env: env(), port: 0 });
});

afterAll(async () => {
  for (const stream of opened) stream.close();
  await server?.close();
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

describe('omc tasks events serve', () => {
  it('listens on loopback only, on the port it was given', async () => {
    expect(server.port).toBeGreaterThan(0);
    expect(server.host).toBe('127.0.0.1');
    // The socket itself is checked, always: an address this machine has outside loopback is preferred, else 127.0.0.2, which Linux and
    // Windows route to loopback. Either must refuse the connection; a probe that does not answer within 2 seconds fails the test.
    const other = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address ?? '127.0.0.2';
    await expect(
      new Promise((resolve, reject) => {
        const probe = connect({ port: server.port, host: other });
        probe.setTimeout(2000, () => { probe.destroy(); reject(new Error('probe timed out')); });
        probe.on('connect', () => { probe.destroy(); resolve('connected'); });
        probe.on('error', (error) => reject(error));
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('answers an invalid request target with 400, and keeps serving the next request', async () => {
    const first = await rawRequest(server.port, 'GET //% HTTP/1.1');

    expect(first).toMatch(/^HTTP\/1\.1 400 /);
    const next = await get(server.port, '/v0/tasks/events?since=5');
    expect(next.status).toBe(200);
  });

  it('refuses a request whose Host header is not the loopback address of the port, with 403', async () => {
    const reply = await getWithHeaders(server.port, '/v0/tasks/events?since=5', { Host: 'attacker.example' });

    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({ code: 'forbidden_host' });
  });

  it('refuses a request that carries an Origin header, so a web page cannot read it, with 403', async () => {
    const reply = await getWithHeaders(server.port, '/v0/tasks/events?since=5', { Origin: 'https://page.example' });

    expect(reply.status).toBe(403);
  });

  it('accepts the Host of the loopback address or of localhost with the port, and refuses every other Host', async () => {
    const path = '/v0/tasks/events?since=5';
    expect((await getWithHeaders(server.port, path, { Host: `127.0.0.1:${server.port}` })).status).toBe(200);
    expect((await getWithHeaders(server.port, path, { Host: `localhost:${server.port}` })).status).toBe(200);
    for (const host of ['127.0.0.1', `127.0.0.1:${server.port + 1}`, `127.0.0.1.evil.example:${server.port}`, `localhost.attacker.example:${server.port}`]) {
      const reply = await getWithHeaders(server.port, path, { Host: host });
      expect(reply.status, host).toBe(403);
      expect(JSON.parse(reply.body)).toEqual({ code: 'forbidden_host' });
    }
  });

  it('answers a request with an Origin header with forbidden_origin, even under the loopback Host', async () => {
    const reply = await getWithHeaders(server.port, '/v0/tasks/events?since=5', { Host: `127.0.0.1:${server.port}`, Origin: 'https://page.example' });

    expect(JSON.parse(reply.body)).toEqual({ code: 'forbidden_origin' });
  });

  it('answers a checkpoint below the retained window with 410 and the window', async () => {
    const reply = await get(server.port, '/v0/tasks/events?since=2');

    expect(reply.status).toBe(410);
    expect(JSON.parse(reply.body)).toEqual({ code: 'events_journal_truncated', since: 2, floor: 4, head: 8 });
  });

  it('reads the records after the checkpoint with 200, and the head', async () => {
    const reply = await get(server.port, '/v0/tasks/events?since=5');

    expect(reply.status).toBe(200);
    expect(seqsOf(reply.body)).toEqual([6, 7, 8]);
    expect(JSON.parse(reply.body).head).toBe(8);
  });

  it('answers a read without since with 400', async () => {
    const reply = await get(server.port, '/v0/tasks/events');

    expect(reply.status).toBe(400);
  });

  it('answers a read with the journal off with 409 events_journal_disabled', async () => {
    const off = await startTaskEventsServer({ env: env({ OMC_TASK_JOURNAL: '0' }), port: 0 });
    try {
      const reply = await get(off.port, '/v0/tasks/events?since=0');

      expect(reply.status).toBe(409);
      expect(JSON.parse(reply.body)).toEqual({ code: 'events_journal_disabled' });
    } finally {
      await off.close();
    }
  });

  it('refuses a stream whose Last-Event-ID is not a sequence number with 400', async () => {
    const stream = await open(server.port, '/v0/tasks/events:watch?since=5', { 'Last-Event-ID': 'six' });

    expect(stream.status).toBe(400);
  });

  it('takes Last-Event-ID over since: sends 7 and 8, then a heartbeat', async () => {
    const stream = await open(server.port, '/v0/tasks/events:watch?since=2', { 'Last-Event-ID': '6' });
    try {
      expect(stream.status).toBe(200);
      await waitFor(() => stream.text().includes(': heartbeat'));

      const text = stream.text();
      expect(text).toContain('id: 7\n');
      expect(text).toContain('id: 8\n');
      expect(text).not.toContain('id: 6\n');
      expect(text).toContain(': heartbeat');
    } finally {
      stream.close();
    }
  });

  it('refuses the 49th stream with 503 events_watch_saturated', async () => {
    const streams: Array<{ status: number; text: () => string; close: () => void }> = [];
    for (let i = 0; i < 48; i += 1) streams.push(await open(server.port, '/v0/tasks/events:watch?since=5'));
    expect(streams.every((s) => s.status === 200)).toBe(true);

    const refused = await open(server.port, '/v0/tasks/events:watch?since=5');

    expect(refused.status).toBe(503);
    await waitFor(() => refused.text().includes('events_watch_saturated'));
    expect(refused.text()).toContain('events_watch_saturated');
    for (const s of streams) s.close();
    await sleep(100);
  }, 20_000);

  it('sends truncated and ends the stream when a prune removes what it was about to send', async () => {
    const stream = await open(server.port, '/v0/tasks/events:watch?since=8');
    expect(stream.status).toBe(200);
    // six more changes and a prune in the same tick: the stream's checkpoint (8) is now below the floor (10)
    for (let n = 9; n <= 14; n += 1) save(n);
    L.pruneJournal(env());

    await waitFor(() => stream.text().includes('event: truncated'), 4000);
    const text = stream.text();
    expect(text).toContain('event: truncated');
    expect(text).toContain('"floor":10');
    // the stream closes after the truncated event: it does not keep its slot of the 48 streams
    await waitFor(() => stream.ended(), 2000);
    expect(stream.ended()).toBe(true);
  }, 10_000);

  it('stops reading the journal while the response is full, and goes on at drain', async () => {
    const from = L.journalHead(env());
    for (let n = 21; n <= 23; n += 1) save(n);
    const writes: string[] = [];
    let stream: ServerResponse | undefined;
    const write = OutgoingMessage.prototype.write;
    // A reader that takes nothing: the response of the first record above `from` reports full after each record, until the test emits drain.
    const hold = (res: ServerResponse, args: unknown[]): boolean => {
      const sent: boolean = Reflect.apply(write, res, args);
      const chunk = args[0];
      if (typeof chunk !== 'string' || !chunk.startsWith('id: ')) return sent;
      if (stream === undefined && Number(chunk.slice(4).split('\n')[0]) > from) stream = res;
      if (res !== stream) return sent;
      writes.push(chunk);
      return false;
    };
    const spy = vi.spyOn(OutgoingMessage.prototype, 'write').mockImplementation(function (this: ServerResponse, ...args: unknown[]) {
      return hold(this, args);
    } as typeof write);
    try {
      const reader = await open(server.port, `/v0/tasks/events:watch?since=${from}`);
      expect(reader.status).toBe(200);
      await waitFor(() => writes.length >= 3);
      await sleep(1200);
      // the batch of three is written whole; then nothing is read while the response is full
      expect(writes).toHaveLength(3);
      for (let n = 24; n <= 26; n += 1) save(n);
      await sleep(1200);
      expect(writes).toHaveLength(3);
      for (let i = 0; i < 100 && writes.length < 6; i += 1) {
        stream?.emit('drain');
        await sleep(20);
      }
      await waitFor(() => reader.text().includes(`id: ${from + 6}`));
      expect(reader.text().match(/^id: \d+$/gm)).toEqual(Array.from({ length: 6 }, (_, i) => `id: ${from + i + 1}`));
    } finally {
      spy.mockRestore();
    }
  }, 10_000);

  it('caps the heartbeat interval below the largest timer delay', async () => {
    const from = L.journalHead(env());
    const capped = await startTaskEventsServer({ env: env({ OMC_TASK_EVENTS_HEARTBEAT_MS: '3000000000' }), port: 0 });
    try {
      const reader = await open(capped.port, `/v0/tasks/events:watch?since=${from}`);
      expect(reader.status).toBe(200);
      await sleep(300);
      expect(reader.text()).not.toContain(': heartbeat');
      reader.close();
    } finally {
      await capped.close();
    }
  });
});
