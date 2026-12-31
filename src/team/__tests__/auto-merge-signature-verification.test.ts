import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function hasSshKeygen(): boolean {
  const probe = spawnSync('ssh-keygen', ['-Y'], { encoding: 'utf-8' });
  if (probe.error) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return /(?:^|\s)sign(?:\s|$)/.test(output) && /(?:^|\s)verify(?:\s|$)/.test(output);
}

function hasGpg(): boolean {
  const probe = spawnSync('gpg', ['--version'], { encoding: 'utf-8' });
  return !probe.error && probe.status === 0;
}

const sshSigningAvailable = hasSshKeygen();
const gpgAvailable = hasGpg();

const gitMergeHelpResult = spawnSync('git', ['merge', '-h'], { encoding: 'utf-8' });
const gitMergeHelp = `${gitMergeHelpResult.stdout ?? ''}\n${gitMergeHelpResult.stderr ?? ''}`;

describe('auto-merge publication signature verification', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, commit, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;
  const gpgHomes: string[] = [];

  beforeEach(() => {
    ({ fixture, config } = context);
    gpgHomes.length = 0;
  });

  afterEach(() => {
    for (const home of gpgHomes) {
      try {
        execFileSync('gpgconf', ['--kill', 'all'], {
          env: { ...process.env, GNUPGHOME: home },
          stdio: 'pipe',
        });
      } catch {
        // A home gpg never started has no agent to stop.
      }
      rmSync(home, { recursive: true, force: true });
    }
  });

  function runGpg(home: string, args: string[], input?: string): string {
    return execFileSync('gpg', args, {
      env: { ...process.env, GNUPGHOME: home },
      encoding: 'utf-8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  }

  function makeGpgHome(): string {
    // Keep the GNUPGHOME path short so gpg-agent socket paths stay under the Unix limit.
    const home = mkdtempSync(join(tmpdir(), 'og-'));
    gpgHomes.push(home);
    return home;
  }

  function createOpenPgpKeyring(): { signHome: string; verifyHome: string; fingerprint: string } {
    const signHome = makeGpgHome();
    const verifyHome = makeGpgHome();
    runGpg(signHome, [
      '--batch', '--pinentry-mode', 'loopback', '--passphrase', '',
      '--quick-generate-key', 'Test User <test@example.com>', 'default', 'default', 'never',
    ]);
    const listing = runGpg(signHome, ['--batch', '--with-colons', '--list-keys', 'test@example.com']);
    const fingerprint = listing.split('\n')
      .find(line => line.startsWith('fpr:'))
      ?.split(':')[9];
    if (!fingerprint) throw new Error('generated OpenPGP key has no fingerprint');
    const exported = execFileSync('gpg', ['--batch', '--export', 'test@example.com'], {
      env: { ...process.env, GNUPGHOME: signHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pubPath = join(signHome, 'public.gpg');
    writeFileSync(pubPath, exported);
    runGpg(verifyHome, ['--batch', '--quiet', '--import', pubPath]);
    runGpg(verifyHome, ['--batch', '--quiet', '--check-trustdb']);
    return { signHome, verifyHome, fingerprint };
  }

  async function commitOpenPgpSignedWorker(
    workerName: string,
    signHome: string,
    fingerprint: string,
  ): Promise<string> {
    const worker = fixture.workers.find(candidate => candidate.name === workerName);
    if (!worker) throw new Error(`unknown worker ${workerName}`);
    await fixture.commitFile(workerName, 'result.txt', 'worker\n');
    execFileSync('git', ['commit', '--amend', '--no-edit', `-S${fingerprint}`], {
      cwd: worker.worktreePath,
      env: {
        ...process.env,
        GNUPGHOME: signHome,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
      stdio: 'pipe',
    });
    return fixture.getBranchSha(worker.branch);
  }

  function enableVerificationFromHook(): void {
    installGitHook('pre-merge-commit', 'git config --local merge.verifySignatures true');
  }

  function configureSshSigning(repoRoot: string): { allowed: string; pub: string; otherPub: string } {
    const signingKey = join(repoRoot, '.git', 'worker-key');
    const otherKey = join(repoRoot, '.git', 'other-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signingKey], { stdio: 'pipe' });
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', otherKey], { stdio: 'pipe' });
    const pub = readFileSync(signingKey + '.pub', 'utf-8').trim();
    const otherPub = readFileSync(otherKey + '.pub', 'utf-8').trim();
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${pub}\n`);
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', signingKey);
    git(repoRoot, 'config', 'gpg.ssh.allowedSignersFile', allowed);
    git(repoRoot, 'config', 'merge.verifySignatures', 'true');
    return { allowed, pub, otherPub };
  }

  it('refuses a signed worker when the merge hook overwrites allowedSignersFile in place, then publishes after restore', async (ctx) => {
    if (!sshSigningAvailable) ctx.skip('ssh-keygen with signing support is not installed');
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const { allowed, pub, otherPub } = configureSshSigning(repoRoot);
    const marker = join(repoRoot, '.git', 'allowed-overwritten');
    installGitHook('pre-merge-commit', [
      `if [ ! -e ${JSON.stringify(marker)} ]; then`,
      `  printf 'test@example.com %s\\n' ${JSON.stringify(otherPub)} > ${JSON.stringify(allowed)}`,
      `  touch ${JSON.stringify(marker)}`,
      'fi',
    ].join('\n'));

    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({
      type: 'merge_conflict',
      worker: worker.name,
      data: { conflictingFiles: ['(merge failed after clean check)'], mergeBaseSha: 'unknown' },
    }));
    expect(readFileSync(allowed, 'utf-8')).toBe(`test@example.com ${otherPub}\n`);

    // A second poll while the trust material is still broken stays refused without a second inbox message.
    const inbox = join(repoRoot, '.omc', 'state', 'team', config.teamName, 'leader', 'inbox.md');
    const inboxBefore = readFileSync(inbox, 'utf-8');
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(readFileSync(inbox, 'utf-8')).toBe(inboxBefore);
    expect(events().filter(event => event.type === 'merge_conflict')).toHaveLength(1);

    writeFileSync(allowed, `test@example.com ${pub}\n`);
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('refuses publication when a post-merge hook overwrites allowedSignersFile without a leader checkout', async (ctx) => {
    if (!sshSigningAvailable) ctx.skip('ssh-keygen with signing support is not installed');
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const { allowed, pub, otherPub } = configureSshSigning(repoRoot);
    const marker = join(repoRoot, '.git', 'post-merge-overwritten');
    installGitHook('post-merge', [
      `if [ ! -e ${JSON.stringify(marker)} ]; then`,
      `  printf 'test@example.com %s\\n' ${JSON.stringify(otherPub)} > ${JSON.stringify(allowed)}`,
      `  touch ${JSON.stringify(marker)}`,
      'fi',
    ].join('\n'));
    git(repoRoot, 'checkout', '--detach');

    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict', worker: worker.name }));
    expect(readFileSync(allowed, 'utf-8')).toBe(`test@example.com ${otherPub}\n`);

    writeFileSync(allowed, `test@example.com ${pub}\n`);
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(fixture.getBranchSha(leaderBranch)).not.toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('retries an unsigned worker after a one-shot verification policy is turned off', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const marker = join(repoRoot, '.git', 'verification-enabled');
    installGitHook('pre-merge-commit', [
      `if [ ! -e ${JSON.stringify(marker)} ]; then`,
      `  touch ${JSON.stringify(marker)}`,
      '  git config --local merge.verifySignatures true',
      'fi',
    ].join('\n'));
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict', worker: worker.name }));

    // A repeated poll under the rejecting policy is still retried, not remembered as terminal.
    await handle.pollOnce();
    expect(ancestryStatus(sha)).toBe(1);
    expect(events().filter(event => event.type === 'merge_conflict')).toHaveLength(1);

    git(repoRoot, 'config', '--unset', 'merge.verifySignatures');
    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each([
    ['"--verify-signatures"', false],
    ["--no-ff '--verify-signatures'", false],
    ['--verify\\-signatures', false],
    ['--verify-sig', false],
    ['"--verify-signatures', false, true],
    ['--verify-signatures "--no-verify-signatures"', true],
    ['--verify', true],
    ['--verify-signatures -m --no-verify-signatures', false],
    ['--verify-signatures --message --no-verify-signatures', false],
    ['--verify-signatures --message=--no-verify-signatures', false],
    ['--verify-signatures -m--no-verify-signatures', false],
    ['--verify-signatures -qm --no-verify-signatures', false],
    ['--verify-signatures --mess --no-verify-signatures', false],
    ['--verify-signatures --log --no-verify-signatures', true],
    // Older Git versions reject --compact-summary and resolve --com to --commit instead.
    ...(gitMergeHelp.includes('compact-summary')
      ? [['--compact-summary', true] as [string, boolean], ['--com', false] as [string, boolean]]
      : [['--com', true] as [string, boolean]]),
  ] as Array<[string, boolean, boolean?]>)('applies branch merge options set by a hook like Git does: %s', async (options, published, detached) => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const value = join(repoRoot, '.git', 'merge-options');
    writeFileSync(value, options);
    installGitHook('pre-merge-commit', `git config --local branch.${leaderBranch}.mergeOptions "$(cat ${JSON.stringify(value)})"`);
    // Git's own `merge --ff-only` refuses an unclosed quote in mergeOptions; a detached leader keeps it out of publication.
    if (detached) git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(git(repoRoot, 'config', '--get', `branch.${leaderBranch}.mergeOptions`)).toBe(options);
    expect(ancestryStatus(sha)).toBe(published ? 0 : 1);
    if (!published) expect(fixture.getBranchSha(leaderBranch)).toBe(base);
  });

  it('does not split merge options at a non-breaking space like Git', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const options = '--verify-signatures -m message\u00a0--no-verify-signatures';
    const native = mkdtempSync(join(tmpdir(), 'omc-merge-options-'));
    try {
      git(native, 'init', '-q', '-b', 'main');
      git(native, 'config', 'user.email', 'test@example.com');
      git(native, 'config', 'user.name', 'Test');
      writeFileSync(join(native, 'base.txt'), 'base\n');
      git(native, 'add', 'base.txt');
      git(native, 'commit', '-qm', 'base');
      git(native, 'checkout', '-qb', 'worker');
      writeFileSync(join(native, 'result.txt'), 'worker\n');
      git(native, 'add', 'result.txt');
      git(native, 'commit', '-qm', 'worker');
      git(native, 'checkout', '-q', 'main');
      git(native, 'config', 'branch.main.mergeOptions', options);
      expect(spawnSync('git', ['merge', '--no-ff', 'worker'], { cwd: native }).status).not.toBe(0);
    } finally {
      rmSync(native, { recursive: true, force: true });
    }
    const value = join(repoRoot, '.git', 'merge-options');
    writeFileSync(value, options);
    installGitHook('pre-merge-commit', `git config --local branch.${leaderBranch}.mergeOptions "$(cat ${JSON.stringify(value)})"`);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(execFileSync('git', ['config', '--get', `branch.${leaderBranch}.mergeOptions`], {
      cwd: repoRoot, encoding: 'utf-8',
    })).toBe(`${options}\n`);
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('preserves trailing Unicode whitespace in merge options', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const options = '--verify-signatures --no-verify-signatures\u00a0';
    const value = join(repoRoot, '.git', 'merge-options');
    writeFileSync(value, options);
    installGitHook('pre-merge-commit', `git config --local branch.${leaderBranch}.mergeOptions "$(cat ${JSON.stringify(value)})"`);
    git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(execFileSync('git', ['config', '--get', `branch.${leaderBranch}.mergeOptions`], {
      cwd: repoRoot, encoding: 'utf-8',
    })).toBe(`${options}\n`);
    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('refuses an OpenPGP-signed worker with unknown trust in the public keyring', async (ctx) => {
    if (!gpgAvailable) ctx.skip('gpg is not installed for OpenPGP trust verification');
    const { leaderBranch } = config;
    const worker = fixture.workers[0];
    const { signHome, verifyHome, fingerprint } = createOpenPgpKeyring();
    enableVerificationFromHook();
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitOpenPgpSignedWorker(worker.name, signHome, fingerprint);
    vi.stubEnv('GNUPGHOME', verifyHome);

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict', worker: worker.name }));
  });

  it('accepts an OpenPGP-signed worker when the same key has ultimate trust', async (ctx) => {
    if (!gpgAvailable) ctx.skip('gpg is not installed for OpenPGP trust verification');
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { signHome, verifyHome, fingerprint } = createOpenPgpKeyring();
    execFileSync('gpg', ['--batch', '--quiet', '--import-ownertrust'], {
      env: { ...process.env, GNUPGHOME: verifyHome },
      input: `${fingerprint}:6:\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    runGpg(verifyHome, ['--batch', '--quiet', '--check-trustdb']);
    // Extra GPG output in `git log` must not hide the result.
    git(repoRoot, 'config', 'log.showSignature', 'true');
    enableVerificationFromHook();
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitOpenPgpSignedWorker(worker.name, signHome, fingerprint);
    vi.stubEnv('GNUPGHOME', verifyHome);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'result.txt'), 'utf-8')).toBe('worker\n');
  });

  it.each(['0', '00', '0k', '+0', '0x0'])('publishes an unsigned worker when merge.verifySignatures is false under Git rules: %s', async (value) => {
    const { repoRoot } = config;
    git(repoRoot, 'config', 'merge.verifySignatures', value);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(0);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each(['1', '01', '1k', 'on'])('refuses an unsigned worker when merge.verifySignatures is true under Git rules: %s', async (value) => {
    const { leaderBranch } = config;
    // Set after the trial merge's own signature check, so the orchestrator's publication check decides.
    installGitHook('pre-merge-commit', `git config --local merge.verifySignatures '${value}'`);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it.each(['not-a-boolean', 'k', '08'])('fails closed on an invalid merge.verifySignatures value: %s', async (value) => {
    const { repoRoot, leaderBranch } = config;
    // Set by the hook, so the trial merge never parses the invalid value; only the publication check does.
    installGitHook('pre-merge-commit', `git config --local merge.verifySignatures '${value}'`);
    // A checked-out leader would let `merge --ff-only` parse the value and refuse there, so detach keeps Git out of it.
    git(repoRoot, 'checkout', '--detach');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(ancestryStatus(sha)).toBe(1);
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
  });

  it('does not republish a leader reset by the signature verifier', async (ctx) => {
    if (!sshSigningAvailable) ctx.skip('ssh-keygen with signing support is not installed');
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const signingKey = join(repoRoot, '.git', 'worker-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signingKey], { stdio: 'pipe' });
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${readFileSync(signingKey + '.pub', 'utf-8').trim()}\n`);
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', signingKey);
    git(repoRoot, 'config', 'gpg.ssh.allowedSignersFile', allowed);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    commit(repoRoot, 'leader.txt', 'leader\n');
    const armed = join(repoRoot, '.git', 'verifier-armed');
    const reset = join(repoRoot, '.git', 'verifier-reset');
    const program = join(repoRoot, '.git', 'fake-gpg-ssh');
    writeFileSync(program, [
      '#!/bin/sh',
      `if [ -f ${JSON.stringify(armed)} ]; then`,
      `  rm -f ${JSON.stringify(armed)}`,
      `  git -C ${JSON.stringify(repoRoot)} reset --hard ${base} >/dev/null 2>&1`,
      `  : > ${JSON.stringify(reset)}`,
      'fi',
      'echo \'Good "git" signature for test@example.com with ED25519 key SHA256:test\'',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'gpg.ssh.program', program);
    installGitHook('pre-merge-commit', [
      `: > ${JSON.stringify(armed)}`,
      'git config --local merge.verifySignatures true',
    ].join('\n'));

    await handle.pollOnce();

    expect(existsSync(reset)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'leader.txt'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  function configureWorkerSshSigning(repoRoot: string): void {
    const signingKey = join(repoRoot, '.git', 'worker-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signingKey], { stdio: 'pipe' });
    const allowed = join(repoRoot, '.git', 'allowed_signers');
    writeFileSync(allowed, `test@example.com ${readFileSync(signingKey + '.pub', 'utf-8').trim()}\n`);
    git(repoRoot, 'config', 'gpg.format', 'ssh');
    git(repoRoot, 'config', 'user.signingKey', signingKey);
    git(repoRoot, 'config', 'gpg.ssh.allowedSignersFile', allowed);
  }

  function installFakeSshVerifier(repoRoot: string, body: string[]): { armed: string; ran: string } {
    const armed = join(repoRoot, '.git', 'verifier-armed');
    const ran = join(repoRoot, '.git', 'verifier-ran');
    const program = join(repoRoot, '.git', 'fake-gpg-ssh');
    writeFileSync(program, [
      '#!/bin/sh',
      `if [ -f ${JSON.stringify(armed)} ]; then`,
      `  rm -f ${JSON.stringify(armed)}`,
      ...body,
      `  : > ${JSON.stringify(ran)}`,
      'fi',
      'echo \'Good "git" signature for test@example.com with ED25519 key SHA256:test\'',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'gpg.ssh.program', program);
    installGitHook('pre-merge-commit', [
      `: > ${JSON.stringify(armed)}`,
      'git config --local merge.verifySignatures true',
    ].join('\n'));
    return { armed, ran };
  }

  it.skipIf(!sshSigningAvailable)('does not publish a worker reset by the signature verifier', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    configureWorkerSshSigning(repoRoot);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    const { ran } = installFakeSshVerifier(repoRoot, [
      `  git -C ${JSON.stringify(worker.worktreePath)} reset --hard ${base} >/dev/null 2>&1`,
    ]);

    await handle.pollOnce();

    expect(existsSync(ran)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'result.txt'))).toBe(false);
    expect(fixture.getBranchSha(worker.branch)).toBe(base);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it.skipIf(!sshSigningAvailable)('publishes the pinned commit when the worker adds a commit during verification', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    configureWorkerSshSigning(repoRoot);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    const { ran } = installFakeSshVerifier(repoRoot, [
      `  printf 'extra\\n' > ${JSON.stringify(join(worker.worktreePath, 'extra.txt'))}`,
      `  git -C ${JSON.stringify(worker.worktreePath)} add extra.txt`,
      `  git -C ${JSON.stringify(worker.worktreePath)} commit -m extra >/dev/null 2>&1`,
    ]);

    await handle.pollOnce();

    expect(existsSync(ran)).toBe(true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'result.txt'), 'utf-8')).toBe('worker\n');
    expect(existsSync(join(repoRoot, 'extra.txt'))).toBe(false);
    expect(fixture.getBranchSha(worker.branch)).not.toBe(sha);
  });

  it.skipIf(!sshSigningAvailable)('publishes nothing when the signature verifier pauses the worker', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    configureWorkerSshSigning(repoRoot);
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    const { ran } = installFakeSshVerifier(repoRoot, [
      `  : > ${JSON.stringify(join(worker.worktreePath, '.hook-paused'))}`,
    ]);

    await handle.pollOnce();

    expect(existsSync(ran)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'result.txt'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it.skipIf(!sshSigningAvailable)('publishes nothing when the signature verifier starts a worker rebase', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    configureWorkerSshSigning(repoRoot);
    const base = fixture.getBranchSha(leaderBranch);
    const rebaseDir = git(worker.worktreePath, 'rev-parse', '--git-path', 'rebase-merge');
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    const { ran } = installFakeSshVerifier(repoRoot, [
      `  mkdir -p ${JSON.stringify(rebaseDir)}`,
    ]);

    await handle.pollOnce();

    expect(existsSync(ran)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'result.txt'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it.skipIf(!sshSigningAvailable)('publishes nothing when the leader fsmonitor hook revokes the signer', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    configureWorkerSshSigning(repoRoot);
    git(repoRoot, 'config', 'merge.verifySignatures', 'true');
    const base = fixture.getBranchSha(leaderBranch);
    const handle = await start();
    await handle.registerWorker(worker.name);
    await fixture.commitFile(worker.name, 'result.txt', 'worker\n');
    git(worker.worktreePath, 'commit', '--amend', '--no-edit', '-S');
    const sha = fixture.getBranchSha(worker.branch);
    const ran = join(repoRoot, '.git', 'fsmonitor-ran');
    const hook = join(repoRoot, '.git', 'revoking-fsmonitor');
    writeFileSync(hook, [
      '#!/bin/sh',
      `: > ${JSON.stringify(join(repoRoot, '.git', 'allowed_signers'))}`,
      `: > ${JSON.stringify(ran)}`,
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    git(repoRoot, 'config', 'extensions.worktreeConfig', 'true');
    git(repoRoot, 'config', '--worktree', 'core.fsmonitor', hook);

    await handle.pollOnce();

    expect(existsSync(ran)).toBe(true);
    expect(events()).not.toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(fixture.getBranchSha(leaderBranch)).toBe(base);
    expect(existsSync(join(repoRoot, 'result.txt'))).toBe(false);
    expect(ancestryStatus(sha)).toBe(1);
  });

  it('accepts an OpenPGP-signed worker with unknown trust when gpg.minTrustLevel is undefined', async (ctx) => {
    if (!gpgAvailable) ctx.skip('gpg is not installed for OpenPGP trust verification');
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { signHome, verifyHome, fingerprint } = createOpenPgpKeyring();
    git(repoRoot, 'config', 'gpg.minTrustLevel', 'undefined');
    enableVerificationFromHook();
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await commitOpenPgpSignedWorker(worker.name, signHome, fingerprint);
    vi.stubEnv('GNUPGHOME', verifyHome);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
  });
});
