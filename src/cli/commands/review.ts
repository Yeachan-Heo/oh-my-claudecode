/**
 * omc review: reads the review files that the report_findings tool saves under .omc/reviews/.
 *   show <file|id>                   verdict, counts, findings with file:line, outcomes
 *   save-artifact <file|id> <report> attaches the path of a Markdown report to the saved review
 *   plan [--base REF] [--max-units N] [--json] [--out FILE] splits the change into review units (read-only, reads git)
 * Exit code 0 when done; 1 when the review or the report cannot be used, or the usage is wrong.
 */

import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import {
  DEFAULT_MAX_UNITS,
  readReviewPlan,
  validateBase,
  type ReviewPlan,
} from '../../features/review-plan/index.js';
import {
  REVIEW_ID_PATTERN,
  REVIEW_OUTCOMES,
  REVIEW_SEVERITIES,
  readStoredReview,
  reviewFilePath,
  type StoredFinding,
  type StoredReview,
} from '../../tools/review-findings-tools.js';

export const REVIEW_HELP = `omc review - Show a code review saved by the report_findings tool

Usage:
  omc review show <file|id>                       Print the verdict, counts, findings and outcomes
  omc review save-artifact <file|id> <report.md>  Attach the path of a Markdown report to the saved review
  omc review plan [--base REF] [--max-units N] [--json] [--out FILE]
                                                  Split the change into review units and report the wrapper signal
                                                  (default base HEAD: the uncommitted change; read-only)

A review id is the id of the session that saved it. A file is a path to a review JSON file.
Exit code: 0 on success, 1 when the review or the report cannot be used.`;

class ReviewCommandError extends Error {}

function resolveReviewFile(target: string, cwd: string): string {
  if (target.includes('/') || target.includes('\\') || target.endsWith('.json')) return resolve(cwd, target);
  if (!REVIEW_ID_PATTERN.test(target)) throw new ReviewCommandError(`${target}: not a review id or a path to a review file`);
  return reviewFilePath(target, cwd);
}

function countBy<T extends string>(values: readonly T[], order: readonly T[]): string {
  return order
    .map((value) => ({ value, count: values.filter((item) => item === value).length }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.value} ${entry.count}`)
    .join(', ');
}

/** Control, format and line separator characters print as spaces, so a field of a review file cannot clear or add lines on the terminal. */
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');

function describeFinding(finding: StoredFinding): string {
  const location = finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
  const tags: string[] = [];
  if (finding.id !== undefined) tags.push(finding.id);
  if (finding.confidence !== undefined) tags.push(`confidence ${finding.confidence}`);
  if (finding.outcome !== undefined) {
    tags.push(finding.outcomeNote === undefined ? `outcome ${finding.outcome}` : `outcome ${finding.outcome}: ${finding.outcomeNote}`);
  }
  const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
  return `  ${finding.severity} ${location} ${finding.summary}${suffix}`;
}

function showReview(file: string): void {
  const review: StoredReview = readStoredReview(file);
  const severities = review.findings.map((finding) => finding.severity);
  const outcomes = review.findings.flatMap((finding) => (finding.outcome === undefined ? [] : [finding.outcome]));
  const lines = [
    `Review ${review.reviewId}: ${review.verdict}`,
    `Findings: ${severities.length > 0 ? countBy(severities, REVIEW_SEVERITIES) : 'none'}`,
  ];
  if (outcomes.length > 0) lines.push(`Outcomes: ${countBy(outcomes, REVIEW_OUTCOMES)}`);
  if (review.reportPath !== undefined) lines.push(`Report: ${review.reportPath}`);
  lines.push(...review.findings.map(describeFinding));
  if (review.openQuestions.length > 0) {
    lines.push('Open questions (not gating):', ...review.openQuestions.map(describeFinding));
  }
  console.log(lines.map(printable).join('\n'));
}

function saveArtifact(file: string, reportArg: string, cwd: string): void {
  const review = readStoredReview(file);
  const reportPath = resolve(cwd, reportArg);
  let isFile: boolean;
  try {
    isFile = lstatSync(reportPath).isFile();
  } catch {
    throw new ReviewCommandError(`${reportArg}: no such file`);
  }
  if (!isFile) throw new ReviewCommandError(`${reportArg}: not a regular file`);
  atomicWriteJsonSync(file, { ...review, reportPath });
  console.log(`Attached ${reportPath} to ${file}`);
}

function planText(plan: ReviewPlan): string {
  const lines = [`Head ${plan.head}`, `Units ${plan.units.length}`];
  for (const unit of plan.units) lines.push(`  ${unit.name} (${unit.changedLines} lines): ${unit.files.join(', ')}`);
  for (const excluded of plan.excluded) lines.push(`Excluded ${excluded.reason}: ${excluded.path}`);
  lines.push(`Wrapper signal: ${plan.wrapperSignal ? 'yes' : 'no'}`);
  return lines.map(printable).join('\n');
}

function planCommand(args: string[], cwd: string): void {
  let base = 'HEAD';
  let maxUnits = DEFAULT_MAX_UNITS;
  let json = false;
  let out: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--base' || arg === '--max-units' || arg === '--out') {
      if (index + 1 >= args.length) throw new ReviewCommandError(`${arg} needs a value`);
      const value = args[++index];
      if (arg === '--base') base = value;
      else if (arg === '--out') out = value;
      else {
        if (!/^[1-9]\d*$/.test(value)) throw new ReviewCommandError(`--max-units: ${value} is not a positive whole number`);
        maxUnits = Number(value);
      }
      continue;
    }
    throw new ReviewCommandError(`plan: unknown option ${arg}`);
  }
  validateBase(base);
  const plan = readReviewPlan({ cwd, base, maxUnits });
  if (out !== undefined) {
    const file = resolve(cwd, out);
    atomicWriteJsonSync(file, plan);
    console.log(`Wrote ${file}`);
    return;
  }
  console.log(json ? JSON.stringify(plan, null, 2) : planText(plan));
}

export async function reviewCommand(args: string[], cwd = process.cwd()): Promise<void> {
  const [subcommand, ...rest] = args;
  try {
    if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
      console.log(REVIEW_HELP);
      return;
    }
    if (subcommand === 'show' && rest.length === 1) {
      showReview(resolveReviewFile(rest[0], cwd));
      return;
    }
    if (subcommand === 'save-artifact' && rest.length === 2) {
      saveArtifact(resolveReviewFile(rest[0], cwd), rest[1], cwd);
      return;
    }
    if (subcommand === 'plan') {
      planCommand(rest, cwd);
      return;
    }
    console.error(REVIEW_HELP);
    process.exitCode = 1;
  } catch (error) {
    console.error(printable(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
