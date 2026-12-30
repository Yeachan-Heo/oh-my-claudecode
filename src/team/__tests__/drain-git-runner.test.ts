import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { startWindowsDrainGit } from '../windows-drain-git.js';
import { createDrainGit, DrainTimeout } from '../drain-git.js';

describe('Team drain Git runner', () => {
  const { setup, cleanup, git, installGitHook } = createMergeFixture();
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ config } = await setup());
  });
  afterEach(cleanup);

  it('includes only the tail of the Windows host diagnostic on startup failure', async () => {
    if (!process.env.SystemRoot) vi.stubEnv('SystemRoot', config.repoRoot);
    const launch = childProcess.spawn;
    const spy = vi.spyOn(childProcess, 'spawn').mockImplementationOnce(() =>
      launch(process.execPath, ['-e', 'process.stderr.write("prefix" + "x".repeat(8192) + "Cannot configure drain job")']));
    syncBuiltinESMExports();
    try {
      const host = startWindowsDrainGit(process.env);
      await expect(host.run(config.repoRoot, ['status'])).rejects.toThrow(/^Windows Git drain host exited: x+Cannot configure drain job$/);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.skipIf(process.platform === 'win32')('bounds a stalled Git version probe by the drain deadline', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'version-probe-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const shimDir = join(repoRoot, 'version-shims');
    mkdirSync(shimDir);
    const probeStarted = join(repoRoot, 'version-probe.started');
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      'for arg do',
      '  if [ "$arg" = "--version" ]; then',
      `    : > ${JSON.stringify(probeStarted)}`,
      '    sleep 3',
      '  fi',
      'done',
      `exec ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH}`);
    const runner = createDrainGit(Date.now() + 400, merger, `refs/heads/${leaderBranch}`);
    try {
      const started = Date.now();
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(probeStarted)).toBe(true);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await runner.dispose();
    }
  }, 10000);

  it.runIf(process.platform === 'win32')('releases redirected writer pins on normal Windows Job disposal', async () => {
    const { repoRoot, leaderBranch } = config;
    const ref = 'refs/heads/background';
    const merger = join(repoRoot, '..', 'background-merger');
    git(repoRoot, 'worktree', 'add', '--detach', merger, 'HEAD');
    const hook = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] && grep -q " refs/heads/background$" || exit 0',
      'touch "$0.ready"',
      'sleep 60',
    ].join('\n'));
    installGitHook('post-checkout', [
      `git update-ref ${ref} HEAD </dev/null >/dev/null 2>&1 &`,
      'writer=$!',
      'while ! test -f "$(dirname "$0")/reference-transaction.ready"; do kill -0 "$writer" || exit 1; sleep .05; done',
    ].join('\n'));
    const lock = join(git(repoRoot, 'rev-parse', '--absolute-git-dir'), ref + '.lock');
    const runner = createDrainGit(Date.now() + 20000, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'reset', '--hard', 'HEAD');
      await runner.git(merger, 'checkout', '--detach', 'HEAD');
      expect(existsSync(hook + '.ready')).toBe(true);
      expect(existsSync(lock)).toBe(true);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(lock)).toBe(false);
  }, 30000);

  it.skipIf(process.platform !== 'win32')('closes the Windows Job when the runtime exits during a blocked Git command', async () => {
    const runtime = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    const launch = childProcess.spawn;
    const spy = vi.spyOn(childProcess, 'spawn').mockImplementationOnce((command, args, options) => {
      const file = args.at(-1)!;
      const script = readFileSync(file, 'utf8');
      writeFileSync(file, script.replace(`::WatchRuntime(${process.pid})`, `::WatchRuntime(${runtime.pid})`));
      return launch(command, args, options);
    });
    syncBuiltinESMExports();
    const host = startWindowsDrainGit(process.env);
    try {
      const result = host.run(config.repoRoot, ['-c', 'alias.block=!touch waiting && sleep 30', 'block'])
        .catch(error => error);
      await vi.waitFor(() => expect(existsSync(join(config.repoRoot, 'waiting'))).toBe(true), { timeout: 10000 });
      runtime.kill();
      await expect(result).resolves.toMatchObject({ message: 'Windows Git drain host exited' });
    } finally {
      runtime.kill();
      await host.stop();
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  }, 15000);
});
