/**
 * One conversation with the Claude Agent SDK. A single long-lived query() reads user messages from
 * a queue, so a running turn can be interrupted (interrupt() needs streaming input) and steered.
 * SDK messages become AgentEvents for the turn that is running; the protocol layers (ACP, HTTP)
 * only translate those events.
 */
import type { McpServerConfig, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { ReadEditorFile } from './editor.js';
import type { SessionProfile } from './profile.js';
export type StopReason = 'end_turn' | 'cancelled' | 'max_turn_requests';
/** A steered text the turn ended before the SDK received it, reported once for each, before the turn's final event. */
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
} | {
    type: 'steer_dropped';
    text: string;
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
    /** User messages sent to the SDK whose result has not arrived: the prompt, or the message being answered. */
    private pendingResults;
    /** Steered texts not yet sent to the SDK, in order. Each goes out after the result of the message before it. */
    private readonly steers;
    private ended;
    private sdkSessionId;
    /** Loads the SDK and the session factory, then starts the conversation. */
    static start(options: AgentSessionOptions): Promise<AgentSession>;
    private constructor();
    /** True while a prompt is running. */
    get busy(): boolean;
    /** True once the conversation has ended; every later prompt is refused. */
    get finished(): boolean;
    /** Sends a prompt and resolves with its stop reason when the SDK reports the result. */
    prompt(text: string, handlers: TurnHandlers): Promise<StopReason>;
    /**
     * Adds text to the running turn. It is held until the result of the message before it: a message queued
     * while a tool runs is folded into that turn by the SDK and gets no result of its own.
     */
    steer(text: string): void;
    private sendSteer;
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
    /** Reports each steered text the SDK never received. Steers exist only while a turn runs, so the turn is the one that ends. */
    private reportDroppedSteers;
    private fail;
    /** Tool permission: the running turn decides; with no turn running the tool is denied. */
    private permit;
}
