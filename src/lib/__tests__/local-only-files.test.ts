import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localOnlyFiles, omcLocalEntries } from '../local-only-files.js';

const GITIGNORE = ['.omc/', '*.log', 'local.env', 'scratch/', 'build-cache/', 'dist/', 'node_modules/', 'shared-libs', 'cert.p12', 'notes.txt', ''].join('\n');

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-local-only-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

function write(root: string, rel: string, content = 'x\n'): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A repository whose .gitignore ignores the names used below, and a linked worktree at its only commit: the copy. */
function makeCopy(): { main: string; copy: string } {
  const main = tempDir();
  git(main, ['init', '-q']);
  write(main, '.gitignore', GITIGNORE);
  write(main, 'README.md', '# repo\n');
  git(main, ['add', '.gitignore', 'README.md']);
  git(main, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  const copy = join(tempDir(), 'copy');
  git(main, ['worktree', 'add', '-q', '--detach', copy]);
  return { main, copy };
}

describe('localOnlyFiles', () => {
  it('returns an ignored file that the main repository does not have', () => {
    const { main, copy } = makeCopy();
    write(copy, 'local.env', 'SECRET=1\n');

    expect(localOnlyFiles(copy, main)).toEqual(['local.env']);
  });

  it('skips an ignored file with the same bytes as the main repository', () => {
    const { main, copy } = makeCopy();
    write(main, 'local.env', 'same\n');
    write(copy, 'local.env', 'same\n');

    expect(localOnlyFiles(copy, main)).toEqual([]);
  });

  it('returns an ignored file whose bytes differ from the main repository', () => {
    const { main, copy } = makeCopy();
    write(main, 'local.env', 'main\n');
    write(copy, 'local.env', 'copy\n');

    expect(localOnlyFiles(copy, main)).toEqual(['local.env']);
  });

  it('returns an unknown ignored directory as one entry', () => {
    const { main, copy } = makeCopy();
    write(copy, 'scratch/a.txt');

    expect(localOnlyFiles(copy, main)).toEqual(['scratch']);
  });

  it('compares the files of an ignored directory that the main repository also has', () => {
    const { main, copy } = makeCopy();
    write(main, 'build-cache/a.bin', 'one\n');
    write(copy, 'build-cache/a.bin', 'one\n');
    write(copy, 'build-cache/b.bin', 'two\n');

    expect(localOnlyFiles(copy, main)).toEqual(['build-cache/b.bin']);
  });

  it('skips build outputs and logs', () => {
    const { main, copy } = makeCopy();
    write(copy, 'dist/index.js');
    write(copy, 'app.log');

    expect(localOnlyFiles(copy, main)).toEqual([]);
  });

  it('returns an ignored file inside a tracked build directory by its own name', () => {
    const { main, copy } = makeCopy();
    write(copy, 'build/entitlements.plist');
    git(copy, ['add', '--', 'build/entitlements.plist']);
    write(copy, 'build/cert.p12');

    expect(localOnlyFiles(copy, main)).toEqual(['build/cert.p12']);
  });

  it('reports nothing for a directory the main repository lacks when it holds only build output', () => {
    const { main, copy } = makeCopy();
    write(copy, 'packages/a/dist/out.js');

    expect(localOnlyFiles(copy, main)).toEqual([]);
  });

  it('returns an ignored directory the main repository lacks when it holds a file that is not cache output', () => {
    const { main, copy } = makeCopy();
    write(copy, 'packages/a/dist/out.js');
    write(copy, 'packages/a/notes.txt');

    expect(localOnlyFiles(copy, main)).toEqual(['packages']);
  });

  it.skipIf(process.platform === 'win32')('skips an ignored symbolic link', () => {
    const { main, copy } = makeCopy();
    write(main, 'libs/x.txt');
    symlinkSync(join(main, 'libs'), join(copy, 'shared-libs'), 'dir');

    expect(localOnlyFiles(copy, main)).toEqual([]);
  });

  it('returns ignored files under .omc', () => {
    const { main, copy } = makeCopy();
    write(copy, '.omc/plans/x.md', 'plan\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/plans/x.md']);
  });

  it('returns an ignored .omc file under a skills directory named build', () => {
    const { main, copy } = makeCopy();
    write(copy, '.omc/skills/build/SKILL.md', 'skill\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/skills/build/SKILL.md']);
  });

  it('returns an ignored .omc file under a team state directory named build', () => {
    const { main, copy } = makeCopy();
    write(copy, '.omc/state/team/build/config.json', '{}\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/state/team/build/config.json']);
  });

  it('skips .omc state, session and log files that hold no work', () => {
    const { main, copy } = makeCopy();
    write(copy, '.omc/state/a.json');
    write(copy, '.omc/sessions/s.json');
    write(copy, '.omc/plans/run.log');

    expect(localOnlyFiles(copy, main)).toEqual([]);
  });

  it('skips tracked .omc files, which do not count toward the limit', () => {
    const { main, copy } = makeCopy();
    for (let i = 1; i <= 10; i++) write(copy, `.omc/a/${i}.md`);
    git(copy, ['add', '-f', '--', '.omc/a']);
    write(copy, '.omc/plans/x.md', 'plan\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/plans/x.md']);
  });

  it('finds a plan although ten ignored logs sort before it in .omc', () => {
    const { main, copy } = makeCopy();
    for (let i = 1; i <= 10; i++) write(copy, `.omc/a/${i}.log`);
    write(copy, '.omc/plans/x.md', 'plan\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/plans/x.md']);
  });

  it('finds a plan although ten files under .omc/node_modules sort before it', () => {
    const { main, copy } = makeCopy();
    for (let i = 1; i <= 10; i++) write(copy, `.omc/node_modules/pkg/${i}.js`);
    write(copy, '.omc/plans/x.md', 'plan\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/plans/x.md']);
  });

  it.skipIf(process.platform === 'win32')('finds a plan although ten symbolic links in .omc sort before it', () => {
    const { main, copy } = makeCopy();
    const target = tempDir();
    mkdirSync(join(copy, '.omc', 'a'), { recursive: true });
    for (let i = 1; i <= 10; i++) symlinkSync(target, join(copy, '.omc', 'a', String(i)), 'dir');
    write(copy, '.omc/plans/x.md', 'plan\n');

    expect(localOnlyFiles(copy, main)).toEqual(['.omc/plans/x.md']);
  });

  it('throws when git status fails', () => {
    const { main } = makeCopy();

    expect(() => localOnlyFiles(tempDir(), main)).toThrow();
  });
});

describe('omcLocalEntries', () => {
  it('returns nothing when the directory is missing', () => {
    expect(omcLocalEntries(join(tempDir(), '.omc'))).toEqual([]);
  });

  it('returns paths prefixed with the directory name and written with /', () => {
    const root = tempDir();
    write(root, '.omc/plans/login.md');

    expect(omcLocalEntries(join(root, '.omc'))).toEqual(['.omc/plans/login.md']);
  });

  it('skips tracked paths before counting them toward the limit', () => {
    const root = tempDir();
    const tracked = new Set<string>();
    for (let i = 1; i <= 10; i++) {
      const name = String(i).padStart(2, '0');
      write(root, `.omc/x/${name}.md`);
      if (i <= 8) tracked.add(`.omc/x/${name}.md`);
    }

    expect(omcLocalEntries(join(root, '.omc'), tracked)).toEqual(['.omc/x/09.md', '.omc/x/10.md']);
  });

  it('stops after six entries', () => {
    const root = tempDir();
    for (let i = 1; i <= 8; i++) write(root, `.omc/x/${i}.md`);

    expect(omcLocalEntries(join(root, '.omc'))).toHaveLength(6);
  });

  it('does not count entries that the skip predicate rejects toward the limit', () => {
    const root = tempDir();
    for (let i = 1; i <= 8; i++) write(root, `.omc/x/${i}.log`);
    write(root, '.omc/y/a.md');

    expect(omcLocalEntries(join(root, '.omc'), new Set(), (rel) => rel.endsWith('.log'))).toEqual(['.omc/y/a.md']);
  });

  it('does not enter a directory that the skip predicate rejects', () => {
    const root = tempDir();
    for (let i = 1; i <= 8; i++) write(root, `.omc/a/node_modules/${i}.md`);
    write(root, '.omc/b/c.md');

    const skip = (rel: string): boolean => rel.split('/').includes('node_modules');
    expect(omcLocalEntries(join(root, '.omc'), new Set(), skip)).toEqual(['.omc/b/c.md']);
  });

  it.skipIf(process.platform === 'win32')('returns a symbolic link without descending into it', () => {
    const root = tempDir();
    write(root, 'target/inside.md');
    mkdirSync(join(root, '.omc'));
    symlinkSync(join(root, 'target'), join(root, '.omc', 'link'), 'dir');

    expect(omcLocalEntries(join(root, '.omc'))).toEqual(['.omc/link']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('returns a directory it cannot read as a path', () => {
    const root = tempDir();
    const locked = join(root, '.omc', 'locked');
    write(root, '.omc/locked/a.md');
    chmodSync(locked, 0o000);
    try {
      expect(omcLocalEntries(join(root, '.omc'))).toEqual(['.omc/locked']);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('skips directories that hold no files', () => {
    const root = tempDir();
    mkdirSync(join(root, '.omc', 'team', 't', 'worktrees'), { recursive: true });

    expect(omcLocalEntries(join(root, '.omc'))).toEqual([]);
  });

  it('skips logs, sessions and project-path.json, and returns other entries', () => {
    const root = tempDir();
    write(root, '.omc/logs/a.txt');
    write(root, '.omc/sessions/s.json');
    write(root, '.omc/project-path.json');
    write(root, '.omc/plans/p.md');
    write(root, '.omc/notes/n.txt');

    expect(omcLocalEntries(join(root, '.omc'))).toEqual(['.omc/notes/n.txt', '.omc/plans/p.md']);
  });

  it('keeps only the state files that mark a team, a ralph plan, a board task, a conflict copy or a decision trail', () => {
    const root = tempDir();
    const kept = [
      '.omc/state/prd.json',
      '.omc/state/sessions/s1/prd.json',
      '.omc/state/team/t/config.json',
      '.omc/state/board/tasks/t1.json',
      '.omc/state/memory-sync/conflicts/c1.md',
      '.omc/state/decision-trail-2026.tsv',
    ];
    for (const path of kept) write(root, path);
    write(root, '.omc/state/a.json');
    write(root, '.omc/state/team/t/worktrees.json');
    write(root, '.omc/state/sessions/s1/other.json');
    write(root, '.omc/state/memory-sync/other.json');

    expect(omcLocalEntries(join(root, '.omc')).sort()).toEqual([...kept].sort());
  });

  it.each([
    ['no user directives and no manual note', '{"userDirectives":[],"customNotes":[{"source":"learned"}]}', []],
    ['a user directive', '{"userDirectives":[{"directive":"keep"}]}', ['.omc/project-memory.json']],
    ['a manual note', '{"customNotes":[{"source":"manual"}]}', ['.omc/project-memory.json']],
    ['unreadable JSON', '{', ['.omc/project-memory.json']],
  ])('project-memory.json with %s', (_label, content, expected) => {
    const root = tempDir();
    write(root, '.omc/project-memory.json', content);

    expect(omcLocalEntries(join(root, '.omc'))).toEqual(expected);
  });
});
