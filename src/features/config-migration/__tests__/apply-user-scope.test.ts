import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { applyMigrationPlan, rollbackMigration } from '../apply.js';
import { getUnifiedMcpRegistryPath, getUnifiedMcpRegistryStatePath } from '../../../installer/mcp-registry.js';
import { getGlobalOmcConfigCandidates, getGlobalOmcStatePath } from '../../../utils/paths.js';
import { buildMigrationPlan } from '../plan.js';

// The sync can be made to throw before or after it has written the targets, as a sync that fails part-way does. Off unless a test sets it.
const syncFault = vi.hoisted(() => ({ failBeforeSync: false, failAfterSync: false, crashAfterSync: false, calls: 0 }));
vi.mock('../../../installer/mcp-registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../installer/mcp-registry.js')>();
  return {
    ...actual,
    syncUnifiedMcpRegistryTargets: (settings: Record<string, unknown>) => {
      syncFault.calls += 1;
      if (syncFault.failBeforeSync) throw new Error('sync failed before writing the targets');
      const outcome = actual.syncUnifiedMcpRegistryTargets(settings);
      if (syncFault.crashAfterSync) {
        writeFault.dead = true;
        throw new Error('process killed after the sync wrote the targets');
      }
      if (syncFault.failAfterSync) throw new Error('sync failed after writing the targets');
      return outcome;
    },
  };
});

// While `path` is set, a write of that path fails: the atomic writers, and the removal of a file or directory. With `crash`, that
// failure is a process death: from then on no manifest can be written (`dead`).
const writeFault = vi.hoisted(() => ({ path: null as string | null, crash: false, dead: false }));
vi.mock('../../../lib/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  const check = (path: unknown): void => {
    const name = String(path);
    if (writeFault.dead && name.endsWith('manifest.json')) {
      throw new Error(`injected write failure after the process died: ${name}`);
    }
    if (writeFault.path !== null && name === writeFault.path) {
      if (writeFault.crash) writeFault.dead = true;
      throw new Error(`injected write failure: ${name}`);
    }
  };
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      check(args[0]);
      return actual.atomicWriteFileSync(...args);
    },
    atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
      check(args[0]);
      return actual.atomicWriteJsonSync(...args);
    },
    atomicReplaceUserFileSync: (...args: Parameters<typeof actual.atomicReplaceUserFileSync>) => {
      check(args[0]);
      return actual.atomicReplaceUserFileSync(...args);
    },
  };
});
vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    rmSync: (path: Parameters<typeof actual.rmSync>[0], options?: Parameters<typeof actual.rmSync>[1]) => {
      if (writeFault.path !== null && String(path) === writeFault.path) {
        throw new Error(`injected removal failure: ${String(path)}`);
      }
      return actual.rmSync(path, options);
    },
  };
});

const readJson = (path: string): any => JSON.parse(readFileSync(path, 'utf-8'));
const readBytes = (path: string): Buffer | null => (existsSync(path) ? readFileSync(path) : null);

/** Runs an apply that must fail part-way, and returns the id the error names for the rollback. */
const idOfFailedApply = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    const id = /migration ([A-Za-z0-9-]+) is partly applied/.exec((error as Error).message)?.[1];
    if (id) return id;
    throw error;
  }
  throw new Error('the apply was expected to fail');
};

// User-scope migrations: the manifest lives in the global state root, so rollback works from any directory, and a
// user registry that cannot be parsed is refused rather than replaced by the imported servers.
describe('config migration user scope', () => {
  let testRoot: string;
  let codexDir: string;
  let codexPath: string;
  let claudePath: string;
  let registryPath: string;
  let statePath: string;
  let originalEnv: NodeJS.ProcessEnv;

  /** The four user-scope targets: ~/.claude.json as parsed JSON (rollback rewrites its formatting), the others as bytes; null where absent. */
  const targets = () => ({
    claude: existsSync(claudePath) ? readJson(claudePath) : null,
    codex: readBytes(codexPath),
    state: readBytes(statePath),
    registry: readBytes(registryPath),
  });

  /** Puts the four targets back to a snapshot from `targets()`, as a user does from the copy made before apply. */
  const restoreTargets = (snapshot: ReturnType<typeof targets>) => {
    writeFileSync(claudePath, JSON.stringify(snapshot.claude));
    for (const [path, bytes] of [[codexPath, snapshot.codex], [statePath, snapshot.state], [registryPath, snapshot.registry]] as const) {
      if (bytes === null) rmSync(path, { force: true });
      else writeFileSync(path, bytes);
    }
  };

  const applyUser = (overwrite = false) => applyMigrationPlan(
    buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot }),
    { overwrite },
  );

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-migrate-user-'));
    codexDir = join(testRoot, '.codex');
    codexPath = join(codexDir, 'config.toml');
    claudePath = join(testRoot, '.claude.json');
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(join(testRoot, 'registry'), { recursive: true });
    registryPath = join(testRoot, 'registry', 'mcp-registry.json');
    writeFileSync(codexPath, '[mcp_servers.alpha]\ncommand = "alpha-bin"\n');
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1 }));

    process.env.HOME = testRoot;
    process.env.CODEX_HOME = codexDir;
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
    process.env.CLAUDE_MCP_CONFIG_PATH = claudePath;
    process.env.OMC_HOME = join(testRoot, '.omc');
    process.env.OMC_MCP_REGISTRY_PATH = registryPath;
    statePath = getUnifiedMcpRegistryStatePath();
  });

  afterEach(() => {
    syncFault.failBeforeSync = false;
    syncFault.failAfterSync = false;
    syncFault.crashAfterSync = false;
    writeFault.path = null;
    writeFault.crash = false;
    writeFault.dead = false;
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
    const claudeFile = join(testRoot, '.claude.json');
    expect(JSON.parse(readFileSync(claudeFile, 'utf-8')).mcpServers.alpha).toMatchObject({ command: 'alpha-bin' });

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(result.removed).toEqual([]);
    expect(JSON.parse(readFileSync(claudeFile, 'utf-8')).mcpServers.alpha).toMatchObject({ command: 'own-alpha' });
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
    const claudeFile = join(testRoot, '.claude.json');
    writeFileSync(claudeFile, JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id, manifestPath } = applyMigrationPlan(plan, { overwrite: true });
    const applied = readFileSync(claudeFile, 'utf-8');

    writeFileSync(claudeFile, '{ "mcpServers": ,, }\n');
    expect(() => rollbackMigration(id, testRoot)).toThrow();
    expect(existsSync(manifestPath)).toBe(true);

    writeFileSync(claudeFile, applied);
    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(JSON.parse(readFileSync(claudeFile, 'utf-8')).mcpServers.alpha).toEqual(raw);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({ other: { command: 'other-bin' } });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('leaves no registry file and no registry entry for a server only ~/.claude.json held, when no registry file existed before apply', () => {
    const raw = { command: 'own-alpha', cwd: '/work/alpha', headersHelper: '/work/headers.sh' };
    const claudeFile = join(testRoot, '.claude.json');
    writeFileSync(claudeFile, JSON.stringify({ mcpServers: { alpha: raw } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: true });
    expect(existsSync(registryPath)).toBe(true);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.reverted).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(JSON.parse(readFileSync(claudeFile, 'utf-8')).mcpServers.alpha).toEqual(raw);
  });

  it('refuses the whole user scope when the user removed a server from both files, names it, and finishes once the applied bytes are back', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const raw = { command: 'own-alpha', cwd: '/work/alpha' };
    writeFileSync(claudePath, JSON.stringify({ mcpServers: { alpha: raw } }));

    const { id } = applyUser(true);
    const registryApplied = readBytes(registryPath);
    const claudeApplied = readBytes(claudePath);

    // The user removed alpha and also edited other. A removal alone leaves the registry as apply found it, which is the state before.
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin', cwd: '/work/other' } }));
    writeFileSync(claudePath, JSON.stringify({ mcpServers: {} }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual(expect.arrayContaining([
      { target: registryPath, name: 'alpha', reason: 'changed-since-apply' },
      { target: claudePath, name: 'alpha', reason: 'changed-since-apply' },
    ]));
    expect(result.reverted).toEqual([]);
    expect(result.removed).toEqual([]);

    writeFileSync(registryPath, registryApplied as Buffer);
    writeFileSync(claudePath, claudeApplied as Buffer);
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.reverted).toEqual(['alpha']);
    expect(readJson(claudePath).mcpServers.alpha).toEqual(raw);
    expect(readJson(registryPath)).toEqual({ other: { command: 'other-bin' } });
  });

  it('restores config.toml, the managed-server state, the registry and ~/.claude.json to their state before apply', () => {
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

  it('keeps every user record when the user changed one server, and finishes once that server is restored', () => {
    writeFileSync(codexPath, '[mcp_servers.alpha]\ncommand = "alpha-bin"\n\n[mcp_servers.beta]\ncommand = "beta-bin"\n');
    const { id, manifestPath } = applyUser();
    const claudeApplied = readJson(claudePath).mcpServers;
    const betaApplied = claudeApplied.beta;
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1, mcpServers: { ...claudeApplied, beta: { command: 'user-beta' } } }));
    const edited = readBytes(claudePath);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([{ target: claudePath, name: 'beta', reason: 'changed-since-apply' }]);
    expect(result.removed).toEqual([]);
    expect(readBytes(claudePath)).toEqual(edited);
    expect(existsSync(registryPath)).toBe(true);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toHaveProperty('beta');
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toHaveProperty('alpha');
    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name).sort()).toEqual(['alpha', 'beta']);

    const claudeNow = readJson(claudePath);
    writeFileSync(claudePath, JSON.stringify({ ...claudeNow, mcpServers: { ...claudeNow.mcpServers, beta: betaApplied } }));
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed.sort()).toEqual(['alpha', 'beta']);
    expect(existsSync(registryPath)).toBe(false);
    expect(readJson(claudePath)).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('keeps the cwd and oauth of the ~/.claude.json entry when apply fails right after the sync wrote it', () => {
    const raw = { command: 'own-alpha', cwd: '/work/alpha', oauth: { clientId: 'own-client' } };
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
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
    const praca = { type: 'http', url: 'https://praca.example/mcp', oauth: { clientId: 'praca-client' }, headersHelper: '/work/headers.sh' };
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1, mcpServers: { praca } }));

    const plan = buildMigrationPlan({ from: 'codex', scope: 'user', projectRoot: testRoot });
    const { id } = applyMigrationPlan(plan, { overwrite: false });
    expect(JSON.parse(readFileSync(claudePath, 'utf-8')).mcpServers).toHaveProperty('alpha');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(JSON.parse(readFileSync(claudePath, 'utf-8'))).toEqual({ numStartups: 1, mcpServers: { praca } });
  });

  it('refuses the whole user scope when the user added a server to the registry, and finishes once that server is removed', () => {
    const { id, manifestPath } = applyUser();
    const registryApplied = readBytes(registryPath);
    writeFileSync(registryPath, JSON.stringify({ ...readJson(registryPath), mine: { command: 'mine-bin' } }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([{ target: registryPath, name: 'mine', reason: 'changed-since-apply' }]);
    expect(result.removed).toEqual([]);
    expect(readJson(registryPath)).toHaveProperty('mine');
    expect(readJson(claudePath).mcpServers).toHaveProperty('alpha');

    writeFileSync(registryPath, registryApplied as Buffer);
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(readJson(claudePath)).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('refuses the whole user scope when the registry the user deleted held other before apply, and finishes once it is restored', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const { id, manifestPath } = applyUser();
    const registryApplied = readBytes(registryPath);
    rmSync(registryPath);

    const result = rollbackMigration(id, testRoot);

    // Deleting the file leaves no entries, so both servers the registry held after apply are named.
    expect(result.refused).toEqual(expect.arrayContaining([
      { target: registryPath, name: 'other', reason: 'changed-since-apply' },
      { target: registryPath, name: 'alpha', reason: 'changed-since-apply' },
    ]));
    expect(result.refused).toHaveLength(2);
    expect(existsSync(manifestPath)).toBe(true);

    writeFileSync(registryPath, registryApplied as Buffer);
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(readJson(registryPath)).toEqual({ other: { command: 'other-bin' } });
    expect(readJson(claudePath)).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('removes the registry file apply created when the sync failed right after writing it, without calling the sync', () => {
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

  // T1: a managed config.toml block and a registry that holds a server ~/.claude.json lacks; all four targets go back.
  it('T1 rolls back a user apply that writes the managed config.toml block and a registry with a server ~/.claude.json lacks, to all four targets before apply', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();

    const { id, manifestPath } = applyUser();
    expect(targets().codex).not.toEqual(before.codex);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  // T2: ~/.claude.json changed one server; nothing is written, the refusal names it, a retry after the undo finishes.
  it('T2 refuses the whole user scope when ~/.claude.json changed one server, writes nothing, and finishes once the change is undone', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();
    const { id, manifestPath } = applyUser();
    const applied = readJson(claudePath);
    const alphaApplied = applied.mcpServers.alpha;

    writeFileSync(claudePath, JSON.stringify({ ...applied, mcpServers: { ...applied.mcpServers, alpha: { command: 'user-alpha' } } }));
    const userEdited = targets();

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([{ target: claudePath, name: 'alpha', reason: 'changed-since-apply' }]);
    expect(result.removed).toEqual([]);
    expect(result.reverted).toEqual([]);
    expect(result.userBeforeFile).toBe(join(dirname(manifestPath), 'user-before.json'));
    expect(targets()).toEqual(userEdited);
    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);

    writeFileSync(claudePath, JSON.stringify({ ...applied, mcpServers: { ...applied.mcpServers, alpha: alphaApplied } }));
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  // T3: a server added to the registry and an edited config.toml; both are refused, nothing is written.
  it('T3 refuses the whole user scope when a server was added to the registry or config.toml was edited, and writes nothing', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();
    const { id, manifestPath } = applyUser();
    const appliedRegistry = readBytes(registryPath) as Buffer;
    const appliedCodex = readBytes(codexPath) as Buffer;

    writeFileSync(registryPath, JSON.stringify({ ...readJson(registryPath), mine: { command: 'mine-bin' } }));
    writeFileSync(codexPath, Buffer.concat([appliedCodex, Buffer.from('\n# edited by the user\n')]));
    const edited = targets();

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([
      { target: registryPath, name: 'mine', reason: 'changed-since-apply' },
      { target: codexPath, reason: 'changed-since-apply' },
    ]);
    expect(targets()).toEqual(edited);
    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);

    writeFileSync(registryPath, appliedRegistry);
    writeFileSync(codexPath, appliedCodex);
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  // T4: a write fails at each of the four targets and at the removal of the manifest; each retry reaches the state before apply.
  it.each([0, 1, 2, 3, 4])('T4 keeps each target before or after apply when the rollback fails at step %i, and a retry reaches the state before apply', step => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();
    const { id, manifestPath } = applyUser();
    const failing = [claudePath, codexPath, statePath, registryPath, dirname(manifestPath)][step];

    writeFault.path = failing;
    expect(() => rollbackMigration(id, testRoot)).toThrow(/injected/);
    writeFault.path = null;

    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  // T5: raw entries of servers apply did not import, one without command or url, are back exactly as before apply.
  it('T5 puts back the raw ~/.claude.json entries of servers apply did not import, including one without command or url', () => {
    const praca = { type: 'http', url: 'https://praca.example/mcp', oauth: { clientId: 'praca-client' }, headersHelper: '/work/headers.sh' };
    const bare = { oauth: { clientId: 'bare-client' }, headersHelper: '/work/bare.sh' };
    writeFileSync(claudePath, JSON.stringify({ numStartups: 1, mcpServers: { praca, bare } }));

    const { id } = applyUser();
    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(readJson(claudePath)).toEqual({ numStartups: 1, mcpServers: { praca, bare } });
  });

  // T6: the sync throws before it writes anything; rollback still restores the four targets.
  it('T6 rolls back when the sync throws before it writes anything', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();

    syncFault.failBeforeSync = true;
    let message = '';
    try {
      applyUser();
    } catch (error) {
      message = (error as Error).message;
    }
    syncFault.failBeforeSync = false;
    const id = /migration ([A-Za-z0-9-]+) is partly applied/.exec(message)?.[1] ?? '';
    expect(id).not.toBe('');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
  });

  // T7: Claude Code changed other keys of ~/.claude.json; they stay, only mcpServers goes back.
  it('T7 keeps the keys Claude Code changed in ~/.claude.json, and puts back only mcpServers', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();
    const { id } = applyUser();
    const hostFile = readJson(claudePath);
    writeFileSync(claudePath, JSON.stringify({ ...hostFile, numStartups: 2, projects: { '/work': { lastCost: 1 } } }));

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(readJson(claudePath)).toEqual({ numStartups: 2, projects: { '/work': { lastCost: 1 } } });
    expect(targets().registry).toEqual(before.registry);
    expect(targets().codex).toEqual(before.codex);
    expect(targets().state).toEqual(before.state);
  });

  // T8: config.toml is a symbolic link: the link stays, and its target gets the bytes from before apply.
  it('T8 keeps config.toml a symbolic link, and its target gets the bytes from before apply', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const dotfile = join(testRoot, 'dotfiles', 'config.toml');
    mkdirSync(dirname(dotfile), { recursive: true });
    writeFileSync(dotfile, readFileSync(codexPath));
    rmSync(codexPath);
    symlinkSync(dotfile, codexPath);
    const before = targets();

    const { id } = applyUser();
    expect(lstatSync(codexPath).isSymbolicLink()).toBe(true);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(lstatSync(codexPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(codexPath)).toBe(dotfile);
    expect(readFileSync(dotfile)).toEqual(before.codex);
  });

  // T9: the registry the readers found only in the legacy location; rollback removes the main file and leaves the legacy one.
  it('T9 removes the main registry file on rollback when the registry was only in the legacy location, and leaves that location untouched', () => {
    delete process.env.OMC_MCP_REGISTRY_PATH;
    delete process.env.OMC_HOME;
    process.env.XDG_CONFIG_HOME = join(testRoot, 'xdg');
    const [main, legacy] = getGlobalOmcConfigCandidates('mcp-registry.json');
    expect(getUnifiedMcpRegistryPath()).toBe(main);
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ old: { command: 'old-bin' } }));
    const legacyBytes = readFileSync(legacy);

    const { id } = applyUser();
    expect(existsSync(main)).toBe(true);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(existsSync(main)).toBe(false);
    expect(readFileSync(legacy)).toEqual(legacyBytes);
  });

  // A process killed while the registry is written: the manifest already holds the user records, and the targets are as before apply.
  it('rolls back a process killed before the first target write, from the manifest written ahead of it', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();

    writeFault.path = registryPath;
    writeFault.crash = true;
    const id = idOfFailedApply(() => applyUser());
    writeFault.path = null;
    writeFault.crash = false;
    writeFault.dead = false;
    const manifestPath = join(getGlobalOmcStatePath('migrations', id), 'manifest.json');

    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);
    expect(readJson(manifestPath)).not.toHaveProperty('userAfter');
    expect(targets()).toEqual(before);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  // A process killed after the sync wrote the targets: the manifest has no userAfter, so rollback refuses every target that changed.
  it('refuses the changed targets when the process dies after the sync, and finishes once the copy from before apply is back', () => {
    writeFileSync(registryPath, JSON.stringify({ other: { command: 'other-bin' } }));
    const before = targets();

    syncFault.crashAfterSync = true;
    const id = idOfFailedApply(() => applyUser());
    syncFault.crashAfterSync = false;
    writeFault.dead = false;
    const manifestPath = join(getGlobalOmcStatePath('migrations', id), 'manifest.json');
    const applied = targets();
    expect(applied).not.toEqual(before);
    expect(readJson(manifestPath)).not.toHaveProperty('userAfter');

    const result = rollbackMigration(id, testRoot);

    expect(result.refused.length).toBeGreaterThan(0);
    expect(result.userBeforeFile).toBe(join(dirname(manifestPath), 'user-before.json'));
    expect(result.removed).toEqual([]);
    expect(result.reverted).toEqual([]);
    expect(targets()).toEqual(applied);
    expect(readJson(manifestPath).servers.map((server: { name: string }) => server.name)).toEqual(['alpha']);

    restoreTargets(before);
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(targets()).toEqual(before);
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('refuses before any write when config.toml has a second hard link, and changes no target', () => {
    linkSync(codexPath, join(testRoot, 'codex-copy.toml'));
    const before = targets();

    expect(() => applyUser()).toThrow(/hard links/);
    expect(targets()).toEqual(before);
    expect(existsSync(registryPath)).toBe(false);
  });

  it('removes the file a config.toml link points to when apply created it, and keeps the link', () => {
    const dotfile = join(testRoot, 'dotfiles', 'config.toml');
    mkdirSync(dirname(dotfile), { recursive: true });
    rmSync(codexPath);
    symlinkSync(dotfile, codexPath);
    const before = targets();
    expect(before.codex).toBeNull();

    const { id } = applyUser();
    expect(readBytes(dotfile)).not.toBeNull();

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(lstatSync(codexPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(codexPath)).toBe(dotfile);
    expect(existsSync(dotfile)).toBe(false);
    expect(targets()).toEqual(before);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses before any write when config.toml is read-only, and changes no target', () => {
    chmodSync(codexPath, 0o444);
    const before = targets();

    expect(() => applyUser()).toThrow(/not writable/);
    expect(targets()).toEqual(before);
    expect(existsSync(registryPath)).toBe(false);
  });

  it('treats a registry that apply created and the user then deleted as the state before apply, so the rollback finishes', () => {
    const { id, manifestPath } = applyUser();
    rmSync(registryPath);

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([]);
    expect(result.removed).toEqual(['alpha']);
    expect(existsSync(registryPath)).toBe(false);
    expect(readJson(claudePath)).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });

  it('refuses the whole user scope when the user added headersHelper to an entry apply imported, and finishes once it is removed', () => {
    const { id, manifestPath } = applyUser();
    const applied = readJson(claudePath);
    const alphaApplied = applied.mcpServers.alpha;
    writeFileSync(claudePath, JSON.stringify({ ...applied, mcpServers: { alpha: { ...alphaApplied, headersHelper: '/work/headers.sh' } } }));
    const edited = targets();

    const result = rollbackMigration(id, testRoot);

    expect(result.refused).toEqual([{ target: claudePath, name: 'alpha', reason: 'changed-since-apply' }]);
    expect(targets()).toEqual(edited);
    expect(existsSync(manifestPath)).toBe(true);

    writeFileSync(claudePath, JSON.stringify({ ...applied, mcpServers: { alpha: alphaApplied } }));
    const retry = rollbackMigration(id, testRoot);

    expect(retry.refused).toEqual([]);
    expect(retry.removed).toEqual(['alpha']);
    expect(readJson(claudePath)).toEqual({ numStartups: 1 });
    expect(existsSync(manifestPath)).toBe(false);
  });
});
