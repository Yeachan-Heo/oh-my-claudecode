/**
 * `omc setup --skip-hooks` → `install({ skipHooks: true })`.
 *
 * Calls the real `install()` against a throwaway `CLAUDE_CONFIG_DIR` and checks
 * that skipping hooks leaves the user's `settings.json` hooks untouched and
 * writes no standalone hook scripts, while the rest of setup still runs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OMC_PLUGIN_ROOT_ENV } from '../../lib/env-vars.js';

const SAVED_ENV_KEYS = ['CLAUDE_CONFIG_DIR', OMC_PLUGIN_ROOT_ENV, 'CLAUDE_PLUGIN_ROOT', 'OMC_DEV'] as const;

const USER_HOOKS = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
};

let testDir: string;
let savedEnv: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string | undefined>>;

async function freshInstaller() {
  vi.resetModules();
  return await import('../index.js');
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(testDir, 'settings.json'), 'utf8'));
}

function hookScripts(): string[] {
  const dir = join(testDir, 'hooks');
  return existsSync(dir) ? readdirSync(dir) : [];
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'omc-skip-hooks-'));
  savedEnv = {};
  for (const key of SAVED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CLAUDE_CONFIG_DIR = testDir;
  writeFileSync(join(testDir, 'settings.json'), JSON.stringify({ hooks: USER_HOOKS }, null, 2));
});

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  rmSync(testDir, { recursive: true, force: true });
});

describe('install() — skipHooks', () => {
  it('skipHooks=true leaves settings.json hooks untouched and writes no hook scripts', async () => {
    const { install } = await freshInstaller();
    const result = install({ verbose: false, skipClaudeCheck: true, skipHooks: true });

    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(false);
    expect(readSettings().hooks).toEqual(USER_HOOKS);
    expect(hookScripts()).toEqual([]);

    // The rest of setup still runs.
    expect(existsSync(join(testDir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(testDir, 'hud', 'omc-hud.mjs'))).toBe(true);
  });

  it('without skipHooks, OMC hooks are merged next to the user hook (control)', async () => {
    const { install } = await freshInstaller();
    const result = install({ verbose: false, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    const hooks = readSettings().hooks as Record<string, unknown>;
    expect(Object.keys(hooks).length).toBeGreaterThan(1);
    expect(JSON.stringify(hooks.PreToolUse)).toContain('echo user-hook');
    expect(hookScripts().length).toBeGreaterThan(0);
  });
});
