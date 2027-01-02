import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import {
  canonicalTeamStatePath,
  canonicalTeamStateRoot,
  teamIdentityCwd,
  TeamPaths,
  teamOmcRoot,
  teamStateRoot,
} from './state-paths.js';
import {
  TEAM_NAME_SAFE_PATTERN,
  WORKER_NAME_SAFE_PATTERN,
  TASK_ID_SAFE_PATTERN,
  TEAM_TASK_STATUSES,
  TEAM_EVENT_TYPES,
  TEAM_TASK_APPROVAL_STATUSES,
  type TeamTaskStatus,
  type TeamEventType,
  type TeamTaskApprovalStatus,
} from './contracts.js';
import {
  teamSendMessage as sendDirectMessage,
  teamBroadcast as broadcastMessage,
  teamListMailbox as listMailboxMessages,
  teamMarkMessageDelivered as markMessageDelivered,
  teamMarkMessageNotified as markMessageNotified,
  teamCreateTask,
  teamReadTask,
  teamListTasks,
  teamUpdateTask,
  teamClaimTask,
  teamTransitionTaskStatus,
  teamReleaseTaskClaim,
  teamRenewTaskClaim,
  teamReadConfig,
  teamRecordTaskInterruption,
  teamReadManifest,
  teamReadWorkerStatus,
  teamReadWorkerHeartbeat,
  teamUpdateWorkerHeartbeat,
  teamWriteWorkerInbox,
  teamWriteWorkerIdentity,
  teamAppendEvent,
  teamGetSummary,
  teamWriteShutdownRequest,
  teamReadShutdownAck,
  teamReadMonitorSnapshot,
  teamWriteMonitorSnapshot,
  teamReadTaskApproval,
  teamWriteTaskApproval,
  teamPublishTaskRecoveryCheckpoint,
  teamReadCanonicalMailboxMessageStrict,
  teamMarkQuestionsAnswered,
  teamExtendClaimForQuestion,
  type TeamMonitorSnapshotState,
} from './team-ops.js';
import {
  queueBroadcastMailboxMessage,
  queueDirectMailboxMessage,
  runMailboxNotificationAttempt,
  type DispatchOutcome,
} from './mcp-comm.js';
import { verifyTeamTargetOwnership } from './tmux-session.js';
import { readDispatchRequestStrict } from './dispatch-queue.js';
import {
  readCurrentMailboxNotificationGuard,
  type MailboxNotificationGuardInput,
  type MailboxNotificationGuardResult,
} from './mailbox-notification-guard.js';
import { listDispatchRequests, markDispatchRequestDelivered, markDispatchRequestNotified } from './dispatch-queue.js';
import { generateLeaderMailboxTriggerMessage, generateMailboxTriggerMessage } from './worker-bootstrap.js';
import { leaderAnswerCommand, leaderMarkDeliveredCommand, listOpenLeaderQuestions, messageKind } from './mailbox-unread.js';
import { shutdownTeamV2, recoverDeadWorkerV2, readRecoverDeadWorkerV2Outcome } from './runtime-v2.js';
import { retryTeamTask } from './task-retry.js';
import { notifyTaskBlocked } from './task-failure-notice.js';
import { teamCommandErrorText } from './team-command-errors.js';
import { readWorkerConversation, type WorkerConversation } from './worker-conversation.js';
import { isSafeRecoveryRequestId } from './recovery-request-store.js';
import { inspectTeamWorktreeCleanupSafety, workerWorktreeChanged } from './git-worktree.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { resolveHostBashSessionId } from '../lib/session-id.js';
import { isFormerLeaderSession, leaderMovedMessage } from './team-takeover.js';
import { executeRemoteTeamApi } from './remote-api-client.js';
import { isValidTeamInstanceId, TEAM_MESSAGE_KINDS } from './types.js';
import type {
  RecoverDeadWorkerV2Result,
  TeamConfig,
  TeamMailboxMessage,
  TeamMessageKind,
  TeamTaskDelegationPlan,
  WorkerInfo,
} from './types.js';

const TEAM_UPDATE_TASK_MUTABLE_FIELDS = new Set(['subject', 'description', 'blocked_by', 'requires_code_change', 'delegation']);
const TEAM_UPDATE_TASK_REQUEST_FIELDS = new Set(['team_name', 'task_id', 'workingDirectory', ...TEAM_UPDATE_TASK_MUTABLE_FIELDS]);
const RECOVER_WORKER_REQUEST_FIELDS = new Set(['team_name', 'worker', 'request_id', 'timeout_ms']);
const WRITE_TASK_CHECKPOINT_REQUEST_FIELDS = new Set([
  'team_name', 'task_id', 'worker', 'claim_token', 'task_version', 'sequence', 'resume_payload',
]);
const READ_RECOVERY_RESULT_REQUEST_FIELDS = new Set(['team_name', 'request_id']);
const RETRY_TASK_REQUEST_FIELDS = new Set(['team_name', 'task_id', 'worker', 'model', 'reasoning_effort', 'override_reason']);
const PR_RESULT_LINE = /^PR: https:\/\/\S+/m;
const logRecordInterruptionFailure = createSwallowedErrorLogger('team.api recover-worker interruption not recorded');

// Whether a task may have changed files: its owner's worktree changed since this task's baseline (the worktree HEAD when the task was
// claimed), so commits from an earlier task in a persistent worker are not attributed to a later read-only task. A task whose worktree or
// baseline cannot be read may have changed files, so it needs the PR line.
async function taskMayHaveChanges(teamName: string, taskId: string, config: TeamConfig, cwd: string): Promise<boolean> {
  const task = await teamReadTask(teamName, taskId, cwd);
  const owner = task?.owner;
  const worker = config.workers.find((entry) => entry.name === owner);
  if (!worker?.worktree_repo_root || !worker.worktree_path) return true;
  const metadata = task?.metadata;
  const baseline = typeof metadata?.worktree_baseline_commit === 'string' && metadata.worktree_baseline_commit.trim()
    ? metadata.worktree_baseline_commit.trim()
    : undefined;
  return workerWorktreeChanged(worker.worktree_repo_root, teamName, worker.name, worker.worktree_path, baseline) !== false;
}

const RECOVERY_ERROR_CODES = new Set([
  'invalid_input', 'team_not_found', 'worker_not_found', 'worker_not_dead', 'runtime_v2_required',
  'invalid_persisted_state', 'runtime_owner_unavailable', 'runtime_owner_fence_lost',
  'recovery_request_timeout', 'recovery_attempt_conflict', 'team_mutation_busy',
  'team_mutation_resume_required', 'team_shutting_down', 'team_session_dead',
  'worker_liveness_unknown', 'recovery_checkpoint_missing', 'recovery_checkpoint_malformed',
  'recovery_checkpoint_ambiguous', 'recovery_checkpoint_stale', 'task_requeue_failed',
  'launch_metadata_incomplete', 'launch_descriptor_unresolvable', 'spawn_failed',
  'startup_ack_timeout', 'worker_activation_failed', 'auto_merge_unavailable',
  'worker_cleanup_incomplete', 'worker_startup_not_ready', 'worker_binary_attestation_failed',
  'stale_state_revision', 'config_commit_failed',
]);

/** @deprecated use `omc team api` operations instead; removal in the next major */
export const LEGACY_TEAM_MCP_TOOLS = [
  'team_send_message',
  'team_broadcast',
  'team_mailbox_list',
  'team_mailbox_mark_delivered',
  'team_mailbox_mark_notified',
  'team_create_task',
  'team_read_task',
  'team_list_tasks',
  'team_update_task',
  'team_claim_task',
  'team_transition_task_status',
  'team_release_task_claim',
  'team_read_config',
  'team_read_manifest',
  'team_read_worker_status',
  'team_read_worker_heartbeat',
  'team_update_worker_heartbeat',
  'team_write_worker_inbox',
  'team_write_worker_identity',
  'team_append_event',
  'team_get_summary',
  'team_cleanup',
  'team_write_shutdown_request',
  'team_read_shutdown_ack',
  'team_read_monitor_snapshot',
  'team_write_monitor_snapshot',
  'team_read_task_approval',
  'team_write_task_approval',
] as const;

export const TEAM_API_OPERATIONS = [
  'send-message',
  'broadcast',
  'mailbox-list',
  'mailbox-mark-delivered',
  'mailbox-mark-notified',
  'create-task',
  'read-task',
  'list-tasks',
  'update-task',
  'claim-task',
  'transition-task-status',
  'release-task-claim',
  'renew-task-claim',
  'read-config',
  'read-manifest',
  'read-worker-status',
  'read-worker-heartbeat',
  'update-worker-heartbeat',
  'write-worker-inbox',
  'write-worker-identity',
  'append-event',
  'get-summary',
  'cleanup',
  'write-shutdown-request',
  'read-shutdown-ack',
  'read-monitor-snapshot',
  'write-monitor-snapshot',
  'read-task-approval',
  'write-task-approval',
  'orphan-cleanup',
  'recover-worker',
  'write-task-checkpoint',
  'read-recovery-result',
  'retry-task',
] as const;

export type TeamApiOperation = typeof TEAM_API_OPERATIONS[number];

export type TeamApiEnvelope =
  | { ok: true; operation: TeamApiOperation; data: Record<string, unknown> }
  | { ok: false; operation: TeamApiOperation | 'unknown'; error: { code: string; message: string } };

/** Event types OMC writes itself, when a team sleeps, wakes or changes its leader; append-event refuses them from any caller. */
const OMC_ONLY_EVENT_TYPES: readonly TeamEventType[] = ['team_sleep', 'team_wake', 'team_takeover'];
/** Event types append-event accepts: every team event type except the ones OMC writes itself. */
const APPENDABLE_EVENT_TYPES: readonly TeamEventType[] = TEAM_EVENT_TYPES.filter((type) => !OMC_ONLY_EVENT_TYPES.includes(type));

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value);
}

function parseValidatedTaskIdArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of task IDs (strings)`);
  }
  const taskIds: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`${fieldName} entries must be strings`);
    }
    const normalized = item.trim();
    if (!TASK_ID_SAFE_PATTERN.test(normalized)) {
      throw new Error(`${fieldName} contains invalid task ID: "${item}"`);
    }
    taskIds.push(normalized);
  }
  return taskIds;
}

function parseTaskDelegationPlan(value: unknown): TeamTaskDelegationPlan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('delegation must be an object');
  }
  const raw = value as Record<string, unknown>;
  const mode = raw.mode;
  if (mode !== 'none' && mode !== 'optional' && mode !== 'auto' && mode !== 'required') {
    throw new Error('delegation.mode must be one of: none, optional, auto, required');
  }
  const plan: TeamTaskDelegationPlan = { mode };
  if ('max_parallel_subtasks' in raw) {
    if (!isFiniteInteger(raw.max_parallel_subtasks) || raw.max_parallel_subtasks < 1) {
      throw new Error('delegation.max_parallel_subtasks must be a positive integer when provided');
    }
    plan.max_parallel_subtasks = raw.max_parallel_subtasks;
  }
  if ('required_parallel_probe' in raw) {
    if (typeof raw.required_parallel_probe !== 'boolean') throw new Error('delegation.required_parallel_probe must be a boolean when provided');
    plan.required_parallel_probe = raw.required_parallel_probe;
  }
  if ('spawn_before_serial_search_threshold' in raw) {
    if (!isFiniteInteger(raw.spawn_before_serial_search_threshold) || raw.spawn_before_serial_search_threshold < 1) {
      throw new Error('delegation.spawn_before_serial_search_threshold must be a positive integer when provided');
    }
    plan.spawn_before_serial_search_threshold = raw.spawn_before_serial_search_threshold;
  }
  if ('child_model_policy' in raw) {
    const policy = raw.child_model_policy;
    if (policy !== 'standard' && policy !== 'fast' && policy !== 'inherit' && policy !== 'frontier') {
      throw new Error('delegation.child_model_policy must be one of: standard, fast, inherit, frontier');
    }
    plan.child_model_policy = policy;
  }
  if ('child_model' in raw) {
    if (typeof raw.child_model !== 'string') throw new Error('delegation.child_model must be a string when provided');
    plan.child_model = raw.child_model;
  }
  if ('subtask_candidates' in raw) {
    if (!Array.isArray(raw.subtask_candidates) || !raw.subtask_candidates.every((item) => typeof item === 'string')) {
      throw new Error('delegation.subtask_candidates must be an array of strings when provided');
    }
    plan.subtask_candidates = raw.subtask_candidates;
  }
  if ('child_report_format' in raw) {
    const format = raw.child_report_format;
    if (format !== 'bullets' && format !== 'json') throw new Error('delegation.child_report_format must be bullets or json when provided');
    plan.child_report_format = format;
  }
  if ('skip_allowed_reason_required' in raw) {
    if (typeof raw.skip_allowed_reason_required !== 'boolean') throw new Error('delegation.skip_allowed_reason_required must be a boolean when provided');
    plan.skip_allowed_reason_required = raw.skip_allowed_reason_required;
  }
  return plan;
}

function teamStateExists(teamName: string, candidateCwd: string): boolean {
  if (!TEAM_NAME_SAFE_PATTERN.test(teamName)) return false;
  const teamRoot = join(teamOmcRoot(candidateCwd), 'state', 'team', teamName);
  return existsSync(join(teamRoot, 'config.json')) || existsSync(join(teamRoot, 'tasks')) || existsSync(teamRoot);
}

function parseTeamWorkerEnv(raw: string | undefined): { teamName: string; workerName: string } | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const match = /^([a-z0-9][a-z0-9-]{0,29})\/(worker-\d+)$/.exec(raw.trim());
  if (!match) return null;
  return { teamName: match[1], workerName: match[2] };
}

function parseTeamWorkerContextFromEnv(env: NodeJS.ProcessEnv = process.env): { teamName: string; workerName: string } | null {
  return parseTeamWorkerEnv(env.OMC_TEAM_WORKER) ?? parseTeamWorkerEnv(env.OMX_TEAM_WORKER);
}

function readTeamStateRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidate = typeof env.OMC_TEAM_STATE_ROOT === 'string' && env.OMC_TEAM_STATE_ROOT.trim() !== ''
    ? env.OMC_TEAM_STATE_ROOT.trim()
    : (typeof env.OMX_TEAM_STATE_ROOT === 'string' && env.OMX_TEAM_STATE_ROOT.trim() !== ''
      ? env.OMX_TEAM_STATE_ROOT.trim()
      : '');
  return candidate || null;
}

export function resolveTeamApiCliCommand(env: NodeJS.ProcessEnv = process.env): 'omc team api' | 'omx team api' {
  const hasOmcContext = (
    (typeof env.OMC_TEAM_WORKER === 'string' && env.OMC_TEAM_WORKER.trim() !== '')
    || (typeof env.OMC_TEAM_STATE_ROOT === 'string' && env.OMC_TEAM_STATE_ROOT.trim() !== '')
  );
  if (hasOmcContext) return 'omc team api';

  const hasOmxContext = (
    (typeof env.OMX_TEAM_WORKER === 'string' && env.OMX_TEAM_WORKER.trim() !== '')
    || (typeof env.OMX_TEAM_STATE_ROOT === 'string' && env.OMX_TEAM_STATE_ROOT.trim() !== '')
  );
  if (hasOmxContext) return 'omx team api';

  return 'omc team api';
}

/**
 * Classify team configs BEFORE relying on canonicalized shape.
 * V1 (legacy) configs are identified by the durable `agentTypes` field.
 * An empty `workers: []` array must NOT be treated as V2 provenance — that is
 * often injected by canonicalizeTeamConfigWorkers on raw V1 configs.
 */
function isLegacyRuntimeConfig(config: unknown): config is {
  agentTypes: unknown[];
  tmuxSession?: string;
  leaderPaneId?: string | null;
  tmuxOwnsWindow?: boolean;
} {
  return !!config && typeof config === 'object'
    && Array.isArray((config as { agentTypes?: unknown[] }).agentTypes);
}

function isRuntimeV2Config(config: unknown): config is { workers: unknown[] } {
  if (!config || typeof config !== 'object') return false;
  // Legacy agentTypes provenance wins over any workers array (including []).
  // teamReadConfig preserves agentTypes for on-disk V1 configs so they never
  // reach this branch after empty-workers canonicalization.
  if (isLegacyRuntimeConfig(config)) return false;
  return Array.isArray((config as { workers?: unknown[] }).workers);
}

function assertNoNativeWorktreeCleanupEvidence(teamName: string, cwd: string): void {
  const safety = inspectTeamWorktreeCleanupSafety(teamName, cwd);
  if (!safety.hasEvidence) return;

  const evidence = safety.blockers.length > 0
    ? safety.blockers
    : safety.entries.map((entry) => ({
      workerName: entry.workerName,
      path: entry.path,
      reason: 'worktree_cleanup_evidence_present',
    }));
  const details = evidence
    .map((item) => `${item.workerName}:${item.reason}:${item.path}`)
    .join(';');
  throw new Error(`cleanup_blocked:worktree_cleanup_evidence_present:${details}`);
}

async function executeTeamCleanupViaRuntime(
  teamName: string,
  cwd: string,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<void> {
  let config: unknown;
  try {
    config = await teamReadConfig(teamName, cwd) as unknown;
  } catch (error) {
    assertNoNativeWorktreeCleanupEvidence(teamName, cwd);
    throw error;
  }

  if (!config) {
    assertNoNativeWorktreeCleanupEvidence(teamName, cwd);
    throw new Error('team_shutdown_preserved:config_missing_cleanup_evidence');
  }

  // Legacy configs and unknown state are diagnostic evidence only. Cleanup
  // requires a V2 config with an immutable instance identity so the runtime
  // can prove provider, ownership, and active-operation fences.
  if (isLegacyRuntimeConfig(config) || !isRuntimeV2Config(config)) {
    assertNoNativeWorktreeCleanupEvidence(teamName, cwd);
    throw new Error('team_shutdown_preserved:config_cleanup_unsupported');
  }

  const instanceId = (config as { instance_id?: unknown }).instance_id;
  if (!isValidTeamInstanceId(instanceId)) {
    assertNoNativeWorktreeCleanupEvidence(teamName, cwd);
    throw new Error('team_shutdown_preserved:instance_identity_missing');
  }

  const shutdown = await shutdownTeamV2(teamName, cwd, {
    ...options,
    instanceId,
    closedBy: 'api',
  });
  if (shutdown.outcome !== 'cleaned') throw new Error(`team_shutdown_${shutdown.outcome}:${shutdown.reason}`);
}

interface TeamStateLocationMetadata {
  leaderCwd: string | null;
  teamStateRoot: string | null;
}

function readTeamStateLocationMetadata(path: string): TeamStateLocationMetadata | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { leader_cwd?: unknown; team_state_root?: unknown };
    return {
      leaderCwd: typeof parsed.leader_cwd === 'string' && parsed.leader_cwd.trim() !== ''
        ? parsed.leader_cwd.trim()
        : null,
      teamStateRoot: typeof parsed.team_state_root === 'string' && parsed.team_state_root.trim() !== ''
        ? parsed.team_state_root.trim()
        : null,
    };
  } catch {
    return null;
  }
}

function stateRootToWorkingDirectory(stateRoot: string): string {
  const absolute = resolvePath(stateRoot);
  const normalized = absolute.replaceAll('\\', '/');

  for (const marker of ['/.omc/state/team/', '/.omx/state/team/']) {
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      const workspaceRoot = absolute.slice(0, idx);
      if (workspaceRoot && workspaceRoot !== '/') return workspaceRoot;
      return dirname(dirname(dirname(dirname(absolute))));
    }
  }

  for (const marker of ['/.omc/state', '/.omx/state']) {
    const idx = normalized.lastIndexOf(marker);
    if (idx >= 0) {
      const workspaceRoot = absolute.slice(0, idx);
      if (workspaceRoot && workspaceRoot !== '/') return workspaceRoot;
      return dirname(dirname(absolute));
    }
  }

  return dirname(dirname(absolute));
}

function teamStateRootsMatch(
  teamName: string,
  leaderCwd: string,
  advertisedRoot: string,
  discoveredRoot: string,
  discoveredCwd: string,
): boolean {
  const expectedCanonicalRoot = resolvePath(canonicalTeamStateRoot(leaderCwd, teamName));
  const matchesExpectedRoot = (root: string, cwd: string): boolean => {
    return resolvePath(canonicalTeamStatePath(cwd, root)) === expectedCanonicalRoot;
  };

  return matchesExpectedRoot(advertisedRoot, leaderCwd)
    && matchesExpectedRoot(discoveredRoot, discoveredCwd);
}

function resolveTeamWorkingDirectoryFromMetadata(
  teamName: string,
  candidateCwd: string,
): string | null {
  const teamRoot = join(teamOmcRoot(candidateCwd), 'state', 'team', teamName);
  if (!existsSync(teamRoot)) return null;

  const resolveValidatedLeaderCwd = (path: string): string | null => {
    const metadata = readTeamStateLocationMetadata(path);
    if (!metadata?.leaderCwd || !metadata.teamStateRoot) return null;
    try {
      if (!teamStateRootsMatch(teamName, metadata.leaderCwd, metadata.teamStateRoot, teamRoot, candidateCwd)) return null;
      return teamIdentityCwd(metadata.leaderCwd);
    } catch {
      return null;
    }
  };

  const metadataPaths = [
    join(teamRoot, 'config.json'),
    join(teamRoot, 'manifest.json'),
    join(teamRoot, 'manifest.v2.json'),
  ];
  for (const metadataPath of metadataPaths) {
    const leaderCwd = resolveValidatedLeaderCwd(metadataPath);
    if (leaderCwd) return leaderCwd;
  }

  return null;
}

function resolveTeamWorkingDirectory(teamName: string, preferredCwd: string): string {
  const normalizedTeamName = String(teamName || '').trim();
  if (!normalizedTeamName) return preferredCwd;
  const envTeamStateRoot = readTeamStateRootFromEnv();
  if (typeof envTeamStateRoot === 'string' && envTeamStateRoot.trim() !== '') {
    const leaderCwd = process.env.OMC_TEAM_LEADER_CWD?.trim();
    // Centralized state roots do not encode their originating workspace path.
    // The worker launch env carries both values, so trust the cwd only when it
    // resolves to the exact team root advertised to this worker.
    if (
      leaderCwd
      && teamStateExists(normalizedTeamName, leaderCwd)
      && teamStateRootsMatch(
        normalizedTeamName,
        leaderCwd,
        envTeamStateRoot,
        join(teamOmcRoot(leaderCwd), 'state', 'team', normalizedTeamName),
        leaderCwd,
      )
    ) {
      return teamIdentityCwd(leaderCwd);
    }

    const envWorkingDirectory = stateRootToWorkingDirectory(envTeamStateRoot.trim());
    if (teamStateExists(normalizedTeamName, envWorkingDirectory)) {
      return envWorkingDirectory;
    }
  }

  const seeds: string[] = [];
  for (const seed of [preferredCwd, process.cwd()]) {
    if (typeof seed !== 'string' || seed.trim() === '') continue;
    if (!seeds.includes(seed)) seeds.push(seed);
  }

  for (const seed of seeds) {
    let cursor = seed;
    while (cursor) {
      if (teamStateExists(normalizedTeamName, cursor)) {
        return resolveTeamWorkingDirectoryFromMetadata(normalizedTeamName, cursor) ?? cursor;
      }
      const parent = dirname(cursor);
      if (!parent || parent === cursor) break;
      cursor = parent;
    }
  }
  return preferredCwd;
}

function normalizeTeamName(toolOrOperationName: string): string {
  const normalized = toolOrOperationName.trim().toLowerCase();
  const withoutPrefix = normalized.startsWith('team_') ? normalized.slice('team_'.length) : normalized;
  return withoutPrefix.replaceAll('_', '-');
}

export function resolveTeamApiOperation(name: string): TeamApiOperation | null {
  const normalized = normalizeTeamName(name);
  return TEAM_API_OPERATIONS.includes(normalized as TeamApiOperation) ? (normalized as TeamApiOperation) : null;
}

/** @deprecated No replacement; removal in the next major. */
export function buildLegacyTeamDeprecationHint(
  legacyName: string,
  originalArgs?: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const operation = resolveTeamApiOperation(legacyName);
  const payload = JSON.stringify(originalArgs ?? {});
  const teamApiCli = resolveTeamApiCliCommand(env);
  if (!operation) {
    return `Use CLI interop: ${teamApiCli} <operation> --input '${payload}' --json`;
  }
  return `Use CLI interop: ${teamApiCli} ${operation} --input '${payload}' --json`;
}


const WORKTREE_TRIGGER_STATE_ROOT = '$OMC_TEAM_STATE_ROOT';

function resolveInstructionStateRoot(_worktreePath: string | null | undefined, cwd?: string, teamName?: string): string {
  if (process.platform === 'win32' && cwd && teamName) return teamStateRoot(cwd, teamName);
  return WORKTREE_TRIGGER_STATE_ROOT;
}

/** The launch marker is ` [launch:<12 characters>]`; a trigger that would reach this length with it stays as it is. */
const LAUNCH_MARKER_TRIGGER_LIMIT = 200;

/**
 * Adds the launch marker to the trigger of a Codex worker whose conversation is not recorded for its current launch attempt.
 * The marker lands in the rollout, which is how the conversation is found later. Other providers and the leader keep the
 * trigger as it is.
 */
export function withLaunchMarker(trigger: string, worker: WorkerInfo, conversation: WorkerConversation | null): string {
  const attemptId = worker.launch_attempt_id;
  if (worker.worker_cli !== 'codex' || !attemptId) return trigger;
  if (conversation?.launch_attempt_id === attemptId) return trigger;
  const marked = `${trigger} [launch:${attemptId.slice(0, 12)}]`;
  return marked.length >= LAUNCH_MARKER_TRIGGER_LIMIT ? trigger : marked;
}

/**
 * The mailbox trigger for a worker, with the launch marker where withLaunchMarker asks for it. The conversation is read only
 * for a Codex worker with a launch attempt. A failed read counts as no recorded conversation, so the message is still sent.
 */
async function mailboxTriggerForWorker(
  teamName: string,
  worker: WorkerInfo | undefined,
  trigger: string,
  cwd: string,
): Promise<string> {
  if (!worker || worker.worker_cli !== 'codex' || !worker.launch_attempt_id) return trigger;
  let conversation: WorkerConversation | null;
  try {
    conversation = await readWorkerConversation(teamName, worker.name, cwd);
  } catch {
    conversation = null;
  }
  return withLaunchMarker(trigger, worker, conversation);
}

/** The trigger text for a mailbox notification; the same text is used when a message is sent and when it is redriven. */
export async function mailboxTriggerFor(
  teamName: string,
  config: TeamConfig,
  toWorker: string,
  target: WorkerDispatchTarget,
  cwd: string,
): Promise<string> {
  if (toWorker === 'leader-fixed') return generateLeaderMailboxTriggerMessage(teamName, target.instructionStateRoot);
  return mailboxTriggerForWorker(
    teamName,
    config.workers.find((worker) => worker.name === toWorker),
    generateMailboxTriggerMessage(teamName, toWorker, 1, target.instructionStateRoot),
    cwd,
  );
}

function hasExactText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

/**
 * Older leader mailbox requests did not always persist pane_id. The leader
 * target is canonical config metadata, so rehydrate only that optional legacy
 * field for the strict guard; every durable identity field remains exact.
 */
async function readMailboxGuardWithCanonicalLeaderTarget(
  input: MailboxNotificationGuardInput,
  cwd: string,
): Promise<MailboxNotificationGuardResult> {
  let configPromise: ReturnType<typeof teamReadConfig> | undefined;
  const readConfig = () => {
    configPromise ??= teamReadConfig(input.teamName, cwd);
    return configPromise;
  };
  return readCurrentMailboxNotificationGuard(input, cwd, {
    readConfig,
    readStrictDispatchRequest: async (teamName, requestId, requestCwd) => {
      const [dispatch, config] = await Promise.all([
        readDispatchRequestStrict(teamName, requestId, requestCwd),
        readConfig(),
      ]);
      const canonicalLeaderPaneId = config?.leader_pane_id;
      if (
        dispatch.kind === 'valid'
        && input.recipient === 'leader-fixed'
        && dispatch.request.to_worker === 'leader-fixed'
        && dispatch.request.pane_id === undefined
        && hasExactText(canonicalLeaderPaneId)
      ) {
        return { kind: 'valid', request: { ...dispatch.request, pane_id: canonicalLeaderPaneId } };
      }
      return dispatch;
    },
    readStrictMailboxMessage: teamReadCanonicalMailboxMessageStrict,
    verifyProviderOwnership: verifyTeamTargetOwnership,
  });
}

export async function notifyMailboxTarget(params: {
  teamName: string;
  toWorker: string;
  triggerMessage: string;
  requestId: string;
  messageId: string;
  cwd: string;
}): Promise<DispatchOutcome> {
  // A remote worker's pane lives on its host, where the remote bridge announces the message. The local pane is not written.
  // An unreadable config is left to the guarded attempt below, which reports it as a busy notification.
  const recipient = await teamReadConfig(params.teamName, params.cwd)
    .then((config) => config?.workers.find((worker) => worker.name === params.toWorker))
    .catch(() => undefined);
  if (recipient?.remote !== undefined) return { ok: true, transport: 'none', reason: 'remote_bridge' };

  return runMailboxNotificationAttempt({
    teamName: params.teamName,
    recipient: params.toWorker,
    requestId: params.requestId,
    messageId: params.messageId,
    triggerMessage: params.triggerMessage,
    cwd: params.cwd,
  }, {
    readGuard: readMailboxGuardWithCanonicalLeaderTarget,
  });
}

export interface WorkerDispatchTarget {
  paneId?: string;
  workerIndex?: number;
  instructionStateRoot?: string;
}

export function findWorkerDispatchTarget(
  teamName: string,
  toWorker: string,
  cwd: string,
): Promise<WorkerDispatchTarget>
{
  return teamReadConfig(teamName, cwd).then((config) => {
    if (toWorker === 'leader-fixed') {
      // The relative default resolves against the leader's own cwd (config.leader_cwd), so it is kept only when that cwd is the
      // state root's repository root. Any other leader, or a config without leader_cwd, gets the absolute state root.
      const stateRoot = teamStateRoot(cwd, teamName);
      const leaderCwd = config?.leader_cwd;
      const startedAtRoot = leaderCwd !== undefined && stateRoot === join(resolvePath(leaderCwd), TeamPaths.root(teamName));
      return { paneId: config?.leader_pane_id ?? undefined, instructionStateRoot: startedAtRoot ? undefined : stateRoot };
    }
    const recipient = config?.workers.find((worker) => worker.name === toWorker);
    return {
      paneId: recipient?.pane_id,
      workerIndex: recipient?.index,
      instructionStateRoot: resolveInstructionStateRoot(recipient?.worktree_path, cwd, teamName),
    };
  });
}

async function findMailboxDispatchRequestId(
  teamName: string,
  workerName: string,
  messageId: string,
  cwd: string,
): Promise<string | null> {
  const requests = await listDispatchRequests(
    teamName,
    cwd,
    { kind: 'mailbox', to_worker: workerName },
  );
  const matching = requests
    .filter((request) => request.message_id === messageId)
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
  return matching[0]?.request_id ?? null;
}

async function syncMailboxDispatchNotified(
  teamName: string,
  workerName: string,
  messageId: string,
  cwd: string,
): Promise<void> {
  const logDispatchSyncFailure = createSwallowedErrorLogger(
    'team.api-interop syncMailboxDispatchNotified dispatch state sync failed',
  );
  const requestId = await findMailboxDispatchRequestId(teamName, workerName, messageId, cwd);
  if (!requestId) return;
  await markDispatchRequestNotified(
    teamName,
    requestId,
    { message_id: messageId, last_reason: 'mailbox_mark_notified' },
    cwd,
  ).catch(logDispatchSyncFailure);
}

async function syncMailboxDispatchDelivered(
  teamName: string,
  workerName: string,
  messageId: string,
  cwd: string,
): Promise<void> {
  const logDispatchSyncFailure = createSwallowedErrorLogger(
    'team.api-interop syncMailboxDispatchDelivered dispatch state sync failed',
  );
  const requestId = await findMailboxDispatchRequestId(teamName, workerName, messageId, cwd);
  if (!requestId) return;

  await markDispatchRequestNotified(
    teamName,
    requestId,
    { message_id: messageId, last_reason: 'mailbox_mark_delivered' },
    cwd,
  ).catch(logDispatchSyncFailure);
  await markDispatchRequestDelivered(
    teamName,
    requestId,
    { message_id: messageId, last_reason: 'mailbox_mark_delivered' },
    cwd,
  ).catch(logDispatchSyncFailure);
}

function isTeamMessageKind(value: unknown): value is TeamMessageKind {
  return (TEAM_MESSAGE_KINDS as readonly unknown[]).includes(value);
}

/**
 * Runs the question bookkeeping after a direct message is saved. A leader message closes the helper's questions created up to it;
 * a helper question extends the claims the helper holds. Each step logs its own failure, and the saved message stays sent.
 */
async function applyQuestionStateAfterSend(
  teamName: string,
  fromWorker: string,
  toWorker: string,
  kind: TeamMessageKind | undefined,
  sent: TeamMailboxMessage,
  cwd: string,
): Promise<void> {
  const logAnswerFailure = createSwallowedErrorLogger('team.api-interop send-message marking questions answered failed');
  const logExtendFailure = createSwallowedErrorLogger('team.api-interop send-message extending question claims failed');
  if (fromWorker === 'leader-fixed' && toWorker !== 'leader-fixed') {
    await teamMarkQuestionsAnswered(teamName, toWorker, sent.created_at, cwd).catch(logAnswerFailure);
  }
  if (toWorker === 'leader-fixed' && kind === 'question') {
    await teamExtendClaimForQuestion(teamName, fromWorker, cwd).catch(logExtendFailure);
  }
}

function validateCommonFields(args: Record<string, unknown>): void {
  const teamName = String(args.team_name || '').trim();
  if (teamName && !TEAM_NAME_SAFE_PATTERN.test(teamName)) {
    throw new Error(`Invalid team_name: "${teamName}". Must match /^[a-z0-9][a-z0-9-]{0,29}$/ (lowercase alphanumeric + hyphens, max 30 chars).`);
  }

  for (const workerField of ['worker', 'from_worker', 'to_worker']) {
    const workerVal = String(args[workerField] || '').trim();
    if (workerVal && !WORKER_NAME_SAFE_PATTERN.test(workerVal)) {
      throw new Error(`Invalid ${workerField}: "${workerVal}". Must match /^[a-z0-9][a-z0-9-]{0,63}$/ (lowercase alphanumeric + hyphens, max 64 chars).`);
    }
  }

  const rawTaskId = String(args.task_id || '').trim();
  if (rawTaskId && !TASK_ID_SAFE_PATTERN.test(rawTaskId)) {
    throw new Error(`Invalid task_id: "${rawTaskId}". Must be a positive integer (digits only, max 20 digits).`);
  }
}

function unsupportedFields(args: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(args).filter((field) => !allowed.has(field));
}

function requiredString(args: Record<string, unknown>, field: string): string | null {
  const value = args[field];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Writes made as the leader: a session that a takeover replaced may not make them any more. Workers never write these, and the
 * current leader is never a former one, so neither is refused.
 */
function writesAsLeader(operation: TeamApiOperation, args: Record<string, unknown>): boolean {
  if (operation === 'create-task' || operation === 'update-task' || operation === 'write-worker-inbox' || operation === 'recover-worker'
    || operation === 'cleanup' || operation === 'orphan-cleanup' || operation === 'write-shutdown-request' || operation === 'write-task-approval') return true;
  if (operation === 'mailbox-mark-delivered' || operation === 'mailbox-mark-notified') return String(args.worker || '').trim() === 'leader-fixed';
  return (operation === 'send-message' || operation === 'broadcast') && String(args.from_worker || '').trim() === 'leader-fixed';
}

/**
 * The next steps for the leader's mailbox listing: how to mark a report it has handled, and how to answer an open question.
 * Nothing when only an ACK is unread. An open question is not a report, so it gets only the answer sentence.
 */
function leaderMailboxNext(
  teamName: string,
  messages: readonly TeamMailboxMessage[],
  openIds: ReadonlySet<string>,
): string | undefined {
  const sentences: string[] = [];
  if (messages.some((message) => !message.delivered_at && messageKind(message) !== 'ack' && !openIds.has(message.message_id))) {
    sentences.push(`Mark each report you have handled: ${leaderMarkDeliveredCommand(teamName, '<message_id>')}`);
  }
  if (messages.some((message) => openIds.has(message.message_id))) {
    sentences.push(`Answer each open question. Reading or marking it does not close it:\n${leaderAnswerCommand(teamName, '<worker>')}`);
  }
  return sentences.length > 0 ? sentences.join('\n') : undefined;
}

/** Options only the leader's remote request path sets; the public CLI never passes them, and request arguments never reach them. */
export interface TeamApiInternalOptions {
  /** Stable id of the message a send-message writes, or of the broadcast whose recipient copies derive theirs from it. */
  messageId?: string;
  /**
   * The worker the leader has already checked for this request, from its own state. It stands in for the worker environment, which
   * the leader does not carry. Only the leader's own callers set it.
   */
  workerContext?: { teamName: string; workerName: string };
}

/**
 * The id of one recipient's copy of a broadcast: a version 5 style UUID of the broadcast's id and the recipient, so a replay of the
 * broadcast reaches the same messages.
 */
function broadcastRecipientMessageId(broadcastId: string, recipient: string): string {
  const bytes = createHash('sha256').update(`${broadcastId}\n${recipient}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function executeTeamApiOperation(
  operation: TeamApiOperation,
  args: Record<string, unknown>,
  fallbackCwd: string,
  internal: TeamApiInternalOptions = {},
): Promise<TeamApiEnvelope> {
  try {
    validateCommonFields(args);
    const remoteHome = process.env.OMC_TEAM_REMOTE_HOME?.trim();
    if (remoteHome) return await executeRemoteTeamApi(remoteHome, operation, args);
    const teamNameForCwd = String(args.team_name || '').trim();
    const cwd = teamNameForCwd ? resolveTeamWorkingDirectory(teamNameForCwd, fallbackCwd) : fallbackCwd;
    if (teamNameForCwd && writesAsLeader(operation, args)
      && await isFormerLeaderSession(teamNameForCwd, cwd, resolveHostBashSessionId())) {
      return { ok: false, operation, error: { code: 'leader_moved', message: leaderMovedMessage(teamNameForCwd) } };
    }

    switch (operation) {
      case 'recover-worker': {
        const unsupported = unsupportedFields(args, RECOVER_WORKER_REQUEST_FIELDS);
        if (unsupported.length > 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `recover-worker received unsupported fields: ${unsupported.join(', ')}` } };
        }
        const teamName = requiredString(args, 'team_name');
        const workerName = requiredString(args, 'worker');
        const requestId = args.request_id;
        const timeoutMs = args.timeout_ms;
        const normalizedRequestId = typeof requestId === 'string' ? requestId.trim() : undefined;
        if (!teamName || !workerName || (requestId !== undefined && (normalizedRequestId === undefined || !isSafeRecoveryRequestId(normalizedRequestId)))
          || (timeoutMs !== undefined && (!isFiniteInteger(timeoutMs) || timeoutMs < 180_000 || timeoutMs > 300_000))) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and worker are required; request_id must be a path-safe 1-128 character opaque identifier and timeout_ms must be an integer from 180000 through 300000 when provided' } };
        }
        let result: RecoverDeadWorkerV2Result;
        try {
          result = await recoverDeadWorkerV2(teamName, cwd, {
            workerName,
            requestId: normalizedRequestId,
            timeoutMs: timeoutMs as number | undefined,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (RECOVERY_ERROR_CODES.has(message)) {
            return { ok: false, operation, error: { code: message, message } };
          }
          throw error;
        }
        if (result.outcome === 'recovered') {
          // The recovery is committed; a counter that cannot be written must not turn it into an error.
          for (const taskId of result.requeuedTaskIds) {
            try {
              await teamRecordTaskInterruption(teamName, taskId, result.recoveryId, cwd);
            } catch (error) {
              logRecordInterruptionFailure(error);
            }
          }
        }
        return { ok: true, operation, data: { result } };
      }
      case 'write-task-checkpoint': {
        const unsupported = unsupportedFields(args, WRITE_TASK_CHECKPOINT_REQUEST_FIELDS);
        if (unsupported.length > 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `write-task-checkpoint received unsupported fields: ${unsupported.join(', ')}` } };
        }
        const teamName = requiredString(args, 'team_name');
        const taskId = requiredString(args, 'task_id');
        const workerName = requiredString(args, 'worker');
        const claimToken = requiredString(args, 'claim_token');
        const taskVersion = args.task_version;
        const sequence = args.sequence;
        if (!teamName || !taskId || !workerName || !claimToken || !Object.hasOwn(args, 'resume_payload')
          || !isFiniteInteger(taskVersion) || taskVersion <= 0 || !isFiniteInteger(sequence) || sequence <= 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, worker, claim_token, positive task_version, positive sequence, and resume_payload are required' } };
        }
        const workerContext = internal.workerContext ?? parseTeamWorkerContextFromEnv();
        if (!workerContext) {
          return { ok: false, operation, error: { code: 'worker_auth_required', message: 'write-task-checkpoint requires OMC_TEAM_WORKER or OMX_TEAM_WORKER authentication' } };
        }
        if (workerContext.teamName !== teamName || workerContext.workerName !== workerName) {
          return { ok: false, operation, error: { code: 'worker_auth_mismatch', message: 'authenticated worker does not match team_name and worker' } };
        }
        const result = await teamPublishTaskRecoveryCheckpoint({
          teamName,
          taskId,
          workerName,
          claimToken,
          taskVersion,
          sequence,
          resumePayload: args.resume_payload,
        }, cwd);
        return result.ok
          ? { ok: true, operation, data: result }
          : { ok: false, operation, error: { code: result.error, message: result.error } };
      }
      case 'read-recovery-result': {
        const unsupported = unsupportedFields(args, READ_RECOVERY_RESULT_REQUEST_FIELDS);
        const teamName = requiredString(args, 'team_name');
        const requestId = requiredString(args, 'request_id');
        if (unsupported.length > 0 || !teamName || !requestId) {
          return {
            ok: false,
            operation,
            error: {
              code: 'invalid_input',
              message: unsupported.length > 0
                ? `read-recovery-result received unsupported fields: ${unsupported.join(', ')}`
                : 'team_name and request_id are required',
            },
          };
        }
        const outcome = readRecoverDeadWorkerV2Outcome(cwd, requestId);
        return outcome && outcome.team_name === teamName
          ? { ok: true, operation, data: { outcome } }
          : { ok: false, operation, error: { code: 'recovery_result_not_found', message: 'recovery_result_not_found' } };
      }
      case 'retry-task': {
        const unsupported = unsupportedFields(args, RETRY_TASK_REQUEST_FIELDS);
        if (unsupported.length > 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `retry-task received unsupported fields: ${unsupported.join(', ')}` } };
        }
        const teamName = requiredString(args, 'team_name');
        const taskId = requiredString(args, 'task_id');
        const optional: { worker?: string; model?: string; reasoning_effort?: string; override_reason?: string } = {};
        for (const field of ['worker', 'model', 'reasoning_effort', 'override_reason'] as const) {
          if (args[field] === undefined) continue;
          const value = requiredString(args, field);
          if (value === null) {
            return { ok: false, operation, error: { code: 'invalid_input', message: `${field} must be a non-empty string when provided` } };
          }
          optional[field] = value;
        }
        if (!teamName || !taskId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and task_id are required' } };
        }
        const result = await retryTeamTask({
          teamName,
          cwd,
          taskId,
          worker: optional.worker,
          model: optional.model,
          reasoningEffort: optional.reasoning_effort,
          overrideReason: optional.override_reason,
        });
        if (!result.ok) {
          return { ok: false, operation, error: { code: result.error, message: teamCommandErrorText(result.error, result.context) } };
        }
        return {
          ok: true,
          operation,
          data: { task_id: result.taskId, worker: result.worker, attempt: result.attempt, model: result.model },
        };
      }
      case 'send-message': {
        const teamName = String(args.team_name || '').trim();
        const fromWorker = String(args.from_worker || '').trim();
        const toWorker = String(args.to_worker || '').trim();
        const body = String(args.body || '');
        if (!fromWorker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'from_worker is required. You must identify yourself.' } };
        }
        if (!teamName || !toWorker || !body.trim()) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, from_worker, to_worker, body are required' } };
        }
        let kind: TeamMessageKind | undefined;
        if (args.kind !== undefined) {
          if (!isTeamMessageKind(args.kind)) {
            return {
              ok: false,
              operation,
              error: { code: 'invalid_input', message: `kind must be one of: ${TEAM_MESSAGE_KINDS.join(', ')}` },
            };
          }
          kind = args.kind;
        }

        const config = await teamReadConfig(teamName, cwd);
        if (!config) throw new Error(`Team ${teamName} not found`);

        let message: Awaited<ReturnType<typeof sendDirectMessage>> | null = null;
        const target = await findWorkerDispatchTarget(teamName, toWorker, cwd);
        const triggerMessage = await mailboxTriggerFor(teamName, config, toWorker, target, cwd);
        const notificationOutcome = await queueDirectMailboxMessage({
          teamName,
          fromWorker,
          toWorker,
          toWorkerIndex: target.workerIndex,
          toPaneId: target.paneId,
          body,
          triggerMessage,
          messageId: internal.messageId,
          cwd,
          notify: (_target, resolvedTriggerMessage, context) => notifyMailboxTarget({
            teamName,
            toWorker: context.request.to_worker,
            triggerMessage: resolvedTriggerMessage,
            requestId: context.request.request_id,
            messageId: context.message_id ?? context.request.message_id ?? '',
            cwd,
          }),
          deps: {
            sendDirectMessage: async (resolvedTeamName, resolvedFromWorker, resolvedToWorker, resolvedBody, resolvedCwd, options) => {
              const saved = await sendDirectMessage(
                resolvedTeamName,
                resolvedFromWorker,
                resolvedToWorker,
                resolvedBody,
                resolvedCwd,
                { kind, messageId: options?.messageId },
              );
              message = saved;
              await applyQuestionStateAfterSend(resolvedTeamName, resolvedFromWorker, resolvedToWorker, kind, saved, resolvedCwd);
              return saved;
            },
            broadcastMessage,
            markMessageNotified: (resolvedTeamName, workerName, messageId, resolvedCwd) =>
              markMessageNotified(resolvedTeamName, workerName, messageId, resolvedCwd),
          },
        });

        return { ok: true, operation, data: { message, notification_outcome: notificationOutcome } };
      }
      case 'broadcast': {
        const teamName = String(args.team_name || '').trim();
        const fromWorker = String(args.from_worker || '').trim();
        const body = String(args.body || '');
        if (!teamName || !fromWorker || !body.trim()) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, from_worker, body are required' } };
        }

        const messages: Awaited<ReturnType<typeof broadcastMessage>> = [];
        const config = await teamReadConfig(teamName, cwd);
        if (!config) throw new Error(`Team ${teamName} not found`);
        const recipients = config.workers
          .filter((worker) => worker.name !== fromWorker)
          .map((worker) => ({
            workerName: worker.name,
            workerIndex: worker.index,
            paneId: worker.pane_id,
            instructionStateRoot: resolveInstructionStateRoot(worker.worktree_path, cwd, teamName),
          }));
        // Triggers are built before the broadcast is queued: the launch marker needs the conversation read, and triggerFor is synchronous.
        const triggers = new Map<string, string>();
        for (const recipient of recipients) {
          triggers.set(recipient.workerName, await mailboxTriggerForWorker(
            teamName,
            config.workers.find((worker) => worker.name === recipient.workerName),
            generateMailboxTriggerMessage(teamName, recipient.workerName, 1, recipient.instructionStateRoot),
            cwd,
          ));
        }

        const notificationOutcomes = await queueBroadcastMailboxMessage({
          teamName,
          fromWorker,
          recipients,
          body,
          cwd,
          triggerFor: (workerName) => {
            const trigger = triggers.get(workerName);
            if (trigger === undefined) throw new Error(`No mailbox trigger was built for broadcast recipient ${workerName}`);
            return trigger;
          },
          notify: (_target, resolvedTriggerMessage, context) => notifyMailboxTarget({
            teamName,
            toWorker: context.request.to_worker,
            triggerMessage: resolvedTriggerMessage,
            requestId: context.request.request_id,
            messageId: context.message_id ?? context.request.message_id ?? '',
            cwd,
          }),
          deps: {
            sendDirectMessage: async (resolvedTeamName, resolvedFromWorker, resolvedToWorker, resolvedBody, resolvedCwd) => {
              const message = await sendDirectMessage(
                resolvedTeamName,
                resolvedFromWorker,
                resolvedToWorker,
                resolvedBody,
                resolvedCwd,
                {
                  messageId: internal.messageId === undefined
                    ? undefined
                    : broadcastRecipientMessageId(internal.messageId, resolvedToWorker),
                },
              );
              messages.push(message);
              return message;
            },
            // queueBroadcastMailboxMessage persists from the recipient snapshot via sendDirectMessage.
            broadcastMessage: async () => [],
            markMessageNotified: (resolvedTeamName, workerName, messageId, resolvedCwd) =>
              markMessageNotified(resolvedTeamName, workerName, messageId, resolvedCwd),
          },
        });

        return { ok: true, operation, data: { count: messages.length, messages, notification_outcomes: notificationOutcomes } };
      }
      case 'mailbox-list': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const includeDelivered = args.include_delivered !== false;
        if (!teamName || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and worker are required' } };
        }
        const all = await listMailboxMessages(teamName, worker, cwd);
        if (worker !== 'leader-fixed') {
          const messages = includeDelivered ? all : all.filter((m) => !m.delivered_at);
          return { ok: true, operation, data: { worker, count: messages.length, messages } };
        }
        // A delivered question stays listed while it is open: the leader has read it but has not answered.
        const openIds = new Set((await listOpenLeaderQuestions(teamName, cwd)).map((question) => question.messageId));
        const listed = includeDelivered ? all : all.filter((m) => !m.delivered_at || openIds.has(m.message_id));
        const next = leaderMailboxNext(teamName, all, openIds);
        return { ok: true, operation, data: { worker, count: listed.length, messages: listed, ...(next === undefined ? {} : { next }) } };
      }
      case 'mailbox-mark-delivered': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const messageId = String(args.message_id || '').trim();
        if (!teamName || !worker || !messageId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, message_id are required' } };
        }
        const updated = await markMessageDelivered(teamName, worker, messageId, cwd);
        if (updated) {
          await syncMailboxDispatchDelivered(teamName, worker, messageId, cwd);
        }
        return { ok: true, operation, data: { worker, message_id: messageId, updated } };
      }
      case 'mailbox-mark-notified': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const messageId = String(args.message_id || '').trim();
        if (!teamName || !worker || !messageId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, message_id are required' } };
        }
        const notified = await markMessageNotified(teamName, worker, messageId, cwd);
        if (notified) {
          await syncMailboxDispatchNotified(teamName, worker, messageId, cwd);
        }
        return { ok: true, operation, data: { worker, message_id: messageId, notified } };
      }
      case 'create-task': {
        const teamName = String(args.team_name || '').trim();
        const subject = String(args.subject || '').trim();
        const description = String(args.description || '').trim();
        if (!teamName || !subject || !description) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, subject, description are required' } };
        }
        const owner = args.owner as string | undefined;
        const blockedBy = args.blocked_by as string[] | undefined;
        const requiresCodeChange = args.requires_code_change as boolean | undefined;
        let delegation: TeamTaskDelegationPlan | undefined;
        if ('delegation' in args) {
          try {
            delegation = parseTaskDelegationPlan(args.delegation);
          } catch (error) {
            return { ok: false, operation, error: { code: 'invalid_input', message: (error as Error).message } };
          }
        }
        let dependsOn: string[] | undefined;
        if ('depends_on' in args) {
          try {
            dependsOn = parseValidatedTaskIdArray(args.depends_on, 'depends_on');
          } catch (error) {
            return { ok: false, operation, error: { code: 'invalid_input', message: (error as Error).message } };
          }
        }
        if ('base_task_id' in args && (typeof args.base_task_id !== 'string' || args.base_task_id.trim() === '')) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'base_task_id must be a task id string when provided' } };
        }
        const baseTaskId = typeof args.base_task_id === 'string' ? args.base_task_id.trim() : undefined;
        const task = await teamCreateTask(teamName, {
          subject, description, status: 'pending', owner: owner || undefined, blocked_by: blockedBy, requires_code_change: requiresCodeChange,
          ...(dependsOn ? { depends_on: dependsOn } : {}),
          ...(baseTaskId ? { base_task_id: baseTaskId } : {}),
          ...(delegation ? { delegation } : {}),
        }, cwd);
        return { ok: true, operation, data: { task } };
      }
      case 'read-task': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        if (!teamName || !taskId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and task_id are required' } };
        }
        const task = await teamReadTask(teamName, taskId, cwd);
        return task
          ? { ok: true, operation, data: { task } }
          : { ok: false, operation, error: { code: 'task_not_found', message: 'task_not_found' } };
      }
      case 'list-tasks': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        }
        const tasks = await teamListTasks(teamName, cwd);
        return { ok: true, operation, data: { count: tasks.length, tasks } };
      }
      case 'update-task': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        if (!teamName || !taskId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and task_id are required' } };
        }
        const lifecycleFields = ['status', 'owner', 'result', 'error'] as const;
        const presentLifecycleFields = lifecycleFields.filter((f) => f in args);
        if (presentLifecycleFields.length > 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `team_update_task cannot mutate lifecycle fields: ${presentLifecycleFields.join(', ')}` } };
        }
        const unexpectedFields = Object.keys(args).filter((field) => !TEAM_UPDATE_TASK_REQUEST_FIELDS.has(field));
        if (unexpectedFields.length > 0) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `team_update_task received unsupported fields: ${unexpectedFields.join(', ')}` } };
        }
        const updates: Record<string, unknown> = {};
        if ('subject' in args) {
          if (typeof args.subject !== 'string') {
            return { ok: false, operation, error: { code: 'invalid_input', message: 'subject must be a string when provided' } };
          }
          updates.subject = args.subject.trim();
        }
        if ('description' in args) {
          if (typeof args.description !== 'string') {
            return { ok: false, operation, error: { code: 'invalid_input', message: 'description must be a string when provided' } };
          }
          updates.description = args.description.trim();
        }
        if ('requires_code_change' in args) {
          if (typeof args.requires_code_change !== 'boolean') {
            return { ok: false, operation, error: { code: 'invalid_input', message: 'requires_code_change must be a boolean when provided' } };
          }
          updates.requires_code_change = args.requires_code_change;
        }
        if ('blocked_by' in args) {
          try {
            updates.blocked_by = parseValidatedTaskIdArray(args.blocked_by, 'blocked_by');
          } catch (error) {
            return { ok: false, operation, error: { code: 'invalid_input', message: (error as Error).message } };
          }
        }
        if ('delegation' in args) {
          try {
            updates.delegation = parseTaskDelegationPlan(args.delegation);
          } catch (error) {
            return { ok: false, operation, error: { code: 'invalid_input', message: (error as Error).message } };
          }
        }
        const task = await teamUpdateTask(teamName, taskId, updates, cwd);
        return task
          ? { ok: true, operation, data: { task } }
          : { ok: false, operation, error: { code: 'task_not_found', message: 'task_not_found' } };
      }
      case 'claim-task': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !taskId || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, worker are required' } };
        }
        const rawExpectedVersion = args.expected_version;
        if (rawExpectedVersion !== undefined && (!isFiniteInteger(rawExpectedVersion) || rawExpectedVersion < 1)) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'expected_version must be a positive integer when provided' } };
        }
        const result = await teamClaimTask(teamName, taskId, worker, (rawExpectedVersion as number | undefined) ?? null, cwd);
        return { ok: true, operation, data: result as unknown as Record<string, unknown> };
      }
      case 'transition-task-status': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        const from = String(args.from || '').trim();
        const to = String(args.to || '').trim();
        const claimToken = String(args.claim_token || '').trim();
        const transitionResult = args.result;
        const transitionError = args.error;
        if (!teamName || !taskId || !from || !to || !claimToken) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, from, to, claim_token are required' } };
        }
        const allowed = new Set<string>(TEAM_TASK_STATUSES);
        if (!allowed.has(from) || !allowed.has(to)) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'from and to must be valid task statuses' } };
        }
        if (transitionResult !== undefined && typeof transitionResult !== 'string') {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'result must be a string when provided' } };
        }
        if (transitionError !== undefined && typeof transitionError !== 'string') {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'error must be a string when provided' } };
        }
        // Under the team PR flow a completed task that changed files reports its pull request on its own line. The flow is the team's stored
        // decision, not this process's environment: the caller may run without the switch. A task that changed nothing has nothing to publish.
        const teamConfig = await teamReadConfig(teamName, cwd);
        const prFlowTeam = teamConfig?.pr_flow_base_branch !== undefined;
        if (to === 'completed' && prFlowTeam
          && !(typeof transitionResult === 'string' && PR_RESULT_LINE.test(transitionResult))
          && teamConfig && await taskMayHaveChanges(teamName, taskId, teamConfig, cwd)) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'result must contain PR: <url> in PR flow' } };
        }
        const result = await teamTransitionTaskStatus(
          teamName,
          taskId,
          from as TeamTaskStatus,
          to as TeamTaskStatus,
          claimToken,
          cwd,
          {
            result: typeof transitionResult === 'string' ? transitionResult : undefined,
            error: typeof transitionError === 'string' ? transitionError : undefined,
          },
        );
        if (result.ok && to === 'failed') await notifyTaskBlocked(teamName, result.task, cwd);
        return { ok: true, operation, data: result as unknown as Record<string, unknown> };
      }
      case 'release-task-claim': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        const claimToken = String(args.claim_token || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !taskId || !claimToken || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, claim_token, worker are required' } };
        }
        const result = await teamReleaseTaskClaim(teamName, taskId, claimToken, worker, cwd);
        return { ok: true, operation, data: result as unknown as Record<string, unknown> };
      }
      case 'renew-task-claim': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        const claimToken = String(args.claim_token || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !taskId || !claimToken || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, claim_token, worker are required' } };
        }
        const result = await teamRenewTaskClaim(teamName, taskId, claimToken, worker, cwd);
        return { ok: true, operation, data: result as unknown as Record<string, unknown> };
      }
      case 'read-config': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        const config = await teamReadConfig(teamName, cwd);
        return config
          ? { ok: true, operation, data: { config } }
          : { ok: false, operation, error: { code: 'team_not_found', message: 'team_not_found' } };
      }
      case 'read-manifest': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        const manifest = await teamReadManifest(teamName, cwd);
        return manifest
          ? { ok: true, operation, data: { manifest } }
          : { ok: false, operation, error: { code: 'manifest_not_found', message: 'manifest_not_found' } };
      }
      case 'read-worker-status': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !worker) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and worker are required' } };
        const status = await teamReadWorkerStatus(teamName, worker, cwd);
        return { ok: true, operation, data: { worker, status } };
      }
      case 'read-worker-heartbeat': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !worker) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and worker are required' } };
        const heartbeat = await teamReadWorkerHeartbeat(teamName, worker, cwd);
        return { ok: true, operation, data: { worker, heartbeat } };
      }
      case 'update-worker-heartbeat': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const pid = args.pid as number;
        const turnCount = args.turn_count as number;
        const alive = args.alive as boolean;
        if (!teamName || !worker || typeof pid !== 'number' || typeof turnCount !== 'number' || typeof alive !== 'boolean') {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, pid, turn_count, alive are required' } };
        }
        await teamUpdateWorkerHeartbeat(teamName, worker, { pid, turn_count: turnCount, alive, last_turn_at: new Date().toISOString() }, cwd);
        return { ok: true, operation, data: { worker } };
      }
      case 'write-worker-inbox': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const content = String(args.content || '').trim();
        if (!teamName || !worker || !content) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, content are required' } };
        }
        await teamWriteWorkerInbox(teamName, worker, content, cwd);
        return { ok: true, operation, data: { worker } };
      }
      case 'write-worker-identity': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const index = args.index as number;
        const role = String(args.role || '').trim();
        if (!teamName || !worker || typeof index !== 'number' || !role) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, index, role are required' } };
        }
        await teamWriteWorkerIdentity(teamName, worker, {
          name: worker,
          index,
          role,
          assigned_tasks: (args.assigned_tasks as string[] | undefined) ?? [],
          pid: args.pid as number | undefined,
          pane_id: args.pane_id as string | undefined,
          working_dir: args.working_dir as string | undefined,
          worktree_repo_root: args.worktree_repo_root as string | undefined,
          worktree_path: args.worktree_path as string | undefined,
          worktree_branch: args.worktree_branch as string | undefined,
          worktree_detached: args.worktree_detached as boolean | undefined,
          worktree_created: args.worktree_created as boolean | undefined,
          team_state_root: args.team_state_root as string | undefined,
        }, cwd);
        return { ok: true, operation, data: { worker } };
      }
      case 'append-event': {
        const teamName = String(args.team_name || '').trim();
        const eventType = String(args.type || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !eventType || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, type, worker are required' } };
        }
        if (!TEAM_EVENT_TYPES.includes(eventType as TeamEventType)) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `type must be one of: ${APPENDABLE_EVENT_TYPES.join(', ')}` } };
        }
        if (OMC_ONLY_EVENT_TYPES.includes(eventType as TeamEventType)) {
          return {
            ok: false,
            operation,
            error: {
              code: 'event_type_reserved',
              message: `${eventType} is written only by OMC itself, when a team sleeps, wakes or changes its leader; append-event cannot record it`,
            },
          };
        }
        const event = await teamAppendEvent(teamName, {
          type: eventType as TeamEventType,
          worker,
          task_id: args.task_id as string | undefined,
          message_id: (args.message_id as string | undefined) ?? null,
          reason: args.reason as string | undefined,
        }, cwd);
        return { ok: true, operation, data: { event } };
      }
      case 'get-summary': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        const summary = await teamGetSummary(teamName, cwd);
        return summary
          ? { ok: true, operation, data: { summary } }
          : { ok: false, operation, error: { code: 'team_not_found', message: 'team_not_found' } };
      }
      case 'cleanup': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        await executeTeamCleanupViaRuntime(teamName, cwd);
        return { ok: true, operation, data: { team_name: teamName } };
      }
      case 'orphan-cleanup': {
        // Explicit force cleanup still runs through the instance-bound V2
        // shutdown protocol. The acknowledgement only covers worktree
        // recovery evidence; it cannot authorize raw state deletion.
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        const safety = inspectTeamWorktreeCleanupSafety(teamName, cwd);
        if (safety.hasEvidence && args.acknowledge_lost_worktree_recovery !== true) {
          return {
            ok: false,
            operation,
            error: {
              code: 'invalid_input',
              message: 'orphan_cleanup_blocked:worktree_recovery_evidence_present; pass acknowledge_lost_worktree_recovery=true only after manually preserving or intentionally discarding worker worktrees and root AGENTS backups',
            },
          };
        }
        await executeTeamCleanupViaRuntime(teamName, cwd, { force: true, timeoutMs: 0 });
        return { ok: true, operation, data: { team_name: teamName } };
      }
      case 'write-shutdown-request': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        const requestedBy = String(args.requested_by || '').trim();
        if (!teamName || !worker || !requestedBy) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, worker, requested_by are required' } };
        }
        await teamWriteShutdownRequest(teamName, worker, requestedBy, cwd);
        return { ok: true, operation, data: { worker } };
      }
      case 'read-shutdown-ack': {
        const teamName = String(args.team_name || '').trim();
        const worker = String(args.worker || '').trim();
        if (!teamName || !worker) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and worker are required' } };
        }
        const ack = await teamReadShutdownAck(teamName, worker, cwd, args.min_updated_at as string | undefined);
        return { ok: true, operation, data: { worker, ack } };
      }
      case 'read-monitor-snapshot': {
        const teamName = String(args.team_name || '').trim();
        if (!teamName) return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name is required' } };
        const snapshot = await teamReadMonitorSnapshot(teamName, cwd);
        return { ok: true, operation, data: { snapshot } };
      }
      case 'write-monitor-snapshot': {
        const teamName = String(args.team_name || '').trim();
        const snapshot = args.snapshot as TeamMonitorSnapshotState | undefined;
        if (!teamName || !snapshot) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and snapshot are required' } };
        }
        await teamWriteMonitorSnapshot(teamName, snapshot, cwd);
        return { ok: true, operation, data: {} };
      }
      case 'read-task-approval': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        if (!teamName || !taskId) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name and task_id are required' } };
        }
        const approval = await teamReadTaskApproval(teamName, taskId, cwd);
        return { ok: true, operation, data: { approval } };
      }
      case 'write-task-approval': {
        const teamName = String(args.team_name || '').trim();
        const taskId = String(args.task_id || '').trim();
        const status = String(args.status || '').trim();
        const reviewer = String(args.reviewer || '').trim();
        const decisionReason = String(args.decision_reason || '').trim();
        if (!teamName || !taskId || !status || !reviewer || !decisionReason) {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'team_name, task_id, status, reviewer, decision_reason are required' } };
        }
        if (!TEAM_TASK_APPROVAL_STATUSES.includes(status as TeamTaskApprovalStatus)) {
          return { ok: false, operation, error: { code: 'invalid_input', message: `status must be one of: ${TEAM_TASK_APPROVAL_STATUSES.join(', ')}` } };
        }
        const rawRequired = args.required;
        if (rawRequired !== undefined && typeof rawRequired !== 'boolean') {
          return { ok: false, operation, error: { code: 'invalid_input', message: 'required must be a boolean when provided' } };
        }
        await teamWriteTaskApproval(teamName, {
          task_id: taskId,
          required: rawRequired !== false,
          status: status as TeamTaskApprovalStatus,
          reviewer,
          decision_reason: decisionReason,
          decided_at: new Date().toISOString(),
        }, cwd);
        return { ok: true, operation, data: { task_id: taskId, status } };
      }
    }
  } catch (error) {
    return {
      ok: false,
      operation,
      error: {
        code: 'operation_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
