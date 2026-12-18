/**
 * `omc goal check` — mechanical validator for the `/goal` condition that the
 * goal-draft skill drafts. Read-only: it never sets a goal, the user does that
 * with `/goal` in Claude Code.
 */

import { Command } from 'commander';
import { checkGoalCondition, type GoalCheckResult } from '../../features/goal-draft/check.js';

export function renderGoalCheck(result: GoalCheckResult, json: boolean): string {
  if (json) {
    return JSON.stringify({ ok: result.ok, length: result.length, errors: result.errors, warnings: result.warnings }, null, 2);
  }
  const lines = [`goal check: ${result.ok ? 'ok' : 'refused'} (${result.length} characters)`];
  for (const error of result.errors) lines.push(`error: ${error}`);
  for (const warning of result.warnings) lines.push(`warning: ${warning}`);
  return lines.join('\n');
}

export function goalCommand(): Command {
  const command = new Command('goal');
  command.description('Goal condition tools for the goal-draft skill');

  command
    .command('check')
    .description('Check a /goal condition: one Outcome, numbered checkable Done when items, guardrails, budget, block protocol')
    .argument('<condition>', 'the condition text, one line (quote it)')
    .option('--json', 'print the result as JSON')
    .action((condition: string, options: { json?: boolean }) => {
      const result = checkGoalCondition(condition);
      console.log(renderGoalCheck(result, options.json === true));
      if (!result.ok) process.exitCode = 1;
    });

  return command;
}
