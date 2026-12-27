import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, win32 } from 'path';
import { nearestAncestor, resolvePatchTarget } from '../paths.js';

const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

let base: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-patch-paths-')));
  sandbox.root = join(base, 'project');
  outside = join(base, 'outside');
  mkdirSync(sandbox.root);
  mkdirSync(join(sandbox.root, '.git'));
  mkdirSync(outside);
  writeFileSync(join(sandbox.root, 'inside.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'outside');
  symlinkSync(join(outside, 'secret.txt'), join(sandbox.root, 'escape.txt'));
  symlinkSync(outside, join(sandbox.root, 'linkdir'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('nearestAncestor', () => {
  it('returns the nearest ancestor that holds, with Windows paths', () => {
    expect(nearestAncestor('C:\\x\\y\\a.txt', (p) => p === 'C:\\x', win32.dirname, 'a.txt')).toBe('C:\\x');
  });

  it('ends with an error at the fixed point of dirname, for a drive or share that does not exist', () => {
    expect(() => nearestAncestor('Z:\\x\\a.txt', () => false, win32.dirname, 'Z:\\x\\a.txt')).toThrow(
      'Cannot resolve Z:\\x\\a.txt',
    );
    expect(() => nearestAncestor('\\\\nieistnieje\\udzial\\a.txt', () => false, win32.dirname, 'a.txt')).toThrow(
      'Cannot resolve a.txt',
    );
  });
});

describe('resolvePatchTarget', () => {
  it('resolves an existing file inside the project', () => {
    expect(resolvePatchTarget('inside.txt', true)).toEqual({ path: join(sandbox.root, 'inside.txt'), exists: true });
  });

  it('reports a symbolic link inside the project as a link, resolved to the file it points to', () => {
    symlinkSync(join(sandbox.root, 'inside.txt'), join(sandbox.root, 'alias.txt'));
    expect(resolvePatchTarget('alias.txt', true)).toEqual({
      path: join(sandbox.root, 'inside.txt'),
      exists: true,
      symlink: true,
    });
  });

  it('resolves a new file, also one in directories that do not exist yet', () => {
    expect(resolvePatchTarget('new/deep/file.txt', false)).toEqual({
      path: join(sandbox.root, 'new', 'deep', 'file.txt'),
      exists: false,
    });
  });

  it('refuses a missing file when it must exist', () => {
    expect(() => resolvePatchTarget('absent.txt', true)).toThrow('No such file: absent.txt');
  });

  it('refuses a path that climbs out of the project', () => {
    expect(() => resolvePatchTarget('../x', false)).toThrow('Path is outside the project root: ../x');
  });

  it('refuses an absolute path outside the project', () => {
    expect(() => resolvePatchTarget(join(outside, 'new.txt'), false)).toThrow('outside the project root');
  });

  it('resolves an absolute path that names the project through a link, and still refuses .git through it', () => {
    symlinkSync(sandbox.root, join(base, 'alias'));
    expect(resolvePatchTarget(join(base, 'alias', 'inside.txt'), true)).toEqual({
      path: join(sandbox.root, 'inside.txt'),
      exists: true,
    });
    expect(() => resolvePatchTarget(join(base, 'alias', '.git', 'config'), false)).toThrow('inside .git');
  });

  it('refuses an absolute path through a .git that is a link to a directory inside the project', () => {
    mkdirSync(join(sandbox.root, 'proj'));
    mkdirSync(join(sandbox.root, 'gitstore'));
    writeFileSync(join(sandbox.root, 'gitstore', 'config'), '[core]\n');
    symlinkSync(join(sandbox.root, 'gitstore'), join(sandbox.root, 'proj', '.git'));
    expect(() => resolvePatchTarget(join(sandbox.root, 'proj', '.git', 'config'), true)).toThrow('inside .git');
    expect(() => resolvePatchTarget('proj/.git/config', true)).toThrow('inside .git');
  });

  it('refuses .git/config, also with another letter case', () => {
    expect(() => resolvePatchTarget('.git/config', false)).toThrow('inside .git');
    expect(() => resolvePatchTarget('.GIT/config', false)).toThrow('inside .git');
  });

  it('refuses the 8.3 short name of .git, which Windows resolves to it', () => {
    expect(() => resolvePatchTarget('GIT~1/config', false)).toThrow('inside .git');
    expect(() => resolvePatchTarget('git~2/hooks/pre-commit', false)).toThrow('inside .git');
  });

  it('refuses .git with a stream name, or with a trailing dot or space that Windows drops', () => {
    expect(() => resolvePatchTarget('.git::$INDEX_ALLOCATION/config', false)).toThrow('inside .git');
    expect(() => resolvePatchTarget('.git./config', false)).toThrow('inside .git');
    expect(() => resolvePatchTarget('.git /config', false)).toThrow('inside .git');
  });

  it('allows names that only start like .git', () => {
    expect(resolvePatchTarget('.github/x.txt', false)).toEqual({
      path: join(sandbox.root, '.github', 'x.txt'),
      exists: false,
    });
  });

  it('refuses the project root itself', () => {
    expect(() => resolvePatchTarget('.', false)).toThrow('Path is the project root');
  });

  it('refuses an existing symlink inside the project that points outside it', () => {
    expect(() => resolvePatchTarget('escape.txt', true)).toThrow('outside the project root');
  });

  it('refuses an existing symlink inside the project that points into .git, with the .git reason', () => {
    writeFileSync(join(sandbox.root, '.git', 'config'), '[core]\n');
    symlinkSync(join(sandbox.root, '.git', 'config'), join(sandbox.root, 'gitlink'));
    expect(() => resolvePatchTarget('gitlink', true)).toThrow('inside .git');
  });

  it('names the patch path when a symlink inside the project dangles', () => {
    symlinkSync(join(sandbox.root, 'missing.txt'), join(sandbox.root, 'dangling.txt'));
    expect(() => resolvePatchTarget('dangling.txt', false)).toThrow(/Cannot resolve dangling\.txt/);
  });

  it('refuses a new file below an existing regular file, at plan time', () => {
    expect(() => resolvePatchTarget('inside.txt/sub/new.txt', false)).toThrow(/below a file/);
  });

  it('refuses a new file under a symlinked directory that points outside the project', () => {
    expect(() => resolvePatchTarget('linkdir/new.txt', false)).toThrow('outside the project root');
  });

  it('refuses a new file under a symlink that points into .git', () => {
    mkdirSync(join(sandbox.root, '.git', 'hooks'));
    symlinkSync(join(sandbox.root, '.git', 'hooks'), join(sandbox.root, 'hk'));
    expect(() => resolvePatchTarget('hk/pre-commit', false)).toThrow('inside .git');
  });

  it('returns the real path of a new file under a symlinked directory inside the project', () => {
    mkdirSync(join(sandbox.root, 'real'));
    symlinkSync(join(sandbox.root, 'real'), join(sandbox.root, 'alias'));
    expect(resolvePatchTarget('alias/new.txt', false)).toEqual({
      path: join(sandbox.root, 'real', 'new.txt'),
      exists: false,
    });
  });
});
