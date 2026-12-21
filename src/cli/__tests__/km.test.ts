import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { kmCommand } from '../commands/km.js';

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

  it('anchors the mode file at the git root when run from a subdirectory, like the standalone hook', () => {
    execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
    const subdir = join(dir, 'docs');
    mkdirSync(subdir);
    const localEnv = { OMC_KNOWLEDGE_MODE: '1' };

    expect(kmCommand('on', { cwd: subdir, env: localEnv })).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, '.omc', 'state', 'work-context.json'), 'utf8')).mode).toBe('knowledge');
    expect(existsSync(join(subdir, '.omc'))).toBe(false);
  });

  it('keeps a workspace marker below the git top-level as the mode anchor', () => {
    const repo = mkdtempSync(join(homedir(), 'omc-km-marker-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      const project = join(repo, 'projects');
      const subdir = join(project, 'docs');
      mkdirSync(subdir, { recursive: true });
      writeFileSync(join(project, '.omc-workspace'), '{}');

      expect(kmCommand('on', { cwd: subdir, env: { OMC_KNOWLEDGE_MODE: '1' } })).toBe(0);
      expect(JSON.parse(readFileSync(join(project, '.omc', 'state', 'work-context.json'), 'utf8')).mode).toBe('knowledge');
      expect(existsSync(join(repo, '.omc'))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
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
});
