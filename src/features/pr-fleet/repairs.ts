import { randomUUID } from 'crypto';
import {
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FleetError,
  addRepairClaim,
  clearRearmPending,
  createReleaseLease,
  createRepairLease,
  hasActiveEscalation,
  readFleetState,
  releaseClaimActive,
  releaseReleaseLease,
  releaseRepairLease,
  repairClaimActive,
  repairClaimTokens,
  withFleetStateLock,
  writeFleetState,
  type FleetContext,
} from './state.js';
import { editLabel, removeLabelToleratingMissing } from './github.js';

export function markRearmPending(ctx: FleetContext, key: string, holdLease = false): string | undefined {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current || current.rearmPending) return undefined;
    const token = randomUUID();
    addRepairClaim(current, token);
    delete current.enrollmentPendingToken;
    writeFleetState(ctx.stateDir, state);
    if (holdLease) createRepairLease(ctx.stateDir, token);
    return token;
  });
}

/** Ensures this operation owns a durable repair token before it edits labels. */
function ensureOwnedRepairClaim(ctx: FleetContext, key: string, owned: Set<string>): void {
  const snapshot = readFleetState(ctx.stateDir).prs[key];
  if (!snapshot) return;
  if (repairClaimTokens(snapshot).some((token) => owned.has(token))) return;
  const token = randomUUID();
  const claimed = withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current) return false;
    if (repairClaimTokens(current).some((existing) => owned.has(existing))) return false;
    addRepairClaim(current, token);
    writeFleetState(ctx.stateDir, state);
    createRepairLease(ctx.stateDir, token);
    return true;
  });
  if (claimed) owned.add(token);
}

function adoptPendingRepairLease(ctx: FleetContext, key: string): { active?: boolean; token?: string } {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.rearmPending) return {};
    if (repairClaimActive(ctx.stateDir, current)) return { active: true };
    const tokens = repairClaimTokens(current);
    const token = tokens[0];
    let changed = false;
    if (current.rearmPendingToken !== token) {
      current.rearmPendingToken = token;
      changed = true;
    }
    if (current.repairTokens !== undefined) {
      delete current.repairTokens;
      changed = true;
    }
    if (changed) writeFleetState(ctx.stateDir, state);
    createRepairLease(ctx.stateDir, token);
    return { token };
  });
}

/** Only clear the stop label while no newer escalation owns it, revalidating after each edit. */
export function removeStaleNeedsHumanLabel(ctx: FleetContext, repo: string, pr: number, key: string): void {
  if (hasActiveEscalation(readFleetState(ctx.stateDir).prs[key])) return;
  const ownedRepairArms = new Set<string>();
  const claimRepair = () => ensureOwnedRepairClaim(ctx, key, ownedRepairArms);
  try {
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
  } finally {
    for (const arm of ownedRepairArms) releaseRepairLease(ctx.stateDir, arm);
  }
}

export function reconcileReleasePending(ctx: FleetContext, repo: string, pr: number, key: string, ownedToken?: string): void {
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

export function reconcileTakeoverLabel(ctx: FleetContext, repo: string, pr: number, key: string): void {
  const ownedRepairArms = new Set<string>();
  const claimRepair = () => ensureOwnedRepairClaim(ctx, key, ownedRepairArms);
  try {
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
  } finally {
    for (const arm of ownedRepairArms) releaseRepairLease(ctx.stateDir, arm);
  }
}


export function reconcilePendingRearm(ctx: FleetContext, repo: string, pr: number, key: string, ownedToken?: string): void {
  const before = readFleetState(ctx.stateDir).prs[key];
  const ownedRepairArms = new Set<string>();
  if (ownedToken !== undefined) {
    ownedRepairArms.add(ownedToken);
  } else if (before?.rearmPending) {
    const adopted = adoptPendingRepairLease(ctx, key);
    if (adopted.active) return;
    if (adopted.token !== undefined) ownedRepairArms.add(adopted.token);
  }
  const claimRepair = () => ensureOwnedRepairClaim(ctx, key, ownedRepairArms);

  try {
    claimRepair();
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
  } finally {
    for (const arm of ownedRepairArms) releaseRepairLease(ctx.stateDir, arm);
  }
}
