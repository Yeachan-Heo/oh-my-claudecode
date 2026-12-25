import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectWithAlias, runAcp, useAcpEnv } from '../../acp/__tests__/support.js';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { buildAllTools, type ToolDef } from '../../mcp/tool-registry.js';

const ON = { OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1' };

function acpRun(): ToolDef {
  const tool = buildAllTools(ON).find((candidate) => candidate.name === 'acp_run');
  if (!tool) throw new Error('acp_run is not registered');
  return tool;
}

/** True when acp_run refuses: it throws or resolves with an error result. */
async function refuses(cwd: string): Promise<boolean> {
  try {
    const result = (await acpRun().handler({ agent: 'stub', task: 'ping', cwd })) as { isError?: boolean } | undefined;
    return result?.isError === true;
  } catch {
    return true;
  }
}

describe('disableExternalLLM covers acp_run for aliases other than claude', () => {
  useAcpEnv();

  let previousSecurity: string | undefined;
  beforeEach(() => {
    previousSecurity = process.env.OMC_SECURITY;
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
  });
  afterEach(() => {
    if (previousSecurity === undefined) delete process.env.OMC_SECURITY;
    else process.env.OMC_SECURITY = previousSecurity;
    clearSecurityConfigCache();
  });

  it('[D003-N1] acp_run refuses a non-claude alias under OMC_SECURITY=strict and never starts the adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);

    expect(await refuses(cwd)).toBe(true);
    expect(existsSync(log)).toBe(false);
  }, 30_000);

  it('[D003-N1] omc acp run refuses a non-claude alias under OMC_SECURITY=strict and never starts the adapter', async () => {
    const { cwd, log } = projectWithAlias(['--mode', 'pong']);
    let refused = false;
    try {
      await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'hi']);
    } catch {
      refused = true;
    }

    expect(refused || process.exitCode === 1).toBe(true);
    expect(existsSync(log)).toBe(false);
    process.exitCode = undefined;
  }, 30_000);
});
