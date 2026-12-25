/**
 * Evidence collection for `omc policy`: settings files and MCP server definitions, each with the `ocPath` that names it.
 * Every test uses its own temporary directories; nothing under the real home or the managed system directory is read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectEvidence, effectiveSetting, ocPathOf, PolicyEvidenceError } from '../evidence.js';

let root = '';
let cwd = '';
let configDir = '';
let managed = '';
let claudeJson = '';

function write(file: string, content: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

function collect() {
  return collectEvidence({ cwd, claudeConfigDir: configDir, managedRoot: managed, claudeJsonPath: claudeJson });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'policy-evidence-'));
  cwd = join(root, 'repo');
  configDir = join(root, 'claude');
  managed = join(root, 'managed');
  claudeJson = join(root, '.claude.json');
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('policy evidence, settings', () => {
  it('names a local permission mode by its local source', () => {
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'bypassPermissions' } });
    const effective = effectiveSetting(collect(), ['permissions', 'defaultMode']);
    expect(effective?.value).toBe('bypassPermissions');
    expect(ocPathOf(effective!.source, ['permissions', 'defaultMode'])).toBe('settings.local:permissions.defaultMode');
  });

  it('lets the local file override the project file, and the project file the user file', () => {
    write(join(configDir, 'settings.json'), { permissions: { defaultMode: 'plan' } });
    write(join(cwd, '.claude', 'settings.json'), { permissions: { defaultMode: 'acceptEdits' } });
    expect(effectiveSetting(collect(), ['permissions', 'defaultMode'])?.source.label).toBe('settings.project');
    write(join(cwd, '.claude', 'settings.local.json'), { permissions: { defaultMode: 'default' } });
    expect(effectiveSetting(collect(), ['permissions', 'defaultMode'])?.source.label).toBe('settings.local');
  });

  it('reads managed settings, with the later drop-in file taking precedence', () => {
    write(join(managed, 'managed-settings.json'), { permissions: { defaultMode: 'plan' } });
    write(join(managed, 'managed-settings.d', 'a.json'), { permissions: { defaultMode: 'plan' } });
    write(join(managed, 'managed-settings.d', 'b.json'), { permissions: { defaultMode: 'acceptEdits' } });
    const effective = effectiveSetting(collect(), ['permissions', 'defaultMode']);
    expect(effective?.value).toBe('acceptEdits');
    expect(effective?.source.label).toBe('settings.managed');
  });

  it('gives no source for a missing file', () => {
    const evidence = collect();
    expect(evidence.settings).toEqual([]);
    expect(evidence.mcpServers).toEqual([]);
  });

  it('refuses a settings file that is not valid JSON and names it', () => {
    write(join(cwd, '.claude', 'settings.json'), '{ "permissions": ');
    expect(() => collect()).toThrow(PolicyEvidenceError);
    expect(() => collect()).toThrow('settings.json');
  });
});

describe('policy evidence, the .claude.json of a config dir', () => {
  it('reads the file from CLAUDE_CONFIG_DIR when that dir is not the default one', () => {
    write(join(configDir, '.claude.json'), { mcpServers: { profile: { command: 'profile-server' } } });
    const evidence = collectEvidence({ cwd, claudeConfigDir: configDir, managedRoot: managed });
    expect(evidence.mcpServers.find((entry) => entry.name === 'profile')?.ocPath).toBe('claude-json.user:mcpServers.profile');
  });
});

describe('policy evidence, MCP servers', () => {
  it('reads a project server from .mcp.json with its ocPath', () => {
    write(join(cwd, '.mcp.json'), { mcpServers: { untrusted: { command: 'run-untrusted' } } });
    const server = collect().mcpServers.find((entry) => entry.name === 'untrusted');
    expect(server?.ocPath).toBe('mcp-json:mcpServers.untrusted');
    expect(server?.config).toEqual({ command: 'run-untrusted' });
  });

  it('reads a server under the project key of ~/.claude.json as the local scope', () => {
    write(claudeJson, { projects: { [cwd]: { mcpServers: { docs: { type: 'stdio', command: 'docs' } } } } });
    const server = collect().mcpServers.find((entry) => entry.name === 'docs');
    expect(server?.ocPath).toBe('claude-json.local:mcpServers.docs');
  });

  it('reads a server under a project key that spells the same path with backslashes', () => {
    write(claudeJson, { projects: { [cwd.replace(/\//g, '\\')]: { mcpServers: { docs: { type: 'stdio', command: 'docs' } } } } });
    expect(collect().mcpServers.find((entry) => entry.name === 'docs')?.ocPath).toBe('claude-json.local:mcpServers.docs');
  });

  it('reads a top-level server of ~/.claude.json as the user scope', () => {
    write(claudeJson, { mcpServers: { global: { type: 'http', url: 'https://example.invalid/mcp' } } });
    const server = collect().mcpServers.find((entry) => entry.name === 'global');
    expect(server?.ocPath).toBe('claude-json.user:mcpServers.global');
    expect(server?.config.url).toBe('https://example.invalid/mcp');
  });

  it('reads managed-mcp.json from the managed directory', () => {
    write(join(managed, 'managed-mcp.json'), { mcpServers: { corp: { command: 'corp' } } });
    expect(collect().mcpServers.find((entry) => entry.name === 'corp')?.ocPath).toBe('managed-mcp:mcpServers.corp');
  });
});
