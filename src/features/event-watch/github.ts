import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import type { WatchEmit } from './git.js';
import { FatalWatchError, type WatchEvent } from './types.js';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
/** A state saved for a successor is used only while it is at most this old. */
const HANDOFF_MAX_AGE_MS = 10 * 60_000;
const PR_LIMIT = 50;
const RUN_LIMIT = 30;
/** GitHub's search index and the clocks lag, so a pull request is fresh from this long before the previous poll started. */
const FRESHNESS_SLACK_MS = 10 * 60_000;
/** gh exits with 4 when it is not logged in. */
const GH_NOT_LOGGED_IN_EXIT = 4;
/** Webhook actions that change a pull request's state. Other actions (labeled, synchronize, edited) do not. */
const PR_STATE_ACTIONS: ReadonlySet<string> = new Set(['opened', 'reopened', 'closed']);
/** The only fields the observer asks gh for; each one is printed by the gh release the watcher is tested with. */
const PR_FIELDS = 'number,state,title,createdAt,updatedAt,closedAt';
const RUN_FIELDS = 'databaseId,status,conclusion,startedAt';

/** Polling interval of the GitHub observer. */
export const GITHUB_POLL_MS = 60_000;

export type GhExec = (args: string[]) => Promise<string>;

interface GhPr {
  number: number;
  state: string;
  title: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  closedAt?: string | null;
}

interface GhRun {
  databaseId: number;
  status: string;
  conclusion: string | null;
  startedAt?: string | null;
}

/**
 * What the observer saw last. `started` is false until the first poll succeeds.
 * `prs` holds each pull request's state once seen, also after it leaves the list, so it is never reported as new twice.
 * `runs` holds `startedAt:state` per run, so a re-run of a finished run is a change.
 * `open` holds the runs that were not completed, or whose end nothing delivered, at the last poll; one that leaves
 * the list is read again by id, because the list only holds the newest runs.
 */
export interface GithubState {
  started: boolean;
  prs: Map<number, string>;
  runs: Map<number, string>;
  open: Set<number>;
  /** When the last successful poll started. A pull request the previous window did not hold is reported only for a transition within the slack before it. */
  readAtMs: number;
}

export function createGithubState(): GithubState {
  return { started: false, prs: new Map(), runs: new Map(), open: new Set(), readAtMs: 0 };
}

/** The observer that last polled GitHub in this process; saveGithubHandoff writes its state. */
let observed: { repo: string; state: GithubState } | null = null;

/** What a handed-off observer saves for its successor. Maps are stored as entry lists, since JSON has no Map. */
interface GithubHandoff {
  repo: string;
  savedAt: number;
  prs: Array<[number, string]>;
  runs: Array<[number, string]>;
  open: number[];
  readAtMs: number;
}

function githubHandoffFile(): string {
  return getGlobalOmcStatePath('event-watch', 'github-handoff.json');
}

/** Removes the state saved for a successor. A handoff that failed or was stopped leaves none for a later successor. */
export function discardGithubHandoff(): void {
  rmSync(githubHandoffFile(), { force: true });
}

/**
 * Saves the GitHub state of this process for a successor. Nothing is saved before the first successful poll, so the
 * successor's first poll is a baseline, as it would be without a handoff.
 */
export function saveGithubHandoff(): void {
  if (observed === null || !observed.state.started) return;
  const { repo, state } = observed;
  const handoff: GithubHandoff = {
    repo,
    savedAt: Date.now(),
    prs: [...state.prs],
    runs: [...state.runs],
    open: [...state.open],
    readAtMs: state.readAtMs,
  };
  mkdirSync(dirname(githubHandoffFile()), { recursive: true });
  atomicWriteJsonSync(githubHandoffFile(), handoff);
}

const isPair = (value: unknown): value is [number, string] =>
  Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'string';

function parseGithubHandoff(value: unknown): GithubHandoff | null {
  if (!isRecord(value) || typeof value.repo !== 'string' || typeof value.savedAt !== 'number' || typeof value.readAtMs !== 'number') {
    return null;
  }
  const { prs, runs, open } = value;
  if (!Array.isArray(prs) || !prs.every(isPair) || !Array.isArray(runs) || !runs.every(isPair)) return null;
  if (!Array.isArray(open) || !open.every((id) => typeof id === 'number')) return null;
  return { repo: value.repo, savedAt: value.savedAt, prs, runs, open, readAtMs: value.readAtMs };
}

function readGithubHandoff(file: string): GithubHandoff | null {
  try {
    return parseGithubHandoff(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch {
    return null;
  }
}

/**
 * Takes the state a predecessor saved and removes the file. The state is used only for the same repo and while the file
 * is at most HANDOFF_MAX_AGE_MS old. A file that does not match leaves the observer at its first poll, the baseline.
 */
function takeGithubHandoff(repo: string, state: GithubState, nowMs: number): void {
  const file = githubHandoffFile();
  if (!existsSync(file)) return;
  const saved = readGithubHandoff(file);
  rmSync(file, { force: true });
  if (saved === null || saved.repo !== repo) return;
  const age = nowMs - saved.savedAt;
  if (age < 0 || age > HANDOFF_MAX_AGE_MS) return;
  state.prs = new Map(saved.prs);
  state.runs = new Map(saved.runs);
  state.open = new Set(saved.open);
  state.readAtMs = saved.readAtMs;
  state.started = true;
}

/** Runs the gh CLI with fixed arguments; no shell, no token in the arguments. */
export async function runGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    encoding: 'utf8',
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/** A run's state: its conclusion once it has completed, otherwise its status. */
export function runState(status: string, conclusion: string | null | undefined): string {
  return status === 'completed' && conclusion ? conclusion : status;
}

interface PrTransition {
  number: number;
  state: string;
  title: string;
  closedAt?: string | null;
  /** Set only for an open pull request that was closed before: the time it was opened again. */
  reopenedAt?: string | null;
}

function prEvent(repo: string, pr: PrTransition): WatchEvent {
  // A pull request can be closed, reopened and closed again. A closing carries its closing time and a
  // reopening its reopening time, so each transition has its own id.
  const marker = pr.state === 'OPEN' ? pr.reopenedAt : pr.closedAt;
  return {
    event: 'github-pr',
    eventId: `gh:${repo}:pr:${pr.number}:${pr.state}${marker ? `:${marker}` : ''}`,
    projectName: repo,
    detail: `#${pr.number} ${pr.title} ${pr.state}`,
  };
}

/** A run's id carries the start of its attempt: a re-run of a finished run has the same run id and a later start. */
function runEvent(repo: string, id: number, startedAt: string, state: string): WatchEvent {
  return {
    event: 'github-run',
    eventId: `gh:${repo}:run:${id}:started:${startedAt}:${state}`,
    projectName: repo,
    detail: `workflow run ${id} ${state}`,
  };
}

function parseList<T>(text: string): T[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('gh printed something other than a JSON list');
  return parsed as T[];
}

function parseRun(text: string): GhRun {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error('gh printed something other than a JSON object');
  return parsed as unknown as GhRun;
}

function reasonOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split('\n')[0] || 'no output';
}

/** Only a missing gh binary and a missing login end the watcher; other failures are retried on the next poll. */
function isFatalGhError(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === GH_NOT_LOGGED_IN_EXIT;
}

/** Whether a GitHub timestamp is at or after `sinceMs`; an absent or unreadable time is not. */
function happenedSince(time: string | null | undefined, sinceMs: number): boolean {
  if (!time) return false;
  const ms = Date.parse(time);
  return !Number.isNaN(ms) && ms >= sinceMs;
}

/** Records one run as seen now and reports it when its state or attempt start changed. */
async function noteRun(
  repo: string,
  id: number,
  run: GhRun,
  state: GithubState,
  baseline: boolean,
  emit: WatchEmit,
  runsNow: Map<number, string>,
  openNow: Set<number>,
): Promise<void> {
  const startedAt = run.startedAt ?? '';
  const current = runState(run.status, run.conclusion);
  const key = `${startedAt}:${current}`;
  let stored = key;
  let undelivered = false;
  if (!baseline && state.runs.get(id) !== key) {
    const outcome = await emit(runEvent(repo, id, startedAt, current));
    // A run that nothing delivered keeps its stored state, so the next poll reports it again.
    if (outcome === 'undelivered') {
      stored = state.runs.get(id) ?? '';
      undelivered = true;
    }
  }
  runsNow.set(id, stored);
  // A run still in progress, or one whose end nothing delivered, stays open: it is read by id once it leaves the list.
  if (run.status !== 'completed' || undelivered) openNow.add(id);
}

/**
 * One poll of pull requests and workflow runs. The first successful poll is a
 * baseline. A later state change, or a new item, is reported with an id that
 * the webhook listener derives the same way.
 */
export async function observeGithub(repo: string, state: GithubState, emit: WatchEmit, ghExec: GhExec = runGh): Promise<void> {
  const pollStartMs = Date.now();
  observed = { repo, state };
  if (!state.started) takeGithubHandoff(repo, state, pollStartMs);
  let prs: GhPr[];
  let runs: GhRun[];
  try {
    // Most recently updated first, so a PR merged long after its creation is still in the window.
    prs = parseList<GhPr>(await ghExec(['pr', 'list', '--repo', repo, '--state', 'all', '--search', 'sort:updated-desc', '--limit', String(PR_LIMIT), '--json', PR_FIELDS]));
    runs = parseList<GhRun>(await ghExec(['run', 'list', '--repo', repo, '--limit', String(RUN_LIMIT), '--json', RUN_FIELDS]));
  } catch (error) {
    if (isFatalGhError(error)) {
      throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
    }
    console.error(`[event-watch] github ${repo}: poll failed, retrying on the next poll: ${reasonOf(error)}`);
    return;
  }

  const baseline = !state.started;
  const sinceMs = Math.floor(state.readAtMs / 1000) * 1000 - FRESHNESS_SLACK_MS;
  const prsNow = new Map<number, string>();
  for (const pr of prs) {
    const previous = state.prs.get(pr.number);
    // '' stands for a pull request first seen and not delivered; it is never a real state.
    const reopenedAt = previous !== undefined && previous !== '' && previous !== 'OPEN' && pr.state === 'OPEN' ? (pr.updatedAt ?? null) : null;
    // The search lists by update time, so an old pull request can come back into the window unchanged: one the
    // previous window did not hold is reported only for a transition within the slack before the previous poll.
    const transitionAt = pr.state === 'OPEN' ? pr.createdAt : pr.closedAt;
    const fresh = previous !== undefined || happenedSince(transitionAt, sinceMs);
    let stored = pr.state;
    if (!baseline && previous !== pr.state && fresh) {
      const outcome = await emit(prEvent(repo, { ...pr, reopenedAt }));
      // A transition that nothing delivered keeps the stored state, so the next poll reports it again.
      if (outcome === 'undelivered') stored = previous ?? '';
    }
    prsNow.set(pr.number, stored);
  }

  // A pull request that left the list keeps its stored state (one entry per number), so the slack cannot report it again when it comes back.
  for (const [number, stored] of state.prs) {
    if (!prsNow.has(number)) prsNow.set(number, stored);
  }

  const runsNow = new Map<number, string>();
  const openNow = new Set<number>();
  for (const run of runs) {
    await noteRun(repo, run.databaseId, run, state, baseline, emit, runsNow, openNow);
  }
  for (const id of state.open) {
    if (runsNow.has(id)) continue;
    try {
      const run = parseRun(await ghExec(['run', 'view', String(id), '--repo', repo, '--json', RUN_FIELDS]));
      await noteRun(repo, id, run, state, baseline, emit, runsNow, openNow);
    } catch (error) {
      if (isFatalGhError(error)) {
        throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
      }
      console.error(`[event-watch] github ${repo}: run ${id} read failed, retrying on the next poll: ${reasonOf(error)}`);
      runsNow.set(id, state.runs.get(id) ?? '');
      openNow.add(id);
    }
  }
  state.prs = prsNow;
  state.runs = runsNow;
  state.open = openNow;
  state.readAtMs = pollStartMs;
  state.started = true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The event a GitHub webhook stands for, with the same id the polling observer
 * uses for that transition. Null for other webhook kinds, for pull request
 * actions that do not change the state, and for malformed bodies.
 */
export function githubWebhookEvent(eventName: string | undefined, body: unknown): WatchEvent | null {
  if (!isRecord(body) || !isRecord(body.repository) || typeof body.repository.full_name !== 'string') return null;
  const repo = body.repository.full_name;
  if (eventName === 'pull_request') {
    if (typeof body.action !== 'string' || !PR_STATE_ACTIONS.has(body.action)) return null;
    const pr = body.pull_request;
    if (!isRecord(pr) || typeof pr.number !== 'number' || typeof pr.title !== 'string') return null;
    const state = pr.merged === true ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN';
    const closedAt = typeof pr.closed_at === 'string' ? pr.closed_at : null;
    const reopenedAt = body.action === 'reopened' && typeof pr.updated_at === 'string' ? pr.updated_at : null;
    return prEvent(repo, { number: pr.number, state, title: pr.title, closedAt, reopenedAt });
  }
  if (eventName === 'workflow_run') {
    const run = body.workflow_run;
    if (!isRecord(run) || typeof run.id !== 'number' || typeof run.status !== 'string') return null;
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null;
    // run_started_at is the start of this attempt, the same time gh prints as startedAt.
    const startedAt = typeof run.run_started_at === 'string' ? run.run_started_at : '';
    return runEvent(repo, run.id, startedAt, runState(run.status, conclusion));
  }
  return null;
}
