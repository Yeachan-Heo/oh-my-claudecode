type RecoveryPaneSplit = {
    pane_id: string | null;
};
type RecoveryPaneRollbackEvidence = {
    recovery_id: string;
    pane_attempt_id: string;
    pane_id: string | null;
};
type RecoveryGateRefusalTerminal = {
    recovery_id: string;
    worker_name: string;
    replacement_generation: number;
    pane_attempt_id: string;
    launch_attempt_id: string;
    launch_nonce: string;
    outcome: 'binary_attestation_failed';
    cleanup_verified: true;
    provider_pid: null;
    error: string;
    written_at: string;
};
export declare function parseRecoveryPaneSplit(value: unknown): RecoveryPaneSplit | null;
export declare function parseRecoveryPaneRollbackEvidence(value: unknown): RecoveryPaneRollbackEvidence | null;
export declare function parseRecoveryGateRefusalTerminal(value: unknown): RecoveryGateRefusalTerminal | null;
type WorkerLaunchBinaryAttestationFailure = {
    schema_version: 1;
    attempt_id: string;
    nonce: string;
    instance_id: string;
    team_name: string;
    worker_name: string;
    pane_id: string;
    provider: 'claude' | 'codex' | 'gemini' | 'cursor' | 'grok' | 'antigravity';
    created_at: string;
    kind: 'worker_launch_binary_attestation_failed';
    error: string;
    authority_digest: string;
    provider_spawned?: boolean;
    cleanup_verified?: boolean;
    written_at: string;
};
export declare function parseWorkerLaunchBinaryAttestationFailure(value: unknown): WorkerLaunchBinaryAttestationFailure | null;
export {};
