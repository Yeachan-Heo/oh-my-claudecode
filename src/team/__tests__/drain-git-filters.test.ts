import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GitFixture } from './helpers/git-fixture.js';
import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout } from '../drain-git.js';

describe('Team drain Git filter configuration', () => {
  const { setup, cleanup, git, installGitHook } = createMergeFixture();
  let fixture: GitFixture;
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  async function prepareFilter(command: string) {
    const { repoRoot, leaderBranch } = config;
    const merger = fixture.workers[1].worktreePath;
    const sha = await fixture.commitFile('worker-1', 'z.bin', 'filtered\n');
    writeFileSync(join(merger, '.gitattributes'), 'z.bin filter=probe\n');
    git(repoRoot, 'config', 'filter.probe.smudge', command);
    git(repoRoot, 'config', 'filter.probe.required', 'true');
    return { merger, sha, leaderRef: `refs/heads/${leaderBranch}` };
  }

  it.skipIf(process.platform === 'win32').each(['git', 'absolute'])('preserves local validator config from a %s filter child', async mode => {
    const executable = mode === 'git' ? 'git' : `"${git(config.repoRoot, '-c', 'alias.locate=!command -v git', 'locate')}"`;
    const { merger, sha, leaderRef } = await prepareFilter(
      `${executable} -c validation.expected=yes update-ref refs/heads/filter-audit HEAD && cat`);
    const validator = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/filter-audit$" || exit 0',
      'git config --get validation.expected > "$0.value" || exit 1',
      '[ "$(cat "$0.value")" = yes ] || exit 1',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 5000, merger, leaderRef);
    try {
      await runner.git(merger, 'reset', '--hard', sha);
      expect(readFileSync(validator + '.value', 'utf8')).toBe('yes\n');
      expect(readFileSync(join(merger, 'z.bin'), 'utf8')).toBe('filtered\n');
      expect(git(merger, 'rev-parse', 'refs/heads/filter-audit')).toMatch(/^[a-f0-9]{40,64}$/);
    } finally {
      await runner.dispose();
    }
  });

  it.skipIf(process.platform !== 'linux')('pins prepared filter locks after a local hook-path override', async () => {
    const alternate = join(config.repoRoot, 'alternate-hooks');
    mkdirSync(alternate);
    vi.stubEnv('FILTER_HOOKS', alternate);
    const { merger, sha, leaderRef } = await prepareFilter(
      'git -c core.hooksPath="$FILTER_HOOKS" update-ref refs/heads/filter-audit HEAD && cat');
    const validator = join(alternate, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] && grep -q " refs/heads/filter-audit$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const common = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/filter-audit';
    const lock = join(common, ref + '.lock');
    const runner = createDrainGit(Date.now() + 3000, merger, leaderRef);
    try {
      const reset = runner.git(merger, 'reset', '--hard', sha);
      const resetOutcome = reset.then(() => undefined, (error: unknown) => error);
      await vi.waitFor(() => expect(existsSync(validator + '.ready')).toBe(true), { timeout: 2000 });
      await vi.waitFor(() => {
        const scratch = readdirSync(dir).find(name => name.startsWith('omc-drain-'));
        expect(scratch).toBeDefined();
        const pin = join(dir, scratch!, ref + '.lock');
        expect(existsSync(pin)).toBe(true);
        expect(statSync(pin).ino).toBe(statSync(lock).ino);
        expect(statSync(pin).dev).toBe(statSync(lock).dev);
      }, { timeout: 2000, interval: 10 });
      expect(await resetOutcome).toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(dir).filter(name => name.startsWith('omc-drain-'))).toEqual([]);
    expect(git(merger, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    git(merger, 'update-ref', ref, 'HEAD');
    expect(git(merger, 'rev-parse', ref)).toBe(git(merger, 'rev-parse', 'HEAD'));
  }, 10000);

  it.skipIf(process.platform !== 'linux')('pins prepared filter locks after an absolute local hook-path override', async () => {
    const alternate = join(config.repoRoot, 'alternate-hooks');
    mkdirSync(alternate);
    vi.stubEnv('FILTER_HOOKS', alternate);
    const absolute = git(config.repoRoot, '-c', 'alias.locate=!command -v git', 'locate');
    const { merger, sha, leaderRef } = await prepareFilter(
      `"${absolute}" -c core.hooksPath="$FILTER_HOOKS" update-ref refs/heads/filter-audit HEAD && cat`);
    const validator = join(alternate, 'reference-transaction');
    writeFileSync(validator, [
      '#!/bin/sh',
      '[ "$1" = prepared ] && grep -q " refs/heads/filter-audit$" || exit 0',
      'touch "$0.ready"',
      'kill -STOP "$PPID"',
      'sleep 60',
      '',
    ].join('\n'), { mode: 0o755 });
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const common = git(config.repoRoot, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/filter-audit';
    const lock = join(common, ref + '.lock');
    const runner = createDrainGit(Date.now() + 3000, merger, leaderRef);
    try {
      const reset = runner.git(merger, 'reset', '--hard', sha);
      const resetOutcome = reset.then(() => undefined, (error: unknown) => error);
      await vi.waitFor(() => expect(existsSync(validator + '.ready')).toBe(true), { timeout: 2000 });
      await vi.waitFor(() => {
        const scratch = readdirSync(dir).find(name => name.startsWith('omc-drain-'));
        expect(scratch).toBeDefined();
        const pin = join(dir, scratch!, ref + '.lock');
        expect(existsSync(pin)).toBe(true);
        expect(statSync(pin).ino).toBe(statSync(lock).ino);
        expect(statSync(pin).dev).toBe(statSync(lock).dev);
      }, { timeout: 2000, interval: 10 });
      expect(await resetOutcome).toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(dir).filter(name => name.startsWith('omc-drain-'))).toEqual([]);
    expect(git(merger, 'for-each-ref', '--format=%(refname)', ref)).toBe('');
    git(merger, 'update-ref', ref, 'HEAD');
    expect(git(merger, 'rev-parse', ref)).toBe(git(merger, 'rev-parse', 'HEAD'));
  }, 10000);
});
