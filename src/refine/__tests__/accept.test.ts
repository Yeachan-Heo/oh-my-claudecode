import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { baselineOf, judgeRound, recordAssessment, stopReason, type ScoredJudge } from '../accept.js';
import type { JudgeAssessment } from '../judges.js';
import { beginPair, initRun, loadRunRubric } from '../ledger.js';

type Assessment = { pairId: string; sha256: string; judges: JudgeAssessment[] };

// A judge result as scored by scoreRubric: only the fields the acceptance rule reads.
function judge(aggregate: number, extra: Partial<ScoredJudge> = {}): ScoredJudge {
  return {
    aggregate,
    verdict: 'fail',
    failingCriteria: [] as string[],
    unverifiedCriteria: [] as string[],
    blockers: 0,
    ...extra,
  };
}

const base = baselineOf([judge(70), judge(74)]);

describe('round acceptance', () => {
  it('keeps a candidate when the conservative score rises and the judge gap is 8', () => {
    const result = judgeRound({ incumbent: base, judges: [judge(82), judge(90)], guardsPassed: true });
    expect(result.kept).toBe(true);
    expect(result.conservative).toBe(82);
    expect(result.progress).toBe(true);
  });

  it('allows a judge gap of exactly 10 and rejects a gap of 12', () => {
    expect(judgeRound({ incumbent: base, judges: [judge(90), judge(80)], guardsPassed: true }).kept).toBe(true);
    const wide = judgeRound({ incumbent: base, judges: [judge(92), judge(80)], guardsPassed: true });
    expect(wide.kept).toBe(false);
    expect(wide.reason).toBe('disagreement');
  });

  it('rejects a higher sum that drops a criterion below the minimum', () => {
    const result = judgeRound({
      incumbent: base,
      judges: [judge(88, { failingCriteria: ['Clarity'] }), judge(90, { failingCriteria: ['Clarity'] })],
      guardsPassed: true,
    });
    expect(result.kept).toBe(false);
    expect(result.progress).toBe(false);
    expect(result.reason).toBe('criterion-minimum');
  });

  it('treats a null criterion as unverified and does not keep the candidate', () => {
    const result = judgeRound({
      incumbent: base,
      judges: [judge(90, { verdict: 'unverified', unverifiedCriteria: ['Accessibility'] }), judge(90)],
      guardsPassed: true,
    });
    expect(result.verdict).toBe('unverified');
    expect(result.kept).toBe(false);
    expect(result.progress).toBe(false);
  });

  it('counts a tie as no progress', () => {
    const result = judgeRound({ incumbent: base, judges: [judge(70), judge(70)], guardsPassed: true });
    expect(result.kept).toBe(false);
    expect(result.progress).toBe(false);
    expect(result.reason).toBe('no-gain');
  });

  it('does not keep a candidate whose guards fail', () => {
    const result = judgeRound({ incumbent: base, judges: [judge(90), judge(90)], guardsPassed: false });
    expect(result.kept).toBe(false);
    expect(result.reason).toBe('guards');
  });

  it('does not keep a candidate that adds blockers', () => {
    const result = judgeRound({
      incumbent: base,
      judges: [judge(90, { blockers: 1 }), judge(90, { blockers: 0 })],
      guardsPassed: true,
    });
    expect(result.kept).toBe(false);
    expect(result.reason).toBe('blockers');
  });

  it('stops with stall after two consecutive rounds without progress', () => {
    expect(stopReason([{ progress: false }, { progress: false }], 5)).toBe('stall');
    expect(stopReason([{ progress: true }, { progress: false }], 5)).toBeUndefined();
  });

  it('stops with rounds when the round limit is reached', () => {
    const rows = Array.from({ length: 5 }, () => ({ progress: true }));
    expect(stopReason(rows, 5)).toBe('rounds');
  });
});

describe('recording an assessment', () => {
  let root: string;
  let candidate: string;
  let runDir: string;

  // A judge pair is reserved (beginPair) before its assessment is recorded, as the judge command does.
  const record = (options: Parameters<typeof recordAssessment>[0]) => {
    beginPair(options.runDir, options.assessment.pairId);
    return recordAssessment(options);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'refine-accept-'));
    candidate = join(root, 'candidate.md');
    writeFileSync(candidate, 'candidate text\n');
    runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
    // Round 0 is the original: every criterion at 3, aggregate 75, so later rounds have an incumbent.
    const baseline: Assessment = {
      pairId: 'p0',
      sha256: sha(candidate),
      judges: [
        { provider: 'claude', ok: true, criteria: allScores(3), blockers: [] },
        { provider: 'codex', ok: true, criteria: allScores(3), blockers: [] },
      ],
    };
    record({ runDir, round: 0, candidatePath: candidate, assessment: baseline, guardsPassed: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const names = () => loadRunRubric(runDir).criteria.map((criterion) => criterion.name);
  const allScores = (score: number | null) =>
    names().map((name) => ({ id: name, score, evidence: 'e', reason: 'r' }));

  it('rejects an assessment with a single judge response', () => {
    const one: Assessment = {
      pairId: 'p1',
      sha256: sha(candidate),
      judges: [{ provider: 'claude', ok: true, criteria: allScores(4), blockers: [] }],
    };
    expect(() =>
      record({ runDir, round: 1, candidatePath: candidate, assessment: one, guardsPassed: true }),
    ).toThrow(/two judge/);
  });

  it('rejects an assessment whose sha256 does not match the candidate bytes', () => {
    const two: Assessment = {
      pairId: 'p1',
      sha256: '0'.repeat(64),
      judges: [
        { provider: 'claude', ok: true, criteria: allScores(4), blockers: [] },
        { provider: 'codex', ok: true, criteria: allScores(4), blockers: [] },
      ],
    };
    expect(() =>
      record({ runDir, round: 1, candidatePath: candidate, assessment: two, guardsPassed: true }),
    ).toThrow(/sha256/);
  });

  it('marks target_met only when the scored bytes match the delivered file', () => {
    // A copy with bytes of its own: a copy with the incumbent's bytes is no progress (see the unchanged-copy rule).
    const delivered = join(root, 'delivered.md');
    writeFileSync(delivered, 'a delivered copy\n');
    const two: Assessment = {
      pairId: 'p1',
      sha256: sha(delivered),
      judges: [
        { provider: 'claude', ok: true, criteria: allScores(4), blockers: [] },
        { provider: 'codex', ok: true, criteria: allScores(4), blockers: [] },
      ],
    };
    const row = record({ runDir, round: 1, candidatePath: delivered, assessment: two, guardsPassed: true });
    expect(row.targetMet).toBe(true);
    expect(row.kept).toBe(true);
  });

  it('treats a judge that returned no score as incomplete, not as a score', () => {
    const incomplete: Assessment = {
      pairId: 'p2',
      sha256: sha(candidate),
      judges: [
        { provider: 'claude', ok: true, criteria: allScores(4), blockers: [] },
        { provider: 'codex', ok: false, error: 'timeout' },
      ],
    };
    const row = record({ runDir, round: 1, candidatePath: candidate, assessment: incomplete, guardsPassed: true });
    expect(row.verdict).toBe('incomplete');
    expect(row.kept).toBe(false);
    expect(row.progress).toBe(false);
  });
});
