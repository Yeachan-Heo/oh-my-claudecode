/**
 * Tests for the `--headroom` launch flag (src/cli/launch.ts, src/cli/commands/headroom.ts).
 * The state file is written by hand; the proxy process is never started here.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEnvExportPrefix, extractHeadroomFlag } from '../launch.js';
import { headroomStatePath, resolveHeadroomLaunch } from '../commands/headroom.js';

const SAVED_ENV_KEYS = ['OMC_HOME', 'OMC_HEADROOM', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'OMC_PROXY_TRANSPARENT', 'OMC_ALLOW_LOOPBACK_PROXY_PORT'] as const;

function deadPid(): number {
  // The pid of a child that has already exited: nothing else should hold it.
  return spawnSync(process.execPath, ['-e', '']).pid as number;
}

describe('extractHeadroomFlag', () => {
  it('reports the flag as enabled and strips it, keeping every other argument', () => {
    expect(extractHeadroomFlag(['--headroom', '-p', 'x'])).toEqual({ headroomEnabled: true, remainingArgs: ['-p', 'x'] });
  });

  it('leaves the arguments alone and reports disabled without the flag', () => {
    expect(extractHeadroomFlag(['--madmax', '-p', 'x'])).toEqual({ headroomEnabled: false, remainingArgs: ['--madmax', '-p', 'x'] });
  });
});

describe('resolveHeadroomLaunch', () => {
  let root: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(SAVED_ENV_KEYS.map((key) => [key, process.env[key]]));
    root = mkdtempSync(join(tmpdir(), 'omc-headroom-launch-'));
    process.env.OMC_HOME = join(root, 'omc-home');
    for (const key of SAVED_ENV_KEYS) {
      if (key !== 'OMC_HOME') delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of SAVED_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  function writeState(pid: number, port: number): void {
    mkdirSync(dirname(headroomStatePath()), { recursive: true });
    writeFileSync(headroomStatePath(), JSON.stringify({ pid, port }));
  }

  const apiKeyEnv = { OMC_HEADROOM: '1', ANTHROPIC_API_KEY: 'test-key' };

  it('refuses without the OMC_HEADROOM=1 switch', () => {
    writeState(process.pid, 18787);
    const result = resolveHeadroomLaunch({ ANTHROPIC_API_KEY: 'test-key' });
    expect(result.ok).toBe(false);
  });

  it('refuses when ANTHROPIC_BASE_URL is already set', () => {
    writeState(process.pid, 18787);
    const result = resolveHeadroomLaunch({ ...apiKeyEnv, ANTHROPIC_BASE_URL: 'https://x.example' });
    expect(result.ok).toBe(false);
  });

  it('refuses a subscription login: no ANTHROPIC_API_KEY in the environment', () => {
    writeState(process.pid, 18787);
    const result = resolveHeadroomLaunch({ OMC_HEADROOM: '1' });
    expect(result.ok).toBe(false);
  });

  it('refuses when the proxy is not running (no pidfile, or a dead pid)', () => {
    expect(resolveHeadroomLaunch({ ...apiKeyEnv }).ok).toBe(false);
    writeState(deadPid(), 18787);
    expect(resolveHeadroomLaunch({ ...apiKeyEnv }).ok).toBe(false);
  });

  it('returns the loopback address, the port allowance and the transparent marker, with the Remote Control notice', () => {
    writeState(process.pid, 18787);
    const result = resolveHeadroomLaunch({ ...apiKeyEnv });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18787',
      OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787',
      OMC_PROXY_TRANSPARENT: '1',
    });
    expect(result.notice).toContain('Remote Control');
  });
});

describe('--headroom variables reach the tmux shell', () => {
  it('exports the loopback base URL and the transparent marker in the inline export prefix', () => {
    const saved = Object.fromEntries(['ANTHROPIC_BASE_URL', 'OMC_PROXY_TRANSPARENT'].map((key) => [key, process.env[key]]));
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18787';
    process.env.OMC_PROXY_TRANSPARENT = '1';
    try {
      const prefix = buildEnvExportPrefix(['ANTHROPIC_BASE_URL', 'OMC_PROXY_TRANSPARENT']);
      expect(prefix).toContain('export ANTHROPIC_BASE_URL=');
      expect(prefix).toContain('export OMC_PROXY_TRANSPARENT=');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
