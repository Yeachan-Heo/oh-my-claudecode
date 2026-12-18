import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { indexMemSources, openMemStore, searchMem } from '../../src/features/mem-search/index.js';
import { closeEvents, insertObservation, openEvents } from '../../scripts/lib/observation-store.mjs';

describe('observation source of the mem index', () => {
  let root: string;
  const saved = process.env.OMC_OBSERVATIONS;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-obs-source-'));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const db = openEvents(join(root, '.omc'))!;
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
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes the observations of events.db and searches them with kind observation only', () => {
    process.env.OMC_OBSERVATIONS = '1';
    const store = openMemStore(root);

    expect(indexMemSources(store, root)).toBeGreaterThan(0);
    const hits = searchMem(store, { query: 'auth', kind: 'observation' });

    expect(hits).toHaveLength(2);
    expect(hits.every((hit) => hit.kind === 'observation')).toBe(true);
  });

  it('indexes nothing without the switch', () => {
    delete process.env.OMC_OBSERVATIONS;
    const store = openMemStore(root);

    expect(indexMemSources(store, root)).toBe(0);
  });
});
