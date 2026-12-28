/**
 * Claim checks of wiki_lint (OMC_WIKI_CLAIMS=1), run over the active claims:
 * - claim-contradiction: a contradicts annotation and the claim it annotates, both live
 * - claim-health: no evidence, evidence that drifted or is missing, or a claim past its expires_at
 * - privacy-review: a claim with a recall_* field whose evidence is private
 */
import { listLiveClaims } from './claims.js';
import { evidenceState, readEvidence } from './wiki-evidence.js';
import { readPage } from './storage.js';
/** Append the claim issues of the wiki to `issues`. `now` is the lint time in milliseconds. */
export function detectClaimIssues(root, issues, now) {
    const active = listLiveClaims(root);
    detectContradictions(active, issues);
    for (const claim of active) {
        detectHealth(root, claim, now, issues);
        detectPrivacy(root, claim, issues);
    }
}
/** Two claims contradict only when the writer says so: a contradicts annotation and the claim it annotates. */
function detectContradictions(active, issues) {
    const byId = new Map(active.map(claim => [claim.frontmatter.id, claim]));
    for (const claim of active) {
        const target = claim.frontmatter.annotates === undefined ? undefined : byId.get(claim.frontmatter.annotates);
        if (claim.frontmatter.relation !== 'contradicts' || target === undefined)
            continue;
        issues.push({
            page: target.frontmatter.subject,
            severity: 'warning',
            type: 'claim-contradiction',
            message: `Claims ${target.frontmatter.id} and ${claim.frontmatter.id} about ${target.frontmatter.subject} differ: "${target.text}" and "${claim.text}"`,
        });
    }
}
function detectHealth(root, claim, now, issues) {
    const fm = claim.frontmatter;
    const problems = [];
    if (!readPage(root, fm.subject))
        problems.push(`subject page ${fm.subject} not found`);
    if (fm.to !== undefined && !readPage(root, fm.to))
        problems.push(`relation target page ${fm.to} not found`);
    if (fm.evidence.length === 0)
        problems.push('no evidence');
    for (const id of fm.evidence) {
        const descriptor = readEvidence(root, id);
        if (!descriptor) {
            problems.push(`evidence ${id} not found`);
            continue;
        }
        const { state } = evidenceState(root, descriptor);
        if (state === 'drift')
            problems.push(`evidence ${id} drifted from ${descriptor.path ?? id}`);
        if (state === 'missing')
            problems.push(`evidence ${id} is missing (${descriptor.path ?? id})`);
    }
    const expires = fm.expires_at === undefined ? Number.NaN : Date.parse(fm.expires_at);
    if (!Number.isNaN(expires) && expires <= now)
        problems.push(`expired at ${fm.expires_at}`);
    if (problems.length > 0) {
        issues.push({
            page: fm.subject,
            severity: 'warning',
            type: 'claim-health',
            message: `Claim ${fm.id}: ${problems.join('; ')}`,
        });
    }
}
function detectPrivacy(root, claim, issues) {
    const fm = claim.frontmatter;
    const recalled = fm.recall_summary !== undefined
        || (fm.recall_triggers?.length ?? 0) > 0
        || fm.recall_importance !== undefined
        || (fm.recall_projects?.length ?? 0) > 0;
    if (!recalled)
        return;
    const privateIds = fm.evidence.filter(id => readEvidence(root, id)?.privacyTier === 'private');
    if (privateIds.length === 0)
        return;
    issues.push({
        page: fm.subject,
        severity: 'warning',
        type: 'privacy-review',
        message: `Claim ${fm.id} is recalled but rests on private evidence: ${privateIds.join(', ')}`,
    });
}
