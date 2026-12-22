import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { automaticBuildRefusal, runBackgroundBuild } from '../background.js';
import { readAutoBuildError, semanticIndexDbPath } from '../store.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from './fake-embedding-server.js';

let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => projectRoot) };
});

let dir = '';
let savedStateDir: string | undefined;
let server: FakeEmbeddingServer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'omc-semantic-background-'));
  // A project outside git keeps its state in the home directory unless OMC_STATE_DIR is set, so the tests pin it.
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(dir, 'omc-state');
  projectRoot = join(dir, 'project');
  mkdirSync(join(projectRoot, 'src'), { recursive: true });
  writeFileSync(join(projectRoot, 'src', 'auth.ts'), 'export function login(user: string) {\n  return user;\n}\n');
  server = await startFakeEmbeddingServer(64);
});

afterEach(async () => {
  await server.close();
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('runBackgroundBuild', () => {
  it('does nothing and creates no index while OMC_SEMANTIC_INDEX is not 1', async () => {
    const result = await runBackgroundBuild(projectRoot, { OMC_SEMANTIC_MODEL: 'fake-embed', OMC_SEMANTIC_BASE_URL: server.url });

    expect(result).toBeNull();
    expect(existsSync(semanticIndexDbPath(projectRoot))).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it('builds the index of the project root when the switch is on', async () => {
    const result = await runBackgroundBuild(projectRoot, {
      OMC_SEMANTIC_INDEX: '1',
      OMC_SEMANTIC_MODEL: 'fake-embed',
      OMC_SEMANTIC_BASE_URL: server.url,
    });

    expect(result).toMatchObject({ files: 1, removed: 0 });
    expect(existsSync(semanticIndexDbPath(projectRoot))).toBe(true);
  });

  it('does nothing while OMC_DISABLE_TOOLS names the semantic group', async () => {
    const result = await runBackgroundBuild(projectRoot, { ...enabled(), OMC_DISABLE_TOOLS: 'semantic' });

    expect(result).toBeNull();
    expect(existsSync(semanticIndexDbPath(projectRoot))).toBe(false);
    expect(server.requests).toHaveLength(0);
  });

  it('lets one build run at a time: a build that finds the lock held returns null', async () => {
    server.delayMs = 50;
    const [first, second] = await Promise.all([
      runBackgroundBuild(projectRoot, enabled()),
      runBackgroundBuild(projectRoot, enabled()),
    ]);

    expect(second).toBeNull();
    expect(first).toMatchObject({ files: 1 });
    expect(existsSync(lockPath())).toBe(false);
  });

  it('leaves a lock alone while the process that holds it is running', async () => {
    mkdirSync(dirname(lockPath()), { recursive: true });
    writeFileSync(lockPath(), String(process.pid));

    expect(await runBackgroundBuild(projectRoot, enabled())).toBeNull();
    expect(existsSync(lockPath())).toBe(true);
    expect(server.requests).toHaveLength(0);
  });

  it('takes over a lock left by a process that is no longer running', async () => {
    mkdirSync(dirname(lockPath()), { recursive: true });
    writeFileSync(lockPath(), '2147483646');

    expect(await runBackgroundBuild(projectRoot, enabled())).toMatchObject({ files: 1 });
    expect(existsSync(lockPath())).toBe(false);
  });

  it('takes over a lock whose pid is alive when nothing has refreshed it for longer than a build may run', async () => {
    mkdirSync(dirname(lockPath()), { recursive: true });
    writeFileSync(lockPath(), String(process.pid));
    // The SessionStart build stops at 15 minutes; a lock untouched for 25 minutes has no live owner, whatever its pid.
    const stale = new Date(Date.now() - 25 * 60 * 1000);
    utimesSync(lockPath(), stale, stale);

    expect(await runBackgroundBuild(projectRoot, enabled())).toMatchObject({ files: 1 });
    expect(existsSync(lockPath())).toBe(false);
  });

  it('lets exactly one of two builds that start on a dead holder\'s lock run', async () => {
    mkdirSync(dirname(lockPath()), { recursive: true });
    writeFileSync(lockPath(), '2147483646');

    const results = await Promise.all([runBackgroundBuild(projectRoot, enabled()), runBackgroundBuild(projectRoot, enabled())]);

    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it('does not remove a lock that another process took over during the build', async () => {
    const pending = runBackgroundBuild(projectRoot, enabled());
    writeFileSync(lockPath(), String(process.ppid));

    expect(await pending).toMatchObject({ files: 1 });
    expect(readFileSync(lockPath(), 'utf8')).toBe(String(process.ppid));
  });

  it('replaces a stale lock even when a takeover left by a crashed process is in the way', async () => {
    mkdirSync(dirname(lockPath()), { recursive: true });
    writeFileSync(lockPath(), '2147483646');
    const takeover = join(dirname(lockPath()), 'build.lock.takeover');
    writeFileSync(takeover, '2147483645');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(takeover, old, old);

    expect(await runBackgroundBuild(projectRoot, enabled())).toMatchObject({ files: 1 });
    expect(existsSync(takeover)).toBe(false);
  });

  it('records why an automatic build failed, and clears the record after a good build', async () => {
    await expect(
      runBackgroundBuild(projectRoot, { OMC_SEMANTIC_INDEX: '1', OMC_SEMANTIC_BASE_URL: server.url }),
    ).rejects.toThrow('OMC_SEMANTIC_MODEL');
    expect(readAutoBuildError(semanticIndexDbPath(projectRoot))).toMatchObject({
      message: expect.stringContaining('OMC_SEMANTIC_MODEL'),
    });

    await runBackgroundBuild(projectRoot, enabled());
    expect(readAutoBuildError(semanticIndexDbPath(projectRoot))).toBeNull();
  });
  it('refuses an automatic build in the home directory, and records why', async () => {
    const savedHome = process.env.HOME;
    process.env.HOME = projectRoot;
    try {
      expect(await runBackgroundBuild(projectRoot, enabled())).toBeNull();
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
    expect(readAutoBuildError(semanticIndexDbPath(projectRoot))).toMatchObject({
      message: expect.stringContaining('home directory'),
    });
    expect(server.requests).toHaveLength(0);
  });

  it('refuses the filesystem root and accepts a project directory', () => {
    const home = join(dir, 'home');

    expect(automaticBuildRefusal('/', home)).toContain('filesystem root');
    expect(automaticBuildRefusal(projectRoot, home)).toBeNull();
  });
});

function enabled(): Record<string, string> {
  return { OMC_SEMANTIC_INDEX: '1', OMC_SEMANTIC_MODEL: 'fake-embed', OMC_SEMANTIC_BASE_URL: server.url };
}

function lockPath(): string {
  return join(dirname(semanticIndexDbPath(projectRoot)), 'build.lock');
}
