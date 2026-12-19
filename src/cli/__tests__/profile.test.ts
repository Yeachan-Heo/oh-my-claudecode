import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  statSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { profileCommand } from '../commands/profile.js';
import { extractProfileFlag, launchCommand } from '../launch.js';

const ENV_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'OMC_PROFILES_DIR',
  'CLAUDE_CONFIG_DIR',
  'CLAUDECODE',
  'OMC_NOTIFY',
  'OMC_TEST_OUT',
  'PATH',
] as const;

let tempRoot: string;
let savedEnv: Record<string, string | undefined>;

function profilesRoot(): string {
  return join(process.env.XDG_CONFIG_HOME!, 'claude-omc', 'profiles');
}

function profileDir(name: string): string {
  return join(profilesRoot(), name);
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runProfile(
  args: string[],
  runSetup: (dir: string) => number = () => 0,
): Promise<RunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    stdout.push(parts.join(' '));
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr.push(parts.join(' '));
  });
  process.exitCode = undefined;
  try {
    await profileCommand({ runSetup: (dir) => runSetup(dir) }).parseAsync(args, { from: 'user' });
    return { code: Number(process.exitCode ?? 0), stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.exitCode = undefined;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'omc-profile-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = join(tempRoot, 'home');
  process.env.XDG_CONFIG_HOME = join(tempRoot, 'xdg');
  delete process.env.OMC_PROFILES_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDECODE;
  mkdirSync(process.env.HOME, { recursive: true });
  mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('omc profile create / list', () => {
  it('creates an empty profile directory under the profiles root and lists it', async () => {
    const setup = vi.fn(() => 0);
    const created = await runProfile(['create', 'praca'], setup);

    expect(created.code).toBe(0);
    expect(existsSync(profileDir('praca'))).toBe(true);
    expect(setup).toHaveBeenCalledWith(profileDir('praca'));

    const listed = await runProfile(['list']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('praca');
  });

  it('removes a profile whose setup fails and exits 1', async () => {
    const result = await runProfile(['create', 'praca'], () => 1);

    expect(result.code).toBe(1);
    expect(existsSync(profileDir('praca'))).toBe(false);
  });

  it('rejects a name that escapes the profiles root with exit 2 and creates nothing outside it', async () => {
    const result = await runProfile(['create', '../x']);

    expect(result.code).toBe(2);
    expect(existsSync(join(process.env.XDG_CONFIG_HOME!, 'claude-omc', 'x'))).toBe(false);
    expect(existsSync(join(tempRoot, 'x'))).toBe(false);
  });

  it('honours OMC_PROFILES_DIR as the profiles root', async () => {
    const custom = join(tempRoot, 'custom-root');
    process.env.OMC_PROFILES_DIR = custom;

    await runProfile(['create', 'praca']);

    expect(existsSync(join(custom, 'praca'))).toBe(true);
    expect(existsSync(profileDir('praca'))).toBe(false);
  });
});

describe('omc profile create --clone', () => {
  function seedSource(): void {
    const source = profileDir('praca');
    mkdirSync(join(source, 'projects', 'x'), { recursive: true });
    mkdirSync(join(source, 'plugins', 'p'), { recursive: true });
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    writeFileSync(join(source, '.credentials.json'), '{"token":"secret"}');
    writeFileSync(join(source, '.claude.json'), '{}');
    writeFileSync(join(source, 'projects', 'x', 'session.jsonl'), '{}');
    writeFileSync(join(source, 'plugins', 'p', 'plugin.json'), '{}');
    mkdirSync(join(source, '.omc'), { recursive: true });
    writeFileSync(join(source, '.omc', 'state.json'), '{}');
    writeFileSync(join(source, 'CLAUDE.md'), '# memory');
    mkdirSync(join(source, 'skills'), { recursive: true });
    writeFileSync(join(source, 'skills', 'skill.md'), '# skill');
    writeFileSync(join(source, 'other.txt'), 'extra');
  }

  it('copies the listed files and never copies credentials, projects or .omc', async () => {
    await runProfile(['create', 'praca']);
    seedSource();

    const result = await runProfile(['create', 'kopia', '--clone', 'praca']);

    expect(result.code).toBe(0);
    expect(readFileSync(join(profileDir('kopia'), 'settings.json'), 'utf8')).toBe('{"a":1}');
    expect(readFileSync(join(profileDir('kopia'), 'skills', 'skill.md'), 'utf8')).toBe('# skill');
    expect(existsSync(join(profileDir('kopia'), '.credentials.json'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.claude.json'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), 'projects'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.omc'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), 'other.txt'))).toBe(false);
  });

  it('copies everything except secrets, projects and .omc with --clone-all', async () => {
    await runProfile(['create', 'praca']);
    seedSource();

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(readFileSync(join(profileDir('kopia'), 'other.txt'), 'utf8')).toBe('extra');
    expect(existsSync(join(profileDir('kopia'), '.credentials.json'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.claude.json'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), 'projects'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.omc'))).toBe(false);
  });

  it('skips plugins/ with --no-plugins', async () => {
    await runProfile(['create', 'praca']);
    seedSource();

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--no-plugins']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), 'plugins'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), 'settings.json'))).toBe(true);
  });

  it('copies a symlink in the source as a regular file', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(tempRoot, 'real-memory.md'), '# linked');
    symlinkSync(join(tempRoot, 'real-memory.md'), join(source, 'CLAUDE.md'));

    const result = await runProfile(['create', 'kopia', '--clone', 'praca']);

    expect(result.code).toBe(0);
    const copied = join(profileDir('kopia'), 'CLAUDE.md');
    expect(lstatSync(copied).isSymbolicLink()).toBe(false);
    expect(readFileSync(copied, 'utf8')).toBe('# linked');
  });

  it('refuses to overwrite an existing profile', async () => {
    await runProfile(['create', 'praca']);

    const result = await runProfile(['create', 'praca']);

    expect(result.code).toBe(1);
  });

  it('rejects --clone-all without --clone', async () => {
    const result = await runProfile(['create', 'kopia', '--clone-all']);

    expect(result.code).toBe(2);
    expect(existsSync(profileDir('kopia'))).toBe(false);
  });
});

describe('omc profile export / import', () => {
  it('exports a profile archive without credentials and imports it under a new name', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    writeFileSync(join(source, '.credentials.json'), '{"token":"secret"}');
    mkdirSync(join(source, 'projects', 'x'), { recursive: true });
    writeFileSync(join(source, 'projects', 'x', 'session.jsonl'), '{}');
    const archive = join(tempRoot, 'p.tgz');

    const exported = await runProfile(['export', 'praca', archive]);
    expect(exported.code).toBe(0);

    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).toContain('praca/settings.json');
    expect(entries).not.toContain('.credentials.json');
    expect(entries).not.toContain('projects');

    const imported = await runProfile(['import', archive, '--name', 'druga']);
    expect(imported.code).toBe(0);
    expect(existsSync(join(profileDir('druga'), 'settings.json'))).toBe(true);
    expect(existsSync(join(profileDir('druga'), '.credentials.json'))).toBe(false);
  });

  it('refuses an archive that contains a symlink and writes nothing', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    symlinkSync(join(tempRoot, 'outside.txt'), join(staging, 'praca', 'CLAUDE.md'));
    const archive = join(tempRoot, 'bad.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive]);

    expect(result.code).toBe(1);
    expect(existsSync(profileDir('praca'))).toBe(false);
    expect(existsSync(join(profilesRoot(), 'praca'))).toBe(false);
  });
});

describe('omc profile use / rename / delete / show', () => {
  it('delete without --yes refuses and leaves the directory intact', async () => {
    await runProfile(['create', 'praca']);

    const result = await runProfile(['delete', 'praca']);

    expect(result.code).toBe(1);
    expect(existsSync(profileDir('praca'))).toBe(true);
  });

  it('delete --yes removes the directory and clears the sticky profile', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['use', 'praca']);

    const result = await runProfile(['delete', 'praca', '--yes']);

    expect(result.code).toBe(0);
    expect(existsSync(profileDir('praca'))).toBe(false);
    expect(existsSync(join(profilesRoot(), '.active'))).toBe(false);
  });

  it('rename moves the directory and keeps the sticky profile pointing at it', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['use', 'praca']);

    const result = await runProfile(['rename', 'praca', 'firma']);

    expect(result.code).toBe(0);
    expect(existsSync(profileDir('praca'))).toBe(false);
    expect(existsSync(profileDir('firma'))).toBe(true);
    expect(readFileSync(join(profilesRoot(), '.active'), 'utf8').trim()).toBe('firma');
  });

  it('show states that the Console login without an API key is outside the profile', async () => {
    await runProfile(['create', 'praca']);

    const result = await runProfile(['show', 'praca']);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(profileDir('praca'));
    expect(result.stdout).toMatch(/Console/);
  });

  it('use fails for a profile that does not exist', async () => {
    const result = await runProfile(['use', 'nieistnieje']);

    expect(result.code).toBe(1);
    expect(existsSync(join(profilesRoot(), '.active'))).toBe(false);
  });
});

describe('omc profile create --alias', () => {
  it('writes an executable launcher script that sets CLAUDE_CONFIG_DIR and never overwrites', async () => {
    const bin = join(process.env.HOME!, '.local', 'bin');
    const created = await runProfile(['create', 'praca', '--alias']);

    expect(created.code).toBe(0);
    const script = join(bin, 'praca');
    expect(readFileSync(script, 'utf8')).toBe(
      `CLAUDE_CONFIG_DIR='${profileDir('praca')}' exec omc launch "$@"\n`,
    );
    expect(statSync(script).mode & 0o777).toBe(0o755);
  });

  it('does not overwrite an existing file at the alias path', async () => {
    const bin = join(process.env.HOME!, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    const script = join(bin, 'kopia');
    writeFileSync(script, 'keep me');

    const result = await runProfile(['create', 'kopia', '--alias']);

    expect(result.code).toBe(0);
    expect(readFileSync(script, 'utf8')).toBe('keep me');
  });
});

describe('extractProfileFlag', () => {
  it('takes the profile from --profile, --profile=<name> and -P, leaving other args in order', () => {
    expect(extractProfileFlag(['--profile', 'praca', '--print'])).toEqual({
      profileName: 'praca',
      remainingArgs: ['--print'],
    });
    expect(extractProfileFlag(['--print', '--profile=kopia'])).toEqual({
      profileName: 'kopia',
      remainingArgs: ['--print'],
    });
    expect(extractProfileFlag(['-P', 'praca', 'hello'])).toEqual({
      profileName: 'praca',
      remainingArgs: ['hello'],
    });
  });

  it('reports no profile when the flag is absent', () => {
    expect(extractProfileFlag(['--print'])).toEqual({ profileName: undefined, remainingArgs: ['--print'] });
  });

  it('throws when the flag has no value', () => {
    expect(() => extractProfileFlag(['--profile'])).toThrow();
    expect(() => extractProfileFlag(['-P', '--print'])).toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('omc launch with profiles', () => {
  let outFile: string;

  beforeEach(() => {
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    const fakeClaude = join(binDir, 'claude');
    writeFileSync(fakeClaude, '#!/bin/sh\nprintf \'%s\' "$CLAUDE_CONFIG_DIR" > "$OMC_TEST_OUT"\n');
    chmodSync(fakeClaude, 0o755);
    outFile = join(tempRoot, 'claude-config-dir.txt');
    process.env.OMC_TEST_OUT = outFile;
    process.env.PATH = `${binDir}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.OMC_NOTIFY = '0';
  });

  it('launches with the sticky profile set by omc profile use', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['create', 'kopia']);
    await runProfile(['use', 'praca']);

    await launchCommand(['--print']);

    expect(readFileSync(outFile, 'utf8')).toBe(profileDir('praca'));
  });

  it('--profile overrides the sticky profile for that launch only', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['create', 'kopia']);
    await runProfile(['use', 'praca']);

    await launchCommand(['--profile', 'kopia', '--print']);

    expect(readFileSync(outFile, 'utf8')).toBe(profileDir('kopia'));
    expect(readFileSync(join(profilesRoot(), '.active'), 'utf8').trim()).toBe('praca');
  });

  it('exits 1 when --profile names a profile that does not exist', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(launchCommand(['--profile', 'nieistnieje', '--print'])).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
