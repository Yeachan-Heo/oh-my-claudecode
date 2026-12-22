import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as L from '../../../scripts/lib/jev-task-list.mjs';
import { tasksCommand, type TasksOptions } from '../commands/tasks.js';

const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const SESSION = 'events-session';

let TMP: string;
let CWD: string;
let LOGS: string;

const env = (extra: Record<string, string> = {}) => ({
  HOME: TMP,
  USERPROFILE: TMP,
  OMC_TASK_LIST: '1',
  OMC_TASK_JOURNAL: '1',
  OMC_TASK_LIST_LOG_DIR: LOGS,
  OMC_TASK_JOURNAL_RETAIN_ROWS: '5',
  OMC_TASK_JOURNAL_RETAIN_DAYS: '0',
  ...extra,
});

/** One list change of the session, as the PostToolUse hook saves it: the list of n tasks (an agent's append changes nothing). */
const save = (n: number, processEnv = env()) =>
  L.recordListCall({ session_id: SESSION, tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `use-${n}` }, processEnv);

const events = (argv: string[], options: Partial<TasksOptions> = {}) =>
  tasksCommand(['events', ...argv], { cwd: CWD, processEnv: env(), ...options });

// Each chunk of the output is a batch of records: one JSON line per record, so a chunk is split on its newlines.
const seqsOf = (chunks: string[]) => chunks.flatMap((chunk) => chunk.split('\n')).filter((line) => line !== '').map((line) => JSON.parse(line).seq);

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-tasks-events-'));
  CWD = join(TMP, 'project');
  LOGS = join(TMP, 'logs');
  mkdirSync(CWD, { recursive: true });
  // eight changes, then the rows floor of five keeps the records 4 to 8
  for (let n = 1; n <= 8; n += 1) save(n);
  L.pruneJournal(env());
});

afterAll(() => {
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

describe('omc tasks events', () => {
  it('refuses a checkpoint below the retained window with code 2 and the window on stderr', async () => {
    const lines: string[] = [];
    const result = await events(['tail'], { since: '2', write: (text: string) => lines.push(text) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_truncated', since: 2, floor: 4, head: 8 });
    expect(lines).toEqual([]);
  });

  it('prints the records after the checkpoint, oldest first, one JSON line each', async () => {
    const lines: string[] = [];
    const result = await events(['tail'], { since: '5', write: (text: string) => lines.push(text) });

    expect(result.code).toBe(0);
    expect(seqsOf(lines)).toEqual([6, 7, 8]);
  });

  it('exits 1 with events_journal_disabled on stderr when the journal is off', async () => {
    const result = await events(['tail'], { since: '0', processEnv: env({ OMC_TASK_JOURNAL: '0' }) });

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_disabled' });
  });

  it('export refuses a journal whose records before the window are pruned', async () => {
    const result = await events(['export']);

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '').code).toBe('events_journal_truncated');
  });

  it('export honors --since: it writes the records after the checkpoint', async () => {
    const lines: string[] = [];
    const result = await events(['export'], { since: '5', write: (text: string) => lines.push(text) });

    expect(result.code).toBe(0);
    expect(seqsOf(lines)).toEqual([6, 7, 8]);
  });

  it('export ends with code 0 when the reader closes the pipe while a batch waits for drain', async () => {
    const logs = join(TMP, 'epipe-export-logs');
    const exportEnv = env({ OMC_TASK_LIST_LOG_DIR: logs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' });
    L.recordListCall(
      { session_id: 'epipe-export-session', tool_name: LIST_TOOL, tool_input: { items: [{ content: 'task 1', status: 'pending' }] }, tool_use_id: 'epipe-export-1' },
      exportEnv,
    );
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((() => false) as unknown as typeof process.stdout.write);
    try {
      const running = events(['export'], { processEnv: exportEnv });
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      const result = await running;
      expect(result.code).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('export waits for stdout to drain when the stream applies backpressure between batches', async () => {
    const logs = join(TMP, 'backpressure-logs');
    for (let n = 1; n <= 2; n += 1) {
      L.recordListCall(
        { session_id: 'backpressure-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `backpressure-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: logs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return false;
    }) as unknown as typeof process.stdout.write);
    try {
      let settled = false;
      const running = tasksCommand(['events', 'export'], {
        cwd: CWD,
        processEnv: env({ OMC_TASK_LIST_LOG_DIR: logs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      }).then((result) => {
        settled = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(writes).toHaveLength(1);
      expect(settled).toBe(false);
      process.stdout.emit('drain');
      const result = await running;
      expect(result.code).toBe(0);
      expect(writes.join('').trim().split('\n')).toHaveLength(2);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('tail ends with code 0 when the reader closes the pipe while a record waits for drain', async () => {
    const logs = join(TMP, 'epipe-logs');
    L.recordListCall(
      { session_id: 'epipe-session', tool_name: LIST_TOOL, tool_input: { items: [{ content: 'task 1', status: 'pending' }] }, tool_use_id: 'epipe-1' },
      env({ OMC_TASK_LIST_LOG_DIR: logs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
    );
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((() => false) as unknown as typeof process.stdout.write);
    try {
      const running = tasksCommand(['events', 'tail'], {
        cwd: CWD,
        processEnv: env({ OMC_TASK_LIST_LOG_DIR: logs, OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      process.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      const result = await running;
      expect(result.code).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('follows new records until stdin closes, then exits 0', async () => {
    const stdin = new PassThrough();
    const lines: string[] = [];
    const running = events(['tail'], { since: '8', follow: true, exitOnStdinEof: true, stdin, write: (text: string) => lines.push(text) });
    await new Promise((resolve) => setTimeout(resolve, 300));
    save(9);
    stdin.end();

    const result = await running;

    expect(result.code).toBe(0);
    expect(seqsOf(lines)).toEqual([9]);
  }, 15_000);

  it('prune removes the records no floor protects and says how many', async () => {
    const result = await events(['prune']);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('Pruned 1 records');
    const names = readdirSync(join(LOGS, 'journal')).filter((n) => /^\d{12}\.json$/.test(n)).sort();
    expect(names).toEqual(['000000000005.json', '000000000006.json', '000000000007.json', '000000000008.json', '000000000009.json']);
  });

  it('follows a backlog of more records than one batch without waiting a second between full batches', async () => {
    const retained = L.readJournal(0, 1, env());
    if (retained.floor === null) throw new Error('a pruned journal is read with its listing');
    const since = retained.floor - 1;
    const expected = L.readJournal(Math.max(since, 0), 1000, env()).records.length;
    expect(expected).toBeGreaterThanOrEqual(3);
    const stdin = new PassThrough();
    const lines: string[] = [];
    const started = Date.now();
    const run = events(['tail'], { since: String(Math.max(since, 0)), limit: '2', follow: true, exitOnStdinEof: true, stdin, write: (text) => { lines.push(text); } });

    while (lines.length < expected && Date.now() - started < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
    const elapsed = Date.now() - started;
    stdin.end();
    const result = await run;

    expect(result.code).toBe(0);
    expect(lines).toHaveLength(expected);
    // Three batches of two: a sleep after each full batch would take two seconds.
    expect(elapsed).toBeLessThan(1500);
  });

  it('releases an open stdin when a follow run is refused for a checkpoint below the window', async () => {
    const stdin = new PassThrough();
    const endListeners = stdin.listenerCount('end');
    const result = await events(['tail'], { since: '2', follow: true, exitOnStdinEof: true, stdin, write: () => {} });

    expect(result.code).toBe(2);
    expect(stdin.isPaused()).toBe(true);
    expect(stdin.listenerCount('end')).toBe(endListeners);
    stdin.destroy();
  });

  it('refuses serve with the journal off, before any port is bound', async () => {
    const result = await events(['serve'], { processEnv: env({ OMC_TASK_JOURNAL: '0' }) });

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_disabled' });
  });

  it('answers a port that is not a number in range with the usage', async () => {
    const result = await events(['serve'], { port: '70000' });

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^Usage: omc tasks events/);
  });

  it('reports a port that is already in use as an error and does not throw', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const { port } = blocker.address() as { port: number };
    try {
      const result = await events(['serve'], { port: String(port), write: () => {} });

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/^Not served: /);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('omc tasks events export with an unreadable record in the middle of the journal', () => {
  const holeLogs = () => join(TMP, 'hole-logs');

  beforeAll(() => {
    for (let n = 1; n <= 3; n += 1) {
      L.recordListCall(
        { session_id: 'hole-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `hole-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: holeLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
    writeFileSync(join(holeLogs(), 'journal', '000000000002.json'), 'not json');
  });

  it('refuses the export with code 2 and writes no file, so a short journal is never handed over as whole', async () => {
    const result = await tasksCommand(['events', 'export', 'hole.jsonl'], { cwd: CWD, processEnv: env({ OMC_TASK_LIST_LOG_DIR: holeLogs() }) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_hole', seq: 2 });
    expect(existsSync(join(CWD, 'hole.jsonl'))).toBe(false);
  });
});

describe('omc tasks events with a record missing from the middle of the journal', () => {
  const missingLogs = () => join(TMP, 'missing-logs');

  beforeAll(() => {
    for (let n = 1; n <= 3; n += 1) {
      L.recordListCall(
        { session_id: 'missing-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `missing-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: missingLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
    rmSync(join(missingLogs(), 'journal', '000000000002.json'));
  });

  it('tail prints the records before the gap and exits 2 with events_journal_hole', async () => {
    const lines: string[] = [];
    const result = await events(['tail'], { processEnv: env({ OMC_TASK_LIST_LOG_DIR: missingLogs() }), write: (text: string) => lines.push(text) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_hole', seq: 2 });
    expect(seqsOf(lines)).toEqual([1]);
  });

  it('export refuses the whole journal with the same hole and writes no file', async () => {
    const result = await events(['export', 'missing.jsonl'], { processEnv: env({ OMC_TASK_LIST_LOG_DIR: missingLogs() }) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_hole', seq: 2 });
    expect(existsSync(join(CWD, 'missing.jsonl'))).toBe(false);
  });
});

describe('omc tasks events with the newest record missing from the journal', () => {
  const lastLogs = () => join(TMP, 'last-logs');

  beforeAll(() => {
    for (let n = 1; n <= 3; n += 1) {
      L.recordListCall(
        { session_id: 'last-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `last-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: lastLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
    rmSync(join(lastLogs(), 'journal', '000000000003.json'));
  });

  it('tail prints the records before the missing newest one and exits 2 with events_journal_hole', async () => {
    const lines: string[] = [];
    const result = await events(['tail'], { processEnv: env({ OMC_TASK_LIST_LOG_DIR: lastLogs() }), write: (text: string) => lines.push(text) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_hole', seq: 3 });
    expect(seqsOf(lines)).toEqual([1, 2]);
  });

  it('tail refuses a checkpoint right before the missing record as truncated, with the floor after the head', async () => {
    const result = await events(['tail'], { since: '2', processEnv: env({ OMC_TASK_LIST_LOG_DIR: lastLogs() }), write: () => {} });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_truncated', since: 2, floor: 4, head: 3 });
  });

  it('export refuses the journal with the same hole and writes no file', async () => {
    const result = await events(['export', 'last.jsonl'], { processEnv: env({ OMC_TASK_LIST_LOG_DIR: lastLogs() }) });

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr ?? '')).toEqual({ code: 'events_journal_hole', seq: 3 });
    expect(existsSync(join(CWD, 'last.jsonl'))).toBe(false);
  });
});

describe('the retention values in the env block of settings.json', () => {
  const retainLogs = () => join(TMP, 'retain-settings-logs');

  beforeAll(() => {
    // Eight list changes; no retention floor is in the process environment, so nothing is pruned while they are written.
    for (let n = 1; n <= 8; n += 1) {
      L.recordListCall(
        { session_id: 'retain-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `retain-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: retainLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
  });

  it('prunes by the row floor set only in settings.json, with an empty process environment', async () => {
    const result = await tasksCommand(['events', 'prune'], {
      cwd: CWD,
      processEnv: {},
      settings: { env: { OMC_TASK_LIST: '1', OMC_TASK_JOURNAL: '1', OMC_TASK_LIST_LOG_DIR: retainLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '5', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' } },
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('Pruned 3 records');
    const names = readdirSync(join(retainLogs(), 'journal')).filter((n) => /^\d{12}\.json$/.test(n)).sort();
    expect(names).toEqual(['000000000004.json', '000000000005.json', '000000000006.json', '000000000007.json', '000000000008.json']);
  });
});

describe('the journal switch in the env block of settings.json', () => {
  const settingsLogs = () => join(TMP, 'settings-logs');

  beforeAll(() => {
    // Eight list changes written with the switch in the process environment, as the hooks write them.
    for (let n = 1; n <= 8; n += 1) {
      L.recordListCall(
        { session_id: 'settings-session', tool_name: LIST_TOOL, tool_input: { items: Array.from({ length: n }, (_, i) => ({ content: `task ${i + 1}`, status: 'pending' })) }, tool_use_id: `settings-${n}` },
        env({ OMC_TASK_LIST_LOG_DIR: settingsLogs(), OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' }),
      );
    }
  });

  it('tails the journal when OMC_TASK_JOURNAL=1 is set only in settings.json, with an empty process environment', async () => {
    const lines: string[] = [];
    const result = await tasksCommand(['events', 'tail'], {
      cwd: CWD,
      processEnv: {},
      settings: { env: { OMC_TASK_JOURNAL: '1', OMC_TASK_LIST_LOG_DIR: settingsLogs() } },
      since: '0',
      write: (text: string) => lines.push(text),
    });

    expect(result.code).toBe(0);
    expect(seqsOf(lines)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
