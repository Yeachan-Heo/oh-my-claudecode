import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease } from '../../scripts/lib/auto-memory-store.mjs';
import { closeStore } from '../../scripts/lib/fts-store.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { parseObserverOutput, runObserver } from '../../scripts/lib/observer.mjs';
import {
  appendEvent,
  callsUsed,
  closeEvents,
  eventsDbPath,
  markSessionEnded,
  memRowId,
  observationRows,
  openEvents,
  pendingEvents,
  sessionSummaryRows,
  summaryRows,
  upsertExtract,
} from '../../scripts/lib/observation-store.mjs';
import { getMem, indexMemSources, openMemStore, searchMem } from '../../src/features/mem-search/index.js';
import { encodeProjectPath } from '../../src/utils/encode-project-path.js';
import { getOmcRoot } from '../../src/lib/worktree-paths.js';

const ON = { OMC_OBSERVATIONS: '1' };

// indexMemSources reads the observation and summary rows only while OMC_OBSERVATIONS is 1 in the process environment.
function withObservations<T>(run: () => T): T {
  const saved = process.env.OMC_OBSERVATIONS;
  process.env.OMC_OBSERVATIONS = '1';
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env.OMC_OBSERVATIONS;
    else process.env.OMC_OBSERVATIONS = saved;
  }
}
const DAY = 24 * 60 * 60 * 1000;

const observationXml = (count: number) => Array.from({ length: count }, (_, i) =>
  `<observation><type>decision</type><title>Choice ${i}</title><narrative>why ${i}</narrative><files>src/a.ts</files><concepts>auth</concepts></observation>`).join('\n');

const answer = (text: string) => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: text }), stderr: '', error: null, timedOut: false });

describe('observer output parsing', () => {
  it('reads every observation block with its fields', () => {
    const parsed = parseObserverOutput(`${observationXml(3)}\n<summary><learned>the cache key</learned></summary>`);

    expect(parsed.observations).toHaveLength(3);
    expect(parsed.observations[0]).toMatchObject({ type: 'decision', title: 'Choice 0', narrative: 'why 0', files: 'src/a.ts', concepts: 'auth' });
    expect(parsed.summaryStatus).toBe('stored');
    expect(parsed.summary).toMatchObject({ learned: 'the cache key', investigated: '', completed: '', notes: '' });
  });

  it('stores no summary when the summary has only a title', () => {
    const parsed = parseObserverOutput('<summary><title>Session</title></summary>');

    expect(parsed.summary).toBeNull();
    expect(parsed.summaryStatus).toBe('missing_progress_content');
  });

  it('treats a CDATA field of blanks as no content', () => {
    const parsed = parseObserverOutput('<summary><learned><![CDATA[ ]]></learned></summary>');

    expect(parsed.summary).toBeNull();
    expect(parsed.summaryStatus).toBe('missing_progress_content');
  });

  it('stores a summary with one plain field', () => {
    expect(parseObserverOutput('<summary><learned>x</learned></summary>').summaryStatus).toBe('stored');
  });

  it('honours the skip_summary sentinel', () => {
    const parsed = parseObserverOutput(`${observationXml(1)}<skip_summary/><summary><learned>x</learned></summary>`);

    expect(parsed.summary).toBeNull();
    expect(parsed.summaryStatus).toBe('skipped');
    expect(parsed.observations).toHaveLength(1);
  });
});

describe('observer run', () => {
  let root: string;
  let omcRoot: string;
  let savedClaudeConfigDir: string | undefined;
  let savedStateDir: string | undefined;

  // Each test has its own state root and Claude config dir, so no test sees another test's events, calls or leases.
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-observer-')));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
    process.env.OMC_STATE_DIR = join(root, 'state');
    omcRoot = getOmcRoot(root);
  });

  afterEach(() => {
    if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // The transcript of a session of root. The mem index owns a session's observation rows only when this transcript exists.
  function writeSessionTranscript(session: string) {
    const projects = join(root, 'claude', 'projects', encodeProjectPath(root));
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${session}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: session, timestamp: '2026-12-01T10:00:00.000Z', cwd: root, message: { role: 'user', content: 'start' } })}\n`);
  }

  function seed(session: string, count: number, ts = 1000) {
    const db = openEvents(omcRoot)!;
    try {
      for (let i = 0; i < count; i += 1) {
        appendEvent(db, { session, ts: ts + i, tool: 'Bash', paths: null, command: `cmd ${i}`, exit_code: 0, result_tail: '' });
      }
    } finally {
      closeEvents(db);
    }
  }

  const noOff = async () => false;

  it('does nothing without the switch', async () => {
    seed('s1', 3);
    const runModel = vi.fn();

    const result = await runObserver({ omcRoot, directory: root, env: {}, runModel, isOff: noOff });

    expect(result.status).toBe('off');
    expect(runModel).not.toHaveBeenCalled();
  });

  it('turns three events into three observations and marks the events processed', async () => {
    seed('s1', 3);
    const runModel = vi.fn(async () => answer(`${observationXml(3)}<summary><learned>x</learned></summary>`));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(observationRows(db, 50)).toHaveLength(3);
      expect(summaryRows(db, 50)).toHaveLength(1);
      expect(pendingEvents(db, 's1', 50)).toHaveLength(0);
    } finally {
      closeEvents(db);
    }
  });

  it('sends a prompt whose first line is the observer marker', async () => {
    seed('s1', 1);
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(runModel.mock.calls[0][0].prompt.split('\n')[0]).toBe('[OMC OBSERVER]');
  });

  it('batches 20 events per call and stops at the call limit, dropping the 5 events past it', async () => {
    seed('s1', 25);
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: { ...ON, OMC_OBSERVER_MAX_CALLS: '1' }, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(0);
      expect(callsUsed(db, 's1')).toBe(1);
    } finally {
      closeEvents(db);
    }
  });

  it('leaves the events pending when the model call fails, without spending the call budget', async () => {
    seed('s1', 2);
    const runModel = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'boom', error: null, timedOut: false }));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(2);
      expect(callsUsed(db, 's1')).toBe(0);
    } finally {
      closeEvents(db);
    }
  });

  it('skips the excluded session and drops the events of an off-record session', async () => {
    seed('current', 2);
    seed('off', 2);
    seed('other', 2);
    const runModel = vi.fn(async () => answer(observationXml(1)));
    const isOff = async (session: string) => session === 'off';

    await runObserver({ omcRoot, directory: root, env: ON, exclude: 'current', runModel, isOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 'current', 50)).toHaveLength(2);
      expect(db.prepare('SELECT COUNT(*) AS n FROM events WHERE session = ?').get('off')).toEqual({ n: 0 });
      expect(pendingEvents(db, 'other', 50)).toHaveLength(0);
    } finally {
      closeEvents(db);
    }
  });

  it('renews the lease before each model call and stops when another owner took it', async () => {
    seed('s1', 25);
    const leaseFile = join(omcRoot, 'state', 'observations', 'lease.json');
    const runModel = vi.fn(async () => {
      writeFileSync(leaseFile, JSON.stringify({ owner: 'other-process', expiresAt: Date.now() + 600_000 }));
      return answer(observationXml(1));
    });

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(leaseFile, 'utf8')).owner).toBe('other-process');
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(5);
    } finally {
      closeEvents(db);
    }
  });

  it('stamps the observations with the time of the last event of the batch', async () => {
    seed('s1', 3);
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now: Date.UTC(2030, 0, 1) });

    const db = openEvents(omcRoot, { create: false })!;
    try {
      const rows = observationRows(db, 50);
      expect(rows).toHaveLength(1);
      expect(rows[0].ts).toBe(1002);
    } finally {
      closeEvents(db);
    }
  });

  it('removes processed events older than seven days and keeps the recent ones', async () => {
    const now = Date.now();
    const db = openEvents(omcRoot)!;
    try {
      appendEvent(db, { session: 's1', ts: now - 8 * DAY, tool: 'Bash', paths: null, command: 'old', exit_code: null, result_tail: '' });
      appendEvent(db, { session: 's1', ts: now - DAY, tool: 'Bash', paths: null, command: 'recent', exit_code: null, result_tail: '' });
      db.prepare('UPDATE events SET processed = 1').run();
    } finally {
      closeEvents(db);
    }
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now });

    const after = openEvents(omcRoot, { create: false })!;
    try {
      expect(after.prepare('SELECT command FROM events').all()).toEqual([{ command: 'recent' }]);
    } finally {
      closeEvents(after);
    }
  });

  it('stores the observations under the ids that mem_get reads', async () => {
    seed('s1', 3);
    writeSessionTranscript('s1');
    const runModel = vi.fn(async () => answer(observationXml(3)));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    const db = openEvents(omcRoot, { create: false })!;
    let rows: ReturnType<typeof observationRows>;
    try {
      rows = observationRows(db, 50);
    } finally {
      closeEvents(db);
    }
    const reference = eventsDbPath(omcRoot);
    const store = openMemStore(root);
    try {
      withObservations(() => indexMemSources(store, root));
      const hits = searchMem(store, root, { query: 'Choice', kind: 'observation', limit: 10 });
      expect(hits.map((hit) => hit.id).sort()).toEqual(rows.map((row) => memRowId('observation', reference, row.id)).sort());
      expect(getMem(store, root, memRowId('observation', reference, rows[0].id))?.text).toContain('Choice');
    } finally {
      closeStore(store);
    }
  });

  it('marks the batch processed and stores nothing for an answer without observation blocks', async () => {
    seed('s1', 2);
    const runModel = vi.fn(async () => answer('Sorry, I cannot do that.'));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(observationRows(db, 50)).toHaveLength(0);
      expect(pendingEvents(db, 's1', 50)).toHaveLength(0);
      expect(callsUsed(db, 's1')).toBe(1);
    } finally {
      closeEvents(db);
    }
  });

  it('holds a live session partial batch until it is full, and processes a session that has ended', async () => {
    const now = Date.now();
    seed('live', 3, now);
    seed('ended', 3, now);
    const setup = openEvents(omcRoot)!;
    try {
      markSessionEnded(setup, 'ended');
    } finally {
      closeEvents(setup);
    }
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 'live', 50)).toHaveLength(3);
      expect(pendingEvents(db, 'ended', 50)).toHaveLength(0);
    } finally {
      closeEvents(db);
    }
  });

  it('holds a live session at its call limit and keeps its events', async () => {
    const now = Date.now();
    seed('s1', 45, now);
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: { ...ON, OMC_OBSERVER_MAX_CALLS: '1' }, runModel, isOff: noOff, now });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(25);
      expect(callsUsed(db, 's1')).toBe(1);
    } finally {
      closeEvents(db);
    }
  });

  it('pauses a session after each failed call, doubling the pause up to an hour, and keeps its events', async () => {
    const now = Date.now();
    const MINUTE = 60 * 1000;
    seed('s1', 20, now);
    const runModel = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'boom', error: null, timedOut: false }));
    const runAt = (minutes: number) => runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now: now + minutes * MINUTE });

    await runAt(0); // first failure: the pause is 5 minutes
    await runAt(4);
    expect(runModel).toHaveBeenCalledTimes(1);
    await runAt(5); // second failure: the pause is 10 minutes, so the next call is due at minute 15
    await runAt(14);
    expect(runModel).toHaveBeenCalledTimes(2);
    await runAt(15); // third failure: the pause is 20 minutes, due at minute 35
    await runAt(34);
    expect(runModel).toHaveBeenCalledTimes(3);
    await runAt(35); // fourth failure: the pause is 40 minutes, due at minute 75
    expect(runModel).toHaveBeenCalledTimes(4);

    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(20);
      expect(callsUsed(db, 's1')).toBe(0);
    } finally {
      closeEvents(db);
    }
  });

  it('keeps the events of a closed session through failed calls, and removes them once they are seven days old', async () => {
    const now = Date.now();
    seed('s1', 2, now - 2 * 60 * 60 * 1000);
    const runModel = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'boom', error: null, timedOut: false }));
    const runAt = (ms: number) => runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now: now + ms });

    await runAt(0);
    await runAt(5 * 60 * 1000);
    expect(runModel).toHaveBeenCalledTimes(2);
    const kept = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(kept, 's1', 50)).toHaveLength(2);
    } finally {
      closeEvents(kept);
    }

    await runAt(8 * DAY);
    expect(runModel).toHaveBeenCalledTimes(2);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(0);
      expect(callsUsed(db, 's1')).toBe(0);
    } finally {
      closeEvents(db);
    }
    expect(readFileSync(join(omcRoot, 'state', 'observations', 'observer.log'), 'utf8')).toContain('aged_out');
  });

  it('removes only the events past the retention when a failing session has old and new events, and processes the new ones', async () => {
    const now = Date.now();
    const MINUTE = 60 * 1000;
    const db = openEvents(omcRoot)!;
    try {
      appendEvent(db, { session: 's1', ts: now - 8 * DAY, tool: 'Bash', paths: null, command: 'old', exit_code: null, result_tail: '' });
      appendEvent(db, { session: 's1', ts: now - 2 * MINUTE, tool: 'Bash', paths: null, command: 'fresh-1', exit_code: null, result_tail: '' });
      appendEvent(db, { session: 's1', ts: now - MINUTE, tool: 'Bash', paths: null, command: 'fresh-2', exit_code: null, result_tail: '' });
      markSessionEnded(db, 's1');
    } finally {
      closeEvents(db);
    }
    const failing = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'boom', error: null, timedOut: false }));
    await runObserver({ omcRoot, directory: root, env: ON, runModel: failing, isOff: noOff, now });
    expect(failing).toHaveBeenCalledTimes(1);

    const runModel = vi.fn(async () => answer(observationXml(1)));
    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff, now: now + 6 * MINUTE });

    expect(runModel).toHaveBeenCalledTimes(1);
    const after = openEvents(omcRoot, { create: false })!;
    try {
      expect(after.prepare('SELECT command, processed FROM events ORDER BY id').all()).toEqual([
        { command: 'fresh-1', processed: 1 },
        { command: 'fresh-2', processed: 1 },
      ]);
      expect(observationRows(after, 50)).toHaveLength(1);
    } finally {
      closeEvents(after);
    }
    expect(readFileSync(join(omcRoot, 'state', 'observations', 'observer.log'), 'utf8')).toContain('aged_out');
  });

  it('masks a key and a private block in the model answer before they are stored and indexed', async () => {
    seed('s1', 1);
    writeSessionTranscript('s1');
    const runModel = vi.fn(async () => answer('<observation><type>decision</type><title>key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA</title><narrative>token <private>hidden detail</private> kept</narrative><files>a.ts</files><concepts>auth</concepts></observation><summary><learned>sk-ant-api03-BBBBBBBBBBBBBBBBBBBB and <private>hidden learning</private></learned></summary>'));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    let observation: ReturnType<typeof observationRows>[number] | undefined;
    let summary: ReturnType<typeof summaryRows>[number] | undefined;
    const db = openEvents(omcRoot, { create: false })!;
    try {
      observation = observationRows(db, 50)[0];
      summary = summaryRows(db, 50)[0];
    } finally {
      closeEvents(db);
    }
    const reference = eventsDbPath(omcRoot);
    const store = openMemStore(root);
    let indexed = '';
    try {
      withObservations(() => indexMemSources(store, root));
      indexed = [getMem(store, root, memRowId('observation', reference, observation!.id))?.text, getMem(store, root, memRowId('summary', reference, summary!.id))?.text].join('\n');
    } finally {
      closeStore(store);
    }
    const stored = JSON.stringify([observation, summary]) + indexed;
    expect(indexed).toContain('kept');
    expect(indexed).toContain('learned:');
    expect(stored).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    expect(stored).not.toContain('BBBBBBBBBBBBBBBBBBBB');
    expect(stored).not.toContain('hidden');
    expect(observation!.narrative).toContain('kept');
    expect(summary!.learned).toContain('sk-ant-');
  });

  it('without the switch, a batch and its processed mark are written in one transaction', async () => {
    seed('s1', 2);
    const trigger = openEvents(omcRoot)!;
    try {
      trigger.prepare("CREATE TRIGGER interrupt_mark BEFORE UPDATE OF processed ON events BEGIN SELECT RAISE(ABORT, 'interrupted'); END;").run();
    } finally {
      closeEvents(trigger);
    }

    await expect(runObserver({ omcRoot, directory: root, env: ON, runModel: vi.fn(async () => answer(observationXml(2))), isOff: noOff })).rejects.toThrow('interrupted');
    const interrupted = openEvents(omcRoot, { create: false })!;
    try {
      expect(observationRows(interrupted, 50)).toHaveLength(0);
      interrupted.prepare('DROP TRIGGER interrupt_mark').run();
    } finally {
      closeEvents(interrupted);
    }

    const runModel = vi.fn(async () => answer(observationXml(2)));
    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(observationRows(db, 50)).toHaveLength(2);
      expect(pendingEvents(db, 's1', 50)).toHaveLength(0);
    } finally {
      closeEvents(db);
    }
  });

  it('reports busy and calls nothing while another observer holds the lease', async () => {
    seed('s1', 2);
    acquireLease(join(omcRoot, 'state', 'observations'), 'other-process', Date.now());
    const runModel = vi.fn(async () => answer(observationXml(1)));

    const result = await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    expect(result.status).toBe('busy');
    expect(runModel).not.toHaveBeenCalled();
  });

  it('writes a missing_progress_content line to the observer log without the text', async () => {
    seed('s1', 1);
    const runModel = vi.fn(async () => answer(`${observationXml(1)}<summary><title>only a title</title></summary>`));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    const log = readFileSync(join(omcRoot, 'state', 'observations', 'observer.log'), 'utf8');
    expect(log).toContain('missing_progress_content');
    expect(log).not.toContain('only a title');
    expect(existsSync(join(omcRoot, 'state', 'observations', 'lease.json'))).toBe(false);
  });

  describe('under OMC_MEMORY=1', () => {
    const MEMORY = { ...ON, OMC_MEMORY: '1' };
    let queueRoot: string;

    // The memory location of the repository is its own .omc (not the state root), so the observations and summaries live apart from the event queue.
    beforeEach(() => {
      delete process.env.OMC_STATE_DIR;
      queueRoot = join(root, 'queue');
    });

    function seedQueue(omc: string, session: string, count: number, ts = 1000) {
      const db = openEvents(omc)!;
      try {
        for (let i = 0; i < count; i += 1) {
          appendEvent(db, { session, ts: ts + i, tool: 'Bash', paths: null, command: `cmd ${i}`, exit_code: 0, result_tail: '' });
        }
      } finally {
        closeEvents(db);
      }
    }

    async function storedRecord(session: string) {
      const store = openEvents((await memoryOmcRoot(root))!, { create: false })!;
      try {
        return sessionSummaryRows(store, { sessions: [session] })[0];
      } finally {
        closeEvents(store);
      }
    }

    async function storedBatches(session: string) {
      return (await storedRecord(session))?.batches ?? [];
    }

    async function storedObservationTitles(session: string) {
      const store = openEvents((await memoryOmcRoot(root))!, { create: false })!;
      try {
        return observationRows(store, 1000).filter((row) => row.session === session).map((row) => row.title).sort();
      } finally {
        closeEvents(store);
      }
    }

    async function deleteStoredObservations() {
      const store = openEvents((await memoryOmcRoot(root))!, { create: false })!;
      try {
        store.prepare('DELETE FROM observations').run();
      } finally {
        closeEvents(store);
      }
    }

    // Writes to the checkout's event database the way an older version did, with the same statements.
    function oldWrite(sql: string, ...params: Array<string | number>) {
      const queue = openEvents(queueRoot)!;
      try {
        queue.prepare(sql).run(...params);
      } finally {
        closeEvents(queue);
      }
    }

    const OLD_OBSERVATION = 'INSERT INTO observations (session, ts, type, title, narrative, files, concepts) VALUES (?, ?, ?, ?, ?, ?, ?)';
    const OLD_SUMMARY = 'INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES (?, ?, ?, ?, ?, ?)';

    function addWorktree(): string {
      execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], {
        cwd: root,
        stdio: 'ignore',
        env: { ...process.env, GIT_AUTHOR_NAME: 'omc test', GIT_AUTHOR_EMAIL: 'omc-test@example.invalid', GIT_COMMITTER_NAME: 'omc test', GIT_COMMITTER_EMAIL: 'omc-test@example.invalid' },
      });
      const worktree = join(root, 'checkout');
      execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: root, stdio: 'ignore' });
      return worktree;
    }

    it('keeps the observations and summaries of a worktree after the worktree is removed', async () => {
      const worktree = addWorktree();
      const worktreeRoot = join(worktree, '.omc');
      seedQueue(worktreeRoot, 's1', 2);
      expect(await memoryOmcRoot(worktree)).toBe(await memoryOmcRoot(root));

      const result = await runObserver({
        omcRoot: worktreeRoot,
        directory: worktree,
        env: MEMORY,
        isOff: noOff,
        runModel: vi.fn(async () => answer(`${observationXml(2)}<summary><learned>kept after removal</learned></summary>`)),
      });

      expect(result).toMatchObject({ status: 'done', summaries: 1 });
      rmSync(worktree, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'prune'], { cwd: root, stdio: 'ignore' });
      expect(existsSync(worktreeRoot)).toBe(false);
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['kept after removal']);
      expect(await storedObservationTitles('s1')).toEqual(['Choice 0', 'Choice 1']);
    });

    it('asks for observations only when an extract owns the session, and stores no summary of the model', async () => {
      const store = openEvents((await memoryOmcRoot(root))!)!;
      try {
        upsertExtract(store, 's1', 500, root, 'the extract text');
      } finally {
        closeEvents(store);
      }
      seedQueue(queueRoot, 's1', 2);
      const runModel = vi.fn(async (_input: { role: string }) => answer(`${observationXml(2)}<summary><learned>model summary</learned></summary>`));

      const result = await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      expect(runModel.mock.calls[0][0].role).toContain('Do not write a summary element');
      expect(result).toMatchObject({ status: 'done', summaries: 0, observations: 2 });
      expect(await storedRecord('s1')).toMatchObject({ producer: 'extract', extract: 'the extract text', batches: [] });
      expect(await storedObservationTitles('s1')).toEqual(['Choice 0', 'Choice 1']);
      const queue = openEvents(queueRoot, { create: false })!;
      try {
        expect(observationRows(queue, 50)).toHaveLength(0);
      } finally {
        closeEvents(queue);
      }
    });

    it('refuses the answer of a model call during which the session went off-record', async () => {
      seedQueue(queueRoot, 's1', 2);
      let off = false;
      const runModel = vi.fn(async () => {
        off = true;
        return answer(`${observationXml(2)}<summary><learned>late</learned></summary>`);
      });

      const result = await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: async () => off });

      expect(runModel).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ status: 'done', summaries: 0, observations: 0 });
      expect(await storedBatches('s1')).toEqual([]);
      expect(await storedObservationTitles('s1')).toEqual([]);
      const queue = openEvents(queueRoot, { create: false })!;
      try {
        expect(observationRows(queue, 50)).toHaveLength(0);
        expect(pendingEvents(queue, 's1', 50)).toHaveLength(0);
      } finally {
        closeEvents(queue);
      }
      expect(readFileSync(join(queueRoot, 'state', 'observations', 'observer.log'), 'utf8')).toContain('off_record_refused');
    });

    it('stores a batch once when the run is interrupted between the store write and the processed mark', async () => {
      seedQueue(queueRoot, 's1', 2);
      const text = `${observationXml(2)}<summary><learned>once</learned></summary>`;
      const trigger = openEvents(queueRoot)!;
      try {
        trigger.prepare("CREATE TRIGGER interrupt_mark BEFORE UPDATE OF processed ON events BEGIN SELECT RAISE(ABORT, 'interrupted'); END;").run();
      } finally {
        closeEvents(trigger);
      }

      await expect(runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel: vi.fn(async () => answer(text)), isOff: noOff })).rejects.toThrow('interrupted');

      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['once']);
      expect(await storedObservationTitles('s1')).toEqual(['Choice 0', 'Choice 1']);
      const interrupted = openEvents(queueRoot, { create: false })!;
      try {
        expect(pendingEvents(interrupted, 's1', 50)).toHaveLength(2);
        expect(observationRows(interrupted, 50)).toHaveLength(0);
        interrupted.prepare('DROP TRIGGER interrupt_mark').run();
      } finally {
        closeEvents(interrupted);
      }

      const runModel = vi.fn(async () => answer(text));
      const result = await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      // The batch is in the store already: the next run marks its events and calls the model for nothing.
      expect(runModel).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'done', summaries: 0 });
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['once']);
      expect(await storedObservationTitles('s1')).toEqual(['Choice 0', 'Choice 1']);
      const queue = openEvents(queueRoot, { create: false })!;
      try {
        expect(observationRows(queue, 50)).toHaveLength(0);
        expect(pendingEvents(queue, 's1', 50)).toHaveLength(0);
      } finally {
        closeEvents(queue);
      }
    });

    it('keeps a folder outside git apart from the queue its folders share, so no folder reads another folder\'s events', async () => {
      // Folders outside git fall back to one state root: its queue and its old rows hold the events of every such folder, with no folder on them.
      const sharedState = join(root, 'shared-state');
      const shared = join(sharedState, 'non-git');
      process.env.OMC_STATE_DIR = sharedState;
      const env = { ...MEMORY, OMC_STATE_DIR: sharedState };
      const folderA = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-folder-a-')));
      const folderB = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-folder-b-')));
      try {
        seedQueue(shared, 'a1', 2);
        const old = openEvents(shared)!;
        try {
          old.prepare(OLD_OBSERVATION).run('a1', 100, 'decision', 'Old A', 'n', 'src/a.ts', 'auth');
          old.prepare(OLD_SUMMARY).run('a1', 100, '', 'a-learned', '', '');
        } finally {
          closeEvents(old);
        }
        // Folder B queues its own events in its memory location, where its observer reads them.
        seedQueue((await memoryOmcRoot(folderB))!, 'b1', 2);
        const runModel = vi.fn(async () => answer(`${observationXml(2)}<summary><learned>b-learned</learned></summary>`));

        const result = await runObserver({ omcRoot: shared, directory: folderB, env, runModel, isOff: noOff });

        expect(result).toMatchObject({ status: 'done', batches: 1, summaries: 1 });
        expect(runModel).toHaveBeenCalledTimes(1);
        const store = openEvents((await memoryOmcRoot(folderB))!, { create: false })!;
        try {
          expect(sessionSummaryRows(store, { sessions: ['b1'] })[0].batches.map((batch: { learned: string }) => batch.learned)).toEqual(['b-learned']);
          expect(sessionSummaryRows(store, { sessions: ['a1'] })).toEqual([]);
          expect(observationRows(store, 1000).filter((row) => row.session === 'a1')).toEqual([]);
        } finally {
          closeEvents(store);
        }
        // The shared queue is left as it was: its events are pending and its old row is not copied.
        const queue = openEvents(shared, { create: false })!;
        try {
          expect(pendingEvents(queue, 'a1', 50)).toHaveLength(2);
          expect(observationRows(queue, 50).filter((row) => row.session === 'a1')).toHaveLength(1);
        } finally {
          closeEvents(queue);
        }
        // Folder A has no queue of its own, and the shared one is not read into its memory either.
        expect(await runObserver({ omcRoot: shared, directory: folderA, env, runModel, isOff: noOff })).toMatchObject({ status: 'idle' });
        expect(runModel).toHaveBeenCalledTimes(1);
      } finally {
        rmSync(folderA, { recursive: true, force: true });
        rmSync(folderB, { recursive: true, force: true });
      }
    });

    it('copies the batches of an old worktree once, and a second import writes nothing', async () => {
      const queue = openEvents(queueRoot)!;
      try {
        const insert = queue.prepare('INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES (?, ?, ?, ?, ?, ?)');
        insert.run('s1', 100, '', 'first', '', '');
        insert.run('s1', 200, '', 'second', '', '');
      } finally {
        closeEvents(queue);
      }
      const runModel = vi.fn();

      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['first', 'second']);

      const again = await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });
      expect(again.status).toBe('done');
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['first', 'second']);
      expect(runModel).not.toHaveBeenCalled();
    });

    it('copies the observations of an old checkout once, and does not read them again after the copy', async () => {
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Old one', 'old', 'src/a.ts', 'auth');
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Old two', 'old', 'src/a.ts', 'auth');
      const runModel = vi.fn();

      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });
      expect(await storedObservationTitles('s1')).toEqual(['Old one', 'Old two']);

      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });
      expect(await storedObservationTitles('s1')).toEqual(['Old one', 'Old two']);

      // A completed copy reads nothing: rows removed from the store are not copied again.
      await deleteStoredObservations();
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });
      expect(await storedObservationTitles('s1')).toEqual([]);
      expect(runModel).not.toHaveBeenCalled();
    });

    it('copies the rows an older version appends to the checkout after a copy', async () => {
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Old one', 'old', 'src/a.ts', 'auth');
      oldWrite(OLD_SUMMARY, 's1', 100, '', 'first', '', '');
      const runModel = vi.fn();
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      oldWrite(OLD_OBSERVATION, 's1', 200, 'decision', 'Appended', 'new', 'src/b.ts', 'auth');
      oldWrite(OLD_SUMMARY, 's1', 200, '', 'appended', '', '');
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      expect(await storedObservationTitles('s1')).toEqual(['Appended', 'Old one']);
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['first', 'appended']);
      expect(runModel).not.toHaveBeenCalled();
    });

    it('does not copy the old observations of an off-record session', async () => {
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Kept', 'n', 'src/a.ts', 'auth');
      oldWrite(OLD_OBSERVATION, 'off', 100, 'decision', 'Hidden', 'n', 'src/a.ts', 'auth');

      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel: vi.fn(), isOff: async (session) => session === 'off' });

      expect(await storedObservationTitles('s1')).toEqual(['Kept']);
      expect(await storedObservationTitles('off')).toEqual([]);
    });

    it('copies a checkout database that was replaced from its first row', async () => {
      oldWrite(OLD_SUMMARY, 's1', 100, '', 'first', '', '');
      oldWrite(OLD_SUMMARY, 's1', 200, '', 'second', '', '');
      const runModel = vi.fn();
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      // The checkout is rebuilt: its rows are new and its ids start again, below the copy's mark.
      const queue = openEvents(queueRoot)!;
      try {
        queue.prepare('DELETE FROM summaries').run();
        queue.prepare("DELETE FROM sqlite_sequence WHERE name = 'summaries'").run();
      } finally {
        closeEvents(queue);
      }
      oldWrite(OLD_SUMMARY, 's1', 300, '', 'replaced', '', '');
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel, isOff: noOff });

      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['first', 'second', 'replaced']);
    });

    it('an interrupted copy stores nothing, and the next run copies every row once', async () => {
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Old one', 'n', 'src/a.ts', 'auth');
      oldWrite(OLD_OBSERVATION, 's1', 100, 'decision', 'Old two', 'n', 'src/a.ts', 'auth');
      oldWrite(OLD_SUMMARY, 's1', 100, '', 'first', '', '');
      const store = openEvents((await memoryOmcRoot(root))!)!;
      try {
        store.prepare("CREATE TRIGGER interrupt_copy BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT, 'interrupted'); END;").run();
      } finally {
        closeEvents(store);
      }

      await expect(runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel: vi.fn(), isOff: noOff })).rejects.toThrow('interrupted');
      expect(await storedObservationTitles('s1')).toEqual([]);
      expect(await storedBatches('s1')).toEqual([]);

      const repaired = openEvents((await memoryOmcRoot(root))!)!;
      try {
        repaired.prepare('DROP TRIGGER interrupt_copy').run();
      } finally {
        closeEvents(repaired);
      }
      await runObserver({ omcRoot: queueRoot, directory: root, env: MEMORY, runModel: vi.fn(), isOff: noOff });

      expect(await storedObservationTitles('s1')).toEqual(['Old one', 'Old two']);
      expect((await storedBatches('s1')).map((batch) => batch.learned)).toEqual(['first']);
    });
  });
});

describe('observation queue of two folders outside git', () => {
  const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'observation-capture.mjs');
  const noOff = async () => false;
  const observerEnv = { OMC_OBSERVATIONS: '1', OMC_MEMORY: '1' };
  let base: string;
  let sharedState: string;
  let folderA: string;
  let folderB: string;
  let savedStateDir: string | undefined;

  // Both folders sit outside git and share one state root (OMC_STATE_DIR), the case the memory location must keep apart.
  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-two-folders-')));
    sharedState = join(base, 'state');
    folderA = join(base, 'folder-a');
    folderB = join(base, 'folder-b');
    mkdirSync(folderA);
    mkdirSync(folderB);
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = sharedState;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(base, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // The environment of one hook run: the test's own switches only, so the developer's OMC_* variables do not leak in.
  function hookEnv(memory: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith('OMC_')) delete env[name];
    }
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.CLAUDE_PROJECT_DIR;
    return {
      ...env,
      OMC_OBSERVATIONS: '1',
      OMC_STATE_DIR: sharedState,
      OMC_JEV_LOG_DIR: join(base, 'jev'),
      CLAUDE_CONFIG_DIR: join(base, 'claude'),
      ...(memory ? { OMC_MEMORY: '1' } : {}),
    };
  }

  // One PostToolUse payload through the real capture hook, run in `cwd`.
  function runHook(cwd: string, session: string, env: NodeJS.ProcessEnv) {
    const payload = { session_id: session, cwd, tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'ok', stderr: '', exit_code: 0 } };
    const result = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), env, cwd, encoding: 'utf8' });
    expect(result.status).toBe(0);
  }

  function pendingIn(omc: string, session: string): number {
    const db = openEvents(omc, { create: false });
    if (!db) return 0;
    try {
      return pendingEvents(db, session, 50).length;
    } finally {
      closeEvents(db);
    }
  }

  function titlesIn(omc: string, session: string): string[] {
    const db = openEvents(omc, { create: false });
    if (!db) return [];
    try {
      return observationRows(db, 1000).filter((row) => row.session === session).map((row) => row.title).sort();
    } finally {
      closeEvents(db);
    }
  }

  it('under OMC_MEMORY=1 the hook event of a folder is observed by that folder only', async () => {
    const memoryA = (await memoryOmcRoot(folderA))!;
    const memoryB = (await memoryOmcRoot(folderB))!;
    runHook(folderA, 'a1', hookEnv(true));

    // The event is queued in folder A's own location, not in the queue the two folders share.
    expect(pendingIn(memoryA, 'a1')).toBe(1);
    expect(pendingIn(join(sharedState, 'non-git'), 'a1')).toBe(0);
    const queueA = openEvents(memoryA, { create: false })!;
    try {
      markSessionEnded(queueA, 'a1');
    } finally {
      closeEvents(queueA);
    }

    const runModel = vi.fn(async () => answer(observationXml(1)));
    const resultA = await runObserver({ omcRoot: await resolveOmcStateRoot(folderA), directory: folderA, env: { ...observerEnv, OMC_STATE_DIR: sharedState }, runModel, isOff: noOff });

    expect(resultA).toMatchObject({ status: 'done', observations: 1 });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(pendingIn(memoryA, 'a1')).toBe(0);
    expect(titlesIn(memoryA, 'a1')).toEqual(['Choice 0']);

    // Folder B has no queue of its own, so its observer reads nothing and folder A's observation stays in folder A.
    const resultB = await runObserver({ omcRoot: await resolveOmcStateRoot(folderB), directory: folderB, env: { ...observerEnv, OMC_STATE_DIR: sharedState }, runModel, isOff: noOff });

    expect(resultB).toMatchObject({ status: 'idle' });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(pendingIn(memoryB, 'a1')).toBe(0);
    expect(titlesIn(memoryB, 'a1')).toEqual([]);
  });

  it('without OMC_MEMORY=1 the hook event goes to the shared queue, as before', () => {
    runHook(folderA, 'a1', hookEnv(false));

    expect(pendingIn(join(sharedState, 'non-git'), 'a1')).toBe(1);
    expect(existsSync(join(folderA, '.omc'))).toBe(false);
  });

  // Marks a session ended in its queue, so that its observer takes the events of the session as those of a closed one.
  function endSession(omc: string, session: string): void {
    const db = openEvents(omc, { create: false })!;
    try {
      markSessionEnded(db, session);
    } finally {
      closeEvents(db);
    }
  }

  it('under OMC_MEMORY=1 an event from a subfolder is observed in the folder of CLAUDE_PROJECT_DIR', async () => {
    const sub = join(folderA, 'sub');
    mkdirSync(sub);
    const projectEnv = { CLAUDE_PROJECT_DIR: folderA };
    const memoryA = (await memoryOmcRoot(folderA))!;
    // The subfolder is outside git as well: the hook run there queues the event where the project folder's observer reads it.
    runHook(sub, 'a2', { ...hookEnv(true), ...projectEnv });

    expect(pendingIn(memoryA, 'a2')).toBe(1);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
    endSession(memoryA, 'a2');

    // The observer of the subfolder reads the same queue and stores the observation in the same folder.
    const runModel = vi.fn(async () => answer(observationXml(1)));
    const result = await runObserver({
      omcRoot: await resolveOmcStateRoot(sub),
      directory: sub,
      env: { ...observerEnv, ...projectEnv, OMC_STATE_DIR: sharedState },
      runModel,
      isOff: noOff,
    });

    expect(result).toMatchObject({ status: 'done', observations: 1 });
    expect(runModel).toHaveBeenCalledTimes(1);
    expect(pendingIn(memoryA, 'a2')).toBe(0);
    expect(titlesIn(memoryA, 'a2')).toEqual(['Choice 0']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('under OMC_MEMORY=1 an event from a subfolder is observed with the memory mode chosen in the folder of CLAUDE_PROJECT_DIR', async () => {
    const sub = join(folderA, 'sub');
    mkdirSync(sub);
    mkdirSync(join(folderA, '.omc'));
    writeFileSync(join(folderA, '.omc', 'memory-mode.json'), '{"mode":"knowledge"}');
    const knowledgeRole: string = JSON.parse(readFileSync(new URL('../../templates/memory-modes/knowledge.json', import.meta.url), 'utf8')).role;
    const projectEnv = { CLAUDE_PROJECT_DIR: folderA };
    const memoryA = (await memoryOmcRoot(folderA))!;
    runHook(sub, 'a3', { ...hookEnv(true), ...projectEnv });
    endSession(memoryA, 'a3');

    // The subfolder has no mode file of its own: its observer takes the mode of the folder that owns the queue.
    const runModel = vi.fn(async () => answer(observationXml(1)));
    await runObserver({
      omcRoot: await resolveOmcStateRoot(sub),
      directory: sub,
      env: { ...observerEnv, ...projectEnv, OMC_STATE_DIR: sharedState },
      runModel,
      isOff: noOff,
    });

    expect(runModel).toHaveBeenCalledTimes(1);
    expect(runModel.mock.calls[0][0].role).toContain(knowledgeRole);
  });

  describe('under a home directory that is a git repository', () => {
    let savedHome: string | undefined;
    let savedUserProfile: string | undefined;
    // Creating a symlink needs a privilege on Windows, so the symlink case is skipped there.
    const itWithSymlink = process.platform === 'win32' ? it.skip : it;

    // The folders sit inside the home directory, which is a repository. Each folder is outside git of its own, and both share the state
    // root of the repository: that shared queue is read by neither folder.
    async function keepsFoldersApart(): Promise<void> {
      const memoryA = (await memoryOmcRoot(folderA))!;
      const memoryB = (await memoryOmcRoot(folderB))!;
      const repositoryQueue = await resolveOmcStateRoot(folderA);
      runHook(folderA, 'a1', hookEnv(true));

      expect(pendingIn(memoryA, 'a1')).toBe(1);
      expect(pendingIn(repositoryQueue, 'a1')).toBe(0);
      endSession(memoryA, 'a1');

      const runModel = vi.fn(async () => answer(observationXml(1)));
      const env = { ...observerEnv, OMC_STATE_DIR: sharedState };
      const resultA = await runObserver({ omcRoot: await resolveOmcStateRoot(folderA), directory: folderA, env, runModel, isOff: noOff });

      expect(resultA).toMatchObject({ status: 'done', observations: 1 });
      expect(titlesIn(memoryA, 'a1')).toEqual(['Choice 0']);

      const resultB = await runObserver({ omcRoot: await resolveOmcStateRoot(folderB), directory: folderB, env, runModel, isOff: noOff });

      expect(resultB).toMatchObject({ status: 'idle' });
      expect(runModel).toHaveBeenCalledTimes(1);
      expect(titlesIn(memoryB, 'a1')).toEqual([]);
    }

    beforeEach(() => {
      savedHome = process.env.HOME;
      savedUserProfile = process.env.USERPROFILE;
      const home = join(base, 'home');
      mkdirSync(home);
      execFileSync('git', ['init', '-q'], { cwd: home, stdio: 'ignore' });
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      folderA = join(home, 'folder-a');
      folderB = join(home, 'folder-b');
      mkdirSync(folderA);
      mkdirSync(folderB);
    });

    afterEach(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
    });

    it('under OMC_MEMORY=1 each folder queues and observes its own events', () => keepsFoldersApart());

    itWithSymlink('keeps the folders apart when the home directory is reached through a symlink', () => {
      const link = join(base, 'home-link');
      symlinkSync(join(base, 'home'), link);
      process.env.HOME = link;
      process.env.USERPROFILE = link;
      folderA = join(link, 'folder-a');
      folderB = join(link, 'folder-b');
      return keepsFoldersApart();
    });
  });
});
