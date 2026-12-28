/**
 * One isolated `claude -p` run: a single prompt on stdin, the answer on stdout, no tools, no MCP servers, no saved
 * session. Used where a background step turns outside text into a document (meeting notes), so the model that reads
 * that text cannot call tools or MCP servers. Each run starts in a directory made for that run (mode 0700, removed
 * when the process exits) and loads only user settings: no project or local settings, so no hooks from a directory
 * the caller does not own. This is not a sandbox: user settings and CLAUDE.md files in parent directories still load.
 * The text it reads goes in the untrusted-content envelope (frameUntrusted).
 */
export interface IsolatedClaudeOptions {
    systemPrompt: string;
    model: string;
    /** Written to stdin. */
    input: string;
    timeoutMs?: number;
}
/** The argv of an isolated run. `--tools ""` alone leaves MCP tools in place, so MCP is disabled as well. */
export declare function isolatedClaudeArgs(systemPrompt: string, model: string): string[];
/**
 * Resolves with the model's answer. Rejects on a non-zero exit, a timeout, or an answer over the size cap. The run
 * directory is removed after the process exits, on every outcome.
 */
export declare function runIsolatedClaude(options: IsolatedClaudeOptions): Promise<string>;
