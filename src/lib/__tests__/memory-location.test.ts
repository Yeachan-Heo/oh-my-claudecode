import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { dirname, join, parse } from 'path';
import { checkoutIdentity, legacyProjectMemoryPath, memoryStateRoot, resolveMemoryLocation } from '../memory-location.js';
import { memoryEgress } from '../external-policy.js';
import { clearSecurityConfigCache } from '../security-config.js';
import { folderProjectMemoryPath, getOmcRoot, getProjectIdentifier } from '../worktree-paths.js';
import { gitCommonDirOf, memoryProjectOf } from '../../../scripts/lib/memory-project.mjs';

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
  git(superproject, 'commit', '-q', '-m', 'add sub');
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

  it('computes a remembered location again once a .git appears above its directory', () => {
    const x = join(base, 'cache-x');
    const src = join(x, 'src');
    mkdirSync(src, { recursive: true });
    setHome(join(base, 'home'));
    const env = { ...process.env, OMC_STATE_DIR: '' };

    expect(resolveMemoryLocation(src, env)).toEqual({ ok: true, projectRoot: src, omcRoot: join(src, '.omc'), sharedLegacy: null });
    execFileSync('git', ['init', '-q', x]);
    expect(resolveMemoryLocation(src, env)).toEqual({ ok: true, projectRoot: x, omcRoot: join(x, '.omc'), sharedLegacy: null });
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

  it('prefixes the identity of a repository inside a workspace with its path from the workspace root', () => {
    const ws = join(root, 'ws2');
    const a = join(ws, 'a');
    mkdirSync(a, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    git(a, 'init', '-q');
    git(a, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(ws, 'wt');
    git(a, 'worktree', 'add', '-q', worktree, '-b', 'feature');

    expect(checkoutIdentity(a)).toBe('a:.');
    expect(checkoutIdentity(worktree)).toBe('a:worktrees/wt');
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
    mkdirSync(join(container, 'docs'));
    const separate = join(base, 'separate');
    execFileSync('git', ['init', '-q', '--separate-git-dir', join(base, 'separate.git-dir'), separate]);
    git(separate, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(separate, 'config', 'core.worktree', separate);
    const separateWorktree = join(base, 'separate-worktree');
    git(separate, 'worktree', 'add', '-q', separateWorktree, '-b', 'separate-feature');
    const submoduleCase = join(base, 'sub-case');
    mkdirSync(submoduleCase);
    const { sub } = makeSubmodule(submoduleCase);
    const folder = join(base, 'folder');
    mkdirSync(folder);
    return { repo, src: join(repo, 'src'), worktree, bare, bareWorktree, container, containerDocs: join(container, 'docs'), separate, separateWorktree, sub, folder };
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

  it('gives a folder inside a container the memory of the container bare repository', () => {
    const dirs = layouts();
    const env = { ...process.env, OMC_STATE_DIR: '' };
    expect(resolveMemoryLocation(dirs.containerDocs, env)).toMatchObject({ ok: true, projectRoot: join(dirs.container, '.bare') });
  });

  it('refuses a linked worktree of a --separate-git-dir repository whose core.worktree does not name its main worktree', () => {
    const separate = join(base, 'unnamed-separate');
    execFileSync('git', ['init', '-q', '--separate-git-dir', join(base, 'unnamed-separate.git-dir'), separate]);
    git(separate, 'commit', '-q', '--allow-empty', '-m', 'init');
    const linked = join(base, 'unnamed-separate-worktree');
    git(separate, 'worktree', 'add', '-q', linked, '-b', 'unnamed-feature');
    const env = { ...process.env, OMC_STATE_DIR: '' };

    expect(resolveMemoryLocation(linked, env)).toEqual({
      ok: false,
      reason: `${linked}: core.worktree does not name the main worktree`,
      transient: false,
    });
  });

  it('refuses a linked worktree of a superproject submodule whose checkout is not initialized in the main worktree', () => {
    const superBase = join(base, 'uninit-case');
    mkdirSync(superBase);
    const { superproject } = makeSubmodule(superBase);
    const superWorktree = join(base, 'uninit-worktree');
    git(superproject, 'worktree', 'add', '-q', superWorktree, '-b', 'feature');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q'], { cwd: superWorktree });
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'deinit', '-f', '-q', 'sub'], { cwd: superproject });
    const env = { ...process.env, OMC_STATE_DIR: '' };
    const checkout = join(superWorktree, 'sub');

    expect(resolveMemoryLocation(checkout, env)).toEqual({
      ok: false,
      reason: `${checkout}: submodule checkout is missing or not initialized in the main worktree of its superproject`,
      transient: false,
    });
  });

  it('refuses a folder whose .git names a linked worktree that names another checkout back', () => {
    const repo = join(base, 'back-repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(base, 'back-worktree');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'back-feature');
    const folder = join(base, 'back-folder');
    mkdirSync(folder);
    writeFileSync(join(folder, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'back-worktree')}\n`);
    const env = { ...process.env, OMC_STATE_DIR: '' };

    expect(resolveMemoryLocation(folder, env)).toEqual({
      ok: false,
      reason: `${folder}: the git directory of this linked worktree does not name it back`,
      transient: false,
    });
  });

  it('names no checkout when a .git file names a git directory that is missing', () => {
    const broken = join(base, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), `gitdir: ${join(base, 'missing.git')}\n`);

    expect(checkoutIdentity(broken)).toBeNull();
  });

  it('names a bare repository, a container and a submodule by the checkout their memory belongs to', () => {
    const dirs = layouts();
    expect(checkoutIdentity(dirs.bare)).toBe('.');
    expect(checkoutIdentity(dirs.container)).toBe('.');
    expect(checkoutIdentity(dirs.sub)).toBe('.');
  });
});

// The project rule of scripts/lib/memory-project.mjs, which the standalone scripts import as well: each layout of table 1A, and the
// invariants P1-P4. The fixtures live under the temp directory, so the workspace is passed to memoryProjectOf explicitly.
describe('memory project: table 1A layouts and invariants P1-P4', () => {
  let base: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let originalPath: string | undefined;
  let previousCeilings: string | undefined;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-project-')));
    mkdirSync(join(base, 'home'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    originalPath = process.env.PATH;
    previousCeilings = process.env.GIT_CEILING_DIRECTORIES;
    delete process.env.GIT_CEILING_DIRECTORIES;
    process.env.HOME = join(base, 'home');
    process.env.USERPROFILE = join(base, 'home');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousCeilings === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeilings;
    restorePath();
  });

  function restorePath(): void {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }

  // The environment read at call time: a test that changes PATH must not see a copy made earlier.
  function stateEnv(): NodeJS.ProcessEnv {
    return { ...process.env, OMC_STATE_DIR: '' };
  }

  function repo(dir: string): string {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
    return dir;
  }

  // A directory whose only executable `git` is a POSIX script with the given lines, used as PATH.
  function fakeGitBin(name: string, lines: string[]): string {
    const bin = mkdtempSync(join(base, `${name}-`));
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', ...lines, ''].join('\n'));
    chmodSync(join(bin, 'git'), 0o755);
    return bin;
  }

  // The layouts of table 1A, by name.
  function table1A() {
    const repoDir = repo(join(base, 'repo'));
    mkdirSync(join(repoDir, 'src'));
    const linked = join(base, 'linked');
    git(repoDir, 'worktree', 'add', '-q', linked, '-b', 'linked');
    // A folder whose .git names a linked worktree that names another checkout back.
    const unnamedBack = join(base, 'unnamed-back');
    mkdirSync(unnamedBack);
    writeFileSync(join(unnamedBack, '.git'), `gitdir: ${join(repoDir, '.git', 'worktrees', 'linked')}\n`);
    // A container: a bare repository in .bare, named by a .git file.
    const container = join(base, 'container');
    mkdirSync(container);
    execFileSync('git', ['clone', '-q', '--bare', repoDir, join(container, '.bare')]);
    writeFileSync(join(container, '.git'), 'gitdir: ./.bare\n');
    mkdirSync(join(container, 'docs'));
    // A bare repository that lies in the .git directory of its folder.
    const bareInGit = join(base, 'bare-in-git');
    mkdirSync(bareInGit);
    execFileSync('git', ['clone', '-q', '--bare', repoDir, join(bareInGit, '.git')]);
    // A submodule that is initialized in a linked worktree of the superproject, but not in its main worktree.
    const subCase = join(base, 'sub-case');
    mkdirSync(subCase);
    const { superproject } = makeSubmodule(subCase);
    const superWorktree = join(base, 'sub-worktree');
    git(superproject, 'worktree', 'add', '-q', superWorktree, '-b', 'sub-feature');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q'], { cwd: superWorktree });
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'deinit', '-f', '-q', 'sub'], { cwd: superproject });
    // A submodule inside a workspace whose root is not a repository.
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const wsSub = makeSubmodule(ws).sub;
    return {
      repo: repoDir,
      src: join(repoDir, 'src'),
      linked,
      unnamedBack,
      container,
      containerDocs: join(container, 'docs'),
      bareInGit,
      uninitialized: join(superWorktree, 'sub'),
      ws,
      wsSub,
    };
  }

  it('gives each layout of table 1A the project and identity of its column', () => {
    const dirs = table1A();

    expect(memoryProjectOf(dirs.unnamedBack, null)).toEqual({
      state: 'refused',
      reason: expect.stringContaining('does not name it back'),
      transient: false,
    });
    expect(memoryProjectOf(dirs.containerDocs, null)).toEqual({ state: 'project', root: join(dirs.container, '.bare'), identity: '.' });
    expect(memoryProjectOf(dirs.bareInGit, null)).toEqual({ state: 'project', root: join(dirs.bareInGit, '.git'), identity: '.' });
    expect(memoryProjectOf(dirs.uninitialized, null)).toEqual({
      state: 'refused',
      reason: expect.stringContaining('not initialized in the main worktree'),
      transient: false,
    });
    expect(memoryProjectOf(dirs.wsSub, dirs.ws)).toEqual({ state: 'project', root: dirs.ws, identity: 'super:.' });
    expect(memoryProjectOf(dirs.src, null)).toEqual({ state: 'project', root: dirs.repo, identity: '.' });
    expect(checkoutIdentity(dirs.src)).toBe('.');
  });

  it('gives the TypeScript resolver the project and identity of the scripts rule (P1)', () => {
    const dirs = table1A();
    for (const dir of [dirs.repo, dirs.src, dirs.linked, dirs.container, dirs.containerDocs, dirs.bareInGit]) {
      const project = memoryProjectOf(dir, null);
      expect(project.state, dir).not.toBe('refused');
      if (project.state === 'refused') continue;
      expect(resolveMemoryLocation(dir, stateEnv()), dir).toMatchObject({ ok: true, projectRoot: project.root });
      expect(checkoutIdentity(dir), dir).toBe(project.identity);
    }
  });

  it('gives a subdirectory the project and identity of its checkout root (P4)', () => {
    const dirs = table1A();
    mkdirSync(join(dirs.linked, 'src'));
    mkdirSync(join(dirs.wsSub, 'src'));
    const pairs: Array<[string, string, string | null]> = [
      [join(dirs.repo, 'src'), dirs.repo, null],
      [join(dirs.linked, 'src'), dirs.linked, null],
      [dirs.containerDocs, dirs.container, null],
      [join(dirs.wsSub, 'src'), dirs.wsSub, dirs.ws],
    ];
    for (const [sub, root, ws] of pairs) {
      expect(memoryProjectOf(sub, ws), sub).toEqual(memoryProjectOf(root, ws));
    }
    expect(memoryProjectOf(join(dirs.wsSub, 'src'), dirs.ws)).toEqual({ state: 'project', root: dirs.ws, identity: 'super:.' });
  });

  it('refuses a directory whose git fails, never names it a folder, and does not cache the refusal (P2, P3)', () => {
    if (process.platform === 'win32') return; // the fake git is a POSIX shell script
    const dirs = table1A();
    process.env.PATH = fakeGitBin('failing', ['exit 1']);

    expect(memoryProjectOf(dirs.src, null)).toEqual({ state: 'refused', reason: expect.stringContaining('git cannot read'), transient: true });
    expect(memoryProjectOf(dirs.linked, null)).toMatchObject({ state: 'refused', transient: true });
    expect(resolveMemoryLocation(dirs.src, stateEnv())).toMatchObject({ ok: false, transient: true });

    restorePath();
    expect(resolveMemoryLocation(dirs.src, stateEnv())).toMatchObject({ ok: true, projectRoot: dirs.repo });
  });

  it('names the repository of a .git directory when git is absent or refuses the owner, and refuses a .git file (P2)', () => {
    if (process.platform === 'win32') return; // the fake git is a POSIX shell script
    const dirs = table1A();

    process.env.PATH = mkdtempSync(join(base, 'no-git-'));
    expect(memoryProjectOf(dirs.src, null)).toEqual({ state: 'project', root: dirs.repo, identity: '.' });
    expect(memoryProjectOf(dirs.linked, null)).toEqual({ state: 'refused', reason: expect.stringContaining('git cannot read'), transient: false });

    process.env.PATH = fakeGitBin('dubious', ['echo "fatal: detected dubious ownership in repository" 1>&2', 'exit 128']);
    expect(memoryProjectOf(dirs.src, null)).toEqual({ state: 'project', root: dirs.repo, identity: '.' });
    expect(memoryProjectOf(dirs.linked, null)).toEqual({ state: 'refused', reason: expect.stringContaining('git cannot read'), transient: false });
  });

  it('names the common git directory of a checkout, and nothing outside git', () => {
    const dirs = table1A();
    expect(gitCommonDirOf(dirs.src)).toBe(join(dirs.repo, '.git'));
    expect(gitCommonDirOf(dirs.linked)).toBe(join(dirs.repo, '.git'));
    expect(gitCommonDirOf(join(base, 'home'))).toBeNull();
  });

  it('does not search above a GIT_CEILING_DIRECTORIES entry, but always searches the start directory', () => {
    const repoDir = repo(join(base, 'repo'));
    const mid = join(repoDir, 'mid');
    const sub = join(mid, 'sub');
    mkdirSync(sub, { recursive: true });

    process.env.GIT_CEILING_DIRECTORIES = mid;
    expect(memoryProjectOf(sub, null)).toEqual({ state: 'folder', root: sub, identity: '.' });
    process.env.GIT_CEILING_DIRECTORIES = repoDir;
    expect(memoryProjectOf(repoDir, null)).toEqual({ state: 'project', root: repoDir, identity: '.' });
    expect(memoryProjectOf(mid, null)).toEqual({ state: 'folder', root: mid, identity: '.' });

    delete process.env.GIT_CEILING_DIRECTORIES;
    expect(memoryProjectOf(sub, null)).toEqual({ state: 'project', root: repoDir, identity: '.' });
  });
});

// The memory egress of a directory reaches the whole memory location: a linked worktree shares its main worktree's switch when
// OMC_MEMORY=1, a submodule's own switch applies from its checkout and from below it, and a location unknown for a transient git
// failure forbids every send.
describe('memoryEgress: the security switch and an unknown memory location', () => {
  let base: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousMemory: string | undefined;
  let previousPath: string | undefined;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-policy-')));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousMemory = process.env.OMC_MEMORY;
    previousPath = process.env.PATH;
    process.env.HOME = join(base, 'home');
    process.env.USERPROFILE = join(base, 'home');
    delete process.env.OMC_MEMORY;
    clearSecurityConfigCache();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousMemory === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = previousMemory;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    clearSecurityConfigCache();
  });

  function disableExternalLLM(dir: string): void {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'omc.jsonc'), '{ "security": { "disableExternalLLM": true } }\n');
  }

  // A directory whose only `git` exits with an error, used as PATH: git cannot read any repository.
  function failingGitBin(): string {
    const bin = mkdtempSync(join(base, 'failing-git-'));
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'git'), 0o755);
    return bin;
  }

  it('applies the switch of the main worktree to its linked worktree, with OMC_MEMORY=1 only', () => {
    const repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(base, 'worktree');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'feature');
    const cwd = join(worktree, 'src');
    mkdirSync(cwd);
    disableExternalLLM(repo);

    expect(memoryEgress(cwd, worktree).disabled()).toBe(false);
    process.env.OMC_MEMORY = '1';
    expect(memoryEgress(cwd, worktree).disabled()).toBe(true);
  });

  it("applies a submodule's own switch from its checkout and from below it", () => {
    const { superproject, sub } = makeSubmodule(base);
    const cwd = join(sub, 'src');
    mkdirSync(cwd);
    disableExternalLLM(sub);

    expect(memoryEgress(cwd, superproject).disabled()).toBe(true);
    expect(memoryEgress(sub, superproject).disabled()).toBe(true);
  });

  it('forbids every send when git fails transiently and the memory location is unknown, with OMC_MEMORY=1 only', () => {
    if (process.platform === 'win32') return; // the fake git is a POSIX shell script
    const repo = join(base, 'repo');
    const cwd = join(repo, 'src');
    mkdirSync(cwd, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    process.env.PATH = failingGitBin();

    expect(resolveMemoryLocation(cwd)).toMatchObject({ ok: false, transient: true });
    expect(memoryEgress(cwd, repo).disabled()).toBe(false);
    process.env.OMC_MEMORY = '1';
    expect(memoryEgress(cwd, repo).disabled()).toBe(true);
  });

  it('does not forbid sends for a refusal that is not transient, with OMC_MEMORY=1', () => {
    const home = join(base, 'home');
    mkdirSync(home);
    process.env.OMC_MEMORY = '1';

    expect(resolveMemoryLocation(home)).toMatchObject({ ok: false, transient: false });
    expect(memoryEgress(home, home).disabled()).toBe(false);
  });
});

