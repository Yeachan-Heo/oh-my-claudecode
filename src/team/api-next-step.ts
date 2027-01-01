import type { TeamApiEnvelope } from './api-interop.js';
import { resolveOmcCliPrefix, type OmcCliRenderOptions } from '../utils/omc-cli-rendering.js';

const APPROVAL_DEPENDENCY = 'approval-required';
const TEAM_NOT_FOUND_MESSAGE = /^Team .+ not found/;
const UNKNOWN_OPERATION = 'unknown';

// The texts below write `{omc}` where the OMC command goes. It is replaced by the command this worker can run: `omc`, or the plugin bridge
// when omc is not on PATH (resolveOmcCliPrefix).
const CLI_PLACEHOLDER = '{omc}';

const APPROVAL_NEXT_STEP =
  "The task needs the leader's approval. Ask leader-fixed with {omc} team api send-message, then claim it again after the approval.";

const PARSE_FAILURE_NEXT_STEP =
  'Run {omc} team api --help to see the operations, then {omc} team api <operation> --help for the required fields and an example.';

const RENEW_INVALID_TRANSITION_NEXT_STEP =
  'The task is no longer in progress, so this claim cannot be renewed. Read the task with {omc} team api read-task and do not keep working on it under the old claim. Tell leader-fixed what you have done so far with {omc} team api send-message.';

const RETRY_BLOCKED_AFTER_FAILURES_NEXT_STEP =
  'The task is still past its failure limit. Run {omc} team api retry-task again with the same team_name and task_id, and set override_reason to the reason the task can run now.';

const NEXT_STEP_BY_CODE = new Map<string, string>([
  ['team_not_found', 'Check team_name, and run the command from the project that started the team.'],
  ['task_not_found', 'Run {omc} team api list-tasks to see the task ids.'],
  ['worker_not_found', 'Run {omc} team api read-config to see the worker names.'],
  [
    'claim_conflict',
    'Read the task with {omc} team api read-task. Do not work on a task that another worker holds. If you already have a result for it, do not send it to leader-fixed: the task belongs to another worker.',
  ],
  ['blocked_dependency', 'Wait until the listed dependencies are completed, then claim the task again.'],
  [
    'task_blocked_after_failures',
    'The task has failed too many times, so do not claim it again. Tell leader-fixed with {omc} team api send-message; the leader can let it run again with {omc} team retry <team> <task> --override "<reason>".',
  ],
  ['already_terminal', 'The task is already finished. Do not change it; take the next assigned task.'],
  ['lease_expired', 'Your claim ended and cannot be renewed. Send your result to leader-fixed with {omc} team api send-message.'],
  [
    'invalid_transition',
    'Read the task with {omc} team api read-task. If it is still in_progress, send the transition again with from in_progress and to completed or failed. Otherwise the task is no longer in progress: do not retry the transition. If you still hold its claim, give it back with {omc} team api release-task-claim; send your result to leader-fixed with {omc} team api send-message.',
  ],
  [
    'missing_delegation_compliance_evidence',
    'Send the transition again with a result that has a summary, verification and a line Subagent skip reason: <why>.',
  ],
]);

// Codes whose next step depends on the operation that returned them, keyed by `operation/code`.
const NEXT_STEP_BY_OPERATION_CODE = new Map<string, string>([
  ['renew-task-claim/invalid_transition', RENEW_INVALID_TRANSITION_NEXT_STEP],
  ['retry-task/task_blocked_after_failures', RETRY_BLOCKED_AFTER_FAILURES_NEXT_STEP],
]);

interface TeamApiFailure {
  code: string;
  message: string;
  dependencies: unknown;
}

// Operation results can fail inside an `ok: true` envelope as `data.ok === false` with `data.error`.
function failureOf(envelope: TeamApiEnvelope): TeamApiFailure | undefined {
  if (!envelope.ok) {
    return { code: envelope.error.code, message: envelope.error.message, dependencies: undefined };
  }
  if (envelope.data.ok !== false || typeof envelope.data.error !== 'string') return undefined;
  return { code: envelope.data.error, message: '', dependencies: envelope.data.dependencies };
}

function render(text: string, cli: string): string {
  return text.split(CLI_PLACEHOLDER).join(cli);
}

/**
 * Next step to suggest after a team API result, or undefined when the result needs none.
 * The OMC command in the step is the one `options` resolve to (see resolveOmcCliPrefix), so a worker without omc on PATH is told the plugin bridge.
 */
export function teamApiNextStep(
  operation: string,
  envelope: TeamApiEnvelope,
  options: OmcCliRenderOptions = {},
): string | undefined {
  const failure = failureOf(envelope);
  if (!failure) return undefined;

  const cli = resolveOmcCliPrefix(options);
  let code = failure.code;
  if (code === 'operation_failed' && TEAM_NOT_FOUND_MESSAGE.test(failure.message)) code = 'team_not_found';
  if (code === 'blocked_dependency' && Array.isArray(failure.dependencies)
    && failure.dependencies.includes(APPROVAL_DEPENDENCY)) {
    return render(APPROVAL_NEXT_STEP, cli);
  }
  if (code === 'invalid_input') {
    return operation === UNKNOWN_OPERATION
      ? render(PARSE_FAILURE_NEXT_STEP, cli)
      : `Run ${cli} team api ${operation} --help for the required fields and an example.`;
  }
  const text = NEXT_STEP_BY_OPERATION_CODE.get(`${operation}/${code}`) ?? NEXT_STEP_BY_CODE.get(code);
  return text === undefined ? undefined : render(text, cli);
}
