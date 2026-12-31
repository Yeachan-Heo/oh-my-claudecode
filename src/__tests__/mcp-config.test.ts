import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { configuredServers } from '../../scripts/lib/mcp-config.mjs';

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

describe('configuredServers', () => {
  let root: string;
  let projectDir: string;
  let configDir: string;
  let claudeConfigPath: string;
  let warnings: string[];

  const warn = (message: string): void => {
    warnings.push(message);
  };
  const read = () => configuredServers({ projectDir, configDir, claudeConfigPath, warn });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-config-'));
    projectDir = join(root, 'project');
    configDir = join(root, 'claude');
    claudeConfigPath = join(root, '.claude.json');
    mkdirSync(projectDir, { recursive: true });
    warnings = [];
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lets local override project, and project override user', () => {
    writeJson(claudeConfigPath, {
      mcpServers: {
        shared: { command: 'user-cmd' },
        userAndProject: { command: 'user-cmd' },
        userOnly: { url: 'https://user.example/mcp' },
      },
      projects: { [projectDir]: { mcpServers: { shared: { command: 'local-cmd' } } } },
    });
    writeJson(join(projectDir, '.mcp.json'), {
      mcpServers: { shared: { command: 'project-cmd' }, userAndProject: { command: 'project-cmd' }, projectOnly: { command: 'p' } },
    });

    const servers = read();

    expect(servers.get('shared')).toMatchObject({ source: 'local', disabled: false, entry: { command: 'local-cmd' } });
    expect(servers.get('userAndProject')).toMatchObject({ source: 'project', disabled: false, entry: { command: 'project-cmd' } });
    expect(servers.get('userOnly')).toMatchObject({ source: 'user', disabled: false });
    expect(servers.get('projectOnly')).toMatchObject({ source: 'project', disabled: false });
    expect(warnings).toEqual([]);
  });

  it('marks a server turned off with /mcp for this project as disabled', () => {
    writeJson(claudeConfigPath, {
      mcpServers: { linear: { command: 'linear' } },
      projects: { [projectDir]: { disabledMcpServers: ['linear'] } },
    });

    expect(read().get('linear')).toMatchObject({ source: 'user', disabled: true });
  });

  it('marks a project .mcp.json server disabled when a settings file rejects it', () => {
    writeJson(join(projectDir, '.mcp.json'), { mcpServers: { github: { command: 'gh' } } });
    writeJson(join(projectDir, '.claude', 'settings.json'), { disabledMcpjsonServers: ['github'] });

    expect(read().get('github')).toMatchObject({ source: 'project', disabled: true });
  });

  it('names a plugin server plugin:<plugin>:<server> and gives it the plugin variables', () => {
    const installPath = join(root, 'cache', 'demo');
    writeJson(join(installPath, '.mcp.json'), { mcpServers: { srv: { command: '${CLAUDE_PLUGIN_ROOT}/run' } } });
    writeJson(join(configDir, 'plugins', 'installed_plugins.json'), {
      plugins: { 'demo@market': [{ scope: 'user', installPath }] },
    });
    writeJson(join(configDir, 'settings.json'), { enabledPlugins: { 'demo@market': true } });

    const server = read().get('plugin:demo:srv');

    expect(server).toMatchObject({ source: 'plugin', disabled: false, entry: { command: '${CLAUDE_PLUGIN_ROOT}/run' } });
    expect(server?.pluginVariables).toEqual({
      root: installPath,
      data: join(configDir, 'plugins', 'data', 'demo-market'),
      projectDir,
    });
  });

  it('skips a project .mcp.json that is not valid JSON with a warning, and keeps the other servers', () => {
    writeJson(claudeConfigPath, { mcpServers: { userOnly: { command: 'u' } } });
    writeFileSync(join(projectDir, '.mcp.json'), '{ not json');

    const servers = read();

    expect([...servers.keys()]).toEqual(['userOnly']);
    expect(warnings).toEqual([expect.stringContaining('not valid JSON')]);
  });
});
