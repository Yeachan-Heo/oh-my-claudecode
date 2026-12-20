import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { parseCodexMcpRegistryEntries } from '../../../installer/mcp-registry.js';
import { buildMigrationPlan, publicMigrationPlan } from '../plan.js';

describe('config migration plan: MCP servers', () => {
  let testRoot: string;
  let codexDir: string;
  let projectDir: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-plan-'));
    codexDir = join(testRoot, '.codex');
    projectDir = join(testRoot, 'project');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env.HOME = testRoot;
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.OMC_HOME = join(testRoot, '.omc');
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, '.omc', 'mcp-registry.json');
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('plans add and conflict for Codex servers without writing any file', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.alpha]',
      'command = "alpha-bin"',
      '',
      '[mcp_servers.beta]',
      'command = "beta-bin"',
      '',
    ].join('\n'));
    const mcpPath = join(projectDir, '.mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { beta: { command: 'other-bin' } } }));
    const mcpBefore = readFileSync(mcpPath, 'utf-8');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const mcpItems = plan.items.filter(item => item.kind === 'mcp');
    expect(mcpItems.map(item => [item.name, item.action])).toEqual([
      ['alpha', 'add'],
      ['beta', 'conflict'],
    ]);
    expect(mcpItems[1].reason).toMatch(/differs/);
    expect(readFileSync(mcpPath, 'utf-8')).toBe(mcpBefore);
    expect(existsSync(join(projectDir, '.omc'))).toBe(false);
  });

  it('skips the OMC managed block and reads a server env subtable masked in the preview', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '# BEGIN OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.managed]',
      'command = "managed-bin"',
      '',
      '# END OMC MANAGED MCP REGISTRY',
      '',
      '[mcp_servers.own]',
      'command = "own-bin"',
      'args = ["--flag"]',
      '',
      '[mcp_servers.own.env]',
      'API_TOKEN = "secret-value-123"',
      'REGION = "eu-west"',
      '',
    ].join('\n'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const mcpItems = plan.items.filter(item => item.kind === 'mcp');
    expect(mcpItems.map(item => [item.name, item.action])).toEqual([['own', 'add']]);
    const shown = publicMigrationPlan(plan);
    expect(shown.items[0].entry).toEqual({
      command: 'own-bin',
      args: ['--flag'],
      env: { API_TOKEN: '***', REGION: '***' },
    });
    expect(JSON.stringify(shown)).not.toContain('secret-value-123');
    expect(JSON.stringify(shown)).not.toContain('eu-west');
  });

  it('marks a server whose env subtable cannot be read as a conflict with a reason', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.odd]',
      'command = "odd-bin"',
      '',
      '[mcp_servers.odd.env]',
      'TOKEN = 42',
      '',
    ].join('\n'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const item = plan.items.find(entry => entry.name === 'odd');
    expect(item?.action).toBe('conflict');
    expect(item?.reason).toMatch(/env table could not be read/);
  });

  it('reads env subtables in the parser and reports unreadable ones', () => {
    const parsed = parseCodexMcpRegistryEntries([
      '[mcp_servers.one]',
      'command = "one-bin"',
      '[mcp_servers.one.env]',
      'KEY = "value"',
      '[mcp_servers.two]',
      'command = "two-bin"',
      '[mcp_servers.two.env]',
      'KEY = 1',
      '',
    ].join('\n'));

    expect(parsed.entries.one).toEqual({ command: 'one-bin', env: { KEY: 'value' } });
    expect(parsed.entries.two).toEqual({ command: 'two-bin' });
    expect([...parsed.unreadableEnv]).toEqual(['two']);
  });

  it('plans a Cursor project config and reports a missing Codex config as source-missing', () => {
    mkdirSync(join(projectDir, '.cursor'), { recursive: true });
    writeFileSync(join(projectDir, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { cursorSrv: { url: 'https://example.test/mcp', headers: { Authorization: 'Bearer abc' } } },
    }));

    const plan = buildMigrationPlan({ from: 'cursor', scope: 'project', projectRoot: projectDir });
    expect(plan.items.filter(item => item.kind === 'mcp').map(item => [item.kind, item.name ?? null, item.action])).toEqual([
      ['mcp', 'cursorSrv', 'add'],
    ]);

    const codexPlan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    expect(codexPlan.items.filter(item => item.kind === 'mcp')).toEqual([
      expect.objectContaining({ kind: 'mcp', action: 'source-missing' }),
    ]);
  });

  it('plans user scope against the registry and notes the managed-block side effect for Cursor servers', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.alpha]',
      'command = "alpha-bin"',
      '',
    ].join('\n'));
    mkdirSync(join(projectDir, '.cursor'), { recursive: true });
    writeFileSync(join(projectDir, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { cursorOnly: { command: 'cursor-bin' } },
    }));
    mkdirSync(join(testRoot, '.omc'), { recursive: true });
    writeFileSync(join(testRoot, '.omc', 'mcp-registry.json'), JSON.stringify({
      alpha: { command: 'other-alpha' },
    }));

    const plan = buildMigrationPlan({ from: 'cursor', scope: 'user', projectRoot: projectDir });

    expect(plan.items.filter(item => item.kind === 'mcp').map(item => [item.name, item.action])).toEqual([
      ['cursorOnly', 'add'],
    ]);
    expect(plan.sideEffects).toEqual([
      'Codex config.toml managed block will also list: cursorOnly',
    ]);

    const codexPlan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    expect(codexPlan.items.filter(item => item.kind === 'mcp').map(item => [item.name, item.action])).toEqual([
      ['alpha', 'conflict'],
    ]);
    expect(codexPlan.sideEffects).toEqual([]);
  });

  it('warns that a project import writes env values into .mcp.json, for adds and for overwrite conflicts alike', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.fresh]',
      'command = "fresh-bin"',
      '[mcp_servers.fresh.env]',
      'FRESH_TOKEN = "f1"',
      '',
      '[mcp_servers.beta]',
      'command = "beta-bin"',
      '[mcp_servers.beta.env]',
      'BETA_TOKEN = "b1"',
      '',
    ].join('\n'));
    writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { beta: { command: 'other-bin' } } }));
    const mcpFile = join(projectDir, '.mcp.json');

    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.sideEffects).toEqual([
      `plaintext env or header values of fresh will be written to ${mcpFile} (usually committed)`,
      `with --overwrite, plaintext env or header values of beta will also be written to ${mcpFile} (usually committed)`,
    ]);
  });

  it('plans a Cursor server with a key the registry does not carry, or a ${env:} reference, as a conflict', () => {
    mkdirSync(join(projectDir, '.cursor'), { recursive: true });
    writeFileSync(join(projectDir, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        disabledOne: { command: 'node', disabled: true },
        refOne: { command: 'node', args: ['$' + '{env:TOKEN}'] },
        clean: { command: 'node' },
      },
    }));

    const plan = buildMigrationPlan({ from: 'cursor', scope: 'project', projectRoot: projectDir });
    const byName = new Map(plan.items.filter(item => item.kind === 'mcp').map(item => [item.name, item]));

    expect(byName.get('disabledOne')).toMatchObject({ action: 'conflict' });
    expect(byName.get('disabledOne')?.reason).toMatch(/disabled/);
    expect(byName.get('refOne')).toMatchObject({ action: 'conflict' });
    expect(byName.get('refOne')?.reason).toMatch(/environment-variable reference/);
    expect(byName.get('clean')).toMatchObject({ action: 'add' });
  });
});
