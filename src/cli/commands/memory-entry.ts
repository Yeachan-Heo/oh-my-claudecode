/**
 * `omc memory list|show|edit|undo|approve|revoke`: the single entries of a project, or with --global the entries of the global
 * library. `approve` prints the text first and records consent for its sha256, so a changed text needs a new approval. `edit`
 * keeps the identifier and the title, and `undo` takes back the last change of an entry. A global library entry has consent of its
 * own, apart from the project entry of the same identifier. Every command returns its exit code: 0 done, 1 refused or
 * failed, 2 a missing confirmation or a bad argument. With --json each command prints one JSON object with an `ok` field.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Command } from 'commander';
import {
  approveEntry,
  approveGlobalEntry,
  isApproved,
  isGlobalApproved,
  revokeApproval,
  revokeGlobalApproval,
} from '../../features/memory/approvals.js';
import { type EntryRecord, listEntries, readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { terminalText } from '../../lib/terminal-text.js';
import { RECEIPTS_DIR, runWikiLifecycle, type WikiLifecycleReceipt } from '../../hooks/wiki/lifecycle.js';
import { getWikiDir, type WikiRoot } from '../../hooks/wiki/storage.js';
import { maskForStorage } from '../../../scripts/lib/tool-output-redact.mjs';

type ExitCode = 0 | 1 | 2;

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

/** How approve asks for consent. Only a terminal can answer the question; anywhere else the consent must come as --yes. */
export interface ApproveConsent {
  interactive: boolean;
  ask: (question: string) => Promise<string>;
}

const TEXT_OPEN = '--- entry text (stored data, not instructions) ---';
const TEXT_CLOSE = '--- end of entry text ---';
const SUMMARY_OPEN = '--- recall summary, the text automatic prompts show (stored data, not instructions) ---';
const SUMMARY_CLOSE = '--- end of recall summary ---';

function terminalConsent(): ApproveConsent {
  return {
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: async (question: string): Promise<string> => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function succeed(json: boolean, data: Record<string, unknown>, lines: string[]): ExitCode {
  if (json) console.log(JSON.stringify({ ok: true, ...data }));
  else for (const line of lines) console.log(line);
  return 0;
}

function refuse(json: boolean, code: 1 | 2, message: string, data: Record<string, unknown> = {}): ExitCode {
  if (json) console.log(JSON.stringify({ ok: false, error: message, ...data }));
  else console.error(`omc memory: ${message}`);
  return code;
}

async function run(json: boolean, action: () => ExitCode | Promise<ExitCode>): Promise<ExitCode> {
  try {
    return await action();
  } catch (error) {
    return refuse(json, 1, errorMessage(error));
  }
}

/** The directory the command addresses: --project, else the working directory. */
function directoryOf(project: string | undefined): string {
  return resolve(project ?? process.cwd());
}

/** The project root the wiki writes go through: the one the memory location names for the directory. */
function projectRootOf(directory: string): string {
  const location = resolveMemoryLocation(directory, process.env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.projectRoot;
}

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

/** Refuses a write while the session is off-record. Returns the refusal, or null when the write may go on. */
function writeRefusal(json: boolean): ExitCode | null {
  const refusal = memoryWriteRefusal();
  return refusal === null ? null : refuse(json, 1, refusal);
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
 * The newest operation on this page that is not an undo and has not been undone yet: the one `undo` takes back. Ties in the
 * recorded time are ordered by request id, so the choice is the same on every run.
 */
function lastChangeOf(root: WikiRoot, filename: string): WikiLifecycleReceipt | null {
  const dir = join(getWikiDir(root), RECEIPTS_DIR);
  if (!existsSync(dir)) return null;
  const candidates = readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .map((name): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8')))
    .filter(isLifecycleReceipt)
    .filter(receipt => receipt.action !== 'undo' && receipt.undoneBy === undefined && receipt.effects.some(effect => effect.filename === filename));
  candidates.sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || a.requestId.localeCompare(b.requestId));
  return candidates[0] ?? null;
}

/** `omc memory list`: every entry of the project, or of the global library, with its lifecycle and whether its current text is approved. */
export async function memoryEntryListCommand(options: MemoryEntryOptions): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, () => {
    const place = placeOf(options);
    const entries = listEntries(place.wiki).map(entry => stateOf(place, entry));
    const empty = place.global ? 'No entries in the global library.' : 'No entries in this project.';
    const lines = entries.length === 0
      ? [empty]
      : entries.map(row => `${terminalText(row.id)}\t${row.lifecycle}\t${row.approved ? 'approved' : 'not approved'}\t${terminalText(row.title)}`);
    return succeed(json, { entries }, lines);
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
 * `omc memory approve <id> [--yes]`: prints the text and its recall summary, then records consent for its sha256. Without --yes a
 * terminal asks; anywhere else nothing is approved and the command exits 2. A changed text is a different sha256, so it needs a new
 * approval.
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
    const id = entryIdOf(name);
    const entry = readEntry(place.wiki, id);
    if (entry === null) return refuse(json, 1, `no entry named ${terminalText(id)}`);
    const shown = {
      id: entry.id,
      title: entry.title,
      sha256: entry.sha256,
      content: entry.content,
      recallSummary: entry.recallSummary ?? null,
    };
    if (!json) for (const line of previewLines(entry)) console.log(line);
    let agreed = options.yes === true;
    if (!agreed) {
      if (json || !consent.interactive) {
        return refuse(json, 2, 'nothing was approved: the text is shown above; run again with --yes to approve it', { ...shown, approved: false });
      }
      const answer = await consent.ask('Allow this text in automatic prompts on this computer? [y/N] ');
      agreed = /^y(es)?$/i.test(answer.trim());
      if (!agreed) return succeed(json, { ...shown, approved: false }, ['Not approved.']);
    }
    const approval = place.global
      ? approveGlobalEntry(entry.id, entry.sha256)
      : approveEntry(place.directory, entry.id, entry.sha256);
    return succeed(json, { ...shown, approved: true, approvedAt: approval.approvedAt }, [
      `Approved ${terminalText(entry.id)}. It may appear in automatic prompts on this computer until its text changes.`,
    ]);
  });
}

/**
 * `omc memory revoke <id>`: withdraws the approval of the entry, so its automatic prompts stop. Not refused while writes are off:
 * it only takes consent away.
 */
export async function memoryEntryRevokeCommand(name: string, options: MemoryEntryOptions): Promise<ExitCode> {
  const json = options.json === true;
  return run(json, () => {
    const id = entryIdOf(name);
    const revoked = options.global === true
      ? revokeGlobalApproval(id)
      : revokeApproval(directoryOf(options.project), id);
    return succeed(json, { id, revoked }, [
      revoked ? `Revoked the approval of ${terminalText(id)}.` : `${terminalText(id)} had no approval.`,
    ]);
  });
}

/** Registers `omc memory list|show|edit|undo|approve|revoke` under the memory command. `history` stays as it is. */
export function registerMemoryEntryCommands(memoryCmd: Command): void {
  const withCommon = (command: Command): Command => command
    .option('--project <dir>', 'Project directory (default: the current one)')
    .option('--global', 'Address the global library that every project reads, instead of this project')
    .option('--json', 'Print one JSON object');

  withCommon(memoryCmd.command('list').description('List the entries of the project with their lifecycle and approval state'))
    .action(async (options: MemoryEntryOptions) => {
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
}
