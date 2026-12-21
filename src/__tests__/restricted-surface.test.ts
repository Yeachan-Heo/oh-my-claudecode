import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_EMPTY_MCP_CONFIG,
  claudeRestrictArgs,
  codexMcpServers,
  codexRestrictArgs,
  readOnlyRestriction,
  restrictedSurfaceEnabled,
} from '../../scripts/lib/restricted-surface.mjs';

const CODEX_TAIL = [
  '-c', 'web_search="disabled"',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
];
const CLAUDE_ARGS = ['--strict-mcp-config', '--mcp-config', CLAUDE_EMPTY_MCP_CONFIG];

describe('restricted surface switch', () => {
  it('is off for omc ask unless OMC_RESTRICTED_SURFACE is 1', () => {
    expect(restrictedSurfaceEnabled({})).toBe(false);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '1' })).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '0' })).toBe(false);
  });

  it('takes the caller default for any value other than 0 or 1', () => {
    expect(restrictedSurfaceEnabled({}, true)).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '' }, true)).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: 'yes' }, true)).toBe(true);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '0' }, true)).toBe(false);
    expect(restrictedSurfaceEnabled({ OMC_RESTRICTED_SURFACE: '1' }, false)).toBe(true);
  });
});

describe('restricted surface arguments', () => {
  let root: string;
  let codexHome: string;
  let cwd: string;
  let env: Record<string, string>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'restricted-surface-'));
    codexHome = join(root, 'codex-home');
    cwd = join(root, 'repo');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    env = { CODEX_HOME: codexHome, OMC_RESTRICTED_SURFACE: '1' };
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

    expect(codexRestrictArgs({ env, cwd })).toEqual({
      args: ['-c', 'mcp_servers.github.enabled=false', '-c', 'mcp_servers.omc.enabled=false', ...CODEX_TAIL],
      skipped: [],
    });
  });

  it('switches off the Codex home servers only, once each and sorted; a project server stays on and is noted', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.omc]\ncommand = "o"\n[mcp_servers.linear]\ncommand = "a"\n');
    mkdirSync(join(cwd, '.codex'), { recursive: true });
    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.github]\ncommand = "b"\n[mcp_servers.linear]\ncommand = "c"\n');

    expect(codexMcpServers({ env, cwd })).toEqual({
      names: ['linear', 'omc'],
      skipped: ['project codex config: server "github" stays on (only the Codex home config is switched off)'],
    });
    expect(codexRestrictArgs({ env, cwd }).args).not.toContain('mcp_servers.github.enabled=false');
  });

  it('reads a quoted server name and reports a name outside the simple form as skipped', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers."svc-1"]\ncommand = "a"\n[mcp_servers."a.b"]\ncommand = "b"\n');

    expect(codexRestrictArgs({ env, cwd })).toEqual({
      args: ['-c', 'mcp_servers.svc-1.enabled=false', ...CODEX_TAIL],
      skipped: ['codex home config: server "a.b" is not switched off (name outside letters, digits, _ and -)'],
    });
  });

  it('reports a server header that cannot be parsed, by line number', () => {
    writeFileSync(join(codexHome, 'config.toml'), 'model = "x"\n[mcp_servers.broken\n');

    expect(codexRestrictArgs({ env, cwd })).toEqual({
      args: CODEX_TAIL,
      skipped: ['codex home config: line 2 is an mcp_servers header that cannot be parsed'],
    });
  });

  it('gives only the three trailing pairs for an empty config or a missing one', () => {
    writeFileSync(join(codexHome, 'config.toml'), '');
    expect(codexRestrictArgs({ env, cwd })).toEqual({ args: CODEX_TAIL, skipped: [] });

    expect(codexRestrictArgs({ env: { ...env, CODEX_HOME: join(root, 'absent') }, cwd })).toEqual({
      args: CODEX_TAIL,
      skipped: [],
    });
  });

  it('skips an unreadable Codex config with its error code and notes the project server that stays on', () => {
    mkdirSync(join(codexHome, 'config.toml'));
    mkdirSync(join(cwd, '.codex'), { recursive: true });
    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.linear]\ncommand = "b"\n');

    expect(codexRestrictArgs({ env: { CODEX_HOME: codexHome }, cwd })).toEqual({
      args: CODEX_TAIL,
      skipped: [
        'codex home config unreadable (EISDIR)',
        'project codex config: server "linear" stays on (only the Codex home config is switched off)',
      ],
    });
  });

  it('fails on an unreadable Codex config only when OMC_RESTRICTED_SURFACE is set to 1 explicitly', () => {
    mkdirSync(join(codexHome, 'config.toml'));

    expect(() => codexRestrictArgs({ env, cwd })).toThrow(
      /^codex home config unreadable \(EISDIR\): OMC_RESTRICTED_SURFACE=1 needs it readable$/,
    );
    expect(readOnlyRestriction('codex', { env: { CODEX_HOME: codexHome }, cwd, defaultOn: true })).toEqual({
      args: CODEX_TAIL,
      skipped: ['codex home config unreadable (EISDIR)'],
    });
  });

  it('gives the Claude arguments that drop every MCP server, or the given configuration file', () => {
    expect(claudeRestrictArgs()).toEqual(CLAUDE_ARGS);
    expect(claudeRestrictArgs('"/tmp/mcp.json"')).toEqual(['--strict-mcp-config', '--mcp-config', '"/tmp/mcp.json"']);
  });

  it('gives no arguments for a provider without a restricted surface', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "a"\n');

    expect(readOnlyRestriction('gemini', { env, cwd })).toEqual({ args: [], skipped: [] });
    expect(readOnlyRestriction('grok', { env, cwd })).toEqual({ args: [], skipped: [] });
  });

  it('gives no arguments when the switch is off, also for team workers', () => {
    expect(readOnlyRestriction('codex', { env: { ...env, OMC_RESTRICTED_SURFACE: '0' }, cwd, defaultOn: true })).toEqual({
      args: [],
      skipped: [],
    });
    expect(readOnlyRestriction('claude', { env: { OMC_RESTRICTED_SURFACE: '0' }, defaultOn: true })).toEqual({
      args: [],
      skipped: [],
    });
  });

  it('gives no arguments for omc ask when the switch is unset', () => {
    const unset = { CODEX_HOME: codexHome };
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "a"\n');

    expect(readOnlyRestriction('claude', { env: unset, cwd })).toEqual({ args: [], skipped: [] });
    expect(readOnlyRestriction('codex', { env: unset, cwd })).toEqual({ args: [], skipped: [] });
  });

  it('gives the team-worker arguments when the caller default is on and the switch is unset', () => {
    writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "a"\n');

    expect(readOnlyRestriction('codex', { env: { CODEX_HOME: codexHome }, cwd, defaultOn: true })).toEqual({
      args: ['-c', 'mcp_servers.github.enabled=false', ...CODEX_TAIL],
      skipped: [],
    });
    expect(readOnlyRestriction('claude', { env: {}, defaultOn: true })).toEqual({ args: CLAUDE_ARGS, skipped: [] });
  });
});

describe('Claude MCP configuration file under a shell spawn', () => {
  let dir: string;
  let childScript: string;

  beforeEach(() => {
    // A space in the path is the case a Windows profile directory produces.
    dir = mkdtempSync(join(tmpdir(), 'restricted surface shell '));
    childScript = join(dir, 'print-argv.mjs');
    writeFileSync(childScript, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('passes a quoted configuration file path through a shell intact, and the file holds no servers', () => {
    const file = join(dir, 'mcp-config.json');
    writeFileSync(file, CLAUDE_EMPTY_MCP_CONFIG, 'utf8');

    const result = spawnSync(
      `"${process.execPath}" "${childScript}" ${claudeRestrictArgs(`"${file}"`).join(' ')}`,
      { shell: true, encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    const received = JSON.parse(result.stdout) as string[];
    expect(received).toEqual(['--strict-mcp-config', '--mcp-config', file]);
    expect(JSON.parse(readFileSync(received[2], 'utf8'))).toEqual({ mcpServers: {} });
  });
});
