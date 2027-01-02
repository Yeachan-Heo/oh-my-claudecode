/**
 * Teleport Command - Quick worktree creation for development
 *
 * Creates a git worktree for working on issues/PRs/features in isolation.
 * Default worktree location: ~/Workspace/omc-worktrees/
 */

import chalk from 'chalk';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync } from 'fs';
import { homedir } from 'os';
import { join, basename, isAbsolute, relative } from 'path';
import { loadConfig } from '../../config/loader.js';
import { parseRemoteUrl, getProvider } from '../../providers/index.js';
import type { ProviderName, GitProvider, PRInfo } from '../../providers/types.js';
import { validateWorktreeRemovalTarget } from '../../lib/worktree-cleanup-safety.js';
import { githubRepositoryUrl, githubReviewRemote, matchingGitHubRemote, noPromptEnv, resolveBaseCommit, resolveForkSource } from './fork-source.js';
import type { ForkBase, ForkSource, ForkSourceResult } from './fork-source.js';
import {
  preserveDirtyWorktree,
  preserveMaxBytesFromEnv,
  preserveModeFromEnv,
} from '../../../scripts/lib/preserve-worktree.mjs';
import { recordWorktreeRef, workRefsOn } from '../../../scripts/lib/work-refs.mjs';

export interface TeleportOptions {
  worktree?: boolean;
  worktreePath?: string;
  base?: string;
  noCd?: boolean;
  json?: boolean;
  /** The directory the repository is read from. The process directory when absent. */
  cwd?: string;
}

export interface TeleportResult {
  success: boolean;
  worktreePath?: string;
  branch?: string;
  error?: string;
  /** GitHub origins only: the branch the worktree started from. null for a PR checkout or a reused branch. */
  base?: string | null;
  /** GitHub origins only: the repository that branch came from. null for a PR checkout or a reused branch. */
  baseRepository?: string | null;
  /** GitHub origins only: notes that do not stop the command. */
  warnings?: string[];
  /** GitHub pull requests only: where `git push` from this worktree goes. null when it is not set. */
  pushTarget?: PushTarget | null;
}

/** A GitHub repository and the branch in it that `git push` from a pull request's worktree sends to. */
export interface PushTarget {
  repository: string;
  branch: string;
}

// Default worktree root directory
const DEFAULT_WORKTREE_ROOT = join(homedir(), 'Workspace', 'omc-worktrees');
const PACKAGE_JSON_NAME = 'package.json';
const PACKAGE_MANAGER_LOCKFILES = {
  pnpm: 'pnpm-lock.yaml',
  yarn: 'yarn.lock',
  npm: 'package-lock.json',
} as const;

type SupportedPackageManager = keyof typeof PACKAGE_MANAGER_LOCKFILES;

function readPackageJsonText(directory: string): string | null {
  try {
    return readFileSync(join(directory, PACKAGE_JSON_NAME), 'utf-8');
  } catch {
    return null;
  }
}

function detectPackageManager(parentRepoRoot: string, worktreePath: string): SupportedPackageManager {
  for (const [manager, lockfile] of Object.entries(PACKAGE_MANAGER_LOCKFILES) as [SupportedPackageManager, string][]) {
    if (existsSync(join(worktreePath, lockfile)) || existsSync(join(parentRepoRoot, lockfile))) {
      return manager;
    }
  }

  for (const directory of [worktreePath, parentRepoRoot]) {
    const packageJsonText = readPackageJsonText(directory);
    if (!packageJsonText) continue;
    try {
      const parsed = JSON.parse(packageJsonText) as { packageManager?: string };
      const packageManager = parsed.packageManager?.split('@')[0];
      if (packageManager === 'pnpm' || packageManager === 'yarn' || packageManager === 'npm') {
        return packageManager;
      }
    } catch {
      // Ignore and fall back to npm.
    }
  }

  return 'npm';
}

function symlinkNodeModules(parentRepoRoot: string, worktreePath: string): boolean {
  const sourceNodeModules = join(parentRepoRoot, 'node_modules');
  const targetNodeModules = join(worktreePath, 'node_modules');

  if (!existsSync(sourceNodeModules) || existsSync(targetNodeModules)) {
    return false;
  }

  symlinkSync(sourceNodeModules, targetNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
  return true;
}

function installDependencies(worktreePath: string, packageManager: SupportedPackageManager): void {
  const argsByManager: Record<SupportedPackageManager, string[]> = {
    npm: ['install'],
    pnpm: ['install'],
    yarn: ['install'],
  };

  execFileSync(packageManager, argsByManager[packageManager], {
    cwd: worktreePath,
    stdio: 'inherit',
  });
}

function warnTeleportDependencyFallback(message: string, json: boolean | undefined): void {
  if (json) return;
  console.warn(chalk.yellow(message));
}

function bootstrapTeleportDependencies(
  parentRepoRoot: string,
  worktreePath: string,
  options: { json?: boolean; symlinkNodeModules: boolean }
): { mode: 'none' } | { mode: 'symlink' | 'install'; packageManager: SupportedPackageManager } {
  const worktreePackageJson = readPackageJsonText(worktreePath);

  // No package.json at the worktree root (for example a Python, Go or Rust repository):
  // there is nothing to install or link. One that exists but cannot be read still installs.
  if (worktreePackageJson === null && !existsSync(join(worktreePath, PACKAGE_JSON_NAME))) {
    return { mode: 'none' };
  }

  const packageManager = detectPackageManager(parentRepoRoot, worktreePath);

  if (!options.symlinkNodeModules) {
    installDependencies(worktreePath, packageManager);
    return { mode: 'install', packageManager };
  }

  const parentPackageJson = readPackageJsonText(parentRepoRoot);

  if (!parentPackageJson || !worktreePackageJson) {
    warnTeleportDependencyFallback(
      'Warning: could not read package.json for teleport dependency reuse; running full install instead.',
      options.json,
    );
    installDependencies(worktreePath, packageManager);
    return { mode: 'install', packageManager };
  }

  if (parentPackageJson !== worktreePackageJson) {
    warnTeleportDependencyFallback(
      'Warning: worktree package.json differs from parent repo; running full install instead of symlinking node_modules.',
      options.json,
    );
    installDependencies(worktreePath, packageManager);
    return { mode: 'install', packageManager };
  }

  if (symlinkNodeModules(parentRepoRoot, worktreePath)) {
    return { mode: 'symlink', packageManager };
  }

  warnTeleportDependencyFallback(
    'Warning: parent node_modules is unavailable for teleport symlink reuse; running full install instead.',
    options.json,
  );
  installDependencies(worktreePath, packageManager);
  return { mode: 'install', packageManager };
}

/**
 * Parse a reference string into components
 * Supports: omc#123, owner/repo#123, #123, URLs, feature names
 */
function parseRef(ref: string): {
  type: 'issue' | 'pr' | 'feature';
  owner?: string;
  repo?: string;
  number?: number;
  name?: string;
  provider?: ProviderName;
} {
  // GitHub PR URL: github.com/owner/repo/pull/N
  // Provider URLs may carry a trailing slash, a sub-page (/files, /diffs), or a .diff/.patch suffix.
  const ghPrUrlMatch = ref.match(/^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\.(?:diff|patch))?(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (ghPrUrlMatch) {
    return {
      type: 'pr',
      owner: ghPrUrlMatch[1],
      repo: ghPrUrlMatch[2],
      number: parseInt(ghPrUrlMatch[3], 10),
      provider: 'github',
    };
  }

  // GitHub Issue URL: github.com/owner/repo/issues/N
  const ghIssueUrlMatch = ref.match(/^https?:\/\/[^/]*github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (ghIssueUrlMatch) {
    return {
      type: 'issue',
      owner: ghIssueUrlMatch[1],
      repo: ghIssueUrlMatch[2],
      number: parseInt(ghIssueUrlMatch[3], 10),
      provider: 'github',
    };
  }

  // GitLab MR URL: gitlab.*/namespace/-/merge_requests/N (supports nested groups and self-hosted)
  const glMrUrlMatch = ref.match(/^https?:\/\/[^/]*gitlab[^/]*\/(.+)\/-\/merge_requests\/(\d+)(?:\.(?:diff|patch))?(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (glMrUrlMatch) {
    const namespaceParts = glMrUrlMatch[1].split('/');
    const repo = namespaceParts.pop()!;
    const owner = namespaceParts.join('/');
    return {
      type: 'pr',
      owner,
      repo,
      number: parseInt(glMrUrlMatch[2], 10),
      provider: 'gitlab',
    };
  }

  // GitLab Issue URL: gitlab.*/namespace/-/issues/N (supports nested groups and self-hosted)
  const glIssueUrlMatch = ref.match(/^https?:\/\/[^/]*gitlab[^/]*\/(.+)\/-\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (glIssueUrlMatch) {
    const namespaceParts = glIssueUrlMatch[1].split('/');
    const repo = namespaceParts.pop()!;
    const owner = namespaceParts.join('/');
    return {
      type: 'issue',
      owner,
      repo,
      number: parseInt(glIssueUrlMatch[2], 10),
      provider: 'gitlab',
    };
  }

  // Bitbucket PR URL: bitbucket.org/workspace/repo/pull-requests/N
  const bbPrUrlMatch = ref.match(/^https?:\/\/[^/]*bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (bbPrUrlMatch) {
    return {
      type: 'pr',
      owner: bbPrUrlMatch[1],
      repo: bbPrUrlMatch[2],
      number: parseInt(bbPrUrlMatch[3], 10),
      provider: 'bitbucket',
    };
  }

  // Bitbucket Issue URL: bitbucket.org/workspace/repo/issues/N
  const bbIssueUrlMatch = ref.match(/^https?:\/\/[^/]*bitbucket\.org\/([^/]+)\/([^/]+)\/issues\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (bbIssueUrlMatch) {
    return {
      type: 'issue',
      owner: bbIssueUrlMatch[1],
      repo: bbIssueUrlMatch[2],
      number: parseInt(bbIssueUrlMatch[3], 10),
      provider: 'bitbucket',
    };
  }

  // Azure DevOps PR URL: dev.azure.com/org/project/_git/repo/pullrequest/N
  const azPrUrlMatch = ref.match(/^https?:\/\/[^/]*dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)(?:\/[^?#]*)?(?:[?#].*)?$/);
  if (azPrUrlMatch) {
    return {
      type: 'pr',
      owner: `${azPrUrlMatch[1]}/${azPrUrlMatch[2]}`,
      repo: azPrUrlMatch[3],
      number: parseInt(azPrUrlMatch[4], 10),
      provider: 'azure-devops',
    };
  }

  // Azure DevOps legacy: https://{org}.visualstudio.com/{project}/_git/{repo}/pullrequest/{id}
  const azureLegacyPrMatch = ref.match(
    /^https?:\/\/([^.]+)\.visualstudio\.com\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)/i
  );
  if (azureLegacyPrMatch) {
    return {
      type: 'pr',
      provider: 'azure-devops',
      owner: `${azureLegacyPrMatch[1]}/${azureLegacyPrMatch[2]}`,
      repo: azureLegacyPrMatch[3],
      number: parseInt(azureLegacyPrMatch[4], 10),
    };
  }

  // owner/repo!123 format (GitLab MR shorthand, supports nested groups)
  const gitlabShorthand = ref.match(/^(.+?)\/([^!/]+)!(\d+)$/);
  if (gitlabShorthand) {
    return {
      type: 'pr',
      owner: gitlabShorthand[1],
      repo: gitlabShorthand[2],
      number: parseInt(gitlabShorthand[3], 10),
      provider: 'gitlab',
    };
  }

  // owner/repo#123 format (provider-agnostic, supports nested groups)
  const fullRefMatch = ref.match(/^(.+)\/([^/#]+)#(\d+)$/);
  if (fullRefMatch) {
    return {
      type: 'issue', // Will be refined by provider CLI
      owner: fullRefMatch[1],
      repo: fullRefMatch[2],
      number: parseInt(fullRefMatch[3], 10),
    };
  }

  // alias#123 format (e.g., omc#123)
  const aliasMatch = ref.match(/^([a-zA-Z][a-zA-Z0-9_-]*)#(\d+)$/);
  if (aliasMatch) {
    return {
      type: 'issue',
      name: aliasMatch[1], // Alias to resolve
      number: parseInt(aliasMatch[2], 10),
    };
  }

  // #123 format (current repo)
  const numberMatch = ref.match(/^#?(\d+)$/);
  if (numberMatch) {
    return {
      type: 'issue',
      number: parseInt(numberMatch[1], 10),
    };
  }

  // Feature name (anything else)
  return {
    type: 'feature',
    name: ref,
  };
}

/**
 * Sanitize a string for use in branch/directory names
 */
function sanitize(str: string, maxLen: number = 30): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
}

/**
 * Get current git repo info
 */
function getCurrentRepo(cwd?: string): { owner: string; repo: string; root: string; provider: ProviderName } | null {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    }).trim();
    const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    }).trim();
    const parsed = parseRemoteUrl(remoteUrl);
    if (parsed) {
      return { owner: parsed.owner, repo: parsed.repo, root, provider: parsed.provider };
    }
  } catch {
    // Not in a git repo or no origin
  }
  return null;
}

/**
 * Fetch issue/PR info via provider abstraction
 */
async function fetchProviderInfo(
  type: 'issue' | 'pr',
  number: number,
  provider: GitProvider,
  owner?: string,
  repo?: string
): Promise<{ title: string; branch?: string; head?: PRInfo['head'] } | null> {
  if (type === 'pr') {
    const pr = await provider.viewPR(number, owner, repo);
    return pr ? { title: pr.title, branch: pr.headBranch, head: pr.head } : null;
  }
  const issue = await provider.viewIssue(number, owner, repo);
  return issue ? { title: issue.title } : null;
}

interface GitHubReview {
  target: string;
  isOrigin: boolean;
  number: number;
  /** The pull request's source repository as GitHub reports it. */
  head?: PRInfo['head'];
  /** The pull request's branch name in its source repository. */
  headBranch: string;
}

function isForkSource(lookup: ForkSourceResult | undefined): lookup is ForkSource {
  return !!lookup && 'target' in lookup;
}

function branchExists(repoRoot: string, branchName: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`], {
      cwd: repoRoot,
      stdio: 'pipe',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function reusedBranchWarning(branchName: string): string {
  return `Branch ${branchName} already exists and was reused; it may start from an older base.`;
}

/** Git's reason for a failed fetch: its first `fatal:` or `error:` line, else the first line of the error. */
function fetchFailureReason(err: unknown): string {
  if (err instanceof Error && 'code' in err && err.code === 'ETIMEDOUT') return 'git did not finish in time';
  const text = err instanceof Error ? err.message : String(err);
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('Command failed'));
  const reason = lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? 'git failed';
  return reason.replace(/\.$/, '');
}

/** Commits on origin's copy of the source base that the fork source does not have. */
function commitsOnlyOnOrigin(repoRoot: string, source: ForkSource & ForkBase): number {
  const ref = `refs/remotes/origin/${source.base}`;
  const options = { cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe', windowsHide: true } as const;
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', ref], options);
  } catch {
    return 0; // origin's copy was never fetched here, so there is nothing to compare
  }
  return Number(String(execFileSync('git', ['rev-list', '--count', `${source.sha}..${ref}`], options)).trim());
}

/**
 * Create a git worktree. A fork source starts the new branch at the exact commit fetched from it.
 */
function createWorktree(
  repoRoot: string,
  worktreePath: string,
  branchName: string,
  baseBranch: string,
  review?: GitHubReview,
  source?: ForkSource & ForkBase
): { success: boolean; error?: string; warnings?: string[] } {
  try {
    // Ensure worktree parent directory exists
    const parentDir = join(worktreePath, '..');
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true });
    }

    // Check if worktree already exists
    if (existsSync(worktreePath)) {
      return { success: false, error: `Worktree already exists at ${worktreePath}` };
    }

    if (review) {
      const gitOptions = { cwd: repoRoot, stdio: 'pipe', encoding: 'utf-8', windowsHide: true } as const;
      const remoteOptions = { ...gitOptions, timeout: 30000, env: noPromptEnv() };
      const remote = review.isOrigin ? 'origin'
        : githubReviewRemote(review.target, execFileSync('git', ['remote', '-v'], gitOptions));
      const ref = `refs/pull/${review.number}/head`;
      // Git can also match a branch ending in the requested ref name.
      const refs = execFileSync('git', ['ls-remote', '--refs', '--', remote, ref], remoteOptions);
      const head = refs.split(/\r?\n/).map(line => line.split('\t')).find(([, name]) => name === ref)?.[0];
      if (!head || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) {
        throw new Error(`Could not resolve ${ref} to a full commit ID`);
      }

      execFileSync('git', [
        'fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', remote, head,
      ], remoteOptions);
      if (execFileSync('git', ['rev-parse', '--verify', `${head}^{commit}`], gitOptions).trim() !== head) {
        throw new Error(`${ref} does not point to a commit`);
      }

      // -b refuses an existing branch, even when it could be fast-forwarded.
      execFileSync('git', ['worktree', 'add', '-b', branchName, '--', worktreePath, head], gitOptions);
      const actual = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--verify', 'HEAD'], gitOptions).trim();
      if (actual !== head) {
        throw new Error(`Expected worktree HEAD ${head}, got ${actual}`);
      }
      return { success: true };
    }

    const repoOptions = { cwd: repoRoot, stdio: 'pipe', windowsHide: true } as const;

    if (source) {
      const notes: string[] = [];
      const ahead = commitsOnlyOnOrigin(repoRoot, source);
      if (ahead > 0) {
        notes.push(
          `origin/${source.base} has ${ahead} commits that ${source.target} does not. To start from it, use --base origin/${source.base}, or run git config omc.baseRemote origin to keep it for this project.`,
        );
      }
      // -b refuses an existing branch; teleportCommand passes a source only for a branch that does not exist yet.
      execFileSync('git', [
        'worktree', 'add', '--no-track', '-b', branchName, '--', worktreePath, source.sha,
      ], repoOptions);
      return { success: true, warnings: notes };
    }

    const warnings: string[] = [];
    if (branchExists(repoRoot, branchName)) {
      // An existing branch is reused as it is, so origin is not fetched for it.
      warnings.push(reusedBranchWarning(branchName));
    } else {
      // Fetch latest from origin and create the branch from its base
      execFileSync('git', ['fetch', 'origin', baseBranch], { ...repoOptions, env: noPromptEnv() });
      try {
        execFileSync('git', ['branch', branchName, `origin/${baseBranch}`], repoOptions);
      } catch {
        // Without the branch, the worktree add below reports the missing base.
      }
    }

    // Create the worktree
    execFileSync('git', ['worktree', 'add', worktreePath, branchName], repoOptions);

    return { success: true, warnings };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error = review ? `Could not check out GitHub PR #${review.number} from ${review.target}: ${message}` : message;
    return { success: false, error };
  }
}

// Keeps owner/repo names safe for a gh API path and a remote URL.
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The value of a git config key, or null when the key is not set. */
function gitConfigValue(repoRoot: string, key: string): string | null {
  try {
    return execFileSync('git', ['config', '--get', key], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();
  } catch {
    return null; // git config --get exits 1 when the key is not set
  }
}

/** Every value of a multi-valued git config key, in file order. No values when the key is not set. */
function gitConfigValues(repoRoot: string, key: string): string[] {
  try {
    return execFileSync('git', ['config', '--get-all', key], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).split('\n').filter(value => value !== '');
  } catch {
    return []; // git config --get-all exits 1 when the key is not set
  }
}

/** Whether git resolves `address` to a GitHub repository named `target`. insteadOf applies; nothing is fetched. */
function namesTarget(repoRoot: string, address: string, target: string): boolean {
  let resolved: string;
  try {
    resolved = execFileSync('git', ['ls-remote', '--get-url', '--', address], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch {
    return false;
  }
  return namesGitHubRepository(withoutCredentials(resolved.trim()), target);
}

/** Where a push to a GitHub repository goes: an address, or the name of a remote whose pushurl does not name it. */
type PushAddress = { address: string } | { badPushUrlRemote: string };

/**
 * The address of a GitHub repository. A remote that already fetches from it gives an address read from its
 * config, so the result is an address and never a remote name. git push goes only to the pushurl values when there
 * are any, so the url values are not tried then, and a pushurl that does not name the repository leaves no target.
 * Each raw address is kept as written, so insteadOf still applies to the new remote.
 */
function githubRemoteUrl(repoRoot: string, target: string): PushAddress {
  const remotes = execFileSync('git', ['remote', '-v'], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
  const remote = matchingGitHubRemote(target, remotes);
  if (remote === null) return { address: githubRepositoryUrl(target, remotes) };

  const pushUrls = gitConfigValues(repoRoot, `remote.${remote}.pushurl`);
  const addresses = pushUrls.length > 0 ? pushUrls : gitConfigValues(repoRoot, `remote.${remote}.url`);
  const address = addresses.find(value => namesTarget(repoRoot, value, target));
  if (address !== undefined) return { address };
  if (pushUrls.length > 0) return { badPushUrlRemote: remote };
  return { address: githubRepositoryUrl(target, remotes) };
}

/** Whether an address names the GitHub repository `target`. */
function namesGitHubRepository(address: string, target: string): boolean {
  const parsed = parseRemoteUrl(address);
  return parsed?.provider === 'github' && `${parsed.owner}/${parsed.repo}`.toLowerCase() === target.toLowerCase();
}

/** The address without the user name and password of an http(s) or ssh URL. Credentials stay with the credential helper. */
function withoutCredentials(address: string): string {
  return address.replace(/^(https?:\/\/)[^/]*@/i, '$1').replace(/^(ssh:\/\/[^/:@]+):[^/@]*@/i, '$1@');
}

/** Whether gh reports that the account can push to a repository. null when gh cannot say. */
function canPushTo(repository: string): boolean | null {
  try {
    const answer = execFileSync('gh', ['api', `repos/${repository}`, '--jq', '.permissions.push'], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      windowsHide: true,
    });
    return answer.trim() === 'true';
  } catch {
    return null;
  }
}

/**
 * Point `git push` in a pull request's worktree at the repository that takes its fixes. Pushes nothing.
 * A refusal is a warning that leaves no push target. It never fails the checkout.
 */
function configurePrPush(request: {
  repoRoot: string;
  branch: string;
  number: number;
  target: string;
  headBranch: string;
  head: PRInfo['head'];
}): { pushTarget: PushTarget | null; warnings: string[] } {
  const { repoRoot, branch, number, target, headBranch, head } = request;
  const refused = (warning: string) => ({ pushTarget: null, warnings: [warning] });
  if (!head) return { pushTarget: null, warnings: [] };

  // Without crossRepository the pull request's branch lives in the target repository.
  const repository = head.crossRepository ? head.repository : target;
  if (!repository) return refused('You cannot push to this pull request: its source repository is gone.');

  const sourceAccess = canPushTo(repository);
  if (sourceAccess === null) return refused(`Could not check push access to ${repository}. No push target was set.`);
  if (!sourceAccess) {
    if (head.crossRepository && !head.maintainerCanModify) {
      return refused('You cannot push to this pull request: the author did not allow edits by maintainers.');
    }
    // Without an author fork the branch is in the target repository, so its access is the one that counts.
    const targetAccess = head.crossRepository ? canPushTo(target) : sourceAccess;
    if (targetAccess === null) return refused(`Could not check push access to ${target}. No push target was set.`);
    if (!targetAccess) {
      return refused(`You cannot push to this pull request: your GitHub account has no write access to ${target}.`);
    }
  }

  const remote = `omc-pr-${number}`;
  try {
    execFileSync('git', ['check-ref-format', `refs/heads/${headBranch}`], { cwd: repoRoot, stdio: 'pipe', windowsHide: true });
    if (!REPOSITORY_PATTERN.test(repository)) throw new Error(`${repository} is not a repository name`);

    const pushAddress = githubRemoteUrl(repoRoot, repository);
    if ('badPushUrlRemote' in pushAddress) {
      return refused(`Remote ${pushAddress.badPushUrlRemote} has a pushurl that does not point to ${repository}. No push target was set.`);
    }
    const url = withoutCredentials(pushAddress.address);
    const existing = gitConfigValue(repoRoot, `remote.${remote}.url`);
    if (existing !== null && existing !== url) {
      return refused(`Remote ${remote} already points to another address. It was not changed, and no push target was set.`);
    }

    // The push refspec names the local branch it sends from. Another branch that still exists keeps its target.
    const previousPush = gitConfigValue(repoRoot, `remote.${remote}.push`);
    const previousBranch = previousPush?.split(':')[0].replace(/^\+?(refs\/heads\/)?/, '');
    if (previousBranch !== undefined && previousBranch !== branch && branchExists(repoRoot, previousBranch)) {
      return refused(`Remote ${remote} already pushes from branch ${previousBranch}, which still exists. It was not changed, and no push target was set.`);
    }

    const options = { cwd: repoRoot, stdio: 'pipe', windowsHide: true } as const;
    execFileSync('git', ['config', `remote.${remote}.url`, url], options);
    execFileSync('git', ['config', `remote.${remote}.push`, `refs/heads/${branch}:refs/heads/${headBranch}`], options);
    execFileSync('git', ['config', `branch.${branch}.pushRemote`, remote], options);
  } catch {
    // git's error text names the command and so the address it was given, so none of it is reported.
    return refused(`Could not set the push target for PR #${number}. No push target was set.`);
  }
  return { pushTarget: { repository, branch: headBranch }, warnings: [] };
}

/**
 * Main teleport command
 */
export async function teleportCommand(
  ref: string,
  options: TeleportOptions
): Promise<TeleportResult> {
  const parsed = parseRef(ref);
  // `--base origin/<branch>` names origin's branch and skips the fork source search.
  const originBase = options.base?.startsWith('origin/') ? options.base.slice('origin/'.length) : undefined;
  const requestedBase = originBase ?? options.base;
  const worktreeRoot = options.worktreePath || DEFAULT_WORKTREE_ROOT;

  // Get current repo info
  const currentRepo = getCurrentRepo(options.cwd);
  if (!currentRepo) {
    const error = 'Not in a git repository. Run this command from within a git repo.';
    if (!options.json) {
      console.error(chalk.red(error));
    }
    return { success: false, error };
  }

  const { owner, repo, root: repoRoot } = currentRepo;
  const repoName = basename(repoRoot);
  const config = loadConfig();
  const shouldSymlinkNodeModules = config.teleport?.symlinkNodeModules ?? true;
  // Use provider from parsed ref if available, otherwise fall back to current repo
  const effectiveProviderName = parsed.provider || currentRepo.provider;
  const provider = getProvider(effectiveProviderName);

  // Looked up at most once, and only for a GitHub origin that is not pinned to origin.
  let forkSource: ForkSourceResult | undefined;
  const lookupForkSource = (): ForkSourceResult => {
    if (forkSource === undefined) {
      forkSource = currentRepo.provider === 'github' && originBase === undefined
        ? resolveForkSource(repoRoot, owner, repo)
        : null;
    }
    return forkSource;
  };

  let branchName: string;
  let worktreeDirName: string;
  let title: string | undefined;
  let review: GitHubReview | undefined;
  let isPR = false;
  const warnings: string[] = [];

  if (parsed.type === 'feature') {
    // Feature branch
    const safeName = sanitize(parsed.name || 'feature');
    branchName = `feat/${safeName}`;
    worktreeDirName = `feat/${repoName}-${safeName}`;
    title = parsed.name;

    if (!options.json) {
      console.log(chalk.blue(`Creating feature worktree: ${parsed.name}`));
    }
  } else {
    // Issue or PR
    const resolvedOwner = parsed.owner || owner;
    const resolvedRepo = parsed.repo || repo;

    if (!parsed.number) {
      const error = 'Could not parse issue/PR number from reference';
      if (!options.json) {
        console.error(chalk.red(error));
      }
      return { success: false, error };
    }

    if (!provider) {
      const error = `Could not fetch info for #${parsed.number}. Could not detect git provider.`;
      if (!options.json) {
        console.error(chalk.red(error));
      }
      return { success: false, error };
    }

    // GitLab issues and MRs have independent numbers. Only explicit GitLab refs select a type.
    const explicitType = parsed.provider === 'gitlab' ? parsed.type : undefined;
    const number = parsed.number;
    const fetchAt = async (lookupOwner: string, lookupRepo: string) => {
      const prInfo = explicitType === 'issue'
        ? null
        : await fetchProviderInfo('pr', number, provider, lookupOwner, lookupRepo);
      const issueInfo = !prInfo && explicitType !== 'pr'
        ? await fetchProviderInfo('issue', number, provider, lookupOwner, lookupRepo)
        : null;
      return { prInfo, issueInfo };
    };

    let located = { owner: resolvedOwner, repo: resolvedRepo };
    let { prInfo, issueInfo } = await fetchAt(located.owner, located.repo);
    // A bare number missing from origin may name an item in the fork source.
    if (!prInfo && !issueInfo && !parsed.owner) {
      const source = lookupForkSource();
      if (isForkSource(source)) {
        const [sourceOwner, sourceRepo] = source.target.split('/');
        located = { owner: sourceOwner, repo: sourceRepo };
        ({ prInfo, issueInfo } = await fetchAt(located.owner, located.repo));
      }
    }

    const info = prInfo || issueInfo;
    isPR = !!prInfo;

    if (!info) {
      const cli = provider.getRequiredCLI();
      const error = `Could not fetch info for #${parsed.number} in ${located.owner}/${located.repo} from ${provider.displayName}. ${cli ? `Make sure ${cli} CLI is installed and authenticated.` : 'Check your authentication credentials and network connection.'}`;
      if (!options.json) {
        console.error(chalk.red(error));
      }
      return { success: false, error };
    }

    title = info.title;
    const slug = sanitize(title, 20);

    if (isPR) {
      // For PRs, use the PR's branch. A branch whose name is already taken locally gets a PR-specific name, for a fork
      // and for the target repository alike: `git worktree add -b` refuses an existing name either way.
      const headBranch = info.branch || `pr-${parsed.number}-review`;
      branchName = headBranch;
      if (branchExists(repoRoot, headBranch)) {
        branchName = `pr-${parsed.number}-${sanitize(headBranch)}`;
      }
      worktreeDirName = `pr/${repoName}-${parsed.number}`;

      if (!options.json) {
        console.log(chalk.blue(`Creating PR review worktree: #${parsed.number} - ${title}`));
      }

      if (effectiveProviderName === 'github') {
        const target = `${located.owner}/${located.repo}`;
        const isOrigin = currentRepo.provider === 'github' && target.toLowerCase() === `${owner}/${repo}`.toLowerCase();
        review = { target, isOrigin, number: parsed.number, head: info.head, headBranch };
      } else if (provider.prRefspec) {
        try {
          const refspec = provider.prRefspec
            .replace('{number}', String(parsed.number))
            .replace('{branch}', branchName);
          execFileSync(
            'git', ['fetch', 'origin', refspec],
            { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, windowsHide: true, env: noPromptEnv() },
          );
        } catch {
          // Branch might already exist
        }
      } else if (info.branch) {
        // For providers without prRefspec (Bitbucket, Azure, Gitea),
        // fetch the PR's head branch from origin
        try {
          execFileSync(
            'git', ['fetch', 'origin', `${info.branch}:${branchName}`],
            { cwd: repoRoot, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000, windowsHide: true, env: noPromptEnv() },
          );
        } catch {
          // Branch might already exist locally
        }
      }
    } else {
      // For issues, create a fix branch
      branchName = `fix/${parsed.number}-${slug}`;
      worktreeDirName = `issue/${repoName}-${parsed.number}`;

      if (!options.json) {
        console.log(chalk.blue(`Creating issue fix worktree: #${parsed.number} - ${title}`));
      }
    }
  }

  // Determine full worktree path
  const worktreePath = join(worktreeRoot, worktreeDirName);

  if (!options.json) {
    console.log(chalk.gray(`  Branch: ${branchName}`));
    console.log(chalk.gray(`  Path: ${worktreePath}`));
  }

  // Issues and features start from the fork source's default branch when there is one. An existing branch is reused as
  // it is, so its base is neither looked up nor reported, and an unreachable source cannot block it.
  const reusesBranch = !isPR && branchExists(repoRoot, branchName);
  let base = requestedBase || 'main';
  let forkStart: (ForkSource & ForkBase) | undefined;
  if (!isPR && !reusesBranch && currentRepo.provider === 'github') {
    const source = lookupForkSource();
    if (isForkSource(source)) {
      try {
        forkStart = { ...source, ...resolveBaseCommit(repoRoot, source.remote, requestedBase) };
      } catch (err) {
        const reason = fetchFailureReason(err);
        const error = `Could not fetch ${requestedBase || 'the default branch'} from ${source.target}: ${reason}. No worktree was created. To start from origin instead, use --base origin/${requestedBase || '<branch>'}, or run git config omc.baseRemote origin to keep it for this project.`;
        if (!options.json) {
          console.error(chalk.red(error));
        }
        return { success: false, error };
      }
      base = forkStart.base;
      if (!options.json) {
        console.log(chalk.gray(`Fork detected: starting from ${forkStart.target} ${forkStart.base} (${forkStart.sha.slice(0, 7)}).`));
      }
    } else if (source) {
      warnings.push(`Could not check whether ${owner}/${repo} is a fork (gh failed). Starting from origin/${base}.`);
    }
  }

  // Create the worktree
  const result = createWorktree(repoRoot, worktreePath, branchName, base, review, forkStart);

  if (!result.success) {
    if (!options.json) {
      console.error(chalk.red(`Failed to create worktree: ${result.error}`));
    }
    return { success: false, error: result.error };
  }

  warnings.push(...(result.warnings ?? []));
  // A pull request's pushes go where its fixes belong. A refusal is only a warning; the worktree stays.
  const prPush = review
    ? configurePrPush({
      repoRoot,
      branch: branchName,
      number: review.number,
      target: review.target,
      headBranch: review.headBranch,
      head: review.head,
    })
    : undefined;
  warnings.push(...(prPush?.warnings ?? []));
  if (!options.json) {
    for (const warning of warnings) {
      console.warn(chalk.yellow(warning));
    }
  }

  try {
    bootstrapTeleportDependencies(repoRoot, worktreePath, {
      json: options.json,
      symlinkNodeModules: shouldSymlinkNodeModules,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!options.json) {
      console.error(chalk.red(`Failed to bootstrap worktree dependencies: ${message}`));
    }
    return { success: false, error: message };
  }

  // The worktree names its number for `omc refs`, under the same switch as the work-refs notice. A failed write keeps the worktree.
  if (parsed.number !== undefined && workRefsOn()) {
    try {
      recordWorktreeRef({ cwd: worktreePath, number: parsed.number, repo: (parsed.repo || repo).toLowerCase() });
    } catch {
      // The record is only read by `omc refs`; the checkout does not depend on it.
    }
  }

  if (!options.json) {
    console.log('');
    console.log(chalk.green('Worktree created successfully!'));
    console.log('');
    console.log(chalk.bold('To start working:'));
    console.log(chalk.cyan(`  cd ${worktreePath}`));
    console.log('');
    if (title) {
      console.log(chalk.gray(`Title: ${title}`));
    }
    if (prPush?.pushTarget) {
      console.log(chalk.gray(`git push from this worktree goes to ${prPush.pushTarget.repository}, branch ${prPush.pushTarget.branch}. Nothing was pushed.`));
    }
  }

  // GitHub origins also report where the worktree started; other providers keep the same fields.
  const startFields = currentRepo.provider === 'github'
    ? {
      base: isPR || reusesBranch ? null : base,
      baseRepository: isPR || reusesBranch ? null : (forkStart?.target ?? `${owner}/${repo}`),
      warnings,
    }
    : {};
  const pushFields = prPush ? { pushTarget: prPush.pushTarget } : {};

  if (options.json) {
    console.log(JSON.stringify({
      success: true,
      worktreePath,
      branch: branchName,
      title,
      ...startFields,
      ...pushFields,
    }, null, 2));
  }

  return {
    success: true,
    worktreePath,
    branch: branchName,
    ...startFields,
    ...pushFields,
  };
}

/**
 * Find worktree directories by scanning for .git files (not directories)
 */
function findWorktreeDirs(dir: string, maxDepth: number = 3, currentDepth: number = 0): string[] {
  if (currentDepth >= maxDepth) return [];
  const results: string[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = join(dir, entry.name);
      try {
        const gitPath = join(fullPath, '.git');
        const stat = statSync(gitPath);
        if (stat.isFile()) {
          results.push(fullPath);
          continue; // Don't recurse into worktrees
        }
      } catch {
        // No .git file, recurse deeper
      }
      results.push(...findWorktreeDirs(fullPath, maxDepth, currentDepth + 1));
    }
  } catch {
    // Directory not readable
  }
  return results;
}

/**
 * List existing worktrees in the default location
 */
export async function teleportListCommand(options: { json?: boolean }): Promise<void> {
  const worktreeRoot = DEFAULT_WORKTREE_ROOT;

  if (!existsSync(worktreeRoot)) {
    if (options.json) {
      console.log(JSON.stringify({ worktrees: [] }));
    } else {
      console.log(chalk.gray('No worktrees found.'));
    }
    return;
  }

  const worktreeDirs = findWorktreeDirs(worktreeRoot);

  const worktrees = worktreeDirs.map(worktreePath => {
    const relativePath = relative(worktreeRoot, worktreePath);

    let branch = 'unknown';
    try {
      branch = execFileSync('git', ['branch', '--show-current'], {
        cwd: worktreePath,
        encoding: 'utf-8',
        windowsHide: true,
      }).trim();
    } catch {
      // Ignore
    }

    return { path: worktreePath, relativePath, branch };
  });

  if (options.json) {
    console.log(JSON.stringify({ worktrees }, null, 2));
  } else {
    if (worktrees.length === 0) {
      console.log(chalk.gray('No worktrees found.'));
      return;
    }

    console.log(chalk.bold('\nOMC Worktrees:\n'));
    console.log(chalk.gray('─'.repeat(60)));

    for (const wt of worktrees) {
      console.log(`  ${chalk.cyan(wt.relativePath)}`);
      console.log(`    Branch: ${chalk.yellow(wt.branch)}`);
      console.log(`    Path: ${chalk.gray(wt.path)}`);
      console.log('');
    }
  }
}

/**
 * Remove a worktree
 * Returns 0 on success, 1 on failure.
 */
export async function teleportRemoveCommand(
  pathOrName: string,
  options: { force?: boolean; json?: boolean }
): Promise<number> {
  const worktreeRoot = DEFAULT_WORKTREE_ROOT;

  // Resolve path - could be relative name or full path
  let worktreePath = pathOrName;
  if (!isAbsolute(pathOrName)) {
    worktreePath = join(worktreeRoot, pathOrName);
  }

  try {
    validateWorktreeRemovalTarget({
      candidatePath: worktreePath,
      expectedRoots: [worktreeRoot],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const error = detail.startsWith('worktree_path_missing:')
      ? `Worktree not found: ${worktreePath}`
      : `Refusing to remove unsafe worktree path: ${detail}`;
    if (options.json) {
      console.log(JSON.stringify({ success: false, error }));
    } else {
      console.error(chalk.red(error));
    }
    return 1;
  }

  try {
    // Check for uncommitted changes
    if (!options.force) {
      const status = execFileSync('git', ['status', '--porcelain'], {
        cwd: worktreePath,
        encoding: 'utf-8',
        windowsHide: true,
      });

      if (status.trim()) {
        const error = 'Worktree has uncommitted changes. Use --force to remove anyway.';
        if (options.json) {
          console.log(JSON.stringify({ success: false, error }));
        } else {
          console.error(chalk.red(error));
        }
        return 1;
      }
    }

    // Find the main repo to run git worktree remove
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      windowsHide: true,
    }).trim();

    // A removable worktree reports a git-dir inside the main repo's .git/worktrees directory.
    // Main repos report .git or <repo>/.git; any other shape is unexpected and must fail closed
    // instead of deleting the target directory directly.
    const mainRepoMatch = gitDir.match(/(.+)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/);
    const mainRepo = mainRepoMatch ? mainRepoMatch[1] : null;

    if (!mainRepo) {
      throw new Error(
        `Refusing to remove ${worktreePath}: git directory ${JSON.stringify(gitDir)} is not a registered worktree git-dir`,
      );
    }

    validateWorktreeRemovalTarget({
      candidatePath: worktreePath,
      expectedRoots: [worktreeRoot],
      mainRepoRoots: [mainRepo],
    });

    // A forced removal discards the changes of the worktree. With OMC_PRESERVE_DIRTY set, they are first copied into the main repository
    // (a snapshot outside the worktree), and require refuses the removal when that copy is incomplete.
    const preserveMode = preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY);
    let preserved: string | null = null;
    if (options.force && preserveMode !== 'off') {
      const snapshot = preserveDirtyWorktree(worktreePath, {
        commonDirOf: mainRepo,
        maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
      });
      if (preserveMode === 'require' && !snapshot.snapshotComplete) {
        throw new Error(
          `Refusing to remove ${worktreePath}: its snapshot is incomplete (${snapshot.incompleteReasons.join(', ')})`,
        );
      }
      preserved = snapshot.path;
    }

    const args = options.force
      ? ['worktree', 'remove', '--force', worktreePath]
      : ['worktree', 'remove', worktreePath];
    execFileSync('git', args, {
      cwd: mainRepo,
      stdio: 'pipe',
      windowsHide: true,
    });

    if (options.json) {
      console.log(
        JSON.stringify(
          preserveMode === 'off'
            ? { success: true, removed: worktreePath }
            : { success: true, removed: worktreePath, preserved },
        ),
      );
    } else {
      console.log(chalk.green(`Removed worktree: ${worktreePath}`));
      if (preserved !== null) console.log(chalk.green(`Preserved changes at: ${preserved}`));
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (options.json) {
      console.log(JSON.stringify({ success: false, error: message }));
    } else {
      console.error(chalk.red(`Failed to remove worktree: ${message}`));
    }
    return 1;
  }
}
