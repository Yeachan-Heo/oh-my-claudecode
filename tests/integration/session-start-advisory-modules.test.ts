import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { runsReconciliationContext } from '../../scripts/runs-reconciler.mjs';
import { staleRunContext } from '../../scripts/stale-run-reporter.mjs';

// session-start.mjs calls these two advisories in-process; the standalone hook entries were removed from hooks/hooks.json.
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-session-start-advisory-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('stale-run and run-reconciliation advisories used by session-start', () => {
  it('return null when there is nothing to report', async () => {
    const stateRoot = await resolveOmcStateRoot(fixture());

    expect(await staleRunContext({ stateRoot, sessionId: 'current' })).toBeNull();
    expect(await runsReconciliationContext({ stateRoot })).toBeNull();
  });

  it('return the stale-run text for an active state file with an old mtime', async () => {
    const stateRoot = await resolveOmcStateRoot(fixture());
    const statePath = join(stateRoot, 'state', 'ralph-state.json');
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(statePath, JSON.stringify({ active: true, iteration: 3 }));
    const past = new Date(Date.now() - 9 * 3600_000);
    utimesSync(statePath, past, past);

    const text = await staleRunContext({ stateRoot, sessionId: 'current' });

    expect(text).toContain('[STALE RUN]');
    expect(text).toContain('ralph');
    expect(text).toContain('~9h');
  });

  it('return the reconciliation text for a recent run that ended without a closeout', async () => {
    const stateRoot = await resolveOmcStateRoot(fixture());
    const ledgerPath = join(stateRoot, 'state', 'runs', 'ledger.jsonl');
    mkdirSync(join(ledgerPath, '..'), { recursive: true });
    writeFileSync(ledgerPath, `${JSON.stringify({
      run: 'run-1',
      event: 'end',
      ts: new Date(Date.now() - 3600_000).toISOString(),
      closeoutWritten: false,
    })}\n`);

    const text = await runsReconciliationContext({ stateRoot });

    expect(text).toContain('[RUN RECONCILIATION]');
    expect(text).toContain('run-1');
  });
});
