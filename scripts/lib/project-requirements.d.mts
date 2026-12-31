/**
 * Types for scripts/lib/project-requirements.mjs.
 */

export type ProjectRequirements =
  | { state: 'none' }
  | { state: 'ok'; path: string; env: string[]; bin: string[] }
  | { state: 'unreadable'; path: string }
  | { state: 'invalid'; path: string; problems: string[] };

/** The requirements declared by the project at or above cwd. Never throws. */
export function readProjectRequirements(cwd: string): ProjectRequirements;

/** The notice about the requires section: missing names, or what is wrong with the file. Empty when nothing is missing. Never throws. */
export function projectRequirementsNotice(cwd: string, env: Record<string, string | undefined>, platform: string): string;

/** Records that `text` was shown at `path` at time `now` (ms). A write error is ignored. */
export function recordNotice(path: string, text: string, now: number): void;

/** True when `text` was recorded at `path` within the last 10 minutes before `now` (ms). */
export function noticeShown(path: string, text: string, now: number): boolean;
