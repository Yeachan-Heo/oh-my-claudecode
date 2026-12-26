import { execFileSync } from 'node:child_process';
import {
  type PullRequestBinding,
  readPullRequestBindings,
  writePullRequestBindings,
} from './store.js';
import { type PrReference, repositoryOf } from './refs.js';

/** Runs `gh` with the given arguments and returns stdout. Throws on a non-zero exit. */
export type GhRunner = (args: readonly string[]) => string;

export const runGh: GhRunner = (args) => execFileSync('gh', [...args], {
  encoding: 'utf-8',
  timeout: 30_000,
  maxBuffer: 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
});

export interface BindPullRequestOptions {
  directory: string;
  sessionId: string;
  reference: PrReference;
  gh?: GhRunner;
}

export type BindStatus = 'bound' | 'already-bound';

export interface BindPullRequestResult {
  status: BindStatus;
  binding: PullRequestBinding;
}

interface ResolvedPullRequest {
  number: number;
  url: string;
  state: string;
}

/** Validates the `gh pr view --json number,url,state` answer against the requested number. */
function parseResolvedPullRequest(raw: string, expectedNumber: number): ResolvedPullRequest {
  const data = JSON.parse(raw) as Partial<ResolvedPullRequest>;
  if (data.number !== expectedNumber) {
    throw new Error(`gh answered for pull request #${String(data.number)}, expected #${expectedNumber}`);
  }
  if (typeof data.url !== 'string' || typeof data.state !== 'string' || data.state === '') {
    throw new Error('gh answer lacks url or state');
  }
  const url = new URL(data.url);
  if (url.protocol !== 'https:') {
    throw new Error('gh answer url is not https');
  }
  return { number: expectedNumber, url: url.href, state: data.state };
}

/**
 * Binds a pull request to a session. gh resolves the reference on every call: a bare number names a pull request only
 * inside a repository, so the repository has to come from gh before the binding can be matched. A pull request that is
 * already bound is returned as such and the file does not change. A failed `gh` call writes nothing.
 */
export function bindPullRequest(options: BindPullRequestOptions): BindPullRequestResult {
  const { directory, sessionId, reference } = options;
  const gh = options.gh ?? runGh;

  let raw: string;
  try {
    raw = gh(['pr', 'view', reference.target, '--json', 'number,url,state']);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(`Cannot resolve pull request #${reference.number} with gh: ${reason}`);
  }
  const resolved = parseResolvedPullRequest(raw, reference.number);
  const repository = repositoryOf(resolved.url);
  const bindings = readPullRequestBindings(directory, sessionId);

  const existing = bindings.find((binding) => binding.repository === repository && binding.number === resolved.number);
  if (existing) return { status: 'already-bound', binding: existing };

  const binding: PullRequestBinding = {
    repository,
    number: resolved.number,
    url: resolved.url,
    state: resolved.state,
    boundAt: new Date().toISOString(),
  };
  writePullRequestBindings(directory, sessionId, [...bindings, binding]);
  return { status: 'bound', binding };
}

export interface UnbindPullRequestOptions {
  directory: string;
  sessionId: string;
  number: number;
  /** `host/owner/repo` of the binding. Needed when the number is bound in more than one repository. */
  repository?: string;
}

/**
 * Removes a binding. Returns false when the session had no such binding. A bare number that is bound in more than one
 * repository matches all of them, so it is refused and nothing is removed.
 */
export function unbindPullRequest(options: UnbindPullRequestOptions): boolean {
  const bindings = readPullRequestBindings(options.directory, options.sessionId);
  const matching = bindings.filter((binding) => binding.number === options.number
    && (options.repository === undefined || binding.repository === options.repository));
  if (matching.length > 1) {
    throw new Error(`Pull request #${options.number} is bound in ${matching.length} repositories; name it by its URL`);
  }
  if (matching.length === 0) return false;
  writePullRequestBindings(options.directory, options.sessionId, bindings.filter((binding) => binding !== matching[0]));
  return true;
}
