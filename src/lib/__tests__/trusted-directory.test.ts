import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { withTrustedDirectory, trustedDirectory } from '../trusted-directory.js';
import {
  ForeignWorkingDirectoryError,
  resolveStateWorkingDirectory,
  resolveToWorktreeRoot,
  resolveWorkingDirectoryOrLinkedWorktree,
  validateWorkingDirectory,
  validateWorkingDirectoryOrLinkedWorktree,
  withWorktreePathRenderScope,
} from '../worktree-paths.js';
import { resolveCurrentSearchRoots } from '../../features/session-history-search/index.js';

const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'OMC Test',
  GIT_AUTHOR_EMAIL: 'omc-test@example.invalid',
  GIT_COMMITTER_NAME: 'OMC Test',
  GIT_COMMITTER_EMAIL: 'omc-test@example.invalid',
};

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_IDENTITY_ENV },
    stdio: 'pipe',
    windowsHide: true,
    timeout: 30000,
  });
}

function makeRepo(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  git(dir, ['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-q', '-m', 'init']);
  mkdirSync(join(dir, 'src'));
  return realpathSync.native(dir);
}

function canonical(path: string): string {
  return realpathSync.native(path);
}

function canonicalOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

describe('trusted directory of one call (R5a)', () => {
  let root: string;
  let repoA: string;
  let repoB: string;
  let linked: string;
  let plain: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-trusted-dir-')));
    repoA = makeRepo(root, 'repo-a');
    repoB = makeRepo(root, 'repo-b');
    const linkedPath = join(root, 'repo-a-linked');
    git(repoA, ['worktree', 'add', '--detach', '-q', linkedPath]);
    linked = canonical(linkedPath);
    plain = join(root, 'plain');
    mkdirSync(plain);
    plain = canonical(plain);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function compute(): { root: string; state: string; linked: string } {
    return {
      root: validateWorkingDirectory(),
      state: resolveStateWorkingDirectory(),
      linked: resolveWorkingDirectoryOrLinkedWorktree().status,
    };
  }

  it('without a caller-set directory, process.cwd() is the trusted directory and nothing changes', () => {
    const cwd = process.cwd();
    const previous = process.env.OMC_MEMORY;
    try {
      for (const value of [undefined, '1']) {
        if (value === undefined) delete process.env.OMC_MEMORY;
        else process.env.OMC_MEMORY = value;
        expect(trustedDirectory()).toBe(cwd);
        expect(compute()).toEqual(withTrustedDirectory(cwd, compute));
      }
    } finally {
      if (previous === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = previous;
    }
    expect(process.cwd()).toBe(cwd);
    expect(trustedDirectory()).toBe(cwd);
  });

  it('two calls that interleave at await points each keep their own trusted directory', async () => {
    const cwd = process.cwd();
    const runIn = (directory: string) => withTrustedDirectory(directory, async () => {
      const before = trustedDirectory();
      await yieldToEventLoop();
      const validated = validateWorkingDirectory();
      await yieldToEventLoop();
      return { before, validated: canonical(validated), after: trustedDirectory() };
    });

    const [a, b] = await Promise.all([runIn(repoA), runIn(repoB)]);

    expect(canonical(a.before)).toBe(repoA);
    expect(a.validated).toBe(repoA);
    expect(canonical(a.after)).toBe(repoA);
    expect(canonical(b.before)).toBe(repoB);
    expect(b.validated).toBe(repoB);
    expect(canonical(b.after)).toBe(repoB);
    expect(process.cwd()).toBe(cwd);
  });

  it('a directory of another repository is refused, and the model argument does not move the trusted directory', () => {
    withTrustedDirectory(repoA, () => {
      expect(resolveWorkingDirectoryOrLinkedWorktree(repoB).status).toBe('foreign_repository');
      expect(() => validateWorkingDirectoryOrLinkedWorktree(repoB)).toThrow(ForeignWorkingDirectoryError);
      expect(() => resolveStateWorkingDirectory(repoB)).toThrow(ForeignWorkingDirectoryError);
      expect(trustedDirectory()).toBe(repoA);
    });
  });

  it('a linked worktree of the trusted repository is accepted', () => {
    withTrustedDirectory(repoA, () => {
      expect(canonical(validateWorkingDirectoryOrLinkedWorktree(linked))).toBe(linked);
      expect(canonical(resolveStateWorkingDirectory(linked))).toBe(linked);
    });
  });

  it('a directory outside git is the trusted directory itself, and relative paths resolve inside it', () => {
    mkdirSync(join(plain, 'sub'));
    withTrustedDirectory(plain, () => {
      expect(canonical(validateWorkingDirectory())).toBe(plain);
      expect(canonical(validateWorkingDirectoryOrLinkedWorktree())).toBe(plain);
      expect(canonical(validateWorkingDirectory('sub'))).toBe(canonical(join(plain, 'sub')));
    });
  });

  it('session search roots follow the trusted directory', () => {
    withTrustedDirectory(repoA, () => {
      const roots = resolveCurrentSearchRoots({});
      expect(roots.map(canonicalOrSelf)).toContain(repoA);

      const scoped = resolveCurrentSearchRoots({ workspaceOnly: true, workingDirectory: join(repoA, 'src') });
      expect(scoped.map(canonicalOrSelf)).toEqual([repoA]);
      expect(() => resolveCurrentSearchRoots({ workspaceOnly: true, workingDirectory: repoB })).toThrow(
        'Workspace-only workingDirectory must belong to the active Git worktree',
      );
    });
  });

  it('without a caller-set directory, session search roots are those of process.cwd()', () => {
    const cwd = process.cwd();
    expect(resolveCurrentSearchRoots({}).map(canonicalOrSelf)).toEqual(
      withTrustedDirectory(cwd, () => resolveCurrentSearchRoots({})).map(canonicalOrSelf),
    );
  });

  it('a directory outside git is its own project root, not the process project', () => {
    const cwd = process.cwd();
    withTrustedDirectory(plain, () => {
      expect(canonical(resolveToWorktreeRoot())).toBe(plain);
      expect(resolveCurrentSearchRoots({}).map(canonicalOrSelf)).toEqual([plain]);
    });
    expect(process.cwd()).toBe(cwd);
  });

  it('a relative session search path is resolved from the trusted directory', () => {
    mkdirSync(join(plain, 'sub'));
    withTrustedDirectory(plain, () => {
      expect(resolveCurrentSearchRoots({ workingDirectory: 'sub' }).map(canonicalOrSelf)).toEqual([
        plain,
        canonical(join(plain, 'sub')),
      ]);
    });
  });

  it('interleaved calls sharing one render scope get the answer for their own trusted directory', async () => {
    await withWorktreePathRenderScope(async () => {
      const [underA, underB] = await Promise.all([
        withTrustedDirectory(repoA, async () => {
          await yieldToEventLoop();
          return validateWorkingDirectoryOrLinkedWorktree(linked);
        }),
        withTrustedDirectory(repoB, async () => {
          await yieldToEventLoop();
          return resolveWorkingDirectoryOrLinkedWorktree(linked).status;
        }),
      ]);
      expect(canonical(underA)).toBe(linked);
      expect(underB).toBe('foreign_repository');
    });
  });

  it('rejects a trusted directory that is not absolute', () => {
    expect(() => withTrustedDirectory('relative/dir', () => trustedDirectory())).toThrow(
      "withTrustedDirectory needs an absolute directory, got 'relative/dir'.",
    );
  });
});
