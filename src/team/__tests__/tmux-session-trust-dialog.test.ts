// Reproduces D06054: OMC answers Claude Code's folder-trust dialog ("Yes, I trust this folder") on
// the worker's behalf. Expected correct behavior: the worker start stops at the dialog, and no key
// is sent into it. Harness copied from src/team/__tests__/tmux-session.startup.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { WorkerLaunchAttempt } from '../../team/worker-launch-ack.js';
import { currentStrictProcessStartIdentity } from '../../team/team-owner-epoch.js';
import type { TmuxServerIdentity } from '../../team/types.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const fixtureProcessStartIdentity = currentStrictProcessStartIdentity();
const supportsStrictTmuxFixture = fixtureProcessStartIdentity !== null
  && (process.platform === 'darwin' || process.platform === 'linux');
const fixtureTmuxServerIdentity: TmuxServerIdentity | undefined = supportsStrictTmuxFixture
  ? {
      socket_path: '/tmp/omc-tmux-session-startup.sock',
      server_pid: process.pid,
      process_started_at: fixtureProcessStartIdentity!,
    }
  : undefined;

function strictTmuxIdentity(): TmuxServerIdentity {
  if (!fixtureTmuxServerIdentity) throw new Error('strict tmux fixture unsupported on this platform');
  return fixtureTmuxServerIdentity;
}

function guardedShellWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'"'"')*)'/g)].map(match =>
    match[1]!.replace(/'"'"'/g, "'"));
}

const strictTmuxIt = supportsStrictTmuxFixture ? it : it.skip;

const processMocks = vi.hoisted(() => ({
  isProcessIdentityLive: vi.fn(async () => 'live' as 'live' | 'dead' | 'mismatch' | 'unknown'),
}));

function stripTmuxIdentityPrefixes(args: readonly string[]): string[] {
  const socketPath = fixtureTmuxServerIdentity?.socket_path;
  let index = 0;
  while (socketPath && args[index] === '-S' && args[index + 1] === socketPath) {
    index += 2;
  }
  return [...args.slice(index)];
}

vi.mock('../../platform/process-utils.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../platform/process-utils.js')>(),
  isProcessIdentityLive: processMocks.isProcessIdentityLive,
}));

const tmuxState = vi.hoisted(() => ({
  args: [] as string[][],
  captures: [] as Array<string | Error>,
  captureAt: null as (() => string) | null,
  sendTimes: [] as number[],
  paneStatus: '0 cmd\n',
  paneMode: '0\n',
  ownedPaneIds: '%2\n',
  livenessError: null as Error | null,
  captureError: null as Error | null,
  activeAttempt: null as WorkerLaunchAttempt | null,
  // Answers to the guarded `#{pane_pid} #{pane_dead}` query, one per query, the last one repeating; none leaves the pane root unreadable.
  paneRoots: [] as Array<{ pid: number; dead: boolean }>,
  afterEnter: null as ((attempt: WorkerLaunchAttempt) => Promise<void>) | null,
  onKillPane: null as (() => void) | null,
}));

vi.mock('../../cli/tmux-utils.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: vi.fn(async (args: string[]) => {
      tmuxState.args.push(args);
      const commandIndex = args[0] === '-S' ? 2 : 0;
      const command = args[commandIndex];
      if (command === 'kill-pane') tmuxState.paneStatus = '1 cmd\n';
      if (command === 'list-panes') return { stdout: tmuxState.ownedPaneIds, stderr: '' };
      if (command === 'capture-pane') {
        if (commandIndex === 2) tmuxState.args.push(args.slice(commandIndex));
        if (tmuxState.captureError) throw tmuxState.captureError;
        if (tmuxState.captureAt) return { stdout: tmuxState.captureAt(), stderr: '' };
        const next = tmuxState.captures.length > 1 ? tmuxState.captures.shift() : tmuxState.captures[0];
        if (next instanceof Error) throw next;
        return { stdout: next ?? '', stderr: '' };
      }
      if (args[0] === 'send-keys' && args.includes('-l')) {
        const command = String(args.at(-1) ?? '');
        const descriptorMatch = command.match(/OMC_WORKER_LAUNCH_SPEC_FILE='([^']+)'/);
        if (descriptorMatch) {
          // Supervised launches (issue #3655) deliver the attempt-owned
          // descriptor by path; the runtime CLI reads it from disk.
          const spec = JSON.parse(await readFile(descriptorMatch[1], 'utf8'));
          tmuxState.activeAttempt = {
            schema_version: spec.schema_version,
            attempt_id: spec.attempt_id,
            nonce: spec.nonce,
            instance_id: spec.instance_id,
            team_name: spec.team_name,
            worker_name: spec.worker_name,
            pane_id: spec.pane_id,
            provider: spec.provider,
            created_at: spec.created_at,
            currentPath: spec.current_path,
            expectedPath: spec.expected_path,
            ackPath: spec.ack_path,
            decisionPath: spec.decision_path,
            startedPath: spec.started_path,
            transportOwnerPath: spec.transport_owner_path,
            bootstrapDescriptorPath: spec.bootstrap_descriptor_path,
            wrapperPath: spec.wrapper_path,
            transportCleanupCompletePath: spec.transport_cleanup_complete_path,
            runtimeCliPath: '/runtime-cli.js',
            context: spec.context,
          };
        } else {
          const encoded = command.match(/OMC_WORKER_LAUNCH_SPEC_B64(?:=|=")'?([A-Za-z0-9+/=]+)/)?.[1];
          const raw = command.match(/OMC_WORKER_LAUNCH_SPEC='([^']+)'/)?.[1];
          if (encoded || raw) {
            const spec = JSON.parse(encoded ? Buffer.from(encoded, 'base64').toString('utf8') : raw!);
            tmuxState.activeAttempt = {
              schema_version: spec.schema_version,
              attempt_id: spec.attempt_id,
              nonce: spec.nonce,
              instance_id: spec.instance_id,
              team_name: spec.team_name,
              worker_name: spec.worker_name,
              pane_id: spec.pane_id,
              provider: spec.provider,
              created_at: spec.created_at,
              currentPath: spec.current_path,
              expectedPath: spec.expected_path,
              ackPath: spec.ack_path,
              decisionPath: spec.decision_path,
              startedPath: spec.started_path,
              transportOwnerPath: spec.transport_owner_path,
              bootstrapDescriptorPath: spec.bootstrap_descriptor_path,
              wrapperPath: spec.wrapper_path,
              transportCleanupCompletePath: spec.transport_cleanup_complete_path,
              runtimeCliPath: '/runtime-cli.js',
              context: spec.context,
            };
          }
        }
      }
      if (args[0] === 'send-keys' && args.at(-1) === 'Enter' && tmuxState.activeAttempt) {
        const attempt = tmuxState.activeAttempt;
        await writeFile(attempt.ackPath, JSON.stringify({
          schema_version: attempt.schema_version,
          attempt_id: attempt.attempt_id,
          nonce: attempt.nonce,
          instance_id: attempt.instance_id,
          team_name: attempt.team_name,
          worker_name: attempt.worker_name,
          pane_id: attempt.pane_id,
          provider: attempt.provider,
          created_at: attempt.created_at,
          kind: 'worker_launch_ack',
          written_at: new Date().toISOString(),
        }), 'utf8');
        await writeFile(attempt.startedPath, JSON.stringify({
          schema_version: attempt.schema_version,
          attempt_id: attempt.attempt_id,
          nonce: attempt.nonce,
          instance_id: attempt.instance_id,
          team_name: attempt.team_name,
          worker_name: attempt.worker_name,
          pane_id: attempt.pane_id,
          provider: attempt.provider,
          created_at: attempt.created_at,
          kind: 'worker_launch_provider_started',
          pid: process.pid,
          process_start_identity: 'test:provider-start',
          written_at: new Date().toISOString(),
        }), 'utf8');
        tmuxState.activeAttempt = null;
      }
      return { stdout: '', stderr: '' };
    }),
    tmuxCmdAsync: vi.fn(async (args: string[]) => {
      tmuxState.args.push(args);
      const commandIndex = args[0] === '-S' ? 2 : 0;
      const command = args[commandIndex];
      if (command === 'display-message' && args.includes('#{pid}')) {
        return { stdout: `${process.pid}\n`, stderr: '' };
      }
      if (args.includes('#{pane_dead}')) {
        if (tmuxState.livenessError) throw tmuxState.livenessError;
        return { stdout: tmuxState.paneStatus.startsWith('1') ? '1\n' : '0\n', stderr: '' };
      }
      if (args.includes('#{pane_dead} #{pane_current_command}')) {
        if (tmuxState.livenessError) throw tmuxState.livenessError;
        return { stdout: tmuxState.paneStatus, stderr: '' };
      }
      if (args.includes('#{pane_in_mode}')) return { stdout: tmuxState.paneMode, stderr: '' };
      if (command === 'if-shell') {
        const success = args[commandIndex + 2] ?? '';
        const words = guardedShellWords(success);
        const nativeCommand = words[0];
        const syntheticArgs = words.slice(0, words.indexOf('display-message'));
        if (nativeCommand === 'send-keys') {
          tmuxState.args.push(syntheticArgs);
          tmuxState.sendTimes.push(Date.now());
          if (syntheticArgs.includes('-l')) {
            const commandText = syntheticArgs[syntheticArgs.indexOf('-l') + 1] ?? '';
            const descriptorMatch = commandText.match(/OMC_WORKER_LAUNCH_SPEC_FILE='([^']+)'/);
            if (descriptorMatch) {
              const spec = JSON.parse(await readFile(descriptorMatch[1], 'utf8'));
              tmuxState.activeAttempt = {
                schema_version: spec.schema_version,
                attempt_id: spec.attempt_id,
                nonce: spec.nonce,
                instance_id: spec.instance_id,
                team_name: spec.team_name,
                worker_name: spec.worker_name,
                pane_id: spec.pane_id,
                provider: spec.provider,
                created_at: spec.created_at,
                currentPath: spec.current_path,
                expectedPath: spec.expected_path,
                ackPath: spec.ack_path,
                decisionPath: spec.decision_path,
                startedPath: spec.started_path,
                transportOwnerPath: spec.transport_owner_path,
                bootstrapDescriptorPath: spec.bootstrap_descriptor_path,
                wrapperPath: spec.wrapper_path,
                transportCleanupCompletePath: spec.transport_cleanup_complete_path,
                runtimeCliPath: '/runtime-cli.js',
                context: spec.context,
              };
            }
          }
          if (syntheticArgs.at(-1) === 'Enter' && tmuxState.activeAttempt) {
            const attempt = tmuxState.activeAttempt;
            await writeFile(attempt.ackPath, JSON.stringify({
              schema_version: attempt.schema_version,
              attempt_id: attempt.attempt_id,
              nonce: attempt.nonce,
              instance_id: attempt.instance_id,
              team_name: attempt.team_name,
              worker_name: attempt.worker_name,
              pane_id: attempt.pane_id,
              provider: attempt.provider,
              created_at: attempt.created_at,
              kind: 'worker_launch_ack',
              written_at: new Date().toISOString(),
            }), 'utf8');
            await writeFile(attempt.startedPath, JSON.stringify({
              schema_version: attempt.schema_version,
              attempt_id: attempt.attempt_id,
              nonce: attempt.nonce,
              instance_id: attempt.instance_id,
              team_name: attempt.team_name,
              worker_name: attempt.worker_name,
              pane_id: attempt.pane_id,
              provider: attempt.provider,
              created_at: attempt.created_at,
              kind: 'worker_launch_provider_started',
              pid: process.pid,
              process_start_identity: fixtureProcessStartIdentity,
              written_at: new Date().toISOString(),
            }), 'utf8');
            await tmuxState.afterEnter?.(attempt);
            tmuxState.activeAttempt = null;
          }
        }
        const marker = success.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
        if (words.includes('#{pane_pid} #{pane_dead}')) {
          const root = tmuxState.paneRoots.length > 1 ? tmuxState.paneRoots.shift() : tmuxState.paneRoots[0];
          if (root) return { stdout: `${root.pid} ${root.dead ? 1 : 0}\n${marker}\n`, stderr: '' };
        }
        if (nativeCommand === 'kill-pane' && tmuxState.onKillPane) {
          tmuxState.paneStatus = '1 cmd\n';
          tmuxState.onKillPane();
        }
        return { stdout: marker ? `${marker}\n` : '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }),
  };
});

import {
  waitForStartupPaneReady,
  type StartupPaneContext,
  type WorkerPaneOwnership,
} from '../../team/tmux-session.js';
import {
  awaitWorkerLaunchAcknowledgement,
  prepareWorkerLaunchAttempt,
} from '../../team/worker-launch-ack.js';

let cwd = '';
let originalPlatform: PropertyDescriptor | undefined;
let fixtureEnvCaptured = false;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalStateDir: string | undefined;

function isolateFixtureRoot(root: string): void {
  if (!fixtureEnvCaptured) {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalStateDir = process.env.OMC_STATE_DIR;
    fixtureEnvCaptured = true;
  }
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
}

async function createFixture(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  isolateFixtureRoot(root);
  return root;
}

function restoreFixtureEnv(): void {
  if (!fixtureEnvCaptured) return;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = originalStateDir;
  fixtureEnvCaptured = false;
  originalHome = undefined;
  originalUserProfile = undefined;
  originalStateDir = undefined;
}

beforeEach(() => {
  tmuxState.args = [];
  tmuxState.captures = [];
  tmuxState.captureAt = null;
  tmuxState.sendTimes = [];
  tmuxState.paneStatus = '0 cmd\n';
  tmuxState.paneMode = '0\n';
  tmuxState.ownedPaneIds = '%2\n';
  tmuxState.livenessError = null;
  tmuxState.captureError = null;
  tmuxState.activeAttempt = null;
  tmuxState.paneRoots = [];
  tmuxState.afterEnter = null;
  tmuxState.onKillPane = null;
  originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  processMocks.isProcessIdentityLive.mockResolvedValue('live');
});

afterEach(async () => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  delete process.env.MSYSTEM;
  delete process.env.MINGW_PREFIX;
  delete process.env.COMSPEC;
  delete process.env.TMUX;
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
  delete process.env.OMC_TEAM_START_ACK_TIMEOUT_MS;
  restoreFixtureEnv();
  if (cwd) await rm(cwd, { recursive: true, force: true });
  cwd = '';
});

function ownership(paneId = '%2'): WorkerPaneOwnership {
  return {
    provider: 'tmux',
    providerTarget: 'startup:0',
    paneId,
    splitTarget: '%1',
    leaderPaneId: '%1',
    reservedPaneIds: [],
    source: 'split',
    ...(fixtureTmuxServerIdentity ? { tmuxServerIdentity: fixtureTmuxServerIdentity } : {}),
  };
}

async function acceptedContext(provider: StartupPaneContext['provider']): Promise<StartupPaneContext> {
  cwd = await createFixture('startup-context-');
  const attempt = await prepareWorkerLaunchAttempt({
    cwd,
    teamName: 'startup-team',
    workerName: 'worker-1',
    instanceId: randomUUID(),
    paneId: '%2',
    provider,
    runtimeCliPath: '/runtime-cli.cjs',
  });
  await writeFile(attempt.ackPath, JSON.stringify({
    schema_version: attempt.schema_version,
    attempt_id: attempt.attempt_id,
    nonce: attempt.nonce,
    instance_id: attempt.instance_id,
    team_name: attempt.team_name,
    worker_name: attempt.worker_name,
    pane_id: attempt.pane_id,
    provider: attempt.provider,
    created_at: attempt.created_at,
    kind: 'worker_launch_ack',
    written_at: new Date().toISOString(),
  }), 'utf8');
  await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 100, pollIntervalMs: 5 });
  return { ownership: ownership(), attempt, provider };
}

describe('reprobrakteam D06054: Claude folder-trust dialog is the user’s decision', () => {
  strictTmuxIt('does not press Down or Enter in Claude Code’s “Yes, I trust this folder” dialog', async () => {
    const context = await acceptedContext('claude');
    const question = 'Quick safety check: Is this a project you created or one you trust?';
    tmuxState.captures = [`${question}\n❯ No, exit\n  Yes, I trust this folder\n`];

    const result = await waitForStartupPaneReady(context, {
      timeoutMs: 3_000,
      pollIntervalMs: 1,
      attemptAlreadyFenced: true,
    });

    expect(result.ok).toBe(false);
    const keysSent = tmuxState.args
      .filter(args => args[0] === 'send-keys' && !args.includes('-l'))
      .map(args => args.at(-1));
    expect(keysSent).toEqual([]);
  });
});
