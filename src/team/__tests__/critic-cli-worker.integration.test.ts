import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';

vi.mock('../tmux-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../tmux-session.js')>(),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
}));

const sendProbe = vi.hoisted(() => ({
  beforeSend: undefined as undefined | (() => Promise<void>),
}));

vi.mock('../api-interop.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../api-interop.js')>();
  return {
    ...actual,
    executeTeamApiOperation: async (...args: Parameters<typeof actual.executeTeamApiOperation>) => {
      if (args[0] === 'send-message') await sendProbe.beforeSend?.();
      return actual.executeTeamApiOperation(...args);
    },
  };
});

import { processCliWorkerVerdicts } from '../runtime-v2.js';

/**
 * AC-7 integration smoke: simulate a critic CLI worker by writing a verdict.json
 * to disk (as the codex CLI worker would on exit), then drive the post-exit
 * handler to confirm the task transitions correctly + verdict metadata persists.
 */
describe('critic CLI worker integration (AC-7)', () => {
  async function runCriticVerdict(
    verdict: 'approve' | 'reject',
    scenario: { priorFailures?: number; otherTaskInProgress?: boolean } = {},
  ) {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-critic-integration-'));
    vi.stubEnv('HOME', cwd);
    vi.stubEnv('USERPROFILE', cwd);
    vi.stubEnv('OMC_STATE_DIR', join(cwd, 'omc-state'));
    try {
      const teamName = 'critic-int';
      const instance = createTeamInstanceBinding({ teamName, cwd });
      await withTeamInstanceLifecycleLock(instance.cwd, instance.team_name, async () => {
        await reserveTeamInstanceUnderLock({ teamName, cwd, instanceId: instance.instance_id });
      });
      const teamRoot = absPath(cwd, TeamPaths.root(teamName));
      mkdirSync(join(teamRoot, 'tasks'), { recursive: true });
      mkdirSync(join(teamRoot, 'workers', 'worker-critic'), { recursive: true });

      const outputFile = join(teamRoot, 'workers', 'worker-critic', 'verdict.json');

      writeFileSync(
        join(teamRoot, 'config.json'),
        JSON.stringify(
          {
            name: teamName,
            instance_id: instance.instance_id,
            leader_cwd: cwd,
            lifecycle_state: 'active',
            task: 'integration smoke',
            agent_type: 'codex',
            worker_launch_mode: 'interactive',
            worker_count: 1,
            max_workers: 20,
            workers: [
              {
                name: 'worker-critic',
                index: 1,
                role: 'critic',
                worker_cli: 'codex',
                assigned_tasks: scenario.otherTaskInProgress ? ['1', '2'] : ['1'],
                pane_id: '%dead',
                working_dir: cwd,
                output_file: outputFile,
              },
            ],
            created_at: new Date().toISOString(),
            tmux_session: 'critic-int:0',
            tmux_server_identity: { socket_path: '/tmp/omc-test-tmux.sock', server_pid: 4242, process_started_at: 'test:1700000000' },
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

      const earlierFailure = {
        at: '2026-12-30T10:00:00.000Z',
        worker: 'worker-critic',
        reason: 'cli_worker_verdict:reject:earlier review',
        source: 'verdict',
      };
      const priorFailures = scenario.priorFailures ?? 0;
      const taskPath = join(teamRoot, 'tasks', 'task-1.json');
      writeFileSync(
        taskPath,
        JSON.stringify(
          {
            id: '1',
            subject: 'integration test',
            description: 'critic verdict integration',
            status: 'in_progress',
            owner: 'worker-critic',
            role: 'critic',
            created_at: new Date().toISOString(),
            ...(priorFailures > 0
              ? {
                  failure_record: {
                    count: priorFailures,
                    total: priorFailures,
                    failures: Array.from({ length: priorFailures }, () => earlierFailure),
                  },
                }
              : {}),
          },
          null,
          2,
        ),
        'utf-8',
      );
      const otherTaskPath = join(teamRoot, 'tasks', 'task-2.json');
      if (scenario.otherTaskInProgress) {
        writeFileSync(
          otherTaskPath,
          JSON.stringify(
            {
              id: '2',
              subject: 'second integration task',
              description: 'still in progress',
              status: 'in_progress',
              owner: 'worker-critic',
              created_at: new Date().toISOString(),
            },
            null,
            2,
          ),
          'utf-8',
        );
      }

      // Simulate critic worker writing verdict before exit
      writeFileSync(
        outputFile,
        JSON.stringify({
          role: 'critic',
          task_id: '1',
          verdict,
          summary: verdict === 'approve' ? 'integration smoke ok' : 'integration smoke rejected',
          findings: verdict === 'approve' ? [] : [{ severity: 'major', message: 'integration smoke fails' }],
        }),
        'utf-8',
      );
      await withTeamInstanceLifecycleLock(instance.cwd, instance.team_name, async () => {
        await activateTeamInstanceUnderLock(instance);
      });

      // A send to the leader must find the team lock free: the notice goes out after the verdict pass released it.
      const sendLockFree: boolean[] = [];
      sendProbe.beforeSend = () => withTeamInstanceLifecycleLock(cwd, teamName, () => undefined, 0)
        .then(() => { sendLockFree.push(true); }, () => { sendLockFree.push(false); });

      const { readTeamConfig } = await import('../monitor.js');
      expect((await readTeamConfig(teamName, cwd))?.workers[0]?.output_file).toBe(outputFile);
      const results = await processCliWorkerVerdicts(teamName, cwd, instance.instance_id);
      const finalTask = JSON.parse(readFileSync(taskPath, 'utf-8'));
      const otherTask = scenario.otherTaskInProgress ? JSON.parse(readFileSync(otherTaskPath, 'utf-8')) : null;
      const leaderMailboxPath = absPath(cwd, TeamPaths.mailbox(teamName, 'leader-fixed'));
      const leaderMessages = existsSync(leaderMailboxPath)
        ? (JSON.parse(readFileSync(leaderMailboxPath, 'utf-8')) as { messages: Array<{ body: string }> }).messages
        : [];
      return {
        results,
        finalTask,
        otherTask,
        leaderMessages,
        sendLockFree,
        processed: existsSync(outputFile + '.processed'),
      };
    } finally {
      sendProbe.beforeSend = undefined;
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it('verdict.json from codex critic worker drives task to completed', async () => {
    const { results, finalTask, processed } = await runCriticVerdict('approve');
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('completed');

    expect(finalTask.status).toBe('completed');
    expect(finalTask.version).toBe(2);
    expect(finalTask.metadata?.verdict).toBe('approve');
    expect(finalTask.metadata?.verdict_role).toBe('critic');
    expect(processed).toBe(true);
  });

  it('reject verdict from codex critic worker records one verdict failure on the task', async () => {
    const { results, finalTask } = await runCriticVerdict('reject');
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('failed');

    expect(finalTask.status).toBe('failed');
    expect(finalTask.failure_record.count).toBe(1);
    expect(finalTask.failure_record.failures[0].source).toBe('verdict');
  });

  it('a third rejecting verdict while another task is in progress sends the leader one message after the team lock is released', async () => {
    const { results, finalTask, otherTask, leaderMessages, sendLockFree } = await runCriticVerdict('reject', {
      priorFailures: 2,
      otherTaskInProgress: true,
    });
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('failed');

    expect(finalTask.status).toBe('failed');
    expect(finalTask.failure_record.count).toBe(3);
    expect(otherTask.status).toBe('in_progress');
    expect(sendLockFree).toEqual([true]);
    expect(leaderMessages).toHaveLength(1);
    expect(leaderMessages[0].body).toContain('Task 1 failed 3 times');
  });
});
