// The refresh bundle as shipped: bridge/repo-map-refresh.cjs from scripts/build-repo-map-refresh.mjs, started with no node_modules beside it.
// beforeAll builds it, so the test also runs in the Test job, which only runs tsc and does not build bridge/.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoMapCachePath, repoMapStartBlock } from '../../scripts/lib/repo-map-start.mjs';
import { getOmcRoot } from '../lib/worktree-paths.js';

const BUNDLE = fileURLToPath(new URL('../../bridge/repo-map-refresh.cjs', import.meta.url));
const BUILD_SCRIPT = fileURLToPath(new URL('../../scripts/build-repo-map-refresh.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const REPO_NODE_MODULES = join(REPO_ROOT, 'node_modules');
const roots: string[] = [];

beforeAll(() => {
  execFileSync(process.execPath, [BUILD_SCRIPT], { cwd: REPO_ROOT, stdio: 'ignore', timeout: 120_000 });
}, 150_000);

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-refresh-bundle-'));
  roots.push(dir);
  return dir;
}

// A plugin root with the bundle and nothing else: no node_modules, as a plugin install may look.
function bareInstall(): string {
  const plugin = tempRoot();
  mkdirSync(join(plugin, 'bridge'), { recursive: true });
  copyFileSync(BUNDLE, join(plugin, 'bridge', 'repo-map-refresh.cjs'));
  return join(plugin, 'bridge', 'repo-map-refresh.cjs');
}

// A git folder with the files, and the state root the cache of that folder lives under.
function project(files: Record<string, string>, stateDir: string): { workspace: string; stateRoot: string } {
  const workspace = join(tempRoot(), 'work');
  mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(workspace, name), content);
  const stateRoot = getOmcRoot(workspace, { ...process.env, OMC_STATE_DIR: stateDir }, () => {});
  return { workspace, stateRoot };
}

// The bundle as the SessionStart hook starts it: a child with the folder and the lock file. The hook writes the child's pid into
// the lock right after the spawn; `lockPid` overrides that to hold the lock for another process.
function runBundle(
  bundle: string,
  workspace: string,
  lock: string,
  env: Record<string, string>,
  lockPid?: string,
): Promise<{ status: number | null; stderr: string }> {
  mkdirSync(dirname(lock), { recursive: true });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle, workspace, lock], {
      cwd: workspace,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    child.on('error', reject);
    writeFileSync(lock, lockPid ?? String(child.pid));
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('exit', (status) => {
      clearTimeout(timer);
      resolve({ status, stderr });
    });
  });
}

describe('repo map refresh bundle, built and run with no node_modules beside it', () => {
  it('maps the folder with @ast-grep/napi found on NODE_PATH, and removes the lock', async () => {
    const bundle = bareInstall();
    const stateDir = join(tempRoot(), 'omc-state');
    const { workspace, stateRoot } = project({ 'kept.ts': 'export function kept(): number {\n  return 1;\n}\n' }, stateDir);
    const lock = `${repoMapCachePath(stateRoot, workspace)}.lock`;

    const result = await runBundle(bundle, workspace, lock, { OMC_STATE_DIR: stateDir, NODE_PATH: REPO_NODE_MODULES });

    expect(result.status, result.stderr).toBe(0);
    expect(repoMapStartBlock(workspace, stateRoot)?.full ?? '').toContain('kept.ts');
    expect(existsSync(lock)).toBe(false);
  }, 90_000);

  it('writes no cache, and still removes the lock, when @ast-grep/napi is found nowhere', async () => {
    // No NODE_PATH; the banner then searches the global npm root, which holds no @ast-grep/napi on a clean machine.
    const bundle = bareInstall();
    const stateDir = join(tempRoot(), 'omc-state');
    const { workspace, stateRoot } = project({ 'kept.ts': 'export function kept(): number {\n  return 1;\n}\n' }, stateDir);
    const lock = `${repoMapCachePath(stateRoot, workspace)}.lock`;

    await runBundle(bundle, workspace, lock, { OMC_STATE_DIR: stateDir });

    expect(repoMapStartBlock(workspace, stateRoot)).toBeNull();
    expect(existsSync(lock)).toBe(false);
  }, 90_000);

  it('leaves a lock that names another process in place', async () => {
    const bundle = bareInstall();
    const stateDir = join(tempRoot(), 'omc-state');
    const { workspace, stateRoot } = project({ 'kept.ts': 'export function kept(): number {\n  return 1;\n}\n' }, stateDir);
    const lock = `${repoMapCachePath(stateRoot, workspace)}.lock`;

    const result = await runBundle(bundle, workspace, lock, { OMC_STATE_DIR: stateDir, NODE_PATH: REPO_NODE_MODULES }, String(process.pid));

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  }, 90_000);
});
