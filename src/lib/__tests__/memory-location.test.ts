import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join, parse } from 'path';
import { checkoutIdentity, legacyProjectMemoryPath, memoryStateRoot, resolveMemoryLocation } from '../memory-location.js';
import { folderProjectMemoryPath, getOmcRoot, getProjectIdentifier } from '../worktree-paths.js';

// The memory location of a directory: its project root and the .omc that holds its wiki. Two folders that are no
// repository get two roots; a linked worktree gets the memory of its repository; a home directory or a filesystem root
// is refused; the shared ~/.omc is never a project.
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd });
}

// A superproject with one submodule `sub`, whose origin is a repository of its own.
function makeSubmodule(base: string): { superproject: string; sub: string } {
  const origin = join(base, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
  const superproject = join(base, 'super');
  mkdirSync(superproject);
  git(superproject, 'init', '-q');
  git(superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'sub');
  return { superproject, sub: join(superproject, 'sub') };
}

describe('resolveMemoryLocation', () => {
  let base: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  const env = { ...process.env, OMC_STATE_DIR: '' };

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-location-')));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  function setHome(home: string): void {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  }

  it('gives two folders outside git two different memory roots, each its own .omc', () => {
    const a = join(base, 'a');
    const b = join(base, 'b');
    mkdirSync(a);
    mkdirSync(b);
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(a, env)).toEqual({ ok: true, projectRoot: a, omcRoot: join(a, '.omc'), sharedLegacy: null });
    expect(resolveMemoryLocation(b, env)).toEqual({ ok: true, projectRoot: b, omcRoot: join(b, '.omc'), sharedLegacy: null });
  });

  it('uses the repository root and its .omc from a subdirectory of a repository', () => {
    const repo = join(base, 'repo');
    const sub = join(repo, 'src');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(sub, env)).toEqual({ ok: true, projectRoot: repo, omcRoot: join(repo, '.omc'), sharedLegacy: null });
  });

  it('gives a linked worktree the memory of its main worktree, from the worktree and its subdirectories', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(base, 'worktree');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    mkdirSync(join(worktree, 'src'));
    setHome(join(base, 'home'));

    const expected = { ok: true, projectRoot: repo, omcRoot: join(repo, '.omc'), sharedLegacy: null };
    expect(resolveMemoryLocation(worktree, env)).toEqual(expected);
    expect(resolveMemoryLocation(join(worktree, 'src'), env)).toEqual(expected);
  });

  it('gives a linked worktree of a bare repository the bare repository, which holds every worktree', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const bare = join(base, 'repo.git');
    execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
    const worktree = join(base, 'worktree');
    git(bare, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(worktree, env)).toEqual({ ok: true, projectRoot: bare, omcRoot: join(bare, '.omc'), sharedLegacy: null });
  });

  it('keeps a submodule as its own projectRoot and shares the .omc of its superproject, as getOmcRoot gives it', () => {
    const { superproject, sub } = makeSubmodule(base);
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(sub, env)).toEqual({
      ok: true,
      projectRoot: sub,
      omcRoot: join(superproject, '.omc'),
      sharedLegacy: null,
    });
  });

  it('gives a linked worktree of a submodule the submodule checkout, and so the .omc of its superproject', () => {
    const { superproject, sub } = makeSubmodule(base);
    const subWorktree = join(base, 'sub-worktree');
    git(sub, 'worktree', 'add', '-q', subWorktree, '-b', 'feature');
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(subWorktree, env)).toEqual({
      ok: true,
      projectRoot: sub,
      omcRoot: join(superproject, '.omc'),
      sharedLegacy: null,
    });
  });

  it('centralizes a repository and a bare repository under OMC_STATE_DIR by their identifiers, never under non-git', () => {
    const state = join(base, 'state');
    const withState = { ...process.env, OMC_STATE_DIR: state };
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const bare = join(base, 'repo.git');
    execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
    const folder = join(base, 'folder');
    mkdirSync(folder);
    setHome(join(base, 'home'));

    expect(resolveMemoryLocation(repo, withState)).toEqual({
      ok: true,
      projectRoot: repo,
      omcRoot: join(state, getProjectIdentifier(repo, withState)),
      sharedLegacy: null,
    });
    expect(resolveMemoryLocation(bare, withState)).toEqual({
      ok: true,
      projectRoot: bare,
      omcRoot: join(state, getProjectIdentifier(bare, withState)),
      sharedLegacy: null,
    });
    expect(resolveMemoryLocation(folder, withState)).toEqual({
      ok: true,
      projectRoot: folder,
      omcRoot: join(folder, '.omc'),
      sharedLegacy: null,
    });
  });

  it('refuses the home directory', () => {
    const home = join(base, 'home');
    mkdirSync(home);
    setHome(home);

    const result = resolveMemoryLocation(home, env);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: expect.stringContaining('home directory') });
  });

  it('refuses the filesystem root', () => {
    setHome(join(base, 'home'));

    const result = resolveMemoryLocation(parse(base).root, env);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ reason: expect.stringContaining('filesystem root') });
  });

  it('refuses a directory that does not exist or is a file', () => {
    setHome(join(base, 'home'));
    const file = join(base, 'note.txt');
    writeFileSync(file, 'x');

    expect(resolveMemoryLocation(join(base, 'missing'), env)).toMatchObject({ ok: false, reason: expect.stringContaining('cannot be read') });
    expect(resolveMemoryLocation(file, env)).toMatchObject({ ok: false, reason: expect.stringContaining('not a directory') });
  });

  it('does not treat a home directory that is a repository as the project: folders under it get their own .omc', () => {
    const home = join(base, 'home');
    const a = join(home, 'a');
    const b = join(home, 'b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b);
    execFileSync('git', ['init', '-q', home]);
    setHome(home);

    expect(resolveMemoryLocation(a, env)).toEqual({ ok: true, projectRoot: a, omcRoot: join(a, '.omc'), sharedLegacy: null });
    expect(resolveMemoryLocation(b, env)).toEqual({ ok: true, projectRoot: b, omcRoot: join(b, '.omc'), sharedLegacy: null });
    expect(resolveMemoryLocation(home, env)).toMatchObject({ ok: false });
  });

  it('reports the shared ~/.omc as sharedLegacy when it exists and is not the project memory', () => {
    const home = join(base, 'home');
    const project = join(base, 'project');
    mkdirSync(join(home, '.omc'), { recursive: true });
    mkdirSync(project, { recursive: true });
    setHome(home);

    expect(resolveMemoryLocation(project, env)).toEqual({
      ok: true,
      projectRoot: project,
      omcRoot: join(project, '.omc'),
      sharedLegacy: join(home, '.omc'),
    });
  });
});

// A workspace marker counts only outside the temp directory (isSensitiveStateLocation), so this fixture lives in the home
// directory of the run instead.
describe('resolveMemoryLocation in a workspace inside a repository', () => {
  let root: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(homedir(), 'memory-location-workspace-')));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('gives the workspace its own .omc, not the .omc of the repository that holds it', () => {
    const home = join(root, 'home');
    mkdirSync(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const repo = join(root, 'repo');
    const workspace = join(repo, 'ws');
    mkdirSync(join(workspace, 'app'), { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(join(workspace, '.omc-workspace'), '{}\n');

    expect(resolveMemoryLocation(join(workspace, 'app'), { ...process.env, OMC_STATE_DIR: '' })).toEqual({
      ok: true,
      projectRoot: workspace,
      omcRoot: join(workspace, '.omc'),
      sharedLegacy: null,
    });
  });
});

// Each layout of a repository gets the memory location its own project root resolves to again: resolve(projectRoot).omcRoot equals
// the omcRoot of the directory, with and without OMC_STATE_DIR. A bare repository, its container and its linked worktrees share one .omc.
describe('memory location layouts', () => {
  let base: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let home: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-layouts-')));
    home = join(base, 'home');
    mkdirSync(home);
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  // One of each layout under `base`, by name.
  function layouts(): Record<string, string> {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    mkdirSync(join(repo, 'src'));
    const bare = join(base, 'repo.git');
    execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
    const worktree = join(base, 'worktree');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    const bareWorktree = join(base, 'bare-worktree');
    git(bare, 'worktree', 'add', '-q', bareWorktree, '-b', 'bare-feature');
    const container = join(base, 'container');
    mkdirSync(container);
    execFileSync('git', ['clone', '-q', '--bare', repo, join(container, '.bare')]);
    writeFileSync(join(container, '.git'), 'gitdir: ./.bare\n');
    git(join(container, '.bare'), 'worktree', 'add', '-q', join(container, 'main'), '-b', 'container-feature');
    const separate = join(base, 'separate');
    execFileSync('git', ['init', '-q', '--separate-git-dir', join(base, 'separate.git-dir'), separate]);
    git(separate, 'commit', '-q', '--allow-empty', '-m', 'init');
    const separateWorktree = join(base, 'separate-worktree');
    git(separate, 'worktree', 'add', '-q', separateWorktree, '-b', 'separate-feature');
    const submoduleCase = join(base, 'sub-case');
    mkdirSync(submoduleCase);
    const { sub } = makeSubmodule(submoduleCase);
    const folder = join(base, 'folder');
    mkdirSync(folder);
    return { repo, src: join(repo, 'src'), worktree, bare, bareWorktree, container, separate, separateWorktree, sub, folder };
  }

  it('resolves every layout so that resolve(projectRoot).omcRoot equals its omcRoot, with and without OMC_STATE_DIR', () => {
    const dirs = layouts();
    for (const state of ['', join(base, 'state')]) {
      const env = { ...process.env, OMC_STATE_DIR: state };
      for (const [name, dir] of Object.entries(dirs)) {
        const first = resolveMemoryLocation(dir, env);
        expect(first.ok, name).toBe(true);
        if (!first.ok) continue;
        expect(resolveMemoryLocation(first.projectRoot, env), name).toMatchObject({ ok: true, omcRoot: first.omcRoot });
      }
    }
  });

  it('gives a bare repository, its container and their linked worktrees the .omc of the bare repository', () => {
    const dirs = layouts();
    const env = { ...process.env, OMC_STATE_DIR: '' };
    const bareOmc = join(dirs.bare, '.omc');
    expect(resolveMemoryLocation(dirs.bare, env)).toEqual({ ok: true, projectRoot: dirs.bare, omcRoot: bareOmc, sharedLegacy: null });
    expect(resolveMemoryLocation(dirs.bareWorktree, env)).toEqual({ ok: true, projectRoot: dirs.bare, omcRoot: bareOmc, sharedLegacy: null });
    const containerBare = join(dirs.container, '.bare');
    expect(resolveMemoryLocation(dirs.container, env)).toEqual({
      ok: true,
      projectRoot: containerBare,
      omcRoot: join(containerBare, '.omc'),
      sharedLegacy: null,
    });
    expect(resolveMemoryLocation(join(dirs.container, 'main'), env)).toMatchObject({ ok: true, projectRoot: containerBare });
  });

  it('gives a separate-git-dir main worktree and its linked worktree the same location', () => {
    const dirs = layouts();
    const env = { ...process.env, OMC_STATE_DIR: '' };
    const expected = { ok: true, projectRoot: dirs.separate, omcRoot: join(dirs.separate, '.omc'), sharedLegacy: null };
    expect(resolveMemoryLocation(dirs.separate, env)).toEqual(expected);
    expect(resolveMemoryLocation(dirs.separateWorktree, env)).toEqual(expected);
  });

  it('keeps the .omc of a linked worktree of a superproject submodule in the main worktree of the superproject', () => {
    const superBase = join(base, 'super-case');
    mkdirSync(superBase);
    const { superproject, sub } = makeSubmodule(superBase);
    const superWorktree = join(base, 'super-worktree');
    git(superproject, 'worktree', 'add', '-q', superWorktree, '-b', 'feature');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q'], { cwd: superWorktree });
    const env = { ...process.env, OMC_STATE_DIR: '' };

    expect(resolveMemoryLocation(join(superWorktree, 'sub'), env)).toEqual({
      ok: true,
      projectRoot: sub,
      omcRoot: join(superproject, '.omc'),
      sharedLegacy: null,
    });
  });

  it('does not send a workspace marker in a sensitive place to the home directory for a bare repository', () => {
    const ws = join(base, 'ws');
    mkdirSync(ws);
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const repo = join(base, 'ws-repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const bare = join(ws, 'repo.git');
    execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
    const worktree = join(ws, 'wt');
    git(bare, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    const env = { ...process.env, OMC_STATE_DIR: '' };

    const fromBare = resolveMemoryLocation(bare, env);
    expect(fromBare).toEqual({ ok: true, projectRoot: bare, omcRoot: join(bare, '.omc'), sharedLegacy: null });
    expect(resolveMemoryLocation(worktree, env)).toEqual(fromBare);
    expect(fromBare.ok && fromBare.omcRoot).not.toBe(join(home, '.omc'));
  });

  it('names the checkout by its git directory relative to the common directory', () => {
    const dirs = layouts();
    expect(checkoutIdentity(dirs.repo)).toBe('.');
    expect(checkoutIdentity(dirs.worktree)).toBe('worktrees/worktree');
    expect(checkoutIdentity(dirs.folder)).toBe('.');
  });

  it('names the per-folder project memory file of a folder outside git, and only once that file exists', () => {
    const dirs = layouts();
    const legacy = folderProjectMemoryPath(dirs.folder);
    expect(legacyProjectMemoryPath(dirs.folder)).toBeNull();
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, '{}\n');
    expect(legacyProjectMemoryPath(dirs.folder)).toBe(legacy);
    expect(legacyProjectMemoryPath(dirs.repo)).toBeNull();
  });

  it('returns the .omc of the location under OMC_MEMORY=1, throws the reason of a refusal, and is getOmcRoot without the switch', () => {
    const dirs = layouts();
    const plain = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' };
    expect(memoryStateRoot(dirs.repo, { ...plain, OMC_MEMORY: '1' })).toBe(join(dirs.repo, '.omc'));
    expect(() => memoryStateRoot(home, { ...plain, OMC_MEMORY: '1' })).toThrow(/^Memory location refused: .*home directory/);
    expect(memoryStateRoot(dirs.folder, plain)).toBe(getOmcRoot(dirs.folder, plain));
  });
});

