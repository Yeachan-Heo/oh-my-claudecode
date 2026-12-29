import { type PullRequestBinding } from './store.js';
import { type PrReference } from './refs.js';
/** Runs `gh` with the given arguments and returns stdout. Throws on a non-zero exit. */
export type GhRunner = (args: readonly string[]) => string;
export declare const runGh: GhRunner;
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
/**
 * Binds a pull request to a session. gh resolves the reference on every call: a bare number names a pull request only
 * inside a repository, so the repository has to come from gh before the binding can be matched. A pull request that is
 * already bound is returned as such and the file does not change. A failed `gh` call writes nothing.
 */
export declare function bindPullRequest(options: BindPullRequestOptions): BindPullRequestResult;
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
export declare function unbindPullRequest(options: UnbindPullRequestOptions): boolean;
