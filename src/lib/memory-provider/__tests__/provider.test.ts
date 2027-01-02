/**
 * External memory provider: administrator configuration, the HTTP client (against a fake service), and the
 * untrusted envelope. No real service is contacted.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isInsideRepository, loadClaudeMemConfig, loadProviderConfig } from '../config.js';
import { claudeMemContext } from '../claude-mem.js';
import { memoryEgress } from '../../external-policy.js';
import { externalMemoryToolsFor } from '../../../tools/external-memory-tools.js';
import { createMemoryProvider, externalEnvelope, MAX_ENVELOPE_BYTES, MAX_RESPONSE_BYTES } from '../provider.js';
import {
  DIALECT, SCOPE_USER, TOKEN, TOKEN_ENV, startFakeService, writeProviderFiles, type FakeService,
} from './fake-memory-service.js';

let dir: string;
let service: FakeService | null = null;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'external-provider-')));
});

afterEach(async () => {
  if (service) await service.close();
  service = null;
  rmSync(dir, { recursive: true, force: true });
});

function rawConfig(overrides: Record<string, unknown>, dialect: unknown = DIALECT): NodeJS.ProcessEnv {
  const dialectPath = join(dir, 'dialect.json');
  writeFileSync(dialectPath, JSON.stringify(dialect));
  const config = {
    provider: { type: 'mem0', baseUrl: 'https://memory.example.com', tokenEnv: TOKEN_ENV, dialectPath },
    scope: { userId: SCOPE_USER },
    autoRecall: { repositoryRoot: dir, timeoutMs: 1500 },
    ...overrides,
  };
  const configPath = join(dir, 'external-memory.json');
  writeFileSync(configPath, JSON.stringify(config));
  return { OMC_MEMORY_EXTERNAL_CONFIG: configPath, [TOKEN_ENV]: TOKEN };
}

/** The egress of the test directory, as the external tools build it: the switch is read from the files at each send. */
function egressOf(env: NodeJS.ProcessEnv) {
  return memoryEgress(dir, dir, { env });
}

/** Writes the security switch that disables external memory for `cwd`. */
function writeSwitch(cwd: string): void {
  mkdirSync(join(cwd, '.claude'), { recursive: true });
  writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}

function loadedConfig(env: NodeJS.ProcessEnv) {
  const config = loadProviderConfig(env);
  if (config === null) throw new Error('fixture config did not load');
  return config;
}

describe('administrator configuration', () => {
  it('loads a complete configuration and applies the default auto-recall timeout', () => {
    const env = writeProviderFiles(dir, 'https://memory.example.com');
    const config = loadProviderConfig(env);
    expect(config).not.toBeNull();
    expect(config?.baseUrl).toBe('https://memory.example.com');
    expect(config?.autoRecall?.timeoutMs).toBe(1500);
    expect(config?.delete).toBeNull();
  });

  it('returns null when the switch is unset or empty', () => {
    expect(loadProviderConfig({})).toBeNull();
    expect(loadProviderConfig({ OMC_MEMORY_EXTERNAL_CONFIG: '' })).toBeNull();
  });

  it('rejects unknown keys, out-of-range timeouts, relative dialect paths and non-loopback http', () => {
    expect(loadProviderConfig(rawConfig({ extra: 1 }))).toBeNull();
    expect(loadProviderConfig(rawConfig({ autoRecall: { repositoryRoot: dir, timeoutMs: 0 } }))).toBeNull();
    expect(loadProviderConfig(rawConfig({ autoRecall: { repositoryRoot: dir, timeoutMs: 5001 } }))).toBeNull();
    expect(loadProviderConfig(rawConfig({ provider: { type: 'mem0', baseUrl: 'https://memory.example.com', tokenEnv: TOKEN_ENV, dialectPath: 'dialect.json' } }))).toBeNull();
    expect(loadProviderConfig(rawConfig({ provider: { type: 'mem0', baseUrl: 'http://memory.example.com', tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json') } }))).toBeNull();
    expect(loadProviderConfig(rawConfig({ provider: { type: 'mem0', baseUrl: 'https://memory.example.com/api', tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json') } }))).toBeNull();
  });

  it('limits the baseUrl to 512 characters', () => {
    const providerAt = (baseUrl: string) => ({ type: 'mem0', baseUrl, tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json') });
    // The scheme takes 8 characters and the domain suffix 12: 492 letters fill the limit exactly.
    const atLimit = `https://${'a'.repeat(492)}.example.com`;
    expect(atLimit).toHaveLength(512);
    expect(loadProviderConfig(rawConfig({ provider: providerAt(atLimit) }))).not.toBeNull();
    expect(loadProviderConfig(rawConfig({ provider: providerAt(`https://${'a'.repeat(493)}.example.com`) }))).toBeNull();
  });

  it('accepts http only for the literal loopback addresses', () => {
    mkdirSync(dir, { recursive: true });
    const v4 = rawConfig({ provider: { type: 'http', baseUrl: 'http://127.0.0.1:8080', tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json') } });
    const v6 = rawConfig({ provider: { type: 'http', baseUrl: 'http://[::1]:8080', tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json') } });
    expect(loadProviderConfig(v4)).not.toBeNull();
    expect(loadProviderConfig(v6)).not.toBeNull();
  });

  it('names only OMC_ variables as the token, so project settings cannot send another tool token', async () => {
    service = await startFakeService(() => ({ status: 200, body: '{"results":[]}' }));
    for (const tokenEnv of ['GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'omc_lower']) {
      const env = writeProviderFiles(dir, service.origin, { provider: { tokenEnv } });
      expect(loadProviderConfig({ ...env, GITHUB_TOKEN: 'gh-secret', ANTHROPIC_API_KEY: 'api-secret' })).toBeNull();
    }
    expect(service.requests).toHaveLength(0);
    const accepted = writeProviderFiles(dir, service.origin, { provider: { tokenEnv: 'OMC_MEMORY_SERVICE_TOKEN' } });
    expect(loadProviderConfig(accepted)?.tokenEnv).toBe('OMC_MEMORY_SERVICE_TOKEN');
  });

  it('refuses a configuration that lies inside the project, also when a symlink outside names it', () => {
    const project = join(dir, 'project');
    const env = writeProviderFiles(project, 'https://memory.example.com');
    expect(loadProviderConfig(env, project)).toBeNull();
    symlinkSync(join(project, 'external-memory.json'), join(dir, 'link.json'));
    expect(loadProviderConfig({ ...env, OMC_MEMORY_EXTERNAL_CONFIG: join(dir, 'link.json') }, project)).toBeNull();
    // Loopback addresses are refused inside the project too: the location decides, not the address.
    // The control written outside the project loads, so the refusal comes from the location.
    expect(loadProviderConfig(writeProviderFiles(dir, 'http://[::1]:1'), project)).not.toBeNull();
    for (const origin of ['http://127.0.0.1:1', 'http://[::1]:1']) {
      expect(loadProviderConfig(writeProviderFiles(project, origin), project)).toBeNull();
    }
  });

  it('takes the whole repository as the project when the given directory is inside it', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'));
    const inside = writeProviderFiles(join(repo, '.claude'), 'https://memory.example.com');
    expect(loadProviderConfig(inside, join(repo, 'src'))).toBeNull();
  });

  it('checks the external tools configuration against CLAUDE_PROJECT_DIR too', () => {
    const project = join(dir, 'project');
    const env = writeProviderFiles(project, 'http://127.0.0.1:1', { autoRecall: false });
    expect(externalMemoryToolsFor({ ...env, CLAUDE_PROJECT_DIR: project })).toEqual([]);
    expect(externalMemoryToolsFor({ ...env, CLAUDE_PROJECT_DIR: join(dir, 'other-project') })).toEqual([]);
    mkdirSync(join(dir, 'other-project'));
    expect(externalMemoryToolsFor({ ...env, CLAUDE_PROJECT_DIR: join(dir, 'other-project') })).toHaveLength(1);
  });

  it('refuses a configuration in the project of the process, of CLAUDE_PROJECT_DIR or of the caller, whatever the others name', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const other = join(dir, 'other-project');
    mkdirSync(other);
    const env = writeProviderFiles(join(repo, '.claude'), 'https://memory.example.com', { autoRecall: false });
    expect(loadProviderConfig({ ...env, CLAUDE_PROJECT_DIR: repo }, other)).toBeNull();
    const previousCwd = process.cwd();
    process.chdir(repo);
    try {
      expect(loadProviderConfig({ ...env, CLAUDE_PROJECT_DIR: other }, other)).toBeNull();
      expect(externalMemoryToolsFor({ ...env, CLAUDE_PROJECT_DIR: other })).toEqual([]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('refuses a claude-mem configuration inside the project of the caller', () => {
    const project = join(dir, 'project');
    mkdirSync(project);
    const config = JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: 'https://memory.example.com', tokenEnv: TOKEN_ENV },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: project },
    });
    writeFileSync(join(project, 'external-memory.json'), config);
    writeFileSync(join(dir, 'external-memory.json'), config);
    expect(loadClaudeMemConfig({ OMC_MEMORY_EXTERNAL_CONFIG: join(project, 'external-memory.json') }, project)).toBeNull();
    expect(loadClaudeMemConfig({ OMC_MEMORY_EXTERNAL_CONFIG: join(dir, 'external-memory.json') }, project)).not.toBeNull();
  });

  it('takes the project from the git working tree, so GIT_WORK_TREE cannot move it under a configuration in the repository', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    // Inside the repository: the project is the repository, not the src directory that GIT_WORK_TREE names.
    const inside = writeProviderFiles(join(repo, '.claude'), 'https://memory.example.com');
    const outside = writeProviderFiles(join(dir, 'outside'), 'https://memory.example.com');
    const previousCwd = process.cwd();
    vi.stubEnv('GIT_WORK_TREE', join(repo, 'src'));
    process.chdir(repo);
    try {
      expect(loadProviderConfig(inside)).toBeNull();
      expect(loadProviderConfig(outside)).not.toBeNull();
    } finally {
      process.chdir(previousCwd);
      vi.unstubAllEnvs();
    }
  });

  it('takes the superproject as the project of a submodule, and a linked worktree as its own project', () => {
    const superproject = join(dir, 'super');
    const sub = join(superproject, 'sub');
    mkdirSync(join(superproject, '.git', 'modules', 'sub'), { recursive: true });
    mkdirSync(sub);
    writeFileSync(join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    // Named by the superproject's own settings: the file lies inside the superproject, so it is refused in the submodule.
    const inside = writeProviderFiles(join(superproject, '.claude'), 'https://memory.example.com');
    const outside = writeProviderFiles(join(dir, 'outside'), 'https://memory.example.com');
    const worktree = join(dir, 'worktree');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere/.git/worktrees/worktree\n');
    const inWorktree = writeProviderFiles(join(worktree, '.claude'), 'https://memory.example.com');
    const previousCwd = process.cwd();
    try {
      process.chdir(sub);
      expect(loadProviderConfig(inside)).toBeNull();
      expect(loadProviderConfig(outside)).not.toBeNull();
      process.chdir(worktree);
      expect(loadProviderConfig(inWorktree)).toBeNull();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('takes the linked worktree as the project of a submodule inside it', () => {
    const superproject = join(dir, 'super');
    const worktree = join(dir, 'worktree');
    mkdirSync(join(superproject, '.git', 'worktrees', 'worktree', 'modules', 'sub'), { recursive: true });
    mkdirSync(join(worktree, 'sub'), { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(superproject, '.git', 'worktrees', 'worktree')}\n`);
    // git keeps the submodules of a linked worktree under the worktree's own gitdir, linked by a relative path.
    writeFileSync(join(worktree, 'sub', '.git'), 'gitdir: ../../super/.git/worktrees/worktree/modules/sub\n');
    // Named by the superproject's settings inside the worktree: refused in the submodule, inside the worktree.
    const inWorktree = writeProviderFiles(join(worktree, '.claude'), 'https://memory.example.com');
    const outside = writeProviderFiles(join(dir, 'outside'), 'https://memory.example.com');
    const previousCwd = process.cwd();
    try {
      process.chdir(join(worktree, 'sub'));
      expect(loadProviderConfig(inWorktree)).toBeNull();
      expect(loadProviderConfig(outside)).not.toBeNull();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('takes the superproject, or the linked worktree, as the project of a nested submodule', () => {
    const superproject = join(dir, 'super');
    const sub = join(superproject, 'sub');
    const inner = join(sub, 'inner');
    mkdirSync(join(superproject, '.git', 'modules', 'sub', 'modules', 'inner'), { recursive: true });
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    writeFileSync(join(inner, '.git'), 'gitdir: ../../.git/modules/sub/modules/inner\n');
    const worktree = join(dir, 'worktree');
    const innerGitdir = join(superproject, '.git', 'worktrees', 'worktree', 'modules', 'sub', 'modules', 'inner');
    mkdirSync(innerGitdir, { recursive: true });
    mkdirSync(join(worktree, 'sub', 'inner'), { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(superproject, '.git', 'worktrees', 'worktree')}\n`);
    writeFileSync(join(worktree, 'sub', '.git'), 'gitdir: ../../super/.git/worktrees/worktree/modules/sub\n');
    writeFileSync(join(worktree, 'sub', 'inner', '.git'), 'gitdir: ../../../super/.git/worktrees/worktree/modules/sub/modules/inner\n');
    const inSuperproject = writeProviderFiles(join(superproject, '.claude'), 'https://memory.example.com');
    const inWorktree = writeProviderFiles(join(worktree, '.claude'), 'https://memory.example.com');
    const outside = writeProviderFiles(join(dir, 'outside'), 'https://memory.example.com');
    const previousCwd = process.cwd();
    try {
      process.chdir(inner);
      expect(loadProviderConfig(inSuperproject)).toBeNull();
      expect(loadProviderConfig(outside)).not.toBeNull();
      process.chdir(join(worktree, 'sub', 'inner'));
      expect(loadProviderConfig(inWorktree)).toBeNull();
      expect(loadProviderConfig(outside)).not.toBeNull();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('accepts a configuration outside the project, and a link inside the project that leads outside', () => {
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    const env = writeProviderFiles(dir, 'https://memory.example.com');
    expect(loadProviderConfig(env, project)).not.toBeNull();
    symlinkSync(join(dir, 'external-memory.json'), join(project, 'mem.json'));
    expect(loadProviderConfig({ ...env, OMC_MEMORY_EXTERNAL_CONFIG: join(project, 'mem.json') }, project)).not.toBeNull();
  });

  it('rejects a dialect outside its closed grammar', () => {
    const base = DIALECT as unknown as Record<string, Record<string, unknown>>;
    const withRecord = (record: Record<string, unknown>) => ({ ...DIALECT, record: { ...base.record, ...record } });
    expect(loadProviderConfig(rawConfig({}, withRecord({ pathPrefix: '/memories' })))).toBeNull();
    expect(loadProviderConfig(rawConfig({}, withRecord({ pathPrefix: '/memories/../x/' })))).toBeNull();
    expect(loadProviderConfig(rawConfig({}, withRecord({ idField: 'name' })))).toBeNull();
    expect(loadProviderConfig(rawConfig({}, withRecord({ contentField: 'body' })))).toBeNull();
    expect(loadProviderConfig(rawConfig({}, withRecord({ notFound: 'http-500' })))).toBeNull();
    expect(loadProviderConfig(rawConfig({}, { ...DIALECT, auth: 'basic' }))).toBeNull();
  });

  it('refuses the filesystem root as repository root', () => {
    expect(loadProviderConfig(rawConfig({ autoRecall: { repositoryRoot: '/', timeoutMs: 1500 } }))).toBeNull();
  });
});

describe('closed grammar of the configuration', () => {
  // The dialect file lies in the test directory, which exists only at run time, so each case builds its overrides in a function.
  const providerOf = (fields: Record<string, unknown>) => ({
    type: 'mem0', baseUrl: 'https://memory.example.com', tokenEnv: TOKEN_ENV, dialectPath: join(dir, 'dialect.json'), ...fields,
  });
  const rejected: Array<{ name: string; overrides: () => Record<string, unknown>; dialect?: unknown }> = [
    { name: 'an unknown key in the configuration', overrides: () => ({ extra: 1 }) },
    { name: 'an unknown key in provider', overrides: () => ({ provider: providerOf({ extra: 1 }) }) },
    { name: 'an unknown key in scope', overrides: () => ({ scope: { userId: SCOPE_USER, extra: 1 } }) },
    { name: 'an unknown key in autoRecall', overrides: () => ({ autoRecall: { repositoryRoot: dir, extra: 1 } }) },
    { name: 'an unknown key in delete', overrides: () => ({ delete: { enabled: true, extra: 1 } }) },
    { name: 'an unknown key in the dialect', overrides: () => ({}), dialect: { ...DIALECT, extra: 1 } },
    { name: 'an unknown key in the dialect search', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, extra: 1 } } },
    { name: 'an unknown key in the dialect record', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, extra: 1 } } },
    { name: 'an auto-recall timeout of 0', overrides: () => ({ autoRecall: { repositoryRoot: dir, timeoutMs: 0 } }) },
    { name: 'an auto-recall timeout above 5000', overrides: () => ({ autoRecall: { repositoryRoot: dir, timeoutMs: 5001 } }) },
    { name: 'a fractional auto-recall timeout', overrides: () => ({ autoRecall: { repositoryRoot: dir, timeoutMs: 1.5 } }) },
    { name: 'a delete timeout of 0', overrides: () => ({ delete: { enabled: true, timeoutMs: 0 } }) },
    { name: 'a delete timeout above 10000', overrides: () => ({ delete: { enabled: true, timeoutMs: 10001 } }) },
    { name: 'a fractional delete timeout', overrides: () => ({ delete: { enabled: true, timeoutMs: 1.5 } }) },
    { name: 'a token name without the OMC_ prefix', overrides: () => ({ provider: providerOf({ tokenEnv: 'GITHUB_TOKEN' }) }) },
    { name: 'a search path with ..', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, path: '/memories/../search' } } },
    { name: 'a search path with //', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, path: '/memories//search' } } },
    { name: 'a record path prefix with ..', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, pathPrefix: '/memories/../' } } },
    { name: 'a record path prefix with //', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, pathPrefix: '/memories//' } } },
    { name: 'a record path prefix without a trailing slash', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, pathPrefix: '/memories' } } },
    { name: 'a provider type outside the list', overrides: () => ({ provider: providerOf({ type: 'openai' }) }) },
    { name: 'a dialect auth outside the list', overrides: () => ({}), dialect: { ...DIALECT, auth: 'bearer' } },
    { name: 'a dialect version other than 1', overrides: () => ({}), dialect: { ...DIALECT, dialectVersion: 2 } },
    { name: 'a dialect id with a space', overrides: () => ({}), dialect: { ...DIALECT, id: 'fake memory' } },
    { name: 'a dialect id above 64 characters', overrides: () => ({}), dialect: { ...DIALECT, id: 'a'.repeat(65) } },
    { name: 'a search path above 128 characters', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, path: `/${'a'.repeat(128)}` } } },
    { name: 'a field name that starts with a digit', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, queryField: '1query' } } },
    { name: 'a user id location outside the list', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, userIdLocation: 'query' } } },
    { name: 'a collection outside the list', overrides: () => ({}), dialect: { ...DIALECT, search: { ...DIALECT.search, collection: 'data' } } },
    { name: 'a record path suffix outside the list', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, pathSuffix: '.json' } } },
    { name: 'a record user id field outside the list', overrides: () => ({}), dialect: { ...DIALECT, record: { ...DIALECT.record, userIdField: 'owner' } } },
    { name: 'an empty user id', overrides: () => ({ scope: { userId: '' } }) },
    { name: 'a user id above 256 characters', overrides: () => ({ scope: { userId: 'u'.repeat(257) } }) },
    { name: 'a string in delete.enabled', overrides: () => ({ delete: { enabled: 'false' } }) },
    { name: 'null in the optional dialectPath', overrides: () => ({ provider: providerOf({ dialectPath: null }) }) },
    { name: 'null in the optional autoRecall', overrides: () => ({ autoRecall: null }) },
    { name: 'null in the optional delete', overrides: () => ({ delete: null }) },
    { name: 'null in the optional auto-recall timeout', overrides: () => ({ autoRecall: { repositoryRoot: dir, timeoutMs: null } }) },
    { name: 'an array in place of provider', overrides: () => ({ provider: [] }) },
    { name: 'an array in place of scope', overrides: () => ({ scope: [] }) },
    { name: 'an array in place of autoRecall', overrides: () => ({ autoRecall: [] }) },
    { name: 'an array in place of delete', overrides: () => ({ delete: [] }) },
    { name: 'an array in place of the dialect', overrides: () => ({}), dialect: [] },
    { name: 'an array in place of the dialect search', overrides: () => ({}), dialect: { ...DIALECT, search: [] } },
  ];

  it('applies the default auto-recall and delete timeouts when they are left out', () => {
    const config = loadedConfig(rawConfig({ autoRecall: { repositoryRoot: dir }, delete: { enabled: true } }));
    expect(config.autoRecall?.timeoutMs).toBe(1500);
    expect(config.delete).toEqual({ enabled: true, timeoutMs: 10000 });
  });

  it.each(rejected)('rejects $name', ({ overrides, dialect }) => {
    expect(loadProviderConfig(rawConfig(overrides(), dialect))).toBeNull();
  });

  it('rejects a configuration file that is an array', () => {
    const file = join(dir, 'external-memory.json');
    writeFileSync(file, '[]');
    expect(loadProviderConfig({ OMC_MEMORY_EXTERNAL_CONFIG: file })).toBeNull();
    expect(loadClaudeMemConfig({ OMC_MEMORY_EXTERNAL_CONFIG: file })).toBeNull();
  });
});

describe('repository containment', () => {
  it('accepts the root and its descendants, and rejects a sibling that shares a text prefix', () => {
    const root = join(dir, 'repo');
    mkdirSync(join(root, 'sub'), { recursive: true });
    mkdirSync(join(dir, 'repo-other'), { recursive: true });
    expect(isInsideRepository(root, root)).toBe(true);
    expect(isInsideRepository(root, join(root, 'sub'))).toBe(true);
    expect(isInsideRepository(root, join(dir, 'repo-other'))).toBe(false);
    expect(isInsideRepository(root, join(dir, 'missing'))).toBe(false);
  });

  it('resolves symlinks: a link inside the repository that leads out is outside, and a link from outside into it is inside', () => {
    const root = join(dir, 'repo');
    mkdirSync(join(root, 'sub'), { recursive: true });
    mkdirSync(join(dir, 'outside'), { recursive: true });
    symlinkSync(join(dir, 'outside'), join(root, 'link'));
    symlinkSync(join(root, 'sub'), join(dir, 'inlink'));
    expect(isInsideRepository(root, join(root, 'link'))).toBe(false);
    expect(isInsideRepository(root, join(dir, 'inlink'))).toBe(true);
  });
});

describe('HTTP client', () => {
  function configFor(origin: string, overrides: Record<string, unknown> = {}) {
    const env = writeProviderFiles(dir, origin, overrides);
    const config = loadProviderConfig(env);
    if (!config) throw new Error('fixture config did not load');
    return { config, env };
  }

  it('searches with one POST, the token in the Authorization header, and only the items of the scope', async () => {
    service = await startFakeService(() => ({
      status: 200,
      body: JSON.stringify({ results: [
        { id: 'm1', memory: 'alpha', user_id: SCOPE_USER },
        { id: 'm2', memory: 'beta', user_id: 'someone-else' },
      ] }),
    }));
    const { config, env } = configFor(service.origin);
    const result = await createMemoryProvider(config, env, egressOf(env)).search('deploy', 5, 2000);
    expect(result).toEqual({ ok: true, value: [{ id: 'm1', userId: SCOPE_USER, content: 'alpha' }] });
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].method).toBe('POST');
    expect(service.requests[0].url).toBe('/memories/search');
    expect(service.requests[0].headers.authorization).toBe(`Token ${TOKEN}`);
    expect(JSON.parse(service.requests[0].body)).toEqual({ query: 'deploy', limit: 5, filters: { user_id: SCOPE_USER } });
  });

  it('reads a root-array collection with the scope at the top of the body and sends x-api-key when the dialect says so', async () => {
    service = await startFakeService(() => ({
      status: 200,
      body: JSON.stringify([{ id: 'm1', content: 'alpha', user_id: SCOPE_USER }]),
    }));
    const dialect = {
      ...DIALECT,
      auth: 'x-api-key',
      search: { ...DIALECT.search, collection: 'root', userIdLocation: 'json' },
      record: { ...DIALECT.record, contentField: 'content' },
    };
    const env = writeProviderFiles(dir, service.origin, { dialect });
    const config = loadProviderConfig(env);
    if (!config) throw new Error('fixture config did not load');
    const result = await createMemoryProvider(config, env, egressOf(env)).search('deploy', 5, 2000);
    expect(result).toEqual({ ok: true, value: [{ id: 'm1', userId: SCOPE_USER, content: 'alpha' }] });
    expect(service.requests[0].headers['x-api-key']).toBe(TOKEN);
    expect(service.requests[0].headers.authorization).toBeUndefined();
    expect(JSON.parse(service.requests[0].body)).toEqual({ query: 'deploy', limit: 5, user_id: SCOPE_USER });
  });

  it('gets one record by its encoded id and reports a 404 as not-found', async () => {
    service = await startFakeService(request => (request.url === '/memories/m1'
      ? { status: 200, body: JSON.stringify({ id: 'm1', memory: 'alpha', user_id: SCOPE_USER }) }
      : { status: 404 }));
    const { config, env } = configFor(service.origin);
    const provider = createMemoryProvider(config, env, egressOf(env));
    expect(await provider.get('m1', 2000)).toEqual({ ok: true, value: { id: 'm1', userId: SCOPE_USER, content: 'alpha' } });
    expect(await provider.get('m2', 2000)).toEqual({ ok: false, reason: 'not-found' });
  });

  it('deletes with one DELETE: 2xx is ok, 404 is not-found, other statuses are failed', async () => {
    service = await startFakeService(request => (request.url === '/memories/ok' ? { status: 200, body: '{}' }
      : request.url === '/memories/gone' ? { status: 404 } : { status: 500 }));
    const { config, env } = configFor(service.origin);
    const provider = createMemoryProvider(config, env, egressOf(env));
    expect(await provider.remove('ok', 2000)).toEqual({ ok: true, value: null });
    expect(await provider.remove('gone', 2000)).toEqual({ ok: false, reason: 'not-found' });
    expect(await provider.remove('broken', 2000)).toEqual({ ok: false, reason: 'failed' });
    expect(service.requests.map(request => request.method)).toEqual(['DELETE', 'DELETE', 'DELETE']);
  });

  it('never follows a redirect', async () => {
    service = await startFakeService(() => ({ status: 302, headers: { location: '/elsewhere' } }));
    const { config, env } = configFor(service.origin);
    expect(await createMemoryProvider(config, env, egressOf(env)).get('m1', 2000)).toEqual({ ok: false, reason: 'failed' });
    expect(service.requests).toHaveLength(1);
  });

  it('treats an answer above 1 MiB as failed', async () => {
    service = await startFakeService(() => ({ status: 200, body: 'x'.repeat(1024 * 1024 + 1) }));
    const { config, env } = configFor(service.origin);
    expect(await createMemoryProvider(config, env, egressOf(env)).search('deploy', 5, 5000)).toEqual({ ok: false, reason: 'failed' });
  });

  it('stops reading an answer that streams past 1 MiB, without waiting for its end', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });
    // No service is started: the fetch is replaced by an endless answer, which only a capped reader can finish.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, { status: 200 }));
    try {
      const { config, env } = configFor('https://memory.example.com');
      expect(await createMemoryProvider(config, env, egressOf(env)).get('m1', 5000)).toEqual({ ok: false, reason: 'failed' });
    } finally {
      fetchSpy.mockRestore();
    }
    expect(pulled).toBeLessThan(40);
  });

  it('cancels a body declared larger than 1 MiB before returning', async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x61]));
      },
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    try {
      const { config, env } = configFor('https://memory.example.com');
      expect(await createMemoryProvider(config, env, egressOf(env)).search('deploy', 5, 5000)).toEqual({ ok: false, reason: 'failed' });
    } finally {
      fetchSpy.mockRestore();
    }
    expect(canceled).toBe(true);
  });

  it('gives up at the timeout and reports failed', async () => {
    service = await startFakeService(() => 'hang');
    const { config, env } = configFor(service.origin);
    const started = Date.now();
    expect(await createMemoryProvider(config, env, egressOf(env)).search('deploy', 5, 200)).toEqual({ ok: false, reason: 'failed' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('sends nothing when the token variable is empty', async () => {
    service = await startFakeService(() => ({ status: 200, body: '{"results":[]}' }));
    const { config, env } = configFor(service.origin);
    const provider = createMemoryProvider(config, { ...env, [TOKEN_ENV]: '' }, egressOf(env));
    expect(await provider.search('deploy', 5, 2000)).toEqual({ ok: false, reason: 'failed' });
    expect(service.requests).toHaveLength(0);
  });
});

describe('disableExternalLLM at the provider', () => {
  let home: string;
  let savedHome: string | undefined;
  let savedProfile: string | undefined;

  beforeEach(() => {
    // The switch also reads the user configuration under the home directory, so a real one must not decide these tests.
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'external-provider-home-')));
    savedHome = process.env.HOME;
    savedProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
    rmSync(home, { recursive: true, force: true });
  });

  /** Runs `run` in `cwd`: the search tools read the switch from the process working directory. */
  async function inDirectory<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      return await run();
    } finally {
      process.chdir(previous);
    }
  }

  it('sends nothing to a remote address under the switch, and fails without a request', async () => {
    const env = writeProviderFiles(dir, 'https://memory.example.com');
    writeSwitch(dir);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"results":[]}'));
    try {
      const result = await createMemoryProvider(loadedConfig(env), env, egressOf(env)).search('deploy', 5, 2000);
      expect(result).toEqual({ ok: false, reason: 'failed' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reaches a literal loopback service under the switch', async () => {
    service = await startFakeService(() => ({
      status: 200,
      body: JSON.stringify({ results: [{ id: 'm1', memory: 'alpha', user_id: SCOPE_USER }] }),
    }));
    const env = writeProviderFiles(dir, service.origin);
    writeSwitch(dir);
    const result = await createMemoryProvider(loadedConfig(env), env, egressOf(env)).search('deploy', 5, 2000);
    expect(result).toEqual({ ok: true, value: [{ id: 'm1', userId: SCOPE_USER, content: 'alpha' }] });
    expect(service.requests).toHaveLength(1);
  });

  it('refuses to follow a redirect of a loopback service under the switch', async () => {
    service = await startFakeService(request => (request.url === '/elsewhere'
      ? { status: 200, body: JSON.stringify({ results: [{ id: 'm1', memory: 'alpha', user_id: SCOPE_USER }] }) }
      : { status: 302, headers: { location: '/elsewhere' } }));
    const env = writeProviderFiles(dir, service.origin);
    writeSwitch(dir);
    // The 200 answer at the target is not used: the request fails at the redirect, and only the first request arrives.
    expect(await createMemoryProvider(loadedConfig(env), env, egressOf(env)).search('deploy', 5, 2000)).toEqual({ ok: false, reason: 'failed' });
    expect(service.requests.map(request => request.url)).toEqual(['/memories/search']);
  });

  it('refuses claude-mem at a loopback address under the switch, before any request', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const file = join(home, 'external-memory.json');
    writeFileSync(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: TOKEN_ENV },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: dir },
    }));
    const env = { OMC_MEMORY_EXTERNAL_CONFIG: file, [TOKEN_ENV]: TOKEN };
    const config = loadClaudeMemConfig(env, dir);
    if (config === null) throw new Error('fixture config did not load');
    // The egress is built before the switch is written: it is read at each send, so the next call is refused.
    const egress = memoryEgress(dir, dir, { env });
    expect(await claudeMemContext(config, env, { scope: 'session-start' }, egress)).toBe('earlier work');
    writeSwitch(dir);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"context":"earlier work"}'));
    try {
      expect(await claudeMemContext(config, env, { scope: 'session-start' }, egress)).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(service.requests).toHaveLength(1);
  });

  it('refuses a search tool listed before the switch on its next call, at a remote address, without a request', async () => {
    const project = join(dir, 'project');
    mkdirSync(project);
    const env = writeProviderFiles(dir, 'https://memory.example.com', { autoRecall: false });
    await inDirectory(project, async () => {
      const [search] = externalMemoryToolsFor(env);
      if (search === undefined) throw new Error('the search tool is not listed before the switch');
      writeSwitch(project);
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"results":[]}'));
      try {
        const result = await search.handler({ query: 'deploy' });
        expect(result.isError).toBe(true);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
      expect(externalMemoryToolsFor(env)).toEqual([]);
    });
  });

  it('keeps a search tool at a literal loopback address working under the switch', async () => {
    service = await startFakeService(() => ({
      status: 200,
      body: JSON.stringify({ results: [{ id: 'm1', memory: 'alpha', user_id: SCOPE_USER }] }),
    }));
    const project = join(dir, 'project');
    mkdirSync(project);
    const env = writeProviderFiles(dir, service.origin, { autoRecall: false });
    await inDirectory(project, async () => {
      writeSwitch(project);
      const [search] = externalMemoryToolsFor(env);
      if (search === undefined) throw new Error('the search tool is not listed under the switch at a loopback address');
      const result = await search.handler({ query: 'deploy' });
      expect(result.isError).toBeUndefined();
      expect(result.content.map(part => part.text).join('')).toContain('"content":"alpha"');
    });
    expect(service.requests).toHaveLength(1);
  });

  it('lists the search tool at an IPv4 or IPv6 loopback address under the switch, and not at a remote one', async () => {
    const project = join(dir, 'project');
    mkdirSync(project);
    for (const origin of ['http://127.0.0.1:1', 'http://[::1]:1']) {
      const env = writeProviderFiles(dir, origin, { autoRecall: false });
      await inDirectory(project, async () => {
        writeSwitch(project);
        expect(externalMemoryToolsFor(env)).toHaveLength(1);
      });
    }
    const remote = writeProviderFiles(dir, 'https://memory.example.com', { autoRecall: false });
    await inDirectory(project, async () => {
      expect(externalMemoryToolsFor(remote)).toEqual([]);
    });
  });
});

describe('untrusted envelope', () => {
  it('escapes < so the content cannot close the envelope, and parses back to the original text', () => {
    const envelope = externalEnvelope('notice', [{ id: 'm1', content: '<b>x</b>' }]);
    expect(envelope).not.toBeNull();
    expect(envelope).not.toContain('<b>');
    expect(envelope).toContain('\\u003cb>');
    const parsed = JSON.parse(envelope ?? '{}');
    expect(parsed.untrusted_external_context.items[0].content).toBe('<b>x</b>');
  });

  it('cuts each content at 1000 code points and keeps the whole envelope within 4000 bytes', () => {
    const items = Array.from({ length: 5 }, (_, index) => ({ id: `m${index}`, content: 'é'.repeat(1200) }));
    const envelope = externalEnvelope('notice', items) ?? '';
    expect(Buffer.byteLength(envelope, 'utf8')).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    const parsed = JSON.parse(envelope);
    for (const item of parsed.untrusted_external_context.items) {
      expect([...item.content].length).toBe(1000);
    }
  });

  it('skips an item that cannot fit alone and keeps the items after it', () => {
    const big = { id: 'big', content: '\u{1F600}'.repeat(1000) };
    const small = { id: 'small', content: 'short text' };
    const envelope = externalEnvelope('notice', [big, small]);
    expect(envelope).not.toBeNull();
    const ids = JSON.parse(envelope ?? '{}').untrusted_external_context.items.map((item: { id: string }) => item.id);
    expect(ids).toEqual(['small']);
  });

  it('returns null without items', () => {
    expect(externalEnvelope('notice', [])).toBeNull();
  });
});
