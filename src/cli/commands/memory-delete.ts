/**
 * `omc memory delete <id>`: deletes one entry from the places OMC can change. It shows the entry, the backup copies, the copies in
 * other stores and the stores not checked, then asks. Without a terminal it needs --yes. The other stores are only read: a copy
 * found there is listed and never changed. --global deletes the entry of the global library instead
 * of the project's entry; when both have the id, the command says which one it deletes. With --global the memory of the other
 * registered projects is checked too: a project that cannot be read is listed and the command does not say the entry is gone from
 * everywhere. A registered checkout that is not on disk is named in the plan and left out, and so is a project OMC does not know.
 * --also-backups also removes the text from the backup copies OMC can change; the other copies are only listed. A link
 * where a store keeps its memory is not followed: it is listed under Stores not checked, so the exit code is 1. Exit
 * codes: 0 done, 1 not confirmed, no such entry and no backup copy removed, refused, failed part way, or a place that was not checked or not changed (listed under
 * Projects not checked, Projects where the change failed, Copies without a key, Unreadable files, Stores not checked, or Copies in
 * other stores; what is still there is listed),
 * 2 no terminal and no --yes. A page whose superseded_by named the deleted entry is listed: it stays superseded, with no replacement,
 * and no decision applies to it.
 *
 * A copy in another store is never removed unless its row is chosen: the list shows each row with a key, and `--copy <key>` (repeatable)
 * removes that row. A row is removed only while its line or database row still holds the text the list showed; the copies in the
 * Claude Code record and in the replan hints, ultragoal decisions and wishes are listed but never removed. A team file with no tag
 * is named as left in place, since it is not a copy of the entry. A row chosen with --copy is removed before the entry, so a row that cannot be removed
 * stops the run with the entry still in memory. A copy whose chosen rows are removed is listed as still there while a line of its text is
 * left in its place, and the line is named with its place.
 */
import { basename, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import {
  copyRowKey,
  type CopyRow,
  type CopyRowChoice,
  planPurge,
  PurgeNameError,
  purgeEntry,
  removeCopyRows,
  type PurgeItem,
  type PurgePlan,
  type PurgeResult,
  type PurgeScope,
  type PurgeSkip,
  type PurgeSkipKind,
} from '../../features/memory/purge.js';
import {
  type CopyMatch,
  entryTextOf,
  findEntryCopies,
  type LeftText,
  leftTextIn,
  type StoreCopy,
  type StoreCopyList,
  storeSearchEnabled,
} from '../../features/memory/store-copies.js';
import { untaggedTeamFiles } from '../../features/memory/team.js';
import {
  type CopyList,
  type OutOfReachCopy,
  listCopies,
  type PurgeCopiesResult,
  purgeCopies,
  removesClaimsFromCopies,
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
  /** Keys of copy rows in other stores to remove, as the list shows them. */
  copy?: readonly string[] | undefined;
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

/** What a backup copy loses with --also-backups: the text of the entry, and under OMC_MEMORY=1 its claims in a project's snapshots. Library snapshots hold no claims. */
function copyLossOf(scope: PurgeScope): string {
  return scope === 'project' && removesClaimsFromCopies() ? 'the text and the claims of the entry' : 'the text';
}

/** An item that holds the entry itself. A leftover search index, approval or superseded_by mark does not, on its own. */
function holdsEntry(item: PurgeItem): boolean {
  return item.kind !== 'index-db' && item.kind !== 'approval' && item.kind !== 'predecessor';
}

function whereOf(plan: PurgePlan): string {
  return plan.scope === 'global' ? 'the global library' : `project ${terminalText(plan.root)}`;
}

/** Whether the other place holds an entry of this id, for the hint. A name there that differs from the id only in letter case is not one. */
function otherPlaceHolds(project: string, id: string, scope: PurgeScope): boolean {
  try {
    return planPurge(project, id, scope, false).items.some(holdsEntry);
  } catch (error) {
    if (error instanceof PurgeNameError) return false;
    throw error;
  }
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
  if (memory.some(item => item.kind === 'shared')) {
    // A team copy is matched by its tag, which any entry of the same id and key carries: its text may be another member's.
    const inMemory = memory.some(item => item.kind === 'page' || item.kind === 'archive');
    const source = inMemory ? 'not from the entry in memory' : 'since no entry with this id is in memory';
    console.log(`Team copies are matched by their tag only: their text may come from another member's entry with this id and key, ${source}.`);
  }
  const predecessors = plan.items.filter(item => item.kind === 'predecessor');
  if (predecessors.length > 0) {
    console.log('Pages superseded by this entry, left without a replacement; no decision applies to them after the delete:');
    for (const item of predecessors) console.log(`  ${terminalText(basename(item.path))}`);
  }
  printNotChecked(plan.skipped, line => console.log(line));
  if (plan.scope === 'global') {
    const gone = plan.unavailable.length > 0 ? plan.unavailable.map(terminalText).join(', ') : 'none';
    console.log(
      `With --global, left out and not cleaned: the registered checkouts not on disk (${gone}) and every project OMC does not know.`,
    );
  }
  if (plan.items.some(holdsEntry) && storeSearchEnabled()) console.log(STORE_SEARCH_LIMIT);
  printStoreCopies(storeCopies);
  if (copies.removable.length > 0) {
    console.log(
      alsoBackups
        ? `Backup copies with ${copyLossOf(plan.scope)} removed:`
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

/** What the search of the other stores can miss: a summary that keeps few of the words, and a worktree the registry does not know. */
const STORE_SEARCH_LIMIT =
  'The other stores were searched for the whole text, its lines and the lines that keep most of its words, ' +
  'in the checkouts the project registry lists; a summary that keeps fewer words, or a text in another language, is not found, ' +
  'and a worktree the registry does not know was not searched.';

/** How each kind of copy is named: the whole text, a line or a short text, or a summary or a reworded text. */
const COPY_KIND: Record<CopyMatch, string> = {
  exact: 'copy of the whole text',
  partial: 'possible copy: a line of the text, or the whole of a short text',
  similar: 'possible copy: a summary or a reworded text that keeps most of its words',
};

/**
 * Stores whose copies are listed and never removed by this command, with the sentence each one is listed with: Claude Code's records, and
 * records that no command removes. A row there is shown without a key, so it cannot be chosen with --copy.
 */
const KEPT_STORES: ReadonlyMap<string, string> = new Map([
  ['transcripts', 'kept, a record of Claude Code this command does not change'],
  ['claude-memory-history', 'kept, a record of Claude Code this command does not change'],
  ['replan-hints', 'kept, this command does not change the replan hints'],
  ['ultragoal-decisions', 'kept, this command does not change the ultragoal decision rows'],
  ['wishes', 'kept, this command does not change the wishes'],
]);

/** The most characters of a row's text that a list shows. */
const PREVIEW_CHARS = 80;

/** The most lines of one copy that a run names as still there; the rest of them are counted. */
const STILL_THERE_LINES = 20;

/** A text as a list shows it: on one line, and cut to PREVIEW_CHARS. */
function previewOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}...` : flat;
}

/** One row of a copy, with its key, where it is, and a short preview of its text. */
function describeRow(copy: StoreCopy, row: CopyRow): string {
  const place =
    row.kind === 'line' ? `line ${row.line}` : `table ${terminalText(row.table)} row ${row.rowid} column ${terminalText(row.column)}`;
  return `[${copyRowKey(copy.path, row)}] ${terminalText(copy.storeId)}: ${COPY_KIND[copy.match]} at ${place} in ${terminalText(copy.path)}: "${terminalText(previewOf(row.text))}"`;
}

/** A chosen row as the command names it: its store, its place and its file or database. */
function describeChoice(choice: CopyRowChoice): string {
  const row = choice.row;
  const place = row.kind === 'line' ? `line ${row.line}` : `table ${terminalText(row.table)} row ${row.rowid}`;
  return `${terminalText(choice.storeId)}: ${place} in ${terminalText(choice.path)}`;
}

/** The rows the keys name in the list, and the keys that name none: a row that is gone or changed, or one in a kept record. */
function rowsNamedBy(keys: readonly string[], found: StoreCopyList): { choices: CopyRowChoice[]; unknown: string[] } {
  const listed = found.copies.flatMap(copy =>
    KEPT_STORES.has(copy.storeId)
      ? []
      : copy.rows.map(row => ({ key: copyRowKey(copy.path, row), choice: { storeId: copy.storeId, path: copy.path, row } })),
  );
  const choices: CopyRowChoice[] = [];
  const unknown: string[] = [];
  for (const key of new Set(keys)) {
    const match = listed.find(item => item.key === key);
    if (match === undefined) unknown.push(key);
    else choices.push(match.choice);
  }
  return { choices, unknown };
}

/** The copies in the other stores and the stores that were not checked: listed here, and a row is removed only when its key is given. */
function printStoreCopies(found: StoreCopyList): void {
  if (found.copies.length > 0) {
    console.log('Copies in other stores. Nothing is removed unless a row key is given with --copy:');
    for (const copy of found.copies) {
      const kept = KEPT_STORES.get(copy.storeId);
      if (kept !== undefined) {
        console.log(`  ${terminalText(copy.storeId)}: ${COPY_KIND[copy.match]} in ${terminalText(copy.path)}: ${kept}`);
      } else if (copy.rows.length === 0) {
        console.log(`  ${terminalText(copy.storeId)}: ${COPY_KIND[copy.match]} in ${terminalText(copy.path)}: not removable here (not a plain text file or a database row)`);
      } else {
        for (const row of copy.rows) console.log(`  ${describeRow(copy, row)}`);
      }
    }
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

/** Lines for the text that removed rows left in their copies: the first STILL_THERE_LINES of each copy, then how many more it holds. */
function printStillThere(leftBy: ReadonlyMap<StoreCopy, readonly LeftText[]>): void {
  for (const [copy, left] of leftBy) {
    for (const item of left.slice(0, STILL_THERE_LINES)) {
      console.log(
        `  Still there: ${terminalText(copy.storeId)} ${terminalText(copy.path)}: ${terminalText(item.place)}: "${terminalText(previewOf(item.text))}"`,
      );
    }
    if (left.length > STILL_THERE_LINES) console.log(`  and ${left.length - STILL_THERE_LINES} more still there in this copy, not listed`);
  }
}

/** Names the team files of the project that have no team tag and stay: they are not copies of the entry, so the delete does not touch them. */
function printUntaggedTeamFiles(project: string): void {
  let files: ReturnType<typeof untaggedTeamFiles>;
  try {
    files = untaggedTeamFiles(project);
  } catch (error) {
    // The purge already names an unreadable team folder as not checked.
    console.error(`Team files with no tag not listed: ${errorMessage(error)}`);
    return;
  }
  if (files.length === 0) return;
  console.log('Team files left as they are, with no team tag, so not copies of this entry:');
  for (const file of files) console.log(`  ${terminalText(file.path)}`);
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
    // The other place is read for the hint only: the library, never the memory of the other projects. A name there that differs from the id
    // only in letter case is another entry, so it is no hint.
    otherHolds = !fromHome && otherPlaceHolds(project, id, otherScope);
  } catch (error) {
    console.error(`memory delete failed: ${errorMessage(error)}`);
    return 1;
  }

  const holds = plan.items.some(holdsEntry);
  // Read before the question, while the text is still in the wiki: the search changes nothing.
  const storeCopies: StoreCopyList = holds
    ? findEntryCopies(project, id, scope, plan.items.map(item => item.path))
    : { copies: [], unchecked: [] };
  // The text as the list read it. The entry is gone after the removal, so the check of what is left needs it now.
  const searched = holds && storeSearchEnabled() ? entryTextOf(project, id, scope) : null;
  printPlan(plan, copies, storeCopies, alsoBackups);
  if (holds && otherHolds) {
    console.log(
      scope === 'global'
        ? `Deleting the global library entry ${terminalText(plan.id)}. The project has another entry with this id: it stays.`
        : `Deleting the project entry ${terminalText(plan.id)}. The global library has another entry with this id: it stays; use --global to delete that one.`,
    );
  }
  if (!holds) console.error(missingMessage(plan, otherHolds));

  // Rows are chosen only from the list just shown: a key that is not in it changes nothing.
  let choices: CopyRowChoice[] = [];
  if (options.copy !== undefined && options.copy.length > 0) {
    if (!holds) {
      console.error('memory delete failed: --copy needs the entry in memory, because its copies are listed from its text. Nothing was deleted.');
      return 1;
    }
    const named = rowsNamedBy(options.copy, storeCopies);
    if (named.unknown.length > 0) {
      console.error(
        `memory delete failed: no removable copy row with key ${named.unknown.join(', ')} in the list above: its text changed or it is gone. Nothing was deleted.`,
      );
      return 1;
    }
    choices = named.choices;
    console.log('Copy rows to remove:');
    for (const choice of choices) console.log(`  ${describeChoice(choice)}`);
  }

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

  // The chosen rows go before the entry, while its text is still in the wiki. A row that is refused stops the run with the entry in memory.
  // The text a removed row left in its copy is checked at once, before a refusal or a later stop can end the run, so it is named on every path.
  const gone = new Set<string>();
  const leftBy = new Map<StoreCopy, LeftText[]>();
  if (choices.length > 0) {
    const rows = removeCopyRows(choices);
    for (const choice of rows.done) {
      gone.add(copyRowKey(choice.path, choice.row));
      console.log(`Removed the copy row ${describeChoice(choice)}.`);
    }
    for (const copy of storeCopies.copies) {
      if (searched === null || !copy.rows.some(row => gone.has(copyRowKey(copy.path, row)))) continue;
      leftBy.set(copy, leftTextIn(copy, searched));
    }
    printStillThere(leftBy);
    if (rows.refused.length > 0) {
      return failed(
        'some copy rows were not removed; the entry was not deleted',
        rows.refused.map(refusal => `${describeChoice(refusal)}: ${refusal.reason}`),
      );
    }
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
  if (holds && memoryDone.length > 0) {
    let reach = '';
    if (result.skipped.length > 0) reach = ' in the places that could be changed';
    else if (plan.skipped.length > 0) reach = ' in the places that could be read';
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
      if (copyResult.done.length > 0) console.log(`Removed ${copyLossOf(scope)} from ${copyResult.done.length} backup copy(ies) before the stop.`);
      return failed(copyResult.error ?? 'some backup copies were not changed', copyResult.remaining.map(describeCopy));
    }
    console.log(`Removed ${copyLossOf(scope)} from ${copyResult.done.length} backup copy(ies).`);
  }

  if (copies.outOfReach.length > 0) {
    console.log('Copies outside OMC, not touched:');
    for (const copy of copies.outOfReach) console.log(`  ${describeCopy(copy)}`);
  }
  // A team file with no tag is not a copy of any entry: it stays, and is named here so it is not taken for one.
  if (plan.scope === 'project') printUntaggedTeamFiles(plan.root);
  // A copy stays listed while one of its rows is left, when it has no row this command can remove, or while a line of its text is left
  // in its place: a short line counts, so a copy is not taken for gone while a line of it is still there.
  const listed = storeCopies.copies.filter(
    copy =>
      copy.rows.length === 0 || copy.rows.some(row => !gone.has(copyRowKey(copy.path, row))) || (leftBy.get(copy)?.length ?? 0) > 0,
  );
  if (listed.length > 0 || storeCopies.unchecked.length > 0) {
    console.log('Not promised gone: the places listed above were not changed or not checked.');
  }
  const storesClean = listed.length === 0 && storeCopies.unchecked.length === 0;
  return (holds || copiesToRemove.length > 0) && plan.skipped.length === 0 && result.skipped.length === 0 && storesClean ? 0 : 1;
}

function collectKey(value: string, previous: string[]): string[] {
  return [...previous, value];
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
    .option('--copy <key>', 'Also remove the copy row with this key from the list of other stores; repeatable', collectKey, [] as string[])
    .action(async (id: string, options: MemoryDeleteOptions) => {
      process.exitCode = await memoryDeleteCommand(id, options);
    });
}
