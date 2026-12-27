import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { baselineOf, judgeRound, recordAssessment, stopReason, type ScoredJudge } from '../accept.js';
import type { JudgeAssessment } from '../judges.js';
import { beginPair, correctRubric, initRun, loadRun, loadRunRubric, runStatus } from '../ledger.js';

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

  it.each([-1, 1.5])('refuses round %s, which is neither the original (0) nor a whole candidate round', (round) => {
    const two: Assessment = {
      pairId: `p-round-${round}`,
      sha256: sha(candidate),
      judges: [
        { provider: 'claude', ok: true, criteria: allScores(4), blockers: [] },
        { provider: 'codex', ok: true, criteria: allScores(4), blockers: [] },
      ],
    };
    expect(() => record({ runDir, round, candidatePath: candidate, assessment: two, guardsPassed: true })).toThrow(/round must be 0 or more/);
  });

  it('refuses a null judge result as invalid-assessment, not as a TypeError', () => {
    const withNull: Assessment = {
      pairId: 'p1',
      sha256: sha(candidate),
      judges: [null, { provider: 'codex', ok: true, criteria: allScores(4), blockers: [] }] as unknown as JudgeAssessment[],
    };
    let code: string | undefined;
    try {
      record({ runDir, round: 1, candidatePath: candidate, assessment: withNull, guardsPassed: true });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe('invalid-assessment');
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
    expect(loadRun(runDir).stop?.reason).toBe('target_met');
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

  const ok = (score: number) => ({ provider: 'claude', ok: true as const, criteria: allScores(score), blockers: [] });
  const okPair = (score: number) => [ok(score), { ...ok(score), provider: 'codex' }];
  // Scores of 3 and 4 alternate: above the baseline of 75, below the goal of 95, so a kept copy is not a target_met stop.
  const mixed = () => ({
    provider: 'claude',
    ok: true as const,
    criteria: names().map((name, index) => ({ id: name, score: index % 2 === 0 ? 4 : 3, evidence: 'e', reason: 'r' })),
    blockers: [],
  });
  const mixedPair = () => [mixed(), { ...mixed(), provider: 'codex' }];
  const writeDraft = (name: string, text: string) => {
    const path = join(root, name);
    writeFileSync(path, text);
    return path;
  };

  it('stops with stall after two candidate rounds in a row without progress', () => {
    for (const round of [1, 2]) {
      const path = writeDraft(`stall-${round}.md`, `draft ${round}\n`);
      record({ runDir, round, candidatePath: path, assessment: { pairId: `stall-${round}`, sha256: sha(path), judges: okPair(3) }, guardsPassed: true });
    }
    expect(loadRun(runDir).stop?.reason).toBe('stall');
  });

  it('stops at the round limit when an incomplete candidate round is the last one', () => {
    const dir = initRun({ runsRoot: join(root, 'limit'), target: candidate, profile: 'plan', maxRounds: 2 }).dir;
    record({ runDir: dir, round: 0, candidatePath: candidate, assessment: { pairId: 'limit-0', sha256: sha(candidate), judges: okPair(3) }, guardsPassed: true });
    const first = writeDraft('limit-1.md', 'first\n');
    record({ runDir: dir, round: 1, candidatePath: first, assessment: { pairId: 'limit-1', sha256: sha(first), judges: mixedPair() }, guardsPassed: true });
    const second = writeDraft('limit-2.md', 'second\n');
    const incomplete: Assessment = {
      pairId: 'limit-2',
      sha256: sha(second),
      judges: [mixed(), { provider: 'codex', ok: false, error: 'timeout' }],
    };
    record({ runDir: dir, round: 2, candidatePath: second, assessment: incomplete, guardsPassed: true });
    expect(loadRun(dir).stop?.reason).toBe('rounds');
  });

  it('refuses a candidate in a review-only run', () => {
    const dir = initRun({ runsRoot: join(root, 'review'), target: candidate, profile: 'plan', reviewOnly: true }).dir;
    record({ runDir: dir, round: 0, candidatePath: candidate, assessment: { pairId: 'review-0', sha256: sha(candidate), judges: okPair(3) }, guardsPassed: true });
    const draft = writeDraft('review-1.md', 'review draft\n');
    expect(() =>
      record({ runDir: dir, round: 1, candidatePath: draft, assessment: { pairId: 'review-1', sha256: sha(draft), judges: okPair(4) }, guardsPassed: true }),
    ).toThrow(/review-only/);
  });

  it('refuses a candidate until the original and the kept best are rescored after a correction', () => {
    const kept = writeDraft('kept.md', 'kept text\n');
    record({ runDir, round: 1, candidatePath: kept, assessment: { pairId: 'kept-1', sha256: sha(kept), judges: mixedPair() }, guardsPassed: true });
    const current = loadRunRubric(runDir);
    correctRubric(runDir, {
      prevSha256: loadRun(runDir).rubricSha256,
      reason: 'a criterion was misnamed',
      rubric: { ...current, profile: 'plan-revised' },
    });
    expect(loadRun(runDir).rescoreRequired).toEqual(['original', 'best']);

    const next = writeDraft('next.md', 'next draft\n');
    const nextAssessment: Assessment = { pairId: 'next-2', sha256: sha(next), judges: mixedPair() };
    expect(() => record({ runDir, round: 2, candidatePath: next, assessment: nextAssessment, guardsPassed: true })).toThrow(/rescore first/);

    record({ runDir, round: 0, candidatePath: candidate, assessment: { pairId: 'orig-3', sha256: sha(candidate), judges: okPair(3) }, guardsPassed: true });
    expect(loadRun(runDir).rescoreRequired).toEqual(['best']);
    const bestRow = record({ runDir, round: 1, kind: 'best', candidatePath: kept, assessment: { pairId: 'best-4', sha256: sha(kept), judges: mixedPair() }, guardsPassed: true });
    expect(bestRow.kind).toBe('best');
    expect(loadRun(runDir).rescoreRequired).toEqual([]);
    // A rescored best is a baseline, not a round: the round count stays at the one candidate that was tried.
    expect(runStatus(runDir).rounds).toBe(1);
    expect(() => record({ runDir, round: 2, candidatePath: next, assessment: { ...nextAssessment, pairId: 'next-5' }, guardsPassed: true })).not.toThrow(/rescore/);
  });

  it('clears the rescore of the best before the original when the best is rescored first', () => {
    const kept = writeDraft('kept-first.md', 'kept first text\n');
    record({ runDir, round: 1, candidatePath: kept, assessment: { pairId: 'kept-first-1', sha256: sha(kept), judges: mixedPair() }, guardsPassed: true });
    correctRubric(runDir, {
      prevSha256: loadRun(runDir).rubricSha256,
      reason: 'a criterion was misnamed',
      rubric: { ...loadRunRubric(runDir), profile: 'plan-revised' },
    });
    expect(loadRun(runDir).rescoreRequired).toEqual(['original', 'best']);

    record({ runDir, round: 1, kind: 'best', candidatePath: kept, assessment: { pairId: 'best-first', sha256: sha(kept), judges: mixedPair() }, guardsPassed: true });
    expect(loadRun(runDir).rescoreRequired).toEqual(['original']);

    record({ runDir, round: 0, candidatePath: candidate, assessment: { pairId: 'orig-first', sha256: sha(candidate), judges: okPair(3) }, guardsPassed: true });
    expect(loadRun(runDir).rescoreRequired).toEqual([]);
  });

  it('refuses a best that no rubric correction asked to rescore', () => {
    expect(() =>
      record({ runDir, round: 1, kind: 'best', candidatePath: candidate, assessment: { pairId: 'best-unrequested', sha256: sha(candidate), judges: mixedPair() }, guardsPassed: true }),
    ).toThrow(/only after a rubric correction/);
  });

  it('refuses an assessment from providers that are not the run judges', () => {
    const judges = mixedPair().map((judge) => ({ ...judge, provider: 'claude' }));
    expect(() =>
      record({ runDir, round: 0, candidatePath: candidate, assessment: { pairId: 'same-provider', sha256: sha(candidate), judges }, guardsPassed: true }),
    ).toThrow(/run's judges/);
  });

  it('refuses an assessment whose criterion entry is not an object', () => {
    const draft = writeDraft('null-criterion.md', 'null criterion\n');
    const broken: Assessment = {
      pairId: 'null-criterion',
      sha256: sha(draft),
      judges: [{ provider: 'claude', ok: true, criteria: [null as unknown as never], blockers: [] }, { ...ok(4), provider: 'codex' }],
    };
    expect(() => record({ runDir, round: 1, candidatePath: draft, assessment: broken, guardsPassed: true })).toThrow(/not an object/);
  });
});
