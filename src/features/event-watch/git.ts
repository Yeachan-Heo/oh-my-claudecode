import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import type { EmitOutcome } from './emit.js';
import type { WatchEvent } from './types.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const SUBJECT_MAX_CHARS = 120;

export type WatchEmit = (event: WatchEvent) => Promise<EmitOutcome>;

export interface GitSnapshot {
  head: string;
  shortHead: string;
  branch: string;
  subject: string;
  dirtyFiles: number;
}

interface StoredGitState {
  head: string;
  branch: string;
  dirtyFiles: number;
  /** Count of observed HEAD or branch changes. Absent in state written before this field existed. */
  changes?: number;
}

type GitStateFile = Record<string, StoredGitState>;

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout.trim();
}

/** The state of a repository now; null when the path is not a git repository with commits. */
export async function readGitSnapshot(repo: string): Promise<GitSnapshot | null> {
  try {
    const head = await git(repo, ['rev-parse', 'HEAD']);
    const shortHead = await git(repo, ['rev-parse', '--short', 'HEAD']);
    const branch = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const subject = await git(repo, ['log', '-1', '--format=%s']);
    // --no-optional-locks: the status refresh must not take index.lock while the user runs git add or commit.
    const status = await git(repo, ['--no-optional-locks', 'status', '--porcelain']);
    return {
      head,
      shortHead,
      branch,
      subject: subject.slice(0, SUBJECT_MAX_CHARS),
      dirtyFiles: status === '' ? 0 : status.split('\n').length,
    };
  } catch (error) {
    console.error(`[event-watch] git ${repo}: cannot read the repository, skipped this pass: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    return null;
  }
}

function loadState(file: string): GitStateFile {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as GitStateFile) : {};
  } catch {
    return {};
  }
}

function saveState(file: string, state: GitStateFile): void {
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * One polling pass over the repositories. The first time a repository is seen
 * its state becomes the baseline and nothing is reported; later changes of HEAD
 * give `git-commit`, changes of the branch give `git-branch`. The baseline is
 * kept in `stateFile`, so a restart reports nothing that was already seen.
 */
export async function observeGitRepos(repos: readonly string[], stateFile: string, emit: WatchEmit): Promise<void> {
  const state = loadState(stateFile);
  for (const repo of repos) {
    const snapshot = await readGitSnapshot(repo);
    if (snapshot === null) continue;
    const previous = state[repo];
    if (previous === undefined) {
      state[repo] = { head: snapshot.head, branch: snapshot.branch, dirtyFiles: snapshot.dirtyFiles, changes: 0 };
      continue;
    }
    const headChanged = snapshot.head !== previous.head;
    const branchChanged = snapshot.branch !== previous.branch && snapshot.branch !== 'HEAD';
    // Each observed change takes the next count, so returning to a known commit or branch is a new event.
    const changes = (previous.changes ?? 0) + (headChanged || branchChanged ? 1 : 0);

    const projectName = basename(repo);
    // An event that nothing delivered (its id is released) keeps the stored state, so the next pass reports
    // it again. A duplicate (its id was delivered before) counts as handled and moves the state on.
    let undelivered = false;
    if (headChanged) {
      const outcome = await emit({
        event: 'git-commit',
        eventId: `git:${repo}:${snapshot.head}:${changes}`,
        projectName,
        detail: `${snapshot.shortHead} ${snapshot.subject}`,
      });
      if (outcome === 'undelivered') undelivered = true;
    }
    if (branchChanged) {
      const outcome = await emit({
        event: 'git-branch',
        eventId: `git:${repo}:branch:${snapshot.branch}:${snapshot.head}:${changes}`,
        projectName,
        detail: `switched to ${snapshot.branch}`,
      });
      if (outcome === 'undelivered') undelivered = true;
    }
    if (!undelivered) {
      state[repo] = { head: snapshot.head, branch: snapshot.branch, dirtyFiles: snapshot.dirtyFiles, changes };
    }
  }
  saveState(stateFile, state);
}

/** Last recorded state of every watched repository, for `omc event-watch status`. */
export function readGitStates(stateFile: string): Array<{ repo: string } & StoredGitState> {
  return Object.entries(loadState(stateFile)).map(([repo, state]) => ({ repo, ...state }));
}
