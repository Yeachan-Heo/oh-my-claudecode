// src/team/types.ts

/**
 * MCP Team Bridge - Shared TypeScript interfaces
 *
 * All types used across the team bridge module for MCP worker orchestration.
 */

import type { TeamTaskStatus } from './contracts.js';
import type { CliAgentType } from './model-contract.js';
import type { WorkerBinaryAttestation } from './binary-attestation.js';
import type { TeamPhase } from './phase-controller.js';
import type { TeamLeaderNextAction } from './leader-nudge-guidance.js';
import type { CanonicalTeamRole, CliHome, ExternalModelsDefaults, RoleAssignment } from '../shared/types.js';

/**
 * Immutable identity of the tmux server incarnation selected for a team.
 *
 * The socket path is captured from tmux itself rather than reconstructed from
 * ambient environment state.  `process_started_at` is a strict native
 * process-creation token (not a coarse wall-clock timestamp).
 */
export interface TmuxServerIdentity {
  socket_path: string;
  server_pid: number;
  process_started_at: string;
}

function isAbsoluteTmuxSocketPath(value: string): boolean {
  // Tmux sockets are absolute on POSIX; retain the Windows drive/UNC forms so
  // persisted records can still be structurally validated across platforms.
  return value.startsWith('/')
    || /^[A-Za-z]:[\\/]/.test(value)
    || value.startsWith('\\\\');
}

/** Structural validation for persisted or caller-supplied tmux identities. */
export function isValidTmuxServerIdentity(value: unknown): value is TmuxServerIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.socket_path === 'string'
    && candidate.socket_path.length > 0
    && candidate.socket_path === candidate.socket_path.trim()
    && !/[\u0000-\u001f\u007f]/.test(candidate.socket_path)
    && isAbsoluteTmuxSocketPath(candidate.socket_path)
    && typeof candidate.server_pid === 'number'
    && Number.isSafeInteger(candidate.server_pid)
    && candidate.server_pid > 0
    && typeof candidate.process_started_at === 'string'
    && candidate.process_started_at.length > 0
    && candidate.process_started_at.length <= 1024
    && !/[\u0000-\u001f\u007f]/.test(candidate.process_started_at);
}

/** Immutable UUID identifying one incarnation of a named team. */
export type TeamInstanceId = string;

export const TEAM_INSTANCE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidTeamInstanceId(value: unknown): value is TeamInstanceId {
  return typeof value === 'string' && TEAM_INSTANCE_ID_PATTERN.test(value);
}

/** Claude/OMC session id stored as team ownership, never a tmux target. */
export const LEADER_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

export function isValidLeaderSessionId(value: unknown): value is string {
  return typeof value === 'string' && LEADER_SESSION_ID_PATTERN.test(value);
}

/** Machine and boot the team was started or last rebound on. `boot_id` is null where the platform has none. */
export interface TeamHostBoot {
  machine_id: string;
  hostname: string;
  boot_id: string | null;
  /** Seconds since the epoch at which the machine booted. */
  boot_time: number;
}

/** Structural validation for persisted host boot records. */
export function isValidTeamHostBoot(value: unknown): value is TeamHostBoot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.machine_id === 'string' && candidate.machine_id.length > 0
    && typeof candidate.hostname === 'string' && candidate.hostname.length > 0
    && (candidate.boot_id === null || (typeof candidate.boot_id === 'string' && candidate.boot_id.length > 0))
    && Number.isSafeInteger(candidate.boot_time) && (candidate.boot_time as number) > 0;
}

// ---------------------------------------------------------------------------
// OMX-aligned types for event-driven team coordination
// ---------------------------------------------------------------------------

/** Team task with required version for optimistic concurrency */
export interface TeamTaskV2 extends TeamTask {
  version: number;
}

export type TeamTaskDelegationMode = 'none' | 'optional' | 'auto' | 'required';
export type TeamTaskChildModelPolicy = 'standard' | 'fast' | 'inherit' | 'frontier';

export interface TeamTaskDelegationComplianceEvidence {
  status: 'spawned' | 'skipped';
  source: 'terminal_result';
  detail: string;
  recorded_at: string;
}

/** Recorded when a terminal result or error starts with an `ESCALATE: <lane>` line. */
export interface TeamTaskEscalation {
  lane: string;
  source: 'terminal_result';
  recorded_at: string;
}

export interface TeamTaskFailure {
  at: string;
  worker: string;
  reason: string;
  source: 'worker' | 'verdict';
}

export interface TeamTaskRetry {
  at: string;
  worker: string;
  after_failures: number;
  model?: string;
  reasoning_effort?: string;
  override_reason?: string;
}

/** Failures and retries of one task. The task file is their only store. */
export interface TeamTaskFailureRecord {
  /** Failures since the last override; the limit applies to this number. */
  count: number;
  /** All failures of the task, overrides included. */
  total: number;
  failures: TeamTaskFailure[];
  retries: TeamTaskRetry[];
  /** Unplanned worker deaths during this task. Shown, never blocking. */
  interruptions?: { count: number; last_recovery_id: string };
}

export interface TeamTaskDelegationPlan {
  mode: TeamTaskDelegationMode;
  max_parallel_subtasks?: number;
  required_parallel_probe?: boolean;
  spawn_before_serial_search_threshold?: number;
  child_model_policy?: TeamTaskChildModelPolicy;
  child_model?: string;
  subtask_candidates?: string[];
  child_report_format?: 'bullets' | 'json';
  skip_allowed_reason_required?: boolean;
}

/** Claim metadata attached to a task */
export interface TeamTaskClaim {
  owner: string;
  token: string;
  leased_until: string;
  launch_attempt_id?: string;
}

/** Base team task matching OMX shape */
export interface TeamTask {
  id: string;
  subject: string;
  description: string;
  status: TeamTaskStatus;
  requires_code_change?: boolean;
  role?: string;
  owner?: string;
  result?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  blocked_by?: string[];
  depends_on?: string[];
  /** Named worktree mode only: a task in depends_on whose completion commit (metadata.worktree_completion_commit) this task's worktree starts from. */
  base_task_id?: string;
  version?: number;
  claim?: TeamTaskClaim;
  /** Launch attempt of the claim that reached a terminal status; `claim` is cleared on that transition. */
  last_claim_launch_attempt_id?: string;
  created_at: string;
  completed_at?: string;
  delegation?: TeamTaskDelegationPlan;
  delegation_compliance?: TeamTaskDelegationComplianceEvidence;
  escalation?: TeamTaskEscalation;
  failure_record?: TeamTaskFailureRecord;
  recovery_reservation?: TeamTaskRecoveryReservation;
  recovery_adoption?: TaskRecoveryAdoption;
}

/** Immutable safe-boundary continuation checkpoint, scoped to one live claim. */
export interface TaskRecoveryCheckpoint {
  schema_version: 1;
  team_name: string;
  task_id: string;
  worker_name: string;
  sequence: number;
  task_version: number;
  claim_token: string;
  resume_payload_hash: string;
  resume_payload: unknown;
  updated_at: string;
}

/** Reservation installed when a dead worker's claimed task is safely requeued. */
export interface TeamTaskRecoveryReservation {
  recovery_id: string;
  request_id: string;
  continuation_sequence: number;
  checkpoint_path: string;
  checkpoint_hash: string;
  replacement_worker: string;
  replacement_generation: number;
  adoption_token_hash: string;
  reserved_at: string;
}

/** Durable evidence that a reservation was consumed by its replacement claim. */
export interface TaskRecoveryAdoption {
  recovery_id: string;
  request_id: string;
  continuation_sequence: number;
  checkpoint_path: string;
  checkpoint_hash: string;
  replacement_worker: string;
  replacement_generation: number;
  adopted_at: string;
}

export interface TaskRecoveryRequeueSidecar {
  schema_version: 1;
  recovery_id: string;
  request_id: string;
  task_id: string;
  old_task_version: number;
  old_owner: string;
  old_claim_token: string;
  old_claim_leased_until: string;
  continuation_sequence: number;
  checkpoint_path: string;
  checkpoint_hash: string;
  replacement_worker: string;
  replacement_generation: number;
  adoption_token_hash: string;
  created_at: string;
  /** Present when the requeued claim had no checkpoint of its own and the adoption's checkpoint was selected. */
  adopted_from?: TaskRecoveryRequeueAdoptedFrom;
}

/** The adoption that selected a checkpoint written under an earlier claim, with that checkpoint's own claim identity. */
export interface TaskRecoveryRequeueAdoptedFrom {
  recovery_id: string;
  continuation_sequence: number;
  checkpoint_path: string;
  checkpoint_hash: string;
  claim_token_hash: string;
  task_version: number;
}

export type TaskRecoveryCheckpointValidation =
  | { ok: true; checkpoint: TaskRecoveryCheckpoint; path: string }
  | { ok: false; error: 'missing' | 'malformed' | 'stale' | 'ambiguous' };

export interface TaskRecoveryAdoptionProof {
  recoveryId: string;
  requestId: string;
  replacementGeneration: number;
  adoptionToken: string;
}

export type TaskRecoveryRequeueResult =
  | { ok: true; task: TeamTaskV2; reservation: TeamTaskRecoveryReservation; replayed: boolean }
  | { ok: false; error: 'task_not_found' | 'task_requeue_failed' | 'checkpoint_missing' | 'checkpoint_malformed' | 'checkpoint_stale' | 'checkpoint_ambiguous' | 'claim_conflict' };

export type TaskRecoveryReleaseResult =
  | { ok: true; task: TeamTaskV2 }
  | { ok: false; error: 'task_not_found' | 'claim_conflict' };

export type TaskRecoveryAdoptionResult =
  | { ok: true; task: TeamTaskV2; claimToken: string; checkpoint: TaskRecoveryCheckpoint; replayed: boolean }
  | { ok: false; error: 'task_not_found' | 'claim_conflict' | 'checkpoint_missing' | 'checkpoint_malformed' | 'checkpoint_stale' | 'checkpoint_ambiguous' };

export type RecoverDeadWorkerV2Warning =
  | 'projection_repair_required'
  | 'identity_repair_required'
  | 'services_pending'
  | 'event_repair_required'
  | 'result_repair_required';

export type RecoverDeadWorkerV2Error =
  | 'invalid_input' | 'team_not_found' | 'worker_not_found' | 'runtime_v2_required'
  | 'invalid_persisted_state' | 'runtime_owner_unavailable' | 'runtime_owner_fence_lost'
  | 'recovery_request_timeout' | 'recovery_attempt_conflict' | 'team_mutation_busy'
  | 'team_mutation_resume_required' | 'team_shutting_down' | 'team_session_dead'
  | 'worker_liveness_unknown' | 'recovery_checkpoint_missing' | 'recovery_checkpoint_malformed'
  | 'recovery_checkpoint_ambiguous' | 'recovery_checkpoint_stale' | 'task_requeue_failed'
  | 'launch_metadata_incomplete' | 'launch_descriptor_unresolvable' | 'spawn_failed'
  | 'startup_ack_timeout' | 'worker_activation_failed' | 'worker_startup_not_ready' | 'worker_cleanup_incomplete' | 'auto_merge_unavailable'
  | 'stale_state_revision' | 'config_commit_failed' | 'worker_binary_attestation_failed';

export interface RecoverDeadWorkerV2OutcomeBase {
  requestId: string;
  recoveryId: string;
  teamName: string;
  workerName: string;
  committed: boolean;
  updatedAt: string;
  /** Whether the replacement worker resumed its provider conversation or started a fresh one. */
  conversation?: 'resumed' | 'fresh';
  conversation_reason?: string;
}

export interface RecoverDeadWorkerV2Success extends RecoverDeadWorkerV2OutcomeBase {
  outcome: 'recovered' | 'already_running';
  committed: true;
  oldPaneId: string | null;
  newPaneId: string;
  requeuedTaskIds: string[];
  continuationSequenceByTask: Record<string, number>;
  stateRevision: number;
  activation: 'active' | 'services_pending';
  manifestSync: 'synced' | 'repair_required';
  servicesSync: 'synced' | 'repair_required';
  warnings: RecoverDeadWorkerV2Warning[];
}

export interface RecoverDeadWorkerV2Failure extends RecoverDeadWorkerV2OutcomeBase {
  outcome: 'failed' | 'commit_unknown';
  committed: false;
  error: RecoverDeadWorkerV2Error;
  message?: string;
  reservationsWritten?: boolean;
}

export type RecoverDeadWorkerV2Result = RecoverDeadWorkerV2Success | RecoverDeadWorkerV2Failure;

export interface TeamRuntimeOwnerEpoch {
  epoch: number;
  nonce: string;
  pid: number;
  process_started_at: string;
  created_at: string;
}

/** Durable lifecycle fence for a scale-up operation. */
export interface TeamScaleUpAttempt {
  /** Missing on older records, which cannot authorize instance-bound effects. */
  instance_id?: TeamInstanceId;
  operation_id: string;
  phase: 'reserved' | 'effects' | 'committed' | 'failed';
  pid: number;
  process_started_at: string;
  /** Token inherited by this operation's child processes (Git/hooks) and read from their environment. */
  descendant_marker?: string;
  /** Linux process groups this operation ran in. A hook that clears its environment is still in one of them. */
  process_groups?: number[];
  /** Workspace roots this operation's Git and hooks run in, for a hook that also started a new session. */
  operation_roots?: string[];
  state_revision: number;
  created_at: string;
  updated_at: string;
  failure_reason?: string;
}

export interface TeamRecoveryAttempt {
  request_id: string;
  recovery_id: string;
  worker_name: string;
  owner_epoch: number;
  owner_nonce: string;
  phase: 'reserved' | 'requeued' | 'ready' | 'active' | 'services_pending' | 'adopted' | 'failed';
  /** Pane identity of the worker before a recovery replaces its config row. */
  original_pane_id?: string;
  /** Set on last_recovery when the owner ended the request at its deadline. */
  failure_reason?: 'recovery_request_timeout';
  state_revision: number;
  created_at: string;
  updated_at: string;
}

/** How a team worker runs: over an ACP session of the runtime, or in its own screen (native). */
export type WorkerTransport = 'acp' | 'native';

export interface WorkerLaunchDescriptor {
  schema_version: 1;
  provider: CliAgentType;
  model: string | null;
  binary: string;
  args: string[];
  /** Set for a worker that runs over ACP. Absent for a native worker. */
  transport?: 'acp';
  /** Set for a custom provider: sha256 of its `team.customProviders` entry when the launch was built. */
  provider_config_sha256?: string;
  /** Identity of `binary` captured at preflight; present when OMC_WORKER_BINARY_ATTEST=1. */
  binary_attestation?: WorkerBinaryAttestation;
}

export type TeamCadencePolicy = 'disabled' | 'worker-auto-commit-v1';

export interface TeamServiceDescriptor {
  schema_version: 1;
  service_generation: number;
  service_attempt_id: string;
  auto_merge_enabled: boolean;
  workspace_root: string;
  leader_branch?: string;
  cadence_policy: TeamCadencePolicy;
}

/** Team leader identity */
export interface TeamLeader {
  session_id: string;
  thread_id?: string;
  worker_id: string;
  role: string;
}

/** Team transport/runtime policy configuration */
export interface TeamTransportPolicy {
  display_mode: 'split_pane' | 'auto';
  worker_launch_mode: 'interactive' | 'prompt';
  dispatch_mode: 'hook_preferred_with_fallback' | 'transport_direct';
  dispatch_ack_timeout_ms: number;
}

/** Team governance controls independent from transport/runtime policy */
export interface TeamGovernance {
  delegation_only: boolean;
  plan_approval_required: boolean;
  nested_teams_allowed: boolean;
  one_team_per_leader_session: boolean;
  cleanup_requires_all_workers_inactive: boolean;
}

/** Legacy alias kept for backwards compatibility when reading old manifests */
export type TeamPolicy = TeamTransportPolicy & Partial<TeamGovernance>;

/** Permissions snapshot captured at team creation */
export interface PermissionsSnapshot {
  approval_mode: string;
  sandbox_mode: string;
  network_access: boolean;
}

/** Repository of a multi-repo team workspace: its name in the workspace and its git root. */
export interface TeamWorkspaceRepo {
  name: string;
  repo_root: string;
}

/** V2 team manifest matching OMX schema */
export interface TeamManifestV2 {
  schema_version: 2;
  state_revision?: number;
  name: string;
  /** Immutable team incarnation. Legacy manifests may omit this for reads only. */
  instance_id?: TeamInstanceId;
  /** Immutable tmux server incarnation; absent for CMUX and legacy evidence. */
  tmux_server_identity?: TmuxServerIdentity;
  task: string;
  leader: TeamLeader;
  policy: TeamTransportPolicy;
  governance: TeamGovernance;
  permissions_snapshot: PermissionsSnapshot;
  tmux_session: string;
  worker_count: number;
  workers: WorkerInfo[];
  next_task_id: number;
  created_at: string;
  leader_cwd?: string;
  team_state_root?: string;
  workspace_mode?: 'single' | 'worktree';
  worktree_mode?: 'disabled' | 'detached' | 'named';
  /** Repositories of a multi-repo team. Absent for single-repo teams. */
  workspace_repos?: TeamWorkspaceRepo[];
  /** Base branch of the pull requests of the team PR flow (OMC_TEAM_PR_FLOW=1 at start). Absent when the flow is off. */
  pr_flow_base_branch?: string;
  /** Track record switch decided at team start from OMC_TEAM_TRACK_RECORD=1. Absent in older teams: off. */
  track_record_enabled?: boolean;
  /** Failures after which a task is not handed out again, from OMC_TEAM_TASK_FAILURE_LIMIT at team start. 0 turns the limit off. Absent: 3. */
  task_failure_limit?: number;
  /** Stacked task bases (OMC_TEAM_STACK_BASE=1 at team start). Absent when the switch was off. Read by the process that completes a task. */
  stack_base?: true;
  lifecycle_profile?: 'default' | 'linked_ralph';
  leader_pane_id: string | null;
  hud_pane_id: string | null;
  resize_hook_name: string | null;
  resize_hook_target: string | null;
  next_worker_index?: number;
  resolved_routing?: Record<CanonicalTeamRole, { primary: RoleAssignment; fallback: RoleAssignment }>;
  resolved_routing_roles?: CanonicalTeamRole[];
  external_models_defaults?: ExternalModelsDefaults;
  service_descriptor?: TeamServiceDescriptor;
  /** Host and boot the team was started or rebound on. Absent on teams created before this field. */
  host_boot?: TeamHostBoot;
}

/** Worker info within a team config */
export interface WorkerInfo {
  name: string;
  index: number;
  role: string;
  worker_cli?: CliAgentType;
  assigned_tasks: string[];
  pid?: number;
  pane_id?: string;
  working_dir?: string;
  worktree_repo_root?: string;
  worktree_path?: string;
  worktree_branch?: string;
  worktree_detached?: boolean;
  worktree_created?: boolean;
  team_state_root?: string;
  /** Set for a worker that runs on a remote host: the host, the workspace it works in there, and its remote worker id. Absent for a local worker. */
  remote?: { host: string; workspace: string; worker_id: string };
  /**
   * Verdict-output file path for CLI-worker output contract (AC-7).
   * Set when the worker was spawned for a reviewer role on any non-Claude
   * provider. Consumed by the worker-completion handler in runtime-v2.
   */
  output_file?: string;
  recovery_id?: string;
  replacement_generation?: number;
  pane_attempt_id?: string;
  launch_attempt_id?: string;
  proven_unspawned_pane?: boolean;
  operational_state?: 'starting' | 'active' | 'dead' | 'stopped';
  launch_descriptor?: WorkerLaunchDescriptor;
  /** CLI home of the account this worker's role names. Kept on the worker so a recovered worker gets the same home. */
  cli_home?: CliHome;
  /**
   * Explicit task role (task.role) that every owned task of the worker names, set at start and scale-up. Recovery reads it to
   * rebuild OMC_TEAM_ROLE and the read profile. Absent on older records, which get no role.
   */
  permission_role?: CanonicalTeamRole;
  /**
   * Whether the launch guarded this worker's read role (OMC_TEAM_READ_GUARD). Start and scale-up decide it from the same environment as
   * the launch flags and store it here; a resume reads it back instead of the environment. Absent on older records: a resume then
   * guards a read-role worker (isReadOnlyTeamWorker) and leaves any other worker unguarded.
   */
  read_guard?: boolean;
  /**
   * Environment the worker was launched with, so a recovered worker starts with the same provider settings. Holds only values
   * recordableLaunchEnv allows on disk. Absent on records written before this field existed.
   */
  launch_env?: Record<string, string>;
  /** Names of launch variables whose values are not kept (see recordableLaunchEnv). Written to the record only; nothing reads them back or reports them. */
  launch_env_missing_names?: string[];
  /**
   * Set while the worker is parked by a sleep or a restart. Without the worker's own pane_id the worker is stopped; with pane_id a return is
   * under way and not yet confirmed.
   */
  parked?: WorkerParked;
}

/** A worker taken out of its pane on purpose. */
export interface WorkerParked {
  /** Pane the worker had when it was parked. */
  pane_id: string;
  reason: 'sleep' | 'restart';
  /** The worker was interrupted before it was parked. */
  interrupted: boolean;
  parked_at: string;
  /** Conversation the worker resumes from; null when none was recorded. */
  conversation: { provider: string; session_id: string; transcript_path: string | null } | null;
  /** Set when a restart could not close the old launch. Only the recovery cleanup sets or clears it. */
  cleanup_pending?: true;
}

/** A launch environment variable name: the same shape the worker launch accepts for passthrough and provider keys. */
export const WORKER_LAUNCH_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Longest value a recorded launch environment keeps. */
export const WORKER_LAUNCH_ENV_VALUE_MAX_LENGTH = 4096;

/**
 * Structural check of a worker's recorded launch environment. A record without either field predates them and is valid, and so
 * are `{}` and an empty name list.
 */
export function isValidWorkerLaunchEnv(worker: unknown): boolean {
  if (!worker || typeof worker !== 'object' || Array.isArray(worker)) return false;
  const { launch_env, launch_env_missing_names } = worker as Record<string, unknown>;
  if (launch_env !== undefined) {
    if (!launch_env || typeof launch_env !== 'object' || Array.isArray(launch_env)) return false;
    for (const [name, value] of Object.entries(launch_env)) {
      if (!WORKER_LAUNCH_ENV_NAME_PATTERN.test(name)) return false;
      if (typeof value !== 'string' || value.length > WORKER_LAUNCH_ENV_VALUE_MAX_LENGTH) return false;
    }
  }
  if (launch_env_missing_names !== undefined) {
    if (!Array.isArray(launch_env_missing_names)) return false;
    return launch_env_missing_names.every((name) => typeof name === 'string' && WORKER_LAUNCH_ENV_NAME_PATTERN.test(name));
  }
  return true;
}

export interface TeamScaleDownAttempt {
  /** Missing on older records, which cannot authorize instance-bound effects. */
  instance_id?: TeamInstanceId;
  operation_id: string;
  phase: 'draining' | 'effects' | 'failed';
  pid: number;
  process_started_at: string;
  /** Start of the process that made the first attempt, once another process resumed it. Children of that attempt can be older than `process_started_at`. */
  first_process_started_at?: string;
  /** Token inherited by this operation's child processes (Git/hooks) and read from their environment. */
  descendant_marker?: string;
  /** Linux process groups this operation ran in. A hook that clears its environment is still in one of them. */
  process_groups?: number[];
  /** Workspace roots this operation's Git and hooks run in, for a hook that also started a new session. */
  operation_roots?: string[];
  workers: Array<{
    name: string;
    pane_id?: string;
    worktree_path?: string;
    worktree_created?: boolean;
    launch_attempt_id?: string;
    provider?: WorkerInfo['worker_cli'];
    launch_descriptor?: WorkerLaunchDescriptor;
  }>;
  state_revision: number;
  created_at: string;
  updated_at: string;
  failure_reason?: string;
}

export interface TeamShutdownAttempt {
  /** Preserve graceful worker vetoes when a persistent owner resumes cleanup. */
  force?: boolean;
  timeout_ms?: number;
  /** Required by instance-bound shutdown; older records are read-only evidence. */
  instance_id?: TeamInstanceId;
  nonce: string;
  pid: number;
  process_started_at: string;
  state_revision: number;
  created_at: string;
}

/** Process that runs the leader session. Absent when its start identity cannot be read. */
export interface TeamLeaderProcess {
  pid: number;
  start_identity: string;
  /** Boot of the host, or null when the platform does not report one. */
  boot_id: string | null;
  /** PID namespace of the process, or null outside Linux. */
  pid_namespace: string | null;
  /** Machine id of the host, or null when it is unknown or needs a process to read (macOS). Absent on records written before this field. */
  machine_id?: string | null;
}

/** A leader session the team had before the current one. */
export interface TeamFormerLeader {
  session_id: string;
  replaced_at: string;
}

/** Sleep state of a team. Absent while the team is awake. */
export interface TeamSleepState {
  phase: 'stopping' | 'partial' | 'asleep' | 'waking';
  reason: 'user' | 'leader_gone' | 'restart';
  owner: { pid: number; process_started_at: string };
  requested_at: string;
  updated_at: string;
}

/** Team configuration (V1 compat) */
export interface TeamConfig {
  name: string;
  /** Immutable team incarnation. Legacy configs may omit this for reads only. */
  instance_id?: TeamInstanceId;
  /** Immutable tmux server incarnation; absent for CMUX and legacy evidence. */
  tmux_server_identity?: TmuxServerIdentity;
  task: string;
  agent_type: string;
  worker_launch_mode: 'interactive' | 'prompt';
  policy?: TeamTransportPolicy;
  governance?: TeamGovernance;
  worker_count: number;
  max_workers: number;
  workers: WorkerInfo[];
  created_at: string;
  tmux_session: string;
  tmux_window_owned?: boolean;
  next_task_id: number;
  /**
   * Claude/OMC session that started this team. Distinct from `tmux_session`.
   * SessionEnd cleanup authorizes against this field, not the tmux target.
   */
  leader_session_id?: string;
  leader_cwd?: string;
  team_state_root?: string;
  workspace_mode?: 'single' | 'worktree';
  worktree_mode?: 'disabled' | 'detached' | 'named';
  /** Repositories of a multi-repo team. Absent for single-repo teams. */
  workspace_repos?: TeamWorkspaceRepo[];
  /** Base branch of the pull requests of the team PR flow (OMC_TEAM_PR_FLOW=1 at start). Absent when the flow is off. */
  pr_flow_base_branch?: string;
  /** Track record switch decided at team start from OMC_TEAM_TRACK_RECORD=1. Absent in older teams: off. */
  track_record_enabled?: boolean;
  /** Failures after which a task is not handed out again, from OMC_TEAM_TASK_FAILURE_LIMIT at team start. 0 turns the limit off. Absent: 3. */
  task_failure_limit?: number;
  /** Stacked task bases (OMC_TEAM_STACK_BASE=1 at team start). Absent when the switch was off. Read by the process that completes a task. */
  stack_base?: true;
  lifecycle_profile?: 'default' | 'linked_ralph';
  leader_pane_id: string | null;
  hud_pane_id: string | null;
  resize_hook_name: string | null;
  resize_hook_target: string | null;
  next_worker_index?: number;
  /**
   * Per-team resolved routing snapshot (Option E).
   * Populated at team creation by `buildResolvedRoutingSnapshot()`; read by
   * `scaleUp`, worker restart, and spawn paths. Immutable for the team's lifetime.
   */
  resolved_routing?: Record<CanonicalTeamRole, { primary: RoleAssignment; fallback: RoleAssignment }>;
  /** Canonical roles explicitly configured for routing; defaults are not opt-in routes. */
  resolved_routing_roles?: CanonicalTeamRole[];
  /** Immutable provider defaults captured at team creation for scale-up parity. */
  external_models_defaults?: ExternalModelsDefaults;
  state_revision?: number;
  runtime_owner_epoch?: TeamRuntimeOwnerEpoch;
  active_recovery?: TeamRecoveryAttempt;
  active_scale_down?: TeamScaleDownAttempt;
  active_scale_up?: TeamScaleUpAttempt;
  last_recovery?: TeamRecoveryAttempt;
  all_dead_recovery?: { detected_at: string; deadline_at: string; state_revision: number };
  service_descriptor?: TeamServiceDescriptor;
  lifecycle_state?: 'starting' | 'active' | 'shutting_down' | 'stopped';
  shutdown_attempt?: TeamShutdownAttempt;
  /** Host and boot the team was started or rebound on. Absent on teams created before this field. */
  host_boot?: TeamHostBoot;
  leader_process?: TeamLeaderProcess;
  /** Leader sessions replaced by a takeover, newest last. At most 100; older ones are dropped. */
  former_leaders?: TeamFormerLeader[];
  sleep?: TeamSleepState;
}

// ---------------------------------------------------------------------------
// Team-instance ownership and destruction contract
// ---------------------------------------------------------------------------

/** Caller input for creating or addressing one team incarnation. */
export interface TeamInstanceRequest {
  teamName: string;
  cwd: string;
  /** CLI/MCP callers provide this before spawning; direct callers may omit it. */
  instanceId?: TeamInstanceId;
}

/** Canonical immutable binding shared by every producer and destructive consumer. */
export interface TeamInstanceBinding {
  instance_id: TeamInstanceId;
  team_name: string;
  cwd: string;
  workspace_hash: string;
  state_root: string;
}

export interface TeamInstanceProcessIdentity {
  pid: number;
  process_started_at: string;
  nonce: string;
}

export type TeamInstanceReservationPhase = 'pending' | 'active';

/** Durable external startup reservation (kept outside the disposable state root). */
export interface TeamInstanceReservation {
  schema_version: 1;
  kind: 'team-instance-reservation';
  instance_id: TeamInstanceId;
  team_name: string;
  cwd: string;
  workspace_hash: string;
  state_root: string;
  phase: TeamInstanceReservationPhase;
  owner: TeamInstanceProcessIdentity;
  reservation_path: string;
  lifecycle_lock_path: string;
  created_at: string;
  updated_at: string;
}

/** Minimal config projection that may be persisted while effects are pending. */
export type TeamInstancePendingConfig = Pick<
  TeamConfig,
  'name' | 'instance_id' | 'leader_cwd' | 'team_state_root' | 'lifecycle_state'
> & {
  name: string;
  instance_id: TeamInstanceId;
  leader_cwd: string;
  team_state_root: string;
  lifecycle_state: 'starting';
};

/**
 * Explicit caller-owned proof that provider/pane/worktree teardown has already
 * completed. The instance module never infers provider death from a pane.
 */
export interface TeamInstanceDisposalAuthorization {
  protocol: 'caller-owned-final-state-v1';
  providers: 'disposed';
  panes: 'disposed';
  worktrees: 'disposed';
}

export type TeamInstanceCleanupPhase = 'prepared' | 'detached' | 'removing' | 'failed' | 'completed';

/** Durable external cleanup authority for one immutable team instance. */
export interface TeamInstanceCleanupRecord {
  schema_version: 1;
  kind: 'team-instance-cleanup';
  instance_id: TeamInstanceId;
  team_name: string;
  cwd: string;
  workspace_hash: string;
  state_root: string;
  detached_root: string;
  receipt_path: string;
  phase: TeamInstanceCleanupPhase;
  /** Set only after the original state root has been durably renamed. */
  detached_at?: string;
  authorization: TeamInstanceDisposalAuthorization;
  created_at: string;
  updated_at: string;
  failure_reason?: string;
}

export type TeamInstanceObservedState = 'missing' | 'empty' | 'bound';

export interface TeamInstanceAssertion {
  binding: TeamInstanceBinding;
  reservation: TeamInstanceReservation;
  observed_state: TeamInstanceObservedState;
}

export interface TeamInstanceCleanupResult {
  outcome: 'cleaned' | 'already_cleaned';
  binding: TeamInstanceBinding;
  receipt: TeamInstanceCleanupRecord;
}

/** Dispatch request kinds */
export type TeamDispatchRequestKind = 'inbox' | 'mailbox' | 'nudge';
export type TeamDispatchRequestStatus = 'pending' | 'notified' | 'delivered' | 'failed';
export type TeamDispatchTransportPreference = 'hook_preferred_with_fallback' | 'transport_direct' | 'prompt_stdin';

/** Dispatch request for worker notification */
export interface TeamDispatchRequest {
  request_id: string;
  kind: TeamDispatchRequestKind;
  team_name: string;
  to_worker: string;
  worker_index?: number;
  pane_id?: string;
  trigger_message: string;
  message_id?: string;
  inbox_correlation_key?: string;
  transport_preference: TeamDispatchTransportPreference;
  fallback_allowed: boolean;
  status: TeamDispatchRequestStatus;
  attempt_count: number;
  created_at: string;
  updated_at: string;
  notified_at?: string;
  delivered_at?: string;
  failed_at?: string;
  last_reason?: string;
}

/** Input for creating a dispatch request */
export interface TeamDispatchRequestInput {
  kind: TeamDispatchRequestKind;
  to_worker: string;
  worker_index?: number;
  pane_id?: string;
  trigger_message: string;
  message_id?: string;
  inbox_correlation_key?: string;
  transport_preference?: TeamDispatchTransportPreference;
  fallback_allowed?: boolean;
  last_reason?: string;
}

/** Team event emitted by the event bus */
export interface TeamEvent {
  event_id: string;
  team: string;
  type:
    | 'task_completed'
    | 'task_failed'
    | 'worker_idle'
    | 'worker_stopped'
    | 'message_received'
    | 'shutdown_ack'
    | 'shutdown_gate'
    | 'shutdown_gate_forced'
    | 'approval_decision'
    | 'team_leader_nudge';
  worker: string;
  task_id?: string;
  message_id?: string | null;
  reason?: string;
  next_action?: TeamLeaderNextAction;
  message?: string;
  /** Undelivered directed messages addressed TO the worker (issue #3662). */
  undelivered_inbound_count?: number;
  /** Undelivered directed messages FROM the worker (owed reports/acks, issue #3662). */
  undelivered_outbound_count?: number;
  created_at: string;
}

/** Kinds a mailbox message can carry; a message without a kind is a plain note. */
export const TEAM_MESSAGE_KINDS = ['ack', 'report', 'question'] as const;
export type TeamMessageKind = (typeof TEAM_MESSAGE_KINDS)[number];

/** Mailbox message between workers */
export interface TeamMailboxMessage {
  message_id: string;
  from_worker: string;
  to_worker: string;
  body: string;
  created_at: string;
  notified_at?: string;
  delivered_at?: string;
  kind?: TeamMessageKind;
  /** Set on a question once the leader has replied to its sender. */
  answered_at?: string;
}

/** Worker's mailbox */
export interface TeamMailbox {
  worker: string;
  messages: TeamMailboxMessage[];
}

/** Approval record for a task */
export interface TaskApprovalRecord {
  task_id: string;
  required: boolean;
  status: 'pending' | 'approved' | 'rejected';
  reviewer: string;
  decision_reason: string;
  decided_at: string;
}

/** Task readiness check result */
export type TaskReadiness =
  | { ready: true }
  | { ready: false; reason: 'blocked_dependency'; dependencies: string[] };

/** Result of claiming a task */
export type ClaimTaskResult =
  | { ok: true; task: TeamTaskV2; claimToken: string }
  | { ok: false; error: 'claim_conflict' | 'blocked_dependency' | 'task_not_found' | 'already_terminal' | 'worker_not_found' | 'stack_base_unavailable' | 'task_blocked_after_failures'; dependencies?: string[]; reason?: string };

/** Result of transitioning a task status */
export type TransitionTaskResult =
  | { ok: true; task: TeamTaskV2 }
  | { ok: false; error: 'claim_conflict' | 'invalid_transition' | 'task_not_found' | 'already_terminal' | 'lease_expired' | 'missing_delegation_compliance_evidence' };

/** Result of releasing a task claim */
export type ReleaseTaskClaimResult =
  | { ok: true; task: TeamTaskV2 }
  | { ok: false; error: 'claim_conflict' | 'task_not_found' | 'already_terminal' | 'lease_expired' };

/** Result of renewing a live task claim's lease */
export type RenewTaskClaimResult =
  | { ok: true; task: TeamTaskV2 }
  | { ok: false; error: 'claim_conflict' | 'task_not_found' | 'already_terminal' | 'invalid_transition' | 'lease_expired' };

/** Team summary for monitoring */
export interface TeamSummary {
  teamName: string;
  workerCount: number;
  team_state_root?: string;
  workspace_mode?: 'single' | 'worktree';
  worktree_mode?: 'disabled' | 'detached' | 'named';
  tasks: {
    total: number;
    pending: number;
    blocked: number;
    in_progress: number;
    completed: number;
    failed: number;
  };
  workers: Array<{
    name: string;
    alive: boolean;
    lastTurnAt: string | null;
    turnsWithoutProgress: number;
    working_dir?: string;
    worktree_repo_root?: string;
    worktree_path?: string;
    worktree_branch?: string;
    worktree_detached?: boolean;
    worktree_created?: boolean;
    team_state_root?: string;
  }>;
  nonReportingWorkers: string[];
  performance?: TeamSummaryPerformance;
}

/** Performance metrics for team summary */
export interface TeamSummaryPerformance {
  total_ms: number;
  tasks_loaded_ms: number;
  workers_polled_ms: number;
  task_count: number;
  worker_count: number;
}

/** Shutdown acknowledgment from a worker */
export interface ShutdownAck {
  status: 'accept' | 'reject';
  reason?: string;
  updated_at?: string;
}

/** Monitor snapshot state for delta detection */
export interface TeamMonitorSnapshotState {
  taskStatusById: Record<string, string>;
  workerAliveByName: Record<string, boolean>;
  workerLivenessByName?: Record<string, 'alive' | 'dead' | 'unknown'>;
  workerStateByName: Record<string, string>;
  workerTurnCountByName: Record<string, number>;
  workerTaskIdByName: Record<string, string>;
  /** Task and turn count per worker from which turns without progress are counted; kept while no new turns arrive. */
  workerTurnBaselineByName?: Record<string, { task_id: string; turn_count: number }>;
  /**
   * Pane activity digest per worker and when it last changed; unset when no pane read succeeded yet. `status` is the last
   * status that could be read. `observed` is true when `changed_at` is a digest change seen between two reads while `status`
   * stayed the same; the first read and a status write are not observed.
   */
  workerActivityByName?: Record<string, { digest: string; changed_at: string; observed?: boolean; status?: string }>;
  mailboxNotifiedByMessageId: Record<string, string>;
  completedEventTaskIds: Record<string, boolean>;
  monitorTimings?: {
    list_tasks_ms: number;
    worker_scan_ms: number;
    mailbox_delivery_ms: number;
    total_ms: number;
    updated_at: string;
  };
}

/** Phase state for team pipeline */
export interface TeamPhaseState {
  current_phase: TeamPhase;
  max_fix_attempts: number;
  current_fix_attempt: number;
  transitions: Array<{ from: string; to: string; at: string; reason?: string }>;
  updated_at: string;
}

/** Worker status for event-driven coordination */
export interface WorkerStatus {
  state: 'idle' | 'working' | 'blocked' | 'done' | 'failed' | 'draining' | 'unknown';
  current_task_id?: string;
  reason?: string;
  launch_attempt_id?: string;
  updated_at: string;
}

/** Worker heartbeat for liveness detection */
export interface WorkerHeartbeat {
  pid: number;
  last_turn_at: string;
  turn_count: number;
  alive: boolean;
}

export const DEFAULT_MAX_WORKERS = 20;
export const ABSOLUTE_MAX_WORKERS = 20;
