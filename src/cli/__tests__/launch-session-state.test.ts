import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareOmcLaunchConfigDir } from '../launch.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_MCP_CONFIG_PATH', 'CLAUDECODE', 'PATH'] as const;

describe('omc launch keeps the session state written into the runtime config dir', () => {
  let tempRoot = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 'launch-session-state-'));
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    // Atrapy: any real claude, codex, tmux or docker on the machine must not be reached.
    for (const name of ['claude', 'codex', 'tmux', 'docker']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_MCP_CONFIG_PATH;
    delete process.env.CLAUDECODE;
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  // A profile dir other than ~/.claude, so its .claude.json and credentials sit inside it.
  function makeProfileDir(claudeJson: Record<string, unknown>): string {
    const profileDir = join(tempRoot, 'profil');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify(claudeJson));
    return profileDir;
  }

  function readJson(path: string): Record<string, any> {
    return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, any>;
  }

  it('an MCP server added in the session survives a relaunch when the base config has MCP servers', () => {
    const profileDir = makeProfileDir({ mcpServers: { base: { command: 'base-mcp' } } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.mcpServers.session = { command: 'session-mcp' };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, '.claude.json')).mcpServers).toHaveProperty('session');
  });

  it('a settings change the session saved in the runtime config survives a relaunch', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    // The session replaces the mirrored settings file with its own regular file, as a settings save does.
    rmSync(join(runtimeDir, 'settings.json'), { force: true });
    writeFileSync(join(runtimeDir, 'settings.json'), JSON.stringify({ theme: 'light' }));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, 'settings.json')).theme).toBe('light');
  });

  it('a base settings change after the last start wins over the copy the session saved', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'settings.json'), { force: true });
    writeFileSync(join(runtimeDir, 'settings.json'), JSON.stringify({ theme: 'light' }));
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({ theme: 'dark', deny: ['Bash(rm:*)'] }));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, 'settings.json'))).toEqual({ theme: 'dark', deny: ['Bash(rm:*)'] });
  });

  it('session history is linked to a stored file and is not copied again on each start', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(runtimeDir, 'history.jsonl'), 'first\n');

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(lstatSync(join(rebuiltDir, 'history.jsonl')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(profileDir, 'history.jsonl'), 'utf-8')).toBe('first\n');
  });

  it('session data the base lacks is created in the base dir and linked, with no store dir beside it', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);

    expect(existsSync(join(profileDir, '.omc-session-data'))).toBe(false);
    expect(lstatSync(join(profileDir, 'projects')).isDirectory()).toBe(true);
    expect(lstatSync(join(runtimeDir, 'projects')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(profileDir, 'history.jsonl'), 'utf-8')).toBe('');
    expect(lstatSync(join(runtimeDir, 'history.jsonl')).isSymbolicLink()).toBe(true);
  });

  it('session transcripts reach the dir a base projects link points to, instead of being deleted by the swap', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const elsewhere = join(tempRoot, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    rmSync(join(profileDir, 'projects'), { recursive: true, force: true });
    symlinkSync(elsewhere, join(profileDir, 'projects'), 'dir');
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(runtimeDir, 'projects', 'p', 't.jsonl'), 'kept\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(elsewhere, 'p', 't.jsonl'), 'utf-8')).toBe('kept\n');
  });

  it('an older runtime file-history dir with files is refused when the base file-history is a regular file, and nothing is deleted', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'file-history'), { force: true });
    mkdirSync(join(runtimeDir, 'file-history'), { recursive: true });
    writeFileSync(join(runtimeDir, 'file-history', 'snap.json'), 'kept\n');
    rmSync(join(profileDir, 'file-history'), { recursive: true, force: true });
    writeFileSync(join(profileDir, 'file-history'), 'base\n');

    expect(() => prepareOmcLaunchConfigDir(profileDir)).toThrow('is not a directory');
    expect(readFileSync(join(runtimeDir, 'file-history', 'snap.json'), 'utf-8')).toBe('kept\n');
    expect(readFileSync(join(profileDir, 'file-history'), 'utf-8')).toBe('base\n');
  });

  it.skipIf(process.platform === 'win32')('a top-level runtime link to an existing dir outside the base is recreated in the base when the base has no entry', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const elsewhere = join(tempRoot, 'elsewhere-file-history');
    mkdirSync(elsewhere, { recursive: true });
    rmSync(join(profileDir, 'file-history'), { recursive: true, force: true });
    rmSync(join(runtimeDir, 'file-history'), { force: true });
    symlinkSync(elsewhere, join(runtimeDir, 'file-history'), 'dir');

    prepareOmcLaunchConfigDir(profileDir);

    expect(lstatSync(join(profileDir, 'file-history')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(profileDir, 'file-history'))).toBe(elsewhere);
  });

  it.skipIf(process.platform === 'win32')('a top-level runtime link to a base entry that does not exist creates no self link and the launch starts', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(profileDir, 'file-history'), { recursive: true, force: true });
    rmSync(join(runtimeDir, 'file-history'), { force: true });
    symlinkSync(join(profileDir, 'file-history'), join(runtimeDir, 'file-history'), 'dir');

    expect(() => prepareOmcLaunchConfigDir(profileDir)).not.toThrow();
    expect(lstatSync(join(profileDir, 'file-history'), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
  });

  it('an interrupted copy into the base leaves no truncated file under the entry name', async () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(runtimeDir, 'projects', 'p', 't.jsonl'), 'kept\n');
    try {
      vi.resetModules();
      const actualFs = await vi.importActual<typeof import('fs')>('fs');
      vi.doMock('fs', () => ({
        ...actualFs,
        copyFileSync: (source: string, target: string) => {
          if (!source.endsWith('t.jsonl')) return actualFs.copyFileSync(source, target);
          actualFs.writeFileSync(target, 'trunc');
          throw Object.assign(new Error('interrupted'), { code: 'EIO' });
        },
      }));
      const prepareInterrupted = (await import('../launch.js')).prepareOmcLaunchConfigDir;

      expect(() => prepareInterrupted(profileDir)).toThrow('interrupted');
      expect(existsSync(join(profileDir, 'projects', 'p', 't.jsonl'))).toBe(false);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('a profile without sourceProjectSha256 keeps the session project entries and adds the base projects it lacks', () => {
    const profileDir = makeProfileDir({
      projects: { '/base-only': { allowedTools: ['Read'] }, '/shared': { allowedTools: ['Base'] } },
    });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const profilePath = join(runtimeDir, '.omc-launch-profile.json');
    const profile = readJson(profilePath);
    delete profile.sourceProjectSha256;
    writeFileSync(profilePath, JSON.stringify(profile));
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.projects['/shared'] = { allowedTools: ['Session'] };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    const projects = readJson(join(rebuiltDir, '.claude.json')).projects;
    expect(projects['/shared']).toEqual({ allowedTools: ['Session'] });
    expect(projects['/base-only']).toEqual({ allowedTools: ['Read'] });
  });

  it('history lines an older runtime dir has and the base history lacks are appended to the base history', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, 'history.jsonl'), 'a\n');
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'history.jsonl'), { force: true });
    writeFileSync(join(runtimeDir, 'history.jsonl'), 'a\nb\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, 'history.jsonl'), 'utf-8')).toBe('a\nb\n');
  });

  it('transcripts an older runtime dir holds move to the base once and keep their timestamps', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    const transcript = join(runtimeDir, 'projects', 'p', 't.jsonl');
    writeFileSync(transcript, 'old\n');
    const past = new Date('2020-01-02T03:04:05Z');
    utimesSync(transcript, past, past);

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(lstatSync(join(rebuiltDir, 'projects')).isSymbolicLink()).toBe(true);
    const stored = join(profileDir, 'projects', 'p', 't.jsonl');
    expect(readFileSync(stored, 'utf-8')).toBe('old\n');
    expect(statSync(stored).mtimeMs).toBe(past.getTime());
  });

  it('session files added to a base dir that already has the entry leave the base files as they are', () => {
    const profileDir = makeProfileDir({});
    mkdirSync(join(profileDir, 'projects'), { recursive: true });
    writeFileSync(join(profileDir, 'projects', 'shared.jsonl'), 'base\n');
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects'));
    writeFileSync(join(runtimeDir, 'projects', 'shared.jsonl'), 'session\n');
    writeFileSync(join(runtimeDir, 'projects', 'new.jsonl'), 'new\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, 'projects', 'shared.jsonl'), 'utf-8')).toBe('base\n');
    expect(readFileSync(join(profileDir, 'projects', 'new.jsonl'), 'utf-8')).toBe('new\n');
  });

  // Loads launch with symbolic links refused, and hard links too when hardLinksRefused is set (Windows without privilege).
  async function loadLaunchWithLinksRefused(hardLinksRefused: boolean): Promise<typeof import('../launch.js').prepareOmcLaunchConfigDir> {
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const refused = (): never => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    };
    vi.doMock('fs', () => ({
      ...actualFs,
      symlinkSync: vi.fn(refused),
      ...(hardLinksRefused ? { linkSync: vi.fn(refused) } : {}),
    }));
    return (await import('../launch.js')).prepareOmcLaunchConfigDir;
  }

  it('session history is hard linked when symlinks are refused and survives two starts', async () => {
    try {
      const prepareWithoutSymlinks = await loadLaunchWithLinksRefused(false);
      const profileDir = makeProfileDir({});
      writeFileSync(join(profileDir, 'history.jsonl'), 'old\n');
      const runtimeDir = prepareWithoutSymlinks(profileDir);
      writeFileSync(join(runtimeDir, 'history.jsonl'), 'old\nfirst\n');

      const rebuiltDir = prepareWithoutSymlinks(profileDir);

      expect(readFileSync(join(profileDir, 'history.jsonl'), 'utf-8')).toBe('old\nfirst\n');
      expect(statSync(join(rebuiltDir, 'history.jsonl')).ino).toBe(statSync(join(profileDir, 'history.jsonl')).ino);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('session history is copied into the runtime dir when symlinks and hard links are refused', async () => {
    try {
      const prepareWithoutLinks = await loadLaunchWithLinksRefused(true);
      const profileDir = makeProfileDir({});
      writeFileSync(join(profileDir, 'history.jsonl'), 'old\n');

      const runtimeDir = prepareWithoutLinks(profileDir);

      expect(readFileSync(join(runtimeDir, 'history.jsonl'), 'utf-8')).toBe('old\n');
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it.each(['plans', 'image-cache', 'usage-data'])('session %s written during a session survives a relaunch', (name) => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, name), { force: true });
    mkdirSync(join(runtimeDir, name));
    writeFileSync(join(runtimeDir, name, 'session.json'), 'kept\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, name, 'session.json'), 'utf-8')).toBe('kept\n');
  });

  it('a session file that vanishes while it is copied is skipped alone and its siblings are kept', async () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(runtimeDir, 'projects', 'p', 'gone.jsonl'), 'gone\n');
    writeFileSync(join(runtimeDir, 'projects', 'p', 'kept.jsonl'), 'kept\n');
    vi.resetModules();
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    vi.doMock('fs', () => ({
      ...actualFs,
      copyFileSync: (source: string, target: string) => {
        if (source.endsWith('gone.jsonl')) {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        }
        return actualFs.copyFileSync(source, target);
      },
    }));

    try {
      const { prepareOmcLaunchConfigDir: prepareWithVanishingFile } = await import('../launch.js');
      prepareWithVanishingFile(profileDir);

      expect(readFileSync(join(profileDir, 'projects', 'p', 'kept.jsonl'), 'utf-8')).toBe('kept\n');
      expect(existsSync(join(profileDir, 'projects', 'p', 'gone.jsonl'))).toBe(false);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('a profile written before sourceMcpServerNames existed takes the base server map over its runtime servers', () => {
    const profileDir = makeProfileDir({ mcpServers: { base: { command: 'base-mcp' } } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.mcpServers.session = { command: 'session-mcp' };
    runtimeJson.mcpServers.gone = { command: 'gone-mcp' };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));
    const profilePath = join(runtimeDir, '.omc-launch-profile.json');
    const oldProfile = readJson(profilePath);
    delete oldProfile.sourceMcpServerNames;
    writeFileSync(profilePath, JSON.stringify(oldProfile));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, '.claude.json')).mcpServers).toEqual({ base: { command: 'base-mcp' } });
  });

  it('a base projects link to nothing stops the launch when the runtime projects hold transcripts, and deletes nothing', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const missing = join(tempRoot, 'missing-projects');
    rmSync(join(profileDir, 'projects'), { recursive: true, force: true });
    symlinkSync(missing, join(profileDir, 'projects'), 'dir');
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(runtimeDir, 'projects', 'p', 't.jsonl'), 'kept\n');

    expect(() => prepareOmcLaunchConfigDir(profileDir)).toThrow(`links to ${missing}`);
    expect(readFileSync(join(runtimeDir, 'projects', 'p', 't.jsonl'), 'utf-8')).toBe('kept\n');
    expect(lstatSync(join(profileDir, 'projects')).isSymbolicLink()).toBe(true);
  });

  it('a base history link to nothing stops the launch when the runtime history has lines, and deletes nothing', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const missing = join(tempRoot, 'missing-history.jsonl');
    rmSync(join(profileDir, 'history.jsonl'), { force: true });
    symlinkSync(missing, join(profileDir, 'history.jsonl'));
    rmSync(join(runtimeDir, 'history.jsonl'), { force: true });
    writeFileSync(join(runtimeDir, 'history.jsonl'), 'first\n');

    expect(() => prepareOmcLaunchConfigDir(profileDir)).toThrow(`links to ${missing}`);
    expect(readFileSync(join(runtimeDir, 'history.jsonl'), 'utf-8')).toBe('first\n');
    expect(lstatSync(join(profileDir, 'history.jsonl')).isSymbolicLink()).toBe(true);
  });

  it('base links to nothing do not stop the launch when the runtime dir has no session data to move', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(profileDir, 'projects'), { recursive: true, force: true });
    symlinkSync(join(tempRoot, 'missing-projects'), join(profileDir, 'projects'), 'dir');
    rmSync(join(profileDir, 'history.jsonl'), { force: true });
    symlinkSync(join(tempRoot, 'missing-history.jsonl'), join(profileDir, 'history.jsonl'));
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects'));
    rmSync(join(runtimeDir, 'history.jsonl'), { force: true });
    writeFileSync(join(runtimeDir, 'history.jsonl'), '\n');

    expect(() => prepareOmcLaunchConfigDir(profileDir)).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')('a credentials file the session wrote to the runtime dir survives a relaunch as 0600 when the base has none', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const credentials = JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', refreshToken: 'session-refresh', expiresAt: 1 } });
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), credentials);

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, '.credentials.json'), 'utf-8')).toBe(credentials);
    expect(statSync(join(profileDir, '.credentials.json')).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(rebuiltDir, '.credentials.json')).isSymbolicLink()).toBe(true);
  });

  it('a base credentials file is not replaced by a credentials file the session wrote to the runtime dir', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'base-token', expiresAt: 1 } }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', expiresAt: 1 } }));

    prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(profileDir, '.credentials.json')).claudeAiOauth.accessToken).toBe('base-token');
  });

  function relaunchCredentialsAccessToken(baseCredentials: Record<string, unknown>, runtimeCredentials: Record<string, unknown>) {
    const profileDir = makeProfileDir({ oauthAccount: { accountUuid: 'acc-1' } });
    writeFileSync(join(profileDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: baseCredentials }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: runtimeCredentials }));
    prepareOmcLaunchConfigDir(profileDir);
    return readJson(join(profileDir, '.credentials.json')).claudeAiOauth.accessToken;
  }

  it('base credentials stay when the runtime token expires earlier for the same account', () => {
    expect(
      relaunchCredentialsAccessToken(
        { accessToken: 'base-token', accountUuid: 'acc-1', expiresAt: 2 },
        { accessToken: 'session-token', accountUuid: 'acc-1', expiresAt: 1 },
      ),
    ).toBe('base-token');
  });

  it('base credentials stay when the runtime token expires at the same time for the same account', () => {
    expect(
      relaunchCredentialsAccessToken(
        { accessToken: 'base-token', accountUuid: 'acc-1', expiresAt: 2 },
        { accessToken: 'session-token', accountUuid: 'acc-1', expiresAt: 2 },
      ),
    ).toBe('base-token');
  });

  it('base credentials stay when the runtime token belongs to another account', () => {
    expect(
      relaunchCredentialsAccessToken(
        { accessToken: 'base-token', accountUuid: 'acc-1', expiresAt: 1 },
        { accessToken: 'session-token', accountUuid: 'acc-2', expiresAt: 5 },
      ),
    ).toBe('base-token');
  });

  it('a session dir the session wrote to the runtime dir survives a relaunch in the base dir', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'plans'), { recursive: true, force: true });
    mkdirSync(join(runtimeDir, 'plans'));
    writeFileSync(join(runtimeDir, 'plans', 'notes.md'), 'remember\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, 'plans', 'notes.md'), 'utf-8')).toBe('remember\n');
  });

  it.skipIf(process.platform === 'win32')('a session dir moved to the base dir stays visible in the runtime dir on the next starts', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, 'agent-memory'), { recursive: true, force: true });
    mkdirSync(join(runtimeDir, 'agent-memory'));
    writeFileSync(join(runtimeDir, 'agent-memory', 'notes.md'), 'remember\n');

    prepareOmcLaunchConfigDir(profileDir);
    const secondDir = prepareOmcLaunchConfigDir(profileDir);

    expect(lstatSync(join(secondDir, 'agent-memory')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(secondDir, 'agent-memory', 'notes.md'), 'utf-8')).toBe('remember\n');
    expect(readdirSync(profileDir).some((name) => name.includes('session-copy'))).toBe(false);
  });

  it('a file launch.ts writes into the runtime dir is not moved to the base dir', () => {
    const profileDir = makeProfileDir({});
    prepareOmcLaunchConfigDir(profileDir);

    prepareOmcLaunchConfigDir(profileDir);

    expect(existsSync(join(profileDir, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(profileDir, '.omc-launch-profile.json'))).toBe(false);
  });

  it('an unknown file the session wrote is dropped on relaunch, and the base file stays', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, 'notes.txt'), 'base\n');
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(runtimeDir, 'notes.txt'), 'session\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(readFileSync(join(profileDir, 'notes.txt'), 'utf-8')).toBe('base\n');
    expect(readdirSync(profileDir).some((name) => name.includes('session-copy'))).toBe(false);
  });

  it('an unknown dir the session wrote is dropped on relaunch, and the base copy stays', () => {
    const profileDir = makeProfileDir({});
    mkdirSync(join(profileDir, 'scratch-notes'));
    writeFileSync(join(profileDir, 'scratch-notes', 'a.md'), 'same\n');
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    mkdirSync(join(runtimeDir, 'scratch-notes'));
    writeFileSync(join(runtimeDir, 'scratch-notes', 'a.md'), 'same\n');
    const relaunchedDir = prepareOmcLaunchConfigDir(profileDir);
    expect(existsSync(join(relaunchedDir, 'scratch-notes'))).toBe(false);
    expect(readFileSync(join(profileDir, 'scratch-notes', 'a.md'), 'utf-8')).toBe('same\n');
    expect(readdirSync(profileDir).some((name) => name.includes('session-copy'))).toBe(false);
  });

  it('an unknown dir the base also has is not merged, and the base keeps its own files', () => {
    const profileDir = makeProfileDir({});
    mkdirSync(join(profileDir, 'scratch-notes'));
    writeFileSync(join(profileDir, 'scratch-notes', 'a.md'), 'base\n');
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    mkdirSync(join(runtimeDir, 'scratch-notes'));
    writeFileSync(join(runtimeDir, 'scratch-notes', 'a.md'), 'session\n');
    writeFileSync(join(runtimeDir, 'scratch-notes', 'b.md'), 'new\n');
    const relaunchedDir = prepareOmcLaunchConfigDir(profileDir);
    expect(readFileSync(join(profileDir, 'scratch-notes', 'a.md'), 'utf-8')).toBe('base\n');
    expect(existsSync(join(profileDir, 'scratch-notes', 'b.md'))).toBe(false);
    expect(readdirSync(join(profileDir, 'scratch-notes')).some((name) => name.includes('session-copy'))).toBe(false);
    expect(existsSync(join(relaunchedDir, 'scratch-notes'))).toBe(false);
  });

  it('an unknown file the session rewrites is not carried to the base', () => {
    const profileDir = makeProfileDir({});
    const firstDir = prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(firstDir, 'notes.txt'), 'v1\n');
    const secondDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(secondDir, 'notes.txt'), { force: true });
    writeFileSync(join(secondDir, 'notes.txt'), 'v2\n');
    const thirdDir = prepareOmcLaunchConfigDir(profileDir);
    expect(existsSync(join(profileDir, 'notes.txt'))).toBe(false);
    expect(existsSync(join(thirdDir, 'notes.txt'))).toBe(false);
    expect(readdirSync(profileDir).some((name) => name.includes('session-copy'))).toBe(false);
  });

  it('adopts a login the session made when the base had no login at the last start', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', refreshToken: 'session-refresh', expiresAt: 5 } }));

    prepareOmcLaunchConfigDir(profileDir);

    expect(JSON.parse(readFileSync(join(profileDir, '.credentials.json'), 'utf-8')).claudeAiOauth.refreshToken).toBe('session-refresh');
  });

  it('does not restore a login the base had at the last start and has lost since (a logout)', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'base-token', refreshToken: 'base-refresh', expiresAt: 1 } }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(profileDir, '.credentials.json'), { force: true });
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', refreshToken: 'session-refresh', expiresAt: 5 } }));

    prepareOmcLaunchConfigDir(profileDir);

    expect(existsSync(join(profileDir, '.credentials.json'))).toBe(false);
  });

  // The login the session makes on its first start, which the next start adopts into the base dir.
  const SESSION_LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', refreshToken: 'session-refresh', expiresAt: 5 } });

  it('a logout after a login was adopted stays a logout when the runtime login file is rewritten atomically', () => {
    const profileDir = makeProfileDir({});
    const firstDir = prepareOmcLaunchConfigDir(profileDir);
    rmSync(join(firstDir, '.credentials.json'), { force: true });
    writeFileSync(join(firstDir, '.credentials.json'), SESSION_LOGIN);
    const adoptedDir = prepareOmcLaunchConfigDir(profileDir);
    expect(existsSync(join(profileDir, '.credentials.json'))).toBe(true);

    rmSync(join(profileDir, '.credentials.json'), { force: true });
    writeFileSync(join(adoptedDir, '.credentials.json.tmp'), SESSION_LOGIN);
    renameSync(join(adoptedDir, '.credentials.json.tmp'), join(adoptedDir, '.credentials.json'));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(existsSync(join(profileDir, '.credentials.json'))).toBe(false);
    expect(existsSync(join(rebuiltDir, '.credentials.json'))).toBe(false);
  });

  it('a logout after a login was adopted stays a logout when the runtime login file is a hard link to the base', async () => {
    try {
      const prepareWithoutSymlinks = await loadLaunchWithLinksRefused(false);
      const profileDir = makeProfileDir({});
      const firstDir = prepareWithoutSymlinks(profileDir);
      rmSync(join(firstDir, '.credentials.json'), { force: true });
      writeFileSync(join(firstDir, '.credentials.json'), SESSION_LOGIN);
      const adoptedDir = prepareWithoutSymlinks(profileDir);
      expect(statSync(join(adoptedDir, '.credentials.json')).ino).toBe(statSync(join(profileDir, '.credentials.json')).ino);

      rmSync(join(profileDir, '.credentials.json'), { force: true });
      const rebuiltDir = prepareWithoutSymlinks(profileDir);

      expect(existsSync(join(profileDir, '.credentials.json'))).toBe(false);
      expect(existsSync(join(rebuiltDir, '.credentials.json'))).toBe(false);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('a login the runtime dir holds for another account is not moved into a base that names an account', () => {
    const profileDir = makeProfileDir({ oauthAccount: { accountUuid: 'acc-1' } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc-2' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', expiresAt: 5 } }));
    prepareOmcLaunchConfigDir(profileDir);
    expect(existsSync(join(profileDir, '.credentials.json'))).toBe(false);
  });

  it('a login the runtime dir holds for the same account as the base moves into the base', () => {
    const profileDir = makeProfileDir({ oauthAccount: { accountUuid: 'acc-1' } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc-1' } }));
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(join(runtimeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'session-token', refreshToken: 'session-refresh', expiresAt: 5 } }));
    prepareOmcLaunchConfigDir(profileDir);
    expect(JSON.parse(readFileSync(join(profileDir, '.credentials.json'), 'utf-8')).claudeAiOauth.accessToken).toBe('session-token');
  });

  it('an MCP server removed from the base config does not come back on relaunch', () => {
    const profileDir = makeProfileDir({ mcpServers: { base: { command: 'base-mcp' }, gone: { command: 'gone-mcp' } } });
    prepareOmcLaunchConfigDir(profileDir);
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({ mcpServers: { base: { command: 'base-mcp' } } }));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    const servers = readJson(join(rebuiltDir, '.claude.json')).mcpServers;
    expect(servers).toHaveProperty('base');
    expect(servers).not.toHaveProperty('gone');
  });

  it('a symlink a session made inside a session dir moves to the base dir as a link, and a base file of the same name is kept', () => {
    const profileDir = makeProfileDir({});
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const outside = join(tempRoot, 'outside.jsonl');
    writeFileSync(outside, 'outside\n');
    rmSync(join(runtimeDir, 'projects'), { force: true });
    mkdirSync(join(runtimeDir, 'projects', 'p'), { recursive: true });
    symlinkSync(outside, join(runtimeDir, 'projects', 'p', 'link.jsonl'));
    symlinkSync(outside, join(runtimeDir, 'projects', 'p', 'kept.jsonl'));
    mkdirSync(join(profileDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(profileDir, 'projects', 'p', 'kept.jsonl'), 'base\n');

    prepareOmcLaunchConfigDir(profileDir);

    expect(lstatSync(join(profileDir, 'projects', 'p', 'link.jsonl')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(profileDir, 'projects', 'p', 'link.jsonl'))).toBe(outside);
    expect(readFileSync(join(profileDir, 'projects', 'p', 'link.jsonl'), 'utf-8')).toBe('outside\n');
    expect(lstatSync(join(profileDir, 'projects', 'p', 'kept.jsonl')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(profileDir, 'projects', 'p', 'kept.jsonl'), 'utf-8')).toBe('base\n');
  });

  it('per-project state the session saved in .claude.json survives a relaunch, and a base change after the last start wins', () => {
    const profileDir = makeProfileDir({
      hasCompletedOnboarding: true,
      projects: { '/base/repo': { hasTrustDialogAccepted: true }, '/base/moved': { hasTrustDialogAccepted: true } },
    });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.projects['/base/repo'].allowedTools = ['Read'];
    runtimeJson.projects['/base/moved'].allowedTools = ['Read'];
    runtimeJson.projects['/session/repo'] = { hasTrustDialogAccepted: true, allowedTools: ['Bash'] };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));
    writeFileSync(join(profileDir, '.claude.json'), JSON.stringify({
      hasCompletedOnboarding: true,
      projects: {
        '/base/repo': { hasTrustDialogAccepted: true },
        '/base/moved': { hasTrustDialogAccepted: true, allowedTools: ['Grep'] },
        '/base/added': { hasTrustDialogAccepted: true },
      },
    }));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    const projects = readJson(join(rebuiltDir, '.claude.json')).projects ?? {};
    expect(projects['/base/repo']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Read'] });
    expect(projects['/base/moved']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Grep'] });
    expect(projects['/base/added']).toEqual({ hasTrustDialogAccepted: true });
    expect(projects['/session/repo']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Bash'] });
  });
});
