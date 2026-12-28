import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

  it.skipIf(process.platform === 'win32')('skips fetches for staged edits on idle polls even when the worktree matches HEAD', async () => {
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
      const readme = join(worker.worktreePath, 'README.md');
      const original = readFileSync(readme, 'utf8');
      writeFileSync(readme, 'staged edit\n');
      git(worker.worktreePath, 'add', 'README.md');
      writeFileSync(readme, original);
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

      // Poll 2 is still inside the backoff window; poll 3 is the first poll where every receiver retries.
      await handle.pollOnce();
      await handle.pollOnce();
      expect(countFetches(fetchLog)).toBe(1);
    } finally {
      vi.stubEnv('PATH', realPath);
    }
  });
});

describe('auto-merge fan-out worktree condition check', () => {
  const context = useMergeFixture({ workerCount: 2 });
  const { start, ancestryStatus, events } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  async function startWithPendingReceiver() {
    const handle = await start();
    for (const worker of fixture.workers) await handle.registerWorker(worker.name);
    const [sender, receiver] = fixture.workers;
    await fixture.commitFile(receiver.name, 'receiver.txt', 'receiver work\n');
    const senderSha = await fixture.commitFile(sender.name, 'sender.txt', 'sender work\n');
    return { handle, sender, receiver, senderSha };
  }

  it.skipIf(process.platform === 'win32')('rebases a receiver whose tracked file was rewritten with identical content', async () => {
    const { handle, receiver, senderSha } = await startWithPendingReceiver();
    const readme = join(receiver.worktreePath, 'README.md');
    const original = readFileSync(readme, 'utf8');
    writeFileSync(readme, original);
    const future = new Date(Date.now() + 60_000);
    utimesSync(readme, future, future);

    await handle.pollOnce();

    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
  });

  it.skipIf(process.platform === 'win32')('rebases a receiver with rebase.autoStash and preserves its uncommitted edit', async () => {
    const { handle, receiver, senderSha } = await startWithPendingReceiver();
    git(receiver.worktreePath, 'config', 'rebase.autoStash', 'true');
    const readme = join(receiver.worktreePath, 'README.md');
    writeFileSync(readme, '# uncommitted edit\n');

    await handle.pollOnce();

    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
    expect(readFileSync(readme, 'utf8')).toBe('# uncommitted edit\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
  });

  it.skipIf(process.platform === 'win32')('ignores a changed submodule when deciding whether to rebase', async () => {
    const { repoRoot, leaderBranch } = config;
    const subRepo = join(repoRoot, '..', 'submodule-origin');
    mkdirSync(subRepo);
    execFileSync('git', ['init', '-q'], { cwd: subRepo, stdio: 'pipe' });
    git(subRepo, 'config', 'user.email', 'test@example.com');
    git(subRepo, 'config', 'user.name', 'Test User');
    writeFileSync(join(subRepo, 's.txt'), 'submodule file\n');
    git(subRepo, 'add', 's.txt');
    git(subRepo, 'commit', '-m', 'submodule commit');
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subRepo, 'vendor/sub');
    git(repoRoot, 'commit', '-m', 'add submodule');
    for (const worker of fixture.workers) git(worker.worktreePath, 'reset', '--hard', leaderBranch);
    const receiver = fixture.workers[1];
    git(receiver.worktreePath, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', 'vendor/sub');

    const { handle, senderSha } = await startWithPendingReceiver();
    writeFileSync(join(receiver.worktreePath, 'vendor/sub/s.txt'), 'submodule dirty edit\n');

    await handle.pollOnce();

    expect(ancestryStatus(senderSha, receiver.branch)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'rebase_succeeded', worker: receiver.name }));
  });

  it.skipIf(process.platform === 'win32')('keeps the pending receiver base when the dirty check cannot read Git', async () => {
    const { repoRoot, leaderBranch } = config;
    const base = fixture.getBranchSha(leaderBranch);
    const { handle, sender, receiver } = await startWithPendingReceiver();
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const shimDir = join(repoRoot, '..', 'diff-error-shim');
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'git'), [
      '#!/bin/sh',
      `real_git=${JSON.stringify(realGit)}`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "--ignore-submodules=all" ]; then',
      '    echo "simulated git diff failure" >&2',
      '    exit 128',
      '  fi',
      'done',
      'exec "$real_git" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const originalPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${shimDir}:${originalPath}`);
    try {
      await handle.pollOnce();
    } finally {
      vi.stubEnv('PATH', originalPath);
    }

    const persisted = JSON.parse(readFileSync(
      join(repoRoot, '.omc', 'state', 'team', fixture.teamName, 'auto-merge-state.json'),
      'utf8',
    )) as { pendingFanOut?: { workers?: Record<string, { receiverBases?: Record<string, string> }> } };
    expect(persisted.pendingFanOut?.workers?.[sender.name]?.receiverBases?.[receiver.name]).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'rebase_triggered', worker: receiver.name }));
  });
});
