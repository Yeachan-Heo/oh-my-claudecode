/**
 * MCP tool `agent_yield`: the structured result of a subagent (opt-in: OMC_AGENT_YIELD=1). The call names its
 * outcome: data for a terminal result, a section name in type, a workpool key, or error for a failure. The shape of
 * the call is checked here; the PreToolUse hook (scripts/pre-tool-enforcer.mjs) checks its order and the schema the
 * parent declared, and records the accepted value on the agent's record (scripts/lib/agent-yield.mjs).
 */
import { z } from 'zod';
type ToolReply = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
export declare const agentYieldTool: {
    name: string;
    description: string;
    schema: {
        data: z.ZodOptional<z.ZodUnknown>;
        error: z.ZodOptional<z.ZodString>;
        type: z.ZodOptional<z.ZodUnknown>;
        key: z.ZodOptional<z.ZodNumber>;
    };
    handler: (args: unknown) => Promise<ToolReply>;
};
export {};
