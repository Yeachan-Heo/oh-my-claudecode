import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WatchEmit } from './git.js';
import { FatalWatchError, type WatchEvent } from './types.js';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const PR_LIMIT = 50;
const RUN_LIMIT = 30;
/** gh exits with 4 when it is not logged in. */
const GH_NOT_LOGGED_IN_EXIT = 4;
/** Webhook actions that change a pull request's state. Other actions (labeled, synchronize, edited) do not. */
const PR_STATE_ACTIONS: ReadonlySet<string> = new Set(['opened', 'reopened', 'closed']);

/** Polling interval of the GitHub observer. */
export const GITHUB_POLL_MS = 60_000;

export type GhExec = (args: string[]) => Promise<string>;

interface GhPr {
  number: number;
  state: string;
  title: string;
  closedAt?: string | null;
}

interface GhRun {
  databaseId: number;
  status: string;
  conclusion: string | null;
  attempt?: number;
}

/**
 * What the observer saw last. `started` is false until the first poll succeeds.
 * `runs` holds `attempt:state` per run, so a re-run of a finished run is a change.
 */
export interface GithubState {
  started: boolean;
  prs: Map<number, string>;
  runs: Map<number, string>;
}

export function createGithubState(): GithubState {
  return { started: false, prs: new Map(), runs: new Map() };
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

function prEvent(repo: string, pr: { number: number; state: string; title: string; closedAt?: string | null }): WatchEvent {
  // A PR can be closed, reopened and closed again; the closing time tells the closings apart.
  const closing = pr.state !== 'OPEN' && pr.closedAt ? `:${pr.closedAt}` : '';
  return {
    event: 'github-pr',
    eventId: `gh:${repo}:pr:${pr.number}:${pr.state}${closing}`,
    projectName: repo,
    detail: `#${pr.number} ${pr.title} ${pr.state}`,
  };
}

/** A run's id carries its attempt: a re-run of a finished run has the same run id and a new attempt. */
function runEvent(repo: string, id: number, attempt: number, state: string): WatchEvent {
  return {
    event: 'github-run',
    eventId: `gh:${repo}:run:${id}:attempt:${attempt}:${state}`,
    projectName: repo,
    detail: `workflow run ${id} ${state}`,
  };
}

function parseList<T>(text: string): T[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('gh printed something other than a JSON list');
  return parsed as T[];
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

/**
 * One poll of pull requests and workflow runs. The first successful poll is a
 * baseline. A later state change, or a new item, is reported with an id that
 * the webhook listener derives the same way.
 */
export async function observeGithub(repo: string, state: GithubState, emit: WatchEmit, ghExec: GhExec = runGh): Promise<void> {
  let prs: GhPr[];
  let runs: GhRun[];
  try {
    // Most recently updated first, so a PR merged long after its creation is still in the window.
    prs = parseList<GhPr>(await ghExec(['pr', 'list', '--repo', repo, '--state', 'all', '--search', 'sort:updated-desc', '--limit', String(PR_LIMIT), '--json', 'number,state,title,updatedAt,closedAt']));
    runs = parseList<GhRun>(await ghExec(['run', 'list', '--repo', repo, '--limit', String(RUN_LIMIT), '--json', 'databaseId,status,conclusion,attempt']));
  } catch (error) {
    if (isFatalGhError(error)) {
      throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
    }
    console.error(`[event-watch] github ${repo}: poll failed, retrying on the next poll: ${reasonOf(error)}`);
    return;
  }

  const baseline = !state.started;
  const prsNow = new Map<number, string>();
  for (const pr of prs) {
    prsNow.set(pr.number, pr.state);
    if (!baseline && state.prs.get(pr.number) !== pr.state) await emit(prEvent(repo, pr));
  }
  const runsNow = new Map<number, string>();
  for (const run of runs) {
    const attempt = run.attempt ?? 1;
    const current = runState(run.status, run.conclusion);
    const key = `${attempt}:${current}`;
    runsNow.set(run.databaseId, key);
    if (!baseline && state.runs.get(run.databaseId) !== key) await emit(runEvent(repo, run.databaseId, attempt, current));
  }
  state.prs = prsNow;
  state.runs = runsNow;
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
    return prEvent(repo, { number: pr.number, state, title: pr.title, closedAt });
  }
  if (eventName === 'workflow_run') {
    const run = body.workflow_run;
    if (!isRecord(run) || typeof run.id !== 'number' || typeof run.status !== 'string') return null;
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null;
    const attempt = typeof run.run_attempt === 'number' ? run.run_attempt : 1;
    return runEvent(repo, run.id, attempt, runState(run.status, conclusion));
  }
  return null;
}
