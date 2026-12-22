import { z } from 'zod';

const recoveryPaneSplitSchema = z.object({
  pane_id: z.string().min(1).nullable(),
});
const recoveryPaneRollbackEvidenceSchema = z.object({
  recovery_id: z.string().min(1),
  pane_attempt_id: z.string().min(1),
  pane_id: z.string().min(1).nullable(),
});
const recoveryGateRefusalTerminalSchema = z.object({
  recovery_id: z.string().min(1),
  worker_name: z.string().min(1),
  replacement_generation: z.number().int(),
  pane_attempt_id: z.string().min(1),
  launch_attempt_id: z.string().min(1),
  launch_nonce: z.string().min(1),
  outcome: z.literal('binary_attestation_failed'),
  cleanup_verified: z.literal(true),
  provider_pid: z.null(),
  error: z.string().regex(/^worker_binary_attestation_failed:[^:]+:[a-z_]+$/),
  written_at: z.string().refine(value => Number.isFinite(Date.parse(value))),
});


const exactText = z.string().min(1).refine(value => value === value.trim());
const finiteTimestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
const workerLaunchIdentityShape = {
  schema_version: z.literal(1),
  attempt_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
  nonce: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
  instance_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  team_name: exactText,
  worker_name: exactText,
  pane_id: exactText,
  provider: z.enum(['claude', 'codex', 'gemini', 'cursor', 'grok', 'antigravity', 'opencode', 'blackbox', 'openhands']),
  created_at: finiteTimestamp,
};
const workerLaunchBinaryAttestationFailureSchema = z.object({
  ...workerLaunchIdentityShape,
  kind: z.literal('worker_launch_binary_attestation_failed'),
  error: z.string().min(1),
  authority_digest: z.string().regex(/^[0-9a-f]{64}$/),
  provider_spawned: z.boolean().optional(),
  cleanup_verified: z.boolean().optional(),
  written_at: finiteTimestamp,
});

export function parseRecoveryPaneSplit(value: unknown): { pane_id: string | null } | null {
  const parsed = recoveryPaneSplitSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseRecoveryPaneRollbackEvidence(value: unknown): {
  recovery_id: string;
  pane_attempt_id: string;
  pane_id: string | null;
} | null {
  const parsed = recoveryPaneRollbackEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseRecoveryGateRefusalTerminal(value: unknown): {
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
} | null {
  const parsed = recoveryGateRefusalTerminalSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseWorkerLaunchBinaryAttestationFailure(value: unknown): {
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
} | null {
  const parsed = workerLaunchBinaryAttestationFailureSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
