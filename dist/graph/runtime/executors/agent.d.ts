/**
 * Agent node executor.
 *
 * Runs one GraphAgentNode attempt through the Claude Agent SDK. The SDK is
 * lazy-imported inside execute() so unit tests inject fakes and never require
 * network access; the injectable queryImpl mirrors `query` from
 * `@anthropic-ai/claude-agent-sdk`.
 */
import type { NodeExecutionContext, NodeExecutionOutput, NodeExecutor } from "../types.js";
/** Injectable SDK surface: the real `query` or a test fake. */
export type AgentQueryImpl = (options: unknown) => AsyncIterable<unknown> | Promise<unknown>;
export declare class AgentNodeExecutor implements NodeExecutor {
    private readonly queryImpl?;
    private readonly cwd;
    readonly kinds: readonly ["agent"];
    /** The working directory of the agent: the process working directory unless given. */
    constructor(queryImpl?: AgentQueryImpl | undefined, cwd?: string);
    execute(context: NodeExecutionContext): Promise<NodeExecutionOutput>;
}
