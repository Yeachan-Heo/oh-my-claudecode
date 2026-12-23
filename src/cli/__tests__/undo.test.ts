import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { undoLastAutoCommit } from '../undo.js';

const TURN_SUBJECT = 'chore(omc): edit a';

let root: string;
let repo: string;

function git(args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=OMC Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
}

function commitAll(subject: string, trailers: string[] = []): void {
  git(['add', '-A']);
  const args = ['commit', '-q', '-m', subject];
  for (const trailer of trailers) args.push('-m', trailer);
  git(args);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-undo-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  vi.stubEnv('OMC_STATE_DIR', join(root, 'omc-state'));
  git(['init', '-q']);
  writeFileSync(join(repo, 'a.ts'), 'a0\n');
  writeFileSync(join(repo, 'b.ts'), 'b0\n');
  commitAll('chore: base');
  writeFileSync(join(repo, 'a.ts'), 'a1\n');
  commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 1']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function headSubject(): string {
  return git(['log', '-1', '--format=%s', 'HEAD']);
}

describe('omc undo', () => {
  it('refuses when an ignored untracked file would be overwritten by the reset', () => {
    // The turn stops tracking b.ts and ignores it; the user then writes their own b.ts. HEAD~1 has the tracked version.
    git(['rm', '--cached', '-q', 'b.ts']);
    writeFileSync(join(repo, '.gitignore'), 'b.ts\n');
    commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 2']);
    writeFileSync(join(repo, 'b.ts'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/b\.ts/);
    expect(readFileSync(join(repo, 'b.ts'), 'utf8')).toBe('mine\n');
  });

  it('refuses when an unrelated tracked file has uncommitted changes, because the reset would discard them', () => {
    writeFileSync(join(repo, 'b.ts'), 'b-edited\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(headSubject()).toBe(TURN_SUBJECT);
    expect(readFileSync(join(repo, 'b.ts'), 'utf8')).toBe('b-edited\n');
  });

  it('refuses a HEAD without an OMC-Session trailer', () => {
    writeFileSync(join(repo, 'a.ts'), 'a2\n');
    commitAll('manual commit');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(headSubject()).toBe('manual commit');
  });

  it('refuses a HEAD that is in a remote branch', () => {
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(headSubject()).toBe(TURN_SUBJECT);
  });

  it('only reports the undo without --yes', () => {
    const result = undoLastAutoCommit(repo, { yes: false });

    expect(result.code).toBe(0);
    expect(result.message).toContain('Would undo');
    expect(headSubject()).toBe(TURN_SUBJECT);
  });

  it('undoes the turn commit with --yes on a clean tree and keeps a pre-undo checkpoint', () => {
    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(0);
    expect(result.message).toContain('Pre-undo checkpoint');
    expect(headSubject()).toBe('chore: base');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe('a0\n');
  });
  it('refuses when an ignored file differs from a path of HEAD~1 only in case on a case-insensitive repository', () => {
    // The turn removed b.ts; the user then has an ignored B.ts. On a case-insensitive filesystem the reset would write over it.
    git(['rm', '-q', 'b.ts']);
    commitAll('chore(omc): drop b', ['OMC-Session: s1', 'OMC-Turn: 2']);
    git(['config', 'core.ignorecase', 'true']);
    writeFileSync(join(repo, '.gitignore'), 'B.ts\n');
    writeFileSync(join(repo, 'B.ts'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/would be overwritten.*b\.ts/);
    expect(readFileSync(join(repo, 'B.ts'), 'utf8')).toBe('mine\n');
  });

  it('undoes the turn with --yes when an ignored file and an untracked file sit beside the tree', () => {
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'node_modules', 'x'), 'x\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repo, 'notes.txt'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(0);
    expect(headSubject()).toBe('chore: base');
    expect(readFileSync(join(repo, 'node_modules', 'x'), 'utf8')).toBe('x\n');
    expect(readFileSync(join(repo, 'notes.txt'), 'utf8')).toBe('mine\n');
  });

  it('keeps a change inside a submodule when the undo resets the superproject, with submodule.recurse=true and ignore=dirty', () => {
    const sub = join(root, 'sub-src');
    mkdirSync(sub);
    const subGit = (args: string[]) =>
      execFileSync('git', ['-c', 'user.name=OMC Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        cwd: sub,
        encoding: 'utf8',
      }).trim();
    subGit(['init', '-q']);
    writeFileSync(join(sub, 'f.txt'), 'f0\n');
    subGit(['add', '-A']);
    subGit(['commit', '-q', '-m', 'sub base']);
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib']);
    commitAll('chore: add lib');
    // The turn commit changes a.ts only, so the submodule is in the base commit the undo resets to.
    writeFileSync(join(repo, 'a.ts'), 'a2\n');
    commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 2']);
    // A dirty submodule is invisible to the undo's status check (ignore=dirty). Only the reset's --no-recurse-submodules keeps its change: without it, the reset checks the submodule out at its commit, and lib/f.txt is back to f0.
    git(['config', 'submodule.lib.ignore', 'dirty']);
    git(['config', 'submodule.recurse', 'true']);
    writeFileSync(join(repo, 'lib', 'f.txt'), 'f user\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(0);
    expect(headSubject()).toBe('chore: add lib');
    expect(readFileSync(join(repo, 'lib', 'f.txt'), 'utf-8')).toBe('f user\n');
  });

  it('refuses when an untracked file would be overwritten by the reset to HEAD~1', () => {
    // The turn commit deleted b.ts; a new untracked b.ts must not be replaced by the old version the reset writes back.
    git(['rm', '-q', 'b.ts']);
    commitAll('chore(omc): drop b', ['OMC-Session: s1', 'OMC-Turn: 2']);
    writeFileSync(join(repo, 'b.ts'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/would be overwritten.*b\.ts/);
    expect(readFileSync(join(repo, 'b.ts'), 'utf8')).toBe('mine\n');
  });

  it('refuses when an ignored file sits where a directory of HEAD~1 is', () => {
    // HEAD~1 has conf/a.json; the turn removes it. The user then writes an ignored file named conf.
    mkdirSync(join(repo, 'conf'));
    writeFileSync(join(repo, 'conf', 'a.json'), '{}\n');
    commitAll('chore: add conf');
    git(['rm', '-q', '-r', 'conf']);
    writeFileSync(join(repo, '.gitignore'), 'conf\n');
    commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 2']);
    writeFileSync(join(repo, 'conf'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/would be overwritten.*conf\/a\.json/);
    expect(readFileSync(join(repo, 'conf'), 'utf8')).toBe('mine\n');
  });

  it('refuses when a nested repository sits where a directory of HEAD~1 is', () => {
    // HEAD~1 has lib/x.js; the turn removes it. The user then clones a repository into lib/.
    mkdirSync(join(repo, 'lib'));
    writeFileSync(join(repo, 'lib', 'x.js'), 'x0\n');
    commitAll('chore: add lib');
    git(['rm', '-q', '-r', 'lib']);
    commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 2']);
    mkdirSync(join(repo, 'lib'));
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'lib') });
    writeFileSync(join(repo, 'lib', 'x.js'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/would be overwritten.*lib\/x\.js/);
    expect(readFileSync(join(repo, 'lib', 'x.js'), 'utf8')).toBe('mine\n');
  });

  it('refuses when an untracked directory sits where a file of HEAD~1 is', () => {
    // HEAD~1 has the file c; the turn removes it. The user then creates a directory c with their own file.
    writeFileSync(join(repo, 'c'), 'c0\n');
    commitAll('chore: add c');
    git(['rm', '-q', 'c']);
    commitAll(TURN_SUBJECT, ['OMC-Session: s1', 'OMC-Turn: 2']);
    mkdirSync(join(repo, 'c'));
    writeFileSync(join(repo, 'c', 'mine.txt'), 'mine\n');

    const result = undoLastAutoCommit(repo, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/would be overwritten by undo: c$/);
    expect(readFileSync(join(repo, 'c', 'mine.txt'), 'utf8')).toBe('mine\n');
  });
});
