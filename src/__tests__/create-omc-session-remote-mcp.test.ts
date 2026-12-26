import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOmcSession, type OmcSession } from '../index.js';

function serverNames(session: OmcSession): string[] {
  return Object.keys(session.queryOptions.options.mcpServers);
}

function remoteAllowedTools(session: OmcSession): string[] {
  return session.queryOptions.options.allowedTools
    .filter((tool) => tool.startsWith('mcp__exa__') || tool.startsWith('mcp__context7__'))
    .sort();
}

describe('createOmcSession with disableRemoteMcp', () => {
  let workspace: string;
  let projectDir: string;
  let userConfigDir: string;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'omc-remote-mcp-')));
    projectDir = join(workspace, 'project');
    userConfigDir = join(workspace, 'config');
    mkdirSync(projectDir, { recursive: true });
    vi.stubEnv('XDG_CONFIG_HOME', userConfigDir);
    vi.stubEnv('APPDATA', userConfigDir);
    vi.stubEnv('OMC_SECURITY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  function writeUserSecurity(security: Record<string, unknown>): void {
    const dir = join(userConfigDir, 'claude-omc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.jsonc'), JSON.stringify({ security }));
  }

  it('leaves Exa and Context7 out, with their allowedTools entries, even when Exa is enabled', () => {
    writeUserSecurity({ disableRemoteMcp: true });
    const session = createOmcSession({
      workingDirectory: projectDir,
      config: { mcpServers: { exa: { enabled: true } } },
    });

    expect(serverNames(session)).toEqual(['t']);
    expect(remoteAllowedTools(session)).toEqual([]);
  });

  it('keeps Exa and Context7 when the switch is off', () => {
    const session = createOmcSession({ workingDirectory: projectDir });

    expect(serverNames(session).sort()).toEqual(['context7', 'exa', 't']);
    expect(remoteAllowedTools(session)).toEqual(['mcp__context7__*', 'mcp__exa__*']);
  });

  it('honors the switch when only the project config sets it', () => {
    const configDir = join(projectDir, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'omc.jsonc'), JSON.stringify({ security: { disableRemoteMcp: true } }));

    const session = createOmcSession({ workingDirectory: projectDir });

    expect(serverNames(session)).toEqual(['t']);
    expect(remoteAllowedTools(session)).toEqual([]);
  });
});
