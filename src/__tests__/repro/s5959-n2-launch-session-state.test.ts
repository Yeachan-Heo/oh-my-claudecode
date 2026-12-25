/**
 * Reproduction of the cli:launch findings D00469, D00470 and D00472 (review range s5959-n2): state the session writes
 * into the runtime config dir is lost on the next launch. The correct behavior is that it survives the relaunch.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareOmcLaunchConfigDir } from '../../cli/launch.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_MCP_CONFIG_PATH', 'CLAUDECODE', 'PATH'] as const;

describe('omc launch keeps the session state written into the runtime config dir (s5959-n2)', () => {
  let tempRoot = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 's5959n2-launch-'));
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

  it('[D00469] an MCP server added in the session survives a relaunch when the base config has MCP servers', () => {
    const profileDir = makeProfileDir({ mcpServers: { base: { command: 'base-mcp' } } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.mcpServers.session = { command: 'session-mcp' };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, '.claude.json')).mcpServers).toHaveProperty('session');
  });

  it('[D00470] a fresh login made in the session for the same account survives a relaunch', () => {
    const account = { accountUuid: 'acc-s5959n2', emailAddress: 'user@example.com' };
    const profileDir = makeProfileDir({ oauthAccount: account });
    writeFileSync(
      join(profileDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: 1_000 } }),
    );
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    // The login replaces the runtime credentials with a regular file, as a token refresh does.
    rmSync(join(runtimeDir, '.credentials.json'), { force: true });
    writeFileSync(
      join(runtimeDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'fresh-token', refreshToken: 'fresh-refresh', expiresAt: 9_999_999_999_999 } }),
    );

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, '.credentials.json')).claudeAiOauth.accessToken).toBe('fresh-token');
  });

  it('[D00471] a settings change the session saved in the runtime config survives a relaunch', () => {
    const profileDir = makeProfileDir({});
    writeFileSync(join(profileDir, 'settings.json'), JSON.stringify({ theme: 'dark' }));
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    // The session replaces the mirrored settings file with its own regular file, as a settings save does.
    rmSync(join(runtimeDir, 'settings.json'), { force: true });
    writeFileSync(join(runtimeDir, 'settings.json'), JSON.stringify({ theme: 'light' }));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, 'settings.json')).theme).toBe('light');
  });

  it('[D00472] the per-project state the session saved in .claude.json survives a relaunch', () => {
    const profileDir = makeProfileDir({ hasCompletedOnboarding: true, projects: { '/base/repo': { hasTrustDialogAccepted: true } } });
    const runtimeDir = prepareOmcLaunchConfigDir(profileDir);
    const runtimeJson = readJson(join(runtimeDir, '.claude.json'));
    runtimeJson.projects['/session/repo'] = { hasTrustDialogAccepted: true, allowedTools: ['Bash'] };
    writeFileSync(join(runtimeDir, '.claude.json'), JSON.stringify(runtimeJson));

    const rebuiltDir = prepareOmcLaunchConfigDir(profileDir);

    expect(readJson(join(rebuiltDir, '.claude.json')).projects).toHaveProperty('/session/repo');
  });
});
