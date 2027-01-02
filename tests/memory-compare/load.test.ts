/**
 * The small load run: every entry saved by concurrent writers is stored and approved exactly once, and the report has the shape
 * of the full run and holds no entry text. No test here asserts a time, so the result does not depend on how fast the machine is.
 */

import { describe, expect, it } from 'vitest';
import {
  type HookReport,
  runLoad,
  type SearchReport,
  seedQueries,
  type SizeReport,
  textsIn,
  thresholdChecksOf,
  timingOf,
  type WriteRun,
} from './load.js';

describe('timingOf', () => {
  it('takes the nearest-rank median, 90th and 95th percentile and maximum of the measured calls', () => {
    const calls = Array.from({ length: 100 }, (_, index) => index + 1);

    expect(timingOf(calls)).toEqual({ median: 50, p90: 90, p95: 95, max: 100 });
    expect(timingOf([])).toEqual({ median: null, p90: null, p95: null, max: null });
  });
});

describe('thresholdChecksOf', () => {
  const timing = { median: 1, p90: 1, p95: 1, max: 1 };
  const hook: HookReport = { samples: 1, injected: 1, ms: timing, modelTraffic: { requests: 0, texts: 0 } };
  const search: SearchReport = {
    program: 'omc',
    samples: 1,
    ms: timing,
    hits: 1,
    scopeErrors: false,
    modelTraffic: { requests: 0, texts: 0 },
  };
  const writeRun = (overrides: Partial<WriteRun>): WriteRun => ({
    writers: 6,
    writesPerWriter: 10,
    attempted: 60,
    saved: 60,
    errors: 0,
    callMs: timing,
    entriesBefore: 5,
    entriesAfter: 65,
    missing: 0,
    duplicates: 0,
    unapproved: 0,
    ...overrides,
  });
  const sizeOf = (size: number, writeRuns: WriteRun[], scopeErrors = false): SizeReport => ({
    size,
    vectors: false,
    consents: size,
    seedMs: 1,
    embed: null,
    hook,
    start: hook,
    subagent: hook,
    search: { ...search, scopeErrors },
    writeRuns,
  });

  it('passes a run whose saves are all stored and approved once', () => {
    const checks = thresholdChecksOf([
      sizeOf(100, [writeRun({ writers: 6 }), writeRun({ writers: 20, attempted: 200, saved: 200, entriesAfter: 205 })]),
    ]);

    expect(checks).toEqual([
      { rule: 'writes-stored-once', size: 100, vectors: false, writers: 6, passed: true },
      { rule: 'writes-stored-once', size: 100, vectors: false, writers: 20, passed: true },
    ]);
  });

  it('fails a run with a missing entry, a silent replacement or an error', () => {
    const checks = thresholdChecksOf([
      sizeOf(100, [writeRun({ entriesAfter: 64, missing: 1 }), writeRun({ errors: 1, saved: 59 })]),
    ]);

    expect(checks.map((check) => check.passed)).toEqual([false, false]);
  });

  it('checks for scope errors only in a library of 5000 entries or more', () => {
    expect(thresholdChecksOf([sizeOf(1000, [], true)])).toEqual([]);
    expect(thresholdChecksOf([sizeOf(5000, [], true)])).toEqual([
      { rule: 'no-scope-errors', size: 5000, vectors: false, writers: null, passed: false },
    ]);
    expect(thresholdChecksOf([sizeOf(5000, [])])).toEqual([
      { rule: 'no-scope-errors', size: 5000, vectors: false, writers: null, passed: true },
    ]);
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
  it('stores and approves each entry of concurrent writers exactly once, and the report has the shape of the full run', async () => {
    const options = {
      sizes: [3],
      vectors: [true],
      writers: [2, 3],
      writesPerWriter: 2,
      hookSamples: 1,
      searchSamples: 2,
      toolsList: false,
    };
    const report = await runLoad(options);

    expect(report.settings).toEqual(options);
    expect(report.toolsList).toEqual([]);
    expect(report.node).toBe(process.version);
    expect(report.platform).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(report.thresholds).toEqual(thresholdChecksOf(report.sizes));
    expect(report.thresholds).toHaveLength(2);
    expect(report.thresholds.every((check) => check.passed)).toBe(true);
    expect(report.sizes).toHaveLength(1);
    const size = report.sizes[0];
    expect(size.consents).toBe(3);
    expect(size.hook.injected).toBe(1);
    expect(size.start.samples).toBe(1);
    expect(size.start.injected).toBe(1);
    expect(size.start.ms.median).not.toBeNull();
    expect(size.start.modelTraffic).toEqual({ requests: 0, texts: 0 });
    expect(size.subagent.samples).toBe(1);
    expect(size.subagent.injected).toBe(1);
    expect(size.subagent.ms.median).not.toBeNull();
    expect(size.subagent.modelTraffic).toEqual({ requests: 0, texts: 0 });
    expect(size.search.scopeErrors).toBe(false);
    expect(size.search.hits).toBeGreaterThanOrEqual(1);
    expect(size.search.ms.median).not.toBeNull();
    for (const timing of [size.start.ms, size.subagent.ms, size.search.ms]) {
      expect(timing.p90).not.toBeNull();
      expect(timing.max).not.toBeNull();
    }
    expect(size.embed).not.toBeNull();
    expect(size.embed?.buildTexts).toBeGreaterThanOrEqual(3);
    expect(size.embed?.updateTexts).toBeGreaterThanOrEqual(1);
    expect(size.writeRuns).toHaveLength(2);
    for (const run of size.writeRuns) {
      expect(run.errors).toBe(0);
      expect(run.saved).toBe(run.attempted);
      expect(run.entriesAfter - run.entriesBefore).toBe(run.saved);
      expect(run.missing).toBe(0);
      expect(run.duplicates).toBe(0);
      expect(run.unapproved).toBe(0);
    }
    // The report holds numbers and settings only: no text or title of an entry.
    const json = JSON.stringify(report);
    expect(json).not.toContain('Seed entry');
    expect(json).not.toContain('Load entry');
  }, 300_000);
});
