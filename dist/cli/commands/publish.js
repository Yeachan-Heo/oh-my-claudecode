import { publishSession } from '../../features/publish/publish-session.js';
import { listProjectTranscripts } from '../../features/session-artifacts.js';
import { resolveToWorktreeRoot, validateSessionId } from '../../lib/worktree-paths.js';
/** `omc publish <session-id> [--yes]`: prints the outcome and returns the exit code (see publishSession). */
export async function publishCommand(sessionId, options) {
    try {
        validateSessionId(sessionId);
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
    }
    const projectRoot = resolveToWorktreeRoot();
    const result = await publishSession({
        projectRoot,
        sessionId,
        targets: listProjectTranscripts(projectRoot),
        confirm: options.yes === true,
        env: process.env,
        fetchFn: fetch,
    });
    for (const line of result.lines) {
        if (result.exitCode === 0)
            console.log(line);
        else
            console.error(line);
    }
    return result.exitCode;
}
