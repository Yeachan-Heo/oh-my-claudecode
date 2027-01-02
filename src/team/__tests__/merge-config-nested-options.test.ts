// A command of the merge can start Git with options of its own. Git appends those to the settings that it passes on, after the override of the wrapper.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostMergeSuppressedHookDir } from '../merge-config.js';

describe('a hook wrapper called by a nested Git command with its own options', () => {
  let repo: string;
  let hooksDir: string;
  const git = (env: NodeJS.ProcessEnv, ...args: string[]): string => execFileSync('git', args, {
    cwd: repo, env: { ...process.env, ...env }, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
  }).trim();

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'omc-nested-hook-'));
    git({}, 'init', '-q');
    git({}, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    hooksDir = createPostMergeSuppressedHookDir();
  });
  afterEach(() => {
    rmSync(hooksDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  const nested = '!git -c omctest.inner=two update-ref refs/omc-test/nested HEAD';
  const calls: Array<[string, () => [NodeJS.ProcessEnv, string[]]]> = [
    ['after the override', () => [{}, ['-c', 'omctest.outer=one', '-c', `core.hooksPath=${hooksDir}`, '-c', `alias.nested=${nested}`, 'nested']]],
    ['around the override', () => [{}, ['-c', `core.hooksPath=${hooksDir}`, '-c', 'omctest.outer=one', '-c', `alias.nested=${nested}`, 'nested']]],
    // Git before 2.31 quotes the whole setting.
    ['after the override of an older Git', () => [
      { GIT_CONFIG_PARAMETERS: `'omctest.outer=one' 'core.hooksPath=${hooksDir}' 'omctest.inner=two'` }, ['update-ref', 'refs/omc-test/nested', 'HEAD'],
    ]],
  ];

  it.each(calls)('works without a hook in the repository: options %s', (_name, call) => {
    const [env, args] = call();
    git(env, ...args);
    expect(git({}, 'rev-parse', 'refs/omc-test/nested')).toBe(git({}, 'rev-parse', 'HEAD'));
  });

  it.each(calls)('runs the hook of the repository with all other settings: options %s', (_name, call) => {
    const log = join(repo, 'hook.log');
    const hook = join(repo, '.git', 'hooks', 'reference-transaction');
    writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] || exit 0\necho "$(git config omctest.outer) $(git config omctest.inner) [$(git config core.hooksPath)]" >> '${log.replaceAll('\\', '/')}'\n`);
    chmodSync(hook, 0o755);
    const [env, args] = call();
    git(env, ...args);
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf-8').trim()).toBe('one two []');
  });
});
