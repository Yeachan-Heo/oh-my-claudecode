import { describe, it, expect } from 'vitest';
import type { TeamApiEnvelope } from '../api-interop.js';
import { teamApiNextStep } from '../api-next-step.js';

const APPROVAL_NEXT = "The task needs the leader's approval. Ask leader-fixed with omc team api send-message, then claim it again after the approval.";
const RENEW_INVALID_TRANSITION_NEXT = 'The task is no longer in progress, so this claim cannot be renewed. Read the task with omc team api read-task and do not keep working on it under the old claim. Tell leader-fixed what you have done so far with omc team api send-message.';
const TRANSITION_INVALID_TRANSITION_NEXT = 'Read the task with omc team api read-task. If it is still in_progress, send the transition again with from in_progress and to completed or failed. Otherwise your claim has ended: do not retry the transition; send your result to leader-fixed with omc team api send-message.';
const CLAIM_CONFLICT_NEXT = 'Read the task with omc team api read-task. Do not work on a task that another worker holds.';
const TASK_BLOCKED_AFTER_FAILURES_NEXT = 'The task has failed too many times, so do not claim it again. Tell leader-fixed with omc team api send-message; the leader can let it run again with omc team retry <team> <task> --override "<reason>".';
const RETRY_BLOCKED_AFTER_FAILURES_NEXT = 'The task is still past its failure limit. Run omc team api retry-task again with the same team_name and task_id, and set override_reason to the reason the task can run now.';

function failure(code: string, message = code): TeamApiEnvelope {
  return { ok: false, operation: 'claim-task', error: { code, message } };
}

function dataFailure(data: Record<string, unknown>): TeamApiEnvelope {
  return { ok: true, operation: 'claim-task', data };
}

describe('teamApiNextStep', () => {
  it.each([
    ['team_not_found', 'Check team_name, and run the command from the project that started the team.'],
    ['task_not_found', 'Run omc team api list-tasks to see the task ids.'],
    ['worker_not_found', 'Run omc team api read-config to see the worker names.'],
    ['claim_conflict', 'Read the task with omc team api read-task. Do not work on a task that another worker holds.'],
    ['blocked_dependency', 'Wait until the listed dependencies are completed, then claim the task again.'],
    ['already_terminal', 'The task is already finished. Do not change it; take the next assigned task.'],
    ['lease_expired', 'Your claim ended and cannot be renewed. Send your result to leader-fixed with omc team api send-message.'],
    ['invalid_transition', TRANSITION_INVALID_TRANSITION_NEXT],
    [
      'missing_delegation_compliance_evidence',
      'Send the transition again with a result that has a summary, verification and a line Subagent skip reason: <why>.',
    ],
  ])('maps %s to its next step', (code, next) => {
    expect(teamApiNextStep('transition-task-status', failure(code))).toBe(next);
  });

  it('tells leader-fixed to receive the result for invalid_transition from transition-task-status', () => {
    const next = teamApiNextStep('transition-task-status', failure('invalid_transition'));

    expect(next).toBe(TRANSITION_INVALID_TRANSITION_NEXT);
    expect(next).toContain('send your result to leader-fixed with omc team api send-message');
  });

  it('gives the read-task step for invalid_transition from renew-task-claim, and tells leader-fixed what was done', () => {
    const next = teamApiNextStep('renew-task-claim', failure('invalid_transition'));

    expect(next).toBe(RENEW_INVALID_TRANSITION_NEXT);
    expect(next).toContain('Tell leader-fixed what you have done so far with omc team api send-message.');
  });

  it('keeps the generic step for other codes from renew-task-claim', () => {
    expect(teamApiNextStep('renew-task-claim', failure('claim_conflict'))).toBe(CLAIM_CONFLICT_NEXT);
  });

  it('substitutes the operation name into invalid_input', () => {
    expect(teamApiNextStep('transition-task-status', failure('invalid_input')))
      .toBe('Run omc team api transition-task-status --help for the required fields and an example.');
  });

  it('gives the parse-failure step for invalid_input when the operation is unknown', () => {
    expect(teamApiNextStep('unknown', failure('invalid_input')))
      .toBe('Run omc team api --help to see the operations, then omc team api <operation> --help for the required fields and an example.');
  });

  it('maps blocked_dependency on approval-required to the leader approval step', () => {
    expect(teamApiNextStep('claim-task', dataFailure({
      ok: false,
      error: 'blocked_dependency',
      dependencies: ['approval-required'],
    }))).toBe(APPROVAL_NEXT);
  });

  it('maps blocked_dependency on other dependencies to the wait step', () => {
    expect(teamApiNextStep('claim-task', dataFailure({
      ok: false,
      error: 'blocked_dependency',
      dependencies: ['2'],
    }))).toBe('Wait until the listed dependencies are completed, then claim the task again.');
  });

  it('tells the worker not to claim a task that failed too often, and names the leader retry command', () => {
    expect(teamApiNextStep('claim-task', dataFailure({ ok: false, error: 'task_blocked_after_failures' })))
      .toBe(TASK_BLOCKED_AFTER_FAILURES_NEXT);
  });

  it('tells the leader to run retry-task again with override_reason for task_blocked_after_failures from retry-task', () => {
    const next = teamApiNextStep('retry-task', failure('task_blocked_after_failures'));

    expect(next).toBe(RETRY_BLOCKED_AFTER_FAILURES_NEXT);
    expect(next).toContain('override_reason');
  });

  it('reads the error code from data when the operation reports ok: true with data.ok false', () => {
    expect(teamApiNextStep('claim-task', dataFailure({ ok: false, error: 'claim_conflict' })))
      .toBe('Read the task with omc team api read-task. Do not work on a task that another worker holds.');
  });

  it('treats operation_failed with a Team not found message as team_not_found', () => {
    expect(teamApiNextStep('send-message', failure('operation_failed', 'Team demo not found')))
      .toBe('Check team_name, and run the command from the project that started the team.');
  });

  it('gives no next step for other operation_failed messages', () => {
    expect(teamApiNextStep('send-message', failure('operation_failed', 'disk full'))).toBeUndefined();
  });

  it('gives no next step for successful results and unmapped codes', () => {
    expect(teamApiNextStep('list-tasks', { ok: true, operation: 'list-tasks', data: { count: 0, tasks: [] } })).toBeUndefined();
    expect(teamApiNextStep('claim-task', dataFailure({ ok: true }))).toBeUndefined();
    expect(teamApiNextStep('claim-task', failure('unmapped_code'))).toBeUndefined();
  });
});
