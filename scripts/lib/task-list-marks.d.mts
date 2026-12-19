/** Types of task-list-marks.mjs (the TypeScript sources import it). */

/** The marks of one session. `stop` is the Stop reminder's counter for the list version (`updates`) it counted. */
export interface TaskListMarks {
  stop?: { updates: number; count: number };
  [key: string]: unknown;
}

/** The marks of a session, or {} when there are none or the file is not a JSON object. */
export function readMarks(sessionId: string, env?: NodeJS.ProcessEnv): TaskListMarks;
/** Changes the marks of a session under its lock: true only when fn returned an object and it was written. */
export function updateMarks(
  sessionId: string,
  env: NodeJS.ProcessEnv | undefined,
  fn: (marks: TaskListMarks) => TaskListMarks,
): boolean;
/** Claims the subagent reminder of one key in a session: true for the first caller only. */
export function claimSubagentReminder(sessionId: string, key: string, env?: NodeJS.ProcessEnv): boolean;
