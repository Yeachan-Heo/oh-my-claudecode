import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease } from '../../scripts/lib/auto-memory-store.mjs';
import { parseObserverOutput, runObserver } from '../../scripts/lib/observer.mjs';
import {
  appendEvent,
  callsUsed,
  closeEvents,
  observationRows,
  openEvents,
  pendingEvents,
  summaryRows,
} from '../../scripts/lib/observation-store.mjs';

const ON = { OMC_OBSERVATIONS: '1' };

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

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-observer-'));
    omcRoot = join(root, '.omc');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function seed(session: string, count: number) {
    const db = openEvents(omcRoot)!;
    try {
      for (let i = 0; i < count; i += 1) {
        appendEvent(db, { session, ts: 1000 + i, tool: 'Bash', paths: null, command: `cmd ${i}`, exit_code: 0, result_tail: '' });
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

  it('batches 20 events per call and stops at the call limit, leaving 5 events pending', async () => {
    seed('s1', 25);
    const runModel = vi.fn(async () => answer(observationXml(1)));

    await runObserver({ omcRoot, directory: root, env: { ...ON, OMC_OBSERVER_MAX_CALLS: '1' }, runModel, isOff: noOff });

    expect(runModel).toHaveBeenCalledTimes(1);
    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(5);
      expect(callsUsed(db, 's1')).toBe(1);
    } finally {
      closeEvents(db);
    }
  });

  it('leaves the events pending when the model call fails, and still counts the call', async () => {
    seed('s1', 2);
    const runModel = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'boom', error: null, timedOut: false }));

    await runObserver({ omcRoot, directory: root, env: ON, runModel, isOff: noOff });

    const db = openEvents(omcRoot, { create: false })!;
    try {
      expect(pendingEvents(db, 's1', 50)).toHaveLength(2);
      expect(callsUsed(db, 's1')).toBe(1);
    } finally {
      closeEvents(db);
    }
  });

  it('skips the excluded session and off-record sessions', async () => {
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
      expect(pendingEvents(db, 'off', 50)).toHaveLength(2);
      expect(pendingEvents(db, 'other', 50)).toHaveLength(0);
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
});
