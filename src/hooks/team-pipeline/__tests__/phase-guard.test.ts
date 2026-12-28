import { describe, expect, it } from 'vitest';
import { guardTeamPhase, type PhaseGuardTask, type PhaseGuardVerdict } from '../phase-guard.js';

type WriteVerdict = Extract<PhaseGuardVerdict, { action: 'write' }>;
type FailVerdict = Extract<PhaseGuardVerdict, { action: 'fail' }>;

function expectWrite(verdict: PhaseGuardVerdict): WriteVerdict {
  expect(verdict.action).toBe('write');
  if (verdict.action !== 'write') throw new Error(`expected write, got ${verdict.action}`);
  return verdict;
}

function expectRefuse(verdict: PhaseGuardVerdict): string {
  expect(verdict.action).toBe('refuse');
  if (verdict.action !== 'refuse') throw new Error(`expected refuse, got ${verdict.action}`);
  return verdict.reason;
}

function expectFail(verdict: PhaseGuardVerdict): FailVerdict {
  expect(verdict.action).toBe('fail');
  if (verdict.action !== 'fail') throw new Error(`expected fail, got ${verdict.action}`);
  return verdict;
}

function task(id: string, status: string, extra: Partial<Omit<PhaseGuardTask, 'id' | 'status'>> = {}): PhaseGuardTask {
  return { id, subject: `task ${id}`, status, ...extra };
}

describe('guardTeamPhase', () => {
  describe('entering team-verify', () => {
    it('writes when every task is completed', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('1', 'completed'), task('2', 'completed')],
      );
      expect(expectWrite(verdict).patch).toEqual({ current_phase: 'team-verify' });
    });

    it('ignores stale counts when the task list has only completed tasks', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-exec', tasks_total: 10, tasks_completed: 7 },
        { current_phase: 'team-verify' },
        [task('1', 'completed'), task('2', 'completed')],
      ));
      expect(verdict.notice).toBeUndefined();
    });

    it('refuses on an in_progress task and names its number', () => {
      const reason = expectRefuse(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('3', 'in_progress', { subject: 'write parser' })],
      ));
      expect(reason).toContain('team-verify refused');
      expect(reason).toContain('#3');
      expect(reason).toContain('write parser');
    });

    it('refuses on a pending task that has an owner', () => {
      expectRefuse(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('4', 'pending', { owner: 'worker-1' })],
      ));
    });

    it('writes on a pending task without an owner', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('5', 'pending')],
      );
      expectWrite(verdict);
    });

    it('treats a pending task with a blank owner as unowned', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('5', 'pending', { owner: '   ' })],
      );
      expectWrite(verdict);
    });

    it('writes when the only open tasks are internal', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('6', 'in_progress', { metadata: { _internal: true } })],
      );
      expectWrite(verdict);
    });

    it('does not count deleted tasks as open', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('7', 'deleted', { owner: 'worker-1' })],
      );
      expectWrite(verdict);
    });

    it('refuses on counts when the task list is empty', () => {
      const reason = expectRefuse(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify', tasks_total: '10', tasks_completed: '7' },
        [],
      ));
      expect(reason).toContain('7');
      expect(reason).toContain('10');
    });

    it('tells the model to write the current counts without deleted tasks', () => {
      const reason = expectRefuse(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify', tasks_total: 10, tasks_completed: 7 },
        [],
      ));
      expect(reason).toContain('write the current tasks_total and tasks_completed values');
      expect(reason).toContain('not counting deleted tasks');
    });

    it('prefers counts from the patch over counts from the current state', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec', tasks_total: 10, tasks_completed: 1 },
        { current_phase: 'team-verify', tasks_total: '5', tasks_completed: '5' },
        [],
      );
      expectWrite(verdict);
    });

    it('falls back to counts from the current state when the patch has none', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-exec', tasks_total: 4, tasks_completed: 2 },
        { current_phase: 'team-verify' },
        [],
      );
      expectRefuse(verdict);
    });

    it('writes with a notice when there is no task list and no counts', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [],
      ));
      expect(verdict.notice).toContain('tasks_total');
      expect(verdict.notice).toContain('tasks_completed');
      expect(verdict.patch).toEqual({ current_phase: 'team-verify' });
    });

    it('lists at most five open tasks', () => {
      const tasks = Array.from({ length: 7 }, (_, i) => task(String(i + 1), 'in_progress'));
      const reason = expectRefuse(guardTeamPhase(
        { current_phase: 'team-exec' },
        { current_phase: 'team-verify' },
        tasks,
      ));
      expect(reason).toContain('#5');
      expect(reason).not.toContain('#6');
      expect(reason).toContain('and 2 more');
    });

    it('reads the current phase from phase when current_phase is absent', () => {
      expectRefuse(guardTeamPhase(
        { phase: 'team-exec' },
        { current_phase: 'team-verify' },
        [task('3', 'in_progress')],
      ));
    });

    it('does not re-check when the state is already in team-verify', () => {
      const verdict = guardTeamPhase(
        { current_phase: 'team-verify' },
        { current_phase: 'team-verify' },
        [task('3', 'in_progress')],
      );
      expectWrite(verdict);
    });
  });

  describe('entering team-fix', () => {
    it('counts the first entry from team-verify as attempt 1 when the counter is text 0', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: '0' },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toMatchObject({ current_phase: 'team-fix', fix_loop_count: 1 });
    });

    it('increments the counter on entry from team-verify', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 2 },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toMatchObject({ fix_loop_count: 3 });
    });

    it('takes the larger of the incremented and the patch counter on entry', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 0 },
        { current_phase: 'team-fix', fix_loop_count: '2' },
        [],
      ));
      expect(verdict.patch).toMatchObject({ fix_loop_count: 2 });
    });

    it('fails once the counter would exceed the default limit of 3', () => {
      const verdict = expectFail(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 3 },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toMatchObject({
        active: false,
        current_phase: 'failed',
        fix_loop_count: 4,
        last_failure_reason: 'fix-loop-max-attempts-exceeded',
      });
      expect(verdict.notice).toContain('3');
    });

    it('keeps the other fields of the patch on fail', () => {
      const verdict = expectFail(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 3 },
        { current_phase: 'team-fix', _meta: { source: 'test' } },
        [],
      ));
      expect(verdict.patch).toMatchObject({ _meta: { source: 'test' } });
    });

    it('writes the same counter when re-entering team-fix from team-fix', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-fix', fix_loop_count: 2 },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toEqual({ current_phase: 'team-fix', fix_loop_count: 2 });
    });

    it('keeps the larger counter when re-writing team-fix', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-fix', fix_loop_count: 2 },
        { current_phase: 'team-fix', fix_loop_count: 1 },
        [],
      ));
      expect(verdict.patch).toMatchObject({ fix_loop_count: 2 });
    });

    it('uses max_fix_loops from the current state', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 3, max_fix_loops: 5 },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toMatchObject({ fix_loop_count: 4 });
    });

    it('uses max_fix_loops from the patch when the current state has none', () => {
      expectFail(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 2 },
        { current_phase: 'team-fix', max_fix_loops: 2 },
        [],
      ));
    });

    it('falls back to the default limit when max_fix_loops is below 1', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-verify', fix_loop_count: 2, max_fix_loops: 0 },
        { current_phase: 'team-fix' },
        [],
      ));
      expect(verdict.patch).toMatchObject({ fix_loop_count: 3 });
    });
  });

  describe('entering team-plan from a terminal phase', () => {
    it.each(['failed', 'complete', 'cancelled'])('resets fix_loop_count when coming from %s', (from) => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: from, fix_loop_count: 4 },
        { current_phase: 'team-plan' },
        [],
      ));
      expect(verdict.patch).toEqual({ current_phase: 'team-plan', fix_loop_count: 0 });
    });

    it('keeps _meta and the other patch fields on reset', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'failed', fix_loop_count: 4 },
        { current_phase: 'team-plan', _meta: { source: 'test' } },
        [],
      ));
      expect(verdict.patch).toEqual({
        current_phase: 'team-plan',
        _meta: { source: 'test' },
        fix_loop_count: 0,
      });
    });

    it('does not reset the counter when coming from a non-terminal phase', () => {
      const verdict = expectWrite(guardTeamPhase(
        { current_phase: 'team-exec', fix_loop_count: 2 },
        { current_phase: 'team-plan' },
        [],
      ));
      expect(verdict.patch).toEqual({ current_phase: 'team-plan' });
    });
  });

  describe('other transitions', () => {
    it('writes the patch unchanged for plan to exec', () => {
      const patch = { current_phase: 'team-exec', _meta: { source: 'test' } };
      const verdict = expectWrite(guardTeamPhase({ current_phase: 'team-plan' }, patch, []));
      expect(verdict.patch).toEqual(patch);
      expect(verdict.notice).toBeUndefined();
    });

    it('writes the patch unchanged when the patch has no target phase', () => {
      const patch = { tasks_total: 3 };
      const verdict = expectWrite(guardTeamPhase({ current_phase: 'team-exec' }, patch, [task('1', 'in_progress')]));
      expect(verdict.patch).toEqual(patch);
    });
  });
});
