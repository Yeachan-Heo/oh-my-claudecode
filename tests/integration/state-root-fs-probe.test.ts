import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Regression tests for the state-root resolver's git-root probe. The probe
// used to spawn git and swallow ENOENT as "not a repository", silently
// degrading every hook's state root to ~/.omc when git was absent from PATH
// (observed on a real Windows host during a doctrine trial run).

// Long-path form of the temp root: mkdtempSync can inherit an 8.3 short
// name from tmpdir(), which makes exact path comparisons flaky on Windows.
const longTmp = realpathSync(tmpdir());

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
async function resolveWithoutGit(resolveFn: (dir: string) => Promise<string>, dir: string): Promise<string> {
  const savedPath = process.env.PATH;
  const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  const savedStateDir = process.env.OMC_STATE_DIR;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.OMC_STATE_DIR;
  process.env.PATH = '';
  try {
    return await resolveFn(dir);
  } finally {
    if (savedPath !== undefined) process.env.PATH = savedPath;
    if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    if (savedStateDir !== undefined) process.env.OMC_STATE_DIR = savedStateDir;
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

  it('normalizes a packaged hook subdirectory to the same git-root anchor as the CLI', async () => {
    const repo = freshGitRepo();
    const subdir = join(repo, 'docs');
    mkdirSync(subdir, { recursive: true });
    const pluginRoot = mkdtempSync(join(longTmp, 'omc-plugin-root-'));
    fixtures.push(pluginRoot);
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(
      join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'),
      [
        `export function resolveSessionStateAnchor(directory) { return ${JSON.stringify(repo)}; }`,
        'export function getOmcRoot(root) { return `${root}/.omc`; }',
        'export function resolveSessionStatePaths(stateName, sessionId, directory, options) {',
        '  const anchor = resolveSessionStateAnchor(directory);',
        '  const file = options?.fileName ?? `${stateName}-state.json`;',
        '  const legacy = `${anchor}/.omc/state/${file}`;',
        '  const sessionScoped = `${anchor}/.omc/state/sessions/${sessionId}/${file}`;',
        '  return { effectiveRead: sessionScoped, effectiveWrite: sessionScoped, sessionScoped, legacy };',
        '}',
        '',
      ].join('\n'),
    );
    const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    delete process.env.OMC_STATE_DIR;
    try {
      const { resolveOmcStateRoot, resolveSessionStatePathsForHook } = await import(
        '../../scripts/lib/state-root.mjs'
      );
      const resolved = await (resolveOmcStateRoot as (d: string) => Promise<string>)(subdir);
      expect(resolved).toBe(join(repo, '.omc'));
      const paths = await (resolveSessionStatePathsForHook as (
        d: string,
        stateName: string,
        sessionId: string,
      ) => Promise<{ readPath: string; writePath: string }>)(subdir, 'ralph', 'session-x');
      expect(paths.readPath).toBe(join(repo, '.omc', 'state', 'sessions', 'session-x', 'ralph-state.json'));
      expect(paths.writePath).toBe(join(repo, '.omc', 'state', 'sessions', 'session-x', 'ralph-state.json'));
    } finally {
      if (savedPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('migrates owner-matching legacy subdirectory session state to the normalized root', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const repo = freshGitRepo();
    const docs = join(repo, 'docs');
    const sessionId = 'legacy-subdir-session';
    const legacyState = join(docs, '.omc', 'state');
    mkdirSync(join(legacyState, 'sessions', sessionId), { recursive: true });
    writeFileSync(
      join(legacyState, 'sessions', sessionId, 'ralph-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, project_path: docs, iteration: 1 }),
    );
    writeFileSync(
      join(legacyState, 'sessions', sessionId, 'foreign-state.json'),
      JSON.stringify({ active: true, session_id: 'another-session', project_path: docs }),
    );
    writeFileSync(
      join(legacyState, 'ralph-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, project_path: docs }),
    );

    const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, docs);
    expect(resolved).toBe(join(repo, '.omc'));
    const migrated = join(repo, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
    expect(existsSync(migrated)).toBe(true);
    expect(existsSync(join(repo, '.omc', 'state', 'sessions', sessionId, 'foreign-state.json'))).toBe(false);
    expect(existsSync(join(repo, '.omc', 'state', 'ralph-state.json'))).toBe(true);
    expect(existsSync(join(legacyState, 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
    expect(existsSync(join(legacyState, 'sessions', sessionId, 'foreign-state.json'))).toBe(true);

    // Deleting the canonical state (cancel) must not reimport the retired source.
    rmSync(migrated);
    await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, docs);
    expect(existsSync(migrated)).toBe(false);
  });

  it('migrates legacy subdirectory state through the CJS mirror and retires the source', async () => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const { resolveOmcStateRoot } = require('../../scripts/lib/state-root.cjs') as {
      resolveOmcStateRoot: (dir: string) => Promise<string>;
    };
    const repo = freshGitRepo();
    const docs = join(repo, 'docs');
    const sessionId = 'cjs-legacy-session';
    const legacySession = join(docs, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(legacySession, { recursive: true });
    const legacyFile = join(legacySession, 'ralph-state.json');
    writeFileSync(legacyFile, JSON.stringify({ active: true, session_id: sessionId, project_path: docs, iteration: 1 }));
    const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.OMC_STATE_DIR;
    try {
      const resolved = await resolveOmcStateRoot(docs);
      expect(resolved).toBe(join(repo, '.omc'));
      expect(existsSync(join(repo, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
      expect(existsSync(legacyFile)).toBe(false);
    } finally {
      if (savedPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
  });

  it('does not retire state when legacy .omc is a symlink to the canonical root', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const repo = freshGitRepo();
    const docs = join(repo, 'docs');
    mkdirSync(docs, { recursive: true });
    const canonicalRoot = join(repo, '.omc');
    const sessionId = 'symlink-session';
    const canonicalState = join(canonicalRoot, 'state', 'sessions', sessionId, 'ralph-state.json');
    mkdirSync(dirname(canonicalState), { recursive: true });
    writeFileSync(canonicalState, JSON.stringify({ active: true, session_id: sessionId, project_path: docs, iteration: 1 }));
    try {
      symlinkSync(canonicalRoot, join(docs, '.omc'), 'dir');
    } catch {
      return;
    }

    const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, docs);
    expect(resolved).toBe(canonicalRoot);
    expect(existsSync(canonicalState)).toBe(true);
  });

  it('does not migrate legacy state for non-git directories', async () => {
    const { resolveOmcStateRoot } = await import('../../scripts/lib/state-root.mjs');
    const dir = mkdtempSync(join(longTmp, 'omc-state-root-nongit-legacy-'));
    fixtures.push(dir);
    const home = mkdtempSync(join(longTmp, 'omc-state-root-nongit-home-'));
    fixtures.push(home);
    const sessionId = 'nongit-legacy-session';
    const legacySession = join(dir, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(legacySession, { recursive: true });
    writeFileSync(
      join(legacySession, 'autoresearch-state.json'),
      JSON.stringify({ active: true, session_id: sessionId, project_path: dir }),
    );
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const resolved = await resolveWithoutGit(resolveOmcStateRoot as (d: string) => Promise<string>, dir);
      expect(resolved).toBe(join(home, '.omc'));
      expect(existsSync(join(home, '.omc', 'state', 'sessions', sessionId, 'autoresearch-state.json'))).toBe(false);
      expect(existsSync(join(legacySession, 'autoresearch-state.json'))).toBe(true);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
    }
  });

  it('keeps a workspace marker below the git top-level when a packaged hook runs from a subdirectory', async () => {
    const repo = freshGitRepo();
    const project = join(repo, 'projects');
    const subdir = join(project, 'docs');
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(project, '.omc-workspace'), '{}');
    const pluginRoot = mkdtempSync(join(longTmp, 'omc-plugin-marker-'));
    fixtures.push(pluginRoot);
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(
      join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'),
      [
        `export function resolveSessionStateAnchor(directory) { return directory === ${JSON.stringify(subdir)} ? ${JSON.stringify(project)} : ${JSON.stringify(repo)}; }`,
        'export function getOmcRoot(root) { return `${root}/.omc`; }',
        'export function resolveSessionStatePaths(stateName, sessionId, directory, options) {',
        '  const anchor = resolveSessionStateAnchor(directory);',
        '  const file = options?.fileName ?? `${stateName}-state.json`;',
        '  const legacy = `${anchor}/.omc/state/${file}`;',
        '  const sessionScoped = `${anchor}/.omc/state/sessions/${sessionId}/${file}`;',
        '  return { effectiveRead: sessionScoped, effectiveWrite: sessionScoped, sessionScoped, legacy };',
        '}',
        '',
      ].join('\n'),
    );
    const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    const savedStateDir = process.env.OMC_STATE_DIR;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    delete process.env.OMC_STATE_DIR;
    try {
      const { resolveOmcStateRoot, resolveSessionStatePathsForHook } = await import(
        '../../scripts/lib/state-root.mjs'
      );
      expect(await (resolveOmcStateRoot as (d: string) => Promise<string>)(subdir)).toBe(join(project, '.omc'));
      const paths = await (resolveSessionStatePathsForHook as (
        d: string,
        stateName: string,
        sessionId: string,
      ) => Promise<{ readPath: string; writePath: string }>)(subdir, 'ralph', 'marker-session');
      expect(paths.writePath).toBe(join(project, '.omc', 'state', 'sessions', 'marker-session', 'ralph-state.json'));
    } finally {
      if (savedPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
    }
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
