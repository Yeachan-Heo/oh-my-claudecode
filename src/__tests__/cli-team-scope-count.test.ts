import { describe, expect, it } from 'vitest';
import { buildTeamLaunchTasks, parseTeamArgs, resolveTeamFanoutLimit, splitTaskString } from '../cli/commands/team.js';

describe('omc team with a numbered scope list longer than the default worker count', () => {
  it('refuses the launch instead of dropping the scopes beyond the worker count', () => {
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

    expect(effective).toBe(parsed.workerCount);
    expect(() => buildTeamLaunchTasks(parsed, decomposition, effective)).toThrow(/scope count \(5\) is larger than worker count \(3\)/);
  });
});

describe('omc team with a conjunction longer than the default worker count', () => {
  it('gives every worker the full text instead of dropping the parts beyond the worker count', () => {
    const parsed = parseTeamArgs(['--task', 'fix auth and fix login and fix logout and fix docs']);
    const decomposition = splitTaskString(parsed.task);
    expect(decomposition.strategy).toBe('conjunction');
    expect(decomposition.subtasks).toHaveLength(4);

    const effective = resolveTeamFanoutLimit(parsed.workerCount, parsed.agentTypes[0], undefined, decomposition, parsed.noDecompose);
    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);

    expect(effective).toBe(3);
    expect(tasks.map((task) => task.description)).toEqual([parsed.task, parsed.task, parsed.task]);
  });
});
