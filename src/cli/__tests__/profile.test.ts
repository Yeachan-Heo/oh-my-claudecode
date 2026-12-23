import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { profileCommand } from '../commands/profile.js';
import { extractProfileFlag, launchCommand, prepareOmcLaunchConfigDir } from '../launch.js';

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

/** True when any regular file under dir contains text. Symbolic links are not followed. */
function treeContains(dir: string, text: string): boolean {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory() && treeContains(path, text)) return true;
    if (stat.isFile() && readFileSync(path, 'utf8').includes(text)) return true;
  }
  return false;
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

  it('skips a symlink in the source with a notice and never copies its target', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(tempRoot, 'real-memory.md'), '# LINK-TARGET-CONTENT');
    symlinkSync(join(tempRoot, 'real-memory.md'), join(source, 'CLAUDE.md'));

    const result = await runProfile(['create', 'kopia', '--clone', 'praca']);

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/symbolic link/);
    expect(existsSync(join(profileDir('kopia'), 'CLAUDE.md'))).toBe(false);
    expect(treeContains(profileDir('kopia'), 'LINK-TARGET-CONTENT')).toBe(false);
  });

  it('skips a dangling symlink in the source without a thrown error', async () => {
    await runProfile(['create', 'praca']);
    symlinkSync(join(tempRoot, 'missing'), join(profileDir('praca'), 'CLAUDE.md'));

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(existsSync(profileDir('kopia'))).toBe(true);
    expect(existsSync(join(profileDir('kopia'), 'CLAUDE.md'))).toBe(false);
  });

  it('clones a profile that OMC has set up: plugin cache version links and hooks/lib links are skipped', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    mkdirSync(join(tempRoot, 'omc-5.8.0'), { recursive: true });
    writeFileSync(join(tempRoot, 'omc-5.8.0', 'payload.txt'), 'LINK-TARGET-CONTENT');
    writeFileSync(join(tempRoot, 'stdin-target.mjs'), '// LINK-TARGET-CONTENT');
    mkdirSync(join(source, 'plugins', 'cache', 'omc', 'oh-my-claudecode'), { recursive: true });
    symlinkSync(join(tempRoot, 'omc-5.8.0'), join(source, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0'));
    mkdirSync(join(source, 'hooks', 'lib'), { recursive: true });
    symlinkSync(join(tempRoot, 'stdin-target.mjs'), join(source, 'hooks', 'lib', 'stdin.mjs'));

    const plain = await runProfile(['create', 'kopia', '--clone', 'praca']);
    const all = await runProfile(['create', 'druga', '--clone', 'praca', '--clone-all']);

    expect(plain.code).toBe(0);
    expect(all.code).toBe(0);
    expect(readFileSync(join(profileDir('kopia'), 'settings.json'), 'utf8')).toBe('{"a":1}');
    expect(existsSync(join(profileDir('druga'), 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0'))).toBe(false);
    expect(existsSync(join(profileDir('druga'), 'hooks', 'lib', 'stdin.mjs'))).toBe(false);
    expect(treeContains(profileDir('druga'), 'LINK-TARGET-CONTENT')).toBe(false);
  });

  it('never copies backups, pasted text, plans, tasks or session data, even with --clone-all', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    for (const dir of ['backups', 'paste-cache', 'plans', 'tasks', 'session-env', 'image-cache', 'usage-data']) {
      mkdirSync(join(source, dir), { recursive: true });
      writeFileSync(join(source, dir, 'entry'), 'PRIVATE-CONTENT');
    }
    writeFileSync(join(source, 'backups', '.claude.json.backup.1'), '{"oauthAccount":"x"}');

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    for (const dir of ['backups', 'paste-cache', 'plans', 'tasks', 'session-env', 'image-cache', 'usage-data']) {
      expect(existsSync(join(profileDir('kopia'), dir))).toBe(false);
    }
    expect(treeContains(profileDir('kopia'), 'PRIVATE-CONTENT')).toBe(false);
  });

  it('never copies Claude Code backup and temp copies of .claude.json, even with --clone-all', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, '.claude.json.backup.1700000000000'), '{"oauthAccount":"ACCOUNT-STATE"}');
    writeFileSync(join(source, '.claude.json.tmp.1'), '{"oauthAccount":"ACCOUNT-STATE"}');

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), '.claude.json.backup.1700000000000'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.claude.json.tmp.1'))).toBe(false);
    expect(treeContains(profileDir('kopia'), 'ACCOUNT-STATE')).toBe(false);
  });

  it('never copies the .omc-launch runtime dir that omc launch builds, with its credentials and projects', async () => {
    await runProfile(['create', 'praca']);
    seedSource();
    writeFileSync(
      join(profileDir('praca'), 'CLAUDE-omc.md'),
      '<!-- OMC:START -->\nmemory\n<!-- OMC:END -->\n',
    );
    prepareOmcLaunchConfigDir(profileDir('praca'));
    expect(existsSync(join(profileDir('praca'), '.omc-launch', '.credentials.json'))).toBe(true);

    const cloned = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(cloned.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), '.omc-launch'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), 'projects'))).toBe(false);
  });

  it('never copies .omc-config.json, which holds notification tokens and webhook URLs', async () => {
    await runProfile(['create', 'praca']);
    writeFileSync(join(profileDir('praca'), '.omc-config.json'), '{"telegram":{"token":"t"}}');

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), '.omc-config.json'))).toBe(false);
  });

  it('never copies the copies of .omc-config.json (backups and temp files), which hold the same tokens', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, '.omc-config.json.bak'), '{"telegram":{"token":"BACKUP-TOKEN"}}');
    writeFileSync(join(source, '.omc-config.json.tmp.1'), '{"telegram":{"token":"TMP-TOKEN"}}');

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), '.omc-config.json.bak'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.omc-config.json.tmp.1'))).toBe(false);
    expect(treeContains(profileDir('kopia'), 'BACKUP-TOKEN')).toBe(false);
    expect(treeContains(profileDir('kopia'), 'TMP-TOKEN')).toBe(false);
  });

  it('never clones atomic-write temp files of credentials and settings, even with --clone-all', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, '..credentials.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{}');
    writeFileSync(join(source, '.settings.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{}');
    writeFileSync(join(source, '.notes.tmp.keep'), 'kept');

    const result = await runProfile(['create', 'kopia', '--clone', 'praca', '--clone-all']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('kopia'), '..credentials.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'))).toBe(false);
    expect(existsSync(join(profileDir('kopia'), '.settings.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'))).toBe(false);
    expect(readFileSync(join(profileDir('kopia'), '.notes.tmp.keep'), 'utf8')).toBe('kept');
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

  it('exports a profile that has run omc launch without its .omc-launch credentials or projects', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"secret"}}');
    mkdirSync(join(source, 'projects', 'x'), { recursive: true });
    writeFileSync(join(source, 'projects', 'x', 'session.jsonl'), '{}');
    writeFileSync(join(source, 'CLAUDE-omc.md'), '<!-- OMC:START -->\nmemory\n<!-- OMC:END -->\n');
    prepareOmcLaunchConfigDir(source);
    const archive = join(tempRoot, 'launched.tgz');

    const exported = await runProfile(['export', 'praca', archive]);

    expect(exported.code).toBe(0);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).toContain('praca/CLAUDE-omc.md');
    expect(entries).not.toContain('.omc-launch');
    expect(entries).not.toContain('.credentials.json');
    expect(entries).not.toContain('projects');
  });

  it('exports settings files with secret env values and apiKeyHelper removed', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(
      join(source, 'settings.json'),
      JSON.stringify({
        a: 1,
        apiKeyHelper: '/bin/helper',
        env: {
          ANTHROPIC_AUTH_TOKEN: 'tok',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Key: abc',
          OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer abc',
          KEEP: '1',
        },
      }),
    );
    writeFileSync(join(source, 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'key' } }));
    const archive = join(tempRoot, 'redacted.tgz');

    expect((await runProfile(['export', 'praca', archive])).code).toBe(0);
    expect((await runProfile(['import', archive, '--name', 'druga'])).code).toBe(0);

    const settings = JSON.parse(readFileSync(join(profileDir('druga'), 'settings.json'), 'utf8'));
    expect(settings).toEqual({ a: 1, env: { KEEP: '1' } });
    const local = JSON.parse(readFileSync(join(profileDir('druga'), 'settings.local.json'), 'utf8'));
    expect(local).toEqual({ env: {} });
  });

  it('exports no settings backups or temp copies, and no credentials temp copies', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    writeFileSync(join(source, 'settings.json.bak'), '{"env":{"ANTHROPIC_AUTH_TOKEN":"BACKUP-TOKEN"}}');
    writeFileSync(join(source, 'settings.local.json.tmp.1'), '{"env":{"ANTHROPIC_API_KEY":"LOCAL-TMP-KEY"}}');
    writeFileSync(join(source, '.credentials.json.tmp.1'), '{"claudeAiOauth":{"accessToken":"TMP-OAUTH"}}');
    writeFileSync(join(source, '..credentials.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{"claudeAiOauth":{"accessToken":"ATOMIC-OAUTH"}}');
    writeFileSync(join(source, '.settings.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{"env":{"ANTHROPIC_API_KEY":"ATOMIC-KEY"}}');
    const archive = join(tempRoot, 'copies.tgz');

    expect((await runProfile(['export', 'praca', archive])).code).toBe(0);

    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).toContain('praca/settings.json');
    expect(entries).not.toContain('settings.json.bak');
    expect(entries).not.toContain('settings.local.json.tmp.1');
    expect(entries).not.toContain('.credentials.json.tmp.1');
    expect(entries).not.toContain('..credentials.json.tmp.');
    expect(entries).not.toContain('.settings.json.tmp.');
  });

  it('removes TOKEN, SECRET and PASSWORD name parts and env URLs with a password, but keeps MAX_OUTPUT_TOKENS', async () => {
    await runProfile(['create', 'praca']);
    writeFileSync(
      join(profileDir('praca'), 'settings.json'),
      JSON.stringify({
        env: {
          AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
          HTTPS_PROXY: 'http://user:haslo@proxy:8080',
          HTTP_PROXY: 'http://proxy:8080',
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000',
        },
      }),
    );
    const archive = join(tempRoot, 'env.tgz');

    expect((await runProfile(['export', 'praca', archive])).code).toBe(0);
    expect((await runProfile(['import', archive, '--name', 'druga'])).code).toBe(0);

    const settings = JSON.parse(readFileSync(join(profileDir('druga'), 'settings.json'), 'utf8'));
    expect(settings).toEqual({
      env: { HTTP_PROXY: 'http://proxy:8080', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000' },
    });
  });

  it('removes proxy env values with credentials, including ones URL cannot parse', async () => {
    await runProfile(['create', 'praca']);
    writeFileSync(
      join(profileDir('praca'), 'settings.json'),
      JSON.stringify({
        env: {
          HTTPS_PROXY: 'user:haslo@proxy:8080',
          ALL_PROXY: 'http://user:pa#ss@proxy:8080',
          HTTP_PROXY: 'http://proxy:8080',
        },
      }),
    );
    const archive = join(tempRoot, 'proxy.tgz');

    expect((await runProfile(['export', 'praca', archive])).code).toBe(0);
    expect((await runProfile(['import', archive, '--name', 'druga'])).code).toBe(0);

    const settings = JSON.parse(readFileSync(join(profileDir('druga'), 'settings.json'), 'utf8'));
    expect(settings).toEqual({ env: { HTTP_PROXY: 'http://proxy:8080' } });
  });

  it('import leaves out atomic-write temp files of credentials and settings', async () => {
    const staging = join(tempRoot, 'atomic-staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    writeFileSync(join(staging, 'praca', '..credentials.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{}');
    writeFileSync(join(staging, 'praca', '.settings.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'), '{}');
    const archive = join(tempRoot, 'atomic.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    expect((await runProfile(['import', archive, '--name', 'druga'])).code).toBe(0);

    expect(existsSync(join(profileDir('druga'), 'settings.json'))).toBe(true);
    expect(existsSync(join(profileDir('druga'), '..credentials.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'))).toBe(false);
    expect(existsSync(join(profileDir('druga'), '.settings.json.tmp.1b4e28ba-2fa1-4d3e-9c7a-5f0e8d6c4b21'))).toBe(false);
  });

  it('exports a profile with OMC symlinks without following them and without their targets', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    mkdirSync(join(tempRoot, 'omc-5.8.0'), { recursive: true });
    writeFileSync(join(tempRoot, 'omc-5.8.0', 'payload.txt'), 'LINK-TARGET-CONTENT');
    writeFileSync(join(tempRoot, 'stdin-target.mjs'), '// LINK-TARGET-CONTENT');
    mkdirSync(join(source, 'plugins', 'cache', 'omc', 'oh-my-claudecode'), { recursive: true });
    symlinkSync(join(tempRoot, 'omc-5.8.0'), join(source, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0'));
    mkdirSync(join(source, 'hooks', 'lib'), { recursive: true });
    symlinkSync(join(tempRoot, 'stdin-target.mjs'), join(source, 'hooks', 'lib', 'stdin.mjs'));
    const archive = join(tempRoot, 'linked.tgz');

    const exported = await runProfile(['export', 'praca', archive]);

    expect(exported.code).toBe(0);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).toContain('praca/settings.json');
    expect(entries).not.toContain('5.8.0');
    expect(entries).not.toContain('stdin.mjs');
    const contents = execFileSync('tar', ['-xzOf', archive], { encoding: 'utf8' });
    expect(contents).not.toContain('LINK-TARGET-CONTENT');
  });

  it('exports without backups, pasted text, plans, tasks or session data', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    for (const dir of ['backups', 'paste-cache', 'plans', 'tasks', 'session-env']) {
      mkdirSync(join(source, dir), { recursive: true });
      writeFileSync(join(source, dir, 'entry'), 'PRIVATE-CONTENT');
    }
    writeFileSync(join(source, 'backups', '.claude.json.backup.1'), '{"oauthAccount":"x"}');
    const archive = join(tempRoot, 'data.tgz');

    const exported = await runProfile(['export', 'praca', archive]);

    expect(exported.code).toBe(0);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).not.toMatch(/praca\/(backups|paste-cache|plans|tasks|session-env)(\/|$)/m);
    const contents = execFileSync('tar', ['-xzOf', archive], { encoding: 'utf8' });
    expect(contents).not.toContain('PRIVATE-CONTENT');
  });

  it('exports and imports without Claude Code backup and temp copies of .claude.json', async () => {
    await runProfile(['create', 'praca']);
    const source = profileDir('praca');
    writeFileSync(join(source, 'settings.json'), '{"a":1}');
    writeFileSync(join(source, '.claude.json.backup.1'), '{"oauthAccount":"ACCOUNT-STATE"}');
    writeFileSync(join(source, '.claude.json.tmp.1'), '{"oauthAccount":"ACCOUNT-STATE"}');
    const archive = join(tempRoot, 'account-backups.tgz');

    expect((await runProfile(['export', 'praca', archive])).code).toBe(0);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    expect(entries).toContain('praca/settings.json');
    expect(entries).not.toMatch(/\.claude\.json/);
    const contents = execFileSync('tar', ['-xzOf', archive], { encoding: 'utf8' });
    expect(contents).not.toContain('ACCOUNT-STATE');

    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', '.claude.json.backup.1'), '{"oauthAccount":"ACCOUNT-STATE"}');
    writeFileSync(join(staging, 'praca', '.claude.json.tmp.1'), '{"oauthAccount":"ACCOUNT-STATE"}');
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    const legacy = join(tempRoot, 'legacy.tgz');
    execFileSync('tar', ['-czf', legacy, '-C', staging, 'praca']);

    expect((await runProfile(['import', legacy, '--name', 'druga'])).code).toBe(0);
    expect(existsSync(join(profileDir('druga'), '.claude.json.backup.1'))).toBe(false);
    expect(existsSync(join(profileDir('druga'), '.claude.json.tmp.1'))).toBe(false);
    expect(existsSync(join(profileDir('druga'), 'settings.json'))).toBe(true);
  });

  it('import drops .omc-launch and .omc-config.json from an archive', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca', '.omc-launch'), { recursive: true });
    writeFileSync(join(staging, 'praca', '.omc-launch', '.credentials.json'), '{}');
    writeFileSync(join(staging, 'praca', '.omc-config.json'), '{}');
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    const archive = join(tempRoot, 'runtime.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive]);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('praca'), '.omc-launch'))).toBe(false);
    expect(existsSync(join(profileDir('praca'), '.omc-config.json'))).toBe(false);
    expect(existsSync(join(profileDir('praca'), 'settings.json'))).toBe(true);
  });

  it('imports an archive whose listing is larger than 1 MiB', async () => {
    const staging = join(tempRoot, 'staging');
    const top = join(staging, 'praca');
    mkdirSync(join(top, 'plugins', 'cache'), { recursive: true });
    for (let i = 0; i < 20000; i++) {
      writeFileSync(join(top, 'plugins', 'cache', `plugin-${String(i).padStart(6, '0')}-with-a-long-name.json`), '{}');
    }
    writeFileSync(join(top, 'settings.json'), '{}');
    const archive = join(tempRoot, 'large.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);
    // The listing is read in full; the default 1 MiB limit of execFileSync would fail here.
    const listing = execFileSync('tar', ['-tvzf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(listing.length).toBeGreaterThan(1024 * 1024);

    const result = await runProfile(['import', archive, '--name', 'druga']);

    expect(result.code).toBe(0);
    expect(existsSync(join(profileDir('druga'), 'settings.json'))).toBe(true);
  }, 120_000);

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

  it('exports and imports a profile with a non-ASCII file name under LC_ALL=C', async () => {
    // Under the C locale tar lists such a name with octal escapes (\305\202 style); the import check must accept them.
    const savedLocale = process.env.LC_ALL;
    process.env.LC_ALL = 'C';
    try {
      await runProfile(['create', 'praca']);
      writeFileSync(join(profileDir('praca'), 'pamięć-Łódź.md'), '# NOTATKI');
      const archive = join(tempRoot, 'utf.tgz');

      const exported = await runProfile(['export', 'praca', archive]);
      expect(exported.code).toBe(0);

      const imported = await runProfile(['import', archive, '--name', 'druga']);
      expect(imported.code).toBe(0);
      expect(readFileSync(join(profileDir('druga'), 'pamięć-Łódź.md'), 'utf8')).toBe('# NOTATKI');
    } finally {
      if (savedLocale === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = savedLocale;
    }
  });

  it('imports a regular file whose name contains " link to "', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    writeFileSync(join(staging, 'praca', 'a link to b.txt'), 'NOTATKA');
    const archive = join(tempRoot, 'linkname.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive, '--name', 'druga']);

    expect(result.code).toBe(0);
    expect(readFileSync(join(profileDir('druga'), 'a link to b.txt'), 'utf8')).toBe('NOTATKA');
  });

  it('refuses a hard link whose name contains " link to " and writes nothing', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    linkSync(join(staging, 'praca', 'settings.json'), join(staging, 'praca', 'a link to b.txt'));
    const archive = join(tempRoot, 'hardlink-name.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive]);

    expect(result.code).toBe(1);
    expect(existsSync(profileDir('praca'))).toBe(false);
  });

  it('refuses an archive that contains a hard link and writes nothing', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    linkSync(join(staging, 'praca', 'settings.json'), join(staging, 'praca', 'CLAUDE.md'));
    const archive = join(tempRoot, 'hardlink.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive]);

    expect(result.code).toBe(1);
    expect(existsSync(profileDir('praca'))).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('omc profile import refuses entry names that are unsafe on Windows', () => {
  // --no-unquote is a GNU tar option; bsdtar (macOS) does not know it.
  const gnuTar = execFileSync('tar', ['--version'], { encoding: 'utf8' }).includes('GNU tar');

  it.each([
    ['backslash separators and a parent segment', 'praca\\..\\..\\outside'],
    ['a UNC-style name', '\\\\server\\share'],
    ['a drive letter', 'C:'],
  ])('refuses an archive with %s and writes nothing', async (_label, top) => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, top), { recursive: true });
    writeFileSync(join(staging, top, 'settings.json'), '{}');
    const archive = join(tempRoot, 'unsafe.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, ...(gnuTar ? ['--no-unquote'] : []), top]);

    const result = await runProfile(['import', archive, '--name', 'druga']);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Archive entry');
    expect(existsSync(profileDir('druga'))).toBe(false);
  });

  it('refuses a nested entry whose name holds a backslash parent segment', async () => {
    const staging = join(tempRoot, 'staging');
    mkdirSync(join(staging, 'praca'), { recursive: true });
    writeFileSync(join(staging, 'praca', 'settings.json'), '{}');
    writeFileSync(join(staging, 'praca', '..\\..\\outside.txt'), 'OUTSIDE');
    const archive = join(tempRoot, 'nested.tgz');
    execFileSync('tar', ['-czf', archive, '-C', staging, 'praca']);

    const result = await runProfile(['import', archive]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Archive entry');
    expect(existsSync(profileDir('praca'))).toBe(false);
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
  it('writes an executable launcher script with a shebang that passes --profile by name', async () => {
    const bin = join(process.env.HOME!, '.local', 'bin');
    const created = await runProfile(['create', 'praca', '--alias']);

    expect(created.code).toBe(0);
    const script = join(bin, 'praca');
    expect(readFileSync(script, 'utf8')).toBe('#!/bin/sh\nexec omc launch --profile praca "$@"\n');
    expect(statSync(script).mode & 0o777).toBe(0o755);
  });

  it('runs the named profile when the launcher is executed, even with CLAUDE_CONFIG_DIR set', async () => {
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'omc'), '#!/bin/sh\nprintf \'%s \' "$@" > "$OMC_TEST_OUT"\n');
    chmodSync(join(binDir, 'omc'), 0o755);
    process.env.PATH = `${binDir}${delimiter}${savedEnv.PATH ?? ''}`;
    process.env.OMC_TEST_OUT = join(tempRoot, 'argv.txt');
    await runProfile(['create', 'praca', '--alias']);
    await runProfile(['use', 'praca']);

    execFileSync(join(process.env.HOME!, '.local', 'bin', 'praca'), ['--print'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(tempRoot, 'elsewhere') },
    });

    expect(readFileSync(process.env.OMC_TEST_OUT, 'utf8')).toBe('launch --profile praca --print ');
  });

  it('writes a .cmd launcher on Windows instead of an extensionless shell script', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const created = await runProfile(['create', 'praca', '--alias']);

      expect(created.code).toBe(0);
      const bin = join(process.env.HOME!, '.local', 'bin');
      expect(readFileSync(join(bin, 'praca.cmd'), 'utf8')).toContain('omc launch --profile praca %*');
      expect(existsSync(join(bin, 'praca'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('refuses reserved alias names and names already on PATH, creating no profile', async () => {
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'kopia'), '#!/bin/sh\n');
    chmodSync(join(binDir, 'kopia'), 0o755);
    process.env.PATH = `${binDir}${delimiter}${savedEnv.PATH ?? ''}`;

    const reserved = await runProfile(['create', 'claude', '--alias']);
    const onPath = await runProfile(['create', 'kopia', '--alias']);

    expect(reserved.code).toBe(1);
    expect(onPath.code).toBe(1);
    expect(existsSync(profileDir('claude'))).toBe(false);
    expect(existsSync(profileDir('kopia'))).toBe(false);
  });

  it('leaves a dangling symlink at the alias path alone instead of writing through it', async () => {
    const bin = join(process.env.HOME!, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    const target = join(tempRoot, 'missing-target');
    symlinkSync(target, join(bin, 'praca'));

    const result = await runProfile(['create', 'praca', '--alias']);

    expect(result.code).toBe(0);
    expect(existsSync(target)).toBe(false);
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

  it('stops at the -- terminator and passes it with every later argument unchanged', () => {
    expect(extractProfileFlag(['--', '--profile', 'praca'])).toEqual({
      profileName: undefined,
      remainingArgs: ['--', '--profile', 'praca'],
    });
    expect(extractProfileFlag(['--profile', 'kopia', '--', '-P'])).toEqual({
      profileName: 'kopia',
      remainingArgs: ['--', '-P'],
    });
    expect(() => extractProfileFlag(['--', '--profile'])).not.toThrow();
  });
});

describe.skipIf(process.platform === 'win32')('omc launch with profiles', () => {
  let outFile: string;

  beforeEach(() => {
    const binDir = join(tempRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    const fakeClaude = join(binDir, 'claude');
    // isClaudeAvailable() runs `claude --version` as a preflight before the profile is resolved.
    // That probe is not a launch, so it must not write the file that marks a launch.
    writeFileSync(fakeClaude, '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nprintf \'%s\' "$CLAUDE_CONFIG_DIR" > "$OMC_TEST_OUT"\n');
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

  it('an explicit CLAUDE_CONFIG_DIR wins over the sticky profile when no --profile is given', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['use', 'praca']);
    const custom = join(tempRoot, 'custom');
    mkdirSync(custom, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = custom;

    await launchCommand(['--print']);

    expect(readFileSync(outFile, 'utf8')).toBe(custom);
  });

  it('--profile overrides the sticky profile for that launch only', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['create', 'kopia']);
    await runProfile(['use', 'praca']);

    await launchCommand(['--profile', 'kopia', '--print']);

    expect(readFileSync(outFile, 'utf8')).toBe(profileDir('kopia'));
    expect(readFileSync(join(profilesRoot(), '.active'), 'utf8').trim()).toBe('praca');
  });

  async function launchFailsWithHint(): Promise<string> {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(launchCommand(['--print'])).rejects.toThrow('process.exit');
      expect(exit).toHaveBeenCalledWith(1);
      expect(existsSync(outFile)).toBe(false);
      return errorSpy.mock.calls.flat().join('\n');
    } finally {
      exit.mockRestore();
      errorSpy.mockRestore();
    }
  }

  it('stops with a hint when the sticky profile directory is gone, instead of launching the default directory', async () => {
    await runProfile(['create', 'praca']);
    await runProfile(['use', 'praca']);
    rmSync(profileDir('praca'), { recursive: true, force: true });

    expect(await launchFailsWithHint()).toContain('omc profile use');
  });

  it('stops with a hint when the sticky file holds a name that is not a profile', async () => {
    mkdirSync(profilesRoot(), { recursive: true });
    writeFileSync(join(profilesRoot(), '.active'), 'Praca Zla!\n');

    expect(await launchFailsWithHint()).toContain('omc profile use');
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
