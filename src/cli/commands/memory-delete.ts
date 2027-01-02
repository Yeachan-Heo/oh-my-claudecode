/**
 * `omc memory delete <id>`: deletes one entry from the places OMC can change. It shows the entry, the backup copies, the copies in
 * other stores and the stores not checked, then asks. Without a terminal it needs --yes. The other stores are only read: a copy
 * found there is listed and never changed. --global deletes the entry of the global library instead
 * of the project's entry; when both have the id, the command says which one it deletes. With --global the memory of the other
 * registered projects is checked too: a project that cannot be read is listed and the command does not say the entry is gone from
 * everywhere. --also-backups also removes the text from the backup copies OMC can change; the other copies are only listed. A link
 * where a store keeps its memory is not followed: it is listed under Stores not checked, so the exit code is 1. Exit
 * codes: 0 done, 1 not confirmed, no such entry, refused, failed part way, or a place that was not checked or not changed (listed under
 * Projects not checked, Projects where the change failed, Copies without a key, Unreadable files, Stores not checked, or Copies in
 * other stores; what is still there is listed),
 * 2 no terminal and no --yes. A page whose superseded_by named the deleted entry is listed: it stays superseded, with no replacement,
 * and no decision applies to it.
 */
import { basename, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import {
  planPurge,
  purgeEntry,
  type PurgeItem,
  type PurgePlan,
  type PurgeResult,
  type PurgeScope,
  type PurgeSkip,
  type PurgeSkipKind,
} from '../../features/memory/purge.js';
import {
  findEntryCopies,
  type StoreCopy,
  type StoreCopyList,
  storeSearchEnabled,
} from '../../features/memory/store-copies.js';
import {
  type CopyList,
  type OutOfReachCopy,
  listCopies,
  type PurgeCopiesResult,
  purgeCopies,
  type SnapshotCopy,
} from '../../features/memory/purge-copies.js';
import { noProjectOf } from '../../lib/memory-location.js';
import { terminalText } from '../../lib/terminal-text.js';

export interface MemoryDeleteOptions {
  project?: string | undefined;
  /** Delete without asking. Needed when there is no terminal to ask in. */
  yes?: boolean | undefined;
  /** Also remove the text from the backup copies OMC can change. */
  alsoBackups?: boolean | undefined;
  /** Delete the entry of the global library instead of the project's entry. */
  global?: boolean | undefined;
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

/** An item that holds the entry itself. A leftover search index, approval or superseded_by mark does not, on its own. */
function holdsEntry(item: PurgeItem): boolean {
  return item.kind !== 'index-db' && item.kind !== 'approval' && item.kind !== 'predecessor';
}

function whereOf(plan: PurgePlan): string {
  return plan.scope === 'global' ? 'the global library' : `project ${terminalText(plan.root)}`;
}

function missingMessage(plan: PurgePlan, otherHolds: boolean): string {
  const base = `No entry ${terminalText(plan.id)} in ${whereOf(plan)}.`;
  return plan.scope === 'project' && otherHolds ? `${base} It is in the global library: use --global to delete it.` : base;
}

function printPlan(plan: PurgePlan, copies: CopyList, storeCopies: StoreCopyList, alsoBackups: boolean): void {
  console.log(`Entry ${terminalText(plan.id)} in ${whereOf(plan)}.`);
  const memory = plan.items.filter(item => item.kind !== 'predecessor');
  if (memory.length === 0) {
    console.log('Memory to delete: none.');
  } else {
    console.log('Memory to delete:');
    for (const item of memory) console.log(`  ${describeItem(item)}`);
  }
  const predecessors = plan.items.filter(item => item.kind === 'predecessor');
  if (predecessors.length > 0) {
    console.log('Pages superseded by this entry, left without a replacement; no decision applies to them after the delete:');
    for (const item of predecessors) console.log(`  ${terminalText(basename(item.path))}`);
  }
  printNotChecked(plan.skipped, line => console.log(line));
  if (plan.items.some(holdsEntry) && storeSearchEnabled()) console.log(STORE_SEARCH_LIMIT);
  printStoreCopies(storeCopies);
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
function remainingEntry(project: string, id: string, scope: PurgeScope): string[] {
  try {
    return planPurge(project, id, scope).items.map(describeItem);
  } catch {
    return [];
  }
}

/** What the search of the other stores can miss: it finds the whole text and its lines, not a summary or a reworded text. */
const STORE_SEARCH_LIMIT =
  'The other stores were searched for the whole text and for its lines, in the checkouts the project registry lists; ' +
  'a summary or a reworded text is not found, and a worktree the registry does not know was not searched.';

function describeStoreCopy(copy: StoreCopy): string {
  const kind = copy.match === 'exact' ? 'copy of the whole text' : 'possible copy: a line of the text, or the whole of a short text';
  return `${terminalText(copy.storeId)}: ${kind} in ${terminalText(copy.path)}`;
}

/** The copies in the other stores and the stores that were not checked: listed here, and never changed by this command. */
function printStoreCopies(found: StoreCopyList): void {
  if (found.copies.length > 0) {
    console.log('Copies in other stores, not changed by this command:');
    for (const copy of found.copies) console.log(`  ${describeStoreCopy(copy)}`);
  }
  if (found.unchecked.length > 0) {
    console.log('Stores not checked:');
    for (const place of found.unchecked) {
      console.log(`  ${terminalText(place.storeId)} ${terminalText(place.path)}: ${terminalText(place.reason)}`);
    }
  }
}

/** The groups of places that were not checked or not changed, in the order they are printed, with the heading of each group. */
const NOT_CHECKED: ReadonlyArray<{ kind: PurgeSkipKind; heading: string }> = [
  { kind: 'project', heading: 'Projects not checked:' },
  { kind: 'failed', heading: 'Projects where the change failed:' },
  { kind: 'without-keys', heading: 'Copies without a key, not checked:' },
  { kind: 'unreadable', heading: 'Unreadable files, not checked:' },
];

/** Prints each group of places that were not checked and has any, with the reason for each place. */
function printNotChecked(skipped: readonly PurgeSkip[], write: (line: string) => void): void {
  for (const group of NOT_CHECKED) {
    const places = skipped.filter(skip => skip.kind === group.kind);
    if (places.length === 0) continue;
    write(group.heading);
    for (const skip of places) write(`  ${terminalText(skip.path)}: ${terminalText(skip.reason)}`);
  }
}

/** After a run: the places that were not checked or not changed, and what that means for the entry. */
function reportSkipped(plan: PurgePlan, skipped: readonly PurgeSkip[]): void {
  printNotChecked(skipped, line => console.error(line));
  if (skipped.some(skip => skip.kind === 'failed')) {
    console.error('The change failed in the places listed above: the entry is still in them.');
  }
  if (plan.skipped.length > 0 || skipped.some(skip => skip.kind !== 'failed')) {
    console.error('Not everything was checked: the entry may still be in the places listed above.');
  }
}

/** Lines for what a run removed: a removed team copy must be committed, or the repository keeps its text. */
function printRemoved(removed: readonly PurgeItem[]): void {
  for (const item of removed) {
    if (item.kind === 'shared') {
      console.log(`Removed the team copy ${terminalText(item.path)}. Commit that removal, or the repository keeps the text.`);
    }
    if (item.kind === 'predecessor') {
      console.log(`Left without a replacement, no decision applies: ${terminalText(basename(item.path))}.`);
    }
  }
}

/** Whether the item lies in a project whose memory could not be changed: reportSkipped names that project. */
function inSkipped(item: PurgeItem, skipped: readonly PurgeSkip[]): boolean {
  return skipped.some(skip => item.path === skip.path || item.path.startsWith(skip.path + sep));
}

/** A run that stopped: what it removed before the stop is still listed, with the commit reminder for the team copies it removed. */
function failed(message: string, remaining: readonly string[], removed: readonly PurgeItem[] = []): number {
  if (removed.length > 0) console.log(`Removed ${removed.length} item(s) before the stop.`);
  printRemoved(removed);
  console.error(`memory delete failed: ${message}`);
  if (remaining.length > 0) {
    console.error('Still there:');
    for (const line of remaining) console.error(`  ${line}`);
  }
  return 1;
}

/** The backup copies in `now` that the list `shown` does not have: the user has not agreed to removing them. */
function unshownCopies(shown: CopyList, now: CopyList): SnapshotCopy[] {
  const known = new Set(shown.removable.map((copy) => copy.path));
  return now.removable.filter((copy) => !known.has(copy.path));
}

/**
 * The backup copies as they are now, each one agreed to. A copy that appeared after the list was shown is listed and asked for
 * again; with --yes nothing can be asked, so the run stops and removes nothing. Null when nothing may be removed.
 */
async function agreedCopies(
  project: string,
  id: string,
  scope: PurgeScope,
  shown: CopyList,
  yes: boolean,
  consent: DeleteConsent,
): Promise<CopyList | null> {
  let agreed = shown;
  for (;;) {
    const now = listCopies(project, id, scope);
    const added = unshownCopies(agreed, now);
    if (added.length === 0) return now;
    if (yes) {
      console.error('Nothing was deleted: backup copies appeared after the list was shown. Run again to see them:');
      for (const copy of added) console.error(`  ${describeCopy(copy)}`);
      return null;
    }
    console.log('Backup copies that appeared after the list was shown:');
    for (const copy of added) console.log(`  ${describeCopy(copy)}`);
    if (!(await consent.confirm(`Delete entry ${terminalText(id)} with these copies too? [y/N] `))) {
      console.log('Nothing was deleted.');
      return null;
    }
    agreed = now;
  }
}

/** Deletes the entry, then the backup copies when --also-backups is given. Returns the exit code. */
export async function memoryDeleteCommand(
  id: string,
  options: MemoryDeleteOptions,
  consent: DeleteConsent = terminalConsent(),
): Promise<number> {
  const project = resolve(options.project ?? process.cwd());
  const alsoBackups = options.alsoBackups === true;
  const scope: PurgeScope = options.global === true ? 'global' : 'project';
  const otherScope: PurgeScope = scope === 'global' ? 'project' : 'global';
  // The home directory is in no project: a library entry of it has no project memory to read for the hint.
  const fromHome = scope === 'global' && noProjectOf(project)?.kind === 'home';
  let plan: PurgePlan;
  let copies: CopyList;
  let otherHolds: boolean;
  try {
    plan = planPurge(project, id, scope);
    copies = listCopies(project, id, scope);
    // The other place is read for the hint only: the library, never the memory of the other projects.
    otherHolds = !fromHome && planPurge(project, id, otherScope, false).items.some(holdsEntry);
  } catch (error) {
    console.error(`memory delete failed: ${errorMessage(error)}`);
    return 1;
  }

  const holds = plan.items.some(holdsEntry);
  // Read before the question, while the text is still in the wiki: the search changes nothing.
  const storeCopies: StoreCopyList = holds
    ? findEntryCopies(project, id, scope, plan.items.map(item => item.path))
    : { copies: [], unchecked: [] };
  printPlan(plan, copies, storeCopies, alsoBackups);
  if (holds && otherHolds) {
    console.log(
      scope === 'global'
        ? `Deleting the global library entry ${terminalText(plan.id)}. The project has another entry with this id: it stays.`
        : `Deleting the project entry ${terminalText(plan.id)}. The global library has another entry with this id: it stays; use --global to delete that one.`,
    );
  }
  if (!holds) console.error(missingMessage(plan, otherHolds));

  let copiesToRemove = alsoBackups ? copies.removable : [];
  if (plan.items.length === 0 && copiesToRemove.length === 0) return 1;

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

  // The list was read before the answer. A copy made since then is not removed unless it is listed and agreed to as well.
  if (alsoBackups) {
    let agreed: CopyList | null;
    try {
      agreed = await agreedCopies(project, id, scope, copies, options.yes === true, consent);
    } catch (error) {
      return failed(errorMessage(error), []);
    }
    if (agreed === null) return 1;
    copies = agreed;
    copiesToRemove = copies.removable;
  }

  // What the entry removal removed, also when it stops part way: the team copies among them still need a commit.
  let removed: PurgeItem[] = [];
  let result: PurgeResult;
  try {
    result = purgeEntry(plan);
  } catch (error) {
    reportSkipped(plan, []);
    return failed(errorMessage(error), remainingEntry(project, id, scope));
  }
  removed = result.done;
  reportSkipped(plan, result.skipped);
  if (result.error !== undefined) {
    return failed(result.error, result.remaining.map(describeItem), removed);
  }
  // What stays in a project whose memory could not be changed is named by reportSkipped; the rest of the run still goes on.
  const stuck = result.remaining.filter(item => !inSkipped(item, result.skipped));
  if (stuck.length > 0) {
    return failed('the entry is not fully removed', stuck.map(describeItem), removed);
  }
  const memoryDone = removed.filter(item => item.kind !== 'predecessor');
  if (holds) {
    const reach = plan.skipped.length > 0 || result.skipped.length > 0 ? ' in the places that could be read' : '';
    console.log(`Deleted entry ${terminalText(plan.id)}: ${memoryDone.length} item(s) of memory${reach}.`);
  } else if (removed.length > 0) {
    console.log(`Removed ${removed.length} leftover item(s) of ${terminalText(plan.id)}.`);
  }
  printRemoved(removed);

  if (copiesToRemove.length > 0) {
    let copyResult: PurgeCopiesResult;
    try {
      copyResult = purgeCopies(copies);
    } catch (error) {
      return failed(errorMessage(error), copiesToRemove.map(describeCopy));
    }
    if (copyResult.error !== undefined || copyResult.remaining.length > 0) {
      if (copyResult.done.length > 0) console.log(`Removed the text from ${copyResult.done.length} backup copy(ies) before the stop.`);
      return failed(copyResult.error ?? 'some backup copies were not changed', copyResult.remaining.map(describeCopy));
    }
    console.log(`Removed the text from ${copyResult.done.length} backup copy(ies).`);
  }

  if (copies.outOfReach.length > 0) {
    console.log('Copies outside OMC, not touched:');
    for (const copy of copies.outOfReach) console.log(`  ${describeCopy(copy)}`);
  }
  if (storeCopies.copies.length > 0 || storeCopies.unchecked.length > 0) {
    console.log('Not promised gone: the places listed above were not changed or not checked.');
  }
  const storesClean = storeCopies.copies.length === 0 && storeCopies.unchecked.length === 0;
  return (holds || copiesToRemove.length > 0) && plan.skipped.length === 0 && result.skipped.length === 0 && storesClean ? 0 : 1;
}

/** Registers `omc memory delete <id>` under the memory command. */
export function registerMemoryDeleteCommand(memoryCmd: Command): void {
  memoryCmd
    .command('delete <id>')
    .description('Delete an entry from the places OMC can change; lists the copies in other stores and asks (--yes skips the question)')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--yes', 'Delete without asking; needed when there is no terminal')
    .option('--also-backups', 'Also remove the text from the backup copies OMC can change; the other copies are only listed')
    .option('--global', 'Delete the entry of the global library instead of the project entry')
    .action(async (id: string, options: MemoryDeleteOptions) => {
      process.exitCode = await memoryDeleteCommand(id, options);
    });
}
