import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function gitSupportsConfigHooks(cwd: string): boolean {
  const probe = 'omc-config-hook-probe';
  spawnSync('git', ['config', `hook.${probe}.command`, 'true'], { cwd });
  spawnSync('git', ['config', '--add', `hook.${probe}.event`, 'post-merge'], { cwd });
  const listed = spawnSync('git', ['hook', 'list', 'post-merge'], { cwd, encoding: 'utf-8' });
  spawnSync('git', ['config', '--remove-section', `hook.${probe}`], { cwd });
  return listed.status === 0 && listed.stdout.includes(probe);
}

function installConfigHooks(repoRoot: string, createLeader?: { path: string; branch: string }): string {
  const dir = join(repoRoot, '..', 'config-hooks');
  const log = join(repoRoot, '..', 'config-hooks.log');
  mkdirSync(dir, { recursive: true });
  const postOnce = [
    '#!/bin/sh',
    `echo post-once >> ${JSON.stringify(log)}`,
    ...(createLeader
      ? [
          `[ -d ${JSON.stringify(createLeader.path)} ] || git worktree add -q ${JSON.stringify(createLeader.path)} ${JSON.stringify(createLeader.branch)}`,
        ]
      : []),
    '',
  ].join('\n');
  writeFileSync(join(dir, 'post-once.sh'), postOnce, { mode: 0o755 });
  writeFileSync(join(dir, 'multi.sh'), [
    '#!/bin/sh',
    `if [ "$#" -eq 0 ]; then echo multi-pre >> ${JSON.stringify(log)}; else echo multi-post >> ${JSON.stringify(log)}; fi`,
    '',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(join(dir, 'off.sh'), [
    '#!/bin/sh',
    `echo off >> ${JSON.stringify(log)}`,
    '',
  ].join('\n'), { mode: 0o755 });

  git(repoRoot, 'config', 'hook.post-once.command', join(dir, 'post-once.sh'));
  git(repoRoot, 'config', '--add', 'hook.post-once.event', 'post-merge');
  git(repoRoot, 'config', 'hook.multi.command', join(dir, 'multi.sh'));
  git(repoRoot, 'config', '--add', 'hook.multi.event', 'post-merge');
  git(repoRoot, 'config', '--add', 'hook.multi.event', 'pre-merge-commit');
  git(repoRoot, 'config', 'hook.off.command', join(dir, 'off.sh'));
  git(repoRoot, 'config', '--add', 'hook.off.event', 'post-merge');
  git(repoRoot, 'config', 'hook.off.enabled', 'false');
  return log;
}

describe('auto-merge hook compatibility', () => {
  const context = useMergeFixture();
  const { start, drain, ancestryStatus, events } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('probes git hook support in the C locale when Git diagnostics are translated', async () => {
    const { repoRoot } = config;
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'localized-old-git');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "hook" ]; then',
      '    if [ "$LC_ALL" = "C" ]; then',
      '      echo "git: \'hook\' is not a git command. See \'git --help\'." >&2',
      '    else',
      '      echo "git: \'hook\' ist kein Git-Befehl. Siehe \'git --help\'." >&2',
      '    fi',
      '    exit 1',
      '  fi',
      'done',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);

    const handle = await start();
    await handle.registerWorker('worker-1');
    expect(handle.getState().workers).toEqual(['worker-1']);
  });

  it('ignores a missing post-checkout hook reported in a translated diagnostic', async () => {
    const { repoRoot } = config;
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'localized-missing-hook');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'case " $* " in',
      '  *" hook run post-checkout "*)',
      '    case "$*" in',
      '      *--ignore-missing*) exec "$real_git" "$@" ;;',
      '      *) echo "Fehler: Kein Hook namens post-checkout gefunden." >&2; exit 1 ;;',
      '    esac ;;',
      'esac',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);

    const handle = await start();
    await handle.registerWorker('worker-1');
    expect(handle.getState().workers).toEqual(['worker-1']);
  });

  it('runs config-defined post-merge hooks once per publication and keeps other events', async (test) => {
    if (!gitSupportsConfigHooks(config.repoRoot)) {
      test.skip('Git in PATH does not support config-defined hooks (hook.<name>.event)');
    }
    const { repoRoot } = config;
    const log = installConfigHooks(repoRoot);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(readFileSync(log, 'utf-8').trim().split('\n').sort()).toEqual([
      'multi-post',
      'multi-pre',
      'post-once',
    ]);
  });

  it('handles a config-defined hook whose name contains an equals sign', async (test) => {
    if (!gitSupportsConfigHooks(config.repoRoot)) {
      test.skip('Git in PATH does not support config-defined hooks (hook.<name>.event)');
    }
    const { repoRoot } = config;
    const dir = join(repoRoot, '..', 'equals-hooks');
    const log = join(repoRoot, '..', 'equals-hooks.log');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'equals.sh'), [
      '#!/bin/sh',
      `if [ "$#" -eq 0 ]; then echo equals-pre >> ${JSON.stringify(log)}; else echo equals-post >> ${JSON.stringify(log)}; fi`,
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'hook.a=b.command', join(dir, 'equals.sh'));
    git(repoRoot, 'config', '--add', 'hook.a=b.event', 'post-merge');
    git(repoRoot, 'config', '--add', 'hook.a=b.event', 'pre-merge-commit');
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(readFileSync(log, 'utf-8').trim().split('\n').sort()).toEqual(['equals-post', 'equals-pre']);
  });

  it('suppresses config post-merge hooks on the hook-created leader fast-forward', async (test) => {
    if (!gitSupportsConfigHooks(config.repoRoot)) {
      test.skip('Git in PATH does not support config-defined hooks (hook.<name>.event)');
    }
    const { repoRoot, leaderBranch } = config;
    git(repoRoot, 'checkout', '--detach');
    const leaderWt = join(repoRoot, '..', 'config-hook-leader');
    const log = installConfigHooks(repoRoot, { path: leaderWt, branch: leaderBranch });
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(git(leaderWt, 'rev-parse', 'HEAD')).toBe(fixture.getBranchSha(leaderBranch));
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(readFileSync(log, 'utf-8').trim().split('\n').sort()).toEqual([
      'multi-post',
      'multi-pre',
      'post-once',
    ]);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });

  it('keeps the native order of surviving config hooks across scopes and includes', async (test) => {
    if (!gitSupportsConfigHooks(config.repoRoot)) {
      test.skip('Git in PATH does not support config-defined hooks (hook.<name>.event)');
    }
    const { repoRoot } = config;
    const dir = join(repoRoot, '..', 'ordered-config-hooks');
    const log = join(repoRoot, '..', 'ordered-config-hooks.log');
    const marker = join(dir, 'setup-ran');
    const include = join(repoRoot, '..', 'ordered-hooks.gitconfig');
    const globalConfig = join(repoRoot, '..', 'global-hooks.gitconfig');
    mkdirSync(dir, { recursive: true });
    const script = (name: string, checkSetup = false) => {
      writeFileSync(join(dir, name), [
        '#!/bin/sh',
        'if [ "$#" -ne 0 ]; then exit 0; fi',
        ...(checkSetup
          ? [`[ -f ${JSON.stringify(marker)} ] || { echo validate-before-setup >&2; exit 1; }`]
          : []),
        `echo ${name} >> ${JSON.stringify(log)}`,
        ...(name === 'setup.sh' ? [`: > ${JSON.stringify(marker)}`] : []),
        '',
      ].join('\n'), { mode: 0o755 });
    };
    script('global.sh');
    script('setup.sh');
    script('validate.sh', true);
    script('trailing.sh');
    writeFileSync(globalConfig, [
      '[hook "global"]',
      `\tcommand = ${JSON.stringify(join(dir, 'global.sh'))}`,
      '\tevent = pre-merge-commit',
      '',
    ].join('\n'));
    writeFileSync(include, [
      '[hook "validate"]',
      `\tcommand = ${JSON.stringify(join(dir, 'validate.sh'))}`,
      '\tevent = pre-merge-commit',
      '',
    ].join('\n'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    git(repoRoot, 'config', 'hook.setup.command', join(dir, 'setup.sh'));
    git(repoRoot, 'config', '--add', 'hook.setup.event', 'pre-merge-commit');
    git(repoRoot, 'config', '--add', 'hook.setup.event', 'post-merge');
    git(repoRoot, 'config', 'include.path', include);
    git(repoRoot, 'config', 'hook.trailing.command', join(dir, 'trailing.sh'));
    git(repoRoot, 'config', '--add', 'hook.trailing.event', 'pre-merge-commit');
    const traditional = join(repoRoot, '.git', 'hooks', 'pre-merge-commit');
    mkdirSync(join(repoRoot, '.git', 'hooks'), { recursive: true });
    writeFileSync(traditional, [
      '#!/bin/sh',
      `echo traditional >> ${JSON.stringify(log)}`,
      '',
    ].join('\n'), { mode: 0o755 });
    const nativeOrder = git(repoRoot, 'hook', 'list', '--show-scope', 'pre-merge-commit')
      .split('\n')
      .map(line => line.includes('\t') ? line.split('\t')[1] : 'traditional')
      .map(name => name === 'global' ? 'global.sh' : name === 'validate' ? 'validate.sh'
        : name === 'trailing' ? 'trailing.sh' : name === 'setup' ? 'setup.sh' : name);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(readFileSync(log, 'utf-8').trim().split('\n')).toEqual(nativeOrder);
    expect(await drain(handle)).toEqual({ unmerged: [] });
  });
});
