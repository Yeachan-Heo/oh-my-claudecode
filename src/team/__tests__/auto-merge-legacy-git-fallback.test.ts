import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { leaderInboxPath } from '../leader-inbox.js';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function realCommand(name: string): string {
  return spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).stdout.trim();
}

function oldGitHookShim(shim: string, realGit: string, extraLines: string[] = []): void {
  writeFileSync(shim, [
    '#!/bin/sh',
    `real_git=${JSON.stringify(realGit)}`,
    ...extraLines,
    'for arg in "$@"; do',
    '  if [ "$arg" = "hook" ]; then',
    '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
    '    exit 1',
    '  fi',
    'done',
    'exec "$real_git" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
}

describe('auto-merge legacy Git fallback', () => {
  const context = useMergeFixture();
  const { start, ancestryStatus, installGitHook, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('forwards leader merge settings to a hook run by the legacy fallback', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'user.name', 'Leader Only User');
    git(repoRoot, 'config', '--file', policy, 'custom.leaderOnly', 'hidden');
    const seenName = join(repoRoot, '..', 'legacy-hook-name');
    const seenHidden = join(repoRoot, '..', 'legacy-hook-hidden');
    installGitHook('post-checkout', [
      `git config --get user.name > ${JSON.stringify(seenName)}`,
      `git config --get custom.leaderOnly > ${JSON.stringify(seenHidden)} || echo absent > ${JSON.stringify(seenHidden)}`,
    ].join('\n'));
    const shimDir = join(repoRoot, '..', 'legacy-config-env-git');
    mkdirSync(shimDir);
    oldGitHookShim(join(shimDir, 'git'), realCommand('git'));
    vi.stubEnv('PATH', `${shimDir}${delimiter}${process.env.PATH ?? ''}`);

    const handle = await start();
    await handle.registerWorker(worker.name);

    expect(readFileSync(seenName, 'utf8')).toBe('Leader Only User\n');
    expect(readFileSync(seenHidden, 'utf8')).toBe('absent\n');
  });

  it('runs the post-merge fallback on Git that echoes --path-format instead of supporting it', async () => {
    const { repoRoot } = config;
    git(repoRoot, 'checkout', '--detach');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
    const hook = installGitHook('post-merge', 'echo call >> "$0.calls"');
    const shimDir = join(repoRoot, '..', 'legacy-path-format-git');
    mkdirSync(shimDir);
    oldGitHookShim(join(shimDir, 'git'), realCommand('git'), [
      'has_format=0',
      'for arg in "$@"; do',
      '  if [ "$arg" = "--path-format=absolute" ]; then has_format=1; fi',
      'done',
      'if [ "$has_format" = 1 ]; then',
      '  prev=""',
      '  for arg in "$@"; do',
      '    if [ "$prev" = "--git-path" ]; then',
      '      echo "--path-format=absolute"',
      '      exec "$real_git" rev-parse --git-path "$arg"',
      '    fi',
      '    prev=$arg',
      '  done',
      'fi',
    ]);
    vi.stubEnv('PATH', `${shimDir}${delimiter}${process.env.PATH ?? ''}`);

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(hook + '.calls', 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it.each([true, false])('win32 branch with a git-only PATH: bundled shell present = %s', async (hasShell) => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      const { repoRoot } = config;
      git(repoRoot, 'checkout', '--detach');
      const handle = await start();
      await handle.registerWorker('worker-1');
      const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');
      const hook = installGitHook('post-merge', 'echo call >> "$0.calls"');

      const installRoot = join(repoRoot, '..', 'fake-git-install');
      const execPath = join(installRoot, 'mingw64', 'libexec', 'git-core');
      mkdirSync(execPath, { recursive: true });
      const shellMarker = join(repoRoot, '..', 'bundled-shell-used');
      const bundledShell = join(installRoot, 'usr', 'bin', 'sh.exe');
      mkdirSync(join(installRoot, 'usr', 'bin'), { recursive: true });
      if (hasShell) {
        writeFileSync(bundledShell, [
          '#!/bin/sh',
          `echo bundled >> ${JSON.stringify(shellMarker)}`,
          `exec ${JSON.stringify(realCommand('sh'))} "$@"`,
          '',
        ].join('\n'), { mode: 0o755 });
      }

      const onlyGitDir = join(repoRoot, '..', 'git-only-path');
      mkdirSync(onlyGitDir);
      writeFileSync(join(onlyGitDir, 'git'), [
        '#!/bin/sh',
        `real_git=${JSON.stringify(realCommand('git'))}`,
        `fake_exec_path=${JSON.stringify(execPath)}`,
        'for arg in "$@"; do',
        '  if [ "$arg" = "--exec-path" ]; then',
        '    echo "$fake_exec_path"',
        '    exit 0',
        '  fi',
        'done',
        'for arg in "$@"; do',
        '  if [ "$arg" = "hook" ]; then',
        '    echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
        '    exit 1',
        '  fi',
        'done',
        'exec "$real_git" "$@"',
        '',
      ].join('\n'), { mode: 0o755 });
      vi.stubEnv('PATH', onlyGitDir);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

      await handle.pollOnce();
      if (!hasShell) {
        expect(ancestryStatus(sha)).toBe(1);
        expect(existsSync(hook + '.calls')).toBe(false);
        const inbox = readFileSync(leaderInboxPath(config.teamName, config.cwd), 'utf8');
        expect(inbox).toContain('Could not run post-merge hook');
        return;
      }
      expect(ancestryStatus(sha)).toBe(0);
      expect(readFileSync(hook + '.calls', 'utf8').trim().split('\n')).toHaveLength(1);
      expect(readFileSync(shellMarker, 'utf8').trim()).toBe('bundled');
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});
