/**
 * `omc memory review [--yes]`: lists every item that waits for consent on this computer: the pages of the project and of the global
 * library, and the manual notes, directives and claims of the project. Each is printed with its identifier, its kind, its sha256 and
 * the full text the recall shows. A page without a recall summary is followed by a line that its approval covers the whole file, and
 * by the path of that file, which holds all of it. What is listed is the recall's rule (eligibleItemsOf): automatic notes, and expired
 * or withdrawn items, are not listed; a conflicted item is listed only when it is on the not reviewed list (see below). Under OMC_MEMORY=1 an item the session start shows as not reviewed is marked so.
 *
 * In a terminal the command asks which items to approve when any item waits for approval: numbers and ranges, "all", or nothing. When any listed item is marked not
 * reviewed, it then asks which of those to reject: a rejected item leaves the not reviewed list, so the session start stops showing it,
 * and its text stays stored. Leaving that answer empty rejects nothing, and so does skipping an item. A conflicted item on that list is listed too, marked conflicted: the recall does not offer it, so it can only be rejected. Elsewhere the command only lists,
 * unless --yes approves every item shown; --yes rejects nothing. Each chosen item is read again just before the write, and one that
 * changed since it was shown is skipped with a line saying so. The approvals are written with one call per storage. Nothing is written
 * while the session is off the record.
 */
import { join } from 'node:path';
import type { Command } from 'commander';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { type EntryApproval, approveEntries, approveGlobalEntries, approvedHashesOf } from '../../features/memory/approvals.js';
import { readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import {
  DamagedListError,
  NOT_REVIEWED_LABEL,
  notReviewedItemsReadOnlyOf,
  notReviewedListGapOf,
  removeNotReviewed,
  removeStoredNotReviewed,
} from '../../features/memory/transition.js';
import { type EligibleItem, eligibleItemsOf } from '../../hooks/memory-recall/candidates.js';
import { getWikiDir } from '../../hooks/wiki/storage.js';
import { terminalText } from '../../lib/terminal-text.js';
import {
  type ApproveConsent,
  type ExitCode,
  directoryOf,
  itemPreviewLines,
  projectRootOf,
  refuse,
  run,
  succeed,
  terminalConsent,
  writeRefusal,
} from './memory-command-output.js';

export interface MemoryReviewOptions {
  project?: string;
  json?: boolean;
  yes?: boolean;
}

/** One listed item as the JSON output reports it. */
interface ReviewRow {
  id: string;
  kind: string;
  scope: 'project' | 'global';
  title: string;
  sha256: string;
  text: string;
  /** Present only on an item the session start shows as not reviewed. */
  notReviewed?: boolean;
  /** Present only on a conflicted item: the recall does not offer it, so the owner can only reject it. */
  conflicted?: boolean;
}

const REJECT_QUESTION = 'Reject which not reviewed items? Numbers and ranges, "all", or Enter for none: ';

function keyOf(item: EligibleItem): string {
  return `${item.scope}\n${item.approvable.entryId}`;
}

function textKeyOf(item: EligibleItem): string {
  return `${item.approvable.entryId}\n${item.approvable.sha256}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rowOf(item: EligibleItem, notReviewed: boolean, conflicted: boolean): ReviewRow {
  return {
    id: item.approvable.entryId,
    kind: item.approvable.kind,
    scope: item.scope,
    title: item.title,
    sha256: item.approvable.sha256,
    text: item.text,
    ...(notReviewed ? { notReviewed } : {}),
    ...(conflicted ? { conflicted } : {}),
  };
}

/** The items that wait for consent: the recall's items, minus those the approvals of this computer already hold at their current text. */
async function waitingItemsOf(directory: string): Promise<EligibleItem[]> {
  const approved = approvedHashesOf(directory);
  const items = await eligibleItemsOf(projectRootOf(directory), Date.now());
  return items.filter((item) => {
    const held = (item.scope === 'global' ? approved.global : approved.project).get(item.approvable.entryId);
    return held !== item.approvable.sha256;
  });
}

/**
 * The items of the project that the session start shows as not reviewed. The list is read without being taken, so listing writes nothing.
 * It includes a conflicted item, which the recall does not list. Under OMC_MEMORY=1 only.
 */
async function notReviewedOf(directory: string): Promise<EligibleItem[]> {
  if (!memorySwitch('memory', process.env)) return [];
  return notReviewedItemsReadOnlyOf(projectRootOf(directory), Date.now());
}

/**
 * The pages of the list that have no recall summary, each with the path of its file. The text shown for such a page is the start of
 * its file, and its approval covers the whole file.
 */
function wholeFilePathsOf(directory: string, items: readonly EligibleItem[]): Map<EligibleItem, string> {
  const project = projectRootOf(directory);
  const paths = new Map<EligibleItem, string>();
  for (const item of items) {
    if (item.approvable.kind !== 'page') continue;
    const wiki = item.scope === 'global' ? globalWikiOf(directory) : project;
    if ((readEntry(wiki, item.approvable.entryId)?.recallSummary?.trim() ?? '') === '') {
      paths.set(item, join(getWikiDir(wiki), item.approvable.entryId));
    }
  }
  return paths;
}

/** The listing of the items, numbered from 1, each with the full text the recall shows. */
function listingLines(
  items: readonly EligibleItem[],
  wholeFilePaths: ReadonlyMap<EligibleItem, string>,
  notReviewed: readonly boolean[],
  conflicted: ReadonlySet<EligibleItem>,
): string[] {
  return items.flatMap((item, index) => {
    const [header, ...body] = itemPreviewLines(item);
    const path = wholeFilePaths.get(item);
    const whole = path === undefined
      ? []
      : [`Consent covers the whole file, not only the text above. The whole file: ${terminalText(path)}`];
    const marks = `${item.scope === 'global' ? ' [library]' : ''}${notReviewed[index] ? ` [${NOT_REVIEWED_LABEL}]` : ''}${conflicted.has(item) ? ' [conflicted: can only be rejected]' : ''}`;
    return [`${index + 1}. ${header}${marks}`, ...body, ...whole];
  });
}

/**
 * The numbers an answer names, 1-based and in order: "all", "none", an empty answer, or numbers and ranges such as "2 4-6". Null when
 * the answer does not read or names a number outside the list.
 */
function selectionOf(answer: string, count: number): number[] | null {
  const text = answer.trim().toLowerCase();
  if (text === '' || text === 'none' || text === 'n') return [];
  if (text === 'all' || text === 'a') return Array.from({ length: count }, (_, index) => index + 1);
  const picked = new Set<number>();
  for (const token of text.split(/[\s,]+/)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (match === null) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 1 || to > count || from > to) return null;
    for (let number = from; number <= to; number += 1) picked.add(number);
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * The numbers an answer rejects: the items on the not reviewed list, "all" for every one of them, or numbers and ranges that name only
 * such items. Null when the answer does not read or names an item that is not on the list.
 */
function rejectionOf(answer: string, notReviewed: readonly number[], count: number): number[] | null {
  const text = answer.trim().toLowerCase();
  if (text === 'all' || text === 'a') return [...notReviewed];
  const named = selectionOf(answer, count);
  return named === null || named.some(number => !notReviewed.includes(number)) ? null : named;
}

/**
 * Writes the approval of the shown items. Each is read again first: an item that is no longer waiting, or whose sha256 changed since it
 * was shown, is skipped. The rest are approved with one call for the project and one for the library. Returns the identifiers approved
 * and the reason each skipped one was left out.
 */
async function approveShownItems(
  directory: string,
  shown: readonly EligibleItem[],
): Promise<{ approved: string[]; skipped: string[]; projectApproved: number; libraryFailure: string | null }> {
  const current = new Map((await eligibleItemsOf(projectRootOf(directory), Date.now())).map(item => [keyOf(item), item] as const));
  const written: EligibleItem[] = [];
  const skipped: string[] = [];
  const project: EntryApproval[] = [];
  const library: EntryApproval[] = [];
  for (const item of shown) {
    const id = item.approvable.entryId;
    const now = current.get(keyOf(item));
    if (now === undefined) {
      skipped.push(`${id}: no longer waiting, not approved`);
      continue;
    }
    if (now.approvable.sha256 !== item.approvable.sha256) {
      skipped.push(`${id}: changed since it was shown, not approved`);
      continue;
    }
    (item.scope === 'global' ? library : project).push({ entryId: id, sha256: item.approvable.sha256 });
    written.push(item);
  }
  if (project.length > 0) approveEntries(directory, project);
  // The project approvals stay saved when the library write fails. The library items are then not approved, and that is reported.
  let libraryFailure: string | null = null;
  let saved = written;
  if (library.length > 0) {
    try {
      approveGlobalEntries(library);
    } catch (error) {
      libraryFailure = messageOf(error);
      saved = written.filter(item => item.scope !== 'global');
      for (const item of written) {
        if (item.scope === 'global') skipped.push(`${item.approvable.entryId}: library approval not saved, not approved`);
      }
    }
  }
  return { approved: saved.map(item => item.approvable.entryId), skipped, projectApproved: project.length, libraryFailure };
}

/** `omc memory review [--yes]`: lists the items waiting for consent, then approves the ones chosen, or every one with --yes. */
export async function memoryReviewCommand(options: MemoryReviewOptions, consent: ApproveConsent = terminalConsent()): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, async () => {
    const directory = directoryOf(options.project);
    const memoryOn = memorySwitch('memory', process.env);
    // A damaged or unwritable list is named under OMC_MEMORY=1 only. It does not change the exit code.
    const gap = memoryOn ? notReviewedListGapOf() : null;
    if (gap !== null && !json) {
      console.log(terminalText(gap.detail));
      console.log(terminalText(gap.effect));
    }
    const items = await waitingItemsOf(directory);
    const listed = await notReviewedOf(directory);
    const listedKeys = new Set(listed.map(textKeyOf));
    const listedIds = new Set(listed.map(item => item.approvable.entryId));
    const itemKeys = new Set(items.map(textKeyOf));
    // A conflicted item on the list is not offered by the recall, so it is listed after the others, to be rejected only.
    const conflicted = listed.filter(item => !itemKeys.has(textKeyOf(item)));
    const shown = [...items, ...conflicted];
    const rejectOnly = new Set(conflicted);
    const notReviewed = shown.map(item => item.scope === 'project' && listedKeys.has(textKeyOf(item)));
    const marked = notReviewed.some(flag => flag);
    const rows = shown.map((item, index) => rowOf(item, notReviewed[index] === true, rejectOnly.has(item)));
    const data = (approved: string[], skipped: string[], dismissed: string[]): Record<string, unknown> => ({
      items: rows,
      approved,
      skipped,
      ...(marked ? { dismissed } : {}),
      ...(gap !== null ? { notReviewedGap: gap } : {}),
    });
    if (shown.length === 0) return succeed(json, data([], [], []), ['Nothing waits for approval.']);
    if (!json) for (const line of listingLines(shown, wholeFilePathsOf(directory, shown), notReviewed, rejectOnly)) console.log(line);
    if (options.yes !== true && (json || !consent.interactive)) {
      const hint = items.length > 0 ? ', or run again with --yes to approve them all' : '';
      return succeed(json, data([], [], []), [`${shown.length} waiting. Nothing was approved: run in a terminal to choose${hint}.`]);
    }
    const refused = writeRefusal(json);
    if (refused !== null) return refused;
    let chosen: number[];
    let rejected: number[] = [];
    if (options.yes === true) {
      chosen = items.map((_, index) => index + 1);
    } else {
      // Only a conflicted item waits: there is nothing to approve, so the question is not asked.
      chosen = [];
      if (items.length > 0) {
        const approveAnswer = await consent.ask('Approve which? Numbers and ranges such as 1 3-5, "all", or Enter for none: ');
        const approval = selectionOf(approveAnswer, items.length);
        if (approval === null) {
          const namesConflicted = selectionOf(approveAnswer, shown.length)?.some(number => number > items.length) === true;
          return refuse(json, 2, namesConflicted
            ? 'nothing was approved: the answer names a conflicted item, which can only be rejected'
            : 'nothing was approved: the answer names no item of the list', data([], [], []));
        }
        chosen = approval;
      }
      if (marked) {
        const listedNumbers = notReviewed.flatMap((flag, index) => (flag ? [index + 1] : []));
        const rejection = rejectionOf(await consent.ask(REJECT_QUESTION), listedNumbers, shown.length);
        if (rejection === null) {
          return refuse(json, 2, 'nothing was approved or rejected: the answer names no item of the not reviewed list', data([], [], []));
        }
        if (rejection.some(number => chosen.includes(number))) {
          return refuse(json, 2, 'nothing was approved or rejected: an item is named both to approve and to reject', data([], [], []));
        }
        rejected = rejection;
      }
    }
    if (chosen.length === 0 && rejected.length === 0) return succeed(json, data([], [], []), ['Not approved.']);
    const result = await approveShownItems(directory, chosen.map(number => shown[number - 1]));
    const lines = [
      ...(chosen.length > 0 ? [`Approved ${result.approved.length} of ${chosen.length}.`] : []),
      ...result.skipped.map(line => terminalText(line)),
    ];
    const rejectedIds = rejected.map(number => shown[number - 1].approvable.entryId);
    // Without OMC_MEMORY no list is taken; a stored list still loses the approved items.
    if (!memoryOn) removeStoredNotReviewed(projectRootOf(directory), result.approved);
    // The approved items that the list holds leave it at once, so a revoke does not bring them back; an approved item the list does not
    // hold is not given a list of its own. The rejections follow only when every library approval was saved; both are written in one call.
    const rejectionApplies = result.libraryFailure === null;
    const removed = [...result.approved.filter(id => listedIds.has(id)), ...(rejectionApplies ? rejectedIds : [])];
    let listError: string | null = null;
    if (removed.length > 0) {
      try {
        await removeNotReviewed(projectRootOf(directory), removed, Date.now());
      } catch (error) {
        // A damaged list is left unchanged and does not fail an approval. A rejection is kept only in the list, so one that
        // could not be written is reported.
        if (!(error instanceof DamagedListError) || rejectedIds.length > 0) listError = terminalText(messageOf(error));
      }
    }
    if (listError !== null || result.libraryFailure !== null) {
      if (!json) for (const line of lines) console.log(line);
      // Every failure is reported, so the owner sees a library failure and a list failure together.
      const problems: string[] = [];
      if (result.libraryFailure !== null) {
        problems.push(`library approvals not saved: ${terminalText(result.libraryFailure)}. Project approvals saved: ${result.projectApproved}.`);
      }
      if (listError !== null) {
        problems.push(`${rejectionApplies && rejectedIds.length > 0 ? 'rejection not saved' : 'not reviewed list not updated'}: ${listError}.`);
      }
      if (rejectedIds.length > 0 && !rejectionApplies) problems.push('Rejections not done.');
      return refuse(json, 1, problems.join(' '), data(result.approved, result.skipped, []));
    }
    if (rejectedIds.length === 0) return succeed(json, data(result.approved, result.skipped, []), lines);
    lines.push(`Rejected ${rejectedIds.length} not reviewed: the session start stops showing them; their text stays stored.`);
    return succeed(json, data(result.approved, result.skipped, rejectedIds), lines);
  });
}

/** Registers `omc memory review`. memory-entry.ts calls it from registerMemoryEntryCommands. */
export function registerMemoryReviewCommand(memoryCmd: Command): void {
  memoryCmd
    .command('review')
    .description('List every item waiting for consent with its full text, and approve the ones you choose')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--yes', 'Approve every item shown, without the question')
    .option('--json', 'Print one JSON object')
    .action(async (options: MemoryReviewOptions) => {
      process.exitCode = await memoryReviewCommand(options);
    });
}
