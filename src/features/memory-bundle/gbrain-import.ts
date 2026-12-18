/**
 * Imports gbrain pages into the project wiki (`omc memory import --from gbrain`). The listing comes from `gbrain list`, each page from
 * `gbrain get --json`. A preview only counts; `--apply` writes pages, oldest update first, up to a limit. The state file
 * `<omcRoot>/state/memory-import/gbrain.json` records every page taken in, by source, slug and update time, so a repeat run takes the
 * next pages and a changed page is taken again. Pages under the publish prefix are never read: they are this project's own exports.
 * The design follows claude-mem's gbrain import (src/integrations/gbrain-import, Apache-2.0).
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { type GbrainCommandRunner, runGbrainCommand } from '../memory-publish/gbrain.js';
import { ingestKnowledge } from '../../hooks/wiki/ingest.js';
import { normalizedDigest } from './imported.js';

/** Pages taken per run when `--limit` is not given. */
export const GBRAIN_IMPORT_DEFAULT_LIMIT = 50;
/** A longer page is cut here with a visible `[truncated]` line, so one huge page cannot crowd out the others. */
export const GBRAIN_IMPORT_MAX_CHARS = 16_000;
/** Rows per `gbrain list` call. A full page means there may be more. */
const LIST_PAGE_SIZE = 100;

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

function parseListRows(json: unknown): ListedPage[] {
  if (!Array.isArray(json)) throw new Error('gbrain list --json did not print a list of pages');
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

async function listAll(options: GbrainImportOptions, run: GbrainCommandRunner): Promise<ListedPage[]> {
  const pages: ListedPage[] = [];
  let after: { updated: string; slug: string } | undefined;
  for (;;) {
    const args = ['list', '--json', '--sort', 'updated_asc', '--limit', String(LIST_PAGE_SIZE)];
    if (after) args.push('--updated-after', after.updated, '--updated-after-slug', after.slug);
    if (options.type) args.push('--type', options.type);
    if (options.slugPrefix) args.push('--slug-prefix', options.slugPrefix);
    const result = await run(options.bin, args, '');
    if (result.exitCode !== 0) throw new Error(`gbrain list failed: ${result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`}`);
    const rows = parseListRows(parseJson(result.stdout));
    pages.push(...rows);
    if (rows.length < LIST_PAGE_SIZE) return pages;
    const last = rows[rows.length - 1];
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

async function fetchPage(options: GbrainImportOptions, run: GbrainCommandRunner, page: ListedPage): Promise<FetchedPage | null> {
  const args = ['get', page.slug, '--json'];
  if (page.sourceId) args.push('--source-id', page.sourceId);
  const result = await run(options.bin, args, '');
  if (result.exitCode !== 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (!isRecord(json)) return null;
  return {
    title: typeof json.title === 'string' ? json.title : '',
    type: typeof json.type === 'string' ? json.type : page.type,
    tags: Array.isArray(json.tags) ? json.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    compiledTruth: typeof json.compiled_truth === 'string' ? json.compiled_truth : '',
    timeline: typeof json.timeline === 'string' ? json.timeline : '',
  };
}

function pageText(page: FetchedPage, slug: string): string {
  const head = [`Slug: ${slug}`, `Type: ${page.type || 'page'}`];
  if (page.tags.length > 0) head.push(`Tags: ${page.tags.join(', ')}`);
  const timeline = page.timeline.trim() ? `\n\n## Timeline\n\n${page.timeline.trim()}` : '';
  const text = `${head.join('\n')}\n\n${page.compiledTruth.trim()}${timeline}\n`;
  return text.length > GBRAIN_IMPORT_MAX_CHARS ? `${text.slice(0, GBRAIN_IMPORT_MAX_CHARS)}\n[truncated]\n` : text;
}

/** Lists the gbrain pages and, with `apply`, takes in the new ones up to the limit. A preview writes nothing. */
export async function importGbrainPages(options: GbrainImportOptions): Promise<GbrainImportReport> {
  const run = options.run ?? runGbrainCommand;
  const listed = await listAll(options, run);
  const file = stateFile(options.projectRoot);
  const known = readState(file, options.apply);
  const report: GbrainImportReport = { listed: listed.length, own: 0, known: 0, fresh: 0, wikiPagesWritten: 0, skippedEmpty: 0, failed: 0 };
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
  for (const page of fresh) {
    if (taken >= limit) break;
    const fetched = await fetchPage(options, run, page);
    if (fetched === null) {
      report.failed += 1;
      continue;
    }
    taken += 1;
    const key = keyOf(page);
    if (fetched.compiledTruth.trim() === '' && fetched.timeline.trim() === '') {
      report.skippedEmpty += 1;
    } else {
      const title = fetched.title || page.title || page.slug;
      ingestKnowledge(options.projectRoot, {
        title,
        content: pageText(fetched, page.slug),
        tags: ['imported', 'gbrain'],
        category: 'reference',
        sources: [`import:gbrain:${normalizedDigest(`${page.sourceId}\n${page.slug}`).slice(0, 12)}`],
      });
      report.wikiPagesWritten += 1;
    }
    // Recorded after each page, so a run that stops partway keeps what it took in.
    known.add(key);
    writeState(file, known);
  }
  return report;
}

