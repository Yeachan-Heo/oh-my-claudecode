// Regression test for a lost merge-service generation whose harness lease release throws.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';
import {
  startMergeOrchestrator,
  type OrchestratorHandle,
  type ServiceOwnershipStatus,
} from '../merge-orchestrator.js';

describe('auto-merge lost generation lease release', () => {
  let fixture: GitFixture;
  let active: OrchestratorHandle | undefined;
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };

  afterEach(async () => {
    process.off('uncaughtException', onUncaught);
    try {
      await active?.drainAndStop();
    } catch {
      // best-effort cleanup
    } finally {
      active = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await fixture?.cleanup();
    }
  });

  it('contains a failed lease release on lost ownership and removes the lease on a retry', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `lost-lease-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 0, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const ledgerPath = join(repoRoot, '.git', 'omc-harness-merge.json');

    let ownership: ServiceOwnershipStatus = 'owned';
    const reported: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      reported.push(String(chunk));
      return true;
    });
    process.on('uncaughtException', onUncaught);
    const handle = await startMergeOrchestrator({
      teamName,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 20,
      drainTimeoutMs: 500,
      checkServiceOwnership: () => ownership,
    });
    active = handle;

    expect(existsSync(ledgerPath)).toBe(true);
    const validLedger = readFileSync(ledgerPath, 'utf-8');
    // The first release reads an unreadable ledger and throws before writing anything.
    writeFileSync(ledgerPath, '{', 'utf-8');
    ownership = 'lost';

    const waitUntil = async (predicate: () => boolean, timeoutMs = 1_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !predicate()) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitUntil(() => reported.some((chunk) => chunk.includes('[team/merge-orchestrator]')) || uncaught.length > 0);
    expect(uncaught).toEqual([]);
    expect(reported.some((chunk) => chunk.includes('[team/merge-orchestrator]'))).toBe(true);

    // Repair the ledger so the bounded retry can release the lease.
    writeFileSync(ledgerPath, validLedger, 'utf-8');
    await waitUntil(() => !existsSync(ledgerPath));
    expect(existsSync(ledgerPath)).toBe(false);
    const driver = spawnSync('git', ['config', '--local', '--get', 'merge.ours.driver'], {
      cwd: repoRoot, encoding: 'utf-8', stdio: 'pipe',
    });
    expect(driver.status).not.toBe(0);

    // Drain after the retry finished: the lease is not released a second time or re-created.
    await expect(handle.drainAndStop()).resolves.toEqual({ unmerged: [] });
    active = undefined;
    expect(existsSync(ledgerPath)).toBe(false);
    expect(uncaught).toEqual([]);
    stderr.mockRestore();
  }, 30_000);

  it('releases the lease when the first ownership check of a drain is inconclusive', async () => {
    vi.stubEnv('OMC_RUNTIME_V2', '1');
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_STATE_ROOT', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const teamName = `unknown-lease-${randomUUID().slice(0, 12)}`;
    fixture = await createGitFixture({ workerCount: 0, teamName, keepLeaderBranchCheckedOut: true });
    const repoRoot = realpathSync(fixture.repoRoot);
    const ledgerPath = join(repoRoot, '.git', 'omc-harness-merge.json');
    let ownership: ServiceOwnershipStatus = 'owned';
    const handle = await startMergeOrchestrator({
      teamName,
      repoRoot,
      leaderBranch: fixture.leaderBranch,
      cwd: repoRoot,
      pollIntervalMs: 60_000,
      drainTimeoutMs: 500,
      checkServiceOwnership: () => ownership,
    });
    active = handle;
    expect(existsSync(ledgerPath)).toBe(true);

    ownership = 'unknown';
    await expect(handle.drainAndStop()).rejects.toThrow('auto_merge_service_ownership_unknown');
    expect(existsSync(ledgerPath)).toBe(false);
    ownership = 'owned';
    await expect(handle.drainAndStop()).resolves.toEqual({ unmerged: [] });
    expect(existsSync(ledgerPath)).toBe(false);
  }, 30_000);
});
