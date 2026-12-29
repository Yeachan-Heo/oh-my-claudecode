/**
 * Worktrees of merge requests for gitlab_write: mr_checkout makes a git worktree of the source branch of a merge request
 * under .omc/state/gitlab-worktrees, and mr_push pushes that worktree only to the source project of the merge request.
 */
import { type GitlabTarget } from './glab.js';
/** The worktree of a merge request: host, project and number under WORKTREE_ROOT. A path outside that directory is refused. */
export declare function worktreePath(target: GitlabTarget, iid: number): string;
/**
 * A worktree of the merge request, made once. A worktree that exists is updated by fast forward instead of being made
 * again. A new worktree gets a branch of the source name only for a source branch of this project that no local branch
 * has; every other one (a fork's branch, or a local branch of that name) is checked out detached.
 */
export declare function checkoutMergeRequest(target: GitlabTarget, iid: number): Promise<string>;
/**
 * Pushes HEAD of the worktree to the source branch, and only when every push URL of origin in the worktree is the source
 * project of the merge request on the same host. The push is never forced.
 */
export declare function pushMergeRequest(target: GitlabTarget, iid: number): Promise<string>;
