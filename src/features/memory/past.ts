/**
 * The decisions of a project that held on one day. It reads no switch itself: callers use it with the memory switch on
 * (OMC_MEMORY=1).
 *
 * The day is a local calendar day, as localDay in lifecycle.ts gives it. Each page of the wiki, archived pages included,
 * is answered by its current file, or by its last stored version once the file is gone. A page that an undo removed as a
 * creation answers nothing. Its world-time days come from heldDays in past-time.ts. A withdrawn page counts as recorded but
 * is never listed.
 */

import { existsSync } from 'fs';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import {
  allPageFilenames,
  heldDays,
  listPageVersions,
  readPastPage,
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
}

interface HeldVersion {
  page: WikiPage;
  days: WikiHeldDays;
  withdrawn: boolean;
}

/** What answers for a page: the version that held, 'undone' for a page an undo removed as a creation, or null when unreadable. */
type PageAnswer = HeldVersion | 'undone' | null;

/** The decisions of a project that held on a day, given as RRRR-MM-DD. Throws for any other text. */
export function entriesAt(project: string, asOf: string): EntriesAt {
  const day = requireDay(asOf);
  if (project.trim() === '') throw new Error('a past read needs a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  const root = location.projectRoot;
  if (!existsSync(getWikiDir(root))) return { asOf, entries: [], recorded: false, unreadable: [] };
  return withWikiLock(root, () => {
    const result: EntriesAt = { asOf, entries: [], recorded: false, unreadable: [] };
    for (const filename of allPageFilenames(root)) {
      const held = heldVersion(root, filename);
      if (held === 'undone') continue;
      if (held === null) {
        result.unreadable.push(filename);
        continue;
      }
      if (held.days.from > day) continue;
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
 * The version that answers for a page: its current file, or its last stored version once the file is gone. Null when that
 * version cannot be read. A current file that does not parse leaves its history unused, so an old version never answers for it.
 * An undo that removed a page it had created stores that page as its last version, with no file left: the page never held a
 * day, so it answers 'undone'.
 */
function heldVersion(root: string, filename: string): PageAnswer {
  const versions = listPageVersions(root, filename);
  const version = versions[versions.length - 1];
  if (version === undefined || version.folded !== null) return null;
  if (!version.current && pageFileExists(root, filename)) return null;
  if (!version.current && version.op === 'undo') return 'undone';
  const read = readStoredVersion(root, filename, version.revision);
  if (read === null || read.page === null) return null;
  if (read.verdict !== 'value' && read.verdict !== 'withdrawn') return null;
  const days = heldDays(root, read.page, version.current ? null : version.supersededAt);
  if (days === null) return null;
  return { page: read.page, days, withdrawn: read.verdict === 'withdrawn' };
}

/** A version by its number, or null when its stored text is missing or unreadable. */
function readStoredVersion(root: string, filename: string, revision: number): WikiPastRead | null {
  try {
    return readPastPage(root, filename, { revision }, true);
  } catch {
    return null;
  }
}
