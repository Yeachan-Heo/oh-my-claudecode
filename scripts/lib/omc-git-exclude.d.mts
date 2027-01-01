/** Types of omc-git-exclude.mjs (the TypeScript sources import it). */

/** Keeps a project's `.omc` out of git when it is first created. Best effort: errors are not thrown. */
export function keepOmcOutOfGitOnCreate(omcRoot: string): void;

/** Completes the OMC block of the repository's exclude file for an existing `.omc`. Best effort: errors are not thrown. */
export function completeOmcGitExclude(omcRoot: string): void;
