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
});
