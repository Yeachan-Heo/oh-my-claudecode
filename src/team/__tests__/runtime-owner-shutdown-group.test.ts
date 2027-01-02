import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync as createTempDir, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requestOwnerShutdown } from '../runtime-owner-shutdown.js';
import { startServiceOwner } from '../runtime-owner-client.js';
import { createTeamInstanceBinding, disposeTeamInstance, withTeamInstanceLifecycleLock } from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { currentProcessStartIdentity, isProcessIdentityDead, publishOwnerEpoch } from '../team-owner-epoch.js';
import { readRevisionedTeamConfig } from '../monitor.js';

// Hooks are found by this ID among all processes, so test files that run at the same time must not share it.
const INSTANCE_ID: string = randomUUID();
const TEAM = 'shutdown-group-team';

let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

function mkdtempSync(prefix: string): string {
  const root = createTempDir(prefix);
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return root;
}

function seedServiceTeam(cwd: string, teamName = TEAM): void {
  const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
  const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, teamName));
  mkdirSync(join(reservationPath, '..'), { recursive: true });
  const now = new Date().toISOString();
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture process identity unavailable');
  writeFileSync(reservationPath, JSON.stringify({
    schema_version: 1,
    kind: 'team-instance-reservation',
    instance_id: binding.instance_id,
    team_name: binding.team_name,
    cwd: binding.cwd,
    workspace_hash: binding.workspace_hash,
    state_root: binding.state_root,
    phase: 'active',
    owner: { pid: process.pid, process_started_at: processStartedAt, nonce: 'fixture-owner' },
    reservation_path: reservationPath,
    lifecycle_lock_path: absPath(cwd, TeamPaths.recoveryLifecycleLock(binding.workspace_hash, teamName)),
    created_at: now,
    updated_at: now,
  }));
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: teamName,
    instance_id: INSTANCE_ID,
    task: 'owner shutdown group',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: now,
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    state_revision: 1,
    lifecycle_state: 'active',
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'launch',
      workspace_root: cwd,
      leader_branch: 'feature',
      auto_merge_enabled: true,
      cadence_policy: 'worker-auto-commit-v1',
    },
  }));
  writeFileSync(manifestPath, JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function killOwnerGroup(pid: number | undefined): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // best-effort cleanup for a process group this test started
  }
}

describe('service owner shutdown verifies the detached process group', () => {
  const dirs: string[] = [];
  const owners: number[] = [];

  afterEach(() => {
    for (const pid of owners.splice(0)) killOwnerGroup(pid);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'terminates a dead owner group with a live Git hook child before local cleanup',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-dead-hook-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      git(cwd, 'init', '-q', '-b', 'feature');
      git(cwd, 'config', 'user.name', 'test');
      git(cwd, 'config', 'user.email', 'test@example.invalid');
      git(cwd, 'config', 'commit.gpgsign', 'false');
      writeFileSync(join(cwd, '.gitignore'), '.omc/\n.claude/\n');
      writeFileSync(join(cwd, 'leader.txt'), 'base\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'init');
      git(cwd, 'checkout', '-qb', 'worker');
      writeFileSync(join(cwd, 'worker.txt'), 'worker\n');
      git(cwd, 'add', 'worker.txt');
      git(cwd, 'commit', '-qm', 'worker');
      git(cwd, 'checkout', '-q', 'feature');

      const hookStarted = join(cwd, 'hook-started');
      const hookWrote = join(cwd, 'leader-ran.txt');
      writeFileSync(join(cwd, '.git', 'hooks', 'post-merge'), [
        '#!/bin/sh',
        `printf 'started\\n' > '${hookStarted}'`,
        'sleep 1.5',
        `printf 'ran\\n' > '${hookWrote}'`,
        '',
      ].join('\n'), { mode: 0o755 });
      chmodSync(join(cwd, '.git', 'hooks', 'post-merge'), 0o755);

      const ownerScript = join(cwd, 'hooked-owner.cjs');
      writeFileSync(ownerScript, `
        process.once('message', input => {
          process.send(input.attemptId);
          require('node:child_process').spawn('git', ['merge', '--no-ff', '-m', 'merge worker', 'worker'], {
            cwd: process.cwd(), stdio: 'ignore', env: { ...process.env },
          });
          setTimeout(() => process.exit(0), 250);
        });
      `);
      vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);

      const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
      await startServiceOwner(config, cwd, {});
      const owner = config.runtime_owner_epoch!;
      owners.push(owner.pid);
      await waitFor(() => existsSync(hookStarted));
      await waitFor(() => isProcessIdentityDead(owner));

      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      const result = await requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)();

      expect(result).toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      await new Promise(resolve => setTimeout(resolve, 1_800));
      expect(existsSync(hookWrote)).toBe(false);
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'stops a Git hook that left the session of a dead owner before local cleanup',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-setsid-hook-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      git(cwd, 'init', '-q', '-b', 'feature');
      git(cwd, 'config', 'user.name', 'test');
      git(cwd, 'config', 'user.email', 'test@example.invalid');
      git(cwd, 'config', 'commit.gpgsign', 'false');

      const hookPid = join(cwd, 'hook.pid');
      const hookWrote = join(cwd, 'hook-ran.txt');
      const hook = join(cwd, '.git', 'hooks', 'post-commit');
      writeFileSync(hook, `#!/bin/sh
setsid sh -c 'echo $$ > hook.pid; sleep 6; echo ran > hook-ran.txt' >/dev/null 2>&1 &
`, { mode: 0o755 });
      chmodSync(hook, 0o755);

      const ownerScript = join(cwd, 'hooked-owner.cjs');
      writeFileSync(ownerScript, `
        process.once('message', input => {
          process.send(input.attemptId);
          require('node:child_process').spawn('git', ['commit', '-q', '--allow-empty', '-m', 'hooked'], {
            cwd: process.cwd(), stdio: 'ignore',
          }).once('exit', () => setTimeout(() => process.exit(0), 250));
        });
      `);
      vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);
      vi.stubEnv('OMC_TEAM_RUNTIME_INSTANCE_ID', undefined);

      const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
      await startServiceOwner(config, cwd, {});
      const owner = config.runtime_owner_epoch!;
      owners.push(owner.pid);
      await waitFor(() => existsSync(hookPid) && readFileSync(hookPid, 'utf8').trim() !== '');
      const pid = Number(readFileSync(hookPid, 'utf8'));
      const hookProcess = { pid, process_started_at: currentProcessStartIdentity(pid)! };
      owners.push(pid);
      await waitFor(() => isProcessIdentityDead(owner));
      expect(isProcessIdentityDead(hookProcess)).toBe(false);

      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      let aliveAtCleanup: boolean | undefined;
      const retryLocally = vi.fn(async () => {
        aliveAtCleanup = !isProcessIdentityDead(hookProcess);
        return { outcome: 'cleaned' as const };
      });
      const result = await requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)();

      expect(result).toEqual({ outcome: 'cleaned' });
      expect(aliveAtCleanup).toBe(false);
      expect(existsSync(hookWrote)).toBe(false);
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'stops a hook left in the registered leader checkout before it advances the leader',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-leader-checkout-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      git(cwd, 'init', '-q', '-b', 'base');
      git(cwd, 'config', 'user.name', 'test');
      git(cwd, 'config', 'user.email', 'test@example.invalid');
      git(cwd, 'config', 'commit.gpgsign', 'false');
      writeFileSync(join(cwd, '.gitignore'), '.omc/\n');
      writeFileSync(join(cwd, 'base.txt'), 'base\n');
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-qm', 'base');
      git(cwd, 'branch', 'feature');
      const checkoutRoot = createTempDir(join(tmpdir(), 'omc-owner-leader-wt-'));
      dirs.push(checkoutRoot);
      const checkout = join(checkoutRoot, 'leader-checkout');
      git(cwd, 'worktree', 'add', checkout, 'feature');
      expect(git(checkout, 'symbolic-ref', '--quiet', 'HEAD')).toBe('refs/heads/feature');

      const hookPid = join(checkout, 'hook.pid');
      const hookWrote = join(checkout, 'hook-ran.txt');
      const hook = join(cwd, '.git', 'hooks', 'post-commit');
      writeFileSync(hook, [
        '#!/bin/sh',
        `setsid sh -c 'echo $$ > "${hookPid}"; sleep 1.5; git -C "${checkout}" -c core.hooksPath=/dev/null`
          + ` -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m hook-advanced; echo ran > "${hookWrote}"' >/dev/null 2>&1 &`,
        '',
      ].join('\n'), { mode: 0o755 });
      chmodSync(hook, 0o755);

      const ownerScript = join(cwd, 'hooked-owner.cjs');
      writeFileSync(ownerScript, `
        process.once('message', input => {
          process.send(input.attemptId);
          require('node:child_process').spawn('git', ['commit', '-q', '--allow-empty', '-m', 'hooked'], {
            cwd: ${JSON.stringify(checkout)}, stdio: 'ignore',
          }).once('exit', () => setTimeout(() => process.exit(0), 250));
        });
      `);
      vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);
      vi.stubEnv('OMC_TEAM_RUNTIME_INSTANCE_ID', undefined);

      const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
      await startServiceOwner(config, cwd, {});
      const owner = config.runtime_owner_epoch!;
      owners.push(owner.pid);
      await waitFor(() => existsSync(hookPid) && readFileSync(hookPid, 'utf8').trim() !== '');
      const pid = Number(readFileSync(hookPid, 'utf8'));
      const hookProcess = { pid, process_started_at: currentProcessStartIdentity(pid)! };
      owners.push(pid);
      await waitFor(() => isProcessIdentityDead(owner));
      expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(realpathSync(checkout));
      expect(isProcessIdentityDead(hookProcess)).toBe(false);
      const triggerSha = git(cwd, 'rev-parse', 'refs/heads/feature');

      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      const result = await requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)();

      expect(result).toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
      await waitFor(() => isProcessIdentityDead(hookProcess));
      await new Promise(resolve => setTimeout(resolve, 1_800));
      expect(git(cwd, 'rev-parse', 'refs/heads/feature')).toBe(triggerSha);
      expect(existsSync(hookWrote)).toBe(false);
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'allows local cleanup for a dead owner whose process group has no children',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-dead-clean-'));
      dirs.push(cwd);
      seedServiceTeam(cwd);
      const ownerScript = join(cwd, 'idle-owner.cjs');
      writeFileSync(ownerScript, `
        process.once('message', input => { process.send(input.attemptId); setInterval(() => {}, 1000); });
      `);
      vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);
      const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
      await startServiceOwner(config, cwd, {});
      const owner = config.runtime_owner_epoch!;
      owners.push(owner.pid);
      process.kill(owner.pid, 'SIGKILL');
      await waitFor(() => isProcessIdentityDead(owner));

      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      const result = await requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)();

      expect(result).toEqual({ outcome: 'cleaned' });
      expect(retryLocally).toHaveBeenCalledTimes(1);
    },
    20_000,
  );

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin').each([
    ['waits for the reply of an owner that has disposed the team', true, 0],
    ['waits for the reply of an owner that holds the lifecycle lock for long', true, 17_000],
    ['finishes locally for an owner that ended after it disposed the team', false, 0],
  ])('%s', async (_name, replies, lockedMs) => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-disposed-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const ownerScript = join(cwd, 'idle-owner.cjs');
    writeFileSync(ownerScript, `
      process.once('message', input => { process.send(input.attemptId); setInterval(() => {}, 1000); });
    `);
    vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);
    const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
    await startServiceOwner(config, cwd, {});
    const owner = config.runtime_owner_epoch!;
    owners.push(owner.pid);

    const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
    const wait = requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally);
    const mailboxes = absPath(cwd, TeamPaths.teamInstanceAuthorityRoot(binding.workspace_hash, TEAM));
    const mailbox = join(mailboxes, readdirSync(mailboxes).find((name) => name.startsWith('shutdown-'))!);
    await disposeTeamInstance(binding, {
      protocol: 'caller-owned-final-state-v1', providers: 'disposed', panes: 'disposed', worktrees: 'disposed',
    });
    if (!replies) {
      process.kill(owner.pid, 'SIGKILL');
      await waitFor(() => isProcessIdentityDead(owner));
    }
    const locked = lockedMs > 0
      ? withTeamInstanceLifecycleLock(cwd, TEAM, () => new Promise<void>((resolve) => setTimeout(resolve, lockedMs))) : Promise.resolve();
    const result = wait();
    // The owner is asked to end after five seconds without a reply.
    const reply = replies ? new Promise<void>((resolve, reject) => setTimeout(() => {
      try {
        const { id, deadline } = JSON.parse(readFileSync(mailbox, 'utf8')) as { id: string; deadline: number };
        writeFileSync(mailbox, JSON.stringify({ id, deadline, result: { outcome: 'cleaned' } }));
        resolve();
      } catch (error) {
        reject(error);
      }
    }, Math.max(7_000, lockedMs - 500))) : Promise.resolve();
    await expect(Promise.all([result, reply, locked])).resolves.toEqual([{ outcome: 'cleaned' }, undefined, undefined]);
    expect(retryLocally).toHaveBeenCalledTimes(replies ? 0 : 1);
    expect(isProcessIdentityDead(owner)).toBe(!replies);
  }, 45_000);

  it.skipIf(process.platform !== 'linux').each([
    ['the whole time of the request to drain', 180_000, 0],
    ['to drain only after a long recovery', 5_000, 160_000],
  ])('ends a silent owner that had %s', async (_name, timeoutMs, recoveringMs) => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-drain-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const ownerScript = join(cwd, 'silent-owner.cjs');
    writeFileSync(ownerScript, `
      process.once('message', input => { process.send(input.attemptId); setInterval(() => {}, 1000); });
    `);
    vi.stubEnv('OMC_RUNTIME_CLI_PATH', ownerScript);
    const { config } = (await readRevisionedTeamConfig(TEAM, cwd))!;
    await startServiceOwner(config, cwd, {});
    const owner = config.runtime_owner_epoch!;
    owners.push(owner.pid);
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    const persisted = { ...JSON.parse(readFileSync(configPath, 'utf8')), lifecycle_state: 'shutting_down' } as Record<string, unknown>;
    const now = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify(recoveringMs === 0 ? persisted : {
      ...persisted,
      active_recovery: {
        request_id: 'request', recovery_id: 'recovery', worker_name: 'worker-1', owner_epoch: owner.epoch, owner_nonce: owner.nonce,
        phase: 'active', state_revision: persisted.state_revision, created_at: now, updated_at: now,
      },
    }));

    // The clock runs ahead in steps, up to the time at which the owner has to have been ended.
    const realNow = Date.now.bind(Date);
    let ahead = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
    const steps = setInterval(() => {
      if (ahead < 215_000) ahead += 5_000;
      if (recoveringMs > 0 && ahead === recoveringMs) writeFileSync(configPath, JSON.stringify(persisted));
    }, 300);
    try {
      const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
      const startedAt = Date.now();
      let endedAfter = 0;
      const retryLocally = vi.fn(async () => {
        endedAfter = Date.now() - startedAt;
        return { outcome: 'cleaned' as const };
      });
      await expect(requestOwnerShutdown(binding, owner, { force: true, timeoutMs }, retryLocally)()).resolves.toEqual({ outcome: 'cleaned' });
      expect(isProcessIdentityDead(owner)).toBe(true);
      // Not before its time to drain is over.
      expect(endedAfter).toBeGreaterThan(recoveringMs + 30_000 + timeoutMs);
    } finally {
      clearInterval(steps);
      clock.mockRestore();
    }
  }, 60_000);

  it('allows local cleanup for a dead owner without a strict identity when its group is empty', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-owner-no-strict-'));
    dirs.push(cwd);
    seedServiceTeam(cwd);
    const start = currentProcessStartIdentity();
    if (!start) throw new Error('fixture process identity unavailable');
    const owner = publishOwnerEpoch(cwd, TEAM, 1, {
      pid: 2_147_483_647,
      processStartedAt: start.replace(/:[1-9]\d*$/, ':999999'),
      nonce: 'legacy-owner',
    });
    const configPath = absPath(cwd, TeamPaths.config(TEAM));
    const persisted = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(configPath, JSON.stringify({ ...persisted, runtime_owner_epoch: owner }));
    const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
    const retryLocally = vi.fn(async () => ({ outcome: 'cleaned' as const }));
    const result = await requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 5_000 }, retryLocally)();
    expect(result).toEqual({ outcome: 'cleaned' });
    expect(retryLocally).toHaveBeenCalledTimes(1);
  });
});
