import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { linkNodeModules, unlinkNodeModules } from '../node-modules-link.js';

// Fails the nth symlink call while failSymlinkAt is set, so a link made part way through linking can be rolled back.
const fsFault = vi.hoisted(() => ({ symlinkCalls: 0, failSymlinkAt: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    symlinkSync: ((...args: Parameters<typeof actual.symlinkSync>) => {
      fsFault.symlinkCalls += 1;
      if (fsFault.symlinkCalls === fsFault.failSymlinkAt) throw new Error('EACCES: simulated symlink failure');
      return actual.symlinkSync(...args);
    }) as typeof actual.symlinkSync,
  };
});

const itPosix = process.platform === 'win32' ? it.skip : it;

// The host git configuration must not change what these tests see, as in external-push-guard.test.ts.
const NULL_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
const savedGitEnv = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
  GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
// Git reads $XDG_CONFIG_HOME/git/ignore even with the global config off, so point it at an empty directory.
let emptyXdgConfigHome: string;
beforeAll(() => {
  process.env.GIT_CONFIG_GLOBAL = NULL_CONFIG;
  process.env.GIT_CONFIG_SYSTEM = NULL_CONFIG;
  process.env.GIT_CEILING_DIRECTORIES = tmpdir();
  emptyXdgConfigHome = mkdtempSync(join(tmpdir(), 'node-modules-link-xdg-'));
  process.env.XDG_CONFIG_HOME = emptyXdgConfigHome;
});
afterAll(() => {
  for (const [name, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(emptyXdgConfigHome, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' });
}

/** Whether anything, a link included, sits at path. existsSync would follow a link into a missing target. */
function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

function isRealDirectory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
}

describe('node-modules-link', () => {
  let base: string;
  let repo: string;
  let copies: string;

  const commit = (message: string): void => {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', message);
  };

  /** A worktree of the leader's HEAD, placed outside the repository. */
  const addCopy = (name = 'worker'): string => {
    const path = join(copies, name);
    git(repo, 'worktree', 'add', '--detach', path, 'HEAD');
    return path;
  };

  /** Installs the leader packages the tests link: two packages, a .bin link, and a cache that must not be copied. */
  const installLeaderPackages = (): void => {
    const modules = join(repo, 'node_modules');
    mkdirSync(join(modules, 'left-pad'), { recursive: true });
    writeFileSync(join(modules, 'left-pad', 'index.js'), "module.exports = 'left-pad';\n");
    writeFileSync(join(modules, 'left-pad', 'cli.js'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(modules, 'left-pad', 'cli.js'), 0o755);
    mkdirSync(join(modules, '@s', 'p'), { recursive: true });
    writeFileSync(join(modules, '@s', 'p', 'index.js'), "module.exports = 'scoped';\n");
    mkdirSync(join(modules, '.bin'));
    symlinkSync('../left-pad/cli.js', join(modules, '.bin', 'x'));
    mkdirSync(join(modules, '.cache'));
    writeFileSync(join(modules, '.cache', 'a'), 'cache\n');
  };

  beforeEach(() => {
    fsFault.symlinkCalls = 0;
    fsFault.failSymlinkAt = 0;
    base = realpathSync(mkdtempSync(join(tmpdir(), 'node-modules-link-')));
    repo = join(base, 'leader');
    copies = join(base, 'copies');
    mkdirSync(repo);
    mkdirSync(copies);
    git(repo, 'init');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'package.json'), '{"name":"app"}\n');
    commit('Initial commit');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it('links top-level and scoped packages, skips .cache, and leaves the copy clean', () => {
    installLeaderPackages();
    const copy = addCopy();

    expect(linkNodeModules(repo, copy)).toEqual({ linked: true, count: 2 });

    const modules = join(copy, 'node_modules');
    expect(isRealDirectory(modules)).toBe(true);
    expect(isRealDirectory(join(modules, '@s'))).toBe(true);
    expect(isRealDirectory(join(modules, '.bin'))).toBe(true);
    expect(isLink(join(modules, 'left-pad'))).toBe(true);
    expect(isLink(join(modules, '@s', 'p'))).toBe(true);
    expect(isLink(join(modules, '.bin', 'x'))).toBe(true);
    expect(present(join(modules, '.cache'))).toBe(false);
    expect(git(copy, 'status', '--porcelain')).toBe('');
  });

  itPosix('runs a linked .bin command from the copy', () => {
    installLeaderPackages();
    const copy = addCopy();
    expect(linkNodeModules(repo, copy)).toMatchObject({ linked: true });

    expect(() => execFileSync(join(copy, 'node_modules', '.bin', 'x'), [], { cwd: copy, stdio: 'pipe' })).not.toThrow();
  });

  it('resolves a leader package from a worktree outside the repository', () => {
    installLeaderPackages();
    const copy = addCopy();
    expect(linkNodeModules(repo, copy)).toMatchObject({ linked: true });

    expect(() => execFileSync(process.execPath, ['-e', "require('left-pad')"], { cwd: copy, stdio: 'pipe' })).not.toThrow();
  });

  it('writes into the copy without touching the leader', () => {
    installLeaderPackages();
    const copy = addCopy();
    expect(linkNodeModules(repo, copy)).toMatchObject({ linked: true });
    const modules = join(copy, 'node_modules');

    mkdirSync(join(modules, '@s', 'new'));
    writeFileSync(join(modules, '@s', 'new', 'index.js'), 'new\n');
    writeFileSync(join(modules, '.bin', 'new'), '#!/bin/sh\n');
    unlinkSync(join(modules, '@s', 'p'));

    expect(present(join(repo, 'node_modules', '@s', 'new'))).toBe(false);
    expect(present(join(repo, 'node_modules', '.bin', 'new'))).toBe(false);
    expect(existsSync(join(repo, 'node_modules', '@s', 'p', 'index.js'))).toBe(true);
  });

  it('does not link when package.json declares workspaces', () => {
    installLeaderPackages();
    writeFileSync(join(repo, 'package.json'), '{"name":"app","workspaces":["packages/*"]}\n');
    commit('Declare workspaces');
    const copy = addCopy();

    expect(linkNodeModules(repo, copy)).toEqual({ linked: false, reason: 'workspaces' });
    expect(present(join(copy, 'node_modules'))).toBe(false);
  });

  it('does not link when a leader package resolves to a repository path outside node_modules', () => {
    mkdirSync(join(repo, 'packages', 'lib'), { recursive: true });
    writeFileSync(join(repo, 'packages', 'lib', 'index.js'), "module.exports = 'lib';\n");
    commit('Add lib');
    installLeaderPackages();
    symlinkSync(join(repo, 'packages', 'lib'), join(repo, 'node_modules', 'lib'), 'dir');
    const copy = addCopy();

    expect(linkNodeModules(repo, copy)).toEqual({ linked: false, reason: 'workspaces' });
    expect(present(join(copy, 'node_modules'))).toBe(false);
  });

  it('does not link when a dependency file differs between the leader and the copy', () => {
    installLeaderPackages();
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3,"v":1}\n');
    commit('Add lock');
    const copy = addCopy();
    writeFileSync(join(copy, 'package-lock.json'), '{"lockfileVersion":3,"v":2}\n');

    expect(linkNodeModules(repo, copy)).toEqual({ linked: false, reason: 'different_dependencies' });
    expect(present(join(copy, 'node_modules'))).toBe(false);
  });

  it('does not link when git does not ignore node_modules, and leaves no directory behind', () => {
    writeFileSync(join(repo, '.gitignore'), '\n');
    commit('Drop ignore rule');
    installLeaderPackages();
    const copy = addCopy();

    expect(linkNodeModules(repo, copy)).toEqual({ linked: false, reason: 'not_ignored' });
    expect(present(join(copy, 'node_modules'))).toBe(false);
  });

  it('reports no_node_modules, already_present and no_package_json without touching the copy', () => {
    const copy = addCopy('no-modules');
    expect(linkNodeModules(repo, copy)).toEqual({ linked: false, reason: 'no_node_modules' });

    installLeaderPackages();
    const alreadyPresent = addCopy('already-present');
    mkdirSync(join(alreadyPresent, 'node_modules'));
    expect(linkNodeModules(repo, alreadyPresent)).toEqual({ linked: false, reason: 'already_present' });

    const noManifest = addCopy('no-manifest');
    unlinkSync(join(noManifest, 'package.json'));
    expect(linkNodeModules(repo, noManifest)).toEqual({ linked: false, reason: 'no_package_json' });
    expect(present(join(noManifest, 'node_modules'))).toBe(false);
  });

  it('unlink removes the links and keeps the leader packages and the worker packages', () => {
    installLeaderPackages();
    const copy = addCopy();
    expect(linkNodeModules(repo, copy)).toMatchObject({ linked: true });
    mkdirSync(join(copy, 'node_modules', 'own'));
    writeFileSync(join(copy, 'node_modules', 'own', 'index.js'), 'own\n');

    expect(unlinkNodeModules(repo, copy)).toEqual({ removed: 3, remaining: [] });

    expect(readFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'utf-8')).toBe("module.exports = 'left-pad';\n");
    expect(readFileSync(join(repo, 'node_modules', '@s', 'p', 'index.js'), 'utf-8')).toBe("module.exports = 'scoped';\n");
    expect(present(join(copy, 'node_modules', 'left-pad'))).toBe(false);
    expect(present(join(copy, 'node_modules', '.bin', 'x'))).toBe(false);
    expect(readFileSync(join(copy, 'node_modules', 'own', 'index.js'), 'utf-8')).toBe('own\n');
  });

  it('unlink removes a relative top-level link into the leader, read from the link directory', () => {
    installLeaderPackages();
    const copy = addCopy();
    const modules = join(copy, 'node_modules');
    mkdirSync(modules);
    symlinkSync(relative(modules, join(repo, 'node_modules', 'left-pad')), join(modules, 'left-pad'), 'dir');

    expect(unlinkNodeModules(repo, copy)).toEqual({ removed: 1, remaining: [] });

    expect(present(join(modules, 'left-pad'))).toBe(false);
    expect(readFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'utf-8')).toBe("module.exports = 'left-pad';\n");
  });

  it('unlink keeps a worker installation, including a .bin link into its own package named like the leader one', () => {
    installLeaderPackages();
    const copy = addCopy();
    const modules = join(copy, 'node_modules');
    mkdirSync(join(modules, '.bin'), { recursive: true });
    mkdirSync(join(modules, 'left-pad'));
    writeFileSync(join(modules, 'left-pad', 'cli.js'), '#!/bin/sh\n');
    symlinkSync('../left-pad/cli.js', join(modules, '.bin', 'x'));
    mkdirSync(join(modules, '.pnpm', 'dep', 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(modules, '.pnpm', 'dep', 'node_modules', 'dep', 'index.js'), '');
    symlinkSync('.pnpm/dep/node_modules/dep', join(modules, 'dep'), 'dir');

    expect(unlinkNodeModules(repo, copy)).toEqual({ removed: 0, remaining: [] });

    expect(isLink(join(modules, '.bin', 'x'))).toBe(true);
    expect(isLink(join(modules, 'dep'))).toBe(true);
    expect(existsSync(join(modules, 'left-pad', 'cli.js'))).toBe(true);
    expect(existsSync(join(modules, 'dep', 'index.js'))).toBe(true);
  });

  it('unlink reports a tracked node_modules/.bin link into the leader and removes nothing', () => {
    installLeaderPackages();
    unlinkSync(join(repo, 'node_modules', '.bin', 'x'));
    symlinkSync(join(repo, 'node_modules', 'left-pad', 'cli.js'), join(repo, 'node_modules', '.bin', 'x'));
    git(repo, 'add', '-f', 'node_modules/.bin/x');
    commit('Track a bin link');
    const copy = addCopy();
    const link = join(copy, 'node_modules', '.bin', 'x');

    expect(unlinkNodeModules(repo, copy)).toEqual({ removed: 0, remaining: [link] });

    expect(isLink(link)).toBe(true);
    expect(existsSync(join(repo, 'node_modules', 'left-pad', 'cli.js'))).toBe(true);
  });

  it('unlink removes nothing when git cannot say whether node_modules is tracked', () => {
    installLeaderPackages();
    const plain = join(base, 'plain');
    mkdirSync(join(plain, 'node_modules'), { recursive: true });
    const link = join(plain, 'node_modules', 'left-pad');
    symlinkSync(join(repo, 'node_modules', 'left-pad'), link, 'dir');

    expect(unlinkNodeModules(repo, plain)).toEqual({ removed: 0, remaining: [link] });

    expect(isLink(link)).toBe(true);
  });

  it('removes what it linked when linking fails part way, and leaves the leader alone', () => {
    installLeaderPackages();
    const copy = addCopy();
    fsFault.symlinkCalls = 0;
    fsFault.failSymlinkAt = 2;

    try {
      expect(linkNodeModules(repo, copy)).toMatchObject({ linked: false, reason: 'failed' });
    } finally {
      fsFault.failSymlinkAt = 0;
    }

    expect(present(join(copy, 'node_modules'))).toBe(false);
    expect(readFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'utf-8')).toBe("module.exports = 'left-pad';\n");
  });

  it('unlink leaves a link the worker pointed elsewhere, and what it points to, alone', () => {
    installLeaderPackages();
    const copy = addCopy();
    expect(linkNodeModules(repo, copy)).toMatchObject({ linked: true });
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep\n');
    unlinkSync(join(copy, 'node_modules', 'left-pad'));
    symlinkSync(outside, join(copy, 'node_modules', 'left-pad'), 'dir');

    unlinkNodeModules(repo, copy);

    expect(isLink(join(copy, 'node_modules', 'left-pad'))).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf-8')).toBe('keep\n');
    expect(readFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), 'utf-8')).toBe("module.exports = 'left-pad';\n");
  });
});
