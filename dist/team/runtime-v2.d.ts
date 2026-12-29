/**
 * Event-driven team runtime v2 — replaces the polling watchdog from runtime.ts.
 *
 * Runtime selection:
 * - Default: v2 enabled
 * - Native CLI jobs reject the legacy opt-out before startup effects.
 * NO done.json polling. Completion is detected via:
 * - CLI API lifecycle transitions (claim-task, transition-task-status)
 * - Event-driven monitor snapshots
 * - Worker heartbeat/status files
 *
 * Preserves: sentinel gate, circuit breaker, failure sidecars.
 * Removes: done.json watchdog loop, sleep-based polling.
 *
 * Architecture mirrors runtime.ts: startTeam, monitorTeam, shutdownTeam,
 * assignTask, resumeTeam as discrete operations driven by the caller.
 */
import { type TeamRoutingState } from "./routing-state.js";
import { type TrustLevel } from "./track-record.js";
import type { TeamConfig, TeamManifestV2, TeamInstanceBinding, TeamInstanceId, TmuxServerIdentity, TeamTask, TeamTaskDelegationPlan, WorkerInfo, WorkerLaunchDescriptor, TaskRecoveryRequeueSidecar, WorkerStatus, WorkerHeartbeat } from "./types.js";
import type { TeamPhase } from "./phase-controller.js";
import type { CliAgentType } from "./model-contract.js";
import { resolveExternalModelsDefaults } from "./model-contract.js";
import { type StartupPaneContext, type StartupPaneActivity, type StartupInboxResubmitOutcome, type WorkerPaneLiveness, type WorkerPaneOwnership, type TeamSessionMode } from "./tmux-session.js";
import { type TeamWorktreeMode } from "./git-worktree.js";
export { resolveLeaderBranch } from "./git-worktree.js";
import type { CanonicalTeamRole, CliHome, PluginConfig, RoleAssignment, TeamRoleAssignmentSpec } from "../shared/types.js";
import { buildResolvedRoutingSnapshot } from "./stage-router.js";
import { type CliWorkerOutputPayload } from "./cli-worker-contract.js";
import { type RecoveryDurableOutcome } from "./recovery-request-store.js";
import { type RecoverDeadWorkerOwnerInput } from "./runtime-owner-client.js";
import { type RecoverySagaInput } from "./recovery-saga.js";
export declare function buildStartupInboxTrigger(cwd: string, teamName: string, workerName: string, attemptId: string, platform?: NodeJS.Platform): string;
import type { RecoverDeadWorkerV2Result } from "./types.js";
import { type RecoveryActivationGate } from "./worker-activation-gate.js";
export interface RecoverDeadWorkerV2Options {
    workerName: string;
    requestId?: string;
    /** Persistent callers provide the original team incarnation. */
    instanceId?: TeamInstanceId;
    timeoutMs?: number;
}
export interface RuntimeOwnerRecoveryClient {
    requestRuntimeOwnerRecovery(input: {
        requestId: string;
        cwd: string;
        teamName: string;
        workerName: string;
        instanceId: TeamInstanceId;
        timeoutMs?: number;
    }): Promise<RecoverDeadWorkerV2Result>;
}
/** Runtime integration point; production may bind its owner client after startup. */
export declare function setRuntimeOwnerRecoveryClient(client: RuntimeOwnerRecoveryClient | undefined): void;
/** Queue recovery with the runtime owner; this process never runs the owner saga. */
export declare function recoverDeadWorkerV2(teamName: string, cwd: string, { workerName, requestId, instanceId: expectedInstanceId, timeoutMs, }: RecoverDeadWorkerV2Options): Promise<RecoverDeadWorkerV2Result>;
/** Reads only the canonical durable terminal result for a request. */
export declare function readRecoverDeadWorkerV2Result(requestId: string, cwd?: string): Promise<RecoverDeadWorkerV2Result | null>;
/** Compatibility/internal reader that may return an in-progress durable outcome. */
export declare function readRecoverDeadWorkerV2Outcome(cwd: string, requestId: string): RecoveryDurableOutcome | null;
export interface AutoMergeServiceInput {
    teamName: string;
    cwd: string;
    instanceId: string;
    workspaceRoot: string;
    serviceGeneration: number;
    serviceAttemptId: string;
}
type UnmergedWork = Array<{
    workerName: string;
    reason: string;
}>;
type ServiceDescriptor = NonNullable<TeamConfig["service_descriptor"]>;
/**
 * Durable status of the merge service, kept in the team root. `pid` is the service process.
 * The shutdown writes `drain_requested`; the service writes `drained` once its flush is done.
 */
export interface AutoMergeServiceStatus {
    pid: number;
    /** Start identity of `pid`, so a reused pid is not taken for the service. */
    processStartedAt?: string;
    serviceGeneration: number;
    serviceAttemptId: string;
    state: "starting" | "ready" | "unsynced" | "drain_requested" | "drained" | "ended";
    unmerged: UnmergedWork;
    /** Why the service is not ready, or why it ended without merging. */
    reason?: string;
    updatedAt?: string;
}
export type AutoMergeServiceFlush = {
    state: "drained";
    unmerged: UnmergedWork;
} | {
    state: "not_running";
} | {
    state: "timeout";
};
/** Retry gap after `failures` failed polls: doubles from the poll interval and stops at 30 s. */
export declare function autoMergeServiceRetryDelayMs(pollIntervalMs: number, failures: number): number;
/**
 * What the durable state asks of this service. A shutdown in progress does not end it, because the
 * shutdown can still roll back; only its drain request does. A stopped team, or another generation, is decided here too.
 */
export declare function decideAutoMergeService(config: TeamConfig, input: AutoMergeServiceInput, drainRequested: boolean): "active" | "closing" | "superseded";
/**
 * Shutdown side: waits for the live service of this generation to flush. A receipt of another
 * generation never counts, and a dead service ends the wait at once.
 */
export declare function awaitAutoMergeServiceFlush(teamName: string, cwd: string, descriptor: ServiceDescriptor, options?: {
    timeoutMs?: number;
    pollMs?: number;
}): Promise<AutoMergeServiceFlush>;
/** One status line for `omc team status`; undefined when the team never had a merge service. */
export declare function describeAutoMergeService(teamName: string, cwd: string): string | undefined;
/**
 * Shutdown side of the merge service, run before worktree cleanup. A service in another process flushes on
 * request and the shutdown waits for its receipt. Without a live service, or past the wait, the unmerged worker
 * branches are named; the worktree cleanup refuses to remove a branch that holds commits only on its ref.
 */
export declare function flushAutoMergeServiceAtShutdown(teamName: string, cwd: string, config: TeamConfig | null | undefined): Promise<Array<{
    workerName: string;
    branch: string;
    reason: string;
}>>;
export type AutoMergeHandOff = {
    ready: true;
} | {
    ready: false;
    reason: string;
};
/**
 * Hands the merge service of a freshly started team to a detached owner, so
 * `omc team --auto-merge` returns while merging goes on. The launcher drains and
 * releases its own service first, so only one process merges at a time.
 */
export declare function handOffAutoMergeService(teamName: string, cwd: string, instanceId: string): Promise<AutoMergeHandOff>;
/**
 * Detached auto-merge owner. It keeps the merge service of one durable generation. It drains and ends when the
 * team is closed (stopped, removed, or a drain requested by the shutdown); it ends without merging when another
 * generation owns the team. A failed state read is transient: it retries and does not end the service.
 */
export declare function runAutoMergeServiceLoop(input: AutoMergeServiceInput, options?: {
    pollIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
}): Promise<void>;
export declare function reconcileCommittedTeamServices(config: TeamConfig, cwd: string): Promise<"synced" | "repair_required">;
export { isRuntimeV2Enabled } from "./runtime-flags.js";
export interface TeamStartupFailure {
    worker: string;
    reason: string;
    /** One claim-task error line from the owned pane. Set only for a pane-busy evidence miss. */
    claimError?: string;
    /** A fixed code for a known provider error read from the owned pane. Set only for provider_exited. */
    providerError?: string;
}
export interface TeamRuntimeV2 {
    teamName: string;
    sanitizedName: string;
    /** Immutable identity for this named team incarnation. */
    instanceId: TeamInstanceId;
    sessionName: string;
    config: TeamConfig;
    cwd: string;
    ownsWindow: boolean;
    /** Workers that launched without startup evidence. Set by startTeamV2. */
    startupFailures?: TeamStartupFailure[];
}
export interface TeamSnapshotV2 {
    teamName: string;
    phase: TeamPhase;
    workers: Array<{
        name: string;
        alive: boolean;
        liveness: WorkerPaneLiveness;
        /** Provider execution health is observed independently of pane transport. */
        providerLiveness: "alive" | "dead" | "unknown";
        status: WorkerStatus;
        heartbeat: WorkerHeartbeat | null;
        assignedTasks: string[];
        working_dir?: string;
        worktree_repo_root?: string;
        worktree_path?: string;
        worktree_branch?: string;
        worktree_detached?: boolean;
        worktree_created?: boolean;
        team_state_root?: string;
        turnsWithoutProgress: number;
    }>;
    tasks: {
        total: number;
        pending: number;
        blocked: number;
        in_progress: number;
        completed: number;
        failed: number;
        items: TeamTask[];
    };
    allTasksTerminal: boolean;
    deadWorkers: string[];
    nonReportingWorkers: string[];
    recommendations: string[];
    performance: {
        list_tasks_ms: number;
        worker_scan_ms: number;
        total_ms: number;
        updated_at: string;
    };
}
export interface ShutdownOptionsV2 {
    force?: boolean;
    ralph?: boolean;
    timeoutMs?: number;
    /** Refuse to operate on a replacement sharing the same team name. */
    instanceId?: TeamInstanceId;
}
export type ShutdownTeamV2Result = {
    outcome: "cleaned";
} | {
    outcome: "preserved";
    reason: "config_missing_cleanup_evidence" | "provider_cleanup_unverified" | "worker_panes_alive" | "worker_pane_liveness_unknown" | "worker_process_reaped_pane_unconfirmed" | "worktrees_preserved";
    workers: string[];
} | {
    outcome: "failed";
    reason: "tmux_cleanup_failed" | "worker_container_cleanup_failed" | "worktree_cleanup_failed" | "state_cleanup_failed";
    detail: string;
};
/**
 * Resolve a per-task routing assignment from the team's routing snapshot.
 *
 * Resolution order:
 *   1. Explicit `task.role` (if present) → normalize alias → snapshot lookup.
 *   2. `routeTaskToRole(subject, description, fallbackRole)` intent inference.
 *   3. Fallback to the `fallbackAgent` round-robin pick if snapshot lookup
 *      fails (role outside canonical vocabulary or snapshot missing).
 *
 * Returns the authoritative primary assignment for the selected route.
 * A missing provider binary is a startup error; routing never changes
 * providers implicitly.
 */
export declare function resolveTaskAssignment(task: {
    subject: string;
    description: string;
    role?: string;
}, resolvedRouting: Record<CanonicalTeamRole, {
    primary: RoleAssignment;
    fallback: RoleAssignment;
}>, roleRoutingConfig: Partial<Record<CanonicalTeamRole, TeamRoleAssignmentSpec>> | undefined, fallbackAgent: CliAgentType): {
    agentType: CliAgentType;
    model: string;
    reasoningEffort?: string;
    role: CanonicalTeamRole | null;
    cliHome?: CliHome;
};
export interface StartTeamV2Config {
    teamName: string;
    /** Caller-supplied identity (CLI/MCP); direct callers may omit it. */
    instanceId?: TeamInstanceId;
    workerCount: number;
    agentTypes: string[];
    tasks: Array<{
        subject: string;
        description: string;
        owner?: string;
        blocked_by?: string[];
        depends_on?: string[];
        role?: string;
        delegation?: TeamTaskDelegationPlan;
        /** Startup routing reads `metadata.risk`; other keys are not persisted. */
        metadata?: Record<string, unknown>;
    }>;
    cwd: string;
    newWindow?: boolean;
    workerRoles?: string[];
    roleName?: string;
    rolePrompt?: string;
    /** Per-role overlay prompts. Mixed-role launches look up by worker role. */
    rolePromptByRole?: Record<string, string>;
    /**
     * Optional pre-loaded plugin config. When omitted, `loadConfig()` is called
     * at startup. Exposed so callers (tests, bridges) can inject a config.
     * The resolved routing snapshot derived from this config is persisted to
     * `TeamConfig.resolved_routing` and is IMMUTABLE for the team's lifetime —
     * subsequent edits to the on-disk config do NOT affect an already-started
     * team (stickiness guarantee per plan AC-10 / R11).
     */
    pluginConfig?: PluginConfig;
    /**
     * v2-only: when true, start the merge orchestrator. Forces worktreeMode to
     * 'named' (worker branches must exist) and rejects 'main'/'master' leader
     * branch. See merge-orchestrator.ts.
     */
    autoMerge?: boolean;
}
/**
 * Build the initial task instruction for v2 workers.
 * Workers use `omc team api` CLI commands for all lifecycle transitions.
 */
export declare function buildV2TaskInstruction(teamName: string, workerName: string, task: {
    subject: string;
    description: string;
}, taskId: string, agentType: CliAgentType, cliOutputContract?: string, prFlowBaseBranch?: string): string;
interface WorkerStartupBaseline {
    taskFingerprint: string | null;
    statusFingerprint: string;
}
export declare function hasCurrentWorkerStartupEvidence(teamName: string, workerName: string, taskId: string, cwd: string, baseline: WorkerStartupBaseline, launchAttemptId: string): Promise<boolean>;
export interface WorkerStartupEvidencePolicy {
    initialBudgetMs: number;
    finalRecheckBudgetMs: number;
    resubmitAttempts: number;
    resubmitBudgetMs: number;
    /** Read-only evidence recheck granted only when the owned pane was observed
     * actively working (the worker demonstrably consumed the startup trigger). */
    engagedPaneRecheckBudgetMs: number;
}
export declare function getWorkerStartupEvidencePolicy(agentType: CliAgentType): WorkerStartupEvidencePolicy;
export declare function waitForStartupEvidenceBudget(hasEvidence: () => Promise<boolean>, budgetMs: number, delayMs?: number, providerExited?: () => Promise<boolean>): Promise<boolean>;
/**
 * Settle worker startup evidence under a provider-aware policy.
 *
 * The resubmit loop exists to recover a lost interactive submit. When the probe
 * reports `pane_busy`, the owned worker demonstrably consumed the trigger and is
 * actively working, so resubmitting would duplicate the inbox and stopping the
 * wait would tear down a healthy provider (issue #3849). In that case the loop
 * stops resubmitting and one bounded read-only engaged-pane recheck runs before
 * the caller's fail-closed teardown. `paneBusy` records that observation and is
 * not startup success. Panes that are idle, wrong, or dead never earn that
 * recheck and keep the existing fast failure path.
 */
export declare function settleStartupEvidence(policy: WorkerStartupEvidencePolicy, waitForCurrentEvidence: (budgetMs: number) => Promise<boolean>, resubmit?: () => Promise<StartupInboxResubmitOutcome>, probeActivity?: () => Promise<StartupPaneActivity>): Promise<{
    settled: boolean;
    paneBusy: boolean;
}>;
/** Last owned-pane line that reports a claim-task failure. Pane text is not startup evidence. */
export declare function claimErrorLineFromPane(captured: string): string | undefined;
export declare function promptModeRecoveryRequiresProgressEvidence(promptMode: boolean, continuationCount: number): boolean;
interface PendingRecoveryPane {
    ownership: WorkerPaneOwnership;
    paneAttemptId: string;
    instanceId: TeamInstanceId;
    worker: WorkerInfo;
    agentType: CliAgentType;
    gate: RecoveryActivationGate;
    promptMode: boolean;
    startupContext?: StartupPaneContext;
}
/**
 * Written before a recovery splits a pane, and again with the pane id once the split proved it. Removed once that pane is
 * dead or carried by the worker row. Until then the pane may be alive and tracked nowhere else, so the owner deadline
 * keeps the recovery active.
 */
export declare function recordRecoveryPaneSplit(input: RecoverDeadWorkerOwnerInput, recoveryId: string, paneAttemptId: string, paneId?: string): Promise<void>;
export declare function clearRecoveryPaneSplit(input: RecoverDeadWorkerOwnerInput, recoveryId: string, paneAttemptId: string): Promise<boolean>;
export declare function buildRecoveryPaneContext(input: RecoverDeadWorkerOwnerInput, sagaInput: RecoverySagaInput, worker: WorkerInfo, descriptor: WorkerLaunchDescriptor, ownership: WorkerPaneOwnership, paneAttemptId: string, instanceId: TeamInstanceId): Promise<PendingRecoveryPane>;
interface RecoveryOwnerFinalizationDeps {
    readRevisionedConfig: (teamName: string, cwd: string) => Promise<{
        config: TeamConfig;
        stateRevision: number;
    } | null>;
    saveConfigAtRevision: (config: TeamConfig, expectedRevision: number, cwd: string, afterCommit?: () => Promise<void> | void, options?: import("./monitor.js").SaveTeamConfigAtRevisionOptions) => Promise<boolean>;
    withConfigLock?: <T>(teamName: string, cwd: string, fn: () => Promise<T> | T) => Promise<T>;
    publishFinal: (input: RecoverDeadWorkerOwnerInput, recoveryId: string, result: RecoverDeadWorkerV2Result) => RecoverDeadWorkerV2Result;
    readDurableContinuation?: (cwd: string, requestId: string, recoveryId: string) => "none" | "selected" | "reserved" | "adopted";
}
export declare function finalizeRecoveryOwnerResult(input: RecoverDeadWorkerOwnerInput, recoveryId: string, result: RecoverDeadWorkerV2Result, deps?: RecoveryOwnerFinalizationDeps): Promise<RecoverDeadWorkerV2Result>;
export declare function selectRecoveryReplayTasks(tasks: TeamTask[], workerName: string, recoveryId: string, committedPaneLiveness: WorkerPaneLiveness | null): TeamTask[];
export declare function resolveCommittedRecoveryManifestSync(readManifest: () => Promise<TeamManifestV2 | null>, expected: {
    workerName: string;
    paneId: string;
    paneAttemptId: string;
    recoveryId: string;
    replacementGeneration: number;
}): Promise<"synced" | "repair_required">;
export declare function resolveCommittedRecoveryPaneAttempt(activeRecovery: TeamConfig["active_recovery"], recoveryId: string, replacementGeneration: number, worker: WorkerInfo): {
    paneId: string;
    paneAttemptId: string;
} | null;
interface BootstrapRecoveryEvidenceWaitOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}
export declare function isExactRecoverySidecar(value: unknown, task: TeamTask, input: RecoverDeadWorkerOwnerInput, active: NonNullable<TeamConfig["active_recovery"]>, replacementGeneration: number, adoptionToken: string): value is TaskRecoveryRequeueSidecar;
/** Establish the exact successor/config binding before a detached owner may execute or maintain. */
export declare function prepareRecoveryOwnerBootstrap(input: RecoverDeadWorkerOwnerInput, waitOptions?: BootstrapRecoveryEvidenceWaitOptions): Promise<void>;
/**
 * Private runtime-owner executor. It never calls the public recovery facade.
 * Attempts of one recovery in this process run one at a time, so no attempt
 * judges state another attempt is still writing.
 */
export declare function executeRecoverDeadWorkerV2Owner(input: RecoverDeadWorkerOwnerInput): Promise<RecoverDeadWorkerV2Result>;
export declare function rollbackStartedNativeWorktreeStartup(args: {
    teamName: string;
    cwd: string;
    cause: unknown;
    sessionName: string;
    leaderPaneId?: string | null;
    workerPaneIds: string[];
    sessionMode: TeamSessionMode;
    tmuxServerIdentity?: TmuxServerIdentity;
    launchedWorkers?: Array<{
        name: string;
        paneId: string;
        launchAttemptId?: string;
        provider: string;
        provenUnspawned?: boolean;
    }>;
    startedContainers: Array<{
        workerName: string;
        descriptor: WorkerLaunchDescriptor;
    }>;
    instance: TeamInstanceBinding;
}): Promise<void>;
/** Inputs `resolveTeamStartupPlan` reads; the caller supplies them, so the plan touches no ambient state. */
export interface TeamStartupPlanDeps {
    pluginConfig: PluginConfig;
    env: NodeJS.ProcessEnv;
    resolveBinaryPath: (agentType: CliAgentType) => string;
    resolveLeaderBranch: (cwd: string) => string;
    /** Routing inputs read from disk; `undefined` when OMC_TEAM_TRACK_RECORD is off. */
    routing?: TeamRoutingState;
}
/** One task-to-worker startup allocation; `taskIndex` is the zero-based index into `config.tasks`. */
export interface StartupAllocation {
    workerName: string;
    taskIndex: number;
    reason: string;
}
interface StartupAssignment {
    agentType: CliAgentType;
    model?: string;
    reasoningEffort?: string;
    role?: CanonicalTeamRole;
    /** The role only when the task names it (task.role); it alone selects the read permission profile. */
    permissionRole?: CanonicalTeamRole;
    cliHome?: CliHome;
}
export interface TeamStartupPlan {
    sanitizedTeamName: string;
    instance: TeamInstanceBinding;
    leaderCwd: string;
    resolvedRouting: ReturnType<typeof buildResolvedRoutingSnapshot>;
    externalModelsDefaults: ReturnType<typeof resolveExternalModelsDefaults>;
    worktreeMode: TeamWorktreeMode;
    autoMergeLeaderBranch: string | undefined;
    /** Base branch of the worker PRs; set only with OMC_TEAM_PR_FLOW=1. */
    prFlowBaseBranch: string | undefined;
    workspaceMode: "single" | "worktree";
    workerNames: string[];
    dependencyByIndex: Map<number, string[]>;
    /** Trust level per worker; empty when routing state is not loaded. */
    workerTrust: ReadonlyMap<string, TrustLevel>;
    startupAllocations: StartupAllocation[];
    startupByWorker: Map<string, number>;
    startupAssignments: Map<string, StartupAssignment>;
    resolvedBinaryPaths: ReadonlyMap<CliAgentType, string>;
    missingBinaryReasons: Array<{
        agentType: CliAgentType;
        reason: string;
    }>;
}
/**
 * Resolve every startup decision that precedes the first team side effect:
 * input validation, instance binding, routing snapshot, worktree mode, startup
 * allocation, and provider binary paths. Reads only `config` and `deps` and
 * writes no state; the only side effect is registering the config's custom
 * providers in this process. Missing binaries are reported in `missingBinaryReasons`; the
 * caller decides whether that is fatal.
 */
export declare function resolveTeamStartupPlan(config: StartTeamV2Config, deps: TeamStartupPlanDeps): TeamStartupPlan;
/**
 * Start a team with the v2 event-driven runtime.
 * Creates state directories, writes config + task files, spawns workers via
 * tmux split-panes, and writes CLI API inbox instructions. NO done.json.
 * NO watchdog polling — the leader drives monitoring via monitorTeamV2().
 */
export declare function startTeamV2(config: StartTeamV2Config): Promise<TeamRuntimeV2>;
export type CliWorkerVerdictStatus = "completed" | "failed" | "file_missing" | "parse_failed" | "no_in_progress_task" | "already_terminal" | "skipped";
export interface CliWorkerVerdictResult {
    workerName: string;
    taskId: string | null;
    status: CliWorkerVerdictStatus;
    verdict?: CliWorkerOutputPayload["verdict"];
    reason?: string;
}
/**
 * Completion handler for CLI workers that emitted a structured verdict
 * (AC-7). Scans workers whose panes have exited, plus live Cursor panes whose
 * persistent reviewer session has published a verdict, and whose WorkerInfo
 * carries `output_file`. For each:
 *   - Reads + validates the JSON payload via `parseCliWorkerVerdict`.
 *   - Cursor reviewers use the claim-token transition path so lease,
 *     delegation, event, and monitor-snapshot invariants remain authoritative.
 *   - Other providers retain the post-exit no-token contract: under the
 *     consumer-owned artifact lock, a durable binding records the exact
 *     verdict bytes and filesystem publication fingerprint plus original task
 *     id/version before publication. Retries reuse that binding; under the
 *     canonical task claim lock they re-read and version-check the task,
 *     validate an incremented terminal candidate, and publish it atomically.
 *     Their best-effort events run only after that publication succeeds.
 *     Proven identity conflicts quarantine the artifact (or persist a stale
 *     marker if the rename fails) instead of rebinding it.
 *   - Renames the assignment-scoped verdict artifact to `.processed` so a
 *     subsequent monitor cycle does not reprocess it.
 *   - Quarantines stale `.processing` artifacts when replacement output exists.
 * On parse failure, emits a warning event and leaves the task untouched
 * for human review (per plan AC-7).
 */
export declare function processCliWorkerVerdicts(teamName: string, cwd: string, expectedInstanceId?: TeamInstanceId): Promise<CliWorkerVerdictResult[]>;
/**
 * Take a single monitor snapshot of team state.
 * Caller drives the loop (e.g., runtime-cli poll interval or event trigger).
 */
export declare function monitorTeamV2(teamName: string, cwd: string, expectedInstanceId?: TeamInstanceId): Promise<TeamSnapshotV2 | null>;
/**
 * Best-effort cleanup of stale (pending) team reservations owned by dead
 * processes. Acquires the lifecycle lock to ensure race-safe removal.
 * A dead owner's reservation is released only when its state root is missing
 * or empty. A non-empty root keeps its reservation by design: the reservation
 * is then the only instance authority for that team's state. Recover such a
 * team by shutting it down with its original instance id.
 */
export declare function cleanupStaleReservations(teamName: string, cwd: string): Promise<void>;
/**
 * Shuts a team down. Every shutdown path ends here: the CLI, the session end, the API and the MCP server. A cleaned team
 * releases its spend reservation (scripts/lib/spend-launch.mjs), which counts until the team is cleaned.
 */
export declare function shutdownTeamV2(teamName: string, cwd: string, options?: ShutdownOptionsV2): Promise<ShutdownTeamV2Result>;
export declare function findActiveTeamsV2(cwd: string): Promise<string[]>;
