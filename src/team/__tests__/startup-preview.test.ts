import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTeamStartupPlan } from '../runtime-v2.js';
import type { StartTeamV2Config } from '../runtime-v2.js';
import { buildTeamStartupPreview } from '../startup-preview.js';

function makeConfig(): StartTeamV2Config {
  return {
    teamName: 'preview-team',
    workerCount: 2,
    agentTypes: ['codex'],
    tasks: [
      { subject: 'Implement parser', description: 'Write the parser.', role: 'executor' },
      { subject: 'Ship parser', description: 'Ship after the parser.', depends_on: ['1'] },
    ],
    workerRoles: ['executor', 'reviewer'],
    cwd: mkdtempSync(join(tmpdir(), 'omc-startup-preview-')),
  };
}

const found = {
  pluginConfig: {},
  env: {},
  resolveBinaryPath: () => '/fake/bin/codex',
  resolveLeaderBranch: () => 'feature/preview',
};

describe('buildTeamStartupPreview', () => {
  it('classifies assigned and blocked tasks and reports launch as not started', () => {
    const config = makeConfig();
    const preview = buildTeamStartupPreview(config, resolveTeamStartupPlan(config, found));

    expect(preview.task_assignments).toEqual([
      expect.objectContaining({ task_index: 1, worker: 'worker-1', class: 'assigned' }),
      expect.objectContaining({ task_index: 2, worker: null, class: 'blocked', blocked_by: ['1'] }),
    ]);
    expect(preview.configured_agents).toEqual([
      { worker: 'worker-1', agent_type: 'codex', role: 'executor', binary_path: '/fake/bin/codex', binary_error: null, trust_level: null },
      { worker: 'worker-2', agent_type: 'codex', role: 'reviewer', binary_path: '/fake/bin/codex', binary_error: null, trust_level: null },
    ]);
    expect(preview.launch_preview).toEqual({
      process_started: false,
      tmux_session_created: false,
      state_written: false,
      provider_called: false,
    });
    expect(preview.status_projection.ok).toBe(true);
  });

  it('shows the trust level of each worker when routing state is loaded', () => {
    const config = makeConfig();
    const routed = {
      ...found,
      routing: {
        profiles: {},
        trackRecord: { 'codex:executor': { completions: 5, failures: 0, reopened: 0, total_ms: 0 } },
      },
    };
    const preview = buildTeamStartupPreview(config, resolveTeamStartupPlan(config, routed));

    expect(preview.configured_agents[0]).toMatchObject({ worker: 'worker-1', trust_level: 'operational' });
    expect(preview.configured_agents[1]).toMatchObject({ worker: 'worker-2', trust_level: 'speculative' });
  });

  it('reports a missing binary per worker and marks the projection not ok', () => {
    const config = makeConfig();
    const missing = {
      ...found,
      resolveBinaryPath: () => {
        throw new Error("CLI binary 'codex' not found in PATH");
      },
    };
    const preview = buildTeamStartupPreview(config, resolveTeamStartupPlan(config, missing));

    expect(preview.configured_agents[0]).toMatchObject({
      worker: 'worker-1',
      binary_path: null,
      binary_error: "CLI binary 'codex' not found in PATH",
    });
    expect(preview.status_projection.ok).toBe(false);
  });
});

describe('buildTeamStartupPreview with remote workers', () => {
  let omcHome: string;
  beforeEach(() => {
    omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-startup-preview-home-')));
    writeFileSync(join(omcHome, 'ssh-hosts.json'), JSON.stringify([{ name: 'build', host: 'build.example.com', root: '/srv/app' }]));
    vi.stubEnv('OMC_HOME', omcHome);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(omcHome, { recursive: true, force: true });
  });

  it('shows the host, workspace and no binary path of a remote worker, and names the host probe as a future gate', () => {
    const config: StartTeamV2Config = { ...makeConfig(), workerHosts: [undefined, { name: 'build' }] };
    const preview = buildTeamStartupPreview(config, resolveTeamStartupPlan(config, found));

    expect(preview.configured_agents[0]).toMatchObject({ worker: 'worker-1', binary_path: '/fake/bin/codex' });
    expect(preview.configured_agents[0]).not.toHaveProperty('host');
    expect(preview.configured_agents[1]).toMatchObject({
      worker: 'worker-2',
      host: 'build',
      workspace: '/srv/app',
      binary_path: null,
      binary_error: null,
    });
    expect(preview.future_gates).toContain('remote_host_probe');
  });

  it('does not name the host probe for a team with no remote worker', () => {
    const config = makeConfig();
    const preview = buildTeamStartupPreview(config, resolveTeamStartupPlan(config, found));

    expect(preview.future_gates).not.toContain('remote_host_probe');
  });
});
