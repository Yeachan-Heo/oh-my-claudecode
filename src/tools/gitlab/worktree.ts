/**
 * Worktrees of merge requests for gitlab_write: mr_checkout makes a git worktree of the source branch of a merge request
 * under .omc/state/gitlab-worktrees, and mr_push pushes that worktree only to the source project of the merge request.
 */

import { existsSync, mkdirSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { glabJson, parseRemote, projectEndpoint, runProcess, type GitlabTarget } from './glab.js';

const WORKTREE_ROOT = join('.omc', 'state', 'gitlab-worktrees');
const BRANCH_PATTERN = /^\w[\w./-]*$/;

interface MergeRequestBranch {
  source_branch?: string;
  source_project_id?: number;
}

const repoRoot = (): string => validateWorkingDirectory();

/** The worktree of a merge request: host, project and number under WORKTREE_ROOT. A path outside that directory is refused. */
export function worktreePath(target: GitlabTarget, iid: number): string {
  const base = resolve(repoRoot(), WORKTREE_ROOT);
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

/** A worktree of the source branch, made once: a second call for the same merge request finds it and runs no git. */
export async function checkoutMergeRequest(target: GitlabTarget, iid: number): Promise<string> {
  const branch = sourceBranch(await mergeRequest(target, iid));
  const path = worktreePath(target, iid);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    await runProcess('git', ['-C', repoRoot(), 'fetch', 'origin', `merge-requests/${iid}/head`]);
    await runProcess('git', ['-C', repoRoot(), 'worktree', 'add', '-b', branch, path, 'FETCH_HEAD']);
  }
  return `worktree ${path} on branch ${branch}`;
}

/**
 * Pushes HEAD of the worktree to the source branch, and only when the push remote of origin is the source project of the
 * merge request on the same host. The push is never forced.
 */
export async function pushMergeRequest(target: GitlabTarget, iid: number): Promise<string> {
  const mr = await mergeRequest(target, iid);
  const branch = sourceBranch(mr);
  const path = worktreePath(target, iid);
  if (!existsSync(path)) throw new Error('there is no worktree for this merge request; run mr_checkout first');
  if (mr.source_project_id === undefined) throw new Error('the merge request has no source project');
  const source = await glabJson<{ path_with_namespace?: string }>(target, `projects/${mr.source_project_id}`);
  const sourcePath = (source.path_with_namespace ?? '').toLowerCase();
  const pushRemote = parseRemote(await runProcess('git', ['-C', path, 'remote', 'get-url', '--push', 'origin']));
  if (
    pushRemote === undefined ||
    pushRemote.host !== target.host.toLowerCase() ||
    pushRemote.project.toLowerCase() !== sourcePath ||
    sourcePath === ''
  ) {
    throw new Error(
      'the push remote of the worktree is not the source project of the merge request; nothing was pushed',
    );
  }
  await runProcess('git', ['-C', path, 'push', 'origin', `HEAD:${branch}`]);
  return `pushed HEAD to ${branch} of ${source.path_with_namespace ?? ''}`;
}
