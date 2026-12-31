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
