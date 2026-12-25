/**
 * A project's .omc is kept out of git the first time it is created, so the state written there
 * does not show in `git status`. A later run adds nothing, and tracked skills stay visible.
 * Uses a real git repository and the real helper.
 */

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const HELPER_PATH = join(import.meta.dirname, '../../scripts/lib/omc-git-exclude.mjs');

interface ExcludeModule {
  keepOmcOutOfGitOnCreate(omcRoot: string): void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

let root: string;
let keepOmcOutOfGitOnCreate: ExcludeModule['keepOmcOutOfGitOnCreate'];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'omc-git-exclude-'));
  const mod: ExcludeModule = await import(pathToFileURL(HELPER_PATH).href);
  keepOmcOutOfGitOnCreate = mod.keepOmcOutOfGitOnCreate;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('keepOmcOutOfGitOnCreate', () => {
  it('keeps a new .omc out of git once, keeps user lines, and keeps tracked skills visible', () => {
    const repo = join(root, 'fresh');
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    const exclude = join(repo, '.git', 'info', 'exclude');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}my-private/\n`);

    // Called before the first write, as the SessionStart hook does.
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    mkdirSync(join(repo, '.omc', 'state'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'state', 'session.json'), '{}');
    expect(git(repo, ['status', '--porcelain'])).toBe('');

    // The next start: .omc exists, so nothing is written.
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    // .omc removed and created again: the block is already there, so it is not repeated.
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    const text = readFileSync(exclude, 'utf8');
    expect(text.split('# BEGIN OMC local artifacts').length - 1).toBe(1);
    expect(text).toContain('my-private/\n');

    mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'deploy.md'), '# skill');
    expect(git(repo, ['status', '--porcelain'])).toContain('?? .omc/skills/');
  });

  it('does nothing for a .omc below the top of a repository, or outside git', () => {
    const repo = join(root, 'nested');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    git(repo, ['init', '-q']);
    const before = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');

    keepOmcOutOfGitOnCreate(join(repo, 'sub', '.omc'));
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toBe(before);

    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(() => keepOmcOutOfGitOnCreate(join(plain, '.omc'))).not.toThrow();
    expect(existsSync(join(plain, '.git'))).toBe(false);
  });
});
