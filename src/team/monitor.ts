/**
 * Snapshot-based team monitor — mirrors OMX monitorTeam semantics.
 *
 * Reads team config, tasks, worker heartbeats/status, computes deltas
 * against previous snapshot, emits events, delivers mailbox messages,
 * and persists the new snapshot for the next cycle.
 *
 * NO polling watchdog. The caller (runtime-v2 or runtime-cli) drives
 * the monitor loop.
 */

import { existsSync } from 'fs';
import { readFile, mkdir, rm, writeFile, rename } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute } from 'path';
import { CANONICAL_TEAM_ROLES, CLI_HOME_VARIABLE_BY_PROVIDER, KNOWN_AGENT_NAMES, TEAM_CLI_ACCOUNT_ID } from '../shared/types.js';
import type { CliHome, RoleAssignment } from '../shared/types.js';
import { isBuiltinAgentType, isProviderName } from './providers.js';

import { WORKER_NAME_SAFE_PATTERN } from './contracts.js';
import { REMOTE_WORKER_ID_PATTERN } from './remote-protocol.js';

import { TeamPaths, absPath, canonicalTeamStatePath, teamIdentityCwd } from './state-paths.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import { isValidStrictProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from './team-owner-epoch.js';
import { describeTeamLeader, nextLeaderProcess, type LeaderReading } from './team-leader.js';
import type {
  TeamConfig,
  TeamInstanceBinding,
  TeamInstancePendingConfig,
  TeamLeaderProcess,
  TeamManifestV2,
  TmuxServerIdentity,
  WorkerStatus,
  WorkerHeartbeat,
} from './types.js';
import { normalizeTeamManifest, resolveMaxWorkers } from './governance.js';
import { canonicalizeTeamConfigWorkers } from './worker-canonicalization.js';
import { resolveTaskFailureLimit } from './state/task-failures.js';
import { assertTeamInstanceUnderLock } from './team-instance.js';
import { isValidLeaderSessionId, isValidTeamHostBoot, isValidTeamInstanceId, isValidTmuxServerIdentity, isValidWorkerLaunchEnv } from './types.js';
import { mergeWorkerInboxPreservingNotices, readExistingInbox, withWorkerInboxLock } from './worker-inbox.js';

// ---------------------------------------------------------------------------
// State I/O helpers (self-contained, no external deps beyond fs)
// ---------------------------------------------------------------------------

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    if (!existsSync(filePath)) return null;
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

type JsonFileState<T> = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'value'; value: T };

async function readJsonFileState<T>(filePath: string): Promise<JsonFileState<T>> {
  try {
    return { kind: 'value', value: JSON.parse(await readFile(filePath, 'utf8')) as T };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }
}

/** A manifest that parses to a non-object (for example `null`) is corrupt state, not a value. */
async function readManifestFileState(filePath: string): Promise<JsonFileState<TeamManifestV2>> {
  const state = await readJsonFileState<TeamManifestV2>(filePath);
  return state.kind === 'value' && !isRecord(state.value) ? { kind: 'invalid' } : state;
}

/** OMC_TEAM_STRICT_MANIFEST_READ=1: readTeamConfig rejects a corrupt manifest.json even beside a revisioned config. */
function strictManifestRead(): boolean {
  return process.env.OMC_TEAM_STRICT_MANIFEST_READ === '1';
}

async function writeAtomic(filePath: string, data: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, data, 'utf-8');
    await rename(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Config / Manifest readers
// ---------------------------------------------------------------------------

function configFromManifest(manifest: TeamManifestV2): TeamConfig {
  assertValidTmuxServerIdentity(manifest.tmux_server_identity);
  return {
    name: manifest.name,
    instance_id: manifest.instance_id,
    tmux_server_identity: manifest.tmux_server_identity,
    ...(manifest.host_boot !== undefined ? { host_boot: manifest.host_boot } : {}),
    task: manifest.task,
    agent_type: 'claude',
    policy: manifest.policy,
    governance: manifest.governance,
    worker_launch_mode: manifest.policy.worker_launch_mode,
    worker_count: manifest.worker_count,
    max_workers: 20,
    workers: manifest.workers,
    created_at: manifest.created_at,
    tmux_session: manifest.tmux_session,
    next_task_id: manifest.next_task_id,
    leader_cwd: manifest.leader_cwd,
    team_state_root: manifest.team_state_root,
    workspace_mode: manifest.workspace_mode,
    worktree_mode: manifest.worktree_mode,
    ...(manifest.workspace_repos !== undefined ? { workspace_repos: manifest.workspace_repos } : {}),
    ...(manifest.pr_flow_base_branch !== undefined ? { pr_flow_base_branch: manifest.pr_flow_base_branch } : {}),
    ...(manifest.track_record_enabled !== undefined ? { track_record_enabled: manifest.track_record_enabled } : {}),
    ...(manifest.task_failure_limit !== undefined ? { task_failure_limit: resolveTaskFailureLimit(manifest.task_failure_limit) } : {}),
    ...(manifest.stack_base === true ? { stack_base: true } : {}),
    leader_pane_id: manifest.leader_pane_id,
    hud_pane_id: manifest.hud_pane_id,
    resize_hook_name: manifest.resize_hook_name,
    resize_hook_target: manifest.resize_hook_target,
    next_worker_index: manifest.next_worker_index,
    resolved_routing: manifest.resolved_routing,
    resolved_routing_roles: manifest.resolved_routing_roles,
    external_models_defaults: manifest.external_models_defaults,
    service_descriptor: manifest.service_descriptor,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalExternalModelsDefaults(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const allowed = new Set(['provider', 'codexModel', 'geminiModel', 'grokModel', 'antigravityModel', 'cursorModel', 'opencodeModel']);
  if (Object.keys(value).some(key => !allowed.has(key))) return false;
  if (value.provider !== undefined && !['codex', 'gemini', 'antigravity'].includes(value.provider as string)) return false;
  return ['codexModel', 'geminiModel', 'grokModel', 'antigravityModel', 'cursorModel', 'opencodeModel']
    .every(key => value[key] === undefined || value[key] === '' || isNonEmptyString(value[key]));
}

function isOptionalRoutingRoles(value: unknown): boolean {
  return value === undefined || (Array.isArray(value)
    && value.every(role => (CANONICAL_TEAM_ROLES as readonly string[]).includes(role as string)));
}

function isSafeCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isValidPersistedMaxWorkers(value: unknown): value is number | undefined {
  return value === undefined || (isSafeCounter(value) && value >= 1);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}


/** A remote worker's host, workspace and remote worker id: three non-empty texts, the id in the remote worker id shape. */
function isRemoteWorkerRef(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.host) && isNonEmptyString(value.workspace)
    && isNonEmptyString(value.worker_id) && REMOTE_WORKER_ID_PATTERN.test(value.worker_id);
}

function isWorkerInfo(value: unknown): boolean {
  if (!isRecord(value) || typeof value.name !== 'string' || !WORKER_NAME_SAFE_PATTERN.test(value.name) || !isSafeCounter(value.index) || value.index < 1) return false;
  return (value.role === undefined || typeof value.role === 'string')
    && (value.assigned_tasks === undefined || isStringArray(value.assigned_tasks))
    && (value.permission_role === undefined || typeof value.permission_role === 'string')
    && (value.read_guard === undefined || typeof value.read_guard === 'boolean')
    && (value.worker_cli === undefined || isProviderName(value.worker_cli))
    && (value.pid === undefined || (isSafeCounter(value.pid) && value.pid > 0))
    && (value.pane_id === undefined || typeof value.pane_id === 'string')
    && (value.working_dir === undefined || typeof value.working_dir === 'string')
    && (value.worktree_repo_root === undefined || typeof value.worktree_repo_root === 'string')
    && (value.worktree_path === undefined || typeof value.worktree_path === 'string')
    && (value.worktree_branch === undefined || typeof value.worktree_branch === 'string')
    && (value.worktree_detached === undefined || typeof value.worktree_detached === 'boolean')
    && (value.worktree_created === undefined || typeof value.worktree_created === 'boolean')
    && (value.team_state_root === undefined || typeof value.team_state_root === 'string')
    && (value.remote === undefined || isRemoteWorkerRef(value.remote))
    && (value.output_file === undefined || typeof value.output_file === 'string')
    && (value.recovery_id === undefined || isNonEmptyString(value.recovery_id))
    && (value.replacement_generation === undefined || isSafeCounter(value.replacement_generation))
    && (value.pane_attempt_id === undefined || isNonEmptyString(value.pane_attempt_id))
    && (value.operational_state === undefined || ['starting', 'active', 'dead', 'stopped'].includes(value.operational_state as string))
    && (value.launch_attempt_id === undefined || isNonEmptyString(value.launch_attempt_id))
    && (value.proven_unspawned_pane === undefined || typeof value.proven_unspawned_pane === 'boolean')
    && (value.launch_descriptor === undefined || isLaunchDescriptor(value.launch_descriptor))
    && (value.cli_home === undefined || (isRecord(value.launch_descriptor) && isCliHome(value.cli_home, value.launch_descriptor.provider)))
    && (value.parked === undefined || isWorkerParked(value.parked))
    && isValidWorkerLaunchEnv(value);
}

/** A worker parked by a sleep or a restart. The worker's own pane_id is checked by isWorkerInfo. */
function isWorkerParked(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.pane_id)
    && ['sleep', 'restart'].includes(value.reason as string)
    && typeof value.interrupted === 'boolean' && isTimestamp(value.parked_at)
    && (value.conversation === null || (isRecord(value.conversation)
      && isNonEmptyString(value.conversation.provider) && isNonEmptyString(value.conversation.session_id)
      && (value.conversation.transcript_path === null || typeof value.conversation.transcript_path === 'string')))
    && (value.cleanup_pending === undefined || value.cleanup_pending === true);
}

function isLeaderProcess(value: unknown): boolean {
  return isRecord(value) && isSafeCounter(value.pid) && value.pid > 0 && isNonEmptyString(value.start_identity)
    && (value.boot_id === null || isNonEmptyString(value.boot_id))
    && (value.pid_namespace === null || isNonEmptyString(value.pid_namespace))
    && (value.machine_id === undefined || value.machine_id === null || isNonEmptyString(value.machine_id));
}

/** A takeover keeps at most this many former leader sessions, newest last. */
export const FORMER_LEADERS_LIMIT = 100;

function isFormerLeaders(value: unknown): boolean {
  return Array.isArray(value) && value.length <= FORMER_LEADERS_LIMIT
    && value.every(leader => isRecord(leader) && isValidLeaderSessionId(leader.session_id) && isTimestamp(leader.replaced_at));
}

function isTeamSleep(value: unknown): boolean {
  return isRecord(value)
    && ['stopping', 'partial', 'asleep', 'waking'].includes(value.phase as string)
    && ['user', 'leader_gone', 'restart'].includes(value.reason as string)
    && isRecord(value.owner) && isSafeCounter(value.owner.pid) && value.owner.pid > 0
    && isNonEmptyString(value.owner.process_started_at)
    && isTimestamp(value.requested_at) && isTimestamp(value.updated_at);
}

/** A CLI home names the account directory under the variable that its provider reads its home from. */
function isCliHome(value: unknown, provider: unknown): value is CliHome {
  const variable = typeof provider === 'string' && isBuiltinAgentType(provider) ? CLI_HOME_VARIABLE_BY_PROVIDER[provider] : undefined;
  return isRecord(value) && variable !== undefined && value.variable === variable
    && typeof value.account === 'string' && TEAM_CLI_ACCOUNT_ID.test(value.account)
    && typeof value.dir === 'string' && isAbsolute(value.dir);
}

function isLaunchDescriptor(value: unknown): boolean {
  return isRecord(value) && value.schema_version === 1
    && isProviderName(value.provider)
    && (value.model === null || typeof value.model === 'string')
    && isNonEmptyString(value.binary) && isStringArray(value.args);
}

function isOwnerEpoch(value: unknown): boolean {
  return isRecord(value) && isSafeCounter(value.epoch) && value.epoch > 0 && isNonEmptyString(value.nonce)
    && isSafeCounter(value.pid) && value.pid > 0 && isNonEmptyString(value.process_started_at) && isTimestamp(value.created_at);
}

function isRecoveryAttempt(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.request_id) && isNonEmptyString(value.recovery_id)
    && isNonEmptyString(value.worker_name) && isSafeCounter(value.owner_epoch) && value.owner_epoch > 0
    && isNonEmptyString(value.owner_nonce) && ['reserved', 'requeued', 'ready', 'active', 'services_pending', 'adopted', 'failed'].includes(value.phase as string)
    && (value.original_pane_id === undefined || typeof value.original_pane_id === 'string')
    && isSafeCounter(value.state_revision) && isTimestamp(value.created_at) && isTimestamp(value.updated_at);
}

function isScaleUpAttempt(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.operation_id) && ['reserved', 'effects', 'committed', 'failed'].includes(value.phase as string)
    && (value.instance_id === undefined || isValidTeamInstanceId(value.instance_id))
    && isSafeCounter(value.pid) && value.pid > 0 && isNonEmptyString(value.process_started_at) && isSafeCounter(value.state_revision)
    && (value.descendant_marker === undefined || (typeof value.descendant_marker === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value.descendant_marker)))
    && (value.process_groups === undefined || (Array.isArray(value.process_groups) && value.process_groups.every(group => isSafeCounter(group) && group > 0)))
    && isTimestamp(value.created_at) && isTimestamp(value.updated_at)
    && (value.failure_reason === undefined || typeof value.failure_reason === 'string');
}

function isScaleDownAttempt(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.operation_id) && ['draining', 'effects', 'failed'].includes(value.phase as string)
    && (value.instance_id === undefined || isValidTeamInstanceId(value.instance_id))
    && isSafeCounter(value.pid) && value.pid > 0 && isNonEmptyString(value.process_started_at)
    && (value.first_process_started_at === undefined || isNonEmptyString(value.first_process_started_at))
    && (value.descendant_marker === undefined || (typeof value.descendant_marker === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(value.descendant_marker)))
    && (value.process_groups === undefined || (Array.isArray(value.process_groups) && value.process_groups.every(group => isSafeCounter(group) && group > 0)))
    && Array.isArray(value.workers)
    && value.workers.every(worker => isRecord(worker) && isNonEmptyString(worker.name)
      && (worker.pane_id === undefined || typeof worker.pane_id === 'string')
      && (worker.worktree_path === undefined || typeof worker.worktree_path === 'string')
      && (worker.worktree_created === undefined || typeof worker.worktree_created === 'boolean')
      && (worker.launch_attempt_id === undefined || isNonEmptyString(worker.launch_attempt_id))
      && (worker.provider === undefined || isProviderName(worker.provider))
      && (worker.launch_descriptor === undefined || isLaunchDescriptor(worker.launch_descriptor)))
    && isSafeCounter(value.state_revision) && isTimestamp(value.created_at) && isTimestamp(value.updated_at)
    && (value.failure_reason === undefined || typeof value.failure_reason === 'string');
}

function isServiceDescriptor(value: unknown): boolean {
  return isRecord(value) && value.schema_version === 1 && isSafeCounter(value.service_generation)
    && isNonEmptyString(value.service_attempt_id) && typeof value.auto_merge_enabled === 'boolean'
    && isNonEmptyString(value.workspace_root) && (value.leader_branch === undefined || typeof value.leader_branch === 'string')
    && ['disabled', 'worker-auto-commit-v1'].includes(value.cadence_policy as string);
}

function isShutdownAttempt(value: unknown): boolean {
  return isRecord(value) && (value.force === undefined || typeof value.force === 'boolean')
    && (value.timeout_ms === undefined || Number.isFinite(value.timeout_ms))
    && isNonEmptyString(value.nonce) && isSafeCounter(value.pid) && value.pid > 0
    && isNonEmptyString(value.process_started_at) && isSafeCounter(value.state_revision) && isTimestamp(value.created_at)
    && (value.instance_id === undefined || isValidTeamInstanceId(value.instance_id));
}

function isAllDeadRecovery(value: unknown): boolean {
  return isRecord(value) && isTimestamp(value.detected_at) && isTimestamp(value.deadline_at) && isSafeCounter(value.state_revision);
}

function isTeamConfig(value: unknown, requireRevision: boolean, expectedTeamName?: string): value is TeamConfig {
  if (!isRecord(value) || !isNonEmptyString(value.name) || (expectedTeamName !== undefined && value.name !== expectedTeamName)
    || (value.instance_id !== undefined && !isValidTeamInstanceId(value.instance_id))
    || (value.tmux_server_identity !== undefined && !isValidTmuxServerIdentity(value.tmux_server_identity))
    || (value.host_boot !== undefined && !isValidTeamHostBoot(value.host_boot))
    || !isNonEmptyString(value.agent_type)
    || (value.task !== undefined && typeof value.task !== 'string')
    || (value.worker_launch_mode !== undefined && !['interactive', 'prompt'].includes(value.worker_launch_mode as string))
    || !isSafeCounter(value.worker_count)
    || !isValidPersistedMaxWorkers(value.max_workers)
    || !Array.isArray(value.workers) || value.worker_count !== value.workers.length
    || !value.workers.every(isWorkerInfo) || !hasUniqueWorkerIdentity(value.workers)
    || !isTimestamp(value.created_at) || !isNonEmptyString(value.tmux_session)
    || (value.leader_session_id !== undefined && !isValidLeaderSessionId(value.leader_session_id))
    || (value.next_task_id !== undefined && !isSafeCounter(value.next_task_id))
    || !isOptionalPolicy(value.policy) || !isOptionalGovernance(value.governance)
    || !isOptionalWorkspaceShape(value) || !isOptionalPaneShape(value)
    || !isOptionalRouting(value.resolved_routing)
    || !isOptionalRoutingRoles(value.resolved_routing_roles)
    || !isOptionalExternalModelsDefaults(value.external_models_defaults)) return false;
  if (requireRevision ? !isSafeCounter(value.state_revision) : value.state_revision !== undefined && !isSafeCounter(value.state_revision)) return false;
  if (!requireRevision && Object.hasOwn(value, 'state_revision')) return false;
  return (value.lifecycle_state === undefined || ['starting', 'active', 'shutting_down', 'stopped'].includes(value.lifecycle_state as string))
    && (value.runtime_owner_epoch === undefined || isOwnerEpoch(value.runtime_owner_epoch))
    && (value.active_recovery === undefined || isRecoveryAttempt(value.active_recovery))
    && (value.last_recovery === undefined || isRecoveryAttempt(value.last_recovery))
    && (value.active_scale_up === undefined || isScaleUpAttempt(value.active_scale_up))
    && (value.active_scale_down === undefined || isScaleDownAttempt(value.active_scale_down))
    && (value.service_descriptor === undefined || isServiceDescriptor(value.service_descriptor))
    && (value.shutdown_attempt === undefined || isShutdownAttempt(value.shutdown_attempt))
    && (value.all_dead_recovery === undefined || isAllDeadRecovery(value.all_dead_recovery))
    && (value.leader_process === undefined || isLeaderProcess(value.leader_process))
    && (value.former_leaders === undefined || isFormerLeaders(value.former_leaders))
    && (value.sleep === undefined || isTeamSleep(value.sleep))
    && hasMatchingLifecycleInstanceIdentity(value)
    && hasMatchingActiveFenceRevisions(value);
}

/**
 * A newly written lifecycle fence may carry the instance UUID, but a legacy
 * fence may omit it and remain readable for diagnosis. A present fence UUID
 * is never allowed to disagree with the authoritative config UUID.
 */
function hasMatchingLifecycleInstanceIdentity(value: Record<string, unknown>): boolean {
  const configId = value.instance_id;
  return [value.shutdown_attempt, value.active_scale_up, value.active_scale_down].every(attempt => {
    if (attempt === undefined || !isRecord(attempt) || attempt.instance_id === undefined) return true;
    return typeof configId === 'string'
      && isValidTeamInstanceId(configId)
      && typeof attempt.instance_id === 'string'
      && isValidTeamInstanceId(attempt.instance_id)
      && configId.toLowerCase() === attempt.instance_id.toLowerCase();
  });
}

function hasUniqueWorkerIdentity(workers: unknown[]): boolean {
  const names = new Set<string>();
  const indices = new Set<number>();
  return workers.every(worker => {
    if (!isRecord(worker) || typeof worker.name !== 'string' || !WORKER_NAME_SAFE_PATTERN.test(worker.name) || typeof worker.index !== 'number') return false;
    if (names.has(worker.name) || indices.has(worker.index)) return false;
    names.add(worker.name);
    indices.add(worker.index);
    return true;
  });
}

function isOptionalPolicy(value: unknown): boolean {
  return value === undefined || (isRecord(value)
    && ['split_pane', 'auto'].includes(value.display_mode as string)
    && ['interactive', 'prompt'].includes(value.worker_launch_mode as string)
    && ['hook_preferred_with_fallback', 'transport_direct'].includes(value.dispatch_mode as string)
    && isSafeCounter(value.dispatch_ack_timeout_ms));
}

function isOptionalGovernance(value: unknown): boolean {
  return value === undefined || (isRecord(value)
    && typeof value.delegation_only === 'boolean'
    && typeof value.plan_approval_required === 'boolean'
    && typeof value.nested_teams_allowed === 'boolean'
    && typeof value.one_team_per_leader_session === 'boolean'
    && typeof value.cleanup_requires_all_workers_inactive === 'boolean');
}

function isOptionalWorkspaceShape(value: Record<string, unknown>): boolean {
  return (value.leader_cwd === undefined || typeof value.leader_cwd === 'string')
    && (value.team_state_root === undefined || typeof value.team_state_root === 'string')
    && (value.workspace_mode === undefined || ['single', 'worktree'].includes(value.workspace_mode as string))
    && (value.worktree_mode === undefined || ['disabled', 'detached', 'named'].includes(value.worktree_mode as string))
    && (value.lifecycle_profile === undefined || ['default', 'linked_ralph'].includes(value.lifecycle_profile as string));
}

function isOptionalPaneShape(value: Record<string, unknown>): boolean {
  return (value.leader_pane_id === undefined || value.leader_pane_id === null || typeof value.leader_pane_id === 'string')
    && (value.hud_pane_id === undefined || value.hud_pane_id === null || typeof value.hud_pane_id === 'string')
    && (value.resize_hook_name === undefined || value.resize_hook_name === null || typeof value.resize_hook_name === 'string')
    && (value.resize_hook_target === undefined || value.resize_hook_target === null || typeof value.resize_hook_target === 'string')
    && (value.next_worker_index === undefined || (isSafeCounter(value.next_worker_index) && value.next_worker_index > 0));
}

function isOptionalRouting(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value) || Object.keys(value).length !== CANONICAL_TEAM_ROLES.length) return false;
  return CANONICAL_TEAM_ROLES.every(role => isResolvedRoleRoute(value[role]));
}

function isResolvedRoleRoute(value: unknown): value is { primary: RoleAssignment; fallback: RoleAssignment } {
  return isRecord(value) && isRoleAssignment(value.primary, true) && isRoleAssignment(value.fallback);
}

function isRoleAssignment(value: unknown, allowEmptyExternalModel = false): value is RoleAssignment {
  const provider = isRecord(value) ? value.provider as string : undefined;
  return isRecord(value)
    && isProviderName(provider)
    && (isNonEmptyString(value.model) || (allowEmptyExternalModel && provider !== 'claude' && value.model === ''))
    && KNOWN_AGENT_NAMES.some(agent => agent === value.agent)
    && (value.cliHome === undefined || isCliHome(value.cliHome, provider));
}

function hasMatchingActiveFenceRevisions(value: Record<string, unknown>): boolean {
  if (!isSafeCounter(value.state_revision)) return true;
  const revision = value.state_revision;
  return [value.active_recovery, value.active_scale_up, value.active_scale_down, value.shutdown_attempt, value.all_dead_recovery]
    .every(fence => fence === undefined || (isRecord(fence) && fence.state_revision === revision));
}

function alignActiveFenceRevisions(config: TeamConfig, revision: number): TeamConfig {
  return {
    ...config,
    ...(config.active_recovery ? { active_recovery: { ...config.active_recovery, state_revision: revision } } : {}),
    ...(config.active_scale_up ? { active_scale_up: { ...config.active_scale_up, state_revision: revision } } : {}),
    ...(config.active_scale_down ? { active_scale_down: { ...config.active_scale_down, state_revision: revision } } : {}),
    ...(config.shutdown_attempt ? { shutdown_attempt: { ...config.shutdown_attempt, state_revision: revision } } : {}),
    ...(config.all_dead_recovery ? { all_dead_recovery: { ...config.all_dead_recovery, state_revision: revision } } : {}),
  };
}

/** Accept only a complete revisioned authoritative config; return null for malformed values. */
export function validateRevisionedTeamConfig(value: unknown, expectedTeamName?: string): TeamConfig | null {
  return isTeamConfig(value, true, expectedTeamName) ? value : null;
}

/** Legacy configs predate revision authority and require the complete historical core shape. */
export function validateLegacyTeamConfig(value: unknown, expectedTeamName?: string): TeamConfig | null {
  return isTeamConfig(value, false, expectedTeamName) ? value : null;
}

function isPendingTeamInstanceConfig(
  value: unknown,
  binding: TeamInstanceBinding,
): value is TeamInstancePendingConfig {
  if (!isRecord(value)
    || Object.keys(value).some(key => !['name', 'instance_id', 'leader_cwd', 'team_state_root', 'lifecycle_state'].includes(key))
    || value.name !== binding.team_name
    || !isValidTeamInstanceId(value.instance_id)
    || typeof value.leader_cwd !== 'string'
    || typeof value.team_state_root !== 'string'
    || value.lifecycle_state !== 'starting') return false;
  return teamIdentityCwd(value.leader_cwd) === binding.cwd
    && canonicalTeamStatePath(binding.cwd, value.team_state_root) === binding.state_root;
}

/**
 * Instance and tmux-server identities are immutable once they appear in
 * authoritative state. Legacy state with no identity remains readable, but it
 * cannot be upgraded by a CAS writer because that would turn unknown
 * ownership into delete authority. The one exception is the host rebind authorized by SaveTeamConfigAtRevisionOptions.hostRebind.
 */
function assertTeamInstanceConfigImmutable(
  current: Pick<TeamConfig, 'instance_id' | 'tmux_server_identity'>,
  proposed: Pick<TeamConfig, 'instance_id' | 'tmux_server_identity' | 'workers'>,
  options: Pick<SaveTeamConfigAtRevisionOptions, 'hostRebind'> = {},
): void {
  const currentId = current.instance_id;
  const proposedId = proposed.instance_id;
  if (currentId === undefined && proposedId !== undefined) throw new Error('team_instance_identity_unknown');
  if (currentId !== undefined && (proposedId === undefined || currentId.toLowerCase() !== proposedId.toLowerCase())) {
    throw new Error('team_instance_mismatch');
  }

  const currentServerIdentity = current.tmux_server_identity;
  const proposedServerIdentity = proposed.tmux_server_identity;
  if (currentServerIdentity !== undefined && !isValidTmuxServerIdentity(currentServerIdentity)) {
    throw new Error('tmux_server_identity_invalid');
  }
  if (proposedServerIdentity !== undefined && !isValidTmuxServerIdentity(proposedServerIdentity)) {
    throw new Error('tmux_server_identity_invalid');
  }
  if (currentServerIdentity === undefined && proposedServerIdentity === undefined) return;
  if (currentServerIdentity === undefined || proposedServerIdentity === undefined) {
    throw new Error('tmux_server_identity_immutable');
  }
  if (sameTmuxServerIdentity(currentServerIdentity, proposedServerIdentity)) return;
  // A rebind moves the team only from the server it names, and only while no worker still holds a pane on the old server.
  const rebindAllowed = options.hostRebind !== undefined
    && sameTmuxServerIdentity(currentServerIdentity, options.hostRebind.from)
    && proposed.workers.every(worker => worker.pane_id === undefined);
  if (!rebindAllowed) throw new Error('tmux_server_identity_immutable');
}

// The leader session is immutable except for the rebind that a /clear or /resume authorizes, from the ending session, and the takeover that
// moves it from the session the caller read.
function assertLeaderSessionIdTransition(
  current: Pick<TeamConfig, 'leader_session_id'>,
  proposed: Pick<TeamConfig, 'leader_session_id'>,
  options: SaveTeamConfigAtRevisionOptions,
): void {
  const currentId = current.leader_session_id;
  const proposedId = proposed.leader_session_id;
  if (currentId === undefined && proposedId === undefined) return;
  if (currentId !== undefined && currentId === options.leaderSessionRebind?.from && proposedId !== undefined && proposedId !== currentId) return;
  if (options.leaderTakeover !== undefined && currentId === options.leaderTakeover.from && proposedId !== undefined && proposedId !== currentId) return;
  if (currentId === undefined || proposedId === undefined || currentId !== proposedId) {
    throw new Error('leader_session_id_immutable');
  }
}

function sameTmuxServerIdentity(a: TmuxServerIdentity, b: TmuxServerIdentity): boolean {
  return a.socket_path === b.socket_path
    && a.server_pid === b.server_pid
    && a.process_started_at === b.process_started_at;
}

function assertMatchingProjectionIdentity(
  config: Pick<TeamConfig, 'instance_id' | 'tmux_server_identity' | 'host_boot'> | null,
  manifest: Pick<TeamManifestV2, 'instance_id' | 'tmux_server_identity' | 'host_boot'> | null,
): void {
  if (!config || !manifest) return;
  if ((config.host_boot !== undefined && !isValidTeamHostBoot(config.host_boot))
    || (manifest.host_boot !== undefined && !isValidTeamHostBoot(manifest.host_boot))) {
    throw new Error('invalid_persisted_state');
  }
  if ((config.instance_id !== undefined && !isValidTeamInstanceId(config.instance_id))
    || (manifest.instance_id !== undefined && !isValidTeamInstanceId(manifest.instance_id))) {
    throw new Error('invalid_persisted_state');
  }
  if ((config.instance_id === undefined) !== (manifest.instance_id === undefined)
    || (config.instance_id !== undefined && manifest.instance_id !== undefined
      && config.instance_id.toLowerCase() !== manifest.instance_id.toLowerCase())) {
    throw new Error('invalid_persisted_state');
  }
  const configServerIdentity = config.tmux_server_identity;
  const manifestServerIdentity = manifest.tmux_server_identity;
  assertValidTmuxServerIdentity(configServerIdentity);
  assertValidTmuxServerIdentity(manifestServerIdentity);
  if (configServerIdentity === undefined && manifestServerIdentity === undefined) return;
  if (configServerIdentity === undefined || manifestServerIdentity === undefined
    || !sameTmuxServerIdentity(configServerIdentity, manifestServerIdentity)) {
    throw new Error('tmux_server_identity_mismatch');
  }
}

function assertValidTmuxServerIdentity(value: unknown): void {
  if (value !== undefined && !isValidTmuxServerIdentity(value)) {
    throw new Error('tmux_server_identity_invalid');
  }
}

async function assertPersistedConfigPathBinding(teamName: string, cwd: string, includeManifestWhenAbsent = false): Promise<void> {
  const state = await readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(teamName)));
  if (state.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (state.kind === 'value') {
    const valid = Object.hasOwn(state.value, 'state_revision')
      ? validateRevisionedTeamConfig(state.value, teamName)
      : validateLegacyTeamConfig(state.value, teamName);
    if (!valid) throw new Error('invalid_persisted_state');
    const manifestState = await readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName)));
    if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
    if (manifestState.kind === 'value') assertMatchingProjectionIdentity(valid, manifestState.value);
    return;
  }
  if (!includeManifestWhenAbsent) return;
  const manifestState = await readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName)));
  if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (manifestState.kind === 'value' && !validateLegacyTeamConfig(configFromManifest(normalizeTeamManifest(manifestState.value)), teamName)) {
    throw new Error('invalid_persisted_state');
  }
}

export async function readTeamConfig(teamName: string, cwd: string): Promise<TeamConfig | null> {
  const [configState, manifestState] = await Promise.all([
    readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(teamName))),
    readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName))),
  ]);
  if (configState.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (manifestState.kind === 'invalid' && strictManifestRead()) throw new Error('invalid_persisted_state');
  const config = configState.kind === 'value' ? configState.value : null;
  const manifest = manifestState.kind === 'value' ? normalizeTeamManifest(manifestState.value) : null;
  if (manifest) assertValidTmuxServerIdentity(manifest.tmux_server_identity);
  if (config && manifest) assertMatchingProjectionIdentity(config, manifest);
  if (config && Object.hasOwn(config, 'state_revision')) {
    const revisioned = validateRevisionedTeamConfig(config, teamName);
    if (!revisioned) throw new Error('invalid_persisted_state');
    return canonicalizeTeamConfigWorkers(revisioned);
  }
  if (config && !validateLegacyTeamConfig(config, teamName)) throw new Error('invalid_persisted_state');
  if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (!config && !manifest) return null;
  if (!manifest) return config ? canonicalizeTeamConfigWorkers(config) : null;
  if (!config) {
    const fromManifest = configFromManifest(manifest);
    if (!validateLegacyTeamConfig(fromManifest, teamName)) throw new Error('invalid_persisted_state');
    return canonicalizeTeamConfigWorkers(fromManifest);
  }
  return canonicalizeTeamConfigWorkers({
    ...configFromManifest(manifest),
    ...config,
    workers: [...(config.workers ?? []), ...(manifest.workers ?? [])],
    worker_count: Math.max(config.worker_count ?? 0, manifest.worker_count ?? 0),
    next_task_id: Math.max(config.next_task_id ?? 1, manifest.next_task_id ?? 1),
    max_workers: resolveMaxWorkers(config.max_workers),
  });
}

/** Recovery readers keep revisioned config authoritative without changing legacy reads. */
export async function readRevisionedTeamConfig(teamName: string, cwd: string): Promise<{ config: TeamConfig; stateRevision: number } | null> {
  const [state, manifestState] = await Promise.all([
    readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(teamName))),
    readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName))),
  ]);
  if (state.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (state.kind === 'missing') return null;
  const revisioned = validateRevisionedTeamConfig(state.value, teamName);
  if (revisioned) {
    if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
    if (manifestState.kind === 'value') assertMatchingProjectionIdentity(revisioned, manifestState.value);
    return { config: canonicalizeTeamConfigWorkers(revisioned), stateRevision: revisioned.state_revision! };
  }
  if (!validateLegacyTeamConfig(state.value, teamName)) throw new Error('invalid_persisted_state');
  return null;
}

/** Reject a stale recovery writer before projecting config/manifest. `bound` is documented on SaveTeamConfigAtRevisionOptions. */
export function withTeamConfigMutationLock<T>(
  teamName: string,
  cwd: string,
  fn: () => Promise<T> | T,
  bound?: LockBound,
): Promise<T> {
  return withProcessIdentityFileLock(absPath(cwd, TeamPaths.configMutationLock(teamName)), fn, bound?.waitMs, bound?.probeTimeoutMs);
}

/** Establish revision authority from a locked re-read of a legacy config. */
export async function migrateTeamConfigRevision(teamName: string, cwd: string): Promise<{ config: TeamConfig; stateRevision: number } | null> {
  await assertPersistedConfigPathBinding(teamName, cwd, true);
  return withTeamConfigMutationLock(teamName, cwd, async () => {

    const configState = await readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(teamName)));
    if (configState.kind === 'invalid') throw new Error('invalid_persisted_state');
    let current: TeamConfig;
    if (configState.kind === 'value') {
      const legacy = validateLegacyTeamConfig(configState.value, teamName);
      if (legacy) {
        current = legacy;
      } else {
        const revisioned = validateRevisionedTeamConfig(configState.value, teamName);
        if (!revisioned) throw new Error('invalid_persisted_state');
        return { config: canonicalizeTeamConfigWorkers(revisioned), stateRevision: revisioned.state_revision! };
      }
    } else {
      const manifestState = await readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName)));
      if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
      if (manifestState.kind === 'missing') return null;
      current = configFromManifest(normalizeTeamManifest(manifestState.value));
    }
    const revisioned = validateRevisionedTeamConfig(current, teamName);
    if (revisioned) return { config: canonicalizeTeamConfigWorkers(revisioned), stateRevision: revisioned.state_revision! };
    if (!validateLegacyTeamConfig(current, teamName)) throw new Error('invalid_persisted_state');
    current.state_revision = 0;
    current.lifecycle_state ??= 'active';
    if (!validateRevisionedTeamConfig(current, teamName)) throw new Error('invalid_persisted_state');
    await saveTeamConfigUnlocked(current, cwd);
    return { config: canonicalizeTeamConfigWorkers(current), stateRevision: 0 };
  });
}


/** Fence families protected by the CAS ownership trust boundary. */
export type ActiveFenceFamily =
  | 'active_scale_up'
  | 'active_scale_down'
  | 'active_recovery'
  | 'shutdown_attempt'
  | 'all_dead_recovery';

export type FenceReclaimAuthorization = Partial<Record<ActiveFenceFamily, true>>;

export interface SaveTeamConfigAtRevisionOptions {
  /**
   * Authorizes foreign-owner replacement for specific fence families after the
   * caller has verified reclaim eligibility (e.g. dead owner). Without this,
   * only same-owner phase transitions / revision rebases are permitted.
   */
  reclaim?: FenceReclaimAuthorization;
  /**
   * Authorizes clearing a fence. Release is never implied by numeric revision CAS alone.
   */
  release?: FenceReclaimAuthorization;
  /**
   * Authorizes the one leader_session_id change a /clear or /resume makes: from the ending session to its successor.
   */
  leaderSessionRebind?: { from: string };
  /**
   * Authorizes the one leader_session_id change of a takeover: from the session the caller read (undefined when none was recorded).
   */
  leaderTakeover?: { from: string | undefined };
  /**
   * Authorizes the one tmux server change of a host rebind: from the server the caller read. Refused while any worker still has a pane_id.
   */
  hostRebind?: { from: TmuxServerIdentity };
  /**
   * Bounds the config lock for a caller that must finish inside a hook budget: the wait for the lock and every process-start
   * read it makes. A read that does not answer in time is unknown; the lock is neither taken nor released, and the call throws.
   */
  lockBound?: LockBound;
}

export interface LockBound {
  waitMs: number;
  probeTimeoutMs: number;
}

const SCALE_UP_PHASES = ['reserved', 'effects', 'committed', 'failed'] as const;
const SCALE_DOWN_PHASES = ['draining', 'effects', 'failed'] as const;
const RECOVERY_PHASES = ['reserved', 'requeued', 'ready', 'active', 'services_pending', 'adopted', 'failed'] as const;

function phaseIndex(phases: readonly string[], phase: unknown): number {
  return typeof phase === 'string' ? phases.indexOf(phase) : -1;
}

function sameScaleOwner(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return a.operation_id === b.operation_id && a.pid === b.pid && a.process_started_at === b.process_started_at
    && a.descendant_marker === b.descendant_marker;
}

function sameRecoveryAttempt(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  // Stable attempt identity. owner_epoch/nonce may rebind when the runtime owner
  // rebinds; that is not foreign recovery substitution.
  return a.recovery_id === b.recovery_id && a.request_id === b.request_id
    && a.worker_name === b.worker_name;
}

function sameShutdownOwner(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aInstanceId = typeof a.instance_id === 'string' ? a.instance_id.toLowerCase() : undefined;
  const bInstanceId = typeof b.instance_id === 'string' ? b.instance_id.toLowerCase() : undefined;
  return a.nonce === b.nonce && a.pid === b.pid && a.process_started_at === b.process_started_at
    && aInstanceId === bInstanceId;
}

function sameAllDead(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  // Grace deadline is the durable identity; detected_at may refresh on reload.
  return a.deadline_at === b.deadline_at;
}

/**
 * Trust boundary: a proposed config may only retain/replace active fences when
 * ownership identity matches the authoritative fence and the phase transition is
 * allowed, or when an explicit reclaim/release authorization is supplied.
 * Revision rebasing alone must never launder foreign ownership.
 */
export function assertActiveFenceOwnershipTransition(
  current: TeamConfig,
  proposed: TeamConfig,
  options: SaveTeamConfigAtRevisionOptions = {},
): void {
  const reclaim = options.reclaim ?? {};
  const release = options.release ?? {};

  const checkScaleLike = (
    family: 'active_scale_up' | 'active_scale_down',
    cur: (Record<string, unknown> & { phase?: string }) | undefined,
    next: (Record<string, unknown> & { phase?: string }) | undefined,
    phases: readonly string[],
    preserveWorkers: boolean,
  ): void => {
    if (cur && !next) {
      if (!release[family]) throw new Error('invalid_persisted_state');
      return;
    }
    if (!cur && next) return; // fresh install on empty slot
    if (cur && next) {
      if (sameScaleOwner(cur, next)) {
        const from = phaseIndex(phases, cur.phase);
        const to = phaseIndex(phases, next.phase);
        if (from < 0 || to < 0) throw new Error('invalid_persisted_state');
        // Same-owner scale-down resume: failed → draining re-enters cleanup for the
        // exact operation/workers. This is the only authorized backward phase move.
        const scaleDownFailedResume = family === 'active_scale_down'
          && cur.phase === 'failed'
          && next.phase === 'draining';
        if (!scaleDownFailedResume && to < from) throw new Error('invalid_persisted_state');
        if (family === 'active_scale_up' && cur.phase === 'committed' && next.phase !== 'committed') {
          throw new Error('invalid_persisted_state');
        }
        if (preserveWorkers && JSON.stringify(cur.workers) !== JSON.stringify(next.workers)) {
          throw new Error('invalid_persisted_state');
        }
        return;
      }
      if (!reclaim[family]) throw new Error('invalid_persisted_state');
    }
  };

  checkScaleLike(
    'active_scale_up',
    current.active_scale_up as (Record<string, unknown> & { phase?: string }) | undefined,
    proposed.active_scale_up as (Record<string, unknown> & { phase?: string }) | undefined,
    SCALE_UP_PHASES,
    false,
  );
  checkScaleLike(
    'active_scale_down',
    current.active_scale_down as (Record<string, unknown> & { phase?: string }) | undefined,
    proposed.active_scale_down as (Record<string, unknown> & { phase?: string }) | undefined,
    SCALE_DOWN_PHASES,
    true,
  );

  {
    const cur = current.active_recovery as Record<string, unknown> | undefined;
    const next = proposed.active_recovery as Record<string, unknown> | undefined;
    if (cur && !next) {
      if (!release.active_recovery) throw new Error('invalid_persisted_state');
    } else if (cur && next) {
      if (sameRecoveryAttempt(cur, next)) {
        const from = phaseIndex(RECOVERY_PHASES, cur.phase);
        const to = phaseIndex(RECOVERY_PHASES, next.phase);
        if (from < 0 || to < 0 || to < from) throw new Error('invalid_persisted_state');
      } else if (!reclaim.active_recovery) {
        throw new Error('invalid_persisted_state');
      }
    }
  }

  {
    const cur = current.shutdown_attempt as Record<string, unknown> | undefined;
    const next = proposed.shutdown_attempt as Record<string, unknown> | undefined;
    if (cur && !next) {
      if (!release.shutdown_attempt) throw new Error('invalid_persisted_state');
    } else if (cur && next) {
      if (!sameShutdownOwner(cur, next) && !reclaim.shutdown_attempt) {
        throw new Error('invalid_persisted_state');
      }
    }
  }

  {
    const cur = current.all_dead_recovery as Record<string, unknown> | undefined;
    const next = proposed.all_dead_recovery as Record<string, unknown> | undefined;
    if (cur && !next) {
      if (!release.all_dead_recovery) throw new Error('invalid_persisted_state');
    } else if (cur && next) {
      if (!sameAllDead(cur, next) && !reclaim.all_dead_recovery) {
        throw new Error('invalid_persisted_state');
      }
    }
  }
}

export async function saveTeamConfigAtRevision(
  config: TeamConfig,
  expectedRevision: number,
  cwd: string,
  afterCommit?: () => Promise<void> | void,
  options: SaveTeamConfigAtRevisionOptions = {},
): Promise<boolean> {
  if (typeof config.state_revision !== 'number' || !Number.isSafeInteger(config.state_revision)) {
    throw new Error('invalid_persisted_state');
  }
  // A write must advance the revision it was read at; equal or lower revisions would make the CAS a no-op or a rollback.
  if (config.state_revision <= expectedRevision) throw new Error('stale_state_revision');
  // Shape-validate the proposed config with fences already carrying their intended revision
  // numbers (callers set state_revision on fences). Do NOT align yet — alignment before
  // ownership comparison would launder foreign fences onto a matching revision.
  if (!validateRevisionedTeamConfig(alignActiveFenceRevisions(config, config.state_revision), config.name)) {
    throw new Error('invalid_persisted_state');
  }
  await assertPersistedConfigPathBinding(config.name, cwd);
  return withTeamConfigMutationLock(config.name, cwd, async () => {
    const current = await readRevisionedTeamConfig(config.name, cwd);
    if (!current || current.stateRevision !== expectedRevision) return false;

    // Trust boundary: compare ownership/phase against authoritative fences BEFORE rebasing.
    assertTeamInstanceConfigImmutable(current.config, config, options);
    assertLeaderSessionIdTransition(current.config, config, options);
    assertActiveFenceOwnershipTransition(current.config, config, options);

    const locked = alignActiveFenceRevisions(config, config.state_revision!);
    if (!validateRevisionedTeamConfig(locked, locked.name)) throw new Error('invalid_persisted_state');
    await saveTeamConfigUnlocked(locked, cwd, options);
    const verified = await readRevisionedTeamConfig(locked.name, cwd);
    if (verified?.stateRevision !== locked.state_revision) return false;
    Object.assign(config, locked);
    await afterCommit?.();
    return true;
  }, options.lockBound);
}

const REBIND_LEADER_ATTEMPTS = 3;

/**
 * Whether two recorded leader processes name the same process: pid, start identity, boot and pid namespace equal, and the machine ids
 * equal where both are known. A record without a machine id (or with null) is not compared on it, so an unchanged process writes nothing.
 */
function sameLeaderProcess(a: TeamLeaderProcess | undefined, b: TeamLeaderProcess | undefined): boolean {
  if (!a || !b) return a === b;
  return a.pid === b.pid && a.start_identity === b.start_identity && a.boot_id === b.boot_id && a.pid_namespace === b.pid_namespace
    && (typeof a.machine_id !== 'string' || typeof b.machine_id !== 'string' || a.machine_id === b.machine_id);
}

/**
 * Moves a team's leader_session_id from the session that ended with /clear or /resume to its successor, and records the leader
 * process from `reading` in the same write. A same-session call (from === to) refreshes only that process; it moves nothing.
 * A same-session call whose process is unchanged writes nothing and does not bump state_revision.
 * The write goes through saveTeamConfigAtRevision: the team config lock and the revision CAS both apply.
 * Returns false when the team already has another leader (nothing to move), when its recorded process may still run and is not the
 * process of this hook (a live leader of another pid is not taken over), or when a same-session call has nothing to write.
 * Throws when the leader cannot be moved: the config is missing or not revisioned, or every attempt lost a revision race.
 * The config lock is bounded by PROCESS_START_PROBE_TIMEOUT_MS for its wait and its process-start reads, so the SessionStart
 * hook finishes in its budget; a lock that cannot be checked in time throws and the caller keeps its marker.
 */
export async function rebindTeamLeaderSession(
  teamName: string,
  cwd: string,
  fromSessionId: string,
  toSessionId: string,
  reading: LeaderReading,
): Promise<boolean> {
  return saveRevisedTeamConfig(teamName, cwd, { leaderSessionRebind: { from: fromSessionId } }, (config) => {
    if (config.leader_session_id !== fromSessionId) return null;
    if (leaderHeldByOtherProcess(config, reading)) return null;
    let leaderProcess = nextLeaderProcess(config, reading, fromSessionId === toSessionId);
    // Without a readable process the old record goes only when its process is gone: a failed probe never erases a record whose process may still run.
    if (leaderProcess === undefined && leaderRecordMayStillRun(config)) leaderProcess = config.leader_process;
    if (fromSessionId === toSessionId && sameLeaderProcess(config.leader_process, leaderProcess)) return null;
    const proposed: TeamConfig = { ...config, leader_session_id: toSessionId };
    if (leaderProcess) proposed.leader_process = leaderProcess;
    else delete proposed.leader_process;
    return proposed;
  });
}

/**
 * Whether the leader process a config records may still run: it is alive, or its state is unreadable while its strict identity is well
 * formed (a probe that failed says nothing about the process). A dead, foreign or absent record may not.
 */
function leaderRecordMayStillRun(config: TeamConfig): boolean {
  const leader = describeTeamLeader(config);
  if (leader.reason === 'same_process') return true;
  return leader.reason === 'unreadable' && isValidStrictProcessStartIdentity(config.leader_process?.start_identity);
}

/**
 * Whether the record of `config` names another process that may still run. The comparison uses the pid of the reading, so it holds even when
 * the reading has no readable process: a live leader of another pid is never taken over.
 */
function leaderHeldByOtherProcess(config: TeamConfig, reading: LeaderReading): boolean {
  return config.leader_process !== undefined && config.leader_process.pid !== reading.pid && leaderRecordMayStillRun(config);
}

/**
 * Saves the config that `propose` builds from the current revisioned config, at the next revision; `propose` returns null when nothing is
 * to be written, and the result is then false. Each attempt reads the config again: another writer may have moved the revision between
 * the read and the write. The config lock, the revision CAS and the retries are the same for every leader write.
 */
async function saveRevisedTeamConfig(
  teamName: string,
  cwd: string,
  authorization: Pick<SaveTeamConfigAtRevisionOptions, 'leaderSessionRebind'>,
  propose: (config: TeamConfig) => TeamConfig | null,
): Promise<boolean> {
  for (let attempt = 1; attempt <= REBIND_LEADER_ATTEMPTS; attempt++) {
    const current = await readRevisionedTeamConfig(teamName, cwd);
    if (!current) throw new Error('team config is missing or not revisioned; nothing was written');
    const proposed = propose(current.config);
    if (!proposed) return false;
    proposed.state_revision = current.stateRevision + 1;
    if (await saveTeamConfigAtRevision(proposed, current.stateRevision, cwd, undefined, {
      ...authorization,
      lockBound: { waitMs: PROCESS_START_PROBE_TIMEOUT_MS, probeTimeoutMs: PROCESS_START_PROBE_TIMEOUT_MS },
    })) return true;
  }
  throw new Error(`lost ${REBIND_LEADER_ATTEMPTS} revision races; nothing was written`);
}

/**
 * Adds `successorSessionId` to the former leaders of a team that already lists `replacedSessionId`: a session that /clear gave a new id
 * then stays cut off from the team's writes. Returns false when the team does not list `replacedSessionId` or already lists the successor.
 * Same config lock, revision CAS and retries as the leader record.
 */
export async function addFormerLeaderSession(
  teamName: string,
  cwd: string,
  replacedSessionId: string,
  successorSessionId: string,
): Promise<boolean> {
  return saveRevisedTeamConfig(teamName, cwd, {}, (config) => {
    const former = config.former_leaders ?? [];
    if (!former.some((entry) => entry.session_id === replacedSessionId)) return null;
    if (former.some((entry) => entry.session_id === successorSessionId)) return null;
    const replacedAt = new Date().toISOString();
    return {
      ...config,
      former_leaders: [...former, { session_id: successorSessionId, replaced_at: replacedAt }].slice(-FORMER_LEADERS_LIMIT),
    };
  });
}

/**
 * Re-projects a manifest that an interrupted host rebind left on the old tmux server. Under the config lock, and only when the config's
 * server is observed dead, the config's server identity, session, leader pane and workers replace the manifest's. A live or unknown
 * server changes nothing.
 */
export async function realignManifestHost(teamName: string, cwd: string): Promise<void> {
  // Loaded lazily: monitor.ts sits on hook paths and tmux-session is heavy.
  const { observeTmuxServerIdentity } = await import('./tmux-session.js');
  await withTeamConfigMutationLock(teamName, cwd, async () => {
    const configState = await readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(teamName)));
    if (configState.kind === 'invalid') throw new Error('invalid_persisted_state');
    if (configState.kind === 'missing') return;
    const config = Object.hasOwn(configState.value, 'state_revision')
      ? validateRevisionedTeamConfig(configState.value, teamName)
      : validateLegacyTeamConfig(configState.value, teamName);
    if (!config) throw new Error('invalid_persisted_state');
    const identity = config.tmux_server_identity;
    if (!isValidTmuxServerIdentity(identity) || (await observeTmuxServerIdentity(identity)) !== 'dead') return;

    const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
    const manifestState = await readManifestFileState(manifestPath);
    if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
    if (manifestState.kind === 'missing') return;
    const realigned = normalizeTeamManifest({
      ...manifestState.value,
      tmux_server_identity: identity,
      tmux_session: config.tmux_session,
      leader_pane_id: config.leader_pane_id,
      workers: config.workers,
    });
    await writeAtomic(manifestPath, JSON.stringify(realigned, null, 2));
  });
}

export async function readTeamManifest(teamName: string, cwd: string): Promise<TeamManifestV2 | null> {
  const state = await readManifestFileState(absPath(cwd, TeamPaths.manifest(teamName)));
  if (state.kind === 'invalid') throw new Error('invalid_persisted_state');
  if (state.kind === 'missing') return null;
  const manifest = normalizeTeamManifest(state.value);
  assertValidTmuxServerIdentity(manifest.tmux_server_identity);
  return manifest;
}

// ---------------------------------------------------------------------------
// Worker status / heartbeat readers
// ---------------------------------------------------------------------------

export async function readWorkerStatus(
  teamName: string,
  workerName: string,
  cwd: string,
): Promise<WorkerStatus> {
  const data = await readJsonSafe<WorkerStatus>(absPath(cwd, TeamPaths.workerStatus(teamName, workerName)));
  return data ?? { state: 'unknown', updated_at: '' };
}

export async function readWorkerHeartbeat(
  teamName: string,
  workerName: string,
  cwd: string,
): Promise<WorkerHeartbeat | null> {
  return readJsonSafe<WorkerHeartbeat>(absPath(cwd, TeamPaths.heartbeat(teamName, workerName)));
}

// ---------------------------------------------------------------------------
// Shutdown request / ack I/O
// ---------------------------------------------------------------------------

export async function writeShutdownRequest(
  teamName: string,
  workerName: string,
  fromWorker: string,
  cwd: string,
): Promise<void> {
  const data = {
    from: fromWorker,
    requested_at: new Date().toISOString(),
  };
  await writeAtomic(absPath(cwd, TeamPaths.shutdownRequest(teamName, workerName)), JSON.stringify(data, null, 2));
}

export async function readShutdownAck(
  teamName: string,
  workerName: string,
  cwd: string,
  requestedAfter?: string,
): Promise<{ status: 'accept' | 'reject'; reason?: string; updated_at?: string } | null> {
  const ack = await readJsonSafe<{ status: 'accept' | 'reject'; reason?: string; updated_at?: string }>(
    absPath(cwd, TeamPaths.shutdownAck(teamName, workerName)),
  );
  if (!isRecord(ack) || (ack.status !== 'accept' && ack.status !== 'reject')) return null;

  if ((ack.reason !== undefined && typeof ack.reason !== 'string')
    || (ack.updated_at !== undefined && !isTimestamp(ack.updated_at))) return null;

  if (requestedAfter !== undefined) {
    if (!isTimestamp(requestedAfter) || ack.updated_at === undefined) return null;
    if (Date.parse(ack.updated_at) < Date.parse(requestedAfter)) {
      return null; // Stale ack from a previous request
    }
  }
  return ack;
}

// ---------------------------------------------------------------------------
// Worker inbox I/O
// ---------------------------------------------------------------------------

export async function writeWorkerInbox(
  teamName: string,
  workerName: string,
  content: string,
  cwd: string,
): Promise<void> {
  const p = absPath(cwd, TeamPaths.inbox(teamName, workerName));
  await withWorkerInboxLock(p, async () => {
    const merged = mergeWorkerInboxPreservingNotices(await readExistingInbox(p), content, { cwd, teamName, workerName });
    await writeAtomic(p, merged);
  });
}

// ---------------------------------------------------------------------------
// Team config save
// ---------------------------------------------------------------------------

async function saveTeamConfigUnlocked(
  config: TeamConfig,
  cwd: string,
  options: Pick<SaveTeamConfigAtRevisionOptions, 'hostRebind'> = {},
): Promise<void> {
  const manifestPath = absPath(cwd, TeamPaths.manifest(config.name));
  const manifestState = await readJsonFileState<TeamManifestV2>(manifestPath);
  if (manifestState.kind === 'invalid') throw new Error('invalid_persisted_state');
  const existingManifest = manifestState.kind === 'value' ? manifestState.value : null;
  if (existingManifest) {
    assertTeamInstanceConfigImmutable(existingManifest, config, options);
    const nextManifest = normalizeTeamManifest({
      ...existingManifest,
      instance_id: config.instance_id ?? existingManifest.instance_id,
      tmux_server_identity: config.tmux_server_identity,
      workers: config.workers,
      worker_count: config.worker_count,
      tmux_session: config.tmux_session,
      next_task_id: config.next_task_id,
      created_at: config.created_at,
      leader: {
        ...(existingManifest.leader ?? { worker_id: 'leader', role: 'leader' }),
        session_id: config.leader_session_id
          ?? existingManifest.leader?.session_id
          ?? config.tmux_session,
      },
      leader_cwd: config.leader_cwd,
      team_state_root: config.team_state_root,
      workspace_mode: config.workspace_mode,
      worktree_mode: config.worktree_mode,
      leader_pane_id: config.leader_pane_id,
      hud_pane_id: config.hud_pane_id,
      resize_hook_name: config.resize_hook_name,
      resize_hook_target: config.resize_hook_target,
      next_worker_index: config.next_worker_index,
      resolved_routing: config.resolved_routing ?? existingManifest.resolved_routing,
      resolved_routing_roles: config.resolved_routing_roles ?? existingManifest.resolved_routing_roles,
      external_models_defaults: config.external_models_defaults ?? existingManifest.external_models_defaults,
      policy: config.policy ?? existingManifest.policy,
      governance: config.governance ?? existingManifest.governance,
      state_revision: config.state_revision,
      service_descriptor: config.service_descriptor,
    });
    // Config is authoritative. Publish its projection first so a projection
    // failure cannot leave callers uncertain whether the config commit won.
    await writeAtomic(manifestPath, JSON.stringify(nextManifest, null, 2));
  }
  await writeAtomic(absPath(cwd, TeamPaths.config(config.name)), JSON.stringify(config, null, 2));
}

/**
 * Atomically replace the identity-bearing `starting` projection written by
 * startup with the first complete revisioned config.
 *
 * The caller MUST already hold `teamInstanceLifecycleLockPath(cwd, teamName)`
 * for the entire reservation/effects transaction. This function acquires only
 * the existing config-mutation lock and intentionally does not acquire the
 * lifecycle lock recursively.
 */
export async function commitInitialTeamConfigUnderLock(
  config: TeamConfig,
  cwd: string,
  instance: TeamInstanceBinding,
): Promise<void> {
  if (teamIdentityCwd(cwd) !== instance.cwd
    || config.name !== instance.team_name
    || config.instance_id === undefined
    || config.instance_id.toLowerCase() !== instance.instance_id) {
    throw new Error('team_instance_mismatch');
  }
  if (config.state_revision !== 0 || !validateRevisionedTeamConfig(config, config.name)) {
    throw new Error('invalid_persisted_state');
  }

  // Preflight the state/authority paths before the config-mutation lock can
  // create its first directory entry; repeat under that lock below.
  await assertTeamInstanceUnderLock(instance);
  await withTeamConfigMutationLock(config.name, instance.cwd, async () => {
    const pendingState = await readJsonFileState<TeamConfig>(absPath(instance.cwd, TeamPaths.config(config.name)));
    if (pendingState.kind === 'missing') throw new Error('team_instance_startup_config_missing');
    if (pendingState.kind === 'invalid' || !isPendingTeamInstanceConfig(pendingState.value, instance)) {
      throw new Error('team_instance_startup_config_invalid');
    }

    const assertion = await assertTeamInstanceUnderLock(instance);
    if (assertion.reservation.instance_id !== instance.instance_id
      || assertion.reservation.phase !== 'pending'
      || assertion.observed_state !== 'bound') {
      throw new Error('team_instance_mismatch');
    }

    const manifestState = await readJsonFileState<TeamManifestV2>(absPath(instance.cwd, TeamPaths.manifest(config.name)));
    if (manifestState.kind === 'invalid' || manifestState.kind === 'value') {
      throw new Error('invalid_persisted_state');
    }

    await saveTeamConfigUnlocked(config, instance.cwd);
    const persisted = await readJsonFileState<TeamConfig>(absPath(instance.cwd, TeamPaths.config(config.name)));
    if (persisted.kind !== 'value'
      || !validateRevisionedTeamConfig(persisted.value, config.name)
      || persisted.value.state_revision !== 0
      || persisted.value.instance_id?.toLowerCase() !== instance.instance_id) {
      throw new Error('team_instance_startup_config_commit_unverified');
    }
  });
}

/**
 * Plain config writer for saves that keep active fences as they are or advance a
 * same-owner fence. It runs the fence ownership check with default options, so it
 * cannot clear, reclaim or replace a fence owned by another operation. Fence release
 * and reclaim go through saveTeamConfigAtRevision with explicit options.
 */
export async function saveTeamConfig(config: TeamConfig, cwd: string, expectedRevision?: number): Promise<void> {
  const inputIsRevisioned = Object.hasOwn(config, 'state_revision');
  if (!(inputIsRevisioned ? validateRevisionedTeamConfig(config, config.name) : validateLegacyTeamConfig(config, config.name))) {
    throw new Error('invalid_persisted_state');
  }
  await assertPersistedConfigPathBinding(config.name, cwd);
  await withTeamConfigMutationLock(config.name, cwd, async () => {
    const currentState = await readJsonFileState<TeamConfig>(absPath(cwd, TeamPaths.config(config.name)));
    if (currentState.kind === 'invalid') throw new Error('invalid_persisted_state');
    const current = currentState.kind === 'value' ? currentState.value : null;
    if (current && Object.hasOwn(current, 'state_revision') && !validateRevisionedTeamConfig(current, config.name)) throw new Error('invalid_persisted_state');
    if (current && !Object.hasOwn(current, 'state_revision') && !validateLegacyTeamConfig(current, config.name)) throw new Error('invalid_persisted_state');
    if (current) {
      assertTeamInstanceConfigImmutable(current, config);
      assertLeaderSessionIdTransition(current, config, {});
      assertActiveFenceOwnershipTransition(current, config);
    }
    if (!current && config.tmux_server_identity !== undefined) {
      throw new Error('tmux_server_identity_immutable');
    }
    const currentRevision = current?.state_revision;
    let nextRevision: number;
    if (typeof currentRevision === 'number' && Number.isSafeInteger(currentRevision)) {
      if (expectedRevision !== currentRevision || config.state_revision !== expectedRevision) {
        throw new Error('stale_state_revision');
      }
      nextRevision = currentRevision + 1;
    } else if (current) {
      if (expectedRevision !== undefined) throw new Error('stale_state_revision');
      nextRevision = 0;
    } else {
      nextRevision = config.state_revision ?? 0;
    }
    const committed = alignActiveFenceRevisions({ ...config, state_revision: nextRevision }, nextRevision);
    if (!validateRevisionedTeamConfig(committed, config.name)) throw new Error('invalid_persisted_state');
    await saveTeamConfigUnlocked(committed, cwd);
    Object.assign(config, committed);
  });
}

// ---------------------------------------------------------------------------
// Scaling lock (file-based mutex for scale up/down)
// ---------------------------------------------------------------------------

export async function withScalingLock<T>(
  teamName: string,
  cwd: string,
  fn: () => Promise<T>,
  timeoutMs: number = 10_000,
): Promise<T> {
  return withProcessIdentityFileLock(absPath(cwd, TeamPaths.scalingLock(teamName)), fn, timeoutMs);
}
