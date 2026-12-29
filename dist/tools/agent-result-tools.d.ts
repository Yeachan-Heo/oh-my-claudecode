/**
 * Agent Result Tool
 *
 * MCP tool `agent_result`: the saved final report of a subagent, written by the SubagentStop hook (scripts/lib/agent-result-store.mjs) under
 * state/sessions/<session>/agent-results/<agent_id>.json. Registered only when OMC_AGENT_RESULT=1, in the standalone registry (tool-registry.ts),
 * in the in-process server (omc-tools-server.ts) and in the aggregate `allCustomTools` (index.ts).
 * The server does not know the calling session: a read looks first in the session named by CLAUDE_CODE_SESSION_ID, then in every session of the
 * project, since the server keeps the ids of a session it was started in after /clear.
 */
import { z } from 'zod';
interface AgentResultReply {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
/**
 * The saved report of one agent, as text, for another tool that takes a result as input (stored source). It is looked up as
 * agent_result looks it up in the project of `projectRoot`, and returns the same error text when the report is not there or damaged. It also says whether the report was cut when it was saved.
 */
export declare function readStoredAgentReport(agentId: string, projectRoot: string): {
    text: string;
    truncated: boolean;
} | {
    error: string;
};
export declare const agentResultTool: {
    name: string;
    description: string;
    schema: {
        id: z.ZodOptional<z.ZodString>;
        session: z.ZodOptional<z.ZodString>;
        query: z.ZodOptional<z.ZodString>;
        structured: z.ZodOptional<z.ZodBoolean>;
        offset: z.ZodOptional<z.ZodNumber>;
        limit: z.ZodOptional<z.ZodNumber>;
    };
    handler: (args: unknown) => Promise<AgentResultReply>;
};
export {};
