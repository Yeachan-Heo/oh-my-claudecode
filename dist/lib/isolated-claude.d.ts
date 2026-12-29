/**
 * One isolated `claude -p` run: a single prompt on stdin, the answer on stdout, no tools, no MCP servers, no saved
 * session. Used where a background step turns outside text into a document (meeting notes), so the model that reads
 * that text cannot call tools or MCP servers. Each run starts in a directory made for that run (mode 0700, removed
 * when the process exits) and loads only user settings: no project or local settings, so no hooks from a directory
 * the caller does not own. This is not a sandbox: user settings still load, but no CLAUDE.md files do
 * (CLAUDE_CODE_DISABLE_CLAUDE_MDS=1).
 * The text it reads goes in the untrusted-content envelope (frameUntrusted).
 */
export interface IsolatedClaudeOptions {
    systemPrompt: string;
    model: string;
    /** Written to stdin. */
    input: string;
    timeoutMs?: number;
}
/**
 * The argv of an isolated run. `--tools ""` alone leaves MCP tools in place, so MCP is disabled as well. `maxTurns` null
 * leaves out `--max-turns`, for a process that serves many turns in one session.
 */
export declare function isolatedClaudeArgs(systemPrompt: string, model: string, maxTurns?: number | null): string[];
/**
 * Resolves with the model's answer. Rejects on a non-zero exit, a timeout, or an answer over the size cap. The run
 * directory is removed after the process exits, on every outcome.
 */
export declare function runIsolatedClaude(options: IsolatedClaudeOptions): Promise<string>;
