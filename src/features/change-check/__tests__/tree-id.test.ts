import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { treeId } from '../tree-id.js';

const WINDOWS = process.platform === 'win32';
const bases: string[] = [];

afterAll(() => {
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

function workspace(): string {
  const base = mkdtempSync(join(tmpdir(), 'tree-id-'));
  bases.push(base);
  return base;
}

/** The environment of a git call without variables that point git at another repository. */
function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function commitAll(dir: string, message: string): void {
  git(dir, ['add', '-A']);
  git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
}

/** A repository whose only commit holds a.txt with the same content everywhere. */
function repo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  commitAll(dir, 'init');
  return dir;
}

describe('treeId', () => {
  it('is the same before git add, after git add and after git commit, also for a file with mode 0664', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, 'new.txt'), 'fresh\n');
    writeFileSync(join(dir, 'shared.txt'), 'mode\n');
    chmodSync(join(dir, 'shared.txt'), 0o664);

    const before = treeId(dir);
    expect(before).not.toBeNull();

    git(dir, ['add', 'new.txt', 'shared.txt']);
    expect(treeId(dir)).toBe(before);

    commitAll(dir, 'add');
    expect(treeId(dir)).toBe(before);
  });

  it('changes with one changed byte and with a new file', () => {
    const dir = repo(join(workspace(), 'repo'));
    const first = treeId(dir);

    writeFileSync(join(dir, 'a.txt'), 'One\n');
    const changed = treeId(dir);
    expect(changed).not.toBeNull();
    expect(changed).not.toBe(first);

    writeFileSync(join(dir, 'b.txt'), '');
    expect(treeId(dir)).not.toBe(changed);
  });

  it('is the same in a second worktree with the same content', () => {
    const base = workspace();
    const dir = repo(join(base, 'repo'));
    const second = join(base, 'second');
    git(dir, ['worktree', 'add', '-q', '--detach', second, 'HEAD']);

    expect(treeId(dir)).not.toBeNull();
    expect(treeId(second)).toBe(treeId(dir));
  });

  it('does not write objects to the repository', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, 'new.txt'), 'x\n');
    const before = git(dir, ['count-objects', '-v']);

    expect(treeId(dir)).not.toBeNull();
    expect(git(dir, ['count-objects', '-v'])).toBe(before);
  });

  it('ignores the .omc directory and ignored files', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, '.gitignore'), 'dist/\n');
    commitAll(dir, 'ignore dist');
    const plain = treeId(dir);

    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.omc', 'state.json'), '{}\n');
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'out.js'), 'x\n');

    expect(treeId(dir)).toBe(plain);
  });

  it('drops a file that was deleted from the worktree', () => {
    const base = workspace();
    const dir = repo(join(base, 'repo'));
    writeFileSync(join(dir, 'b.txt'), 'two\n');
    commitAll(dir, 'add b');
    rmSync(join(dir, 'b.txt'));

    expect(treeId(dir)).toBe(treeId(repo(join(base, 'only-a'))));
  });

  it('returns null for a merge conflict', () => {
    const dir = repo(join(workspace(), 'repo'));
    git(dir, ['checkout', '-q', '-b', 'other']);
    writeFileSync(join(dir, 'a.txt'), 'theirs\n');
    commitAll(dir, 'theirs');
    git(dir, ['checkout', '-q', 'main']);
    writeFileSync(join(dir, 'a.txt'), 'ours\n');
    commitAll(dir, 'ours');
    expect(() => git(dir, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'merge', '--no-ff', '-q', 'other'])).toThrow();
    expect(git(dir, ['ls-files', '-u']).trim()).not.toBe('');

    expect(treeId(dir)).toBeNull();
  });

  it('returns null for a submodule entry', () => {
    const dir = repo(join(workspace(), 'repo'));
    git(dir, ['update-index', '--add', '--cacheinfo', '160000,0123456789012345678901234567890123456789,sub']);

    expect(treeId(dir)).toBeNull();
  });

  it('returns null for an untracked nested repository', () => {
    const dir = repo(join(workspace(), 'repo'));
    mkdirSync(join(dir, 'nested'));
    git(join(dir, 'nested'), ['init', '-q']);

    expect(treeId(dir)).toBeNull();
  });

  it.skipIf(WINDOWS)('returns null for an untracked symbolic link', () => {
    const dir = repo(join(workspace(), 'repo'));
    symlinkSync('a.txt', join(dir, 'link'));

    expect(treeId(dir)).toBeNull();
  });

  it.skipIf(WINDOWS)('returns null for a committed symbolic link, whose target is not part of the id', () => {
    const dir = repo(join(workspace(), 'repo'));
    symlinkSync('a.txt', join(dir, 'link'));
    commitAll(dir, 'link');

    expect(treeId(dir)).toBeNull();
  });

  it.skipIf(WINDOWS)('returns null for a file name with a line break', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, 'a\nb.txt'), 'x\n');

    expect(treeId(dir)).toBeNull();
  });

  it.skipIf(WINDOWS)('keeps the index mode of a changed file when core.filemode is false', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, 'run.sh'), 'echo one\n');
    chmodSync(join(dir, 'run.sh'), 0o755);
    commitAll(dir, 'script');
    git(dir, ['config', 'core.filemode', 'false']);

    writeFileSync(join(dir, 'run.sh'), 'echo two\n');
    chmodSync(join(dir, 'run.sh'), 0o644);
    const before = treeId(dir);
    expect(before).not.toBeNull();

    git(dir, ['add', 'run.sh']);
    expect(treeId(dir)).toBe(before);
  });

  it.skipIf(WINDOWS)('tells an executable worktree file from one that is not', () => {
    const dir = repo(join(workspace(), 'repo'));
    writeFileSync(join(dir, 'run.sh'), 'echo\n');
    chmodSync(join(dir, 'run.sh'), 0o644);
    const plain = treeId(dir);

    chmodSync(join(dir, 'run.sh'), 0o755);
    expect(treeId(dir)).not.toBe(plain);
  });

  it('returns null outside a repository', () => {
    expect(treeId(workspace())).toBeNull();
  });
});
