/**
 * PR fleet: the registry of PRs that the PR fix loop keeps moving, and the escalation
 * of a PR to a human when the fix loop stops on it.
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

import { mkdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { lockPathFor, acquireFileLockSync, releaseFileLockSync, withFileLockSync } from '../../lib/file-lock.js';
import { type GhRunner } from '../../factory/map-ingest.js';
import { normalizeGhHost, resolveDefaultGhHost } from '../../lib/github-view-auth.js';
import { terminalText } from '../../lib/terminal-text.js';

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
/** A PR lock spans several gh calls (each capped at 60 s by the runner), so it waits longer than a registry write. */
const PR_LOCK_TIMEOUT_MS = 180_000;
/** Recovering an interrupted release waits this long for a busy PR, then reports it: the next sweep retries it. */
const RECOVERY_PR_LOCK_TIMEOUT_MS = 5_000;
// Dead owners are reaped as soon as no tracked gh child is alive; an incomplete payload or an in-flight child marker
// keeps the 30 s grace of a normal stale lock, so a paused publisher is not preempted.
const EFFECTS_INCOMPLETE_GRACE_MS = 30_000;

export const FLEET_VERDICTS = ['progress', 'waiting', 'ready', 'blocked', 'failed'] as const;
export type FleetVerdict = (typeof FLEET_VERDICTS)[number];
const FAILURE_VERDICTS: ReadonlySet<FleetVerdict> = new Set<FleetVerdict>(['blocked', 'failed']);

export class FleetError extends Error {}

/** Another process holds the PR lock; the caller may skip that PR and go on with the others. */
class FleetLockBusyError extends FleetError {}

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
  /** How long a record, rearm or sweep waits for another process changing the same PR. Defaults to 3 min. */
  prLockTimeoutMs?: number;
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
  /** When the PR was escalated to a human; null while the fix loop still works on it. */
  needsHumanAt: string | null;
  /** False while a persisted escalation's label and comment calls have not completed; the next record retries them. */
  escalationApplied?: boolean;
  /**
   * Names this takeover generation. The needs-human comment carries it, so a comment written by an older generation
   * never counts as the current one, however the clocks on either side moved.
   */
  generation?: string;
  /** True after a rearm recorded its intent but before its final registry write landed; the next record finishes it. */
  rearmPending?: boolean;
  /** When the rearm recorded its intent. A needs-human label that GitHub dates after this is a newer stop, not the one rearmed. */
  rearmIntentAt?: string;
  /** GitHub's time for the comment that announced this stop, when the stop was imported from another state root. */
  notifiedAt?: string | null;
  /** True once this PR's escalation label was applied on GitHub, so a missing label means it was removed elsewhere. */
  labelApplied?: boolean;
  /**
   * GitHub's time of the last needs-human label event before this stop's first add (null when there was none). Stored
   * before that add and kept by retries; absent on entries written before it existed. Only a label event after it dates this stop.
   */
  labelBaselineAt?: string | null | undefined;
  /** True while a release removed the takeover label and has not yet finished or restored it. */
  restoreTakeover?: boolean;
  releasedAt: string | null;
}

export interface FleetState {
  version: 1;
  prs: Record<string, FleetEntry>;
}

/** The persisted registry, validated at the read boundary: a corrupt file is refused, never silently reset. */
const fleetEntrySchema = z.object({
  repo: z.string(),
  pr: z.number().int().positive(),
  rounds: z.number().int().nonnegative(),
  lastRound: z.number().int().nonnegative(),
  lastVerdict: z.enum(FLEET_VERDICTS),
  consecutiveFailures: z.number().int().nonnegative(),
  takeover: z.boolean(),
  armedAt: z.string().datetime(),
  needsHumanAt: z.string().datetime().nullable(),
  escalationApplied: z.boolean().optional(),
  generation: z.string().optional(),
  rearmPending: z.boolean().optional(),
  rearmIntentAt: z.string().datetime().optional(),
  notifiedAt: z.string().datetime().nullable().optional(),
  labelApplied: z.boolean().optional(),
  labelBaselineAt: z.string().datetime().nullable().optional(),
  restoreTakeover: z.boolean().optional(),
  releasedAt: z.string().datetime().nullable(),
});

const fleetStateSchema = z.object({
  version: z.literal(1),
  prs: z.record(fleetEntrySchema),
});

/**
 * Canonical `HOST/owner/name`: lowercase, with the host always explicit. A repo without a host takes gh's default host
 * (GH_HOST, else the only configured host, else github.com), so one repository never gets two registry keys.
 */
export function canonicalRepo(repo: string): string {
  const parts = repo.trim().split('/');
  let host: string | undefined;
  let owner: string | undefined;
  let name: string | undefined;
  if (parts.length === 2) {
    [owner, name] = parts;
    try {
      host = resolveDefaultGhHost(process.cwd(), true);
    } catch (error) {
      throw new FleetError(`cannot read gh's hosts.yml for "${repo}" (${(error as Error).message}): set GH_HOST or pass HOST/OWNER/REPO`);
    }
    if (!host) throw new FleetError(`cannot resolve gh's default host for "${repo}": set GH_HOST or pass HOST/OWNER/REPO`);
  } else if (parts.length === 3) {
    [host, owner, name] = parts;
  }
  if (!host || !owner || !name) throw new FleetError(`repo must be OWNER/REPO or HOST/OWNER/REPO, got "${repo}"`);
  return `${normalizeGhHost(host)}/${owner.toLowerCase()}/${name.toLowerCase()}`;
}

export function prKey(repo: string, pr: number): string {
  // GitHub repository names are case-insensitive: `O/R` and `o/r` must name the same registry entry.
  return `${repo.toLowerCase()}#${pr}`;
}

function statePath(stateDir: string): string {
  return join(stateDir, 'pr-fleet.json');
}

export function readFleetState(stateDir: string): FleetState {
  const path = statePath(stateDir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // Only a missing registry is an empty one; any other read failure must not reset the round counts.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, prs: {} };
    throw new FleetError(`cannot read ${path} (fix or remove it; a reset would lose the round counts): ${(error as Error).message}`);
  }
  try {
    const raw = JSON.parse(text) as { prs?: unknown } | null;
    // An array satisfies typeof "object" and z.record, and entries attached to it would be dropped by JSON.
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || Array.isArray(raw.prs)) {
      throw new Error('unexpected shape');
    }
    const state = fleetStateSchema.parse(raw);
    for (const [key, entry] of Object.entries(state.prs)) {
      // A registry key must name the entry it holds: a mismatch would apply one PR's counters or stop to another PR.
      const expected = prKey(entry.repo, entry.pr);
      if (key !== expected) throw new Error(`key ${key} does not match its entry ${expected}`);
    }
    return state;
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
function updateFleetState<T>(ctx: FleetContext, update: (state: FleetState) => T): T {
  return withFileLockSync(lockPathFor(statePath(ctx.stateDir)), () => {
    const state = readFleetState(ctx.stateDir);
    const result = update(state);
    writeFleetState(ctx.stateDir, state);
    return result;
  }, { timeoutMs: ctx.stateLockTimeoutMs ?? STATE_LOCK_TIMEOUT_MS });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Per-PR lock that serializes every GitHub effect of one PR across processes. */
function effectsLockPath(stateDir: string, key: string): string {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return join(stateDir, 'pr-fleet-locks', `${digest}.lock`);
}

/** PID file for the gh subprocess currently running an effect; a surviving child keeps the lock from being reaped. */
function effectsChildPidPath(stateDir: string, key: string): string {
  return `${effectsLockPath(stateDir, key)}.child`;
}

function effectsLockOptions(stateDir: string, key: string, timeoutMs = 0) {
  return {
    timeoutMs,
    staleLockMs: 0,
    incompleteGraceMs: EFFECTS_INCOMPLETE_GRACE_MS,
    relatedPidFiles: [effectsChildPidPath(stateDir, key)],
  };
}

/** Tell defaultGhRunner to publish its child PID to this PR's effects pid file while a gh effect runs. */
function withEffectTracking<T>(stateDir: string, key: string, fn: () => T): T {
  const pidFile = effectsChildPidPath(stateDir, key);
  const previous = process.env.OMC_FLEET_GH_PID_FILE;
  process.env.OMC_FLEET_GH_PID_FILE = pidFile;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.OMC_FLEET_GH_PID_FILE;
    else process.env.OMC_FLEET_GH_PID_FILE = previous;
  }
}

function clearEffectChildPidFile(stateDir: string, key: string): void {
  const pidFile = effectsChildPidPath(stateDir, key);
  try {
    const parsed = JSON.parse(readFileSync(pidFile, 'utf-8')) as { cleanupPending?: unknown } | null;
    // Fail closed: preserve pending, unmarked, or corrupt markers as ownership fences.
    if (!parsed || typeof parsed !== 'object' || parsed.cleanupPending !== false) return;
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
}

/**
 * Serializes every transition of one PR, across processes: a record with its escalation, a rearm, and a sweep's
 * release each make several GitHub calls, and an older generation must not undo a newer one between them. The PR lock
 * is held across those calls; the registry lock (shorter, also taken here) still only covers the file.
 */
function withPrLock<T>(
  ctx: FleetContext,
  repo: string,
  pr: number,
  action: () => T,
  timeoutMs = ctx.prLockTimeoutMs ?? PR_LOCK_TIMEOUT_MS,
): T {
  mkdirSync(ctx.stateDir, { recursive: true });
  const key = prKey(repo, pr);
  const handle = acquireFileLockSync(
    effectsLockPath(ctx.stateDir, key),
    effectsLockOptions(ctx.stateDir, key, timeoutMs),
  );
  if (!handle) throw new FleetLockBusyError(`another omc fleet process is changing ${key}; retry`);
  try {
    return withEffectTracking(ctx.stateDir, key, action);
  } finally {
    try {
      clearEffectChildPidFile(ctx.stateDir, key);
    } finally {
      releaseFileLockSync(handle);
    }
  }
}

/** The gh call as a short name for diagnostics (`api graphql`, `pr edit`); a --hostname pair is not part of the call. */
function ghCallName(args: string[]): string {
  const at = args.indexOf('--hostname');
  const call = at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
  return call.slice(0, 2).join(' ');
}

/**
 * The reason a skipped PR is reported with: the failed gh call plus the first non-empty line of gh's diagnostics, which
 * is where the cause (a 403, a rate limit) is. Terminal controls are escaped.
 */
function skipReason(error: FleetError): string {
  const lines = error.message.split('\n');
  const head = lines[0] ?? '';
  const detail = lines.slice(1).find((line) => line.trim() !== '');
  return terminalText(detail === undefined ? head : `${head} ${detail.trim()}`);
}

/** Run one gh call; a non-zero status is an error carrying gh's own diagnostics. */
function run(ctx: FleetContext, args: string[]): string {
  const result = ctx.gh(args);
  if (result.status !== 0) {
    throw new FleetError(`gh ${ghCallName(args)} failed:\n${result.stderr.trim().slice(0, 400)}`);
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

/** Comment marker naming one takeover generation: an older generation's comment never matches the current one. */
function escalationMarker(generation: string): string {
  return `<!-- omc-fleet escalation:${generation} -->`;
}

/** GitHub reports comment times to the second, so a comment written for a stop can look slightly older than it. */
const COMMENT_CLOCK_TOLERANCE_MS = 1_000;

/** The PR's comments as gh reports them: the body, and the time GitHub wrote the comment. */
function prComments(ctx: FleetContext, repo: string, pr: number): Array<{ body?: string; createdAt?: string }> {
  const view = parseJson<{ comments?: Array<{ body?: string; createdAt?: string }> }>(
    run(ctx, ['pr', 'view', String(pr), '--repo', repo, '--json', 'comments']),
    `pr view ${repo}#${pr}`,
  );
  return view.comments ?? [];
}

/** True when a comment carrying the marker exists. */
function markerCommentExists(ctx: FleetContext, repo: string, pr: number, marker: string): boolean {
  return prComments(ctx, repo, pr).some((comment) => (comment.body ?? '').includes(marker));
}

/**
 * True when GitHub dates a needs-human comment at or after the current stop's label: another state root finished this
 * stop's notification under its own generation. Both times are GitHub's, so an earlier stop's comment, written before its
 * rearm, cannot pass for this stop whatever the local clock reads.
 */
function notifiedSinceStopLabel(ctx: FleetContext, repo: string, pr: number): boolean {
  const labeledAt = latestStopLabeledAt(ctx, repo, pr);
  if (labeledAt === null) return false;
  return prComments(ctx, repo, pr).some((comment) => (comment.body ?? '').includes(NEEDS_HUMAN_MARKER)
    && Date.parse(comment.createdAt ?? '') >= labeledAt - COMMENT_CLOCK_TOLERANCE_MS);
}

/**
 * Adds the stop's label and, when it is missing, one comment. A retry also accepts a needs-human comment that GitHub
 * dates after this stop's label: another state root may have finished the notification under its own generation.
 */
function escalate(ctx: FleetContext, entry: FleetEntry, retry: boolean): void {
  // Legacy entries predate the generation field; their armedAt still gives the marker a stable value.
  const marker = escalationMarker(entry.generation ?? entry.armedAt);
  // This generation's marker is exact; the cross-root check compares GitHub's times, never the local stop time.
  const alreadyNotified = markerCommentExists(ctx, entry.repo, entry.pr, marker)
    || (retry && notifiedSinceStopLabel(ctx, entry.repo, entry.pr));
  if (!alreadyNotified) {
    const body = [
      NEEDS_HUMAN_MARKER,
      marker,
      '',
      `Automated PR fix loop stopped on this PR after ${entry.rounds} rounds, with ${entry.consecutiveFailures} failed rounds in a row. It is labelled \`${FLEET_NEEDS_HUMAN_LABEL}\` for a person to look at.`,
    ].join('\n');
    run(ctx, ['pr', 'comment', String(entry.pr), '--repo', entry.repo, '--body', body]);
  }
}

export interface RoundInput {
  repo: string;
  pr: number;
  round: number;
  verdict: FleetVerdict;
}

const RoundInputSchema: z.ZodType<RoundInput> = z.object({
  repo: z.string().min(1),
  pr: z.number().int().positive(),
  round: z.number().int().nonnegative(),
  verdict: z.enum(FLEET_VERDICTS),
});

/**
 * Records one fix-loop round. The first record takes the PR over (`omc:takeover`).
 * Escalation happens once per PR: after `maxRounds` records, or after three
 * failed rounds in a row, the fix loop's stop gets `omc:needs-human` and one comment.
 * The round is persisted before escalation, and the escalation before its GitHub
 * calls, so a failed call leaves a stop that the next record still reports.
 */
/** The entry after a record, and whether the round was counted: a stop another state root escalated is adopted instead. */
export interface RoundOutcome {
  entry: FleetEntry;
  recorded: boolean;
}

export function recordFleetRound(ctx: FleetContext, rawInput: RoundInput): FleetEntry {
  return recordFleetRoundOutcome(ctx, rawInput).entry;
}

export function recordFleetRoundOutcome(ctx: FleetContext, rawInput: RoundInput): RoundOutcome {
  assertFleetEnabled(ctx);
  const parsed = RoundInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new FleetError(`invalid fleet round input: ${details}`);
  }
  const input = { ...parsed.data, repo: canonicalRepo(parsed.data.repo) };
  return withPrLock(ctx, input.repo, input.pr, () => recordLockedRound(ctx, input));
}

function recordLockedRound(ctx: FleetContext, input: RoundInput): RoundOutcome {
  const key = prKey(input.repo, input.pr);
  const stored = readFleetState(ctx.stateDir).prs[key];
  if (stored?.rearmPending) {
    const adopted = finishRearmIntent(ctx, key, stored);
    if (adopted) {
      return { entry: adopted.escalationApplied ? adopted : applyEscalation(ctx, key, adopted, true), recorded: false };
    }
  } else {
    // GitHub carries the shared truth across state roots: the remote label and comment outrank this root's counters.
    const labels = readPrLabels(ctx, input.repo, input.pr);
    if (labels.has(FLEET_NEEDS_HUMAN_LABEL) && (!stored || stored.needsHumanAt === null)) {
      const adopted = adoptRemoteEscalation(ctx, key, input.repo, input.pr, ctx.now);
      // The other root may have added the label but lost its comment: finish that escalation here.
      return { entry: adopted.escalationApplied ? adopted : applyEscalation(ctx, key, adopted, true), recorded: false };
    }
    if (stored) followRemoteRearm(ctx, key, stored, labels);
    if (!stored) {
      ensureFleetLabels(ctx, input.repo);
      editLabel(ctx, input.repo, input.pr, '--add-label', FLEET_TAKEOVER_LABEL);
    }
  }
  let escalatedNow = false;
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
      needsHumanAt: null,
      generation: randomUUID(),
      releasedAt: null,
    };
    const next: FleetEntry = {
      ...previous,
      rounds: previous.rounds + 1,
      lastRound: input.round,
      lastVerdict: input.verdict,
      consecutiveFailures: FAILURE_VERDICTS.has(input.verdict) ? previous.consecutiveFailures + 1 : 0,
    };
    // The count and the stop land in one write: a failed write loses the round, and a later progress round can never
    // reset a streak whose escalation was never recorded.
    const stopped = next.rounds >= ctx.settings.maxRounds || next.consecutiveFailures >= CONSECUTIVE_FAILURE_LIMIT;
    if (stopped && next.needsHumanAt === null) {
      escalatedNow = true;
      next.needsHumanAt = iso(ctx.now);
      next.escalationApplied = false;
      next.generation = next.generation ?? randomUUID();
    }
    state.prs[key] = next;
    return next;
  });

  if (escalatedNow) {
    // The escalation is persisted before its gh calls: if the label edit or the comment fails, the registry still
    // says a person is needed, so a later progress round cannot reset the streak and leave the PR escalated on GitHub
    // but unrecorded here.
    return { entry: applyEscalation(ctx, key, entry), recorded: true };
  }
  if (entry.needsHumanAt !== null && entry.escalationApplied === false) {
    // An earlier escalation could not finish its GitHub calls; its timestamp is not proof that they ran.
    return { entry: applyEscalation(ctx, key, entry, true), recorded: true };
  }
  return { entry, recorded: true };
}

/**
 * Stores GitHub's time of the last needs-human label event before this stop's first add, ahead of that add. A retry keeps
 * the stored time: an add that landed before a failed write must not move the baseline onto its own event.
 */
function recordLabelBaseline(ctx: FleetContext, key: string, entry: FleetEntry): FleetEntry {
  if (entry.labelApplied === true || entry.labelBaselineAt !== undefined) return entry;
  const previous = latestStopLabeledAt(ctx, entry.repo, entry.pr);
  return updateFleetState(ctx, (state) => {
    state.prs[key] = { ...(state.prs[key] ?? entry), labelBaselineAt: previous === null ? null : iso(previous) };
    return state.prs[key];
  });
}

/** Runs the escalation's GitHub calls, then records that they completed; a throw leaves the flag for the retry. */
function applyEscalation(ctx: FleetContext, key: string, entry: FleetEntry, retry = false): FleetEntry {
  const labelled = markLabelApplied(ctx, key, recordLabelBaseline(ctx, key, entry));
  escalate(ctx, labelled, retry);
  return updateFleetState(ctx, (state) => {
    state.prs[key] = { ...(state.prs[key] ?? labelled), escalationApplied: true, labelApplied: true };
    return state.prs[key];
  });
}

/**
 * Applies the escalation label and records that it reached GitHub, before the comment is attempted: a stop whose
 * label was applied and is now gone was removed by a rearm, whether or not its notification ever completed.
 */
function markLabelApplied(ctx: FleetContext, key: string, entry: FleetEntry): FleetEntry {
  editLabel(ctx, entry.repo, entry.pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
  return updateFleetState(ctx, (state) => {
    state.prs[key] = { ...(state.prs[key] ?? entry), labelApplied: true };
    return state.prs[key];
  });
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
  mergeable?: string;
  mergeStateStatus?: string;
  /** The head commit's aggregate rollup state (SUCCESS, FAILURE, ERROR, PENDING, EXPECTED), null while none ran. */
  statusCheckRollupState?: string | null;
}

/** The GraphQL shape of one page of `repository.pullRequests`, as `gh api graphql` returns it. */
interface GhFleetPrNode {
  number: number;
  title: string;
  mergeable?: string;
  mergeStateStatus?: string;
  // The rollup hangs off the head commit, as in gh's own `pr list` field of the same name.
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string | null } | null } }> };
}

interface GhFleetPrPage {
  data?: { repository?: { pullRequests?: { nodes?: GhFleetPrNode[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } | null };
  errors?: Array<{ message?: string }>;
}

/**
 * The nodes of every page. A GraphQL error, a response without the connection, a next page without a cursor, or a
 * repeated cursor is a failed listing, not an empty one: a sweep acting on a partial fleet would release the wrong PRs.
 */
function fleetPrNodes(pages: GhFleetPrPage[], repo: string, label: string): GhFleetPrNode[] {
  const what = `pr list ${repo} (${label})`;
  if (pages.length === 0) throw new FleetError(`${what}: gh returned no pages`);
  const seenCursors = new Set<string>();
  const nodes: GhFleetPrNode[] = [];
  for (const page of pages) {
    if (page.errors && page.errors.length > 0) {
      throw new FleetError(`${what}: GraphQL error: ${page.errors.map((error) => error.message ?? 'unknown').join('; ').slice(0, 400)}`);
    }
    const connection = page.data?.repository?.pullRequests;
    if (!connection?.nodes) throw new FleetError(`${what}: response has no pullRequests connection`);
    if (connection.pageInfo?.hasNextPage) {
      const cursor = connection.pageInfo.endCursor;
      if (!cursor) throw new FleetError(`${what}: next page without endCursor`);
      if (seenCursors.has(cursor)) throw new FleetError(`${what}: pagination cursor repeated`);
      seenCursors.add(cursor);
    }
    nodes.push(...connection.nodes);
  }
  return nodes;
}

/**
 * One page of the open PRs carrying `label`; `gh api graphql --paginate` follows the connection to its last page.
 */
function fleetPrQuery(label: string): string {
  return `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, labels: ["${label}"], first: 100, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        mergeable
        mergeStateStatus
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;
}

/** Splits a canonical `HOST/owner/name` (see canonicalRepo); the host goes to every gh api call as --hostname. */
function splitRepo(repo: string): { host: string; owner: string; name: string } {
  const parts = repo.split('/');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new FleetError(`repo must be canonical HOST/OWNER/REPO, got "${repo}"`);
  }
  return { host: parts[0], owner: parts[1], name: parts[2] };
}

const FAILED_ROLLUP_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * One state per PR, first match wins: needs-human (escalated), conflicting
 * (CONFLICTING or DIRTY), ci-red (a failed check), idle (no record, or the last
 * round was a wait), working (otherwise).
 */
function classifyFleetPr(pr: GhFleetPr, entry: FleetEntry | undefined, needsHumanLabel: boolean): FleetPrState {
  // The registry records the stop (even when its label write failed); the label covers another state root or a PR
  // escalated elsewhere.
  if (entry?.needsHumanAt || needsHumanLabel) return 'needs-human';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'conflicting';
  // The aggregate rollup state covers every check on the head: the individual contexts are capped at one page.
  if (FAILED_ROLLUP_STATES.has(pr.statusCheckRollupState ?? '')) return 'ci-red';
  if (!entry || entry.lastVerdict === 'waiting') return 'idle';
  return 'working';
}

/** Repository for a command without --repo: the one gh resolves in the working directory. */
export function resolveFleetRepo(ctx: FleetContext, repo?: string): string {
  if (repo) return canonicalRepo(repo);
  const view = parseJson<{ nameWithOwner?: string; url?: string }>(run(ctx, ['repo', 'view', '--json', 'nameWithOwner,url']), 'repo view');
  if (!view.nameWithOwner || !view.url) throw new FleetError('cannot resolve the current repository; pass --repo');
  return canonicalRepo(`${new URL(view.url).host}/${view.nameWithOwner}`);
}

/** Every open PR that carries `label`, from every page of the connection (`gh pr list --limit` would cap it). */
function listPrNodes(ctx: FleetContext, repo: string, label: string): GhFleetPrNode[] {
  const { host, owner, name } = splitRepo(repo);
  const pages = parseJson<GhFleetPrPage[]>(
    // owner and name are raw strings: -F would turn a name like "123" or "true" into a JSON number or boolean.
    run(ctx, ['api', '--hostname', host, 'graphql', '--paginate', '--slurp', '-f', `query=${fleetPrQuery(label)}`, '-f', `owner=${owner}`, '-f', `name=${name}`]),
    `pr list ${repo} (${label})`,
  );
  return fleetPrNodes(pages, repo, label);
}

/** The numbers of the open PRs carrying `label`: a label read that must not stop at one page. */
function listPrNumbersWithLabel(ctx: FleetContext, repo: string, label: string): Set<number> {
  return new Set(listPrNodes(ctx, repo, label).map((node) => node.number));
}

/** Every open PR that carries omc:takeover, gathered from all pages of the paginated query. */
function listTakeoverPrs(ctx: FleetContext, repo: string): GhFleetPr[] {
  return listPrNodes(ctx, repo, FLEET_TAKEOVER_LABEL).map((node) => ({
    number: node.number,
    title: node.title,
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    statusCheckRollupState: node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
  }));
}

/** Every label on the PR, from every page: the fleet's own label reads must not stop at one page. */
function readPrLabels(ctx: FleetContext, repo: string, pr: number): Set<string> {
  const { host, owner, name } = splitRepo(repo);
  const pages = parseJson<Array<Array<{ name: string }>>>(
    run(ctx, ['api', '--hostname', host, '--paginate', '--slurp', `repos/${owner}/${name}/issues/${pr}/labels?per_page=100`]),
    `pr labels ${repo}#${pr}`,
  );
  return new Set(pages.flat().map((label) => label.name));
}

/** Every open PR that carries omc:takeover, with its state. */
export function listFleetPrs(ctx: FleetContext, input: string): FleetListRow[] {
  const repo = canonicalRepo(input);
  const state = readFleetState(ctx.stateDir);
  const prs = listTakeoverPrs(ctx, repo);
  const needsHuman = listPrNumbersWithLabel(ctx, repo, FLEET_NEEDS_HUMAN_LABEL);
  return prs.map((pr) => ({
    repo,
    pr: pr.number,
    title: pr.title,
    state: classifyFleetPr(pr, state.prs[prKey(repo, pr.number)], needsHuman.has(pr.number)),
  }));
}

export interface SweepOutcome {
  pr: number;
  action: 'released' | 'skipped';
  reason: string;
}

function hasFleetLabels(labels: ReadonlySet<string>): boolean {
  return labels.has(FLEET_TAKEOVER_LABEL) && labels.has(FLEET_NEEDS_HUMAN_LABEL);
}

/**
 * Releases the takeover of PRs that have stayed stopped longer than
 * autoReleaseDays: removes omc:takeover, leaves omc:needs-human, and comments
 * once. Candidates are the open takeover PRs whose escalation is older than the
 * limit; the oldest go first, at most AUTO_RELEASE_LIMIT per run. Each
 * candidate's entry, complete label set and needs-human label event are read
 * again under its PR lock right before the change, so a rearm that landed since
 * the list wins, and a stop recorded by another state root keeps its full time.
 */
export function sweepFleetPrs(ctx: FleetContext, input: string): SweepOutcome[] {
  assertFleetEnabled(ctx);
  const repo = canonicalRepo(input);
  const outcomes: SweepOutcome[] = [];
  // A release that was interrupted left its restoration intent on disk; finish those first, they are not listed.
  const { restored, busy } = finishInterruptedReleases(ctx, repo, outcomes);
  // An interrupted rearm or escalation is finished before the candidates are read; those PRs are not released in this run.
  for (const pr of finishPendingStops(ctx, repo, outcomes)) busy.add(pr);
  const state = readFleetState(ctx.stateDir);
  const listed = listTakeoverPrs(ctx, repo);
  const cutoff = ctx.now - ctx.settings.autoReleaseDays * DAY_MS;
  const candidates: Array<{ pr: number; stoppedAt: number }> = [];
  for (const pr of listed) {
    const entry = state.prs[prKey(repo, pr.number)];
    if (!entry || entry.needsHumanAt === null) continue;
    const stoppedAt = Date.parse(entry.needsHumanAt);
    if (stoppedAt < cutoff) candidates.push({ pr: pr.number, stoppedAt });
  }
  candidates.sort((a, b) => a.stoppedAt - b.stoppedAt);

  let released = 0;
  for (const candidate of candidates) {
    if (released >= AUTO_RELEASE_LIMIT) break;
    // Reported above (busy lock, failed recovery, or an interrupted release): not released in this run.
    if (busy.has(candidate.pr)) continue;
    if (restored.has(candidate.pr)) {
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'an interrupted release was restored; the next sweep releases it' });
      continue;
    }
    try {
      // The PR lock spans the comment and the label edit: a rearm that starts meanwhile waits instead of having its
      // restored takeover removed by this sweep.
      const outcome = withPrLock(ctx, repo, candidate.pr, () => releaseStoppedPr(ctx, repo, candidate.pr, cutoff));
      if (outcome.action === 'released') released++;
      outcomes.push(outcome);
    } catch (error) {
      // One PR's failing gh call does not stop the sweep: the candidates after it are still tried.
      if (!(error instanceof FleetError)) throw error;
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: skipReason(error) });
    }
  }
  return outcomes;
}

/** Under the PR lock: the entry and the labels are read again, then the comment, the label edit and the record. */
function releaseStoppedPr(ctx: FleetContext, repo: string, pr: number, cutoff: number): SweepOutcome {
  const key = prKey(repo, pr);
  const entry = readFleetState(ctx.stateDir).prs[key];
  if (!entry || entry.needsHumanAt === null) {
    return { pr, action: 'skipped', reason: 'the escalation was cleared since the list; left alone' };
  }
  // A rearm whose label removal failed keeps its intent on disk and the old stop time; only its own finish may act on it.
  if (entry.rearmPending === true) {
    return { pr, action: 'skipped', reason: 'a rearm is pending; left alone until it finishes' };
  }
  if (Date.parse(entry.needsHumanAt) >= cutoff) {
    return { pr, action: 'skipped', reason: 'no longer stopped longer than the limit; left alone' };
  }
  const labels = readPrLabels(ctx, repo, pr);
  if (!hasFleetLabels(labels)) {
    return { pr, action: 'skipped', reason: 'labels changed since the list; left alone' };
  }
  // The stop's age is GitHub's, not this registry's: another state root can have rearmed and escalated again since
  // this entry was written, and its fresh stop must wait the full period too.
  const stoppedAt = latestStopLabeledAt(ctx, repo, pr);
  if (stoppedAt === null || stoppedAt >= cutoff) {
    return { pr, action: 'skipped', reason: 'the escalation is newer than this sweep read it; left alone' };
  }
  // The comment goes first and the label second: if either gh call fails, the PR still carries omc:takeover, so a
  // later sweep lists it and retries. A duplicate comment on retry is harmless; a missing one is not.
  const body = [
    AUTO_RELEASE_MARKER,
    '',
    `The takeover of this PR was released automatically: the fix loop has stayed stopped for more than ${ctx.settings.autoReleaseDays} days. \`${FLEET_NEEDS_HUMAN_LABEL}\` stays on it. Run \`omc fleet rearm\` to take the PR over again.`,
  ].join('\n');
  run(ctx, ['pr', 'comment', String(pr), '--repo', repo, '--body', body]);
  // The intent to restore is on disk before the label goes: if anything after the removal fails, the next sweep
  // restores the takeover from the registry, which the label-filtered list can no longer find.
  updateFleetState(ctx, (state) => {
    state.prs[key] = { ...(state.prs[key] ?? entry), restoreTakeover: true };
  });
  editLabel(ctx, repo, pr, '--remove-label', FLEET_TAKEOVER_LABEL);
  try {
    const after = readPrLabels(ctx, repo, pr);
    // A rearm removes the escalation label: honour it before any further request can fail.
    if (!after.has(FLEET_NEEDS_HUMAN_LABEL)) return restoreTakeover(ctx, repo, pr, 'a rearm interleaved');
    // A fresh stop re-applies the label: its timeline entry is newer than the stop this sweep decided on.
    const afterStop = latestStopLabeledAt(ctx, repo, pr);
    if (afterStop !== null && afterStop > stoppedAt) {
      return restoreTakeover(ctx, repo, pr, 'a new escalation interleaved');
    }
  } catch (error) {
    // Never leave a half-labelled PR behind: put the takeover back, then report the failure.
    try {
      restoreTakeover(ctx, repo, pr, 'the release could not be verified');
    } catch { /* the intent on disk makes the next sweep finish the restoration */ }
    throw error;
  }

  updateFleetState(ctx, (current) => {
    current.prs[key] = { ...current.prs[key], takeover: false, restoreTakeover: false, releasedAt: iso(ctx.now) };
  });
  return { pr, action: 'released', reason: 'stopped longer than the limit' };
}

/** The needs-human label events of the PR's timeline, oldest first, with GitHub's times. */
function needsHumanEvents(ctx: FleetContext, repo: string, pr: number): Array<{ event: 'labeled' | 'unlabeled'; at: number }> {
  const { host, owner, name } = splitRepo(repo);
  const pages = parseJson<Array<Array<{ event?: string; label?: { name?: string }; created_at?: string }>>>(
    run(ctx, ['api', '--hostname', host, '--paginate', '--slurp', `repos/${owner}/${name}/issues/${pr}/timeline?per_page=100`]),
    `pr timeline ${repo}#${pr}`,
  );
  return pages
    .flat()
    .filter((event) => event.label?.name === FLEET_NEEDS_HUMAN_LABEL && (event.event === 'labeled' || event.event === 'unlabeled'))
    .map((event) => ({ event: event.event as 'labeled' | 'unlabeled', at: Date.parse(event.created_at ?? '') }))
    .filter((event) => Number.isFinite(event.at))
    .sort((a, b) => a.at - b.at);
}

/** When the current omc:needs-human label was applied, from the issue timeline: GitHub's date for this stop. */
function latestStopLabeledAt(ctx: FleetContext, repo: string, pr: number): number | null {
  const labeled = needsHumanEvents(ctx, repo, pr).filter((event) => event.event === 'labeled');
  return labeled.length > 0 ? labeled[labeled.length - 1].at : null;
}

/** True when GitHub's timeline shows needs-human added and then removed at or after `since`. */
function labelWasRemovedSince(ctx: FleetContext, repo: string, pr: number, since: number): boolean {
  const { host, owner, name } = splitRepo(repo);
  const pages = parseJson<Array<Array<{ event?: string; label?: { name?: string }; created_at?: string }>>>(
    run(ctx, ['api', '--hostname', host, '--paginate', '--slurp', `repos/${owner}/${name}/issues/${pr}/timeline?per_page=100`]),
    `pr timeline ${repo}#${pr}`,
  );
  let applied = false;
  for (const event of pages.flat()) {
    if (event.label?.name !== FLEET_NEEDS_HUMAN_LABEL) continue;
    const at = Date.parse(event.created_at ?? '');
    if (!Number.isFinite(at) || at < since) continue;
    if (event.event === 'labeled') applied = true;
    else if (event.event === 'unlabeled' && applied) return true;
  }
  return false;
}

/**
 * When the PR's newest needs-human marker comment was written, if any: the remote record of a notification. With
 * `stoppedAt` (GitHub's label time of the current stop), only a comment written for that stop counts; an earlier stop's
 * comment was written before its own rearm and does not notify this one.
 */
function latestEscalationCommentAt(ctx: FleetContext, repo: string, pr: number, stoppedAt?: number): number | null {
  const view = parseJson<{ comments?: Array<{ body?: string; createdAt?: string }> }>(
    run(ctx, ['pr', 'view', String(pr), '--repo', repo, '--json', 'comments']),
    `pr view ${repo}#${pr}`,
  );
  const floor = stoppedAt === undefined ? Number.NEGATIVE_INFINITY : stoppedAt - COMMENT_CLOCK_TOLERANCE_MS;
  const times = (view.comments ?? [])
    .filter((comment) => (comment.body ?? '').includes(NEEDS_HUMAN_MARKER))
    .map((comment) => Date.parse(comment.createdAt ?? ''))
    .filter((ms) => Number.isFinite(ms) && ms >= floor);
  return times.length > 0 ? Math.max(...times) : null;
}

/** Puts the takeover back after an interleaved change or a failed release, so the PR keeps a fleet label. */
function restoreTakeover(ctx: FleetContext, repo: string, pr: number, why: string): SweepOutcome {
  editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  clearRestoreIntent(ctx, repo, pr);
  return { pr, action: 'skipped', reason: `${why}; the takeover stayed in place` };
}

/** Records that a release removed the takeover and has not finished, so a later sweep restores it. */
function clearRestoreIntent(ctx: FleetContext, repo: string, pr: number): void {
  const key = prKey(repo, pr);
  updateFleetState(ctx, (state) => {
    const entry = state.prs[key];
    if (entry) state.prs[key] = { ...entry, restoreTakeover: false };
  });
}

/**
 * Finishes releases that were interrupted after their label removal: the PR no longer carries omc:takeover, so the
 * sweep's own list cannot find it, and the registry is the only record that it still needs one.
 * An entry whose PR lock is held by another process is skipped and reported like a failed candidate after
 * RECOVERY_PR_LOCK_TIMEOUT_MS, not the full PR lock wait; its intent stays on disk and the other entries still run.
 * A FleetError is reported the same way; any other error stops the sweep.
 */
function finishInterruptedReleases(
  ctx: FleetContext,
  repo: string,
  outcomes: SweepOutcome[],
): { restored: Set<number>; busy: Set<number> } {
  const requested = repo.toLowerCase();
  const pending = Object.values(readFleetState(ctx.stateDir).prs)
    .filter((entry) => entry.restoreTakeover === true && entry.repo.toLowerCase() === requested);
  const restored = new Set<number>();
  const busy = new Set<number>();
  const lockTimeoutMs = Math.min(ctx.prLockTimeoutMs ?? PR_LOCK_TIMEOUT_MS, RECOVERY_PR_LOCK_TIMEOUT_MS);
  for (const entry of pending) {
    try {
      withPrLock(ctx, entry.repo, entry.pr, () => {
        // Re-read under the PR lock: a concurrent sweep may have finished the release or restored the label meanwhile.
        const current = readFleetState(ctx.stateDir).prs[prKey(entry.repo, entry.pr)];
        if (!current || current.restoreTakeover !== true) return;
        editLabel(ctx, current.repo, current.pr, '--add-label', FLEET_TAKEOVER_LABEL);
        clearRestoreIntent(ctx, current.repo, current.pr);
        restored.add(current.pr);
      }, lockTimeoutMs);
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
      busy.add(entry.pr);
      outcomes.push({ pr: entry.pr, action: 'skipped', reason: skipReason(error) });
    }
  }
  return { restored, busy };
}

/**
 * Finishes what an interrupted run left half-done on a PR: a rearm whose intent is on disk, and an escalation whose label
 * or comment never completed. Each PR runs under its own lock. A PR that fails or whose lock is busy is reported like a
 * failed candidate. A busy PR waits RECOVERY_PR_LOCK_TIMEOUT_MS at most, like an interrupted release.
 * Every PR listed here is held, so this run never releases it; the next sweep retries it.
 */
function finishPendingStops(ctx: FleetContext, repo: string, outcomes: SweepOutcome[]): Set<number> {
  const requested = repo.toLowerCase();
  const pending = Object.values(readFleetState(ctx.stateDir).prs).filter(
    (entry) => entry.repo.toLowerCase() === requested
      && (entry.rearmPending === true || (entry.needsHumanAt !== null && entry.escalationApplied === false)),
  );
  const held = new Set<number>();
  const lockTimeoutMs = Math.min(ctx.prLockTimeoutMs ?? PR_LOCK_TIMEOUT_MS, RECOVERY_PR_LOCK_TIMEOUT_MS);
  for (const entry of pending) {
    held.add(entry.pr);
    try {
      withPrLock(ctx, entry.repo, entry.pr, () => {
        // Re-read under the PR lock: another process may have finished this entry meanwhile.
        const key = prKey(entry.repo, entry.pr);
        const current = readFleetState(ctx.stateDir).prs[key];
        if (current?.rearmPending === true) finishRearmIntent(ctx, key, current);
        const next = readFleetState(ctx.stateDir).prs[key];
        // A stop whose label a person removed was rearmed: putting the label back would undo that rearm.
        if (next && next.needsHumanAt !== null && next.escalationApplied === false
          && !followRemoteRearm(ctx, key, next, readPrLabels(ctx, entry.repo, entry.pr))) {
          applyEscalation(ctx, key, next, true);
        }
      }, lockTimeoutMs);
    } catch (error) {
      if (!(error instanceof FleetError)) throw error;
      outcomes.push({ pr: entry.pr, action: 'skipped', reason: skipReason(error) });
    }
  }
  return held;
}

/**
 * Follows a rearm that a person or another state root made: a stop whose label is gone was rearmed when this root applied
 * the label, when GitHub shows a comment written for the stop, or when GitHub's timeline removed the label after it.
 * A stop that never reached GitHub keeps its record, so its failed label or comment still gets its retry.
 * Returns true when the rearm was stored.
 */
function followRemoteRearm(ctx: FleetContext, key: string, stored: FleetEntry, labels: ReadonlySet<string>): boolean {
  if (stored.needsHumanAt === null || labels.has(FLEET_NEEDS_HUMAN_LABEL)) return false;
  // A label this root applied and that is now gone was removed by a rearm, notification or not.
  let rearmed = stored.labelApplied === true;
  // Otherwise GitHub's own clock orders the stop: a label event after the baseline stored before this stop's first add,
  // then the comment or the removal after it. The local clock is never compared with GitHub's, so a skewed clock cannot
  // move the stop on the timeline. An entry without a baseline predates it: nothing dates its stop, so the stop is kept
  // and its escalation is retried.
  if (!rearmed && stored.labelBaselineAt !== undefined) {
    const labeledAt = latestStopLabeledAt(ctx, stored.repo, stored.pr);
    // A null baseline means no label event existed before this stop, so any label event dates it.
    const baseline = stored.labelBaselineAt === null ? Number.NEGATIVE_INFINITY : Date.parse(stored.labelBaselineAt);
    if (labeledAt !== null && labeledAt > baseline) {
      // A comment dated before this stop's label belongs to an earlier stop and is not evidence. The registry write
      // acknowledging the label add can fail after the label landed; GitHub's timeline then still records the add
      // followed by the rearm's removal, which proves the stop was handled elsewhere.
      rearmed = latestEscalationCommentAt(ctx, stored.repo, stored.pr, labeledAt) !== null
        || labelWasRemovedSince(ctx, stored.repo, stored.pr, labeledAt);
    }
  }
  if (!rearmed) return false;
  // A rearm that only removed omc:needs-human leaves the PR without omc:takeover: list and sweep need it back.
  if (!labels.has(FLEET_TAKEOVER_LABEL)) {
    ensureFleetLabels(ctx, stored.repo);
    editLabel(ctx, stored.repo, stored.pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
  storeRearmed(ctx, key, stored, ctx.now);
  return true;
}

/** Imports a stop GitHub records (another state root escalated the PR) so this registry reports and clears it too. */
function adoptRemoteEscalation(ctx: FleetContext, key: string, repo: string, pr: number, now: number): FleetEntry {
  // GitHub is read before the registry lock: a 60 s gh call inside it would time out every other writer.
  // A comment notifies this stop only when it was written after the stop's label. Without the label's time nothing
  // can be attributed, so the notification is posted again: a duplicate comment is safer than a missing one.
  const stoppedAt = latestStopLabeledAt(ctx, repo, pr);
  const notifiedAt = stoppedAt === null ? null : latestEscalationCommentAt(ctx, repo, pr, stoppedAt);
  // The takeover label must be on the PR before the stop is stored: a PR without it is invisible to list and sweep. A
  // pending release restore is finished here too, since the adoption clears its intent.
  const current = readFleetState(ctx.stateDir).prs[key];
  if (current?.restoreTakeover === true || !readPrLabels(ctx, repo, pr).has(FLEET_TAKEOVER_LABEL)) {
    ensureFleetLabels(ctx, repo);
    editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
  return updateFleetState(ctx, (state) => {
    const base: FleetEntry = state.prs[key] ?? {
      repo,
      pr,
      rounds: 0,
      lastRound: 0,
      lastVerdict: 'progress',
      consecutiveFailures: 0,
      takeover: true,
      armedAt: iso(now),
      needsHumanAt: null,
      releasedAt: null,
    };
    // The stop's age restarts here: a marker comment or a previous stop cannot date this escalation, and releasing a
    // stop early is worse than releasing it a period late.
    state.prs[key] = {
      ...base,
      needsHumanAt: iso(now),
      escalationApplied: notifiedAt !== null,
      // A remote stop keeps GitHub's time for its notification: a rearm elsewhere leaves that comment behind.
      notifiedAt: notifiedAt === null ? null : iso(notifiedAt),
      labelApplied: true,
      rearmPending: false,
      restoreTakeover: false,
    };
    return state.prs[key];
  });
}

/**
 * True when a label removal failed only because the label is already gone. Lines from GH_DEBUG=api (prefixed with `*`)
 * are ignored, so an unrelated 404 in a diagnostic cannot mask a real failure.
 */
function isLabelAbsentFailure(stderr: string): boolean {
  const meaningful = stderr.split(/\r?\n/).filter((line) => !/^\s*\*/.test(line)).join('\n');
  return /(?:^|\n)\s*HTTP 404:\s*Not Found\b/i.test(meaningful)
    || /\blabel\b[^\n]*(?:\bnot found\b|does not exist)/i.test(meaningful);
}

/** The GitHub side of a rearm: restore omc:takeover, then drop omc:needs-human. */
function applyRearmLabels(ctx: FleetContext, repo: string, pr: number): void {
  // The takeover comes back first: if the removal fails, the PR keeps both labels and still reads as escalated,
  // instead of losing its only label and dropping out of list and sweep.
  editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', FLEET_NEEDS_HUMAN_LABEL]);
  if (removed.status !== 0 && !isLabelAbsentFailure(removed.stderr)) {
    throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
  }
}

/**
 * Finishes a rearm whose intent is on disk. When GitHub shows a newer stop, that stop is adopted and returned and the
 * rearm is not replayed over it. Otherwise the rearm's labels are applied and the armed entry is stored.
 */
function finishRearmIntent(ctx: FleetContext, key: string, entry: FleetEntry): FleetEntry | undefined {
  if (readPrLabels(ctx, entry.repo, entry.pr).has(FLEET_NEEDS_HUMAN_LABEL) && stopLabelIsNewer(ctx, entry)) {
    return adoptRemoteEscalation(ctx, key, entry.repo, entry.pr, ctx.now);
  }
  applyRearmLabels(ctx, entry.repo, entry.pr);
  storeRearmed(ctx, key, entry, ctx.now);
  return undefined;
}

/**
 * Only asked while the stop label is on the PR. The label is the stop this rearm clears when GitHub's timeline ends with
 * its application at or before the rearm's intent. A timeline ending in a removal, an application after the intent, or
 * no events at all means the label came back later: that stop is newer and is adopted.
 */
function stopLabelIsNewer(ctx: FleetContext, entry: FleetEntry): boolean {
  if (!entry.rearmIntentAt) return true;
  const events = needsHumanEvents(ctx, entry.repo, entry.pr);
  const last = events[events.length - 1];
  return last === undefined || last.event !== 'labeled' || last.at > Date.parse(entry.rearmIntentAt);
}

/** Stores the armed entry a rearm leaves behind: counts reset, escalation cleared, a new generation. */
function storeRearmed(ctx: FleetContext, key: string, base: FleetEntry, now: number): FleetEntry {
  // An interrupted release's restore intent is the PR's only record that omc:takeover must come back: finish that
  // restoration before this rearm clears the intent, or reconciliation would discard the only recovery path.
  const pendingRestore = readFleetState(ctx.stateDir).prs[key];
  if (pendingRestore?.restoreTakeover === true) {
    editLabel(ctx, pendingRestore.repo, pendingRestore.pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
  return updateFleetState(ctx, (state) => {
    const rearmed: FleetEntry = {
      ...(state.prs[key] ?? base),
      rounds: 0,
      consecutiveFailures: 0,
      takeover: true,
      armedAt: iso(now),
      needsHumanAt: null,
      escalationApplied: false,
      rearmPending: false,
      notifiedAt: null,
      labelApplied: false,
      labelBaselineAt: undefined,
      restoreTakeover: false,
      generation: randomUUID(),
      releasedAt: null,
    };
    state.prs[key] = rearmed;
    return rearmed;
  });
}

/**
 * Clears an escalation after a person has looked at the PR: removes
 * omc:needs-human (a missing label is fine, it is already gone), restores
 * omc:takeover and starts the round counts again. The marker comments written
 * before the rearm no longer count, so the next escalation comments again.
 */
export function rearmFleetPr(ctx: FleetContext, input: string, pr: number): FleetEntry {
  assertFleetEnabled(ctx);
  const repo = canonicalRepo(input);
  return withPrLock(ctx, repo, pr, () => {
    const key = prKey(repo, pr);
    let entry = readFleetState(ctx.stateDir).prs[key];
    if (!entry) {
      // A stop that only GitHub records is still a stop: rearm clears it here and adopts the PR.
      if (!readPrLabels(ctx, repo, pr).has(FLEET_NEEDS_HUMAN_LABEL)) throw new FleetError(`no fleet record for ${key}`);
      entry = adoptRemoteEscalation(ctx, key, repo, pr, ctx.now);
    }

    // Persist the intent first: if the final write fails, the next record finishes the rearm, or adopts a stop that
    // landed on the PR meanwhile.
    updateFleetState(ctx, (state) => {
      state.prs[key] = { ...state.prs[key], rearmPending: true, rearmIntentAt: iso(ctx.now) };
    });
    applyRearmLabels(ctx, repo, pr);

    return storeRearmed(ctx, key, entry, ctx.now);
  });
}
