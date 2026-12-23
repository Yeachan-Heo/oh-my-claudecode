/**
 * Event journal of the task lists: one numbered record per list change, written only with OMC_TASK_JOURNAL=1.
 * Every case runs the real state hook (scripts/jev-task-list-state.mjs) in a temporary directory; no network.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import process from 'node:process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const STATE_HOOK = join(ROOT, 'scripts', 'jev-task-list-state.mjs');
const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const CASE_MS = 60_000;
const RECORD = /^\d{12}\.json$/;

let TMP;
let L;
let counter = 0;

beforeAll(async () => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-task-journal-'));
  L = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'jev-task-list.mjs')).href);
});

afterAll(() => {
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

/** A fresh log directory and home for one case. */
function fresh() {
  counter += 1;
  const dir = join(TMP, `case-${counter}`);
  mkdirSync(dir, { recursive: true });
  return { dir, logs: join(dir, 'logs'), home: join(dir, 'home') };
}

/** Environment of a hook process: task lists on, the log directory of the case, the journal switch as given. */
function envFor(c, extra = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OMC_|TYPESAFE_|ANTHROPIC_|CLAUDE|DISABLE_OMC)/i.test(k)));
  return { ...base, HOME: c.home, USERPROFILE: c.home, OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: c.logs, ...extra };
}

/** Runs the state hook once with the given PostToolUse input. */
function hook(c, input, environment) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [STATE_HOOK], { cwd: c.dir, env: environment, windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', () => {});
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: 'PostToolUse', cwd: c.dir, ...input }));
  });
}

/** One list call of a session, as the PostToolUse hook gets it. */
function listCall(sessionId, n, toolInput) {
  return {
    session_id: sessionId,
    tool_name: LIST_TOOL,
    tool_input: toolInput,
    tool_use_id: `use-${sessionId}-${n}`,
    tool_response: { content: [{ type: 'text', text: 'ok' }] },
  };
}

// An agent's append changes nothing (only the user's edits append), so each call sends the whole list, one task more than the last.
const itemsTo = (n, label) => Array.from({ length: n }, (_, i) => ({ content: `${label} task ${i + 1}`, status: 'pending' }));
const journalDir = (c) => join(c.logs, 'journal');
const recordNames = (c) => (existsSync(journalDir(c)) ? readdirSync(journalDir(c)).filter((n) => RECORD.test(n)).sort() : []);
const recordOf = (c, n) => JSON.parse(readFileSync(join(journalDir(c), `${String(n).padStart(12, '0')}.json`), 'utf8'));

describe('event journal of the task lists', () => {
  it('writes one numbered record per list change, in order, with the list after the change', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const sid = 'journal-order';
    await hook(c, listCall(sid, 1, { items: [{ content: 'Alpha', status: 'pending' }, { content: 'Beta', status: 'pending' }] }), environment);
    // The first task of a replaced list is in progress already, so the start of task 2 is the change of the second call.
    await hook(c, listCall(sid, 2, { start: 2 }), environment);
    await hook(c, listCall(sid, 3, { done: [1] }), environment);

    expect(recordNames(c)).toEqual(['000000000001.json', '000000000002.json', '000000000003.json']);
    const third = recordOf(c, 3);
    expect(third).toMatchObject({ v: 1, seq: 3, session_id: sid, agent: 'main', tool: LIST_TOOL });
    expect(third.items[0].status).toBe('completed');
    expect(typeof third.ts).toBe('string');
    expect([recordOf(c, 1).op, recordOf(c, 2).op, third.op]).toEqual(['replace', 'start', 'done']);
  }, CASE_MS);

  it('names the operation of each kind of call in its record', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const sid = 'journal-ops';
    const call = (n, tool, input, response = { content: [{ type: 'text', text: 'ok' }] }) => ({ ...listCall(sid, n, input), tool_name: tool, tool_response: response });
    await hook(c, call(1, 'TodoWrite', { todos: [{ content: 'Delta', status: 'pending' }] }), environment);
    await hook(c, call(2, LIST_TOOL, { advance: true }), environment);
    await hook(c, call(3, 'TaskCreate', { subject: 'Gamma' }, { task: { id: '7' } }), environment);
    await hook(c, call(4, 'TaskUpdate', { taskId: '7', status: 'completed' }), environment);
    await hook(c, call(5, 'TaskUpdate', { taskId: '7', status: 'pending' }), environment);
    await hook(c, call(6, LIST_TOOL, { drop: [1] }), environment);

    expect(recordNames(c)).toHaveLength(6);
    expect([1, 2, 3, 4, 5, 6].map((n) => recordOf(c, n).op)).toEqual(['replace', 'advance', 'create', 'complete', 'update', 'drop']);
  }, CASE_MS);

  it('writes one record for a fold of several pending calls, and its op names the last call', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const sid = 'journal-fold';
    // While another holder has the list lock, each call is kept as an event and no fold publishes: three events wait in the folder.
    const lock = `${L.listPath(sid, 'main', environment)}.lock`;
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, 'held by another fold');
    await hook(c, listCall(sid, 1, { items: [{ content: 'Alpha', status: 'pending' }, { content: 'Beta', status: 'pending' }] }), environment);
    await hook(c, listCall(sid, 2, { start: 1 }), environment);
    await hook(c, listCall(sid, 3, { done: [1] }), environment);
    expect(recordNames(c)).toEqual([]);

    rmSync(lock, { force: true });
    L.syncList(sid, 'main', environment);

    expect(recordNames(c)).toEqual(['000000000001.json']);
    const record = recordOf(c, 1);
    expect(record.op).toBe('done');
    expect(record.items.map((item) => item.status)).toEqual(['completed', 'in_progress']);
  }, CASE_MS);

  it('writes nothing while OMC_TASK_JOURNAL is not 1', async () => {
    const c = fresh();
    await hook(c, listCall('journal-off', 1, { items: [{ content: 'Alpha', status: 'pending' }] }), envFor(c));
    expect(existsSync(journalDir(c))).toBe(false);
    expect(existsSync(join(c.logs, 'lists'))).toBe(true);
  }, CASE_MS);

  it('keeps two sessions writing in parallel at 40 records with no gaps and no repeats', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const session = async (sid) => {
      for (let n = 1; n <= 20; n += 1) await hook(c, listCall(sid, n, { items: itemsTo(n, sid) }), environment);
    };
    await Promise.all([session('parallel-a'), session('parallel-b')]);

    const expected = Array.from({ length: 40 }, (_, i) => `${String(i + 1).padStart(12, '0')}.json`);
    expect(recordNames(c)).toEqual(expected);
    expect(recordOf(c, 40).seq).toBe(40);
  }, CASE_MS);
});

describe('retention of the event journal', () => {
  const DAY = 24 * 3600 * 1000;

  it('keeps the newest RETAIN_ROWS records and removes the older ones on prune', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1', OMC_TASK_JOURNAL_RETAIN_ROWS: '5', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' });
    for (let n = 1; n <= 8; n += 1) await hook(c, listCall('retain-rows', n, { items: itemsTo(n, 'rows') }), environment);
    expect(recordNames(c)).toHaveLength(8);

    L.pruneJournal(environment);

    expect(recordNames(c)).toEqual(['000000000004.json', '000000000005.json', '000000000006.json', '000000000007.json', '000000000008.json']);
  }, CASE_MS);

  it('keeps every fresh record while RETAIN_DAYS protects them, even past RETAIN_ROWS', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1', OMC_TASK_JOURNAL_RETAIN_ROWS: '5', OMC_TASK_JOURNAL_RETAIN_DAYS: '7' });
    for (let n = 1; n <= 8; n += 1) await hook(c, listCall('retain-days', n, { items: itemsTo(n, 'days') }), environment);

    L.pruneJournal(environment);

    expect(recordNames(c)).toHaveLength(8);
  }, CASE_MS);

  it('removes the records older than RETAIN_DAYS when no row floor protects them', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1', OMC_TASK_JOURNAL_RETAIN_ROWS: '0', OMC_TASK_JOURNAL_RETAIN_DAYS: '7' });
    for (let n = 1; n <= 3; n += 1) await hook(c, listCall('retain-age', n, { items: itemsTo(n, 'age') }), environment);

    L.pruneJournal(environment, Date.now() + 8 * DAY);

    expect(recordNames(c)).toEqual([]);
  }, CASE_MS);

  // Records already on disk with the counter at `last`; the hook writes the next number after them.
  const seedJournal = (c, last, numbers) => {
    mkdirSync(journalDir(c), { recursive: true });
    for (const n of numbers) {
      writeFileSync(join(journalDir(c), `${String(n).padStart(12, '0')}.json`), JSON.stringify({ v: 1, seq: n, ts: new Date().toISOString() }));
    }
    writeFileSync(join(journalDir(c), 'seq'), String(last));
  };

  it('prunes by itself when the hook writes record 1000, without a call of prune', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1', OMC_TASK_JOURNAL_RETAIN_ROWS: '2', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' });
    seedJournal(c, 999, [997, 998, 999]);

    await hook(c, listCall('prune-hook', 1, { items: itemsTo(1, 'hook') }), environment);

    expect(recordNames(c)).toEqual(['000000000999.json', '000000001000.json']);
  }, CASE_MS);

  it('does not prune before the hook has written a multiple of 1000 records', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1', OMC_TASK_JOURNAL_RETAIN_ROWS: '2', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' });
    seedJournal(c, 998, [997, 998]);

    await hook(c, listCall('no-prune-hook', 1, { items: itemsTo(1, 'hook') }), environment);

    expect(recordNames(c)).toEqual(['000000000997.json', '000000000998.json', '000000000999.json']);
  }, CASE_MS);

  it.skipIf(process.getuid?.() === 0)('writes the next record from journal/seq without listing the journal directory', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    seedJournal(c, 5, [1, 2, 3, 4, 5]);
    // Listing refused, writing and entering still allowed: a valid journal/seq needs no listing.
    chmodSync(journalDir(c), 0o311);
    try {
      await hook(c, listCall('seq-valid', 1, { items: itemsTo(1, 'seq') }), environment);
    } finally {
      chmodSync(journalDir(c), 0o755);
    }

    expect(existsSync(join(journalDir(c), '000000000006.json'))).toBe(true);
  }, CASE_MS);

  it('numbers the next record after the highest one on disk when journal/seq is missing', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    seedJournal(c, 5, [4, 5]);
    rmSync(join(journalDir(c), 'seq'));

    await hook(c, listCall('seq-missing', 1, { items: itemsTo(1, 'seq') }), environment);

    expect(recordNames(c)).toEqual(['000000000004.json', '000000000005.json', '000000000006.json']);
    expect(recordOf(c, 6).seq).toBe(6);
  }, CASE_MS);

  it('numbers the next record after the highest one on disk when journal/seq is corrupt', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    seedJournal(c, '12\n13', [11, 12]);

    await hook(c, listCall('seq-corrupt', 1, { items: itemsTo(1, 'seq') }), environment);

    expect(recordNames(c)).toEqual(['000000000011.json', '000000000012.json', '000000000013.json']);
    expect(recordOf(c, 13).seq).toBe(13);
  }, CASE_MS);

  it('stops a read at a listed record that cannot be read, and refuses a checkpoint before it', () => {
    const c = fresh();
    seedJournal(c, 3, [1, 2, 3]);
    writeFileSync(join(journalDir(c), '000000000002.json'), 'not json');
    const environment = envFor(c);

    expect(L.readJournal(0, 100, environment)).toMatchObject({ truncated: false, records: [{ seq: 1 }], hole: 2 });
    expect(L.readJournal(1, 100, environment)).toMatchObject({ truncated: true, since: 1, floor: 3, records: [] });
  });

  it('writes no record for a repeated call that leaves the list as it is', async () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const sid = 'journal-repeat';
    const todos = { todos: [{ content: 'Delta', status: 'pending' }] };
    await hook(c, { ...listCall(sid, 1, todos), tool_name: 'TodoWrite' }, environment);
    await hook(c, { ...listCall(sid, 2, todos), tool_name: 'TodoWrite' }, environment);

    expect(recordNames(c)).toEqual(['000000000001.json']);
  }, CASE_MS);

  it('writes no record for a refused call that only settles an older call', () => {
    const c = fresh();
    const environment = envFor(c, { OMC_TASK_JOURNAL: '1' });
    const sid = 'journal-refused';
    const at = Date.now();
    L.recordListCall(listCall(sid, 1, { items: itemsTo(2, 'refused') }), environment, at);
    // Eleven seconds later the first call is settled into the base of the list; the refused call changes no item.
    L.recordListCall(listCall(sid, 2, { done: [9] }), environment, at + 11_000);

    expect(recordNames(c)).toEqual(['000000000001.json']);
  });

  it('reports a checkpoint above the head as truncated, so a reader of a wiped journal resyncs', () => {
    const c = fresh();
    seedJournal(c, 5, [1, 2, 3, 4, 5]);

    expect(L.readJournal(100, 100, envFor(c))).toMatchObject({ truncated: true, since: 100, head: 5, records: [] });
  });

  it('reports a checkpoint below the head as truncated when every record is pruned away, and not the head itself', () => {
    const c = fresh();
    seedJournal(c, 50, []);
    const environment = envFor(c);

    expect(L.readJournal(40, 100, environment)).toMatchObject({ truncated: true, since: 40, floor: 0, head: 50, records: [] });
    expect(L.readJournal(50, 100, environment)).toMatchObject({ truncated: false, since: 50, floor: 0, head: 50, records: [] });
  });

  it('stops a read before a number above the head that is not on disk yet (seq=3), and returns it with the next read', () => {
    const c = fresh();
    // the head is 3: number 4 is being linked, so the listing stops before it
    seedJournal(c, 3, [1, 2, 3, 5]);
    const environment = envFor(c);

    expect(L.readJournal(0, 100, environment)).toMatchObject({ truncated: false, head: 3, records: [{ seq: 1 }, { seq: 2 }, { seq: 3 }] });
    expect(L.readJournal(0, 100, environment).hole).toBeUndefined();
    expect(L.readJournal(3, 100, environment)).toMatchObject({ truncated: false, since: 3, head: 5, records: [] });

    seedJournal(c, 5, [1, 2, 3, 4, 5]);
    expect(L.readJournal(3, 100, environment).records.map((r) => r.seq)).toEqual([4, 5]);
  });

  it('moves the head up to the last record read when journal/seq lags behind it (seq=4, records 1 to 5)', () => {
    const c = fresh();
    seedJournal(c, 4, [1, 2, 3, 4, 5]);
    const environment = envFor(c);

    expect(L.readJournal(4, 100, environment)).toMatchObject({ truncated: false, since: 4, head: 5, records: [{ seq: 5 }] });
  });

  it('reports a number at or below the head that is missing as a hole, not as a write in flight (seq=5)', () => {
    const c = fresh();
    // the head is 5: number 4 cannot be in flight, so it is gone for good
    seedJournal(c, 5, [1, 2, 3, 5]);
    const environment = envFor(c);

    expect(L.readJournal(0, 100, environment)).toMatchObject({ truncated: false, head: 5, hole: 4 });
    expect(L.readJournal(0, 100, environment).records.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(L.readJournal(3, 100, environment)).toMatchObject({ truncated: true, since: 3, floor: 5, records: [] });
  });

  it('reports a number missing at the end of the journal as a hole, after the records before it (seq=5, records 1 to 4)', () => {
    const c = fresh();
    // the head is 5 and record 5 is gone: nothing lists it, so only the head shows the hole
    seedJournal(c, 5, [1, 2, 3, 4]);
    const environment = envFor(c);

    expect(L.readJournal(0, 100, environment)).toMatchObject({ truncated: false, head: 5, hole: 5 });
    expect(L.readJournal(0, 100, environment).records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(L.readJournal(3, 100, environment)).toMatchObject({ truncated: false, head: 5, hole: 5 });
    expect(L.readJournal(3, 100, environment).records.map((r) => r.seq)).toEqual([4]);
  });

  it('refuses a checkpoint right before a missing last record as truncated, with the floor after the head', () => {
    const c = fresh();
    seedJournal(c, 5, [1, 2, 3, 4]);

    expect(L.readJournal(4, 100, envFor(c))).toMatchObject({ truncated: true, since: 4, floor: 6, head: 5, records: [] });
  });

  it('does not report a number above the head as a hole at the end of the journal (a write in flight, seq=4)', () => {
    const c = fresh();
    seedJournal(c, 4, [1, 2, 3, 4]);
    const environment = envFor(c);

    expect(L.readJournal(0, 100, environment).hole).toBeUndefined();
    expect(L.readJournal(4, 100, environment)).toMatchObject({ truncated: false, since: 4, head: 4, records: [] });
  });

  it.skipIf(process.getuid?.() === 0)('reads consecutive records without listing the directory while the next number is on disk', () => {
    const c = fresh();
    seedJournal(c, 5, [1, 2, 3, 4, 5]);
    // Listing refused, reading allowed: a batch that fills its limit from the records on disk needs no listing.
    chmodSync(journalDir(c), 0o311);
    try {
      expect(L.readJournal(0, 3, envFor(c)).records.map((r) => r.seq)).toEqual([1, 2, 3]);
    } finally {
      chmodSync(journalDir(c), 0o755);
    }
  });

  it('keeps reading from the oldest record that a row floor leaves', () => {
    const c = fresh();
    seedJournal(c, 8, [4, 5, 6, 7, 8]);
    const environment = envFor(c);

    expect(L.readJournal(3, 100, environment)).toMatchObject({ truncated: false, head: 8 });
    expect(L.readJournal(3, 100, environment).records.map((r) => r.seq)).toEqual([4, 5, 6, 7, 8]);
    expect(L.readJournal(2, 100, environment)).toMatchObject({ truncated: true, since: 2, floor: 4 });
  });

  it('removes nothing and logs the reason when a retention value is not a whole number', () => {
    const c = fresh();
    seedJournal(c, 3, [1, 2, 3]);
    const environment = envFor(c, { OMC_TASK_JOURNAL_RETAIN_ROWS: '500k', OMC_TASK_JOURNAL_RETAIN_DAYS: '0' });

    expect(L.pruneJournal(environment)).toBe(0);

    expect(recordNames(c)).toHaveLength(3);
    const log = readFileSync(join(c.logs, 'task-list.jsonl'), 'utf8');
    expect(log).toContain('journal_prune_failed');
    expect(log).toContain('OMC_TASK_JOURNAL_RETAIN_ROWS=500k');
  });
});
