import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { runsReconciliationContext } from '../../scripts/runs-reconciler.mjs';
import { staleRunContext } from '../../scripts/stale-run-reporter.mjs';

// SessionStart owns both advisories; neither has a separate hook entry.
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
  it.each([
    { mode: 'pending', platform: 'linux', elapsed: 2750 },
    { mode: 'blocked', platform: 'win32', elapsed: 1750 },
    { mode: 'rejected', platform: 'linux', elapsed: 100 },
    { mode: 'oversized', platform: 'linux', elapsed: 100 },
    { mode: 'skipped', platform: 'linux', elapsed: 2751 },
    { mode: 'skipped', platform: 'win32', elapsed: 1751 },
  ])('preserves compact restore for $mode advisory on $platform at $elapsed ms', ({ mode, platform, elapsed }) => {
    const dir = fixture();
    const scripts = join(dir, 'scripts');
    const home = join(dir, 'home');
    const sessionId = 'advisory-timeout-restore';
    const checkpointDir = join(dir, '.omc', 'state', 'checkpoints');
    const checkpointPath = join(checkpointDir, 'checkpoint-advisory-timeout.json');
    const startedPath = join(dir, 'advisory-started');
    const restoredPath = join(dir, '.omc', 'state', 'checkpoints-restored', sessionId, 'restored.json');
    // Copy the real entrypoint and its dependencies, including hook-timeout.cjs and windows-search.cjs.
    // Pin elapsed time and runner platform, not the computed deadline or admission logic.
    // session-start.mjs takes its inner budget from lib/hook-timeout.cjs, so that is the export to pin.
    cpSync(fileURLToPath(new URL('../../scripts/', import.meta.url)), scripts, { recursive: true });
    const preload = join(dir, 'clock.cjs');
    writeFileSync(preload, `
      const hookTimeout = require('./scripts/lib/hook-timeout.cjs');
      const resolve = hookTimeout.resolveInnerTimeoutMs;
      hookTimeout.resolveInnerTimeoutMs = hook => resolve(hook, '${platform}');
      Object.defineProperty(require('node:perf_hooks').performance, 'now', { value: () => ${elapsed} });
    `);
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
        if ('${mode}' === 'rejected') throw new Error('advisory failed');
        // A priority section sorts ahead of the already claimed checkpoint.
        if ('${mode}' === 'oversized') return '[MODEL ROUTING OVERRIDE] oversized advisory' + ' details'.repeat(800);
        if ('${mode}' === 'blocked') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
        setInterval(() => {}, 60_000);
        return new Promise(() => {});
      }
    `);
    writeFileSync(join(scripts, 'runs-reconciler.mjs'), `
      export async function runsReconciliationContext() {
        return '[RUN RECONCILIATION] successful sibling advisory';
      }
    `);

    const result = spawnSync(process.execPath, ['--require', preload, join(scripts, 'session-start.mjs')], {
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
    if (mode === 'skipped') expect(existsSync(startedPath)).toBe(false);
    else expect(JSON.parse(readFileSync(startedPath, 'utf8'))).toEqual({ restoreAlreadyClaimed: true });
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
    expect(context.length).toBeLessThanOrEqual(6000);
    expect(context).not.toContain('oversized advisory');
    expect(context.includes('[RUN RECONCILIATION] successful sibling advisory')).toBe(mode !== 'skipped' && mode !== 'oversized');
    expect(existsSync(restoredPath)).toBe(true);
  }, 15_000);

  it.each(['startup', 'compact'])('budgets stale runs outside a repository on %s', (source) => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-session-start-no-workspace-'));
    fixtures.push(dir);
    const scripts = join(dir, 'scripts');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    cpSync(fileURLToPath(new URL('../../scripts/', import.meta.url)), scripts, { recursive: true });
    writeFileSync(join(scripts, 'stale-run-reporter.mjs'), `
      export async function staleRunContext() {
        return '[STALE RUN] outside-repository advisory' + ' details'.repeat(800);
      }
    `);
    writeFileSync(join(scripts, 'runs-reconciler.mjs'), `
      export async function runsReconciliationContext() {
        return null;
      }
    `);

    writeFileSync(join(scripts, 'lib', 'jev-compaction-state.mjs'), `
      export function afterSessionStart() {
        return { context: 'Jev compaction context' };
      }
    `);
    const result = spawnSync(process.execPath, [join(scripts, 'session-start.mjs')], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'outside', cwd: dir }),
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        XDG_CONFIG_HOME: join(home, '.config'),
        OMC_STATE_DIR: join(dir, 'omc-state'),
        OMC_JEV: source === 'compact' ? 'compaction' : '',
        OMC_DISABLE_MULTIREPO: '1',
        OMC_NOTIFY: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    const context = output.hookSpecificOutput.additionalContext;
    expect(context).toContain('[STALE RUN] outside-repository advisory');
    if (source === 'compact') expect(context).toMatch(/^Jev compaction context/);
    expect(context.length).toBeLessThanOrEqual(6000);
  }, 15_000);

  it('keeps the other session-start context when the audit pointer cannot be written after /clear', () => {
    // A git workspace: outside one, session-start returns before the /clear pointer block.
    const dir = fixture();
    const scripts = join(dir, 'scripts');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    cpSync(fileURLToPath(new URL('../../scripts/', import.meta.url)), scripts, { recursive: true });
    writeFileSync(join(scripts, 'stale-run-reporter.mjs'), `
      export async function staleRunContext() {
        return '[STALE RUN] advisory kept after the pointer failed';
      }
    `);
    writeFileSync(join(scripts, 'runs-reconciler.mjs'), `
      export async function runsReconciliationContext() {
        return null;
      }
    `);
    // prepareAuditPointer reads latest.json and then fails to write it (EACCES, a full disk): the same throw as the real module.
    writeFileSync(join(scripts, 'lib', 'session-audit-pointer.mjs'), `
      export function prepareAuditPointer() {
        throw new Error('EACCES: latest.json is not writable');
      }
    `);

    const result = spawnSync(process.execPath, [join(scripts, 'session-start.mjs')], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'pointer-failure', cwd: dir }),
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        XDG_CONFIG_HOME: join(home, '.config'),
        OMC_STATE_DIR: join(dir, 'omc-state'),
        OMC_DISABLE_MULTIREPO: '1',
        OMC_NOTIFY: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output.continue).toBe(true);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[STALE RUN] advisory kept after the pointer failed');
  }, 15_000);

  it('reads both advisories from the home checkout rather than non-git', () => {
    const home = fixture();
    const cwd = join(home, 'nested');
    mkdirSync(cwd);
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      OMC_STATE_DIR: join(home, 'omc-state'),
      OMC_HOOK_BACKGROUND_CHILD: '1',
      OMC_NOTIFY: '0',
    };
    const resolver = new URL('../../scripts/lib/state-root.mjs', import.meta.url).href;
    const root = execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { resolveOmcStateRoot } from ${JSON.stringify(resolver)};
       console.log(await resolveOmcStateRoot(process.cwd()));`,
    ], { cwd, env, encoding: 'utf8' }).trim();
    const past = new Date(Date.now() - 9 * 3600_000);
    for (const [dir, mode] of [[root, 'ralph'], [join(env.OMC_STATE_DIR, 'non-git'), 'team']]) {
      mkdirSync(join(dir, 'state', 'runs'), { recursive: true });
      const path = join(dir, 'state', `${mode}-state.json`);
      writeFileSync(path, JSON.stringify({ active: true }));
      utimesSync(path, past, past);
      writeFileSync(join(dir, 'state', 'runs', 'ledger.jsonl'), JSON.stringify({
        run: `run-${mode}`, event: 'end', ts: new Date(Date.now() - 3600_000).toISOString(), closeoutWritten: false,
      }) + '\n');
    }
    const script = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
    const output = execFileSync(process.execPath, [script], {
      cwd, env, encoding: 'utf8', timeout: 10_000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'current', cwd }),
    });
    const context = JSON.parse(output).hookSpecificOutput.additionalContext;
    expect(context).toContain('[STALE RUN]');
    expect(context).toContain('run-ralph');
    expect(context).not.toContain('team');
  });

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
