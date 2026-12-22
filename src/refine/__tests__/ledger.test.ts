import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertRubricUnchanged,
  beginPair,
  correctRubric,
  initRun,
  loadRun,
  loadRunRubric,
  runStatus,
  stopRun,
} from '../ledger.js';

const T0 = new Date('2026-12-18T10:00:00.000Z');

let root: string;
let target: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-ledger-'));
  target = join(root, 'plan.md');
  writeFileSync(target, '# Plan\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function start(overrides: Partial<Parameters<typeof initRun>[0]> = {}) {
  return initRun({ runsRoot: join(root, '.omc', 'refine'), target, profile: 'plan', now: T0, ...overrides });
}

// Returns the RefineError code thrown by fn, or undefined when fn does not throw.
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code ?? 'other';
  }
  return undefined;
}

describe('refine run ledger', () => {
  it('copies the original and freezes the rubric at init', () => {
    const run = start();
    expect(readFileSync(join(run.dir, 'original.md'), 'utf8')).toBe('# Plan\n');
    expect(existsSync(join(run.dir, 'rubric.json'))).toBe(true);
    expect(existsSync(join(run.dir, 'rubric.lock'))).toBe(true);
    expect(loadRunRubric(run.dir).aggregateTarget).toBe(95);
  });

  it('sets one absolute deadline from --max-minutes', () => {
    const run = start({ maxMinutes: 30 });
    expect(run.deadline).toBe('2026-12-18T10:30:00.000Z');
  });

  it('rejects a second begin with the same pair id', () => {
    const run = start();
    beginPair(run.dir, 'p1', T0);
    expect(codeOf(() => beginPair(run.dir, 'p1', T0))).toBe('duplicate-pair');
  });

  it('refuses the eighth pair with --max-calls 14 and stops the run on budget', () => {
    const run = start({ maxCalls: 14 });
    for (let i = 1; i <= 7; i += 1) beginPair(run.dir, `p${i}`, T0);
    expect(codeOf(() => beginPair(run.dir, 'p8', T0))).toBe('budget');
    expect(loadRun(run.dir).stop?.reason).toBe('budget');
  });

  it('refuses a pair after the absolute deadline', () => {
    const run = start({ maxMinutes: 30 });
    const after = new Date(T0.getTime() + 31 * 60_000);
    expect(codeOf(() => beginPair(run.dir, 'late', after))).toBe('time');
  });

  it('blocks further pairs after a stop', () => {
    const run = start();
    stopRun(run.dir, 'stopped', T0);
    expect(codeOf(() => beginPair(run.dir, 'p2', T0))).toBe('stopped');
  });

  it('reports the same limits and deadline after an interruption without any model call', () => {
    const run = start({ maxCalls: 14, maxMinutes: 30 });
    beginPair(run.dir, 'p1', T0);
    const status = runStatus(run.dir, new Date(T0.getTime() + 60_000));
    expect(status.deadline).toBe(run.deadline);
    expect(status.maxCalls).toBe(14);
    expect(status.callsUsed).toBe(2);
    expect(status.callsRemaining).toBe(12);
    expect(status.stop).toBeUndefined();
  });

  it('refuses a changed rubric unless it is recorded as a correction', () => {
    const run = start();
    const current = loadRunRubric(run.dir);
    const changed = {
      ...current,
      criteria: current.criteria.map((criterion, index) =>
        index === 0 ? { ...criterion, weight: criterion.weight + 1 } : criterion,
      ),
    };
    expect(codeOf(() => assertRubricUnchanged(run.dir, current))).toBeUndefined();
    expect(codeOf(() => assertRubricUnchanged(run.dir, changed))).toBe('rubric-changed');
  });

  it('refuses a run whose run.json rubric hash disagrees with rubric.lock', () => {
    const run = start();
    const runJsonPath = join(run.dir, 'run.json');
    const saved = JSON.parse(readFileSync(runJsonPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(runJsonPath, JSON.stringify({ ...saved, rubricSha256: '0'.repeat(64) }));
    expect(codeOf(() => assertRubricUnchanged(run.dir, loadRunRubric(run.dir)))).toBe('rubric-changed');
  });

  it('requires the previous sha256 for a correction and keeps the old rubric version', () => {
    const run = start();
    const current = loadRunRubric(run.dir);
    const changed = {
      ...current,
      criteria: current.criteria.map((criterion, index) =>
        index === 0 ? { ...criterion, weight: criterion.weight + 1 } : criterion,
      ),
    };
    expect(
      codeOf(() => correctRubric(run.dir, { prevSha256: '0'.repeat(64), reason: 'weights', rubric: changed, now: T0 })),
    ).toBe('rubric-correction-mismatch');

    correctRubric(run.dir, { prevSha256: run.rubricSha256, reason: 'weights', rubric: changed, now: T0 });
    const after = loadRun(run.dir);
    expect(after.rubricSha256).not.toBe(run.rubricSha256);
    expect(after.rescoreRequired).toEqual(['original']);
    expect(existsSync(join(run.dir, 'rubric-v1.json'))).toBe(true);

    expect(
      codeOf(() => correctRubric(run.dir, { prevSha256: after.rubricSha256, reason: 'same', rubric: changed, now: T0 })),
    ).toBe('rubric-unchanged');
  });
});
