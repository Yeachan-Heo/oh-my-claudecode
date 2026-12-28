import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function hasSshKeygen(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /(?:^|\s)sign(?:\s|$)/.test(output) && /(?:^|\s)verify(?:\s|$)/.test(output);
}

const sshSigningAvailable = hasSshKeygen();

describe.skipIf(!sshSigningAvailable)('auto-merge publication signature refresh', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function createKey(repoRoot: string, name: string): { key: string; pub: string } {
    const key = join(repoRoot, '.git', name);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    return { key, pub: readFileSync(key + '.pub', 'utf-8').trim() };
  }

  function configureSshSigning(repoRoot: string, key: string, allowedSigners: string): void {
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', key);
    git(repoRoot, 'config', 'gpg.ssh.allowedSignersFile', allowedSigners);
  }

  async function commitSignedWorker(workerName: string, file = 'result.txt', content = 'worker\n'): Promise<string> {
    const worker = fixture.workers.find(candidate => candidate.name === workerName);
    if (!worker) throw new Error(`unknown worker ${workerName}`);
    await fixture.commitFile(workerName, file, content);
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    return fixture.getBranchSha(worker.branch);
  }

  function hookCalls(logPath: string): number {
    try {
      return readFileSync(logPath, 'utf-8').trim().split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  }

  function leaderInbox(): string {
    return readFileSync(
      join(config.repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md'),
      'utf-8',
    );
  }

  it('refuses an unsigned worker when a scratch-merge hook enables signature verification', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const { key, pub } = createKey(repoRoot, 'worker-key');
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${pub}\n`);
    configureSshSigning(repoRoot, key, allowed);
    const log = join(repoRoot, '..', 'unsigned-hook.log');
    installGitHook('pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'git config --local merge.verifySignatures true',
    ].join('\n'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_conflict',
      worker: worker.name,
      data: { conflictingFiles: ['(merge failed after clean check)'], mergeBaseSha: 'unknown' },
    }));
    expect(leaderInbox()).toContain('(merge failed after clean check)');
    expect(hookCalls(log)).toBe(1);
  });

  it('publishes a validly signed worker when a scratch-merge hook enables signature verification', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { key, pub } = createKey(repoRoot, 'worker-key');
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${pub}\n`);
    configureSshSigning(repoRoot, key, allowed);
    const log = join(repoRoot, '..', 'signed-hook.log');
    installGitHook('pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      'git config --local merge.verifySignatures true',
    ].join('\n'));
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitSignedWorker(worker.name);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'result.txt'), 'utf-8')).toBe('worker\n');
    expect(hookCalls(log)).toBe(1);
  });

  it('refuses a signed worker when a scratch-merge hook changes allowedSignersFile to one without its key', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const { key, pub } = createKey(repoRoot, 'worker-key');
    const goodAllowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(goodAllowed, `test@example.com ${pub}\n`);
    const other = createKey(repoRoot, 'other-key');
    const badAllowed = join(repoRoot, '.git', 'bad_allowed_signers');
    writeFileSync(badAllowed, `test@example.com ${other.pub}\n`);
    configureSshSigning(repoRoot, key, goodAllowed);
    git(repoRoot, 'config', 'merge.verifySignatures', 'true');
    const log = join(repoRoot, '..', 'replace-allowed-hook.log');
    installGitHook('pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      `git config --local gpg.ssh.allowedSignersFile ${JSON.stringify(badAllowed)}`,
    ].join('\n'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitSignedWorker(worker.name);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_conflict',
      worker: worker.name,
      data: { conflictingFiles: ['(merge failed after clean check)'], mergeBaseSha: 'unknown' },
    }));
    expect(leaderInbox()).toContain('(merge failed after clean check)');
    expect(hookCalls(log)).toBe(1);
  });

  it('publishes as before when a scratch-merge hook changes no verification setting', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'unchanged-hook.log');
    installGitHook('pre-merge-commit', `echo call >> ${JSON.stringify(log)}`);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(hookCalls(log)).toBe(1);
  });

  it('keeps a verified worker when verification and its gpg settings are unchanged', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { key, pub } = createKey(repoRoot, 'worker-key');
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${pub}\n`);
    configureSshSigning(repoRoot, key, allowed);
    git(repoRoot, 'config', 'merge.verifySignatures', 'true');
    const log = join(repoRoot, '..', 'verified-unchanged-hook.log');
    installGitHook('pre-merge-commit', `echo call >> ${JSON.stringify(log)}`);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitSignedWorker(worker.name);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(hookCalls(log)).toBe(1);
  });
});
