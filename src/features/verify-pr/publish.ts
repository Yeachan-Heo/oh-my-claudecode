/**
 * `publish`: posts a checked round as one PR comment and records it in the verification ledger.
 * It refuses when a comment appeared after the round's snapshot (the round may not have seen it), when the round's
 * text that is posted (every artifact outside logs/) holds secret-shaped text, when the checker refuses the round (it also
 * refuses a round directory the context does not name), when the PR moved since the round, and when the public boundary
 * rules refuse the report, the comment body, or an evidence name or address (they run only with OMC_PUBLIC_BOUNDARY=1). Secret-shaped text in
 * logs/ is only a warning: logs are never posted. It runs the checker again immediately before posting. Only an explicit maintainer request reaches
 * this path. PNG evidence is uploaded only after every refusal above has passed.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { loadPublicBoundaryRules, scanLines } from '../../../scripts/lib/public-boundary.mjs';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { appendLedgerEntry, type VerificationVerdict } from '../verification-ledger/ledger.js';
import { checkRound, type RoundVerdict } from './check.js';
import { scanArtifacts } from './container.js';
import { renderEvidence, resolveAssetsTarget, type AssetsTarget } from './evidence.js';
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

/**
 * Secret-like names split in two: those outside logs/ refuse a publish, those in logs/ are only reported, since logs are not posted.
 * `scan` and `publish` both use this split.
 */
export function secretFindings(names: readonly string[]): { refusing: string[]; warnings: string[] } {
  const isLog = (name: string): boolean => name.startsWith(`logs${sep}`);
  return { refusing: names.filter((name) => !isLog(name)), warnings: names.filter(isLog) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The public-boundary refusal of text that is posted, or no lines; no lines unless OMC_PUBLIC_BOUNDARY is 1. The PreToolUse guard applies these rules to a `gh pr comment`
 * in a shell command; it cannot see the one omc runs here.
 */
function boundaryRefusal(text: string): string[] {
  // The rules apply only when the switch is on, as the PreToolUse guard reads it (`OMC_PUBLIC_BOUNDARY === '1'`).
  if (process.env.OMC_PUBLIC_BOUNDARY !== '1') return [];
  let settings: ReturnType<typeof loadPublicBoundaryRules>;
  try {
    settings = loadPublicBoundaryRules({ configPath: join(getClaudeConfigDir(), '.omc-config.json'), cwd: process.cwd() });
  } catch (error) {
    return [`error: public boundary rules cannot be read: ${errorMessage(error)}`, 'publish: refused'];
  }
  const lines = text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
  const hits = scanLines(lines, settings).map((hit) => `public boundary: ${hit.category} at line ${hit.line}: ${hit.reason}`);
  return hits.length === 0 ? [] : [...hits, 'publish: refused'];
}

/**
 * The comment body: the report, the evidence block when there is one, then a footer naming the verified head,
 * the OMC version and the skill digest.
 */
export function commentBody(report: string, headSha: string, omcVersion: string, skillDigest: string, evidence = ''): string {
  const block = evidence.trim() === '' ? '' : `\n\n${evidence.trim()}`;
  return `${report.replace(/\n+$/, '')}${block}\n\n---\n<sub>Verified with OMC ${omcVersion} · verify-pr skill ${skillDigest.slice(0, 12)} · head ${headSha}</sub>\n`;
}

/**
 * The text the evidence step would put in the comment: the PNG names of the round's evidence/ directory and, with an assets
 * target, the raw address each one is uploaded to. The path is the one evidence.ts uploads to.
 */
function plannedEvidence(roundDir: string, pr: number, target: AssetsTarget | undefined): string {
  const dir = join(roundDir, 'evidence');
  if (!existsSync(dir)) return '';
  const names = readdirSync(dir).filter((name) => name.endsWith('.png')).sort();
  const addresses = target
    ? names.map((name) => `https://raw.githubusercontent.com/${target.repo}/${target.branch}/verify-pr/pr${pr}/${basename(roundDir)}/evidence/${name}`)
    : [];
  return [...names, ...addresses].join('\n');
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

  // A secret in text that is posted stops the post. Logs are not posted, so a secret in one is only reported.
  const secretFiles = scanArtifacts(options.roundDir, readContext(options.contextPath));
  const findings = secretFindings(secretFiles);
  if (findings.refusing.length > 0) {
    return { code: 1, lines: [...findings.refusing.map((name) => `secret-like text in ${name}`), 'publish: refused'] };
  }
  const logWarnings = findings.warnings.map((name) => `warning: secret-like text in ${name}; logs are not posted`);

  const checked = checkRound(options.roundDir, { contextPath: options.contextPath, contextSha256: options.digest });
  if (checked.code !== 0) return { code: 1, lines: [...checked.lines, 'publish: refused'] };

  // The digest matched, so the context is the one prepare wrote.
  const context = readContext(options.contextPath);

  // The verdict is for the head the round checked: a PR that merged, closed or moved since prepare is not posted to.
  const facts = fetchPrFacts(options.pr, repo);
  if (facts.state !== 'OPEN') return { code: 1, lines: [`error: PR ${options.pr} is ${facts.state}, not OPEN`, 'publish: refused'] };
  if (facts.headRefOid !== context.headSha) {
    return { code: 1, lines: [`error: PR head moved since the round: ${context.headSha} -> ${facts.headRefOid}`, 'publish: refused'] };
  }

  const verdict = readFileSync(join(options.roundDir, 'verdict.txt'), 'utf8').trim() as RoundVerdict;
  const report = readFileSync(join(options.roundDir, 'report.md'), 'utf8');

  const reportRefusal = boundaryRefusal(report);
  if (reportRefusal.length > 0) return { code: 1, lines: reportRefusal };

  // Evidence comes last before the post: an upload to the assets repository happens only once every refusal has passed.
  // The PNG names and the addresses they would be linked under are checked before the first upload.
  let evidence: string;
  try {
    const target = resolveAssetsTarget();
    const evidenceRefusal = boundaryRefusal(plannedEvidence(options.roundDir, options.pr, target));
    if (evidenceRefusal.length > 0) return { code: 1, lines: evidenceRefusal };
    evidence = renderEvidence({ roundDir: options.roundDir, pr: options.pr, target });
  } catch (error) {
    return { code: 1, lines: [`error: evidence upload failed: ${errorMessage(error)}`, 'publish: refused'] };
  }
  const commentPath = join(options.roundDir, 'comment.md');
  const body = commentBody(report, context.headSha, options.omcVersion, options.skillDigest, evidence);
  const bodyRefusal = boundaryRefusal(body);
  if (bodyRefusal.length > 0) return { code: 1, lines: bodyRefusal };
  writeFileSync(commentPath, body);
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
  return { code: 0, lines: [...logWarnings, `published: ${verdict}`, ...checked.lines] };
}
