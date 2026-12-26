/**
 * `--model-profile` launch flag: argument parsing, the `--model <main>` a
 * profile adds, and what reaches the claude child process.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { extractModelProfileFlag, withProfileMainModel } from '../launch.js';

describe('extractModelProfileFlag', () => {
  it('consumes the flag and the profile name that follows it', () => {
    expect(extractModelProfileFlag(['--madmax', '--model-profile', 'eco', '--print'])).toEqual({
      modelProfile: 'eco',
      missingName: false,
      remainingArgs: ['--madmax', '--print'],
    });
  });

  it('accepts the --model-profile=<name> form', () => {
    expect(extractModelProfileFlag(['--model-profile=eco'])).toEqual({
      modelProfile: 'eco',
      missingName: false,
      remainingArgs: [],
    });
  });

  it('reports a missing name instead of consuming the next flag', () => {
    expect(extractModelProfileFlag(['--model-profile', '--print'])).toEqual({
      modelProfile: undefined,
      missingName: true,
      remainingArgs: ['--print'],
    });
    expect(extractModelProfileFlag(['--model-profile='])).toEqual({
      modelProfile: undefined,
      missingName: true,
      remainingArgs: [],
    });
  });

  it('returns no profile when the flag is absent', () => {
    expect(extractModelProfileFlag(['--madmax'])).toEqual({
      modelProfile: undefined,
      missingName: false,
      remainingArgs: ['--madmax'],
    });
  });

  it('stops at a bare -- and forwards it and everything after it unchanged', () => {
    expect(extractModelProfileFlag(['--model-profile', 'eco', '--', '--model-profile', 'opus'])).toEqual({
      modelProfile: 'eco',
      missingName: false,
      remainingArgs: ['--', '--model-profile', 'opus'],
    });
    expect(extractModelProfileFlag(['--', '--model-profile', 'eco'])).toEqual({
      modelProfile: undefined,
      missingName: false,
      remainingArgs: ['--', '--model-profile', 'eco'],
    });
    expect(extractModelProfileFlag(['--', '--model-profile=eco'])).toEqual({
      modelProfile: undefined,
      missingName: false,
      remainingArgs: ['--', '--model-profile=eco'],
    });
  });
});

describe('withProfileMainModel', () => {
  it('appends --model <main> when the call names no model', () => {
    expect(withProfileMainModel(['--print'], 'haiku')).toEqual(['--print', '--model', 'haiku']);
  });

  it('keeps an explicit --model and --model=<value>', () => {
    expect(withProfileMainModel(['--model', 'opus'], 'haiku')).toEqual(['--model', 'opus']);
    expect(withProfileMainModel(['--model=opus'], 'haiku')).toEqual(['--model=opus']);
  });

  it('leaves the args alone when the profile has no main model', () => {
    expect(withProfileMainModel(['--print'], undefined)).toEqual(['--print']);
  });

  it('puts --model before a bare -- so claude reads it as a flag', () => {
    expect(withProfileMainModel(['--print', '--', 'task text'], 'haiku')).toEqual(['--print', '--model', 'haiku', '--', 'task text']);
    expect(withProfileMainModel(['--', '--model', 'opus'], 'haiku')).toEqual(['--model', 'haiku', '--', '--model', 'opus']);
  });
});

const SHORTCIRCUIT = Symbol('child_process mock short-circuit');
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
        const err: NodeJS.ErrnoException & { __omc?: symbol } = new Error('mocked claude exit');
        err.__omc = SHORTCIRCUIT;
        throw err;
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

describe('launchCommand --model-profile', () => {
  const savedKeys = ['XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'OMC_MODEL_PROFILE', 'OMC_TEAM_MULTIPLEXER'] as const;
  const saved: Record<string, string | undefined> = {};
  let tempDir: string;
  let savedCwd: string;

  beforeEach(() => {
    for (const key of savedKeys) saved[key] = process.env[key];
    tempDir = mkdtempSync(join(tmpdir(), 'omc-model-profile-launch-'));
    savedCwd = process.cwd();
    process.env.XDG_CONFIG_HOME = join(tempDir, 'config');
    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'claude');
    process.env.OMC_TEAM_MULTIPLEXER = 'tmux';
    delete process.env.CLAUDECODE;
    delete process.env.OMC_MODEL_PROFILE;
    mkdirSync(join(tempDir, 'config', 'claude-omc'), { recursive: true });
    writeFileSync(
      join(tempDir, 'config', 'claude-omc', 'config.jsonc'),
      JSON.stringify({
        modelProfiles: {
          eco: { main: 'haiku', agents: { executor: { model: 'haiku' } } },
          bare: { agents: { executor: { model: 'haiku' } } },
        },
      }),
    );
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

  async function runLaunch(argv: string[]): Promise<void> {
    const { launchCommand } = await import('../launch.js');
    try {
      await launchCommand(argv);
    } catch {
      // Expected: the mocked execFileSync throws to end the launch.
    }
  }

  it('passes --model <main> to claude and drops --model-profile', async () => {
    await runLaunch(['--model-profile', 'eco', '--print']);

    expect(capturedArgs).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(capturedArgs).not.toContain('--model-profile');
    expect(capturedArgs).not.toContain('eco');
  });

  it('exports OMC_MODEL_PROFILE to the child environment', async () => {
    await runLaunch(['--model-profile', 'eco']);

    expect(capturedEnv?.OMC_MODEL_PROFILE).toBe('eco');
  });

  it('does not override an explicit --model', async () => {
    await runLaunch(['--model-profile', 'eco', '--model', 'opus']);

    expect(capturedArgs).toEqual(['--model', 'opus']);
  });

  it('launches with a defined --model-profile when the config names a profile that is not defined', async () => {
    writeFileSync(
      join(tempDir, 'config', 'claude-omc', 'config.jsonc'),
      JSON.stringify({ activeModelProfile: 'gone', modelProfiles: { eco: { main: 'haiku' } } }),
    );

    await runLaunch(['--model-profile', 'eco', '--print']);

    expect(capturedArgs).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(capturedEnv?.OMC_MODEL_PROFILE).toBe('eco');
  });

  it('adds no --model when the profile has no main model', async () => {
    await runLaunch(['--model-profile', 'bare']);

    expect(capturedArgs).not.toContain('--model');
  });

  it('exits 1 without launching when the profile name is missing', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runLaunch(['--model-profile'])).resolves.toBeUndefined();

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/--model-profile requires a profile name/));
    expect(capturedArgs).toBeNull();
  });

  it('exits 1 without launching when no config defines the profile name, and lists the defined names', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runLaunch(['--model-profile', 'ecoo'])).resolves.toBeUndefined();

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/ecoo.*eco, bare|eco, bare/));
    expect(capturedArgs).toBeNull();
    expect(process.env.OMC_MODEL_PROFILE).toBeUndefined();
  });
});
