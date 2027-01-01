/**
 * A project's .omc is kept out of git the first time it is created, so the state written there
 * does not show in `git status`. Rules the user already has are respected, nested .omc
 * directories stay as the user left them, tracked skills stay visible, and the team wiki
 * in .omc/wiki-shared stays visible while the private wiki stays ignored.
 * Uses real git repositories and the real helper.
 */

import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const HELPER_PATH = join(import.meta.dirname, '../../scripts/lib/omc-git-exclude.mjs');
const BEGIN = '# BEGIN OMC local artifacts';
const END = '# END OMC local artifacts';

interface ExcludeModule {
  keepOmcOutOfGitOnCreate(omcRoot: string): void;
  completeOmcGitExclude(omcRoot: string): void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

let root: string;
let keepOmcOutOfGitOnCreate: ExcludeModule['keepOmcOutOfGitOnCreate'];
let completeOmcGitExclude: ExcludeModule['completeOmcGitExclude'];

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-git-exclude-')));
  const mod: ExcludeModule = await import(pathToFileURL(HELPER_PATH).href);
  keepOmcOutOfGitOnCreate = mod.keepOmcOutOfGitOnCreate;
  completeOmcGitExclude = mod.completeOmcGitExclude;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function freshRepo(name: string): { repo: string; exclude: string } {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  return { repo, exclude: join(repo, '.git', 'info', 'exclude') };
}

/** Exit status of `git check-ignore`: 0 when ignored, 1 when not ignored. */
function checkIgnoreStatus(repo: string, path: string): number | null {
  return spawnSync('git', ['check-ignore', '-q', '--no-index', '--', path], { cwd: repo, encoding: 'utf8' }).status;
}

function writeState(repo: string): void {
  mkdirSync(join(repo, '.omc', 'state'), { recursive: true });
  writeFileSync(join(repo, '.omc', 'state', 'session.json'), '{}');
}

describe('keepOmcOutOfGitOnCreate', () => {
  it('keeps a new .omc out of git once, keeps user lines, and keeps new skills visible', () => {
    const { repo, exclude } = freshRepo('fresh');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}my-private/\n`);

    // Called before the first write, as the SessionStart hook does.
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    writeState(repo);
    expect(git(repo, ['status', '--porcelain'])).toBe('');

    // The next start: .omc exists, so nothing is written.
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    // .omc removed and created again: the block is already there, so it is not repeated.
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    const text = readFileSync(exclude, 'utf8');
    expect(text.split(BEGIN).length - 1).toBe(1);
    expect(text).toContain('my-private/\n');

    mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'deploy.md'), '# skill');
    writeState(repo);
    const status = git(repo, ['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain('?? .omc/skills/deploy.md');
    expect(status).not.toContain('.omc/state');
  });

  it('writes nothing when the user already ignores .omc in info/exclude', () => {
    const { repo, exclude } = freshRepo('user-rule');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}.omc/\n`);
    const before = readFileSync(exclude, 'utf8');

    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    expect(readFileSync(exclude, 'utf8')).toBe(before);

    writeState(repo);
    mkdirSync(join(repo, 'sub', '.omc', 'state'), { recursive: true });
    writeFileSync(join(repo, 'sub', '.omc', 'state', 'y.json'), '{}');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('writes nothing when a global excludes file already ignores .omc', () => {
    const globalIgnore = join(root, 'global-ignore');
    const globalConfig = join(root, 'global-gitconfig');
    writeFileSync(globalIgnore, '.omc/\n');
    writeFileSync(globalConfig, `[core]\n\texcludesFile = ${globalIgnore}\n`);
    const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      const { repo, exclude } = freshRepo('global-rule');
      const before = readFileSync(exclude, 'utf8');

      keepOmcOutOfGitOnCreate(join(repo, '.omc'));
      expect(readFileSync(exclude, 'utf8')).toBe(before);

      writeState(repo);
      mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
      writeFileSync(join(repo, '.omc', 'skills', 'private.md'), '# private');
      mkdirSync(join(repo, 'sub', '.omc', 'state'), { recursive: true });
      writeFileSync(join(repo, 'sub', '.omc', 'state', 'y.json'), '{}');
      expect(git(repo, ['status', '--porcelain'])).toBe('');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('does not re-include a nested .omc that the user ignores', () => {
    const { repo, exclude } = freshRepo('nested-rule');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}sub/.omc/\n`);

    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    expect(readFileSync(exclude, 'utf8')).toContain(BEGIN);

    writeState(repo);
    mkdirSync(join(repo, 'sub', '.omc', 'state'), { recursive: true });
    writeFileSync(join(repo, 'sub', '.omc', 'state', 'y.json'), '{}');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('keeps tracked .omc/skills visible and hides the state beside them', () => {
    const { repo } = freshRepo('tracked-skills');
    mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'deploy.md'), '# v1');
    git(repo, ['add', '-f', '.omc/skills/deploy.md']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'skill']);
    rmSync(join(repo, '.omc'), { recursive: true, force: true });

    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    writeState(repo);
    mkdirSync(join(repo, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'skills', 'deploy.md'), '# v2');
    writeFileSync(join(repo, '.omc', 'skills', 'new.md'), '# new');

    const status = git(repo, ['status', '--porcelain', '--untracked-files=all']);
    expect(status).toContain(' M .omc/skills/deploy.md');
    expect(status).toContain('?? .omc/skills/new.md');
    expect(status).not.toContain('.omc/state');
  });

  it('shows the team wiki to git, keeps the private wiki ignored, and adds nothing on restart', () => {
    const { repo, exclude } = freshRepo('team-wiki');
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}node_modules/\n`);

    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    const lines = readFileSync(exclude, 'utf8').split('\n');
    const begin = lines.indexOf(BEGIN);
    const end = lines.indexOf(END);
    expect(lines.slice(begin, end + 1)).toEqual([
      BEGIN,
      '!/.omc/',
      '.omc/*',
      '!.omc/skills/',
      '!.omc/skills/**',
      '!.omc/wiki-shared/',
      '!.omc/wiki-shared/**',
      END,
    ]);

    mkdirSync(join(repo, '.omc', 'wiki-shared'), { recursive: true });
    mkdirSync(join(repo, '.omc', 'wiki'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'wiki-shared', 'team.md'), '# team');
    writeFileSync(join(repo, '.omc', 'wiki', 'private.md'), '# private');
    expect(checkIgnoreStatus(repo, '.omc/wiki-shared/team.md')).toBe(1);
    expect(checkIgnoreStatus(repo, '.omc/wiki/private.md')).toBe(0);

    // Restart: .omc is removed and created again, and the block must not change.
    const before = readFileSync(exclude, 'utf8');
    rmSync(join(repo, '.omc'), { recursive: true, force: true });
    keepOmcOutOfGitOnCreate(join(repo, '.omc'));
    expect(readFileSync(exclude, 'utf8')).toBe(before);
    expect(checkIgnoreStatus(repo, '.omc/wiki-shared/team.md')).toBe(1);
  });

  it('does nothing for a .omc below the top of a repository, or outside git', () => {
    const { repo, exclude } = freshRepo('nested');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    const before = readFileSync(exclude, 'utf8');

    keepOmcOutOfGitOnCreate(join(repo, 'sub', '.omc'));
    expect(readFileSync(exclude, 'utf8')).toBe(before);

    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(() => keepOmcOutOfGitOnCreate(join(plain, '.omc'))).not.toThrow();
    expect(existsSync(join(plain, '.git'))).toBe(false);
  });
});

/** The block as it was written before the wiki-shared rules existed. */
const OLD_BLOCK = [BEGIN, '!/.omc/', '.omc/*', '!.omc/skills/', '!.omc/skills/**', END];
/** The block of this version: the old rules, then the rules that show .omc/wiki-shared to git. */
const COMPLETED_BLOCK = [
  BEGIN,
  '!/.omc/',
  '.omc/*',
  '!.omc/skills/',
  '!.omc/skills/**',
  '!.omc/wiki-shared/',
  '!.omc/wiki-shared/**',
  END,
];

describe('completing an OMC block written by an older version', () => {
  it('adds the wiki-shared rules before the end marker and keeps the user lines, when .omc is created again', () => {
    const { repo, exclude } = freshRepo('old-block-created');
    writeFileSync(exclude, ['node_modules/', ...OLD_BLOCK, 'my-private/', ''].join('\n'));

    keepOmcOutOfGitOnCreate(join(repo, '.omc'));

    expect(readFileSync(exclude, 'utf8')).toBe(['node_modules/', ...COMPLETED_BLOCK, 'my-private/', ''].join('\n'));
    writeState(repo);
    mkdirSync(join(repo, '.omc', 'wiki-shared'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'wiki-shared', 'team.md'), '# team');
    expect(checkIgnoreStatus(repo, '.omc/wiki-shared/team.md')).toBe(1);
    expect(checkIgnoreStatus(repo, '.omc/state/session.json')).toBe(0);
  });

  it('completes the block of a .omc that already exists, as omc memory share does', () => {
    const { repo, exclude } = freshRepo('old-block-existing');
    writeFileSync(exclude, ['node_modules/', ...OLD_BLOCK, 'my-private/', ''].join('\n'));
    writeState(repo);
    mkdirSync(join(repo, '.omc', 'wiki-shared'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'wiki-shared', 'team.md'), '# team');
    expect(checkIgnoreStatus(repo, '.omc/wiki-shared/team.md')).toBe(0);

    completeOmcGitExclude(join(repo, '.omc'));

    expect(readFileSync(exclude, 'utf8')).toBe(['node_modules/', ...COMPLETED_BLOCK, 'my-private/', ''].join('\n'));
    expect(checkIgnoreStatus(repo, '.omc/wiki-shared/team.md')).toBe(1);
    expect(checkIgnoreStatus(repo, '.omc/state/session.json')).toBe(0);
  });
});
