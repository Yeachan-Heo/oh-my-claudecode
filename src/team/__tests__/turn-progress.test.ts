import { describe, expect, it } from 'vitest';
import { computeTurnProgress, type TurnProgressBaseline, type TurnProgressInput, type TurnProgressResult } from '../turn-progress.js';

const A = '1';
const B = '2';

describe('computeTurnProgress', () => {
  it.each<[string, TurnProgressInput, TurnProgressResult]>([
    [
      'no tracked task: 0 turns, no baseline, current count stored',
      { trackedTaskId: null, turnCount: 5, previousTurnCount: 2, previousBaseline: { task_id: A, turn_count: 1 } },
      { turnsWithoutProgress: 0, turnCount: 5, baseline: undefined },
    ],
    [
      'no tracked task and no current count: previous count kept, baseline dropped',
      { trackedTaskId: null, turnCount: undefined, previousTurnCount: 4, previousBaseline: { task_id: A, turn_count: 1 } },
      { turnsWithoutProgress: 0, turnCount: 4, baseline: undefined },
    ],
    [
      'no tracked task, no current count, no previous count: nothing stored',
      { trackedTaskId: null, turnCount: undefined, previousTurnCount: undefined, previousBaseline: undefined },
      { turnsWithoutProgress: 0, turnCount: undefined, baseline: undefined },
    ],
    [
      'no current count: 0 turns, previous count and baseline unchanged',
      { trackedTaskId: A, turnCount: undefined, previousTurnCount: 4, previousBaseline: { task_id: A, turn_count: 1 } },
      { turnsWithoutProgress: 0, turnCount: 4, baseline: { task_id: A, turn_count: 1 } },
    ],
    [
      'no current count and no previous count: nothing stored, baseline unchanged',
      { trackedTaskId: A, turnCount: undefined, previousTurnCount: undefined, previousBaseline: undefined },
      { turnsWithoutProgress: 0, turnCount: undefined, baseline: undefined },
    ],
    [
      'no previous baseline: baseline is the current count, 0 turns',
      { trackedTaskId: A, turnCount: 6, previousTurnCount: 2, previousBaseline: undefined },
      { turnsWithoutProgress: 0, turnCount: 6, baseline: { task_id: A, turn_count: 6 } },
    ],
    [
      'baseline of another task: baseline is the current count, 0 turns',
      { trackedTaskId: B, turnCount: 6, previousTurnCount: 2, previousBaseline: { task_id: A, turn_count: 2 } },
      { turnsWithoutProgress: 0, turnCount: 6, baseline: { task_id: B, turn_count: 6 } },
    ],
    [
      'same task without a previous count: baseline is the current count, 0 turns',
      { trackedTaskId: A, turnCount: 6, previousTurnCount: undefined, previousBaseline: { task_id: A, turn_count: 2 } },
      { turnsWithoutProgress: 0, turnCount: 6, baseline: { task_id: A, turn_count: 6 } },
    ],
    [
      'same task, count unchanged: baseline kept',
      { trackedTaskId: A, turnCount: 6, previousTurnCount: 6, previousBaseline: { task_id: A, turn_count: 0 } },
      { turnsWithoutProgress: 6, turnCount: 6, baseline: { task_id: A, turn_count: 0 } },
    ],
    [
      'same task, count up: baseline is the previous count',
      { trackedTaskId: A, turnCount: 9, previousTurnCount: 6, previousBaseline: { task_id: A, turn_count: 0 } },
      { turnsWithoutProgress: 3, turnCount: 9, baseline: { task_id: A, turn_count: 6 } },
    ],
    [
      'same task, count down (worker started again): baseline is 0',
      { trackedTaskId: A, turnCount: 2, previousTurnCount: 9, previousBaseline: { task_id: A, turn_count: 4 } },
      { turnsWithoutProgress: 2, turnCount: 2, baseline: { task_id: A, turn_count: 0 } },
    ],
  ])('%s', (_label, input, expected) => {
    expect(computeTurnProgress(input)).toEqual(expected);
  });

  it('counts a burst, keeps the baseline through silence, and counts only the next burst', () => {
    const polls: Array<[number, number]> = [[0, 0], [6, 6], [6, 6], [7, 1], [7, 1]];
    let previousTurnCount: number | undefined;
    let previousBaseline: TurnProgressBaseline | undefined;
    const observed = polls.map(([turnCount]) => {
      const result = computeTurnProgress({ trackedTaskId: A, turnCount, previousTurnCount, previousBaseline });
      previousTurnCount = result.turnCount;
      previousBaseline = result.baseline;
      return result.turnsWithoutProgress;
    });

    expect(observed).toEqual(polls.map(([, expected]) => expected));
  });

  it('does not count the turns of a task change that happened while the heartbeat was unreadable', () => {
    const unreadable = computeTurnProgress({
      trackedTaskId: B,
      turnCount: undefined,
      previousTurnCount: 3,
      previousBaseline: { task_id: A, turn_count: 0 },
    });
    expect(unreadable).toEqual({ turnsWithoutProgress: 0, turnCount: 3, baseline: { task_id: A, turn_count: 0 } });

    const readable = computeTurnProgress({
      trackedTaskId: B,
      turnCount: 9,
      previousTurnCount: unreadable.turnCount,
      previousBaseline: unreadable.baseline,
    });
    expect(readable).toEqual({ turnsWithoutProgress: 0, turnCount: 9, baseline: { task_id: B, turn_count: 9 } });
  });

  it('starts counting again after a stretch without a tracked task', () => {
    const idle = computeTurnProgress({
      trackedTaskId: null,
      turnCount: 6,
      previousTurnCount: 6,
      previousBaseline: { task_id: A, turn_count: 0 },
    });
    expect(idle).toEqual({ turnsWithoutProgress: 0, turnCount: 6, baseline: undefined });

    const resumed = computeTurnProgress({
      trackedTaskId: A,
      turnCount: 8,
      previousTurnCount: idle.turnCount,
      previousBaseline: idle.baseline,
    });
    expect(resumed).toEqual({ turnsWithoutProgress: 0, turnCount: 8, baseline: { task_id: A, turn_count: 8 } });
  });
});
