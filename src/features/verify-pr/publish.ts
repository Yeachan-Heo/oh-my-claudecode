/**
 * `publish`: posts a checked round as one PR comment and records it in the verification ledger.
 * It refuses when a comment appeared after the round's snapshot (the round may not have seen it), and it runs the
 * checker again immediately before posting. Only an explicit maintainer request reaches this path.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLedgerEntry, type VerificationVerdict } from '../verification-ledger/ledger.js';
import { checkRound, type RoundVerdict } from './check.js';
import { commentIds } from './prepare.js';
import { fetchPrFacts } from './watch.js';
import { assertRepo, runGh } from './gh.js';

export interface PublishOptions {
  roundDir: string;
  pr: number;
  repo: string;
  contextPath: string;
  /** SHA-256 of the context file as prepare returned it. */
  digest: string;
  ledgerPath: string;
  /** Footer fields: the OMC version and the digest of the skill text. */
  omcVersion: string;
  skillDigest: string;
  now?: Date;
}

export interface PublishResult {
  code: 0 | 1;
  lines: string[];
}

const VERDICT_TO_LEDGER: Record<RoundVerdict, VerificationVerdict> = {
  'merge-ready': 'unit-test-verified',
  findings: 'verifier-failed',
  blocked: 'verifier-blocked',
  inconclusive: 'verifier-blocked',
};

function readContext(path: string): { headSha: string } {
  return JSON.parse(readFileSync(path, 'utf8')) as { headSha: string };
}

/** The comment body: the report, then a footer naming the OMC version and the skill digest. */
export function commentBody(report: string, omcVersion: string, skillDigest: string): string {
  return `${report.replace(/\n+$/, '')}\n\n---\n<sub>Verified with OMC ${omcVersion} · verify-pr skill ${skillDigest.slice(0, 12)}</sub>\n`;
}

export async function publishRound(options: PublishOptions): Promise<PublishResult> {
  const repo = assertRepo(options.repo);
  const snapshotPath = join(options.roundDir, 'comments-before.json');
  if (!existsSync(snapshotPath)) return { code: 1, lines: ['error: comments-before.json is missing; the round was not prepared'] };
  const before = new Set((JSON.parse(readFileSync(snapshotPath, 'utf8')) as { ids: number[] }).ids);
  const newComments = commentIds(repo, options.pr).filter((id) => !before.has(id));
  if (newComments.length > 0) {
    return { code: 1, lines: [`error: comments appeared after the round snapshot: ${newComments.join(', ')}`, 'publish: refused'] };
  }

  const checked = checkRound(options.roundDir, { contextPath: options.contextPath, contextSha256: options.digest });
  if (checked.code !== 0) return { code: 1, lines: [...checked.lines, 'publish: refused'] };

  // The verdict is for the head the round checked: a PR that merged, closed or moved since prepare is not posted to.
  const context = readContext(options.contextPath);
  const facts = fetchPrFacts(options.pr, repo);
  if (facts.state !== 'OPEN') return { code: 1, lines: [`error: PR ${options.pr} is ${facts.state}, not OPEN`, 'publish: refused'] };
  if (facts.headRefOid !== context.headSha) {
    return { code: 1, lines: [`error: PR head moved since the round: ${context.headSha} -> ${facts.headRefOid}`, 'publish: refused'] };
  }

  const verdict = readFileSync(join(options.roundDir, 'verdict.txt'), 'utf8').trim() as RoundVerdict;
  const report = readFileSync(join(options.roundDir, 'report.md'), 'utf8');
  const commentPath = join(options.roundDir, 'comment.md');
  writeFileSync(commentPath, commentBody(report, options.omcVersion, options.skillDigest));
  runGh(['pr', 'comment', String(options.pr), '--repo', repo, '--body-file', commentPath]);

  const now = options.now ?? new Date();
  await appendLedgerEntry(options.ledgerPath, {
    ts: now.toISOString(),
    kind: 'verify-pr',
    ref: String(options.pr),
    sha: context.headSha,
    verdict: VERDICT_TO_LEDGER[verdict],
    evidence: `verify-pr round ${options.roundDir}`,
    verifier: 'omc verify-pr',
  });
  return { code: 0, lines: [`published: ${verdict}`, ...checked.lines] };
}
