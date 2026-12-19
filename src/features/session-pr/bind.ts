import { execFileSync } from 'node:child_process';
import {
  type PullRequestBinding,
  readPullRequestBindings,
  writePullRequestBindings,
} from './store.js';
import type { PrReference } from './refs.js';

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
 * Binds a pull request to a session. Re-binding an already bound number does not
 * call `gh` and does not change the file. A failed `gh` call writes nothing.
 */
export function bindPullRequest(options: BindPullRequestOptions): BindPullRequestResult {
  const { directory, sessionId, reference } = options;
  const gh = options.gh ?? runGh;
  const bindings = readPullRequestBindings(directory, sessionId);

  const existing = bindings.find((binding) => binding.number === reference.number);
  if (existing) return { status: 'already-bound', binding: existing };

  let raw: string;
  try {
    raw = gh(['pr', 'view', reference.target, '--json', 'number,url,state']);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(`Cannot resolve pull request #${reference.number} with gh: ${reason}`);
  }
  const resolved = parseResolvedPullRequest(raw, reference.number);
  const binding: PullRequestBinding = {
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
}

/** Removes a binding. Returns false when the session had no such binding. */
export function unbindPullRequest(options: UnbindPullRequestOptions): boolean {
  const bindings = readPullRequestBindings(options.directory, options.sessionId);
  const remaining = bindings.filter((binding) => binding.number !== options.number);
  if (remaining.length === bindings.length) return false;
  writePullRequestBindings(options.directory, options.sessionId, remaining);
  return true;
}
