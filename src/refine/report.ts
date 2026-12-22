/**
 * Report of one run: report.md for people and trajectory.json for machines. Both are built from the run files
 * (run.json, iterations.jsonl, assessments/) and call no model.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ITERATIONS_FILE, loadRun, readRows, type RunRecord } from './ledger.js';
import type { JudgeAssessment, JudgePairAssessment } from './judges.js';

interface IterationRow {
  round: number;
  kind: 'original' | 'candidate' | 'best';
  pairId: string;
  sha256: string;
  rubricVersion?: number;
  rubricSha256?: string;
  verdict: string;
  kept: boolean;
  reason: string;
  conservative: number | null;
  failing: number | null;
  blockers: number | null;
  disagreement: number | null;
  targetMet: boolean;
  judges?: Array<{ provider?: string; ok?: boolean; error?: string; failingCriteria?: string[]; unverifiedCriteria?: string[] }>;
}

function criterionTable(dir: string, pairId: string): string[] {
  const path = join(dir, 'assessments', `${pairId}.json`);
  if (!existsSync(path)) return ['(assessment file not found)'];
  const assessment = JSON.parse(readFileSync(path, 'utf8')) as JudgePairAssessment;
  const judges = assessment.judges.filter((judge): judge is Extract<JudgeAssessment, { ok: true }> => judge.ok);
  if (judges.length === 0) return ['(no judge returned a score)'];
  const names = judges[0]?.criteria.map((criterion) => criterion.id) ?? [];
  const header = `| criterion | ${judges.map((judge) => judge.provider).join(' | ')} |`;
  const rule = `|---|${judges.map(() => '---').join('|')}|`;
  const rows = names.map((name) => {
    const cells = judges.map((judge) => {
      const found = judge.criteria.find((criterion) => criterion.id === name);
      return found?.score === null || found === undefined ? 'null' : String(found.score);
    });
    return `| ${name} | ${cells.join(' | ')} |`;
  });
  return [header, rule, ...rows];
}

// The rubric a round was scored under: its version and the first sha256 digits. A round under an older rubric is marked, since the rescore is still due.
function rubricCell(row: IterationRow, run: RunRecord): string {
  if (row.rubricSha256 === undefined) return '-';
  const version = row.rubricVersion === undefined ? '' : `v${row.rubricVersion} `;
  const stale = row.rubricSha256 === run.rubricSha256 ? '' : ' (rescore needed)';
  return `${version}${row.rubricSha256.slice(0, 8)}${stale}`;
}

function summaryRow(row: IterationRow, run: RunRecord): string {
  const score = row.conservative === null ? '-' : String(row.conservative);
  return `| ${row.round} | ${row.kind} | ${rubricCell(row, run)} | ${row.verdict} | ${score} | ${row.failing ?? '-'} | ${row.blockers ?? '-'} | ${row.kept ? 'kept' : 'not kept'} | ${row.reason} |`;
}

export function writeReport(runDir: string): { reportPath: string; trajectoryPath: string } {
  const run: RunRecord = loadRun(runDir);
  const rows = readRows<IterationRow>(runDir, ITERATIONS_FILE);
  const original = [...rows].reverse().find((row) => row.kind === 'original');
  const best = [...rows].reverse().find((row) => row.kept && row.kind !== 'original') ?? original;
  const unverified = new Set<string>();
  for (const row of rows) {
    for (const judge of row.judges ?? []) for (const name of judge.unverifiedCriteria ?? []) unverified.add(name);
  }

  const lines: string[] = [
    `# Refine report: ${run.runId}`,
    '',
    `- Profile: ${run.profile}, goal ${run.goal}, rubric version ${run.rubricVersion} (sha256 ${run.rubricSha256})`,
    `- Judges: ${run.judges.join(', ')}`,
    `- Stop reason: ${run.stop ? run.stop.reason : 'none yet'}`,
    ...(run.rescoreRequired.length > 0
      ? [`- Rescore required: ${run.rescoreRequired.join(', ')}. Rows marked "rescore needed" were scored under an older rubric version; that rescore is due before the run goes on.`]
      : []),
    `- Run directory: ${runDir}`,
    '',
    '## Rounds',
    '',
    '| round | kind | rubric | verdict | conservative | failing | blockers | kept | reason |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map((row) => summaryRow(row, run)),
    '',
  ];
  if (original) {
    lines.push(`## Original (round ${original.round})`, '', ...criterionTable(runDir, original.pairId), '');
  }
  if (best) {
    lines.push(`## Best kept (round ${best.round}, ${best.kind})`, '', ...criterionTable(runDir, best.pairId), '');
  }
  lines.push('## Unverified criteria', '');
  lines.push(unverified.size === 0 ? 'None.' : [...unverified].map((name) => `- ${name}`).join('\n'));
  lines.push('', 'Applying the best copy over the original is the user decision; this report does not apply it.', '');

  const reportPath = join(runDir, 'report.md');
  const trajectoryPath = join(runDir, 'trajectory.json');
  writeFileSync(reportPath, lines.join('\n'));
  writeFileSync(trajectoryPath, `${JSON.stringify(rows, null, 2)}\n`);
  return { reportPath, trajectoryPath };
}
