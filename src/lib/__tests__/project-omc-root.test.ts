import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { createRequire } from 'module';
import { join } from 'path';
import { getProjectIdentifier, projectOmcRoot } from '../worktree-paths.js';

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

  it('names the same centralized directory for a repository with a separate git directory', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      projectOmcRoot(directory: string): Promise<string>;
    };
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '--separate-git-dir', join(dir, 'separate.git'), repo]);
    process.env.OMC_STATE_DIR = join(dir, 'state');
    expect(await stateRoot.projectOmcRoot(repo)).toBe(projectOmcRoot(repo, { ...process.env }));
  });

  it('names the same centralized directory for a submodule and a bare repository, both without an origin', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      projectOmcRoot(directory: string): Promise<string>;
    };
    const git = {
      ...process.env,
      GIT_AUTHOR_NAME: 'omc-test',
      GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
      GIT_COMMITTER_NAME: 'omc-test',
      GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
    };
    const lib = join(dir, 'lib');
    const superproject = join(dir, 'super');
    const bare = join(dir, 'bare.git');
    mkdirSync(lib);
    mkdirSync(superproject);
    execFileSync('git', ['init', '-q', lib], { env: git });
    writeFileSync(join(lib, 'README'), 'library\n');
    execFileSync('git', ['-C', lib, 'add', 'README'], { env: git });
    execFileSync('git', ['-C', lib, 'commit', '-q', '-m', 'init'], { env: git });
    execFileSync('git', ['init', '-q', superproject], { env: git });
    execFileSync('git', ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub'], { env: git });
    const sub = join(superproject, 'sub');
    execFileSync('git', ['-C', sub, 'remote', 'remove', 'origin'], { env: git });
    execFileSync('git', ['init', '-q', '--bare', bare], { env: git });
    process.env.OMC_STATE_DIR = join(dir, 'state');

    for (const project of [sub, bare]) {
      expect(await stateRoot.projectOmcRoot(project)).toBe(projectOmcRoot(project, { ...process.env }));
    }
  });
});

// The workspace identifier of the hook resolver must be the one getProjectIdentifier gives for the same marker. Both read the marker with
// its byte order mark removed before the JSON is parsed.
describe('workspace identifier of the hook resolver and getProjectIdentifier', () => {
  const KEYS = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT'] as const;
  let dir: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-workspace-id-')));
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    mkdirSync(join(dir, 'home'));
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('names a marker without a byte order mark by its id', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      workspaceIdentifier(workspaceRoot: string): string;
    };
    const workspace = join(dir, 'ws');
    mkdirSync(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"bom-ws"}');
    const env = { ...process.env, OMC_DISABLE_MULTIREPO: '' };
    const identifier = getProjectIdentifier(workspace, env);
    expect(identifier).toMatch(/^bom-ws-[0-9a-f]{16}$/);
    expect(stateRoot.workspaceIdentifier(workspace)).toBe(identifier);
  });

  it('gives a marker with a byte order mark the same centralized directory in both mirrors', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      resolveOmcStateRoot(directory: string): Promise<string>;
    };
    const hookCjs = createRequire(import.meta.url)('../../../scripts/lib/state-root.cjs') as {
      resolveOmcStateRoot(directory: string): Promise<string>;
    };
    const workspace = join(dir, 'ws');
    mkdirSync(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '\uFEFF{"id":"bom-ws"}');
    const stateDir = join(dir, 'state');
    process.env.OMC_STATE_DIR = stateDir;
    process.env.CLAUDE_PLUGIN_ROOT = join(dir, 'no-plugin');
    const expected = join(stateDir, getProjectIdentifier(workspace, { ...process.env, OMC_DISABLE_MULTIREPO: '' }));
    expect(await stateRoot.resolveOmcStateRoot(workspace)).toBe(expected);
    expect(await hookCjs.resolveOmcStateRoot(workspace)).toBe(expected);
  });

  it('names a marker that starts with a byte order mark by its id too', async () => {
    const stateRoot = (await import('../../../scripts/lib/state-root.mjs')) as unknown as {
      workspaceIdentifier(workspaceRoot: string): string;
    };
    const workspace = join(dir, 'ws');
    mkdirSync(workspace);
    writeFileSync(join(workspace, '.omc-workspace'), '\uFEFF{"id":"bom-ws"}');
    const env = { ...process.env, OMC_DISABLE_MULTIREPO: '' };
    const identifier = getProjectIdentifier(workspace, env);
    expect(identifier).toMatch(/^bom-ws-[0-9a-f]{16}$/);
    expect(stateRoot.workspaceIdentifier(workspace)).toBe(identifier);
  });
});
