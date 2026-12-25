import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  closeEvents,
  eventsDbPath,
  insertObservation,
  openEvents,
  projectMemRowId,
} from '../../scripts/lib/observation-store.mjs';
import {
  fileObservationRows,
  markShownInSession,
  shownInSession,
  timelineText,
} from '../../scripts/lib/read-gate-history.mjs';

const ON = { OMC_READ_GATE_HISTORY: '1', OMC_OBSERVATIONS: '1' };

describe('read gate observation history (read-gate-history.mjs)', () => {
  let project: string;
  let root: string;
  let file: string;
  let realFile: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'omc-read-gate-history-'));
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    root = join(project, '.omc');
    mkdirSync(join(project, 'src'), { recursive: true });
    file = join(project, 'src', 'big.ts');
    writeFileSync(file, 'export const x = 1;\n');
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past);
    realFile = realpathSync(file);
  });

  afterEach(() => {
    rmSync(project, { recursive: true, force: true });
  });

  function seed(rows: Array<{ title: string; files: string; ts: number }>): number[] {
    const db = openEvents(root)!;
    try {
      return rows.map((row) =>
        insertObservation(db, 's1', row.ts, {
          type: 'decision',
          title: row.title,
          narrative: 'n',
          files: row.files,
          concepts: 'c',
        }),
      );
    } finally {
      closeEvents(db);
    }
  }

  it('returns nothing unless both switches are on', () => {
    seed([{ title: 'one', files: realFile, ts: Date.now() }]);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: { OMC_OBSERVATIONS: '1' }, projectRoot: project })).toBeNull();
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: { OMC_READ_GATE_HISTORY: '1' }, projectRoot: project })).toBeNull();
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON, projectRoot: project })).toHaveLength(1);
  });

  it('lists the observations of the file newest first, with mem ids, and skips other paths', () => {
    const base = Date.now();
    const ids = seed([
      { title: 'first change', files: realFile, ts: base + 1000 },
      { title: 'other file', files: join(project, 'src', 'other.ts'), ts: base + 2000 },
      { title: 'prefix of a longer path', files: `${realFile}.bak`, ts: base + 2500 },
      { title: 'second change', files: `src/unrelated.ts,${realFile}`, ts: base + 3000 },
      { title: 'third change', files: realFile, ts: base + 4000 },
    ]);
    const rows = fileObservationRows({ omcRoot: root, absolutePath: file, env: ON, projectRoot: project });
    const reference = eventsDbPath(root);
    expect(rows).toEqual([
      { id: projectMemRowId(project, 'observation', reference, ids[4]), ts: base + 4000, type: 'decision', title: 'third change' },
      { id: projectMemRowId(project, 'observation', reference, ids[3]), ts: base + 3000, type: 'decision', title: 'second change' },
      { id: projectMemRowId(project, 'observation', reference, ids[0]), ts: base + 1000, type: 'decision', title: 'first change' },
    ]);
  });

  it('returns nothing when the file changed after its newest observation', () => {
    seed([{ title: 'old change', files: realFile, ts: Date.now() }]);
    const later = new Date(Date.now() + 120_000);
    utimesSync(file, later, later);
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON, projectRoot: project })).toBeNull();
  });

  it('returns nothing without a store or for a missing file', () => {
    expect(fileObservationRows({ omcRoot: root, absolutePath: file, env: ON, projectRoot: project })).toBeNull();
    seed([{ title: 'one', files: realFile, ts: Date.now() }]);
    expect(fileObservationRows({ omcRoot: root, absolutePath: join(project, 'nope.ts'), env: ON, projectRoot: project })).toBeNull();
  });

  it('formats at most the budget and at most ten ids in the pointer', () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
      id: `${String(i).padStart(10, '0')}`,
      ts: Date.UTC(2026, 11, 17, 10, i),
      type: 'change',
      title: `title ${i} ${'x'.repeat(200)}`,
    }));
    const text = timelineText(rows, 2000)!;
    expect(text).not.toBeNull();
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(2000);
    expect(text).toContain('Observations of this file');
    expect(text).toContain('2026-12-17T10:00:00.000Z');
    expect(text).toContain('mem_get ids=[');
    const pointer = text.split('\n').pop()!;
    expect(pointer.match(/"[0-9]{10}"/g)?.length ?? 0).toBeLessThanOrEqual(10);
    expect(text.split('\n').filter((line) => line.startsWith('- ')).length).toBeLessThanOrEqual(10);
  });

  it('returns null for no rows', () => {
    expect(timelineText([], 2000)).toBeNull();
    expect(timelineText(null, 2000)).toBeNull();
  });

  it('remembers a timeline once per session and file', () => {
    const stateDir = join(root, 'state');
    expect(shownInSession(stateDir, 's1', realFile)).toBe(false);
    markShownInSession(stateDir, 's1', realFile);
    expect(shownInSession(stateDir, 's1', realFile)).toBe(true);
    expect(shownInSession(stateDir, 's2', realFile)).toBe(false);
  });
});
