import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { startTaskEventsServer, type TaskEventsServer } from '../../lib/task-events-server.js';

// The directory listing of the journal is counted, so an idle stream that polls is visible.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync), lstatSync: vi.fn(actual.lstatSync) };
});

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const SESSION = 'poll-session';

let TMP: string;
let LOGS: string;
let server: TaskEventsServer;
const opened: Array<{ destroy: () => void }> = [];

const env = () => ({
  HOME: TMP,
  USERPROFILE: TMP,
  OMC_TASK_LIST: '1',
  OMC_TASK_JOURNAL: '1',
  OMC_TASK_LIST_LOG_DIR: LOGS,
  OMC_TASK_JOURNAL_RETAIN_ROWS: '50',
  OMC_TASK_JOURNAL_RETAIN_DAYS: '0',
  OMC_TASK_EVENTS_HEARTBEAT_MS: '60000',
});

const save = (n: number) =>
  L.recordListCall({ session_id: SESSION, tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `use-${n}` }, env());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens an event stream and resolves at its response headers. */
function open(port: number, path: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res: IncomingMessage) => {
      res.on('data', () => {});
      opened.push({ destroy: () => req.destroy() });
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', (error) => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error); });
    req.end();
  });
}

beforeAll(async () => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-task-events-poll-'));
  LOGS = join(TMP, 'logs');
  mkdirSync(LOGS, { recursive: true });
  save(1);
  save(2);
  server = await startTaskEventsServer({ env: env(), port: 0 });
});

afterAll(async () => {
  for (const stream of opened) stream.destroy();
  await server?.close();
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

/** `readdirSync` calls on the journal directory made after the first `from` calls. */
const journalListingsSince = (from: number) =>
  vi.mocked(readdirSync).mock.calls.slice(from).filter(([dir]) => String(dir).endsWith('journal'));

describe('omc tasks events serve: idle streams', () => {
  it('does not list the journal directory on every poll of a stream that has nothing new', async () => {
    const beforeOpen = vi.mocked(readdirSync).mock.calls.length;
    const stream = await open(server.port, '/v0/tasks/events:watch?since=2');
    expect(stream.status).toBe(200);
    // Control: opening the stream reads the journal, so the mock does see the server's listings.
    expect(journalListingsSince(beforeOpen)).not.toHaveLength(0);
    await sleep(100);
    const listed = vi.mocked(readdirSync).mock.calls.length;
    // The control: the watch listed the journal while it opened, so the mock sees the listings of this path (the calls before the open are not counted).
    expect(vi.mocked(readdirSync).mock.calls.slice(beforeOpen).filter(([dir]) => String(dir).endsWith('journal'))).not.toHaveLength(0);

    // Two poll intervals (POLL_MS is one second) with no new record.
    await sleep(2200);

    expect(journalListingsSince(listed)).toHaveLength(0);
  }, 10_000);
});

describe('omc tasks events serve: a backlog', () => {
  it('reads each record of a backlog once and sends all of it, to a reader that takes it slowly', async () => {
    const processEnv = { ...env(), OMC_TASK_LIST_LOG_DIR: join(TMP, 'backlog-logs'), OMC_TASK_JOURNAL_RETAIN_ROWS: '0' };
    const N = 1200;
    const body = 'x'.repeat(1000);
    // The records of 1200 list changes, written as appendJournal writes them: one file per number, then the head in journal/seq.
    const journal = join(TMP, 'backlog-logs', 'journal');
    mkdirSync(journal, { recursive: true });
    const ts = new Date().toISOString();
    for (let n = 1; n <= N; n += 1) {
      const items = [{ content: `${body} ${n}`, status: 'pending' }];
      writeFileSync(join(journal, `${String(n).padStart(12, '0')}.json`), JSON.stringify({ v: 1, seq: n, ts, session_id: 'backlog-session', agent: 'main', op: 'replace', tool: LIST_TOOL, items }));
    }
    writeFileSync(join(journal, 'seq'), String(N));
    const backlog = await startTaskEventsServer({ env: processEnv, port: 0 });
    try {
      // the lstat of a record is its read: one per record the server reads from the journal
      const before = vi.mocked(lstatSync).mock.calls.length;
      const ids = await new Promise<number[]>((resolve, reject) => {
        const got: number[] = [];
        let rest = '';
        const req = request({ host: '127.0.0.1', port: backlog.port, path: '/v0/tasks/events:watch?since=0', method: 'GET' }, (res: IncomingMessage) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop() ?? '';
            for (const line of lines) {
              const match = /^id: (\d+)$/.exec(line);
              if (match) got.push(Number(match[1]));
            }
            if (got.length >= N) {
              req.destroy();
              resolve(got);
            }
          });
          // a slow reader: the response fills, and the server waits for its drain
          res.pause();
          setTimeout(() => res.resume(), 300);
        });
        req.on('error', (error) => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error); });
        req.end();
      });
      const reads = vi.mocked(lstatSync).mock.calls.slice(before).filter(([path]) => /\d{12}\.json$/.test(String(path))).length;
      expect(ids).toEqual(Array.from({ length: N }, (_, i) => i + 1));
      // each record once, plus the probe of the watch before the stream opened
      expect(reads).toBeGreaterThanOrEqual(N);
      expect(reads).toBeLessThanOrEqual(N + 2);
    } finally {
      await backlog.close();
    }
  }, 120_000);
});

/** A GET of the server's JSON: the status and the body parsed. */
function getJson(port: number, path: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res: IncomingMessage) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Reads an event stream until its truncated event, and returns the text read. */
function watchUntilTruncated(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    let timer: NodeJS.Timeout | undefined;
    const settle = (fn: () => void) => { clearTimeout(timer); fn(); };
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res: IncomingMessage) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
        if (text.includes('event: truncated')) settle(() => { req.destroy(); resolve(text); });
      });
      res.on('end', () => settle(() => resolve(text)));
    });
    timer = setTimeout(() => settle(() => { req.destroy(); reject(new Error(`no truncated event: ${text}`)); }), 8000);
    req.on('error', (error) => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') settle(() => reject(error)); });
    req.end();
  });
}

describe('omc tasks events serve: the newest record missing', () => {
  it('serves the records before it, refuses a checkpoint right before it, and closes a stream with truncated', async () => {
    const lastLogs = join(TMP, 'last-logs');
    const processEnv = { ...env(), OMC_TASK_LIST_LOG_DIR: lastLogs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0' };
    for (let n = 1; n <= 5; n += 1) {
      L.recordListCall({ session_id: 'last-session', tool_name: LIST_TOOL, tool_input: { items: [{ content: `task ${n}`, status: 'pending' }] }, tool_use_id: `last-${n}` }, processEnv);
    }
    rmSync(join(lastLogs, 'journal', '000000000005.json'));
    const last = await startTaskEventsServer({ env: processEnv, port: 0 });
    try {
      const page = await getJson(last.port, '/v0/tasks/events?since=0');
      expect(page).toMatchObject({ status: 200, body: { head: 5 } });
      expect((page.body as { records: Array<{ seq: number }> }).records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      expect(await getJson(last.port, '/v0/tasks/events?since=4')).toMatchObject({ status: 410, body: { code: 'events_journal_truncated', since: 4, floor: 6, head: 5 } });

      const text = await watchUntilTruncated(last.port, '/v0/tasks/events:watch?since=0');
      expect([...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([1, 2, 3, 4]);
      expect(text).toContain('event: truncated\ndata: {"code":"events_journal_truncated","since":4,"floor":6,"head":5}');
    } finally {
      await last.close();
    }
  }, 20_000);
});
