/**
 * Fork source: the repository a GitHub fork's new branches should start from.
 *
 * Independent of teleport. Callers decide what to do with a result.
 */

import { execFileSync } from 'child_process';
import { parseRemoteUrl } from '../../providers/index.js';

export interface ForkSource {
  /** The source repository as `owner/repo`. */
  target: string;
  /** Git remote name or URL used to fetch from the source. */
  remote: string;
}

export interface ForkBase {
  /** Branch name in the source repository. */
  base: string;
  /** Full commit ID the branch pointed to when it was fetched. */
  sha: string;
}

/** `{ unknown: true }` means the source could not be determined, for example because gh failed. */
export type ForkSourceResult = ForkSource | { unknown: true } | null;

const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// teleport gives each pull request's push remote this name. Fetches must not go through it.
const PULL_REQUEST_PUSH_REMOTE = /^omc-pr-\d+$/;

/** Git fails a fetch that needs a username or password instead of asking for it on the terminal. */
export function noPromptEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

/** The remote that already fetches from `target`, or null. Pull request push remotes are skipped. */
export function matchingGitHubRemote(target: string, remotes: string): string | null {
  for (const line of remotes.split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/);
    if (!match || PULL_REQUEST_PUSH_REMOTE.test(match[1])) continue;
    const [, name, url] = match;
    const parsed = parseRemoteUrl(url);
    if (parsed?.provider === 'github' && `${parsed.owner}/${parsed.repo}`.toLowerCase() === target.toLowerCase()) return name;
  }
  return null;
}

/** The address that fetches `target` when no remote does. It reuses origin's SSH transport, never its HTTPS credentials. */
export function githubRepositoryUrl(target: string, remotes: string): string {
  let prefix = 'https://github.com/';
  for (const line of remotes.split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/);
    if (!match || match[1] !== 'origin') continue;
    prefix = match[2].match(/^(?:git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)/i)?.[0] ?? prefix;
  }
  return `${prefix}${target}.git`;
}

/** Remote name or URL for fetching `target`, reusing an existing remote when one points at it. */
export function githubReviewRemote(target: string, remotes: string): string {
  return matchingGitHubRemote(target, remotes) ?? githubRepositoryUrl(target, remotes);
}

function gitRemotes(repoRoot: string): string {
  try {
    return String(execFileSync('git', ['remote', '-v'], { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true }));
  } catch {
    return '';
  }
}

function baseRemoteSetting(repoRoot: string): string {
  try {
    return String(execFileSync('git', ['config', '--get', 'omc.baseRemote'], { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true })).trim();
  } catch {
    return '';
  }
}

/** The GitHub repository behind the `upstream` remote, or null. */
function upstreamTarget(remotes: string): string | null {
  for (const line of remotes.split(/\r?\n/)) {
    const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/);
    if (!match || match[1] !== 'upstream') continue;
    const parsed = parseRemoteUrl(match[2]);
    if (parsed?.provider === 'github') return `${parsed.owner}/${parsed.repo}`;
  }
  return null;
}

/** Ask gh which repository the fork was made from. Errors and malformed output are unknown. */
function forkParent(owner: string, repo: string, remotes: string): ForkSourceResult {
  let raw: string;
  try {
    raw = String(execFileSync('gh', ['repo', 'view', `${owner}/${repo}`, '--json', 'isFork,parent'], {
      encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000, windowsHide: true,
    }));
  } catch {
    return { unknown: true };
  }

  let view: { isFork?: unknown; parent?: { name?: unknown; owner?: { login?: unknown } } | null } | null;
  try {
    view = JSON.parse(raw);
  } catch {
    return { unknown: true };
  }
  if (!view || typeof view.isFork !== 'boolean') return { unknown: true };
  if (!view.isFork) return null;

  const parentOwner = view.parent?.owner?.login;
  const parentName = view.parent?.name;
  if (typeof parentOwner !== 'string' || typeof parentName !== 'string' || !parentOwner || !parentName) {
    return { unknown: true };
  }
  const target = `${parentOwner}/${parentName}`;
  return { target, remote: githubReviewRemote(target, remotes) };
}

/**
 * Find the source of a GitHub repository `owner/repo`.
 * Returns null when there is none, or when origin is pinned with `git config omc.baseRemote origin`.
 */
export function resolveForkSource(repoRoot: string, owner: string, repo: string): ForkSourceResult {
  if (baseRemoteSetting(repoRoot) === 'origin') return null;

  const remotes = gitRemotes(repoRoot);
  const upstream = upstreamTarget(remotes);
  if (upstream && upstream.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    return { target: upstream, remote: 'upstream' };
  }
  return forkParent(owner, repo, remotes);
}

/**
 * Resolve the commit at the tip of a branch on a remote and fetch it.
 * Without `base`, the remote's default branch is used. Throws when the branch cannot be fetched.
 */
export function resolveBaseCommit(repoRoot: string, remote: string, base?: string): ForkBase {
  const options = { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true, timeout: 30000, env: noPromptEnv() } as const;

  let name = base;
  if (name === undefined) {
    const head = String(execFileSync('git', ['ls-remote', '--symref', '--', remote, 'HEAD'], options));
    const symref = head.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m);
    if (!symref) throw new Error(`HEAD of ${remote} does not name a branch`);
    name = symref[1];
  }

  // Git matches patterns by suffix, so compare the full name.
  const ref = `refs/heads/${name}`;
  const refs = String(execFileSync('git', ['ls-remote', '--refs', '--', remote, ref], options));
  const sha = refs.split(/\r?\n/).map(line => line.split('\t')).find(([, found]) => found === ref)?.[0];
  if (!sha || !SHA_PATTERN.test(sha)) throw new Error(`${ref} was not found on ${remote}`);

  execFileSync('git', ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', remote, sha], options);
  if (String(execFileSync('git', ['rev-parse', '--verify', `${sha}^{commit}`], options)).trim() !== sha) {
    throw new Error(`${ref} does not point to a commit`);
  }
  return { base: name, sha };
}
