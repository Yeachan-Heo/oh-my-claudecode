import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, parse } from 'path';
import { resolveMemoryLocation } from '../memory-location.js';
import { getProjectIdentifier } from '../worktree-paths.js';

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
