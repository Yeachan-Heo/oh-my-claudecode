/**
 * Reads at an earlier record time or world time (OMC_WIKI_HISTORY=1).
 *
 * The record clock picks the version: the newest one recorded at or before knownAsOf.
 * The world clock then checks that version's valid_until and valid_from against asOf.
 * A revision number reads that stored version directly.
 */

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { getWikiDir, listPages, parseFrontmatter, readPage, type WikiRoot } from './storage.js';
import {
  HISTORY_DIR,
  filenameFromHistorySlug,
  readHistoryRows,
  readSnapshotBytes,
  recordedSince,
  sha256Hex,
  unsafePageFilename,
} from './history.js';
import { localDay } from './lifecycle.js';
import type { WikiPage } from './types.js';

export type WikiVerdict = 'value' | 'no_recorded_assertion' | 'withdrawn' | 'ended' | 'not_retained';
export type WikiGapReason = 'before_retained_history' | 'retention_window';

/** The time arguments of a read. */
export interface WikiTimeOptions {
  /** Record time: the version recorded at or before this instant, the newest one */
  knownAsOf?: string;
  /** World time: the answered version must hold at this instant */
  asOf?: string;
  /** A stored revision by its number; not combined with the two times */
  revision?: number;
}

export interface WikiCoverage {
  known_as_of: string;
  complete: boolean;
  gaps: Array<{ reason: WikiGapReason }>;
  /** Record time of the oldest version that can be answered, or null when there is none */
  retained_from: string | null;
  summary: string;
}

export interface WikiPastRead {
  verdict: WikiVerdict;
  /** Revision of the version the answer is about, or null when no version answers */
  revision: number | null;
  /** The page as it stood in the answered version; set only for verdict value */
  page: WikiPage | null;
  coverage: WikiCoverage;
}

/** One entry of a page's history, as wiki_history lists it. */
export interface WikiVersionInfo {
  revision: number;
  recordedAt: string;
  /** When the next write replaced this version; null for the current one */
  supersededAt: string | null;
  current: boolean;
  /** Operation of the write that replaced this version */
  op: string | null;
  requestId: string | null;
  sha256: string | null;
  /** Revisions folded out of the history, for a range entry */
  folded: { from: number; to: number } | null;
}

interface Version {
  info: WikiVersionInfo;
  load: () => WikiPage | null;
}

/** True for an ISO date or date-time, the only time text the time arguments take. */
export function isTimeText(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(value)
    && !Number.isNaN(Date.parse(value));
}

function snapshotPage(wikiDir: string, filename: string, revision: number): WikiPage {
  const bytes = readSnapshotBytes(wikiDir, filename, revision);
  if (!bytes) throw new Error(`history file missing for revision ${revision} of ${filename}`);
  const parsed = parseFrontmatter(bytes.toString('utf-8'));
  if (!parsed) throw new Error(`history file unreadable for revision ${revision} of ${filename}`);
  return { filename, frontmatter: parsed.frontmatter, content: parsed.content };
}

/** Every version of a page, oldest first. The current version, when the page exists, is last. */
function loadVersions(root: WikiRoot, filename: string): Version[] {
  const wikiDir = getWikiDir(root);
  const rows = readHistoryRows(wikiDir, filename);
  const versions: Version[] = rows.map(row => {
    if (row.merged) {
      return {
        info: {
          revision: row.merged.to,
          recordedAt: row.recordedAt,
          supersededAt: row.supersededAt,
          current: false,
          op: null,
          requestId: null,
          sha256: null,
          folded: row.merged,
        },
        load: () => null,
      };
    }
    return {
      info: {
        revision: row.revision,
        recordedAt: row.recordedAt,
        supersededAt: row.supersededAt,
        current: false,
        op: row.op ?? null,
        requestId: row.requestId ?? null,
        sha256: row.sha256 ?? null,
        folded: null,
      },
      load: () => snapshotPage(wikiDir, filename, row.revision),
    };
  });

  const current = readPage(root, filename);
  if (current) {
    // The current version was recorded when the page was created or last updated, or when the last replaced version was superseded.
    const recordedAt = recordedSince(rows, current.frontmatter.created, current.frontmatter.updated);
    versions.push({
      info: {
        revision: current.frontmatter.revision ?? 1,
        recordedAt,
        supersededAt: null,
        current: true,
        op: null,
        requestId: null,
        sha256: sha256Hex(readFileSync(join(wikiDir, filename))),
        folded: null,
      },
      load: () => current,
    });
  }
  return versions;
}

/** Every history entry of a page, oldest first, for wiki_history. Empty when the page is unknown. */
export function listPageVersions(root: WikiRoot, filename: string): WikiVersionInfo[] {
  return loadVersions(root, filename).map(version => version.info);
}

function buildCoverage(knownAsOf: string, verdict: WikiVerdict, gaps: WikiGapReason[], retainedFrom: string | null): WikiCoverage {
  const gapText = gaps.length > 0 ? `gap ${gaps.join(', ')}` : 'no gap';
  return {
    known_as_of: knownAsOf,
    complete: gaps.length === 0,
    gaps: gaps.map(reason => ({ reason })),
    retained_from: retainedFrom,
    summary: `Read at ${knownAsOf}: ${verdict}; ${gapText}; history retained from ${retainedFrom ?? 'none'}.`,
  };
}

/**
 * Answer a read of one page. Returns null when the page is not in the wiki and has no history.
 * Only the value verdict carries the page; the others say why no text is returned.
 */
export function readPastPage(
  root: WikiRoot,
  filename: string,
  options: WikiTimeOptions,
  keepWithdrawn = false,
): WikiPastRead | null {
  const versions = loadVersions(root, filename);
  if (versions.length === 0) return null;

  const knownAsOf = options.knownAsOf ?? new Date().toISOString();
  const retainedFrom = versions.find(version => version.info.folded === null)?.info.recordedAt ?? null;
  const trimmed = versions.some(version => version.info.folded !== null);
  const finish = (verdict: WikiVerdict, version: Version | null, page: WikiPage | null, gaps: WikiGapReason[]): WikiPastRead => ({
    verdict,
    revision: version?.info.revision ?? null,
    page,
    coverage: buildCoverage(knownAsOf, verdict, gaps, retainedFrom),
  });

  let selected: Version | undefined;
  if (options.revision !== undefined) {
    const revision = options.revision;
    selected = versions.find(version => version.info.folded === null && version.info.revision === revision);
    if (!selected) {
      const folded = versions.find(version =>
        version.info.folded !== null && revision >= version.info.folded.from && revision <= version.info.folded.to);
      return folded ? finish('not_retained', folded, null, ['retention_window']) : finish('no_recorded_assertion', null, null, []);
    }
  } else if (options.knownAsOf !== undefined) {
    const at = Date.parse(options.knownAsOf);
    selected = versions.find(version =>
      Date.parse(version.info.recordedAt) <= at
      && (version.info.supersededAt === null || at < Date.parse(version.info.supersededAt)));
    if (!selected) {
      return trimmed
        ? finish('not_retained', null, null, ['retention_window'])
        : finish('no_recorded_assertion', null, null, ['before_retained_history']);
    }
  } else {
    selected = versions.find(version => version.info.current);
    if (!selected) return null;
  }

  if (selected.info.folded !== null) return finish('not_retained', selected, null, ['retention_window']);
  const page = selected.load();
  if (!page) return null;
  if (page.frontmatter.lifecycle === 'withdrawn') return finish('withdrawn', selected, keepWithdrawn ? page : null, []);

  const asOf = options.asOf !== undefined ? Date.parse(options.asOf) : null;
  if (asOf !== null && page.frontmatter.valid_until && asOf >= Date.parse(page.frontmatter.valid_until)) {
    return finish('ended', selected, null, []);
  }
  if (asOf !== null && page.frontmatter.valid_from && asOf < Date.parse(page.frontmatter.valid_from)) {
    return finish('no_recorded_assertion', selected, null, []);
  }
  return finish('value', selected, page, []);
}

/**
 * Every page name in the wiki or with history, sorted. A page archived or withdrawn still counts. A name with path parts
 * has no history directory, so it is skipped: one such file must not fail a read of every page.
 */
export function allPageFilenames(root: string): string[] {
  const names = new Set(listPages(root));
  const historyRoot = join(getWikiDir(root), HISTORY_DIR);
  if (existsSync(historyRoot)) {
    for (const slug of readdirSync(historyRoot)) names.add(filenameFromHistorySlug(slug));
  }
  return [...names].filter(filename => !unsafePageFilename(filename)).sort();
}

/** The pages that answer a value verdict at the given times; with includeInactive, withdrawn ones too. */
export function pagesAt(root: string, options: WikiTimeOptions, includeInactive = false): WikiPage[] {
  const pages: WikiPage[] = [];
  for (const filename of allPageFilenames(root)) {
    const read = readPastPage(root, filename, options, includeInactive);
    if ((read?.verdict === 'value' || read?.verdict === 'withdrawn') && read.page) pages.push(read.page);
  }
  return pages;
}

/** The pages whose text at these times the history no longer keeps: a search or a list cannot read them. */
export function notRetainedAt(root: string, options: WikiTimeOptions): string[] {
  return allPageFilenames(root).filter(filename => readPastPage(root, filename, options)?.verdict === 'not_retained');
}

/**
 * A day of the world clock as YYYY-MM-DD: a stored date as it is, or a timestamp on its local day, as localDay gives it.
 * Null when the text is not a date.
 */
export function worldDayOf(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const probe = new Date(Date.UTC(year, month - 1, date));
    const real = probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === date;
    return real ? value : null;
  }
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? null : localDay(instant);
}

/** The world-time days a version holds, as YYYY-MM-DD. `until` is null when nothing ends the version. */
export interface WikiHeldDays {
  from: string;
  until: string | null;
}

/**
 * The world-time days of a version. It holds from its valid_from, or from its creation day when it has none. It ends on its
 * valid_until. A superseded page without one ends on its successor's valid_from, or on the day it was replaced. A version
 * that is no longer the current file ends on `replacedAt`, the record time it stopped being current. Null when the start
 * of the version cannot be read.
 */
export function heldDays(root: string, page: WikiPage, replacedAt: string | null): WikiHeldDays | null {
  const fm = page.frontmatter;
  const from = (fm.valid_from === undefined ? null : worldDayOf(fm.valid_from)) ?? worldDayOf(fm.created);
  if (from === null) return null;
  return { from, until: untilDay(root, page, replacedAt) };
}

function untilDay(root: string, page: WikiPage, replacedAt: string | null): string | null {
  const fm = page.frontmatter;
  const own = fm.valid_until === undefined ? null : worldDayOf(fm.valid_until);
  if (own !== null) return own;
  if (fm.lifecycle === 'superseded') {
    const successor = fm.superseded_by === undefined ? null : readPage(root, fm.superseded_by);
    const successorStart = successor?.frontmatter.valid_from;
    const start = successorStart === undefined ? null : worldDayOf(successorStart);
    return start ?? worldDayOf(fm.lifecycle_at ?? fm.updated);
  }
  return replacedAt === null ? null : worldDayOf(replacedAt);
}

/** The stored versions of a page, newest first, as wiki_history and `omc memory history` print them. */
export function formatPageHistory(filename: string, versions: WikiVersionInfo[]): string {
  const lines = [...versions].reverse().map(version => {
    if (version.folded) {
      return `- revisions ${version.folded.from}-${version.folded.to} folded out of the history: recorded ${version.recordedAt}, replaced ${version.supersededAt}`;
    }
    if (version.current) {
      return `- revision ${version.revision} (current) recorded ${version.recordedAt}, sha256 ${version.sha256}`;
    }
    const request = version.requestId ? ` (request ${version.requestId})` : '';
    return `- revision ${version.revision} recorded ${version.recordedAt}, replaced ${version.supersededAt} by ${version.op}${request}, sha256 ${version.sha256}`;
  });
  return `## History of ${filename}\n${lines.join('\n')}`;
}
