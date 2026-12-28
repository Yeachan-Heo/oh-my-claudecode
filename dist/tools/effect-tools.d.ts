/**
 * effect_commit: sends one protected external effect to the provider command, which checks its current policy and
 * performs or refuses it. The tool needs OMC_EFFECT_ACCEPT=1 and the opt-in group effect (OMC_ENABLE_TOOLS=effect).
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export interface EffectToolContext {
    projectRoot: string;
    env: NodeJS.ProcessEnv;
    sessionId: string | undefined;
}
interface EffectToolResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}
export declare function runEffectCommitTool(args: unknown, context: EffectToolContext): Promise<EffectToolResult>;
export declare const effectTools: ToolDef[];
export {};
