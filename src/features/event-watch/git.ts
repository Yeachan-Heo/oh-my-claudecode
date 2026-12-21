import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import type { WatchEvent } from './types.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const SUBJECT_MAX_CHARS = 120;

export type WatchEmit = (event: WatchEvent) => Promise<unknown>;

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
    const status = await git(repo, ['status', '--porcelain']);
    return {
      head,
      shortHead,
      branch,
      subject: subject.slice(0, SUBJECT_MAX_CHARS),
      dirtyFiles: status === '' ? 0 : status.split('\n').length,
    };
  } catch {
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
    state[repo] = { head: snapshot.head, branch: snapshot.branch, dirtyFiles: snapshot.dirtyFiles };
    if (previous === undefined) continue;

    const projectName = basename(repo);
    if (snapshot.head !== previous.head) {
      await emit({
        event: 'git-commit',
        eventId: `git:${repo}:${snapshot.head}`,
        projectName,
        detail: `${snapshot.shortHead} ${snapshot.subject}`,
      });
    }
    if (snapshot.branch !== previous.branch && snapshot.branch !== 'HEAD') {
      await emit({
        event: 'git-branch',
        eventId: `git:${repo}:branch:${snapshot.branch}:${snapshot.head}`,
        projectName,
        detail: `switched to ${snapshot.branch}`,
      });
    }
  }
  saveState(stateFile, state);
}

/** Last recorded state of every watched repository, for `omc event-watch status`. */
export function readGitStates(stateFile: string): Array<{ repo: string } & StoredGitState> {
  return Object.entries(loadState(stateFile)).map(([repo, state]) => ({ repo, ...state }));
}
