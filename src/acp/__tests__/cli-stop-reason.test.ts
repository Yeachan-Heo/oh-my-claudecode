import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

describe('omc acp run stop reason', () => {
  useAcpEnv();
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function run(mode: string): Promise<{ stdout: string[]; stderr: unknown[][] }> {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cwd } = projectWithAlias(['--mode', mode]);
    const stdout = await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);
    return { stdout, stderr: errors.mock.calls };
  }

  it('names an abnormal stop reason on stderr and exits 1, with only the reply on stdout', async () => {
    const { stdout, stderr } = await run('refuse');

    expect(stdout).toEqual(['no']);
    expect(stderr).toEqual([['[stopped: refusal]']]);
    expect(process.exitCode).toBe(1);
  });

  it('adds nothing when the turn ends with end_turn', async () => {
    const { stdout, stderr } = await run('pong');

    expect(stdout).toEqual(['pong']);
    expect(stderr).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
});
