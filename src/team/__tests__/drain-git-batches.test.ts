import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs, { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, type PathLike, type StatSyncOptions } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMergeFixture } from './helpers/merge-fixture.js';
import type { OrchestratorConfig } from '../merge-orchestrator.js';
import { createDrainGit, DrainTimeout, recoverDrainReservation } from '../drain-git.js';
import { captureBatchIntents, captureBatches, releaseRefPins } from '../drain-batch.js';
import { captureActiveGitLocks } from '../drain-platform.js';

describe('Team drain Git batch recovery', () => {
  const { setup, cleanup, git, installGitHook } = createMergeFixture();
  let config: OrchestratorConfig;

  beforeEach(async () => {
    ({ config } = await setup());
  });
  afterEach(cleanup);

  it.skipIf(process.platform === 'win32')('creates the automatic Trace2 log owner-only', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'trace-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const traceRoot = mkdtempSync(join(tmpdir(), 'omc-drain-trace-test-'));
    vi.stubEnv('TMPDIR', traceRoot);
    const runner = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      const traceDir = readdirSync(traceRoot).find(name => name.startsWith('omc-drain-trace2-'))!;
      expect(traceDir).toBeTruthy();
      expect(statSync(join(traceRoot, traceDir)).mode & 0o777).toBe(0o700);
      expect(statSync(join(traceRoot, traceDir, 'trace2.log')).mode & 0o777).toBe(0o600);
    } finally {
      await runner.dispose();
      vi.unstubAllEnvs();
      rmSync(traceRoot, { recursive: true, force: true });
    }
  }, 15000);

  it('drains when the automatic Trace2 directory cannot be created', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'no-trace-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, join(repoRoot, 'missing-tmp'));
    try {
      const runner = createDrainGit(Date.now() + 5000, merger, `refs/heads/${leaderBranch}`);
      try {
        await runner.git(merger, 'read-tree', 'HEAD');
      } finally {
        await runner.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 15000);

  it('ignores open evidence left by an acknowledged batch transaction', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-drain-open-'));
    try {
      const dir = join(root, 'gitdir');
      const common = join(dir, 'common');
      const scratch = join(dir, 'omc-drain-PROBE');
      mkdirSync(join(common, 'refs/heads'), { recursive: true });
      mkdirSync(join(scratch, 'open/refs/heads'), { recursive: true });
      writeFileSync(join(dir, 'commondir'), 'common');
      const sha = git(config.repoRoot, 'rev-parse', 'HEAD');
      const lock = join(common, 'refs/heads/seq.lock');
      writeFileSync(lock, sha);
      const old = join(root, 'old.lock');
      writeFileSync(old, '');
      const leftover = join(scratch, 'open/refs/heads/seq.lock');
      linkSync(old, leftover);
      unlinkSync(old);
      writeFileSync(join(scratch, 'transaction-1.writer'), '');
      writeFileSync(join(scratch, 'transaction-1.pending'), `${'0'.repeat(40)} ${sha} refs/heads/seq\n`);
      const budget = { pins: 0, exhausted: false };

      captureBatches(scratch, 'refs/heads/leader', Date.now() + 5000, budget);

      expect(existsSync(join(scratch, 'transaction-1.pinned'))).toBe(true);
      expect(existsSync(join(scratch, 'transaction-1.cancel'))).toBe(false);
      expect(existsSync(leftover)).toBe(true);
      expect(statSync(join(scratch, 'refs/heads/seq.lock'), { bigint: true }).ino)
        .toBe(statSync(lock, { bigint: true }).ino);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the first cancellation time when a recovery retry runs out of budget', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-drain-cancel-'));
    try {
      const scratch = join(root, 'omc-drain-PROBE');
      const sha = git(config.repoRoot, 'rev-parse', 'HEAD');
      mkdirSync(join(root, 'refs/heads'), { recursive: true });
      mkdirSync(scratch);
      writeFileSync(join(root, 'commondir'), '.');
      const cancel = join(scratch, 'transaction-1.cancel');
      writeFileSync(join(scratch, 'transaction-1.writer'), '');
      writeFileSync(join(scratch, 'transaction-1.pending'), `${'0'.repeat(40)} ${sha} refs/heads/seq\n`);
      writeFileSync(cancel, '');
      const now = Date.now() / 1000;
      utimesSync(cancel, now - 60, now - 60);
      // The cancelled writer rolled back; another writer holds the ref now.
      const foreign = join(root, 'refs/heads/seq.lock');
      writeFileSync(foreign, sha);
      utimesSync(foreign, now - 30, now - 30);

      const expired = { pins: 0, exhausted: false };
      captureBatches(scratch, 'refs/heads/leader', Date.now(), expired, true);
      expect(expired.exhausted).toBe(true);
      captureBatches(scratch, 'refs/heads/leader', Date.now() + 5000, { pins: 0, exhausted: false }, true);
      releaseRefPins(scratch, Date.now() + 5000);

      // Both markers are consumed only when the retry really finished the batch.
      expect(existsSync(join(scratch, 'transaction-1.pending'))).toBe(false);
      expect(existsSync(cancel)).toBe(false);
      expect(existsSync(foreign)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('releases scoped open evidence against its lock path', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-drain-open-release-'));
    try {
      const common = join(root, 'common');
      const scratch = join(root, 'omc-drain-PROBE');
      mkdirSync(join(common, 'refs/heads'), { recursive: true });
      mkdirSync(join(scratch, 'open/transaction-7/refs/heads'), { recursive: true });
      const lock = join(common, 'refs/heads/seq.lock');
      writeFileSync(lock, '');
      const pin = join(scratch, 'open/transaction-7/refs/heads/seq.lock');
      linkSync(lock, pin);

      releaseRefPins(scratch, Date.now() + 5000, common, 'open');

      expect(existsSync(lock)).toBe(false);
      expect(existsSync(pin)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('accepts consecutive update-ref --stdin batches over the same refs', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'sequential-batch-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const sha = git(merger, 'rev-parse', 'HEAD');
    const names = Array.from({ length: 3000 }, (_, index) => `refs/heads/seq/${index}`);
    const hook = installGitHook('post-index-change', [
      'for batch in "$0.batch-0" "$0.batch-1" "$0.batch-2" "$0.batch-3" "$0.batch-4"; do',
      '  git update-ref --stdin < "$batch" || exit 1',
      'done',
    ].join('\n'));
    for (let batch = 0; batch < 5; batch++) {
      writeFileSync(hook + `.batch-${batch}`, names.map(name =>
        `${batch === 0 ? 'create' : 'update'} ${name} ${sha}\n`).join(''));
    }
    const runner = createDrainGit(Date.now() + 30000, merger, leaderRef);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
    } finally {
      await runner.dispose();
    }
    expect(git(repoRoot, 'rev-parse', names[0])).toBe(sha);
    expect(git(repoRoot, 'rev-parse', names[names.length - 1])).toBe(sha);
  }, 90000);

  it.skipIf(process.platform !== 'linux')('defers reservation cleanup when proxy-style pins exceed the shutdown budget', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'uncounted-pins-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const template = join(repoRoot, 'pins-template');
    const many = join(template, 'refs/heads/many');
    mkdirSync(many, { recursive: true });
    for (let index = 0; index < 4100; index++) writeFileSync(join(many, `${index}.lock`), '');
    const ready = join(repoRoot, 'pins-ready');
    vi.stubEnv('PIN_TEMPLATE', template);
    vi.stubEnv('PIN_READY', ready);
    installGitHook('post-index-change', [
      'scratch="$OMC_DRAIN_RESERVATION"',
      '[ -n "$scratch" ] || exit 1',
      'cp -a "$PIN_TEMPLATE/." "$scratch/" || exit 1',
      'touch "$PIN_READY"',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2000, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(ready)).toBe(true);
    const indexLock = join(dir, 'index.lock');
    expect(existsSync(indexLock)).toBe(true);
    const reservation = join(dir, JSON.parse(readFileSync(indexLock, 'utf8')).name);
    expect(existsSync(join(reservation, 'deferred'))).toBe(true);
    expect(readdirSync(join(reservation, 'refs/heads/many')).filter(name => name.endsWith('.lock'))).toHaveLength(4100);
  }, 20000);

  it.skipIf(process.platform !== 'linux')('settles a pending batch handoff after timeout before releasing recovery', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'handoff-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const count = 4200;
    const locks = join(common, 'refs/heads/handoff');
    mkdirSync(locks, { recursive: true });
    const names = Array.from({ length: count }, (_, index) => `refs/heads/handoff/${index}`);
    for (const name of names) writeFileSync(join(common, name + '.lock'), '');
    const template = join(repoRoot, 'handoff-batch');
    writeFileSync(template, names.map(name => `${'0'.repeat(40)} ${sha} ${name}\n`).join(''));
    vi.stubEnv('HANDOFF_BATCH', template);
    installGitHook('post-index-change', [
      'trap "" TERM',
      'scratch="$OMC_DRAIN_RESERVATION"',
      '[ -n "$scratch" ] || exit 1',
      ': > "$scratch/transaction-$$.writer"',
      // Publish the complete file at once, as the real hook does: the 10 ms poll could read a partial copy.
      'cp "$HANDOFF_BATCH" "$scratch/handoff-batch" || exit 1',
      'ln "$scratch/handoff-batch" "$scratch/transaction-$$.pending" || exit 1',
      'sleep 60',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      await runner.dispose();
    }
    const indexLock = join(dir, 'index.lock');
    expect(existsSync(indexLock)).toBe(true);
    const reservation = join(dir, JSON.parse(readFileSync(indexLock, 'utf8')).name);
    expect(existsSync(join(reservation, 'deferred'))).toBe(true);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(count);

    recoverDrainReservation(dir, leaderRef);

    expect(existsSync(indexLock)).toBe(false);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(0);
    git(repoRoot, 'update-ref', 'refs/heads/handoff/0', sha);
    expect(git(repoRoot, 'rev-parse', 'refs/heads/handoff/0')).toBe(sha);
  }, 30000);

  it.skipIf(process.platform !== 'linux')('bounds pending handoff settlement and resumes from preserved metadata', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'bounded-handoff-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const count = 20000;
    const locks = join(common, 'refs/heads/bounded');
    mkdirSync(locks, { recursive: true });
    const names = Array.from({ length: count }, (_, index) => `refs/heads/bounded/${index}`);
    for (const name of names) writeFileSync(join(common, name + '.lock'), '');
    const template = join(repoRoot, 'bounded-batch');
    writeFileSync(template, names.map(name => `${'0'.repeat(40)} ${sha} ${name}\n`).join(''));
    vi.stubEnv('BOUNDED_BATCH', template);
    installGitHook('post-index-change', [
      "trap 'scratch=\"$OMC_DRAIN_RESERVATION\"; if [ -n \"$scratch\" ]; then : > \"$scratch/transaction-$$.writer\"; cp \"$BOUNDED_BATCH\" \"$scratch/transaction-$$.pending\"; fi; trap \"\" TERM; sleep 60' TERM",
      'sleep 60 & wait',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1200, merger, leaderRef);
    let elapsed = 0;
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
    } finally {
      const started = Date.now();
      await runner.dispose();
      elapsed = Date.now() - started;
    }
    const indexLock = join(dir, 'index.lock');
    expect(existsSync(indexLock)).toBe(true);
    const reservation = join(dir, JSON.parse(readFileSync(indexLock, 'utf8')).name);
    expect(existsSync(join(reservation, 'deferred'))).toBe(true);
    // Settlement stops at its cleanup budget and keeps the handoff resumable.
    expect(readdirSync(reservation).some(name => /^transaction-\d+\.pending$/.test(name))).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(count);

    recoverDrainReservation(dir, leaderRef);

    expect(existsSync(indexLock)).toBe(false);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(0);
    git(repoRoot, 'update-ref', 'refs/heads/bounded/0', sha);
    expect(git(repoRoot, 'rev-parse', 'refs/heads/bounded/0')).toBe(sha);
  }, 60000);

  it.skipIf(process.platform !== 'linux')('pins locks acquired before a batch reaches reference-transaction prepared', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'prelock-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const count = 5000;
    const names = Array.from({ length: count }, (_, index) => `refs/heads/prelock/${String(index).padStart(5, '0')}`);
    const locks = join(common, 'refs/heads/prelock');
    mkdirSync(locks, { recursive: true });
    const template = join(repoRoot, 'prelock-batch');
    writeFileSync(template, names.map(name => `create ${name} ${sha}\n`).join(''));
    vi.stubEnv('PRELOCK_BATCH', template);
    vi.stubEnv('PRELOCK_LOCK', join(locks, '00000.lock'));
    const hook = installGitHook('post-index-change', [
      'trap "" TERM',
      'git update-ref --stdin < "$PRELOCK_BATCH" >/dev/null 2>&1 &',
      'while [ ! -e "$PRELOCK_LOCK" ]; do :; done',
      'touch "$0.ready"',
      'kill -STOP 0',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(hook + '.ready')).toBe(true);
      expect(readdirSync(locks).some(name => name.endsWith('.lock'))).toBe(true);
      expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/prelock')).toBe('');
    } finally {
      await runner.dispose();
    }
    const indexLock = join(dir, 'index.lock');
    if (existsSync(indexLock)) recoverDrainReservation(dir, leaderRef);
    expect(existsSync(indexLock)).toBe(false);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(0);
    expect(git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/prelock')).toBe('');
    git(repoRoot, 'update-ref', names[0], sha);
    expect(git(repoRoot, 'rev-parse', names[0])).toBe(sha);
  }, 30000);

  it.skipIf(process.platform !== 'linux')('retains reservation ownership while a detached marked writer is alive', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'detached-recovery-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const ref = 'refs/heads/detached-recovery';
    const lock = join(common, ref + '.lock');
    const hook = installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'cat >/dev/null',
      'touch "$0.ready"',
      'sleep 60',
    ].join('\n'));
    const name = 'omc-drain-ABC123';
    const scratch = join(dir, name);
    const indexLock = join(dir, 'index.lock');
    const pin = join(scratch, 'refs/heads/detached-recovery.lock');
    const ownerPid = spawnSync('git', ['--version']).pid!;
    mkdirSync(join(scratch, 'refs/heads'), { recursive: true });
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: ownerPid, name }));
    linkSync(join(scratch, 'owner'), indexLock);
    writeFileSync(join(scratch, 'git-pid'), String(ownerPid));
    const detached = spawn('git', ['update-ref', ref, 'HEAD'], {
      cwd: repoRoot, detached: true, stdio: 'ignore',
      env: { ...process.env, OMC_DRAIN_RESERVATION: scratch },
    });
    const closed = new Promise<void>(resolve => detached.once('close', () => resolve()));
    const killGroup = () => {
      if (!detached.pid) return;
      try { process.kill(-detached.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    try {
      await vi.waitFor(() => {
        expect(existsSync(hook + '.ready')).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      linkSync(lock, pin);

      recoverDrainReservation(dir, leaderRef);

      expect(existsSync(indexLock)).toBe(true);
      expect(existsSync(scratch)).toBe(true);
      expect(existsSync(lock)).toBe(true);
      expect(existsSync(pin)).toBe(true);

      killGroup();
      await closed;
      await vi.waitFor(() => {
        recoverDrainReservation(dir, leaderRef);
        expect(existsSync(indexLock)).toBe(false);
      }, { timeout: 3000, interval: 25 });
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(lock)).toBe(false);
    } finally {
      killGroup();
      installGitHook('reference-transaction', 'cat >/dev/null');
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('cleans a pending handoff during normal reservation disposal', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'small-handoff-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const lock = join(common, 'refs/heads/small.lock');
    writeFileSync(lock, '');
    const runner = createDrainGit(Date.now() + 10000, merger, leaderRef);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      // Published after the command, so its 10 ms poll cannot acknowledge the batch and leave the lock to a live writer.
      const dir = git(merger, 'rev-parse', '--absolute-git-dir');
      const reservation = join(dir, JSON.parse(readFileSync(join(dir, 'index.lock'), 'utf8')).name);
      writeFileSync(join(reservation, 'transaction-1.writer'), '');
      writeFileSync(join(reservation, 'transaction-1.pending'), `${'0'.repeat(40)} ${sha} refs/heads/small\n`);
    } finally {
      await runner.dispose();
    }
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(join(git(merger, 'rev-parse', '--absolute-git-dir'), 'index.lock'))).toBe(false);
  }, 15000);

  it.skipIf(process.platform !== 'linux')('preserves a foreign lock after a failed update-ref leaves an intent', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'foreign-intent-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const foreignHooks = join(repoRoot, 'foreign-hooks');
    const ready = join(repoRoot, 'foreign.ready');
    const go = join(repoRoot, 'foreign.go');
    const batch = join(repoRoot, 'race-batch');
    const prelocks = join(common, 'refs/heads/prelock');
    const firstLock = join(prelocks, '00000.lock');
    mkdirSync(foreignHooks, { recursive: true });
    mkdirSync(prelocks, { recursive: true });
    writeFileSync(join(foreignHooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'cat >/dev/null',
      'touch "$FOREIGN_READY"',
      'sleep 60',
    ].join('\n') + '\n', { mode: 0o755 });
    const names = Array.from({ length: 5000 }, (_, index) => `refs/heads/prelock/${String(index).padStart(5, '0')}`);
    writeFileSync(batch, names.map(name => `create ${name} ${sha}\n`).join('') + `create refs/heads/race ${sha}\n`);
    const lock = join(common, 'refs/heads/race.lock');
    vi.stubEnv('RACE_BATCH', batch);
    vi.stubEnv('RACE_FIRST_LOCK', firstLock);
    vi.stubEnv('FOREIGN_GO', go);
    vi.stubEnv('FOREIGN_READY', ready);
    installGitHook('post-index-change', [
      'git update-ref --stdin < "$RACE_BATCH" >/dev/null 2>&1 &',
      'our=$!',
      'while [ ! -e "$RACE_FIRST_LOCK" ]; do :; done',
      'touch "$FOREIGN_GO"',
      'while [ ! -e "$FOREIGN_READY" ]; do :; done',
      'wait "$our" || :',
    ].join('\n'));
    const foreign = spawn('sh', [
      '-c',
      'while [ ! -e "$FOREIGN_GO" ]; do sleep 0.01; done; exec "$REAL_GIT" -c core.hooksPath="$FOREIGN_HOOKS" update-ref refs/heads/race "$FOREIGN_SHA"',
    ], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        REAL_GIT: realGit,
        FOREIGN_HOOKS: foreignHooks,
        FOREIGN_GO: go,
        FOREIGN_READY: ready,
        FOREIGN_SHA: sha,
      },
    });
    const closed = new Promise<void>(resolve => foreign.once('close', () => resolve()));
    const killForeign = () => {
      if (!foreign.pid) return;
      try { process.kill(-foreign.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const runner = createDrainGit(Date.now() + 10000, merger, leaderRef);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      expect(existsSync(lock)).toBe(true);
      const inode = statSync(lock, { bigint: true }).ino;
      const indexLock = join(dir, 'index.lock');
      expect(existsSync(indexLock)).toBe(true);
      const reservation = join(dir, JSON.parse(readFileSync(indexLock, 'utf8')).name);
      expect(readdirSync(reservation).some(name => /^transaction-\d+\.input$/.test(name))).toBe(false);

      await runner.dispose();

      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(inode);
    } finally {
      await runner.dispose().catch(() => undefined);
      killForeign();
      await closed;
    }
  }, 20000);

  it.skipIf(process.platform !== 'linux')('preserves a foreign lock when recovering a stale intent', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'stale-intent-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const foreignHooks = join(repoRoot, 'foreign-hooks');
    const ready = join(repoRoot, 'foreign.ready');
    mkdirSync(foreignHooks, { recursive: true });
    writeFileSync(join(foreignHooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'cat >/dev/null',
      'touch "$FOREIGN_READY"',
      'sleep 60',
    ].join('\n') + '\n', { mode: 0o755 });
    const name = 'omc-drain-ABC124';
    const scratch = join(dir, name);
    const indexLock = join(dir, 'index.lock');
    const ownerPid = spawnSync('git', ['--version']).pid!;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: ownerPid, name }));
    linkSync(join(scratch, 'owner'), indexLock);
    writeFileSync(join(scratch, 'git-pid'), String(ownerPid));
    writeFileSync(join(scratch, 'transaction-999999.input.prefix'), '');
    writeFileSync(join(scratch, 'transaction-999999.input.start'), String((BigInt(Date.now()) - 60000n) * 1000000n));
    writeFileSync(join(scratch, 'transaction-999999.input'), `create refs/heads/stale-race ${sha}\n`);
    const lock = join(common, 'refs/heads/stale-race.lock');
    const foreign = spawn(realGit, [
      '-c', `core.hooksPath=${foreignHooks}`,
      'update-ref', 'refs/heads/stale-race', sha,
    ], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FOREIGN_READY: ready },
    });
    const closed = new Promise<void>(resolve => foreign.once('close', () => resolve()));
    const killForeign = () => {
      if (!foreign.pid) return;
      try { process.kill(-foreign.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    try {
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = statSync(lock, { bigint: true }).ino;

      recoverDrainReservation(dir, leaderRef);

      expect(existsSync(join(dir, 'index.lock'))).toBe(false);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(inode);
    } finally {
      killForeign();
      await closed;
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('captures NUL batch locks acquired before reference preparation', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'nul-batch-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const names = Array.from({ length: 5000 }, (_, index) => `refs/heads/nul-prelock/${String(index).padStart(5, '0')}`);
    const locks = join(common, 'refs/heads/nul-prelock');
    const batch = join(repoRoot, 'nul-batch');
    writeFileSync(batch, names.map(name => `create ${name}\0${sha}\0`).join(''));
    vi.stubEnv('NUL_BATCH', batch);
    vi.stubEnv('NUL_LOCK', join(common, names[0] + '.lock'));
    const hook = installGitHook('post-index-change', [
      'trap "" TERM',
      'git update-ref --stdin -z < "$NUL_BATCH" >/dev/null 2>&1 &',
      'while [ ! -e "$NUL_LOCK" ]; do :; done',
      'touch "$0.ready"',
      'kill -STOP 0',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 1500, merger, leaderRef);
    try {
      await expect(runner.git(merger, 'read-tree', 'HEAD')).rejects.toBeInstanceOf(DrainTimeout);
      expect(existsSync(hook + '.ready')).toBe(true);
      expect(existsSync(join(dir, 'index.lock'))).toBe(true);
    } finally {
      await runner.dispose();
    }
    const indexLock = join(dir, 'index.lock');
    if (existsSync(indexLock)) recoverDrainReservation(dir, leaderRef);
    expect(existsSync(indexLock)).toBe(false);
    expect(readdirSync(locks).filter(name => name.endsWith('.lock'))).toHaveLength(0);
    git(repoRoot, 'update-ref', names[0], sha);
    expect(git(repoRoot, 'rev-parse', names[0])).toBe(sha);
  }, 30000);

  it.skipIf(process.platform !== 'linux')('captures NUL and delete batch intents only with ownership evidence', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'intent-format-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const scratch = join(dir, 'omc-drain-PROBE');
    mkdirSync(scratch);
    const refs = join(common, 'refs/heads');
    mkdirSync(refs, { recursive: true });
    const locks: Array<[string, string]> = [
      ['nul-update', sha], ['nul-create', sha], ['nul-delete', ''],
      ['text-delete', ''], ['foreign-same-oid', sha],
    ];
    for (const [name, content] of locks) writeFileSync(join(refs, name + '.lock'), content);
    const packedLock = join(common, 'packed-refs.lock');
    writeFileSync(packedLock, '');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const writeIntent = (id: number, content: string, format: string) => {
      const intent = join(scratch, `transaction-${id}.input`);
      writeFileSync(intent, content);
      writeFileSync(intent + '.prefix', '');
      writeFileSync(intent + '.format', format);
      writeFileSync(intent + '.start', '0');
      writeFileSync(intent + '.owner', `${process.pid} ${start}`);
    };
    writeIntent(1, `update refs/heads/nul-update\0${sha}\0\0create refs/heads/nul-create\0${sha}\0delete refs/heads/nul-delete\0\0`, 'nul');
    writeIntent(2, `update refs/heads/foreign-same-oid ${sha}\ndelete refs/heads/text-delete\n`, 'text');
    // Writable descriptors held by the writer prove acquisition for updates,
    // creates, empty deletion locks and the packed store lock.
    const owned = [
      openSync(join(refs, 'nul-update.lock'), 'r+'),
      openSync(join(refs, 'nul-create.lock'), 'r+'),
      openSync(join(refs, 'nul-delete.lock'), 'r+'),
      openSync(packedLock, 'r+'),
    ];
    try {
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, true);

      for (const name of ['nul-update', 'nul-create', 'nul-delete']) {
        const lock = join(refs, name + '.lock');
        const pin = join(scratch, 'refs/heads', name + '.lock');
        expect(existsSync(pin), name).toBe(true);
        expect(statSync(pin).ino).toBe(statSync(lock).ino);
      }
      for (const name of ['text-delete', 'foreign-same-oid']) {
        expect(existsSync(join(scratch, 'refs/heads', name + '.lock')), name).toBe(false);
      }
      expect(existsSync(join(scratch, 'packed-refs.lock'))).toBe(true);
      expect(statSync(join(scratch, 'packed-refs.lock')).ino).toBe(statSync(packedLock).ino);
      expect(readdirSync(scratch).filter(name => /\.input(?:\.|$)/.test(name))).toEqual([]);
      expect(budget.pins).toBe(4);
    } finally {
      for (const descriptor of owned) closeSync(descriptor);
    }
  });

  it.skipIf(process.platform !== 'linux')('keeps a foreign packed-refs.lock during our delete batch', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'foreign-packed-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const scratch = join(dir, 'omc-drain-PROBE');
    mkdirSync(scratch);
    const ref = 'refs/heads/gone';
    git(repoRoot, 'update-ref', ref, 'HEAD');
    git(repoRoot, 'config', 'core.packedRefsTimeout', '4000');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, `delete ${ref}\n`);
    writeFileSync(intent + '.prefix', 'main/');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', String(BigInt(Date.now()) * 1000000n));
    await new Promise(resolve => setTimeout(resolve, 25));
    // Another process holds the empty packed store lock after our intent starts.
    const packedLock = join(common, 'packed-refs.lock');
    writeFileSync(packedLock, '', { flag: 'wx' });
    const foreignInode = statSync(packedLock, { bigint: true }).ino;
    const child = spawn(realGit, ['update-ref', '--stdin'], { cwd: repoRoot, stdio: ['pipe', 'ignore', 'ignore'] });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      writeFileSync(intent + '.owner', `${child.pid} ${start}`);
      child.stdin.end(`delete ${ref}\n`);
      const lock = join(common, ref + '.lock');
      await vi.waitFor(() => expect(existsSync(lock)).toBe(true), { timeout: 5000, interval: 10 });
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, false);

      expect(existsSync(join(scratch, 'packed-refs.lock'))).toBe(false);
      expect(existsSync(join(scratch, 'refs/heads/gone.lock'))).toBe(false);
      expect(budget.pins).toBe(0);
      expect(existsSync(packedLock)).toBe(true);
      expect(statSync(packedLock, { bigint: true }).ino).toBe(foreignInode);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('keeps an unproven HEAD.lock from a batch intent', () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'foreign-head-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const scratch = join(dir, 'omc-drain-PROBE');
    mkdirSync(scratch);
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    writeFileSync(join(common, leaderRef + '.lock'), `${sha}\n`);
    const headLock = join(dir, 'HEAD.lock');
    writeFileSync(headLock, 'foreign writer\n');
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, `update ${leaderRef} ${sha}\n`);
    writeFileSync(intent + '.prefix', '');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', '0');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(intent + '.owner', `${process.pid} ${start}`);

    const budget = { pins: 0, exhausted: false };
    captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, true);

    expect(existsSync(join(scratch, 'HEAD-pin'))).toBe(false);
    expect(readFileSync(headLock, 'utf8')).toBe('foreign writer\n');
  });

  it.skipIf(process.platform !== 'linux')('excludes aborted stdin transactions from batch ownership evidence', async () => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'aborted-intent-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(repoRoot, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const hooks = join(repoRoot, 'aborted-intent-hooks');
    const ready = join(repoRoot, 'aborted-intent.ready');
    const release = join(repoRoot, 'aborted-intent.release');
    const scriptPath = join(repoRoot, 'aborted-intent.batch');
    const activeRef = 'refs/heads/active-transaction';
    const abortedRef = 'refs/heads/aborted-transaction';
    const script = [
      'start',
      `create ${abortedRef} ${sha}`,
      'prepare',
      'abort',
      'start',
      `create ${activeRef} ${sha}`,
      'prepare',
    ].join('\n') + '\n';
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      `grep -q " ${activeRef}$" || exit 0`,
      'cat >/dev/null',
      'touch "$ACTIVE_READY"',
      'while [ ! -e "$ACTIVE_RELEASE" ]; do sleep 0.01; done',
    ].join('\n') + '\n', { mode: 0o755 });
    writeFileSync(scriptPath, script);
    const scratch = join(dir, 'omc-drain-ABORT1');
    mkdirSync(scratch);
    const abortedLock = join(common, abortedRef + '.lock');
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    const inputFd = openSync(scriptPath, 'r');
    const child = spawn(realGit, ['-c', `core.hooksPath=${hooks}`, 'update-ref', '--stdin'], {
      cwd: repoRoot, detached: true, stdio: [inputFd, 'ignore', 'ignore'],
      env: { ...process.env, ACTIVE_READY: ready, ACTIVE_RELEASE: release },
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let foreignFd: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000, interval: 10 });
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      const capture = (target: string) => {
        const intent = join(target, 'transaction-1.input');
        writeFileSync(intent, script);
        writeFileSync(intent + '.prefix', '');
        writeFileSync(intent + '.format', 'text');
        writeFileSync(intent + '.start', '0');
        writeFileSync(intent + '.owner', `${child.pid} ${start}`);
        captureBatchIntents(target, `refs/heads/${leaderBranch}`, Date.now() + 5000, { pins: 0, exhausted: false }, false);
      };
      // The aborted transaction holds no lock, so the later one is prepared.
      const settled = join(dir, 'omc-drain-ABORT2');
      mkdirSync(settled);
      capture(settled);
      expect(existsSync(join(settled, activeRef + '.lock'))).toBe(true);
      expect(existsSync(join(settled, abortedRef + '.lock'))).toBe(false);

      // Once another writer takes that lock name, either transaction could be
      // the prepared one. Its lock must survive.
      writeFileSync(abortedLock, `${sha}\n`);
      foreignFd = openSync(abortedLock, 'r+');
      const foreignIno = statSync(abortedLock, { bigint: true }).ino;
      capture(scratch);
      expect(existsSync(join(scratch, abortedRef + '.lock'))).toBe(false);
      expect(statSync(abortedLock, { bigint: true }).ino).toBe(foreignIno);
      releaseRefPins(scratch, Date.now() + 5000);
      expect(existsSync(abortedLock)).toBe(true);
      expect(statSync(abortedLock, { bigint: true }).ino).toBe(foreignIno);
    } finally {
      writeFileSync(release, '');
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }
      await closed;
      closeSync(inputFd);
      if (foreignFd !== undefined) closeSync(foreignFd);
    }
  });

  it.skipIf(process.platform !== 'linux').each([true, false])('claims no lock of a transaction Git has not read yet (foreign lock: %s)', async foreignLock => {
    const { repoRoot, leaderBranch } = config;
    const merger = join(repoRoot, '..', 'unread-intent-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(repoRoot, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const hooks = join(repoRoot, 'unread-intent-hooks');
    const ready = join(repoRoot, 'unread-intent.ready');
    const scriptPath = join(repoRoot, 'unread-intent.batch');
    const preparedRef = 'refs/heads/prepared-transaction';
    const unreadRef = 'refs/heads/unread-transaction';
    const script = ['start', `create ${preparedRef} ${sha}`, 'prepare', 'commit',
      'start', `create ${unreadRef} ${sha}`, 'prepare'].join('\n') + '\n';
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'reference-transaction'),
      '#!/bin/sh\n[ "$1" = prepared ] || exit 0\ncat >/dev/null\ntouch "$ACTIVE_READY"\nsleep 60\n', { mode: 0o755 });
    writeFileSync(scriptPath, script);
    const scratch = join(dir, 'omc-drain-UNREAD');
    mkdirSync(scratch);
    const inputFd = openSync(scriptPath, 'r');
    const child = spawn(realGit, ['-c', `core.hooksPath=${hooks}`, 'update-ref', '--stdin'], {
      cwd: repoRoot, detached: true, stdio: [inputFd, 'ignore', 'ignore'], env: { ...process.env, ACTIVE_READY: ready },
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000, interval: 10 });
      const unreadLock = join(common, unreadRef + '.lock');
      if (foreignLock) writeFileSync(unreadLock, `${sha}\n`);
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      const intent = join(scratch, 'transaction-1.input');
      writeFileSync(intent, script);
      writeFileSync(intent + '.prefix', '');
      writeFileSync(intent + '.format', 'text');
      writeFileSync(intent + '.owner', `${child.pid} ${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`);
      const leaderRef = `refs/heads/${leaderBranch}`;
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, false);
      captureActiveGitLocks(scratch, leaderRef, Date.now() + 5000, budget, child.pid);

      expect(existsSync(join(scratch, unreadRef + '.lock'))).toBe(false);
      expect(existsSync(join(scratch, preparedRef + '.lock'))).toBe(!foreignLock);
      releaseRefPins(scratch, Date.now() + 5000);
      expect(existsSync(unreadLock)).toBe(foreignLock);
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already exited. */ }
      await closed;
      closeSync(inputFd);
    }
  });

  it.skipIf(process.platform !== 'linux')('preserves and resumes a recorded dead writer intent', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'dead-owner-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const scratch = join(dir, 'omc-drain-DEAD');
    mkdirSync(scratch);
    const ref = 'refs/heads/dead-owner';
    const lock = join(common, ref + '.lock');
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    writeFileSync(lock, sha);
    // Per-ref evidence saved while the writer still held the lock open.
    mkdirSync(join(scratch, 'open', 'refs/heads'), { recursive: true });
    linkSync(lock, join(scratch, 'open', ref + '.lock'));
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, `create ${ref} ${sha}\n`);
    writeFileSync(intent + '.prefix', '');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', '0');
    const deadPid = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(intent + '.owner', `${deadPid} 1`);

    const exhausted = { pins: 0, exhausted: false };
    captureBatchIntents(scratch, leaderRef, Date.now() - 1, exhausted, true);
    expect(exhausted.exhausted).toBe(true);
    expect(existsSync(intent)).toBe(true);
    expect(existsSync(intent + '.owner')).toBe(true);

    const budget = { pins: 0, exhausted: false };
    captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, true);
    expect(existsSync(intent)).toBe(false);
    expect(existsSync(intent + '.owner')).toBe(false);
    expect(budget.pins).toBe(1);
    expect(statSync(join(scratch, ref + '.lock'), { bigint: true }).ino).toBe(statSync(lock, { bigint: true }).ino);
  });

  it.skipIf(process.platform !== 'linux')('preserves a foreign same-OID lock while a batch intent is still reading input', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'intent-foreign-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const foreignHooks = join(repoRoot, 'foreign-hooks');
    const ready = join(repoRoot, 'foreign.ready');
    const release = join(repoRoot, 'foreign.release');
    const intentReady = join(repoRoot, 'intent.ready');
    const fifo = join(repoRoot, 'batch.fifo');
    mkdirSync(foreignHooks, { recursive: true });
    writeFileSync(join(foreignHooks, 'reference-transaction'), [
      '#!/bin/sh',
      '[ "$1" = prepared ] || exit 0',
      'cat >/dev/null',
      'touch "$FOREIGN_READY"',
      'while [ ! -e "$FOREIGN_RELEASE" ]; do sleep 0.01; done',
    ].join('\n') + '\n', { mode: 0o755 });
    vi.stubEnv('FOREIGN_READY', ready);
    vi.stubEnv('FOREIGN_RELEASE', release);
    vi.stubEnv('INTENT_READY', intentReady);
    vi.stubEnv('BATCH_FIFO', fifo);
    vi.stubEnv('BATCH_SHA', sha);
    installGitHook('post-index-change', [
      'trap "" TERM',
      'mkfifo "$BATCH_FIFO" || exit 1',
      '( exec 3>"$BATCH_FIFO"; printf "update refs/heads/foreign %s\\n" "$BATCH_SHA" >&3; sleep 60 ) &',
      'git update-ref --stdin < "$BATCH_FIFO" >/dev/null 2>&1 &',
      'scratch="$OMC_DRAIN_RESERVATION"',
      'while ! grep -q "refs/heads/foreign" "$scratch"/transaction-*.input 2>/dev/null; do sleep 0.01; done',
      'touch "$INTENT_READY"',
      'wait',
    ].join('\n'));
    const runner = createDrainGit(Date.now() + 2500, merger, leaderRef);
    let foreign: ReturnType<typeof spawn> | undefined;
    let closed = Promise.resolve();
    const killForeign = () => {
      if (!foreign?.pid) return;
      try { process.kill(-foreign.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    try {
      const drained = runner.git(merger, 'read-tree', 'HEAD');
      await vi.waitFor(() => expect(existsSync(intentReady)).toBe(true), { timeout: 5000, interval: 10 });
      foreign = spawn(realGit, ['-c', `core.hooksPath=${foreignHooks}`, 'update-ref', 'refs/heads/foreign', sha], {
        cwd: repoRoot, detached: true, stdio: 'ignore',
        env: { ...process.env, FOREIGN_READY: ready, FOREIGN_RELEASE: release },
      });
      closed = new Promise<void>(resolve => foreign!.once('close', () => resolve()));
      const lock = join(common, 'refs/heads/foreign.lock');
      await vi.waitFor(() => {
        expect(existsSync(ready)).toBe(true);
        expect(existsSync(lock)).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = statSync(lock, { bigint: true }).ino;

      await expect(drained).rejects.toBeInstanceOf(DrainTimeout);
      await runner.dispose();

      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(inode);

      writeFileSync(release, '');
      await closed;
      expect(git(repoRoot, 'rev-parse', 'refs/heads/foreign')).toBe(sha);
    } finally {
      try { writeFileSync(release, ''); } catch { /* fixture already removed */ }
      await runner.dispose().catch(() => undefined);
      killForeign();
    }
  }, 20000);

  it.skipIf(process.platform !== 'linux')('preserves a foreign same-OID lock while a batch waits for it', async () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'waiting-intent-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const scratch = join(dir, 'omc-drain-WAIT');
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    mkdirSync(scratch);
    const target = 'refs/heads/waiting-target';
    const lock = join(common, target + '.lock');
    writeFileSync(lock, `${sha}\n`, { flag: 'wx' });
    const batch = `create refs/heads/waiting-earlier ${sha}\nupdate ${target} ${sha}\n`;
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, batch);
    writeFileSync(intent + '.prefix', 'main/');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', String((BigInt(Date.now()) - 60000n) * 1000000n));
    const child = spawn(realGit, ['-c', 'core.filesRefLockTimeout=4000', 'update-ref', '--stdin'], {
      cwd: repoRoot, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try {
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      writeFileSync(intent + '.owner', `${child.pid} ${start}`);
      child.stdin.end(batch);
      await vi.waitFor(() => {
        expect(existsSync(join(common, 'refs/heads/waiting-earlier.lock'))).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const inode = statSync(lock, { bigint: true }).ino;
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, false);

      expect(existsSync(join(scratch, 'refs/heads/waiting-target.lock'))).toBe(false);
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(inode);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('drops a batch-intent pin when the lock is replaced after ownership proof', () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'intent-proof-race-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const scratch = join(dir, 'omc-drain-RACE1');
    mkdirSync(scratch);
    const ref = 'refs/heads/intent-proof-race';
    const lock = join(common, ref + '.lock');
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    writeFileSync(lock, `${sha}\n`);
    // Persisted evidence proves ownership of the current lock inode.
    mkdirSync(join(scratch, 'open', 'refs/heads'), { recursive: true });
    linkSync(lock, join(scratch, 'open', ref + '.lock'));
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, `update ${ref} ${sha}\n`);
    writeFileSync(intent + '.prefix', '');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', '0');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(intent + '.owner', `${process.pid} ${start}`);
    let replacementInode: bigint | undefined;
    let replaced = false;
    const originalLstat = fs.lstatSync;
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((path: PathLike, options?: StatSyncOptions) => {
      const result = originalLstat(path, options as never);
      if (!replaced && path === lock) {
        replaced = true;
        unlinkSync(lock);
        writeFileSync(lock, `${sha}\n`);
        replacementInode = statSync(lock, { bigint: true }).ino;
      }
      return result;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
    try {
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, false);

      expect(replaced).toBe(true);
      expect(replacementInode).toBeDefined();
      expect(existsSync(join(scratch, ref + '.lock'))).toBe(false);
      expect(budget.pins).toBe(0);
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(replacementInode);
      releaseRefPins(scratch, Date.now() + 5000);
      releaseRefPins(scratch, Date.now() + 5000, common, 'open');
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(replacementInode);
    } finally {
      lstat.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.skipIf(process.platform !== 'linux')('drops a batch-intent pin whose hardlink catches a replacement lock', () => {
    const { repoRoot, leaderBranch } = config;
    const leaderRef = `refs/heads/${leaderBranch}`;
    const merger = join(repoRoot, '..', 'intent-link-race-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    const scratch = join(dir, 'omc-drain-RACE2');
    mkdirSync(scratch);
    const ref = 'refs/heads/intent-link-race';
    const lock = join(common, ref + '.lock');
    mkdirSync(join(common, 'refs/heads'), { recursive: true });
    writeFileSync(lock, `${sha}\n`);
    // A writable descriptor proves ownership of the current lock inode.
    const owned = openSync(lock, 'r+');
    const intent = join(scratch, 'transaction-1.input');
    writeFileSync(intent, `update ${ref} ${sha}\n`);
    writeFileSync(intent + '.prefix', '');
    writeFileSync(intent + '.format', 'text');
    writeFileSync(intent + '.start', '0');
    const stat = readFileSync('/proc/self/stat', 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    writeFileSync(intent + '.owner', `${process.pid} ${start}`);
    let replacementInode: bigint | undefined;
    let replaced = false;
    const originalLink = fs.linkSync;
    const link = vi.spyOn(fs, 'linkSync').mockImplementation(((source: PathLike, target: PathLike) => {
      if (!replaced && source === lock) {
        replaced = true;
        unlinkSync(lock);
        writeFileSync(lock, `${sha}\n`);
        replacementInode = statSync(lock, { bigint: true }).ino;
      }
      return originalLink(source, target);
    }) as typeof fs.linkSync);
    syncBuiltinESMExports();
    try {
      const budget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, leaderRef, Date.now() + 5000, budget, false);

      expect(replaced).toBe(true);
      expect(replacementInode).toBeDefined();
      expect(existsSync(join(scratch, ref + '.lock'))).toBe(false);
      expect(budget.pins).toBe(0);
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(replacementInode);
      releaseRefPins(scratch, Date.now() + 5000);
      expect(existsSync(lock)).toBe(true);
      expect(statSync(lock, { bigint: true }).ino).toBe(replacementInode);
    } finally {
      link.mockRestore();
      syncBuiltinESMExports();
      closeSync(owned);
    }
  });

  it.skipIf(process.platform !== 'linux')('persists the leader ref so recovery releases the original leader pin', async () => {
    const { repoRoot, leaderBranch } = config;
    const oldRef = `refs/heads/${leaderBranch}`;
    const newRef = 'refs/heads/recovered-leader';
    const merger = join(repoRoot, '..', 'leader-ref-merger');
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);
    const common = git(repoRoot, 'rev-parse', '--absolute-git-dir');
    const dir = git(merger, 'rev-parse', '--absolute-git-dir');
    const sha = git(merger, 'rev-parse', 'HEAD');
    git(repoRoot, 'branch', 'recovered-leader', sha);

    const runner = createDrainGit(Date.now() + 5000, merger, oldRef);
    try {
      await runner.git(merger, 'read-tree', 'HEAD');
      const created = join(dir, JSON.parse(readFileSync(join(dir, 'index.lock'), 'utf8')).name);
      expect(readFileSync(join(created, 'leader-ref'), 'utf8').trim()).toBe(oldRef);
    } finally {
      await runner.dispose();
    }

    const name = 'omc-drain-LDR123';
    const scratch = join(dir, name);
    const indexLock = join(dir, 'index.lock');
    const ownerPid = spawnSync('git', ['--version']).pid!;
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'leader-ref'), oldRef);
    writeFileSync(join(scratch, 'owner'), JSON.stringify({ host: hostname(), pid: ownerPid, name }));
    linkSync(join(scratch, 'owner'), indexLock);
    writeFileSync(join(scratch, 'git-pid'), String(ownerPid));
    const oldLock = join(common, oldRef + '.lock');
    writeFileSync(oldLock, sha);
    linkSync(oldLock, join(scratch, 'leader-pin'));

    recoverDrainReservation(dir, newRef);

    expect(existsSync(indexLock)).toBe(false);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(oldLock)).toBe(false);
    git(repoRoot, 'update-ref', oldRef, sha);
    expect(git(repoRoot, 'rev-parse', oldRef)).toBe(sha);
  }, 15000);

  it.skipIf(process.platform !== 'linux')('bounds large batch intent parsing by the capture deadline and resumes later', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-drain-large-intent-'));
    try {
      const dir = join(root, 'gitdir');
      const common = join(dir, 'common');
      const scratch = join(dir, 'omc-drain-LARGE');
      mkdirSync(common, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(dir, 'commondir'), 'common\n');
      const sha = git(config.repoRoot, 'rev-parse', 'HEAD');
      const old = '0'.repeat(40);
      const lines = Array.from({ length: 400000 }, (_, index) => `update refs/heads/large/${index % 50000} ${sha} ${old}`);
      const intent = join(scratch, 'transaction-1.input');
      writeFileSync(intent, lines.join('\n') + '\n');
      writeFileSync(intent + '.prefix', '');
      writeFileSync(intent + '.format', 'text');
      writeFileSync(intent + '.start', '0');
      const stat = readFileSync('/proc/self/stat', 'utf8');
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      writeFileSync(intent + '.owner', `${process.pid} ${start}`);

      const shortBudget = { pins: 0, exhausted: false };
      const started = Date.now();
      captureBatchIntents(scratch, 'refs/heads/leader', started + 150, shortBudget, true);
      const elapsed = Date.now() - started;

      expect(shortBudget.exhausted).toBe(true);
      expect(elapsed).toBeLessThan(400);
      expect(existsSync(intent)).toBe(true);
      expect(existsSync(intent + '.format')).toBe(true);
      expect(existsSync(intent + '.owner')).toBe(true);

      const fullBudget = { pins: 0, exhausted: false };
      captureBatchIntents(scratch, 'refs/heads/leader', Date.now() + 60000, fullBudget, true);
      expect(fullBudget.exhausted).toBe(false);
      expect(existsSync(intent)).toBe(false);
      expect(existsSync(intent + '.format')).toBe(false);
      expect(existsSync(intent + '.owner')).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
