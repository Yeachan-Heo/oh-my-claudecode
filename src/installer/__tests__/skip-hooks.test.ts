/**
 * `omc setup --skip-hooks` → `install({ skipHooks: true })`.
 *
 * Calls the real `install()` against a throwaway home (Claude config dir, home,
 * Codex and OMC roots all point into a temp dir) and checks
 * that skipping hooks leaves the user's `settings.json` hooks untouched and
 * writes no standalone hook scripts, while the rest of setup still runs.
 */

import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { OMC_PLUGIN_ROOT_ENV } from '../../lib/env-vars.js';

// install() also syncs the MCP registry into the Codex config and the global
// OMC roots, so every root it can reach is redirected into the fixture.
const SAVED_ENV_KEYS = [
  'CLAUDE_CONFIG_DIR',
  OMC_PLUGIN_ROOT_ENV,
  'CLAUDE_PLUGIN_ROOT',
  'OMC_DEV',
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'OMC_HOME',
  'CLAUDE_MCP_CONFIG_PATH',
  'OMC_MCP_REGISTRY_PATH',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
] as const;

const USER_HOOKS = {
  PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
};

let testRoot: string;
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
  testRoot = mkdtempSync(join(tmpdir(), 'omc-skip-hooks-'));
  testDir = join(testRoot, 'claude');
  const homeDir = join(testRoot, 'home');
  mkdirSync(testDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  savedEnv = {};
  for (const key of SAVED_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CLAUDE_CONFIG_DIR = testDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.CODEX_HOME = join(testRoot, '.codex');
  process.env.OMC_HOME = join(testRoot, '.omc');
  expect(homedir()).toBe(homeDir);
  writeFileSync(join(testDir, 'settings.json'), JSON.stringify({ hooks: USER_HOOKS }, null, 2));
});

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  rmSync(testRoot, { recursive: true, force: true });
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

  it('skipHooks still installs helpers needed by bundled skill scripts', async () => {
    const { install } = await freshInstaller();
    const result = install({ verbose: false, skipClaudeCheck: true, skipHooks: true, noPlugin: true });

    expect(result.success).toBe(true);
    const installed = result.installedSkills.find((entry) => entry.includes('repo-health/'));
    expect(installed).toBeDefined();
    const skillDir = join(testDir, 'skills', installed!.split('/')[0]);
    const probe = spawnSync(
      process.execPath,
      [join(skillDir, 'scripts', 'collect-metrics.mjs'), '--out', join(testRoot, 'probe.csv'), '--date', '2026-02-30'],
      {
        cwd: testDir,
        encoding: 'utf8',
        env: { ...process.env, GH_REPO: '', GH_HOST: '', GH_CONFIG_DIR: join(testRoot, 'empty-gh-config') },
      },
    );
    expect(probe.status, probe.stderr).toBe(2);
    expect(probe.stderr).toContain('invalid --date');
    expect(probe.stderr).not.toContain('missing helper');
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
