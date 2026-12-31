import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { localFindings, type PreflightInput } from '../start-preflight.js';

// Guarded claude workers read team.workerAllow from the loaded config; a fixed config keeps the test off the account.
vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return { ...actual, loadConfig: vi.fn(() => ({ team: {} })) };
});

const cwd = mkdtempSync(join(tmpdir(), 'omc-start-preflight-'));
afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function input(workers: PreflightInput['workers']): PreflightInput {
  return { teamName: 'team', cwd, worktrees: false, workers, missingBinaries: [] };
}

const claudeWorkers: PreflightInput['workers'] = [{ name: 'worker-1', agentType: 'claude' }];

function rootCheck(env: NodeJS.ProcessEnv, workers = claudeWorkers) {
  return localFindings(input(workers), { env, platform: 'linux', uid: 0 });
}

describe('start preflight: claude as root', () => {
  it('reports one claude_root_bypass for a claude worker on root', () => {
    const findings = rootCheck({});
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].level).toBe('problem');
  });

  it('reports nothing for the same worker on a regular user', () => {
    expect(localFindings(input(claudeWorkers), { env: {}, platform: 'linux', uid: 1000 })).toEqual([]);
  });

  it('reports nothing on root when the workers run under the guarded profile', () => {
    expect(rootCheck({ OMC_TEAM_WORKER_PERMISSIONS: 'guarded' })).toEqual([]);
  });

  it('reports nothing on root when the team only has codex workers', () => {
    expect(rootCheck({}, [{ name: 'worker-1', agentType: 'codex' }])).toEqual([]);
  });

  it('reports nothing on root when the sandbox variable reaches the workers', () => {
    expect(rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'IS_SANDBOX' })).toEqual([]);
  });

  it('gives the passthrough line that names the sandbox variable when it does not reach the workers', () => {
    const findings = rootCheck({ IS_SANDBOX: '1', OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'B' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass']);
    expect(findings[0].fix).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH=B,IS_SANDBOX');
  });

  it('reports nothing on root when OMC_TEAM_PREFLIGHT_SKIP names the check', () => {
    expect(rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'claude_root_bypass' })).toEqual([]);
  });

  it('keeps the refusal and adds preflight_skip_unknown for a code that cannot be skipped', () => {
    const findings = rootCheck({ OMC_TEAM_PREFLIGHT_SKIP: 'nope' });
    expect(findings.map((finding) => finding.code)).toEqual(['claude_root_bypass', 'preflight_skip_unknown']);
    expect(findings[0].level).toBe('problem');
    expect(findings[1].level).toBe('warning');
  });
});
