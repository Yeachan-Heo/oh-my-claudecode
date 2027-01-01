/**
 * The switch of the process-tree kill of a worker pane (OMC_TEAM_KILL_PANE_TREE).
 *
 * Off unless the variable is exactly `1`. Both functions read the environment when they are called, so a test or a caller
 * that changes the variable sees the change at once.
 */

/** True when the process tree of a worker pane is read and ended when the worker is closed. */
export function paneTreeKillEnabled(
  env: NodeJS.ProcessEnv = process.env,
  _platform: NodeJS.Platform = process.platform,
): boolean {
  return env.OMC_TEAM_KILL_PANE_TREE === "1";
}

/** True when a failed save of a pane's process tree stops the closing of the worker. */
export function paneTreeCaptureRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_TEAM_KILL_PANE_TREE === "1";
}
