/**
 * PR fleet: the registry of PRs that babysit keeps moving, and the escalation
 * of a PR to a human when babysit stops on it.
 *
 * Idea credit: qwen-code (Apache-2.0), takeover fleet visibility: a
 * `needs-human` label set on a stop, a second table of takeovers, and an
 * auto-release after a number of days with a per-run limit.
 *
 * All GitHub access goes through an injected `gh` runner, so the policy is
 * testable without a network. The registry lives in the OMC state root and a
 * corrupt file is an error, never a silent reset (a reset would lose the round
 * counts that decide escalation).
 */
import { randomUUID } from 'crypto';
import {
  AUTO_RELEASE_LIMIT,
  AUTO_RELEASE_MARKER,
  CONSECUTIVE_FAILURE_LIMIT,
  DAY_MS,
  FAILURE_VERDICTS,
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FleetError,
  NEEDS_HUMAN_MARKER,
  PROCESS_START_ID,
  activateEscalationToken,
  armIdentity,
  clearEnrollmentPending,
  clearRearmPending,
  createEscalationLease,
  createReleaseLease,
  deactivateEscalationToken,
  escalationOwnerAlive,
  hasActiveEscalation,
  iso,
  normalizedRepoKey,
  prKey,
  readFleetState,
  releaseClaimActive,
  releaseEscalationLease,
  releaseReleaseLease,
  repairIdentity,
  updateFleetState,
  withFleetStateLock,
  writeFleetState,
  type FleetContext,
  type FleetEntry,
  type FleetVerdict,
} from './state.js';
import {
  assertFleetEnabled,
  editLabel,
  ensureFleetLabels,
  fetchTakeoverPrs,
  hasFleetLabels,
  parseJson,
  removeLabelToleratingMissing,
  run,
} from './github.js';

export {
  AUTO_RELEASE_LIMIT,
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FLEET_VERDICTS,
  FleetError,
  NEEDS_HUMAN_MARKER,
  AUTO_RELEASE_MARKER,
  fleetEnabled,
  readFleetSettings,
  prKey,
  readFleetState,
} from './state.js';
export type {
  FleetContext,
  FleetEntry,
  FleetSettings,
  FleetState,
  FleetVerdict,
} from './state.js';
export { listFleetPrs, resolveFleetRepo } from './github.js';
export type { FleetListRow, FleetPrState } from './github.js';

function markRearmPending(ctx: FleetContext, key: string): string | undefined {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current || current.rearmPending) return undefined;
    current.rearmPending = true;
    const token = randomUUID();
    current.rearmPendingToken = token;
    delete current.enrollmentPendingToken;
    writeFleetState(ctx.stateDir, state);
    return token;
  });
}

/** Only clear the stop label while no newer escalation owns it, revalidating after each edit. */
function removeStaleNeedsHumanLabel(ctx: FleetContext, repo: string, pr: number, key: string): void {
  if (hasActiveEscalation(readFleetState(ctx.stateDir).prs[key])) return;
  const ownedRepairArms = new Set<string>();
  const claimRepair = () => {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current || current.rearmPending) return;
    const arm = markRearmPending(ctx, key);
    if (arm !== undefined) ownedRepairArms.add(arm);
  };
  let converged = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current) {
      converged = true;
      break;
    }
    if (hasActiveEscalation(current)) {
      claimRepair();
      editLabel(ctx, repo, pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
      const after = readFleetState(ctx.stateDir).prs[key];
      if (!after || hasActiveEscalation(after)) {
        converged = true;
        break;
      }
    } else {
      claimRepair();
      removeLabelToleratingMissing(ctx, repo, pr, FLEET_NEEDS_HUMAN_LABEL);
      const after = readFleetState(ctx.stateDir).prs[key];
      if (!after || !hasActiveEscalation(after)) {
        converged = true;
        break;
      }
    }
  }
  if (!converged) {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (current && !current.rearmPending) markRearmPending(ctx, key);
    throw new FleetError('PR fleet stop-label cleanup did not converge across concurrent updates');
  }
  for (const arm of ownedRepairArms) clearRearmPending(ctx, key, arm);
}

function reconcileReleasePending(ctx: FleetContext, repo: string, pr: number, key: string, ownedToken?: string): void {
  const recoveryToken = withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.releasePending) return undefined;
    if (ownedToken !== undefined && current.releasePendingToken === ownedToken) {
      createReleaseLease(ctx.stateDir, ownedToken);
      return ownedToken;
    }
    if (releaseClaimActive(ctx.stateDir, current)) return undefined;
    const token = randomUUID();
    current.releasePendingToken = token;
    writeFleetState(ctx.stateDir, state);
    createReleaseLease(ctx.stateDir, token);
    return token;
  });
  if (recoveryToken === undefined) return;
  try {
    reconcileTakeoverLabel(ctx, repo, pr, key);
    withFleetStateLock(ctx, () => {
      const state = readFleetState(ctx.stateDir);
      const current = state.prs[key];
      if (!current?.releasePending || current.releasePendingToken !== recoveryToken) return;
      delete current.releasePending;
      delete current.releasePendingToken;
      writeFleetState(ctx.stateDir, state);
    });
  } finally {
    releaseReleaseLease(ctx.stateDir, recoveryToken);
  }
}

function reconcileTakeoverLabel(ctx: FleetContext, repo: string, pr: number, key: string): void {
  const ownedRepairArms = new Set<string>();
  const claimRepair = () => {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current || current.rearmPending) return;
    const arm = markRearmPending(ctx, key);
    if (arm !== undefined) ownedRepairArms.add(arm);
  };
  let converged = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current) {
      converged = true;
      break;
    }
    claimRepair();
    if (current.takeover === false) {
      removeLabelToleratingMissing(ctx, repo, pr, FLEET_TAKEOVER_LABEL);
      const after = readFleetState(ctx.stateDir).prs[key];
      if (!after || after.takeover === false) {
        converged = true;
        break;
      }
    } else {
      editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
      const after = readFleetState(ctx.stateDir).prs[key];
      if (!after || after.takeover === true) {
        converged = true;
        break;
      }
    }
  }
  if (!converged) {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (current && !current.rearmPending) markRearmPending(ctx, key);
    throw new FleetError('PR fleet takeover-label cleanup did not converge across concurrent updates');
  }
  for (const arm of ownedRepairArms) clearRearmPending(ctx, key, arm);
}

/** True when the entry still belongs to the same takeover arm and has not been reset by a rearm. */
function escalationArmStillCurrent(entry: FleetEntry | undefined, expected: FleetEntry): entry is FleetEntry {
  return entry !== undefined && armIdentity(entry) === armIdentity(expected) && entry.rounds >= expected.rounds;
}
/** True when a comment carrying the marker was written since `since` (the marker is the once-per-escalation key). */
function markerCommentSince(ctx: FleetContext, repo: string, pr: number, marker: string, arm: string, since: string): boolean {
  const view = parseJson<{ comments?: Array<{ body?: string; createdAt?: string }> }>(
    run(ctx, ['pr', 'view', String(pr), '--repo', repo, '--json', 'comments']),
    `pr view ${repo}#${pr}`,
  );
  const sinceMs = Date.parse(since);
  return (view.comments ?? []).some((c) => {
    const body = c.body ?? '';
    if (!body.includes(marker)) return false;
    const armMatch = /(?:^|\s)arm=([^\s]+)/.exec(body);
    if (armMatch) return armMatch[1] === arm;
    return Date.parse(c.createdAt ?? '') >= sinceMs;
  });
}

function escalate(ctx: FleetContext, entry: FleetEntry): boolean {
  const key = prKey(entry.repo, entry.pr);
  const stillCurrent = () => {
    const current = readFleetState(ctx.stateDir).prs[key];
    return escalationArmStillCurrent(current, entry) && current.needsHumanAt === null && current.escalationPending === true;
  };
  const discardStaleSideEffects = () => {
    removeStaleNeedsHumanLabel(ctx, entry.repo, entry.pr, key);
    return true;
  };

  editLabel(ctx, entry.repo, entry.pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
  if (!stillCurrent()) return discardStaleSideEffects();
  const arm = armIdentity(entry);
  const commented = markerCommentSince(ctx, entry.repo, entry.pr, NEEDS_HUMAN_MARKER, arm, entry.armedAt);
  if (!stillCurrent()) return discardStaleSideEffects();
  if (!commented) {
    const body = [
      `${NEEDS_HUMAN_MARKER} arm=${arm}`,
      '',
      `Automated babysit stopped on this PR after ${entry.rounds} rounds, with ${entry.consecutiveFailures} failed rounds in a row. It is labelled \`${FLEET_NEEDS_HUMAN_LABEL}\` for a person to look at.`,
    ].join('\n');
    run(ctx, ['pr', 'comment', String(entry.pr), '--repo', entry.repo, '--body', body]);
    if (!stillCurrent()) return discardStaleSideEffects();
  }
  return false;
}

function recoverPendingEscalation(ctx: FleetContext, repo: string, pr: number, key: string, preserveOnError = false): FleetEntry | undefined {
  const snapshot = readFleetState(ctx.stateDir).prs[key];
  if (!snapshot?.escalationPending || escalationOwnerAlive(ctx.stateDir, snapshot)) return undefined;
  const claimed = withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.escalationPending || escalationOwnerAlive(ctx.stateDir, current)) return undefined;
    current.escalationOwnerPid = process.pid;
    const token = randomUUID();
    activateEscalationToken(token);
    current.escalationOwnerToken = token;
    if (PROCESS_START_ID !== undefined) current.escalationOwnerStart = PROCESS_START_ID;
    else delete current.escalationOwnerStart;
    try {
      writeFleetState(ctx.stateDir, state);
      createEscalationLease(ctx.stateDir, token);
    } catch (error) {
      deactivateEscalationToken(token);
      try { releaseEscalationLease(ctx.stateDir, token); } catch { /* ignore */ }
      throw error;
    }
    return current;
  });
  if (!claimed) return undefined;
  return runEscalation(ctx, repo, pr, key, claimed, preserveOnError);
}

function runEscalation(ctx: FleetContext, repo: string, pr: number, key: string, entry: FleetEntry, preserveOnError = false): FleetEntry {
  const ownerToken = entry.escalationOwnerToken;
  try {
    const stale = escalate(ctx, entry);
    if (stale) return readFleetState(ctx.stateDir).prs[key] ?? entry;
    const completed = withFleetStateLock(ctx, () => {
      const state = readFleetState(ctx.stateDir);
      const current = state.prs[key];
      if (!escalationArmStillCurrent(current, entry) || current.needsHumanAt !== null || current.escalationPending !== true) {
        return { committed: false, entry: current };
      }
      current.needsHumanAt = entry.escalationPendingAt ?? iso(ctx.now);
      delete current.escalationPending;
      delete current.escalationOwnerPid;
      delete current.escalationOwnerToken;
      delete current.escalationOwnerStart;
      delete current.escalationPendingAt;
      writeFleetState(ctx.stateDir, state);
      return { committed: true, entry: current };
    });
    if (!completed.committed) {
      removeStaleNeedsHumanLabel(ctx, repo, pr, key);
      return readFleetState(ctx.stateDir).prs[key] ?? entry;
    }
    return completed.entry ?? entry;
  } catch (error) {
    let cleanupLabel = false;
    let ownedCleanupArm: string | undefined;
    withFleetStateLock(ctx, () => {
      const state = readFleetState(ctx.stateDir);
      const current = state.prs[key];
      let dirty = false;
      if (current && escalationArmStillCurrent(current, entry) && current.escalationPending === true && current.needsHumanAt === null) {
        if (preserveOnError) {
          delete current.escalationOwnerPid;
          delete current.escalationOwnerToken;
          delete current.escalationOwnerStart;
        } else {
          delete current.escalationPending;
          delete current.escalationOwnerPid;
          delete current.escalationOwnerToken;
          delete current.escalationOwnerStart;
          delete current.escalationPendingAt;
          cleanupLabel = true;
          if (!current.rearmPending) {
            current.rearmPending = true;
            const repairToken = randomUUID();
            current.rearmPendingToken = repairToken;
            ownedCleanupArm = repairToken;
          }
        }
        dirty = true;
      } else if (!preserveOnError && current && !hasActiveEscalation(current)) {
        cleanupLabel = true;
        if (!current.rearmPending) {
          current.rearmPending = true;
          const repairToken = randomUUID();
          current.rearmPendingToken = repairToken;
          ownedCleanupArm = repairToken;
          dirty = true;
        }
      }
      if (dirty) writeFleetState(ctx.stateDir, state);
    });
    if (cleanupLabel) {
      removeStaleNeedsHumanLabel(ctx, repo, pr, key);
      if (ownedCleanupArm !== undefined) clearRearmPending(ctx, key, ownedCleanupArm);
    }
    throw error;
  } finally {
    if (ownerToken !== undefined) {
      deactivateEscalationToken(ownerToken);
      releaseEscalationLease(ctx.stateDir, ownerToken);
    }
  }
}

export interface RoundInput {
  repo: string;
  pr: number;
  round: number;
  verdict: FleetVerdict;
}

/**
 * Records one babysit round. The first record takes the PR over (`omc:takeover`).
 * Escalation happens once per PR: after `maxRounds` records, or after three
 * failed rounds in a row, babysit's stop gets `omc:needs-human` and one comment.
 * The round is persisted before escalation, so a failed label edit is retried by
 * the next record instead of losing the count.
 */
export function recordFleetRound(ctx: FleetContext, input: RoundInput): FleetEntry {
  assertFleetEnabled(ctx);
  const key = prKey(input.repo, input.pr);
  const existing = readFleetState(ctx.stateDir).prs[key];
  if (!existing) {
    ensureFleetLabels(ctx, input.repo);
    // Persist enrollment intent before mutating GitHub so a later lock timeout or failure cannot leave an unrecorded label.
    let enrolledArm: string | undefined;
    updateFleetState(ctx, (state) => {
      if (!state.prs[key]) {
        const armToken = randomUUID();
        enrolledArm = armToken;
        state.prs[key] = {
          repo: input.repo,
          pr: input.pr,
          rounds: 0,
          lastRound: 0,
          lastVerdict: input.verdict,
          consecutiveFailures: 0,
          takeover: true,
          armedAt: iso(ctx.now),
          armToken,
          needsHumanAt: null,
          releasedAt: null,
          rearmPending: true,
          rearmPendingToken: armToken,
          enrollmentPendingToken: armToken,
        };
      }
      return state.prs[key];
    });
    editLabel(ctx, input.repo, input.pr, '--add-label', FLEET_TAKEOVER_LABEL);
    const current = readFleetState(ctx.stateDir).prs[key];
    if (current) {
      if (enrolledArm !== undefined && current.armToken === enrolledArm && current.takeover === true
        && current.rearmPending === true && current.enrollmentPendingToken === enrolledArm) {
        clearEnrollmentPending(ctx, key, enrolledArm);
      } else if (current.takeover === false) {
        reconcilePendingRearm(ctx, input.repo, input.pr, key);
      } else if (!current.rearmPending) {
        reconcileTakeoverLabel(ctx, input.repo, input.pr, key);
      }
    }
  } else {
    if (existing.releasePending) reconcileReleasePending(ctx, input.repo, input.pr, key);
    if (existing.rearmPending) reconcilePendingRearm(ctx, input.repo, input.pr, key);
    recoverPendingEscalation(ctx, input.repo, input.pr, key, true);
  }
  const entry = updateFleetState(ctx, (state) => {
    const previous: FleetEntry = state.prs[key] ?? {
      repo: input.repo,
      pr: input.pr,
      rounds: 0,
      lastRound: 0,
      lastVerdict: input.verdict,
      consecutiveFailures: 0,
      takeover: true,
      armedAt: iso(ctx.now),
      armToken: randomUUID(),
      needsHumanAt: null,
      releasedAt: null,
    };
    const next: FleetEntry = {
      ...previous,
      rounds: previous.rounds + 1,
      lastRound: input.round,
      lastVerdict: input.verdict,
      consecutiveFailures: FAILURE_VERDICTS.has(input.verdict) ? previous.consecutiveFailures + 1 : 0,
    };
    state.prs[key] = next;
    return next;
  });

  const stopped = entry.rounds >= ctx.settings.maxRounds || entry.consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT;
  if (entry.needsHumanAt === null && entry.escalationPending !== true && stopped) {
    const claimed = withFleetStateLock(ctx, () => {
      const state = readFleetState(ctx.stateDir);
      const current = state.prs[key];
      if (!escalationArmStillCurrent(current, entry) || current.needsHumanAt !== null || current.escalationPending === true) {
        return { claimed: false, entry: current };
      }
      current.escalationPending = true;
      current.escalationOwnerPid = process.pid;
      const token = randomUUID();
      activateEscalationToken(token);
      current.escalationOwnerToken = token;
      if (PROCESS_START_ID !== undefined) current.escalationOwnerStart = PROCESS_START_ID;
      else delete current.escalationOwnerStart;
      current.escalationPendingAt = iso(ctx.now);
      try {
        writeFleetState(ctx.stateDir, state);
        createEscalationLease(ctx.stateDir, token);
      } catch (error) {
        deactivateEscalationToken(token);
        try { releaseEscalationLease(ctx.stateDir, token); } catch { /* ignore */ }
        throw error;
      }
      return { claimed: true, entry: current };
    });
    if (!claimed.claimed || !claimed.entry) return claimed.entry ?? entry;
    return runEscalation(ctx, input.repo, input.pr, key, claimed.entry);
  }
  return entry;
}

export interface SweepOutcome {
  pr: number;
  action: 'released' | 'skipped';
  reason: string;
}


interface EscalationSnapshot {
  arm: string;
  needsHumanAt: string;
}

function sameEscalation(entry: FleetEntry | undefined, expected: EscalationSnapshot): entry is FleetEntry {
  return entry !== undefined && armIdentity(entry) === expected.arm && entry.needsHumanAt === expected.needsHumanAt;
}

function releaseStillValid(entry: FleetEntry | undefined, expected: EscalationSnapshot): entry is FleetEntry {
  return sameEscalation(entry, expected) && entry.takeover === true;
}

/**
 * Releases the takeover of PRs that have stayed stopped longer than
 * autoReleaseDays: removes omc:takeover, leaves omc:needs-human, and comments
 * once. Candidates are the open PRs carrying both labels whose escalation is
 * older than the limit; the oldest go first, at most AUTO_RELEASE_LIMIT per
 * run. Each candidate's labels and escalation record are read again right
 * before the change, and the final write only lands while that escalation is
 * still current, so a rearm during a slow sweep is never undone.
 */
export function sweepFleetPrs(ctx: FleetContext, repo: string): SweepOutcome[] {
  assertFleetEnabled(ctx);
  let listed = fetchTakeoverPrs(ctx, repo, false);
  let state = readFleetState(ctx.stateDir);
  let recoveredAny = false;
  const listedNumbers = new Set(listed.map((pr) => pr.number));
  for (const pr of listed) {
    const key = prKey(repo, pr.number);
    const entry = state.prs[key];
    if (entry?.releasePending) {
      try {
        reconcileReleasePending(ctx, repo, pr.number, key);
        recoveredAny = true;
      } catch (error) {
        if (!(error instanceof FleetError)) throw error;
      }
    }
    if (entry?.escalationPending && !escalationOwnerAlive(ctx.stateDir, entry)) {
      try {
        if (recoverPendingEscalation(ctx, repo, pr.number, key, true)) recoveredAny = true;
      } catch (error) {
        if (!(error instanceof FleetError)) throw error;
      }
    } else if (entry?.rearmPending) {
      try {
        reconcilePendingRearm(ctx, repo, pr.number, key);
        recoveredAny = true;
      } catch (error) {
        if (!(error instanceof FleetError)) throw error;
      }
    }
  }
  const repoPrefix = `${normalizedRepoKey(repo)}#`;
  for (const [key, entry] of Object.entries(state.prs)) {
    if (!key.startsWith(repoPrefix) || listedNumbers.has(entry.pr) || (!entry.rearmPending && !entry.releasePending)) continue;
    try {
      if (entry.releasePending) reconcileReleasePending(ctx, repo, entry.pr, key);
      if (readFleetState(ctx.stateDir).prs[key]?.rearmPending) reconcilePendingRearm(ctx, repo, entry.pr, key);
      recoveredAny = true;
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
    }
  }
  if (recoveredAny) {
    listed = fetchTakeoverPrs(ctx, repo, false);
    state = readFleetState(ctx.stateDir);
  }
  const cutoff = ctx.now - ctx.settings.autoReleaseDays * DAY_MS;
  const candidates: Array<{ pr: number; stoppedAt: number; expected: EscalationSnapshot }> = [];
  for (const pr of listed) {
    const entry = state.prs[prKey(repo, pr.number)];
    if (!hasFleetLabels(pr.labels) || !entry || entry.needsHumanAt === null) continue;
    const stoppedAt = Date.parse(entry.needsHumanAt);
    if (stoppedAt < cutoff) {
      candidates.push({ pr: pr.number, stoppedAt, expected: { arm: armIdentity(entry), needsHumanAt: entry.needsHumanAt } });
    }
  }
  candidates.sort((a, b) => a.stoppedAt - b.stoppedAt);

  const outcomes: SweepOutcome[] = [];
  let released = 0;
  for (const candidate of candidates) {
    if (released >= AUTO_RELEASE_LIMIT) break;
    try {
      const live = parseJson<{ labels?: Array<{ name: string }> }>(
        run(ctx, ['pr', 'view', String(candidate.pr), '--repo', repo, '--json', 'labels']),
        `pr view ${repo}#${candidate.pr}`,
      );
      if (!hasFleetLabels(live.labels ?? [])) {
        outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'labels changed since the list; left alone' });
        continue;
      }
      const key = prKey(repo, candidate.pr);
      if (!releaseStillValid(readFleetState(ctx.stateDir).prs[key], candidate.expected)) {
        outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed since the list; left alone' });
        continue;
      }
      // The comment goes first and the label second: if either gh call fails, the PR still carries omc:takeover, so a
      // later sweep lists it and retries. A duplicate comment on retry is harmless; a missing one is not.
      const body = [
        AUTO_RELEASE_MARKER,
        '',
        `The takeover of this PR was released automatically: babysit has stayed stopped for more than ${ctx.settings.autoReleaseDays} days. \`${FLEET_NEEDS_HUMAN_LABEL}\` stays on it. Run \`omc fleet rearm\` to take the PR over again.`,
      ].join('\n');
      run(ctx, ['pr', 'comment', String(candidate.pr), '--repo', repo, '--body', body]);
      if (!releaseStillValid(readFleetState(ctx.stateDir).prs[key], candidate.expected)) {
        outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed while releasing; left armed' });
        continue;
      }
      const prepared = withFleetStateLock(ctx, () => {
        const current = readFleetState(ctx.stateDir);
        const entry = current.prs[key];
        if (!releaseStillValid(entry, candidate.expected)) return { status: 'changed' as const };
        if (releaseClaimActive(ctx.stateDir, entry)) return { status: 'active' as const };
        const token = randomUUID();
        current.prs[key] = { ...entry, releasePending: true, releasePendingToken: token };
        writeFleetState(ctx.stateDir, current);
        createReleaseLease(ctx.stateDir, token);
        return { status: 'ready' as const, token };
      });
      if (prepared.status !== 'ready') {
        outcomes.push({
          pr: candidate.pr,
          action: 'skipped',
          reason: prepared.status === 'active'
            ? 'another sweep is releasing; left alone'
            : 'escalation changed while releasing; left armed',
        });
        continue;
      }
      const releaseToken = prepared.token;
      let committed: { released: boolean; entry?: FleetEntry; owned?: boolean };
      try {
        editLabel(ctx, repo, candidate.pr, '--remove-label', FLEET_TAKEOVER_LABEL);

        committed = withFleetStateLock(ctx, () => {
          const current = readFleetState(ctx.stateDir);
          const entry = current.prs[key];
          if (!releaseStillValid(entry, candidate.expected) || entry.releasePendingToken !== releaseToken) {
            return { released: false, entry, owned: false };
          }
          const next: FleetEntry = { ...entry, takeover: false, releasedAt: iso(ctx.now) };
          delete next.releasePending;
          delete next.releasePendingToken;
          current.prs[key] = next;
          writeFleetState(ctx.stateDir, current);
          return { released: true, entry: next, owned: true };
        });
      } finally {
        releaseReleaseLease(ctx.stateDir, releaseToken);
      }
      if (!committed.released) {
        if (committed.entry && !sameEscalation(committed.entry, candidate.expected)) {
          // A rearm or newer release landed after this stale sweep passed its checks: honor the latest takeover state.
          reconcileReleasePending(ctx, repo, candidate.pr, key, releaseToken);
          outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed while releasing; left armed' });
        } else if (committed.owned === false) {
          if (!committed.entry?.releasePending) reconcileTakeoverLabel(ctx, repo, candidate.pr, key);
          outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'release claim changed while releasing; left alone' });
        } else {
          if (readFleetState(ctx.stateDir).prs[key]?.releasePending) {
            reconcileReleasePending(ctx, repo, candidate.pr, key, releaseToken);
          }
          outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'takeover already released' });
        }
        continue;
      }
      released++;
      outcomes.push({ pr: candidate.pr, action: 'released', reason: 'stopped longer than the limit' });
    } catch (error) {
      // One PR's failing gh call does not stop the sweep: the candidates after it are still tried.
      if (!(error instanceof FleetError)) throw error;
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: error.message.split('\n')[0] });
    }
  }
  return outcomes;
}

function reconcilePendingRearm(ctx: FleetContext, repo: string, pr: number, key: string): void {
  const before = readFleetState(ctx.stateDir).prs[key];
  const ownedRepairArms = new Set<string>();
  const beforeRepair = before ? repairIdentity(before) : undefined;
  if (beforeRepair !== undefined) ownedRepairArms.add(beforeRepair);
  const claimRepair = () => {
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!current || current.rearmPending) return;
    const arm = markRearmPending(ctx, key);
    if (arm !== undefined) ownedRepairArms.add(arm);
  };

  if (!hasActiveEscalation(before)) {
    removeLabelToleratingMissing(ctx, repo, pr, FLEET_NEEDS_HUMAN_LABEL);
  }
  // Re-assert repair ownership after the initial removal in case a concurrent reconciliation cleared the old arm.
  claimRepair();
  editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  const after = readFleetState(ctx.stateDir).prs[key];
  if (hasActiveEscalation(after)) {
    // An escalation claimed or completed while this removal was in flight; keep its stop label in place.
    claimRepair();
    editLabel(ctx, repo, pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
    const current = readFleetState(ctx.stateDir).prs[key];
    if (!hasActiveEscalation(current)) {
      // A rearm superseded that escalation while the restoration was in flight: durably undo the stale label.
      claimRepair();
      removeStaleNeedsHumanLabel(ctx, repo, pr, key);
    }
  }

  const latest = readFleetState(ctx.stateDir).prs[key];
  if (latest?.takeover === false) {
    // A sweep released the PR while this repair was in flight: reconcile the takeover label to the latest state.
    claimRepair();
    let converged = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = readFleetState(ctx.stateDir).prs[key];
      if (!state) {
        converged = true;
        break;
      }
      if (state.takeover === false) {
        removeLabelToleratingMissing(ctx, repo, pr, FLEET_TAKEOVER_LABEL);
        const afterRemoval = readFleetState(ctx.stateDir).prs[key];
        if (!afterRemoval || afterRemoval.takeover === false) {
          converged = true;
          break;
        }
      } else {
        // A newer rearm superseded the release while removal was in flight; restore its takeover label.
        claimRepair();
        editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
        const afterAdd = readFleetState(ctx.stateDir).prs[key];
        if (!afterAdd || afterAdd.takeover === true) {
          converged = true;
          break;
        }
      }
    }
    if (!converged) {
      // State changed after every compensating edit; retain a durable repair for the latest arm.
      const current = readFleetState(ctx.stateDir).prs[key];
      if (current && !current.rearmPending) markRearmPending(ctx, key);
      return;
    }
  }

  for (const arm of ownedRepairArms) clearRearmPending(ctx, key, arm);
}

export function rearmFleetPr(ctx: FleetContext, repo: string, pr: number): FleetEntry {
  assertFleetEnabled(ctx);
  const key = prKey(repo, pr);
  const entry = readFleetState(ctx.stateDir).prs[key];
  if (!entry) throw new FleetError(`no fleet record for ${key}`);

  // Invalidate the old escalation arm and mark the rearm pending before touching labels: a stale escalation then fails
  // its arm checks and removes any needs-human label it adds, while a failed label edit is reconciled on the next round.
  updateFleetState(ctx, (state) => {
    const next: FleetEntry = {
      ...(state.prs[key] ?? entry),
      rounds: 0,
      consecutiveFailures: 0,
      takeover: true,
      armedAt: iso(ctx.now),
      armToken: randomUUID(),
      needsHumanAt: null,
      releasedAt: null,
      rearmPending: true,
      rearmPendingToken: randomUUID(),
    };
    delete next.enrollmentPendingToken;
    delete next.escalationPending;
    delete next.escalationOwnerPid;
    delete next.escalationOwnerToken;
    delete next.escalationOwnerStart;
    delete next.escalationPendingAt;
    state.prs[key] = next;
    return next;
  });
  reconcilePendingRearm(ctx, repo, pr, key);
  return readFleetState(ctx.stateDir).prs[key] ?? entry;
}
