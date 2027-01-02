import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, realpathSync } from 'node:fs';
import { access, chmod, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { recordWorkerConversation } from '../../../scripts/lib/worker-conversation.mjs';
import { executeTeamApiOperation } from '../api-interop.js';
import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import { readTeamConfig } from '../monitor.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import { currentProcessStartIdentity, observeProcessIdentity } from '../team-owner-epoch.js';
import { readWakeReport } from '../team-wake.js';
import { observeTmuxServerIdentity, privateTmuxSocketDirectory } from '../tmux-session.js';
import { findPendingRecovery } from '../runtime-owner-client.js';
import { taskRecoveryClaimTokenHash } from '../task-recovery-checkpoint.js';
import { takeoverTeam, type TakeoverTeamResult } from '../team-takeover.js';
import type { TeamConfig, TeamTaskV2, WorkerInfo } from '../types.js';
import { loadWorkerLaunchAttempt, type WorkerLaunchAttempt } from '../worker-launch-ack.js';
import { isTmuxAvailable, tmuxCmdAsync } from '../../cli/tmux-utils.js';
import { isProcessAlive } from '../../platform/process-utils.js';

const SMOKE_REQUESTED = process.env.OMC_TEAM_TMUX_SMOKE === '1';
const SMOKE_ENABLED = SMOKE_REQUESTED
  && process.platform !== 'win32'
  && isTmuxAvailable();
// A run that asks for the smoke fails here, rather than passing with every case skipped, when tmux is missing.
if (SMOKE_REQUESTED && !SMOKE_ENABLED) {
  throw new Error('OMC_TEAM_TMUX_SMOKE=1 needs a non-Windows host with tmux; the team restart e2e test would otherwise be skipped');
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FAKE_PROVIDER = join(REPO_ROOT, 'src', 'team', '__tests__', 'fixtures', 'fake-team-provider.mjs');
const OMC_CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER_URL = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
// A cache of its own: the tmux smoke file builds into another one, and two builds must not share a directory.
const RESTART_CACHE = join(REPO_ROOT, 'node_modules', '.cache', 'omc-team-restart-e2e');
const WORKER_ONE = 'worker-1';
const WORKER_TWO = 'worker-2';
const START_TIMEOUT_MS = 180_000;
const KILL_TIMEOUT_MS = 60_000;
// A reboot takes longer than the 30 s stale-lock age, so the locks the killed processes left are aged past it before the restart.
const REBOOT_LOCK_AGE_MS = 60_000;
const WAKE_BUDGET_MS = 420_000;
const BUILD_TIMEOUT_MS = 300_000;
// Above the longest chain of waits one test can make: START 180 s, KILL 60 s, two wakes of 420 s and a second KILL 60 s (1140 s).
const TEST_TIMEOUT_MS = 1_200_000;
const execFileAsync = promisify(execFile);

type TraceEntry = {
  step: string;
  pid: number;
  process_started_at: string | null;
  worker?: string;
  args?: string[];
  failed_step?: string;
  message?: string;
};

interface OmcRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

// One start of a provider, as the trace of the fake provider names it.
interface Launch {
  worker: string;
  pid: number;
  processStartedAt: string;
  args: string[];
}

// The launch program that started a provider's wrapper, and the process group the wrapper leads.
interface LaunchChain {
  starterPid: number;
  group: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function writeExecutable(path: string, lines: string[]): Promise<void> {
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
  await chmod(path, 0o755);
}

async function waitFor<T>(
  label: string,
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
  diagnostics: () => Promise<string> = async () => '',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}; last=${JSON.stringify(value)}\n${await diagnostics()}`);
    }
    await sleep(100);
    value = await read();
  }
  return value;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

async function writeJson(path: string, value: Record<string, unknown>): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

// SIGKILL goes to a pid only from the caller, and only where the caller has shown that pid is its own process.
function killProcess(pid: number, group = false): void {
  try {
    process.kill(group ? -pid : pid, 'SIGKILL');
  } catch {
    // Exited concurrently.
  }
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolveExit => child.once('exit', () => resolveExit()));
}

// Whether the live process of the pid carries the plain start identity that a record holds. The owner epoch, the sleep owner and the wake
// report write that form, which observeProcessIdentity does not read; observeProcessIdentity reads only the strict form.
function runsWithRecordedIdentity(record: { pid: number; process_started_at: string }): boolean {
  return currentProcessStartIdentity(record.pid) === record.process_started_at;
}

// One field of a live process as ps reports it; the caller uses the pid only after it has shown the pid is its own process.
async function psField(pid: number, field: 'ppid' | 'pgid' | 'args'): Promise<string> {
  const { stdout } = await execFileAsync('ps', ['-ww', '-o', `${field}=`, '-p', String(pid)]);
  return stdout.trim();
}

// Processes whose command line holds one of the markers. Every marker is unique to one run of this test.
async function processesMentioning(markers: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync('ps', ['-A', '-ww', '-o', 'pid=,args=']);
  return stdout
    .split('\n')
    .filter(line => markers.some(marker => line.includes(marker)))
    .map(line => line.trim());
}

function socketRefusesConnections(socketPath: string): Promise<boolean> {
  return new Promise(resolveProbe => {
    const socket = createConnection(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolveProbe(false);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      resolveProbe(error.code === 'ECONNREFUSED' || error.code === 'ENOENT');
    });
  });
}

describe.skipIf(!SMOKE_ENABLED)('team restart e2e: fake claude workers through a host reboot', () => {
  beforeAll(async () => {
    // Mirror the checkout minus bridge/ so the real build script emits a private bundle that still resolves the repo's native addon.
    await mkdir(RESTART_CACHE, { recursive: true });
    for (const entry of await readdir(REPO_ROOT)) {
      if (['bridge', 'node_modules', '.git'].includes(entry)) continue;
      if (entry === 'skills') {
        // The guard runtime requires the principles file to resolve inside its package.
        const skills = join(RESTART_CACHE, entry);
        await rm(skills, { recursive: true, force: true });
        await mkdir(join(skills, 'principles'), { recursive: true });
        await link(join(REPO_ROOT, entry, 'principles', 'SKILL.md'), join(skills, 'principles', 'SKILL.md'));
        continue;
      }
      await rm(join(RESTART_CACHE, entry), { force: true });
      await symlink(join(REPO_ROOT, entry), join(RESTART_CACHE, entry));
    }
    execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-runtime-cli.mjs')], {
      cwd: RESTART_CACHE,
      stdio: 'pipe',
    });
  }, BUILD_TIMEOUT_MS);

  let fixtureRoot = '';
  let runRoot = '';
  let runtimeCliPath = '';
  let cwd = '';
  let binDir = '';
  let tracePath = '';
  let ownerLog = '';
  let teamName = '';
  let owner: ChildProcess | null = null;
  let foreign: ChildProcess | null = null;
  // The recover-worker command of the test that runs one, so a failure report can name its output.
  let recoverWorker: ReturnType<typeof runOmc> | null = null;
  // Every tmux socket the team has had, so cleanup can end each server.
  const sockets = new Set<string>();
  // Sockets that exist before the test. createTeamSession names its socket o-<leader pid>-..., and the leader here is the owner process, so the
  // sockets of this test are the ones that appeared since the test began.
  let socketsBefore = new Set<string>();
  async function privateSocketPaths(): Promise<string[]> {
    const directory = privateTmuxSocketDirectory();
    const names = await readdir(directory).catch(() => [] as string[]);
    return names.filter(name => name.startsWith('o-') && name.endsWith('.sock')).map(name => join(directory, name));
  }
  async function newPrivateSockets(): Promise<string[]> {
    return (await privateSocketPaths()).filter(path => !socketsBefore.has(path));
  }
  // The conversation session each worker reopens, kept across both restarts.
  const sessions = new Map<string, string>();
  // The claim tokens this test has seen. Every diagnostic output is scrubbed of them.
  const claimTokens = new Set<string>();
  const omcChildren: ChildProcess[] = [];
  // Wake runs are detached from their command; each one is ended at cleanup only while its recorded identity still matches.
  const wakeRuns: Array<{ pid: number; process_started_at: string }> = [];
  const savedEnv = new Map<string, string | undefined>();

  async function readTrace(): Promise<TraceEntry[]> {
    const raw = await readFile(tracePath, 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as TraceEntry);
  }

  async function traceDiagnostics(): Promise<string> {
    return `fake provider trace:\n${await readFile(tracePath, 'utf8').catch(() => '<none>')}`;
  }

  // Removes the claim tokens of this test, and any JSON field whose name holds "token", from a diagnostic output.
  function scrubTokens(text: string): string {
    let scrubbed = text.replace(/("[^"\n]*token[^"\n]*"\s*:\s*)"[^"\n]*"/gi, '$1"[redacted]"');
    for (const token of claimTokens) scrubbed = scrubbed.split(token).join('[redacted]');
    return scrubbed;
  }

  // A part that cannot be read is named with its error; the other parts are still read and printed.
  async function section(title: string, read: () => Promise<string>): Promise<string> {
    const body = await Promise.resolve().then(read).catch((error: unknown) => `<unavailable: ${errorText(error)}>`);
    return `== ${title} ==\n${body}`;
  }

  // The task as the runtime holds it. Every read collects its claim token for scrubbing, never printed, so a token that a later claim replaces stays scrubbed.
  async function rawTask(taskId: string): Promise<TeamTaskV2 | null> {
    const envelope = await executeTeamApiOperation('read-task', { team_name: teamName, task_id: taskId }, cwd);
    if (!envelope.ok) return null;
    const task = envelope.data.task as TeamTaskV2;
    if (task.claim?.token) claimTokens.add(task.claim.token);
    return task;
  }

  async function taskSummary(taskId: string): Promise<string> {
    const task = await rawTask(taskId);
    if (task === null) return '<task not found>';
    return JSON.stringify({
      status: task.status,
      version: task.version,
      owner: task.owner,
      claim: task.claim ? { owner: task.claim.owner, leased_until: task.claim.leased_until, launch_attempt_id: task.claim.launch_attempt_id } : null,
      last_claim_launch_attempt_id: task.last_claim_launch_attempt_id ?? null,
      recovery_adoption: task.recovery_adoption ?? null,
    }, null, 2);
  }

  // The checkpoints of a task under each claim it has had: file names and sequence numbers, never their content.
  async function checkpointsOfTask(taskId: string): Promise<string> {
    const token = (await rawTask(taskId))?.claim?.token;
    if (token === undefined) return '<the task has no claim>';
    const stem = dirname(absPath(cwd, TeamPaths.checkpoints(teamName, taskId, taskRecoveryClaimTokenHash(token))));
    const claimDirs = (await readdir(stem).catch(() => [] as string[])).sort();
    const lines: string[] = [];
    for (const [index, claimDir] of claimDirs.entries()) {
      for (const file of (await readdir(join(stem, claimDir))).sort()) {
        const value = JSON.parse(await readFile(join(stem, claimDir, file), 'utf8')) as { sequence?: unknown };
        lines.push(`claim ${index + 1}: ${file} sequence ${String(value.sequence)}`);
      }
    }
    return lines.length > 0 ? lines.join('\n') : '<no checkpoints>';
  }

  // The last 40 lines of a worker's pane, read from the team's tmux server.
  async function paneTail(worker: WorkerInfo, socketPath: string | undefined): Promise<string> {
    if (!socketPath || !worker.pane_id) return '<no pane>';
    const captured = await tmuxCmdAsync(['-S', socketPath, 'capture-pane', '-p', '-t', worker.pane_id, '-S', '-40'], { timeout: 2_000, stripTmux: true });
    return captured.stdout.split('\n').slice(-40).join('\n');
  }

  // Everything a failed case needs to explain itself. Each part is read on its own, so this never throws.
  async function diagnostics(): Promise<string> {
    try {
      for (const taskId of ['1', '2']) await rawTask(taskId).catch(() => null);
      const config = await requireConfig().catch(() => null);
      const recovery = config?.active_recovery ?? config?.last_recovery;
      const parts: string[] = [
        await section('fake provider trace', () => readFile(tracePath, 'utf8')),
        await section('runtime-cli stderr, last 40 lines', async () => (await readFile(ownerLog, 'utf8')).split('\n').slice(-40).join('\n')),
        await section('active_recovery and last_recovery', async () => config === null ? '<no team config>' : JSON.stringify({
          active_recovery: config.active_recovery ?? null,
          last_recovery: config.last_recovery ?? null,
        }, null, 2)),
        await section('recovery result of the request', async () => recovery ? JSON.stringify(await recoveryOutcomeOf(recovery.request_id), null, 2) : '<no recovery>'),
        await section('recovery conversation decision', async () => recovery ? readFile(absPath(cwd, TeamPaths.recoveryConversation(teamName, recovery.recovery_id)), 'utf8') : '<no recovery>'),
        await section('task 1', () => taskSummary('1')),
        await section('checkpoints of task 1', () => checkpointsOfTask('1')),
        await section('wake report', async () => JSON.stringify(readWakeReport(cwd, teamName), null, 2)),
      ];
      for (const worker of config?.workers ?? []) {
        parts.push(await section(`status.json of ${worker.name}`, () => readFile(absPath(cwd, TeamPaths.workerStatus(teamName, worker.name)), 'utf8')));
      }
      for (const worker of config?.workers ?? []) {
        parts.push(await section(`last 40 lines of the pane of ${worker.name}`, () => paneTail(worker, config?.tmux_server_identity?.socket_path)));
      }
      const recovering = recoverWorker;
      if (recovering) {
        parts.push(await section('recover-worker output so far', async () => `stdout:\n${recovering.output.stdout}\nstderr:\n${recovering.output.stderr}`));
      }
      return scrubTokens(parts.join('\n\n'));
    } catch (error) {
      return scrubTokens(`diagnostics could not be collected: ${errorText(error)}`);
    }
  }

  // Every provider start of this test names its worker in the trace, and only the fake start step names it.
  async function launchesOf(worker: string): Promise<Launch[]> {
    return (await readTrace())
      .filter(entry => entry.step === 'argv' && entry.worker?.endsWith(`/${worker}`) === true)
      .map(entry => {
        if (entry.process_started_at === null) throw new Error(`provider pid ${entry.pid} has no start identity`);
        return { worker, pid: entry.pid, processStartedAt: entry.process_started_at, args: entry.args ?? [] };
      });
  }

  async function currentLaunchOf(worker: string): Promise<Launch> {
    const launches = await launchesOf(worker);
    const last = launches.at(-1);
    if (!last) throw new Error(`no start of ${worker} is in the trace`);
    return last;
  }

  async function stepsOfPid(pid: number): Promise<string[]> {
    return (await readTrace()).filter(entry => entry.pid === pid).map(entry => entry.step);
  }

  // The step is taken by the worker's current start. It is waited for, since a step can come after the wake that started the start has returned.
  async function expectStepOfWorker(worker: string, step: string): Promise<void> {
    const pid = (await currentLaunchOf(worker)).pid;
    await waitFor(`${worker} to take step ${step}`, () => stepsOfPid(pid), steps => steps.includes(step), START_TIMEOUT_MS, traceDiagnostics);
  }

  // A start that has no task in progress after a restart gets no startup trigger, so it waits at its trigger and reads no inbox. It must not
  // reach read-inbox, and its inbox must hold no recovery continuation.
  async function expectIdleStartOfWorker(worker: string): Promise<void> {
    const pid = (await currentLaunchOf(worker)).pid;
    await waitFor(`${worker} to wait for its startup trigger`, () => stepsOfPid(pid), steps => steps.includes('await-startup-trigger'), START_TIMEOUT_MS, traceDiagnostics);
    expect(await stepsOfPid(pid), await traceDiagnostics()).not.toContain('read-inbox');
    expect(await readFile(absPath(cwd, TeamPaths.inbox(teamName, worker)), 'utf8'), `${worker} inbox`).not.toContain('## Recovery Continuation');
  }

  async function requireConfig(): Promise<TeamConfig> {
    const config = await readTeamConfig(teamName, cwd);
    if (!config) throw new Error(`team ${teamName} has no config`);
    return config;
  }

  async function taskOf(taskId: string): Promise<{ status?: string; owner?: string } | null> {
    const envelope = await executeTeamApiOperation('read-task', { team_name: teamName, task_id: taskId }, cwd);
    return envelope.ok ? (envelope.data.task as { status?: string; owner?: string }) : null;
  }

  // The launch record of the worker's current start: its provider pid, process group and boot id.
  async function attemptOf(config: TeamConfig, worker: WorkerInfo): Promise<WorkerLaunchAttempt> {
    if (!config.instance_id || !worker.pane_id || !worker.launch_attempt_id || !worker.worker_cli) {
      throw new Error(`${worker.name} has no launch to check`);
    }
    const attempt = await loadWorkerLaunchAttempt({
      cwd,
      teamName,
      workerName: worker.name,
      instanceId: config.instance_id,
      paneId: worker.pane_id,
      provider: worker.worker_cli,
      attemptId: worker.launch_attempt_id,
      runtimeCliPath,
    });
    if (!attempt) throw new Error(`launch record of ${worker.name} is not readable`);
    return attempt;
  }

  // The hook writes this record at SessionStart of every start; the fake has no hook, so the test writes it for the current start.
  async function recordConversations(): Promise<void> {
    const config = await requireConfig();
    for (const worker of config.workers) {
      if (!worker.launch_attempt_id) throw new Error(`${worker.name} has no launch attempt`);
      const launch = await currentLaunchOf(worker.name);
      const sessionId = sessions.get(worker.name) ?? randomUUID();
      sessions.set(worker.name, sessionId);
      const transcript = join(fixtureRoot, `${sessionId}.jsonl`);
      await writeFile(transcript, '', { flag: 'a' });
      const recorded = recordWorkerConversation({
        data: { session_id: sessionId, transcript_path: transcript, cwd: worker.working_dir ?? cwd },
        env: {
          OMC_TEAM_WORKER: `${teamName}/${worker.name}`,
          OMC_TEAM_STATE_ROOT: teamStateRoot(cwd, teamName),
          OMC_WORKER_LAUNCH_ATTEMPT_ID: worker.launch_attempt_id,
        },
        hostPid: launch.pid,
      });
      expect(recorded, `conversation of ${worker.name} was not recorded`).toBe(true);
    }
  }

  // The chain from a provider the test started up to the launch program that started it. The provider is a child of the launch wrapper
  // (`/bin/sh launch.sh`), whose pid the start record names. A recovered start has a longer chain, with a recovery gate and a second wrapper
  // in between, so the walk goes up to the recorded pid. Each link is named by its command line, and the provider's start identity is checked
  // first. The provider must be in the process group its start record names.
  async function launchChainOf(launch: Launch, started: Record<string, unknown>): Promise<LaunchChain> {
    if (observeProcessIdentity({ pid: launch.pid, process_started_at: launch.processStartedAt }) !== 'matching') {
      throw new Error(`provider pid ${launch.pid} is not the process this test started`);
    }
    let pid = Number(await psField(launch.pid, 'ppid'));
    for (let hops = 0; pid !== started.pid; hops += 1) {
      if (hops >= 6) throw new Error(`the chain of provider ${launch.pid} does not reach the pid its start record names`);
      expect(await psField(pid, 'args'), `ancestor ${pid} of provider ${launch.pid} is not part of its launch`).toMatch(/launch\.sh |runtime-cli\.cjs /);
      pid = Number(await psField(pid, 'ppid'));
    }
    expect(await psField(pid, 'args'), `the launch wrapper ${pid} is not a launch.sh`).toMatch(/launch\.sh /);
    const starterPid = Number(await psField(pid, 'ppid'));
    expect(await psField(starterPid, 'args'), `the parent of the launch wrapper ${pid} is not the worker launch`).toMatch(/runtime-cli\.cjs .*--worker-launch/);
    const group = started.process_group_id;
    expect(typeof group === 'number' && group > 1, `the start record of provider ${launch.pid} names no group of its own`).toBe(true);
    expect(Number(await psField(launch.pid, 'pgid')), `provider ${launch.pid} is not in the group its start record names`).toBe(group);
    return { starterPid, group: group as number };
  }

  // The host reboot, as a test can play it. It kills the owner, then the launch program of each worker, then each worker's process group,
  // then the tmux server, and it kills each one only while the test has shown that it is its own process. It then checks that no launch
  // wrote a terminal record, because nothing of the killed launches ran to its end.
  async function killHost(options: { substituteForeignPid: boolean }): Promise<string[]> {
    const config = await requireConfig();
    const launched: Array<{ worker: WorkerInfo; launch: Launch; attempt: WorkerLaunchAttempt; started: Record<string, unknown>; chain: LaunchChain }> = [];
    for (const worker of config.workers) {
      const launch = await currentLaunchOf(worker.name);
      const attempt = await attemptOf(config, worker);
      const started = await readJson(attempt.startedPath);
      launched.push({ worker, launch, attempt, started, chain: await launchChainOf(launch, started) });
    }

    // The owner goes first: with it gone, nothing answers the helpers' deaths or starts a new launch.
    if (owner && owner.pid !== undefined && owner.exitCode === null && owner.signalCode === null) {
      killProcess(owner.pid, true);
      await exited(owner);
    }
    // A recorded owner that is not this test's own process is signalled by its pid alone, and only while its identity matches.
    const recordedOwner = config.runtime_owner_epoch;
    if (recordedOwner && recordedOwner.pid !== process.pid && runsWithRecordedIdentity(recordedOwner)) {
      killProcess(recordedOwner.pid);
      await waitFor(`recorded owner ${recordedOwner.pid} to exit`, () => isProcessAlive(recordedOwner.pid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
    }

    // Each worker's launch program goes first, then its process group, which holds the wrapper and the provider.
    for (const { worker, launch, started, chain } of launched) {
      expect(await launchChainOf(launch, started), `${worker.name} launch chain changed before its kill`).toEqual(chain);
      killProcess(chain.starterPid);
    }
    for (const { worker, launch, chain } of launched) {
      expect(observeProcessIdentity({ pid: launch.pid, process_started_at: launch.processStartedAt }), `${worker.name} provider identity before its group kill`).toBe('matching');
      expect(Number(await psField(launch.pid, 'pgid')), `${worker.name} provider left its group`).toBe(chain.group);
      killProcess(chain.group, true);
    }

    const identity = config.tmux_server_identity;
    if (identity) {
      sockets.add(identity.socket_path);
      if (await observeTmuxServerIdentity(identity) === 'matching') killProcess(identity.server_pid);
    }

    for (const { worker, launch, chain } of launched) {
      await waitFor(`provider ${launch.pid} to exit`, () => isProcessAlive(launch.pid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
      await waitFor(`launch program ${chain.starterPid} of ${worker.name} to exit`, () => isProcessAlive(chain.starterPid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
    }
    for (const { worker, attempt } of launched) {
      expect(await exists(`${attempt.startedPath}.terminal`), `${worker.name} wrote a terminal record`).toBe(false);
      expect(await exists(`${attempt.startedPath}.termination-complete`), `${worker.name} wrote a termination record`).toBe(false);
    }

    // The record of one worker names a live foreign process with the same pid. The start identity stays the provider's, so
    // the restart must take that pid for a different process and leave it alone.
    if (options.substituteForeignPid) {
      foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      const substitute = launched.find(entry => entry.worker.name === WORKER_TWO);
      if (!substitute || foreign.pid === undefined) throw new Error('no worker to take a foreign pid');
      await writeJson(substitute.attempt.startedPath, { ...substitute.started, pid: foreign.pid });
      expect(isProcessAlive(foreign.pid), 'the foreign process did not start').toBe(true);
    }

    return launched.map(entry => entry.attempt.startedPath);
  }

  // The boot of the host changes: the team, its manifest and the start record of every launch name another boot id.
  async function moveToOtherBoot(startedPaths: string[]): Promise<void> {
    const bootId = randomUUID();
    for (const path of [absPath(cwd, TeamPaths.config(teamName)), absPath(cwd, TeamPaths.manifest(teamName))]) {
      const file = await readJson(path);
      const hostBoot = file.host_boot as Record<string, unknown> | undefined;
      expect(hostBoot, `${path} has no host_boot`).toBeDefined();
      await writeJson(path, { ...file, host_boot: { ...hostBoot, boot_id: bootId } });
    }
    for (const path of startedPaths) {
      const started = await readJson(path);
      expect(typeof started.boot_id, `${path} has no boot id to change`).toBe('string');
      await writeJson(path, { ...started, boot_id: bootId });
    }
    await ageTeamLocks();
  }

  // Sets the mtime of every lock under the team's state back by REBOOT_LOCK_AGE_MS. A lock whose owner is still alive stays held, since the
  // stale check also asks whether its owner is dead; a lock whose owner was killed is then reclaimed at once, as after a real reboot.
  async function ageTeamLocks(): Promise<void> {
    const root = teamStateRoot(cwd, teamName);
    const past = new Date(Date.now() - REBOOT_LOCK_AGE_MS);
    for (const entry of await readdir(root, { recursive: true })) {
      if (!entry.endsWith('.lock')) continue;
      await utimes(join(root, entry), past, past);
    }
  }

  // `omc team wake` starts its work in a detached process and waits up to 100 seconds; a wake that is still going is waited for again.
  async function wakeUntilSettled(args: string[] = ['--wait', '100']): Promise<OmcRun> {
    const deadline = Date.now() + WAKE_BUDGET_MS;
    for (;;) {
      const run = await runOmc(['team', 'wake', teamName, ...args]).done;
      const report = readWakeReport(cwd, teamName);
      const stillWaking = run.code === 4 && report !== null && report.finished_at === null;
      if (!stillWaking || Date.now() >= deadline) return run;
    }
  }

  function outcomeOf(name: string): string | undefined {
    return readWakeReport(cwd, teamName)?.workers.find(worker => worker.name === name)?.outcome;
  }

  // The worker came back as a new start that reopened its own conversation with --resume.
  async function expectResumed(name: string, previousPid: number): Promise<Launch> {
    const launch = await currentLaunchOf(name);
    expect(launch.pid, `${name} was not started again`).not.toBe(previousPid);
    const resumeAt = launch.args.indexOf('--resume');
    expect(resumeAt, await diagnostics()).toBeGreaterThanOrEqual(0);
    expect(launch.args[resumeAt + 1], `${name} reopened another conversation`).toBe(sessions.get(name));
    expect(outcomeOf(name), `${name} outcome`).toBe('resumed');
    return launch;
  }

  // The worker is a live start of its own that reopened its conversation with --resume, and its pane is back with nobody parked. It reads no
  // wake outcome, since a wake that gave the worker no work writes none for it.
  async function expectBackSince(name: string, previousPid: number): Promise<void> {
    const launch = await currentLaunchOf(name);
    expect(launch.pid, `${name} was not started again`).not.toBe(previousPid);
    expect(observeProcessIdentity({ pid: launch.pid, process_started_at: launch.processStartedAt }), `${name} provider is not alive`).toBe('matching');
    const resumeAt = launch.args.indexOf('--resume');
    expect(resumeAt, await diagnostics()).toBeGreaterThanOrEqual(0);
    expect(launch.args[resumeAt + 1], `${name} reopened another conversation`).toBe(sessions.get(name));
    const config = await requireConfig();
    expect(config.sleep, 'the team still has a sleep record').toBeUndefined();
    const info = config.workers.find(worker => worker.name === name);
    expect(info?.parked, `${name} is still parked`).toBeUndefined();
    expect(info?.pane_id, `${name} has no pane`).toEqual(expect.any(String));
  }

  async function expectTasksKept(): Promise<void> {
    expect(await taskOf('1'), await traceDiagnostics()).toMatchObject({ status: 'in_progress', owner: WORKER_ONE });
    expect(await taskOf('2'), await traceDiagnostics()).toMatchObject({ status: 'completed', owner: WORKER_TWO });
  }

  // The attach line of the wake report names the tmux server and session of the team; both must still answer.
  async function expectServerAndSessionAnswer(): Promise<void> {
    const report = readWakeReport(cwd, teamName);
    const attach = /Attach with: tmux -S '([^']+)' attach -t '([^']+)'/.exec(report?.attach ?? '');
    expect(attach, report?.attach ?? 'the wake report has no attach line').not.toBeNull();
    const [, socket = '', session = ''] = attach ?? [];
    sockets.add(socket);
    await tmuxCmdAsync(['-S', socket, 'has-session', '-t', session], { timeout: 2_000, stripTmux: true });
  }

  // A wake that moved nothing writes no attach line of its own, so the server and session of the team come from its record.
  async function expectRecordedServerAndSessionAnswer(): Promise<void> {
    const config = await requireConfig();
    const identity = config.tmux_server_identity;
    if (!identity) throw new Error('the team has no tmux server identity');
    sockets.add(identity.socket_path);
    const session = config.tmux_session.split(':')[0] ?? config.tmux_session;
    await tmuxCmdAsync(['-S', identity.socket_path, 'has-session', '-t', session], { timeout: 2_000, stripTmux: true });
  }

  // The durable outcome of a recovery request as the runtime records it; null while the request has no record.
  async function recoveryOutcomeOf(requestId: string | undefined): Promise<Record<string, unknown> | null> {
    if (requestId === undefined) return null;
    const envelope = await executeTeamApiOperation('read-recovery-result', { team_name: teamName, request_id: requestId }, cwd);
    return envelope.ok ? (envelope.data.outcome as Record<string, unknown>) : null;
  }

  // Whether the tmux server on a socket holds a session of this test's team. A placement names its session after the team.
  async function serverHoldsTeamSession(socketPath: string): Promise<boolean> {
    if (teamName === '') return false;
    const listed = await tmuxCmdAsync(['-S', socketPath, 'list-sessions', '-F', '#{session_name}'], { timeout: 2_000, stripTmux: true })
      .catch(() => null);
    return listed !== null && listed.stdout.split('\n').some(name => name.includes(teamName));
  }

  // On the same boot, `omc team wake` is refused while worker-2's start record names the substituted foreign pid: that process is not the
  // provider, so worker-2 is not proven dead. The refusal names worker-2 and writes nothing. It shows that an unproven start refuses the wake;
  // it does not show a reboot, since the boot_id change in moveToOtherBoot is what lets the wake go on.
  async function expectRefusedWithoutBootChange(): Promise<void> {
    const before = (await requireConfig()).state_revision;
    const refused = await runOmc(['team', 'wake', teamName, '--json']).done;
    expect(refused.code, refused.stdout + refused.stderr).toBe(2);
    const body = JSON.parse(refused.stdout.trim()) as { message: string };
    expect(body, refused.stdout).toMatchObject({ message: expect.stringContaining('not proven dead') });
    expect(body.message, 'the refusal does not name worker-2').toContain(WORKER_TWO);
    expect((await requireConfig()).state_revision).toBe(before);
  }

  // Runs the omc shim in the test's workdir. `done` settles when the process exits; `output` holds what it has written so far.
  function runOmc(args: string[]): { child: ChildProcess; done: Promise<OmcRun>; output: { stdout: string; stderr: string } } {
    const child = spawn(join(binDir, 'omc'), args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    omcChildren.push(child);
    const output = { stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { output.stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { output.stderr += chunk; });
    const done = new Promise<OmcRun>((resolveRun, reject) => {
      child.once('error', reject);
      child.once('close', code => resolveRun({ code, stdout: output.stdout, stderr: output.stderr }));
    });
    return { child, done, output };
  }

  // The team owner is a runtime-cli process, as in a real team: the test process cannot be the owner, since the test kills it.
  function startOwner(instanceId: string): ChildProcess {
    const logFd = openSync(ownerLog, 'a');
    const child = spawn(process.execPath, [runtimeCliPath], {
      cwd,
      env: process.env,
      detached: true,
      stdio: ['pipe', 'ignore', logFd],
    });
    closeSync(logFd);
    child.stdin!.end(JSON.stringify({
      teamName,
      instanceId,
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [
        { subject: 'First task', description: 'Claim this task and keep it in progress.' },
        { subject: 'Second task', description: 'Claim this task and complete it.' },
      ],
      cwd,
      pollIntervalMs: 500,
    }));
    return child;
  }

  // Worker one holds task one; worker two completes task two before the first reboot. Only worker one is interrupted.
  // `exitOnResumeOf` names the worker whose resumed start ends before its prompt; only the provider of that worker gets the variable.
  async function writeClaudeShim(options: { exitOnResumeOf?: string } = {}): Promise<void> {
    await writeExecutable(join(binDir, 'claude'), [
      '#!/bin/sh',
      `export PATH=${shellQuote(binDir)}:"$PATH"`,
      'case "$OMC_TEAM_WORKER" in',
      `  */${WORKER_ONE}) scenario=team-return ;;`,
      '  *) scenario=team-return-done ;;',
      'esac',
      ...(options.exitOnResumeOf === undefined ? [] : [
        `case "$OMC_TEAM_WORKER" in */${options.exitOnResumeOf}) export OMC_FAKE_EXIT_ON_RESUME=1 ;; esac`,
      ]),
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(FAKE_PROVIDER)} --trace ${shellQuote(tracePath)} --scenario "$scenario" "$@"`,
    ]);
  }

  beforeEach(async () => {
    socketsBefore = new Set(await privateSocketPaths());
    // Short root: tmux socket paths must stay under the Darwin sun_path limit.
    fixtureRoot = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-restart-')));
    runRoot = realpathSync.native(await mkdtemp(join(RESTART_CACHE, 'run-')));
    binDir = join(runRoot, 'bin');
    // Every runtime-cli process names its entry in argv. A per-run link gives the leftover scan a marker that concurrent runs lack.
    runtimeCliPath = join(runRoot, 'bridge', 'runtime-cli.cjs');
    const home = join(fixtureRoot, 'home');
    const privateTmp = join(fixtureRoot, 'tmp');
    cwd = join(fixtureRoot, 'workdir');
    tracePath = join(fixtureRoot, 'fake-provider.trace.jsonl');
    ownerLog = join(fixtureRoot, 'runtime-cli.stderr.log');
    for (const dir of [binDir, dirname(runtimeCliPath), home, privateTmp, cwd, join(fixtureRoot, 'state'), join(fixtureRoot, 'tmux')]) {
      await mkdir(dir, { recursive: true });
    }

    await symlink(join(RESTART_CACHE, 'bridge', 'runtime-cli.cjs'), runtimeCliPath);
    await writeClaudeShim();
    // The CLI is TypeScript and the loader must reach the detached wake-run it starts: that process runs `node <entry>` with no execArgv of its own.
    await writeExecutable(join(binDir, 'omc'), [
      '#!/bin/sh',
      `export NODE_OPTIONS=${shellQuote(`--import ${TSX_LOADER_URL}`)}`,
      `exec ${shellQuote(process.execPath)} ${shellQuote(OMC_CLI_ENTRY)} "$@"`,
    ]);

    const privateEnv: Record<string, string | undefined> = {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_STATE_DIR: join(fixtureRoot, 'state'),
      OMC_RUNTIME_CLI_PATH: runtimeCliPath,
      TMUX_TMPDIR: join(fixtureRoot, 'tmux'),
      TMPDIR: privateTmp,
      TEMP: privateTmp,
      TMP: privateTmp,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      SHELL: '/bin/bash',
      TMUX: undefined,
      TMUX_PANE: undefined,
      PSMUX_SESSION: undefined,
      CMUX_SURFACE_ID: undefined,
      CMUX_WORKSPACE_ID: undefined,
      HERDR_PANE_ID: undefined,
      OMC_TEAM_MULTIPLEXER: 'tmux',
      OMC_TEAM_WORKTREE_MODE: undefined,
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: undefined,
      OMC_TEAM_WORKER: undefined,
      OMC_TEAM_NAME: undefined,
      OMC_TEAM_ACP: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
      CLAUDE_SESSION_ID: undefined,
      OMC_SESSION_ID: undefined,
      OMC_FAKE_EXIT_ON_RESUME: undefined,
    };
    savedEnv.clear();
    for (const [key, value] of Object.entries(privateEnv)) {
      savedEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(async () => {
    const leftovers: string[] = [];
    for (const child of omcChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (foreign && foreign.exitCode === null && foreign.signalCode === null) foreign.kill('SIGKILL');
    foreign = null;
    if (owner && owner.pid !== undefined && owner.exitCode === null && owner.signalCode === null) {
      killProcess(owner.pid, true);
      await exited(owner).catch(() => undefined);
    }
    owner = null;
    // The recorded owner of this team may be a recovery owner that is not this test's child. It is signalled by its pid only while its recorded identity matches.
    const recordedOwner = cwd !== '' && teamName !== '' ? (await readTeamConfig(teamName, cwd).catch(() => null))?.runtime_owner_epoch : undefined;
    if (recordedOwner && recordedOwner.pid !== process.pid && runsWithRecordedIdentity(recordedOwner)) {
      killProcess(recordedOwner.pid);
      await waitFor(`recovery owner ${recordedOwner.pid} to exit`, () => isProcessAlive(recordedOwner.pid), alive => !alive, 5_000)
        .catch(() => leftovers.push(`recovery owner pid ${recordedOwner.pid} still alive after SIGKILL`));
    }
    // A wake that a failed test left running is the one the wake report names; a finished wake-run no longer matches its identity.
    const unfinishedRunner = cwd !== '' && teamName !== '' ? readWakeReport(cwd, teamName)?.owner : undefined;
    if (unfinishedRunner) wakeRuns.push(unfinishedRunner);
    for (const run of wakeRuns.splice(0)) {
      if (!runsWithRecordedIdentity(run)) continue;
      killProcess(run.pid);
      await waitFor(`wake-run ${run.pid} to exit`, () => isProcessAlive(run.pid), alive => !alive, 5_000)
        .catch(() => leftovers.push(`wake-run pid ${run.pid} still alive after SIGKILL`));
    }
    // Each provider started by this test is killed only while its identity still matches the trace entry.
    for (const entry of new Map((await readTrace()).map(item => [item.pid, item.process_started_at] as const))) {
      const [pid, processStartedAt] = entry;
      if (processStartedAt === null) continue;
      if (observeProcessIdentity({ pid, process_started_at: processStartedAt }) !== 'matching') continue;
      killProcess(pid);
      await waitFor(`provider ${pid} to exit`, () => isProcessAlive(pid), alive => !alive, 5_000)
        .catch(() => leftovers.push(`provider pid ${pid} still alive after SIGKILL`));
    }
    // The sockets of this test's team: the ones in its record and in the wake report, and the ones that appeared during the test. A server is
    // ended only when one of its sessions belongs to this team; another server and its socket file are left as they are.
    for (const socketPath of new Set([...sockets, ...(await newPrivateSockets())])) {
      if (!await serverHoldsTeamSession(socketPath)) {
        // A socket recorded for this team whose server no longer answers is removed; any other socket is left alone.
        if (sockets.has(socketPath) && await socketRefusesConnections(socketPath)) await rm(socketPath, { force: true });
        continue;
      }
      await tmuxCmdAsync(['-S', socketPath, 'kill-server'], { timeout: 2_000, stripTmux: true }).catch(() => undefined);
      const serverGone = await waitFor(
        `tmux server on ${socketPath} to exit`,
        () => socketRefusesConnections(socketPath),
        refused => refused,
        5_000,
      ).catch(() => false);
      if (serverGone) await rm(socketPath, { force: true });
      else leftovers.push(`tmux server still accepts connections on ${socketPath}`);
    }
    sockets.clear();
    sessions.clear();
    claimTokens.clear();
    recoverWorker = null;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    // Whatever of this test's processes still runs. Each one's command line holds a marker unique to this run, and the test's own process is never one of them.
    const markers = [fixtureRoot, runRoot, teamName].filter(marker => marker !== '');
    for (const line of markers.length > 0 ? await processesMentioning(markers) : []) {
      const pid = Number(line.split(/\s+/)[0]);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
      killProcess(pid);
      await waitFor(`leftover pid ${pid} to exit`, () => isProcessAlive(pid), alive => !alive, 5_000)
        .catch(() => leftovers.push(`process still alive after SIGKILL: ${line}`));
    }
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (leftovers.length > 0) throw new Error(`restart e2e cleanup left live resources:\n${leftovers.join('\n')}`);
  }, 60_000);

  it('restarts a team whose host rebooted twice: both workers return with --resume and their original conversation', async () => {
    teamName = `restart-${randomUUID().slice(0, 8)}`;
    const instanceId = randomUUID();
    owner = startOwner(instanceId);

    await waitFor(
      'worker-1 to hold task 1 and worker-2 to complete task 2',
      async () => ({ first: await taskOf('1'), second: await taskOf('2') }),
      ({ first, second }) => first?.status === 'in_progress' && first.owner === WORKER_ONE
        && second?.status === 'completed' && second.owner === WORKER_TWO,
      START_TIMEOUT_MS,
      diagnostics,
    );
    await recordConversations();
    const firstLaunch = new Map<string, number>([
      [WORKER_ONE, (await currentLaunchOf(WORKER_ONE)).pid],
      [WORKER_TWO, (await currentLaunchOf(WORKER_TWO)).pid],
    ]);

    // First reboot. The providers are killed with the owner and the tmux server, and worker two's record names a foreign process.
    const startedFirst = await killHost({ substituteForeignPid: true });
    await expectRefusedWithoutBootChange();
    await moveToOtherBoot(startedFirst);
    const firstWake = await wakeUntilSettled();
    expect(firstWake.code, firstWake.stdout + firstWake.stderr + await diagnostics()).toBe(0);
    const foreignPid = foreign?.pid;
    expect(foreignPid === undefined ? false : isProcessAlive(foreignPid), 'the process of the substituted pid was killed').toBe(true);
    for (const name of [WORKER_ONE, WORKER_TWO]) await expectResumed(name, firstLaunch.get(name)!);
    // Only the interrupted worker receives a continuation; worker two had nothing in progress.
    await expectStepOfWorker(WORKER_ONE, 'write-checkpoint');
    await expectIdleStartOfWorker(WORKER_TWO);
    await expectTasksKept();
    await recordConversations();
    await expectServerAndSessionAnswer();

    // Second reboot, with no foreign process and the same owner and server handling.
    const secondLaunch = new Map<string, number>([
      [WORKER_ONE, (await currentLaunchOf(WORKER_ONE)).pid],
      [WORKER_TWO, (await currentLaunchOf(WORKER_TWO)).pid],
    ]);
    const startedSecond = await killHost({ substituteForeignPid: false });
    await moveToOtherBoot(startedSecond);
    const secondWake = await wakeUntilSettled();
    expect(secondWake.code, secondWake.stdout + secondWake.stderr + await diagnostics()).toBe(0);
    for (const name of [WORKER_ONE, WORKER_TWO]) {
      const launch = await expectResumed(name, secondLaunch.get(name)!);
      expect(launch.pid).not.toBe(firstLaunch.get(name));
    }
    await expectStepOfWorker(WORKER_ONE, 'write-checkpoint');
    await expectIdleStartOfWorker(WORKER_TWO);
    await expectTasksKept();
    await expectServerAndSessionAnswer();

    const shutdown = await runOmc(['team', 'shutdown', teamName, '--force']).done;
    expect(shutdown.code, shutdown.stderr + await diagnostics()).toBe(0);
  }, TEST_TIMEOUT_MS);

  // Worker one holds task one and worker two completes task two, with both conversations recorded.
  async function startTeamWithTasks(instanceId: string): Promise<Map<string, number>> {
    owner = startOwner(instanceId);
    await waitFor(
      'worker-1 to hold task 1 and worker-2 to complete task 2',
      async () => ({ first: await taskOf('1'), second: await taskOf('2') }),
      ({ first, second }) => first?.status === 'in_progress' && first.owner === WORKER_ONE
        && second?.status === 'completed' && second.owner === WORKER_TWO,
      START_TIMEOUT_MS,
      diagnostics,
    );
    await recordConversations();
    return currentPids();
  }

  async function currentPids(): Promise<Map<string, number>> {
    return new Map([
      [WORKER_ONE, (await currentLaunchOf(WORKER_ONE)).pid],
      [WORKER_TWO, (await currentLaunchOf(WORKER_TWO)).pid],
    ]);
  }

  // The sleep stops every pane with proof of death: when it reports asleep, no provider of the team is alive.
  async function sleepTeamAsleep(pids: Map<string, number>): Promise<void> {
    const run = await runOmc(['team', 'sleep', teamName, '--json']).done;
    expect(run.code, run.stdout + run.stderr + await diagnostics()).toBe(0);
    expect(JSON.parse(run.stdout.trim()) as { outcome: string }, run.stdout).toMatchObject({ outcome: 'asleep' });
    for (const pid of pids.values()) {
      await waitFor(`provider ${pid} to exit after the sleep`, () => isProcessAlive(pid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
    }
  }

  // A provider dies the way a crash leaves it: its launch group and its own pid, each only while the recorded identity matches.
  async function crashProvider(worker: string): Promise<void> {
    const launch = await currentLaunchOf(worker);
    expect(observeProcessIdentity({ pid: launch.pid, process_started_at: launch.processStartedAt }), `${worker} provider identity`).toBe('matching');
    const config = await requireConfig();
    const info = config.workers.find(entry => entry.name === worker);
    if (!info) throw new Error(`${worker} is not in the team config`);
    const started = await readJson((await attemptOf(config, info)).startedPath);
    const chain = await launchChainOf(launch, started);
    killProcess(chain.group, true);
    killProcess(launch.pid);
    await waitFor(`provider of ${worker} to exit`, () => isProcessAlive(launch.pid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
  }

  // The wake report names the process that began the wake, which is the wake-run. It is tracked for cleanup.
  function trackWakeRun(): { pid: number; process_started_at: string } {
    const runner = readWakeReport(cwd, teamName)?.owner;
    if (!runner) throw new Error('the wake report names no owner');
    wakeRuns.push(runner);
    return runner;
  }

  async function shutdownTeam(): Promise<void> {
    const shutdown = await runOmc(['team', 'shutdown', teamName, '--force']).done;
    expect(shutdown.code, shutdown.stderr + await diagnostics()).toBe(0);
  }

  it('resumes the helpers of a sleeping team, and starts worker-1 fresh when its resumed conversation does not open', async () => {
    teamName = `restart-${randomUUID().slice(0, 8)}`;
    await writeClaudeShim({ exitOnResumeOf: WORKER_ONE });
    const first = await startTeamWithTasks(randomUUID());
    await sleepTeamAsleep(first);

    const wake = await wakeUntilSettled();
    expect(wake.code, wake.stdout + wake.stderr + await diagnostics()).toBe(0);

    // Worker-1 has three starts: the original, one resumed start that ends before its prompt, and one fresh start without --resume.
    const launches = await launchesOf(WORKER_ONE);
    expect(launches.length, await traceDiagnostics()).toBe(3);
    const resumed = launches[1]!;
    const fresh = launches[2]!;
    const resumeAt = resumed.args.indexOf('--resume');
    expect(resumeAt, await traceDiagnostics()).toBeGreaterThanOrEqual(0);
    expect(resumed.args[resumeAt + 1], 'worker-1 resumed another conversation').toBe(sessions.get(WORKER_ONE));
    expect(fresh.args, 'the fresh start of worker-1 was given --resume').not.toContain('--resume');
    expect(readWakeReport(cwd, teamName)?.workers.find(worker => worker.name === WORKER_ONE), await diagnostics())
      .toMatchObject({ outcome: 'fresh', reason: 'conversation_resume_failed' });

    // Worker-2 is back after worker-1, with its own conversation.
    await expectResumed(WORKER_TWO, first.get(WORKER_TWO)!);
    await waitFor('the fresh start of worker-1 to write its checkpoint', () => stepsOfPid(fresh.pid), steps => steps.includes('write-checkpoint'), START_TIMEOUT_MS, traceDiagnostics);
    await expectTasksKept();
    await expectRecordedServerAndSessionAnswer();
    await shutdownTeam();
  }, TEST_TIMEOUT_MS);

  it('keeps a wake running after its command is killed, and a killed wake-run is finished by the next wake on the original conversation', async () => {
    teamName = `restart-${randomUUID().slice(0, 8)}`;
    const first = await startTeamWithTasks(randomUUID());
    await sleepTeamAsleep(first);

    // The wake command is killed while the wake is running. The wake-run it started is detached and goes on.
    const command = runOmc(['team', 'wake', teamName, '--wait', '100']);
    await waitFor(
      'the wake to be recorded as running',
      () => readWakeReport(cwd, teamName),
      report => report !== null && report.finished_at === null,
      START_TIMEOUT_MS,
      diagnostics,
    );
    command.child.kill('SIGKILL');
    expect((await command.done).code, 'the killed wake command exited with a code').toBeNull();

    const report = await wakeUntilSettled(['--report', '--wait', '100']);
    expect(report.code, report.stdout + report.stderr + await diagnostics()).toBe(0);
    for (const name of [WORKER_ONE, WORKER_TWO]) await expectResumed(name, first.get(name)!);
    await expectTasksKept();

    // Second sleep: this time the wake-run is killed once worker-1 has a new start, and the next wake finishes the work.
    await recordConversations();
    const second = await currentPids();
    await sleepTeamAsleep(second);
    const startsBefore = (await launchesOf(WORKER_ONE)).length;
    const again = runOmc(['team', 'wake', teamName, '--wait', '100']);
    await waitFor(
      'worker-1 to start again',
      async () => (await launchesOf(WORKER_ONE)).length,
      count => count > startsBefore,
      START_TIMEOUT_MS,
      diagnostics,
    );
    const runner = trackWakeRun();
    expect(runsWithRecordedIdentity(runner), 'the wake-run is not the process its report names').toBe(true);
    killProcess(runner.pid);
    await waitFor(`wake-run ${runner.pid} to exit`, () => isProcessAlive(runner.pid), alive => !alive, KILL_TIMEOUT_MS, diagnostics);
    expect((await again.done).code, 'the wake command of a killed wake-run exited with a code other than 4').toBe(4);

    const next = await wakeUntilSettled();
    expect(next.code, next.stdout + next.stderr + await diagnostics()).toBe(0);
    const latest = await currentLaunchOf(WORKER_ONE);
    const latestResumeAt = latest.args.indexOf('--resume');
    expect(latestResumeAt, await traceDiagnostics()).toBeGreaterThanOrEqual(0);
    expect(latest.args[latestResumeAt + 1], 'worker-1 did not reopen its original conversation').toBe(sessions.get(WORKER_ONE));
    for (const name of [WORKER_ONE, WORKER_TWO]) await expectBackSince(name, second.get(name)!);
    await expectTasksKept();
    await expectRecordedServerAndSessionAnswer();
    await shutdownTeam();
  }, TEST_TIMEOUT_MS);

  it('finishes a worker recovery that a restart interrupted, under the request it had started', async () => {
    teamName = `restart-${randomUUID().slice(0, 8)}`;
    const instanceId = randomUUID();
    await startTeamWithTasks(instanceId);
    await crashProvider(WORKER_ONE);
    // The open task of worker-1 needs a recovery checkpoint before the recovery may reserve it, as a worker stopped by the runtime would leave.
    const checkpoints = await ensureRuntimeCheckpoints(teamName, WORKER_ONE, cwd, 'worker_stopped');
    expect(checkpoints.find(entry => entry.taskId === '1'), await diagnostics()).toMatchObject({ ok: true });
    // The claim task 1 holds before the recovery. Its token must not reach a diagnostic output once the recovery has run.
    const claimBefore = (await rawTask('1'))?.claim?.token;
    if (claimBefore === undefined) throw new Error('task 1 has no claim before the recovery');

    // The recorded owner of the team's epoch runs the recovery: the team's own owner, or a recovery owner the client raised.
    // It is stopped once the recovery has its active record and worker-1 has a new start, so the recovery cannot finish before the restart.
    // killHost then kills it; afterEach kills it too if the test fails before that.
    const requesting = runOmc(['team', 'api', 'recover-worker', '--input', JSON.stringify({ team_name: teamName, worker: WORKER_ONE }), '--json']);
    recoverWorker = requesting;
    // The recovery client is awaited from here on. If it ends before worker-1 has a new start, the wait stops at once and names its code and output.
    let requestEnded: OmcRun | null = null;
    requesting.done.then(
      run => { requestEnded = run; },
      error => { requestEnded = { code: null, stdout: requesting.output.stdout, stderr: errorText(error) }; },
    );
    const active = await waitFor(
      'the recovery of worker-1 to be active with a new provider',
      async () => {
        if (requestEnded !== null) {
          throw new Error(`recover-worker ended before worker-1 had a new start: code=${requestEnded.code}\nstdout:\n${requestEnded.stdout}\nstderr:\n${requestEnded.stderr}`);
        }
        return { recovery: (await requireConfig()).active_recovery, starts: (await launchesOf(WORKER_ONE)).length };
      },
      ({ recovery, starts }) => recovery !== undefined && starts === 2,
      START_TIMEOUT_MS,
      diagnostics,
    );
    const requestId = active.recovery?.request_id;
    expect(requestId, 'the active recovery has no request id').toEqual(expect.any(String));
    // The epoch is saved before the active record and the new start exist, so it is already in the config when it is read here.
    const executor = (await requireConfig()).runtime_owner_epoch;
    if (!executor || executor.pid === process.pid || !runsWithRecordedIdentity(executor)) {
      throw new Error('the recorded owner of the team is not a live process of its own');
    }
    process.kill(executor.pid, 'SIGSTOP');
    // The recovery client is ended before the restart.
    requesting.child.kill('SIGKILL');
    await requesting.done;
    const beforeKill = await currentPids();
    const startedPaths = await killHost({ substituteForeignPid: false });
    await moveToOtherBoot(startedPaths);

    // The restart found the recovery in flight under the request it had started: its active record, its pending request and its phase record.
    expect((await requireConfig()).active_recovery?.request_id, 'the active recovery is not the one the restart interrupted').toBe(requestId);
    expect(findPendingRecovery(cwd, teamName, WORKER_ONE, instanceId)?.requestId, 'the request the restart interrupted is not pending').toBe(requestId);
    expect(await recoveryOutcomeOf(requestId), 'the request the restart interrupted has no phase record').toMatchObject({ kind: 'phase' });

    const wake = await wakeUntilSettled();
    expect(wake.code, wake.stdout + wake.stderr + await diagnostics()).toBe(0);
    expect((await requireConfig()).active_recovery, 'the active recovery record is still there').toBeUndefined();
    expect(findPendingRecovery(cwd, teamName, WORKER_ONE, instanceId), 'a request is still waiting for its owner').toBeNull();
    expect(await recoveryOutcomeOf(requestId), 'the request the restart interrupted did not finish as a success').toMatchObject({ kind: 'final', outcome: 'succeeded' });
    await recordConversations();
    await expectResumed(WORKER_TWO, beforeKill.get(WORKER_TWO)!);
    const returned = await currentLaunchOf(WORKER_ONE);
    expect(returned.pid, 'worker-1 was not started again after the restart').not.toBe(beforeKill.get(WORKER_ONE));
    expect(observeProcessIdentity({ pid: returned.pid, process_started_at: returned.processStartedAt }), 'worker-1 provider is not alive').toBe('matching');
    await expectTasksKept();
    expect(await diagnostics(), 'a diagnostic output holds the claim token from before the recovery').not.toContain(claimBefore);
    await expectServerAndSessionAnswer();
    await shutdownTeam();
  }, TEST_TIMEOUT_MS);

  it('recovers a worker after the leader died and another window of the same tmux server took the team over', async () => {
    teamName = `restart-${randomUUID().slice(0, 8)}`;
    const first = await startTeamWithTasks(randomUUID());
    if (!owner || owner.pid === undefined) throw new Error('the team owner was not started');
    // The leader is gone: its owner is killed with its group. The tmux server and the helpers stay up.
    killProcess(owner.pid, true);
    await exited(owner);

    const config = await requireConfig();
    const identity = config.tmux_server_identity;
    if (!identity) throw new Error('the team has no tmux server identity');
    sockets.add(identity.socket_path);
    // A second window of the team's server, and its pane is the caller's pane for the takeover.
    const session = config.tmux_session.split(':')[0] ?? config.tmux_session;
    const window = await tmuxCmdAsync(
      ['-S', identity.socket_path, 'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', session],
      { timeout: 5_000, stripTmux: true },
    );
    const paneId = window.stdout.trim();
    expect(paneId, 'the new window has no pane').toMatch(/^%\d+$/);

    // The takeover reads the tmux server of the caller's environment, so that environment names the team's server for the call.
    const sessionId = randomUUID();
    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX = `${identity.socket_path},${identity.server_pid},0`;
    process.env.TMUX_PANE = paneId;
    let takeover: TakeoverTeamResult;
    try {
      takeover = await takeoverTeam(teamName, cwd, { sessionId, paneId });
      if (takeover.outcome === 'confirm_required') {
        takeover = await takeoverTeam(teamName, cwd, { sessionId, paneId, confirm: takeover.confirm_token });
      }
    } finally {
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }
    expect(takeover.outcome, JSON.stringify(takeover)).toBe('taken_over');
    expect(takeover.moved_panes, JSON.stringify(takeover)).toHaveLength(2);
    expect(takeover.moved_panes).toEqual(expect.arrayContaining(config.workers.map(worker => worker.pane_id)));
    const taken = await requireConfig();
    expect(taken.leader_session_id, 'the config does not name the new leader session').toBe(sessionId);
    expect(taken.leader_pane_id, 'the config does not name the new leader pane').toBe(paneId);

    // A helper dies, and the new leader recovers it.
    await crashProvider(WORKER_TWO);
    const recovery = await runOmc(['team', 'api', 'recover-worker', '--input', JSON.stringify({ team_name: teamName, worker: WORKER_TWO }), '--json']).done;
    expect(recovery.code, recovery.stdout + recovery.stderr + await diagnostics()).toBe(0);
    expect(JSON.parse(recovery.stdout.trim()), recovery.stdout).toMatchObject({ data: { result: { outcome: 'recovered' } } });
    expect((await currentLaunchOf(WORKER_TWO)).pid, 'worker-2 was not started again').not.toBe(first.get(WORKER_TWO));
  }, TEST_TIMEOUT_MS);
});
