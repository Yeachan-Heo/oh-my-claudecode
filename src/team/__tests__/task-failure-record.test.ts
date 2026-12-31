import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { notifyTaskBlocked } from '../task-failure-notice.js';
import {
  readTaskFailureRecord,
  recordTaskFailure,
  recordTaskInterruption,
  renderTaskFailureLines,
} from '../state/task-failures.js';
import { formatOmcCliInvocation } from '../../utils/omc-cli-rendering.js';
import type { TeamTask, TeamTaskFailureRecord } from '../types.js';

vi.mock('../api-interop.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api-interop.js')>();
  return { ...original, executeTeamApiOperation: vi.fn(original.executeTeamApiOperation) };
});

const TEAM = 'task-failure-record-team';
const WORKER = 'worker-1';
const AT = '2026-03-06T00:00:00.000Z';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let nextTaskId = 1;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-team-failure-record-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  nextTaskId = 1;
  await setupTeam();
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
  await rm(cwd, { recursive: true, force: true });
});

async function setupTeam(): Promise<void> {
  const dir = join(getOmcRoot(cwd), 'state', 'team', TEAM);
  await mkdir(join(dir, 'tasks'), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    name: TEAM,
    task: 'failure record',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-03-06T00:00:00.000Z',
    next_task_id: 2,
  }, null, 2));
}

async function createPendingTask(): Promise<string> {
  const id = String(nextTaskId++);
  const dir = join(getOmcRoot(cwd), 'state', 'team', TEAM, 'tasks');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `task-${id}.json`), JSON.stringify({
    id,
    subject: 'Failure record check',
    description: 'Exercise the task failure record',
    status: 'pending',
    owner: WORKER,
    created_at: new Date().toISOString(),
    version: 1,
  }, null, 2));
  return id;
}

async function claim(taskId: string): Promise<string> {
  const result = await executeTeamApiOperation('claim-task', {
    team_name: TEAM,
    task_id: taskId,
    worker: WORKER,
  }, cwd);
  if (!result.ok) throw new Error(`claim-task failed: ${JSON.stringify(result)}`);
  const data = result.data as { ok: boolean; claimToken?: string };
  expect(data.ok).toBe(true);
  return data.claimToken!;
}

async function fail(taskId: string, claimToken: string, error?: string): Promise<void> {
  const result = await executeTeamApiOperation('transition-task-status', {
    team_name: TEAM,
    task_id: taskId,
    from: 'in_progress',
    to: 'failed',
    claim_token: claimToken,
    ...(error === undefined ? {} : { error }),
  }, cwd);
  if (!result.ok) throw new Error(`transition-task-status failed: ${JSON.stringify(result)}`);
  expect((result.data as { ok: boolean }).ok).toBe(true);
}

async function readFailureRecord(taskId: string): Promise<TeamTaskFailureRecord | undefined> {
  const result = await executeTeamApiOperation('read-task', { team_name: TEAM, task_id: taskId }, cwd);
  if (!result.ok) throw new Error(`read-task failed: ${JSON.stringify(result)}`);
  return (result.data as { task: { failure_record?: TeamTaskFailureRecord } }).task.failure_record;
}

describe('task failure record written by transitionTaskStatus', () => {
  it('counts each failure of a task and keeps the reasons in order', async () => {
    const taskId = await createPendingTask();
    const firstToken = await claim(taskId);
    await fail(taskId, firstToken, 'tests red');
    const secondToken = await claim(taskId);
    await fail(taskId, secondToken, 'tests red');

    const record = await readFailureRecord(taskId);
    expect(record).toMatchObject({ count: 2, total: 2, retries: [] });
    expect(record?.failures.map(failure => failure.reason)).toEqual(['tests red', 'tests red']);
    expect(record?.failures.every(failure => failure.worker === WORKER && failure.source === 'worker')).toBe(true);
  });

  it('records "no reason given" when the failure carries no error text', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId));

    const record = await readFailureRecord(taskId);
    expect(record?.failures.map(failure => failure.reason)).toEqual(['no reason given']);
  });

  it('keeps the reason on one line and within 500 characters', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId), `${'a'.repeat(450)}\n${'b'.repeat(449)}`);

    const reason = (await readFailureRecord(taskId))?.failures[0]?.reason;
    expect(reason).toBe(`${'a'.repeat(450)} ${'b'.repeat(49)}`);
    expect(reason?.length).toBe(500);
  });

  it('keeps the failure count when a claim is released after one failure', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId), 'tests red');
    const claimToken = await claim(taskId);

    const released = await executeTeamApiOperation('release-task-claim', {
      team_name: TEAM,
      task_id: taskId,
      claim_token: claimToken,
      worker: WORKER,
    }, cwd);
    if (!released.ok) throw new Error(`release-task-claim failed: ${JSON.stringify(released)}`);
    expect((released.data as { ok: boolean }).ok).toBe(true);
    expect((await readFailureRecord(taskId))?.count).toBe(1);
  });
});

describe('task failure record helpers', () => {
  it('keeps the ten newest failures and counts all twelve', () => {
    let task: { failure_record?: unknown } = {};
    for (let index = 1; index <= 12; index += 1) {
      task = {
        failure_record: recordTaskFailure(task, {
          worker: WORKER,
          reason: `failure ${index}`,
          source: 'worker',
          at: new Date().toISOString(),
        }),
      };
    }

    const record = readTaskFailureRecord(task);
    expect(record.total).toBe(12);
    expect(record.count).toBe(12);
    expect(record.failures.map(failure => failure.reason)).toEqual(
      Array.from({ length: 10 }, (_, offset) => `failure ${offset + 3}`),
    );
  });

  it('takes the count from the failure list when the stored count is not a valid number', () => {
    const failure = { at: '2026-03-06T00:00:00.000Z', worker: WORKER, reason: 'tests red', source: 'worker' };
    const record = readTaskFailureRecord({
      failure_record: { count: 'x', total: 2, failures: [failure, failure], retries: [] },
    });
    expect(record.count).toBe(2);
  });

  it('counts a repeated interruption from the same recovery once', () => {
    const first = recordTaskInterruption({}, 'recovery-1');
    const second = recordTaskInterruption({ failure_record: first }, 'recovery-1');
    expect(second.interruptions?.count).toBe(1);
  });
});

/** The retry command as the code renders it for this install, so the test does not depend on `omc` being on PATH. */
function retryCommand(args: string): string {
  return formatOmcCliInvocation(`team retry ${TEAM} ${args}`);
}

function failedTask(id: string, reasons: string[], owner = WORKER, subject = 'Fix parser'): TeamTask {
  let failure_record: TeamTaskFailureRecord | undefined;
  for (const reason of reasons) {
    failure_record = recordTaskFailure({ failure_record }, { worker: owner, reason, source: 'worker', at: AT });
  }
  return { id, subject, description: '', status: 'failed', owner, created_at: AT, failure_record } as TeamTask;
}

function interruptedTask(id: string, interruptions: number): TeamTask {
  let failure_record: TeamTaskFailureRecord | undefined;
  for (let index = 1; index <= interruptions; index += 1) {
    failure_record = recordTaskInterruption({ failure_record }, `recovery-${index}`);
  }
  return { id, subject: 'Export', description: '', status: 'in_progress', owner: WORKER, created_at: AT, failure_record } as TeamTask;
}

describe('renderTaskFailureLines', () => {
  it('renders a blocked task with its reasons and the override command', () => {
    const lines = renderTaskFailureLines(
      [failedTask('4', ['tests red', 'tests red', 'migration timed out'], WORKER, 'Migrate schema')],
      3,
      TEAM,
      [WORKER],
    );

    expect(lines).toEqual([
      `task_blocked_after_failures=4 failures=3/3 subject="Migrate schema" next=${JSON.stringify(retryCommand("4 --override '<why it can work now>'"))}`,
      `  failure 1 ${WORKER}: tests red`,
      `  failure 2 ${WORKER}: tests red`,
      `  failure 3 ${WORKER}: migration timed out`,
    ]);
  });

  it('renders a failed task under the limit with its last reason and a plain retry', () => {
    expect(renderTaskFailureLines([failedTask('2', ['tests red'])], 3, TEAM, [WORKER])).toEqual([
      `task_failed=2 failures=1/3 subject="Fix parser" last_reason="tests red" next=${JSON.stringify(retryCommand('2'))}`,
    ]);
  });

  it('leaves a placeholder worker in the retry command when the owner is no longer in the team', () => {
    const [line] = renderTaskFailureLines([failedTask('2', ['tests red'], 'worker-2')], 3, TEAM, [WORKER]);

    expect(line).toContain(`next=${JSON.stringify(retryCommand('2 --worker <name>'))}`);
    expect(line).not.toContain('worker-2');
  });

  it('names the last failing worker in the retry command when that worker is still in the team', () => {
    const task = {
      ...failedTask('2', ['tests red'], 'worker-2'),
      failure_record: recordTaskFailure({}, { worker: WORKER, reason: 'tests red', source: 'worker', at: AT }),
    } as TeamTask;
    const [line] = renderTaskFailureLines([task], 3, TEAM, [WORKER]);

    expect(line).toContain(`next=${JSON.stringify(retryCommand(`2 --worker ${WORKER}`))}`);
  });

  it('counts failures without a limit when the limit is 0, and never blocks', () => {
    expect(renderTaskFailureLines([failedTask('2', ['tests red', 'lint red', 'types red'])], 0, TEAM, [WORKER])).toEqual([
      `task_failed=2 failures=3 subject="Fix parser" last_reason="types red" next=${JSON.stringify(retryCommand('2'))}`,
    ]);
  });

  it('renders nothing for completed tasks and for tasks without interruptions', () => {
    const completed = { ...failedTask('1', ['tests red']), status: 'completed' } as TeamTask;
    const pending = { id: '3', subject: 'Plain', description: '', status: 'pending', created_at: AT } as TeamTask;

    expect(renderTaskFailureLines([completed, pending], 3, TEAM, [WORKER])).toEqual([]);
  });

  it('renders an unfinished task with its interruptions from the first one', () => {
    expect(renderTaskFailureLines([interruptedTask('5', 3)], 3, TEAM, [WORKER])).toEqual([
      'task_interrupted=5 times=3 subject="Export" note="the worker died during this task 3 times"',
    ]);
    expect(renderTaskFailureLines([interruptedTask('5', 1)], 3, TEAM, [WORKER])).toEqual([
      'task_interrupted=5 times=1 subject="Export" note="the worker died during this task 1 time"',
    ]);
  });
});

describe('notifyTaskBlocked', () => {
  beforeEach(() => {
    vi.mocked(executeTeamApiOperation).mockClear();
  });

  function sendCalls(): unknown[][] {
    return vi.mocked(executeTeamApiOperation).mock.calls.filter(([operation]) => operation === 'send-message');
  }

  async function setTaskFailureLimit(limit: number): Promise<void> {
    const path = join(getOmcRoot(cwd), 'state', 'team', TEAM, 'config.json');
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...config, task_failure_limit: limit }, null, 2));
  }

  it('sends the leader one notice with the reasons and the override command at the limit', async () => {
    vi.mocked(executeTeamApiOperation).mockResolvedValueOnce({ ok: true, operation: 'send-message', data: {} });

    await notifyTaskBlocked(TEAM, failedTask('4', ['tests red', 'lint red', 'types red']), cwd);

    expect(sendCalls()).toEqual([[
      'send-message',
      {
        team_name: TEAM,
        from_worker: WORKER,
        to_worker: 'leader-fixed',
        body: `Task 4 failed 3 times and is not handed out again. Reasons: 1) tests red 2) lint red 3) types red `
          + `Decide with: ${retryCommand("4 --override '<why it can work now>'")}`,
      },
      cwd,
    ]]);
  });

  it('sends nothing while the task is under the limit', async () => {
    await notifyTaskBlocked(TEAM, failedTask('4', ['tests red']), cwd);

    expect(sendCalls()).toEqual([]);
  });

  it('reads the limit from the team config, so a limit of 0 sends nothing', async () => {
    await setTaskFailureLimit(0);

    await notifyTaskBlocked(TEAM, failedTask('4', ['a', 'b', 'c']), cwd);

    expect(sendCalls()).toEqual([]);
  });

  it('logs a refused notice and resolves, so the task write stands', async () => {
    vi.mocked(executeTeamApiOperation).mockResolvedValueOnce({
      ok: false,
      operation: 'send-message',
      error: { code: 'invalid_input', message: 'boom' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(notifyTaskBlocked(TEAM, failedTask('4', ['a', 'b', 'c']), cwd)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
    } finally {
      warn.mockRestore();
    }
  });
});
