import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WatchEmit } from './git.js';
import { FatalWatchError, type WatchEvent } from './types.js';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
const PR_LIMIT = 50;
const RUN_LIMIT = 30;

/** Polling interval of the GitHub observer. */
export const GITHUB_POLL_MS = 60_000;

export type GhExec = (args: string[]) => Promise<string>;

interface GhPr {
  number: number;
  state: string;
  title: string;
}

interface GhRun {
  databaseId: number;
  status: string;
  conclusion: string | null;
}

/** What the observer saw last. `started` is false until the first poll succeeds. */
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

function prEvent(repo: string, pr: { number: number; state: string; title: string }): WatchEvent {
  return {
    event: 'github-pr',
    eventId: `gh:${repo}:pr:${pr.number}:${pr.state}`,
    projectName: repo,
    detail: `#${pr.number} ${pr.title} ${pr.state}`,
  };
}

function runEvent(repo: string, id: number, state: string): WatchEvent {
  return {
    event: 'github-run',
    eventId: `gh:${repo}:run:${id}:${state}`,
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

/**
 * One poll of pull requests and workflow runs. The first successful poll is a
 * baseline. A later state change, or a new item, is reported with an id that
 * the webhook listener derives the same way.
 */
export async function observeGithub(repo: string, state: GithubState, emit: WatchEmit, ghExec: GhExec = runGh): Promise<void> {
  let prs: GhPr[];
  let runs: GhRun[];
  try {
    prs = parseList<GhPr>(await ghExec(['pr', 'list', '--repo', repo, '--state', 'all', '--limit', String(PR_LIMIT), '--json', 'number,state,title,updatedAt']));
    runs = parseList<GhRun>(await ghExec(['run', 'list', '--repo', repo, '--limit', String(RUN_LIMIT), '--json', 'databaseId,status,conclusion']));
  } catch (error) {
    if (!state.started) {
      throw new FatalWatchError(`gh is not available or not logged in for ${repo}: ${reasonOf(error)}`);
    }
    throw error;
  }

  const baseline = !state.started;
  const prsNow = new Map<number, string>();
  for (const pr of prs) {
    prsNow.set(pr.number, pr.state);
    if (!baseline && state.prs.get(pr.number) !== pr.state) await emit(prEvent(repo, pr));
  }
  const runsNow = new Map<number, string>();
  for (const run of runs) {
    const current = runState(run.status, run.conclusion);
    runsNow.set(run.databaseId, current);
    if (!baseline && state.runs.get(run.databaseId) !== current) await emit(runEvent(repo, run.databaseId, current));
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
 * uses for that transition. Null for other webhook kinds or malformed bodies.
 */
export function githubWebhookEvent(eventName: string | undefined, body: unknown): WatchEvent | null {
  if (!isRecord(body) || !isRecord(body.repository) || typeof body.repository.full_name !== 'string') return null;
  const repo = body.repository.full_name;
  if (eventName === 'pull_request') {
    const pr = body.pull_request;
    if (!isRecord(pr) || typeof pr.number !== 'number' || typeof pr.title !== 'string') return null;
    const state = pr.merged === true ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : 'OPEN';
    return prEvent(repo, { number: pr.number, state, title: pr.title });
  }
  if (eventName === 'workflow_run') {
    const run = body.workflow_run;
    if (!isRecord(run) || typeof run.id !== 'number' || typeof run.status !== 'string') return null;
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion : null;
    return runEvent(repo, run.id, runState(run.status, conclusion));
  }
  return null;
}
