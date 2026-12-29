/**
 * Approval gates of a coordinated session. The session's settings file runs scripts/coordinator-gate.mjs for two
 * hooks: AskUserQuestion (PreToolUse, mode question) and PermissionRequest (mode permission). The gate records a
 * pending question or request in the event log and waits for the controller's answer or decision. The tools here are
 * the controller's side: list the open items, answer a question, decide a request.
 */
/** Gate hook timeout in seconds; the gate ends itself earlier (590 s), so the host timeout is the outer bound. */
export declare const GATE_HOOK_TIMEOUT_SECONDS = 600;
export type GateMode = 'register' | 'stop-failure' | 'question' | 'permission';
/** Absolute path of scripts/coordinator-gate.mjs in the package this module belongs to. */
export declare function resolveGateScript(fromDir?: string): string;
export interface GateHook {
    type: 'command';
    command: string;
    args: string[];
    timeout: number;
    matcher?: string;
}
/** The settings hook of one gate: the node binary, the gate script and the mode. */
export declare function gateHook(mode: GateMode, timeoutSeconds: number, gateScript?: string): GateHook;
/**
 * The settings `hooks` block of a coordinated session. SessionStart registers the session, StopFailure records a failed
 * turn, PreToolUse on AskUserQuestion and PermissionRequest (any tool) are the approval gates.
 */
export declare function coordinatedSessionHooks(gateScript?: string): Record<string, Array<{
    matcher?: string;
    hooks: GateHook[];
}>>;
export declare function listQuestions(session: string): Record<string, unknown>;
export declare function listPermissionRequests(session: string): Record<string, unknown>;
/** Answers an open question. The labels must be options of the question; a question is answered once. */
export declare function submitAnswer(args: Record<string, unknown>): Record<string, unknown>;
/** Allows or denies an open permission request. A request is decided once. */
export declare function decidePermission(args: Record<string, unknown>): Record<string, unknown>;
