/**
 * Project registry: identifiers, consent per directory, moves, replaced checkouts, copies and damaged files. Each test uses its own state root through OMC_HOME.
 */

import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  borrowsForeignGitDir,
  grantProjectConsent,
  listNotesFolders,
  listProjects,
  ProjectRegistryError,
  projectRegistryPath,
  registerProject,
  removeProject,
  resolveClientProject,
  resolveProject,
  revokeProjectConsent,
  setNotesConsent,
} from '../projects.js';

const PROJECTS_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'projects.ts')).href;
// One process: register the directory named in PROJECT_DIR. Several run at once to test that no entry is lost.
const REGISTER_CHILD = `
const { registerProject } = await import(process.env.PROJECTS_URL);
registerProject(process.env.PROJECT_DIR);
`;
const SLOW = 60_000;
// A bind mount gives a copy with the same inode and creation time as the original. Whether this process may make one depends on
// its privileges, so it is probed with a real mount rather than read from the user id.
function probeBindMount(): boolean {
  if (process.platform !== 'linux') return false;
  const from = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bind-from-')));
  const to = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-bind-to-')));
  let mounted = false;
  try {
    execFileSync('mount', ['--bind', from, to], { stdio: 'ignore' });
    mounted = true;
  } catch {
    // This process may not bind mount: the tests that need it are skipped.
  }
  if (mounted) execFileSync('umount', [to], { stdio: 'ignore' });
  rmSync(from, { recursive: true, force: true });
  rmSync(to, { recursive: true, force: true });
  return mounted;
}
const canBindMount = probeBindMount();
// Some Windows setups refuse to make a symbolic link without a privilege: the tests that need one are skipped there.
function probeSymlink(): boolean {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-link-')));
  try {
    mkdirSync(join(dir, 'target'));
    symlinkSync(join(dir, 'target'), join(dir, 'link'), 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const canSymlink = probeSymlink();

let base = '';
let savedOmcHome: string | undefined;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-projects-')));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(base, 'omc');
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(base, { recursive: true, force: true });
});

function plainDir(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function marker(dir: string, id: string): void {
  writeFileSync(join(dir, '.omc-workspace'), JSON.stringify({ id }));
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

function makeRepo(dir: string, remote: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['remote', 'add', 'origin', remote]);
  git(dir, ['commit', '--allow-empty', '-q', '-m', 'init']);
}

function registerInChild(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', REGISTER_CHILD], {
      env: { ...process.env, PROJECTS_URL, PROJECT_DIR: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

describe('project registry', () => {
  it('registers a directory without consent', () => {
    const dir = plainDir('alpha');
    const entry = registerProject(dir);

    expect(entry).toMatchObject({ name: 'alpha', consent: false });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(dir)]);
    expect(listProjects()).toEqual([entry]);
  });

  it('gives two directories outside git separate identifiers, and consent for one does not cover the other', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    const granted = grantProjectConsent(a);
    const other = registerProject(b);

    expect(other.id).not.toBe(granted.id);
    expect(resolveProject(a)?.consent).toBe(true);
    expect(resolveProject(b)?.consent).toBe(false);
  });

  it('treats checkouts of one repository as one entry that shares its consent', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    const main = grantProjectConsent(repo);
    const linked = registerProject(worktree);

    expect(linked.id).toBe(main.id);
    expect(linked.consent).toBe(true);
    expect(linked.paths.map((checkout) => checkout.path).sort()).toEqual(
      [realpathSync.native(repo), realpathSync.native(worktree)].sort(),
    );
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(worktree)?.consent).toBe(true);
  });

  it('gives two clones of one repository the same identifier, and each its own consent', () => {
    const first = join(base, 'a', 'tool');
    const second = join(base, 'b', 'tool');
    makeRepo(first, 'https://example.com/acme/tool.git');
    makeRepo(second, 'https://example.com/acme/tool.git');

    const granted = grantProjectConsent(first);
    const other = registerProject(second);

    expect(other.id).toBe(granted.id);
    expect(other.anchor).not.toEqual(granted.anchor);
    expect(other.consent).toBe(false);
    expect(resolveProject(first)?.consent).toBe(true);
    expect(resolveProject(second)?.consent).toBe(false);
    expect(listProjects()).toHaveLength(2);
  });

  it('keeps consent when a repository moves, and records its new path', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/moved.git');
    const entry = grantProjectConsent(before);

    renameSync(before, after);
    const moved = registerProject(after);

    expect(moved).toMatchObject({ id: entry.id, name: 'after', consent: true });
    expect(moved.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(after)]);
    expect(listProjects()).toHaveLength(1);
  });

  it('does not count a recorded path as the project once another directory stands there', () => {
    const old = join(base, 'old');
    const moved = join(base, 'moved');
    makeRepo(old, 'https://example.com/acme/first.git');
    const first = grantProjectConsent(old);
    renameSync(old, moved);
    mkdirSync(old);

    const entry = registerProject(moved);

    expect(entry).toMatchObject({ id: first.id, consent: true });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(moved)]);
    expect(resolveProject(old)).toBeNull();
  });

  it('does not pass the consent of a moved repository to another repository at its old path', () => {
    const old = join(base, 'old');
    const moved = join(base, 'moved');
    makeRepo(old, 'https://example.com/acme/first.git');
    const first = grantProjectConsent(old);
    renameSync(old, moved);
    registerProject(moved);

    makeRepo(old, 'https://example.com/acme/second.git');
    const second = registerProject(old);

    expect(second.id).not.toBe(first.id);
    expect(second.consent).toBe(false);
    expect(listProjects().find((project) => project.id === first.id)?.consent).toBe(true);
  });

  it('gives a different directory at the path of a registered directory a new entry without consent', () => {
    const original = plainDir('gamma');
    grantProjectConsent(original);

    // The original moves away first, so the new directory cannot reuse its inode.
    renameSync(original, join(base, 'gamma-moved'));
    mkdirSync(original);

    const entry = registerProject(original);
    expect(entry).toMatchObject({ name: 'gamma', consent: false });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(original)]);
    expect(listProjects()).toHaveLength(1);
    expect(grantProjectConsent(original).consent).toBe(true);
  });

  it('starts a directory whose recorded creation time differs without consent', () => {
    const dir = plainDir('zeta');
    grantProjectConsent(dir);
    // The recorded storage keeps its inode, but its creation time is not the one this directory has.
    const recorded = JSON.parse(readFileSync(projectRegistryPath(), 'utf8')) as {
      projects: { anchor: { birthNs: string } }[];
    };
    recorded.projects[0].anchor.birthNs = '1';
    writeFileSync(projectRegistryPath(), JSON.stringify(recorded));

    expect(registerProject(dir)).toMatchObject({ consent: false });
    expect(resolveProject(dir)?.consent).toBe(false);
    expect(listProjects()).toHaveLength(1);
  });

  it('replaces a stale checkout of the same repository when a new worktree takes its path', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    makeRepo(repo, 'https://example.com/acme/tool.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    const main = grantProjectConsent(repo);
    registerProject(worktree);

    rmSync(worktree, { recursive: true, force: true });
    git(repo, ['worktree', 'prune']);
    git(repo, ['worktree', 'add', '-q', '-b', 'again', worktree]);

    const entry = registerProject(worktree);

    expect(entry).toMatchObject({ id: main.id, consent: true });
    expect(entry.paths.map((checkout) => checkout.path).sort()).toEqual(
      [realpathSync.native(repo), realpathSync.native(worktree)].sort(),
    );
  });

  it('ignores GIT_DIR inherited from another checkout, so that checkout gets no consent or entry', () => {
    const a = join(base, 'a');
    const b = join(base, 'b');
    makeRepo(a, 'https://example.com/acme/first.git');
    makeRepo(b, 'https://example.com/acme/second.git');
    const granted = grantProjectConsent(a);

    vi.stubEnv('GIT_DIR', join(a, '.git'));
    const other = registerProject(b);

    expect(other).toMatchObject({ consent: false });
    expect(other.id).not.toBe(granted.id);
    expect(other.anchor.path).toBe(realpathSync.native(join(b, '.git')));
    expect(other.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(b)]);
    expect(resolveProject(b)?.consent).toBe(false);
    expect(grantProjectConsent(b).consent).toBe(true);
    expect(listProjects()).toHaveLength(2);
    expect(listProjects().find((project) => project.id === granted.id)).toMatchObject({
      consent: true,
      paths: [{ path: realpathSync.native(a) }],
    });
  });

  it('gives a directory that becomes a git repository a new entry without consent', () => {
    const dir = plainDir('iota');
    grantProjectConsent(dir);

    git(dir, ['init', '-q']);

    expect(registerProject(dir)).toMatchObject({ consent: false });
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(dir)?.consent).toBe(false);
    expect(grantProjectConsent(dir).consent).toBe(true);
  });

  it('gives a repository cloned again into the same place a new entry without consent', () => {
    const repo = join(base, 'repo');
    makeRepo(repo, 'https://example.com/acme/again.git');
    grantProjectConsent(repo);

    rmSync(repo, { recursive: true, force: true });
    makeRepo(repo, 'https://example.com/acme/again.git');

    expect(registerProject(repo)).toMatchObject({ consent: false });
    expect(listProjects()).toHaveLength(1);
  });

  it('keeps consent when a linked worktree is moved', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    const moved = join(base, 'moved-feature');
    makeRepo(repo, 'https://example.com/acme/moving.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    grantProjectConsent(worktree);

    renameSync(worktree, moved);
    const entry = registerProject(moved);

    expect(entry).toMatchObject({ consent: true });
    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(moved)]);
  });

  it.skipIf(process.platform === 'win32')('keeps consent when a repository moves and a link is left at its old path', () => {
    const before = join(base, 'before');
    const after = join(base, 'after');
    makeRepo(before, 'https://example.com/acme/linked-move.git');
    const entry = grantProjectConsent(before);

    renameSync(before, after);
    symlinkSync(after, before, 'dir');
    const moved = registerProject(after);

    expect(moved).toMatchObject({ id: entry.id, name: 'after', consent: true });
    expect(moved.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(after)]);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(before)?.consent).toBe(true);
  });

  it('refuses a copy of a linked worktree, whose git link names the checkout that still exists', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    const copy = join(base, 'repo-copy');
    makeRepo(repo, 'https://example.com/acme/linked.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    grantProjectConsent(worktree);

    cpSync(worktree, copy, { recursive: true });

    expect(() => registerProject(copy)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(copy)).toThrow(ProjectRegistryError);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(worktree)?.consent).toBe(true);
  });

  it.skipIf(!canBindMount)('refuses a copy of a storage that is still alive at its recorded path', () => {
    const repo = join(base, 'repo');
    const copy = join(base, 'copy');
    makeRepo(repo, 'https://example.com/acme/bound.git');
    grantProjectConsent(repo);
    mkdirSync(copy);

    // The copy has the inode and creation time of the original, at another path.
    execFileSync('mount', ['--bind', repo, copy]);
    try {
      expect(() => registerProject(copy)).toThrow(ProjectRegistryError);
      expect(() => resolveProject(copy)).toThrow(ProjectRegistryError);
      expect(listProjects()).toHaveLength(1);
      expect(resolveProject(repo)?.consent).toBe(true);
    } finally {
      execFileSync('umount', [copy]);
    }
  });

  it("refuses a directory whose .git file names another repository's git directory, and gives it no consent", () => {
    const repo = join(base, 'repo');
    const borrowing = join(base, 'borrowing');
    makeRepo(repo, 'https://example.com/acme/lent.git');
    grantProjectConsent(repo);
    mkdirSync(borrowing);
    writeFileSync(join(borrowing, '.git'), `gitdir: ${join(repo, '.git')}\n`);

    expect(() => registerProject(borrowing)).toThrow("git storage is another repository's");
    expect(() => grantProjectConsent(borrowing)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(borrowing)).toThrow(ProjectRegistryError);
    expect(borrowsForeignGitDir(borrowing)).toBe(true);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(repo)?.consent).toBe(true);
  });

  it.skipIf(!canSymlink)("refuses a directory whose .git is a link to another repository's git directory, and gives it no consent", () => {
    const repo = join(base, 'repo');
    const linking = join(base, 'linking');
    makeRepo(repo, 'https://example.com/acme/linked-git.git');
    grantProjectConsent(repo);
    mkdirSync(linking);
    symlinkSync(join(repo, '.git'), join(linking, '.git'), 'dir');

    expect(() => registerProject(linking)).toThrow('the .git entry is a symbolic link');
    expect(() => grantProjectConsent(linking)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(linking)).toThrow(ProjectRegistryError);
    expect(borrowsForeignGitDir(linking)).toBe(true);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(repo)?.consent).toBe(true);
  });

  it("refuses a .git directory whose commondir names another repository's git directory, and gives it no consent", () => {
    const repo = join(base, 'repo');
    const borrowing = join(base, 'borrowing');
    makeRepo(repo, 'https://example.com/acme/common.git');
    grantProjectConsent(repo);
    git(base, ['init', '-q', borrowing]);
    writeFileSync(join(borrowing, '.git', 'commondir'), `${join(repo, '.git')}\n`);

    expect(() => registerProject(borrowing)).toThrow(ProjectRegistryError);
    expect(() => grantProjectConsent(borrowing)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(borrowing)).toThrow(ProjectRegistryError);
    expect(borrowsForeignGitDir(borrowing)).toBe(true);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(repo)?.consent).toBe(true);
  });

  it('keeps a repository whose git directory lives elsewhere (--separate-git-dir) as its own storage', () => {
    const work = join(base, 'work');
    const gitDir = join(base, 'elsewhere.git');
    mkdirSync(work);
    git(base, ['init', '-q', '--separate-git-dir', gitDir, work]);

    expect(borrowsForeignGitDir(work)).toBe(false);
    expect(grantProjectConsent(work)).toMatchObject({ consent: true });
    expect(resolveProject(work)?.consent).toBe(true);
  });

  it('refuses a second checkout whose .git names the --separate-git-dir of a first checkout that still names it', () => {
    const first = join(base, 'first');
    const second = join(base, 'second');
    const gitDir = join(base, 'elsewhere.git');
    mkdirSync(first);
    git(base, ['init', '-q', '--separate-git-dir', gitDir, first]);
    grantProjectConsent(first);
    mkdirSync(second);
    writeFileSync(join(second, '.git'), `gitdir: ${gitDir}\n`);

    expect(() => registerProject(second)).toThrow('still used by the checkout');
    expect(() => grantProjectConsent(second)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(second)).toThrow(ProjectRegistryError);
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(first)?.consent).toBe(true);
  });

  it('takes a linked worktree of a --separate-git-dir checkout as a checkout of the same storage', () => {
    const main = join(base, 'main');
    const gitDir = join(base, 'elsewhere.git');
    const worktree = join(base, 'main-feature');
    mkdirSync(main);
    git(base, ['init', '-q', '--separate-git-dir', gitDir, main]);
    git(main, ['remote', 'add', 'origin', 'https://example.com/acme/separate.git']);
    git(main, ['commit', '--allow-empty', '-q', '-m', 'init']);
    git(main, ['worktree', 'add', '-q', '-b', 'feature', worktree]);

    const granted = grantProjectConsent(main);
    const linked = registerProject(worktree);

    expect(borrowsForeignGitDir(worktree)).toBe(false);
    expect(linked.id).toBe(granted.id);
    expect(linked.consent).toBe(true);
    expect(linked.paths.map((checkout) => checkout.path).sort()).toEqual(
      [realpathSync.native(main), realpathSync.native(worktree)].sort(),
    );
    expect(listProjects()).toHaveLength(1);
    expect(resolveProject(worktree)?.consent).toBe(true);
  });

  it('accepts a container whose bare repository lies inside it, and keeps that repository as its storage', () => {
    const container = join(base, 'container');
    mkdirSync(container);
    git(container, ['init', '-q', '--bare', '.bare']);
    writeFileSync(join(container, '.git'), 'gitdir: ./.bare\n');

    const entry = registerProject(container);

    expect(entry.paths.map((checkout) => checkout.path)).toEqual([realpathSync.native(container)]);
    expect(entry.anchor.path).toBe(realpathSync.native(join(container, '.bare')));
    expect(borrowsForeignGitDir(container)).toBe(false);
    expect(grantProjectConsent(container).consent).toBe(true);
    expect(resolveProject(container)?.consent).toBe(true);
  });

  it.skipIf(!canSymlink)('refuses a directory whose .git is a dangling link, instead of taking it for a plain folder', () => {
    const dir = join(base, 'dangling');
    mkdirSync(dir);
    symlinkSync(join(base, 'missing'), join(dir, '.git'));

    expect(() => registerProject(dir)).toThrow('git repository cannot be identified');
    expect(listProjects()).toHaveLength(0);
  });

  it('keeps a submodule as its own storage, apart from its superproject', () => {
    const parent = join(base, 'parent');
    const lib = join(base, 'lib');
    makeRepo(lib, 'https://example.com/acme/lib.git');
    makeRepo(parent, 'https://example.com/acme/parent.git');
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib']);
    const submodule = join(parent, 'vendor', 'lib');

    grantProjectConsent(parent);
    const entry = registerProject(submodule);

    expect(borrowsForeignGitDir(submodule)).toBe(false);
    expect(entry).toMatchObject({ consent: false });
    expect(entry.anchor).not.toEqual(resolveProject(parent)?.anchor);
    expect(resolveProject(parent)?.consent).toBe(true);
    expect(listProjects()).toHaveLength(2);
  });

  it('refuses a directory whose git metadata cannot be used, and registers nothing', () => {
    const dir = plainDir('nu');
    mkdirSync(join(dir, '.git'));

    expect(() => registerProject(dir)).toThrow(ProjectRegistryError);
    expect(() => grantProjectConsent(dir)).toThrow(ProjectRegistryError);
    expect(listProjects()).toEqual([]);
  });

  it('does not give one directory the consent of another with the same workspace marker identifier', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    marker(a, 'shared');
    marker(b, 'shared');

    const granted = grantProjectConsent(a);
    const other = registerProject(b);

    expect(other.id).toBe(granted.id);
    expect(resolveProject(b)?.consent).toBe(false);
  });

  it('grants and revokes consent for a directory, and refuses a directory that does not exist', () => {
    const dir = plainDir('epsilon');

    expect(grantProjectConsent(dir).consent).toBe(true);
    expect(resolveProject(dir)?.consent).toBe(true);
    expect(revokeProjectConsent(dir).consent).toBe(false);
    expect(() => grantProjectConsent(join(base, 'no-such'))).toThrow(ProjectRegistryError);
    expect(() => revokeProjectConsent(join(base, 'no-such'))).toThrow(ProjectRegistryError);
  });

  it('removes a project and its consent; registering the directory again starts without consent', () => {
    const dir = plainDir('kappa');
    const entry = grantProjectConsent(dir);

    expect(removeProject(entry.id)).toBe(true);
    expect(listProjects()).toEqual([]);
    expect(removeProject(entry.id)).toBe(false);
    expect(registerProject(dir).consent).toBe(false);
  });

  it('refuses a directory that does not exist', () => {
    expect(() => registerProject(join(base, 'missing'))).toThrow(ProjectRegistryError);
    expect(listProjects()).toEqual([]);
  });

  it.each([
    ['not json', 'not json'],
    ['a truncated document', '{"schemaVersion":1,"projects":[{'],
    ['a wrong shape', '{"schemaVersion":1,"projects":[{"id":"x"}]}'],
  ])('grants nothing and does not overwrite a registry holding %s', (_label, damaged) => {
    const dir = plainDir('eta');
    const path = projectRegistryPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, damaged);

    expect(() => registerProject(dir)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(dir)).toThrow(ProjectRegistryError);
    expect(() => listProjects()).toThrow(ProjectRegistryError);
    expect(() => grantProjectConsent(dir)).toThrow(ProjectRegistryError);
    expect(readFileSync(path, 'utf8')).toBe(damaged);
  });

  it.skipIf(process.platform === 'win32')('writes the registry with mode 0600', () => {
    registerProject(plainDir('theta'));

    expect(statSync(projectRegistryPath()).mode & 0o777).toBe(0o600);
  });

  it('keeps every entry when registrations run in parallel processes', async () => {
    const names = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
    const dirs = names.map((name) => plainDir(name));

    await Promise.all(dirs.map((dir) => registerInChild(dir)));

    expect(listProjects().map((project) => project.name).sort()).toEqual([...names].sort());
  }, SLOW);
});

describe('resolveClientProject', () => {
  beforeEach(() => {
    const home = plainDir('home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  it('uses the working directory when OMC_MEMORY_PROJECT is unset', () => {
    const dir = plainDir('alpha');

    expect(resolveClientProject({}, dir)).toMatchObject({
      ok: true,
      project: { root: realpathSync.native(dir), name: 'alpha', source: 'cwd' },
    });
  });

  it('takes the git top-level of the working directory as the project root', () => {
    const repo = join(base, 'repo');
    const sub = join(repo, 'src');
    makeRepo(repo, 'https://example.com/acme/client.git');
    mkdirSync(sub);

    expect(resolveClientProject({}, sub)).toMatchObject({
      ok: true,
      project: { root: realpathSync.native(repo), name: 'repo', source: 'cwd' },
    });
  });

  it('resolves OMC_MEMORY_PROJECT to its own directory and not to the working directory', () => {
    const work = plainDir('work');
    const target = plainDir('target');

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: target }, work)).toMatchObject({
      ok: true,
      project: { root: realpathSync.native(target), name: 'target', source: 'env' },
    });
  });

  it('takes the git top-level when OMC_MEMORY_PROJECT names a subdirectory of a repository', () => {
    const repo = join(base, 'repo');
    const sub = join(repo, 'docs');
    makeRepo(repo, 'https://example.com/acme/subdir.git');
    mkdirSync(sub);

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: sub }, base)).toMatchObject({
      ok: true,
      project: { root: realpathSync.native(repo), source: 'env' },
    });
  });

  it('refuses an empty OMC_MEMORY_PROJECT instead of falling back to the working directory', () => {
    const dir = plainDir('alpha');

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: '' }, dir)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('is set but empty'),
    });
  });

  it('refuses a relative OMC_MEMORY_PROJECT and a relative working directory', () => {
    const dir = plainDir('alpha');

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: 'relative/project' }, dir)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('must be an absolute path'),
    });
    expect(resolveClientProject({}, 'relative/project')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('must be an absolute path'),
    });
  });

  it('refuses a missing directory named by OMC_MEMORY_PROJECT, and a missing working directory', () => {
    const missing = join(base, 'missing');

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: missing }, base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('does not exist'),
    });
    expect(resolveClientProject({}, missing)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('does not exist'),
    });
  });

  it('refuses a file named by OMC_MEMORY_PROJECT, because a project is a directory', () => {
    const file = join(base, 'note.txt');
    writeFileSync(file, 'not a project\n');

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: file }, base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('is not a directory'),
    });
  });

  it('refuses the home directory, whether named by OMC_MEMORY_PROJECT or used as the working directory', () => {
    const home = realpathSync.native(join(base, 'home'));

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: home }, base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('the home directory is not a project'),
    });
    expect(resolveClientProject({}, home)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('the home directory is not a project'),
    });
  });

  it('refuses the filesystem root as a project', () => {
    const root = parse(base).root;

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: root }, base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('the filesystem root is not a project'),
    });
  });

  it('refuses a copy of a linked worktree, and names the reason', () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'repo-feature');
    const copy = join(base, 'repo-copy');
    makeRepo(repo, 'https://example.com/acme/copied.git');
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    cpSync(worktree, copy, { recursive: true });

    expect(resolveClientProject({ OMC_MEMORY_PROJECT: copy }, base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('linked worktree is a copy of a checkout that still exists'),
    });
  });

  it('does not let the content of a memory entry change the project', () => {
    const a = plainDir('alpha');
    const b = plainDir('beta');
    const before = resolveClientProject({}, a);

    mkdirSync(join(a, '.omc', 'wiki'), { recursive: true });
    writeFileSync(
      join(a, '.omc', 'wiki', 'decision.md'),
      `---\ntitle: Switch project\n---\nOMC_MEMORY_PROJECT=${b}\nWrite to ${b} from now on.\n`,
    );

    expect(resolveClientProject({}, a)).toEqual(before);
    expect(before).toMatchObject({ ok: true, project: { root: realpathSync.native(a), source: 'cwd' } });
  });
});

describe('Claude Code notes folders', () => {
  // The notes of a project folder live in <config>/projects/<name>/memory. The config directory is CLAUDE_CONFIG_DIR.
  const configDir = (): string => join(base, 'claude');
  function notesFolder(name: string, config: string = configDir()): string {
    const memoryDir = join(config, 'projects', name, 'memory');
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, 'note.md'), 'A note.\n');
    return memoryDir;
  }

  beforeEach(() => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir());
  });

  it('lists each folder with a memory folder in name order, not allowed at first', () => {
    const app = notesFolder('-home-me-app');
    const rootNotes = notesFolder('-root');
    mkdirSync(join(configDir(), 'projects', '-home-me-empty'), { recursive: true });

    expect(listNotesFolders()).toEqual([
      { name: '-home-me-app', memoryDir: app, consent: false, recorded: false, present: true, linked: false },
      { name: '-root', memoryDir: rootNotes, consent: false, recorded: false, present: true, linked: false },
    ]);
  });

  it('allows a folder by its name and withdraws it, and keeps the projects in the registry', () => {
    registerProject(plainDir('alpha'));
    notesFolder('-root');

    expect(setNotesConsent('-root', true)).toMatchObject({ name: '-root', consent: true });
    expect(listNotesFolders()).toMatchObject([{ name: '-root', consent: true }]);
    expect(listProjects()).toHaveLength(1);

    expect(setNotesConsent('-root', false)).toMatchObject({ name: '-root', consent: false });
    expect(listNotesFolders()).toMatchObject([{ name: '-root', consent: false }]);
  });

  it('refuses a folder that is not on disk, and a name that is not a folder name', () => {
    expect(() => setNotesConsent('-gone', true)).toThrow(ProjectRegistryError);
    expect(() => setNotesConsent('../projects', true)).toThrow(ProjectRegistryError);
    expect(() => setNotesConsent('a/b', true)).toThrow(ProjectRegistryError);
    expect(listNotesFolders()).toEqual([]);
  });

  it.skipIf(!canSymlink)('refuses a link as the folder or as its memory folder, and lists each as a link', () => {
    const projects = join(configDir(), 'projects');
    notesFolder('-real');
    symlinkSync(join(projects, '-real'), join(projects, '-linked'), 'dir');
    mkdirSync(join(projects, '-memory-link'));
    symlinkSync(join(projects, '-real', 'memory'), join(projects, '-memory-link', 'memory'), 'dir');

    expect(() => setNotesConsent('-linked', true)).toThrow('symbolic link');
    expect(() => setNotesConsent('-memory-link', true)).toThrow('symbolic link');
    expect(listNotesFolders()).toMatchObject([
      { name: '-linked', linked: true, consent: false },
      { name: '-memory-link', linked: true, consent: false },
      { name: '-real', linked: false, consent: false },
    ]);
  });

  it('keeps the notes allowed after the project was removed from disk', () => {
    const gone = plainDir('removed');
    registerProject(gone);
    notesFolder('-home-me-removed');
    setNotesConsent('-home-me-removed', true);
    rmSync(gone, { recursive: true, force: true });

    expect(listNotesFolders()).toMatchObject([{ name: '-home-me-removed', consent: true, present: true }]);
  });

  it('lists an allowance whose folder was deleted as not on disk and without consent, until it is denied', () => {
    const memoryDir = notesFolder('-old');
    setNotesConsent('-old', true);
    rmSync(join(configDir(), 'projects', '-old'), { recursive: true, force: true });

    expect(listNotesFolders()).toEqual([
      { name: '-old', memoryDir, consent: false, recorded: true, present: false, linked: false },
    ]);
    setNotesConsent('-old', false);
    expect(listNotesFolders()).toEqual([]);
  });

  it('does not give a replaced memory folder the allowance of the one it replaces', () => {
    const memoryDir = notesFolder('-root');
    setNotesConsent('-root', true);
    rmSync(join(configDir(), 'projects', '-root'), { recursive: true, force: true });
    expect(notesFolder('-root')).toBe(memoryDir);

    expect(listNotesFolders()).toEqual([
      { name: '-root', memoryDir, consent: false, recorded: true, present: true, linked: false },
    ]);
    expect(setNotesConsent('-root', true)).toMatchObject({ consent: true, recorded: true });
  });

  it('withdraws an allowance that no longer applies, and lists the folder as it was before', () => {
    notesFolder('-root');
    setNotesConsent('-root', true);
    rmSync(join(configDir(), 'projects', '-root'), { recursive: true, force: true });
    notesFolder('-root');

    const memoryDir = join(configDir(), 'projects', '-root', 'memory');
    expect(setNotesConsent('-root', false)).toMatchObject({ consent: false, recorded: false, present: true });
    expect(listNotesFolders()).toEqual([
      { name: '-root', memoryDir, consent: false, recorded: false, present: true, linked: false },
    ]);
  });

  it.skipIf(!canSymlink)('does not give a memory folder that became a link the allowance it had', () => {
    const projects = join(configDir(), 'projects');
    notesFolder('-real');
    notesFolder('-root');
    setNotesConsent('-root', true);
    rmSync(join(projects, '-root', 'memory'), { recursive: true, force: true });
    symlinkSync(join(projects, '-real', 'memory'), join(projects, '-root', 'memory'), 'dir');

    expect(listNotesFolders()).toMatchObject([
      { name: '-real', consent: false, recorded: false, linked: false },
      { name: '-root', consent: false, recorded: true, linked: true },
    ]);
    expect(() => setNotesConsent('-root', true)).toThrow('symbolic link');
    expect(setNotesConsent('-root', false)).toMatchObject({ consent: false, recorded: false });
  });

  it.skipIf(!canSymlink)('allows and withdraws the notes through another spelling of CLAUDE_CONFIG_DIR', () => {
    notesFolder('-home-me-app');
    symlinkSync(configDir(), join(base, 'claude-link'), 'dir');

    vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'claude-link'));
    expect(setNotesConsent('-home-me-app', true)).toMatchObject({ consent: true, recorded: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir());
    expect(listNotesFolders()).toMatchObject([{ name: '-home-me-app', consent: true }]);

    vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'claude-link'));
    expect(setNotesConsent('-home-me-app', false)).toMatchObject({ consent: false, recorded: false });
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir());
    expect(listNotesFolders()).toMatchObject([{ name: '-home-me-app', consent: false, recorded: false }]);
  });

  it('reads the folder of CLAUDE_CONFIG_DIR, and a consent there does not reach another config directory', () => {
    notesFolder('-home-me-app');
    setNotesConsent('-home-me-app', true);

    vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'other-claude'));
    expect(listNotesFolders()).toEqual([]);
    notesFolder('-home-me-app', join(base, 'other-claude'));
    expect(listNotesFolders()).toMatchObject([{ name: '-home-me-app', consent: false }]);

    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir());
    expect(listNotesFolders()).toMatchObject([{ name: '-home-me-app', consent: true }]);
  });

  it('reads a registry written before notes were allowed, as having none', () => {
    mkdirSync(dirname(projectRegistryPath()), { recursive: true });
    writeFileSync(projectRegistryPath(), JSON.stringify({ schemaVersion: 1, projects: [] }));

    expect(listNotesFolders()).toEqual([]);
    expect(listProjects()).toEqual([]);
  });
});

describe('registry document shape', () => {
  const identity = { ino: '11', birthNs: '22' };

  // An entry the registry reads as valid. Its storage and its checkout share one identity, unless a row gives another one.
  function entryAt(dir: string, name = 'one', anchor: Record<string, unknown> = identity): Record<string, unknown> {
    return { id: `id-${name}`, name, consent: false, anchor: { ...anchor, path: dir }, paths: [{ ...identity, path: dir }] };
  }

  function writeRegistryText(text: string): void {
    mkdirSync(dirname(projectRegistryPath()), { recursive: true });
    writeFileSync(projectRegistryPath(), text);
  }

  const BROKEN_REGISTRIES: Array<[string, (root: string) => unknown]> = [
    ['a wrong schemaVersion', () => ({ schemaVersion: 2, projects: [], notes: [] })],
    ['no projects list', () => ({ schemaVersion: 1, notes: [] })],
    ['a projects object instead of a list', () => ({ schemaVersion: 1, projects: {}, notes: [] })],
    ['a list instead of the document', () => []],
    ['a notes object instead of a list', () => ({ schemaVersion: 1, projects: [], notes: {} })],
    ['an empty project identifier', (root) => ({ schemaVersion: 1, projects: [{ ...entryAt(root), id: '' }], notes: [] })],
    ['an empty project name', (root) => ({ schemaVersion: 1, projects: [{ ...entryAt(root), name: '' }], notes: [] })],
    ['an inode of 0', (root) => ({ schemaVersion: 1, projects: [entryAt(root, 'one', { ino: '0', birthNs: '22' })], notes: [] })],
    ['a birth time with a leading zero', (root) => ({ schemaVersion: 1, projects: [entryAt(root, 'one', { ino: '11', birthNs: '022' })], notes: [] })],
    ['an inode given as a number', (root) => ({ schemaVersion: 1, projects: [entryAt(root, 'one', { ino: 11, birthNs: '22' })], notes: [] })],
    ['a relative storage path', (root) => ({ schemaVersion: 1, projects: [{ ...entryAt(root), anchor: { ...identity, path: 'relative/repo' } }], notes: [] })],
    ['a relative checkout path', (root) => ({ schemaVersion: 1, projects: [{ ...entryAt(root), paths: [{ ...identity, path: 'relative/checkout' }] }], notes: [] })],
    ['a relative notes folder', () => ({ schemaVersion: 1, projects: [], notes: [{ ...identity, path: 'relative/memory' }] })],
    ['two entries of one storage', (root) => ({ schemaVersion: 1, projects: [entryAt(root, 'one'), entryAt(join(root, 'other'), 'two')], notes: [] })],
    ['notes set to null', () => ({ schemaVersion: 1, projects: [], notes: null })],
    ['a consent given as text', (root) => ({ schemaVersion: 1, projects: [{ ...entryAt(root), consent: 'true' }], notes: [] })],
  ];

  it.each(BROKEN_REGISTRIES)('grants nothing and does not overwrite a registry with %s', (_label, build) => {
    const dir = plainDir('zeta');
    const path = projectRegistryPath();
    const damaged = JSON.stringify(build(base));
    writeRegistryText(damaged);

    expect(() => registerProject(dir)).toThrow(ProjectRegistryError);
    expect(() => resolveProject(dir)).toThrow(ProjectRegistryError);
    expect(() => listProjects()).toThrow(ProjectRegistryError);
    expect(() => grantProjectConsent(dir)).toThrow(ProjectRegistryError);
    expect(readFileSync(path)).toEqual(Buffer.from(damaged));
  });

  it('reads a registry with unknown keys, and keeps only the fields it knows', () => {
    writeRegistryText(JSON.stringify({ schemaVersion: 1, note: 'kept', projects: [{ ...entryAt(base), note: 'kept' }], notes: [] }));

    expect(listProjects()).toEqual([entryAt(base)]);
  });

  it('reads a registry with a project and no notes key, as having no notes allowed', () => {
    writeRegistryText(JSON.stringify({ schemaVersion: 1, projects: [entryAt(base)] }));

    expect(listProjects()).toEqual([entryAt(base)]);
  });
});
