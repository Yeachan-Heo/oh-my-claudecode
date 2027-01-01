import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shutdownTeamV2, startTeamV2 } from '../runtime-v2.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { readTeamConfig } from '../monitor.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { currentProcessStartIdentity, isProcessIdentityDead, observeProcessIdentity } from '../team-owner-epoch.js';
import type { TeamEvent } from '../types.js';
import { createTeamSession, observeTmuxServerIdentity, paneHasActiveTask, paneLooksReady, TeamSessionCreationError } from '../tmux-session.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { isTmuxAvailable, tmuxCmdAsync } from '../../cli/tmux-utils.js';
import { isProcessAlive } from '../../platform/process-utils.js';

const SMOKE_ENABLED = process.env.OMC_TEAM_TMUX_SMOKE === '1'
  && process.platform !== 'win32'
  && isTmuxAvailable();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FAKE_PROVIDER = join(REPO_ROOT, 'src', 'team', '__tests__', 'fixtures', 'fake-team-provider.mjs');
const FAKE_ACP_AGENT = join(REPO_ROOT, 'src', 'team', '__tests__', 'fixtures', 'fake-acp-team-agent.mjs');
const OMC_CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER_URL = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
// Outside /tmp because provider preflight rejects binaries resolved there,
// and outside bridge/ so a run never rewrites the tracked bundle.
const SMOKE_CACHE = join(REPO_ROOT, 'node_modules', '.cache', 'omc-team-tmux-smoke');
const RUNTIME_CLI_PATH = join(SMOKE_CACHE, 'bridge', 'runtime-cli.cjs');
const SHUTDOWN_ACK_TIMEOUT_MS = 30_000;
// Live lanes pick a fake-team-provider.mjs scenario; only the default one
// meets every assertion below.
const FAKE_PROVIDER_SCENARIO = process.env.OMC_FAKE_PROVIDER_SCENARIO;
// These lanes expect the start to fail at a first-run screen that must get no
// key, so they run their own case instead.
const STOP_SCENARIOS: Record<string, { reason: string; step: string }> = {
  'claude-bypass-permissions': { reason: 'claude_bypass_permissions_consent_required', step: 'await-bypass-answer' },
  'claude-onboarding': { reason: 'claude_onboarding_required', step: 'await-onboarding-answer' },
  'claude-trust': { reason: 'claude_directory_consent_required', step: 'await-trust-answer' },
};
const STOP_SCENARIO = FAKE_PROVIDER_SCENARIO && Object.hasOwn(STOP_SCENARIOS, FAKE_PROVIDER_SCENARIO)
  ? STOP_SCENARIOS[FAKE_PROVIDER_SCENARIO]
  : undefined;
// The worker environment is allowlisted, so the shim carries this setting.
const FAKE_SLOW_BANNER_MS = process.env.OMC_FAKE_SLOW_BANNER_MS;
const execFileAsync = promisify(execFile);

type TraceEntry = {
  step: string;
  pid: number;
  process_started_at: string | null;
  worker?: string;
  failed_step?: string;
  message?: string;
};

interface OmcRun {
  code: number | null;
  stdout: string;
  stderr: string;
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

async function listPaneIds(socketPath: string): Promise<string[] | null> {
  try {
    const { stdout } = await tmuxCmdAsync(
      ['-S', socketPath, 'list-panes', '-a', '-F', '#{pane_id}'],
      { timeout: 2_000, stripTmux: true },
    );
    return stdout.split('\n').map(line => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

async function capturePane(socketPath: string, paneId: string): Promise<string> {
  const { stdout } = await tmuxCmdAsync(
    ['-S', socketPath, 'capture-pane', '-p', '-t', paneId, '-S', '-80'],
    { timeout: 2_000, stripTmux: true },
  );
  return stdout;
}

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

// createTeamSession starts its detached server on /tmp/o-<leader pid>-*.sock.
// Cleanup kills only sockets that appeared during the test, because an older
// socket under a reused pid can belong to someone's live team.
async function privateSockets(): Promise<string[]> {
  const prefix = `o-${process.pid.toString(36)}-`;
  const entries = await readdir('/tmp').catch(() => [] as string[]);
  return entries
    .filter(name => name.startsWith(prefix) && name.endsWith('.sock'))
    .map(name => join('/tmp', name));
}

describe.skipIf(!SMOKE_ENABLED)('team tmux smoke: fake claude worker lifecycle', () => {
  beforeAll(async () => {
    // Mirror the checkout minus bridge/ so the real build script emits a
    // private bundle that still resolves the repo's native addon.
    await mkdir(SMOKE_CACHE, { recursive: true });
    for (const entry of await readdir(REPO_ROOT)) {
      if (['bridge', 'node_modules', '.git'].includes(entry)) continue;
      if (entry === 'skills') {
        // The guard runtime requires the principles file to resolve inside its package.
        const skills = join(SMOKE_CACHE, entry);
        await rm(skills, { recursive: true, force: true });
        await mkdir(join(skills, 'principles'), { recursive: true });
        await link(join(REPO_ROOT, entry, 'principles', 'SKILL.md'), join(skills, 'principles', 'SKILL.md'));
        continue;
      }
      await rm(join(SMOKE_CACHE, entry), { force: true });
      await symlink(join(REPO_ROOT, entry), join(SMOKE_CACHE, entry));
    }
    execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-runtime-cli.mjs')], {
      cwd: SMOKE_CACHE,
      stdio: 'pipe',
    });
  }, 120_000);

  let fixtureRoot = '';
  let runRoot = '';
  let runtimeCliPath = '';
  let cwd = '';
  let binDir = '';
  // A preserved team keeps its recovery owner, which writes into the fixture.
  let ownerTeam: { teamName: string; cwd: string } | null = null;
  let tracePath = '';
  let socketsBefore = new Set<string>();
  const savedEnv = new Map<string, string | undefined>();
  // omc CLI processes a test starts and may leave running, such as a wait that a failing assertion skipped.
  const omcChildren: ChildProcess[] = [];

  // Every later provider launch reads the shim afresh, so a test can change
  // how only the replacement worker behaves.
  async function writeClaudeShim(
    scenario = FAKE_PROVIDER_SCENARIO,
    slowBannerMs = FAKE_SLOW_BANNER_MS,
  ): Promise<void> {
    await writeExecutable(join(binDir, 'claude'), [
      '#!/bin/sh',
      // Login shells may reorder PATH (macOS path_helper); pin the omc shim.
      `export PATH=${shellQuote(binDir)}:"$PATH"`,
      ...(slowBannerMs ? [`export OMC_FAKE_SLOW_BANNER_MS=${shellQuote(slowBannerMs)}`] : []),
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(FAKE_PROVIDER)} --trace ${shellQuote(tracePath)}${scenario ? ` --scenario ${shellQuote(scenario)}` : ''} "$@"`,
    ]);
  }

  async function readTrace(): Promise<TraceEntry[]> {
    const raw = await readFile(tracePath, 'utf8').catch(() => '');
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as TraceEntry);
  }

  async function traceDiagnostics(): Promise<string> {
    return `fake provider trace:\n${await readFile(tracePath, 'utf8').catch(() => '<none>')}`;
  }

  beforeEach(async () => {
    // Short root: tmux socket paths must stay under the Darwin sun_path limit.
    fixtureRoot = await mkdtemp(join(tmpdir(), 'omc-smoke-'));
    runRoot = await mkdtemp(join(SMOKE_CACHE, 'run-'));
    binDir = join(runRoot, 'bin');
    // Every runtime-cli process names its entry in argv. A per-run link gives
    // the leftover scan a marker that concurrent runs in this checkout lack;
    // node resolves the link, so the bundle still loads from its real home.
    runtimeCliPath = join(runRoot, 'bridge', 'runtime-cli.cjs');
    const home = join(fixtureRoot, 'home');
    const privateTmp = join(fixtureRoot, 'tmp');
    cwd = join(fixtureRoot, 'workdir');
    tracePath = join(fixtureRoot, 'fake-provider.trace.jsonl');
    for (const dir of [binDir, dirname(runtimeCliPath), home, privateTmp, cwd, join(fixtureRoot, 'state'), join(fixtureRoot, 'tmux')]) {
      await mkdir(dir, { recursive: true });
    }

    await symlink(RUNTIME_CLI_PATH, runtimeCliPath);
    await writeClaudeShim();
    await writeExecutable(join(binDir, 'omc'), [
      '#!/bin/sh',
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(OMC_CLI_ENTRY)} "$@"`,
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
      // The ACP lane sets this itself; a shell value must not change the other lanes.
      OMC_TEAM_ACP: undefined,
      CLAUDE_SESSION_ID: undefined,
      OMC_SESSION_ID: undefined,
    };
    savedEnv.clear();
    for (const [key, value] of Object.entries(privateEnv)) {
      savedEnv.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }

    socketsBefore = new Set(await privateSockets());
  });

  afterEach(async () => {
    const leftovers: string[] = [];
    for (const child of omcChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (ownerTeam) {
      const owner = (await readTeamConfig(ownerTeam.teamName, ownerTeam.cwd).catch(() => null))?.runtime_owner_epoch;
      ownerTeam = null;
      if (owner && currentProcessStartIdentity(owner.pid) === owner.process_started_at) {
        try { process.kill(owner.pid, 'SIGKILL'); } catch { /* exited concurrently */ }
        await waitFor('recovery owner to exit', () => isProcessAlive(owner.pid), alive => !alive, 5_000)
          .catch(() => leftovers.push(`recovery owner pid ${owner.pid} still alive`));
      }
    }
    const providers = new Map((await readTrace()).map(entry => [entry.pid, entry.process_started_at]));
    for (const [pid, processStartedAt] of providers) {
      const state = processStartedAt
        ? observeProcessIdentity({ pid, process_started_at: processStartedAt })
        : isProcessAlive(pid) ? 'unknown' : 'dead';
      if (state === 'matching') {
        try { process.kill(pid, 'SIGKILL'); } catch { /* exited concurrently */ }
        await waitFor(`provider ${pid} to exit`, () => isProcessAlive(pid), alive => !alive, 5_000)
          .catch(() => leftovers.push(`provider pid ${pid} still alive after SIGKILL`));
      } else if (state === 'unknown') {
        leftovers.push(`provider pid ${pid}: identity unverifiable, not signalled`);
      }
    }
    for (const socketPath of (await privateSockets()).filter(path => !socketsBefore.has(path))) {
      await tmuxCmdAsync(['-S', socketPath, 'kill-server'], { timeout: 2_000, stripTmux: true }).catch(() => undefined);
      const serverGone = await waitFor(
        `tmux server on ${socketPath} to exit`,
        () => socketRefusesConnections(socketPath),
        refused => refused,
        5_000,
      ).catch(() => false);
      if (serverGone) await rm(socketPath, { force: true });
      else leftovers.push(`tmux server still accepts connections on ${socketPath}; socket kept`);
    }
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
    // A lock directory can still be released while the tree is removed;
    // retry ENOTEMPTY rather than fail the run on cleanup.
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (leftovers.length > 0) throw new Error(`smoke cleanup left live resources:\n${leftovers.join('\n')}`);
  });

  it('expires the private server after post-start identity capture fails', async () => {
    // Fail only the explicit socket probe. Let the installed tmux choose
    // between the delayed reset and the legacy bootstrap session.
    await writeExecutable(join(binDir, 'tmux'), [
      '#!/bin/sh',
      'case " $* " in *" -S "*" display-message -p #{socket_path}"*) exit 1 ;; esac',
      `export PATH=${shellQuote(savedEnv.get('PATH') ?? '')}`,
      'exec tmux "$@"',
    ]);

    const result = await createTeamSession('expiry', 0, cwd).catch((error: unknown) => error);
    expect.assert(result instanceof TeamSessionCreationError);
    expect(result.message).toBe('tmux_creation_cleanup_unverified:tmux_server_identity_unavailable');
    const socket = result.creationEvidence?.socketPath;
    expect.assert(socket, 'Missing private tmux socket');
    expect(await socketRefusesConnections(socket)).toBe(false);
    await waitFor('private server to expire', () => socketRefusesConnections(socket), refused => refused, 22_000);
  }, 30_000);

  it.runIf(STOP_SCENARIO)('fails the start at a first-run screen without sending it a key', async () => {
    const startedAt = Date.now();
    const runtime = await startTeamV2({
      teamName: `tmux-smoke-${randomUUID().slice(0, 8)}`,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Smoke task', description: 'Claim this task, complete it, then wait for shutdown.' }],
      pluginConfig: {},
      cwd,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([
      expect.objectContaining({ worker: 'worker-1', reason: `worker_notify_failed:${STOP_SCENARIO!.reason}` }),
    ]);
    const steps = (await readTrace()).map(entry => entry.step);
    expect(steps, await traceDiagnostics()).toContain(STOP_SCENARIO!.step);
    expect(steps, await traceDiagnostics()).not.toContain('selector-read');
    // Well inside the 30 s readiness wait the warning would otherwise sit through.
    expect(elapsedMs).toBeLessThan(15_000);
  }, 180_000);

  it.skipIf(STOP_SCENARIO)('launches a worker that claims and completes its task, then acks shutdown and leaves nothing behind', async () => {
    const teamName = `tmux-smoke-${randomUUID().slice(0, 8)}`;
    const runtime = await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Smoke task', description: 'Claim this task, complete it, then wait for shutdown.' }],
      pluginConfig: {},
      cwd,
    });
    const serverIdentity = runtime.config.tmux_server_identity;
    const leaderCwd = runtime.cwd;

    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([]);
    expect(serverIdentity?.socket_path).toEqual(expect.any(String));
    const socketPath = serverIdentity!.socket_path;
    const [worker] = runtime.config.workers;
    expect(worker).toMatchObject({ name: 'worker-1', assigned_tasks: ['1'], pane_id: expect.stringMatching(/^%\d+$/) });
    const paneId = worker!.pane_id!;
    expect(await listPaneIds(socketPath)).toContain(paneId);

    const completed = await waitFor(
      'task 1 to be completed through the worker API',
      async () => {
        const envelope = await executeTeamApiOperation('read-task', { team_name: runtime.teamName, task_id: '1' }, leaderCwd);
        return envelope.ok ? (envelope.data.task as { status?: string; owner?: string }) : null;
      },
      task => task?.status === 'completed',
      30_000,
      traceDiagnostics,
    );
    expect(completed).toMatchObject({ status: 'completed', owner: 'worker-1' });

    await waitFor(
      'worker pane to return to an idle prompt',
      () => capturePane(socketPath, paneId),
      captured => paneLooksReady(captured, 'claude') && !paneHasActiveTask(captured, 'claude'),
      10_000,
      traceDiagnostics,
    );

    // Cleanup deletes events.jsonl; a hard link keeps the leader's appends readable.
    const eventsWitness = join(fixtureRoot, 'events.witness.jsonl');
    await link(absPath(leaderCwd, TeamPaths.events(runtime.teamName)), eventsWitness);
    const shutdown = await shutdownTeamV2(runtime.teamName, leaderCwd, {
      instanceId: runtime.instanceId,
      timeoutMs: SHUTDOWN_ACK_TIMEOUT_MS,
    });
    expect(shutdown).toEqual({ outcome: 'cleaned' });
    const leaderEvents = (await readFile(eventsWitness, 'utf8'))
      .split('\n').filter(Boolean).map(line => JSON.parse(line) as TeamEvent);
    expect(leaderEvents.filter(event => event.type === 'shutdown_ack'), 'leader never consumed the worker shutdown ack')
      .toEqual([expect.objectContaining({ worker: 'worker-1', reason: 'accept' })]);

    const providerSteps = (await readTrace()).map(entry => entry.step);
    expect(providerSteps.slice(-2), await traceDiagnostics()).toEqual(['write-shutdown-ack', 'exit']);

    expect((await listPaneIds(socketPath))?.includes(paneId) ?? false).toBe(false);
    await waitFor('team tmux server to exit', () => observeTmuxServerIdentity(serverIdentity!), state => state === 'dead', 10_000);

    expect(await readTeamConfig(runtime.teamName, leaderCwd)).toBeNull();
    expect(existsSync(absPath(leaderCwd, TeamPaths.root(runtime.teamName)))).toBe(false);
    const binding = createTeamInstanceBinding({ teamName: runtime.teamName, cwd: leaderCwd, instanceId: runtime.instanceId });
    const receipt = JSON.parse(await readFile(
      absPath(leaderCwd, TeamPaths.teamInstanceCleanupReceipt(binding.workspace_hash, runtime.teamName, runtime.instanceId)),
      'utf8',
    )) as Record<string, unknown>;
    expect(receipt).toMatchObject({ kind: 'team-instance-cleanup', instance_id: runtime.instanceId, phase: 'completed' });
    expect(existsSync(absPath(leaderCwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, runtime.teamName)))).toBe(false);

    const providerPids = [...new Set((await readTrace()).map(entry => entry.pid))];
    expect(providerPids).toHaveLength(1);
    expect(isProcessAlive(providerPids[0]!)).toBe(false);
    await waitFor(
      'no worker, bootstrap, or provider process from this run',
      () => processesMentioning([fixtureRoot, runRoot, runtime.teamName]),
      leftovers => leftovers.length === 0,
      10_000,
    );
  }, 180_000);

  it.skipIf(FAKE_PROVIDER_SCENARIO)('merges worker commits after the launching CLI exits and shuts down from another CLI', async () => {
    const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git(cwd, 'init', '-q', '-b', 'feature');
    git(cwd, 'config', 'user.email', 'smoke@example.org');
    git(cwd, 'config', 'user.name', 'Smoke');
    await writeFile(join(cwd, '.git/info/exclude'), '.claude/\nAGENTS.md\n');
    git(cwd, 'commit', '-qm', 'baseline', '--allow-empty');

    // Hold the fake provider between claiming and completing its task.
    const release = join(fixtureRoot, 'release');
    const omc = join(binDir, 'omc');
    await writeExecutable(omc, [
      '#!/bin/sh',
      'if [ "$3" = transition-task-status ]; then',
      `  while [ ! -e ${shellQuote(release)} ]; do sleep 0.1; done`,
      'fi',
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(OMC_CLI_ENTRY)} "$@"`,
    ]);
    const teamName = 'verify-service';
    ownerTeam = { teamName, cwd };
    let socketPath: string | undefined;
    try {
      const { stdout } = await execFileAsync(omc, ['team', '1:claude', '--auto-merge', '--json', '--task', 'verify service'],
        { cwd, timeout: 90_000 });
      const config = await readTeamConfig(teamName, cwd);
      socketPath = config?.tmux_server_identity?.socket_path;
      expect(JSON.parse(stdout), await traceDiagnostics()).toMatchObject({ ok: true, teamName, instanceId: config?.instance_id });
      const worker = config!.workers[0]!.worktree_path!;
      await writeFile(join(worker, 'change.txt'), 'worker change\n');
      git(worker, 'add', 'change.txt');
      git(worker, 'commit', '-qm', 'post-launch change');
      const commit = git(worker, 'rev-parse', 'HEAD');
      await waitFor('worker commit on leader branch',
        () => git(cwd, 'branch', '--contains', commit, '--format=%(refname:short)', 'feature'),
        branch => branch === 'feature', 15_000, traceDiagnostics);
      const owner = config!.runtime_owner_epoch!;
      expect(currentProcessStartIdentity(owner.pid)).toBe(owner.process_started_at);

      await writeFile(release, '');
      await waitFor('provider ready for shutdown', readTrace,
        entries => entries.some(entry => entry.step === 'await-shutdown-request'), 30_000, traceDiagnostics);
      await execFileAsync(omc, ['team', 'shutdown', teamName], { cwd, timeout: 60_000 });
      await waitFor('owner exit', () => isProcessIdentityDead(owner), dead => dead, 10_000);
      expect(await readTeamConfig(teamName, cwd)).toBeNull();
    } finally {
      await writeFile(release, '');
      // This server belongs to the child CLI, outside the test PID's socket sweep.
      if (socketPath) await tmuxCmdAsync(['-S', socketPath, 'kill-server'], { stripTmux: true }).catch(() => undefined);
    }
  }, 210_000);

  it.skipIf(STOP_SCENARIO)('runs a gemini worker over ACP from start to completed, then shuts it down', async () => {
    await writeExecutable(join(binDir, 'gemini'), [
      '#!/bin/sh',
      `export PATH=${shellQuote(binDir)}:"$PATH"`,
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(FAKE_ACP_AGENT)} --trace ${shellQuote(tracePath)} "$@"`,
    ]);
    process.env.OMC_TEAM_ACP = 'gemini';
    const runtime = await startTeamV2({
      teamName: `tmux-smoke-${randomUUID().slice(0, 8)}`,
      workerCount: 1,
      agentTypes: ['gemini'],
      tasks: [{ subject: 'Smoke task', description: 'Claim this task, complete it, then wait for shutdown.' }],
      pluginConfig: {},
      cwd,
    });
    const leaderCwd = runtime.cwd;

    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([]);
    const [worker] = runtime.config.workers;
    expect(worker, await traceDiagnostics()).toMatchObject({ name: 'worker-1', launch_descriptor: { transport: 'acp' } });

    await waitFor(
      'task 1 to be completed through the worker API',
      async () => {
        const envelope = await executeTeamApiOperation('read-task', { team_name: runtime.teamName, task_id: '1' }, leaderCwd);
        return envelope.ok ? (envelope.data.task as { status?: string }).status : null;
      },
      status => status === 'completed',
      60_000,
      traceDiagnostics,
    );

    const statePath = absPath(leaderCwd, TeamPaths.providerState(runtime.teamName, 'worker-1'));
    const providerState = await waitFor(
      'the ACP host to record provider state',
      async () => JSON.parse(await readFile(statePath, 'utf8').catch(() => 'null')) as { source?: string } | null,
      state => state?.source === 'acp',
      10_000,
      traceDiagnostics,
    );
    expect(providerState).toMatchObject({ source: 'acp' });

    const shutdown = await shutdownTeamV2(runtime.teamName, leaderCwd, {
      instanceId: runtime.instanceId,
      timeoutMs: SHUTDOWN_ACK_TIMEOUT_MS,
    });
    expect(shutdown, await traceDiagnostics()).toEqual({ outcome: 'cleaned' });
    const claims = (await readTrace()).filter(entry => entry.step === 'claim-task');
    expect(claims, await traceDiagnostics()).toHaveLength(1);
  }, 180_000);

  it('ends a recovery whose worker liveness stays unknown, so shutdown is not blocked', async () => {
    await writeExecutable(join(binDir, 'claude'), [
      '#!/bin/sh',
      `export PATH=${shellQuote(binDir)}:"$PATH"`,
      'export OMC_FAKE_OUTLIVE_TERMINAL=1',
      `exec ${shellQuote(process.execPath)} --import ${shellQuote(TSX_LOADER_URL)} ${shellQuote(FAKE_PROVIDER)} --trace ${shellQuote(tracePath)} "$@"`,
    ]);
    const teamName = `tmux-smoke-${randomUUID().slice(0, 8)}`;
    const runtime = await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Smoke task', description: 'Claim this task, complete it, then wait for shutdown.' }],
      pluginConfig: {},
      cwd,
    });
    const leaderCwd = runtime.cwd;
    ownerTeam = { teamName: runtime.teamName, cwd: leaderCwd };
    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([]);
    await waitFor(
      'task 1 to be completed through the worker API',
      async () => {
        const envelope = await executeTeamApiOperation('read-task', { team_name: runtime.teamName, task_id: '1' }, leaderCwd);
        return envelope.ok ? (envelope.data.task as { status?: string }).status : null;
      },
      status => status === 'completed',
      30_000,
      traceDiagnostics,
    );

    // The launch wrapper runs the provider as its child. Killing it orphans a
    // live provider in the launch process group, so the launch supervisor
    // cannot prove cleanup and liveness stays unknown, as when a real claude
    // outlived its killed wrapper.
    const providerPid = (await readTrace())[0]!.pid;
    const { stdout: ppid } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(providerPid)]);
    const wrapperPid = Number(ppid.trim());
    const { stdout: wrapperArgs } = await execFileAsync('ps', ['-o', 'args=', '-p', String(wrapperPid)]);
    expect(wrapperArgs).toMatch(/^\/bin\/sh .*launch\.sh /);
    process.kill(wrapperPid, 'SIGKILL');
    await waitFor('launch wrapper to exit', () => isProcessAlive(wrapperPid), alive => !alive, 5_000);
    expect(isProcessAlive(providerPid), await traceDiagnostics()).toBe(true);

    const admittedAt = Date.now();
    const recovered = await executeTeamApiOperation('recover-worker', {
      team_name: runtime.teamName, worker: 'worker-1', request_id: 'smoke-liveness-unknown', timeout_ms: 180_000,
    }, leaderCwd);
    expect(recovered).toMatchObject({ ok: true, data: { result: { outcome: 'failed', error: 'recovery_request_timeout' } } });

    // The owner keeps no request alive past the longest client wait.
    const ended = await waitFor(
      'the recovery owner to finalize the request and clear active_recovery',
      async () => {
        const config = await readTeamConfig(runtime.teamName, leaderCwd);
        return { active: config?.active_recovery ?? null, last: config?.last_recovery?.phase ?? null };
      },
      state => state.active === null,
      Math.max(0, admittedAt + 300_000 - Date.now()) + 30_000,
      traceDiagnostics,
    );
    expect(ended.last).toBe('failed');
    const replay = await executeTeamApiOperation('recover-worker', {
      team_name: runtime.teamName, worker: 'worker-1', request_id: 'smoke-liveness-unknown', timeout_ms: 180_000,
    }, leaderCwd);
    expect(replay).toMatchObject({ ok: true, data: { result: { outcome: 'failed', error: 'recovery_request_timeout',
      message: expect.stringContaining('deadline exceeded') } } });

    // Shutdown now runs. It keeps state because the orphan is still alive.
    const shutdown = await shutdownTeamV2(runtime.teamName, leaderCwd, {
      instanceId: runtime.instanceId,
      force: true,
      timeoutMs: SHUTDOWN_ACK_TIMEOUT_MS,
    });
    expect(shutdown).toEqual({ outcome: 'preserved', reason: 'provider_cleanup_unverified', workers: ['worker-1'] });
  }, 480_000);

  type OwnedTeam = {
    teamName: string;
    instanceId: string;
    firstProviderPid: number;
    diagnostics: () => Promise<string>;
    recover: (requestId: string) => Promise<Record<string, unknown>>;
  };

  // Runs a team under its own runtime-cli owner, as `omc team` starts it, so
  // recovery intents reach the owner loop that serves real teams. The body
  // starts once task 1 is completed and the first provider is SIGKILLed.
  async function withKilledWorkerTeam(body: (team: OwnedTeam) => Promise<void>): Promise<void> {
    const teamName = `tmux-recover-${randomUUID().slice(0, 8)}`;
    const instanceId = randomUUID();
    const ownerLog = join(fixtureRoot, 'runtime-cli.stderr.log');
    let teamSocket: string | undefined;
    const ownerLogFd = openSync(ownerLog, 'a');
    const owner = spawn(process.execPath, [runtimeCliPath], {
      cwd,
      env: process.env,
      detached: true,
      stdio: ['pipe', 'ignore', ownerLogFd],
    });
    closeSync(ownerLogFd);
    const diagnostics = async () => `${await traceDiagnostics()}\nruntime-cli stderr:\n${
      (await readFile(ownerLog, 'utf8').catch(() => '<none>')).split('\n').slice(-40).join('\n')}\nactive_recovery: ${
      JSON.stringify((await readTeamConfig(teamName, cwd).catch(() => null))?.active_recovery)}`;
    try {
      owner.stdin!.end(JSON.stringify({
        teamName,
        instanceId,
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Smoke task', description: 'Claim this task, complete it, then wait for shutdown.' }],
        cwd,
        pollIntervalMs: 500,
      }));

      await waitFor(
        'task 1 to be completed through the worker API',
        async () => {
          const envelope = await executeTeamApiOperation('read-task', { team_name: teamName, task_id: '1' }, cwd);
          return envelope.ok ? (envelope.data.task as { status?: string }).status : null;
        },
        status => status === 'completed',
        60_000,
        diagnostics,
      );
      // runtime-cli, not this process, starts the tmux server, so the
      // shared afterEach sweep cannot find its socket.
      teamSocket = (await readTeamConfig(teamName, cwd))?.tmux_server_identity?.socket_path;
      const [firstProvider] = await readTrace();
      process.kill(firstProvider!.pid, 'SIGKILL');
      await waitFor('killed provider to exit', () => isProcessAlive(firstProvider!.pid), alive => !alive, 5_000);

      await body({
        teamName,
        instanceId,
        firstProviderPid: firstProvider!.pid,
        diagnostics,
        recover: async requestId => {
          const envelope = await executeTeamApiOperation('recover-worker', {
            team_name: teamName,
            worker: 'worker-1',
            request_id: requestId,
          }, cwd);
          if (!envelope.ok) throw new Error(`recover-worker rejected: ${JSON.stringify(envelope)}`);
          return envelope.data.result as Record<string, unknown>;
        },
      });

      const shutdown = await shutdownTeamV2(teamName, cwd, { instanceId, timeoutMs: SHUTDOWN_ACK_TIMEOUT_MS });
      expect(shutdown, await diagnostics()).toEqual({ outcome: 'cleaned' });
    } finally {
      // A failure before task 1 completes leaves teamSocket unset; the
      // owner may still have created the server and config.
      teamSocket ??= (await readTeamConfig(teamName, cwd).catch(() => null))?.tmux_server_identity?.socket_path;
      if (teamSocket) {
        await tmuxCmdAsync(['-S', teamSocket, 'kill-server'], { timeout: 2_000, stripTmux: true }).catch(() => undefined);
      }
      if (owner.pid && isProcessAlive(owner.pid)) {
        try { process.kill(-owner.pid, 'SIGKILL'); } catch { /* exited concurrently */ }
      }
      for (const line of await processesMentioning([runRoot])) {
        const pid = Number(line.split(/\s+/)[0]);
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* exited concurrently */ }
        }
      }
    }
  }

  async function stepsOfProvider(pid: number): Promise<string[]> {
    return (await readTrace()).filter(entry => entry.pid === pid).map(entry => entry.step);
  }

  async function providerPids(): Promise<number[]> {
    return [...new Set((await readTrace()).map(entry => entry.pid))];
  }

  // Runs the omc shim in the test's workdir. `done` settles when the process exits.
  function runOmc(args: string[]): { child: ChildProcess; done: Promise<OmcRun> } {
    const child = spawn(join(binDir, 'omc'), args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    omcChildren.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    const done = new Promise<OmcRun>((resolveRun, reject) => {
      child.once('error', reject);
      child.once('close', code => resolveRun({ code, stdout, stderr }));
    });
    return { child, done };
  }

  // Two claude workers, each claiming its own task and holding it in progress.
  async function startHoldingTeam(): Promise<Awaited<ReturnType<typeof startTeamV2>>> {
    await writeClaudeShim('claim-and-hold');
    return startTeamV2({
      teamName: `tmux-wait-${randomUUID().slice(0, 8)}`,
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [
        { subject: 'First task', description: 'Claim this task and keep it in progress.' },
        { subject: 'Second task', description: 'Claim this task and keep it in progress.' },
      ],
      pluginConfig: {},
      cwd,
    });
  }

  it.skipIf(STOP_SCENARIO)('recovers a worker killed after its task completed, then shuts the team down', async () => {
    await withKilledWorkerTeam(async team => {
      const result = await team.recover('smoke-recover-1');
      expect(result, `${JSON.stringify(result)}\n${await team.diagnostics()}`).toMatchObject({ outcome: 'recovered' });
      // Recovery succeeds only once the replacement shows its idle prompt,
      // not while it is still blocked at startup.
      const [, replacementPid] = await providerPids();
      expect(await stepsOfProvider(replacementPid!), await team.diagnostics()).toContain('idle-prompt');
    });
  }, 300_000);

  it.skipIf(STOP_SCENARIO)('relaunches a replacement that never became ready when recovery is retried under a new request', async () => {
    await withKilledWorkerTeam(async team => {
      // Only the first replacement stalls at its startup banner past the
      // 30 s readiness wait.
      await writeClaudeShim('claude-slow-banner', '120000');
      const failed = await team.recover('smoke-recover-1');
      expect(failed, `${JSON.stringify(failed)}\n${await team.diagnostics()}`)
        .toMatchObject({ outcome: 'failed', error: 'worker_startup_not_ready' });
      const [, stalledPid] = await providerPids();

      await writeClaudeShim();
      // A new request (the default when request_id is omitted) must not
      // confirm the stalled pane as running.
      const retried = await team.recover('smoke-recover-2');
      expect(retried, `${JSON.stringify(retried)}\n${await team.diagnostics()}`).toMatchObject({ outcome: 'recovered' });
      expect(isProcessAlive(stalledPid!)).toBe(false);
      const [, , freshPid] = await providerPids();
      expect(freshPid, await team.diagnostics()).toBeDefined();
      expect(await stepsOfProvider(freshPid!), await team.diagnostics()).toContain('idle-prompt');
    });
  }, 300_000);

  it('wakes omc team wait when a worker with an open task dies', async () => {
    const runtime = await startHoldingTeam();
    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([]);
    const wait = runOmc(['team', 'wait', runtime.teamName, '--json']);

    const isWorkerTwoHolding = (entry: TraceEntry) => entry.step === 'holding' && entry.worker?.endsWith('/worker-2') === true;
    const entries = await waitFor('worker-2 to hold task 2', readTrace, found => found.some(isWorkerTwoHolding), 60_000, traceDiagnostics);
    const killedAt = Date.now();
    process.kill(entries.find(isWorkerTwoHolding)!.pid, 'SIGKILL');

    const outcome = await wait.done;
    expect(Date.now() - killedAt, await traceDiagnostics()).toBeLessThan(30_000);
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(JSON.parse(outcome.stdout.trim())).toMatchObject({
      schema_version: '1.0',
      ok: true,
      team: runtime.teamName,
      reason: 'worker_dead',
      workers: [expect.objectContaining({ worker: 'worker-2', kind: 'dead', task_ids: ['2'] })],
    });
  }, 180_000);

  it('wakes omc team wait with team_closed when shutdown --force runs during the wait', async () => {
    const runtime = await startHoldingTeam();
    expect(runtime.startupFailures, await traceDiagnostics()).toEqual([]);
    const wait = runOmc(['team', 'wait', runtime.teamName, '--json']);
    // The wait writes its waiter record before its first poll, so the shutdown below runs while it waits.
    await waitFor(
      'omc team wait to record itself as the waiter',
      () => readFile(absPath(cwd, TeamPaths.waitState(runtime.teamName)), 'utf8').catch(() => ''),
      state => state.includes('"waiter"'),
      60_000,
    );

    const shutdown = await runOmc(['team', 'shutdown', runtime.teamName, '--force']).done;
    expect(shutdown.code, shutdown.stderr).toBe(0);

    const outcome = await wait.done;
    expect(outcome.code, outcome.stderr).toBe(0);
    expect(JSON.parse(outcome.stdout.trim())).toMatchObject({ ok: true, team: runtime.teamName, reason: 'team_closed' });
    // The wait must not recreate the state that shutdown removed.
    expect(existsSync(absPath(cwd, TeamPaths.root(runtime.teamName)))).toBe(false);
  }, 180_000);
});
