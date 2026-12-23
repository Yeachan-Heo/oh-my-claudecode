import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordAssessment } from '../accept.js';
import type { JudgeAssessment } from '../judges.js';
import { writeReport } from '../report.js';
import { appendRow, beginPair, correctRubric, initRun, ITERATIONS_FILE, loadRun, loadRunRubric } from '../ledger.js';

let root: string;
let candidate: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-report-'));
  candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'A short plan.\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('report of a run', () => {
  it('marks rounds under an older rubric neutrally and names the due rescore only in the run line', () => {
    const before = loadRun(runDir);
    const sha8 = before.rubricSha256.slice(0, 8);
    appendRow(runDir, ITERATIONS_FILE, {
      round: 0,
      kind: 'original',
      pairId: 'orig-1',
      sha256: 'a'.repeat(64),
      rubricSha256: before.rubricSha256,
      rubricVersion: before.rubricVersion,
      verdict: 'pass',
      kept: true,
      progress: false,
      reason: 'baseline',
      conservative: 80,
      failing: 0,
      blockers: 0,
      disagreement: 2,
      guardsPassed: true,
      targetMet: false,
      at: new Date().toISOString(),
    });

    // Before the rescore: the row is under the frozen rubric, so nothing is marked and nothing is due.
    const report = readFileSync(writeReport(runDir).reportPath, 'utf8');
    expect(report).toContain(`| 0 | original | v1 ${sha8} | pass | 80 |`);
    expect(report).not.toContain('(older rubric)');
    expect(report).not.toContain('Rescore required');

    correctRubric(runDir, {
      prevSha256: before.rubricSha256,
      reason: 'a criterion was misnamed',
      rubric: { ...loadRunRubric(runDir), profile: 'plan-revised' },
    });

    // After the correction and before the rescore: the old row is marked, and the run line says the rescore is due.
    const corrected = readFileSync(writeReport(runDir).reportPath, 'utf8');
    expect(corrected).toContain('rubric version 2');
    expect(corrected).toContain(`| 0 | original | v1 ${sha8} (older rubric) | pass | 80 |`);
    expect(corrected).toContain('- Rescore required: original.');
    expect(corrected).not.toContain('rescore needed');

    // The original is scored again under version 2, which clears the requirement.
    const rubric = loadRunRubric(runDir);
    const judges: JudgeAssessment[] = ['claude', 'codex'].map(
      (provider): JudgeAssessment => ({
        provider,
        ok: true,
        criteria: rubric.criteria.map((criterion) => ({
          id: criterion.name,
          score: 3,
          evidence: 'quoted line',
          reason: 'matches the anchor',
        })),
        blockers: [],
      }),
    );
    beginPair(runDir, 'orig-v2');
    recordAssessment({
      runDir,
      round: 0,
      candidatePath: candidate,
      assessment: { pairId: 'orig-v2', sha256: loadRun(runDir).originalSha256, judges },
      guardsPassed: true,
    });

    // After the rescore: no requirement is named, and the old row stays neutrally marked.
    const after = readFileSync(writeReport(runDir).reportPath, 'utf8');
    expect(after).not.toContain('Rescore required');
    expect(after).not.toContain('rescore needed');
    expect(after).toContain(`| 0 | original | v1 ${sha8} (older rubric) | pass | 80 |`);
    expect(after).toContain(`| 0 | original | v2 ${loadRun(runDir).rubricSha256.slice(0, 8)} |`);
  });
});
