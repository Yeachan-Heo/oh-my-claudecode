import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getMem, indexMemSources, openMemStore, searchMem } from '../../src/features/mem-search/index.js';
import { getOmcRoot } from '../../src/lib/worktree-paths.js';
import { observationIndexLines } from '../../scripts/lib/observation-index.mjs';
import {
  closeEvents,
  eventsDbPath,
  insertObservation,
  insertSummary,
  observationRows,
  openEvents,
  projectMemKind,
  projectMemRowId,
} from '../../scripts/lib/observation-store.mjs';

describe('observation source of the mem index', () => {
  let root: string;
  let omcRoot: string;
  const saved = process.env.OMC_OBSERVATIONS;
  const savedStateDir = process.env.OMC_STATE_DIR;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-obs-source-'));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    process.env.OMC_STATE_DIR = join(root, 'state');
    omcRoot = getOmcRoot(root);
    const db = openEvents(omcRoot)!;
    try {
      insertObservation(db, 's1', 1000, { type: 'decision', title: 'auth uses jwt', narrative: 'tokens', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', 2000, { type: 'bugfix', title: 'auth crash fixed', narrative: 'null user', files: 'src/auth.ts', concepts: 'auth' });
    } finally {
      closeEvents(db);
    }
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OMC_OBSERVATIONS;
    else process.env.OMC_OBSERVATIONS = saved;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes the observations of events.db and searches them with kind observation only', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);

    expect(indexMemSources(store, root)).toBeGreaterThan(0);
    const hits = searchMem(store, root, { query: 'auth', kind: 'observation' });

    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.kind === projectMemKind(root, 'observation'))).toBe(true);
  });

  it('indexes nothing without the switch', () => {
    delete process.env.OMC_OBSERVATIONS;
    const store = openMemStore(root);

    expect(indexMemSources(store, root)).toBe(0);
  });

  it('leaves observations out of a default search, and finds summaries with kind summary', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const db = openEvents(omcRoot)!;
    try {
      insertSummary(db, 's1', 3000, { investigated: '', learned: 'auth tokens are cached', completed: '', notes: '' });
    } finally {
      closeEvents(db);
    }
    const store = openMemStore(root);
    indexMemSources(store, root);

    expect(searchMem(store, root, { query: 'auth' })).toEqual([]);
    expect(searchMem(store, root, { query: 'tokens', kind: 'summary' })).toHaveLength(1);
  });

  it('indexes an observation inserted after the first pass while the events database is open', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    expect(indexMemSources(store, root)).toBeGreaterThan(0);

    const db = openEvents(omcRoot, { create: false })!;
    try {
      insertObservation(db, 's1', 3000, { type: 'bugfix', title: 'token refresh fixed', narrative: '', files: '', concepts: '' });
      expect(indexMemSources(store, root)).toBeGreaterThan(0);
      expect(searchMem(store, root, { query: 'refresh', kind: 'observation' })).toHaveLength(1);
    } finally {
      closeEvents(db);
    }
  });

  it('indexes every observation, not only the newest 1000', () => {
    const db = openEvents(omcRoot)!;
    try {
      for (let i = 0; i < 1005; i += 1) {
        insertObservation(db, 's1', 10_000 + i, { type: 'note', title: `bulk ${i}`, narrative: '', files: '', concepts: '' });
      }
    } finally {
      closeEvents(db);
    }
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    indexMemSources(store, root);

    expect(getMem(store, root, projectMemRowId(root, 'observation', eventsDbPath(omcRoot), 1))).not.toBeNull();
  });

  it('gives mem_get the ids that the observation index shows', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);
    indexMemSources(store, root);
    const db = openEvents(omcRoot, { create: false })!;
    let rows: ReturnType<typeof observationRows>;
    try {
      rows = observationRows(db, 50);
    } finally {
      closeEvents(db);
    }

    const index = observationIndexLines(rows, { maxBytes: 9000, reference: eventsDbPath(omcRoot), projectRoot: root });
    const line = index.split('\n').find((text) => /^[0-9a-f]{10} \| /.test(text))!;
    const entry = getMem(store, root, line.split(' | ')[0]);

    expect(entry?.kind).toBe(projectMemKind(root, 'observation'));
    expect(entry?.text).toContain(rows[0].title);
  });
});
