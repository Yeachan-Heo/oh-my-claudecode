import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveTeamStartupPlan, startTeamV2 } from '../runtime-v2.js';
import type { StartTeamV2Config } from '../runtime-v2.js';
import { teamProfilesPath } from '../routing-state.js';

const deps = {
  pluginConfig: {},
  env: {},
  resolveBinaryPath: (agentType: string) => `/fake/bin/${agentType}`,
  resolveLeaderBranch: () => 'feature/startup-plan',
};

function makeConfig(cwd: string): StartTeamV2Config {
  return {
    teamName: 'startup-plan',
    workerCount: 2,
    agentTypes: ['codex'],
    tasks: [
      { subject: 'Implement parser', description: 'Write the parser.', role: 'executor' },
      { subject: 'Review parser', description: 'Review the parser.', role: 'reviewer' },
    ],
    workerRoles: ['executor', 'reviewer'],
    cwd,
  };
}

describe('resolveTeamStartupPlan', () => {
  it('assigns each role-matched task to the worker with that role', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    const plan = resolveTeamStartupPlan(makeConfig(cwd), deps);

    expect(plan.startupByWorker.get('worker-1')).toBe(0);
    expect(plan.startupByWorker.get('worker-2')).toBe(1);
  });

  it('has no side effects: it creates no team state under cwd', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    resolveTeamStartupPlan(makeConfig(cwd), deps);

    expect(existsSync(join(cwd, '.omc'))).toBe(false);
  });

  it('startTeamV2 rejects with the profiles path before any side effect when the routing file is corrupt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-corrupt-'));
    const profilesPath = teamProfilesPath(cwd);
    mkdirSync(dirname(profilesPath), { recursive: true });
    writeFileSync(profilesPath, '{not json');
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', '1');

    try {
      await expect(startTeamV2({ ...makeConfig(cwd), pluginConfig: {} }))
        .rejects.toThrow(profilesPath);
      expect(existsSync(join(cwd, '.omc', 'state'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
