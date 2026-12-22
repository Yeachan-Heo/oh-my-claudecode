import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGuiInstall } from '../gui.js';

const DRIVER_ENTRY = {
  command: 'qwen-cua-driver',
  args: ['mcp'],
  env: { CUA_DRIVER_PERMISSION_MODE: 'standard' },
};

/** The driver as the Codex config holds it, with the permission mode given. */
function codexDriverBlock(mode: string): string {
  return [
    '[mcp_servers.qwen-cua-driver]',
    'command = "qwen-cua-driver"',
    'args = ["mcp"]',
    '',
    '[mcp_servers.qwen-cua-driver.env]',
    `CUA_DRIVER_PERMISSION_MODE = "${mode}"`,
    '',
  ].join('\n');
}

describe('omc gui install', () => {
  let root: string;
  let registryPath: string;
  let claudeConfigPath: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  function readJson(path: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-gui-install-'));
    registryPath = join(root, 'mcp-registry.json');
    claudeConfigPath = join(root, '.claude.json');

    vi.stubEnv('OMC_COMPUTER', undefined);
    vi.stubEnv('OMC_MCP_REGISTRY_PATH', registryPath);
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', claudeConfigPath);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, '.claude'));
    vi.stubEnv('CODEX_HOME', join(root, '.codex'));
    vi.stubEnv('OMC_HOME', join(root, '.omc'));

    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses without OMC_COMPUTER=1, names the switch, and writes nothing', () => {
    const code = runGuiInstall();

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('OMC_COMPUTER=1'));
    expect(existsSync(registryPath)).toBe(false);
    expect(existsSync(claudeConfigPath)).toBe(false);
  });

  it.each(['0', 'true', ''])('refuses when OMC_COMPUTER is %j, only the value 1 enables it', (value) => {
    vi.stubEnv('OMC_COMPUTER', value);

    expect(runGuiInstall()).toBe(1);
    expect(existsSync(registryPath)).toBe(false);
  });

  it('adds the driver to the OMC registry with the standard permission mode and syncs Claude', () => {
    vi.stubEnv('OMC_COMPUTER', '1');

    const code = runGuiInstall();

    expect(code).toBe(0);
    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': DRIVER_ENTRY });
    expect(readJson(claudeConfigPath)).toEqual({ mcpServers: { 'qwen-cua-driver': DRIVER_ENTRY } });
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('qwen-cua-driver'));
  });

  it('exits 1 and names the unreadable config instead of claiming the sync succeeded', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    writeFileSync(claudeConfigPath, 'not json');

    expect(runGuiInstall()).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(claudeConfigPath));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('synced Claude and Codex'));
    expect(readFileSync(claudeConfigPath, 'utf8')).toBe('not json');
  });

  it('exits 1 and names the manual Codex table that keeps the driver out of Codex, the registry and Claude are still written', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    const codexConfigPath = join(root, '.codex', 'config.toml');
    // The manual table equals the driver entry, so it is not a conflict: the sync keeps it and writes no Codex entry.
    const manualTable = codexDriverBlock('standard');
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(codexConfigPath, manualTable);

    expect(runGuiInstall()).toBe(1);
    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': DRIVER_ENTRY });
    expect(readJson(claudeConfigPath)).toEqual({ mcpServers: { 'qwen-cua-driver': DRIVER_ENTRY } });
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(manualTable);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`${codexConfigPath}: manual [mcp_servers.qwen-cua-driver] table kept, no entry written`));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('synced Claude and Codex'));
  });

  it('leaves one entry when run twice', () => {
    vi.stubEnv('OMC_COMPUTER', '1');

    expect(runGuiInstall()).toBe(0);
    expect(runGuiInstall()).toBe(0);

    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': DRIVER_ENTRY });
  });

  it('keeps a different entry already under the driver name, changes nothing and refuses', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    const custom = { command: '/opt/cua/qwen-cua-driver', args: ['mcp'], env: { CUA_DRIVER_PERMISSION_MODE: 'strict' } };
    writeFileSync(registryPath, JSON.stringify({ 'qwen-cua-driver': custom }));

    const code = runGuiInstall();

    expect(code).toBe(1);
    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': custom });
    expect(existsSync(claudeConfigPath)).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('already has a different entry'));
  });

  it('accepts an identical entry already under the driver name', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    writeFileSync(registryPath, JSON.stringify({ 'qwen-cua-driver': DRIVER_ENTRY }));

    expect(runGuiInstall()).toBe(0);
    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': DRIVER_ENTRY });
  });

  it('refuses when the Claude config holds a different entry under the driver name, and writes nothing', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    const custom = { command: '/opt/cua/qwen-cua-driver', args: ['mcp'] };
    writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: { 'qwen-cua-driver': custom } }));

    const code = runGuiInstall();

    expect(code).toBe(1);
    expect(existsSync(registryPath)).toBe(false);
    expect(readJson(claudeConfigPath)).toEqual({ mcpServers: { 'qwen-cua-driver': custom } });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('different entry in the Claude MCP config'));
  });

  it('accepts the driver in the Claude config when it carries "type": "stdio" next to its command', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    writeFileSync(registryPath, JSON.stringify({ 'qwen-cua-driver': DRIVER_ENTRY }));
    writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: { 'qwen-cua-driver': { type: 'stdio', ...DRIVER_ENTRY } } }));

    expect(runGuiInstall()).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('refuses a Claude config entry with "type": "stdio" when its command differs, and writes nothing', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    const custom = { type: 'stdio', command: '/opt/cua/qwen-cua-driver', args: ['mcp'] };
    writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: { 'qwen-cua-driver': custom } }));

    const code = runGuiInstall();

    expect(code).toBe(1);
    expect(existsSync(registryPath)).toBe(false);
    expect(readJson(claudeConfigPath)).toEqual({ mcpServers: { 'qwen-cua-driver': custom } });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('different entry in the Claude MCP config'));
  });

  it('refuses when the Codex config holds a different entry under the driver name, and writes nothing', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    mkdirSync(join(root, '.codex'), { recursive: true });
    const codexConfigPath = join(root, '.codex', 'config.toml');
    writeFileSync(codexConfigPath, codexDriverBlock('strict'));

    const code = runGuiInstall();

    expect(code).toBe(1);
    expect(existsSync(registryPath)).toBe(false);
    expect(existsSync(claudeConfigPath)).toBe(false);
    expect(readFileSync(codexConfigPath, 'utf8')).toBe(codexDriverBlock('strict'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('different entry in the Codex MCP config'));
  });

  it('accepts an identical entry under the driver name in the Codex config', () => {
    vi.stubEnv('OMC_COMPUTER', '1');
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(join(root, '.codex', 'config.toml'), codexDriverBlock('standard'));

    expect(runGuiInstall()).toBe(0);
    expect(readJson(registryPath)).toEqual({ 'qwen-cua-driver': DRIVER_ENTRY });
  });

  it('is registered in the omc command tree with only the install subcommand', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../../index.js');

    const gui = buildProgram().commands.find((command) => command.name() === 'gui');

    expect(gui?.commands.map((command) => command.name())).toEqual(['install']);
  });
});
