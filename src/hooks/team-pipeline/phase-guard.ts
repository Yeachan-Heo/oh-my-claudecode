/**
 * Team pipeline phase guard.
 *
 * Pure rules deciding whether a team state write may move the pipeline to the
 * requested phase. No I/O: callers pass the current state, the proposed patch
 * and the task list, and apply the returned verdict.
 */

export interface PhaseGuardTask {
  id: string;
  subject: string;
  status: string;
  owner?: string;
  metadata?: { _internal?: boolean };
}

export type PhaseGuardVerdict =
  | { action: 'write'; patch: Record<string, unknown>; notice?: string }
  | { action: 'refuse'; reason: string }
  | { action: 'fail'; patch: Record<string, unknown>; notice: string };

const DEFAULT_MAX_FIX_LOOPS = 3;
const MAX_LISTED_TASKS = 5;
const TERMINAL_PHASES = new Set(['failed', 'complete', 'cancelled']);

// Counters may arrive as text from the model, so accept numeric strings too.
function toCount(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function toLimit(value: unknown): number | null {
  const n = toCount(value);
  return n !== null && n >= 1 ? n : null;
}

function currentPhaseOf(state: Record<string, unknown>): string | undefined {
  const phase = state.current_phase ?? state.phase;
  return typeof phase === 'string' ? phase : undefined;
}

function targetPhaseOf(patch: Record<string, unknown>): string | undefined {
  return typeof patch.current_phase === 'string' ? patch.current_phase : undefined;
}

// Internal and deleted tasks do not count as work, neither as open nor as a usable list.
function isCountedTask(task: PhaseGuardTask): boolean {
  return task.metadata?._internal !== true && task.status !== 'deleted';
}

function isOpenTask(task: PhaseGuardTask): boolean {
  if (task.status === 'in_progress') return true;
  // A pending task without an owner may be the verification task itself.
  return task.status === 'pending' && typeof task.owner === 'string' && task.owner.trim() !== '';
}

function guardVerifyEntry(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  tasks: PhaseGuardTask[],
): PhaseGuardVerdict {
  const counted = tasks.filter(isCountedTask);
  const open = counted.filter(isOpenTask);
  if (open.length > 0) {
    const listed = open
      .slice(0, MAX_LISTED_TASKS)
      .map((task) => `#${task.id} "${task.subject}"`)
      .join(', ');
    const more = open.length > MAX_LISTED_TASKS ? ` and ${open.length - MAX_LISTED_TASKS} more` : '';
    return {
      action: 'refuse',
      reason: `team-verify refused: ${open.length} task(s) still open: ${listed}${more}. Finish them, reassign them, or delete them before entering team-verify.`,
    };
  }

  // A usable task list is authoritative; the counts in state are often stale.
  if (counted.length > 0) {
    return { action: 'write', patch: { ...patch } };
  }

  const total = toCount(patch.tasks_total) ?? toCount(current.tasks_total);
  const completed = toCount(patch.tasks_completed) ?? toCount(current.tasks_completed);
  if (total === null || completed === null) {
    return {
      action: 'write',
      patch: { ...patch },
      notice: 'team-verify check was not performed: no task list and no valid tasks_total/tasks_completed. Provide both tasks_total and tasks_completed in state.',
    };
  }
  if (total > 0 && completed < total) {
    return {
      action: 'refuse',
      reason: `team-verify refused: tasks_completed is ${completed} of tasks_total ${total}. Finish the remaining tasks first. In state, write the current tasks_total and tasks_completed values, not counting deleted tasks.`,
    };
  }
  return { action: 'write', patch: { ...patch } };
}

function guardFixEntry(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  fromPhase: string | undefined,
): PhaseGuardVerdict {
  const previous = toCount(current.fix_loop_count) ?? 0;
  const requested = toCount(patch.fix_loop_count) ?? 0;
  // Entering the fix loop counts as one more attempt; re-writing it does not.
  const next = fromPhase === 'team-fix'
    ? Math.max(previous, requested)
    : Math.max(previous + 1, requested);
  const limit = toLimit(current.max_fix_loops) ?? toLimit(patch.max_fix_loops) ?? DEFAULT_MAX_FIX_LOOPS;

  if (next > limit) {
    return {
      action: 'fail',
      patch: {
        ...patch,
        active: false,
        current_phase: 'failed',
        fix_loop_count: next,
        last_failure_reason: 'fix-loop-max-attempts-exceeded',
      },
      notice: `team-fix refused: fix loop limit ${limit} exceeded; the run moved to failed.`,
    };
  }
  return { action: 'write', patch: { ...patch, fix_loop_count: next } };
}

export function guardTeamPhase(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  tasks: PhaseGuardTask[],
): PhaseGuardVerdict {
  const from = currentPhaseOf(current);
  const to = targetPhaseOf(patch);

  if (to === 'team-verify' && from !== 'team-verify') {
    return guardVerifyEntry(current, patch, tasks);
  }
  if (to === 'team-fix') {
    return guardFixEntry(current, patch, from);
  }
  // A new run must not inherit the fix-loop attempts of the previous one.
  if (to === 'team-plan' && from !== undefined && TERMINAL_PHASES.has(from)) {
    return { action: 'write', patch: { ...patch, fix_loop_count: 0 } };
  }
  return { action: 'write', patch: { ...patch } };
}
