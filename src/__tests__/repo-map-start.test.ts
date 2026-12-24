import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  cutRepoMapBlock,
  astGrepResolves,
  refreshableFolder,
  refreshRepoMapInBackground,
  repoMapCachePath,
  repoMapStartBlock,
} from '../../scripts/lib/repo-map-start.mjs';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { refreshRepoMap, repoMapTool } from '../tools/repo-map-tools.js';

// The global npm root runs `npm root -g` through execSync: the tests make it time out and count the calls.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execSync: vi.fn(actual.execSync) };
});

const roots: string[] = [];

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-repo-map-start-'));
  roots.push(dir);
  return dir;
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the background child');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// @ast-grep/napi as a package under `dir`, the way node_modules or a NODE_PATH entry holds it.
function installNapi(dir: string): void {
  const napi = join(dir, '@ast-grep', 'napi');
  mkdirSync(napi, { recursive: true });
  writeFileSync(join(napi, 'package.json'), JSON.stringify({ name: '@ast-grep/napi', main: 'index.js' }));
  writeFileSync(join(napi, 'index.js'), 'module.exports = {};\n');
}

// A global npm root without @ast-grep/napi, so the tests do not depend on the machine's own global packages.
const noGlobalRoot = () => '';

// A folder inside a git repository: the background refresh maps only those, so the tests that start it use one.
function repoRoot(): string {
  const dir = tempRoot();
  mkdirSync(join(dir, '.git'));
  return dir;
}
const REPO = repoRoot();

// A plugin root shaped like an installed one: bridge/repo-map-refresh.cjs is the refresh bundle, and node_modules/ next to
// it holds @ast-grep/napi when `packages` is set. With `marker`, the bundle is a stub that writes its folder argument to
// `marker` and removes its lock argument, as the real bundle does. Without `bundle`, bridge/ is left out.
function pluginRoot({ packages, marker, bundle = true }: { packages: boolean; marker?: string; bundle?: boolean }): string {
  const plugin = tempRoot();
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ type: 'module' }));
  if (packages) installNapi(join(plugin, 'node_modules'));
  if (bundle) {
    mkdirSync(join(plugin, 'bridge'), { recursive: true });
    const stub = `const fs = require('node:fs');\n`
      + `fs.writeFileSync(${JSON.stringify(marker ?? '')}, process.argv[2]);\n`
      + `try { fs.unlinkSync(process.argv[3]); } catch { /* already gone */ }\n`;
    writeFileSync(join(plugin, 'bridge', 'repo-map-refresh.cjs'), marker ? stub : '');
  }
  return plugin;
}

function bundlePath(plugin: string): string {
  return join(plugin, 'bridge', 'repo-map-refresh.cjs');
}

class FakeChild extends EventEmitter {
  unref(): void {}
}

// The background build is a detached child; these tests record the spawn calls instead of starting one.
function recordingSpawn() {
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const children: FakeChild[] = [];
  const spawnFn = (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    const child = new FakeChild();
    children.push(child);
    return child;
  };
  return { calls, children, spawnFn };
}

function inheritedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.OMC_HOOK_BACKGROUND_CHILD;
  return env;
}

describe('the global npm root unknown', () => {
  it('answers null from astGrepResolves when npm did not answer in time', () => {
    expect(astGrepResolves(pluginRoot({ packages: false }), { env: {}, globalRoot: () => null })).toBeNull();
  });

  it('answers false from astGrepResolves when npm answered with no global root', () => {
    expect(astGrepResolves(pluginRoot({ packages: false }), { env: {}, globalRoot: () => '' })).toBe(false);
  });

  it('asks npm once when it timed out, and answers null for the rest of the process', async () => {
    // A fresh module instance: the global root is cached per module, and the other tests of this file use it too.
    vi.resetModules();
    const childProcess = await import('node:child_process');
    const { astGrepResolves: resolvesFresh } = await import('../../scripts/lib/repo-map-start.mjs');
    const { npmGlobalRoot } = await import('../../scripts/lib/global-node-modules.mjs');
    const execSync = vi.mocked(childProcess.execSync);
    execSync.mockClear();
    execSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), { code: 'ETIMEDOUT' });
    });
    const plugin = pluginRoot({ packages: false });

    // Less budget than the minimum: null, and npm is not asked.
    expect(npmGlobalRoot(50)).toBeNull();
    expect(execSync).not.toHaveBeenCalled();

    expect(resolvesFresh(plugin, { env: {} })).toBeNull();
    expect(resolvesFresh(plugin, { env: {} })).toBeNull();
    expect(execSync).toHaveBeenCalledTimes(1);
  });

  it('starts no refresh while the global root is unknown', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground(REPO, pluginRoot({ packages: false }), {
      env: {},
      spawnFn,
      stateRoot: tempRoot(),
      globalRoot: () => null,
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('refreshRepoMapInBackground', () => {
  it('starts exactly one detached child: the refresh bundle, with the directory and the lock', () => {
    const { calls, spawnFn } = recordingSpawn();
    const stateRoot = tempRoot();
    const plugin = pluginRoot({ packages: true });

    const started = refreshRepoMapInBackground(REPO, plugin, {
      env: {},
      spawnFn,
      stateRoot,
      globalRoot: noGlobalRoot,
    });

    expect(started).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe(process.execPath);
    expect(calls[0].args).toEqual([bundlePath(plugin), REPO, `${repoMapCachePath(stateRoot, REPO)}.lock`]);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore' });
  });

  it('starts nothing inside a background child', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground(REPO, pluginRoot({ packages: true }), {
      env: { OMC_HOOK_BACKGROUND_CHILD: '1' },
      spawnFn,
      stateRoot: tempRoot(),
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts nothing when @ast-grep/napi is found neither in the plugin root, nor on NODE_PATH, nor in the global npm root', () => {
    // The bundle leaves @ast-grep/napi external: without it the child exits with no cache, so it is not started.
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground(REPO, pluginRoot({ packages: false }), {
      env: {},
      spawnFn,
      stateRoot: tempRoot(),
      globalRoot: noGlobalRoot,
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts nothing when the plugin root has no refresh bundle', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground(REPO, pluginRoot({ packages: true, bundle: false }), {
      env: {},
      spawnFn,
      stateRoot: tempRoot(),
      globalRoot: noGlobalRoot,
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts the child when @ast-grep/napi is found on NODE_PATH, as the bundle banner searches it', () => {
    const { calls, spawnFn } = recordingSpawn();
    const elsewhere = tempRoot();
    installNapi(elsewhere);

    const started = refreshRepoMapInBackground(REPO, pluginRoot({ packages: false }), {
      env: { NODE_PATH: elsewhere },
      spawnFn,
      stateRoot: tempRoot(),
      globalRoot: noGlobalRoot,
    });

    expect(started).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('does not start a second child while the first one holds the lock', () => {
    const { calls, spawnFn } = recordingSpawn();
    const options = { env: {}, spawnFn, stateRoot: tempRoot() };
    const plugin = pluginRoot({ packages: true });

    expect(refreshRepoMapInBackground(REPO, plugin, options)).toBe(true);
    expect(refreshRepoMapInBackground(REPO, plugin, options)).toBe(false);

    expect(calls).toHaveLength(1);
  });

  it('takes the lock again when the lock is older than the child limit', () => {
    const { calls, spawnFn } = recordingSpawn();
    const stateRoot = tempRoot();
    const options = { env: {}, spawnFn, stateRoot };
    const plugin = pluginRoot({ packages: true });
    refreshRepoMapInBackground(REPO, plugin, options);
    // The lock file sits next to the cache file; a child that was killed never removed it.
    const lock = `${repoMapCachePath(stateRoot, REPO)}.lock`;
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    utimesSync(lock, hourAgo, hourAgo);

    expect(refreshRepoMapInBackground(REPO, plugin, options)).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('survives a child that reports a failed spawn', () => {
    // A spawn that fails (EMFILE, EAGAIN) arrives as an 'error' event; without a listener it would end the hook.
    const { children, spawnFn } = recordingSpawn();

    refreshRepoMapInBackground(REPO, pluginRoot({ packages: true }), {
      env: {},
      spawnFn,
      stateRoot: tempRoot(),
    });

    expect(() => children[0].emit('error', new Error('spawn EMFILE'))).not.toThrow();
  });

  it('runs the refresh bundle: it gets the directory and the lock, and the lock is gone when it ends', async () => {
    const marker = join(tempRoot(), 'refreshed.txt');
    const plugin = pluginRoot({ packages: true, marker });
    const stateRoot = tempRoot();
    const directory = repoRoot();

    const started = refreshRepoMapInBackground(directory, plugin, { env: inheritedEnv(), stateRoot });
    const lock = `${repoMapCachePath(stateRoot, directory)}.lock`;

    expect(started).toBe(true);
    await waitFor(() => existsSync(marker), 20_000);
    expect(readFileSync(marker, 'utf8')).toBe(directory);
    await waitFor(() => !existsSync(lock), 5_000);
  }, 30_000);
});

describe('refreshableFolder and the cut of a block', () => {
  it('refuses the home folder, a filesystem root and a folder outside a git repository', () => {
    expect(refreshableFolder(homedir())).toBe(false);
    expect(refreshableFolder('/')).toBe(false);
    expect(refreshableFolder(tempRoot())).toBe(false);
    expect(refreshableFolder(REPO)).toBe(true);
  });

  it('starts no child for a folder outside a git repository', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground(tempRoot(), pluginRoot({ packages: true }), {
      env: {},
      spawnFn,
      stateRoot: tempRoot(),
      globalRoot: noGlobalRoot,
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('cuts a block to whole lines and keeps the closing tag', () => {
    const block = ['<repo-map>', 'a.ts:', '  L1 one', '  L2 two', '</repo-map>'].join('\n');

    expect(cutRepoMapBlock(block, block.length)).toBe(block);
    expect(cutRepoMapBlock(block, block.length - 1)).toBe(['<repo-map>', 'a.ts:', '  L1 one', '</repo-map>'].join('\n'));
    expect(cutRepoMapBlock(block, 15)).toBeNull();
  });
});

describe('repo map block from the cache', () => {
  // The cache is written by repo_map itself, so the block reads the file the tool writes. The state root is the one
  // SessionStart resolves for the folder: getOmcRoot under OMC_STATE_DIR, which adds the project id.
  async function mapped(files: Record<string, string>): Promise<{ workspace: string; stateRoot: string }> {
    const root = tempRoot();
    const workspace = join(root, 'work');
    const stateDir = join(root, 'omc-state');
    mkdirSync(workspace, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(workspace, name), content);
    const env = { ...process.env, OMC_STATE_DIR: stateDir };
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      await repoMapTool.handler({ path: workspace });
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
    return { workspace, stateRoot: getOmcRoot(workspace, env, () => {}) };
  }

  it('leaves out a cached file whose size changed on disk', async () => {
    const { workspace, stateRoot } = await mapped({
      'kept.ts': 'export function keep(): number {\n  return 1;\n}\n',
      'edited.ts': 'export function edited(): number {\n  return 2;\n}\n',
    });
    writeFileSync(join(workspace, 'edited.ts'), 'export function edited(): number {\n  return 22222222;\n}\n');

    const block = repoMapStartBlock(workspace, stateRoot)?.full ?? '';

    expect(block).toContain('kept.ts');
    expect(block).not.toContain('edited.ts');
  }, 20_000);

  it('ignores a cache written in version 1', async () => {
    const { workspace, stateRoot } = await mapped({ 'kept.ts': 'export function kept(): number {\n  return 1;\n}\n' });
    expect(repoMapStartBlock(workspace, stateRoot)?.full ?? '').toContain('kept.ts');

    const file = repoMapCachePath(stateRoot, workspace);
    const cache = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...cache, version: 1 }));

    expect(repoMapStartBlock(workspace, stateRoot)).toBeNull();
  }, 20_000);

  it('masks a secret that the 120-character cut would split, before the cache is written', async () => {
    const secret = `Tajne-${'Z'.repeat(80)}`;
    const { workspace, stateRoot } = await mapped({
      'db.ts': `export const DATABASE_URL = "postgres://app:${secret}@db.internal:5432/main";\n`,
    });

    const cache = readFileSync(repoMapCachePath(stateRoot, workspace), 'utf8');
    expect(cache).toContain('DATABASE_URL');
    expect(cache).not.toContain(secret.slice(0, 20));
  }, 20_000);

  it('keeps the cached files that a listing cut at the limit did not reach', async () => {
    const root = tempRoot();
    const workspace = join(root, 'work');
    const stateDir = join(root, 'omc-state');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'kept.ts'), 'export function kept(): number {\n  return 1;\n}\n');
    writeFileSync(join(workspace, 'other.py'), 'def other():\n    return 1\n');
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      await repoMapTool.handler({ path: workspace });
      // Both files change size, so whichever file the cut listing reaches is parsed again.
      writeFileSync(join(workspace, 'kept.ts'), 'export function kept(): number {\n  return 22;\n}\n');
      writeFileSync(join(workspace, 'other.py'), 'def other():\n    return 22\n');
      await refreshRepoMap(workspace, 1);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }

    const stateRoot = getOmcRoot(workspace, { ...process.env, OMC_STATE_DIR: stateDir }, () => {});
    const cache = JSON.parse(readFileSync(repoMapCachePath(stateRoot, workspace), 'utf8')) as { files: Record<string, unknown> };
    expect(Object.keys(cache.files).sort()).toEqual(['kept.ts', 'other.py']);
  }, 20_000);

  it('drops the cached files that are gone when a listing cut at the limit is merged', async () => {
    const root = tempRoot();
    const workspace = join(root, 'work');
    const stateDir = join(root, 'omc-state');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'kept.ts'), 'export function kept(): number {\n  return 1;\n}\n');
    writeFileSync(join(workspace, 'other.py'), 'def other():\n    return 1\n');
    writeFileSync(join(workspace, 'gone.ts'), 'export function gone(): number {\n  return 1;\n}\n');
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      await repoMapTool.handler({ path: workspace });
      // gone.ts is deleted; the two files that stay change size, so whichever one the cut listing reaches is parsed again.
      rmSync(join(workspace, 'gone.ts'));
      writeFileSync(join(workspace, 'kept.ts'), 'export function kept(): number {\n  return 22;\n}\n');
      writeFileSync(join(workspace, 'other.py'), 'def other():\n    return 22\n');
      await refreshRepoMap(workspace, 1);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }

    const stateRoot = getOmcRoot(workspace, { ...process.env, OMC_STATE_DIR: stateDir }, () => {});
    const cache = JSON.parse(readFileSync(repoMapCachePath(stateRoot, workspace), 'utf8')) as { files: Record<string, unknown> };
    expect(Object.keys(cache.files).sort()).toEqual(['kept.ts', 'other.py']);
  }, 20_000);

  it('masks a secret in a signature before the block is built', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const { workspace, stateRoot } = await mapped({
      'config.ts': `export const API_TOKEN = "${token}";\n`,
    });

    const block = repoMapStartBlock(workspace, stateRoot)?.full ?? '';

    expect(block).toContain('API_TOKEN');
    expect(block).not.toContain(token);
  }, 20_000);

  it('lists the file that other files use before one nothing uses', async () => {
    // a_unused.ts sorts first by path, so only the rank puts z_core.ts ahead of it.
    const { workspace, stateRoot } = await mapped({
      'a_unused.ts': 'export function unusedHelper(): number {\n  return 0;\n}\n',
      'z_core.ts': 'export function parse(x: string): number {\n  return x.length;\n}\n',
      'm1.ts': 'import { parse } from "./z_core";\nparse("1");\n',
      'm2.ts': 'import { parse } from "./z_core";\nparse("2");\n',
    });

    const block = repoMapStartBlock(workspace, stateRoot)?.full ?? '';

    expect(block.indexOf('z_core.ts')).toBeGreaterThanOrEqual(0);
    expect(block.indexOf('z_core.ts')).toBeLessThan(block.indexOf('a_unused.ts'));
  }, 20_000);
});
