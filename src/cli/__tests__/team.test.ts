import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { execFileSync } from 'child_process';
import { homedir, tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const projectDirs: string[] = [];
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';

// Dead-owner reservations need a start identity valid on the host platform:
// isProcessIdentityDead rejects foreign-platform tokens (e.g. linux:* on win32).
const DEAD_OWNER_START_IDENTITY = process.platform === 'darwin' ? 'darwin:99999:0' : `${process.platform}:99999`;

const mocks = vi.hoisted(() => ({
  shutdownTeamV2: vi.fn(),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
}));

vi.mock('../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../team/runtime-v2.js')>();
  return {
    ...actual,
    shutdownTeamV2: mocks.shutdownTeamV2,
    startTeamV2: mocks.startTeamV2,
    monitorTeamV2: mocks.monitorTeamV2,
  };
});

// The start resolves the agent binary; the test machine may not have Claude Code installed.
vi.mock('../../team/cli-detection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../team/cli-detection.js')>()),
  resolvePreflightBinaryPath: () => ({ path: '/usr/bin/claude' }),
}));

/** A project under the home directory: tmpdir is not a place for OMC state in these tests. */
function makeHomeProject(prefix: string): string {
  const cwd = realpathSync(mkdtempSync(join(homedir(), prefix)));
  execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
  projectDirs.push(cwd);
  return cwd;
}

/** The spend reserved by the teams of a state root, in tokens. */
async function reservedTokensAt(stateRoot: string): Promise<number> {
  const { spendCeilingStatusOf } = await import('../../features/usage-ledger/index.js');
  const status = await spendCeilingStatusOf(stateRoot);
  return status && 'reserved' in status ? status.reserved ?? 0 : 0;
}

function makeProject(prefix: string): string {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
  projectDirs.push(cwd);
  return cwd;
}

describe('team cli', () => {
  let previousCwd: string | undefined;

  function enterProject(prefix: string): string {
    const cwd = makeProject(prefix);
    previousCwd = process.cwd();
    process.chdir(cwd);
    return cwd;
  }

  beforeEach(() => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-team-cli-state-')));
    projectDirs.push(stateDir);
    vi.stubEnv('OMC_STATE_DIR', stateDir);
  });

  afterEach(() => {
    if (previousCwd) process.chdir(previousCwd);
    previousCwd = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mocks.shutdownTeamV2.mockReset();
    mocks.startTeamV2.mockReset();
    mocks.monitorTeamV2.mockReset();
    process.exitCode = 0;
    for (const projectDir of projectDirs.splice(0)) rmSync(projectDir, { recursive: true, force: true });
  });

  it('reserves a start from a subdirectory at the repo root and releases it from the repo root', async () => {
    const { teamCommand } = await import('../commands/team.js');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = makeHomeProject('omc-team-spend-subdir-');
    const subdir = join(root, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_SPEND_CEILING_TOKENS', '1000000');
    vi.stubEnv('OMC_SPEND_LAUNCH_BOUND_TOKENS', '1000');
    mocks.startTeamV2.mockImplementation(async (options: { teamName: string }) => ({
      teamName: options.teamName,
      sessionName: `${options.teamName}:0`,
      instanceId: INSTANCE_ID,
      config: { worker_count: 1 },
      startupFailures: [],
    }));
    previousCwd = process.cwd();

    process.chdir(subdir);
    await teamCommand(['1:claude', 'add a logging line']);
    const teamName = (mocks.startTeamV2.mock.calls[0]?.[0] as { teamName: string } | undefined)?.teamName ?? '';
    expect(teamName).not.toBe('');
    expect(await reservedTokensAt(getOmcRoot(root))).toBeGreaterThan(0);

    // Every directory of a repository has one team state root, so a shutdown from the repo root reaches the team.
    process.chdir(root);
    await teamCommand(['shutdown', teamName]);
    expect(await reservedTokensAt(getOmcRoot(root))).toBe(0);
  });

  it('keeps apart the reservations of two teams of one name started in two repositories', async () => {
    const { teamCommand } = await import('../commands/team.js');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const appRepo = makeHomeProject('omc-team-spend-same-name-app-');
    const libRepo = makeHomeProject('omc-team-spend-same-name-lib-');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_SPEND_CEILING_TOKENS', '1000000');
    vi.stubEnv('OMC_SPEND_LAUNCH_BOUND_TOKENS', '1000');
    mocks.startTeamV2.mockImplementation(async (options: { teamName: string }) => ({
      teamName: options.teamName,
      sessionName: `${options.teamName}:0`,
      instanceId: INSTANCE_ID,
      config: { worker_count: 1 },
      startupFailures: [],
    }));
    previousCwd = process.cwd();

    process.chdir(appRepo);
    await teamCommand(['1:claude', 'add a logging line']);
    const oneTeam = await reservedTokensAt(getOmcRoot(appRepo));
    process.chdir(libRepo);
    await teamCommand(['1:claude', 'add a logging line']);
    const teamNames = mocks.startTeamV2.mock.calls.map((call) => (call[0] as { teamName: string }).teamName);
    expect(teamNames).toHaveLength(2);
    expect(teamNames[1]).toBe(teamNames[0]);
    expect(oneTeam).toBeGreaterThan(0);
    expect(await reservedTokensAt(getOmcRoot(libRepo))).toBe(oneTeam);

    process.chdir(appRepo);
    await teamCommand(['shutdown', teamNames[0]]);
    expect(await reservedTokensAt(getOmcRoot(appRepo))).toBe(0);
    expect(await reservedTokensAt(getOmcRoot(libRepo))).toBe(oneTeam);
  });

  it('team shutdown handles nonexistent team gracefully and exits 0', async () => {
    const { teamCommand } = await import('../commands/team.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    enterProject('omc-team-cli-nonexistent-shutdown-');
    process.exitCode = 0;

    await teamCommand(['shutdown', 'nonexistent-team']);

    expect(logSpy).toHaveBeenCalledWith('No team state found for nonexistent-team');
    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
    expect(mocks.shutdownTeamV2).not.toHaveBeenCalled();
  });

  it('team shutdown from a fresh shell keeps the active reservation after the start CLI exited', async () => {
    const { teamCommand } = await import('../commands/team.js');
    const {
      assertTeamInstanceUnderLock,
      reserveTeamInstance,
      withTeamInstanceLifecycleLock,
    } = await import('../../team/team-instance.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cwd = enterProject('omc-team-cli-active-reservation-');
    process.exitCode = 0;
    const teamName = 'active-team';

    // `omc team start`: reserve, write the identity-bearing config, activate.
    const reservation = await reserveTeamInstance({ teamName, cwd, instanceId: INSTANCE_ID });
    mkdirSync(reservation.state_root, { recursive: true });
    writeFileSync(join(reservation.state_root, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: INSTANCE_ID,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }));
    // The start CLI owns the reservation and exits once the team is active,
    // so a later shutdown sees an active reservation with a dead owner.
    writeFileSync(reservation.reservation_path, JSON.stringify({
      ...reservation,
      phase: 'active',
      owner: { ...reservation.owner, pid: 99999, process_started_at: DEAD_OWNER_START_IDENTITY },
    }));

    // shutdownTeamV2 first asserts the instance reservation under the
    // lifecycle lock; run that authority step and stop before tmux effects.
    mocks.shutdownTeamV2.mockImplementation(async (name: string, dir: string, options: { instanceId: string }) => {
      await withTeamInstanceLifecycleLock(dir, name, () =>
        assertTeamInstanceUnderLock({ teamName: name, cwd: dir, instanceId: options.instanceId }));
      return { outcome: 'cleaned' };
    });

    await teamCommand(['shutdown', teamName]);

    expect(errorSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
    expect(mocks.shutdownTeamV2).toHaveBeenCalledTimes(1);
    expect(mocks.shutdownTeamV2).toHaveBeenCalledWith(teamName, cwd, expect.objectContaining({ instanceId: INSTANCE_ID }));
    expect(logSpy).toHaveBeenCalledWith(`Team shutdown complete: ${teamName}`);
    expect(existsSync(reservation.reservation_path)).toBe(true);
  });

  it('cleanupStaleReservations removes dead-owner reservation but NOT live-owner reservation', async () => {
    const { cleanupStaleReservations } = await import('../../team/runtime-v2.js');
    const { currentProcessStartIdentity } = await import('../../team/team-owner-epoch.js');
    const { teamInstanceLifecycleLockPath } = await import('../../team/team-instance.js');
    const { TeamPaths, teamWorkspaceHash, canonicalTeamStatePath, canonicalTeamStateRoot } = await import('../../team/state-paths.js');
    const { mkdir, writeFile } = await import('fs/promises');
    const { join } = await import('path');

    const cwd = makeProject('omc-team-cli-stale-reservation-');
    const teamName = 'stale-test-team';
    const workspaceHash = teamWorkspaceHash(cwd, teamName);
    const reservationPath = canonicalTeamStatePath(cwd, TeamPaths.teamInstanceReservation(workspaceHash, teamName));
    const currentIdentity = currentProcessStartIdentity(process.pid);

    // Create directory for reservation
    await mkdir(join(reservationPath, '..'), { recursive: true });

    // Test 1: Dead-owner reservation should be removed
    const deadOwnerRes = {
      schema_version: 1,
      kind: 'team-instance-reservation',
      instance_id: '11111111-1111-4111-8111-111111111111',
      team_name: teamName,
      cwd,
      workspace_hash: workspaceHash,
      state_root: canonicalTeamStateRoot(cwd, teamName),
      phase: 'pending' as const,
      owner: {
        pid: 99999, // Dead PID (guaranteed to be unavailable)
        process_started_at: DEAD_OWNER_START_IDENTITY, // Valid format for this platform
        nonce: 'test-nonce',
      },
      reservation_path: reservationPath,
      lifecycle_lock_path: teamInstanceLifecycleLockPath(cwd, teamName),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await writeFile(reservationPath, JSON.stringify(deadOwnerRes));
    await cleanupStaleReservations(teamName, cwd);
    // Dead-owner reservation should be gone
    expect(existsSync(reservationPath)).toBe(false);

    // Test 2: Live-owner reservation should NOT be removed
    const currentOwnerRes = { ...deadOwnerRes, owner: { pid: process.pid, process_started_at: currentIdentity, nonce: 'nonce' } };
    await writeFile(reservationPath, JSON.stringify(currentOwnerRes));
    await cleanupStaleReservations(teamName, cwd);
    // Live-owner reservation should remain
    expect(existsSync(reservationPath)).toBe(true);

    // Test 3: Active reservation should NOT be removed even when its owner (the exited start CLI) is dead
    await writeFile(reservationPath, JSON.stringify({ ...deadOwnerRes, phase: 'active' }));
    await cleanupStaleReservations(teamName, cwd);
    expect(existsSync(reservationPath)).toBe(true);
  });

  it('cleanupStaleReservations keeps a dead-owner pending reservation whose state root is not empty', async () => {
    const { cleanupStaleReservations } = await import('../../team/runtime-v2.js');
    const { teamInstanceLifecycleLockPath } = await import('../../team/team-instance.js');
    const { TeamPaths, teamWorkspaceHash, canonicalTeamStatePath, canonicalTeamStateRoot } = await import('../../team/state-paths.js');
    const { mkdir, writeFile } = await import('fs/promises');
    const { join } = await import('path');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cwd = makeProject('omc-team-cli-stale-nonempty-root-');
    const teamName = 'stale-nonempty-team';
    const workspaceHash = teamWorkspaceHash(cwd, teamName);
    const reservationPath = canonicalTeamStatePath(cwd, TeamPaths.teamInstanceReservation(workspaceHash, teamName));
    const stateRoot = canonicalTeamStateRoot(cwd, teamName);
    const stateConfigPath = join(stateRoot, 'config.json');

    await mkdir(join(reservationPath, '..'), { recursive: true });
    // Team state exists under the reserved root: the reservation is the only instance authority.
    await mkdir(stateRoot, { recursive: true });
    await writeFile(stateConfigPath, JSON.stringify({ name: teamName }));

    await writeFile(reservationPath, JSON.stringify({
      schema_version: 1,
      kind: 'team-instance-reservation',
      instance_id: INSTANCE_ID,
      team_name: teamName,
      cwd,
      workspace_hash: workspaceHash,
      state_root: stateRoot,
      phase: 'pending',
      owner: {
        pid: 99999,
        process_started_at: DEAD_OWNER_START_IDENTITY,
        nonce: 'test-nonce',
      },
      reservation_path: reservationPath,
      lifecycle_lock_path: teamInstanceLifecycleLockPath(cwd, teamName),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }));

    await cleanupStaleReservations(teamName, cwd);

    expect(existsSync(reservationPath)).toBe(true);
    expect(existsSync(stateConfigPath)).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('failed_startup_root_not_empty'));
  });

  it('cleanupStaleReservations removes a dead-owner pending reservation together with its empty state root', async () => {
    const { cleanupStaleReservations } = await import('../../team/runtime-v2.js');
    const { teamInstanceLifecycleLockPath } = await import('../../team/team-instance.js');
    const { TeamPaths, teamWorkspaceHash, canonicalTeamStatePath, canonicalTeamStateRoot } = await import('../../team/state-paths.js');
    const { mkdir, writeFile } = await import('fs/promises');
    const { join } = await import('path');

    const cwd = makeProject('omc-team-cli-stale-empty-root-');
    const teamName = 'stale-empty-team';
    const workspaceHash = teamWorkspaceHash(cwd, teamName);
    const reservationPath = canonicalTeamStatePath(cwd, TeamPaths.teamInstanceReservation(workspaceHash, teamName));
    const stateRoot = canonicalTeamStateRoot(cwd, teamName);

    await mkdir(join(reservationPath, '..'), { recursive: true });
    // A failed start left an empty state root behind: nothing else holds authority over it.
    await mkdir(stateRoot, { recursive: true });

    await writeFile(reservationPath, JSON.stringify({
      schema_version: 1,
      kind: 'team-instance-reservation',
      instance_id: INSTANCE_ID,
      team_name: teamName,
      cwd,
      workspace_hash: workspaceHash,
      state_root: stateRoot,
      phase: 'pending',
      owner: {
        pid: 99999,
        process_started_at: DEAD_OWNER_START_IDENTITY,
        nonce: 'test-nonce',
      },
      reservation_path: reservationPath,
      lifecycle_lock_path: teamInstanceLifecycleLockPath(cwd, teamName),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }));

    await cleanupStaleReservations(teamName, cwd);

    expect(existsSync(reservationPath)).toBe(false);
    expect(existsSync(stateRoot)).toBe(false);
  });

  /** A parent folder with an .omc-workspace marker that is not a git repository, with one git repository per name. */
  function makeWorkspace(repoNames: string[]): string {
    const workspace = realpathSync.native(mkdtempSync(join(homedir(), 'omc-team-workspace-')));
    projectDirs.push(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '');
    for (const name of repoNames) {
      const repo = join(workspace, name);
      mkdirSync(repo);
      execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
      execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'init'], {
        cwd: repo,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'omc test',
          GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
          GIT_COMMITTER_NAME: 'omc test',
          GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
        },
      });
    }
    return workspace;
  }

  it('parses --repos into a list of folder names and leaves the key out without it', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    expect(parseTeamArgs(['--repos', 'backend, frontend', '1:claude', 'add a logging line']).repos).toEqual(['backend', 'frontend']);
    expect(Object.keys(parseTeamArgs(['1:claude', 'add a logging line']))).not.toContain('repos');
  });

  it('refuses --repos without a value with the usage line', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    const usage = 'Usage: omc team --repos <dir,dir> [N:agent-type[:role]] "<task description>"';
    expect(() => parseTeamArgs(['1:claude', 'add a logging line', '--repos'])).toThrow(usage);
    expect(() => parseTeamArgs(['--repos', '--json', '1:claude', 'add a logging line'])).toThrow(usage);
  });

  it('parses a host and an optional workspace on each worker spec, in worker order', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    const parsed = parseTeamArgs(['1:claude,1:codex@build:/srv/app', 'add a logging line']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude' },
      { agentType: 'codex', host: { name: 'build', workspace: '/srv/app' } },
    ]);
  });

  it('gives every worker of a count the host, with the default agent type when none is named', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    const parsed = parseTeamArgs(['2@build', 'add a logging line']);
    expect(parsed.agentTypes).toEqual(['claude', 'claude']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude', host: { name: 'build' } },
      { agentType: 'claude', host: { name: 'build' } },
    ]);
    expect(parsed.workerSpecs[0]?.host).not.toHaveProperty('workspace');
  });

  it('refuses a host spec that does not parse instead of taking it as the task', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    expect(() => parseTeamArgs(['1@build:', 'add a logging line'])).toThrow('Invalid worker spec "1@build:"');
    expect(() => parseTeamArgs(['1:codex@', 'add a logging line'])).toThrow('Invalid worker spec "1:codex@"');
    expect(() => parseTeamArgs(['1:codex@build:srv/app', 'add a logging line'])).toThrow('Invalid worker spec "1:codex@build:srv/app"');
  });

  it('keeps a task that mentions an e-mail address as task text', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    const parsed = parseTeamArgs(['1@example.com reported the login bug, fix it']);
    expect(parsed.explicitWorkerSpec).toBe(false);
    expect(parsed.task).toBe('1@example.com reported the login bug, fix it');
  });

  it('leaves the host out of worker specs without an @host', async () => {
    const { parseTeamArgs } = await import('../commands/team.js');
    const parsed = parseTeamArgs(['1:claude,1:codex', 'add a logging line']);
    expect(parsed.workerSpecs.every((spec) => !('host' in spec))).toBe(true);
  });

  it('shows a host example in the help', async () => {
    const { teamCommand } = await import('../commands/team.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await teamCommand(['--help']);
    const logged = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain('omc team 1:claude,1:codex@build "fix the login tests"');
  });

  it('gives the start the repositories named by --repos in a workspace folder', async () => {
    const { teamCommand } = await import('../commands/team.js');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const workspace = makeWorkspace(['backend', 'frontend']);
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_SPEND_CEILING_TOKENS', '1000000');
    vi.stubEnv('OMC_SPEND_LAUNCH_BOUND_TOKENS', '1000');
    mocks.startTeamV2.mockImplementation(async (options: { teamName: string }) => ({
      teamName: options.teamName,
      sessionName: `${options.teamName}:0`,
      instanceId: INSTANCE_ID,
      config: { worker_count: 1 },
      startupFailures: [],
    }));
    previousCwd = process.cwd();

    process.chdir(workspace);
    await teamCommand(['--repos', 'backend,frontend', '1:claude', 'add a logging line']);
    const options = mocks.startTeamV2.mock.calls[0]?.[0] as { repos?: string[] } | undefined;
    expect(options?.repos).toEqual(['backend', 'frontend']);
  });

  it('starts without a repos key when --repos is not given', async () => {
    const { teamCommand } = await import('../commands/team.js');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const workspace = makeWorkspace([]);
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_SPEND_CEILING_TOKENS', '1000000');
    vi.stubEnv('OMC_SPEND_LAUNCH_BOUND_TOKENS', '1000');
    mocks.startTeamV2.mockImplementation(async (options: { teamName: string }) => ({
      teamName: options.teamName,
      sessionName: `${options.teamName}:0`,
      instanceId: INSTANCE_ID,
      config: { worker_count: 1 },
      startupFailures: [],
    }));
    previousCwd = process.cwd();

    process.chdir(workspace);
    await teamCommand(['1:claude', 'add a logging line']);
    const options = mocks.startTeamV2.mock.calls[0]?.[0] as object | undefined;
    expect(options).toBeDefined();
    expect(Object.keys(options ?? {})).not.toContain('repos');
  });

  it('shows a remote worker with its host and folder in the dry run, and starts nothing', async () => {
    const { teamCommand } = await import('../commands/team.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    enterProject('omc-team-cli-dry-run-host-');
    const registry = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-cli-registry-')));
    projectDirs.push(registry);
    writeFileSync(join(registry, 'ssh-hosts.json'), JSON.stringify([{ name: 'build', host: 'build.example.com' }]));
    // A fake ssh on PATH records any call. The dry run must leave the marker absent.
    const fakeBin = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-cli-fake-ssh-')));
    projectDirs.push(fakeBin);
    const marker = join(fakeBin, 'ssh-called');
    writeFileSync(join(fakeBin, 'ssh'), `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(join(fakeBin, 'ssh'), 0o755);
    vi.stubEnv('OMC_HOME', registry);
    vi.stubEnv('PATH', `${fakeBin}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('OMC_RUNTIME_V2', '1');

    await teamCommand(['--dry-run', '--json', '1:claude,1:codex@build:/srv/app', 'add a logging line']);

    const preview = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { configured_agents: Array<Record<string, unknown>> };
    expect(preview.configured_agents).toEqual([
      expect.objectContaining({ worker: 'worker-1', agent_type: 'claude' }),
      expect.objectContaining({ worker: 'worker-2', agent_type: 'codex', host: 'build', workspace: '/srv/app', binary_path: null }),
    ]);
    expect(preview.configured_agents[0]).not.toHaveProperty('host');
    expect(mocks.startTeamV2).not.toHaveBeenCalled();
    // The fake ssh is a shell script, so only POSIX hosts can run it.
    if (process.platform !== 'win32') expect(existsSync(marker)).toBe(false);
  });

  it('passes the host of each remote worker to the start, by worker order', async () => {
    const { teamCommand } = await import('../commands/team.js');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    enterProject('omc-team-cli-start-host-');
    const registry = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-cli-registry-')));
    projectDirs.push(registry);
    writeFileSync(join(registry, 'ssh-hosts.json'), JSON.stringify([{ name: 'build', host: 'build.example.com' }]));
    vi.stubEnv('OMC_HOME', registry);
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_SPEND_CEILING_TOKENS', '1000000');
    vi.stubEnv('OMC_SPEND_LAUNCH_BOUND_TOKENS', '1000');
    mocks.startTeamV2.mockImplementation(async (options: { teamName: string }) => ({
      teamName: options.teamName,
      sessionName: `${options.teamName}:0`,
      instanceId: INSTANCE_ID,
      config: { worker_count: 2 },
      startupFailures: [],
    }));

    await teamCommand(['1:claude,1:claude@build:/srv/app', 'add a logging line']);

    const options = mocks.startTeamV2.mock.calls[0]?.[0] as { workerHosts?: unknown } | undefined;
    expect(options?.workerHosts).toEqual([undefined, { name: 'build', workspace: '/srv/app' }]);
  });
});
