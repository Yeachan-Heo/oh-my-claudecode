/**
 * `publish`: posts a checked round as one PR comment and records it in the verification ledger.
 * It refuses when a comment appeared after the round's snapshot (the round may not have seen it), when the round's
 * artifacts hold secret-shaped text, when the round directory is not the one the context names, and when the PR moved
 * since the round. It runs the checker again immediately before posting. Only an explicit maintainer request reaches
 * this path. PNG evidence is uploaded only after every refusal above has passed.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appendLedgerEntry, type VerificationVerdict } from '../verification-ledger/ledger.js';
import { checkRound, type RoundVerdict } from './check.js';
import { scanArtifacts } from './container.js';
import { renderEvidence, resolveAssetsTarget } from './evidence.js';
import { commentIds, type PrepareContext } from './prepare.js';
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

function readContext(path: string): PrepareContext {
  return JSON.parse(readFileSync(path, 'utf8')) as PrepareContext;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The comment body: the report, the evidence block when there is one, then a footer naming the verified head,
 * the OMC version and the skill digest.
 */
export function commentBody(report: string, headSha: string, omcVersion: string, skillDigest: string, evidence = ''): string {
  const block = evidence.trim() === '' ? '' : `\n\n${evidence.trim()}`;
  return `${report.replace(/\n+$/, '')}${block}\n\n---\n<sub>Verified with OMC ${omcVersion} · verify-pr skill ${skillDigest.slice(0, 12)} · head ${headSha}</sub>\n`;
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

  // A secret in any artifact stops the post: the round's own output goes public through the comment.
  const secretFiles = scanArtifacts(options.roundDir, readContext(options.contextPath));
  if (secretFiles.length > 0) {
    return { code: 1, lines: [...secretFiles.map((name) => `secret-like text in ${name}`), 'publish: refused'] };
  }

  const checked = checkRound(options.roundDir, { contextPath: options.contextPath, contextSha256: options.digest });
  if (checked.code !== 0) return { code: 1, lines: [...checked.lines, 'publish: refused'] };

  // The digest matched, so the context is the one prepare wrote: its round must be the directory publish was given.
  const context = readContext(options.contextPath);
  if (resolve(options.roundDir) !== resolve(context.roundDir)) {
    return { code: 1, lines: [`error: ${options.roundDir} is not the round of the context (${context.roundDir})`, 'publish: refused'] };
  }

  // The verdict is for the head the round checked: a PR that merged, closed or moved since prepare is not posted to.
  const facts = fetchPrFacts(options.pr, repo);
  if (facts.state !== 'OPEN') return { code: 1, lines: [`error: PR ${options.pr} is ${facts.state}, not OPEN`, 'publish: refused'] };
  if (facts.headRefOid !== context.headSha) {
    return { code: 1, lines: [`error: PR head moved since the round: ${context.headSha} -> ${facts.headRefOid}`, 'publish: refused'] };
  }

  const verdict = readFileSync(join(options.roundDir, 'verdict.txt'), 'utf8').trim() as RoundVerdict;
  const report = readFileSync(join(options.roundDir, 'report.md'), 'utf8');

  // Evidence comes last before the post: an upload to the assets repository happens only once every refusal has passed.
  let evidence: string;
  try {
    evidence = renderEvidence({ roundDir: options.roundDir, pr: options.pr, target: resolveAssetsTarget() });
  } catch (error) {
    return { code: 1, lines: [`error: evidence upload failed: ${errorMessage(error)}`, 'publish: refused'] };
  }
  const commentPath = join(options.roundDir, 'comment.md');
  writeFileSync(commentPath, commentBody(report, context.headSha, options.omcVersion, options.skillDigest, evidence));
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
