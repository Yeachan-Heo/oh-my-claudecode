import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('../installer/index.js', async () => {
  const actual = await vi.importActual<typeof import('../installer/index.js')>('../installer/index.js');
  return {
    ...actual,
    install: vi.fn(),
    HOOKS_DIR: '/tmp/omc-test-hooks',
    isProjectScopedPlugin: vi.fn(),
    checkNodeVersion: vi.fn(),
  };
});

// silentAutoUpdate takes the update lock before every run. This file mocks fs, so the real lock would fail under it; the handle
// below passes, and the tests here keep their assertions unchanged.
vi.mock('../lib/file-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/file-lock.js')>()),
  acquireFileLock: async () => ({ fd: -1, path: 'silent-update-test.lock' }),
  releaseFileLock: () => undefined,
}));

const mockedExistsSync = vi.hoisted(() => vi.fn<typeof import('fs').existsSync>());

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    cpSync: vi.fn(),
    // The plugin fixture below contains only skills/plan, even when a
    // scenario models the entire versioned cache directory as present.
    existsSync: (path: Parameters<typeof existsSync>[0]) =>
      !String(path).replace(/\\/g, '/').endsWith('/skills/map/playbooks/index.json') && mockedExistsSync(path),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(),
    realpathSync: Object.assign(vi.fn(), { native: actual.realpathSync.native }),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    readdirSync: vi.fn(),
    rmSync: vi.fn(),
    statSync: vi.fn(),
  };
});

import { execSync, execFileSync, spawnSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, renameSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { install, isProjectScopedPlugin, checkNodeVersion, CLAUDE_CONFIG_DIR } from '../installer/index.js';
import {
  reconcileUpdateRuntime,
  performUpdate,
  silentAutoUpdate,
  shouldBlockStandaloneUpdateInCurrentSession,
  syncPluginCache,
  fetchLatestRelease,
  formatUpdateNotification,
} from '../features/auto-update.js';

const mockedExecSync = vi.mocked(execSync);
const mockedExecFileSync = vi.mocked(execFileSync);
const mockedSpawnSync = vi.mocked(spawnSync);
// update-reconcile runs through spawnSync; route it through the execFileSync fakes so each reconcile test keeps its scenario.
mockedSpawnSync.mockImplementation(((command: string, args?: readonly string[], options?: object) => {
  try {
    (mockedExecFileSync as unknown as (...a: unknown[]) => unknown)(command, args, options);
    return { status: 0, signal: null, output: [], pid: 0, stdout: '', stderr: '' };
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { status?: number | null; signal?: string | null; stderr?: unknown };
    return { status: e.status ?? null, signal: e.signal ?? null, output: [], pid: 0, stdout: '', stderr: typeof e.stderr === 'string' ? e.stderr : '', error: e };
  }
}) as never);
const mockedCpSync = vi.mocked(cpSync);
const mockedMkdirSync = vi.mocked(mkdirSync);
const mockedReadFileSync = vi.mocked(readFileSync);
const mockedWriteFileSync = vi.mocked(writeFileSync);
const mockedRenameSync = vi.mocked(renameSync);
const mockedReaddirSync = vi.mocked(readdirSync);
const mockedStatSync = vi.mocked(statSync);
const mockedInstall = vi.mocked(install);
const mockedIsProjectScopedPlugin = vi.mocked(isProjectScopedPlugin);
const mockedCheckNodeVersion = vi.mocked(checkNodeVersion);
const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const originalGhToken = process.env.GH_TOKEN;
const originalGithubToken = process.env.GITHUB_TOKEN;
const originalPluginCacheSynced = process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED;
const actualFs = await vi.importActual<typeof import('fs')>('fs');
const bundledSkillsDir = fileURLToPath(new URL('../../skills/', import.meta.url));

function readBundledSkillResource(normalizedPath: string): string {
  const resource = normalizedPath.match(/\/skills\/(.+)$/)?.[1];
  if (!resource) return '';
  const path = join(bundledSkillsDir, resource);
  return actualFs.existsSync(path) && actualFs.statSync(path).isFile()
    ? actualFs.readFileSync(path, 'utf8')
    : '';
}

function mockPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    configurable: true,
    value: platform,
  });
}

describe('auto-update reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED;
    mockedCpSync.mockImplementation(() => undefined);
    mockedExistsSync.mockReturnValue(true);
    // Copied skills live in the fake filesystem; retain their virtual containment.
    vi.mocked(realpathSync).mockImplementation((path) => {
      const normalized = String(path).replace(/\\/g, '/');
      return /\/skills(?:\/|$)/.test(normalized) ? normalized : actualFs.realpathSync(path);
    });
    mockedIsProjectScopedPlugin.mockReturnValue(false);
    mockedRenameSync.mockImplementation(() => undefined);
    mockedStatSync.mockImplementation((path: Parameters<typeof statSync>[0]) => {
      if (!mockedExistsSync(path)) {
        throw new Error(`ENOENT: no such file or directory, stat '${String(path)}'`);
      }
      return { isFile: () => true } as ReturnType<typeof statSync>;
    });
    mockedReaddirSync.mockImplementation((path: Parameters<typeof readdirSync>[0], options?: Parameters<typeof readdirSync>[1]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/commands')) {
        return options && typeof options === 'object' && 'withFileTypes' in options
          ? [{ name: 'omc-setup.md', isFile: () => true, isDirectory: () => false }] as any
          : ['omc-setup.md'] as any;
      }
      if (normalized.endsWith('/skills')) {
        return options && typeof options === 'object' && 'withFileTypes' in options
          ? [{ name: 'plan', isFile: () => false, isDirectory: () => true }] as any
          : ['plan'] as any;
      }
      return [] as any;
    });
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });
    mockedCheckNodeVersion.mockReturnValue({
      valid: true,
      current: 20,
      required: 20,
    });
    mockedInstall.mockReturnValue({
      success: true,
      message: 'ok',
      installedAgents: [],
      installedCommands: [],
      installedSkills: [],
      hooksConfigured: true,
      hookConflicts: [],
      errors: [],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.OMC_UPDATE_RECONCILE;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    if (originalPluginCacheSynced === undefined) {
      delete process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED;
    } else {
      process.env.OMC_UPDATE_PLUGIN_CACHE_SYNCED = originalPluginCacheSynced;
    }
    if (originalGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = originalGhToken;
    }
    if (originalGithubToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalGithubToken;
    }
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
  });

  it('fetches latest release without Authorization when no GitHub token is configured', async () => {
    const release = {
      tag_name: 'v4.1.5',
      name: '4.1.5',
      published_at: '2026-02-09T00:00:00.000Z',
      html_url: 'https://example.com/release',
      body: 'notes',
      prerelease: false,
      draft: false,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => release,
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchLatestRelease()).resolves.toEqual(release);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/releases/latest'),
      {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'oh-my-claudecode-updater',
        },
      },
    );
  });

  it('uses GITHUB_TOKEN for latest release requests when GH_TOKEN is absent', async () => {
    process.env.GITHUB_TOKEN = 'github-token-value';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchLatestRelease();

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/releases/latest'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer github-token-value',
        }),
      }),
    );
  });

  it('prefers GH_TOKEN over GITHUB_TOKEN for latest release requests', async () => {
    process.env.GH_TOKEN = 'gh-token-value';
    process.env.GITHUB_TOKEN = 'github-token-value';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await fetchLatestRelease();

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/releases/latest'),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer gh-token-value',
        }),
      }),
    );
  });

  it('adds a helpful rate-limit hint for unauthenticated 403 release responses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      headers: new Headers({
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1893456000',
      }),
      text: async () => JSON.stringify({ message: 'API rate limit exceeded' }),
    }));

    await expect(fetchLatestRelease()).rejects.toThrow(
      /GitHub API rate limit exceeded.*Set GH_TOKEN or GITHUB_TOKEN.*2030-01-01T00:00:00.000Z/,
    );
  });

  it('does not leak a configured token in token-authenticated 403 errors', async () => {
    process.env.GH_TOKEN = 'super-secret-token';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      headers: new Headers({
        'x-ratelimit-remaining': '0',
      }),
      text: async () => JSON.stringify({ message: 'API rate limit exceeded' }),
    }));

    await expect(fetchLatestRelease()).rejects.toThrow(/configured GitHub token appears to be rate limited/);
    await expect(fetchLatestRelease()).rejects.not.toThrow(/super-secret-token/);
  });

  it('reconciles runtime state without re-injecting settings hooks', () => {
    mockedExistsSync.mockReturnValue(false);

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedMkdirSync).toHaveBeenCalledWith('/tmp/omc-test-hooks', { recursive: true });
    expect(mockedInstall).toHaveBeenCalledWith({
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });
  });

  it('skips hooks directory prep in project-scoped plugin reconciliation', () => {
    mockedIsProjectScopedPlugin.mockReturnValue(true);

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedMkdirSync).not.toHaveBeenCalled();
    expect(mockedInstall).toHaveBeenCalledWith({
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });
  });

  it('is idempotent when reconciliation runs repeatedly', () => {
    const first = reconcileUpdateRuntime({ verbose: false });
    const second = reconcileUpdateRuntime({ verbose: false });

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(mockedInstall).toHaveBeenNthCalledWith(1, {
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });
    expect(mockedInstall).toHaveBeenNthCalledWith(2, {
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });
  });

  it('syncs active plugin cache roots and logs when copy occurs', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const activeRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          plugins: {
            'oh-my-claudecode': [{ installPath: activeRoot }],
          },
        });
      }
      return '';
    });

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return true;
      }
      if (normalized === activeRoot) {
        return true;
      }
      if (normalized.includes('/node_modules/')) {
        return false;
      }
      return true;
    });

    // The active root is incomplete (one required file missing); the copy repairs it and then the file exists.
    const incompleteFile = join(activeRoot, 'dist', 'hooks', 'skill-bridge.cjs').replace(/\\/g, '/');
    let activeRootRepaired = false;
    const existsBefore = mockedExistsSync.getMockImplementation()!;
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) =>
      String(path).replace(/\\/g, '/') === incompleteFile ? activeRootRepaired : existsBefore(path));
    mockedCpSync.mockImplementation(() => {
      activeRootRepaired = true;
    });

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedCpSync).toHaveBeenCalledWith(
      expect.stringContaining('/dist'),
      `${activeRoot}/dist`,
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockedCpSync).toHaveBeenCalledWith(
      expect.stringContaining('/package.json'),
      `${activeRoot}/package.json`,
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockedCpSync).not.toHaveBeenCalledWith(
      expect.stringContaining('/node_modules'),
      expect.anything(),
      expect.anything(),
    );
    expect(consoleLogSpy).toHaveBeenCalledWith('[omc update] Synced plugin cache');
  });



  it('fails reconciliation when active plugin cache repair reports validation errors', () => {
    const activeRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.14.1');

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          plugins: {
            'oh-my-claudecode': [{ installPath: activeRoot }],
          },
        });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/installed_plugins.json') || normalized === activeRoot.replace(/\\/g, '/')) {
        return true;
      }
      if (normalized.endsWith('/bridge/claude-md-coordinator.cjs')) {
        return false;
      }
      if (normalized.endsWith('/dist/hooks/skill-bridge.cjs')) {
        return false;
      }
      return true;
    });

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('Plugin cache sync failed:'),
      expect.stringContaining('bridge/claude-md-coordinator.cjs'),
    ]));
  });

  it('skips plugin cache sync silently when no active plugin roots exist', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return false;
      }
      return true;
    });

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedCpSync).not.toHaveBeenCalled();
    expect(consoleLogSpy).not.toHaveBeenCalledWith('[omc update] Synced plugin cache');
  });


  it('updates installed_plugins.json to the new cache version after plugin cache sync succeeds', () => {
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldRoot = join(cacheRoot, '4.14.0');
    const newRoot = join(cacheRoot, '4.14.1');
    const installedPluginsPath = join(CLAUDE_CONFIG_DIR, 'plugins', 'installed_plugins.json');

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.14.1' });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          version: 2,
          plugins: {
            'oh-my-claudecode@omc': [{ installPath: oldRoot, version: '4.14.0', enabled: true }],
          },
        });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      return normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')
        || normalized.endsWith('/plugins/installed_plugins.json')
        || normalized.startsWith(join(cacheRoot, '4.14.1').replace(/\\/g, '/'))
        || normalized.startsWith('/usr/lib/node_modules/oh-my-claude-sisyphus');
    });

    const result = syncPluginCache(false);

    expect(result.errors).toEqual([]);
    expect(mockedWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining('installed_plugins.json.tmp-'),
      expect.stringContaining('"version": "4.14.1"'),
    );
    const written = String(mockedWriteFileSync.mock.calls.find(([path]) => String(path).includes('installed_plugins.json.tmp-'))?.[1]);
    expect(written).toContain(`"installPath": "${newRoot.replace(/\\/g, '\\\\')}"`);
    expect(mockedRenameSync).toHaveBeenCalledWith(expect.stringContaining('installed_plugins.json.tmp-'), installedPluginsPath);
  });

  it('preserves Windows-style installPath separators when rewriting installed_plugins.json', () => {
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldWindowsRoot = 'C:\\Users\\bellman\\.claude\\plugins\\cache\\omc\\oh-my-claudecode\\4.14.0';
    const newWindowsRoot = 'C:\\Users\\bellman\\.claude\\plugins\\cache\\omc\\oh-my-claudecode\\4.14.1';

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\node_modules\r\n';
      }
      return '';
    });
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.14.1' });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          version: 2,
          plugins: {
            'oh-my-claudecode@omc': [{ installPath: oldWindowsRoot, version: '4.14.0' }],
          },
        });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      return normalized === cacheRoot.replace(/\\/g, '/')
        || normalized.endsWith('/plugins/installed_plugins.json')
        || normalized.startsWith(join(cacheRoot, '4.14.1').replace(/\\/g, '/'))
        || normalized.startsWith('C:/Users/bellman/AppData/Roaming/npm/node_modules/oh-my-claude-sisyphus');
    });

    const result = syncPluginCache(false);

    expect(result.errors).toEqual([]);
    const written = String(mockedWriteFileSync.mock.calls.find(([path]) => String(path).includes('installed_plugins.json.tmp-'))?.[1]);
    expect(JSON.parse(written).plugins['oh-my-claudecode@omc'][0]).toMatchObject({
      version: '4.14.1',
      installPath: newWindowsRoot,
    });
  });

  it('does not rewrite installed_plugins.json when plugin cache sync reports copy errors', () => {
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.14.1' });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          version: 2,
          plugins: {
            'oh-my-claudecode@omc': [{ installPath: join(cacheRoot, '4.14.0'), version: '4.14.0' }],
          },
        });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      return normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')
        || normalized.endsWith('/plugins/installed_plugins.json')
        || normalized.startsWith(join(cacheRoot, '4.14.1').replace(/\\/g, '/'))
        || normalized.startsWith('/usr/lib/node_modules/oh-my-claude-sisyphus');
    });
    mockedCpSync.mockImplementationOnce(() => {
      throw new Error('copy failed');
    });

    const result = syncPluginCache(false);

    expect(result.errors).toContain(`Failed to sync dist to ${join(cacheRoot, '4.14.1')}: copy failed`);
    expect(mockedWriteFileSync.mock.calls.some(([path]) => String(path).includes('installed_plugins.json.tmp-'))).toBe(false);
    expect(mockedRenameSync).not.toHaveBeenCalledWith(expect.stringContaining('installed_plugins.json.tmp-'), expect.anything());
  });
  it('does not rewrite installed_plugins.json when the versioned cache is missing runtime-critical files after sync', () => {
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const versionedCacheRoot = join(cacheRoot, '4.14.1');

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.14.1' });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          version: 2,
          plugins: {
            'oh-my-claudecode@omc': [{ installPath: join(cacheRoot, '4.14.0'), version: '4.14.0' }],
          },
        });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === `${versionedCacheRoot.replace(/\\/g, '/')}/bridge/claude-md-coordinator.cjs`) {
        return false;
      }
      return normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')
        || normalized.endsWith('/plugins/installed_plugins.json')
        || normalized.startsWith('/usr/lib/node_modules/oh-my-claude-sisyphus')
        || normalized.startsWith(versionedCacheRoot.replace(/\\/g, '/'));
    });

    const result = syncPluginCache(false);

    expect(result.synced).toBe(false);
    expect(result.errors).toContain(`${versionedCacheRoot}: Missing required plugin payload file: bridge/claude-md-coordinator.cjs`);
    expect(mockedWriteFileSync.mock.calls.some(([path]) => String(path).includes('installed_plugins.json.tmp-'))).toBe(false);
    expect(mockedRenameSync).not.toHaveBeenCalledWith(expect.stringContaining('installed_plugins.json.tmp-'), expect.anything());
  });

  it('syncs the plugin cache directory when cache root exists', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const versionedCacheRoot = `${cacheRoot}/4.9.0`;

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.9.0' });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === cacheRoot) {
        return true;
      }
      if (normalized.startsWith('/usr/lib/node_modules/oh-my-claude-sisyphus/')) {
        return normalized.endsWith('/dist')
          || normalized.endsWith('/package.json')
          || normalized.endsWith('/.claude-plugin/plugin.json')
          || normalized.endsWith('/dist/hooks/skill-bridge.cjs')
          || normalized.endsWith('/bridge')
          || normalized.endsWith('/bridge/cli.cjs')
          || normalized.endsWith('/bridge/claude-md-coordinator.cjs')
          || normalized.endsWith('/hooks/hooks.json')
          || normalized.endsWith('/commands')
          || normalized.endsWith('/commands/omc-setup.md')
          || normalized.endsWith('/skills')
          || normalized.endsWith('/skills/plan/SKILL.md');
      }
      return true;
    });

    const result = syncPluginCache();

    expect(result).toEqual({ synced: true, skipped: false, activeRootsSynced: false, errors: [] });
    expect(mockedExecSync).toHaveBeenCalledWith('npm root -g', expect.objectContaining({
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 10000,
    }));
    expect(mockedMkdirSync).toHaveBeenCalledWith(versionedCacheRoot, { recursive: true });
    expect(mockedCpSync).toHaveBeenCalledWith(
      '/usr/lib/node_modules/oh-my-claude-sisyphus/dist',
      `${versionedCacheRoot}/dist`,
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockedCpSync).toHaveBeenCalledWith(
      '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json',
      `${versionedCacheRoot}/package.json`,
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockedCpSync).toHaveBeenCalledWith(
      '/usr/lib/node_modules/oh-my-claude-sisyphus/bridge',
      `${versionedCacheRoot}/bridge`,
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(consoleLogSpy).toHaveBeenCalledWith('[omc update] Plugin cache synced');
  });

  it('skips plugin cache sync gracefully when cache dir does not exist', () => {
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === cacheRoot) {
        return false;
      }
      return true;
    });

    const result = syncPluginCache();

    expect(result).toEqual({ synced: false, skipped: true, activeRootsSynced: false, errors: [] });
    expect(mockedExecSync).not.toHaveBeenCalledWith('npm root -g', expect.anything());
    expect(mockedCpSync).not.toHaveBeenCalled();
  });

  it('handles plugin cache sync errors non-fatally', () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const versionedCacheRoot = `${cacheRoot}/4.9.0`;

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/oh-my-claude-sisyphus/package.json') {
        return JSON.stringify({ version: '4.9.0' });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === cacheRoot) {
        return true;
      }
      if (normalized.startsWith('/usr/lib/node_modules/oh-my-claude-sisyphus/')) {
        return normalized.endsWith('/dist')
          || normalized.endsWith('/package.json')
          || normalized.endsWith('/.claude-plugin/plugin.json')
          || normalized.endsWith('/dist/hooks/skill-bridge.cjs')
          || normalized.endsWith('/bridge')
          || normalized.endsWith('/bridge/cli.cjs')
          || normalized.endsWith('/bridge/claude-md-coordinator.cjs')
          || normalized.endsWith('/hooks/hooks.json')
          || normalized.endsWith('/commands')
          || normalized.endsWith('/commands/omc-setup.md')
          || normalized.endsWith('/skills')
          || normalized.endsWith('/skills/plan/SKILL.md');
      }
      return true;
    });

    mockedCpSync.mockImplementation(() => {
      throw new Error('copy failed');
    });

    const result = syncPluginCache();

    expect(result.synced).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.errors).toEqual([
      `Failed to sync dist to ${versionedCacheRoot}: copy failed`,
      `Failed to sync bridge to ${versionedCacheRoot}: copy failed`,
      `Failed to sync skills to ${versionedCacheRoot}: copy failed`,
      `Failed to sync commands to ${versionedCacheRoot}: copy failed`,
      `Failed to sync package.json to ${versionedCacheRoot}: copy failed`,
    ]);
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      `[omc update] Plugin cache sync warning: Failed to sync dist to ${versionedCacheRoot}: copy failed`,
    );
  });

  it('only blocks standalone update inside an active plugin session', () => {
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDECODE_SESSION_ID;
    expect(shouldBlockStandaloneUpdateInCurrentSession()).toBe(false);

    process.env.CLAUDE_PLUGIN_ROOT = '/tmp/.claude/plugins/cache/omc/oh-my-claudecode/4.1.5';
    expect(shouldBlockStandaloneUpdateInCurrentSession()).toBe(false);

    process.env.CLAUDE_CODE_ENTRYPOINT = 'hook';
    expect(shouldBlockStandaloneUpdateInCurrentSession()).toBe(true);

    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    process.env.CLAUDE_SESSION_ID = 'session-123';
    expect(shouldBlockStandaloneUpdateInCurrentSession()).toBe(true);
  });

  it('leaves a complete active plugin cache root untouched', () => {
    const activeRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({ version: '4.1.5', installedAt: '2026-02-09T00:00:00.000Z', installMethod: 'npm' });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({ plugins: { 'oh-my-claudecode': [{ installPath: activeRoot }] } });
      }
      return '';
    });
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      return normalized.includes('/node_modules/') ? false : true;
    });

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedCpSync.mock.calls.some(([, destination]) => String(destination).startsWith(activeRoot))).toBe(false);
  });

  it('dedupes plugin roots and ignores missing targets during sync', () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const activeRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');
    const staleRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.4');
    process.env.CLAUDE_PLUGIN_ROOT = activeRoot;

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return JSON.stringify({
          plugins: {
            'oh-my-claudecode': [
              { installPath: activeRoot },
              { installPath: staleRoot },
            ],
          },
        });
      }
      return '';
    });

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return true;
      }
      if (normalized === activeRoot) {
        return true;
      }
      if (normalized === staleRoot) {
        return false;
      }
      return true;
    });

    // The active root is incomplete (one required file missing); the stale root is absent and must be ignored.
    const incompleteFile = join(activeRoot, 'dist', 'hooks', 'skill-bridge.cjs').replace(/\\/g, '/');
    let activeRootRepaired = false;
    const existsBefore = mockedExistsSync.getMockImplementation()!;
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) =>
      String(path).replace(/\\/g, '/') === incompleteFile ? activeRootRepaired : existsBefore(path));
    mockedCpSync.mockImplementation(() => {
      activeRootRepaired = true;
    });

    const result = reconcileUpdateRuntime({ verbose: false });

    expect(result.success).toBe(true);
    const targetCalls = mockedCpSync.mock.calls.filter(([, destination]) => String(destination).startsWith(activeRoot));
    expect(targetCalls.length).toBeGreaterThan(0);
    expect(mockedCpSync.mock.calls.some(([, destination]) => String(destination).startsWith(staleRoot))).toBe(false);
    expect(consoleLogSpy).toHaveBeenCalledTimes(1);
    expect(consoleLogSpy).toHaveBeenCalledWith('[omc update] Synced plugin cache');
  });

  it('allows standalone update when CLAUDE_PLUGIN_ROOT is inherited without an active Claude session', async () => {
    const pluginRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');
    const cacheRoot = join(CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    process.env.OMC_UPDATE_RECONCILE = '1';
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDECODE_SESSION_ID;

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      return '';
    });

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === pluginRoot.replace(/\\/g, '/')) {
        return true;
      }
      if (normalized === cacheRoot.replace(/\\/g, '/')) {
        return false;
      }
      if (normalized.endsWith('/plugins/installed_plugins.json')) {
        return true;
      }
      return true;
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecSync).toHaveBeenCalledWith('npm install -g oh-my-claude-sisyphus@latest', expect.any(Object));
  });

  it('restores global Claude Code when npm removes an existing global install during update', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    let claudeCodePackageCheckCount = 0;
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json') {
        claudeCodePackageCheckCount += 1;
        return claudeCodePackageCheckCount === 1 || claudeCodePackageCheckCount === 3;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json') {
        return JSON.stringify({ version: '1.2.3' });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command === 'npm' && args?.join(' ') === 'install -g @anthropic-ai/claude-code@1.2.3') {
        return '';
      }
      throw new Error(`Unexpected execFileSync command: ${command} ${args?.join(' ') ?? ''}`);
    });

    try {
      const result = await performUpdate({ verbose: true });

      expect(result.success).toBe(true);
      expect(mockedExecFileSync).toHaveBeenCalledWith('npm', ['install', '-g', '@anthropic-ai/claude-code@1.2.3'], expect.any(Object));
      expect(consoleLogSpy).toHaveBeenCalledWith('[omc update] Restoring global @anthropic-ai/claude-code@1.2.3 after npm update...');
      expect(consoleLogSpy).toHaveBeenCalledWith('[omc update] Restored global @anthropic-ai/claude-code');
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  it('does not install global Claude Code when it was absent before update', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json') {
        return false;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecSync).not.toHaveBeenCalledWith('npm install -g @anthropic-ai/claude-code@latest', expect.any(Object));
    expect(mockedExecFileSync).not.toHaveBeenCalledWith('npm', ['install', '-g', expect.stringContaining('@anthropic-ai/claude-code@')], expect.any(Object));
  });

  it('does not install global Claude Code when pre-update detection is unknown', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    let npmRootCalls = 0;
    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        npmRootCalls += 1;
        if (npmRootCalls === 1) {
          throw new Error('cannot inspect global root');
        }
        return '/usr/lib/node_modules\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).not.toHaveBeenCalledWith('npm', ['install', '-g', expect.stringContaining('@anthropic-ai/claude-code@')], expect.any(Object));
  });

  it('restores global Claude Code when post-update detection is unknown after a known pre-update install', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json') {
        return true;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    let claudeCodeReadCount = 0;
    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json') {
        claudeCodeReadCount += 1;
        if (claudeCodeReadCount === 2) {
          throw new Error('cannot read package after update');
        }
        return JSON.stringify({ version: '1.2.3' });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return '/usr/lib/node_modules\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command === 'npm' && args?.join(' ') === 'install -g @anthropic-ai/claude-code@1.2.3') {
        return '';
      }
      throw new Error(`Unexpected execFileSync command: ${command} ${args?.join(' ') ?? ''}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith('npm', ['install', '-g', '@anthropic-ai/claude-code@1.2.3'], expect.any(Object));
  });

  it('detects native Windows Claude Code via claude --version and does not attempt npm restore', async () => {
    mockPlatform('win32');
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json') {
        return false;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\node_modules\r\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command === 'claude' && args?.join(' ') === '--version') {
        return 'Claude Code 2.1.142\r\n';
      }
      if (command === 'where.exe' && args?.join(' ') === 'claude') {
        return 'C:\\Program Files\\Claude Code\\claude.exe\r\n';
      }
      throw new Error(`Unexpected execFileSync command: ${command} ${args?.join(' ') ?? ''}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith('claude', ['--version'], expect.objectContaining({
      shell: true,
      windowsHide: true,
    }));
    expect(mockedExecFileSync).toHaveBeenCalledWith('where.exe', ['claude'], expect.objectContaining({
      windowsHide: true,
    }));
    expect(mockedExecSync).not.toHaveBeenCalledWith('npm install -g @anthropic-ai/claude-code@2.1.142', expect.any(Object));
    expect(mockedExecFileSync).not.toHaveBeenCalledWith('npm', ['install', '-g', expect.stringContaining('@anthropic-ai/claude-code@')], expect.any(Object));
  });

  it('treats unknown Claude Code detection as non-restorable during Windows updates', async () => {
    mockPlatform('win32');
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json') {
        return false;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\node_modules\r\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command === 'claude' && args?.join(' ') === '--version') {
        throw new Error('claude version unavailable');
      }
      throw new Error(`Unexpected execFileSync command: ${command} ${args?.join(' ') ?? ''}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith('claude', ['--version'], expect.objectContaining({
      shell: true,
      windowsHide: true,
    }));
    expect(mockedExecSync).not.toHaveBeenCalledWith('npm install -g @anthropic-ai/claude-code@latest', expect.any(Object));
    expect(mockedExecFileSync).not.toHaveBeenCalledWith('npm', ['install', '-g', expect.stringContaining('@anthropic-ai/claude-code@')], expect.any(Object));
  });

  it('uses Windows-safe npm options when restoring global Claude Code', async () => {
    mockPlatform('win32');
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    let claudeCodePackageCheckCount = 0;
    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json') {
        claudeCodePackageCheckCount += 1;
        return claudeCodePackageCheckCount === 1 || claudeCodePackageCheckCount === 3;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      if (normalized.endsWith('/plugins/cache/omc/oh-my-claudecode')) {
        return false;
      }
      return true;
    });

    mockedReadFileSync.mockImplementation((path: Parameters<typeof readFileSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.includes('/skills/')) return readBundledSkillResource(normalized);
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] });
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json') {
        return JSON.stringify({ version: '1.2.3' });
      }
      if (normalized.includes('.omc-version.json')) {
        return JSON.stringify({
          version: '4.1.5',
          installedAt: '2026-02-09T00:00:00.000Z',
          installMethod: 'npm',
        });
      }
      return '';
    });

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\node_modules\r\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      if (command === 'npm install -g @anthropic-ai/claude-code@1.2.3') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecSync).toHaveBeenCalledWith('npm install -g @anthropic-ai/claude-code@1.2.3', expect.objectContaining({
      windowsHide: true,
      timeout: 600000,
    }));
    expect(mockedExecFileSync).not.toHaveBeenCalledWith('npm', ['install', '-g', '@anthropic-ai/claude-code@1.2.3'], expect.any(Object));
  });

  it('runs reconciliation as part of performUpdate without plugin hook reinjection', async () => {
    // Set env var so performUpdate takes the direct reconciliation path
    // (simulates being in the re-exec'd process after npm install)
    process.env.OMC_UPDATE_RECONCILE = '1';
    process.env.CLAUDE_PLUGIN_ROOT = join(
      CLAUDE_CONFIG_DIR,
      'plugins',
      'cache',
      'omc',
      'oh-my-claudecode',
      '4.1.5',
    );

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecSync).toHaveBeenCalledWith('npm install -g oh-my-claude-sisyphus@latest', expect.any(Object));
    expect(mockedInstall).toHaveBeenCalledWith({
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });

    delete process.env.OMC_UPDATE_RECONCILE;
  });

  it('does not persist metadata when reconciliation fails', async () => {
    // Set env var so performUpdate takes the direct reconciliation path
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');
    mockedInstall.mockReturnValue({
      success: false,
      message: 'fail',
      installedAgents: [],
      installedCommands: [],
      installedSkills: [],
      hooksConfigured: false,
      hookConflicts: [],
      errors: ['boom'],
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(false);
    expect(result.errors).toEqual(['Reconciliation failed: boom']);
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it('skips marketplace auto-sync when the marketplace clone has local modifications', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');
    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command !== 'git') {
        return '';
      }

      if (args?.includes('fetch') || args?.includes('checkout')) {
        return '';
      }

      if (args?.includes('rev-parse')) {
        return 'main\n';
      }

      if (args?.includes('status')) {
        return ' M package.json\n?? scratch.txt\n';
      }

      throw new Error(`Unexpected git command: ${String(args?.join(' '))}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith(
      'git',
      ['-C', expect.stringContaining('/plugins/marketplaces/omc'), 'status', '--porcelain', '--untracked-files=normal'],
      expect.any(Object)
    );
    expect(mockedExecFileSync).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['rev-list', '--left-right', '--count', 'HEAD...origin/main']),
      expect.any(Object)
    );
    expect(mockedExecFileSync).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['merge', '--ff-only', 'origin/main']),
      expect.any(Object)
    );

    delete process.env.OMC_UPDATE_RECONCILE;
  });

  it('skips marketplace auto-sync when the marketplace clone has local commits', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');
    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command !== 'git') {
        return '';
      }

      if (args?.includes('fetch') || args?.includes('checkout')) {
        return '';
      }

      if (args?.includes('rev-parse')) {
        return 'main\n';
      }

      if (args?.includes('status')) {
        return '';
      }

      if (args?.includes('rev-list')) {
        return '1 0\n';
      }

      throw new Error(`Unexpected git command: ${String(args?.join(' '))}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith(
      'git',
      ['-C', expect.stringContaining('/plugins/marketplaces/omc'), 'rev-list', '--left-right', '--count', 'HEAD...origin/main'],
      expect.any(Object)
    );
    expect(mockedExecFileSync).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['merge', '--ff-only', 'origin/main']),
      expect.any(Object)
    );

    delete process.env.OMC_UPDATE_RECONCILE;
  });

  it('fast-forwards a clean marketplace clone when origin/main is ahead', async () => {
    process.env.OMC_UPDATE_RECONCILE = '1';

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.5',
        name: '4.1.5',
        published_at: '2026-02-09T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');
    mockedExecFileSync.mockImplementation((command: string, args?: readonly string[]) => {
      if (command !== 'git') {
        return '';
      }

      if (args?.includes('fetch') || args?.includes('checkout') || args?.includes('merge')) {
        return '';
      }

      if (args?.includes('rev-parse')) {
        return 'main\n';
      }

      if (args?.includes('status')) {
        return '';
      }

      if (args?.includes('rev-list')) {
        return '0 3\n';
      }

      throw new Error(`Unexpected git command: ${String(args?.join(' '))}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecFileSync).toHaveBeenCalledWith(
      'git',
      ['-C', expect.stringContaining('/plugins/marketplaces/omc'), 'merge', '--ff-only', 'origin/main'],
      expect.any(Object)
    );
    expect(mockedExecFileSync).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['reset', '--hard', 'origin/main']),
      expect.any(Object)
    );

    delete process.env.OMC_UPDATE_RECONCILE;
  });

  it('re-execs with omc.cmd on Windows and persists metadata after reconciliation', async () => {
    mockPlatform('win32');

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized === 'C:/Users/bellman/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json') {
        return false;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      return true;
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.6',
        name: '4.1.6',
        published_at: '2026-02-10T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockImplementation((command: string) => {
      if (command === 'npm root -g') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\node_modules\r\n';
      }
      if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
        return '';
      }
      throw new Error(`Unexpected execSync command: ${command}`);
    });

    mockedExecFileSync.mockImplementation((command: string) => {
      if (command === 'where.exe') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd\r\n';
      }
      if (command === 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd') {
        return '';
      }
      throw new Error(`Unexpected execFileSync command: ${command}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(true);
    expect(mockedExecSync).toHaveBeenCalledWith('npm install -g oh-my-claude-sisyphus@latest', expect.objectContaining({
      windowsHide: true,
    }));
    expect(mockedExecFileSync).toHaveBeenCalledWith('where.exe', ['omc.cmd'], expect.objectContaining({
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: 5000,
      windowsHide: true,
    }));
    expect(mockedExecFileSync).toHaveBeenCalledWith('C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd', ['update-reconcile'], expect.objectContaining({
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: expect.any(Number),
      shell: true,
      windowsHide: true,
      env: expect.objectContaining({ OMC_UPDATE_RECONCILE: '1' }),
    }));
    expect(mockedWriteFileSync).toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.stringContaining('"version": "4.1.6"'));
  });

  it('does not persist metadata when Windows reconcile re-exec fails with ENOENT', async () => {
    mockPlatform('win32');

    mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
      const normalized = String(path).replace(/\\/g, '/');
      if (normalized.endsWith('/.claude-plugin/plugin.json')) {
        return true;
      }
      if (normalized.endsWith('/plugins/marketplaces/omc')) {
        return false;
      }
      return true;
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        tag_name: 'v4.1.6',
        name: '4.1.6',
        published_at: '2026-02-10T00:00:00.000Z',
        html_url: 'https://example.com/release',
        body: 'notes',
        prerelease: false,
        draft: false,
      }),
    }));

    mockedExecSync.mockReturnValue('');
    mockedExecFileSync.mockImplementation((command: string) => {
      if (command === 'where.exe') {
        return 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd\r\n';
      }
      if (command === 'C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd') {
        const error = Object.assign(new Error('spawnSync C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd ENOENT'), {
          code: 'ENOENT',
        });
        throw error;
      }
      throw new Error(`Unexpected execFileSync command: ${command}`);
    });

    const result = await performUpdate({ verbose: false });

    expect(result.success).toBe(false);
    expect(result.message).toBe('Updated to 4.1.6, but runtime reconciliation failed');
    expect(result.errors).toEqual(['spawnSync C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd ENOENT']);
    expect(mockedExecFileSync).toHaveBeenCalledWith('C:\\Users\\bellman\\AppData\\Roaming\\npm\\omc.cmd', ['update-reconcile'], expect.objectContaining({
      shell: true,
      windowsHide: true,
      env: expect.objectContaining({ OMC_UPDATE_RECONCILE: '1' }),
    }));
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  describe('update-reconcile child timeout on POSIX', () => {
    const OMC_PATH = '/usr/local/bin/omc';
    const TIMEOUT_MESSAGE = `spawnSync ${OMC_PATH} ETIMEDOUT`;

    function arrangeReconcileChild(childDurationMs: number): void {
      mockPlatform('linux');
      mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
        const normalized = String(path).replace(/\\/g, '/');
        return !normalized.endsWith('/plugins/marketplaces/omc');
      });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          tag_name: 'v4.1.6',
          name: '4.1.6',
          published_at: '2026-02-10T00:00:00.000Z',
          html_url: 'https://example.com/release',
          body: 'notes',
          prerelease: false,
          draft: false,
        }),
      }));
      mockedExecSync.mockImplementation((command: string) => {
        if (command === 'npm root -g') {
          return '/usr/lib/node_modules\n';
        }
        if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
          return '';
        }
        if (command.startsWith('which omc')) {
          return `${OMC_PATH}\n`;
        }
        throw new Error(`Unexpected execSync command: ${command}`);
      });
      mockedExecFileSync.mockImplementation((command: string, args?: readonly string[], options?: { timeout?: number }) => {
        if (command === OMC_PATH && args?.[0] === 'update-reconcile') {
          if ((options?.timeout ?? Infinity) < childDurationMs) {
            throw Object.assign(new Error(TIMEOUT_MESSAGE), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
          }
          return '';
        }
        throw new Error(`Unexpected execFileSync command: ${command}`);
      });
    }

    it('completes the update when update-reconcile takes 99.8 s on a slow disk', async () => {
      arrangeReconcileChild(99_816);

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(true);
      expect(mockedWriteFileSync).toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.stringContaining('"version": "4.1.6"'));
    });

    it.each([
      { options: {}, command: 'omc update-reconcile --verbose' },
      { options: { clean: true }, command: 'omc update-reconcile --skip-grace-period --verbose' },
    ])('names the recovery command when update-reconcile never finishes ($options)', async ({ options, command }) => {
      arrangeReconcileChild(Infinity);

      const result = await performUpdate({ verbose: false, ...options });

      expect(result.success).toBe(false);
      expect(result.message).toBe(
        'Updated to 4.1.6, but runtime reconciliation timed out after 600 seconds. '
        + `Wait until no "omc update-reconcile" process is running, then run "${command}" to finish runtime reconciliation.`,
      );
      expect(result.errors).toEqual([TIMEOUT_MESSAGE]);
      expect(mockedWriteFileSync).not.toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.anything());
    });

    it('writes the hand-edit warning from update-reconcile stderr to the silent update log', async () => {
      arrangeReconcileChild(0);
      mockedSpawnSync.mockImplementationOnce((() => ({ status: 0, signal: null, output: [], pid: 0, stdout: '', stderr: 'Warning: hand edit in CLAUDE.md\n' })) as never);
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) =>
        String(path).endsWith('.omc-config.json')
          ? JSON.stringify({ silentAutoUpdate: true })
          : readFile(path, options)) as typeof readFileSync);

      await silentAutoUpdate();

      expect(mockedWriteFileSync).toHaveBeenCalledWith(expect.stringContaining('.omc-update.log'), expect.stringContaining('Warning: hand edit in CLAUDE.md'), { flag: 'a' });
    });

    it('prints the hand-edit warning from update-reconcile stderr without --verbose', async () => {
      arrangeReconcileChild(0);
      mockedSpawnSync.mockImplementationOnce((() => ({ status: 0, signal: null, output: [], pid: 0, stdout: '', stderr: 'Warning: hand edit in CLAUDE.md\n' })) as never);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith('Warning: hand edit in CLAUDE.md');
      warnSpy.mockRestore();
    });

    it('bounds the child at 60 s when the unattended silent auto-update runs it', async () => {
      arrangeReconcileChild(99_816);
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) =>
        String(path).endsWith('.omc-config.json')
          ? JSON.stringify({ silentAutoUpdate: true })
          : readFile(path, options)) as typeof readFileSync);

      const result = await silentAutoUpdate();

      expect(result?.success).toBe(false);
      expect(result?.message).toBe(
        'Updated to 4.1.6, but runtime reconciliation timed out after 60 seconds. '
        + 'Wait until no "omc update-reconcile" process is running, then run "omc update-reconcile --verbose" to finish runtime reconciliation.',
      );
      expect(mockedWriteFileSync).not.toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.stringContaining('"version": "4.1.6"'));
    });

    function arrangeSilentState(state: Record<string, unknown>, lastCheckAt?: string): void {
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) => {
        const normalized = String(path).replace(/\\/g, '/');
        if (normalized.endsWith('.omc-config.json')) return JSON.stringify({ silentAutoUpdate: true });
        if (normalized.endsWith('.omc-silent-update.json')) return JSON.stringify(state);
        if (normalized.endsWith('.omc-version.json') && lastCheckAt !== undefined) {
          return JSON.stringify({ version: '4.1.5', installedAt: '2026-02-09T00:00:00.000Z', installMethod: 'npm', lastCheckAt });
        }
        return readFile(path, options);
      }) as typeof readFileSync);
    }

    function savedSilentStates(): Array<Record<string, unknown>> {
      return mockedWriteFileSync.mock.calls
        .filter((call) => String(call[0]).endsWith('.omc-silent-update.json'))
        .map((call) => JSON.parse(String(call[1])) as Record<string, unknown>);
    }

    it('counts an install that an earlier run left unfinished as a failure, before the rate limit skips the run', async () => {
      arrangeReconcileChild(0);
      arrangeSilentState({ consecutiveFailures: 0, pendingRestart: false, installInProgress: true }, new Date().toISOString());

      const result = await silentAutoUpdate();

      expect(result).toBeNull();
      expect(savedSilentStates()).toEqual([expect.objectContaining({ consecutiveFailures: 1, installInProgress: false })]);
    });

    it('marks the silent install in progress before it runs and clears the mark when the install fails', async () => {
      arrangeReconcileChild(99_816);
      arrangeSilentState({ consecutiveFailures: 0, pendingRestart: false });

      const result = await silentAutoUpdate();

      expect(result?.success).toBe(false);
      expect(savedSilentStates()).toEqual([
        expect.objectContaining({ consecutiveFailures: 0, installInProgress: true }),
        expect.objectContaining({ consecutiveFailures: 1, installInProgress: false }),
      ]);
    });

    it('tells the user to run omc update, not /update, in the update notice', () => {
      const notice = formatUpdateNotification({
        currentVersion: '4.1.5',
        latestVersion: '4.1.6',
        updateAvailable: true,
        releaseNotes: 'No release notes available.',
      } as Parameters<typeof formatUpdateNotification>[0]);

      expect(notice).toContain('To update, run: omc update');
      expect(notice).not.toContain('/update');
    });

    it('tells the user to run omc update in the silent auto-update log when silent update is off', async () => {
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) =>
        String(path).endsWith('.omc-config.json')
          ? JSON.stringify({})
          : readFile(path, options)) as typeof readFileSync);

      await silentAutoUpdate();

      const logged = mockedWriteFileSync.mock.calls
        .filter((call) => String(call[0]).endsWith('.omc-update.log'))
        .map((call) => String(call[1]))
        .join('');
      expect(logged).toContain('Silent auto-update is disabled (run installer to enable, or use omc update)');
      expect(logged).not.toContain('/update');
    });
  });

  describe('npm install timeout on POSIX', () => {
    const OMC_PATH = '/usr/local/bin/omc';
    const CLAUDE_CODE_PACKAGE_JSON = '/usr/lib/node_modules/@anthropic-ai/claude-code/package.json';
    const SH_TIMEOUT_MESSAGE = 'spawnSync /bin/sh ETIMEDOUT';
    const MANUAL_STEPS = ' Please run manually:\n'
      + '  npm install -g oh-my-claude-sisyphus@latest\n'
      + 'Or use: /plugin install oh-my-claudecode\n'
      + 'Error: ';
    const NFS_HOME_INSTALL_MS = 253_546;

    function timedOut(message: string): Error {
      return Object.assign(new Error(message), { code: 'ETIMEDOUT', signal: 'SIGTERM' });
    }

    function arrangeUpdate({ installMs, restoreMs }: { installMs: number; restoreMs?: number }): void {
      let claudeCodeInstalled = restoreMs !== undefined;
      mockPlatform('linux');
      mockedExistsSync.mockImplementation((path: Parameters<typeof existsSync>[0]) => {
        const normalized = String(path).replace(/\\/g, '/');
        if (normalized === CLAUDE_CODE_PACKAGE_JSON) {
          return claudeCodeInstalled;
        }
        return !normalized.endsWith('/plugins/marketplaces/omc');
      });
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) =>
        String(path).replace(/\\/g, '/') === CLAUDE_CODE_PACKAGE_JSON
          ? JSON.stringify({ version: '1.2.3' })
          : readFile(path, options)) as typeof readFileSync);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          tag_name: 'v4.1.6',
          name: '4.1.6',
          published_at: '2026-02-10T00:00:00.000Z',
          html_url: 'https://example.com/release',
          body: 'notes',
          prerelease: false,
          draft: false,
        }),
      }));
      mockedExecSync.mockImplementation((command: string, options?: { timeout?: number }) => {
        if (command === 'npm root -g') {
          return '/usr/lib/node_modules\n';
        }
        if (command === 'npm install -g oh-my-claude-sisyphus@latest') {
          if ((options?.timeout || Infinity) < installMs) {
            throw timedOut(SH_TIMEOUT_MESSAGE);
          }
          claudeCodeInstalled = false;
          return '';
        }
        if (command.startsWith('which omc')) {
          return `${OMC_PATH}\n`;
        }
        throw new Error(`Unexpected execSync command: ${command}`);
      });
      mockedExecFileSync.mockImplementation((command: string, args?: readonly string[], options?: { timeout?: number }) => {
        if (command === 'npm' && args?.join(' ') === 'install -g @anthropic-ai/claude-code@1.2.3') {
          if ((options?.timeout || Infinity) < (restoreMs ?? 0)) {
            throw timedOut('spawnSync npm ETIMEDOUT');
          }
          claudeCodeInstalled = true;
          return '';
        }
        if (command === 'claude') {
          throw Object.assign(new Error('spawnSync claude ENOENT'), { code: 'ENOENT' });
        }
        if (command === OMC_PATH && args?.[0] === 'update-reconcile') {
          return '';
        }
        throw new Error(`Unexpected execFileSync command: ${command}`);
      });
    }

    function enableSilentAutoUpdate(): void {
      const readFile = mockedReadFileSync.getMockImplementation()!;
      mockedReadFileSync.mockImplementation(((path: Parameters<typeof readFileSync>[0], options?: Parameters<typeof readFileSync>[1]) =>
        String(path).endsWith('.omc-config.json')
          ? JSON.stringify({ silentAutoUpdate: true })
          : readFile(path, options)) as typeof readFileSync);
    }

    it('completes the update when npm install takes 253.5 s on an NFS home', async () => {
      arrangeUpdate({ installMs: NFS_HOME_INSTALL_MS });

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(true);
      expect(mockedWriteFileSync).toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.stringContaining('"version": "4.1.6"'));
    });

    it('completes the update when restoring global Claude Code takes 253.5 s', async () => {
      arrangeUpdate({ installMs: 0, restoreMs: NFS_HOME_INSTALL_MS });

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(true);
      expect(mockedExecFileSync).toHaveBeenCalledWith('npm', ['install', '-g', '@anthropic-ai/claude-code@1.2.3'], expect.any(Object));
    });

    it('names the 600 s limit when npm install never finishes', async () => {
      arrangeUpdate({ installMs: Infinity });

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(false);
      expect(result.message).toBe(`Update failed: Auto-update via npm timed out after 600 seconds.${MANUAL_STEPS}${SH_TIMEOUT_MESSAGE}`);
      expect(mockedWriteFileSync).not.toHaveBeenCalledWith(expect.stringContaining('.omc-version.json'), expect.anything());
    });

    it('bounds npm install at 120 s when the unattended silent auto-update runs it', async () => {
      arrangeUpdate({ installMs: NFS_HOME_INSTALL_MS });
      enableSilentAutoUpdate();

      const result = await silentAutoUpdate();

      expect(result?.success).toBe(false);
      expect(result?.message).toBe(`Update failed: Auto-update via npm timed out after 120 seconds.${MANUAL_STEPS}${SH_TIMEOUT_MESSAGE}`);
    });

    it('bounds the global Claude Code restore at 120 s when the unattended silent auto-update runs it', async () => {
      arrangeUpdate({ installMs: 0, restoreMs: NFS_HOME_INSTALL_MS });
      enableSilentAutoUpdate();

      const result = await silentAutoUpdate();

      expect(result?.success).toBe(false);
      expect(result?.message).toBe('Updated to 4.1.6, but failed to restore global @anthropic-ai/claude-code');
      expect(result?.errors).toEqual(['spawnSync npm ETIMEDOUT']);
    });

    it.each([
      { step: 'npm install fails', failingCommand: 'npm install', error: new Error('Command failed: npm install -g oh-my-claude-sisyphus@latest') },
      { step: 'a signal from outside stops npm install', failingCommand: 'npm install', error: Object.assign(new Error('Command failed: npm install -g oh-my-claude-sisyphus@latest'), { signal: 'SIGTERM', status: null }) },
      { step: 'which omc times out after npm install finished', failingCommand: 'which omc', error: timedOut(SH_TIMEOUT_MESSAGE) },
    ])('keeps the npm failure text when $step', async ({ failingCommand, error }) => {
      arrangeUpdate({ installMs: 0 });
      const execSyncImpl = mockedExecSync.getMockImplementation()!;
      mockedExecSync.mockImplementation((command: string, options?: Parameters<typeof execSync>[1]) => {
        if (command.startsWith(failingCommand)) {
          throw error;
        }
        return execSyncImpl(command, options);
      });

      const result = await performUpdate({ verbose: false });

      expect(result.success).toBe(false);
      expect(result.message).toBe(`Update failed: Auto-update via npm failed.${MANUAL_STEPS}${error.message}`);
    });
  });

  it('uses standalone reconciliation flags outside plugin runtime', () => {
    mockedExistsSync.mockReturnValue(false);

    const originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_PLUGIN_ROOT;

    const result = reconcileUpdateRuntime({ verbose: false });

    if (originalPluginRoot !== undefined) {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    }

    expect(result.success).toBe(true);
    expect(mockedInstall).toHaveBeenCalledWith({
      force: true,
      verbose: false,
      skipClaudeCheck: true,
      forceHooks: false,
      refreshHooksInPlugin: false,
      keepMissingStatusLine: true,
    });
  });

});
