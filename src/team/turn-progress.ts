/**
 * Counts a worker's turns without progress from one monitor poll to the next.
 * Pure: the caller reads the status, heartbeat and previous snapshot, and writes the result.
 */

export interface TurnProgressBaseline {
  task_id: string;
  turn_count: number;
}

export interface TurnProgressInput {
  /** The task being tracked (status.current_task_id, or the inferred outstanding task); null when the worker is not working on a pending or in_progress task. */
  trackedTaskId: string | null;
  /** The current heartbeat turn count; undefined when it is not a finite number. */
  turnCount: number | undefined;
  /** The turn count stored by the previous poll; undefined when there was none. */
  previousTurnCount: number | undefined;
  /** The baseline stored by the previous poll; undefined when there was none. */
  previousBaseline: TurnProgressBaseline | undefined;
}

export interface TurnProgressResult {
  turnsWithoutProgress: number;
  /** The turn count to store; undefined leaves the worker without a stored count. */
  turnCount: number | undefined;
  /** The baseline to store; undefined leaves the worker without a stored baseline. */
  baseline: TurnProgressBaseline | undefined;
}

export function computeTurnProgress(input: TurnProgressInput): TurnProgressResult {
  const { trackedTaskId, turnCount, previousTurnCount, previousBaseline } = input;

  if (trackedTaskId === null) {
    // Nothing to count against: a baseline from an earlier task or stretch of work is not kept.
    return { turnsWithoutProgress: 0, turnCount: turnCount ?? previousTurnCount, baseline: undefined };
  }

  // An unreadable heartbeat counts no turns; the earlier count and baseline carry over.
  if (turnCount === undefined) {
    return { turnsWithoutProgress: 0, turnCount: previousTurnCount, baseline: previousBaseline };
  }

  if (
    previousBaseline === undefined ||
    previousBaseline.task_id !== trackedTaskId ||
    previousTurnCount === undefined
  ) {
    return {
      turnsWithoutProgress: 0,
      turnCount,
      baseline: { task_id: trackedTaskId, turn_count: turnCount },
    };
  }

  let baselineTurnCount: number;
  if (turnCount === previousTurnCount) {
    // Silence after a burst keeps the baseline from before the burst.
    baselineTurnCount = previousBaseline.turn_count;
  } else if (turnCount > previousTurnCount) {
    // Turns since the previous poll are the new work.
    baselineTurnCount = previousTurnCount;
  } else {
    // The count went down: the worker started again, so count from zero.
    baselineTurnCount = 0;
  }

  return {
    turnsWithoutProgress: Math.max(0, turnCount - baselineTurnCount),
    turnCount,
    baseline: { task_id: trackedTaskId, turn_count: baselineTurnCount },
  };
}
