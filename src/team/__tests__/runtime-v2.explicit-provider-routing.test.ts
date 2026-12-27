import { describe, expect, it } from 'vitest';

import { resolveTaskAssignment } from '../runtime-v2.js';
import { buildResolvedRoutingSnapshot } from '../stage-router.js';
import type { PluginConfig } from '../../shared/types.js';

const resolvedRouting = buildResolvedRoutingSnapshot({});

describe('runtime-v2 explicit provider + role preservation', () => {
  // Regression: `1:antigravity:executor` must launch antigravity, not silently fall
  // back to the default executor primary (Claude) just because a role was supplied.
  it('keeps an explicit antigravity provider when a role suffix is used (no role routing config)', () => {
    const assignment = resolveTaskAssignment(
      { subject: 'Executor task', description: 'apply the implementation', role: 'executor' },
      resolvedRouting,
      undefined,
      'antigravity',
    );
    expect(assignment).toEqual({ agentType: 'antigravity', model: '', role: 'executor' });
  });

  it('preserves other explicit CLI providers + role too (e.g. gemini:reviewer)', () => {
    const assignment = resolveTaskAssignment(
      { subject: 'Review', description: 'review the change', role: 'reviewer' },
      resolvedRouting,
      undefined,
      'gemini',
    );
    expect(assignment.agentType).toBe('gemini');
    // 'reviewer' normalizes to the canonical 'code-reviewer' role.
    expect(assignment.role).toBe('code-reviewer');
  });

  it('hands the CLI home of a role account to the worker started for that role only', () => {
    const cfg: PluginConfig = {
      team: {
        accounts: [{ id: 'codex-2', type: 'cli', key: { dir: '/home/tester/.codex-2' } }],
        roleRouting: { critic: { provider: 'codex', account: 'codex-2' } },
      },
    };
    const routing = buildResolvedRoutingSnapshot(cfg);
    const critic = resolveTaskAssignment(
      { subject: 'Critique', description: 'review the plan', role: 'critic' },
      routing,
      cfg.team?.roleRouting,
      'claude',
    );
    expect(critic.cliHome).toEqual({ account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' });
    const executor = resolveTaskAssignment(
      { subject: 'Executor task', description: 'apply the implementation', role: 'executor' },
      routing,
      cfg.team?.roleRouting,
      'claude',
    );
    expect(executor.cliHome).toBeUndefined();
  });

  it('still routes a role-only spec (default claude provider) normally', () => {
    const assignment = resolveTaskAssignment(
      { subject: 'Executor task', description: 'apply the implementation', role: 'executor' },
      resolvedRouting,
      undefined,
      'claude',
    );
    expect(assignment.agentType).toBe('claude');
    expect(assignment.role).toBe('executor');
  });
});
