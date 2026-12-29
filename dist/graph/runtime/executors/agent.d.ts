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
/** Spend of a graph run: agent nodes stop starting once it is exhausted; each SDK result adds its total_cost_usd. */
export interface AgentSpend {
    exhausted(): boolean;
    add(usd: number): void;
}
export declare class AgentNodeExecutor implements NodeExecutor {
    private readonly queryImpl?;
    private readonly cwd;
    private readonly spend?;
    readonly kinds: readonly ["agent"];
    /**
     * `cwd` is the SDK working directory: the host checkout by default, the run workspace when the
     * run has a graph target, so the model reads the same revision the container nodes run.
     */
    constructor(queryImpl?: AgentQueryImpl | undefined, cwd?: string, spend?: AgentSpend | undefined);
    /** Adds the USD cost of an SDK result message to the run's spend. A timed-out or aborted query sends no result. */
    private recordCost;
    execute(context: NodeExecutionContext): Promise<NodeExecutionOutput>;
}
