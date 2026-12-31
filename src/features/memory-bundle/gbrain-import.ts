/**
 * Imports gbrain pages into the project wiki (`omc memory import --from gbrain`). The listing comes from `gbrain list`, each page from
 * `gbrain get --json`. A preview only counts; `--apply` writes pages, oldest update first, up to a limit. The state file
 * `<omcRoot>/state/memory-import/gbrain.json` records every page taken in, by source, slug and update time, so a repeat run takes the
 * next pages and a changed page is taken again. Pages under the publish prefix are never read: they are this project's own exports.
 *
 * A written page carries the sources tag `import:gbrain:<digest>` of its gbrain page. A later run replaces that page when gbrain changed
 * it. A page of another origin under the same title is never touched: the gbrain page is written beside it, under a title that ends with
 * the gbrain slug. Five `gbrain get` failures in a row stop the import.
 * With OMC_PRIVATE_TAGS=1 the private blocks of a page are removed before anything else is done with its text.
 * With the memory guard on, a page whose title or text matches the blacklist stops the import; that page is not written or recorded.
 * The design follows claude-mem's gbrain import (src/integrations/gbrain-import, Apache-2.0).
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  appendLogUnsafe,
  extractWikiLinkNames,
  deletePageUnsafe,
  listPages,
  readPage,
  resolvePageFilename,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
} from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage, type WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { type GbrainCommandResult, type GbrainCommandRunner, runGbrainCommand } from '../memory-publish/gbrain.js';
import { GBRAIN_IMPORT_SOURCE_PREFIX } from '../memory-publish/queue.js';
import { importText, normalizedDigest } from './imported.js';

/** Pages taken per run when `--limit` is not given. */
export const GBRAIN_IMPORT_DEFAULT_LIMIT = 50;
/** A longer page is cut here with a visible `[truncated]` line, so one huge page cannot crowd out the others. */
export const GBRAIN_IMPORT_MAX_CHARS = 16_000;
/** Rows per `gbrain list` call. A full page means there may be more. */
const LIST_PAGE_SIZE = 100;
/** Failed `gbrain get` calls in a row that stop the import: a broken brain would otherwise take one 30 s timeout per page. */
const READ_FAILURE_LIMIT = 5;
const IMPORT_TAGS = ['imported', 'gbrain'];

export interface GbrainImportOptions {
  projectRoot: string;
  bin: string;
  /** The publish prefix: pages under it are this project's own exports and are never read. */
  ownPrefix: string;
  apply: boolean;
  /** Pages taken in this run; undefined takes every new page. */
  limit?: number;
  type?: string;
  slugPrefix?: string;
  run?: GbrainCommandRunner;
}

export interface GbrainImportReport {
  /** Rows of the listing, complete or not. */
  listed: number;
  /** Pages under the publish prefix. */
  own: number;
  /** Pages taken in by an earlier run and not changed since. */
  known: number;
  /** Pages this run would take in (a preview) or took in (`apply`) that were not taken in before. */
  fresh: number;
  wikiPagesWritten: number;
  skippedEmpty: number;
  /** Pages whose `gbrain get` failed; they are not recorded, so a later run tries them again. */
  failed: number;
  /** Pages not written: both the title and `<title> (<slug>)` are held by pages of another origin. Recorded, so they are not retried. */
  titleTaken: number;
}

interface ListedPage {
  slug: string;
  sourceId: string;
  type: string;
  title: string;
  updated: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The complete rows of one listing page. A row without a slug or an update time cannot be taken in or used as a cursor. */
function parseListRows(json: unknown[]): ListedPage[] {
  const rows: ListedPage[] = [];
  for (const raw of json) {
    if (!isRecord(raw)) continue;
    const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
    const updated = typeof raw.updated_at_iso === 'string' && raw.updated_at_iso
      ? raw.updated_at_iso
      : typeof raw.updated_at === 'string' ? raw.updated_at : '';
    if (!slug || !updated) continue;
    rows.push({
      slug,
      sourceId: typeof raw.source_id === 'string' ? raw.source_id : '',
      type: typeof raw.type === 'string' ? raw.type : '',
      title: typeof raw.title === 'string' ? raw.title : '',
      updated,
    });
  }
  return rows;
}

/** Why a gbrain command failed, in one line. */
function failureOf(result: GbrainCommandResult): string {
  if (result.timedOut) return 'timed out';
  return result.stderr.trim().slice(0, 300) || `exit ${result.exitCode ?? result.spawnCode ?? 'unknown'}`;
}

async function listAll(options: GbrainImportOptions, run: GbrainCommandRunner): Promise<ListedPage[]> {
  const pages: ListedPage[] = [];
  let after: { updated: string; slug: string } | undefined;
  for (;;) {
    const args = ['list', '--json', '--sort', 'updated_asc', '--limit', String(LIST_PAGE_SIZE)];
    if (after) args.push('--updated-after', after.updated, '--updated-after-slug', after.slug);
    if (options.type) args.push('--type', options.type);
    if (options.slugPrefix) args.push('--slug-prefix', options.slugPrefix);
    const result = await run(options.bin, args, '');
    if (result.exitCode !== 0) throw new Error(`gbrain list failed: ${failureOf(result)}`);
    const json = parseJson(result.stdout);
    if (!Array.isArray(json)) throw new Error('gbrain list --json did not print a list of pages');
    const rows = parseListRows(json);
    pages.push(...rows);
    // A full page means there may be more. The count is of the raw rows: an incomplete row is not taken in, but the page is still full.
    if (json.length < LIST_PAGE_SIZE) return pages;
    const last = rows[rows.length - 1];
    if (last === undefined) {
      throw new Error('gbrain list returned a full page with no complete row; stopping, so that no page is skipped silently');
    }
    if (after && after.updated === last.updated && after.slug === last.slug) {
      throw new Error('gbrain list did not move past the last page; stopping instead of listing forever');
    }
    after = { updated: last.updated, slug: last.slug };
  }
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error('gbrain printed something that is not JSON');
  }
}

/** A page under the prefix, in any letter case: the export writes them, so reading them would import our own notes back. */
function isOwn(slug: string, prefix: string): boolean {
  const page = slug.toLowerCase().normalize('NFC');
  const own = prefix.toLowerCase().normalize('NFC');
  return page === own || page.startsWith(`${own}/`);
}

function keyOf(page: ListedPage): string {
  return normalizedDigest(`gbrain\n${page.sourceId}\n${page.slug}\n${page.updated}`);
}

/** The sources tag of one gbrain page: a wiki page written from it carries this tag. */
function sourceTagOf(page: ListedPage): string {
  return `${GBRAIN_IMPORT_SOURCE_PREFIX}${normalizedDigest(`${page.sourceId}\n${page.slug}`).slice(0, 12)}`;
}

function stateFile(projectRoot: string): string {
  return join(getOmcRoot(projectRoot), 'state', 'memory-import', 'gbrain.json');
}

/**
 * The keys taken in before. An unreadable state file is moved aside with a `.corrupt-<time>` suffix when `move` is set (an apply), and
 * the run starts with nothing recorded; a preview only reads it.
 */
function readState(file: string, move: boolean): Set<string> {
  if (!existsSync(file)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { keys?: unknown };
    if (!Array.isArray(parsed.keys)) throw new Error('no keys');
    return new Set(parsed.keys.filter((key): key is string => typeof key === 'string'));
  } catch {
    if (move) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      renameSync(file, `${file}.corrupt-${stamp}`);
    }
    return new Set();
  }
}

function writeState(file: string, keys: Set<string>): void {
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify({ keys: [...keys] }, null, 2)}\n`);
}

interface FetchedPage {
  title: string;
  type: string;
  tags: string[];
  compiledTruth: string;
  timeline: string;
}

type FetchOutcome = { page: FetchedPage } | { error: string };

async function fetchPage(options: GbrainImportOptions, run: GbrainCommandRunner, page: ListedPage): Promise<FetchOutcome> {
  const args = ['get', page.slug, '--json'];
  if (page.sourceId) args.push('--source-id', page.sourceId);
  const result = await run(options.bin, args, '');
  if (result.exitCode !== 0) return { error: failureOf(result) };
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return { error: 'gbrain get did not print JSON' };
  }
  if (!isRecord(json)) return { error: 'gbrain get did not print a page' };
  return {
    page: {
      title: typeof json.title === 'string' ? json.title : '',
      type: typeof json.type === 'string' ? json.type : page.type,
      tags: Array.isArray(json.tags) ? json.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      compiledTruth: typeof json.compiled_truth === 'string' ? json.compiled_truth : '',
      timeline: typeof json.timeline === 'string' ? json.timeline : '',
    },
  };
}

/**
 * The page without its private blocks (OMC_PRIVATE_TAGS=1). The compiled truth and the timeline are two parts of one text, so a block
 * can start in the first and end in the second: the timeline is what the two together leave after the compiled truth.
 */
function withoutPrivate(page: FetchedPage): FetchedPage {
  const compiledTruth = importText(page.compiledTruth);
  return {
    ...page,
    title: importText(page.title),
    type: importText(page.type),
    // One text, as pageText writes it: a block can start in one tag and end in another.
    tags: page.tags.length > 0 ? [importText(page.tags.join(', '))] : [],
    compiledTruth,
    timeline: importText(`${page.compiledTruth}\n${page.timeline}`).slice(compiledTruth.length),
  };
}

const isEmpty = (page: FetchedPage): boolean => page.compiledTruth.trim() === '' && page.timeline.trim() === '';

function pageText(page: FetchedPage, slug: string): string {
  const head = [`Slug: ${slug}`, `Type: ${page.type || 'page'}`];
  if (page.tags.length > 0) head.push(`Tags: ${page.tags.join(', ')}`);
  const timeline = page.timeline.trim() ? `\n\n## Timeline\n\n${page.timeline.trim()}` : '';
  const text = `${head.join('\n')}\n\n${page.compiledTruth.trim()}${timeline}\n`;
  return text.length > GBRAIN_IMPORT_MAX_CHARS ? `${text.slice(0, GBRAIN_IMPORT_MAX_CHARS)}\n[truncated]\n` : text;
}

/** The start of the text ingest adds to a page after it was written: mergePage (src/hooks/wiki/ingest.ts) appends each update after it. */
const APPENDED_SEPARATOR = '\n\n---\n\n## Update (';

/**
 * The `## Update` blocks added to a page after its import. A gbrain page can hold such a heading itself: a block whose heading stands in
 * `imported`, the full text of the gbrain page, is not a local one.
 */
function localUpdates(content: string, imported: string): string {
  const blocks = content.split(APPENDED_SEPARATOR).slice(1);
  return blocks.filter(block => !imported.includes(`## Update (${block.split('\n', 1)[0]}`)).map(block => APPENDED_SEPARATOR + block).join('').trimEnd();
}

/** The files of the wiki pages that earlier imports of this gbrain page wrote, whatever their titles are now. */
function ownPages(root: string, page: ListedPage): string[] {
  const tag = sourceTagOf(page);
  return listPages(root).filter(name => readPage(root, name)?.frontmatter.sources.includes(tag));
}

/**
 * Writes one gbrain page under its title. The page under that title is replaced only when this gbrain page wrote it (its sources hold the
 * tag). Any other page under the title, written by hand, by another import, or unreadable, is left alone, and the gbrain page goes under
 * `<title> (<gbrain slug>)`. When that name is taken by a page that is not this gbrain page's own, nothing is written: `title-taken`.
 * A replaced page keeps its creation time and its other frontmatter; the gbrain part of its content is replaced, and the `## Update` blocks
 * added after the import are kept. `hidden` is the full text of a page that holds private blocks: then every page that this gbrain page
 * wrote before is removed with its history, since its name, title and text may be private now, and the local blocks move to the new page.
 */
function placePage(root: string, title: string, page: ListedPage, body: string, now: string, hidden: string | undefined): 'written' | 'title-taken' {
  const tag = sourceTagOf(page);
  return withWikiLock(root, () => {
    const names = new Set(listPages(root));
    const isThisPage = (name: string): boolean => readPage(root, name)?.frontmatter.sources.includes(tag) === true;
    const earlier = hidden === undefined ? [] : ownPages(root, page);
    const plain = resolvePageFilename(root, title);
    let target = { name: plain, title };
    if (names.has(plain) && !isThisPage(plain)) {
      const suffixedTitle = `${title} (${page.slug})`;
      const suffixed = resolvePageFilename(root, suffixedTitle);
      const taken = names.has(suffixed) && !isThisPage(suffixed);
      if (taken && earlier.length === 0) return 'title-taken';
      target = { name: taken ? earlier[0] : suffixed, title: suffixedTitle };
    }
    const replaced = (hidden === undefined ? [target.name].filter(name => names.has(name)) : earlier).flatMap(name => readPage(root, name) ?? []);
    const existing = replaced[0];
    const links = [...new Set(extractWikiLinkNames(body).map(name => resolvePageFilename(root, name)))];
    const frontmatter: WikiPageFrontmatter = existing
      ? { ...existing.frontmatter, tags: [...new Set([...existing.frontmatter.tags, ...IMPORT_TAGS])], updated: now, links, ...(hidden === undefined ? {} : { title: target.title }) }
      : {
        title: target.title,
        tags: [...IMPORT_TAGS],
        created: now,
        updated: now,
        sources: [tag],
        links,
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      };
    const updates = replaced.map(old => localUpdates(old.content, hidden ?? '')).join('');
    const content = `\n# ${target.title}\n\n${body}`;
    for (const name of earlier) deletePageUnsafe(root, name);
    writePageUnsafe(root, { filename: target.name, frontmatter, content: `${updates ? content.trimEnd() + updates : content}\n` });
    updateIndexUnsafe(root);
    appendLogUnsafe(root, {
      timestamp: now,
      operation: 'ingest',
      pagesAffected: [target.name],
      summary: existing
        ? `Replaced "${target.title}" with the gbrain page ${page.slug}`
        : `Created "${target.title}" from the gbrain page ${page.slug}`,
    });
    return 'written';
  });
}

/** Lists the gbrain pages and, with `apply`, takes in the new ones up to the limit. A preview writes nothing. */
export async function importGbrainPages(options: GbrainImportOptions): Promise<GbrainImportReport> {
  const run = options.run ?? runGbrainCommand;
  const listed = await listAll(options, run);
  const file = stateFile(options.projectRoot);
  const known = readState(file, options.apply);
  const report: GbrainImportReport = {
    listed: listed.length,
    own: 0,
    known: 0,
    fresh: 0,
    wikiPagesWritten: 0,
    skippedEmpty: 0,
    failed: 0,
    titleTaken: 0,
  };
  const fresh: ListedPage[] = [];
  for (const page of listed) {
    if (isOwn(page.slug, options.ownPrefix)) {
      report.own += 1;
    } else if (known.has(keyOf(page))) {
      report.known += 1;
    } else {
      fresh.push(page);
    }
  }
  report.fresh = fresh.length;
  if (!options.apply) return report;

  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  let taken = 0;
  let readFailures = 0;
  for (const page of fresh) {
    if (taken >= limit) break;
    // The slug names the page in the wiki and in its sources, so a private block in it cannot be left out.
    if (importText(page.slug) !== page.slug) {
      report.failed += 1;
      continue;
    }
    const fetched = await fetchPage(options, run, page);
    if ('error' in fetched) {
      report.failed += 1;
      readFailures += 1;
      if (readFailures >= READ_FAILURE_LIMIT) {
        throw new Error(`gbrain get failed ${readFailures} times in a row; the import stopped (last error: ${fetched.error})`);
      }
      continue;
    }
    readFailures = 0;
    taken += 1;
    const key = keyOf(page);
    const content = withoutPrivate(fetched.page);
    const title = [content.title, importText(page.title)].find(text => text.trim() !== '') ?? page.slug;
    const body = pageText(content, page.slug);
    const raw = fetched.page;
    const fullText = `${raw.compiledTruth}\n${raw.timeline}`;
    const hidden = [page.title, raw.title, raw.type, raw.tags.join(', '), fullText].some(text => importText(text) !== text) ? fullText : undefined;
    // A page that is private as a whole still replaces what an earlier import wrote: that holds the text.
    if (isEmpty(content) && (hidden === undefined || ownPages(options.projectRoot, page).length === 0)) {
      report.skippedEmpty += 1;
    } else {
      // Before the write: a text on the blacklist refuses the import, as it does for the other import sources.
      try {
        assertNotBlacklisted(options.projectRoot, [title, body]);
      } catch (error) {
        throw new Error(`${(error as Error).message} in import item ${sourceTagOf(page)} "${title}"`);
      }
      const outcome = placePage(options.projectRoot, title, page, body, new Date().toISOString(), hidden);
      if (outcome === 'title-taken') report.titleTaken += 1;
      else report.wikiPagesWritten += 1;
    }
    // Recorded after each page, so a run that stops partway keeps what it took in. A page left as title-taken is recorded too: it is
    // not retried until gbrain changes it, so it cannot block the pages after it.
    known.add(key);
    writeState(file, known);
  }
  return report;
}
