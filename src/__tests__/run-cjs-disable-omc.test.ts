import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(__dirname, '..', '..');
const runCjs = require('../../scripts/run.cjs');

// Every command of hooks/hooks.json as Claude Code launches it: run.cjs, the hook
// script, and its extra arguments (for example `start` for the subagent tracker).
const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
  hooks: Record<string, Array<{ hooks: Array<{ args: string[] }> }>>;
};
const hookCommands: string[][] = Object.values(hooksJson.hooks).flatMap(groups =>
  groups.flatMap(group => group.hooks.map(hook => hook.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}', REPO_ROOT)))),
);

// Hooks that still run under DISABLE_OMC=1 while OMC_JEV_POOL=1, to release pool reservations.
const POOL_RELEASE_HOOKS = new Set(['subagent-tracker.mjs', 'post-tool-use-failure.mjs']);

// Same budget as run-cjs-worker-skip-guard.test.ts: a skipped hook must return quickly.
const SKIP_BUDGET_MS = 2000;

function runHookCommand(args: string[], env: Record<string, string>) {
  // No stdin payload: run.cjs stops a disabled hook before it reads stdin.
  return spawnSync(process.execPath, args, {
    encoding: 'utf-8',
    env: { ...process.env, OMC_SKIP_HOOKS: '', OMC_JEV_POOL: '', CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...env },
    timeout: 30_000,
  });
}

describe('run.cjs DISABLE_OMC (plugin hooks)', () => {
  it('finds the plugin hook commands to check', () => {
    expect(hookCommands.length).toBeGreaterThan(0);
  });

  it('starts no plugin hook under DISABLE_OMC=1 except git-guardrails', () => {
    for (const args of hookCommands) {
      const script = basename(args[1]);
      if (script === 'git-guardrails.mjs') {
        // Its own switch (OMC_GIT_GUARDRAILS) governs it; DISABLE_OMC does not reach it.
        expect(runCjs.disableOmcPreCheck(args[1], { DISABLE_OMC: '1' }), script).toBeNull();
        continue;
      }
      const started = Date.now();
      const result = runHookCommand(args, { DISABLE_OMC: '1' });
      expect(Date.now() - started, script).toBeLessThan(SKIP_BUDGET_MS);
      expect(result.status, script).toBe(0);
      expect(result.stdout, script).toBe('');
      expect(result.stderr, script).toBe('');
    }
  });

  it('still runs the agent pool release hooks under DISABLE_OMC=1 when OMC_JEV_POOL=1', () => {
    const poolHooks = hookCommands.filter(args => POOL_RELEASE_HOOKS.has(basename(args[1])));
    expect(poolHooks.length).toBeGreaterThan(0);
    for (const args of poolHooks) {
      const script = basename(args[1]);
      const env = { DISABLE_OMC: '1', OMC_JEV_POOL: '1' };
      expect(runCjs.disableOmcPreCheck(args[1], env), script).toBeNull();
      // The hook answers with its own skip output, which shows that it ran.
      const result = runHookCommand(args, env);
      expect(result.status, script).toBe(0);
      expect(JSON.parse(result.stdout).continue, script).toBe(true);
    }
  });

  it('reads DISABLE_OMC only as 1 or true', () => {
    const hook = join(REPO_ROOT, 'scripts', 'project-memory-session.mjs');
    expect(runCjs.disableOmcPreCheck(hook, { DISABLE_OMC: '1' })).toBe(0);
    expect(runCjs.disableOmcPreCheck(hook, { DISABLE_OMC: 'true' })).toBe(0);
    expect(runCjs.disableOmcPreCheck(hook, { DISABLE_OMC: 'TRUE' })).toBeNull();
    expect(runCjs.disableOmcPreCheck(hook, {})).toBeNull();
  });
});
