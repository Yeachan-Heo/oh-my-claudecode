/**
 * `--model-profile` with a switch that only settings.json sets: the config load sees the switch, so a custom provider
 * that the config routes a role to is registered, and the switch is gone again once the load is over.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SWITCH = 'OMC_TEAM_CUSTOM_PROVIDERS';
let capturedArgs: readonly string[] | null = null;
let capturedEnv: NodeJS.ProcessEnv | null = null;

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFileSync: vi.fn((file: string, args?: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
      if (file === 'claude') {
        capturedArgs = [...(args ?? [])];
        capturedEnv = { ...(options?.env ?? process.env) };
      }
      return Buffer.alloc(0);
    }),
  };
});

vi.mock('../tmux-utils.js', async () => {
  const actual = await vi.importActual<typeof import('../tmux-utils.js')>('../tmux-utils.js');
  return {
    ...actual,
    isClaudeAvailable: () => true,
    resolveLaunchPolicy: () => 'direct' as const,
  };
});

describe('launchCommand --model-profile with a switch set only in settings.json', () => {
  const savedKeys = [
    'HOME',
    'XDG_CONFIG_HOME',
    'CLAUDE_CONFIG_DIR',
    'CLAUDECODE',
    'OMC_CLI_SKIP_PARSE',
    'OMC_MODEL_PROFILE',
    'OMC_TEAM_CUSTOM_PROVIDERS',
    'OMC_TEAM_MULTIPLEXER',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let savedCwd: string;

  beforeEach(() => {
    for (const key of savedKeys) saved[key] = process.env[key];
    tempDir = mkdtempSync(join(tmpdir(), 'omc-model-profile-switches-'));
    savedCwd = process.cwd();
    // The module that reads settings.json runs at import, so the launch module is imported fresh in each test.
    process.env.HOME = join(tempDir, 'home');
    process.env.XDG_CONFIG_HOME = join(tempDir, 'config');
    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'claude');
    process.env.OMC_TEAM_MULTIPLEXER = 'tmux';
    delete process.env.CLAUDECODE;
    delete process.env.OMC_CLI_SKIP_PARSE;
    delete process.env.OMC_MODEL_PROFILE;
    delete process.env[SWITCH];

    mkdirSync(join(tempDir, 'claude'), { recursive: true });
    writeFileSync(join(tempDir, 'claude', 'settings.json'), JSON.stringify({ env: { [SWITCH]: '1' } }));
    mkdirSync(join(tempDir, 'project'), { recursive: true });
    process.chdir(join(tempDir, 'project'));
    capturedArgs = null;
    capturedEnv = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(savedCwd);
    for (const key of savedKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Writes the user config; the custom provider is defined only when `customProviders` is given. */
  function writeUserConfig(customProviders: Record<string, unknown> | undefined): void {
    mkdirSync(join(tempDir, 'config', 'claude-omc'), { recursive: true });
    const team: Record<string, unknown> = { roleRouting: { executor: { provider: 'mycli' } } };
    if (customProviders !== undefined) team.customProviders = customProviders;
    writeFileSync(
      join(tempDir, 'config', 'claude-omc', 'config.jsonc'),
      JSON.stringify({ modelProfiles: { eco: { main: 'haiku' } }, team }),
    );
  }

  async function runLaunch(argv: string[]): Promise<void> {
    vi.resetModules();
    const { launchCommand } = await import('../launch.js');
    await launchCommand(argv);
  }

  it('launches when the role routes to a custom provider that only the settings.json switch registers', async () => {
    writeUserConfig({ mycli: { binary: 'mycli', launchArgs: ['--yes'] } });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(runLaunch(['--model-profile', 'eco', '--print'])).resolves.toBeUndefined();

    expect(capturedArgs).toEqual(expect.arrayContaining(['--model', 'haiku']));
    // The session gets the switch from Claude Code, so the launch does not pass it on, and it leaves process.env after the load.
    expect(capturedEnv?.[SWITCH]).toBeUndefined();
    expect(process.env[SWITCH]).toBeUndefined();
  });

  it('takes the switch out again when the config load throws', async () => {
    writeUserConfig(undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);

    await expect(runLaunch(['--model-profile', 'eco'])).rejects.toThrow(/team\.roleRouting\.executor\.provider: invalid value "mycli"/);

    expect(capturedArgs).toBeNull();
    expect(process.env[SWITCH]).toBeUndefined();
  });
});
