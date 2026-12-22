import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { startTaskEventsServer, type TaskEventsServer } from '../../lib/task-events-server.js';

// The directory listing of the journal is counted, so an idle stream that polls is visible.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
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

    // Two poll intervals (POLL_MS is one second) with no new record.
    await sleep(2200);

    expect(journalListingsSince(listed)).toHaveLength(0);
  }, 10_000);
});
