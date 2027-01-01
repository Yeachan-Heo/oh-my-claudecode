/**
 * `omc memory delete <id>`: deletes one entry with every stored copy of its text. It shows the entry, the backup copies and the
 * copies outside OMC first, then asks. Without a terminal it needs --yes. --also-backups also removes the text from the backup
 * copies OMC can change; the other copies are only listed. Exit codes: 0 done or nothing to delete, 1 not confirmed, refused or
 * failed part way (what is still there is listed), 2 no terminal and no --yes.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import { planPurge, purgeEntry, type PurgeItem, type PurgePlan } from '../../features/memory/purge.js';
import {
  type CopyList,
  type OutOfReachCopy,
  listCopies,
  type PurgeCopiesResult,
  purgeCopies,
  type SnapshotCopy,
} from '../../features/memory/purge-copies.js';
import { terminalText } from '../../lib/terminal-text.js';

export interface MemoryDeleteOptions {
  project?: string | undefined;
  /** Delete without asking. Needed when there is no terminal to ask in. */
  yes?: boolean | undefined;
  /** Also remove the text from the backup copies OMC can change. */
  alsoBackups?: boolean | undefined;
}

/** How the command asks. Only a terminal can answer the question; anywhere else the deletion must come as --yes. */
export interface DeleteConsent {
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function terminalConsent(): DeleteConsent {
  return {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    confirm: async (question: string): Promise<boolean> => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^y(es)?$/i.test((await rl.question(question)).trim());
      } finally {
        rl.close();
      }
    },
  };
}

function describeItem(item: PurgeItem): string {
  return `${item.kind}: ${terminalText(item.path)}`;
}

function describeCopy(copy: SnapshotCopy | OutOfReachCopy): string {
  return terminalText(copy.label);
}

function printPlan(plan: PurgePlan, copies: CopyList, alsoBackups: boolean): void {
  console.log(`Entry ${terminalText(plan.id)} in ${terminalText(plan.root)}.`);
  if (plan.items.length === 0) {
    console.log('Memory to delete: none.');
  } else {
    console.log('Memory to delete:');
    for (const item of plan.items) console.log(`  ${describeItem(item)}`);
  }
  if (copies.removable.length > 0) {
    console.log(
      alsoBackups
        ? 'Backup copies whose text is removed:'
        : 'Backup copies that keep the text (add --also-backups to remove it):',
    );
    for (const copy of copies.removable) console.log(`  ${describeCopy(copy)}`);
  }
  if (copies.outOfReach.length > 0) {
    console.log('Copies outside OMC, not touched:');
    for (const copy of copies.outOfReach) console.log(`  ${describeCopy(copy)}`);
  }
}

// What is still in memory after a failed run, read again from the files. Empty when the read itself fails.
function remainingEntry(project: string, id: string): string[] {
  try {
    return planPurge(project, id).items.map(describeItem);
  } catch {
    return [];
  }
}

function failed(message: string, remaining: readonly string[]): number {
  console.error(`memory delete failed: ${message}`);
  if (remaining.length > 0) {
    console.error('Still there:');
    for (const line of remaining) console.error(`  ${line}`);
  }
  return 1;
}

/** Deletes the entry, then the backup copies when --also-backups is given. Returns the exit code. */
export async function memoryDeleteCommand(
  id: string,
  options: MemoryDeleteOptions,
  consent: DeleteConsent = terminalConsent(),
): Promise<number> {
  const project = resolve(options.project ?? process.cwd());
  const alsoBackups = options.alsoBackups === true;
  let plan: PurgePlan;
  let copies: CopyList;
  try {
    plan = planPurge(project, id);
    copies = listCopies(project, id);
  } catch (error) {
    console.error(`memory delete failed: ${errorMessage(error)}`);
    return 1;
  }

  printPlan(plan, copies, alsoBackups);
  const copiesToRemove = alsoBackups ? copies.removable : [];
  if (plan.items.length === 0 && copiesToRemove.length === 0) {
    console.log('Nothing to delete.');
    return 0;
  }

  if (options.yes !== true) {
    if (!consent.interactive) {
      console.error('Nothing was deleted: confirmation needs a terminal; run again with --yes to delete without asking.');
      return 2;
    }
    if (!(await consent.confirm(`Delete entry ${terminalText(plan.id)} as listed above? [y/N] `))) {
      console.log('Nothing was deleted.');
      return 1;
    }
  }

  let done: PurgeItem[];
  try {
    const result = purgeEntry(plan);
    if (result.remaining.length > 0) {
      return failed('the entry is not fully removed', result.remaining.map(describeItem));
    }
    done = result.done;
  } catch (error) {
    return failed(errorMessage(error), remainingEntry(project, id));
  }
  console.log(`Deleted entry ${terminalText(plan.id)}: ${done.length} item(s) of memory.`);

  if (copiesToRemove.length > 0) {
    let copyResult: PurgeCopiesResult;
    try {
      copyResult = purgeCopies(copies);
    } catch (error) {
      return failed(errorMessage(error), copiesToRemove.map(describeCopy));
    }
    if (copyResult.error !== undefined || copyResult.remaining.length > 0) {
      return failed(copyResult.error ?? 'some backup copies were not changed', copyResult.remaining.map(describeCopy));
    }
    console.log(`Removed the text from ${copyResult.done.length} backup copy(ies).`);
  }

  if (copies.outOfReach.length > 0) {
    console.log('Copies outside OMC, not touched:');
    for (const copy of copies.outOfReach) console.log(`  ${describeCopy(copy)}`);
  }
  return 0;
}

/** Registers `omc memory delete <id>` under the memory command. */
export function registerMemoryDeleteCommand(memoryCmd: Command): void {
  memoryCmd
    .command('delete <id>')
    .description('Delete an entry with every stored copy of its text; shows the plan first and asks (--yes skips the question)')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--yes', 'Delete without asking; needed when there is no terminal')
    .option('--also-backups', 'Also remove the text from the backup copies OMC can change; the other copies are only listed')
    .action(async (id: string, options: MemoryDeleteOptions) => {
      process.exitCode = await memoryDeleteCommand(id, options);
    });
}
