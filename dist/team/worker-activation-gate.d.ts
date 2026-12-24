import { type WorkerLaunchAttempt } from './worker-launch-ack.js';
import { type WorkerBinaryAttestation } from './binary-attestation.js';
export interface RecoveryActivationGate {
    recoveryId: string;
    workerName: string;
    replacementGeneration: number;
    paneAttemptId: string;
    readyPath: string;
    activatePath: string;
    runPath: string;
    launchAttempt?: WorkerLaunchAttempt;
    providerArgv: string[];
    agentType?: string;
    binaryAttestation?: WorkerBinaryAttestation;
    /** Set when the owner had OMC_WORKER_BINARY_ATTEST on: a missing binaryAttestation then refuses the spawn. */
    attestationRequired?: boolean;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    pollIntervalMs?: number;
    timeoutMs?: number;
}
export type RecoveryActivationGateResult = {
    outcome: 'ran';
    exitCode: number | null;
    signal: NodeJS.Signals | null;
} | {
    outcome: 'binary_attestation_failed';
    error: string;
} | {
    outcome: 'activation_timeout' | 'run_timeout' | 'invalid_provider_argv' | 'provider_spawn_failed' | 'provider_cleanup_unverified' | 'superseded';
};
interface GateRecord {
    recovery_id: string;
    worker_name: string;
    replacement_generation: number;
    pane_attempt_id: string;
    launch_attempt_id: string;
    launch_nonce: string;
    written_at: string;
}
/**
 * Waits for the record at `path`. A matching record at `stopPath` (the gate's terminal record) ends the wait
 * as `stopped`, distinct from a plain `timeout`: only the former proves the provider ended.
 */
export declare function waitForRecoveryGateRecord(path: string, expected: Omit<GateRecord, 'written_at'>, timeoutMs: number, pollIntervalMs?: number, stopPath?: string): Promise<'matched' | 'stopped' | 'timeout'>;
/**
 * Provider-independent activation barrier. The provider process is not created
 * until the runtime owner has first published activate and then run for this
 * exact pane attempt. Credentials are deliberately not written by this runner.
 */
export declare function runWorkerActivationGate(gate: RecoveryActivationGate): Promise<RecoveryActivationGateResult>;
export {};
