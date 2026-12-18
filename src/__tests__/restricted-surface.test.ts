import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeRestrictArgs,
  codexRestrictArgs,
  readOnlyRestrictArgs,
  restrictedSurfaceEnabled,
} from '../../scripts/lib/restricted-surface.mjs';

const CODEX_TAIL = [
  '-c', 'web_search="disabled"',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
];

describe('restricted surface switch', () => {
  it('is on unless OMC_RESTRICTED_SURFACE is 0', () => {
    expect(restrictedSurfaceEnabled({})).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '1' })).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '0' })).toBe(false);
  });
});

describe('restricted surface arguments', () => {
  let root: string;
  let codexHome: string;
  let cwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'restricted-surface-'));
    codexHome = join(root, 'codex-home');
    cwd = join(root, 'repo');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('switches off each MCP server of the Codex config, then web search and the native subagents', () => {
    writeFileSync(join(codexHome, 'config.toml'), [
      'model = "gpt-5"',
      '[mcp_servers.github]',
      'command = "npx"',
      '[mcp_servers.github.env]',
      'TOKEN = "value"',
      '[mcp_servers.omc]',
      'command = "omc"',
      '',
    ].join('\n'));

    expect(codexRestrictArgs({ codexHome, cwd })).toEqual([
      '-c', 'mcp_servers.github.enabled=false',
      '-c', 'mcp_servers.omc.enabled=false',
      ...CODEX_TAIL,
    ]);
  });

  it('adds the servers of the project config once each, sorted', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.linear]\ncommand = "a"\n');
    mkdirSync(join(cwd, '.codex'), { recursive: true });
    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "b"\n[mcp_servers.linear]\ncommand = "c"\n');

    expect(codexRestrictArgs({ codexHome, cwd })).toEqual([
      '-c', 'mcp_servers.github.enabled=false',
      '-c', 'mcp_servers.linear.enabled=false',
      ...CODEX_TAIL,
    ]);
  });

  it('reads a quoted server name and skips a name outside the Codex key form', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers."svc-1"]\ncommand = "a"\n[mcp_servers."a.b"]\ncommand = "b"\n');

    expect(codexRestrictArgs({ codexHome, cwd })).toEqual([
      '-c', 'mcp_servers.svc-1.enabled=false',
      ...CODEX_TAIL,
    ]);
  });

  it('gives only the three trailing pairs for an empty config or a missing one', () => {
    writeFileSync(join(codexHome, 'config.toml'), '');
    expect(codexRestrictArgs({ codexHome, cwd })).toEqual(CODEX_TAIL);

    expect(codexRestrictArgs({ codexHome: join(root, 'absent'), cwd })).toEqual(CODEX_TAIL);
  });

  it('gives the Claude arguments that drop every MCP server', () => {
    expect(claudeRestrictArgs()).toEqual(['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']);
  });

  it('builds the read-only arguments per provider and nothing for the others', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "a"\n');
    const env = { CODEX_HOME: codexHome };

    expect(readOnlyRestrictArgs('codex', { env, cwd })).toEqual([
      '-c', 'mcp_servers.github.enabled=false',
      ...CODEX_TAIL,
    ]);
    expect(readOnlyRestrictArgs('claude', { env, cwd })).toEqual(claudeRestrictArgs());
    expect(readOnlyRestrictArgs('gemini', { env, cwd })).toEqual([]);
    expect(readOnlyRestrictArgs('grok', { env, cwd })).toEqual([]);
  });

  it('gives no read-only arguments when OMC_RESTRICTED_SURFACE is 0', () => {
    const env = { CODEX_HOME: codexHome, OMC_RESTRICTED_SURFACE: '0' };

    expect(readOnlyRestrictArgs('codex', { env, cwd })).toEqual([]);
    expect(readOnlyRestrictArgs('claude', { env, cwd })).toEqual([]);
  });
});
