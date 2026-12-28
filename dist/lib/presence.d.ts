/**
 * User presence: is the person at the terminal, or away from it?
 *
 * Measures the input idle time of the machine the user sits at. The source is
 * replaceable: an external command (for example one that reads a laptop's idle
 * time over ssh), tmux client activity, or the local idle time on macOS, X11
 * and Windows. Notifications use the state to skip events while the user is at
 * the terminal, and hooks can add the state to the model context.
 *
 * The model follows openclaw docs/nodes/presence.md (MIT); no code is copied.
 */
export type PresenceState = "active" | "away" | "unknown";
export interface PresenceReading {
    state: PresenceState;
    idleSeconds?: number;
    source: string;
}
/** Runs a program without a shell and returns its stdout; rejects on failure or timeout. */
export type PresenceCommandRunner = (file: string, args: string[], options: {
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
}) => Promise<string>;
export interface ReadPresenceOptions {
    env?: NodeJS.ProcessEnv;
    run?: PresenceCommandRunner;
    platform?: NodeJS.Platform;
    nowMs?: number;
    /** Total time for all sources of one reading; each source gets what is left. */
    budgetMs?: number;
}
export interface PresenceHintOptions extends ReadPresenceOptions {
    /** Directory holding the per-session record; the file is `presence-<sessionId>.json`. */
    stateDir: string;
    sessionId: string;
    /** Emit the line even when the state equals the last recorded one (session start). */
    force?: boolean;
}
/** Budget of the one reading a session-end job takes in its worker, before its callback and notification actions. */
export declare const SESSION_END_READ_BUDGET_MS = 1500;
/** Environment a notification process needs to take a presence reading (no hint switch: notify() does not read it). */
export declare const PRESENCE_ENVIRONMENT_KEYS: readonly ["OMC_PRESENCE_GATE", "OMC_PRESENCE_CMD", "OMC_PRESENCE_ACTIVE_SECONDS", "OMC_PRESENCE_SKIP_EVENTS", "OMC_PRESENCE_PROFILE_ACTIVE", "OMC_PRESENCE_PROFILE_AWAY"];
/** Default runner: execFile with no shell, so the arguments are passed as they are. */
export declare const runPresenceCommand: PresenceCommandRunner;
/**
 * Reads the presence of the user. Sources are tried in order; one that fails,
 * times out or is missing passes to the next. When none answers, the state is
 * `unknown`, and the caller treats it as "not at the terminal".
 */
export declare function readPresence(options?: ReadPresenceOptions): Promise<PresenceReading>;
/** Gate switch: OMC_PRESENCE_GATE=1. */
export declare function presenceGateEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * Events the gate may skip while the user is active.
 * OMC_PRESENCE_SKIP_EVENTS is a comma-separated list; default `session-idle`.
 */
export declare function presenceSkipEvents(env?: NodeJS.ProcessEnv): ReadonlySet<string>;
/** Environment a process needs to take a presence reading: the switches, and the inputs of the tmux, X11 and ssh sources. Empty without a switch. */
export declare function presenceEnvironmentKeys(env?: NodeJS.ProcessEnv): string[];
/** Whether a session-end action needs the job's reading: a profile choice without OMC_NOTIFY_PROFILE (callback, notification), or the gate on session-end (notification). */
export declare function sessionEndPresenceNeeded(actionName: "callback" | "notification"): boolean;
/** Whether the presence gate skips an event for a reading: the gate is on, the event is listed, and the user is `active`. */
export declare function presenceGateSkips(event: string, state: PresenceState): boolean;
/** The session-end reading: at most SESSION_END_READ_BUDGET_MS, and never past the job deadline. */
export declare function readSessionEndPresence(deadlineAt: number): Promise<PresenceReading>;
/** Profile choice by presence applies only when both profile names are set. */
export declare function presenceProfilesConfigured(env?: NodeJS.ProcessEnv): boolean;
/** Profile for a presence state; `unknown` keeps the default configuration. */
export declare function presenceProfileForState(state: PresenceState, env?: NodeJS.ProcessEnv): string | undefined;
/** Hint switch: OMC_PRESENCE_HINT=1. */
export declare function presenceHintEnabled(env?: NodeJS.ProcessEnv): boolean;
export interface PresenceHintCheck {
    /** The line for the model context, or "" when nothing should be added. */
    line: string;
    /**
     * Records the reading for this session. Call it only after the output that
     * carries `line` has been written: a line that was dropped is then due again.
     */
    commit: () => void;
}
/**
 * Hint line for the model context, with the commit that records the reading.
 * The line is `user_presence=<state>` with no times and no names, so it stays
 * byte-identical while the state does not change. Without `force`, it is
 * returned only when the state differs from the one recorded for this session.
 * A recorded reading younger than HINT_REUSE_MS is reused, so a prompt does not
 * start the source again.
 */
export declare function presenceHintCheck(options: PresenceHintOptions): Promise<PresenceHintCheck>;
/** The hint line, recorded at once. Callers that write the line later use presenceHintCheck. */
export declare function presenceHint(options: PresenceHintOptions): Promise<string>;
export type ScreenState = "locked" | "unlocked" | "unknown";
export interface ScreenLockReading {
    state: ScreenState;
}
/**
 * Screen state for the handoff gate. Linux: loginctl LockedHint of the session. macOS: ioreg lists
 * CGSSessionScreenIsLocked while the screen is locked. Other platforms and probes that fail report `unknown`. The
 * answer is reused for LOCK_CACHE_MS.
 */
export declare function readScreenLock(platform?: NodeJS.Platform): ScreenLockReading;
/** True when the shell command exits with status 0. */
export declare function presenceCommandOk(command: string): boolean;
