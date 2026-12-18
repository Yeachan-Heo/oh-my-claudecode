import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { rankCandidates } from '../bisect.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  }).trim();
}

/** Writes one file and commits it; returns the new commit sha. */
function commit(cwd: string, file: string, content: string, message: string): string {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), content);
  git(cwd, ['add', file]);
  git(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

describe('omc tracker bisect ranking', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-tracker-bisect-'));
    git(dir, ['init', '-q']);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('ranks the commit that changes the frame file first', async () => {
    const good = commit(dir, 'README.md', 'one\n', 'docs: start');
    const culprit = commit(dir, 'src/upload/client.py', 'def send():\n    pass\n', 'upload: add client');
    commit(dir, 'README.md', 'two\n', 'docs: tweak');
    commit(dir, 'notes/todo.md', 'later\n', 'notes: add');

    const ranked = await rankCandidates({ cwd: dir, good, bad: 'HEAD', frames: ['src/upload/client.py:10'] });

    expect(ranked).toHaveLength(3);
    expect(ranked[0].sha).toBe(culprit);
    expect(ranked[0].files).toEqual(['src/upload/client.py']);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[1].score).toBe(0);
  });

  it('refuses a ref that would be read as a git option', async () => {
    await expect(rankCandidates({ cwd: dir, good: '--output=/tmp/x', bad: 'HEAD', frames: [] })).rejects.toThrow('not a git ref');
  });
});
