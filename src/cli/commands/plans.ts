import { Command } from 'commander';
import {
  archivePlan,
  listPlanInventory,
  PlanInventoryError,
  type PlanInventory,
  planHandoff,
  type PlanMove,
  restorePlan,
} from '../../features/boulder-state/inventory.js';
import { getGitTopLevel } from '../../lib/worktree-paths.js';

/** `omc plans` is registered only when OMC_PLANS=1. */
export function plansCommandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_PLANS === '1';
}

/**
 * The project the plans belong to, the same for planner and ultragoal plans: the git top level of the working
 * directory, or the directory itself outside git. Run from a subdirectory, it still names the repository.
 */
function planProjectRoot(): string {
  return getGitTopLevel(process.cwd()) ?? process.cwd();
}

function parseCount(name: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new PlanInventoryError(`--${name} must be a whole number.`);
  return Number(raw);
}

async function runPlansAction(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof PlanInventoryError) {
      console.error(`[plans] ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

function printInventory(inventory: PlanInventory, offset: number): void {
  if (inventory.candidates.length === 0) console.log('no plans');
  for (const candidate of inventory.candidates) {
    console.log([
      candidate.id,
      candidate.kind,
      candidate.status,
      `${candidate.checked}/${candidate.total}`,
      candidate.pinned ? 'pinned' : '-',
      candidate.modified_at,
      candidate.path,
    ].join('  '));
  }
  if (inventory.truncated) console.log(`more plans: rerun with --offset ${offset + inventory.candidates.length}`);
}

function printMove(verb: 'archive' | 'restore', id: string, move: PlanMove): void {
  const done = verb === 'archive' ? 'archived' : 'restored';
  if (move.moved) console.log(`${done} ${id}: ${move.source} -> ${move.destination}`);
  else console.log(`would move ${move.source} -> ${move.destination} (pass --yes to ${verb})`);
}

export function plansCommand(): Command {
  const cmd = new Command('plans');
  cmd.description('Plan inventory: list saved plans, archive and restore them, print a worker handoff');

  cmd
    .command('list')
    .description('List planner and ultragoal plans, newest first')
    .option('--json', 'print the inventory as one JSON line', false)
    .option('--limit <n>', 'candidates per page, 1 to 100', '20')
    .option('--offset <n>', 'candidates to skip', '0')
    .option('--archived', 'list archived plans instead of active ones', false)
    .action((options: { json?: boolean; limit: string; offset: string; archived?: boolean }) =>
      runPlansAction(async () => {
        const offset = parseCount('offset', options.offset);
        const inventory = await listPlanInventory(planProjectRoot(), {
          limit: parseCount('limit', options.limit),
          offset,
          archived: options.archived === true,
        });
        if (options.json) console.log(JSON.stringify(inventory));
        else printInventory(inventory, offset);
      }),
    );

  cmd
    .command('archive <id>')
    .description('Move an active plan to its archive folder (previews unless --yes)')
    .option('--yes', 'perform the move', false)
    .action((id: string, options: { yes?: boolean }) =>
      runPlansAction(async () => {
        printMove('archive', id, await archivePlan(planProjectRoot(), id, { yes: options.yes === true }));
      }),
    );

  cmd
    .command('restore <id>')
    .description('Move an archived plan back to its active folder (previews unless --yes)')
    .option('--yes', 'perform the move', false)
    .action((id: string, options: { yes?: boolean }) =>
      runPlansAction(async () => {
        printMove('restore', id, await restorePlan(planProjectRoot(), id, { yes: options.yes === true }));
      }),
    );

  cmd
    .command('handoff <id>')
    .description('Print an assignment template for a worker')
    .action((id: string) =>
      runPlansAction(async () => {
        console.log(await planHandoff(planProjectRoot(), id));
      }),
    );

  return cmd;
}
