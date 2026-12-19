import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const seqsOf = (lines: string[]) => lines.map((line) => JSON.parse(line).seq);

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
});
