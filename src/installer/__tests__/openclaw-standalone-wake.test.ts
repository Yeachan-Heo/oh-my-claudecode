import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG'] as const;

describe('OpenClaw wake from the standalone hooks that install() copies', () => {
  let root = '';
  let logPath = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    root = mkdtempSync(join(tmpdir(), 'omc-openclaw-install-'));
    const home = join(root, 'home');
    const claudeDir = join(root, 'claude');
    mkdirSync(home, { recursive: true });
    logPath = join(root, 'gateway.log');
    // Stands in for the OpenClaw gateway: every wake appends one line.
    const gateway = join(root, 'gateway.sh');
    writeFileSync(gateway, `#!/bin/sh\necho "wake $*" >> "${logPath}"\n`);
    chmodSync(gateway, 0o755);
    const config = join(root, 'openclaw.json');
    writeFileSync(config, JSON.stringify({
      enabled: true,
      gateways: { brama: { type: 'command', command: gateway, timeout: 5000 } },
      hooks: { 'session-start': { gateway: 'brama', instruction: 'wake', enabled: true } },
    }));
    process.env.HOME = home;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    process.env.OMC_OPENCLAW_CONFIG = config;
    vi.resetModules();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  function wakeLines(): string[] {
    return existsSync(logPath) ? readFileSync(logPath, 'utf-8').split('\n').filter((line) => line.startsWith('wake')) : [];
  }

  async function waitForWake(count: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (wakeLines().length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function runSessionStart(env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
    return spawnSync(process.execPath, [join(process.env.CLAUDE_CONFIG_DIR ?? '', 'hooks', 'session-start.mjs')], {
      input: JSON.stringify({ session_id: 'oc-install-start', cwd: root }),
      env,
      encoding: 'utf-8',
      timeout: 60_000,
    });
  }

  it('the installed SessionStart hook wakes the gateway once with OMC_OPENCLAW=1', async () => {
    const { install } = await import('../index.js');
    expect(install({ force: true, skipClaudeCheck: true, verbose: false }).success).toBe(true);

    const result = runSessionStart({ ...process.env, OMC_OPENCLAW: '1' });
    expect(result.status).toBe(0);
    await waitForWake(1);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(wakeLines()).toHaveLength(1);
  }, 90_000);

  it('the installed SessionStart hook sends nothing when OMC_OPENCLAW is not set', async () => {
    const { install } = await import('../index.js');
    expect(install({ force: true, skipClaudeCheck: true, verbose: false }).success).toBe(true);

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.OMC_OPENCLAW;
    expect(runSessionStart(env).status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1000));

    expect(wakeLines()).toHaveLength(0);
  }, 90_000);
});
