/**
 * Job traces for gitlab_view: the tail of a long trace is shown, and the whole redacted trace is kept in a private file
 * under the project's .omc/artifacts directory.
 */
import type { GitlabTarget } from './glab.js';
/** The last `maxBytes` UTF-8 bytes of `text`, with a line that says how many bytes were cut from its start. */
export declare function keepTail(text: string, maxBytes: number): string;
/** Stores a trace (already redacted by the caller) in .omc/artifacts/gitlab, mode 0600; returns its path from the project root. */
export declare function saveJobTrace(target: GitlabTarget, jobId: number, trace: string): string;
