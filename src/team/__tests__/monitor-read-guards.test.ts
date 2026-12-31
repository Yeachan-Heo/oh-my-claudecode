import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readRevisionedTeamConfig, readTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { teamReadConfig, teamReadManifest } from '../team-ops.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig } from '../types.js';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;
let previousStrictManifestRead: string | undefined;
const teamName = 'read-guard-team';
const configPath = () => absPath(cwd, TeamPaths.config(teamName));
const manifestPath = () => absPath(cwd, TeamPaths.manifest(teamName));

function legacyConfig(): TeamConfig {
  const { state_revision: _stateRevision, ...legacy } = revisionedConfig(1);
  return legacy as TeamConfig;
}

function revisionedConfig(stateRevision: number): TeamConfig {
  return {
    name: teamName,
    task: 'read guard test',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: stateRevision,
  } as TeamConfig;
}

function manifestOnly(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 2,
    name: teamName,
    task: 'read guard test',
    worker_count: 1,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: new Date().toISOString(),
    tmux_session: `${teamName}:0`,
    leader_pane_id: null,
    policy: {
      display_mode: 'split_pane',
      worker_launch_mode: 'interactive',
      dispatch_mode: 'hook_preferred_with_fallback',
      dispatch_ack_timeout_ms: 15_000,
    },
    ...overrides,
  };
}

function writeAt(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'team-read-guards-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousStateDir = process.env.OMC_STATE_DIR;
  previousStrictManifestRead = process.env.OMC_TEAM_STRICT_MANIFEST_READ;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_TEAM_STRICT_MANIFEST_READ;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  if (previousStrictManifestRead === undefined) delete process.env.OMC_TEAM_STRICT_MANIFEST_READ;
  else process.env.OMC_TEAM_STRICT_MANIFEST_READ = previousStrictManifestRead;
  rmSync(cwd, { recursive: true, force: true });
});

describe('team config reads with a custom provider', () => {
  it('reads a config whose worker and launch descriptor name a custom provider, with an empty registry', async () => {
    const config = {
      ...revisionedConfig(1),
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        worker_cli: 'mycli',
        launch_descriptor: { schema_version: 1, provider: 'mycli', model: null, binary: '/usr/local/bin/mycli', args: [] },
      }],
    } as unknown as TeamConfig;
    writeAt(configPath(), JSON.stringify(config));

    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ state_revision: 1, name: teamName });
  });

  it('reads a scale-down attempt whose worker names a custom provider, with an empty registry', async () => {
    const now = new Date().toISOString();
    const config = {
      ...revisionedConfig(1),
      active_scale_down: {
        operation_id: 'scale-down-custom',
        phase: 'draining',
        pid: 4242,
        process_started_at: now,
        workers: [{ name: 'worker-1', provider: 'mycli' }],
        state_revision: 1,
        created_at: now,
        updated_at: now,
      },
    } as unknown as TeamConfig;
    writeAt(configPath(), JSON.stringify(config));

    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ state_revision: 1, name: teamName });
  });
});

describe('team config reads with corrupt or foreign manifest state', () => {
  describe('a revisioned config beside a corrupt manifest', () => {
    it('returns the revisioned config by default and ignores manifest.json', async () => {
      writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
      writeAt(manifestPath(), '{broken');

      await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ state_revision: 1, name: teamName });
    });

    it('returns the revisioned config by default when manifest.json is unreadable', async () => {
      writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
      mkdirSync(manifestPath(), { recursive: true });

      await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ state_revision: 1, name: teamName });
    });

    describe('with OMC_TEAM_STRICT_MANIFEST_READ=1', () => {
      beforeEach(() => {
        process.env.OMC_TEAM_STRICT_MANIFEST_READ = '1';
      });

      it('rejects a revisioned config when manifest.json is corrupt', async () => {
        writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
        writeAt(manifestPath(), '{broken');

        await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
      });

      it('rejects a revisioned config when manifest.json is unreadable', async () => {
        writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
        mkdirSync(manifestPath(), { recursive: true });

        await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
      });
    });
  });

  it('rejects a manifest.json holding null instead of crashing on it', async () => {
    writeAt(manifestPath(), 'null');

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('rejects a manifest.json holding null beside a revisioned config', async () => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
    writeAt(manifestPath(), 'null');

    await expect(readRevisionedTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('returns a valid manifest-only team without a config.json', async () => {
    writeAt(manifestPath(), JSON.stringify(manifestOnly()));

    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ name: teamName, worker_count: 1 });
  });

  it('rejects a manifest-only record that names another team', async () => {
    writeAt(manifestPath(), JSON.stringify(manifestOnly({ name: 'other-team' })));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('rejects a manifest-only record with a negative worker_count', async () => {
    writeAt(manifestPath(), JSON.stringify(manifestOnly({ worker_count: -1 })));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });
});

describe('persisted config host_boot validation', () => {
  const invalidHostBoots: Array<[string, unknown]> = [
    ['host_boot missing machine_id', { hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot empty machine_id', { machine_id: '', hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot non-string machine_id', { machine_id: 42, hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot missing hostname', { machine_id: 'machine-a', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot empty hostname', { machine_id: 'machine-a', hostname: '', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot non-string hostname', { machine_id: 'machine-a', hostname: null, boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['host_boot missing boot_id', { machine_id: 'machine-a', hostname: 'host-a', boot_time: 1_000_000 }],
    ['host_boot empty boot_id', { machine_id: 'machine-a', hostname: 'host-a', boot_id: '', boot_time: 1_000_000 }],
    ['host_boot non-string boot_id', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 42, boot_time: 1_000_000 }],
    ['host_boot missing boot_time', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1' }],
    ['host_boot string boot_time', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: '1000000' }],
    ['host_boot negative boot_time', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: -1 }],
    ['host_boot zero boot_time', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: 0 }],
    ['host_boot fractional boot_time', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: 1.5 }],
    ['host_boot null', null],
    ['host_boot array', []],
  ];

  it.each(invalidHostBoots)('rejects a revisioned config with %s through both monitor readers', async (_label, hostBoot) => {
    writeAt(configPath(), JSON.stringify({ ...revisionedConfig(1), host_boot: hostBoot }));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(readRevisionedTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it.each(invalidHostBoots)('rejects a legacy saved config with %s through both monitor readers', async (_label, hostBoot) => {
    writeAt(configPath(), JSON.stringify({ ...legacyConfig(), host_boot: hostBoot }));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(readRevisionedTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it.each(invalidHostBoots)('rejects a manifest-only record with %s through every persisted reader', async (_label, hostBoot) => {
    writeAt(manifestPath(), JSON.stringify(manifestOnly({ host_boot: hostBoot })));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(teamReadConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it.each(invalidHostBoots)('rejects a malformed manifest host_boot (%s) beside a revisioned config through every reader', async (_label, hostBoot) => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
    writeAt(manifestPath(), JSON.stringify(manifestOnly({ host_boot: hostBoot })));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(readRevisionedTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(teamReadConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
    await expect(teamReadManifest(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it.each([
    ['a valid boot id', { machine_id: 'machine-a', hostname: 'host-a', boot_id: 'boot-1', boot_time: 1_000_000 }],
    ['a null boot id', { machine_id: 'ioplatform:UUID-1', hostname: 'mac-a', boot_id: null, boot_time: 1_000_000 }],
    ['an absent host_boot', undefined],
  ] as Array<[string, TeamConfig['host_boot']]>)('reads %s through every persisted reader unchanged', async (_label, hostBoot) => {
    const config = hostBoot === undefined ? revisionedConfig(1) : { ...revisionedConfig(1), host_boot: hostBoot };
    writeAt(configPath(), JSON.stringify(config));

    expect((await readTeamConfig(teamName, cwd))?.host_boot).toEqual(hostBoot);
    expect((await readRevisionedTeamConfig(teamName, cwd))?.config.host_boot).toEqual(hostBoot);
    expect((await teamReadConfig(teamName, cwd))?.host_boot).toEqual(hostBoot);
  });
});

describe('saveTeamConfigAtRevision must advance the revision', () => {
  beforeEach(() => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(5)));
  });

  it.each([0, 5])('rejects state_revision %i written against expected revision 5', async (stateRevision) => {
    await expect(saveTeamConfigAtRevision({ ...revisionedConfig(stateRevision), next_task_id: 99 }, 5, cwd))
      .rejects.toThrow('stale_state_revision');

    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toMatchObject({ state_revision: 5, next_task_id: 1 });
  });

  it('accepts a write that advances the revision by one', async () => {
    await expect(saveTeamConfigAtRevision({ ...revisionedConfig(6), next_task_id: 2 }, 5, cwd)).resolves.toBe(true);

    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toMatchObject({ state_revision: 6, next_task_id: 2 });
  });
});
