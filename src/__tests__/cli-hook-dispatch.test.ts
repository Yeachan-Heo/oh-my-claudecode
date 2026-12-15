import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Runs the compiled CLI entry (job test builds dist/ with `npx tsc` first).
const CLI = fileURLToPath(new URL('../../dist/cli/index.js', import.meta.url));

function runHook(hookArg: string, extraEnv: Record<string, string | undefined>) {
  const env: Record<string, string | undefined> = { ...process.env, ...extraEnv };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
  }
  return spawnSync(process.execPath, [CLI, hookArg], {
    input: '{}',
    encoding: 'utf8',
    env: env as NodeJS.ProcessEnv,
    timeout: 20000,
  });
}

describe('--hook=<type> dispatch in the CLI entry', () => {
  it('answers once with the hook output when OMC_CLI_SKIP_PARSE is set', () => {
    const result = runHook('--hook=stop-continuation', { OMC_CLI_SKIP_PARSE: '1', CLAUDECODE: undefined });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['{"continue":true}']);
  });

  it('answers once inside a Claude Code session without OMC_CLI_SKIP_PARSE', () => {
    const result = runHook('--hook=stop-continuation', { CLAUDECODE: '1', OMC_CLI_SKIP_PARSE: undefined });
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['{"continue":true}']);
    expect(result.stderr).not.toContain('Nested launches are not supported');
  });

  it('exits 1 with a message when the hook type is empty', () => {
    const result = runHook('--hook=', { OMC_CLI_SKIP_PARSE: '1', CLAUDECODE: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing hook type');
  });
});
