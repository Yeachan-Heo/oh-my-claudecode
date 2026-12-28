import type { CliAgentType } from './model-contract.js';
import { type TeamInstanceId } from './types.js';
import { type WorkerBinaryAttestation } from './binary-attestation.js';
declare const WORKER_LAUNCH_SCHEMA_VERSION: 1;
/** Internal handoff marker for a recovery gate nested inside this bootstrap. */
export declare const WORKER_LAUNCH_RECOVERY_GATE_CONTAINED_ENV: "OMC_WORKER_LAUNCH_RECOVERY_GATE_CONTAINED";
export declare function buildWindowsSupervisorSource(): string;
interface WorkerLaunchIdentity {
    schema_version: typeof WORKER_LAUNCH_SCHEMA_VERSION;
    attempt_id: string;
    nonce: string;
    instance_id: TeamInstanceId;
    team_name: string;
    worker_name: string;
    pane_id: string;
    provider: CliAgentType;
    created_at: string;
}
export type WorkerLaunchContext = {
    kind: 'initial';
} | {
    kind: 'recovery';
    recovery_id: string;
    replacement_generation: number;
    pane_attempt_id: string;
};
export interface WorkerLaunchAttempt extends WorkerLaunchIdentity {
    currentPath: string;
    expectedPath: string;
    ackPath: string;
    decisionPath: string;
    startedPath: string;
    transportOwnerPath: string;
    bootstrapDescriptorPath: string;
    wrapperPath: string;
    transportCleanupCompletePath: string;
    runtimeCliPath: string;
    context?: WorkerLaunchContext;
}
export interface WorkerLaunchBootstrapSpec extends WorkerLaunchIdentity {
    current_path: string;
    expected_path: string;
    ack_path: string;
    decision_path: string;
    started_path: string;
    transport_owner_path: string;
    bootstrap_descriptor_path: string;
    wrapper_path: string;
    transport_cleanup_complete_path: string;
    provider_argv: string[];
    provider_env: Record<string, string>;
    binary_attestation?: WorkerBinaryAttestation;
    /** Set when the owner had OMC_WORKER_BINARY_ATTEST on at build time: a spawn without binary_attestation is then refused. */
    binary_attestation_required?: true;
    cwd: string;
    decision_timeout_ms: number;
    release_after_spawn: boolean;
    authority_digest: string;
    containment_nonce: string;
    supervisor_source_sha256: string;
}
export type WorkerLaunchAcceptance = {
    ok: true;
} | {
    ok: false;
    reason: 'ack_timeout' | 'ack_malformed' | 'ack_mismatch' | 'decision_conflict' | 'expected_record_invalid' | 'attempt_superseded';
};
export type WorkerLaunchBootstrapResult = {
    outcome: 'ran';
    exitCode: number | null;
    signal: NodeJS.Signals | null;
} | {
    outcome: 'binary_attestation_failed';
    error: string;
} | {
    outcome: 'invalid_spec' | 'expected_record_invalid' | 'ack_conflict' | 'decision_timeout' | 'revoked' | 'superseded' | 'provider_spawn_failed' | 'provider_cleanup_unverified';
};
export interface ProviderSpawnInvocation {
    command: string;
    args: string[];
    batchScript?: string;
    /** Variables the spawn environment must carry on top of the provider environment; merge with buildProviderSpawnEnvironment. */
    env?: Record<string, string>;
    /** A direct win32 launch (no batch wrapper), which only a plain spawn can run. */
    windowsDirect?: true;
}
export interface MaterializedProviderSpawnInvocation {
    command: string;
    args: string[];
    cleanup: () => Promise<void>;
    completionPath?: string;
    completionBinding?: WorkerLaunchCompletionBinding;
    stdinPayload?: string;
    /** Pass through to spawn(): the args are already quoted for cmd.exe. */
    windowsVerbatimArguments?: boolean;
    /** Variables the spawn environment must carry on top of the provider environment; merge with buildProviderSpawnEnvironment. */
    env?: Record<string, string>;
    /** Extra POSIX descriptor used to hold provider execution until ownership is proven. */
    providerGateFd?: number;
}
export interface WorkerLaunchCompletionBinding extends WorkerLaunchIdentity {
    containment_nonce: string;
    authority_digest: string;
}
export interface MaterializedWorkerLaunchTransport {
    wrapperPath: string;
    bootstrapDescriptorPath: string;
    wrapperRelativePath: string;
    /** Digest of the descriptor as the host wrote it; the pane command carries it, out of reach of the state root. */
    authorityDigest: string;
}
export declare function buildProviderEnvironment(providerEnv: NodeJS.ProcessEnv | Record<string, string> | undefined, sourceEnv?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, envPassthrough?: readonly string[]): Record<string, string>;
/** Read one launch-owned completion marker, or an unbound numeric marker for
 * generic process-wrapper callers that have no worker launch identity. */
export declare function readProviderCompletionExitCode(path: string, binding?: WorkerLaunchCompletionBinding): Promise<number | undefined>;
/**
 * Persists the pane process tree capture of a launch attempt next to its retirement record (see retireAndCleanupCurrentWorkerLaunchAttempt),
 * replacing an earlier one in one step. A caller that reads the tree before it asks the worker to exit calls this too, so the capture is on
 * disk before the worker can exit and leave it as the only copy. false when it could not be written.
 */
export declare function persistWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt, capture: unknown): Promise<boolean>;
/**
 * Adds to the persisted capture of a launch attempt (a list) what it does not hold yet, keeping what it holds: a caller that reads the tree
 * before it asks the worker to exit adds it here, and a retry of a shutdown must not drop what an earlier run persisted. false when the
 * persisted capture is not a list or the write failed.
 */
export declare function addToWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt, items: unknown[]): Promise<boolean>;
/**
 * Removes the capture a caller persisted for an attempt that was not retired: the operation that wrote it ended without the provider being
 * terminated (a rejected shutdown, a scale down that stopped before its effects), so a later run must not signal what it names. Once the
 * attempt is retired the capture is what a retry needs and stays.
 */
export declare function discardWorkerLaunchFencedCapture(attempt: WorkerLaunchAttempt): Promise<void>;
export declare function prepareWorkerLaunchAttempt(input: {
    cwd: string;
    teamName: string;
    workerName: string;
    instanceId: string;
    paneId: string;
    provider: CliAgentType;
    runtimeCliPath: string;
    context?: WorkerLaunchContext;
}): Promise<WorkerLaunchAttempt>;
export declare function loadWorkerLaunchAttempt(input: {
    cwd: string;
    teamName: string;
    workerName: string;
    instanceId: string;
    paneId: string;
    provider: CliAgentType;
    attemptId: string;
    runtimeCliPath: string;
}): Promise<WorkerLaunchAttempt | null>;
export declare function isValidCurrentWorkerLaunchRecord(value: unknown): value is WorkerLaunchIdentity & {
    runtime_cli_path: string;
    context?: WorkerLaunchContext;
};
export declare function loadCurrentWorkerLaunchAttempt(input: {
    cwd: string;
    teamName: string;
    workerName: string;
    instanceId: string;
    provider: CliAgentType;
}): Promise<WorkerLaunchAttempt | null>;
export declare function buildWorkerLaunchBootstrapSpec(attempt: WorkerLaunchAttempt, providerArgv: string[], cwd: string, options?: {
    releaseAfterSpawn?: boolean;
    providerEnv?: NodeJS.ProcessEnv | Record<string, string>;
    platform?: NodeJS.Platform;
    binaryAttestation?: WorkerBinaryAttestation;
}): WorkerLaunchBootstrapSpec;
export declare function buildWorkerLaunchWrapper(attempt: WorkerLaunchAttempt, platform?: NodeJS.Platform): string;
export declare function quotePosixShellArgument(value: string): string;
export declare function materializeWorkerLaunchTransport(input: {
    attempt: WorkerLaunchAttempt;
    providerArgv: string[];
    cwd: string;
    providerEnv?: NodeJS.ProcessEnv | Record<string, string>;
    releaseAfterSpawn?: boolean;
    platform?: NodeJS.Platform;
    binaryAttestation?: WorkerBinaryAttestation;
    /** Native-Windows delivery resolves a cwd-relative wrapper command. POSIX
     *  delivery launches the runtime CLI with OMC_WORKER_LAUNCH_SPEC_FILE, so
     *  the wrapper relative path is neither computed nor returned. */
    windowsDelivery?: boolean;
}): Promise<MaterializedWorkerLaunchTransport>;
export declare function cleanupWorkerLaunchTransport(attempt: WorkerLaunchAttempt, reason?: string): Promise<boolean>;
export declare function readAndConsumeWorkerLaunchDescriptor(descriptorPath: string, platform?: NodeJS.Platform): Promise<unknown>;
export declare function revokeWorkerLaunchAttempt(attempt: WorkerLaunchAttempt, reason: string): Promise<boolean>;
export declare function awaitWorkerLaunchAcknowledgement(attempt: WorkerLaunchAttempt, options?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
}): Promise<WorkerLaunchAcceptance>;
export declare function isWorkerLaunchAttemptAccepted(attempt: WorkerLaunchAttempt): Promise<boolean>;
export declare function isWorkerLaunchAttemptCurrent(attempt: WorkerLaunchAttempt): Promise<boolean>;
export declare function withWorkerLaunchAttemptFence<T>(attempt: WorkerLaunchAttempt, fn: () => Promise<T>): Promise<{
    ok: true;
    value: T;
} | {
    ok: false;
}>;
export declare function retireWorkerLaunchAttempt(attempt: WorkerLaunchAttempt, reason: string): Promise<boolean>;
/**
 * `beforeProviderTermination` runs under the launch lock once the attempt is current and accepted and its retirement is recorded, right
 * before the provider is terminated, and only on the path that reaches the termination: the boundary a caller reads the process tree of the
 * worker's pane at, because a descendant that left the provider's process group is no longer below the pane's root once the provider is
 * gone, and one the worker started while the caller waited for this lock is in no read taken before it. It is awaited, and an error it
 * throws changes nothing: a failed read must not keep the provider alive or fail the retirement.
 * What it returns (JSON data, undefined or null for nothing) is the capture to persist: it is written next to the retirement record before the
 * provider is terminated, so a leader interrupted after the termination and before `cleanup` has used the capture does not lose it. A capture
 * a caller persisted earlier (persistWorkerLaunchFencedCapture, before it asked the worker to exit) or a run before this one left is passed
 * back to the hook as its argument: the provider may be gone by then, so a read taken now can miss the descendants that left its process
 * group, and it may still be live (the termination failed), so the hook reads again and returns what is to replace the file, the old
 * identities included. A capture that cannot be written stops the retirement before the provider is terminated. The file goes once
 * `cleanup` has succeeded.
 */
export declare function retireAndCleanupCurrentWorkerLaunchAttempt(attempt: WorkerLaunchAttempt, reason: string, cleanup: () => Promise<boolean>, beforeProviderTermination?: (persisted?: unknown) => Promise<unknown>): Promise<boolean>;
export declare function isWorkerLaunchRetirementPending(attempt: WorkerLaunchAttempt): Promise<boolean>;
/**
 * Read the exact launch evidence and provider process identity without
 * changing launch receipts or attempting cleanup. `dead` describes provider
 * execution only; supervised completion is accepted only when the producer's
 * exact completion-binding receipt matches the started record. It never grants
 * authority to delete the provider tree or pane resources. Callers must retain
 * `terminateWorkerLaunchProvider` for creation-bound cleanup.
 */
export declare function observeWorkerLaunchProvider(attempt: WorkerLaunchAttempt, deadlineAt?: number): Promise<'alive' | 'dead' | 'unknown'>;
export declare function terminateWorkerLaunchProvider(attempt: WorkerLaunchAttempt, timeoutMs?: number): Promise<boolean>;
export declare function awaitWorkerLaunchProviderStarted(attempt: WorkerLaunchAttempt, options?: {
    timeoutMs?: number;
    pollIntervalMs?: number;
}): Promise<boolean>;
export declare function isWorkerLaunchProviderStarted(attempt: WorkerLaunchAttempt): Promise<boolean>;
export declare function readWorkerLaunchBinaryAttestationFailure(attempt: WorkerLaunchAttempt): Promise<string | null>;
export declare function buildWindowsSupervisorInvocation(spec: WorkerLaunchBootstrapSpec, sourceEnv?: NodeJS.ProcessEnv): MaterializedProviderSpawnInvocation;
/** Whether Windows runs this provider through cmd.exe (a trailing `.` or space is ignored). */
export declare function isWindowsBatchProvider(command: string): boolean;
/** The quoted line for a cmd-hosted provider; throws when cmd could not carry it intact. */
export declare function buildWindowsBatchProviderLine(providerArgv: readonly string[]): string;
/**
 * On a win32 host SystemRoot is read from the host process and `env` is
 * ignored; other hosts (tests of the pure builder) take it from `env`.
 */
export declare function buildProviderSpawnInvocation(providerArgv: readonly string[], platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): ProviderSpawnInvocation;
/**
 * The spawn environment for an invocation: the provider environment with its
 * overlay on top. Windows keeps one entry per case-insensitive name, so every
 * case alias of an overlay key is dropped rather than left to win the sort.
 */
export declare function buildProviderSpawnEnvironment(providerEnv: NodeJS.ProcessEnv, invocation: {
    env?: Record<string, string>;
}): NodeJS.ProcessEnv;
export declare function materializeProviderSpawnInvocation(invocation: ProviderSpawnInvocation, options?: {
    superviseWindowsTree?: boolean;
    superviseProcessTree?: boolean;
    gateProviderExecution?: boolean;
    /** Bind the supervisor's completion marker to this validated launch spec. */
    completionIdentity?: WorkerLaunchBootstrapSpec;
}): Promise<MaterializedProviderSpawnInvocation>;
export declare function workerSupervisorCommand(command: string, args: string[], paneId: string | undefined, platform: NodeJS.Platform, tty: boolean): {
    command: string;
    args: string[];
    detached: boolean;
};
export declare function runWorkerLaunchBootstrap(value: unknown): Promise<WorkerLaunchBootstrapResult>;
export {};
