/**
 * `omc memory` subcommands for the memory index. Each command takes the
 * project root and a logger, so tests can call it without a process.
 */

import { existsSync, readdirSync, rmSync } from 'fs';
import { basename, dirname, join } from 'path';
import {
  appendLogUnsafe,
  deletePageUnsafe,
  getWikiDir,
  type GlobalWiki,
  listPages,
  readPage,
  resolvePageReference,
  updateIndexUnsafe,
  withWikiLock,
  type WikiRoot,
} from '../../hooks/wiki/storage.js';
import { historyEnabled, unsafePageFilename } from '../../hooks/wiki/history.js';
import { claimsEnabled } from '../../hooks/wiki/claims.js';
import { lintWiki } from '../../hooks/wiki/lint.js';
import { writeLintReport } from '../../hooks/wiki/lint-report.js';
import { formatPageHistory, isTimeText, listPageVersions, readPastPage } from '../../hooks/wiki/past-time.js';
import {
  collectMemoryDocs,
  countVectorTexts,
  globalIndexPath,
  globalWikiDir,
  IndexBusyError,
  libraryVectorState,
  memoryIndexEnabled,
  memoryIndexPath,
  memoryIndexProbe,
  memoryScopes,
  memoryVectorState,
  openGlobalIndex,
  openMemoryIndex,
  searchMemoryWiki,
  type MemoryDoc,
  type MemoryKind,
  type MemoryVectorState,
} from '../../hooks/wiki/memory-index.js';
import { FtsUnavailableError, type FtsDatabase } from '../../lib/fts-store.js';
import { memoryEgress } from '../../lib/external-policy.js';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { memoryWriteRefusal } from '../../features/memory/write-gate.js';
import {
  memoryStatus,
  type MemoryIndexFile,
  type MemoryStatus,
  type MemoryStoreState,
  type StoreContent,
} from '../../features/memory/status.js';
import type { Rule } from '../../features/memory/stores.js';
import {
  applyConsolidation,
  previewConsolidation,
  takeConsolidationSnapshot,
  undoConsolidation,
  type ConsolidateOutcome,
} from '../../features/memory/consolidate.js';
import type { Command } from 'commander';
import { stripAnsi } from '../../utils/string-width.js';

/** Longest title or file name printed on one line. */
const TERMINAL_TEXT_MAX = 200;

/**
 * Text that is safe to print on a terminal: escape sequences and C0/C1 control characters are removed,
 * line breaks become spaces, and the result is cut to TERMINAL_TEXT_MAX characters.
 */
function terminalText(value: string): string {
  const plain = stripAnsi(value)
    .replace(/[\t\r\n\u2028\u2029]/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .trim();
  return plain.length > TERMINAL_TEXT_MAX ? `${plain.slice(0, TERMINAL_TEXT_MAX - 3)}...` : plain;
}

/**
 * Delete the derived index with its SQLite journal and sidecars, and the temporary copies a rebuild
 * leaves behind (`memory.db.<pid>.<hex>.tmp`, with its journal). The index is derived, so this is always safe.
 */
function removeIndexFiles(root: string): void {
  const dbPath = memoryIndexPath(root);
  for (const file of [dbPath, `${dbPath}-journal`, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(file, { force: true });
  const dir = dirname(dbPath);
  if (!existsSync(dir)) return;
  const prefix = `${basename(dbPath)}.`;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(prefix) && (entry.endsWith('.tmp') || entry.endsWith('.tmp-journal'))) {
      rmSync(join(dir, entry), { force: true });
    }
  }
}

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

/**
 * The memory root an `omc memory` command addresses for the working directory. Under OMC_MEMORY=1 it is the root the hooks and
 * tools use (resolveSessionMemoryRoot); a refused location prints its reason and gives null, so the command reads and writes
 * nothing. Without the switch it is `unswitched()`.
 */
export function commandMemoryRoot(unswitched: () => string, logger: LoggerLike = console): string | null {
  if (!memorySwitch('memory', process.env)) return unswitched();
  const session = resolveSessionMemoryRoot(process.cwd());
  if (session.ok) return session.root;
  logger.error(`Memory location refused: ${session.reason}`);
  return null;
}

/**
 * The global library of the working directory, for `--global`. Under OMC_MEMORY=1 the home directory and a filesystem root get
 * the library with no project; a directory whose project cannot be named prints its reason and gives null, so the command reads
 * nothing.
 */
export function commandGlobalWiki(logger: LoggerLike = console): GlobalWiki | null {
  try {
    return globalWikiOf(process.cwd());
  } catch (error) {
    logger.error(`Memory location refused: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

const KINDS: MemoryKind[] = ['wiki', 'note', 'directive', 'notepad'];

/**
 * Whether the security policy is what keeps the embedding endpoint off: OMC_EMBED_URL names a valid remote endpoint
 * and disableExternalLLM is set for the working directory or `root` (see memoryEgress).
 */
function embedderBlockedByPolicy(root: string): boolean {
  const url = process.env.OMC_EMBED_URL?.trim();
  if (!url || !memoryEgress(process.cwd(), root).disabled() || isLoopbackJevEndpoint(url)) return false;
  return URL.canParse(url);
}

/** What a store holds, as `omc memory status` prints it: its items and their places, or why it is empty, unreadable or has no location. */
function contentText(content: StoreContent): string {
  switch (content.kind) {
    case 'present':
      return `${content.items} items (files and folders) at ${content.places.map(terminalText).join(', ')}`;
    case 'empty':
      return content.places.length === 0 ? 'empty, no folder of its own' : `empty, at ${content.places.map(terminalText).join(', ')}`;
    case 'no-location':
      return `no memory location: ${terminalText(content.reason)}`;
    case 'unreadable':
      return `unreadable: ${terminalText(content.reason)}`;
  }
}

/** One line of a store in `omc memory status`: what it holds, and for a store whose switch is off, the switch and what it still holds. */
function storeStateText(state: MemoryStoreState): string {
  if (state.kind === 'disabled') return `disabled: ${state.switch} is not 1; ${contentText(state.content)}`;
  return contentText(state);
}

/** A derived index file as `omc memory status` prints it: absent, or present with its size. */
function indexFileText(file: MemoryIndexFile): string {
  if (!file.present) return 'absent';
  return file.bytes === null ? 'present, size unknown' : `present, ${file.bytes} bytes`;
}

/** A store's consent rule, or none with its reason, as `omc memory status` prints it. */
function consentText(consent: Rule): string {
  return 'rule' in consent ? consent.rule : `none (${consent.none})`;
}

/**
 * The lines `omc memory status` adds after its first lines: the switches, the places, the counts, the stores of the register
 * under OMC_MEMORY=1, and the gaps with their effect. Names and paths go through terminalText, since an entry file name comes
 * from the wiki.
 */
function memoryStatusLines(status: MemoryStatus): string[] {
  const lines: string[] = ['switches:'];
  for (const sw of status.switches) {
    const value = typeof sw.value === 'boolean' ? (sw.value ? 'on' : 'off') : sw.value;
    lines.push(`  ${sw.variable}: ${value}`);
  }
  const { places, counts } = status;
  lines.push('places:');
  lines.push(`  wiki: ${places.wiki === null ? 'no memory location' : terminalText(places.wiki)}`);
  lines.push(`  index: ${places.index === null ? 'no memory location' : terminalText(places.index)} (${status.indexPresent ? 'present' : 'absent'})`);
  lines.push(`  approvals: ${terminalText(places.approvals)}`);
  lines.push(`  projects: ${terminalText(places.projects)}`);
  lines.push(`  global library: ${terminalText(places.globalWiki)}`);
  if (places.sharedLegacy !== null) lines.push(`  ~/.omc, not read as project memory: ${terminalText(places.sharedLegacy)}`);
  lines.push('counts:');
  lines.push(`  wiki pages: ${counts.wikiPages ?? 'unknown'}`);
  lines.push(`  projects: ${counts.projects ?? 'unreadable'}, with consent: ${counts.consentedProjects ?? 'unknown'}`);
  if (counts.waitingForConsent === null) {
    lines.push('  waiting for consent: unknown');
  } else {
    lines.push(`  waiting for consent: ${counts.waitingForConsent.length}`);
    for (const id of counts.waitingForConsent) lines.push(`    ${terminalText(id)}`);
  }
  // The library is listed apart from the project; it is counted under OMC_MEMORY=1 only, and unknown when it cannot be read.
  if (status.switches.some(sw => sw.name === 'memory' && sw.value === true)) {
    lines.push(`  global library pages: ${counts.globalWikiPages ?? 'unknown'}`);
    lines.push(`  global library index: ${terminalText(status.libraryIndex.path)} (${indexFileText(status.libraryIndex)})`);
    if (counts.waitingForConsentGlobal === null) {
      lines.push('  global library waiting for consent: unknown');
    } else {
      lines.push(`  global library waiting for consent: ${counts.waitingForConsentGlobal.length}`);
      for (const id of counts.waitingForConsentGlobal) lines.push(`    ${terminalText(id)}`);
    }
  }
  // The stores of the register are listed under OMC_MEMORY=1 only, as the library is: without the switch the status output is unchanged.
  if (status.switches.some(sw => sw.name === 'memory' && sw.value === true)) {
    lines.push('stores:');
    for (const store of status.stores) {
      lines.push(`  ${terminalText(store.id)} (${store.scope}): ${storeStateText(store.state)}`);
      lines.push(`    consent: ${consentText(store.consent)}`);
    }
  }
  if (status.gaps.length === 0) {
    lines.push('missing: none');
  } else {
    lines.push('missing:');
    for (const gap of status.gaps) {
      lines.push(`  ${gap.id}: ${terminalText(gap.detail)}`);
      lines.push(`    effect: ${gap.effect}`);
    }
  }
  return lines;
}

/** The vector state of one index as `omc memory status` prints it. */
function vectorText(vectors: MemoryVectorState, root: string): string {
  if (vectors.state === 'off') return embedderBlockedByPolicy(root) ? 'off (security.disableExternalLLM blocks the remote embedder)' : 'off';
  if (vectors.state === 'unavailable') return 'unavailable (better-sqlite3 or FTS5 is missing; run omc memory diagnose)';
  if (vectors.state === 'paused') return `paused (stored ${vectors.model}, configured ${vectors.configuredModel})`;
  if (vectors.state === 'empty') return `empty (configured ${vectors.configuredModel})`;
  return vectors.model ?? 'off';
}

/** `omc memory status`: the switch, the index file, the document counts and the vector state, then the memory status. */
export async function memoryStatusCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const dbPath = memoryIndexPath(root);
  const egress = memoryEgress(process.cwd(), root);
  const vectors = memoryVectorState(root, egress);
  logger.log(`OMC_MEMORY_INDEX: ${memoryIndexEnabled() ? 'on' : 'off'}`);
  logger.log(`index: ${dbPath} (${existsSync(dbPath) ? 'present' : 'absent'})`);
  logger.log(`searched root: ${root}`);
  logger.log(`scope: ${memoryScopes().join(', ')}`);
  for (const line of memoryStatusLines(await memoryStatus(root, process.env))) logger.log(line);
  // The library's vector line comes before the project's: the vector line stays last, as the status output ends with it.
  if (existsSync(globalWikiDir())) logger.log(`library vectors: ${vectorText(libraryVectorState(egress), root)}`);
  logger.log(`vectors: ${vectorText(vectors, root)}`);
  return 0;
}

/**
 * Opens one index for `omc memory index` and names it on the output: its document count, or why it could not be built. `name` labels
 * the errors, `prefix` the count line. Returns whether the index was built.
 */
async function buildNamedIndex(
  name: string,
  prefix: string,
  dbPath: string,
  open: () => Promise<FtsDatabase>,
  logger: LoggerLike,
): Promise<boolean> {
  let store: FtsDatabase;
  try {
    store = await open();
  } catch (error) {
    if (error instanceof IndexBusyError) {
      logger.error(`${name} is busy: ${error.message}; try again in a moment`);
    } else if (error instanceof FtsUnavailableError) {
      logger.error(`${name} unavailable: ${error.message}`);
      logger.error('run `omc memory diagnose` to see which part is missing');
    } else {
      logger.error(`${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }
  try {
    const count = store.db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number };
    logger.log(`${prefix}indexed ${count.n} documents at ${dbPath}`);
  } catch (error) {
    logger.error(`${name} failed while counting its documents: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    store.close();
  }
  return true;
}

/**
 * `omc memory index --dry-run`: the documents each index would hold, read from the sources, and the texts a build would send to the vector
 * endpoint (see countVectorTexts). Nothing is written and no embedding request is sent.
 */
async function memoryIndexDryRun(root: string, force: boolean, logger: LoggerLike): Promise<number> {
  let documents: MemoryDoc[];
  try {
    documents = await collectMemoryDocs(root);
  } catch (error) {
    logger.error(`memory index failed while listing its documents: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  logger.log('dry run: nothing is written and no embedding request is sent');
  const project = documents.filter(doc => doc.scope === 'project').length;
  logger.log(`memory index: ${project} documents at ${memoryIndexPath(root)}`);
  const refreshLibrary = (force || memorySwitch('memory', process.env)) && existsSync(globalWikiDir());
  if (refreshLibrary) {
    const library = documents.filter(doc => doc.scope === 'global').length;
    logger.log(`library index: ${library} documents at ${globalIndexPath()}`);
  } else {
    logger.log('library index: left alone');
  }
  let texts: number;
  try {
    texts = await countVectorTexts(root, { force, library: refreshLibrary, egress: memoryEgress(process.cwd(), root) });
  } catch (error) {
    logger.error(`memory index failed while counting the texts for vectors: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  logger.log(`texts to send to the vector endpoint: ${texts}`);
  return 0;
}

/**
 * `omc memory index [--force] [--dry-run]`: build or refresh the project index and the library index, and print the counts. The library is
 * refreshed under OMC_MEMORY=1 and with --force; without either it is left alone. With --force both indexes are rebuilt from nothing.
 * With --dry-run nothing is built, written or sent (see memoryIndexDryRun).
 */
export async function memoryIndexCommand(
  root: string,
  options: { force?: boolean; dryRun?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  const force = options.force === true;
  if (options.dryRun === true) return memoryIndexDryRun(root, force, logger);
  const egress = memoryEgress(process.cwd(), root);
  const project = await buildNamedIndex(
    'memory index',
    '',
    memoryIndexPath(root),
    () => openMemoryIndex(root, { force, egress }),
    logger,
  );
  const refreshLibrary = (force || memorySwitch('memory', process.env)) && existsSync(globalWikiDir());
  const library = !refreshLibrary || await buildNamedIndex(
    'library index',
    'library index: ',
    globalIndexPath(),
    () => openGlobalIndex({ force, egress }),
    logger,
  );
  return project && library ? 0 : 1;
}

/**
 * `omc memory reset`: delete the project index file and its temporary copies. The global library, its index, the wiki pages and
 * the notes stay.
 */
export async function memoryResetCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const dbPath = memoryIndexPath(root);
  removeIndexFiles(root);
  logger.log(`removed the project index ${dbPath}. Only the project index is reset: the global library, its index and the wiki pages stay.`);
  return 0;
}

/**
 * `omc memory search <query> [--kind ...] [--limit n] [--json]`: keyword and, when
 * configured, vector search over the chosen kinds. The results carry the kind of each hit.
 */
export async function memorySearchCommand(
  root: string,
  query: string,
  options: { kinds?: string[]; limit?: number; json?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  const requested: string[] = options.kinds ?? KINDS;
  const kinds = requested.map(kind => kind.trim());
  const unknown = kinds.filter(kind => !KINDS.includes(kind as MemoryKind));
  if (unknown.length > 0) {
    logger.error(`unknown kind: ${unknown.join(', ')}; use ${KINDS.join(', ')}`);
    return 2;
  }
  const limit = options.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1) {
    logger.error('--limit must be a positive whole number');
    return 2;
  }
  const search = await searchMemoryWiki(root, query, { kinds: kinds as MemoryKind[], limit, egress: memoryEgress(process.cwd(), root) });
  if (search === null) {
    logger.error('memory index is unavailable; run `omc memory diagnose`');
    return 1;
  }
  const hits = search.matches.map(match => ({
    kind: match.doc.kind,
    id: match.doc.id,
    title: match.doc.title,
    score: match.score,
    citation: match.citation,
  }));
  const unanswered = search.unanswered ?? [];
  if (options.json) {
    logger.log(JSON.stringify({ vector_paused: search.vectorPaused, hits, ...(unanswered.length > 0 ? { unanswered } : {}) }));
    return 0;
  }
  if (search.vectorPaused) logger.log('vector_paused: true');
  if (unanswered.includes('global')) logger.log('not searched: global library');
  if (hits.length === 0) logger.log(`No memory matches "${query}".`);
  for (const hit of hits) {
    logger.log(`${hit.kind}  ${terminalText(hit.id)}  ${terminalText(hit.title)}  (score ${hit.score})`);
  }
  return 0;
}

/**
 * `omc memory forget --session <id> [--dry-run]`: delete the wiki pages whose
 * sources are all this session. A page that another session also contributed to stays.
 */
export async function memoryForgetCommand(
  root: string,
  options: { session: string; dryRun?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  // The scan, the re-check of each page's sources, the deletions and the index refresh run under one
  // lock, so a source that another session adds during the scan is seen before anything is deleted.
  const onlyFromSession = (filename: string): boolean => {
    const page = readPage(root, filename);
    if (!page) return false;
    const sources = page.frontmatter.sources;
    return sources.length > 0 && sources.every(source => source === options.session);
  };
  const lines: string[] = [];
  withWikiLock(root, () => {
    const doomed = listPages(root).filter(onlyFromSession);
    if (doomed.length === 0) {
      lines.push(`No pages come only from session ${options.session}.`);
      return;
    }
    let deleted = 0;
    for (const filename of doomed) {
      const shown = terminalText(filename);
      if (options.dryRun) {
        lines.push(`would delete ${shown}`);
        continue;
      }
      if (!onlyFromSession(filename)) {
        lines.push(`kept ${shown}: another session added a source`);
        continue;
      }
      if (!deletePageUnsafe(root, filename)) {
        lines.push(`already gone: ${shown}`);
        continue;
      }
      appendLogUnsafe(root, {
        timestamp: new Date().toISOString(),
        operation: 'delete',
        pagesAffected: [filename],
        summary: `Deleted page "${filename}"`,
      });
      lines.push(`deleted ${shown}`);
      deleted += 1;
    }
    if (deleted > 0) {
      updateIndexUnsafe(root);
      // The index keeps the text of the deleted pages until it is rebuilt, so it goes now.
      removeIndexFiles(root);
    }
  });
  for (const line of lines) logger.log(line);
  return 0;
}

/**
 * `omc memory history <slug> [--as-of <time>] [--known-as-of <time>] [--global]`: the stored versions of a page; with a time, the
 * verdict and coverage of the version that answers it. `root` is the project root or the global library. Needs OMC_WIKI_HISTORY=1.
 */
export async function memoryHistoryCommand(
  root: WikiRoot,
  slug: string,
  options: { asOf?: string; knownAsOf?: string },
  logger: LoggerLike = console,
): Promise<number> {
  if (!historyEnabled()) {
    logger.error('omc memory history needs OMC_WIKI_HISTORY=1');
    return 1;
  }
  // A name with a path part is refused before it is resolved: resolution turns a title into a safe name, so
  // "../../../x" would read x.md. No history is read for it.
  if (unsafePageFilename(slug)) {
    logger.error(`Wiki page not found: ${slug}`);
    return 1;
  }
  // A bare name is the filename of a page or of its stored history first ("my_page" is my_page.md), and a title after that.
  const named = `${slug}.md`;
  const filename = resolvePageReference(root, named, true) === named ? named : resolvePageReference(root, slug, true);
  if (options.asOf === undefined && options.knownAsOf === undefined) {
    const versions = listPageVersions(root, filename);
    if (versions.length === 0) {
      logger.error(`Wiki page not found: ${filename}`);
      return 1;
    }
    logger.log(formatPageHistory(filename, versions));
    return 0;
  }
  for (const value of [options.asOf, options.knownAsOf]) {
    if (value !== undefined && !isTimeText(value)) {
      logger.error(`Not a date: ${value}`);
      return 1;
    }
  }
  const read = readPastPage(root, filename, options);
  if (!read) {
    logger.error(`Wiki page not found: ${filename}`);
    return 1;
  }
  logger.log(`**Verdict:** ${read.verdict}${read.revision === null ? '' : ` | **Revision:** ${read.revision}`}`);
  logger.log(read.coverage.summary);
  if (read.page) logger.log(read.page.content.trimEnd());
  return 0;
}

/**
 * `omc memory report`: the wiki lint, with the claim checks, written to .omc/wiki/reports/lint.md; prints the path.
 * Needs OMC_WIKI_CLAIMS=1.
 */
export async function memoryReportCommand(root: string, logger: LoggerLike = console): Promise<number> {
  if (!claimsEnabled()) {
    logger.error('omc memory report needs OMC_WIKI_CLAIMS=1');
    return 1;
  }
  const refusal = memoryWriteRefusal();
  if (refusal !== null) {
    logger.error(refusal);
    return 1;
  }
  logger.log(writeLintReport(root, lintWiki(root)));
  return 0;
}

/** `omc memory diagnose`: whether the index can run, and why not. Never prints an embedding key. */
export async function memoryDiagnoseCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const probe = memoryIndexProbe(root);
  if (probe.ok) {
    logger.log('better-sqlite3: ok');
    logger.log('FTS5: ok');
  } else {
    logger.log(`better-sqlite3 or FTS5: no (${probe.reason})`);
    logger.log('fix: npm rebuild better-sqlite3 (or reinstall with build tools available)');
  }
  const vectors = memoryVectorState(root, memoryEgress(process.cwd(), root));
  logger.log(`vectors: ${vectors.state}${vectors.configuredModel ? ` (model ${vectors.configuredModel})` : ''}`);
  logger.log(`wiki directory: ${getWikiDir(root)}`);
  logger.log(`documents: ${(await collectMemoryDocs(root)).length}`);
  return probe.ok ? 0 : 1;
}

export interface MemoryConsolidateOptions {
  /** Run id of a previewed run to write */
  apply?: string;
  /** Run id of a run to revert */
  undo?: string;
  project?: string;
}

/** One line per note of an applied run: what happened to it, and why it did not move. */
function consolidateLine(outcome: ConsolidateOutcome): string {
  switch (outcome.kind) {
    case 'moved':
      return `moved ${outcome.noteId} to ${terminalText(outcome.page)}${outcome.approved ? ', approval kept' : ', waits for approval'}`;
    case 'already':
      return `already moved ${outcome.noteId}`;
    case 'changed':
      return `changed ${outcome.noteId}: the note changed after the preview, so it was not moved`;
    case 'conflict':
      return `conflict ${outcome.noteId}: ${terminalText(outcome.reason)}`;
  }
}

/**
 * `omc memory consolidate`: without a run it previews the manual project notes and stores the preview as a run. `--apply <run>`
 * writes their wiki pages, checks them and marks the notes; `--undo <run>` unmarks the notes and withdraws the pages, and names each note
 * it keeps with the reason. Needs OMC_MEMORY=1.
 */
export async function memoryConsolidateCommand(options: MemoryConsolidateOptions, logger: LoggerLike = console): Promise<number> {
  if (!memorySwitch('memory', process.env)) {
    logger.error('omc memory consolidate needs OMC_MEMORY=1');
    return 1;
  }
  if (!historyEnabled()) {
    logger.error('omc memory consolidate needs the wiki history: unset OMC_WIKI_HISTORY or set it to 1');
    return 1;
  }
  if (options.apply !== undefined && options.undo !== undefined) {
    logger.error('omc memory consolidate: give --apply or --undo, not both');
    return 1;
  }
  const refusal = memoryWriteRefusal();
  if (refusal !== null) {
    logger.error(refusal);
    return 1;
  }
  const session = resolveSessionMemoryRoot(options.project ?? process.cwd());
  if (!session.ok) {
    logger.error(`Memory location refused: ${session.reason}`);
    return 1;
  }
  const root = session.root;
  try {
    if (options.apply !== undefined) {
      const report = await applyConsolidation(root, options.apply);
      for (const outcome of report.outcomes) logger.log(consolidateLine(outcome));
      const count = (kind: ConsolidateOutcome['kind']): number => report.outcomes.filter(outcome => outcome.kind === kind).length;
      logger.log(`moved ${count('moved')}, already ${count('already')}, changed ${count('changed')}, conflict ${count('conflict')}`);
      return 0;
    }
    if (options.undo !== undefined) {
      const report = await undoConsolidation(root, options.undo);
      logger.log(`unmarked ${report.unmarked} notes; withdrew ${report.withdrawn.length} pages: ${report.withdrawn.map(terminalText).join(', ') || 'none'}`);
      for (const item of report.kept) logger.log(`kept ${item.noteId}: ${terminalText(item.reason)}`);
      return 0;
    }
    const candidates = await previewConsolidation(root);
    if (candidates.length === 0) {
      logger.log('No manual project notes to move.');
      return 0;
    }
    const runId = await takeConsolidationSnapshot(root, candidates);
    for (const candidate of candidates) {
      logger.log(`${candidate.noteId}  ${candidate.approved ? 'approved' : 'not approved'}  ${terminalText(candidate.title)}`);
    }
    logger.log(`Run ${runId}: ${candidates.length} notes would move to wiki pages. Write them with: omc memory consolidate --apply ${runId}`);
    logger.log('A page whose note is not approved waits for approval; nothing is approved by the move.');
    return 0;
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Registers `omc memory consolidate` with --apply, --undo and --project. */
export function registerMemoryConsolidateCommand(memoryCmd: Command): void {
  memoryCmd
    .command('consolidate')
    .description('Move manual project notes into wiki pages: preview, then --apply <run> or --undo <run>')
    .option('--apply <run>', 'Write, check and mark the notes of a previewed run')
    .option('--undo <run>', 'Unmark the notes of a run and withdraw its pages')
    .option('--project <dir>', 'Project directory; the current directory by default')
    .action(async (options: MemoryConsolidateOptions) => {
      const exitCode = await memoryConsolidateCommand(options);
      if (exitCode !== 0) process.exit(exitCode);
    });
}
