/**
 * Answers to session/request_permission under the acp.permissions policy.
 *
 * approve-reads allows tool calls that only read, refuses the rest. deny refuses all, approve-all allows all.
 * ask needs a person: a non-interactive run cannot ask, so it fails the turn, or refuses when
 * acp.nonInteractivePermissions is "deny"; an interactive session holds the request until the turn is cancelled.
 */
import type { AcpConfig } from './config.js';
import { AcpError } from './jsonrpc.js';
export declare const ACP_PERMISSION_PROMPT_UNAVAILABLE = "ACP_PERMISSION_PROMPT_UNAVAILABLE";
/** The policy needs a person to answer and no person can answer in this run. */
export declare class PermissionPromptUnavailableError extends AcpError {
    constructor();
}
export interface PermissionContext {
    policy: AcpConfig['permissions'];
    nonInteractiveDeny: boolean;
    /** A persistent session driven by a person: the ask policy holds the request instead of failing. */
    interactive: boolean;
}
/** The context of a run from the loaded acp config. */
export declare function permissionContext(config: AcpConfig, interactive: boolean): PermissionContext;
interface PermissionOption {
    optionId: string;
    kind?: string;
}
export interface PermissionParams {
    toolCall?: {
        kind?: string;
    };
    options?: PermissionOption[];
}
export type PermissionVerdict = 'allow' | 'refuse' | 'hold';
/** Verdict for one request. Throws PermissionPromptUnavailableError when the ask policy cannot be answered. */
export declare function decidePermission(params: PermissionParams, context: PermissionContext): PermissionVerdict;
export declare const CANCELLED_PERMISSION_RESULT: {
    outcome: {
        outcome: string;
    };
};
/**
 * Answers the requests of one connection. A held request waits for release(), which cancelHeld() calls when the
 * turn is cancelled. A request the policy cannot answer goes to onFatal, which ends the turn with its error.
 */
export declare class PermissionGate {
    private readonly context;
    private readonly onFatal;
    private readonly held;
    constructor(context: PermissionContext, onFatal: (error: AcpError) => void);
    answer(params: PermissionParams): Promise<unknown>;
    /** Answers every held request as cancelled. */
    cancelHeld(): void;
}
export {};
