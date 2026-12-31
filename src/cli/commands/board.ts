/**
 * `omc board` - a task list that named workers claim, finish and hand back (opt-in: OMC_BOARD=1).
 *
 * The store is src/features/board/store.ts. This file parses the commands, prints the results and maps every refusal to exit 1.
 * A claim token is printed by `claim` only; no other output contains it.
 */

import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import { listBoardTaskIds, parseMaxUsd, runBoardDispatcher, terminalText } from '../../features/board/dispatcher.js';
import { openBoard, type AddTaskInput, type Board, type BoardLease } from '../../features/board/store.js';
import { getOmcRoot, getWorktreeRoot, resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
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
  return `${task.id}  ${task.status}  ${task.owner ?? '-'}  ${terminalText(task.subject)}`;
}

/** Sets the exit code to 1 and reports the refusal: a JSON object with --json, else one line on stderr with `text`. */
function refuse(json: boolean | undefined, error: string, detail: Record<string, unknown> = {}, text = error): void {
  process.exitCode = 1;
  if (json === true) console.log(JSON.stringify({ ok: false, error, ...detail }, null, 2));
  else console.error(`omc board: ${text}`);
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

/**
 * The board is shared by the whole working tree: a command run from a subdirectory uses the root's board.
 * Outside git there is no root to climb to, so the directory itself is used (no worktree warning).
 */
function boardCwd(): string {
  const cwd = process.cwd();
  return getWorktreeRoot(cwd) === null ? cwd : resolveToWorktreeRoot(cwd);
}

/**
 * Older versions kept a board per directory, so the directory this runs from may hold tasks the root board does not show.
 * Names their path on stderr; stdout is not changed. Best-effort: an unreadable directory is not a refusal.
 */
async function warnOlderSubdirectoryBoard(): Promise<void> {
  const cwd = process.cwd();
  if (getOmcRoot(cwd) === getOmcRoot(boardCwd())) return;
  try {
    if ((await listBoardTaskIds(cwd)).length === 0) return;
  } catch {
    return;
  }
  console.error(`omc board: tasks from an older board of this directory are at ${join(getOmcRoot(cwd), 'state', 'board', 'tasks')}; they are not shown or run here`);
}

/** Asks on the terminal. Only y or yes answers yes. */
async function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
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
      await warnOlderSubdirectoryBoard();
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
      const task = await openBoard(boardCwd()).addTask(input);
      emit(options.json, printedTask(task), `added task ${task.id}`);
    }));

  cmd
    .command('list')
    .description('List the tasks. Tokens are never printed')
    .option('--json', 'Print the tasks as JSON')
    .action((options: JsonOption) => run(options.json, async () => {
      await warnOlderSubdirectoryBoard();
      const cwd = boardCwd();
      const board = openBoard(cwd);
      const tasks: PrintedTask[] = [];
      for (const id of await listBoardTaskIds(cwd)) {
        const task = await board.getTask(id);
        if (task) tasks.push(printedTask(task));
      }
      emit(options.json, tasks, tasks.length === 0 ? '(no tasks)' : tasks.map(taskLine).join('\n'));
    }));

  cmd
    .command('run')
    .description('Run the pending tasks one session at a time within a USD budget. Asks first unless --yes; needs --yes without a terminal')
    .requiredOption('--max-usd <n>', 'the budget for this run in USD; a positive number')
    .option('--yes', 'start without asking')
    .addHelpText('after', `
Notes:
  verify runs after each session, in the same checkout: it runs the code the session may have changed.
  Closing the terminal stops the run, also under nohup. The project's and local permission rules apply to each session.`)
    .action((options: { maxUsd: string; yes?: boolean }) => run(undefined, async () => {
      await warnOlderSubdirectoryBoard();
      const maxUsd = parseMaxUsd(options.maxUsd);
      if (maxUsd === null) {
        refuse(undefined, 'max_usd_must_be_positive');
        return;
      }
      process.exitCode = await runBoardDispatcher({
        cwd: boardCwd(),
        maxUsd,
        yes: options.yes === true,
        interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
        confirm: askYesNo,
      });
    }));

  cmd
    .command('retry <id>')
    .description('Put a blocked task back to pending: its failed attempts and error are cleared. Other statuses are refused')
    .option('--json', 'Print the task as JSON')
    .action((id: string, options: JsonOption) => run(options.json, async () => {
      const result = await openBoard(boardCwd()).retry(id);
      if (!result.ok) {
        if (result.error === 'not_blocked') {
          refuse(
            options.json,
            result.error,
            { status: result.status },
            `task ${id} is ${result.status}; only a blocked task can be retried`,
          );
        } else {
          refuse(options.json, result.error);
        }
        return;
      }
      emit(options.json, printedTask(result.task), `retried task ${id}; it is pending again`);
    }));

  cmd
    .command('claim <id>')
    .description('Take a pending task as a worker. Prints the token once')
    .requiredOption('--as <name>', 'the worker that takes the task')
    .option('--json', 'Print the task and the token as JSON')
    .action((id: string, options: JsonOption & { as: string }) => run(options.json, async () => {
      const result = await openBoard(boardCwd()).claim(id, options.as);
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
      const board = openBoard(boardCwd());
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
      const board = openBoard(boardCwd());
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
      const board = openBoard(boardCwd());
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
      const board = openBoard(boardCwd());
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
