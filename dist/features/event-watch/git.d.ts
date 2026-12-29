import type { EmitOutcome } from './emit.js';
import type { WatchEvent } from './types.js';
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
/** The state of a repository now; null when the path is not a git repository with commits. */
export declare function readGitSnapshot(repo: string): Promise<GitSnapshot | null>;
/**
 * One polling pass over the repositories. The first time a repository is seen
 * its state becomes the baseline and nothing is reported; later changes of HEAD
 * give `git-commit`, changes of the branch give `git-branch`. The baseline is
 * kept in `stateFile`, so a restart reports nothing that was already seen.
 */
export declare function observeGitRepos(repos: readonly string[], stateFile: string, emit: WatchEmit): Promise<void>;
/** Last recorded state of every watched repository, for `omc event-watch status`. */
export declare function readGitStates(stateFile: string): Array<{
    repo: string;
} & StoredGitState>;
export {};
