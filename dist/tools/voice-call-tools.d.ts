import type { ToolDef } from '../mcp/tool-registry.js';
import { type VoiceRuntime } from '../voice/calls/runtime.js';
/** The handler for one runtime. The tests pass their own runtime; the server passes the one built from the environment. */
export declare function voiceCallHandler(getRuntime: () => VoiceRuntime): (args: unknown) => Promise<{
    isError?: boolean | undefined;
    content: {
        type: "text";
        text: string;
    }[];
}>;
export declare const voiceTools: ToolDef[];
