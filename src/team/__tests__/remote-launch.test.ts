/**
 * Tests of the launch of the panel of a remote worker: its descriptor, the check that a persisted descriptor is that panel, the cursor
 * flags, remote.json and the launch record of a host team. Each test runs with HOME, USERPROFILE and OMC_HOME in a temporary directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative } from 'path';
import { assertHostRecordedLaunch } from '../container-launch-record.js';
import { validateWorkerLaunchDescriptor } from '../model-contract.js';
import {
  buildRemoteLaunchDescriptor,
  isRemoteLaunch,
  readRemoteSpec,
  remotePanelConfigEnv,
  remoteSpecPath,
  writeRemoteSpec,
} from '../remote-launch.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import type { WorkerLaunchDescriptor } from '../types.js';

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_WORKER_BINARY_ATTEST',
  'OMC_WORKER_DESCRIPTOR_TRUST_CHECK',
  'OMC_TEAM_EXECUTION_BACKEND',
  'OMC_RUNTIME_CLI_PATH',
] as const;
const SKIP_ON_WINDOWS = process.platform === 'win32';
const TEAM = 'remote-launch-team';
const WORKER = 'worker-2';
const OTHER_WORKER = 'worker-1';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-launch');
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000003';

let base = '';
let leader = '';
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-launch-')));
  leader = join(base, 'leader');
  mkdirSync(leader);
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  delete process.env.OMC_WORKER_BINARY_ATTEST;
  delete process.env.OMC_WORKER_DESCRIPTOR_TRUST_CHECK;
  delete process.env.OMC_TEAM_EXECUTION_BACKEND;
  installBridge();
});

afterEach(() => {
  try {
    vi.unstubAllEnvs();
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function specOf(overrides: Partial<RemoteLaunchSpec> = {}): RemoteLaunchSpec {
  return {
    host: 'build',
    host_id: HOST_ID,
    repo: '/srv/app',
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'codex',
    model: 'gpt-5.5',
    effort: 'high',
    role: 'executor',
    base_commit: 'abc123',
    ...overrides,
  };
}

function specPathOf(worker: string): string {
  return remoteSpecPath(leader, TEAM, worker);
}

function errorOf(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('the operation did not fail');
}

function writeRaw(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Writes the runtime CLI and the OMC CLI beside it in a bridge directory of the test, and names the runtime CLI. */
function installBridge(): void {
  const bridge = join(base, 'bridge');
  writeRaw(join(bridge, 'runtime-cli.cjs'), '');
  writeRaw(join(bridge, 'cli.cjs'), '');
  process.env.OMC_RUNTIME_CLI_PATH = join(bridge, 'runtime-cli.cjs');
}

/** Runs `run` as if the process had been started with `entry` as its script. */
function withEntry<T>(entry: string, run: () => T): T {
  const saved = process.argv;
  process.argv = [process.execPath, entry];
  try {
    return run();
  } finally {
    process.argv = saved;
  }
}

describe('remoteSpecPath', () => {
  it('puts remote.json in the worker directory of the team state', () => {
    expect(specPathOf(WORKER)).toBe(join(teamStateRoot(leader, TEAM), 'workers', WORKER, 'remote.json'));
    expect(specPathOf(WORKER)).toBe(join(absPath(leader, TeamPaths.workerDir(TEAM, WORKER)), 'remote.json'));
  });
});

describe('remotePanelConfigEnv', () => {
  it('passes OMC_HOME and XDG_CONFIG_HOME of the leader when both are set', () => {
    expect(remotePanelConfigEnv({ OMC_HOME: '/leader/omc', XDG_CONFIG_HOME: '/leader/config' })).toEqual({
      OMC_HOME: '/leader/omc',
      XDG_CONFIG_HOME: '/leader/config',
    });
  });

  it('passes nothing when neither variable is set', () => {
    expect(remotePanelConfigEnv({ PATH: '/usr/bin' })).toEqual({});
  });

  it('passes only the variable that is set', () => {
    expect(remotePanelConfigEnv({ OMC_HOME: '/leader/omc' })).toEqual({ OMC_HOME: '/leader/omc' });
    expect(remotePanelConfigEnv({ XDG_CONFIG_HOME: '/leader/config' })).toEqual({ XDG_CONFIG_HOME: '/leader/config' });
  });

  it('does not pass an empty value', () => {
    expect(remotePanelConfigEnv({ OMC_HOME: '', XDG_CONFIG_HOME: '' })).toEqual({});
    expect(remotePanelConfigEnv({ OMC_HOME: '', XDG_CONFIG_HOME: '/leader/config' })).toEqual({ XDG_CONFIG_HOME: '/leader/config' });
  });

  it('reads the environment it is given, not the process environment', () => {
    vi.stubEnv('OMC_HOME', join(base, 'process-omc'));
    vi.stubEnv('XDG_CONFIG_HOME', join(base, 'process-config'));
    expect(remotePanelConfigEnv({})).toEqual({});
  });
});

describe('buildRemoteLaunchDescriptor', () => {
  it('runs node on the OMC CLI beside the runtime CLI with the panel command and the spec file', () => {
    const descriptor = buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER));
    expect(descriptor).toEqual({
      schema_version: 1,
      provider: 'codex',
      model: 'gpt-5.5',
      binary: process.execPath,
      args: [join(base, 'bridge', 'cli.cjs'), 'team', 'remote-attach', '--spec', specPathOf(WORKER)],
    });
  });

  it('takes the OMC CLI beside the runtime CLI when the owner process runs the runtime CLI', () => {
    const descriptor = withEntry(join(base, 'bridge', 'runtime-cli.cjs'), () => (
      buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER))
    ));
    expect(descriptor.args[0]).toBe(join(base, 'bridge', 'cli.cjs'));
  });

  it('gives the same OMC CLI when the OMC CLI itself builds the descriptor', () => {
    const descriptor = withEntry(join(base, 'bridge', 'cli.cjs'), () => (
      buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER))
    ));
    expect(descriptor.args[0]).toBe(join(base, 'bridge', 'cli.cjs'));
  });

  it('takes the OMC CLI beside a runtime CLI that OMC_RUNTIME_CLI_PATH names outside the bridge', () => {
    writeRaw(join(base, 'custom', 'runtime.cjs'), '');
    writeRaw(join(base, 'custom', 'cli.cjs'), '');
    process.env.OMC_RUNTIME_CLI_PATH = join(base, 'custom', 'runtime.cjs');
    const descriptor = withEntry(join(base, 'bridge', 'runtime-cli.cjs'), () => (
      buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER))
    ));
    expect(descriptor.args[0]).toBe(join(base, 'custom', 'cli.cjs'));
  });

  it('gives an absolute OMC CLI path when OMC_RUNTIME_CLI_PATH is relative', () => {
    if (SKIP_ON_WINDOWS) return;
    process.env.OMC_RUNTIME_CLI_PATH = relative(process.cwd(), join(base, 'bridge', 'runtime-cli.cjs'));
    const descriptor = buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER));
    expect(descriptor.args[0]).toBe(join(base, 'bridge', 'cli.cjs'));
  });

  it('refuses to build the panel, naming the OMC CLI, when that CLI is missing', () => {
    rmSync(join(base, 'bridge', 'cli.cjs'));
    expect(() => buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER)))
      .toThrow(join(base, 'bridge', 'cli.cjs'));
  });

  it('carries no attestation while the attestation switch is off', () => {
    const descriptor = buildRemoteLaunchDescriptor('claude', null, specPathOf(WORKER));
    expect(descriptor).not.toHaveProperty('binary_attestation');
  });

  it('attests node, and only node, when the attestation switch is on', () => {
    // The binary is a file of this test: the node of the runner can sit under a directory that other users may write.
    const node = join(base, 'node');
    writeFileSync(node, '#!/bin/sh\nexit 0\n');
    chmodSync(node, 0o755);
    const real = process.execPath;
    process.env.OMC_WORKER_BINARY_ATTEST = '1';
    Object.defineProperty(process, 'execPath', { configurable: true, value: node });
    try {
      const descriptor = buildRemoteLaunchDescriptor('claude', null, specPathOf(WORKER));
      expect(descriptor.binary).toBe(node);
      expect(descriptor.binary_attestation?.status).toMatch(/^(attested|skipped_platform)$/);
    } finally {
      Object.defineProperty(process, 'execPath', { configurable: true, value: real });
    }
  });
});

describe('isRemoteLaunch', () => {
  const descriptor = (): WorkerLaunchDescriptor => buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER));

  it('accepts the panel of the worker that its spec names', () => {
    expect(isRemoteLaunch(descriptor(), TEAM, WORKER, leader)).toBe(true);
  });

  it('accepts the panel that the runtime CLI builds when it recovers the worker', () => {
    const built = withEntry(join(base, 'bridge', 'runtime-cli.cjs'), descriptor);
    expect(isRemoteLaunch(built, TEAM, WORKER, leader)).toBe(true);
  });

  it('refuses the panel of another worker', () => {
    expect(isRemoteLaunch(descriptor(), TEAM, OTHER_WORKER, leader)).toBe(false);
  });

  it('refuses a panel with an extra argument', () => {
    const extra = descriptor();
    expect(isRemoteLaunch({ ...extra, args: [...extra.args, '--resume'] }, TEAM, WORKER, leader)).toBe(false);
  });

  it('refuses a panel whose spec file is outside the worker', () => {
    const outside = descriptor();
    expect(isRemoteLaunch({ ...outside, args: [...outside.args.slice(0, -1), join(base, 'remote.json')] }, TEAM, WORKER, leader))
      .toBe(false);
  });

  it('accepts the panel under another node and another OMC CLI path', () => {
    const moved = descriptor();
    const other = {
      ...moved,
      binary: join(base, 'other', 'node'),
      args: [join(base, 'other', 'cli.cjs'), ...moved.args.slice(1)],
    };
    expect(isRemoteLaunch(other, TEAM, WORKER, leader)).toBe(true);
  });

  it('refuses a local provider launch', () => {
    const local: WorkerLaunchDescriptor = {
      schema_version: 1,
      provider: 'codex',
      model: null,
      binary: join(base, 'bin', 'codex'),
      args: ['--model', 'gpt-5.5'],
    };
    expect(isRemoteLaunch(local, TEAM, WORKER, leader)).toBe(false);
  });
});

describe('validateWorkerLaunchDescriptor for a remote panel', () => {
  it('gives the cursor panel no cursor flags after a round trip through the team state', () => {
    const built = buildRemoteLaunchDescriptor('cursor', null, specPathOf(WORKER));
    const persisted = JSON.parse(JSON.stringify(built)) as WorkerLaunchDescriptor;
    const validated = validateWorkerLaunchDescriptor(persisted);
    expect(validated.args).toEqual(built.args);
    expect(validated.args).not.toContain('--force');
    expect(validated.args).not.toContain('--trust');
  });

  it('still gives a local cursor launch its flags', () => {
    const validated = validateWorkerLaunchDescriptor({
      schema_version: 1,
      provider: 'cursor',
      model: null,
      binary: join(base, 'bin', 'cursor-agent'),
      args: ['--model', 'cursor-model'],
    });
    expect(validated.args).toEqual(['--force', '--trust', '--model', 'cursor-model']);
  });

  it('leaves a local codex launch as it is', () => {
    const local = {
      schema_version: 1,
      provider: 'codex',
      model: 'gpt-5.5',
      binary: join(base, 'bin', 'codex'),
      args: ['--model', 'gpt-5.5', 'exec'],
    };
    expect(validateWorkerLaunchDescriptor(local)).toEqual(local);
  });
});

describe('remote.json', () => {
  it('round-trips the spec with its optional fields', () => {
    const spec = specOf({ initial_prompt: 'start here', resume_session_id: 'session-1', expect_attempt_id: 'attempt-2' });
    writeRemoteSpec(specPathOf(WORKER), spec);
    expect(readRemoteSpec(specPathOf(WORKER))).toEqual(spec);
  });

  it('replaces an existing spec with the new one', () => {
    writeRemoteSpec(specPathOf(WORKER), specOf());
    writeRemoteSpec(specPathOf(WORKER), specOf({ model: 'gpt-5.4' }));
    expect(readRemoteSpec(specPathOf(WORKER)).model).toBe('gpt-5.4');
  });

  it('writes the file readable by its owner only', () => {
    writeRemoteSpec(specPathOf(WORKER), specOf());
    if (SKIP_ON_WINDOWS) return;
    expect(statSync(specPathOf(WORKER)).mode & 0o777).toBe(0o600);
  });

  it('leaves no temporary file beside the spec', () => {
    writeRemoteSpec(specPathOf(WORKER), specOf());
    expect(readdirSync(dirname(specPathOf(WORKER)))).toEqual(['remote.json']);
  });

  it('refuses a spec file that is not a JSON object', () => {
    writeRaw(specPathOf(WORKER), '[]');
    expect(errorOf(() => readRemoteSpec(specPathOf(WORKER)))).toMatchObject({ code: 'bad_spec' });
  });

  it('refuses a spec file that is not valid JSON', () => {
    writeRaw(specPathOf(WORKER), '{');
    expect(errorOf(() => readRemoteSpec(specPathOf(WORKER)))).toMatchObject({ code: 'bad_spec' });
  });

  it('refuses a spec file that does not exist', () => {
    expect(errorOf(() => readRemoteSpec(specPathOf(WORKER)))).toMatchObject({ code: 'bad_spec' });
  });

  it('refuses a spec file with a worker id of the wrong shape', () => {
    writeRaw(specPathOf(WORKER), JSON.stringify(specOf({ worker_id: 'not-an-id' })));
    expect(errorOf(() => readRemoteSpec(specPathOf(WORKER)))).toMatchObject({ code: 'bad_spec' });
  });

  it('refuses a spec file whose optional field has the wrong type', () => {
    writeRaw(specPathOf(WORKER), JSON.stringify({ ...specOf(), initial_prompt: 3 }));
    expect(errorOf(() => readRemoteSpec(specPathOf(WORKER)))).toMatchObject({ code: 'bad_spec' });
  });

  it('refuses to write a spec that is not valid, and writes nothing', () => {
    expect(errorOf(() => writeRemoteSpec(specPathOf(WORKER), specOf({ worker_id: 'bad' }))))
      .toMatchObject({ code: 'bad_spec' });
    expect(existsSync(specPathOf(WORKER))).toBe(false);
  });
});

describe('assertHostRecordedLaunch for a remote panel', () => {
  it('passes the panel on a host team without container launches', () => {
    const descriptor = buildRemoteLaunchDescriptor('codex', 'gpt-5.5', specPathOf(WORKER));
    expect(() => assertHostRecordedLaunch(descriptor, TEAM, WORKER, leader, {})).not.toThrow();
  });
});
