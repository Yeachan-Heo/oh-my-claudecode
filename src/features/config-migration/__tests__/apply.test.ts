import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { resolveOmcPath } from '../../../lib/worktree-paths.js';
import { readUnifiedMcpRegistry } from '../../../installer/mcp-registry.js';
import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';
import type { MigrationPlan } from '../types.js';

// Makes only the manifest write fail on request: the manifest and the backups share one directory, so a filesystem blocker
// would hit the backups first.
const manifestWrites = vi.hoisted(() => ({ fail: false }));
vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteJsonSync: (path: string, value: unknown) => {
      if (manifestWrites.fail && path.endsWith('manifest.json')) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return actual.atomicWriteJsonSync(path, value);
    },
  };
});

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
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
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

  it('keeps the mode of a copied skill script through apply, and of .mcp.json through apply and rollback', () => {
    const skillDir = join(projectDir, '.agents', 'skills', 'tool');
    mkdirSync(join(skillDir, 'scripts'), { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: tool\ndescription: runs a script\n---\n# Tool\n');
    writeFileSync(join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(skillDir, 'scripts', 'run.sh'), 0o755);
    chmodSync(mcpPath, 0o640);
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const { id } = applyMigrationPlan(plan, { overwrite: false });

    expect(statSync(join(projectDir, '.claude', 'skills', 'tool', 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(statSync(mcpPath).mode & 0o777).toBe(0o640);

    rollbackMigration(id, projectDir);

    expect(statSync(mcpPath).mode & 0o777).toBe(0o640);
    expect(existsSync(join(projectDir, '.claude', 'skills', 'tool', 'scripts', 'run.sh'))).toBe(false);
  });

  it('names the migration id when the manifest cannot be written after the servers were written', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    manifestWrites.fail = true;
    try {
      expect(() => applyMigrationPlan(plan, { overwrite: false })).toThrow(/migration \S+ was applied, but its manifest could not be written/);
    } finally {
      manifestWrites.fail = false;
    }
    expect(readJson(mcpPath).mcpServers.alpha).toEqual({ command: 'alpha-bin' });
  });

  // Permission bits do not stop root from writing, so the write-failure cases do not run as root.
  const itUnlessRoot = process.getuid?.() === 0 ? it.skip : it;
  itUnlessRoot('a rollback that fails on a write keeps its records, so a retry rolls the imported servers back', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    // A key added after apply makes .mcp.json differ, so the servers are reverted one by one, and that rewrite fails.
    const edited = readJson(mcpPath);
    edited.userOwned = { command: 'mine' };
    writeFileSync(mcpPath, JSON.stringify(edited, null, 2));
    chmodSync(projectDir, 0o555);
    try {
      expect(() => rollbackMigration(id, projectDir)).toThrow();
    } finally {
      chmodSync(projectDir, 0o755);
    }

    const retry = rollbackMigration(id, projectDir);

    expect(retry.removed.sort()).toEqual(['alpha', 'gamma']);
    const doc = readJson(mcpPath);
    expect(doc.mcpServers.alpha).toBeUndefined();
    expect(doc.mcpServers.gamma).toBeUndefined();
    expect(doc.mcpServers.beta).toEqual({ command: 'other-bin' });
    expect(doc.userOwned).toEqual({ command: 'mine' });
  });

  it('refuses a user registry that became a JSON array between the preview and apply, and leaves it as it was', () => {
    const registryPath = process.env.OMC_MCP_REGISTRY_PATH as string;
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, '{}');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: projectDir });
    writeFileSync(registryPath, '[]');

    expect(() => applyMigrationPlan(plan, { overwrite: false })).toThrow(/Expected a JSON object/);
    expect(readFileSync(registryPath, 'utf-8')).toBe('[]');
  });

  it('does not write a server whose Codex keys the import does not carry, even with overwrite', () => {
    writeFileSync(join(codexDir, 'config.toml'), [
      '[mcp_servers.remote]',
      'url = "https://example.test/mcp"',
      'bearer_token_env_var = "REMOTE_TOKEN"',
      '',
    ].join('\n'));
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const { written, skipped } = applyMigrationPlan(plan, { overwrite: true });

    expect(readJson(mcpPath).mcpServers.remote).toBeUndefined();
    expect(written.map(item => item.name)).not.toContain('remote');
    expect(skipped).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'remote', action: 'conflict' })]));
  });

  it('plans a server named constructor as a new server, not as a conflict with Object.prototype', () => {
    writeFileSync(join(codexDir, 'config.toml'), ['[mcp_servers.constructor]', 'command = "ctor-bin"', ''].join('\n'));
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    expect(plan.items).toContainEqual(expect.objectContaining({ kind: 'mcp', name: 'constructor', action: 'add' }));
  });

  it('applies and rolls back a server named constructor without reading Object.prototype', () => {
    writeFileSync(join(codexDir, 'config.toml'), ['[mcp_servers.constructor]', 'command = "ctor-bin"', ''].join('\n'));
    const before = readFileSync(mcpPath, 'utf-8');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });

    const { id } = applyMigrationPlan(plan, { overwrite: true });
    expect(readJson(mcpPath).mcpServers.constructor).toEqual({ command: 'ctor-bin' });

    const rollback = rollbackMigration(id, projectDir);
    expect(rollback.refused).toEqual([]);
    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
  });

  it('refuses to write a server named __proto__, so no entry is set on the prototype', () => {
    const before = readFileSync(mcpPath, 'utf-8');
    const plan: MigrationPlan = {
      from: 'codex',
      scope: 'project',
      projectRoot: projectDir,
      sideEffects: [],
      items: [{ kind: 'mcp', action: 'add', origin: 'codex', scope: 'project', name: '__proto__', source: 'codex', entry: { command: 'proto-bin' } }],
    };

    const { written, skipped } = applyMigrationPlan(plan, { overwrite: false });

    expect(written).toEqual([]);
    expect(skipped).toEqual([expect.objectContaining({ name: '__proto__', reason: expect.stringContaining('__proto__') })]);
    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
  });

  it('does not overwrite an existing server named __proto__ in .mcp.json, so its original entry stays', () => {
    writeFileSync(mcpPath, '{"mcpServers":{"__proto__":{"command":"old-bin"}}}');
    const before = readFileSync(mcpPath, 'utf-8');
    const plan: MigrationPlan = {
      from: 'codex',
      scope: 'project',
      projectRoot: projectDir,
      sideEffects: [],
      items: [{ kind: 'mcp', action: 'conflict', reason: 'already exists', origin: 'codex', scope: 'project', name: '__proto__', source: 'codex', entry: { command: 'proto-bin' } }],
    };

    const { written, skipped } = applyMigrationPlan(plan, { overwrite: true });

    expect(written).toEqual([]);
    expect(skipped).toEqual([expect.objectContaining({ name: '__proto__', reason: expect.stringContaining('__proto__') })]);
    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
  });

  it('keeps the .mcp.json record when a rollback fails on that file, so a retry restores the file', () => {
    const before = readFileSync(mcpPath, 'utf-8');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'project', projectRoot: projectDir });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: false });
    const applied = readFileSync(mcpPath, 'utf-8');
    writeFileSync(mcpPath, '{ not json');

    expect(() => rollbackMigration(id, projectDir)).toThrow();
    expect(readJson(manifestPath).files.map((file: { kind: string }) => file.kind)).toEqual(['mcp-config']);

    writeFileSync(mcpPath, applied);
    rollbackMigration(id, projectDir);

    expect(readFileSync(mcpPath, 'utf-8')).toBe(before);
  });
});
