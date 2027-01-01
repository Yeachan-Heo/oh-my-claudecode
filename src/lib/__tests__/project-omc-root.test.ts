import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { projectOmcRoot } from '../worktree-paths.js';

// The .omc root of a project for the files a tool writes: the repository's .omc inside git (also from a subdirectory),
// and <project>/.omc outside git. The home directory is never the root of a non-git project.
describe('projectOmcRoot', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-project-root-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses <project>/.omc for a directory outside git', () => {
    const project = join(dir, 'plain');
    mkdirSync(project);
    expect(projectOmcRoot(project, { ...process.env, OMC_STATE_DIR: '' })).toBe(join(project, '.omc'));
  });

  it('uses the repository .omc from a subdirectory of a repository', () => {
    const repo = join(dir, 'repo');
    const sub = join(repo, 'sub');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    expect(projectOmcRoot(sub, { ...process.env, OMC_STATE_DIR: '' })).toBe(join(repo, '.omc'));
  });

  it('ignores a workspace marker in the temp directory: a project there gets its own .omc, a repository there its repository .omc', () => {
    const ws = join(dir, 'ws');
    const plain = join(ws, 'plain');
    const repo = join(ws, 'repo');
    mkdirSync(ws);
    writeFileSync(join(ws, '.omc-workspace'), '{}');
    mkdirSync(plain);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const env = { ...process.env, OMC_STATE_DIR: '' };
    expect(projectOmcRoot(plain, env)).toBe(join(plain, '.omc'));
    expect(projectOmcRoot(repo, env)).toBe(join(repo, '.omc'));
  });

  it('gives two non-git directories two different roots', () => {
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(a);
    mkdirSync(b);
    const env = { ...process.env, OMC_STATE_DIR: '' };
    expect(projectOmcRoot(a, env)).not.toBe(projectOmcRoot(b, env));
  });
});

// The hook resolver in scripts/lib/state-root.mjs must name the same root as projectOmcRoot for the same directory.
describe('projectOmcRoot and the hook state-root resolver', () => {
  const KEYS = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT'] as const;
  let dir: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-project-root-')));
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    mkdirSync(join(dir, 'home'));
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
    // No built dist beside this path, so the hook resolver uses its inline copy.
    process.env.CLAUDE_PLUGIN_ROOT = join(dir, 'no-plugin');
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the same root inside and outside git, with and without OMC_STATE_DIR', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      projectOmcRoot(directory: string): Promise<string>;
    };
    const plain = join(dir, 'plain');
    const repo = join(dir, 'repo');
    mkdirSync(plain);
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    const stateDir = join(dir, 'state');

    for (const customDir of [stateDir, undefined]) {
      if (customDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = customDir;
      for (const project of [plain, repo]) {
        expect(await stateRoot.projectOmcRoot(project)).toBe(projectOmcRoot(project, { ...process.env }));
      }
    }
  });
});
