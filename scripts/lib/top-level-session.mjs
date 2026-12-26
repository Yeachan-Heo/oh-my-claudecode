/**
 * Entrypoints of Claude Code runs that no user reads: `claude -p` (print mode) reports `sdk-cli`, Agent SDK runs report `sdk-ts` or `sdk-py`, and the OMC helper that
 * runs `claude -p` for a session summary sets `session-summary`. The interactive CLI reports `cli`.
 */
const HEADLESS_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-ts', 'sdk-py', 'session-summary']);

/**
 * A top-level session: neither a subagent, a team worker nor a headless run, so the one the user reads. Shared by the SessionStart
 * and the Stop hooks: the startup extras (the star request, the queued import pointer, the branch note) and the per-branch note
 * write run only for it, so no other run takes, clears or writes them.
 *
 * @param {object} data - The hook input
 * @param {object} [env] - The environment of the hook
 */
export function isTopLevelSession(data, env = process.env) {
  return !data.agent_id && !data.agentId && !env.OMC_TEAM_WORKER && !HEADLESS_ENTRYPOINTS.has(env.CLAUDE_CODE_ENTRYPOINT);
}
