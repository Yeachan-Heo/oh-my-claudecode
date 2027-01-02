import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import {
  addUnifiedMcpRegistryEntry,
  applyRegistryToClaudeSettings,
  findUnifiedMcpEntryLocations,
  getClaudeMcpConfigPath,
  getUnifiedMcpRegistryEntry,
  getUnifiedMcpRegistryPath,
  getCodexConfigPath,
  inspectUnifiedMcpRegistrySync,
  replaceClaudeMcpEntry,
  syncCodexConfigToml,
  syncUnifiedMcpRegistryTargets,
} from '../mcp-registry.js';

function readJsonObject(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
}

function claudeServers(): Record<string, unknown> {
  return (readJsonObject(getClaudeMcpConfigPath()).mcpServers ?? {}) as Record<string, unknown>;
}

function writeRegistry(registry: Record<string, unknown>): void {
  writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
}

function writeClaudeServers(mcpServers: Record<string, unknown>): void {
  writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers }, null, 2));
}

describe('unified MCP registry sync', () => {
  let testRoot: string;
  let claudeDir: string;
  let codexDir: string;
  let omcDir: string;
  let originalEnv: NodeJS.ProcessEnv;
  let originalPlatform: NodeJS.Platform;

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalPlatform = process.platform;
    testRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-mcp-registry-')));
    claudeDir = join(testRoot, '.claude');
    codexDir = join(testRoot, '.codex');
    omcDir = join(testRoot, '.omc');

    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(omcDir, { recursive: true });
    process.env.HOME = testRoot;
    process.env.USERPROFILE = testRoot;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.CODEX_HOME = codexDir;
    process.env.OMC_HOME = omcDir;
  });

  afterEach(() => {
    process.env = originalEnv;
    Object.defineProperty(process, 'platform', { value: originalPlatform });

    if (existsSync(testRoot)) {
      rmSync(testRoot, { recursive: true, force: true });
    }
  });

  it('stops the first add before any write when the Claude config is not valid JSON', () => {
    const claudePath = getClaudeMcpConfigPath();
    writeFileSync(claudePath, '{"mcpServers": {');

    expect(() => addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' })).toThrow(`${claudePath} is not valid JSON`);
    expect(existsSync(getUnifiedMcpRegistryPath())).toBe(false);
    expect(readFileSync(claudePath, 'utf-8')).toBe('{"mcpServers": {');
  });

  it('does not quote the registry content in the error for an invalid registry file', () => {
    const registryPath = getUnifiedMcpRegistryPath();
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, '{"a":{"env":{"K":sk-live-abc}}}');

    expect(() => addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' })).toThrow('is not valid JSON');
    expect(() => addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' })).not.toThrow(/sk-live/);
  });

  it('reports a manual Codex table of the same name as skipped and leaves it as it is', () => {
    writeFileSync(getCodexConfigPath(), '[mcp_servers.acme-plain]\ncommand = "manual"\n');

    const result = addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' });

    expect(result.codexSkippedNames).toEqual(['acme-plain']);
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toBe('[mcp_servers.acme-plain]\ncommand = "manual"\n');
  });

  it('does not report an identical manual Codex table of the same name as skipped', () => {
    writeFileSync(getCodexConfigPath(), '[mcp_servers.acme-plain]\ncommand = "acme-cmd"\n');

    const result = addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' });

    expect(result.codexSkippedNames).toEqual([]);
  });

  it.each([
    ['a dotted key', '[mcp_servers.acme-plain]\ncommand = "acme-cmd"\nenv.EXTRA = "1"\n'],
    ['a subtable other than env and headers', '[mcp_servers.acme-plain]\ncommand = "acme-cmd"\n\n[mcp_servers.acme-plain.env_http_headers]\nX = "1"\n'],
    ['an array of tables under the server', '[mcp_servers.acme-plain]\ncommand = "acme-cmd"\n\n[[mcp_servers.acme-plain.tools]]\nname = "t"\n'],
  ])('reports a manual Codex table with %s as skipped, though its modelled keys match', (_, toml) => {
    writeFileSync(getCodexConfigPath(), toml);

    const result = addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' });

    expect(result.codexSkippedNames).toEqual(['acme-plain']);
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toBe(toml);
  });

  it('finds the Claude config and the manual Codex table that already hold an entry of the name', () => {
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: { 'acme-plain': { command: 'hand-tuned' } } }));
    writeFileSync(getCodexConfigPath(), '[mcp_servers.acme-plain]\ncommand = "manual"\n');

    expect(findUnifiedMcpEntryLocations('acme-plain')).toEqual([
      { target: 'claude', path: getClaudeMcpConfigPath() },
      { target: 'codex', path: getCodexConfigPath() },
    ]);
    expect(findUnifiedMcpEntryLocations('other')).toEqual([]);
  });

  it('bootstraps the registry from legacy Claude settings, migrates to .claude.json, and syncs Codex config.toml', () => {
    const settings = {
      theme: 'dark',
      mcpServers: {
        gitnexus: {
          command: 'gitnexus',
          args: ['mcp'],
          timeout: 15,
        },
      },
    };

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets(settings);

    expect(result.bootstrappedFromClaude).toBe(true);
    expect(result.registryExists).toBe(true);
    expect(result.serverNames).toEqual(['gitnexus']);
    expect(syncedSettings).toEqual({ theme: 'dark' });

    const registryPath = getUnifiedMcpRegistryPath();
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual(settings.mcpServers);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: settings.mcpServers,
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('# BEGIN OMC MANAGED MCP REGISTRY');
    expect(codexConfig).toContain('[mcp_servers.gitnexus]');
    expect(codexConfig).toContain('command = "gitnexus"');
    expect(codexConfig).toContain('args = ["mcp"]');
    expect(codexConfig).toContain('startup_timeout_sec = 15');
  });

  it.skipIf(process.platform === 'win32')('writes the registry, the Claude config and the Codex config 0600, in a new directory 0700, when an entry is added', () => {
    const omcConfigDir = join(testRoot, 'omc-config');
    process.env.OMC_MCP_REGISTRY_PATH = join(omcConfigDir, 'mcp-registry.json');
    const entry = {
      command: 'npx',
      args: ['-y', '@smithery/cli', 'run', '@acme/mailer', '--config', '{"apiKey":"sk-live-123"}'],
    };

    addUnifiedMcpRegistryEntry('acme-mailer', entry);

    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(getUnifiedMcpRegistryPath())).toBe(0o600);
    expect(mode(getClaudeMcpConfigPath())).toBe(0o600);
    expect(mode(getCodexConfigPath())).toBe(0o600);
    expect(mode(omcConfigDir)).toBe(0o700);
  });

  it.skipIf(process.platform === 'win32')('sets 0600 on an existing registry and leaves the mode of an existing Claude config alone', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, '{}\n');
    chmodSync(registryPath, 0o644);
    writeFileSync(getClaudeMcpConfigPath(), '{}\n');
    chmodSync(getClaudeMcpConfigPath(), 0o644);
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    addUnifiedMcpRegistryEntry('acme-plain', { command: 'npx', args: ['-y', '@smithery/cli', 'run', '@acme/plain', '--config', '{}'] });

    expect(statSync(registryPath).mode & 0o777).toBe(0o600);
    expect(statSync(getClaudeMcpConfigPath()).mode & 0o777).toBe(0o644);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({
      'acme-plain': expect.objectContaining({
        command: 'npx',
        args: ['-y', '@smithery/cli', 'run', '@acme/plain', '--config', '{}'],
      }),
    });
  });

  it.skipIf(process.platform === 'win32')('replaces an entry through a symlinked Claude config, keeping the link, the mode and no temporary file', () => {
    const targetDir = join(testRoot, 'dotfiles');
    const targetPath = join(targetDir, 'claude.json');
    const linkPath = getClaudeMcpConfigPath();
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetPath, JSON.stringify({ mcpServers: { 'acme-plain': { command: 'old' } } }, null, 2));
    chmodSync(targetPath, 0o640);
    symlinkSync(targetPath, linkPath);
    const inodeBefore = statSync(targetPath).ino;

    expect(replaceClaudeMcpEntry('acme-plain', { command: 'old' }, { command: 'new' })).toBe('written');

    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(targetPath);
    expect(readJsonObject(targetPath)).toEqual({ mcpServers: { 'acme-plain': { command: 'new' } } });
    expect(statSync(targetPath).mode & 0o777).toBe(0o640);
    expect(statSync(targetPath).ino).not.toBe(inodeBefore);
    expect(readdirSync(targetDir)).toEqual(['claude.json']);
  });

  it.skipIf(process.platform === 'win32')('writes a sync of the Claude config by replacing the file, keeping the link and the mode', () => {
    const targetDir = join(testRoot, 'dotfiles');
    const targetPath = join(targetDir, 'claude.json');
    const linkPath = getClaudeMcpConfigPath();
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetPath, JSON.stringify({ theme: 'dark' }, null, 2));
    chmodSync(targetPath, 0o640);
    symlinkSync(targetPath, linkPath);
    writeRegistry({ srv: { command: 'node', args: ['srv.js'] } });
    const inodeBefore = statSync(targetPath).ino;

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(linkPath)).toBe(targetPath);
    expect(readJsonObject(targetPath)).toEqual({ theme: 'dark', mcpServers: { srv: { command: 'node', args: ['srv.js'] } } });
    expect(statSync(targetPath).mode & 0o777).toBe(0o640);
    expect(statSync(targetPath).ino).not.toBe(inodeBefore);
    expect(readdirSync(targetDir)).toEqual(['claude.json']);
  });

  it.skipIf(process.platform === 'win32')('leaves an existing Codex config.toml mode alone', () => {
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'omc-config', 'mcp-registry.json');
    writeFileSync(getCodexConfigPath(), '');
    chmodSync(getCodexConfigPath(), 0o644);

    addUnifiedMcpRegistryEntry('acme-codex', { command: 'npx', args: ['-y', '@acme/codex'] });

    expect(statSync(getCodexConfigPath()).mode & 0o777).toBe(0o644);
  });

  it.skipIf(process.platform === 'win32')('refuses an entry with neither command nor url and leaves the registry unchanged', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    const before = '{\n  "keep": { "command": "keep-cmd" }\n}';
    writeFileSync(registryPath, before);
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    expect(() => addUnifiedMcpRegistryEntry('acme-empty', { args: [] } as never)).toThrow(/needs a command or a url/);
    expect(readFileSync(registryPath, 'utf-8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('refuses a name the Codex config cannot hold and leaves the registry unchanged', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    const before = '{}';
    writeFileSync(registryPath, before);
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    expect(() => addUnifiedMcpRegistryEntry('acme.mailer', { command: 'npx' })).toThrow(/letters, digits, "-" and "_"/);
    expect(readFileSync(registryPath, 'utf-8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('refuses a registry file that is not a JSON object and keeps its bytes', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    const before = '[1, 2]';
    writeFileSync(registryPath, before);
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    expect(() => addUnifiedMcpRegistryEntry('acme-plain', { command: 'npx' })).toThrow(/must hold a JSON object/);
    expect(readFileSync(registryPath, 'utf-8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('replaces an existing entry of the same name', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ 'acme-plain': { command: 'old' }, other: { command: 'other' } }));
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    addUnifiedMcpRegistryEntry('acme-plain', { command: 'new' });

    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({
      'acme-plain': { command: 'new' },
      other: { command: 'other' },
    });
  });

  it('reads one registry entry by name, and reports a missing name as undefined', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ 'acme-plain': { command: 'acme-cmd' } }));
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    expect(getUnifiedMcpRegistryEntry('acme-plain')).toEqual({ command: 'acme-cmd' });
    expect(getUnifiedMcpRegistryEntry('missing')).toBeUndefined();
    expect(getUnifiedMcpRegistryEntry('constructor')).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('refuses a registry file that is not valid JSON and keeps its bytes', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    const before = '{ "keep": ';
    writeFileSync(registryPath, before);
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    expect(() => addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' })).toThrow(/is not valid JSON/);
    expect(readFileSync(registryPath, 'utf-8')).toBe(before);
  });

  it('keeps registry entries the sync cannot use, byte for byte in value', () => {
    const registryPath = join(testRoot, 'omc-config', 'mcp-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ odd: { foo: 1 }, plain: { command: 'plain-cmd' } }));
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;

    addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' });

    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({
      odd: { foo: 1 },
      plain: { command: 'plain-cmd' },
      'acme-plain': { command: 'acme-cmd' },
    });
  });

  it('bootstraps the registry from the Claude config when no registry file exists yet', () => {
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'omc-config', 'mcp-registry.json');
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: { 'claude-old': { command: 'old-cmd' } } }));

    addUnifiedMcpRegistryEntry('acme-new', { command: 'acme-cmd' });

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      'claude-old': { command: 'old-cmd' },
      'acme-new': { command: 'acme-cmd' },
    });
  });

  it.skipIf(process.platform === 'win32')('reads the legacy ~/.omc registry when no registry path is set', () => {
    delete process.env.OMC_HOME;
    delete process.env.OMC_MCP_REGISTRY_PATH;
    process.env.HOME = testRoot;
    process.env.XDG_CONFIG_HOME = join(testRoot, 'xdg');
    writeFileSync(join(omcDir, 'mcp-registry.json'), JSON.stringify({ legacy: { command: 'legacy-cmd' } }));

    addUnifiedMcpRegistryEntry('acme-new', { command: 'acme-cmd' });

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      legacy: { command: 'legacy-cmd' },
      'acme-new': { command: 'acme-cmd' },
    });
  });

  it('drops retired team MCP runtime entries while syncing legacy configs', () => {
    const settings = {
      theme: 'dark',
      mcpServers: {
        team: {
          command: 'node',
          args: ['${CLAUDE_PLUGIN_ROOT}/bridge/team-mcp.cjs'],
        },
        gitnexus: {
          command: 'gitnexus',
          args: ['mcp'],
          timeout: 15,
        },
      },
    };

    const { settings: syncedSettings } = syncUnifiedMcpRegistryTargets(settings);

    expect(syncedSettings).toEqual({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      gitnexus: {
        command: 'gitnexus',
        args: ['mcp'],
        timeout: 15,
      },
    });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        gitnexus: {
          command: 'gitnexus',
          args: ['mcp'],
          timeout: 15,
        },
      },
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.gitnexus]');
    expect(codexConfig).not.toContain('team-mcp.cjs');
  });

  it('backfills launcher-backed MCP startup timeouts and stays idempotent', () => {
    const settings = {
      mcpServers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        },
      },
    };

    const first = syncUnifiedMcpRegistryTargets(settings);
    const second = syncUnifiedMcpRegistryTargets(settings);

    expect(first.result.codexChanged).toBe(true);
    expect(first.settings).toEqual({});
    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        timeout: 15,
      },
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.filesystem]');
    expect(codexConfig).toContain('startup_timeout_sec = 15');
    expect(second.result.codexChanged).toBe(false);
  });

  it('round-trips URL-based remote MCP entries through the unified registry sync', () => {
    const settings = {
      mcpServers: {
        remoteOmc: {
          url: 'https://lab.example.com/mcp',
          timeout: 30,
        },
      },
    };

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets(settings);

    expect(result.bootstrappedFromClaude).toBe(true);
    expect(result.serverNames).toEqual(['remoteOmc']);
    expect(syncedSettings).toEqual({});

    const registryPath = getUnifiedMcpRegistryPath();
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual(settings.mcpServers);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: settings.mcpServers,
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.remoteOmc]');
    expect(codexConfig).toContain('url = "https://lab.example.com/mcp"');
    expect(codexConfig).toContain('startup_timeout_sec = 30');
  });

  it('preserves HTTP MCP headers from .claude.json through registry, Claude rewrite, and Codex TOML', () => {
    const mcpServers = {
      remoteOmc: {
        url: 'https://lab.example.com/mcp',
        type: 'sse',
        headers: {
          Authorization: 'Bearer test-token',
          'X-Custom-Header': 'custom-value',
        },
        timeout: 30,
      },
    };
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers,
    }, null, 2));

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.bootstrappedFromClaude).toBe(true);
    expect(result.serverNames).toEqual(['remoteOmc']);
    expect(syncedSettings).toEqual({ theme: 'dark' });
    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual(mcpServers);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers,
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.remoteOmc]');
    expect(codexConfig).toContain('url = "https://lab.example.com/mcp"');
    // Codex does not recognize the 'type' key and warns about it (issue #4899),
    // so it is not written to the Codex config. The type is preserved in Claude's JSON config.
    expect(codexConfig).not.toContain('type = ');
    expect(codexConfig).toContain('[mcp_servers.remoteOmc.headers]');
    expect(codexConfig).toContain('Authorization = "Bearer test-token"');
    expect(codexConfig).toContain('X-Custom-Header = "custom-value"');

    const status = inspectUnifiedMcpRegistrySync();
    expect(status.claudeMismatched).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('normalizes headers conservatively and drops invalid or empty header maps', () => {
    const settings = {
      mcpServers: {
        emptyHeaders: {
          url: 'https://empty.example.com/mcp',
          headers: {},
        },
        invalidHeaders: {
          url: 'https://invalid.example.com/mcp',
          headers: {
            Authorization: 123,
          },
        },
      },
    };

    syncUnifiedMcpRegistryTargets(settings);

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      emptyHeaders: {
        url: 'https://empty.example.com/mcp',
      },
      invalidHeaders: {
        url: 'https://invalid.example.com/mcp',
      },
    });
  });


  it('reproduces issue #2679: sync strips remote entry type during round-trip', () => {
    const settings = {
      mcpServers: {
        mySseServer: {
          url: 'http://localhost:11235/mcp/sse',
          type: 'sse',
        },
      },
    };

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets(settings);

    expect(result.bootstrappedFromClaude).toBe(true);
    expect(result.serverNames).toEqual(['mySseServer']);
    expect(syncedSettings).toEqual({});

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      mySseServer: {
        url: 'http://localhost:11235/mcp/sse',
        type: 'sse',
      },
    });
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        mySseServer: {
          url: 'http://localhost:11235/mcp/sse',
          type: 'sse',
        },
      },
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.mySseServer]');
    expect(codexConfig).toContain('url = "http://localhost:11235/mcp/sse"');
    // Codex does not recognize the 'type' key and warns about it (issue #4899),
    // so it is not written to the Codex config. The type is preserved in Claude's JSON config.
    expect(codexConfig).not.toContain('type = ');
  });

  it('preserves explicit launcher timeouts and leaves custom MCP servers untouched', () => {
    const settings = {
      mcpServers: {
        launchable: {
          command: 'uvx',
          args: ['mcp-server-example'],
          timeout: 22,
        },
        custom: {
          command: 'custom-mcp',
          args: ['serve'],
        },
      },
    };

    const { settings: syncedSettings } = syncUnifiedMcpRegistryTargets(settings);

    expect(syncedSettings).toEqual({});
    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      custom: {
        command: 'custom-mcp',
        args: ['serve'],
      },
      launchable: {
        command: 'uvx',
        args: ['mcp-server-example'],
        timeout: 22,
      },
    });

    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(codexConfig).toContain('[mcp_servers.launchable]');
    expect(codexConfig).toContain('startup_timeout_sec = 22');
    expect(codexConfig).toContain('[mcp_servers.custom]');
    expect(codexConfig).not.toContain('startup_timeout_sec = 15');
  });

  it('keeps dormant registry servers out of the Claude and Codex config', () => {
    process.env.OMC_EXT_MANAGER = '1';
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      echo: { command: 'node', args: ['echo.mjs'], dormant: true },
      gitnexus: { command: 'gitnexus', args: ['mcp'], dormant: false },
    }, null, 2));

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.serverNames).toEqual(['gitnexus']);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: { gitnexus: { command: 'gitnexus', args: ['mcp'] } },
    });
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).not.toContain('echo');
    expect(inspectUnifiedMcpRegistrySync().claudeMissing).toEqual([]);
    expect(inspectUnifiedMcpRegistrySync().codexMissing).toEqual([]);
  });

  it('writes dormant registry servers to the host configs while the extension manager is off', () => {
    delete process.env.OMC_EXT_MANAGER;
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      echo: { command: 'node', args: ['echo.mjs'], dormant: true },
    }, null, 2));

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.serverNames).toEqual(['echo']);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toMatchObject({
      mcpServers: { echo: { command: 'node', args: ['echo.mjs'] } },
    });
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toContain('[mcp_servers.echo]');
  });

  it('removes legacy mcpServers from settings.json while preserving unrelated Claude settings', () => {
    const existingSettings = {
      theme: 'dark',
      statusLine: {
        type: 'command',
        command: 'node hud.mjs',
      },
      mcpServers: {
        gitnexus: {
          command: 'old-gitnexus',
          args: ['legacy'],
        },
      },
    };

    const { settings, changed } = applyRegistryToClaudeSettings(existingSettings);
    expect(changed).toBe(true);
    expect(settings).toEqual({
      theme: 'dark',
      statusLine: existingSettings.statusLine,
    });
  });

  it('keeps unrelated Codex TOML and is idempotent across repeated syncs', () => {
    const existingToml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.custom_local]',
      'command = "custom-local"',
      'args = ["serve"]',
      '',
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.old_registry]',
      'command = "legacy"',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n');

    const registry = {
      gitnexus: {
        command: 'gitnexus',
        args: ['mcp'],
      },
    };

    const first = syncCodexConfigToml(existingToml, registry);
    expect(first.changed).toBe(true);
    expect(first.content).toContain('model = "gpt-5"');
    expect(first.content).toContain('[mcp_servers.custom_local]');
    expect(first.content).toContain('[mcp_servers.gitnexus]');
    expect(first.content).not.toContain('[mcp_servers.old_registry]');

    const second = syncCodexConfigToml(first.content, registry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);
  });

  it('does not append managed duplicates for existing user-owned mcp_servers tables', () => {
    const existingToml = [
      'model = "gpt-5"',
      '',
      '[mcp_servers.atlassian]',
      'command = "uvx"',
      'args = ["mcp-atlassian"]',
      '',
    ].join('\n');

    const registry = {
      atlassian: {
        command: 'uvx',
        args: ['mcp-atlassian'],
      },
      storybook_local: {
        command: 'npx',
        args: ['-y', '@storybook/mcp'],
        timeout: 15,
      },
    };

    const result = syncCodexConfigToml(existingToml, registry);

    expect(result.changed).toBe(true);
    expect(result.content.match(/\[mcp_servers\.atlassian\]/g)).toHaveLength(1);
    expect(result.content).toContain('[mcp_servers.storybook_local]');
    expect(result.content).toContain('# BEGIN OMC MANAGED MCP REGISTRY');
    expect(result.content).toContain('# END OMC MANAGED MCP REGISTRY');

    const second = syncCodexConfigToml(result.content, registry);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(result.content);
  });

  it('does not duplicate a user-owned table after a multiline delimiter in a comment', () => {
    const existingToml = [
      'model = "x" # note = """',
      '[mcp_servers.x]',
      'command = "uvx"',
      '',
    ].join('\n');

    const result = syncCodexConfigToml(existingToml, {
      x: {
        command: 'npx',
        args: ['-y', 'x'],
      },
    });

    expect(result.content.match(/\[mcp_servers\.x\]/g)).toHaveLength(1);
    expect(result.content).not.toContain('# BEGIN OMC MANAGED MCP REGISTRY');
  });

  it('normalizes quoted TOML table keys without splitting quoted dots', () => {
    const existingToml = [
      '[mcp_servers . "exa"]',
      'command = "uvx"',
      'args = ["exa"]',
      '',
      "[mcp_servers . 'linear']",
      'command = "uvx"',
      'args = ["linear"]',
      '',
      '[mcp_servers."a.b"]',
      'command = "uvx"',
      'args = ["dotted"]',
      '',
    ].join('\n');

    const result = syncCodexConfigToml(existingToml, {
      exa: { command: 'uvx', args: ['exa'] },
      linear: { command: 'uvx', args: ['linear'] },
      a: { command: 'uvx', args: ['a'] },
      'a.b': { command: 'uvx', args: ['dotted'] },
    });

    expect(result.content.match(/^\[mcp_servers \. "exa"\]$/gm)).toHaveLength(1);
    expect(result.content.match(/^\[mcp_servers \. 'linear'\]$/gm)).toHaveLength(1);
    expect(result.content.match(/^\[mcp_servers\.a\]$/gm)).toHaveLength(1);
    expect(result.content.match(/^\[mcp_servers\."a\.b"\]$/gm)).toHaveLength(1);
    expect(result.content).not.toContain('[mcp_servers.exa]');
    expect(result.content).not.toContain('[mcp_servers.linear]');
    expect(result.content).not.toContain('[mcp_servers.a.b]');
  });

  it('keeps quoted Codex server tables idempotent across setup syncs', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      exa: { command: 'uvx', args: ['exa'] },
    }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      'model = "gpt-5"',
      '',
      '[mcp_servers."exa"]',
      'command = "uvx"',
      'args = ["exa"]',
      '',
    ].join('\n'));

    const first = syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const afterFirst = readFileSync(getCodexConfigPath(), 'utf-8');
    const second = syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const afterSecond = readFileSync(getCodexConfigPath(), 'utf-8');

    expect(first.result.codexChanged).toBe(false);
    expect(second.result.codexChanged).toBe(false);
    expect(afterSecond).toBe(afterFirst);
    expect(afterSecond.match(/^\[mcp_servers(?:\.exa|\."exa")\]$/gm)).toHaveLength(1);
    expect(afterSecond).not.toContain('# BEGIN OMC MANAGED MCP REGISTRY');
  });

  it('preserves an existing user-owned codex table when setup sync runs repeatedly', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      atlassian: { command: 'uvx', args: ['mcp-atlassian'] },
      storybook_local: { command: 'npx', args: ['-y', '@storybook/mcp'], timeout: 15 },
    }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      'model = "gpt-5"',
      '',
      '[mcp_servers.atlassian]',
      'command = "uvx"',
      'args = ["mcp-atlassian"]',
      '',
    ].join('\n'));

    const first = syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const second = syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');

    expect(first.result.codexChanged).toBe(true);
    expect(second.result.codexChanged).toBe(false);
    expect(codexConfig.match(/\[mcp_servers\.atlassian\]/g)).toHaveLength(1);
    expect(codexConfig).toContain('[mcp_servers.storybook_local]');
  });

  it('skips invalid registry server names when rendering managed Codex TOML blocks', () => {
    const maliciousName = 'evil]\nmodel = "pwned"\n[mcp_servers.injected';
    const result = syncCodexConfigToml('model = "gpt-5"\n', {
      [maliciousName]: {
        command: 'uvx',
        args: ['demo-server'],
      },
      safe_name: {
        command: 'custom-mcp',
        args: ['serve'],
      },
    });

    expect(result.content).toContain('model = "gpt-5"');
    expect(result.content).toContain('[mcp_servers.safe_name]');
    expect(result.content).not.toContain('[mcp_servers.evil]');
    expect(result.content).not.toContain('[mcp_servers.injected]');
    expect(result.content).not.toContain('model = "pwned"');
  });

  it('does not let malformed registry names inject extra Codex MCP tables during setup sync', () => {
    const maliciousName = 'evil]\nmodel = "pwned"\n[mcp_servers.injected';
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      [maliciousName]: {
        command: 'uvx',
        args: ['demo-server'],
      },
      safe_name: {
        command: 'custom-mcp',
        args: ['serve'],
      },
    }, null, 2));

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const codexConfig = readFileSync(getCodexConfigPath(), 'utf-8');

    expect(result.codexChanged).toBe(true);
    expect(codexConfig).toContain('[mcp_servers.safe_name]');
    expect(codexConfig).not.toContain('[mcp_servers.evil]');
    expect(codexConfig).not.toContain('[mcp_servers.injected]');
    expect(codexConfig).not.toContain('model = "pwned"');
  });

  it('removes previously managed Claude and Codex MCP entries when the registry becomes empty', () => {
    writeFileSync(join(omcDir, 'mcp-registry-state.json'), JSON.stringify({ managedServers: ['gitnexus'] }, null, 2));
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({}, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
        customLocal: { command: 'custom-local', args: ['serve'] },
      },
    }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      'model = "gpt-5"',
      '',
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.gitnexus]',
      'command = "gitnexus"',
      'args = ["mcp"]',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n'));

    const settings = {
      theme: 'dark',
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    };

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets(settings);

    expect(result.registryExists).toBe(true);
    expect(result.serverNames).toEqual([]);
    expect(result.claudeChanged).toBe(true);
    expect(result.codexChanged).toBe(true);
    expect(syncedSettings).toEqual({ theme: 'dark' });
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        customLocal: { command: 'custom-local', args: ['serve'] },
      },
    });
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toBe('model = "gpt-5"\n');
  });

  it('detects mismatched server definitions during doctor inspection, not just missing names', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'], timeout: 15 },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['wrong'] },
      },
    }, null, 2));
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(getCodexConfigPath(), [
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.gitnexus]',
      'command = "gitnexus"',
      'args = ["wrong"]',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.claudeMissing).toEqual([]);
    expect(status.codexMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual(['gitnexus']);
    expect(status.codexMismatched).toEqual(['gitnexus']);
  });

  it('is idempotent when registry, Claude MCP root config, and Codex TOML already match', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      remoteOmc: { url: 'https://lab.example.com/mcp', timeout: 30 },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        remoteOmc: { url: 'https://lab.example.com/mcp', timeout: 30 },
      },
    }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.remoteOmc]',
      'url = "https://lab.example.com/mcp"',
      'startup_timeout_sec = 30',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n'));

    const { settings, result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(settings).toEqual({ theme: 'dark' });
    expect(result.bootstrappedFromClaude).toBe(false);
    expect(result.claudeChanged).toBe(false);
    expect(result.codexChanged).toBe(false);
  });

  it('preserves existing .claude.json server definitions when legacy settings still contain stale copies', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
        customLocal: { command: 'custom-local', args: ['serve'] },
      },
    }, null, 2));

    const { settings, result } = syncUnifiedMcpRegistryTargets({
      theme: 'dark',
      mcpServers: {
        customLocal: { command: 'stale-custom', args: ['legacy'] },
      },
    });

    expect(settings).toEqual({ theme: 'dark' });
    expect(result.bootstrappedFromClaude).toBe(false);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        customLocal: { command: 'custom-local', args: ['serve'] },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });


  it('respects explicit removal from ~/.claude.json when legacy settings still contain a stale copy', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        customLocal: { command: 'custom-local', args: ['serve'] },
      },
    }, null, 2));

    const { settings, result } = syncUnifiedMcpRegistryTargets({
      theme: 'dark',
      mcpServers: {
        gitnexus: { command: 'stale-gitnexus', args: ['legacy'] },
      },
    });

    expect(settings).toEqual({ theme: 'dark' });
    expect(result.bootstrappedFromClaude).toBe(false);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        customLocal: { command: 'custom-local', args: ['serve'] },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('keeps foreign servers and the fields the registry does not know when syncing another server', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    const remote = {
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer token' },
      oauth: { clientId: 'client-id', callbackPort: 8080 },
      headersHelper: '/usr/local/bin/mcp-headers',
    };
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: { remote },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        remote,
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('keeps foreign entries that have neither command nor url, and non-object entries', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        notes: { cwd: '/home/user/notes', comment: 'no transport yet' },
        scalar: 'not-an-object',
      },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        notes: { cwd: '/home/user/notes', comment: 'no transport yet' },
        scalar: 'not-an-object',
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('keeps the unknown fields of a registry server whose command and url still match', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
      swapped: { command: 'new-tool' },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['old'], cwd: '/home/user/repo' },
        swapped: { command: 'old-tool', cwd: '/home/user/other' },
      },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        gitnexus: { cwd: '/home/user/repo', command: 'gitnexus', args: ['mcp'] },
        swapped: { command: 'new-tool' },
      },
    });
    const status = inspectUnifiedMcpRegistrySync();
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('keeps cwd and other unknown fields when the registry is first bootstrapped from Claude settings', () => {
    const settings = {
      theme: 'dark',
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'], cwd: '/home/user/repo' },
      },
    };

    const { settings: syncedSettings, result } = syncUnifiedMcpRegistryTargets(settings);

    expect(result.bootstrappedFromClaude).toBe(true);
    expect(syncedSettings).toEqual({ theme: 'dark' });
    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8'))).toEqual({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    });
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        gitnexus: { cwd: '/home/user/repo', command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('removes only previously managed servers that left the registry, keeping foreign entries', () => {
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        mine: { cwd: '/home/user/mine' },
        user: { command: 'user-tool', oauth: { clientId: 'user' } },
      },
    }, null, 2));
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
      old: { command: 'old-tool' },
    }, null, 2));
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        mine: { cwd: '/home/user/mine' },
        user: { command: 'user-tool', oauth: { clientId: 'user' } },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('drops retired team MCP entries from ~/.claude.json under any name, with their other fields', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        renamedTeam: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bridge/team-mcp.cjs'], cwd: '/plugin' },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('does not rewrite ~/.claude.json on a second sync with nothing changed', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
      mirror: { command: 'mirror-tool' },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        zeta: { url: 'https://zeta.example.com/mcp', oauth: { clientId: 'zeta' } },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    const claudeConfigPath = getClaudeMcpConfigPath();
    expect(JSON.parse(readFileSync(claudeConfigPath, 'utf-8')).mcpServers.zeta).toEqual({
      url: 'https://zeta.example.com/mcp',
      oauth: { clientId: 'zeta' },
    });

    const untouched = new Date('2020-01-01T00:00:00Z');
    utimesSync(claudeConfigPath, untouched, untouched);
    const before = readFileSync(claudeConfigPath, 'utf-8');

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.claudeChanged).toBe(false);
    expect(statSync(claudeConfigPath).mtimeMs).toBe(untouched.getTime());
    expect(readFileSync(claudeConfigPath, 'utf-8')).toBe(before);
  });

  it('keeps the fields of legacy settings servers that move into ~/.claude.json', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));

    const { settings, result } = syncUnifiedMcpRegistryTargets({
      theme: 'dark',
      mcpServers: {
        legacyLocal: {
          command: 'legacy-tool',
          args: ['serve'],
          cwd: '/home/user/legacy',
          oauth: { clientId: 'legacy' },
        },
        notes: { cwd: '/home/user/notes' },
      },
    });

    expect(settings).toEqual({ theme: 'dark' });
    expect(result.bootstrappedFromClaude).toBe(false);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'))).toEqual({
      mcpServers: {
        legacyLocal: {
          command: 'legacy-tool',
          args: ['serve'],
          cwd: '/home/user/legacy',
          oauth: { clientId: 'legacy' },
        },
        notes: { cwd: '/home/user/notes' },
        gitnexus: { command: 'gitnexus', args: ['mcp'] },
      },
    });
  });

  it('detects mismatched URL-based remote MCP definitions during doctor inspection', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      remoteOmc: { url: 'https://lab.example.com/mcp', timeout: 30 },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({
      mcpServers: {
        remoteOmc: { url: 'https://staging.example.com/mcp', timeout: 30 },
      },
    }, null, 2));
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(getCodexConfigPath(), [
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.remoteOmc]',
      'url = "https://staging.example.com/mcp"',
      'startup_timeout_sec = 30',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.claudeMissing).toEqual([]);
    expect(status.codexMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual(['remoteOmc']);
    expect(status.codexMismatched).toEqual(['remoteOmc']);
  });

  it('uses XDG config/state defaults when OMC_HOME is unset on Linux', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    delete process.env.OMC_HOME;
    process.env.HOME = testRoot;
    process.env.XDG_CONFIG_HOME = join(testRoot, '.config');
    process.env.XDG_STATE_HOME = join(testRoot, '.state');

    const { result } = syncUnifiedMcpRegistryTargets({
      mcpServers: {
        gitnexus: {
          command: 'gitnexus',
          args: ['mcp'],
        },
      },
    });

    expect(result.registryPath).toBe(join(testRoot, '.config', 'omc', 'mcp-registry.json'));
    expect(existsSync(join(testRoot, '.config', 'omc', 'mcp-registry.json'))).toBe(true);
    expect(existsSync(join(testRoot, '.state', 'omc', 'mcp-registry-state.json'))).toBe(true);
  });

  it('falls back to legacy ~/.omc registry when the XDG registry does not exist', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    delete process.env.OMC_HOME;
    process.env.HOME = testRoot;
    process.env.XDG_CONFIG_HOME = join(testRoot, '.config');
    process.env.XDG_STATE_HOME = join(testRoot, '.state');

    const legacyRegistryDir = join(testRoot, '.omc');
    mkdirSync(legacyRegistryDir, { recursive: true });
    writeFileSync(join(legacyRegistryDir, 'mcp-registry.json'), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.registryExists).toBe(true);
    expect(result.serverNames).toEqual(['gitnexus']);
    expect(result.bootstrappedFromClaude).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Issue #3601: Codex TOML literal-string parsing.
  // `codex mcp add` writes TOML *literal* strings (single-quoted) on Windows.
  // The parser previously accepted only *basic* strings (double-quoted), causing
  // present MCP servers to be reported as `codexMissing`.
  // ---------------------------------------------------------------------------

  it('parses Codex TOML literal-string commands and args on Windows (issue #3601)', () => {
    // Construct Windows paths with String.raw so actual backslashes survive.
    // Include both \t and \n character-pair segments to prove byte fidelity.
    const winCommand = String.raw`H:\tools\new\python.exe`;
    const winArg = String.raw`H:\path\to\node\nserver.js`;

    // Byte-safety assertion: the JS values contain literal backslashes, not control chars.
    expect(winCommand).toBe('H:\\tools\\new\\python.exe');
    expect(winArg).toBe('H:\\path\\to\\node\\nserver.js');
    expect(winCommand).not.toContain('\t');
    expect(winCommand).not.toContain('\n');
    expect(winArg).not.toContain('\t');
    expect(winArg).not.toContain('\n');

    const registry = {
      fred: { command: winCommand, args: [winArg, '--stdio'] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.fred]',
      `command = '${winCommand}'`,
      `args = ['${winArg}', '--stdio']`,
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('still accepts basic (double-quoted) strings including escaped quotes and backslashes', () => {
    const registry = {
      gitnexus: {
        command: 'C:\\tools\\gitnexus.exe',
        args: ['--config=C:\\data\\app.json', '--name="my server"'],
      },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.gitnexus]',
      'command = "C:\\\\tools\\\\gitnexus.exe"',
      'args = ["--config=C:\\\\data\\\\app.json", "--name=\\"my server\\""]',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('escapes newlines in args so the rendered Codex TOML stays valid and round-trips (issue #4157)', () => {
    const script = '# ok-mcp-v2\nBUNDLE="$HOME/ok.sh"\r\nexec "$BUNDLE" mcp';
    const registry = {
      'open-knowledge': { command: '/bin/sh', args: ['-l', '-c', script] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({});

    const toml = readFileSync(getCodexConfigPath(), 'utf-8');
    expect(toml).toContain('args = ["-l", "-c", "# ok-mcp-v2\\nBUNDLE=\\"$HOME/ok.sh\\"\\r\\nexec \\"$BUNDLE\\" mcp"]');

    const status = inspectUnifiedMcpRegistrySync();
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('parses mixed literal and basic string arrays with delimiters and escapes', () => {
    // Literal token contains comma, bracket, equals, hash, and backslash (delimiter-rich).
    const literalRich = String.raw`C:\data\file,[name]=#.py`;
    // Basic token has escaped quote and paired backslashes.
    const basicEscaped = '--name="my, server"  \\path';

    const registry = {
      mixed: { command: 'python', args: [literalRich, basicEscaped] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.mixed]',
      'command = "python"',
      `args = ['${literalRich}', "${basicEscaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`,
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('ignores inferable omitted Codex MCP types and key order while reporting real differences (issue #4294)', () => {
    const registry = {
      context7: {
        command: '/tools/context7-mcp.sh',
        type: 'stdio',
        env: { ZED: 'last', ALPHA: 'first' },
      },
      deepwiki: { url: 'https://mcp.deepwiki.com/mcp', type: 'http' },
      changed: { command: 'python', args: ['server.py'], type: 'stdio' },
      typeMismatch: { url: 'https://mcp.example.com', type: 'http' },
      typeComment: { url: 'https://mcp.example.com/comment', type: 'http' },
      typeLiteralComment: { url: 'https://mcp.example.com/literal-comment', type: 'http' },
      sseOmitted: { url: 'https://mcp.example.com/sse', type: 'sse' },
      unparsedType: { command: 'node', type: 'stdio' },
      quotedTypeMismatch: { url: 'https://mcp.example.com/quoted', type: 'http' },
      httpAlias: { url: 'https://mcp.example.com/http-alias', type: 'http' },
      streamableAlias: { url: 'https://mcp.example.com/streamable-alias', type: 'streamable-http' },
      streamableOmitted: { url: 'https://mcp.example.com/streamable-omitted', type: 'streamable-http' },
      unicodeTypeMismatch: { url: 'https://mcp.example.com/unicode', type: 'http' },
      implicitStdio: { command: '/tools/implicit-stdio.sh' },
      implicitHttp: { url: 'https://mcp.example.com/implicit-http' },
      implicitTypeMismatch: { url: 'https://mcp.example.com/implicit-mismatch' },
      multilineType: { url: 'https://mcp.example.com/multiline-type' },
      multilineLiteralType: { url: 'https://mcp.example.com/multiline-literal-type' },
      multilineContinuationType: { url: 'https://mcp.example.com/multiline-continuation' },
      multilineSpacedContinuationType: { url: 'https://mcp.example.com/multiline-spaced-continuation' },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.context7]',
      'command = "/tools/context7-mcp.sh"',
      'env = { ALPHA = "first", ZED = "last" }',
      '',
      '[mcp_servers.deepwiki]',
      'url = "https://mcp.deepwiki.com/mcp"',
      '',
      '[mcp_servers.changed]',
      'command = "node"',
      'args = ["server.py"]',
      '',
      '[mcp_servers.typeMismatch]',
      'url = "https://mcp.example.com"',
      'type = "sse" # transport',
      '',
      '[mcp_servers.typeComment]',
      'url = "https://mcp.example.com/comment"',
      'type = "http" # transport',
      '',
      '[mcp_servers.typeLiteralComment]',
      'url = "https://mcp.example.com/literal-comment"',
      "type = 'http' # transport",
      '',
      '[mcp_servers.sseOmitted]',
      'url = "https://mcp.example.com/sse"',
      '',
      '[mcp_servers.unparsedType]',
      'command = "node"',
      'type = 17',
      '',
      '[mcp_servers.quotedTypeMismatch]',
      'url = "https://mcp.example.com/quoted"',
      '"type" = "sse"',
      '',
      '[mcp_servers.httpAlias]',
      'url = "https://mcp.example.com/http-alias"',
      'type = "streamable-http"',
      '',
      '[mcp_servers.streamableAlias]',
      'url = "https://mcp.example.com/streamable-alias"',
      'type = "http"',
      '',
      '[mcp_servers.streamableOmitted]',
      'url = "https://mcp.example.com/streamable-omitted"',
      '',
      '[mcp_servers.unicodeTypeMismatch]',
      'url = "https://mcp.example.com/unicode"',
      '"\\U00000074ype" = "sse"',
      '',
      '[mcp_servers.implicitStdio]',
      'command = "/tools/implicit-stdio.sh"',
      'type = "stdio"',
      '',
      '[mcp_servers.implicitHttp]',
      'url = "https://mcp.example.com/implicit-http"',
      'type = "streamable-http"',
      '',
      '[mcp_servers.implicitTypeMismatch]',
      'url = "https://mcp.example.com/implicit-mismatch"',
      'type = "sse"',
      '',
      '[mcp_servers.multilineType]',
      'url = "https://mcp.example.com/multiline-type"',
      'type = """',
      'http"""',
      '',
      '[mcp_servers.multilineLiteralType]',
      'url = "https://mcp.example.com/multiline-literal-type"',
      "type = '''",
      "http'''",
      '',
      '[mcp_servers.multilineContinuationType]',
      'url = "https://mcp.example.com/multiline-continuation"',
      'type = """ht\\',
      '    tp"""',
      '',
      '[mcp_servers.multilineSpacedContinuationType]',
      'url = "https://mcp.example.com/multiline-spaced-continuation"',
      'type = """ht\\   ',
      '    tp"""',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    // After issue #4899, type field is not written to Codex. Codex entries with
    // 'sse' or 'streamable-http' types are now treated as equivalent to 'http' type,
    // since Codex infers the transport method from 'command' vs 'url' fields.
    // Only entries with real differences (different command/args or unparseable type) remain mismatched.
    expect(status.codexMismatched).toEqual(['changed', 'unparsedType']);
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('parses literal url, type, and nested header values (issue #3601)', () => {
    const registry = {
      remote: {
        url: 'https://lab.example.com/mcp',
        type: 'sse',
        headers: { Authorization: 'Bearer test-token' },
      },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.remote]',
      "url = 'https://lab.example.com/mcp'",
      "type = 'sse'",
      '',
      '[mcp_servers.remote.headers]',
      "Authorization = 'Bearer test-token'",
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('rejects malformed literal arrays and does not accept valid prefixes (issue #3601)', () => {
    // Poisoned args: each has a valid first member but is malformed after it.
    // For each poisoned server, the registry args are the valid prefix ['prefix'].
    // A command-only control uses the same malformed Codex args but has no registry args,
    // so it should be NEITHER missing nor mismatched on correct rejection.

    const poisonedCodexArgs: Record<string, string> = {
      poison_trailing_garbage: `['prefix'] garbage`,
      poison_missing_comma: `['prefix' '--stdio']`,
      poison_non_string_member: `['prefix', 1]`,
      poison_unterminated_quote: `['prefix', '--std`,
      poison_triple_literal: `['prefix'''']`,
      poison_embedded_apostrophe: `['pre'fix', '--stdio']`,
      poison_odd_backslash: `["prefix\\", "--stdio"]`,
      poison_nul_byte: `['pre\x00fix', '--stdio']`,
    };

    const registry: Record<string, { command: string; args: string[] }> = {};
    const registryControl: Record<string, { command: string }> = {};
    for (const name of Object.keys(poisonedCodexArgs)) {
      registry[name] = { command: 'python', args: ['prefix'] };
      registryControl[`${name}_control`] = { command: 'python' };
    }

    // Add a valid neighboring server to prove the fixture is not broadly broken.
    registry.valid_neighbor = { command: 'node', args: ['server.js'] };

    const fullRegistry = { ...registry, ...registryControl };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(fullRegistry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: fullRegistry }, null, 2));

    const codexLines: string[] = [];
    for (const [name, argsValue] of Object.entries(poisonedCodexArgs)) {
      codexLines.push(`[mcp_servers.${name}]`, `command = 'python'`, `args = ${argsValue}`, '');
      // Control carries the SAME malformed args so any non-empty parse mismatches it.
      codexLines.push(`[mcp_servers.${name}_control]`, `command = 'python'`, `args = ${argsValue}`, '');
    }
    codexLines.push('[mcp_servers.valid_neighbor]', `command = 'node'`, `args = ['server.js']`, '');

    writeFileSync(getCodexConfigPath(), codexLines.join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    // The valid neighbor should be clean.
    expect(status.codexMissing).not.toContain('valid_neighbor');
    expect(status.codexMismatched).not.toContain('valid_neighbor');

    // Each poisoned server should be mismatched (its registry has args, Codex parsed args failed).
    const expectedMismatched = Object.keys(poisonedCodexArgs).sort();
    for (const name of expectedMismatched) {
      expect(status.codexMismatched).toContain(name);
      expect(status.codexMissing).not.toContain(name);
    }

    // Each command-only control should be clean (no args in registry, no args parsed from Codex).
    for (const name of Object.keys(poisonedCodexArgs)) {
      const controlName = `${name}_control`;
      expect(status.codexMissing).not.toContain(controlName);
      expect(status.codexMismatched).not.toContain(controlName);
    }

    // Exact status-array oracle: no poisoned server or control is missing,
    // and the mismatched list is exactly the sorted poisoned-server names.
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual(expectedMismatched);
  });

  it('rejects arrays missing opening or closing brackets (issue #3601)', () => {
    const registry = {
      no_open: { command: 'python', args: ['prefix'] },
      no_close: { command: 'python', args: ['prefix'] },
    };
    const registryControl = {
      no_open_control: { command: 'python' },
      no_close_control: { command: 'python' },
    };

    const fullRegistry = { ...registry, ...registryControl };
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(fullRegistry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: fullRegistry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.no_open]',
      "command = 'python'",
      "args = 'prefix']",
      '',
      '[mcp_servers.no_open_control]',
      "command = 'python'",
      "args = 'prefix']",
      '',
      '[mcp_servers.no_close]',
      "command = 'python'",
      "args = ['prefix'",
      '',
      '[mcp_servers.no_close_control]',
      "command = 'python'",
      "args = ['prefix'",
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual(['no_close', 'no_open']);
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('reads physical multiline arrays in full and reports a server whose args the registry lacks (issue #3601)', () => {
    const registry = {
      multiline: { command: 'python', args: ['prefix', 'second'] },
    };
    const registryControl = {
      multiline_control: { command: 'python' },
    };

    const fullRegistry = { ...registry, ...registryControl };
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(fullRegistry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: fullRegistry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.multiline]',
      "command = 'python'",
      "args = ['prefix',",
      "  'second']",
      '',
      '[mcp_servers.multiline_control]',
      "command = 'python'",
      "args = ['prefix',",
      "  'second']",
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    // `multiline` has its args read in full, so it matches. `multiline_control` has the same args in Codex but none in the
    // registry, which is a real mismatch; before the args were read, the missing args hid it.
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual(['multiline_control']);
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('accepts TOML v1.0 trailing commas in literal arrays (issue #3601)', () => {
    const registry = {
      trailing: { command: 'python', args: ['first', 'second'] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.trailing]',
      "command = 'python'",
      "args = ['first', 'second',]",
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
    expect(status.claudeMissing).toEqual([]);
    expect(status.claudeMismatched).toEqual([]);
  });

  it('round-trips all TOML-forbidden control characters with proper escapes (issue #4157)', () => {
    // Create a registry with a command that contains all control characters that must be escaped:
    // - \n (U+000A) newline: \n
    // - \r (U+000D) carriage return: \r
    // - \t (U+0009) tab: \t (TOML allows tab in basic strings, but we escape for safety)
    // - \b (U+0008) backspace: \b
    // - \f (U+000C) form feed: \f
    // - \x00 (U+0000) NUL: \u0000
    // - \x1f (U+001F) unit separator (last control char before space): \u001f
    // - \x7f (U+007F) DEL: \u007f
    // - quotes and backslashes
    const testString = 'test\nnewline\rcarriage\ttab\bbackspace\fformfeed\x00null\x1funit\x7fdel"quote\\backslash';
    const registry = {
      'control-test': { command: '/bin/sh', args: [testString] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({});

    // Read the rendered TOML
    const toml = readFileSync(getCodexConfigPath(), 'utf-8');

    // Verify that the TOML block is present
    expect(toml).toContain('[mcp_servers.control-test]');

    // Verify that raw control characters are NOT in the TOML output
    // (except tab, which is allowed but we escape anyway)
    for (let i = 0; i <= 0x1f; i++) {
      if (i !== 0x09 && i !== 0x0a && i !== 0x0d) {
        // Skip the control characters we handle elsewhere
        const char = String.fromCharCode(i);
        expect(toml).not.toContain(char);
      }
    }
    expect(toml).not.toContain(String.fromCharCode(0x7f));

    // Verify that the proper escapes are present
    expect(toml).toContain('\\n'); // newline escape
    expect(toml).toContain('\\r'); // carriage return escape
    expect(toml).toContain('\\t'); // tab escape
    expect(toml).toContain('\\b'); // backspace escape
    expect(toml).toContain('\\f'); // form feed escape
    expect(toml).toContain('\\u0000'); // NUL escape
    expect(toml).toContain('\\u001f'); // unit separator escape
    expect(toml).toContain('\\u007f'); // DEL escape
    expect(toml).toContain('\\"'); // quote escape
    expect(toml).toContain('\\\\'); // backslash escape

    // Verify that the registry is still in sync (no round-trip errors)
    const status = inspectUnifiedMcpRegistrySync();
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('round-trips Windows paths with backslash followed by u (not unicode escape) correctly (issue #4157)', () => {
    // Regression test: C:\users\u0041dir should NOT decode the \u0041 as unicode.
    // In TOML: the original path is C:\users\u0041dir (literal text, not unicode escape).
    // Escaped TOML string: "C:\\\\users\\\\u0041dir" (each \ becomes \\\\, and u0041 stays as u0041).
    // When unescaped, should return to: C:\users\u0041dir
    const windowsPath = 'C:\\users\\u0041dir';
    const registry = {
      'windows-path': { command: windowsPath, args: [] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({});

    const status = inspectUnifiedMcpRegistrySync();
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('round-trips backslash followed by n (not newline escape) correctly (issue #4157)', () => {
    // Regression test: a literal backslash followed by the letter 'n' should NOT be decoded as newline.
    // This can occur in Windows paths or other contexts.
    // Original: "path\\nfile.txt" (backslash-n, not a newline)
    // Escaped TOML: "path\\\\nfile.txt" (the \\ becomes \\\\ for the backslash)
    // When unescaped, should return to: "path\\nfile.txt" (backslash followed by n, not a newline)
    const backslashN = 'path\\nfile.txt';
    const registry = {
      'backslash-n': { command: '/bin/sh', args: [backslashN] },
    };

    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({});

    const toml = readFileSync(getCodexConfigPath(), 'utf-8');
    // The TOML should contain the escaped form: \\n (backslash escape followed by n)
    expect(toml).toContain('\\\\n');

    const status = inspectUnifiedMcpRegistrySync();
    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  describe('surrogate handling in Codex TOML values', () => {
    const makeRegistry = (value: string) => ({
      surrogate_probe: {
        command: 'node',
        args: ['server.js'],
        env: { TOKEN: value },
        managed: true,
      },
    }) as unknown as Parameters<typeof syncCodexConfigToml>[1];

    /**
     * The TOML rule a conforming parser enforces: inside a basic string, every
     * \\uXXXX / \\UXXXXXXXX escape must name a Unicode scalar value, and the text
     * itself must be well-formed. Python's tomllib rejects a whole document that
     * breaks either ("Escaped character is not a Unicode scalar value"), so
     * asserting the rendered output is UTF-8 clean is not enough on its own.
     */
    const expectRenderedTomlIsAcceptable = (content: string) => {
      for (const [, digits] of content.matchAll(/\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g)) {
        const codePoint = parseInt(digits, 16);
        expect(codePoint >= 0xd800 && codePoint <= 0xdfff).toBe(false);
      }
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(content)).toBe(false);
      expect(Buffer.from(content, 'utf-8').toString('utf-8')).toBe(content);
    };

    it('replaces an unpaired high surrogate with U+FFFD', () => {
      // Escaping it as \\ud800 instead would be rejected by a conforming parser,
      // making one bad value break the entire config rather than only itself.
      const { content } = syncCodexConfigToml('model = "gpt-5"\n', makeRegistry('\ud800'));
      expect(content).toContain('TOKEN = "\uFFFD"');
      expect(content).not.toMatch(/\\u[dD][89abAB]/);
      expectRenderedTomlIsAcceptable(content);
    });

    it('replaces an unpaired low surrogate with U+FFFD', () => {
      const { content } = syncCodexConfigToml('model = "gpt-5"\n', makeRegistry('a\udc00b'));
      expect(content).toContain('TOKEN = "a\uFFFDb"');
      expect(content).not.toMatch(/\\u[dD][c-fC-F]/);
      expectRenderedTomlIsAcceptable(content);
    });

    it('leaves a matched surrogate pair as the astral character', () => {
      const { content } = syncCodexConfigToml('model = "gpt-5"\n', makeRegistry('\ud83d\ude00'));
      expect(content).toContain('TOKEN = "\u{1F600}"');
      expectRenderedTomlIsAcceptable(content);
    });

    it('settles after one sync for each of those values', () => {
      for (const value of ['\ud800', 'a\udc00b', '\ud83d\ude00', 'plain']) {
        const first = syncCodexConfigToml('model = "gpt-5"\n', makeRegistry(value));
        const second = syncCodexConfigToml(first.content, makeRegistry(value));
        expect(second.changed).toBe(false);
        expect(second.content).toBe(first.content);
      }
    });

    it('does not write type field for stdio or url entries (issue #4899)', () => {
      // Codex does not recognize the 'type' key and warns about it, so we should
      // not write it to the Codex TOML config. The type field is preserved in
      // Claude's JSON config (.claude.json).
      const registry = {
        stdio_server: {
          command: 'python',
          args: ['server.py'],
          type: 'stdio',
        },
        http_server: {
          url: 'https://example.com/mcp',
          type: 'http',
        },
        sse_server: {
          url: 'https://example.com/sse',
          type: 'sse',
        },
        streamable_http_server: {
          url: 'https://example.com/streamable',
          type: 'streamable-http',
        },
      };

      const { content } = syncCodexConfigToml('model = "gpt-5"\n', registry);

      // Verify that the content has the mcp_servers entries
      expect(content).toContain('[mcp_servers.stdio_server]');
      expect(content).toContain('[mcp_servers.http_server]');
      expect(content).toContain('[mcp_servers.sse_server]');
      expect(content).toContain('[mcp_servers.streamable_http_server]');

      // Verify that command and url fields are present
      expect(content).toContain('command = "python"');
      expect(content).toContain('args = ["server.py"]');
      expect(content).toContain('url = "https://example.com/mcp"');

      // Verify that type field is NOT written to Codex config
      expect(content).not.toContain('type = "stdio"');
      expect(content).not.toContain('type = "http"');
      expect(content).not.toContain('type = "sse"');
      expect(content).not.toContain('type = "streamable-http"');
      expect(content).not.toMatch(/type\s*=/);
    });

    it('treats existing type fields in Codex config as equivalent if they normalize to the same transport', () => {
      // Codex entries with 'sse' or 'streamable-http' types should be treated as
      // equivalent to 'http' type, since they all use HTTP transport.
      const registry = {
        sse_entry: {
          url: 'https://example.com/sse',
          type: 'sse',
        },
      };

      const existingCodexWithType = [
        'model = "gpt-5"',
        '',
        '# BEGIN OMC MANAGED MCP REGISTRY',
        '[mcp_servers.sse_entry]',
        'url = "https://example.com/sse"',
        'type = "sse"',
        '# END OMC MANAGED MCP REGISTRY',
        '',
      ].join('\n');

      // The sync should remove the type field since it's no longer written
      const { content, changed } = syncCodexConfigToml(existingCodexWithType, registry);

      // Since we're not writing the type field, there should be a change
      expect(changed).toBe(true);

      // The new content should not have the type field
      expect(content).not.toContain('type = "sse"');
      expect(content).toContain('[mcp_servers.sse_entry]');
      expect(content).toContain('url = "https://example.com/sse"');
      // Verify no 'type =' line at all
      expect(content).not.toMatch(/type\s*=/);
    });
  });

  it('does not let a marker inside a server argument end the managed Codex block early', () => {
    const registry = {
      alpha: { command: 'node', args: ['# END OMC MANAGED MCP REGISTRY'] },
      beta: { command: 'node', args: ['b.js'] },
    };

    const first = syncCodexConfigToml('', registry);
    const second = syncCodexConfigToml(first.content, registry);

    expect(second.content).toBe(first.content);
    expect(second.changed).toBe(false);
  });

  it('keeps user Codex settings when a comment mentions a managed marker before them', () => {
    const existing = [
      '# note: the marker # BEGIN OMC MANAGED MCP REGISTRY is documented in the README',
      '[profiles.work]',
      'model = "o3"',
      '',
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '[mcp_servers.gitnexus]',
      'command = "gitnexus"',
      '# END OMC MANAGED MCP REGISTRY',
      '',
    ].join('\n');

    const synced = syncCodexConfigToml(existing, {});

    expect(synced.content).toContain('[profiles.work]');
    expect(synced.content).toContain('model = "o3"');
  });

  it('does not rewrite a malformed .claude.json from an empty config', () => {
    const malformed = '{"numStartups":42,"projects":{},}';
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), malformed);

    syncUnifiedMcpRegistryTargets({});

    expect(readFileSync(getClaudeMcpConfigPath(), 'utf-8')).toBe(malformed);
  });

  it('does not delete managed servers when the registry file becomes malformed JSON', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ numStartups: 42, projects: {} }, null, 2));
    syncUnifiedMcpRegistryTargets({});
    const codexBefore = readFileSync(getCodexConfigPath(), 'utf-8');
    const stateBefore = readFileSync(join(omcDir, 'state', 'mcp-registry-state.json'), 'utf-8');

    const malformedRegistry = '{"gitnexus": {"command": "gitnexus",},}';
    writeFileSync(getUnifiedMcpRegistryPath(), malformedRegistry);
    syncUnifiedMcpRegistryTargets({});

    const claudeConfig = JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf-8'));
    expect(claudeConfig.mcpServers.gitnexus).toBeDefined();
    expect(claudeConfig.numStartups).toBe(42);
    expect(readFileSync(getUnifiedMcpRegistryPath(), 'utf-8')).toBe(malformedRegistry);
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toBe(codexBefore);
    expect(readFileSync(join(omcDir, 'state', 'mcp-registry-state.json'), 'utf-8')).toBe(stateBefore);
  });

  it('keeps legacy settings mcpServers when .claude.json is malformed', () => {
    const malformed = '{"numStartups":42,"projects":{},}';
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), malformed);

    const { settings, result } = syncUnifiedMcpRegistryTargets({
      theme: 'dark',
      mcpServers: { foo: { command: 'foo' } },
    });

    expect(settings.mcpServers).toEqual({ foo: { command: 'foo' } });
    expect(result.claudeChanged).toBe(false);
    expect(result.unreadablePaths).toEqual([getClaudeMcpConfigPath()]);
    expect(readFileSync(getClaudeMcpConfigPath(), 'utf-8')).toBe(malformed);
  });

  it('keeps legacy settings mcpServers when the registry is malformed JSON', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), '{"gitnexus": {"command": "gitnexus",},}');

    const { settings, result } = syncUnifiedMcpRegistryTargets({
      theme: 'dark',
      mcpServers: { foo: { command: 'foo' } },
    });

    expect(settings.mcpServers).toEqual({ foo: { command: 'foo' } });
    expect(result.claudeChanged).toBe(false);
    expect(result.codexChanged).toBe(false);
    expect(result.unreadablePaths).toEqual([getUnifiedMcpRegistryPath()]);
    expect(existsSync(getClaudeMcpConfigPath())).toBe(false);
  });

  it('still syncs Codex config when only .claude.json is malformed', () => {
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), '{"numStartups":42,"projects":{},}');

    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(result.codexChanged).toBe(true);
    expect(readFileSync(getCodexConfigPath(), 'utf-8')).toContain('[mcp_servers.gitnexus]');
    expect(result.unreadablePaths).toEqual([getClaudeMcpConfigPath()]);
  });

  it('inspects the legacy ~/.omc registry the same way sync loads it', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    delete process.env.OMC_HOME;
    process.env.HOME = testRoot;
    process.env.XDG_CONFIG_HOME = join(testRoot, '.config');
    process.env.XDG_STATE_HOME = join(testRoot, '.state');

    const legacyRegistryDir = join(testRoot, '.omc');
    mkdirSync(legacyRegistryDir, { recursive: true });
    writeFileSync(join(legacyRegistryDir, 'mcp-registry.json'), JSON.stringify({
      gitnexus: { command: 'gitnexus', args: ['mcp'] },
    }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });
    const status = inspectUnifiedMcpRegistrySync();

    expect(status.registryExists).toBe(true);
    expect(status.serverNames).toEqual(['gitnexus']);
  });

  it('reads Codex [mcp_servers.<name>.env] subtables when inspecting', () => {
    const registry = {
      github: { command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: 'abc' } },
    };
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "pkg"]',
      '',
      '[mcp_servers.github.env]',
      'TOKEN = "abc"',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('keeps Codex headers written before their server table', () => {
    const registry = {
      api: { url: 'https://example.com', headers: { Authorization: 'Bearer x' } },
    };
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.api.headers]',
      'Authorization = "Bearer x"',
      '',
      '[mcp_servers.api]',
      'url = "https://example.com"',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });

  it('keeps every registry server when ~/.claude.json has no mcpServers object', () => {
    const registry = { a: { command: 'node', args: ['a'] }, b: { command: 'node', args: ['b'] } };
    writeRegistry(registry);
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    for (const content of ['', '{}', '[]', '{', JSON.stringify({ numStartups: 1 })]) {
      writeFileSync(getClaudeMcpConfigPath(), content);
      syncUnifiedMcpRegistryTargets({ theme: 'dark' });
      expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf8'))).toEqual(registry);
    }
  });

  it('does not undo a server the caller wrote itself', () => {
    const registry = { a: { command: 'node', args: ['a'] }, b: { command: 'node', args: ['b'] } };
    writeRegistry(registry);
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: { a: registry.a } }, null, 2));
    syncUnifiedMcpRegistryTargets({ theme: 'dark' }, ['b']);

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf8'))).toEqual(registry);
    expect(JSON.parse(readFileSync(getClaudeMcpConfigPath(), 'utf8')).mcpServers).toEqual(registry);
  });

  it('removes no registry server on the first sync when no last sync is saved', () => {
    writeRegistry({ a: { command: 'node', args: ['a'] }, b: { command: 'node', args: ['b'] } });
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: { a: { command: 'node', args: ['a'] } } }, null, 2));

    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(JSON.parse(readFileSync(getUnifiedMcpRegistryPath(), 'utf8'))).toEqual({
      a: { command: 'node', args: ['a'] },
      b: { command: 'node', args: ['b'] },
    });
  });

  it('keeps the registry version when the Claude entry still equals the last sync', () => {
    writeRegistry({ srv: { command: 'node', args: ['a'] } });
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    writeRegistry({ srv: { command: 'node', args: ['b'] } });
    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(claudeServers().srv).toEqual({ command: 'node', args: ['b'] });
    expect(result.claudeConflictNotice).toBeUndefined();
  });

  it('carries a Claude-side edit and removal into the registry when the registry did not change', () => {
    writeRegistry({ srv: { command: 'node', args: ['a'] }, gone: { command: 'node', args: ['g'] } });
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    writeClaudeServers({ srv: { command: 'node', args: ['user'] } });
    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(readJsonObject(getUnifiedMcpRegistryPath())).toEqual({ srv: { command: 'node', args: ['user'] } });
    expect(claudeServers()).toEqual({ srv: { command: 'node', args: ['user'] } });
    expect(result.claudeConflictNotice).toBeUndefined();
  });

  it('keeps the registry version and says so when a server changed on both sides', () => {
    writeRegistry({ srv: { command: 'node', args: ['a'] } });
    syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    writeRegistry({ srv: { command: 'node', args: ['reg'] } });
    writeClaudeServers({ srv: { command: 'node', args: ['user'] } });
    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(claudeServers().srv).toEqual({ command: 'node', args: ['reg'] });
    expect(readJsonObject(getUnifiedMcpRegistryPath())).toEqual({ srv: { command: 'node', args: ['reg'] } });
    expect(result.claudeConflictNotice).toBe('Kept the registry version of srv: each changed on both sides, or its Claude entry is not a valid registry entry.');
  });

  it('keeps the registry version and records the sync when there is no earlier sync to compare with', () => {
    writeRegistry({ srv: { command: 'node', args: ['a'], env: { TOKEN: 'secret-value' } } });
    writeClaudeServers({ srv: { command: 'node', args: ['user'] } });
    const { result } = syncUnifiedMcpRegistryTargets({ theme: 'dark' });

    expect(claudeServers().srv).toEqual({ command: 'node', args: ['a'], env: { TOKEN: 'secret-value' } });
    expect(result.claudeConflictNotice).toBeUndefined();
    const state = readFileSync(join(omcDir, 'state', 'mcp-registry-state.json'), 'utf-8');
    expect(state).toContain('syncedByClaudeConfig');
    expect(state).not.toContain('secret-value');
  });

  it('reads single-quoted Codex env values and inline comments after scalar values', () => {
    const registry = {
      srv: { command: 'node', env: { A: 'foo="bar"', B: 'secret' }, timeout: 15 },
    };
    writeFileSync(getUnifiedMcpRegistryPath(), JSON.stringify(registry, null, 2));
    writeFileSync(getClaudeMcpConfigPath(), JSON.stringify({ mcpServers: registry }, null, 2));
    writeFileSync(getCodexConfigPath(), [
      '[mcp_servers.srv]',
      'command = "node"',
      "env = { A = 'foo=\"bar\"', B = 'secret' }",
      'startup_timeout_sec = 15 # seconds',
      '',
    ].join('\n'));

    const status = inspectUnifiedMcpRegistrySync();

    expect(status.codexMissing).toEqual([]);
    expect(status.codexMismatched).toEqual([]);
  });
});
