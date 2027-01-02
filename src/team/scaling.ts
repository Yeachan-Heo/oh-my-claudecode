/**
 * Dynamic worker scaling for team mode — Phase 1: Manual Scaling.
 *
 * Provides scale_up (add workers mid-session) and scale_down (drain + remove idle workers).
 * scale_up is gated behind the OMC_TEAM_SCALING_ENABLED environment variable; scale_down is not.
 *
 * Key design decisions:
 * - Monotonic worker index counter (next_worker_index in config) ensures unique names
 * - File-based scaling lock prevents concurrent scale operations
 * - 'draining' worker status for graceful transitions during scale_down
 */

import { join, resolve } from "path";
import { mkdir, readFile, rm } from "fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  buildAcpWorkerLaunchDescriptor,
  buildValidatedWorkerLaunchDescriptor,
  buildWorkerArgv,
  clearResolvedPathCache,
  getWorkerEnv as getModelWorkerEnv,
  readGuardDecision,
  withPrFlowEnv,
  resolveDefaultWorkerModel,
  assertHeadlessSupported,
  recordableLaunchEnv,
  removeWorkerContainer,
  resolveValidatedBinaryPath,
  validateWorkerLaunchDescriptor,
  hostLaunchBinary,
  assertSandboxAllowsWorktreeFlow,
  type CliAgentType,
  type WorkerLaunchConfig,
} from "./model-contract.js";
import {
  assertWorkerBinaryAttested,
  attestWorkerBinary,
  isWorkerBinaryAttestEnabled,
  type WorkerBinaryAttestation,
} from "./binary-attestation.js";
import {
  containerForwardedEnv,
  isContainerLaunch,
  resolveExecutionBackend,
} from "./container-launch.js";
import { CANONICAL_TEAM_ROLES } from "../shared/types.js";
import type { CanonicalTeamRole, CliHome } from "../shared/types.js";
import { cliHomeEnv } from "./stage-router.js";
import { normalizeDelegationRole } from "../features/delegation-routing/types.js";
import { routeTaskToRole } from "./role-router.js";
import {
  teamReadConfig,
  teamWriteWorkerIdentity,
  teamReadWorkerStatus,
  teamAppendEvent,
  teamReturnTasksOfReleasedWorker,
  writeAtomic,
  type WorkerInfo,
  type WorkerStatus,
} from "./team-ops.js";
import { recordRetiredWorker } from "./team-history.js";
import { RemoteError } from "../../scripts/lib/remote-runs.mjs";
import { finalizeRemoteWorker, type RemoteFinalizeResult } from "./remote-launch.js";
import { keptCopyNotice } from "./remote-protocol.js";
import {
  isValidTmuxServerIdentity,
  type TeamConfig,
  type TeamScaleDownAttempt,
  type TeamScaleUpAttempt,
  type TeamInstanceBinding,
  type TmuxServerIdentity,
} from "./types.js";
import {
  withScalingLock,
  migrateTeamConfigRevision,
  readRevisionedTeamConfig,
  saveTeamConfigAtRevision,
} from "./monitor.js";
import {
  adoptWorkerPaneOwnership,
  capturePaneProcessTree,
  terminatePaneProcessTree,
  verifyTeamTargetOwnership,
  getOwnedWorkerLiveness,
  killOwnedWorkerPane,
  spawnOwnedWorkerInPane,
  splitTeamWorkerPaneWithEvidence,
  workerPaneBelongsToOwnedProviderTarget,
  waitForPaneReady,
  type StartupPaneContext,
  type PaneProcessTree,
  type WorkerPaneOwnership,
  isHerdrSessionTarget,
  providerForTeamTarget,
  type PaneTreeTermination,
  warnPaneTreeSurvivors,
} from "./tmux-session.js";
import {
  capturePaneProcessTreeOfWorkerPane,
  readFencedPaneTree,
  serializePaneTree,
  uniquePaneTrees,
} from "./pane-tree-read.js";
import { paneTreeCaptureRequired, paneTreeKillEnabled } from "./pane-tree-switch.js";
import { herdrWorkspaceIdFromSessionTarget } from "./herdr-session.js";
import { parseReadyTimeoutMs } from "./ready-timeout.js";
import {
  TeamPaths,
  absPath,
  canonicalTeamStatePath,
  teamIdentityCwd,
  teamOmcRoot,
  teamStateRoot as resolveTeamStateRoot,
} from "./state-paths.js";
import { isReadOnlyTeamWorker, parseWorkerPermissionSwitch } from "./worker-permissions.js";
import { parseTeamAcpSwitch, resolveWorkerTransport } from "./worker-transport.js";
import type { AcpWorkerProvider } from "./acp-worker.js";
import { packagesNeedInstallNote, workerMemoryText, writeWorkerOverlay } from "./worker-bootstrap.js";
import {
  prFlowPublishBase,
  shouldInjectContract,
} from "./cli-worker-contract.js";
import {
  ensureWorkerWorkspaceCopies,
  ensureWorkerWorktree,
  installWorktreeRootAgents,
  prepareWorkerWorktreeForRemoval,
  removeWorkerWorktree,
  restoreWorktreeRootAgents,
  type TeamWorktreeMode,
} from "./git-worktree.js";
import { externalWorkerPushGuardEnv } from "./external-push-guard.js";
import { hasProcessEnded } from "../platform/process-utils.js";
import { sanitizeTeamName } from "./team-name.js";
import { accountPassthrough } from "../../scripts/lib/github-account.mjs";
import {
  currentProcessStartIdentity,
  isProcessIdentityDead,
} from "./team-owner-epoch.js";
import { SCALE_UP_DESCENDANT_ENV_KEY, withCurrentProcessGroup, withDescendantMarkerTurn, withOperationRoots } from "./scale-up-descendants.js";
import { resolveRuntimeCliPath } from "./runtime-owner-client.js";
import {
  addToWorkerLaunchFencedCapture,
  discardWorkerLaunchFencedCapture,
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  retireAndCleanupCurrentWorkerLaunchAttempt,
} from "./worker-launch-ack.js";
import {
  assertTeamInstanceUnderLock,
  createTeamInstanceBinding,
  TeamInstanceError,
  withTeamInstanceLifecycleLock,
} from "./team-instance.js";
import { isBuiltinAgentType, isKnownProvider, listKnownProviders } from "./providers.js";
import { customProviderFingerprint } from "./custom-providers.js";
import { loadConfig, registerTeamCustomProviders } from "../config/loader.js";

// ── Environment gate ──────────────────────────────────────────────────────────

const OMC_TEAM_SCALING_ENABLED_ENV = "OMC_TEAM_SCALING_ENABLED";

/** The read of the pane process tree for a cleanup that signals it (see capturePaneProcessTreeOfWorkerPane for what it requires of the pane). */
const paneTreeReadOps = {
  verifyTeamTargetOwnership: (target: Parameters<typeof verifyTeamTargetOwnership>[0]) =>
    verifyTeamTargetOwnership(target),
  capturePaneProcessTree: (
    identity: Parameters<typeof capturePaneProcessTree>[0],
    paneId: string,
  ) => capturePaneProcessTree(identity, paneId),
};
function readWorkerPaneProcessTree(
  ownership: WorkerPaneOwnership | null | undefined,
): Promise<PaneProcessTree | null> {
  return capturePaneProcessTreeOfWorkerPane(ownership, paneTreeReadOps);
}

/** The read at the launch fence, the hook of retireAndCleanupCurrentWorkerLaunchAttempt: the capture an interrupted run persisted comes back as `persisted`. */
function readFencedWorkerPaneTree(
  ownership: WorkerPaneOwnership | null | undefined,
  persisted?: unknown,
  earlier: ReadonlyArray<PaneProcessTree | null | undefined> = [],
) {
  return readFencedPaneTree(ownership, paneTreeReadOps, persisted, earlier);
}

export function isScalingEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[OMC_TEAM_SCALING_ENABLED_ENV];
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return ["1", "true", "yes", "on", "enabled"].includes(normalized);
}

function assertScalingEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isScalingEnabled(env)) {
    throw new Error(
      `Dynamic scaling is disabled. Set ${OMC_TEAM_SCALING_ENABLED_ENV}=1 to enable.`,
    );
  }
}

function asCliAgentType(agentType: string): CliAgentType {
  if (isKnownProvider(agentType)) {
    return agentType;
  }

  throw new Error(
    `Unknown agent type: ${agentType}. Supported: ${listKnownProviders().join(", ")}`,
  );
}

function configuredTmuxTarget(tmuxSession: unknown): {
  expectedTarget: string;
} {
  const expectedTarget =
    typeof tmuxSession === "string" ? tmuxSession.trim() : "";
  return { expectedTarget };
}

async function validateSplitTargetPaneInConfiguredSession(
  splitTarget: string,
  tmuxSession: unknown,
  tmuxServerIdentity?: TmuxServerIdentity,
  leaderPaneId?: string,
): Promise<string | null> {
  const { expectedTarget } = configuredTmuxTarget(tmuxSession);
  if (!expectedTarget) {
    return `Refusing to split tmux pane ${splitTarget}: missing configured tmux_session.`;
  }
  const provider = providerForTeamTarget(expectedTarget);
  
  // The herdr leader pane deliberately remains outside the team workspace, so
  // it cannot be proven inside the configured target; the allocation itself
  // pins the persisted workspace id (herdrCreateWorkerTab fails typed when
  // that workspace is gone). Check this exemption before requiring a nonempty
  // pane target, as Herdr teams started outside a pane may have an empty leader_pane_id.
  if (
    provider === "herdr" &&
    leaderPaneId !== undefined &&
    splitTarget === leaderPaneId
  ) {
    return null;
  }
  
  if (!splitTarget.trim()) {
    return "Refusing to split pane: missing leader/worker pane target.";
  }
  if (provider === "tmux" && !isValidTmuxServerIdentity(tmuxServerIdentity)) {
    return `Refusing to split tmux pane ${splitTarget}: tmux server identity is unavailable.`;
  }
  const belongs = await workerPaneBelongsToOwnedProviderTarget({
    provider,
    providerTarget: expectedTarget,
    paneId: splitTarget,
    ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
  });
  if (!belongs) {
    return `Refusing to split pane ${splitTarget}: pane is not verified in configured target ${expectedTarget}.`;
  }

  return null;
}

// ── Result types ──────────────────────────────────────────────────────────────

export interface ScaleUpResult {
  ok: true;
  addedWorkers: WorkerInfo[];
  newWorkerCount: number;
  nextWorkerIndex: number;
  servicesSync: "synced" | "repair_required";
}

export interface ScaleDownKeptWorktree {
  worker: string;
  path: string;
  branch?: string;
  reason: string;
}

/** Without ScaleDownOptions.release the release fields are absent; with it `scaleDown` returns a ScaleReleaseResult. */
export interface ScaleDownResult {
  ok: true;
  removedWorkers: string[];
  newWorkerCount: number;
  returnedTaskIds?: string[];
  keptWorktrees?: ScaleDownKeptWorktree[];
  releaseRecordPath?: string;
}

/** The result of a release (`release: true`): the release fields are always present. */
export interface ScaleReleaseResult extends ScaleDownResult {
  returnedTaskIds: string[];
  keptWorktrees: ScaleDownKeptWorktree[];
  releaseRecordPath: string;
}

export interface ScaleError {
  ok: false;
  error: string;
  /** Set when a release fails while returning tasks: the ids it returned to the queue before the failure (possibly none). */
  returnedTaskIds?: string[];
}

/** The task ids a failed task return reports as already returned, from the `returnedTaskIds` its error carries. */
function returnedTaskIdsOf(error: unknown): string[] | undefined {
  if (!(error instanceof Error) || !("returnedTaskIds" in error) || !Array.isArray(error.returnedTaskIds)) return undefined;
  return error.returnedTaskIds.map(String);
}

/**
 * The explicit role every owned task of the worker names (task.role), normalized as the start path reads it; undefined unless they all name the same role. A role that the task
 * text routed is never returned, so a scale-up worker gets no OMC_TEAM_ROLE from it.
 */
export function explicitWorkerRole(tasks: readonly { role?: string }[]): CanonicalTeamRole | undefined {
  if (tasks.length === 0) return undefined;
  const normalized = new Set(tasks.map((t) => (t.role ? normalizeDelegationRole(t.role) : undefined)));
  if (normalized.size !== 1) return undefined;
  const [only] = normalized;
  return only !== undefined && (CANONICAL_TEAM_ROLES as readonly string[]).includes(only) ? (only as CanonicalTeamRole) : undefined;
}

const SCALE_UP_CONFIG_SAVE_ATTEMPTS = 3;

function scaleUpAttempt(config: TeamConfig): TeamScaleUpAttempt | undefined {
  return config.active_scale_up;
}

/**
 * Scale operations are destructive only for one immutable team incarnation.
 * The assertion is intentionally under the caller's lifecycle lock; using the
 * convenience locking form here would recursively acquire the same name lock
 * from the reservation/fence transitions below.
 */
async function assertScalingInstanceUnderLock(
  config: TeamConfig,
  teamName: string,
  cwd: string,
  expectedInstanceId?: string,
): Promise<TeamInstanceBinding> {
  const configuredInstanceId = config.instance_id;
  if (!configuredInstanceId) throw new Error("team_instance_authority_missing");
  if (
    config.tmux_session &&
    !config.tmux_session.startsWith("cmux:") &&
    !isHerdrSessionTarget(config.tmux_session) &&
    !isValidTmuxServerIdentity(config.tmux_server_identity)
  ) {
    throw new Error("tmux_server_identity_missing");
  }
  if (
    config.name !== teamName ||
    (config.leader_cwd !== undefined &&
      teamIdentityCwd(config.leader_cwd) !== teamIdentityCwd(cwd))
  ) {
    throw new Error("team_instance_mismatch");
  }
  if (
    expectedInstanceId !== undefined &&
    configuredInstanceId.toLowerCase() !== expectedInstanceId.toLowerCase()
  ) {
    throw new Error("team_instance_mismatch");
  }
  const binding = createTeamInstanceBinding({
    teamName,
    cwd,
    instanceId: configuredInstanceId,
  });
  if (
    config.team_state_root !== undefined &&
    canonicalTeamStatePath(cwd, config.team_state_root) !== binding.state_root
  ) {
    throw new Error("team_instance_mismatch");
  }
  const assertion = await assertTeamInstanceUnderLock(binding);
  if (assertion.reservation.phase !== "active") {
    throw new Error("team_instance_reservation_active");
  }
  if (assertion.observed_state !== "bound") {
    throw new Error("team_instance_state_missing");
  }
  return binding;
}

function scaleInstanceError(error: unknown): string {
  if (error instanceof TeamInstanceError) return error.code;
  return error instanceof Error ? error.message : String(error);
}

function configuredPaneOwnership(
  config: TeamConfig,
  paneId: string,
  excludeWorkerName?: string,
): WorkerPaneOwnership | null {
  if (!config.tmux_session || !paneId.trim()) return null;
  // Classify through the provider-aware helper: herdr worker panes (wN:pM)
  // must never be adopted as cmux surfaces, or owned liveness and teardown
  // dispatch to the wrong backend.
  const provider = providerForTeamTarget(config.tmux_session, paneId);
  const identity = config.tmux_server_identity;
  const validIdentity =
    provider === "tmux" && isValidTmuxServerIdentity(identity)
      ? identity
      : undefined;
  if (provider === "tmux" && !validIdentity) return null;
  return {
    provider,
    providerTarget: config.tmux_session,
    paneId,
    splitTarget: "",
    leaderPaneId: config.leader_pane_id ?? "",
    reservedPaneIds: config.workers
      .filter((worker) => worker.name !== excludeWorkerName && worker.pane_id)
      .map((worker) => worker.pane_id as string),
    source: "adopted",
    ...(validIdentity ? { tmuxServerIdentity: validIdentity } : {}),
  };
}

/** The arguments with which a worker's pane is adopted (its ownership proved) from the config of the team. */
function workerPaneOwnershipInput(
  config: TeamConfig,
  workerName: string,
  paneId: string,
) {
  return {
    provider: providerForTeamTarget(config.tmux_session, paneId),
    providerTarget: config.tmux_session,
    paneId,
    leaderPaneId: config.leader_pane_id ?? "",
    reservedPaneIds: config.workers
      .filter((candidate) => candidate.name !== workerName)
      .map((candidate) => candidate.pane_id)
      .filter((id): id is string => Boolean(id)),
    ...(config.tmux_server_identity
      ? { tmuxServerIdentity: config.tmux_server_identity }
      : {}),
  };
}

/** Whether a worker names a pane to address. */
function workerHasPane(worker: WorkerInfo): boolean {
  return typeof worker.pane_id === "string" && worker.pane_id.trim().length > 0;
}

/**
 * Whether a worker without a pane is provably stopped: it was never launched (no launch attempt), or it is parked with no cleanup pending.
 * These are the facts `stopWorker` in team-sleep.ts reads. Any other worker without a pane has no proof of its death.
 */
function workerStoppedWithoutPane(worker: WorkerInfo): boolean {
  if (workerHasPane(worker)) return false;
  if (worker.parked) return !worker.parked.cleanup_pending;
  return !worker.launch_attempt_id;
}

/**
 * Returns true if the active_scale_up fence blocks team mutations.
 * A 'committed' fence proves workers were durably persisted and the
 * release write failed; it may be safely reclaimed (cleared) by a
 * later operation with exact operation identity verification.
 * Historical 'effects' without commit proof always blocks — it
 * represents ambiguous partial state that requires explicit repair.
 */
export function scaleUpFenceBlocks(config: TeamConfig): boolean {
  const attempt = config.active_scale_up;
  if (!attempt) return false;
  if (attempt.phase === "committed") return false;
  return true;
}

/**
 * Whether an active_scale_down fence of a live owner blocks team mutations. A failed fence is a record of work that stopped; a
 * dead owner's fence is reconciled by the operation that reclaims it.
 */
function liveScaleDownFenceBlocks(config: TeamConfig): boolean {
  const scaleDown = config.active_scale_down;
  return scaleDown !== undefined && scaleDown.phase !== "failed" && !isProcessIdentityDead(scaleDown);
}

/** Whether an active_scale_up fence of a live owner blocks team mutations. */
function liveScaleUpFenceBlocks(config: TeamConfig): boolean {
  const scaleUp = config.active_scale_up;
  return scaleUp !== undefined && scaleUpFenceBlocks(config) && !isProcessIdentityDead(scaleUp);
}

/**
 * Whether a scale fence blocks team mutations. Only a fence whose owner process is alive blocks. Sleep and takeover use this
 * same condition as the recovery gate in runtime-v2.ts.
 */
export function scaleFenceBlocksTeamMutations(config: TeamConfig): boolean {
  return liveScaleDownFenceBlocks(config) || liveScaleUpFenceBlocks(config);
}

/**
 * Whether every descendant that a pane tree termination named has ended. A descendant still running is a survivor: the pane tree
 * is not gone, so the caller must not treat the worker as stopped and remove its state.
 */
export function paneTreesEnded(results: readonly PaneTreeTermination[]): boolean {
  return results.every((result) => result.survivors.every((pid) => hasProcessEnded(pid)));
}

// ── Scale Up ──────────────────────────────────────────────────────────────────

/**
 * Add workers to a running team mid-session.
 *
 * Acquires the file-based scaling lock, reads the current config,
 * validates capacity, creates new tmux panes, and bootstraps workers.
 */
export async function scaleUpOwned(
  teamName: string,
  count: number,
  agentType: string,
  tasks: Array<{
    subject: string;
    description: string;
    owner?: string;
    blocked_by?: string[];
    role?: string;
  }>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ScaleUpResult | ScaleError> {
  assertScalingEnabled(env);
  // A remote worker is placed on its host when the team starts; a running team takes only local workers.
  if (agentType.includes("@")) {
    return { ok: false, error: "Remote workers can be added only when the team starts." };
  }
  registerTeamCustomProviders(cwd);
  const cliAgentType = asCliAgentType(agentType);

  if (!Number.isInteger(count) || count < 1) {
    return {
      ok: false,
      error: `count must be a positive integer (got ${count})`,
    };
  }

  // An invalid permission or ACP switch fails here, before any worker is reserved or launched.
  try {
    parseWorkerPermissionSwitch(process.env.OMC_TEAM_WORKER_PERMISSIONS);
    parseTeamAcpSwitch(env.OMC_TEAM_ACP);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const sanitized = sanitizeTeamName(teamName);
  const leaderCwd = resolve(cwd);

  return await withDescendantMarkerTurn(() => withScalingLock(
    sanitized,
    leaderCwd,
    async (): Promise<ScaleUpResult | ScaleError> => {
      const revisioned = await migrateTeamConfigRevision(sanitized, leaderCwd);
      if (!revisioned) {
        return { ok: false, error: `Team ${sanitized} not found` };
      }
      let config = revisioned.config;
      let configRevision = revisioned.stateRevision;
      // New workers start in the directory the team was started from (leader_cwd), not in the caller's cwd.
      const workCwd = revisioned.config.leader_cwd ?? leaderCwd;
      if (!config.instance_id)
        return { ok: false, error: "team_instance_authority_missing" };
      let originalInstanceId = config.instance_id;
      // A worker launched with OMC_GIT_NO_PROMPTS=1 keeps the flag on its record. A worker added from a shell without the flag gets it
      // too, as a recovered worker does: the shell's own value wins.
      if (env.OMC_GIT_NO_PROMPTS === undefined && config.workers.some((worker) => worker.launch_env?.OMC_GIT_NO_PROMPTS === "1"))
        env = { ...env, OMC_GIT_NO_PROMPTS: "1" };
      // A sleeping team is not mutated: no reservation, worktree, or pane is created for it.
      if (config.active_recovery || scaleFenceBlocksTeamMutations(config) || config.sleep)
        return { ok: false, error: "team_mutation_busy" };
      if (
        config.lifecycle_state === "shutting_down" ||
        config.lifecycle_state === "stopped"
      ) {
        return { ok: false, error: "team_mutation_busy" };
      }
      // A multi-repository team starts only on the host: a copy per repository cannot run in a container. Refused before any reservation.
      if (config.workspace_repos !== undefined && resolveExecutionBackend(env) !== "host")
        return { ok: false, error: "workspace_repos_unsupported" };

      const maxWorkers = config.max_workers ?? 20;
      const currentCount = config.workers.length;
      if (currentCount + count > maxWorkers) {
        return {
          ok: false,
          error: `Cannot add ${count} workers: would exceed max_workers (${currentCount} + ${count} > ${maxWorkers})`,
        };
      }

      const operationId = randomUUID();
      const processStartedAt = currentProcessStartIdentity();
      if (!processStartedAt)
        return { ok: false, error: "process_start_identity_unavailable" };
      // Children spawned during the effects phase (Git, hooks) inherit this token so shutdown
      // can prove them stopped even after this scaling process is killed. Provider launches
      // build their own allowlisted environment and do not receive it.
      const previousDescendantMarker = process.env[SCALE_UP_DESCENDANT_ENV_KEY];
      process.env[SCALE_UP_DESCENDANT_ENV_KEY] = operationId;
      try {
      const withScaleUpFenceRevision = (
        next: TeamConfig,
        stateRevision: number,
      ): TeamConfig => {
        const reservation = scaleUpAttempt(next);
        return {
          ...next,
          state_revision: stateRevision,
          ...(reservation
            ? {
                active_scale_up: {
                  ...reservation,
                  state_revision: stateRevision,
                },
              }
            : {}),
        };
      };
      const saveScaleUpConfig = async (
        next: TeamConfig,
        expectedRevision: number,
        options?: import("./monitor.js").SaveTeamConfigAtRevisionOptions,
      ): Promise<boolean> => {
        try {
          return await saveTeamConfigAtRevision(
            next,
            expectedRevision,
            leaderCwd,
            undefined,
            options,
          );
        } catch {
          // A write can land before the call throws: the stored state decides, not the error.
          const stored = await readRevisionedTeamConfig(sanitized, leaderCwd).catch(() => null);
          return (
            stored !== null &&
            stored.stateRevision === next.state_revision &&
            JSON.stringify(stored.config.active_scale_up ?? null) ===
              JSON.stringify(next.active_scale_up ?? null)
          );
        }
      };
      const rebaseScaleUpConfig = (
        latest: TeamConfig,
        revision: number,
        next: TeamConfig,
      ): TeamConfig => {
        const rebased = withScaleUpFenceRevision(
          {
            ...latest,
            workers: next.workers,
            worker_count: next.worker_count,
            next_worker_index: next.next_worker_index,
          },
          revision,
        );
        if (next.active_scale_up) {
          rebased.active_scale_up = {
            ...next.active_scale_up,
            state_revision: revision,
          };
        }
        return rebased;
      };
      const saveScaleUpConfigWithRebase = async (
        next: TeamConfig,
        expectedRevision: number,
        expectedPhase: TeamScaleUpAttempt["phase"],
      ): Promise<TeamConfig | null> => {
        let candidate = next;
        let expected = expectedRevision;
        for (let attempt = 0; attempt < SCALE_UP_CONFIG_SAVE_ATTEMPTS; attempt += 1) {
          let saved = false;
          try {
            saved = await saveTeamConfigAtRevision(
              candidate,
              expected,
              leaderCwd,
            );
          } catch {
            return null;
          }
          if (saved) return candidate;
          const latest = await readRevisionedTeamConfig(
            sanitized,
            leaderCwd,
          ).catch(() => null);
          if (!latest) return null;
          if ((latest.config.lifecycle_state ?? "active") !== "active")
            return null;
          if (
            !latest.config.instance_id ||
            latest.config.instance_id.toLowerCase() !==
              originalInstanceId.toLowerCase()
          )
            return null;
          if (latest.config.active_recovery || liveScaleDownFenceBlocks(latest.config))
            return null;
          const fence = scaleUpAttempt(latest.config);
          if (
            !fence ||
            fence.operation_id !== operationId ||
            fence.phase !== expectedPhase ||
            fence.pid !== process.pid ||
            fence.process_started_at !== processStartedAt ||
            !fence.instance_id ||
            fence.instance_id.toLowerCase() !==
              originalInstanceId.toLowerCase()
          )
            return null;
          expected = latest.stateRevision;
          candidate = rebaseScaleUpConfig(
            latest.config,
            expected + 1,
            next,
          );
        }
        return null;
      };
      try {
        config = await withTeamInstanceLifecycleLock(
          leaderCwd,
          sanitized,
          async () => {
            const current = await migrateTeamConfigRevision(
              sanitized,
              leaderCwd,
            );
            if (current) {
              try {
                const binding = await assertScalingInstanceUnderLock(
                  current.config,
                  sanitized,
                  leaderCwd,
                  originalInstanceId,
                );
                originalInstanceId = binding.instance_id;
              } catch (error) {
                throw new Error(scaleInstanceError(error));
              }
            }
            if (
              !current ||
              current.config.active_recovery ||
              scaleFenceBlocksTeamMutations(current.config) ||
              current.config.sleep ||
              current.config.lifecycle_state === "shutting_down" ||
              current.config.lifecycle_state === "stopped"
            ) {
              throw new Error("team_mutation_busy");
            }
            const existing = scaleUpAttempt(current.config);
            // Only a positively dead reservation can be safely replaced: no worker,
            // pane, worktree, or identity effects have begun in this phase. Effects
            // and failed attempts require explicit repair because their resources
            // cannot be attributed safely from the durable fence alone.
            if (
              existing &&
              existing.phase !== "committed" &&
              (existing.phase !== "reserved" ||
                !isProcessIdentityDead(existing))
            ) {
              throw new Error("team_mutation_busy");
            }
            if (existing) {
              const existingInstanceId = existing.instance_id;
              if (!existingInstanceId) throw new Error("team_mutation_busy");
              if (
                existingInstanceId.toLowerCase() !==
                originalInstanceId.toLowerCase()
              ) {
                throw new Error("team_instance_mismatch");
              }
            }
            const nextRevision = current.stateRevision + 1;
            const next: TeamConfig = {
              ...current.config,
              state_revision: nextRevision,
              active_scale_up: {
                operation_id: operationId,
                phase: "reserved" as const,
                pid: process.pid,
                process_started_at: processStartedAt,
                descendant_marker: operationId,
                ...withCurrentProcessGroup(),
                ...withOperationRoots([workCwd, leaderCwd, teamOmcRoot(leaderCwd), current.config.team_state_root]),
                state_revision: nextRevision,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                // Keep the immutable incarnation on the operation fence.  A later
                // same-name config can never be adopted by this operation.
                instance_id: originalInstanceId,
              },
            };
            // Replacing an existing fence (dead reserved, or reconciling committed) is foreign install.
            if (
              !(await saveScaleUpConfig(
                next,
                current.stateRevision,
                existing
                  ? { reclaim: { active_scale_up: true as const } }
                  : undefined,
              ))
            )
              throw new Error("team_mutation_busy");
            configRevision = nextRevision;
            return next;
          },
        );
      } catch (error) {
        return { ok: false, error: scaleInstanceError(error) };
      }
      const releaseScaleUpReservation = async (
        failureReason?: string,
      ): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          for (let attempt = 1; attempt <= SCALE_UP_CONFIG_SAVE_ATTEMPTS; attempt += 1) {
            const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
            const reservation = current
              ? scaleUpAttempt(current.config)
              : undefined;
            if (
              !current ||
              !reservation ||
              reservation.operation_id !== operationId ||
              reservation.pid !== process.pid ||
              reservation.process_started_at !== processStartedAt
            )
              return false;
            try {
              await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
            } catch {
              return false;
            }
            const reservationInstanceId = reservation.instance_id;
            if (
              !reservationInstanceId ||
              reservationInstanceId.toLowerCase() !==
                originalInstanceId.toLowerCase()
            )
              return false;
            // Never clear a committed fence or advance state while shutdown owns the team.
            if (
              !failureReason &&
              current.config.lifecycle_state &&
              current.config.lifecycle_state !== "active"
            ) {
              return false;
            }
            const nextRevision = current.stateRevision + 1;
            const next: TeamConfig = {
              ...current.config,
              state_revision: nextRevision,
              ...(failureReason
                ? {
                    active_scale_up: {
                      ...reservation,
                      phase: "failed" as const,
                      failure_reason: failureReason,
                      state_revision: nextRevision,
                      updated_at: new Date().toISOString(),
                    },
                  }
                : { active_scale_up: undefined }),
            };
            const saveOpts = failureReason
              ? undefined // same-owner phase transition reserved/effects/committed → failed
              : { release: { active_scale_up: true as const } };
            if (!(await saveScaleUpConfig(next, current.stateRevision, saveOpts)))
              continue;
            config = next;
            configRevision = nextRevision;
            return !failureReason;
          }
          return false;
        });
      const reserveScaleUpEffects = async (): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          for (let attempt = 1; attempt <= SCALE_UP_CONFIG_SAVE_ATTEMPTS; attempt += 1) {
            const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
            const reservation = current
              ? scaleUpAttempt(current.config)
              : undefined;
            if (
              !current ||
              !reservation ||
              reservation.operation_id !== operationId ||
              reservation.pid !== process.pid ||
              reservation.process_started_at !== processStartedAt ||
              reservation.phase !== "reserved" ||
              current.config.active_recovery ||
              liveScaleDownFenceBlocks(current.config) ||
              current.config.sleep ||
              current.config.lifecycle_state === "shutting_down" ||
              current.config.lifecycle_state === "stopped"
            )
              return false;
            try {
              await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
            } catch {
              return false;
            }
            const reservationInstanceId = reservation.instance_id;
            if (
              !reservationInstanceId ||
              reservationInstanceId.toLowerCase() !==
                originalInstanceId.toLowerCase()
            )
              return false;
            const nextRevision = current.stateRevision + 1;
            const next: TeamConfig = {
              ...current.config,
              state_revision: nextRevision,
              active_scale_up: {
                ...reservation,
                phase: "effects" as const,
                state_revision: nextRevision,
                updated_at: new Date().toISOString(),
              },
            };
            if (!(await saveScaleUpConfig(next, current.stateRevision)))
              continue;
            config = next;
            configRevision = nextRevision;
            return true;
          }
          return false;
        });
      const assertScaleUpEffectsAuthority = async (): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
          const reservation = current
            ? scaleUpAttempt(current.config)
            : undefined;
          if (
            !current ||
            !reservation ||
            reservation.operation_id !== operationId ||
            reservation.phase !== "effects" ||
            reservation.pid !== process.pid ||
            reservation.process_started_at !== processStartedAt
          )
            return false;
          try {
            await assertScalingInstanceUnderLock(
              current.config,
              sanitized,
              leaderCwd,
              originalInstanceId,
            );
          } catch {
            return false;
          }
          const reservationInstanceId = reservation.instance_id;
          if (!reservationInstanceId) return false;
          return (
            reservationInstanceId.toLowerCase() ===
            originalInstanceId.toLowerCase()
          );
        }).catch(() => false);
      if (!(await reserveScaleUpEffects().catch(() => false))) {
        const released = await releaseScaleUpReservation().catch(() => false);
        return {
          ok: false,
          error: released
            ? "team_mutation_busy"
            : "scale_up_fence_release_failed",
        };
      }

      const teamStateRoot =
        config.team_state_root ?? resolveTeamStateRoot(leaderCwd, sanitized);
      const worktreeMode: TeamWorktreeMode = config.worktree_mode ?? "disabled";
      // A multi-repository team gives each worker a copy of every repository of the workspace.
      const workspaceRepos = config.workspace_repos?.map((repo) => ({
        name: repo.name,
        repoRoot: repo.repo_root,
      }));
      // Packages are linked only on request (team.ops.linkNodeModules) and on the host backend, where the leader checkout is visible.
      // The config is read only when both hold, so a disabled or container scale-up never depends on it.
      let linkPackages = false;
      if (worktreeMode !== "disabled" && resolveExecutionBackend(env) === "host") {
        try {
          linkPackages = loadConfig(leaderCwd).team?.ops?.linkNodeModules === true;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          process.stderr.write(
            `[omc] node_modules not linked: the config cannot be read (${reason}).\n`,
          );
        }
      }

      // Resolve the monotonic worker index counter
      let nextIndex = config.next_worker_index ?? currentCount + 1;
      const addedWorkers: WorkerInfo[] = [];
      const pendingWorktrees: Array<{
        workerName: string;
        created: boolean;
        path: string;
      }> = [];
      const pendingIdentities = new Set<string>();
      const reservedWorkerNames = new Set<string>();
      const reservedLaunchDescriptors = new Map<
        string,
        WorkerInfo["launch_descriptor"]
      >();
      const launchContexts = new Map<string, StartupPaneContext>();
      const unresolvedLaunchPanes = new Set<string>();
      const paneWorkerNames = new Map<string, string>();
      const pendingPanes = new Map<string, string>();
      const paneOwnerships = new Map<string, WorkerPaneOwnership>();

      // The worktree and its metadata were made under leader_cwd (workCwd), so they are removed there too.
      const cleanupScaledWorkerWorktree = (
        workerName: string,
        created: boolean,
      ): void => {
        if (created) {
          removeWorkerWorktree(sanitized, workerName, workCwd);
        } else {
          const restored = restoreWorktreeRootAgents(
            sanitized,
            workerName,
            workCwd,
          );
          if (restored.reason === "agents_dirty") {
            throw new Error(
              `agents_dirty: preserving modified worktree root AGENTS.md for ${workerName}`,
            );
          }
        }
      };

      // Containers started by this scale-up, removed by name on rollback: the pane kill stops only the runtime client.
      const createdContainers: Array<{
        workerName: string;
        descriptor: Parameters<typeof removeWorkerContainer>[0];
      }> = [];
      const rollbackScaleUp = async (
        error: string,
        paneId?: string,
        orphanFailure?: string,
      ): Promise<ScaleError> => {
        const cleanupFailures: string[] = orphanFailure ? [orphanFailure] : [];
        let authorityFailure: string | undefined;
        try {
          await withTeamInstanceLifecycleLock(
            leaderCwd,
            sanitized,
            async () => {
              const current = await readRevisionedTeamConfig(
                sanitized,
                leaderCwd,
              );
              const reservation = current
                ? scaleUpAttempt(current.config)
                : undefined;
              if (
                !current ||
                !reservation ||
                reservation.operation_id !== operationId ||
                reservation.pid !== process.pid ||
                reservation.process_started_at !== processStartedAt
              ) {
                throw new Error("scale_up_instance_fence_lost");
              }
              await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
              const reservationInstanceId = reservation.instance_id;
              if (
                !reservationInstanceId ||
                reservationInstanceId.toLowerCase() !==
                  originalInstanceId.toLowerCase()
              ) {
                throw new Error("team_instance_mismatch");
              }
            },
          );
        } catch (authorityError) {
          authorityFailure = scaleInstanceError(authorityError);
        }
        if (authorityFailure) {
          // Do not infer ownership from pane/worktree names when the instance
          // authority disappeared or changed.  In particular, never clean a
          // replacement team's resources during rollback.
          return {
            ok: false,
            error: `${error}; rollback incomplete (instance_authority_unverified:${authorityFailure})`,
          };
        }
        const cleanedWorktrees = new Set<string>();
        // Preserve launch/termination evidence when provider/pane cleanup is not proven.
        const preserveIdentity = new Set<string>();
        const cleanupPane = async (
          candidate: string,
          label: string,
          workerName?: string,
        ): Promise<boolean> => {
          const launch = launchContexts.get(candidate);
          const launchCleanupUnverified = unresolvedLaunchPanes.has(candidate);
          const ownership = paneOwnerships.get(candidate);
          const paneAlreadyDead = ownership
            ? (await getOwnedWorkerLiveness(ownership).catch(
                () => "unknown" as const,
              )) === "dead"
            : false;
          const attributableWorkerName =
            workerName ?? paneWorkerNames.get(candidate);
          const markPreserve = () => {
            if (attributableWorkerName)
              preserveIdentity.add(attributableWorkerName);
            if (launch?.attempt?.worker_name)
              preserveIdentity.add(String(launch.attempt.worker_name));
          };
          if (!ownership && !paneAlreadyDead) {
            cleanupFailures.push(
              `${label}:pane_ownership_unverified:${candidate}`,
            );
            markPreserve();
            return false;
          }
          if (launchCleanupUnverified && !launch) {
            // Once an owned launch was attempted, pane state is not enough to
            // authorize provider teardown. Preserve the pane and launch evidence
            // until the provider boundary can be retried with its exact receipt.
            cleanupFailures.push(
              `${label}:provider_launch_authority_unavailable:${candidate}`,
            );
            markPreserve();
            return false;
          }
          // The pane's process tree is read right before the provider is terminated (the last argument of the retirement below) and signalled
          // first here: a descendant that left the provider's process group is no longer below the pane's root once the provider is gone, and
          // the kill of the pane reads the tree after that (OMC_TEAM_KILL_PANE_TREE). Not read of the pane of the leader or a reserved one, which
          // the kill of the pane refuses.
          let fencedTrees: PaneProcessTree[] = [];
          const killPane = async (): Promise<boolean> => {
            const results: PaneTreeTermination[] = [];
            try {
              for (const tree of fencedTrees) results.push(await terminatePaneProcessTree(tree));
              if (
                ownership &&
                (await getOwnedWorkerLiveness(ownership).catch(
                  () => "unknown" as const,
                )) === "dead"
              )
                return paneTreesEnded(results);
              if (!ownership) return false;
              for (let attempt = 0; attempt < 2; attempt++) {
                const killed = await killOwnedWorkerPane(ownership).catch(() => null);
                if (killed) results.push(killed);
                if (
                  (await getOwnedWorkerLiveness(ownership).catch(
                    () => "unknown" as const,
                  )) === "dead"
                )
                  return paneTreesEnded(results);
              }
              return false;
            } finally {
              warnPaneTreeSurvivors(attributableWorkerName ?? candidate, results);
            }
          };
          const cleaned = launch
            ? await retireAndCleanupCurrentWorkerLaunchAttempt(
                launch.attempt,
                "scale_up_rollback",
                killPane,
                async (persisted) => {
                  const read = await readFencedWorkerPaneTree(ownership, persisted);
                  fencedTrees = read.trees;
                  return read.record;
                },
              ).catch(() => false)
            : await killPane();
          if (cleaned) return true;
          cleanupFailures.push(
            `${label}:${launch ? "provider" : "pane"}:${candidate}`,
          );
          markPreserve();
          return false;
        };
        const cleanupIdentity = async (workerName: string): Promise<void> => {
          if (preserveIdentity.has(workerName)) return;
          const workerDir = absPath(
            leaderCwd,
            TeamPaths.workerDir(sanitized, workerName),
          );
          for (
            let attempt = 0;
            attempt < 2 && existsSync(workerDir);
            attempt++
          ) {
            await rm(workerDir, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
          if (existsSync(workerDir))
            cleanupFailures.push(`${workerName}:identity:${workerDir}`);
        };
        // A launch may have created a durable provider receipt before its
        // wrapper rejects. Classify and attempt every such pane first, before
        // touching its worktree, receipt directory, or reserved worker row.
        for (const [pendingPaneId, pendingWorkerName] of pendingPanes) {
          await cleanupPane(
            pendingPaneId,
            pendingWorkerName,
            pendingWorkerName,
          );
        }
        for (const worker of addedWorkers) {
          const idx = config.workers.findIndex(
            (candidate) => candidate.name === worker.name,
          );
          if (worker.pane_id)
            await cleanupPane(worker.pane_id, worker.name, worker.name);
          if (worker.worktree_path) {
            if (preserveIdentity.has(worker.name)) {
              cleanupFailures.push(
                `${worker.name}:worktree_authority_unverified:${worker.worktree_path}`,
              );
            } else {
              let cleaned = false;
              for (let attempt = 0; attempt < 2 && !cleaned; attempt++) {
                try {
                  cleanupScaledWorkerWorktree(
                    worker.name,
                    worker.worktree_created === true,
                  );
                  cleaned = true;
                } catch {
                  /* retry */
                }
              }
              if (cleaned) cleanedWorktrees.add(worker.name);
              if (
                !cleaned ||
                (worker.worktree_created === true &&
                  existsSync(worker.worktree_path))
              )
                cleanupFailures.push(
                  `${worker.name}:worktree:${worker.worktree_path}`,
                );
            }
          }
          await cleanupIdentity(worker.name);
          if (idx >= 0 && !preserveIdentity.has(worker.name))
            config.workers.splice(idx, 1);
        }
        for (const container of createdContainers) {
          try {
            removeWorkerContainer(
              container.descriptor,
              sanitized,
              container.workerName,
              workCwd,
            );
          } catch {
            cleanupFailures.push(`${container.workerName}:container:remove_failed`);
          }
        }
        for (const pending of pendingWorktrees) {
          if (preserveIdentity.has(pending.workerName)) {
            cleanupFailures.push(
              `${pending.workerName}:pending_worktree_authority_unverified:${pending.path}`,
            );
          } else if (!cleanedWorktrees.has(pending.workerName)) {
            let cleaned = false;
            for (let attempt = 0; attempt < 2 && !cleaned; attempt++) {
              try {
                cleanupScaledWorkerWorktree(
                  pending.workerName,
                  pending.created,
                );
                cleaned = true;
              } catch {
                /* retry */
              }
            }
            if (!cleaned || (pending.created && existsSync(pending.path)))
              cleanupFailures.push(
                `${pending.workerName}:pending-worktree:${pending.path}`,
              );
          }
          await cleanupIdentity(pending.workerName);
        }
        for (const workerName of pendingIdentities)
          await cleanupIdentity(workerName);
        if (paneId && !pendingPanes.has(paneId))
          await cleanupPane(paneId, "pending");

        config.worker_count = config.workers.length;
        config.next_worker_index = nextIndex;
        if (reservedWorkerNames.size > 0) {
          for (let attempt = 1; attempt <= SCALE_UP_CONFIG_SAVE_ATTEMPTS; attempt += 1) {
            const lastAttempt = attempt === SCALE_UP_CONFIG_SAVE_ATTEMPTS;
            const persisted = await readRevisionedTeamConfig(
              sanitized,
              leaderCwd,
            ).catch(() => undefined);
            if (persisted === undefined) {
              // An unreadable config may still hold the reserved rows; a missing one (null) holds none.
              if (!lastAttempt) continue;
              cleanupFailures.push("scale_up_reservation_retire_failed");
              break;
            }
            const reservedRows =
              persisted?.config.workers.filter((worker) =>
                reservedWorkerNames.has(worker.name),
              ) ?? [];
            // Failures of this attempt; they reach cleanupFailures only from the attempt that ends the loop.
            const attemptFailures: string[] = [];
            let saveLost = false;
            if (
              persisted &&
              (persisted.config.lifecycle_state ?? "active") === "active"
            ) {
              const addedByName = new Map(
                addedWorkers.map((worker) => [worker.name, worker]),
              );
              const safeToRetire = new Set<string>();
              for (const row of reservedRows) {
                const expectedLaunch = reservedLaunchDescriptors.get(row.name);
                const launchMatches =
                  JSON.stringify(row.launch_descriptor) ===
                  JSON.stringify(expectedLaunch);
                const activated = addedByName.get(row.name);
                if (preserveIdentity.has(row.name)) {
                  attemptFailures.push(
                    `scale_up_reservation_preserved:${row.name}`,
                  );
                } else if (
                  launchMatches &&
                  (row.operational_state === "starting" ||
                    (row.operational_state === "active" &&
                      activated?.pane_id === row.pane_id))
                ) {
                  safeToRetire.add(row.name);
                } else {
                  attemptFailures.push(
                    `scale_up_reservation_fence_lost:${row.name}`,
                  );
                }
              }
              if (safeToRetire.size > 0) {
                const fence = scaleUpAttempt(persisted.config);
                const ownsFence =
                  fence?.operation_id === operationId &&
                  fence.pid === process.pid &&
                  fence.process_started_at === processStartedAt;
                if (attempt > 1 && !ownsFence) {
                  attemptFailures.push("scale_up_reservation_fence_lost");
                } else {
                  const retired = withScaleUpFenceRevision(
                    {
                      ...persisted.config,
                      workers: persisted.config.workers.filter(
                        (worker) => !safeToRetire.has(worker.name),
                      ),
                    },
                    persisted.stateRevision + 1,
                  );
                  retired.worker_count = retired.workers.length;
                  if (
                    await saveScaleUpConfig(retired, persisted.stateRevision)
                  ) {
                    config = retired;
                    configRevision = retired.state_revision ?? configRevision;
                    for (const workerName of safeToRetire)
                      reservedWorkerNames.delete(workerName);
                  } else {
                    saveLost = true;
                  }
                }
              }
            } else if (reservedRows.length > 0) {
              attemptFailures.push("scale_up_reservation_fence_lost");
            } else {
              reservedWorkerNames.clear();
            }
            if (saveLost && !lastAttempt) continue;
            if (saveLost)
              attemptFailures.push("scale_up_reservation_retire_failed");
            cleanupFailures.push(...attemptFailures);
            break;
          }
        }
        if (cleanupFailures.length > 0) {
          await releaseScaleUpReservation(error).catch(() => false);
          const evidencePath = absPath(
            leaderCwd,
            TeamPaths.scalingRollbackFailure(sanitized, Date.now()),
          );
          await writeAtomic(
            evidencePath,
            JSON.stringify(
              {
                schema_version: 1,
                team_name: sanitized,
                instance_id: originalInstanceId,
                error,
                cleanup_failures: cleanupFailures,
                recorded_at: new Date().toISOString(),
              },
              null,
              2,
            ),
          );
          return {
            ok: false,
            error: `${error}; rollback incomplete (${cleanupFailures.join(", ")}) evidence=${evidencePath}`,
          };
        }
        if (!(await releaseScaleUpReservation()))
          return {
            ok: false,
            error: `${error}; scale_up_fence_release_failed`,
          };
        return { ok: false, error };
      };

      // Every worker this call adds has the same tasks, so the memory is read once for all of them. Scale-up takes local workers
      // only (a remote agent type is refused above), so each overlay keeps the memory.
      const overlayTasks = tasks.map((t, idx) => ({
        id: String(idx + 1),
        subject: t.subject,
        description: t.description,
      }));
      const taskMemory = await workerMemoryText({ cwd: workCwd, tasks: overlayTasks });
      for (let i = 0; i < count; i++) {
        if (!(await assertScaleUpEffectsAuthority())) {
          return await rollbackScaleUp("scale_up_instance_authority_lost");
        }
        // Skip past any colliding worker names so stale next_worker_index
        // values self-heal instead of causing a permanent failure loop.
        const maxSkip = config.workers.length + count;
        let skipped = 0;
        while (
          config.workers.some((w) => w.name === `worker-${nextIndex}`) &&
          skipped < maxSkip
        ) {
          nextIndex++;
          skipped++;
        }
        const workerIndex = nextIndex;
        nextIndex++;
        const workerName = `worker-${workerIndex}`;
        if (config.workers.some((worker) => worker.name === workerName)) {
          // Persist the advanced index only if the authoritative revision still exists.
          const advancedConfig = withScaleUpFenceRevision(
            { ...config, next_worker_index: nextIndex },
            configRevision + 1,
          );
          const savedAdvancedConfig = await saveScaleUpConfigWithRebase(
            advancedConfig,
            configRevision,
            "effects",
          );
          if (!savedAdvancedConfig) {
            return { ok: false, error: "team_mutation_busy" };
          }
          config = savedAdvancedConfig;
          configRevision = savedAdvancedConfig.state_revision ?? configRevision + 1;
          await teamAppendEvent(
            sanitized,
            {
              type: "team_leader_nudge",
              worker: "leader-fixed",
              reason: `scale_up_duplicate_worker_blocked:${workerName}`,
            },
            leaderCwd,
          );
          return {
            ok: false,
            error: `Worker ${workerName} already exists in team ${sanitized}; refusing to spawn duplicate worker identity.`,
          };
        }

        // Validate the tmux split target before creating worker directories,
        // worktrees, or overlays so a stale/malformed pane id cannot cause side
        // effects in the wrong live tmux session.
        const splitTarget =
          config.workers.length > 0
            ? (config.workers[config.workers.length - 1]?.pane_id ??
              config.leader_pane_id ??
              "")
            : (config.leader_pane_id ?? "");
        const splitDirection =
          splitTarget === (config.leader_pane_id ?? "") ? "-h" : "-v";
        const splitTargetError =
          await validateSplitTargetPaneInConfiguredSession(
            splitTarget,
            config.tmux_session,
            config.tmux_server_identity,
            config.leader_pane_id ?? undefined,
          );
        if (splitTargetError) {
          return await rollbackScaleUp(splitTargetError);
        }

        try {
          // Resolve per-worker provider/model from the team's routing snapshot
          // (Option E stickiness — snapshot is immutable, never re-resolved).
          // Worker's inferred role comes from the owned-task `role` field when all
          // owned tasks agree on a single role; otherwise falls back to the
          // caller-supplied agentType default.
          const workerTasks = tasks.filter((t) => t.owner === workerName);
          const ownedRoles = Array.from(
            new Set(workerTasks.map((t) => t.role).filter(Boolean) as string[]),
          );
          const inferredRole: string | undefined =
            ownedRoles.length === 1
              ? ownedRoles[0]
              : workerTasks[0]
                ? routeTaskToRole(
                    workerTasks[0].subject,
                    workerTasks[0].description,
                    "executor",
                  ).role
                : undefined;
          const canonicalRoleSet = new Set<string>(
            CANONICAL_TEAM_ROLES as readonly string[],
          );
          const canonical: CanonicalTeamRole | null = inferredRole
            ? (() => {
                const normalized = normalizeDelegationRole(inferredRole);
                return canonicalRoleSet.has(normalized)
                  ? (normalized as CanonicalTeamRole)
                  : null;
              })()
            : null;

          let workerAgentType: CliAgentType = cliAgentType;
          let workerModel: string | undefined;
          // Only override caller's agentType when the worker's inferred role came
          // from an explicit `task.role` (user opt-in). Pre-patch semantics: callers
          // passing `--agent-type codex` stay on codex regardless of task text.
          const permissionRole = explicitWorkerRole(workerTasks);
          const hasExplicitOwnedRole = permissionRole !== undefined;
          const resolvedRoute =
            canonical === null
              ? undefined
              : config.resolved_routing?.[canonical];
          const hasLegacyConfiguredRoute =
            config.resolved_routing_roles === undefined &&
            resolvedRoute !== undefined;
          const hasConfiguredRoute =
            canonical !== null &&
            (config.resolved_routing_roles?.includes(canonical) === true ||
              hasLegacyConfiguredRoute);
          const routedPair =
            canonical &&
            hasExplicitOwnedRole &&
            (hasConfiguredRoute || workerAgentType === "claude")
              ? resolvedRoute
              : undefined;
          let workerReasoningEffort: string | undefined;
          let workerCliHome: CliHome | undefined;
          if (routedPair) {
            const { primary } = routedPair;
            const primaryProvider = primary.provider;
            if (!isKnownProvider(primaryProvider)) {
              // A stored route names the provider the team runs on; starting another CLI would silently change it.
              return await rollbackScaleUp(
                `Routed provider ${primaryProvider} for ${workerName} is not a registered team provider`,
              );
            }
            workerAgentType = primaryProvider;
            workerModel = primary.model;
            workerReasoningEffort = primary.reasoningEffort;
            workerCliHome = primary.cliHome;
            if (!workerModel) {
              const modelEnv =
                workerAgentType === "claude" ||
                config.external_models_defaults === undefined
                  ? env
                  : {};
              workerModel = resolveDefaultWorkerModel(
                workerAgentType,
                modelEnv,
                config.external_models_defaults,
              );
            }
          } else {
            // Honor provider-specific default-model resolution for non-routed workers.
            const modelEnv =
              workerAgentType === "claude" ||
              config.external_models_defaults === undefined
                ? env
                : {};
            workerModel = resolveDefaultWorkerModel(
              workerAgentType,
              modelEnv,
              config.external_models_defaults,
            );
          }

          let launchBinary: string;
          let launchAttestation: WorkerBinaryAttestation | undefined;
          try {
            assertHeadlessSupported(workerAgentType);
            clearResolvedPathCache();
            launchBinary = resolveValidatedBinaryPath(workerAgentType);
            launchAttestation = attestWorkerBinary(workerAgentType, hostLaunchBinary(launchBinary, env));
            // Refused before any worktree or argv is built: a sandboxed Codex worker cannot commit or push for the flow.
            assertSandboxAllowsWorktreeFlow({
              agentType: workerAgentType,
              sandboxMode: env.OMC_SANDBOX_MODE,
              hasWorktree: worktreeMode !== "disabled",
              prFlow: config.pr_flow_base_branch !== undefined,
              stackBase: config.stack_base === true,
            });
          } catch (error) {
            return await rollbackScaleUp(
              `Failed strict provider preflight for ${workerName} (${workerAgentType}): ${error instanceof Error ? error.message : String(error)}`,
            );
          }

          pendingIdentities.add(workerName);
          const workerDirPath = absPath(
            leaderCwd,
            TeamPaths.workerDir(sanitized, workerName),
          );
          await mkdir(workerDirPath, { recursive: true });
          let worktree: ReturnType<typeof ensureWorkerWorktree> = null;
          if (worktreeMode !== "disabled") {
            // The folder is made under the team's leader_cwd, as ensureWorkerWorktree and ensureWorkerWorkspaceCopies make it.
            const worktreePath = join(
              teamOmcRoot(workCwd),
              "team",
              sanitized,
              "worktrees",
              workerName,
            );
            // A path that already exists was not made by this scale-up: when
            // ensureWorkerWorktree refuses it, rollback must not remove it.
            const pending = {
              workerName,
              created: !existsSync(worktreePath),
              path: worktreePath,
            };
            pendingWorktrees.push(pending);
            worktree = workspaceRepos !== undefined
              ? ensureWorkerWorkspaceCopies(sanitized, workerName, workCwd, workspaceRepos, {
                mode: worktreeMode,
                ...(linkPackages ? { linkNodeModules: true } : {}),
              })
              : ensureWorkerWorktree(sanitized, workerName, workCwd, {
                mode: worktreeMode,
                requireCleanLeader: true,
                ...(linkPackages ? { linkNodeModules: true } : {}),
              });
            if (worktree) {
              pending.created = worktree.created;
              pending.path = worktree.path;
            }
          }
          const workerCwd = worktree?.path ?? workCwd;

          const launchConfig: WorkerLaunchConfig = {
            teamName: sanitized,
            workerName,
            cwd: workerCwd,
            leaderCwd: workCwd,
            resolvedBinaryPath: launchBinary,
            // Only a role that all owned tasks name explicitly selects the permission profile.
            ...(permissionRole ? { role: permissionRole } : {}),
            ...(workerCliHome ? { cliHome: workerCliHome } : {}),
            stateRoot: teamStateRoot,
            ...(env.OMC_SANDBOX_MODE ? { sandboxMode: env.OMC_SANDBOX_MODE } : {}),
            ...(workerModel ? { model: workerModel } : {}),
            ...(workerReasoningEffort
              ? { reasoningEffort: workerReasoningEffort }
              : {}),
          };
          const workerTransport = resolveWorkerTransport(workerAgentType, env, workCwd).transport;

          let launchDescriptor;
          if (workerTransport === "acp") {
            // The pane runs the runtime CLI in its --acp-worker mode; the provider's own argv is not the pane's command.
            try {
              launchDescriptor = buildAcpWorkerLaunchDescriptor(
                workerAgentType as AcpWorkerProvider,
                launchConfig,
                env,
              );
            } catch (error) {
              return await rollbackScaleUp(
                `Invalid worker launch descriptor for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          } else if (resolveExecutionBackend(env) === "host") {
            let launchArgs: string[];
            try {
              const [, ...args] = buildWorkerArgv(workerAgentType, launchConfig);
              launchArgs = args;
            } catch (error) {
              return await rollbackScaleUp(
                `Failed strict provider argv construction for ${workerName} (${workerAgentType}): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            try {
              launchDescriptor = validateWorkerLaunchDescriptor({
                schema_version: 1,
                provider: workerAgentType,
                model: workerModel ?? null,
                binary: launchBinary,
                args: [...launchArgs],
                ...(isBuiltinAgentType(workerAgentType)
                  ? {}
                  : { provider_config_sha256: customProviderFingerprint(workerAgentType) }),
                ...(launchAttestation ? { binary_attestation: launchAttestation } : {}),
              });
            } catch (error) {
              return await rollbackScaleUp(
                `Invalid worker launch descriptor for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          } else {
            // A container backend builds the descriptor with the shared builder (run argv, runtime binary).
            try {
              const builtDescriptor = buildValidatedWorkerLaunchDescriptor(
                workerAgentType,
                launchConfig,
                [],
                env,
              );
              launchDescriptor = launchAttestation
                ? { ...builtDescriptor, binary_attestation: launchAttestation }
                : builtDescriptor;
            } catch (error) {
              return await rollbackScaleUp(
                `Invalid worker launch descriptor for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          createdContainers.push({ workerName, descriptor: launchDescriptor });
          // Re-attest before the split allocates a pane, as startup does: a refusal then leaves no pane whose
          // termination a failed scale-up would have to track without a launch receipt.
          try {
            assertWorkerBinaryAttested(workerAgentType, launchDescriptor.binary_attestation);
          } catch (error) {
            return await rollbackScaleUp(
              `Failed worker binary re-attestation for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const workerTaskRoles = tasks
            .filter((t) => t.owner === workerName)
            .map((t) => t.role)
            .filter(Boolean) as string[];
          const uniqueTaskRoles = new Set(workerTaskRoles);
          const workerRole =
            workerTaskRoles.length > 0 && uniqueTaskRoles.size === 1
              ? workerTaskRoles[0]!
              : agentType;
          const readGuard = readGuardDecision(workerAgentType, permissionRole, env);
          const recordedLaunchEnv = recordableLaunchEnv(launchDescriptor.provider, env);
          const reservedWorker: WorkerInfo = {
            name: workerName,
            index: workerIndex,
            role: workerRole,
            assigned_tasks: [],
            worker_cli: launchDescriptor.provider,
            launch_descriptor: launchDescriptor,
            launch_env: recordedLaunchEnv.stored,
            ...(recordedLaunchEnv.namesOnly.length > 0
              ? { launch_env_missing_names: recordedLaunchEnv.namesOnly }
              : {}),
            ...(workerCliHome ? { cli_home: workerCliHome } : {}),
            ...(permissionRole ? { permission_role: permissionRole, read_guard: readGuard } : {}),
            operational_state: "starting",
            working_dir: workerCwd,
            team_state_root: teamStateRoot,
            ...(worktree
              ? {
                  worktree_repo_root: workCwd,
                  worktree_path: worktree.path,
                  worktree_branch: worktree.branch,
                  worktree_detached: worktree.detached,
                  worktree_created: worktree.created,
                }
              : {}),
          };
          const reservationConfig = withScaleUpFenceRevision(
            {
              ...config,
              workers: [...config.workers, reservedWorker],
              worker_count: config.workers.length + 1,
              next_worker_index: nextIndex,
            },
            configRevision + 1,
          );
          const savedReservationConfig = await saveScaleUpConfigWithRebase(
            reservationConfig,
            configRevision,
            "effects",
          );
          if (!savedReservationConfig) {
            return await rollbackScaleUp(
              "Scale-up reservation lost its revision: stale_state_revision",
            );
          }
          config = savedReservationConfig;
          configRevision = savedReservationConfig.state_revision ?? configRevision + 1;
          reservedWorkerNames.add(workerName);
          reservedLaunchDescriptors.set(workerName, launchDescriptor);

          // Rebuild env using the final agentType (fallback may have swapped it).
          const extraEnv: Record<string, string> = {
            ...getModelWorkerEnv(
              sanitized,
              workerName,
              workerAgentType,
              withPrFlowEnv(env, config.pr_flow_base_branch),
              permissionRole,
              readGuard,
            ),
            ...cliHomeEnv(workerCliHome),
            ...(launchDescriptor.transport === "acp" ? { OMC_TEAM_WORKER_TRANSPORT: "acp" } : {}),
            OMC_TEAM_STATE_ROOT: teamStateRoot,
            OMC_TEAM_LEADER_CWD: workCwd,
            ...(worktree
              ? {
                  OMC_TEAM_WORKTREE_PATH: worktree.path,
                  OMC_TEAM_WORKER_CWD: workerCwd,
                }
              : {}),
            ...containerForwardedEnv(env),
          };
          let guardEnv: Record<string, string>;
          try {
            guardEnv = externalWorkerPushGuardEnv({
              agentType: workerAgentType,
              cwd: leaderCwd,
              teamName: sanitized,
              workerName,
              worktree: workerCwd,
              prFlow: extraEnv.OMC_TEAM_PR_FLOW === "1",
              inherited: extraEnv,
              refuseEverywhere: workspaceRepos !== undefined,
            });
          } catch (error) {
            return await rollbackScaleUp(
              error instanceof Error ? error.message : String(error),
            );
          }
          Object.assign(extraEnv, guardEnv);
          if (resolveExecutionBackend(env) === "host") {
            Object.assign(extraEnv, accountPassthrough(leaderCwd, env));
          }

          try {
            const workerOverlayParams = {
              teamName: sanitized,
              workerName,
              agentType: workerAgentType,
              transport: workerTransport,
              tasks: overlayTasks,
              cwd: workCwd,
              instructionStateRoot: "$OMC_TEAM_STATE_ROOT",
              // A reviewer role gets no publication step, as at team start (runtime-v2 startTeamV2 and spawnV2Worker).
              ...(prFlowPublishBase(canonical, config.pr_flow_base_branch) !== undefined
                ? { prFlowBaseBranch: config.pr_flow_base_branch }
                : {}),
              ...(canonical && shouldInjectContract(canonical, workerAgentType)
                ? { reviewerRole: true }
                : {}),
              readOnlyRole: isReadOnlyTeamWorker(workerAgentType, permissionRole),
              ...(config.workspace_repos !== undefined
                ? { workspaceRepoNames: config.workspace_repos.map((repo) => repo.name) }
                : {}),
              // packagesNotLinked is set only when linking was requested, so no extra gate is needed.
              ...(packagesNeedInstallNote(worktree?.packagesNotLinked) ? { packagesNotLinked: true } : {}),
            };
            // The overlay and the read role's protocol files are written with or without a worktree, as at team start.
            const overlayPath = await writeWorkerOverlay(workerOverlayParams, taskMemory);
            if (worktree) {
              const overlayContent = await readFile(overlayPath, "utf-8");
              installWorktreeRootAgents(
                sanitized,
                workerName,
                workCwd,
                worktree.path,
                overlayContent,
              );
            }
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : String(error);
            return await rollbackScaleUp(
              `Failed to install worker overlay for ${workerName}: ${reason}`,
            );
          }

          // Allocate an empty pane through the guarded provider API so the exact
          // server incarnation remains bound from split through launch.
          const scaleUpProvider = providerForTeamTarget(config.tmux_session);
          const splitEvidence = await splitTeamWorkerPaneWithEvidence(
            splitTarget,
            splitDirection === "-h" ? "right" : "down",
            workerCwd,
            scaleUpProvider,
            config.tmux_server_identity,
            undefined,
            // Allocate worker tabs in the persisted team workspace; never
            // derive the workspace from the split target, which for the
            // first scale-up worker is the leader pane living elsewhere.
            scaleUpProvider === "herdr"
              ? herdrWorkspaceIdFromSessionTarget(config.tmux_session)
              : undefined,
          );
          if (!splitEvidence.commandSucceeded) {
            return await rollbackScaleUp(
              `Failed to create pane for ${workerName}: ${splitEvidence.stderr || "split_unverified"}`,
            );
          }

          const paneId = splitEvidence.paneId?.trim();
          if (
            !paneId ||
            (splitEvidence.provider === "tmux" && !paneId.startsWith("%"))
          ) {
            return await rollbackScaleUp(
              `Failed to capture pane ID for ${workerName}`,
              undefined,
              `unaddressable_spawned_pane:${splitEvidence.rawOutput.trim() || "<missing>"}`,
            );
          }
          pendingPanes.set(paneId, workerName);
          paneWorkerNames.set(paneId, workerName);
          const ownershipResult = await adoptWorkerPaneOwnership({
            // Classify through the provider-aware helper: herdr worker panes
            // (wN:pM) must never be adopted as cmux surfaces.
            provider: providerForTeamTarget(config.tmux_session, paneId),
            providerTarget: config.tmux_session,
            paneId,
            leaderPaneId: config.leader_pane_id ?? "",
            reservedPaneIds: config.workers
              .map((worker) => worker.pane_id)
              .filter((id): id is string => Boolean(id)),
            ...(config.tmux_server_identity
              ? { tmuxServerIdentity: config.tmux_server_identity }
              : {}),
          });
          if (!ownershipResult.ok) {
            return await rollbackScaleUp(
              `Failed to prove pane ownership for ${workerName}: ${ownershipResult.reason}`,
              undefined,
              `unaddressable_spawned_pane:${paneId}`,
            );
          }
          paneOwnerships.set(paneId, ownershipResult.ownership);
          let startupContext: StartupPaneContext;
          try {
            startupContext = await spawnOwnedWorkerInPane(
              config.tmux_session,
              ownershipResult.ownership,
              {
                teamName: sanitized,
                workerName,
                instanceId: originalInstanceId,
                envVars: extraEnv,
                launchArgs: [...launchDescriptor.args],
                launchBinary: launchDescriptor.binary,
                cwd: workerCwd,
                provider: workerAgentType,
                launchBootstrapPath: resolveRuntimeCliPath(),
                launchStateCwd: leaderCwd,
                launchContext: { kind: "initial" },
                ...(launchDescriptor.binary_attestation &&
                isWorkerBinaryAttestEnabled()
                  ? { binaryAttestation: launchDescriptor.binary_attestation }
                  : {}),
                ...(ownershipResult.ownership.tmuxServerIdentity
                  ? {
                      tmuxServerIdentity:
                        ownershipResult.ownership.tmuxServerIdentity,
                    }
                  : {}),
              },
            );
          } catch (error) {
            const launchError =
              error instanceof Error ? error.message : String(error);
            if (launchError.startsWith("worker_launch_cleanup_unverified:")) {
              unresolvedLaunchPanes.add(paneId);
            }
            return await rollbackScaleUp(
              `Failed durable worker launch for ${workerName}: ${launchError}`,
              paneId,
            );
          }
          launchContexts.set(paneId, startupContext);
          // The starting reservation already persisted role and immutable launch identity.
          const workerInfo: WorkerInfo = {
            name: workerName,
            index: workerIndex,
            role: workerRole,
            assigned_tasks: [],
            worker_cli: launchDescriptor.provider,
            launch_descriptor: launchDescriptor,
            launch_env: recordedLaunchEnv.stored,
            ...(recordedLaunchEnv.namesOnly.length > 0
              ? { launch_env_missing_names: recordedLaunchEnv.namesOnly }
              : {}),
            ...(workerCliHome ? { cli_home: workerCliHome } : {}),
            ...(permissionRole ? { permission_role: permissionRole, read_guard: readGuard } : {}),
            operational_state: "active",
            pane_id: paneId,
            launch_attempt_id: startupContext.attempt.attempt_id,
            working_dir: workerCwd,
            team_state_root: teamStateRoot,
            ...(worktree
              ? {
                  worktree_repo_root: workCwd,
                  worktree_path: worktree.path,
                  worktree_branch: worktree.branch,
                  worktree_detached: worktree.detached,
                  worktree_created: worktree.created,
                }
              : {}),
          };

          addedWorkers.push(workerInfo);
          pendingPanes.delete(paneId);
          await teamWriteWorkerIdentity(
            sanitized,
            workerName,
            workerInfo,
            leaderCwd,
          );

          // Wait for worker readiness
          const readyTimeoutMs = resolveWorkerReadyTimeoutMs(env);
          const skipReadyWait = env.OMC_TEAM_SKIP_READY_WAIT === "1";
          // tmux pane IDs are only meaningful on the captured server incarnation;
          // waitForPaneReady is an observational legacy helper without an
          // identity argument, so do not query tmux by pane ID here. The owned
          // launch protocol already proves provider startup; retain the legacy
          // readiness probe only for CMUX surfaces.
          if (!skipReadyWait && !paneId.startsWith("%")) {
            try {
              await waitForPaneReady(paneId, {
                timeoutMs: readyTimeoutMs,
                provider: workerAgentType,
              });
            } catch {
              // Non-fatal: worker may still become ready
            }
          }

          const pendingIndex = pendingWorktrees.findIndex(
            (pending) => pending.workerName === workerName,
          );
          if (pendingIndex >= 0) pendingWorktrees.splice(pendingIndex, 1);
          const reservedIndex = config.workers.findIndex(
            (candidate) => candidate.name === workerName,
          );
          if (reservedIndex < 0)
            throw new Error(`scale_up_reservation_missing:${workerName}`);
          config = {
            ...config,
            workers: config.workers.map((candidate, index) =>
              index === reservedIndex ? workerInfo : candidate,
            ),
            worker_count: config.workers.length,
            next_worker_index: nextIndex,
          };
          pendingIdentities.delete(workerName);
        } catch (error) {
          return await rollbackScaleUp(
            `Scale-up post-effect failed for ${workerName}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      // Atomically commit workers AND transition the fence to 'committed'.
      // If the config write succeeds, the workers are durable and the fence
      // phase proves it. If the subsequent release fails, the 'committed'
      // phase is reconcilable — a later operation can safely clear it.
      const committedConfig = {
        ...withScaleUpFenceRevision(config, configRevision + 1),
        active_scale_up: {
          ...scaleUpAttempt(config)!,
          phase: "committed" as const,
          state_revision: configRevision + 1,
          updated_at: new Date().toISOString(),
        },
      };
      try {
        const commitAuthority = await withTeamInstanceLifecycleLock(
          leaderCwd,
          sanitized,
          async () => {
            const current = await readRevisionedTeamConfig(
              sanitized,
              leaderCwd,
            );
            const reservation = current
              ? scaleUpAttempt(current.config)
              : undefined;
            if (
              !current ||
              !reservation ||
              reservation.operation_id !== operationId ||
              reservation.phase !== "effects" ||
              reservation.pid !== process.pid ||
              reservation.process_started_at !== processStartedAt
            )
              return false;
            try {
              await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
            } catch {
              return false;
            }
            const reservationInstanceId = reservation.instance_id;
            if (
              !reservationInstanceId ||
              reservationInstanceId.toLowerCase() !==
                originalInstanceId.toLowerCase()
            )
              return false;
            return true;
          },
        );
        const savedCommittedConfig = commitAuthority
          ? await saveScaleUpConfigWithRebase(
              committedConfig,
              configRevision,
              "effects",
            )
          : null;
        if (!savedCommittedConfig) {
          return await rollbackScaleUp(
            "Scale-up config commit lost its revision: stale_state_revision",
          );
        }
        config = savedCommittedConfig;
        configRevision = savedCommittedConfig.state_revision ?? configRevision + 1;
      } catch (error) {
        return await rollbackScaleUp(
          `Scale-up config commit lost its revision: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Workers are durably committed under the committed fence. Finalize services
      // WHILE the fence is still held so shutdown cannot race teardown, then release.
      await teamAppendEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `scale_up: added ${count} worker(s), new count=${config.worker_count}`,
        },
        leaderCwd,
      );

      let servicesSync: "synced" | "repair_required" = "synced";
      // Re-read lifecycle under lock semantics: never restart services during shutdown.
      const postCommit = await readRevisionedTeamConfig(sanitized, leaderCwd);
      if (
        !postCommit ||
        (postCommit.config.lifecycle_state &&
          postCommit.config.lifecycle_state !== "active")
      ) {
        servicesSync = "repair_required";
      } else {
        try {
          const { reconcileCommittedTeamServices } =
            await import("./runtime-v2.js");
          servicesSync = await reconcileCommittedTeamServices(
            postCommit.config,
            leaderCwd,
          );
        } catch {
          servicesSync = "repair_required";
        }
      }

      // Best-effort release after finalization. If release fails, the committed fence
      // remains reconcilable and does not block later ops once lifecycle is active.
      if (!(await releaseScaleUpReservation())) {
        await releaseScaleUpReservation().catch(() => false);
      }
      return {
        ok: true,
        addedWorkers,
        newWorkerCount: config.worker_count,
        nextWorkerIndex: nextIndex,
        servicesSync,
      };
      } finally {
        if (previousDescendantMarker === undefined) delete process.env[SCALE_UP_DESCENDANT_ENV_KEY];
        else process.env[SCALE_UP_DESCENDANT_ENV_KEY] = previousDescendantMarker;
      }
    },
  ));
}

// ── Scale Down ────────────────────────────────────────────────────────────────

/** Worktree refusals that a release keeps and reports; removeWorkerWorktree and prepareWorkerWorktreeForRemoval (git-worktree.ts) throw them. */
const RELEASE_KEPT_WORKTREE_CODES: ReadonlySet<string> = new Set([
  "worktree_dirty",
  "worktree_unmerged",
  "agents_dirty",
  "worktree_preserve_incomplete",
]);

/** The refusal code of a worktree removal error (its `code`, else the `code:` prefix of its message), when a release keeps that worktree. */
function keptWorktreeRefusal(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  const prefix = error instanceof Error ? /^([a-z_]+):/.exec(error.message)?.[1] : undefined;
  const refusal = typeof code === "string" ? code : prefix;
  return refusal !== undefined && RELEASE_KEPT_WORKTREE_CODES.has(refusal) ? refusal : undefined;
}

export interface ScaleDownOptions {
  /** Worker names to remove. If empty, removes idle workers up to `count`. */
  workerNames?: string[];
  /** Number of idle workers to remove (used when workerNames is not specified). */
  count?: number;
  /** Force kill without waiting for drain. Default: false. */
  force?: boolean;
  /** Drain timeout in milliseconds. Default: 30000. */
  drainTimeoutMs?: number;
  /**
   * Release exactly one named worker (`omc team release`): the last worker may leave, its tasks go back to the queue, a worktree that holds
   * unsaved work is kept and reported, and a record of the release is written before the config drops the worker.
   */
  release?: true;
}

/**
 * Remove workers from a running team.
 *
 * Sets targeted workers to 'draining' status, waits for them to finish
 * current work (or force kills), then removes tmux panes and updates config.
 */
export function scaleDownOwned(
  teamName: string,
  cwd: string,
  options: ScaleDownOptions & { release: true },
  env?: NodeJS.ProcessEnv,
): Promise<ScaleReleaseResult | ScaleError>;
export function scaleDownOwned(
  teamName: string,
  cwd: string,
  options?: ScaleDownOptions,
  env?: NodeJS.ProcessEnv,
): Promise<ScaleDownResult | ScaleError>;
export async function scaleDownOwned(
  teamName: string,
  cwd: string,
  options: ScaleDownOptions = {},
  // Scale-down has no environment gate; the parameter keeps the call shape of scaleUp.
  _env: NodeJS.ProcessEnv = process.env,
): Promise<ScaleDownResult | ScaleError> {
  const sanitized = sanitizeTeamName(teamName);
  const leaderCwd = resolve(cwd);
  const force = options.force === true;
  const drainTimeoutMs = options.drainTimeoutMs ?? 30_000;
  // Children spawned during the effects phase (Git, hooks) inherit this token so shutdown
  // can prove them stopped even after this scaling process is killed.
  return await withDescendantMarkerTurn(async () => {
  const previousDescendantMarker = process.env[SCALE_UP_DESCENDANT_ENV_KEY];
  const restoreDescendantMarker = (): void => {
    if (previousDescendantMarker === undefined) delete process.env[SCALE_UP_DESCENDANT_ENV_KEY];
    else process.env[SCALE_UP_DESCENDANT_ENV_KEY] = previousDescendantMarker;
  };

  try {
  return await withScalingLock(
    sanitized,
    leaderCwd,
    async (): Promise<ScaleDownResult | ScaleError> => {
      const loadedConfig = await teamReadConfig(sanitized, leaderCwd);
      if (!loadedConfig) {
        return { ok: false, error: `Team ${sanitized} not found` };
      }
      if (!loadedConfig.instance_id)
        return { ok: false, error: "team_instance_authority_missing" };
      let originalInstanceId = loadedConfig.instance_id;
      // A sleeping team is not mutated: no drain request, pane, or worktree is touched for it.
      if (loadedConfig.active_recovery || scaleFenceBlocksTeamMutations(loadedConfig) || loadedConfig.sleep)
        return { ok: false, error: "team_mutation_busy" };
      let config = loadedConfig;

      // Determine which workers to remove
      let targetWorkers: WorkerInfo[];
      if (options.workerNames && options.workerNames.length > 0) {
        targetWorkers = [];
        for (const name of options.workerNames) {
          const w = config.workers.find((w) => w.name === name);
          if (!w) {
            return {
              ok: false,
              error: `Worker ${name} not found in team ${sanitized}`,
            };
          }
          targetWorkers.push(w);
        }
      } else {
        const count = options.count ?? 1;
        if (!Number.isInteger(count) || count < 1) {
          return {
            ok: false,
            error: `count must be a positive integer (got ${count})`,
          };
        }
        // Find idle workers to remove
        const idleWorkers: WorkerInfo[] = [];
        for (const w of config.workers) {
          const status = await teamReadWorkerStatus(
            sanitized,
            w.name,
            leaderCwd,
          );
          if (
            status.state === "idle" ||
            status.state === "done" ||
            status.state === "unknown"
          ) {
            idleWorkers.push(w);
          }
        }
        if (idleWorkers.length < count && !force) {
          return {
            ok: false,
            error: `Not enough idle workers to remove: found ${idleWorkers.length}, requested ${count}. Use force=true to remove busy workers.`,
          };
        }
        targetWorkers = idleWorkers.slice(0, count);
        if (force && targetWorkers.length < count) {
          const remaining = count - targetWorkers.length;
          const targetNames = new Set(targetWorkers.map((w) => w.name));
          const nonIdle = config.workers.filter(
            (w) => !targetNames.has(w.name),
          );
          targetWorkers.push(...nonIdle.slice(0, remaining));
        }
      }

      if (targetWorkers.length === 0) {
        return { ok: false, error: "No workers selected for removal" };
      }
      if (options.release && targetWorkers.length !== 1) {
        return { ok: false, error: "release_requires_one_worker" };
      }

      // Minimum worker guard: must keep at least 1 worker, unless a release takes the last one
      if (!options.release && config.workers.length - targetWorkers.length < 1) {
        return {
          ok: false,
          error: "Cannot remove all workers — at least 1 must remain",
        };
      }
      // A release of a worker without a pane needs proof that the worker is stopped before any fence is written: a refusal leaves the team as it was.
      if (options.release) {
        const unproven = targetWorkers
          .filter((worker) => !workerHasPane(worker) && !workerStoppedWithoutPane(worker))
          .map((worker) => worker.name);
        if (unproven.length > 0)
          return { ok: false, error: `scale_down_worker_liveness_unknown:missing_pane_id:${unproven.join(",")}` };
      }
      let operationId = randomUUID();
      process.env[SCALE_UP_DESCENDANT_ENV_KEY] = operationId;
      let selectedNames = targetWorkers.map((worker) => worker.name);
      const workerIdentity = (
        worker: WorkerInfo,
      ): TeamScaleDownAttempt["workers"][number] => {
        const launchDescriptor = worker.launch_descriptor
          ? {
              ...worker.launch_descriptor,
              args: [...worker.launch_descriptor.args],
            }
          : undefined;
        return {
          name: worker.name,
          ...(worker.pane_id ? { pane_id: worker.pane_id } : {}),
          ...(worker.worktree_path
            ? { worktree_path: worker.worktree_path }
            : {}),
          ...(worker.worktree_created !== undefined
            ? { worktree_created: worker.worktree_created }
            : {}),
          ...(worker.launch_attempt_id
            ? { launch_attempt_id: worker.launch_attempt_id }
            : {}),
          ...(launchDescriptor?.provider || worker.worker_cli
            ? { provider: launchDescriptor?.provider ?? worker.worker_cli }
            : {}),
          ...(launchDescriptor ? { launch_descriptor: launchDescriptor } : {}),
        };
      };
      const identitiesMatch = (
        workers: WorkerInfo[],
        expected: TeamScaleDownAttempt["workers"],
      ): boolean =>
        JSON.stringify(workers.map(workerIdentity)) ===
        JSON.stringify(expected);
      try {
        config = await withTeamInstanceLifecycleLock(
          leaderCwd,
          sanitized,
          async () => {
            const current = await migrateTeamConfigRevision(
              sanitized,
              leaderCwd,
            );
            if (current) {
              const binding = await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
              originalInstanceId = binding.instance_id;
            }
            if (
              !current ||
              current.config.active_recovery ||
              scaleFenceBlocksTeamMutations(current.config) ||
              current.config.sleep ||
              current.config.lifecycle_state === "shutting_down" ||
              current.config.lifecycle_state === "stopped"
            ) {
              throw new Error("team_mutation_busy");
            }
            const existingScaleDown = current.config.active_scale_down;
            if (
              existingScaleDown &&
              (!existingScaleDown.instance_id ||
                existingScaleDown.instance_id.toLowerCase() !==
                  originalInstanceId.toLowerCase())
            ) {
              throw new Error("team_mutation_busy");
            }
            // Reclaim/resume policy:
            // - draining + dead owner: replace with new draining (no effects started)
            // - failed + same/dead owner: RESUME the exact operation_id + workers (never retarget)
            // - effects (any owner): fail-closed, except a release over a dead owner (resumed like failed)
            let resumeFailed: TeamScaleDownAttempt | null = null;
            if (existingScaleDown) {
              const ownerDead = isProcessIdentityDead(existingScaleDown);
              const processStartedAtProbe = currentProcessStartIdentity();
              const sameOwner =
                Boolean(processStartedAtProbe) &&
                existingScaleDown.pid === process.pid &&
                existingScaleDown.process_started_at === processStartedAtProbe;
              if (
                existingScaleDown.phase === "failed" &&
                (ownerDead || sameOwner)
              ) {
                resumeFailed = existingScaleDown;
              } else if (
                existingScaleDown.phase === "effects" &&
                ownerDead &&
                options.release
              ) {
                // Effects of a dead owner are resumed like a failed attempt: each of them is checked again before it is repeated.
                resumeFailed = existingScaleDown;
              } else if (existingScaleDown.phase === "draining" && ownerDead) {
                // A release replaces the drain of a dead owner only for the worker it names: the other workers of that drain stay unreleased.
                const unfinished = options.release
                  ? existingScaleDown.workers.find((worker) => !selectedNames.includes(worker.name))
                  : undefined;
                if (unfinished) throw new Error(`release_unfinished:${unfinished.name}`);
                // fall through to new reservation over dead draining
              } else {
                throw new Error("team_mutation_busy");
              }
            }
            const now = new Date().toISOString();
            const processStartedAt = currentProcessStartIdentity();
            if (!processStartedAt)
              throw new Error("process_start_identity_unavailable");
            const nextRevision = current.stateRevision + 1;

            if (resumeFailed) {
              // Resume exact failed transaction — same operation_id and worker set.
              const resumeWorkers = resumeFailed.workers;
              // A release never retargets an unfinished attempt: the attempt's other workers must be released first.
              const unfinished = options.release
                ? resumeWorkers.find((worker) => !selectedNames.includes(worker.name))
                : undefined;
              if (unfinished) throw new Error(`release_unfinished:${unfinished.name}`);
              const selected = resumeWorkers.map((w) =>
                current.config.workers.find((worker) => worker.name === w.name),
              );
              // Workers may still be present (cleanup incomplete) — required for discoverability.
              if (
                selected.some((worker): worker is undefined => !worker) ||
                !identitiesMatch(selected as WorkerInfo[], resumeWorkers)
              )
                throw new Error("team_mutation_busy");
              const next = {
                ...current.config,
                state_revision: nextRevision,
                ...(current.config.active_scale_up?.phase === "committed"
                  ? { active_scale_up: undefined }
                  : {}),
                active_scale_down: {
                  ...resumeFailed,
                  phase: "draining" as const,
                  pid: process.pid,
                  process_started_at: processStartedAt,
                  first_process_started_at: resumeFailed.first_process_started_at ?? resumeFailed.process_started_at,
                  ...withCurrentProcessGroup(resumeFailed.process_groups),
                  ...withOperationRoots([leaderCwd, teamOmcRoot(leaderCwd), current.config.team_state_root]),
                  workers: resumeWorkers,
                  state_revision: nextRevision,
                  updated_at: now,
                  failure_reason: undefined,
                },
              };
              // Same operation_id but possibly new pid (dead-owner adopt) => reclaim if owner changed.
              const sameOpOwner =
                resumeFailed.pid === process.pid &&
                resumeFailed.process_started_at === processStartedAt;
              if (
                !(await saveTeamConfigAtRevision(
                  next,
                  current.stateRevision,
                  leaderCwd,
                  undefined,
                  {
                    ...(sameOpOwner
                      ? {}
                      : { reclaim: { active_scale_down: true as const } }),
                    ...(next.active_scale_up === undefined &&
                    current.config.active_scale_up
                      ? { release: { active_scale_up: true as const } }
                      : {}),
                  },
                ))
              )
                throw new Error("team_mutation_busy");
              return next;
            }

            const selected = selectedNames.map((name) =>
              current.config.workers.find((worker) => worker.name === name),
            );
            if (
              selected.some((worker): worker is undefined => !worker) ||
              !identitiesMatch(
                selected as WorkerInfo[],
                targetWorkers.map(workerIdentity),
              )
            )
              throw new Error("team_mutation_busy");
            const next = {
              ...current.config,
              state_revision: nextRevision,
              // Reconcile a committed scale-up fence: workers are provably
              // durable, so clearing the fence is safe and idempotent.
              ...(current.config.active_scale_up?.phase === "committed"
                ? { active_scale_up: undefined }
                : {}),
              active_scale_down: {
                operation_id: operationId,
                phase: "draining" as const,
                pid: process.pid,
                instance_id: originalInstanceId,
                process_started_at: processStartedAt,
                descendant_marker: operationId,
                ...withCurrentProcessGroup(),
                ...withOperationRoots([leaderCwd, teamOmcRoot(leaderCwd), current.config.team_state_root]),
                workers: (selected as WorkerInfo[]).map(workerIdentity),
                state_revision: nextRevision,
                created_at: now,
                updated_at: now,
              },
            };
            // New install or reclaim over dead draining.
            if (
              !(await saveTeamConfigAtRevision(
                next,
                current.stateRevision,
                leaderCwd,
                undefined,
                {
                  ...(existingScaleDown
                    ? { reclaim: { active_scale_down: true as const } }
                    : {}),
                  ...(next.active_scale_up === undefined &&
                  current.config.active_scale_up
                    ? { release: { active_scale_up: true as const } }
                    : {}),
                },
              ))
            )
              throw new Error("team_mutation_busy");
            return next;
          },
        );
      } catch (error) {
        return { ok: false, error: scaleInstanceError(error) };
      }
      // Bind cleanup authority to the durable fence (resume may retain a prior operation_id).
      const activeFence = config.active_scale_down;
      if (!activeFence) return { ok: false, error: "team_mutation_busy" };
      if (
        !activeFence.instance_id ||
        activeFence.instance_id.toLowerCase() !==
          originalInstanceId.toLowerCase()
      ) {
        return { ok: false, error: "team_mutation_busy" };
      }
      operationId = activeFence.operation_id as typeof operationId;
      process.env[SCALE_UP_DESCENDANT_ENV_KEY] = activeFence.descendant_marker ?? operationId;
      selectedNames = activeFence.workers.map((w) => w.name);
      targetWorkers = selectedNames
        .map((name) => config.workers.find((worker) => worker.name === name)!)
        .filter(Boolean);
      if (
        targetWorkers.length !== selectedNames.length ||
        !identitiesMatch(targetWorkers, activeFence.workers)
      ) {
        return { ok: false, error: "team_mutation_busy" };
      }
      // A resumed attempt keeps the worker set it was persisted with; a release needs exactly one of them, before any effect.
      if (options.release && targetWorkers.length !== 1) {
        return { ok: false, error: "release_requires_one_worker" };
      }

      const markScaleDownFailed = async (reason: string): Promise<void> => {
        let configMarkError: string | undefined;
        let authorityVerified = false;
        let authorityCheckFailed = false;
        try {
          await withTeamInstanceLifecycleLock(
            leaderCwd,
            sanitized,
            async () => {
              const current = await readRevisionedTeamConfig(
                sanitized,
                leaderCwd,
              );
              if (
                !current ||
                current.config.active_scale_down?.operation_id !== operationId
              ) {
                authorityCheckFailed = true;
                return;
              }
              await assertScalingInstanceUnderLock(
                current.config,
                sanitized,
                leaderCwd,
                originalInstanceId,
              );
              const currentAttempt = current.config.active_scale_down;
              if (
                !currentAttempt?.instance_id ||
                currentAttempt.instance_id.toLowerCase() !==
                  originalInstanceId.toLowerCase() ||
                !identitiesMatch(
                  selectedNames
                    .map(
                      (name) =>
                        current.config.workers.find(
                          (worker) => worker.name === name,
                        )!,
                    )
                    .filter(Boolean),
                  currentAttempt.workers,
                )
              ) {
                authorityCheckFailed = true;
                return;
              }
              authorityVerified = true;
              const nextRevision = current.stateRevision + 1;
              if (
                !(await saveTeamConfigAtRevision(
                  {
                    ...current.config,
                    state_revision: nextRevision,
                    active_scale_down: {
                      ...current.config.active_scale_down,
                      phase: "failed",
                      failure_reason: reason,
                      state_revision: nextRevision,
                      updated_at: new Date().toISOString(),
                    },
                  },
                  current.stateRevision,
                  leaderCwd,
                ))
              )
                configMarkError = "config_mark_cas_failed";
            },
          );
        } catch (error) {
          authorityCheckFailed = true;
          configMarkError = scaleInstanceError(error);
        }
        // Never write failure evidence into a replacement state root after the
        // instance authority has disappeared or changed.
        if (
          !authorityVerified &&
          authorityCheckFailed &&
          configMarkError?.startsWith("team_instance_")
        )
          return;
        if (!authorityVerified && authorityCheckFailed && !configMarkError)
          return;
        const evidencePath = absPath(
          leaderCwd,
          TeamPaths.scalingRollbackFailure(sanitized, Date.now()),
        );
        await writeAtomic(
          evidencePath,
          JSON.stringify(
            {
              schema_version: 1,
              operation: "scale_down",
              operation_id: operationId,
              team_name: sanitized,
              instance_id: originalInstanceId,
              workers: selectedNames,
              reason,
              ...(configMarkError
                ? { config_mark_error: configMarkError }
                : {}),
              recorded_at: new Date().toISOString(),
            },
            null,
            2,
          ),
        );
      };

      // Set when a sleep began during the drain while this operation's drain fence was held.
      let effectsRefusedBySleep = false;
      // Clears this operation's drain fence before any effect has run; used only for a sleep refusal.
      const releaseScaleDownFence = async (): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
          const reservation = current?.config.active_scale_down;
          if (
            !current ||
            reservation?.operation_id !== operationId ||
            reservation.phase !== "draining" ||
            reservation.pid !== process.pid ||
            reservation.process_started_at !== currentProcessStartIdentity() ||
            !reservation.instance_id ||
            reservation.instance_id.toLowerCase() !== originalInstanceId.toLowerCase()
          )
            return false;
          try {
            await assertScalingInstanceUnderLock(current.config, sanitized, leaderCwd, originalInstanceId);
          } catch {
            return false;
          }
          return saveTeamConfigAtRevision(
            {
              ...current.config,
              state_revision: current.stateRevision + 1,
              active_scale_down: undefined,
            },
            current.stateRevision,
            leaderCwd,
            undefined,
            { release: { active_scale_down: true as const } },
          );
        }).catch(() => false);
      const reserveEffects = async (): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
          const reservation = current?.config.active_scale_down;
          if (
            current?.config.sleep &&
            reservation?.operation_id === operationId
          ) {
            effectsRefusedBySleep = true;
            return false;
          }
          if (
            !current ||
            reservation?.operation_id !== operationId ||
            current.config.active_recovery ||
            liveScaleUpFenceBlocks(current.config) ||
            reservation.phase !== "draining" ||
            reservation.pid !== process.pid ||
            reservation.process_started_at !== currentProcessStartIdentity() ||
            !identitiesMatch(
              selectedNames
                .map(
                  (name) =>
                    current.config.workers.find(
                      (worker) => worker.name === name,
                    )!,
                )
                .filter(Boolean),
              reservation.workers,
            )
          )
            return false;
          try {
            await assertScalingInstanceUnderLock(
              current.config,
              sanitized,
              leaderCwd,
              originalInstanceId,
            );
          } catch {
            return false;
          }
          if (
            !reservation.instance_id ||
            reservation.instance_id.toLowerCase() !==
              originalInstanceId.toLowerCase()
          )
            return false;
          const nextRevision = current.stateRevision + 1;
          const next = {
            ...current.config,
            state_revision: nextRevision,
            active_scale_down: {
              ...reservation,
              phase: "effects" as const,
              state_revision: nextRevision,
              updated_at: new Date().toISOString(),
            },
          };
          if (
            !(await saveTeamConfigAtRevision(
              next,
              current.stateRevision,
              leaderCwd,
            ))
          )
            return false;
          config = next;
          targetWorkers = selectedNames
            .map((name) => next.workers.find((worker) => worker.name === name)!)
            .filter(Boolean);
          return true;
        });
      const assertScaleDownEffectsAuthority = async (): Promise<boolean> =>
        withTeamInstanceLifecycleLock(leaderCwd, sanitized, async () => {
          const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
          const reservation = current?.config.active_scale_down;
          if (
            !current ||
            !reservation ||
            reservation.operation_id !== operationId ||
            reservation.phase !== "effects" ||
            reservation.pid !== process.pid ||
            reservation.process_started_at !== currentProcessStartIdentity()
          )
            return false;
          try {
            await assertScalingInstanceUnderLock(
              current.config,
              sanitized,
              leaderCwd,
              originalInstanceId,
            );
          } catch {
            return false;
          }
          return Boolean(
            reservation.instance_id &&
            reservation.instance_id.toLowerCase() ===
              originalInstanceId.toLowerCase() &&
            identitiesMatch(
              selectedNames
                .map(
                  (name) =>
                    current.config.workers.find(
                      (worker) => worker.name === name,
                    )!,
                )
                .filter(Boolean),
              reservation.workers,
            ),
          );
        }).catch(() => false);
      // A release takes a worker without a pane only when that worker is provably stopped: it has no drain, no pane close and no final
      // pane check. Any other worker without a pane fails the fence, as before.
      const stoppedWithoutPane = new Set(
        options.release
          ? targetWorkers.filter(workerStoppedWithoutPane).map((worker) => worker.name)
          : [],
      );
      const unaddressableWorkers = targetWorkers
        .filter((worker) => !workerHasPane(worker) && !stoppedWithoutPane.has(worker.name))
        .map((worker) => worker.name);
      if (unaddressableWorkers.length > 0) {
        const reason = `scale_down_worker_liveness_unknown:missing_pane_id:${unaddressableWorkers.join(",")}`;
        await markScaleDownFailed(reason);
        return { ok: false, error: reason };
      }
      const paneWorkers = targetWorkers.filter((worker) => !stoppedWithoutPane.has(worker.name));

      const removedNames: string[] = [];
      const keptWorktrees: ScaleDownKeptWorktree[] = [];

      // Opt-in tree kill (OMC_TEAM_KILL_PANE_TREE): the process tree of each live worker pane is read before the workers are asked to
      // drain. A worker that finishes during the drain wait exits, its pane root goes with it, and a descendant that left its process
      // group is then no longer below the pane's root: a read taken after the wait does not find it. Nothing is signalled before the
      // launch fence of phase 3 is held.
      // The trees of a worker read while its pane was live: the first before the drain request, the later ones during the drain wait (a
      // worker that is drained may go on with its work and start a descendant that leaves its process group), each one once.
      const earlyPaneTrees = new Map<
        string,
        { paneId: string; trees: PaneProcessTree[] }
      >();
      const captureUnsaved: string[] = [];
      // the launch attempts a capture was written for: the capture of a worker whose pane is alive is removed again when the scale down stops
      // before it terminates any provider; one of a worker whose pane is dead or cannot be read stays until its attempt is retired
      const capturedAttempts = new Map<string, Awaited<ReturnType<typeof loadWorkerLaunchAttempt>>>();
      const captureEarlyPaneTree = async (
        worker: (typeof targetWorkers)[number],
      ): Promise<void> => {
        try {
          const initialOwnership = configuredPaneOwnership(
            config,
            worker.pane_id!,
            worker.name,
          );
          if (
            !worker.pane_id!.startsWith("%") ||
            !initialOwnership ||
            (await getOwnedWorkerLiveness(initialOwnership)) === "dead"
          )
            return;
          const adopted = await adoptWorkerPaneOwnership(
            workerPaneOwnershipInput(config, worker.name, worker.pane_id!),
          );
          if (!adopted.ok || !adopted.ownership.tmuxServerIdentity) return;
          const tree = await readWorkerPaneProcessTree(adopted.ownership);
          if (!tree) return;
          const known = earlyPaneTrees.get(worker.name);
          const held =
            known?.paneId === adopted.ownership.paneId ? known.trees : [];
          const isNew = uniquePaneTrees([...held, tree]).length !== held.length;
          // a tree held and on disk is nothing to do; one that could not be written is written again at the next read
          if (!isNew && !captureUnsaved.includes(worker.name)) return;
          const trees = isNew ? [...held, tree] : held;
          if (isNew)
            earlyPaneTrees.set(worker.name, {
              paneId: adopted.ownership.paneId,
              trees,
            });
          // On disk before the drain request: a worker that finishes exits, and this is then the only copy of what it had started,
          // so a leader interrupted from here on must not lose it (the fence merges it into its own capture). A tree that cannot be
          // saved, for want of a launch attempt to save it with as much as for a failed write, counts as unsaved.
          const provider =
            worker.launch_descriptor?.provider ?? worker.worker_cli;
          const attempt =
            capturedAttempts.get(worker.name) ??
            (provider && worker.launch_attempt_id
              ? await loadWorkerLaunchAttempt({
                  cwd: leaderCwd,
                  teamName: sanitized,
                  workerName: worker.name,
                  instanceId: originalInstanceId,
                  paneId: worker.pane_id!,
                  provider,
                  attemptId: worker.launch_attempt_id,
                  runtimeCliPath: resolveRuntimeCliPath(),
                })
              : null);
          if (attempt) capturedAttempts.set(worker.name, attempt);
          const saved =
            !!attempt &&
            (await addToWorkerLaunchFencedCapture(
              attempt,
              trees.map(serializePaneTree),
            ).catch(() => false));
          const at = captureUnsaved.indexOf(worker.name);
          if (saved && at >= 0) captureUnsaved.splice(at, 1);
          else if (!saved && at < 0) captureUnsaved.push(worker.name);
        } catch {
          /* reading a tree must not hold up the scale down: the read before the launch fence is still taken */
        }
      };
      if (paneTreeKillEnabled())
        await Promise.all(paneWorkers.map(captureEarlyPaneTree));
      if (captureUnsaved.length > 0 && paneTreeCaptureRequired()) {
        // The tree of a worker that finishes during the drain is then in memory only; no drain request has gone out, so the scale down
        // fails as a retryable operation instead.
        const reason = `pane_tree_capture_unsaved:${captureUnsaved.join(",")}`;
        await markScaleDownFailed(reason);
        return { ok: false, error: reason };
      }
      // Not required by the switch: the trees stay in memory, and the scale down goes on with them.
      for (const name of captureUnsaved)
        console.warn(`[OMC] The process list of ${name} could not be saved; closing continues.`);

      // Phase 1: Set workers to 'draining' status. Worktree safety is checked
      // after the drain/kill boundary so active workers can finish and clean up
      // ordinary in-progress work before removal is attempted.
      for (const w of paneWorkers) {
        const drainingStatus: WorkerStatus = {
          state: "draining",
          reason: "scale_down requested by leader",
          updated_at: new Date().toISOString(),
        };
        const statusPath = absPath(
          leaderCwd,
          TeamPaths.workerStatus(sanitized, w.name),
        );
        await writeAtomic(statusPath, JSON.stringify(drainingStatus, null, 2));
      }

      // Phase 2: Wait for draining workers to finish or timeout
      if (!force) {
        const deadline = Date.now() + drainTimeoutMs;
        while (Date.now() < deadline) {
          // A worker that is drained goes on running until it reports done or its pane dies: what it starts meanwhile is read here.
          if (paneTreeKillEnabled())
            await Promise.all(paneWorkers.map(captureEarlyPaneTree));
          const allDrained = await Promise.all(
            paneWorkers.map(async (w) => {
              const status = await teamReadWorkerStatus(
                sanitized,
                w.name,
                leaderCwd,
              );
              const ownership = w.pane_id
                ? configuredPaneOwnership(config, w.pane_id, w.name)
                : null;
              const liveness = ownership
                ? await getOwnedWorkerLiveness(ownership)
                : "unknown";
              return (
                status.state === "idle" ||
                status.state === "done" ||
                liveness === "dead"
              );
            }),
          );
          if (allDrained.every(Boolean)) break;
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
      // A tree read during the drain wait that could not be written (and not at a later read either) is not a reason to stop: the drain
      // requests are out, and the trees are held here, signalled in phase 3 and written with the fence, which stops before it terminates
      // a provider when it cannot write them.
      if (!(await reserveEffects().catch(() => false))) {
        // a worker whose pane is gone (it finished during the drain), or whose liveness cannot be read, may have left its saved trees as the
        // only record of what it had started, and a retry of the scale down needs them: only the trees of workers whose pane is known to be
        // alive are removed
        for (const worker of targetWorkers) {
          const attempt = capturedAttempts.get(worker.name);
          if (!attempt) continue;
          const ownership = configuredPaneOwnership(config, worker.pane_id!, worker.name);
          if (!ownership || (await getOwnedWorkerLiveness(ownership).catch(() => "unknown")) !== "alive") continue;
          await discardWorkerLaunchFencedCapture(attempt).catch(() => undefined);
        }
        if (effectsRefusedBySleep) {
          // No effect has run yet, so the drain fence is released rather than kept as a failed attempt.
          const released = await releaseScaleDownFence().catch(() => false);
          return {
            ok: false,
            error: released ? "team_mutation_busy" : "scale_down_fence_release_failed",
          };
        }
        await markScaleDownFailed("scale_down_fence_lost_before_effects");
        return { ok: false, error: "team_mutation_busy" };
      }

      // Phase 3: Retire and terminate each exact provider before destructive pane cleanup.
      // A cmux surface never reports its own death: the death of its provider is proved by the launch record after the retirement.
      const providerDeathProven = new Set<string>();
      for (const worker of paneWorkers) {
        const paneId = worker.pane_id!;
        const provider =
          worker.launch_descriptor?.provider ?? worker.worker_cli;
        if (!provider || !worker.launch_attempt_id) {
          // A pane is not provider-death authority.  Missing or corrupt launch
          // receipts preserve the worker claim, pane, and worktree for a
          // retryable failed operation.
          const reason = `provider_cleanup_unverified:${worker.name}`;
          await markScaleDownFailed(reason);
          return { ok: false, error: reason };
        }
        const initialOwnership = configuredPaneOwnership(
          config,
          paneId,
          worker.name,
        );
        const initialPaneLiveness = initialOwnership
          ? await getOwnedWorkerLiveness(initialOwnership)
          : "unknown";
        let paneOwnership: WorkerPaneOwnership | null = null;
        // A dead Herdr agent does not prove its tab is closed (the agent
        // inventory lists live agents only), so its pane is adopted too. For a
        // dead agent a refused adoption is not a failure: the tab may be gone.
        const paneProvider = providerForTeamTarget(config.tmux_session, paneId);
        const herdrPane = paneProvider === "herdr";
        if (initialPaneLiveness !== "dead" || herdrPane) {
          const ownershipResult = await adoptWorkerPaneOwnership(
            workerPaneOwnershipInput(config, worker.name, paneId),
          );
          // A release of a cmux worker whose surface is no longer listed (an earlier attempt closed it, or it went away) is not refused
          // here: a surface that is not ours is never closed, and the provider's death is taken from its launch record after the retirement.
          const surfaceNotOwned =
            options.release === true &&
            paneProvider === "cmux" &&
            !ownershipResult.ok &&
            ownershipResult.reason === "pane_foreign";
          if (!ownershipResult.ok && initialPaneLiveness !== "dead" && !surfaceNotOwned) {
            const reason = `pane_cleanup_failed:${worker.name}:${ownershipResult.reason}`;
            await markScaleDownFailed(reason);
            return { ok: false, error: reason };
          }
          if (ownershipResult.ok) paneOwnership = ownershipResult.ownership;
        }
        // Opt-in tree kill: read once more before the provider is ended, for what the worker started after the read before the drain request.
        const earlyPaneTree = earlyPaneTrees.get(worker.name);
        const earlyTrees =
          earlyPaneTree?.paneId === paneId ? earlyPaneTree.trees : [];
        const earlyTree = earlyTrees[0] ?? null;
        const laterEarlyTrees = earlyTrees.slice(1);
        const paneTree = await readWorkerPaneProcessTree(paneOwnership);
        let attempt: Awaited<ReturnType<typeof loadWorkerLaunchAttempt>> = null;
        try {
          attempt = await loadWorkerLaunchAttempt({
            cwd: leaderCwd,
            teamName: sanitized,
            workerName: worker.name,
            instanceId: originalInstanceId,
            paneId,
            provider,
            attemptId: worker.launch_attempt_id,
            runtimeCliPath: resolveRuntimeCliPath(),
          });
        } catch {
          // Malformed/unreadable receipts are not cleanup authority.
        }
        if (!attempt) {
          const reason = `provider_cleanup_unverified:${worker.name}`;
          await markScaleDownFailed(reason);
          return { ok: false, error: reason };
        }
        let paneCleanupError: string | null = null;
        let cleaned = false;
        // The read at the fence (see retireAndCleanupCurrentWorkerLaunchAttempt): the last one, right before the provider is terminated, for
        // a descendant the worker started after the read above (while the lock of the launch attempt was awaited, say).
        let fencedTrees: PaneProcessTree[] = [];
        try {
          cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
            attempt,
            "scale_down",
            async () => {
              const results: PaneTreeTermination[] = [];
              try {
                // The trees read before the drain request, before the fence and at it, first: the pane may be gone by now, and the
                // descendants they name still run.
                if (earlyTree) results.push(await terminatePaneProcessTree(earlyTree));
                for (const tree of laterEarlyTrees) results.push(await terminatePaneProcessTree(tree));
                if (paneTree) results.push(await terminatePaneProcessTree(paneTree));
                for (const tree of fencedTrees) results.push(await terminatePaneProcessTree(tree));
                // Verify pane-workspace membership independently of agent liveness.
                // Even if the agent dies before cleanup, we must verify the pane
                // is actually removed from the provider target.
                let lastLiveness: "alive" | "dead" | "unknown" = paneOwnership
                  ? await getOwnedWorkerLiveness(paneOwnership)
                  : initialPaneLiveness;
                // For Herdr, agent death (liveness=dead) does not prove pane removal;
                // we must call killOwnedWorkerPane to actually close the pane.
                // For tmux, dead panes are safe to skip unless we need membership proof.
                if (lastLiveness === "dead" && paneOwnership?.provider !== "herdr") return paneTreesEnded(results);
                if (!paneOwnership) {
                  // Can't get ownership; try to verify workspace membership directly
                  const stillBelongs = await workerPaneBelongsToOwnedProviderTarget({
                    provider: providerForTeamTarget(config.tmux_session, paneId),
                    providerTarget: config.tmux_session,
                    paneId,
                    ...(config.tmux_server_identity
                      ? { tmuxServerIdentity: config.tmux_server_identity }
                      : {}),
                  });
                  // If pane doesn't belong to workspace, cleanup succeeded
                  return !stillBelongs && paneTreesEnded(results);
                }
                // Ownership exists; attempt to kill the pane
                for (
                  let cleanupAttempt = 0;
                  cleanupAttempt < 2;
                  cleanupAttempt++
                ) {
                  const killed = await killOwnedWorkerPane(paneOwnership);
                  if (killed) results.push(killed);
                  lastLiveness = await getOwnedWorkerLiveness(paneOwnership);
                  if (lastLiveness === "dead") return paneTreesEnded(results);
                  // A closed cmux surface reads as unknown, never dead: a release returns here and takes the provider's death from the launch
                  // record after the retirement (below). The surface is not closed a second time.
                  if (options.release && paneOwnership.provider === "cmux" && lastLiveness === "unknown") return paneTreesEnded(results);
                }
                paneCleanupError =
                  lastLiveness === "alive"
                    ? "pane_still_alive"
                    : "pane_liveness_unknown";
                return false;
              } catch (error) {
                paneCleanupError =
                  error instanceof Error ? error.message : String(error);
                return false;
              } finally {
                warnPaneTreeSurvivors(worker.name, results);
              }
            },
            async (persisted) => {
              // a worker that exited during the drain leaves no pane to read here: the earlier reads are persisted with this one, so a retry has them
              const read = await readFencedWorkerPaneTree(paneOwnership, persisted, [...earlyTrees, paneTree]);
              fencedTrees = read.trees;
              return read.record;
            },
          );
        } catch {
          cleaned = false;
        }
        if (!cleaned) {
          const reason = paneCleanupError
            ? `pane_cleanup_failed:${worker.name}:${paneCleanupError}`
            : `provider_cleanup_unverified:${worker.name}`;
          await markScaleDownFailed(reason);
          return { ok: false, error: reason };
        }
        // The provider's death is proved after the retirement, as the sleep proves it: a cmux pane whose launch record does not prove it fails
        // the release with the same reason an unknown pane gave before.
        if (options.release && paneProvider === "cmux") {
          if ((await observeWorkerLaunchProvider(attempt)) !== "dead") {
            const reason = `pane_cleanup_failed:${worker.name}:pane_liveness_unknown`;
            await markScaleDownFailed(reason);
            return { ok: false, error: reason };
          }
          providerDeathProven.add(worker.name);
        }
      }

      if (!(await assertScaleDownEffectsAuthority())) {
        await markScaleDownFailed(
          "scale_down_instance_authority_lost_before_worktree_cleanup",
        );
        // The providers were retired above, so a release must not report that nothing was stopped.
        return { ok: false, error: options.release ? "release_interrupted_after_stop" : "team_mutation_busy" };
      }
      const liveness = await Promise.all(
        paneWorkers.map(async (w) => {
          const ownership = w.pane_id
            ? configuredPaneOwnership(config, w.pane_id, w.name)
            : null;
          return [
            w.name,
            providerDeathProven.has(w.name)
              ? "dead"
              : ownership
                ? await getOwnedWorkerLiveness(ownership)
                : "unknown",
          ] as const;
        }),
      );
      const aliveNames = liveness
        .filter(([, state]) => state === "alive")
        .map(([name]) => name);
      if (aliveNames.length > 0) {
        const error = `Refusing to remove worker state while pane(s) are still alive: ${aliveNames.join(", ")}`;
        await markScaleDownFailed(error);
        return { ok: false, error };
      }
      const unknownNames = liveness
        .filter(([, state]) => state === "unknown")
        .map(([name]) => name);
      if (unknownNames.length > 0) {
        const error = `Refusing to remove worker state while pane liveness is unknown: ${unknownNames.join(", ")}`;
        await markScaleDownFailed(error);
        return { ok: false, error };
      }

      // Container names are keyed on the team's leader_cwd, as at team start and scale-up.
      const workCwd = config.leader_cwd ?? leaderCwd;
      // A remote worker's copy on its host is finalized before any local copy goes. All remote workers are finalized first, so a host
      // that does not confirm leaves every worker of the scale down in the config and no local copy removed.
      for (const w of targetWorkers) {
        if (!w.remote) continue;
        const remote = w.remote;
        let finalized: RemoteFinalizeResult;
        try {
          finalized = await finalizeRemoteWorker(w, { teamName: sanitized, cwd: leaderCwd });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const unknownToHost = err instanceof RemoteError && err.code === "worker_unknown_to_host";
          if (unknownToHost && force) {
            process.stderr.write(`${w.name} @${remote.host}: ${message} The worker is released without checking that copy.\n`);
            continue;
          }
          const detail = message.replace(/^worker_remote_cleanup_failed:?\s*/, "");
          const advice = unknownToHost ? " Add --force to release the worker without checking that copy." : "";
          const reason = `worker_remote_cleanup_failed:${w.name}: ${detail}${advice}`;
          await markScaleDownFailed(reason);
          return { ok: false, error: reason };
        }
        for (const warning of finalized.warnings) {
          process.stderr.write(`${w.name} @${remote.host}: ${warning}\n`);
        }
        if (finalized.outcome === "kept") {
          process.stderr.write(keptCopyNotice(remote.host, finalized.path, finalized.reason));
        }
      }
      for (const w of targetWorkers) {
        if (w.launch_descriptor && isContainerLaunch(w.launch_descriptor, sanitized, w.name, workCwd)) {
          try {
            removeWorkerContainer(w.launch_descriptor, sanitized, w.name, workCwd);
          } catch (err) {
            const reason = `Failed to remove container for ${w.name}: ${err instanceof Error ? err.message : String(err)}`;
            await markScaleDownFailed(reason);
            return { ok: false, error: reason };
          }
        }
        if (w.worktree_path) {
          const worktreePath = w.worktree_path;
          try {
            if (w.worktree_created) {
              removeWorkerWorktree(sanitized, w.name, leaderCwd);
            } else {
              prepareWorkerWorktreeForRemoval(
                sanitized,
                w.name,
                leaderCwd,
                worktreePath,
              );
            }
          } catch (err) {
            const refusal = options.release ? keptWorktreeRefusal(err) : undefined;
            if (refusal === undefined) {
              const reason = `Failed to remove worktree for ${w.name}: ${err instanceof Error ? err.message : String(err)}`;
              await markScaleDownFailed(reason);
              return { ok: false, error: reason };
            }
            keptWorktrees.push({
              worker: w.name,
              path: worktreePath,
              ...(w.worktree_branch ? { branch: w.worktree_branch } : {}),
              reason: refusal,
            });
          }
        }
        removedNames.push(w.name);
      }

      // A release hands the worker's tasks back to the queue and writes the record of the release before the config drops the worker.
      let releaseOutcome: { returnedTaskIds: string[]; releaseRecordPath: string } | undefined;
      if (options.release) {
        const released = targetWorkers[0]!;
        let returnedTaskIds: string[];
        try {
          returnedTaskIds = await teamReturnTasksOfReleasedWorker(sanitized, released.name, leaderCwd);
        } catch (error) {
          const taskId = error instanceof Error && "taskId" in error ? String(error.taskId) : "unknown";
          const reason = `task_release_failed:${taskId}`;
          await markScaleDownFailed(reason);
          const returned = returnedTaskIdsOf(error);
          return { ok: false, error: reason, ...(returned ? { returnedTaskIds: returned } : {}) };
        }
        const keptWorktree = keptWorktrees.find((kept) => kept.worker === released.name);
        let releaseRecordPath: string;
        try {
          releaseRecordPath = absPath(leaderCwd, TeamPaths.releaseRecord(sanitized, released.name, operationId));
          await writeAtomic(releaseRecordPath, JSON.stringify({
            schema_version: 1,
            worker: released.name,
            released_at: new Date().toISOString(),
            provider: released.launch_descriptor?.provider ?? released.worker_cli ?? null,
            worktree_path: released.worktree_path ?? null,
            worktree_branch: released.worktree_branch ?? null,
            worktree_kept_reason: keptWorktree?.reason ?? null,
            returned_task_ids: returnedTaskIds,
          }, null, 2));
        } catch {
          const reason = `release_record_failed:${released.name}`;
          await markScaleDownFailed(reason);
          return { ok: false, error: reason };
        }
        releaseOutcome = { returnedTaskIds, releaseRecordPath };
      }

      // Phase 5: Update config and release the durable scale-down reservation.
      const removedSet = new Set(removedNames);
      const committed = await withTeamInstanceLifecycleLock(
        leaderCwd,
        sanitized,
        async () => {
          const current = await readRevisionedTeamConfig(sanitized, leaderCwd);
          const reservation = current?.config.active_scale_down;
          if (
            !current ||
            !reservation ||
            reservation.operation_id !== operationId ||
            reservation.phase !== "effects" ||
            reservation.pid !== process.pid ||
            reservation.process_started_at !== currentProcessStartIdentity() ||
            current.config.active_recovery ||
            liveScaleUpFenceBlocks(current.config)
          )
            return false;
          try {
            await assertScalingInstanceUnderLock(
              current.config,
              sanitized,
              leaderCwd,
              originalInstanceId,
            );
          } catch {
            return false;
          }
          if (
            !reservation.instance_id ||
            reservation.instance_id.toLowerCase() !==
              originalInstanceId.toLowerCase() ||
            !identitiesMatch(
              selectedNames
                .map(
                  (name) =>
                    current.config.workers.find(
                      (worker) => worker.name === name,
                    )!,
                )
                .filter(Boolean),
              reservation.workers,
            )
          )
            return false;
          const workers = current.config.workers.filter(
            (worker) => !removedSet.has(worker.name),
          );
          const nextRevision = current.stateRevision + 1;
          const next = {
            ...current.config,
            workers,
            worker_count: workers.length,
            active_scale_down: undefined,
            state_revision: nextRevision,
          };
          if (
            !(await saveTeamConfigAtRevision(
              next,
              current.stateRevision,
              leaderCwd,
              undefined,
              {
                release: { active_scale_down: true },
              },
            ))
          )
            return false;
          // The removed workers keep their branch for the team history. A failed record is reported
          // and never stops the scale-down.
          for (const worker of current.config.workers) {
            if (!removedSet.has(worker.name)) continue;
            try {
              recordRetiredWorker(sanitized, leaderCwd, worker);
            } catch (err) {
              process.stderr.write(
                `[team/scaling] retired worker not recorded: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            }
          }
          config = next;
          return true;
        },
      ).catch(() => false);
      if (!committed) {
        await markScaleDownFailed(
          "scale_down_config_commit_failed_after_effects",
        );
        return {
          ok: false,
          error: "scale_down_config_commit_failed_after_effects",
        };
      }

      // The config already dropped the workers: an event that cannot be written is reported, not returned as a failed release.
      try {
        await teamAppendEvent(
          sanitized,
          {
            type: "team_leader_nudge",
            worker: "leader-fixed",
            reason: `scale_down: removed ${removedNames.length} worker(s) [${removedNames.join(", ")}], new count=${config.worker_count}`,
          },
          leaderCwd,
        );
      } catch (err) {
        process.stderr.write(
          `[team/scaling] scale-down event not recorded: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      return {
        ok: true,
        removedWorkers: removedNames,
        newWorkerCount: config.worker_count,
        ...(releaseOutcome ? { ...releaseOutcome, keptWorktrees } : {}),
      };
    },
  );
  } finally {
    restoreDescendantMarker();
  }
  });
}

/**
 * Public scale facade; the owned algorithm applies the recovery exclusion under its existing lock.
 *
 * @deprecated No replacement; removal in the next major.
 */
export async function scaleUp(
  teamName: string,
  count: number,
  agentType: string,
  tasks: Array<{
    subject: string;
    description: string;
    owner?: string;
    blocked_by?: string[];
    role?: string;
  }>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ScaleUpResult | ScaleError> {
  return scaleUpOwned(teamName, count, agentType, tasks, cwd, env);
}

/**
 * Public scale-down facade; force and drain behavior are delegated unchanged.
 */
export function scaleDown(
  teamName: string,
  cwd: string,
  options: ScaleDownOptions & { release: true },
  env?: NodeJS.ProcessEnv,
): Promise<ScaleReleaseResult | ScaleError>;
export function scaleDown(
  teamName: string,
  cwd: string,
  options?: ScaleDownOptions,
  env?: NodeJS.ProcessEnv,
): Promise<ScaleDownResult | ScaleError>;
export async function scaleDown(
  teamName: string,
  cwd: string,
  options: ScaleDownOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ScaleDownResult | ScaleError> {
  return scaleDownOwned(teamName, cwd, options, env);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

export function resolveWorkerReadyTimeoutMs(env: NodeJS.ProcessEnv): number {
  const parsed = parseReadyTimeoutMs(env);
  if (parsed !== undefined && parsed >= 5_000) return parsed;
  return 45_000;
}
