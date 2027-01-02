/**
 * `omc memory export|lint|import|sync|sync-status` - the portable memory bundle (features/memory-bundle). Each command returns its exit code.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Command, InvalidArgumentError } from 'commander';
import {
  buildMemoryBundle,
  bundleFromJson,
  bundleToJson,
  importClaudeAutoMemory,
  importCodexMemory,
  importMemoryBundle,
  importProviderMemories,
  importWatchRoots,
  previewCodexMemory,
  isConceptPath,
  lintBundle,
  maskValue,
  memorySyncStatus,
  readBundleDir,
  redact,
  syncMemory,
  syncMemoryGit,
  type UnreadableEntry,
  unreadableEntryNote,
  watchRootsFromEnv,
  writeBundleDir,
} from '../../features/memory-bundle/index.js';
import { consentOf, setConsent, type SyncConsent } from '../../features/memory-bundle/sync.js';
import {
  formatMemoryJsonl,
  type MemoryEntry,
  type MemoryImportPlan,
  parseMemoryJsonl,
  planMemoryImport,
  readMemoryJsonl,
  writeMemoryJsonl,
} from '../../features/memory-bundle/jsonl.js';
import { readAllPages, isPageFilename, pageFileExists, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage, type WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { ensureDirSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { GBRAIN_IMPORT_DEFAULT_LIMIT, importGbrainPages } from '../../features/memory-bundle/gbrain-import.js';
import { normalizeGbrainBin, normalizeGbrainPrefix } from '../../features/memory-publish/gbrain.js';
import { importReverieDb, type ReverieImportReport } from '../../features/memory-bundle/reverie-import.js';
import { exportReverieCopy } from '../../features/memory-bundle/reverie-export.js';
import { createInterface } from 'node:readline/promises';

const LOCK_TIMEOUT_MS = 5_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The project of a command: the root of the working tree that holds the directory, so a command run from a subdirectory finds the same state.
 * A directory outside git is the project itself; it never falls back to the repository of the process cwd.
 */
function projectRootOf(project: string | undefined): string {
  return resolveSessionStateAnchor(resolve(project ?? process.cwd()));
}

/** Reads a bundle given as a directory or as the one-file JSON form. Throws when there is nothing there. An unreadable entry of a folder is reported to `unreadable` when it is given, and left out. */
function readBundleTarget(target: string, unreadable?: (path: string, reason: unknown) => void): Map<string, string> {
  const path = resolve(target);
  const stat = statSync(path);
  return stat.isFile() ? bundleFromJson(readFileSync(path, 'utf8')) : readBundleDir(path, unreadable);
}

/** The bundle id in the root index of a bundle folder, or null when the files hold no bundle id. */
function bundleIdOf(files: Map<string, string>): string | null {
  const line = files.get('index.md')?.split('\n').find((text) => text.startsWith('bundle_id: '));
  if (line === undefined) return null;
  try {
    const id = JSON.parse(line.slice('bundle_id: '.length)) as unknown;
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

/** The wiki pages as memory entries: the id is the filename without `.md`, and each date is the day of the stored time. */
function entryOfPage(page: WikiPage): MemoryEntry {
  const fm = page.frontmatter;
  const day = (time: string | undefined): string | undefined => time?.slice(0, 10);
  return storedFormOf({
    id: page.filename.replace(/\.md$/, ''),
    origin: fm.origin ?? 'imported',
    title: fm.title,
    body: page.content,
    category: fm.category,
    created: day(fm.created),
    updated: day(fm.updated),
    valid_from: day(fm.valid_from),
    valid_until: day(fm.valid_until),
    tags: fm.tags,
    aliases: fm.aliases,
    sources: fm.sources,
    lifecycle: fm.lifecycle,
    superseded_by: fm.superseded_by?.replace(/\.md$/, ''),
    supersedes: fm.supersedes?.map((name) => name.replace(/\.md$/, '')),
    confidence: fm.confidence,
    recall: fm.recall,
    recall_summary: fm.recall_summary,
    evidence: fm.evidence,
    about: fm.about,
  });
}

/** The entry as the wiki stores and reads it back: the page defaults are filled in and empty lists are dropped, so equal content compares equal. */
function storedFormOf(entry: MemoryEntry): MemoryEntry {
  const form: MemoryEntry = { ...entry, category: entry.category ?? 'reference', confidence: entry.confidence ?? 'medium' };
  for (const key of ['tags', 'aliases', 'sources', 'supersedes', 'about'] as const) {
    if (form[key]?.length === 0) delete form[key];
  }
  return form;
}

/** The wiki page of an imported entry. Its dates are kept; a line without one takes the time of the import. */
function pageOfEntry(entry: MemoryEntry, now: string): WikiPage {
  const created = entry.created === undefined ? now : `${entry.created}T00:00:00.000Z`;
  const updated = entry.updated === undefined ? created : `${entry.updated}T00:00:00.000Z`;
  const frontmatter: WikiPageFrontmatter = {
    title: entry.title,
    tags: entry.tags ?? [],
    created,
    updated,
    sources: entry.sources ?? [],
    links: [],
    category: entry.category ?? 'reference',
    confidence: entry.confidence ?? 'medium',
    schemaVersion: WIKI_SCHEMA_VERSION,
    origin: entry.origin,
    aliases: entry.aliases,
    lifecycle: entry.lifecycle,
    superseded_by: entry.superseded_by === undefined ? undefined : `${entry.superseded_by}.md`,
    supersedes: entry.supersedes?.map((id) => `${id}.md`),
    valid_from: entry.valid_from,
    valid_until: entry.valid_until,
    evidence: entry.evidence,
    about: entry.about,
  };
  return { filename: `${entry.id}.md`, frontmatter, content: entry.body };
}

/**
 * `omc memory export --jsonl <file>`: writes the current wiki pages as JSON Lines, one entry per line. A page that cannot be written as an
 * entry is left out with its reason. An existing file is replaced only when it holds memory entries or nothing.
 */
function exportJsonl(file: string, projectRoot: string): number {
  const path = resolve(file);
  ensureDirSync(dirname(path));
  return withFileLockSync(lockPathFor(path), () => {
    if (readMemoryJsonl(path).bad.length > 0) throw new Error(`${file} holds lines that are not memory entries; give a new file`);
    const entries: MemoryEntry[] = [];
    for (const page of readAllPages(projectRoot)) {
      // The text leaves the project as the bundle export leaves it: private blocks and known credential shapes are masked.
      const entry = maskValue(entryOfPage(page)) as MemoryEntry;
      try {
        formatMemoryJsonl([entry]);
        entries.push(entry);
      } catch (error) {
        console.error(`skipped: ${page.filename}: ${errorMessage(error)}`);
      }
    }
    writeMemoryJsonl(path, entries);
    console.log(`exported ${entries.length} entries to ${file}`);
    return 0;
  }, { timeoutMs: LOCK_TIMEOUT_MS });
}

export interface MemoryExportOptions {
  project?: string;
  out?: string;
  jsonFile?: string;
  /** Write the current pages as JSON Lines to this file instead of a bundle. */
  jsonl?: string;
  /** Keep the earlier versions of the pages in the bundle (with --out or --json-file). */
  history?: boolean;
  /** The export target. Only `reverie` is known: a copy of the reverie database with the library's changes. */
  to?: string;
  /** reverie: the reverie database to copy (read only). */
  file?: string;
  /** reverie: only pages changed on or after this date or time; a date alone is UTC. */
  since?: string;
}

const SINCE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SINCE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * `--since`: a date (UTC) or a time with an offset (RFC 3339). A time without an offset is refused, so it is not read as local time. A time in
 * the future is refused.
 */
function parseSince(text: string | undefined): Date | null {
  if (text === undefined) return null;
  if (!SINCE_DATE.test(text) && !SINCE_TIME.test(text)) {
    throw new Error(`--since takes a date (YYYY-MM-DD) or a time with an offset (RFC 3339): ${text}`);
  }
  const time = Date.parse(text);
  if (!Number.isFinite(time)) throw new Error(`--since is not a date: ${text}`);
  if (time > Date.now()) throw new Error(`--since is in the future: ${text}`);
  return new Date(time);
}

/** `omc memory export --to reverie --file <db> --out <copy> [--since <date>]`: writes a copy of the reverie database with the library's changes. */
function reverieExportCommand(options: MemoryExportOptions): number {
  if (options.to !== 'reverie') throw new Error(`--to ${options.to ?? ''} is not a target; the only target is reverie`);
  if (options.file === undefined) throw new Error('give the reverie database to copy with --file <db>');
  if (options.out === undefined) throw new Error('give the copy to write with --out <copy>');
  if (options.jsonl !== undefined || options.jsonFile !== undefined || options.history === true) {
    throw new Error('--to reverie does not combine with --jsonl, --json-file or --history');
  }
  const report = exportReverieCopy({
    projectRoot: projectRootOf(options.project),
    dbPath: resolve(options.file),
    outPath: resolve(options.out),
    since: parseSince(options.since),
  });
  for (const item of report.skipped) console.error(`skipped: ${item}`);
  for (const id of report.unresolved) console.error(`unresolved replacement: ${id}`);
  console.log(`exported reverie copy ${report.outPath} (schema ${report.schemaVersion}): ${report.created} created, ${report.updated} updated, ${report.unchanged} unchanged, ${report.withdrawn} withdrawn, ${report.removed} removed`);
  console.log(`${report.vectorsMarked} vectors cleared: recompute them with reverie reindex on the copy`);
  console.log(`original unchanged: sha256 ${report.sourceSha256}`);
  return 0;
}

/** `omc memory export --out <dir>`, `--json-file <file>`, `--jsonl <file>` or `--to reverie --file <db> --out <copy>`: writes the memory set with a new bundle id, as JSON Lines, or a reverie copy. */
export async function memoryExportCommand(options: MemoryExportOptions): Promise<number> {
  try {
    if (options.to === undefined && (options.file !== undefined || options.since !== undefined)) {
      throw new Error('--file and --since go with --to reverie');
    }
    if (options.to !== undefined) return reverieExportCommand(options);
    if (options.jsonl !== undefined) {
      if (options.out !== undefined || options.jsonFile !== undefined) throw new Error('give --jsonl alone, or --out <dir> or --json-file <file>');
      if (options.history === true) throw new Error('--history applies to --out and --json-file, not to --jsonl');
      return exportJsonl(options.jsonl, projectRootOf(options.project));
    }
    if (options.out === undefined && options.jsonFile === undefined) throw new Error('give --out <dir>, --json-file <file> or --jsonl <file>');
    // An export keeps the bundle id of the folder or JSON file it writes over, so the journal of the imports of its earlier export applies.
    const out = options.out === undefined ? undefined : resolve(options.out);
    const target = out ?? (options.jsonFile === undefined ? undefined : resolve(options.jsonFile));
    const skipped: string[] = [];
    const unreadable: UnreadableEntry[] = [];
    // An unreadable entry of the folder is skipped with a warning; the bundle id still comes from the root index when that is readable.
    const existing = target !== undefined && existsSync(target)
      ? readBundleTarget(target, (path, reason) => { unreadable.push({ path, reason }); })
      : new Map<string, string>();
    const priorId = bundleIdOf(existing);
    if ((existing.size > 0 || unreadable.length > 0) && priorId === null) {
      for (const entry of unreadable) console.error(`skipped: ${unreadableEntryNote(entry)}`);
      throw new Error(`${target} holds files that are not a memory bundle; give an empty folder or a new file`);
    }
    const bundleId = priorId ?? randomUUID();
    // The bundle the export writes over is passed, so skills under a skill folder left out now stay in it, as the sync push keeps them.
    const files = await buildMemoryBundle({
      projectRoot: projectRootOf(options.project),
      bundleId,
      skipped,
      previous: existing,
      includeHistory: options.history === true,
    });
    skipped.push(...unreadable.map((entry) => unreadableEntryNote(entry, files)));
    for (const item of skipped) console.error(`skipped: ${item}`);
    if (options.jsonFile !== undefined) {
      writeFileSync(resolve(options.jsonFile), bundleToJson(files), { mode: 0o600 });
    } else {
      writeBundleDir(out as string, files);
    }
    const concepts = [...files.keys()].filter(isConceptPath).length;
    console.log(`exported ${concepts} concepts (bundle ${bundleId})`);
    return 0;
  } catch (error) {
    console.error(`memory export failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface MemoryLintOptions {
  strict?: boolean;
  json?: boolean;
}

/** `omc memory lint <dir|file>`: exit 0 clean, 1 warnings, 2 critical issues (or any issue with --strict). */
export async function memoryLintCommand(target: string, options: MemoryLintOptions = {}): Promise<number> {
  try {
    const result = lintBundle(readBundleTarget(target), { strict: options.strict === true });
    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const issue of result.issues) console.log(`${issue.severity} ${issue.code} ${issue.path}: ${issue.message}`);
      console.log(result.code === 0 ? 'lint clean' : `lint exit ${result.code}: ${result.issues.length} issue(s)`);
    }
    return result.code;
  } catch (error) {
    console.error(`memory lint failed: ${errorMessage(error)}`);
    return 2;
  }
}

export interface MemoryImportOptions {
  project?: string;
  dryRun?: boolean;
  prune?: boolean;
  /** Takes the claims this device deleted that the bundle carries, instead of leaving them out. */
  acceptReturned?: boolean;
}

export interface MemoryImportFromOptions {
  project?: string;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
  /** claude-auto: a source directory under the projects directory or the autoMemoryDirectory. */
  source?: string;
  /** claude-auto: every project's auto memory. */
  all?: boolean;
  /** mem0, supermemory: the label of the account the records come from. */
  sourceAccount?: string;
  /** mem0: the user id. */
  user?: string;
  /** supermemory: the namespace. */
  namespace?: string;
  /** supermemory: import documents instead of memories. */
  documents?: boolean;
  /** mem0, supermemory: stop after this many records. */
  maxRecords?: number;
  /** mem0, supermemory: the deadline of one request in milliseconds. */
  timeoutMs?: number;
  /** mem0, supermemory: the provider origin; tests point it at a local server. */
  baseUrl?: string;
  /** codex: the folder with MEMORY.md, memory_summary.md and rollout_summaries/. */
  dir?: string;
  /** codex: print the sections and the token estimate; write nothing. */
  preview?: boolean;
  /** codex: the section numbers to import, as "1,3". */
  sections?: string;
  /** codex: condense the sections with a model call per pack of 8. */
  condense?: boolean;
  /** codex: the call limit of a condensing job (default 32). */
  maxCalls?: number;
  /** codex: resume the condensing job; the packs already done are not called again. */
  retry?: boolean;
  /** codex: cancel the condensing job; a later run needs --retry. */
  cancel?: boolean;
  /** gbrain, jsonl, reverie, and claude-auto with --global: write the new pages or entries; without it only the preview runs. */
  apply?: boolean;
  /** jsonl: the JSON Lines file to import. reverie: the reverie database to read (read only). */
  file?: string;
  /** reverie: import into the global library (required). claude-auto: import into the global library, with a preview unless apply is given. */
  global?: boolean;
  /** reverie: compare the library with the database after the run. */
  verify?: boolean;
  /** reverie: entries with this tag are left out; repeatable. */
  excludeTag?: string[];
  /** reverie: the new pages get the owner's origin. Asks one question first; needs --apply. */
  asOwner?: boolean;
  /** reverie: approves the pages this run writes, as the preview shows them. Asks one question first; needs --apply. */
  approve?: boolean;
  /** reverie: answers the questions of --as-owner and --approve. Without it the terminal is asked. */
  confirm?: (question: string) => Promise<boolean>;
  /** gbrain: pages taken in this run (default 50). */
  limit?: number;
  /** gbrain: only pages of this type. */
  type?: string;
  /** gbrain: only pages whose slug starts with this. */
  slugPrefix?: string;
}

interface JsonlImportOutcome {
  plan: MemoryImportPlan;
  /** Entries written as new wiki pages. */
  written: number;
  /** Entries that were planned to be written but were refused, with the reason. */
  refused: string[];
}

/** The reason a new entry cannot become a wiki page, or null when it can. */
function refusalOfNewPage(projectRoot: string, entry: MemoryEntry): string | null {
  const filename = `${entry.id}.md`;
  if (!isPageFilename(filename)) return 'the name is reserved in the wiki';
  if (pageFileExists(projectRoot, filename)) return 'a page file of this name exists but cannot be read';
  return null;
}

/** A line without a date takes the dates of the stored entry of its id, so a repeat import of it is the same entry and not a conflict. */
function withStoredDates(incoming: MemoryEntry[], stored: MemoryEntry[]): MemoryEntry[] {
  const known = new Map(stored.map((item): [string, MemoryEntry] => [item.id, item]));
  return incoming.map((entry) => {
    const current = known.get(entry.id);
    if (current === undefined) return entry;
    return { ...entry, created: entry.created ?? current.created, updated: entry.updated ?? current.updated };
  });
}

/** Plans the entries against the wiki pages as they are now. */
function planAgainstWiki(projectRoot: string, incoming: MemoryEntry[]): MemoryImportPlan {
  const stored = readAllPages(projectRoot).map(entryOfPage);
  return planMemoryImport(withStoredDates(incoming, stored), stored);
}

/** Plans the entries against the wiki and writes the new ones. Call it under the wiki lock. */
function applyJsonlPlan(projectRoot: string, incoming: MemoryEntry[]): JsonlImportOutcome {
  const plan = planAgainstWiki(projectRoot, incoming);
  const refused = plan.refused.map((item) => `${item.id}: ${item.reason}`);
  const now = new Date().toISOString();
  let written = 0;
  for (const entry of plan.added) {
    const reason = refusalOfNewPage(projectRoot, entry);
    if (reason !== null) {
      refused.push(`${entry.id}: ${reason}`);
      continue;
    }
    try {
      assertNotBlacklisted(projectRoot, [entry.title, entry.body]);
      writePageUnsafe(projectRoot, pageOfEntry(entry, now));
      written++;
    } catch (error) {
      refused.push(`${entry.id}: ${errorMessage(error)}`);
    }
  }
  if (written > 0) updateIndexUnsafe(projectRoot);
  return { plan, written, refused };
}

/**
 * `omc memory import --from jsonl <file>`: plans the entries of a JSON Lines file against the wiki. Without --apply nothing is written. With
 * --apply each new entry becomes a wiki page with origin `imported`, its dates kept and no recall approval. A line that cannot be read is
 * reported with its number and reason; the other lines still load.
 */
function importJsonl(file: string, projectRoot: string, apply: boolean): number {
  const read = parseMemoryJsonl(readFileSync(resolve(file)));
  for (const line of read.bad) console.error(`line ${line.line}: ${line.reason}`);
  const incoming = read.entries.map(storedFormOf);
  const outcome: JsonlImportOutcome = apply
    ? withWikiLock(projectRoot, () => applyJsonlPlan(projectRoot, incoming))
    : { plan: planAgainstWiki(projectRoot, incoming), written: 0, refused: [] };
  const { plan, refused } = outcome;
  for (const conflict of plan.conflicts) console.log(`conflict ${conflict.id}: differs in ${conflict.fields.join(', ')}; not written`);
  for (const item of refused) console.error(`refused ${item}`);
  const summary = `unchanged ${plan.same.length}, conflicts ${plan.conflicts.length}, refused ${refused.length}`;
  console.log(apply ? `written ${outcome.written}, ${summary}` : `would write ${plan.added.length}, ${summary}; nothing written`);
  return read.bad.length > 0 || refused.length > 0 ? 1 : 0;
}

/**
 * Prints the reverie import report. Returns 1 when an entry was refused, a row or replacement was dropped, a write failed, the index or
 * vectors could not be refreshed, or --verify found differences. Each dropped row is a difference for --verify.
 * Held pages and links are listed or counted and do not change the exit code; the entries that are already in order are not listed.
 */
function printReverieReport(report: ReverieImportReport, asking = false): number {
  const counts = new Map<string, number>();
  // Held entries are counted and listed only from report.held.
  for (const item of report.items) if (item.action !== 'held') counts.set(item.action, (counts.get(item.action) ?? 0) + 1);
  for (const item of report.items) {
    if (item.action !== 'unchanged' && item.action !== 'held') console.log(`${item.action} ${item.id}: ${item.reason}`);
  }
  for (const entry of report.dropped) console.error(`dropped ${entry.table} ${entry.id ?? '-'}: ${entry.reason}`);
  for (const entry of report.failures) console.error(`failed ${entry.action} ${entry.id}: ${entry.reason}`);
  for (const entry of report.held) console.log(`held ${entry.id}: ${entry.reason}`);
  const summary = [...counts].map(([action, count]) => `${action} ${count}`).join(', ') || 'no entries';
  console.log(`${report.applied ? 'applied' : 'preview'}: ${summary}; written ${report.written}, journal only ${report.journalOnly}, left out by the mapping ${report.omitted}, dropped ${report.dropped.length}, held ${report.held.length}, failed ${report.failures.length}`);
  console.log(`replacements: ${report.replacements.applied} applied, ${report.replacements.alreadyDone} already done, ${report.replacements.ready} ready`);
  for (const blocked of report.replacements.blocked) console.log(`replacement blocked ${blocked.from}: ${blocked.reason}`);
  const links = report.links;
  const notLinked = Object.values(links.notLinked).reduce((sum, count) => sum + count, 0);
  console.log(`links: ${links.source} in the database, linked ${links.linked} (created ${links.created}, removed ${links.removed}), not linked ${notLinked}: missing end ${links.notLinked.missingEnd}, self link ${links.notLinked.selfLink}, kind not a relation ${links.notLinked.unknownKind}, end not in sync ${links.notLinked.notSynced}, duplicate ${links.notLinked.duplicate}, write failed ${links.notLinked.failed}`);
  if (asking) for (const sum of report.sums) console.log(`sum ${sum.filename} ${sum.sha256}${sum.held === true ? ' (not approved)' : ''}`);
  if (report.approved > 0) console.log(`approved ${report.approved} pages, as shown`);
  if (report.approvalsKept > 0) console.log(`kept the approval of ${report.approvalsKept} pages whose links or state changed`);
  if (report.secretIds.length > 0) console.log(`entries with a secret (values not shown): ${report.secretIds.join(', ')}`);
  for (const warning of report.warnings) console.error(`warning: ${warning}`);
  if (report.historyRequired && !report.applied) console.log('--apply needs OMC_WIKI_HISTORY=1 for this import: updates, restores, replacements and withdrawals are written only with it');
  if (!report.applied && !asking) console.log('nothing written; add --apply to write');
  if (report.indexError !== null) console.error(`index and vectors were not refreshed: ${report.indexError}; the import is kept`);
  let failed = report.indexError !== null || report.dropped.length > 0 || report.failures.length > 0
    || report.items.some((item) => item.action === 'refused');
  if (report.verifyDiffs !== null) {
    for (const diff of report.verifyDiffs) console.error(`verify: ${diff}`);
    const differences = report.verifyDiffs.length + report.dropped.length;
    console.log(differences === 0 ? 'verify: no differences' : `verify: ${differences} differences`);
    if (differences > 0) failed = true;
  }
  return failed ? 1 : 0;
}

/** Asks a yes-or-no question on the terminal. Without a terminal nothing can be confirmed: it throws before anything is written. */
async function askTerminal(question: string): Promise<boolean> {
  if (process.stdin.isTTY !== true) throw new Error('--as-owner and --approve ask a question first: run them in a terminal');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/**
 * `--as-owner` and `--approve` with `--apply`. The preview runs first, with the same origin, and prints the sums the write would use. Each
 * flag then asks one question when it has pages to act on (`--approve`: the pages that are not held), and a refused question writes nothing. The write gives the owner's origin only to the new pages the preview
 * listed, and approves only the pages whose text is the sum the preview showed.
 */
async function reverieWithConsent(projectRoot: string, dbPath: string, options: MemoryImportFromOptions): Promise<number> {
  const ask = options.confirm ?? askTerminal;
  const common = { projectRoot, dbPath, excludeTags: options.excludeTag, env: options.env, asOwner: options.asOwner === true };
  const preview = await importReverieDb({ ...common, apply: false, verify: false });
  const creates = preview.items.filter((item) => item.action === 'create').length;
  printReverieReport(preview, true);
  if (options.asOwner === true && creates > 0
    && !(await ask(`Give the ${creates} new pages the origin owner instead of imported? [y/N] `))) {
    console.log('not applied: nothing written');
    return 1;
  }
  const approvable = preview.sums.filter((sum) => sum.held !== true).length;
  if (options.approve === true && approvable > 0
    && !(await ask(`Approve the ${approvable} pages shown above as they are shown (not the ones marked "(not approved)")? [y/N] `))) {
    console.log('not applied: nothing written');
    return 1;
  }
  return printReverieReport(await importReverieDb({
    ...common,
    apply: true,
    verify: options.verify === true,
    approve: options.approve === true,
    shown: preview.sums,
  }));
}

function parseSectionList(value: string | undefined): number[] | undefined {
  if (value === undefined) return undefined;
  const numbers = value.split(',').map((item) => Number(item.trim()));
  if (numbers.some((number) => !Number.isSafeInteger(number) || number < 1)) throw new Error('--sections takes numbers of 1 or more, e.g. 1,3');
  return numbers;
}

/**
 * The reason an import command is refused before anything is read or written, or null when its flags fit. `--verify`, `--exclude-tag`,
 * `--as-owner` and `--approve` belong to `--from reverie` alone; `--global` also belongs to `--from claude-auto`. A reverie import names its
 * database once: by the target or by `--file`, not both.
 */
function importFlagProblem(target: string | undefined, file: string | undefined, options: MemoryImportFromOptions & { from?: string }): string | null {
  if (options.from !== 'reverie') {
    const globalForClaude = options.from === 'claude-auto';
    const given = [
      ...(options.global === true && !globalForClaude ? ['--global'] : []),
      ...(options.verify === true ? ['--verify'] : []),
      ...(options.excludeTag !== undefined && options.excludeTag.length > 0 ? ['--exclude-tag'] : []),
      ...(options.asOwner === true ? ['--as-owner'] : []),
      ...(options.approve === true ? ['--approve'] : []),
    ];
    if (given.length === 0) return null;
    const note = given.includes('--global') ? '; --global also works with --from claude-auto' : '';
    return `${given.join(', ')} ${given.length === 1 ? 'works' : 'work'} only with --from reverie${note}`;
  }
  if (target !== undefined && file !== undefined && resolve(target) !== resolve(file)) {
    return `two different databases given: ${target} and --file ${file}; give one`;
  }
  return null;
}

/**
 * `omc memory import --from claude-auto|watch`: imports host memory files as wiki pages. Sources are read only; a repeat import stores
 * nothing new.
 */
export async function memoryImportFromCommand(from: string, options: MemoryImportFromOptions = {}): Promise<number> {
  try {
    const projectRoot = projectRootOf(options.project);
    const dryRun = options.dryRun === true;
    if (from === 'jsonl') {
      if (options.file === undefined) throw new Error('give the JSON Lines file to import: import --from jsonl <file>');
      // Refused rather than guessed, as for gbrain: a dry run must not write what it was asked to only report.
      if (options.apply === true && options.dryRun === true) throw new Error('--apply and --dry-run cannot be given together');
      return importJsonl(options.file, projectRoot, options.apply === true);
    }
    if (from === 'claude-auto') {
      if (options.apply === true && dryRun) throw new Error('--apply and --dry-run cannot be given together');
      // The library is written only by --apply, so a --global run shows its preview first, as the reverie import does.
      const preview = dryRun || (options.global === true && options.apply !== true);
      const counts = importClaudeAutoMemory({ projectRoot, source: options.source, all: options.all === true, global: options.global === true, dryRun: preview });
      const stale = counts.pending.filter((note) => note.stale).length;
      const staleNote = stale > 0 ? ` (${stale} changed since the import)` : '';
      const ignored = `${counts.ignoredIndex ? ', MEMORY.md ignored' : ''}${counts.refusedSources.length > 0 ? `, ${counts.refusedSources.length} source(s) refused` : ''}`;
      for (const dir of counts.refusedSources) console.error(`refused (outside the projects directory): ${dir}`);
      if (preview) {
        for (const note of counts.pending) console.log(`${note.stale ? 'stale (changed since the import)' : 'new'}: ${note.path}`);
        console.log(`${counts.seen} files seen, ${counts.wouldWrite} would be stored${staleNote}, ${counts.skipped} skipped (empty)${ignored}`);
        if (options.global === true) console.log('nothing written; add --apply to write');
      } else {
        console.log(`${counts.seen} files seen, ${counts.written} new${staleNote}, ${counts.unchanged} already imported, ${counts.skipped} skipped (empty)${ignored}`);
      }
      return 0;
    }
    if (from === 'watch') {
      const roots = watchRootsFromEnv(options.env ?? process.env);
      if (roots.length === 0) throw new Error('OMC_MEMORY_WATCH_ROOTS names no absolute directory');
      const counts = importWatchRoots({ projectRoot, roots, dryRun });
      if (dryRun) {
        console.log(`${counts.seen} files seen, ${counts.wouldWrite} would be stored, ${counts.skippedRules} skipped (hidden, links, oversized)`);
      } else {
        console.log(`${counts.seen} files seen, ${counts.written} new, ${counts.unchanged} already imported, ${counts.skippedRules} skipped (hidden, links, oversized)`);
      }
      return 0;
    }
    if (from === 'mem0' || from === 'supermemory') {
      const env = options.env ?? process.env;
      const report = await importProviderMemories({
        projectRoot,
        provider: from,
        sourceAccount: options.sourceAccount ?? '',
        scope: from === 'mem0' ? (options.user ?? '') : (options.namespace ?? ''),
        documents: options.documents === true,
        apiKey: (from === 'mem0' ? env.MEM0_API_KEY : env.SUPERMEMORY_API_KEY) ?? '',
        maxRecords: options.maxRecords,
        timeoutMs: options.timeoutMs,
        baseUrl: options.baseUrl,
        dryRun,
      });
      if (dryRun) {
        console.log(`fetched ${report.fetched}, skipped ${report.skipped}, would write ${report.wouldWrite}, unchanged ${report.unchanged}`);
      } else {
        console.log(`fetched ${report.fetched}, skipped ${report.skipped}, written ${report.written}, unchanged ${report.unchanged}`);
      }
      return 0;
    }
    if (from === 'codex') {
      if (options.dir === undefined) throw new Error('--dir is required for codex');
      if (options.preview === true) {
        const preview = previewCodexMemory(options.dir);
        for (const section of preview.sections) {
          console.log(`${section.number}\t${section.source}\t${section.title}\t${section.text.length} chars\t~${section.tokens} tokens`);
        }
        console.log(`${preview.sections.length} sections, ~${preview.tokens} tokens; nothing written`);
        return 0;
      }
      const report = await importCodexMemory({
        projectRoot,
        dir: options.dir,
        sections: parseSectionList(options.sections),
        condense: options.condense === true,
        maxCalls: options.maxCalls,
        retry: options.retry === true,
        cancel: options.cancel === true,
        dryRun,
        env: options.env ?? process.env,
      });
      if (report.mode === 'cancelled') {
        console.log(`job ${report.jobId} cancelled`);
        return 0;
      }
      if (dryRun) {
        console.log(report.mode === 'verbatim'
          ? `would write ${report.wouldWrite ?? 0}, unchanged ${report.unchanged}`
          : `would call ${report.wouldCall ?? 0} packs, unchanged ${report.unchanged}; nothing written`);
        return 0;
      }
      if (report.mode === 'verbatim') {
        console.log(`${report.written} written, ${report.unchanged} unchanged`);
        return 0;
      }
      console.log(`condensed: ${report.written} written, ${report.unchanged} packs done before, ${report.calls} calls`);
      if (report.stopped !== undefined) {
        console.log(`stopped: ${report.stopped}`);
        return 1;
      }
      return 0;
    }
    if (from === 'gbrain') {
      const env = options.env ?? process.env;
      const bin = normalizeGbrainBin(env.OMC_GBRAIN_BIN ?? 'gbrain');
      const ownPrefix = normalizeGbrainPrefix(env.OMC_GBRAIN_SLUG_PREFIX ?? 'omc');
      if (bin === null || ownPrefix === null) throw new Error('OMC_GBRAIN_BIN or OMC_GBRAIN_SLUG_PREFIX is not valid');
      // Refused rather than guessed: an --apply with --dry-run must not write the pages the dry run was asked to only report.
      if (options.apply === true && options.dryRun === true) throw new Error('--apply and --dry-run cannot be given together');
      if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
        throw new Error('--limit must be a whole number of at least 1');
      }
      const report = await importGbrainPages({
        projectRoot,
        bin,
        ownPrefix,
        apply: options.apply === true,
        limit: options.all === true ? undefined : (options.limit ?? GBRAIN_IMPORT_DEFAULT_LIMIT),
        type: options.type,
        slugPrefix: options.slugPrefix,
      });
      console.log(`listed ${report.listed}: ${report.fresh} new, ${report.known} already imported, ${report.own} own export skipped`);
      if (!options.apply) {
        console.log('preview only: nothing written; add --apply to take in up to the limit');
        return 0;
      }
      console.log(`wrote ${report.wikiPagesWritten} wiki pages, ${report.skippedEmpty} empty skipped, ${report.failed} could not be read, ${report.titleTaken} skipped: title held by another page`);
      return 0;
    }
    if (from === 'reverie') {
      if (options.file === undefined) throw new Error('give the reverie database to read with --file <db>');
      if (options.global !== true) throw new Error('a reverie import writes to the global library: add --global');
      if (options.apply === true && options.dryRun === true) throw new Error('--apply and --dry-run cannot be given together');
      if ((options.asOwner === true || options.approve === true) && options.apply !== true) {
        throw new Error('--as-owner and --approve write only with --apply');
      }
      if (options.asOwner === true || options.approve === true) return await reverieWithConsent(projectRoot, options.file, options);
      return printReverieReport(await importReverieDb({
        projectRoot,
        dbPath: options.file,
        apply: options.apply === true,
        verify: options.verify === true,
        excludeTags: options.excludeTag,
        env: options.env,
      }));
    }
    throw new Error(`unknown source: ${from}`);
  } catch (error) {
    console.error(`memory import failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** `omc memory import <dir|file>`: lints first, then writes the elements that differ; --dry-run only plans, --prune removes stale ones. --accept-returned takes the claims this device deleted. */
export async function memoryImportCommand(target: string, options: MemoryImportOptions = {}): Promise<number> {
  try {
    const report = await importMemoryBundle({
      projectRoot: projectRootOf(options.project),
      files: readBundleTarget(target),
      dryRun: options.dryRun === true,
      prune: options.prune === true,
      acceptReturned: options.acceptReturned === true,
    });
    if (report.refused !== undefined) {
      console.error(`memory import refused: ${report.refused}`);
      return report.code;
    }
    for (const issue of report.lint.issues) console.log(`warning ${issue.code} ${issue.path}: ${issue.message}`);
    for (const warning of report.warnings) console.error(`warning: ${warning}`);
    if (options.dryRun === true) {
      console.log(`would write ${report.wouldWrite}, unchanged ${report.unchanged}`);
    } else {
      console.log(`written ${report.written}, unchanged ${report.unchanged}`);
    }
    if (report.removed !== null) console.log(`removed ${report.removed}`);
    if (report.pruneRefused !== undefined) console.error(`prune refused: ${report.pruneRefused}`);
    return report.code;
  } catch (error) {
    console.error(`memory import failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface MemorySyncOptions {
  project?: string;
  /** The shared folder: exactly one of `dir` and `git` is given. */
  dir?: string;
  /** A git remote name of the project, or an address. */
  git?: string;
  push?: boolean;
  pull?: boolean;
  yes?: boolean;
  /** The version history of the wiki pages: true keeps the consent to share it for this project, false withdraws it. */
  history?: boolean;
  /** The global library: true keeps the consent to share it for this project, false withdraws it. */
  global?: boolean;
  /** The wiki claims: true keeps the consent to share them for this project, false withdraws it. */
  claims?: boolean;
  /** Takes the entries this device deleted that a folder carries again, instead of holding them. */
  acceptReturned?: boolean;
  allowProjectRemote?: boolean;
  allowNonPrivate?: boolean;
}

/**
 * The consent flags of a sync are kept for the project, then the sync runs with the consents kept. Says what is shared now.
 */
function rememberConsent(projectRoot: string, options: MemorySyncOptions): SyncConsent {
  const change: Partial<SyncConsent> = {};
  if (options.history !== undefined) change.history = options.history;
  if (options.global !== undefined) change.global = options.global;
  if (options.claims !== undefined) change.claims = options.claims;
  if (Object.keys(change).length === 0) return consentOf(projectRoot);
  const consent = setConsent(projectRoot, change);
  console.log(`consent kept for this project: history ${consent.history ? 'on' : 'off'}, global library ${consent.global ? 'on' : 'off'}, claims ${consent.claims ? 'on' : 'off'}`);
  return consent;
}

/** The value of an on|off flag, as a boolean. */
function parseOnOff(value: string): boolean {
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new InvalidArgumentError(`must be on or off, got "${value}"`);
}

const SYNC_USAGE = 'memory sync: give exactly one of --dir <folder> or --git <remote>';

/**
 * `omc memory sync --dir <folder> [--push|--pull]` or `omc memory sync --git <remote> [--yes]`. Without a flag both directions run for --dir.
 * Exit 1 for a usage error, 2 when a bundle was rejected, 3 when approval is needed: for --git, or for --dir when a deleted entry came back
 * and waits for --accept-returned.
 */
export async function memorySyncCommand(options: MemorySyncOptions): Promise<number> {
  if (options.git !== undefined) {
    if (options.dir !== undefined) {
      console.error(SYNC_USAGE);
      return 1;
    }
    return memorySyncGitCommand({ ...options, git: options.git });
  }
  if (options.dir === undefined) {
    console.error(SYNC_USAGE);
    return 1;
  }
  try {
    const projectRoot = projectRootOf(options.project);
    rememberConsent(projectRoot, options);
    const both = options.push !== true && options.pull !== true;
    const report = await syncMemory({
      projectRoot,
      dir: options.dir,
      push: both || options.push === true,
      pull: both || options.pull === true,
      acceptReturned: options.acceptReturned === true,
    });
    for (const pulled of report.pulled) {
      console.log(`pulled ${pulled.device}: ${pulled.written} written, ${pulled.unchanged} unchanged, ${pulled.conflicts} conflicts`);
    }
    for (const warning of report.warnings) console.error(`warning: ${warning}`);
    for (const rejected of report.rejected) console.error(`rejected ${rejected.device}: ${rejected.reason}`);
    for (const item of report.returned) {
      console.error(`returned ${item.key} from ${item.device}: deleted on this device, not imported; run the same command with --accept-returned to take it`);
    }
    for (const item of report.restored) console.log(`restored ${item.key} from ${item.device}`);
    if (report.pushed > 0) console.log(`pushed ${report.pushed} files`);
    console.log(`changed ${report.changed}`);
    return report.code === 0 && report.returned.length > 0 ? 3 : report.code;
  } catch (error) {
    console.error(`memory sync failed: ${errorMessage(error)}`);
    return 1;
  }
}

/**
 * `omc memory sync --git <remote>`: the memory sync through a git remote. Held devices, skills and directives are listed with the command
 * that approves them. The address is printed without its credentials.
 */
async function memorySyncGitCommand(options: MemorySyncOptions & { git: string }): Promise<number> {
  if (options.push === true || options.pull === true) {
    console.error('memory sync: --push and --pull work only with --dir');
    return 1;
  }
  const address = redact(options.git);
  try {
    const projectRoot = projectRootOf(options.project);
    rememberConsent(projectRoot, options);
    const report = await syncMemoryGit({
      projectRoot,
      remote: options.git,
      yes: options.yes === true,
      acceptReturned: options.acceptReturned === true,
      allowProjectRemote: options.allowProjectRemote === true,
      allowNonPrivate: options.allowNonPrivate === true,
    });
    const print = report.code === 0 ? console.log : console.error;
    print(`remote ${address}`);
    for (const message of report.messages) print(message);
    for (const line of report.held) print(`held: ${line}`);
    if (report.held.length > 0 || report.files.length > 0) print(`to approve, run the same command with --yes`);
    for (const line of report.approved) console.log(`approved: ${line}`);
    for (const entry of report.rejected) console.error(`rejected ${entry.device}: ${entry.reason}`);
    if (report.pushed) console.log('pushed');
    return report.code;
  } catch (error) {
    console.error(redact(`memory sync failed: ${errorMessage(error)}`));
    return 1;
  }
}

export interface MemorySyncStatusOptions {
  project?: string;
  json?: boolean;
}

/** `omc memory sync-status [--json]`: the state of the git sync, read locally. It makes no network exchange and works before the first sync. */
export function memorySyncStatusCommand(options: MemorySyncStatusOptions): number {
  try {
    const status = memorySyncStatus(projectRootOf(options.project));
    if (options.json === true) {
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }
    console.log(`sync repository: ${status.initialised ? status.repo : 'none yet'}`);
    console.log(`last exchange: ${status.lastExchange ?? 'none'}`);
    console.log(`devices: ${status.devices.join(', ') || 'none'}`);
    console.log(`approved devices: ${status.approvedDevices.join(', ') || 'none'}`);
    for (const line of status.held) console.log(`held: ${line}`);
    console.log(`conflicts: ${status.conflicts}`);
    console.log(`unsent changes: ${status.unsentChanges ? 'yes' : 'no'}`);
    return 0;
  } catch (error) {
    console.error(`memory sync-status failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** Registers `omc memory export|lint|import` under the memory command. */
export function registerMemoryBundleCommands(memoryCmd: Command): void {
  memoryCmd
    .command('export')
    .description('Write the memory set as a portable bundle (a directory, or one JSON file with --json-file), the current pages as JSON Lines with --jsonl, or a copy of the reverie database with --to reverie')
    .option('--out <dir>', 'Bundle directory to write; with --to reverie, the copy of the reverie database to write')
    .option('--to <target>', 'Export target: reverie writes a copy of the reverie database that carries the library changes')
    .option('--file <db>', 'reverie: the reverie database to copy (read only)')
    .option('--since <date>', 'reverie: only pages changed on or after this date (UTC) or time with an offset')
    .option('--json-file <file>', 'Write the bundle as one JSON file instead')
    .option('--jsonl <file>', 'Write the current pages as JSON Lines, one entry per line (not with --history)')
    .option('--history', 'Keep the earlier versions of the pages (with --out or --json-file)')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: MemoryExportOptions) => {
      process.exitCode = await memoryExportCommand(options);
    });

  memoryCmd
    .command('sync')
    .description('Exchange memory bundles with the other devices: through a shared folder (--dir) or a git remote (--git)')
    .option('--dir <folder>', 'The shared folder you sync yourself')
    .option('--git <remote>', 'A git remote of the project, or an address: the memory sync through its refs/omc/memory')
    .option('--push', 'Only write this device bundle (with --dir)')
    .option('--pull', 'Only import the other devices bundles (with --dir)')
    .option('--yes', 'Approve the held devices, skills and directives, and the first push (with --git)')
    .option('--history', 'Share the version history of the wiki pages; kept for this project (with --dir or --git)')
    .option('--no-history', 'Stop sharing the version history of the wiki pages; kept for this project')
    .option('--global', 'Share the global library, as a folder of its own; kept for this project (with --dir or --git)')
    .option('--no-global', 'Stop sharing the global library; kept for this project')
    .option('--claims <on|off>', 'Share the wiki claims (on), or stop sharing them (off); kept for this project (with --dir or --git)', parseOnOff)
    .option('--accept-returned', 'Take the deleted entries that a folder carries again, instead of holding them (with --dir or --git)')
    .option('--allow-project-remote', 'Allow an address that is a remote of this project (with --git)')
    .option('--allow-non-private', 'Allow an address that is public or not confirmed private on GitHub (with --git)')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: MemorySyncOptions) => {
      process.exitCode = await memorySyncCommand(options);
    });

  memoryCmd
    .command('sync-status')
    .description('Show the git sync state: last exchange, devices, conflicts, held items, unsent changes. Makes no network exchange')
    .option('--json', 'Print the state as JSON')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action((options: MemorySyncStatusOptions) => {
      process.exitCode = memorySyncStatusCommand(options);
    });

  memoryCmd
    .command('lint <target>')
    .description('Check a bundle offline: 0 clean, 1 warnings, 2 critical issues')
    .option('--strict', 'Count warnings as critical')
    .option('--json', 'Print the result as JSON')
    .action(async (target: string, options: MemoryLintOptions) => {
      process.exitCode = await memoryLintCommand(target, options);
    });

  memoryCmd
    .command('import [target]')
    .description('Import a bundle (a directory or a JSON file), or with --from the host memory (claude-auto, watch)')
    .option('--from <source>', 'claude-auto, watch, mem0, supermemory, codex, gbrain, jsonl or reverie: import host, provider, gbrain, JSON Lines or reverie memories as wiki pages')
    .option('--source <dir>', 'claude-auto: the auto memory directory to import (under the projects directory or autoMemoryDirectory)')
    .option('--all', 'claude-auto: import the auto memory of every project; gbrain: take in every new page')
    .option('--apply', 'gbrain, jsonl, reverie, and claude-auto with --global: take in the new pages or entries (without it only the preview runs)')
    .option('--file <db>', 'reverie: the reverie database to read (read only); jsonl: the file, as the target also gives it')
    .option('--global', 'reverie: import into the global library (required); claude-auto: import into the global library, preview unless --apply')
    .option('--verify', 'reverie: compare the library with the database after the run; reports what still differs')
    .option('--exclude-tag <tag>', 'reverie: leave out the entries with this tag; repeat for more', (value: string, previous: string[]) => [...previous, value], [] as string[])
    .option('--as-owner', 'reverie: give the new pages the owner origin instead of imported; asks first (with --apply)')
    .option('--approve', 'reverie: approve the pages this run writes, as the preview shows them; asks first (with --apply)')
    .option('--limit <n>', 'gbrain: pages taken in this run (default 50)')
    .option('--type <type>', 'gbrain: only pages of this type')
    .option('--slug-prefix <prefix>', 'gbrain: only pages whose slug starts with this')
    .option('--source-account <label>', 'mem0, supermemory: the label of the account (records of two accounts stay apart)')
    .option('--user <id>', 'mem0: the user id whose memories are imported')
    .option('--namespace <name>', 'supermemory: the namespace whose memories are imported')
    .option('--documents', 'supermemory: import documents instead of memories')
    .option('--max-records <n>', 'mem0, supermemory: stop after this many records')
    .option('--timeout-ms <n>', 'mem0, supermemory: the deadline of one request in milliseconds')
    .option('--dir <dir>', 'codex: the Codex memory folder (MEMORY.md, memory_summary.md, rollout_summaries/)')
    .option('--preview', 'codex: list the sections and token estimates; write nothing')
    .option('--sections <list>', 'codex: section numbers to import, e.g. 1,3')
    .option('--condense', 'codex: condense the sections with a model call per pack of 8')
    .option('--max-calls <n>', 'codex: call limit of a condensing job (default 32)')
    .option('--retry', 'codex: resume a condensing job without calling the packs already done')
    .option('--cancel', 'codex: cancel a condensing job')
    .option('--dry-run', 'Only report what would be written')
    .option('--prune', 'Remove elements an earlier import of this bundle wrote and the bundle no longer has')
    .option('--accept-returned', 'Take the claims this device deleted that the bundle carries, instead of leaving them out (with a bundle path)')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (target: string | undefined, raw: Record<string, unknown>) => {
      const options = {
        ...raw,
        file: target ?? (raw.file as string | undefined),
        maxRecords: raw.maxRecords === undefined ? undefined : Number(raw.maxRecords),
        timeoutMs: raw.timeoutMs === undefined ? undefined : Number(raw.timeoutMs),
        maxCalls: raw.maxCalls === undefined ? undefined : /^\d+$/.test(String(raw.maxCalls)) ? Number(raw.maxCalls) : Number.NaN,
        limit: raw.limit === undefined ? undefined : Number(raw.limit),
      } as MemoryImportOptions & MemoryImportFromOptions & { from?: string };
      const problem = importFlagProblem(target, raw.file as string | undefined, options);
      if (problem !== null) {
        console.error(`memory import: ${problem}`);
        process.exitCode = 1;
        return;
      }
      if (options.from !== undefined) {
        process.exitCode = await memoryImportFromCommand(options.from, options);
        return;
      }
      if (target === undefined) {
        console.error('memory import: give a bundle path or --from <source>');
        process.exitCode = 1;
        return;
      }
      process.exitCode = await memoryImportCommand(target, options);
    });
}
