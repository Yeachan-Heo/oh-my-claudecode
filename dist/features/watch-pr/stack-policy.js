import { decideWatchVerdict } from './policy.js';
import { sameWatchIdentity, } from './snapshots.js';
const isOpen = (row) => row.state === 'open';
function legacyVerdict(row, nowMs) {
    const firstSeen = row.checks.kind !== 'unavailable' ? row.checks.firstSeen : undefined;
    return decideWatchVerdict({
        number: row.identity.number, headSha: row.identity.headSha, state: 'open', isDraft: row.isDraft,
        mergeable: row.mergeable,
        mergeStateStatus: row.mergeStateStatus === 'conflicting' ? 'dirty' : row.mergeStateStatus,
        reviewDecision: row.reviewDecision === 'review_required' ? 'none' : row.reviewDecision,
        checks: row.checks.kind === 'available' ? row.checks.checks : [],
    }, {
        nowMs, reviewRequired: row.reviewRequired || row.reviewDecision === 'review_required',
        noChecksFirstSeenMs: firstSeen && sameWatchIdentity(row.identity, firstSeen.identity)
            ? Date.parse(firstSeen.observedAt) : undefined,
    });
}
/** Whole-stack blocker tiers run before any waiting state. Clear never authorizes a merge. */
export function selectWatchStackVerdict(snapshots, options) {
    const rows = snapshots.map((row) => ({ row, verdict: isOpen(row) ? legacyVerdict(row, options.nowMs) : null }));
    const blocked = (row, tier, reasons, failure) => ({ kind: 'blocked', tier, target: row.identity, reasons, ...(failure ? { failure } : {}) });
    for (const { row } of rows)
        if (isOpen(row) && (row.mergeable === 'conflicting' || row.mergeStateStatus === 'dirty' || row.mergeStateStatus === 'conflicting'))
            return blocked(row, 'conflict', ['merge conflicts; branch owner decides the resolution']);
    for (const { row } of rows) {
        if (!isOpen(row))
            continue;
        if (row.threads.kind === 'unavailable')
            return blocked(row, 'threads', [row.threads.failure.detail], row.threads.failure);
        const unresolved = row.threads.threads.filter((thread) => !thread.resolved && thread.inScope);
        if (unresolved.length)
            return blocked(row, 'threads', [`unresolved in-scope review threads: ${unresolved.map((t) => t.id).join(', ')}`]);
    }
    for (const { row, verdict } of rows) {
        if (!isOpen(row))
            continue;
        if (row.checks.kind === 'unavailable')
            return blocked(row, 'ci', [row.checks.failure.detail], row.checks.failure);
        const checks = row.checks.kind === 'available' ? row.checks.checks : [];
        if (checks.some((check) => check.state === 'fail' || check.state === 'cancel') ||
            (row.mergeStateStatus === 'unstable' && !checks.some((check) => check.state === 'pending')))
            return blocked(row, 'ci', verdict.reasons);
    }
    // Unlike upstream, BLOCKED cannot be overridden by a successful head rollup.
    // Drafts and unknown mergeability retain the existing OMC waiting semantics.
    for (const { row, verdict } of rows) {
        if (row.state === 'closed')
            return blocked(row, 'gate', ['PR closed without merge']);
        if (verdict?.kind === 'blocked')
            return blocked(row, 'gate', verdict.reasons);
    }
    for (const { row, verdict } of rows)
        if (verdict?.kind === 'waiting')
            return { kind: 'waiting', frontier: row.identity, reason: 'gates', reasons: verdict.reasons };
    const contribution = (row) => row.state === 'merged'
        ? { kind: 'merged', identity: row.identity, mergedAt: row.mergedAt }
        : { kind: 'ready', identity: row.identity };
    const mergedRows = snapshots.filter((row) => row.state === 'merged');
    if (mergedRows.length === snapshots.length) {
        const merged = (row) => ({ kind: 'merged', identity: row.identity, mergedAt: row.mergedAt });
        return { kind: 'allMerged', prs: [merged(mergedRows[0]), ...mergedRows.slice(1).map(merged)] };
    }
    return { kind: 'clear', prs: [contribution(snapshots[0]), ...snapshots.slice(1).map(contribution)] };
}
/** One observation, supplied clock and sequence. This schedules and persists nothing. */
export function observeWatchStatus(observation) {
    let verdict = selectWatchStackVerdict(observation.snapshots, { nowMs: Date.parse(observation.observedAt) });
    if (observation.mode === 'queued-stack' && verdict.kind === 'clear') {
        const frontier = verdict.prs.find((pr) => pr.kind === 'ready');
        verdict = { kind: 'waiting', frontier: frontier.identity, reason: 'merge-queue', reasons: ['readiness is not completion; unmerged PRs remain'] };
    }
    const blockerExits = { conflict: 2, threads: 3, ci: 4, gate: 6 };
    const exitCode = verdict.kind === 'blocked' ? verdict.failure ? 7 : blockerExits[verdict.tier]
        : verdict.kind === 'waiting' ? 5 : 0;
    return { ...observation, kind: 'STATUS', terminal: true, reason: 'status-only', verdict, exitCode, mergeAuthorized: false, queueComplete: verdict.kind === 'allMerged' };
}
export function queryBackoffSeconds(interval, failures) {
    if (!Number.isFinite(interval) || interval < 0 || !Number.isSafeInteger(failures) || failures < 1)
        throw new RangeError('interval must be finite and nonnegative; failures must be a positive safe integer');
    return Math.min(Math.max(interval, 60) * 2 ** (failures - 1), 300);
}
