import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getClaudeMcpConfigPath, replaceClaudeMcpEntry } from '../mcp-registry.js';

// The config lives in a temporary home; HOME and USERPROFILE point there so nothing reaches the real ~/.claude.
const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_MCP_CONFIG_PATH'] as const;
const PAST = new Date('2020-01-01T00:00:00Z');

const linearEntry = { command: 'npx', args: ['-y', 'linear-mcp'], env: { LINEAR_TOKEN: 'token-a' } };
const otherEntry = { command: 'other', args: ['serve'] };
const settings = { theme: 'dark', numStartups: 4, projects: { '/work/app': { allowedTools: [] } } };
const bridgeEntry = { command: 'omc-mcp-shared', args: ['connect', 'linear'], timeout: 30 };

describe('replaceClaudeMcpEntry', () => {
  let root: string;
  let configPath: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-replace-claude-')));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.CLAUDE_CONFIG_DIR;
    configPath = join(root, '.claude.json');
    process.env.CLAUDE_MCP_CONFIG_PATH = configPath;
    expect(getClaudeMcpConfigPath()).toBe(configPath);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  // A fixed old mtime makes a write visible even when the bytes come out the same.
  function writeConfig(content: string): void {
    writeFileSync(configPath, content);
    utimesSync(configPath, PAST, PAST);
  }

  function writeJsonConfig(config: unknown): void {
    writeConfig(JSON.stringify(config, null, 2));
  }

  function readConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
  }

  function expectNoWrite(): void {
    expect(statSync(configPath).mtimeMs).toBe(PAST.getTime());
  }

  it('replaces the entry and keeps the other servers and settings', () => {
    writeJsonConfig({ ...settings, mcpServers: { linear: linearEntry, other: otherEntry } });

    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('written');

    expect(readConfig()).toEqual({ ...settings, mcpServers: { linear: bridgeEntry, other: otherEntry } });
  });

  it('compares the entry deeply, so key order is not a difference', () => {
    writeJsonConfig({ mcpServers: { linear: linearEntry } });
    const reordered = { env: { LINEAR_TOKEN: 'token-a' }, args: ['-y', 'linear-mcp'], command: 'npx' };

    expect(replaceClaudeMcpEntry('linear', reordered, bridgeEntry)).toBe('written');
    expect(readConfig()).toEqual({ mcpServers: { linear: bridgeEntry } });
  });

  it('throws and writes nothing when the config has another hard link, so the replace does not split it', () => {
    writeJsonConfig({ ...settings, mcpServers: { linear: linearEntry, other: otherEntry } });
    const otherLink = join(root, 'other-link.json');
    linkSync(configPath, otherLink);
    const before = readFileSync(configPath, 'utf-8');

    expect(() => replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toThrow(/hard links/);

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
    expect(readFileSync(otherLink, 'utf-8')).toBe(before);
    expectNoWrite();
  });

  it('returns changed without writing when the entry changed since it was read', () => {
    const changedEntry = { ...linearEntry, env: { LINEAR_TOKEN: 'token-b' } };
    writeJsonConfig({ ...settings, mcpServers: { linear: changedEntry, other: otherEntry } });
    const before = readFileSync(configPath, 'utf-8');

    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('changed');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
    expectNoWrite();
  });

  it('returns changed without writing when the entry is gone', () => {
    writeJsonConfig({ ...settings, mcpServers: { other: otherEntry } });
    const before = readFileSync(configPath, 'utf-8');

    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('changed');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
    expectNoWrite();
  });

  it('returns changed without writing when the config has no servers object', () => {
    writeJsonConfig(settings);
    const before = readFileSync(configPath, 'utf-8');

    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('changed');

    expect(readFileSync(configPath, 'utf-8')).toBe(before);
    expectNoWrite();
  });

  it('returns changed and creates nothing when the config file does not exist', () => {
    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('changed');

    expect(existsSync(configPath)).toBe(false);
  });

  it('returns changed for an empty config file and leaves it empty', () => {
    writeConfig('  \n');

    expect(replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toBe('changed');

    expect(readFileSync(configPath, 'utf-8')).toBe('  \n');
    expectNoWrite();
  });

  it('throws and writes nothing when the config is not valid JSON', () => {
    const corrupt = '{"mcpServers": {"linear": ';
    writeConfig(corrupt);

    expect(() => replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toThrow(/not valid JSON.*Nothing was written/);

    expect(readFileSync(configPath, 'utf-8')).toBe(corrupt);
    expectNoWrite();
  });

  it('throws and writes nothing when the config is not a JSON object', () => {
    writeConfig('[]');

    expect(() => replaceClaudeMcpEntry('linear', linearEntry, bridgeEntry)).toThrow(/must hold a JSON object/);

    expect(readFileSync(configPath, 'utf-8')).toBe('[]');
    expectNoWrite();
  });
});
