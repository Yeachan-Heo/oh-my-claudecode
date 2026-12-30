/**
 * One `claude -p` run of the A2A channel, shared by the guard and the core. The run gets no MCP servers, no user or project
 * settings and no slash commands (ISOLATED_ARGS, as in safeCallArgs of scripts/provider/lib/claude-child.cjs). Its environment
 * is childEnv of the same file: no OMC hooks, no provider or ANTHROPIC_* variables, no team identity and no provider shim on
 * PATH. CLAUDE_CODE_OAUTH_TOKEN is kept: the run uses the login of `claude`, and this token may be the only one a server has.
 * The message goes on stdin.
 */
/** Arguments every A2A run shares; the caller adds its tools, permission mode and session flags. */
export declare const ISOLATED_ARGS: string[];
export interface ClaudeRun {
    args: string[];
    env: NodeJS.ProcessEnv;
    cwd?: string;
    input: string;
    timeoutMs: number;
}
/**
 * Runs `claude` once and resolves with its exit code, stdout and stderr. It rejects on a start error, and after the time limit when the
 * child has been killed with SIGKILL. A child that exits before it reads its stdin is not an error here: the exit code decides.
 */
export declare function runClaude(run: ClaudeRun): Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
}>;
