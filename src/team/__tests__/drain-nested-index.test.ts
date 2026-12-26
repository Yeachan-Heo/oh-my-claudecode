import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { installDrainHooks } from '../drain-hook-proxy.js';

describe('Team drain nested index ownership capture', () => {
  const { setup, cleanup, git } = createMergeFixture();
  let fixture: Awaited<ReturnType<typeof setup>>['fixture'];
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ fixture, config } = await setup());
  });
  afterEach(cleanup);

  it('captures the default index from the commit marker when parent probing is unavailable', () => {
    const { repoRoot, leaderBranch } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const worker = fixture.workers[0];
    const dir = git(worker.worktreePath, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'omc-drain-probe');
    mkdirSync(scratch);
    const lock = join(dir, 'index.lock');
    writeFileSync(lock, '');
    installDrainHooks(common, join(common, 'hooks'), scratch, `refs/heads/${leaderBranch}`, join(common, `refs/heads/${leaderBranch}.lock`));
    const proxy = readdirSync(scratch).find(name => name.startsWith('hooks-'))!;
    const hook = join(scratch, proxy, 'reference-transaction');
    const env = { ...process.env, GIT_DIR: dir, GIT_TRACE2: '/dev/null', OMC_DRAIN_WRITER: 'commit' };

    execFileSync(hook, ['prepared'], { cwd: worker.worktreePath, env, input: '' });
    const pin = join(scratch, 'worktrees', basename(dir), 'nested-index.lock');
    expect(existsSync(pin)).toBe(false);

    execFileSync(hook, ['prepared'], {
      cwd: worker.worktreePath,
      env: { ...env, OMC_DRAIN_COMMIT_INDEX: 'shared', OMC_DRAIN_COMMIT_PID: '1', OMC_DRAIN_COMMIT_DIR: dir },
      input: '',
    });
    expect(existsSync(pin)).toBe(false);

    execFileSync(hook, ['prepared'], {
      cwd: worker.worktreePath,
      env: { ...env, OMC_DRAIN_COMMIT_INDEX: 'shared', OMC_DRAIN_COMMIT_PID: String(process.pid), OMC_DRAIN_COMMIT_DIR: dir },
      input: '',
    });
    expect(existsSync(pin)).toBe(true);
    unlinkSync(pin);

    execFileSync(hook, ['prepared'], {
      cwd: worker.worktreePath,
      env: { ...env, OMC_DRAIN_COMMIT_INDEX: 'shared', OMC_DRAIN_COMMIT_PID: String(process.pid), OMC_DRAIN_COMMIT_DIR: common },
      input: '',
    });
    expect(existsSync(pin)).toBe(false);
  });

  it('records the default-index mode in the Git shim for commit commands', () => {
    const { repoRoot, leaderBranch } = config;
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const scratch = join(common, 'omc-drain-probe');
    mkdirSync(scratch);
    const { bin } = installDrainHooks(common, join(common, 'hooks'), scratch, `refs/heads/${leaderBranch}`, join(common, `refs/heads/${leaderBranch}.lock`));
    const fakeDir = join(scratch, 'fake-git');
    mkdirSync(fakeDir);
    const log = join(scratch, 'fake-git.log');
    writeFileSync(join(fakeDir, 'git'), [
      '#!/bin/sh',
      'case " $* " in',
      `  *" rev-parse "*) printf '%s\\n' "$FAKE_COMMON"; exit 0 ;;`,
      'esac',
      'printf "MARKER=%s\\n" "${OMC_DRAIN_COMMIT_INDEX-unset}" > "$FAKE_LOG"',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const run = (args: string[]) => {
      writeFileSync(log, '');
      execFileSync(join(bin, 'git'), args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          PATH: `${fakeDir}:${process.env.PATH}`,
          FAKE_COMMON: common,
          FAKE_LOG: log,
        },
      });
      return readFileSync(log, 'utf8');
    };

    expect(run(['-C', repoRoot, 'commit', '--all', '-m', 'nested'])).toContain('MARKER=shared');
    expect(run(['-C', repoRoot, 'commit', '--only', '-m', 'nested'])).toContain('MARKER=only');
    expect(run(['-C', repoRoot, 'commit', '--only', '--pathspec-from-file=paths.txt', '-m', 'nested'])).toContain('MARKER=only');
    expect(run(['-C', repoRoot, 'commit', '--only', '--pathspec-from-file', 'paths.txt', '--pathspec-file-nul', '-m', 'nested'])).toContain('MARKER=only');
    expect(run(['-C', repoRoot, 'commit', '-m', 'nested'])).toContain('MARKER=unset');
  });
});
