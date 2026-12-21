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

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { isProcessAlive } from '../../platform/index.js';
import { type GhRunner } from '../../factory/map-ingest.js';

export const FLEET_TAKEOVER_LABEL = 'omc:takeover';
export const FLEET_NEEDS_HUMAN_LABEL = 'omc:needs-human';
export const NEEDS_HUMAN_MARKER = '<!-- omc-fleet needs-human -->';
export const AUTO_RELEASE_MARKER = '<!-- omc-fleet auto-release -->';

const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_AUTO_RELEASE_DAYS = 3;
const CONSECUTIVE_FAILURE_LIMIT = 3;
/** Takeovers released by one sweep at most. */
export const AUTO_RELEASE_LIMIT = 3;
const DAY_MS = 24 * 3600_000;
const STATE_LOCK_TIMEOUT_MS = 10_000;
const ACTIVE_ESCALATION_TOKENS = new Set<string>();
const ACTIVE_RELEASE_TOKENS = new Set<string>();

function readProcessStartId(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return afterComm[19];
  } catch {
    return undefined;
  }
}

const PROCESS_START_ID = readProcessStartId(process.pid);

export const FLEET_VERDICTS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const;
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];
const FAILURE_VERDICTS: ReadonlySet<FleetVerdict> = new Set<FleetVerdict>(['blocked', 'failed']);

export class FleetError extends Error {}

/** The feature is off unless OMC_FLEET is exactly "1". */
export function fleetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_FLEET === '1';
}

export interface FleetSettings {
  maxRounds: number;
  autoReleaseDays: number;
}

function readPositive(raw: string | undefined, name: string, fallback: number, integer: boolean): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
    throw new FleetError(`${name} must be a positive ${integer ? 'integer' : 'number'}, got "${raw}"`);
  }
  return value;
}

/** Unset variables take the defaults; a malformed value is refused, not guessed. */
export function readFleetSettings(env: NodeJS.ProcessEnv = process.env): FleetSettings {
  return {
    maxRounds: readPositive(env.OMC_FLEET_MAX_ROUNDS, 'OMC_FLEET_MAX_ROUNDS', DEFAULT_MAX_ROUNDS, true),
    autoReleaseDays: readPositive(env.OMC_FLEET_AUTO_RELEASE_DAYS, 'OMC_FLEET_AUTO_RELEASE_DAYS', DEFAULT_AUTO_RELEASE_DAYS, false),
  };
}

export interface FleetContext {
  /** Directory holding pr-fleet.json (the OMC state directory, resolved by the caller). */
  stateDir: string;
  gh: GhRunner;
  settings: FleetSettings;
  /** Set by the caller from fleetEnabled(). Recording and rearming refuse to run while it is false. */
  enabled: boolean;
  now: number;
  /** How long a registry write waits for the lock. Defaults to 10 s; tests shorten it. */
  stateLockTimeoutMs?: number;
}

export interface FleetEntry {
  repo: string;
  pr: number;
  rounds: number;
  lastRound: number;
  lastVerdict: FleetVerdict;
  consecutiveFailures: number;
  takeover: boolean;
  /** When the takeover began or was last re-armed; comments older than this do not count. */
  armedAt: string;
  /** Unique generation identity for each arm, independent of armedAt timestamps. */
  armToken?: string;
  /** When the PR was escalated to a human; null while babysit still works on it. */
  needsHumanAt: string | null;
  releasedAt: string | null;
  /** True while rearmFleetPr is finishing its label edits; the next round reconciles labels if it failed midway. */
  rearmPending?: boolean;
  /** True while a sweep's takeover-label removal is in flight; reconciliation restores/deletes the label if it failed midway. */
  releasePending?: boolean;
  /** Operation token pairing releasePending with its liveness lease. */
  releasePendingToken?: string;
  /** Token identifying this entry's own initial-enrollment repair claim. */
  enrollmentPendingToken?: string;
  /** True while an escalation is in flight; needsHumanAt stays null until its label and comment complete. */
  escalationPending?: boolean;
  /** PID of the process holding the pending escalation, so a crashed recorder can be recovered safely. */
  escalationOwnerPid?: number;
  /** Per-process-instance token, so a reused PID is not mistaken for the original recorder. */
  escalationOwnerToken?: string;
  /** Process start identifier paired with escalationOwnerPid on platforms that expose one. */
  escalationOwnerStart?: string;
  /** When the pending escalation stopped the PR; recovery keeps this timestamp for the auto-release age. */
  escalationPendingAt?: string;
}

export interface FleetState {
  version: 1;
  prs: Record<string, FleetEntry>;
}

const FleetEntrySchema = z.object({
  repo: z.string(),
  pr: z.number().int(),
  rounds: z.number().int(),
  lastRound: z.number().int(),
  lastVerdict: z.enum(FLEET_VERDICTS),
  consecutiveFailures: z.number().int(),
  takeover: z.boolean(),
  armedAt: z.string(),
  armToken: z.string().optional(),
  needsHumanAt: z.string().nullable(),
  releasedAt: z.string().nullable(),
  rearmPending: z.boolean().optional(),
  releasePending: z.boolean().optional(),
  releasePendingToken: z.string().optional(),
  enrollmentPendingToken: z.string().optional(),
  escalationPending: z.boolean().optional(),
  escalationOwnerPid: z.number().int().optional(),
  escalationOwnerToken: z.string().optional(),
  escalationOwnerStart: z.string().optional(),
  escalationPendingAt: z.string().optional(),
});

const FleetStateSchema = z.object({
  version: z.literal(1),
  prs: z.record(z.string(), FleetEntrySchema),
});

function normalizedRepoKey(repo: string): string {
  return repo.trim().toLowerCase();
}

export function prKey(repo: string, pr: number): string {
  return `${normalizedRepoKey(repo)}#${pr}`;
}

function statePath(stateDir: string): string {
  return join(stateDir, 'pr-fleet.json');
}

function normalizedEntryPriority(entry: FleetEntry): number {
  if (entry.takeover === true && entry.needsHumanAt !== null) return 4;
  if (entry.takeover === true && entry.escalationPending === true) return 3;
  if (entry.takeover === true) return 2;
  if (entry.needsHumanAt !== null || entry.escalationPending === true) return 1;
  return 0;
}

/** Pick the entry that preserves an active escalation when normalized repository keys collide. */
function preferNormalizedEntry(candidate: FleetEntry, current: FleetEntry): boolean {
  const candidatePriority = normalizedEntryPriority(candidate);
  const currentPriority = normalizedEntryPriority(current);
  if (candidatePriority !== currentPriority) return candidatePriority > currentPriority;
  if (candidate.needsHumanAt !== null && current.needsHumanAt !== null) {
    return Date.parse(candidate.needsHumanAt) < Date.parse(current.needsHumanAt);
  }
  return candidate.rounds > current.rounds;
}

export function readFleetState(stateDir: string): FleetState {
  const path = statePath(stateDir);
  if (!existsSync(path)) return { version: 1, prs: {} };
  try {
    const parsed = FleetStateSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')) as unknown);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'unexpected shape');
    const prs: Record<string, FleetEntry> = {};
    for (const entry of Object.values(parsed.data.prs)) {
      const normalized = prKey(entry.repo, entry.pr);
      const current = prs[normalized];
      if (current === undefined || preferNormalizedEntry(entry, current)) prs[normalized] = entry;
    }
    return { version: 1, prs };
  } catch (error) {
    throw new FleetError(`cannot read ${path} (fix or remove it; a reset would lose the round counts): ${(error as Error).message}`);
  }
}

function writeFleetState(stateDir: string, state: FleetState): void {
  mkdirSync(stateDir, { recursive: true });
  atomicWriteJsonSync(statePath(stateDir), state);
}

/**
 * Read, change and write the registry under one lock, so a write from another `omc fleet` process is not lost. The
 * change must not wait on GitHub: callers do their gh calls outside it.
 */
function withFleetStateLock<T>(ctx: FleetContext, fn: () => T): T {
  return withFileLockSync(lockPathFor(statePath(ctx.stateDir)), fn, { timeoutMs: ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS });
}

function updateFleetState<T>(ctx: FleetContext, update: (state: FleetState) => T): T {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const result = update(state);
    writeFleetState(ctx.stateDir, state);
    return result;
  });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Run one gh call; a non-zero status is an error carrying gh's own diagnostics. */
function run(ctx: FleetContext, args: string[]): string {
  const result = ctx.gh(args);
  if (result.status !== 0) {
    throw new FleetError(`gh ${args.slice(0, 2).join(' ')} failed:\n${result.stderr.trim().slice(0, 400)}`);
  }
  return result.stdout;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FleetError(`cannot parse gh output for ${what}`);
  }
}

/**
 * Creates the two fleet labels. Each label is created directly rather than looked up first: a label list is capped and
 * can miss a label that exists, so "already exists" is the answer that means the label is in place.
 */
function ensureFleetLabels(ctx: FleetContext, repo: string): void {
  for (const label of [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]) {
    const result = ctx.gh(['label', 'create', label, '--repo', repo, '--color', '7c7c7c']);
    if (result.status !== 0 && !/already exists/i.test(result.stderr)) {
      throw new FleetError(`gh label create failed:\n${result.stderr.trim().slice(0, 400)}`);
    }
  }
}

function assertFleetEnabled(ctx: FleetContext): void {
  if (!ctx.enabled) throw new FleetError('the PR fleet is off; set OMC_FLEET=1 to use it');
}

function editLabel(ctx: FleetContext, repo: string, pr: number, flag: '--add-label' | '--remove-label', label: string): void {
  run(ctx, ['pr', 'edit', String(pr), '--repo', repo, flag, label]);
}

function removeLabelToleratingMissing(ctx: FleetContext, repo: string, pr: number, label: string): void {
  const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', label]);
  if (removed.status !== 0 && !/404|not found/i.test(removed.stderr)) {
    throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
  }
}

function hasActiveEscalation(entry: FleetEntry | undefined): boolean {
  return entry !== undefined && (entry.needsHumanAt !== null || entry.escalationPending === true);
}

function armIdentity(entry: Pick<FleetEntry, 'armToken' | 'armedAt'>): string {
  return entry.armToken ?? entry.armedAt;
}

function escalationLeasePath(stateDir: string, token: string): string {
  return join(stateDir, `.pr-fleet-escalation-${token}.lease`);
}

function createEscalationLease(stateDir: string, token: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(escalationLeasePath(stateDir, token), `${process.pid}\n${PROCESS_START_ID ?? ''}\n`);
}

function releaseEscalationLease(stateDir: string, token: string): void {
  rmSync(escalationLeasePath(stateDir, token), { force: true });
}

function releaseLeasePath(stateDir: string, token: string): string {
  return join(stateDir, `.pr-fleet-release-${token}.lease`);
}

function createReleaseLease(stateDir: string, token: string): void {
  mkdirSync(stateDir, { recursive: true });
  ACTIVE_RELEASE_TOKENS.add(token);
  try {
    writeFileSync(releaseLeasePath(stateDir, token), `${process.pid}\n${PROCESS_START_ID ?? ''}\n`);
  } catch (error) {
    ACTIVE_RELEASE_TOKENS.delete(token);
    throw error;
  }
}

function releaseReleaseLease(stateDir: string, token: string): void {
  ACTIVE_RELEASE_TOKENS.delete(token);
  rmSync(releaseLeasePath(stateDir, token), { force: true });
}

function leaseFileOwnerAlive(path: string, token: string): boolean {
  try {
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    const pid = Number(lines[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const start = lines[1] || undefined;
    if (process.platform === 'linux') {
      const liveStart = readProcessStartId(pid);
      return start !== undefined && liveStart !== undefined && liveStart === start;
    }
    if (pid === process.pid) return ACTIVE_RELEASE_TOKENS.has(token);
    return isProcessAlive(pid);
  } catch {
    return false;
  }
}

function releaseClaimActive(stateDir: string, entry: FleetEntry): boolean {
  return entry.releasePending === true && entry.releasePendingToken !== undefined
    && leaseFileOwnerAlive(releaseLeasePath(stateDir, entry.releasePendingToken), entry.releasePendingToken);
}

function escalationOwnerAlive(stateDir: string, entry: FleetEntry): boolean {
  const owner = entry.escalationOwnerPid;
  if (owner === undefined) return false;
  if (owner === process.pid) {
    return entry.escalationOwnerToken !== undefined && ACTIVE_ESCALATION_TOKENS.has(entry.escalationOwnerToken);
  }
  if (process.platform === 'linux') {
    const liveStart = readProcessStartId(owner);
    if (entry.escalationOwnerStart === undefined || liveStart === undefined || liveStart !== entry.escalationOwnerStart) return false;
  } else if (!isProcessAlive(owner)) {
    return false;
  }
  if (entry.escalationOwnerToken === undefined) return true;
  return existsSync(escalationLeasePath(stateDir, entry.escalationOwnerToken));
}

function markRearmPending(ctx: FleetContext, key: string): string | undefined {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current || current.rearmPending) return undefined;
    current.rearmPending = true;
    delete current.enrollmentPendingToken;
    writeFleetState(ctx.stateDir, state);
    return armIdentity(current);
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
      if (!existsSync(releaseLeasePath(ctx.stateDir, ownedToken))) {
        createReleaseLease(ctx.stateDir, ownedToken);
      }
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
    ACTIVE_ESCALATION_TOKENS.add(token);
    current.escalationOwnerToken = token;
    if (PROCESS_START_ID !== undefined) current.escalationOwnerStart = PROCESS_START_ID;
    else delete current.escalationOwnerStart;
    try {
      writeFleetState(ctx.stateDir, state);
      createEscalationLease(ctx.stateDir, token);
    } catch (error) {
      ACTIVE_ESCALATION_TOKENS.delete(token);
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
            ownedCleanupArm = armIdentity(current);
          }
        }
        dirty = true;
      } else if (!preserveOnError && current && !hasActiveEscalation(current)) {
        cleanupLabel = true;
        if (!current.rearmPending) {
          current.rearmPending = true;
          ownedCleanupArm = armIdentity(current);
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
      ACTIVE_ESCALATION_TOKENS.delete(ownerToken);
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
      ACTIVE_ESCALATION_TOKENS.add(token);
      current.escalationOwnerToken = token;
      if (PROCESS_START_ID !== undefined) current.escalationOwnerStart = PROCESS_START_ID;
      else delete current.escalationOwnerStart;
      current.escalationPendingAt = iso(ctx.now);
      try {
        writeFleetState(ctx.stateDir, state);
        createEscalationLease(ctx.stateDir, token);
      } catch (error) {
        ACTIVE_ESCALATION_TOKENS.delete(token);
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

export type FleetPrState = 'working' | 'conflicting' | 'ci-red' | 'idle' | 'needs-human';

export interface FleetListRow {
  repo: string;
  pr: number;
  title: string;
  state: FleetPrState;
}

interface GhFleetPr {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
}

interface TakeoverPrNode {
  number: number;
  title?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  labels?: { nodes?: Array<{ name?: string }> } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          state?: string | null;
          contexts?: { nodes?: Array<{ conclusion?: string | null; state?: string | null }> } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
}

interface TakeoverPrsResponse {
  data?: {
    repository?: {
      pullRequests?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: TakeoverPrNode[];
      };
    };
  };
  errors?: Array<{ message?: string }>;
}

function takeoverPrsQuery(includeListFields: boolean): string {
  const fields = includeListFields
    ? `
        number
        title
        mergeable
        mergeStateStatus
        labels(first: 100) { nodes { name } }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 100) { nodes { ... on CheckRun { conclusion } ... on StatusContext { state } } }
              }
            }
          }
        }`
    : `
        number
        labels(first: 100) { nodes { name } }`;
  return `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN, labels: ["${FLEET_TAKEOVER_LABEL}"], orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {${fields}
      }
    }
  }
}`;
}

const LIST_TAKEOVER_PRS_QUERY = takeoverPrsQuery(true);
const SWEEP_TAKEOVER_PRS_QUERY = takeoverPrsQuery(false);

function splitRepo(repo: string): { owner: string; name: string } {
  const parts = repo.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new FleetError(`repo must be owner/name, got "${repo}"`);
  }
  return { owner: parts[0], name: parts[1] };
}

function toFleetPr(node: TakeoverPrNode): GhFleetPr {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const checks = (rollup?.contexts?.nodes ?? []).flatMap((check) => {
    const result: { conclusion?: string; state?: string } = {};
    if (check.conclusion) result.conclusion = check.conclusion;
    if (check.state) result.state = check.state;
    return [result];
  });
  // The contexts connection above is capped at 100; the aggregate rollup state still covers the rest of a large matrix.
  if (rollup?.state) checks.push({ state: rollup.state });
  return {
    number: node.number,
    title: node.title ?? '',
    labels: (node.labels?.nodes ?? []).flatMap((label) => (label.name ? [{ name: label.name }] : [])),
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    statusCheckRollup: checks,
  };
}

/** All open PRs carrying omc:takeover, following GitHub's cursor pagination past any single-page cap. */
function fetchTakeoverPrs(ctx: FleetContext, repo: string, includeListFields: boolean): GhFleetPr[] {
  const { owner, name } = splitRepo(repo);
  const query = includeListFields ? LIST_TAKEOVER_PRS_QUERY : SWEEP_TAKEOVER_PRS_QUERY;
  const prs: GhFleetPr[] = [];
  const seenCursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    if (after) args.push('-f', `after=${after}`);
    const response = parseJson<TakeoverPrsResponse>(run(ctx, args), `pr list ${repo}`);
    if (response.errors?.length) {
      throw new FleetError(`gh api graphql failed for pr list ${repo}: ${response.errors[0]?.message ?? 'unknown error'}`);
    }
    const connection = response.data?.repository?.pullRequests;
    if (!connection) throw new FleetError(`cannot parse gh output for pr list ${repo}`);
    for (const node of connection.nodes ?? []) {
      if (typeof node.number === 'number') prs.push(toFleetPr(node));
    }
    if (!connection.pageInfo?.hasNextPage) break;
    const next = connection.pageInfo.endCursor;
    if (!next || seenCursors.has(next)) {
      throw new FleetError(`pr list ${repo} pagination made no progress`);
    }
    seenCursors.add(next);
    after = next;
  }
  return prs;
}
const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const FAILED_CHECK_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * One state per PR, first match wins: needs-human (escalated), conflicting
 * (CONFLICTING or DIRTY), ci-red (a failed check), idle (no record, or the last
 * round was a wait), working (otherwise).
 */
function classifyFleetPr(pr: GhFleetPr, entry: FleetEntry | undefined): FleetPrState {
  if (pr.labels.some((label) => label.name === FLEET_NEEDS_HUMAN_LABEL)) return 'needs-human';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'conflicting';
  const red = (pr.statusCheckRollup ?? []).some(
    (check) => FAILED_CHECK_CONCLUSIONS.has(check.conclusion ?? '') || FAILED_CHECK_STATES.has(check.state ?? ''),
  );
  if (red) return 'ci-red';
  if (!entry || entry.lastVerdict === 'waiting') return 'idle';
  return 'working';
}

/** Repository for a command without --repo: the one gh resolves in the working directory. */
export function resolveFleetRepo(ctx: FleetContext, repo?: string): string {
  if (repo) return repo;
  const view = parseJson<{ nameWithOwner?: string }>(run(ctx, ['repo', 'view', '--json', 'nameWithOwner']), 'repo view');
  if (!view.nameWithOwner) throw new FleetError('cannot resolve the current repository; pass --repo');
  return view.nameWithOwner;
}

/** Every open PR that carries omc:takeover, with its state. */
export function listFleetPrs(ctx: FleetContext, repo: string): FleetListRow[] {
  const state = readFleetState(ctx.stateDir);
  const prs = fetchTakeoverPrs(ctx, repo, true);
  return prs.map((pr) => ({
    repo,
    pr: pr.number,
    title: pr.title,
    state: classifyFleetPr(pr, state.prs[prKey(repo, pr.number)]),
  }));
}

export interface SweepOutcome {
  pr: number;
  action: 'released' | 'skipped';
  reason: string;
}

function hasFleetLabels(labels: Array<{ name: string }>): boolean {
  const names = new Set(labels.map((label) => label.name));
  return names.has(FLEET_TAKEOVER_LABEL) && names.has(FLEET_NEEDS_HUMAN_LABEL);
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

/**
 * Clears an escalation after a person has looked at the PR: removes
 * omc:needs-human (a 404 is fine, the label is already gone), restores
 * omc:takeover and starts the round counts again. The marker comments written
 * before the rearm no longer count, so the next escalation comments again.
 */
function clearRearmPending(ctx: FleetContext, key: string, arm?: string): void {
  withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.rearmPending) return;
    if (arm !== undefined && armIdentity(current) !== arm) return;
    delete current.rearmPending;
    delete current.enrollmentPendingToken;
    writeFleetState(ctx.stateDir, state);
  });
}

function clearEnrollmentPending(ctx: FleetContext, key: string, arm: string): void {
  withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.rearmPending || current.takeover !== true || current.armToken !== arm
      || current.enrollmentPendingToken !== arm) return;
    delete current.rearmPending;
    delete current.enrollmentPendingToken;
    writeFleetState(ctx.stateDir, state);
  });
}

function reconcilePendingRearm(ctx: FleetContext, repo: string, pr: number, key: string): void {
  const before = readFleetState(ctx.stateDir).prs[key];
  const ownedRepairArms = new Set<string>();
  if (before?.rearmPending) ownedRepairArms.add(armIdentity(before));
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
    };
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
