import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  it('preserves a pending compact restore and successful sibling when an advisory times out', () => {
    const dir = fixture();
    const scripts = join(dir, 'scripts');
    const home = join(dir, 'home');
    const sessionId = 'advisory-timeout-restore';
    const checkpointDir = join(dir, '.omc', 'state', 'checkpoints');
    const checkpointPath = join(checkpointDir, 'checkpoint-advisory-timeout.json');
    const startedPath = join(dir, 'advisory-started');
    const restoredPath = join(dir, '.omc', 'state', 'checkpoints-restored', sessionId, 'restored.json');
    // Copy the real entrypoint and its dependencies, including run.cjs and windows-search.cjs.
    // Only advisory implementations are replaced; timeout and restore handling remain production code.
    cpSync(fileURLToPath(new URL('../../scripts/', import.meta.url)), scripts, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(checkpointDir, { recursive: true });
    writeFileSync(checkpointPath, JSON.stringify({
      created_at: new Date().toISOString(),
      session_id: sessionId,
      trigger: 'auto',
      active_modes: { ralph: { iteration: 7 } },
    }));
    writeFileSync(join(scripts, 'stale-run-reporter.mjs'), `
      import { existsSync, writeFileSync } from 'node:fs';
      export async function staleRunContext() {
        writeFileSync(${JSON.stringify(startedPath)}, JSON.stringify({
          restoreAlreadyClaimed: existsSync(${JSON.stringify(restoredPath)}),
        }));
        // A referenced handle makes a missing timeout/explicit exit fail the subprocess deadline.
        setInterval(() => {}, 60_000);
        return new Promise(() => {});
      }
    `);
    writeFileSync(join(scripts, 'runs-reconciler.mjs'), `
      export async function runsReconciliationContext() {
        return '[RUN RECONCILIATION] successful sibling advisory';
      }
    `);

    const result = spawnSync(process.execPath, [join(scripts, 'session-start.mjs')], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'compact', session_id: sessionId, cwd: dir }),
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        XDG_CONFIG_HOME: join(home, '.config'),
        OMC_DISABLE_MULTIREPO: '1',
        OMC_NOTIFY: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.signal).toBeNull();
    // Prove the slow step actually ran with an unclaimed restore, rather than being skipped.
    expect(JSON.parse(readFileSync(startedPath, 'utf8'))).toEqual({ restoreAlreadyClaimed: false });
    const output = JSON.parse(result.stdout.trim());
    expect(output.continue).toBe(true);
    expect(output.suppressOutput).not.toBe(true);
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    const context = output.hookSpecificOutput.additionalContext;
    expect(context).toContain('<session-restore>');
    expect(context).toContain('[PRECOMPACT CHECKPOINT RESTORED]');
    expect(context).toContain('ralph (iteration 7)');
    expect(context).toContain(checkpointPath);
    expect(context).toContain('</session-restore>');
    expect(context).toContain('[RUN RECONCILIATION] successful sibling advisory');
    expect(existsSync(restoredPath)).toBe(true);
  }, 15_000);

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
