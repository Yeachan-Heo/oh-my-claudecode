import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './merge-fixture.js';

export function hasSshKeygen(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /(?:^|\s)sign(?:\s|$)/.test(output) && /(?:^|\s)verify(?:\s|$)/.test(output);
}

export const sshSigningAvailable = hasSshKeygen();

export function createKey(repoRoot: string, name: string): { key: string; pub: string } {
  const key = join(repoRoot, '.git', name);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' });
  return { key, pub: readFileSync(key + '.pub', 'utf-8').trim() };
}

export function configureSshFormat(repoRoot: string, key: string): void {
  git(repoRoot, 'config', 'gpg.format', 'ssh');
  git(repoRoot, 'config', 'user.signingKey', key);
}

type MergeContext = ReturnType<typeof useMergeFixture>;

export interface LeaderPathHelpersEnv {
  readonly fixture: MergeContext['fixture'];
  readonly leaderPolicy: MergeContext['leaderPolicy'];
}

export function createLeaderPathHelpers(env: LeaderPathHelpersEnv) {
  function configureLeaderVerification(repoRoot: string, settings: Record<string, string>): void {
    const { leaderPolicy } = env;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.verifySignatures', 'true');
    for (const [name, value] of Object.entries(settings)) {
      git(repoRoot, 'config', '--file', policy, name, value);
    }
  }

  async function commitSignedWorker(workerName: string, workerWorktreePath: string, branch: string, file: string, content: string): Promise<string> {
    const { fixture } = env;
    await fixture.commitFile(workerName, file, content);
    git(workerWorktreePath, 'commit', '--amend', '--no-edit', '-S');
    return fixture.getBranchSha(branch);
  }

  return { configureLeaderVerification, commitSignedWorker };
}
