import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isReplayOf } from '../rebase-copy.js';

const block = (value: string): string => `one\ntwo\nthree\n${value}\nfour\nfive\nsix\n`;
const file = (first: string, second: string, top = ''): string => `${top}${block(first)}${block(second)}`;

describe('isReplayOf', () => {
  let repo: string;

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const commit = (files: Record<string, string | Buffer>): string => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
    git('add', '-A');
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'omc-rebase-copy-test-'));
    git('init', '-q', '-b', 'lead');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  /** The worker's commit on the first version, and the leader's next version checked out. */
  const diverge = (base: Record<string, string | Buffer>, own: Record<string, string | Buffer>, leader: Record<string, string | Buffer>): string => {
    commit(base);
    git('checkout', '-q', '-b', 'worker');
    const original = commit(own);
    git('checkout', '-q', 'lead');
    commit(leader);
    return original;
  };

  it('recognizes the copy that Git makes where the leader moved the lines', () => {
    const original = diverge({ 'a.txt': file('old', 'old') }, { 'a.txt': file('new', 'old'), 'b.txt': 'added\n' }, { 'a.txt': file('old', 'old', 'top\n') });
    git('cherry-pick', original);
    expect(isReplayOf(repo, original, git('rev-parse', 'HEAD'))).toBe(true);
  });

  it('rejects the same edit of another, identical block', () => {
    const original = diverge({ 'a.txt': file('old', 'old') }, { 'a.txt': file('new', 'old') }, { 'a.txt': file('old', 'old', 'top\n') });
    expect(isReplayOf(repo, original, commit({ 'a.txt': file('old', 'new', 'top\n') }))).toBe(false);
  });

  it('rejects the same edit of another, identical block in a file that the leader left alone', () => {
    const original = diverge({ 'a.txt': file('old', 'old') }, { 'a.txt': file('new', 'old') }, { 'c.txt': 'leader\n' });
    expect(isReplayOf(repo, original, commit({ 'a.txt': file('old', 'new') }))).toBe(false);
  });

  it('rejects a change that differs only in whitespace, and one that changes another file too', () => {
    const original = diverge({ 'a.txt': file('old', 'old') }, { 'a.txt': file('  new', 'old') }, { 'a.txt': file('old', 'old', 'top\n') });
    expect(isReplayOf(repo, original, commit({ 'a.txt': file('    new', 'old', 'top\n') }))).toBe(false);
    git('reset', '-q', '--hard', 'HEAD^');
    expect(isReplayOf(repo, original, commit({ 'a.txt': file('  new', 'old', 'top\n'), 'd.txt': 'more\n' }))).toBe(false);
  });

  it('compares the content of binary files', () => {
    const original = diverge({ 'a.bin': Buffer.from([0, 1]) }, { 'a.bin': Buffer.from([0, 2]) }, { 'c.txt': 'leader\n' });
    expect(isReplayOf(repo, original, commit({ 'a.bin': Buffer.from([0, 3]) }))).toBe(false);
    git('reset', '-q', '--hard', 'HEAD^');
    expect(isReplayOf(repo, original, commit({ 'a.bin': Buffer.from([0, 2]) }))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps a mode that only the leader changed', () => {
    const original = diverge({ 'a.txt': file('old', 'old') }, { 'a.txt': file('new', 'old') }, { 'c.txt': 'leader\n' });
    chmodSync(join(repo, 'a.txt'), 0o755);
    commit({});
    git('cherry-pick', original);
    expect(isReplayOf(repo, original, git('rev-parse', 'HEAD'))).toBe(true);
    chmodSync(join(repo, 'a.txt'), 0o644);
    git('commit', '-q', '-a', '--amend', '--no-edit');
    expect(isReplayOf(repo, original, git('rev-parse', 'HEAD'))).toBe(false);
  });
});
