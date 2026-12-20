import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveOmcCliPrefix } from '../../utils/omc-cli-rendering.js';
import { kmCommand } from '../commands/km.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

describe('omc km', () => {
  let dir: string;
  let stateDir: string;
  let printed: string[];
  let errors: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-km-'));
    stateDir = join(dir, 'omc-state');
    printed = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const env = (switchValue?: string): NodeJS.ProcessEnv => ({
    OMC_STATE_DIR: stateDir,
    ...(switchValue === undefined ? {} : { OMC_KNOWLEDGE_MODE: switchValue }),
  });
  const stateFile = (): string => join(getOmcRoot(dir, env()), 'state', 'work-context.json');
  const storedMode = (): unknown => JSON.parse(readFileSync(stateFile(), 'utf8')).mode;

  it('on, off and auto store the matching mode in the work context state file', () => {
    expect(kmCommand('on', { cwd: dir, env: env('1') })).toBe(0);
    expect(storedMode()).toBe('knowledge');

    expect(kmCommand('off', { cwd: dir, env: env('1') })).toBe(0);
    expect(storedMode()).toBe('dev');

    expect(kmCommand('auto', { cwd: dir, env: env('1') })).toBe(0);
    expect(storedMode()).toBe('auto');
  });

  it('stores the mode at the worktree root when invoked from a subdirectory', () => {
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    const subdir = join(dir, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });

    expect(kmCommand('on', { cwd: subdir, env: { OMC_KNOWLEDGE_MODE: '1' } })).toBe(0);

    const rootState = join(dir, '.omc', 'state', 'work-context.json');
    expect(JSON.parse(readFileSync(rootState, 'utf8')).mode).toBe('knowledge');
    expect(existsSync(join(subdir, '.omc'))).toBe(false);
  });

  it('preserves submodule identity for centralized mode storage', () => {
    const git = (cwd: string, ...args: string[]): void => {
      execFileSync('git', args, {
        cwd,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      });
    };
    const parent = join(dir, 'parent');
    const source = join(dir, 'source');
    const submodule = join(parent, 'submodule');
    mkdirSync(parent);
    mkdirSync(source);
    git(parent, 'init', '--quiet');
    writeFileSync(join(parent, 'README.md'), 'parent');
    git(parent, 'add', 'README.md');
    git(parent, 'commit', '-m', 'init', '--quiet');
    git(source, 'init', '--quiet');
    writeFileSync(join(source, 'README.md'), 'submodule');
    git(source, 'add', 'README.md');
    git(source, 'commit', '-m', 'init', '--quiet');
    git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', source, 'submodule');
    git(parent, 'commit', '-m', 'add submodule', '--quiet');

    const centralizedEnv = env('1');
    expect(kmCommand('on', { cwd: submodule, env: centralizedEnv })).toBe(0);

    const submoduleRoot = getOmcRoot(submodule, centralizedEnv);
    const parentRoot = getOmcRoot(parent, centralizedEnv);
    expect(submoduleRoot).not.toBe(parentRoot);
    expect(JSON.parse(readFileSync(join(submoduleRoot, 'state', 'work-context.json'), 'utf8')).mode).toBe('knowledge');
    expect(existsSync(join(parentRoot, 'state', 'work-context.json'))).toBe(false);
  });

  it('honors a workspace marker below the enclosing git root', () => {
    const base = mkdtempSync(join(homedir(), 'omc-km-workspace-'));
    try {
      const repo = join(base, 'repo');
      const workspace = join(repo, 'workspace');
      const subdir = join(workspace, 'sub');
      mkdirSync(subdir, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');

      expect(kmCommand('on', { cwd: subdir, env: { OMC_KNOWLEDGE_MODE: '1' } })).toBe(0);

      const statePath = join(workspace, '.omc', 'state', 'work-context.json');
      expect(JSON.parse(readFileSync(statePath, 'utf8')).mode).toBe('knowledge');
      expect(existsSync(join(repo, '.omc'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('on leaves a state file that already says knowledge exactly as it is', () => {
    const path = stateFile();
    expect(kmCommand('on', { cwd: dir, env: env('1') })).toBe(0);
    const formatted = '{ "mode":   "knowledge" }';
    writeFileSync(path, formatted);

    expect(kmCommand('on', { cwd: dir, env: env('1') })).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(formatted);
  });

  it('status prints the stored mode and whether the switch is on', () => {
    kmCommand('on', { cwd: dir, env: env('1') });
    printed = [];

    expect(kmCommand('status', { cwd: dir, env: env('1') })).toBe(0);
    expect(printed).toEqual(['mode: knowledge', 'switch OMC_KNOWLEDGE_MODE: on']);

    printed = [];
    expect(kmCommand('status', { cwd: dir, env: env() })).toBe(0);
    expect(printed).toEqual(['mode: knowledge', 'switch OMC_KNOWLEDGE_MODE: off']);
  });

  it('status reads a missing or broken state file as auto', () => {
    expect(kmCommand('status', { cwd: dir, env: env() })).toBe(0);
    expect(printed[0]).toBe('mode: auto');

    kmCommand('on', { cwd: dir, env: env('1') });
    writeFileSync(stateFile(), '{not json');
    printed = [];
    expect(kmCommand('status', { cwd: dir, env: env() })).toBe(0);
    expect(printed[0]).toBe('mode: auto');
  });

  it('returns 1 and names the failure when the state cannot be written', () => {
    writeFileSync(stateDir, 'a file where the state directory should be');
    expect(kmCommand('on', { cwd: dir, env: env('1') })).toBe(1);
    expect(errors[0]).toContain('[OMC] Failed to update the work context mode');
  });

  it('wires on, off, auto and status in the root program to the stored mode', async () => {
    const previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    vi.stubEnv('OMC_STATE_DIR', stateDir);
    vi.stubEnv('OMC_KNOWLEDGE_MODE', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      vi.resetModules();
      const { buildProgram } = await import('../index.js');
      const program = buildProgram();
      const km = program.commands.find((command) => command.name() === 'km');
      expect(km?.commands.map((command) => command.name())).toEqual(['on', 'off', 'auto', 'status']);

      for (const [action, mode] of [
        ['on', 'knowledge'],
        ['off', 'dev'],
        ['auto', 'auto'],
      ] as const) {
        await program.parseAsync(['node', 'omc', 'km', action], { from: 'node' });
        expect(exit).toHaveBeenLastCalledWith(0);
        expect(storedMode()).toBe(mode);
      }

      await program.parseAsync(['node', 'omc', 'km', 'status'], { from: 'node' });
      expect(printed).toContain('mode: auto');
      expect(printed).toContain('switch OMC_KNOWLEDGE_MODE: on');
    } finally {
      vi.unstubAllEnvs();
      if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
    }
  });

  it('on tells the user when the switch that enables the hook note is not set', () => {
    expect(kmCommand('on', { cwd: dir, env: env() })).toBe(0);
    expect(printed).toContain('OMC_KNOWLEDGE_MODE=1 is not set: the work context note stays off until it is.');

    printed = [];
    expect(kmCommand('on', { cwd: dir, env: env('1') })).toBe(0);
    expect(printed).toEqual(['mode: knowledge']);
  });

  it('documents the plugin-bundled CLI fallback for a plugin-only install', () => {
    const pluginOnlyEnv = { PATH: '', CLAUDE_PLUGIN_ROOT: REPO_ROOT } as NodeJS.ProcessEnv;
    const prefix = resolveOmcCliPrefix({ omcAvailable: false, env: pluginOnlyEnv });
    expect(prefix).toBe('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs');
    const skill = readFileSync(join(REPO_ROOT, 'skills', 'km', 'SKILL.md'), 'utf8');
    expect(skill).toContain('node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs');
    expect(skill).toContain('`omc km $ARGUMENTS`');
  });
});
