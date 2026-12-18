import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTeamStartupPlan } from '../runtime-v2.js';
import type { StartTeamV2Config } from '../runtime-v2.js';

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
});
