import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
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
  it('charges child startup against the absolute SessionStart deadline from run.cjs', () => {
    const dir = fixture();
    const runner = fileURLToPath(new URL('../../scripts/run.cjs', import.meta.url));
    const hook = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
    const preload = join(dir, 'clock.cjs');
    const receipt = join(dir, 'deadline.txt');
    const wiki = join(dir, '.omc', 'wiki');
    mkdirSync(wiki, { recursive: true });
    writeFileSync(join(wiki, 'guide.md'), '# Guide');
    writeFileSync(join(wiki, 'index.md'), 'Runner guide');
    const start = Date.now();
    const { resolveGenericTimeoutMs, resolveHookTimeoutMs } = createRequire(import.meta.url)(runner);
    const budget = resolveGenericTimeoutMs(resolveHookTimeoutMs(hook, []));
    // Simulate startup without sleeping: only the delayed child has <1s left.
    writeFileSync(preload, `
      const target = require('node:path').basename(process.argv[1]);
      if (target === 'run.cjs') Date.now = () => ${start};
      if (target === 'session-start.mjs') {
        require('node:fs').writeFileSync(${JSON.stringify(receipt)}, String(process.env.OMC_SESSION_START_DEADLINE_MS));
        Date.now = () => ${start} + Number(process.env.STARTUP_MS);
      }
    `);
    const run = (startup: number) => {
      rmSync(receipt, { force: true });
      const output = JSON.parse(execFileSync(process.execPath, [runner, hook], {
        cwd: dir, encoding: 'utf8', timeout: 15000,
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'current', cwd: dir }),
        env: {
          PATH: process.env.PATH, HOME: dir, USERPROFILE: dir,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, STARTUP_MS: String(startup),
          OMC_NOTIFY: '0', OMC_HOOK_BACKGROUND_CHILD: '1', NODE_ENV: 'test',
        },
      }));
      expect(readFileSync(receipt, 'utf8')).toBe(String(start + budget));
      expect(output.continue).toBe(true);
      return output.hookSpecificOutput?.additionalContext ?? '';
    };
    expect(run(0)).toContain('Runner guide');
    expect(run(budget - 900)).not.toContain('Runner guide');
  });

  it('includes both advisories when session-start runs outside a workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-session-start-markerless-'));
    fixtures.push(dir);
    const cwd = join(dir, 'project');
    const home = join(dir, 'home');
    const stateDir = join(dir, 'omc-state');
    const stateRoot = join(stateDir, 'non-git');
    mkdirSync(cwd);
    mkdirSync(home);
    mkdirSync(join(stateRoot, 'state', 'runs'), { recursive: true });
    const statePath = join(stateRoot, 'state', 'ralph-state.json');
    writeFileSync(statePath, JSON.stringify({ active: true, iteration: 3 }));
    const past = new Date(Date.now() - 9 * 3600_000);
    utimesSync(statePath, past, past);
    writeFileSync(join(stateRoot, 'state', 'runs', 'ledger.jsonl'), `${JSON.stringify({
      run: 'markerless-run',
      event: 'end',
      ts: new Date(Date.now() - 3600_000).toISOString(),
      closeoutWritten: false,
    })}\n`);

    const run = (deadline?: number, preload?: string, useHome = false) => JSON.parse(execFileSync(process.execPath, [
      ...(preload ? ['--require', preload] : []),
      fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url)),
    ], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'current', cwd }),
      encoding: 'utf8',
      timeout: 15000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        CLAUDE_CONFIG_DIR: join(home, 'claude'),
        OMC_STATE_DIR: useHome ? undefined : stateDir,
        OMC_SESSION_START_DEADLINE_MS: deadline?.toString(),
        OMC_NOTIFY: '0',
        OMC_HOOK_BACKGROUND_CHILD: '1',
        NODE_ENV: 'test',
      },
    }));

    const output = run();
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.hookEventName).toBe('SessionStart');
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    expect(context).toContain('[STALE RUN]');
    expect(context).toContain('ralph');
    expect(context).toContain('[RUN RECONCILIATION]');
    expect(context).toContain('markerless-run');

    for (const root of [stateRoot, join(home, '.omc')]) {
      const wiki = join(root, 'wiki');
      mkdirSync(wiki, { recursive: true });
      writeFileSync(join(wiki, 'guide.md'), '# Guide');
      writeFileSync(join(wiki, 'index.md'), root === stateRoot ? 'Configured guide' : 'Home guide');
    }
    expect(run().hookSpecificOutput.additionalContext).toContain('Configured guide');
    expect(run(undefined, undefined, true).hookSpecificOutput.additionalContext).toContain('Home guide');

    const stalled = join(dir, 'stalled.cjs');
    writeFileSync(stalled, `
      const fs = require('node:fs/promises');
      const open = fs.open;
      fs.open = (path, ...args) => String(path).endsWith('ledger.jsonl')
        ? new Promise(() => setTimeout(() => process.exit(2), 5000))
        : open(path, ...args);
      require('node:module').syncBuiltinESMExports();
    `);
    const partial = run(undefined, stalled).hookSpecificOutput.additionalContext;
    expect(partial).toContain('[STALE RUN]');
    expect(partial).not.toContain('[RUN RECONCILIATION]');

    // A 3500ms supervisor budget with 2600ms already spent cannot admit another second.
    const short = run(Date.now() - 2600 + 3500);
    expect(short.continue).toBe(true);
    expect(short.hookSpecificOutput?.additionalContext ?? '').not.toContain('[STALE RUN]');

    // A deadline that has already passed skips every absorbed step; the hook still answers with valid output and exits 0
    // (execFileSync throws on a non-zero exit).
    const expired = run(Date.now() - 1000);
    expect(expired.continue).toBe(true);
    expect(expired.hookSpecificOutput?.additionalContext ?? '').not.toContain('Configured guide');
    expect(expired.hookSpecificOutput?.additionalContext ?? '').not.toContain('[RUN RECONCILIATION]');

    // Simulate slow synchronous storage without sleeping or depending on CI speed.
    for (let i = 0; i < 100; i++) {
      const session = join(stateRoot, 'state', 'sessions', `slow-${i}`);
      mkdirSync(session, { recursive: true });
      writeFileSync(join(session, 'ralph-state.json'), '{"active":true}');
    }
    const preload = join(dir, 'slow.cjs');
    const log = join(dir, 'reads');
    writeFileSync(preload, `
      const fs = require('node:fs');
      const read = fs.readFileSync;
      const now = Date.now;
      let elapsed = 0;
      Date.now = () => now() + elapsed;
      fs.readFileSync = function (path, ...args) {
        const result = read.call(this, path, ...args);
        if (String(path).includes('slow-') && String(path).endsWith('ralph-state.json')) {
          elapsed += 50;
          fs.appendFileSync(${JSON.stringify(log)}, '.');
        }
        return result;
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const slow = run(undefined, preload);
    expect(slow.hookSpecificOutput.additionalContext).toContain('markerless-run');
    expect(slow.hookSpecificOutput.additionalContext).not.toContain('[STALE RUN]');
    expect(readFileSync(log, 'utf8').length).toBeLessThanOrEqual(20);
  }, 20000);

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
