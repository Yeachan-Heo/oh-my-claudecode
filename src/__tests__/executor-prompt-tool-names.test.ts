import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskListTool } from '../tools/task-list-tools.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

// The prompts name the task list tool that the agent really has. Each line that names TodoWrite must also name task_list.
describe('prompts that tell an agent to track its tasks name a tool that exists', () => {
  const executor = read('agents/executor.md');
  const orchestrator = read('src/agents/definitions.ts');

  test('executor.md names task_list on every line that names TodoWrite', () => {
    const bare = executor.split('\n').filter((line) => line.includes('TodoWrite') && !line.includes('task_list'));
    expect(bare).toEqual([]);
  });

  test('definitions.ts names task_list on every line that names TodoWrite', () => {
    const bare = orchestrator.split('\n').filter((line) => line.includes('TodoWrite') && !line.includes('task_list'));
    expect(bare).toEqual([]);
  });

  test('executor.md speaks of the task list at its four task-tracking places', () => {
    const lines = executor.split('\n').filter((line) => line.includes('task list'));
    expect(lines.length).toBeGreaterThanOrEqual(4);
  });

  test('the orchestrator prompt names task_list in its workflow step', () => {
    expect(orchestrator).toMatch(/break it into tasks using the task list \(the task_list tool when it is available, otherwise TaskCreate\/TaskUpdate or TodoWrite\)/);
  });

  test('the task_list tool describes the list of the agent that calls it', () => {
    expect(taskListTool.description.startsWith('Task list of this agent')).toBe(true);
  });
});
