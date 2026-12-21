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
