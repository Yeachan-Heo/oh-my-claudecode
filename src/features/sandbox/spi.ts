/**
 * Provider-neutral sandbox snapshot and fork SPI.
 *
 * Record shapes, fidelity tiers, the quiescence rule (I1), the resume rule (I3) and the secret scrub (I5)
 * follow the loopx RFC provider-neutral-sandbox-snapshot-fork-spi-v0 (Apache-2.0). The local_worktree provider
 * (local-worktree.ts) is the only one; a provider adds what its backend can do.
 */

export type SandboxProviderId = 'local_worktree';

/** Fidelity tiers, from the least to the most faithful. */
export const FIDELITY_TIERS = [
  'filesystem_only',
  'filesystem_and_env',
  'process_tree_quiesced',
  'microvm_memory_exact',
] as const;
export type FidelityTier = (typeof FIDELITY_TIERS)[number];

/** Tiers that capture running processes: they need a paused sandbox (I1). Reserved: no provider here reaches them. */
export const PROCESS_TIERS: ReadonlySet<FidelityTier> = new Set<FidelityTier>([
  'process_tree_quiesced',
  'microvm_memory_exact',
]);

export type SandboxState = 'running' | 'paused';

export interface SandboxHandle {
  readonly sandbox_id: string;
  readonly provider_id: SandboxProviderId;
  readonly state: SandboxState;
}

export interface SandboxSnapshotDescriptor {
  /** Short id shown to the user; resolves to one snapshot by prefix. */
  readonly snapshot_id: string;
  readonly parent_sandbox_id: string;
  readonly fidelity_tier: FidelityTier;
  /** Digest of the captured filesystem (a git tree id for local_worktree). */
  readonly rootfs_digest: string;
  /** Names only, never values: secret-like variables that were scrubbed from the snapshot (I5). */
  readonly scrubbed_keys: readonly string[];
  readonly byte_size: number;
}

export interface SandboxBranchHandle {
  readonly branch_isolation_id: string;
  readonly snapshot_id: string;
  readonly provider_id: SandboxProviderId;
  /** Where the branch lives: a worktree path. */
  readonly location: string;
  /** Egress policy the branch runs under, or null when the provider does not enforce one. */
  readonly egress_policy_id: string | null;
  readonly achieved_fidelity: FidelityTier;
  /** Environment for processes started in the branch: allowlisted host variables only. */
  readonly child_env: Readonly<Record<string, string>>;
}

export interface SnapshotRequest {
  readonly target_tier: FidelityTier;
}

/** Stable error codes. The message is for people; the code is for callers and tests. */
export type SandboxErrorCode =
  | 'snapshot_not_found'
  | 'snapshot_ambiguous'
  | 'snapshot_requires_pause'
  | 'fidelity_unavailable'
  | 'resume_not_paused'
  | 'unsupported_operation'
  | 'git_failed'
  | 'unsafe_branch_location';

export class SandboxError extends Error {
  constructor(readonly code: SandboxErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

/** A branch as listed: the handle without the child environment, which is never stored. */
export type SandboxBranchSummary = Omit<SandboxBranchHandle, 'child_env'>;

export interface SandboxListing {
  readonly snapshots: readonly SandboxSnapshotDescriptor[];
  readonly branches: readonly SandboxBranchSummary[];
}

export interface SandboxProvider {
  readonly id: SandboxProviderId;
  /** The most faithful tier this provider reaches. */
  readonly peakTier: FidelityTier;
  /** Reserved for providers that capture processes. No command or tool reaches it; local_worktree refuses it. */
  pause(handle: SandboxHandle): SandboxHandle;
  /** Reserved with pause: a paused sandbox resumes on the same handle. No command or tool reaches it. */
  resume(handle: SandboxHandle): SandboxHandle;
  snapshot(handle: SandboxHandle, request: SnapshotRequest): SandboxSnapshotDescriptor;
  fork(snapshotId: string): SandboxBranchHandle;
  destroy(branchIsolationId: string): void;
  /** Releases the parent holder of a snapshot; the snapshot goes once no holder is left. */
  release(snapshotId: string): void;
  list(): SandboxListing;
}

const TIER_RANK: Readonly<Record<FidelityTier, number>> = {
  filesystem_only: 0,
  filesystem_and_env: 1,
  process_tree_quiesced: 2,
  microvm_memory_exact: 3,
};

/** Whether a provider whose peak is `peak` reaches the requested tier. */
export function isTierAchievable(requested: FidelityTier, peak: FidelityTier): boolean {
  return TIER_RANK[requested] <= TIER_RANK[peak];
}

/**
 * Checks a snapshot request before it runs: a process tier needs a paused sandbox (I1), and a tier above the
 * provider peak is unavailable. The pause check comes first: a running process cannot be captured at any tier.
 */
export function assertSnapshotRequest(
  handle: SandboxHandle,
  target: FidelityTier,
  peak: FidelityTier,
): void {
  if (PROCESS_TIERS.has(target) && handle.state !== 'paused') {
    throw new SandboxError(
      'snapshot_requires_pause',
      `a ${target} snapshot needs a paused sandbox; pause ${handle.sandbox_id} first`,
    );
  }
  if (!isTierAchievable(target, peak)) {
    throw new SandboxError(
      'fidelity_unavailable',
      `${handle.provider_id} reaches ${peak} at most; ${target} is not available`,
    );
  }
}

/** A sandbox resumes only from paused, on the same handle (I3). */
export function assertResumable(handle: SandboxHandle): void {
  if (handle.state !== 'paused') {
    throw new SandboxError('resume_not_paused', `${handle.sandbox_id} is running; only a paused sandbox resumes`);
  }
}

/** Host variables a branch may inherit. Everything else is dropped. */
const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'] as const;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

export interface ScrubbedEnv {
  readonly child_env: Record<string, string>;
  /** Names of secret-like variables in the host environment. Values never leave this function. */
  readonly scrubbed_keys: string[];
}

/** Builds the child environment from the allowlist and names the secret-like variables it leaves out (I5). */
export function scrubSandboxEnv(env: NodeJS.ProcessEnv): ScrubbedEnv {
  const child_env: Record<string, string> = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined) child_env[name] = value;
  }
  const scrubbed_keys = Object.keys(env)
    .filter((name) => SECRET_NAME.test(name) && env[name] !== undefined)
    .sort();
  return { child_env, scrubbed_keys };
}
