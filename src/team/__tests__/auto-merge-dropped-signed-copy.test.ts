// With log.showSignature, Git writes the signature check of a signed commit into the output of `git log`. The search for the
// copies of a dropped file must not read it as part of a path or a status.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startMergeOrchestrator, type OrchestratorConfig, type OrchestratorHandle } from '../merge-orchestrator.js';
import { createGitFixture, type GitFixture } from './helpers/git-fixture.js';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

function sshSigningAvailable(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  return !probe.error && /(?:^|\s)sign(?:\s|$)/.test(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`);
}

describe('signed copies of a dropped file, with log.showSignature', () => {
  let fixture: GitFixture;
  let config: OrchestratorConfig;
  let active: OrchestratorHandle | undefined;

  beforeEach(async () => {
    process.env.OMC_RUNTIME_V2 = '1';
    fixture = await createGitFixture({ workerCount: 1 });
    config = {
      teamName: fixture.teamName, repoRoot: fixture.repoRoot, leaderBranch: fixture.leaderBranch, cwd: fixture.repoRoot,
      pollIntervalMs: 60_000, drainTimeoutMs: 15_000,
    };
    git(config.repoRoot, 'checkout', config.leaderBranch);
  });

  afterEach(async () => {
    await active?.drainAndStop();
    active = undefined;
    await fixture.cleanup();
  });

  it('holds a worker that copied the file and edited the line in the copy', async (ctx) => {
    if (!sshSigningAvailable()) ctx.skip('ssh-keygen with signing support is not installed');
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0]!;
    const cwd = worker.worktreePath;
    const key = join(repoRoot, '.git', 'signing-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
    writeFileSync(`${key}.allowed`, `test@example.com ${readFileSync(`${key}.pub`, 'utf-8')}`);
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', key);
    git(repoRoot, 'config', 'gpg.ssh.allowedSignersFile', `${key}.allowed`);
    git(repoRoot, 'config', 'log.showSignature', 'true');

    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (...first: string[]): string => `${[...first, ...lines].join('\n')}\n`;
    const commit = (where: string, path: string, content: string, ...options: string[]): void => {
      writeFileSync(join(where, path), content);
      git(where, 'add', '--', path);
      git(where, 'commit', ...options, '-m', `Update ${path}`);
    };
    commit(repoRoot, 'config.js', body());
    git(cwd, 'reset', '--hard', leaderBranch);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = active = await startMergeOrchestrator(config);
    await handle.registerWorker(worker.name, base);
    commit(repoRoot, 'config.js', body('const limit = 100;'));
    git(cwd, 'merge', '--ff-only', leaderBranch);
    commit(cwd, 'copied.js', body('const limit = 100;'), '-S');
    // Without this output the test shows nothing.
    expect(git(cwd, 'log', '-1', '--format=')).toContain('Good "git" signature');
    commit(repoRoot, 'config.js', body());
    commit(cwd, 'copied.js', body('const limit = 250;'));
    // Signed too: an unsigned merge commit lists the copy again, without the signature text.
    git(cwd, 'merge', '-S', '--no-edit', leaderBranch);
    git(repoRoot, 'reset', '--hard', base);
    for (let i = 0; i < 4; i += 1) await handle.pollOnce();

    expect(git(repoRoot, 'ls-tree', '--name-only', leaderBranch).split('\n')).not.toContain('copied.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });
});
