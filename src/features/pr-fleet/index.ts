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

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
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
  /** When the PR was escalated to a human; null while babysit still works on it. */
  needsHumanAt: string | null;
  releasedAt: string | null;
}

export interface FleetState {
  version: 1;
  prs: Record<string, FleetEntry>;
}

const fleetEntrySchema = z.object({
  repo: z.string(),
  pr: z.number().int(),
  rounds: z.number().int(),
  lastRound: z.number().int(),
  lastVerdict: z.enum(FLEET_VERDICTS),
  consecutiveFailures: z.number().int(),
  takeover: z.boolean(),
  armedAt: z.string(),
  needsHumanAt: z.string().nullable(),
  releasedAt: z.string().nullable(),
}).strict();

const fleetStateSchema = z.object({
  version: z.literal(1),
  prs: z.record(z.string(), fleetEntrySchema),
}).strict();

export function prKey(repo: string, pr: number): string {
  return `${repo}#${pr}`;
}

function statePath(stateDir: string): string {
  return join(stateDir, 'pr-fleet.json');
}

export function readFleetState(stateDir: string): FleetState {
  const path = statePath(stateDir);
  if (!existsSync(path)) return { version: 1, prs: {} };
  try {
    const parsed = fleetStateSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed;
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

/** Creates the two fleet labels the repository lacks (same first-use shape as harbor). */
function ensureFleetLabels(ctx: FleetContext, repo: string): void {
  const existing = new Set(
    parseJson<Array<{ name: string }>>(run(ctx, ['label', 'list', '--repo', repo, '--json', 'name', '--limit', '200']), 'label list').map((l) => l.name),
  );
  for (const label of [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]) {
    if (existing.has(label)) continue;
    const created = ctx.gh(['label', 'create', label, '--repo', repo, '--color', '7c7c7c']);
    if (created.status !== 0 && !/already exists|already_exists|duplicate/i.test(created.stderr)) {
      throw new FleetError(`gh label create failed:\n${created.stderr.trim().slice(0, 400)}`);
    }
  }
}

function editLabel(ctx: FleetContext, repo: string, pr: number, flag: '--add-label' | '--remove-label', label: string): void {
  run(ctx, ['pr', 'edit', String(pr), '--repo', repo, flag, label]);
}

/** Removes omc:needs-human; a 404 is fine, the label is already gone. */
function removeNeedsHumanLabel(ctx: FleetContext, repo: string, pr: number): void {
  const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', FLEET_NEEDS_HUMAN_LABEL]);
  if (removed.status !== 0 && !/404|not found/i.test(removed.stderr)) {
    throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
  }
}

/** True when a comment carrying the marker was written since `since` (the marker is the once-per-escalation key). */
function markerCommentSince(ctx: FleetContext, repo: string, pr: number, marker: string, since: string): boolean {
  const view = parseJson<{ comments?: Array<{ body?: string; createdAt?: string }> }>(
    run(ctx, ['pr', 'view', String(pr), '--repo', repo, '--json', 'comments']),
    `pr view ${repo}#${pr}`,
  );
  const sinceMs = Date.parse(since);
  return (view.comments ?? []).some((c) => (c.body ?? '').includes(marker) && Date.parse(c.createdAt ?? '') >= sinceMs);
}

function escalate(ctx: FleetContext, entry: FleetEntry): void {
  editLabel(ctx, entry.repo, entry.pr, '--add-label', FLEET_NEEDS_HUMAN_LABEL);
  if (!markerCommentSince(ctx, entry.repo, entry.pr, NEEDS_HUMAN_MARKER, entry.armedAt)) {
    const body = [
      NEEDS_HUMAN_MARKER,
      '',
      `Automated babysit stopped on this PR after ${entry.rounds} rounds, with ${entry.consecutiveFailures} failed rounds in a row. It is labelled \`${FLEET_NEEDS_HUMAN_LABEL}\` for a person to look at.`,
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

/**
 * Records one babysit round. The first record takes the PR over (`omc:takeover`).
 * Escalation happens once per PR: after `maxRounds` records, or after three
 * failed rounds in a row, babysit's stop gets `omc:needs-human` and one comment.
 * Two processes that cross at the escalation can both post it: the gh calls run
 * outside the registry lock, and GitHub has no atomic check-and-post (accepted).
 * The round is persisted before escalation, so a failed label edit is retried by
 * the next record instead of losing the count.
 */
export function recordFleetRound(ctx: FleetContext, input: RoundInput): FleetEntry {
  const key = prKey(input.repo, input.pr);
  if (!readFleetState(ctx.stateDir).prs[key]) {
    ensureFleetLabels(ctx, input.repo);
    editLabel(ctx, input.repo, input.pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
  let entry = updateFleetState(ctx, (state) => {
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
  if (entry.needsHumanAt === null && stopped) {
    const escalating = entry;
    escalate(ctx, escalating);
    // gh calls ran outside the lock: mark only the entry still armed as it was, so a rearm or a later round is kept.
    entry = updateFleetState(ctx, (state) => {
      const current = state.prs[key] ?? escalating;
      if (current.needsHumanAt !== null || current.armedAt !== escalating.armedAt) return current;
      const escalated: FleetEntry = { ...current, needsHumanAt: iso(ctx.now) };
      state.prs[key] = escalated;
      return escalated;
    });
    if (entry.armedAt !== escalating.armedAt && entry.needsHumanAt === null) {
      // A rearm landed between the label add and the state write: the label now sits on an armed PR. Best effort, as rearm's own.
      removeNeedsHumanLabel(ctx, input.repo, input.pr);
    }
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
  const prs = parseJson<GhFleetPr[]>(
    run(ctx, ['pr', 'list', '--repo', repo, '--label', FLEET_TAKEOVER_LABEL, '--state', 'open', '--limit', '200', '--json', 'number,title,labels,mergeable,mergeStateStatus,statusCheckRollup']),
    `pr list ${repo}`,
  );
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

function sameEscalation(current: FleetEntry | undefined, selected: FleetEntry): current is FleetEntry {
  return current !== undefined && current.armedAt === selected.armedAt && current.needsHumanAt === selected.needsHumanAt;
}

/** A rearm restored the takeover label this sweep may have removed while its gh calls ran: put it back. */
function restoreTakeoverIfRearmed(ctx: FleetContext, repo: string, pr: number): void {
  const current = readFleetState(ctx.stateDir).prs[prKey(repo, pr)];
  if (current?.takeover && current.needsHumanAt === null) {
    editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  }
}

/**
 * Releases the takeover of PRs that have stayed stopped longer than
 * autoReleaseDays: removes omc:takeover, leaves omc:needs-human, and comments
 * once. Candidates are the open PRs carrying both labels whose escalation is
 * older than the limit; the oldest go first, at most AUTO_RELEASE_LIMIT per
 * run. Each candidate's labels are read again right before the change.
 */
export function sweepFleetPrs(ctx: FleetContext, repo: string): SweepOutcome[] {
  const state = readFleetState(ctx.stateDir);
  const listed = parseJson<Array<{ number: number; labels: Array<{ name: string }> }>>(
    run(ctx, ['pr', 'list', '--repo', repo, '--label', FLEET_TAKEOVER_LABEL, '--state', 'open', '--limit', '200', '--json', 'number,labels']),
    `pr list ${repo}`,
  );
  const cutoff = ctx.now - ctx.settings.autoReleaseDays * DAY_MS;
  const candidates: Array<{ pr: number; entry: FleetEntry }> = [];
  for (const pr of listed) {
    const entry = state.prs[prKey(repo, pr.number)];
    if (!hasFleetLabels(pr.labels) || !entry || entry.needsHumanAt === null) continue;
    if (Date.parse(entry.needsHumanAt) < cutoff) candidates.push({ pr: pr.number, entry });
  }
  candidates.sort((a, b) => Date.parse(a.entry.needsHumanAt!) - Date.parse(b.entry.needsHumanAt!));

  const outcomes: SweepOutcome[] = [];
  let released = 0;
  for (const candidate of candidates) {
    if (released >= AUTO_RELEASE_LIMIT) break;
    const selected = candidate.entry;
    const key = prKey(repo, candidate.pr);
    const live = parseJson<{ labels?: Array<{ name: string }> }>(
      run(ctx, ['pr', 'view', String(candidate.pr), '--repo', repo, '--json', 'labels']),
      `pr view ${repo}#${candidate.pr}`,
    );
    if (!hasFleetLabels(live.labels ?? [])) {
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'labels changed since the list; left alone' });
      continue;
    }
    // The label view above may be stale: fence the release against the escalation selected from the list.
    if (!sameEscalation(readFleetState(ctx.stateDir).prs[key], selected)) {
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed since the list; left alone' });
      continue;
    }
    editLabel(ctx, repo, candidate.pr, '--remove-label', FLEET_TAKEOVER_LABEL);
    if (!sameEscalation(readFleetState(ctx.stateDir).prs[key], selected)) {
      restoreTakeoverIfRearmed(ctx, repo, candidate.pr);
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed while releasing; left the new state alone' });
      continue;
    }
    let applied = false;
    try {
      applied = updateFleetState(ctx, (current) => {
        const entry = current.prs[key];
        if (!sameEscalation(entry, selected)) return false;
        current.prs[key] = { ...entry, takeover: false, releasedAt: iso(ctx.now) };
        return true;
      });
    } catch (error) {
      // Registry persistence failed after the label removal: compensate it while this escalation is still current.
      try {
        if (sameEscalation(readFleetState(ctx.stateDir).prs[key], selected)) {
          editLabel(ctx, repo, candidate.pr, '--add-label', FLEET_TAKEOVER_LABEL);
        }
      } catch { /* best effort; the original persistence failure is reported */ }
      throw error;
    }
    if (!applied) {
      restoreTakeoverIfRearmed(ctx, repo, candidate.pr);
      outcomes.push({ pr: candidate.pr, action: 'skipped', reason: 'escalation changed while releasing; left the new state alone' });
      continue;
    }
    const body = [
      AUTO_RELEASE_MARKER,
      '',
      `The takeover of this PR was released automatically: babysit has stayed stopped for more than ${ctx.settings.autoReleaseDays} days. \`${FLEET_NEEDS_HUMAN_LABEL}\` stays on it. Run \`omc fleet rearm\` to take the PR over again.`,
    ].join('\n');
    // The release is already durable and the takeover label is gone; a comment failure must not leave either behind.
    run(ctx, ['pr', 'comment', String(candidate.pr), '--repo', repo, '--body', body]);
    released++;
    outcomes.push({ pr: candidate.pr, action: 'released', reason: 'stopped longer than the limit' });
  }
  return outcomes;
}

/**
 * Clears an escalation after a person has looked at the PR: removes
 * omc:needs-human (a 404 is fine, the label is already gone), restores
 * omc:takeover and starts the round counts again. The marker comments written
 * before the rearm no longer count, so the next escalation comments again. An
 * escalation that was already calling gh when the rearm landed still posts its
 * comment after it; that comment counts (accepted, like the race at escalation).
 */
export function rearmFleetPr(ctx: FleetContext, repo: string, pr: number): FleetEntry {
  const key = prKey(repo, pr);
  const entry = readFleetState(ctx.stateDir).prs[key];
  if (!entry) throw new FleetError(`no fleet record for ${key}`);

  // Persist the new armed generation before the GitHub calls, so a concurrent sweep fences against it instead of
  // releasing or removing the label rearm is restoring.
  const rearmed = updateFleetState(ctx, (state) => {
    const next: FleetEntry = {
      ...(state.prs[key] ?? entry),
      rounds: 0,
      consecutiveFailures: 0,
      takeover: true,
      armedAt: iso(ctx.now),
      needsHumanAt: null,
      releasedAt: null,
    };
    state.prs[key] = next;
    return next;
  });

  removeNeedsHumanLabel(ctx, repo, pr);
  editLabel(ctx, repo, pr, '--add-label', FLEET_TAKEOVER_LABEL);
  return rearmed;
}
