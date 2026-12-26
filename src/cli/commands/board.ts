/**
 * `omc board` - a task list that named workers claim, finish and hand back (opt-in: OMC_BOARD=1).
 *
 * The store is src/features/board/store.ts. This file parses the commands, prints the results and maps every refusal to exit 1.
 * A claim token is printed by `claim` only; no other output contains it.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Command } from 'commander';
import { openBoard, type AddTaskInput, type Board, type BoardLease } from '../../features/board/store.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import type { TeamTaskV2 } from '../../team/types.js';
import { afkFeedbackCommands } from './ralph.js';

interface JsonOption {
  json?: boolean;
}

/** A task as the command prints it: the claim keeps its owner and lease end, never its token. */
type PrintedTask = Omit<TeamTaskV2, 'claim'> & { claim?: { owner: string; leased_until: string } };

function printedTask(task: TeamTaskV2): PrintedTask {
  const { claim, ...rest } = task;
  return claim ? { ...rest, claim: { owner: claim.owner, leased_until: claim.leased_until } } : rest;
}

function taskLine(task: PrintedTask): string {
  return `${task.id}  ${task.status}  ${task.owner ?? '-'}  ${task.subject}`;
}

/** Sets the exit code to 1 and reports the refusal: a JSON object with --json, else one line on stderr. */
function refuse(json: boolean | undefined, error: string, detail: Record<string, unknown> = {}): void {
  process.exitCode = 1;
  if (json === true) console.log(JSON.stringify({ ok: false, error, ...detail }, null, 2));
  else console.error(`omc board: ${error}`);
}

function emit(json: boolean | undefined, data: unknown, text: string): void {
  console.log(json === true ? JSON.stringify(data, null, 2) : text);
}

/** Runs one command. A store exception (board tracked by git, bad id, unknown dependency) is a refusal with exit 1. */
async function run(json: boolean | undefined, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    refuse(json, error instanceof Error ? error.message : String(error));
  }
}

/** The numbers of the task files in the board folder, in order. An absent folder holds no tasks. */
async function listTaskIds(cwd: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(getOmcRoot(cwd), 'state', 'board', 'tasks'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids: string[] = [];
  for (const name of names) {
    const match = /^task-(\d+)\.json$/.exec(name);
    if (match) ids.push(match[1]);
  }
  return ids.sort((a, b) => Number(a) - Number(b));
}

/** The lease a later command acts with: the owner of the claim and the token given. A task with no claim is refused. */
async function leaseFor(board: Board, taskId: string, token: string): Promise<BoardLease | 'task_not_found' | 'claim_conflict'> {
  const task = await board.getTask(taskId);
  if (!task) return 'task_not_found';
  if (!task.owner) return 'claim_conflict';
  return { worker: task.owner, token };
}

export function boardCommand(): Command {
  const cmd = new Command('board');
  cmd.description('A task list that named workers claim, finish and hand back (opt-in: OMC_BOARD=1)');

  cmd
    .command('add <text>')
    .description('Add a pending task. --verify keeps a command for later; it is stored and never run here')
    .option('--after <id>', 'the task that must be completed first')
    .option('--verify <cmd>', 'a verify command the loop gate accepts')
    .option('--json', 'Print the task as JSON')
    .action((text: string, options: JsonOption & { after?: string; verify?: string }) => run(options.json, async () => {
      if (options.verify !== undefined && afkFeedbackCommands([options.verify]).length === 0) {
        refuse(options.json, 'verify_refused', { reason: 'the loop gate does not accept this command' });
        return;
      }
      const input: AddTaskInput = {
        subject: text,
        description: '',
        depends_on: options.after === undefined ? undefined : [options.after],
        verify: options.verify,
      };
      const task = await openBoard(process.cwd()).addTask(input);
      emit(options.json, printedTask(task), `added task ${task.id}`);
    }));

  cmd
    .command('list')
    .description('List the tasks. Tokens are never printed')
    .option('--json', 'Print the tasks as JSON')
    .action((options: JsonOption) => run(options.json, async () => {
      const cwd = process.cwd();
      const board = openBoard(cwd);
      const tasks: PrintedTask[] = [];
      for (const id of await listTaskIds(cwd)) {
        const task = await board.getTask(id);
        if (task) tasks.push(printedTask(task));
      }
      emit(options.json, tasks, tasks.length === 0 ? '(no tasks)' : tasks.map(taskLine).join('\n'));
    }));

  cmd
    .command('claim <id>')
    .description('Take a pending task as a worker. Prints the token once')
    .requiredOption('--as <name>', 'the worker that takes the task')
    .option('--json', 'Print the task and the token as JSON')
    .action((id: string, options: JsonOption & { as: string }) => run(options.json, async () => {
      const result = await openBoard(process.cwd()).claim(id, options.as);
      if (!result.ok) {
        refuse(options.json, result.error, { status: result.status, dependencies: result.dependencies });
        return;
      }
      emit(
        options.json,
        { task: printedTask(result.task), token: result.claimToken },
        `claimed task ${id} as ${options.as}\ntoken: ${result.claimToken}\nkeep the token: renew, done, fail and release need it as --token`,
      );
    }));

  cmd
    .command('renew <id>')
    .description('Extend the lease of a claim')
    .requiredOption('--token <token>', 'the token claim printed')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: JsonOption & { token: string }) => run(options.json, async () => {
      const board = openBoard(process.cwd());
      const lease = await leaseFor(board, id, options.token);
      if (typeof lease === 'string') {
        refuse(options.json, lease);
        return;
      }
      const result = await board.renew(id, lease);
      if (!result.ok) {
        refuse(options.json, result.error);
        return;
      }
      emit(options.json, printedTask(result.task), `renewed task ${id}`);
    }));

  cmd
    .command('done <id>')
    .description('Submit a claimed task as finished')
    .requiredOption('--token <token>', 'the token claim printed')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: JsonOption & { token: string }) => run(options.json, async () => {
      const board = openBoard(process.cwd());
      const lease = await leaseFor(board, id, options.token);
      if (typeof lease === 'string') {
        refuse(options.json, lease);
        return;
      }
      const result = await board.done(id, lease);
      if (!result.ok) {
        refuse(options.json, result.error);
        return;
      }
      const verify = result.task.metadata?.verify;
      const text = typeof verify === 'string' ? `submitted task ${id}; verify is kept, not run here: ${verify}` : 'submitted, not verified';
      emit(options.json, printedTask(result.task), text);
    }));

  cmd
    .command('fail <id>')
    .description('Record a failed attempt; the task goes back to pending, or to blocked on the third failure')
    .requiredOption('--token <token>', 'the token claim printed')
    .option('--reason <text>', 'why the attempt failed', 'failed')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: JsonOption & { token: string; reason: string }) => run(options.json, async () => {
      const board = openBoard(process.cwd());
      const lease = await leaseFor(board, id, options.token);
      if (typeof lease === 'string') {
        refuse(options.json, lease);
        return;
      }
      const result = await board.fail(id, lease, options.reason);
      if (!result.ok) {
        refuse(options.json, result.error);
        return;
      }
      emit(options.json, printedTask(result.task), `failed attempt on task ${id}; task is now ${result.task.status}`);
    }));

  cmd
    .command('release <id>')
    .description('Hand a claimed task back to pending without counting an attempt')
    .requiredOption('--token <token>', 'the token claim printed')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: JsonOption & { token: string }) => run(options.json, async () => {
      const board = openBoard(process.cwd());
      const lease = await leaseFor(board, id, options.token);
      if (typeof lease === 'string') {
        refuse(options.json, lease);
        return;
      }
      const result = await board.release(id, lease);
      if (!result.ok) {
        refuse(options.json, result.error);
        return;
      }
      emit(options.json, printedTask(result.task), `released task ${id}`);
    }));

  return cmd;
}
