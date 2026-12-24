import { type HerdrExecOptions } from "./herdr-session.js";
import type { MailboxNotificationTarget, MailboxTargetOwnership } from "./mailbox-notification-guard.js";
import type { CliAgentType } from "./model-contract.js";
import { type TeamInstanceId, type TmuxServerIdentity } from "./types.js";
import { type ProcessIdentityObservation } from "./team-owner-epoch.js";
import { detectPaneTrustPromptKind, paneHasActiveTask, paneHasTrustPrompt, paneLooksReady, type PaneTrustPromptKind } from "./pane-readiness.js";
export { detectPaneTrustPromptKind, paneHasActiveTask, paneHasTrustPrompt, paneLooksReady, type PaneTrustPromptKind, };
import { type WorkerLaunchAttempt, type WorkerLaunchContext } from "./worker-launch-ack.js";
import type { WorkerBinaryAttestation } from "./binary-attestation.js";
import { isHerdrPaneId as _isHerdrPaneId } from "./pane-id.js";
export type TmuxServerIdentityObservation = "matching" | "dead" | "unknown";
export interface TmuxServerIdentityDependencies {
    tmuxQuery?: (args: string[], options?: {
        timeout?: number;
        stripTmux?: boolean;
    }) => Promise<{
        stdout: string;
        stderr: string;
    }>;
    processIdentity?: (pid: number) => string | null;
    processObservation?: (record: Pick<TmuxServerIdentity, "server_pid" | "process_started_at">) => ProcessIdentityObservation;
}
/** Build the initial empty-server keepalive command queue. */
export declare function buildDetachedTmuxServerKeepaliveArgs(socketPath: string): string[];
/** Where private tmux endpoints are created. */
export declare function privateTmuxSocketDirectory(): string;
/**
 * Keep private tmux endpoint names below Darwin's Unix-domain socket limit.
 * `/tmp` is deliberately used on Darwin/Linux instead of potentially long
 * TMPDIR values. The random suffix prevents a previous endpoint from being
 * mistaken for this invocation.
 */
export declare function buildPrivateTmuxSocketPath(): string;
/**
 * Escape `#` in a value that tmux format-expands itself (for example the
 * `-c` start directory of new-window, split-window and new-session, or the
 * `-T` title of select-pane). Literal arguments are not format-expanded and must not be escaped.
 */
export declare function tmuxFormatEscape(value: string): string;
/**
 * @internal Exported for testing only.
 */
export declare function shellQuote(value: string): string;
/**
 * Quote a string for PowerShell invocation using single-quoted literals.
 * Single quotes in PowerShell prevent variable expansion and subexpression evaluation.
 * Literal apostrophes are escaped by doubling them.
 * @internal Exported for testing only.
 */
export declare function powershellQuote(value: string): string;
/**
 * Capture the selected tmux server's endpoint and strict process incarnation.
 *
 * With no endpoint argument the ambient tmux context is queried once. When an
 * endpoint is supplied, every query is explicitly bound to that socket.
 * Failure is represented as `null` (unknown), never as a synthetic identity.
 */
export declare function captureTmuxServerIdentity(selectedEndpoint?: string, dependencies?: TmuxServerIdentityDependencies): Promise<TmuxServerIdentity | null>;
/**
 * Compare one persisted tmux identity with the process and server currently
 * reachable at its captured socket. Only affirmative process evidence can
 * produce `dead`; all probe failures remain `unknown`.
 */
export declare function observeTmuxServerIdentity(expected: TmuxServerIdentity, dependencies?: TmuxServerIdentityDependencies): Promise<TmuxServerIdentityObservation>;
export interface TmuxServerIdentityGuardOptions {
    processIdentity?: (pid: number) => string | null;
}
/**
 * Read-only server-incarnation guard used inside tmux's `if-shell`
 * condition. Returns a process exit status (0 success, 1 fail closed).
 */
export declare function runTmuxServerIdentityGuard(expected: TmuxServerIdentity, formattedActualServerPid: string, formattedActualSocket?: string, options?: TmuxServerIdentityGuardOptions): 0 | 1;
/**
 * Distinguish a POSIX tmux session from native psmux on Windows. psmux also
 * exports TMUX, but identifies its socket namespace under `/tmp/psmux-*`.
 * @internal Exported for testing only.
 */
export declare function isPosixTmuxSession(): boolean;
/**
 * Generate the tmux server identity guard condition for the native shell.
 * On native Windows and native psmux, generates PowerShell syntax even when
 * OMC's parent process runs under MSYS/Git Bash; psmux independently chooses
 * PowerShell for its `if-shell` implementation. POSIX tmux uses POSIX syntax.
 * @internal Exported for testing only.
 */
export declare function tmuxServerGuardCondition(identity: TmuxServerIdentity): string;
/**
 * Generate POSIX shell syntax for the guard condition.
 * Uses `env -i` to create a clean environment and `< /dev/null` for stdin safety.
 * @internal Exported for testing only.
 */
export declare function tmuxServerGuardConditionPosix(nodePath: string, runtimePath: string, encodedIdentity: string): string;
/**
 * Generate PowerShell syntax for the guard condition.
 * Uses the `&` call operator for invocation in a clean environment.
 * Clears NODE_OPTIONS and other Node-related startup variables to prevent
 * unauthorized module loading before the identity guard runs.
 * Note: The tmux format expansion placeholder `#{pid}` is preserved as-is
 * for tmux to expand it before passing to PowerShell.
 * @internal Exported for testing only.
 */
export declare function tmuxServerGuardConditionPowerShell(nodePath: string, runtimePath: string, encodedIdentity: string): string;
export type TeamMultiplexerContext = "tmux" | "cmux" | "none";
export declare function detectTeamMultiplexerContext(env?: NodeJS.ProcessEnv): TeamMultiplexerContext;
/**
 * True when running on Windows under MSYS2/Git Bash.
 * Tmux panes run bash in this environment, not cmd.exe.
 */
export declare function isUnixLikeOnWindows(): boolean;
export declare function applyMainVerticalLayout(teamTarget: string, options?: {
    required?: boolean;
    tmuxServerIdentity?: TmuxServerIdentity;
}): Promise<void>;
/**
 * A pane id names a cmux surface only inside a cmux session (issue #4816).
 * tmux ids (`%N`) and herdr ids (`w<id>:p<id>`, e.g. `w2FQ:p16`) never do.
 */
export declare function isCmuxSurfaceTarget(value: string | undefined): value is string;
export type TeamPaneProvider = "tmux" | "cmux" | "herdr";
/**
 * Resolve the configured team multiplexer backend: explicit argument wins
 * (callers that already loaded plugin config), then OMC_TEAM_MULTIPLEXER,
 * then team.ops.multiplexer from the plugin config, then tmux.
 */
export declare function resolveTeamMultiplexer(explicit?: "tmux" | "herdr", env?: NodeJS.ProcessEnv): "tmux" | "herdr";
/** Herdr pane ids look like `wN:pM` (workspace-qualified, never `%N`). */
export declare const isHerdrPaneId: typeof _isHerdrPaneId;
/** Herdr team sessions are persisted as `herdr:<workspace_id>`. */
export declare function isHerdrSessionTarget(value: string | undefined | null): boolean;
/**
 * Provider for a persisted team target. The session marker is authoritative;
 * the pane-id grammar disambiguates when only a pane is known. Herdr panes
 * must never fall through to the cmux branch (opaque non-`%` ids).
 */
export declare function providerForTeamTarget(sessionName: string | undefined | null, paneId?: string | null): TeamPaneProvider;
export declare const TMUX_MAILBOX_PANE_ID: RegExp;
export declare const TMUX_MAILBOX_TARGET: RegExp;
type MailboxOwnershipCommand = (args: string[]) => Promise<{
    stdout: string;
    stderr: string;
}>;
export interface MailboxTargetOwnershipDependencies {
    tmuxExec: MailboxOwnershipCommand;
    cmuxExec: MailboxOwnershipCommand;
    /** Injectable Herdr exec (execFile shape) for the Herdr ownership proof. */
    herdrExec?: HerdrExecOptions["execFn"];
    serverIdentityDependencies?: TmuxServerIdentityDependencies;
}
/**
 * Proves that a configured direct-mailbox target still belongs to its exact
 * provider target. This performs read-only provider queries and never touches
 * a candidate pane/surface.
 */
export declare function verifyTeamTargetOwnership(target: MailboxNotificationTarget, dependencies?: MailboxTargetOwnershipDependencies): Promise<MailboxTargetOwnership>;
export type DirectMailboxEffectResult = {
    kind: "not_attempted";
    reason: string;
} | {
    kind: "confirmed";
    transport: "tmux_send_keys";
    reason: "worker_pane_notified" | "leader_pane_notified";
} | {
    kind: "attempted_unconfirmed";
    transport: "tmux_send_keys";
    reason: "notification_delivery_uncertain";
    cause: "returned_false" | "threw";
};
export interface DirectMailboxEffectDependencies {
    sendWorker: typeof sendToWorker;
    sendLeader: typeof injectToLeaderPane;
    serverIdentityDependencies?: TmuxServerIdentityDependencies;
}
/**
 * Direct-mailbox-only adapter. Once the public boolean transport has been
 * called, a false result or exception is conservatively treated as uncertain.
 */
export declare function invokeDirectMailboxEffect(target: MailboxNotificationTarget, message: string, dependencies?: DirectMailboxEffectDependencies): Promise<DirectMailboxEffectResult>;
export type TeamSessionMode = "split-pane" | "dedicated-window" | "detached-session";
export interface TeamSession {
    sessionName: string;
    leaderPaneId: string;
    workerPaneIds: string[];
    sessionMode: TeamSessionMode;
    /** Present only for tmux-backed sessions; CMUX must not receive a fake one. */
    tmuxServerIdentity?: TmuxServerIdentity;
}
export interface TeamSessionCreationEvidence {
    provider: "tmux" | "cmux";
    operation: string;
    rawOutput: string;
    stderr: string;
    /** Diagnostic only; never treated as a persisted server identity. */
    socketPath?: string;
    tmuxServerIdentity?: TmuxServerIdentity;
}
/**
 * Raised when startup created native resources but identity-bound rollback
 * could not prove that every resource was removed. Callers must retain the
 * pending lifecycle state and use `partialSession` as cleanup evidence; they
 * must not declare the team cleaned from the error message alone.
 * `cleanupStatus` is explicitly set to `verified` only when an enclosing
 * rollback boundary proves removal; absent/unknown status is fail-closed.
 */
export declare class TeamSessionCreationError extends Error {
    readonly partialSession: TeamSession;
    readonly creationEvidence?: TeamSessionCreationEvidence;
    cleanupStatus: "verified" | "unknown";
    constructor(message: string, partialSession: TeamSession, creationEvidence?: TeamSessionCreationEvidence);
}
export interface CreateTeamSessionOptions {
    newWindow?: boolean;
    /** Team multiplexer backend; defaults to config/env resolution inside. */
    multiplexer?: "tmux" | "herdr";
}
export interface WorkerPaneConfig {
    teamName: string;
    workerName: string;
    /** Required for owned launches; omitted by legacy inline/non-owned panes. */
    instanceId?: TeamInstanceId;
    envVars: Record<string, string>;
    launchBinary?: string;
    launchArgs?: string[];
    /** @deprecated Prefer launchBinary + launchArgs for safe argv handling */
    launchCmd?: string;
    cwd: string;
    provider?: CliAgentType;
    launchBootstrapPath?: string;
    launchStateCwd?: string;
    launchContext?: WorkerLaunchContext;
    launchAttempt?: WorkerLaunchAttempt;
    /** Current-launch binary attestation, present when OMC_WORKER_BINARY_ATTEST is on. */
    binaryAttestation?: WorkerBinaryAttestation;
    /** Captured tmux server binding for owned pane delivery. */
    tmuxServerIdentity?: TmuxServerIdentity;
}
export declare function getDefaultShell(): string;
/** Shell + rc file pair used for worker pane launch */
export interface WorkerLaunchSpec {
    shell: string;
    rcFile: string | null;
}
/** Try a list of shell paths; return first existing path or PATH-discovered binary with its rcFile, or null */
export declare function resolveShellFromCandidates(paths: string[], rcFile: string): WorkerLaunchSpec | null;
/** Check if shellPath is a supported shell (zsh/bash) that exists on disk */
export declare function resolveSupportedShellAffinity(shellPath?: string): WorkerLaunchSpec | null;
/**
 * Resolve the shell and rc file to use for worker pane launch.
 *
 * Priority:
 *   1. MSYS2/Windows → /bin/sh (no rcFile)
 *   2. shellPath (from $SHELL) if zsh or bash and binary exists
 *   3. ZSH candidates
 *   4. BASH candidates
 *   5. Fallback: /bin/sh
 */
export declare function buildWorkerLaunchSpec(shellPath?: string): WorkerLaunchSpec;
export declare function redactBoundedDiagnostic(error: unknown, maxLength?: number): string;
export declare function paneCurrentCommandLooksReady(command: string): boolean;
export interface WaitForShellReadyOptions {
    timeoutMs?: number;
    pollIntervalMs?: number;
    tmuxServerIdentity?: TmuxServerIdentity;
}
export declare function resolveTeamShellReadyTimeoutMs(env?: NodeJS.ProcessEnv, explicitTimeoutMs?: number): number;
export declare function resolveTeamStartSubmitTimeoutMs(env?: NodeJS.ProcessEnv, explicitTimeoutMs?: number): number;
export interface WorkerPaneShell {
    /** Shell command argv appended to new-session/new-window/split-window. */
    args: string[];
    /** Private file carrying passthrough values; the pane shell sources and deletes it. */
    envFile: string | null;
}
export declare function workerPaneShellCommand(): WorkerPaneShell;
export declare function buildWorkerStartCommand(config: WorkerPaneConfig): string;
/** Validate tmux is available. Throws with install instructions if not. */
export declare function validateTmux(hasTmuxContext?: boolean): void;
/** Sanitize name to prevent tmux command injection (alphanum + hyphen only) */
export declare function sanitizeName(name: string): string;
/** Build session name: "omc-team-{teamName}-{workerName}" */
export declare function sessionName(teamName: string, workerName: string): string;
/** @deprecated Use isWorkerAlive() with pane ID instead */
/** Check if a session exists */
export declare function isSessionAlive(teamName: string, workerName: string): boolean;
/** List all active worker sessions for a team */
export declare function listActiveSessions(teamName: string): string[];
/**
 * Create a tmux team topology for a team leader/worker layout.
 *
 * When running inside a classic tmux session, creates splits in the CURRENT
 * window so panes appear immediately in the user's view. When options.newWindow
 * is true, creates a detached dedicated tmux window first and then splits worker
 * panes there.
 *
 * When running inside cmux (CMUX_SURFACE_ID without TMUX), creates native
 * cmux splits from the current surface. When running in a plain terminal, falls
 * back to a detached tmux session. Returns sessionName in "session:window" form
 * for tmux and "cmux:<workspace>" form for cmux.
 *
 * Layout: leader pane on the left, worker panes stacked vertically on the right.
 * IMPORTANT: Uses pane IDs (%N format) not pane indices for stable targeting.
 */
/**
 * Split a new worker pane off `splitTarget`, honoring the active multiplexer.
 *
 * Under cmux a worker MUST be a native cmux surface (UUID), not a tmux pane id
 * (`%N`). Otherwise spawnWorkerInPane()/waitForShellReady() classify the worker
 * as a tmux pane, poll tmux for shell readiness, and time out after 5s with
 * `worker_start_shell_not_ready` — abandoning the worker's git worktree.
 * createTeamSession() already branches this way for panes created up front; the
 * on-demand worker spawns in both team runtimes must do the same. (#3267)
 */
export interface WorkerPaneSplitEvidence {
    commandSucceeded: boolean;
    provider: TeamPaneProvider;
    splitTarget: string;
    direction: "right" | "down";
    rawOutput: string;
    stderr: string;
    paneId: string | null;
    /** Present only when the split was created on tmux. */
    tmuxServerIdentity?: TmuxServerIdentity;
}
export interface WorkerPaneOwnership {
    provider: WorkerPaneSplitEvidence["provider"];
    providerTarget: string;
    paneId: string;
    splitTarget: string;
    leaderPaneId: string;
    reservedPaneIds: readonly string[];
    source: "split" | "adopted";
    /** Required for tmux ownership; absent for CMUX surfaces. */
    tmuxServerIdentity?: TmuxServerIdentity;
}
export type WorkerPaneOwnershipResult = {
    ok: true;
    ownership: WorkerPaneOwnership;
} | {
    ok: false;
    reason: "split_failed" | "pane_id_missing" | "pane_id_malformed" | "leader_alias" | "split_target_alias" | "reserved_worker_alias" | "pane_foreign" | "pane_membership_unavailable" | "tmux_server_identity_missing" | "tmux_server_identity_mismatch" | "tmux_server_identity_unknown";
};
export interface StartupPaneContext {
    ownership: WorkerPaneOwnership;
    attempt: WorkerLaunchAttempt;
    provider: CliAgentType;
}
export declare function proveWorkerPaneOwnership(evidence: WorkerPaneSplitEvidence, constraints: {
    providerTarget: string;
    leaderPaneId: string;
    reservedPaneIds: readonly string[];
    requireNewFromSplitTarget?: boolean;
    tmuxServerIdentity?: TmuxServerIdentity;
}): WorkerPaneOwnershipResult;
export declare function adoptWorkerPaneOwnership(input: {
    provider: WorkerPaneSplitEvidence["provider"];
    providerTarget: string;
    paneId: string;
    leaderPaneId: string;
    reservedPaneIds: readonly string[];
    dependencies?: MailboxTargetOwnershipDependencies;
    tmuxServerIdentity?: TmuxServerIdentity;
    serverIdentityDependencies?: TmuxServerIdentityDependencies;
}): Promise<WorkerPaneOwnershipResult>;
export declare function workerPaneBelongsToProviderTarget(input: {
    provider: WorkerPaneSplitEvidence["provider"];
    providerTarget: string;
    paneId: string;
    tmuxServerIdentity?: TmuxServerIdentity;
    dependencies?: MailboxTargetOwnershipDependencies;
}, dependencies?: MailboxTargetOwnershipDependencies): Promise<boolean>;
/** Owned variant of pane membership; tmux queries never reconnect by name. */
export declare function workerPaneBelongsToOwnedProviderTarget(input: {
    provider: WorkerPaneSplitEvidence["provider"];
    providerTarget: string;
    paneId: string;
    tmuxServerIdentity?: TmuxServerIdentity;
    dependencies?: MailboxTargetOwnershipDependencies;
    serverIdentityDependencies?: TmuxServerIdentityDependencies;
}): Promise<boolean>;
export declare function splitTeamWorkerPaneWithEvidence(splitTarget: string, direction: "right" | "down", cwd: string, provider?: WorkerPaneSplitEvidence["provider"], tmuxServerIdentity?: TmuxServerIdentity, serverIdentityDependencies?: TmuxServerIdentityDependencies, herdrWorkspaceId?: string): Promise<WorkerPaneSplitEvidence>;
/**
 * Darwin strict identity comes only from the contained-fs native addon (no
 * sysctl/ps fallback), so a missing addon is the common cause of an unavailable
 * probe there. Name it and the build command instead of a bare error code.
 */
export declare function strictIdentityUnavailableError(platform: NodeJS.Platform, loadNative?: () => unknown): Error;
export declare function createTeamSession(teamName: string, workerCount: number, cwd: string, options?: CreateTeamSessionOptions): Promise<TeamSession>;
/**
 * Spawn a CLI agent in a specific pane.

 * Worker startup: env OMC_TEAM_WORKER={teamName}/workerName shell -lc "exec agentCmd"
 */
export declare function spawnWorkerInPane(sessionName: string, paneId: string, config: WorkerPaneConfig): Promise<void>;
export declare function spawnOwnedWorkerInPane(sessionName: string, ownership: WorkerPaneOwnership, config: WorkerPaneConfig): Promise<StartupPaneContext>;
export type PaneCaptureObservation = {
    ok: true;
    captured: string;
} | {
    ok: false;
    error: string;
};
export declare function captureTeamPane(paneId: string, options?: {
    joinWrappedLines?: boolean;
    tmuxServerIdentity?: TmuxServerIdentity;
}): Promise<string>;
/** Capture an owned pane only while the original tmux incarnation matches. */
export declare function captureOwnedTeamPane(ownership: WorkerPaneOwnership, options?: {
    joinWrappedLines?: boolean;
}): Promise<string>;
export declare function sendTeamPaneKey(paneId: string, key: string, tmuxServerIdentity?: TmuxServerIdentity): Promise<void>;
/** Test seams for the pane process tree functions; production callers pass none. */
export interface PaneProcessTreeDependencies {
    readProcessRecords?: () => Promise<Map<number, {
        ppid: number;
    }>>;
    processIdentity?: (pid: number) => string | null;
    killProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
    sleep?: (ms: number) => Promise<void>;
}
/** The descendants of a pane's root process with the start identity each had when the process table was read. */
export interface PaneProcessTree {
    panePid: number;
    /** Breadth first from the pane's root process: the reverse order is deepest first. */
    pids: number[];
    startIdentities: Map<number, string | null>;
}
/**
 * Opt-in (`OMC_TEAM_KILL_PANE_TREE=1`), first half: reads the descendants of the
 * pane's root process, found by parent PID regardless of session or process
 * group, and the process start identity of each (a descendant is kept only
 * when a second read of the process table shows the parent it had in the
 * first and that parent is the pane's root process or a descendant kept in the
 * same way, so a PID reused in between is not recorded, nor is a process below
 * one that was replaced, and only when the pane's root process is, after those
 * reads, still the same live process it was at the start, with a readable start
 * identity). It only reads and signals nothing, so a caller can take it before an
 * action that detaches descendants from the pane (the termination of the
 * worker's provider) and hand it to `terminatePaneProcessTree` later. Returns null, before any tmux or `ps`
 * call, when the variable is not `1`; also null when nothing can be read or
 * the pane has no descendants.
 */
export declare function capturePaneProcessTree(identity: TmuxServerIdentity, paneId: string, dependencies?: PaneProcessTreeDependencies): Promise<PaneProcessTree | null>;
/**
 * Second half: terminates the descendants captured by `capturePaneProcessTree`.
 * A PID is signalled only when its process start identity was readable when the
 * tree was captured and is the same now, so a PID that was reused in between,
 * or that exited, is never hit, and a PID whose identity cannot be read is
 * skipped. The descendants that pass get SIGTERM, deepest first; the ones still
 * alive with an unchanged identity after 2 seconds get SIGKILL. The pane's root
 * process and this process are never signalled. A PID reused in the remaining
 * windows is still possible: each identity check and the signal that follows
 * are not atomic (no pidfd). Errors are swallowed so that the pane kill still
 * runs.
 */
export declare function terminatePaneProcessTree(tree: PaneProcessTree | null, dependencies?: PaneProcessTreeDependencies): Promise<void>;
/**
 * Opt-in (`OMC_TEAM_KILL_PANE_TREE=1`): before a tmux pane is killed, terminate
 * every descendant process of the pane's root process (see
 * `capturePaneProcessTree` and `terminatePaneProcessTree`). Callers that end
 * the pane's provider first take the capture before that step and terminate
 * after it, because a descendant that left the provider's process group is no
 * longer below the pane's root once the provider is gone.
 */
export declare function killWorkerPaneProcessTree(identity: TmuxServerIdentity, paneId: string, dependencies?: PaneProcessTreeDependencies): Promise<void>;
export declare function killOwnedWorkerPane(ownership: WorkerPaneOwnership): Promise<void>;
export interface WaitForPaneReadyOptions {
    timeoutMs?: number;
    pollIntervalMs?: number;
    attemptAlreadyFenced?: boolean;
    provider?: CliAgentType;
    tmuxServerIdentity?: TmuxServerIdentity;
}
export declare function waitForPaneReady(paneId: string, opts?: WaitForPaneReadyOptions): Promise<boolean>;
/**
 * @internal Exported for testing only.
 */
export declare function paneCopyModeObservation(paneId: string, tmuxServerIdentity?: TmuxServerIdentity): Promise<boolean | null>;
export type StartupPaneReadyResult = {
    ok: true;
} | {
    ok: false;
    reason: "attempt_inactive" | "ownership_mismatch" | "copy_mode" | "copy_mode_unknown" | "capture_failed" | "selector_unsupported" | "selector_persistent" | "cursor_workspace_untrusted" | "codex_workspace_untrusted" | "codex_resume_picker_active" | "claude_bypass_permissions_consent_required" | "claude_onboarding_required" | "pane_busy" | "provider_exited" | "readiness_timeout";
};
export declare function startupProviderExited(context: StartupPaneContext): Promise<boolean>;
export declare function waitForStartupPaneReady(context: StartupPaneContext, opts?: WaitForPaneReadyOptions): Promise<StartupPaneReadyResult>;
export declare function deliverStartupInbox(context: StartupPaneContext, message: string, options?: {
    attemptAlreadyFenced?: boolean;
}): Promise<{
    ok: true;
    kind: "attempted_unconfirmed";
} | {
    ok: false;
    reason: string;
}>;
/**
 * Outcome of a startup-inbox resubmit probe:
 * - `resubmitted` — the trigger was still visibly pending and Enter was re-sent.
 * - `pane_busy` — the owned pane shows an active task: the worker consumed the
 *   trigger and is working, so resubmitting would duplicate the inbox. Callers
 *   must keep waiting for startup evidence instead of tearing the launch down.
 * - `unavailable` — the pane cannot be re-submitted into (inactive attempt,
 *   exited provider, copy mode, capture failure, selector, or the trigger
 *   text is gone).
 */
export type StartupInboxResubmitOutcome = "resubmitted" | "pane_busy" | "unavailable";
/**
 * Read-only observation of the pane after the startup trigger was delivered.
 * `busy` is the only state that can extend the evidence wait; all other
 * outcomes fail closed to the normal final recheck. This probe intentionally
 * never inspects or mutates the input buffer, so it cannot resubmit Enter.
 */
export type StartupPaneActivity = "busy" | "idle" | "dead" | "unknown";
export declare function probeStartupPaneActivity(context: StartupPaneContext, options?: {
    attemptAlreadyFenced?: boolean;
}): Promise<StartupPaneActivity>;
export declare function retryStartupInboxSubmit(context: StartupPaneContext, message: string, options?: {
    attemptAlreadyFenced?: boolean;
}): Promise<StartupInboxResubmitOutcome>;
export declare function shouldAttemptAdaptiveRetry(args: {
    paneBusy: boolean;
    latestCapture: string | null;
    message: string;
    paneInCopyMode: boolean;
    retriesAttempted: number;
}): boolean;
/**
 * Send a short trigger message to a worker via tmux send-keys.
 * Uses robust C-m double-press with delays to ensure the message is submitted.
 * Detects and auto-dismisses trust prompts. Handles busy panes with queue semantics.
 * Message must be < 200 chars.
 * Returns false on error (does not throw).
 */
export declare function sendToWorker(_sessionName: string, paneId: string, message: string, tmuxServerIdentity?: TmuxServerIdentity): Promise<boolean>;
/**
 * Inject a status message into the leader Claude pane.
 * The message is typed into the leader's input, triggering a new conversation turn.
 * Prefixes with [OMC_TMUX_INJECT] marker to distinguish from user input.
 * Returns false on error (does not throw).
 */
export declare function injectToLeaderPane(sessionName: string, leaderPaneId: string, message: string, tmuxServerIdentity?: TmuxServerIdentity): Promise<boolean>;
/**
 * Check if a worker pane is still alive.
 * Uses pane ID for stable targeting (not pane index).
 */
export type WorkerPaneLiveness = "alive" | "dead" | "unknown";
export declare function getWorkerLiveness(paneId: string): Promise<WorkerPaneLiveness>;
/**
 * Liveness bound to the original tmux server. A positively dead original
 * process means its panes are absent without querying a replacement server.
 */
export declare function getOwnedWorkerLiveness(ownership: WorkerPaneOwnership, dependencies?: TmuxServerIdentityDependencies): Promise<WorkerPaneLiveness>;
export declare function isWorkerAlive(paneId: string): Promise<boolean>;
/**
 * Normalize only the response form published for a detached session.  A
 * detached `new-session -P` record is represented as `session:<window_index>`
 * (the real first window, which follows the user's tmux base-index), while
 * session inventory stores the native session name without a window suffix.
 * Split/dedicated-window callers must not use this normalization.
 */
export declare function normalizeDetachedSessionTarget(sessionName: string): string | null;
export type TeamSessionTargetPresence = {
    kind: "owned";
} | {
    kind: "absent";
} | {
    kind: "present_unowned";
} | {
    kind: "unknown";
};
/**
 * Observe whether the recorded team session/window still belongs to this
 * incarnation. Absence is a positive cleanup proof; a still-present target
 * without the recorded leader pane is not.
 */
export declare function observeTeamSessionTargetPresence(args: {
    sessionName: string;
    sessionMode: Exclude<TeamSessionMode, "split-pane">;
    leaderPaneId: string;
    tmuxServerIdentity?: TmuxServerIdentity;
}): Promise<TeamSessionTargetPresence>;
/**
 * Kill the team tmux session or just the worker panes, depending on how the
 * team was created.
 *
 * - split-pane: kill only worker panes; preserve the leader pane and user window.
 * - dedicated-window: kill the owned tmux window.
 * - detached-session: kill the fully owned tmux session.
 */
export declare function killTeamSession(sessionName: string, workerPaneIds?: string[], leaderPaneId?: string, options?: {
    sessionMode?: TeamSessionMode;
    tmuxServerIdentity?: TmuxServerIdentity;
    /** True only when this run created the dedicated window itself. */
    windowCreatedByCaller?: boolean;
    /** Native `#{window_id}` recorded when this run created the window. */
    createdWindowId?: string;
}): Promise<boolean>;
