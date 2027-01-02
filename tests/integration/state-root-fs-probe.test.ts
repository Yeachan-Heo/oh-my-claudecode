import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Regression tests for the state-root resolver's git-root probe. The probe
// used to spawn git and swallow ENOENT as "not a repository", silently
// degrading every hook's state root to ~/.omc when git was absent from PATH
// (observed on a real Windows host during a doctrine trial run).

// Long-path form of the temp root: mkdtempSync can inherit an 8.3 short
// name from tmpdir(), which makes exact path comparisons flaky on Windows.
const longTmp = realpathSync.native(tmpdir());

const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function freshGitRepo(): string {
  const dir = mkdtempSync(join(longTmp, 'omc-state-root-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

// Force the inline-fallback path (no dist delegation) and strip git from
// PATH for the duration of the async resolution, restoring afterwards.
async function resolveWithoutGit(resolveFn: (dir: string) => Promise<string>, dir: string, stateDir?: string): Promise<string> {
  const savedPath = process.env.PATH;
  const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const savedStateDir = process.env.OMC_STATE_DIR;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.OMC_STATE_DIR;
  if (stateDir !== undefined) process.env.OMC_STATE_DIR = stateDir;
  process.env.PATH = '';
  try {
    return await resolveFn(dir);
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
  }
}

describe('state-root resolver git probe', () => {
  it('resolves a normal repo via the filesystem walk even when git is not on PATH', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const dir = freshGitRepo();
    const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, dir);
    expect(resolved).toBe(join(dir, '.omc'));
  });

  it('resolves a worktree-style .git file without spawning git', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const dir = mkdtempSync(join(longTmp, 'omc-state-root-wt-'));
    fixtures.push(dir);
    // linked-worktree layout: `.git` is a FILE pointing at the git dir
    writeFileSync(join(dir, '.git'), 'gitdir: /somewhere/else/.git/worktrees/w1\n');
    const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, dir);
    expect(resolved).toBe(join(dir, '.omc'));
  });

  it('still falls back to the home anchor for genuinely non-git directories', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const { homedir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'omc-state-root-nogit-'));
    fixtures.push(dir);
    const resolved = await (resolveOmcStateRoot as (d: string) => Promise<string>)(dir);
    expect(resolved).toBe(join(homedir(), '.omc'));
  });

  it('lets the built resolver answer when git runs but refuses the directory', async () => {
    const { projectOmcRoot } = await import('../../scripts/lib/state-root.mjs');
    // An empty .git directory is not a repository: git spawns and exits non-zero, so the walk finds the root and the
    // probe gets no top level. Only a missing git (ENOENT) may switch to the inline copy; this must use the built resolver.
    const dir = mkdtempSync(join(longTmp, 'omc-state-root-refused-'));
    fixtures.push(dir);
    mkdirSync(join(dir, '.git'));
    const plugin = mkdtempSync(join(longTmp, 'omc-state-root-plugin-'));
    fixtures.push(plugin);
    mkdirSync(join(plugin, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'package.json'), '{"type":"module"}\n');
    writeFileSync(
      join(plugin, 'dist', 'lib', 'worktree-paths.js'),
      'export function getOmcRoot() { return "built-resolver"; }\n',
    );
    const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = plugin;
    try {
      expect(await (projectOmcRoot as (d: string) => Promise<string>)(dir)).toBe('built-resolver');
    } finally {
      if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
      else delete process.env.CLAUDE_PLUGIN_ROOT;
    }
  });

  it('names the OMC_STATE_DIR folder of a repository by its root when git cannot be spawned', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const dir = mkdtempSync(join(longTmp, 'omc-state-root-dir-'));
    fixtures.push(dir);
    // An empty .git directory: the walk finds the repository, and with git off PATH only the walk can name it.
    mkdirSync(join(dir, '.git'));
    const stateDir = join(longTmp, 'omc-state-root-custom');
    const name = `${basename(dir)}-${createHash('sha256').update(dir).digest('hex').slice(0, 16)}`;
    const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, dir, stateDir);
    expect(resolved).toBe(join(stateDir, name));
  });

  it('keeps both mirrors behaviorally identical on a git repo', async () => {
    const script = await import('../../scripts/lib/state-root.mjs');
    const mirror = await import('../../scripts/lib/state-root.mjs');
    const { realpathSync } = await import('node:fs');
    const dir = freshGitRepo();
    const a = await (script.resolveOmcStateRoot as (d: string) => Promise<string>)(dir);
    const b = await (mirror.resolveOmcStateRoot as (d: string) => Promise<string>)(dir);
    expect(b).toBe(a);
    // Anchor must be the fixture dir itself. Compare filesystem identity
    // (dev+ino) rather than path text: the git refinement returns the long
    // path form while mkdtempSync may hand back an 8.3 short name.
    const { statSync } = await import('node:fs');
    const anchor = statSync(dirname(a));
    const fixture = statSync(dir);
    expect(anchor.dev).toBe(fixture.dev);
    expect(anchor.ino).toBe(fixture.ino);
    expect(basename(a)).toBe('.omc');
  });
});

type StateRootResolver = { resolveOmcStateRoot(directory: string): Promise<string> };

function hashOf(path: string): string {
  return createHash('sha256').update(path).digest('hex').slice(0, 16);
}

// Resolves one directory with both mirrors under the same environment: OMC_STATE_DIR set to stateDir (unset when it is
// undefined), and git removed from PATH when withoutGit is set. The built resolver is skipped, so both mirrors take their inline path.
async function resolveInBothMirrors(directory: string, stateDir: string | undefined, withoutGit: boolean): Promise<{ esm: string; cjs: string }> {
  const esm = (await import('../../scripts/lib/state-root.mjs')) as unknown as StateRootResolver;
  const cjs = createRequire(import.meta.url)('../../scripts/lib/state-root.cjs') as StateRootResolver;
  const savedPath = process.env.PATH;
  const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const savedStateDir = process.env.OMC_STATE_DIR;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  if (stateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = stateDir;
  if (withoutGit) process.env.PATH = '';
  try {
    return { esm: await esm.resolveOmcStateRoot(directory), cjs: await cjs.resolveOmcStateRoot(directory) };
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
  }
}

// A superproject with one submodule checkout, made by git. The library it adds has one commit, so the submodule can be added.
function freshSuperprojectSubmodule(): string {
  const root = mkdtempSync(join(longTmp, 'omc-state-root-super-'));
  fixtures.push(root);
  const git = {
    ...process.env,
    GIT_AUTHOR_NAME: 'omc-test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'omc-test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  const lib = join(root, 'lib');
  const superproject = join(root, 'super');
  mkdirSync(lib);
  mkdirSync(superproject);
  execFileSync('git', ['init', '-q', lib], { env: git, stdio: 'ignore' });
  writeFileSync(join(lib, 'README'), 'library\n');
  execFileSync('git', ['-C', lib, 'add', 'README'], { env: git, stdio: 'ignore' });
  execFileSync('git', ['-C', lib, 'commit', '-q', '-m', 'init'], { env: git, stdio: 'ignore' });
  execFileSync('git', ['init', '-q', superproject], { env: git, stdio: 'ignore' });
  execFileSync('git', ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub'], { env: git, stdio: 'ignore' });
  return join(superproject, 'sub');
}

describe('state-root CJS mirror without OMC_STATE_DIR', () => {
  it('names a repository by its root without git, in both mirrors', async () => {
    const dir = freshGitRepo();
    const resolved = await resolveInBothMirrors(dir, undefined, true);
    expect(resolved.cjs).toBe(resolved.esm);
    expect(resolved.esm).toBe(join(dir, '.omc'));
  });

  it('names a bare repository as outside git in both mirrors, with git off PATH and on', async () => {
    const root = mkdtempSync(join(longTmp, 'omc-state-root-bare-home-'));
    fixtures.push(root);
    const bare = join(root, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    for (const withoutGit of [true, false]) {
      const resolved = await resolveInBothMirrors(bare, undefined, withoutGit);
      expect(resolved.cjs).toBe(resolved.esm);
      expect(resolved.esm).toBe(join((await import('node:os')).homedir(), '.omc'));
    }
  });
});

describe('state-root CJS mirror with OMC_STATE_DIR', () => {
  it('names a repository by its root without git, in both mirrors', async () => {
    const dir = mkdtempSync(join(longTmp, 'omc-state-root-cjs-nogit-'));
    fixtures.push(dir);
    // An empty .git directory: the walk finds the repository, and with git off PATH only the walk can name it.
    mkdirSync(join(dir, '.git'));
    const stateDir = join(longTmp, 'omc-state-root-cjs-state');
    const resolved = await resolveInBothMirrors(dir, stateDir, true);
    expect(resolved.cjs).toBe(resolved.esm);
    expect(resolved.esm).toBe(join(stateDir, `${basename(dir)}-${hashOf(dir)}`));
  });

  it('names a submodule checkout by its own root in both mirrors, with git off PATH and on', async () => {
    const sub = freshSuperprojectSubmodule();
    const stateDir = join(longTmp, 'omc-state-root-cjs-sub-state');
    const withoutGit = await resolveInBothMirrors(sub, stateDir, true);
    expect(withoutGit.cjs).toBe(withoutGit.esm);
    expect(withoutGit.esm).toBe(join(stateDir, `${basename(sub)}-${hashOf(sub)}`));
    const withGit = await resolveInBothMirrors(sub, stateDir, false);
    expect(withGit.cjs).toBe(withGit.esm);
  });

  it('names a bare repository as outside git in both mirrors, with git off PATH and on', async () => {
    const root = mkdtempSync(join(longTmp, 'omc-state-root-bare-'));
    fixtures.push(root);
    const bare = join(root, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    const stateDir = join(longTmp, 'omc-state-root-bare-state');
    for (const withoutGit of [true, false]) {
      const resolved = await resolveInBothMirrors(bare, stateDir, withoutGit);
      expect(resolved.cjs).toBe(resolved.esm);
      expect(resolved.esm).toBe(join(stateDir, 'non-git'));
    }
  });
});

// The variables a HOME test sets: HOME and USERPROFILE, and the memory switches the session launch reads. All of them are restored afterwards.
const HOME_VARIABLES = ['HOME', 'USERPROFILE', 'OMC_MEMORY', 'OMC_MEMORY_BACKUP', 'OMC_STATE_DIR'] as const;

function withHomeEnv<T>(home: string, values: Record<string, string>, fn: () => T): T {
  const saved = HOME_VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of HOME_VARIABLES) delete process.env[name];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  Object.assign(process.env, values);
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// A real directory and a link to it, the way a $HOME reached through a symlink looks. The link sits in a fixture directory of its own.
function linkedHome(): { home: string; link: string } {
  const base = mkdtempSync(join(longTmp, 'omc-state-root-link-'));
  fixtures.push(base);
  const home = join(base, 'real');
  mkdirSync(home);
  const link = join(base, 'home');
  symlinkSync(home, link, 'junction');
  return { home, link };
}

// A superproject that is the HOME of a test: a git repository with one submodule `sub`, and a directory `sub/src` inside the submodule.
function homeSuperproject(): { home: string; src: string } {
  const home = mkdtempSync(join(longTmp, 'omc-state-root-home-super-'));
  const lib = mkdtempSync(join(longTmp, 'omc-state-root-home-lib-'));
  fixtures.push(home, lib);
  const git = {
    ...process.env,
    GIT_AUTHOR_NAME: 'omc-test',
    GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
    GIT_COMMITTER_NAME: 'omc-test',
    GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
  };
  execFileSync('git', ['init', '-q', lib], { env: git, stdio: 'ignore' });
  writeFileSync(join(lib, 'README'), 'library\n');
  execFileSync('git', ['-C', lib, 'add', 'README'], { env: git, stdio: 'ignore' });
  execFileSync('git', ['-C', lib, 'commit', '-q', '-m', 'init'], { env: git, stdio: 'ignore' });
  execFileSync('git', ['init', '-q', home], { env: git, stdio: 'ignore' });
  execFileSync('git', ['-C', home, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub'], { env: git, stdio: 'ignore' });
  // `submodule add` records the library path as origin. Without origin the project identifier is named by the path, as identifierOf expects.
  execFileSync('git', ['-C', join(home, 'sub'), 'remote', 'remove', 'origin'], { env: git, stdio: 'ignore' });
  const src = join(home, 'sub', 'src');
  mkdirSync(src, { recursive: true });
  return { home, src };
}

// The snapshot a backup writes at `time`: a folder under backups/memory named by its time, whose first line is the header.
function writeSnapshot(omcRoot: string, projectId: string, checkout: string, time: number): void {
  const dir = join(omcRoot, 'backups', 'memory');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${new Date(time).toISOString().replace(/[:.]/g, '-')}.ndjson`), `${JSON.stringify({ projectId, checkout })}\n`);
}

// The project identifier of a root without an origin: its name and the hash of its path, as getProjectIdentifier gives it.
function identifierOf(root: string): string {
  return `${basename(root)}-${hashOf(root)}`;
}

const HOUR_MS = 3_600_000;
const SNAPSHOT_TIME = Date.UTC(2027, 0, 1, 10);

describe('workspace root under a HOME reached through a symlink', () => {
  it('does not take the workspace marker at HOME for a repository under it, and still finds a nearer one', async () => {
    const { findWorkspaceRoot } = await import('../../scripts/lib/state-root.mjs');
    const { home, link } = linkedHome();
    writeFileSync(join(home, '.omc-workspace'), '{"id":"home-marker"}\n');
    const repo = join(home, 'repo');
    const workspace = join(home, 'workspace');
    const nested = join(workspace, 'repo');
    mkdirSync(repo);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"workspace"}\n');
    withHomeEnv(link, {}, () => {
      expect(findWorkspaceRoot(repo, {})).toBeNull();
      expect(findWorkspaceRoot(nested, {})).toBe(workspace);
    });
  });
});

describe('memory backup launch under a HOME that is a repository or a symlink', () => {
  it('finds the snapshot of a submodule directory under OMC_STATE_DIR when HOME is the superproject', async () => {
    const { startMemoryBackupInBackground } = await import('../../scripts/lib/memory-session-launch.mjs');
    const { home, src } = homeSuperproject();
    const memoryOmc = join(src, '.omc');
    writeSnapshot(memoryOmc, identifierOf(src), '.', SNAPSHOT_TIME);
    const env: Record<string, string> = { OMC_MEMORY: '1', OMC_MEMORY_BACKUP: '1', OMC_STATE_DIR: join(longTmp, 'omc-state-root-launch-state') };
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    withHomeEnv(home, env, () => {
      expect(startMemoryBackupInBackground({ projectRoot: src, memoryOmc, env, now: SNAPSHOT_TIME + HOUR_MS, spawn })).toBe(false);
      expect(spawned).toHaveLength(0);
      expect(startMemoryBackupInBackground({ projectRoot: src, memoryOmc, env, now: SNAPSHOT_TIME + 25 * HOUR_MS, spawn })).toBe(true);
      expect(spawned).toHaveLength(1);
    });
  });

  it('names a repository under a HOME reached through a symlink by its own root, not by the marker at HOME', async () => {
    const { startMemoryBackupInBackground } = await import('../../scripts/lib/memory-session-launch.mjs');
    const { home, link } = linkedHome();
    writeFileSync(join(home, '.omc-workspace'), '{"id":"home-marker"}\n');
    const repo = join(home, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    const url = 'https://example.invalid/repo.git';
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', url], { stdio: 'ignore' });
    const memoryOmc = join(repo, '.omc');
    // With an origin the project identifier is named by the origin URL, so the expected name does not depend on how the path is written.
    writeSnapshot(memoryOmc, `${basename(repo)}-${hashOf(url)}`, '.', SNAPSHOT_TIME);
    const env: Record<string, string> = { OMC_MEMORY_BACKUP: '1' };
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    withHomeEnv(link, env, () => {
      expect(startMemoryBackupInBackground({ projectRoot: repo, memoryOmc, env, now: SNAPSHOT_TIME + HOUR_MS, spawn })).toBe(false);
      expect(spawned).toHaveLength(0);
      expect(startMemoryBackupInBackground({ projectRoot: repo, memoryOmc, env, now: SNAPSHOT_TIME + 25 * HOUR_MS, spawn })).toBe(true);
      expect(spawned).toHaveLength(1);
    });
  });

  it('names a workspace inside a HOME repository by the workspace, not by HOME, under OMC_STATE_DIR', async () => {
    const { startMemoryBackupInBackground } = await import('../../scripts/lib/memory-session-launch.mjs');
    const base = mkdtempSync(join(longTmp, 'omc-state-root-home-workspace-'));
    fixtures.push(base);
    const home = join(base, 'home');
    mkdirSync(home);
    execFileSync('git', ['init', '-q', home], { stdio: 'ignore' });
    const workspace = join(home, 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"home-workspace"}\n');
    const memoryOmc = join(workspace, '.omc');
    // The workspace identifier of a marker with an id is its id and a hash of it, as workspaceIdentifier names it.
    writeSnapshot(memoryOmc, `home-workspace-${hashOf('home-workspace')}`, '.', SNAPSHOT_TIME);
    const env: Record<string, string> = { OMC_MEMORY_BACKUP: '1', OMC_STATE_DIR: join(base, 'state') };
    const spawned: unknown[][] = [];
    const spawn = (...args: unknown[]) => { spawned.push(args); return { on: () => {}, unref: () => {} }; };
    withHomeEnv(home, env, () => {
      expect(startMemoryBackupInBackground({ projectRoot: workspace, memoryOmc, env, now: SNAPSHOT_TIME + HOUR_MS, spawn })).toBe(false);
      expect(spawned).toHaveLength(0);
      expect(startMemoryBackupInBackground({ projectRoot: workspace, memoryOmc, env, now: SNAPSHOT_TIME + 25 * HOUR_MS, spawn })).toBe(true);
      expect(spawned).toHaveLength(1);
    });
  });
});
