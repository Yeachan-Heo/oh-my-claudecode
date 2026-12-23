// Review fixes of the refine controller: the baseline retry, the frozen rubric, the kept-only target, the unchanged copy, the reserved pair,
// the empty panel, the borda tie rule and the null criterion.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordAssessment } from '../accept.js';
import { bordaSums, pickWinner } from '../borda.js';
import type { JudgeAssessment } from '../judges.js';
import { beginPair, initRun, loadRun, loadRunRubric, RefineError } from '../ledger.js';

let root: string;
let candidate: string;
let runDir: string;

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const names = () => loadRunRubric(runDir).criteria.map((criterion) => criterion.name);

// Two complete judge results with every criterion at one score.
function judges(score: number): JudgeAssessment[] {
  return ['claude', 'codex'].map((provider) => ({
    provider,
    ok: true,
    criteria: names().map((id) => ({ id, score, evidence: 'e', reason: 'r' })),
    blockers: [],
  }));
}

function record(pairId: string, round: number, path: string, assessed: JudgeAssessment[], guardsPassed = true) {
  beginPair(runDir, pairId);
  return recordAssessment({ runDir, round, candidatePath: path, assessment: { pairId, sha256: sha(path), judges: assessed }, guardsPassed });
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return error instanceof RefineError ? error.code : (error as Error).message;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-review-'));
  candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'candidate text\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('baseline retry', () => {
  it('scores the original again after a round 0 with an incomplete judge', () => {
    const incomplete: JudgeAssessment[] = [
      { provider: 'claude', ok: false, error: 'timeout' },
      { provider: 'codex', ok: true, criteria: [], blockers: [] },
    ];
    expect(record('p0', 0, candidate, incomplete).verdict).toBe('incomplete');
    expect(codeOf(() => record('p1', 0, candidate, judges(3)))).toBeUndefined();
  });
});

describe('frozen rubric', () => {
  it('refuses to score a run whose rubric.json was edited after the baseline', () => {
    record('p0', 0, candidate, judges(3));
    writeFileSync(join(runDir, 'rubric.json'), JSON.stringify({ ...loadRunRubric(runDir), aggregateTarget: 10 }));
    expect(codeOf(() => record('p1', 1, candidate, judges(4)))).toBe('rubric-changed');
  });
});

describe('target met', () => {
  it('does not stop the run for a copy that the guards rejected', () => {
    record('p0', 0, candidate, judges(3));
    const copy = join(root, 'copy.md');
    writeFileSync(copy, 'a better copy\n');
    const row = record('p1', 1, copy, judges(4), false);
    expect(row.kept).toBe(false);
    expect(loadRun(runDir).stop).toBeUndefined();
  });
});

describe('unchanged copy', () => {
  it('is no progress when it has the bytes of the incumbent', () => {
    record('p0', 0, candidate, judges(3));
    const row = record('p1', 1, candidate, judges(4));
    expect(row.kept).toBe(false);
    expect(row.progress).toBe(false);
    expect(row.reason).toBe('unchanged');
  });
});

describe('reserved pairs', () => {
  it('refuses an assessment of a pair that was never reserved', () => {
    record('p0', 0, candidate, judges(3));
    const assessment = { pairId: 'never-reserved', sha256: sha(candidate), judges: judges(4) };
    expect(codeOf(() => recordAssessment({ runDir, round: 1, candidatePath: candidate, assessment, guardsPassed: true }))).toBe('invalid-assessment');
  });
});

describe('borda panel', () => {
  it('refuses an empty panel instead of counting it as a win for A', () => {
    expect(codeOf(() => bordaSums([]))).toBe('invalid-ranking');
  });
});

describe('null criterion', () => {
  it('is unverified and not kept when a judge cannot check a criterion', () => {
    record('p0', 0, candidate, judges(3));
    const copy = join(root, 'copy.md');
    writeFileSync(copy, 'another copy\n');
    const [first, second] = judges(4);
    const unchecked: JudgeAssessment[] = [
      { ...(first as Extract<JudgeAssessment, { ok: true }>), criteria: (first as Extract<JudgeAssessment, { ok: true }>).criteria.map((c, i) => (i === 0 ? { ...c, score: null } : c)) },
      second as JudgeAssessment,
    ];
    const row = record('p1', 1, copy, unchecked);
    expect(row.verdict).toBe('unverified');
    expect(row.kept).toBe(false);
    expect(row.progress).toBe(false);
  });

  it('is unverified and not kept when a null sits beside a criterion below the minimum', () => {
    record('p0', 0, candidate, judges(3));
    const copy = join(root, 'copy.md');
    writeFileSync(copy, 'another copy\n');
    const [first, second] = judges(4);
    const mixed: JudgeAssessment[] = [
      { ...(first as Extract<JudgeAssessment, { ok: true }>), criteria: (first as Extract<JudgeAssessment, { ok: true }>).criteria.map((c, i) => (i === 0 ? { ...c, score: null } : i === 1 ? { ...c, score: 0 } : c)) },
      second as JudgeAssessment,
    ];
    const row = record('p1', 1, copy, mixed);
    expect(row.verdict).toBe('unverified');
    expect(row.kept).toBe(false);
  });

  it('is unverified as the baseline when a null sits beside a criterion below the minimum', () => {
    const [first, second] = judges(4);
    const mixed: JudgeAssessment[] = [
      { ...(first as Extract<JudgeAssessment, { ok: true }>), criteria: (first as Extract<JudgeAssessment, { ok: true }>).criteria.map((c, i) => (i === 0 ? { ...c, score: null } : i === 1 ? { ...c, score: 0 } : c)) },
      second as JudgeAssessment,
    ];
    const row = record('p0', 0, candidate, mixed);
    expect(row.kind).toBe('original');
    expect(row.verdict).toBe('unverified');
  });
});

describe('pick winner', () => {
  it('gives a tie that includes A to A, and any other tie to AB', () => {
    expect(pickWinner({ A: 1, AB: 1, B: 0 })).toBe('A');
    expect(pickWinner({ A: 0, AB: 2, B: 2 })).toBe('AB');
  });
});
