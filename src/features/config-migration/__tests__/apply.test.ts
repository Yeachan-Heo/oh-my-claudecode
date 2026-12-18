import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { resolveOmcPath } from '../../../lib/worktree-paths.js';
import { readUnifiedMcpRegistry } from '../../../installer/mcp-registry.js';
import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';

const SECRET = 'gamma-secret-999';

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

describe('config migration apply and rollback', () => {
  let testRoot: string;
  let codexDir: string;
  let projectDir: string;
  let claudeJsonPath: string;
  let mcpPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-apply-'));
    codexDir = join(testRoot, '.codex');
    projectDir = join(testRoot, 'project');
    claudeJsonPath = join(testRoot, '.claude.json');
    mcpPath = join(projectDir, '.mcp.json');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.alpha]',
      'command = "alpha-bin"',
      '',
      '[mcp_servers.beta]',
      'command = "beta-bin"',
      '',
      '[mcp_servers.gamma]',
      'command = "gamma-bin"',
      '',
      '[mcp_servers.gamma.env]',
      `TOKEN = "${SECRET}"`,
      '',
    ].join('\n'));
    writeFileSync(mcpPath, JSON.stringify({ keep: true, mcpServers: { beta: { command: 'other-bin' } } }, null, 2));
    writeFileSync(claudeJsonPath, JSON.stringify({ numStartups: 4 }));

    process.env.HOME = testRoot;
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
    process.env.CLAUDE_MCP_CONFIG_PATH = claudeJsonPath;
    process.env.OMC_HOME = join(testRoot, '.omc');
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'registry', 'mcp-registry.json');
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('writes only the added servers, keeps other keys, and keeps values out of the project', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const result = applyMigrationPlan(plan, { overwrite: false });

    const doc = readJson(mcpPath);
    expect(doc.keep).toBe(true);
    expect(doc.mcpServers.alpha).toEqual({ command: 'alpha-bin' });
    expect(doc.mcpServers.gamma.env).toEqual({ TOKEN: SECRET });
    expect(doc.mcpServers.beta).toEqual({ command: 'other-bin' });
    expect(result.written.map(item => item.name)).toEqual(['alpha', 'gamma']);
    expect(result.skipped.filter(item => item.kind === 'mcp').map(item => [item.name, item.action])).toEqual([['beta', 'conflict']]);

    // .mcp.json carries the imported env because the server needs it to start.
    // Everything OMC writes next to the manifest stays value-free.
    for (const file of listFiles(dirname(result.manifestPath))) {
      expect(readFileSync(file, 'utf-8')).not.toContain(SECRET);
    }
  });

  it('rolls back .mcp.json byte for byte when nothing changed since apply', () => {
    const before = readFileSync(mcpPath, 'utf-8');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id } = applyMigrationPlan(plan, { overwrite: false });

    const rollback = rollbackMigration(id, projectDir);

    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
    expect(rollback.refused).toEqual([]);
  });

  it('refuses a server changed after apply by name and removes the other imported servers', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    const edited = readJson(mcpPath);
    edited.mcpServers.alpha.command = 'changed-bin';
    writeFileSync(mcpPath, JSON.stringify(edited, null, 2));

    const rollback = rollbackMigration(id, projectDir);

    expect(rollback.refused).toEqual([
      expect.objectContaining({ name: 'alpha', reason: 'changed-since-apply' }),
    ]);
    expect(rollback.removed).toEqual(['gamma']);
    const doc = readJson(mcpPath);
    expect(doc.keep).toBe(true);
    expect(doc.mcpServers.alpha.command).toBe('changed-bin');
    expect(doc.mcpServers.gamma).toBeUndefined();
    expect(doc.mcpServers.beta).toEqual({ command: 'other-bin' });
  });

  it('overwrites a conflicting server only with overwrite and restores the earlier entry on rollback', () => {
    const before = readFileSync(mcpPath, 'utf-8');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id, written } = applyMigrationPlan(plan, { overwrite: true });

    expect(readJson(mcpPath).mcpServers.beta).toEqual({ command: 'beta-bin' });
    expect(written.map(item => item.name)).toEqual(['alpha', 'beta', 'gamma']);

    rollbackMigration(id, projectDir);

    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
  });

  it('user scope writes the registry and syncs hosts, and rollback removes only the imported servers', () => {
    writeFileSync(claudeJsonPath, JSON.stringify({ numStartups: 4, mcpServers: {} }));
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });

    const { id } = applyMigrationPlan(plan, { overwrite: false });

    expect(Object.keys(readUnifiedMcpRegistry()).sort()).toEqual(['alpha', 'beta', 'gamma']);
    expect(Object.keys(readJson(claudeJsonPath).mcpServers).sort()).toEqual(['alpha', 'beta', 'gamma']);

    const hostFile = readJson(claudeJsonPath);
    hostFile.hostKey = 'set-by-host';
    writeFileSync(claudeJsonPath, JSON.stringify(hostFile));

    const rollback = rollbackMigration(id, projectDir);

    expect(rollback.refused).toEqual([]);
    expect(Object.keys(readUnifiedMcpRegistry())).toEqual([]);
    const after = readJson(claudeJsonPath);
    expect(after.hostKey).toBe('set-by-host');
    expect(after.mcpServers).toBeUndefined();
  });

  it('keeps no secret values in the manifest and writes backups with mode 0600', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: false });

    expect(manifestPath).toBe(resolveOmcPath(`migrations/${id}/manifest.json`, projectDir));
    expect(readFileSync(manifestPath, 'utf-8')).not.toContain(SECRET);

    const stateDir = getGlobalOmcStatePath('migrations', id);
    const backups = listFiles(stateDir);
    expect(backups.length).toBeGreaterThan(0);
    for (const file of backups) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(join(stateDir, 'entries-before.json'))).toBe(true);
  });
});
