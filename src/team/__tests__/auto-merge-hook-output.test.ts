import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

const MIB = 1024 * 1024;

describe('output of a post-merge hook with the leader branch checked out', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events, installGitHook } = context;
  let fixture: typeof context.fixture;

  beforeEach(() => {
    ({ fixture } = context);
  });

  it('keeps fan-out when the hook exceeds the output limit after the ref moved', async () => {
    const [worker, receiver] = fixture.workers;
    const handle = await start();
    await handle.registerWorker(worker.name);
    await handle.registerWorker(receiver.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker');
    installGitHook('post-merge', `head -c ${257 * MIB} /dev/zero || exit 1`);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(ancestryStatus(sha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded', worker: worker.name }));
    expect(await drain(handle)).toEqual({ unmerged: [] });
  }, 60_000);
});

describe('output of a post-merge hook that runs without a leader checkout', () => {
  const context = useMergeFixture();
  const { start, ancestryStatus, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  /** Puts a Git without the `hook` command first in PATH, as before Git 2.36. */
  function useGitWithoutHookCommand(): void {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(config.repoRoot, '..', 'git-without-hook');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = "hook" ]; then',
      '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
      '    exit 1',
      '  fi',
      'done',
      `exec ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);
  }

  it.each([
    ['lets a hook with much output finish', false, 8 * MIB, true],
    ['lets a hook with much output finish on a Git without the hook command', true, 8 * MIB, true],
    ['does not publish when the hook was stopped because of its output', false, 257 * MIB, false],
  ])('%s', async (_name, oldGit, bytes, published) => {
    git(config.repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', `head -c ${bytes} /dev/zero || exit 1; : > "$0.done"`);
    if (oldGit) useGitWithoutHookCommand();

    await handle.pollOnce();
    expect(existsSync(`${hook}.done`)).toBe(published);
    expect(ancestryStatus(sha)).toBe(published ? 0 : 1);
    expect(events().some(({ type }) => type === 'merge_succeeded')).toBe(published);
  }, 60_000);
});
