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
});
