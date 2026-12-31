/**
 * `omc queue`: the shared pool of check slots (scripts/lib/check-queue.mjs).
 *
 * `omc queue` lists the slots in use and the runs waiting for one. `omc queue run -- <command...>` waits for a free slot,
 * starts the command without a shell, forwards SIGTERM and SIGHUP to it, and returns its exit status. Ctrl+C reaches the command
 * through the terminal, so SIGINT is not forwarded again. The slot is released when the command ends, however it ends.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { acquireCheckSlot, listCheckTickets, type CheckSlot } from '../../../scripts/lib/check-queue.mjs';
import { commandInvocation, findWindowsCommand, type CommandInvocation } from '../../../scripts/lib/windows-shim.mjs';

// SIGINT is listened for, so that it ends the wait or the run, but not sent on: the terminal already delivers it to the command.
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const COMMAND_FILE = /\.(?:com|exe|bat|cmd)$/i;

// The file spawn starts for a Windows program name. A bare name with a command extension, such as npm.cmd, is looked up on PATH as it
// is; any other name goes through findWindowsCommand, which tries each extension in turn.
function windowsProgramFile(program: string, pathValue: string): string {
  if (!COMMAND_FILE.test(program) || /[\\/]/.test(program)) return findWindowsCommand(program, pathValue) ?? program;
  for (const entry of pathValue.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (isAbsolute(dir) && existsSync(join(dir, program))) return join(dir, program);
  }
  return program;
}

/** The command as spawn starts it. On Windows a bare name is looked up on PATH first, since spawn finds no .cmd shim by its bare name. */
export function runInvocation(
  argv: string[],
  platform: NodeJS.Platform = process.platform,
  pathValue: string = process.env.PATH ?? '',
): CommandInvocation {
  const [program = '', ...args] = argv;
  const file = platform === 'win32' ? windowsProgramFile(program, pathValue) : program;
  return commandInvocation(file, args, { platform });
}

/** Exit status of a command that ended by a signal: 128 plus the signal number, as a shell reports it. */
function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 0);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves with the exit status of the child: the code, or 128 plus the signal that ended it. A spawn failure gives 1. */
function exitStatus(child: ChildProcess, program: string): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', (error) => {
      console.error(`[OMC] Cannot run ${program}: ${errorMessage(error)}`);
      resolve(1);
    });
    child.once('close', (code, signal) => resolve(signal ? signalExitCode(signal) : (code ?? 1)));
  });
}

/** `omc queue`: print the slots in use and the waiting runs. */
export function queueStatusCommand(): number {
  let list: ReturnType<typeof listCheckTickets>;
  try {
    list = listCheckTickets();
  } catch (error) {
    console.error(`[OMC] Cannot read the check queue: ${errorMessage(error)}`);
    return 1;
  }
  console.log(`Check slots: ${list.holding.length} of ${list.slots} in use, ${list.waiting.length} waiting`);
  for (const ticket of list.holding) console.log(`  holding  ${ticket.label}  ${ticket.cwd}`);
  list.waiting.forEach((ticket, index) => console.log(`  waiting  ${index + 1}  ${ticket.label}  ${ticket.cwd}`));
  return 0;
}

/** `omc queue run -- <command...>`: wait for a slot, run the command, return its exit status. */
export async function queueRunCommand(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    console.error('Error: give a command after --, e.g. omc queue run -- npx vitest run');
    return 2;
  }
  const program = argv[0] ?? '';

  // The signal handlers live for the whole call, so a signal during the wait cancels it and one during the run reaches the command.
  const state: { signal?: NodeJS.Signals; child?: ChildProcess } = {};
  const controller = new AbortController();
  const forward = (signal: NodeJS.Signals): void => {
    if (state.signal === undefined) state.signal = signal;
    controller.abort();
    if (signal !== 'SIGINT') state.child?.kill(signal);
  };
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);

  try {
    let slot: CheckSlot;
    try {
      slot = await acquireCheckSlot({
        command: argv,
        cwd: process.cwd(),
        signal: controller.signal,
        onWait: ({ position, waiting, slots }) => {
          console.error(`[OMC] Waiting for a check slot: position ${position} of ${waiting} (${slots} slots). See: omc queue`);
        },
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return signalExitCode(state.signal ?? 'SIGINT');
      console.error(`[OMC] Cannot take a check slot: ${errorMessage(error)}`);
      return 1;
    }

    try {
      // Yields to the event loop first: a signal that arrived during the acquisition is delivered to the handler only then.
      // Such a signal ends the run without starting the command.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (state.signal !== undefined) return signalExitCode(state.signal);
      const invocation = runInvocation(argv);
      const child = spawn(invocation.file, invocation.args, {
        cwd: process.cwd(),
        env: { ...process.env, ...slot.env },
        stdio: 'inherit',
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
      state.child = child;
      return await exitStatus(child, program);
    } catch (error) {
      console.error(`[OMC] Cannot run ${program}: ${errorMessage(error)}`);
      return 1;
    } finally {
      slot.release();
    }
  } finally {
    for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
  }
}
