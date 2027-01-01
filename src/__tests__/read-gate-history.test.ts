import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeStore } from '../../scripts/lib/fts-store.mjs';
// @ts-expect-error the observation capture is a standalone JavaScript module without a declaration file
import { captureObservation } from '../../scripts/lib/observation-capture.mjs';
// @ts-expect-error the observer is a standalone JavaScript module without a declaration file
import { IDLE_CLOSE_MS, runObserver } from '../../scripts/lib/observer.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import {
  fileObservationRows,
  HISTORY_CONTEXT_BYTES,
  markShownInSession,
  shownInSession,
  timelineText,
} from '../../scripts/lib/read-gate-history.mjs';
import { getMem, indexMemSources, openMemStore } from '../features/mem-search/index.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

const ON = { OMC_READ_GATE_HISTORY: '1', OMC_OBSERVATIONS: '1' };
const noOff = async () => false;

const answer = (text: string) => ({
  code: 0,
  stdout: JSON.stringify({ type: 'result', is_error: false, result: text }),
  stderr: '',
  error: null,
  timedOut: false,
});

describe('read gate observation history (read-gate-history.mjs)', () => {
  let project: string;
  let root: string;
  let holder: string;
  let file: string;
  let realFile: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'omc-read-gate-history-'));
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    root = getOmcRoot(project);
    mkdirSync(join(project, 'src'), { recursive: true });
    file = join(project, 'src', 'big.ts');
    writeFileSync(file, 'export const x = 1;\n');
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past);
    realFile = realpathSync(file);
    holder = mkdtempSync(join(tmpdir(), 'omc-read-gate-link-'));
    symlinkSync(project, join(holder, 'linked'));
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(holder, { recursive: true, force: true });
  });

  // One tool call on `filePath` captured by the hook, then one observer run that stores `files` as the model wrote it.
  async function observe(title: string, filePath: string, files: string): Promise<void> {
    const xml = `<observation><type>decision</type><title>${title}</title><narrative>n</narrative>`
      + `<files>${files}</files><concepts>c</concepts></observation><skip_summary/>`;
    await captureObservation(
      { session_id: `session ${title}`, tool_name: 'Read', tool_input: { file_path: filePath } },
      { env: ON, omcRoot: root, isOff: noOff },
    );
    // A live session waits for a full batch; a `now` past the idle bound closes it. Observations keep the time of their events.
    await runObserver({
      omcRoot: root, directory: project, env: ON, now: Date.now() + IDLE_CLOSE_MS, runModel: async () => answer(xml), isOff: noOff,
    });
  }

  it('returns nothing unless both switches are on', async () => {
    await observe('first change', file, realFile);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: { OMC_OBSERVATIONS: '1' } })).toBeNull();
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: { OMC_READ_GATE_HISTORY: '1' } })).toBeNull();
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON })).toHaveLength(1);
  });

  it('lists the observations of the file newest first and skips other paths', async () => {
    const other = join(project, 'src', 'other.ts');
    await observe('first change', file, file);
    await observe('other file', other, other);
    await observe('prefix of a longer path', `${file}.bak`, `${file}.bak`);
    await observe('second change', file, `src/unrelated.ts, ${file}`);
    await observe('third change', file, realFile);

    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: ON });
    expect(rows?.map((row) => row.title)).toEqual(['third change', 'second change', 'first change']);
    expect(rows?.every((row) => row.type === 'decision' && /^[0-9a-f]{10}$/.test(row.id))).toBe(true);
  });

  it('lists at most ten observations of the file, the newest ones', async () => {
    for (let i = 0; i < 12; i++) await observe(`change ${i}`, file, file);

    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: ON });
    expect(rows?.map((row) => row.title)).toEqual(Array.from({ length: 10 }, (_, i) => `change ${11 - i}`));
  });

  it('matches the file as the tool call gave it, relative to the project, and by realpath', async () => {
    const linked = join(holder, 'linked');
    const linkedFile = join(linked, 'src', 'big.ts');
    await observe('as given', linkedFile, linkedFile);
    await observe('relative', linkedFile, 'src/big.ts');
    await observe('realpath', linkedFile, realFile);

    const rows = fileObservationRows({ omcRoot: root, absolutePath: linkedFile, projectRoot: linked, env: ON });
    expect(rows?.map((row) => row.title).sort()).toEqual(['as given', 'realpath', 'relative']);
  });

  it('returns nothing when the file changed after its newest observation', async () => {
    await observe('old change', file, file);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: ON })).toHaveLength(1);
    const later = new Date(Date.now() + 120_000);
    utimesSync(file, later, later);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: ON })).toBeNull();
  });

  it('returns nothing without a store or for a missing file', async () => {
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON })).toBeNull();
    await observe('one', file, file);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON })).toHaveLength(1);
    expect(fileObservationRows({ omcRoot: root, absolutePath: join(project, 'nope.ts'), env: ON })).toBeNull();
  });

  it('leaves the observations of an off-record session out', async () => {
    const jev = join(holder, 'jev');
    await observe('off record title', file, file);
    setOffRecord({ sessionId: 'session off record title', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    await observe('on record title', file, file);
    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: { ...ON, OMC_JEV_LOG_DIR: jev } });
    expect(rows?.map((row) => row.title)).toEqual(['on record title']);
  });

  it('keeps the ten newest on-record observations when off-record ones are newer', async () => {
    const jev = join(holder, 'jev');
    for (let i = 0; i < 10; i++) await observe(`change ${i}`, file, file);
    await observe('off one', file, file);
    await observe('off two', file, file);
    setOffRecord({ sessionId: 'session off one', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    setOffRecord({ sessionId: 'session off two', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jev });
    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: { ...ON, OMC_JEV_LOG_DIR: jev } });
    expect(rows?.map((row) => row.title)).toEqual(Array.from({ length: 10 }, (_, i) => `change ${9 - i}`));
  });

  it('gives mem_get the ids of the timeline, and each id reads the title of its observation', async () => {
    await observe('Choice A', file, file);
    await observe('Choice B', file, file);
    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, projectRoot: project, env: ON });
    expect(rows).toHaveLength(2);

    // mem_get indexes the sources before it reads (withIndex in mem-tools.ts); the timeline ids must still read after that.
    vi.stubEnv('OMC_OBSERVATIONS', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(holder, 'claude'));
    let store: ReturnType<typeof openMemStore> = null;
    try {
      // getMem reads an observation only when the project holds a transcript of its session.
      const transcripts = join(holder, 'claude', 'projects', encodeProjectPath(project));
      mkdirSync(transcripts, { recursive: true });
      for (const [name, sessionId] of [['a', 'session Choice A'], ['b', 'session Choice B']]) {
        writeFileSync(join(transcripts, `${name}.jsonl`), `${JSON.stringify({
          type: 'user', sessionId, timestamp: '2026-12-01T09:00:00.000Z', cwd: project, message: { role: 'user', content: 'hello' },
        })}\n`);
      }
      store = openMemStore(project);
      expect(store).not.toBeNull();
      indexMemSources(store!, project);
      expect(getMem(store!, project, rows![0].id)?.text).toContain('Choice B');
      expect(getMem(store!, project, rows![1].id)?.text).toContain('Choice A');
    } finally {
      closeStore(store);
      vi.unstubAllEnvs();
    }
  });

  it('lists at most ten ids for short titles', () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      id: String(i).padStart(10, '0'),
      ts: Date.UTC(2026, 11, 17, 10, i),
      type: 'change',
      title: `title ${i}`,
    }));
    const text = timelineText(rows, 2000)!;
    const lines = text.split('\n').filter((line) => line.startsWith('- '));
    expect(lines).toHaveLength(10);
    const pointer = text.split('\n').pop()!;
    expect(pointer.match(/"[0-9]{10}"/g)).toEqual(rows.slice(0, 10).map((row) => `"${row.id}"`));
  });

  it('keeps the timeline within the byte budget for long titles', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: String(i).padStart(10, '0'),
      ts: Date.UTC(2026, 11, 17, 10, i),
      type: 'change',
      title: `${i} ${'ż'.repeat(120)}`,
    }));
    const text = timelineText(rows, HISTORY_CONTEXT_BYTES)!;
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(HISTORY_CONTEXT_BYTES);
    const lines = text.split('\n').filter((line) => line.startsWith('- '));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(10);
    const pointer = text.split('\n').pop()!;
    expect(pointer.match(/"[0-9]{10}"/g)).toHaveLength(lines.length);
  });

  it('returns null for no rows', () => {
    expect(timelineText([], 2000)).toBeNull();
    expect(timelineText(null, 2000)).toBeNull();
  });

  it('remembers a timeline once per session and file', () => {
    const stateDir = join(root, 'state');
    const other = join(project, 'src', 'other.ts');
    expect(shownInSession(stateDir, 's1', realFile)).toBe(false);
    markShownInSession(stateDir, 's1', realFile);
    expect(shownInSession(stateDir, 's1', realFile)).toBe(true);
    expect(shownInSession(stateDir, 's1', other)).toBe(false);
    expect(shownInSession(stateDir, 's2', realFile)).toBe(false);
  });
});
