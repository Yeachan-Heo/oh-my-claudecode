/**
 * One conversation with the Claude Agent SDK. A single long-lived query() reads user messages from
 * a queue, so a running turn can be interrupted (interrupt() needs streaming input).
 * SDK messages become AgentEvents for the turn that is running; the protocol layers (ACP, HTTP)
 * only translate those events.
 */
import type { McpServerConfig, Options, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { ReadEditorFile } from './editor.js';
import type { SessionProfile } from './profile.js';
export type StopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';
export type AgentEvent = {
    type: 'text';
    text: string;
} | {
    type: 'tool_call';
    id: string;
    name: string;
    input: unknown;
} | {
    type: 'tool_call_update';
    id: string;
    status: 'completed' | 'failed';
    output?: string;
};
export interface PermissionRequest {
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
}
export interface TurnHandlers {
    onEvent(event: AgentEvent): void;
    /** Resolves true to let the tool run, false to deny it. */
    onPermission(request: PermissionRequest): Promise<boolean>;
}
export interface AgentSessionOptions {
    cwd: string;
    /** Claude session id to continue (session/load, session/resume, session/fork). */
    resume?: string;
    /** With resume: start a new Claude session from the resumed one instead of continuing it (session/fork). */
    forkSession?: boolean;
    /** Tools the SDK runs without asking, in place of the default pre-approved set. Other tools go to canUseTool. */
    allowedTools?: readonly string[];
    /** The built-in tools the SDK offers at all. Unset keeps the SDK's default set. */
    tools?: readonly string[];
    /** Hooks the SDK runs before each tool use; a hook can refuse the use. */
    hooks?: Options['hooks'];
    /** Environment of the SDK child process. Unset keeps the SDK's default. */
    env?: Record<string, string | undefined>;
    /** Starts with no MCP servers at all: neither the OMC ones nor those in mcpServers. The OMC plugin is not loaded either. */
    withoutMcpServers?: boolean;
    mcpServers?: Record<string, McpServerConfig>;
    /** Called once the SDK reports the Claude session id of this conversation. */
    onSessionId?: (sessionId: string) => void;
    /** Called with the slash command names the SDK reports at startup (system/init). */
    onCommands?: (names: string[]) => void;
    /** Reads a file as the editor shows it. Given only when the client can read files (editor_read). */
    readEditorFile?: ReadEditorFile;
    /** Model, permission mode and role of the session, from `omc acp agent --profile`. Unset fields keep the defaults. */
    profile?: SessionProfile;
}
export declare class AgentSession {
    private readonly queue;
    private readonly query;
    private readonly onSessionId;
    private readonly onCommands;
    private turn;
    private cancelling;
    private ended;
    private sdkSessionId;
    /** Loads the SDK and the session factory, then starts the conversation. */
    static start(options: AgentSessionOptions): Promise<AgentSession>;
    private constructor();
    /** True while a prompt is running. */
    get busy(): boolean;
    /** True once the conversation has ended; every later prompt is refused. */
    get finished(): boolean;
    /** The Claude session id the SDK reported for this conversation; undefined until the first message. */
    get sessionId(): string | undefined;
    /** Sends a prompt and resolves with its stop reason when the SDK reports the result. */
    prompt(text: string, handlers: TurnHandlers): Promise<StopReason>;
    /** Interrupts the running turn. Its prompt then resolves as cancelled. Resolves false when nothing runs. */
    cancel(): Promise<boolean>;
    setMode(mode: PermissionMode): Promise<void>;
    /** Selects the model for the following turns. */
    setModel(model: string): Promise<void>;
    /** Sets the thinking budget in tokens; null restores the SDK default. */
    setThinkingTokens(tokens: number | null): Promise<void>;
    /** Ends the input; the SDK closes the conversation once its turns finish. */
    close(): void;
    private userMessage;
    private pump;
    private dispatch;
    private finishTurn;
    private fail;
    /** Tool permission: the running turn decides; with no turn running the tool is denied. */
    private permit;
}
