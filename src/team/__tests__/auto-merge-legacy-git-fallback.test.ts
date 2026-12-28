import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { leaderInboxPath } from '../leader-inbox.js';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function realCommand(name: string): string {
  return spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf-8' }).stdout.trim();
}

function hasSshKeygen(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /(?:^|\s)sign(?:\s|$)/.test(output) && /(?:^|\s)verify(?:\s|$)/.test(output);
}

const sshSigningAvailable = hasSshKeygen();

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
  const { start, ancestryStatus, events, installGitHook, leaderPolicy } = context;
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
  it.skipIf(!sshSigningAvailable).each([true, false])(
    'resolves Git\'s own POSIX shell for a leader-only defaultKeyCommand when PATH has no sh (GIT_SHELL_PATH available = %s)',
    async (reportsShell) => {
      const { repoRoot } = config;
      const worker = fixture.workers[0];
      const realGit = realCommand('git');
      const key = join(repoRoot, '.git', 'default-key-seed');
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
      const pub = readFileSync(key + '.pub', 'utf-8').trim();
      const marker = join(repoRoot, '..', 'default-key-ran');
      const argsFile = join(repoRoot, '..', 'default-key-args');
      writeFileSync(join(repoRoot, '.git', 'default-key'), [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
        `printf 'ran\\n' > ${JSON.stringify(marker)}`,
        `printf '%s\\n' ${JSON.stringify('key::' + pub)}`,
        '',
      ].join('\n'), { mode: 0o755 });
      const signer = join(repoRoot, '..', 'fake-ssh-signer');
      writeFileSync(signer, [
        '#!/bin/sh',
        'for last in "$@"; do :; done',
        `printf 'fake signature\\n' > "$last.sig"`,
        'exit 0',
        '',
      ].join('\n'), { mode: 0o755 });
      const pathDir = join(repoRoot, '..', 'git-only-path');
      mkdirSync(pathDir);
      writeFileSync(join(pathDir, 'git'), [
        '#!/bin/sh',
        ...(reportsShell ? [] : [
          'if [ "$#" -eq 2 ] && [ "$1" = "var" ] && [ "$2" = "GIT_SHELL_PATH" ]; then',
          '  echo "usage: git var (-l | <variable>)" >&2',
          '  exit 129',
          'fi',
        ]),
        `exec ${JSON.stringify(realGit)} "$@"`,
        '',
      ].join('\n'), { mode: 0o755 });
      const policy = leaderPolicy();
      git(repoRoot, 'config', '--file', policy, 'gpg.format', 'ssh');
      git(repoRoot, 'config', '--file', policy, 'commit.gpgSign', 'true');
      git(repoRoot, 'config', '--file', policy, 'gpg.ssh.defaultKeyCommand', '.git/default-key --flag "two words"');
      git(repoRoot, 'config', '--file', policy, 'gpg.ssh.program', signer);
      const handle = await start();
      vi.stubEnv('PATH', pathDir);
      await handle.registerWorker(worker.name);
      const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

      await handle.pollOnce();

      expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
      expect(ancestryStatus(sha)).toBe(0);
      expect(existsSync(marker) && readFileSync(marker, 'utf-8')).toBe('ran\n');
      expect(readFileSync(argsFile, 'utf-8')).toBe('--flag\ntwo words\n');
    },
  );

});
