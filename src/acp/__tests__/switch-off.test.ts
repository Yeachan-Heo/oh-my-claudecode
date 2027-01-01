/**
 * The ACP switch is off by default: with OMC_ACP unset, every entry point that starts or drives a command refuses with ACP_DISABLED
 * and starts no adapter. The stub adapter writes its log when it starts, so the log's absence shows that nothing was spawned.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { projectWithAlias, runAcp, useAcpEnv } from './support.js';

const ON = { OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1' };

describe('ACP switch unset (default off)', () => {
  useAcpEnv();

  it('acp_run returns ACP_DISABLED and starts no adapter', async () => {
    const tool = buildAllTools(ON).find((candidate) => candidate.name === 'acp_run');
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    const result = await tool!.handler({ agent: 'stub', task: 'ping', cwd });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('ACP is off');
    expect(existsSync(log)).toBe(false);
  });

  it('omc acp run rejects with ACP_DISABLED and starts no adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    await expect(runAcp(['run', 'stub', '--cwd', cwd, '--task', 'hi'])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    expect(existsSync(log)).toBe(false);
  });

  it('omc acp spawn rejects with ACP_DISABLED and starts no adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    await expect(runAcp(['spawn', 'stub', '--cwd', cwd, '--task', 'hi'])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    expect(existsSync(log)).toBe(false);
  });

  it('omc acp sessions rejects with ACP_DISABLED', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    await expect(runAcp(['sessions', '--cwd', cwd])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
  });

  it('omc acp doctor --reap runs without OMC_ACP and reports no orphan', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    await expect(runAcp(['doctor', '--cwd', cwd, '--reap'])).resolves.toEqual(['reaped: none']);
  });

  it('doctor <alias> (the --version probe), status, steer, cancel and close reject with ACP_DISABLED and start no adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    delete process.env.OMC_ACP;

    await expect(runAcp(['doctor', 'stub', '--cwd', cwd])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    await expect(runAcp(['status', '--cwd', cwd])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    await expect(runAcp(['steer', '--cwd', cwd, '--message', 'x'])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    await expect(runAcp(['cancel', '--cwd', cwd])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    await expect(runAcp(['close', '--cwd', cwd])).rejects.toMatchObject({ code: 'ACP_DISABLED' });
    expect(existsSync(log)).toBe(false);
  });
});
