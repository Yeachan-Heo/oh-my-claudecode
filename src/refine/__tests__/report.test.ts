import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeReport } from '../report.js';
import { appendRow, correctRubric, initRun, ITERATIONS_FILE, loadRun, loadRunRubric } from '../ledger.js';

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-report-'));
  const candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'A short plan.\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('report of a run', () => {
  it('shows the rubric version of each round and asks for a rescore after a correction', () => {
    const before = loadRun(runDir);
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

    const report = readFileSync(writeReport(runDir).reportPath, 'utf8');
    expect(report).toContain(`| 0 | original | v1 ${before.rubricSha256.slice(0, 8)} | pass | 80 |`);
    expect(report).not.toContain('Rescore required');

    correctRubric(runDir, {
      prevSha256: before.rubricSha256,
      reason: 'a criterion was misnamed',
      rubric: { ...loadRunRubric(runDir), profile: 'plan-revised' },
    });

    const corrected = readFileSync(writeReport(runDir).reportPath, 'utf8');
    expect(corrected).toContain('rubric version 2');
    expect(corrected).toContain(`| 0 | original | v1 ${before.rubricSha256.slice(0, 8)} (rescore needed) | pass | 80 |`);
    expect(corrected).toContain('- Rescore required: original.');
  });
});
