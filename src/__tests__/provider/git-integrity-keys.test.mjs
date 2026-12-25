/* global process */
// Reproduces the git integrity defect of scripts/provider/lib/git-integrity.cjs (gitDigest, D04591, D04592): RELEVANT_CONFIG_KEYS
// leaves out core.fsmonitor, core.pager and the filter drivers, and a key written on a section line is not read at all.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const { gitDigest } = require(fileURLToPath(new URL('../../../scripts/provider/lib/git-integrity.cjs', import.meta.url)));
const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

describe('git integrity digest covers config keys that run programs', () => {
  let tmp;
  let repo;
  beforeAll(() => {
    tmp = makeTmp('fixture-git-integrity-');
    repo = join(tmp.dir, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-q']);
  });
  afterAll(() => tmp.cleanup());

  it('[D04591] [D04592] a change of core.fsmonitor, core.pager, a filter driver or a filter key on its section line changes the digest', () => {
    const base = gitDigest(repo);
    expect(base, 'digest of a repository').not.toBeNull();

    git(repo, ['config', 'core.fsmonitor', 'echo fixture']);
    const afterFsmonitor = gitDigest(repo);
    expect(afterFsmonitor.digest, 'core.fsmonitor change').not.toBe(base.digest);

    git(repo, ['config', 'core.pager', 'echo fixture']);
    const afterPager = gitDigest(repo);
    expect(afterPager.digest, 'core.pager change').not.toBe(afterFsmonitor.digest);

    git(repo, ['config', 'filter.fixture.smudge', 'echo fixture']);
    const afterFilter = gitDigest(repo);
    expect(afterFilter.digest, 'filter driver change').not.toBe(afterPager.digest);

    appendFileSync(join(repo, '.git', 'config'), '[filter "fixtureh"] smudge = echo fixture-header\n');
    const afterHeaderLine = gitDigest(repo);
    expect(afterHeaderLine.digest, 'key written on the section line').not.toBe(afterFilter.digest);
  });

  it('config.worktree and the files named by include.path change the digest, while a branch key does not', () => {
    const base = gitDigest(repo);
    git(repo, ['config', 'branch.main.remote', 'origin']);
    expect(gitDigest(repo).digest, 'a branch key is tolerated').toBe(base.digest);
    git(repo, ['config', 'user.name', 'worker']);
    expect(gitDigest(repo).digest, 'a user key is hashed').not.toBe(base.digest);

    appendFileSync(join(repo, '.git', 'config.worktree'), '[core]\n\tpager = echo worktree\n');
    const afterWorktree = gitDigest(repo);
    expect(afterWorktree.digest, 'config.worktree').not.toBe(base.digest);

    appendFileSync(join(repo, '.git', 'extra.cfg'), '[core]\n\tfsmonitor = echo extra\n');
    appendFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = extra.cfg\n');
    const afterInclude = gitDigest(repo);
    expect(afterInclude.digest, 'include.path entry').not.toBe(afterWorktree.digest);

    appendFileSync(join(repo, '.git', 'extra.cfg'), '\tsshcommand = echo extra\n');
    expect(gitDigest(repo).digest, 'a change of the included file').not.toBe(afterInclude.digest);
  });

  it('an include path in quotes or followed by a comment is read as git reads it', () => {
    appendFileSync(join(repo, '.git', 'quoted.cfg'), '[core]\n\tpager = echo quoted\n');
    appendFileSync(join(repo, '.git', 'comment.cfg'), '[core]\n\tpager = echo comment\n');
    appendFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = "quoted.cfg" # a comment\n[include]\n\tpath = comment.cfg ; a comment\n');
    const before = gitDigest(repo);
    appendFileSync(join(repo, '.git', 'quoted.cfg'), '\tsshcommand = echo quoted\n');
    expect(gitDigest(repo).digest, 'a change of the quoted include path').not.toBe(before.digest);
    const afterQuoted = gitDigest(repo);
    appendFileSync(join(repo, '.git', 'comment.cfg'), '\tsshcommand = echo comment\n');
    expect(gitDigest(repo).digest, 'a change of the include path followed by a comment').not.toBe(afterQuoted.digest);
  });
});
