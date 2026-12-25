/**
 * Worktrees of merge requests for gitlab_write: mr_checkout makes a git worktree of the source branch of a merge request
 * under .omc/state/gitlab-worktrees, and mr_push pushes that worktree only to the source project of the merge request.
 */

import { existsSync, mkdirSync, realpathSync } from 'fs';
import { dirname, isAbsolute, resolve, sep } from 'path';
import { projectOmcRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { GIT_ENV, glabJson, parseRemote, projectEndpoint, runProcess, type GitlabTarget, type ProcessOptions } from './glab.js';

// Fetches and pushes of a large repository or a slow link may take minutes; they are not held to the glab limit.
const GIT_TIMEOUT_MS = 300_000;
const BRANCH_PATTERN = /^\w[\w./-]*$/;
// Turns off the hooks of a merge request's commits; hookArgs decides when that is needed.
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];

interface MergeRequestBranch {
  source_branch?: string;
  source_project_id?: number;
  target_project_id?: number;
}

const repoRoot = (): string => validateWorkingDirectory();

/** The ssh command of git: the user's GIT_SSH_COMMAND, else core.sshCommand, else ssh. Batch mode makes a missing key fail instead of prompting. */
async function sshCommand(): Promise<string> {
  const configured = process.env.GIT_SSH_COMMAND?.trim() || (await coreSshCommand());
  return `${configured || 'ssh'} -o BatchMode=yes`;
}

async function coreSshCommand(): Promise<string | undefined> {
  try {
    return (await runProcess('git', ['-C', repoRoot(), 'config', '--get', 'core.sshCommand'])).trim() || undefined;
  } catch {
    // git exits 1 when the key is not set
    return undefined;
  }
}

/** A git call: no terminal prompt, the ssh command with batch mode, and the longer time limit. */
async function git(args: string[]): Promise<string> {
  const options: ProcessOptions = {
    env: { ...process.env, ...GIT_ENV, GIT_SSH_COMMAND: await sshCommand() },
    timeoutMs: GIT_TIMEOUT_MS,
  };
  return runProcess('git', args, '', options);
}

/**
 * The hooks of a merge request's commits can run only from a relative core.hooksPath: that path names a directory of each
 * worktree, which holds the tree of the merge request. An absolute or unset core.hooksPath keeps the user's own hooks, such
 * as the pre-push of .git/hooks, so nothing is turned off for them.
 */
async function hookArgs(cwd: string): Promise<string[]> {
  let hooksPath = '';
  try {
    hooksPath = (await git(['-C', cwd, 'config', '--type=path', '--get', 'core.hooksPath'])).trim();
  } catch {
    // git exits 1 when core.hooksPath is not set
  }
  if (hooksPath === '') return [];
  // An absolute path goes on the command line: a relative core.hooksPath set by an includeIf of the merge request's worktree cannot win over it.
  return isAbsolute(hooksPath) ? ['-c', `core.hooksPath=${hooksPath}`] : NO_HOOKS;
}

/** The worktree of a merge request: host, project and number under WORKTREE_ROOT. A path outside that directory is refused. */
export function worktreePath(target: GitlabTarget, iid: number): string {
  const base = resolve(projectOmcRoot(repoRoot()), 'state', 'gitlab-worktrees');
  const path = resolve(base, target.host, ...target.project.split('/'), String(iid));
  if (!path.startsWith(`${base}${sep}`)) throw new Error('the worktree would lie outside the GitLab worktree directory');
  return path;
}

function sourceBranch(mr: MergeRequestBranch): string {
  const branch = mr.source_branch;
  if (branch === undefined || !BRANCH_PATTERN.test(branch)) throw new Error('the merge request has no usable source branch');
  return branch;
}

async function mergeRequest(target: GitlabTarget, iid: number): Promise<MergeRequestBranch> {
  return glabJson<MergeRequestBranch>(target, `${projectEndpoint(target.project)}/merge_requests/${iid}`);
}

/** The origin remote must be the project of the merge request: nothing is fetched from another project. */
async function requireOrigin(target: GitlabTarget): Promise<void> {
  const origin = parseRemote(await git(['-C', repoRoot(), 'remote', 'get-url', 'origin']));
  if (
    origin === undefined ||
    origin.host !== target.host.toLowerCase() ||
    origin.project.toLowerCase() !== target.project.toLowerCase()
  ) {
    throw new Error('the origin remote is not the project of this merge request; nothing was fetched');
  }
}

/** The path must be a worktree of its own: git run in a plain directory acts on the repository above it. */
async function requireWorktree(path: string): Promise<void> {
  const top = (await git(['-C', path, 'rev-parse', '--show-toplevel'])).trim();
  if (top === '' || realpathSync(top) !== realpathSync(path)) {
    throw new Error(`${path} is not a worktree of its own; nothing was changed`);
  }
}

async function localBranchExists(branch: string): Promise<boolean> {
  try {
    await git(['-C', repoRoot(), 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** Whether `ancestor` is `descendant` or lies behind it in the history. */
async function isAncestor(ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(['-C', repoRoot(), 'merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Whether the source of the merge request is the target project itself: only then is its branch a branch of this project. Both ids come from one reply. */
function sourceIsTarget(mr: MergeRequestBranch): boolean {
  return mr.source_project_id !== undefined && mr.source_project_id === mr.target_project_id;
}

/**
 * Fetches the head of the merge request into its own ref, refs/omc/mr/<iid>, and returns its commit. FETCH_HEAD is never
 * read: another fetch of the user or of an editor would overwrite it between the fetch and the use.
 */
async function fetchMergeRequestHead(iid: number): Promise<string> {
  const ref = `refs/omc/mr/${iid}`;
  await git(['-C', repoRoot(), 'fetch', 'origin', `+merge-requests/${iid}/head:${ref}`]);
  return (await git(['-C', repoRoot(), 'rev-parse', ref])).trim();
}

/**
 * An existing worktree is moved to the head of the merge request only by fast forward. Its own commits and its uncommitted
 * changes are never overwritten: when a fast forward is not possible, the worktree is left as it is and the answer says so.
 */
async function updateWorktree(path: string, iid: number): Promise<string> {
  const head = await fetchMergeRequestHead(iid);
  const current = (await git(['-C', path, 'rev-parse', 'HEAD'])).trim();
  if (current === head) return `worktree ${path} is at the merge request head`;
  if (await isAncestor(current, head)) {
    await git(['-C', path, ...(await hookArgs(path)), 'merge', '--ff-only', '--no-overwrite-ignore', head]);
    return `worktree ${path} moved to the merge request head ${head.slice(0, 8)}`;
  }
  if (await isAncestor(head, current)) {
    return `worktree ${path} is ahead of the merge request head; nothing was changed`;
  }
  return `worktree ${path} has diverged from the merge request head; nothing was changed`;
}

/**
 * A worktree of the merge request, made once. A worktree that exists is updated by fast forward instead of being made
 * again. A new worktree gets a branch of the source name only for a source branch of this project that no local branch
 * has; every other one (a fork's branch, or a local branch of that name) is checked out detached.
 */
export async function checkoutMergeRequest(target: GitlabTarget, iid: number): Promise<string> {
  const mr = await mergeRequest(target, iid);
  const branch = sourceBranch(mr);
  const path = worktreePath(target, iid);
  await requireOrigin(target);
  if (existsSync(path)) {
    await requireWorktree(path);
    return updateWorktree(path, iid);
  }
  mkdirSync(dirname(path), { recursive: true });
  const head = await fetchMergeRequestHead(iid);
  const useBranch = sourceIsTarget(mr) && !(await localBranchExists(branch));
  const add = useBranch ? ['worktree', 'add', '-b', branch, path, head] : ['worktree', 'add', '--detach', path, head];
  await git(['-C', repoRoot(), ...(await hookArgs(repoRoot())), ...add]);
  return useBranch
    ? `worktree ${path} on branch ${branch}`
    : `worktree ${path} detached at the merge request head; no branch ${branch} was made`;
}

/**
 * Pushes HEAD of the worktree to the source branch, and only when every push URL of origin in the worktree is the source
 * project of the merge request on the same host. The push is never forced.
 */
export async function pushMergeRequest(target: GitlabTarget, iid: number): Promise<string> {
  const mr = await mergeRequest(target, iid);
  const branch = sourceBranch(mr);
  const path = worktreePath(target, iid);
  if (!existsSync(path)) throw new Error('there is no worktree for this merge request; run mr_checkout first');
  await requireWorktree(path);
  if (mr.source_project_id === undefined) throw new Error('the merge request has no source project');
  const source = await glabJson<{ path_with_namespace?: string }>(target, `projects/${mr.source_project_id}`);
  const sourcePath = (source.path_with_namespace ?? '').toLowerCase();
  // git sends a push to every push URL of the remote, so each one is checked.
  const pushUrls = (await git(['-C', path, 'remote', 'get-url', '--push', '--all', 'origin']))
    .split('\n')
    .filter((url) => url.trim() !== '');
  const allSource =
    sourcePath !== '' &&
    pushUrls.length > 0 &&
    pushUrls.every((url) => {
      const remote = parseRemote(url);
      return remote !== undefined && remote.host === target.host.toLowerCase() && remote.project.toLowerCase() === sourcePath;
    });
  if (!allSource) {
    throw new Error('the push remote of the worktree is not the source project of the merge request; nothing was pushed');
  }
  await git(['-C', path, ...(await hookArgs(path)), 'push', 'origin', `HEAD:${branch}`]);
  return `pushed HEAD to ${branch} of ${source.path_with_namespace ?? ''}`;
}
