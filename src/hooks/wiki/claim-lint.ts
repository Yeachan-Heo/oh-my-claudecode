/**
 * Claim checks of wiki_lint (OMC_WIKI_CLAIMS=1), run over the active claims:
 * - claim-contradiction: two claims of one subject and kind with different statements and no reaffirms link
 * - claim-health: no evidence, evidence that drifted or is missing, or a claim past its expires_at
 * - privacy-review: a claim with a recall_* field whose evidence is private
 */

import { listClaims, normalizeClaimText, type Claim } from './claims.js';
import { evidenceState, readEvidence } from './evidence.js';
import type { WikiLintIssue } from './types.js';

/** Append the claim issues of the wiki to `issues`. `now` is the lint time in milliseconds. */
export function detectClaimIssues(root: string, issues: WikiLintIssue[], now: number): void {
  const active = listClaims(root).filter(claim => claim.frontmatter.lifecycle === 'active');
  detectContradictions(active, issues);
  for (const claim of active) {
    detectHealth(root, claim, now, issues);
    detectPrivacy(root, claim, issues);
  }
}

function reaffirmLinked(a: Claim, b: Claim): boolean {
  return (a.frontmatter.annotates === b.frontmatter.id && a.frontmatter.relation === 'reaffirms')
    || (b.frontmatter.annotates === a.frontmatter.id && b.frontmatter.relation === 'reaffirms');
}

function detectContradictions(active: Claim[], issues: WikiLintIssue[]): void {
  const groups = new Map<string, Claim[]>();
  for (const claim of active) {
    const key = `${claim.frontmatter.subject}\u0000${claim.frontmatter.claim_kind}`;
    groups.set(key, [...(groups.get(key) ?? []), claim]);
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (normalizeClaimText(a.text) === normalizeClaimText(b.text) || reaffirmLinked(a, b)) continue;
        issues.push({
          page: a.frontmatter.subject,
          severity: 'warning',
          type: 'claim-contradiction',
          message: `Claims ${a.frontmatter.id} and ${b.frontmatter.id} about ${a.frontmatter.subject} differ: "${a.text}" and "${b.text}"`,
        });
      }
    }
  }
}

function detectHealth(root: string, claim: Claim, now: number, issues: WikiLintIssue[]): void {
  const fm = claim.frontmatter;
  const problems: string[] = [];
  if (fm.evidence.length === 0) problems.push('no evidence');
  for (const id of fm.evidence) {
    const descriptor = readEvidence(root, id);
    if (!descriptor) {
      problems.push(`evidence ${id} not found`);
      continue;
    }
    const { state } = evidenceState(root, descriptor);
    if (state === 'drift') problems.push(`evidence ${id} drifted from ${descriptor.path ?? id}`);
    if (state === 'missing') problems.push(`evidence ${id} is missing (${descriptor.path ?? id})`);
  }
  const expires = fm.expires_at === undefined ? Number.NaN : Date.parse(fm.expires_at);
  if (!Number.isNaN(expires) && expires <= now) problems.push(`expired at ${fm.expires_at}`);
  if (problems.length > 0) {
    issues.push({
      page: fm.subject,
      severity: 'warning',
      type: 'claim-health',
      message: `Claim ${fm.id}: ${problems.join('; ')}`,
    });
  }
}

function detectPrivacy(root: string, claim: Claim, issues: WikiLintIssue[]): void {
  const fm = claim.frontmatter;
  const recalled = fm.recall_summary !== undefined
    || (fm.recall_triggers?.length ?? 0) > 0
    || fm.recall_importance !== undefined
    || (fm.recall_projects?.length ?? 0) > 0;
  if (!recalled) return;
  const privateIds = fm.evidence.filter(id => readEvidence(root, id)?.privacyTier === 'private');
  if (privateIds.length === 0) return;
  issues.push({
    page: fm.subject,
    severity: 'warning',
    type: 'privacy-review',
    message: `Claim ${fm.id} is recalled but rests on private evidence: ${privateIds.join(', ')}`,
  });
}
