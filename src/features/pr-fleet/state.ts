import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { z } from 'zod';
import { isProcessAlive } from '../../platform/index.js';
import { type GhRunner } from '../../factory/map-ingest.js';

export const FLEET_TAKEOVER_LABEL = 'omc:takeover';
export const FLEET_NEEDS_HUMAN_LABEL = 'omc:needs-human';
export const NEEDS_HUMAN_MARKER = '<!-- omc-fleet needs-human -->';
export const AUTO_RELEASE_MARKER = '<!-- omc-fleet auto-release -->';

const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_AUTO_RELEASE_DAYS = 3;
export const CONSECUTIVE_FAILURE_LIMIT = 3;
/** Takeovers released by one sweep at most. */
export const AUTO_RELEASE_LIMIT = 3;
export const DAY_MS = 24 * 3600_000;
const STATE_LOCK_TIMEOUT_MS = 10_000;
const ACTIVE_ESCALATION_TOKENS = new Set<string>();
const ACTIVE_RELEASE_TOKENS = new Set<string>();
const ACTIVE_REPAIR_TOKENS = new Set<string>();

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

export const PROCESS_START_ID = readProcessStartId(process.pid);

export const FLEET_VERDICTS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const;
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];
export const FAILURE_VERDICTS: ReadonlySet<FleetVerdict> = new Set<FleetVerdict>(['blocked', 'failed']);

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
  /** Operation token identifying the oldest outstanding repair claim. */
  rearmPendingToken?: string;
  /** Additional outstanding repair claims when repairs overlap; all are retained until each finishes. */
  repairTokens?: string[];
  /** True while a sweep's takeover-label removal is in flight; reconciliation restores/deletes the label if it failed midway. */
  releasePending?: boolean;
  /** Operation token pairing releasePending with its liveness lease. */
  releasePendingToken?: string;
  /** Token identifying this entry's own initial-enrollment repair claim. */
  enrollmentPendingToken?: string;
  /** True while an escalation is in flight; needsHumanAt stays null until its label and comment complete. */
  escalationPending?: boolean;
  /** In-flight escalation claim preserved when a rearm superseded its arm (legacy single-claim form). */
  supersededEscalation?: SupersededEscalationClaim;
  /** Every in-flight escalation claim preserved when a rearm superseded its arm. */
  supersededEscalations?: SupersededEscalationClaim[];
  /** PID of the process holding the pending escalation, so a crashed recorder can be recovered safely. */
  escalationOwnerPid?: number;
  /** Per-process-instance token, so a reused PID is not mistaken for the original recorder. */
  escalationOwnerToken?: string;
  /** Process start identifier paired with escalationOwnerPid on platforms that expose one. */
  escalationOwnerStart?: string;
  /** When the pending escalation stopped the PR; recovery keeps this timestamp for the auto-release age. */
  escalationPendingAt?: string;
}

export interface SupersededEscalationClaim {
  ownerPid: number;
  ownerToken?: string;
  ownerStart?: string;
  pendingAt?: string;
  arm?: string;
}

export interface FleetState {
  version: 1;
  prs: Record<string, FleetEntry>;
}

const SupersededEscalationClaimSchema = z.object({
  ownerPid: z.number().int(),
  ownerToken: z.string().optional(),
  ownerStart: z.string().optional(),
  pendingAt: z.string().optional(),
  arm: z.string().optional(),
});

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
  rearmPendingToken: z.string().optional(),
  repairTokens: z.array(z.string()).optional(),
  releasePending: z.boolean().optional(),
  releasePendingToken: z.string().optional(),
  enrollmentPendingToken: z.string().optional(),
  escalationPending: z.boolean().optional(),
  supersededEscalation: SupersededEscalationClaimSchema.optional(),
  supersededEscalations: z.array(SupersededEscalationClaimSchema).optional(),
  escalationOwnerPid: z.number().int().optional(),
  escalationOwnerToken: z.string().optional(),
  escalationOwnerStart: z.string().optional(),
  escalationPendingAt: z.string().optional(),
});

const FleetStateSchema = z.object({
  version: z.literal(1),
  prs: z.record(z.string(), FleetEntrySchema),
});

export function normalizedRepoKey(repo: string): string {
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

export function writeFleetState(stateDir: string, state: FleetState): void {
  mkdirSync(stateDir, { recursive: true });
  atomicWriteJsonSync(statePath(stateDir), state);
}

/**
 * Read, change and write the registry under one lock, so a write from another `omc fleet` process is not lost. The
 * change must not wait on GitHub: callers do their gh calls outside it.
 */
export function withFleetStateLock<T>(ctx: FleetContext, fn: () => T): T {
  return withFileLockSync(lockPathFor(statePath(ctx.stateDir)), fn, { timeoutMs: ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS });
}

export function updateFleetState<T>(ctx: FleetContext, update: (state: FleetState) => T): T {
  return withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const result = update(state);
    writeFleetState(ctx.stateDir, state);
    return result;
  });
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function hasActiveEscalation(entry: FleetEntry | undefined): boolean {
  return entry !== undefined && (entry.needsHumanAt !== null || entry.escalationPending === true);
}

export function armIdentity(entry: Pick<FleetEntry, 'armToken' | 'armedAt'>): string {
  return entry.armToken ?? entry.armedAt;
}

export function repairClaimTokens(entry: FleetEntry): string[] {
  if (entry.rearmPending !== true) return [];
  const tokens: string[] = [];
  const add = (token: string | undefined): void => {
    if (token !== undefined && !tokens.includes(token)) tokens.push(token);
  };
  add(entry.rearmPendingToken);
  for (const token of entry.repairTokens ?? []) add(token);
  if (tokens.length === 0) tokens.push(armIdentity(entry));
  return tokens;
}

/** Adds an outstanding repair operation token without discarding older in-flight claims. */
export function addRepairClaim(entry: FleetEntry, token: string): void {
  const tokens = repairClaimTokens(entry);
  if (!tokens.includes(token)) tokens.push(token);
  entry.rearmPending = true;
  entry.rearmPendingToken = tokens[0];
  if (tokens.length > 1) entry.repairTokens = tokens;
  else delete entry.repairTokens;
}

function removeRepairClaimToken(entry: FleetEntry, token: string | undefined): boolean {
  const tokens = repairClaimTokens(entry);
  const remaining = token === undefined ? [] : tokens.filter((candidate) => candidate !== token);
  if (token !== undefined && remaining.length === tokens.length) return false;
  if (remaining.length === 0) {
    delete entry.rearmPending;
    delete entry.rearmPendingToken;
    delete entry.repairTokens;
    delete entry.enrollmentPendingToken;
  } else {
    entry.rearmPendingToken = remaining[0];
    if (remaining.length > 1) entry.repairTokens = remaining;
    else delete entry.repairTokens;
    if (entry.enrollmentPendingToken !== undefined && !remaining.includes(entry.enrollmentPendingToken)) {
      delete entry.enrollmentPendingToken;
    }
  }
  return true;
}

export function repairIdentity(entry: FleetEntry): string | undefined {
  return repairClaimTokens(entry)[0];
}

/** Clears the given repair claim, or all claims when no token is passed, without discarding sibling claims. */
export function clearRearmPending(ctx: FleetContext, key: string, token?: string): void {
  withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.rearmPending) return;
    if (!removeRepairClaimToken(current, token)) return;
    writeFleetState(ctx.stateDir, state);
  });
}

export function clearEnrollmentPending(ctx: FleetContext, key: string, arm: string): void {
  withFleetStateLock(ctx, () => {
    const state = readFleetState(ctx.stateDir);
    const current = state.prs[key];
    if (!current?.rearmPending || current.takeover !== true || current.armToken !== arm
      || current.enrollmentPendingToken !== arm) return;
    delete current.enrollmentPendingToken;
    removeRepairClaimToken(current, arm);
    writeFleetState(ctx.stateDir, state);
  });
}

function supersededClaimIdentity(claim: SupersededEscalationClaim): string {
  return [claim.ownerPid, claim.ownerToken ?? '', claim.ownerStart ?? '', claim.pendingAt ?? '', claim.arm ?? ''].join('|');
}

/** All outstanding superseded escalation claims, including the legacy single-claim field. */
export function supersededEscalationClaims(
  entry: Pick<FleetEntry, 'supersededEscalation' | 'supersededEscalations'>,
): SupersededEscalationClaim[] {
  const claims: SupersededEscalationClaim[] = [];
  const seen = new Set<string>();
  for (const claim of [...(entry.supersededEscalation ? [entry.supersededEscalation] : []), ...(entry.supersededEscalations ?? [])]) {
    const id = supersededClaimIdentity(claim);
    if (seen.has(id)) continue;
    seen.add(id);
    claims.push(claim);
  }
  return claims;
}

export function setSupersededEscalationClaims(entry: FleetEntry, claims: SupersededEscalationClaim[]): void {
  delete entry.supersededEscalation;
  if (claims.length === 0) delete entry.supersededEscalations;
  else entry.supersededEscalations = claims;
}

export function activateEscalationToken(token: string): void {
  ACTIVE_ESCALATION_TOKENS.add(token);
}

export function deactivateEscalationToken(token: string): void {
  ACTIVE_ESCALATION_TOKENS.delete(token);
}

function escalationLeasePath(stateDir: string, token: string): string {
  return join(stateDir, `.pr-fleet-escalation-${token}.lease`);
}

export function createEscalationLease(stateDir: string, token: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(escalationLeasePath(stateDir, token), `${process.pid}\n${PROCESS_START_ID ?? ''}\n`);
}

export function releaseEscalationLease(stateDir: string, token: string): void {
  rmSync(escalationLeasePath(stateDir, token), { force: true });
}

function releaseLeasePath(stateDir: string, token: string): string {
  return join(stateDir, `.pr-fleet-release-${token}.lease`);
}

export function createReleaseLease(stateDir: string, token: string): void {
  mkdirSync(stateDir, { recursive: true });
  ACTIVE_RELEASE_TOKENS.add(token);
  try {
    writeFileSync(releaseLeasePath(stateDir, token), `${process.pid}\n${PROCESS_START_ID ?? ''}\n`);
  } catch (error) {
    ACTIVE_RELEASE_TOKENS.delete(token);
    try { releaseReleaseLease(stateDir, token); } catch { /* ignore */ }
    throw error;
  }
}

export function releaseReleaseLease(stateDir: string, token: string): void {
  ACTIVE_RELEASE_TOKENS.delete(token);
  rmSync(releaseLeasePath(stateDir, token), { force: true });
}

function leaseFileOwnerAlive(path: string, token: string, activeTokens: Set<string>): boolean {
  try {
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    const pid = Number(lines[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    const start = lines[1] || undefined;
    if (process.platform === 'linux') {
      const liveStart = readProcessStartId(pid);
      return start !== undefined && liveStart !== undefined && liveStart === start;
    }
    if (pid === process.pid) return activeTokens.has(token);
    return isProcessAlive(pid);
  } catch {
    return false;
  }
}

export function releaseClaimActive(stateDir: string, entry: FleetEntry): boolean {
  return entry.releasePending === true && entry.releasePendingToken !== undefined
    && leaseFileOwnerAlive(releaseLeasePath(stateDir, entry.releasePendingToken), entry.releasePendingToken, ACTIVE_RELEASE_TOKENS);
}

function repairLeasePath(stateDir: string, token: string): string {
  return join(stateDir, `.pr-fleet-repair-${token}.lease`);
}

export function createRepairLease(stateDir: string, token: string): void {
  mkdirSync(stateDir, { recursive: true });
  ACTIVE_REPAIR_TOKENS.add(token);
  try {
    writeFileSync(repairLeasePath(stateDir, token), `${process.pid}\n${PROCESS_START_ID ?? ''}\n`);
  } catch (error) {
    ACTIVE_REPAIR_TOKENS.delete(token);
    try { releaseRepairLease(stateDir, token); } catch { /* ignore */ }
    throw error;
  }
}

export function releaseRepairLease(stateDir: string, token: string): void {
  ACTIVE_REPAIR_TOKENS.delete(token);
  rmSync(repairLeasePath(stateDir, token), { force: true });
}

export function repairClaimActive(stateDir: string, entry: FleetEntry): boolean {
  return entry.rearmPending === true && repairClaimTokens(entry).some((token) =>
    leaseFileOwnerAlive(repairLeasePath(stateDir, token), token, ACTIVE_REPAIR_TOKENS));
}

export function escalationOwnerIdentityAlive(
  stateDir: string,
  ownerPid: number,
  ownerToken?: string,
  ownerStart?: string,
): boolean {
  if (ownerPid === process.pid) {
    return ownerToken !== undefined && ACTIVE_ESCALATION_TOKENS.has(ownerToken);
  }
  if (process.platform === 'linux') {
    const liveStart = readProcessStartId(ownerPid);
    if (ownerStart === undefined || liveStart === undefined || liveStart !== ownerStart) return false;
  } else if (!isProcessAlive(ownerPid)) {
    return false;
  }
  if (ownerToken === undefined) return true;
  return existsSync(escalationLeasePath(stateDir, ownerToken));
}

export function escalationOwnerAlive(stateDir: string, entry: FleetEntry): boolean {
  if (entry.escalationOwnerPid === undefined) return false;
  return escalationOwnerIdentityAlive(stateDir, entry.escalationOwnerPid, entry.escalationOwnerToken, entry.escalationOwnerStart);
}
