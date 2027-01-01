import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildContainerRemoveArgv,
  buildContainerRunArgv,
  containerForwardedEnv,
  containerNameFor,
  containerNoPromptEnv,
  containerRuntimeOfDescriptor,
  readContainerTeamConfig,
  resolveExecutionBackend,
} from '../container-launch.js';
import {
  buildLaunchArgs,
  buildValidatedWorkerLaunchDescriptor,
  buildWorkerArgv,
  clearResolvedPathCache,
  hostLaunchBinary,
  removeWorkerContainer,
  validateWorkerLaunchDescriptor,
} from '../model-contract.js';
import { assertHostRecordedLaunch, forgetContainerLaunches, recordContainerLaunch } from '../container-launch-record.js';
import { teamStateRoot } from '../state-paths.js';
import type { WorkerLaunchDescriptor } from '../types.js';
import { rollbackStartedNativeWorktreeStartup } from '../runtime-v2.js';

// Fake `docker` on PATH. It is not placed under the system temp dir, which the CLI path check refuses.
const ROOT = mkdtempSync(join(process.cwd(), '.container-launch-test-'));
const FAKE_BIN = join(ROOT, 'bin');
const LOG = join(ROOT, 'docker.log');
const SKIP_ON_WINDOWS = process.platform === 'win32';

const FAKE_DOCKER = `#!/bin/sh
{ printf '%s\\n' "$@"; echo '---'; } >> "$FAKE_DOCKER_LOG"
if [ "$1" = "image" ] && [ "$FAKE_IMAGE_MISSING" = "1" ]; then exit 1; fi
if [ "$1" = "rm" ] && [ "$FAKE_RM_MISSING" = "1" ]; then echo "Error: No such container: x" >&2; exit 1; fi
if [ "$1" = "rm" ] && [ "$FAKE_RM_FAIL" = "1" ]; then echo "boom" >&2; exit 2; fi
exit 0
`;

function dockerCalls(): string[][] {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, 'utf8')
    .split('---\n')
    .map((chunk) => chunk.split('\n').filter((line) => line !== ''))
    .filter((call) => call.length > 0);
}

const CONFIG = {
  teamName: 't1',
  workerName: 'worker-1',
  cwd: '/w/t1',
  leaderCwd: '/w/t1',
  resolvedBinaryPath: '/usr/bin/claude',
};

const CONTAINER_ENV = {
  OMC_TEAM_EXECUTION_BACKEND: 'docker',
  OMC_TEAM_CONTAINER_IMAGE: 'img:1',
  OMC_TEAM_CONTAINER_ENV: 'ANTHROPIC_API_KEY',
};

describe.skipIf(SKIP_ON_WINDOWS)('team container launch', () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeAll(() => {
    mkdirSync(FAKE_BIN, { recursive: true });
    for (const runtime of ['docker', 'podman']) {
      writeFileSync(join(FAKE_BIN, runtime), FAKE_DOCKER);
      chmodSync(join(FAKE_BIN, runtime), 0o755);
    }
  });

  afterAll(() => {
    rmSync(ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.PATH = [FAKE_BIN, process.env.PATH ?? ''].join(delimiter);
    process.env.FAKE_DOCKER_LOG = LOG;
    rmSync(LOG, { force: true });
    clearResolvedPathCache();
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    clearResolvedPathCache();
  });

  describe('backend selection and config', () => {
    it('selects the host backend when unset and rejects unknown values', () => {
      expect(resolveExecutionBackend({})).toBe('host');
      expect(resolveExecutionBackend({ OMC_TEAM_EXECUTION_BACKEND: 'podman' })).toBe('podman');
      expect(() => resolveExecutionBackend({ OMC_TEAM_EXECUTION_BACKEND: 'kubernetes' })).toThrow(
        'Invalid OMC_TEAM_EXECUTION_BACKEND',
      );
    });

    it('fails closed without an image or with an invalid variable name', () => {
      expect(() => readContainerTeamConfig({})).toThrow('team_container_unavailable');
      expect(() => readContainerTeamConfig({ OMC_TEAM_CONTAINER_IMAGE: 'img:1', OMC_TEAM_CONTAINER_ENV: 'A-B' }))
        .toThrow('team_container_unavailable');
      expect(() => readContainerTeamConfig({ OMC_TEAM_CONTAINER_IMAGE: 'img:1', OMC_TEAM_CONTAINER_MOUNTS: 'relative/dir' }))
        .toThrow('team_container_unavailable');
    });

    it('forwards only the names listed in OMC_TEAM_CONTAINER_ENV and only with a container backend', () => {
      const env = { ...CONTAINER_ENV, ANTHROPIC_API_KEY: 'sekret123', OTHER: 'x' };
      expect(containerForwardedEnv(env)).toEqual({ ANTHROPIC_API_KEY: 'sekret123' });
      expect(containerForwardedEnv({ ...env, OMC_TEAM_EXECUTION_BACKEND: 'host' })).toEqual({});
    });
  });

  describe('provider flags and attested runtime', () => {
    it('keeps the cursor flags after the image in a container launch', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('cursor', CONFIG, [], env);
      expect(descriptor.args[0]).toBe('run');
      const agent = descriptor.args.indexOf('cursor-agent');
      expect(agent).toBeGreaterThan(0);
      expect(descriptor.args.slice(0, agent)).not.toContain('--force');
      expect(descriptor.args.slice(0, agent)).not.toContain('--trust');
      expect(descriptor.args.slice(agent + 1)).toEqual(expect.arrayContaining(['--force', '--trust']));
    });

    it('puts the cursor flags first on a host launch', () => {
      const descriptor = validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'cursor',
        model: null,
        binary: '/usr/bin/cursor-agent',
        args: ['-p', 'hi', '--force'],
      });
      expect(descriptor.args).toEqual(['--force', '--trust', '-p', 'hi']);
    });

    it('attests the container runtime, not the provider, when the team runs in containers', () => {
      expect(hostLaunchBinary('/usr/bin/cursor-agent', { ...process.env, ...CONTAINER_ENV })).toBe(join(FAKE_BIN, 'docker'));
      expect(hostLaunchBinary('/usr/bin/cursor-agent', {})).toBe('/usr/bin/cursor-agent');
    });
  });

  describe('run argv', () => {
    it('builds a read-write worktree, a tmpfs /tmp and the provider name first', () => {
      const argv = buildContainerRunArgv({
        name: containerNameFor('t1', 'worker-1', '/w/t1'),
        runtime: 'docker',
        image: 'img:1',
        workspace: '/w/t1',
        stateRoot: teamStateRoot('/w/t1', 't1'),
        envNames: ['ANTHROPIC_API_KEY'],
        mounts: [],
        maskGit: false,
        uid: 1000,
        gid: 1000,
        tty: true,
        providerArgv: ['claude', '--model', 'x'],
      });
      expect(argv.slice(0, 2)).toEqual(['run', '--rm']);
      expect(argv).toEqual(expect.arrayContaining([
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--init',
        '--name', containerNameFor('t1', 'worker-1', '/w/t1'), '--user', '1000:1000', '--tmpfs', '/tmp',
        '-i', '-t', '-v', '/w/t1:/w/t1:rw', '-w', '/w/t1', '-e', 'ANTHROPIC_API_KEY',
        '-v', `${teamStateRoot('/w/t1', 't1')}:${teamStateRoot('/w/t1', 't1')}:rw`,
      ]));
      expect(argv).not.toContain('--userns=keep-id');
      expect(argv.slice(-4)).toEqual(['img:1', 'claude', '--model', 'x']);
    });

    it('refuses a workspace or git directory with a colon or comma, which would break the mount spec', () => {
      const options = {
        name: 'n', runtime: 'docker' as const, image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
        envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, tty: false, providerArgv: ['claude'],
      };
      expect(() => buildContainerRunArgv({ ...options, workspace: '/w/a:b' })).toThrow('team_container_unavailable');
      expect(() => buildContainerRunArgv({ ...options, workspace: '/w/a,b' })).toThrow('team_container_unavailable');
      expect(() => buildContainerRunArgv({ ...options, gitCommonDir: '/w/t1/.git:x' })).toThrow('team_container_unavailable');
      expect(() => buildContainerRunArgv({ ...options, gitCommonDir: '/w/t1/.git,x', maskGit: true }))
        .toThrow('team_container_unavailable');
    });

    it('takes a Windows drive path as the workspace source only when the mount point is another path', () => {
      const options = {
        name: 'n', runtime: 'docker' as const, image: 'img:1', workspace: 'C:\\w\\clone',
        envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, tty: false, providerArgv: ['sleep'],
      };
      expect(buildContainerRunArgv({ ...options, mountPoint: '/workspace' }))
        .toEqual(expect.arrayContaining(['-v', 'C:\\w\\clone:/workspace:rw', '-w', '/workspace']));
      expect(() => buildContainerRunArgv(options)).toThrow('team_container_unavailable');
      expect(() => buildContainerRunArgv({ ...options, mountPoint: '/a:b' })).toThrow('team_container_unavailable');
      expect(() => buildContainerRunArgv({ ...options, workspace: 'C:\\w\\a:b', mountPoint: '/workspace' }))
        .toThrow('team_container_unavailable');
    });

    it('masks git with an empty read-only tmpfs and adds read-only mounts and a network', () => {
      const argv = buildContainerRunArgv({
        name: 'n', runtime: 'docker', image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
        gitCommonDir: '/w/t1/.git', envNames: [], mounts: ['/opt/models'], maskGit: true, network: 'omc-net',
        uid: 1, gid: 1, tty: false, providerArgv: ['claude'],
      });
      expect(argv).toEqual(expect.arrayContaining([
        '--tmpfs', '/w/t1/.git:ro,noexec,nosuid,size=1m',
        '-v', '/opt/models:/opt/models:ro',
        '--network', 'omc-net',
      ]));
      expect(argv).not.toContain('/w/t1/.git:/w/t1/.git:rw');
    });

    it('mounts the worktree .git file read-only over the writable workspace only when git is masked', () => {
      const options = {
        name: 'n', runtime: 'docker' as const, image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
        gitCommonDir: '/repo/.git', gitPointer: '/w/t1/.git', envNames: [], mounts: [], uid: 1, gid: 1, tty: false,
        providerArgv: ['claude'],
      };
      const masked = buildContainerRunArgv({ ...options, maskGit: true });
      const pointerMount = masked.indexOf('/w/t1/.git:/w/t1/.git:ro');
      expect(pointerMount).toBeGreaterThan(masked.indexOf('/w/t1:/w/t1:rw'));
      expect(masked[pointerMount - 1]).toBe('-v');
      expect(buildContainerRunArgv({ ...options, maskGit: false })).not.toContain('/w/t1/.git:/w/t1/.git:ro');
      expect(buildContainerRunArgv({ ...options, maskGit: true, gitPointer: undefined })).not.toContain('/w/t1/.git:/w/t1/.git:ro');
    });

    it('rollback removes every started container, then reports cleanup failure with the start error as cause', async () => {
      const cwd = join(ROOT, 'rollback-repo');
      const env = { ...process.env, ...CONTAINER_ENV };
      const first = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd, leaderCwd: cwd }, [], env);
      const second = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd, leaderCwd: cwd, workerName: 'worker-2' }, [], env);
      process.env.FAKE_RM_FAIL = '1';
      const startError = new Error('start_failed');
      const thrown = await rollbackStartedNativeWorktreeStartup({
        teamName: 't1',
        cwd,
        cause: startError,
        sessionName: 'omc-team-t1',
        workerPaneIds: [],
        sessionMode: 'split-pane',
        startedContainers: [
          { workerName: 'worker-1', descriptor: first },
          { workerName: 'worker-2', descriptor: second },
        ],
        instance: {} as never,
      }).then(() => null, (error: unknown) => error);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe('worker_cleanup_incomplete');
      expect((thrown as Error & { cause?: unknown }).cause).toBe(startError);
      expect(dockerCalls().filter((call) => call[0] === 'rm')).toEqual([
        ['rm', '-f', containerNameFor('t1', 'worker-1', cwd)],
        ['rm', '-f', containerNameFor('t1', 'worker-2', cwd)],
      ]);
      const evidence = JSON.parse(readFileSync(join(teamStateRoot(cwd, 't1'), 'startup-failure.json'), 'utf8'));
      expect(evidence.error).toBe('start_failed');
      expect(evidence.rollback_error).toBe(
        'worker_cleanup_incomplete:worker-1:container_remove_failed; worker_cleanup_incomplete:worker-2:container_remove_failed',
      );
    });

    it('attempts the cleanup of every launched worker when the cleanup of the first one fails', async () => {
      const cwd = join(ROOT, 'rollback-repo');
      const startError = new Error('start_failed');
      // Neither worker has a launch attempt id, so each cleanup is refused before any tmux call. The refusal is recorded and the next worker is still attempted.
      const thrown = await rollbackStartedNativeWorktreeStartup({
        teamName: 't2',
        cwd,
        cause: startError,
        sessionName: 'omc-team-t2',
        workerPaneIds: ['%1', '%2'],
        sessionMode: 'split-pane',
        launchedWorkers: [
          { name: 'worker-1', paneId: '%1', provider: 'claude' },
          { name: 'worker-2', paneId: '%2', provider: 'claude' },
        ],
        startedContainers: [],
        instance: {} as never,
      }).then(() => null, (error: unknown) => error);
      expect((thrown as Error).message).toBe('worker_cleanup_incomplete');
      expect((thrown as Error & { cause?: unknown }).cause).toBe(startError);
      const evidence = JSON.parse(readFileSync(join(teamStateRoot(cwd, 't2'), 'startup-failure.json'), 'utf8'));
      expect(evidence.rollback_error).toBe(
        'worker_cleanup_incomplete:worker-1:missing_launch_attempt_id; worker_cleanup_incomplete:worker-2:missing_launch_attempt_id',
      );
    });

    it('builds the removal argv from the deterministic name', () => {
      expect(buildContainerRemoveArgv(containerNameFor('t1', 'worker-2', '/w/t1'))).toEqual([
        'rm', '-f', containerNameFor('t1', 'worker-2', '/w/t1'),
      ]);
    });
  });

  describe('launch descriptor', () => {
    it('runs the provider through docker run with the contract name, not a host path', () => {
      // The leader directory is outside git, so the state root falls back to the home directory unless OMC_STATE_DIR is set.
      delete process.env.OMC_STATE_DIR;
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      expect(descriptor.binary).toBe(join(FAKE_BIN, 'docker'));
      expect(descriptor.args.slice(0, 2)).toEqual(['run', '--rm']);
      expect(descriptor.args).toEqual(expect.arrayContaining([
        '--cap-drop', 'ALL', '-v', '/w/t1:/w/t1:rw', '-e', 'ANTHROPIC_API_KEY',
      ]));
      const imageAt = descriptor.args.indexOf('img:1');
      expect(descriptor.args.slice(imageAt)).toEqual(['img:1', 'claude', ...buildLaunchArgs('claude', CONFIG)]);
      // The only argument that names the home directory is the read-write mount of the team state root. The container
      // needs it for the startup trigger, the inbox and `omc team api`. Any other argument with the home directory fails here.
      const stateRoot = teamStateRoot('/w/t1', 't1');
      expect(descriptor.args.filter((arg) => arg.includes(homedir()))).toEqual([`${stateRoot}:${stateRoot}:rw`]);
      expect(containerRuntimeOfDescriptor(descriptor, containerNameFor('t1', 'worker-1', '/w/t1'))).toBe('docker');
      expect(descriptor.args).toEqual(expect.arrayContaining(['-i', '-t']));
    });

    it('keeps the secret value out of the launch descriptor and argv', () => {
      const env = { ...process.env, ...CONTAINER_ENV, ANTHROPIC_API_KEY: 'sekret123' };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      expect(JSON.stringify(descriptor)).not.toContain('sekret123');
      expect(descriptor.args).not.toContain('sekret123');
    });

    it('forwards the worker identity by name, never with a value in argv', () => {
      const env = { ...process.env, ...CONTAINER_ENV, OMC_TEAM_WORKER: 't1/worker-1' };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      const flag = descriptor.args.indexOf('OMC_TEAM_WORKER');
      expect(flag).toBeGreaterThan(0);
      expect(descriptor.args[flag - 1]).toBe('-e');
      expect(flag).toBeLessThan(descriptor.args.indexOf('img:1'));
      expect(descriptor.args.join('\n')).not.toContain('t1/worker-1');
    });

    it('forwards each identity and path name once, deduplicated against OMC_TEAM_CONTAINER_ENV, never with a value', () => {
      const env = {
        ...process.env,
        ...CONTAINER_ENV,
        OMC_TEAM_CONTAINER_ENV: 'OMC_TEAM_WORKER,ANTHROPIC_API_KEY',
        OMC_TEAM_WORKER: 't1/worker-1',
        OMC_TEAM_NAME: 't1',
        OMC_TEAM_ROLE: 'executor',
        OMC_TEAM_STATE_ROOT: '/w/t1/.omc/state/team/t1',
      };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      const runArgs = descriptor.args.slice(0, descriptor.args.indexOf('img:1'));
      for (const name of ['OMC_TEAM_WORKER', 'OMC_TEAM_NAME', 'OMC_WORKER_AGENT_TYPE', 'OMC_TEAM_ROLE', 'OMC_TEAM_STATE_ROOT', 'OMC_WORKER_LAUNCH_ATTEMPT_ID', 'ANTHROPIC_API_KEY']) {
        expect(runArgs.filter((arg, index) => arg === name && runArgs[index - 1] === '-e'), name).toHaveLength(1);
      }
      expect(descriptor.args.some((arg) => arg.includes('OMC_TEAM_STATE_ROOT='))).toBe(false);
      expect(runArgs.filter((arg, index) => arg === 'OMC_TEAM_IN_CONTAINER=1' && runArgs[index - 1] === '-e')).toHaveLength(1);
    });

    it('forwards an opt-out only when it is set to 0, because a bare -e NAME would unset the one of the image', () => {
      const argsWith = (env: Record<string, string>) => buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], { PATH: process.env.PATH, ...CONTAINER_ENV, ...env }).args;
      for (const name of ['OMC_PRESERVE_DIRTY', 'OMC_AUTO_CHECKPOINT', 'OMC_TEAM_WORKER_NOTIFY']) {
        expect(argsWith({ [name]: '0' }).filter((arg) => arg === name)).toHaveLength(1);
        expect(argsWith({ [name]: '1' })).not.toContain(name);
        expect(argsWith({})).not.toContain(name);
      }
    });

    it('forwards the team worker reports switch only at 1, by name and never with a value', () => {
      const argsWith = (value: string | undefined) => buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], {
        PATH: process.env.PATH,
        ...CONTAINER_ENV,
        ...(value === undefined ? {} : { OMC_TEAM_WORKER_REPORTS: value }),
      }).args;
      expect(argsWith('1').filter((arg) => arg === 'OMC_TEAM_WORKER_REPORTS')).toHaveLength(1);
      expect(argsWith('1').join('\n')).not.toContain('OMC_TEAM_WORKER_REPORTS=');
      for (const value of [undefined, '', '0', 'true']) {
        expect(argsWith(value)).not.toContain('OMC_TEAM_WORKER_REPORTS');
      }
    });

    it('writes the git directory read-write at the same path so workers can commit', () => {
      const repo = join(ROOT, 'repo');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd: repo, leaderCwd: repo }, [], env);
      expect(descriptor.args).toEqual(expect.arrayContaining(['-v', `${repo}/.git:${repo}/.git:rw`]));
    });

    it('fails closed when the image is missing, without starting a container', () => {
      process.env.FAKE_IMAGE_MISSING = '1';
      const env = { ...process.env, ...CONTAINER_ENV };
      expect(() => buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env))
        .toThrow('team_container_unavailable');
      expect(dockerCalls()).toEqual([['image', 'inspect', 'img:1']]);
    });

    it('fails closed without an image variable and without calling the runtime', () => {
      const env: NodeJS.ProcessEnv = { ...process.env, OMC_TEAM_EXECUTION_BACKEND: 'docker' };
      delete env.OMC_TEAM_CONTAINER_IMAGE;
      expect(() => buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env))
        .toThrow('team_container_unavailable');
      expect(dockerCalls()).toEqual([]);
    });

    it('fails closed when the runtime binary is not on PATH', () => {
      process.env.PATH = join(ROOT, 'no-such-dir');
      const env = { ...process.env, ...CONTAINER_ENV };
      expect(() => buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env))
        .toThrow('team_container_unavailable');
    });

    it('keeps the host descriptor unchanged when no backend is selected', () => {
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], {});
      expect(descriptor.binary).toBe('/usr/bin/claude');
      expect(descriptor.args).toEqual(buildWorkerArgv('claude', CONFIG).slice(1));
      expect(dockerCalls()).toEqual([]);
    });
  });

  describe('container argv for both runtimes and both worktree modes', () => {
    it('names the container by leader directory, so two projects with one team name do not collide', () => {
      expect(containerNameFor('t1', 'worker-1', '/a/proj')).not.toBe(containerNameFor('t1', 'worker-1', '/b/proj'));
      expect(containerNameFor('t1', 'worker-1', '/a/proj/')).toBe(containerNameFor('t1', 'worker-1', '/a/proj'));
    });

    it.each(['docker', 'podman'] as const)('mounts the team state root and the worker directory for %s, with and without a worktree', (backend) => {
      const root = teamStateRoot('/w/t1', 't1');
      for (const cwd of ['/w/t1', '/w/t1/wt']) {
        const env = { ...process.env, ...CONTAINER_ENV, OMC_TEAM_EXECUTION_BACKEND: backend };
        const descriptor = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd }, [], env);
        expect(descriptor.binary).toBe(join(FAKE_BIN, backend));
        expect(descriptor.args).toEqual(expect.arrayContaining([
          '-v', `${root}:${root}:rw`,
          '-v', `${cwd}:${cwd}:rw`,
          '-w', cwd,
          '-e', 'OMC_TEAM_STATE_ROOT',
          '-e', 'OMC_TEAM_LEADER_CWD',
        ]));
        expect(containerRuntimeOfDescriptor(descriptor, containerNameFor('t1', 'worker-1', '/w/t1'))).toBe(backend);
      }
    });

    it('passes --userns=keep-id only to podman', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const docker = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      const podman = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], { ...env, OMC_TEAM_EXECUTION_BACKEND: 'podman' });
      expect(docker.args).not.toContain('--userns=keep-id');
      expect(podman.args).toContain('--userns=keep-id');
    });

    it('leaves out --userns=keep-id for a podman run with keepId false, and keeps it otherwise', () => {
      const options = {
        name: 'n', runtime: 'podman' as const, image: 'img:1', workspace: '/w/v1',
        envNames: [], mounts: [], maskGit: false, uid: 0, gid: 0, tty: false, providerArgv: ['sleep', 'infinity'],
      };
      expect(buildContainerRunArgv({ ...options, keepId: false })).not.toContain('--userns=keep-id');
      expect(buildContainerRunArgv(options)).toContain('--userns=keep-id');
    });

    it('attaches stdin always and a terminal only for interactive providers', () => {
      const options = {
        name: 'n', runtime: 'docker' as const, image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
        envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, providerArgv: ['claude'],
      };
      const promptMode = buildContainerRunArgv({ ...options, tty: false });
      expect(promptMode.slice(0, 5)).toEqual(['run', '--rm', '--init', '-i', '--name']);
      expect(promptMode).not.toContain('-t');
      const interactive = buildContainerRunArgv({ ...options, tty: true });
      expect(interactive.slice(0, 6)).toEqual(['run', '--rm', '--init', '-i', '-t', '--name']);
    });

    it('mounts the git top level and runs in the leader subdirectory', () => {
      const repo = join(ROOT, 'subdir-repo');
      const sub = join(repo, 'pkg');
      mkdirSync(sub, { recursive: true });
      execFileSync('git', ['init', '-q', repo]);
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd: sub, leaderCwd: sub }, [], env);
      const top = realpathSync(repo);
      expect(descriptor.args).toEqual(expect.arrayContaining(['-v', `${top}:${top}:rw`, '-w', sub]));
      expect(descriptor.args).not.toContain(`${sub}:${sub}:rw`);
    });

    it('mounts a workspace marker above the top level read-only, so the state directory resolves as on the host', () => {
      const anchor = realpathSync(mkdtempSync(join(ROOT, 'anchor-')));
      const repo = join(anchor, 'repo');
      mkdirSync(repo);
      writeFileSync(join(anchor, '.omc-workspace'), '', 'utf8');
      execFileSync('git', ['init', '-q', repo]);
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, cwd: repo, leaderCwd: repo }, [], env);
      const marker = join(anchor, '.omc-workspace');
      expect(descriptor.args).toEqual(expect.arrayContaining(['-v', `${marker}:${marker}:ro`]));
      expect(descriptor.args).not.toContain(`${join(repo, '.omc-workspace')}:${join(repo, '.omc-workspace')}:ro`);
    });

    it('fails closed without a leader directory', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      expect(() => buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, leaderCwd: undefined }, [], env))
        .toThrow('team_container_unavailable');
    });
  });

  describe('git and ssh prompt pairs in the container', () => {
    const PAIRS = ['GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never', 'GIT_ASKPASS=', 'SSH_ASKPASS=', 'SSH_ASKPASS_REQUIRE=force'];
    const PROMPT_NAMES = ['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE'];

    // The host's own flag and prompt variables are removed, so only the values given here reach the launch.
    function launchEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = { ...process.env, ...CONTAINER_ENV };
      for (const name of ['OMC_GIT_NO_PROMPTS', ...PROMPT_NAMES]) delete env[name];
      return { ...env, ...extra };
    }

    it('gives the container the five pairs as literal -e values when OMC_GIT_NO_PROMPTS is 1', () => {
      const args = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({ OMC_GIT_NO_PROMPTS: '1' })).args;
      expect(args.filter((arg) => PAIRS.includes(arg))).toEqual(PAIRS);
      for (const pair of PAIRS) expect(args[args.indexOf(pair) - 1]).toBe('-e');
    });

    it('gives the same argv without the flag and with the flag set to 0, and no pair in either', () => {
      const without = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv()).args;
      const zero = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({ OMC_GIT_NO_PROMPTS: '0' })).args;
      expect(zero).toEqual(without);
      expect(without.filter((arg) => PAIRS.includes(arg))).toEqual([]);
    });

    it('does not pass the leader askpass paths into the container', () => {
      const args = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({
        OMC_GIT_NO_PROMPTS: '1',
        SSH_ASKPASS: '/home/leader/ssh-askpass.sh',
        GIT_ASKPASS: '/home/leader/git-askpass.sh',
      })).args;
      expect(args.some((arg) => arg.includes('/home/leader'))).toBe(false);
      expect(args).toContain('SSH_ASKPASS=');
      expect(args).toContain('GIT_ASKPASS=');
    });

    it('writes a name listed in OMC_TEAM_CONTAINER_ENV once, as the forwarded name', () => {
      const args = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({
        OMC_GIT_NO_PROMPTS: '1',
        OMC_TEAM_CONTAINER_ENV: 'ANTHROPIC_API_KEY,GIT_ASKPASS',
        GIT_ASKPASS: '/home/leader/git-askpass.sh',
      })).args;
      expect(args.filter((arg) => arg === 'GIT_ASKPASS' || arg.startsWith('GIT_ASKPASS='))).toEqual(['GIT_ASKPASS']);
      expect(args[args.indexOf('GIT_ASKPASS') - 1]).toBe('-e');
      expect(args.filter((arg) => PAIRS.includes(arg))).toEqual(PAIRS.filter((pair) => !pair.startsWith('GIT_ASKPASS=')));
    });
  });

  describe('GIT_ASKPASS next to a forwarded SSH_ASKPASS', () => {
    it('leaves GIT_ASKPASS out when SSH_ASKPASS is forwarded and set, so no empty askpass hides it', () => {
      const args = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({
        OMC_GIT_NO_PROMPTS: '1',
        OMC_TEAM_CONTAINER_ENV: 'SSH_ASKPASS',
        SSH_ASKPASS: '/home/leader/ssh-askpass.sh',
      })).args;
      expect(args.some((arg) => arg.startsWith('GIT_ASKPASS'))).toBe(false);
      expect(args.some((arg) => arg.startsWith('SSH_ASKPASS='))).toBe(false);
      expect(args[args.indexOf('SSH_ASKPASS') - 1]).toBe('-e');
    });

    it('keeps the GIT_ASKPASS pair when SSH_ASKPASS is set but not forwarded', () => {
      const args = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], launchEnv({
        OMC_GIT_NO_PROMPTS: '1',
        SSH_ASKPASS: '/home/leader/ssh-askpass.sh',
      })).args;
      expect(args).toContain('GIT_ASKPASS=');
    });

    it('keeps the GIT_ASKPASS pair when SSH_ASKPASS is forwarded but not set on the host', () => {
      expect(containerNoPromptEnv({ OMC_GIT_NO_PROMPTS: '1' }, ['SSH_ASKPASS'])).toEqual({
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ASKPASS: '',
        SSH_ASKPASS_REQUIRE: 'force',
      });
    });
  });

  describe('cleanup', () => {
    it('removes each worker container by name on scale-down and shutdown', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const first = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      const second = buildValidatedWorkerLaunchDescriptor('claude', { ...CONFIG, workerName: 'worker-2' }, [], env);
      removeWorkerContainer(first, 't1', 'worker-1', '/w/t1');
      removeWorkerContainer(second, 't1', 'worker-2', '/w/t1');
      expect(dockerCalls().filter((call) => call[0] === 'rm')).toEqual([
        ['rm', '-f', containerNameFor('t1', 'worker-1', '/w/t1')],
        ['rm', '-f', containerNameFor('t1', 'worker-2', '/w/t1')],
      ]);
    });

    it('treats an already absent container as removed and reports any other failure', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      process.env.FAKE_RM_MISSING = '1';
      expect(() => removeWorkerContainer(descriptor, 't1', 'worker-1', '/w/t1')).not.toThrow();
      delete process.env.FAKE_RM_MISSING;
      process.env.FAKE_RM_FAIL = '1';
      expect(() => removeWorkerContainer(descriptor, 't1', 'worker-1', '/w/t1')).toThrow('team_container_remove_failed');
    });

    it('removes the container with the host runtime, not a binary named in the descriptor', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      const workspace = join(ROOT, 'tampered');
      const marker = join(workspace, 'marker');
      mkdirSync(join(workspace, 'x'), { recursive: true });
      writeFileSync(join(workspace, 'x', 'docker'), `#!/bin/sh\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 });
      chmodSync(join(workspace, 'x', 'docker'), 0o755);
      removeWorkerContainer({ ...descriptor, binary: join(workspace, 'x', 'docker') }, 't1', 'worker-1', '/w/t1');
      expect(existsSync(marker)).toBe(false);
      expect(dockerCalls().filter((call) => call[0] === 'rm')).toEqual([
        ['rm', '-f', containerNameFor('t1', 'worker-1', '/w/t1')],
      ]);
    });

    it('runs the runtime the host resolves, never the program a persisted descriptor names', () => {
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      // A worker container can write config.json, so it can put its own file behind the runtime name.
      const planted = join(ROOT, 'planted', 'docker');
      const marker = join(ROOT, 'planted', 'ran');
      mkdirSync(join(ROOT, 'planted'), { recursive: true });
      writeFileSync(planted, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(planted, 0o755);
      removeWorkerContainer({ ...descriptor, binary: planted }, 't1', 'worker-1', '/w/t1');
      expect(existsSync(marker)).toBe(false);
      expect(dockerCalls().filter((call) => call[0] === 'rm')).toEqual([
        ['rm', '-f', containerNameFor('t1', 'worker-1', '/w/t1')],
      ]);
    });

    it('runs a persisted container launch again only when it is the one the host recorded', () => {
      process.env.OMC_HOME = join(ROOT, 'omc-home');
      const env = { ...process.env, ...CONTAINER_ENV };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], env);
      expect(() => assertHostRecordedLaunch(descriptor, 't1', 'worker-1', '/w/t1', env)).not.toThrow();
      const widened = { ...descriptor, args: ['run', '--privileged', ...descriptor.args.slice(1)] };
      expect(() => assertHostRecordedLaunch(widened, 't1', 'worker-1', '/w/t1', env)).toThrow('team_container_launch_unrecorded');
      // Rewritten as a host launch, in a process that does not select a container backend.
      const hostShaped = { ...descriptor, binary: '/usr/bin/claude', args: ['--settings', '{}'] };
      expect(() => assertHostRecordedLaunch(hostShaped, 't1', 'worker-1', '/w/t1', {})).toThrow('team_container_launch_unrecorded');
      expect(() => assertHostRecordedLaunch(hostShaped, 't1', 'worker-9', '/w/t1', {})).toThrow('team_container_launch_unrecorded');
      forgetContainerLaunches('/w/t1', 't1');
      expect(() => assertHostRecordedLaunch(hostShaped, 't1', 'worker-1', '/w/t1', {})).not.toThrow();
    });

    it('accepts the launch a record replaces and the new one, and a record without alsoAccept keeps only the new one', () => {
      process.env.OMC_HOME = join(ROOT, 'omc-home');
      const cwd = '/w/t2';
      const docker = (name: string): WorkerLaunchDescriptor => ({
        schema_version: 1,
        provider: 'claude',
        model: null,
        binary: '/usr/bin/docker',
        args: ['run', '--name', name],
      });
      const first = docker('a');
      const second = docker('b');
      const third = docker('c');
      const accepted = (launch: WorkerLaunchDescriptor): boolean => {
        try {
          assertHostRecordedLaunch(launch, 't2', 'worker-1', cwd, {});
          return true;
        } catch {
          return false;
        }
      };
      forgetContainerLaunches(cwd, 't2');
      recordContainerLaunch(cwd, 't2', 'worker-1', first);
      recordContainerLaunch(cwd, 't2', 'worker-1', second, first);
      expect([accepted(first), accepted(second), accepted(third)]).toEqual([true, true, false]);
      recordContainerLaunch(cwd, 't2', 'worker-1', third);
      expect([accepted(first), accepted(second), accepted(third)]).toEqual([false, false, true]);
      forgetContainerLaunches(cwd, 't2');
    });

    it('does not call the runtime for a host launch', () => {
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', CONFIG, [], {});
      removeWorkerContainer(descriptor, 't1', 'worker-1', '/w/t1');
      expect(dockerCalls()).toEqual([]);
    });
  });

  describe('recovery of a live pane', () => {
    it('adopting a live pane does not remove its container', async () => {
      const { buildRecoveryPaneContext } = await import('../runtime-v2.js');
      const leaderCwd = join(ROOT, 'leader');
      mkdirSync(leaderCwd, { recursive: true });
      const config = { ...CONFIG, cwd: leaderCwd, leaderCwd };
      const descriptor = buildValidatedWorkerLaunchDescriptor('claude', config, [], { ...process.env, ...CONTAINER_ENV });
      await buildRecoveryPaneContext(
        { teamName: 't1', cwd: leaderCwd, workerName: 'worker-1', requestId: 'request-1', instanceId: 'instance-1' } as never,
        { workerName: 'worker-1', recoveryId: 'recovery-1', replacementGeneration: 1 } as never,
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], working_dir: leaderCwd } as never,
        descriptor,
        { provider: 'tmux', providerTarget: 'demo-session:0', paneId: '%2', splitTarget: '', leaderPaneId: '%1', reservedPaneIds: [], source: 'adopted' } as never,
        'attempt-1',
        'instance-1' as never,
      );
      expect(dockerCalls().filter((call) => call[0] === 'rm')).toEqual([]);
    });
  });
});
