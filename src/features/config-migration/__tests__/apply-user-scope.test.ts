import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { getUnifiedMcpRegistryStatePath } from '../../../installer/mcp-registry.js';
import { buildMigrationPlan } from '../plan.js';

// The sync can be made to throw after it has written the targets, as a sync that fails part-way does. Off unless a test sets it.
const syncFault = vi.hoisted(() => ({ failAfterSync: false, calls: 0 }));
vi.mock('../../../installer/mcp-registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../installer/mcp-registry.js')>();
  return {
    ...actual,
    syncUnifiedMcpRegistryTargets: (settings: Record<string, unknown>) => {
      syncFault.calls += 1;
      const outcome = actual.syncUnifiedMcpRegistryTargets(settings);
      if (syncFault.failAfterSync) throw new Error('sync failed after writing the targets');
      return outcome;
    },
  };
});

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
    syncFault.failAfterSync = false;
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

  it('restores config.toml, the managed-server state, the registry and ~/.claude.json to their state before apply', () => {
    const claudePath = join(testRoot, '.claude.json');
    const codexPath = join(codexDir, 'config.toml');
    const statePath = getUnifiedMcpRegistryStatePath();
    const codexBefore = readFileSync(codexPath);
    const claudeBefore = JSON.parse(readFileSync(claudePath, 'utf-8'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    expect(existsSync(registryPath)).toBe(true);
    expect(existsSync(statePath)).toBe(true);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers).toHaveProperty('alpha');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(readFileSync(codexPath)).toEqual(codexBefore);
    expect(existsSync(statePath)).toBe(false);
    expect(existsSync(registryPath)).toBe(false);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual(claudeBefore);
  });

  it('settles the server the user did not change, refuses the one the user changed and keeps it in the manifest until the user restores it', () => {
    writeFileSync(join(codexDir, 'config.toml'), '[mcp_servers.alpha]\ncommand = "alpha-bin"\n\n[mcp_servers.beta]\ncommand = "beta-bin"\n');
    const claudePath = join(testRoot, '.claude.json');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: false });
    const claudeApplied = JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers;
    const betaApplied = claudeApplied.beta;
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1, mcpServers: { ...claudeApplied, beta: { command: 'user-beta' } } }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([{ target: claudePath, name: 'beta', reason: 'changed-since-apply' }]);
    expect(result.removed).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toHaveProperty('beta');
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).not.toHaveProperty('alpha');
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers).toEqual({ beta: { command: 'user-beta' } });
    expect(JSON.parse(readFileSync(manifestPath, 'utf-8')).servers.map((server: { name: string }) => server.name)).toEqual(['beta']);

    const claudeNow = JSON.parse(readFileSync(claudePath, 'utf-8'));
    writeFileSync(claudePath, JSON.stringify({ ...claudeNow, mcpServers: { ...claudeNow.mcpServers, beta: betaApplied } }));
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['beta']);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({});
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('keeps the cwd and oauth of the ~/.claude.json entry when apply fails right after the sync wrote it', () => {
    const raw = { command: 'own-alpha', cwd: '/work/alpha', oauth: { clientId: 'own-client' } };
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const claudePath = join(testRoot, '.claude.json');
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { alpha: raw } }));
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });

    syncFault.failAfterSync = true;
    let message = '';
    try {
      applyMigrationPlan(plan, { overwrite: true });
    } catch (error) {
      message = (error as Error).message;
    }
    syncFault.failAfterSync = false;
    const id = /migration ([A-Za-z0-9-]+) is partly applied/.exec(message)?.[1] ?? '';
    expect(id).not.toBe('');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers.alpha).toEqual(raw);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ other: { command: 'other-bin' } });
  });

  it('keeps every record in the manifest when rollback cannot read config.toml, and a retry after the repair reaches the state before apply', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const claudePath = join(testRoot, '.claude.json');
    const codexPath = join(codexDir, 'config.toml');
    const codexBefore = readFileSync(codexPath);
    const claudeBefore = JSON.parse(readFileSync(claudePath, 'utf-8'));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: false });
    const codexApplied = readFileSync(codexPath);

    rmSync(codexPath);
    mkdirSync(codexPath);
    expect(() => rollbackMigration(id, testRoot)).toThrow();
    const kept = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    expect(kept.servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);

    rmSync(codexPath, { recursive: true, force: true });
    writeFileSync(codexPath, codexApplied);
    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(readFileSync(codexPath)).toEqual(codexBefore);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ other: { command: 'other-bin' } });
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual(claudeBefore);
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('puts back the raw ~/.claude.json entry of a server outside the import, with its oauth and headersHelper', () => {
    const claudePath = join(testRoot, '.claude.json');
    const praca = { type: 'http', url: 'https://praca.example/mcp', oauth: { clientId: 'praca-client' }, headersHelper: '/work/headers.sh' };
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1, mcpServers: { praca } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers).toHaveProperty('alpha');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual({ numStartups: 1, mcpServers: { praca } });
  });

  it('keeps a server the user added to the registry that apply created, and removes only the imported one', () => {
    const claudePath = join(testRoot, '.claude.json');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    const registry = JSON.parse(readFileSync(registryPath, 'utf-8'));
    writeFileSync(registryPath, JSON.stringify({ ...registry, mine: { command: 'mine-bin' } }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ mine: { command: 'mine-bin' } });
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers ?? {}).not.toHaveProperty('alpha');
  });

  it('retries a rollback whose registry file is already gone without a refusal, and finishes it', () => {
    const claudePath = join(testRoot, '.claude.json');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: false });
    rmSync(registryPath);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers ?? {}).not.toHaveProperty('alpha');
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('removes the registry file apply created when the sync failed right after writing it, without calling the sync', () => {
    const claudePath = join(testRoot, '.claude.json');
    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });

    syncFault.failAfterSync = true;
    let message = '';
    try {
      applyMigrationPlan(plan, { overwrite: false });
    } catch (error) {
      message = (error as Error).message;
    }
    syncFault.failAfterSync = false;
    const id = /migration ([A-Za-z0-9-]+) is partly applied/.exec(message)?.[1] ?? '';
    expect(id).not.toBe('');
    expect(existsSync(registryPath)).toBe(true);

    syncFault.calls = 0;
    const result = rollbackMigration(id, testRoot);

    expect(syncFault.calls).toBe(0);
    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual({ numStartups: 1 });
  });
});
