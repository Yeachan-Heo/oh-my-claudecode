import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as platform from '../../../platform/index.js';
import type { CliProbeResult } from '../../../team/cli-detection.js';
import type { BuiltinAgentType } from '../../../team/providers.js';
import { getOmcConfigDir } from '../../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { readAgentCliUpdateState, updateAgentCliUpdateState, type AgentCliVersions } from '../state.js';
import {
  AGENT_CLI_UPDATING_LINES,
  agentCliUpdateRunning,
  isAgentRunning,
  updateAgents,
  updatePlan,
  type AgentCliUpdateDeps,
  type CommandResult,
  type RunningProgram,
} from '../install.js';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const LOCK_NAME = 'agent-cli-update.lock';
const NPM_ROOT = '/usr/lib/node_modules';
const CODEX_REAL = '/usr/lib/node_modules/@openai/codex/bin/codex';
const GEMINI_REAL = '/usr/lib/node_modules/@google/gemini-cli/bin/gemini.js';
const VOLTA_SHIM = '/home/u/.volta/bin/volta-shim';
const VOLTA_CELLAR = '/opt/homebrew/Cellar/volta/1.1.1/bin/volta-shim';
const MISE_CELLAR = '/opt/homebrew/Cellar/mise/2026.12.1/bin/mise';
const OK: CommandResult = { status: 0, stderr: '' };
const UP_TO_DATE = 'All agent CLIs are up to date.';
const CODEX_SKIPPED = 'codex: skipped, it is running; run omc update --agents again when it is idle';
const GEMINI_SKIPPED = 'gemini: skipped, it is running; run omc update --agents again when it is idle';
const CODEX_COMMAND = 'npm install -g @openai/codex@latest';
const CURSOR_SKIPPED = 'cursor: skipped, it is running; run omc update --agents again when it is idle';
const CURSOR_REAL = '/root/.local/share/cursor-agent/versions/1.2/index.js';

// Program paths as the probe and the realpath see them.
const PROBE_PATHS: Partial<Record<BuiltinAgentType, string>> = {
  codex: '/usr/bin/codex',
  gemini: '/usr/bin/gemini',
  cursor: '/root/.local/bin/cursor-agent',
};
const REAL_PATHS: Record<string, string> = {
  '/usr/bin/codex': CODEX_REAL,
  '/usr/bin/gemini': GEMINI_REAL,
  '/root/.local/bin/cursor-agent': CURSOR_REAL,
};
const PACKAGE_DIRS: Record<string, string> = {
  [CODEX_REAL]: '/usr/lib/node_modules/@openai/codex',
  [GEMINI_REAL]: '/usr/lib/node_modules/@google/gemini-cli',
};

let versions: Partial<Record<BuiltinAgentType, string>> = {};
let tmp: string;
let previousEnv: Record<string, string | undefined>;

function probeOf(agent: BuiltinAgentType): CliProbeResult {
  const version = versions[agent];
  const path = PROBE_PATHS[agent];
  if (version === undefined || path === undefined) return { found: false };
  return { found: true, path, version: `${agent} ${version}` };
}

function seed(entries: Record<string, AgentCliVersions>, tried: Record<string, string> = {}): void {
  updateAgentCliUpdateState((state) => ({
    ...state,
    used: Object.fromEntries(Object.keys(entries).map((agent) => [agent, new Date(NOW).toISOString()])),
    agents: entries,
    tried,
  }));
  for (const [agent, value] of Object.entries(entries)) versions[agent as BuiltinAgentType] = value.installed;
}

function makeDeps(
  run: (argv: string[]) => CommandResult = () => OK,
  over: Partial<AgentCliUpdateDeps> = {},
): { deps: AgentCliUpdateDeps; runs: string[][]; checks: BuiltinAgentType[][] } {
  const runs: string[][] = [];
  const checks: BuiltinAgentType[][] = [];
  const deps: AgentCliUpdateDeps = {
    platform: 'linux',
    probe: probeOf,
    check: async (agents) => {
      checks.push(agents);
      return [];
    },
    run: (argv) => {
      runs.push(argv);
      return run(argv);
    },
    readPs: () => '',
    npmGlobalRoot: () => NPM_ROOT,
    realpath: (path) => REAL_PATHS[path] ?? path,
    packageDirOf: (file) => PACKAGE_DIRS[file],
    ...over,
  };
  return { deps, runs, checks };
}

// A program whose npm package sits beside it, as an npm global install on Windows lays it out.
function npmBeside(dir: string, pkg: string): string {
  const pkgDir = join(dir, 'node_modules', ...pkg.split('/'));
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{}');
  return join(dir, 'codex.cmd');
}

function bump(agent: 'codex' | 'gemini', version: string): (argv: string[]) => CommandResult {
  return () => {
    versions[agent] = version;
    return OK;
  };
}

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-cli-install-')));
  previousEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OMC_HOME: process.env.OMC_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    OMC_SECURITY: process.env.OMC_SECURITY,
    PNPM_HOME: process.env.PNPM_HOME,
    VOLTA_HOME: process.env.VOLTA_HOME,
  };
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  process.env.OMC_HOME = join(tmp, 'omc');
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
  delete process.env.OMC_SECURITY;
  delete process.env.PNPM_HOME;
  delete process.env.VOLTA_HOME;
  clearSecurityConfigCache();
  versions = {};
});

afterEach(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearSecurityConfigCache();
  rmSync(tmp, { recursive: true, force: true });
});

describe('updatePlan', () => {
  it('installs an npm global program with npm', () => {
    expect(updatePlan('codex', '/usr/bin/codex', CODEX_REAL, '0.177.0', NPM_ROOT)).toEqual(['npm', 'install', '-g', '@openai/codex@latest']);
  });

  it('uses the package of opencode by its major version', () => {
    expect(updatePlan('opencode', '/usr/bin/opencode', '/usr/lib/node_modules/opencode-ai/bin/opencode', '1.9.0', NPM_ROOT)).toEqual(['npm', 'install', '-g', 'opencode-ai@latest']);
    expect(updatePlan('opencode', '/usr/bin/opencode', '/usr/lib/node_modules/@opencode/cli/bin/opencode', '2.1.0', NPM_ROOT)).toEqual(['npm', 'install', '-g', '@opencode/cli@latest']);
  });

  it('upgrades a Homebrew formula and a Homebrew cask', () => {
    expect(updatePlan('codex', '/opt/homebrew/bin/codex', '/opt/homebrew/Cellar/codex/0.177.0/bin/codex', '0.177.0')).toEqual(['brew', 'upgrade', 'codex']);
    expect(updatePlan('codex', '/opt/homebrew/bin/codex', '/opt/homebrew/Caskroom/codex/0.177.0/bin/codex', '0.177.0')).toEqual(['brew', 'upgrade', '--cask', 'codex']);
  });

  it('upgrades openhands installed by uv', () => {
    expect(updatePlan('openhands', '/root/.local/bin/openhands', '/root/.local/share/uv/tools/openhands/bin/openhands', '1.0.0')).toEqual(['uv', 'tool', 'upgrade', 'openhands']);
  });

  it.each([
    ['mise from Homebrew', '/home/u/.local/share/mise/shims/codex', MISE_CELLAR],
    ['mise without Homebrew', '/home/u/.local/share/mise/shims/codex', '/home/u/.local/bin/mise'],
    ['Volta from Homebrew', '/home/u/.volta/bin/codex', VOLTA_CELLAR],
    ['Volta', '/home/u/.volta/bin/codex', VOLTA_SHIM],
    ['a pnpm global script', '/home/u/.local/share/pnpm/codex', '/home/u/.local/share/pnpm/codex'],
    ['a pnpm global script on macOS', '/Users/u/Library/pnpm/codex', '/Users/u/Library/pnpm/codex'],
    ['an asdf install', '/home/u/.asdf/installs/codex/0.177.0/bin/codex', '/home/u/.asdf/installs/codex/0.177.0/bin/codex'],
  ])('gives no command for %s', (_name, binaryPath, realPath) => {
    expect(updatePlan('codex', binaryPath, realPath, '0.177.0', NPM_ROOT)).toBeUndefined();
  });

  it('gives no command for a program in PNPM_HOME once pnpm has its global store there', () => {
    process.env.PNPM_HOME = join(tmp, 'pnpm-home');
    mkdirSync(join(tmp, 'pnpm-home', 'global'), { recursive: true });
    expect(updatePlan('codex', join(tmp, 'pnpm-home', 'codex'), join(tmp, 'pnpm-home', 'codex'), '0.177.0')).toBeUndefined();
  });

  it('gives no command for a program under VOLTA_HOME, whatever its file is called', () => {
    process.env.VOLTA_HOME = join(tmp, 'volta');
    expect(updatePlan('codex', join(tmp, 'volta', 'bin', 'codex.exe'), join(tmp, 'volta', 'bin', 'codex.exe'), '0.177.0')).toBeUndefined();
  });

  it('does not take a program in a PNPM_HOME shared with other programs for a pnpm one', () => {
    process.env.PNPM_HOME = join(tmp, 'bin');
    expect(updatePlan('codex', join(tmp, 'bin', 'codex'), join(tmp, 'bin', 'codex'), '0.177.0')).toEqual(['codex', 'update']);
  });

  it('uses the own update command of an agent in the table and gives none for the rest', () => {
    expect(updatePlan('cursor', '/root/.local/bin/cursor-agent', '/root/.local/share/cursor-agent/versions/1.2/cursor-agent', '2026.12.29')).toEqual(['cursor-agent', 'update']);
    expect(updatePlan('antigravity', '/home/u/.local/bin/agy', '/home/u/.local/bin/agy', '1.0.0')).toEqual(['agy', 'update']);
    expect(updatePlan('gemini', '/home/u/bin/gemini', '/home/u/bin/gemini', '1.2.0')).toBeUndefined();
  });

  it('gives codex its own update command from 0.126.0 on', () => {
    expect(updatePlan('codex', '/home/u/bin/codex', '/home/u/bin/codex', '0.177.0')).toEqual(['codex', 'update']);
    expect(updatePlan('codex', '/home/u/bin/codex', '/home/u/bin/codex', '0.125.0')).toBeUndefined();
  });
});

describe('isAgentRunning', () => {
  const CODEX_PROGRAM: RunningProgram = { name: 'codex', binaryPath: '/usr/bin/codex', realPath: CODEX_REAL, installDir: '/usr/lib/node_modules/@openai/codex/' };
  const GEMINI_PROGRAM: RunningProgram = { name: 'gemini', binaryPath: '/usr/bin/gemini', realPath: GEMINI_REAL, installDir: '/usr/lib/node_modules/@google/gemini-cli/' };
  const CURSOR_PROGRAM: RunningProgram = {
    name: 'cursor-agent',
    binaryPath: '/root/.local/share/cursor-agent/versions/1.2/cursor-agent',
    realPath: '/root/.local/share/cursor-agent/versions/1.2/index.js',
  };

  it.each([
    ['node /usr/lib/node_modules/@openai/codex/bin/codex', CODEX_PROGRAM],
    ['node --no-warnings=X /usr/bin/gemini', GEMINI_PROGRAM],
    ['node --max-old-space-size=4096 --no-warnings /usr/bin/gemini', GEMINI_PROGRAM],
    ['/root/.local/share/cursor-agent/versions/1.2/node /root/.local/share/cursor-agent/versions/1.2/index.js', CURSOR_PROGRAM],
  ])('counts "%s" as running', (line, program) => {
    expect(isAgentRunning(line, program)).toBe(true);
  });

  it('counts a process inside the install directory as running', () => {
    expect(isAgentRunning('node /usr/lib/node_modules/@openai/codex/bin/helper.js', CODEX_PROGRAM)).toBe(true);
  });

  it('does not count an unrelated process', () => {
    expect(isAgentRunning('bash -c sleep 5\nvim notes.md', CODEX_PROGRAM)).toBe(false);
  });
});

describe('updateAgents', () => {
  it('updates an outdated agent that is not running', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(bump('codex', '0.180.0'));
    const result = await updateAgents({}, deps);
    expect(result).toEqual({ lines: ['codex: updated 0.177.0 -> 0.180.0'], failed: false });
    expect(runs).toEqual([['npm', 'install', '-g', '@openai/codex@latest']]);
    expect(readAgentCliUpdateState().agents.codex).toEqual({ installed: '0.180.0', latest: '0.180.0' });
  });

  it('says so when nothing is outdated', async () => {
    seed({ codex: { installed: '0.180.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps();
    expect(await updateAgents({}, deps)).toEqual({ lines: [UP_TO_DATE], failed: false });
    expect(runs).toEqual([]);
  });

  it('lists the outdated agents in check mode without installing', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs, checks } = makeDeps();
    expect(await updateAgents({ check: true }, deps)).toEqual({ lines: ['codex: update available 0.177.0 -> 0.180.0'], failed: false });
    expect(checks).toEqual([['codex']]);
    expect(runs).toEqual([]);
  });

  it('checks the agents a team used, and every installed agent when none was used', async () => {
    const { deps, checks } = makeDeps();
    await updateAgents({ check: true }, deps);
    expect(checks[0]).toEqual(expect.arrayContaining(['codex', 'gemini', 'grok']));
    expect(checks[0]).not.toContain('claude');
  });

  it.each([
    ['node /usr/lib/node_modules/@openai/codex/bin/codex', 'codex', CODEX_SKIPPED],
    ['node /usr/bin/gemini', 'gemini', GEMINI_SKIPPED],
    ['node --no-warnings=X /usr/bin/gemini', 'gemini', GEMINI_SKIPPED],
    ['node --max-old-space-size=4096 --no-warnings /usr/bin/gemini', 'gemini', GEMINI_SKIPPED],
  ])('skips a running program: "%s"', async (psRow, agent, skipped) => {
    seed(agent === 'codex'
      ? { codex: { installed: '0.177.0', latest: '0.180.0' } }
      : { gemini: { installed: '1.2.0', latest: '1.4.0' } });
    const { deps, runs } = makeDeps(undefined, { readPs: () => psRow });
    expect(await updateAgents({}, deps)).toEqual({ lines: [skipped], failed: false });
    expect(runs).toEqual([]);
  });

  it('skips a cursor-agent that runs from its versions directory', async () => {
    seed({ cursor: { installed: '1.2.0', latest: '1.4.0' } });
    const { deps, runs } = makeDeps(undefined, {
      readPs: () => '/root/.local/share/cursor-agent/versions/1.2/node /root/.local/share/cursor-agent/versions/1.2/index.js',
    });
    expect(await updateAgents({}, deps)).toEqual({ lines: [CURSOR_SKIPPED], failed: false });
    expect(runs).toEqual([]);
  });

  it('treats a ps failure as busy', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(undefined, { readPs: () => undefined });
    expect(await updateAgents({}, deps)).toEqual({ lines: [CODEX_SKIPPED], failed: false });
    expect(runs).toEqual([]);
  });

  it('does not update while the lock is held', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const handle = acquireFileLockSync(getGlobalOmcStatePath(LOCK_NAME));
    if (handle === null) throw new Error('the lock was not acquired');
    try {
      const { deps, runs } = makeDeps();
      expect(await updateAgents({}, deps)).toEqual({ lines: [...AGENT_CLI_UPDATING_LINES], failed: false });
      expect(runs).toEqual([]);
    } finally {
      releaseFileLockSync(handle);
    }
  });

  it('says still when the installer leaves the version and records the latest as tried', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps } = makeDeps();
    expect(await updateAgents({}, deps)).toEqual({
      lines: [`codex: still 0.177.0 after "${CODEX_COMMAND}"; this installer may not have 0.180.0 yet`],
      failed: false,
    });
    expect(readAgentCliUpdateState().tried).toEqual({ codex: '0.180.0' });
  });

  it('says the update ran when the new version cannot be read, without calling the old one current and without marking it tried', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(() => {
      delete versions.codex;
      return OK;
    });
    expect(await updateAgents({}, deps)).toEqual({
      lines: [`codex: updated with "${CODEX_COMMAND}", but its new version could not be read`],
      failed: false,
    });
    expect(runs).toEqual([['npm', 'install', '-g', '@openai/codex@latest']]);
    expect(readAgentCliUpdateState().tried).toEqual({});
  });

  it('reports a failed command with its exit code and the last five stderr lines', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const stderr = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'].join('\n');
    const { deps } = makeDeps(() => ({ status: 243, stderr }));
    expect(await updateAgents({}, deps)).toEqual({
      lines: [`codex: update failed (exit 243): ${CODEX_COMMAND}`, '  e3', '  e4', '  e5', '  e6', '  e7'],
      failed: true,
    });
  });

  it('auto skips a version already in tried, while a manual run tries it again', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } }, { codex: '0.180.0' });
    const auto = makeDeps(bump('codex', '0.180.0'));
    expect(await updateAgents({ auto: true }, auto.deps)).toEqual({ lines: [], failed: false });
    expect(auto.runs).toEqual([]);
    const manual = makeDeps(bump('codex', '0.180.0'));
    expect(await updateAgents({}, manual.deps)).toEqual({ lines: ['codex: updated 0.177.0 -> 0.180.0'], failed: false });
    expect(manual.runs).toHaveLength(1);
  });

  it('auto installs nothing when the security config disables auto update', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps();
    expect(await updateAgents({ auto: true }, deps)).toEqual({ lines: [], failed: false });
    expect(runs).toEqual([]);
  });

  it('auto writes its lines to the update log', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps } = makeDeps(bump('codex', '0.180.0'));
    await updateAgents({ auto: true }, deps);
    const log = readFileSync(join(getOmcConfigDir(), 'agent-cli-updates.log'), 'utf8');
    expect(log).toContain('codex: updated 0.177.0 -> 0.180.0');
  });

  it('auto writes the agents it could not check to the update log before returning', async () => {
    const { deps } = makeDeps(undefined, { check: async () => ['codex'] });
    expect(await updateAgents({ auto: true }, deps)).toEqual({ lines: ['codex: could not check the newest version'], failed: false });
    const log = readFileSync(join(getOmcConfigDir(), 'agent-cli-updates.log'), 'utf8');
    expect(log).toContain('codex: could not check the newest version');
  });

  it.each([
    ['Volta', VOLTA_SHIM],
    ['mise from Homebrew', MISE_CELLAR],
  ])('gives the message and no command for a program installed by %s', async (_name, realPath) => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(undefined, { realpath: () => realPath, npmGlobalRoot: () => undefined });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['codex: installed by another tool; update it there'], failed: false });
    expect(runs).toEqual([]);
  });

  it('on Windows gives the other-tool line for a program that mise, Volta or pnpm installed', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    process.env.VOLTA_HOME = join(tmp, 'volta');
    process.env.PNPM_HOME = join(tmp, 'pnpm');
    mkdirSync(join(tmp, 'pnpm', 'global'), { recursive: true });
    for (const path of [join(tmp, 'mise', 'shims', 'codex.exe'), join(tmp, 'volta', 'bin', 'codex.exe'), join(tmp, 'pnpm', 'codex.cmd')]) {
      const { deps, runs } = makeDeps(undefined, { platform: 'win32', probe: () => ({ found: true, path, version: 'codex 0.177.0' }) });
      expect(await updateAgents({}, deps)).toEqual({ lines: ['codex: installed by another tool; update it there'], failed: false });
      expect(runs).toEqual([]);
    }
  });

  it('on Windows prints the npm command when npm installed the program beside its shim', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const shim = npmBeside(join(tmp, 'npm'), '@openai/codex');
    const { deps, runs } = makeDeps(undefined, { platform: 'win32', probe: () => ({ found: true, path: shim, version: 'codex 0.177.0' }) });
    expect(await updateAgents({}, deps)).toEqual({ lines: [`codex: run this to update: ${CODEX_COMMAND}`], failed: false });
    expect(runs).toEqual([]);
  });

  it('on Windows does not print the npm command for a codex that npm did not install', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(undefined, { platform: 'win32', probe: () => ({ found: true, path: join(tmp, 'winget', 'codex.exe'), version: 'codex 0.177.0' }) });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['codex: run this to update: codex update'], failed: false });
    expect(runs).toEqual([]);
  });

  it('on Windows gives no command for a codex before its own update command that npm did not install', async () => {
    seed({ codex: { installed: '0.125.0', latest: '0.180.0' } });
    const { deps, runs } = makeDeps(undefined, { platform: 'win32', probe: () => ({ found: true, path: join(tmp, 'winget', 'codex.exe'), version: 'codex 0.125.0' }) });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['codex: installed by another tool; update it there'], failed: false });
    expect(runs).toEqual([]);
  });

  it('says it could not check an agent whose newest version cannot be read, and not that all are up to date', async () => {
    const { deps, runs } = makeDeps(undefined, { check: async () => ['codex'] });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['codex: could not check the newest version'], failed: false });
    expect(runs).toEqual([]);
  });

  it('does not install an agent that is already at the newest version', async () => {
    seed({ codex: { installed: '0.177.0', latest: '0.180.0' } });
    versions.codex = '0.180.0';
    const { deps, runs } = makeDeps();
    expect(await updateAgents({}, deps)).toEqual({ lines: [UP_TO_DATE], failed: false });
    expect(runs).toEqual([]);
  });

  it('picks the opencode package by the version probed now, not the one the state recorded', async () => {
    seed({ opencode: { installed: '1.9.0', latest: '2.1.0' } });
    let current = '2.0.0';
    const { deps, runs } = makeDeps(() => {
      current = '2.1.0';
      return OK;
    }, {
      probe: (agent) => (agent === 'opencode' ? { found: true, path: '/usr/bin/opencode', version: `opencode ${current}` } : probeOf(agent)),
      realpath: () => '/usr/lib/node_modules/@opencode/cli/bin/opencode',
    });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['opencode: updated 2.0.0 -> 2.1.0'], failed: false });
    expect(runs).toEqual([['npm', 'install', '-g', '@opencode/cli@latest']]);
  });

  it('on Windows prints the own update command of an agent that has one', async () => {
    seed({ cursor: { installed: '1.2.0', latest: '1.4.0' } });
    const { deps, runs } = makeDeps(undefined, { platform: 'win32' });
    expect(await updateAgents({}, deps)).toEqual({ lines: ['cursor: run this to update: cursor-agent update'], failed: false });
    expect(runs).toEqual([]);
  });
});

describe('agentCliUpdateRunning', () => {
  it('is false without a lock file and creates no state directory', () => {
    expect(agentCliUpdateRunning()).toBe(false);
    expect(existsSync(dirname(getGlobalOmcStatePath(LOCK_NAME)))).toBe(false);
  });

  it('is false for a lock whose owner is gone, and does not take or remove that lock', () => {
    mkdirSync(dirname(getGlobalOmcStatePath(LOCK_NAME)), { recursive: true });
    writeFileSync(getGlobalOmcStatePath(LOCK_NAME), JSON.stringify({ pid: 2147483646, timestamp: NOW }));
    expect(agentCliUpdateRunning()).toBe(false);
    expect(readFileSync(getGlobalOmcStatePath(LOCK_NAME), 'utf8')).toContain('2147483646');
  });

  it('is false when the live owner PID now has another start identity', () => {
    mkdirSync(dirname(getGlobalOmcStatePath(LOCK_NAME)), { recursive: true });
    writeFileSync(getGlobalOmcStatePath(LOCK_NAME), JSON.stringify({ pid: process.pid, timestamp: NOW, start: 'original-start' }));
    const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('reused-start');
    try {
      expect(agentCliUpdateRunning()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('is true when the live owner PID still has the recorded start identity', () => {
    mkdirSync(dirname(getGlobalOmcStatePath(LOCK_NAME)), { recursive: true });
    writeFileSync(getGlobalOmcStatePath(LOCK_NAME), JSON.stringify({ pid: process.pid, timestamp: NOW, start: 'same-start' }));
    const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('same-start');
    try {
      expect(agentCliUpdateRunning()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('is true when the start identity of the live owner PID cannot be read', () => {
    mkdirSync(dirname(getGlobalOmcStatePath(LOCK_NAME)), { recursive: true });
    writeFileSync(getGlobalOmcStatePath(LOCK_NAME), JSON.stringify({ pid: process.pid, timestamp: NOW, start: 'original-start' }));
    const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(null);
    try {
      expect(agentCliUpdateRunning()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('is true while the lock is held and false once it is released', () => {
    expect(agentCliUpdateRunning()).toBe(false);
    const handle = acquireFileLockSync(getGlobalOmcStatePath(LOCK_NAME));
    if (handle === null) throw new Error('the lock was not acquired');
    expect(agentCliUpdateRunning()).toBe(true);
    releaseFileLockSync(handle);
    expect(agentCliUpdateRunning()).toBe(false);
    expect(existsSync(getGlobalOmcStatePath(LOCK_NAME))).toBe(false);
  });
});
