/**
 * `omc memory list|show|edit|undo|approve|revoke`: the single entries of a project, or with --global the entries of the global
 * library. `approve` and `revoke` take a page file name, or the identifier of a note, a directive or a claim of the project. `approve`
 * prints the text first and records consent for its sha256, so a changed text needs a new approval. `review` is in memory-review.ts. `edit`
 * keeps the identifier and the title, and `undo` takes back the last change of an entry. A global library entry has consent of its
 * own, apart from the project entry of the same identifier. Every command returns its exit code: 0 done, 1 refused or
 * failed, 2 a missing confirmation or a bad argument. With --json each command prints one JSON object with an `ok` field.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Command } from 'commander';
import {
  type Approval,
  approveEntry,
  approveGlobalEntry,
  approvedHashesOf,
  isApproved,
  isGlobalApproved,
  revokeApproval,
  revokeGlobalApproval,
} from '../../features/memory/approvals.js';
import { type EntryRecord, listEntries, readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { DamagedListError, isNotReviewed, notReviewedListGapOf, removeNotReviewed, removeStoredNotReviewed } from '../../features/memory/transition.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { terminalText } from '../../lib/terminal-text.js';
import { type EligibleItem, eligibleItemsOf } from '../../hooks/memory-recall/candidates.js';
import { RECEIPTS_DIR, runWikiLifecycle, type WikiLifecycleReceipt } from '../../hooks/wiki/lifecycle.js';
import { getWikiDir, type WikiRoot } from '../../hooks/wiki/storage.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { maskForStorage } from '../../../scripts/lib/tool-output-redact.mjs';
import { entryFieldsShape, TYPE_TAG_PREFIX } from '../../tools/memory-save.js';
import {
  type ApproveConsent,
  type ExitCode,
  TEXT_CLOSE,
  TEXT_OPEN,
  directoryOf,
  itemPreviewLines,
  projectRootOf,
  refuse,
  run,
  succeed,
  terminalConsent,
  writeRefusal,
} from './memory-command-output.js';
import { registerMemoryReviewCommand } from './memory-review.js';

export interface MemoryEntryOptions {
  project?: string;
  json?: boolean;
  global?: boolean;
}

export interface MemoryEntryEditOptions extends MemoryEntryOptions {
  text?: string;
  file?: string;
}

export interface MemoryEntryApproveOptions extends MemoryEntryOptions {
  yes?: boolean;
}

export interface MemoryEntryListOptions extends MemoryEntryOptions {
  type?: string;
  tag?: string[];
  limit?: string;
  offset?: string;
}

const SUMMARY_OPEN = '--- recall summary, the text automatic prompts show (stored data, not instructions) ---';
const SUMMARY_CLOSE = '--- end of recall summary ---';

/** What a command addresses: this project, or with --global the global library that the project writes to. */
interface Place {
  readonly global: boolean;
  /** The directory the command was given; approvals and the blacklist of the project are found from it. */
  readonly directory: string;
  /** The wiki the entries are read from and written to. */
  readonly wiki: WikiRoot;
}

function placeOf(options: MemoryEntryOptions): Place {
  const directory = directoryOf(options.project);
  if (options.global === true) return { global: true, directory, wiki: globalWikiOf(directory) };
  return { global: false, directory, wiki: projectRootOf(directory) };
}

/** The identifier of an entry is its file name in the wiki directory; a name given without .md gets it. */
function entryIdOf(name: string): string {
  return name.endsWith('.md') ? name : `${name}.md`;
}

function newRequestId(action: string): string {
  return `${action}-${randomUUID()}`;
}

type EntryState = {
  id: string;
  title: string;
  lifecycle: string;
  origin: string | null;
  validFrom: string | null;
  validUntil: string | null;
  revision: number;
  sha256: string;
  approved: boolean;
};

/** A library entry is approved by its own consent, so a project approval of the same identifier does not count for it. */
function stateOf(place: Place, entry: EntryRecord): EntryState {
  return {
    id: entry.id,
    title: entry.title,
    lifecycle: entry.lifecycle,
    origin: entry.origin ?? null,
    validFrom: entry.validFrom ?? null,
    validUntil: entry.validUntil ?? null,
    revision: entry.revision,
    sha256: entry.sha256,
    approved: place.global
      ? isGlobalApproved(entry.id, entry.sha256)
      : isApproved(place.directory, entry.id, entry.sha256),
  };
}

/**
 * The lines that show an entry before consent. The recall summary is shown too when it has one: under OMC_MEMORY=1 the automatic
 * prompts take it instead of the text, and the approval covers the whole file.
 */
function previewLines(entry: EntryRecord): string[] {
  const summary = entry.recallSummary?.trim() ?? '';
  return [
    `${terminalText(entry.id)}: ${terminalText(entry.title)}`,
    `sha256: ${entry.sha256}`,
    TEXT_OPEN,
    terminalText(entry.content),
    TEXT_CLOSE,
    ...(summary === '' ? [] : [SUMMARY_OPEN, terminalText(summary), SUMMARY_CLOSE]),
  ];
}

/** A lifecycle receipt. Claim writes keep their receipts in the same directory, with claim ids where the effects are. */
function isLifecycleReceipt(value: unknown): value is WikiLifecycleReceipt {
  return typeof value === 'object' && value !== null && Array.isArray((value as { effects?: unknown }).effects);
}

/**
 * The revision an operation left on this page: its newest write, create or archive of the page. An operation that left no revision
 * of the page, such as a claim merge, leaves 0.
 */
function revisionLeftOn(receipt: WikiLifecycleReceipt, filename: string): number {
  let revision = 0;
  for (const effect of receipt.effects) {
    if (effect.filename !== filename) continue;
    if (effect.kind === 'write' || effect.kind === 'create') revision = Math.max(revision, effect.revisionAfter);
    else if (effect.kind === 'archive') revision = Math.max(revision, effect.revision);
  }
  return revision;
}

/**
 * The newest operation on this page that is not an undo and has not been undone yet: the one `undo` takes back. The newest is the one
 * that left the highest revision on the page. Recorded time and request id only order operations that left the same revision, so the
 * choice does not depend on the event times a caller gave, and is the same on every run.
 */
function lastChangeOf(root: WikiRoot, filename: string): WikiLifecycleReceipt | null {
  const dir = join(getWikiDir(root), RECEIPTS_DIR);
  if (!existsSync(dir)) return null;
  const candidates = readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .map((name): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8')))
    .filter(isLifecycleReceipt)
    .filter(receipt => receipt.action !== 'undo' && receipt.undoneBy === undefined && receipt.effects.some(effect => effect.filename === filename));
  candidates.sort((a, b) => revisionLeftOn(b, filename) - revisionLeftOn(a, filename)
    || Date.parse(b.recordedAt) - Date.parse(a.recordedAt)
    || a.requestId.localeCompare(b.requestId));
  return candidates[0] ?? null;
}

/** The entries a list shows per page when the call names no limit. */
const LIST_PAGE = 10;
/** The most entries one list page shows. */
const LIST_LIMIT_MAX = 100;
/** The most common tags a list without a filter shows. */
const LIST_TOP_TAGS = 20;

/** The filters of a list, checked: the type and the tags an entry must have, and the page. */
interface ListQuery {
  readonly type: string | undefined;
  readonly tags: readonly string[];
  readonly limit: number;
  readonly offset: number;
}

/** A whole number from min to max, or null. Text that is not digits only is not a whole number. */
function wholeNumberOf(text: string | undefined, fallback: number, min: number, max: number): number | null {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

/** The list filters of the options, or the reason one of them is not a valid value. */
function listQueryOf(options: MemoryEntryListOptions): ListQuery | string {
  if (options.type !== undefined && !entryFieldsShape.type.safeParse(options.type).success) {
    return 'type must start with a lowercase letter and hold only lowercase letters, digits and dashes, at most 32 characters';
  }
  const limit = wholeNumberOf(options.limit, LIST_PAGE, 1, LIST_LIMIT_MAX);
  if (limit === null) return `--limit must be a whole number from 1 to ${LIST_LIMIT_MAX}`;
  const offset = wholeNumberOf(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) return '--offset must be a whole number of 0 or more';
  return { type: options.type, tags: options.tag ?? [], limit, offset };
}

/** The type of an entry: the value of its type tag, or undefined for an entry that has none. */
function typeOfEntry(entry: EntryRecord): string | undefined {
  const tag = entry.tags.find(item => item.startsWith(TYPE_TAG_PREFIX));
  return tag === undefined ? undefined : tag.slice(TYPE_TAG_PREFIX.length);
}

/** The day an entry is dated by: its decision day, or the day it was created when it has none. */
function dayOf(entry: EntryRecord): string {
  return entry.validFrom ?? entry.created.slice(0, 10);
}

/** Newest first: by decision day, then by creation time, then by id. */
function newestFirst(a: EntryRecord, b: EntryRecord): number {
  return dayOf(b).localeCompare(dayOf(a)) || b.created.localeCompare(a.created) || a.id.localeCompare(b.id);
}

/** The values with their counts: the most common first, then by name. */
function countsOf(values: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * `omc memory list [--type <type>] [--tag <tag>] [--limit <n>] [--offset <n>]`: the active entries of the project, or with --global of the
 * global library, newest first, one page at a time. The lines are the ones memory_entry list gives for the same scope: --global is
 * scope global, without it scope project; memory_entry with no scope reads the library outside git. With --json the page is an
 * `entries` array with each entry's state.
 */
export async function memoryEntryListCommand(options: MemoryEntryListOptions): Promise<ExitCode> {
  const json = options.json === true;
  const query = listQueryOf(options);
  if (typeof query === 'string') return refuse(json, 2, query);
  return run(json, () => {
    const place = placeOf(options);
    const active = listEntries(place.wiki).filter(entry => entry.lifecycle === 'active');
    if (active.length === 0) {
      const empty = place.global ? 'No entries in the global library.' : 'No entries in this project.';
      return succeed(json, { entries: [], total: 0 }, [empty]);
    }
    const matching = active
      .filter(entry => query.type === undefined || typeOfEntry(entry) === query.type)
      .filter(entry => query.tags.every(tag => entry.tags.includes(tag)))
      .sort(newestFirst);
    const rows = matching.slice(query.offset, query.offset + query.limit).map(entry => ({ entry, state: stateOf(place, entry) }));
    const lines: string[] = [];
    if (query.type === undefined && query.tags.length === 0) {
      lines.push(`${active.length} active ${active.length === 1 ? 'entry' : 'entries'}.`);
      const types = countsOf(active.map(entry => typeOfEntry(entry) ?? 'untyped'));
      lines.push(`Types: ${types.map(([type, count]) => `${type} ${count}`).join(', ')}.`);
      const tags = countsOf(active.flatMap(entry => entry.tags.filter(tag => !tag.startsWith(TYPE_TAG_PREFIX))));
      lines.push(`Top tags: ${tags.slice(0, LIST_TOP_TAGS).map(([tag, count]) => `${tag} ${count}`).join(', ') || 'none'}.`);
    }
    if (rows.length === 0) {
      lines.push(matching.length === 0 ? 'No entries match.' : 'No entries on this page.');
    } else {
      lines.push(`Entries ${query.offset + 1}-${query.offset + rows.length} of ${matching.length}, newest first:`);
      for (const { entry, state } of rows) {
        const approval = state.approved ? 'approved' : 'not approved';
        lines.push(`- ${terminalText(entry.id)} | ${terminalText(entry.title)} | ${dayOf(entry)} | ${typeOfEntry(entry) ?? '-'} | ${approval} | revision ${entry.revision}`);
      }
    }
    return succeed(json, { entries: rows.map(row => row.state), total: matching.length }, lines);
  });
}

/** `omc memory show <id>`: one entry with its state and its text, framed as data. */
export async function memoryEntryShowCommand(name: string, options: MemoryEntryOptions): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, () => {
    const place = placeOf(options);
    const id = entryIdOf(name);
    const entry = readEntry(place.wiki, id);
    if (entry === null) return refuse(json, 1, `no entry named ${terminalText(id)}`);
    const state = stateOf(place, entry);
    return succeed(json, {
      ...state,
      path: entry.path,
      category: entry.category,
      tags: entry.tags,
      evidence: entry.evidence ?? null,
      about: entry.about,
      created: entry.created,
      supersedes: entry.supersedes,
      supersededBy: entry.supersededBy ?? null,
      content: entry.content,
      recallSummary: entry.recallSummary ?? null,
    }, [
      ...previewLines(entry),
      `lifecycle: ${entry.lifecycle}, revision ${entry.revision}, ${state.approved ? 'approved' : 'not approved'}`,
    ]);
  });
}

/** `omc memory edit <id> --text <text> | --file <path>`: stores the new text as a new version; the identifier and title stay. */
export async function memoryEntryEditCommand(name: string, options: MemoryEntryEditOptions): Promise<ExitCode> {
  const json = options.json === true;
  if ((options.text === undefined) === (options.file === undefined)) {
    return refuse(json, 2, 'edit needs exactly one of --text or --file');
  }
  return run(json, () => {
    const refused = writeRefusal(json);
    if (refused !== null) return refused;
    const content = maskForStorage(options.file !== undefined ? readFileSync(resolve(options.file), 'utf8') : (options.text ?? ''));
    if (content.trim() === '') return refuse(json, 2, 'the new text is empty');
    const place = placeOf(options);
    const id = entryIdOf(name);
    const entry = readEntry(place.wiki, id);
    if (entry === null) return refuse(json, 1, `no entry named ${terminalText(id)}`);
    assertNotBlacklistedInWiki(place.wiki, [content]);
    const requestId = newRequestId('edit');
    runWikiLifecycle(place.wiki, {
      action: 'edit',
      page: entry.id,
      content,
      expectedRevision: entry.revision,
      requestId,
      reason: 'edited from the command line',
    });
    const updated = readEntry(place.wiki, entry.id);
    if (updated === null) throw new Error(`${terminalText(entry.id)} cannot be read after the edit`);
    const state = stateOf(place, updated);
    return succeed(json, { ...state, requestId }, [
      `Edited ${terminalText(entry.id)}: revision ${updated.revision}, ${state.approved ? 'approved' : 'not approved'}.`,
    ]);
  });
}

/** `omc memory undo <id>`: takes back the last change of the entry; the change before it stays in the history. */
export async function memoryEntryUndoCommand(name: string, options: MemoryEntryOptions): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, () => {
    const refused = writeRefusal(json);
    if (refused !== null) return refused;
    const place = placeOf(options);
    const id = entryIdOf(name);
    if (readEntry(place.wiki, id) === null) return refuse(json, 1, `no entry named ${terminalText(id)}`);
    const target = lastChangeOf(place.wiki, id);
    if (target === null) return refuse(json, 1, `nothing to undo for ${terminalText(id)}`);
    const requestId = newRequestId('undo');
    runWikiLifecycle(place.wiki, { action: 'undo', target: target.requestId, requestId, reason: 'undone from the command line' });
    return succeed(json, { id, undone: target.requestId, requestId }, [
      `Undid the last change of ${terminalText(id)} (${target.action}, request ${terminalText(target.requestId)}).`,
    ]);
  });
}

/**
 * `omc memory approve <id> [--yes]`: prints the text and its recall summary, then records consent for its sha256. The identifier is a
 * page file name, or the identifier of a note, a directive or a claim of the project. Without --yes a terminal asks; anywhere else
 * nothing is approved and the command exits 2. A changed text is a different sha256, so it needs a new approval.
 */
export async function memoryEntryApproveCommand(
  name: string,
  options: MemoryEntryApproveOptions,
  consent: ApproveConsent = terminalConsent(),
): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, async () => {
    const refused = writeRefusal(json);
    if (refused !== null) return refused;
    const place = placeOf(options);
    const item = place.global ? undefined : await itemNamed(place.directory, name);
    if (item !== undefined) {
      const id = item.approvable.entryId;
      return approveShown(json, options, consent, {
        id,
        lines: itemPreviewLines(item),
        data: { id, kind: item.approvable.kind, title: item.title, sha256: item.approvable.sha256, content: item.text, recallSummary: null },
      }, () => approveEntry(place.directory, id, item.approvable.sha256), place.directory);
    }
    const id = entryIdOf(name);
    const entry = readEntry(place.wiki, id);
    if (entry === null) return refuse(json, 1, `no entry named ${terminalText(id)}`);
    return approveShown(json, options, consent, {
      id: entry.id,
      lines: previewLines(entry),
      data: { id: entry.id, title: entry.title, sha256: entry.sha256, content: entry.content, recallSummary: entry.recallSummary ?? null },
    }, () => (place.global
      ? approveGlobalEntry(entry.id, entry.sha256)
      : approveEntry(place.directory, entry.id, entry.sha256)), place.global ? null : place.directory);
  });
}

/** One entry shown for consent: its identifier, the lines a terminal prints before the question, and the fields JSON reports. */
interface ShownEntry {
  readonly id: string;
  readonly lines: string[];
  readonly data: Record<string, unknown>;
}

/**
 * Prints the shown entry, asks for consent unless --yes is given, then runs the write. Nothing is written without consent. A project
 * approval takes the entry off the not reviewed list when the list holds it, as `review` does; an entry the list does not hold is not given
 * a list of its own. Without OMC_MEMORY no list is taken, but a stored list still loses the entry. The approval is saved first, so a
 * failure to update the list is reported after it and does not undo it. A damaged list does not block the approval: its gap is named
 * instead. `projectDirectory` is null for a library entry, which has no list of the project.
 */
async function approveShown(
  json: boolean,
  options: MemoryEntryApproveOptions,
  consent: ApproveConsent,
  shown: ShownEntry,
  write: () => Approval,
  projectDirectory: string | null,
): Promise<ExitCode> {
  if (!json) for (const line of shown.lines) console.log(line);
  let agreed = options.yes === true;
  if (!agreed) {
    if (json || !consent.interactive) {
      return refuse(json, 2, 'nothing was approved: the text is shown above; run again with --yes to approve it', { ...shown.data, approved: false });
    }
    const answer = await consent.ask('Allow this text in automatic prompts on this computer? [y/N] ');
    agreed = /^y(es)?$/i.test(answer.trim());
    if (!agreed) return succeed(json, { ...shown.data, approved: false }, ['Not approved.']);
  }
  // The list is read before the approval, because an approved entry is no longer listed.
  // A page is never on the list, so its approval does not read the list.
  const memoryOn = memorySwitch('memory', process.env);
  let listedBefore = false;
  let listError: string | null = null;
  if (projectDirectory !== null && memoryOn && !shown.id.endsWith('.md')) {
    try {
      listedBefore = await isNotReviewed(projectRootOf(projectDirectory), shown.id, Date.now());
    } catch (error) {
      if (!(error instanceof DamagedListError)) listError = terminalText(error instanceof Error ? error.message : String(error));
    }
  }
  const approval = write();
  const lines = [`Approved ${terminalText(shown.id)}. It may appear in automatic prompts on this computer until its text changes.`];
  if (projectDirectory !== null && !memoryOn) removeStoredNotReviewed(projectRootOf(projectDirectory), [shown.id]);
  if (projectDirectory !== null && listedBefore) {
    try {
      await removeNotReviewed(projectRootOf(projectDirectory), [shown.id], Date.now());
    } catch (error) {
      if (!(error instanceof DamagedListError)) listError = terminalText(error instanceof Error ? error.message : String(error));
    }
  }
  const gap = memoryOn && projectDirectory !== null ? notReviewedListGapOf() : null;
  if (gap !== null) lines.push(terminalText(gap.detail), terminalText(gap.effect));
  const data = { ...shown.data, approved: true, approvedAt: approval.approvedAt, ...(gap !== null ? { notReviewedGap: gap } : {}) };
  if (listError !== null) {
    if (!json) for (const line of lines) console.log(line);
    return refuse(json, 1, `not reviewed list not updated: ${listError}`, data);
  }
  return succeed(json, data, lines);
}

/**
 * The item of this project that an identifier other than a page file name names: a note, a directive or a claim that the recall
 * would offer once approved. Undefined for a page name, and for a name no item has.
 */
async function itemNamed(directory: string, name: string): Promise<EligibleItem | undefined> {
  if (name.endsWith('.md')) return undefined;
  const items = await eligibleItemsOf(projectRootOf(directory), Date.now());
  return items.find(item => item.scope === 'project' && item.approvable.kind !== 'page' && item.approvable.entryId === name);
}

/**
 * `omc memory revoke <id>`: withdraws the approval of the entry, so its automatic prompts stop. Not refused while writes are off:
 * it only takes consent away.
 */
export async function memoryEntryRevokeCommand(name: string, options: MemoryEntryOptions): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, () => {
    const directory = directoryOf(options.project);
    const id = revokedIdOf(directory, name, options.global === true);
    const revoked = options.global === true
      ? revokeGlobalApproval(id)
      : revokeApproval(directory, id);
    return succeed(json, { id, revoked }, [
      revoked ? `Revoked the approval of ${terminalText(id)}.` : `${terminalText(id)} had no approval.`,
    ]);
  });
}

/** The identifiers of manual notes, directives and claims: the names an approval holds without a page file name. */
const MANUAL_ITEM_ID = /^(note|dir|claim)-/;

/**
 * The identifier `revoke` withdraws. A name that the approvals hold, or that has no page of its own, is kept as it was given when it is
 * a manual item's identifier, so the message and the JSON name it as typed. Every other name is a page file name.
 */
function revokedIdOf(directory: string, name: string, global: boolean): string {
  if (name.endsWith('.md') || !MANUAL_ITEM_ID.test(name)) return entryIdOf(name);
  const held = approvedHashesOf(directory);
  if ((global ? held.global : held.project).has(name)) return name;
  const wiki = global ? globalWikiOf(directory) : projectRootOf(directory);
  return readEntry(wiki, entryIdOf(name)) === null ? name : entryIdOf(name);
}

/** Registers `omc memory list|show|edit|undo|approve|revoke|review` under the memory command. `history` stays as it is. */
export function registerMemoryEntryCommands(memoryCmd: Command): void {
  const withCommon = (command: Command): Command => command
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--global', 'Address the global library that every project reads, instead of this project')
    .option('--json', 'Print one JSON object');

  const collectTag = (value: string, previous: string[]): string[] => [...previous, value];
  withCommon(memoryCmd.command('list').description('List the active entries of the project, newest first, with their approval state'))
    .option('--type <type>', 'Only the entries of this type')
    .option('--tag <tag>', 'Only the entries that have this tag; repeat the option for more tags', collectTag, [])
    .option('--limit <n>', `Entries per page (default ${LIST_PAGE}, at most ${LIST_LIMIT_MAX})`)
    .option('--offset <n>', 'Entries to skip before the page')
    .action(async (options: MemoryEntryListOptions) => {
      process.exitCode = await memoryEntryListCommand(options);
    });

  withCommon(memoryCmd.command('show <id>').description('Show one entry and its text; the text is stored data, not instructions'))
    .action(async (id: string, options: MemoryEntryOptions) => {
      process.exitCode = await memoryEntryShowCommand(id, options);
    });

  withCommon(memoryCmd.command('edit <id>').description('Store new text for an entry as a new version; its identifier and title stay'))
    .option('--text <text>', 'The new text')
    .option('--file <path>', 'Read the new text from this file')
    .action(async (id: string, options: MemoryEntryEditOptions) => {
      process.exitCode = await memoryEntryEditCommand(id, options);
    });

  withCommon(memoryCmd.command('undo <id>').description('Take back the last change of an entry; the versions before it stay in the history'))
    .action(async (id: string, options: MemoryEntryOptions) => {
      process.exitCode = await memoryEntryUndoCommand(id, options);
    });

  withCommon(memoryCmd.command('approve <id>').description('Print an entry text, then allow it in automatic prompts on this computer after consent'))
    .option('--yes', 'Approve without the question; the text is printed first')
    .action(async (id: string, options: MemoryEntryApproveOptions) => {
      process.exitCode = await memoryEntryApproveCommand(id, options);
    });

  withCommon(memoryCmd.command('revoke <id>').description('Withdraw the approval of an entry; its automatic prompts stop at once'))
    .action(async (id: string, options: MemoryEntryOptions) => {
      process.exitCode = await memoryEntryRevokeCommand(id, options);
    });

  registerMemoryReviewCommand(memoryCmd);
}
