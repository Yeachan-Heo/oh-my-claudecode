import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function countFetches(fetchLog: string): number {
  return existsSync(fetchLog)
    ? readFileSync(fetchLog, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
}

function installFetchCounter(repoRoot: string): { fetchLog: string; shimDir: string; realPath: string } {
  const realPath = process.env.PATH ?? '';
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
  const shimDir = join(repoRoot, '..', 'fetch-counter-shim');
  mkdirSync(shimDir);
  const fetchLog = join(repoRoot, '..', 'fetch.log');
  writeFileSync(join(shimDir, 'git'), [
    '#!/bin/sh',
    `if [ "$1" = "fetch" ]; then printf '%s\\n' "$*" >> ${JSON.stringify(fetchLog)}; fi`,
    `exec ${JSON.stringify(realGit)} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  vi.stubEnv('PATH', `${shimDir}:${realPath}`);
  return { fetchLog, shimDir, realPath };
}

describe('auto-merge fan-out fetch throttling', () => {
  const context = useMergeFixture({ workerCount: 4 });
  const { start, ancestryStatus, events } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it.skipIf(process.platform === 'win32')('skips fetches for dirty receivers on idle polls and rebases after they commit', async () => {
    const { repoRoot, leaderBranch } = config;
    const origin = join(repoRoot, '..', 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', origin], { cwd: repoRoot, stdio: 'pipe' });
    git(repoRoot, 'remote', 'add', 'origin', origin);
    git(repoRoot, 'push', '-q', 'origin', leaderBranch);
    const handle = await start();
    for (const worker of fixture.workers) await handle.registerWorker(worker.name);
    const workerShas = [];
    for (const worker of fixture.workers) {
      workerShas.push(await fixture.commitFile(worker.name, `${worker.name}.txt`, `${worker.name}\n`));
    }
    for (const worker of fixture.workers) {
      writeFileSync(join(worker.worktreePath, 'README.md'), 'dirty edit\n');
    }
    const { fetchLog, realPath } = installFetchCounter(repoRoot);
    try {
      await handle.pollOnce();
      for (const sha of workerShas) expect(ancestryStatus(sha)).toBe(0);
      rmSync(fetchLog, { force: true });

      for (let i = 0; i < 3; i += 1) await handle.pollOnce();
      expect(countFetches(fetchLog)).toBe(0);
      const persisted = JSON.parse(readFileSync(
        join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'auto-merge-state.json'),
        'utf8',
      )) as { pendingFanOut?: { workers?: Record<string, unknown> } };
      expect(Object.keys(persisted.pendingFanOut?.workers ?? {}).length).toBeGreaterThan(0);

      const receiver = fixture.workers[1];
      git(receiver.worktreePath, 'add', 'README.md');
      git(receiver.worktreePath, 'commit', '-m', 'receiver edit');
      await handle.pollOnce();
      expect(ancestryStatus(workerShas[0], receiver.branch)).toBe(0);
      expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
    } finally {
      vi.stubEnv('PATH', realPath);
    }
  });

  it.skipIf(process.platform === 'win32')('fetches at most once per poll when receivers keep failing to rebase', async () => {
    const { repoRoot } = config;
    const handle = await start();
    const hooks = join(repoRoot, 'fixture-hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'pre-rebase'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git(repoRoot, 'config', 'core.hooksPath', hooks);
    for (const worker of fixture.workers) await handle.registerWorker(worker.name);
    const workerShas = [];
    for (const worker of fixture.workers) {
      workerShas.push(await fixture.commitFile(worker.name, `${worker.name}.txt`, `${worker.name}\n`));
    }
    const { fetchLog, realPath } = installFetchCounter(repoRoot);
    try {
      await handle.pollOnce();
      for (const sha of workerShas) expect(ancestryStatus(sha)).toBe(0);
      rmSync(fetchLog, { force: true });

      await handle.pollOnce();
      expect(countFetches(fetchLog)).toBeLessThanOrEqual(1);
    } finally {
      vi.stubEnv('PATH', realPath);
    }
  });
});
