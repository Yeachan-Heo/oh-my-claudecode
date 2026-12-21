/**
 * Checker for one verify-pr round. The artifact contract and the verdict rules follow the qwen-code skill
 * `.qwen/skills/verify-pr/SKILL.md` (Apache-2.0); the code is written for this repository.
 * It reads only the artifacts of the round and the host-held context
 * (its digest is passed in), and it returns the exit code the publisher acts on.
 *
 * Exit 0 is returned only when every rule below holds:
 * - the context matches its digest;
 * - the first line of report.md carries the verdict word that verdict.txt names;
 * - assertions.json counts are consistent and every failure has an attribution;
 * - merge-ready needs no failure; findings and blocked need a `pr` failure; a harness or environment failure forces inconclusive;
 * - boundary.json matches the host-held approval, or, for a container round, the gate holds a nonce hash and at least one
 *   exec log starts with a nonce that hashes to it. That shows only that exec ran in the gate's container; it does not tie
 *   each A/B result to an exec log;
 * - a per-commit coverage claim lists exactly the non-merge commits of base..head.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const VERDICT_WORDS = ['merge-ready', 'findings', 'blocked', 'inconclusive'] as const;
export type RoundVerdict = (typeof VERDICT_WORDS)[number];
const ATTRIBUTIONS = ['pr', 'harness', 'environment'] as const;

/** Limits on the nonce scan: a log set larger than this is refused rather than read. */
export const NONCE_SCAN_MAX_BYTES = 64 * 1024 * 1024;
export const NONCE_SCAN_MAX_LINES = 20000;

export interface CheckOptions {
  contextPath: string;
  /** SHA-256 hex of the context file as recorded by prepare. */
  contextSha256: string;
}

export interface CheckResult {
  code: 0 | 1;
  lines: string[];
}

interface Failure { id: string; attribution: (typeof ATTRIBUTIONS)[number] }

export function sha256Hex(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Canonical JSON text: object keys sorted, no whitespace. Used for digests that must not depend on key order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function logFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...logFiles(path));
    else files.push(path);
  }
  return files;
}

/**
 * Counts the nonce lines and returns how many there are; a line whose value does not hash to the gate is an error.
 * Only the first line of each log is a nonce line: exec writes it there, and a later line of that form is PR output.
 */
function scanNonceLines(roundDir: string, nonceSha256: string, errors: string[]): number {
  let bytes = 0;
  let lines = 0;
  let found = 0;
  for (const file of logFiles(join(roundDir, 'logs'))) {
    const text = readFileSync(file, 'utf8');
    bytes += Buffer.byteLength(text);
    if (bytes > NONCE_SCAN_MAX_BYTES) {
      errors.push(`logs exceed ${NONCE_SCAN_MAX_BYTES} bytes; nonce scan refused`);
      return found;
    }
    for (const [index, line] of text.split('\n').entries()) {
      lines += 1;
      if (lines > NONCE_SCAN_MAX_LINES) {
        errors.push(`logs exceed ${NONCE_SCAN_MAX_LINES} lines; nonce scan refused`);
        return found;
      }
      const match = index === 0 ? /^container-nonce: (\S+)$/.exec(line) : null;
      if (!match) continue;
      found += 1;
      if (sha256Hex(match[1]) !== nonceSha256) errors.push(`container-nonce in ${file} does not match boundary-gate.json`);
    }
  }
  return found;
}

interface AssertionCounts { pass: number; fail: number; total: number; failures: Failure[] }

function checkAssertions(roundDir: string, errors: string[]): AssertionCounts | undefined {
  const path = join(roundDir, 'assertions.json');
  if (!existsSync(path)) {
    errors.push('assertions.json is missing');
    return undefined;
  }
  const raw = readJson(path) as Record<string, unknown>;
  const { pass, fail, total } = raw;
  if (!isCount(pass) || !isCount(fail) || !isCount(total) || pass + fail !== total) {
    errors.push('assertions.json needs integer pass, fail, total with pass + fail = total');
    return undefined;
  }
  const failures = (raw.failures ?? []) as Failure[];
  if (!Array.isArray(failures)) {
    errors.push('assertions.json failures must be an array');
    return undefined;
  }
  if (failures.length !== fail) {
    errors.push(`failures has ${failures.length} entries but fail is ${fail}`);
    return undefined;
  }
  for (const failure of failures) {
    if (typeof failure?.id !== 'string' || !ATTRIBUTIONS.includes(failure.attribution)) {
      errors.push('each failure needs an id and an attribution of pr, harness or environment');
      return undefined;
    }
  }
  return { failures, pass, fail, total };
}

/** The first line of report.md repeats the counts of assertions.json; a figure the files do not show is refused. */
function checkReportCounts(firstLine: string, counts: AssertionCounts, errors: string[]): void {
  const match = /(\d+)\/(\d+) scripted assertions passed, (\d+) failed/.exec(firstLine);
  if (!match || Number(match[1]) !== counts.pass || Number(match[2]) !== counts.total || Number(match[3]) !== counts.fail) {
    errors.push('the first line of report.md must state the pass, total and fail counts of assertions.json');
  }
}

function checkVerdictRules(verdict: RoundVerdict, failures: Failure[], errors: string[]): void {
  const hasPr = failures.some((failure) => failure.attribution === 'pr');
  const hasHostFault = failures.some((failure) => failure.attribution !== 'pr');
  if (hasHostFault && verdict !== 'inconclusive') errors.push('a harness or environment failure forces inconclusive');
  if (verdict === 'merge-ready' && failures.length > 0) errors.push('merge-ready requires zero failed assertions');
  if ((verdict === 'findings' || verdict === 'blocked') && !hasPr) errors.push(`${verdict} requires a failure attributed to pr`);
}

function checkBoundary(roundDir: string, context: Record<string, unknown>, errors: string[]): void {
  const approval = context.executionApproval as Record<string, unknown> | undefined;
  const boundaryPath = join(roundDir, 'boundary.json');
  if (!existsSync(boundaryPath) || !approval) {
    errors.push('boundary.json or executionApproval is missing');
    return;
  }
  const boundary = readJson(boundaryPath) as Record<string, unknown>;
  if (approval.mode === 'container') {
    if (boundary.mode !== 'container') errors.push('container round needs boundary.json mode container');
    const gatePath = join(roundDir, 'boundary-gate.json');
    if (!existsSync(gatePath)) {
      errors.push('container round needs boundary-gate.json');
      return;
    }
    const gate = readJson(gatePath) as { nonceSha256?: unknown };
    if (typeof gate.nonceSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(gate.nonceSha256)) {
      errors.push('boundary-gate.json needs nonceSha256');
      return;
    }
    const nonceLines = scanNonceLines(roundDir, gate.nonceSha256, errors);
    if (nonceLines === 0) errors.push('container round has no container-nonce line in its logs');
    return;
  }
  if (canonical(boundary) !== canonical(approval)) errors.push('boundary.json does not match the host-held executionApproval');
}

function checkCommitCoverage(roundDir: string, context: Record<string, unknown>, errors: string[]): void {
  const path = join(roundDir, 'mutations.json');
  if (!existsSync(path)) return;
  const mutations = readJson(path) as { coverageClaim?: string; productionCommits?: unknown; rows?: Array<{ commit?: string }> };
  if (mutations.coverageClaim !== 'per-commit') return;
  // The list is the one prepare took before any PR code ran. The round clone is PR-writable and is never read here.
  const listed = context.productionCommits;
  if (!Array.isArray(listed) || !listed.every((item) => typeof item === 'string')) {
    errors.push('per-commit coverage needs the commit list that prepare recorded in the context');
    return;
  }
  const expected = [...(listed as string[])].sort();
  const claimed = Array.isArray(mutations.productionCommits) ? [...mutations.productionCommits].sort() : undefined;
  if (!claimed || canonical(claimed) !== canonical(expected)) {
    errors.push('productionCommits does not match git log --no-merges base..head');
  }
  for (const row of mutations.rows ?? []) {
    if (!row.commit || !expected.includes(row.commit)) errors.push(`mutation row names a commit outside base..head: ${row.commit}`);
  }
}

/** Runs every rule against one round and returns the exit code and the report lines. */
export function checkRound(roundDir: string, options: CheckOptions): CheckResult {
  const errors: string[] = [];
  const contextText = readFileSync(options.contextPath, 'utf8');
  if (sha256Hex(contextText) !== options.contextSha256) {
    return { code: 1, lines: ['verdict: unknown', 'error: context digest does not match', 'check: refused'] };
  }
  const context = JSON.parse(contextText) as Record<string, unknown>;

  const verdictPath = join(roundDir, 'verdict.txt');
  const verdictWord = existsSync(verdictPath) ? readFileSync(verdictPath, 'utf8').trim() : '';
  const verdict = VERDICT_WORDS.find((word) => word === verdictWord);
  if (!verdict) errors.push('verdict.txt must hold exactly one of merge-ready, findings, blocked, inconclusive');

  const reportPath = join(roundDir, 'report.md');
  const firstLine = existsSync(reportPath) ? readFileSync(reportPath, 'utf8').split('\n', 1)[0] : '';
  if (verdict && !firstLine.includes(`**Verdict: ${verdict}**`)) {
    errors.push('the first line of report.md must carry the verdict from verdict.txt');
  }

  const assertions = checkAssertions(roundDir, errors);
  if (verdict && assertions) {
    checkVerdictRules(verdict, assertions.failures, errors);
    if (verdict === 'merge-ready' && assertions.total === 0) errors.push('merge-ready needs at least one scripted assertion');
  }
  if (assertions) checkReportCounts(firstLine, assertions, errors);
  checkBoundary(roundDir, context, errors);
  checkCommitCoverage(roundDir, context, errors);

  const lines = [`verdict: ${verdict ?? 'unknown'}`, ...errors.map((message) => `error: ${message}`)];
  lines.push(errors.length === 0 ? 'check: ok' : 'check: refused');
  return { code: errors.length === 0 ? 0 : 1, lines };
}
