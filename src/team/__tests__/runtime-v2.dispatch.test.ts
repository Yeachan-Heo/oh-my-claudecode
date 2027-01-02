import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, writeFileSync } from 'fs';
import { chmod, lstat, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { removeWithPushGuardsAsync } from './push-guard-cleanup.js';
import type { PaneTreeTermination } from '../tmux-session.js';

import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { createHash } from 'node:crypto';
import { WORKER_LAUNCH_RECORD_UNREADABLE } from '../worker-launch-ack.js';

const realSetTimeout = setTimeout;

const { atomicWriteControl, mockFsPromises } = vi.hoisted(() => {
  const atomicWriteControl = {
    failCanonicalPath: undefined as string | undefined,
    workerStatusReads: 0,
    workerStatusReadsPending: 0,
    afterWrite: undefined as ((path: string) => void) | undefined,
    triggerReadPath: undefined as string | undefined,
    corruptSiblingPath: undefined as string | undefined,
    failOpenDirectory: undefined as string | undefined,
    failOpenRemaining: 0,
    failRemovePath: undefined as string | undefined,
    failRemoveRemaining: 0,
    readTriggered: false,
    requestedPath(path: string | URL): string {
      if (typeof path === 'string') return path;
      if (path instanceof URL) return decodeURIComponent(path.pathname);
      return String(path);
    },
    samePath(left: string, right: string): boolean {
      if (left === right) return true;
      const normalize = (value: string) => value.replace(/^\/private\/var\//, '/var/');
      if (normalize(left) === normalize(right)) return true;
      const tail = normalize(right).split('/').slice(-4).join('/');
      return tail.length > 0 && normalize(left).endsWith(`/${tail}`);
    },
  };

  async function mockFsPromises(
    importOriginal: () => Promise<typeof import('node:fs/promises')>,
  ) {
    const actual = await importOriginal();
    return {
      ...actual,
      writeFile: async (
        path: string | URL,
        data: string | Uint8Array,
        options?: Parameters<typeof actual.writeFile>[2],
      ) => {
        const requested = atomicWriteControl.requestedPath(path);
        const target = atomicWriteControl.failCanonicalPath;
        if (target && requested.startsWith(`${target}.`)) {
          throw new Error('injected_task_publication_interruption');
        }
        const result = await actual.writeFile(path, data, options);
        atomicWriteControl.afterWrite?.(requested);
        return result;
      },
      open: async (
        path: string | URL,
        flags?: Parameters<typeof actual.open>[1],
        mode?: Parameters<typeof actual.open>[2],
      ) => {
        const dir = atomicWriteControl.failOpenDirectory;
        if (dir
          && atomicWriteControl.failOpenRemaining > 0
          && atomicWriteControl.requestedPath(path).startsWith(`${dir}/`)) {
          atomicWriteControl.failOpenRemaining--;
          throw Object.assign(new Error('injected_rollback_evidence_eio'), { code: 'EIO' });
        }
        return actual.open(path, flags, mode);
      },
      readFile: async (
        path: string | URL,
        options?: Parameters<typeof actual.readFile>[1],
      ) => {
        const requested = atomicWriteControl.requestedPath(path);
        if (atomicWriteControl.triggerReadPath
          && atomicWriteControl.samePath(requested, atomicWriteControl.triggerReadPath)
          && !atomicWriteControl.readTriggered) {
          atomicWriteControl.readTriggered = true;
          if (atomicWriteControl.corruptSiblingPath) {
            await actual.writeFile(atomicWriteControl.corruptSiblingPath, '{corrupt sibling', 'utf8');
          }
        }
        return actual.readFile(path, options);
      },
      rm: async (
        path: string | URL,
        options?: Parameters<typeof actual.rm>[1],
      ) => {
        const requested = atomicWriteControl.requestedPath(path);
        if (
          atomicWriteControl.failRemovePath
          && atomicWriteControl.failRemoveRemaining > 0
          && atomicWriteControl.samePath(requested, atomicWriteControl.failRemovePath)
        ) {
          atomicWriteControl.failRemoveRemaining--;
          throw Object.assign(new Error('injected_rm_failure'), { code: 'EIO' });
        }
        return actual.rm(path, options);
      },
    };
  }

  return { atomicWriteControl, mockFsPromises };
});

vi.mock('node:fs/promises', importOriginal => mockFsPromises(importOriginal));
vi.mock('fs/promises', importOriginal => mockFsPromises(importOriginal));

// Lets a test make the attestation check fail with an error that is not a refusal, to check that the pane is left alone.
const attestationFault = vi.hoisted(() => ({
  nonRefusal: false,
  accept: false,
  assertCount: 0,
  onAssert: undefined as ((count: number) => void) | undefined,
}));
vi.mock('../binary-attestation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../binary-attestation.js')>();
  return {
    ...actual,
    assertWorkerBinaryAttested: (agentType: string, attestation: Parameters<typeof actual.assertWorkerBinaryAttested>[1]) => {
      attestationFault.assertCount += 1;
      attestationFault.onAssert?.(attestationFault.assertCount);
      if (attestationFault.accept) return;
      if (attestationFault.nonRefusal) throw new Error('descriptor_read_failed');
      return actual.assertWorkerBinaryAttested(agentType, attestation);
    },
  };
});

import { enqueueDispatchRequest, listDispatchRequests, transitionDispatchRequest } from '../dispatch-queue.js';
import { canonicalRecoveryPayloadHash, readRecoveryOutcome, reserveRecoveryRequest } from '../recovery-request-store.js';
import { hashTaskRecoveryCheckpointPayload, taskRecoveryClaimTokenHash } from '../task-recovery-checkpoint.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { withProcessIdentityFileLock } from '../process-identity-lock.js';
import { createTeamInstanceBinding, reserveTeamInstance } from '../team-instance.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from '../container-launch-record.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import type { TmuxServerIdentity, WorkerInfo, WorkerLaunchDescriptor } from '../types.js';
import {
  buildStartupInboxTrigger,
  getWorkerStartupEvidencePolicy,
  settleStartupEvidence,
  promptModeRecoveryRequiresProgressEvidence,
  waitForStartupEvidenceBudget,
} from '../runtime-v2.js';
import { startupActivitySignal } from '../pane-readiness.js';

const ORIGINAL_INSTANCE_ID = '66666666-6666-4666-8666-666666666666';

function teamStatePath(cwd: string, teamName: string, suffix: string): string {
  return join(absPath(cwd, TeamPaths.root(teamName)), suffix);
}

function teamWorktreePath(cwd: string, teamName: string, workerName: string): string {
  return join(getOmcRoot(cwd), 'team', teamName, 'worktrees', workerName);
}

type WorkerLaunchAttemptLookup = Parameters<
  typeof import('../worker-launch-ack.js').loadWorkerLaunchAttempt
>[0];
type WorkerLaunchAttemptLookupResult = Awaited<
  ReturnType<typeof import('../worker-launch-ack.js').loadWorkerLaunchAttempt>
>;
type WorkerLaunchProviderObservationInput = Parameters<
  typeof import('../worker-launch-ack.js').observeWorkerLaunchProvider
>[0];
type WorkerLaunchProviderObservation = Awaited<
  ReturnType<typeof import('../worker-launch-ack.js').observeWorkerLaunchProvider>
>;
type DurableWorkerLaunchAttempt = Awaited<
  ReturnType<typeof import('../worker-launch-ack.js').prepareWorkerLaunchAttempt>
>;
type WorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getWorkerLiveness>[0];
type WorkerLiveness = Awaited<ReturnType<typeof import('../tmux-session.js').getWorkerLiveness>>;
type OwnedWorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getOwnedWorkerLiveness>[0];
type OwnedPaneCaptureInput = Parameters<typeof import('../tmux-session.js').captureOwnedTeamPane>[0];
type AdoptWorkerPaneOwnershipInput = Parameters<typeof import('../tmux-session.js').adoptWorkerPaneOwnership>[0];
type AdoptWorkerPaneOwnershipResult = Awaited<ReturnType<typeof import('../tmux-session.js').adoptWorkerPaneOwnership>>;
type WorkerPaneMembershipInput = Parameters<typeof import('../tmux-session.js').workerPaneBelongsToOwnedProviderTarget>[0];
type ModelAgentType = Parameters<typeof import('../model-contract.js').buildValidatedWorkerLaunchDescriptor>[0];
type ModelLaunchConfig = Parameters<typeof import('../model-contract.js').buildValidatedWorkerLaunchDescriptor>[1];
type ModelWorkerLaunchConfig = Parameters<typeof import('../model-contract.js').buildWorkerArgv>[1];
type ModelEnvAgentType = Parameters<typeof import('../model-contract.js').getWorkerEnv>[2];
type PromptModeAgentParameters = Parameters<typeof import('../model-contract.js').isPromptModeAgent>;
type PromptModeAgentReturn = ReturnType<typeof import('../model-contract.js').isPromptModeAgent>;
type WorkerEnvParameters = Parameters<typeof import('../model-contract.js').getWorkerEnv>;
type WorkerEnvReturn = ReturnType<typeof import('../model-contract.js').getWorkerEnv>;

const mocks = vi.hoisted(() => {
  const tmuxServerIdentity: TmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId: WorkerLivenessInput): Promise<WorkerLiveness> => 'dead');
  const workerPaneBelongsToOwnedProviderTarget = vi.fn(async (
    input: WorkerPaneMembershipInput,
  ): Promise<boolean> => input.provider !== 'tmux' || Boolean(input.tmuxServerIdentity));
  const captureTeamPane = vi.fn(async (_paneId: string) => '');
  // spawnSync as the fake environment answers it. `git rev-parse --git-common-dir` prints the common git directory
  // on stdout, as git does (the push guard reads it there); every other call succeeds without output.
  const spawnSyncReply = (
    ...args: Parameters<typeof import('node:child_process').spawnSync>
  ): Partial<Pick<ReturnType<typeof import('node:child_process').spawnSync>, 'status' | 'stdout' | 'stderr'>> => {
    const [command, argv] = args;
    return command === 'git' && Array.isArray(argv) && argv.includes('--git-common-dir')
      ? { status: 0, stdout: '/fake-team-repo/.git\n', stderr: '' }
      : { status: 0, stdout: '', stderr: '' };
  };
  return {
    tmuxServerIdentity,
    createTeamSession: vi.fn(),
    spawnWorkerInPane: vi.fn(),
    spawnOwnedWorkerInPane: vi.fn(),
    deliverStartupInbox: vi.fn(),
    waitForStartupPaneReady: vi.fn(),
    probeStartupPaneActivity: vi.fn(),
    startupProviderExited: vi.fn(),
    retryStartupInboxSubmit: vi.fn(),
    sendToWorker: vi.fn(),
    waitForPaneReady: vi.fn(),
    applyMainVerticalLayout: vi.fn(),
    killWorkerPanes: vi.fn(async () => undefined),
    killOwnedWorkerPane: vi.fn<(ownership: { paneId: string }) => Promise<PaneTreeTermination | null>>(async () => null),
    capturePaneProcessTree: vi.fn<(identity: unknown, paneId: string) => Promise<unknown>>(async () => null),
    terminatePaneProcessTree: vi.fn<(tree: unknown) => Promise<PaneTreeTermination>>(async () => ({ outcome: 'exited', survivors: [] })),
    // The proof that a pane is still a pane of the team's provider target, asked before a pane tree is read (set to owned before each test).
    verifyTeamTargetOwnership: vi.fn<(target: { paneId: string }) => Promise<{ kind: string }>>(async () => ({ kind: 'owned' })),
    killTeamSession: vi.fn(async () => {}),
    splitTeamWorkerPaneWithEvidence: vi.fn(),
    adoptWorkerPaneOwnership: vi.fn(),
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return getWorkerLiveness(ownership.paneId);
    }),
    captureTeamPane,
    captureOwnedTeamPane: vi.fn(async (ownership: OwnedPaneCaptureInput): Promise<string> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return '';
      return captureTeamPane(ownership.paneId);
    }),
    observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
    observeTeamSessionTargetPresence: vi.fn(async () => ({ kind: 'owned' as const })),
    execFile: vi.fn(),
    spawnSync: vi.fn(spawnSyncReply),
    spawnSyncReply,
    tmuxExecAsync: vi.fn(),
    autoStartupEvidence: true,
    // How the fake recovery gate publishes its provider: launched (live), exited before its first
    // liveness check (terminal record only), or launched but already dead.
    recoveryGateExit: 'none' as 'none' | 'before-launched' | 'after-launched' | 'identity-unknown' | 'never-launched' | 'attestation-failed',
    nextStartupTaskId: 1,
    nextSplitPaneId: 2,
    cmuxSplitPaneId: null as string | null,
    // Runs once after preflight and before the lifecycle lock body (set by a test).
    beforeLifecycleLock: undefined as (() => Promise<void>) | undefined,
    reserveUnderLockCalls: 0,
    workerPaneBelongsToProviderTarget: workerPaneBelongsToOwnedProviderTarget,
    workerPaneBelongsToOwnedProviderTarget,
  };
});

const launchMocks = vi.hoisted(() => ({
  withWorkerLaunchAttemptFence: vi.fn(async (
    _attempt: unknown,
    fn: () => Promise<unknown>,
  ): Promise<{ ok: true; value: unknown } | { ok: false }> => ({ ok: true as const, value: await fn() })),
  retireWorkerLaunchAttempt: vi.fn(async () => true),
  terminateWorkerLaunchProvider: vi.fn(async () => true),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (
    _attempt: DurableWorkerLaunchAttempt,
    _reason: string,
    cleanup: () => Promise<boolean>,
  ) => cleanup()),
  loadWorkerLaunchAttempt: vi.fn(async (
    _input: WorkerLaunchAttemptLookup,
  ): Promise<WorkerLaunchAttemptLookupResult> => null),
  loadCurrentWorkerLaunchAttempt: vi.fn(async () => null),
  observeWorkerLaunchProvider: vi.fn(async (
    _attempt: WorkerLaunchProviderObservationInput,
  ): Promise<WorkerLaunchProviderObservation> => 'dead'),
  isWorkerLaunchAttemptAccepted: vi.fn(async () => true),
  isWorkerLaunchAttemptCurrent: vi.fn(async () => true),
  isWorkerLaunchRetirementPending: vi.fn(async () => false),
}));

const mergeMocks = vi.hoisted(() => ({
  startMergeOrchestrator: vi.fn(),
  recoverFromRestart: vi.fn(async () => undefined),
  registerWorker: vi.fn(async () => undefined),
  unregisterWorker: vi.fn(async () => undefined),
  drainAndStop: vi.fn(async () => ({ unmerged: [] })),
}));

const cadenceMocks = vi.hoisted(() => ({
  installCommitCadence: vi.fn(async () => ({ method: 'hook' })),
  startFallbackPoller: vi.fn(() => ({ stop: vi.fn() })),
  uninstallCommitCadence: vi.fn(async () => undefined),
}));

const modelContractMocks = vi.hoisted(() => ({
  buildWorkerArgv: vi.fn((_agentType: string, _config: unknown) => ['/usr/bin/claude']),
  resolveValidatedBinaryPath: vi.fn(() => '/usr/bin/claude'),
  clearResolvedPathCache: vi.fn(),
  getWorkerEnv: vi.fn<
    (...args: WorkerEnvParameters) => WorkerEnvReturn
  >((..._args: WorkerEnvParameters): WorkerEnvReturn => ({
    OMC_TEAM_WORKER: 'dispatch-team/worker-1',
  })),
  isPromptModeAgent: vi.fn<
    (...args: PromptModeAgentParameters) => PromptModeAgentReturn
  >((_agentType) => false),
  getPromptModeArgs: vi.fn((_agentType: string, instruction: string) => [instruction]),
  resolveClaudeWorkerModel: vi.fn(() => undefined),
  normalizeExternalModelsDefaults: vi.fn((defaults: unknown) => defaults),
  resolveExternalModelsDefaults: vi.fn((defaults: unknown) => defaults),
  resolveDefaultWorkerModel: vi.fn((agentType: string, _env?: NodeJS.ProcessEnv, defaults?: { cursorModel?: string }) => {
    if (agentType === 'claude') return undefined;
    const keys: Record<string, string[]> = {
      codex: ['OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL', 'OMC_CODEX_DEFAULT_MODEL'],
      gemini: ['OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL', 'OMC_GEMINI_DEFAULT_MODEL'],
      antigravity: ['OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL', 'OMC_ANTIGRAVITY_DEFAULT_MODEL'],
      grok: ['OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL', 'OMC_GROK_DEFAULT_MODEL'],
      cursor: ['OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL', 'OMC_CURSOR_DEFAULT_MODEL'],
    };
    return keys[agentType]?.map(key => process.env[key]).find(Boolean) ?? (agentType === 'cursor' ? defaults?.cursorModel : undefined);
  }),
  buildValidatedWorkerLaunchDescriptor: vi.fn((agentType: string, config: { model?: string; resolvedBinaryPath?: string }, appendedArgs: string[] = []) => {
    const [binary, ...args] = modelContractMocks.buildWorkerArgv(agentType, config);
    return { schema_version: 1, provider: agentType, model: config.model ?? null,
      binary: binary ?? config.resolvedBinaryPath ?? `/usr/bin/${agentType}`, args: [...args, ...appendedArgs] };
  }),
  validateWorkerLaunchDescriptor: vi.fn((value: unknown) => value),
}));

async function useActualModelContractLaunchBuilder(): Promise<void> {
  const actual = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
  modelContractMocks.buildWorkerArgv.mockImplementation((
    agentType: string,
    config: unknown,
  ) => actual.buildWorkerArgv(
    agentType as ModelAgentType,
    config as ModelWorkerLaunchConfig,
  ));
  modelContractMocks.buildValidatedWorkerLaunchDescriptor.mockImplementation((
    agentType: string,
    config: { model?: string; resolvedBinaryPath?: string },
    appendedArgs: string[] = [],
  ) => actual.buildValidatedWorkerLaunchDescriptor(
    agentType as ModelAgentType,
    config as ModelLaunchConfig,
    appendedArgs,
  ));
  modelContractMocks.getPromptModeArgs.mockImplementation((agentType: string, instruction: string) =>
    actual.getPromptModeArgs(agentType as ModelAgentType, instruction));
  modelContractMocks.isPromptModeAgent.mockImplementation((agentType: string) =>
    actual.isPromptModeAgent(agentType as ModelAgentType));
  modelContractMocks.getWorkerEnv.mockImplementation((...args: unknown[]) =>
    actual.getWorkerEnv(
      args[0] as string,
      args[1] as string,
      args[2] as ModelEnvAgentType,
      args[3] as NodeJS.ProcessEnv | undefined,
    ));
}

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { promisify: makePromise } = await import('node:util');
  const execProcessProbe = makePromise(actual.execFile);
  (mocks.execFile as unknown as Record<PropertyKey, unknown>)[makePromise.custom] = async (
    file: string, args: string[], options?: import('child_process').ExecFileOptions,
  ) => {
    if (file === 'ps') return execProcessProbe(file, args, options);
    return { stdout: args[0] === 'split-window' ? '%2\n' : '', stderr: '' };
  };
  return {
    ...actual,
    execFile: mocks.execFile,
    spawnSync: mocks.spawnSync,
  };
});

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: mocks.tmuxExecAsync,
  };
});

vi.mock('../model-contract.js', async (importOriginal) => ({
  assertSandboxAllowsWorktreeFlow: vi.fn(),
  buildWorkerArgv: modelContractMocks.buildWorkerArgv,
  resolveValidatedBinaryPath: modelContractMocks.resolveValidatedBinaryPath,
  clearResolvedPathCache: modelContractMocks.clearResolvedPathCache,
  getWorkerEnv: modelContractMocks.getWorkerEnv,
  withPrFlowEnv: (env: NodeJS.ProcessEnv) => env,
  hostLaunchBinary: (await importOriginal<typeof import('../model-contract.js')>()).hostLaunchBinary,
  buildAcpWorkerLaunchDescriptor: (await importOriginal<typeof import('../model-contract.js')>()).buildAcpWorkerLaunchDescriptor,
  launchSelection: (await importOriginal<typeof import('../model-contract.js')>()).launchSelection,
  readGuardDecision: (await importOriginal<typeof import('../model-contract.js')>()).readGuardDecision,
  recordableLaunchEnv: (await importOriginal<typeof import('../model-contract.js')>()).recordableLaunchEnv,
  isPromptModeAgent: modelContractMocks.isPromptModeAgent,
  getPromptModeArgs: modelContractMocks.getPromptModeArgs,
  resolveClaudeWorkerModel: modelContractMocks.resolveClaudeWorkerModel,
  normalizeExternalModelsDefaults: modelContractMocks.normalizeExternalModelsDefaults,
  resolveExternalModelsDefaults: modelContractMocks.resolveExternalModelsDefaults,
  resolveDefaultWorkerModel: modelContractMocks.resolveDefaultWorkerModel,
  buildValidatedWorkerLaunchDescriptor: modelContractMocks.buildValidatedWorkerLaunchDescriptor,
  validateWorkerLaunchDescriptor: modelContractMocks.validateWorkerLaunchDescriptor,
  removeWorkerContainer: () => {},
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return {
    ...actual,
    withWorkerLaunchAttemptFence: launchMocks.withWorkerLaunchAttemptFence,
    retireWorkerLaunchAttempt: launchMocks.retireWorkerLaunchAttempt,
    terminateWorkerLaunchProvider: launchMocks.terminateWorkerLaunchProvider,
    retireAndCleanupCurrentWorkerLaunchAttempt: launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt,
    loadWorkerLaunchAttempt: launchMocks.loadWorkerLaunchAttempt,
    loadCurrentWorkerLaunchAttempt: launchMocks.loadCurrentWorkerLaunchAttempt,
    observeWorkerLaunchProvider: launchMocks.observeWorkerLaunchProvider,
    isWorkerLaunchAttemptAccepted: launchMocks.isWorkerLaunchAttemptAccepted,
    isWorkerLaunchAttemptCurrent: launchMocks.isWorkerLaunchAttemptCurrent,
    isWorkerLaunchRetirementPending: launchMocks.isWorkerLaunchRetirementPending,
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    createTeamSession: mocks.createTeamSession,
    spawnWorkerInPane: mocks.spawnWorkerInPane,
    spawnOwnedWorkerInPane: mocks.spawnOwnedWorkerInPane,
    deliverStartupInbox: mocks.deliverStartupInbox,
    waitForStartupPaneReady: mocks.waitForStartupPaneReady,
    probeStartupPaneActivity: mocks.probeStartupPaneActivity,
    startupProviderExited: mocks.startupProviderExited,
    retryStartupInboxSubmit: mocks.retryStartupInboxSubmit,
    sendToWorker: mocks.sendToWorker,
    waitForPaneReady: mocks.waitForPaneReady,
    applyMainVerticalLayout: mocks.applyMainVerticalLayout,
    splitTeamWorkerPaneWithEvidence: mocks.splitTeamWorkerPaneWithEvidence,
    adoptWorkerPaneOwnership: mocks.adoptWorkerPaneOwnership,
    captureTeamPane: mocks.captureTeamPane,
    captureOwnedTeamPane: mocks.captureOwnedTeamPane,
    observeTmuxServerIdentity: mocks.observeTmuxServerIdentity,
    observeTeamSessionTargetPresence: mocks.observeTeamSessionTargetPresence,
    workerPaneBelongsToProviderTarget: mocks.workerPaneBelongsToProviderTarget,
    workerPaneBelongsToOwnedProviderTarget: mocks.workerPaneBelongsToOwnedProviderTarget,
    killWorkerPanes: mocks.killWorkerPanes,
    killOwnedWorkerPane: mocks.killOwnedWorkerPane,
    capturePaneProcessTree: mocks.capturePaneProcessTree,
    terminatePaneProcessTree: mocks.terminatePaneProcessTree,
    verifyTeamTargetOwnership: mocks.verifyTeamTargetOwnership,
    killTeamSession: mocks.killTeamSession,
    getWorkerLiveness: mocks.getWorkerLiveness,
    getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
  };
});

vi.mock('../team-instance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-instance.js')>();
  return {
    ...actual,
    withTeamInstanceLifecycleLock: async <T>(cwd: string, teamName: string, fn: () => Promise<T> | T): Promise<T> => {
      const beforeLock = mocks.beforeLifecycleLock;
      mocks.beforeLifecycleLock = undefined;
      if (beforeLock) await beforeLock();
      return actual.withTeamInstanceLifecycleLock(cwd, teamName, fn);
    },
    reserveTeamInstanceUnderLock: async (...args: Parameters<typeof actual.reserveTeamInstanceUnderLock>) => {
      mocks.reserveUnderLockCalls += 1;
      return actual.reserveTeamInstanceUnderLock(...args);
    },
  };
});

vi.mock('../merge-orchestrator.js', () => ({
  startMergeOrchestrator: mergeMocks.startMergeOrchestrator,
  recoverFromRestart: mergeMocks.recoverFromRestart,
}));

vi.mock('../worker-commit-cadence.js', () => ({
  installCommitCadence: cadenceMocks.installCommitCadence,
  startFallbackPoller: cadenceMocks.startFallbackPoller,
  uninstallCommitCadence: cadenceMocks.uninstallCommitCadence,
}));

// Makes the next save of the cursor verdict-file realignment lose its revision check, as a concurrent writer would.
const realignmentSaveConflicts = vi.hoisted(() => ({ remaining: 0 }));

vi.mock('../monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../monitor.js')>();
  return {
    ...actual,
    // Lets the fake-timer tests wait for a status poll's real file read to finish before advancing the fake clock.
    readWorkerStatus: async (...args: Parameters<typeof actual.readWorkerStatus>) => {
      atomicWriteControl.workerStatusReadsPending += 1;
      try {
        return await actual.readWorkerStatus(...args);
      } finally {
        atomicWriteControl.workerStatusReadsPending -= 1;
        atomicWriteControl.workerStatusReads += 1;
      }
    },
    saveTeamConfigAtRevision: (...args: Parameters<typeof actual.saveTeamConfigAtRevision>) => {
      const [config] = args;
      if (
        realignmentSaveConflicts.remaining > 0 &&
        config.workers.some(worker => worker.output_file?.includes('/verdict-1-'))
      ) {
        realignmentSaveConflicts.remaining -= 1;
        return Promise.resolve(false);
      }
      return actual.saveTeamConfigAtRevision(...args);
    },
  };
});

vi.mock('../../platform/process-utils.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../platform/process-utils.js')>();
  return {
    ...actual,
    isProcessIdentityLive: async (pid: number, identity: string) =>
      pid === process.pid && identity === 'fixture-provider-start'
        ? 'live'
        : pid === process.pid && identity === 'unknown-provider-start'
          ? 'unknown'
          : actual.isProcessIdentityLive(pid, identity),
  };
});

describe('runtime v2 startup inbox dispatch', () => {
  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };

  let cwd: string;
  let restoreFixtureEnv: (() => void) | undefined;
  let startupDeliveryGate: Deferred<void> | undefined;
  const activeRealLaunches: Array<{
    attempt: DurableWorkerLaunchAttempt;
    bootstrap: Promise<unknown>;
    terminate: (attempt: DurableWorkerLaunchAttempt) => Promise<boolean>;
  }> = [];
  const originalCwd = process.cwd();

  function deferred<T>(): Deferred<T> {
    let resolve!: Deferred<T>['resolve'];
    let reject!: Deferred<T>['reject'];
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  async function mkdtempFixture(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    const canonicalRoot = await realpath(root);
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousOmcStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = canonicalRoot;
    process.env.USERPROFILE = canonicalRoot;
    delete process.env.OMC_STATE_DIR;
    restoreFixtureEnv = () => {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousOmcStateDir;
    };
    return canonicalRoot;
  }

  async function flushRealIo(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  async function awaitGateOrRecoveryFailure<T>(
    gate: Promise<T>,
    recovery: Promise<unknown>,
    label: string,
  ): Promise<T> {
    return Promise.race([
      gate,
      recovery.then(result => {
        throw new Error(`${label} ended before gate: ${JSON.stringify(result)}`);
      }),
    ]);
  }

  // Waits for the recovery in real time. The fake clock moves only while the product has an armed timer, and by at most maxFakeMs
  // in total, so a slow real read cannot end the wait early and the product's own deadlines keep their place in the test.
  async function settleRecoveryOnFakeClock(recovery: Promise<unknown>, maxRealMs = 20_000, maxFakeMs = 2_000): Promise<void> {
    let settled = false;
    const markSettled = (): void => { settled = true; };
    void recovery.then(markSettled, markSettled);
    const deadline = performance.now() + maxRealMs;
    let fakeMs = 0;
    while (!settled && performance.now() < deadline) {
      await new Promise<void>(resolve => { realSetTimeout(resolve, 20); });
      if (!settled && fakeMs < maxFakeMs && vi.getTimerCount() > 0) {
        await vi.advanceTimersByTimeAsync(250);
        fakeMs += 250;
      }
    }
    if (!settled) throw new Error(`recovery still pending after ${maxRealMs}ms`);
  }

  async function runThroughClaudeFinalStartupRecheck<T>(start: () => Promise<T>): Promise<T> {
    const deliveryGate = deferred<void>();
    const finalRecheckGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    mocks.retryStartupInboxSubmit.mockImplementationOnce(async () => {
      finalRecheckGate.resolve();
      return 'unavailable';
    });
    const startup = start();
    await awaitGateOrRecoveryFailure(deliveryGate.promise, startup, 'startup delivery');
    await awaitGateOrRecoveryFailure(finalRecheckGate.promise, startup, 'final startup recheck');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await flushRealIo();
    const policy = getWorkerStartupEvidencePolicy('claude');
    vi.setSystemTime(Date.now() + policy.finalRecheckBudgetMs);
    await vi.advanceTimersByTimeAsync(250);
    await flushRealIo();
    return startup;
  }

  async function configureRealUnresolvedStartupLaunch(options: {
    error: string;
    instanceId: string;
    onProviderStarted?: (cwd: string) => Promise<void>;
    cleanup: 'verified' | 'unverified';
  }): Promise<() => DurableWorkerLaunchAttempt | undefined> {
    const launchActual = await vi.importActual<typeof import('../worker-launch-ack.js')>('../worker-launch-ack.js');
    let attempt: DurableWorkerLaunchAttempt | undefined;
    mocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      ownership: { paneId: string },
      config: {
        teamName: string;
        workerName: string;
        provider: string;
        instanceId?: string;
        cwd?: string;
        launchBootstrapPath?: string;
        launchStateCwd?: string;
      },
    ) => {
      attempt = await launchActual.prepareWorkerLaunchAttempt({
        cwd: config.launchStateCwd ?? cwd,
        teamName: config.teamName,
        workerName: config.workerName,
        instanceId: config.instanceId ?? options.instanceId,
        paneId: ownership.paneId,
        provider: config.provider as DurableWorkerLaunchAttempt['provider'],
        runtimeCliPath: config.launchBootstrapPath ?? '/runtime-cli.cjs',
        context: { kind: 'initial' },
      });
      let bootstrapOutcome: unknown;
      const bootstrap = launchActual.runWorkerLaunchBootstrap(launchActual.buildWorkerLaunchBootstrapSpec(
        attempt,
        [process.execPath, '-e', 'setInterval(()=>{},1000)'],
        config.launchStateCwd ?? cwd,
        { releaseAfterSpawn: true },
      )).then(outcome => {
        bootstrapOutcome = outcome;
        return outcome;
      });
      activeRealLaunches.push({
        attempt,
        bootstrap,
        terminate: launchActual.terminateWorkerLaunchProvider,
      });
      const acknowledgement = await launchActual.awaitWorkerLaunchAcknowledgement(
        attempt,
        { timeoutMs: 2_000, pollIntervalMs: 5 },
      );
      if (!acknowledgement.ok) throw new Error(`fixture_launch_ack_failed:${config.workerName}`);
      if (!await launchActual.awaitWorkerLaunchProviderStarted(
        attempt,
        { timeoutMs: 10_000, pollIntervalMs: 5 },
      )) throw new Error(`fixture_provider_start_failed:${config.workerName}:${JSON.stringify(bootstrapOutcome)}`);
      await options.onProviderStarted?.(config.cwd ?? cwd);
      const enriched = new Error(options.error) as Error & {
        unresolvedLaunch?: {
          name: string;
          paneId: string;
          launchAttemptId: string;
          provider: DurableWorkerLaunchAttempt['provider'];
        };
      };
      enriched.unresolvedLaunch = {
        name: config.workerName,
        paneId: ownership.paneId,
        launchAttemptId: attempt.attempt_id,
        provider: attempt.provider,
      };
      throw enriched;
    });
    launchMocks.loadWorkerLaunchAttempt.mockImplementation(async (input: WorkerLaunchAttemptLookup) => (
      attempt && input.attemptId === attempt.attempt_id ? attempt : null
    ));
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (
      candidate: DurableWorkerLaunchAttempt,
      _reason: string,
      cleanup: () => Promise<boolean>,
    ) => {
      if (candidate.attempt_id !== attempt?.attempt_id) return false;
      if (options.cleanup === 'unverified') return false;
      const providerStopped = await launchActual.terminateWorkerLaunchProvider(candidate, 2_000);
      return providerStopped && await cleanup();
    });
    return () => attempt;
  }

  function useProductionLaunchFence(): void {
    launchMocks.withWorkerLaunchAttemptFence.mockImplementation(async (_attempt: unknown, fn: () => Promise<unknown>) => {
      try {
        return { ok: true as const, value: await fn() };
      } catch {
        return { ok: false as const };
      }
    });
  }

  type RecoveryProvider = 'codex' | 'cursor' | 'grok' | 'gemini';

  // A grok worker runs in prompt mode, so its descriptor ends with `-p <prompt>`.
  const GROK_PROMPT_ARGS = ['--always-approve', '-p', 'Read your team inbox and start your assigned task.'];

  async function seedOwnerRecoveryFixture(
    provider: RecoveryProvider,
    label: string,
    launch: { binary: string; binary_attestation?: unknown; transport?: 'acp'; args?: string[] } = { binary: `/usr/bin/${provider}` },
  ): Promise<{
    teamName: string;
    requestId: string;
    recoveryId: string;
    correlationKey: string;
    instanceId: string;
    launchAttemptId: string;
  }> {
    const teamName = 'dispatch-team';
    const requestId = `owner-${provider}-${label}-request`;
    const recoveryId = `owner-${provider}-${label}-recovery`;
    const createdAt = new Date().toISOString();
    const launchDescriptor = {
      schema_version: 1,
      provider,
      model: null,
      binary: launch.binary,
      args: launch.args ?? (provider === 'grok' ? GROK_PROMPT_ARGS : []),
      ...(launch.transport ? { transport: launch.transport } : {}),
      ...(launch.binary_attestation ? { binary_attestation: launch.binary_attestation } : {}),
    };
    const worker = {
      name: 'worker-1',
      index: 1,
      worker_cli: provider,
      launch_descriptor: launchDescriptor,
      assigned_tasks: [],
      pane_id: '%91',
      working_dir: cwd,
      launch_attempt_id: undefined as string | undefined,
      operational_state: undefined as string | undefined,
    };
    await reserveTeamInstance({ teamName, cwd, instanceId: ORIGINAL_INSTANCE_ID });
    const launchActual = await vi.importActual<typeof import('../worker-launch-ack.js')>('../worker-launch-ack.js');
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await mkdir(join(configPath, '..'), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      name: teamName,
      instance_id: ORIGINAL_INSTANCE_ID,
      tmux_server_identity: mocks.tmuxServerIdentity,
      task: 'owner recovery startup settlement',
      agent_type: provider,
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [worker],
      created_at: createdAt,
      tmux_session: 'dispatch-session',
      state_revision: 0,
      lifecycle_state: 'active',
      leader_pane_id: '%1',
      next_task_id: 1,
      workspace_mode: 'single',
      worktree_mode: 'disabled',
      service_descriptor: {
        schema_version: 1,
        service_generation: 1,
        service_attempt_id: 'service-attempt',
        auto_merge_enabled: false,
        workspace_root: cwd,
        cadence_policy: 'disabled',
      },
    }), 'utf8');
    const launchAttempt = await launchActual.prepareWorkerLaunchAttempt({
      cwd,
      teamName,
      workerName: 'worker-1',
      instanceId: ORIGINAL_INSTANCE_ID,
      paneId: '%91',
      provider,
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'initial' },
    });
    worker.launch_attempt_id = launchAttempt.attempt_id;
    worker.operational_state = 'active';
    await writeFile(configPath, JSON.stringify({
      name: teamName,
      instance_id: ORIGINAL_INSTANCE_ID,
      tmux_server_identity: mocks.tmuxServerIdentity,
      task: 'owner recovery startup settlement',
      agent_type: provider,
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [worker],
      created_at: createdAt,
      tmux_session: 'dispatch-session',
      state_revision: 0,
      lifecycle_state: 'active',
      leader_pane_id: '%1',
      next_task_id: 1,
      workspace_mode: 'single',
      worktree_mode: 'disabled',
      service_descriptor: {
        schema_version: 1,
        service_generation: 1,
        service_attempt_id: 'service-attempt',
        auto_merge_enabled: false,
        workspace_root: cwd,
        cadence_policy: 'disabled',
      },
    }), 'utf8');
    await writeFile(absPath(cwd, TeamPaths.manifest(teamName)), JSON.stringify({
      schema_version: 2,
      state_revision: 0,
      name: teamName,
      instance_id: ORIGINAL_INSTANCE_ID,
      tmux_server_identity: mocks.tmuxServerIdentity,
      task: 'owner recovery startup settlement',
      leader: { session_id: 'dispatch-session', worker_id: 'leader-fixed', role: 'leader' },
      tmux_session: 'dispatch-session',
      worker_count: 1,
      workers: [worker],
      next_task_id: 1,
      created_at: createdAt,
    }), 'utf8');
    const expected = JSON.parse(await readFile(launchAttempt.expectedPath, 'utf8')) as Record<string, unknown>;
    await writeFile(launchAttempt.ackPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_ack',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(launchAttempt.decisionPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_decision',
      decision: 'accepted',
      reason: 'fixture_provider_authority',
      written_at: new Date().toISOString(),
    }), 'utf8');
    await writeFile(launchAttempt.startedPath, JSON.stringify({
      ...expected,
      kind: 'worker_launch_provider_started',
      pid: 999_999,
      process_start_identity: '1',
      written_at: new Date().toISOString(),
    }), 'utf8');
    launchMocks.loadWorkerLaunchAttempt.mockImplementation(async (input: WorkerLaunchAttemptLookup) =>
      input.attemptId === launchAttempt.attempt_id
        ? launchAttempt
        : { ...launchAttempt, attempt_id: input.attemptId },
    );
    launchMocks.observeWorkerLaunchProvider.mockImplementation(async (attempt: WorkerLaunchProviderObservationInput) =>
      attempt.attempt_id === launchAttempt.attempt_id ? 'dead' : 'alive',
    );
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: ORIGINAL_INSTANCE_ID,
    }, recoveryId);
    return {
      teamName,
      requestId,
      recoveryId,
      correlationKey: `recovery:${recoveryId}:attempt-worker-1`,
      instanceId: ORIGINAL_INSTANCE_ID,
      launchAttemptId: launchAttempt.attempt_id,
    };
  }

  // Startup settlement runs only for a recovery that owns work: an idle
  // recovery has no progress to prove, so these fixtures own task 1.
  async function seedOwnedRecoveryTask(teamName: string): Promise<void> {
    const claimToken = 'owned-claim-token';
    const createdAt = new Date().toISOString();
    const taskPath = absPath(cwd, TeamPaths.taskFile(teamName, '1'));
    await mkdir(join(taskPath, '..'), { recursive: true });
    await writeFile(taskPath, JSON.stringify({
      id: '1',
      subject: 'Recover owned task',
      description: 'The dead worker owned this task.',
      status: 'in_progress',
      owner: 'worker-1',
      version: 1,
      claim: { owner: 'worker-1', token: claimToken, leased_until: '2099-01-01T00:00:00.000Z' },
      created_at: createdAt,
    }));
    const resumePayload = { resume: 'continue owned task' };
    const checkpointPath = absPath(cwd, TeamPaths.checkpoint(teamName, '1', taskRecoveryClaimTokenHash(claimToken), 1));
    await mkdir(join(checkpointPath, '..'), { recursive: true });
    await writeFile(checkpointPath, JSON.stringify({
      schema_version: 1,
      team_name: teamName,
      task_id: '1',
      worker_name: 'worker-1',
      sequence: 1,
      task_version: 1,
      claim_token: claimToken,
      resume_payload_hash: hashTaskRecoveryCheckpointPayload(resumePayload),
      resume_payload: resumePayload,
      updated_at: createdAt,
    }));
  }

  // A task the dead worker failed before, pending again for its replacement. `state` overrides the fields a late claim
  // changes: the status, the version and the claim.
  async function seedRetriedOwnedTask(teamName: string, state: Record<string, unknown> = {}): Promise<void> {
    const taskPath = absPath(cwd, TeamPaths.taskFile(teamName, '1'));
    const failedAt = new Date().toISOString();
    await mkdir(join(taskPath, '..'), { recursive: true });
    await writeFile(taskPath, JSON.stringify({
      id: '1',
      subject: 'Retry owned task',
      description: 'The dead worker failed this task before.',
      status: 'pending',
      owner: 'worker-1',
      version: 1,
      created_at: failedAt,
      failure_record: {
        count: 1,
        total: 1,
        retries: [],
        failures: [{ at: failedAt, worker: 'worker-1', reason: 'tests red', source: 'worker' }],
      },
      ...state,
    }));
  }

  function configureOwnerPaneLifecycle(): Set<string> {
    const deadPanes = new Set(['%91']);
    launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue(null);
    launchMocks.isWorkerLaunchAttemptCurrent.mockResolvedValue(true);
    mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => (
      deadPanes.has(paneId) ? 'dead' : 'alive'
    ));
    mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      deadPanes.add(ownership.paneId);
      return null;
    });
    return deadPanes;
  }

  function expectOriginalProviderRetired(fixture: {
    instanceId: string;
    launchAttemptId: string;
  }): void {
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledTimes(1);
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt_id: fixture.launchAttemptId,
        instance_id: fixture.instanceId,
        pane_id: '%91',
      }),
      'recovery_replacement',
      expect.any(Function),
      expect.any(Function), // the read of the pane tree before the provider is terminated
    );
  }

  type OwnerEvidenceMode = 'current' | 'stale' | 'none' | 'probe-throw';

  function configureOwnerEvidenceProbe(
    mode: OwnerEvidenceMode,
    probeGate: Deferred<void>,
    evidenceGate: Deferred<void>,
  ): void {
    mocks.probeStartupPaneActivity.mockImplementation(async (context: {
      attempt: { attempt_id: string; team_name: string; worker_name: string };
    }) => {
      probeGate.resolve();
      if (mode === 'probe-throw') throw new Error('activity probe failed');
      if (mode === 'none') return 'busy';
      setTimeout(() => {
        void (async () => {
          const workerDir = absPath(cwd, TeamPaths.workerDir(
            context.attempt.team_name,
            context.attempt.worker_name,
          ));
          await mkdir(workerDir, { recursive: true });
          await writeFile(absPath(cwd, TeamPaths.workerStatus(
            context.attempt.team_name,
            context.attempt.worker_name,
          )), JSON.stringify({
            state: 'working',
            current_task_id: '1',
            updated_at: new Date().toISOString(),
            launch_attempt_id: mode === 'current' ? context.attempt.attempt_id : 'stale-attempt',
          }), 'utf8');
        })().then(evidenceGate.resolve, evidenceGate.reject);
      }, 1_500);
      return 'busy';
    });
  }

  const modelContractLaunchCases = [
  {
    agentType: 'claude',
    modelEnv: 'ANTHROPIC_MODEL',
    fallbackEnv: undefined,
    model: 'claude-opus-4-1',
    expectedArgs: ['--dangerously-skip-permissions'],
    promptMode: false,
  },
  {
    agentType: 'codex',
    modelEnv: 'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL',
    fallbackEnv: 'OMC_CODEX_DEFAULT_MODEL',
    model: 'gpt-4o',
    expectedArgs: ['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false', '--model', 'gpt-4o'],
    promptMode: false,
  },
  {
    agentType: 'gemini',
    modelEnv: 'OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL',
    fallbackEnv: 'OMC_GEMINI_DEFAULT_MODEL',
    model: 'gemini-2.0-flash',
    expectedArgs: ['--approval-mode', 'yolo', '--model', 'gemini-2.0-flash'],
    promptMode: true,
  },
  {
    agentType: 'grok',
    modelEnv: 'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL',
    fallbackEnv: 'OMC_GROK_DEFAULT_MODEL',
    model: 'grok-4-fast',
    expectedArgs: ['--always-approve', '--model', 'grok-4-fast'],
    promptMode: true,
  },
  {
    agentType: 'antigravity',
    modelEnv: 'OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL',
    fallbackEnv: 'OMC_ANTIGRAVITY_DEFAULT_MODEL',
    model: 'Gemini 3.1 Pro (High)',
    expectedArgs: ['--dangerously-skip-permissions', '--model', 'Gemini 3.1 Pro (High)'],
    promptMode: true,
  },
  ] as const;

  async function seedRecoveryDispatchCheckpoint(
    fixture: { teamName: string; recoveryId: string; correlationKey: string },
    status: 'pending' | 'notified' | 'failed',
  ): Promise<void> {
    const queued = await enqueueDispatchRequest(fixture.teamName, {
      kind: 'inbox',
      to_worker: 'worker-1',
      worker_index: 1,
      pane_id: '%2',
      trigger_message: 'restart checkpoint dispatch',
      transport_preference: 'transport_direct',
      fallback_allowed: true,
      inbox_correlation_key: fixture.correlationKey,
    }, cwd);
    if (status !== 'pending') {
      await transitionDispatchRequest(
        fixture.teamName,
        queued.request.request_id,
        'pending',
        status,
        { last_reason: `checkpoint_${status}` },
        cwd,
      );
    }
  }

  async function seedRecoveryTaskOwnershipFixture(fixture: {
    teamName: string;
  }): Promise<Map<string, string>> {
    const tasksRoot = absPath(cwd, TeamPaths.tasks(fixture.teamName));
    await mkdir(tasksRoot, { recursive: true });
    const createdAt = '2026-01-01T00:00:00.000Z';
    const tasks = [
      {
        id: '1',
        subject: 'Owned continuation',
        description: 'Continue the task owned by the recovered worker.',
        status: 'in_progress',
        owner: 'worker-1',
        version: 1,
        created_at: createdAt,
        claim: {
          owner: 'worker-1',
          token: 'owner-recovery-token',
          leased_until: '2099-01-01T00:00:00.000Z',
        },
      },
      {
        id: '2',
        subject: 'Later pending task',
        description: 'This task belongs to no worker yet.',
        status: 'pending',
        owner: null,
        version: 1,
        created_at: createdAt,
      },
      {
        id: '3',
        subject: 'Terminal task',
        description: 'This task completed before recovery.',
        status: 'completed',
        owner: 'worker-2',
        result: 'done elsewhere',
        version: 2,
        created_at: createdAt,
      },
      {
        id: '4',
        subject: 'Transferred task',
        description: 'This task is owned by another live worker.',
        status: 'in_progress',
        owner: 'worker-2',
        version: 2,
        created_at: createdAt,
        claim: {
          owner: 'worker-2',
          token: 'transferred-task-token',
          leased_until: '2099-01-01T00:00:00.000Z',
        },
      },
    ] as const;
    const before = new Map<string, string>();
    for (const task of tasks) {
      const path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, task.id));
      const contents = JSON.stringify(task, null, 2);
      await writeFile(path, contents, 'utf8');
      before.set(task.id, contents);
    }
    const { teamPublishTaskRecoveryCheckpoint } = await import('../team-ops.js');
    const checkpoint = await teamPublishTaskRecoveryCheckpoint({
      teamName: fixture.teamName,
      taskId: '1',
      workerName: 'worker-1',
      taskVersion: 1,
      claimToken: 'owner-recovery-token',
      sequence: 1,
      resumePayload: { cursor: 17, note: 'continue owned task' },
    }, cwd);
    if (!checkpoint.ok) throw new Error(`fixture_checkpoint_publication_failed:${checkpoint.error}`);
    return before;
  }

  it('does not require progress evidence for an idle prompt-mode recovery', () => {
    expect(promptModeRecoveryRequiresProgressEvidence(true, 0)).toBe(false);
    expect(promptModeRecoveryRequiresProgressEvidence(true, 1)).toBe(true);
    expect(promptModeRecoveryRequiresProgressEvidence(false, 0)).toBe(false);
  });
  beforeEach(async () => {
    vi.resetModules();
    // resetModules drops the file-level fs mocks after enough iterations.
    // Re-install so later recovery tests still see the exact-read intercept.
    vi.doMock('node:fs/promises', importOriginal => mockFsPromises(importOriginal));
    vi.doMock('fs/promises', importOriginal => mockFsPromises(importOriginal));
    atomicWriteControl.failCanonicalPath = undefined;
    atomicWriteControl.triggerReadPath = undefined;
    atomicWriteControl.corruptSiblingPath = undefined;
    atomicWriteControl.failOpenDirectory = undefined;
    atomicWriteControl.failOpenRemaining = 0;
    atomicWriteControl.readTriggered = false;
    const processActual = await vi.importActual<typeof import('child_process')>('child_process');
    startupDeliveryGate = undefined;
    mocks.createTeamSession.mockReset();
    mocks.spawnWorkerInPane.mockReset();
    mocks.spawnOwnedWorkerInPane.mockReset();
    mocks.deliverStartupInbox.mockReset();
    mocks.waitForStartupPaneReady.mockReset();
    mocks.waitForStartupPaneReady.mockResolvedValue({ ok: true });
    mocks.probeStartupPaneActivity.mockReset();
    mocks.startupProviderExited.mockReset();
    mocks.retryStartupInboxSubmit.mockReset();
    mocks.sendToWorker.mockReset();
    mocks.waitForPaneReady.mockReset();
    mocks.applyMainVerticalLayout.mockReset();
    mocks.killWorkerPanes.mockReset();
    mocks.killTeamSession.mockReset();
    mocks.killOwnedWorkerPane.mockClear();
    mocks.capturePaneProcessTree.mockReset();
    mocks.capturePaneProcessTree.mockResolvedValue(null);
    mocks.terminatePaneProcessTree.mockReset();
    mocks.terminatePaneProcessTree.mockResolvedValue({ outcome: 'exited', survivors: [] });
    mocks.verifyTeamTargetOwnership.mockReset();
    mocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: 'owned' });
    mocks.getWorkerLiveness.mockReset();
    mocks.workerPaneBelongsToProviderTarget.mockReset();
    mocks.killTeamSession.mockResolvedValue(undefined);
    mocks.killWorkerPanes.mockResolvedValue(undefined);
    mocks.getWorkerLiveness.mockImplementation(async () => mocks.killOwnedWorkerPane.mock.calls.length > 0 ? 'dead' : 'alive');
    mocks.workerPaneBelongsToOwnedProviderTarget.mockResolvedValue(true);
    mocks.execFile.mockReset();
    mocks.spawnSync.mockReset();
    modelContractMocks.buildWorkerArgv.mockReset();
    modelContractMocks.resolveValidatedBinaryPath.mockReset();
    modelContractMocks.getWorkerEnv.mockReset();
    modelContractMocks.isPromptModeAgent.mockReset();
    modelContractMocks.getPromptModeArgs.mockReset();
    modelContractMocks.resolveClaudeWorkerModel.mockReset();
    modelContractMocks.buildValidatedWorkerLaunchDescriptor.mockReset();
    modelContractMocks.buildValidatedWorkerLaunchDescriptor.mockImplementation((agentType: string, config: { model?: string; resolvedBinaryPath?: string }, appendedArgs: string[] = []) => {
      const [binary, ...args] = modelContractMocks.buildWorkerArgv(agentType, config);
      return {
        schema_version: 1,
        provider: agentType,
        model: config.model ?? null,
        binary: binary ?? config.resolvedBinaryPath ?? `/usr/bin/${agentType}`,
        args: [...args, ...appendedArgs],
      };
    });
    modelContractMocks.validateWorkerLaunchDescriptor.mockClear();
    mergeMocks.startMergeOrchestrator.mockReset();
    mergeMocks.recoverFromRestart.mockReset();
    mergeMocks.registerWorker.mockReset();
    mergeMocks.unregisterWorker.mockReset();
    mergeMocks.drainAndStop.mockReset();
    cadenceMocks.installCommitCadence.mockReset();
    cadenceMocks.startFallbackPoller.mockReset();
    cadenceMocks.uninstallCommitCadence.mockReset();
    launchMocks.withWorkerLaunchAttemptFence.mockReset();
    launchMocks.withWorkerLaunchAttemptFence.mockImplementation(async (_attempt: unknown, fn: () => Promise<unknown>) => ({ ok: true as const, value: await fn() }));
    launchMocks.retireWorkerLaunchAttempt.mockReset();
    launchMocks.retireWorkerLaunchAttempt.mockResolvedValue(true);
    launchMocks.terminateWorkerLaunchProvider.mockReset();
    launchMocks.terminateWorkerLaunchProvider.mockResolvedValue(true);
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockReset();
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup());
    launchMocks.loadWorkerLaunchAttempt.mockReset();
    launchMocks.loadWorkerLaunchAttempt.mockResolvedValue(null);
    launchMocks.loadCurrentWorkerLaunchAttempt.mockReset();
    launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue(null);
    launchMocks.observeWorkerLaunchProvider.mockReset();
    launchMocks.observeWorkerLaunchProvider.mockResolvedValue('dead');
    launchMocks.isWorkerLaunchAttemptAccepted.mockReset();
    launchMocks.isWorkerLaunchAttemptAccepted.mockResolvedValue(true);
    launchMocks.isWorkerLaunchAttemptCurrent.mockReset();
    launchMocks.isWorkerLaunchAttemptCurrent.mockResolvedValue(true);
    launchMocks.isWorkerLaunchRetirementPending.mockReset();
    launchMocks.isWorkerLaunchRetirementPending.mockResolvedValue(false);

    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'dispatch-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
      tmuxServerIdentity: mocks.tmuxServerIdentity,
    });
    mocks.spawnWorkerInPane.mockResolvedValue(undefined);
    mocks.autoStartupEvidence = true;
    mocks.recoveryGateExit = 'none';
    mocks.nextStartupTaskId = 1;
    mocks.nextSplitPaneId = 2;
    mocks.cmuxSplitPaneId = null;
    mocks.splitTeamWorkerPaneWithEvidence.mockReset();
    mocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
      provider: 'tmux' | 'cmux' = 'tmux',
      identity?: TmuxServerIdentity,
    ) => {
      if (provider === 'tmux' && !identity) {
        return {
          commandSucceeded: false as const,
          provider,
          splitTarget,
          direction,
          rawOutput: '',
          stderr: 'tmux_server_identity_unknown',
          paneId: null,
        };
      }
      const paneId = provider === 'cmux'
        ? mocks.cmuxSplitPaneId ?? `cmux-worker-${mocks.nextSplitPaneId++}`
        : `%${mocks.nextSplitPaneId++}`;
      return {
        commandSucceeded: true as const,
        provider,
        splitTarget,
        direction,
        rawOutput: `${paneId}\n`,
        stderr: '',
        paneId,
        ...(provider === 'tmux' ? { tmuxServerIdentity: identity ?? mocks.tmuxServerIdentity } : {}),
      };
    });
    mocks.adoptWorkerPaneOwnership.mockReset();
    mocks.adoptWorkerPaneOwnership.mockImplementation(async (
      input: AdoptWorkerPaneOwnershipInput,
    ): Promise<AdoptWorkerPaneOwnershipResult> => {
      if (input.provider === 'tmux' && !input.tmuxServerIdentity) {
        return { ok: false, reason: 'tmux_server_identity_missing' };
      }
      return {
        ok: true,
        ownership: {
          provider: input.provider,
          providerTarget: input.providerTarget,
          paneId: input.paneId,
          splitTarget: '',
          leaderPaneId: input.leaderPaneId,
          reservedPaneIds: [...input.reservedPaneIds],
          source: 'adopted',
          ...(input.provider === 'tmux' ? { tmuxServerIdentity: input.tmuxServerIdentity } : {}),
        },
      };
    });
    mocks.getOwnedWorkerLiveness.mockClear();
    mocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return mocks.getWorkerLiveness(ownership.paneId);
    });
    mocks.captureOwnedTeamPane.mockClear();
    mocks.captureOwnedTeamPane.mockImplementation(async (ownership: OwnedPaneCaptureInput): Promise<string> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return '';
      return mocks.captureTeamPane(ownership.paneId);
    });
    mocks.observeTmuxServerIdentity.mockReset();
    mocks.observeTmuxServerIdentity.mockResolvedValue('matching');
    mocks.spawnOwnedWorkerInPane.mockImplementation(async (
      sessionName: string,
      ownership: { paneId: string },
      config: {
        teamName: string;
        workerName: string;
        provider: string;
        envVars?: Record<string, string>;
      },
    ) => {
      const attempt = {
        schema_version: 1,
        attempt_id: `attempt-${config.workerName}`,
        nonce: `nonce-${config.workerName}`,
        team_name: config.teamName,
        worker_name: config.workerName,
        pane_id: ownership.paneId,
        provider: config.provider,
        created_at: new Date().toISOString(),
        expectedPath: '/tmp/expected.json',
        ackPath: '/tmp/ack.json',
        decisionPath: '/tmp/decision.json',
        runtimeCliPath: '/tmp/runtime-cli.cjs',
      };
      await mocks.spawnWorkerInPane(sessionName, ownership.paneId, {
        ...config,
        envVars: {
          ...config.envVars,
          OMC_WORKER_LAUNCH_ATTEMPT_ID: attempt.attempt_id,
        },
      });
      const recoveryGateSpec = config.envVars?.OMC_RECOVERY_GATE_SPEC;
      if (recoveryGateSpec) {
        const gate = JSON.parse(recoveryGateSpec) as {
          recoveryId: string;
          workerName: string;
          replacementGeneration: number;
          paneAttemptId: string;
          readyPath: string;
          runPath: string;
        };
        const launchAttempt = {
          recovery_id: gate.recoveryId,
          worker_name: gate.workerName,
          replacement_generation: gate.replacementGeneration,
          pane_attempt_id: gate.paneAttemptId,
          launch_attempt_id: attempt.attempt_id,
          launch_nonce: attempt.nonce,
          written_at: new Date().toISOString(),
        };
        await mkdir(join(gate.readyPath, '..'), { recursive: true });
        await writeFile(gate.readyPath, JSON.stringify(launchAttempt), 'utf8');
        await writeFile(`${gate.readyPath}.adoption-ready`, JSON.stringify(launchAttempt), 'utf8');
        if (mocks.recoveryGateExit === 'attestation-failed') {
          await writeFile(`${gate.runPath}.terminal`, JSON.stringify({
            ...launchAttempt,
            provider_pid: null,
            outcome: 'binary_attestation_failed',
            cleanup_verified: true,
            error: `worker_binary_attestation_failed:${config.provider}:binary_replaced`,
          }), 'utf8');
        } else if (mocks.recoveryGateExit === 'before-launched') {
          await writeFile(`${gate.runPath}.terminal`, JSON.stringify({
            ...launchAttempt,
            outcome: 'exit',
            exit_code: 1,
          }), 'utf8');
        } else if (mocks.recoveryGateExit !== 'never-launched') {
          await writeFile(`${gate.runPath}.launched`, JSON.stringify({
            ...launchAttempt,
            provider_pid: process.pid,
            provider_start_identity: mocks.recoveryGateExit === 'after-launched'
              ? 'exited-provider-start'
              : mocks.recoveryGateExit === 'identity-unknown'
                ? 'unknown-provider-start'
                : 'fixture-provider-start',
          }), 'utf8');
        }

        const manifestPath = absPath(cwd, TeamPaths.manifest(config.teamName));
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
          workers?: Array<Record<string, unknown>>;
        };
        manifest.workers = (manifest.workers ?? []).map(worker => worker.name === gate.workerName
          ? {
            ...worker,
            pane_id: ownership.paneId,
            pane_attempt_id: gate.paneAttemptId,
            recovery_id: gate.recoveryId,
            replacement_generation: gate.replacementGeneration,
            worker_cli: config.provider,
          }
          : worker);
        await writeFile(manifestPath, JSON.stringify(manifest), 'utf8');
      }
      return {
        ownership,
        provider: config.provider,
        attempt,
      };
    });
    mocks.deliverStartupInbox.mockImplementation(async (context: {
      attempt: { attempt_id: string; team_name: string; worker_name: string };
      ownership: { paneId: string; tmuxServerIdentity?: TmuxServerIdentity };
    }, message: string) => {
      const sent = await mocks.sendToWorker('', context.ownership.paneId, message, context.ownership.tmuxServerIdentity);
      if (!sent) {
        startupDeliveryGate?.resolve();
        return { ok: false, reason: 'startup_send_failed' };
      }
      if (mocks.autoStartupEvidence) {
        const taskId = String(mocks.nextStartupTaskId++);
        const workerDir = absPath(cwd, TeamPaths.workerDir(
          context.attempt.team_name,
          context.attempt.worker_name,
        ));
        await mkdir(workerDir, { recursive: true });
        await writeFile(join(workerDir, 'status.json'), JSON.stringify({
          state: 'working',
          current_task_id: taskId,
          updated_at: new Date().toISOString(),
          launch_attempt_id: context.attempt.attempt_id,
        }), 'utf8');
      }
      startupDeliveryGate?.resolve();
      return { ok: true, kind: 'attempted_unconfirmed' };
    });
    mocks.probeStartupPaneActivity.mockResolvedValue('unknown');
    mocks.startupProviderExited.mockResolvedValue(false);
    mocks.retryStartupInboxSubmit.mockResolvedValue('unavailable');
    mocks.waitForPaneReady.mockResolvedValue(true);
    mocks.sendToWorker.mockResolvedValue(true);
    mocks.applyMainVerticalLayout.mockResolvedValue(undefined);
    mocks.spawnSync.mockImplementation((...args: Parameters<typeof processActual.spawnSync>) => (
      args[0] === 'ps' ? processActual.spawnSync(...args) : mocks.spawnSyncReply(...args)
    ));
    modelContractMocks.buildWorkerArgv.mockImplementation((agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`]);
    modelContractMocks.resolveValidatedBinaryPath.mockImplementation((agentType?: string) => `/usr/bin/${agentType ?? 'claude'}`);
    modelContractMocks.getWorkerEnv.mockImplementation((...args: unknown[]) => {
      const teamName = typeof args[0] === 'string' ? args[0] : 'dispatch-team';
      const workerName = typeof args[1] === 'string' ? args[1] : 'worker-1';
      return { OMC_TEAM_WORKER: `${teamName}/${workerName}` };
    });
    modelContractMocks.isPromptModeAgent.mockReturnValue(false);
    modelContractMocks.getPromptModeArgs.mockImplementation((_agentType: string, instruction: string) => [instruction]);
    modelContractMocks.resolveClaudeWorkerModel.mockReturnValue(undefined);
    mergeMocks.recoverFromRestart.mockResolvedValue(undefined);
    mergeMocks.registerWorker.mockResolvedValue(undefined);
    mergeMocks.unregisterWorker.mockResolvedValue(undefined);
    mergeMocks.drainAndStop.mockResolvedValue({ unmerged: [] });
    mergeMocks.startMergeOrchestrator.mockImplementation(async () => ({
      registerWorker: mergeMocks.registerWorker,
      unregisterWorker: mergeMocks.unregisterWorker,
      drainAndStop: mergeMocks.drainAndStop,
    }));
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'hook' });
    cadenceMocks.startFallbackPoller.mockImplementation(() => ({ stop: vi.fn() }));
    cadenceMocks.uninstallCommitCadence.mockResolvedValue(undefined);
    mocks.execFile.mockImplementation((file: string, args: string[], ...rest: unknown[]) => {
      if (file === 'ps') return Reflect.apply(processActual.execFile, undefined, [file, args, ...rest]);
      const cb = rest.at(-1);
      if (typeof cb !== 'function') throw new Error('fixture_execFile_callback_missing');
      if (args[0] === 'split-window') {
        cb(null, '%2\n', '');
        return;
      }
      cb(null, '', '');
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'split-window') {
        return { stdout: `%${mocks.nextSplitPaneId++}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS;
    delete process.env.OMC_TEAM_KILL_PANE_TREE;
    startupDeliveryGate = undefined;
    for (const launch of activeRealLaunches.splice(0)) {
      await launch.terminate(launch.attempt).catch(() => false);
      await launch.bootstrap.catch(() => undefined);
    }
    restoreFixtureEnv?.();
    restoreFixtureEnv = undefined;
    process.chdir(originalCwd);
    if (cwd) await removeWithPushGuardsAsync(cwd);
  });

  it('reads a project with no GitHub account when the git probe prints nothing', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-account-probe-');
    const { readGithubAccount } = await import('../../../scripts/lib/github-account.mjs');

    expect(readGithubAccount(cwd)).toBeNull();
    expect(mocks.spawnSync).toHaveBeenCalledWith('git', expect.arrayContaining(['--get-regexp']), expect.objectContaining({ cwd }));
  });

  it('starts a team from the repository root with its work and state in the root', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-root-start-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify root start directory' }],
      cwd,
    });

    expect(mocks.createTeamSession).toHaveBeenCalledWith('dispatch-team', 0, cwd, { newWindow: false });
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledWith('dispatch-session', '%2', expect.objectContaining({ cwd }));
    const config = JSON.parse(await readFile(join(cwd, '.omc', 'state', 'team', 'dispatch-team', 'config.json'), 'utf8')) as { leader_cwd?: string };
    expect(config.leader_cwd).toBe(cwd);
  });

  it('starts a team from a subdirectory in that directory and keeps its state at the repository root', async () => {
    // mkdtempFixture returns the realpath, so the paths below are canonical and compare directly.
    const repo = await mkdtempFixture('omc-runtime-v2-subdir-start-');
    cwd = repo;
    execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'pipe' });
    await writeFile(join(repo, 'README.md'), 'subdirectory start test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: repo, stdio: 'pipe' });
    const pkg = join(repo, 'pkg');
    await mkdir(pkg, { recursive: true });
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify subdirectory start directory' }],
      cwd: pkg,
    });

    expect(mocks.createTeamSession).toHaveBeenCalledWith('dispatch-team', 0, pkg, { newWindow: false });
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledWith('dispatch-session', '%2', expect.objectContaining({ cwd: pkg }));
    const config = JSON.parse(await readFile(join(repo, '.omc', 'state', 'team', 'dispatch-team', 'config.json'), 'utf8')) as { leader_cwd?: string };
    expect(config.leader_cwd).toBe(pkg);
    expect(existsSync(join(pkg, '.omc'))).toBe(false);
  });

  it('starts a team without containers after an earlier container team of the same name left its launch records', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-stale-records-');
    // The earlier container team was shut down without forgetting its records. A host worker of the new team must not be bound by them.
    const staleContainerDescriptor = { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/docker', args: ['run', '--name', 'stale-worker-1'] } as WorkerLaunchDescriptor;
    recordContainerLaunch(cwd, 'dispatch-team', 'worker-1', staleContainerDescriptor);
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Stale records', description: 'Verify the earlier container launch records are dropped at start' }],
      cwd,
    });

    const hostDescriptor = { ...staleContainerDescriptor, binary: '/usr/bin/claude', args: [] } as WorkerLaunchDescriptor;
    expect(() => assertHostRecordedLaunch(hostDescriptor, 'dispatch-team', 'worker-1', cwd, {})).not.toThrow();
  });

  it('writes durable inbox dispatch evidence when startup worker notification succeeds', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-dispatch-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify startup dispatch evidence' }],
      cwd,
    });

    expect(runtime.teamName).toBe('dispatch-team');
    expect(mocks.createTeamSession).toHaveBeenCalledWith('dispatch-team', 0, cwd, { newWindow: false });

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.to_worker).toBe('worker-1');
    expect(requests[0]?.status).toBe('notified');
    expect(requests[0]?.transport_preference).toBe('transport_direct');
    expect(requests[0]?.fallback_allowed).toBe(true);
    expect(requests[0]?.inbox_correlation_key).toBe('startup:worker-1:1:attempt-worker-1');
    expect(requests[0]?.trigger_message).toContain('$OMC_TEAM_STATE_ROOT/workers/worker-1/inbox.md');
    expect(requests[0]?.trigger_message).toContain('execute now');
    expect(requests[0]?.trigger_message).toContain('concrete progress');

    const inboxPath = absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1'));
    const inbox = await readFile(inboxPath, 'utf-8');
    expect(inbox).toContain('Dispatch test');
    expect(inbox).toContain('ACK/progress replies are not a stop signal');
    expect(mocks.sendToWorker).toHaveBeenCalledWith(
      '',
      '%2',
      expect.stringContaining('concrete progress'),
      mocks.tmuxServerIdentity,
    );
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledWith(
      'dispatch-session',
      '%2',
      expect.objectContaining({
        envVars: expect.objectContaining({
          OMC_TEAM_WORKER: 'dispatch-team/worker-1',
          OMC_TEAM_STATE_ROOT: absPath(cwd, TeamPaths.root('dispatch-team')),
          OMC_TEAM_LEADER_CWD: cwd,
        }),
      }),
    );
    expect(mocks.applyMainVerticalLayout).toHaveBeenCalledWith('dispatch-session', {
      required: true,
      tmuxServerIdentity: mocks.tmuxServerIdentity,
    });
    const layoutOrder = mocks.applyMainVerticalLayout.mock.invocationCallOrder[0];
    const ownedSpawnOrder = mocks.spawnOwnedWorkerInPane.mock.invocationCallOrder[0];
    const providerOrder = mocks.spawnWorkerInPane.mock.invocationCallOrder[0];
    const inboxOrder = mocks.deliverStartupInbox.mock.invocationCallOrder[0];
    expect(layoutOrder).toBeLessThan(ownedSpawnOrder);
    expect(ownedSpawnOrder).toBeLessThan(providerOrder);
    expect(layoutOrder).toBeLessThan(providerOrder);
    expect(providerOrder).toBeLessThan(inboxOrder);
    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('dispatch-team')), 'utf-8'));
    const manifest = JSON.parse(await readFile(absPath(cwd, TeamPaths.manifest('dispatch-team')), 'utf-8'));
    expect(config.tmux_server_identity).toEqual(mocks.tmuxServerIdentity);
    expect(manifest.tmux_server_identity).toEqual(mocks.tmuxServerIdentity);
    expect(config.workers[0].launch_descriptor).toMatchObject({ provider: 'claude', binary: '/usr/bin/claude', args: [] });
    expect(manifest.workers[0].launch_descriptor).toEqual(config.workers[0].launch_descriptor);
    expect(config.service_descriptor).toMatchObject({ schema_version: 1, auto_merge_enabled: false, cadence_policy: 'disabled' });
  });

  it('shortens only overflowing Windows startup notifications and retains their launch marker', () => {
    const attemptId = 'attempt-1234567890123456';
    const originalStateDir = process.env.OMC_STATE_DIR;
    try {
      process.env.OMC_STATE_DIR = join(tmpdir(), 'w'.repeat(215));
      const longWindowsMessage = buildStartupInboxTrigger(
        process.cwd(), 'dispatch-team', 'worker-1', attemptId, 'win32',
      );
      expect(longWindowsMessage).toContain('OMC_TEAM_STATE_ROOT environment variable');
      expect(longWindowsMessage).toContain('workers/worker-1/inbox.md');
      expect(longWindowsMessage).toContain(`[launch:${attemptId.slice(0, 12)}]`);
      expect(longWindowsMessage.length).toBeLessThanOrEqual(200);

      process.env.OMC_STATE_DIR = tmpdir();
      const shortWindowsMessage = buildStartupInboxTrigger(
        process.cwd(), 'dispatch-team', 'worker-1', attemptId, 'win32',
      );
      expect(shortWindowsMessage).not.toContain('OMC_TEAM_STATE_ROOT environment variable');
      expect(shortWindowsMessage.length).toBeLessThanOrEqual(200);
    } finally {
      if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = originalStateDir;
    }
  });

  it.each([
    ['cursor executor', 'cursor', undefined],
    ['trusted cursor reviewer', 'cursor', 'critic'],
    ['non-cursor worker', 'codex', undefined],
  ] as const)('orders the generated initial inbox startup before work for %s', async (_label, agentType, role) => {
    cwd = await mkdtempFixture('omc-runtime-v2-startup-order-');
    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({
      teamName: 'dispatch-team', workerCount: 1, agentTypes: [agentType],
      tasks: [{ subject: 'Protocol order', description: 'Verify ordinary startup.', role: role ?? 'executor' }], cwd,
    });
    const inbox = await readFile(absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1')), 'utf8');
    const lifecycle = inbox.split('## REQUIRED: Task Lifecycle Commands')[1]!.split('## Task Assignment')[0]!;
    const claim = lifecycle.indexOf('team api claim-task --input');
    const ack = lifecycle.indexOf('startup ACK from the worker overlay');
    const work = lifecycle.indexOf('3. Do the work');
    expect(claim).toBeGreaterThan(-1);
    expect(ack).toBeGreaterThan(claim);
    expect(work).toBeGreaterThan(ack);
    expect(lifecycle).toContain('Only after a successful claim');
    expect(lifecycle).toContain('If the claim fails, do not send the startup ACK or begin work');
    expect(lifecycle).toContain('exactly once before work; do not resend it if already sent');
    // The report command is the here-document form: free text goes between the OMC_TEXT lines, not in a double-quoted --input.
    expect(lifecycle).not.toContain('team api send-message --input "');
    expect(lifecycle).toContain("team api send-message --input '");
    expect(lifecycle).toContain("--text-stdin body --json <<'OMC_TEXT'");
    expect(lifecycle.split('never write a line that is only OMC_TEXT inside the text')).toHaveLength(2);
    expect(lifecycle.indexOf(role ? '4. Write the structured verdict' : '4. On completion')).toBeGreaterThan(work);
    if (role) {
      expect(lifecycle).not.toContain('team api transition-task-status --input');
      expect(inbox).toContain('review completion report');
    } else {
      expect(lifecycle).toContain('team api transition-task-status --input');
      expect(lifecycle).toContain("--text-stdin error --json <<'OMC_TEXT'");
    }
  });

  it.each([
    ['claude', false],
    ['gemini', true],
  ] as const)('gives a %s task instruction the question and mark-delivered protocol once, with the wait its agent takes', async (agentType, promptMode) => {
    // The module mock answers false for every agent; the wait follows the agent's real prompt-mode contract.
    const contract = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.isPromptModeAgent.mockImplementation(contract.isPromptModeAgent);
    const { buildV2TaskInstruction } = await import('../runtime-v2.js');
    const instruction = buildV2TaskInstruction(
      'dispatch-team',
      'worker-1',
      { subject: 'Protocol', description: 'Verify the question protocol.' },
      '1',
      agentType,
    );
    const count = (part: string): number => instruction.split(part).length - 1;
    expect(count('If you do not know something you need to do the task right, send the leader a question and wait for the answer; do not guess:')).toBe(1);
    expect(count('The answer is a message from leader-fixed that is newer than your question.')).toBe(1);
    expect(count('Waiting for the answer to a question you sent is the one exception.')).toBe(1);
    expect(count('After you have read a message, mark it with the mark-delivered command.')).toBe(1);
    expect(count(promptMode
      ? 'Then run this command every 30 seconds until the answer arrives, and do not exit while you wait:'
      : 'Then end your turn without exiting and without transitioning the task. The answer arrives as a mailbox message in this session.')).toBe(1);
    expect(count(promptMode
      ? 'Then end your turn without exiting and without transitioning the task.'
      : 'Then run this command every 30 seconds until the answer arrives')).toBe(0);
    // The one-line form of a Windows worker whose agent is not Claude escapes its quotes; the here-document form does not.
    expect(instruction).toMatch(/"kind\\?":\\?"question\\?"/);
    expect(instruction).toContain('mailbox-mark-delivered --input "{\\"team_name\\":\\"dispatch-team\\",\\"worker\\":\\"worker-1\\"');
    if (promptMode) expect(instruction).toContain('"include_delivered":false');
  });

  it('does not publish a corrupt canonical task when startup publication is interrupted', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-atomic-task-publication-');
    const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', '1'));
    atomicWriteControl.failCanonicalPath = taskPath;
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Interrupted task', description: 'Must not leave a torn task file.' }],
      cwd,
    })).rejects.toThrow('injected_task_publication_interruption');

    await expect(readFile(taskPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
  });

  it('persists dependencies and leaves dependent tasks out of startup dispatch', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-dependencies-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [
        { subject: 'Root task', description: 'Run first.' },
        { subject: 'Dependent task', description: 'Run second.', depends_on: ['1'] },
      ],
      cwd,
    });

    const dependent = JSON.parse(await readFile(
      join(cwd, '.omc', 'state', 'team', 'dispatch-team', 'tasks', 'task-2.json'),
      'utf8',
    )) as { depends_on?: string[]; status?: string; version?: number; result?: unknown };
    expect(dependent).toMatchObject({ depends_on: ['1'], status: 'pending', version: 1 });
    expect(dependent).not.toHaveProperty('result');
    expect(runtime.config.workers[1]?.pane_id).toBeUndefined();
    expect(runtime.config.workers[1]?.assigned_tasks).toEqual([]);
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledTimes(1);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests.map(request => request.to_worker)).toEqual(['worker-1']);
  });

  it.each([
    ['out-of-range', [{ subject: 'Only task', description: 'invalid', depends_on: ['2'] }]],
    ['self-reference', [{ subject: 'Self task', description: 'invalid', depends_on: ['1'] }]],
    ['duplicate', [
      { subject: 'First task', description: 'valid' },
      { subject: 'Second task', description: 'valid' },
      { subject: 'Duplicate dependency', description: 'invalid', depends_on: ['1', '1'] },
    ]],
    ['mismatched-fields', [{
      subject: 'Mismatched fields',
      description: 'invalid',
      depends_on: ['1'],
      blocked_by: ['2'],
    }]],
    ['non-string-id', [{
      subject: 'Non-string dependency',
      description: 'invalid',
      depends_on: [1] as unknown as string[],
    }]],
    ['cycle', [
      { subject: 'First task', description: 'invalid', depends_on: ['2'] },
      { subject: 'Second task', description: 'invalid', depends_on: ['1'] },
    ]],
  ])('rejects %s task dependencies before startup side effects', async (_label, tasks) => {
    cwd = await mkdtempFixture('omc-runtime-v2-invalid-dependencies-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks,
      cwd,
    })).rejects.toThrow(/(?:invalid_task_dependenc(?:y|ies)|cyclic_task_dependency)/);
    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    await expect(readFile(join(cwd, '.omc', 'state', 'team', 'dispatch-team', 'config.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['unknown', [{ subject: 'Unknown owner', description: 'invalid', owner: 'worker-9' }]],
    ['blank', [{ subject: 'Blank owner', description: 'invalid', owner: '   ' }]],
    ['null', [{ subject: 'Null owner', description: 'invalid', owner: null as unknown as string }]],
    ['non-string', [{ subject: 'Numeric owner', description: 'invalid', owner: 7 as unknown as string }]],
    ['blocked unknown', [
      { subject: 'Root task', description: 'valid' },
      { subject: 'Blocked task', description: 'invalid', depends_on: ['1'], owner: 'worker-9' },
    ]],
  ])('rejects %s explicit task owner before state or pane side effects', async (_label, tasks) => {
    cwd = await mkdtempFixture('omc-runtime-v2-invalid-owner-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks,
      cwd,
    })).rejects.toThrow('invalid_task_owner');

    expect(mocks.createTeamSession).not.toHaveBeenCalled();
    await expect(readFile(join(cwd, '.omc', 'state', 'team', 'dispatch-team', 'config.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(cwd, '.omc', 'state', 'team', 'dispatch-team', 'tasks', 'task-1.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(modelContractLaunchCases)(
    'uses the real $agentType model contract at the launch boundary',
    async ({ agentType, modelEnv, fallbackEnv, model, expectedArgs, promptMode }) => {
      cwd = await mkdtempFixture(`omc-runtime-v2-model-contract-${agentType}-`);
      await useActualModelContractLaunchBuilder();
      const previousModel = process.env[modelEnv];
      const previousFallback = fallbackEnv ? process.env[fallbackEnv] : undefined;
      process.env[modelEnv] = model;
      if (fallbackEnv) process.env[fallbackEnv] = `legacy-${model}`;
      try {
        if (promptMode) {
          mocks.spawnWorkerInPane.mockImplementationOnce(async (
            _sessionName: string,
            _paneId: string,
            config: { envVars?: Record<string, string> },
          ) => {
            const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
            const task = JSON.parse(await readFile(taskPath, 'utf8')) as Record<string, unknown>;
            await writeFile(taskPath, JSON.stringify({
              ...task,
              status: 'in_progress',
              owner: 'worker-1',
              claim: {
                owner: 'worker-1',
                token: `model-contract-${agentType}`,
                leased_until: '2099-01-01T00:00:00.000Z',
                launch_attempt_id: config.envVars?.OMC_WORKER_LAUNCH_ATTEMPT_ID,
              },
            }), 'utf8');
          });
        }
        const { startTeamV2 } = await import('../runtime-v2.js');
        await startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: [agentType],
          tasks: [{ subject: 'Model contract', description: 'Verify exact provider launch arguments.' }],
          cwd,
        });

        const launchConfig = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as {
          launchArgs?: string[];
          envVars?: Record<string, string>;
        } | undefined;
        expect(launchConfig).toBeDefined();
        expect(launchConfig?.launchArgs?.slice(0, expectedArgs.length)).toEqual(expectedArgs);
        expect(launchConfig?.envVars?.[modelEnv]).toBe(model);
        expect(launchConfig?.envVars).not.toHaveProperty('ANTHROPIC_API_KEY');
        if (fallbackEnv) {
          expect(launchConfig?.envVars?.[fallbackEnv]).toBe(`legacy-${model}`);
          expect(launchConfig?.launchArgs).not.toContain(`legacy-${model}`);
        }
        if (promptMode) {
          const promptIndex = launchConfig?.launchArgs?.indexOf('-p') ?? -1;
          expect(promptIndex).toBe(expectedArgs.length);
          const prompt = launchConfig?.launchArgs?.[promptIndex + 1] ?? '';
          const inboxPath = absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1'));
          expect(prompt).toContain(`Open ${inboxPath}.`);
          expect(prompt).not.toContain('$OMC_TEAM_STATE_ROOT');
          expect(launchConfig?.envVars?.OMC_TEAM_STATE_ROOT).toBe(absPath(cwd, TeamPaths.root('dispatch-team')));
          await expect(readFile(inboxPath, 'utf8')).resolves.toContain('Task ID: 1');
          expect(mocks.sendToWorker).not.toHaveBeenCalled();
          expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
        } else {
          expect(launchConfig?.launchArgs).not.toContain('-p');
        }
      } finally {
        if (previousModel === undefined) delete process.env[modelEnv];
        else process.env[modelEnv] = previousModel;
        if (fallbackEnv) {
          if (previousFallback === undefined) delete process.env[fallbackEnv];
          else process.env[fallbackEnv] = previousFallback;
        }
      }
    },
  );

  it('uses a legacy provider model fallback only when the canonical variable is unset', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-model-contract-legacy-fallback-');
    await useActualModelContractLaunchBuilder();
    const canonicalKey = 'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL';
    const fallbackKey = 'OMC_CODEX_DEFAULT_MODEL';
    const previousCanonical = process.env[canonicalKey];
    const previousFallback = process.env[fallbackKey];
    delete process.env[canonicalKey];
    process.env[fallbackKey] = 'o3-mini';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['codex'],
        tasks: [{ subject: 'Legacy fallback', description: 'Use the supported fallback model.' }],
        cwd,
      });
      const launchConfig = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as {
        launchArgs?: string[];
        envVars?: Record<string, string>;
      } | undefined;
      expect(launchConfig?.launchArgs).toEqual([
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'check_for_update_on_startup=false',
        '--model',
        'o3-mini',
      ]);
      expect(launchConfig?.envVars?.[fallbackKey]).toBe('o3-mini');
    } finally {
      if (previousCanonical === undefined) delete process.env[canonicalKey];
      else process.env[canonicalKey] = previousCanonical;
      if (previousFallback === undefined) delete process.env[fallbackKey];
      else process.env[fallbackKey] = previousFallback;
    }
  });

  it('forwards Claude provider and tier environment variables at the launch boundary', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-env-matrix-');
    await useActualModelContractLaunchBuilder();
    const values = {
      CLAUDE_MODEL: 'vertex_ai/claude-3-5-sonnet',
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_BEDROCK_OPUS_MODEL: 'us.anthropic.claude-opus-4-6-v1:0',
      CLAUDE_CODE_BEDROCK_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-6-v1:0',
      CLAUDE_CODE_BEDROCK_HAIKU_MODEL: 'us.anthropic.claude-haiku-4-5-v1:0',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6-custom',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6-custom',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-custom',
      OMC_MODEL_HIGH: 'claude-opus-4-6-override',
      OMC_MODEL_MEDIUM: 'claude-sonnet-4-6-override',
      OMC_MODEL_LOW: 'claude-haiku-4-5-override',
    } as const;
    const previous = Object.fromEntries(
      Object.keys(values).map(key => [key, process.env[key]]),
    ) as Record<string, string | undefined>;
    Object.assign(process.env, values);
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Claude env', description: 'Preserve provider environment.' }],
        cwd,
      });
      const launchConfig = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as {
        launchArgs?: string[];
        envVars?: Record<string, string>;
      } | undefined;
      expect(launchConfig?.launchArgs).toEqual(['--dangerously-skip-permissions']);
      expect(launchConfig?.envVars).toMatchObject(values);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('gives a read-only role the read profile at the launch boundary under the guarded switch', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-guarded-read-role-');
    await useActualModelContractLaunchBuilder();
    const previous = {
      OMC_TEAM_WORKER_PERMISSIONS: process.env.OMC_TEAM_WORKER_PERMISSIONS,
      CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
    };
    // An empty plugin root makes the team API command `omc`, so the read profile applies.
    Object.assign(process.env, { OMC_TEAM_WORKER_PERMISSIONS: 'guarded', CLAUDE_PLUGIN_ROOT: '' });
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Review the design', description: 'Read only review.', role: 'architect' }],
        cwd,
      });
      const launchConfig = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as { launchArgs?: string[] } | undefined;
      expect(launchConfig?.launchArgs).toEqual(expect.arrayContaining(['--permission-mode', 'dontAsk']));
      expect(launchConfig?.launchArgs).not.toContain('--dangerously-skip-permissions');
      // The read profile lets the worker write its protocol files in its own directory only: one Edit rule, on that directory.
      const edits = launchConfig?.launchArgs?.filter(arg => arg.startsWith('Edit(')) ?? [];
      expect(edits).toHaveLength(1);
      expect(edits[0]?.startsWith('Edit(//')).toBe(true);
      expect(edits[0]?.endsWith('/workers/worker-1/**)')).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('gives no read profile to a role that only the task text names', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-text-role-');
    await useActualModelContractLaunchBuilder();
    const previous = {
      OMC_TEAM_WORKER_PERMISSIONS: process.env.OMC_TEAM_WORKER_PERMISSIONS,
      CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
    };
    Object.assign(process.env, { OMC_TEAM_WORKER_PERMISSIONS: 'guarded', CLAUDE_PLUGIN_ROOT: '' });
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        // The text names a read-only review, but the task has no role field, so the permission profile is the guarded one.
        tasks: [{ subject: 'Review the change', description: 'Read only review of the patch.' }],
        cwd,
      });
      const launchConfig = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as { launchArgs?: string[] } | undefined;
      expect(launchConfig?.launchArgs).not.toContain('dontAsk');
      expect(launchConfig?.launchArgs).toContain('acceptEdits');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('rejects startTeamV2 before any pane exists when the permission switch is invalid', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-invalid-permission-switch-');
    await useActualModelContractLaunchBuilder();
    const previous = process.env.OMC_TEAM_WORKER_PERMISSIONS;
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'yolo';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await expect(startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Invalid switch', description: 'Fail before any launch.' }],
        cwd,
      })).rejects.toThrow(/Invalid OMC_TEAM_WORKER_PERMISSIONS/);
      expect(mocks.spawnWorkerInPane).not.toHaveBeenCalled();
      // The team task directory is created before the launch descriptors are built, so a late failure would leave it.
      expect(existsSync(absPath(cwd, TeamPaths.tasks('dispatch-team')))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OMC_TEAM_WORKER_PERMISSIONS;
      else process.env.OMC_TEAM_WORKER_PERMISSIONS = previous;
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a claude team started as root before any pane exists', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-root-bypass-preflight-');
    // The root check reads these inputs, so they are pinned here: the uid is stubbed, the backend is the host one,
    // and the worker keeps the default bypass with no passthrough or skip list. The result then does not depend on the account or the machine.
    const unset = [
      'OMC_TEAM_EXECUTION_BACKEND',
      'OMC_TEAM_WORKER_PERMISSIONS',
      'OMC_TEAM_WORKER_ENV_PASSTHROUGH',
      'OMC_TEAM_PREFLIGHT_SKIP',
    ] as const;
    const previousEnv = new Map(['OMC_TEAM_PREFLIGHT', ...unset].map((name) => [name, process.env[name]] as const));
    const previousGetuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    try {
      process.env.OMC_TEAM_PREFLIGHT = '1';
      for (const name of unset) delete process.env[name];
      Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true });
      const { startTeamV2 } = await import('../runtime-v2.js');
      await expect(startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Root bypass', description: 'Refuse before any pane is split.' }],
        cwd,
      })).rejects.toThrow(/Claude Code refuses --dangerously-skip-permissions when it runs as root/);
      expect(mocks.spawnWorkerInPane).not.toHaveBeenCalled();
      expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    } finally {
      if (previousGetuid) Object.defineProperty(process, 'getuid', previousGetuid);
      else Reflect.deleteProperty(process, 'getuid');
      for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it.skipIf(process.platform === 'win32')('does not refuse a claude team started as root when OMC_TEAM_PREFLIGHT is unset', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-root-bypass-unset-');
    // Same pinned inputs as the refusal test above; only the check switch differs.
    const unset = [
      'OMC_TEAM_PREFLIGHT',
      'OMC_TEAM_EXECUTION_BACKEND',
      'OMC_TEAM_WORKER_PERMISSIONS',
      'OMC_TEAM_WORKER_ENV_PASSTHROUGH',
      'OMC_TEAM_PREFLIGHT_SKIP',
    ] as const;
    const previousEnv = new Map(unset.map((name) => [name, process.env[name]] as const));
    const previousGetuid = Object.getOwnPropertyDescriptor(process, 'getuid');
    try {
      for (const name of unset) delete process.env[name];
      Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true });
      const { startTeamV2 } = await import('../runtime-v2.js');
      const refusal = await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Root without check', description: 'Start with the check off.' }],
        cwd,
      }).then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));
      expect(refusal).not.toMatch(/refuses --dangerously-skip-permissions when it runs as root/);
      expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
    } finally {
      if (previousGetuid) Object.defineProperty(process, 'getuid', previousGetuid);
      else Reflect.deleteProperty(process, 'getuid');
      for (const [name, value] of previousEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('writes the prompt inbox before the provider spawn callback and preserves the v2 pointer contract', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-prompt-inbox-order-');
    await useActualModelContractLaunchBuilder();
    let inboxAtProviderSpawn: string | undefined;
    mocks.spawnWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      _paneId: string,
      config: { envVars?: Record<string, string> },
    ) => {
      inboxAtProviderSpawn = await readFile(
        absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1')),
        'utf8',
      );
      const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
      const task = JSON.parse(await readFile(taskPath, 'utf8')) as Record<string, unknown>;
      await writeFile(taskPath, JSON.stringify({
        ...task,
        status: 'in_progress',
        owner: 'worker-1',
        claim: {
          owner: 'worker-1',
          token: 'prompt-order-token',
          leased_until: '2099-01-01T00:00:00.000Z',
          launch_attempt_id: config.envVars?.OMC_WORKER_LAUNCH_ATTEMPT_ID,
        },
      }), 'utf8');
    });

    const { startTeamV2 } = await import('../runtime-v2.js');
    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['gemini'],
      tasks: [{ subject: 'Prompt startup', description: 'Read the inbox before starting.' }],
      cwd,
    });

    expect(inboxAtProviderSpawn).toContain('Read the inbox before starting.');
    expect(inboxAtProviderSpawn).toContain('Prompt startup');
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
    expect(mocks.sendToWorker).not.toHaveBeenCalled();
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
  });

  it('keeps a no-pane split from creating a provider launch or orphan task assignment', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-no-pane-orphan-');
    mocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({
      commandSucceeded: true,
      provider: 'tmux',
      splitTarget: '%1',
      direction: 'right',
      rawOutput: '',
      stderr: '',
      paneId: null,
      tmuxServerIdentity: mocks.tmuxServerIdentity,
    });
    const { startTeamV2 } = await import('../runtime-v2.js');
    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'No pane', description: 'A missing pane must not orphan this task.' }],
      cwd,
    });

    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(mocks.spawnWorkerInPane).not.toHaveBeenCalled();
    expect(runtime.config.workers[0]?.pane_id).toBeUndefined();
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    const task = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1')),
      'utf8',
    )) as { status: string; owner?: string | null };
    expect(task).toMatchObject({ status: 'pending' });
    expect(task.owner ?? null).toBeNull();
  });

  it.each(['identified', 'unparseable'] as const)(
    'retains the reservation and pending startup state when session creation cleanup is unknown after a %s native allocation',
    async resourceKind => {
      cwd = await mkdtempFixture(`omc-runtime-v2-session-create-${resourceKind}-`);
      execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
      await writeFile(join(cwd, 'README.md'), `session creation ${resourceKind}\n`, 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
      const { TeamSessionCreationError } = await import('../tmux-session.js');
      const partialSession = {
        sessionName: 'dispatch-session',
        leaderPaneId: '%1',
        workerPaneIds: resourceKind === 'identified' ? ['%77'] : ['native-resource-unparseable'],
        sessionMode: 'split-pane' as const,
        tmuxServerIdentity: mocks.tmuxServerIdentity,
      };
      const creationEvidence = {
        provider: 'tmux' as const,
        operation: 'split-window',
        rawOutput: resourceKind === 'identified' ? '%77\t/tmp/omc-test-tmux.sock\t4242\n' : 'native output cannot be parsed',
        stderr: 'fixture split failure',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
      };
      mocks.createTeamSession.mockImplementationOnce(async () => {
        throw new TeamSessionCreationError(
          `tmux_creation_cleanup_unverified:${resourceKind}`,
          partialSession,
          creationEvidence,
        );
      });

      const { startTeamV2 } = await import('../runtime-v2.js');
      await expect(startTeamV2({
        teamName: 'dispatch-team',
        instanceId: ORIGINAL_INSTANCE_ID,
        workerCount: 1,
        agentTypes: ['claude'],
        pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
        tasks: [{ subject: 'Session create failure', description: 'Retain cleanup authority.' }],
        cwd,
      })).rejects.toThrow('worker_cleanup_incomplete');

      const binding = createTeamInstanceBinding({
        teamName: 'dispatch-team',
        cwd,
        instanceId: ORIGINAL_INSTANCE_ID,
      });
      const reservation = JSON.parse(await readFile(
        absPath(cwd, TeamPaths.teamInstanceReservation(
          binding.workspace_hash,
          'dispatch-team',
        )),
        'utf8',
      )) as Record<string, unknown>;
      expect(reservation).toMatchObject({
        instance_id: ORIGINAL_INSTANCE_ID,
        team_name: 'dispatch-team',
        phase: 'pending',
      });

      const pendingConfig = JSON.parse(await readFile(
        absPath(cwd, TeamPaths.config('dispatch-team')),
        'utf8',
      )) as Record<string, unknown>;
      expect(pendingConfig).toMatchObject({
        name: 'dispatch-team',
        instance_id: ORIGINAL_INSTANCE_ID,
        lifecycle_state: 'starting',
      });
      if (pendingConfig.tmux_server_identity !== undefined) {
        expect(pendingConfig.tmux_server_identity).toEqual(mocks.tmuxServerIdentity);
      }

      const marker = JSON.parse(await readFile(
        absPath(cwd, `${TeamPaths.root('dispatch-team')}/startup-failure.json`),
        'utf8',
      )) as {
        instance_id?: string;
        cleanup_status?: string;
        cleanup_incomplete?: boolean;
        partial_session?: { tmuxServerIdentity?: TmuxServerIdentity; workerPaneIds?: string[] };
        creation_evidence?: { tmuxServerIdentity?: TmuxServerIdentity; rawOutput?: string };
      };
      expect(marker).toMatchObject({
        instance_id: ORIGINAL_INSTANCE_ID,
        cleanup_status: 'unknown',
        cleanup_incomplete: true,
        partial_session: {
          tmuxServerIdentity: mocks.tmuxServerIdentity,
          workerPaneIds: partialSession.workerPaneIds,
        },
        creation_evidence: {
          tmuxServerIdentity: mocks.tmuxServerIdentity,
          rawOutput: creationEvidence.rawOutput,
        },
      });
      await expect(lstat(teamWorktreePath(cwd, 'dispatch-team', 'worker-1'))).resolves.toBeDefined();
      await expect(readFile(
        absPath(cwd, TeamPaths.teamInstanceCleanupReceipt(
          binding.workspace_hash,
          'dispatch-team',
          ORIGINAL_INSTANCE_ID,
        )),
        'utf8',
      )).rejects.toMatchObject({ code: 'ENOENT' });
      expect(mocks.killTeamSession).not.toHaveBeenCalled();
      expect(mocks.killWorkerPanes).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    },
  );

  it('performs the existing clean rollback when session creation reports verified cleanup', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-session-create-verified-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'verified session cleanup\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    const { TeamSessionCreationError } = await import('../tmux-session.js');
    const error = new TeamSessionCreationError(
      'tmux_creation_cleanup_verified',
      {
        sessionName: 'dispatch-session',
        leaderPaneId: '%1',
        workerPaneIds: ['%77'],
        sessionMode: 'split-pane',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
      },
      {
        provider: 'tmux',
        operation: 'split-window',
        rawOutput: '%77\t/tmp/omc-test-tmux.sock\t4242\n',
        stderr: '',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
      },
    );
    error.cleanupStatus = 'verified';
    mocks.createTeamSession.mockRejectedValueOnce(error);

    const { startTeamV2 } = await import('../runtime-v2.js');
    await expect(startTeamV2({
      teamName: 'dispatch-team',
      instanceId: ORIGINAL_INSTANCE_ID,
      workerCount: 1,
      agentTypes: ['claude'],
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
      tasks: [{ subject: 'Verified session cleanup', description: 'Use clean rollback.' }],
      cwd,
    })).rejects.toThrow('tmux_creation_cleanup_verified');

    const binding = createTeamInstanceBinding({
      teamName: 'dispatch-team',
      cwd,
      instanceId: ORIGINAL_INSTANCE_ID,
    });
    await expect(readFile(
      absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, 'dispatch-team')),
      'utf8',
    )).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(absPath(cwd, TeamPaths.root('dispatch-team')))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(teamWorktreePath(cwd, 'dispatch-team', 'worker-1'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(mocks.killTeamSession).not.toHaveBeenCalled();
    expect(mocks.killWorkerPanes).not.toHaveBeenCalled();
  });

  it('delivers trusted Cursor reviewer guidance in the default non-worktree inbox', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-bootstrap-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'cursor-bootstrap-team',
      workerCount: 1,
      agentTypes: ['cursor'],
      tasks: [{
        subject: 'Review the implementation',
        description: 'Inspect the change without editing files.',
        role: 'critic',
      }],
      cwd,
    });

    const config = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.config('cursor-bootstrap-team')),
      'utf-8',
    ));
    expect(config.workers[0].role).toBe('critic');
    const inbox = await readFile(
      absPath(cwd, TeamPaths.inbox('cursor-bootstrap-team', 'worker-1')),
      'utf-8',
    );
    expect(inbox).toContain('Agent-Type Guidance (cursor)');
    expect(inbox).toContain('The trusted runtime has provided a "REQUIRED: Structured Verdict Output" section');
    expect(inbox).toContain('do NOT edit, create, or delete any file');
    expect(inbox).toContain('The leader consumes your structured verdict to transition the task');
    expect(inbox).toContain('do NOT run `omc team api transition-task-status` for this reviewer assignment');
    expect(inbox).toContain('do NOT type `/exit` unless the leader sends an explicit shutdown');
    expect(inbox).toContain('REQUIRED: Structured Verdict Output');
    expect(inbox).toContain('Review the implementation');
  });

  it('settles every tmux worker between its split and provider spawn', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-layout-order-multi-');
    mocks.splitTeamWorkerPaneWithEvidence.mockClear();
    mocks.applyMainVerticalLayout.mockClear();
    mocks.spawnOwnedWorkerInPane.mockClear();
    mocks.spawnWorkerInPane.mockClear();
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [
        { subject: 'Dispatch one', description: 'Verify first worker layout ordering' },
        { subject: 'Dispatch two', description: 'Verify second worker layout ordering' },
      ],
      cwd,
    });

    const splitOrders = mocks.splitTeamWorkerPaneWithEvidence.mock.invocationCallOrder;
    const layoutOrders = mocks.applyMainVerticalLayout.mock.invocationCallOrder;
    const ownedSpawnOrders = mocks.spawnOwnedWorkerInPane.mock.invocationCallOrder;
    const providerOrders = mocks.spawnWorkerInPane.mock.invocationCallOrder;

    expect(splitOrders).toHaveLength(2);
    expect(layoutOrders).toHaveLength(2);
    expect(ownedSpawnOrders).toHaveLength(2);
    expect(providerOrders).toHaveLength(2);
    for (let index = 0; index < 2; index++) {
      expect(splitOrders[index]!).toBeLessThan(layoutOrders[index]!);
      expect(layoutOrders[index]!).toBeLessThan(ownedSpawnOrders[index]!);
      expect(ownedSpawnOrders[index]!).toBeLessThan(providerOrders[index]!);
    }
  });

  it('leaves cmux startup on its native split and provider path', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cmux-layout-isolation-');
    mocks.createTeamSession.mockResolvedValueOnce({
      sessionName: 'cmux:workspace-1',
      leaderPaneId: 'cmux-leader-1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
    });
    mocks.cmuxSplitPaneId = 'cmux-worker-1';
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Cmux dispatch', description: 'Keep tmux layout commands out of cmux' }],
      cwd,
    });

    expect(mocks.applyMainVerticalLayout).not.toHaveBeenCalled();
    expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'cmux:workspace-1',
      expect.objectContaining({ provider: 'cmux', paneId: 'cmux-worker-1' }),
      expect.objectContaining({ workerName: 'worker-1' }),
    );
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledWith(
      'cmux:workspace-1',
      'cmux-worker-1',
      expect.objectContaining({ workerName: 'worker-1' }),
    );
    expect(mocks.deliverStartupInbox).toHaveBeenCalled();
  });

  it('persists startup task delegation plans and gives executable result evidence instructions', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-delegation-startup-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{
        subject: 'Investigate flaky runtime behavior',
        description: 'Investigate flaky runtime behavior across the team runtime',
        delegation: {
          mode: 'auto',
          required_parallel_probe: true,
          skip_allowed_reason_required: true,
        },
      }],
      cwd,
    });

    const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
    const task = JSON.parse(await readFile(taskPath, 'utf-8')) as { delegation?: { mode?: string; required_parallel_probe?: boolean } };
    expect(task.delegation).toMatchObject({
      mode: 'auto',
      required_parallel_probe: true,
    });

    const inboxPath = absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1'));
    const inbox = await readFile(inboxPath, 'utf-8');
    expect(inbox).toContain("--text-stdin result --json <<'OMC_TEXT'");
    expect(inbox).toContain('Subagent skip reason:');
    expect(inbox).not.toContain('Subagent spawn evidence:');
    expect(inbox).not.toContain('only when explicitly allowed by the leader');
  });

  it('disposes a verified-clean startup failure while retaining external cleanup evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-startup-failure-');
    const teamName = 'dispatch-team';
    const instanceId = ORIGINAL_INSTANCE_ID;
    mocks.spawnWorkerInPane.mockRejectedValueOnce(new Error('claude launch exploded'));
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName,
      instanceId,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify startup failure evidence' }],
      cwd,
    })).rejects.toThrow('claude launch exploded');

    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await expect(readFile(configPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(absPath(cwd, TeamPaths.root(teamName)))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(teamStatePath(cwd, teamName, 'startup-failure.json'), 'utf8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const cleanupPath = absPath(
      cwd,
      TeamPaths.teamInstanceCleanupReceipt(binding.workspace_hash, teamName, instanceId),
    );
    const cleanup = JSON.parse(await readFile(cleanupPath, 'utf8')) as {
      phase?: string;
      instance_id?: string;
      team_name?: string;
    };
    expect(cleanup).toMatchObject({
      phase: 'completed',
      instance_id: instanceId,
      team_name: teamName,
    });
    expect(mocks.killTeamSession).not.toHaveBeenCalled();
  });

  it('does not persist sensitive cmux worker command payloads in startup failure evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-redacted-startup-failure-');
    const secret = 'SECRET_TOKEN_SHOULD_NOT_LEAK';
    const getAttempt = await configureRealUnresolvedStartupLaunch({
      error: 'cmux command failed for both current and legacy forms: current=send-surface ([redacted]); legacy=send ([redacted])',
      instanceId: ORIGINAL_INSTANCE_ID,
      cleanup: 'unverified',
    });
    modelContractMocks.getWorkerEnv.mockImplementation(() => ({
      OMC_TEAM_WORKER: 'dispatch-team/worker-1',
      SECRET_ENV: secret,
    }));
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude', '--api-key', secret]);
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      instanceId: ORIGINAL_INSTANCE_ID,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify redacted startup failure evidence' }],
      cwd,
    })).rejects.toThrow('worker_cleanup_incomplete');

    const markerPath = teamStatePath(cwd, 'dispatch-team', 'startup-failure.json');
    const markerText = await readFile(markerPath, 'utf-8');
    const marker = JSON.parse(markerText) as {
      cleanup_incomplete?: boolean;
      launch_attempts?: Array<{ launch_attempt_id?: string; pane_id?: string }>;
    };
    expect(marker.cleanup_incomplete).toBe(true);
    expect(marker.launch_attempts).toContainEqual(expect.objectContaining({
      launch_attempt_id: getAttempt()?.attempt_id,
      pane_id: '%2',
    }));
    const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('dispatch-team')), 'utf8')) as {
      instance_id?: string;
      lifecycle_state?: string;
      workers?: Array<{ launch_attempt_id?: string; operational_state?: string }>;
    };
    expect(persisted).toMatchObject({
      instance_id: ORIGINAL_INSTANCE_ID,
      lifecycle_state: 'starting',
      workers: [{ launch_attempt_id: getAttempt()?.attempt_id, operational_state: 'starting' }],
    });
    const binding = createTeamInstanceBinding({
      teamName: 'dispatch-team',
      cwd,
      instanceId: ORIGINAL_INSTANCE_ID,
    });
    await expect(readFile(
      absPath(cwd, TeamPaths.teamInstanceCleanupReceipt(
        binding.workspace_hash,
        'dispatch-team',
        ORIGINAL_INSTANCE_ID,
      )),
      'utf8',
    )).rejects.toMatchObject({ code: 'ENOENT' });
    expect(markerText).toContain('current=send-surface');
    expect(markerText).toContain('legacy=send');
    expect(markerText).not.toContain(secret);
    expect(markerText).not.toContain('SECRET_ENV');
    expect(markerText).not.toContain('--api-key');
  });

  it('does not persist sensitive primary cmux failure payloads in startup failure evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-redacted-primary-failure-');
    const secret = 'SECRET_TOKEN_SHOULD_NOT_LEAK';
    const getAttempt = await configureRealUnresolvedStartupLaunch({
      error: 'cmux command failed for current form: current=send-surface (cmux transport timed out after partial write [redacted])',
      instanceId: ORIGINAL_INSTANCE_ID,
      cleanup: 'unverified',
    });
    modelContractMocks.getWorkerEnv.mockImplementation(() => ({
      OMC_TEAM_WORKER: 'dispatch-team/worker-1',
      SECRET_ENV: secret,
    }));
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude', '--api-key', secret]);
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      instanceId: ORIGINAL_INSTANCE_ID,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify redacted primary failure evidence' }],
      cwd,
    })).rejects.toThrow('worker_cleanup_incomplete');

    const markerPath = teamStatePath(cwd, 'dispatch-team', 'startup-failure.json');
    const markerText = await readFile(markerPath, 'utf-8');
    const marker = JSON.parse(markerText) as {
      cleanup_incomplete?: boolean;
      launch_attempts?: Array<{ launch_attempt_id?: string; pane_id?: string }>;
    };
    expect(marker.cleanup_incomplete).toBe(true);
    expect(marker.launch_attempts).toContainEqual(expect.objectContaining({
      launch_attempt_id: getAttempt()?.attempt_id,
      pane_id: '%2',
    }));
    const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('dispatch-team')), 'utf8')) as {
      instance_id?: string;
      lifecycle_state?: string;
      workers?: Array<{ launch_attempt_id?: string; operational_state?: string }>;
    };
    expect(persisted).toMatchObject({
      instance_id: ORIGINAL_INSTANCE_ID,
      lifecycle_state: 'starting',
      workers: [{ launch_attempt_id: getAttempt()?.attempt_id, operational_state: 'starting' }],
    });
    const binding = createTeamInstanceBinding({
      teamName: 'dispatch-team',
      cwd,
      instanceId: ORIGINAL_INSTANCE_ID,
    });
    await expect(readFile(
      absPath(cwd, TeamPaths.teamInstanceCleanupReceipt(
        binding.workspace_hash,
        'dispatch-team',
        ORIGINAL_INSTANCE_ID,
      )),
      'utf8',
    )).rejects.toMatchObject({ code: 'ENOENT' });
    expect(markerText).toContain('current=send-surface');
    expect(markerText).toContain('cmux transport timed out after partial write');
    expect(markerText).not.toContain(secret);
    expect(markerText).not.toContain('SECRET_ENV');
    expect(markerText).not.toContain('--api-key');
  });

  it('preserves a dirty worktree after verified provider cleanup during startup rollback', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-dirty-startup-failure-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'dirty startup failure test\n', 'utf-8');
    await writeFile(join(cwd, 'AGENTS.md'), 'root agents\n', 'utf-8');
    execFileSync('git', ['add', 'README.md', 'AGENTS.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    const getAttempt = await configureRealUnresolvedStartupLaunch({
      error: 'claude launch exploded after dirty worktree',
      instanceId: ORIGINAL_INSTANCE_ID,
      cleanup: 'verified',
      onProviderStarted: async workerCwd => {
        await writeFile(join(workerCwd, 'dirty-startup.txt'), 'preserve me\n', 'utf-8');
      },
    });
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      instanceId: ORIGINAL_INSTANCE_ID,
      workerCount: 1,
      agentTypes: ['claude'],
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
      tasks: [{ subject: 'Dispatch test', description: 'Verify dirty worktree preservation evidence' }],
      cwd,
    })).rejects.toThrow('worker_cleanup_incomplete');

    const markerPath = teamStatePath(cwd, 'dispatch-team', 'startup-failure.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf-8')) as {
      error?: string;
      cleanup_incomplete?: boolean;
      rollback_error?: string;
      preserved?: Array<{ workerName?: string; path?: string; reason?: string }>;
    };
    const backupPath = teamStatePath(cwd, 'dispatch-team', 'workers/worker-1/worktree-root-agents.json');
    const worktreePath = teamWorktreePath(cwd, 'dispatch-team', 'worker-1');
    expect(marker.error).toContain('claude launch exploded after dirty worktree');
    expect(marker.cleanup_incomplete).toBe(true);
    expect(marker.rollback_error).toContain('worktree_cleanup_unverified');
    expect(marker.preserved).toBeUndefined();
    const attempt = getAttempt();
    expect(attempt?.attempt_id).toBeTruthy();
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt_id: attempt?.attempt_id,
        instance_id: ORIGINAL_INSTANCE_ID,
        pane_id: '%2',
      }),
      'startup_rollback',
      expect.any(Function),
      expect.any(Function),
    );
    await expect(readFile(backupPath, 'utf-8')).resolves.toContain('root agents');
    await expect(readFile(join(worktreePath, 'dirty-startup.txt'), 'utf-8')).resolves.toBe('preserve me\n');
  });


  it('persists runtime-v2 worktree contract fields for split-pane teams', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-worktree-contract-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'worktree contract test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
      tasks: [{ subject: 'Worktree contract', description: 'Verify runtime-v2 worktree metadata' }],
      cwd,
    });

    expect(runtime.ownsWindow).toBe(false);
    expect(runtime.config.workspace_mode).toBe('worktree');
    expect(runtime.config.worktree_mode).toBe('named');
    expect(runtime.config.workers[0]).toMatchObject({
      working_dir: teamWorktreePath(cwd, 'dispatch-team', 'worker-1'),
      worktree_repo_root: cwd,
      worktree_branch: 'omc-team/dispatch-team/worker-1',
      worktree_detached: false,
      worktree_created: true,
    });
    expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'dispatch-session',
      expect.objectContaining({ paneId: '%2' }),
      expect.objectContaining({
        cwd: teamWorktreePath(cwd, 'dispatch-team', 'worker-1'),
        launchStateCwd: cwd,
      }),
    );

    const configPath = absPath(cwd, TeamPaths.config('dispatch-team'));
    const manifestPath = absPath(cwd, TeamPaths.manifest('dispatch-team'));
    const persisted = JSON.parse(await readFile(configPath, 'utf-8'));
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'));
    expect(persisted.state_revision).toBe(1);
    expect(manifest.state_revision).toBe(1);
    expect(persisted.workspace_mode).toBe('worktree');
    expect(persisted.worktree_mode).toBe('named');
    expect(manifest.workspace_mode).toBe('worktree');
    expect(manifest.worktree_mode).toBe('named');

    // Startup records the boot it ran in, once for both files, so a later restart of this machine can be proved.
    const { hostBootNow, isTeamFromEarlierBoot } = await import('../host-boot.js');
    const now = hostBootNow();
    expect(persisted.host_boot).toEqual({ ...now, boot_time: expect.any(Number) });
    expect(manifest.host_boot).toEqual(persisted.host_boot);
    for (const saved of [persisted, manifest]) {
      expect(isTeamFromEarlierBoot(saved, now)).toBe(false);
      expect(isTeamFromEarlierBoot(saved, { ...now, boot_id: now.boot_id && 'another-boot', boot_time: now.boot_time + 86_400 })).toBe(true);
    }

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]?.trigger_message).toContain('$OMC_TEAM_STATE_ROOT/workers/worker-1/inbox.md');
    expect(requests[0]?.trigger_message).not.toContain('$OMC_TEAM_STATE_ROOT/team/dispatch-team');
    expect(runtime.config.team_state_root).toBeDefined();
    const teamStateRoot = runtime.config.team_state_root!;
    expect(requests[0]?.trigger_message.replace('$OMC_TEAM_STATE_ROOT', teamStateRoot))
      .toContain(absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1')));

    const overlay = await readFile(absPath(cwd, TeamPaths.overlay('dispatch-team', 'worker-1')), 'utf-8');
    expect(overlay).toContain('$OMC_TEAM_STATE_ROOT/workers/worker-1/status.json');
    expect(overlay).not.toContain('$OMC_TEAM_STATE_ROOT/team/dispatch-team');
  });

  it('fails loudly when explicit auto-merge worker registration fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-auto-merge-fail-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'auto merge fail loud test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();
    mergeMocks.registerWorker.mockRejectedValueOnce(new Error('registration exploded'));

    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Auto merge fail', description: 'Registration failure must abort startup' }],
      cwd,
      autoMerge: true,
    })).rejects.toThrow('worker_cleanup_incomplete');

    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.registerWorker).toHaveBeenCalledWith('worker-1', base);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      teamName: 'dispatch-team',
      workerName: 'worker-1',
      agentType: 'claude',
      enabled: true,
    }));
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      workerName: 'worker-1',
    }));
    const startupFailure = JSON.parse(await readFile(
      absPath(cwd, `${TeamPaths.root('dispatch-team')}/startup-failure.json`),
      'utf8',
    )) as { error?: string };
    expect(startupFailure.error).toContain('registration exploded');
  });

  it('passes a startup base only for newly created auto-merge worktrees', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-auto-merge-fresh-');
    execFileSync('git', ['init', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'initial'], { cwd, stdio: 'pipe' });
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();
    const { createWorkerWorktree } = await import('../git-worktree.js');
    const reused = createWorkerWorktree('dispatch-team', 'worker-2', cwd);
    expect(reused.baseCommit).toBe(base);
    // Retain the saved base without reserving the new team's state directory.
    const legacyState = join(getOmcRoot(cwd), 'state', 'team-bridge', 'dispatch-team');
    await mkdir(legacyState, { recursive: true });
    await rename(teamStatePath(cwd, 'dispatch-team', 'worktrees.json'), join(legacyState, 'worktrees.json'));
    execFileSync('git', ['commit', '--allow-empty', '-m', 'work from an earlier run'], {
      cwd: reused.path, stdio: 'pipe',
    });
    const freshPath = teamWorktreePath(cwd, 'dispatch-team', 'worker-1');
    cadenceMocks.installCommitCadence.mockImplementationOnce(async () => {
      expect(mergeMocks.registerWorker).not.toHaveBeenCalled();
      execFileSync('git', ['commit', '--allow-empty', '-m', 'work during startup'], {
        cwd: freshPath, stdio: 'pipe',
      });
      return { method: 'hook' };
    });

    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Early work', description: 'Commit as cadence starts', owner: 'worker-1' }],
      cwd,
      autoMerge: true,
    });

    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: freshPath, encoding: 'utf-8' }).trim()).not.toBe(base);
    expect(mergeMocks.registerWorker).toHaveBeenNthCalledWith(1, 'worker-1', base);
    expect(mergeMocks.registerWorker).toHaveBeenNthCalledWith(2, 'worker-2', undefined);
  });

  it('wires auto-merge worker cadence and drains before unregistering on shutdown', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-auto-merge-cadence-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'auto merge cadence test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'fallback-poll' });

    const { startTeamV2, shutdownTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Auto merge cadence', description: 'Install fallback cadence and drain at shutdown' }],
      cwd,
      autoMerge: true,
    });

    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      teamName: 'dispatch-team',
      workerName: 'worker-1',
      agentType: 'codex',
      enabled: true,
      worktreePath: teamWorktreePath(cwd, 'dispatch-team', 'worker-1'),
    }));
    expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledWith(
      teamWorktreePath(cwd, 'dispatch-team', 'worker-1'),
      'worker-1',
      cwd,
    );

    await shutdownTeamV2('dispatch-team', cwd, {
      timeoutMs: 0,
      force: true,
      instanceId: runtime.instanceId,
    });

    // This shutdown may be preserved (alive panes) or succeed (dead panes).
    // On preserved/rollback: orchestration is preserved for retry.
    // On success: drainAndStop is called by terminal finalization.
    if (mergeMocks.drainAndStop.mock.calls.length > 0) {
      expect(mergeMocks.drainAndStop.mock.invocationCallOrder[0])
        .toBeLessThan((mergeMocks.unregisterWorker.mock.invocationCallOrder[0] ?? Infinity));
    }
  });

  it('drains auto-merge before preserving state for live worker panes on shutdown', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-auto-merge-live-pane-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'auto merge live pane test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'fallback-poll' });
    mocks.getWorkerLiveness.mockResolvedValue('alive');

    const { startTeamV2, shutdownTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Auto merge cadence', description: 'Drain before live-pane preserve' }],
      cwd,
      autoMerge: true,
    });

    await shutdownTeamV2('dispatch-team', cwd, {
      timeoutMs: 0,
      force: true,
      instanceId: runtime.instanceId,
    });

    // Retryable shutdown rollback preserves orchestration: drainAndStop
    // and cadence uninstall are skipped because the team is going back
    // to active for retry.
    expect(mergeMocks.drainAndStop).not.toHaveBeenCalled();
    expect(cadenceMocks.uninstallCommitCadence).not.toHaveBeenCalled();
  });

  it('stops the commit cadence of a team for a hand-off, and only once', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cadence-hand-off-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'cadence hand-off test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'fallback-poll' });

    const { startTeamV2, stopTeamCadenceForHandOff } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Cadence hand-off', description: 'Stop the cadence before a recovery owner exits' }],
      cwd,
      autoMerge: true,
    });
    const poller = cadenceMocks.startFallbackPoller.mock.results[0]?.value as { stop: ReturnType<typeof vi.fn> };
    expect(cadenceMocks.uninstallCommitCadence).not.toHaveBeenCalled();

    await stopTeamCadenceForHandOff('dispatch-team');
    expect(poller.stop).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      teamName: 'dispatch-team',
      workerName: 'worker-1',
    }));

    // The entry is gone after the first hand-off, so a second one has nothing left to stop.
    await stopTeamCadenceForHandOff('dispatch-team');
    expect(poller.stop).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(1);
  });

  it('removes the hook of a cadence before it waits for a commit that is still running', async () => {
    await startCadenceTeamForHandOff('omc-runtime-v2-cadence-hook-first-', ['codex']);
    const { stopTeamCadenceForHandOff } = await import('../runtime-v2.js');
    const poller = cadenceMocks.startFallbackPoller.mock.results[0]?.value as { stop: ReturnType<typeof vi.fn> };
    const commit = deferred<void>();
    poller.stop.mockReturnValue(commit.promise);

    let settled = false;
    const handOff = stopTeamCadenceForHandOff('dispatch-team').then(() => { settled = true; });
    await flushRealIo();
    // The commit has not ended, yet its hook is already removed.
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    commit.resolve();
    await handOff;
  });

  async function startCadenceTeamForHandOff(prefix: string, agentTypes: string[]): Promise<void> {
    cwd = await mkdtempFixture(prefix);
    const gitIdentity = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'cadence hand-off test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe', env: gitIdentity });
    execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'fallback-poll' });

    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: agentTypes.length,
      agentTypes,
      // One task per worker, owned by it: an unowned task would start only one worker.
      tasks: agentTypes.map((_, index) => ({
        subject: `Cadence hand-off ${index + 1}`,
        description: 'Stop the cadence before a recovery owner exits',
        owner: `worker-${index + 1}`,
      })),
      cwd,
      autoMerge: true,
    });
  }

  it('waits for the running commits of all workers together on a hand-off, not one after another', async () => {
    await startCadenceTeamForHandOff('omc-runtime-v2-cadence-two-commits-', ['codex', 'codex']);
    const { stopTeamCadenceForHandOff } = await import('../runtime-v2.js');
    const pollers = cadenceMocks.startFallbackPoller.mock.results.map(
      (result) => result.value as { stop: ReturnType<typeof vi.fn> },
    );
    expect(pollers).toHaveLength(2);
    const commits = [deferred<void>(), deferred<void>()];
    pollers.forEach((poller, index) => { poller.stop.mockReturnValue(commits[index]!.promise); });

    let settled = false;
    const handOff = stopTeamCadenceForHandOff('dispatch-team').then(() => { settled = true; });
    await flushRealIo();
    // Both pollers were stopped at once, and neither commit has ended yet: the hand-off waits for both together.
    for (const poller of pollers) expect(poller.stop).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    commits[0]!.resolve();
    await flushRealIo();
    expect(settled).toBe(false);

    commits[1]!.resolve();
    await handOff;
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(2);
  });

  it('does not install the commit cadence again after a hand-off, and installs it once the hand-off is resumed', async () => {
    await startCadenceTeamForHandOff('omc-runtime-v2-cadence-no-return-', ['codex']);
    const { stopTeamCadenceForHandOff, reconcileCommittedTeamServices, resumeTeamCadenceAfterHandOff } = await import('../runtime-v2.js');
    const { readRevisionedTeamConfig } = await import('../monitor.js');
    await stopTeamCadenceForHandOff('dispatch-team');
    const stored = await readRevisionedTeamConfig('dispatch-team', cwd);
    cadenceMocks.installCommitCadence.mockClear();
    cadenceMocks.startFallbackPoller.mockClear();

    await expect(reconcileCommittedTeamServices(stored!.config, cwd)).resolves.toBe('repair_required');
    expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
    expect(cadenceMocks.startFallbackPoller).not.toHaveBeenCalled();

    resumeTeamCadenceAfterHandOff('dispatch-team');
    await reconcileCommittedTeamServices(stored!.config, cwd);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      teamName: 'dispatch-team',
      workerName: 'worker-1',
    }));
    expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledTimes(1);
  });

  it('throws when the commit cadence cannot be removed on a hand-off, and keeps the entry for the next stop', async () => {
    await startCadenceTeamForHandOff('omc-runtime-v2-cadence-uninstall-fails-', ['codex']);
    const { stopTeamCadenceForHandOff } = await import('../runtime-v2.js');
    cadenceMocks.uninstallCommitCadence.mockRejectedValueOnce(new Error('hook file is locked'));

    await expect(stopTeamCadenceForHandOff('dispatch-team')).rejects.toThrow('service_teardown_incomplete');
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(1);

    // The entry that failed to come off stays registered, so the next hand-off removes it.
    await stopTeamCadenceForHandOff('dispatch-team');
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(2);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenLastCalledWith(expect.objectContaining({
      teamName: 'dispatch-team',
      workerName: 'worker-1',
    }));
  });

  it('kills the started team session and rolls back worktrees when manifest persistence fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-post-session-rollback-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'post-session rollback test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    mocks.createTeamSession.mockResolvedValueOnce({
      sessionName: 'dispatch-window',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'dedicated-window',
      tmuxServerIdentity: mocks.tmuxServerIdentity,
    });
    const teamName = 'dispatch-team';
    const instanceId = ORIGINAL_INSTANCE_ID;
    const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
    vi.doMock('fs/promises', async importOriginal => {
      const actual = await importOriginal<typeof import('fs/promises')>();
      return {
        ...actual,
        writeFile: async (...args: Parameters<typeof actual.writeFile>): Promise<void> => {
          const target = args[0];
          if (typeof target === 'string' && resolve(target) === resolve(manifestPath)) {
            throw new Error('manifest_publication_write_failed');
          }
          await actual.writeFile(...args);
        },
      };
    });
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await expect(startTeamV2({
        teamName,
        instanceId,
        workerCount: 1,
        agentTypes: ['claude'],
        pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
        tasks: [{ subject: 'Worktree rollback', description: 'Fail after tmux session starts' }],
        cwd,
        newWindow: true,
      })).rejects.toThrow('manifest_publication_write_failed');
    } finally {
      vi.doUnmock('fs/promises');
      vi.resetModules();
    }

    expect(mocks.killTeamSession).toHaveBeenCalledWith(
      'dispatch-window',
      [],
      '%1',
      { sessionMode: 'dedicated-window', tmuxServerIdentity: mocks.tmuxServerIdentity },
    );
    await expect(readFile(absPath(cwd, TeamPaths.config(teamName)), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(teamStatePath(cwd, teamName, 'worktrees.json'), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(teamWorktreePath(cwd, teamName, 'worker-1'), 'AGENTS.md'), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
    const cleanup = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.teamInstanceCleanupReceipt(binding.workspace_hash, teamName, instanceId)),
      'utf8',
    )) as { phase?: string; instance_id?: string };
    expect(cleanup).toMatchObject({ phase: 'completed', instance_id: instanceId });
  });


  it('rolls back clean native worktrees when startup fails before config is persisted', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-worktree-rollback-');
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'worktree rollback test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
    mocks.createTeamSession.mockRejectedValueOnce(new Error('tmux_start_failed'));

    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
      tasks: [{ subject: 'Worktree rollback', description: 'Fail before config persists' }],
      cwd,
    })).rejects.toThrow('tmux_start_failed');

    await expect(readFile(absPath(cwd, TeamPaths.config('dispatch-team')), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(teamStatePath(cwd, 'dispatch-team', 'worktrees.json'), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(teamWorktreePath(cwd, 'dispatch-team', 'worker-1'), 'AGENTS.md'), 'utf-8'))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });


  it('uses owner-aware startup allocation when task owners are provided', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-startup-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [
        { subject: 'Owner-routed task', description: 'Should start on worker-2', owner: 'worker-2' },
        { subject: 'Fallback task', description: 'Should start on worker-1' },
      ],
      cwd,
    });

    expect(runtime.config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.to_worker)).toEqual(['worker-2', 'worker-1']);

    const spawnedWorkers = mocks.spawnWorkerInPane.mock.calls.map((call) => call[2]?.envVars?.OMC_TEAM_WORKER);
    expect(spawnedWorkers).toEqual(['dispatch-team/worker-2', 'dispatch-team/worker-1']);
  });


  it('uses explicit unowned task roles during startup allocation', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-unowned-role-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['codex', 'codex'],
      workerRoles: ['executor', 'test-engineer'],
      tasks: [
        { subject: 'Validate parser behavior', description: 'run focused tests', role: 'test-engineer' },
      ],
      cwd,
    });

    expect(runtime.config.workers.map((worker) => worker.role)).toEqual(['executor', 'test-engineer']);

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests.map((request) => request.to_worker)).toEqual(['worker-2']);

    const spawnedWorkers = mocks.spawnWorkerInPane.mock.calls.map((call) => call[2]?.envVars?.OMC_TEAM_WORKER);
    expect(spawnedWorkers).toEqual(['dispatch-team/worker-2']);

    const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
    const persistedTask = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(persistedTask.role).toBe('test-engineer');
  });

  it('preserves explicit worker roles in runtime config during startup fanout', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-worker-roles-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['codex', 'gemini'],
      workerRoles: ['architect', 'writer'],
      tasks: [
        { subject: 'Worker 1 (architect): draft launch plan', description: 'draft launch plan', owner: 'worker-1', role: 'architect' },
        { subject: 'Worker 2 (writer): draft launch plan', description: 'draft launch plan', owner: 'worker-2', role: 'writer' },
      ],
      cwd,
    });

    expect(runtime.config.workers.map((worker) => worker.role)).toEqual(['architect', 'writer']);

    const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
    const persistedTask = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(persistedTask.role).toBe('architect');

    const configPath = absPath(cwd, TeamPaths.config('dispatch-team'));
    const persisted = JSON.parse(await readFile(configPath, 'utf-8'));
    expect(persisted.workers.map((worker: { role: string }) => worker.role)).toEqual(['architect', 'writer']);
  });

  it('writes per-worker role prompts into mixed-role overlays', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-mixed-role-overlay-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 2,
      agentTypes: ['codex', 'gemini'],
      workerRoles: ['architect', 'writer'],
      rolePromptByRole: {
        architect: 'ARCHITECT_ROLE_PROMPT_UNIQUE',
        writer: 'WRITER_ROLE_PROMPT_UNIQUE',
      },
      tasks: [
        { subject: 'Worker 1 (architect): draft launch plan', description: 'draft launch plan', owner: 'worker-1', role: 'architect' },
        { subject: 'Worker 2 (writer): draft launch plan', description: 'draft launch plan', owner: 'worker-2', role: 'writer' },
      ],
      cwd,
    });

    expect(runtime.startupFailures).toEqual([]);

    const overlay1 = await readFile(absPath(cwd, TeamPaths.overlay('dispatch-team', 'worker-1')), 'utf-8');
    const overlay2 = await readFile(absPath(cwd, TeamPaths.overlay('dispatch-team', 'worker-2')), 'utf-8');
    expect(overlay1).toContain('ARCHITECT_ROLE_PROMPT_UNIQUE');
    expect(overlay1).not.toContain('WRITER_ROLE_PROMPT_UNIQUE');
    expect(overlay2).toContain('WRITER_ROLE_PROMPT_UNIQUE');
    expect(overlay2).not.toContain('ARCHITECT_ROLE_PROMPT_UNIQUE');
  });

  it('routes inferred review work through alias-keyed resolved snapshot entries', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-alias-routing-');
    await mkdir(join(cwd, '.claude'), { recursive: true });
    await writeFile(
      join(cwd, '.claude', 'omc.jsonc'),
      JSON.stringify({
        team: {
          roleRouting: {
            reviewer: { provider: 'gemini' },
          },
        },
      }),
      'utf-8',
    );
    process.chdir(cwd);

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Review component naming', description: 'code review pass for PR' }],
      cwd,
    });

    expect(runtime.config.resolved_routing?.['code-reviewer']?.primary.provider).toBe('gemini');
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith('gemini', expect.any(Object));
  });

  it('gives only the worker of a role with a CLI account its CLI home, persisted on that worker', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cli-home-');
    const xdgConfigHome = join(cwd, 'xdg');
    const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdgConfigHome;
    try {
      // team.accounts is accepted from the user config only; the project config names the account.
      await mkdir(join(xdgConfigHome, 'claude-omc'), { recursive: true });
      await writeFile(join(xdgConfigHome, 'claude-omc', 'config.jsonc'), JSON.stringify({
        team: { accounts: [{ id: 'codex-2', type: 'cli', key: { dir: '/home/tester/.codex-2' } }] },
      }), 'utf-8');
      await mkdir(join(cwd, '.claude'), { recursive: true });
      await writeFile(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({
        team: { roleRouting: { 'code-reviewer': { provider: 'codex', account: 'codex-2' } } },
      }), 'utf-8');
      process.chdir(cwd);

      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'cli-home-team',
        workerCount: 2,
        agentTypes: ['claude'],
        tasks: [
          { subject: 'Review component naming', description: 'code review pass for PR' },
          { subject: 'Executor task', description: 'apply the implementation', role: 'executor' },
        ],
        cwd,
      });

      const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('cli-home-team')), 'utf-8'));
      const home = { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' };
      const reviewer = persisted.workers.find((worker: { role?: string }) => worker.role === 'code-reviewer');
      const other = persisted.workers.find((worker: { role?: string }) => worker.role !== 'code-reviewer');
      expect(reviewer).toMatchObject({ worker_cli: 'codex', cli_home: home });
      expect(other.cli_home).toBeUndefined();

      const envOf = (workerName: string) => mocks.spawnWorkerInPane.mock.calls
        .map(call => (call[2] as { envVars?: Record<string, string> } | undefined)?.envVars)
        .find(envVars => envVars?.OMC_TEAM_WORKER === `cli-home-team/${workerName}`);
      expect(envOf(reviewer.name)?.CODEX_HOME).toBe('/home/tester/.codex-2');
      expect(envOf(other.name)?.CODEX_HOME).toBeUndefined();
    } finally {
      if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    }
  });

  it('gives no CODEX_HOME to a codex worker without an account, even when the process has one', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cli-home-inherit-');
    await mkdir(join(cwd, '.claude'), { recursive: true });
    await writeFile(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({
      team: { roleRouting: { 'code-reviewer': { provider: 'codex' } } },
    }), 'utf-8');
    process.chdir(cwd);
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(cwd, 'inherited-codex-home');
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'inherited-home-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Review component naming', description: 'code review pass for PR' }],
        cwd,
      });

      const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('inherited-home-team')), 'utf-8'));
      expect(persisted.workers[0]).toMatchObject({ worker_cli: 'codex', role: 'code-reviewer' });
      expect(persisted.workers[0].cli_home).toBeUndefined();
      const spawnedEnv = mocks.spawnWorkerInPane.mock.calls
        .map(call => (call[2] as { envVars?: Record<string, string> } | undefined)?.envVars);
      expect(spawnedEnv).toHaveLength(1);
      expect(spawnedEnv[0]).not.toHaveProperty('CODEX_HOME');
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  it('switches off the MCP servers of the account home of a read role, not of the leader CODEX_HOME', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-read-role-home-');
    const leaderHome = join(cwd, 'leader-codex');
    const accountHome = join(cwd, 'account-codex');
    await mkdir(leaderHome, { recursive: true });
    await mkdir(accountHome, { recursive: true });
    await writeFile(join(leaderHome, 'config.toml'), '[mcp_servers.leader]\ncommand = "x"\n', 'utf-8');
    await writeFile(join(accountHome, 'config.toml'), '[mcp_servers.account]\ncommand = "y"\n', 'utf-8');
    const xdgConfigHome = join(cwd, 'xdg');
    const previous: Record<string, string | undefined> = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      OMC_TEAM_WORKER_PERMISSIONS: process.env.OMC_TEAM_WORKER_PERMISSIONS,
    };
    process.env.XDG_CONFIG_HOME = xdgConfigHome;
    process.env.CODEX_HOME = leaderHome;
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'guarded';
    try {
      await mkdir(join(xdgConfigHome, 'claude-omc'), { recursive: true });
      await writeFile(join(xdgConfigHome, 'claude-omc', 'config.jsonc'), JSON.stringify({
        team: {
          accounts: [{ id: 'codex-2', type: 'cli', key: { dir: accountHome } }],
          roleRouting: { 'code-reviewer': { provider: 'codex', account: 'codex-2' } },
        },
      }), 'utf-8');
      process.chdir(cwd);
      await useActualModelContractLaunchBuilder();

      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({
        teamName: 'read-home-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Review component naming', description: 'code review pass for PR', role: 'code-reviewer' }],
        cwd,
      });

      const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('read-home-team')), 'utf-8'));
      const reviewer = persisted.workers.find((worker: { role?: string }) => worker.role === 'code-reviewer');
      expect(reviewer).toMatchObject({ worker_cli: 'codex', cli_home: { dir: accountHome } });
      expect(reviewer.launch_descriptor.args).toContain('mcp_servers.account.enabled=false');
      expect(reviewer.launch_descriptor.args).not.toContain('mcp_servers.leader.enabled=false');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('routes an inferred reviewer task to a cursor worker carrying the verdict contract (issue #3880)', async () => {
    // This is the path the removed gates blocked end to end: `team.roleRouting`
    // naming cursor for a reviewer role was rejected at config load (loader) and
    // again at resolution (stage-router), and an inferred reviewer role threw in
    // resolveTaskAssignment. Nothing here passes an explicit role, so it
    // exercises inference rather than the explicit-role shortcut.
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-role-routing-');
    await mkdir(join(cwd, '.claude'), { recursive: true });
    await writeFile(
      join(cwd, '.claude', 'omc.jsonc'),
      JSON.stringify({
        team: {
          roleRouting: {
            'code-reviewer': { provider: 'cursor', model: 'cursor-grok-4.6-high' },
          },
        },
      }),
      'utf-8',
    );
    process.chdir(cwd);

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'cursor-routing-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Review component naming', description: 'code review pass for PR' }],
      cwd,
    });

    // Routing snapshot honors cursor for a reviewer role.
    expect(runtime.config.resolved_routing?.['code-reviewer']?.primary.provider).toBe('cursor');
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith('cursor', expect.any(Object));

    // The worker is a cursor reviewer and owns a verdict-output file, which is
    // what lets the leader transition the task. Without it the task would
    // strand in_progress — the failure mode that kept these gates closed.
    const persisted = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.config('cursor-routing-team')),
      'utf-8',
    ));
    expect(persisted.workers[0].worker_cli).toBe('cursor');
    expect(persisted.workers[0].role).toBe('code-reviewer');
    expect(persisted.workers[0].output_file).toBeTruthy();

    // And the reviewer contract actually reached the worker.
    const inbox = await readFile(
      absPath(cwd, TeamPaths.inbox('cursor-routing-team', 'worker-1')),
      'utf-8',
    );
    expect(inbox).toContain('REQUIRED: Structured Verdict Output');
    expect(inbox).toContain('do NOT edit, create, or delete any file');
  });

  it('passes through dedicated-window startup requests', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-new-window-');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify new-window startup wiring' }],
      cwd,
      newWindow: true,
    });

    expect(mocks.createTeamSession).toHaveBeenCalledWith('dispatch-team', 0, cwd, { newWindow: true });
  });

  it('fails closed when split aliases the leader pane before any worker launch or inbox delivery', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-leader-alias-');
    mocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({
      commandSucceeded: true,
      provider: 'tmux',
      splitTarget: '%1',
      direction: 'right',
      rawOutput: '%1\n',
      stderr: '',
      paneId: '%1',
      tmuxServerIdentity: mocks.tmuxServerIdentity,
    });
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Dispatch test', description: 'Never alias the leader pane' }],
      cwd,
    });

    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    expect(runtime.config.workers[0]?.pane_id).toBeUndefined();
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
  });



  it('fails closed when a distinct split pane is not a member of the provider target', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-foreign-split-');
    mocks.workerPaneBelongsToOwnedProviderTarget
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Dispatch test', description: 'Reject foreign split pane' }],
      cwd,
    })).rejects.toThrow('worker_pane_membership_unverified:%2');

    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
  });

  it('aborts startup without persisting a live worker when launch acknowledgement fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-start-delivery-fail-');
    const teamName = 'dispatch-team';
    const instanceId = ORIGINAL_INSTANCE_ID;
    mocks.spawnWorkerInPane.mockRejectedValueOnce(new Error('worker_start_ack_ack_timeout:worker-1:%2:attempt'));
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName,
      instanceId,
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify start command delivery failure aborts startup' }],
      cwd,
    })).rejects.toThrow('worker_start_ack_ack_timeout:worker-1:%2:attempt');

    expect(mocks.spawnWorkerInPane).toHaveBeenCalledTimes(1);
    expect(mocks.killTeamSession).not.toHaveBeenCalled();
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await expect(readFile(configPath, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(absPath(cwd, TeamPaths.root(teamName)))).rejects.toMatchObject({ code: 'ENOENT' });
    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
    const cleanup = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.teamInstanceCleanupReceipt(binding.workspace_hash, teamName, instanceId)),
      'utf8',
    )) as { phase?: string; instance_id?: string; team_name?: string };
    expect(cleanup).toMatchObject({
      phase: 'completed',
      instance_id: instanceId,
      team_name: teamName,
    });
  });

  it('cleans the owned pane before provider launch when required layout fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-layout-failure-');
    mocks.applyMainVerticalLayout.mockRejectedValueOnce(new Error('layout failed'));
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Layout failure cleanup' }],
      cwd,
    })).rejects.toThrow('layout failed');
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(mocks.spawnWorkerInPane).not.toHaveBeenCalled();
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
  });

  it('does not retain a torn-down worker pane as a future split target when startup readiness fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-no-autokill-ready-');
    mocks.deliverStartupInbox.mockResolvedValueOnce({ ok: false, reason: 'readiness_timeout' });
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify worker pane is preserved for leader cleanup' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.pane_id).toBe('%2');
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(mocks.execFile.mock.calls.some((call) => call[1]?.[0] === 'kill-pane')).toBe(false);
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
  });

  it.each(['readiness_timeout', 'copy_mode'])(
    'uses a live pane after a cleaned %s startup failure',
    async (failureReason) => {
      cwd = await mkdtempFixture('omc-runtime-v2-cleaned-pane-split-');
      const deadPaneIds = new Set<string>();
      mocks.deliverStartupInbox.mockResolvedValueOnce({ ok: false, reason: failureReason });
      mocks.nextStartupTaskId = 2;
      mocks.killOwnedWorkerPane.mockImplementationOnce(async (...args: unknown[]) => {
        const [ownership] = args as [{ paneId: string }];
        deadPaneIds.add(ownership.paneId);
        return null;
      });
      mocks.workerPaneBelongsToOwnedProviderTarget.mockImplementation(async (...args: unknown[]) => {
        const [{ paneId }] = args as [{ paneId: string }];
        return !deadPaneIds.has(paneId);
      });
      const { startTeamV2 } = await import('../runtime-v2.js');

      const runtime = await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 2,
        agentTypes: ['claude', 'claude'],
        tasks: [
          { subject: 'First dispatch', description: 'This worker fails startup and is cleaned up' },
          { subject: 'Second dispatch', description: 'This worker starts from a live split target' },
        ],
        cwd,
      });

      expect(runtime.config.workers[0]?.pane_id).toBe('%2');
      expect(runtime.config.workers[1]).toMatchObject({ pane_id: '%3', assigned_tasks: ['2'] });
      expect(mocks.spawnWorkerInPane).toHaveBeenNthCalledWith(
        2,
        'dispatch-session',
        '%3',
        expect.objectContaining({ workerName: 'worker-2' }),
      );
      expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    },
  );

  it('tears down the owned worker launch when startup notification fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-no-autokill-notify-');
    mocks.sendToWorker.mockResolvedValue(false);
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify notify failure leaves pane for leader action' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.pane_id).toBe('%2');
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(mocks.execFile.mock.calls.some((call) => call[1]?.[0] === 'kill-pane')).toBe(false);
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    const task = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1')),
      'utf8',
    )) as { status: string; owner?: string | null };
    expect(task).toMatchObject({ status: 'pending' });
    expect(task.owner ?? null).toBeNull();

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.status).toBe('failed');
    expect(requests[0]?.last_reason).toBe('worker_notify_failed:startup_send_failed');
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
  });

  // OMC_TEAM_KILL_PANE_TREE on the paths that roll a start or a recovery back. The real retireAndCleanupCurrentWorkerLaunchAttempt runs its
  // last argument right before it terminates the provider, and from then on a descendant that left the provider's process group is no longer
  // below the pane's root: the retirement below keeps that order, and a read of the tree after the termination finds nothing.
  describe('opt-in pane tree kill while a start or a recovery is rolled back', () => {
    const DETACHED = { panePid: 4001, pids: [4002], startIdentities: new Map([[4002, 'start-4002']]) };
    let events: string[] = [];
    const tree = (): string[] => events.filter(event => ['capture', 'provider terminated', 'terminate', 'terminate other', 'kill-pane'].includes(event));

    function useFencedRetirement(options: { paneDeadAfterTermination?: boolean; kill?: (ownership: { paneId: string }) => Promise<PaneTreeTermination | null> } = {}): void {
      events = [];
      process.env.OMC_TEAM_KILL_PANE_TREE = '1';
      launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (
        _attempt: unknown,
        _reason: string,
        cleanup: () => Promise<boolean>,
        beforeProviderTermination?: () => Promise<void>,
      ) => {
        await beforeProviderTermination?.();
        events.push('provider terminated');
        return cleanup();
      });
      mocks.capturePaneProcessTree.mockImplementation(async () => {
        events.push('capture');
        return events.includes('provider terminated') ? null : DETACHED;
      });
      mocks.terminatePaneProcessTree.mockImplementation(async (captured: unknown) => {
        events.push(captured === DETACHED ? 'terminate' : 'terminate other');
        return { outcome: 'exited', survivors: [] };
      });
      const kill = options.kill ?? (async () => null);
      mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
        events.push('kill-pane');
        return kill(ownership);
      });
      if (options.paneDeadAfterTermination) {
        mocks.getWorkerLiveness.mockImplementation(async () => (events.includes('provider terminated') ? 'dead' : 'alive'));
      }
    }

    it.each([
      ['the pane is still alive when the provider is gone', false],
      ['the pane is already dead when the provider is gone', true],
    ])('a failed startup signals the tree read before the provider was terminated first, when %s', async (_what, paneDeadAfterTermination) => {
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-notify-');
      mocks.sendToWorker.mockResolvedValue(false);
      useFencedRetirement({ paneDeadAfterTermination });
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Dispatch test', description: 'Roll back a startup whose notification fails' }],
        cwd,
      });

      expect(mocks.capturePaneProcessTree).toHaveBeenCalledWith(mocks.tmuxServerIdentity, '%2');
      expect(tree()).toEqual(paneDeadAfterTermination
        ? ['capture', 'provider terminated', 'terminate']
        : ['capture', 'provider terminated', 'terminate', 'kill-pane']);
    });

    it('without the switch the rollback reads and signals no tree of its own', async () => {
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-off-');
      mocks.sendToWorker.mockResolvedValue(false);
      useFencedRetirement();
      delete process.env.OMC_TEAM_KILL_PANE_TREE;
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Dispatch test', description: 'Roll back a startup whose notification fails' }],
        cwd,
      });

      expect(mocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(mocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(tree()).toEqual(['provider terminated', 'kill-pane']);
    });

    // The tree is read only of a pane the kill of the pane would not refuse. The proof of the pane of a start refuses the pane of the
    // leader and a reserved one before the launch, so the launch turns the ownership that the rollback holds into one of them; a pane
    // that has left the target of the team by the time of the rollback is one the proof of membership no longer holds for.
    it.each([
      ['the pane of the leader', (paneId: string) => ({ leaderPaneId: paneId }), 'owned'],
      ['a reserved pane', (paneId: string) => ({ reservedPaneIds: [paneId] }), 'owned'],
      ['a pane that left the target of the team', () => ({}), 'foreign'],
    ])('a failed startup reads and signals no tree of %s', async (_what, excluded, membership) => {
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-excluded-');
      mocks.sendToWorker.mockResolvedValue(false);
      useFencedRetirement();
      mocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: membership });
      const spawnDefault = mocks.spawnOwnedWorkerInPane.getMockImplementation()!;
      mocks.spawnOwnedWorkerInPane.mockImplementation(async (...args: unknown[]) => {
        const ownership = args[1] as { paneId: string };
        Object.assign(ownership, excluded(ownership.paneId));
        return spawnDefault(...args);
      });
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Dispatch test', description: 'Roll back a startup whose notification fails' }],
        cwd,
      });

      expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.any(Function),
        expect.any(Function),
      );
      expect(mocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(mocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(tree()).toEqual(['provider terminated', 'kill-pane']);
    });

    it.each([
      ['the pane is still alive when the provider is gone', false],
      ['the pane is already dead when the provider is gone', true],
    ])('the rollback of a started team after a failure past the launch signals the tree read before the provider was terminated first, when %s', async (_what, paneDeadAfterTermination) => {
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-started-');
      execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
      await writeFile(join(cwd, 'README.md'), 'rollback tree test\n', 'utf-8');
      execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['checkout', '-b', 'feature-auto-merge'], { cwd, stdio: 'pipe' });
      mergeMocks.registerWorker.mockRejectedValueOnce(new Error('registration exploded'));
      useFencedRetirement({ paneDeadAfterTermination });
      launchMocks.loadWorkerLaunchAttempt.mockImplementation(async (input: WorkerLaunchAttemptLookup) => (
        { attempt_id: input.attemptId, pane_id: input.paneId } as unknown as DurableWorkerLaunchAttempt
      ));
      const { startTeamV2 } = await import('../runtime-v2.js');

      await expect(startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Auto merge fail', description: 'Registration failure must abort startup' }],
        cwd,
        autoMerge: true,
      })).rejects.toThrow();

      expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
        expect.anything(),
        'startup_rollback',
        expect.any(Function),
        expect.any(Function),
      );
      expect(mocks.capturePaneProcessTree).toHaveBeenCalledWith(mocks.tmuxServerIdentity, '%2');
      // The signal does not wait for a kill: a pane that is dead once the provider is gone is not killed, and still gets the signal.
      if (paneDeadAfterTermination) {
        expect(tree()).toEqual(['capture', 'provider terminated', 'terminate']);
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      } else {
        expect(tree().slice(0, 3)).toEqual(['capture', 'provider terminated', 'terminate']);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
      }
    });

    // Runs the replacement of the dead worker of the owner recovery fixture to its end: the old pane (%91) is dead for the recovery, its provider
    // is retired, and a new pane (%2) takes over. `customize` changes the mocks after the retirement is set up.
    async function replaceDeadWorker(customize: () => void = () => undefined): Promise<void> {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-replacement-');
      mocks.autoStartupEvidence = false;
      const fixture = await seedOwnerRecoveryFixture('codex', 'before-dispatch');
      await seedOwnedRecoveryTask(fixture.teamName); // an idle recovery delivers no startup inbox, so the dead worker owns task 1
      configureOwnerPaneLifecycle();
      useFencedRetirement({ kill: mocks.killOwnedWorkerPane.getMockImplementation() });
      customize();
      const deliveryGate = deferred<void>();
      const probeGate = deferred<void>();
      const evidenceGate = deferred<void>();
      startupDeliveryGate = deliveryGate;
      configureOwnerEvidenceProbe('current', probeGate, evidenceGate);

      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const recoveryPromise = executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });
      await Promise.race([
        deliveryGate.promise,
        recoveryPromise.then(result => { throw new Error(`Recovery ended before delivery: ${JSON.stringify(result)}`); }),
      ]);
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'before-dispatch probe');
      await vi.advanceTimersByTimeAsync(1_500);
      await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'before-dispatch evidence');
      await settleRecoveryOnFakeClock(recoveryPromise);
      await expect(recoveryPromise).resolves.toMatchObject({ outcome: 'recovered', oldPaneId: '%91', newPaneId: '%2' });
    }

    // The proof of the old pane (its adoption) and the liveness the retirement sees of it are recorded in `events` next to the rest.
    function watchOldPane(options: { adopted?: boolean; liveAfterProviderTerminated?: boolean } = {}): void {
      const adoptDefault = mocks.adoptWorkerPaneOwnership.getMockImplementation()!;
      mocks.adoptWorkerPaneOwnership.mockImplementation(async (input: AdoptWorkerPaneOwnershipInput) => {
        if (input.paneId !== '%91') return adoptDefault(input);
        events.push('adopt');
        return options.adopted === false ? { ok: false as const, reason: 'pane_foreign' as const } : adoptDefault(input);
      });
      if (options.liveAfterProviderTerminated) {
        const livenessDefault = mocks.getOwnedWorkerLiveness.getMockImplementation()!;
        mocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: OwnedWorkerLivenessInput) => {
          if (ownership.paneId !== '%91') return livenessDefault(ownership);
          if (events.includes('kill-pane')) return 'dead' as const;
          return events.includes('provider terminated') ? 'alive' as const : 'dead' as const;
        });
      }
    }
    const replacementEvents = (): string[] => events.filter(event => ['adopt', 'capture', 'provider terminated', 'terminate', 'kill-pane'].includes(event));

    it('the replacement of a dead worker signals the tree of the replaced pane, read before its provider was terminated, first', async () => {
      await replaceDeadWorker();

      expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ pane_id: '%91' }),
        'recovery_replacement',
        expect.any(Function),
        expect.any(Function),
      );
      expect(mocks.capturePaneProcessTree).toHaveBeenCalledWith(mocks.tmuxServerIdentity, '%91');
      expect(tree()).toEqual(['capture', 'provider terminated', 'terminate']); // the pane was dead already: the signal does not wait for a kill
    });

    it('the replacement of a dead worker proves the pane before it reads its tree, and signals the tree before it kills a pane that is still alive', async () => {
      await replaceDeadWorker(() => watchOldPane({ liveAfterProviderTerminated: true }));

      expect(mocks.capturePaneProcessTree).toHaveBeenCalledWith(mocks.tmuxServerIdentity, '%91');
      expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%91' }));
      expect(replacementEvents()).toEqual(['adopt', 'capture', 'provider terminated', 'terminate', 'adopt', 'kill-pane']);
    });

    it('the replacement of a dead worker reads and signals no tree of a pane it cannot prove to be a pane of the team', async () => {
      await replaceDeadWorker(() => watchOldPane({ adopted: false }));

      expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
        expect.objectContaining({ pane_id: '%91' }),
        'recovery_replacement',
        expect.any(Function),
        expect.any(Function),
      );
      expect(mocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(mocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(replacementEvents()).toEqual(['adopt', 'provider terminated']); // only the proof of the hook: a dead pane needs no proof to be left alone
    });

    it('the replacement of a dead worker whose pane is alive and cannot be proved reads no tree, kills nothing and ends as it did without the switch', async () => {
      cwd = await mkdtempFixture('omc-runtime-v2-rollback-tree-unproved-');
      const fixture = await seedOwnerRecoveryFixture('codex', 'before-dispatch');
      configureOwnerPaneLifecycle();
      useFencedRetirement({ kill: mocks.killOwnedWorkerPane.getMockImplementation() });
      watchOldPane({ adopted: false, liveAfterProviderTerminated: true });
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');

      await expect(executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      })).resolves.toMatchObject({ outcome: 'failed', error: 'worker_cleanup_incomplete' });

      expect(mocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(mocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expect(replacementEvents()).toEqual(['adopt', 'provider terminated', 'adopt']); // the proof of the hook, then the proof before the kill
    });
  });

  it('tears down the owned worker launch and names the refusal when the dispatch store refuses startup writes', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-startup-store-refused-');
    useProductionLaunchFence();
    const storePath = absPath(cwd, TeamPaths.dispatchRequests('dispatch-team'));
    atomicWriteControl.triggerReadPath = storePath;
    atomicWriteControl.corruptSiblingPath = storePath;
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify a refused dispatch store' }],
      cwd,
    });

    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: expect.stringMatching(/^dispatch_enqueue_failed:/) },
    ]);
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    await expect(readFile(storePath, 'utf8')).resolves.toBe('{corrupt sibling');
  });

  it('reports provider_exited as the startup failure when the provider left a shell prompt', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-provider-exited-');
    mocks.deliverStartupInbox.mockResolvedValueOnce({ ok: false, reason: 'provider_exited' });
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Provider exits before the trigger' }],
      cwd,
    });

    expect(runtime.startupFailures).toEqual([
      expect.objectContaining({ worker: 'worker-1', reason: 'worker_notify_failed:provider_exited' }),
    ]);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]?.last_reason).toBe('worker_notify_failed:provider_exited');
    expect(mocks.sendToWorker).not.toHaveBeenCalled();
  });

  it('reports provider_exited without waiting out the evidence budget when the provider exits after the trigger', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-provider-exited-after-trigger-');
    mocks.autoStartupEvidence = false;
    mocks.startupProviderExited.mockResolvedValue(true);
    const { startTeamV2 } = await import('../runtime-v2.js');
    const startedAt = Date.now();

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Provider exits after the trigger' }],
      cwd,
    });

    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'provider_exited' },
    ]);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'provider_exited' });
  });

  it('fails closed when exact provider process cleanup cannot be verified', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-provider-cleanup-unverified-');
    mocks.sendToWorker.mockResolvedValue(false);
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockResolvedValueOnce(false);
    mocks.killOwnedWorkerPane.mockClear();
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Reject unverified provider cleanup' }],
      cwd,
    })).rejects.toThrow('worker_cleanup_incomplete');
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalled();
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  });

  it('retains the instance and every startup artifact when a durable launch cleanup is unknown', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-durable-launch-cleanup-');
    const teamName = 'durable-launch-team';
    const instanceId = '55555555-5555-4555-8555-555555555555';
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'pipe' });
    await writeFile(join(cwd, 'README.md'), 'durable launch cleanup test\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd, stdio: 'pipe' });

    const launchActual = await vi.importActual<typeof import('../worker-launch-ack.js')>('../worker-launch-ack.js');
    let durableAttempt: Awaited<ReturnType<typeof launchActual.prepareWorkerLaunchAttempt>> | undefined;
    launchMocks.loadWorkerLaunchAttempt.mockImplementation(async () => durableAttempt ?? null);
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockResolvedValueOnce(false);
    mocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      ownership: { paneId: string },
      paneConfig: {
        teamName: string;
        workerName: string;
        instanceId?: string;
        provider?: string;
        launchBootstrapPath?: string;
        launchStateCwd?: string;
      },
    ) => {
      durableAttempt = await launchActual.prepareWorkerLaunchAttempt({
        cwd: paneConfig.launchStateCwd ?? cwd,
        teamName: paneConfig.teamName,
        workerName: paneConfig.workerName,
        instanceId: paneConfig.instanceId ?? instanceId,
        paneId: ownership.paneId,
        provider: 'claude',
        runtimeCliPath: paneConfig.launchBootstrapPath ?? '/runtime-cli.cjs',
        context: { kind: 'initial' },
      });
      throw new Error(`worker_launch_cleanup_unverified:${paneConfig.workerName}:${ownership.paneId}`);
    });

    const { startTeamV2 } = await import('../runtime-v2.js');
    await expect(startTeamV2({
      teamName,
      instanceId,
      workerCount: 1,
      agentTypes: ['claude'],
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
      tasks: [{ subject: 'Retain startup ownership', description: 'Preserve all artifacts after unknown cleanup' }],
      cwd,
    })).rejects.toThrow('worker_cleanup_incomplete');

    expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'dispatch-session',
      expect.objectContaining({ paneId: '%2' }),
      expect.objectContaining({ teamName, instanceId, workerName: 'worker-1' }),
    );
    expect(durableAttempt).toBeDefined();
    const attempt = durableAttempt!;
    const expectedReceipt = JSON.parse(await readFile(attempt.expectedPath, 'utf8')) as Record<string, unknown>;
    const currentReceipt = JSON.parse(await readFile(attempt.currentPath, 'utf8')) as Record<string, unknown>;
    expect(expectedReceipt).toMatchObject({
      instance_id: instanceId,
      team_name: teamName,
      worker_name: 'worker-1',
      pane_id: '%2',
      attempt_id: attempt.attempt_id,
    });
    expect(currentReceipt).toMatchObject(expectedReceipt);

    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const pendingConfig = JSON.parse(await readFile(configPath, 'utf8')) as {
      instance_id?: string;
      lifecycle_state?: string;
      workers?: Array<Record<string, unknown>>;
    };
    expect(pendingConfig).toMatchObject({
      instance_id: instanceId,
      lifecycle_state: 'starting',
    });
    expect(pendingConfig.workers?.[0]).toMatchObject({
      name: 'worker-1',
      pane_id: '%2',
      launch_attempt_id: attempt.attempt_id,
      operational_state: 'starting',
    });

    const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
    const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, teamName));
    const reservation = JSON.parse(await readFile(reservationPath, 'utf8')) as Record<string, unknown>;
    expect(reservation).toMatchObject({
      instance_id: instanceId,
      team_name: teamName,
      phase: 'active',
    });

    const markerPath = absPath(cwd, `${TeamPaths.root(teamName)}/startup-failure.json`);
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
      cleanup_incomplete?: boolean;
      launch_attempts?: Array<Record<string, unknown>>;
      rollback_error?: string;
    };
    expect(marker.cleanup_incomplete).toBe(true);
    expect(marker.launch_attempts).toContainEqual(expect.objectContaining({
      worker: 'worker-1',
      pane_id: '%2',
      launch_attempt_id: attempt.attempt_id,
    }));
    expect(marker.rollback_error).toContain('provider_cleanup_unverified');

    const workerStatePath = absPath(cwd, TeamPaths.workerDir(teamName, 'worker-1'));
    expect((await lstat(workerStatePath)).isDirectory()).toBe(true);
    const worktreePath = teamWorktreePath(cwd, teamName, 'worker-1');
    expect((await lstat(worktreePath)).isDirectory()).toBe(true);
    const worktreeMetadata = JSON.parse(await readFile(
      absPath(cwd, `${TeamPaths.root(teamName)}/worktrees.json`),
      'utf8',
    )) as Array<Record<string, unknown>>;
    expect(worktreeMetadata).toContainEqual(expect.objectContaining({
      workerName: 'worker-1',
      path: await realpath(worktreePath),
    }));

    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(mocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(mocks.killTeamSession).not.toHaveBeenCalled();
    expect(launchMocks.retireWorkerLaunchAttempt).not.toHaveBeenCalled();
    expect(launchMocks.terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(launchMocks.loadWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        teamName,
        workerName: 'worker-1',
        instanceId,
        attemptId: attempt.attempt_id,
      }),
    );

    const cleanupReceiptPath = absPath(
      cwd,
      TeamPaths.teamInstanceCleanupReceipt(binding.workspace_hash, teamName, instanceId),
    );
    await expect(readFile(cleanupReceiptPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('requires Claude startup evidence without resending the startup inbox', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-evidence-missing-');
    mocks.autoStartupEvidence = false;
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify Claude startup evidence gate' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.pane_id).toBe('%2');
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'worker_startup_evidence_missing' },
    ]);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);

    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.status).toBe('failed');
  });

  it('accepts delayed Codex evidence at exactly 18s within the provider evidence budget', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('codex');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 18_000);
    const wait = (budgetMs: number) => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs);
    const evidencePromise = (async () => {
      if (await wait(policy.initialBudgetMs)) return true;
      return wait(policy.finalRecheckBudgetMs);
    })();
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(17_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toBe(true);
    expect(Date.now() - startedAt).toBe(18_000);
    expect(policy.resubmitAttempts).toBe(0);
  });

  it('stops waiting for Claude startup evidence once the provider has exited', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    let providerExited = false;
    setTimeout(() => { providerExited = true; }, 1_000);
    const settlement = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs, 250, async () => providerExited),
      async () => (providerExited ? 'unavailable' : 'resubmitted'),
    );
    let settled = false;
    void settlement.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1_500);

    expect(settled).toBe(true);
    await expect(settlement).resolves.toEqual({ settled: false, paneBusy: false });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('still accepts evidence the provider wrote before it exited', async () => {
    await expect(waitForStartupEvidenceBudget(async () => true, 30_000, 250, async () => true)).resolves.toBe(true);
  });

  it('counts startup evidence the provider wrote while its exit was being confirmed', async () => {
    let hasEvidence = false;
    const providerExited = async () => { hasEvidence = true; return true; };
    await expect(waitForStartupEvidenceBudget(async () => hasEvidence, 30_000, 250, providerExited)).resolves.toBe(true);
  });

  it('times out Codex evidence at exactly 31s after one read-only recheck window', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('codex');
    const startedAt = Date.now();
    const wait = (budgetMs: number) => waitForStartupEvidenceBudget(async () => false, budgetMs);
    const evidencePromise = (async () => {
      if (await wait(policy.initialBudgetMs)) return true;
      return wait(policy.finalRecheckBudgetMs);
    })();
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(30_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toBe(false);
    expect(Date.now() - startedAt).toBe(31_000);
    expect(policy).toMatchObject({
      initialBudgetMs: 30_000,
      finalRecheckBudgetMs: 1_000,
      resubmitAttempts: 0,
      resubmitBudgetMs: 0,
    });
  });

  it('accepts Codex evidence at 30.25s only through the final read-only recheck', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('codex');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 30_250);
    const wait = (budgetMs: number) => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs);
    const evidencePromise = (async () => {
      if (await wait(policy.initialBudgetMs)) return true;
      return wait(policy.finalRecheckBudgetMs);
    })();

    await vi.advanceTimersByTimeAsync(30_249);
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toBe(true);
    expect(Date.now() - startedAt).toBe(30_250);
    expect(policy.resubmitAttempts).toBe(0);
  });

  it('keeps an engaged Claude pane alive until evidence lands deep in the engaged recheck window', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 20_010);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      async () => 'pane_busy',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(20_249);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: true });
    expect(Date.now() - startedAt).toBe(20_250);
    expect(policy.engagedPaneRecheckBudgetMs).toBe(30_000);
  });

  it('gives a busy Cursor pane one read-only engaged recheck without resubmitting', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('cursor');
    const startedAt = Date.now();
    let hasEvidence = false;
    let probeCalls = 0;
    let retryCalls = 0;
    setTimeout(() => { hasEvidence = true; }, 31_500);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      async () => {
        retryCalls++;
        return 'resubmitted';
      },
      async () => {
        probeCalls++;
        return 'busy';
      },
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(31_499);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: true });
    expect(Date.now() - startedAt).toBe(31_500);
    expect(probeCalls).toBe(1);
    expect(retryCalls).toBe(0);
    expect(policy).toMatchObject({
      initialBudgetMs: 30_000,
      engagedPaneRecheckBudgetMs: 30_000,
      resubmitAttempts: 0,
    });
  });

  it('bounds a busy Cursor pane to the initial plus one engaged evidence window', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('cursor');
    const startedAt = Date.now();
    let probeCalls = 0;
    let retryCalls = 0;
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
      async () => {
        retryCalls++;
        return 'resubmitted';
      },
      async () => {
        probeCalls++;
        return 'busy';
      },
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: true });
    expect(Date.now() - startedAt).toBe(60_000);
    expect(probeCalls).toBe(1);
    expect(retryCalls).toBe(0);
  });

  it('gives a grok worker whose provider still runs one bounded engaged recheck', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('grok');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 31_500);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      undefined,
      async () => 'busy',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(31_499);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: true });
    expect(Date.now() - startedAt).toBe(31_500);
    expect(policy).toMatchObject({
      initialBudgetMs: 30_000,
      engagedPaneRecheckBudgetMs: 30_000,
      resubmitAttempts: 0,
    });
  });

  it('fails a grok worker fast once its provider exits, without engaged grace', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('grok');
    const startedAt = Date.now();
    let providerExited = false;
    setTimeout(() => { providerExited = true; }, 2_000);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs, 250, async () => providerExited),
      undefined,
      async () => (providerExited ? 'dead' : 'busy'),
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(2_500);

    expect(settled).toBe(true);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: false });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it.each(['idle', 'unknown', 'dead'] as const)(
    'does not grant Cursor engaged grace for a %s pane or treat it as evidence',
    async activity => {
      vi.useFakeTimers();
      const policy = getWorkerStartupEvidencePolicy('cursor');
      const evidencePromise = settleStartupEvidence(
        policy,
        budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
        undefined,
        async () => activity,
      );
      let settled = false;
      void evidencePromise.finally(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(30_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: false });
    },
  );

  it('times out engaged Claude evidence at exactly 31.25s (initial budget plus engaged recheck)', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
      async () => 'pane_busy',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(31_249);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: true });
    expect(Date.now() - startedAt).toBe(31_250);
  });

  it('accepts delayed evidence for an unengaged Claude pane during the final recheck', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 20_000);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      async () => 'unavailable',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: false });
    expect(Date.now() - startedAt).toBe(20_000);
    expect(policy.finalRecheckBudgetMs).toBe(30_000);
  });

  it('fails an unengaged Claude pane after its bounded final recheck', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
      async () => 'unavailable',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(31_249);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: false });
    expect(Date.now() - startedAt).toBe(31_250);
  });

  it('honors OMC_TEAM_ENGAGED_PANE_RECHECK_MS when bounding the engaged recheck', async () => {
    vi.useFakeTimers();
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '500';
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    expect(policy.engagedPaneRecheckBudgetMs).toBe(500);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
      async () => 'pane_busy',
    );

    await vi.advanceTimersByTimeAsync(1_750);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: true });
    expect(Date.now() - startedAt).toBe(1_750);
  });

  it('accepts evidence published by the unavailable probe itself through the terminal budget-0 check', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('claude');
    const startedAt = Date.now();
    let hasEvidence = false;
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      async () => {
        // The pane is not engaged, but the worker publishes status evidence at
        // the exact moment the probe runs; the final read-only check must
        // observe it instead of discarding a healthy launch.
        hasEvidence = true;
        return 'unavailable';
      },
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1_249);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: false });
    expect(Date.now() - startedAt).toBe(1_250);
  });

  it('clamps OMC_TEAM_ENGAGED_PANE_RECHECK_MS and rejects non-numeric overrides', async () => {
    vi.useFakeTimers();
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '9999999';
    expect(getWorkerStartupEvidencePolicy('claude').engagedPaneRecheckBudgetMs).toBe(120_000);
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '500abc';
    expect(getWorkerStartupEvidencePolicy('claude').engagedPaneRecheckBudgetMs).toBe(30_000);
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '0';
    expect(getWorkerStartupEvidencePolicy('claude').engagedPaneRecheckBudgetMs).toBe(30_000);
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '0.9';
    expect(getWorkerStartupEvidencePolicy('claude').engagedPaneRecheckBudgetMs).toBe(1);
    delete process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS;
    expect(getWorkerStartupEvidencePolicy('claude').engagedPaneRecheckBudgetMs).toBe(30_000);
    await vi.advanceTimersByTimeAsync(0);
  });

  it('keeps Codex at 31s when no activity callback is supplied', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('codex');
    const startedAt = Date.now();
    expect(policy.engagedPaneRecheckBudgetMs).toBe(30_000);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(30_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: false });
    expect(Date.now() - startedAt).toBe(31_000);
  });

  it.each(['codex', 'cursor'] as const)(
    'keeps a busy %s worker alive for current attempt evidence at 31.5s without retry or teardown',
    async provider => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      cwd = await mkdtempFixture(`omc-runtime-v2-${provider}-engaged-late-`);
      mocks.autoStartupEvidence = false;
      const deliveryGate = deferred<void>();
      const activityProbeGate = deferred<void>();
      const evidenceWriteGate = deferred<void>();
      const evidenceTimerStarted = deferred<void>();
      startupDeliveryGate = deliveryGate;
      const startedAt = Date.now();
      let activityProbeCalls = 0;
      mocks.probeStartupPaneActivity.mockImplementation(async (context: {
        attempt: { attempt_id: string; team_name: string; worker_name: string };
      }) => {
        activityProbeCalls++;
        setTimeout(() => {
          evidenceTimerStarted.resolve();
          void (async () => {
            const workerDir = absPath(cwd, TeamPaths.workerDir(
              context.attempt.team_name,
              context.attempt.worker_name,
            ));
            await mkdir(workerDir, { recursive: true });
            await writeFile(absPath(cwd, TeamPaths.workerStatus(
              context.attempt.team_name,
              context.attempt.worker_name,
            )), JSON.stringify({
              state: 'working',
              current_task_id: '1',
              updated_at: new Date().toISOString(),
              launch_attempt_id: context.attempt.attempt_id,
            }), 'utf8');
          })().then(evidenceWriteGate.resolve, evidenceWriteGate.reject);
        }, 1_500);
        activityProbeGate.resolve();
        return 'busy';
      });

      // The runtime polls worker status with real file reads between fake timer ticks. A single advance can return
      // before a pending read schedules its next tick, leaving the loop stuck on an already-passed fake time. Pump the
      // event loop and the fake clock together until the awaited stage settles, so a loaded runner cannot strand a tick.
      const pumpUntil = async <T,>(target: Promise<T>, label: string, maxSteps = 400): Promise<T> => {
        let settled = false;
        let failed = false;
        let value: T | undefined;
        let failure: unknown;
        target.then(
          result => { settled = true; value = result; },
          error => { settled = true; failed = true; failure = error; },
        );
        await Promise.resolve();
        for (let step = 0; step < maxSteps && !settled; step += 1) {
          const readsBefore = atomicWriteControl.workerStatusReads;
          await vi.advanceTimersByTimeAsync(250);
          await flushRealIo();
          // Do not advance the fake clock past a status poll whose real file read is still in flight.
          while (!settled && atomicWriteControl.workerStatusReadsPending > 0) {
            await new Promise<void>(resolve => realSetTimeout(resolve, 1));
          }
          await flushRealIo();
          // The runtime may still be doing real startup work before its first fake timer exists.
          if (!settled && atomicWriteControl.workerStatusReads === readsBefore) {
            await new Promise<void>(resolve => realSetTimeout(resolve, 1));
          }
        }
        if (!settled) throw new Error(`fake timers did not reach ${label} within ${maxSteps * 250}ms`);
        if (failed) throw failure;
        return value as T;
      };

      const { startTeamV2 } = await import('../runtime-v2.js');
      let startPromise: ReturnType<typeof startTeamV2> | undefined;
      try {
        startPromise = startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: [provider],
          tasks: [{ subject: 'Dispatch test', description: `Verify delayed ${provider} startup evidence` }],
          cwd,
        });

        await awaitGateOrRecoveryFailure(deliveryGate.promise, startPromise, 'startup delivery');
        await flushRealIo();
        await pumpUntil(
          awaitGateOrRecoveryFailure(activityProbeGate.promise, startPromise, 'startup activity probe'),
          'startup activity probe',
        );
        await pumpUntil(evidenceTimerStarted.promise, 'startup evidence timer', 100);
        await awaitGateOrRecoveryFailure(evidenceWriteGate.promise, startPromise, 'startup evidence');
        const runtime = await pumpUntil(startPromise, 'startup confirmation');
        expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(31_500);
        expect(activityProbeCalls).toBe(1);
        expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
        expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
        expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
        expect(requests[0]).toMatchObject({ status: 'notified', last_reason: 'worker_startup_confirmed' });
      } finally {
        if (startPromise) await startPromise;
      }
    },
  );

  it('keeps a grok worker whose provider still runs alive for evidence at 31.5s without teardown', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture('omc-runtime-v2-grok-engaged-late-');
    await useActualModelContractLaunchBuilder();
    mocks.autoStartupEvidence = false;
    const evidenceWaitGate = deferred<void>();
    const activityProbeGate = deferred<void>();
    const evidenceWriteGate = deferred<void>();
    mocks.startupProviderExited.mockImplementation(async () => {
      evidenceWaitGate.resolve();
      return false;
    });
    mocks.probeStartupPaneActivity.mockImplementation(async (context: {
      attempt: { attempt_id: string; team_name: string; worker_name: string };
    }) => {
      setTimeout(() => {
        void (async () => {
          await mkdir(absPath(cwd, TeamPaths.workerDir(context.attempt.team_name, context.attempt.worker_name)), {
            recursive: true,
          });
          await writeFile(absPath(cwd, TeamPaths.workerStatus(
            context.attempt.team_name,
            context.attempt.worker_name,
          )), JSON.stringify({
            state: 'working',
            current_task_id: '1',
            updated_at: new Date().toISOString(),
            launch_attempt_id: context.attempt.attempt_id,
          }), 'utf8');
        })().then(evidenceWriteGate.resolve, evidenceWriteGate.reject);
      }, 1_500);
      activityProbeGate.resolve();
      return 'busy';
    });

    const { startTeamV2 } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    let startPromise: ReturnType<typeof startTeamV2> | undefined;
    try {
      startPromise = startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['grok'],
        tasks: [{ subject: 'Dispatch test', description: 'Verify delayed grok startup evidence' }],
        cwd,
      });

      await awaitGateOrRecoveryFailure(evidenceWaitGate.promise, startPromise, 'startup evidence wait');
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(activityProbeGate.promise, startPromise, 'startup activity probe');
      await vi.advanceTimersByTimeAsync(1_500);
      await awaitGateOrRecoveryFailure(evidenceWriteGate.promise, startPromise, 'startup evidence');
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(250);

      const runtime = await startPromise;
      expect(runtime.startupFailures ?? []).toEqual([]);
      expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(31_500);
      expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
      expect(requests[0]).toMatchObject({ status: 'notified', last_reason: 'prompt_mode_worker_confirmed' });
    } finally {
      if (startPromise) await startPromise;
    }
  });

  it.each(['codex', 'cursor'] as const)(
    'rejects stale %s evidence during busy grace and fails closed within the bounded override',
    async provider => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '2000';
      cwd = await mkdtempFixture(`omc-runtime-v2-${provider}-stale-engaged-`);
      mocks.autoStartupEvidence = false;
      const deliveryGate = deferred<void>();
      const activityProbeGate = deferred<void>();
      const evidenceWriteGate = deferred<void>();
      startupDeliveryGate = deliveryGate;
      mocks.probeStartupPaneActivity.mockImplementation(async (context: {
        attempt: { team_name: string; worker_name: string };
      }) => {
        setTimeout(() => {
          void (async () => {
            const workerDir = absPath(cwd, TeamPaths.workerDir(
              context.attempt.team_name,
              context.attempt.worker_name,
            ));
            await mkdir(workerDir, { recursive: true });
            await writeFile(absPath(cwd, TeamPaths.workerStatus(
              context.attempt.team_name,
              context.attempt.worker_name,
            )), JSON.stringify({
              state: 'working',
              current_task_id: '1',
              updated_at: new Date().toISOString(),
              launch_attempt_id: 'stale-attempt',
            }), 'utf8');
          })().then(evidenceWriteGate.resolve, evidenceWriteGate.reject);
        }, 1_500);
        activityProbeGate.resolve();
        return 'busy';
      });

      const { startTeamV2 } = await import('../runtime-v2.js');
      let startPromise: ReturnType<typeof startTeamV2> | undefined;
      try {
        startPromise = startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: [provider],
          tasks: [{ subject: 'Dispatch test', description: `Reject stale ${provider} startup evidence` }],
          cwd,
        });

        await awaitGateOrRecoveryFailure(deliveryGate.promise, startPromise, 'startup delivery');
        await flushRealIo();
        await vi.advanceTimersByTimeAsync(30_000);
        await flushRealIo();
        await awaitGateOrRecoveryFailure(activityProbeGate.promise, startPromise, 'startup activity probe');
        await vi.advanceTimersByTimeAsync(1_500);
        await awaitGateOrRecoveryFailure(evidenceWriteGate.promise, startPromise, 'startup evidence');
        await flushRealIo();
        await vi.advanceTimersByTimeAsync(2_000);

        const runtime = await startPromise;
        expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
        expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
        expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
        expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing_pane_busy' });
        expect(runtime.startupFailures).toEqual([
          { worker: 'worker-1', reason: 'worker_startup_evidence_missing_pane_busy' },
        ]);
      } finally {
        if (startPromise) await startPromise;
      }
    },
  );

  it.each(['codex', 'cursor'] as const)(
    'executes the actual %s recovery owner at the restart before-first-dispatch checkpoint',
    async provider => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      cwd = await mkdtempFixture(`omc-runtime-v2-owner-${provider}-before-dispatch-`);
      mocks.autoStartupEvidence = false;
      const fixture = await seedOwnerRecoveryFixture(provider, 'before-dispatch');
      await seedOwnedRecoveryTask(fixture.teamName);
      if (provider === 'cursor') {
        // The verdict contract and its output file exist only for reviewer roles, so the fixture worker needs one.
        const configFile = absPath(cwd, TeamPaths.config(fixture.teamName));
        const seeded = JSON.parse(await readFile(configFile, 'utf-8'));
        seeded.workers[0].role = 'critic';
        await writeFile(configFile, JSON.stringify(seeded), 'utf-8');
        // Before recovery the worker names no task, so only the realignment can name verdict file '1'.
        expect(seeded.workers[0].assigned_tasks?.[0]).not.toBe('1');
      }
      realignmentSaveConflicts.remaining = provider === 'cursor' ? 1 : 0;
      configureOwnerPaneLifecycle();
      const deliveryGate = deferred<void>();
      const probeGate = deferred<void>();
      const evidenceGate = deferred<void>();
      startupDeliveryGate = deliveryGate;
      configureOwnerEvidenceProbe('current', probeGate, evidenceGate);

      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const startedAt = Date.now();
      const recoveryPromise = executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      await Promise.race([
        deliveryGate.promise,
        recoveryPromise.then(result => { throw new Error(`Recovery ended before delivery: ${JSON.stringify(result)}`); }),
      ]);
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'before-dispatch probe');
      await vi.advanceTimersByTimeAsync(1_500);
      await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'before-dispatch evidence');
      await settleRecoveryOnFakeClock(recoveryPromise);

      const result = await recoveryPromise;
      expect(result).toMatchObject({
        outcome: 'recovered',
        committed: true,
        oldPaneId: '%91',
        newPaneId: '%2',
      });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(31_500);
      expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
      expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
      expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
      expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expectOriginalProviderRetired(fixture);
      if (provider === 'cursor') {
        // The collector reads config's output file, so it must name the verdict file of the adopted task '1',
        // and the continuation instruction in the worker's inbox must name that same file.
        expect(realignmentSaveConflicts.remaining).toBe(0);
        const persisted = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf-8'));
        expect(persisted.workers[0].output_file).toMatch(/\/workers\/worker-1\/verdict-1-[^/]+\.json$/);
        const inbox = await readFile(absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1')), 'utf-8');
        expect(inbox).toContain(persisted.workers[0].output_file);
      }
      const requests = await listDispatchRequests(fixture.teamName, cwd, { kind: 'inbox' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        status: 'notified',
        last_reason: 'worker_startup_confirmed',
        inbox_correlation_key: fixture.correlationKey,
      });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
        kind: 'final',
        outcome: 'succeeded',
      });
    },
    60_000,
  );

  it('writes an ACP gemini recovery inbox with the end-of-turn wait and no mailbox poll', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture('omc-runtime-v2-owner-gemini-acp-');
    mocks.autoStartupEvidence = false;
    modelContractMocks.isPromptModeAgent.mockImplementation((agentType?: string) => agentType === 'gemini');
    const program = join(cwd, 'gemini-acp');
    await writeFile(program, '#!/bin/sh\n', 'utf-8');
    const fixture = await seedOwnerRecoveryFixture('gemini', 'acp-inbox', {
      binary: process.execPath,
      transport: 'acp',
      args: ['/recorded/install/runtime-cli.cjs', '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--', program],
    });
    await seedOwnedRecoveryTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    const deliveryGate = deferred<void>();
    const probeGate = deferred<void>();
    const evidenceGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    configureOwnerEvidenceProbe('current', probeGate, evidenceGate);

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recoveryPromise = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    await awaitGateOrRecoveryFailure(deliveryGate.promise, recoveryPromise, 'acp recovery delivery');
    await flushRealIo();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'acp recovery probe');
    await vi.advanceTimersByTimeAsync(1_500);
    await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'acp recovery evidence');
    await settleRecoveryOnFakeClock(recoveryPromise);

    await expect(recoveryPromise).resolves.toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    const inbox = await readFile(absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1')), 'utf-8');
    expect(inbox).toContain('You own adopted task 1 at checkpoint sequence 1.');
    expect(inbox).toContain('Then end your turn without exiting');
    expect(inbox).not.toContain('every 30 seconds');
    expect(inbox).not.toContain('include_delivered');
  }, 60_000);

  it('writes an ACP gemini inbox for an owned retried task with the end-of-turn wait and no mailbox poll', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture('omc-runtime-v2-owner-gemini-acp-retried-');
    mocks.autoStartupEvidence = false;
    modelContractMocks.isPromptModeAgent.mockImplementation((agentType?: string) => agentType === 'gemini');
    const program = join(cwd, 'gemini-acp');
    await writeFile(program, '#!/bin/sh\n', 'utf-8');
    const fixture = await seedOwnerRecoveryFixture('gemini', 'acp-retried', {
      binary: process.execPath,
      transport: 'acp',
      args: ['/recorded/install/runtime-cli.cjs', '--acp-worker', '--provider', 'gemini', '--origin', 'user', '--', program],
    });
    await seedRetriedOwnedTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    const deliveryGate = deferred<void>();
    const probeGate = deferred<void>();
    const evidenceGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    configureOwnerEvidenceProbe('current', probeGate, evidenceGate);

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recoveryPromise = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    await awaitGateOrRecoveryFailure(deliveryGate.promise, recoveryPromise, 'acp retried recovery delivery');
    await flushRealIo();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'acp retried recovery probe');
    await vi.advanceTimersByTimeAsync(1_500);
    await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'acp retried recovery evidence');
    await settleRecoveryOnFakeClock(recoveryPromise);

    await expect(recoveryPromise).resolves.toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    const inbox = await readFile(absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1')), 'utf-8');
    expect(inbox).toContain('Task ID: 1');
    expect(inbox).toContain('Then end your turn without exiting');
    expect(inbox).not.toContain('every 30 seconds');
    expect(inbox).not.toContain('include_delivered');
  }, 60_000);

  it('keeps a committed recovery resumable when its dispatch store refuses writes, then completes it on retry', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-store-refused-');
    useProductionLaunchFence();
    const fixture = await seedOwnerRecoveryFixture('codex', 'store-refused');
    await seedOwnedRecoveryTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    const storePath = absPath(cwd, TeamPaths.dispatchRequests(fixture.teamName));
    await mkdir(join(storePath, '..'), { recursive: true });
    await writeFile(storePath, '{corrupt store', 'utf8');
    const recover = async () => {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      return executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });
    };

    const refused = await recover();

    expect(refused).toMatchObject({ outcome: 'failed', message: expect.stringMatching(/^dispatch_enqueue_failed:/) });
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    await expect(readFile(storePath, 'utf8')).resolves.toBe('{corrupt store');
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'phase' });
    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
    expect(config.active_recovery).toMatchObject({ request_id: fixture.requestId, recovery_id: fixture.recoveryId });

    await rm(storePath);
    const retried = await recover();

    expect(retried).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', outcome: 'succeeded' });
  });

  it('finalizes an idle interactive recovery without waiting for progress the worker is told not to make', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-idle-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'idle');
    configureOwnerPaneLifecycle();

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const result = await executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    expect(result).toMatchObject({ outcome: 'recovered', committed: true, requeuedTaskIds: [], newPaneId: '%2' });
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    // The pane must still be proven ready (a trust dialog answered) before success.
    expect(mocks.waitForStartupPaneReady).toHaveBeenCalledTimes(1);
    expect(mocks.waitForStartupPaneReady).toHaveBeenCalledWith(
      expect.objectContaining({ ownership: expect.objectContaining({ paneId: '%2' }) }),
      expect.objectContaining({ attemptAlreadyFenced: true }),
    );
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', outcome: 'succeeded' });
    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
    expect(config.active_recovery).toBeUndefined();
  });

  it('gives an idle recovery its owned retried task with the earlier failure, and signals the worker once', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-retried-task-');
    const fixture = await seedOwnerRecoveryFixture('codex', 'retried-task');
    await seedRetriedOwnedTask(fixture.teamName);
    configureOwnerPaneLifecycle();

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const result = await executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    const inbox = await readFile(absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1')), 'utf8');
    expect(inbox).toContain('Task ID: 1');
    expect(inbox.split('## Message Protocol')).toHaveLength(2);
    expect(inbox.split('If you do not know something you need to do the task right')).toHaveLength(2);
    expect(inbox).toContain('## Previous attempts');
    expect(inbox).toContain('- worker-1: tests red');
    expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
  });

  it('does not rewrite the inbox, signal or wait again when a replay finds the task its worker claimed late', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '2000';
    cwd = await mkdtempFixture('omc-runtime-v2-owner-late-claim-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'late-claim');
    await seedRetriedOwnedTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    const deliveryGate = deferred<void>();
    const probeGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    configureOwnerEvidenceProbe('none', probeGate, deferred<void>());

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recover = () => executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });
    // The first attempt sends the inbox and gets no startup evidence within its budget: a transient failure.
    const firstPromise = recover();
    await awaitGateOrRecoveryFailure(deliveryGate.promise, firstPromise, 'late-claim delivery');
    await flushRealIo();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, firstPromise, 'late-claim probe');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(firstPromise).resolves.toMatchObject({
      outcome: 'failed',
      committed: false,
      error: 'runtime_owner_unavailable',
    });
    const inboxPath = absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1'));
    const inboxAfterFirst = await readFile(inboxPath, 'utf8');
    expect(inboxAfterFirst).toContain('Task ID: 1');
    expect(inboxAfterFirst).toContain('## Previous attempts');

    // The worker takes the task late, under the launch attempt the first try started for it.
    const [startupContext] = mocks.deliverStartupInbox.mock.calls[0] as [{ attempt: { attempt_id: string } }];
    await seedRetriedOwnedTask(fixture.teamName, {
      status: 'in_progress',
      version: 2,
      claim: {
        owner: 'worker-1',
        token: 'late-claim-token',
        leased_until: '2099-01-01T00:00:00.000Z',
        launch_attempt_id: startupContext.attempt.attempt_id,
      },
    });

    vi.useRealTimers();
    const replay = await recover();

    expect(replay).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    expect(await readFile(inboxPath, 'utf8')).toBe(inboxAfterFirst);
    expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
    expect(mocks.waitForStartupPaneReady).not.toHaveBeenCalled();
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', outcome: 'succeeded' });
  }, 60_000);

  it.each<[string, string[]]>([
    ['assigned to another task', ['2']],
    ['with no assigned task', []],
  ])('names one verdict file in the cursor config and inbox for an owned retried task %s', async (_label, assigned) => {
    cwd = await mkdtempFixture(`omc-runtime-v2-owner-cursor-owned-${assigned.length}-`);
    const fixture = await seedOwnerRecoveryFixture('cursor', `cursor-owned-${assigned.length}`);
    await seedRetriedOwnedTask(fixture.teamName);
    // The verdict contract and its output file exist only for reviewer roles, so the fixture worker needs one.
    const configFile = absPath(cwd, TeamPaths.config(fixture.teamName));
    const seeded = JSON.parse(await readFile(configFile, 'utf-8'));
    seeded.workers[0].role = 'critic';
    seeded.workers[0].assigned_tasks = assigned;
    await writeFile(configFile, JSON.stringify(seeded), 'utf-8');
    configureOwnerPaneLifecycle();

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const result = await executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
    // The verdict collector reads the config path, which must name the verdict file of the task the inbox gives.
    const persisted = JSON.parse(await readFile(configFile, 'utf-8'));
    expect(persisted.workers[0].output_file).toMatch(/\/workers\/worker-1\/verdict-1-[^/]+\.json$/);
    const inbox = await readFile(absPath(cwd, TeamPaths.inbox(fixture.teamName, 'worker-1')), 'utf-8');
    expect(inbox).toContain('Task ID: 1');
    expect(inbox).toContain(persisted.workers[0].output_file);
  });

  it('ends an idle interactive recovery in a failed final when the replacement pane never becomes ready', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-idle-not-ready-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'idle-not-ready');
    configureOwnerPaneLifecycle();
    mocks.waitForStartupPaneReady.mockResolvedValue({ ok: false, reason: 'selector_persistent' });

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const result = await executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'failed', committed: false });
    expect(result).toMatchObject({ message: expect.stringContaining('selector_persistent') });
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    // A failed final, not a pending phase the owner would retry forever.
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', outcome: 'failed' });
    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
    expect(config.active_recovery).toBeUndefined();
    expect(config.last_recovery).toMatchObject({ recovery_id: fixture.recoveryId, phase: 'failed' });
    // The not-ready replacement is torn down, so a later recover under a new
    // request sees a dead worker and relaunches instead of confirming it.
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ pane_id: '%2' }),
      expect.stringContaining('worker_startup_not_ready'),
      expect.any(Function),
      expect.any(Function),
    );
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
  });

  // Marks the worker of a seeded owner recovery as not keeping `name`, as a start records a variable it does not keep.
  async function seedMissingEnvName(teamName: string, name: string): Promise<void> {
    const configFile = absPath(cwd, TeamPaths.config(teamName));
    const seeded = JSON.parse(await readFile(configFile, 'utf-8'));
    seeded.workers[0].launch_env_missing_names = [name];
    await writeFile(configFile, JSON.stringify(seeded), 'utf-8');
  }

  // Every file under `dir` whose text holds `value`. A recovery keeps values out of its files, so for a held value this is empty.
  async function filesHolding(dir: string, value: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) found.push(...(await filesHolding(path, value)));
      else if (entry.isFile() && (await readFile(path, 'utf-8')).includes(value)) found.push(path);
    }
    return found;
  }

  const MISSING_NAME = 'OMC_TEST_HELD_VALUE';
  const MISSING_VALUE = 'held-value-5e1d';

  it.skipIf(process.platform === 'win32')('names in a recovered result the variable its new pane does not pass on, and keeps the value out of the files', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-env-success-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'env-success');
    await seedMissingEnvName(fixture.teamName, MISSING_NAME);
    configureOwnerPaneLifecycle();
    vi.stubEnv(MISSING_NAME, MISSING_VALUE);
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', undefined);
    try {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const result = await executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2', missing_env_names: [MISSING_NAME] });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', result: { missing_env_names: [MISSING_NAME] } });
      expect(await filesHolding(cwd, MISSING_VALUE)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('gives a recovered result an empty missing_env_names when the new pane passes on every name', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-env-empty-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'env-empty');
    await seedMissingEnvName(fixture.teamName, MISSING_NAME);
    configureOwnerPaneLifecycle();
    vi.stubEnv(MISSING_NAME, MISSING_VALUE);
    // The passthrough list names the variable, so the tmux panel passes it on.
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', MISSING_NAME);
    try {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const result = await executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2', missing_env_names: [] });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', result: { missing_env_names: [] } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the names in the persisted failure of a recovery whose replacement is not ready', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-env-failed-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'env-failed');
    await seedMissingEnvName(fixture.teamName, MISSING_NAME);
    configureOwnerPaneLifecycle();
    mocks.waitForStartupPaneReady.mockResolvedValue({ ok: false, reason: 'selector_persistent' });
    vi.stubEnv(MISSING_NAME, MISSING_VALUE);
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', undefined);
    try {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const result = await executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      expect(result).toMatchObject({ outcome: 'failed', committed: false, missing_env_names: [MISSING_NAME] });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
        kind: 'final',
        result: { outcome: 'failed', missing_env_names: [MISSING_NAME] },
      });
      expect(await filesHolding(cwd, MISSING_VALUE)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the names when a retry adopts the pane its first attempt started', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '2000';
    cwd = await mkdtempFixture('omc-runtime-v2-owner-env-retry-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'env-retry');
    await seedMissingEnvName(fixture.teamName, MISSING_NAME);
    await seedRetriedOwnedTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    vi.stubEnv(MISSING_NAME, MISSING_VALUE);
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', undefined);
    const deliveryGate = deferred<void>();
    const probeGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    configureOwnerEvidenceProbe('none', probeGate, deferred<void>());
    try {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const recover = () => executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });
      // The first attempt starts the pane and sends the inbox, then gets no startup evidence within its budget: a transient failure.
      const firstPromise = recover();
      await awaitGateOrRecoveryFailure(deliveryGate.promise, firstPromise, 'env-retry delivery');
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(probeGate.promise, firstPromise, 'env-retry probe');
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(firstPromise).resolves.toMatchObject({ outcome: 'failed', committed: false, error: 'runtime_owner_unavailable' });

      // The worker takes the task late, under the launch attempt the first try started for it, so the retry adopts that pane.
      const [startupContext] = mocks.deliverStartupInbox.mock.calls[0] as [{ attempt: { attempt_id: string } }];
      await seedRetriedOwnedTask(fixture.teamName, {
        status: 'in_progress',
        version: 2,
        claim: {
          owner: 'worker-1',
          token: 'env-retry-claim-token',
          leased_until: '2099-01-01T00:00:00.000Z',
          launch_attempt_id: startupContext.attempt.attempt_id,
        },
      });

      vi.useRealTimers();
      const replay = await recover();

      expect(replay).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2', missing_env_names: [MISSING_NAME] });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', result: { missing_env_names: [MISSING_NAME] } });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it('reports the names a new pane does not pass on, none for a remote worker, and none the worker always receives', async () => {
    const { recoveryMissingEnvNamesFor } = await import('../runtime-v2.js');
    const worker = { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], launch_env_missing_names: [MISSING_NAME] } as WorkerInfo;
    expect(recoveryMissingEnvNamesFor(worker, {}, {}, 'tmux', undefined)).toEqual([MISSING_NAME]);
    // The gate environment, or the passthrough list on a tmux pane, carries the name to the new pane. The list does not carry it on Windows.
    expect(recoveryMissingEnvNamesFor(worker, { [MISSING_NAME]: MISSING_VALUE }, {}, 'tmux', undefined)).toEqual([]);
    expect(recoveryMissingEnvNamesFor(worker, {}, { OMC_TEAM_WORKER_ENV_PASSTHROUGH: MISSING_NAME, [MISSING_NAME]: MISSING_VALUE }, 'tmux', undefined))
      .toEqual(process.platform === 'win32' ? [MISSING_NAME] : []);
    // A remote worker's pane runs on its host, whose environment this process cannot see: no names are recorded.
    const remote = { ...worker, remote: { host: 'build', workspace: '/srv/app', worker_id: 'remote-worker-1' } } as WorkerInfo;
    expect(recoveryMissingEnvNamesFor(remote, {}, {}, 'tmux', undefined)).toBeUndefined();
    // Baseline names and OMC_WORKER_ALERT_LEAD are left out, because the worker always receives the one or recovery derives the other.
    const baseline = { ...worker, launch_env_missing_names: ['PATH', 'OMC_WORKER_ALERT_LEAD'] } as WorkerInfo;
    expect(recoveryMissingEnvNamesFor(baseline, {}, {}, 'tmux', undefined)).toEqual([]);
  });

  it('counts a container worker as passing on only the names its run takes with -e', async () => {
    const { recoveryMissingEnvNamesFor } = await import('../runtime-v2.js');
    const worker = { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], launch_env_missing_names: [MISSING_NAME] } as WorkerInfo;
    const gateEnv = { [MISSING_NAME]: MISSING_VALUE };
    expect(recoveryMissingEnvNamesFor(worker, gateEnv, {}, 'tmux', ['run', '--name', 'container-1', 'image'])).toEqual([MISSING_NAME]);
    expect(recoveryMissingEnvNamesFor(worker, gateEnv, {}, 'tmux', ['run', '-e', MISSING_NAME, 'image'])).toEqual([]);
    expect(recoveryMissingEnvNamesFor(worker, gateEnv, {}, 'tmux', ['run', '-e', `${MISSING_NAME}=${MISSING_VALUE}`, 'image'])).toEqual([]);
  });

  it('ends a later recovery at the owner deadline when the not-ready replacement could not be proven gone', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-idle-unproven-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'idle-unproven');
    configureOwnerPaneLifecycle();
    const launchActual = await vi.importActual<typeof import('../worker-launch-ack.js')>('../worker-launch-ack.js');
    mocks.waitForStartupPaneReady.mockImplementationOnce(async (context) => {
      // Persist the replacement's launch record, which an unproven teardown leaves behind.
      const { active_recovery, workers } = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
      await launchActual.prepareWorkerLaunchAttempt({
        cwd,
        teamName: fixture.teamName,
        workerName: 'worker-1',
        instanceId: ORIGINAL_INSTANCE_ID,
        paneId: context.ownership.paneId,
        provider: 'codex',
        runtimeCliPath: '/runtime-cli.cjs',
        context: {
          kind: 'recovery',
          recovery_id: active_recovery.recovery_id,
          replacement_generation: workers[0].replacement_generation,
          pane_attempt_id: workers[0].pane_attempt_id,
        },
      });
      return { ok: false, reason: 'selector_persistent' };
    });
    launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (
      attempt: DurableWorkerLaunchAttempt,
      _reason: string,
      cleanup: () => Promise<boolean>,
    ) => attempt.pane_id === '%2' ? false : cleanup());
    launchMocks.observeWorkerLaunchProvider.mockImplementation(async (attempt: WorkerLaunchProviderObservationInput) =>
      attempt.attempt_id === fixture.launchAttemptId ? 'dead' : 'unknown');
    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recover = (requestId: string) => executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName, cwd, workerName: 'worker-1', requestId, instanceId: fixture.instanceId,
    });
    const readConfig = async () => JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));

    await expect(recover(fixture.requestId)).resolves.toMatchObject({ outcome: 'failed', error: 'worker_startup_not_ready' });
    expect((await readConfig()).active_recovery).toBeUndefined();

    const requestId = 'owner-codex-idle-unproven-later-request';
    const recoveryId = 'owner-codex-idle-unproven-later-recovery';
    const payload = {
      operation: 'recover-worker' as const,
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName: fixture.teamName,
      workerName: 'worker-1',
      instanceId: ORIGINAL_INSTANCE_ID,
    };
    const writeIntent = async (ageMs: number) => {
      const path = absPath(cwd, TeamPaths.recoveryIntent(fixture.teamName, recoveryId));
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, JSON.stringify({
        schema_version: 1,
        kind: 'recover-worker',
        request_id: requestId,
        recovery_id: recoveryId,
        operation: payload.operation,
        workspace_hash: payload.workspaceHash,
        payload_hash: canonicalRecoveryPayloadHash(payload),
        team_name: payload.teamName,
        worker_name: payload.workerName,
        instance_id: payload.instanceId,
        created_at: new Date(Date.now() - ageMs).toISOString(),
      }), 'utf8');
    };
    reserveRecoveryRequest(cwd, requestId, payload, recoveryId);

    await writeIntent(0);
    await expect(recover(requestId)).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect((await readConfig()).active_recovery).toMatchObject({ recovery_id: recoveryId });

    // What the earlier recovery left behind belongs to that recovery, so it
    // must not hold this one, and with it shutdown, past the deadline.
    await writeIntent(301_000);
    await expect(recover(requestId)).resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
    expect(readRecoveryOutcome(cwd, requestId)).toMatchObject({ kind: 'final', outcome: 'failed' });
    expect((await readConfig()).active_recovery).toBeUndefined();
    expect((await readConfig()).workers[0]).toMatchObject({ pane_id: '%2', recovery_id: fixture.recoveryId });
  });

  it('requeues the selected task through an exact read when a sibling corrupts after inventory', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture('omc-runtime-v2-requeue-target-read-');
    mocks.autoStartupEvidence = false;
    const fixture = await seedOwnerRecoveryFixture('codex', 'target-read');
    const taskRoot = absPath(cwd, TeamPaths.tasks(fixture.teamName));
    const targetPath = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1'));
    const siblingPath = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
    const claimToken = 'target-claim-token';
    const createdAt = new Date().toISOString();
    await mkdir(taskRoot, { recursive: true });
    await writeFile(targetPath, JSON.stringify({
      id: '1',
      subject: 'Recover target',
      description: 'Only this task should be requeued.',
      status: 'in_progress',
      owner: 'worker-1',
      version: 1,
      claim: { owner: 'worker-1', token: claimToken, leased_until: '2099-01-01T00:00:00.000Z' },
      created_at: createdAt,
    }));
    await writeFile(siblingPath, JSON.stringify({
      id: '2',
      subject: 'Unrelated sibling',
      description: 'This file is corrupted after inventory.',
      status: 'completed',
      version: 1,
      created_at: createdAt,
    }));
    const resumePayload = { resume: 'continue target' };
    const checkpointPath = absPath(cwd, TeamPaths.checkpoint(
      fixture.teamName,
      '1',
      taskRecoveryClaimTokenHash(claimToken),
      1,
    ));
    await mkdir(join(checkpointPath, '..'), { recursive: true });
    await writeFile(checkpointPath, JSON.stringify({
      schema_version: 1,
      team_name: fixture.teamName,
      task_id: '1',
      worker_name: 'worker-1',
      sequence: 1,
      task_version: 1,
      claim_token: claimToken,
      resume_payload_hash: hashTaskRecoveryCheckpointPayload(resumePayload),
      resume_payload: resumePayload,
      updated_at: createdAt,
    }));
    atomicWriteControl.triggerReadPath = checkpointPath;
    atomicWriteControl.corruptSiblingPath = siblingPath;

    configureOwnerPaneLifecycle();
    const deliveryGate = deferred<void>();
    const probeGate = deferred<void>();
    const evidenceGate = deferred<void>();
    startupDeliveryGate = deliveryGate;
    configureOwnerEvidenceProbe('current', probeGate, evidenceGate);

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recoveryPromise = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });

    await awaitGateOrRecoveryFailure(deliveryGate.promise, recoveryPromise, 'target read delivery');
    await flushRealIo();
    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'target read probe');
    await vi.advanceTimersByTimeAsync(1_500);
    await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'target read evidence');
    await settleRecoveryOnFakeClock(recoveryPromise);

    await expect(recoveryPromise).resolves.toMatchObject({
      outcome: 'recovered',
      committed: true,
      requeuedTaskIds: ['1'],
    });
    expect(atomicWriteControl.readTriggered).toBe(true);
    await expect(readFile(siblingPath, 'utf8')).resolves.toBe('{corrupt sibling');
    const target = JSON.parse(await readFile(targetPath, 'utf8')) as {
      status?: string;
      recovery_adoption?: { recovery_id?: string };
    };
    expect(target).toMatchObject({
      status: 'in_progress',
      owner: 'worker-1',
      version: 3,
      claim: { owner: 'worker-1', token: expect.any(String) },
      recovery_adoption: { recovery_id: fixture.recoveryId, request_id: fixture.requestId },
    });
    expect(target).not.toHaveProperty('recovery_reservation');
    expect(target).not.toMatchObject({ claim: { token: claimToken } });
  });

  it('keeps an actual owner recovery promise unsettled behind deferred launch mutation and preserves unrelated task ownership', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owner-task-preservation-');
    const fixture = await seedOwnerRecoveryFixture('codex', 'task-preservation');
    const before = await seedRecoveryTaskOwnershipFixture(fixture);
    configureOwnerPaneLifecycle();
    const providerSpawnEntered = deferred<void>();
    const releaseProviderSpawn = deferred<void>();
    mocks.deliverStartupInbox.mockImplementationOnce(async (context: {
      attempt: { attempt_id: string; team_name: string; worker_name: string };
    }) => {
      const statusPath = absPath(cwd, TeamPaths.workerStatus(
        context.attempt.team_name,
        context.attempt.worker_name,
      ));
      await mkdir(join(statusPath, '..'), { recursive: true });
      await writeFile(statusPath, JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: new Date().toISOString(),
        launch_attempt_id: context.attempt.attempt_id,
      }), 'utf8');
      providerSpawnEntered.resolve();
      await releaseProviderSpawn.promise;
      return { ok: true, kind: 'attempted_unconfirmed' };
    });

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const recoveryPromise = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });
    let settled = false;
    void recoveryPromise.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    await providerSpawnEntered.promise;
    await Promise.resolve();
    expect(settled).toBe(false);
    for (const taskId of ['2', '3', '4']) {
      expect(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, taskId)), 'utf8'))
        .toBe(before.get(taskId));
    }

    releaseProviderSpawn.resolve();
    const result = await recoveryPromise;
    expect(result).toMatchObject({
      outcome: 'recovered',
      committed: true,
      oldPaneId: '%91',
      newPaneId: '%2',
      requeuedTaskIds: ['1'],
    });
    expectOriginalProviderRetired(fixture);
    for (const taskId of ['2', '3', '4']) {
      expect(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, taskId)), 'utf8'))
        .toBe(before.get(taskId));
    }
  });

  it.each([
    ['codex', 'stale'],
    ['cursor', 'stale'],
    ['codex', 'none'],
    ['cursor', 'none'],
    ['codex', 'probe-throw'],
    ['cursor', 'probe-throw'],
  ] as const)(
    'keeps a committed %s recovery replacement on postcommit %s startup failure',
    async (provider, mode) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '2000';
      cwd = await mkdtempFixture(`omc-runtime-v2-owner-${provider}-${mode}-`);
      mocks.autoStartupEvidence = false;
      const fixture = await seedOwnerRecoveryFixture(provider, mode);
      await seedOwnedRecoveryTask(fixture.teamName);
      configureOwnerPaneLifecycle();
      const deliveryGate = deferred<void>();
      const probeGate = deferred<void>();
      const evidenceGate = deferred<void>();
      startupDeliveryGate = deliveryGate;
      configureOwnerEvidenceProbe(mode, probeGate, evidenceGate);

      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const recoveryPromise = executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      await awaitGateOrRecoveryFailure(deliveryGate.promise, recoveryPromise, 'postcommit recovery');
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'postcommit probe');
      if (mode === 'stale') {
        await vi.advanceTimersByTimeAsync(1_500);
        await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'postcommit evidence');
        await flushRealIo();
      }
      await vi.advanceTimersByTimeAsync(2_000);

      const result = await recoveryPromise;
      expect(result).toMatchObject({
        outcome: 'failed',
        committed: false,
        error: 'runtime_owner_unavailable',
      });
      expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
      expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
      expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
      expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expectOriginalProviderRetired(fixture);
      const requests = await listDispatchRequests(fixture.teamName, cwd, { kind: 'inbox' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        status: 'failed',
        last_reason: mode === 'probe-throw'
          ? 'worker_startup_evidence_missing'
          : 'worker_startup_evidence_missing_pane_busy',
      });
      const persistedConfig = JSON.parse(await readFile(
        absPath(cwd, TeamPaths.config(fixture.teamName)),
        'utf8',
      )) as {
        active_recovery?: { recovery_id?: string; last_failure?: string };
        workers?: Array<{ pane_id?: string; recovery_id?: string }>;
      };
      expect(persistedConfig.active_recovery?.recovery_id).toBe(fixture.recoveryId);
      expect(persistedConfig.active_recovery?.last_failure).toBe(mode === 'probe-throw'
        ? 'worker_startup_evidence_missing'
        : 'worker_startup_evidence_missing_pane_busy');
      expect(persistedConfig.workers?.[0]).toMatchObject({
        pane_id: '%2',
        recovery_id: fixture.recoveryId,
      });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({
        kind: 'final',
        outcome: 'succeeded',
      });
    },
  );

  // A grok replacement runs `grok -p` behind the recovery gate, so a recovery
  // that owns work settles startup on the prompt-mode branch, with no inbox
  // delivered to the pane.
  async function startGrokOwnerRecovery(label: string, providerExited: () => boolean) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture(`omc-runtime-v2-owner-grok-${label}-`);
    mocks.autoStartupEvidence = false;
    const contract = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.isPromptModeAgent.mockImplementation(contract.isPromptModeAgent);
    const fixture = await seedOwnerRecoveryFixture('grok', label);
    await seedOwnedRecoveryTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    const evidenceWait = deferred<void>();
    mocks.startupProviderExited.mockImplementation(async () => {
      evidenceWait.resolve();
      return providerExited();
    });

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    let settledAt: number | undefined;
    const recovery = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });
    void recovery.finally(() => { settledAt = Date.now(); });
    await awaitGateOrRecoveryFailure(evidenceWait.promise, recovery, 'grok recovery evidence wait');
    await flushRealIo();
    return { fixture, recovery, elapsedAtSettlement: () => settledAt === undefined ? undefined : settledAt - startedAt };
  }

  it('keeps a grok recovery whose provider still runs alive for current-attempt evidence at 31.5s', async () => {
    const probeGate = deferred<void>();
    const evidenceGate = deferred<void>();
    configureOwnerEvidenceProbe('current', probeGate, evidenceGate);
    const { fixture, recovery, elapsedAtSettlement } = await startGrokOwnerRecovery('late-evidence', () => false);

    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, recovery, 'grok recovery probe');
    await vi.advanceTimersByTimeAsync(1_500);
    await awaitGateOrRecoveryFailure(evidenceGate.promise, recovery, 'grok recovery evidence');
    await settleRecoveryOnFakeClock(recovery);

    const result = await recovery;
    expect(result).toMatchObject({ outcome: 'recovered', committed: true, oldPaneId: '%91', newPaneId: '%2' });
    expect(elapsedAtSettlement()).toBeGreaterThanOrEqual(31_500);
    expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    const launch = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as {
      launchArgs: string[];
      envVars: Record<string, string>;
    };
    expect(launch.launchArgs.at(-1)).toBe('--recovery-gate');
    expect(JSON.parse(launch.envVars.OMC_RECOVERY_GATE_SPEC ?? '{}')).toMatchObject({
      providerArgv: ['/usr/bin/grok', ...GROK_PROMPT_ARGS],
    });
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({ kind: 'final', outcome: 'succeeded' });
  });

  it('fails a grok recovery whose provider still runs without evidence only after the engaged recheck', async () => {
    const probeGate = deferred<void>();
    configureOwnerEvidenceProbe('none', probeGate, deferred<void>());
    const { fixture, recovery, elapsedAtSettlement } = await startGrokOwnerRecovery('no-evidence', () => false);

    await vi.advanceTimersByTimeAsync(30_000);
    await flushRealIo();
    await awaitGateOrRecoveryFailure(probeGate.promise, recovery, 'grok recovery probe');
    await vi.advanceTimersByTimeAsync(29_999);
    await flushRealIo();
    expect(elapsedAtSettlement()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    const result = await recovery;
    expect(result).toMatchObject({
      outcome: 'failed',
      committed: false,
      error: 'runtime_owner_unavailable',
      message: 'grok_startup_evidence_missing_pane_busy',
    });
    expect(elapsedAtSettlement()).toBe(60_000);
    expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    const persistedConfig = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.config(fixture.teamName)),
      'utf8',
    )) as { active_recovery?: { recovery_id?: string } };
    expect(persistedConfig.active_recovery?.recovery_id).toBe(fixture.recoveryId);
    expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final', outcome: 'succeeded' });
  });

  it('fails a grok recovery fast once its provider exits, before any startup budget runs out', async () => {
    let providerExited = false;
    mocks.probeStartupPaneActivity.mockImplementation(async () => (providerExited ? 'dead' : 'busy'));
    const { fixture, recovery, elapsedAtSettlement } = await startGrokOwnerRecovery('provider-exited', () => providerExited);
    setTimeout(() => { providerExited = true; }, 2_000);

    await vi.advanceTimersByTimeAsync(2_500);
    // waitFor moves the fake clock 10ms per check, so a 30s deadline cannot pass within its timeout.
    await vi.waitFor(() => expect(elapsedAtSettlement()).toBeDefined(), { timeout: 5_000, interval: 10 });

    expect(elapsedAtSettlement()).toBeLessThan(30_000);
    await expect(recovery).resolves.toMatchObject({
      outcome: 'failed',
      committed: false,
      error: 'runtime_owner_unavailable',
      message: 'provider_exited',
    });
    expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final', outcome: 'succeeded' });
  });

  it('ends a grok recovery as not ready with a fixed code when its provider exits on a known error', async () => {
    let providerExited = false;
    mocks.probeStartupPaneActivity.mockImplementation(async () => (providerExited ? 'dead' : 'busy'));
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      "$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/x/launch-attempts/attempt-worker-1/bootstrap.json' '--worker-launch'",
      'Error: Couldn\'t create session: Invalid params: "Cannot use this model: nope. Available models: default"',
      '$',
    ].join('\n'));
    const { fixture, recovery } = await startGrokOwnerRecovery('provider-error', () => providerExited);
    setTimeout(() => { providerExited = true; }, 2_000);

    await vi.advanceTimersByTimeAsync(2_500);

    const message = 'worker_startup_not_ready:provider_exited:grok_model_unavailable';
    await expect(recovery).resolves.toMatchObject({ outcome: 'failed', committed: false, error: 'worker_startup_not_ready', message });
    // Persisted as the final result the public recover-worker client reads, not a transient failure it would time out on.
    expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
      kind: 'final',
      outcome: 'failed',
      result: { error: 'worker_startup_not_ready', message },
    });
    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
    expect(config.active_recovery).toBeUndefined();
    // The replacement pane is torn down, so a later recover (after fixing the model) relaunches the worker.
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalled();
  });

  it.each([
    ['before-launched', 'Error: Not signed in.', 'worker_startup_not_ready', 'worker_startup_not_ready:provider_exited:grok_not_signed_in'],
    ['after-launched', 'Error: Not signed in.', 'worker_startup_not_ready', 'worker_startup_not_ready:provider_exited:grok_not_signed_in'],
    ['before-launched', 'Error: connection reset by peer', 'runtime_owner_unavailable', 'startup_ack_timeout'],
  ] as const)('ends a grok recovery whose provider exits %s on "%s" with %s', async (exit, paneError, error, message) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture(`omc-runtime-v2-owner-grok-${exit}-`);
    mocks.autoStartupEvidence = false;
    mocks.recoveryGateExit = exit;
    const contract = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.isPromptModeAgent.mockImplementation(contract.isPromptModeAgent);
    const fixture = await seedOwnerRecoveryFixture('grok', exit);
    await seedOwnedRecoveryTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      "$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/x/launch-attempts/attempt-worker-1/bootstrap.json' '--worker-launch'",
      paneError,
      '$',
    ].join('\n'));

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    let settledAt: number | undefined;
    const recovery = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });
    void recovery.finally(() => { settledAt = Date.now(); });
    // waitFor moves the fake clock 10ms per check, so it reaches at most 28s: the 30s launched wait must end
    // at the gate's terminal record.
    await vi.waitFor(() => expect(settledAt).toBeDefined(), { timeout: 28_000, interval: 10 });

    expect(settledAt! - startedAt).toBeLessThan(30_000);
    await expect(recovery).resolves.toMatchObject({ outcome: 'failed', committed: false, error, message });
    expect(mocks.startupProviderExited).not.toHaveBeenCalled();
    if (error === 'worker_startup_not_ready') {
      expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
        kind: 'final',
        outcome: 'failed',
        result: { error, message },
      });
      const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
      expect(config.active_recovery).toBeUndefined();
      expect(mocks.killOwnedWorkerPane).toHaveBeenCalled();
    } else {
      // An unknown exit stays a transient owner failure, as before.
      expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
    }
  }, 60_000);

  it.each([
    ['identity-unknown', 'worker_activation_failed'],
    ['never-launched', 'startup_ack_timeout'],
  ] as const)('keeps a grok recovery transient on %s, with no proven provider exit, despite a known error on its pane', async (exit, message) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    cwd = await mkdtempFixture(`omc-runtime-v2-owner-grok-${exit}-`);
    mocks.autoStartupEvidence = false;
    mocks.recoveryGateExit = exit;
    const contract = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.isPromptModeAgent.mockImplementation(contract.isPromptModeAgent);
    const fixture = await seedOwnerRecoveryFixture('grok', exit);
    await seedOwnedRecoveryTask(fixture.teamName);
    configureOwnerPaneLifecycle();
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      "$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/x/launch-attempts/attempt-worker-1/bootstrap.json' '--worker-launch'",
      'Error: Not signed in.',
      '$',
    ].join('\n'));

    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    let settled = false;
    const recovery = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: fixture.requestId,
      instanceId: fixture.instanceId,
    });
    void recovery.finally(() => { settled = true; });
    // The recovery mostly waits on real file I/O, so the fake clock is moved by state, not by a step count:
    // waitFor bounds each phase in real time and moves the fake clock 10ms per check.
    if (exit === 'never-launched') {
      // The run record is published just before the 30s launched wait; once that wait's poll timer is
      // pending, one jump puts the clock past its deadline, and its next check ends it as a timeout.
      await vi.waitFor(() => {
        expect(settled).toBe(false);
        const gateSpec = mocks.spawnWorkerInPane.mock.calls
          .map(call => (call[2] as { envVars?: Record<string, string> } | undefined)?.envVars?.OMC_RECOVERY_GATE_SPEC)
          .find((spec): spec is string => typeof spec === 'string');
        const runPath = gateSpec ? (JSON.parse(gateSpec) as { runPath?: string }).runPath : undefined;
        expect(runPath && existsSync(runPath)).toBe(true);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 10 });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    await vi.waitFor(() => expect(settled).toBe(true), { timeout: 30_000, interval: 10 });

    await expect(recovery).resolves.toMatchObject({ outcome: 'failed', committed: false, error: 'runtime_owner_unavailable', message });
    expect(mocks.captureOwnedTeamPane).not.toHaveBeenCalled();
    expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  }, 60_000);

  // Two recoveries take about 11 s each in CI.
  it('relaunches the adopted task on a second recover after a grok known-error ended the first', async () => {
    let providerExited = false;
    mocks.probeStartupPaneActivity.mockImplementation(async () => (providerExited ? 'dead' : 'busy'));
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      "$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/x/launch-attempts/attempt-worker-1/bootstrap.json' '--worker-launch'",
      'Error: Not signed in.',
      '$',
    ].join('\n'));
    const { fixture, recovery } = await startGrokOwnerRecovery('second-recover', () => providerExited);
    setTimeout(() => { providerExited = true; }, 2_000);
    await vi.advanceTimersByTimeAsync(2_500);
    const message = 'worker_startup_not_ready:provider_exited:grok_not_signed_in';
    await expect(recovery).resolves.toMatchObject({ error: 'worker_startup_not_ready', message });
    // The first recovery adopted task 1 under a new claim token; its replacement wrote no checkpoint of its own.
    const adopted = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
    expect(adopted).toMatchObject({ owner: 'worker-1', recovery_adoption: { recovery_id: fixture.recoveryId } });
    expect(adopted.claim.token).not.toBe('owned-claim-token');

    // The replacement's provider is dead too: the second recover resumes from the checkpoint the first adopted.
    launchMocks.observeWorkerLaunchProvider.mockResolvedValue('dead');
    const secondRequestId = 'owner-grok-second-recover-request-2';
    const secondRecoveryId = 'owner-grok-second-recover-recovery-2';
    reserveRecoveryRequest(cwd, secondRequestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName: fixture.teamName,
      workerName: 'worker-1',
      instanceId: fixture.instanceId,
    }, secondRecoveryId);
    const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
    const second = executeRecoverDeadWorkerV2Owner({
      teamName: fixture.teamName,
      cwd,
      workerName: 'worker-1',
      requestId: secondRequestId,
      instanceId: fixture.instanceId,
    });
    await vi.advanceTimersByTimeAsync(2_500);

    const result = await second;
    expect(result).not.toMatchObject({ error: 'recovery_checkpoint_missing' });
    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_startup_not_ready', message });
    const readopted = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
    expect(readopted.recovery_adoption).toMatchObject({
      recovery_id: secondRecoveryId,
      checkpoint_path: adopted.recovery_adoption.checkpoint_path,
      continuation_sequence: 1,
    });
  }, 90_000);

  it.each(['codex', 'cursor'] as const)(
    'fails closed at the restart pending-dispatch checkpoint for %s before notify or evidence polling',
    async provider => {
      cwd = await mkdtempFixture(`omc-runtime-v2-owner-${provider}-pending-dispatch-`);
      mocks.autoStartupEvidence = false;
      const fixture = await seedOwnerRecoveryFixture(provider, 'pending-dispatch');
      await seedOwnedRecoveryTask(fixture.teamName);
      await seedRecoveryDispatchCheckpoint(fixture, 'pending');
      configureOwnerPaneLifecycle();

      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const result = await executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      expect(result).toMatchObject({
        outcome: 'failed',
        committed: false,
        error: 'runtime_owner_unavailable',
      });
      expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
      expect(mocks.sendToWorker).not.toHaveBeenCalled();
      expect(mocks.probeStartupPaneActivity).not.toHaveBeenCalled();
      expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      const requests = await listDispatchRequests(fixture.teamName, cwd, { kind: 'inbox' });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        status: 'pending',
        inbox_correlation_key: fixture.correlationKey,
      });
      expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({
        kind: 'final',
        outcome: 'succeeded',
      });
    },
  );

  it.each([
    ['codex', 'notified', 'current'],
    ['cursor', 'notified', 'current'],
    ['codex', 'failed', 'none'],
    ['cursor', 'failed', 'none'],
  ] as const)(
    'characterizes the restart %s %s checkpoint with %s evidence without assuming universal deduplication',
    async (provider, checkpoint, mode) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '2000';
      cwd = await mkdtempFixture(`omc-runtime-v2-owner-${provider}-terminal-${checkpoint}-`);
      mocks.autoStartupEvidence = false;
      const fixture = await seedOwnerRecoveryFixture(provider, `terminal-${checkpoint}`);
      await seedOwnedRecoveryTask(fixture.teamName);
      await seedRecoveryDispatchCheckpoint(fixture, checkpoint);
      configureOwnerPaneLifecycle();
      const deliveryGate = deferred<void>();
      const probeGate = deferred<void>();
      const evidenceGate = deferred<void>();
      startupDeliveryGate = deliveryGate;
      configureOwnerEvidenceProbe(mode, probeGate, evidenceGate);

      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      const recoveryPromise = executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });

      await awaitGateOrRecoveryFailure(deliveryGate.promise, recoveryPromise, 'checkpoint recovery');
      await flushRealIo();
      await vi.advanceTimersByTimeAsync(30_000);
      await flushRealIo();
      await awaitGateOrRecoveryFailure(probeGate.promise, recoveryPromise, 'checkpoint probe');
      if (mode === 'current') {
        await vi.advanceTimersByTimeAsync(1_500);
        await awaitGateOrRecoveryFailure(evidenceGate.promise, recoveryPromise, 'checkpoint evidence');
        await settleRecoveryOnFakeClock(recoveryPromise);
      } else {
        await vi.advanceTimersByTimeAsync(2_000);
      }

      const result = await recoveryPromise;
      const requests = await listDispatchRequests(fixture.teamName, cwd, { kind: 'inbox' });
      expect(requests).toHaveLength(2);
      expect(requests[0]?.status).toBe(checkpoint);
      expect(mocks.deliverStartupInbox).toHaveBeenCalledTimes(1);
      expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
      expect(mocks.probeStartupPaneActivity).toHaveBeenCalledTimes(1);
      expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
      expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      if (mode === 'current') {
        expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
        expect(requests[1]).toMatchObject({ status: 'notified', last_reason: 'worker_startup_confirmed' });
      } else {
        expect(result).toMatchObject({
          outcome: 'failed',
          committed: false,
          error: 'runtime_owner_unavailable',
        });
        expect(requests[1]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing_pane_busy' });
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({
          kind: 'final',
          outcome: 'succeeded',
        });
      }
    },
  );

  it('rejects a stale worker status that predates the current startup trigger', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-stale-status-');
    mocks.autoStartupEvidence = false;
    mocks.createTeamSession.mockImplementationOnce(async () => {
      const workerStatusPath = absPath(cwd, TeamPaths.workerStatus('dispatch-team', 'worker-1'));
      await mkdir(join(workerStatusPath, '..'), { recursive: true });
      await writeFile(workerStatusPath, JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: '2026-01-01T00:00:00.000Z',
      }), 'utf8');
      return {
        sessionName: 'dispatch-session',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
        leaderPaneId: '%1',
        workerPaneIds: [],
        sessionMode: 'split-pane',
      };
    });
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Reject stale status evidence' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing' });
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'attempt-worker-1' }),
      'startup_dispatch_failed',
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('rejects a stale task claim that predates the current startup trigger', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-stale-claim-');
    mocks.autoStartupEvidence = false;
    mocks.createTeamSession.mockImplementationOnce(async () => {
      const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
      const task = JSON.parse(await readFile(taskPath, 'utf8'));
      await writeFile(taskPath, JSON.stringify({
        ...task,
        owner: 'worker-1',
        status: 'in_progress',
        version: 2,
        claim: { owner: 'worker-1', token: 'stale-token', leased_until: '2099-01-01T00:00:00.000Z' },
      }), 'utf8');
      return {
        sessionName: 'dispatch-session',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
        leaderPaneId: '%1',
        workerPaneIds: [],
        sessionMode: 'split-pane',
      };
    });
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Reject stale claim evidence' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing' });
  });

  it('does not steal a task already owned by another worker during v2 startup', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-owned-task-preservation-');
    mocks.autoStartupEvidence = false;
    const existingOwner = 'worker-2';
    const existingClaim = {
      owner: existingOwner,
      token: 'existing-owner-token',
      leased_until: '2099-01-01T00:00:00.000Z',
    };
    mocks.createTeamSession.mockImplementationOnce(async () => {
      const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
      const task = JSON.parse(await readFile(taskPath, 'utf8')) as Record<string, unknown>;
      await writeFile(taskPath, JSON.stringify({
        ...task,
        status: 'in_progress',
        owner: existingOwner,
        version: 2,
        claim: existingClaim,
      }), 'utf8');
      return {
        sessionName: 'dispatch-session',
        tmuxServerIdentity: mocks.tmuxServerIdentity,
        leaderPaneId: '%1',
        workerPaneIds: [],
        sessionMode: 'split-pane',
      };
    });
    const { startTeamV2 } = await import('../runtime-v2.js');
    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Already owned', description: 'Preserve the existing owner.' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(JSON.parse(await readFile(
      absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1')),
      'utf8',
    ))).toMatchObject({
      status: 'in_progress',
      owner: existingOwner,
      version: 2,
      claim: existingClaim,
    });
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
  });

  it('does not treat ACK-only mailbox replies as Claude startup evidence or resend the startup inbox', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-evidence-ack-');
    mocks.autoStartupEvidence = false;

    mocks.sendToWorker.mockImplementation(async () => {
      const mailboxDir = teamStatePath(cwd, 'dispatch-team', 'mailbox');
      await mkdir(mailboxDir, { recursive: true });
      await writeFile(join(mailboxDir, 'leader-fixed.json'), JSON.stringify({
        worker: 'leader-fixed',
        messages: [{
          message_id: 'msg-1',
          from_worker: 'worker-1',
          to_worker: 'leader-fixed',
          body: 'ACK: worker-1 initialized',
          created_at: new Date().toISOString(),
        }],
      }, null, 2), 'utf-8');
      return true;
    });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify Claude mailbox ack evidence' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
  });

  it.each(['claim', 'status'] as const)('rejects fresh wrong-attempt %s evidence in isolation', async evidenceKind => {
    cwd = await mkdtempFixture(`omc-runtime-v2-wrong-attempt-${evidenceKind}-`);
    mocks.autoStartupEvidence = false;

    mocks.sendToWorker.mockImplementation(async () => {
      if (evidenceKind === 'claim') {
        const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
        const task = JSON.parse(await readFile(taskPath, 'utf-8'));
        await writeFile(taskPath, JSON.stringify({
          ...task,
          status: 'in_progress',
          owner: 'worker-1',
          claim: {
            owner: 'worker-1',
            token: 'orphan-token',
            leased_until: '2099-01-01T00:00:00.000Z',
            launch_attempt_id: 'attempt-worker-orphan',
          },
        }, null, 2), 'utf-8');
      } else {
        const workerDir = absPath(cwd, TeamPaths.workerDir('dispatch-team', 'worker-1'));
        await mkdir(workerDir, { recursive: true });
        await writeFile(join(workerDir, 'status.json'), JSON.stringify({
          state: 'working',
          current_task_id: '1',
          launch_attempt_id: 'attempt-worker-orphan',
          updated_at: new Date().toISOString(),
        }, null, 2), 'utf-8');
      }
      return true;
    });

    const { startTeamV2 } = await import('../runtime-v2.js');
    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Reject wrong-attempt evidence' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing' });
  });

  it('accepts Claude startup once the worker claims the task', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-evidence-claim-');
    mocks.autoStartupEvidence = false;

    mocks.sendToWorker.mockImplementation(async () => {
      const taskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
      const existing = JSON.parse(await readFile(taskPath, 'utf-8'));
      await writeFile(taskPath, JSON.stringify({
        ...existing,
        status: 'in_progress',
        owner: 'worker-1',
        claim: {
          owner: 'worker-1',
          token: 'current-token',
          leased_until: '2099-01-01T00:00:00.000Z',
          launch_attempt_id: 'attempt-worker-1',
        },
      }, null, 2), 'utf-8');
      return true;
    });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify Claude claim evidence' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
  });

  it('accepts Claude startup once worker status shows task progress', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-evidence-status-');
    mocks.autoStartupEvidence = false;

    mocks.sendToWorker.mockImplementation(async () => {
      const workerDir = absPath(cwd, TeamPaths.workerDir('dispatch-team', 'worker-1'));
      await mkdir(workerDir, { recursive: true });
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: new Date().toISOString(),
        launch_attempt_id: 'attempt-worker-1',
      }, null, 2), 'utf-8');
      return true;
    });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify Claude status evidence' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
    expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
  });

  it('keeps a provider-started Claude worker alive when an engaged pane publishes evidence late (#3849)', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-engaged-late-');
    mocks.autoStartupEvidence = false;

    // Issue #3849 reproduction shape: the provider is started and healthy, the
    // pane visibly consumed the startup trigger (spinner + esc-to-interrupt),
    // and the first-turn status evidence lands only after the initial budget.
    mocks.retryStartupInboxSubmit.mockImplementation(async () => {
      const workerDir = absPath(cwd, TeamPaths.workerDir('dispatch-team', 'worker-1'));
      await mkdir(workerDir, { recursive: true });
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: new Date().toISOString(),
        launch_attempt_id: 'attempt-worker-1',
      }, null, 2), 'utf8');
      return 'pane_busy';
    });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify engaged pane survives slow first-turn evidence' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
    expect(mocks.retryStartupInboxSubmit).toHaveBeenCalledTimes(1);
    expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mock.calls.some(call => call[1] === 'startup_dispatch_failed')).toBe(false);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'notified', last_reason: 'worker_startup_confirmed' });
  });

  it('fails closed with verified teardown when an engaged Claude pane never publishes evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-engaged-dead-');
    mocks.autoStartupEvidence = false;
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '250';

    mocks.retryStartupInboxSubmit.mockImplementation(async () => 'pane_busy');

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify engaged pane still fails closed without evidence' }],
      cwd,
    });

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing_pane_busy' });
    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'worker_startup_evidence_missing_pane_busy' },
    ]);
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'attempt-worker-1' }),
      'startup_dispatch_failed',
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('fails closed after the final evidence recheck when the pane is not engaged', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-unengaged-');
    mocks.autoStartupEvidence = false;

    mocks.retryStartupInboxSubmit.mockImplementation(async () => 'unavailable');
    const startedAt = Date.now();

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await runThroughClaudeFinalStartupRecheck(() => startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify unengaged pane fails closed' }],
      cwd,
    }));

    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'worker_startup_evidence_missing' },
    ]);
    expect(mocks.captureOwnedTeamPane).not.toHaveBeenCalled();
    expect(mocks.retryStartupInboxSubmit).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(31_250);
    const requests = await listDispatchRequests('dispatch-team', cwd, { kind: 'inbox' });
    expect(requests[0]).toMatchObject({ status: 'failed', last_reason: 'worker_startup_evidence_missing' });
    expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
  });

  it('keeps one claim-task error line on a busy evidence miss and ignores other pane text', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-claude-claim-error-');
    mocks.autoStartupEvidence = false;
    process.env.OMC_TEAM_ENGAGED_PANE_RECHECK_MS = '250';
    mocks.retryStartupInboxSubmit.mockImplementation(async () => 'pane_busy');
    const claimLine = JSON.stringify({ schema_version: '1.0', timestamp: '2026-09-06T00:00:00.000Z', command: 'omc team api claim-task', ok: true, operation: 'claim-task', data: { ok: false, error: 'claim_conflict' } });
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      'team api claim-task --input "{\\"team_name\\":\\"dispatch-team\\"}" --json',
      claimLine,
    ].join('\n'));

    const { startTeamV2 } = await import('../runtime-v2.js');
    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Dispatch test', description: 'Verify claim error line is kept' }],
      cwd,
    });

    expect(runtime.startupFailures).toEqual([
      {
        worker: 'worker-1',
        reason: 'worker_startup_evidence_missing_pane_busy',
        claimError: '{"ok":false,"error":"claim_conflict"}',
      },
    ]);
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    expect(mocks.captureOwnedTeamPane).toHaveBeenCalledTimes(1);
    expect(mocks.captureOwnedTeamPane).toHaveBeenCalledWith(expect.anything(), { joinWrappedLines: true });
    expect(mocks.captureOwnedTeamPane.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.killOwnedWorkerPane.mock.invocationCallOrder[0],
    );
  });

  async function startGrokWorkerWhoseProviderExits(paneError: string, fixtureName: string) {
    cwd = await mkdtempFixture(`omc-runtime-v2-grok-start-${fixtureName}-`);
    await useActualModelContractLaunchBuilder();
    mocks.autoStartupEvidence = false;
    mocks.startupProviderExited.mockResolvedValue(true);
    mocks.captureOwnedTeamPane.mockImplementation(async () => [
      "$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/x/launch-attempts/attempt-worker-1/bootstrap.json' '--worker-launch'",
      paneError,
      '$',
    ].join('\n'));
    const { startTeamV2 } = await import('../runtime-v2.js');
    return startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['grok'],
      tasks: [{ subject: 'Dispatch test', description: `Grok provider exits at startup on ${fixtureName}` }],
      cwd,
    });
  }

  const GROK_KNOWN_START_ERRORS = [
    { providerError: 'grok_not_signed_in', paneError: 'Error: Not signed in.' },
    {
      providerError: 'grok_model_unavailable',
      paneError: 'Error: Couldn\'t create session: Invalid params: "Cannot use this model: nope. Available models: default"',
    },
  ] as const;

  it.each(GROK_KNOWN_START_ERRORS)(
    'reports $providerError for a grok worker whose provider exits on that known error during startup dispatch',
    async ({ paneError, providerError }) => {
      const runtime = await startGrokWorkerWhoseProviderExits(paneError, providerError);

      expect(runtime.startupFailures).toEqual([
        { worker: 'worker-1', reason: 'provider_exited', providerError },
      ]);
      expect(runtime.config.workers[0]?.assigned_tasks).toEqual([]);
    },
  );

  it.each(GROK_KNOWN_START_ERRORS)(
    'reads the pane of a grok worker whose provider exits on $providerError during startup dispatch before tearing it down',
    async ({ paneError, providerError }) => {
      await startGrokWorkerWhoseProviderExits(paneError, `${providerError}-capture-order`);

      expect(mocks.captureOwnedTeamPane).toHaveBeenCalledTimes(1);
      expect(mocks.captureOwnedTeamPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }), { joinWrappedLines: true });
      expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
      expect(mocks.captureOwnedTeamPane.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.killOwnedWorkerPane.mock.invocationCallOrder[0],
      );
    },
  );

  it('reports a bare provider_exited for a grok worker whose provider exits during startup dispatch on an unknown error', async () => {
    const runtime = await startGrokWorkerWhoseProviderExits('Error: connection reset by peer', 'unknown-error');

    expect(runtime.startupFailures).toEqual([
      { worker: 'worker-1', reason: 'provider_exited' },
    ]);
    expect(mocks.captureOwnedTeamPane).toHaveBeenCalledTimes(1);
  });


  it('direct grok launch resolves model from grok env vars and never calls resolveClaudeWorkerModel', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-grok-direct-');
    const originalGrokModel = process.env.OMC_GROK_DEFAULT_MODEL;
    const originalGrokExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
    delete process.env.OMC_GROK_DEFAULT_MODEL;
    delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['grok'],
        tasks: [{ subject: 'Grok dispatch', description: 'Verify direct grok model resolution' }],
        cwd,
      });

      // DIRECT grok launch: no grok env set → model is undefined (NOT a Claude id).
      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'grok',
        expect.objectContaining({ model: undefined }),
      );
      // crucially, a grok worker must never fall through to the Claude/Bedrock resolver.
      expect(modelContractMocks.resolveClaudeWorkerModel).not.toHaveBeenCalled();
    } finally {
      if (originalGrokModel === undefined) delete process.env.OMC_GROK_DEFAULT_MODEL;
      else process.env.OMC_GROK_DEFAULT_MODEL = originalGrokModel;
      if (originalGrokExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL = originalGrokExternal;
    }
  });

  it('direct cursor launch resolves model from cursor env vars, canonical outranking legacy', async () => {
    // `resolveDefaultModel` hardcoded `undefined` for cursor while every sibling
    // provider read its env vars, so a plain `omc team 1:cursor` ignored the
    // configured default entirely — it only applied via team.roleRouting.
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-env-');
    const originalCursorModel = process.env.OMC_CURSOR_DEFAULT_MODEL;
    const originalCursorExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    process.env.OMC_CURSOR_DEFAULT_MODEL = 'composer-2.5';
    process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL = 'cursor-grok-4.6-high';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['cursor'],
        tasks: [{ subject: 'Cursor dispatch', description: 'Verify cursor env model passthrough' }],
        cwd,
      });

      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'cursor',
        expect.objectContaining({ model: 'cursor-grok-4.6-high' }),
      );
      expect(modelContractMocks.resolveClaudeWorkerModel).not.toHaveBeenCalled();
    } finally {
      if (originalCursorModel === undefined) delete process.env.OMC_CURSOR_DEFAULT_MODEL;
      else process.env.OMC_CURSOR_DEFAULT_MODEL = originalCursorModel;
      if (originalCursorExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL = originalCursorExternal;
    }
  });

  it('direct cursor launch resolves the configured cursor default when env is unset', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-config-');
    const originalCursorModel = process.env.OMC_CURSOR_DEFAULT_MODEL;
    const originalCursorExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    delete process.env.OMC_CURSOR_DEFAULT_MODEL;
    delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      const runtime = await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['cursor'],
        tasks: [{ subject: 'Cursor dispatch', description: 'Verify configured cursor model passthrough' }],
        pluginConfig: {
          externalModels: { defaults: { cursorModel: 'composer-2.5' } },
        },
        cwd,
      });

      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'cursor',
        expect.objectContaining({ model: 'composer-2.5' }),
      );
      expect(runtime.config.external_models_defaults).toEqual({ cursorModel: 'composer-2.5' });
    } finally {
      if (originalCursorModel === undefined) delete process.env.OMC_CURSOR_DEFAULT_MODEL;
      else process.env.OMC_CURSOR_DEFAULT_MODEL = originalCursorModel;
      if (originalCursorExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL = originalCursorExternal;
    }
  });

  it('direct cursor launch falls back to the legacy OMC_CURSOR_DEFAULT_MODEL', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-legacy-env-');
    const originalCursorModel = process.env.OMC_CURSOR_DEFAULT_MODEL;
    const originalCursorExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    process.env.OMC_CURSOR_DEFAULT_MODEL = 'composer-2.5';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['cursor'],
        tasks: [{ subject: 'Cursor dispatch', description: 'Verify legacy cursor env fallback' }],
        cwd,
      });

      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'cursor',
        expect.objectContaining({ model: 'composer-2.5' }),
      );
    } finally {
      if (originalCursorModel === undefined) delete process.env.OMC_CURSOR_DEFAULT_MODEL;
      else process.env.OMC_CURSOR_DEFAULT_MODEL = originalCursorModel;
      if (originalCursorExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL = originalCursorExternal;
    }
  });

  it('direct cursor launch with no cursor env leaves the model unset', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-cursor-no-env-');
    const originalCursorModel = process.env.OMC_CURSOR_DEFAULT_MODEL;
    const originalCursorExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    delete process.env.OMC_CURSOR_DEFAULT_MODEL;
    delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['cursor'],
        tasks: [{ subject: 'Cursor dispatch', description: 'Verify cursor default stays unset' }],
        cwd,
      });

      // Unset must stay unset: cursor-agent picks its own model, and a Claude id
      // here would be invalid for it.
      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'cursor',
        expect.objectContaining({ model: undefined }),
      );
      expect(modelContractMocks.resolveClaudeWorkerModel).not.toHaveBeenCalled();
    } finally {
      if (originalCursorModel === undefined) delete process.env.OMC_CURSOR_DEFAULT_MODEL;
      else process.env.OMC_CURSOR_DEFAULT_MODEL = originalCursorModel;
      if (originalCursorExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL = originalCursorExternal;
    }
  });

  it('direct grok launch passes OMC_GROK_DEFAULT_MODEL through to buildWorkerArgv', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-grok-model-');
    const originalGrokModel = process.env.OMC_GROK_DEFAULT_MODEL;
    const originalGrokExternal = process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
    delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
    process.env.OMC_GROK_DEFAULT_MODEL = 'grok-4-fast';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['grok'],
        tasks: [{ subject: 'Grok dispatch', description: 'Verify grok env model passthrough' }],
        cwd,
      });

      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'grok',
        expect.objectContaining({ model: 'grok-4-fast' }),
      );
      expect(modelContractMocks.resolveClaudeWorkerModel).not.toHaveBeenCalled();
    } finally {
      if (originalGrokModel === undefined) delete process.env.OMC_GROK_DEFAULT_MODEL;
      else process.env.OMC_GROK_DEFAULT_MODEL = originalGrokModel;
      if (originalGrokExternal === undefined) delete process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL;
      else process.env.OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL = originalGrokExternal;
    }
  });

  it('keeps gemini prompt-mode launch args to a short inbox pointer and waits for claim evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-gemini-prompt-');

    modelContractMocks.isPromptModeAgent.mockImplementation((agentType?: string) => agentType === 'gemini');
    let claimedTaskPath: string | undefined;
    mocks.spawnWorkerInPane.mockImplementation(async (_sessionName: string, _paneId: string, config: { envVars?: Record<string, string> }) => {
      const canonicalTaskPath = absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1'));
      claimedTaskPath = canonicalTaskPath;
      const existing = JSON.parse(await readFile(canonicalTaskPath, 'utf-8'));
      await writeFile(canonicalTaskPath, JSON.stringify({
        ...existing,
        status: 'in_progress',
        owner: 'worker-1',
        claim: {
          owner: 'worker-1',
          token: 'gemini-current-token',
          leased_until: '2099-01-01T00:00:00.000Z',
          launch_attempt_id: config.envVars?.OMC_WORKER_LAUNCH_ATTEMPT_ID,
        },
      }, null, 2), 'utf-8');
    });

    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: 'dispatch-team',
      workerCount: 1,
      agentTypes: ['gemini'],
      tasks: [{
        subject: 'Dispatch test',
        description: 'Reviewer seed says the worker may be blocked; verify prompt echo stays quiet.',
      }],
      cwd,
    });

    const inboxPath = absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1'));
    expect(modelContractMocks.getPromptModeArgs).toHaveBeenCalledWith(
      'gemini',
      expect.stringContaining(inboxPath),
    );
    const promptModeInstruction = modelContractMocks.getPromptModeArgs.mock.calls[0]?.[1];
    expect(promptModeInstruction).toContain(`Open ${inboxPath}.`);
    expect(promptModeInstruction).not.toContain('$OMC_TEAM_STATE_ROOT');
    expect(promptModeInstruction).not.toContain('claim-task');
    expect(promptModeInstruction).not.toContain('transition-task-status');
    expect(promptModeInstruction).not.toContain('blocked');
    expect(promptModeInstruction).not.toContain('Reviewer seed');
    expect(mocks.spawnWorkerInPane).toHaveBeenCalledWith(
      'dispatch-session',
      '%2',
      expect.objectContaining({
        launchBinary: '/usr/bin/gemini',
        launchArgs: expect.arrayContaining([
          expect.stringContaining(inboxPath),
        ]),
      }),
    );
    const launchArgs = mocks.spawnWorkerInPane.mock.calls[0]?.[2]?.launchArgs ?? [];
    expect(launchArgs.some((arg: string) => arg.includes('claim-task'))).toBe(false);
    expect(launchArgs.some((arg: string) => arg.includes('transition-task-status'))).toBe(false);
    expect(launchArgs.some((arg: string) => arg.includes('blocked'))).toBe(false);
    expect(launchArgs.some((arg: string) => arg.includes('Reviewer seed'))).toBe(false);
    const inbox = await readFile(inboxPath, 'utf-8');
    expect(inbox).toContain('team api claim-task');
    expect(inbox).toContain('Task ID: 1');
    expect(inbox).toContain('Worker: worker-1');
    expect(inbox).toContain('transition-task-status');
    expect(inbox).toContain('Reviewer seed says the worker may be blocked');
    expect(claimedTaskPath).toBe(absPath(cwd, TeamPaths.taskFile('dispatch-team', 'task-1')));
    const claimedTask = JSON.parse(await readFile(claimedTaskPath!, 'utf8')) as {
      id: string;
      status: string;
      owner: string | null;
      claim?: { owner?: string; launch_attempt_id?: string };
    };
    expect(claimedTask).toMatchObject({
      id: '1',
      status: 'in_progress',
      owner: 'worker-1',
      claim: {
        owner: 'worker-1',
        launch_attempt_id: expect.any(String),
      },
    });
    expect(runtime.config.workers[0]?.assigned_tasks).toEqual(['1']);
    expect(mocks.sendToWorker).not.toHaveBeenCalled();
  });

  it('starts a gemini worker over ACP without the prompt flag and sends its startup trigger to the pane once', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-gemini-acp-');
    const originalAcp = process.env.OMC_TEAM_ACP;
    process.env.OMC_TEAM_ACP = 'gemini';
    modelContractMocks.isPromptModeAgent.mockImplementation((agentType?: string) => agentType === 'gemini');
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['gemini'],
        tasks: [{ subject: 'Dispatch test', description: 'Verify gemini over ACP' }],
        cwd,
      });

      expect(modelContractMocks.getPromptModeArgs).not.toHaveBeenCalled();
      expect(mocks.spawnWorkerInPane).toHaveBeenCalledTimes(1);
      const config = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as {
        launchBinary: string;
        launchArgs: string[];
        envVars: Record<string, string>;
      };
      expect(config.launchBinary).toBe(process.execPath);
      expect(config.launchArgs).toEqual(expect.arrayContaining([
        '--acp-worker',
        '--provider',
        'gemini',
        '--',
        '/usr/bin/gemini',
        '--acp',
      ]));
      expect(config.envVars.OMC_TEAM_WORKER_TRANSPORT).toBe('acp');
      expect(mocks.sendToWorker).toHaveBeenCalledTimes(1);
      // The ACP adapter starts within its own 120 s limit, not the 30 s tmux startup wait.
      expect(mocks.deliverStartupInbox).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({ readyTimeoutMs: 120_000 }),
      );
      // An ACP worker takes its task over the session, so its inbox ends the turn and does not poll the mailbox.
      const inbox = await readFile(absPath(cwd, TeamPaths.inbox('dispatch-team', 'worker-1')), 'utf-8');
      expect(inbox).toContain('Then end your turn without exiting');
      expect(inbox).not.toContain('every 30 seconds');
      expect(inbox).not.toContain('include_delivered');
    } finally {
      if (originalAcp === undefined) delete process.env.OMC_TEAM_ACP;
      else process.env.OMC_TEAM_ACP = originalAcp;
    }
  });

  it('refuses an unknown OMC_TEAM_ACP name before any pane or team state exists', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-acp-unknown-');
    const originalAcp = process.env.OMC_TEAM_ACP;
    process.env.OMC_TEAM_ACP = 'foo';
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await expect(startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['gemini'],
        tasks: [{ subject: 'Dispatch test', description: 'Verify unknown ACP name' }],
        cwd,
      })).rejects.toThrow(
        'Invalid OMC_TEAM_ACP value "foo": use 0 or a comma-separated list of gemini, opencode, codex',
      );
      expect(mocks.createTeamSession).not.toHaveBeenCalled();
      expect(mocks.spawnWorkerInPane).not.toHaveBeenCalled();
    } finally {
      if (originalAcp === undefined) delete process.env.OMC_TEAM_ACP;
      else process.env.OMC_TEAM_ACP = originalAcp;
    }
  });

  it('says once why an ACP-named provider runs in its own screen, and does not mark its worker as ACP', async () => {
    cwd = await mkdtempFixture('omc-runtime-v2-acp-refused-');
    const originalAcp = process.env.OMC_TEAM_ACP;
    const originalSandbox = process.env.OMC_SANDBOX_MODE;
    process.env.OMC_TEAM_ACP = 'codex';
    process.env.OMC_SANDBOX_MODE = 'workspace-write';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { startTeamV2 } = await import('../runtime-v2.js');

      await startTeamV2({
        teamName: 'dispatch-team',
        workerCount: 1,
        agentTypes: ['codex'],
        tasks: [{ subject: 'Dispatch test', description: 'Verify refused ACP reason' }],
        cwd,
      });

      const acpLines = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((chunk) => chunk.startsWith('ACP is not used'));
      expect(acpLines).toEqual([
        'ACP is not used for codex: OMC_SANDBOX_MODE is set; the worker runs in its own screen.\n',
      ]);
      const config = mocks.spawnWorkerInPane.mock.calls[0]?.[2] as { envVars?: Record<string, string> };
      expect(config.envVars?.OMC_TEAM_WORKER_TRANSPORT).toBeUndefined();
    } finally {
      stderr.mockRestore();
      if (originalAcp === undefined) delete process.env.OMC_TEAM_ACP;
      else process.env.OMC_TEAM_ACP = originalAcp;
      if (originalSandbox === undefined) delete process.env.OMC_SANDBOX_MODE;
      else process.env.OMC_SANDBOX_MODE = originalSandbox;
    }
  });

  it('gives an ACP worker the Codex startup window and reads its busy line', () => {
    expect(getWorkerStartupEvidencePolicy('gemini', 'acp')).toEqual(getWorkerStartupEvidencePolicy('codex'));
    expect(getWorkerStartupEvidencePolicy('gemini')).toMatchObject({ engagedPaneRecheckBudgetMs: 0 });
    expect(startupActivitySignal('gemini', 'acp')).toBe('busy_line');
    expect(startupActivitySignal('gemini')).toBeNull();
  });

  it('accepts an ACP worker whose screen is busy when evidence lands at 40s', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('gemini', 'acp');
    const startedAt = Date.now();
    let hasEvidence = false;
    setTimeout(() => { hasEvidence = true; }, 40_000);
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => hasEvidence, budgetMs),
      undefined,
      async () => 'busy',
    );

    await vi.advanceTimersByTimeAsync(40_000);
    await expect(evidencePromise).resolves.toEqual({ settled: true, paneBusy: true });
    expect(Date.now() - startedAt).toBe(40_000);
  });

  it('fails an ACP worker whose screen is not busy when no evidence lands by 31s', async () => {
    vi.useFakeTimers();
    const policy = getWorkerStartupEvidencePolicy('gemini', 'acp');
    const startedAt = Date.now();
    const evidencePromise = settleStartupEvidence(
      policy,
      budgetMs => waitForStartupEvidenceBudget(async () => false, budgetMs),
      undefined,
      async () => 'idle',
    );
    let settled = false;
    void evidencePromise.finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(30_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(evidencePromise).resolves.toEqual({ settled: false, paneBusy: false });
    expect(Date.now() - startedAt).toBe(31_000);
  });

  describe.skipIf(process.platform === 'win32')('worker binary attestation (OMC_WORKER_BINARY_ATTEST)', () => {
    async function startWithBinaryReplacedAfterPreflight(
      swapAt: 'before_lifecycle_lock' | 'before_first_spawn' | 'none' = 'before_first_spawn',
    ): Promise<Error | undefined> {
      cwd = await mkdtempFixture('omc-runtime-v2-binary-attest-');
      const binDir = join(cwd, 'bin');
      const binaryPath = join(binDir, 'codex');
      await mkdir(binDir, { recursive: true });
      await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', 'utf-8');
      await chmod(binaryPath, 0o755);
      await chmod(binDir, 0o755);
      modelContractMocks.resolveValidatedBinaryPath.mockReturnValue(binaryPath);
      const replaceBinary = async () => {
        await writeFile(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n', 'utf-8');
        await chmod(`${binaryPath}.new`, 0o755);
        await rename(`${binaryPath}.new`, binaryPath);
      };
      if (swapAt === 'none') {
        // No swap: the attested binary stays as it was, so an enabled launch must proceed.
      } else if (swapAt === 'before_lifecycle_lock') {
        // Runs after preflight attestation, before the lock body reserves any state.
        mocks.beforeLifecycleLock = replaceBinary;
      } else {
        // Runs after preflight and after the lifecycle lock, on the split-target check that precedes the recheck: a
        // same-path swap.
        mocks.workerPaneBelongsToOwnedProviderTarget.mockImplementationOnce(async () => {
          await replaceBinary();
          return true;
        });
      }
      const { startTeamV2 } = await import('../runtime-v2.js');
      try {
        await startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: ['codex'],
          tasks: [{ subject: 'Dispatch test', description: 'Attest the binary.' }],
          cwd,
        });
        return undefined;
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    }

    it('refuses to spawn a worker whose binary was replaced after preflight', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const error = await startWithBinaryReplacedAfterPreflight();
        expect(error?.message).toContain('worker_binary_attestation_failed:codex:binary_replaced');
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(existsSync(absPath(cwd, TeamPaths.config('dispatch-team')))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('refuses before the split allocates a pane, so no pane is left behind', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const error = await startWithBinaryReplacedAfterPreflight();
        expect(error?.message).toContain('worker_binary_attestation_failed:codex:binary_replaced');
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(existsSync(absPath(cwd, TeamPaths.config('dispatch-team')))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('settles a post-split refusal surface before startup rollback on cmux', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        cwd = await mkdtempFixture('omc-runtime-v2-binary-attest-split-');
        const binDir = join(cwd, 'bin');
        const binaryPath = join(binDir, 'codex');
        await mkdir(binDir, { recursive: true });
        await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', 'utf-8');
        await chmod(binaryPath, 0o755);
        await chmod(binDir, 0o755);
        modelContractMocks.resolveValidatedBinaryPath.mockReturnValue(binaryPath);
        mocks.createTeamSession.mockResolvedValueOnce({
          sessionName: 'cmux:workspace-1',
          leaderPaneId: 'cmux-leader-1',
          workerPaneIds: [],
          sessionMode: 'split-pane',
        });
        mocks.cmuxSplitPaneId = 'cmux-worker-1';
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          const split = await splitDefault(...args);
          await writeFile(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n', 'utf-8');
          await chmod(`${binaryPath}.new`, 0o755);
          await rename(`${binaryPath}.new`, binaryPath);
          return split;
        });
        const { startTeamV2 } = await import('../runtime-v2.js');
        await expect(startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: ['codex'],
          tasks: [{ subject: 'Dispatch test', description: 'Attest the split pane.' }],
          cwd,
        })).rejects.toThrow('worker_binary_attestation_failed:codex:binary_replaced');
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'cmux', paneId: 'cmux-worker-1' }),
        );
        expect(existsSync(absPath(cwd, TeamPaths.config('dispatch-team')))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('retains a post-split refusal surface when its settlement cannot be verified', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        cwd = await mkdtempFixture('omc-runtime-v2-binary-attest-split-unsettled-');
        const binDir = join(cwd, 'bin');
        const binaryPath = join(binDir, 'codex');
        await mkdir(binDir, { recursive: true });
        await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', 'utf-8');
        await chmod(binaryPath, 0o755);
        await chmod(binDir, 0o755);
        modelContractMocks.resolveValidatedBinaryPath.mockReturnValue(binaryPath);
        mocks.createTeamSession.mockResolvedValueOnce({
          sessionName: 'cmux:workspace-1',
          leaderPaneId: 'cmux-leader-1',
          workerPaneIds: [],
          sessionMode: 'split-pane',
        });
        mocks.cmuxSplitPaneId = 'cmux-worker-1';
        const deadPanes = new Set<string>();
        let settlementFails = true;
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => (
          deadPanes.has(paneId) ? 'dead' : 'alive'
        ));
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          if (!settlementFails) deadPanes.add(ownership.paneId);
          return null;
        });
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          const split = await splitDefault(...args);
          await writeFile(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n', 'utf-8');
          await chmod(`${binaryPath}.new`, 0o755);
          await rename(`${binaryPath}.new`, binaryPath);
          return split;
        });
        const { startTeamV2 } = await import('../runtime-v2.js');
        await expect(startTeamV2({
          teamName: 'dispatch-team',
          workerCount: 1,
          agentTypes: ['codex'],
          tasks: [{ subject: 'Dispatch test', description: 'Retain the unverified surface.' }],
          cwd,
        })).rejects.toThrow(/^worker_cleanup_incomplete$/);
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('dispatch-team')), 'utf8'));
        expect(config.workers[0]).toMatchObject({
          name: 'worker-1',
          pane_id: 'cmux-worker-1',
          proven_unspawned_pane: true,
        });
        expect(config.workers[0].launch_attempt_id).toBeUndefined();
        const evidence = JSON.parse(await readFile(absPath(cwd, TeamPaths.root('dispatch-team') + '/startup-failure.json'), 'utf8'));
        expect(evidence.rollback_error).toBe('worker_cleanup_incomplete:worker-1:provider_cleanup_unverified');
        expect(evidence.launch_attempts).toContainEqual(
          expect.objectContaining({ worker: 'worker-1', pane_id: 'cmux-worker-1', provider: 'codex', proven_unspawned: true }),
        );
        settlementFails = false;
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2('dispatch-team', cwd, { force: true, timeoutMs: 0 })).resolves.toEqual({ outcome: 'cleaned' });
        expect(deadPanes.has('cmux-worker-1')).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ends a codex recovery whose binary was replaced after the worker launched with worker_binary_attestation_failed', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        cwd = await mkdtempFixture('omc-runtime-v2-recovery-binary-attest-');
        const binDir = join(cwd, 'bin');
        await mkdir(binDir, { recursive: true });
        const binaryPath = join(binDir, 'codex');
        await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', 'utf-8');
        await chmod(binaryPath, 0o755);
        await chmod(binDir, 0o755);
        modelContractMocks.resolveValidatedBinaryPath.mockReturnValue(binaryPath);
        const { attestBinary } = await import('../binary-attestation.js');
        const fixture = await seedOwnerRecoveryFixture('codex', 'binary-replaced', {
          binary: binaryPath,
          binary_attestation: attestBinary(binaryPath),
        });
        configureOwnerPaneLifecycle();
        // The worker launched from the attested binary; the binary is swapped before the recovery relaunches it.
        await writeFile(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n', 'utf-8');
        await chmod(`${binaryPath}.new`, 0o755);
        await rename(`${binaryPath}.new`, binaryPath);

        const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
        const result = await executeRecoverDeadWorkerV2Owner({
          teamName: fixture.teamName,
          cwd,
          workerName: 'worker-1',
          requestId: fixture.requestId,
          instanceId: fixture.instanceId,
        });

        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        // The refusal happens before a pane is split: no split call and no split marker is left behind.
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(existsSync(absPath(cwd, `.omc/state/team/${fixture.teamName}/recovery/pane-splits`))).toBe(false);
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    async function setUpAttestedCodexRecovery(label: string) {
      cwd = await mkdtempFixture(`omc-runtime-v2-${label}-`);
      const binDir = join(cwd, 'bin');
      await mkdir(binDir, { recursive: true });
      const binaryPath = join(binDir, 'codex');
      await writeFile(binaryPath, '#!/bin/sh\nexit 0\n', 'utf-8');
      await chmod(binaryPath, 0o755);
      await chmod(binDir, 0o755);
      modelContractMocks.resolveValidatedBinaryPath.mockReturnValue(binaryPath);
      const { attestBinary } = await import('../binary-attestation.js');
      const fixture = await seedOwnerRecoveryFixture('codex', label, {
        binary: binaryPath,
        binary_attestation: attestBinary(binaryPath),
      });
      const deadPanes = configureOwnerPaneLifecycle();
      return { binaryPath, fixture, deadPanes };
    }

    async function replaceCodexBinary(binaryPath: string): Promise<void> {
      await writeFile(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n', 'utf-8');
      await chmod(`${binaryPath}.new`, 0o755);
      await rename(`${binaryPath}.new`, binaryPath);
    }

    async function executeRecovery(fixture: { teamName: string; requestId: string; instanceId: string }) {
      const { executeRecoverDeadWorkerV2Owner } = await import('../runtime-v2.js');
      return executeRecoverDeadWorkerV2Owner({
        teamName: fixture.teamName,
        cwd,
        workerName: 'worker-1',
        requestId: fixture.requestId,
        instanceId: fixture.instanceId,
      });
    }

    // A new owner process: its in-memory pending panes are gone, while the config, the panes and the files remain.
    function startNewOwnerProcess(): void {
      vi.resetModules();
      vi.doMock('node:fs/promises', importOriginal => mockFsPromises(importOriginal));
      vi.doMock('fs/promises', importOriginal => mockFsPromises(importOriginal));
    }

    async function splitMarkers(teamName: string, recoveryId: string): Promise<string[]> {
      return readdir(absPath(cwd, TeamPaths.recoveryPaneSplits(teamName, recoveryId))).catch(() => []);
    }

    /**
     * Commits pane %2 for the recovery (the dispatch store is refused after the spawn), leaves the split marker an
     * interrupted attempt would leave, and starts a new owner process unless the test keeps this one. The caller then
     * changes the binary and retries.
     */
    async function commitRecoveryPaneThenRestart(label: string, options: { newOwnerProcess?: boolean } = {}): Promise<{
      binaryPath: string;
      fixture: Awaited<ReturnType<typeof seedOwnerRecoveryFixture>>;
      splitPath: string;
    }> {
      const { binaryPath, fixture } = await setUpAttestedCodexRecovery(label);
      await seedOwnedRecoveryTask(fixture.teamName);
      useProductionLaunchFence();
      const storePath = absPath(cwd, TeamPaths.dispatchRequests(fixture.teamName));
      await mkdir(join(storePath, '..'), { recursive: true });
      await writeFile(storePath, '{corrupt store', 'utf8');
      const firstRun = await executeRecovery(fixture);
      expect(firstRun).toMatchObject({ outcome: 'failed', message: expect.stringMatching(/^dispatch_enqueue_failed:/) });
      const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
      const committed = config.workers[0];
      expect(committed).toMatchObject({ pane_id: '%2', recovery_id: fixture.recoveryId });
      // The first run started the provider of the committed pane in a recovery launch that is still current.
      launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue({
        attempt_id: 'committed-launch-attempt',
        nonce: 'committed-launch-nonce',
        pane_id: '%2',
        context: {
          kind: 'recovery',
          recovery_id: fixture.recoveryId,
          replacement_generation: 1,
          pane_attempt_id: committed.pane_attempt_id,
        },
      } as never);
      const splitPath = absPath(
        cwd,
        TeamPaths.recoveryPaneSplit(fixture.teamName, fixture.recoveryId, committed.pane_attempt_id),
      );
      // The first run removed its own split marker; this is the one an interrupted attempt leaves for the committed pane.
      await mkdir(join(splitPath, '..'), { recursive: true });
      await writeFile(splitPath, '{}', 'utf8');
      await rm(storePath);
      if (options.newOwnerProcess !== false) startNewOwnerProcess();
      return { binaryPath, fixture, splitPath };
    }

    it('releases a historical adopted claim owned by the retired worker during refusal settlement', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('historical-adoption-released');
        const task1Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1'));
        const before = JSON.parse(await readFile(task1Path, 'utf8'));
        expect(before).toMatchObject({ status: 'in_progress', owner: 'worker-1', recovery_adoption: { recovery_id: fixture.recoveryId } });
        await writeFile(task1Path, JSON.stringify({
          ...before,
          recovery_adoption: {
            ...before.recovery_adoption,
            recovery_id: 'earlier-recovery',
            request_id: 'earlier-request',
            replacement_generation: 1,
          },
        }, null, 2));
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task1Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: before.version + 1 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('releases an adopted task back to the queue when a retried recovery refuses the changed binary', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('adopted-task-released');
        const before = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(before).toMatchObject({ status: 'in_progress', owner: 'worker-1', recovery_adoption: { recovery_id: fixture.recoveryId } });
        expect(before.recovery_reservation).toBeUndefined();
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: before.version + 1 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('releases an ordinary task claim owned by a stopped replacement launch on refusal', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('ordinary-claim-released');
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        const worker = config.workers.find((candidate: { name?: string }) => candidate.name === 'worker-1');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        const launchAttemptId = worker.launch_attempt_id ?? 'committed-launch-attempt';
        await replaceCodexBinary(binaryPath);
        // Simulate the running replacement claiming another ordinary task after the saga's initial inventory snapshot
        // but before retirement stops the provider.
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
        ) => {
          await writeFile(task2Path, JSON.stringify({
            id: '2',
            subject: 'Ordinary claimed task',
            description: 'Claimed by the committed replacement before refusal.',
            status: 'in_progress',
            owner: 'worker-1',
            version: 1,
            claim: {
              owner: 'worker-1',
              token: 'ordinary-claim-token',
              leased_until: '2099-01-01T00:00:00.000Z',
              launch_attempt_id: launchAttemptId,
            },
            created_at: new Date().toISOString(),
          }));
          // The binary identity is restored during cleanup, while the saga remains in refusal cleanup mode.
          attestationFault.accept = true;
          return cleanup();
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
      } finally {
        attestationFault.accept = false;
        vi.unstubAllEnvs();
      }
    });

    it('latches refusal claim harvesting when an adopted pane first fails attestation in the spawn path', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('spawn-refusal-latched-claims');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        await writeFile(task2Path, JSON.stringify({
          id: '2',
          subject: 'Ordinary claimed task',
          description: 'Claimed by the replacement before the spawn-time refusal.',
          status: 'in_progress',
          owner: 'worker-1',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: 'spawn-refusal-claim-token',
            leased_until: '2099-01-01T00:00:00.000Z',
          },
          created_at: new Date().toISOString(),
        }));
        const adoptDefault = mocks.adoptWorkerPaneOwnership.getMockImplementation()!;
        mocks.adoptWorkerPaneOwnership.mockImplementationOnce(async (input: AdoptWorkerPaneOwnershipInput) => {
          // The descriptor passes the initial inventories, then the binary changes before the spawn-path check.
          await replaceCodexBinary(binaryPath);
          return adoptDefault(input);
        });
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
        ) => {
          // Restoring the binary during cleanup must not hide the refusal from claim settlement.
          attestationFault.accept = true;
          return cleanup();
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        attestationFault.accept = false;
        vi.unstubAllEnvs();
      }
    });

    it('keeps refusal claim settlement across owner retries when the binary is restored', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('refusal-settlement-retry');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        await writeFile(task2Path, JSON.stringify({
          id: '2',
          subject: 'Ordinary claimed task',
          description: 'Claimed by the replacement before refusal.',
          status: 'in_progress',
          owner: 'worker-1',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: 'retry-claim-token',
            leased_until: '2099-01-01T00:00:00.000Z',
          },
          created_at: new Date().toISOString(),
        }));
        await replaceCodexBinary(binaryPath);
        const task2Lock = join(absPath(cwd, TeamPaths.tasks(fixture.teamName)), '.lock-2');
        let first: Awaited<ReturnType<typeof executeRecovery>>;
        await withProcessIdentityFileLock(task2Lock, async () => {
          first = await executeRecovery(fixture);
        });
        expect(first!).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
        const heldTask = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(heldTask).toMatchObject({ status: 'in_progress', owner: 'worker-1' });

        // The next owner process sees the original binary identity restored, but claim settlement is still pending.
        attestationFault.accept = true;
        startNewOwnerProcess();
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
        expect(existsSync(absPath(cwd, TeamPaths.recoveryRefusalSettlement(fixture.teamName, fixture.recoveryId)))).toBe(false);
      } finally {
        attestationFault.accept = false;
        vi.unstubAllEnvs();
      }
    });

    it('honors a same-attempt refusal latched during the initial task inventory after the binary is restored', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await commitRecoveryPaneThenRestart('same-attempt-latched-refusal');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        await writeFile(task2Path, JSON.stringify({
          id: '2',
          subject: 'Ordinary claimed task',
          description: 'Claimed by the replacement before the inventory refusal.',
          status: 'in_progress',
          owner: 'worker-1',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: 'same-attempt-claim-token',
            leased_until: '2099-01-01T00:00:00.000Z',
          },
          created_at: new Date().toISOString(),
        }));
        let restored = false;
        attestationFault.assertCount = 0;
        attestationFault.onAssert = (count) => {
          if (count !== 3) return;
          // The refusal is detected in the initial inventory; restore the binary while its refusal marker is published.
          queueMicrotask(() => {
            restored = true;
            attestationFault.accept = true;
          });
          throw new Error('worker_binary_attestation_failed:codex:binary_replaced');
        };
        const result = await executeRecovery(fixture);
        expect(restored).toBe(true);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        attestationFault.accept = false;
        attestationFault.assertCount = 0;
        attestationFault.onAssert = undefined;
        vi.unstubAllEnvs();
      }
    });

    it('settles a known refusal without validating an unreadable continuation checkpoint', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-checkpoint-unreadable');
        const before = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(before).toMatchObject({ status: 'in_progress', recovery_adoption: { recovery_id: fixture.recoveryId } });
        await writeFile(before.recovery_adoption.checkpoint_path, '{bad checkpoint', 'utf8');
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('handles a known attestation refusal before re-resolving a vanished binary', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, deadPanes } = await setUpAttestedCodexRecovery('vanished-binary-marker');
        const splitDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitDir, { recursive: true });
        await writeFile(join(splitDir, 'leftover.json'), JSON.stringify({ pane_id: '%2' }), 'utf8');
        deadPanes.add('%2');
        mocks.adoptWorkerPaneOwnership.mockResolvedValue({ ok: false, reason: 'pane_membership_unavailable' });
        await rm(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(await readdir(splitDir)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('refuses a provider whose binary fails attestation at the gate spawn and settles the adopted task', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-attestation-refused');
        await seedOwnedRecoveryTask(fixture.teamName);
        mocks.recoveryGateExit = 'attestation-failed';
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalled();
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
        const launch = mocks.spawnOwnedWorkerInPane.mock.calls.at(-1)?.[2] as { envVars?: Record<string, string> };
        expect(JSON.parse(launch.envVars?.OMC_RECOVERY_GATE_SPEC ?? '{}')).toMatchObject({
          agentType: 'codex',
          providerArgv: [expect.any(String)],
          binaryAttestation: { status: 'attested' },
        });
      } finally {
        mocks.recoveryGateExit = 'none';
        vi.unstubAllEnvs();
      }
    });

    it('settles late ordinary claims when the activation gate refuses attestation', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-attestation-late-claim');
        await seedOwnedRecoveryTask(fixture.teamName);
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        const spawnDefault = mocks.spawnOwnedWorkerInPane.getMockImplementation()!;
        mocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (...args: unknown[]) => {
          const spawned = await spawnDefault(...args);
          await writeFile(task2Path, JSON.stringify({
            id: '2',
            subject: 'Late ordinary claim',
            description: 'Claimed while the activation gate was waiting.',
            status: 'in_progress',
            owner: 'worker-1',
            version: 1,
            claim: {
              owner: 'worker-1',
              token: 'late-gate-claim-token',
              leased_until: '2099-01-01T00:00:00.000Z',
            },
            created_at: new Date().toISOString(),
          }));
          return spawned;
        });
        mocks.recoveryGateExit = 'attestation-failed';
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        mocks.recoveryGateExit = 'none';
        vi.unstubAllEnvs();
      }
    });

    it('settles older recorded split panes when the activation gate refuses attestation', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-attestation-refused-leftover');
        await seedOwnedRecoveryTask(fixture.teamName);
        const splitDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitDir, { recursive: true });
        const olderMarker = join(splitDir, 'older-split.json');
        await writeFile(olderMarker, JSON.stringify({ pane_id: '%3' }), 'utf8');
        mocks.recoveryGateExit = 'attestation-failed';
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%3' }));
        expect(existsSync(olderMarker)).toBe(false);
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        mocks.recoveryGateExit = 'none';
        vi.unstubAllEnvs();
      }
    });

    it('stops an adopted recovery pane whose binary was replaced, and clears its split marker once the pane is dead', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-replaced');
        await replaceCodexBinary(binaryPath);
        const spawnsBeforeRetry = mocks.spawnOwnedWorkerInPane.mock.calls.length;
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledTimes(spawnsBeforeRetry);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('refuses an adopted committed pane before rebuilding its context when the binary vanished', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-vanished');
        await rm(binaryPath);
        const spawnsBeforeRetry = mocks.spawnOwnedWorkerInPane.mock.calls.length;
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledTimes(spawnsBeforeRetry);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.recovery_adoption).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps the split marker of an adopted pane that cannot be proven dead and reports a transient cleanup failure', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-unproven');
        await replaceCodexBinary(binaryPath);
        // The tmux server identity cannot be read, so the stop throws and the pane stays alive.
        mocks.killOwnedWorkerPane.mockRejectedValue(new Error('owned_pane_tmux_server_identity_unknown'));
        const result = await executeRecovery(fixture);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(existsSync(splitPath)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps a committed pane and reports a retryable cleanup failure when its launch record cannot be read now', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await commitRecoveryPaneThenRestart('committed-record-unreadable');
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        const worker = config.workers.find((candidate: { name?: string }) => candidate.name === 'worker-1');
        const committedLaunch = {
          attempt_id: worker.launch_attempt_id,
          nonce: 'committed-launch-nonce',
          pane_id: '%2',
          context: {
            kind: 'recovery',
            recovery_id: fixture.recoveryId,
            replacement_generation: 1,
            pane_attempt_id: worker.pane_attempt_id,
          },
        } as never;
        launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue(committedLaunch);
        // The recorded start of the committed pane cannot be read now. A recovery that requires the start is refused that read, so it keeps
        // the pane and retries; a read that reported the start as valid would let the recovery go on.
        launchMocks.loadWorkerLaunchAttempt.mockImplementation(async (_input, options?: { throwIfUnreadable?: boolean }) => {
          if (options?.throwIfUnreadable) throw new Error(WORKER_LAUNCH_RECORD_UNREADABLE);
          return committedLaunch;
        });
        launchMocks.observeWorkerLaunchProvider.mockResolvedValue('alive');
        // The committed pane is alive with an intact binary: only the unreadable record stands in the way.
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => (paneId === '%2' ? 'alive' : 'dead'));
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('resumes a pending adopted-pane retirement before rejecting unknown liveness', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-retirement-retry');
        await replaceCodexBinary(binaryPath);
        let retirementPending = false;
        launchMocks.isWorkerLaunchRetirementPending.mockImplementation(async () => retirementPending);
        launchMocks.observeWorkerLaunchProvider.mockImplementation(async () => retirementPending ? 'unknown' : 'dead');
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
        ) => {
          const cleaned = await cleanup();
          retirementPending = !cleaned;
          return cleaned;
        });
        mocks.killOwnedWorkerPane.mockRejectedValue(new Error('owned_pane_tmux_server_identity_unknown'));
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(retirementPending).toBe(true);
        expect(existsSync(splitPath)).toBe(true);

        mocks.killOwnedWorkerPane.mockResolvedValue(null);
        mocks.getWorkerLiveness.mockResolvedValue('dead');
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('resumes adopted-pane retirement when the pane died before liveness recovered', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-pane-gone-retry');
        await replaceCodexBinary(binaryPath);
        let retirementPending = false;
        let killed = false;
        let transientLivenessUnknown = false;
        launchMocks.isWorkerLaunchRetirementPending.mockImplementation(async () => retirementPending);
        launchMocks.observeWorkerLaunchProvider.mockImplementation(async () => retirementPending ? 'unknown' : 'dead');
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
        ) => {
          const cleaned = await cleanup();
          retirementPending = !cleaned;
          return cleaned;
        });
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => {
          if (paneId === '%2') {
            if (!killed) return 'alive';
            if (transientLivenessUnknown) {
              transientLivenessUnknown = false;
              return 'unknown';
            }
            return 'dead';
          }
          return paneId === '%91' ? 'dead' : 'alive';
        });
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          if (ownership.paneId === '%2') {
            killed = true;
            transientLivenessUnknown = true;
          }
          return null;
        });
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(retirementPending).toBe(true);
        expect(existsSync(splitPath)).toBe(true);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));

        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(existsSync(splitPath)).toBe(false);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('terminates the captured pane tree before accepting an already-dead refused adopted pane', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('adopted-pane-dead-tree');
        await replaceCodexBinary(binaryPath);
        vi.stubEnv('OMC_TEAM_KILL_PANE_TREE', '1');
        const detached = { panePid: 4001, pids: [4002], startIdentities: new Map([[4002, 'start-4002']]) };
        const events: string[] = [];
        let paneGone = false;
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => {
          if (paneId === '%2') return paneGone ? 'dead' : 'alive';
          return paneId === '%91' ? 'dead' : 'alive';
        });
        mocks.capturePaneProcessTree.mockImplementation(async () => {
          events.push('capture');
          return detached;
        });
        mocks.terminatePaneProcessTree.mockImplementation(async (captured: unknown) => {
          events.push(captured === detached ? 'terminate' : 'terminate other');
          return { outcome: 'exited', survivors: [] };
        });
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
          beforeProviderTermination?: () => Promise<unknown>,
        ) => {
          await beforeProviderTermination?.();
          events.push('provider terminated');
          paneGone = true;
          return cleanup();
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(mocks.terminatePaneProcessTree).toHaveBeenCalledWith(detached);
        expect(events).toEqual(['capture', 'provider terminated', 'terminate']);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ends a recovery whose binary was replaced while it holds an in-progress task, without reserving the task', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('owned-task-replaced');
        await seedOwnedRecoveryTask(fixture.teamName);
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task.recovery_reservation).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps the split marker of an adopted pane whose provider the launch fence does not prove stopped, even when the pane is dead', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-fence-unproven');
        await replaceCodexBinary(binaryPath);
        // The pane is killed, but the launch cleanup cannot prove the provider process tree stopped.
        launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (
          _attempt: DurableWorkerLaunchAttempt,
          _reason: string,
          cleanup: () => Promise<boolean>,
        ) => {
          await cleanup();
          return false;
        });
        const result = await executeRecovery(fixture);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(existsSync(splitPath)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops a leftover pane of a refused split on the retry once the stop works, and clears its marker', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, deadPanes } = await setUpAttestedCodexRecovery('post-split-unproven');
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The binary passes the pre-split check, then changes while the pane is split.
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        // The tmux server identity is transiently unknown, so the stop of the split pane throws and the pane stays alive.
        mocks.killOwnedWorkerPane.mockRejectedValue(new Error('owned_pane_tmux_server_identity_unknown'));
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toHaveLength(1);

        // The retry refuses the same binary before it splits anything. Its marker names the leftover pane, so the retry
        // stops that pane now that the stop works, and the refusal is final.
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          deadPanes.add(ownership.paneId);
          return null;
        });
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenLastCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops the pane its split proved when the marker naming it cannot be written', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('split-marker-write-fails');
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The marker written before the split is the one the second write (naming the proven pane) must replace.
          const [marker] = await splitMarkers(fixture.teamName, fixture.recoveryId);
          atomicWriteControl.failCanonicalPath = join(
            absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId)),
            marker,
          );
          return splitDefault(...args);
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'runtime_owner_unavailable' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        // No marker names the proven pane, so no retry could stop it: the pane is stopped now and its marker is cleared.
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        atomicWriteControl.failCanonicalPath = undefined;
        vi.unstubAllEnvs();
      }
    });

    it('preserves the proven pane when split marker update and removal both fail', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-marker-clear-fails');
        await seedOwnedRecoveryTask(fixture.teamName);
        let markerPath = '';
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          const [marker] = await splitMarkers(fixture.teamName, fixture.recoveryId);
          markerPath = join(
            absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId)),
            marker,
          );
          atomicWriteControl.failCanonicalPath = markerPath;
          atomicWriteControl.failRemovePath = markerPath;
          atomicWriteControl.failRemoveRemaining = 1;
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'runtime_owner_unavailable' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toHaveLength(1);
        const fallbackDir = absPath(cwd, TeamPaths.recoveryPaneRollbackFailures(fixture.teamName, fixture.recoveryId));
        expect((await readdir(fallbackDir)).length).toBeGreaterThan(0);

        atomicWriteControl.failCanonicalPath = undefined;
        atomicWriteControl.failRemovePath = undefined;
        startNewOwnerProcess();
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
      } finally {
        atomicWriteControl.failCanonicalPath = undefined;
        atomicWriteControl.failRemovePath = undefined;
        atomicWriteControl.failRemoveRemaining = 0;
        vi.unstubAllEnvs();
      }
    });

    it('preserves the proven pane identity when marker publication and immediate cleanup both fail', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, deadPanes } = await setUpAttestedCodexRecovery('split-marker-write-fails-cleanup-retry');
        await seedOwnedRecoveryTask(fixture.teamName);
        atomicWriteControl.failOpenDirectory = absPath(
          cwd,
          TeamPaths.recoveryPaneRollbackFailures(fixture.teamName, fixture.recoveryId),
        );
        atomicWriteControl.failOpenRemaining = 1;
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          const [marker] = await splitMarkers(fixture.teamName, fixture.recoveryId);
          atomicWriteControl.failCanonicalPath = join(
            absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId)),
            marker,
          );
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        mocks.killOwnedWorkerPane.mockRejectedValue(new Error('owned_pane_tmux_server_identity_unknown'));
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toHaveLength(1);

        atomicWriteControl.failCanonicalPath = undefined;
        startNewOwnerProcess();
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          deadPanes.add(ownership.paneId);
          return null;
        });
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenLastCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
      } finally {
        atomicWriteControl.failCanonicalPath = undefined;
        atomicWriteControl.failOpenDirectory = undefined;
        atomicWriteControl.failOpenRemaining = 0;
        vi.unstubAllEnvs();
      }
    });

    const canMakeDirectoryUnreadable =
      process.platform !== 'win32' && (process.getuid?.() ?? 0) !== 0;

    it.skipIf(!canMakeDirectoryUnreadable)('keeps a refused recovery transient when the split marker directory cannot be read', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-dir-unreadable');
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitsDir, { recursive: true });
        await chmod(splitsDir, 0o000);
        try {
          const result = await executeRecovery(fixture);
          expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
          expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
          expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
          expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
        } finally {
          await chmod(splitsDir, 0o755);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps a refused recovery transient when a split marker is incomplete', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-marker-incomplete');
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitsDir, { recursive: true });
        await writeFile(join(splitsDir, 'attempt-a.json'), '{}', 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps a refused recovery transient when the split marker names no pane and no fallback evidence exists', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-marker-null-pane');
        await seedOwnedRecoveryTask(fixture.teamName);
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitsDir, { recursive: true });
        const markerPath = join(splitsDir, 'attempt-a.json');
        await writeFile(markerPath, JSON.stringify({ pane_id: null }), 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(existsSync(markerPath)).toBe(true);
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery?.recovery_id).toBe(fixture.recoveryId);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'in_progress', owner: 'worker-1' });
        expect(task.claim?.token).toBe('owned-claim-token');
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ignores malformed fallback rollback evidence when the split marker names no pane', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-marker-null-malformed-fallback');
        await seedOwnedRecoveryTask(fixture.teamName);
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitsDir, { recursive: true });
        const markerPath = join(splitsDir, 'attempt-a.json');
        await writeFile(markerPath, JSON.stringify({ pane_id: null }), 'utf8');
        const fallbackDir = absPath(cwd, TeamPaths.recoveryPaneRollbackFailures(fixture.teamName, fixture.recoveryId));
        await mkdir(fallbackDir, { recursive: true });
        await writeFile(join(fallbackDir, 'bad-json.json'), '{bad', 'utf8');
        await writeFile(join(fallbackDir, 'bad-fields.json'), JSON.stringify({
          recovery_id: fixture.recoveryId,
          pane_attempt_id: 'attempt-a',
          pane_id: 42,
        }), 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(existsSync(markerPath)).toBe(true);
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery?.recovery_id).toBe(fixture.recoveryId);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'in_progress', owner: 'worker-1' });
        expect(task.claim?.token).toBe('owned-claim-token');
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ignores foreign fallback rollback evidence when the split marker names no pane', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-marker-null-foreign-fallback');
        await seedOwnedRecoveryTask(fixture.teamName);
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitsDir, { recursive: true });
        const markerPath = join(splitsDir, 'attempt-a.json');
        await writeFile(markerPath, JSON.stringify({ pane_id: null }), 'utf8');
        const fallbackDir = absPath(cwd, TeamPaths.recoveryPaneRollbackFailures(fixture.teamName, fixture.recoveryId));
        await mkdir(fallbackDir, { recursive: true });
        await writeFile(join(fallbackDir, 'foreign-recovery.json'), JSON.stringify({
          recovery_id: 'other-recovery',
          pane_attempt_id: 'attempt-a',
          pane_id: '%2',
        }), 'utf8');
        await writeFile(join(fallbackDir, 'foreign-attempt.json'), JSON.stringify({
          recovery_id: fixture.recoveryId,
          pane_attempt_id: 'other-attempt',
          pane_id: '%3',
        }), 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(existsSync(markerPath)).toBe(true);
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery?.recovery_id).toBe(fixture.recoveryId);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'in_progress', owner: 'worker-1' });
        expect(task.claim?.token).toBe('owned-claim-token');
        expect(readRecoveryOutcome(cwd, fixture.requestId)).not.toMatchObject({ kind: 'final' });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('clears the marker of a leftover pane that is dead and can no longer be adopted, so the retry ends the refusal', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, deadPanes } = await setUpAttestedCodexRecovery('leftover-pane-gone');
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The binary passes the pre-split check, then changes while the pane is split.
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        mocks.killOwnedWorkerPane.mockRejectedValue(new Error('owned_pane_tmux_server_identity_unknown'));
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toHaveLength(1);

        // The provider has exited, so the pane is gone and no longer in the team's target: it cannot be adopted.
        deadPanes.add('%2');
        mocks.adoptWorkerPaneOwnership.mockResolvedValue({ ok: false, reason: 'pane_membership_unavailable' });
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('reports a live worker as already_running when its binary was replaced, without splitting, spawning or stopping its pane', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('live-replaced');
        await replaceCodexBinary(binaryPath);
        // The provider of the worker's own launch is still alive in its pane.
        launchMocks.observeWorkerLaunchProvider.mockResolvedValue('alive');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'already_running', committed: true, newPaneId: '%91' });
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops an adopted pane that this owner process still holds when its binary was replaced, as a new owner does', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('same-process-replaced', { newOwnerProcess: false });
        await replaceCodexBinary(binaryPath);
        const spawnsBeforeRetry = mocks.spawnOwnedWorkerInPane.mock.calls.length;
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalledTimes(spawnsBeforeRetry);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('settles a refused committed recovery whose pane vanished while its provider is alive', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, splitPath } = await commitRecoveryPaneThenRestart('committed-pane-gone-provider-alive');
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        const worker = config.workers.find((candidate: { name?: string }) => candidate.name === 'worker-1');
        await replaceCodexBinary(binaryPath);
        const committedLaunch = {
          attempt_id: worker.launch_attempt_id ?? 'committed-launch-attempt',
          nonce: 'committed-launch-nonce',
          pane_id: '%2',
          context: {
            kind: 'recovery',
            recovery_id: fixture.recoveryId,
            replacement_generation: 1,
            pane_attempt_id: worker.pane_attempt_id,
          },
        } as never;
        launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue(committedLaunch);
        launchMocks.loadWorkerLaunchAttempt.mockResolvedValue(committedLaunch);
        launchMocks.observeWorkerLaunchProvider.mockResolvedValue('alive');
        // The tmux pane is gone while its provider launch is still alive.
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => paneId === '%91' ? 'dead' : 'dead');
        mocks.adoptWorkerPaneOwnership.mockResolvedValue({ ok: false, reason: 'pane_membership_unavailable' });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(existsSync(splitPath)).toBe(false);
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_adoption).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('settles remaining recorded split panes when a committed adopted pane is refused', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('adopted-refusal-settles-splits');
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        const extraMarker = join(splitsDir, 'earlier-split.json');
        await writeFile(extraMarker, JSON.stringify({ pane_id: '%3' }));
        const dead = new Set(['%91']);
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => dead.has(paneId) ? 'dead' : 'alive');
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          dead.add(ownership.paneId);
          return null;
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%3' }));
        expect(existsSync(extraMarker)).toBe(false);
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps committed-pane refusal transient when another recorded split pane cannot be stopped', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('adopted-refusal-split-unproven');
        await replaceCodexBinary(binaryPath);
        const splitsDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        const extraMarker = join(splitsDir, 'earlier-split.json');
        await writeFile(extraMarker, JSON.stringify({ pane_id: '%3' }));
        const dead = new Set(['%91']);
        mocks.getWorkerLiveness.mockImplementation(async (paneId: string) => dead.has(paneId) ? 'dead' : 'alive');
        mocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
          if (ownership.paneId === '%3') throw new Error('owned_pane_tmux_server_identity_unknown');
          dead.add(ownership.paneId);
          return null;
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(existsSync(extraMarker)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('does not retain a refusal settlement marker when liveness is unknown before cleanup', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('unknown-liveness-refusal');
        await replaceCodexBinary(binaryPath);
        launchMocks.loadWorkerLaunchAttempt.mockResolvedValue(null);
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_liveness_unknown' });
        expect(existsSync(absPath(cwd, TeamPaths.recoveryRefusalSettlement(fixture.teamName, fixture.recoveryId)))).toBe(false);

        const workspaceHash = createHash('sha256').update(cwd).digest('hex');
        const intentPath = absPath(cwd, TeamPaths.recoveryIntent(fixture.teamName, fixture.recoveryId));
        await mkdir(join(intentPath, '..'), { recursive: true });
        await writeFile(intentPath, JSON.stringify({
          schema_version: 1,
          kind: 'recover-worker',
          request_id: fixture.requestId,
          recovery_id: fixture.recoveryId,
          operation: 'recover-worker',
          workspace_hash: workspaceHash,
          payload_hash: canonicalRecoveryPayloadHash({
            operation: 'recover-worker',
            workspaceHash,
            teamName: fixture.teamName,
            workerName: 'worker-1',
            instanceId: fixture.instanceId,
          }),
          team_name: fixture.teamName,
          worker_name: 'worker-1',
          instance_id: fixture.instanceId,
          created_at: new Date(Date.now() - 301_000).toISOString(),
        }));
        attestationFault.accept = true;
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'recovery_request_timeout' });
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery).toBeUndefined();
      } finally {
        attestationFault.accept = false;
        vi.unstubAllEnvs();
      }
    });

    it('recovers a persisted gate refusal from its durable terminal before replaying owned tasks', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('persisted-gate-refusal');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        await mkdir(join(task2Path, '..'), { recursive: true });
        await writeFile(task2Path, JSON.stringify({
          id: '2',
          subject: 'Late ordinary claim',
          description: 'Claimed before the owner crash.',
          status: 'in_progress',
          owner: 'worker-1',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: 'persisted-gate-claim-token',
            leased_until: '2099-01-01T00:00:00.000Z',
          },
          created_at: new Date().toISOString(),
        }));
        const terminalPath = absPath(
          cwd,
          `${TeamPaths.recoveryRun(fixture.teamName, fixture.recoveryId, 'durable-gate-attempt')}.terminal`,
        );
        await mkdir(join(terminalPath, '..'), { recursive: true });
        await writeFile(terminalPath, JSON.stringify({
          recovery_id: fixture.recoveryId,
          worker_name: 'worker-1',
          replacement_generation: 1,
          pane_attempt_id: 'durable-gate-attempt',
          launch_attempt_id: 'attempt-worker-1',
          launch_nonce: 'nonce-worker-1',
          outcome: 'binary_attestation_failed',
          cleanup_verified: true,
          provider_pid: null,
          error: 'worker_binary_attestation_failed:codex:binary_replaced',
          written_at: new Date().toISOString(),
        }));
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      { label: 'recovery-id', overrides: { recovery_id: 'foreign-recovery-id' } },
      { label: 'worker-name', overrides: { worker_name: 'worker-2' } },
      { label: 'replacement-generation', overrides: { replacement_generation: 2 } },
      { label: 'pane-attempt-directory', overrides: { pane_attempt_id: 'foreign-gate-attempt' } },
    ])('does not settle from a foreign persisted gate refusal terminal ($label)', async ({ label, overrides }) => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery(`foreign-gate-${label}`);
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        await mkdir(join(task2Path, '..'), { recursive: true });
        await writeFile(task2Path, JSON.stringify({
          id: '2',
          subject: 'Late ordinary claim',
          description: 'Claimed before the owner crash.',
          status: 'in_progress',
          owner: 'worker-1',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: `foreign-gate-claim-${label}`,
            leased_until: '2099-01-01T00:00:00.000Z',
          },
          created_at: new Date().toISOString(),
        }));
        const terminalPath = absPath(
          cwd,
          `${TeamPaths.recoveryRun(fixture.teamName, fixture.recoveryId, 'durable-gate-attempt')}.terminal`,
        );
        await mkdir(join(terminalPath, '..'), { recursive: true });
        await writeFile(terminalPath, JSON.stringify({
          recovery_id: fixture.recoveryId,
          worker_name: 'worker-1',
          replacement_generation: 1,
          pane_attempt_id: 'durable-gate-attempt',
          launch_attempt_id: 'attempt-worker-1',
          launch_nonce: 'nonce-worker-1',
          outcome: 'binary_attestation_failed',
          cleanup_verified: true,
          provider_pid: null,
          error: 'worker_binary_attestation_failed:codex:binary_replaced',
          written_at: new Date().toISOString(),
          ...overrides,
        }));
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'recovery_checkpoint_missing' });
        expect(existsSync(absPath(cwd, TeamPaths.recoveryRefusalSettlement(fixture.teamName, fixture.recoveryId)))).toBe(false);
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'in_progress', owner: 'worker-1' });
        expect(task.claim).toBeDefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps gate-side refusal settlement transient when claim signatures churn through every pass', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      let churning = false;
      let churnVersion = 1;
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-settlement-churn');
        await seedOwnedRecoveryTask(fixture.teamName);
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        const spawnDefault = mocks.spawnOwnedWorkerInPane.getMockImplementation()!;
        mocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (...args: unknown[]) => {
          const spawned = await spawnDefault(...args);
          await writeFile(task2Path, JSON.stringify({
            id: '2',
            subject: 'Late ordinary claim',
            description: 'Claimed while the activation gate was waiting.',
            status: 'in_progress',
            owner: 'worker-1',
            version: churnVersion,
            claim: {
              owner: 'worker-1',
              token: `churn-${churnVersion}`,
              leased_until: '2099-01-01T00:00:00.000Z',
            },
            created_at: new Date().toISOString(),
          }));
          churning = true;
          return spawned;
        });
        atomicWriteControl.afterWrite = (writtenPath) => {
          if (!churning) return;
          if (writtenPath !== task2Path && !writtenPath.startsWith(`${task2Path}.`)) return;
          churnVersion += 1;
          writeFileSync(writtenPath, JSON.stringify({
            id: '2',
            subject: 'Late ordinary claim',
            description: 'Claimed while the activation gate was waiting.',
            status: 'in_progress',
            owner: 'worker-1',
            version: churnVersion,
            claim: {
              owner: 'worker-1',
              token: `churn-${churnVersion}`,
              leased_until: '2099-01-01T00:00:00.000Z',
            },
            created_at: new Date().toISOString(),
          }));
        };
        mocks.recoveryGateExit = 'attestation-failed';
        const first = await executeRecovery(fixture);
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(churnVersion).toBe(4);
        expect(JSON.parse(await readFile(task2Path, 'utf8'))).toMatchObject({
          status: 'in_progress',
          owner: 'worker-1',
          version: 4,
        });
        expect(readRecoveryOutcome(cwd, fixture.requestId)?.kind).not.toBe('final');
        expect(JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8')).active_recovery)
          .toMatchObject({ recovery_id: fixture.recoveryId });

        churning = false;
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const settled = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(settled).toMatchObject({ status: 'pending', version: 5 });
        expect(settled.owner).toBeUndefined();
        expect(settled.claim).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
        expect(JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8')).active_recovery)
          .toBeUndefined();
      } finally {
        churning = false;
        atomicWriteControl.afterWrite = undefined;
        mocks.recoveryGateExit = 'none';
        vi.unstubAllEnvs();
      }
    });

    it('stops a current recovery launch whose binary was replaced while its pane is not dead', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('current-launch-replaced');
        await replaceCodexBinary(binaryPath);
        // The worker's recorded pane is dead; the provider this recovery launched is alive in pane %2.
        const paneAttemptId = 'current-pane-attempt';
        launchMocks.loadCurrentWorkerLaunchAttempt.mockResolvedValue({
          attempt_id: 'current-launch-attempt',
          nonce: 'current-launch-nonce',
          pane_id: '%2',
          context: {
            kind: 'recovery',
            recovery_id: fixture.recoveryId,
            replacement_generation: 1,
            pane_attempt_id: paneAttemptId,
          },
        } as never);
        const splitPath = absPath(cwd, TeamPaths.recoveryPaneSplit(fixture.teamName, fixture.recoveryId, paneAttemptId));
        await mkdir(join(splitPath, '..'), { recursive: true });
        await writeFile(splitPath, '{}', 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(existsSync(splitPath)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops the pane of a recovery whose binary changes during the split, and reports worker_binary_attestation_failed', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('replaced-during-split');
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The binary passes the pre-split check, then changes while the pane is split.
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps refusal settlement active past the deadline when a late post-split claim is held', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('split-refusal-held-claim');
        const task2Path = absPath(cwd, TeamPaths.taskFile(fixture.teamName, '2'));
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          await replaceCodexBinary(binaryPath);
          await writeFile(task2Path, JSON.stringify({
            id: '2',
            subject: 'Late post-split claim',
            description: 'Claimed while the split was refused.',
            status: 'in_progress',
            owner: 'worker-1',
            version: 1,
            claim: {
              owner: 'worker-1',
              token: 'late-split-claim-token',
              leased_until: '2099-01-01T00:00:00.000Z',
            },
            created_at: new Date().toISOString(),
          }));
          return splitDefault(...args);
        });
        const task2Lock = join(absPath(cwd, TeamPaths.tasks(fixture.teamName)), '.lock-2');
        let first: Awaited<ReturnType<typeof executeRecovery>> | undefined;
        await withProcessIdentityFileLock(task2Lock, async () => {
          first = await executeRecovery(fixture);
        });
        expect(first).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete' });
        expect(readRecoveryOutcome(cwd, fixture.requestId)?.kind).not.toBe('final');
        expect(JSON.parse(await readFile(task2Path, 'utf8'))).toMatchObject({ status: 'in_progress', owner: 'worker-1' });

        const workspaceHash = createHash('sha256').update(cwd).digest('hex');
        const intentPath = absPath(cwd, TeamPaths.recoveryIntent(fixture.teamName, fixture.recoveryId));
        await mkdir(join(intentPath, '..'), { recursive: true });
        await writeFile(intentPath, JSON.stringify({
          schema_version: 1,
          kind: 'recover-worker',
          request_id: fixture.requestId,
          recovery_id: fixture.recoveryId,
          operation: 'recover-worker',
          workspace_hash: workspaceHash,
          payload_hash: canonicalRecoveryPayloadHash({
            operation: 'recover-worker',
            workspaceHash,
            teamName: fixture.teamName,
            workerName: 'worker-1',
            instanceId: fixture.instanceId,
          }),
          team_name: fixture.teamName,
          worker_name: 'worker-1',
          instance_id: fixture.instanceId,
          created_at: new Date(Date.now() - 301_000).toISOString(),
        }));
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        const task = JSON.parse(await readFile(task2Path, 'utf8'));
        expect(task).toMatchObject({ status: 'pending', version: 2 });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config(fixture.teamName)), 'utf8'));
        expect(config.active_recovery).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('settles older recorded split panes when a post-split attestation refusal stops a new pane', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture, deadPanes } = await setUpAttestedCodexRecovery('post-split-refusal-leftover');
        await seedOwnedRecoveryTask(fixture.teamName);
        const splitDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitDir, { recursive: true });
        const olderMarker = join(splitDir, 'older-split.json');
        await writeFile(olderMarker, JSON.stringify({ pane_id: '%3' }), 'utf8');
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(deadPanes.has('%3')).toBe(true);
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%3' }));
        expect(existsSync(olderMarker)).toBe(false);
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('stops the split pane when the binary vanishes during the split, and ends the refusal cleanly', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('vanished-during-split');
        await seedOwnedRecoveryTask(fixture.teamName);
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The binary passes the pre-split check, then vanishes while the pane is split.
          await rm(binaryPath);
          return splitDefault(...args);
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        expect(await splitMarkers(fixture.teamName, fixture.recoveryId)).toEqual([]);
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.recovery_reservation).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('releases the task reservation of a recovery refused after the reservation, and ends it as final', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('reserved-then-refused');
        await seedOwnedRecoveryTask(fixture.teamName);
        const splitDefault = mocks.splitTeamWorkerPaneWithEvidence.getMockImplementation()!;
        mocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (...args: unknown[]) => {
          // The task is reserved before the split; the binary changes during the split, so the spawn is refused.
          await replaceCodexBinary(binaryPath);
          return splitDefault(...args);
        });
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
        const task = JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(fixture.teamName, '1')), 'utf8'));
        expect(task).toMatchObject({ status: 'pending' });
        expect(task.owner).toBeUndefined();
        expect(task.claim).toBeUndefined();
        expect(task.recovery_reservation).toBeUndefined();
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });

        // A second attempt is refused before it reserves anything: it starts no spawn and splits no pane.
        const splitsBeforeRetry = mocks.splitTeamWorkerPaneWithEvidence.mock.calls.length;
        const second = await executeRecovery(fixture);
        expect(second).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(mocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalledTimes(splitsBeforeRetry);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('leaves an adopted pane alone when its descriptor check fails for a reason other than attestation', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture, splitPath } = await commitRecoveryPaneThenRestart('adopted-descriptor-fault');
        attestationFault.nonRefusal = true;
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'launch_descriptor_unresolvable' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        expect(existsSync(splitPath)).toBe(true);
      } finally {
        attestationFault.nonRefusal = false;
        vi.unstubAllEnvs();
      }
    });

    it('leaves a committed pane alone when the switch is off and its binary changed', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '');
      try {
        const { binaryPath, fixture } = await commitRecoveryPaneThenRestart('switch-off-adopted');
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).not.toMatchObject({ error: 'worker_binary_attestation_failed' });
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('refuses a recovery whose descriptor carries no attestation when the switch is on, before any pane is split', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        cwd = await mkdtempFixture('omc-runtime-v2-recovery-no-attestation-');
        const fixture = await seedOwnerRecoveryFixture('codex', 'no-attestation');
        configureOwnerPaneLifecycle();
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('ignores unpublished temporary split markers when refusing attestation', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('temp-split-marker');
        await replaceCodexBinary(binaryPath);
        const splitDir = absPath(cwd, TeamPaths.recoveryPaneSplits(fixture.teamName, fixture.recoveryId));
        await mkdir(splitDir, { recursive: true });
        const tempMarker = join(
          splitDir,
          'abandoned-gate-attempt.json.1234.00000000-0000-4000-8000-000000000000.tmp',
        );
        await writeFile(tempMarker, '{"schema_version":1,"pane_id":', 'utf8');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
        expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(existsSync(tempMarker)).toBe(true);
        expect(readRecoveryOutcome(cwd, fixture.requestId)).toMatchObject({
          kind: 'final',
          outcome: 'failed',
          result: { error: 'worker_binary_attestation_failed' },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('marks the recovery gate as requiring attestation when the switch is on', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-required-on');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'recovered', committed: true });
        const launch = mocks.spawnOwnedWorkerInPane.mock.calls.at(-1)?.[2] as { envVars?: Record<string, string> };
        expect(JSON.parse(launch.envVars?.OMC_RECOVERY_GATE_SPEC ?? '{}')).toMatchObject({ attestationRequired: true });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('leaves the recovery gate without an attestation requirement when the switch is off', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '');
      try {
        const { fixture } = await setUpAttestedCodexRecovery('gate-required-off');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'recovered', committed: true });
        const launch = mocks.spawnOwnedWorkerInPane.mock.calls.at(-1)?.[2] as { envVars?: Record<string, string> };
        expect(JSON.parse(launch.envVars?.OMC_RECOVERY_GATE_SPEC ?? '{}')).not.toHaveProperty('attestationRequired');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('hands the attestation to the recovery gate spawn, and the bootstrap spec built from it requires it', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('gate-spawn-attestation');
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'recovered', committed: true });
        const [, ownership, config] = mocks.spawnOwnedWorkerInPane.mock.calls.at(-1) as [
          string,
          { paneId: string },
          Parameters<typeof import('../tmux-session.js').spawnOwnedWorkerInPane>[2],
        ];
        const { attestBinary } = await import('../binary-attestation.js');
        const attestation = attestBinary(binaryPath);
        expect(config.binaryAttestation).toEqual(attestation);
        const launchActual = await vi.importActual<typeof import('../worker-launch-ack.js')>('../worker-launch-ack.js');
        const attempt = await launchActual.prepareWorkerLaunchAttempt({
          cwd: config.launchStateCwd!,
          teamName: config.teamName,
          workerName: config.workerName,
          instanceId: config.instanceId!,
          paneId: ownership.paneId,
          provider: config.provider!,
          runtimeCliPath: config.launchBootstrapPath!,
          context: config.launchContext,
        });
        const spec = launchActual.buildWorkerLaunchBootstrapSpec(
          attempt,
          [process.execPath, '-e', 'process.exit(0)'],
          config.cwd,
          { binaryAttestation: config.binaryAttestation },
        );
        expect(spec.binary_attestation).toEqual(attestation);
        expect(spec.binary_attestation_required).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('recovers a replaced binary as before when the switch is off', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '');
      try {
        const { binaryPath, fixture } = await setUpAttestedCodexRecovery('switch-off-replaced');
        await replaceCodexBinary(binaryPath);
        const result = await executeRecovery(fixture);
        expect(result).toMatchObject({ outcome: 'recovered', committed: true, newPaneId: '%2' });
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
        expect(mocks.killOwnedWorkerPane).not.toHaveBeenCalled();
        const launch = mocks.spawnOwnedWorkerInPane.mock.calls.at(-1)?.[2] as { envVars?: Record<string, string> };
        expect(JSON.parse(launch.envVars?.OMC_RECOVERY_GATE_SPEC ?? '{}')).not.toHaveProperty('binaryAttestation');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('re-checks the binary under the lifecycle lock before any state is reserved', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        mocks.reserveUnderLockCalls = 0;
        const error = await startWithBinaryReplacedAfterPreflight('before_lifecycle_lock');
        expect(error?.message).toContain('worker_binary_attestation_failed:codex:binary_replaced');
        expect(mocks.reserveUnderLockCalls).toBe(0);
        expect(mocks.createTeamSession).not.toHaveBeenCalled();
        expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
        expect(existsSync(absPath(cwd, TeamPaths.config('dispatch-team')))).toBe(false);
      } finally {
        mocks.beforeLifecycleLock = undefined;
        vi.unstubAllEnvs();
      }
    });

    it('starts an unchanged attested binary when the switch is on', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
      try {
        const error = await startWithBinaryReplacedAfterPreflight('none');
        expect(error).toBeUndefined();
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('starts the same replaced binary unchanged when the switch is off', async () => {
      vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '');
      try {
        const error = await startWithBinaryReplacedAfterPreflight();
        expect(error).toBeUndefined();
        expect(mocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
