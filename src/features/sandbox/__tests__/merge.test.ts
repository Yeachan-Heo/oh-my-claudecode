import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { LOCAL_WORKTREE_HANDLE, commonGitDir, createLocalWorktreeProvider } from '../local-worktree.js';
import { mergeIntoMainTree } from '../merge.js';
import { SandboxError } from '../spi.js';
import { codeOf, git, initRepo, withLocalSubmodule } from './local-worktree-fixtures.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-')));
  created.push(dir);
  initRepo(dir);
  return dir;
}

function edit(path: string, from: string, to: string): void {
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
}

/** The sha-256 of every file under `dir` except `.git` entries, so a refused merge can be shown to change nothing. */
function digest(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (entry.name === '.git') continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else lines.push(`${relative(dir, path)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(dir);
  return lines.join('\n');
}

const LINES = 'one\ntwo\nthree\nfour\nfive\n';

/** Writes `content` at `path` under `dir`, creating its directories. */
function put(dir: string, path: string, content: string | Buffer): void {
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}

/** A repository with the .gitignore a real one has, and `files` committed on top of the init commit. */
function repoWithIgnore(ignore: string, files: Record<string, string | Buffer> = {}): string {
  const repo = newRepo();
  writeFileSync(join(repo, '.gitignore'), `.omc/\n${ignore}`);
  for (const [path, content] of Object.entries(files)) put(repo, path, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'files']);
  return repo;
}

/** Forks a sandbox from the main tree of `repo`, then lets `change` edit it. */
function sandboxWith(repo: string, change: (location: string) => void) {
  const provider = createLocalWorktreeProvider(repo);
  const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
  const sandbox = provider.fork(snapshot.snapshot_id);
  change(sandbox.location);
  return sandbox;
}

/** The message of the error `fn` throws, or an empty string. */
function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

/** Files, directories, links, index and status of `dir`, without `.git` and the top-level `.omc`: equal before and after an undo. */
function treeState(dir: string): string {
  const lines: string[] = [];
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (rel === '' && (entry.name === '.git' || entry.name === '.omc')) continue;
      const path = join(current, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        lines.push(`D ${name}`);
        walk(path, name);
      } else {
        lines.push(`F ${name} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
      }
    }
  };
  walk(dir, '');
  lines.push(git(dir, ['ls-files', '-s']));
  lines.push(git(dir, ['status', '--porcelain']));
  return lines.join('\n');
}

/** Lists `dir`, or null when it does not exist, so a write through a link is seen even when it creates the directory. */
function listing(dir: string): string[] | null {
  return existsSync(dir) ? readdirSync(dir) : null;
}

/**
 * A merge whose change would write through a link the main tree holds is refused with `merge_dirty_overlap`, naming the
 * changed path. Nothing is written inside the repository or at `target`, and no snapshot or undo record is made.
 */
function expectLinkRefusal(repo: string, source: string, target: string, path: string): void {
  const provider = createLocalWorktreeProvider(repo);
  const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
  const listingBefore = listing(target);
  const snapshotsBefore = provider.list().snapshots.length;
  expect(codeOf(() => mergeIntoMainTree(repo, source))).toBe('merge_dirty_overlap');
  expect(messageOf(() => mergeIntoMainTree(repo, source))).toContain(path);
  expect(listing(target)).toEqual(listingBefore);
  expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
  expect(existsSync(resolve(repo, commonGitDir(repo), 'omc-merge-undo.txt'))).toBe(false);
  expect(provider.list().snapshots.length).toBe(snapshotsBefore);
}

describe('omc sandbox merge', () => {
  it('merges two sandboxes that changed different lines, once the owner commits the first', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);
    edit(join(first.location, 'a.txt'), 'one', 'ONE');
    edit(join(second.location, 'a.txt'), 'five', 'FIVE');

    const merged = mergeIntoMainTree(repo, first.branch_isolation_id);
    expect(merged.outcome).toBe('merged');
    expect(merged.files).toEqual(['a.txt']);
    expect(merged.snapshot_id).toBeDefined();
    git(repo, ['commit', '-q', '-am', 'owner commit']);

    const secondMerge = mergeIntoMainTree(repo, second.branch_isolation_id);
    expect(secondMerge.outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('ONE\ntwo\nthree\nfour\nFIVE\n');
    // The sandbox worktree is never removed by a merge.
    expect(existsSync(first.location)).toBe(true);
    expect(existsSync(second.location)).toBe(true);
  });

  it('reports a same-line conflict, keeps both versions, leaves the index alone and keeps the sandbox', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const first = provider.fork(snapshot.snapshot_id);
    const second = provider.fork(snapshot.snapshot_id);
    edit(join(first.location, 'a.txt'), 'three', 'THREE-1');
    edit(join(second.location, 'a.txt'), 'three', 'THREE-2');

    expect(mergeIntoMainTree(repo, first.branch_isolation_id).outcome).toBe('merged');
    git(repo, ['commit', '-q', '-am', 'owner commit']);

    const result = mergeIntoMainTree(repo, second.branch_isolation_id);
    expect(result.outcome).toBe('conflict');
    expect(result.conflicts).toEqual(['a.txt']);
    const text = readFileSync(join(repo, 'a.txt'), 'utf8');
    expect(text).toContain('<<<<<<<');
    expect(text).toContain('THREE-1');
    expect(text).toContain('THREE-2');
    expect(git(repo, ['diff', '--cached', '--name-only'])).toBe('');
    expect(readFileSync(join(second.location, 'a.txt'), 'utf8')).toContain('THREE-2');
    expect(existsSync(second.location)).toBe(true);
  });

  it('refuses a change that overlaps unsaved changes in the main tree, and changes no file', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    edit(join(sandbox.location, 'a.txt'), 'one', 'ONE');
    edit(join(repo, 'a.txt'), 'five', 'FIVE-UNSAVED');

    const before = digest(repo);
    const snapshotsBefore = provider.list().snapshots.length;
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_dirty_overlap');
    expect(digest(repo)).toBe(before);
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it('refuses a change that overlaps an untracked file in the main tree, and changes no file', () => {
    const repo = repoWithIgnore('', { 'a.txt': LINES });
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'new.txt', 'AGENT\n'));
    put(repo, 'new.txt', 'OWNER\n');
    const before = digest(repo);
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_dirty_overlap');
    expect(digest(repo)).toBe(before);
  });

  it('merges a change in other files while the main tree has unsaved changes elsewhere', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'a.txt'), LINES);
    git(repo, ['commit', '-q', '-am', 'lines']);
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    edit(join(sandbox.location, 'a.txt'), 'one', 'ONE');
    writeFileSync(join(repo, 'unrelated.txt'), 'owner work\n');

    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'unrelated.txt'), 'utf8')).toBe('owner work\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toMatch(/^ONE\n/);
  });

  it('merges a committed change, new, deleted, renamed, binary, spaced and mode-changed paths from a worktree under .claude/worktrees', () => {
    const repo = newRepo();
    writeFileSync(join(repo, 'ren.txt'), 'rename me\n');
    writeFileSync(join(repo, 'del.txt'), 'delete me\n');
    writeFileSync(join(repo, 'mode.sh'), '#!/bin/sh\n');
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3, 250]));
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'files']);

    const agent = join(repo, '.claude', 'worktrees', 'agent-1');
    git(repo, ['worktree', 'add', '-q', '--detach', agent]);
    writeFileSync(join(agent, 'committed.txt'), 'committed in the worktree\n');
    git(agent, ['add', 'committed.txt']);
    git(agent, ['commit', '-q', '-m', 'agent commit']);
    writeFileSync(join(agent, 'new file.txt'), 'new with a space\n');
    mkdirSync(join(agent, 'dir with space'));
    writeFileSync(join(agent, 'dir with space', 'x y.txt'), 'nested\n');
    git(agent, ['mv', 'ren.txt', 'ren2.txt']);
    git(agent, ['rm', '-q', 'del.txt']);
    writeFileSync(join(agent, 'bin.dat'), Buffer.from([9, 8, 7, 0, 0, 255]));
    if (process.platform !== 'win32') chmodSync(join(agent, 'mode.sh'), 0o755);

    const result = mergeIntoMainTree(repo, agent);
    expect(result.outcome).toBe('merged');
    for (const file of ['committed.txt', 'new file.txt', 'dir with space/x y.txt', 'ren.txt', 'ren2.txt', 'del.txt', 'bin.dat', 'mode.sh']) {
      expect(result.files).toContain(file);
    }
    expect(result.files.some((file) => file.startsWith('.claude/'))).toBe(false);
    expect(readFileSync(join(repo, 'committed.txt'), 'utf8')).toBe('committed in the worktree\n');
    expect(readFileSync(join(repo, 'new file.txt'), 'utf8')).toBe('new with a space\n');
    expect(readFileSync(join(repo, 'dir with space', 'x y.txt'), 'utf8')).toBe('nested\n');
    expect(existsSync(join(repo, 'ren.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'ren2.txt'), 'utf8')).toBe('rename me\n');
    expect(existsSync(join(repo, 'del.txt'))).toBe(false);
    expect(readFileSync(join(repo, 'bin.dat'))).toEqual(Buffer.from([9, 8, 7, 0, 0, 255]));
    if (process.platform !== 'win32') expect(statSync(join(repo, 'mode.sh')).mode & 0o111).not.toBe(0);
    // The agent worktree is kept, with its own files.
    expect(existsSync(join(agent, 'committed.txt'))).toBe(true);
  });

  it('reports nothing to merge for a sandbox with no change, and takes no snapshot', () => {
    const repo = newRepo();
    const provider = createLocalWorktreeProvider(repo);
    const snapshot = provider.snapshot(LOCAL_WORKTREE_HANDLE, { target_tier: 'filesystem_only' });
    const sandbox = provider.fork(snapshot.snapshot_id);
    const snapshotsBefore = provider.list().snapshots.length;

    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('nothing');
    expect(result.files).toEqual([]);
    expect(result.snapshot_id).toBeUndefined();
    expect(provider.list().snapshots.length).toBe(snapshotsBefore);
  });

  it('refuses a source that is neither a branch id nor a worktree, and the main tree itself', () => {
    const repo = newRepo();
    expect(codeOf(() => mergeIntoMainTree(repo, 'no-such-branch'))).toBe('merge_source_unknown');
    expect(codeOf(() => mergeIntoMainTree(repo, repo))).toBe('merge_source_unknown');
  });

  it('merges bytes that are not UTF-8 unchanged (BLOCKER, cp1250)', () => {
    const repo = repoWithIgnore('');
    const bytes = Buffer.from([0x7a, 0x61, 0xbf, 0xf3, 0xb3, 0xe6, 0x0a]);
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'zal.txt', bytes));
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'zal.txt'))).toEqual(bytes);
  });

  it.skipIf(process.platform !== 'linux')('refuses a path that is not valid UTF-8 below a link, writing nothing', () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const repo = repoWithIgnore('');
    // The directory name ends in the byte 0xff, which no UTF-8 string holds, so every path here is built from bytes.
    const name = Buffer.concat([Buffer.from('vend'), Buffer.from([0xff])]);
    const sandbox = sandboxWith(repo, (loc) => {
      const dir = Buffer.concat([Buffer.from(`${loc}/`), name]);
      mkdirSync(dir);
      writeFileSync(Buffer.concat([dir, Buffer.from('/new.txt')]), 'N\n');
    });
    symlinkSync(outside, Buffer.concat([Buffer.from(`${repo}/`), name]));
    const statusBefore = git(repo, ['status', '--porcelain', '--ignored']);
    const snapshotsBefore = createLocalWorktreeProvider(repo).list().snapshots.length;

    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_unsupported_change');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('vend\\xff');
    expect(readdirSync(outside)).toEqual([]);
    expect(git(repo, ['status', '--porcelain', '--ignored'])).toBe(statusBefore);
    expect(existsSync(resolve(repo, commonGitDir(repo), 'omc-merge-undo.txt'))).toBe(false);
    expect(createLocalWorktreeProvider(repo).list().snapshots.length).toBe(snapshotsBefore);
  });

  it('merges paths with valid non-ASCII names, and a name that holds U+FFFD written as UTF-8', () => {
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'łódź/zażółć.txt', 'Ł\n');
      put(loc, 'replacement-\uFFFD.txt', 'R\n');
    });
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'łódź', 'zażółć.txt'), 'utf8')).toBe('Ł\n');
    expect(readFileSync(join(repo, 'replacement-\uFFFD.txt'), 'utf8')).toBe('R\n');
  });

  it('merges the same paths under diff.noprefix=true (BLOCKER)', () => {
    const repo = repoWithIgnore('', { 'src/a.txt': 'x\n' });
    git(repo, ['config', 'diff.noprefix', 'true']);
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'src/a.txt', 'X\n');
      put(loc, 'deep/n.txt', 'N\n');
    });
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'src/a.txt'), 'utf8')).toBe('X\n');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('original\n');
    expect(readFileSync(join(repo, 'deep/n.txt'), 'utf8')).toBe('N\n');
    expect(existsSync(join(repo, 'n.txt'))).toBe(false);
  });

  it('does not apply a textconv driver to the change (HIGH)', () => {
    const repo = repoWithIgnore('', { 'n.dat': 'base\n', '.gitattributes': '*.dat diff=up\n' });
    git(repo, ['config', 'diff.up.textconv', 'tr a-z A-Z <']);
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'n.dat', 'secret lowercase\n'));
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'n.dat'), 'utf8')).toBe('secret lowercase\n');
  });

  it('merges past ignored .omc/ and .claude/ in the source, and merges none of their files (HIGH)', () => {
    const repo = repoWithIgnore('.claude/\n');
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, '.omc/state/s.json', '{}\n');
      put(loc, '.claude/settings.local.json', '{}\n');
      put(loc, 'a.txt', 'Y\n');
    });
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('Y\n');
    expect(existsSync(join(repo, '.claude', 'settings.local.json'))).toBe(false);
    expect(existsSync(join(repo, '.omc', 'state', 's.json'))).toBe(false);
  });

  it('does not merge a symlinked .omc in the source, and merges the rest (HIGH)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('');
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const sandbox = sandboxWith(repo, (loc) => {
      symlinkSync(outside, join(loc, '.omc'));
      put(loc, 'a.txt', 'Z\n');
    });
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('Z\n');
    expect(lstatSync(join(repo, '.omc')).isSymbolicLink()).toBe(false);
  });

  it('refuses an ignored file the source committed, names it, and writes nothing (HIGH)', () => {
    const repo = repoWithIgnore('fixtures/\n');
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'fixtures/data.json', '{"k":1}\n');
      git(loc, ['add', '-f', 'fixtures/data.json']);
      git(loc, ['commit', '-q', '-m', 'fixtures']);
      put(loc, 'a.txt', 'F\n');
    });
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_ignored_change');
    expect(messageOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toContain('fixtures/data.json');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('original\n');
    expect(existsSync(join(repo, 'fixtures'))).toBe(false);
  });

  it('refuses an ignored file the source only staged with git add -f (HIGH)', () => {
    const repo = repoWithIgnore('fixtures/\n');
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'fixtures/data.json', '{"k":1}\n');
      git(loc, ['add', '-f', 'fixtures/data.json']);
      put(loc, 'a.txt', 'G\n');
    });
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_ignored_change');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('original\n');
  });

  it('merges nothing for an ignored untracked file alone, exit 0 (HIGH)', () => {
    const repo = repoWithIgnore('fixtures/\n');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'fixtures/x.json', '{}\n'));
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('nothing');
    expect(existsSync(join(repo, 'fixtures'))).toBe(false);
  });

  it('refuses a binary file changed on both sides before any write (HIGH)', () => {
    const repo = repoWithIgnore('', { 'i.bin': Buffer.from([0, 1, 2, 3]) });
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'i.bin', Buffer.from([0, 9, 9, 9]));
      put(loc, 'other.txt', 'O\n');
    });
    put(repo, 'i.bin', Buffer.from([0, 7, 7, 7]));
    git(repo, ['commit', '-q', '-am', 'owner binary']);
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_conflict_binary');
    expect(readFileSync(join(repo, 'i.bin'))).toEqual(Buffer.from([0, 7, 7, 7]));
    expect(existsSync(join(repo, 'other.txt'))).toBe(false);
  });

  it('refuses a merge while the main tree has unmerged paths, and writes nothing (BLOCKER)', () => {
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'other.txt', 'O\n'));
    git(repo, ['checkout', '-q', '-b', 'alt']);
    put(repo, 'a.txt', 'alt\n');
    git(repo, ['commit', '-q', '-am', 'alt']);
    git(repo, ['checkout', '-q', '-']);
    put(repo, 'a.txt', 'main\n');
    git(repo, ['commit', '-q', '-am', 'main']);
    try {
      git(repo, ['merge', '-q', 'alt']);
    } catch {
      // The conflict is the setup: the merge stops with unmerged entries.
    }
    put(repo, 'a.txt', 'RESOLVED\n');
    expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_in_progress');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('RESOLVED\n');
    expect(existsSync(join(repo, 'other.txt'))).toBe(false);
  });

  it('undo commands, run literally, restore the state before the merge byte for byte (HIGH)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('', { 'owner.txt': 'orig\n', 'b.txt': 'b\n' });
    const sandbox = sandboxWith(repo, (loc) => {
      put(loc, 'b.txt', 'SB-B\n');
      put(loc, 'a.txt', 'SB-A\n');
      put(loc, 'new.txt', 'NEW\n');
      put(loc, 'deep/n.txt', 'DN\n');
    });
    put(repo, 'b.txt', 'OWNER-B\n');
    git(repo, ['commit', '-q', '-am', 'owner b']);
    put(repo, 'owner.txt', 'unsaved\n');
    put(repo, 'owner-new.txt', 'mine\n');
    put(repo, 'staged.txt', 'staged\n');
    git(repo, ['add', 'staged.txt']);
    const before = treeState(repo);
    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('conflict');
    for (const command of result.undo) execFileSync('sh', ['-c', command]);
    expect(treeState(repo)).toBe(before);
  });

  it('an apply that fails names the snapshot and the undo commands, and running them restores the state (HIGH)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'a.txt', 'Y\n'));
    // A lock left in the git directory makes `git apply --3way` fail before it writes anything.
    writeFileSync(join(repo, '.git', 'index.lock'), '');
    const before = treeState(repo);
    let error: unknown;
    try {
      mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    } catch (caught) {
      error = caught;
    }
    expect(error instanceof SandboxError && error.code).toBe('merge_apply_failed');
    const lines = (error as Error).message.split('\n');
    expect(lines.some((line) => line.startsWith('Snapshot of the main tree before the merge: '))).toBe(true);
    const commands = lines.filter((line) => /^ {2}(git|rm|rmdir) /.test(line)).map((line) => line.trim());
    expect(commands.some((command) => command.startsWith('rm -f -- ') && command.includes('index.lock'))).toBe(true);
    for (const command of commands) execFileSync('sh', ['-c', command]);
    expect(treeState(repo)).toBe(before);
  });

  it('refuses a second merge while one holds the merge lock (decision 8)', () => {
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'a.txt', 'Y\n'));
    const lock = acquireFileLockSync(lockPathFor(resolve(repo, commonGitDir(repo), 'omc-merge')));
    expect(lock !== null).toBe(true);
    try {
      expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_in_progress');
    } finally {
      if (lock) releaseFileLockSync(lock);
    }
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
  });

  it('merges past a linked worktree inside the main tree (LOW)', () => {
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'a.txt', 'N\n'));
    mkdirSync(join(repo, 'wt'));
    git(repo, ['worktree', 'add', '-q', '--detach', join(repo, 'wt', 'x')]);
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('N\n');
  });

  it('keeps a symlinked .claude in a fork, as on dev (MEDIUM)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('', { 'shared/k.txt': 'K\n' });
    symlinkSync('shared', join(repo, '.claude'));
    const sandbox = sandboxWith(repo, () => undefined);
    expect(lstatSync(join(sandbox.location, '.claude')).isSymbolicLink()).toBe(true);
  });

  it('run from a linked worktree, merges into the main tree and never takes the main tree as the source (MEDIUM)', () => {
    const repo = repoWithIgnore('');
    const holder = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-wt-')));
    created.push(holder);
    const linked = join(holder, 'linked');
    git(repo, ['worktree', 'add', '-q', '--detach', linked]);
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'a.txt', 'L\n'));
    put(repo, 'unsaved.txt', 'U\n');
    expect(codeOf(() => mergeIntoMainTree(linked, repo))).toBe('merge_source_unknown');
    expect(existsSync(join(linked, 'unsaved.txt'))).toBe(false);
    expect(mergeIntoMainTree(linked, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('L\n');
    expect(readFileSync(join(linked, 'a.txt'), 'utf8')).toBe('original\n');
  });

  it('does not apply apply.whitespace=fix to the merged content (MEDIUM)', () => {
    const repo = repoWithIgnore('');
    git(repo, ['config', 'apply.whitespace', 'fix']);
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'ws.txt', 'trail   \n'));
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'ws.txt'), 'utf8')).toBe('trail   \n');
  });

  it('merges a submodule sandbox into the submodule tree, never into its git directory (BLOCKER)', () => {
    const repo = newRepo();
    withLocalSubmodule(repo, () => {
      const module = join(repo, 'modsub');
      const moduleGit = join(repo, '.git', 'modules', 'modsub');
      git(module, ['config', 'user.email', 'owner@example.invalid']);
      git(module, ['config', 'user.name', 'owner']);
      put(module, 'gone.txt', 'G\n');
      git(module, ['add', 'gone.txt']);
      git(module, ['commit', '-q', '-m', 'gone']);
      const sandbox = sandboxWith(module, (loc) => {
        put(loc, 's.txt', 'AGENT\n');
        put(loc, 'new.txt', 'N\n');
        put(loc, 'hooks/pre-commit', '#!/bin/sh\n');
        rmSync(join(loc, 'gone.txt'));
      });
      const result = mergeIntoMainTree(module, sandbox.location);
      expect(result.outcome).toBe('merged');
      expect(readFileSync(join(module, 's.txt'), 'utf8')).toBe('AGENT\n');
      expect(readFileSync(join(module, 'new.txt'), 'utf8')).toBe('N\n');
      expect(existsSync(join(module, 'gone.txt'))).toBe(false);
      expect(existsSync(join(moduleGit, 's.txt'))).toBe(false);
      expect(existsSync(join(moduleGit, 'new.txt'))).toBe(false);
      expect(existsSync(join(moduleGit, 'hooks', 'pre-commit'))).toBe(false);
    });
  });

  it('keeps a tracked .claude link and a tracked .omc/state file, which a merge never deletes (HIGH)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('', { 'shared/k.txt': 'K\n', 'src/s.txt': 'S\n' });
    symlinkSync('shared', join(repo, '.claude'));
    put(repo, '.omc/state/keep.json', '{"k":1}\n');
    git(repo, ['add', '-f', '--', '.claude', '.omc/state/keep.json']);
    git(repo, ['commit', '-q', '-m', 'link and state']);
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'src/s.txt', 'AGENT\n'));
    const result = mergeIntoMainTree(repo, sandbox.branch_isolation_id);
    expect(result.outcome).toBe('merged');
    expect(result.files).toEqual(['src/s.txt']);
    expect(lstatSync(join(repo, '.claude')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repo, '.claude'))).toBe('shared');
    expect(readFileSync(join(repo, '.omc', 'state', 'keep.json'), 'utf8')).toBe('{"k":1}\n');
    expect(git(repo, ['status', '--porcelain'])).toBe('M src/s.txt');
  });

  it.each(['*.lock -merge', '*.lock binary'])(
    'refuses a conflict on a file with the attribute %s before any write (HIGH)',
    (rule) => {
      const repo = repoWithIgnore('', { '.gitattributes': `${rule}\n`, 'y.lock': 'base\n' });
      const sandbox = sandboxWith(repo, (loc) => {
        put(loc, 'y.lock', 'AGENT\n');
        put(loc, 'other.txt', 'O\n');
      });
      put(repo, 'y.lock', 'OWNER\n');
      git(repo, ['commit', '-q', '-am', 'owner lock']);
      const before = treeState(repo);
      expect(codeOf(() => mergeIntoMainTree(repo, sandbox.branch_isolation_id))).toBe('merge_conflict_binary');
      expect(readFileSync(join(repo, 'y.lock'), 'utf8')).toBe('OWNER\n');
      expect(existsSync(join(repo, 'other.txt'))).toBe(false);
      expect(treeState(repo)).toBe(before);
    },
  );

  it('refuses a change that would write through an untracked directory link outside the repo (HIGH)', () => {
    if (process.platform === 'win32') return;
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'vendor/new', 'N\n'));
    symlinkSync(outside, join(repo, 'vendor'));
    expectLinkRefusal(repo, sandbox.branch_isolation_id, outside, 'vendor/new');
  });

  it('refuses a change that would write through a broken untracked link (HIGH)', () => {
    if (process.platform === 'win32') return;
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const missing = join(outside, 'missing');
    const repo = repoWithIgnore('');
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'vendor/new', 'N\n'));
    symlinkSync(missing, join(repo, 'vendor'));
    expectLinkRefusal(repo, sandbox.branch_isolation_id, missing, 'vendor/new');
  });

  it('refuses a change that would write through a link the main tree ignores (HIGH)', () => {
    if (process.platform === 'win32') return;
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const repo = repoWithIgnore('vendor\n');
    // The change drops the ignore rule, so its vendor/new is not ignored in the source.
    const sandbox = sandboxWith(repo, (loc) => {
      writeFileSync(join(loc, '.gitignore'), '.omc/\n');
      put(loc, 'vendor/new', 'N\n');
    });
    symlinkSync(outside, join(repo, 'vendor'));
    expectLinkRefusal(repo, sandbox.branch_isolation_id, outside, 'vendor/new');
  });

  it('refuses a change that would write through a link nested in the main tree (HIGH)', () => {
    if (process.platform === 'win32') return;
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'omc-merge-out-')));
    created.push(outside);
    const repo = repoWithIgnore('', { 'a/keep.txt': 'K\n' });
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'a/link/b/new', 'N\n'));
    symlinkSync(outside, join(repo, 'a', 'link'));
    expectLinkRefusal(repo, sandbox.branch_isolation_id, outside, 'a/link/b/new');
  });

  it('replaces a tracked directory link with a directory of files, written inside the repo (HIGH)', () => {
    if (process.platform === 'win32') return;
    const repo = repoWithIgnore('', { 'shared/k.txt': 'K\n' });
    symlinkSync('shared', join(repo, 'vendor'));
    git(repo, ['add', 'vendor']);
    git(repo, ['commit', '-q', '-m', 'link']);
    const sandbox = sandboxWith(repo, (loc) => {
      unlinkSync(join(loc, 'vendor'));
      put(loc, 'vendor/x.txt', 'X\n');
    });
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(lstatSync(join(repo, 'vendor')).isDirectory()).toBe(true);
    expect(readFileSync(join(repo, 'vendor', 'x.txt'), 'utf8')).toBe('X\n');
  });

  it('merges a change into a plain directory of the main tree (HIGH)', () => {
    const repo = repoWithIgnore('', { 'dir/keep.txt': 'K\n' });
    const sandbox = sandboxWith(repo, (loc) => put(loc, 'dir/sub/new.txt', 'N\n'));
    expect(mergeIntoMainTree(repo, sandbox.branch_isolation_id).outcome).toBe('merged');
    expect(readFileSync(join(repo, 'dir', 'sub', 'new.txt'), 'utf8')).toBe('N\n');
  });
});
