/**
 * Start and stop of background sessions on behalf of an external controller. The checks run in this order, and each
 * refusal is a stable code: the prompt, the permission mode, the root, the directory, the trust, the profile, the
 * idempotency key, the pool ceiling. Only then the session starts.
 */
export declare const PERMISSION_MODES: readonly ["default", "acceptEdits", "plan", "auto", "dontAsk"];
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export interface StartArgs {
    cwd?: unknown;
    prompt?: unknown;
    name?: unknown;
    model?: unknown;
    profile?: unknown;
    permission_mode?: unknown;
    deny_instead_of_prompting?: unknown;
    idempotency_key?: unknown;
    worktree?: unknown;
}
export interface StartedSession {
    key: string;
    id: string;
    name: string;
    cwd: string;
    profile: string | null;
    settingsPath: string;
    /** True when the idempotency key named a session that was already started: nothing was started now. */
    replayed: boolean;
}
/** The roots a directory may start in: OMC_COORDINATOR_MCP_ROOTS, separated like PATH. Empty means no directory is allowed. */
export declare function allowedRoots(env: NodeJS.ProcessEnv): string[];
export declare function assertUnderRoots(cwd: string, env: NodeJS.ProcessEnv): void;
export declare function startSession(args: StartArgs, env: NodeJS.ProcessEnv): Promise<StartedSession>;
export declare function stopSession(session: string, env: NodeJS.ProcessEnv): {
    stopped: true;
    id: string;
    key: string;
};
