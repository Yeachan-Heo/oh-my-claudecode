import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdtemp, mkdir, rm, writeFile, readFile, access, readdir } from 'fs/promises';
import * as fsPromises from 'fs/promises';
import { createHash } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'node:child_process';

import { TeamPaths, absPath } from '../state-paths.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';

const mocks = vi.hoisted(() => {
  const tmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId?: string): Promise<'alive' | 'dead' | 'unknown'> => 'dead');
  return {
    tmuxServerIdentity,
    isWorkerAlive: vi.fn(async () => false),
    isWorkerPaneAlive: vi.fn(async () => false),
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: { provider: string; tmuxServerIdentity?: typeof tmuxServerIdentity }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown' as const;
      return getWorkerLiveness();
    }),
    execFile: vi.fn(),
    tmuxExecAsync: vi.fn(),
    afterEventAppend: undefined as (() => Promise<void>) | undefined,
  };
});

const renameFault = vi.hoisted(() => ({
  destination: undefined as string | undefined,
  calls: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      renameFault.calls.push(String(args[1]));
      if (String(args[1]) === renameFault.destination) {
        throw new Error('injected_rename_failure');
      }
      return actual.rename(...args);
    },
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: mocks.execFile,
  };
});

vi.mock('../events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../events.js')>();
  return {
    ...actual,
    appendTeamEvent: async (...args: Parameters<typeof actual.appendTeamEvent>) => {
      const event = await actual.appendTeamEvent(...args);
      if (args[1].type === 'task_completed' && mocks.afterEventAppend) {
        const hook = mocks.afterEventAppend;
        mocks.afterEventAppend = undefined;
        await hook();
      }
      return event;
    },
  };
});

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: mocks.tmuxExecAsync,
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    isWorkerAlive: mocks.isWorkerAlive,
    isWorkerPaneAlive: mocks.isWorkerPaneAlive,
    getWorkerLiveness: mocks.getWorkerLiveness,
    getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
    captureOwnedTeamPane: vi.fn(async () => ''),
  };
});

describe('runtime-v2 role routing — processCliWorkerVerdicts (AC-7)', () => {
  let cwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousOmcStateDir: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousOmcStateDir = process.env.OMC_STATE_DIR;
    vi.resetModules();
    renameFault.destination = undefined;
    renameFault.calls = [];
    mocks.afterEventAppend = undefined;
    mocks.isWorkerAlive.mockReset();
    mocks.isWorkerPaneAlive.mockReset();
    mocks.getWorkerLiveness.mockReset();
    mocks.getOwnedWorkerLiveness.mockReset();
    mocks.execFile.mockReset();
    mocks.tmuxExecAsync.mockReset();
    mocks.isWorkerAlive.mockResolvedValue(false);
    mocks.isWorkerPaneAlive.mockResolvedValue(false);
    mocks.getWorkerLiveness.mockResolvedValue('dead');
    mocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: {
      provider: string;
      tmuxServerIdentity?: typeof mocks.tmuxServerIdentity;
    }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return mocks.getWorkerLiveness();
    });
    mocks.execFile.mockImplementation(
      (_cmd: string, _args: string[], cb: (err: Error | null, stdout: string, stderr: string) => void) => {
        cb(null, '', '');
      },
    );
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
  });

  afterEach(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
  });

  async function mkdtempFixture(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_STATE_DIR = join(root, 'omc-state');
    return root;
  }

  async function bootstrap(opts: {
    verdict: 'approve' | 'revise' | 'reject';
    paneAlive?: boolean;
    workerCli?: 'codex' | 'gemini' | 'claude' | 'cursor';
    verdictRole?: string;
    verdictSummary?: string;
    omitVerdictFile?: boolean;
    invalidVerdictJson?: boolean;
    staleProcessingVerdict?: 'approve' | 'revise' | 'reject';
    expiredLease?: boolean;
    delegationRequired?: boolean;
    delegationPlan?: {
      mode: 'auto' | 'required';
      required_parallel_probe?: boolean;
      skip_allowed_reason_required?: boolean;
    };
  }): Promise<{ teamRoot: string; outputFile: string; taskPath: string; instanceId: string }> {
    const teamName = 'role-routing-team';
    const instance = createTeamInstanceBinding({ teamName, cwd });
    const teamRoot = absPath(cwd, TeamPaths.root(teamName));
    const outputFile = join(teamRoot, 'workers', 'worker-1', 'verdict.json');
    const workerCli = opts.workerCli ?? 'codex';
    const launchAttemptId = 'attempt-worker-1';

    if (opts.paneAlive) {
      mocks.isWorkerAlive.mockResolvedValue(true);
      mocks.getWorkerLiveness.mockResolvedValue('alive');
    }

    const taskPath = join(teamRoot, 'tasks', 'task-1.json');
    await withTeamInstanceLifecycleLock(instance.cwd, instance.team_name, () =>
      reserveTeamInstanceUnderLock({
        teamName,
        cwd,
        instanceId: instance.instance_id,
      }),
    );
    await mkdir(join(teamRoot, 'tasks'), { recursive: true });
    await mkdir(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
    await writeFile(
      join(teamRoot, 'config.json'),
      JSON.stringify(
        {
          name: teamName,
          instance_id: instance.instance_id,
          leader_cwd: cwd,
          lifecycle_state: 'active',
          task: 'demo',
          agent_type: 'codex',
          worker_launch_mode: 'interactive',
          worker_count: 1,
          max_workers: 20,
          workers: [
            {
              name: 'worker-1',
              index: 1,
              role: 'critic',
              worker_cli: workerCli,
              assigned_tasks: ['1'],
              pane_id: '%2',
              working_dir: cwd,
              output_file: outputFile,
              ...(workerCli === 'cursor' ? { launch_attempt_id: launchAttemptId } : {}),
            },
          ],
          created_at: new Date().toISOString(),
          tmux_session: 'rr-session:0',
          tmux_server_identity: mocks.tmuxServerIdentity,
          leader_pane_id: '%1',
          hud_pane_id: null,
          resize_hook_name: null,
          resize_hook_target: null,
          next_task_id: 2,
          team_state_root: teamRoot,
          workspace_mode: 'single',
        },
        null,
        2,
      ),
      'utf-8',
    );
    await writeFile(
      taskPath,
      JSON.stringify(
        {
          id: '1',
          subject: 'Review PR',
          description: 'CLI worker review',
          status: 'in_progress',
          owner: 'worker-1',
          role: 'critic',
          version: 1,
          claim: {
            owner: 'worker-1',
            token: 'tk-1',
            leased_until: new Date(Date.now() + (opts.expiredLease ? -60000 : 60000)).toISOString(),
            ...(workerCli === 'cursor' ? { launch_attempt_id: launchAttemptId } : {}),
          },
          ...(opts.delegationPlan
            ? { delegation: opts.delegationPlan }
            : opts.delegationRequired
              ? { delegation: { mode: 'required', skip_allowed_reason_required: true } }
              : {}),
          created_at: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf-8',
    );

    if (!opts.omitVerdictFile) {
      const body = opts.invalidVerdictJson
        ? '{not valid json'
        : JSON.stringify({
            role: opts.verdictRole ?? 'code-reviewer',
            task_id: '1',
            ...(workerCli === 'cursor' ? {
              claim_token: 'tk-1',
              task_version: 1,
              launch_attempt_id: launchAttemptId,
            } : {}),
            verdict: opts.verdict,
            summary: opts.verdictSummary ?? `${opts.verdict} summary`,
            findings: opts.verdict === 'approve'
              ? []
              : [{ severity: 'major', message: 'fix X' }],
          });
      await writeFile(outputFile, body, 'utf-8');
      if (opts.staleProcessingVerdict) {
        await writeFile(join(outputFile + '.processing'), JSON.stringify({
          role: opts.verdictRole ?? 'code-reviewer',
          task_id: '1',
          claim_token: 'tk-1',
          task_version: 1,
          launch_attempt_id: launchAttemptId,
          verdict: opts.staleProcessingVerdict,
          summary: `stale ${opts.staleProcessingVerdict} summary`,
          findings: [],
        }), 'utf-8');
      }
    }
    await withTeamInstanceLifecycleLock(instance.cwd, instance.team_name, () =>
      activateTeamInstanceUnderLock(instance),
    );

    return { teamRoot, outputFile, taskPath, instanceId: instance.instance_id };
  }

  async function waitForContendedTaskLockAttempt(teamRoot: string): Promise<void> {
    const taskRoot = join(teamRoot, 'tasks');
    for (let attempt = 0; attempt < 100; attempt++) {
      const lockTemps = (await readdir(taskRoot)).filter(name =>
        name.startsWith('.lock-1.') && name.endsWith('.tmp'));
      if (lockTemps.length >= 2) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error('timed out waiting for verdict task lock attempt');
  }

  it('keeps a configured role provider authoritative instead of changing to its fallback', async () => {
    const { resolveTaskAssignment } = await import('../runtime-v2.js');
    const assignment = resolveTaskAssignment(
      { subject: 'Review PR', description: 'Inspect the implementation', role: 'executor' },
      {
        executor: {
          primary: { provider: 'gemini', model: 'gemini-2.5-pro', agent: 'executor' },
          fallback: { provider: 'claude', model: 'sonnet', agent: 'executor' },
        },
      } as any,
      { executor: { provider: 'gemini' } } as any,
      'claude',
    );

    expect(assignment).toMatchObject({
      agentType: 'gemini',
      model: 'gemini-2.5-pro',
      role: 'executor',
    });
  });

  it('approve verdict transitions task to completed and renames verdict file', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-approve-');
    const { outputFile, taskPath, instanceId } = await bootstrap({ verdict: 'approve' });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('completed');
    expect(results[0].verdict).toBe('approve');

    const taskRaw = await readFile(taskPath, 'utf-8');
    const task = JSON.parse(taskRaw);
    expect(task.status).toBe('completed');
    expect(task.version).toBe(2);
    expect(task.metadata?.verdict).toBe('approve');
    expect(task.metadata?.verdict_source).toBe('cli_worker_output_contract');
    expect(task.metadata?.verdict_role).toBe('code-reviewer');
    expect(task.completed_at).toBeDefined();
    expect(task.claim).toBeUndefined();

    // Verdict file renamed to .processed
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();

    const snapshot = JSON.parse(await readFile(
      absPath(cwd, TeamPaths.monitorSnapshot('role-routing-team')),
      'utf-8',
    ));
    expect(snapshot.completedEventTaskIds['1']).toBe(true);
  });

  it('records the worker HEAD as completion commit and starts a stacked dependent claim from it', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-completion-commit-');
    const previousStackBase = process.env.OMC_TEAM_STACK_BASE;
    process.env.OMC_TEAM_STACK_BASE = '1';
    try {
      const gitIn = (dir: string, args: string[]): string =>
        execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: 'pipe' }).trim();
      gitIn(cwd, ['init', '-q']);
      gitIn(cwd, ['config', 'user.email', 'test@test.com']);
      gitIn(cwd, ['config', 'user.name', 'Test']);
      await writeFile(join(cwd, 'README.md'), '# Test\n', 'utf-8');
      gitIn(cwd, ['add', 'README.md']);
      gitIn(cwd, ['commit', '-q', '-m', 'Initial commit']);

      const { taskPath, teamRoot, instanceId } = await bootstrap({ verdict: 'approve' });
      const configPath = join(teamRoot, 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf-8'));
      config.worktree_mode = 'named';
      config.stack_base = true;
      config.worker_count = 2;
      config.workers.push({ name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] });
      await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');

      const { ensureWorkerWorktree } = await import('../git-worktree.js');
      const base = ensureWorkerWorktree('role-routing-team', 'worker-1', cwd, {
        mode: 'named',
        requireCleanLeader: false,
      })!;
      const dependent = ensureWorkerWorktree('role-routing-team', 'worker-2', cwd, {
        mode: 'named',
        requireCleanLeader: false,
      })!;
      await writeFile(join(base.path, 'base.txt'), 'base\n', 'utf-8');
      gitIn(base.path, ['add', 'base.txt']);
      gitIn(base.path, ['commit', '-q', '-m', 'Base work']);
      const baseCommit = gitIn(base.path, ['rev-parse', 'HEAD']);

      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);
      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('completed');
      const task = JSON.parse(await readFile(taskPath, 'utf-8'));
      expect(task.metadata?.worktree_completion_commit).toBe(baseCommit);

      const { teamCreateTask, teamClaimTask } = await import('../team-ops.js');
      await teamCreateTask('role-routing-team', {
        subject: 'dependent',
        description: 'layer two',
        status: 'pending',
        depends_on: ['1'],
        base_task_id: '1',
      }, cwd);
      const claimed = await teamClaimTask('role-routing-team', '2', 'worker-2', null, cwd);
      expect(claimed).toMatchObject({ ok: true });
      expect(gitIn(dependent.path, ['rev-parse', 'HEAD'])).toBe(baseCommit);
    } finally {
      if (previousStackBase === undefined) delete process.env.OMC_TEAM_STACK_BASE;
      else process.env.OMC_TEAM_STACK_BASE = previousStackBase;
    }
  });

  it('revise verdict transitions task to failed with verdict metadata', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-revise-');
    const { taskPath, instanceId } = await bootstrap({ verdict: 'revise' });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0].status).toBe('failed');
    expect(results[0].verdict).toBe('revise');

    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('failed');
    expect(task.metadata?.verdict).toBe('revise');
    expect(task.error).toContain('cli_worker_verdict:revise');
    expect(Array.isArray(task.metadata?.verdict_findings)).toBe(true);
    expect(task.metadata?.verdict_findings).toHaveLength(1);
  });

  it('keeps a non-Cursor verdict retryable when the canonical task lock is contended', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-lock-contention-');
    const { teamRoot, outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const originalTask = await readFile(taskPath, 'utf-8');
    const { withProcessIdentityFileLock } = await import('../process-identity-lock.js');
    const lockPath = join(teamRoot, 'tasks', '.lock-1');
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const released = new Promise<void>(resolve => { releaseResolve = resolve; });
    const holder = withProcessIdentityFileLock(lockPath, async () => {
      enteredResolve();
      await released;
    });
    await entered;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const processing = processCliWorkerVerdicts('role-routing-team', cwd);
      await waitForContendedTaskLockAttempt(teamRoot);
      const results = await processing;

      expect(results[0]).toMatchObject({
        status: 'skipped',
        reason: 'task_claim_lock_contention',
      });
      expect(await readFile(taskPath, 'utf-8')).toBe(originalTask);
      await expect(access(outputFile + '.processed')).rejects.toThrow();
      await expect(access(outputFile)).resolves.toBeUndefined();
    } finally {
      releaseResolve();
      await holder;
    }
  });

  it('does not clobber a same-owner task version changed while waiting for the canonical lock', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-version-race-');
    const { teamRoot, outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const originalOutput = await readFile(outputFile, 'utf-8');
    const { withProcessIdentityFileLock } = await import('../process-identity-lock.js');
    const lockPath = join(teamRoot, 'tasks', '.lock-1');
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const released = new Promise<void>(resolve => { releaseResolve = resolve; });
    const holder = withProcessIdentityFileLock(lockPath, async () => {
      enteredResolve();
      await released;
    });
    await entered;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const processing = processCliWorkerVerdicts('role-routing-team', cwd);
      await waitForContendedTaskLockAttempt(teamRoot);
      const changedTask = JSON.parse(await readFile(taskPath, 'utf-8'));
      changedTask.version = 2;
      changedTask.claim.token = 'tk-requeued';
      await writeFile(taskPath, JSON.stringify(changedTask, null, 2), 'utf-8');
      releaseResolve();
      await holder;

      const results = await processing;
      expect(results[0]).toMatchObject({
        status: 'skipped',
        reason: 'stale_task_version_conflict_quarantined',
      });
      const replacementBytes = await readFile(taskPath, 'utf-8');
      expect(JSON.parse(replacementBytes)).toMatchObject({
        status: 'in_progress',
        owner: 'worker-1',
        version: 2,
        claim: { token: 'tk-requeued' },
      });
      await expect(access(outputFile + '.processed')).rejects.toThrow();
      await expect(access(outputFile)).rejects.toThrow();

      // A second monitor cycle (including a consumer restart) cannot rebind
      // the old verdict to the replacement claim.
      vi.resetModules();
      const { processCliWorkerVerdicts: restartedProcess } = await import('../runtime-v2.js');
      const second = await restartedProcess('role-routing-team', cwd);
      expect(second[0]).toMatchObject({ status: 'file_missing' });
      expect(await readFile(taskPath, 'utf-8')).toBe(replacementBytes);

      const replacementOutput = `${outputFile}.replacement`;
      await writeFile(replacementOutput, originalOutput, 'utf-8');
      await fsPromises.rename(replacementOutput, outputFile);
      const third = await restartedProcess('role-routing-team', cwd);
      expect(third[0]).toMatchObject({ status: 'completed', verdict: 'approve' });
      expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
        status: 'completed',
        version: 3,
      });
    } finally {
      releaseResolve();
      await holder;
    }
  });

  it('does not clobber a canonical requeue that wins before verdict publication', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-requeue-race-');
    const { teamRoot, outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const { withProcessIdentityFileLock } = await import('../process-identity-lock.js');
    const lockPath = join(teamRoot, 'tasks', '.lock-1');
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const released = new Promise<void>(resolve => { releaseResolve = resolve; });
    const holder = withProcessIdentityFileLock(lockPath, async () => {
      enteredResolve();
      await released;
    });
    await entered;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const processing = processCliWorkerVerdicts('role-routing-team', cwd);
      await waitForContendedTaskLockAttempt(teamRoot);
      const changedTask = JSON.parse(await readFile(taskPath, 'utf-8'));
      delete changedTask.owner;
      delete changedTask.claim;
      changedTask.status = 'pending';
      changedTask.version = 2;
      await writeFile(taskPath, JSON.stringify(changedTask, null, 2), 'utf-8');
      releaseResolve();
      await holder;

      const results = await processing;
      expect(results[0]).toMatchObject({
        status: 'skipped',
        reason: 'stale_task_version_conflict_quarantined',
      });
      const replacementBytes = await readFile(taskPath, 'utf-8');
      expect(JSON.parse(replacementBytes)).toMatchObject({
        status: 'pending',
        version: 2,
      });
      await expect(access(outputFile + '.processed')).rejects.toThrow();
      await expect(access(outputFile)).rejects.toThrow();

      vi.resetModules();
      const { processCliWorkerVerdicts: restartedProcess } = await import('../runtime-v2.js');
      const second = await restartedProcess('role-routing-team', cwd);
      expect(second[0]).toMatchObject({ status: 'file_missing' });
      expect(await readFile(taskPath, 'utf-8')).toBe(replacementBytes);
    } finally {
      releaseResolve();
      await holder;
    }
  });

  it('fails closed when stale-artifact quarantine rename fails, then accepts a new artifact identity', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-quarantine-failure-');
    const { teamRoot, outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const originalOutput = await readFile(outputFile, 'utf-8');
    const outputStat = await fsPromises.lstat(outputFile);
    const artifactSha256 = createHash('sha256').update(originalOutput, 'utf8').digest('hex');
    const artifactFingerprint = [
      artifactSha256,
      String(outputStat.dev),
      String(outputStat.ino),
      String(outputStat.size),
      String(outputStat.mtimeMs),
    ].join('-');
    const { withProcessIdentityFileLock } = await import('../process-identity-lock.js');
    const lockPath = join(teamRoot, 'tasks', '.lock-1');
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const released = new Promise<void>(resolve => { releaseResolve = resolve; });
    const holder = withProcessIdentityFileLock(lockPath, async () => {
      enteredResolve();
      await released;
    });
    await entered;
    renameFault.destination = `${outputFile}.stale.${artifactFingerprint}`;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const processing = processCliWorkerVerdicts('role-routing-team', cwd);
      await waitForContendedTaskLockAttempt(teamRoot);
      const changedTask = JSON.parse(await readFile(taskPath, 'utf-8'));
      changedTask.version = 2;
      changedTask.claim.token = 'tk-requeued';
      await writeFile(taskPath, JSON.stringify(changedTask, null, 2), 'utf-8');
      releaseResolve();
      await holder;

      const first = await processing;
      expect(first[0]).toMatchObject({
        status: 'skipped',
        reason: 'stale_task_version_conflict_quarantined',
      });
      expect(await readFile(taskPath, 'utf-8')).toEqual(JSON.stringify(changedTask, null, 2));
      await expect(access(outputFile)).resolves.toBeUndefined();
      await expect(access(`${outputFile}.stale.${artifactFingerprint}.marker`)).resolves.toBeUndefined();

      vi.resetModules();
      const { processCliWorkerVerdicts: restartedProcess } = await import('../runtime-v2.js');
      const second = await restartedProcess('role-routing-team', cwd);
      expect(second[0]).toMatchObject({
        status: 'skipped',
        reason: 'stale_verdict_quarantined',
      });
      expect(await readFile(taskPath, 'utf-8')).toEqual(JSON.stringify(changedTask, null, 2));

      // Metadata-only changes (ctime/mode) do not make the retained verdict
      // a new publication identity.
      await fsPromises.chmod(outputFile, 0o600);
      vi.resetModules();
      const attributeRetry = await import('../runtime-v2.js');
      const thirdAfterAttributeChange = await attributeRetry.processCliWorkerVerdicts('role-routing-team', cwd);
      expect(thirdAfterAttributeChange[0]).toMatchObject({
        status: 'skipped',
        reason: 'stale_verdict_quarantined',
      });

      renameFault.destination = undefined;
      const replacementPath = `${outputFile}.replacement`;
      await writeFile(replacementPath, originalOutput, 'utf-8');
      await fsPromises.rename(replacementPath, outputFile);
      const third = await attributeRetry.processCliWorkerVerdicts('role-routing-team', cwd);
      expect(third[0]).toMatchObject({ status: 'completed', verdict: 'approve' });
      expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
        status: 'completed',
        version: 3,
        metadata: { verdict_summary: 'approve summary' },
      });
    } finally {
      renameFault.destination = undefined;
      releaseResolve();
      await holder;
    }
  });

  it('leaves canonical bytes and the verdict artifact retryable when atomic publication fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-publish-failure-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const originalTask = await readFile(taskPath, 'utf-8');
    renameFault.destination = taskPath;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const results = await processCliWorkerVerdicts('role-routing-team', cwd);

      expect(renameFault.calls).toContain(taskPath);
      expect(results[0]).toMatchObject({
        status: 'skipped',
        reason: 'task_publish_failed',
      });
      expect(await readFile(taskPath, 'utf-8')).toBe(originalTask);
      await expect(access(outputFile + '.processed')).rejects.toThrow();
      await expect(access(outputFile)).resolves.toBeUndefined();
      await expect(access(outputFile + '.binding')).resolves.toBeUndefined();

      renameFault.destination = undefined;
      vi.resetModules();
      const { processCliWorkerVerdicts: retryProcess } = await import('../runtime-v2.js');
      const retry = await retryProcess('role-routing-team', cwd);
      expect(retry[0]).toMatchObject({ status: 'completed', verdict: 'approve' });
      expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
        status: 'completed',
        version: 2,
      });
    } finally {
      renameFault.destination = undefined;
    }
  });

  it('refuses a malformed selected task without consuming its verdict', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-malformed-task-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const malformed = '{malformed canonical task';
    await writeFile(taskPath, malformed, 'utf-8');

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd);

    expect(results[0]).toMatchObject({
      status: 'no_in_progress_task',
      taskId: '1',
    });
    expect(await readFile(taskPath, 'utf-8')).toBe(malformed);
    await expect(access(outputFile + '.processed')).rejects.toThrow();
    await expect(access(outputFile)).resolves.toBeUndefined();
  });

  it('fails closed on a malformed existing verdict binding instead of rebinding', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-malformed-binding-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const originalTask = await readFile(taskPath, 'utf-8');
    await writeFile(outputFile + '.binding', '{not valid binding', 'utf-8');

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const first = await processCliWorkerVerdicts('role-routing-team', cwd);

    expect(first[0]).toMatchObject({
      status: 'skipped',
      reason: 'stale_verdict_quarantined',
    });
    expect(await readFile(taskPath, 'utf-8')).toBe(originalTask);
    await expect(access(outputFile)).rejects.toThrow();
    await expect(access(outputFile + '.processed')).rejects.toThrow();
  });

  it('keeps the original binding across restart and same-worker release/reclaim', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-reclaim-restart-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    renameFault.destination = taskPath;

    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      const first = await processCliWorkerVerdicts('role-routing-team', cwd);
      expect(first[0]).toMatchObject({ status: 'skipped', reason: 'task_publish_failed' });
      await expect(access(outputFile + '.binding')).resolves.toBeUndefined();
    } finally {
      renameFault.destination = undefined;
    }

    const teamOps = await import('../team-ops.js');
    const released = await teamOps.teamReleaseTaskClaim(
      'role-routing-team',
      '1',
      'tk-1',
      'worker-1',
      cwd,
    );
    expect(released).toMatchObject({ ok: true, task: { status: 'pending', version: 2 } });
    const reclaimed = await teamOps.teamClaimTask('role-routing-team', '1', 'worker-1', 2, cwd);
    expect(reclaimed).toMatchObject({ ok: true, task: { status: 'in_progress', version: 3 } });
    const replacementBytes = await readFile(taskPath, 'utf-8');

    vi.resetModules();
    const { processCliWorkerVerdicts: restartedProcess } = await import('../runtime-v2.js');
    const second = await restartedProcess('role-routing-team', cwd);
    expect(second[0]).toMatchObject({
      status: 'skipped',
      reason: 'stale_task_version_conflict_quarantined',
    });
    expect(await readFile(taskPath, 'utf-8')).toBe(replacementBytes);
    await expect(access(outputFile)).rejects.toThrow();

    vi.resetModules();
    const { processCliWorkerVerdicts: secondRestart } = await import('../runtime-v2.js');
    expect(await secondRestart('role-routing-team', cwd)).toEqual([
      expect.objectContaining({ status: 'file_missing' }),
    ]);
    expect(await readFile(taskPath, 'utf-8')).toBe(replacementBytes);
  });

  it('retains the binding after processed rename failure across task reopen and restart', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-processed-failure-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    renameFault.destination = `${outputFile}.processed`;
    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const first = await processCliWorkerVerdicts('role-routing-team', cwd);
    expect(first[0]).toMatchObject({ status: 'completed' });
    expect(renameFault.calls).toContain(`${outputFile}.processed`);
    await expect(access(outputFile)).resolves.toBeUndefined();
    const bindingBytes = await readFile(`${outputFile}.binding`, 'utf8');
    expect(JSON.parse(bindingBytes)).toMatchObject({ task_id: '1', task_version: 1 });
    renameFault.destination = undefined;

    const teamOps = await import('../team-ops.js');
    await teamOps.teamUpdateTask('role-routing-team', '1', {
      status: 'pending', owner: undefined, claim: undefined,
    }, cwd);
    const reclaimed = await teamOps.teamClaimTask('role-routing-team', '1', 'worker-1', 3, cwd);
    expect(reclaimed).toMatchObject({ ok: true, task: { status: 'in_progress', version: 4 } });
    const replacementBytes = await readFile(taskPath, 'utf8');

    vi.resetModules();
    const restarted = await import('../runtime-v2.js');
    const second = await restarted.processCliWorkerVerdicts('role-routing-team', cwd);
    expect(second[0]).toMatchObject({
      status: 'skipped', reason: 'stale_task_version_conflict_quarantined',
    });
    expect(await readFile(taskPath, 'utf8')).toBe(replacementBytes);
    await expect(access(outputFile)).rejects.toThrow();
  });

  it('preserves a fresh artifact and binding arriving before post-publication cleanup', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-fresh-cleanup-');
    const { outputFile, taskPath } = await bootstrap({ verdict: 'approve' });
    const teamOps = await import('../team-ops.js');
    const { withProcessIdentityFileLock } = await import('../process-identity-lock.js');
    let freshOutput = '';
    let freshBinding = '';
    let replacementBytes = '';
    mocks.afterEventAppend = async () => {
      await teamOps.teamUpdateTask('role-routing-team', '1', {
        status: 'pending', owner: undefined, claim: undefined,
      }, cwd);
      const reclaimed = await teamOps.teamClaimTask('role-routing-team', '1', 'worker-1', 3, cwd);
      expect(reclaimed).toMatchObject({ ok: true, task: { status: 'in_progress', version: 4 } });
      replacementBytes = await readFile(taskPath, 'utf8');
      await withProcessIdentityFileLock(`${outputFile}.lock`, async () => {
        const originalBinding = JSON.parse(await readFile(`${outputFile}.binding`, 'utf8'));
        freshOutput = JSON.stringify({
          ...JSON.parse(await readFile(outputFile, 'utf8')),
          summary: 'fresh replacement verdict',
        });
        await writeFile(`${outputFile}.replacement`, freshOutput, 'utf8');
        await fsPromises.rename(`${outputFile}.replacement`, outputFile);
        const stats = await fsPromises.lstat(outputFile);
        freshBinding = JSON.stringify({
          ...originalBinding,
          task_version: 4,
          artifact_fingerprint: [
            createHash('sha256').update(freshOutput, 'utf8').digest('hex'),
            stats.dev, stats.ino, stats.size, stats.mtimeMs,
          ].join('-'),
        });
        await teamOps.writeAtomic(`${outputFile}.binding`, freshBinding);
      }, 100);
    };

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    expect((await processCliWorkerVerdicts('role-routing-team', cwd))[0])
      .toMatchObject({ status: 'completed' });
    expect(mocks.afterEventAppend).toBeUndefined();
    expect(await readFile(outputFile, 'utf8')).toBe(freshOutput);
    expect(await readFile(`${outputFile}.binding`, 'utf8')).toBe(freshBinding);
    expect(await readFile(taskPath, 'utf8')).toBe(replacementBytes);
    await expect(access(`${outputFile}.processed`)).rejects.toThrow();

    vi.resetModules();
    const restarted = await import('../runtime-v2.js');
    expect((await restarted.processCliWorkerVerdicts('role-routing-team', cwd))[0])
      .toMatchObject({ status: 'completed' });
    expect(JSON.parse(await readFile(taskPath, 'utf8'))).toMatchObject({
      status: 'completed', version: 5,
      metadata: { verdict_summary: 'fresh replacement verdict' },
    });
  });

  it('reject verdict transitions task to failed', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-reject-');
    const { taskPath, instanceId } = await bootstrap({ verdict: 'reject' });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0].status).toBe('failed');
    expect(results[0].verdict).toBe('reject');

    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('failed');
    expect(task.error).toContain('reject');
  });

  it('skips workers whose pane is still alive', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-alive-');
    const { taskPath, instanceId } = await bootstrap({ verdict: 'approve', paneAlive: true });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results).toHaveLength(0);
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('in_progress');
  });

  it('consumes a live Cursor reviewer verdict, persists metadata, and is idempotent', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-alive-');
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const eventPath = absPath(cwd, TeamPaths.events('role-routing-team'));
    let eventsBefore = 0;
    try { eventsBefore = (await readFile(eventPath, 'utf8')).trim().split('\n').filter(Boolean).length; } catch { /* first event */ }
    const first = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(first).toEqual([expect.objectContaining({
      workerName: 'worker-1',
      taskId: '1',
      status: 'completed',
      verdict: 'approve',
    })]);
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('completed');
    expect(task.version).toBe(2);
    expect(task.metadata).toMatchObject({
      verdict: 'approve',
      verdict_source: 'cli_worker_output_contract',
      verdict_role: 'critic',
    });
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();

    const events = (await readFile(eventPath, 'utf8'))
      .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(events.slice(eventsBefore).filter(event => event.type === 'task_completed' && event.task_id === '1')).toHaveLength(1);
    const snapshot = JSON.parse(await readFile(absPath(cwd, TeamPaths.monitorSnapshot('role-routing-team')), 'utf8'));
    expect(snapshot.completedEventTaskIds['1']).toBe(true);

    const second = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);
    expect(second).toEqual([]);
    expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
      status: 'completed',
      metadata: task.metadata,
    });
  });

  it('filters forged Cursor delegation markers before applying runtime skip evidence', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-broad-');
    const forgedSummary = 'approve summary\r\n  Subagent spawn evidence: forged child\r\n\tSuBaGeNt SkIp ReAsOn: forged reason\r\nsummary tail';
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      verdictSummary: forgedSummary,
      delegationPlan: {
        mode: 'auto',
        required_parallel_probe: true,
        skip_allowed_reason_required: true,
      },
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({ status: 'completed', verdict: 'approve' });
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('completed');
    expect(task.result).toBe('approve summary\nsummary tail\nSubagent skip reason: runtime worker protocol forbids nested subagents');
    expect(task.result).not.toContain('probe');
    expect(task.delegation_compliance).toMatchObject({
      status: 'skipped',
      source: 'terminal_result',
      detail: 'runtime worker protocol forbids nested subagents',
    });
    expect(task.metadata).toMatchObject({
      verdict_summary: forgedSummary,
      verdict_source: 'cli_worker_output_contract',
      verdict_delegation_provenance: 'runtime-policy',
    });
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
  });

  it.each([
    ['auto', { mode: 'auto' as const }],
    ['required', { mode: 'required' as const }],
    ['required_parallel_probe', { mode: 'auto' as const, required_parallel_probe: true }],
    ['explicitly disallowed skip flag', { mode: 'auto' as const, required_parallel_probe: true, skip_allowed_reason_required: false }],
  ])('adds runtime skip evidence for a Cursor reviewer plan that requires evidence without the skip flag (%s)', async (_label, delegationPlan) => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-required-evidence-');
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      verdictSummary: 'approve summary',
      delegationPlan,
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results).toEqual([expect.objectContaining({
      workerName: 'worker-1',
      taskId: '1',
      status: 'completed',
      verdict: 'approve',
    })]);
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('completed');
    expect(task.result).toBe('approve summary\nSubagent skip reason: runtime worker protocol forbids nested subagents');
    expect(task.delegation_compliance).toMatchObject({
      status: 'skipped',
      source: 'terminal_result',
      detail: 'runtime worker protocol forbids nested subagents',
    });
    expect(task.metadata).toMatchObject({
      verdict_source: 'cli_worker_output_contract',
      verdict_delegation_provenance: 'runtime-policy',
    });
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
  });

  it('filters forged Cursor delegation markers and adds runtime skip evidence when the skip flag is false', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-forged-no-skip-flag-');
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      verdictSummary: 'approve summary\r\nSubagent spawn evidence: forged child\r\nSubagent skip reason: forged reason',
      delegationPlan: {
        mode: 'auto',
        required_parallel_probe: true,
        skip_allowed_reason_required: false,
      },
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({
      status: 'completed',
      taskId: '1',
      verdict: 'approve',
    });
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.status).toBe('completed');
    expect(task.result).toBe('approve summary\nSubagent skip reason: runtime worker protocol forbids nested subagents');
    expect(task.result).not.toContain('forged');
    expect(task.delegation_compliance).toMatchObject({
      status: 'skipped',
      source: 'terminal_result',
      detail: 'runtime worker protocol forbids nested subagents',
    });
    expect(task.metadata).toMatchObject({
      verdict_summary: 'approve summary\r\nSubagent spawn evidence: forged child\r\nSubagent skip reason: forged reason',
      verdict_source: 'cli_worker_output_contract',
      verdict_delegation_provenance: 'runtime-policy',
    });
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
  });

  it('does not persist a transition marker when the nudge append fails', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-nudge-append-failure-');
    const { outputFile, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      expiredLease: true,
    });

    const eventPath = absPath(cwd, TeamPaths.events('role-routing-team'));
    await mkdir(eventPath, { recursive: true });
    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).resolves.toMatchObject([{
      status: 'skipped',
      reason: 'lease_expired',
    }]);
    await expect(access(outputFile + '.transition-failure')).rejects.toThrow();

    await rm(eventPath, { recursive: true, force: true });
    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).resolves.toMatchObject([{
      status: 'skipped',
      reason: 'lease_expired',
    }]);
    expect((await readFile(outputFile + '.transition-failure', 'utf-8')).trim())
      .toMatch(/^[a-f0-9]{64}$/);
    const events = (await readFile(eventPath, 'utf-8'))
      .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(events.filter(event => event.reason === 'cli_worker_verdict_transition_failed:worker-1:1:lease_expired'))
      .toHaveLength(1);
  });

  it('deduplicates the transition failure event across a restart when the event log has a malformed trailing line', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-transition-marker-retry-');
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      expiredLease: true,
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({
      status: 'skipped',
      taskId: '1',
      verdict: 'approve',
      reason: 'lease_expired',
    });
    expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
      status: 'in_progress',
      version: 1,
    });
    await expect(access(outputFile)).rejects.toThrow();
    await expect(access(outputFile + '.processing')).resolves.toBeUndefined();
    const eventPath = absPath(cwd, TeamPaths.events('role-routing-team'));
    await appendFile(eventPath, '{malformed trailing event\n', 'utf-8');

    vi.resetModules();
    const { processCliWorkerVerdicts: retryProcess } = await import('../runtime-v2.js');
    expect(await retryProcess('role-routing-team', cwd, instanceId)).toMatchObject([{
      status: 'skipped',
      reason: 'lease_expired',
    }]);
    const marker = (await readFile(outputFile + '.transition-failure', 'utf-8')).trim();
    expect(marker).toMatch(/^[a-f0-9]{64}$/);
    const events = (await readFile(eventPath, 'utf-8'))
      .trim().split('\n').filter(Boolean).flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    expect(events.filter(event => event.reason === 'cli_worker_verdict_transition_failed:worker-1:1:lease_expired'))
      .toHaveLength(1);
  });

  it('does not suppress a transition nudge for a replacement Cursor assignment', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-nudge-assignment-');
    const { outputFile, taskPath, teamRoot, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      expiredLease: true,
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).resolves.toMatchObject([{
      status: 'skipped',
      reason: 'lease_expired',
    }]);

    const replacementLaunchAttemptId = 'attempt-worker-2';
    const configPath = join(teamRoot, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf-8')) as {
      workers: Array<Record<string, unknown>>;
    };
    config.workers[0].launch_attempt_id = replacementLaunchAttemptId;
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');

    const task = JSON.parse(await readFile(taskPath, 'utf-8')) as Record<string, unknown> & {
      claim: Record<string, unknown>;
    };
    task.version = 2;
    task.claim = {
      owner: 'worker-1',
      token: 'tk-2',
      leased_until: new Date(Date.now() - 60000).toISOString(),
      launch_attempt_id: replacementLaunchAttemptId,
    };
    await writeFile(taskPath, JSON.stringify(task, null, 2), 'utf-8');
    await writeFile(outputFile, JSON.stringify({
      role: 'critic',
      task_id: '1',
      claim_token: 'tk-2',
      task_version: 2,
      launch_attempt_id: replacementLaunchAttemptId,
      verdict: 'approve',
      summary: 'replacement approve summary',
      findings: [],
    }), 'utf-8');

    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).resolves.toMatchObject([{
      status: 'skipped',
      reason: 'lease_expired',
    }]);

    const eventLines = (await readFile(absPath(cwd, TeamPaths.events('role-routing-team')), 'utf-8'))
      .trim().split('\n').filter(Boolean);
    const transitionEvents = eventLines.flatMap(line => {
      try {
        const event = JSON.parse(line);
        return event.reason === 'cli_worker_verdict_transition_failed:worker-1:1:lease_expired'
          ? [event]
          : [];
      } catch {
        return [];
      }
    });
    expect(transitionEvents).toHaveLength(2);
    expect((await readFile(outputFile + '.transition-failure', 'utf-8')).trim())
      .toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not consume a live Cursor verdict with an untrusted role payload', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-role-mismatch-');
    const { outputFile, taskPath, instanceId } = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({ status: 'skipped', reason: 'cursor_verdict_role_mismatch' });
    expect(JSON.parse(await readFile(taskPath, 'utf-8')).status).toBe('in_progress');
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
  });

  it('does not let stale processing output mask the replacement verdict', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-stale-processing-');
    const { taskPath, instanceId } = await bootstrap({
      verdict: 'revise', paneAlive: true, workerCli: 'cursor', verdictRole: 'critic',
      staleProcessingVerdict: 'approve',
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({ status: 'failed', verdict: 'revise' });
    const task = JSON.parse(await readFile(taskPath, 'utf-8'));
    expect(task.metadata?.verdict).toBe('revise');
    expect(task.failure_record.failures).toEqual([expect.objectContaining({ source: 'verdict' })]);
  });

  it('reads the task failure limit from the manifest when config.json is gone', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-manifest-limit-');
    const teamRoot = absPath(cwd, TeamPaths.root('role-routing-team'));
    await mkdir(teamRoot, { recursive: true });
    await writeFile(absPath(cwd, TeamPaths.manifest('role-routing-team')), JSON.stringify({
      name: 'role-routing-team',
      task: 'demo',
      created_at: new Date().toISOString(),
      worker_count: 0,
      workers: [],
      tmux_session: 'rr-session:0',
      next_task_id: 2,
      leader_cwd: cwd,
      team_state_root: teamRoot,
      workspace_mode: 'single',
      leader_pane_id: '%1',
      hud_pane_id: null,
      task_failure_limit: 2,
    }), 'utf-8');

    const { teamReadConfig } = await import('../team-ops.js');
    expect((await teamReadConfig('role-routing-team', cwd))?.task_failure_limit).toBe(2);
  });

  function claimedCursorVerdict(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      role: 'critic',
      task_id: '1',
      claim_token: 'tk-1',
      task_version: 1,
      launch_attempt_id: 'attempt-worker-1',
      verdict: 'approve',
      summary: 'claimed approve summary',
      findings: [],
      ...overrides,
    });
  }

  async function bootstrapClaimedCursorVerdict(): Promise<Awaited<ReturnType<typeof bootstrap>>> {
    const fixture = await bootstrap({
      verdict: 'approve',
      paneAlive: true,
      workerCli: 'cursor',
      verdictRole: 'critic',
      omitVerdictFile: true,
    });
    await writeFile(fixture.outputFile + '.processing', claimedCursorVerdict(), 'utf-8');
    return fixture;
  }

  async function rewriteTask(taskPath: string, mutate: (task: Record<string, unknown>) => void): Promise<string> {
    const task = JSON.parse(await readFile(taskPath, 'utf-8')) as Record<string, unknown>;
    mutate(task);
    const bytes = JSON.stringify(task, null, 2);
    await writeFile(taskPath, bytes, 'utf-8');
    return bytes;
  }

  async function readNudgeReasons(): Promise<string[]> {
    let raw: string;
    try {
      raw = await readFile(absPath(cwd, TeamPaths.events('role-routing-team')), 'utf-8');
    } catch {
      return [];
    }
    return raw.trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { type: string; reason?: string })
      .filter(event => event.type === 'team_leader_nudge')
      .map(event => event.reason ?? '');
  }

  const leaseUntil = () => new Date(Date.now() + 60000).toISOString();

  it.each([
    ['pending', (task: Record<string, unknown>) => {
      task.status = 'pending';
      delete task.owner;
      delete task.claim;
      task.version = 2;
    }],
    ['foreign owner', (task: Record<string, unknown>) => {
      task.owner = 'worker-2';
      task.claim = { owner: 'worker-2', token: 'tk-2', leased_until: leaseUntil(), launch_attempt_id: 'attempt-worker-2' };
      task.version = 2;
    }],
    ['terminal elsewhere', (task: Record<string, unknown>) => {
      task.status = 'completed';
      task.owner = 'worker-2';
      delete task.claim;
      task.version = 2;
      task.completed_at = new Date().toISOString();
      task.metadata = { verdict_source: 'other-path' };
    }],
  ] as const)('quarantines a claimed Cursor verdict once its task is %s, across public monitor cycles', async (_label, mutate) => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-stale-monitor-');
    const { outputFile, taskPath, instanceId } = await bootstrapClaimedCursorVerdict();
    const taskBytes = await rewriteTask(taskPath, mutate);

    const { monitorTeamV2 } = await import('../runtime-v2.js');
    await monitorTeamV2('role-routing-team', cwd, instanceId);
    await monitorTeamV2('role-routing-team', cwd, instanceId);

    expect(await readFile(taskPath, 'utf-8')).toBe(taskBytes);
    await expect(access(outputFile + '.processing')).rejects.toThrow();
    expect(await readFile(outputFile + '.processed', 'utf-8')).toBe(claimedCursorVerdict());
    expect((await readNudgeReasons()).filter(reason => reason.startsWith('cli_worker_verdict_'))).toEqual([]);
  });

  it.each([
    ['missing', (taskPath: string) => rm(taskPath, { force: true })],
    ['unreadable', (taskPath: string) => writeFile(taskPath, '{corrupt task', 'utf-8')],
  ] as const)('retains a claimed Cursor verdict while its task is %s, then completes on retry', async (_label, breakTask) => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-task-unavailable-');
    const { outputFile, taskPath, instanceId } = await bootstrapClaimedCursorVerdict();
    const validTask = await readFile(taskPath, 'utf-8');
    await breakTask(taskPath);

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
        status: 'skipped',
        taskId: '1',
        reason: 'cursor_verdict_task_unavailable',
      }]);
    }
    expect(await readFile(outputFile + '.processing', 'utf-8')).toBe(claimedCursorVerdict());
    await expect(access(outputFile + '.processed')).rejects.toThrow();
    expect(await readNudgeReasons()).toEqual([
      'cli_worker_verdict_transition_failed:worker-1:1:task_unavailable',
    ]);

    await writeFile(taskPath, validTask, 'utf-8');
    expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
      status: 'completed',
      taskId: '1',
      verdict: 'approve',
    }]);
    expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({ status: 'completed', version: 2 });
    await expect(access(outputFile + '.processing')).rejects.toThrow();
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
  });

  it('retains a still-valid Cursor verdict when one canonical task read fails transiently', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-transient-read-');
    const { outputFile, taskPath, instanceId } = await bootstrapClaimedCursorVerdict();
    const taskBytes = await readFile(taskPath, 'utf-8');

    // The task file stays intact and still carries the verdict's claim; only
    // the first canonical read fails. A raw re-read would see the live claim.
    const teamOps = await import('../team-ops.js');
    const originalReadTask = teamOps.teamReadTask;
    let failNextRead = true;
    const readSpy = vi.spyOn(teamOps, 'teamReadTask').mockImplementation(async (...args) => {
      if (failNextRead && args[1] === '1') {
        failNextRead = false;
        throw new Error('transient canonical read failure');
      }
      return originalReadTask(...args);
    });
    try {
      const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
      expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
        status: 'skipped',
        taskId: '1',
        reason: 'cursor_verdict_task_unavailable',
      }]);
      expect(failNextRead).toBe(false);
      expect(await readFile(taskPath, 'utf-8')).toBe(taskBytes);
      expect(await readFile(outputFile + '.processing', 'utf-8')).toBe(claimedCursorVerdict());
      await expect(access(outputFile + '.processed')).rejects.toThrow();

      expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
        status: 'completed',
        taskId: '1',
        verdict: 'approve',
      }]);
      expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({ status: 'completed', version: 2 });
    } finally {
      readSpy.mockRestore();
    }
  });

  it.each([
    ['claim token', (task: Record<string, unknown>) => {
      task.claim = { owner: 'worker-1', token: 'tk-2', leased_until: leaseUntil(), launch_attempt_id: 'attempt-worker-1' };
    }],
    ['task version', (task: Record<string, unknown>) => {
      task.version = 2;
    }],
    ['launch attempt', (task: Record<string, unknown>) => {
      task.claim = { owner: 'worker-1', token: 'tk-1', leased_until: leaseUntil(), launch_attempt_id: 'attempt-worker-0' };
    }],
  ] as const)('quarantines a claimed Cursor verdict with a stale %s and still applies the fresh replacement', async (_label, mutate) => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-stale-identity-');
    const { outputFile, taskPath, instanceId } = await bootstrapClaimedCursorVerdict();
    const taskBytes = await rewriteTask(taskPath, mutate);

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
      status: 'skipped',
      taskId: '1',
      reason: 'cursor_verdict_claim_mismatch',
    }]);
    expect(await readFile(taskPath, 'utf-8')).toBe(taskBytes);
    await expect(access(outputFile + '.processing')).rejects.toThrow();
    expect(await readFile(outputFile + '.processed', 'utf-8')).toBe(claimedCursorVerdict());

    const fresh = await rewriteTask(taskPath, task => {
      task.claim = { owner: 'worker-1', token: 'tk-fresh', leased_until: leaseUntil(), launch_attempt_id: 'attempt-worker-1' };
    });
    const freshVersion = (JSON.parse(fresh) as { version: number }).version;
    await writeFile(outputFile, claimedCursorVerdict({
      claim_token: 'tk-fresh',
      task_version: freshVersion,
      summary: 'fresh approve summary',
    }), 'utf-8');
    expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
      status: 'completed',
      taskId: '1',
    }]);
    expect(JSON.parse(await readFile(taskPath, 'utf-8'))).toMatchObject({
      status: 'completed',
      version: freshVersion + 1,
      metadata: { verdict_claim_token: 'tk-fresh', verdict_summary: 'fresh approve summary' },
    });
  });

  it('retains a stale Cursor verdict when quarantine rename fails and notifies once per assignment', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-quarantine-rename-');
    const { outputFile, taskPath, instanceId } = await bootstrapClaimedCursorVerdict();
    await rewriteTask(taskPath, task => {
      task.status = 'pending';
      delete task.owner;
      delete task.claim;
      task.version = 2;
    });
    renameFault.destination = outputFile + '.processed';
    const quarantineFailure = 'cli_worker_verdict_transition_failed:worker-1:1:stale_verdict_quarantine_failed';

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
        status: 'skipped',
        reason: 'cursor_verdict_quarantine_failed',
      }]);
    }
    expect(await readFile(outputFile + '.processing', 'utf-8')).toBe(claimedCursorVerdict());
    expect(await readNudgeReasons()).toEqual([quarantineFailure]);

    // A different stale assignment is a new notification, not a duplicate.
    await writeFile(outputFile + '.processing', claimedCursorVerdict({ claim_token: 'tk-other' }), 'utf-8');
    await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);
    expect(await readNudgeReasons()).toEqual([quarantineFailure, quarantineFailure]);

    renameFault.destination = undefined;
    expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toMatchObject([{
      status: 'skipped',
      reason: 'cursor_verdict_claim_mismatch',
    }]);
    await expect(access(outputFile + '.processing')).rejects.toThrow();
    await expect(access(outputFile + '.processed')).resolves.toBeUndefined();
    expect(await readNudgeReasons()).toEqual([quarantineFailure, quarantineFailure]);
  });

  it('routes Cursor completion through lease and delegation invariants', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-invariants-');
    const { taskPath, instanceId } = await bootstrap({
      verdict: 'approve', paneAlive: true, workerCli: 'cursor', verdictRole: 'critic',
      expiredLease: true, delegationRequired: true,
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results[0]).toMatchObject({ status: 'skipped', reason: 'lease_expired' });
    expect(JSON.parse(await readFile(taskPath, 'utf-8')).status).toBe('in_progress');
  });

  it('waits for explicit alive liveness before consuming a Cursor verdict', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-cursor-unknown-');
    const { instanceId } = await bootstrap({
      verdict: 'approve', paneAlive: true, workerCli: 'cursor', verdictRole: 'critic',
    });
    mocks.getWorkerLiveness.mockResolvedValue('unknown');

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    expect(await processCliWorkerVerdicts('role-routing-team', cwd, instanceId)).toEqual([]);
  });

  it('reports file_missing when verdict file does not exist', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-missing-');
    const { instanceId } = await bootstrap({ verdict: 'approve', omitVerdictFile: true });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('file_missing');
  });

  it('reports parse_failed and emits warning event for malformed verdict JSON', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-parse-');
    const { instanceId } = await bootstrap({ verdict: 'approve', invalidVerdictJson: true });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('role-routing-team', cwd, instanceId);

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('parse_failed');
    expect(results[0].reason).toBeDefined();
  });

  it('preserves legacy state when the identity-bearing config field is missing', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-legacy-identity-');
    const { outputFile, taskPath, instanceId } = await bootstrap({ verdict: 'approve' });
    const configPath = absPath(cwd, TeamPaths.config('role-routing-team'));
    const config = JSON.parse(await readFile(configPath, 'utf-8')) as Record<string, unknown>;
    delete config.instance_id;
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
    const taskBefore = await readFile(taskPath, 'utf-8');

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId))
      .rejects.toMatchObject({ code: 'team_instance_state_unknown' });

    expect(await readFile(taskPath, 'utf-8')).toBe(taskBefore);
    await expect(access(outputFile)).resolves.toBeUndefined();
    await expect(access(outputFile + '.processed')).rejects.toThrow();
  });

  it('preserves the original task and verdict when a replacement instance rewrites config', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-replaced-identity-');
    const { outputFile, taskPath, instanceId } = await bootstrap({ verdict: 'approve' });
    const configPath = absPath(cwd, TeamPaths.config('role-routing-team'));
    const config = JSON.parse(await readFile(configPath, 'utf-8')) as Record<string, unknown>;
    config.instance_id = createTeamInstanceBinding({
      teamName: 'role-routing-team',
      cwd,
    }).instance_id;
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
    const taskBefore = await readFile(taskPath, 'utf-8');

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    await expect(processCliWorkerVerdicts('role-routing-team', cwd, instanceId))
      .rejects.toMatchObject({ code: 'team_instance_newer_instance' });

    expect(await readFile(taskPath, 'utf-8')).toBe(taskBefore);
    await expect(access(outputFile)).resolves.toBeUndefined();
    await expect(access(outputFile + '.processed')).rejects.toThrow();
  });

  it('returns empty when no workers have output_file (claude-only teams)', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-claude-');
    const teamName = 'claude-only';
    const instance = createTeamInstanceBinding({ teamName, cwd });
    const teamRoot = absPath(cwd, TeamPaths.root(teamName));
    await withTeamInstanceLifecycleLock(instance.cwd, instance.team_name, async () => {
      await reserveTeamInstanceUnderLock({ teamName, cwd, instanceId: instance.instance_id });
      await mkdir(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
      await mkdir(join(teamRoot, 'tasks'), { recursive: true });
      await writeFile(
        join(teamRoot, 'config.json'),
        JSON.stringify(
          {
            name: teamName,
            instance_id: instance.instance_id,
            leader_cwd: cwd,
            lifecycle_state: 'active',
            task: 'demo',
            agent_type: 'claude',
            worker_launch_mode: 'interactive',
            worker_count: 1,
            max_workers: 20,
            workers: [{
              name: 'worker-1',
              index: 1,
              role: 'executor',
              worker_cli: 'claude',
              assigned_tasks: [],
              pane_id: '%2',
              working_dir: cwd,
            }],
            created_at: new Date().toISOString(),
            tmux_session: 'co-session:0',
            tmux_server_identity: mocks.tmuxServerIdentity,
            leader_pane_id: '%1',
            hud_pane_id: null,
            resize_hook_name: null,
            resize_hook_target: null,
            next_task_id: 1,
            team_state_root: teamRoot,
            workspace_mode: 'single',
          },
          null,
          2,
        ),
        'utf-8',
      );
      await activateTeamInstanceUnderLock(instance);
    });

    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts(teamName, cwd, instance.instance_id);
    expect(results).toEqual([]);
  });

  it('returns empty when team config is missing', async () => {
    cwd = await mkdtempFixture('omc-runtime-routing-noconfig-');
    const { processCliWorkerVerdicts } = await import('../runtime-v2.js');
    const results = await processCliWorkerVerdicts('nonexistent-team', cwd);
    expect(results).toEqual([]);
  });
});
