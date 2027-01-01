/**
 * The small load run: every entry saved by concurrent writers is stored and approved exactly once. No test here asserts a
 * time, so the result does not depend on how fast the machine is.
 */

import { describe, expect, it } from 'vitest';
import { runLoad, seedQueries, textsIn, timingOf } from './load.js';

describe('timingOf', () => {
  it('takes the nearest-rank median and 95th percentile of the measured calls', () => {
    const calls = Array.from({ length: 100 }, (_, index) => index + 1);

    expect(timingOf(calls)).toEqual({ median: 50, p95: 95 });
    expect(timingOf([])).toEqual({ median: null, p95: null });
  });
});

describe('seedQueries', () => {
  it('gives one distinct query per sample, and each names a seed of the library', () => {
    const queries = seedQueries(1000, 20);
    expect(new Set(queries).size).toBe(20);
    for (const query of queries) {
      const seed = Number(query.split(' ').pop());
      expect(Number.isInteger(seed) && seed >= 0 && seed < 1000).toBe(true);
    }
  });
});

describe('textsIn', () => {
  it('counts the items of the text arrays of a JSON request body', () => {
    expect(textsIn(JSON.stringify({ input: ['a', 'b', 'c'] }))).toBe(3);
    expect(textsIn(JSON.stringify({ input: 'one' }))).toBe(1);
    expect(textsIn(JSON.stringify({ messages: [{ role: 'user' }] }))).toBe(1);
    expect(textsIn(undefined)).toBe(0);
    expect(textsIn('not json')).toBe(0);
  });
});

describe('library load, small run', () => {
  it('stores and approves each entry of concurrent writers exactly once, and the hook injects an approved entry', async () => {
    const report = await runLoad({
      sizes: [3],
      vectors: [true],
      writers: [2, 3],
      writesPerWriter: 2,
      hookSamples: 1,
      searchSamples: 2,
      toolsList: false,
    });

    expect(report.sizes).toHaveLength(1);
    const size = report.sizes[0];
    expect(size.consents).toBe(3);
    expect(size.hook.injected).toBe(1);
    expect(size.search.scopeErrors).toBe(false);
    expect(size.search.hits).toBeGreaterThanOrEqual(1);
    expect(size.search.ms.median).not.toBeNull();
    expect(size.embed).not.toBeNull();
    expect(size.embed?.buildTexts).toBeGreaterThanOrEqual(3);
    expect(size.embed?.updateTexts).toBeGreaterThanOrEqual(1);
    expect(size.writeRuns).toHaveLength(2);
    for (const run of size.writeRuns) {
      expect(run.errors).toEqual([]);
      expect(run.saved).toBe(run.attempted);
      expect(run.entriesAfter - run.entriesBefore).toBe(run.saved);
      expect(run.missing).toEqual([]);
      expect(run.duplicates).toEqual([]);
      expect(run.unapproved).toEqual([]);
    }
  }, 300_000);
});
