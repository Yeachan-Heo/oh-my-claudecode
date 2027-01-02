/**
 * The decisions of a project that held on one day. It reads no switch itself: callers use it with the memory switch on
 * (OMC_MEMORY=1).
 *
 * The day is a local calendar day, as localDay in lifecycle.ts gives it. Each page of the wiki, archived pages included,
 * is answered by the version that held on the day: the newest version that had started by then. A version that an in-place
 * replacement replaced ends on the day the replacement starts. A version that an undo reverted never answers, and a page that
 * an undo removed as a creation answers nothing. A page with no valid_from of its own answers nothing before the day a supersede
 * took it over; a page with one keeps the days it held. An archived page ends on the day of its merge. A version folded out of
 * the history is not kept, so a day it would answer is reported as notRetained. Its world-time days come from heldDays in
 * past-time.ts. A withdrawn page counts as recorded but is never listed.
 */

import { existsSync } from 'fs';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import {
  allPageFilenames,
  heldDays,
  listPageVersions,
  readPastPage,
  worldDayOf,
  type WikiHeldDays,
  type WikiPastRead,
} from '../../hooks/wiki/past-time.js';
import { getWikiDir, pageFileExists, withWikiLock } from '../../hooks/wiki/storage.js';
import type { WikiPage } from '../../hooks/wiki/types.js';

export interface EntriesAt {
  /** The day asked about, as given */
  asOf: string;
  /** The pages that held on the day, by filename */
  entries: WikiPage[];
  /** False when no page was recorded on or before the day: nothing answers for it */
  recorded: boolean;
  /** Pages that hold a version whose text cannot be read: a file that does not parse, or a stored version that is missing */
  unreadable: string[];
  /** Pages whose version for the day was folded out of the history, so nothing keeps the day */
  notRetained: string[];
}

interface HeldVersion {
  page: WikiPage;
  days: WikiHeldDays;
  withdrawn: boolean;
}

/**
 * What answers for a page: the version that held, 'undone' for a page an undo removed as a creation, 'unrecorded' when no
 * version had started by the day, 'notRetained' when a version on the way was folded out of the history, or null when unreadable.
 */
type PageAnswer = HeldVersion | 'undone' | 'unrecorded' | 'notRetained' | null;

/** The decisions of a project that held on a day, given as RRRR-MM-DD. Throws for any other text. */
export function entriesAt(project: string, asOf: string): EntriesAt {
  const day = requireDay(asOf);
  if (project.trim() === '') throw new Error('a past read needs a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  const root = location.projectRoot;
  if (!existsSync(getWikiDir(root))) return { asOf, entries: [], recorded: false, unreadable: [], notRetained: [] };
  return withWikiLock(root, () => {
    const result: EntriesAt = { asOf, entries: [], recorded: false, unreadable: [], notRetained: [] };
    for (const filename of allPageFilenames(root)) {
      const held = heldVersion(root, filename, day);
      if (held === 'undone' || held === 'unrecorded') continue;
      if (held === null) {
        result.unreadable.push(filename);
        continue;
      }
      if (held === 'notRetained') {
        result.notRetained.push(filename);
        continue;
      }
      result.recorded = true;
      if (!held.withdrawn && (held.days.until === null || day < held.days.until)) result.entries.push(held.page);
    }
    return result;
  });
}

/** A day as the reads take it: a real calendar day written RRRR-MM-DD. */
function requireDay(asOf: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOf);
  if (!match) throw new Error(`asOf must be YYYY-MM-DD: ${asOf}`);
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, date));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== date) {
    throw new Error(`asOf is not a calendar day: ${asOf}`);
  }
  return asOf;
}

/**
 * The version of a page that held on a day: the newest version that had started by then. The newest version ends on its own
 * end, as heldDays gives it. An older version ends on its own valid_until, on the day a merge archived it, or where the version
 * after it starts: an in-place replacement ends the version it replaced on its decision day. Null when a version on the way
 * cannot be read, or when the current file does not parse, so an old version never answers for it. A version an undo reverted
 * is passed over. An undo that removed a page it had created stores that page as its last version, with no file left: the
 * page never held a day, so it answers 'undone'. A version folded out of the history answers 'notRetained'.
 */
function heldVersion(root: string, filename: string, day: string): PageAnswer {
  const versions = listPageVersions(root, filename);
  const newest = versions[versions.length - 1];
  if (newest === undefined) return null;
  if (newest.folded !== null) return 'notRetained';
  if (!newest.current && pageFileExists(root, filename)) return null;
  if (!newest.current && newest.op === 'undo') return 'undone';
  // The versions are read newest first. `newer` is the version read just before this one when it starts after the day; its
  // start is `nextStart`, where this version ends unless an archive ends it first.
  let newer: WikiPage | null = null;
  let nextStart: string | null = null;
  for (let index = versions.length - 1; index >= 0; index--) {
    const version = versions[index];
    // The folded rows are the oldest: a day that reaches them is older than the history that is kept.
    if (version.folded !== null) return 'notRetained';
    // A version an undo reverted never held a day.
    if (version.op === 'undo') continue;
    const read = readStoredVersion(root, filename, version.revision);
    if (read === null || read.page === null) return null;
    if (read.verdict !== 'value' && read.verdict !== 'withdrawn') return null;
    const withdrawn = read.verdict === 'withdrawn';
    const days = heldDays(root, read.page, version.current ? null : version.supersededAt);
    if (days === null) return null;
    if (days.from > day) {
      nextStart = days.from;
      newer = read.page;
      continue;
    }
    if (newer === null) return { page: read.page, days, withdrawn };
    // The takeover moved the start of the newer version past the day, so a version without a valid_from of its own, which it took
    // over, does not hold on it. A version with its own valid_from held from that day, and an archived version ended on its merge.
    if (version.op !== 'merge' && read.page.frontmatter.valid_from === undefined && tookOver(newer, read.page)) return 'unrecorded';
    // An archive ends the version it archived on the archive day. Any other version ends where the newer one starts.
    const own = read.page.frontmatter.valid_until === undefined ? null : worldDayOf(read.page.frontmatter.valid_until);
    const archivedAt = version.op === 'merge' && version.supersededAt !== null ? worldDayOf(version.supersededAt) : null;
    return { page: read.page, days: { from: days.from, until: own ?? archivedAt ?? nextStart }, withdrawn };
  }
  return 'unrecorded';
}

/**
 * True when the newer version took over pages that the older one did not name: a supersede that moved the start of the page.
 * Judged by the pages and not by the operation, since an import or a sync records a takeover as a plain write.
 */
function tookOver(newer: WikiPage, older: WikiPage): boolean {
  const before = older.frontmatter.supersedes ?? [];
  return (newer.frontmatter.supersedes ?? []).some(filename => !before.includes(filename));
}

/** A version by its number, or null when its stored text is missing or unreadable. */
function readStoredVersion(root: string, filename: string, revision: number): WikiPastRead | null {
  try {
    return readPastPage(root, filename, { revision }, true);
  } catch {
    return null;
  }
}
