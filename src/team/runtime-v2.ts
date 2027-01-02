/**
 * Event-driven team runtime v2 — replaces the polling watchdog from runtime.ts.
 *
 * Runtime selection:
 * - Default: v2 enabled
 * - Native CLI jobs reject the legacy opt-out before startup effects.
 * NO done.json polling. Completion is detected via:
 * - CLI API lifecycle transitions (claim-task, transition-task-status)
 * - Event-driven monitor snapshots
 * - Worker heartbeat/status files
 *
 * Preserves: sentinel gate, circuit breaker, failure sidecars.
 * Removes: done.json watchdog loop, sleep-based polling.
 *
 * Architecture mirrors runtime.ts: startTeam, monitorTeam, shutdownTeam,
 * assignTask, resumeTeam as discrete operations driven by the caller.
 */

import { dirname, isAbsolute, join, resolve } from "path";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, statSync } from "fs";
import { execFileSync, spawn } from "child_process";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "fs/promises";
import { performance } from "perf_hooks";
import { atomicWriteJson } from "./fs-utils.js";
import { removeHarnessMergeAttributes } from "./merge-coordinator.js";
import {
  parseRecoveryGateRefusalTerminal,
  parseRecoveryPaneRollbackEvidence,
  parseRecoveryPaneSplit,
} from "./runtime-record-schemas.generated.js";
import {
  TeamPaths,
  absPath,
  canonicalTeamOmcRoot,
  canonicalTeamStatePath,
  teamStateRoot,
  canonicalTeamCwd,
  teamOmcRoot,
  teamWorkspaceHash,
} from "./state-paths.js";
import {
  findWorkspaceRoot,
  getGitTopLevel,
  getOmcRoot,
  readWorkspaceMarkerConfig,
  validateSessionId,
} from "../lib/worktree-paths.js";
import { resolveWorkspaceRepos, type WorkspaceRepo } from "../lib/workspace-copies.js";
import { replanStateAnchor } from "../features/replan-hints/config.js";
import { resolveHostBashSessionId } from "../lib/session-id.js";
import { allocateTasksToWorkers } from "./allocation-policy.js";
import {
  isTeamRoutingEnabled,
  loadTeamRoutingState,
  workerProfile,
  type TeamRoutingState,
} from "./routing-state.js";
import {
  trackRecordKey,
  trustLevelFor,
  workerRoleOf,
  type TrustLevel,
} from "./track-record.js";
import type {
  TaskAllocationInput,
  WorkerAllocationInput,
} from "./allocation-policy.js";
import {
  readTeamConfig,
  readWorkerStatus,
  readWorkerHeartbeat,
  writeShutdownRequest,
  readShutdownAck,
  writeWorkerInbox,
  saveTeamConfig,
  commitInitialTeamConfigUnderLock,
  readRevisionedTeamConfig,
  saveTeamConfigAtRevision,
  migrateTeamConfigRevision,
  withTeamConfigMutationLock,
  readTeamManifest,
} from "./monitor.js";
import { appendTeamEvent, emitMonitorDerivedEvents } from "./events.js";
import {
  DEFAULT_TEAM_GOVERNANCE,
  DEFAULT_TEAM_TRANSPORT_POLICY,
  getConfigGovernance,
} from "./governance.js";
import { inferPhase, toPhaseableTaskMetadata } from "./phase-controller.js";
import { computeTurnProgress } from "./turn-progress.js";
import type {
  TeamConfig,
  TeamManifestV2,
  TeamInstanceBinding,
  TeamInstanceDisposalAuthorization,
  TeamInstanceId,
  TeamInstanceReservation,
  TeamMonitorSnapshotState,
  TmuxServerIdentity,
  TeamTask,
  TeamTaskDelegationPlan,
  TeamTaskV2,
  WorkerInfo,
  WorkerLaunchDescriptor,
  WorkerTransport,
  TaskRecoveryRequeueSidecar,
  WorkerStatus,
  WorkerHeartbeat,
} from "./types.js";
import {
  ABSOLUTE_MAX_WORKERS,
  isValidTeamInstanceId,
  isValidTmuxServerIdentity,
} from "./types.js";
import type { TeamPhase } from "./phase-controller.js";
import { sanitizeTeamName, validateTeamName } from "./team-name.js";
import { TASK_ID_SAFE_PATTERN, WORKER_NAME_SAFE_PATTERN } from "./contracts.js";
import { externalWorkerPushGuardEnv, removeTeamStateTree } from "./external-push-guard.js";
import { accountPassthrough, accountToken, readGithubAccount } from "../../scripts/lib/github-account.mjs";
import type { CliAgentType, WorkerLaunchConfig } from "./model-contract.js";
import { ACP_WORKER_START_TIMEOUT_MS, type AcpWorkerProvider } from "./acp-worker.js";
import { isBuiltinAgentType, type BuiltinAgentType } from "./providers.js";
import { registerCustomProviders } from "./custom-providers.js";
import {
  buildAcpWorkerLaunchDescriptor,
  buildValidatedWorkerLaunchDescriptor,
  validateWorkerLaunchDescriptor,
  getWorkerEnv as getModelWorkerEnv,
  readGuardDecision,
  withPrFlowEnv,
  getPromptModeArgs,
  recordableLaunchEnv,
  removeWorkerContainer,
  hostLaunchBinary,
  resolveCliBinaryPath,
  resolveContainerRuntimeBinary,
  resolveDefaultWorkerModel,
  resolveExternalModelsDefaults,
  assertSandboxAllowsWorktreeFlow,
} from "./model-contract.js";
import {
  containerForwardedEnv,
  containerNameFor,
  containerRunEnvNames,
  containerRuntimeOfDescriptor,
  isContainerLaunch,
  resolveExecutionBackend,
} from "./container-launch.js";
import { isReadOnlyTeamWorker, parseWorkerPermissionSwitch } from "./worker-permissions.js";
import { refreshTeamAgentLink } from "./ssh-agent.js";
import { stableAgentPath } from "../../scripts/lib/ssh-agent-link.mjs";
import { parseTeamAcpSwitch, resolveWorkerTransport, usesPromptMode } from "./worker-transport.js";
import {
  locateTranscript,
  readWorkerConversation,
  resolveWorkerConversation,
  withConversationResume,
  type WorkerConversation,
} from "./worker-conversation.js";
import {
  assertHostRecordedLaunch,
  forgetContainerLaunches,
} from "./container-launch-record.js";
import { resolvePreflightBinaryPath } from "./cli-detection.js";
import {
  assertNoPreflightProblems,
  localFindings,
  preflightEnabled,
  preflightInput,
  preflightWorkers,
} from "./start-preflight.js";
import {
  assertWorkerBinaryAttested,
  attestWorkerBinary,
  isWorkerBinaryAttestEnabled,
  type WorkerBinaryAttestation,
} from "./binary-attestation.js";
import {
  createTeamSession,
  spawnOwnedWorkerInPane,
  deliverStartupInbox,
  waitForStartupPaneReady,
  probeStartupPaneActivity,
  startupProviderExited,
  retryStartupInboxSubmit,
  proveWorkerPaneOwnership,
  adoptWorkerPaneOwnership,
  getOwnedWorkerLiveness,
  captureOwnedTeamPane,
  workerPaneBelongsToOwnedProviderTarget,
  observeTmuxServerIdentity,
  killOwnedWorkerPane,
  capturePaneProcessTree,
  terminatePaneProcessTree,
  verifyTeamTargetOwnership,
  observeTeamSessionTargetPresence,
  redactBoundedDiagnostic,
  killTeamSession,
  applyMainVerticalLayout,
  splitTeamWorkerPaneWithEvidence,
  type StartupPaneContext,
  type StartupPaneActivity,
  type StartupInboxResubmitOutcome,
  type WorkerPaneConfig,
  type WorkerPaneLiveness,
  type WorkerPaneOwnership,
  type PaneProcessTree,
  type WorkerPaneSplitEvidence,
  type TeamSessionMode,
  TeamSessionCreationError,
  isHerdrSessionTarget,
  providerForTeamTarget,
  type PaneTreeTermination,
  type TeamPaneProvider,
  warnPaneTreeSurvivors,
} from "./tmux-session.js";
import {
  capturePaneProcessTreeOfWorkerPane,
  readFencedPaneTree,
  revivePaneTrees,
  serializePaneTree,
  uniquePaneTrees,
} from "./pane-tree-read.js";
import { paneTreeCaptureRequired, paneTreeKillEnabled } from "./pane-tree-switch.js";
import { resolveStartupReadyTimeoutMs } from "./ready-timeout.js";
import { herdrWorkspaceIdFromSessionTarget, herdrCloseWorkspace } from "./herdr-session.js";
import {
  classifyPane,
  observePane,
  paneActivityText,
  paneHasChoiceDialog,
  startupActivitySignal,
  type PaneState,
} from "./pane-readiness.js";
import {
  readProviderState,
  reconcileWithPane,
  type ProviderStateRecord,
} from "./provider-state.js";
import {
  composeInitialInbox,
  ensureWorkerStateDir,
  packagesNeedInstallNote,
  workerMemoryText,
  writeWorkerOverlay,
  generateTriggerMessage,
  generatePromptModeStartupPrompt,
  renderRecoveryContinuationInstruction,
  renderCursorWorkerGuidance,
  renderTeamApiJsonCommand,
  renderTeamApiTextCommand,
  renderWorkerMessageProtocol,
  renderWorkerExitContract,
  shellWord,
} from "./worker-bootstrap.js";
import { queueInboxInstruction } from "./mcp-comm.js";
import {
  cleanupTeamWorktrees,
  getBranchName,
  workerWorktreeBaseCommit,
  inspectTeamWorktreeCleanupSafety,
  ensureWorkerWorktree,
  ensureWorkerWorkspaceCopies,
  installWorktreeRootAgents,
  normalizeTeamWorktreeMode,
  type TeamWorktreeMode,
  resolveLeaderBranch,
  isStackBaseEnabled,
} from "./git-worktree.js";
export { resolveLeaderBranch } from "./git-worktree.js";
import { formatOmcCliInvocation } from "../utils/omc-cli-rendering.js";
import { createSwallowedErrorLogger } from "../lib/swallowed-error.js";
import type {
  CanonicalTeamRole,
  CliHome,
  PluginConfig,
  RoleAssignment,
  TeamRoleAssignmentSpec,
} from "../shared/types.js";
import { CANONICAL_TEAM_ROLES } from "../shared/types.js";
import { loadConfig, registerTeamCustomProviders } from "../config/loader.js";
import { BUILTIN_TIER_MODEL_DEFAULTS } from "../config/models.js";
import {
  buildResolvedRoutingSnapshot,
  getRoleRoutingSpec,
  cliHomeEnv,
} from "./stage-router.js";
import { routeTaskToRole } from "./role-router.js";
import { normalizeDelegationRole } from "../features/delegation-routing/types.js";
import { normalizeToCcAlias } from "../features/delegation-enforcer.js";
import {
  CONTRACT_ROLES,
  cliWorkerOutputFilePath,
  isCliWorkerOutputFilePath,
  parseCliWorkerVerdict,
  prFlowPublishBase,
  renderCliWorkerOutputContract,
  shouldInjectContract,
  type CliWorkerOutputPayload,
} from "./cli-worker-contract.js";
import {
  startMergeOrchestrator,
  recoverFromRestart,
  type OrchestratorHandle,
} from "./merge-orchestrator.js";
import {
  ensureLeaderInbox,
  extendLeaderBootstrapPrompt,
  appendToLeaderInbox,
} from "./leader-inbox.js";
import { isRuntimeV2Enabled } from "./runtime-flags.js";
import {
  installCommitCadence,
  startFallbackPoller,
  uninstallCommitCadence,
  type FallbackPollerHandle,
  type WorkerCadenceContext,
} from "./worker-commit-cadence.js";
import { createHash, randomUUID } from "node:crypto";
import {
  isMatchingRecoveryFinal,
  isSafeRecoveryRequestId,
  readRecoveryFinalState,
  readRecoveryOutcome,
  readRecoveryRequestReservation,
  readRecoveryResult,
  writeRecoveryFinal,
  type RecoveryDurableOutcome,
} from "./recovery-request-store.js";

import {
  parseRecoveryIntent,
  resolveRuntimeCliPath,
  teamRecoveryState,
  type RecoveryOwnerBootstrap,
  type RecoverDeadWorkerOwnerInput,
} from "./runtime-owner-client.js";
import { scaleFenceBlocksTeamMutations, scaleUpFenceBlocks } from "./scaling.js";
import {
  runRecoverySaga,
  type RecoverySagaDependencies,
  type RecoverySagaInput,
} from "./recovery-saga.js";
import {
  readTaskRecoveryCheckpoint,
  selectTaskRecoveryCheckpoint,
  taskRecoveryClaimTokenHash,
} from "./task-recovery-checkpoint.js";
import { withProcessIdentityFileLock } from "./process-identity-lock.js";
import { registerLocalTeam, unregisterLocalTeam } from "./local-teams.js";
import { admitHostLoadForStart } from "../lib/host-load-gate.js";
import { loadSshHosts, type SshHost } from "../lib/ssh-hosts.js";
import { isOffRecordEgress } from "../../scripts/lib/off-record-gate.mjs";
import {
  claimRefusedForPlanApproval,
  completionMetadataFor,
  teamAdoptRecoveryReservations,
  teamListTasks,
  teamMarkTaskCompleted,
  teamReadConfig,
  teamReadMonitorSnapshot,
  teamReadTask,
  teamReleaseRecoveryReservation,
  teamRequeueRecoveredTask,
  teamStackBaseRefusal,
  recordTeamTrackRecordOutcome,
  teamTransitionTaskStatus,
  teamWriteMonitorSnapshot,
  normalizeTaskRecord,
  withTaskClaimLock,
  teamRebindRemoteClaims,
  writeAtomic,
} from "./team-ops.js";
import {
  computeTaskReadiness,
  createTaskRecord,
  requiresDelegationComplianceEvidence,
  validateTaskDependencies,
} from "./state/tasks.js";
import {
  isTaskBlockedAfterFailures,
  readTaskFailureRecord,
  recordTaskFailure,
  renderPreviousFailures,
  resolveTaskFailureLimit,
} from "./state/task-failures.js";
import { notifyTaskBlocked } from "./task-failure-notice.js";

function workerInstructionStateRoot(
  cwd: string,
  teamName: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32"
    ? teamStateRoot(cwd, teamName)
    : "$OMC_TEAM_STATE_ROOT";
}

export function buildStartupInboxTrigger(
  cwd: string,
  teamName: string,
  workerName: string,
  attemptId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const suffix = ` [launch:${attemptId.slice(0, 12)}]`;
  const message =
    generateTriggerMessage(
      teamName,
      workerName,
      workerInstructionStateRoot(cwd, teamName, platform),
    ) + suffix;
  if (platform !== "win32" || message.length <= 200) return message;
  // Both initial and recovery launches explicitly supply this environment variable.
  // Name it in prose so the instruction works with PowerShell, cmd, and Bash.
  return `Read workers/${workerName}/inbox.md under the OMC_TEAM_STATE_ROOT environment variable; execute now, report concrete progress.${suffix}`;
}
import {
  checkOwnerFence,
  currentProcessStartIdentity,
  isProcessIdentityDead,
  publishOwnerEpoch,
  readLatestOwnerEpoch,
  requireOwnerFence,
  requireOwnerProcessIdentity,
  type OwnerEpochRecord,
  type OwnerFence,
} from "./team-owner-epoch.js";
import type {
  RecoverDeadWorkerV2Error,
  RecoverDeadWorkerV2Failure,
  RecoverDeadWorkerV2Result,
  TaskRecoveryAdoptionResult,
} from "./types.js";
import { readProviderExitError } from "./provider-exit-errors.js";
import {
  waitForRecoveryGateRecord,
  type RecoveryActivationGate,
} from "./worker-activation-gate.js";
import {
  addToWorkerLaunchFencedCapture,
  discardWorkerLaunchFencedCapture,
  isWorkerLaunchAttemptCurrent,
  isWorkerLaunchAttemptAccepted,
  isWorkerLaunchRetirementPending,
  isValidCurrentWorkerLaunchRecord,
  loadCurrentWorkerLaunchAttempt,
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  withWorkerLaunchAttemptFence,
  WORKER_LAUNCH_RECORD_UNREADABLE,
  type WorkerLaunchAttempt,
  parseEnvPassthrough,
  workerReceivesEnvName,
} from "./worker-launch-ack.js";
import { getWorkerProviderLiveness } from "./worker-provider-liveness.js";
import {
  readWorkerProviderError,
  type WorkerProviderError,
} from "./worker-provider-error.js";
import { readCodexWorkerLimit, type CodexUsageLimit } from "./codex-usage-limit.js";
import { adoptionLeaseMs, readRemoteLink, remoteLinkFileExists, writeRemoteLink, type RemoteLinkRecord } from "./remote-link.js";
import {
  buildRemoteLaunchDescriptor,
  finalizeRemoteWorker,
  isRemoteLaunch,
  readRemoteSpec,
  remotePanelConfigEnv,
  remoteSpecPath,
  verdictReasons,
  writeRemoteSpec,
  type RemoteFinalizeResult,
} from "./remote-launch.js";
import { RemoteError } from "../../scripts/lib/remote-runs.mjs";
import { fetchRemoteBranch } from "./remote-branch.js";
import { keptCopyNotice } from "./remote-protocol.js";
import { HOST_JSON_MAX_BYTES } from "./remote-sync-wire.js";
import { transfer, type TransferReply } from "./remote-transfer.js";
import {
  prepareRemoteWorker,
  probeRemoteWorkers,
  type RemoteWorkerPrepareSpec,
  type RemoteWorkerProbe,
  type RemoteWorkerTarget,
} from "./remote-prepare.js";
import { remoteWorkerId, type RemoteLaunchSpec } from "./remote-protocol.js";
import { isProcessIdentityLive } from "../platform/process-utils.js";
import {
  activateTeamInstanceUnderLock,
  assertTeamInstanceUnderLock,
  buildTeamInstancePendingConfig,
  createTeamInstanceBinding,
  disposeTeamInstanceUnderLock,
  releaseFailedStartupReservationUnderLock,
  reserveTeamInstanceUnderLock,
  retryTeamInstanceDisposal,
  TeamInstanceError,
  withTeamInstanceLifecycleLock,
} from "./team-instance.js";
import { hostBootNow, isTeamFromEarlierBoot } from "./host-boot.js";
import { currentLeaderProcess } from "./team-leader.js";
import {
  teamHistoryEnabled,
  writeTeamHistory,
  type TeamClosedBy,
} from "./team-history.js";

export interface RecoverDeadWorkerV2Options {
  workerName: string;
  requestId?: string;
  /** Persistent callers provide the original team incarnation. */
  instanceId?: TeamInstanceId;
  timeoutMs?: number;
  /** Re-open the worker's provider conversation when it was recorded; absent means a fresh start. */
  resumeConversation?: boolean;
  /** Lend this process's environment for the worker's missing launch variables (names are recorded, never values). */
  callerEnvironment?: true;
}

export interface RuntimeOwnerRecoveryClient {
  requestRuntimeOwnerRecovery(input: {
    requestId: string;
    cwd: string;
    teamName: string;
    workerName: string;
    instanceId: TeamInstanceId;
    timeoutMs?: number;
    resumeConversation?: boolean;
    callerEnvironment?: true;
  }): Promise<RecoverDeadWorkerV2Result>;
}

let runtimeOwnerRecoveryClient: RuntimeOwnerRecoveryClient | undefined;

/** Runtime integration point; production may bind its owner client after startup. */
export function setRuntimeOwnerRecoveryClient(
  client: RuntimeOwnerRecoveryClient | undefined,
): void {
  runtimeOwnerRecoveryClient = client;
}

function hasRequiredRecoveryPaneIdentities(
  result: RecoverDeadWorkerV2Result,
): boolean {
  if (result.outcome !== "recovered" && result.outcome !== "already_running")
    return true;
  return (
    Boolean(result.newPaneId.trim()) &&
    (result.outcome !== "recovered" || Boolean(result.oldPaneId?.trim()))
  );
}

/** Queue recovery with the runtime owner; this process never runs the owner saga. */
export async function recoverDeadWorkerV2(
  teamName: string,
  cwd: string,
  {
    workerName,
    requestId = randomUUID(),
    instanceId: expectedInstanceId,
    timeoutMs = 180_000,
    resumeConversation,
    callerEnvironment,
  }: RecoverDeadWorkerV2Options,
): Promise<RecoverDeadWorkerV2Result> {
  try {
    validateTeamName(teamName);
  } catch {
    return {
      outcome: "failed",
      committed: false,
      error: "invalid_input",
      requestId,
      recoveryId: "",
      teamName,
      workerName,
      updatedAt: new Date().toISOString(),
      message: "teamName is invalid.",
    };
  }
  if (
    !cwd ||
    !WORKER_NAME_SAFE_PATTERN.test(workerName) ||
    !isSafeRecoveryRequestId(requestId) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 180_000 ||
    timeoutMs > 300_000
  ) {
    return {
      outcome: "failed",
      committed: false,
      error: "invalid_input",
      requestId,
      recoveryId: "",
      teamName,
      workerName,
      updatedAt: new Date().toISOString(),
      message:
        "cwd, workerName, and requestId are required; timeoutMs must be an integer from 180000 through 300000.",
    };
  }
  let instanceId = expectedInstanceId;
  try {
    const requestReservationPath = absPath(
      cwd,
      TeamPaths.recoveryRequestPending(requestId),
    );
    const existing = readRecoveryRequestReservation(cwd, requestId);
    if (!existing && existsSync(requestReservationPath)) {
      // A request ID that already has an unreadable reservation is not a fresh
      // by-name request. Never let the current config rebind that identity.
      throw new Error("invalid_persisted_state");
    }
    if (existing) {
      const existingInstanceId = existing.instance_id.toLowerCase();
      if (
        instanceId !== undefined &&
        instanceId.toLowerCase() !== existingInstanceId
      ) {
        return {
          outcome: "failed",
          committed: false,
          error: "recovery_attempt_conflict",
          requestId,
          recoveryId: existing.recovery_id,
          teamName,
          workerName,
          updatedAt: new Date().toISOString(),
          message: "Request ID is already bound to a different team instance.",
        };
      }
      // Existing request IDs retain their durable incarnation even after the
      // canonical team name has been replaced. Never resolve the current
      // config for this replay.
      instanceId = existingInstanceId;
    } else if (instanceId === undefined) {
      // A fresh by-name request may intentionally target the current team, but
      // resolve that identity while holding the canonical lifecycle lock.
      const resolved = await withTeamInstanceLifecycleLock(
        cwd,
        teamName,
        async () => {
          const state = await teamRecoveryState(cwd, teamName);
          if (state !== "v2") throw new Error(state);
          const current = await readRevisionedTeamConfig(teamName, cwd);
          if (!current?.config.instance_id)
            throw new Error("team_instance_authority_missing");
          return current.config.instance_id;
        },
      );
      instanceId = resolved;
    }
    if (instanceId === undefined)
      throw new Error("team_instance_authority_missing");
    // Validate the explicit/current binding before constructing the owner
    // input. Admission performs the authoritative under-lock assertion.
    createTeamInstanceBinding({ teamName, cwd, instanceId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode: RecoverDeadWorkerV2Error =
      message === "team_not_found"
        ? "team_not_found"
        : message === "runtime_v2_required"
          ? "runtime_v2_required"
          : "invalid_persisted_state";
    return {
      outcome: "failed",
      committed: false,
      error: errorCode,
      requestId,
      recoveryId: "",
      teamName,
      workerName,
      updatedAt: new Date().toISOString(),
      message,
    };
  }
  const ownerInput = {
    requestId,
    cwd,
    teamName,
    workerName,
    instanceId,
    timeoutMs,
    ...(resumeConversation === true ? { resumeConversation: true } : {}),
    ...(callerEnvironment === true ? { callerEnvironment: true as const } : {}),
  };
  const client = runtimeOwnerRecoveryClient ?? {
    requestRuntimeOwnerRecovery: (input: typeof ownerInput) =>
      import("./runtime-owner-client.js").then((module) =>
        module.requestRuntimeOwnerRecovery(input),
      ),
  };
  const result = await client.requestRuntimeOwnerRecovery(ownerInput);
  if (hasRequiredRecoveryPaneIdentities(result)) return result;
  return {
    outcome: "failed",
    committed: false,
    error: "invalid_persisted_state",
    requestId: result.requestId,
    recoveryId: result.recoveryId,
    teamName: result.teamName,
    workerName: result.workerName,
    updatedAt: new Date().toISOString(),
    message: "Recovery success result omitted a required actual pane identity.",
  };
}

/** Reads only the canonical durable terminal result for a request. */
export async function readRecoverDeadWorkerV2Result(
  requestId: string,
  cwd = process.cwd(),
): Promise<RecoverDeadWorkerV2Result | null> {
  const result = readRecoveryResult(cwd, requestId);
  return !result || hasRequiredRecoveryPaneIdentities(result) ? result : null;
}

/** Compatibility/internal reader that may return an in-progress durable outcome. */
export function readRecoverDeadWorkerV2Outcome(
  cwd: string,
  requestId: string,
): RecoveryDurableOutcome | null {
  return readRecoveryOutcome(cwd, requestId);
}

// ---------------------------------------------------------------------------
// In-process orchestrator registry (per-team handle for the lifetime of the
// runtime-cli process). Lives at module scope so shutdownTeamV2 can find it.
// ---------------------------------------------------------------------------

const orchestratorByTeam = new Map<
  string,
  {
    handle: OrchestratorHandle;
    serviceGeneration?: number;
    serviceAttemptId?: string;
    registeredWorkers: Set<string>;
  }
>();

interface TeamCadenceEntry {
  workerName: string;
  context?: WorkerCadenceContext;
  poller?: FallbackPollerHandle;
}

const cadenceByTeam = new Map<string, { entries: TeamCadenceEntry[] }>();

/** Teams whose commit cadence a recovery owner hands off. Nothing installs the cadence again in this process until it is resumed. */
const handingOffCadenceTeams = new Set<string>();

function registerTeamOrchestrator(
  teamName: string,
  handle: OrchestratorHandle,
  service?: { serviceGeneration: number; serviceAttemptId: string },
): void {
  orchestratorByTeam.set(teamName, {
    handle,
    ...service,
    registeredWorkers: new Set(),
  });
}

function getTeamOrchestrator(teamName: string): OrchestratorHandle | undefined {
  return orchestratorByTeam.get(teamName)?.handle;
}

function unregisterTeamOrchestrator(teamName: string): void {
  orchestratorByTeam.delete(teamName);
}

function registerTeamCadence(
  teamName: string,
  context: WorkerCadenceContext,
  poller?: FallbackPollerHandle,
): void {
  const entry = cadenceByTeam.get(teamName) ?? { entries: [] };
  entry.entries.push({ workerName: context.workerName, context, poller });
  cadenceByTeam.set(teamName, entry);
}

/**
 * Stops every poller of these entries at once, so no commit starts after this call. Returns the pollers that could not be
 * stopped, to keep for a retry, and one wait for the commits already running. Each wait is bounded by its poller, and the
 * waits run together, so a teardown waits no longer than one bound.
 */
function stopCadencePollers(entries: TeamCadenceEntry[]): {
  unstopped: Map<TeamCadenceEntry, FallbackPollerHandle>;
  commitsEnded: Promise<unknown>;
} {
  const unstopped = new Map<TeamCadenceEntry, FallbackPollerHandle>();
  const stops: Promise<void>[] = [];
  for (const cadence of entries) {
    if (!cadence.poller) continue;
    try {
      stops.push(cadence.poller.stop());
    } catch {
      unstopped.set(cadence, cadence.poller);
    }
  }
  return { unstopped, commitsEnded: Promise.all(stops) };
}

/**
 * Stops the pollers of these entries and removes their hooks. The hooks come off before the wait for the commits already running,
 * so a long commit does not keep a hook installed. Returns the entries that could not be removed, to keep for a retry.
 */
async function teardownCadenceEntries(
  entries: TeamCadenceEntry[],
): Promise<{ retained: TeamCadenceEntry[]; converged: boolean }> {
  const { unstopped, commitsEnded } = stopCadencePollers(entries);
  const retained: TeamCadenceEntry[] = [];
  let converged = true;
  for (const cadence of entries) {
    const poller = unstopped.get(cadence);
    if (poller) converged = false;
    let context = cadence.context;
    if (context) {
      try {
        await uninstallCommitCadence(context);
        context = undefined;
      } catch {
        converged = false;
      }
    }
    if (poller || context)
      retained.push({ workerName: cadence.workerName, poller, context });
  }
  await commitsEnded;
  return { retained, converged };
}

async function stopTeamCadence(
  teamName: string,
  strict = false,
): Promise<void> {
  const entry = cadenceByTeam.get(teamName);
  if (!entry) return;
  cadenceByTeam.delete(teamName);
  const { retained } = await teardownCadenceEntries(entry.entries);
  if (retained.length > 0) {
    cadenceByTeam.set(teamName, { entries: retained });
    if (strict) throw new Error("service_teardown_incomplete");
  }
}

/**
 * Stops the commit cadence this process installed for a team, before a recovery owner exits, and marks the team as handed
 * off so that the cadence is not installed again here. Throws when a part of the cadence could not be removed; the entries
 * it failed to remove stay registered.
 */
export async function stopTeamCadenceForHandOff(teamName: string): Promise<void> {
  handingOffCadenceTeams.add(teamName);
  await stopTeamCadence(teamName, true);
}

/** Lifts the hand-off mark of a team, for an owner that keeps running after its hand-off was cancelled. */
export function resumeTeamCadenceAfterHandOff(teamName: string): void {
  handingOffCadenceTeams.delete(teamName);
}

function cadenceContextMatches(
  candidate: TeamCadenceEntry,
  expected: WorkerCadenceContext & {
    serviceGeneration: number;
    attemptId: string;
  },
): boolean {
  const known = candidate.context as
    | (WorkerCadenceContext & {
        serviceGeneration?: number;
        attemptId?: string;
      })
    | undefined;
  if (!known) return false;
  return (
    candidate.workerName === expected.workerName &&
    known.teamName === expected.teamName &&
    known.worktreePath === expected.worktreePath &&
    known.agentType === expected.agentType &&
    known.serviceGeneration === expected.serviceGeneration &&
    known.attemptId === expected.attemptId
  );
}

async function removeStaleTeamCadence(
  teamName: string,
  expectedContexts: Array<
    WorkerCadenceContext & { serviceGeneration: number; attemptId: string }
  >,
): Promise<boolean> {
  const entry = cadenceByTeam.get(teamName);
  if (!entry) return true;
  const kept = new Set<TeamCadenceEntry>();
  const matched = new Set<string>();
  for (const cadence of entry.entries) {
    const expected = expectedContexts.find(
      (context) => context.workerName === cadence.workerName,
    );
    if (
      expected &&
      !matched.has(expected.workerName) &&
      cadenceContextMatches(cadence, expected)
    ) {
      matched.add(expected.workerName);
      kept.add(cadence);
    }
  }
  const { retained: staleRetained, converged } = await teardownCadenceEntries(
    entry.entries.filter((cadence) => !kept.has(cadence)),
  );
  // A hand-off or another sync replaced the team's entries while the commits ran. They are not written back over.
  if (cadenceByTeam.get(teamName) !== entry) return false;
  const retained = [
    ...entry.entries.filter((cadence) => kept.has(cadence)),
    ...staleRetained,
  ];
  if (retained.length > 0) cadenceByTeam.set(teamName, { entries: retained });
  else cadenceByTeam.delete(teamName);
  return converged;
}

export interface AutoMergeServiceInput {
  teamName: string;
  cwd: string;
  instanceId: string;
  workspaceRoot: string;
  serviceGeneration: number;
  serviceAttemptId: string;
}

const AUTO_MERGE_SERVICE_POLL_MS = 1000;
// Hand-off returns once the detached owner reports ready; past this limit it reports why it is not.
const AUTO_MERGE_SERVICE_READY_WAIT_MS = 20_000;
const AUTO_MERGE_SERVICE_READY_POLL_MS = 100;
// A condition that holds for this long (state unreadable, or shutdown without a drain request) ends the service without merging.
const AUTO_MERGE_SERVICE_STALL_LIMIT_MS = 60_000;

const AUTO_MERGE_SERVICE_RETRY_MAX_MS = 30_000;
// The service stops the commit cadence (bounded by its 10 s commit wait), then drains (bounded by 10 s); the shutdown waits both plus a margin for the receipt.
const AUTO_MERGE_SERVICE_DRAIN_WAIT_MS = 25_000;
const AUTO_MERGE_SERVICE_FLUSH_POLL_MS = 200;
const AUTO_MERGE_SERVICE_STATUS_FILE = "auto-merge-service.json";
const AUTO_MERGE_SERVICE_SUPERSEDED_LOG = "auto-merge-service-superseded.jsonl";

type UnmergedWork = Array<{ workerName: string; reason: string }>;
type ServiceDescriptor = NonNullable<TeamConfig["service_descriptor"]>;

/**
 * Durable status of the merge service, kept in the team root. `pid` is the service process.
 * The shutdown writes `drain_requested`; the service writes `drained` once its flush is done.
 */
export interface AutoMergeServiceStatus {
  pid: number;
  /** Start identity of `pid`, so a reused pid is not taken for the service. */
  processStartedAt?: string;
  serviceGeneration: number;
  serviceAttemptId: string;
  state: "starting" | "ready" | "unsynced" | "drain_requested" | "drained" | "ended";
  unmerged: UnmergedWork;
  /** Why the service is not ready, or why it ended without merging. */
  reason?: string;
  updatedAt?: string;
}

export type AutoMergeServiceFlush =
  | { state: "drained"; unmerged: UnmergedWork }
  | { state: "not_running" }
  | { state: "timeout" };

function autoMergeServiceStatusPath(teamName: string, cwd: string): string {
  return join(absPath(cwd, TeamPaths.root(teamName)), AUTO_MERGE_SERVICE_STATUS_FILE);
}

function readAutoMergeServiceStatus(teamName: string, cwd: string): AutoMergeServiceStatus | undefined {
  try {
    return JSON.parse(readFileSync(autoMergeServiceStatusPath(teamName, cwd), "utf-8")) as AutoMergeServiceStatus;
  } catch {
    return undefined;
  }
}

function writeAutoMergeServiceStatus(teamName: string, cwd: string, status: AutoMergeServiceStatus): void {
  const path = autoMergeServiceStatusPath(teamName, cwd);
  // The shutdown removes the team root; a late writer must not recreate it.
  if (!existsSync(dirname(path))) return;
  atomicWriteJson(path, { ...status, updatedAt: new Date().toISOString() });
}

function ownsStatus(
  status: AutoMergeServiceStatus | undefined,
  generation: number,
  attemptId: string,
): status is AutoMergeServiceStatus {
  return status !== undefined && status.serviceGeneration === generation && status.serviceAttemptId === attemptId;
}

/** A status owner is alive while its pid runs with the start identity it was recorded with. */
function autoMergeServiceAlive(status: Pick<AutoMergeServiceStatus, "pid" | "processStartedAt">): boolean {
  if (!(status.pid > 0)) return false;
  if (status.processStartedAt) return !isProcessIdentityDead({ pid: status.pid, process_started_at: status.processStartedAt });
  try {
    process.kill(status.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Retry gap after `failures` failed polls: doubles from the poll interval and stops at 30 s. */
export function autoMergeServiceRetryDelayMs(pollIntervalMs: number, failures: number): number {
  return Math.min(AUTO_MERGE_SERVICE_RETRY_MAX_MS, pollIntervalMs * 2 ** Math.min(failures, 16));
}

/**
 * What the durable state asks of this service. A shutdown in progress does not end it, because the
 * shutdown can still roll back; only its drain request does. A stopped team, or another generation, is decided here too.
 */
export function decideAutoMergeService(
  config: TeamConfig,
  input: AutoMergeServiceInput,
  drainRequested: boolean,
): "active" | "closing" | "superseded" {
  const descriptor = config.service_descriptor;
  if (
    config.instance_id?.toLowerCase() !== input.instanceId.toLowerCase()
    || !descriptor
    || descriptor.service_generation !== input.serviceGeneration
    || descriptor.service_attempt_id !== input.serviceAttemptId
  ) return "superseded";
  const lifecycle = config.lifecycle_state ?? "active";
  if (lifecycle === "stopped") return "closing";
  if (lifecycle === "shutting_down") return drainRequested ? "closing" : "active";
  return "active";
}

/** Shutdown side: marks the live service of this generation to flush and end. */
function requestAutoMergeServiceDrain(teamName: string, cwd: string, descriptor: ServiceDescriptor): void {
  const current = readAutoMergeServiceStatus(teamName, cwd);
  const owned = current && ownsStatus(current, descriptor.service_generation, descriptor.service_attempt_id) ? current : undefined;
  // A receipt of this generation stands: a repeated shutdown must not turn it into a request nobody answers.
  if (owned && (owned.state === "drained" || owned.state === "ended")) return;
  writeAutoMergeServiceStatus(teamName, cwd, {
    pid: owned?.pid ?? 0,
    processStartedAt: owned?.processStartedAt,
    serviceGeneration: descriptor.service_generation,
    serviceAttemptId: descriptor.service_attempt_id,
    state: "drain_requested",
    unmerged: [],
  });
}

/**
 * Shutdown side: waits for the live service of this generation to flush. A receipt of another
 * generation never counts, and a dead service ends the wait at once.
 */
export async function awaitAutoMergeServiceFlush(
  teamName: string,
  cwd: string,
  descriptor: ServiceDescriptor,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<AutoMergeServiceFlush> {
  const deadline = Date.now() + (options.timeoutMs ?? AUTO_MERGE_SERVICE_DRAIN_WAIT_MS);
  const pollMs = options.pollMs ?? AUTO_MERGE_SERVICE_FLUSH_POLL_MS;
  for (;;) {
    const status = readAutoMergeServiceStatus(teamName, cwd);
    if (!ownsStatus(status, descriptor.service_generation, descriptor.service_attempt_id)) return { state: "not_running" };
    if (status.state === "drained") return { state: "drained", unmerged: status.unmerged };
    if (status.state === "ended" || !autoMergeServiceAlive(status)) return { state: "not_running" };
    if (Date.now() >= deadline) return { state: "timeout" };
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}

/** One status line for `omc team status`; undefined when the team never had a merge service. */
export function describeAutoMergeService(teamName: string, cwd: string): string | undefined {
  const status = readAutoMergeServiceStatus(teamName, cwd);
  if (!status) return undefined;
  const gen = status.serviceGeneration;
  if (status.state === "drained") return `auto-merge: drained (generation ${gen})`;
  if (status.state === "ended") return `auto-merge: ended without merging (generation ${gen}): ${status.reason}; stop the team with: omc team shutdown ${teamName}`;
  if (!autoMergeServiceAlive(status)) {
    return `auto-merge: service not running (generation ${gen}, pid ${status.pid} gone); stop the team with: omc team shutdown ${teamName}`;
  }
  if (status.state === "ready") return `auto-merge: ready (generation ${gen}, pid ${status.pid})`;
  if (status.state === "unsynced") return `auto-merge: not synced (generation ${gen}, pid ${status.pid}): ${status.reason}; still retrying; stop the team with: omc team shutdown ${teamName}`;
  if (status.state === "drain_requested") return `auto-merge: draining (generation ${gen}, pid ${status.pid})`;
  return `auto-merge: starting (generation ${gen}, pid ${status.pid})`;
}

/** Worker branches holding commits the leader does not have. Only named; no branch is touched. */
function unmergedWorkerBranches(config: TeamConfig, reason: string): Array<{ workerName: string; branch: string; reason: string }> {
  const descriptor = config.service_descriptor;
  if (!descriptor?.leader_branch) return [];
  const found: Array<{ workerName: string; branch: string; reason: string }> = [];
  for (const worker of config.workers) {
    const branch = getBranchName(config.name, worker.name);
    try {
      const ahead = execFileSync("git", ["rev-list", "--count", `${descriptor.leader_branch}..${branch}`], {
        cwd: descriptor.workspace_root,
        encoding: "utf-8",
        stdio: "pipe",
        windowsHide: true,
      });
      if (Number(ahead.trim()) > 0) found.push({ workerName: worker.name, branch, reason });
    } catch {
      // The branch is already gone or the repository is unreadable: there is no unmerged work to name.
    }
  }
  return found;
}

/**
 * Shutdown side of the merge service, run before worktree cleanup. A service in another process flushes on
 * request and the shutdown waits for its receipt. Without a live service, or past the wait, the unmerged worker
 * branches are named; the worktree cleanup refuses to remove a branch that holds commits only on its ref.
 */
export async function flushAutoMergeServiceAtShutdown(
  teamName: string,
  cwd: string,
  config: TeamConfig | null | undefined,
): Promise<Array<{ workerName: string; branch: string; reason: string }>> {
  const descriptor = config?.service_descriptor;
  if (!config || !descriptor?.auto_merge_enabled || getTeamOrchestrator(teamName)) return [];
  requestAutoMergeServiceDrain(teamName, cwd, descriptor);
  const flush = await awaitAutoMergeServiceFlush(teamName, cwd, descriptor);
  if (flush.state === "not_running") {
    // No live owner: release the dead leases so the repo keeps only its own attributes. Best effort; the next run prunes them too.
    try {
      removeHarnessMergeAttributes(descriptor.workspace_root, "");
    } catch {
      // The workspace may be gone.
    }
  }
  // Worker branches are named from git too: a service that never registered its workers reports nothing.
  const named = new Map<string, { workerName: string; branch: string; reason: string }>();
  if (flush.state === "drained") {
    for (const u of flush.unmerged) {
      named.set(u.workerName, { workerName: u.workerName, branch: getBranchName(teamName, u.workerName), reason: u.reason });
    }
  }
  const fallbackReason = flush.state === "timeout" ? "drain-timeout" : flush.state === "not_running" ? "service-not-running" : "not-merged";
  for (const u of unmergedWorkerBranches(config, fallbackReason)) {
    if (!named.has(u.workerName)) named.set(u.workerName, u);
  }
  const unmerged = [...named.values()];
  if (unmerged.length === 0) return unmerged;
  process.stderr.write(`[team/runtime-v2] WARNING: auto-merge left worker branches unmerged at shutdown: ${unmerged.map((u) => `${u.branch} (${u.reason})`).join(", ")}; the branches are kept\n`);
  await appendTeamEvent(teamName, {
    type: "team_leader_nudge",
    worker: "leader-fixed",
    reason: `auto_merge_drain_unmerged:${unmerged.map((u) => `${u.workerName}:${u.reason}:${u.branch}`).join(",")}`,
  }, cwd).catch(() => undefined);
  return unmerged;
}

/**
 * A superseded owner records its exit without merging. The write is synchronous, so no poll can start after it
 * and before the process ends.
 */
function recordAutoMergeServiceSuperseded(input: AutoMergeServiceInput): void {
  const dir = absPath(input.cwd, TeamPaths.root(input.teamName));
  if (!existsSync(dir)) return;
  const row = {
    type: "auto_merge_service_superseded",
    generation: input.serviceGeneration,
    attemptId: input.serviceAttemptId,
    pid: process.pid,
    at: new Date().toISOString(),
  };
  appendFileSync(join(dir, AUTO_MERGE_SERVICE_SUPERSEDED_LOG), `${JSON.stringify(row)}\n`);
}

export type AutoMergeHandOff = { ready: true } | { ready: false; reason: string };

/**
 * Hands the merge service of a freshly started team to a detached owner, so
 * `omc team --auto-merge` returns while merging goes on. The launcher drains and
 * releases its own service first, so only one process merges at a time.
 */
export async function handOffAutoMergeService(
  teamName: string,
  cwd: string,
  instanceId: string,
): Promise<AutoMergeHandOff> {
  const current = await readRevisionedTeamConfig(teamName, cwd);
  const descriptor = current?.config.service_descriptor;
  const local = orchestratorByTeam.get(teamName);
  if (!local || !current || !descriptor?.auto_merge_enabled) {
    throw new Error("auto_merge_service_missing");
  }
  // The work moves to the detached owner: a rebase paused here is adopted there, so nothing is reported as left at shutdown.
  await local.handle.drainAndStop({ handOff: true });
  await stopTeamCadence(teamName, true);
  unregisterTeamOrchestrator(teamName);

  const input: AutoMergeServiceInput = {
    teamName,
    cwd,
    instanceId,
    workspaceRoot: descriptor.workspace_root,
    serviceGeneration: descriptor.service_generation,
    serviceAttemptId: descriptor.service_attempt_id,
  };
  const logPath = join(absPath(cwd, TeamPaths.root(teamName)), "auto-merge-service.log");
  const logFd = openSync(logPath, "a");
  try {
    const child = spawn(process.execPath, [resolveRuntimeCliPath()], {
      cwd,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      env: { ...process.env, OMC_AUTO_MERGE_SERVICE_INPUT: JSON.stringify(input) },
    });
    child.unref();
    let exited = false;
    child.once("error", () => { exited = true; });
    child.once("exit", () => { exited = true; });
    const childPid = child.pid;
    if (childPid === undefined) throw new Error(`auto_merge_service_exited_at_start (see ${logPath})`);
    writeAutoMergeServiceStatus(teamName, cwd, {
      pid: childPid,
      processStartedAt: currentProcessStartIdentity(childPid) ?? undefined,
      serviceGeneration: input.serviceGeneration,
      serviceAttemptId: input.serviceAttemptId,
      state: "starting",
      unmerged: [],
    });
    // Control returns once the detached owner reports ready. A failure to start is an error; a ready report that does not come in time is a
    // warning, since the owner keeps running and reports ready later.
    const deadline = Date.now() + AUTO_MERGE_SERVICE_READY_WAIT_MS;
    for (;;) {
      const status = readAutoMergeServiceStatus(teamName, cwd);
      if (ownsStatus(status, input.serviceGeneration, input.serviceAttemptId) && status.pid === childPid && status.state === "ready") return { ready: true };
      if (exited) throw new Error(`auto_merge_service_exited_at_start (see ${logPath})`);
      if (Date.now() >= deadline) {
        const last = ownsStatus(status, input.serviceGeneration, input.serviceAttemptId) ? status.reason : undefined;
        return {
          ready: false,
          reason: `readiness not confirmed after ${AUTO_MERGE_SERVICE_READY_WAIT_MS / 1000} s (last report: ${last ?? "none"}); the service process ${childPid} is still running; check: omc team status ${teamName}`,
        };
      }
      await new Promise<void>((resolve) => setTimeout(resolve, AUTO_MERGE_SERVICE_READY_POLL_MS));
    }
  } finally {
    closeSync(logFd);
  }
}

/** Holds or resumes the merges of this process while the team state cannot be read. */
function setAutoMergePaused(teamName: string, paused: boolean): void {
  orchestratorByTeam.get(teamName)?.handle.setPaused(paused);
}

/**
 * Detached auto-merge owner. It keeps the merge service of one durable generation. It drains and ends when the
 * team is closed (stopped, removed, or a drain requested by the shutdown); it ends without merging when another
 * generation owns the team. A failed state read is transient: it retries and does not end the service.
 */
export async function runAutoMergeServiceLoop(
  input: AutoMergeServiceInput,
  options: { pollIntervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const pollIntervalMs = options.pollIntervalMs ?? AUTO_MERGE_SERVICE_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // A failure is logged once per reason; repeated retries back off instead of logging on every poll.
  let failures = 0;
  let lastReason: string | undefined;
  const report = (reason: string): void => {
    if (reason === lastReason) return;
    lastReason = reason;
    process.stderr.write(`[auto-merge-service] ${reason}\n`);
  };
  const clock = options.now ?? Date.now;
  // Publishes this service's state. The shutdown keeps its drain request and its receipt, and another generation is not ours to write.
  const publish = (state: AutoMergeServiceStatus["state"], reason?: string): void => {
    const claimed = readAutoMergeServiceStatus(input.teamName, input.cwd);
    if (claimed && !ownsStatus(claimed, input.serviceGeneration, input.serviceAttemptId)) return;
    if (claimed && (claimed.state === "drain_requested" || claimed.state === "drained" || claimed.state === "ended")) return;
    writeAutoMergeServiceStatus(input.teamName, input.cwd, {
      pid: process.pid,
      processStartedAt: currentProcessStartIdentity() ?? undefined,
      serviceGeneration: input.serviceGeneration,
      serviceAttemptId: input.serviceAttemptId,
      state,
      unmerged: [],
      ...(reason === undefined ? {} : { reason }),
    });
  };
  // How long the same condition has held. A change of condition restarts the clock.
  let stalledSince: number | undefined;
  let stallReason: string | undefined;
  const stalledFor = (reason: string | undefined): number => {
    if (reason !== stallReason) {
      stallReason = reason;
      stalledSince = reason === undefined ? undefined : clock();
    }
    return stalledSince === undefined ? 0 : clock() - stalledSince;
  };
  let synced = false;
  // Worker names of the config that the last successful reconcile matched. Only a reconcile unregisters a removed worker,
  // so a changed list must reconcile again; an unchanged list must not.
  let syncedWorkers: string | undefined;
  publish("starting");
  for (;;) {
    let current: Awaited<ReturnType<typeof readRevisionedTeamConfig>>;
    try {
      current = await readRevisionedTeamConfig(input.teamName, input.cwd);
    } catch (error) {
      failures += 1;
      // Merges stop at the first unreadable read: the team may be closing, and a commit must not reach the leader meanwhile.
      setAutoMergePaused(input.teamName, true);
      if (stalledFor("state unreadable") >= AUTO_MERGE_SERVICE_STALL_LIMIT_MS) {
        endAutoMergeServiceWithoutMerge(input, `state unreadable for ${AUTO_MERGE_SERVICE_STALL_LIMIT_MS / 1000} s`);
        return;
      }
      report(`state read failed, retrying: ${error}`);
      await sleep(autoMergeServiceRetryDelayMs(pollIntervalMs, failures));
      continue;
    }
    setAutoMergePaused(input.teamName, false);
    if (!current) {
      await endAutoMergeService(input);
      return;
    }
    const status = readAutoMergeServiceStatus(input.teamName, input.cwd);
    const drainRequested = status?.state === "drain_requested"
      && ownsStatus(status, input.serviceGeneration, input.serviceAttemptId);
    const decision = decideAutoMergeService(current.config, input, drainRequested);
    if (decision === "superseded") {
      recordAutoMergeServiceSuperseded(input);
      unregisterTeamOrchestrator(input.teamName);
      return;
    }
    if (decision === "closing") {
      await endAutoMergeService(input);
      return;
    }
    if (current.config.lifecycle_state === "shutting_down") {
      // Held until the shutdown asks for the drain. A shutdown that never asks must not keep the service merging forever.
      if (stalledFor("shutdown without a drain request") >= AUTO_MERGE_SERVICE_STALL_LIMIT_MS) {
        endAutoMergeServiceWithoutMerge(input, `shutdown without a drain request for ${AUTO_MERGE_SERVICE_STALL_LIMIT_MS / 1000} s`);
        return;
      }
      await sleep(pollIntervalMs);
      continue;
    }
    stalledFor(undefined);
    const workerNames = JSON.stringify(current.config.workers.map((worker) => worker.name).sort());
    if (workerNames !== syncedWorkers) synced = false;
    // Reconcile until the team is synced, not merely until an orchestrator exists: a partial reconcile is retried.
    if (!synced) {
      const outcome = await reconcileCommittedTeamServices(current.config, input.cwd);
      if (outcome !== "synced") {
        failures += 1;
        report(`services ${outcome}, retrying`);
        publish("unsynced", `services ${outcome}`);
        await sleep(autoMergeServiceRetryDelayMs(pollIntervalMs, failures));
        continue;
      }
      synced = true;
      syncedWorkers = workerNames;
      publish("ready");
    }
    failures = 0;
    await sleep(pollIntervalMs);
  }
}

/** Ends the service without merging: it releases its orchestrator and records why. The caller returns, and the process exits. */
function endAutoMergeServiceWithoutMerge(input: AutoMergeServiceInput, reason: string): void {
  unregisterTeamOrchestrator(input.teamName);
  writeAutoMergeServiceStatus(input.teamName, input.cwd, {
    pid: process.pid,
    processStartedAt: currentProcessStartIdentity() ?? undefined,
    serviceGeneration: input.serviceGeneration,
    serviceAttemptId: input.serviceAttemptId,
    state: "ended",
    unmerged: [],
    reason,
  });
}

/** Drains the local service of a closed team, releases it, and writes the receipt the shutdown waits for. */
async function endAutoMergeService(input: AutoMergeServiceInput): Promise<void> {
  // The cadence stops before the drain, so no commit starts while the drain flushes. A failed stop does not skip the drain;
  // its error is raised once the receipt is written.
  let stopFailure: { error: unknown } | undefined;
  try {
    await stopTeamCadence(input.teamName, true);
  } catch (error) {
    stopFailure = { error };
  }
  const local = orchestratorByTeam.get(input.teamName);
  let unmerged: UnmergedWork = [];
  if (local) {
    if (existsSync(input.workspaceRoot)) {
      // Same flush as the launcher's drainAndStop: unmerged work reaches the audit file and the leader inbox.
      unmerged = (await local.handle.drainAndStop()).unmerged;
    } else {
      process.stderr.write(`[auto-merge-service] repo root missing, not drained; registered workers: ${local.handle.getState().workers.join(", ") || "none"}\n`);
    }
  }
  unregisterTeamOrchestrator(input.teamName);
  writeAutoMergeServiceStatus(input.teamName, input.cwd, {
    pid: process.pid,
    serviceGeneration: input.serviceGeneration,
    serviceAttemptId: input.serviceAttemptId,
    state: "drained",
    unmerged,
  });
  if (stopFailure) throw stopFailure.error;
}

/**
 * A recovery owner that synced the team under a newer service generation takes the merge service over from the
 * superseded one: it writes its own status, then runs the service loop, which publishes ready and answers the
 * shutdown's drain request. The status is written before the loop starts, so a repeated sync starts no second loop.
 */
function takeOverAutoMergeService(config: TeamConfig, cwd: string, descriptor: ServiceDescriptor): void {
  const claimed = readAutoMergeServiceStatus(config.name, cwd);
  if (!claimed || claimed.serviceGeneration >= descriptor.service_generation || !config.instance_id) return;
  const input: AutoMergeServiceInput = {
    teamName: config.name,
    cwd,
    instanceId: config.instance_id,
    workspaceRoot: descriptor.workspace_root,
    serviceGeneration: descriptor.service_generation,
    serviceAttemptId: descriptor.service_attempt_id,
  };
  writeAutoMergeServiceStatus(config.name, cwd, {
    pid: process.pid,
    processStartedAt: currentProcessStartIdentity() ?? undefined,
    serviceGeneration: input.serviceGeneration,
    serviceAttemptId: input.serviceAttemptId,
    state: "starting",
    unmerged: [],
  });
  void runAutoMergeServiceLoop(input).catch((error: unknown) => {
    process.stderr.write(`[auto-merge-service] ${String(error)}\n`);
  });
}

/**
 * The unfinished active_scale_up fence that blocks shutdown and service repair: one whose owner is alive. A committed fence blocks
 * nothing. A dead owner's fence blocks neither shutdown nor service repair; scale-up reclaims only a dead `reserved` or a `committed`
 * fence, so `effects` and `failed` fences wait for explicit repair.
 */
function blockingScaleUpFence(
  config: TeamConfig,
): NonNullable<TeamConfig["active_scale_up"]> | undefined {
  const scaleUp = config.active_scale_up;
  return scaleUp && scaleUpFenceBlocks(config) && !isProcessIdentityDead(scaleUp)
    ? scaleUp
    : undefined;
}

export async function reconcileCommittedTeamServices(
  config: TeamConfig,
  cwd: string,
): Promise<"synced" | "repair_required"> {
  // A handed-off cadence is not installed again here: the recovery owner that handed it off is exiting.
  if (handingOffCadenceTeams.has(config.name)) return "repair_required";
  registerTeamCustomProviders(cwd);
  if (blockingScaleUpFence(config)) return "repair_required";

  /** Re-read authoritative lifecycle; abort service side effects if shutdown owns the team. */
  const assertLifecycleStillActive = async (): Promise<boolean> => {
    const latest = await readRevisionedTeamConfig(config.name, cwd).catch(
      () => null,
    );
    if (!latest) return false;
    const life = latest.config.lifecycle_state ?? "active";
    if (life !== "active") return false;
    // A snapshot of an earlier incarnation or service generation must not
    // drain or start the services of the team that replaced it.
    if (
      config.instance_id &&
      latest.config.instance_id?.toLowerCase() !==
        config.instance_id.toLowerCase()
    )
      return false;
    const latestDescriptor = latest.config.service_descriptor;
    if (
      latestDescriptor &&
      (latestDescriptor.service_generation !==
        config.service_descriptor?.service_generation ||
        latestDescriptor.service_attempt_id !==
          config.service_descriptor?.service_attempt_id)
    )
      return false;
    return true;
  };
  if (!(await assertLifecycleStillActive())) return "repair_required";

  const descriptor = config.service_descriptor;
  if (
    !descriptor ||
    descriptor.schema_version !== 1 ||
    !Number.isSafeInteger(descriptor.service_generation) ||
    descriptor.service_generation < 1 ||
    !descriptor.service_attempt_id ||
    !descriptor.workspace_root
  )
    return "repair_required";
  if (!descriptor.auto_merge_enabled) {
    if (descriptor.cadence_policy !== "disabled") return "repair_required";
    const localService = orchestratorByTeam.get(config.name);
    try {
      if (localService) await localService.handle.drainAndStop();
      await stopTeamCadence(config.name, true);
      unregisterTeamOrchestrator(config.name);
      return "synced";
    } catch {
      return "repair_required";
    }
  }
  if (
    descriptor.cadence_policy !== "worker-auto-commit-v1" ||
    !descriptor.leader_branch ||
    config.worktree_mode !== "named"
  )
    return "repair_required";
  try {
    for (const worker of config.workers) {
      const launch = validateWorkerLaunchDescriptor(worker.launch_descriptor);
      if (worker.worker_cli !== launch.provider || !worker.worktree_path)
        return "repair_required";
    }
    const localService = orchestratorByTeam.get(config.name);
    if (
      localService &&
      (localService.serviceGeneration !== descriptor.service_generation ||
        localService.serviceAttemptId !== descriptor.service_attempt_id)
    ) {
      await localService.handle.drainAndStop();
      await stopTeamCadence(config.name, true);
      unregisterTeamOrchestrator(config.name);
    }
    let orchestrator = getTeamOrchestrator(config.name);
    if (!orchestrator) {
      // Re-check lifecycle immediately before starting services (stale active snapshot race).
      if (!(await assertLifecycleStillActive())) return "repair_required";
      orchestrator = await startMergeOrchestrator({
        teamName: config.name,
        repoRoot: descriptor.workspace_root,
        leaderBranch: descriptor.leader_branch,
        cwd,
        serviceGeneration: descriptor.service_generation,
        serviceAttemptId: descriptor.service_attempt_id,
      });
      registerTeamOrchestrator(config.name, orchestrator, {
        serviceGeneration: descriptor.service_generation,
        serviceAttemptId: descriptor.service_attempt_id,
      });
    }
    const local = orchestratorByTeam.get(config.name);
    if (!local) return "repair_required";
    const expectedContexts = config.workers.map((worker) => {
      const launch = validateWorkerLaunchDescriptor(worker.launch_descriptor);
      return {
        teamName: config.name,
        workerName: worker.name,
        worktreePath: worker.worktree_path!,
        agentType: launch.provider,
        enabled: true,
        serviceGeneration: descriptor.service_generation,
        attemptId: descriptor.service_attempt_id,
      } satisfies WorkerCadenceContext & {
        serviceGeneration: number;
        attemptId: string;
      };
    });
    const expectedWorkers = new Set(
      config.workers.map((worker) => worker.name),
    );
    let staleOrchestratorRemovalFailed = false;
    for (const workerName of [...local.registeredWorkers]) {
      if (expectedWorkers.has(workerName)) continue;
      try {
        await orchestrator.unregisterWorker(workerName);
        local.registeredWorkers.delete(workerName);
      } catch {
        staleOrchestratorRemovalFailed = true;
      }
    }
    const cadenceRemovalsConverged = await removeStaleTeamCadence(
      config.name,
      expectedContexts,
    );
    for (const worker of config.workers) {
      if (!local.registeredWorkers.has(worker.name)) {
        // The base is the commit the worktree started from. Without it a commit made before this registration is unknown and never merges.
        await orchestrator.registerWorker(worker.name, workerWorktreeBaseCommit(descriptor.workspace_root, config.name, worker.name));
        local.registeredWorkers.add(worker.name);
      }
    }
    const cadence = cadenceByTeam.get(config.name);
    for (const context of expectedContexts) {
      const installed = cadence?.entries.some((candidate) =>
        cadenceContextMatches(candidate, context),
      );
      if (installed) continue;
      if (!(await assertLifecycleStillActive())) return "repair_required";
      // A hand-off that came during the wait above: the cadence is not installed for a team that is handing it off.
      if (handingOffCadenceTeams.has(config.name)) return "repair_required";
      const installedCadence = await installCommitCadence(context);
      // Ownership refused: nothing is installed, so the team cannot be synced.
      if (installedCadence.method === "none") return "repair_required";
      // A hand-off that came during the install: the hook just installed is removed again, and no poller is started for it.
      // The removal checks the owner, so a hook that a newer generation installed stays.
      if (handingOffCadenceTeams.has(config.name)) {
        await uninstallCommitCadence(context);
        return "repair_required";
      }
      registerTeamCadence(
        config.name,
        context,
        installedCadence.method === "fallback-poll"
          ? startFallbackPoller(context.worktreePath, context.workerName, cwd)
          : undefined,
      );
    }
    const finalCadence = cadenceByTeam.get(config.name);
    const exactCadence =
      (finalCadence?.entries.length ?? 0) === expectedContexts.length &&
      expectedContexts.every((context) =>
        finalCadence?.entries.some((candidate) =>
          cadenceContextMatches(candidate, context),
        ),
      );
    const synced =
      cadenceRemovalsConverged &&
      !staleOrchestratorRemovalFailed &&
      exactCadence &&
      local.registeredWorkers.size === expectedWorkers.size &&
      [...expectedWorkers].every((workerName) =>
        local.registeredWorkers.has(workerName),
      );
    if (!synced) return "repair_required";
    takeOverAutoMergeService(config, cwd, descriptor);
    return "synced";
  } catch {
    return "repair_required";
  }
}


// ---------------------------------------------------------------------------
// Feature flag
// ---------------------------------------------------------------------------

export { isRuntimeV2Enabled } from "./runtime-flags.js";

// ---------------------------------------------------------------------------
// Runtime state (returned by startTeam, consumed by monitorTeam/shutdownTeam)
// ---------------------------------------------------------------------------

export interface TeamStartupFailure {
  worker: string;
  reason: string;
  /** One claim-task error line from the owned pane. Set only for a pane-busy evidence miss. */
  claimError?: string;
  /** A fixed code for a known provider error read from the owned pane. Set only for provider_exited. */
  providerError?: string;
}

export interface TeamRuntimeV2 {
  teamName: string;
  sanitizedName: string;
  /** Immutable identity for this named team incarnation. */
  instanceId: TeamInstanceId;
  sessionName: string;
  config: TeamConfig;
  cwd: string;
  ownsWindow: boolean;
  /** Workers that launched without startup evidence. Set by startTeamV2. */
  startupFailures?: TeamStartupFailure[];
}

// ---------------------------------------------------------------------------
// Monitor snapshot result
// ---------------------------------------------------------------------------

/** Why the monitor flags a worker whose pane is idle while it makes no progress. */
export type WorkerStallReason =
  | "missing_dependency"
  | "no_work_start_evidence"
  | "stale_or_missing_worker_reports"
  | "no_meaningful_turn_progress";

export interface TeamSnapshotV2 {
  teamName: string;
  phase: TeamPhase;
  workers: Array<{
    name: string;
    alive: boolean;
    liveness: WorkerPaneLiveness;
    /** Provider execution health is observed independently of pane transport. */
    providerLiveness: "alive" | "dead" | "unknown";
    /**
     * The provider's own state for this launch, reconciled with the pane.
     * Absent when the worker is not alive, its provider is dead, or no current state file exists.
     */
    providerState?: ProviderStateRecord;
    /** Set only when the worker recorded a provider error for its current attempt and its pane is not busy. */
    providerFailure?: WorkerProviderError;
    /** The link to the worker's remote host, when the worker has its link record. */
    remoteLink?: RemoteLinkRecord;
    status: WorkerStatus;
    heartbeat: WorkerHeartbeat | null;
    assignedTasks: string[];
    working_dir?: string;
    worktree_repo_root?: string;
    worktree_path?: string;
    worktree_branch?: string;
    worktree_detached?: boolean;
    worktree_created?: boolean;
    team_state_root?: string;
    turnsWithoutProgress: number;
    stallReason?: WorkerStallReason;
    stallDetail?: string;
    paneState?: PaneState["kind"];
    /** When the pane activity last changed; unset when the pane could not be read. */
    unchangedSince?: string;
    /** Set while the worker is stopped on purpose by a sleep or a parked record: not dead, no attention. */
    stoppedOnPurpose?: true;
    /** True when unchangedSince is a pane change seen between two reads while the reported status stayed the same. */
    unchangedObserved?: boolean;
  }>;
  tasks: {
    total: number;
    pending: number;
    blocked: number;
    in_progress: number;
    completed: number;
    failed: number;
    items: TeamTask[];
  };
  allTasksTerminal: boolean;
  deadWorkers: string[];
  nonReportingWorkers: string[];
  recommendations: string[];
  performance: {
    list_tasks_ms: number;
    worker_scan_ms: number;
    total_ms: number;
    updated_at: string;
  };
}

// ---------------------------------------------------------------------------
// Shutdown options
// ---------------------------------------------------------------------------

export interface ShutdownOptionsV2 {
  force?: boolean;
  ralph?: boolean;
  timeoutMs?: number;
  /** Refuse to operate on a replacement sharing the same team name. */
  instanceId?: TeamInstanceId;
  /** Why the team closes; recorded in the team history. */
  closedBy?: TeamClosedBy;
  /** Close only a shutdown that is already in progress. Checked under the lifecycle lock, before any state change or pane kill. */
  onlyIfShuttingDown?: boolean;
}

export type ShutdownTeamV2Result =
  | { outcome: "cleaned" }
  | {
      outcome: "preserved";
      reason:
        | "config_missing_cleanup_evidence"
        | "provider_cleanup_unverified"
        | "worker_panes_alive"
        | "worker_pane_liveness_unknown"
        | "worker_process_reaped_pane_unconfirmed"
        | "worktrees_preserved";
      workers: string[];
    }
  | {
      outcome: "failed";
      reason:
        | "tmux_cleanup_failed"
        | "worker_container_cleanup_failed"
        | "worker_remote_cleanup_failed"
        | "worktree_cleanup_failed"
        | "state_cleanup_failed";
      detail: string;
    };

interface ShutdownGateCounts {
  total: number;
  pending: number;
  blocked: number;
  in_progress: number;
  completed: number;
  failed: number;
  allowed: boolean;
}

const MONITOR_SIGNAL_STALE_MS = 30_000;

// ---------------------------------------------------------------------------
// Helper: sanitize team name
// ---------------------------------------------------------------------------

/**
 * Resolve a per-task routing assignment from the team's routing snapshot.
 *
 * Resolution order:
 *   1. Explicit `task.role` (if present) → normalize alias → snapshot lookup.
 *   2. `routeTaskToRole(subject, description, fallbackRole)` intent inference.
 *   3. Fallback to the `fallbackAgent` round-robin pick if snapshot lookup
 *      fails (role outside canonical vocabulary or snapshot missing).
 *
 * Returns the authoritative primary assignment for the selected route.
 * A missing provider binary is a startup error; routing never changes
 * providers implicitly.
 */
export function resolveTaskAssignment(
  task: { subject: string; description: string; role?: string },
  resolvedRouting: Record<
    CanonicalTeamRole,
    { primary: RoleAssignment; fallback: RoleAssignment }
  >,
  roleRoutingConfig:
    | Partial<Record<CanonicalTeamRole, TeamRoleAssignmentSpec>>
    | undefined,
  fallbackAgent: CliAgentType,
): {
  agentType: CliAgentType;
  model: string;
  reasoningEffort?: string;
  role: CanonicalTeamRole | null;
  cliHome?: CliHome;
} {
  const canonicalRoles = new Set<string>(
    CANONICAL_TEAM_ROLES as readonly string[],
  );
  const hasExplicitRole = typeof task.role === "string" && task.role.length > 0;
  const rawRole = hasExplicitRole
    ? task.role!
    : routeTaskToRole(task.subject, task.description, "executor").role;
  const normalized = normalizeDelegationRole(rawRole);
  const canonical = canonicalRoles.has(normalized)
    ? (normalized as CanonicalTeamRole)
    : null;

  if (!canonical) {
    return {
      agentType: fallbackAgent,
      model: "",
      reasoningEffort: undefined,
      role: null,
    };
  }

  // Snapshot routing only overrides the caller's CLI agentType when the user
  // has explicitly opted in — either by setting `task.role` or by configuring
  // `team.roleRouting[<canonicalRole>]` in PluginConfig. This preserves the
  // pre-patch contract: `/team N:codex ...` stays on codex when config has no
  // per-role routing, even if the task text incidentally mentions "reviewer".
  const hasConfigForRole = !!getRoleRoutingSpec(
    roleRoutingConfig as
      | Record<string, TeamRoleAssignmentSpec | undefined>
      | undefined,
    canonical,
  );
  if (!hasExplicitRole && !hasConfigForRole) {
    return {
      agentType: fallbackAgent,
      model: "",
      reasoningEffort: undefined,
      role: canonical,
    };
  }

  // Explicit provider + explicit role with NO per-role routing config: the user
  // named the provider directly on the worker spec (e.g. `1:antigravity:executor`
  // or `1:gemini:reviewer`), so honor that provider and treat the role as the
  // prompt role, not a routing key. Without this, an explicit role would always
  // opt into resolved_routing, whose default executor primary is Claude — silently
  // launching Claude instead of the requested CLI provider. When `team.roleRouting`
  // *is* configured for the role, that deliberate config still wins (below).
  if (hasExplicitRole && !hasConfigForRole && fallbackAgent !== "claude") {
    return {
      agentType: fallbackAgent,
      model: "",
      reasoningEffort: undefined,
      role: canonical,
    };
  }

  const pair = resolvedRouting[canonical];
  if (!pair) {
    return {
      agentType: fallbackAgent,
      model: "",
      reasoningEffort: undefined,
      role: canonical,
    };
  }

  // A routed provider is authoritative. Missing or untrusted binaries fail later
  // before any worker launch instead of silently changing provider identity.
  const chosen = pair.primary;
  return {
    agentType: chosen.provider as CliAgentType,
    model: chosen.model,
    reasoningEffort: chosen.reasoningEffort,
    role: canonical,
    ...(chosen.cliHome ? { cliHome: chosen.cliHome } : {}),
  };
}

// ---------------------------------------------------------------------------
// Helper: retain the original pane ownership binding
// ---------------------------------------------------------------------------

function tmuxServerIdentityForTarget(
  providerTarget: string,
  identity: TmuxServerIdentity | undefined,
): TmuxServerIdentity | undefined {
  if (
    providerTarget.startsWith("cmux:") ||
    isHerdrSessionTarget(providerTarget)
  )
    return undefined;
  if (!isValidTmuxServerIdentity(identity)) return undefined;
  return identity;
}

function requireTmuxServerIdentity(
  providerTarget: string,
  identity: TmuxServerIdentity | undefined,
): TmuxServerIdentity | undefined {
  if (
    providerTarget.startsWith("cmux:") ||
    isHerdrSessionTarget(providerTarget)
  )
    return undefined;
  if (!isValidTmuxServerIdentity(identity))
    throw new Error("tmux_server_identity_missing");
  return identity;
}

export function configuredPaneOwnership(
  config: TeamConfig,
  worker: Pick<WorkerInfo, "pane_id">,
): WorkerPaneOwnership | null {
  const paneId = worker.pane_id;
  const providerTarget = config.tmux_session;
  if (!paneId || !providerTarget) return null;
  // Classify through the provider-aware helper: herdr worker panes (wN:pM)
  // must never be adopted as cmux surfaces, or owned liveness and teardown
  // dispatch to the wrong backend.
  const provider = providerForTeamTarget(providerTarget, paneId);
  const identity =
    provider === "tmux"
      ? tmuxServerIdentityForTarget(providerTarget, config.tmux_server_identity)
      : undefined;
  if (provider === "tmux" && !identity) return null;
  return {
    provider,
    providerTarget,
    paneId,
    splitTarget: "",
    leaderPaneId: config.leader_pane_id ?? "",
    reservedPaneIds: config.workers
      .filter((candidate) => candidate.pane_id && candidate.pane_id !== paneId)
      .map((candidate) => candidate.pane_id as string),
    source: "adopted",
    ...(identity ? { tmuxServerIdentity: identity } : {}),
  };
}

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

/**
 * The two halves of the opt-in tree kill (OMC_TEAM_KILL_PANE_TREE) for a rollback that retires a launch attempt and then kills the pane: `read`
 * is the last argument of retireAndCleanupCurrentWorkerLaunchAttempt, which runs it right before the provider is terminated, and `terminate` runs
 * first in the cleanup, before anything asks whether the pane is still alive. A descendant that left the provider's process group is no longer
 * below the pane's root once the provider is gone, and the kill of the pane reads the tree only after that. The tree is read only of a pane that
 * the kill of the pane would not refuse (not the pane of the leader, not a reserved one, one that shows to be a pane of the team when it is read:
 * readWorkerPaneProcessTree) and, when `proved` is given, that it also proves to be the pane of the team in that way; what is not read is
 * not signalled.
 */
export function paneTreeFence(
  ownership: WorkerPaneOwnership | null | undefined,
  proved?: () => Promise<boolean>,
): {
  read: (persisted?: unknown) => Promise<unknown>;
  terminate: () => Promise<PaneTreeTermination[]>;
} {
  let trees: PaneProcessTree[] = [];
  return {
    read: async (persisted?: unknown) => {
      // what an earlier run (or the caller, before the requests to exit) persisted is kept: the provider may be gone. The pane is read again
      // all the same: the provider may still be live (its termination failed) and have started descendants since.
      // (a capture left by a run with the switch on is not used with it off: nothing is signalled then)
      const kept = paneTreeKillEnabled() ? revivePaneTrees(persisted) : [];
      let fresh: PaneProcessTree | null = null;
      if (
        paneTreeKillEnabled() &&
        ownership?.tmuxServerIdentity &&
        (!proved || (await proved()))
      )
        fresh = await readWorkerPaneProcessTree(ownership);
      const same = (a: PaneProcessTree, b: PaneProcessTree) =>
        JSON.stringify(serializePaneTree(a)) === JSON.stringify(serializePaneTree(b));
      trees = fresh && !kept.some((tree) => same(tree, fresh)) ? [...kept, fresh] : kept;
      return trees.length > kept.length ? trees.map(serializePaneTree) : undefined;
    },
    terminate: async () => {
      const results: PaneTreeTermination[] = [];
      for (const tree of trees) results.push(await terminatePaneProcessTree(tree));
      return results;
    },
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

/**
 * The pane a worker last held: its own pane_id, or, while it is parked and stopped, the pane it was parked with.
 * A stopped worker's parked pane is the only pane recovery may check for it; its ownership is still proven before any pane is touched.
 */
function recordedPaneId(
  worker: Pick<WorkerInfo, "pane_id" | "parked">,
): string | undefined {
  return worker.pane_id ?? worker.parked?.pane_id;
}

/**
 * A team that is stopping, partly stopped or asleep is busy with its sleep. A waking team is not blocked here.
 */
export function teamSleepBlocksRecovery(config: TeamConfig): boolean {
  const phase = config.sleep?.phase;
  return phase === "stopping" || phase === "partial" || phase === "asleep";
}

/**
 * Whether a sleep holds its workers stopped on purpose. A stopping or waking sleep whose owner is dead holds nothing: its workers are
 * not stopped on purpose, so the wait reports the interrupted sleep instead of reading them as dead workers to reassign.
 */
export function sleepStopsWorkers(config: TeamConfig): boolean {
  const sleep = config.sleep;
  if (sleep === undefined) return false;
  if (sleep.phase === "stopping" || sleep.phase === "waking") return !isProcessIdentityDead(sleep.owner);
  return true;
}

/**
 * A team that is stopping or waking is still in its sleep, and shutdown waits for it while the owner of that sleep is alive.
 * A dead owner blocks nothing; an owner whose identity cannot be checked counts as alive.
 */
function teamSleepBlocksShutdown(config: TeamConfig): boolean {
  const sleep = config.sleep;
  if (!sleep || (sleep.phase !== "stopping" && sleep.phase !== "waking")) return false;
  return !isProcessIdentityDead(sleep.owner);
}

/**
 * A worker parked without a pane_id is stopped: no provider runs for it, and its old pane number may now belong to another pane.
 */
function isStoppedParkedWorker(worker: Pick<WorkerInfo, "pane_id" | "parked">): boolean {
  return worker.parked !== undefined && !worker.pane_id;
}

/**
 * Recovery only treats a positively dead provider as dead.  A live provider
 * remains protected even when its pane has disappeared, and unknown evidence
 * never authorizes replacement.
 */
async function getWorkerExecutionLiveness(
  teamName: string,
  cwd: string,
  instanceId: TeamInstanceId | undefined,
  worker: Pick<
    WorkerInfo,
    "name" | "pane_id" | "parked" | "worker_cli" | "launch_attempt_id"
  > & {
    launch_descriptor?: WorkerLaunchDescriptor;
  },
  teamConfig?: Pick<TeamConfig, "host_boot">,
): Promise<WorkerPaneLiveness> {
  const nowBoot = hostBootNow();
  const providerLiveness = await getWorkerProviderLiveness(
    teamName,
    cwd,
    instanceId,
    {
      name: worker.name,
      pane_id: recordedPaneId(worker),
      worker_cli: worker.worker_cli,
      launch_attempt_id: worker.launch_attempt_id,
      launch_descriptor: worker.launch_descriptor,
    },
    {
      // A team whose host restarted cannot still run the recorded pre-reboot provider;
      // prove it ended with that boot by its launch-bound boot id before the provider probe sees a reused pid.
      earlierBoot: teamConfig !== undefined && isTeamFromEarlierBoot(teamConfig, nowBoot),
    },
  );
  return providerLiveness;
}

function isTeamInstanceBoundaryError(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return (
    (typeof code === "string" && code.startsWith("team_instance_")) ||
    message.startsWith("team_instance_")
  );
}

/**
 * A worker status whose state or timestamp is not a string, or whose task id is neither a string nor absent, cannot be compared or
 * stored. It reads as unknown for that worker only, the same as a status file that is missing. A missing or null updated_at reads as
 * "" and a null current_task_id as absent: the worker bootstrap asks for a blocked status that carries no timestamp.
 */
function stringFieldsOrUnknownStatus(status: WorkerStatus): WorkerStatus {
  if (typeof status.state !== "string") return { state: "unknown", updated_at: "" };
  const updatedAt = status.updated_at ?? "";
  const currentTaskId = status.current_task_id ?? undefined;
  if (
    typeof updatedAt !== "string" ||
    (currentTaskId !== undefined && typeof currentTaskId !== "string")
  )
    return { state: "unknown", updated_at: "" };
  return { ...status, updated_at: updatedAt, current_task_id: currentTaskId };
}

function isFreshTimestamp(
  value: string | undefined,
  maxAgeMs: number = MONITOR_SIGNAL_STALE_MS,
): boolean {
  if (typeof value !== "string" || value === "") return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return Date.now() - parsed <= maxAgeMs;
}

function findOutstandingWorkerTask(
  worker: WorkerInfo,
  taskById: Map<string, TeamTask>,
  inProgressByOwner: Map<string, TeamTask[]>,
): TeamTask | null {
  if (typeof worker.assigned_tasks === "object") {
    for (const taskId of worker.assigned_tasks) {
      const task = taskById.get(taskId);
      if (
        task &&
        (task.status === "pending" || task.status === "in_progress")
      ) {
        return task;
      }
    }
  }
  const owned = inProgressByOwner.get(worker.name) ?? [];
  return owned[0] ?? null;
}

function getTaskDependencyIds(task: TeamTask): string[] {
  return task.depends_on ?? task.blocked_by ?? [];
}

function getMissingDependencyIds(
  task: TeamTask,
  taskById: Map<string, TeamTask>,
): string[] {
  return getTaskDependencyIds(task).filter(
    (dependencyId) => !taskById.has(dependencyId),
  );
}

type StartTeamTaskInput = StartTeamV2Config["tasks"][number];

function taskInputDependencyIds(
  task: StartTeamTaskInput,
  taskIndex: number,
): string[] {
  return [...validateTaskDependencies({ ...task, id: String(taskIndex + 1) })];
}

/**
 * Validate the complete initial task graph before creating team state,
 * worktrees, panes, or provider launch attempts.
 */
function validateStartTaskDependencies(
  tasks: readonly StartTeamTaskInput[],
): Map<number, string[]> {
  const dependencyByIndex = new Map<number, string[]>();
  const taskCount = tasks.length;
  for (let index = 0; index < taskCount; index++) {
    const task = tasks[index];
    if (!task || typeof task !== "object")
      throw new Error("invalid_task_dependencies");
    const dependencies = taskInputDependencyIds(task, index);
    for (const dependencyId of dependencies) {
      const dependencyIndex = Number(dependencyId) - 1;
      if (
        !Number.isSafeInteger(dependencyIndex) ||
        dependencyIndex < 0 ||
        dependencyIndex >= taskCount
      ) {
        throw new Error(
          `invalid_task_dependency:task-${index + 1}:${dependencyId}`,
        );
      }
    }
    dependencyByIndex.set(index, dependencies);
  }

  const visiting = new Set<number>();
  const visited = new Set<number>();
  const visit = (index: number): void => {
    if (visiting.has(index))
      throw new Error(`cyclic_task_dependency:task-${index + 1}`);
    if (visited.has(index)) return;
    visiting.add(index);
    for (const dependencyId of dependencyByIndex.get(index) ?? [])
      visit(Number(dependencyId) - 1);
    visiting.delete(index);
    visited.add(index);
  };
  for (let index = 0; index < taskCount; index++) visit(index);
  return dependencyByIndex;
}

// ---------------------------------------------------------------------------
// StartTeam V2 — create state, spawn workers, write initial dispatch requests
// ---------------------------------------------------------------------------

export interface StartTeamV2Config {
  teamName: string;
  /** Caller-supplied identity (CLI/MCP); direct callers may omit it. */
  instanceId?: TeamInstanceId;
  workerCount: number;
  agentTypes: string[];
  tasks: Array<{
    subject: string;
    description: string;
    owner?: string;
    blocked_by?: string[];
    depends_on?: string[];
    role?: string;
    delegation?: TeamTaskDelegationPlan;
    /** Startup routing reads `metadata.risk`; other keys are not persisted. */
    metadata?: Record<string, unknown>;
  }>;
  cwd: string;
  newWindow?: boolean;
  workerRoles?: string[];
  roleName?: string;
  rolePrompt?: string;
  /** Per-role overlay prompts. Mixed-role launches look up by worker role. */
  rolePromptByRole?: Record<string, string>;
  /**
   * Repositories of a multi-repository team, by folder name under the `.omc-workspace` folder. Each worker folder gets one
   * copy of each. Absent: a worker folder is one worktree, unless worker copies are on outside git and the marker lists `repos`.
   */
  repos?: string[];
  /**
   * Optional pre-loaded plugin config. When omitted, `loadConfig()` is called
   * at startup. Exposed so callers (tests, bridges) can inject a config.
   * The resolved routing snapshot derived from this config is persisted to
   * `TeamConfig.resolved_routing` and is IMMUTABLE for the team's lifetime —
   * subsequent edits to the on-disk config do NOT affect an already-started
   * team (stickiness guarantee per plan AC-10 / R11).
   */
  pluginConfig?: PluginConfig;
  /**
   * v2-only: when true, start the merge orchestrator. Forces worktreeMode to
   * 'named' (worker branches must exist) and rejects 'main'/'master' leader
   * branch. See merge-orchestrator.ts.
   */
  autoMerge?: boolean;
  /**
   * Hosts of remote workers: entry i is the host of worker-(i+1), undefined for a local worker. `name` is an entry of the
   * user ssh registry; `workspace` is the absolute worker folder on that host, else the registry entry's `root`.
   */
  workerHosts?: Array<{ name: string; workspace?: string } | undefined>;
}

// ---------------------------------------------------------------------------
// V2 task instruction builder — CLI API lifecycle, NO done.json
// ---------------------------------------------------------------------------

/**
 * Build the initial task instruction for v2 workers.
 * Workers use `omc team api` CLI commands for all lifecycle transitions.
 */
export function buildV2TaskInstruction(
  teamName: string,
  workerName: string,
  task: { subject: string; description: string },
  taskId: string,
  agentType: CliAgentType,
  cliOutputContract?: string,
  prFlowBaseBranch?: string,
  transport?: WorkerTransport,
): string {
  const claimTaskInput = { team_name: teamName, task_id: taskId, worker: workerName };
  const claimTaskCommand = renderTeamApiJsonCommand(
    agentType,
    "claim-task",
    claimTaskInput,
    formatOmcCliInvocation(`team api claim-task --input '${JSON.stringify(claimTaskInput)}' --json`, {}),
  );
  // Under the team PR flow the API refuses completion without a `PR: <url>` line, so the completion command carries one. The newline
  // is a real one here: JSON.stringify writes it as the \n escape the worker sends, and the API matches the PR line at its start.
  const prResultLine = prFlowBaseBranch === undefined ? "" : "\nPR: <url>";
  const completeTaskCommand = renderTeamApiTextCommand(agentType, {
    operation: "transition-task-status",
    input: { team_name: teamName, task_id: taskId, from: "in_progress", to: "completed", claim_token: "<claim_token>" },
    field: "result",
    text: `Summary: <what changed>\nVerification: <tests/checks run>\nSubagent skip reason: worker protocol forbids nested subagents; completed focused probe in-session${prResultLine}`,
  });
  const failTaskCommand = renderTeamApiTextCommand(agentType, {
    operation: "transition-task-status",
    input: { team_name: teamName, task_id: taskId, from: "in_progress", to: "failed", claim_token: "<claim_token>" },
    field: "error",
    text: "<why it failed, what you tried>",
  });
  const persistentCursor = agentType === "cursor";
  const cursorReviewer = persistentCursor && Boolean(cliOutputContract);
  // The publication step exists only under the PR flow, and not for a reviewer: the caller passes no base for a reviewer role (see
  // prFlowPublishBase). A cursor reviewer gets none either. A task that changed no files skips the step (its own wording says so).
  const publishLines = prFlowBaseBranch === undefined || cursorReviewer
    ? []
    : [
        `4. Publish the branch as a pull request (team PR flow is on; a task that changed no files skips this step and completes without a PR line):`,
        `   - Commit: stage the task's files by path, never AGENTS.md or .claude/ (the leader's overlay), then commit.`,
        `   - Push: \`git push --no-follow-tags --no-recurse-submodules -u origin HEAD\``,
        `   - Reuse an open PR for this branch: \`gh pr view "$(git branch --show-current)"\`; when there is none, run \`gh pr create --fill --base ${shellWord(prFlowBaseBranch)}\`.`,
        `   - Never run \`gh pr merge\` and never push to the base branch; the leader merges.`,
        `   - If \`gh\` fails, send its stderr to leader-fixed and transition the task to failed.`,
      ];
  const completionStep = publishLines.length > 0 ? 5 : 4;
  const lifecycleInstructions = cursorReviewer
    ? [
        `4. Write the structured verdict from the trusted reviewer contract below when the review is complete.`,
        `5. ${renderWorkerExitContract(agentType, true)}`,
      ]
    : [
        ...publishLines,
        `${completionStep}. On completion (use claim_token from step 1):`,
        `\`\`\`bash\n${completeTaskCommand}\n\`\`\``,
        `   The result field is required for completion evidence. For broad delegated tasks, include "Subagent skip reason: <why no nested worker was needed/allowed>".`,
        `${completionStep + 1}. On failure (use claim_token from step 1):`,
        `\`\`\`bash\n${failTaskCommand}\n\`\`\``,
        persistentCursor
          ? `${completionStep + 2}. ${renderWorkerExitContract(agentType, false)}`
          : `${completionStep + 2}. ACK/progress replies are not a stop signal. Keep executing your assigned or next feasible work until the task is actually complete or failed, then transition and exit. Waiting for the answer to a question you sent is the one exception.`,
      ];
  return [
    `## REQUIRED: Task Lifecycle Commands`,
    `You MUST run these commands. Do NOT skip any step.`,
    ``,
    `1. Claim your task:`,
    `   ${claimTaskCommand}`,
    `   Save the claim_token from the response.`,
    `   Only after a successful claim may you continue. If the claim fails, do not send the startup ACK or begin work; report the failure to leader-fixed and wait for instructions.`,
    `2. Send the startup ACK from the worker overlay exactly once before work; do not resend it if already sent.`,
    `3. Do the work described below.`,
    ...lifecycleInstructions,
    ``,
    renderWorkerMessageProtocol({ teamName, workerName, agentType, transport }),
    ``,
    `## Task Assignment`,
    `Task ID: ${taskId}`,
    `Worker: ${workerName}`,
    `Subject: ${task.subject}`,
    ``,
    task.description,
    ``,
    cursorReviewer
      ? `REMINDER: ${renderWorkerExitContract(agentType, true)} Do NOT write done.json; the leader owns the terminal transition.`
      : `REMINDER: ${renderWorkerExitContract(agentType, false)} Do NOT write done.json or edit task files directly.`,
    ...(agentType === "cursor"
      ? [renderCursorWorkerGuidance(Boolean(cliOutputContract))]
      : []),
    ...(cliOutputContract ? [cliOutputContract] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// V2 worker spawning — direct tmux pane creation, no v1 delegation
// ---------------------------------------------------------------------------

interface SpawnV2WorkerOptions {
  sessionName: string;
  tmuxServerIdentity?: TmuxServerIdentity;
  leaderPaneId: string;
  existingWorkerPaneIds: string[];
  teamName: string;
  instanceId: TeamInstanceId;
  workerName: string;
  workerIndex: number;
  agentType: CliAgentType;
  launchDescriptor: WorkerLaunchDescriptor;
  task: { subject: string; description: string };
  taskId: string;
  cwd: string;
  workerCwd?: string;
  /** The worker record as persisted at start: its launch env, account home and worktree. The attempt id is added at spawn. */
  workerRecord: WorkerInfo;
  worktreePath?: string;
  autoMerge?: boolean;
  /** Base branch of the team PR flow; the task instruction then carries the publication step. */
  prFlowBaseBranch?: string;
  /**
   * Canonical role resolved from the task. When set to a reviewer role AND
   * agentType is a non-Claude provider, the CLI-worker output contract (AC-7)
   * is injected into the task instruction + startup prompt, and `output_file`
   * is populated for the completion handler.
   */
  role?: CanonicalTeamRole;
  /** The role the task names itself (task.role). It alone reaches the worker env as OMC_TEAM_ROLE, which the PreToolUse guard reads. */
  permissionRole?: CanonicalTeamRole;
  /** The read-guard decision stored as the worker record's read_guard (readGuardDecision). */
  readGuard?: boolean;
  verdictAssignmentId?: string;
  /** CLI home of the account the role names; set only for that role's worker. */
  cliHome?: CliHome;
  /** Multi-repository team: the push guard refuses in every repository, not only in the one that holds the worker folder. */
  refuseEverywhere?: boolean;
}

interface SpawnV2WorkerResult {
  paneId: string | null;
  startupAssigned: boolean;
  startupFailureReason?: string;
  claimError?: string;
  providerError?: string;
  launchAttemptId?: string;
  /**
   * Set when the CLI-worker output contract (AC-7) was injected. The
   * completion handler reads this file to parse the structured verdict.
   */
  outputFile?: string;
}

interface WorkerStartupBaseline {
  taskFingerprint: string | null;
  statusFingerprint: string;
}

export function workerTaskStartupFingerprint(task: TeamTask): string {
  return JSON.stringify({
    owner: task.owner ?? null,
    status: task.status,
    version: task.version ?? null,
    claimOwner: task.claim?.owner ?? null,
    claimToken: task.claim?.token ?? null,
    claimLaunchAttemptId: task.claim?.launch_attempt_id ?? null,
  });
}

function workerStatusStartupFingerprint(status: WorkerStatus): string {
  return JSON.stringify({
    state: status.state,
    currentTaskId: status.current_task_id ?? null,
    reason: status.reason ?? null,
    updatedAt: status.updated_at,
    launchAttemptId: status.launch_attempt_id ?? null,
  });
}

function hasWorkerStatusProgress(
  status: WorkerStatus,
  taskId: string,
): boolean {
  if (status.current_task_id === taskId) return true;
  return ["working", "blocked", "done", "failed"].includes(status.state);
}

async function readWorkerStartupTask(
  teamName: string,
  taskId: string,
  cwd: string,
): Promise<TeamTaskV2 | null> {
  try {
    return JSON.parse(
      await readFile(
        absPath(cwd, TeamPaths.taskFile(teamName, taskId)),
        "utf-8",
      ),
    ) as TeamTaskV2;
  } catch {
    return null;
  }
}

async function captureWorkerStartupBaseline(
  teamName: string,
  workerName: string,
  taskId: string,
  cwd: string,
): Promise<WorkerStartupBaseline> {
  const [task, status] = await Promise.all([
    readWorkerStartupTask(teamName, taskId, cwd),
    readWorkerStatus(teamName, workerName, cwd),
  ]);
  return {
    taskFingerprint: task ? workerTaskStartupFingerprint(task) : null,
    statusFingerprint: workerStatusStartupFingerprint(status),
  };
}

export async function hasCurrentWorkerStartupEvidence(
  teamName: string,
  workerName: string,
  taskId: string,
  cwd: string,
  baseline: WorkerStartupBaseline,
  launchAttemptId: string,
): Promise<boolean> {
  const [task, status] = await Promise.all([
    readWorkerStartupTask(teamName, taskId, cwd),
    readWorkerStatus(teamName, workerName, cwd),
  ]);
  // A terminal transition clears `claim`, so the launch attempt of the claim
  // that finished the task is read from the task record instead.
  const claimLaunchAttemptId = task?.status === "in_progress"
    ? task.claim?.launch_attempt_id
    : task?.last_claim_launch_attempt_id;
  const currentClaim = Boolean(
    task &&
    task.owner === workerName &&
    ["in_progress", "completed", "failed"].includes(task.status) &&
    claimLaunchAttemptId === launchAttemptId &&
    workerTaskStartupFingerprint(task) !== baseline.taskFingerprint,
  );
  const currentStatus =
    status.current_task_id === taskId &&
    ["working", "blocked", "done", "failed"].includes(status.state) &&
    status.launch_attempt_id === launchAttemptId &&
    workerStatusStartupFingerprint(status) !== baseline.statusFingerprint;
  return (
    currentClaim ||
    currentStatus ||
    (await hasOwnClaimCheckpointEvidence(
      teamName,
      workerName,
      task,
      cwd,
      launchAttemptId,
    ))
  );
}

/** The runtime marks the checkpoints it writes for a stopped worker with this source. */
function isRuntimeWrittenCheckpointPayload(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { source?: unknown }).source === "omc-runtime";
}

/**
 * A checkpoint the worker published under its own current claim proves the start without any baseline. The claim must
 * belong to this worker and this launch attempt, and the checkpoint must carry the claim's token, the task's current
 * version and the worker's name. That rejects the checkpoint an adoption resumed from (it belongs to the dead claim and
 * an older version), checkpoints of an earlier attempt, and checkpoints of another worker. A checkpoint the runtime wrote
 * when a worker stopped is not the worker's own, so it proves nothing.
 */
async function hasOwnClaimCheckpointEvidence(
  teamName: string,
  workerName: string,
  task: TeamTaskV2 | null,
  cwd: string,
  launchAttemptId: string,
): Promise<boolean> {
  if (
    !task ||
    task.status !== "in_progress" ||
    task.owner !== workerName ||
    !task.claim ||
    task.claim.owner !== workerName ||
    task.claim.launch_attempt_id !== launchAttemptId
  ) {
    return false;
  }
  const selected = await selectTaskRecoveryCheckpoint(teamName, task, cwd);
  return (
    selected.ok &&
    !isRuntimeWrittenCheckpointPayload(selected.checkpoint.resume_payload) &&
    selected.checkpoint.worker_name === workerName &&
    selected.checkpoint.claim_token === task.claim.token &&
    selected.checkpoint.task_version === task.version
  );
}
export interface WorkerStartupEvidencePolicy {
  initialBudgetMs: number;
  finalRecheckBudgetMs: number;
  resubmitAttempts: number;
  resubmitBudgetMs: number;
  /** Read-only evidence recheck granted only when the owned pane was observed
   * actively working (the worker demonstrably consumed the startup trigger). */
  engagedPaneRecheckBudgetMs: number;
}

const WORKER_STARTUP_EVIDENCE_POLL_INTERVAL_MS = 250;
const WORKER_STARTUP_EVIDENCE_POLICIES: Readonly<
  Record<BuiltinAgentType, WorkerStartupEvidencePolicy>
> = {
  // Claude's interactive transport can lose a submit, so retain the existing
  // bounded resubmit behavior and its effective 6 + (4 * 12) poll windows.
  // An engaged pane (issue #3849: WSL2 cold starts publish first-turn claim
  // evidence well after the initial budget) gets one bounded read-only recheck
  // before teardown. Unengaged panes also receive a bounded final evidence
  // recheck and still fail closed when no worker evidence appears.
  claude: {
    initialBudgetMs: 1_250,
    finalRecheckBudgetMs: 30_000,
    resubmitAttempts: 4,
    resubmitBudgetMs: 2_750,
    engagedPaneRecheckBudgetMs: 30_000,
  },
  // External providers can be visibly ready before they publish task/status
  // evidence. Give that distinct evidence gate enough time for a cold start,
  // then perform one bounded read-only recheck without duplicating the inbox.
  gemini: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 0,
  },
  // Interactive external panes can consume the trigger while their first file
  // read is still in flight. A read-only activity probe earns one bounded
  // engaged recheck; it never resends the trigger or proves startup itself.
  codex: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 30_000,
  },
  cursor: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 30_000,
  },
  grok: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 30_000,
  },
  antigravity: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 0,
  },
  // opencode and blackbox have no recorded pane frames, so their engaged recheck budget stays 0 until one is captured.
  opencode: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 0,
  },
  blackbox: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 0,
  },
  // openhands is a one-shot `-t` run, like antigravity.
  openhands: {
    initialBudgetMs: 30_000,
    finalRecheckBudgetMs: 1_000,
    resubmitAttempts: 0,
    resubmitBudgetMs: 0,
    engagedPaneRecheckBudgetMs: 0,
  },
};

const ENGAGED_PANE_RECHECK_TIMEOUT_ENV = "OMC_TEAM_ENGAGED_PANE_RECHECK_MS";
// The engaged recheck runs while the launch-attempt fence lock is held, so the
// operator override stays clamped: a runaway value would hold stop/retire
// contention for the whole window even though containment itself stays terminal.
const MAX_ENGAGED_PANE_RECHECK_BUDGET_MS = 120_000;

function resolveEngagedPaneRecheckBudgetMs(fallback: number): number {
  const raw = process.env[ENGAGED_PANE_RECHECK_TIMEOUT_ENV];
  const value = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(
    1,
    Math.min(Math.floor(value), MAX_ENGAGED_PANE_RECHECK_BUDGET_MS),
  );
}

// A registered custom provider is an external interactive pane with no measured
// startup behaviour, so it gets the external default that the antigravity entry uses.
const CUSTOM_PROVIDER_STARTUP_EVIDENCE_POLICY: WorkerStartupEvidencePolicy = {
  initialBudgetMs: 30_000,
  finalRecheckBudgetMs: 1_000,
  resubmitAttempts: 0,
  resubmitBudgetMs: 0,
  engagedPaneRecheckBudgetMs: 0,
};

export function getWorkerStartupEvidencePolicy(
  agentType: CliAgentType,
  transport?: WorkerTransport,
): WorkerStartupEvidencePolicy {
  // An ACP worker's pane is read by its busy line, so it gets the Codex window with its engaged recheck.
  const policy =
    transport === "acp"
      ? WORKER_STARTUP_EVIDENCE_POLICIES.codex
      : isBuiltinAgentType(agentType)
        ? WORKER_STARTUP_EVIDENCE_POLICIES[agentType]
        : CUSTOM_PROVIDER_STARTUP_EVIDENCE_POLICY;
  return {
    ...policy,
    engagedPaneRecheckBudgetMs: resolveEngagedPaneRecheckBudgetMs(
      policy.engagedPaneRecheckBudgetMs,
    ),
  };
}

export async function waitForStartupEvidenceBudget(
  hasEvidence: () => Promise<boolean>,
  budgetMs: number,
  delayMs = WORKER_STARTUP_EVIDENCE_POLL_INTERVAL_MS,
  providerExited?: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  for (;;) {
    if (await hasEvidence()) return true;
    // An exited provider can write no further evidence. Evidence is read again after the exit is confirmed, since the provider may have written it while that check ran.
    if (providerExited && (await providerExited())) return hasEvidence();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(delayMs, remainingMs)),
    );
  }
}

async function waitForWorkerStartupEvidence(
  teamName: string,
  workerName: string,
  taskId: string,
  cwd: string,
  baseline: WorkerStartupBaseline,
  launchAttemptId: string,
  budgetMs: number,
  providerExited?: () => Promise<boolean>,
): Promise<boolean> {
  return waitForStartupEvidenceBudget(
    () =>
      hasCurrentWorkerStartupEvidence(
        teamName,
        workerName,
        taskId,
        cwd,
        baseline,
        launchAttemptId,
      ),
    budgetMs,
    WORKER_STARTUP_EVIDENCE_POLL_INTERVAL_MS,
    providerExited,
  );
}

async function waitForWorkerStatusTransition(
  teamName: string,
  workerName: string,
  cwd: string,
  baselineFingerprint: string,
  launchAttemptId: string,
  budgetMs: number,
  providerExited?: () => Promise<boolean>,
): Promise<boolean> {
  return waitForStartupEvidenceBudget(
    async () => {
      const status = await readWorkerStatus(teamName, workerName, cwd);
      return (
        status.state !== "unknown" &&
        status.launch_attempt_id === launchAttemptId &&
        workerStatusStartupFingerprint(status) !== baselineFingerprint
      );
    },
    budgetMs,
    250,
    providerExited,
  );
}
/**
 * Settle worker startup evidence under a provider-aware policy.
 *
 * The resubmit loop exists to recover a lost interactive submit. When the probe
 * reports `pane_busy`, the owned worker demonstrably consumed the trigger and is
 * actively working, so resubmitting would duplicate the inbox and stopping the
 * wait would tear down a healthy provider (issue #3849). In that case the loop
 * stops resubmitting and one bounded read-only engaged-pane recheck runs before
 * the caller's fail-closed teardown. `paneBusy` records that observation and is
 * not startup success. Panes that are idle, wrong, or dead never earn that
 * recheck and keep the existing fast failure path.
 */
export async function settleStartupEvidence(
  policy: WorkerStartupEvidencePolicy,
  waitForCurrentEvidence: (budgetMs: number) => Promise<boolean>,
  resubmit?: () => Promise<StartupInboxResubmitOutcome>,
  probeActivity?: () => Promise<StartupPaneActivity>,
): Promise<{ settled: boolean; paneBusy: boolean }> {
  let settled = await waitForCurrentEvidence(policy.initialBudgetMs);
  let engagedPane = false;
  for (
    let attempt = 1;
    !settled && resubmit && attempt <= policy.resubmitAttempts;
    attempt++
  ) {
    const outcome = await resubmit();
    if (outcome === "pane_busy") {
      engagedPane = true;
      break;
    }
    if (outcome !== "resubmitted") break;
    settled = await waitForCurrentEvidence(policy.resubmitBudgetMs);
  }
  if (!settled && !engagedPane && probeActivity) {
    try {
      engagedPane = (await probeActivity()) === "busy";
    } catch {
      // A failed activity observation must not turn an unverified pane into
      // startup evidence or extend the fail-closed path.
    }
  }
  if (!settled) {
    settled = await waitForCurrentEvidence(
      engagedPane
        ? policy.engagedPaneRecheckBudgetMs
        : policy.finalRecheckBudgetMs,
    );
  }
  return { settled, paneBusy: engagedPane };
}

function startupEvidenceMissingReason(
  paneBusy: boolean,
  agentType?: CliAgentType,
): string {
  const base = agentType
    ? `${agentType}_startup_evidence_missing`
    : "worker_startup_evidence_missing";
  return paneBusy ? `${base}_pane_busy` : base;
}

async function startupEvidenceFailureReason(
  context: StartupPaneContext,
  paneBusy: boolean,
  agentType?: CliAgentType,
): Promise<string> {
  return (await startupProviderExited(context))
    ? "provider_exited"
    : startupEvidenceMissingReason(paneBusy, agentType);
}

/** Failures of the startup wait that were found because the provider process ended. */
const PROVIDER_GONE_STARTUP_FAILURES = new Set([
  "provider_exited",
  "worker_notify_failed:provider_exited",
  "worker_startup_not_ready:provider_exited",
]);

/** Startup reasons that mean a resumed conversation did not open: the provider is alive, but never got past them. */
const RESUME_NOT_OPENED_REASONS = new Set([
  "claude_resume_choice_pending",
  "codex_resume_picker_active",
  "selector_persistent",
  "readiness_timeout",
]);

/**
 * Whether a failed startup of a resumed conversation ends the recovery attempt: the provider is gone, or it is alive and
 * stopped on a reason in RESUME_NOT_OPENED_REASONS. A reason ending in `_pane_busy` is not one of them; it keeps its
 * transient handling.
 */
export function isResumeStartupFailure(failure: string, providerGone: boolean): boolean {
  if (providerGone || failure === "worker_startup_evidence_missing") return true;
  const prefix = /^(?:worker_notify_failed|worker_startup_not_ready):/.exec(failure);
  return prefix !== null && RESUME_NOT_OPENED_REASONS.has(failure.slice(prefix[0].length));
}

const CLAIM_ERROR_CAPTURE_MAX = 16_384;
const CLAIM_ERROR_JSON_LINES_MAX = 80;
const CLAIM_ERROR_LINE_MAX = 240;
const CLAIM_ERROR_CODES = new Set([
  "already_terminal",
  "blocked_dependency",
  "claim_conflict",
  "invalid_input",
  "operation_failed",
  "stack_base_unavailable",
  "task_blocked_after_failures",
  "task_not_found",
  "worker_not_found",
]);

function normalizePaneLine(line: string): string {
  return line
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function claimFailureSummary(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const result = value as Record<string, unknown>;
  if (result.ok !== false) return undefined;
  const error = result.error;
  const code =
    error && typeof error === "object" && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : error;
  return typeof code === "string" && CLAIM_ERROR_CODES.has(code)
    ? JSON.stringify({ ok: false, error: code })
    : undefined;
}

function singleLineClaimFailure(line: string): string | undefined {
  const textError =
    /^error operation=claim-task code=([a-z][a-z0-9_]{0,63})(?:: .*)?$/.exec(
      line,
    );
  if (textError) {
    const code = textError[1];
    return code && CLAIM_ERROR_CODES.has(code)
      ? `error operation=claim-task code=${code}`
      : undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    const envelope = parsed as Record<string, unknown>;
    if (
      envelope.operation !== "claim-task" ||
      envelope.command !== "omc team api claim-task"
    )
      return undefined;
    if (envelope.ok === false) return claimFailureSummary(envelope);
    return envelope.ok === true
      ? claimFailureSummary(envelope.data)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Pretty-printed text mode is `ok operation=claim-task` plus the data object on following lines. */
function textModeClaimFailure(
  lines: string[],
  index: number,
): string | undefined {
  if (lines[index] !== "ok operation=claim-task" || lines[index + 1] !== "{")
    return undefined;
  const collected: string[] = [];
  let collectedLength = 0;
  const end = Math.min(lines.length, index + 1 + CLAIM_ERROR_JSON_LINES_MAX);
  for (let lineIndex = index + 1; lineIndex < end; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    collectedLength += line.length + 1;
    if (collectedLength > CLAIM_ERROR_CAPTURE_MAX) return undefined;
    collected.push(line);
    try {
      return claimFailureSummary(JSON.parse(collected.join("\n")));
    } catch {
      // Ignore malformed or incomplete JSON and continue within the fixed bounds.
    }
  }
  return undefined;
}

/** Last owned-pane line that reports a claim-task failure. Pane text is not startup evidence. */
export function claimErrorLineFromPane(captured: string): string | undefined {
  const boundedCapture =
    captured.length > CLAIM_ERROR_CAPTURE_MAX
      ? captured.slice(-CLAIM_ERROR_CAPTURE_MAX)
      : captured;
  const lines = boundedCapture.split(/\r?\n/).map(normalizePaneLine);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const failure =
      textModeClaimFailure(lines, index) ??
      singleLineClaimFailure(lines[index] ?? "");
    if (failure) return failure.slice(0, CLAIM_ERROR_LINE_MAX);
  }
  return undefined;
}

export function promptModeRecoveryRequiresProgressEvidence(
  promptMode: boolean,
  continuationCount: number,
): boolean {
  return promptMode && continuationCount > 0;
}

/**
 * Whether this worker already took a task under the startup attempt: a claim it still holds, or one that reached a
 * terminal status. Either proves the start, so a replay of that attempt must not publish, signal or wait again.
 */
async function workerClaimedInStartupAttempt(
  teamName: string,
  workerName: string,
  startupAttemptId: string,
  cwd: string,
): Promise<boolean> {
  return (await teamListTasks(teamName, cwd)).some((task) => {
    if (task.owner !== workerName) return false;
    if (task.status === "in_progress")
      return task.claim?.launch_attempt_id === startupAttemptId;
    if (task.status === "completed" || task.status === "failed")
      return task.last_claim_launch_attempt_id === startupAttemptId;
    return false;
  });
}

/**
 * The pending task this worker owns and may take now: no claim or recovery reservation, every dependency
 * completed, the failure limit not reached, and no plan approval or stacked base refusing its claim. Tasks reopened
 * most recently come first, then the lowest id.
 */
export async function findPendingOwnedTask(
  teamName: string,
  workerName: string,
  cwd: string,
): Promise<TeamTask | undefined> {
  const limit = resolveTaskFailureLimit(
    (await readTeamConfig(teamName, cwd))?.task_failure_limit,
  );
  const governance = getConfigGovernance(await teamReadConfig(teamName, cwd));
  const candidates: Array<{ task: TeamTask; lastRetryAt: string | undefined }> = [];
  for (const task of await teamListTasks(teamName, cwd)) {
    if (
      task.status !== "pending" ||
      task.owner !== workerName ||
      task.claim ||
      task.recovery_reservation ||
      isTaskBlockedAfterFailures(task, limit)
    )
      continue;
    const readiness = await computeTaskReadiness(teamName, task.id, cwd, {
      readTask: teamReadTask,
    });
    if (!readiness.ready) continue;
    if (await claimRefusedForPlanApproval(teamName, cwd, governance, task))
      continue;
    if ((await teamStackBaseRefusal(teamName, task.id, cwd)) !== undefined)
      continue;
    const retries = readTaskFailureRecord(task).retries;
    const lastRetryAt = retries.reduce<string | undefined>(
      (latest, retry) => (latest === undefined || retry.at > latest ? retry.at : latest),
      undefined,
    );
    candidates.push({ task, lastRetryAt });
  }
  candidates.sort((a, b) => {
    if (a.lastRetryAt !== b.lastRetryAt) {
      if (a.lastRetryAt === undefined) return 1;
      if (b.lastRetryAt === undefined) return -1;
      return a.lastRetryAt > b.lastRetryAt ? -1 : 1;
    }
    return Number(a.task.id) - Number(b.task.id);
  });
  return candidates[0]?.task;
}

/** Kill an owned pane a launch would have used, and report whether its termination is proven. */
async function settleOwnedPaneTermination(
  ownership: WorkerPaneOwnership,
): Promise<boolean> {
  try {
    await killOwnedWorkerPane(ownership);
    return (await getOwnedWorkerLiveness(ownership)) === "dead";
  } catch {
    return false;
  }
}

async function cleanupProvenUnspawnedPane(
  ownership: WorkerPaneOwnership,
): Promise<boolean> {
  try {
    if ((await getOwnedWorkerLiveness(ownership)) === "dead") return true;
  } catch {
    // Fall through to the explicit stop.
  }
  return settleOwnedPaneTermination(ownership);
}

async function applyRequiredLayoutBeforeOwnedLaunch(
  sessionName: string,
  ownership: WorkerPaneOwnership,
  workerName: string,
): Promise<void> {
  try {
    await applyMainVerticalLayout(sessionName, {
      required: true,
      ...(ownership.tmuxServerIdentity
        ? { tmuxServerIdentity: ownership.tmuxServerIdentity }
        : {}),
    });
  } catch (error) {
    // Preserve the layout failure unless pane cleanup cannot be verified.
    if (!(await settleOwnedPaneTermination(ownership))) {
      const cleanupError = new Error(
        `worker_layout_cleanup_unverified:${workerName}:${ownership.paneId}`,
      );
      (cleanupError as Error & { cause?: unknown }).cause = error;
      throw cleanupError;
    }
    throw error;
  }
}


interface UnresolvedStartupLaunch {
  name: string;
  paneId: string;
  launchAttemptId?: string;
  provider: CliAgentType;
  provenUnspawned?: boolean;
}

type StartupLaunchError = Error & {
  unresolvedLaunch?: UnresolvedStartupLaunch;
};

/**
 * `spawnOwnedWorkerInPane` deliberately throws when its own cleanup cannot
 * prove termination. Recover the durable current-pointer identity so startup
 * rollback can retain that launch instead of disposing the whole instance.
 */
async function readUnresolvedStartupLaunch(
  opts: SpawnV2WorkerOptions,
  paneId: string,
): Promise<UnresolvedStartupLaunch | null> {
  const currentPath = absPath(
    opts.cwd,
    TeamPaths.workerLaunchCurrent(opts.teamName, opts.workerName),
  );
  try {
    const record = JSON.parse(await readFile(currentPath, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      record.instance_id !== opts.instanceId ||
      record.team_name !== opts.teamName ||
      record.worker_name !== opts.workerName ||
      record.provider !== opts.agentType ||
      record.pane_id !== paneId ||
      typeof record.attempt_id !== "string" ||
      typeof record.pane_id !== "string"
    )
      return null;
    const attempt = await loadWorkerLaunchAttempt({
      cwd: opts.cwd,
      teamName: opts.teamName,
      instanceId: opts.instanceId,
      workerName: opts.workerName,
      paneId: record.pane_id,
      provider: opts.agentType,
      attemptId: record.attempt_id,
      runtimeCliPath: resolveRuntimeCliPath(),
    });
    return attempt
      ? {
          name: opts.workerName,
          paneId: attempt.pane_id,
          launchAttemptId: attempt.attempt_id,
          provider: attempt.provider,
        }
      : null;
  } catch {
    return null;
  }
}

const REMOTE_LINK_POLL_MS = 500;

/** The time limits of a remote start: the link must come up within `linkMs`, then the host has `startMs` to report the agent started. */
export interface RemoteStartLimits {
  linkMs: number;
  startMs: number;
}

/** The limits of a real remote start. Tests pass short limits instead of waiting for these. */
export const REMOTE_START_LIMITS: RemoteStartLimits = { linkMs: 60_000, startMs: 180_000 };

/**
 * How a remote start ended: `started` once the host reports the agent past its startup screens and given its prompt; `ended` when the
 * panel ended this attempt, with the host's reason when it gave one; `timeout` when a limit ran out first.
 */
export type RemoteStartOutcome =
  | { outcome: "started" }
  | { outcome: "ended"; reason: string | null }
  | { outcome: "timeout" };

/**
 * Waits for the host to start the agent of a remote worker. The link must show this launch attempt connected within `linkMs`; the host
 * then has `startMs` to report it started. A reconnecting link is waited for, and does not end the start.
 */
export async function waitForRemoteStart(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string,
  limits: RemoteStartLimits,
): Promise<RemoteStartOutcome> {
  let deadline = Date.now() + limits.linkMs;
  let connected = false;
  for (;;) {
    const link = await readRemoteLink(teamName, workerName, cwd);
    if (link !== null && link.launch_attempt_id === launchAttemptId) {
      // An ended link keeps `started` as the record of its run. The bridge writes `run_exit` when the run ended after the agent started, so
      // such a run is a start; any other end is a failed start.
      if (link.started === true && (link.state !== "ended" || link.run_exit !== undefined)) return { outcome: "started" };
      if (link.state === "ended") return { outcome: "ended", reason: link.last_error };
      if (!connected && link.state === "connected") {
        connected = true;
        deadline = Date.now() + limits.startMs;
      }
    }
    if (Date.now() >= deadline) return { outcome: "timeout" };
    await new Promise((resolve) => setTimeout(resolve, REMOTE_LINK_POLL_MS));
  }
}

/** Writes what a remote copy's finish reports: its warnings, and where unsaved work was kept on the host. */
function reportRemoteFinalize(worker: WorkerInfo, finalized: RemoteFinalizeResult): void {
  for (const warning of finalized.warnings)
    process.stderr.write(`[team/runtime-v2] ${warning}\n`);
  if (finalized.outcome === "kept")
    process.stderr.write(keptCopyNotice(worker.remote?.host, finalized.path, finalized.reason));
}

/** The startup reason of a remote start that did not report the agent started. */
export function remoteStartFailureReason(outcome: Exclude<RemoteStartOutcome, { outcome: "started" }>): string {
  if (outcome.outcome === "timeout") return "startup_ack_timeout";
  return `worker_startup_not_ready:${outcome.reason ?? "remote_agent_ended"}`;
}

/**
 * The startup reason of a remote worker whose startup evidence did not arrive. A link that ended with the host's reason names it, and a
 * reconnecting link is an ack timeout; otherwise the fallback decides. A link that shows the agent started is not read this way: its end
 * or reconnect does not say why the start failed, so the fallback decides.
 */
export async function remoteEvidenceFailureReason(
  teamName: string,
  workerName: string,
  cwd: string,
  launchAttemptId: string,
  fallback: () => Promise<string>,
): Promise<string> {
  const link = await readRemoteLink(teamName, workerName, cwd);
  if (link !== null && link.launch_attempt_id === launchAttemptId && link.started !== true) {
    if (link.state === "ended" && link.last_error !== null) return `worker_startup_not_ready:${link.last_error}`;
    if (link.state === "reconnecting") return "startup_ack_timeout";
  }
  return fallback();
}

/**
 * Sets the fields of a recovery's remote.json that the host reads when the panel starts: the launch attempt a reattach expects, and the
 * conversation to resume. A field the recovery does not set is removed, so a replace never carries the expectation of an earlier reattach.
 */
export function writeRecoveryRemoteSpec(
  leaderCwd: string,
  teamName: string,
  workerName: string,
  fields: { expect_attempt_id?: string; resume_session_id?: string },
): void {
  const path = remoteSpecPath(leaderCwd, teamName, workerName);
  const spec: RemoteLaunchSpec = { ...readRemoteSpec(path) };
  delete spec.expect_attempt_id;
  delete spec.resume_session_id;
  writeRemoteSpec(path, { ...spec, ...fields });
}

/**
 * Creates the copy of a remote worker on its host, and writes the remote.json that its panel reads. Nothing starts on the host here:
 * the agent starts when the panel attaches. The returned descriptor runs the panel, and the remote record goes to the worker.
 */
async function prepareRemoteWorkerStart(input: {
  leaderCwd: string;
  teamName: string;
  instanceId: string;
  target: RemoteWorkerTarget;
  probe: RemoteWorkerProbe;
  initialPrompt: string | undefined;
}): Promise<{ descriptor: WorkerLaunchDescriptor; remote: NonNullable<WorkerInfo["remote"]> }> {
  const { leaderCwd, teamName, target, probe, initialPrompt } = input;
  const workerId = remoteWorkerId(teamName, target.worker, input.instanceId);
  const prepareSpec: RemoteWorkerPrepareSpec = {
    repo: target.workspace,
    team: teamName,
    worker: target.worker,
    worker_id: workerId,
    agent: target.agent,
    model: target.model,
    effort: target.effort,
    role: target.role,
    ...(initialPrompt !== undefined ? { initial_prompt: initialPrompt } : {}),
  };
  const baseCommit = await prepareRemoteWorker(leaderCwd, target.host, prepareSpec, probe);
  const specPath = remoteSpecPath(leaderCwd, teamName, target.worker);
  writeRemoteSpec(specPath, {
    ...prepareSpec,
    host: target.host.name,
    host_id: probe.host_id,
    base_commit: baseCommit,
  });
  return {
    descriptor: buildRemoteLaunchDescriptor(target.agent, target.model, specPath),
    remote: { host: target.host.name, workspace: target.workspace, worker_id: workerId },
  };
}

/**
 * Spawn a single v2 worker in a tmux pane.
 * Writes CLI API inbox (no done.json), waits for ready, sends inbox path.
 */
async function spawnV2Worker(
  opts: SpawnV2WorkerOptions,
): Promise<SpawnV2WorkerResult> {
  const splitTarget =
    opts.existingWorkerPaneIds.length === 0
      ? opts.leaderPaneId
      : opts.existingWorkerPaneIds[opts.existingWorkerPaneIds.length - 1]!;
  const splitDirection =
    opts.existingWorkerPaneIds.length === 0 ? "right" : "down";
  // Issue #4261: Determine provider based on both session name and pane id format.
  // cmux's tmux-compat layer sets both TMUX and CMUX_SURFACE_ID, but the pane id is tmux-format (%...).
  // Use the same logic as verifyTeamTargetOwnership:
  // - Only use 'cmux' provider if session starts with 'cmux:' AND pane id is cmux-format (not %...).
  // - Otherwise use 'tmux' provider (including cmux with tmux-compat where paneId is %...).
  const launchProvider = providerForTeamTarget(
    opts.sessionName,
    opts.leaderPaneId,
  );
  const tmuxServerIdentity = requireTmuxServerIdentity(
    opts.sessionName,
    opts.tmuxServerIdentity,
  );
  // The herdr leader pane deliberately remains outside the team workspace
  // (createTeamSession allocates a dedicated workspace while the leader keeps
  // its own pane), so the first split target cannot be proven inside the team
  // workspace. The tab allocation itself pins the persisted workspace id, and
  // herdrCreateWorkerTab fails typed when that workspace is gone.
  const herdrLeaderSplitTarget =
    launchProvider === "herdr" && splitTarget === opts.leaderPaneId;
  if (
    !herdrLeaderSplitTarget &&
    !(await workerPaneBelongsToOwnedProviderTarget({
      provider: launchProvider,
      providerTarget: opts.sessionName,
      paneId: splitTarget,
      ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
    }))
  )
    throw new Error("worker_pane_split_target_unverified");
  // Attest before the split allocates a pane: a refusal then leaves no pane, so no launch record or pane cleanup is
  // needed for the rejected launch.
  assertWorkerBinaryAttested(
    opts.agentType,
    opts.launchDescriptor.binary_attestation,
  );
  const split = await splitTeamWorkerPaneWithEvidence(
    splitTarget,
    splitDirection,
    opts.workerCwd ?? opts.cwd,
    launchProvider,
    tmuxServerIdentity,
    undefined,
    // Allocate worker tabs in the persisted team workspace; never derive the
    // workspace from the split target, which for the first worker is the
    // leader pane living in a different workspace.
    launchProvider === "herdr"
      ? herdrWorkspaceIdFromSessionTarget(opts.sessionName)
      : undefined,
  );
  const ownershipResult = proveWorkerPaneOwnership(split, {
    providerTarget: opts.sessionName,
    leaderPaneId: opts.leaderPaneId,
    reservedPaneIds: opts.existingWorkerPaneIds,
    ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
  });
  if (!ownershipResult.ok) {
    return {
      paneId: null,
      startupAssigned: false,
      startupFailureReason: `pane_identity_${ownershipResult.reason}`,
    };
  }
  if (
    !(await workerPaneBelongsToOwnedProviderTarget({
      provider: ownershipResult.ownership.provider,
      providerTarget: ownershipResult.ownership.providerTarget,
      paneId: ownershipResult.ownership.paneId,
      ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
    }))
  )
    throw new Error(
      `worker_pane_membership_unverified:${ownershipResult.ownership.paneId}`,
    );
  const ownership = ownershipResult.ownership;
  const paneId = ownership.paneId;
  if (launchProvider === "tmux") {
    await applyRequiredLayoutBeforeOwnedLaunch(
      opts.sessionName,
      ownership,
      opts.workerName,
    );
  }
  const usePromptMode = usesPromptMode(
    opts.agentType,
    opts.launchDescriptor.transport,
  );

  const injectContract = shouldInjectContract(
    opts.role ?? null,
    opts.agentType,
  );
  const outputFile =
    injectContract && opts.role
      ? cliWorkerOutputFilePath(
          teamStateRoot(opts.cwd, opts.teamName),
          opts.workerName,
          {
            taskId: opts.taskId,
            assignmentId: opts.verdictAssignmentId,
          },
        )
      : undefined;
  const cliOutputContract =
    injectContract && opts.role && outputFile
      ? renderCliWorkerOutputContract(opts.role, outputFile)
      : undefined;
  const instruction = buildV2TaskInstruction(
    opts.teamName,
    opts.workerName,
    opts.task,
    opts.taskId,
    opts.agentType,
    cliOutputContract,
    prFlowPublishBase(opts.role, opts.prFlowBaseBranch),
    opts.launchDescriptor.transport,
  );
  const startupBaseline = await captureWorkerStartupBaseline(
    opts.teamName,
    opts.workerName,
    opts.taskId,
    opts.cwd,
  );

  // A remote worker's inbox is written before its panel starts, so the host copy receives it with the start.
  const isRemote = opts.workerRecord.remote !== undefined;
  if (usePromptMode || isRemote) {
    await composeInitialInbox(
      opts.teamName,
      opts.workerName,
      instruction,
      opts.cwd,
      cliOutputContract,
    );
  }

  const envVars: Record<string, string> = {
    ...getModelWorkerEnv(
      opts.teamName,
      opts.workerName,
      opts.agentType,
      process.env,
      opts.permissionRole,
      opts.readGuard,
    ),
    ...cliHomeEnv(opts.cliHome),
    OMC_TEAM_STATE_ROOT: teamStateRoot(opts.cwd, opts.teamName),
    OMC_TEAM_LEADER_CWD: opts.cwd,
    ...(opts.worktreePath ? { OMC_TEAM_WORKTREE_PATH: opts.worktreePath } : {}),
    ...(opts.workerCwd ? { OMC_TEAM_WORKER_CWD: opts.workerCwd } : {}),
    ...(opts.launchDescriptor.transport === "acp"
      ? { OMC_TEAM_WORKER_TRANSPORT: "acp" }
      : {}),
    ...containerForwardedEnv(process.env),
    ...(isRemote ? remotePanelConfigEnv(process.env) : {}),
  };
  Object.assign(
    envVars,
    externalWorkerPushGuardEnv({
      agentType: opts.agentType,
      cwd: opts.cwd,
      teamName: opts.teamName,
      workerName: opts.workerName,
      worktree: opts.workerCwd ?? opts.cwd,
      prFlow: envVars.OMC_TEAM_PR_FLOW === "1",
      inherited: envVars,
      refuseEverywhere: opts.refuseEverywhere === true,
    }),
  );
  if (resolveExecutionBackend(process.env) === "host") {
    Object.assign(envVars, accountPassthrough(opts.cwd, process.env));
  }
  const launchDescriptor = opts.launchDescriptor;

  if (opts.autoMerge && opts.worktreePath) {
    const cadenceContext: WorkerCadenceContext = {
      teamName: opts.teamName,
      workerName: opts.workerName,
      worktreePath: opts.worktreePath,
      agentType: opts.agentType,
      enabled: true,
    };
    const cadence = await installCommitCadence(cadenceContext);
    const poller =
      cadence.method === "fallback-poll"
        ? startFallbackPoller(opts.worktreePath, opts.workerName, opts.cwd)
        : undefined;
    registerTeamCadence(opts.teamName, cadenceContext, poller);
  }

  const paneConfig: WorkerPaneConfig = {
    teamName: opts.teamName,
    instanceId: opts.instanceId,
    workerName: opts.workerName,
    envVars,
    launchBinary: launchDescriptor.binary,
    launchArgs: [...launchDescriptor.args],
    cwd: opts.workerCwd ?? opts.cwd,
    provider: opts.agentType,
    launchBootstrapPath: resolveRuntimeCliPath(),
    launchStateCwd: opts.cwd,
    launchContext: { kind: "initial" },
    ...(launchDescriptor.binary_attestation &&
    isWorkerBinaryAttestEnabled()
      ? { binaryAttestation: launchDescriptor.binary_attestation }
      : {}),
    ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
  };
  let startupContext: StartupPaneContext;
  try {
    assertWorkerBinaryAttested(opts.agentType, launchDescriptor.binary_attestation);
    startupContext = await spawnOwnedWorkerInPane(
      opts.sessionName,
      ownership,
      paneConfig,
    );
  } catch (error) {
    const unresolvedLaunch = await readUnresolvedStartupLaunch(opts, paneId);
    if (
      unresolvedLaunch ||
      (error instanceof Error &&
        error.message.startsWith("worker_launch_cleanup_unverified"))
    ) {
      const enriched =
        error instanceof Error
          ? (error as StartupLaunchError)
          : (new Error(String(error)) as StartupLaunchError);
      enriched.unresolvedLaunch = unresolvedLaunch ?? {
        name: opts.workerName,
        paneId,
        provider: opts.agentType,
      };
      throw enriched;
    }
    if (isWorkerBinaryAttestationRefusal(error)) {
      if (!(await settleOwnedPaneTermination(ownership))) {
        const enriched =
          error instanceof Error
            ? (error as StartupLaunchError)
            : (new Error(String(error)) as StartupLaunchError);
        enriched.unresolvedLaunch = {
          name: opts.workerName,
          paneId,
          provider: opts.agentType,
          provenUnspawned: true,
        };
        throw enriched;
      }
    }
    throw error;
  }
  const inboxTriggerMessage = buildStartupInboxTrigger(
    opts.cwd,
    opts.teamName,
    opts.workerName,
    startupContext.attempt.attempt_id,
  );
  const cleanupStartedLaunch = async (reason: string): Promise<void> => {
    const fence = paneTreeFence(ownership);
    const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
      startupContext.attempt,
      reason,
      async () => {
        const results: PaneTreeTermination[] = [];
        try {
          results.push(...(await fence.terminate()));
          if ((await getOwnedWorkerLiveness(ownership)) === "dead") return true;
          const killed = await killOwnedWorkerPane(ownership);
          if (killed) results.push(killed);
          return (await getOwnedWorkerLiveness(ownership)) === "dead";
        } catch {
          return false;
        } finally {
          warnPaneTreeSurvivors(opts.workerName, results);
        }
      },
      fence.read,
    ).catch(() => false);
    // The pane kill stops only the runtime client, so the container goes too, even when the pane cleanup failed.
    const containerRemoved = (() => {
      try {
        removeWorkerContainer(launchDescriptor, opts.teamName, opts.workerName, opts.cwd);
        return true;
      } catch {
        return false;
      }
    })();
    if (!cleaned || !containerRemoved)
      throw new Error(
        `worker_startup_cleanup_unverified:${opts.workerName}:${paneId}`,
      );
  };
  const evidencePolicy = getWorkerStartupEvidencePolicy(
    opts.agentType,
    opts.launchDescriptor.transport,
  );
  const waitForCurrentEvidence = (budgetMs: number) =>
    waitForWorkerStartupEvidence(
      opts.teamName,
      opts.workerName,
      opts.taskId,
      opts.cwd,
      startupBaseline,
      startupContext.attempt.attempt_id,
      budgetMs,
      () => startupProviderExited(startupContext),
    );
  const probeActivity = startupActivitySignal(
    opts.agentType,
    opts.launchDescriptor.transport,
  )
    ? () =>
        probeStartupPaneActivity(startupContext, {
          attemptAlreadyFenced: true,
        })
    : undefined;
  const waitForBoundedStartupEvidence = (
    resubmit?: () => Promise<StartupInboxResubmitOutcome>,
  ) =>
    settleStartupEvidence(
      evidencePolicy,
      waitForCurrentEvidence,
      resubmit,
      probeActivity,
    );
  // A remote worker's start is waited for before the launch fence, so the fence is not held for the host's whole start.
  const remoteStart = isRemote
    ? await waitForRemoteStart(
        opts.teamName,
        opts.workerName,
        opts.cwd,
        startupContext.attempt.attempt_id,
        REMOTE_START_LIMITS,
      )
    : undefined;
  const remoteStartFailure =
    remoteStart !== undefined && remoteStart.outcome !== "started"
      ? remoteStartFailureReason(remoteStart)
      : undefined;
  let paneBusyEvidenceMiss = false;
  const fencedDispatch = await (async () => {
    if (remoteStartFailure !== undefined)
      return {
        ok: true as const,
        value: { ok: false as const, transport: "none" as const, reason: remoteStartFailure },
      };
    try {
      return await withWorkerLaunchAttemptFence(
        startupContext.attempt,
        async () => {
          if (
            !(await workerPaneBelongsToOwnedProviderTarget({
              provider: startupContext.ownership.provider,
              providerTarget: startupContext.ownership.providerTarget,
              paneId: startupContext.ownership.paneId,
              ...(startupContext.ownership.tmuxServerIdentity
                ? {
                    tmuxServerIdentity:
                      startupContext.ownership.tmuxServerIdentity,
                  }
                : {}),
            }))
          )
            return {
              ok: false as const,
              reason: "worker_pane_membership_unverified",
            };
          return queueInboxInstruction({
            teamName: opts.teamName,
            workerName: opts.workerName,
            workerIndex: opts.workerIndex + 1,
            paneId,
            inbox: instruction,
            triggerMessage: inboxTriggerMessage,
            cwd: opts.cwd,
            transportPreference: usePromptMode || isRemote
              ? "prompt_stdin"
              : "transport_direct",
            fallbackAllowed:
              DEFAULT_TEAM_TRANSPORT_POLICY.dispatch_mode ===
              "hook_preferred_with_fallback",
            inboxCorrelationKey: `startup:${opts.workerName}:${opts.taskId}:${startupContext.attempt.attempt_id}`,
            notify: async (_target, triggerMessage) => {
              paneBusyEvidenceMiss = false;
              // A remote worker's host typed the startup trigger once it started the agent, so only the evidence is read here.
              if (usePromptMode || isRemote) {
                const settlement = await waitForBoundedStartupEvidence();
                paneBusyEvidenceMiss =
                  !settlement.settled && settlement.paneBusy;
                if (settlement.settled)
                  return {
                    ok: true,
                    transport: "prompt_stdin" as const,
                    reason: usePromptMode ? "prompt_mode_worker_confirmed" : "worker_startup_confirmed",
                  };
                const evidenceReason = () =>
                  startupEvidenceFailureReason(
                    startupContext,
                    settlement.paneBusy,
                    usePromptMode ? opts.agentType : undefined,
                  );
                return {
                  ok: false,
                  transport: "prompt_stdin" as const,
                  reason: isRemote
                    ? await remoteEvidenceFailureReason(
                        opts.teamName,
                        opts.workerName,
                        opts.cwd,
                        startupContext.attempt.attempt_id,
                        evidenceReason,
                      )
                    : await evidenceReason(),
                };
              }

              const attempted = await deliverStartupInbox(
                startupContext,
                triggerMessage,
                {
                  attemptAlreadyFenced: true,
                  ...(opts.launchDescriptor.transport === "acp"
                    ? { readyTimeoutMs: ACP_WORKER_START_TIMEOUT_MS }
                    : {}),
                },
              );
              if (!attempted.ok) {
                return {
                  ok: false,
                  transport: "tmux_send_keys" as const,
                  reason: `worker_notify_failed:${attempted.reason}`,
                };
              }
              const settlement = await waitForBoundedStartupEvidence(
                opts.agentType === "cursor" || opts.agentType === "codex"
                  ? undefined
                  : () =>
                      retryStartupInboxSubmit(startupContext, triggerMessage, {
                        attemptAlreadyFenced: true,
                      }),
              );
              paneBusyEvidenceMiss = !settlement.settled && settlement.paneBusy;
              return settlement.settled
                ? {
                    ok: true,
                    transport: "tmux_send_keys" as const,
                    reason: "worker_startup_confirmed",
                  }
                : {
                    ok: false,
                    transport: "tmux_send_keys" as const,
                    reason: await startupEvidenceFailureReason(
                      startupContext,
                      settlement.paneBusy,
                    ),
                  };
            },
            deps: { writeWorkerInbox },
          });
        },
      );
    } catch (error) {
      try {
        await cleanupStartedLaunch("startup_dispatch_exception");
      } catch (cleanupError) {
        const enriched =
          cleanupError instanceof Error
            ? (cleanupError as StartupLaunchError)
            : (new Error(String(cleanupError)) as StartupLaunchError);
        enriched.unresolvedLaunch = {
          name: opts.workerName,
          paneId,
          launchAttemptId: startupContext.attempt.attempt_id,
          provider: startupContext.attempt.provider,
        };
        throw enriched;
      }
      throw error;
    }
  })();
  const dispatchOutcome = fencedDispatch.ok
    ? fencedDispatch.value
    : { ok: false as const, reason: "worker_launch_attempt_superseded" };
  if (!dispatchOutcome.ok) {
    const paneBusyFailureReason = startupEvidenceMissingReason(
      true,
      usePromptMode ? opts.agentType : undefined,
    );
    const claimError =
      paneBusyEvidenceMiss && dispatchOutcome.reason === paneBusyFailureReason
        ? claimErrorLineFromPane(
            await captureOwnedTeamPane(ownership, { joinWrappedLines: true }),
          )
        : undefined;
    const providerError =
      dispatchOutcome.reason === "provider_exited"
        ? await readProviderExitError(
            opts.agentType,
            startupContext.attempt.attempt_id,
            () => captureOwnedTeamPane(ownership, { joinWrappedLines: true }),
          )
        : undefined;
    try {
      await cleanupStartedLaunch("startup_dispatch_failed");
    } catch (error) {
      const enriched =
        error instanceof Error
          ? (error as StartupLaunchError)
          : (new Error(String(error)) as StartupLaunchError);
      enriched.unresolvedLaunch = {
        name: opts.workerName,
        paneId,
        launchAttemptId: startupContext.attempt.attempt_id,
        provider: startupContext.attempt.provider,
      };
      throw enriched;
    }
    // The panel of a remote worker may have started its agent on the host: the agent stops and its copy is finished before the failure is
    // reported. A failed finish throws, so the start is rolled back and the copy and the team state stay.
    if (opts.workerRecord.remote !== undefined) {
      reportRemoteFinalize(
        opts.workerRecord,
        await finalizeRemoteWorker(opts.workerRecord, {
          teamName: opts.teamName,
          cwd: opts.cwd,
        }),
      );
    }
    return {
      paneId,
      startupAssigned: false,
      startupFailureReason: dispatchOutcome.reason,
      ...(claimError ? { claimError } : {}),
      ...(providerError ? { providerError } : {}),
      launchAttemptId: startupContext.attempt.attempt_id,
    };
  }

  // Records which Codex rollout the worker runs, for a reopen later. Only a read and, when found, one record write: the
  // start result is never changed, and a failure here is found again by the next resolve.
  if (opts.agentType === "codex" && opts.launchDescriptor.transport !== "acp") {
    try {
      await resolveWorkerConversation(
        { name: opts.teamName },
        { ...opts.workerRecord, launch_attempt_id: startupContext.attempt.attempt_id },
        opts.cwd,
      );
    } catch {
      // The conversation stays unrecorded until a later resolve finds it.
    }
  }
  return {
    paneId,
    startupAssigned: true,
    launchAttemptId: startupContext.attempt.attempt_id,
    ...(outputFile ? { outputFile } : {}),
  };
}

interface PendingRecoveryPane {
  ownership: WorkerPaneOwnership;
  paneAttemptId: string;
  instanceId: TeamInstanceId;
  worker: WorkerInfo;
  agentType: CliAgentType;
  gate: RecoveryActivationGate;
  promptMode: boolean;
  startupContext?: StartupPaneContext;
  transport?: WorkerTransport;
  /** Present only for a recovery that asked to resume its conversation. */
  conversation?: RecoveryConversationDecision;
  /** Present only for the recovery of a remote worker: the way it chose. */
  remoteChoice?: RemoteRecoveryChoice;
}

/**
 * The conversation decision of a recovery that asked to resume. A resumed decision carries the session and transcript it
 * reopens; a fresh one carries the reason it starts over.
 */
type RecoveryConversationDecision =
  | {
      schema_version: 1;
      recovery_id: string;
      conversation: "resumed";
      reason: null;
      session_id: string;
      transcript_path: string | null;
    }
  | {
      schema_version: 1;
      recovery_id: string;
      conversation: "fresh";
      reason: string;
      session_id: string | null;
      transcript_path: null;
    };

/**
 * Validates a stored decision. A resumed decision has no transcript only on a remote worker, whose transcript is on its host.
 */
export function validateRecoveryConversation(
  value: unknown,
  recoveryId: string,
  remote: boolean,
): RecoveryConversationDecision {
  const record = value as Partial<RecoveryConversationDecision> | null;
  const valid =
    record?.schema_version === 1 &&
    record.recovery_id === recoveryId &&
    (record.conversation === "resumed"
      ? record.reason === null &&
        typeof record.session_id === "string" &&
        (typeof record.transcript_path === "string" ||
          (remote && record.transcript_path === null))
      : record.conversation === "fresh" &&
        typeof record.reason === "string" &&
        (record.session_id === null || typeof record.session_id === "string") &&
        record.transcript_path === null);
  if (!valid) throw new Error("invalid_persisted_state");
  return record as RecoveryConversationDecision;
}

/** Whether the worker's recorded conversation can be reopened; anything else starts fresh, with the reason. */
async function decideRecoveryConversation(
  teamName: string,
  workerName: string,
  recoveryId: string,
  worker: WorkerInfo,
  descriptor: WorkerLaunchDescriptor,
  leaderCwd: string,
): Promise<RecoveryConversationDecision> {
  const fresh = (
    reason: string,
    sessionId: string | null = null,
  ): RecoveryConversationDecision => ({
    schema_version: 1,
    recovery_id: recoveryId,
    conversation: "fresh",
    reason,
    session_id: sessionId,
    transcript_path: null,
  });
  // An ACP worker has no provider conversation to reopen: a resume argument would reach the runtime's program command.
  if (descriptor.transport === "acp") return fresh("acp_worker");
  // A container launch runs the provider inside `docker run`: a resume argument appended there would reach the runtime.
  if (containerRuntimeOfDescriptor(descriptor, containerNameFor(teamName, workerName, leaderCwd)))
    return fresh("container");
  const provider = descriptor.provider === "claude" ? "claude" : descriptor.provider === "codex" ? "codex" : null;
  if (provider === null) return fresh("provider_not_supported");
  const reopen = (
    conversation: Pick<WorkerConversation, "provider" | "session_id" | "transcript_path">,
  ): RecoveryConversationDecision => {
    // A remote worker's transcript is on its host, which checks that the conversation exists when the panel starts.
    const transcriptPath = worker.remote !== undefined ? null : locateTranscript(worker, conversation);
    if (worker.remote === undefined && transcriptPath === null)
      return fresh("transcript_missing", conversation.session_id);
    if (withConversationResume(provider, descriptor.args, conversation.session_id) === null)
      return fresh("conversation_not_recorded");
    return {
      schema_version: 1,
      recovery_id: recoveryId,
      conversation: "resumed",
      reason: null,
      session_id: conversation.session_id,
      transcript_path: transcriptPath,
    };
  };
  // The conversation a worker was parked in is the one to reopen, even after a failed recovery started a new launch.
  const parked = worker.parked?.conversation;
  if (parked) {
    if (parked.provider !== provider) return fresh("conversation_not_recorded");
    return reopen({
      provider,
      session_id: parked.session_id,
      transcript_path: parked.transcript_path,
    });
  }
  // The record of this launch, or for Codex the rollout of it, found and recorded now when the hook never wrote the record.
  const record = await resolveWorkerConversation({ name: teamName }, worker, leaderCwd);
  if (record && record.provider === provider) return reopen(record);
  const earlier = await readWorkerConversation(teamName, workerName, leaderCwd);
  if (earlier && earlier.provider === provider && earlier.launch_attempt_id !== worker.launch_attempt_id)
    return fresh("belongs_to_earlier_launch", earlier.session_id);
  return fresh("conversation_not_recorded");
}

/**
 * The decision of a recovery that asked to resume. It is written once per recovery, exclusively, so every later call reads the
 * same decision and therefore the same arguments. A record that does not validate is an error, never a different decision.
 */
async function readOrCreateRecoveryConversation(
  input: RecoverDeadWorkerOwnerInput,
  workerName: string,
  recoveryId: string,
  worker: WorkerInfo,
  descriptor: WorkerLaunchDescriptor,
  leaderCwd: string,
): Promise<RecoveryConversationDecision> {
  const remote = worker.remote !== undefined;
  const existing = await readRecoveryConversation(
    input.cwd,
    input.teamName,
    recoveryId,
    remote,
  );
  if (existing) return existing;
  const path = absPath(
    input.cwd,
    TeamPaths.recoveryConversation(input.teamName, recoveryId),
  );
  const decision = validateRecoveryConversation(
    await decideRecoveryConversation(
      input.teamName,
      workerName,
      recoveryId,
      worker,
      descriptor,
      leaderCwd,
    ),
    recoveryId,
    remote,
  );
  await mkdir(join(path, ".."), { recursive: true });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const candidateHandle = await open(candidate, "wx", 0o600);
  try {
    await candidateHandle.writeFile(JSON.stringify(decision, null, 2), "utf8");
    await candidateHandle.sync();
  } finally {
    await candidateHandle.close();
  }
  try {
    await link(candidate, path);
    return decision;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return validateRecoveryConversation(
      JSON.parse(await readFile(path, "utf8")),
      recoveryId,
      remote,
    );
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

interface RecoveryAttemptSecret {
  schema_version: 1;
  request_id: string;
  recovery_id: string;
  worker_name: string;
  replacement_generation: number;
  adoption_token: string;
  created_at: string;
}

function validateRecoveryAttemptSecret(
  value: unknown,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  replacementGeneration: number,
): RecoveryAttemptSecret {
  const secret = value as Partial<RecoveryAttemptSecret> | null;
  if (
    secret?.schema_version !== 1 ||
    secret.request_id !== input.requestId ||
    secret.recovery_id !== recoveryId ||
    secret.worker_name !== input.workerName ||
    secret.replacement_generation !== replacementGeneration ||
    typeof secret.adoption_token !== "string" ||
    secret.adoption_token.length === 0 ||
    typeof secret.created_at !== "string" ||
    !Number.isFinite(Date.parse(secret.created_at))
  ) {
    throw new Error("invalid_persisted_state");
  }
  return secret as RecoveryAttemptSecret;
}

const pendingRecoveryPanes = new Map<string, PendingRecoveryPane>();

/** Names of the launch variables a recovery's new pane does not pass on, recorded at the spawn and kept until the recovery's final result is written. */
const recoveryMissingEnvNames = new Map<string, string[]>();

/** Reasons of the verdicts a replaced remote agent left unstored, recorded when the replacement is chosen and kept until the final result is written. */
const recoveryUnstoredVerdicts = new Map<string, string[]>();

/**
 * Written before a recovery splits a pane, and again with the pane id once the split proved it. Removed once that pane is
 * dead or carried by the worker row. Until then the pane may be alive and tracked nowhere else, so the owner deadline
 * keeps the recovery active.
 */
export async function recordRecoveryPaneSplit(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
  paneId?: string,
): Promise<void> {
  await writeAtomic(
    recoveryPaneSplitPath(input, recoveryId, paneAttemptId),
    JSON.stringify({
      schema_version: 1,
      request_id: input.requestId,
      recovery_id: recoveryId,
      worker_name: input.workerName,
      pane_attempt_id: paneAttemptId,
      pane_id: paneId ?? null,
      recorded_at: new Date().toISOString(),
    }),
  );
}

// A record left behind only keeps the deadline from ending the recovery, so
// an unsafe id or a failed removal leaves it in place.
export async function clearRecoveryPaneSplit(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
): Promise<boolean> {
  try {
    const path = recoveryPaneSplitPath(input, recoveryId, paneAttemptId);
    await rm(path, {
      force: true,
    });
    unpersistedRecoveryPaneIds.delete(path);
    return true;
  } catch {
    return false;
  }
}

// A pane attempt id restored from a launch record is only known to be text.
function recoveryPaneSplitPath(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
): string {
  if (
    !isSafeRecoveryRequestId(recoveryId) ||
    !isSafeRecoveryRequestId(paneAttemptId)
  )
    throw new Error("invalid_recovery_pane_split_id");
  return absPath(
    input.cwd,
    TeamPaths.recoveryPaneSplit(input.teamName, recoveryId, paneAttemptId),
  );
}

function recoveryRefusalSettlementPath(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): string {
  if (!isSafeRecoveryRequestId(recoveryId))
    throw new Error("invalid_recovery_refusal_settlement_id");
  return absPath(
    input.cwd,
    TeamPaths.recoveryRefusalSettlement(input.teamName, recoveryId),
  );
}

async function hasRecoveryRefusalSettlement(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<boolean> {
  const path = recoveryRefusalSettlementPath(input, recoveryId);
  try {
    await readFile(path, "utf8");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function recordRecoveryRefusalSettlement(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<void> {
  const path = recoveryRefusalSettlementPath(input, recoveryId);
  await mkdir(join(path, ".."), { recursive: true });
  await writeAtomic(
    path,
    JSON.stringify(
      {
        schema_version: 1,
        request_id: input.requestId,
        recovery_id: recoveryId,
        worker_name: input.workerName,
        recorded_at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

async function clearRecoveryRefusalSettlement(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<void> {
  await rm(recoveryRefusalSettlementPath(input, recoveryId), {
    force: true,
  }).catch(() => undefined);
}

async function recordRecoveryPaneSplitPaneIdFailure(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
  paneId: string,
): Promise<void> {
  const recordedAt = Date.now();
  const path = absPath(
    input.cwd,
    TeamPaths.recoveryPaneRollbackFailure(
      input.teamName,
      recoveryId,
      paneAttemptId,
      recordedAt,
    ),
  );
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  await mkdir(join(path, ".."), { recursive: true });
  const handle = await open(candidate, "wx", 0o600);
  try {
    await handle.writeFile(
      JSON.stringify(
        {
          schema_version: 1,
          team_name: input.teamName,
          worker_name: input.workerName,
          request_id: input.requestId,
          recovery_id: recoveryId,
          pane_id: paneId,
          pane_attempt_id: paneAttemptId,
          reason: "pane_split_marker_update_failed",
          liveness: "unknown",
          recorded_at: new Date(recordedAt).toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

async function recordRecoveryPaneRollbackFailure(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  pending: PendingRecoveryPane,
  reason: string,
  liveness: WorkerPaneLiveness,
): Promise<string> {
  const recordedAt = Date.now();
  const path = absPath(
    input.cwd,
    TeamPaths.recoveryPaneRollbackFailure(
      input.teamName,
      recoveryId,
      pending.paneAttemptId,
      recordedAt,
    ),
  );
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  await mkdir(join(path, ".."), { recursive: true });
  const handle = await open(candidate, "wx", 0o600);
  try {
    await handle.writeFile(
      JSON.stringify(
        {
          schema_version: 1,
          team_name: input.teamName,
          worker_name: input.workerName,
          request_id: input.requestId,
          recovery_id: recoveryId,
          pane_id: pending.ownership.paneId,
          pane_attempt_id: pending.paneAttemptId,
          reason: redactBoundedDiagnostic(reason, 500),
          liveness,
          recorded_at: new Date(recordedAt).toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
  return path;
}

async function recordUnaddressableRecoveryPaneFailure(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
  reason: string,
  split: WorkerPaneSplitEvidence | null,
): Promise<string> {
  const recordedAt = Date.now();
  const path = absPath(
    input.cwd,
    TeamPaths.recoveryPaneRollbackFailure(
      input.teamName,
      recoveryId,
      paneAttemptId,
      recordedAt,
    ),
  );
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  await mkdir(join(path, ".."), { recursive: true });
  const handle = await open(candidate, "wx", 0o600);
  const boundedSplit = split
    ? {
        ...split,
        rawOutput: redactBoundedDiagnostic(split.rawOutput, 500),
        stderr: redactBoundedDiagnostic(split.stderr, 500),
      }
    : null;
  try {
    await handle.writeFile(
      JSON.stringify(
        {
          schema_version: 1,
          team_name: input.teamName,
          worker_name: input.workerName,
          request_id: input.requestId,
          recovery_id: recoveryId,
          pane_id: null,
          pane_attempt_id: paneAttemptId,
          reason: redactBoundedDiagnostic(reason, 500),
          liveness: "unknown",
          unaddressable: true,
          split: boundedSplit,
          recorded_at: new Date(recordedAt).toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
  return path;
}

async function cleanupRecoveryPaneAttempt(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  pending: PendingRecoveryPane,
  reason: string,
): Promise<boolean> {
  // A spawn rejection can occur after its bootstrap created an owned process
  // but before it returned the launch context. Without that context, cleanup
  // containment is unproven and the pane must be retained for investigation.
  let providerStopped = false;
  if (pending.startupContext) {
    const fence = paneTreeFence(pending.ownership);
    providerStopped = await retireAndCleanupCurrentWorkerLaunchAttempt(
      pending.startupContext.attempt,
      reason,
      async () => {
        const results: PaneTreeTermination[] = [];
        try {
          results.push(...(await fence.terminate()));
          const killed = await killOwnedWorkerPane(pending.ownership);
          if (killed) results.push(killed);
          return (await getOwnedWorkerLiveness(pending.ownership)) === "dead";
        } catch {
          return false;
        } finally {
          warnPaneTreeSurvivors(pending.worker.name, results);
        }
      },
      fence.read,
    ).catch(() => false);
  }
  if (!providerStopped) {
    const liveness = await getOwnedWorkerLiveness(pending.ownership).catch(
      () => "unknown" as const,
    );
    await recordRecoveryPaneRollbackFailure(
      input,
      recoveryId,
      pending,
      `${reason}:provider_cleanup_unverified`,
      liveness,
    );
    return false;
  }
  let liveness: WorkerPaneLiveness = "unknown";
  const results: PaneTreeTermination[] = [];
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const killed = await killOwnedWorkerPane(pending.ownership).catch(
        () => null,
      );
      if (killed) results.push(killed);
      liveness = await getOwnedWorkerLiveness(pending.ownership).catch(
        () => "unknown" as const,
      );
      if (liveness === "dead" && providerStopped) {
        pendingRecoveryPanes.delete(recoveryId);
        await clearRecoveryPaneSplit(input, recoveryId, pending.paneAttemptId);
        return true;
      }
    }
  } finally {
    warnPaneTreeSurvivors(pending.worker.name, results);
  }
  await recordRecoveryPaneRollbackFailure(
    input,
    recoveryId,
    pending,
    providerStopped ? reason : `${reason}:provider_cleanup_unverified`,
    liveness,
  );
  return false;
}

function isWorkerBinaryAttestationRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("worker_binary_attestation_failed:")
  );
}

function recoveryDescriptorError(
  error: unknown,
): RecoverDeadWorkerV2Error {
  return isWorkerBinaryAttestationRefusal(error)
    ? "worker_binary_attestation_failed"
    : "launch_descriptor_unresolvable";
}

function workerBinaryAttestationRefused(
  descriptor: WorkerLaunchDescriptor,
): boolean {
  try {
    assertWorkerBinaryAttested(
      descriptor.provider,
      descriptor.binary_attestation,
    );
    return false;
  } catch (error) {
    return isWorkerBinaryAttestationRefusal(error);
  }
}

function isPublishedRecoveryPaneSplitMarker(name: string): boolean {
  if (!name.endsWith(".json")) return false;
  return isSafeRecoveryRequestId(name.slice(0, -".json".length));
}

/**
 * Whether this recovery has a split marker, i.e. a pane it split and has not yet proven stopped or carried. Null when
 * the marker directory cannot be read for a reason other than ENOENT, which keeps the caller's failure transient.
 */
async function recoveryPaneSplitsExist(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<boolean | null> {
  if (!isSafeRecoveryRequestId(recoveryId)) return null;
  return readdir(
    absPath(
      input.cwd,
      TeamPaths.recoveryPaneSplits(input.teamName, recoveryId),
    ),
  ).then(
    (markers) => markers.some(isPublishedRecoveryPaneSplitMarker),
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : null),
  );
}

/**
 * Whether this recovery already holds a pane (committed on the worker row or split), a split marker or a task
 * reservation. Such a recovery must settle that state in the spawn path; only a recovery holding none is refused early.
 * Null when the split marker state cannot be read, which keeps the refusal transient.
 */
async function recoveryHoldsPaneOrTasks(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  worker: WorkerInfo,
): Promise<boolean | null> {
  if (worker.recovery_id === recoveryId) return true;
  const splits = await recoveryPaneSplitsExist(input, recoveryId);
  if (splits !== false) return splits;
  const tasks = await teamListTasks(input.teamName, input.cwd);
  return tasks.some(
    (task) =>
      task.recovery_reservation?.recovery_id === recoveryId ||
      task.recovery_adoption?.recovery_id === recoveryId,
  );
}

/**
 * Stops a pane this attempt split but in which no provider was started, and clears its split marker only when the pane
 * is proven dead. Returns whether the pane is proven dead.
 */
async function discardRecoveryPane(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
): Promise<boolean> {
  await killOwnedWorkerPane(ownership).catch(() => undefined);
  const liveness = await getOwnedWorkerLiveness(ownership).catch(
    () => "unknown" as const,
  );
  if (liveness !== "dead") return false;
  if (await clearRecoveryPaneSplit(input, recoveryId, paneAttemptId)) return true;
  try {
    await recordRecoveryPaneSplitPaneIdFailure(
      input,
      recoveryId,
      paneAttemptId,
      ownership.paneId,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends a split pane whose binary fails attestation before the provider is spawned into it. Only this refusal stops a
 * pane; every other descriptor failure leaves it as it was. A stop that is not proven is a transient cleanup failure, so
 * the recovery is retried and the pane stays recorded.
 */
async function refuseUnspawnedRecoveryPane(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
  error: unknown,
): Promise<RecoverDeadWorkerV2Error> {
  if (!isWorkerBinaryAttestationRefusal(error))
    return recoveryDescriptorError(error);
  const stopped = await withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    async () => {
      await assertTeamInstanceUnderLock(instance);
      return discardRecoveryPane(input, recoveryId, ownership, paneAttemptId);
    },
  );
  if (!stopped) return "worker_cleanup_incomplete";
  pendingRecoveryPanes.delete(recoveryId);
  return recoveryDescriptorError(error);
}

/**
 * Whether the provider proves the pane gone. Membership in the team's target is not needed for that, so a pane the team
 * no longer holds can still be proven dead.
 */
async function paneProvenDead(ownership: WorkerPaneOwnership | null): Promise<boolean> {
  if (!ownership) return false;
  return (
    (await getOwnedWorkerLiveness(ownership).catch(
      () => "unknown" as const,
    )) === "dead"
  );
}

/**
 * The split markers of a recovery: each pane attempt id, and the pane id its split proved, or null when the marker
 * names none. Null when the markers cannot be read, which keeps the caller's failure transient.
 */
const unpersistedRecoveryPaneIds = new Map<string, string>();

/** Whether this owner process holds a recovery pane it could not persist. Such an owner must not yield its ownership. */
export function hasUnpersistedRecoveryPanes(): boolean {
  return unpersistedRecoveryPaneIds.size > 0;
}

async function hasPersistedRecoveryGateRefusal(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  workerName: string,
  replacementGeneration: number,
): Promise<boolean> {
  const activationRoot = dirname(
    dirname(
      absPath(
        input.cwd,
        TeamPaths.recoveryRun(input.teamName, recoveryId, "run"),
      ),
    ),
  );
  const paneAttempts = await readdir(activationRoot).catch(
    (error: NodeJS.ErrnoException): string[] => {
      if (error.code === "ENOENT") return [];
      throw new Error("worker_cleanup_incomplete");
    },
  );
  for (const paneAttemptId of paneAttempts) {
    const raw = await readFile(
      absPath(
        input.cwd,
        `${TeamPaths.recoveryRun(input.teamName, recoveryId, paneAttemptId)}.terminal`,
      ),
      "utf8",
    ).catch((error: NodeJS.ErrnoException): string | null => {
      if (error.code === "ENOENT") return null;
      throw new Error("worker_cleanup_incomplete");
    });
    if (raw === null) continue;
    let terminal: ReturnType<typeof parseRecoveryGateRefusalTerminal> = null;
    try {
      terminal = parseRecoveryGateRefusalTerminal(JSON.parse(raw));
    } catch {
      terminal = null;
    }
    if (
      terminal &&
      terminal.recovery_id === recoveryId &&
      terminal.worker_name === workerName &&
      terminal.replacement_generation === replacementGeneration &&
      terminal.pane_attempt_id === paneAttemptId
    )
      return true;
  }
  return false;
}

async function readRecoveryPaneSplits(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<Array<{ paneAttemptId: string; paneId: string }> | null> {
  if (!isSafeRecoveryRequestId(recoveryId)) return null;
  const dir = absPath(
    input.cwd,
    TeamPaths.recoveryPaneSplits(input.teamName, recoveryId),
  );
  const names = await readdir(dir).then(
    (entries) => entries,
    (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? [] : null),
  );
  if (!names) return null;
  const splits: Array<{ paneAttemptId: string; paneId: string }> = [];
  for (const name of names) {
    if (!isPublishedRecoveryPaneSplitMarker(name)) continue;
    const text = await readFile(join(dir, name), "utf8").catch(() => null);
    if (text === null) return null;
    let record: unknown;
    try {
      record = JSON.parse(text) as unknown;
    } catch {
      return null;
    }
    const splitRecord = parseRecoveryPaneSplit(record);
    if (!splitRecord) return null;
    const markerPath = join(dir, name);
    const paneAttemptId = name.slice(0, -".json".length);
    const paneId =
      splitRecord.pane_id ??
      unpersistedRecoveryPaneIds.get(markerPath) ??
      (await readRecoveryPaneRollbackPaneId(
        input,
        recoveryId,
        paneAttemptId,
      ));
    if (!paneId) return null;
    splits.push({
      paneAttemptId,
      paneId,
    });
  }
  return splits;
}

async function readRecoveryPaneRollbackPaneId(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  paneAttemptId: string,
): Promise<string | null> {
  const dir = absPath(
    input.cwd,
    TeamPaths.recoveryPaneRollbackFailures(input.teamName, recoveryId),
  );
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? [] : null,
  );
  if (!names) return null;
  for (const name of names) {
    const text = await readFile(join(dir, name), "utf8").catch(() => null);
    if (text === null) return null;
    let record: unknown;
    try {
      record = JSON.parse(text) as unknown;
    } catch {
      continue;
    }
    const evidence = parseRecoveryPaneRollbackEvidence(record);
    if (
      evidence &&
      evidence.recovery_id === recoveryId &&
      evidence.pane_attempt_id === paneAttemptId &&
      evidence.pane_id
    )
      return evidence.pane_id;
  }
  return null;
}

/**
 * Settles the split panes an earlier attempt of this recovery left behind, once the binary is refused. A marker names its
 * pane when its split proved it. A marker without one keeps the refusal transient, and so does a stop that is not
 * proven. A pane the team no longer holds, so that it cannot be adopted, clears its marker only when the provider proves
 * it dead; nothing is sent to it. With no marker, the refusal is final.
 */
async function refuseRecordedRecoveryPanes(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  error: unknown,
  adopt: (paneId: string) => Promise<WorkerPaneOwnership | null>,
  unadopted: (paneId: string) => WorkerPaneOwnership | null,
): Promise<RecoverDeadWorkerV2Error> {
  const splits = await readRecoveryPaneSplits(input, recoveryId);
  if (!splits) return "worker_cleanup_incomplete";
  const refused = recoveryDescriptorError(error);
  for (const split of splits) {
    if (!split.paneId) return "worker_cleanup_incomplete";
    const ownership = await adopt(split.paneId);
    if (!ownership) {
      const dead = await paneProvenDead(unadopted(split.paneId));
      if (!dead) return "worker_cleanup_incomplete";
      await withTeamInstanceLifecycleLock(
        instance.cwd,
        instance.team_name,
        async () => {
          await assertTeamInstanceUnderLock(instance);
          await clearRecoveryPaneSplit(input, recoveryId, split.paneAttemptId);
        },
      );
      continue;
    }
    const stopped = await refuseUnspawnedRecoveryPane(
      instance,
      input,
      recoveryId,
      ownership,
      split.paneAttemptId,
      error,
    );
    if (stopped !== refused) return stopped;
  }
  return refused;
}

/**
 * Stops every split pane an earlier attempt of this recovery left behind, for a refusal that ends the recovery before any
 * provider starts. Each pane is stopped and its marker cleared only when that is proven. Null when all are stopped;
 * worker_cleanup_incomplete while a stop or a marker read is not proven, so the refusal stays transient.
 */
async function discardRecordedRecoveryPanes(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  adopt: (paneId: string) => Promise<WorkerPaneOwnership | null>,
  unadopted: (paneId: string) => WorkerPaneOwnership | null,
): Promise<RecoverDeadWorkerV2Error | null> {
  const splits = await readRecoveryPaneSplits(input, recoveryId);
  if (!splits) return "worker_cleanup_incomplete";
  for (const split of splits) {
    const ownership = await adopt(split.paneId);
    if (!ownership) {
      if (!(await paneProvenDead(unadopted(split.paneId))))
        return "worker_cleanup_incomplete";
      await withTeamInstanceLifecycleLock(
        instance.cwd,
        instance.team_name,
        async () => {
          await assertTeamInstanceUnderLock(instance);
          await clearRecoveryPaneSplit(input, recoveryId, split.paneAttemptId);
        },
      );
      continue;
    }
    const stopped = await withTeamInstanceLifecycleLock(
      instance.cwd,
      instance.team_name,
      async () => {
        await assertTeamInstanceUnderLock(instance);
        return discardRecoveryPane(input, recoveryId, ownership, split.paneAttemptId);
      },
    );
    if (!stopped) return "worker_cleanup_incomplete";
    pendingRecoveryPanes.delete(recoveryId);
  }
  return null;
}

/**
 * Ends an adopted recovery pane whose binary fails attestation. The provider in it was started by this recovery's
 * current launch, so it is stopped with that launch's fenced cleanup, the same cleanup a prior launch gets. The pane is
 * reported stopped only when that cleanup proves the provider gone; otherwise the marker stays and the retry is transient.
 */
async function cleanupRefusedAdoptedRecoveryLaunchUnlocked(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  launch: WorkerLaunchAttempt,
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
): Promise<boolean> {
  const fence = paneTreeFence(ownership);
  const paneDead = async (): Promise<boolean> => {
    try {
      return (await getOwnedWorkerLiveness(ownership)) === "dead";
    } catch {
      return false;
    }
  };
  const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
    launch,
    "worker_binary_attestation_failed",
    async () => {
      const results: PaneTreeTermination[] = [];
      try {
        // Captured descendants that left the provider group must still be
        // stopped even when the pane itself is already absent.
        results.push(...(await fence.terminate()));
      } catch {
        return false;
      }
      try {
        if (await paneDead()) return true;
        try {
          const killed = await killOwnedWorkerPane(ownership);
          if (killed) results.push(killed);
        } catch {
          return paneDead();
        }
        return paneDead();
      } catch {
        return paneDead();
      } finally {
        warnPaneTreeSurvivors(input.workerName, results);
      }
    },
    fence.read,
  ).catch(() => false);
  if (cleaned)
    await clearRecoveryPaneSplit(input, recoveryId, paneAttemptId);
  return cleaned;
}

async function cleanupRefusedAdoptedRecoveryLaunch(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  launch: WorkerLaunchAttempt,
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
): Promise<boolean> {
  return withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    async () => {
      await assertTeamInstanceUnderLock(instance);
      return cleanupRefusedAdoptedRecoveryLaunchUnlocked(
        input,
        recoveryId,
        launch,
        ownership,
        paneAttemptId,
      );
    },
  );
}

async function refuseAdoptedRecoveryPane(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  provider: WorkerLaunchDescriptor["provider"],
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
  error: unknown,
): Promise<RecoverDeadWorkerV2Error> {
  if (!isWorkerBinaryAttestationRefusal(error))
    return recoveryDescriptorError(error);
  const stopped = await withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    async () => {
      await assertTeamInstanceUnderLock(instance);
      const launch = await loadCurrentWorkerLaunchAttempt({
        cwd: input.cwd,
        teamName: input.teamName,
        instanceId: instance.instance_id,
        workerName: input.workerName,
        provider,
      });
      if (
        !launch ||
        launch.pane_id !== ownership.paneId ||
        launch.context?.kind !== "recovery" ||
        launch.context.recovery_id !== recoveryId ||
        launch.context.pane_attempt_id !== paneAttemptId
      )
        return false;
      return cleanupRefusedAdoptedRecoveryLaunchUnlocked(
        input,
        recoveryId,
        launch,
        ownership,
        paneAttemptId,
      );
    },
  );
  if (!stopped) return "worker_cleanup_incomplete";
  pendingRecoveryPanes.delete(recoveryId);
  return recoveryDescriptorError(error);
}

async function resumeRefusedAdoptedPaneRetirement(
  instance: TeamInstanceBinding,
  input: RecoverDeadWorkerOwnerInput,
  config: TeamConfig,
  launch: WorkerLaunchAttempt,
  recoveryId: string,
  replacementGeneration: number,
): Promise<boolean> {
  const context = launch.context;
  if (
    !context ||
    context.kind !== "recovery" ||
    context.recovery_id !== recoveryId ||
    context.replacement_generation !== replacementGeneration ||
    !context.pane_attempt_id ||
    !(await isWorkerLaunchRetirementPending(launch))
  )
    return false;
  const configured = configuredPaneOwnership(config, {
    pane_id: launch.pane_id,
  });
  const adopted = configured
    ? null
    : await adoptWorkerPaneOwnership(
        workerPaneOwnershipInput(config, input.workerName, launch.pane_id),
      );
  const ownership = configured ?? (adopted?.ok ? adopted.ownership : null);
  if (!ownership) return false;
  const cleaned = await cleanupRefusedAdoptedRecoveryLaunch(
    instance,
    input,
    recoveryId,
    launch,
    ownership,
    context.pane_attempt_id,
  );
  if (cleaned) pendingRecoveryPanes.delete(recoveryId);
  return cleaned;
}

function launchRecordUnreadable(error: unknown): boolean {
  return error instanceof Error && error.message === WORKER_LAUNCH_RECORD_UNREADABLE;
}

/** The start-time environment recorded on the worker fills only the variables this process lacks: a current value wins. */
function recoveryLaunchEnvironment(worker: { launch_env?: Record<string, string> }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(worker.launch_env ?? {})) {
    if (env[key] === undefined) env[key] = value;
  }
  return env;
}

/**
 * The names a worker's record marks as not kept that a new recovery pane does not pass on, or undefined for a remote worker, whose
 * host environment this process cannot see. A name reaches the pane through the gate environment, or through the passthrough list
 * where the tmux panel reads it (POSIX tmux); a container worker also needs a `-e` for it in the run arguments. Baseline and identity
 * names are always received and left out, and so is OMC_WORKER_ALERT_LEAD: recovery derives it from the chat settings of the process
 * that recovers the worker. Names only, never values.
 */
export function recoveryMissingEnvNamesFor(
  worker: WorkerInfo,
  gateEnv: NodeJS.ProcessEnv,
  paneEnv: NodeJS.ProcessEnv,
  provider: TeamPaneProvider,
  containerRunArgs: readonly string[] | undefined,
): string[] | undefined {
  if (worker.remote !== undefined) return undefined;
  const listCarries = provider === "tmux" && process.platform !== "win32";
  const listed = new Set(parseEnvPassthrough(paneEnv.OMC_TEAM_WORKER_ENV_PASSTHROUGH));
  const passedByRun = containerRunArgs === undefined ? undefined : containerRunEnvNames(containerRunArgs);
  return (worker.launch_env_missing_names ?? []).filter((name) => {
    if (name === "OMC_WORKER_ALERT_LEAD" || workerReceivesEnvName(name, worker.launch_env ?? {}, {})) return false;
    const reachesPane = gateEnv[name] !== undefined || (listCarries && listed.has(name) && paneEnv[name] !== undefined);
    return !reachesPane || (passedByRun !== undefined && !passedByRun.has(name));
  });
}

/**
 * Attaches what a recovery keeps until its final result is written (persistRecoveryFinal): the names its new pane lacks, an empty list
 * included, and the reasons of the verdicts the replaced agent left unstored. A retry that adopts the pane or the choice reports them too.
 */
function withRecoveryReportFields(
  recoveryId: string,
  result: RecoverDeadWorkerV2Result,
): RecoverDeadWorkerV2Result {
  const names = recoveryMissingEnvNames.get(recoveryId);
  const reasons = recoveryUnstoredVerdicts.get(recoveryId);
  return {
    ...result,
    ...(names === undefined ? {} : { missing_env_names: names }),
    ...(reasons === undefined ? {} : { unstored_verdicts: reasons }),
  };
}

/**
 * `requireReadableLaunch` is set for a committed pane, which is adopted only with its recorded start: a start that cannot be read now throws
 * WORKER_LAUNCH_RECORD_UNREADABLE, and the caller retries. Otherwise such a start is read as no start, as a fresh spawn does.
 */
export async function buildRecoveryPaneContext(
  input: RecoverDeadWorkerOwnerInput,
  sagaInput: RecoverySagaInput,
  worker: WorkerInfo,
  descriptor: WorkerLaunchDescriptor,
  ownership: WorkerPaneOwnership,
  paneAttemptId: string,
  instanceId: TeamInstanceId,
  requireReadableLaunch = false,
): Promise<PendingRecoveryPane> {
  const recoveryConfig = await readTeamConfig(input.teamName, input.cwd);
  // The team's leader_cwd may be a subdirectory of the recovery cwd: the container name and the worker's state root follow it.
  const leaderCwd = recoveryConfig?.leader_cwd ?? input.cwd;
  if (!launchProgramUnchanged(descriptor, input.teamName, sagaInput.workerName, leaderCwd))
    throw new Error("provider path changed");
  const agentType = descriptor.provider;
  // Read before the conversation below is created: a refusal of an unreadable start leaves nothing behind.
  let startupContext: StartupPaneContext | undefined;
  if (worker.launch_attempt_id) {
    const attempt = await loadWorkerLaunchAttempt(
      {
        cwd: input.cwd,
        teamName: input.teamName,
        instanceId,
        workerName: sagaInput.workerName,
        paneId: ownership.paneId,
        provider: agentType,
        attemptId: worker.launch_attempt_id,
        runtimeCliPath: resolveRuntimeCliPath(),
      },
      { throwIfUnreadable: requireReadableLaunch },
    );
    if (attempt) startupContext = { ownership, attempt, provider: agentType };
  }
  const workerCwd = worker.working_dir ?? input.cwd;
  const promptMode = usesPromptMode(agentType, descriptor.transport);
  const env = recoveryLaunchEnvironment(worker);
  const providerEnv: Record<string, string> = {
    ...getModelWorkerEnv(
      input.teamName,
      sagaInput.workerName,
      agentType,
      withPrFlowEnv(env, recoveryConfig?.pr_flow_base_branch),
      worker.permission_role,
      worker.read_guard ?? isReadOnlyTeamWorker(agentType, worker.permission_role),
    ),
    ...cliHomeEnv(worker.cli_home),
    ...(descriptor.transport === "acp" ? { OMC_TEAM_WORKER_TRANSPORT: "acp" } : {}),
    OMC_TEAM_STATE_ROOT: teamStateRoot(leaderCwd, input.teamName),
    OMC_TEAM_LEADER_CWD: leaderCwd,
    ...(worker.worktree_path
      ? { OMC_TEAM_WORKTREE_PATH: worker.worktree_path }
      : {}),
    ...containerForwardedEnv(env),
    ...(worker.remote !== undefined ? remotePanelConfigEnv(env) : {}),
  };
  Object.assign(
    providerEnv,
    externalWorkerPushGuardEnv({
      agentType,
      cwd: input.cwd,
      teamName: input.teamName,
      workerName: sagaInput.workerName,
      worktree: workerCwd,
      prFlow: providerEnv.OMC_TEAM_PR_FLOW === "1",
      inherited: providerEnv,
      refuseEverywhere: recoveryConfig?.workspace_repos !== undefined,
    }),
  );
  if (resolveExecutionBackend(env) === "host") {
    Object.assign(providerEnv, accountPassthrough(input.cwd, env));
  }
  const conversation =
    input.resumeConversation === true
      ? await readOrCreateRecoveryConversation(
          input,
          sagaInput.workerName,
          sagaInput.recoveryId,
          worker,
          descriptor,
          leaderCwd,
        )
      : undefined;
  let providerArgs: readonly string[] = currentLaunchArgs(descriptor);
  // A remote panel keeps its arguments: the conversation it resumes is named in its remote.json, written below.
  if (conversation?.conversation === "resumed" && worker.remote === undefined) {
    const resumeArgs = withConversationResume(
      agentType,
      descriptor.args,
      conversation.session_id,
    );
    if (!resumeArgs) throw new Error("invalid_persisted_state");
    providerArgs = resumeArgs;
  }
  let remoteChoice: RemoteRecoveryChoice | undefined;
  if (worker.remote !== undefined) {
    // The panel reads remote.json when it starts, so the way the recovery chose and the conversation go there before the pane exists.
    const saved = await readRemoteRecoveryChoice(
      absPath(input.cwd, TeamPaths.recoveryRemoteMode(input.teamName, sagaInput.recoveryId)),
    );
    if (saved === null) throw new Error("invalid_persisted_state");
    remoteChoice = saved;
    writeRecoveryRemoteSpec(leaderCwd, input.teamName, sagaInput.workerName, {
      ...(saved.mode === "reattach" && saved.host_attempt_id !== null
        ? { expect_attempt_id: saved.host_attempt_id }
        : {}),
      ...(conversation?.conversation === "resumed"
        ? { resume_session_id: conversation.session_id }
        : {}),
    });
  }
  const gate: RecoveryActivationGate = {
    recoveryId: sagaInput.recoveryId,
    workerName: sagaInput.workerName,
    replacementGeneration: sagaInput.replacementGeneration,
    paneAttemptId,
    readyPath: absPath(
      input.cwd,
      TeamPaths.recoveryReady(
        input.teamName,
        sagaInput.recoveryId,
        paneAttemptId,
      ),
    ),
    activatePath: absPath(
      input.cwd,
      TeamPaths.recoveryActivate(
        input.teamName,
        sagaInput.recoveryId,
        paneAttemptId,
      ),
    ),
    runPath: absPath(
      input.cwd,
      TeamPaths.recoveryRun(
        input.teamName,
        sagaInput.recoveryId,
        paneAttemptId,
      ),
    ),
    providerArgv: [descriptor.binary, ...providerArgs],
    agentType,
    ...(descriptor.binary_attestation && isWorkerBinaryAttestEnabled()
      ? { binaryAttestation: descriptor.binary_attestation }
      : {}),
    ...(isWorkerBinaryAttestEnabled() ? { attestationRequired: true } : {}),
    cwd: workerCwd,
    env: providerEnv,
    timeoutMs: 300_000,
  };
  return {
    ownership,
    paneAttemptId,
    instanceId,
    worker,
    agentType,
    gate,
    promptMode,
    ...(descriptor.transport ? { transport: descriptor.transport } : {}),
    ...(startupContext ? { startupContext } : {}),
    ...(conversation ? { conversation } : {}),
    ...(remoteChoice ? { remoteChoice } : {}),
  };
}

/**
 * The binary a persisted launch must still resolve to: the runtime for a container launch,
 * otherwise the host provider binary.
 */
function currentLaunchBinaryPath(
  descriptor: WorkerLaunchDescriptor,
  teamName: string,
  workerName: string,
  leaderCwd: string,
): string {
  // The panel of a remote worker runs the node of this process, which is the binary a fresh descriptor names.
  if (isRemoteLaunch(descriptor, teamName, workerName, leaderCwd)) return process.execPath;
  const runtime = containerRuntimeOfDescriptor(
    descriptor,
    containerNameFor(teamName, workerName, leaderCwd),
  );
  return runtime
    ? resolveContainerRuntimeBinary(runtime)
    : resolvePreflightBinaryPath(descriptor.provider).path;
}

/**
 * Whether the program a recorded launch runs is still the one it recorded. A native launch runs its provider binary, which must
 * resolve to the same path. An ACP worker's launch runs the runtime CLI; the program after its `--` must still exist, or still
 * resolve when it is a bare name. A program that is gone or no longer resolves is a changed path. The runtime CLI file that
 * launches the program must exist too.
 */
function launchProgramUnchanged(
  descriptor: WorkerLaunchDescriptor,
  teamName: string,
  workerName: string,
  leaderCwd: string,
): boolean {
  if (descriptor.transport !== "acp") {
    const currentProviderPath = currentLaunchBinaryPath(descriptor, teamName, workerName, leaderCwd);
    return process.platform === "win32"
      ? currentProviderPath.toLowerCase() === descriptor.binary.toLowerCase()
      : currentProviderPath === descriptor.binary;
  }
  try {
    if (!statSync(descriptor.binary).isFile()) return false;
    const separator = descriptor.args.indexOf("--");
    const program = separator < 0 ? undefined : descriptor.args[separator + 1];
    if (program === undefined) return false;
    if (isAbsolute(program)) return statSync(program).isFile();
    resolveCliBinaryPath(program);
    return true;
  } catch {
    return false;
  }
}

/**
 * The arguments a launch runs now. An ACP worker's runtime CLI is the one installed now, not the one its start recorded; every
 * argument after it is the recorded one. `buildAcpWorkerLaunchDescriptor` puts the runtime CLI first.
 */
function currentLaunchArgs(descriptor: WorkerLaunchDescriptor): readonly string[] {
  if (descriptor.transport !== "acp") return descriptor.args;
  return [resolveRuntimeCliPath(), ...descriptor.args.slice(1)];
}

function recoveryError(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  error: RecoverDeadWorkerV2Error,
  message?: string,
): RecoverDeadWorkerV2Failure {
  return {
    outcome: "failed",
    committed: false,
    error,
    message,
    requestId: input.requestId,
    recoveryId,
    teamName: input.teamName,
    workerName: input.workerName,
    updatedAt: new Date().toISOString(),
  };
}

function persistRecoveryFinal(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  settled: RecoverDeadWorkerV2Result,
): RecoverDeadWorkerV2Result {
  const result = withRecoveryReportFields(recoveryId, settled);
  if (
    result.requestId !== input.requestId ||
    result.recoveryId !== recoveryId ||
    result.teamName !== input.teamName ||
    result.workerName !== input.workerName
  ) {
    throw new Error("invalid_persisted_state");
  }
  const existingFinalState = readRecoveryFinalState(input.cwd, input.requestId);
  if (existingFinalState.kind === "invalid")
    throw new Error("invalid_persisted_state");
  const existing = readRecoveryOutcome(input.cwd, input.requestId);
  if (
    isMatchingRecoveryFinal(existing, {
      requestId: input.requestId,
      recoveryId,
      teamName: input.teamName,
      workerName: input.workerName,
    })
  ) {
    recoveryMissingEnvNames.delete(recoveryId);
    recoveryUnstoredVerdicts.delete(recoveryId);
    return existing.result;
  }
  const succeeded =
    result.outcome === "recovered" || result.outcome === "already_running";
  const failureResult = succeeded
    ? undefined
    : (result as RecoverDeadWorkerV2Failure);
  writeRecoveryFinal(input.cwd, {
    schema_version: 1,
    kind: "final",
    request_id: input.requestId,
    recovery_id: recoveryId,
    team_name: input.teamName,
    worker_name: input.workerName,
    outcome: succeeded
      ? "succeeded"
      : result.outcome === "commit_unknown"
        ? "commit_unknown"
        : "failed",
    result,
    error: failureResult
      ? {
          code: failureResult.error,
          message: failureResult.message,
          commit_uncertain: failureResult.outcome === "commit_unknown",
        }
      : undefined,
    continuation:
      succeeded && result.requeuedTaskIds.length > 0 ? "adopted" : "none",
    adoption:
      succeeded && result.requeuedTaskIds.length > 0
        ? "adopted"
        : "not_started",
    services: succeeded ? result.servicesSync : "terminal_degraded",
    manifest: succeeded ? result.manifestSync : "repair_required",
    completed_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  recoveryMissingEnvNames.delete(recoveryId);
  recoveryUnstoredVerdicts.delete(recoveryId);
  return result;
}

interface RecoveryOwnerFinalizationDeps {
  readRevisionedConfig: (
    teamName: string,
    cwd: string,
  ) => Promise<{ config: TeamConfig; stateRevision: number } | null>;
  saveConfigAtRevision: (
    config: TeamConfig,
    expectedRevision: number,
    cwd: string,
    afterCommit?: () => Promise<void> | void,
    options?: import("./monitor.js").SaveTeamConfigAtRevisionOptions,
  ) => Promise<boolean>;
  withConfigLock?: <T>(
    teamName: string,
    cwd: string,
    fn: () => Promise<T> | T,
  ) => Promise<T>;
  publishFinal: (
    input: RecoverDeadWorkerOwnerInput,
    recoveryId: string,
    result: RecoverDeadWorkerV2Result,
  ) => RecoverDeadWorkerV2Result;
  readDurableContinuation?: (
    cwd: string,
    requestId: string,
    recoveryId: string,
  ) => "none" | "selected" | "reserved" | "adopted";
}

/** The decision record of a recovery, or null when none was written: a recovery that did not ask to resume has none. */
async function readRecoveryConversation(
  cwd: string,
  teamName: string,
  recoveryId: string,
  remote: boolean,
): Promise<RecoveryConversationDecision | null> {
  try {
    return validateRecoveryConversation(
      JSON.parse(
        await readFile(
          absPath(cwd, TeamPaths.recoveryConversation(teamName, recoveryId)),
          "utf8",
        ),
      ),
      recoveryId,
      remote,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * A resumed Codex conversation continues in its rollout under the replacement's launch attempt, so the worker's record moves
 * to that attempt. When the rollout cannot be found, the record stays at the earlier attempt: the next recovery reads it as
 * belongs_to_earlier_launch and starts fresh, with that reason.
 */
async function refreshResumedCodexRecord(
  input: RecoverDeadWorkerOwnerInput,
  decision: Extract<RecoveryConversationDecision, { conversation: "resumed" }>,
  deps: RecoveryOwnerFinalizationDeps,
): Promise<void> {
  const current = await deps.readRevisionedConfig(input.teamName, input.cwd);
  const worker = current?.config.workers.find(
    (candidate) => candidate.name === input.workerName,
  );
  // A remote worker's provider record is written by its host, which owns the conversation it reopens.
  if (!current || !worker || worker.remote !== undefined || worker.worker_cli !== "codex" || !worker.launch_attempt_id)
    return;
  const leaderCwd = current.config.leader_cwd ?? input.cwd;
  const record: WorkerConversation = {
    schema_version: 1,
    provider: "codex",
    session_id: decision.session_id,
    transcript_path: null,
    cwd: worker.working_dir ?? leaderCwd,
    launch_attempt_id: worker.launch_attempt_id,
    host_pid: null,
    source: "rollout",
    recorded_at: new Date().toISOString(),
  };
  const transcriptPath = locateTranscript(worker, record);
  if (transcriptPath === null) return;
  atomicWriteJson(
    absPath(
      leaderCwd,
      `${TeamPaths.workerDir(input.teamName, input.workerName)}/provider-session.json`,
    ),
    { ...record, transcript_path: transcriptPath },
  );
}

/**
 * The conversation fields of a recovery that asked to resume, taken from its decision record. An unreadable record adds no
 * fields and never yields another decision: the recovery still ends with its own outcome, so the owner can release it.
 */
async function withConversationOutcome(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  result: RecoverDeadWorkerV2Result,
  deps: RecoveryOwnerFinalizationDeps,
): Promise<RecoverDeadWorkerV2Result> {
  if (input.resumeConversation !== true) return result;
  let decision: RecoveryConversationDecision | null;
  try {
    const current = await deps.readRevisionedConfig(input.teamName, input.cwd);
    const worker = current?.config.workers.find(
      (candidate) => candidate.name === input.workerName,
    );
    decision = await readRecoveryConversation(
      input.cwd,
      input.teamName,
      recoveryId,
      worker?.remote !== undefined,
    );
  } catch {
    return result;
  }
  if (!decision) return result;
  if (decision.conversation === "fresh")
    return { ...result, conversation: "fresh", conversation_reason: decision.reason };
  if (result.outcome === "recovered")
    await refreshResumedCodexRecord(input, decision, deps);
  return { ...result, conversation: "resumed" };
}

export async function finalizeRecoveryOwnerResult(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  settledResult: RecoverDeadWorkerV2Result,
  deps: RecoveryOwnerFinalizationDeps = {
    readRevisionedConfig: readRevisionedTeamConfig,
    saveConfigAtRevision: saveTeamConfigAtRevision,
    publishFinal: persistRecoveryFinal,
    withConfigLock: withTeamConfigMutationLock,
  },
): Promise<RecoverDeadWorkerV2Result> {
  const reported = withRecoveryReportFields(recoveryId, settledResult);
  if (!hasRequiredRecoveryPaneIdentities(reported)) {
    return recoveryError(
      input,
      recoveryId,
      "invalid_persisted_state",
      "Recovery success result omitted a required actual pane identity.",
    );
  }
  const result = await withConversationOutcome(input, recoveryId, reported, deps);
  const durableContinuation = deps.readDurableContinuation
    ? deps.readDurableContinuation(input.cwd, input.requestId, recoveryId)
    : (() => {
        const outcome = readRecoveryOutcome(input.cwd, input.requestId);
        return outcome?.kind === "phase" && outcome.recovery_id === recoveryId
          ? outcome.continuation
          : "none";
      })();
  const transientFailure =
    result.outcome === "commit_unknown" ||
    (result.outcome === "recovered" &&
      result.activation === "services_pending") ||
    (result.outcome === "failed" && durableContinuation === "reserved") ||
    (result.outcome === "failed" && result.reservationsWritten === true) ||
    (result.outcome === "failed" &&
      [
        "spawn_failed",
        "startup_ack_timeout",
        "config_commit_failed",
        "worker_activation_failed",
        "auto_merge_unavailable",
        "stale_state_revision",
        "worker_liveness_unknown",
        "runtime_owner_unavailable",
        "runtime_owner_fence_lost",
        "worker_cleanup_incomplete",
      ].includes(result.error));
  if (transientFailure) {
    const pending = await deps.readRevisionedConfig(input.teamName, input.cwd);
    if (pending?.config.active_recovery?.recovery_id === recoveryId) {
      const phase =
        result.outcome === "recovered" &&
        result.activation === "services_pending"
          ? ("services_pending" as const)
          : pending.config.active_recovery.phase;
      const nextRevision = pending.stateRevision + 1;
      await deps.saveConfigAtRevision(
        {
          ...pending.config,
          state_revision: nextRevision,
          active_recovery: {
            ...pending.config.active_recovery,
            phase,
            ...(result.outcome === "failed" || result.outcome === "commit_unknown"
              ? { last_failure: redactBoundedDiagnostic(result.message || result.error, 500) }
              : {}),
            state_revision: nextRevision,
            updated_at: new Date().toISOString(),
          },
        },
        pending.stateRevision,
        input.cwd,
      );
    }
    return result;
  }

  const terminal = await deps.readRevisionedConfig(input.teamName, input.cwd);
  const active = terminal?.config.active_recovery;
  if (
    terminal &&
    active?.recovery_id === recoveryId &&
    active.request_id === input.requestId &&
    active.worker_name === input.workerName &&
    active.owner_epoch === terminal.config.runtime_owner_epoch?.epoch &&
    active.owner_nonce === terminal.config.runtime_owner_epoch?.nonce
  ) {
    // last_failure describes a recovery still in progress; the finished record does not keep it.
    const { last_failure: _lastFailure, ...finished } = active;
    const phase =
      result.outcome === "recovered" || result.outcome === "already_running"
        ? ("adopted" as const)
        : ("failed" as const);
    const finalRevision = terminal.stateRevision + 1;
    const finalConfig: TeamConfig = {
      ...terminal.config,
      // A recovered worker is no longer parked; the same revision that releases the recovery drops the parked record.
      // A failed recovery keeps it, so a later attempt reopens the same conversation.
      ...(phase === "adopted"
        ? {
            workers: terminal.config.workers.map((candidate) =>
              candidate.name === input.workerName
                ? { ...candidate, parked: undefined }
                : candidate,
            ),
          }
        : {}),
      active_recovery: undefined,
      last_recovery: {
        ...finished,
        phase,
        ...(result.outcome === "failed" &&
        result.error === "recovery_request_timeout"
          ? { failure_reason: result.error }
          : {}),
        state_revision: finalRevision,
        updated_at: new Date().toISOString(),
      },
      state_revision: finalRevision,
    };
    let published: RecoverDeadWorkerV2Result | null = null;
    let saved = false;
    try {
      saved = await deps.saveConfigAtRevision(
        finalConfig,
        terminal.stateRevision,
        input.cwd,
        async () => {
          const verified = await deps.readRevisionedConfig(
            input.teamName,
            input.cwd,
          );
          const verifiedLast = verified?.config.last_recovery;
          if (
            verified &&
            !verified.config.active_recovery &&
            verifiedLast?.recovery_id === recoveryId &&
            verifiedLast.request_id === input.requestId &&
            verifiedLast.worker_name === input.workerName &&
            verifiedLast.phase === phase &&
            verifiedLast.state_revision === finalRevision &&
            verifiedLast.owner_epoch ===
              verified.config.runtime_owner_epoch?.epoch &&
            verifiedLast.owner_nonce ===
              verified.config.runtime_owner_epoch?.nonce &&
            verified.stateRevision === finalRevision
          ) {
            published = deps.publishFinal(input, recoveryId, result);
          }
        },
        { release: { active_recovery: true } },
      );
    } catch {
      saved = false;
    }
    if (!saved || !published) {
      return {
        ...recoveryError(
          input,
          recoveryId,
          "stale_state_revision",
          "Recovery reached a terminal state, but config cleanup could not be verified.",
        ),
        outcome: "commit_unknown",
      };
    }
    return published;
  }

  const withLock =
    deps.withConfigLock ??
    (async <T>(_teamName: string, _cwd: string, fn: () => Promise<T> | T) =>
      fn());
  return withLock(input.teamName, input.cwd, async () => {
    const verified = await deps.readRevisionedConfig(input.teamName, input.cwd);
    const expectedPhase =
      result.outcome === "recovered" || result.outcome === "already_running"
        ? "adopted"
        : "failed";
    const verifiedLast = verified?.config.last_recovery;
    if (
      verified &&
      !verified.config.active_recovery &&
      verifiedLast?.recovery_id === recoveryId &&
      verifiedLast.request_id === input.requestId &&
      verifiedLast.worker_name === input.workerName &&
      verifiedLast.phase === expectedPhase &&
      verifiedLast.state_revision === verified.stateRevision &&
      verifiedLast.owner_epoch === verified.config.runtime_owner_epoch?.epoch &&
      verifiedLast.owner_nonce === verified.config.runtime_owner_epoch?.nonce
    ) {
      return deps.publishFinal(input, recoveryId, result);
    }
    return {
      ...recoveryError(
        input,
        recoveryId,
        "stale_state_revision",
        "Recovery terminal state is no longer the active or last revision-checked attempt.",
      ),
      outcome: "commit_unknown",
    };
  });
}

async function finalizeBoundRecoveryOwnerTerminal(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  result: RecoverDeadWorkerV2Result,
): Promise<RecoverDeadWorkerV2Result> {
  try {
    const current = await readRevisionedTeamConfig(input.teamName, input.cwd);
    const active = current?.config.active_recovery;
    if (
      active?.request_id === input.requestId &&
      active.recovery_id === recoveryId &&
      active.worker_name === input.workerName
    ) {
      return finalizeRecoveryOwnerResult(input, recoveryId, result);
    }
  } catch {
    /* owner-bound state is uncertain; retain intent and attempt */
  }
  return {
    ...recoveryError(
      input,
      recoveryId,
      "stale_state_revision",
      "Recovery terminal cleanup could not prove the exact active attempt.",
    ),
    outcome: "commit_unknown",
  };
}

/**
 * The owner's deadline for starting a recover-worker attempt, counted from the persisted intent: no attempt starts after it, and an
 * attempt that started before it runs to its end. A remote recovery's client waits longer: see REMOTE_RECOVERY_TIMEOUT_MS in runtime-owner-client.ts.
 */
const RECOVERY_OWNER_RETRY_DEADLINE_MS = 300_000;

function recoveryTimeoutError(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): RecoverDeadWorkerV2Failure {
  return recoveryError(
    input,
    recoveryId,
    "recovery_request_timeout",
    `Recovery owner deadline exceeded: no attempt finished within ${RECOVERY_OWNER_RETRY_DEADLINE_MS} ms of admission.`,
  );
}

/**
 * Publishes the final of a deadline timeout whose owner saved it to config
 * but died before publishing it. The fenced owner already made the decision,
 * so no election is needed. Returns null when there is no such timeout.
 */
async function publishSavedRecoveryTimeout(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
): Promise<RecoverDeadWorkerV2Result | null> {
  const savedTimeout = async (): Promise<boolean> => {
    const config = (await readRevisionedTeamConfig(input.teamName, input.cwd))
      ?.config;
    const last = config?.last_recovery;
    return (
      config?.active_recovery?.recovery_id !== recoveryId &&
      last?.recovery_id === recoveryId &&
      last.request_id === input.requestId &&
      last.worker_name === input.workerName &&
      last.phase === "failed" &&
      last.failure_reason === "recovery_request_timeout"
    );
  };
  if (!(await savedTimeout())) return null;
  return withTeamConfigMutationLock(input.teamName, input.cwd, async () =>
    (await savedTimeout())
      ? persistRecoveryFinal(
          input,
          recoveryId,
          recoveryTimeoutError(input, recoveryId),
        )
      : null,
  );
}

/**
 * last_recovery is the only record of a saved timeout until its final is
 * published, so publish it before anything replaces or deletes the slot.
 * Returns the recovery id whose final is still unpublished, or null.
 */
async function publishPendingRecoveryTimeout(
  teamName: string,
  cwd: string,
  instanceId: string,
): Promise<string | null> {
  const saved = (await readRevisionedTeamConfig(teamName, cwd))?.config
    .last_recovery;
  if (
    saved?.failure_reason !== "recovery_request_timeout" ||
    readRecoveryFinalState(cwd, saved.request_id).kind === "valid"
  )
    return null;
  await publishSavedRecoveryTimeout(
    {
      teamName,
      cwd,
      workerName: saved.worker_name,
      requestId: saved.request_id,
      instanceId,
    },
    saved.recovery_id,
  ).catch(() => null);
  return readRecoveryFinalState(cwd, saved.request_id).kind === "valid"
    ? null
    : saved.recovery_id;
}

/**
 * Whether the persisted intent of the recovery was past its deadline when the attempt started. An intent that cannot be read,
 * or belongs to another request, is not past it.
 */
async function isRecoveryPastDeadline(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  attemptStartedAt: number,
): Promise<boolean> {
  let admittedAt: number;
  try {
    const intent = parseRecoveryIntent(
      await readFile(
        absPath(input.cwd, TeamPaths.recoveryIntent(input.teamName, recoveryId)),
        "utf8",
      ),
    );
    if (intent.request_id !== input.requestId) return false;
    admittedAt = Date.parse(intent.created_at);
  } catch {
    return false;
  }
  return attemptStartedAt >= admittedAt + RECOVERY_OWNER_RETRY_DEADLINE_MS;
}

/**
 * Past the deadline, the fenced owner fails a recovery that has nothing to
 * hand over instead of running another attempt. Returns null to keep today's
 * retry: before the deadline, without the fence, or once a task reservation,
 * a committed replacement, or an uncommitted pane exists.
 */
async function finalizeRecoveryPastDeadline(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  fence: OwnerFence,
  instance: TeamInstanceBinding,
  attemptStartedAt: number,
): Promise<RecoverDeadWorkerV2Result | null> {
  if (!(await isRecoveryPastDeadline(input, recoveryId, attemptStartedAt))) return null;
  const expired = recoveryTimeoutError(input, recoveryId);
  return withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    async () => {
      await assertTeamInstanceUnderLock(instance);
      if (!checkOwnerFence(input.cwd, input.teamName, fence).ok) return null;
      const current = await readRevisionedTeamConfig(input.teamName, input.cwd);
      if (
        !current ||
        current.config.runtime_owner_epoch?.epoch !== fence.epoch ||
        current.config.runtime_owner_epoch.nonce !== fence.nonce ||
        current.config.workers.some(
          (worker) => worker.recovery_id === recoveryId,
        )
      )
        return null;
      // A launch persisted by a predecessor owner outlives its in-memory
      // pending pane. Only its resume path can settle it.
      const persistedLaunch = await readFile(
        absPath(
          input.cwd,
          TeamPaths.workerLaunchCurrent(input.teamName, input.workerName),
        ),
        "utf8",
      ).then(
        (text) => {
          const record: unknown = JSON.parse(text);
          // A record the launch loader rejects cannot rule out the pane.
          if (!isValidCurrentWorkerLaunchRecord(record)) return true;
          return (
            record.context?.kind === "recovery" &&
            record.context.recovery_id === recoveryId
          );
        },
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
      ).catch(() => true);
      if (persistedLaunch) return null;
      // A split pane that nothing above tracks may still be alive, and
      // shutdown cannot find it, so the recovery must stay active.
      const untrackedSplit = await readdir(
        absPath(
          input.cwd,
          TeamPaths.recoveryPaneSplits(input.teamName, recoveryId),
        ),
      ).then(
        (entries) => entries.length > 0,
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
      );
      if (untrackedSplit) return null;
      // An owner from a build without split records left only this evidence
      // for a split pane it could not prove.
      const rollbackEvidence = await readdir(
        absPath(
          input.cwd,
          TeamPaths.recoveryPaneRollbackFailures(input.teamName, recoveryId),
        ),
      ).then(
        (entries) => entries.length > 0,
        (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
      );
      if (rollbackEvidence) return null;
      const progress = readRecoveryOutcome(input.cwd, input.requestId);
      if (
        progress?.kind === "final" ||
        (progress?.recovery_id === recoveryId &&
          (progress.continuation === "reserved" ||
            progress.continuation === "adopted"))
      )
        return null;
      // Reservations are written before the phase records them. Tasks that
      // cannot be read leave the decision to the executor.
      // Pending refusal settlement and ordinary owned claims still need cleanup.
      if (await hasRecoveryRefusalSettlement(input, recoveryId)) return null;
      const tasks = await teamListTasks(input.teamName, input.cwd).catch(
        () => null,
      );
      if (
        !tasks ||
        tasks.some(
          (task) =>
            task.recovery_reservation?.recovery_id === recoveryId ||
            task.recovery_adoption?.recovery_id === recoveryId,
        )
      )
        return null;
      const active = current.config.active_recovery;
      if (active?.recovery_id === recoveryId) {
        return active.request_id === input.requestId &&
          active.worker_name === input.workerName &&
          active.owner_epoch === fence.epoch &&
          active.owner_nonce === fence.nonce
          ? finalizeRecoveryOwnerResult(input, recoveryId, expired)
          : null;
      }
      // Never elected: another recovery holds the slot, so nothing ran.
      if (!active || current.config.last_recovery?.recovery_id === recoveryId)
        return null;
      return persistRecoveryFinal(input, recoveryId, expired);
    },
  );
}

export function selectRecoveryReplayTasks(
  tasks: TeamTask[],
  workerName: string,
  recoveryId: string,
  committedPaneLiveness: WorkerPaneLiveness | null,
): TeamTask[] {
  return tasks.filter(
    (task) =>
      task.recovery_reservation?.recovery_id === recoveryId ||
      task.recovery_adoption?.recovery_id === recoveryId ||
      ((committedPaneLiveness === null || committedPaneLiveness === "dead") &&
        task.status === "in_progress" &&
        task.owner === workerName),
  );
}

export async function resolveCommittedRecoveryManifestSync(
  readManifest: () => Promise<TeamManifestV2 | null>,
  expected: {
    workerName: string;
    paneId: string;
    paneAttemptId: string;
    recoveryId: string;
    replacementGeneration: number;
  },
): Promise<"synced" | "repair_required"> {
  try {
    const manifest = await readManifest();
    const projected = manifest?.workers.find(
      (candidate) => candidate.name === expected.workerName,
    );
    return projected?.pane_id === expected.paneId &&
      projected.pane_attempt_id === expected.paneAttemptId &&
      projected.recovery_id === expected.recoveryId &&
      projected.replacement_generation === expected.replacementGeneration
      ? "synced"
      : "repair_required";
  } catch {
    return "repair_required";
  }
}

export function resolveCommittedRecoveryPaneAttempt(
  activeRecovery: TeamConfig["active_recovery"],
  recoveryId: string,
  replacementGeneration: number,
  worker: WorkerInfo,
): { paneId: string; paneAttemptId: string } | null {
  return activeRecovery?.recovery_id === recoveryId &&
    worker.recovery_id === recoveryId &&
    worker.replacement_generation === replacementGeneration &&
    worker.pane_id &&
    worker.pane_attempt_id
    ? { paneId: worker.pane_id, paneAttemptId: worker.pane_attempt_id }
    : null;
}

async function readOrCreateRecoveryAttempt(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  replacementGeneration: number,
): Promise<RecoveryAttemptSecret> {
  const path = absPath(
    input.cwd,
    TeamPaths.recoveryAttempt(input.teamName, recoveryId),
  );
  try {
    return validateRecoveryAttemptSecret(
      JSON.parse(await readFile(path, "utf8")),
      input,
      recoveryId,
      replacementGeneration,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const secret: RecoveryAttemptSecret = {
    schema_version: 1,
    request_id: input.requestId,
    recovery_id: recoveryId,
    worker_name: input.workerName,
    replacement_generation: replacementGeneration,
    adoption_token: randomUUID(),
    created_at: new Date().toISOString(),
  };
  await mkdir(join(path, ".."), { recursive: true });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const candidateHandle = await open(candidate, "wx", 0o600);
  try {
    await candidateHandle.writeFile(JSON.stringify(secret, null, 2), "utf8");
    await candidateHandle.sync();
  } finally {
    await candidateHandle.close();
  }
  try {
    await link(candidate, path);
    return validateRecoveryAttemptSecret(
      JSON.parse(await readFile(path, "utf8")),
      input,
      recoveryId,
      replacementGeneration,
    );
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return validateRecoveryAttemptSecret(
      JSON.parse(await readFile(path, "utf8")),
      input,
      recoveryId,
      replacementGeneration,
    );
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

const BOOTSTRAP_RECOVERY_EVIDENCE_POLL_MS = 25;
const BOOTSTRAP_RECOVERY_EVIDENCE_MAX_WAIT_MS = 1_000;

interface BootstrapRecoveryEvidenceWaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

function waitForBootstrapRecoveryEvidence(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("bootstrap_recovery_evidence_aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(
        signal?.reason ?? new Error("bootstrap_recovery_evidence_aborted"),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function hasBootstrapRecoveryEvidence(
  teamName: string,
  cwd: string,
  input: RecoverDeadWorkerOwnerInput,
  waitOptions: BootstrapRecoveryEvidenceWaitOptions = {},
): Promise<boolean> {
  const bootstrap = input.bootstrap;
  if (!bootstrap) return true;
  const reservation = readRecoveryRequestReservation(cwd, input.requestId);
  if (
    !reservation ||
    reservation.kind !== "reservation" ||
    reservation.recovery_id !== bootstrap.recoveryId ||
    reservation.team_name !== teamName ||
    reservation.worker_name !== input.workerName ||
    reservation.instance_id.toLowerCase() !== input.instanceId.toLowerCase()
  )
    return false;
  try {
    const intent = parseRecoveryIntent(
      await readFile(
        absPath(cwd, TeamPaths.recoveryIntent(teamName, bootstrap.recoveryId)),
        "utf8",
      ),
    );
    if (
      intent.request_id !== input.requestId ||
      intent.recovery_id !== bootstrap.recoveryId ||
      intent.team_name !== teamName ||
      intent.worker_name !== input.workerName ||
      intent.instance_id.toLowerCase() !== input.instanceId.toLowerCase()
    )
      return false;
    const now = waitOptions.now ?? Date.now;
    const timeoutMs =
      waitOptions.timeoutMs === undefined
        ? BOOTSTRAP_RECOVERY_EVIDENCE_MAX_WAIT_MS
        : Number.isFinite(waitOptions.timeoutMs)
          ? Math.min(
              Math.max(waitOptions.timeoutMs, 0),
              BOOTSTRAP_RECOVERY_EVIDENCE_MAX_WAIT_MS,
            )
          : 0;
    const deadline = now() + timeoutMs;
    const sleep = waitOptions.sleep ?? waitForBootstrapRecoveryEvidence;
    for (
      let attempt = 0;
      attempt <= Math.ceil(timeoutMs / BOOTSTRAP_RECOVERY_EVIDENCE_POLL_MS) &&
      !waitOptions.signal?.aborted;
      attempt++
    ) {
      const candidate = await readRecoveryOwnerBootstrapCandidate(
        teamName,
        cwd,
        bootstrap.expectedEpoch,
        bootstrap.nonce,
      );
      if (candidate && candidateMatchesBootstrap(candidate, input)) return true;
      const owner = readLatestOwnerEpoch(cwd, teamName);
      if (
        owner &&
        (owner.epoch > bootstrap.expectedEpoch ||
          (owner.epoch === bootstrap.expectedEpoch &&
            (owner.pid !== bootstrap.pid ||
              owner.process_started_at !== bootstrap.processStartedAt ||
              owner.nonce !== bootstrap.nonce)))
      )
        return false;
      const remainingMs = deadline - now();
      if (remainingMs <= 0) return false;
      await sleep(
        Math.min(BOOTSTRAP_RECOVERY_EVIDENCE_POLL_MS, remainingMs),
        waitOptions.signal,
      );
    }
    return false;
  } catch {
    return false;
  }
}
interface RecoveryOwnerBootstrapCandidate {
  schema_version: 1;
  request_id: string;
  recovery_id: string;
  team_name: string;
  worker_name: string;
  instance_id: TeamInstanceId;
  expected_epoch: number;
  nonce: string;
  pid: number;
  process_started_at: string;
  predecessor_epoch: number;
  predecessor_nonce: string | null;
  predecessor_pid: number | null;
  predecessor_process_started_at: string | null;
  created_at: string;
  payload_hash: string;
}

function recoveryOwnerBootstrapCandidatePath(
  teamName: string,
  expectedEpoch: number,
  nonce: string,
): string {
  return TeamPaths.recoveryOwnerBootstrapCandidate(
    teamName,
    expectedEpoch,
    nonce,
  );
}

function isCanonicalBootstrapCandidate(
  value: unknown,
  expectedEpoch: number,
): value is RecoveryOwnerBootstrapCandidate {
  const candidate = value as Partial<RecoveryOwnerBootstrapCandidate> | null;
  if (
    !candidate ||
    candidate.schema_version !== 1 ||
    candidate.expected_epoch !== expectedEpoch ||
    typeof candidate.request_id !== "string" ||
    candidate.request_id.length === 0 ||
    typeof candidate.recovery_id !== "string" ||
    candidate.recovery_id.length === 0 ||
    typeof candidate.team_name !== "string" ||
    candidate.team_name.length === 0 ||
    typeof candidate.worker_name !== "string" ||
    candidate.worker_name.length === 0 ||
    !isValidTeamInstanceId(candidate.instance_id) ||
    typeof candidate.nonce !== "string" ||
    candidate.nonce.length === 0 ||
    typeof candidate.pid !== "number" ||
    !Number.isSafeInteger(candidate.pid) ||
    candidate.pid < 1 ||
    typeof candidate.process_started_at !== "string" ||
    candidate.process_started_at.length === 0 ||
    typeof candidate.predecessor_epoch !== "number" ||
    !Number.isSafeInteger(candidate.predecessor_epoch) ||
    candidate.predecessor_epoch < 0 ||
    candidate.expected_epoch !== candidate.predecessor_epoch + 1 ||
    (candidate.predecessor_epoch === 0 &&
      (candidate.predecessor_nonce !== null ||
        candidate.predecessor_pid !== null ||
        candidate.predecessor_process_started_at !== null)) ||
    (candidate.predecessor_epoch > 0 &&
      (typeof candidate.predecessor_nonce !== "string" ||
        candidate.predecessor_nonce.length === 0 ||
        typeof candidate.predecessor_pid !== "number" ||
        !Number.isSafeInteger(candidate.predecessor_pid) ||
        candidate.predecessor_pid < 1 ||
        typeof candidate.predecessor_process_started_at !== "string" ||
        candidate.predecessor_process_started_at.length === 0)) ||
    typeof candidate.created_at !== "string" ||
    !Number.isFinite(Date.parse(candidate.created_at)) ||
    typeof candidate.payload_hash !== "string"
  )
    return false;
  const { payload_hash, ...unsigned } = candidate;
  return (
    createHash("sha256").update(JSON.stringify(unsigned)).digest("hex") ===
    payload_hash
  );
}

async function readRecoveryOwnerBootstrapCandidate(
  teamName: string,
  cwd: string,
  expectedEpoch: number,
  nonce: string,
): Promise<RecoveryOwnerBootstrapCandidate | null> {
  try {
    const value = JSON.parse(
      await readFile(
        absPath(
          cwd,
          recoveryOwnerBootstrapCandidatePath(teamName, expectedEpoch, nonce),
        ),
        "utf8",
      ),
    ) as unknown;
    return isCanonicalBootstrapCandidate(value, expectedEpoch) &&
      value.nonce === nonce
      ? value
      : null;
  } catch {
    return null;
  }
}

function candidateMatchesBootstrap(
  candidate: RecoveryOwnerBootstrapCandidate,
  input: RecoverDeadWorkerOwnerInput,
): boolean {
  const bootstrap = input.bootstrap;
  return (
    !!bootstrap &&
    candidate.request_id === input.requestId &&
    candidate.recovery_id === bootstrap.recoveryId &&
    candidate.team_name === input.teamName &&
    candidate.worker_name === input.workerName &&
    candidate.instance_id.toLowerCase() === input.instanceId.toLowerCase() &&
    candidate.expected_epoch === bootstrap.expectedEpoch &&
    candidate.nonce === bootstrap.nonce &&
    candidate.pid === bootstrap.pid &&
    candidate.process_started_at === bootstrap.processStartedAt &&
    candidate.predecessor_epoch === bootstrap.predecessorEpoch &&
    candidate.predecessor_nonce === bootstrap.predecessorNonce &&
    candidate.predecessor_pid === bootstrap.predecessorPid &&
    candidate.predecessor_process_started_at ===
      bootstrap.predecessorProcessStartedAt
  );
}

/**
 * Whether a dead owner's successor must wait: a scale fence, a shutdown or a stopping team must finish first, and a takeover
 * would leave the recovery it starts to be refused with team_mutation_busy.
 */
function deadOwnerTakeoverBlocked(config: TeamConfig): boolean {
  return (
    scaleFenceBlocksTeamMutations(config) ||
    config.shutdown_attempt !== undefined ||
    config.lifecycle_state === "shutting_down" ||
    config.lifecycle_state === "stopped"
  );
}

/**
 * The config still names the dead predecessor and no recovery is in flight,
 * so a successor may take over without a matching active_recovery.
 */
function isIdleDeadPredecessor(
  config: TeamConfig,
  bootstrap: RecoveryOwnerBootstrap,
): boolean {
  const owner = config.runtime_owner_epoch;
  const { predecessorPid, predecessorProcessStartedAt } = bootstrap;
  return (
    !config.active_recovery &&
    !deadOwnerTakeoverBlocked(config) &&
    !!owner &&
    predecessorPid !== null &&
    predecessorProcessStartedAt !== null &&
    owner.epoch === bootstrap.predecessorEpoch &&
    owner.nonce === bootstrap.predecessorNonce &&
    owner.pid === predecessorPid &&
    owner.process_started_at === predecessorProcessStartedAt &&
    isProcessIdentityDead({
      pid: predecessorPid,
      process_started_at: predecessorProcessStartedAt,
    })
  );
}

async function isExactDeadOrphanBootstrapCandidate(
  teamName: string,
  cwd: string,
  input: RecoverDeadWorkerOwnerInput,
  config: TeamConfig,
  orphan: ReturnType<typeof readLatestOwnerEpoch>,
): Promise<boolean> {
  const bootstrap = input.bootstrap;
  if (
    !bootstrap ||
    !orphan ||
    !isProcessIdentityDead(orphan) ||
    orphan.epoch !== bootstrap.predecessorEpoch ||
    orphan.nonce !== bootstrap.predecessorNonce ||
    orphan.pid !== bootstrap.predecessorPid ||
    orphan.process_started_at !== bootstrap.predecessorProcessStartedAt ||
    !config.instance_id ||
    config.instance_id.toLowerCase() !== input.instanceId.toLowerCase()
  )
    return false;
  let expectedEpoch = bootstrap.expectedEpoch;
  let candidateNonce = bootstrap.nonce;
  let predecessor: {
    epoch: number;
    nonce: string;
    pid: number;
    process_started_at: string;
  } = orphan;
  for (;;) {
    const candidate = await readRecoveryOwnerBootstrapCandidate(
      teamName,
      cwd,
      expectedEpoch,
      candidateNonce,
    );
    if (!candidate) return false;
    if (expectedEpoch === bootstrap.expectedEpoch) {
      if (!candidateMatchesBootstrap(candidate, input)) return false;
    } else if (
      candidate.request_id !== input.requestId ||
      candidate.recovery_id !== bootstrap.recoveryId ||
      candidate.team_name !== teamName ||
      candidate.worker_name !== input.workerName ||
      candidate.instance_id.toLowerCase() !== input.instanceId.toLowerCase() ||
      candidate.nonce !== predecessor.nonce ||
      candidate.pid !== predecessor.pid ||
      candidate.process_started_at !== predecessor.process_started_at
    ) {
      return false;
    }
    if (candidate.predecessor_epoch === 0) {
      return (
        !config.runtime_owner_epoch &&
        !config.active_recovery &&
        !deadOwnerTakeoverBlocked(config)
      );
    }
    const candidatePredecessor =
      candidate.predecessor_epoch === 0
        ? null
        : {
            pid: candidate.predecessor_pid!,
            process_started_at: candidate.predecessor_process_started_at!,
          };
    if (candidatePredecessor && !isProcessIdentityDead(candidatePredecessor))
      return false;
    if (
      config.runtime_owner_epoch?.epoch === candidate.predecessor_epoch &&
      config.runtime_owner_epoch.nonce === candidate.predecessor_nonce &&
      config.runtime_owner_epoch.pid === candidate.predecessor_pid &&
      config.runtime_owner_epoch.process_started_at ===
        candidate.predecessor_process_started_at
    ) {
      const active = config.active_recovery;
      return (
        !active ||
        (active.request_id === input.requestId &&
          active.recovery_id === bootstrap.recoveryId &&
          active.worker_name === input.workerName &&
          active.owner_epoch === candidate.predecessor_epoch &&
          active.owner_nonce === candidate.predecessor_nonce)
      );
    }
    if (expectedEpoch <= 1 || candidate.predecessor_epoch !== expectedEpoch - 1)
      return false;
    predecessor = {
      epoch: candidate.predecessor_epoch,
      nonce: candidate.predecessor_nonce!,
      pid: candidate.predecessor_pid!,
      process_started_at: candidate.predecessor_process_started_at!,
    };
    expectedEpoch = candidate.predecessor_epoch;
    candidateNonce = predecessor.nonce;
  }
}

export function isExactRecoverySidecar(
  value: unknown,
  task: TeamTask,
  input: RecoverDeadWorkerOwnerInput,
  active: NonNullable<TeamConfig["active_recovery"]>,
  replacementGeneration: number,
  adoptionToken: string,
): value is TaskRecoveryRequeueSidecar {
  const sidecar = value as Partial<TaskRecoveryRequeueSidecar> | null;
  const persisted = task.recovery_reservation ?? task.recovery_adoption;
  if (
    !sidecar ||
    !persisted ||
    sidecar.schema_version !== 1 ||
    sidecar.recovery_id !== active.recovery_id ||
    sidecar.request_id !== input.requestId ||
    sidecar.task_id !== task.id ||
    sidecar.old_owner !== input.workerName ||
    typeof sidecar.old_task_version !== "number" ||
    !Number.isSafeInteger(sidecar.old_task_version) ||
    sidecar.old_task_version < 1 ||
    typeof sidecar.old_claim_token !== "string" ||
    sidecar.old_claim_token.length === 0 ||
    typeof sidecar.old_claim_leased_until !== "string" ||
    !Number.isFinite(Date.parse(sidecar.old_claim_leased_until)) ||
    typeof sidecar.continuation_sequence !== "number" ||
    !Number.isSafeInteger(sidecar.continuation_sequence) ||
    sidecar.continuation_sequence < 1 ||
    typeof sidecar.checkpoint_path !== "string" ||
    sidecar.checkpoint_path.length === 0 ||
    typeof sidecar.checkpoint_hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(sidecar.checkpoint_hash) ||
    sidecar.replacement_worker !== input.workerName ||
    sidecar.replacement_generation !== replacementGeneration ||
    sidecar.adoption_token_hash !==
      createHash("sha256").update(adoptionToken).digest("hex") ||
    typeof sidecar.created_at !== "string" ||
    !Number.isFinite(Date.parse(sidecar.created_at))
  )
    return false;
  const sameReservation =
    persisted.recovery_id === sidecar.recovery_id &&
    persisted.request_id === sidecar.request_id &&
    persisted.continuation_sequence === sidecar.continuation_sequence &&
    persisted.checkpoint_path === sidecar.checkpoint_path &&
    persisted.checkpoint_hash === sidecar.checkpoint_hash &&
    persisted.replacement_worker === sidecar.replacement_worker &&
    persisted.replacement_generation === sidecar.replacement_generation;
  if (!sameReservation) return false;
  if (
    "adoption_token_hash" in persisted &&
    persisted.adoption_token_hash !== sidecar.adoption_token_hash
  )
    return false;
  if (task.recovery_reservation) {
    return (
      task.status === "pending" &&
      task.version === sidecar.old_task_version + 1 &&
      !task.owner &&
      !task.claim
    );
  }
  // Adoption makes version old+2; a launch-attempt rebind (+1) and a terminal
  // transition after adoption (+1 each) move it further while the owner stays.
  if (
    task.owner !== input.workerName ||
    (typeof task.version === "number" &&
      task.version < sidecar.old_task_version + 2)
  )
    return false;
  if (task.status === "in_progress")
    return !!task.claim && task.claim.owner === input.workerName;
  return (
    (task.status === "completed" || task.status === "failed") && !task.claim
  );
}

async function hasBootstrapActiveRecoveryEvidence(
  teamName: string,
  cwd: string,
  input: RecoverDeadWorkerOwnerInput,
  config: TeamConfig,
): Promise<boolean> {
  const bootstrap = input.bootstrap;
  const active = config.active_recovery;
  if (!bootstrap || !active) return true;
  if (
    !config.instance_id ||
    config.instance_id.toLowerCase() !== input.instanceId.toLowerCase()
  )
    return false;
  if (
    active.request_id !== input.requestId ||
    active.recovery_id !== bootstrap.recoveryId ||
    active.worker_name !== input.workerName
  )
    return false;
  const worker = config.workers.find(
    (candidate) => candidate.name === input.workerName,
  );
  const replacementGeneration =
    worker?.recovery_id === active.recovery_id &&
    Number.isSafeInteger(worker.replacement_generation)
      ? worker.replacement_generation!
      : (worker?.replacement_generation ?? 0) + 1;
  let attempt: RecoveryAttemptSecret;
  try {
    attempt = validateRecoveryAttemptSecret(
      JSON.parse(
        await readFile(
          absPath(cwd, TeamPaths.recoveryAttempt(teamName, active.recovery_id)),
          "utf8",
        ),
      ),
      input,
      active.recovery_id,
      replacementGeneration,
    );
  } catch {
    return false;
  }
  let tasks: TeamTask[];
  try {
    tasks = await teamListTasks(teamName, cwd);
  } catch {
    return false;
  }
  const continuations = tasks.filter(
    (task) =>
      task.recovery_reservation?.recovery_id === active.recovery_id ||
      task.recovery_adoption?.recovery_id === active.recovery_id,
  );
  // The replacement this recovery approved claims under its own launch attempt: that claim is the successor's, not an untouched one.
  const successorAttemptId =
    worker?.recovery_id === active.recovery_id
      ? worker.launch_attempt_id
      : undefined;
  const untouchedClaims = tasks.filter(
    (task) =>
      task.status === "in_progress" &&
      task.owner === input.workerName &&
      !continuations.some((continuation) => continuation.id === task.id) &&
      !(
        successorAttemptId !== undefined &&
        task.claim?.launch_attempt_id === successorAttemptId
      ),
  );
  if (continuations.length === 0 && untouchedClaims.length === 0) return true;
  for (const task of continuations) {
    let sidecar: unknown;
    try {
      sidecar = JSON.parse(
        await readFile(
          absPath(
            cwd,
            TeamPaths.taskRecoverySidecar(
              teamName,
              active.recovery_id,
              task.id,
            ),
          ),
          "utf8",
        ),
      );
    } catch {
      return false;
    }
    if (
      !isExactRecoverySidecar(
        sidecar,
        task,
        input,
        active,
        replacementGeneration,
        attempt.adoption_token,
      )
    )
      return false;
    const verified = sidecar as TaskRecoveryRequeueSidecar;
    const checkpoint = await readTaskRecoveryCheckpoint(
      verified.checkpoint_path,
    );
    if (
      !checkpoint.ok ||
      checkpoint.checkpoint.team_name !== teamName ||
      checkpoint.checkpoint.task_id !== task.id ||
      checkpoint.checkpoint.worker_name !== verified.old_owner ||
      checkpoint.checkpoint.sequence !== verified.continuation_sequence ||
      checkpoint.checkpoint.resume_payload_hash !== verified.checkpoint_hash
    )
      return false;
    if (
      checkpoint.checkpoint.task_version !== verified.old_task_version ||
      checkpoint.checkpoint.claim_token !== verified.old_claim_token
    ) {
      // An adopted claim with no checkpoint of its own was requeued from the adoption's checkpoint, which
      // carries the earlier claim. The sidecar's adopted_from records that adoption (adopting this requeue
      // overwrites recovery_adoption) and must name this checkpoint and its own claim. The reselect still
      // proves the requeued claim has no checkpoint of its own; while pending it also checks the live adoption.
      const from = verified.adopted_from;
      if (
        !from ||
        from.checkpoint_path !== verified.checkpoint_path ||
        from.checkpoint_hash !== verified.checkpoint_hash ||
        from.continuation_sequence !== verified.continuation_sequence ||
        from.claim_token_hash !==
          taskRecoveryClaimTokenHash(checkpoint.checkpoint.claim_token) ||
        from.task_version !== checkpoint.checkpoint.task_version ||
        (!!task.recovery_reservation &&
          task.recovery_adoption?.recovery_id !== from.recovery_id)
      )
        return false;
      const reselected = await selectTaskRecoveryCheckpoint(
        teamName,
        {
          ...task,
          owner: verified.old_owner,
          claim: {
            owner: verified.old_owner,
            token: verified.old_claim_token,
            leased_until: verified.old_claim_leased_until,
          },
          version: verified.old_task_version,
        },
        cwd,
      );
      if (!reselected.ok || reselected.path !== verified.checkpoint_path)
        return false;
    }
  }
  for (const task of untouchedClaims) {
    const checkpoint = await selectTaskRecoveryCheckpoint(
      teamName,
      { ...task, version: task.version ?? 1 },
      cwd,
    );
    if (!checkpoint.ok) return false;
  }
  return true;
}

async function ensureRecoveryOwner(
  teamName: string,
  cwd: string,
  input: RecoverDeadWorkerOwnerInput,
  waitOptions: BootstrapRecoveryEvidenceWaitOptions | undefined,
  instance: TeamInstanceBinding,
): Promise<{ fence: OwnerFence; config: TeamConfig; stateRevision: number }> {
  let current = await readRevisionedTeamConfig(teamName, cwd);
  if (!current) current = await migrateTeamConfigRevision(teamName, cwd);
  if (!current) throw new Error("invalid_persisted_state");
  await assertTeamInstanceUnderLock(instance);
  // An election replaces last_recovery when its recovery ends.
  if (await publishPendingRecoveryTimeout(teamName, cwd, instance.instance_id))
    throw new Error("recovery_final_unpublished");

  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error("process_start_identity_unavailable");
  const bootstrap = input.bootstrap;
  let owner = readLatestOwnerEpoch(cwd, teamName);
  let bootstrapPredecessor: ReturnType<typeof readLatestOwnerEpoch> = null;
  let exactDeadOrphan = false;
  if (bootstrap) {
    if (
      bootstrap.expectedEpoch !== bootstrap.predecessorEpoch + 1 ||
      bootstrap.pid !== process.pid ||
      bootstrap.processStartedAt !== processStartedAt ||
      bootstrap.nonce.length === 0 ||
      !(await hasBootstrapRecoveryEvidence(teamName, cwd, input, waitOptions))
    ) {
      throw new Error("runtime_owner_bootstrap_fence_lost");
    }
    const predecessor = owner;
    bootstrapPredecessor = predecessor;
    const alreadyPublished =
      predecessor?.epoch === bootstrap.expectedEpoch &&
      predecessor.pid === bootstrap.pid &&
      predecessor.process_started_at === bootstrap.processStartedAt &&
      predecessor.nonce === bootstrap.nonce;
    exactDeadOrphan =
      !alreadyPublished &&
      (await isExactDeadOrphanBootstrapCandidate(
        teamName,
        cwd,
        input,
        current.config,
        predecessor,
      ));
    if (alreadyPublished) {
      const configAlreadyBound =
        current.config.runtime_owner_epoch?.epoch === bootstrap.expectedEpoch &&
        current.config.runtime_owner_epoch?.nonce === bootstrap.nonce;
      const retryFromNoOwner =
        bootstrap.predecessorEpoch === 0 &&
        !current.config.runtime_owner_epoch &&
        (!current.config.active_recovery ||
          (await hasBootstrapActiveRecoveryEvidence(
            teamName,
            cwd,
            input,
            current.config,
          )));
      const retryFromPredecessor =
        bootstrap.predecessorEpoch > 0 &&
        current.config.runtime_owner_epoch?.epoch ===
          bootstrap.predecessorEpoch &&
        current.config.runtime_owner_epoch?.nonce ===
          bootstrap.predecessorNonce &&
        (isIdleDeadPredecessor(current.config, bootstrap) ||
          (current.config.active_recovery?.owner_epoch ===
            bootstrap.predecessorEpoch &&
            current.config.active_recovery?.owner_nonce ===
              bootstrap.predecessorNonce &&
            (await hasBootstrapActiveRecoveryEvidence(
              teamName,
              cwd,
              input,
              current.config,
            ))));
      if (!configAlreadyBound && !retryFromNoOwner && !retryFromPredecessor) {
        throw new Error("runtime_owner_bootstrap_rebind_rejected");
      }
      owner = predecessor;
    } else {
      const bootstrapFromNoOwner = bootstrap.predecessorEpoch === 0;
      if (bootstrapFromNoOwner) {
        if (
          predecessor ||
          current.config.runtime_owner_epoch ||
          (current.config.active_recovery &&
            !(await hasBootstrapActiveRecoveryEvidence(
              teamName,
              cwd,
              input,
              current.config,
            )))
        ) {
          throw new Error("runtime_owner_bootstrap_fence_lost");
        }
      } else if (
        !exactDeadOrphan &&
        (!predecessor ||
          predecessor.epoch !== bootstrap.predecessorEpoch ||
          predecessor.nonce !== bootstrap.predecessorNonce ||
          predecessor.pid !== bootstrap.predecessorPid ||
          predecessor.process_started_at !==
            bootstrap.predecessorProcessStartedAt ||
          !isProcessIdentityDead(predecessor) ||
          current.config.runtime_owner_epoch?.epoch !== predecessor.epoch ||
          current.config.runtime_owner_epoch?.nonce !== predecessor.nonce ||
          (!isIdleDeadPredecessor(current.config, bootstrap) &&
            (current.config.active_recovery?.owner_epoch !==
              predecessor.epoch ||
              current.config.active_recovery?.owner_nonce !==
                predecessor.nonce ||
              !(await hasBootstrapActiveRecoveryEvidence(
                teamName,
                cwd,
                input,
                current.config,
              )))))
      ) {
        throw new Error("runtime_owner_bootstrap_fence_lost");
      }
      owner = publishOwnerEpoch(cwd, teamName, bootstrap.expectedEpoch, {
        pid: bootstrap.pid,
        processStartedAt: bootstrap.processStartedAt,
        nonce: bootstrap.nonce,
      });
      if (
        owner.epoch !== bootstrap.expectedEpoch ||
        owner.pid !== bootstrap.pid ||
        owner.process_started_at !== bootstrap.processStartedAt ||
        owner.nonce !== bootstrap.nonce
      ) {
        throw new Error("runtime_owner_bootstrap_fence_lost");
      }
    }
  } else if (!owner) {
    owner = publishOwnerEpoch(cwd, teamName, 1);
  } else if (
    owner.pid !== process.pid ||
    owner.process_started_at !== processStartedAt
  ) {
    throw new Error("runtime_owner_fence_lost");
  }
  const fence = { epoch: owner.epoch, nonce: owner.nonce };
  requireOwnerFence(cwd, teamName, fence);
  requireOwnerProcessIdentity(owner, process.pid, processStartedAt);
  for (
    let bindAttempt = 0;
    bindAttempt < 3 &&
    (current.config.runtime_owner_epoch?.epoch !== owner.epoch ||
      current.config.runtime_owner_epoch?.nonce !== owner.nonce);
    bindAttempt++
  ) {
    await assertTeamInstanceUnderLock(instance);
    if (
      current.config.runtime_owner_epoch &&
      (current.config.runtime_owner_epoch.epoch !== owner.epoch ||
        current.config.runtime_owner_epoch.nonce !== owner.nonce) &&
      !(
        bootstrap &&
        exactDeadOrphan &&
        (await isExactDeadOrphanBootstrapCandidate(
          teamName,
          cwd,
          input,
          current.config,
          bootstrapPredecessor,
        ))
      ) &&
      !(bootstrap && isIdleDeadPredecessor(current.config, bootstrap))
    ) {
      throw new Error("runtime_owner_bootstrap_rebind_rejected");
    }
    if (
      bootstrap &&
      current.config.active_recovery &&
      !(await hasBootstrapActiveRecoveryEvidence(
        teamName,
        cwd,
        input,
        current.config,
      ))
    ) {
      throw new Error("runtime_owner_bootstrap_fence_lost");
    }
    const nextRevision = current.stateRevision + 1;
    const bootstrapWorker = bootstrap
      ? current.config.workers.find(
          (candidate) => candidate.name === input.workerName,
        )
      : undefined;
    const next: TeamConfig = {
      ...current.config,
      state_revision: nextRevision,
      runtime_owner_epoch: owner,
      ...(current.config.service_descriptor
        ? {
            service_descriptor: {
              ...current.config.service_descriptor,
              service_generation:
                current.config.service_descriptor.service_generation + 1,
              service_attempt_id: `${owner.epoch}:${owner.nonce}`,
            },
          }
        : {}),
      lifecycle_state: current.config.lifecycle_state ?? "active",
      active_recovery: current.config.active_recovery
        ? {
            ...current.config.active_recovery,
            owner_epoch: owner.epoch,
            owner_nonce: owner.nonce,
            state_revision: nextRevision,
            updated_at: new Date().toISOString(),
          }
        : bootstrap
          ? {
              request_id: input.requestId,
              recovery_id: bootstrap.recoveryId,
              worker_name: input.workerName,
              owner_epoch: owner.epoch,
              owner_nonce: owner.nonce,
              phase: "reserved",
              state_revision: nextRevision,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              ...(bootstrapWorker?.pane_id?.trim()
                ? { original_pane_id: bootstrapWorker.pane_id }
                : {}),
            }
          : undefined,
    };
    if (await saveTeamConfigAtRevision(next, current.stateRevision, cwd)) {
      current = { config: next, stateRevision: nextRevision };
      break;
    }
    await assertTeamInstanceUnderLock(instance);
    const retry = await readRevisionedTeamConfig(teamName, cwd);
    if (!retry) throw new Error("invalid_persisted_state");
    current = retry;
  }
  if (!current) throw new Error("invalid_persisted_state");
  if (
    current.config.runtime_owner_epoch?.epoch !== owner.epoch ||
    current.config.runtime_owner_epoch?.nonce !== owner.nonce
  )
    throw new Error("stale_state_revision");
  return {
    fence,
    config: current.config,
    stateRevision: current.stateRevision,
  };
}

/** Establish the exact successor/config binding before a detached owner may execute or maintain. */
export async function prepareRecoveryOwnerBootstrap(
  input: RecoverDeadWorkerOwnerInput,
  waitOptions?: BootstrapRecoveryEvidenceWaitOptions,
): Promise<void> {
  const bootstrap = input.bootstrap;
  if (!bootstrap) throw new Error("runtime_owner_bootstrap_fence_lost");
  if (!isValidTeamInstanceId(input.instanceId))
    throw new Error("team_instance_identity_missing");
  if (await publishSavedRecoveryTimeout(input, bootstrap.recoveryId)) return;
  const expectedInstanceId = input.instanceId;
  const initial = await readRevisionedTeamConfig(input.teamName, input.cwd);
  if (!initial?.config.instance_id)
    throw new Error("team_instance_authority_missing");
  if (
    initial.config.instance_id.toLowerCase() !==
    expectedInstanceId.toLowerCase()
  ) {
    throw new Error("team_instance_mismatch");
  }
  const instance = createTeamInstanceBinding({
    teamName: input.teamName,
    cwd: input.cwd,
    instanceId: expectedInstanceId,
  });
  const owner = await withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    () =>
      ensureRecoveryOwner(
        input.teamName,
        input.cwd,
        input,
        waitOptions,
        instance,
      ),
  );
  if (
    owner.fence.epoch !== bootstrap.expectedEpoch ||
    owner.config.runtime_owner_epoch?.epoch !== owner.fence.epoch ||
    owner.config.runtime_owner_epoch.nonce !== owner.fence.nonce
  ) {
    throw new Error("runtime_owner_bootstrap_rebind_rejected");
  }
  const active = owner.config.active_recovery;
  if (
    !active ||
    active.request_id !== input.requestId ||
    active.recovery_id !== bootstrap.recoveryId ||
    active.worker_name !== input.workerName ||
    active.owner_epoch !== owner.fence.epoch ||
    active.owner_nonce !== owner.fence.nonce
  ) {
    throw new Error("runtime_owner_bootstrap_rebind_rejected");
  }
}

const recoveryOwnerAttempts = new Map<string, Promise<unknown>>();

/**
 * Private runtime-owner executor. It never calls the public recovery facade.
 * Attempts of one recovery in this process run one at a time, so no attempt
 * judges state another attempt is still writing.
 */
export async function executeRecoverDeadWorkerV2Owner(
  input: RecoverDeadWorkerOwnerInput,
): Promise<RecoverDeadWorkerV2Result> {
  registerTeamCustomProviders(input.cwd);
  const key = JSON.stringify([
    input.cwd,
    input.teamName,
    readRecoveryRequestReservation(input.cwd, input.requestId)?.recovery_id ??
      input.requestId,
  ]);
  const previous = recoveryOwnerAttempts.get(key);
  const attempt = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => {
      // An attempt that waited returns the final the one before it published.
      const settled = previous
        ? readRecoveryFinalState(input.cwd, input.requestId)
        : null;
      return settled?.kind === "valid"
        ? settled.final.result
        : runRecoverDeadWorkerV2OwnerAttempt(input);
    });
  recoveryOwnerAttempts.set(key, attempt);
  try {
    const result = await attempt;
    if (
      result.outcome === "recovered" ||
      result.outcome === "already_running" ||
      (result.outcome === "failed" &&
        result.error === "worker_binary_attestation_failed")
    ) {
      const recoveryId =
        readRecoveryRequestReservation(input.cwd, input.requestId)?.recovery_id;
      if (recoveryId && isSafeRecoveryRequestId(recoveryId)) {
        await clearRecoveryRefusalSettlement(input, recoveryId);
      }
    }
    return result;
  } finally {
    if (recoveryOwnerAttempts.get(key) === attempt)
      recoveryOwnerAttempts.delete(key);
  }
}

/** The way the recovery of a remote worker goes: a live agent is reattached, a dead one is replaced. */
interface RemoteRecoveryChoice {
  mode: "reattach" | "replace";
  /** The launch attempt the host reported for the worker, or null when it reported none. */
  host_attempt_id: string | null;
  /** The launch attempt the worker had in the team config when the way was chosen, before the new panel; null when it had none. */
  previous_attempt_id: string | null;
  /** The reasons of the verdicts the replaced agent left unstored, when the link held any. Absent in a choice written before this field. */
  unstored_verdicts?: string[];
}

type RemoteRecoveryDecision =
  | { ok: true; choice: RemoteRecoveryChoice }
  | { ok: false; message: string };

const REMOTE_STATE_TIMEOUT_MS = 15_000;
const REMOTE_SYNC_TIMEOUT_MS = 60_000;

/** The state of a remote worker on its host, read into the fields the recovery decides on. */
interface RemoteWorkerHostState {
  alive: boolean;
  drained: boolean;
  run: number;
  head: string;
  launchAttemptId: string | null;
}

function remoteHostOf(cwd: string, remote: NonNullable<WorkerInfo["remote"]>): SshHost | undefined {
  return loadSshHosts(cwd).find((entry) => entry.name === remote.host);
}

/**
 * The state a remote worker's host reports. Every answer that is not a state (no reply, a refused request, a changed peer) leaves
 * the liveness of the worker unknown. So does a host that does not know the worker while the leader still holds its link: the link
 * is written before the agent starts, so the agent may still run under the previous grant.
 */
async function readRemoteWorkerHostState(
  teamName: string,
  workerName: string,
  cwd: string,
  remote: NonNullable<WorkerInfo["remote"]>,
): Promise<{ ok: true; state: RemoteWorkerHostState } | { ok: false; message: string }> {
  let reply: TransferReply;
  try {
    const host = remoteHostOf(cwd, remote);
    if (host === undefined) return { ok: false, message: `no ssh host named ${remote.host} is in the registry` };
    reply = await transfer(
      host,
      { op: "worker_state", worker_id: remote.worker_id },
      { maxBytes: HOST_JSON_MAX_BYTES, timeoutMs: REMOTE_STATE_TIMEOUT_MS },
    );
  } catch (error) {
    return {
      ok: false,
      message: `${remote.host} did not answer for the worker: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const { event, code, alive, drained, missing, run, head, launch_attempt_id: launchAttemptId } = reply;
  if (event !== "state" || typeof alive !== "boolean" || typeof drained !== "boolean") {
    const reason = event === "error" && typeof code === "string" ? code : event;
    return { ok: false, message: `${remote.host} did not report the state of the worker: ${reason}` };
  }
  // Only an absent link file shows that the leader never held one: a link that cannot be read still counts as held.
  if (missing === true && (await remoteLinkFileExists(teamName, workerName, cwd))) {
    return {
      ok: false,
      message: `${remote.host} does not know ${workerName} under the current grant. Its agent may still run under the previous one.`,
    };
  }
  return {
    ok: true,
    state: {
      alive,
      drained,
      run: typeof run === "number" ? run : 0,
      head: typeof head === "string" ? head : "",
      launchAttemptId: typeof launchAttemptId === "string" ? launchAttemptId : null,
    },
  };
}

/**
 * Brings what a dead remote agent finished to the leader: its copy is synced until drained, then the head it reports is fetched.
 * Returns the reason it could not, or null when the leader holds that head.
 */
async function drainDeadRemoteWorker(
  input: RecoverDeadWorkerOwnerInput,
  leaderCwd: string,
  worker: WorkerInfo,
  remote: NonNullable<WorkerInfo["remote"]>,
  state: RemoteWorkerHostState,
): Promise<string | null> {
  try {
    const specPath = remoteSpecPath(leaderCwd, input.teamName, worker.name);
    // remote-bridge.ts reaches this module through the runtime, so it is loaded when the sync runs.
    const { syncRemoteWorker } = await import("./remote-bridge.js");
    if (state.run > 0) {
      await syncRemoteWorker(specPath, { cwd: leaderCwd, untilDrained: true, timeoutMs: REMOTE_SYNC_TIMEOUT_MS });
    }
    // The head is read after the sync, so a commit the agent made before it died is the one fetched.
    const after = await readRemoteWorkerHostState(input.teamName, worker.name, leaderCwd, remote);
    if (!after.ok) return after.message;
    if (after.state.head === "") return null;
    const host = remoteHostOf(leaderCwd, remote);
    if (host === undefined) return `no ssh host named ${remote.host} is in the registry`;
    const link = await readRemoteLink(input.teamName, worker.name, leaderCwd);
    if (link === null) return `the leader has no link record of ${worker.name}`;
    if (worker.worktree_path === undefined || worker.worktree_branch === undefined) {
      return `${worker.name} has no worktree in the leader`;
    }
    const result = await fetchRemoteBranch(
      {
        host,
        workerId: remote.worker_id,
        // The repository is the leader's: the spec's repo is the workspace on the host, which the leader does not have.
        repo: leaderCwd,
        worktree: worker.worktree_path,
        branch: worker.worktree_branch,
        fetchedHead: link.fetched_head,
        saveFetchedHead: async (saved) => {
          // Read again: the bridge may have stored verdicts since the link was read above. Only fetched_head changes here.
          const current = await readRemoteLink(input.teamName, worker.name, leaderCwd);
          if (current === null) throw new RemoteError("remote_link_missing", "the leader has no link record of the worker");
          await writeRemoteLink(input.teamName, worker.name, leaderCwd, { ...current, fetched_head: saved });
        },
      },
      after.state.head,
    );
    if (result.error?.code === "remote_result_not_fetched" || result.error?.code === "remote_branch_switched") {
      return result.error.message;
    }
    return null;
  } catch (error) {
    return `${worker.name} on ${remote.host} could not be brought to the leader: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function readRemoteRecoveryChoice(path: string): Promise<RemoteRecoveryChoice | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("invalid_persisted_state");
  }
  if (typeof value !== "object" || value === null) throw new Error("invalid_persisted_state");
  const {
    mode,
    host_attempt_id: hostAttemptId,
    previous_attempt_id: previousAttemptId,
    unstored_verdicts: unstoredVerdicts,
  } = value as Record<string, unknown>;
  const modeKnown = mode === "reattach" || mode === "replace";
  const idKnown = hostAttemptId === null || typeof hostAttemptId === "string";
  const previousKnown = previousAttemptId === null || typeof previousAttemptId === "string";
  const unstoredKnown =
    unstoredVerdicts === undefined ||
    (Array.isArray(unstoredVerdicts) && unstoredVerdicts.every((reason) => typeof reason === "string"));
  if (!modeKnown || !idKnown || !previousKnown || !unstoredKnown || (mode === "reattach" && typeof hostAttemptId !== "string")) {
    throw new Error("invalid_persisted_state");
  }
  return {
    mode: mode as RemoteRecoveryChoice["mode"],
    host_attempt_id: hostAttemptId as string | null,
    previous_attempt_id: previousAttemptId as string | null,
    ...(unstoredVerdicts !== undefined ? { unstored_verdicts: unstoredVerdicts as string[] } : {}),
  };
}

/**
 * Writes the choice once, into the recovery's attempt directory. A choice that another writer already wrote is the one kept.
 */
async function saveRemoteRecoveryChoice(path: string, choice: RemoteRecoveryChoice): Promise<RemoteRecoveryChoice> {
  await mkdir(join(path, ".."), { recursive: true });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const handle = await open(candidate, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(choice, null, 2), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(candidate, path);
    return choice;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const saved = await readRemoteRecoveryChoice(path);
    if (saved === null) throw new Error("invalid_persisted_state");
    return saved;
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

/**
 * Chooses the way the recovery of a remote worker goes, from what its host reports. A live agent is reattached. A dead one is replaced,
 * after what it finished is brought to the leader. A host that does not confirm its state, or a sync that fails, leaves the choice open:
 * nothing is written to the team. The choice is kept once; a retry of the same recovery reads it and does not ask the host again.
 */
async function chooseRemoteRecoveryMode(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  leaderCwd: string,
  worker: WorkerInfo,
  remote: NonNullable<WorkerInfo["remote"]>,
): Promise<RemoteRecoveryDecision> {
  const path = absPath(input.cwd, TeamPaths.recoveryRemoteMode(input.teamName, recoveryId));
  const saved = await readRemoteRecoveryChoice(path);
  if (saved !== null) return { ok: true, choice: saved };
  const probed = await readRemoteWorkerHostState(input.teamName, worker.name, leaderCwd, remote);
  if (!probed.ok) return { ok: false, message: probed.message };
  const { state } = probed;
  // Read before the new panel is configured: a retry after the configuration was written finds the new attempt there.
  const previousAttemptId = worker.launch_attempt_id ?? null;
  if (state.alive) {
    if (state.launchAttemptId === null) {
      return { ok: false, message: `${remote.host} reports a live ${worker.name} without its launch attempt` };
    }
    const choice = await saveRemoteRecoveryChoice(path, {
      mode: "reattach",
      host_attempt_id: state.launchAttemptId,
      previous_attempt_id: previousAttemptId,
    });
    return { ok: true, choice };
  }
  if (!state.drained) {
    const drainFailure = await drainDeadRemoteWorker(input, leaderCwd, worker, remote, state);
    if (drainFailure !== null) return { ok: false, message: drainFailure };
  }
  // The new panel writes a new link, which drops the verdicts the old one holds; their reasons are kept in the choice instead.
  const unstoredVerdicts = verdictReasons(await readRemoteLink(input.teamName, worker.name, leaderCwd));
  const choice = await saveRemoteRecoveryChoice(path, {
    mode: "replace",
    host_attempt_id: state.launchAttemptId,
    previous_attempt_id: previousAttemptId,
    ...(unstoredVerdicts.length > 0 ? { unstored_verdicts: unstoredVerdicts } : {}),
  });
  return { ok: true, choice };
}

/** Keeps the reasons a chosen way carries, so the final result of the recovery reports them, also for a retry that reads the choice. */
function rememberUnstoredVerdicts(recoveryId: string, choice: RemoteRecoveryChoice): void {
  if (choice.unstored_verdicts !== undefined) recoveryUnstoredVerdicts.set(recoveryId, choice.unstored_verdicts);
}

async function runRecoverDeadWorkerV2OwnerAttempt(
  input: RecoverDeadWorkerOwnerInput,
): Promise<RecoverDeadWorkerV2Result> {
  const attemptStartedAt = Date.now();
  const reservation = readRecoveryRequestReservation(
    input.cwd,
    input.requestId,
  );
  const recoveryId = reservation?.recovery_id ?? randomUUID();
  let ownerBound = false;
  let ownerFence: OwnerFence | undefined;
  try {
    if (!isValidTeamInstanceId(input.instanceId)) {
      return recoveryError(
        input,
        recoveryId,
        "invalid_persisted_state",
        "team_instance_identity_missing",
      );
    }
    if (
      reservation &&
      (reservation.team_name !== input.teamName ||
        reservation.worker_name !== input.workerName ||
        reservation.instance_id.toLowerCase() !==
          input.instanceId.toLowerCase())
    ) {
      return recoveryError(
        input,
        recoveryId,
        "invalid_persisted_state",
        "recovery_instance_mismatch",
      );
    }
    const savedTimeout = await publishSavedRecoveryTimeout(input, recoveryId);
    if (savedTimeout) return savedTimeout;
    const expectedInstanceId = input.instanceId;
    const beforeOwner = await readRevisionedTeamConfig(
      input.teamName,
      input.cwd,
    );
    if (
      (beforeOwner?.config && scaleFenceBlocksTeamMutations(beforeOwner.config)) ||
      (beforeOwner?.config && teamSleepBlocksRecovery(beforeOwner.config))
    ) {
      return recoveryError(input, recoveryId, "team_mutation_busy");
    }
    if (!beforeOwner?.config.instance_id) {
      return recoveryError(
        input,
        recoveryId,
        "invalid_persisted_state",
        "team_instance_identity_unknown",
      );
    }
    if (
      beforeOwner.config.instance_id.toLowerCase() !==
      expectedInstanceId.toLowerCase()
    ) {
      return recoveryError(
        input,
        recoveryId,
        "invalid_persisted_state",
        "team_instance_mismatch",
      );
    }
    let remoteChoice: RemoteRecoveryChoice | undefined;
    const remoteWorker = beforeOwner.config.workers.find(
      (candidate) => candidate.name === input.workerName,
    );
    // The host is asked before any team state changes only while no recovery holds the team, the team is not shutting down, and the
    // deadline has not passed. Otherwise the way is chosen after the team's own checks, so a refusal by another recovery never reaches the host.
    if (
      remoteWorker?.remote !== undefined &&
      !beforeOwner.config.active_recovery &&
      beforeOwner.config.lifecycle_state !== "shutting_down" &&
      beforeOwner.config.lifecycle_state !== "stopped" &&
      !(await isRecoveryPastDeadline(input, recoveryId, attemptStartedAt))
    ) {
      // The host decides the way before any team state changes, so an unconfirmed host leaves the team as it was.
      const decision = await chooseRemoteRecoveryMode(
        input,
        recoveryId,
        beforeOwner.config.leader_cwd ?? input.cwd,
        remoteWorker,
        remoteWorker.remote,
      );
      if (!decision.ok)
        return recoveryError(input, recoveryId, "worker_liveness_unknown", decision.message);
      remoteChoice = decision.choice;
      rememberUnstoredVerdicts(recoveryId, decision.choice);
    }
    const instance = createTeamInstanceBinding({
      teamName: input.teamName,
      cwd: input.cwd,
      instanceId: expectedInstanceId,
    });
    let existingAttempt: TeamConfig["active_recovery"] | undefined;
    const owner = await withTeamInstanceLifecycleLock(
      instance.cwd,
      instance.team_name,
      async () => {
        await assertTeamInstanceUnderLock(instance);
        let electedOwner = await ensureRecoveryOwner(
          input.teamName,
          input.cwd,
          input,
          undefined,
          instance,
        );
        existingAttempt = electedOwner.config.active_recovery;
        if (!existingAttempt) {
          const nextRevision = electedOwner.stateRevision + 1;
          const electedConfig: TeamConfig = {
            ...electedOwner.config,
            state_revision: nextRevision,
            active_recovery: {
              request_id: input.requestId,
              recovery_id: recoveryId,
              worker_name: input.workerName,
              owner_epoch: electedOwner.fence.epoch,
              owner_nonce: electedOwner.fence.nonce,
              phase: "reserved",
              state_revision: nextRevision,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          };
          if (
            !(await saveTeamConfigAtRevision(
              electedConfig,
              electedOwner.stateRevision,
              input.cwd,
            ))
          ) {
            throw new Error("stale_state_revision");
          }
          existingAttempt = electedConfig.active_recovery;
          electedOwner = {
            ...electedOwner,
            config: electedConfig,
            stateRevision: nextRevision,
          };
        }
        await assertTeamInstanceUnderLock(instance);
        return electedOwner;
      },
    );
    ownerBound = true;
    ownerFence = owner.fence;
    const expired = await finalizeRecoveryPastDeadline(
      input,
      recoveryId,
      owner.fence,
      instance,
      attemptStartedAt,
    );
    if (expired) return expired;
    if (
      existingAttempt &&
      (existingAttempt.request_id !== input.requestId ||
        existingAttempt.recovery_id !== recoveryId ||
        existingAttempt.worker_name !== input.workerName)
    ) {
      return recoveryError(input, recoveryId, "team_mutation_busy");
    }
    if (
      owner.config.lifecycle_state === "shutting_down" ||
      owner.config.lifecycle_state === "stopped"
    ) {
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(input, recoveryId, "team_shutting_down"),
      );
    }
    if (
      scaleFenceBlocksTeamMutations(owner.config) ||
      teamSleepBlocksRecovery(owner.config)
    )
      return recoveryError(input, recoveryId, "team_mutation_busy");

    const worker = owner.config.workers.find(
      (candidate) => candidate.name === input.workerName,
    );
    if (!worker)
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(input, recoveryId, "worker_not_found"),
      );
    if (!worker.launch_descriptor)
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(input, recoveryId, "launch_metadata_incomplete"),
      );
    let launchDescriptor: WorkerLaunchDescriptor;
    try {
      launchDescriptor = validateWorkerLaunchDescriptor(
        worker.launch_descriptor,
      );
      if (worker.worker_cli !== launchDescriptor.provider)
        throw new Error("provider mismatch");
      if (worker.remote !== undefined) {
        // The panel of a remote worker runs the node of this process. A fresh descriptor names it, so a node or OMC update since the start
        // does not block the recovery.
        const leaderCwd = owner.config.leader_cwd ?? input.cwd;
        if (!isRemoteLaunch(launchDescriptor, input.teamName, worker.name, leaderCwd))
          throw new Error("remote launch mismatch");
        launchDescriptor = buildRemoteLaunchDescriptor(
          launchDescriptor.provider,
          launchDescriptor.model,
          remoteSpecPath(leaderCwd, input.teamName, worker.name),
        );
      }
      // A remote panel is built above from this leader's own CLI and checked by isRemoteLaunch. No container launch record
      // belongs to it, and a team with container workers would refuse it.
      if (worker.remote === undefined)
        assertHostRecordedLaunch(launchDescriptor, input.teamName, worker.name, input.cwd);
    } catch {
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(input, recoveryId, "launch_descriptor_unresolvable"),
      );
    }
    if (!owner.config.tmux_session)
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(input, recoveryId, "team_session_dead"),
      );
    if (
      owner.config.tmux_session.startsWith("cmux:") ||
      isHerdrSessionTarget(owner.config.tmux_session)
    ) {
      if (
        !owner.config.leader_pane_id ||
        !(await workerPaneBelongsToOwnedProviderTarget({
          provider: providerForTeamTarget(owner.config.tmux_session),
          providerTarget: owner.config.tmux_session,
          paneId: owner.config.leader_pane_id,
        }))
      )
        return finalizeBoundRecoveryOwnerTerminal(
          input,
          recoveryId,
          recoveryError(input, recoveryId, "team_session_dead"),
        );
    } else {
      const tmuxServerIdentity = owner.config.tmux_server_identity;
      if (!isValidTmuxServerIdentity(tmuxServerIdentity)) {
        return finalizeBoundRecoveryOwnerTerminal(
          input,
          recoveryId,
          recoveryError(input, recoveryId, "team_session_dead"),
        );
      }
      const serverState = await observeTmuxServerIdentity(tmuxServerIdentity);
      if (serverState === "unknown") {
        return finalizeBoundRecoveryOwnerTerminal(
          input,
          recoveryId,
          recoveryError(input, recoveryId, "team_session_dead"),
        );
      }
      if (
        serverState === "matching" &&
        (!owner.config.leader_pane_id ||
          !(await workerPaneBelongsToOwnedProviderTarget({
            provider: "tmux",
            providerTarget: owner.config.tmux_session,
            paneId: owner.config.leader_pane_id,
            tmuxServerIdentity,
          })))
      ) {
        return finalizeBoundRecoveryOwnerTerminal(
          input,
          recoveryId,
          recoveryError(input, recoveryId, "team_session_dead"),
        );
      }
    }

    // The host is asked here when the way was not chosen above, for an own recovery that already holds the team. A refusal returns
    // without finalizing, so a retry asks the host again.
    if (worker.remote !== undefined && remoteChoice === undefined) {
      const decision = await chooseRemoteRecoveryMode(
        input,
        recoveryId,
        owner.config.leader_cwd ?? input.cwd,
        worker,
        worker.remote,
      );
      if (!decision.ok)
        return recoveryError(input, recoveryId, "worker_liveness_unknown", decision.message);
      remoteChoice = decision.choice;
      rememberUnstoredVerdicts(recoveryId, decision.choice);
    }

    const refusalSettlementPending = await hasRecoveryRefusalSettlement(
      input,
      recoveryId,
    );
    let refusalClaimSettlement = refusalSettlementPending;

    const replacementGeneration =
      existingAttempt &&
      worker.recovery_id === recoveryId &&
      typeof worker.replacement_generation === "number"
        ? worker.replacement_generation
        : (worker.replacement_generation ?? 0) + 1;
    const attempt = await readOrCreateRecoveryAttempt(
      input,
      recoveryId,
      replacementGeneration,
    );
    if (
      !refusalClaimSettlement &&
      (await hasPersistedRecoveryGateRefusal(
        input,
        recoveryId,
        input.workerName,
        attempt.replacement_generation,
      ))
    ) {
      refusalClaimSettlement = true;
      await recordRecoveryRefusalSettlement(input, recoveryId);
    }
    // A stopped worker's pane is the one it was parked with, whatever an earlier recovery recorded as its original pane.
    const originalPaneId =
      worker.parked && !worker.pane_id
        ? worker.parked.pane_id
        : (existingAttempt?.original_pane_id ?? worker.pane_id);
    const sagaInput: RecoverySagaInput = {
      requestId: input.requestId,
      recoveryId,
      teamName: input.teamName,
      workerName: input.workerName,
      replacementGeneration: attempt.replacement_generation,
      adoptionToken: attempt.adoption_token,
      originalPaneId,
    };

    const ensureFence = async (): Promise<TeamConfig> => {
      requireOwnerFence(input.cwd, input.teamName, owner.fence);
      await withTeamInstanceLifecycleLock(
        instance.cwd,
        instance.team_name,
        () => assertTeamInstanceUnderLock(instance),
      );
      const current = await readRevisionedTeamConfig(input.teamName, input.cwd);
      if (
        !current ||
        scaleFenceBlocksTeamMutations(current.config) ||
        current.config.active_recovery?.recovery_id !== recoveryId ||
        current.config.active_recovery.owner_epoch !== owner.fence.epoch ||
        current.config.active_recovery.owner_nonce !== owner.fence.nonce
      ) {
        throw new Error("runtime_owner_fence_lost");
      }
      return current.config;
    };
    const releaseRefusalOwnedClaims = async (
      targetRecoveryId: string,
      workerName: string,
    ): Promise<boolean> => {
      const signature = (task: TeamTask): string =>
        `${task.version ?? 1}:${task.owner ?? ""}:${task.claim?.token ?? ""}`;
      const listOwned = async (): Promise<TeamTask[]> => {
        await ensureFence();
        const tasks = await teamListTasks(input.teamName, input.cwd);
        return tasks.filter(
          (task) =>
            task.recovery_reservation?.recovery_id === targetRecoveryId ||
            task.recovery_adoption?.recovery_id === targetRecoveryId ||
            (task.status === "in_progress" && task.owner === workerName),
        );
      };
      const released = new Map<string, string>();
      let pending = new Map<string, TeamTask>();
      for (let pass = 0; pass < 3; pass += 1) {
        for (const task of await listOwned()) pending.set(task.id, task);
        for (const task of pending.values()) {
          const current = signature(task);
          if (released.get(task.id) === current) continue;
          await ensureFence();
          const result = await teamReleaseRecoveryReservation(
            input.teamName,
            input.cwd,
            task.id,
            targetRecoveryId,
            workerName,
          );
          if (!result.ok) return false;
          released.set(task.id, current);
        }
        const changed = new Map<string, TeamTask>();
        for (const task of await listOwned()) {
          if (released.get(task.id) !== signature(task))
            changed.set(task.id, task);
        }
        if (changed.size === 0) return true;
        pending = changed;
      }
      return false;
    };
    /**
     * Points the worker's config output_file at outputFile under the launch-attempt fence. The verdict collector reads
     * that config path, so it must name the file the worker's inbox tells it to write. A lost revision check means a
     * concurrent writer moved the revision: re-read and retry before reporting it as stale.
     */
    const alignWorkerOutputFile = (
      startupContext: StartupPaneContext,
      workerName: string,
      outputFile: string,
    ) =>
      withWorkerLaunchAttemptFence(
        startupContext.attempt,
        async (): Promise<"aligned" | "missing" | "stale"> => {
          await ensureFence();
          for (let round = 0; round < 3; round += 1) {
            const current = await readRevisionedTeamConfig(
              input.teamName,
              input.cwd,
            );
            if (!current) return "missing";
            if (
              current.config.workers.find(
                (candidate) => candidate.name === workerName,
              )?.output_file === outputFile
            )
              return "aligned";
            const next: TeamConfig = {
              ...current.config,
              workers: current.config.workers.map((candidate) =>
                candidate.name === workerName
                  ? { ...candidate, output_file: outputFile }
                  : candidate,
              ),
              state_revision: current.stateRevision + 1,
            };
            if (
              await saveTeamConfigAtRevision(
                next,
                current.stateRevision,
                input.cwd,
              )
            )
              return "aligned";
          }
          return "stale";
        },
      );
    let committedReplacementLiveness: WorkerPaneLiveness | null = null;

    const deps: RecoverySagaDependencies = {
      cwd: input.cwd,
      // A refused binary ends a recovery that holds no pane, split marker or reservation, after the liveness decision
      // and before any task is reserved. A recovery that holds one keeps the spawn path, which stops that pane first;
      // an unreadable split marker state keeps the refusal transient.
      refuseBeforeReservation: async (sagaInput) => {
        const current = await ensureFence();
        const currentWorker = current.workers.find(
          (candidate) => candidate.name === sagaInput.workerName,
        );
        if (!currentWorker) return null;
        if (refusalSettlementPending) return "refused_resources_held";
        if (!workerBinaryAttestationRefused(launchDescriptor)) {
          return refusalClaimSettlement ? "refused_resources_held" : null;
        }
        refusalClaimSettlement = true;
        await recordRecoveryRefusalSettlement(input, recoveryId);
        const holds = await recoveryHoldsPaneOrTasks(
          input,
          sagaInput.recoveryId,
          currentWorker,
        );
        if (holds === null) return "worker_cleanup_incomplete";
        return holds ? "refused_resources_held" : "worker_binary_attestation_failed";
      },
      isCommittedReplacement: async (sagaInput) => {
        const current = await ensureFence();
        const currentWorker = current.workers.find(
          (candidate) => candidate.name === sagaInput.workerName,
        );
        if (!currentWorker) return false;
        return (
          resolveCommittedRecoveryPaneAttempt(
            current.active_recovery,
            sagaInput.recoveryId,
            sagaInput.replacementGeneration,
            currentWorker,
          ) !== null
        );
      },
      getLiveness: async () => {
        const config = await ensureFence();
        const currentWorker = config.workers.find(
          (candidate) => candidate.name === input.workerName,
        );
        const committedReplacement =
          existingAttempt?.recovery_id === recoveryId &&
          currentWorker?.recovery_id === recoveryId &&
          currentWorker.replacement_generation ===
            attempt.replacement_generation &&
          Boolean(currentWorker.pane_id && currentWorker.pane_attempt_id);
        if (!committedReplacement) {
          if (
            !originalPaneId?.trim() ||
            (currentWorker ? recordedPaneId(currentWorker) : undefined) !==
              originalPaneId
          ) {
            const currentLaunch = await loadCurrentWorkerLaunchAttempt({
              cwd: input.cwd,
              teamName: input.teamName,
              instanceId: instance.instance_id,
              workerName: input.workerName,
              provider: launchDescriptor.provider,
            });
            if (!currentLaunch) return "unknown";
            if (!config.leader_pane_id) return "unknown";
            let currentPaneLiveness: WorkerPaneLiveness;
            let adoptedOwnership: WorkerPaneOwnership | null = null;
            // Classify through the provider-aware helper so herdr worker
            // panes are not adopted as cmux surfaces.
            const launchPaneProvider = providerForTeamTarget(
              config.tmux_session,
              currentLaunch.pane_id,
            );
            if (launchPaneProvider === "tmux") {
              const serverIdentity = config.tmux_server_identity;
              if (!isValidTmuxServerIdentity(serverIdentity)) return "unknown";
              const serverState =
                await observeTmuxServerIdentity(serverIdentity);
              if (serverState === "unknown") return "unknown";
              if (serverState === "dead") {
                // A dead original tmux server proves its panes absent, but
                // provider cleanup below still relies on the launch receipt.
                currentPaneLiveness = "dead";
              } else {
                const adopted = await adoptWorkerPaneOwnership({
                  provider: "tmux",
                  providerTarget: config.tmux_session,
                  paneId: currentLaunch.pane_id,
                  leaderPaneId: config.leader_pane_id,
                  reservedPaneIds: config.workers
                    .filter((candidate) => candidate.name !== input.workerName)
                    .map((candidate) => candidate.pane_id)
                    .filter((paneId): paneId is string => Boolean(paneId)),
                  tmuxServerIdentity: serverIdentity,
                });
                if (!adopted.ok) return "unknown";
                adoptedOwnership = adopted.ownership;
                currentPaneLiveness = await getOwnedWorkerLiveness(
                  adopted.ownership,
                );
              }
            } else {
              const adopted = await adoptWorkerPaneOwnership({
                provider: launchPaneProvider,
                providerTarget: config.tmux_session,
                paneId: currentLaunch.pane_id,
                leaderPaneId: config.leader_pane_id,
                reservedPaneIds: config.workers
                  .filter((candidate) => candidate.name !== input.workerName)
                  .map((candidate) => candidate.pane_id)
                  .filter((paneId): paneId is string => Boolean(paneId)),
              });
              if (!adopted.ok) return "unknown";
              adoptedOwnership = adopted.ownership;
              currentPaneLiveness = await getOwnedWorkerLiveness(
                adopted.ownership,
              );
            }
            let currentLiveness = await getWorkerExecutionLiveness(
              input.teamName,
              input.cwd,
              instance.instance_id,
              {
                name: input.workerName,
                pane_id: currentLaunch.pane_id,
                worker_cli: launchDescriptor.provider,
                launch_attempt_id: currentLaunch.attempt_id,
                launch_descriptor: launchDescriptor,
              },
              config,
            );
            if (
              currentLiveness === "unknown" &&
              (await resumeRefusedAdoptedPaneRetirement(
                instance,
                input,
                config,
                currentLaunch,
                recoveryId,
                attempt.replacement_generation,
              ))
            ) {
              currentLiveness = await getWorkerExecutionLiveness(
                input.teamName,
                input.cwd,
                instance.instance_id,
                {
                  name: input.workerName,
                  pane_id: currentLaunch.pane_id,
                  worker_cli: launchDescriptor.provider,
                  launch_attempt_id: currentLaunch.attempt_id,
                  launch_descriptor: launchDescriptor,
                },
                config,
              );
            }
            if (currentLaunch.context?.kind === "recovery") {
              if (
                currentLaunch.context.recovery_id !== recoveryId ||
                currentLaunch.context.replacement_generation !==
                  attempt.replacement_generation
              )
                return "unknown";
              if (currentLiveness === "unknown") return "unknown";
              if (
                currentLiveness === "alive" &&
                currentPaneLiveness !== "alive"
              )
                return "alive";
              return "dead";
            }
            if (
              currentLaunch.context?.kind !== "initial" ||
              currentLiveness !== "alive" ||
              !currentWorker
            ) {
              return currentLiveness;
            }
            if (currentPaneLiveness !== "alive") return "alive";
            if (!adoptedOwnership) return currentLiveness;
            const reconciled = await withWorkerLaunchAttemptFence(
              currentLaunch,
              async () => {
                await ensureFence();
                const latest = await readRevisionedTeamConfig(
                  input.teamName,
                  input.cwd,
                );
                if (!latest) return false;
                const latestWorker = latest.config.workers.find(
                  (candidate) => candidate.name === input.workerName,
                );
                if (!latestWorker) return false;
                const nextRevision = latest.stateRevision + 1;
                const next: TeamConfig = {
                  ...latest.config,
                  state_revision: nextRevision,
                  active_recovery: latest.config.active_recovery
                    ? {
                        ...latest.config.active_recovery,
                        state_revision: nextRevision,
                        updated_at: new Date().toISOString(),
                      }
                    : undefined,
                  workers: latest.config.workers.map((candidate) =>
                    candidate.name === input.workerName
                      ? {
                          ...candidate,
                          pane_id: currentLaunch.pane_id,
                          launch_attempt_id: currentLaunch.attempt_id,
                          worker_cli: currentLaunch.provider,
                          operational_state: "active" as const,
                        }
                      : candidate,
                  ),
                };
                return saveTeamConfigAtRevision(
                  next,
                  latest.stateRevision,
                  input.cwd,
                );
              },
            );
            if (!reconciled.ok || !reconciled.value) return "unknown";
            sagaInput.originalPaneId = currentLaunch.pane_id;
            return "alive";
          }
          const recordedPane = currentWorker
            ? recordedPaneId(currentWorker)
            : undefined;
          if (!currentWorker?.launch_attempt_id || !recordedPane)
            return "unknown";
          const originalLaunch = await loadWorkerLaunchAttempt({
            cwd: input.cwd,
            teamName: input.teamName,
            instanceId: instance.instance_id,
            workerName: input.workerName,
            paneId: recordedPane,
            provider: launchDescriptor.provider,
            attemptId: currentWorker.launch_attempt_id,
            runtimeCliPath: resolveRuntimeCliPath(),
          });
          if (!originalLaunch) return "unknown";
          return getWorkerExecutionLiveness(
            input.teamName,
            input.cwd,
            instance.instance_id,
            {
              name: input.workerName,
              pane_id: recordedPane,
              worker_cli: launchDescriptor.provider,
              launch_attempt_id: currentWorker.launch_attempt_id,
              launch_descriptor: launchDescriptor,
            },
            config,
          );
        }

        if (currentWorker) {
          committedReplacementLiveness = await getWorkerExecutionLiveness(
            input.teamName,
            input.cwd,
            instance.instance_id,
            currentWorker,
            config,
          );
          if (committedReplacementLiveness === "unknown" && currentWorker.pane_id) {
            const launch =
              (await loadCurrentWorkerLaunchAttempt({
                cwd: input.cwd,
                teamName: input.teamName,
                instanceId: instance.instance_id,
                workerName: input.workerName,
                provider: launchDescriptor.provider,
              })) ??
              (currentWorker.launch_attempt_id
                ? await loadWorkerLaunchAttempt({
                    cwd: input.cwd,
                    teamName: input.teamName,
                    instanceId: instance.instance_id,
                    workerName: input.workerName,
                    paneId: currentWorker.pane_id,
                    provider: launchDescriptor.provider,
                    attemptId: currentWorker.launch_attempt_id,
                    runtimeCliPath: resolveRuntimeCliPath(),
                  })
                : null);
            if (
              launch &&
              (await resumeRefusedAdoptedPaneRetirement(
                instance,
                input,
                config,
                launch,
                recoveryId,
                attempt.replacement_generation,
              ))
            ) {
              committedReplacementLiveness = await getWorkerExecutionLiveness(
                input.teamName,
                input.cwd,
                instance.instance_id,
                currentWorker,
                config,
              );
            }
          }
        } else {
          committedReplacementLiveness = "unknown";
        }
        return committedReplacementLiveness;
      },
      listOwnedInProgressTasks: async () => {
        const tasks = await teamListTasks(input.teamName, input.cwd);
        if (workerBinaryAttestationRefused(launchDescriptor)) {
          refusalClaimSettlement = true;
          await recordRecoveryRefusalSettlement(input, recoveryId);
        }
        if (refusalClaimSettlement) {
          return tasks.filter(
            (task) =>
              task.recovery_reservation?.recovery_id === recoveryId ||
              task.recovery_adoption?.recovery_id === recoveryId ||
              (task.status === "in_progress" &&
                task.owner === input.workerName),
          );
        }
        // A reattached worker keeps its open claims on its live agent: nothing is reserved, requeued or adopted.
        if (remoteChoice?.mode === "reattach") return [];
        return selectRecoveryReplayTasks(
          tasks,
          input.workerName,
          recoveryId,
          committedReplacementLiveness,
        );
      },
      validateCheckpoint: async (teamName, task) => {
        const persisted = task.recovery_reservation ?? task.recovery_adoption;
        if (persisted?.recovery_id === recoveryId) {
          const selected = await readTaskRecoveryCheckpoint(
            persisted.checkpoint_path,
          );
          if (
            selected.ok &&
            selected.checkpoint.sequence === persisted.continuation_sequence &&
            selected.checkpoint.resume_payload_hash ===
              persisted.checkpoint_hash
          ) {
            return { ok: true, sequence: selected.checkpoint.sequence };
          }
          return {
            ok: false,
            error: selected.ok
              ? "recovery_checkpoint_stale"
              : (`recovery_checkpoint_${selected.error}` as RecoverDeadWorkerV2Error),
          };
        }
        const selected = await selectTaskRecoveryCheckpoint(
          teamName,
          { ...task, version: task.version ?? 1 },
          input.cwd,
        );
        if (selected.ok)
          return { ok: true, sequence: selected.checkpoint.sequence };
        const errorByState: Record<
          typeof selected.error,
          RecoverDeadWorkerV2Error
        > = {
          missing: "recovery_checkpoint_missing",
          malformed: "recovery_checkpoint_malformed",
          stale: "recovery_checkpoint_stale",
          ambiguous: "recovery_checkpoint_ambiguous",
        };
        return { ok: false, error: errorByState[selected.error] };
      },
      requeue: async (sagaInput, taskId, adoptionTokenHash) => {
        await ensureFence();
        const currentTask = await teamReadTask(
          input.teamName,
          taskId,
          input.cwd,
        );
        if (
          currentTask?.recovery_adoption?.recovery_id === sagaInput.recoveryId
        ) {
          return {
            ok: true,
            sequence: currentTask.recovery_adoption.continuation_sequence,
          };
        }
        const result = await teamRequeueRecoveredTask(
          input.teamName,
          input.cwd,
          {
            recoveryId: sagaInput.recoveryId,
            requestId: sagaInput.requestId,
            taskId,
            replacementWorker: sagaInput.workerName,
            replacementGeneration: sagaInput.replacementGeneration,
            adoptionTokenHash,
          },
        );
        return result.ok
          ? { ok: true, sequence: result.reservation.continuation_sequence }
          : {
              ok: false,
              error: result.error.startsWith("checkpoint_")
                ? (`recovery_${result.error}` as RecoverDeadWorkerV2Error)
                : "task_requeue_failed",
            };
      },
      releaseReservation: async (sagaInput, taskId) => {
        await ensureFence();
        const released = await teamReleaseRecoveryReservation(
          input.teamName,
          input.cwd,
          taskId,
          sagaInput.recoveryId,
          input.workerName,
        );
        return released.ok;
      },
      spawnGatedPane: async (sagaInput, options) => {
        const cleanupOnly = options?.cleanupOnly === true;
        if (cleanupOnly) {
          refusalClaimSettlement = true;
          await recordRecoveryRefusalSettlement(input, recoveryId);
        }
        const assertAttested = (): void => {
          if (cleanupOnly) {
            throw new Error(
              `worker_binary_attestation_failed:${launchDescriptor.provider}:binary_replaced`,
            );
          }
          assertWorkerBinaryAttested(
            launchDescriptor.provider,
            launchDescriptor.binary_attestation,
          );
        };
        const config = await ensureFence();
        const currentWorker = config.workers.find(
          (candidate) => candidate.name === sagaInput.workerName,
        );
        if (!currentWorker) return { ok: false, error: "worker_not_found" };
        const reservedPaneIds = config.workers
          .filter((candidate) => candidate.name !== sagaInput.workerName)
          .map((candidate) => candidate.pane_id)
          .filter((paneId): paneId is string => Boolean(paneId));
        const leaderPaneId = config.leader_pane_id ?? "";
        if (!leaderPaneId) return { ok: false, error: "spawn_failed" };
        const adoptRecordedPane = async (
          paneId: string,
        ): Promise<WorkerPaneOwnership | null> => {
          const adopted = await adoptWorkerPaneOwnership({
            provider: providerForTeamTarget(
              owner.config.tmux_session!,
              paneId,
            ),
            providerTarget: owner.config.tmux_session!,
            paneId,
            leaderPaneId,
            reservedPaneIds,
            ...(tmuxServerIdentityForTarget(
              owner.config.tmux_session!,
              owner.config.tmux_server_identity,
            )
              ? {
                  tmuxServerIdentity: tmuxServerIdentityForTarget(
                    owner.config.tmux_session!,
                    owner.config.tmux_server_identity,
                  ),
                }
              : {}),
          });
          return adopted.ok ? adopted.ownership : null;
        };
        const unadoptedRecordedPane = (paneId: string) =>
          configuredPaneOwnership(owner.config, { pane_id: paneId });
        const settleRecordedRecoveryPanes = (error: unknown) =>
          refuseRecordedRecoveryPanes(
            instance,
            input,
            sagaInput.recoveryId,
            error,
            adoptRecordedPane,
            unadoptedRecordedPane,
          );
        const latchRefusal = async (error: unknown): Promise<void> => {
          if (!isWorkerBinaryAttestationRefusal(error)) return;
          refusalClaimSettlement = true;
          await recordRecoveryRefusalSettlement(input, recoveryId);
        };
        const refuseAdoptedAndSettlePanes = async (
          ownership: WorkerPaneOwnership,
          paneAttemptId: string,
          error: unknown,
        ): Promise<RecoverDeadWorkerV2Error> => {
          await latchRefusal(error);
          const refused = await refuseAdoptedRecoveryPane(
            instance,
            input,
            sagaInput.recoveryId,
            launchDescriptor.provider,
            ownership,
            paneAttemptId,
            error,
          );
          if (refused !== "worker_binary_attestation_failed") return refused;
          return settleRecordedRecoveryPanes(error);
        };
        const refuseUnspawnedAndSettlePanes = async (
          ownership: WorkerPaneOwnership,
          paneAttemptId: string,
          error: unknown,
        ): Promise<RecoverDeadWorkerV2Error> => {
          await latchRefusal(error);
          const refused = await refuseUnspawnedRecoveryPane(
            instance,
            input,
            sagaInput.recoveryId,
            ownership,
            paneAttemptId,
            error,
          );
          if (refused !== "worker_binary_attestation_failed") return refused;
          return settleRecordedRecoveryPanes(error);
        };
        const committedPane = resolveCommittedRecoveryPaneAttempt(
          existingAttempt,
          sagaInput.recoveryId,
          sagaInput.replacementGeneration,
          currentWorker,
        );
        if (committedPane) {
          const committedOwnership = configuredPaneOwnership(config, {
            pane_id: committedPane.paneId,
          });
          const committedPaneLiveness = committedOwnership
            ? await getOwnedWorkerLiveness(committedOwnership)
            : "unknown";
          if (committedPaneLiveness === "unknown")
            return { ok: false, error: "runtime_owner_unavailable" };
          if (committedPaneLiveness === "alive") {
            let pending = pendingRecoveryPanes.get(sagaInput.recoveryId);
            if (!pending) {
              const adopted = await adoptWorkerPaneOwnership({
                provider: providerForTeamTarget(
                  owner.config.tmux_session!,
                  committedPane.paneId,
                ),
                providerTarget: owner.config.tmux_session!,
                paneId: committedPane.paneId,
                leaderPaneId,
                reservedPaneIds,
                ...(tmuxServerIdentityForTarget(
                  owner.config.tmux_session!,
                  owner.config.tmux_server_identity,
                )
                  ? {
                      tmuxServerIdentity: tmuxServerIdentityForTarget(
                        owner.config.tmux_session!,
                        owner.config.tmux_server_identity,
                      ),
                    }
                  : {}),
              });
              if (!adopted.ok)
                return { ok: false, error: "worker_activation_failed" };
              try {
                assertAttested();
              } catch (error) {
                return {
                  ok: false,
                  error: await refuseAdoptedAndSettlePanes(
                    adopted.ownership,
                    committedPane.paneAttemptId,
                    error,
                  ),
                };
              }
              try {
                pending = await buildRecoveryPaneContext(
                  input,
                  sagaInput,
                  currentWorker,
                  launchDescriptor,
                  adopted.ownership,
                  committedPane.paneAttemptId,
                  instance.instance_id,
                  true,
                );
                if (!pending.startupContext)
                  return { ok: false, error: "launch_descriptor_unresolvable" };
                pendingRecoveryPanes.set(sagaInput.recoveryId, pending);
              } catch (error) {
                // A transient read failure keeps the committed pane untouched: nothing is stopped, and the next run retries.
                return {
                  ok: false,
                  error: launchRecordUnreadable(error)
                    ? "worker_cleanup_incomplete"
                    : "launch_descriptor_unresolvable",
                };
              }
            }
            // Every adopted pane is checked, including one this owner process already holds: its provider was started by
            // this recovery under an attestation that the binary may no longer satisfy.
            try {
              assertAttested();
            } catch (error) {
              return {
                ok: false,
                error: await refuseAdoptedAndSettlePanes(
                  pending.ownership,
                  pending.paneAttemptId,
                  error,
                ),
              };
            }
            const expected = {
              recovery_id: sagaInput.recoveryId,
              worker_name: sagaInput.workerName,
              replacement_generation: sagaInput.replacementGeneration,
              pane_attempt_id: committedPane.paneAttemptId,
              launch_attempt_id: pending.startupContext!.attempt.attempt_id,
              launch_nonce: pending.startupContext!.attempt.nonce,
            };
            const ready =
              (await waitForRecoveryGateRecord(
                pending.gate.readyPath,
                expected,
                1_000,
              )) === "matched";
            const manifest = await readTeamManifest(input.teamName, input.cwd);
            const projected = manifest?.workers.find(
              (candidate) => candidate.name === sagaInput.workerName,
            );
            const projectedSameAttempt =
              projected?.pane_id === committedPane.paneId &&
              projected.pane_attempt_id === committedPane.paneAttemptId &&
              projected.recovery_id === sagaInput.recoveryId &&
              projected.replacement_generation ===
                sagaInput.replacementGeneration;
            if (!ready || !projectedSameAttempt)
              return { ok: false, error: "worker_activation_failed" };
            return {
              ok: true,
              paneId: pending.ownership.paneId,
              paneAttemptId: pending.paneAttemptId,
              committed: true,
              stateRevision: config.state_revision ?? 0,
              manifestSync: "synced",
            };
          }
        }

        const runtimeCliPath = resolveRuntimeCliPath();
        const currentLaunch = await loadCurrentWorkerLaunchAttempt({
          cwd: input.cwd,
          teamName: input.teamName,
          instanceId: instance.instance_id,
          workerName: sagaInput.workerName,
          provider: launchDescriptor.provider,
        });
        if (currentLaunch) {
          const currentLiveness = await getWorkerExecutionLiveness(
            input.teamName,
            input.cwd,
            instance.instance_id,
            {
              name: sagaInput.workerName,
              pane_id: currentLaunch.pane_id,
              worker_cli: launchDescriptor.provider,
              launch_attempt_id: currentLaunch.attempt_id,
              launch_descriptor: launchDescriptor,
            },
            config,
          );
          if (currentLiveness !== "dead") {
            const context = currentLaunch.context;
            if (
              context?.kind !== "recovery" ||
              context.recovery_id !== sagaInput.recoveryId ||
              context.replacement_generation !== sagaInput.replacementGeneration
            ) {
              return { ok: false, error: "worker_activation_failed" };
            }
            const adopted = await adoptWorkerPaneOwnership({
              provider: providerForTeamTarget(
                owner.config.tmux_session!,
                currentLaunch.pane_id,
              ),
              providerTarget: owner.config.tmux_session!,
              paneId: currentLaunch.pane_id,
              leaderPaneId,
              reservedPaneIds,
              ...(tmuxServerIdentityForTarget(
                owner.config.tmux_session!,
                owner.config.tmux_server_identity,
              )
                ? {
                    tmuxServerIdentity: tmuxServerIdentityForTarget(
                      owner.config.tmux_session!,
                      owner.config.tmux_server_identity,
                    ),
                  }
                : {}),
            });
            if (!adopted.ok) {
              let refusal: unknown = null;
              try {
                assertAttested();
              } catch (error) {
                refusal = error;
              }
              if (refusal && isWorkerBinaryAttestationRefusal(refusal)) {
                const ownership = configuredPaneOwnership(config, {
                  pane_id: currentLaunch.pane_id,
                });
                if (ownership && (await paneProvenDead(ownership))) {
                  return {
                    ok: false,
                    error: await refuseAdoptedAndSettlePanes(
                      ownership,
                      context.pane_attempt_id,
                      refusal,
                    ),
                  };
                }
                return { ok: false, error: "worker_cleanup_incomplete" };
              }
              return { ok: false, error: "worker_activation_failed" };
            }
            try {
              assertAttested();
            } catch (error) {
              return {
                ok: false,
                error: await refuseAdoptedAndSettlePanes(
                  adopted.ownership,
                  context.pane_attempt_id,
                  error,
                ),
              };
            }
            let resumed: PendingRecoveryPane;
            try {
              resumed = await buildRecoveryPaneContext(
                input,
                sagaInput,
                currentWorker,
                launchDescriptor,
                adopted.ownership,
                context.pane_attempt_id,
                instance.instance_id,
                true,
              );
            } catch (error) {
              if (launchRecordUnreadable(error))
                return { ok: false, error: "worker_cleanup_incomplete" };
              throw error;
            }
            resumed.startupContext = {
              ownership: adopted.ownership,
              attempt: currentLaunch,
              provider: launchDescriptor.provider,
            };
            pendingRecoveryPanes.set(sagaInput.recoveryId, resumed);
            const ready = await waitForRecoveryGateRecord(
              resumed.gate.readyPath,
              {
                recovery_id: sagaInput.recoveryId,
                worker_name: sagaInput.workerName,
                replacement_generation: sagaInput.replacementGeneration,
                pane_attempt_id: context.pane_attempt_id,
                launch_attempt_id: currentLaunch.attempt_id,
                launch_nonce: currentLaunch.nonce,
              },
              5_000,
            );
            return ready === "matched"
              ? {
                  ok: true,
                  paneId: currentLaunch.pane_id,
                  paneAttemptId: context.pane_attempt_id,
                  committed: false,
                }
              : { ok: false, error: "startup_ack_timeout" };
          }
        }

        const priorLaunches = currentLaunch ? [currentLaunch] : [];
        const recordedPane = recordedPaneId(currentWorker);
        if (currentWorker.launch_attempt_id) {
          if (!recordedPane)
            return { ok: false, error: "worker_cleanup_incomplete" };
          if (currentLaunch?.attempt_id === currentWorker.launch_attempt_id) {
            if (currentLaunch.pane_id !== recordedPane) {
              return { ok: false, error: "worker_cleanup_incomplete" };
            }
          } else {
            const persistedLaunch = await loadWorkerLaunchAttempt({
              cwd: input.cwd,
              teamName: input.teamName,
              instanceId: instance.instance_id,
              workerName: sagaInput.workerName,
              paneId: recordedPane,
              provider: launchDescriptor.provider,
              attemptId: currentWorker.launch_attempt_id,
              runtimeCliPath,
            });
            if (
              !persistedLaunch ||
              !(await isWorkerLaunchAttemptAccepted(persistedLaunch))
            ) {
              return { ok: false, error: "worker_cleanup_incomplete" };
            }
            priorLaunches.push(persistedLaunch);
          }
        } else if (recordedPane) {
          // A pane without an exact launch attempt has no provider
          // termination authority. Never fall back to pane-only cleanup.
          return { ok: false, error: "worker_cleanup_incomplete" };
        }
        // The parked pane number of a stopped worker may belong to the leader, a HUD or another pane now (tmux pane ids restart with the server).
        // Such a launch is retired without touching that pane: the retirement still ends its provider, while the pane is neither read,
        // adopted nor killed.
        const stoppedParkedPaneId = isStoppedParkedWorker(currentWorker)
          ? currentWorker.parked?.pane_id
          : undefined;
        for (const priorLaunch of priorLaunches) {
          if (priorLaunch.pane_id === stoppedParkedPaneId) {
            if (
              !(await retireAndCleanupCurrentWorkerLaunchAttempt(
                priorLaunch,
                "recovery_replacement",
                async () => true,
              ))
            )
              return { ok: false, error: "worker_cleanup_incomplete" };
            continue;
          }
          const priorOwnership = configuredPaneOwnership(owner.config, {
            pane_id: priorLaunch.pane_id,
          });
          const adoptPrior = async () =>
            owner.config.tmux_session && leaderPaneId
              ? adoptWorkerPaneOwnership({
                  provider: providerForTeamTarget(
                    owner.config.tmux_session,
                    priorLaunch.pane_id,
                  ),
                  providerTarget: owner.config.tmux_session,
                  paneId: priorLaunch.pane_id,
                  leaderPaneId,
                  reservedPaneIds,
                  ...(tmuxServerIdentityForTarget(
                    owner.config.tmux_session,
                    owner.config.tmux_server_identity,
                  )
                    ? {
                        tmuxServerIdentity: tmuxServerIdentityForTarget(
                          owner.config.tmux_session,
                          owner.config.tmux_server_identity,
                        ),
                      }
                    : {}),
                })
              : null;
          const fence = paneTreeFence(
            priorOwnership,
            async () => (await adoptPrior())?.ok === true,
          );
          const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
            priorLaunch,
            "recovery_replacement",
            async () => {
              const results: PaneTreeTermination[] = [];
              try {
                results.push(...(await fence.terminate()));
                let paneLiveness = priorOwnership
                  ? await getOwnedWorkerLiveness(priorOwnership).catch(
                      () => "unknown" as const,
                    )
                  : ("unknown" as const);
                if (paneLiveness === "dead") return true;
                if (paneLiveness !== "alive") return false;
                const adopted = await adoptPrior();
                if (!adopted?.ok) return false;
                for (
                  let cleanupAttempt = 0;
                  cleanupAttempt < 2;
                  cleanupAttempt++
                ) {
                  const killed = await killOwnedWorkerPane(adopted.ownership).catch(
                    () => null,
                  );
                  if (killed) results.push(killed);
                  paneLiveness = await getOwnedWorkerLiveness(
                    adopted.ownership,
                  ).catch(() => "unknown" as const);
                  if (paneLiveness === "dead") return true;
                  if (paneLiveness !== "alive") return false;
                }
                return false;
              } finally {
                warnPaneTreeSurvivors(sagaInput.workerName, results);
              }
            },
            fence.read,
          );
          if (!cleaned)
            return { ok: false, error: "worker_cleanup_incomplete" };
        }

        try {
          assertAttested();
        } catch (error) {
          // A split an earlier attempt left behind is stopped through the pane its marker names before the refusal is final.
          if (!isWorkerBinaryAttestationRefusal(error))
            return { ok: false, error: recoveryDescriptorError(error) };
          await latchRefusal(error);
          return {
            ok: false,
            error: await refuseRecordedRecoveryPanes(
              instance,
              input,
              sagaInput.recoveryId,
              error,
              async (paneId) => {
                const adopted = await adoptWorkerPaneOwnership({
                  provider: providerForTeamTarget(owner.config.tmux_session!, paneId),
                  providerTarget: owner.config.tmux_session!,
                  paneId,
                  leaderPaneId,
                  reservedPaneIds,
                  ...(tmuxServerIdentityForTarget(
                    owner.config.tmux_session!,
                    owner.config.tmux_server_identity,
                  )
                    ? {
                        tmuxServerIdentity: tmuxServerIdentityForTarget(
                          owner.config.tmux_session!,
                          owner.config.tmux_server_identity,
                        ),
                      }
                    : {}),
                });
                return adopted.ok ? adopted.ownership : null;
              },
              (paneId) => configuredPaneOwnership(owner.config, { pane_id: paneId }),
            ),
          };
        }
        try {
          if (
            !launchProgramUnchanged(
              launchDescriptor,
              input.teamName,
              sagaInput.workerName,
              config.leader_cwd ?? input.cwd,
            )
          )
            throw new Error("provider path changed");
        } catch {
          return { ok: false, error: "launch_descriptor_unresolvable" };
        }

        const paneAttemptId = randomUUID();
        const livePaneIds: string[] = [];
        for (const candidate of config.workers) {
          if (!candidate.pane_id || candidate.name === sagaInput.workerName)
            continue;
          const candidateOwnership = configuredPaneOwnership(config, candidate);
          if (
            candidateOwnership &&
            (await getOwnedWorkerLiveness(candidateOwnership)) === "alive"
          ) {
            livePaneIds.push(candidate.pane_id);
          }
        }
        const splitTarget = livePaneIds.at(-1) ?? leaderPaneId;
        const splitDirection =
          livePaneIds.length > 0 ? ("down" as const) : ("right" as const);
        const workerCwd = currentWorker.working_dir ?? input.cwd;
        const recoveryProvider = providerForTeamTarget(
          owner.config.tmux_session!,
          splitTarget,
        );
        const tmuxServerIdentity = requireTmuxServerIdentity(
          owner.config.tmux_session!,
          owner.config.tmux_server_identity,
        );
        // Same herdr leader exemption as spawnV2Worker: the leader pane
        // deliberately lives outside the team workspace, and the allocation
        // pins the persisted workspace id.
        const herdrLeaderSplitTarget =
          recoveryProvider === "herdr" && splitTarget === leaderPaneId;
        if (
          !herdrLeaderSplitTarget &&
          !(await workerPaneBelongsToOwnedProviderTarget({
            provider: recoveryProvider,
            providerTarget: owner.config.tmux_session!,
            paneId: splitTarget,
            ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
          }))
        )
          return { ok: false, error: "worker_activation_failed" };
        // The decision record is read before any pane is split for this recovery. One that cannot be read ends the recovery
        // here, and the panes an earlier attempt of it split are stopped.
        if (input.resumeConversation === true) {
          let readable = true;
          try {
            await readRecoveryConversation(
              input.cwd,
              input.teamName,
              sagaInput.recoveryId,
              owner.config.workers.some(
                (worker) => worker.name === sagaInput.workerName && worker.remote !== undefined,
              ),
            );
          } catch {
            readable = false;
          }
          if (!readable)
            return {
              ok: false,
              error:
                (await discardRecordedRecoveryPanes(
                  instance,
                  input,
                  sagaInput.recoveryId,
                  adoptRecordedPane,
                  unadoptedRecordedPane,
                )) ?? "invalid_persisted_state",
            };
        }
        try {
          await recordRecoveryPaneSplit(
            input,
            sagaInput.recoveryId,
            paneAttemptId,
          );
        } catch {
          return { ok: false, error: "runtime_owner_unavailable" };
        }
        const paneEnv = recoveryLaunchEnvironment(currentWorker);
        const split = await splitTeamWorkerPaneWithEvidence(
          splitTarget,
          splitDirection,
          workerCwd,
          recoveryProvider,
          tmuxServerIdentity,
          undefined,
          recoveryProvider === "herdr"
            ? herdrWorkspaceIdFromSessionTarget(owner.config.tmux_session!)
            : undefined,
          paneEnv,
        );
        const ownershipResult = proveWorkerPaneOwnership(split, {
          providerTarget: owner.config.tmux_session!,
          leaderPaneId,
          reservedPaneIds,
          ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
        });
        if (!ownershipResult.ok) {
          await recordUnaddressableRecoveryPaneFailure(
            input,
            sagaInput.recoveryId,
            paneAttemptId,
            `pane_identity_${ownershipResult.reason}`,
            split,
          );
          return { ok: false, error: "spawn_failed" };
        }
        if (
          !(await workerPaneBelongsToOwnedProviderTarget({
            provider: ownershipResult.ownership.provider,
            providerTarget: ownershipResult.ownership.providerTarget,
            paneId: ownershipResult.ownership.paneId,
            ...(ownershipResult.ownership.tmuxServerIdentity
              ? {
                  tmuxServerIdentity:
                    ownershipResult.ownership.tmuxServerIdentity,
                }
              : {}),
          }))
        ) {
          await recordUnaddressableRecoveryPaneFailure(
            input,
            sagaInput.recoveryId,
            paneAttemptId,
            "pane_membership_unverified",
            split,
          );
          return { ok: false, error: "worker_activation_failed" };
        }
        // The marker names the pane now that the split has proven it, so a retry from any owner can stop it.
        const markerPath = recoveryPaneSplitPath(
          input,
          sagaInput.recoveryId,
          paneAttemptId,
        );
        try {
          await recordRecoveryPaneSplit(
            input,
            sagaInput.recoveryId,
            paneAttemptId,
            ownershipResult.ownership.paneId,
          );
          unpersistedRecoveryPaneIds.delete(markerPath);
        } catch {
          // No marker names the proven pane, so no retry could stop it: it is stopped now.
          const stopped = await withTeamInstanceLifecycleLock(
            instance.cwd,
            instance.team_name,
            async () => {
              await assertTeamInstanceUnderLock(instance);
              return discardRecoveryPane(
                input,
                sagaInput.recoveryId,
                ownershipResult.ownership,
                paneAttemptId,
              );
            },
          );
          if (!stopped) {
            for (let attempt = 0; attempt < 3; attempt += 1) {
              try {
                await recordRecoveryPaneSplit(
                  input,
                  sagaInput.recoveryId,
                  paneAttemptId,
                  ownershipResult.ownership.paneId,
                );
                unpersistedRecoveryPaneIds.delete(markerPath);
                break;
              } catch {
                if (attempt === 2) {
                  unpersistedRecoveryPaneIds.set(
                    markerPath,
                    ownershipResult.ownership.paneId,
                  );
                  for (let persistAttempt = 0; ; persistAttempt += 1) {
                    try {
                      await recordRecoveryPaneSplitPaneIdFailure(
                        input,
                        sagaInput.recoveryId,
                        paneAttemptId,
                        ownershipResult.ownership.paneId,
                      );
                      break;
                    } catch {
                      if (persistAttempt === 4) break;
                      await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                  }
                } else await new Promise((resolve) => setTimeout(resolve, 10));
              }
            }
          }
          return {
            ok: false,
            error: stopped ? "runtime_owner_unavailable" : "worker_cleanup_incomplete",
          };
        }
        if (recoveryProvider === "tmux") {
          try {
            await applyRequiredLayoutBeforeOwnedLaunch(
              owner.config.tmux_session!,
              ownershipResult.ownership,
              sagaInput.workerName,
            );
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.startsWith("worker_layout_cleanup_unverified:")
            )
              return { ok: false, error: "worker_cleanup_incomplete" };
            await clearRecoveryPaneSplit(
              input,
              sagaInput.recoveryId,
              paneAttemptId,
            );
            return { ok: false, error: "spawn_failed" };
          }
        }
        try {
          assertWorkerBinaryAttested(
            launchDescriptor.provider,
            launchDescriptor.binary_attestation,
          );
        } catch (error) {
          if (isWorkerBinaryAttestationRefusal(error)) {
            return {
              ok: false,
              error: await refuseUnspawnedAndSettlePanes(
                ownershipResult.ownership,
                paneAttemptId,
                error,
              ),
            };
          }
        }
        let pending: PendingRecoveryPane;
        try {
          pending = await buildRecoveryPaneContext(
            input,
            sagaInput,
            currentWorker,
            launchDescriptor,
            ownershipResult.ownership,
            paneAttemptId,
            instance.instance_id,
          );
        } catch {
          return { ok: false, error: "launch_descriptor_unresolvable" };
        }
        pendingRecoveryPanes.set(sagaInput.recoveryId, pending);
        try {
          assertWorkerBinaryAttested(
            launchDescriptor.provider,
            launchDescriptor.binary_attestation,
          );
          // A killed pane can leave its container running under the deterministic name, and the new spawn would fail on that name.
          // Only a new spawn needs the name free: an adopted live pane keeps its container.
          removeWorkerContainer(launchDescriptor, input.teamName, sagaInput.workerName, config.leader_cwd ?? input.cwd);
          // Only a new pane is checked here: an adopted pane keeps the environment it was started with.
          const missingEnvNames = recoveryMissingEnvNamesFor(
            currentWorker,
            pending.gate.env ?? {},
            paneEnv,
            recoveryProvider,
            isContainerLaunch(launchDescriptor, input.teamName, sagaInput.workerName, config.leader_cwd ?? input.cwd)
              ? launchDescriptor.args
              : undefined,
          );
          if (missingEnvNames !== undefined) recoveryMissingEnvNames.set(sagaInput.recoveryId, missingEnvNames);
          pending.startupContext = await spawnOwnedWorkerInPane(
            config.tmux_session,
            pending.ownership,
            {
              teamName: input.teamName,
              instanceId: instance.instance_id,
              workerName: sagaInput.workerName,
              envVars: { OMC_RECOVERY_GATE_SPEC: JSON.stringify(pending.gate) },
              envPassthrough: parseEnvPassthrough(paneEnv.OMC_TEAM_WORKER_ENV_PASSTHROUGH),
              launchBinary: process.execPath,
              launchArgs: [runtimeCliPath, "--recovery-gate"],
              cwd: pending.gate.cwd,
              provider: pending.agentType,
              launchBootstrapPath: runtimeCliPath,
              launchStateCwd: input.cwd,
              launchContext: {
                kind: "recovery",
                recovery_id: sagaInput.recoveryId,
                replacement_generation: sagaInput.replacementGeneration,
                pane_attempt_id: paneAttemptId,
              },
              // The gate's attestation is what the pane's bootstrap spec must carry when the switch requires it.
              ...(pending.gate.binaryAttestation
                ? { binaryAttestation: pending.gate.binaryAttestation }
                : {}),
              ...(ownershipResult.ownership.tmuxServerIdentity
                ? {
                    tmuxServerIdentity:
                      ownershipResult.ownership.tmuxServerIdentity,
                  }
                : {}),
            },
          );
          const ready = await waitForRecoveryGateRecord(
            pending.gate.readyPath,
            {
              recovery_id: sagaInput.recoveryId,
              worker_name: sagaInput.workerName,
              replacement_generation: sagaInput.replacementGeneration,
              pane_attempt_id: paneAttemptId,
              launch_attempt_id: pending.startupContext!.attempt.attempt_id,
              launch_nonce: pending.startupContext!.attempt.nonce,
            },
            30_000,
          );
          if (ready !== "matched") throw new Error("startup_ack_timeout");
          return {
            ok: true,
            paneId: pending.ownership.paneId,
            paneAttemptId,
            committed: false,
          };
        } catch (error) {
          // Refused before the provider spawn, so the split pane has no provider to stop: it is killed alone and kept recorded until proven dead.
          if (isWorkerBinaryAttestationRefusal(error)) {
            return {
              ok: false,
              error: await refuseUnspawnedAndSettlePanes(
                pending.ownership,
                paneAttemptId,
                error,
              ),
            };
          }
          await withTeamInstanceLifecycleLock(
            instance.cwd,
            instance.team_name,
            async () => {
              await assertTeamInstanceUnderLock(instance);
              await cleanupRecoveryPaneAttempt(
                input,
                sagaInput.recoveryId,
                pending,
                error instanceof Error ? error.message : "spawn_failed",
              );
            },
          );
          return {
            ok: false,
            error:
              error instanceof Error && error.message === "startup_ack_timeout"
                ? "startup_ack_timeout"
                : "spawn_failed",
          };
        }
      },
      persistActive: async (sagaInput, paneId) => {
        await ensureFence();
        const current = await readRevisionedTeamConfig(
          input.teamName,
          input.cwd,
        );
        if (!current) throw new Error("invalid_persisted_state");
        const pending = pendingRecoveryPanes.get(sagaInput.recoveryId);
        if (!pending?.startupContext)
          throw new Error("worker_activation_failed");
        const nextWorkers = current.config.workers.map((candidate) =>
          candidate.name === sagaInput.workerName
            ? {
                ...candidate,
                pane_id: paneId,
                pane_attempt_id: pending.paneAttemptId,
                recovery_id: sagaInput.recoveryId,
                replacement_generation: sagaInput.replacementGeneration,
                operational_state: "active" as const,
                ...(candidate.remote !== undefined
                  ? { launch_descriptor: launchDescriptor }
                  : {}),
                ...(pending.startupContext
                  ? {
                      launch_attempt_id:
                        pending.startupContext.attempt.attempt_id,
                    }
                  : {}),
                ...(pending.agentType === "cursor" &&
                shouldInjectContract(
                  normalizeDelegationRole(
                    pending.worker.role,
                  ) as CanonicalTeamRole,
                  pending.agentType,
                )
                  ? {
                      output_file: cliWorkerOutputFilePath(
                        teamStateRoot(input.cwd, input.teamName),
                        sagaInput.workerName,
                        {
                          taskId: pending.worker.assigned_tasks?.[0],
                          assignmentId: `${sagaInput.recoveryId}-${sagaInput.replacementGeneration}`,
                        },
                      ),
                    }
                  : {}),
              }
            : candidate,
        );
        const nextRevision = current.stateRevision + 1;
        const next: TeamConfig = {
          ...current.config,
          workers: nextWorkers,
          state_revision: nextRevision,
          active_recovery: current.config.active_recovery
            ? {
                ...current.config.active_recovery,
                phase: "active",
                state_revision: nextRevision,
                updated_at: new Date().toISOString(),
              }
            : current.config.active_recovery,
        };
        const persisted = await withWorkerLaunchAttemptFence(
          pending.startupContext.attempt,
          () =>
            saveTeamConfigAtRevision(next, current.stateRevision, input.cwd),
        );
        if (!persisted.ok) throw new Error("worker_activation_failed");
        if (!persisted.value) throw new Error("stale_state_revision");
        await clearRecoveryPaneSplit(
          input,
          sagaInput.recoveryId,
          pending.paneAttemptId,
        );
        const manifestSync = await resolveCommittedRecoveryManifestSync(
          () => readTeamManifest(input.teamName, input.cwd),
          {
            workerName: sagaInput.workerName,
            paneId,
            paneAttemptId: pending.paneAttemptId,
            recoveryId: sagaInput.recoveryId,
            replacementGeneration: sagaInput.replacementGeneration,
          },
        );
        return { stateRevision: nextRevision, manifestSync };
      },
      activatePane: async (sagaInput, paneAttemptId) => {
        await ensureFence();
        const pending = pendingRecoveryPanes.get(sagaInput.recoveryId);
        if (!pending || pending.paneAttemptId !== paneAttemptId)
          return { ok: false, error: "worker_activation_failed" };
        if (
          !pending.startupContext ||
          !(await isWorkerLaunchAttemptCurrent(pending.startupContext.attempt))
        ) {
          return { ok: false, error: "worker_activation_failed" };
        }
        const record = {
          recovery_id: sagaInput.recoveryId,
          worker_name: sagaInput.workerName,
          replacement_generation: sagaInput.replacementGeneration,
          pane_attempt_id: paneAttemptId,
          launch_attempt_id: pending.startupContext.attempt.attempt_id,
          launch_nonce: pending.startupContext.attempt.nonce,
          written_at: new Date().toISOString(),
        };
        await mkdir(join(pending.gate.activatePath, ".."), { recursive: true });
        await writeFile(
          pending.gate.activatePath,
          JSON.stringify(record),
          "utf8",
        );
        const adoptedReady = await waitForRecoveryGateRecord(
          `${pending.gate.readyPath}.adoption-ready`,
          record,
          30_000,
        );
        return adoptedReady === "matched" &&
          (await isWorkerLaunchAttemptCurrent(pending.startupContext.attempt))
          ? { ok: true }
          : { ok: false, error: "worker_activation_failed" };
      },
      adoptAll: async (sagaInput, proof, taskIds) => {
        const pending = pendingRecoveryPanes.get(sagaInput.recoveryId);
        if (!pending?.startupContext)
          return { ok: false, error: "worker_activation_failed" };
        const startupAttemptId = pending.startupContext.attempt.attempt_id;
        const adoption = await withWorkerLaunchAttemptFence(
          pending.startupContext.attempt,
          async () => {
            await ensureFence();
            return teamAdoptRecoveryReservations(
              input.teamName,
              input.cwd,
              taskIds,
              sagaInput.workerName,
              proof,
              startupAttemptId,
              adoptionLeaseMs(pending.worker),
            );
          },
        );
        if (!adoption.ok)
          return { ok: false, error: "worker_activation_failed" };
        const results = adoption.value;
        const failed = results.find((result) => !result.ok);
        if (failed && !failed.ok) {
          return {
            ok: false,
            error: failed.error.startsWith("checkpoint_")
              ? (`recovery_${failed.error}` as RecoverDeadWorkerV2Error)
              : "worker_activation_failed",
          };
        }
        const continuations = results
          .filter(
            (
              result,
            ): result is Extract<TaskRecoveryAdoptionResult, { ok: true }> =>
              result.ok,
          )
          .map((result) => ({
            taskId: result.task.id,
            taskVersion: result.task.version ?? 1,
            sequence: result.checkpoint.sequence,
            payload: result.checkpoint.resume_payload,
            claimToken: result.claimToken,
          }));
        const primaryTaskId = continuations[0]?.taskId;
        if (
          primaryTaskId &&
          pending.agentType === "cursor" &&
          shouldInjectContract(
            normalizeDelegationRole(pending.worker.role) as CanonicalTeamRole,
            pending.agentType,
          )
        ) {
          // persistActive names the output file after the worker's first
          // assigned task, while the continuation contract names the adopted
          // task. The verdict collector reads config's file, so realign it.
          // Config keeps one output file per worker, so only the first adopted
          // task's verdict is collected; verdicts of further adopted tasks have
          // no reader (see the PR text).
          const outputFile = cliWorkerOutputFilePath(
            teamStateRoot(input.cwd, input.teamName),
            sagaInput.workerName,
            {
              taskId: primaryTaskId,
              assignmentId: `${sagaInput.recoveryId}-${sagaInput.replacementGeneration}`,
            },
          );
          const aligned = await alignWorkerOutputFile(
            pending.startupContext,
            sagaInput.workerName,
            outputFile,
          );
          if (!aligned.ok || aligned.value === "missing")
            return { ok: false, error: "worker_activation_failed" };
          if (aligned.value === "stale")
            return { ok: false, error: "stale_state_revision" };
        }
        return { ok: true, continuations };
      },
      repairServices: async () => {
        await ensureFence();
        const config = await readTeamConfig(input.teamName, input.cwd);
        return config
          ? reconcileCommittedTeamServices(config, input.cwd)
          : "repair_required";
      },
      writeRun: async (sagaInput, paneAttemptId, continuations) => {
        await ensureFence();
        const pending = pendingRecoveryPanes.get(sagaInput.recoveryId);
        if (
          !pending ||
          pending.paneAttemptId !== paneAttemptId ||
          !pending.startupContext
        ) {
          throw new Error("worker_activation_failed");
        }
        const startupContext = pending.startupContext;
        const startupAttemptId = startupContext.attempt.attempt_id;
        // A reattached agent is already working on its claims: it gets no instruction, only its panel's connection.
        const reattached = pending.remoteChoice?.mode === "reattach";
        // A task this worker already took in this startup attempt proves the start. A replay then publishes nothing,
        // signals nothing and waits for nothing: the pane is working, not idle. A reattach is not a replay: its claims
        // are moved to this attempt below, so they must not end the recovery before the panel is published.
        if (
          continuations.length === 0 &&
          !reattached &&
          (await workerClaimedInStartupAttempt(
            input.teamName,
            sagaInput.workerName,
            startupAttemptId,
            input.cwd,
          ))
        ) {
          pendingRecoveryPanes.delete(sagaInput.recoveryId);
          return;
        }
        // An idle worker that still owns a pending task gets that task. A continuation takes precedence.
        const ownedTask =
          continuations.length === 0 && !reattached
            ? await findPendingOwnedTask(
                input.teamName,
                sagaInput.workerName,
                input.cwd,
              )
            : undefined;
        const workCount = continuations.length + (ownedTask ? 1 : 0);
        const primaryTaskId = continuations[0]?.taskId ?? ownedTask?.id;
        let ownedTaskInstruction: string | undefined;
        if (ownedTask) {
          const recoveryRole = normalizeDelegationRole(
            pending.worker.role,
          ) as CanonicalTeamRole;
          const teamConfig = await readTeamConfig(input.teamName, input.cwd);
          const previousFailures = renderPreviousFailures(ownedTask);
          const outputFile =
            pending.agentType === "cursor"
              ? cliWorkerOutputFilePath(
                  teamStateRoot(input.cwd, input.teamName),
                  sagaInput.workerName,
                  {
                    taskId: ownedTask.id,
                    assignmentId: `${sagaInput.recoveryId}-${sagaInput.replacementGeneration}`,
                  },
                )
              : pending.worker.output_file;
          const contract =
            outputFile && shouldInjectContract(recoveryRole, pending.agentType)
              ? renderCliWorkerOutputContract(recoveryRole, outputFile)
              : undefined;
          if (pending.agentType === "cursor" && contract && outputFile) {
            // The config keeps the output file persistActive named after the first assigned task, or verdict.json when
            // there is none. The inbox names this task's file, so the config must name the same one.
            const aligned = await alignWorkerOutputFile(
              startupContext,
              sagaInput.workerName,
              outputFile,
            );
            if (!aligned.ok || aligned.value === "missing")
              throw new Error("worker_activation_failed");
            if (aligned.value === "stale")
              throw new Error("stale_state_revision");
          }
          ownedTaskInstruction = buildV2TaskInstruction(
            input.teamName,
            sagaInput.workerName,
            {
              subject: ownedTask.subject,
              description: previousFailures
                ? `${ownedTask.description}\n\n${previousFailures}`
                : ownedTask.description,
            },
            ownedTask.id,
            pending.agentType,
            contract,
            prFlowPublishBase(recoveryRole, teamConfig?.pr_flow_base_branch),
            pending.transport,
          );
        }
        const startupBaseline = primaryTaskId
          ? await captureWorkerStartupBaseline(
              input.teamName,
              sagaInput.workerName,
              primaryTaskId,
              input.cwd,
            )
          : null;
        const statusBaseline =
          startupBaseline?.statusFingerprint ??
          workerStatusStartupFingerprint(
            await readWorkerStatus(
              input.teamName,
              sagaInput.workerName,
              input.cwd,
            ),
          );
        const evidencePolicy = getWorkerStartupEvidencePolicy(
          pending.agentType,
          pending.transport,
        );
        const waitForCurrentEvidence = (budgetMs: number) =>
          primaryTaskId && startupBaseline
            ? waitForWorkerStartupEvidence(
                input.teamName,
                sagaInput.workerName,
                primaryTaskId,
                input.cwd,
                startupBaseline,
                startupAttemptId,
                budgetMs,
                () => startupProviderExited(startupContext),
              )
            : waitForWorkerStatusTransition(
                input.teamName,
                sagaInput.workerName,
                input.cwd,
                statusBaseline,
                startupAttemptId,
                budgetMs,
                () => startupProviderExited(startupContext),
              );
        const probeActivity = startupActivitySignal(
          pending.agentType,
          pending.transport,
        )
          ? () =>
              probeStartupPaneActivity(startupContext, {
                attemptAlreadyFenced: true,
              })
          : undefined;
        const waitForBoundedStartupEvidence = (
          resubmit?: () => Promise<StartupInboxResubmitOutcome>,
        ) =>
          settleStartupEvidence(
            evidencePolicy,
            waitForCurrentEvidence,
            resubmit,
            probeActivity,
          );
        const messageProtocol = renderWorkerMessageProtocol({
          teamName: input.teamName,
          workerName: sagaInput.workerName,
          agentType: pending.agentType,
          transport: pending.transport,
        });
        const instruction =
          continuations.length > 0
            ? [
                ...continuations.map((continuation) => {
                  const continuationInstruction =
                    renderRecoveryContinuationInstruction({
                      teamName: input.teamName,
                      workerName: sagaInput.workerName,
                      taskId: continuation.taskId,
                      taskVersion: continuation.taskVersion,
                      claimToken: continuation.claimToken,
                      sequence: continuation.sequence,
                      resumePayload: continuation.payload,
                      agentType: pending.agentType,
                    });
                  const recoveryRole = normalizeDelegationRole(
                    pending.worker.role,
                  ) as CanonicalTeamRole;
                  const recoveryContract =
                    pending.agentType === "cursor" &&
                    shouldInjectContract(recoveryRole, pending.agentType)
                      ? renderCliWorkerOutputContract(
                          recoveryRole,
                          cliWorkerOutputFilePath(
                            teamStateRoot(input.cwd, input.teamName),
                            sagaInput.workerName,
                            {
                              taskId: continuation.taskId,
                              assignmentId: `${sagaInput.recoveryId}-${sagaInput.replacementGeneration}`,
                            },
                          ),
                          {
                            taskId: continuation.taskId,
                            claimToken: continuation.claimToken,
                            taskVersion: continuation.taskVersion,
                            launchAttemptId: startupAttemptId,
                          },
                        )
                      : "";
                  return `${continuationInstruction}${recoveryContract ? `\n${recoveryContract}` : ""}`;
                }),
                messageProtocol,
              ].join("\n\n")
            : (ownedTaskInstruction ??
              ["Recovery completed for this idle worker. Wait for a real team task assignment and do not create or claim fake work.", messageProtocol].join("\n\n"));
        if (!reattached) {
          const inboxPublished = await withWorkerLaunchAttemptFence(
            startupContext.attempt,
            async () => {
              await ensureFence();
              await composeInitialInbox(
                input.teamName,
                sagaInput.workerName,
                instruction,
                input.cwd,
              );
              return true;
            },
          );
          if (!inboxPublished.ok || !inboxPublished.value)
            throw new Error("worker_activation_failed");
        }
        const record = {
          recovery_id: sagaInput.recoveryId,
          worker_name: sagaInput.workerName,
          replacement_generation: sagaInput.replacementGeneration,
          pane_attempt_id: paneAttemptId,
          launch_attempt_id: startupContext.attempt.attempt_id,
          launch_nonce: startupContext.attempt.nonce,
          written_at: new Date().toISOString(),
        };
        // A known provider error (an unknown model, no sign-in) fails every retry the same way. Wherever the
        // provider is found gone, it ends the recovery as not ready, which tears the replacement down and
        // persists the final result, so the recover-worker caller reads the code instead of timing out on a
        // retried transient failure. An unknown exit keeps its own failure.
        const conversationResumed = pending.conversation?.conversation === "resumed";
        // Only a resumed Claude conversation can open the "Resume this conversation?" choice.
        const resumeChoice = conversationResumed && pending.agentType === "claude";
        const failStartup = async (failure: string, providerGone: boolean): Promise<never> => {
          const providerError = providerGone
            ? await readProviderExitError(
                pending.agentType,
                startupContext.attempt.attempt_id,
                () => captureOwnedTeamPane(pending.ownership, { joinWrappedLines: true }),
              )
            : undefined;
          if (providerError)
            failure = `worker_startup_not_ready:provider_exited:${providerError}`;
          else if (conversationResumed && isResumeStartupFailure(failure, providerGone))
            // The resumed conversation did not open: one attempt only, then the owner reports it to the caller.
            failure = "worker_startup_not_ready:conversation_resume_failed";
          if (failure.startsWith("worker_startup_not_ready:")) {
            // This failure is final, so a later recover (new request) must
            // find the worker dead and relaunch it, not confirm the not-ready
            // pane as already running. The launch-attempt fence is released
            // here, which provider cleanup needs. Unverified cleanup is
            // recorded by cleanupRecoveryPaneAttempt and does not reopen the
            // retry loop.
            await withTeamInstanceLifecycleLock(
              instance.cwd,
              instance.team_name,
              async () => {
                await assertTeamInstanceUnderLock(instance);
                await cleanupRecoveryPaneAttempt(
                  input,
                  recoveryId,
                  pending,
                  failure,
                );
              },
            ).catch(() => undefined);
            pendingRecoveryPanes.delete(sagaInput.recoveryId);
          }
          throw new Error(failure);
        };
        const launchedPath = `${pending.gate.runPath}.launched`;
        let launched = await waitForRecoveryGateRecord(
          launchedPath,
          record,
          25,
          5,
        );
        if (launched !== "matched") {
          const runPublished = await withWorkerLaunchAttemptFence(
            startupContext.attempt,
            async () => {
              await ensureFence();
              // A reattached worker's open claims and provider records follow it to this panel's launch attempt before the panel
              // may run. Running it again after an interrupted attempt changes nothing that was already moved.
              if (reattached) {
                try {
                  await teamRebindRemoteClaims(
                    input.teamName,
                    sagaInput.workerName,
                    startupAttemptId,
                    input.cwd,
                    pending.remoteChoice?.previous_attempt_id ?? undefined,
                  );
                } catch (error) {
                  // The rebinding's reason is printed, so a refused claim is not lost behind the generic activation failure.
                  process.stderr.write(
                    `[team/runtime-v2] ${error instanceof Error ? error.message : String(error)}\n`,
                  );
                  throw error;
                }
              }
              await writeFile(
                pending.gate.runPath,
                JSON.stringify(record),
                "utf8",
              );
              return true;
            },
          );
          if (!runPublished.ok || !runPublished.value)
            throw new Error("worker_activation_failed");
          // A provider that exits before the gate's first liveness check never
          // reports launched; the gate's terminal record ends the wait early.
          launched = await waitForRecoveryGateRecord(
            launchedPath,
            record,
            30_000,
            100,
            `${pending.gate.runPath}.terminal`,
          );
        }
        // A superseded attempt fails without classifying or tearing down: its pane is no longer this attempt's to end.
        if (launched !== "matched") {
          if (!(await isWorkerLaunchAttemptCurrent(startupContext.attempt)))
            throw new Error("worker_activation_failed");
          if (launched === "stopped") {
            const rawTerminal = await readFile(
              `${pending.gate.runPath}.terminal`,
              "utf8",
            ).catch(() => null);
            let terminal: ReturnType<
              typeof parseRecoveryGateRefusalTerminal
            > = null;
            if (rawTerminal !== null) {
              try {
                terminal = parseRecoveryGateRefusalTerminal(
                  JSON.parse(rawTerminal),
                );
              } catch {
                terminal = null;
              }
            }
            if (terminal) {
              refusalClaimSettlement = true;
              await recordRecoveryRefusalSettlement(input, recoveryId);
              const stopped = await withTeamInstanceLifecycleLock(
                instance.cwd,
                instance.team_name,
                async () => {
                  await assertTeamInstanceUnderLock(instance);
                  return cleanupRecoveryPaneAttempt(
                    input,
                    recoveryId,
                    pending,
                    "worker_binary_attestation_failed",
                  );
                },
              ).catch(() => false);
              if (!stopped) throw new Error("worker_cleanup_incomplete");
              const gateConfig = await ensureFence();
              if (!gateConfig.tmux_session) throw new Error("worker_cleanup_incomplete");
              const gateLeaderPaneId = gateConfig.leader_pane_id ?? "";
              const gateReservedPaneIds = gateConfig.workers
                .filter((candidate) => candidate.name !== sagaInput.workerName)
                .map((candidate) => candidate.pane_id)
                .filter((paneId): paneId is string => Boolean(paneId));
              const gateSettled = await refuseRecordedRecoveryPanes(
                instance,
                input,
                sagaInput.recoveryId,
                new Error(terminal.error),
                async (paneId) => {
                  const adopted = await adoptWorkerPaneOwnership({
                    provider: providerForTeamTarget(
                      gateConfig.tmux_session!,
                      paneId,
                    ),
                    providerTarget: gateConfig.tmux_session!,
                    paneId,
                    leaderPaneId: gateLeaderPaneId,
                    reservedPaneIds: gateReservedPaneIds,
                    ...(tmuxServerIdentityForTarget(
                      gateConfig.tmux_session!,
                      gateConfig.tmux_server_identity,
                    )
                      ? {
                          tmuxServerIdentity: tmuxServerIdentityForTarget(
                            gateConfig.tmux_session!,
                            gateConfig.tmux_server_identity,
                          ),
                        }
                      : {}),
                  });
                  return adopted.ok ? adopted.ownership : null;
                },
                (paneId) =>
                  configuredPaneOwnership(gateConfig, { pane_id: paneId }),
              );
              if (gateSettled !== "worker_binary_attestation_failed")
                throw new Error(gateSettled);
              if (
                !(await releaseRefusalOwnedClaims(
                  sagaInput.recoveryId,
                  sagaInput.workerName,
                ))
              )
                throw new Error("worker_cleanup_incomplete");
              throw new Error(terminal.error);
            }
          }
          // Only the gate's terminal record proves the provider ended; a plain timeout stays transient.
          await failStartup("startup_ack_timeout", launched === "stopped");
        }
        // "gone" only on proof the provider ended (its supervisor completion, or its pid dead or reused);
        // unreadable or unknown evidence still fails closed, but as a transient failure.
        let provider: "live" | "gone" | "unknown" = "unknown";
        try {
          const launchedRecord = JSON.parse(
            await readFile(launchedPath, "utf8"),
          ) as {
            provider_pid?: unknown;
            provider_start_identity?: unknown;
            supervisor_completion_path?: unknown;
          };
          const completionPath = launchedRecord.supervisor_completion_path;
          if (
            Number.isInteger(launchedRecord.provider_pid) &&
            typeof launchedRecord.provider_start_identity === "string" &&
            (completionPath === undefined ||
              (typeof completionPath === "string" &&
                completionPath.trim().length > 0))
          ) {
            const identity = await isProcessIdentityLive(
              launchedRecord.provider_pid as number,
              launchedRecord.provider_start_identity,
              Date.now() + 1_000,
            );
            provider =
              (typeof completionPath === "string" && existsSync(completionPath)) ||
              identity === "dead" ||
              identity === "mismatch"
                ? "gone"
                : identity === "live"
                  ? "live"
                  : "unknown";
          }
        } catch {
          /* malformed or stale provider-start evidence fails closed */
        }
        if (!(await isWorkerLaunchAttemptCurrent(startupContext.attempt)))
          throw new Error("worker_activation_failed");
        if (provider !== "live")
          await failStartup("worker_activation_failed", provider === "gone");
        const paneLiveness = await getOwnedWorkerLiveness(pending.ownership);
        if (paneLiveness !== "alive")
          await failStartup("worker_activation_failed", paneLiveness === "dead");
        if (reattached) {
          // A reattach waits for the start the panel reports under this attempt. The agent is already running, so no evidence is read.
          const started = await waitForRemoteStart(
            input.teamName,
            sagaInput.workerName,
            input.cwd,
            startupAttemptId,
            REMOTE_START_LIMITS,
          );
          if (started.outcome !== "started")
            await failStartup(remoteStartFailureReason(started), false);
          pendingRecoveryPanes.delete(sagaInput.recoveryId);
          return;
        }
        if (pending.remoteChoice?.mode === "replace") {
          // The host starts the replacement agent in the copy it keeps; the start is waited for before any evidence is read.
          const started = await waitForRemoteStart(
            input.teamName,
            sagaInput.workerName,
            input.cwd,
            startupAttemptId,
            REMOTE_START_LIMITS,
          );
          if (started.outcome !== "started")
            await failStartup(remoteStartFailureReason(started), false);
        }
        const effects = await withWorkerLaunchAttemptFence(
          startupContext.attempt,
          async () => {
            await ensureFence();
            if (pending.remoteChoice?.mode === "replace") {
              // An idle replacement has no task or status to prove: its started agent is the whole start.
              if (workCount === 0) return { ok: true as const };
              // The host typed the startup trigger once the agent started, so only its evidence is read here.
              const settlement = await waitForBoundedStartupEvidence();
              if (settlement.settled) return { ok: true as const };
              return {
                ok: false as const,
                error: await remoteEvidenceFailureReason(
                  input.teamName,
                  sagaInput.workerName,
                  input.cwd,
                  startupAttemptId,
                  () =>
                    startupEvidenceFailureReason(
                      startupContext,
                      settlement.paneBusy,
                      pending.promptMode ? pending.agentType : undefined,
                    ),
                ),
              };
            }
            if (
              promptModeRecoveryRequiresProgressEvidence(
                pending.promptMode,
                workCount,
              )
            ) {
              const settlement = await waitForBoundedStartupEvidence();
              if (!settlement.settled)
                return {
                  ok: false as const,
                  error: await startupEvidenceFailureReason(
                    startupContext,
                    settlement.paneBusy,
                    pending.agentType,
                  ),
                };
            } else if (pending.promptMode) {
              // Idle prompt-mode recoveries (for example Gemini with no owned tasks)
              // intentionally have no task/status progress to prove. At this point
              // the activation gate has published launched evidence and the provider
              // identity has been verified live, so waiting for fabricated progress
              // would turn a successful idle recovery into a deterministic timeout.
            } else if (workCount === 0) {
              // An idle interactive recovery has no progress to prove either: its
              // only instruction tells the worker to wait, so requiring task/status
              // evidence timed out forever. The pane must still reach its idle
              // prompt (answering a trust dialog) or later notifications never land.
              const ready = await waitForStartupPaneReady(startupContext, {
                timeoutMs: pending.transport === "acp" ? ACP_WORKER_START_TIMEOUT_MS : resolveStartupReadyTimeoutMs(process.env),
                attemptAlreadyFenced: true,
                ...(resumeChoice ? { resumeChoice: true } : {}),
              });
              if (!ready.ok)
                return {
                  ok: false as const,
                  error: `worker_startup_not_ready:${ready.reason}`,
                };
            } else {
              const recoveryTriggerMessage = buildStartupInboxTrigger(
                input.cwd,
                input.teamName,
                sagaInput.workerName,
                startupContext.attempt.attempt_id,
              );
              const outcome = await queueInboxInstruction({
                teamName: input.teamName,
                workerName: sagaInput.workerName,
                workerIndex: pending.worker.index,
                paneId: pending.ownership.paneId,
                inbox: instruction,
                triggerMessage: recoveryTriggerMessage,
                cwd: input.cwd,
                transportPreference: "transport_direct",
                fallbackAllowed:
                  DEFAULT_TEAM_TRANSPORT_POLICY.dispatch_mode ===
                  "hook_preferred_with_fallback",
                inboxCorrelationKey: `recovery:${sagaInput.recoveryId}:${startupContext.attempt.attempt_id}`,
                notify: async (_target, triggerMessage) => {
                  const attempted = await deliverStartupInbox(
                    startupContext,
                    triggerMessage,
                    {
                      attemptAlreadyFenced: true,
                      ...(resumeChoice ? { resumeChoice: true } : {}),
                      ...(pending.transport === "acp" ? { readyTimeoutMs: ACP_WORKER_START_TIMEOUT_MS } : {}),
                    },
                  );
                  if (!attempted.ok) {
                    return {
                      ok: false,
                      transport: "tmux_send_keys" as const,
                      reason: `worker_notify_failed:${attempted.reason}`,
                    };
                  }
                  const settlement = await waitForBoundedStartupEvidence(
                    pending.agentType === "cursor" ||
                      pending.agentType === "codex"
                      ? undefined
                      : () =>
                          retryStartupInboxSubmit(
                            startupContext,
                            triggerMessage,
                            {
                              attemptAlreadyFenced: true,
                              ...(resumeChoice ? { resumeChoice: true } : {}),
                            },
                          ),
                  );
                  return settlement.settled
                    ? {
                        ok: true,
                        transport: "tmux_send_keys" as const,
                        reason: "worker_startup_confirmed",
                      }
                    : {
                        ok: false,
                        transport: "tmux_send_keys" as const,
                        reason: await startupEvidenceFailureReason(
                          startupContext,
                          settlement.paneBusy,
                        ),
                      };
                },
                deps: { writeWorkerInbox },
              });
              if (!outcome.ok)
                return {
                  ok: false as const,
                  error: outcome.reason ?? "worker_notify_failed",
                };
            }
            return { ok: true as const };
          },
        );
        if (!effects.ok) throw new Error("worker_activation_failed");
        if (!effects.value.ok)
          await failStartup(
            // Codex stopped on its folder trust dialog: the pane is not ready, so failStartup cleans it up and frees active_recovery.
            effects.value.error === "worker_notify_failed:codex_workspace_untrusted"
              ? "worker_startup_not_ready:codex_workspace_untrusted"
              : effects.value.error,
            conversationResumed
              ? PROVIDER_GONE_STARTUP_FAILURES.has(effects.value.error)
              : effects.value.error === "provider_exited",
          );
        pendingRecoveryPanes.delete(sagaInput.recoveryId);
      },
      killAttemptPane: async (paneAttemptId) => {
        const pending = pendingRecoveryPanes.get(recoveryId);
        if (!pending || pending.paneAttemptId !== paneAttemptId) return;
        await withTeamInstanceLifecycleLock(
          instance.cwd,
          instance.team_name,
          async () => {
            await assertTeamInstanceUnderLock(instance);
            const cleaned = await cleanupRecoveryPaneAttempt(
              input,
              recoveryId,
              pending,
              "recovery_saga_rollback",
            );
            if (!cleaned) throw new Error("worker_cleanup_incomplete");
          },
        );
      },
    };

    const result = await runRecoverySaga(sagaInput, deps);

    return finalizeRecoveryOwnerResult(input, recoveryId, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code: RecoverDeadWorkerV2Error =
      message === "team_not_found"
        ? "team_not_found"
        : message === "invalid_persisted_state"
          ? "invalid_persisted_state"
          : message === "stale_state_revision"
            ? "stale_state_revision"
            : message === "runtime_owner_fence_lost"
              ? "runtime_owner_fence_lost"
              : message === "worker_cleanup_incomplete"
                ? "worker_cleanup_incomplete"
                : message.startsWith("team_instance_")
                  ? "invalid_persisted_state"
                  : "runtime_owner_unavailable";
    if (
      ownerBound &&
      (message.startsWith("worker_startup_not_ready:") ||
        message.startsWith("worker_binary_attestation_failed:"))
    ) {
      // The replacement cannot take work; retrying the intent would only wait
      // on the same pane again while active_recovery blocks shutdown.
      return finalizeBoundRecoveryOwnerTerminal(
        input,
        recoveryId,
        recoveryError(
          input,
          recoveryId,
          message.startsWith("worker_binary_attestation_failed:")
            ? "worker_binary_attestation_failed"
            : "worker_startup_not_ready",
          message,
        ),
      );
    }
    const result = recoveryError(input, recoveryId, code, message);
    // A failure the saga threw (for example a missing startup proof) never reaches the saga's own result, so the transient
    // reason is recorded here. An owner that no longer holds its fence writes nothing.
    if (
      ownerBound &&
      code !== "team_not_found" &&
      code !== "invalid_persisted_state" &&
      ownerFence !== undefined &&
      checkOwnerFence(input.cwd, input.teamName, ownerFence).ok
    ) {
      await finalizeRecoveryOwnerResult(input, recoveryId, result).catch(() => undefined);
      return result;
    }
    return ownerBound &&
      (code === "team_not_found" || code === "invalid_persisted_state")
      ? await finalizeBoundRecoveryOwnerTerminal(input, recoveryId, result)
      : code === "team_not_found" || code === "invalid_persisted_state"
        ? persistRecoveryFinal(input, recoveryId, result)
        : result;
  }
}

const TEAM_INSTANCE_FINAL_DISPOSAL_AUTHORIZATION: TeamInstanceDisposalAuthorization =
  {
    protocol: "caller-owned-final-state-v1",
    providers: "disposed",
    panes: "disposed",
    worktrees: "disposed",
  };

/**
 * Roll back effects that occurred before an identity-bearing config was
 * committed.  When an instance binding is supplied this helper is called
 * under the shared lifecycle lock and releases the pending reservation only
 * after the state root has been removed and verified.
 */
async function rollbackUnpersistedNativeWorktreeStartup(
  teamName: string,
  cwd: string,
  cause: unknown,
  instance: TeamInstanceBinding,
): Promise<boolean> {
  const teamRoot = absPath(cwd, TeamPaths.root(teamName));
  const errorMessage = cause instanceof Error ? cause.message : String(cause);
  const recordedAt = new Date().toISOString();
  const writeFailureMarker = async (extra: Record<string, unknown> = {}) => {
    await mkdir(teamRoot, { recursive: true });
    await writeFile(
      join(teamRoot, "startup-failure.json"),
      JSON.stringify(
        {
          reason: "startup_failed_before_config_persisted",
          error: errorMessage,
          recorded_at: recordedAt,
          ...extra,
        },
        null,
        2,
      ),
      "utf-8",
    );
  };

  // createTeamSession can have created a tmux/cmux resource before its
  // identity-bound cleanup proof is available.  Do not remove the pending
  // config/worktrees or release the external reservation in that case: the
  // partial session and creation evidence are the only durable authority left
  // for a later, explicitly bound cleanup attempt.
  if (
    cause instanceof TeamSessionCreationError &&
    cause.cleanupStatus !== "verified"
  ) {
    try {
      await writeFailureMarker({
        instance_id: instance.instance_id,
        instance_binding: instance,
        partial_session: cause.partialSession,
        ...(cause.creationEvidence
          ? { creation_evidence: cause.creationEvidence }
          : {}),
        cleanup_status: cause.cleanupStatus ?? "unknown",
        cleanup_incomplete: true,
      });
    } catch {
      // Preserve the reservation and pending state even if evidence
      // publication itself fails; callers must surface cleanup uncertainty.
    }
    return false;
  }

  const safety = inspectTeamWorktreeCleanupSafety(teamName, cwd);
  try {
    if (safety.hasEvidence) {
      const cleanup = cleanupTeamWorktrees(teamName, cwd);
      if (cleanup.preserved.length > 0) {
        await writeFailureMarker({ preserved: cleanup.preserved });
        return true;
      }
    }
    await removeTeamStateTree(teamRoot);
    if (existsSync(teamRoot)) {
      await writeFailureMarker({
        rollback_error: "startup_state_removal_unverified",
      });
      return false;
    }
    try {
      await releaseFailedStartupReservationUnderLock(instance);
    } catch {
      // Keep the reservation as durable retry authority when release cannot
      // be verified, even though the disposable state root is gone.
      return false;
    }
    return true;
  } catch (rollbackError) {
    try {
      await writeFailureMarker({
        rollback_error:
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError),
        cleanup_incomplete: true,
      });
    } catch {
      // Preserve the original failure; inability to write evidence is itself unverified cleanup.
    }
    return false;
  }
}

async function writeStartedStartupRollbackEvidence(args: {
  teamName: string;
  cwd: string;
  cause: unknown;
  reason: string;
  worker?: string;
  launchedWorkers?: Array<{
    name: string;
    paneId: string;
    launchAttemptId?: string;
    provider: string;
    provenUnspawned?: boolean;
  }>;
  markerReason?: string;
}): Promise<void> {
  const teamRoot = absPath(args.cwd, TeamPaths.root(args.teamName));
  await mkdir(teamRoot, { recursive: true });
  await writeFile(
    join(teamRoot, "startup-failure.json"),
    JSON.stringify(
      {
        reason: args.markerReason ?? "startup_rollback_cleanup_incomplete",
        error:
          args.cause instanceof Error ? args.cause.message : String(args.cause),
        rollback_error: args.reason,
        ...(args.worker ? { worker: args.worker } : {}),
        ...(args.launchedWorkers && args.launchedWorkers.length > 0
          ? {
              launch_attempts: args.launchedWorkers.map((launch) => ({
                worker: launch.name,
                pane_id: launch.paneId,
                provider: launch.provider,
                ...(launch.launchAttemptId
                  ? { launch_attempt_id: launch.launchAttemptId }
                  : {}),
                ...(launch.provenUnspawned
                  ? { proven_unspawned: true }
                  : {}),
              })),
            }
          : {}),
        cleanup_incomplete: args.markerReason === undefined,
        recorded_at: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function startupCleanupIncompleteError(cause: unknown): Error {
  const error = new Error("worker_cleanup_incomplete");
  (error as Error & { cause?: unknown }).cause = cause;
  return error;
}

export async function rollbackStartedNativeWorktreeStartup(args: {
  teamName: string;
  cwd: string;
  cause: unknown;
  sessionName: string;
  leaderPaneId?: string | null;
  workerPaneIds: string[];
  sessionMode: TeamSessionMode;
  tmuxServerIdentity?: TmuxServerIdentity;
  launchedWorkers?: Array<{
    name: string;
    paneId: string;
    launchAttemptId?: string;
    provider: string;
    provenUnspawned?: boolean;
  }>;
  startedContainers: Array<{
    workerName: string;
    descriptor: WorkerLaunchDescriptor;
    /** The worker record; a remote worker's copy on its host is finished from it. */
    worker?: WorkerInfo;
  }>;
  instance: TeamInstanceBinding;
}): Promise<void> {
  const worktreeCleanupRequired = inspectTeamWorktreeCleanupSafety(
    args.teamName,
    args.cwd,
  ).hasEvidence;
  const herdrWorkspaceCreated = args.sessionName.startsWith("herdr:");
  const sessionCleanupRequired =
    (args.launchedWorkers?.length ?? 0) > 0 ||
    args.workerPaneIds.length > 0 ||
    args.sessionMode !== "split-pane" ||
    herdrWorkspaceCreated;
  try {
    await writeStartedStartupRollbackEvidence({
      ...args,
      reason: "startup_failure",
      markerReason: "startup_failed_before_config_persisted",
    });
  } catch {
    // Preserve the initiating startup error; evidence write failure is handled
    // as cleanup uncertainty only when cleanup is otherwise required.
  }
  // Each container is removed by name before the panes: the pane kill stops only the runtime client, not the container it started.
  // A failure is recorded and the remaining containers and panes are still cleaned up.
  const cleanupErrors: unknown[] = [];
  // A remote worker's agent may already run on its host once its panel was launched. Its copy is finished first: the agent stops, the work
  // is fetched, then the copy is removed. A copy that cannot be finished is kept, with the team state that records it. The failure is not
  // in cleanupErrors yet: the panels are still stopped below, and the session kill is gated on cleanupErrors.
  const remoteCopyErrors: Error[] = [];
  for (const container of args.startedContainers) {
    if (
      isRemoteLaunch(container.descriptor, args.teamName, container.workerName, args.cwd)
    ) {
      try {
        if (container.worker === undefined)
          throw new Error("remote worker record is missing");
        reportRemoteFinalize(
          container.worker,
          await finalizeRemoteWorker(container.worker, {
            teamName: args.teamName,
            cwd: args.cwd,
          }),
        );
      } catch (error) {
        remoteCopyErrors.push(
          new Error(
            `worker_cleanup_incomplete:${container.workerName}:remote_cleanup_failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
      continue;
    }
    try {
      removeWorkerContainer(
        container.descriptor,
        args.teamName,
        container.workerName,
        args.cwd,
      );
    } catch {
      cleanupErrors.push(
        new Error(
          `worker_cleanup_incomplete:${container.workerName}:container_remove_failed`,
        ),
      );
    }
  }
  try {
    for (const worker of args.launchedWorkers ?? []) {
      try {
        if (!worker.launchAttemptId) {
          let provenUnspawned = worker.provenUnspawned === true;
          if (!provenUnspawned) {
            try {
              const config = await readTeamConfig(args.teamName, args.cwd);
              provenUnspawned =
                config?.workers.find(
                  (candidate) =>
                    candidate.name === worker.name &&
                    candidate.pane_id === worker.paneId,
                )?.proven_unspawned_pane === true;
            } catch {
              provenUnspawned = false;
            }
          }
          if (provenUnspawned) {
            const ownership: WorkerPaneOwnership = {
              provider: providerForTeamTarget(args.sessionName, worker.paneId),
              providerTarget: args.sessionName,
              paneId: worker.paneId,
              splitTarget: "",
              leaderPaneId: args.leaderPaneId ?? "",
              reservedPaneIds: args.workerPaneIds.filter(
                (paneId) => paneId !== worker.paneId,
              ),
              source: "adopted",
              ...(worker.paneId.startsWith("%") && args.tmuxServerIdentity
                ? { tmuxServerIdentity: args.tmuxServerIdentity }
                : {}),
            };
            if (await cleanupProvenUnspawnedPane(ownership)) continue;
            await writeStartedStartupRollbackEvidence({
              ...args,
              reason: "provider_cleanup_unverified",
              worker: worker.name,
            });
            throw new Error(
              `worker_cleanup_incomplete:${worker.name}:provider_cleanup_unverified`,
            );
          }
          await writeStartedStartupRollbackEvidence({
            ...args,
            reason: "missing_launch_attempt_id",
            worker: worker.name,
          });
          throw new Error(
            `worker_cleanup_incomplete:${worker.name}:missing_launch_attempt_id`,
          );
        }
        const attempt = await loadWorkerLaunchAttempt({
          cwd: args.cwd,
          teamName: args.teamName,
          instanceId: args.instance.instance_id,
          workerName: worker.name,
          paneId: worker.paneId,
          provider: worker.provider as CliAgentType,
          attemptId: worker.launchAttemptId,
          runtimeCliPath: resolveRuntimeCliPath(),
        });
        if (
          !attempt ||
          attempt.attempt_id !== worker.launchAttemptId ||
          attempt.pane_id !== worker.paneId
        ) {
          await writeStartedStartupRollbackEvidence({
            ...args,
            reason: "launch_attempt_identity_unverified",
            worker: worker.name,
          });
          throw new Error(
            `worker_cleanup_incomplete:${worker.name}:launch_attempt_identity_unverified`,
          );
        }
        const ownership: WorkerPaneOwnership = {
          provider: providerForTeamTarget(args.sessionName, worker.paneId),
          providerTarget: args.sessionName,
          paneId: worker.paneId,
          splitTarget: "",
          leaderPaneId: args.leaderPaneId ?? "",
          reservedPaneIds: args.workerPaneIds.filter((p) => p !== worker.paneId),
          source: "adopted",
          ...(worker.paneId.startsWith("%") && args.tmuxServerIdentity
            ? { tmuxServerIdentity: args.tmuxServerIdentity }
            : {}),
        };
        const fence = paneTreeFence(ownership);
        const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
          attempt,
          "startup_rollback",
          async () => {
            const results: PaneTreeTermination[] = [];
            try {
              results.push(...(await fence.terminate()));
              if ((await getOwnedWorkerLiveness(ownership)) === "dead") return true;
              const killed = await killOwnedWorkerPane({
                ...ownership,
              });
              if (killed) results.push(killed);
              return (await getOwnedWorkerLiveness(ownership)) === "dead";
            } finally {
              warnPaneTreeSurvivors(worker.name, results);
            }
          },
          fence.read,
        );
        if (cleaned !== true) {
          await writeStartedStartupRollbackEvidence({
            ...args,
            reason: "provider_cleanup_unverified",
            worker: worker.name,
          });
          throw new Error(
            `worker_cleanup_incomplete:${worker.name}:provider_cleanup_unverified`,
          );
        }
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (
      cleanupErrors.length === 0 &&
      sessionCleanupRequired &&
      !(
        args.workerPaneIds.length === 0 &&
        args.sessionMode === "split-pane" &&
        (args.launchedWorkers?.length ?? 0) > 0 &&
        !herdrWorkspaceCreated
      )
    ) {
      // Herdr workspace with no panes yet: close the workspace directly
      if (
        herdrWorkspaceCreated &&
        args.workerPaneIds.length === 0 &&
        args.sessionMode === "split-pane"
      ) {
        try {
          await herdrCloseWorkspace(
            herdrWorkspaceIdFromSessionTarget(args.sessionName),
          );
        } catch {
          await writeStartedStartupRollbackEvidence({
            ...args,
            reason: "herdr_workspace_cleanup_unverified",
          });
          throw new Error("worker_cleanup_incomplete:herdr_workspace_cleanup_unverified");
        }
      } else {
        const sessionCleaned = await killTeamSession(
          args.sessionName,
          args.workerPaneIds,
          args.leaderPaneId ?? undefined,
          {
            sessionMode: args.sessionMode,
            ...(args.tmuxServerIdentity
              ? { tmuxServerIdentity: args.tmuxServerIdentity }
              : {}),
          },
        );
        if (sessionCleaned === false) {
          await writeStartedStartupRollbackEvidence({
            ...args,
            reason: "session_cleanup_unverified",
          });
          throw new Error("worker_cleanup_incomplete:session_cleanup_unverified");
        }
      }
    }
    if (cleanupErrors.length === 0 && worktreeCleanupRequired && remoteCopyErrors.length === 0) {
      const cleanup = cleanupTeamWorktrees(args.teamName, args.cwd);
      if (cleanup.preserved.length > 0) {
        throw new Error(
          "worker_cleanup_incomplete:worktree_cleanup_unverified",
        );
      }
    }
    if (cleanupErrors.length === 0 && remoteCopyErrors.length === 0) {
      try {
        await disposeTeamInstanceUnderLock(
          args.instance,
          TEAM_INSTANCE_FINAL_DISPOSAL_AUTHORIZATION,
        );
      } catch (error) {
        throw new Error(
          `worker_cleanup_incomplete:state_cleanup_unverified:${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    cleanupErrors.push(error);
  }
  cleanupErrors.push(...remoteCopyErrors);
  if (cleanupErrors.length === 0) return;
  try {
    await writeStartedStartupRollbackEvidence({
      ...args,
      reason: cleanupErrors
        .map((error) => (error instanceof Error ? error.message : String(error)))
        .join("; "),
    });
  } catch {
    // Evidence write failures remain a cleanup failure.
  }
  // Every container and pane was attempted. The cleanup failure is thrown; the start
  // error stays in `cause`, and startup-failure.json records both.
  throw startupCleanupIncompleteError(args.cause);
}

// ---------------------------------------------------------------------------
// startTeamV2 — direct tmux creation, CLI API inbox, NO watchdog
// ---------------------------------------------------------------------------

function resolveLeaderClaudeSessionId(): string | undefined {
  // The host sets the session id in a Bash command as CLAUDE_CODE_SESSION_ID; the shared resolver reads it with the others.
  for (const raw of [
    resolveHostBashSessionId(),
    process.env.OMC_SESSION_ID,
  ]) {
    const candidate = typeof raw === "string" ? raw.trim() : "";
    if (!candidate) continue;
    try {
      validateSessionId(candidate);
      return candidate;
    } catch {
      // Invalid ids cannot authorize SessionEnd cleanup.
    }
  }
  return undefined;
}

function resolveWorkerBootstrapInstructions(
  config: Pick<
    StartTeamV2Config,
    "rolePrompt" | "rolePromptByRole" | "workerRoles"
  >,
  workerIndex: number,
  preparedRole?: CanonicalTeamRole,
): string | undefined {
  const roles = [preparedRole, config.workerRoles?.[workerIndex]];
  for (const role of roles) {
    if (typeof role !== "string" || role.length === 0) continue;
    const prompt = config.rolePromptByRole?.[role];
    if (typeof prompt === "string" && prompt.length > 0) return prompt;
  }
  return config.rolePrompt;
}

/** Inputs `resolveTeamStartupPlan` reads; the caller supplies them, so the plan touches no ambient state. */
export interface TeamStartupPlanDeps {
  pluginConfig: PluginConfig;
  env: NodeJS.ProcessEnv;
  resolveBinaryPath: (agentType: CliAgentType) => string;
  resolveLeaderBranch: (cwd: string) => string;
  /** Routing inputs read from disk; `undefined` when OMC_TEAM_TRACK_RECORD is off. */
  routing?: TeamRoutingState;
}

/** One task-to-worker startup allocation; `taskIndex` is the zero-based index into `config.tasks`. */
export interface StartupAllocation {
  workerName: string;
  taskIndex: number;
  reason: string;
}

interface StartupAssignment {
  agentType: CliAgentType;
  model?: string;
  reasoningEffort?: string;
  role?: CanonicalTeamRole;
  /** The role only when the task names it (task.role); it alone selects the read permission profile. */
  permissionRole?: CanonicalTeamRole;
  cliHome?: CliHome;
}

export interface TeamStartupPlan {
  sanitizedTeamName: string;
  instance: TeamInstanceBinding;
  leaderCwd: string;
  resolvedRouting: ReturnType<typeof buildResolvedRoutingSnapshot>;
  externalModelsDefaults: ReturnType<typeof resolveExternalModelsDefaults>;
  worktreeMode: TeamWorktreeMode;
  autoMergeLeaderBranch: string | undefined;
  /** Base branch of the worker PRs; set only with OMC_TEAM_PR_FLOW=1. */
  prFlowBaseBranch: string | undefined;
  /** Repositories each worker folder copies; undefined for a team that copies none. */
  workspaceRepos: WorkspaceRepo[] | undefined;
  workspaceMode: "single" | "worktree";
  /** Remote workers' hosts by worker index, with each workspace resolved. Absent when every worker is local. */
  workerHosts?: Array<{ name: string; workspace?: string } | undefined>;
  workerNames: string[];
  dependencyByIndex: Map<number, string[]>;
  /** Trust level per worker; empty when routing state is not loaded. */
  workerTrust: ReadonlyMap<string, TrustLevel>;
  startupAllocations: StartupAllocation[];
  startupByWorker: Map<string, number>;
  startupAssignments: Map<string, StartupAssignment>;
  resolvedBinaryPaths: ReadonlyMap<CliAgentType, string>;
  missingBinaryReasons: Array<{ agentType: CliAgentType; reason: string }>;
}

function readWorktreeModeEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_TEAM_WORKTREE_MODE;
}

/**
 * The repositories a team copies into each worker folder. `repos` names them; without it, the marker's `repos` list does, but only
 * when worker copies are on and the leader folder is outside git. Throws before any state is written. Copies need named or detached
 * mode, so `repos` turns a disabled mode into named.
 */
function resolveTeamWorkspaceRepos(
  config: Pick<StartTeamV2Config, "repos" | "autoMerge">,
  leaderCwd: string,
  env: NodeJS.ProcessEnv,
  worktreeMode: TeamWorktreeMode,
): { worktreeMode: TeamWorktreeMode; workspaceRepos: WorkspaceRepo[] | undefined } {
  const workspaceRoot = findWorkspaceRoot(leaderCwd, env);
  const copiesOn = worktreeMode !== "disabled";
  if (
    config.repos === undefined &&
    !(copiesOn && workspaceRoot !== null && getGitTopLevel(leaderCwd) === null)
  ) {
    return { worktreeMode, workspaceRepos: undefined };
  }
  if (workspaceRoot === null) {
    throw new Error(
      "workspace_marker_required: --repos needs a parent folder with an .omc-workspace file",
    );
  }
  const names =
    config.repos ?? readWorkspaceMarkerConfig(workspaceRoot).repos;
  if (names === undefined) {
    throw new Error(
      'workspace_repos_required: use --repos backend,frontend or add "repos" to .omc-workspace',
    );
  }
  // A copy per repository cannot carry the leader's auto-merge, the PR flow, a resumed branch, the stacked bases or a container.
  const conflict = config.autoMerge
    ? "auto-merge"
    : env.OMC_TEAM_PR_FLOW === "1"
      ? "OMC_TEAM_PR_FLOW=1"
      : env.OMC_TEAM_RESUME_BRANCH
        ? "OMC_TEAM_RESUME_BRANCH"
        : env.OMC_TEAM_STACK_BASE === "1"
          ? "OMC_TEAM_STACK_BASE=1"
          : resolveExecutionBackend(env) !== "host"
            ? "a container backend"
            : undefined;
  if (conflict !== undefined) {
    throw new Error(
      `workspace_repos_unsupported: --repos cannot be combined with ${conflict}`,
    );
  }
  return {
    worktreeMode: copiesOn ? worktreeMode : "named",
    workspaceRepos: resolveWorkspaceRepos(workspaceRoot, names),
  };
}

/** A remote worker's host, or undefined for a local worker. `workspace` is the worker folder on that host. */
type WorkerHostSpec = { name: string; workspace?: string } | undefined;

/** The refusal of a team that combines a remote worker with a feature the remote side cannot carry. */
function remoteWorkersRefused(feature: string): Error {
  return new Error(`Remote workers cannot be combined with ${feature}.`);
}

/**
 * Refuses the features a team with a remote worker cannot carry. Reads config and env only, so the refusal leaves no team state.
 */
function assertRemoteWorkersFit(config: StartTeamV2Config, env: NodeJS.ProcessEnv): void {
  if (config.autoMerge) throw remoteWorkersRefused("auto-merge");
  if (env.OMC_TEAM_PR_FLOW === "1") throw remoteWorkersRefused("OMC_TEAM_PR_FLOW=1");
  if (isStackBaseEnabled(env)) throw remoteWorkersRefused("OMC_TEAM_STACK_BASE=1");
  if (env.OMC_TEAM_RESUME_BRANCH) throw remoteWorkersRefused("OMC_TEAM_RESUME_BRANCH");
  if (resolveExecutionBackend(env) !== "host") throw remoteWorkersRefused("a container backend");
  if (config.repos !== undefined) throw remoteWorkersRefused("--repos");
}

/**
 * The hosts of the remote workers, by worker index, each with its workspace. Undefined when no worker has a host, so a plan without
 * hosts stays the plan it was. A host comes from the user ssh registry only. A session switched off-record is refused, as remote_task
 * refuses it, since the worker would send its task out. Reads the registries and writes nothing.
 */
function resolveRemoteWorkerHosts(
  workerHosts: WorkerHostSpec[] | undefined,
  workerCount: number,
  leaderCwd: string,
  env: NodeJS.ProcessEnv,
): WorkerHostSpec[] | undefined {
  if (workerHosts === undefined || workerHosts.every((host) => host === undefined)) return undefined;
  if (workerHosts.length > workerCount) {
    throw new Error(`workerHosts lists ${workerHosts.length} workers, but the team has ${workerCount}.`);
  }
  const registry = loadSshHosts(leaderCwd);
  return workerHosts.map((host) => {
    if (host === undefined) return undefined;
    if (isOffRecordEgress({ sessionId: env.CLAUDE_CODE_SESSION_ID }, env)) {
      throw new Error(`This session is off-record, so no worker is started on "${host.name}".`);
    }
    const entry = registry.find((candidate) => candidate.name === host.name);
    if (entry === undefined) throw new Error(`Host "${host.name}" is not in the user ssh registry.`);
    if (entry.scope !== "user") {
      throw new Error(
        `Host "${host.name}" comes from the project registry. Add it to your user registry to run workers on it.`,
      );
    }
    const workspace = host.workspace ?? entry.root;
    if (workspace === undefined) {
      throw new Error(`Host "${host.name}" has no workspace: give the worker a path or set "root" in the user registry.`);
    }
    if (!workspace.startsWith("/") || workspace.includes("\0")) {
      throw new Error(`The workspace of host "${host.name}" must be an absolute path on that host.`);
    }
    return { name: host.name, workspace };
  });
}

/**
 * The model a remote worker's host gets: only the one the user wrote for the worker's role in team.roleRouting, for the provider that
 * role runs. A Claude tier name goes as its family alias (opus, sonnet, haiku), which the host resolves with its own setup. Another
 * provider answers a tier name with its own default, which the user did not write, so it gets no model.
 */
function remoteWorkerModelOf(input: {
  roleRouting: Record<string, TeamRoleAssignmentSpec | undefined> | undefined;
  role: CanonicalTeamRole | null | undefined;
  agentType: CliAgentType;
  model: string;
}): string | undefined {
  const spec = input.role ? getRoleRoutingSpec(input.roleRouting, input.role) : undefined;
  const written = spec?.model?.trim();
  if (!written || (spec?.provider ?? "claude") !== input.agentType) return undefined;
  if (input.agentType === "claude" && (written === "HIGH" || written === "MEDIUM" || written === "LOW")) {
    return normalizeToCcAlias(BUILTIN_TIER_MODEL_DEFAULTS[written]);
  }
  // A non-Claude provider keeps a written model id as it is, and answers a tier name with its own default.
  if (input.agentType !== "claude" && input.model !== written) return undefined;
  return input.model || undefined;
}

/** The remote workers of a plan with the host each one runs on. Empty when every worker is local. Reads the user registry only. */
function remoteWorkerTargetsOf(plan: TeamStartupPlan): RemoteWorkerTarget[] {
  const targets: RemoteWorkerTarget[] = [];
  if (plan.workerHosts === undefined) return targets;
  const registry = loadSshHosts(plan.leaderCwd);
  plan.workerNames.forEach((worker, index) => {
    const remote = plan.workerHosts?.[index];
    if (remote === undefined) return;
    const host: SshHost | undefined = registry.find((candidate) => candidate.name === remote.name);
    if (host === undefined) throw new Error(`Host "${remote.name}" is not in the user ssh registry.`);
    if (remote.workspace === undefined) throw new Error(`Host "${remote.name}" has no workspace.`);
    const assignment = plan.startupAssignments.get(worker);
    if (!assignment) throw new Error(`Missing startup assignment for ${worker}`);
    targets.push({
      worker,
      host,
      workspace: remote.workspace,
      agent: assignment.agentType,
      model: assignment.model ? assignment.model : null,
      effort: assignment.reasoningEffort ?? null,
      role: assignment.role ?? null,
    });
  });
  return targets;
}

/**
 * Resolve every startup decision that precedes the first team side effect:
 * input validation, instance binding, routing snapshot, worktree mode, startup
 * allocation, and provider binary paths. Reads only `config` and `deps` and
 * writes no state; the only side effect is registering the config's custom
 * providers in this process. Missing binaries are reported in `missingBinaryReasons`; the
 * caller decides whether that is fatal.
 */
export function resolveTeamStartupPlan(
  config: StartTeamV2Config,
  deps: TeamStartupPlanDeps,
): TeamStartupPlan {
  // An invalid permission or ACP switch fails before any pane exists, not in the middle of the launches.
  parseWorkerPermissionSwitch(process.env.OMC_TEAM_WORKER_PERMISSIONS);
  parseTeamAcpSwitch(process.env.OMC_TEAM_ACP);
  if (!Array.isArray(config.agentTypes) || config.agentTypes.length === 0) {
    throw new Error("Invalid agent types. Expected at least one provider.");
  }
  if (
    !Number.isInteger(config.workerCount) ||
    config.workerCount < 1 ||
    config.workerCount > ABSOLUTE_MAX_WORKERS
  ) {
    throw new Error(
      `Invalid worker count "${config.workerCount}". Expected 1-${ABSOLUTE_MAX_WORKERS}.`,
    );
  }
  const sanitized = sanitizeTeamName(config.teamName);
  validateTeamName(sanitized);
  if (!Array.isArray(config.tasks))
    throw new Error("invalid_task_dependencies");
  const dependencyByIndex = validateStartTaskDependencies(config.tasks);
  const workerNames = Array.from(
    { length: config.workerCount },
    (_, index) => `worker-${index + 1}`,
  );
  const workerNameSet = new Set(workerNames);
  for (let index = 0; index < config.tasks.length; index++) {
    const task = config.tasks[index]!;
    const owner = task.owner;
    if (owner === undefined) continue;
    if (
      typeof owner !== "string" ||
      owner.trim() === "" ||
      !workerNameSet.has(owner)
    ) {
      throw new Error(`invalid_task_owner:task-${index + 1}`);
    }
  }
  const instance = createTeamInstanceBinding({
    teamName: sanitized,
    cwd: resolve(config.cwd),
    ...(config.instanceId !== undefined
      ? { instanceId: config.instanceId }
      : {}),
  });
  // leaderCwd is the working directory of the team: the leader panel, worker
  // panels and worktrees, and git. It is the directory the team was started
  // from. Team identity and state (locks, reservations, state root) stay at
  // instance.cwd, the repository root, and state paths anchor on it themselves.
  const leaderCwd = canonicalTeamCwd(resolve(config.cwd));
  const remoteHosts = resolveRemoteWorkerHosts(config.workerHosts, config.workerCount, leaderCwd, deps.env);
  if (remoteHosts !== undefined) assertRemoteWorkersFit(config, deps.env);

  // Resolve routing snapshot ONCE at team creation. The snapshot is immutable
  // for the team's lifetime (stickiness per plan AC-10): spawn/scaleUp/restart
  // all read this snapshot and never re-resolve. Config edits mid-lifetime
  // do NOT change routing — user must recreate the team to pick up changes.
  const pluginCfg = deps.pluginConfig;
  // An injected config skips loadConfig, so its custom providers are registered here.
  registerCustomProviders(pluginCfg.team?.customProviders, deps.env);
  const resolvedRouting = buildResolvedRoutingSnapshot(pluginCfg);
  let worktreeMode: TeamWorktreeMode = normalizeTeamWorktreeMode(
    readWorktreeModeEnv(deps.env) ?? pluginCfg.team?.ops?.worktreeMode,
  );
  const workspace = resolveTeamWorkspaceRepos(
    config,
    leaderCwd,
    deps.env,
    worktreeMode,
  );
  // The workspace marker can name the repositories alone, so the remote check follows the copies' resolution.
  if (remoteHosts !== undefined && workspace.workspaceRepos !== undefined) {
    throw remoteWorkersRefused("--repos");
  }
  // A remote worker's folder is a named worktree on its host.
  worktreeMode = remoteHosts !== undefined ? "named" : workspace.worktreeMode;
  const workspaceRepos = workspace.workspaceRepos;

  // Team PR flow (OMC_TEAM_PR_FLOW=1): each worker publishes its own named branch as a pull request
  // against the leader branch. Auto-merge would merge those branches itself, so the two are exclusive.
  const prFlow = deps.env.OMC_TEAM_PR_FLOW === "1";
  if (prFlow && config.autoMerge) {
    throw new Error(
      "PR flow excludes auto-merge: unset OMC_TEAM_PR_FLOW or drop autoMerge",
    );
  }
  if (prFlow && deps.env.OMC_TEAM_RESUME_BRANCH) {
    // The PR flow guard allows pushes only to omc-team/<team>/<worker>, so a resumed branch could never publish.
    throw new Error(
      "OMC_TEAM_RESUME_BRANCH cannot be combined with OMC_TEAM_PR_FLOW=1: the worker could not push its branch",
    );
  }
  if (config.autoMerge && deps.env.OMC_TEAM_RESUME_BRANCH) {
    // The merge orchestrator watches omc-team/<team>/<worker>, so a resumed branch would never be merged.
    throw new Error(
      "OMC_TEAM_RESUME_BRANCH cannot be combined with auto-merge: the orchestrator merges omc-team/<team>/<worker>, not the resumed branch",
    );
  }
  const prFlowBaseBranch = prFlow ? deps.resolveLeaderBranch(leaderCwd) : undefined;
  if (prFlow && worktreeMode !== "named") {
    worktreeMode = "named";
  }

  // Auto-merge gate (M5 + M3 hardening). Forces worktreeMode='named' so each
  // worker has a real branch the orchestrator can merge from.
  let autoMergeLeaderBranch: string | undefined;
  if (config.autoMerge) {
    if (!isRuntimeV2Enabled()) {
      throw new Error(
        "auto-merge requires OMC_RUNTIME_V2=1 (this feature is v2-only).",
      );
    }
    autoMergeLeaderBranch = deps.resolveLeaderBranch(leaderCwd);
    const stripped = autoMergeLeaderBranch
      .replace(/^refs\/heads\//i, "")
      .toLowerCase();
    if (stripped === "main" || stripped === "master") {
      throw new Error(
        "auto-merge refuses main/master leader branch — use a feature branch",
      );
    }
    if (worktreeMode !== "named") {
      // Force named-branch worktree mode so workers get a real branch.
      worktreeMode = "named";
    }
  }

  const workspaceMode =
    worktreeMode === "disabled" ? ("single" as const) : ("worktree" as const);

  const agentTypes = config.agentTypes as CliAgentType[];
  const externalModelsDefaults = resolveExternalModelsDefaults(
    pluginCfg.externalModels?.defaults,
    deps.env,
  );
  const resolveDefaultModel = (agentType: CliAgentType): string | undefined => {
    return resolveDefaultWorkerModel(
      agentType,
      deps.env,
      externalModelsDefaults,
    );
  };

  // Resolve the exact startup allocation before any side effects so preflight
  // covers only providers that can actually be launched. Explicit owners win;
  // the remaining tasks use the same role-aware allocator as startup below.
  const explicitAllocations: StartupAllocation[] = [];
  const unownedTaskIndices: number[] = [];
  for (let i = 0; i < config.tasks.length; i++) {
    const dependencies = dependencyByIndex.get(i) ?? [];
    if (dependencies.length > 0) continue;
    const owner = config.tasks[i]?.owner;
    if (typeof owner === "string" && workerNameSet.has(owner)) {
      explicitAllocations.push({
        workerName: owner,
        taskIndex: i,
        reason: "explicit owner",
      });
    } else {
      unownedTaskIndices.push(i);
    }
  }
  // A worker is stored with the (CLI, role) of its startup task: the task's resolved provider and role,
  // else the fallback agent type and the configured role (workerRoleOf). Its trust and profile are read
  // under that same pair. Allocation matches tasks on the configured role, as before; each unowned task is
  // allocated on its own so every candidate is scored for the pair it would start with on that task.
  // Without track record (OMC_TEAM_TRACK_RECORD off) candidates carry the configured role and nothing else.
  const agentTypeOf = (i: number): CliAgentType =>
    (agentTypes[i % agentTypes.length] ?? agentTypes[0] ?? "claude") as CliAgentType;
  const roleRoutingConfig = pluginCfg.team?.roleRouting as
    | Partial<Record<CanonicalTeamRole, TeamRoleAssignmentSpec>>
    | undefined;
  const configuredRole = (i: number): string =>
    workerRoleOf(undefined, config.workerRoles?.[i], agentTypeOf(i));
  const storedIdentity = (
    i: number,
    taskIndex: number | undefined,
  ): { cli: CliAgentType; role: string } => {
    const fallback = agentTypeOf(i);
    if (taskIndex === undefined) {
      return { cli: fallback, role: configuredRole(i) };
    }
    const assignment = resolveTaskAssignment(
      config.tasks[taskIndex]!,
      resolvedRouting,
      roleRoutingConfig,
      fallback,
    );
    return {
      cli: assignment.agentType,
      role: workerRoleOf(assignment.role, config.workerRoles?.[i], fallback),
    };
  };
  const candidate = (
    i: number,
    currentLoad: number,
    taskIndex: number,
  ): WorkerAllocationInput => {
    const name = workerNames[i]!;
    if (!deps.routing) return { name, role: configuredRole(i), currentLoad };
    const { cli, role } = storedIdentity(i, taskIndex);
    const profile = workerProfile(deps.routing, role, cli);
    const completions = deps.routing.trackRecord[trackRecordKey(cli, role)]?.completions ?? 0;
    return {
      name,
      role: configuredRole(i),
      currentLoad,
      ...(profile ? { profile } : {}),
      trust: trustLevelFor(completions),
    };
  };
  const startupAllocations: StartupAllocation[] = [...explicitAllocations];
  const loads = workerNames.map(() => 0);
  for (const idx of unownedTaskIndices) {
    const task = config.tasks[idx]!;
    const allocationTask: TaskAllocationInput = {
      id: String(idx),
      subject: task.subject,
      description: task.description,
      ...(task.role ? { role: task.role } : {}),
      ...(typeof task.metadata?.risk === "string"
        ? { risk: task.metadata!.risk as string }
        : {}),
    };
    const candidates = workerNames.map((_, i) => candidate(i, loads[i]!, idx));
    for (const r of allocateTasksToWorkers([allocationTask], candidates)) {
      loads[workerNames.indexOf(r.workerName)]! += 1;
      startupAllocations.push({
        workerName: r.workerName,
        taskIndex: Number(r.taskId),
        reason: r.reason,
      });
    }
  }
  // Keep the first allocation for each worker as the initial startup task.
  // Explicit owners are appended before allocator results, so this preserves
  // owner priority when a worker also receives later unowned work.
  const startupByWorker = new Map<string, number>();
  for (const allocation of startupAllocations) {
    if (!startupByWorker.has(allocation.workerName)) {
      startupByWorker.set(allocation.workerName, allocation.taskIndex);
    }
  }
  const workerTrust = new Map<string, TrustLevel>();
  if (deps.routing) {
    for (let i = 0; i < workerNames.length; i++) {
      const { cli, role } = storedIdentity(i, startupByWorker.get(workerNames[i]!));
      const completions = deps.routing.trackRecord[trackRecordKey(cli, role)]?.completions ?? 0;
      workerTrust.set(workerNames[i]!, trustLevelFor(completions));
    }
  }

  // Validate CLIs and pin absolute binary paths for effective startup
  // assignments only. Unsupported, relative, missing, or untrusted selected
  // providers fail before any team state or multiplexer side effect is created.
  const resolvedBinaryPaths = new Map<CliAgentType, string>();
  const missingBinaryReasons: Array<{
    agentType: CliAgentType;
    reason: string;
  }> = [];
  const startupAssignments = new Map<string, StartupAssignment>();
  const effectiveAgentTypes = new Set<CliAgentType>();
  for (let i = 0; i < workerNames.length; i++) {
    const workerName = workerNames[i]!;
    const taskIndex = startupByWorker.get(workerName);
    const fallbackAgent = (agentTypes[i % agentTypes.length] ??
      agentTypes[0] ??
      "claude") as CliAgentType;
    const resolvedAssignment =
      taskIndex === undefined
        ? {
            agentType: fallbackAgent,
            model: "",
            reasoningEffort: undefined,
            role: undefined,
            cliHome: undefined,
          }
        : resolveTaskAssignment(
            config.tasks[taskIndex]!,
            resolvedRouting,
            pluginCfg.team?.roleRouting as
              | Partial<Record<CanonicalTeamRole, TeamRoleAssignmentSpec>>
              | undefined,
            fallbackAgent,
          );
    if (remoteHosts?.[i] !== undefined) {
      if (!isBuiltinAgentType(resolvedAssignment.agentType)) {
        throw remoteWorkersRefused("a custom provider");
      }
      if (resolvedAssignment.cliHome !== undefined) throw remoteWorkersRefused("a CLI account");
    }
    const assignment: StartupAssignment = {
      agentType: resolvedAssignment.agentType,
      // A remote worker's agent runs on its host, which gets only the model the user wrote for its role in team.roleRouting, so the leader's
      // model id never reaches it. A Claude tier arrives as its alias.
      model:
        remoteHosts?.[i] !== undefined
          ? remoteWorkerModelOf({
              roleRouting: pluginCfg.team?.roleRouting as
                | Record<string, TeamRoleAssignmentSpec | undefined>
                | undefined,
              role: resolvedAssignment.role,
              agentType: resolvedAssignment.agentType,
              model: resolvedAssignment.model,
            })
          : resolvedAssignment.model ||
            resolveDefaultModel(resolvedAssignment.agentType),
      reasoningEffort: resolvedAssignment.reasoningEffort,
      ...(resolvedAssignment.role ? { role: resolvedAssignment.role } : {}),
      ...(resolvedAssignment.cliHome ? { cliHome: resolvedAssignment.cliHome } : {}),
      ...(taskIndex !== undefined && resolvedAssignment.role && config.tasks[taskIndex]!.role
        ? { permissionRole: resolvedAssignment.role }
        : {}),
    };
    startupAssignments.set(workerName, assignment);
    // A remote worker's agent runs on its host, so only a local worker's agent needs a local binary and the sandbox check.
    if (remoteHosts?.[i] === undefined) effectiveAgentTypes.add(assignment.agentType);
  }
  // A sandboxed Codex worker cannot commit or push, so a flow that needs those writes must not start with one.
  // Checked on the effective types, so a Codex worker reached through role routing is refused too.
  for (const agentType of effectiveAgentTypes) {
    assertSandboxAllowsWorktreeFlow({
      agentType,
      sandboxMode: deps.env.OMC_SANDBOX_MODE,
      hasWorktree: workspaceMode === "worktree",
      prFlow,
      stackBase: isStackBaseEnabled(deps.env),
    });
  }
  for (const agentType of effectiveAgentTypes) {
    try {
      resolvedBinaryPaths.set(agentType, deps.resolveBinaryPath(agentType));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      missingBinaryReasons.push({ agentType, reason });
    }
  }

  return {
    sanitizedTeamName: sanitized,
    instance,
    leaderCwd,
    resolvedRouting,
    externalModelsDefaults,
    worktreeMode,
    autoMergeLeaderBranch,
    prFlowBaseBranch,
    workspaceRepos,
    workspaceMode,
    workerNames,
    dependencyByIndex,
    workerTrust,
    startupAllocations,
    startupByWorker,
    startupAssignments,
    resolvedBinaryPaths,
    missingBinaryReasons,
    ...(remoteHosts !== undefined ? { workerHosts: remoteHosts } : {}),
  };
}

/**
 * The failure limit a team stores at start: only an explicitly set, valid OMC_TEAM_TASK_FAILURE_LIMIT.
 * Unset, empty, or invalid returns undefined, so the team stores no field and claims without a limit check.
 */
function explicitTaskFailureLimit(rawValue: string | undefined): number | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed) return undefined;
  const limit = Number(trimmed);
  return resolveTaskFailureLimit(limit) === limit ? limit : undefined;
}

// Bounds the GitHub account token call of a team start, inside the bound the worker launch puts on the same call.
const GITHUB_ACCOUNT_START_TIMEOUT_MS = 3_000;

/**
 * Refuses a start whose project has a GitHub account that gives no token. It runs before any team state, reservation or pane exists.
 * A container worker never gets the account, so for it the start only says so on stderr.
 */
async function assertWorkerGithubAccount(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const account = readGithubAccount(cwd);
  if (account === null || "unreadable" in account) return;
  if (resolveExecutionBackend(env) !== "host") {
    process.stderr.write("Workers in containers do not get the project's GitHub account.\n");
    return;
  }
  if ("invalid" in account) {
    throw new Error("github_account_unavailable: the GitHub account of this project is invalid. Run: omc github-account show, or omc github-account clear.");
  }
  if ((await accountToken(account, env, GITHUB_ACCOUNT_START_TIMEOUT_MS)) === null) {
    throw new Error(`github_account_unavailable: GitHub account ${account.login} is not available in gh on ${account.host}. Run: gh auth login --hostname ${account.host}, or omc github-account clear.`);
  }
}

/**
 * Start a team with the v2 event-driven runtime.
 * Creates state directories, writes config + task files, spawns workers via
 * tmux split-panes, and writes CLI API inbox instructions. NO done.json.
 * NO watchdog polling — the leader drives monitoring via monitorTeamV2().
 */
export async function startTeamV2(
  config: StartTeamV2Config,
): Promise<TeamRuntimeV2> {
  // First, so a refused start leaves no state, pane, lock, or reservation behind.
  admitHostLoadForStart();
  const pluginCfg: PluginConfig = config.pluginConfig ?? loadConfig();
  // Decided once at team start and stored in the team config: worker processes never receive OMC_TEAM_TRACK_RECORD.
  const trackRecordEnabled = isTeamRoutingEnabled();
  const taskFailureLimit = explicitTaskFailureLimit(process.env.OMC_TEAM_TASK_FAILURE_LIMIT);
  const plan = resolveTeamStartupPlan(config, {
    pluginConfig: pluginCfg,
    env: process.env,
    resolveBinaryPath: (agentType) => resolvePreflightBinaryPath(agentType).path,
    resolveLeaderBranch,
    routing: await loadTeamRoutingState(resolve(config.cwd)),
  });
  if (plan.missingBinaryReasons.length > 0) {
    const missing = plan.missingBinaryReasons
      .map(({ agentType, reason }) => `${agentType}:${reason}`)
      .join(";");
    throw new Error(`cli_binary_preflight_failed:${missing}`);
  }
  await assertWorkerGithubAccount(plan.leaderCwd, process.env);
  // Refuses a host the team cannot run on. Warnings are printed by the CLI start, not here.
  if (preflightEnabled(process.env)) {
    const input = preflightInput(plan);
    assertNoPreflightProblems(input, localFindings(input), process.env, preflightWorkers(config, plan));
  }
  const {
    sanitizedTeamName: sanitized,
    instance,
    leaderCwd,
    resolvedRouting,
    externalModelsDefaults,
    worktreeMode,
    autoMergeLeaderBranch,
    prFlowBaseBranch,
    workspaceRepos,
    workspaceMode,
    workerNames,
    dependencyByIndex,
    startupByWorker,
    startupAssignments,
    resolvedBinaryPaths,
  } = plan;
  const agentTypes = config.agentTypes as CliAgentType[];
  const resolvedBinaryAttestations = new Map<CliAgentType, WorkerBinaryAttestation>();
  for (const [agentType, binaryPath] of resolvedBinaryPaths) {
    // The attested file is the one the pane runs: the container runtime for a container team.
    const attestation = attestWorkerBinary(agentType, hostLaunchBinary(binaryPath));
    if (attestation) resolvedBinaryAttestations.set(agentType, attestation);
  }
  // Decided once per provider before any side effect. A provider that OMC_TEAM_ACP names but this launch cannot run over
  // ACP says why, once.
  const workerTransports = new Map<CliAgentType, WorkerTransport>();
  for (const { agentType } of startupAssignments.values()) {
    if (workerTransports.has(agentType)) continue;
    const resolved = resolveWorkerTransport(agentType, process.env, leaderCwd);
    workerTransports.set(agentType, resolved.transport);
    if (resolved.reason !== undefined)
      process.stderr.write(
        `ACP is not used for ${agentType}: ${resolved.reason}; the worker runs in its own screen.\n`,
      );
  }

  // Each remote host is probed before the team name is reserved, so a host that cannot run the worker starts nothing.
  const remoteTargets = remoteWorkerTargetsOf(plan);
  const remoteProbes = await probeRemoteWorkers(leaderCwd, remoteTargets);
  for (const probe of remoteProbes.values()) {
    for (const warning of probe.warnings) console.error(warning);
  }

  // Clean up any stale reservations from dead processes BEFORE acquiring the lifecycle lock.
  // This prevents nested lock acquisition and ensures old dead-owner reservations don't block startup.
  try {
    await cleanupStaleReservations(sanitized, instance.cwd);
  } catch {
    // Best-effort; proceed even if cleanup fails
  }

  return withTeamInstanceLifecycleLock(instance.cwd, sanitized, async () => {
    // A binary swapped after preflight is refused before any state exists.
    for (const [agentType, attestation] of resolvedBinaryAttestations) {
      assertWorkerBinaryAttested(agentType, attestation);
    }
    // Reserve the name before creating any state, worktree, pane, or provider
    // effect.  The reservation remains external and blocks same-name startup
    // until this incarnation is either fully activated or safely released.
    const reservation = await reserveTeamInstanceUnderLock({
      teamName: instance.team_name,
      cwd: instance.cwd,
      instanceId: instance.instance_id,
    });
    if (reservation.phase === "active") {
      throw new Error("team_instance_reservation_conflict");
    }
    let startupRollbackIssued = false;
    const rollbackBeforeConfig = async (cause: unknown): Promise<boolean> => {
      if (startupRollbackIssued) return true;
      startupRollbackIssued = true;
      return rollbackUnpersistedNativeWorktreeStartup(
        sanitized,
        leaderCwd,
        cause,
        instance,
      );
    };
    const startedContainers: Array<{
      workerName: string;
      descriptor: WorkerLaunchDescriptor;
      worker?: WorkerInfo;
    }> = [];
    const rollbackAfterConfig = async (
      args: Omit<
        Parameters<typeof rollbackStartedNativeWorktreeStartup>[0],
        "instance" | "startedContainers"
      >,
    ): Promise<void> => {
      if (startupRollbackIssued) return;
      startupRollbackIssued = true;
      await rollbackStartedNativeWorktreeStartup({ ...args, instance, startedContainers });
    };
    try {
      const pendingConfig = buildTeamInstancePendingConfig(instance, leaderCwd);
      const pendingConfigPath = absPath(leaderCwd, TeamPaths.config(sanitized));
      await mkdir(join(pendingConfigPath, ".."), { recursive: true });
      await writeFile(
        pendingConfigPath,
        JSON.stringify(pendingConfig, null, 2),
        "utf-8",
      );
    } catch (error) {
      if (!(await rollbackBeforeConfig(error)))
        throw startupCleanupIncompleteError(error);
      throw error;
    }

    const workerWorktrees = new Map<
      string,
      NonNullable<ReturnType<typeof ensureWorkerWorktree>>
    >();
    const preparedLaunches = new Map<
      string,
      {
        agentType: CliAgentType;
        role?: CanonicalTeamRole;
        permissionRole?: CanonicalTeamRole;
        readGuard: boolean;
        cliHome?: CliHome;
        descriptor: WorkerLaunchDescriptor;
        transport?: WorkerTransport;
        verdictAssignmentId?: string;
        remote?: NonNullable<WorkerInfo["remote"]>;
      }
    >();
    try {
      // A container launch record of an earlier team with this name must not bind the workers of this one.
      forgetContainerLaunches(leaderCwd, sanitized);

      // Create state directories
      await mkdir(absPath(leaderCwd, TeamPaths.tasks(sanitized)), {
        recursive: true,
      });
      await mkdir(absPath(leaderCwd, TeamPaths.workers(sanitized)), {
        recursive: true,
      });
      await mkdir(
        join(teamOmcRoot(leaderCwd), "state", "team", sanitized, "mailbox"),
        { recursive: true },
      );

      // Write task files
      for (let i = 0; i < config.tasks.length; i++) {
        const taskId = String(i + 1);
        const task = config.tasks[i]!;
        const taskFilePath = absPath(
          leaderCwd,
          TeamPaths.taskFile(sanitized, taskId),
        );
        const taskRecord = normalizeTaskRecord(
          createTaskRecord(taskId, {
            subject: task.subject,
            description: task.description,
            status: "pending",
            ...(task.owner !== undefined ? { owner: task.owner } : {}),
            ...(task.role !== undefined ? { role: task.role } : {}),
            ...(task.blocked_by !== undefined
              ? { blocked_by: [...task.blocked_by] }
              : {}),
            ...(dependencyByIndex.get(i)?.length
              ? { depends_on: [...dependencyByIndex.get(i)!] }
              : {}),
            ...(task.delegation !== undefined
              ? { delegation: task.delegation }
              : {}),
          }),
        );
        await writeAtomic(taskFilePath, JSON.stringify(taskRecord, null, 2));
      }

      try {
        const resumeBranch = process.env.OMC_TEAM_RESUME_BRANCH;
        if (resumeBranch && worktreeMode === "disabled") {
          throw new Error(
            "OMC_TEAM_RESUME_BRANCH needs a worktree mode other than disabled",
          );
        }
        if (worktreeMode !== "disabled") {
          if (resumeBranch && workerNames.length > 1) {
            throw new Error(
              "OMC_TEAM_RESUME_BRANCH names one branch: start a single worker with it",
            );
          }
          // Packages are linked only on request (team.ops.linkNodeModules) and on the host backend, where the leader checkout is visible.
          const linkPackages =
            pluginCfg.team?.ops?.linkNodeModules === true && resolveExecutionBackend(process.env) === "host";
          for (const workerName of workerNames) {
            const worktree = workspaceRepos !== undefined
              ? ensureWorkerWorkspaceCopies(
                  sanitized,
                  workerName,
                  leaderCwd,
                  workspaceRepos,
                  {
                    mode: worktreeMode,
                    ...(linkPackages ? { linkNodeModules: true } : {}),
                  },
                )
              : ensureWorkerWorktree(
                  sanitized,
                  workerName,
                  leaderCwd,
                  {
                    mode: worktreeMode,
                    requireCleanLeader: true,
                    ...(resumeBranch ? { resumeBranch } : {}),
                    ...(linkPackages ? { linkNodeModules: true } : {}),
                  },
                );
            if (worktree) workerWorktrees.set(workerName, worktree);
          }
        }
      } catch (error) {
        if (!(await rollbackBeforeConfig(error)))
          throw startupCleanupIncompleteError(error);
        throw error;
      }
      for (let i = 0; i < workerNames.length; i++) {
        const workerName = workerNames[i]!;
        const taskIndex = startupByWorker.get(workerName);
        const assignment = startupAssignments.get(workerName);
        if (!assignment)
          throw new Error(`Missing startup assignment for ${workerName}`);
        const worktree = workerWorktrees.get(workerName);
        const verdictAssignmentId =
          taskIndex !== undefined ? randomUUID() : undefined;
        const outputFile =
          taskIndex !== undefined &&
          assignment.role &&
          shouldInjectContract(assignment.role, assignment.agentType)
            ? cliWorkerOutputFilePath(
                teamStateRoot(leaderCwd, sanitized),
                workerName,
                {
                  taskId: String(taskIndex + 1),
                  assignmentId: verdictAssignmentId,
                },
              )
            : undefined;
        const outputContract =
          outputFile && assignment.role
            ? renderCliWorkerOutputContract(assignment.role, outputFile)
            : undefined;
        const remoteTarget = remoteTargets.find((target) => target.worker === workerName);
        if (remoteTarget !== undefined) {
          // The panel of a remote worker is the only program the leader runs for it. Its prompt names the host's state root. The verdict
          // contract is already in the inbox, and the prompt is kept in the spec for the worker's life, so it carries no contract.
          const initialPrompt = usesPromptMode(assignment.agentType, undefined)
            ? generatePromptModeStartupPrompt(sanitized, workerName, "$OMC_TEAM_STATE_ROOT")
            : undefined;
          const probe = remoteProbes.get(workerName);
          if (!probe) throw new Error(`Missing remote probe for ${workerName}`);
          const remoteStart = await prepareRemoteWorkerStart({
            leaderCwd,
            teamName: sanitized,
            instanceId: instance.instance_id,
            target: remoteTarget,
            probe,
            initialPrompt,
          });
          preparedLaunches.set(workerName, {
            agentType: assignment.agentType,
            ...(assignment.role ? { role: assignment.role } : {}),
            ...(assignment.permissionRole ? { permissionRole: assignment.permissionRole } : {}),
            readGuard: readGuardDecision(assignment.agentType, assignment.permissionRole, process.env),
            descriptor: remoteStart.descriptor,
            remote: remoteStart.remote,
            ...(verdictAssignmentId ? { verdictAssignmentId } : {}),
          });
          continue;
        }
        const binary = resolvedBinaryPaths.get(assignment.agentType);
        if (!binary)
          throw new Error(
            `No validated binary available for ${assignment.agentType}`,
          );
        const transport = workerTransports.get(assignment.agentType);
        const startupPrompt =
          taskIndex !== undefined && usesPromptMode(assignment.agentType, transport)
            ? generatePromptModeStartupPrompt(
                sanitized,
                workerName,
                teamStateRoot(leaderCwd, sanitized),
                outputContract,
              )
            : undefined;
        const transportPrompt =
          startupPrompt &&
          process.platform === "win32" &&
          /\.(?:cmd|bat)$/i.test(binary)
            ? startupPrompt.replace(/\s*\r?\n\s*/g, " ")
            : startupPrompt;
        const promptArgs = transportPrompt
          ? getPromptModeArgs(assignment.agentType, transportPrompt)
          : [];
        const launchConfig: WorkerLaunchConfig = {
          teamName: sanitized,
          workerName,
          cwd: worktree?.path ?? leaderCwd,
          leaderCwd,
          resolvedBinaryPath: binary,
          ...(process.env.OMC_SANDBOX_MODE ? { sandboxMode: process.env.OMC_SANDBOX_MODE } : {}),
          model: assignment.model,
          reasoningEffort: assignment.reasoningEffort,
          ...(assignment.permissionRole ? { role: assignment.permissionRole } : {}),
          ...(assignment.cliHome ? { cliHome: assignment.cliHome } : {}),
          ...(outputFile ? { output_file: outputFile } : {}),
          stateRoot: teamStateRoot(leaderCwd, sanitized),
        };
        // An ACP worker takes its task over the session, so it gets no prompt argument. resolveWorkerTransport answers
        // acp only for a provider of AcpWorkerProvider.
        const builtDescriptor =
          transport === "acp"
            ? buildAcpWorkerLaunchDescriptor(
                assignment.agentType as AcpWorkerProvider,
                launchConfig,
                process.env,
              )
            : buildValidatedWorkerLaunchDescriptor(
                assignment.agentType,
                launchConfig,
                promptArgs,
              );
        const attestation = resolvedBinaryAttestations.get(assignment.agentType);
        const descriptor: WorkerLaunchDescriptor = attestation
          ? { ...builtDescriptor, binary_attestation: attestation }
          : builtDescriptor;
        preparedLaunches.set(workerName, {
          agentType: assignment.agentType,
          ...(assignment.role ? { role: assignment.role } : {}),
          ...(assignment.permissionRole ? { permissionRole: assignment.permissionRole } : {}),
          readGuard: readGuardDecision(assignment.agentType, assignment.permissionRole, process.env),
          ...(assignment.cliHome ? { cliHome: assignment.cliHome } : {}),
          descriptor,
          ...(transport ? { transport } : {}),
          ...(verdictAssignmentId ? { verdictAssignmentId } : {}),
        });
      }
    } catch (error) {
      if (!(await rollbackBeforeConfig(error)))
        throw startupCleanupIncompleteError(error);
      throw error;
    }

    // Set up worker state dirs and overlays (with v2 CLI API instructions)
    try {
      const overlayTasks = config.tasks.map((t, idx) => ({
        id: String(idx + 1),
        subject: t.subject,
        description: t.description,
      }));
      // Every worker of the start has the same tasks, so the memory is read once for all of them.
      const taskMemory = await workerMemoryText({ cwd: leaderCwd, tasks: overlayTasks });
      for (let i = 0; i < workerNames.length; i++) {
        const wName = workerNames[i];
        const prepared = preparedLaunches.get(wName);
        if (!prepared) throw new Error(`Missing prepared launch for ${wName}`);
        await ensureWorkerStateDir(sanitized, wName, leaderCwd);
        const bootstrapInstructions = resolveWorkerBootstrapInstructions(
          config,
          i,
          prepared.role,
        );
        const worktree = workerWorktrees.get(wName);
        // The overlay of a remote worker is copied to its host, so that copy carries no memory.
        const overlayPath = await writeWorkerOverlay({
          teamName: sanitized,
          workerName: wName,
          agentType: prepared.agentType,
          ...(prepared.transport ? { transport: prepared.transport } : {}),
          tasks: overlayTasks,
          cwd: leaderCwd,
          ...(bootstrapInstructions ? { bootstrapInstructions } : {}),
          instructionStateRoot: workerInstructionStateRoot(
            leaderCwd,
            sanitized,
          ),
          ...(prepared.role &&
          shouldInjectContract(prepared.role, prepared.agentType)
            ? { reviewerRole: true }
            : {}),
          ...(prFlowPublishBase(prepared.role, prFlowBaseBranch) !== undefined ? { prFlowBaseBranch } : {}),
          readOnlyRole: isReadOnlyTeamWorker(prepared.agentType, prepared.permissionRole),
          // packagesNotLinked is set only when linking was requested, so no extra gate is needed.
          ...(packagesNeedInstallNote(worktree?.packagesNotLinked) ? { packagesNotLinked: true } : {}),
          ...(workspaceRepos !== undefined ? { workspaceRepoNames: workspaceRepos.map((repo) => repo.name) } : {}),
        }, prepared.remote === undefined ? taskMemory : null);
        // A remote worker's commits merge back fast-forward only; an installed root AGENTS.md here would block that merge.
        if (worktree && prepared.remote === undefined) {
          const overlayContent = await readFile(overlayPath, "utf-8");
          installWorktreeRootAgents(
            sanitized,
            wName,
            leaderCwd,
            worktree.path,
            overlayContent,
          );
        }
      }
    } catch (error) {
      if (!(await rollbackBeforeConfig(error)))
        throw startupCleanupIncompleteError(error);
      throw error;
    }

    // Create tmux session (leader only — workers spawned below)
    let session: Awaited<ReturnType<typeof createTeamSession>>;
    try {
      session = await createTeamSession(sanitized, 0, leaderCwd, {
        newWindow: Boolean(config.newWindow),
      });
    } catch (error) {
      if (!(await rollbackBeforeConfig(error)))
        throw startupCleanupIncompleteError(error);
      throw error;
    }
    const sessionName = session.sessionName;
    const leaderPaneId = session.leaderPaneId;
    const ownsWindow = session.sessionMode !== "split-pane";
    const workerPaneIds: string[] = [];
    const leaderSessionId = resolveLeaderClaudeSessionId();

    // Build workers info for config
    const workersInfo: WorkerInfo[] = workerNames.map((wName, i) => {
      const worktree = workerWorktrees.get(wName);
      const remoteOfWorker = preparedLaunches.get(wName)?.remote;
      const recordedLaunchEnv = recordableLaunchEnv(
        preparedLaunches.get(wName)!.descriptor.provider,
        process.env,
      );
      return {
        name: wName,
        index: i + 1,
        role: workerRoleOf(
          preparedLaunches.get(wName)?.role,
          config.workerRoles?.[i],
          (agentTypes[i % agentTypes.length] ?? agentTypes[0] ?? "claude") as string,
        ),
        worker_cli: preparedLaunches.get(wName)!.descriptor.provider,
        launch_descriptor: preparedLaunches.get(wName)!.descriptor,
        launch_env: recordedLaunchEnv.stored,
        ...(recordedLaunchEnv.namesOnly.length > 0
          ? { launch_env_missing_names: recordedLaunchEnv.namesOnly }
          : {}),
        ...(preparedLaunches.get(wName)?.cliHome ? { cli_home: preparedLaunches.get(wName)!.cliHome } : {}),
        ...(preparedLaunches.get(wName)?.permissionRole ? { permission_role: preparedLaunches.get(wName)!.permissionRole } : {}),
        ...(preparedLaunches.get(wName)?.permissionRole ? { read_guard: preparedLaunches.get(wName)!.readGuard } : {}),
        assigned_tasks: [] as string[],
        working_dir: worktree?.path ?? leaderCwd,
        team_state_root: teamStateRoot(leaderCwd, sanitized),
        ...(remoteOfWorker !== undefined ? { remote: remoteOfWorker } : {}),
        ...(worktree
          ? {
              worktree_repo_root: leaderCwd,
              worktree_path: worktree.path,
              worktree_branch: worktree.branch,
              worktree_detached: worktree.detached,
              worktree_created: worktree.created,
            }
          : {}),
      };
    });

    // Write initial v2 config
    const hostBoot = hostBootNow();
    const leaderProcess = leaderSessionId ? currentLeaderProcess() : undefined;
    const teamConfig: TeamConfig = {
      name: sanitized,
      instance_id: instance.instance_id,
      ...(session.tmuxServerIdentity
        ? { tmux_server_identity: session.tmuxServerIdentity }
        : {}),
      state_revision: 0,
      host_boot: hostBoot,
      task: config.tasks.map((t) => t.subject).join("; "),
      agent_type: agentTypes[0] || "claude",
      worker_launch_mode: "interactive",
      policy: DEFAULT_TEAM_TRANSPORT_POLICY,
      governance: DEFAULT_TEAM_GOVERNANCE,
      worker_count: config.workerCount,
      max_workers: ABSOLUTE_MAX_WORKERS,
      workers: workersInfo,
      created_at: new Date().toISOString(),
      tmux_session: sessionName,
      tmux_window_owned: ownsWindow,
      next_task_id: config.tasks.length + 1,
      ...(leaderSessionId ? { leader_session_id: leaderSessionId } : {}),
      ...(leaderProcess ? { leader_process: leaderProcess } : {}),
      leader_cwd: leaderCwd,
      team_state_root: teamStateRoot(leaderCwd, sanitized),
      leader_pane_id: leaderPaneId,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      resolved_routing: resolvedRouting,
      resolved_routing_roles: Object.keys(pluginCfg.team?.roleRouting ?? {})
        .map((role) => normalizeDelegationRole(role))
        .filter((role): role is CanonicalTeamRole =>
          (CANONICAL_TEAM_ROLES as readonly string[]).includes(role),
        ),
      external_models_defaults: externalModelsDefaults,
      workspace_mode: workspaceMode,
      worktree_mode: worktreeMode,
      ...(workspaceRepos !== undefined
        ? { workspace_repos: workspaceRepos.map((repo) => ({ name: repo.name, repo_root: repo.repoRoot })) }
        : {}),
      ...(prFlowBaseBranch !== undefined ? { pr_flow_base_branch: prFlowBaseBranch } : {}),
      track_record_enabled: trackRecordEnabled,
      ...(taskFailureLimit !== undefined ? { task_failure_limit: taskFailureLimit } : {}),
      ...(isStackBaseEnabled() ? { stack_base: true } : {}),
      lifecycle_state: "starting",
      service_descriptor: config.autoMerge
        ? {
            schema_version: 1,
            service_generation: 1,
            service_attempt_id: randomUUID(),
            auto_merge_enabled: true,
            workspace_root: leaderCwd,
            leader_branch: autoMergeLeaderBranch!,
            cadence_policy: "worker-auto-commit-v1",
          }
        : {
            schema_version: 1,
            service_generation: 1,
            service_attempt_id: randomUUID(),
            auto_merge_enabled: false,
            workspace_root: leaderCwd,
            cadence_policy: "disabled",
          },
    };
    try {
      await commitInitialTeamConfigUnderLock(teamConfig, leaderCwd, instance);
    } catch (error) {
      await rollbackAfterConfig({
        teamName: sanitized,
        cwd: leaderCwd,
        cause: error,
        sessionName,
        ...(session.tmuxServerIdentity
          ? { tmuxServerIdentity: session.tmuxServerIdentity }
          : {}),
        leaderPaneId,
        workerPaneIds,
        sessionMode: session.sessionMode,
      });
      throw error;
    }
    try {
      registerLocalTeam({
        schema_version: 1,
        instance_id: instance.instance_id,
        team_name: sanitized,
        cwd: leaderCwd,
        team_state_root: teamStateRoot(leaderCwd, sanitized),
        created_at: teamConfig.created_at,
      });
    } catch (error) {
      process.stderr.write(
        `[team/runtime-v2] local team index not written: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
    const permissionsSnapshot = {
      approval_mode: process.env.OMC_APPROVAL_MODE || "default",
      sandbox_mode: process.env.OMC_SANDBOX_MODE || "default",
      network_access: process.env.OMC_NETWORK_ACCESS === "1",
    };
    const teamManifest: TeamManifestV2 = {
      schema_version: 2,
      state_revision: 0,
      name: sanitized,
      host_boot: hostBoot,
      instance_id: instance.instance_id,
      ...(session.tmuxServerIdentity
        ? { tmux_server_identity: session.tmuxServerIdentity }
        : {}),
      task: teamConfig.task,
      leader: {
        session_id: leaderSessionId ?? sessionName,
        worker_id: "leader-fixed",
        role: "leader",
      },
      policy: DEFAULT_TEAM_TRANSPORT_POLICY,
      governance: DEFAULT_TEAM_GOVERNANCE,
      permissions_snapshot: permissionsSnapshot,
      tmux_session: sessionName,
      worker_count: teamConfig.worker_count,
      workers: workersInfo,
      next_task_id: teamConfig.next_task_id,
      created_at: teamConfig.created_at,
      leader_cwd: leaderCwd,
      team_state_root: teamConfig.team_state_root,
      workspace_mode: teamConfig.workspace_mode,
      worktree_mode: teamConfig.worktree_mode,
      ...(teamConfig.workspace_repos !== undefined ? { workspace_repos: teamConfig.workspace_repos } : {}),
      ...(teamConfig.pr_flow_base_branch !== undefined ? { pr_flow_base_branch: teamConfig.pr_flow_base_branch } : {}),
      track_record_enabled: teamConfig.track_record_enabled,
      ...(teamConfig.task_failure_limit !== undefined ? { task_failure_limit: teamConfig.task_failure_limit } : {}),
      ...(teamConfig.stack_base === true ? { stack_base: true } : {}),
      leader_pane_id: leaderPaneId,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_worker_index: teamConfig.next_worker_index,
      resolved_routing: teamConfig.resolved_routing,
      resolved_routing_roles: teamConfig.resolved_routing_roles,
      external_models_defaults: teamConfig.external_models_defaults,
      service_descriptor: teamConfig.service_descriptor,
    };
    try {
      await writeFile(
        absPath(leaderCwd, TeamPaths.manifest(sanitized)),
        JSON.stringify(teamManifest, null, 2),
        "utf-8",
      );
      await activateTeamInstanceUnderLock(instance);
    } catch (error) {
      await rollbackAfterConfig({
        teamName: sanitized,
        cwd: leaderCwd,
        cause: error,
        sessionName,
        ...(session.tmuxServerIdentity
          ? { tmuxServerIdentity: session.tmuxServerIdentity }
          : {}),
        leaderPaneId,
        workerPaneIds,
        sessionMode: session.sessionMode,
      });
      throw error;
    }

    const persistStartedConfig = async (): Promise<void> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await saveTeamConfig(
            teamConfig,
            leaderCwd,
            teamConfig.state_revision ?? 0,
          );
          return;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== "stale_state_revision"
          )
            throw error;
          const latest = await readRevisionedTeamConfig(
            sanitized,
            leaderCwd,
          );
          if (!latest) throw error;
          const latestInstanceId = latest.config.instance_id;
          if (
            !latestInstanceId ||
            latestInstanceId.toLowerCase() !== instance.instance_id.toLowerCase()
          )
            throw new Error("team_instance_mismatch");
          if (
            latest.config.lifecycle_state !== "starting" ||
            latest.config.shutdown_attempt ||
            latest.config.runtime_owner_epoch ||
            latest.config.active_recovery ||
            latest.config.active_scale_down ||
            latest.config.active_scale_up
          )
            throw error;
          const ownedWorkers = teamConfig.workers;
          const ownedWorkerCount = teamConfig.worker_count;
          const ownedLifecycle = teamConfig.lifecycle_state;
          Object.assign(teamConfig, latest.config, {
            workers: ownedWorkers,
            worker_count: ownedWorkerCount,
            lifecycle_state: ownedLifecycle,
            state_revision: latest.stateRevision,
          });
        }
      }
      throw new Error("stale_state_revision");
    };

    const launchedWorkers: Array<{
      name: string;
      paneId: string;
      launchAttemptId?: string;
      provider: string;
    }> = [];
    const startupFailures: TeamStartupFailure[] = [];
    try {
      // Reuse the same first-per-worker selection used by assignment and
      // preflight; no second dedupe policy may diverge from startupByWorker.
      for (const [wName, taskIndex] of startupByWorker) {
        const workerIndex =
          Number.parseInt(wName.replace("worker-", ""), 10) - 1;
        const taskId = String(taskIndex + 1);
        const task = config.tasks[taskIndex];
        if (!task || workerIndex < 0) continue;

        const prepared = preparedLaunches.get(wName);
        if (!prepared) continue;
        const workerInfo = workersInfo[workerIndex];
        if (!workerInfo) continue;
        startedContainers.push({
          workerName: wName,
          descriptor: prepared.descriptor,
          worker: workerInfo,
        });
        const workerLaunch = await spawnV2Worker({
          refuseEverywhere: workspaceRepos !== undefined,
          sessionName,
          ...(session.tmuxServerIdentity
            ? { tmuxServerIdentity: session.tmuxServerIdentity }
            : {}),
          leaderPaneId,
          existingWorkerPaneIds: workerPaneIds,
          teamName: sanitized,
          instanceId: instance.instance_id,
          workerName: wName,
          workerIndex,
          agentType: prepared.agentType,
          launchDescriptor: prepared.descriptor,
          task,
          taskId,
          cwd: leaderCwd,
          workerCwd: workerInfo.working_dir ?? leaderCwd,
          workerRecord: workerInfo,
          worktreePath: workerInfo.worktree_path,
          autoMerge: Boolean(config.autoMerge),
          ...(prFlowBaseBranch !== undefined ? { prFlowBaseBranch } : {}),
          ...(prepared.role ? { role: prepared.role } : {}),
          ...(prepared.permissionRole ? { permissionRole: prepared.permissionRole } : {}),
          readGuard: prepared.readGuard,
          ...(prepared.cliHome ? { cliHome: prepared.cliHome } : {}),
          ...(prepared.verdictAssignmentId
            ? { verdictAssignmentId: prepared.verdictAssignmentId }
            : {}),
        });

        if (workerLaunch.paneId) {
          if (workerLaunch.startupAssigned)
            workerPaneIds.push(workerLaunch.paneId);
          launchedWorkers.push({
            name: wName,
            paneId: workerLaunch.paneId,
            ...(workerLaunch.launchAttemptId
              ? { launchAttemptId: workerLaunch.launchAttemptId }
              : {}),
            provider: prepared.agentType,
          });
          {
            workerInfo.pane_id = workerLaunch.paneId;
            workerInfo.assigned_tasks = workerLaunch.startupAssigned
              ? [taskId]
              : [];
            workerInfo.worker_cli = prepared.agentType;
            if (workerLaunch.launchAttemptId) {
              workerInfo.launch_attempt_id = workerLaunch.launchAttemptId;
            }
            if (workerLaunch.outputFile) {
              workerInfo.output_file = workerLaunch.outputFile;
            }
          }
        }

        if (workerLaunch.startupFailureReason) {
          startupFailures.push({
            worker: wName,
            reason: workerLaunch.startupFailureReason,
            ...(workerLaunch.claimError
              ? { claimError: workerLaunch.claimError }
              : {}),
            ...(workerLaunch.providerError
              ? { providerError: workerLaunch.providerError }
              : {}),
          });
          const logEventFailure = createSwallowedErrorLogger(
            "team.runtime-v2.startTeamV2 appendTeamEvent failed",
          );
          appendTeamEvent(
            sanitized,
            {
              type: "team_leader_nudge",
              worker: "leader-fixed",
              reason: `startup_manual_intervention_required:${wName}:${workerLaunch.startupFailureReason}`,
            },
            leaderCwd,
          ).catch(logEventFailure);
        }
      }
    } catch (error) {
      const unresolvedLaunch =
        error && typeof error === "object" && "unresolvedLaunch" in error
          ? (error as StartupLaunchError).unresolvedLaunch
          : undefined;
      if (
        unresolvedLaunch &&
        !launchedWorkers.some(
          (candidate) =>
            candidate.launchAttemptId === unresolvedLaunch.launchAttemptId,
        )
      ) {
        launchedWorkers.push(unresolvedLaunch);
        const workerInfo = workersInfo.find(
          (candidate) => candidate.name === unresolvedLaunch.name,
        );
        if (workerInfo) {
          workerInfo.pane_id = unresolvedLaunch.paneId;
          workerInfo.launch_attempt_id = unresolvedLaunch.launchAttemptId;
          workerInfo.worker_cli = unresolvedLaunch.provider;
          workerInfo.operational_state = "starting";
          if (unresolvedLaunch.provenUnspawned) {
            workerInfo.proven_unspawned_pane = true;
          }
          teamConfig.workers = workersInfo;
          try {
            await persistStartedConfig();
          } catch {
            // The durable launch receipt and rollback marker remain the
            // fallback evidence; never proceed to destructive cleanup without
            // the unresolved launch in `launchedWorkers`.
          }
        }
      }
      await rollbackAfterConfig({
        teamName: sanitized,
        cwd: leaderCwd,
        cause: error,
        sessionName,
        ...(session.tmuxServerIdentity
          ? { tmuxServerIdentity: session.tmuxServerIdentity }
          : {}),
        leaderPaneId,
        workerPaneIds,
        sessionMode: session.sessionMode,
        launchedWorkers,
      });
      throw error;
    }

    // Persist config with pane IDs
    teamConfig.workers = workersInfo;
    teamConfig.lifecycle_state = "active";
    try {
      await persistStartedConfig();
    } catch (error) {
      await rollbackAfterConfig({
        teamName: sanitized,
        cwd: leaderCwd,
        cause: error,
        sessionName,
        ...(session.tmuxServerIdentity
          ? { tmuxServerIdentity: session.tmuxServerIdentity }
          : {}),
        leaderPaneId,
        workerPaneIds,
        sessionMode: session.sessionMode,
        launchedWorkers,
      });
      throw error;
    }

    const logEventFailure = createSwallowedErrorLogger(
      "team.runtime-v2.startTeamV2 appendTeamEvent failed",
    );
    // Emit start event — NO watchdog, leader drives via monitorTeamV2()
    appendTeamEvent(
      sanitized,
      {
        type: "team_leader_nudge",
        worker: "leader-fixed",
        reason: `start_team_v2: workers=${config.workerCount} tasks=${config.tasks.length} panes=${workerPaneIds.length}`,
      },
      leaderCwd,
    ).catch(logEventFailure);

    // Auto-merge orchestrator startup. Because --auto-merge is an explicit
    // safety opt-in, startup/registration failures are fatal: continuing would
    // leave users believing worker edits are being merged when they are not.
    if (config.autoMerge && autoMergeLeaderBranch) {
      try {
        await ensureLeaderInbox(sanitized, leaderCwd);
        // Seed an introductory leader-inbox note so the leader knows the inbox
        // exists and where to read it. This mirrors the worker bootstrap pattern.
        await appendToLeaderInbox(
          sanitized,
          extendLeaderBootstrapPrompt(sanitized, leaderCwd),
          leaderCwd,
        );

        // M6: try to recover from a previous run before starting fresh.
        try {
          await recoverFromRestart({
            teamName: sanitized,
            repoRoot: leaderCwd,
            leaderBranch: autoMergeLeaderBranch,
            cwd: leaderCwd,
          });
        } catch (recErr) {
          process.stderr.write(
            `[team/runtime-v2] auto-merge recover-from-restart failed: ${recErr}\n`,
          );
        }

        const orchestrator = await startMergeOrchestrator({
          teamName: sanitized,
          repoRoot: leaderCwd,
          leaderBranch: autoMergeLeaderBranch,
          cwd: leaderCwd,
          serviceGeneration: teamConfig.service_descriptor!.service_generation,
          serviceAttemptId: teamConfig.service_descriptor!.service_attempt_id,
        });
        registerTeamOrchestrator(sanitized, orchestrator, {
          serviceGeneration: teamConfig.service_descriptor!.service_generation,
          serviceAttemptId: teamConfig.service_descriptor!.service_attempt_id,
        });

        // Register every spawned worker (named worktree mode is enforced above
        // when autoMerge is on, so worker branches exist). A single failed
        // registration makes the auto-merge contract unsafe, so fail loudly.
        for (const w of workersInfo) {
          const worktree = workerWorktrees.get(w.name);
          await orchestrator.registerWorker(
            w.name,
            worktree?.created ? worktree.baseCommit : undefined,
          );
        }
      } catch (orchErr) {
        await stopTeamCadence(sanitized);
        await orchestratorByTeam.get(sanitized)?.handle.drainAndStop().catch(() => undefined);
        unregisterTeamOrchestrator(sanitized);
        await rollbackAfterConfig({
          teamName: sanitized,
          cwd: leaderCwd,
          cause: orchErr,
          sessionName,
          ...(session.tmuxServerIdentity
            ? { tmuxServerIdentity: session.tmuxServerIdentity }
            : {}),
          leaderPaneId,
          workerPaneIds,
          sessionMode: session.sessionMode,
          launchedWorkers,
        });
        const reason =
          orchErr instanceof Error ? orchErr.message : String(orchErr);
        throw new Error(`auto-merge startup failed: ${reason}`);
      }
    }

    return {
      teamName: sanitized,
      sanitizedName: sanitized,
      instanceId: instance.instance_id,
      sessionName,
      config: teamConfig,
      cwd: leaderCwd,
      ownsWindow: ownsWindow,
      startupFailures,
    };
  });
}

// ---------------------------------------------------------------------------
// AC-7: CLI worker verdict completion handler
// ---------------------------------------------------------------------------

const CURSOR_RUNTIME_POLICY_SKIP_REASON =
  "runtime worker protocol forbids nested subagents";
const CURSOR_RUNTIME_POLICY_SKIP_PROVENANCE = "runtime-policy";
const CURSOR_DELEGATION_EVIDENCE_LINE =
  /^\s*Subagent (?:spawn evidence|skip reason):/i;

function stripCursorDelegationEvidenceMarkers(summary: string): string {
  return summary
    .split(/\r\n|\r|\n/)
    .filter((line) => !CURSOR_DELEGATION_EVIDENCE_LINE.test(line))
    .join("\n");
}

export type CliWorkerVerdictStatus =
  | "completed"
  | "failed"
  | "file_missing"
  | "parse_failed"
  | "no_in_progress_task"
  | "already_terminal"
  | "skipped";

export interface CliWorkerVerdictResult {
  workerName: string;
  taskId: string | null;
  status: CliWorkerVerdictStatus;
  verdict?: CliWorkerOutputPayload["verdict"];
  reason?: string;
}

interface NonCursorVerdictBinding {
  schema_version: 1;
  artifact_fingerprint: string;
  worker_name: string;
  task_id: string;
  task_version: number;
}

function cursorTransitionFailureMarkerPath(outputFile: string): string {
  return `${outputFile}.transition-failure`;
}

function cursorTransitionFailureMarkerKey(input: {
  instanceId: string;
  workerName: string;
  launchAttemptId: string | undefined;
  claimToken: string;
  taskId: string;
  taskVersion: number;
  error: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.instanceId,
        input.workerName,
        input.launchAttemptId ?? null,
        input.claimToken,
        input.taskId,
        input.taskVersion,
        input.error,
      ]),
    )
    .digest("hex");
}

async function readCursorTransitionFailureMarker(
  outputFile: string,
): Promise<string | null> {
  try {
    const marker = (
      await readFile(cursorTransitionFailureMarkerPath(outputFile), "utf8")
    ).trim();
    return marker || null;
  } catch {
    return null;
  }
}

type NonCursorVerdictBindingRead =
  | { kind: "missing" }
  | { kind: "valid"; binding: NonCursorVerdictBinding }
  | { kind: "invalid" };

function nonCursorVerdictBindingPath(outputFile: string): string {
  return `${outputFile}.binding`;
}

function nonCursorVerdictStalePath(
  outputFile: string,
  artifactFingerprint: string,
): string {
  return `${outputFile}.stale.${artifactFingerprint}`;
}

function nonCursorVerdictStaleMarkerPath(
  outputFile: string,
  artifactFingerprint: string,
): string {
  return `${nonCursorVerdictStalePath(outputFile, artifactFingerprint)}.marker`;
}

function nonCursorVerdictFileIdentity(stats: {
  dev: number | bigint;
  ino: number | bigint;
  size: number | bigint;
  mtimeMs: number;
}): string {
  // ctime is deliberately excluded: permission/metadata changes must not
  // make an unchanged retained verdict look like a new publication.
  return [
    String(stats.dev),
    String(stats.ino),
    String(stats.size),
    String(stats.mtimeMs),
  ].join("-");
}

function fingerprintCliWorkerVerdictArtifact(
  raw: string,
  stats: {
    dev: number | bigint;
    ino: number | bigint;
    size: number | bigint;
    mtimeMs: number;
  },
): string {
  const contentSha256 = createHash("sha256").update(raw, "utf8").digest("hex");
  return `${contentSha256}-${nonCursorVerdictFileIdentity(stats)}`;
}

async function readNonCursorVerdictArtifact(
  outputFile: string,
): Promise<{ raw: string; artifactFingerprint: string }> {
  const before = await lstat(outputFile);
  const raw = await readFile(outputFile, "utf8");
  const after = await lstat(outputFile);
  if (
    nonCursorVerdictFileIdentity(before) !== nonCursorVerdictFileIdentity(after)
  ) {
    throw new Error("verdict_artifact_changed");
  }
  return {
    raw,
    artifactFingerprint: fingerprintCliWorkerVerdictArtifact(raw, after),
  };
}

function isNonCursorVerdictBinding(
  value: unknown,
): value is NonCursorVerdictBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const fingerprintParts =
    typeof candidate.artifact_fingerprint === "string"
      ? candidate.artifact_fingerprint.split("-")
      : [];
  return (
    candidate.schema_version === 1 &&
    typeof candidate.artifact_fingerprint === "string" &&
    fingerprintParts.length === 5 &&
    /^[a-f0-9]{64}$/.test(fingerprintParts[0] ?? "") &&
    fingerprintParts
      .slice(1)
      .every((part) => part.length > 0 && Number.isFinite(Number(part))) &&
    typeof candidate.worker_name === "string" &&
    candidate.worker_name.length > 0 &&
    typeof candidate.task_id === "string" &&
    TASK_ID_SAFE_PATTERN.test(candidate.task_id) &&
    Number.isSafeInteger(candidate.task_version) &&
    (candidate.task_version as number) >= 1
  );
}

async function readNonCursorVerdictBinding(
  path: string,
): Promise<NonCursorVerdictBindingRead> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  try {
    const value: unknown = JSON.parse(raw);
    return isNonCursorVerdictBinding(value)
      ? { kind: "valid", binding: value }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Completion handler for CLI workers that emitted a structured verdict
 * (AC-7). Scans workers whose panes have exited, plus live Cursor panes whose
 * persistent reviewer session has published a verdict, and whose WorkerInfo
 * carries `output_file`. For each:
 *   - Reads + validates the JSON payload via `parseCliWorkerVerdict`.
 *   - Cursor reviewers use the claim-token transition path so lease,
 *     delegation, event, and monitor-snapshot invariants remain authoritative.
 *   - Other providers retain the post-exit no-token contract: under the
 *     consumer-owned artifact lock, a durable binding records the exact
 *     verdict bytes and filesystem publication fingerprint plus original task
 *     id/version before publication. Retries reuse that binding; under the
 *     canonical task claim lock they re-read and version-check the task,
 *     validate an incremented terminal candidate, and publish it atomically.
 *     Their best-effort events run only after that publication succeeds.
 *     Proven identity conflicts quarantine the artifact (or persist a stale
 *     marker if the rename fails) instead of rebinding it.
 *   - Renames the assignment-scoped verdict artifact to `.processed` so a
 *     subsequent monitor cycle does not reprocess it.
 *   - Quarantines stale `.processing` artifacts when replacement output exists.
 * On parse failure, emits a warning event and leaves the task untouched
 * for human review (per plan AC-7).
 */
export async function processCliWorkerVerdicts(
  teamName: string,
  cwd: string,
  expectedInstanceId?: TeamInstanceId,
): Promise<CliWorkerVerdictResult[]> {
  const sanitized = sanitizeTeamName(teamName);
  let instanceId = expectedInstanceId;
  if (instanceId === undefined) {
    const current = await readTeamConfig(sanitized, cwd);
    // Legacy/name-only state is readable for diagnosis but cannot authorize
    // verdict task mutation.
    if (!current?.instance_id) return [];
    instanceId = current.instance_id;
  }
  const instance = createTeamInstanceBinding({
    teamName: sanitized,
    cwd,
    instanceId,
  });
  const results = await withTeamInstanceLifecycleLock(
    instance.cwd,
    instance.team_name,
    async () => {
      await assertTeamInstanceUnderLock(instance);
      return processCliWorkerVerdictsUnderLock(
        teamName,
        cwd,
        instance.instance_id,
      );
    },
  );
  // Outside the lock: the leader notice writes to the leader's panel, which can wait on its pane.
  const logBlockedNoticeFailure = createSwallowedErrorLogger(
    "team.runtime-v2.processCliWorkerVerdicts blocked notice failed",
  );
  for (const result of results) {
    if (result.status !== "failed" || result.taskId === null) continue;
    try {
      const task = await teamReadTask(sanitized, result.taskId, cwd);
      if (task) await notifyTaskBlocked(sanitized, task, cwd);
    } catch (error) {
      logBlockedNoticeFailure(error);
    }
  }
  return results;
}

/** Mutating verdict body; callers must already hold the instance lifecycle lock. */
async function processCliWorkerVerdictsUnderLock(
  teamName: string,
  cwd: string,
  expectedInstanceId: TeamInstanceId,
): Promise<CliWorkerVerdictResult[]> {
  const sanitized = sanitizeTeamName(teamName);
  const config = await readTeamConfig(sanitized, cwd);
  if (!config) return [];
  const configInstanceId = config.instance_id;
  if (
    !configInstanceId ||
    configInstanceId.toLowerCase() !== expectedInstanceId
  )
    return [];

  const results: CliWorkerVerdictResult[] = [];
  const logEventFailure = createSwallowedErrorLogger(
    "team.runtime-v2.processCliWorkerVerdicts appendTeamEvent failed",
  );
  const logCompletionMarkerFailure = createSwallowedErrorLogger(
    "team.runtime-v2.processCliWorkerVerdicts teamMarkTaskCompleted failed",
  );
  const logCursorTransitionMarkerFailure = createSwallowedErrorLogger(
    "team.runtime-v2.processCliWorkerVerdicts Cursor transition marker failed",
  );
  const logTrackRecordFailure = createSwallowedErrorLogger(
    "team.runtime-v2.processCliWorkerVerdicts track record failed",
  );
  const logCursorTransitionFailure = async (
    outputFile: string,
    workerName: string,
    taskId: string,
    taskVersion: number,
    claimToken: string,
    launchAttemptId: string | undefined,
    error: string,
  ): Promise<void> => {
    if (error === "already_terminal") return;
    const marker = cursorTransitionFailureMarkerKey({
      instanceId: configInstanceId,
      workerName,
      launchAttemptId,
      claimToken,
      taskId,
      taskVersion,
      error,
    });
    if ((await readCursorTransitionFailureMarker(outputFile)) === marker)
      return;
    try {
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          task_id: taskId,
          reason: `cli_worker_verdict_transition_failed:${workerName}:${taskId}:${error}`,
        },
        cwd,
      );
    } catch (eventError) {
      logEventFailure(eventError);
      return;
    }
    await writeAtomic(
      cursorTransitionFailureMarkerPath(outputFile),
      `${marker}\n`,
    ).catch(logCursorTransitionMarkerFailure);
  };

  const { rename } = await import("fs/promises");
  const {
    renameSync,
    readFileSync,
    existsSync: fsExistsSync,
  } = await import("fs");
  const { withFileLockSync } = await import("../lib/file-lock.js");

  const quarantineNonCursorVerdict = async (
    outputFile: string,
    artifactFingerprint: string,
    workerName: string,
    taskId: string,
    taskVersion: number,
    reason: string,
  ): Promise<boolean> => {
    const stalePath = nonCursorVerdictStalePath(
      outputFile,
      artifactFingerprint,
    );
    let moved = false;
    try {
      await rename(outputFile, stalePath);
      moved = true;
    } catch {
      // Keep the original artifact in place when the evidence rename fails.
    }
    try {
      await writeFile(
        nonCursorVerdictStaleMarkerPath(outputFile, artifactFingerprint),
        JSON.stringify({
          schema_version: 1,
          artifact_fingerprint: artifactFingerprint,
          worker_name: workerName,
          task_id: taskId,
          task_version: taskVersion,
          reason,
          quarantined_at: new Date().toISOString(),
        }),
        "utf8",
      );
      return true;
    } catch {
      // A successful rename still makes the original artifact non-selectable.
      return moved;
    }
  };

  for (const worker of config.workers) {
    const outputFile = worker.output_file;
    if (!outputFile) continue;

    const paneOwnership = configuredPaneOwnership(config, worker);
    const liveness = paneOwnership
      ? await getOwnedWorkerLiveness(paneOwnership)
      : "unknown";
    const workerRole = normalizeDelegationRole(worker.role);
    const cursorReviewer =
      worker.worker_cli === "cursor" &&
      CONTRACT_ROLES.has(workerRole as CanonicalTeamRole);
    const liveCursorReviewer =
      liveness === "alive" &&
      worker.worker_cli === "cursor" &&
      CONTRACT_ROLES.has(workerRole as CanonicalTeamRole);
    // Cursor reviewers remain in their interactive pane after publishing a
    // verdict. A valid output file is the explicit completion signal for that
    // reviewer task; do not wait for the pane to exit. Other providers retain
    // the post-exit contract so their live output cannot be consumed early.
    if (liveness !== "dead" && !liveCursorReviewer) continue;
    const processedOutputFile = outputFile + ".processed";
    const processingOutputFile = outputFile + ".processing";
    if (cursorReviewer) {
      if (
        !isCliWorkerOutputFilePath(
          teamStateRoot(cwd, sanitized),
          worker.name,
          outputFile,
        )
      ) {
        results.push({
          workerName: worker.name,
          taskId: null,
          status: "skipped",
          reason: "cursor_verdict_output_path_unverified",
        });
        continue;
      }
    }
    if (!fsExistsSync(outputFile)) {
      if (cursorReviewer && fsExistsSync(processingOutputFile)) {
        // A prior cycle claimed the file and may have crashed after the task
        // transition. Reuse that durable in-flight artifact instead of waiting
        // for a replacement verdict.
      } else {
        // A processed verdict is an intentional no-op on later monitor cycles,
        // not a missing verdict. This keeps the handler idempotent for persistent
        // Cursor panes and avoids repeated file_missing results/events.
        if (liveCursorReviewer && fsExistsSync(processedOutputFile)) continue;
        results.push({
          workerName: worker.name,
          taskId: null,
          status: "file_missing",
        });
        continue;
      }
    }

    let verdictFile = outputFile;
    if (
      cursorReviewer &&
      !fsExistsSync(outputFile) &&
      fsExistsSync(processingOutputFile)
    ) {
      verdictFile = processingOutputFile;
    }
    let payload: CliWorkerOutputPayload;
    let nonCursorArtifactFingerprint: string | undefined;
    let nonCursorBinding: NonCursorVerdictBinding | null = null;
    try {
      if (cursorReviewer && verdictFile === outputFile) {
        // Claim a complete verdict before mutating task state. The per-output
        // lock makes concurrent monitor cycles single-consumer and the
        // `.processing` name lets a later cycle finish an interrupted commit.
        withFileLockSync(outputFile + ".lock", () => {
          if (fsExistsSync(processingOutputFile)) {
            // A replacement assignment may publish a fresh verdict while a
            // previous monitor cycle is still holding an interrupted claim.
            // The fresh assignment file wins; retain the old claim as audit
            // evidence instead of allowing it to mask replacement output.
            if (fsExistsSync(outputFile)) {
              const stalePath = `${processingOutputFile}.stale`;
              try {
                renameSync(processingOutputFile, stalePath);
              } catch {
                /* leave it for the next cycle */
              }
            } else {
              verdictFile = processingOutputFile;
              return;
            }
          }
          const raw = readFileSync(outputFile, "utf-8");
          parseCliWorkerVerdict(raw);
          renameSync(outputFile, processingOutputFile);
          verdictFile = processingOutputFile;
        });
      }
      if (cursorReviewer) {
        const raw = await readFile(verdictFile, "utf-8");
        payload = parseCliWorkerVerdict(raw);
      } else {
        const artifactState = await withProcessIdentityFileLock(
          `${outputFile}.lock`,
          async () => {
            const artifact = await readNonCursorVerdictArtifact(outputFile);
            if (
              fsExistsSync(
                nonCursorVerdictStaleMarkerPath(
                  outputFile,
                  artifact.artifactFingerprint,
                ),
              )
            ) {
              return {
                kind: "quarantined" as const,
                artifactFingerprint: artifact.artifactFingerprint,
              };
            }
            const parsed = parseCliWorkerVerdict(artifact.raw);
            const bindingPath = nonCursorVerdictBindingPath(outputFile);
            const bindingRead = await readNonCursorVerdictBinding(bindingPath);
            if (bindingRead.kind === "invalid") {
              const quarantined = await quarantineNonCursorVerdict(
                outputFile,
                artifact.artifactFingerprint,
                worker.name,
                parsed.task_id,
                1,
                "verdict_binding_malformed",
              );
              return {
                kind: quarantined
                  ? ("quarantined" as const)
                  : ("quarantine_failed" as const),
                artifactFingerprint: artifact.artifactFingerprint,
              };
            }
            let binding =
              bindingRead.kind === "valid" ? bindingRead.binding : null;
            if (
              binding &&
              binding.artifact_fingerprint !== artifact.artifactFingerprint
            ) {
              await rm(bindingPath, { force: true });
              binding = null;
            }
            if (binding && binding.worker_name !== worker.name) {
              const quarantined = await quarantineNonCursorVerdict(
                outputFile,
                artifact.artifactFingerprint,
                worker.name,
                binding.task_id,
                binding.task_version,
                "verdict_binding_worker_mismatch",
              );
              return {
                kind: quarantined
                  ? ("quarantined" as const)
                  : ("quarantine_failed" as const),
                artifactFingerprint: artifact.artifactFingerprint,
              };
            }
            return {
              kind: "ready" as const,
              payload: parsed,
              artifactFingerprint: artifact.artifactFingerprint,
              binding,
            };
          },
          100,
        );
        if (artifactState.kind !== "ready") {
          results.push({
            workerName: worker.name,
            taskId: null,
            status: "skipped",
            reason:
              artifactState.kind === "quarantined"
                ? "stale_verdict_quarantined"
                : "verdict_quarantine_failed",
          });
          continue;
        }
        payload = artifactState.payload;
        nonCursorArtifactFingerprint = artifactState.artifactFingerprint;
        nonCursorBinding = artifactState.binding;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!cursorReviewer && reason === "process_identity_lock_timeout") {
        results.push({
          workerName: worker.name,
          taskId: null,
          status: "skipped",
          reason: "verdict_artifact_lock_contention",
        });
        continue;
      }
      if (!cursorReviewer && reason === "verdict_artifact_changed") {
        results.push({
          workerName: worker.name,
          taskId: null,
          status: "skipped",
          reason,
        });
        continue;
      }
      // The unreadable verdict stays in place for review, so the failure is reported once per launch attempt, not every cycle.
      const parseFailureMarker = `${outputFile}.parse-failed`;
      const parseFailureKey = `${configInstanceId}:${worker.launch_attempt_id ?? ""}:${reason}`;
      const reported = await readFile(parseFailureMarker, "utf8").then(
        (text) => text === `${parseFailureKey}\n`,
        () => false,
      );
      if (!reported) {
        await appendTeamEvent(
          sanitized,
          {
            type: "team_leader_nudge",
            worker: "leader-fixed",
            reason: `cli_worker_verdict_parse_failed:${worker.name}:${reason}`,
          },
          cwd,
        )
          .then(() => writeAtomic(parseFailureMarker, `${parseFailureKey}\n`))
          .catch(logEventFailure);
      }
      results.push({
        workerName: worker.name,
        taskId: null,
        status: "parse_failed",
        reason,
      });
      continue;
    }

    if (cursorReviewer && payload.role !== workerRole) {
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `cli_worker_verdict_role_mismatch:${worker.name}:expected=${workerRole}:actual=${payload.role}`,
        },
        cwd,
      ).catch(logEventFailure);
      if (verdictFile === processingOutputFile) {
        try {
          await rename(verdictFile, processedOutputFile);
        } catch {
          /* best-effort quarantine */
        }
      }
      results.push({
        workerName: worker.name,
        taskId: payload.task_id,
        status: "skipped",
        verdict: payload.verdict,
        reason: "cursor_verdict_role_mismatch",
      });
      continue;
    }

    const candidateTaskIds = new Set<string>();
    if (!cursorReviewer && nonCursorBinding) {
      candidateTaskIds.add(nonCursorBinding.task_id);
    } else {
      if (payload.task_id) candidateTaskIds.add(payload.task_id);
    }
    if (!cursorReviewer && !nonCursorBinding) {
      for (const id of worker.assigned_tasks ?? []) candidateTaskIds.add(id);
    }

    let targetTaskId: string | null = null;
    let targetTaskPath: string | null = null;
    let targetTaskVersion: number | null = null;
    let targetTaskDelegation: TeamTaskDelegationPlan | undefined;
    if (!cursorReviewer && nonCursorBinding) {
      targetTaskId = nonCursorBinding.task_id;
      targetTaskPath = absPath(
        cwd,
        TeamPaths.taskFile(sanitized, nonCursorBinding.task_id),
      );
      targetTaskVersion = nonCursorBinding.task_version;
    }
    // Canonical read of the Cursor verdict's task: undefined when it could not
    // be read (I/O or schema failure), null when the task file is missing.
    let cursorVerdictTask: TeamTask | null | undefined;
    for (const taskId of candidateTaskIds) {
      if (targetTaskId) break;
      if (!TASK_ID_SAFE_PATTERN.test(taskId)) continue;
      const taskPath = absPath(cwd, TeamPaths.taskFile(sanitized, taskId));
      let taskData: TeamTask | null;
      try {
        taskData = await teamReadTask(sanitized, taskId, cwd);
      } catch {
        // A selected task must pass the canonical persisted schema before it
        // can be considered for a verdict publication.
        continue;
      }
      if (cursorReviewer) cursorVerdictTask = taskData;
      if (!taskData) continue;
      try {
        const taskRole =
          typeof taskData.role === "string"
            ? normalizeDelegationRole(taskData.role)
            : null;
        const claim =
          taskData.claim && typeof taskData.claim === "object"
            ? (taskData.claim as unknown as Record<string, unknown>)
            : null;
        const claimMatchesCursorWorker =
          !cursorReviewer ||
          (claim?.owner === worker.name &&
            payload.claim_token === claim.token &&
            payload.task_version === taskData.version &&
            (worker.launch_attempt_id === undefined ||
              claim.launch_attempt_id === worker.launch_attempt_id) &&
            (worker.launch_attempt_id === undefined ||
              payload.launch_attempt_id === worker.launch_attempt_id));
        if (
          taskData.owner === worker.name &&
          taskData.status === "in_progress" &&
          (!cursorReviewer || taskRole === workerRole) &&
          claimMatchesCursorWorker
        ) {
          targetTaskId = taskId;
          targetTaskPath = taskPath;
          targetTaskVersion = taskData.version ?? 1;
          targetTaskDelegation = taskData.delegation;
          break;
        }
      } catch {
        // skip a task that cannot be compared to this verdict
      }
    }

    if (!targetTaskId || !targetTaskPath || targetTaskVersion === null) {
      if (cursorReviewer && verdictFile === processingOutputFile) {
        const reportCursorVerdictRetained = (error: string) =>
          logCursorTransitionFailure(
            outputFile,
            worker.name,
            payload.task_id,
            payload.task_version ?? 0,
            payload.claim_token ?? "",
            worker.launch_attempt_id ?? payload.launch_attempt_id,
            error,
          );
        if (!cursorVerdictTask) {
          // Missing or unreadable task state cannot prove the claim stale;
          // keep the claimed verdict for the next cycle.
          await reportCursorVerdictRetained("task_unavailable");
          results.push({
            workerName: worker.name,
            taskId: payload.task_id,
            status: "skipped",
            verdict: payload.verdict,
            reason: "cursor_verdict_task_unavailable",
          });
          continue;
        }
        const metadata = cursorVerdictTask.metadata;
        const taskAlreadyRecorded =
          cursorVerdictTask.owner === worker.name &&
          (cursorVerdictTask.status === "completed" ||
            cursorVerdictTask.status === "failed") &&
          typeof cursorVerdictTask.role === "string" &&
          normalizeDelegationRole(cursorVerdictTask.role) === workerRole &&
          metadata?.verdict_source === "cli_worker_output_contract" &&
          metadata.verdict_claim_token === payload.claim_token &&
          metadata.verdict_task_version === payload.task_version &&
          (worker.launch_attempt_id === undefined ||
            metadata.verdict_worker_launch_attempt_id ===
              worker.launch_attempt_id) &&
          metadata.verdict === payload.verdict;
        // The canonical task no longer carries this verdict's claim (requeued,
        // reassigned, terminal elsewhere, or token/version/attempt changed),
        // so the verdict can never apply. Quarantine it as processed.
        let quarantined = true;
        try {
          await rename(verdictFile, processedOutputFile);
        } catch {
          quarantined = false;
        }
        if (taskAlreadyRecorded) {
          results.push({
            workerName: worker.name,
            taskId: payload.task_id,
            status: "already_terminal",
            verdict: payload.verdict,
          });
          continue;
        }
        if (!quarantined)
          await reportCursorVerdictRetained("stale_verdict_quarantine_failed");
        results.push({
          workerName: worker.name,
          taskId: payload.task_id,
          status: "skipped",
          verdict: payload.verdict,
          reason: quarantined
            ? "cursor_verdict_claim_mismatch"
            : "cursor_verdict_quarantine_failed",
        });
        continue;
      }
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `cli_worker_verdict_no_in_progress_task:${worker.name}:verdict=${payload.verdict}`,
        },
        cwd,
      ).catch(logEventFailure);
      results.push({
        workerName: worker.name,
        taskId: payload.task_id,
        status: "no_in_progress_task",
        verdict: payload.verdict,
      });
      continue;
    }

    const terminalStatus =
      payload.verdict === "approve" ? "completed" : "failed";
    const canonicalTaskPath = targetTaskPath;
    const observedTaskVersion = targetTaskVersion;
    let transitionOk = false;
    let publishFailureReason: string | undefined;
    try {
      if (cursorReviewer) {
        const cursorReviewerSkipEvidenceAllowed =
          terminalStatus === "completed" &&
          requiresDelegationComplianceEvidence({
            delegation: targetTaskDelegation,
          });
        const cursorSummary = stripCursorDelegationEvidenceMarkers(
          payload.summary,
        );
        const transitionResult = cursorReviewerSkipEvidenceAllowed
          ? `${cursorSummary}\nSubagent skip reason: ${CURSOR_RUNTIME_POLICY_SKIP_REASON}`
          : cursorSummary;
        const transition = await teamTransitionTaskStatus(
          sanitized,
          targetTaskId,
          "in_progress",
          terminalStatus,
          payload.claim_token!,
          cwd,
          terminalStatus === "completed"
            ? {
                result: transitionResult,
                metadata: {
                  verdict: payload.verdict,
                  verdict_summary: payload.summary,
                  verdict_findings: payload.findings,
                  verdict_role: payload.role,
                  verdict_source: "cli_worker_output_contract",
                  verdict_claim_token: payload.claim_token,
                  verdict_task_version: payload.task_version,
                  ...(cursorReviewerSkipEvidenceAllowed
                    ? {
                        verdict_delegation_provenance:
                          CURSOR_RUNTIME_POLICY_SKIP_PROVENANCE,
                      }
                    : {}),
                  ...(worker.launch_attempt_id
                    ? {
                        verdict_worker_launch_attempt_id:
                          worker.launch_attempt_id,
                      }
                    : {}),
                },
              }
            : {
                error: `cli_worker_verdict:${payload.verdict}:${payload.summary}`,
                metadata: {
                  verdict: payload.verdict,
                  verdict_summary: payload.summary,
                  verdict_findings: payload.findings,
                  verdict_role: payload.role,
                  verdict_source: "cli_worker_output_contract",
                  verdict_claim_token: payload.claim_token,
                  verdict_task_version: payload.task_version,
                  ...(worker.launch_attempt_id
                    ? {
                        verdict_worker_launch_attempt_id:
                          worker.launch_attempt_id,
                      }
                    : {}),
                },
              },
        );
        transitionOk = transition.ok;
        if (!transition.ok) publishFailureReason = transition.error;
      } else {
        const artifactResult = await withProcessIdentityFileLock(
          `${outputFile}.lock`,
          async () => {
            let artifact: { raw: string; artifactFingerprint: string };
            try {
              artifact = await readNonCursorVerdictArtifact(outputFile);
            } catch (error) {
              return {
                ok: false as const,
                reason:
                  error instanceof Error &&
                  error.message === "verdict_artifact_changed"
                    ? ("verdict_artifact_changed" as const)
                    : ("verdict_artifact_missing" as const),
              };
            }
            const artifactFingerprint = artifact.artifactFingerprint;
            if (artifactFingerprint !== nonCursorArtifactFingerprint) {
              return {
                ok: false as const,
                reason: "verdict_artifact_changed" as const,
              };
            }
            if (
              fsExistsSync(
                nonCursorVerdictStaleMarkerPath(
                  outputFile,
                  artifactFingerprint,
                ),
              )
            ) {
              return {
                ok: false as const,
                reason: "stale_verdict_quarantined" as const,
              };
            }

            const bindingPath = nonCursorVerdictBindingPath(outputFile);
            const bindingRead = await readNonCursorVerdictBinding(bindingPath);
            if (bindingRead.kind === "invalid") {
              const quarantined = await quarantineNonCursorVerdict(
                outputFile,
                artifactFingerprint,
                worker.name,
                targetTaskId,
                observedTaskVersion,
                "verdict_binding_malformed",
              );
              return {
                ok: false as const,
                reason: quarantined
                  ? ("stale_verdict_quarantined" as const)
                  : ("verdict_quarantine_failed" as const),
              };
            }

            let binding =
              bindingRead.kind === "valid" ? bindingRead.binding : null;
            if (
              binding &&
              (binding.artifact_fingerprint !== artifactFingerprint ||
                binding.worker_name !== worker.name ||
                binding.task_id !== targetTaskId ||
                binding.task_version !== observedTaskVersion)
            ) {
              const quarantined = await quarantineNonCursorVerdict(
                outputFile,
                artifactFingerprint,
                worker.name,
                binding.task_id,
                binding.task_version,
                "verdict_binding_identity_conflict",
              );
              return {
                ok: false as const,
                reason: quarantined
                  ? ("stale_verdict_quarantined" as const)
                  : ("verdict_quarantine_failed" as const),
              };
            }

            if (!binding) {
              binding = {
                schema_version: 1,
                artifact_fingerprint: artifactFingerprint,
                worker_name: worker.name,
                task_id: targetTaskId,
                task_version: observedTaskVersion,
              };
              try {
                await writeAtomic(
                  bindingPath,
                  JSON.stringify(binding, null, 2),
                );
              } catch {
                const quarantined = await quarantineNonCursorVerdict(
                  outputFile,
                  artifactFingerprint,
                  worker.name,
                  targetTaskId,
                  observedTaskVersion,
                  "verdict_binding_persist_failed",
                );
                return {
                  ok: false as const,
                  reason: quarantined
                    ? ("verdict_binding_persist_failed" as const)
                    : ("verdict_quarantine_failed" as const),
                };
              }
            }

            const lock = await withTaskClaimLock(
              sanitized,
              targetTaskId,
              cwd,
              async () => {
                let current: TeamTask | null;
                try {
                  current = await teamReadTask(sanitized, targetTaskId, cwd);
                } catch {
                  return {
                    ok: false as const,
                    reason: "task_schema_conflict" as const,
                  };
                }
                if (!current)
                  return {
                    ok: false as const,
                    reason: "task_missing" as const,
                  };
                const currentVersion = current.version ?? 1;
                if (currentVersion !== observedTaskVersion) {
                  return {
                    ok: false as const,
                    reason: "task_version_conflict" as const,
                  };
                }
                if (
                  current.status !== "in_progress" ||
                  current.owner !== worker.name
                ) {
                  return {
                    ok: false as const,
                    reason: "task_claim_conflict" as const,
                  };
                }

                let terminalCandidate: ReturnType<typeof normalizeTaskRecord>;
                try {
                  terminalCandidate = normalizeTaskRecord({
                    ...current,
                    status: terminalStatus,
                    completed_at: new Date().toISOString(),
                    claim: undefined,
                    version: currentVersion + 1,
                    metadata: {
                      ...(current.metadata ?? {}),
                      verdict: payload.verdict,
                      verdict_summary: payload.summary,
                      verdict_findings: payload.findings,
                      verdict_role: payload.role,
                      verdict_source: "cli_worker_output_contract",
                      ...(terminalStatus === "completed"
                        ? await completionMetadataFor(sanitized, cwd, worker.name)
                        : {}),
                    },
                    ...(terminalStatus === "failed"
                      ? {
                          error: `cli_worker_verdict:${payload.verdict}:${payload.summary}`,
                          failure_record: recordTaskFailure(current, {
                            at: new Date().toISOString(),
                            worker: worker.name,
                            reason: `cli_worker_verdict:${payload.verdict}:${payload.summary}`,
                            source: "verdict",
                          }),
                        }
                      : {}),
                  });
                } catch {
                  return {
                    ok: false as const,
                    reason: "task_schema_conflict" as const,
                  };
                }
                try {
                  await writeAtomic(
                    canonicalTaskPath,
                    JSON.stringify(terminalCandidate, null, 2),
                  );
                } catch {
                  return {
                    ok: false as const,
                    reason: "task_publish_failed" as const,
                  };
                }
                return { ok: true as const };
              },
            );
            if (!lock.ok) {
              return {
                ok: false as const,
                reason: "task_claim_lock_contention" as const,
              };
            }
            if (!lock.value.ok) {
              if (lock.value.reason === "task_publish_failed") {
                return lock.value;
              }
              const quarantined = await quarantineNonCursorVerdict(
                outputFile,
                artifactFingerprint,
                worker.name,
                targetTaskId,
                observedTaskVersion,
                lock.value.reason,
              );
              return {
                ok: false as const,
                reason: quarantined
                  ? (`stale_${lock.value.reason}_quarantined` as const)
                  : ("verdict_quarantine_failed" as const),
              };
            }
            return { ok: true as const };
          },
          100,
        );
        if (!artifactResult.ok) {
          publishFailureReason = artifactResult.reason;
        } else {
          transitionOk = true;
        }
      }
    } catch (error) {
      // Leave the verdict artifact retryable when the canonical publication
      // cannot be completed.
      publishFailureReason =
        !cursorReviewer &&
        error instanceof Error &&
        error.message === "process_identity_lock_timeout"
          ? "verdict_artifact_lock_contention"
          : "task_publish_failed";
    }

    if (!transitionOk) {
      if (cursorReviewer && publishFailureReason) {
        await logCursorTransitionFailure(
          outputFile,
          worker.name,
          targetTaskId,
          observedTaskVersion,
          payload.claim_token!,
          worker.launch_attempt_id ?? payload.launch_attempt_id,
          publishFailureReason,
        );
      }
      const cursorTransitionStatus =
        publishFailureReason === "already_terminal"
          ? "already_terminal"
          : "skipped";
      const transitionReason = cursorReviewer
        ? cursorTransitionStatus === "skipped"
          ? (publishFailureReason ?? "task_transition_rejected")
          : undefined
        : (publishFailureReason ?? "task_transition_rejected");
      results.push({
        workerName: worker.name,
        taskId: targetTaskId,
        status: cursorReviewer ? cursorTransitionStatus : "skipped",
        verdict: payload.verdict,
        ...(transitionReason ? { reason: transitionReason } : {}),
      });
      continue;
    }

    if (!cursorReviewer) {
      let eventAppended = false;
      try {
        await appendTeamEvent(
          sanitized,
          {
            type:
              terminalStatus === "completed" ? "task_completed" : "task_failed",
            worker: worker.name,
            task_id: targetTaskId,
            reason: `cli_worker_verdict:${payload.verdict}`,
          },
          cwd,
        );
        eventAppended = true;
      } catch (error) {
        logEventFailure(error);
      }
      if (terminalStatus === "completed" && eventAppended) {
        await teamMarkTaskCompleted(sanitized, targetTaskId, cwd).catch(
          logCompletionMarkerFailure,
        );
      }
      // A status transition records the outcome; the verdict publish is the other path that completes a task.
      try {
        const published = await teamReadTask(sanitized, targetTaskId, cwd);
        if (published) {
          const durationMs = Date.now() - Date.parse(published.created_at);
          await recordTeamTrackRecordOutcome(
            sanitized,
            cwd,
            worker.name,
            terminalStatus,
            Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0,
          );
        }
      } catch (error) {
        logTrackRecordFailure(error);
      }
    }

    if (!cursorReviewer) {
      try {
        await withProcessIdentityFileLock(
          `${outputFile}.lock`,
          async () => {
            const artifact = await readNonCursorVerdictArtifact(verdictFile);
            if (artifact.artifactFingerprint !== nonCursorArtifactFingerprint)
              return;
            const bindingPath = nonCursorVerdictBindingPath(outputFile);
            const binding = await readNonCursorVerdictBinding(bindingPath);
            if (
              binding.kind !== "valid" ||
              binding.binding.artifact_fingerprint !==
                nonCursorArtifactFingerprint ||
              binding.binding.worker_name !== worker.name ||
              binding.binding.task_id !== targetTaskId ||
              binding.binding.task_version !== observedTaskVersion
            )
              return;
            // Only consume this invocation's artifact. A failed rename leaves
            // its binding intact so retries cannot adopt a replacement claim.
            await rename(verdictFile, processedOutputFile);
            await rm(bindingPath, { force: true });
          },
          100,
        );
      } catch {
        // Task publication already committed. Cleanup remains best-effort.
      }
    } else {
      try {
        await rename(verdictFile, processedOutputFile);
      } catch {
        // best-effort; reprocess is idempotent (already_terminal on rerun)
      }
    }

    results.push({
      workerName: worker.name,
      taskId: targetTaskId,
      status: terminalStatus,
      verdict: payload.verdict,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// monitorTeam — snapshot-based, event-driven (no watchdog)
// ---------------------------------------------------------------------------

/** A Codex worker's rollout lookup starts at most once per interval for one launch attempt. */
const CONVERSATION_LOOKUP_INTERVAL_MS = 30_000;
/** Bounds the lookup map: the least recently started launch attempt is forgotten first. */
const CONVERSATION_LOOKUP_MAX_KEYS = 256;
const conversationLookupStartedMs = new Map<string, number>();

/**
 * Starts the rollout lookup of a Codex worker whose conversation record is missing or belongs to another launch attempt or provider.
 * Not awaited: a lookup reads rollout files, and the monitor of other workers must not wait for it. The record it writes
 * is read by a later monitor cycle. Failures leave the conversation unrecorded; the next lookup tries again.
 */
/**
 * An `ended` link of another launch attempt is the record of a run that is over; it says nothing about the worker running now.
 * A worker without an attempt keeps its link as it is.
 */
function linkOfCurrentAttempt(link: RemoteLinkRecord | null, worker: WorkerInfo): RemoteLinkRecord | null {
  if (link?.state === "ended" && worker.launch_attempt_id && link.launch_attempt_id !== worker.launch_attempt_id) return null;
  return link;
}

function startCodexConversationLookup(cwd: string, teamName: string, worker: WorkerInfo): void {
  const attemptId = worker.launch_attempt_id;
  if (worker.worker_cli !== "codex" || attemptId === undefined) return;
  // An ACP worker's session is not a Codex rollout of its own: there is no conversation to look up.
  if (worker.launch_descriptor?.transport === "acp") return;
  const key = `${cwd}\0${teamName}\0${worker.name}\0${attemptId}`;
  const lastStartedMs = conversationLookupStartedMs.get(key);
  const nowMs = Date.now();
  if (lastStartedMs !== undefined && nowMs - lastStartedMs < CONVERSATION_LOOKUP_INTERVAL_MS) return;
  if (lastStartedMs === undefined && conversationLookupStartedMs.size >= CONVERSATION_LOOKUP_MAX_KEYS) {
    const oldest = conversationLookupStartedMs.keys().next().value;
    if (oldest !== undefined) conversationLookupStartedMs.delete(oldest);
  }
  conversationLookupStartedMs.set(key, nowMs);
  void (async () => {
    try {
      const recorded = await readWorkerConversation(teamName, worker.name, cwd);
      if (recorded?.launch_attempt_id === attemptId && recorded.provider === worker.worker_cli) return;
      await resolveWorkerConversation({ name: teamName }, worker, cwd);
    } catch {
      // The conversation stays unrecorded; the next lookup after the interval tries again.
    }
  })();
}

/**
 * The usage limit of a Codex worker's current conversation, read only once that conversation is recorded for the worker's
 * current launch attempt. Before that, the limit read would search the rollouts again on every poll, outside the lookup's
 * interval. Its failure is no limit: it must not fail the snapshot.
 */
async function readRecordedCodexLimit(
  config: Pick<TeamConfig, "name" | "instance_id">,
  cwd: string,
  worker: WorkerInfo,
): Promise<CodexUsageLimit | null> {
  const recorded = await readWorkerConversation(config.name, worker.name, cwd);
  if (!recorded || recorded.launch_attempt_id !== worker.launch_attempt_id) return null;
  return readCodexWorkerLimit(config, worker, cwd, Date.now());
}

/**
 * Take a single monitor snapshot of team state.
 * Caller drives the loop (e.g., runtime-cli poll interval or event trigger).
 */
export async function monitorTeamV2(
  teamName: string,
  cwd: string,
  expectedInstanceId?: TeamInstanceId,
): Promise<TeamSnapshotV2 | null> {
  const monitorStartMs = performance.now();
  const sanitized = sanitizeTeamName(teamName);
  const config = await readTeamConfig(sanitized, cwd);
  if (!config) return null;
  if (!config.instance_id) {
    if (expectedInstanceId !== undefined)
      throw new Error("team_instance_authority_missing");
    return null;
  }
  if (
    expectedInstanceId !== undefined &&
    config.instance_id.toLowerCase() !== expectedInstanceId.toLowerCase()
  ) {
    throw new Error("team_instance_mismatch");
  }
  const monitorInstance = createTeamInstanceBinding({
    teamName: sanitized,
    cwd,
    instanceId: expectedInstanceId ?? config.instance_id,
  });

  // The leader's SSH agent link serves the workers too: a dead link is repointed to the live agent of the leader's session.
  const leaderAgentPath = stableAgentPath(process.env);
  if (leaderAgentPath !== null) {
    await refreshTeamAgentLink(config, { ...process.env, SSH_AUTH_SOCK: leaderAgentPath });
  }

  // AC-7: Convert CLI-worker verdict files into task transitions before counting.
  // Runs best-effort so monitor cycles never fail because of verdict handling.
  try {
    await processCliWorkerVerdicts(sanitized, cwd, monitorInstance.instance_id);
  } catch (err) {
    if (isTeamInstanceBoundaryError(err)) throw err;
    process.stderr.write(
      `[team/runtime-v2] processCliWorkerVerdicts failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const previousSnapshot = await teamReadMonitorSnapshot(sanitized, cwd);

  // Load all tasks
  const listTasksStartMs = performance.now();
  const allTasks = await teamListTasks(sanitized, cwd);
  const listTasksMs = performance.now() - listTasksStartMs;

  const taskById = new Map(allTasks.map((task) => [task.id, task] as const));
  const inProgressByOwner = new Map<string, TeamTask[]>();
  for (const task of allTasks) {
    if (task.status !== "in_progress" || !task.owner) continue;
    const existing = inProgressByOwner.get(task.owner) || [];
    existing.push(task);
    inProgressByOwner.set(task.owner, existing);
  }

  // Scan workers
  const workers: TeamSnapshotV2["workers"] = [];
  const deadWorkers: string[] = [];
  const nonReportingWorkers: string[] = [];
  const recommendations: string[] = [];
  const workerActivityByName: NonNullable<TeamMonitorSnapshotState["workerActivityByName"]> = {};
  const workerTurnCountByName: Record<string, number> = {};
  const workerTurnBaselineByName: Record<string, { task_id: string; turn_count: number }> = {};

  const workerScanStartMs = performance.now();
  const workerSignals = await Promise.all(
    config.workers.map(async (worker) => {
      const ownership = configuredPaneOwnership(config, worker);
      const liveness = ownership
        ? await getOwnedWorkerLiveness(ownership)
        : "unknown";
      const providerLiveness = await getWorkerProviderLiveness(
        sanitized,
        cwd,
        config.instance_id,
        worker,
      );
      const paneAlive = liveness === "alive";
      // A dead provider has no conversation left to find.
      if (providerLiveness !== "dead") startCodexConversationLookup(cwd, sanitized, worker);
      const [status, heartbeat, paneCapture, providerRecord, providerFailure, remoteLink] = await Promise.all([
        readWorkerStatus(sanitized, worker.name, cwd).then(stringFieldsOrUnknownStatus),
        readWorkerHeartbeat(sanitized, worker.name, cwd),
        paneAlive && ownership
          ? captureOwnedTeamPane(ownership)
          : Promise.resolve(""),
        readProviderState(sanitized, worker.name, cwd, worker.launch_attempt_id),
        readWorkerProviderError(sanitized, cwd, worker),
        readRemoteLink(sanitized, worker.name, cwd).then((link) => linkOfCurrentAttempt(link, worker)),
      ]);
      // A Codex worker stopped at its limit records nothing; its rollout does. Read it only where a busy pane cannot mean the work resumed.
      const providerName = worker.launch_descriptor?.provider ?? worker.worker_cli;
      const codexLimit =
        providerName === "codex" &&
        worker.launch_descriptor?.transport !== "acp" &&
        !providerFailure &&
        inProgressByOwner.has(worker.name) &&
        (!observePane(paneCapture, providerName).busy || providerLiveness === "dead")
          ? await readRecordedCodexLimit(config, cwd, worker).catch(() => null)
          : null;
      return {
        worker,
        alive: paneAlive,
        liveness,
        providerLiveness,
        status,
        heartbeat,
        paneCapture,
        providerRecord,
        providerFailure,
        remoteLink,
        codexLimit,
      };
    }),
  );
  const workerScanMs = performance.now() - workerScanStartMs;

  for (const {
    worker: w,
    alive,
    liveness,
    providerLiveness,
    status,
    heartbeat,
    paneCapture,
    providerRecord,
    providerFailure,
    remoteLink,
    codexLimit,
  } of workerSignals) {
    const currentTask = status.current_task_id
      ? (taskById.get(status.current_task_id) ?? null)
      : null;
    const outstandingTask =
      currentTask ?? findOutstandingWorkerTask(w, taskById, inProgressByOwner);
    const expectedTaskId =
      status.current_task_id ??
      outstandingTask?.id ??
      w.assigned_tasks[0] ??
      "";
    // A status that cannot be read for one poll is not a transition out of working.
    const statusUnread = status.state === "unknown" && status.updated_at === "";
    // The tracked task is status.current_task_id; without it, the task inferred for the worker.
    // While the status cannot be read, it stays the task of the saved baseline as long as that task is open.
    const previousBaseline = previousSnapshot?.workerTurnBaselineByName?.[w.name];
    const trackedTask = statusUnread
      ? (previousBaseline ? taskById.get(previousBaseline.task_id) ?? null : null)
      : status.current_task_id
        ? currentTask
        : findOutstandingWorkerTask(w, taskById, inProgressByOwner);
    const trackedTaskId =
      (status.state === "working" || statusUnread) &&
      trackedTask !== null &&
      (trackedTask.status === "pending" || trackedTask.status === "in_progress")
        ? trackedTask.id
        : null;
    const turnCount = heartbeat?.turn_count;
    const turnProgress = computeTurnProgress({
      trackedTaskId,
      turnCount: typeof turnCount === "number" && Number.isFinite(turnCount) ? turnCount : undefined,
      previousTurnCount: previousSnapshot?.workerTurnCountByName[w.name],
      previousBaseline,
    });
    if (turnProgress.turnCount !== undefined) {
      workerTurnCountByName[w.name] = turnProgress.turnCount;
    }
    if (turnProgress.baseline) {
      workerTurnBaselineByName[w.name] = turnProgress.baseline;
    }
    const turnsWithoutProgress = turnProgress.turnsWithoutProgress;

    // A sleeping team, or a parked worker, has no provider running on purpose: a dead provider there is not a dead worker to reassign.
    const stoppedOnPurpose = sleepStopsWorkers(config) || w.parked !== undefined;
    const entry: TeamSnapshotV2["workers"][number] = {
      name: w.name,
      alive,
      ...(stoppedOnPurpose ? { stoppedOnPurpose: true as const } : {}),
      liveness,
      providerLiveness,
      status,
      heartbeat,
      assignedTasks: w.assigned_tasks,
      working_dir: w.working_dir,
      worktree_repo_root: w.worktree_repo_root,
      worktree_path: w.worktree_path,
      worktree_branch: w.worktree_branch,
      worktree_detached: w.worktree_detached,
      worktree_created: w.worktree_created,
      team_state_root: w.team_state_root,
      turnsWithoutProgress,
    };
    workers.push(entry);

    if (providerLiveness === "dead" && !stoppedOnPurpose) {
      deadWorkers.push(w.name);
      const deadWorkerTasks = inProgressByOwner.get(w.name) || [];
      for (const t of deadWorkerTasks) {
        recommendations.push(`Reassign task-${t.id} from dead ${w.name}`);
      }
    }

    // A dead provider leaves its shell prompt behind; that is not an idle worker.
    // A worker stopped at a trust dialog is not working either, and nothing
    // nudges it. A busy pane is not reported, whatever else is on screen.
    const paneSignals = observePane(
      paneCapture,
      w.launch_descriptor?.provider ?? w.worker_cli,
    );
    // A busy pane means the work has resumed, so the recorded error no longer describes the worker.
    if (providerFailure && !paneSignals.busy) entry.providerFailure = providerFailure;
    else if (codexLimit?.limited && codexLimit.at !== undefined && (!paneSignals.busy || providerLiveness === "dead")) {
      entry.providerFailure = {
        error: "rate_limit",
        at: codexLimit.at,
        launch_attempt_id: w.launch_attempt_id ?? null,
        resetsAt: codexLimit.resetsAt ?? null,
      };
    }
    const paneState = classifyPane(paneSignals);
    const paneWaitsAtTrust = paneState.kind === "trust" && !paneSignals.busy;
    // The provider's own state decides over the screen for a worker that is alive and not dead.
    const providerState =
      alive && providerLiveness !== "dead"
        ? reconcileWithPane(
            providerRecord,
            {
              busy: paneSignals.busy,
              idle: paneState.kind === "idle",
              choiceOpen: paneHasChoiceDialog(
                paneCapture,
                w.launch_descriptor?.provider ?? w.worker_cli,
              ),
            },
            Date.now(),
          )
        : null;
    if (providerState) entry.providerState = providerState;
    if (remoteLink) entry.remoteLink = remoteLink;
    const paneSuggestsIdle = providerState
      ? providerState.state === "idle" && !paneSignals.busy
      : alive &&
        providerLiveness !== "dead" &&
        (paneState.kind === "idle" || paneWaitsAtTrust);
    // A worker whose remote link is reconnecting keeps working on its host; its silence here is the link, not a stall.
    const idleStallSignal = paneSuggestsIdle && remoteLink?.state !== "reconnecting";
    // A provider that waits for an answer, or whose last turn failed, gets its own recommendation.
    const providerReasonSuffix = providerState?.reason
      ? ` (${providerState.reason})`
      : "";
    if (providerState?.state === "waiting") {
      recommendations.push(
        `Investigate ${w.name}: ${providerState.provider} is waiting for an answer${providerReasonSuffix}; open its pane`,
      );
    }
    // A worker stopped by its input or a signal did not fail a turn, and a finished task needs no investigation.
    const expectedWorkerTask = expectedTaskId === "" ? undefined : taskById.get(expectedTaskId);
    const expectedWorkerTaskOpen =
      expectedWorkerTask?.status === "pending" || expectedWorkerTask?.status === "in_progress";
    if (
      providerState?.state === "failed" &&
      providerState.reason !== "worker_stopped" &&
      !stoppedOnPurpose &&
      expectedWorkerTaskOpen
    ) {
      recommendations.push(
        `Investigate ${w.name}: the last ${providerState.provider} turn failed${providerReasonSuffix}`,
      );
    }
    // cursor-agent prints its workspace trust notice and exits; there is nothing to answer.
    const paneWaitsAt = !paneWaitsAtTrust
      ? "idle at prompt"
      : paneState.trust === "cursor_workspace_trust"
        ? "stopped at the Cursor workspace trust notice"
        : "waiting at a trust dialog";
    // Pane activity: the digest covers what the pane shows and what the worker reports.
    // The heartbeat time is left out: a periodic heartbeat without new turns is not activity.
    // An unchanged digest keeps its first-seen time across cycles. A failed read (empty capture)
    // carries the previous entry forward and sets no paneState or unchangedSince.
    const previousActivity = previousSnapshot?.workerActivityByName?.[w.name];
    if (paneCapture !== "") {
      entry.paneState = paneSignals.busy ? "busy" : paneState.kind;
      const activityText = paneActivityText(
        paneCapture,
        w.launch_descriptor?.provider ?? w.worker_cli,
      );
      // A status that cannot be read for one poll is not activity: the last one read stays in the digest.
      const reportedStatus = statusUnread
        ? previousActivity?.status
        : JSON.stringify([status.state, status.updated_at]);
      const digest = createHash("sha256")
        .update(
          JSON.stringify([
            w.launch_attempt_id ?? "",
            activityText,
            reportedStatus ?? "",
            // The kept count: a heartbeat that cannot be read for one poll is not activity.
            turnProgress.turnCount ?? 0,
          ]),
        )
        .digest("hex");
      const changedAt =
        previousActivity?.digest === digest
          ? previousActivity.changed_at
          : new Date().toISOString();
      // Observed only when the digest moved between two reads while the reported status did not: a status write is not
      // a pane change. An unchanged digest carries the mark of the earlier entry. The first read stays unobserved, and so
      // does a read whose status differs from the earlier entry's. An entry saved without a status counts as no status.
      const statusChanged = previousActivity?.status !== reportedStatus;
      const observed =
        previousActivity !== undefined &&
        (previousActivity.digest === digest
          ? previousActivity.observed === true
          : !statusChanged);
      workerActivityByName[w.name] = {
        digest,
        changed_at: changedAt,
        observed,
        ...(reportedStatus !== undefined ? { status: reportedStatus } : {}),
      };
      entry.unchangedSince = changedAt;
      entry.unchangedObserved = observed;
    } else if (previousActivity) {
      workerActivityByName[w.name] = previousActivity;
    }
    const statusFresh = isFreshTimestamp(status.updated_at);
    const heartbeatFresh = isFreshTimestamp(heartbeat?.last_turn_at);
    const hasWorkStartEvidence =
      expectedTaskId !== "" && hasWorkerStatusProgress(status, expectedTaskId);
    const missingDependencyIds = outstandingTask
      ? getMissingDependencyIds(outstandingTask, taskById)
      : [];

    let stallReason: WorkerStallReason | null = null;
    if (idleStallSignal && missingDependencyIds.length > 0) {
      stallReason = "missing_dependency";
    } else if (
      idleStallSignal &&
      expectedTaskId !== "" &&
      !hasWorkStartEvidence
    ) {
      stallReason = "no_work_start_evidence";
    } else if (
      idleStallSignal &&
      expectedTaskId !== "" &&
      (!statusFresh || !heartbeatFresh)
    ) {
      stallReason = "stale_or_missing_worker_reports";
    } else if (idleStallSignal && turnsWithoutProgress > 5) {
      stallReason = "no_meaningful_turn_progress";
    }

    if (stallReason) {
      let stallDetail: string;
      if (stallReason === "missing_dependency") {
        stallDetail = `task-${outstandingTask?.id ?? expectedTaskId} is blocked by missing task ids [${missingDependencyIds.join(", ")}]; pane is ${paneWaitsAt}`;
      } else if (stallReason === "no_work_start_evidence") {
        stallDetail = `assigned work but no work-start evidence; pane is ${paneWaitsAt}`;
      } else if (stallReason === "stale_or_missing_worker_reports") {
        stallDetail = `pane is ${paneWaitsAtTrust ? paneWaitsAt : "idle"} while status/heartbeat are stale or missing`;
      } else {
        stallDetail = `no meaningful turn progress and pane is ${paneWaitsAt}`;
      }
      nonReportingWorkers.push(w.name);
      entry.stallReason = stallReason;
      entry.stallDetail = stallDetail;
      recommendations.push(`Investigate ${w.name}: ${stallDetail}`);
    }
  }

  // Count tasks
  const taskCounts = {
    total: allTasks.length,
    pending: allTasks.filter((t) => t.status === "pending").length,
    blocked: allTasks.filter((t) => t.status === "blocked").length,
    in_progress: allTasks.filter((t) => t.status === "in_progress").length,
    completed: allTasks.filter((t) => t.status === "completed").length,
    failed: allTasks.filter((t) => t.status === "failed").length,
  };

  const allTasksTerminal =
    taskCounts.pending === 0 &&
    taskCounts.blocked === 0 &&
    taskCounts.in_progress === 0;

  for (const task of allTasks) {
    const missingDependencyIds = getMissingDependencyIds(task, taskById);
    if (missingDependencyIds.length === 0) {
      continue;
    }

    recommendations.push(
      `Investigate task-${task.id}: depends on missing task ids [${missingDependencyIds.join(", ")}]`,
    );
  }

  // Infer phase from task distribution. Task metadata reaches inferPhase only
  // under the strict-failures switch once every task is terminal.
  const strictFailures = process.env.OMC_TEAM_PHASE_STRICT_FAILURES === "1";
  const phase = inferPhase(
    allTasks.map((t) => ({
      status: t.status,
      metadata:
        strictFailures && allTasksTerminal
          ? toPhaseableTaskMetadata(t.metadata)
          : undefined,
    })),
  );

  const updatedAt = new Date().toISOString();
  const totalMs = performance.now() - monitorStartMs;
  await withTeamInstanceLifecycleLock(
    monitorInstance.cwd,
    monitorInstance.team_name,
    async () => {
      // Revalidate the originally observed incarnation immediately before all
      // monitor mutations. A cycle that scanned A must never emit/write into B.
      await assertTeamInstanceUnderLock(monitorInstance);
      await emitMonitorDerivedEvents(
        sanitized,
        allTasks,
        workers.map((w) => ({
          name: w.name,
          alive: w.alive,
          liveness: w.liveness,
          status: w.status,
        })),
        previousSnapshot,
        cwd,
      );

      await assertTeamInstanceUnderLock(monitorInstance);
      await teamWriteMonitorSnapshot(
        sanitized,
        {
          taskStatusById: Object.fromEntries(
            allTasks.map((t) => [t.id, t.status]),
          ),
          workerAliveByName: Object.fromEntries(
            workers.map((w) => [w.name, w.alive]),
          ),
          workerLivenessByName: Object.fromEntries(
            workers.map((w) => [w.name, w.liveness]),
          ),
          workerStateByName: Object.fromEntries(
            workers.map((w) => [w.name, w.status.state]),
          ),
          workerTurnCountByName,
          workerTaskIdByName: Object.fromEntries(
            workers.map((w) => [w.name, w.status.current_task_id ?? ""]),
          ),
          workerTurnBaselineByName,
          workerActivityByName,
          mailboxNotifiedByMessageId:
            previousSnapshot?.mailboxNotifiedByMessageId ?? {},
          completedEventTaskIds: previousSnapshot?.completedEventTaskIds ?? {},
          monitorTimings: {
            list_tasks_ms: Number(listTasksMs.toFixed(2)),
            worker_scan_ms: Number(workerScanMs.toFixed(2)),
            mailbox_delivery_ms: 0,
            total_ms: Number(totalMs.toFixed(2)),
            updated_at: updatedAt,
          },
        },
        cwd,
      );
    },
  );

  return {
    teamName: sanitized,
    phase,
    workers,
    tasks: {
      ...taskCounts,
      items: allTasks,
    },
    allTasksTerminal,
    deadWorkers,
    nonReportingWorkers,
    recommendations,
    performance: {
      list_tasks_ms: Number(listTasksMs.toFixed(2)),
      worker_scan_ms: Number(workerScanMs.toFixed(2)),
      total_ms: Number(totalMs.toFixed(2)),
      updated_at: updatedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// cleanupStaleReservations — remove reservations owned by dead processes
// ---------------------------------------------------------------------------

/**
 * Best-effort cleanup of stale (pending) team reservations owned by dead
 * processes. Acquires the lifecycle lock to ensure race-safe removal.
 * A dead owner's reservation is released only when its state root is missing
 * or empty. A non-empty root keeps its reservation by design: the reservation
 * is then the only instance authority for that team's state. Recover such a
 * team by shutting it down with its original instance id.
 */
export async function cleanupStaleReservations(
  teamName: string,
  cwd: string,
): Promise<void> {
  const sanitized = sanitizeTeamName(teamName);
  const logReleaseRefused = createSwallowedErrorLogger(
    "team.runtime-v2.cleanupStaleReservations release refused",
  );
  try {
    await withTeamInstanceLifecycleLock(
      cwd,
      sanitized,
      async () => {
        const workspaceHash = teamWorkspaceHash(cwd, sanitized);
        const reservationPath = canonicalTeamStatePath(
          cwd,
          TeamPaths.teamInstanceReservation(workspaceHash, sanitized),
        );

        if (!existsSync(reservationPath)) return;

        const contentStr = await readFile(reservationPath, "utf-8");
        const reservation = JSON.parse(contentStr) as unknown;

        // Validate basic shape
        if (
          !(
            reservation &&
            typeof reservation === "object" &&
            !Array.isArray(reservation) &&
            "owner" in reservation &&
            typeof (reservation as Record<string, unknown>).owner === "object"
          )
        ) {
          return; // Malformed, leave alone
        }

        const owner = (reservation as Record<string, unknown>).owner as unknown;
        if (
          !(
            owner &&
            typeof owner === "object" &&
            !Array.isArray(owner) &&
            "pid" in owner &&
            "process_started_at" in owner
          )
        ) {
          return; // Malformed owner, leave alone
        }

        // Only a pending reservation can be stale. An active reservation is the
        // running team's instance authority: its owner is the `team start` CLI,
        // which exits once the team is up, and shutdown itself releases it.
        if ((reservation as Record<string, unknown>).phase !== "pending")
          return;

        // Check if the process is dead
        const ownerRecord = owner as Pick<
          OwnerEpochRecord,
          "pid" | "process_started_at"
        >;
        if (isProcessIdentityDead(ownerRecord)) {
          // Owner process is dead. Release through the failed-startup path:
          // it removes an empty state root and refuses a non-empty one, so
          // live team state keeps its instance authority.
          try {
            await releaseFailedStartupReservationUnderLock(
              reservation as TeamInstanceReservation,
            );
          } catch (error) {
            // Refused (for example a non-empty state root): the reservation stays.
            logReleaseRefused(error);
          }
        }
      },
      5_000,
    );
  } catch {
    // Best-effort; silently proceed on any error
  }
}

// ---------------------------------------------------------------------------
// shutdownTeam — graceful shutdown with gate, ack, force kill
// ---------------------------------------------------------------------------

/**
 * Graceful team shutdown:
 * 1. Shutdown gate check (unless force)
 * 2. Send shutdown request to all workers via inbox
 * 3. Wait for ack or timeout
 * 4. Force kill remaining tmux panes
 * 5. Clean up state
 */
async function shutdownTeamState(
  teamName: string,
  cwd: string,
  options: ShutdownOptionsV2 = {},
): Promise<ShutdownTeamV2Result> {
  const logEventFailure = createSwallowedErrorLogger(
    "team.runtime-v2.shutdownTeamV2 appendTeamEvent failed",
  );
  const force = options.force === true;
  const ralph = options.ralph === true;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sanitized = sanitizeTeamName(teamName);
  if (options.instanceId !== undefined) {
    const originalInstance = createTeamInstanceBinding({
      teamName: sanitized,
      cwd,
      instanceId: options.instanceId,
    });
    let retried: Awaited<ReturnType<typeof retryTeamInstanceDisposal>> | null = null;
    try {
      // A retained receipt authorizes only this original transaction, even
      // when a replacement now occupies the canonical team name.
      retried = await retryTeamInstanceDisposal(
        originalInstance,
        TEAM_INSTANCE_FINAL_DISPOSAL_AUTHORIZATION,
      );
    } catch (error) {
      if (
        !(
          error instanceof TeamInstanceError &&
          error.code === "team_instance_authority_missing"
        )
      ) {
        return {
          outcome: "failed",
          reason: "state_cleanup_failed",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (retried) {
      // A completed receipt is no shutdown in progress: it must not close a team that a replacement now holds, or release its reservation.
      if (retried.outcome === "already_cleaned" && options.onlyIfShuttingDown) {
        throw new Error("shutdown_not_in_progress");
      }
      return { outcome: "cleaned" };
    }
  }
  const assertShutdownGate = async (
    currentConfig: TeamConfig,
  ): Promise<void> => {
    if (force) return;
    const allTasks = await teamListTasks(sanitized, cwd);
    const governance = getConfigGovernance(currentConfig);
    const gate: ShutdownGateCounts = {
      total: allTasks.length,
      pending: allTasks.filter((t) => t.status === "pending").length,
      blocked: allTasks.filter((t) => t.status === "blocked").length,
      in_progress: allTasks.filter((t) => t.status === "in_progress").length,
      completed: allTasks.filter((t) => t.status === "completed").length,
      failed: allTasks.filter((t) => t.status === "failed").length,
      allowed: false,
    };
    gate.allowed =
      gate.pending === 0 &&
      gate.blocked === 0 &&
      gate.in_progress === 0 &&
      gate.failed === 0;

    await appendTeamEvent(
      sanitized,
      {
        type: "shutdown_gate",
        worker: "leader-fixed",
        reason: `allowed=${gate.allowed} total=${gate.total} pending=${gate.pending} blocked=${gate.blocked} in_progress=${gate.in_progress} completed=${gate.completed} failed=${gate.failed}${ralph ? " policy=ralph" : ""}`,
      },
      cwd,
    ).catch(logEventFailure);

    if (gate.allowed) return;
    const hasActiveWork =
      gate.pending > 0 || gate.blocked > 0 || gate.in_progress > 0;
    if (!governance.cleanup_requires_all_workers_inactive) {
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `cleanup_override_bypassed:pending=${gate.pending},blocked=${gate.blocked},in_progress=${gate.in_progress},failed=${gate.failed}`,
        },
        cwd,
      ).catch(logEventFailure);
      return;
    }
    if (ralph && !hasActiveWork) {
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `gate_bypassed:pending=${gate.pending},blocked=${gate.blocked},in_progress=${gate.in_progress},failed=${gate.failed}`,
        },
        cwd,
      ).catch(logEventFailure);
      return;
    }
    throw new Error(
      `shutdown_gate_blocked:pending=${gate.pending},blocked=${gate.blocked},in_progress=${gate.in_progress},failed=${gate.failed}`,
    );
  };
  let ownedShutdownNonce: string | null = null;
  // The scale-down fence the shutdown took off the config, kept so a rollback restores it.
  let detachedScaleDown: NonNullable<TeamConfig["active_scale_down"]> | undefined;
  let instance!: TeamInstanceBinding;
  let config: TeamConfig | null = await withTeamInstanceLifecycleLock(
    cwd,
    sanitized,
    async () => {
      const observed = await readTeamConfig(sanitized, cwd);
      if (
        observed &&
        options.instanceId !== undefined &&
        (!observed.instance_id ||
          observed.instance_id.toLowerCase() !==
            options.instanceId.toLowerCase())
      ) {
        throw new Error(
          observed.instance_id
            ? "team_instance_mismatch"
            : "team_instance_authority_missing",
        );
      }
      const current = await migrateTeamConfigRevision(sanitized, cwd);
      if (!current) return null;
      if (!current.config.instance_id)
        throw new Error("team_instance_authority_missing");
      if (
        options.instanceId !== undefined &&
        current.config.instance_id.toLowerCase() !==
          options.instanceId.toLowerCase()
      ) {
        throw new Error("team_instance_mismatch");
      }
      const boundInstance = createTeamInstanceBinding({
        teamName: sanitized,
        cwd,
        instanceId: current.config.instance_id,
      });
      instance = boundInstance;
      await assertTeamInstanceUnderLock(boundInstance);
      if (options.onlyIfShuttingDown && current.config.lifecycle_state !== "shutting_down")
        throw new Error("shutdown_not_in_progress");
      if (
        !current.config.tmux_session ||
        (!current.config.tmux_session.startsWith("cmux:") &&
          !isHerdrSessionTarget(current.config.tmux_session) &&
          !isValidTmuxServerIdentity(current.config.tmux_server_identity))
      ) {
        throw new Error("tmux_server_identity_missing");
      }
      if (current.config.active_recovery)
        throw new Error(
          `shutdown_blocked:active_recovery:${current.config.active_recovery.recovery_id}`,
        );
      // A failed release is a record of work that stopped: it does not block the shutdown, and its fence leaves the config with the
      // shutdown (see the save below). A draining, reserved or effects attempt of a live owner still blocks; one whose owner is dead
      // is checked with the same process check for both scale directions and does not block.
      const scaleDown = current.config.active_scale_down;
      if (
        scaleDown &&
        scaleDown.phase !== "failed" &&
        !isProcessIdentityDead(scaleDown)
      )
        throw new Error(
          `shutdown_blocked:active_scale_down:${scaleDown.operation_id}`,
        );
      const blockingScaleUp = blockingScaleUpFence(current.config);
      if (blockingScaleUp) {
        throw new Error(
          `shutdown_blocked:active_scale_up:${blockingScaleUp.operation_id}`,
        );
      }
      if (teamSleepBlocksShutdown(current.config))
        throw new Error("shutdown_blocked:team_sleep");
      if (current.config.lifecycle_state === "shutting_down") {
        const attempt = current.config.shutdown_attempt;
        if (
          !attempt ||
          !Number.isInteger(attempt.pid) ||
          attempt.pid <= 0 ||
          !attempt.process_started_at
        ) {
          throw new Error("shutdown_fence_unowned");
        }
        const attemptInstanceId = attempt.instance_id;
        if (attemptInstanceId !== boundInstance.instance_id) {
          throw new Error("shutdown_fence_unowned");
        }
        // Verify all-dead-expiry provenance: the nonce must encode the
        // deadline, and the state_revision must match the config (proving
        // the shutdown_attempt was written atomically with lifecycle_state).
        const isAllDeadExpiry =
          attempt.nonce.startsWith("all-dead-expiry:") &&
          attempt.state_revision === current.config.state_revision;
        const ownerIsDead = isProcessIdentityDead({
          pid: attempt.pid,
          process_started_at: attempt.process_started_at,
        });
        // Allow the exact same owner to adopt/resume their own all-dead-expiry
        // attempt (same pid + start identity). This handles the case where the
        // expiry and shutdown run in the same process. Also allow adoption when
        // the owner is dead. Reject all other live owners.
        const isSameOwner =
          attempt.pid === process.pid &&
          attempt.process_started_at === currentProcessStartIdentity();
        if (!ownerIsDead && !isAllDeadExpiry) {
          throw new Error("shutdown_in_progress");
        }
        if (isAllDeadExpiry && !ownerIsDead && !isSameOwner) {
          throw new Error("shutdown_in_progress");
        }
      } else if (current.config.lifecycle_state !== "stopped") {
        await assertShutdownGate(current.config);
      }
      const processStartedAt = currentProcessStartIdentity();
      if (!processStartedAt)
        throw new Error("process_start_identity_unavailable");
      ownedShutdownNonce = randomUUID();
      const nextRevision = current.stateRevision + 1;
      const next = {
        ...current.config,
        lifecycle_state: "shutting_down" as const,
        state_revision: nextRevision,
        shutdown_attempt: {
          nonce: ownedShutdownNonce,
          pid: process.pid,
          process_started_at: processStartedAt,
          state_revision: nextRevision,
          created_at: new Date().toISOString(),
          instance_id: boundInstance.instance_id,
        },
        // Clearing all_dead_recovery when adopting into a real shutdown attempt.
        all_dead_recovery: undefined,
        // The scale-down fence leaves the config with the shutdown; a rejected shutdown puts it back (rollbackRejectedShutdownFence).
        active_scale_down: undefined,
      };
      if (
        !(await saveTeamConfigAtRevision(
          next,
          current.stateRevision,
          cwd,
          undefined,
          {
            ...(current.config.shutdown_attempt
              ? { reclaim: { shutdown_attempt: true as const } }
              : {}),
            release: {
              ...(current.config.all_dead_recovery
                ? { all_dead_recovery: true as const }
                : {}),
              ...(scaleDown ? { active_scale_down: true as const } : {}),
            },
          },
        ))
      )
        throw new Error("stale_state_revision");
      detachedScaleDown = scaleDown;
      return next;
    },
  );
  const revalidateShutdownFence = async (): Promise<TeamConfig> =>
    withTeamInstanceLifecycleLock(cwd, sanitized, async () => {
      const current = await readRevisionedTeamConfig(sanitized, cwd);
      const attempt = current?.config.shutdown_attempt;
      const attemptInstanceId = attempt?.instance_id;
      if (
        !ownedShutdownNonce ||
        !current ||
        current.config.lifecycle_state !== "shutting_down" ||
        current.config.active_recovery ||
        blockingScaleUpFence(current.config) ||
        (current && teamSleepBlocksShutdown(current.config)) ||
        !attempt ||
        attempt.nonce !== ownedShutdownNonce ||
        attempt.pid !== process.pid ||
        attempt.process_started_at !== currentProcessStartIdentity() ||
        !instance ||
        attemptInstanceId !== instance.instance_id
      ) {
        throw new Error(
          current?.config.active_recovery
            ? `shutdown_blocked:active_recovery:${current.config.active_recovery.recovery_id}`
            : current && teamSleepBlocksShutdown(current.config)
              ? "shutdown_blocked:team_sleep"
              : "shutdown_fence_lost",
        );
      }
      return current.config;
    });
  const commitStoppedFenceUnderLock = async (): Promise<void> => {
    const current = await readRevisionedTeamConfig(sanitized, cwd);
    const attempt = current?.config.shutdown_attempt;
    const attemptInstanceId = attempt?.instance_id;
    if (
      !ownedShutdownNonce ||
      !current ||
      current.config.lifecycle_state !== "shutting_down" ||
      current.config.active_recovery ||
      blockingScaleUpFence(current.config) ||
      (current && teamSleepBlocksShutdown(current.config)) ||
      !attempt ||
      attempt.nonce !== ownedShutdownNonce ||
      attempt.pid !== process.pid ||
      attempt.process_started_at !== currentProcessStartIdentity() ||
      !instance ||
      attemptInstanceId !== instance.instance_id
    ) {
      throw new Error(
        current?.config.active_recovery
          ? `shutdown_blocked:active_recovery:${current.config.active_recovery.recovery_id}`
          : current && teamSleepBlocksShutdown(current.config)
            ? "shutdown_blocked:team_sleep"
            : "shutdown_fence_lost",
      );
    }
    const stopped = {
      ...current.config,
      lifecycle_state: "stopped" as const,
      shutdown_attempt: undefined,
      state_revision: current.stateRevision + 1,
    };
    if (
      !(await saveTeamConfigAtRevision(
        stopped,
        current.stateRevision,
        cwd,
        undefined,
        {
          release: { shutdown_attempt: true },
        },
      ))
    )
      throw new Error("stale_state_revision");
  };
  const rollbackRejectedShutdownFence = async (
    expected: TeamConfig,
  ): Promise<boolean> =>
    withTeamInstanceLifecycleLock(cwd, sanitized, async () => {
      const current = await readRevisionedTeamConfig(sanitized, cwd);
      const attemptInstanceId = current?.config.shutdown_attempt?.instance_id;
      if (
        !ownedShutdownNonce ||
        !current ||
        current.config.lifecycle_state !== "shutting_down" ||
        current.config.active_recovery ||
        blockingScaleUpFence(current.config) ||
        teamSleepBlocksShutdown(current.config) ||
        current.stateRevision !== expected.state_revision ||
        current.config.shutdown_attempt?.nonce !== ownedShutdownNonce ||
        !instance ||
        attemptInstanceId !== instance.instance_id
      )
        return false;
      const active = {
        ...current.config,
        lifecycle_state: "active" as const,
        shutdown_attempt: undefined,
        ...(detachedScaleDown
          ? {
              active_scale_down: {
                ...detachedScaleDown,
                state_revision: current.stateRevision + 1,
              },
            }
          : {}),
        state_revision: current.stateRevision + 1,
      };
      return saveTeamConfigAtRevision(
        active,
        current.stateRevision,
        cwd,
        undefined,
        {
          release: { shutdown_attempt: true },
        },
      );
    });
  const rollbackShutdownForRetry = async (): Promise<boolean> => {
    if (!config) return false;
    const rolled = await rollbackRejectedShutdownFence(config).catch(
      () => false,
    );
    if (rolled) {
      // Fence was rolled back to 'active'; update local config snapshot.
      // Do NOT call finalizeAutoMerge — the team is going back to active
      // and must preserve its orchestrator, cadence, and worker registrations
      // for retry.
      const refreshed = await readRevisionedTeamConfig(sanitized, cwd);
      if (refreshed) config = refreshed.config;
      return true;
    }
    // If rollback failed (e.g. CAS lost or fence superseded), leave the
    // fence as-is — the config remains in shutting_down and orchestration
    // cleanup via finalizeAutoMerge is appropriate.
    return false;
  };

  const finalizeAutoMerge = async (): Promise<void> => {
    // The cadence stops before the drain, so no commit starts while the drain flushes. A failed stop does not skip the drain.
    await stopTeamCadence(sanitized).catch((err: unknown) => {
      process.stderr.write(`[team/runtime-v2] commit cadence stop: ${err}\n`);
    });
    const orchestrator = getTeamOrchestrator(sanitized);
    if (orchestrator) {
      try {
        const drainResult = await orchestrator.drainAndStop();
        if (drainResult.unmerged.length > 0) {
          await appendTeamEvent(
            sanitized,
            {
              type: "team_leader_nudge",
              worker: "leader-fixed",
              reason: `auto_merge_drain_unmerged:${drainResult.unmerged.map((u) => `${u.workerName}:${u.reason}`).join(",")}`,
            },
            cwd,
          ).catch(logEventFailure);
        }
        for (const w of config?.workers ?? []) {
          try {
            await orchestrator.unregisterWorker(w.name);
          } catch (err) {
            process.stderr.write(
              `[team/runtime-v2] orchestrator.unregisterWorker(${w.name}) failed: ${err}\n`,
            );
          }
        }
      } catch (err) {
        process.stderr.write(
          `[team/runtime-v2] orchestrator drainAndStop: ${err}\n`,
        );
      } finally {
        unregisterTeamOrchestrator(sanitized);
      }
    }
    // Every exit of the shutdown asks a live service to flush: one that stops here must not keep merging.
    await flushAutoMergeServiceAtShutdown(sanitized, cwd, config);
  };

  if (!config) {
    // Receipt-only retry was attempted before reading the canonical name.
    // Missing config alone cannot establish provider termination or cleanup.
    // Worktree metadata and root AGENTS backups live under the scoped state
    // tree, so use non-mutating inspection and preserve state whenever any
    // recovery evidence exists.
    const cleanupSafety = inspectTeamWorktreeCleanupSafety(sanitized, cwd);
    if (
      cleanupSafety.hasEvidence ||
      existsSync(absPath(cwd, TeamPaths.root(sanitized)))
    ) {
      process.stderr.write(
        "[team/runtime-v2] preserving team state because config is missing and worktree cleanup evidence remains\n",
      );
      return {
        outcome: "preserved",
        reason: "config_missing_cleanup_evidence",
        workers: [],
      };
    }
    return {
      outcome: "preserved",
      reason: "config_missing_cleanup_evidence",
      workers: [],
    };
  }
  const shutdownInstance = instance;

  if (force) {
    await appendTeamEvent(
      sanitized,
      {
        type: "shutdown_gate_forced",
        worker: "leader-fixed",
        reason: "force_bypass",
      },
      cwd,
    ).catch(logEventFailure);
  }

  // Opt-in tree kill (OMC_TEAM_KILL_PANE_TREE): the process tree of each live worker pane is read here, before any request to exit goes out.
  // A worker that follows the request exits during the wait below, and a descendant that left its process group is then no longer below the
  // pane's root: a read taken after the wait does not find it. Whatever the way out of the wait (acknowledgements, a rejection under --force,
  // the timeout), the trees were read while the panes were live; nothing is signalled until the launch fence is held in step 4.
  const startConfig = config;
  // The trees of a worker read while its pane was live, the first before the requests to exit and the later ones while it is waited for
  // (a worker that has not exited yet may still start a descendant that leaves its process group), each one once.
  const earlyPaneTrees = new Map<string, { paneId: string; trees: PaneProcessTree[] }>();
  // workers whose tree was read but could not be written to disk: no request to exit goes out while one is listed (see below)
  const captureUnsaved: string[] = [];
  // the launch attempts a capture was written for: the capture of a worker that rejected the shutdown is removed again when it is rolled back
  // before any provider was terminated; the others stay until their attempt is retired (a worker that accepted may have exited)
  const capturedAttempts = new Map<string, WorkerLaunchAttempt>();
  const captureEarlyPaneTree = async (worker: (typeof startConfig.workers)[number]): Promise<void> => {
    try {
      const initialOwnership = configuredPaneOwnership(startConfig, worker);
      if (
        !worker.pane_id?.startsWith("%") ||
        !initialOwnership ||
        (await getOwnedWorkerLiveness(initialOwnership)) === "dead"
      )
        return;
      const ownership = await adoptWorkerPaneOwnership(
        workerPaneOwnershipInput(startConfig, worker.name, worker.pane_id),
      );
      if (!ownership.ok || !ownership.ownership.tmuxServerIdentity) return;
      const tree = await readWorkerPaneProcessTree(ownership.ownership);
      if (!tree) return;
      const known = earlyPaneTrees.get(worker.name);
      const held = known?.paneId === ownership.ownership.paneId ? known.trees : [];
      const isNew = uniquePaneTrees([...held, tree]).length !== held.length;
      // a tree held and on disk is nothing to do; one that could not be written is written again at the next read
      if (!isNew && !captureUnsaved.includes(worker.name)) return;
      const trees = isNew ? [...held, tree] : held;
      if (isNew) earlyPaneTrees.set(worker.name, { paneId: ownership.ownership.paneId, trees });
      // On disk before the request to exit goes out: a worker that follows it exits, and this is then the only copy of what it
      // had started, so a leader interrupted from here on must not lose it (the fence merges it into its own capture). A tree
      // that cannot be saved, for want of a launch attempt to save it with as much as for a failed write, counts as unsaved.
      const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
      const attempt =
        capturedAttempts.get(worker.name) ??
        (provider && worker.launch_attempt_id
          ? await loadWorkerLaunchAttempt({
              cwd,
              teamName: sanitized,
              instanceId: shutdownInstance.instance_id,
              workerName: worker.name,
              paneId: worker.pane_id,
              provider,
              attemptId: worker.launch_attempt_id,
              runtimeCliPath: resolveRuntimeCliPath(),
            })
          : null);
      if (attempt) capturedAttempts.set(worker.name, attempt);
      const saved =
        !!attempt &&
        (await addToWorkerLaunchFencedCapture(attempt, trees.map(serializePaneTree)).catch(() => false));
      const at = captureUnsaved.indexOf(worker.name);
      if (saved && at >= 0) captureUnsaved.splice(at, 1);
      else if (!saved && at < 0) captureUnsaved.push(worker.name);
    } catch {
      /* reading a tree must not hold up the shutdown: the read before the launch fence is still taken */
    }
  };
  if (paneTreeKillEnabled()) await Promise.all(startConfig.workers.map(captureEarlyPaneTree));
  const preserveForUnsavedCapture = async (): Promise<ShutdownTeamV2Result> => {
    // The tree of a worker that follows the request to exit is then in memory only: a leader interrupted after the worker exited would
    // retry with neither a live pane to read nor a persisted tree. The shutdown is preserved for a retry.
    process.stderr.write(
      `[team/runtime-v2] preserving panes/worktrees/state because the pane process tree could not be saved: ${captureUnsaved.join(", ")}\n`,
    );
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    return {
      outcome: "preserved",
      reason: "provider_cleanup_unverified",
      workers: [...captureUnsaved],
    };
  };
  if (captureUnsaved.length > 0 && paneTreeCaptureRequired()) return preserveForUnsavedCapture(); // nothing was requested yet
  // Not required by the switch: the trees stay in memory, and the shutdown goes on with them (they are written again at the next read).
  for (const name of captureUnsaved)
    console.warn(`[OMC] The process list of ${name} could not be saved; closing continues.`);

  // 2. Send shutdown request to each worker
  const shutdownRequestTimes = new Map<string, string>();
  for (const w of config.workers) {
    if (isStoppedParkedWorker(w)) continue;
    try {
      const requestedAt = new Date().toISOString();
      await writeShutdownRequest(sanitized, w.name, "leader-fixed", cwd);
      shutdownRequestTimes.set(w.name, requestedAt);
      // Write shutdown inbox
      const shutdownRoot = workerInstructionStateRoot(cwd, sanitized);
      // A read role cannot run Write, and Edit does not expand $OMC_TEAM_STATE_ROOT: it changes its ack at the absolute path, after a Read.
      const isReadOnlyAck = isReadOnlyTeamWorker(w.launch_descriptor?.provider ?? w.worker_cli ?? "", w.permission_role);
      const shutdownAckPath = isReadOnlyAck
        ? absPath(cwd, TeamPaths.shutdownAck(sanitized, w.name))
        : `${shutdownRoot}/workers/${w.name}/shutdown-ack.json`;
      const ackInstruction = isReadOnlyAck
        ? `Edit your ack file at ${shutdownAckPath} (read it first, then replace its content) with the ack below`
        : `Write your ack to: ${shutdownAckPath}`;
      const shutdownInbox = force
        ? `# Shutdown Request\n\nThe leader requests forced shutdown. Please wrap up if possible and acknowledge promptly.\n\n${ackInstruction}\nFormat:\n- Accept: {"status":"accept","reason":"ok","updated_at":"<iso>"}\n\nThis is a forced shutdown: a rejection does not veto termination. After acknowledging, exit your session; do not resume task work.\n`
        : `# Shutdown Request\n\nThe leader requests shutdown. Please wrap up if possible and respond with your shutdown decision.\n\n${ackInstruction}\nFormat:\n- Accept: {"status":"accept","reason":"ok","updated_at":"<iso>"}\n- Reject: {"status":"reject","reason":"still working","updated_at":"<iso>"}\n\nIf you accept, exit your session. If you reject, remain active for task work and mailbox instructions; do not exit because of this request.\n`;
      await writeWorkerInbox(sanitized, w.name, shutdownInbox, cwd);
    } catch (err) {
      process.stderr.write(
        `[team/runtime-v2] shutdown request failed for ${w.name}: ${err}\n`,
      );
    }
  }

  // 3. Wait for ack or timeout
  const deadline = Date.now() + timeoutMs;
  const rejected: Array<{ worker: string; reason: string }> = [];
  const ackedWorkers = new Set<string>();
  // A worker whose provider has already exited can never write an ack: a prompt-mode provider
  // (grok/gemini/antigravity `-p`) exits after its one turn, while the launch wrapper keeps the pane.
  const exitedWorkers = new Set<string>();
  // A stopped worker has no provider to answer for it: it is not waited for.
  for (const w of config.workers) if (isStoppedParkedWorker(w)) exitedWorkers.add(w.name);
  const waitAttempts = new Map<string, WorkerLaunchAttempt>();
  const providerExited = async (worker: (typeof startConfig.workers)[number]): Promise<boolean> => {
    const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
    if (!provider || !worker.pane_id || !worker.launch_attempt_id) return false;
    try {
      let attempt = waitAttempts.get(worker.name);
      if (!attempt) {
        // A failed load is not cached: the next poll reads the attempt again.
        const loaded = await loadWorkerLaunchAttempt({
          cwd,
          teamName: sanitized,
          instanceId: shutdownInstance.instance_id,
          workerName: worker.name,
          paneId: worker.pane_id,
          provider,
          attemptId: worker.launch_attempt_id,
          runtimeCliPath: resolveRuntimeCliPath(),
        });
        if (!loaded) return false;
        attempt = loaded;
        waitAttempts.set(worker.name, attempt);
      }
      if ((await observeWorkerLaunchProvider(attempt, deadline)) !== "dead") return false;
      // readShutdownAck answers null for a missing file and for a failed read alike. Only a proven
      // absence, checked after the provider is dead (so no ack can follow), stops the wait: a read error,
      // a partial write or a stale ack keeps waiting for the ack, as before.
      // The leader's placeholder for a read role is no ack, and a dead provider writes none after it. A partial or unreadable file keeps waiting.
      const ack = JSON.parse(await readFile(absPath(cwd, TeamPaths.shutdownAck(sanitized, worker.name)), "utf-8")) as { status?: unknown };
      return ack.status === "pending";
    } catch (error) {
      return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    }
  };

  // config is not reassigned while the workers are waited for (only revalidated after the wait).
  const waitConfig = config;
  // Reads the acks of the workers still waited for; answers the ones without an ack.
  const readPendingAcks = async (): Promise<typeof waitConfig.workers> => {
    const unanswered: typeof waitConfig.workers = [];
    for (const w of waitConfig.workers) {
      if (ackedWorkers.has(w.name) || exitedWorkers.has(w.name)) continue;
      const ack = await readShutdownAck(
        sanitized,
        w.name,
        cwd,
        shutdownRequestTimes.get(w.name),
      );
      if (!ack) {
        unanswered.push(w);
        continue;
      }
      ackedWorkers.add(w.name);
      await appendTeamEvent(
        sanitized,
        {
          type: "shutdown_ack",
          worker: w.name,
          reason:
            ack.status === "reject"
              ? `reject:${ack.reason || "no_reason"}`
              : "accept",
        },
        cwd,
      ).catch(logEventFailure);
      if (ack.status === "reject") {
        rejected.push({ worker: w.name, reason: ack.reason || "no_reason" });
      }
    }
    return unanswered;
  };
  const stopOnRejection = async (): Promise<void> => {
    if (rejected.length === 0 || force) return;
    const detail = rejected.map((r) => `${r.worker}:${r.reason}`).join(",");
    // no provider was terminated: what was saved for the cleanup that does not happen is removed, but only for the workers that said they
    // go on; a worker that accepted (or has not answered) may have exited since, and what it started is then recorded in its capture only
    for (const { worker } of rejected) {
      const attempt = capturedAttempts.get(worker);
      if (attempt) await discardWorkerLaunchFencedCapture(attempt).catch(() => undefined);
    }
    if (!(await rollbackRejectedShutdownFence(waitConfig))) {
      throw new Error(`shutdown_rejected_fence_lost:${detail}`);
    }
    throw new Error(`shutdown_rejected:${detail}`);
  };
  // Resolves null once the wait deadline passes, so a probe that does not stop at the deadline itself does not hold the wait past it.
  const untilDeadline = <T,>(work: Promise<T>): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    });
    return Promise.race([work, expired]).finally(() => clearTimeout(timer));
  };
  const allWorkersDone = (): boolean =>
    waitConfig.workers.every((w) => ackedWorkers.has(w.name) || exitedWorkers.has(w.name));

  while (Date.now() < deadline) {
    // A worker that is waited for keeps running until it exits: what it starts meanwhile is read here, while its pane is live.
    if (paneTreeKillEnabled()) await Promise.all(startConfig.workers.map(captureEarlyPaneTree));
    const unanswered = await readPendingAcks();
    await stopOnRejection();
    // Only workers without an ack are probed, all at once and only until the deadline, so a slow probe neither adds up per worker nor
    // holds the wait past its timeout.
    if (unanswered.length > 0) {
      const exits = await untilDeadline(Promise.all(unanswered.map(providerExited)));
      unanswered.forEach((w, index) => {
        if (exits?.[index]) exitedWorkers.add(w.name);
      });
    }
    if (allWorkersDone()) break;
    await new Promise((r) => setTimeout(r, Math.min(2_000, Math.max(0, deadline - Date.now()))));
  }
  // An ack written after the last read of the wait (while a probe or the poll interval ran) is read once more before any worker is
  // terminated: a rejection on disk by this final read stops a normal shutdown, even one written just past the deadline.
  if (timeoutMs > 0 && !allWorkersDone()) {
    await readPendingAcks();
    await stopOnRejection();
  }

  // A tree read while the workers were waited for that could not be written (and not at a later read either) is not a reason to stop: the
  // requests are out, and the trees are held here, signalled in step 4 and written with the fence, which stops before it terminates a
  // provider when it cannot write them and the switch requires it.
  config = await revalidateShutdownFence();
  // closeWorker reads this const, not `config`: a closure does not keep the narrowed type of a let. `config` is reassigned only by
  // rollbackShutdownForRetry, which runs after every worker is closed, so this is the config closeWorker would read.
  const closingConfig: TeamConfig = config;
  // 4. Force kill remaining tmux panes
  const recordedWorkerPaneIds = config.workers
    .map((w) => w.pane_id)
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  // The phase of an unfinished scale-up is read here, from the revalidated config, and not inside closeWorker.
  const scaleUpPhase = config.active_scale_up?.phase;
  // Each worker is closed on its own (closeWorker): an error in one does not stop the others. The outcomes are read in config.workers order
  // below, so the lists of workers that were not closed do not depend on which worker finished first.
  type WorkerCloseOutcome = { name: string; providerFailed: boolean; pane: "alive" | "unknown" | null };
  const closeWorker = async (worker: (typeof closingConfig.workers)[number]): Promise<WorkerCloseOutcome> => {
    const outcome: WorkerCloseOutcome = { name: worker.name, providerFailed: false, pane: null };
    // A stopped worker is counted as stopped with or without --force; its old pane is not touched.
    if (isStoppedParkedWorker(worker)) return outcome;
    if (!worker.pane_id) {
      // Issue #4261: No pane_id recorded means this worker never got a pane.
      // When --force is used, allow cleanup to proceed (nothing to verify).
      // Otherwise, preserve state (pane may have been orphaned).
      // A starting row of a scale-up left in effects or failed may own a live pane whose id never reached disk: it is preserved even with --force.
      const unrecordedPane =
        worker.operational_state === "starting" &&
        (scaleUpPhase === "effects" || scaleUpPhase === "failed");
      outcome.providerFailed = !options.force || unrecordedPane;
      return outcome;
    }
    if (!worker.launch_attempt_id) {
      if (worker.proven_unspawned_pane === true) {
        const ownership = configuredPaneOwnership(closingConfig, worker);
        if (ownership && (await cleanupProvenUnspawnedPane(ownership))) return outcome;
      }
      // Provider termination cannot be proven without its exact launch
      // attempt. Preserve this worker rather than deriving authority from a
      // pane alone.
      outcome.providerFailed = true;
      return outcome;
    }
    const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
    if (!provider || !closingConfig.tmux_session) {
      outcome.providerFailed = true;
      return outcome;
    }
    const initialOwnership = configuredPaneOwnership(closingConfig, worker);
    const initialPaneLiveness = initialOwnership
      ? await getOwnedWorkerLiveness(initialOwnership)
      : "unknown";
    let paneOwnership: WorkerPaneOwnership | null = null;
    if (initialPaneLiveness !== "dead") {
      const ownership = await adoptWorkerPaneOwnership(
        workerPaneOwnershipInput(closingConfig, worker.name, worker.pane_id),
      );
      if (!ownership.ok) {
        // Issue #4261: When ownership cannot be verified (pane doesn't exist),
        // allow --force cleanup to proceed. Otherwise preserve state.
        outcome.providerFailed = !options.force;
        return outcome;
      }
      paneOwnership = ownership.ownership;
    }
    // Opt-in tree kill (OMC_TEAM_KILL_PANE_TREE): the pane's process tree is read once more here, before the launch fence is taken, for
    // what the worker started after the read before the requests to exit (earlyPaneTrees), and a third time at the fence itself (the last
    // argument below), right before the provider is terminated. Terminating the provider inside the fence can leave a descendant that left
    // its process group outside the pane's tree, so the reads come first; nothing is signalled before the fence below is held (see the
    // cleanup callback).
    const earlyPaneTree = earlyPaneTrees.get(worker.name);
    const earlyTrees =
      earlyPaneTree?.paneId === worker.pane_id ? earlyPaneTree.trees : [];
    const earlyTree = earlyTrees[0] ?? null;
    const laterEarlyTrees = earlyTrees.slice(1);
    const paneTree = await readWorkerPaneProcessTree(paneOwnership);
    const attempt = await loadWorkerLaunchAttempt({
      cwd,
      teamName: sanitized,
      instanceId: shutdownInstance.instance_id,
      workerName: worker.name,
      paneId: worker.pane_id,
      provider,
      attemptId: worker.launch_attempt_id,
      runtimeCliPath: resolveRuntimeCliPath(),
    });
    // The read at the fence (see retireAndCleanupCurrentWorkerLaunchAttempt): the last one, taken once the launch attempt is current and
    // accepted and right before the provider is terminated. The worker runs until then, and a descendant it started after the read above
    // (while the lock of the attempt was awaited, say) is below the pane's root now and is in no earlier read.
    let fencedTrees: PaneProcessTree[] = [];
    if (
      !attempt ||
      !(await retireAndCleanupCurrentWorkerLaunchAttempt(
        attempt,
        "team_shutdown",
        async () => {
          const results: PaneTreeTermination[] = [];
          try {
            // The trees read before the requests and before the fence first: the pane may be gone by now, and the descendants they name still run.
            results.push(await terminatePaneProcessTree(earlyTree));
            for (const tree of laterEarlyTrees) results.push(await terminatePaneProcessTree(tree));
            results.push(await terminatePaneProcessTree(paneTree));
            for (const tree of fencedTrees) results.push(await terminatePaneProcessTree(tree));
            let lastLiveness: WorkerPaneLiveness = paneOwnership
              ? await getOwnedWorkerLiveness(paneOwnership)
              : initialPaneLiveness;
            if (lastLiveness === "dead") return true;
            if (!paneOwnership) return false;
            for (let cleanupAttempt = 0; cleanupAttempt < 2; cleanupAttempt++) {
              const killed = await killOwnedWorkerPane(paneOwnership);
              if (killed) results.push(killed);
              lastLiveness = await getOwnedWorkerLiveness(paneOwnership);
              if (lastLiveness === "dead") return true;
            }
            outcome.pane = lastLiveness === "alive" ? "alive" : "unknown";
            return false;
          } catch (err) {
            process.stderr.write(
              `[team/runtime-v2] worker pane cleanup failed for ${worker.name}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
            outcome.pane = "unknown";
            return false;
          } finally {
            warnPaneTreeSurvivors(worker.name, results);
          }
        },
        async (persisted) => {
          // what a worker that exits meanwhile leaves of its pane: the earlier reads are persisted with the one at the fence
          const read = await readFencedWorkerPaneTree(paneOwnership, persisted, [...earlyTrees, paneTree]);
          fencedTrees = read.trees;
          return read.record;
        },
      ))
    )
      outcome.providerFailed = true;
    return outcome;
  };
  const settled = await Promise.allSettled(config.workers.map((worker) => closeWorker(worker)));
  // The first failure, in config.workers order, is thrown once every worker has been closed. The shutdown fence is rolled back first, so the
  // team is not left in shutting_down with no owner to finish it.
  const firstRejected = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (firstRejected) {
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    throw firstRejected.reason;
  }
  const closed = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const providerCleanupFailures = closed.filter((o) => o.providerFailed).map((o) => o.name);
  const paneCleanupAlive = closed.filter((o) => o.pane === "alive").map((o) => o.name);
  const paneCleanupUnknown = closed.filter((o) => o.pane === "unknown").map((o) => o.name);
  if (paneCleanupAlive.length > 0) {
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    return {
      outcome: "preserved",
      reason: "worker_panes_alive",
      workers: paneCleanupAlive,
    };
  }
  if (paneCleanupUnknown.length > 0) {
    // Identity-bound process reaping already succeeded. Unknown pane liveness still preserves state, including under --force.
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    return {
      outcome: "preserved",
      reason: "worker_process_reaped_pane_unconfirmed",
      workers: paneCleanupUnknown,
    };
  }
  if (providerCleanupFailures.length > 0) {
    process.stderr.write(
      `[team/runtime-v2] preserving panes/worktrees/state because provider cleanup is unverified: ${providerCleanupFailures.join(", ")}\n`,
    );
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    return {
      outcome: "preserved",
      reason: "provider_cleanup_unverified",
      workers: providerCleanupFailures,
    };
  }

  try {
    const { killTeamSession: killOwnedTeamSession } =
      await import("./tmux-session.js");
    const ownsWindow = config.tmux_window_owned === true;
    const workerPaneIds = recordedWorkerPaneIds;
    const splitPaneMode = Boolean(
      config.tmux_session && !ownsWindow && config.tmux_session.includes(":"),
    );
    if (!splitPaneMode && config.tmux_session) {
      if (!config.leader_pane_id) {
        if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
        return {
          outcome: "preserved",
          reason: "provider_cleanup_unverified",
          workers: ["leader-fixed"],
        };
      }
      const serverState =
        config.tmux_session.startsWith("cmux:") ||
        isHerdrSessionTarget(config.tmux_session)
          ? ("matching" as const)
          : isValidTmuxServerIdentity(config.tmux_server_identity)
            ? await observeTmuxServerIdentity(config.tmux_server_identity)
            : ("unknown" as const);
      if (serverState === "unknown") {
        if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
        return {
          outcome: "preserved",
          reason: "provider_cleanup_unverified",
          workers: ["leader-fixed"],
        };
      }
      const sessionMode = ownsWindow
        ? config.tmux_session.includes(":")
          ? "dedicated-window"
          : "detached-session"
        : "detached-session";
      if (serverState === "matching") {
        const leaderPresence = await observeTeamSessionTargetPresence({
          sessionName: config.tmux_session,
          sessionMode,
          leaderPaneId: config.leader_pane_id,
          ...(config.tmux_server_identity
            ? { tmuxServerIdentity: config.tmux_server_identity }
            : {}),
        });
        if (
          leaderPresence.kind !== "owned" &&
          leaderPresence.kind !== "absent"
        ) {
          if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
          return {
            outcome: "preserved",
            reason: "provider_cleanup_unverified",
            workers: ["leader-fixed"],
          };
        }
      }
      if (
        !(await killOwnedTeamSession(
          config.tmux_session,
          [],
          config.leader_pane_id,
          {
            sessionMode,
            ...(config.tmux_server_identity
              ? { tmuxServerIdentity: config.tmux_server_identity }
              : {}),
          },
        ))
      ) {
        throw new Error("tmux cleanup unverified");
      }
    }
    const cleanupConfig = config;
    const paneById = new Map(
      cleanupConfig.workers
        .filter(
          (w) => typeof w.pane_id === "string" && w.pane_id.trim().length > 0,
        )
        .map((w) => [w.pane_id as string, w.name]),
    );
    const liveness = await Promise.all(
      workerPaneIds.map(async (paneId) => {
        const worker = cleanupConfig.workers.find(
          (candidate) => candidate.pane_id === paneId,
        );
        const ownership = worker
          ? configuredPaneOwnership(cleanupConfig, worker)
          : configuredPaneOwnership(cleanupConfig, { pane_id: paneId });
        return [
          paneId,
          ownership ? await getOwnedWorkerLiveness(ownership) : "unknown",
        ] as const;
      }),
    );
    const aliveWorkers = liveness
      .filter(([, state]) => state === "alive")
      .map(([paneId]) => paneById.get(paneId) ?? paneId);
    if (aliveWorkers.length > 0) {
      process.stderr
        .write(`[team/runtime-v2] preserving worktrees/state because worker pane(s) are still alive: ${aliveWorkers.join(", ")}
`);
      if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
      return {
        outcome: "preserved",
        reason: "worker_panes_alive",
        workers: aliveWorkers,
      };
    }
    const unknownWorkers = liveness
      .filter(([, state]) => state === "unknown")
      .map(([paneId]) => paneById.get(paneId) ?? paneId);
    if (unknownWorkers.length > 0) {
      process.stderr
        .write(`[team/runtime-v2] preserving worktrees/state because worker process reaping is verified but pane liveness is unconfirmed: ${unknownWorkers.join(", ")}
`);
      if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
      return {
        outcome: "preserved",
        reason: "worker_process_reaped_pane_unconfirmed",
        workers: unknownWorkers,
      };
    }
  } catch (err) {
    process.stderr.write(`[team/runtime-v2] tmux cleanup: ${err}\n`);
    if (recordedWorkerPaneIds.length > 0) {
      process.stderr.write(
        "[team/runtime-v2] preserving worktrees/state because tmux cleanup did not prove worker panes exited\n",
      );
      if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
      return {
        outcome: "failed",
        reason: "tmux_cleanup_failed",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Stopping a pane stops only the runtime client; a worker container is removed by name.
  // Every container is tried before the shutdown is reported failed, so one failure does not leave the others running.
  // Container names are keyed on the team's leader_cwd, not on the directory the command runs from.
  const containerCwd = config.leader_cwd ?? cwd;
  const containerFailures: string[] = [];
  for (const worker of config.workers) {
    if (
      !worker.launch_descriptor ||
      !isContainerLaunch(worker.launch_descriptor, sanitized, worker.name, containerCwd)
    )
      continue;
    try {
      removeWorkerContainer(worker.launch_descriptor, sanitized, worker.name, containerCwd);
    } catch (err) {
      containerFailures.push(
        `${worker.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (containerFailures.length > 0) {
    if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
    return {
      outcome: "failed",
      reason: "worker_container_cleanup_failed",
      detail: containerFailures.join("; "),
    };
  }
  // A remote worker's copy is finished here, after its panel was stopped above: its agent stops, its work is fetched, and only then its
  // copy is removed. Every remote worker is tried. A failed finish keeps the team state. A forced shutdown goes on instead and reports that
  // the agent may still run on its host, except when the leader session ended or the runtime closes the team by itself: then the team
  // state is the only record left, so it stays.
  const remoteFailures: Array<{ worker: WorkerInfo; message: string }> = [];
  for (const worker of config.workers) {
    if (
      !worker.launch_descriptor ||
      !isRemoteLaunch(worker.launch_descriptor, sanitized, worker.name, containerCwd)
    )
      continue;
    try {
      reportRemoteFinalize(
        worker,
        await finalizeRemoteWorker(worker, {
          teamName: sanitized,
          cwd: containerCwd,
        }),
      );
    } catch (err) {
      remoteFailures.push({
        worker,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (remoteFailures.length > 0) {
    if (!force || options.closedBy === "leader-session-ended" || options.closedBy === "runtime-exit") {
      if (!(await rollbackShutdownForRetry())) await finalizeAutoMerge();
      return {
        outcome: "failed",
        reason: "worker_remote_cleanup_failed",
        detail: remoteFailures
          .map(({ worker, message }) => `${worker.name}: ${message}`)
          .join("; "),
      };
    }
    for (const { worker, message } of remoteFailures) {
      process.stderr.write(`[team/runtime-v2] ${message}\n`);
      process.stderr.write(
        `Remote worker ${worker.name} on ${worker.remote?.host} may still run. On that host run: omc remote revoke <grant>\n`,
      );
    }
  }
  forgetContainerLaunches(containerCwd, sanitized);

  // 5. Ralph completion logging
  if (ralph) {
    try {
      const finalTasks = await teamListTasks(sanitized, cwd);
      const completed = finalTasks.filter(
        (t) => t.status === "completed",
      ).length;
      const failed = finalTasks.filter((t) => t.status === "failed").length;
      const pending = finalTasks.filter((t) => t.status === "pending").length;
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason: `ralph_cleanup_summary: total=${finalTasks.length} completed=${completed} failed=${failed} pending=${pending} force=${force}`,
        },
        cwd,
      ).catch(logEventFailure);
    } catch (error) {
      const detail = redactBoundedDiagnostic(
        error instanceof Error ? error.message : String(error),
        500,
      );
      const reason = `ralph_cleanup_summary_unavailable:${detail}`;
      process.stderr.write(`[team/runtime-v2] ${reason}\n`);
      await appendTeamEvent(
        sanitized,
        {
          type: "team_leader_nudge",
          worker: "leader-fixed",
          reason,
        },
        cwd,
      ).catch(logEventFailure);
    }
  }

  // 6a. Drain the merge orchestrator (if attached). Final merge sweep before
  // cleanupTeamWorktrees touches per-worker worktrees. Also used by preserve-state
  // exits above so auto-merge shutdown is not skipped when pane liveness is unknown.
  await finalizeAutoMerge();

  // 6. Worktree cleanup and final state disposal are one instance-protected
  // transaction.  The external receipt is published before detaching the
  // disposable state root, so a later retry never discovers authority by name.
  return withTeamInstanceLifecycleLock<ShutdownTeamV2Result>(
    cwd,
    sanitized,
    async () => {
      await assertTeamInstanceUnderLock(shutdownInstance);
      await commitStoppedFenceUnderLock();
      // Disposal deletes last_recovery.
      const unpublished = await publishPendingRecoveryTimeout(
        sanitized,
        cwd,
        shutdownInstance.instance_id,
      );
      if (unpublished)
        return {
          outcome: "failed",
          reason: "state_cleanup_failed",
          detail: `recovery_final_unpublished:${unpublished}`,
        };
      let worktreeCleanupFailure: string | null = null;
      let preservedWorktrees = 0;
      try {
        const worktreeCleanup = cleanupTeamWorktrees(sanitized, cwd, config?.leader_cwd);
        preservedWorktrees = worktreeCleanup.preserved.length;
      } catch (err) {
        preservedWorktrees = 1;
        worktreeCleanupFailure =
          err instanceof Error ? err.message : String(err);
        process.stderr.write(`[team/runtime-v2] worktree cleanup: ${err}\n`);
      }
      if (worktreeCleanupFailure) {
        return {
          outcome: "failed",
          reason: "worktree_cleanup_failed",
          detail: worktreeCleanupFailure,
        };
      }
      if (preservedWorktrees > 0) {
        process.stderr.write(
          `[team/runtime-v2] preserved ${preservedWorktrees} worktree(s); keeping team state for follow-up cleanup\n`,
        );
        return {
          outcome: "preserved",
          reason: "worktrees_preserved",
          workers: [],
        };
      }
      // The record of the closed team is written before its state is disposed. A failed write
      // is reported and never stops the shutdown.
      if (config) {
        try {
          const tasks = teamHistoryEnabled() ? await teamListTasks(sanitized, cwd) : [];
          writeTeamHistory({
            cwd,
            instanceId: shutdownInstance.instance_id,
            config,
            tasks,
            closedBy: options.closedBy ?? "unknown",
            forced: force,
          });
        } catch (err) {
          process.stderr.write(
            `[team/runtime-v2] team history not written: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
      try {
        await disposeTeamInstanceUnderLock(
          shutdownInstance,
          TEAM_INSTANCE_FINAL_DISPOSAL_AUTHORIZATION,
        );
      } catch (err) {
        return {
          outcome: "failed",
          reason: "state_cleanup_failed",
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      return { outcome: "cleaned" };
    },
  );
}

/**
 * Shuts a team down. Every shutdown path ends here: the CLI, the session end, the API and the MCP server. A cleaned team
 * releases its spend reservation (scripts/lib/spend-launch.mjs), which counts until the team is cleaned.
 */
export async function shutdownTeamV2(
  teamName: string,
  cwd: string,
  options: ShutdownOptionsV2 = {},
): Promise<ShutdownTeamV2Result> {
  const result = await shutdownTeamState(teamName, cwd, options);
  if (result.outcome === "cleaned") {
    if (options.instanceId) {
      try {
        unregisterLocalTeam(options.instanceId);
      } catch (error) {
        process.stderr.write(
          `[team/runtime-v2] local team index not updated: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
    const { releaseTeamStartOf } = await import("../features/usage-ledger/index.js");
    await releaseTeamStartOf(getOmcRoot(replanStateAnchor(cwd)), { teamStateRoot: canonicalTeamOmcRoot(cwd), teamName });
  }
  return result;
}

// ---------------------------------------------------------------------------
// findActiveTeams — discover running teams
// ---------------------------------------------------------------------------

export async function findActiveTeamsV2(cwd: string): Promise<string[]> {
  const root = join(teamOmcRoot(cwd), "state", "team");
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const active: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const teamName = e.name;
    const config = await readTeamConfig(teamName, cwd);
    if (config) {
      active.push(teamName);
    }
  }
  return active;
}
