/**
 * Reproduction of the cli:team finding (review range 72-104, s5959-n2): a numbered list longer than the default worker
 * count loses its later scopes without a word. The correct behavior is that every scope reaches a worker, or the launch
 * is refused.
 */
import { describe, expect, it } from 'vitest';
import { buildTeamLaunchTasks, parseTeamArgs, resolveTeamFanoutLimit, splitTaskString } from '../../cli/commands/team.js';

describe('[D00767] omc team with a numbered scope list longer than the default worker count', () => {
  it('[D00767] every numbered scope reaches a worker, or the launch is refused', () => {
    const parsed = parseTeamArgs(['--task', '1. alpha\n2. beta\n3. gamma\n4. delta\n5. epsilon']);
    const decomposition = splitTaskString(parsed.task);
    expect(decomposition.subtasks).toHaveLength(5);

    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );

    let tasks: ReturnType<typeof buildTeamLaunchTasks> | null = null;
    try {
      tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    } catch {
      tasks = null;
    }
    if (tasks !== null) {
      expect(tasks.map((task) => task.description)).toEqual(decomposition.subtasks.map((subtask) => subtask.description));
    }
  });
});
