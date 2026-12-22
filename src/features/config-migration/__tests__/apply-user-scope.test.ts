import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { buildMigrationPlan } from '../plan.js';

// User-scope migrations: the manifest lives in the global state root, so rollback works from any directory, and a
// user registry that cannot be parsed is refused rather than replaced by the imported servers.
describe('config migration user scope', () => {
  let testRoot: string;
  let codexDir: string;
  let registryPath: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-user-'));
    codexDir = join(testRoot, '.codex');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(join(testRoot, 'registry'), { recursive: true });
    registryPath = join(testRoot, 'registry', 'mcp-registry.json');
    writeFileSync(join(codexDir, 'config.toml'), '[mcp_servers.alpha]\ncommand = "alpha-bin"\n');
    writeFileSync(join(testRoot, '.claude.json'), JSON.stringify({ numStartups: 1 }));

    process.env.HOME = testRoot;
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.OMC_HOME = join(testRoot, '.omc');
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('rolls back a user-scope apply from a directory other than the one it ran in', () => {
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: join(testRoot, 'proj-a') });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toHaveProperty('alpha');

    const result = rollbackMigration(id, join(testRoot, 'proj-b'));

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    // The registry file did not exist before apply, so rollback removes the one apply created.
    expect(existsSync(registryPath)).toBe(false);
  });

  it('marks a user server that ~/.claude.json holds with other content as a conflict, and apply without overwrite leaves it', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    writeFileSync(join(testRoot, '.claude.json'), JSON.stringify({ mcpServers: { alpha: { command: 'own-alpha' } } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const alpha = plan.items.find(item => item.name === 'alpha');
    expect(alpha?.action).toBe('conflict');
    expect(alpha?.reason).toMatch(/differs/);

    applyMigrationPlan(plan, { overwrite: false });

    expect(JSON.parse(readFileSync(join(testRoot, '.claude.json'), 'utf-8')).mcpServers).toEqual({ alpha: { command: 'own-alpha' } });
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).not.toHaveProperty('alpha');
  });

  it('reverts a user server that only ~/.claude.json held to its own entry on rollback, and does not remove it', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    writeFileSync(join(testRoot, '.claude.json'), JSON.stringify({ mcpServers: { alpha: { command: 'own-alpha' } } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });
    const claudePath = join(testRoot, '.claude.json');
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toMatchObject({ command: 'alpha-bin' });

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(result.removed).toEqual([]);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toMatchObject({ command: 'own-alpha' });
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).not.toHaveProperty('alpha');
  });

  it('keeps a server that only ~/.claude.json held out of the registry after rollback, with its raw fields back', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const raw = { command: 'own-alpha', cwd: '/work/alpha', oauth: { clientId: 'own-client' }, headersHelper: '/work/headers.sh' };
    writeFileSync(join(testRoot, '.claude.json'), JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ other: { command: 'other-bin' } });
    expect(JSON.parse(readFileSync(join(testRoot, '.claude.json'), 'utf-8')).mcpServers.alpha).toEqual(raw);
  });

  it('puts back the registry entry and the ~/.claude.json entry of a server both hold, each to its own file', () => {
    const registryEntry = { command: 'registry-alpha' };
    const raw = { command: 'own-alpha', cwd: '/work/alpha' };
    writeFileSync(registryPath, JSON.stringify({ alpha: registryEntry }));
    writeFileSync(join(testRoot, '.claude.json'), JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ alpha: registryEntry });
    expect(JSON.parse(readFileSync(join(testRoot, '.claude.json'), 'utf-8')).mcpServers.alpha).toEqual(raw);
  });

  it('refuses to plan a user-scope import over a registry file that is not valid JSON, and leaves the file as it was', () => {
    const corrupt = '{ "beta": { "command": "beta-bin" },, }\n';
    writeFileSync(registryPath, corrupt);

    expect(() => buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot })).toThrow();
    expect(readFileSync(registryPath, 'utf-8')).toBe(corrupt);
  });

  it('puts the pre-apply ~/.claude.json entry back when a rollback that failed on a broken file is retried', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const raw = { command: 'own-alpha', cwd: '/work/alpha' };
    const claudePath = join(testRoot, '.claude.json');
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: true });
    const applied = readFileSync(claudePath, 'utf-8');

    writeFileSync(claudePath, '{ "mcpServers": ,, }\n');
    expect(() => rollbackMigration(id, testRoot)).toThrow();
    expect(existsSync(manifestPath)).toBe(true);

    writeFileSync(claudePath, applied);
    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toEqual(raw);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ other: { command: 'other-bin' } });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('leaves no registry file and no registry entry for a server only ~/.claude.json held, when no registry file existed before apply', () => {
    const raw = { command: 'own-alpha', cwd: '/work/alpha', headersHelper: '/work/headers.sh' };
    const claudePath = join(testRoot, '.claude.json');
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });
    expect(existsSync(registryPath)).toBe(true);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toEqual(raw);
  });

  it('names in reverted a server the user removed from both files, which rollback puts back', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const raw = { command: 'own-alpha', cwd: '/work/alpha' };
    const claudePath = join(testRoot, '.claude.json');
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });

    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toEqual(raw);
  });
});
