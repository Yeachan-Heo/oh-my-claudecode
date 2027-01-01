import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { teamCommand } from '../team.js';

const waitMocks = vi.hoisted(() => ({
  waitForTeam: vi.fn(),
}));

const runtimeV2Mocks = vi.hoisted(() => ({
  startTeamV2: vi.fn(),
}));

vi.mock('../../../team/team-wait.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-wait.js')>();
  return { ...actual, waitForTeam: waitMocks.waitForTeam };
});

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return { ...actual, startTeamV2: runtimeV2Mocks.startTeamV2 };
});

const ENDED_RESULT = {
  ok: true,
  team: 'my-team',
  instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  reason: 'timeout',
  at: '2026-12-31T08:01:00.000Z',
  waited_ms: 60_000,
  tasks: null,
  workers: [],
  questions: [],
  next: 'Nothing needs you yet. Run omc team wait my-team again in the background.',
};

const QUESTION_RESULT = {
  ok: true,
  team: 'my-team',
  instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  reason: 'question',
  at: '2026-12-31T08:01:00.000Z',
  waited_ms: 60_000,
  tasks: null,
  workers: [{ worker: 'worker-1', kind: 'blocked', reason: 'needs an answer', since: '2026-12-31T08:00:00.000Z', task_ids: ['1'], new: true }],
  questions: [{ worker: 'worker-2', message_id: 'q1', text: 'Which branch?', new: true }],
  next: 'Answer the question with omc team api send-message, then run omc team wait my-team again in the background. Also check the workers listed in this result.',
};

let logs: string[] = [];
let errors: string[] = [];

beforeEach(() => {
  logs = [];
  errors = [];
  process.exitCode = undefined;
  waitMocks.waitForTeam.mockReset();
  runtimeV2Mocks.startTeamV2.mockReset();
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('omc team wait', () => {
  it('prints the result as one JSON line and exits 0 without starting a team', async () => {
    waitMocks.waitForTeam.mockResolvedValue(ENDED_RESULT);

    await teamCommand(['wait', 'my-team', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({ schema_version: '1.0', ...ENDED_RESULT });
    expect(process.exitCode).toBeUndefined();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('prints each open question as a question line after the attention lines, in text', async () => {
    waitMocks.waitForTeam.mockResolvedValue(QUESTION_RESULT);

    await teamCommand(['wait', 'my-team']);

    expect(logs).toEqual([
      'team=my-team reason=question waited=1m',
      'attention worker=worker-1 kind=blocked tasks=1 since=2026-12-31T08:00:00.000Z for=1m reason="needs an answer"',
      'question worker=worker-2 message_id=q1 text="Which branch?"',
      `next: ${QUESTION_RESULT.next}`,
    ]);
  });

  it('flattens line breaks and quotes of a question text onto its line, in text', async () => {
    waitMocks.waitForTeam.mockResolvedValue({
      ...QUESTION_RESULT,
      workers: [],
      questions: [{ worker: 'worker-1', message_id: 'q1', text: 'First line\nsecond "quoted" line', new: true }],
    });

    await teamCommand(['wait', 'my-team']);

    expect(logs[1]).toBe('question worker=worker-1 message_id=q1 text="First line second \'quoted\' line"');
  });

  it('carries the open questions in the JSON result', async () => {
    waitMocks.waitForTeam.mockResolvedValue(QUESTION_RESULT);

    await teamCommand(['wait', 'my-team', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({ schema_version: '1.0', ...QUESTION_RESULT });
  });

  it('prints the reason, the next step and the workers in text', async () => {
    waitMocks.waitForTeam.mockResolvedValue(ENDED_RESULT);

    await teamCommand(['wait', 'my-team']);

    expect(logs[0]).toBe('team=my-team reason=timeout waited=1m');
    expect(logs.at(-1)).toBe(`next: ${ENDED_RESULT.next}`);
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('exits 1 with a JSON error when the team has no state', async () => {
    waitMocks.waitForTeam.mockResolvedValue({
      ok: false,
      error: { code: 'team_not_found', message: 'No team state found for my-team' },
    });

    await teamCommand(['wait', 'my-team', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({
      schema_version: '1.0',
      ok: false,
      error: { code: 'team_not_found', message: 'No team state found for my-team' },
    });
    expect(process.exitCode).toBe(1);
  });

  it('prints only the message on stderr for a missing team without --json', async () => {
    waitMocks.waitForTeam.mockResolvedValue({
      ok: false,
      error: { code: 'team_not_found', message: 'No team state found for my-team' },
    });

    await teamCommand(['wait', 'my-team']);

    expect(errors).toEqual(['No team state found for my-team']);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('prints an unexpected failure as a plain message with exit 1, never a stack', async () => {
    waitMocks.waitForTeam.mockRejectedValue(new Error('invalid_persisted_state'));

    await teamCommand(['wait', 'my-team']);

    expect(errors).toEqual(['invalid_persisted_state']);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('prints an unexpected failure as ok:false JSON with exit 1, never a stack', async () => {
    waitMocks.waitForTeam.mockRejectedValue(new Error('invalid_persisted_state'));

    await teamCommand(['wait', 'my-team', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({
      schema_version: '1.0',
      ok: false,
      error: { code: 'wait_failed', message: 'invalid_persisted_state' },
    });
    expect(process.exitCode).toBe(1);
  });

  it('rejects a non-numeric --timeout with the usage line and exits 1 without waiting', async () => {
    await teamCommand(['wait', 'my-team', '--timeout', 'abc']);

    expect(waitMocks.waitForTeam).not.toHaveBeenCalled();
    expect(errors).toEqual(['Usage: omc team wait <team-name> [--timeout <minutes>] [--silence <minutes>] [--json]']);
    expect(process.exitCode).toBe(1);
  });

  it('passes --timeout and --silence to the wait in milliseconds', async () => {
    waitMocks.waitForTeam.mockResolvedValue(ENDED_RESULT);

    await teamCommand(['wait', 'my-team', '--timeout', '2', '--silence', '0', '--json']);

    expect(waitMocks.waitForTeam).toHaveBeenCalledWith('my-team', expect.any(String), {
      timeoutMs: 120_000,
      silenceMs: 0,
    });
  });

  // Fails on the code before the default: the wait used to get no timeout at all (timeoutMs undefined).
  it('waits 90 minutes when --timeout is not given, and the run ends like a timeout with exit 0', async () => {
    waitMocks.waitForTeam.mockResolvedValue(ENDED_RESULT);

    await teamCommand(['wait', 'my-team', '--json']);

    expect(waitMocks.waitForTeam).toHaveBeenCalledWith('my-team', expect.any(String), expect.objectContaining({
      timeoutMs: 90 * 60_000,
    }));
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps an explicit --timeout above the 90 minute default', async () => {
    waitMocks.waitForTeam.mockResolvedValue(ENDED_RESULT);

    await teamCommand(['wait', 'my-team', '--timeout', '180', '--json']);

    expect(waitMocks.waitForTeam).toHaveBeenCalledWith('my-team', expect.any(String), expect.objectContaining({
      timeoutMs: 180 * 60_000,
    }));
  });
});
