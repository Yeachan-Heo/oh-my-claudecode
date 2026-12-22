import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const hook = fileURLToPath(new URL('../../scripts/keyword-detector.mjs', import.meta.url));
const NOT_STARTED = 'omc: off-record did not start';

// The variables that route the hook to a skipped path, and the hook's own plugin root, are removed from the inherited environment.
const CLEARED = new Set(['DISABLE_OMC', 'OMC_SKIP_HOOKS', 'OMC_TEAM_WORKER', 'CLAUDE_PLUGIN_ROOT']);

function runHook(prompt: string, env: Record<string, string>): { continue?: boolean; systemMessage?: string; suppressOutput?: boolean } {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !CLEARED.has(key))) as Record<string, string>;
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'session-skipped', prompt }),
    env: { ...inherited, ...env },
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim());
}

describe('keyword detector on a skipped path', () => {
  it.each([
    ['DISABLE_OMC', { DISABLE_OMC: '1' }],
    ['OMC_SKIP_HOOKS', { OMC_SKIP_HOOKS: 'keyword-detector' }],
    ['OMC_TEAM_WORKER', { OMC_TEAM_WORKER: '1' }],
  ])('says that an off-record command did not start when %s skips the hook', (_label, env) => {
    const out = runHook('omc: off-record', env);
    expect(out.continue).toBe(true);
    expect(out.systemMessage).toContain(NOT_STARTED);
  });

  it('stays silent on a skipped path for an ordinary prompt', () => {
    const out = runHook('plain request', { OMC_SKIP_HOOKS: 'keyword-detector' });
    expect(out).toEqual({ continue: true });
  });
});
